//! What is saved on this PC: the saves.json registry, unfinished.json for films
//! that aren't whole yet, finding a film's file, and naming new files.

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager};

use crate::lock;
use crate::ranges::Ranges;

const MEDIA: [&str; 5] = ["mkv", "mp4", "m4v", "webm", "avi"];

/// A smaller "<id>.mkv" in the cache folder is a saved login page, not a film.
const MIN_FILM_SIZE: u64 = 20_000_000;

/// One film in saves.json. Older versions stored just the path, as a string.
#[derive(Serialize, Deserialize, Clone, Default, Debug, PartialEq)]
#[serde(default)]
pub struct Save {
    /// The finished file.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// The unfinished file of app 0.3.3 and before, which grew from its start, and the size
    /// it will have when complete. Now `Unfinished`, in a file of its own: older apps would
    /// take a file with gaps for a finished film.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub part: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
}

type Registry = BTreeMap<i64, Save>;

/// One film in unfinished.json.
#[derive(Serialize, Deserialize, Clone, Default, Debug, PartialEq)]
#[serde(default)]
pub struct Unfinished {
    pub title: Option<String>,
    /// Size of the whole film. Only unknown for a save of an older app.
    pub total: Option<u64>,
    /// The server's ETag, which changes when the film does.
    pub tag: Option<String>,
    /// Two while it is being moved to another drive, the new place first.
    pub parts: Vec<Part>,
}

impl Unfinished {
    /// Which bytes of the film are here.
    pub fn have(&self) -> Ranges {
        let parts = self.parts.iter().flat_map(|part| part.have.iter());
        parts.collect::<Vec<_>>().into()
    }
}

/// A file that has some of a film, each byte where it is in the whole.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Part {
    pub path: PathBuf,
    pub have: Ranges,
}

/// A film's entry in saves.json or unfinished.json.
trait Entry: Serialize + Clone + PartialEq {
    fn read(value: Value) -> Option<Self>;
}

impl Entry for Save {
    fn read(value: Value) -> Option<Save> {
        match value {
            Value::String(path) => Some(Save {
                path: Some(path),
                ..Save::default()
            }),
            other => serde_json::from_value(other).ok(),
        }
    }
}

impl Entry for Unfinished {
    fn read(value: Value) -> Option<Unfinished> {
        serde_json::from_value(value).ok()
    }
}

/// The flag is false if anything had to be left out.
fn parse<T: Entry>(text: &str) -> (BTreeMap<i64, T>, bool) {
    let Ok(raw) = serde_json::from_str::<BTreeMap<String, Value>>(text) else {
        return (BTreeMap::new(), false);
    };
    let count = raw.len();
    let entry = |(id, value): (String, Value)| Some((id.parse().ok()?, T::read(value)?));
    let list: BTreeMap<i64, T> = raw.into_iter().filter_map(entry).collect();
    let intact = list.len() == count;
    (list, intact)
}

fn load<T: Entry>(path: &Path) -> io::Result<(BTreeMap<i64, T>, bool)> {
    match fs::read_to_string(path) {
        Ok(text) => Ok(parse(&text)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok((BTreeMap::new(), true)),
        // Not text, so nothing in it can be used.
        Err(e) if e.kind() == ErrorKind::InvalidData => Ok((BTreeMap::new(), false)),
        Err(e) => Err(e),
    }
}

/// Read, change and (if anything changed) atomically replace a list. What can't be
/// understood is backed up, and if it can't be read at all, it is left alone.
fn edit<T: Entry>(path: &Path, change: impl FnOnce(&mut BTreeMap<i64, T>)) -> io::Result<()> {
    static WRITING: Mutex<()> = Mutex::new(());
    let _guard = lock(&WRITING);
    let (mut list, intact) = load(path)?;
    let before = list.clone();
    change(&mut list);
    if list == before {
        return Ok(());
    }
    if !intact {
        fs::copy(path, path.with_extension("json.bad"))?;
    }
    replace(path, &serde_json::to_vec_pretty(&list)?)
}

/// A film on this PC, finished or not.
#[derive(Serialize, Clone, Debug)]
pub struct LocalFilm {
    pub id: i64,
    pub path: String,
    pub size: u64,
    pub complete: bool,
    pub title: Option<String>,
    /// Full size of an unfinished save, when known.
    pub total: Option<u64>,
    /// Being saved right now.
    pub active: bool,
    /// Tells the site that `download_to_pc` knows `move_part`.
    pub movable: bool,
}

#[derive(Clone)]
pub struct Store {
    registry: PathBuf,
    unfinished: PathBuf,
    /// Where films are saved unless another folder is chosen.
    pub cache: PathBuf,
    /// For films that are only being watched. Emptied when the app opens.
    pub watching: PathBuf,
}

impl Store {
    pub fn open(app: &AppHandle) -> Result<Store, String> {
        let paths = app.path();
        let config = paths.app_config_dir().map_err(|e| e.to_string())?;
        let cache = paths.app_cache_dir().map_err(|e| e.to_string())?;
        Store::at(&config, &cache).map_err(|e| e.to_string())
    }

    pub fn at(config: &Path, cache: &Path) -> io::Result<Store> {
        let store = Store {
            registry: config.join("saves.json"),
            unfinished: config.join("unfinished.json"),
            cache: cache.join("films"),
            watching: cache.join("watching"),
        };
        fs::create_dir_all(config)?;
        fs::create_dir_all(&store.cache)?;
        Ok(store)
    }

    fn entries(&self) -> Registry {
        load(&self.registry)
            .map(|(registry, _)| registry)
            .unwrap_or_default()
    }

    pub fn entry(&self, id: i64) -> Save {
        self.entries().remove(&id).unwrap_or_default()
    }

    /// Change one film's entry. An entry left with no file is removed.
    pub fn update(&self, id: i64, change: impl FnOnce(&mut Save)) -> Result<(), String> {
        self.edit(|registry| {
            let save = registry.entry(id).or_default();
            change(save);
            if save.path.is_none() && save.part.is_none() {
                registry.remove(&id);
            }
        })
    }

    /// Give films on this PC the titles they lack. Other ids are ignored.
    pub fn add_titles(
        &self,
        titles: impl IntoIterator<Item = (i64, String)>,
    ) -> Result<(), String> {
        self.edit(|registry| {
            for (id, title) in titles {
                let mut save = registry.get(&id).cloned().unwrap_or_default();
                if save.title.is_some() || title.trim().is_empty() {
                    continue;
                }
                if save.path.is_none() && save.part.is_none() {
                    // Saved by an old version: only its file in the cache folder says so.
                    let text = |path: PathBuf| path.to_string_lossy().into_owned();
                    save.path = self.saved_file(id, &save).map(text);
                    if save.path.is_none() {
                        save.part = self.part_file(id, &save).map(text);
                    }
                    if save.path.is_none() && save.part.is_none() {
                        continue;
                    }
                }
                save.title = Some(title);
                registry.insert(id, save);
            }
        })
    }

    fn edit(&self, change: impl FnOnce(&mut Registry)) -> Result<(), String> {
        edit(&self.registry, change)
            .map_err(|e| format!("Couldn't update the list of saved films: {e}"))
    }

    /// Record how far a film is, or with None that it is finished or gone.
    pub fn record(&self, id: i64, film: Option<Unfinished>) -> Result<(), String> {
        let change = |all: &mut BTreeMap<i64, Unfinished>| {
            match film {
                Some(film) => all.insert(id, film),
                None => all.remove(&id),
            };
        };
        edit(&self.unfinished, change)
            .map_err(|e| format!("Couldn't update the list of unfinished films: {e}"))
    }

    /// What there is of a film that isn't whole yet, by this app or an older one.
    pub fn find_unfinished(&self, id: i64) -> Result<Option<Unfinished>, String> {
        let (mut all, _) = load(&self.unfinished)
            .map_err(|e| format!("Couldn't read the list of unfinished films: {e}"))?;
        Ok(self.unfinished_film(id, all.remove(&id), &self.entry(id)))
    }

    fn unfinished_film(
        &self,
        id: i64,
        recorded: Option<Unfinished>,
        save: &Save,
    ) -> Option<Unfinished> {
        let recorded = recorded.and_then(|mut film| {
            film.parts.retain(|part| part.path.is_file());
            for part in &mut film.parts {
                part.have.remove(file_size(&part.path), u64::MAX);
            }
            (!film.parts.is_empty()).then_some(film)
        });
        // One without a byte may be the new name of an old file that never got renamed.
        let empty = |film: &Unfinished| film.have().is_empty();
        if recorded.as_ref().is_some_and(|film| !empty(film)) {
            return recorded;
        }
        let old = || {
            let path = self.part_file(id, save)?;
            let have = vec![(0, file_size(&path))].into();
            Some(Unfinished {
                title: save.title.clone(),
                total: save.total,
                tag: None,
                parts: vec![Part { path, have }],
            })
        };
        old().or(recorded)
    }

    /// Bring a save of an older app into unfinished.json, under a name that app doesn't
    /// look for. Whenever this is cut short, one of the two still finds the file.
    pub fn adopt(&self, id: i64, film: &mut Unfinished) -> Result<(), String> {
        let Some(part) = film.parts.first_mut().filter(|p| is_old_part(&p.path)) else {
            return Ok(());
        };
        let old = part.path.clone();
        // If this was cut short before, the empty file it left is of no use.
        let (mut all, _) = load::<Unfinished>(&self.unfinished).unwrap_or_default();
        for Part { path, .. } in all.remove(&id).unwrap_or_default().parts {
            if file_size(&path) == 0 {
                let _ = fs::remove_file(path);
            }
        }
        let new = reserve(&old.with_extension(""))
            .map_err(|e| format!("Couldn't open {}: {e}", old.display()))?;
        part.path = new.clone();
        self.record(id, Some(film.clone()))?;
        fs::rename(&old, &new).map_err(|e| {
            let _ = self.record(id, None);
            let _ = fs::remove_file(&new);
            format!("Couldn't open {}: {e}", old.display())
        })?;
        self.update(id, |save| (save.part, save.total) = (None, None))
    }

    /// Delete what there is of an unfinished film.
    pub fn discard(&self, id: i64) -> Result<(), String> {
        while let Some(film) = self.find_unfinished(id)? {
            for Part { path, .. } in film.parts {
                fs::remove_file(&path)
                    .map_err(|e| format!("Couldn't delete {}: {e}", path.display()))?;
            }
        }
        self.record(id, None)?;
        self.update(id, |save| (save.part, save.total) = (None, None))
    }

    /// Delete what a crash left behind of films that were only being watched.
    pub fn clean_up(&self) {
        // Without the whole list we can't tell what is only left behind.
        let Ok((unfinished, true)) = load::<Unfinished>(&self.unfinished) else {
            return;
        };
        let parts: Vec<_> = unfinished.values().flat_map(|film| &film.parts).collect();
        for file in fs::read_dir(&self.watching).into_iter().flatten().flatten() {
            if !parts.iter().any(|part| part.path == file.path()) {
                let _ = fs::remove_file(file.path());
            }
        }
    }

    /// The finished file for a film: where the registry says, else the cache folder.
    pub fn find_saved(&self, id: i64) -> Option<PathBuf> {
        self.saved_file(id, &self.entry(id))
    }

    fn saved_file(&self, id: i64, save: &Save) -> Option<PathBuf> {
        let registered = save
            .path
            .as_ref()
            .map(PathBuf::from)
            .filter(|p| file_size(p) > 0);
        registered.or_else(|| {
            let mut cached = MEDIA
                .iter()
                .map(|ext| self.cache.join(format!("{id}.{ext}")));
            cached.find(|p| file_size(p) > MIN_FILM_SIZE)
        })
    }

    /// The unfinished file an older app left, found the same way.
    fn part_file(&self, id: i64, save: &Save) -> Option<PathBuf> {
        let registered = save
            .part
            .as_ref()
            .map(PathBuf::from)
            .filter(|p| p.is_file());
        registered.or_else(|| {
            let mut cached = MEDIA
                .iter()
                .map(|ext| self.cache.join(format!("{id}.{ext}.part")));
            cached.find(|p| p.is_file())
        })
    }

    /// Every film on this PC, once each; a finished file wins over an unfinished one.
    pub fn list(&self) -> Vec<LocalFilm> {
        let mut registry = self.entries();
        let (mut unfinished, _) = load(&self.unfinished).unwrap_or_default();
        let mut ids: BTreeSet<i64> = registry.keys().chain(unfinished.keys()).copied().collect();
        for file in fs::read_dir(&self.cache).into_iter().flatten().flatten() {
            let name = file.file_name().to_string_lossy().into_owned();
            let name = name.strip_suffix(".part").unwrap_or(&name);
            ids.extend(
                name.rsplit_once('.')
                    .and_then(|(id, _)| id.parse::<i64>().ok()),
            );
        }
        let film = |id: i64| {
            let save = registry.remove(&id).unwrap_or_default();
            let mut film = LocalFilm {
                id,
                size: 0,
                path: String::new(),
                complete: true,
                title: save.title.clone(),
                total: None,
                active: false,
                movable: true,
            };
            if let Some(path) = self.saved_file(id, &save) {
                film.size = file_size(&path);
                film.path = path.to_string_lossy().into_owned();
            } else {
                let rest = self.unfinished_film(id, unfinished.remove(&id), &save)?;
                film.size = rest.have().len();
                film.path = rest.parts[0].path.to_string_lossy().into_owned();
                film.complete = false;
                film.title = film.title.or(rest.title);
                film.total = rest.total;
            }
            Some(film)
        };
        ids.into_iter().filter_map(film).collect()
    }
}

/// Replace a file in one go, so it is never seen half-written.
fn replace(path: &Path, content: &[u8]) -> io::Result<()> {
    let temp = path.with_extension("json.tmp");
    let mut file = File::create(&temp)?;
    file.write_all(content)?;
    file.sync_all()?;
    drop(file);
    fs::rename(&temp, path)
}

/// Size of a file; 0 if it isn't there.
pub fn file_size(path: &Path) -> u64 {
    fs::metadata(path)
        .map(|m| if m.is_file() { m.len() } else { 0 })
        .unwrap_or(0)
}

pub fn same_dir(a: &Path, b: &Path) -> bool {
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => a == b,
    }
}

/// A title as a file name (without extension) that Windows, macOS and Linux all
/// accept, or None if nothing usable is left.
pub fn file_stem(title: &str) -> Option<String> {
    let title = title.replace(": ", " - ");
    let cleaned: String = title
        .chars()
        .map(|c| match c {
            '/' | '\\' | '|' | ':' => '-',
            '"' => '\'',
            '<' | '>' | '?' | '*' => ' ',
            c if c.is_control() => ' ',
            c => c,
        })
        .collect();
    // Room for " (2).mkv.part" within Linux's 255 bytes and a sane Windows path.
    let mut stem = String::new();
    for c in cleaned
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(120)
    {
        if stem.len() + c.len_utf8() > 220 {
            break;
        }
        stem.push(c);
    }
    let stem = stem.trim_matches(['.', ' ']);
    if stem.is_empty() {
        return None;
    }
    // Windows reserves these names whatever follows the first dot.
    let base = stem
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    let numbered = |prefix| {
        base.strip_prefix(prefix).is_some_and(|n: &str| {
            n.chars().count() == 1 && n.contains(|c| "0123456789¹²³".contains(c))
        })
    };
    let reserved = ["CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"].contains(&base.as_str())
        || numbered("COM")
        || numbered("LPT");
    Some(if reserved {
        format!("_{stem}")
    } else {
        stem.to_string()
    })
}

/// `wanted`, then "name (2).ext", "name (3).ext"…
fn numbered_paths(wanted: &Path) -> impl Iterator<Item = PathBuf> {
    let stem = wanted
        .file_stem()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned();
    let ext = wanted
        .extension()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned();
    let wanted = wanted.to_path_buf();
    (1u32..).map(move |n| match n {
        1 => wanted.clone(),
        n => wanted.with_file_name(format!("{stem} ({n}).{ext}")),
    })
}

/// `wanted`, or a numbered variant if a file with that name already exists.
pub fn free_path(wanted: &Path) -> PathBuf {
    numbered_paths(wanted)
        .find(|p| !p.exists())
        .expect("endless names")
}

/// Create an empty file to save `wanted` in until it is whole, claiming a name nobody
/// else uses. The finished film gets the name without `.saving`.
pub fn reserve(wanted: &Path) -> io::Result<PathBuf> {
    for path in numbered_paths(wanted).filter(|p| !p.exists()) {
        let mut unfinished = path.into_os_string();
        unfinished.push(".saving");
        match File::create_new(&unfinished) {
            Ok(_) => return Ok(unfinished.into()),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e),
        }
    }
    unreachable!("endless names")
}

fn is_old_part(path: &Path) -> bool {
    path.extension().is_some_and(|ext| ext == "part")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::TempDir;

    fn store(dir: &TempDir) -> Store {
        Store::at(&dir.path("config"), &dir.path("cache")).unwrap()
    }

    /// A file big enough to count as a film (sparse, so it costs no disk).
    fn film(path: &Path) {
        File::create(path)
            .unwrap()
            .set_len(MIN_FILM_SIZE + 1)
            .unwrap();
    }

    #[test]
    fn names() {
        let stem = |t: &str| file_stem(t).unwrap();
        assert_eq!(stem("Seven Samurai (1954)"), "Seven Samurai (1954)");
        assert_eq!(stem("Alien: Covenant (2017)"), "Alien - Covenant (2017)");
        assert_eq!(stem("Face/Off (1997)"), "Face-Off (1997)");
        assert_eq!(stem("What? \"Yes\" <a|b> *\t\n(1)"), "What 'Yes' a-b (1)");
        assert_eq!(stem("../../etc/passwd"), "-..-etc-passwd");
        assert_eq!(stem("  Trailing dots...  "), "Trailing dots");
        assert_eq!(stem("Amélie 千と千尋"), "Amélie 千と千尋");
        assert_eq!(stem("Con"), "_Con");
        assert_eq!(stem("nul.txt"), "_nul.txt");
        assert_eq!(stem("COM1"), "_COM1");
        assert_eq!(stem("Con Air (1997)"), "Con Air (1997)");
        assert_eq!(stem("Comet"), "Comet");
        assert_eq!(file_stem(" ?. "), None);
        assert_eq!(file_stem(""), None);
        assert_eq!(stem(&"a".repeat(500)).len(), 120);
        assert!(stem(&"千".repeat(500)).len() <= 220);
    }

    #[test]
    fn reads_old_and_new_registry() {
        let (registry, intact) = parse::<Save>(
            r#"{"18521":"G:\\films\\18521.mkv","-7":{"path":"a.mkv","title":"A (1999)"}}"#,
        );
        assert!(intact);
        assert_eq!(
            registry[&18521].path.as_deref(),
            Some("G:\\films\\18521.mkv")
        );
        assert_eq!(registry[&18521].title, None);
        assert_eq!(registry[&-7].title.as_deref(), Some("A (1999)"));

        let (registry, intact) = parse::<Save>(r#"{"1":"a.mkv","x":"b.mkv","2":5}"#);
        assert_eq!((registry.len(), intact), (1, false));
        assert!(!parse::<Save>("not json").1);
    }

    #[test]
    fn update_migrates_and_keeps_every_entry() {
        let dir = TempDir::new();
        let store = store(&dir);
        fs::write(&store.registry, r#"{"1":"D:\\1.mkv","-2":"D:\\-2.mkv"}"#).unwrap();
        store
            .update(3, |s| s.path = Some("D:\\3.mkv".into()))
            .unwrap();
        store.update(1, |s| s.title = Some("One".into())).unwrap();
        let entries = store.entries();
        assert_eq!(entries.keys().copied().collect::<Vec<_>>(), [-2, 1, 3]);
        assert_eq!(entries[&1].path.as_deref(), Some("D:\\1.mkv"));

        store.update(3, |s| s.path = None).unwrap();
        assert_eq!(store.entries().len(), 2);
        assert!(!store.registry.with_extension("json.tmp").exists());
    }

    #[test]
    fn unreadable_registry_is_backed_up() {
        let dir = TempDir::new();
        let store = store(&dir);
        fs::write(&store.registry, "{broken").unwrap();
        store.update(1, |s| s.path = Some("a".into())).unwrap();
        assert_eq!(
            fs::read_to_string(store.registry.with_extension("json.bad")).unwrap(),
            "{broken"
        );
    }

    #[test]
    fn lookup_prefers_registry_then_cache() {
        let dir = TempDir::new();
        let store = store(&dir);
        let cached = store.cache.join("-5.mkv");
        film(&cached);
        assert_eq!(store.find_saved(-5), Some(cached.clone()));

        let elsewhere = dir.path("Film (2000).mkv");
        store
            .update(-5, |s| s.path = Some(elsewhere.to_string_lossy().into()))
            .unwrap();
        assert_eq!(store.find_saved(-5), Some(cached));
        film(&elsewhere);
        assert_eq!(store.find_saved(-5), Some(elsewhere));

        fs::write(store.cache.join("6.mkv"), "login page").unwrap();
        assert_eq!(store.find_saved(6), None);
    }

    #[test]
    fn lists_unfinished_saves_anywhere() {
        let dir = TempDir::new();
        let store = store(&dir);
        film(&store.cache.join("1.mkv"));
        fs::write(store.cache.join("2.mkv.part"), "abc").unwrap();
        fs::write(store.cache.join("notes.txt"), "").unwrap();
        let part = dir.path("Three (2003).mkv.part");
        fs::write(&part, "abcd").unwrap();
        store
            .update(3, |s| {
                s.part = Some(part.to_string_lossy().into());
                s.title = Some("Three (2003)".into());
                s.total = Some(10);
            })
            .unwrap();
        let list: Vec<_> = store
            .list()
            .into_iter()
            .map(|f| (f.id, f.size, f.complete, f.total))
            .collect();
        assert_eq!(
            list,
            [
                (1, MIN_FILM_SIZE + 1, true, None),
                (2, 3, false, None),
                (3, 4, false, Some(10))
            ]
        );
    }

    /// Exactly what app 0.3.3 wrote: an entry with `part`, or just a file in the cache folder.
    #[test]
    fn adopts_what_an_older_app_left() {
        let dir = TempDir::new();
        let store = store(&dir);
        let part = dir.path("Ran (1985).mkv.part");
        fs::write(&part, "abcd").unwrap();
        fs::write(
            &store.registry,
            serde_json::json!({"1": {"title": "Ran (1985)", "part": part, "total": 10}})
                .to_string(),
        )
        .unwrap();
        fs::write(store.cache.join("2.mkv.part"), "abc").unwrap();

        let mut film = store.find_unfinished(1).unwrap().unwrap();
        assert_eq!(film.total, Some(10));
        assert_eq!(film.parts[0].have, vec![(0, 4)].into());
        store.adopt(1, &mut film).unwrap();
        let path = dir.path("Ran (1985).mkv.saving");
        assert_eq!(film.parts[0].path, path);
        assert_eq!(fs::read_to_string(&path).unwrap(), "abcd");
        assert!(!part.exists(), "an older app no longer finds it");
        assert_eq!(store.entry(1), Save::default());
        assert_eq!(store.find_unfinished(1).unwrap(), Some(film.clone()));
        store.adopt(1, &mut film).unwrap(); // nothing left to do

        let mut film = store.find_unfinished(2).unwrap().unwrap();
        store.adopt(2, &mut film).unwrap();
        assert_eq!(film.parts[0].path, store.cache.join("2.mkv.saving"));
        let list = store.list();
        let list: Vec<_> = list.iter().map(|f| (f.id, f.size, f.complete)).collect();
        assert_eq!(list, [(1, 4, false), (2, 3, false)]);

        // Cut short before the file was renamed: it is still found the old way.
        fs::rename(&path, &part).unwrap();
        store
            .update(1, |s| s.part = Some(part.to_string_lossy().into()))
            .unwrap();
        assert_eq!(
            store.find_unfinished(1).unwrap().unwrap().parts[0].path,
            part
        );
        store.discard(1).unwrap();
        assert!(!part.exists());
        assert_eq!(store.list().len(), 1);
    }

    #[test]
    fn unfinished_films_are_recorded_apart_from_saves() {
        let dir = TempDir::new();
        let store = store(&dir);
        let path = dir.path("Ran (1985).mkv.saving");
        fs::write(&path, "0123456789").unwrap();
        let have: Ranges = vec![(0, 2), (6, 9)].into();
        let film = Unfinished {
            title: Some("Ran (1985)".into()),
            total: Some(20),
            tag: Some("\"a\"".into()),
            parts: vec![Part { path, have }],
        };
        store.record(1, Some(film.clone())).unwrap();
        assert!(!store.registry.exists(), "older apps never hear of it");
        assert_eq!(store.find_unfinished(1).unwrap(), Some(film.clone()));
        let list = store.list();
        assert_eq!((list[0].size, list[0].total), (5, Some(20)));
        assert_eq!(list[0].title.as_deref(), Some("Ran (1985)"));

        // A file that turns out shorter doesn't have what was past its end.
        fs::write(&film.parts[0].path, "0123456").unwrap();
        let parts = store.find_unfinished(1).unwrap().unwrap().parts;
        assert_eq!(parts[0].have, vec![(0, 2), (6, 7)].into());

        fs::remove_file(&film.parts[0].path).unwrap();
        assert_eq!(store.find_unfinished(1).unwrap(), None);
        store.discard(1).unwrap();
        assert!(load::<Unfinished>(&store.unfinished).unwrap().0.is_empty());
    }

    #[test]
    fn cleans_up_after_a_crash() {
        let dir = TempDir::new();
        let store = store(&dir);
        fs::create_dir_all(&store.watching).unwrap();
        let (left, moving) = (store.watching.join("1"), store.watching.join("2"));
        fs::write(&left, "abc").unwrap();
        fs::write(&moving, "abc").unwrap();
        let part = Part {
            path: moving.clone(),
            have: vec![(0, 3)].into(),
        };
        let film = Unfinished {
            parts: vec![part],
            ..Default::default()
        };
        store.record(2, Some(film)).unwrap();
        store.clean_up();
        assert!(!left.exists());
        assert!(moving.exists(), "on its way into a save");
    }

    #[test]
    fn titles_only_films_that_are_here_and_untitled() {
        let dir = TempDir::new();
        let store = store(&dir);
        film(&store.cache.join("1.mkv"));
        fs::write(store.cache.join("-2.mkv.part"), "abc").unwrap();
        fs::write(&store.registry, r#"{"3":"Z:\\unplugged\\3.mkv"}"#).unwrap();
        store
            .update(4, |s| {
                (s.path, s.title) = (Some("4.mkv".into()), Some("Kept".into()))
            })
            .unwrap();
        let titles = [
            (1, "One"),
            (-2, "Two"),
            (3, "Three"),
            (4, "New"),
            (5, "Not here"),
        ];
        store
            .add_titles(titles.map(|(id, title)| (id, title.to_string())))
            .unwrap();

        let entries = store.entries();
        let titles: Vec<_> = entries
            .iter()
            .map(|(id, s)| (*id, s.title.as_deref().unwrap()))
            .collect();
        assert_eq!(titles, [(-2, "Two"), (1, "One"), (3, "Three"), (4, "Kept")]);
        assert_eq!(entries[&3].path.as_deref(), Some("Z:\\unplugged\\3.mkv"));
        let list: Vec<_> = store
            .list()
            .into_iter()
            .map(|f| (f.id, f.complete, f.title.unwrap()))
            .collect();
        assert_eq!(
            list,
            [(-2, false, "Two".to_string()), (1, true, "One".to_string())]
        );
        assert!(store.cache.join("1.mkv").exists(), "files keep their names");
    }

    #[test]
    fn names_never_collide() {
        let dir = TempDir::new();
        let wanted = dir.path("Dr. No (1962).mkv");
        assert_eq!(
            reserve(&wanted).unwrap(),
            dir.path("Dr. No (1962).mkv.saving")
        );
        assert_eq!(
            reserve(&wanted).unwrap(),
            dir.path("Dr. No (1962) (2).mkv.saving")
        );
        fs::write(dir.path("Dr. No (1962) (3).mkv"), "").unwrap();
        assert_eq!(
            reserve(&wanted).unwrap(),
            dir.path("Dr. No (1962) (4).mkv.saving")
        );
        assert_eq!(free_path(&wanted), wanted);
        fs::write(&wanted, "").unwrap();
        assert_eq!(free_path(&wanted), dir.path("Dr. No (1962) (2).mkv"));
    }

    fn unfinished(path: &Path, size: u64) -> Unfinished {
        Unfinished {
            total: Some(1000),
            parts: vec![Part {
                path: path.to_path_buf(),
                have: vec![(0, size)].into(),
            }],
            ..Default::default()
        }
    }

    #[test]
    fn carries_on_after_a_crash_while_adopting() {
        let dir = TempDir::new();
        let store = store(&dir);
        let part = store.cache.join("1.mkv.part");
        fs::write(&part, "abcd").unwrap();
        // The state between writing the record and renaming the file.
        let new = reserve(&store.cache.join("1.mkv")).unwrap();
        store.record(1, Some(unfinished(&new, 4))).unwrap();

        assert_eq!((store.list()[0].size, store.list().len()), (4, 1));
        let mut film = store.find_unfinished(1).unwrap().unwrap();
        assert_eq!(film.parts[0].path, part);
        store.adopt(1, &mut film).unwrap();
        assert_eq!(store.find_unfinished(1).unwrap(), Some(film.clone()));
        assert_eq!(fs::read_to_string(&film.parts[0].path).unwrap(), "abcd");
        assert_eq!(fs::read_dir(&store.cache).unwrap().count(), 1, "no strays");
    }

    #[test]
    fn a_broken_list_of_unfinished_films_is_backed_up() {
        let dir = TempDir::new();
        let store = store(&dir);
        let paths = [1, 2].map(|id| dir.path(&format!("{id}.saving")));
        for (id, path) in (1..).zip(&paths) {
            fs::write(path, "abcd").unwrap();
            store.record(id, Some(unfinished(path, 4))).unwrap();
        }
        // One entry of a kind we don't know: the others are still there.
        let text = fs::read_to_string(&store.unfinished).unwrap();
        let text = text.replacen('{', r#"{"3": 5,"#, 1);
        fs::write(&store.unfinished, &text).unwrap();
        store.record(1, Some(unfinished(&paths[0], 3))).unwrap();
        assert!(store.find_unfinished(2).unwrap().is_some());
        let backup = store.unfinished.with_extension("json.bad");
        assert_eq!(fs::read_to_string(&backup).unwrap(), text);

        // Nothing is deleted as a stray while the list can't be understood.
        fs::create_dir_all(&store.watching).unwrap();
        fs::write(store.watching.join("4.film.saving"), "abc").unwrap();
        fs::write(&store.unfinished, "{broken").unwrap();
        store.clean_up();
        assert!(store.watching.join("4.film.saving").exists());
    }

    #[test]
    fn a_list_that_cannot_be_read_is_not_overwritten() {
        let dir = TempDir::new();
        let store = store(&dir);
        fs::create_dir(&store.unfinished).unwrap(); // reading it fails, but it is there
        assert!(store.find_unfinished(1).is_err());
        let error = store.record(1, Some(Unfinished::default())).unwrap_err();
        assert!(error.contains("unfinished films"), "{error}");
        assert!(store.discard(1).is_err());
        assert!(
            !store.unfinished.with_extension("json.tmp").exists(),
            "it was going to replace it"
        );
    }
}
