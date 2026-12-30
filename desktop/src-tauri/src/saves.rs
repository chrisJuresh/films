//! What is saved on this PC: the saves.json registry, finding a film's file,
//! and naming new files.

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager};

use crate::lock;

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
    /// The unfinished `.part` file, and the size it will have when complete.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub part: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
}

type Registry = BTreeMap<i64, Save>;

/// Reads either format. The flag is false if anything had to be left out.
fn parse_registry(text: &str) -> (Registry, bool) {
    let Ok(raw) = serde_json::from_str::<BTreeMap<String, Value>>(text) else {
        return (Registry::new(), false);
    };
    let mut registry = Registry::new();
    let mut intact = true;
    for (id, value) in raw {
        let save = match value {
            Value::String(path) => Some(Save {
                path: Some(path),
                ..Save::default()
            }),
            other => serde_json::from_value(other).ok(),
        };
        match (id.parse(), save) {
            (Ok(id), Some(save)) => {
                registry.insert(id, save);
            }
            _ => intact = false,
        }
    }
    (registry, intact)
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

pub struct Store {
    registry: PathBuf,
    pub cache: PathBuf,
}

impl Store {
    pub fn open(app: &AppHandle) -> Result<Store, String> {
        let paths = app.path();
        let config = paths.app_config_dir().map_err(|e| e.to_string())?;
        let cache = paths.app_cache_dir().map_err(|e| e.to_string())?;
        Store::at(&config, &cache.join("films")).map_err(|e| e.to_string())
    }

    pub fn at(config: &Path, cache: &Path) -> io::Result<Store> {
        fs::create_dir_all(config)?;
        fs::create_dir_all(cache)?;
        Ok(Store {
            registry: config.join("saves.json"),
            cache: cache.to_path_buf(),
        })
    }

    fn load(&self) -> io::Result<(Registry, bool)> {
        match fs::read_to_string(&self.registry) {
            Ok(text) => Ok(parse_registry(&text)),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok((Registry::new(), true)),
            Err(e) => Err(e),
        }
    }

    fn entries(&self) -> Registry {
        self.load()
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

    /// Read, change and (if anything changed) atomically replace saves.json.
    fn edit(&self, change: impl FnOnce(&mut Registry)) -> Result<(), String> {
        static WRITING: Mutex<()> = Mutex::new(());
        let _guard = lock(&WRITING);
        let write = || -> io::Result<()> {
            let (mut registry, intact) = self.load()?;
            let before = registry.clone();
            change(&mut registry);
            if registry == before {
                return Ok(());
            }
            if !intact {
                fs::copy(&self.registry, self.registry.with_extension("json.bad"))?;
            }
            let temp = self.registry.with_extension("json.tmp");
            let mut file = File::create(&temp)?;
            file.write_all(&serde_json::to_vec_pretty(&registry)?)?;
            file.sync_all()?;
            drop(file);
            fs::rename(&temp, &self.registry)
        };
        write().map_err(|e| format!("Couldn't update the list of saved films: {e}"))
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

    /// The unfinished file for a film, found the same way.
    pub fn find_part(&self, id: i64) -> Option<PathBuf> {
        self.part_file(id, &self.entry(id))
    }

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
        let mut ids: BTreeSet<i64> = registry.keys().copied().collect();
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
            let saved = self.saved_file(id, &save);
            let complete = saved.is_some();
            let path = saved.or_else(|| self.part_file(id, &save))?;
            Some(LocalFilm {
                id,
                size: file_size(&path),
                path: path.to_string_lossy().into_owned(),
                complete,
                title: save.title,
                total: save.total.filter(|_| !complete),
                active: false,
                movable: true,
            })
        };
        ids.into_iter().filter_map(film).collect()
    }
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

/// Create an empty `.part` file for `wanted`, claiming a name nobody else uses.
pub fn reserve_part(wanted: &Path) -> io::Result<PathBuf> {
    for path in numbered_paths(wanted).filter(|p| !p.exists()) {
        let part = part_of(&path);
        match OpenOptions::new().write(true).create_new(true).open(&part) {
            Ok(_) => return Ok(part),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e),
        }
    }
    unreachable!("endless names")
}

fn part_of(path: &Path) -> PathBuf {
    let mut part = path.as_os_str().to_owned();
    part.push(".part");
    part.into()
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
        let (registry, intact) = parse_registry(
            r#"{"18521":"G:\\films\\18521.mkv","-7":{"path":"a.mkv","title":"A (1999)"}}"#,
        );
        assert!(intact);
        assert_eq!(
            registry[&18521].path.as_deref(),
            Some("G:\\films\\18521.mkv")
        );
        assert_eq!(registry[&18521].title, None);
        assert_eq!(registry[&-7].title.as_deref(), Some("A (1999)"));

        let (registry, intact) = parse_registry(r#"{"1":"a.mkv","x":"b.mkv","2":5}"#);
        assert_eq!((registry.len(), intact), (1, false));
        assert!(!parse_registry("not json").1);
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
            reserve_part(&wanted).unwrap(),
            dir.path("Dr. No (1962).mkv.part")
        );
        assert_eq!(
            reserve_part(&wanted).unwrap(),
            dir.path("Dr. No (1962) (2).mkv.part")
        );
        fs::write(dir.path("Dr. No (1962) (3).mkv"), "").unwrap();
        assert_eq!(
            reserve_part(&wanted).unwrap(),
            dir.path("Dr. No (1962) (4).mkv.part")
        );
        assert_eq!(free_path(&wanted), wanted);
        fs::write(&wanted, "").unwrap();
        assert_eq!(free_path(&wanted), dir.path("Dr. No (1962) (2).mkv"));
    }
}
