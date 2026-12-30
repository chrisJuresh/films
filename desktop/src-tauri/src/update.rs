//! Updating the app when it opens. The start page looks for an update and
//! installs it before going to the site.

use std::fs::{self, File, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use tauri::{AppHandle, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::lock;

/// Opening the app waits for these, so they are short.
const CHECK_TIMEOUT: Duration = Duration::from_secs(5);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(60);

/// Wait this long before trying the same version again, so an update that
/// can't be installed doesn't get in the way every time the app opens.
const RETRY_AFTER: Duration = Duration::from_secs(24 * 60 * 60);

/// The update the start page was told about.
#[derive(Default)]
pub struct Found(Mutex<Option<Update>>);

/// The version to update to now, if any. Any problem counts as no update.
#[tauri::command]
pub async fn find_update(app: AppHandle) -> Option<String> {
    if tauri::is_dev() || !can_replace_itself() {
        return None;
    }
    let updater = app.updater_builder().timeout(CHECK_TIMEOUT).build().ok()?;
    let update = updater.check().await.ok()??;
    let attempt = attempt_file(&app)?;
    if tried_lately(&attempt, &update.version) || app.state::<Running>().elsewhere() {
        return None;
    }
    // Without this record a failing update would be tried at every start.
    fs::write(&attempt, &update.version).ok()?;
    let version = update.version.clone();
    *lock(&app.state::<Found>().0) = Some(update);
    Some(version)
}

/// Download and install what `find_update` found, then start the new version.
/// Only returns if that failed.
#[tauri::command]
pub async fn install_update(app: AppHandle) -> Result<(), String> {
    let found = lock(&app.state::<Found>().0).take();
    let mut update = found.ok_or("There is no update to install.")?;
    update.timeout = Some(DOWNLOAD_TIMEOUT);
    // This also checks the signature.
    let installer = update
        .download(|_, _| {}, || {})
        .await
        .map_err(|e| format!("Couldn't download the update: {e}"))?;
    if app.state::<Running>().elsewhere() {
        return Err("Film Index is also open in another window.".into());
    }
    // On Windows this closes the app, and the installer opens it again.
    update
        .install(installer)
        .map_err(|e| format!("Couldn't install the update: {e}"))?;
    app.restart()
}

/// On Linux only the AppImage can; the packages need an administrator.
fn can_replace_itself() -> bool {
    !cfg!(target_os = "linux") || std::env::var_os("APPIMAGE").is_some()
}

fn attempt_file(app: &AppHandle) -> Option<PathBuf> {
    let config = app.path().app_config_dir().ok()?;
    fs::create_dir_all(&config).ok()?;
    Some(config.join("update-attempt"))
}

fn tried_lately(attempt: &Path, version: &str) -> bool {
    let age = fs::metadata(attempt).and_then(|m| m.modified());
    let recent = age.is_ok_and(|at| at.elapsed().is_ok_and(|age| age < RETRY_AFTER));
    recent && fs::read_to_string(attempt).is_ok_and(|tried| tried == version)
}

/// Knows whether another copy of the app is open. The Windows installer closes
/// every copy, which would cut off a film being saved in the other one.
pub struct Running {
    path: PathBuf,
    /// Held open for as long as the app runs.
    file: Mutex<Option<File>>,
}

impl Running {
    pub fn new(app: &AppHandle) -> tauri::Result<Running> {
        let config = app.path().app_config_dir()?;
        fs::create_dir_all(&config)?;
        Ok(Running::at(config.join("running")))
    }

    fn at(path: PathBuf) -> Running {
        let file = Mutex::new(open(&path, true).ok());
        Running { path, file }
    }

    pub fn elsewhere(&self) -> bool {
        let mut file = lock(&self.file);
        *file = None;
        let elsewhere = open(&self.path, false).is_err();
        *file = open(&self.path, true).ok();
        elsewhere
    }
}

/// Opening a file unshared fails on Windows while anyone else has it open.
/// Other systems replace the app without closing it, so there it always works.
fn open(path: &Path, shared: bool) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.write(true).create(true).truncate(false);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_SHARE_READ_WRITE: u32 = 3;
        options.share_mode(if shared { FILE_SHARE_READ_WRITE } else { 0 });
    }
    #[cfg(not(windows))]
    let _ = shared;
    options.open(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::TempDir;
    use std::time::SystemTime;

    #[test]
    fn tries_a_version_once_a_day() {
        let dir = TempDir::new();
        let attempt = dir.path("update-attempt");
        assert!(!tried_lately(&attempt, "0.4.0"));
        fs::write(&attempt, "0.4.0").unwrap();
        assert!(tried_lately(&attempt, "0.4.0"));
        assert!(!tried_lately(&attempt, "0.4.1"));
        let file = OpenOptions::new().write(true).open(&attempt).unwrap();
        file.set_modified(SystemTime::now() - RETRY_AFTER).unwrap();
        assert!(!tried_lately(&attempt, "0.4.0"));
    }

    #[cfg(windows)]
    #[test]
    fn notices_another_copy_of_the_app() {
        let dir = TempDir::new();
        let first = Running::at(dir.path("running"));
        assert!(!first.elsewhere());
        let second = Running::at(dir.path("running"));
        assert!(first.elsewhere() && second.elsewhere());
        drop(second);
        assert!(!first.elsewhere());
    }
}
