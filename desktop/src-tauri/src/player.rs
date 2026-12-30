//! Playing films in mpv, and handing links and files to the OS.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State, Url, WebviewWindow};

use crate::film::Film;
use crate::films::{Films, Watching};
use crate::lock;
use crate::pace::Profile;
use crate::saves::Store;
use crate::source::{auth_headers, Source};

const NO_MPV: &str = "mpv isn't installed. Get it from mpv.io (on Windows: `winget install mpv.net`) and try again, \
                      or choose \u{201c}Open in default player\u{201d}.";

#[derive(Serialize)]
pub struct PlayerInfo {
    os: &'static str,
    arch: &'static str,
    mpv: bool,
    mpv_path: Option<String>,
    /// Tells the site that watching and saving a film share one download.
    shares: bool,
}

#[tauri::command(async)]
pub fn player_info() -> PlayerInfo {
    let mpv = find_mpv();
    PlayerInfo {
        os: std::env::consts::OS,
        arch: std::env::consts::ARCH,
        mpv: mpv.is_some(),
        mpv_path: mpv.map(|p| p.to_string_lossy().into_owned()),
        shares: true,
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
///
/// mpv gets a film on the site through this app, so that saving it shares the download.
/// `profile` says how the file's size is spread over the film (see pace.rs).
#[tauri::command]
#[allow(clippy::too_many_arguments)] // the names are the site's API
pub async fn open_in_player(
    app: AppHandle,
    window: WebviewWindow,
    films: State<'_, Arc<Films>>,
    url: String,
    title: Option<String>,
    prefer: Option<String>,
    film_id: Option<i64>,
    resume: Option<f64>,
    cf_id: Option<String>,
    cf_secret: Option<String>,
    profile: Option<serde_json::Value>,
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
    let on_site = url.starts_with("http");
    let watch = async {
        let id = film_id.filter(|_| on_site)?;
        let headers = auth_headers(&window, cf_id.clone(), cf_secret.clone()).ok()?;
        let source = Arc::new(Source::new(url.clone(), headers).ok()?);
        films
            .watch(&Store::open(&app).ok()?, id, &source)
            .await
            .ok()
    };
    let watching = watch.await;
    let from = match &watching {
        Some(watching) if !watching.film.is_straight() => From::App,
        _ if on_site => From::Site,
        _ => From::Disk,
    };
    let mut command = Command::new(&mpv);
    if let Some(title) = title {
        command.arg(format!("--force-media-title={title}"));
    }
    if on_site && watching.is_none() {
        // Something went wrong, so mpv has to get it from the site by itself.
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
    let session = film_id.and_then(|id| Session::prepare(&app, id, from));
    if let Some(session) = &session {
        command.args(session.mpv_args());
    }
    command
        .args(["--ytdl=no", "--force-window=immediate"])
        .arg(watching.as_ref().map_or(&url, |watching| &watching.url));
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
    let answering = watching
        .as_ref()
        .zip(session.as_ref())
        .map(|(watching, session)| {
            let film = watching.film.clone();
            let profile = profile.and_then(|p| serde_json::from_value::<Profile>(p).ok());
            let profile = profile.filter(|p| p.fits(film.total));
            tokio::spawn(answer(film, profile, session.ask(), session.answer()))
        });
    std::thread::spawn(move || {
        let _ = child.wait();
        if let Some(answering) = answering {
            answering.abort();
        }
        if let Some(progress) = session.and_then(|s| s.progress()) {
            let _ = app.emit("mpv-progress", progress);
        }
        closed(&app, watching);
    });
    Ok("mpv".to_string())
}

/// mpv has closed. If the app's window was closed before that, the app was only still there
/// for mpv (see lib.rs), so now it can go.
fn closed(app: &AppHandle, watching: Option<Watching>) {
    drop(watching);
    let hidden = || {
        let window = app.get_webview_window("main");
        window.is_some_and(|window| window.is_visible().is_ok_and(|visible| !visible))
    };
    if hidden() {
        // Time for the site to be told where they stopped, and maybe for the app to be opened again.
        std::thread::sleep(Duration::from_secs(3));
        if hidden() && !app.state::<Arc<Films>>().is_playing(None) {
            app.exit(0);
        }
    }
}

/// Answer waiting.lua, which wants to know whether to play or wait: `<question> play`, or
/// `<question> wait` with what to tell the viewer on the next lines.
async fn answer(film: Arc<Film>, profile: Option<Profile>, ask: PathBuf, answer: PathBuf) {
    let mut last = String::new();
    loop {
        tokio::time::sleep(Duration::from_millis(50)).await;
        let Some((question, now, length)) = fs::read_to_string(&ask)
            .ok()
            .and_then(|text| parse_question(&text))
        else {
            continue;
        };
        let reply = match film.hold(now, length, profile.as_ref()) {
            Some(message) => format!("{question} wait\n{message}"),
            None => format!("{question} play\n"),
        };
        if reply != last && fs::write(&answer, &reply).is_ok() {
            last = reply;
        }
    }
}

/// `<question> <seconds into the film> <length>`, or None if it is still being written.
fn parse_question(text: &str) -> Option<(u64, f64, f64)> {
    let mut parts = text.strip_suffix('\n')?.split(' ');
    let question = (
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
    );
    parts.next().is_none().then_some(question)
}

/// Where mpv gets a film.
#[derive(Clone, Copy, PartialEq)]
enum From {
    Disk,
    Site,
    /// From this app, which stores what comes from the site.
    App,
}

/// Options for playing a film, as a Lua table for defaults.lua. It skips a whole
/// group if the user's own mpv config sets any of it.
fn mpv_defaults(from: From) -> String {
    let mut groups = vec![r#"{hwdec = "auto-safe"}"#];
    if from == From::Site {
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
    fn prepare(app: &AppHandle, id: i64, from: From) -> Option<Session> {
        let dir = app
            .path()
            .app_cache_dir()
            .ok()?
            .join("films-wl")
            .join(id.to_string());
        Session::create(id, dir, from).ok()
    }

    fn create(id: i64, dir: PathBuf, from: From) -> std::io::Result<Session> {
        fs::create_dir_all(&dir)?;
        for old in fs::read_dir(&dir)?.flatten() {
            let _ = fs::remove_file(old.path());
        }
        let session = Session { id, dir };
        // One script, because mpv.net only loads the last --script it is given.
        let mut script = format!(
            "local MARKER = [==[{}]==]\nlocal DEFAULTS = {}\n{}\n{}",
            session.marker().display(),
            mpv_defaults(from),
            include_str!("finished.lua"),
            include_str!("defaults.lua")
        );
        if from == From::App {
            script += &format!(
                "\nlocal ASK, ANSWER = [==[{}]==], [==[{}]==]\n{}",
                session.ask().display(),
                session.answer().display(),
                include_str!("waiting.lua")
            );
        }
        fs::write(session.script(), script)?;
        Ok(session)
    }

    fn script(&self) -> PathBuf {
        self.dir.join("films.lua")
    }

    fn marker(&self) -> PathBuf {
        self.dir.join("finished")
    }

    fn ask(&self) -> PathBuf {
        self.dir.join("ask")
    }

    fn answer(&self) -> PathBuf {
        self.dir.join("answer")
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
        let session = Session::create(7, dir.path("7"), From::Site).unwrap();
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
        let session = Session::create(7, dir.path("7"), From::Site).unwrap();
        assert!(session.progress().is_none());
        fs::write(session.marker(), "").unwrap();
        assert_eq!(
            json(&session),
            serde_json::json!({"id": 7, "position": 0.0, "finished": true})
        );
    }

    #[test]
    fn mpv_gets_a_big_cache_only_straight_from_the_site() {
        let dir = TempDir::new();
        let script = |from| {
            let session = Session::create(7, dir.path("7"), from).unwrap();
            let args = session.mpv_args();
            let mut scripts = args.iter().filter_map(|a| a.strip_prefix("--script="));
            let script = fs::read_to_string(scripts.next().unwrap()).unwrap();
            assert_eq!(scripts.next(), None, "mpv.net only loads the last script");
            assert!(script.contains("eof-reached"), "still marks finished films");
            script
        };
        let stream = script(From::Site);
        assert!(!stream.contains("ANSWER"), "nobody would answer");
        for option in [
            r#"{hwdec = "auto-safe"}"#,
            r#"["demuxer-max-bytes"] = "512MiB""#,
            r#"["demuxer-max-back-bytes"] = "256MiB""#,
        ] {
            assert!(stream.contains(option), "{option}");
        }
        for from in [From::Disk, From::App] {
            let script = script(from);
            assert!(script.contains(r#"{hwdec = "auto-safe"}"#));
            assert!(!script.contains("demuxer-max"));
            assert_eq!(script.contains("local ASK, ANSWER = "), from == From::App);
        }
    }

    /// mpv, controlled through its pipe.
    #[cfg(windows)]
    struct Mpv {
        process: std::process::Child,
        pipe: fs::File,
    }

    #[cfg(windows)]
    impl Mpv {
        fn ask(&mut self, command: serde_json::Value) -> serde_json::Value {
            use std::io::{Read, Write};
            let line = serde_json::json!({"command": command, "request_id": 9}).to_string();
            self.pipe.write_all((line + "\n").as_bytes()).unwrap();
            loop {
                let mut line = Vec::new();
                let mut byte = [0];
                while byte[0] != b'\n' {
                    self.pipe.read_exact(&mut byte).unwrap();
                    line.push(byte[0]);
                }
                let reply: serde_json::Value = serde_json::from_slice(&line).unwrap();
                if reply["request_id"] == 9 {
                    return reply["data"].clone();
                }
            }
        }

        fn get(&mut self, name: &str) -> serde_json::Value {
            self.ask(serde_json::json!(["get_property", name]))
        }

        /// Wait until it is, or isn't, playing, and say how long that took.
        async fn until_playing(&mut self, playing: bool) -> f64 {
            let started = std::time::Instant::now();
            loop {
                let idle = self.get("core-idle").as_bool().unwrap_or(true);
                if idle != playing {
                    return started.elapsed().as_secs_f64();
                }
                assert!(started.elapsed().as_secs() < 120, "it never happened");
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }
    }

    /// Plays FILMS_TEST_FILM (about 100 s and 1 MB/s) in FILMS_TEST_MPV from a slow site:
    /// `cargo test real_mpv -- --ignored --nocapture`.
    #[cfg(windows)]
    #[ignore = "needs mpv and a film"]
    #[tokio::test(flavor = "multi_thread")]
    async fn real_mpv() {
        use crate::film::{Saving, Wanted};
        use serde_json::json;
        use std::time::Instant;
        let variable = |name| std::env::var_os(name).expect(name);
        let film = fs::read(variable("FILMS_TEST_FILM")).unwrap();
        let mpv = PathBuf::from(variable("FILMS_TEST_MPV"));
        let dir = TempDir::new();
        let store = Store::at(&dir.path("config"), &dir.path("cache")).unwrap();
        let total = film.len() as u64;
        let site = crate::tests::Site::start(film.clone(), 3_000_000);
        let films = Arc::<Films>::default();
        let source = Source::new(site.url.clone(), Default::default()).unwrap();
        let source = Arc::new(source);
        let watching = films.watch(&store, 1, &source).await.ok().unwrap();
        let session = Session::create(1, dir.path("session"), From::App).unwrap();
        let answering = answer(watching.film.clone(), None, session.ask(), session.answer());
        let answering = tokio::spawn(answering);

        let pipe = format!(r"\\.\pipe\films-test-{}", std::process::id());
        let mut command = Command::new(mpv);
        command.env("MPVNET_HOME", dir.path("mpvnet"));
        fs::create_dir_all(dir.path("mpvnet")).unwrap();
        command.args([
            "--no-config",
            "--vo=null",
            "--ao=null",
            "--mute=yes",
            "--ytdl=no",
        ]);
        command.args(["--process-instance=multi", "--force-window=no"]);
        command.arg(format!("--input-ipc-server={pipe}"));
        command.args(session.mpv_args()).arg(&watching.url);
        let process = command.spawn().unwrap();
        let pipe = loop {
            let mut options = fs::OpenOptions::new();
            match options.read(true).write(true).open(&pipe) {
                Ok(pipe) => break pipe,
                Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
            }
        };
        let mut mpv = Mpv { process, pipe };

        println!("start: played after {:.1} s", mpv.until_playing(true).await);
        for place in [70, 20, 71] {
            mpv.ask(json!(["seek", place, "absolute"]));
            // It should start once, and not stop again.
            let (skipped, mut starts, mut playing) = (Instant::now(), Vec::new(), true);
            while skipped.elapsed().as_secs() < 6 {
                let now = mpv.get("core-idle") == false;
                if now && !playing {
                    starts.push(skipped.elapsed().as_secs_f64());
                }
                playing = now;
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            let at = mpv.get("time-pos").as_f64().unwrap();
            println!("skip to {place}: played after {starts:.1?} s, now at {at:.1}");
            assert!(playing && at > place as f64 && starts.len() <= 1);
        }

        // Too slow to keep up: it waits, says how long, and takes no for an answer.
        site.speed
            .store(500_000, std::sync::atomic::Ordering::Relaxed);
        tokio::time::sleep(Duration::from_secs(8)).await;
        mpv.ask(json!(["seek", 60, "absolute"]));
        tokio::time::sleep(Duration::from_secs(3)).await;
        let text = fs::read_to_string(session.answer()).unwrap();
        println!("slow: {:?}, paused {}", text, mpv.get("pause"));
        if text.contains("wait") {
            assert_eq!(mpv.get("pause"), true);
            assert!(text.contains(": about "), "{text}");
            mpv.ask(json!(["set_property", "pause", false]));
            tokio::time::sleep(Duration::from_secs(1)).await;
            assert_eq!(mpv.get("pause"), false, "stays playing");
            // Then it runs out, and waits by itself.
            println!("ran out after {:.1} s", mpv.until_playing(false).await);
            tokio::time::sleep(Duration::from_secs(8)).await;
            println!("then: {:?}", fs::read_to_string(session.answer()).unwrap());
        }

        // Fast again, and saved from here on: it plays on by itself, and closes while saving.
        site.speed
            .store(6_000_000, std::sync::atomic::Ordering::Relaxed);
        println!("fast: played after {:.1} s", mpv.until_playing(true).await);
        let path = dir.path("films").join("Test.mkv");
        let wanted = Wanted {
            path: path.clone(),
            title: None,
            move_part: false,
        };
        let film_saved = films.save(&store, 1, &wanted, &source).await.ok().unwrap();
        tokio::time::sleep(Duration::from_secs(2)).await;
        mpv.ask(json!(["quit"]));
        mpv.process.wait().unwrap();
        answering.abort();
        println!("stopped at {:?}", session.progress().unwrap().position);
        drop(watching);
        while film_saved.saving() == Saving::Yes {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(fs::read(&path).unwrap() == film);
        println!("sent, and sent twice: {:?} of {total}", site.count());
        assert_eq!(site.count(), (total, 0));
    }

    #[test]
    fn reads_questions() {
        assert_eq!(
            parse_question("3 61.500 5400.000\n"),
            Some((3, 61.5, 5400.0))
        );
        for unfinished in [
            "",
            "3 61.5",
            "3 61.500 5400.000",
            "3 61.5\n",
            "x 1 2\n",
            "1 2 3 4\n",
        ] {
            assert_eq!(parse_question(unfinished), None, "{unfinished}");
        }
    }
}
