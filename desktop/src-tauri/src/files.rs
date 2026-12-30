//! Commands for films saved on this PC: list, reveal, move, delete.

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::saves::{file_size, free_path, same_dir, LocalFilm, Store};
use crate::{download, lock, player};

const NOT_SAVED: &str = "That film isn't saved on this PC.";

/// The saved copy of a film, if there is one.
#[tauri::command(async)]
pub fn local_file(app: AppHandle, id: i64) -> Option<String> {
    let path = Store::open(&app).ok()?.find_saved(id)?;
    Some(path.to_string_lossy().into_owned())
}

/// Every film saved on this PC, including unfinished saves (`complete: false`).
#[tauri::command(async)]
pub fn local_downloads(app: AppHandle) -> Vec<LocalFilm> {
    let mut films = Store::open(&app)
        .map(|store| store.list())
        .unwrap_or_default();
    for film in &mut films {
        film.active = download::is_running(film.id);
    }
    films
}

/// Record titles (by film id) for films saved before the app stored them. Ids that
/// aren't on this PC or already have a title are ignored; files keep their names.
#[tauri::command(async)]
pub fn name_local_files(
    app: AppHandle,
    titles: BTreeMap<String, Option<String>>,
) -> Result<(), String> {
    let titles = titles
        .into_iter()
        .filter_map(|(id, title)| Some((id.parse().ok()?, title?)));
    Store::open(&app)?.add_titles(titles)
}

/// Show a saved film in the file manager, selected where the OS allows it.
#[tauri::command(async)]
pub fn reveal_file(path: String) -> Result<(), String> {
    let path = Path::new(&path);
    if !path.exists() {
        return Err("That file is no longer there.".to_string());
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // Explorer needs the quotes exactly here; a path that exists can't contain any.
        let select = format!("/select,\"{}\"", path.display());
        if std::process::Command::new("explorer")
            .raw_arg(select)
            .spawn()
            .is_ok()
        {
            return Ok(());
        }
    }
    #[cfg(target_os = "macos")]
    if std::process::Command::new("open")
        .arg("-R")
        .arg(path)
        .spawn()
        .is_ok()
    {
        return Ok(());
    }
    player::open_default(path.parent().unwrap_or(path))
}

/// Open the default "Save to PC" folder.
#[tauri::command(async)]
pub fn open_downloads_dir(app: AppHandle) -> Result<(), String> {
    player::open_default(&Store::open(&app)?.cache)
}

/// Ask for a folder. None if the dialog was cancelled.
#[tauri::command(async)]
pub fn pick_folder(app: AppHandle) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;
    app.dialog()
        .file()
        .blocking_pick_folder()
        .map(|folder| folder.to_string())
}

/// Delete the saved copy of a film and forget it.
#[tauri::command(async)]
pub fn delete_local_file(app: AppHandle, id: i64) -> Result<(), String> {
    let _busy = Busy::claim(id)?;
    delete_saved(&Store::open(&app)?, id)
}

fn delete_saved(store: &Store, id: i64) -> Result<(), String> {
    let mut path = store.find_saved(id).ok_or(NOT_SAVED)?;
    // A film can also have an older copy in the cache folder; delete that too,
    // or it would still show as saved.
    loop {
        fs::remove_file(&path).map_err(|e| format!("Couldn't delete {}: {e}", path.display()))?;
        match store.find_saved(id) {
            Some(next) => path = next,
            None => break,
        }
    }
    store.update(id, |save| save.path = None)
}

#[derive(Serialize, Clone)]
struct MoveProgress {
    id: i64,
    received: u64,
    total: u64,
    done: bool,
    error: Option<String>,
}

/// Move a saved film into `dest_dir` and return its new path. Moving to another
/// drive copies, with `films-move-progress` events along the way.
#[tauri::command(async)]
pub fn move_local_file(app: AppHandle, id: i64, dest_dir: String) -> Result<String, String> {
    let _busy = Busy::claim(id)?;
    let (mut received, mut total) = (0, 0);
    let emit = |received, total, done, error| {
        let _ = app.emit(
            "films-move-progress",
            MoveProgress {
                id,
                received,
                total,
                done,
                error,
            },
        );
    };
    let result = Store::open(&app).and_then(|store| {
        move_saved(&store, id, Path::new(&dest_dir), &mut |r, t| {
            (received, total) = (r, t);
            emit(r, t, false, None);
        })
    });
    emit(received, total, true, result.as_ref().err().cloned());
    result.map(|path| path.to_string_lossy().into_owned())
}

fn move_saved(
    store: &Store,
    id: i64,
    dest: &Path,
    report: &mut dyn FnMut(u64, u64),
) -> Result<PathBuf, String> {
    let source = store.find_saved(id).ok_or(NOT_SAVED)?;
    let (Some(name), Some(parent)) = (source.file_name(), source.parent()) else {
        return Err(NOT_SAVED.to_string());
    };
    fs::create_dir_all(dest).map_err(|e| format!("Couldn't create {}: {e}", dest.display()))?;
    if same_dir(parent, dest) {
        return Ok(source);
    }
    let target = free_path(&dest.join(name));
    let register = || {
        store.update(id, |save| {
            save.path = Some(target.to_string_lossy().into_owned())
        })
    };

    // Within one drive a rename is instant; otherwise copy, then remove the source.
    if fs::rename(&source, &target).is_ok() {
        let size = file_size(&target);
        report(size, size);
        register()?;
        return Ok(target);
    }
    copy_verified(&source, &target, report).map_err(|e| format!("Couldn't move the film: {e}"))?;
    if let Err(e) = register() {
        let _ = fs::remove_file(&target);
        return Err(e);
    }
    let _ = fs::remove_file(&source);
    Ok(target)
}

/// Copy under a temporary name, so `target` only ever exists as a whole file.
fn copy_verified(source: &Path, target: &Path, report: &mut dyn FnMut(u64, u64)) -> io::Result<()> {
    let mut temp = target.as_os_str().to_owned();
    temp.push(".moving");
    let temp = PathBuf::from(temp);
    let mut copy = || -> io::Result<()> {
        let mut reader = File::open(source)?;
        let total = reader.metadata()?.len();
        let mut writer = File::create(&temp)?;
        let mut buffer = vec![0; 4 * 1024 * 1024];
        let (mut received, mut reported) = (0, 0);
        loop {
            let n = reader.read(&mut buffer)?;
            if n == 0 {
                break;
            }
            writer.write_all(&buffer[..n])?;
            received += n as u64;
            if received - reported > 8_000_000 {
                reported = received;
                report(received, total);
            }
        }
        writer.sync_all()?;
        if writer.metadata()?.len() != total {
            return Err(io::Error::other("the copy came out a different size"));
        }
        drop(writer);
        report(total, total);
        fs::rename(&temp, target)
    };
    let result = copy();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

/// Held while a film is being moved or deleted, so two of those can't overlap.
struct Busy(i64);

static BUSY: Mutex<BTreeSet<i64>> = Mutex::new(BTreeSet::new());

impl Busy {
    fn claim(id: i64) -> Result<Busy, String> {
        if lock(&BUSY).insert(id) {
            Ok(Busy(id))
        } else {
            Err("That film is already being moved.".to_string())
        }
    }
}

impl Drop for Busy {
    fn drop(&mut self) {
        lock(&BUSY).remove(&self.0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::TempDir;

    fn saved(dir: &TempDir, content: &str) -> (Store, PathBuf) {
        let store = Store::at(&dir.path("config"), &dir.path("cache")).unwrap();
        let path = dir.path("Film (2000).mkv");
        fs::write(&path, content).unwrap();
        store
            .update(1, |s| s.path = Some(path.to_string_lossy().into()))
            .unwrap();
        (store, path)
    }

    #[test]
    fn move_keeps_existing_files() {
        let dir = TempDir::new();
        let (store, source) = saved(&dir, "ours");
        let dest = dir.path("dest");
        fs::create_dir(&dest).unwrap();
        fs::write(dest.join("Film (2000).mkv"), "theirs").unwrap();

        let moved = move_saved(&store, 1, &dest, &mut |_, _| {}).unwrap();
        assert_eq!(moved, dest.join("Film (2000) (2).mkv"));
        assert_eq!(
            fs::read_to_string(dest.join("Film (2000).mkv")).unwrap(),
            "theirs"
        );
        assert_eq!(fs::read_to_string(&moved).unwrap(), "ours");
        assert!(!source.exists());
        assert_eq!(store.find_saved(1), Some(moved.clone()));
        assert_eq!(move_saved(&store, 1, &dest, &mut |_, _| {}).unwrap(), moved);
        assert!(move_saved(&store, 2, &dest, &mut |_, _| {}).is_err());
    }

    #[test]
    fn copy_leaves_no_temporary_file() {
        let dir = TempDir::new();
        let (_, source) = saved(&dir, "content");
        let target = dir.path("copy.mkv");
        let mut last = (0, 0);
        copy_verified(&source, &target, &mut |r, t| last = (r, t)).unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "content");
        assert_eq!(last, (7, 7));
        assert!(!dir.path("copy.mkv.moving").exists());
        assert!(copy_verified(&dir.path("missing"), &dir.path("x"), &mut |_, _| {}).is_err());
        assert!(!dir.path("x").exists() && !dir.path("x.moving").exists());
    }

    #[test]
    fn delete_removes_file_and_entry() {
        let dir = TempDir::new();
        let (store, path) = saved(&dir, "x");
        delete_saved(&store, 1).unwrap();
        assert!(!path.exists());
        assert_eq!(store.entry(1), Default::default());
        assert_eq!(delete_saved(&store, 1).unwrap_err(), NOT_SAVED);
    }
}
