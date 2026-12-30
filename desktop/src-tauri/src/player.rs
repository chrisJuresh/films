//! Playing films in mpv, and handing links and files to the OS.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Url, WebviewWindow};

use crate::lock;
use crate::saves::Store;

const NO_MPV: &str = "mpv isn't installed. Get it from mpv.io (on Windows: `winget install mpv.net`) and try again, \
                      or choose \u{201c}Open in default player\u{201d}.";

#[derive(Serialize)]
pub struct PlayerInfo {
    os: &'static str,
    arch: &'static str,
    mpv: bool,
    mpv_path: Option<String>,
}

#[tauri::command(async)]
pub fn player_info() -> PlayerInfo {
    let mpv = find_mpv();
    PlayerInfo {
        os: std::env::consts::OS,
        arch: std::env::consts::ARCH,
        mpv: mpv.is_some(),
        mpv_path: mpv.map(|p| p.to_string_lossy().into_owned()),
    }
}

/// Only a hit is remembered, so mpv can be installed while the app is open.
fn find_mpv() -> Option<PathBuf> {
    static FOUND: Mutex<Option<PathBuf>> = Mutex::new(None);
    let mut found = lock(&FOUND);
    if !found.as_deref().is_some_and(is_program) {
        *found = mpv_candidates().into_iter().find(|p| is_program(p));
    }
    found.clone()
}

fn is_program(path: &Path) -> bool {
    // Windows can't follow Store app aliases, but they do run.
    path.is_file() || (cfg!(windows) && path.symlink_metadata().is_ok_and(|m| !m.is_dir()))
}

fn mpv_candidates() -> Vec<PathBuf> {
    let name = if cfg!(windows) { "mpv.exe" } else { "mpv" };
    let path = std::env::var_os("PATH").unwrap_or_default();
    let mut candidates: Vec<PathBuf> = std::env::split_paths(&path)
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(name))
        .collect();
    #[cfg(windows)]
    for (root, paths) in [
        (
            "LOCALAPPDATA",
            &[
                r"Programs\mpv\mpv.exe",
                r"Programs\mpv.net\mpvnet.exe",
                r"Microsoft\WinGet\Links\mpv.exe",
            ][..],
        ),
        (
            "USERPROFILE",
            &[r"scoop\shims\mpv.exe", r"scoop\apps\mpv\current\mpv.exe"],
        ),
        ("ProgramData", &[r"chocolatey\bin\mpv.exe"]),
        (
            "ProgramFiles",
            &[
                r"mpv\mpv.exe",
                r"mpv.net\mpvnet.exe",
                r"WinGet\Links\mpv.exe",
            ],
        ),
        ("SystemDrive", &[r"\mpv\mpv.exe"]),
    ] {
        if let Some(root) = std::env::var_os(root) {
            candidates.extend(paths.iter().map(|p| PathBuf::from(&root).join(p)));
        }
    }
    #[cfg(target_os = "macos")]
    candidates.extend(
        [
            "/opt/homebrew/bin/mpv",
            "/usr/local/bin/mpv",
            "/Applications/mpv.app/Contents/MacOS/mpv",
        ]
        .map(PathBuf::from),
    );
    #[cfg(all(unix, not(target_os = "macos")))]
    candidates.extend(["/usr/bin/mpv", "/usr/local/bin/mpv", "/snap/bin/mpv"].map(PathBuf::from));
    candidates
}

/// The window's Cloudflare Access cookies as a `Cookie:` header, so mpv and the
/// downloader are signed in as the user.
pub fn cf_cookie_header(window: &WebviewWindow) -> Option<String> {
    let cookies = window.cookies().ok()?;
    let cookies: Vec<String> = cookies
        .iter()
        .filter(|c| c.name().starts_with("CF_"))
        .map(|c| format!("{}={}", c.name(), c.value()))
        .collect();
    (!cookies.is_empty()).then(|| cookies.join("; "))
}

/// Open a file, folder or link with whatever the OS uses for it.
pub fn open_default(target: impl AsRef<std::ffi::OsStr>) -> Result<(), String> {
    open::that_detached(target).map_err(|e| format!("Couldn't open it: {e}"))
}

/// A link that is safe to hand to the OS.
fn external_url(url: &str) -> Option<Url> {
    Url::parse(url)
        .ok()
        .filter(|u| ["http", "https", "magnet"].contains(&u.scheme()))
}

/// Open a web or magnet link in the user's browser or torrent app.
#[tauri::command(async)]
pub fn open_external(url: String) -> Result<(), String> {
    let url = external_url(&url).ok_or("Only web and magnet links can be opened.")?;
    open_default(url.as_str())
}

#[derive(Serialize, Clone)]
struct MpvProgress {
    id: i64,
    position: f64,
    /// Only sent when true: the film played to its end (`position` may be 0).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    finished: bool,
}

/// Play a URL or saved file in mpv, or with `prefer: "default"` in the OS's
/// default app. When mpv closes, `mpv-progress` reports where it stopped.
#[tauri::command(async)]
#[allow(clippy::too_many_arguments)] // the names are the site's API
pub fn open_in_player(
    app: AppHandle,
    window: WebviewWindow,
    url: String,
    title: Option<String>,
    prefer: Option<String>,
    film_id: Option<i64>,
    resume: Option<f64>,
    cf_id: Option<String>,
    cf_secret: Option<String>,
) -> Result<String, String> {
    if prefer.as_deref() == Some("default") {
        // Opening a file can run it, so only films we saved ourselves.
        if let Some(url) = external_url(&url) {
            open_default(url.as_str())?;
        } else if Store::open(&app)?
            .list()
            .iter()
            .any(|film| film.complete && film.path == url)
        {
            open_default(&url)?;
        } else {
            return Err("That film isn't saved on this PC.".to_string());
        }
        return Ok("system default".to_string());
    }

    if url.starts_with('-') {
        return Err("That isn't something mpv can play.".to_string());
    }
    let mpv = find_mpv().ok_or(NO_MPV)?;
    let mut command = Command::new(&mpv);
    if let Some(title) = title {
        command.arg(format!("--force-media-title={title}"));
    }
    if url.starts_with("http") {
        // A service token is more reliable than the session cookie.
        if let (Some(id), Some(secret)) = (cf_id, cf_secret) {
            command.arg(format!("--http-header-fields=CF-Access-Client-Id: {id}"));
            command.arg(format!(
                "--http-header-fields-append=CF-Access-Client-Secret: {secret}"
            ));
        } else if let Some(cookie) = cf_cookie_header(&window) {
            command.arg(format!("--http-header-fields=Cookie: {cookie}"));
        }
    }
    if let Some(resume) = resume.filter(|&seconds| seconds > 5.0) {
        command.arg(format!("--start={resume}"));
    }
    if mpv.with_file_name("mpvnet.dll").exists() {
        // mpv.net would hand the film to a window that is already open, without
        // these options, and exit at once.
        command.arg("--process-instance=multi");
    }
    let session = film_id.and_then(|id| Session::prepare(&app, id, &url));
    if let Some(session) = &session {
        command.args(session.mpv_args());
    }
    command
        .args(["--ytdl=no", "--force-window=immediate"])
        .arg(&url);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: no console next to mpv
    }
    let mut child = command.spawn().map_err(|e| {
        format!(
            "Found mpv at {} but it failed to launch: {e}",
            mpv.display()
        )
    })?;
    std::thread::spawn(move || {
        let _ = child.wait();
        if let Some(progress) = session.and_then(|s| s.progress()) {
            let _ = app.emit("mpv-progress", progress);
        }
    });
    Ok("mpv".to_string())
}

/// Options for playing `url`, as a Lua table for defaults.lua. It skips a whole
/// group if the user's own mpv config sets any of it.
fn mpv_defaults(url: &str) -> String {
    let mut groups = vec![r#"{hwdec = "auto-safe"}"#];
    if url.starts_with("http") {
        // About a minute of a 4K remux ahead, and half that behind for seeking
        // back; mpv's own 150 MiB is under 20 seconds. At most 768 MiB of memory.
        groups.push(r#"{["demuxer-max-bytes"] = "512MiB", ["demuxer-max-back-bytes"] = "256MiB"}"#);
    }
    format!("{{{}}}", groups.join(", "))
}

/// One playing of a film: a folder where mpv leaves the position it stopped at
/// (its "watch later" file) and our script leaves a marker if the film finished.
/// The script also sets `mpv_defaults`.
struct Session {
    id: i64,
    dir: PathBuf,
}

impl Session {
    fn prepare(app: &AppHandle, id: i64, url: &str) -> Option<Session> {
        let dir = app
            .path()
            .app_cache_dir()
            .ok()?
            .join("films-wl")
            .join(id.to_string());
        Session::create(id, dir, url).ok()
    }

    fn create(id: i64, dir: PathBuf, url: &str) -> std::io::Result<Session> {
        fs::create_dir_all(&dir)?;
        for old in fs::read_dir(&dir)?.flatten() {
            let _ = fs::remove_file(old.path());
        }
        let session = Session { id, dir };
        // One script, because mpv.net only loads the last --script it is given.
        let script = format!(
            "local MARKER = [==[{}]==]\nlocal DEFAULTS = {}\n{}\n{}",
            session.marker().display(),
            mpv_defaults(url),
            include_str!("finished.lua"),
            include_str!("defaults.lua")
        );
        fs::write(session.script(), script)?;
        Ok(session)
    }

    fn script(&self) -> PathBuf {
        self.dir.join("films.lua")
    }

    fn marker(&self) -> PathBuf {
        self.dir.join("finished")
    }

    fn mpv_args(&self) -> [String; 3] {
        [
            "--save-position-on-quit".to_string(),
            format!("--watch-later-directory={}", self.dir.display()),
            format!("--script={}", self.script().display()),
        ]
    }

    /// Where mpv stopped, once it has closed. None if it never got going.
    fn progress(&self) -> Option<MpvProgress> {
        let position = fs::read_dir(&self.dir).ok()?.flatten().find_map(|file| {
            let text = fs::read_to_string(file.path()).ok()?;
            text.lines()
                .find_map(|line| line.strip_prefix("start=")?.trim().parse::<f64>().ok())
        });
        let finished = self.marker().exists();
        (finished || position.is_some()).then(|| MpvProgress {
            id: self.id,
            position: position.unwrap_or(0.0),
            finished,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::TempDir;

    #[test]
    fn only_web_and_magnet_links_are_external() {
        let opens = |url| external_url(url).map(|u| u.to_string());
        assert_eq!(
            opens("https://x.uk/?a=1&b=2").unwrap(),
            "https://x.uk/?a=1&b=2"
        );
        assert_eq!(
            opens("magnet:?xt=urn:btih:abc&dn=x").unwrap(),
            "magnet:?xt=urn:btih:abc&dn=x"
        );
        assert!(!opens("https://x.uk/\" & calc")
            .unwrap()
            .contains(['"', ' ']));
        for bad in [
            "file:///C:/Windows/System32/calc.exe",
            r"C:\x.exe",
            "calc",
            "javascript:alert(1)",
            "ms-settings:",
            "",
        ] {
            assert_eq!(opens(bad), None, "{bad}");
        }
    }

    #[test]
    fn progress_reads_what_mpv_left() {
        let dir = TempDir::new();
        let session = Session::create(7, dir.path("7"), "https://x.uk/f").unwrap();
        assert!(session.progress().is_none());

        fs::write(
            session.dir.join("ABC123"),
            "# title\nstart=61.5\nvolume=80\n",
        )
        .unwrap();
        let json = |s: &Session| serde_json::to_value(s.progress().unwrap()).unwrap();
        assert_eq!(
            json(&session),
            serde_json::json!({"id": 7, "position": 61.5})
        );

        // The next playing starts clean.
        let session = Session::create(7, dir.path("7"), "https://x.uk/f").unwrap();
        assert!(session.progress().is_none());
        fs::write(session.marker(), "").unwrap();
        assert_eq!(
            json(&session),
            serde_json::json!({"id": 7, "position": 0.0, "finished": true})
        );
    }

    #[test]
    fn mpv_gets_a_big_cache_only_for_streams() {
        let dir = TempDir::new();
        let script = |url: &str| {
            let session = Session::create(7, dir.path("7"), url).unwrap();
            let args = session.mpv_args();
            let mut scripts = args.iter().filter_map(|a| a.strip_prefix("--script="));
            let script = fs::read_to_string(scripts.next().unwrap()).unwrap();
            assert_eq!(scripts.next(), None, "mpv.net only loads the last script");
            assert!(script.contains("eof-reached"), "still marks finished films");
            script
        };
        let stream = script("https://x.uk/f");
        for option in [
            r#"{hwdec = "auto-safe"}"#,
            r#"["demuxer-max-bytes"] = "512MiB""#,
            r#"["demuxer-max-back-bytes"] = "256MiB""#,
        ] {
            assert!(stream.contains(option), "{option}");
        }
        let saved = script(r"C:\Films\Ran (1985).mkv");
        assert!(saved.contains(r#"{hwdec = "auto-safe"}"#));
        assert!(!saved.contains("demuxer-max"));
    }
}
