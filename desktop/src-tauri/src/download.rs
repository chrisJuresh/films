//! "Save to PC": resumable downloads, one per film at a time.

use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use reqwest::header::{HeaderMap, HeaderValue, CONTENT_RANGE, CONTENT_TYPE, COOKIE, RANGE};
use reqwest::{Client, StatusCode};
use serde::Serialize;
use tauri::{AppHandle, Emitter, WebviewWindow};
use tokio::sync::watch;

use crate::saves::{file_size, file_stem, free_path, reserve_part, same_dir, Store};
use crate::{lock, player};

const CANCELLED: &str = "cancelled";
const LOGIN_NEEDED: &str =
    "Cloudflare Access blocked the app — no login session. Set up a CF Access service token.";

/// Give up after this many failures in a row without getting any further.
const MAX_FAILURES: u32 = 6;

type Outcome = Result<String, String>;

struct Running {
    cancel: watch::Sender<bool>,
    outcome: watch::Receiver<Option<Outcome>>,
}

static RUNNING: Mutex<BTreeMap<i64, Running>> = Mutex::new(BTreeMap::new());

pub fn is_running(id: i64) -> bool {
    lock(&RUNNING).contains_key(&id)
}

/// Our place in RUNNING, given up when dropped.
struct Slot {
    id: i64,
    outcome: watch::Sender<Option<Outcome>>,
}

impl Slot {
    /// Claim the film, or get the outcome-to-be of the save already running.
    fn claim(id: i64) -> Result<(Slot, watch::Receiver<bool>), watch::Receiver<Option<Outcome>>> {
        let mut running = lock(&RUNNING);
        if let Some(save) = running.get(&id) {
            return Err(save.outcome.clone());
        }
        let (cancel, cancelled) = watch::channel(false);
        let (outcome, receiver) = watch::channel(None);
        running.insert(
            id,
            Running {
                cancel,
                outcome: receiver,
            },
        );
        Ok((Slot { id, outcome }, cancelled))
    }

    fn finish(self, outcome: Outcome) {
        lock(&RUNNING).remove(&self.id);
        self.outcome.send_replace(Some(outcome));
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        // Only still ours if finish() never ran (a panic).
        if self.outcome.borrow().is_none() {
            lock(&RUNNING).remove(&self.id);
        }
    }
}

async fn wait_for(mut outcome: watch::Receiver<Option<Outcome>>) -> Outcome {
    match outcome.wait_for(Option::is_some).await {
        Ok(outcome) => outcome.clone().expect("just checked"),
        Err(_) => Err("The save stopped unexpectedly.".to_string()),
    }
}

#[derive(Serialize, Clone)]
struct DownloadProgress {
    id: i64,
    received: u64,
    total: u64,
    done: bool,
    error: Option<String>,
}

/// Save a film to this PC and return its path. Continues an interrupted save
/// where it left off: in the folder it was in, or with `move_part` in `dest`, taking
/// what was already downloaded along. Emits `films-download-progress`, always ending with `done: true` (and `error` if it failed).
#[tauri::command]
#[allow(clippy::too_many_arguments)] // the names are the site's API
pub async fn download_to_pc(
    app: AppHandle,
    window: WebviewWindow,
    url: String,
    id: i64,
    ext: Option<String>,
    dest: Option<String>,
    title: Option<String>,
    move_part: Option<bool>,
    cf_id: Option<String>,
    cf_secret: Option<String>,
) -> Result<String, String> {
    let (slot, cancel) = match Slot::claim(id) {
        Ok(claimed) => claimed,
        Err(running) => return wait_for(running).await,
    };
    let (mut received, mut total) = (0, 0);
    let emit = |received, total, done, error| {
        let _ = app.emit(
            "films-download-progress",
            DownloadProgress {
                id,
                received,
                total,
                done,
                error,
            },
        );
    };
    let mut report = |r, t| {
        (received, total) = (r, t);
        emit(r, t, false, None);
    };
    let outcome = async {
        let store = Store::open(&app)?;
        let dir = dest
            .filter(|d| !d.trim().is_empty())
            .map_or_else(|| store.cache.clone(), PathBuf::from);
        let source = Source::new(url, auth_headers(&window, cf_id, cf_secret)?)?;
        let wanted = Wanted {
            dir,
            title,
            ext,
            move_part: move_part.unwrap_or(false),
        };
        save(&store, id, wanted, source, cancel, &mut report).await
    }
    .await;
    emit(received, total, true, outcome.as_ref().err().cloned());
    slot.finish(outcome.clone());
    outcome
}

/// Stop saving a film and delete what was downloaded so far. Also clears away an
/// interrupted save. The save itself ends with the error "cancelled".
#[tauri::command]
pub async fn cancel_download(app: AppHandle, id: i64) -> Result<(), String> {
    let running = lock(&RUNNING).get(&id).map(|save| {
        save.cancel.send_replace(true);
        save.outcome.clone()
    });
    if let Some(outcome) = running {
        let _ = wait_for(outcome).await;
    }
    discard_part(&Store::open(&app)?, id)
}

fn discard_part(store: &Store, id: i64) -> Result<(), String> {
    while let Some(part) = store.find_part(id) {
        fs::remove_file(&part).map_err(|e| format!("Couldn't delete {}: {e}", part.display()))?;
    }
    store.update(id, |save| (save.part, save.total) = (None, None))
}

fn auth_headers(
    window: &WebviewWindow,
    id: Option<String>,
    secret: Option<String>,
) -> Result<HeaderMap, String> {
    let value = |v: &str| {
        let mut value = HeaderValue::from_str(v)
            .map_err(|_| "The Cloudflare login isn't valid.".to_string())?;
        value.set_sensitive(true);
        Ok::<_, String>(value)
    };
    let mut headers = HeaderMap::new();
    if let (Some(id), Some(secret)) = (id, secret) {
        headers.insert("CF-Access-Client-Id", value(&id)?);
        headers.insert("CF-Access-Client-Secret", value(&secret)?);
    } else if let Some(cookie) = player::cf_cookie_header(window) {
        headers.insert(COOKIE, value(&cookie)?);
    }
    Ok(headers)
}

struct Source {
    client: Client,
    url: String,
    /// Pause after the first failure; doubles each time.
    backoff: Duration,
}

impl Source {
    fn new(url: String, headers: HeaderMap) -> Result<Source, String> {
        let client = Client::builder()
            .user_agent("films-desktop")
            .default_headers(headers)
            .connect_timeout(Duration::from_secs(20))
            .read_timeout(Duration::from_secs(60))
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Source {
            client,
            url,
            backoff: Duration::from_secs(1),
        })
    }
}

struct Wanted {
    dir: PathBuf,
    title: Option<String>,
    ext: Option<String>,
    /// Bring an unfinished save to `dir` instead of finishing it where it is.
    move_part: bool,
}

impl Wanted {
    fn path(&self, id: i64) -> PathBuf {
        let stem = self
            .title
            .as_deref()
            .and_then(file_stem)
            .unwrap_or_else(|| id.to_string());
        let ext: String = self
            .ext
            .iter()
            .flat_map(|e| e.chars())
            .filter(char::is_ascii_alphanumeric)
            .take(5)
            .collect();
        let ext = if ext.is_empty() { "mp4" } else { &ext };
        self.dir.join(format!("{stem}.{ext}"))
    }
}

type Report<'a> = &'a mut (dyn FnMut(u64, u64) + Send);

/// Why an attempt ended early.
enum Stop {
    Cancelled,
    Retry(String),
    Fail(String),
}

async fn save(
    store: &Store,
    id: i64,
    wanted: Wanted,
    source: Source,
    mut cancel: watch::Receiver<bool>,
    report: Report<'_>,
) -> Outcome {
    let text = |path: &Path| path.to_string_lossy().into_owned();
    if let Some(saved) = store.find_saved(id) {
        if saved.parent().is_some_and(|dir| same_dir(dir, &wanted.dir)) {
            let size = file_size(&saved);
            report(size, size);
            return Ok(text(&saved));
        }
    }

    let reserve = || {
        fs::create_dir_all(&wanted.dir)
            .and_then(|()| reserve_part(&wanted.path(id)))
            .map_err(|e| format!("Couldn't save to {}: {e}", wanted.dir.display()))
    };
    let part = match store.find_part(id) {
        Some(part)
            if wanted.move_part && !part.parent().is_some_and(|d| same_dir(d, &wanted.dir)) =>
        {
            let target = reserve()?;
            match move_part(store, id, &part, &target, &mut cancel, report).await {
                Ok(()) => target,
                Err(stop) => {
                    let _ = fs::remove_file(&target);
                    return match stop {
                        Stop::Cancelled => cancelled(store, id),
                        Stop::Retry(error) | Stop::Fail(error) => Err(error),
                    };
                }
            }
        }
        Some(part) => part,
        None => reserve()?,
    };
    store.update(id, |save| {
        let part = Some(text(&part));
        if save.part != part {
            (save.part, save.total) = (part, None);
        }
        save.title = wanted.title.or(save.title.take());
    })?;

    let mut download = Download {
        store,
        id,
        part: &part,
        total: store.entry(id).total,
    };
    let mut furthest = file_size(&part);
    let mut failures = 0;
    loop {
        let error = match download.attempt(&source, &mut cancel, report).await {
            Ok(()) => break,
            Err(Stop::Cancelled) => return cancelled(store, id),
            Err(Stop::Fail(error)) => return failed(store, id, &part, error),
            Err(Stop::Retry(error)) => error,
        };
        let size = file_size(&part);
        failures = if size > furthest { 1 } else { failures + 1 };
        furthest = furthest.max(size);
        if failures >= MAX_FAILURES {
            let error =
                format!("Download kept failing — gave up after {failures} tries ({error}).");
            return failed(store, id, &part, error);
        }
        let pause = source.backoff * 2u32.pow(failures - 1);
        if tokio::time::timeout(pause, wait_until_cancelled(&mut cancel))
            .await
            .is_ok()
        {
            return cancelled(store, id);
        }
    }

    let path = free_path(&part.with_extension(""));
    fs::rename(&part, &path)
        .map_err(|e| format!("Couldn't finish saving {}: {e}", path.display()))?;
    store.update(id, |save| {
        save.path = Some(text(&path));
        (save.part, save.total) = (None, None);
    })?;
    Ok(text(&path))
}

/// Move an unfinished save over the empty file `target`. If that fails, the old part
/// is still there and still the registered one.
async fn move_part(
    store: &Store,
    id: i64,
    part: &Path,
    target: &Path,
    cancel: &mut watch::Receiver<bool>,
    report: Report<'_>,
) -> Result<(), Stop> {
    let register = || {
        store
            .update(id, |save| {
                save.part = Some(target.to_string_lossy().into_owned())
            })
            .map_err(Stop::Fail)
    };
    // Within one drive a rename is instant; otherwise copy, then remove the old part.
    if fs::rename(part, target).is_ok() {
        return register().inspect_err(|_| {
            let _ = fs::rename(target, part);
        });
    }
    let move_error =
        |e: std::io::Error| Stop::Fail(format!("Couldn't move what's already saved: {e}"));
    let total = store.entry(id).total.unwrap_or(0);
    let mut reader = File::open(part).map_err(move_error)?;
    let mut writer = open_part(target, 0).map_err(move_error)?;
    let mut buffer = vec![0; 4 * 1024 * 1024];
    let (mut copied, mut reported) = (0, 0);
    loop {
        let n = reader.read(&mut buffer).map_err(move_error)?;
        if n == 0 {
            break;
        }
        writer.write_all(&buffer[..n]).map_err(move_error)?;
        copied += n as u64;
        if copied - reported > 8_000_000 {
            reported = copied;
            report(copied, total);
        }
        tokio::task::yield_now().await; // let other saves, and cancelling, have a turn
        if *cancel.borrow() {
            return Err(Stop::Cancelled);
        }
    }
    writer.sync_all().map_err(move_error)?;
    drop((reader, writer));
    if file_size(target) != file_size(part) {
        return Err(Stop::Fail(
            "Couldn't move what's already saved: the copy came out a different size".to_string(),
        ));
    }
    register()?;
    let _ = fs::remove_file(part);
    Ok(())
}

/// Keep the part to resume from, unless nothing was downloaded.
fn failed(store: &Store, id: i64, part: &Path, error: String) -> Outcome {
    if file_size(part) == 0 {
        let _ = discard_part(store, id);
    }
    Err(error)
}

fn cancelled(store: &Store, id: i64) -> Outcome {
    let _ = discard_part(store, id); // cancel_download tries again and reports failure
    Err(CANCELLED.to_string())
}

async fn wait_until_cancelled(cancel: &mut watch::Receiver<bool>) {
    if cancel.wait_for(|&cancelled| cancelled).await.is_err() {
        std::future::pending::<()>().await; // nobody left who could cancel
    }
}

struct Download<'a> {
    store: &'a Store,
    id: i64,
    part: &'a Path,
    /// Full size of the film, once the server has told us.
    total: Option<u64>,
}

impl Download<'_> {
    /// One request, appending to the part file. Ok once the file is complete.
    async fn attempt(
        &mut self,
        source: &Source,
        cancel: &mut watch::Receiver<bool>,
        report: Report<'_>,
    ) -> Result<(), Stop> {
        let have = file_size(self.part);
        let mut request = source.client.get(&source.url);
        if have > 0 {
            request = request.header(RANGE, format!("bytes={have}-"));
        }
        let mut response = tokio::select! {
            response = request.send() => response.map_err(|e| Stop::Retry(e.without_url().to_string()))?,
            () = wait_until_cancelled(cancel) => return Err(Stop::Cancelled),
        };

        let status = response.status();
        let header = |name| {
            response
                .headers()
                .get(name)
                .and_then(|v: &HeaderValue| v.to_str().ok())
        };
        let range = header(CONTENT_RANGE).and_then(parse_content_range);
        if status == StatusCode::RANGE_NOT_SATISFIABLE {
            if have > 0 && range.is_some_and(|r| r.total == Some(have)) {
                return Ok(());
            }
            return Err(self.start_over("the server couldn't resume the file"));
        }
        if status.is_server_error() || matches!(status.as_u16(), 408 | 429) {
            return Err(Stop::Retry(format!("HTTP {status}")));
        }
        if !status.is_success() {
            return Err(Stop::Fail(format!("Download failed (HTTP {status})")));
        }
        // Not signed in: Cloudflare sends its login page instead of the film.
        let at_login = response
            .url()
            .host_str()
            .is_some_and(|h| h.ends_with("cloudflareaccess.com"));
        if at_login || header(CONTENT_TYPE).is_some_and(|t| t.starts_with("text/html")) {
            return Err(Stop::Fail(LOGIN_NEEDED.to_string()));
        }

        let (mut received, total) = if status == StatusCode::PARTIAL_CONTENT {
            let Some(range) = range.filter(|r| r.start == Some(have)) else {
                return Err(self.start_over("the server resumed in the wrong place"));
            };
            let total = range
                .total
                .or(response.content_length().map(|rest| have + rest));
            if self.total.is_some() && total.is_some() && total != self.total {
                return Err(self.start_over("the film changed on the server"));
            }
            (have, total)
        } else {
            (0, response.content_length()) // the whole file, from the start
        };
        if total != self.total {
            self.total = total;
            self.store
                .update(self.id, |save| save.total = total)
                .map_err(Stop::Fail)?;
        }

        let disk_error = |e: std::io::Error| Stop::Fail(format!("Couldn't write to disk: {e}"));
        let mut file = open_part(self.part, received).map_err(disk_error)?;
        report(received, total.unwrap_or(0));
        let mut reported = received;
        loop {
            let chunk = tokio::select! {
                chunk = response.chunk() => chunk.map_err(|e| Stop::Retry(e.without_url().to_string()))?,
                () = wait_until_cancelled(cancel) => return Err(Stop::Cancelled),
            };
            let Some(chunk) = chunk else { break };
            file.write_all(&chunk).map_err(disk_error)?;
            received += chunk.len() as u64;
            if received - reported > 2_000_000 {
                reported = received;
                report(received, total.unwrap_or(0));
            }
        }
        file.sync_all().map_err(disk_error)?;
        drop(file);

        let size = file_size(self.part);
        match total {
            Some(total) if size < total => Err(Stop::Retry("the connection dropped".to_string())),
            Some(total) if size > total => Err(self.start_over("the file came out the wrong size")),
            _ => {
                report(size, size);
                Ok(())
            }
        }
    }

    fn start_over(&mut self, why: &str) -> Stop {
        self.total = None;
        match File::create(self.part) {
            Ok(_) => Stop::Retry(why.to_string()),
            Err(e) => Stop::Fail(format!("Couldn't write to disk: {e}")),
        }
    }
}

/// Open the part file for writing after its first `keep` bytes (all of it, or none).
fn open_part(part: &Path, keep: u64) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.create(true).write(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(1); // read only: a second copy of the app can't write here too
    }
    if keep > 0 {
        options.append(true).open(part)
    } else {
        options.truncate(true).open(part)
    }
}

#[derive(Debug, PartialEq)]
struct ContentRange {
    start: Option<u64>,
    total: Option<u64>,
}

/// `bytes 5-9/10`, `bytes 5-9/*` or `bytes */10`.
fn parse_content_range(value: &str) -> Option<ContentRange> {
    let (range, total) = value.trim().strip_prefix("bytes ")?.split_once('/')?;
    let start = match range.trim() {
        "*" => None,
        range => Some(range.split_once('-')?.0.trim().parse().ok()?),
    };
    let total = match total.trim() {
        "*" => None,
        total => Some(total.parse().ok()?),
    };
    Some(ContentRange { start, total })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::{serve, TempDir};

    #[test]
    fn content_range() {
        let range = |start, total| Some(ContentRange { start, total });
        assert_eq!(
            parse_content_range("bytes 5-9/10"),
            range(Some(5), Some(10))
        );
        assert_eq!(parse_content_range("bytes 5-9/*"), range(Some(5), None));
        assert_eq!(parse_content_range("bytes */10"), range(None, Some(10)));
        for bad in [
            "",
            "bytes",
            "bytes 5/10",
            "bytes x-9/10",
            "bytes 5-9/x",
            "items 0-1/2",
        ] {
            assert_eq!(parse_content_range(bad), None, "{bad}");
        }
    }

    #[test]
    fn wanted_names() {
        let name = |title: Option<&str>, ext: Option<&str>| {
            let wanted = Wanted {
                dir: PathBuf::new(),
                title: title.map(Into::into),
                ext: ext.map(Into::into),
                move_part: false,
            };
            wanted.path(-3).to_string_lossy().into_owned()
        };
        assert_eq!(name(Some("Ran (1985)"), Some("mkv")), "Ran (1985).mkv");
        assert_eq!(name(None, Some("mkv")), "-3.mkv");
        assert_eq!(name(Some("???"), None), "-3.mp4");
        assert_eq!(name(None, Some("../x")), "-3.x");
    }

    fn ok(body: &str, length: usize) -> String {
        format!("HTTP/1.1 200 OK\r\nContent-Type: video/x-matroska\r\nContent-Length: {length}\r\n\r\n{body}")
    }

    fn partial(body: &str, range: &str) -> String {
        format!("HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {range}\r\nContent-Length: {}\r\n\r\n{body}", body.len())
    }

    fn not_satisfiable(total: u64) -> String {
        format!("HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{total}\r\nContent-Length: 0\r\n\r\n")
    }

    struct Setup {
        dir: TempDir,
        store: Store,
    }

    impl Setup {
        fn new() -> Setup {
            let dir = TempDir::new();
            let store = Store::at(&dir.path("config"), &dir.path("cache")).unwrap();
            Setup { dir, store }
        }

        /// Save film 1 from a server that gives these responses, one per request.
        /// Returns the outcome and the Range header of each request.
        async fn save(&self, responses: Vec<String>) -> (Outcome, Vec<Option<String>>) {
            self.save_to(self.dir.path("films"), false, responses).await
        }

        async fn save_to(
            &self,
            dir: PathBuf,
            move_part: bool,
            responses: Vec<String>,
        ) -> (Outcome, Vec<Option<String>>) {
            let (url, requests) = serve(responses);
            let mut source = Source::new(url, HeaderMap::new()).unwrap();
            source.backoff = Duration::from_millis(1);
            let wanted = Wanted {
                dir,
                title: Some("Ran: 1985".into()),
                ext: Some("mkv".into()),
                move_part,
            };
            let (_cancel, cancelled) = watch::channel(false);
            let outcome = save(&self.store, 1, wanted, source, cancelled, &mut |_, _| {}).await;
            let range = |r: String| {
                let line = r
                    .lines()
                    .find(|l| l.to_ascii_lowercase().starts_with("range:"))?;
                Some(line[6..].trim().to_string())
            };
            (outcome, requests.try_iter().map(range).collect())
        }

        /// An interrupted save of film 1 in another folder.
        fn interrupted(&self, content: &str, total: Option<u64>) -> PathBuf {
            let part = self.dir.path("Old name.mkv.part");
            fs::write(&part, content).unwrap();
            self.store
                .update(1, |s| {
                    (s.part, s.total) = (Some(part.to_string_lossy().into()), total)
                })
                .unwrap();
            part
        }
    }

    #[tokio::test]
    async fn resumes_after_a_drop() {
        let t = Setup::new();
        let (outcome, ranges) = t
            .save(vec![ok("abcd", 10), partial("efghij", "4-9/10")])
            .await;
        let path = t.dir.path("films").join("Ran - 1985.mkv");
        assert_eq!(outcome.unwrap(), path.to_string_lossy());
        assert_eq!(fs::read_to_string(&path).unwrap(), "abcdefghij");
        assert_eq!(ranges, [None, Some("bytes=4-".to_string())]);
        assert_eq!(t.store.entry(1).title.as_deref(), Some("Ran: 1985"));
        assert_eq!(t.store.find_part(1), None);
        assert_eq!(t.store.find_saved(1), Some(path.clone()));

        // Saved already: no request at all.
        let (outcome, ranges) = t.save(vec![]).await;
        assert_eq!(
            (outcome.unwrap(), ranges.len()),
            (path.to_string_lossy().into_owned(), 0)
        );
    }

    #[tokio::test]
    async fn resumes_the_same_part_in_its_own_folder() {
        let t = Setup::new();
        t.interrupted("abcd", Some(10));
        let (outcome, _) = t.save(vec![partial("efghij", "4-9/10")]).await;
        assert_eq!(
            outcome.unwrap(),
            t.dir.path("Old name.mkv").to_string_lossy()
        );
        assert!(!t.dir.path("films").exists());
    }

    /// Another folder: on another drive if FILMS_TEST_OTHER_DRIVE names a folder there.
    fn elsewhere(t: &Setup) -> (PathBuf, Option<TempDir>) {
        match std::env::var_os("FILMS_TEST_OTHER_DRIVE") {
            Some(root) => {
                let dir = TempDir::new_in(Path::new(&root));
                (dir.path("films"), Some(dir))
            }
            None => (t.dir.path("elsewhere"), None),
        }
    }

    #[tokio::test]
    async fn carries_on_in_another_folder() {
        let t = Setup::new();
        let (dir, _other_drive) = elsewhere(&t);
        let part = t.interrupted("abcd", Some(10));
        let (outcome, ranges) = t
            .save_to(dir.clone(), true, vec![partial("efghij", "4-9/10")])
            .await;
        let path = dir.join("Ran - 1985.mkv");
        assert_eq!(outcome.unwrap(), path.to_string_lossy());
        assert_eq!(fs::read_to_string(&path).unwrap(), "abcdefghij");
        assert_eq!(ranges, [Some("bytes=4-".to_string())]);
        assert!(!part.exists());
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1, "no part left");
    }

    #[tokio::test]
    async fn an_interruption_after_moving_keeps_the_moved_part() {
        let t = Setup::new();
        let (dir, _other_drive) = elsewhere(&t);
        let part = t.interrupted("abcd", Some(10));
        let gone = "HTTP/1.1 409 Conflict\r\nContent-Length: 0\r\n\r\n".to_string();
        assert!(t.save_to(dir.clone(), true, vec![gone]).await.0.is_err());
        let moved = t.store.find_part(1).unwrap();
        assert_eq!(moved, dir.join("Ran - 1985.mkv.part"));
        assert_eq!(fs::read_to_string(&moved).unwrap(), "abcd");
        assert_eq!(t.store.entry(1).total, Some(10));
        assert!(!part.exists());
    }

    #[tokio::test]
    async fn a_folder_that_cannot_be_used_leaves_the_part_alone() {
        let t = Setup::new();
        let part = t.interrupted("abcd", Some(10));
        fs::write(t.dir.path("a file"), "").unwrap();
        let (outcome, ranges) = t.save_to(t.dir.path("a file"), true, vec![]).await;
        assert!(outcome.is_err() && ranges.is_empty());
        assert_eq!(t.store.find_part(1), Some(part.clone()));
        assert_eq!(fs::read_to_string(&part).unwrap(), "abcd");
    }

    #[tokio::test]
    async fn starts_over_when_it_cannot_resume() {
        for responses in [
            vec![ok("0123456789", 10)],                         // range ignored
            vec![not_satisfiable(3), ok("0123456789", 10)],     // part longer than the film
            vec![partial("x", "0-0/10"), ok("0123456789", 10)], // wrong offset
            vec![partial("efghijkl", "4-11/12"), ok("0123456789", 10)], // film replaced
        ] {
            let t = Setup::new();
            t.interrupted("abcd", Some(10));
            let (outcome, _) = t.save(responses).await;
            assert_eq!(fs::read_to_string(outcome.unwrap()).unwrap(), "0123456789");
        }
    }

    #[tokio::test]
    async fn a_416_finishes_only_a_complete_part() {
        let t = Setup::new();
        t.interrupted("abcd", None);
        let (outcome, ranges) = t.save(vec![not_satisfiable(4)]).await;
        assert_eq!(fs::read_to_string(outcome.unwrap()).unwrap(), "abcd");
        assert_eq!(ranges.len(), 1);
    }

    #[tokio::test]
    async fn gives_up_but_keeps_the_part() {
        let t = Setup::new();
        let busy = "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n".to_string();
        let part = t.interrupted("abcd", Some(10));
        let (outcome, ranges) = t.save(vec![busy; 10]).await;
        assert!(outcome.unwrap_err().contains("503"));
        assert_eq!(ranges.len(), MAX_FAILURES as usize);
        assert_eq!(fs::read_to_string(&part).unwrap(), "abcd");

        let login = "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 5\r\n\r\nlogin"
            .to_string();
        assert_eq!(t.save(vec![login]).await.0.unwrap_err(), LOGIN_NEEDED);
        let gone = "HTTP/1.1 409 Conflict\r\nContent-Length: 0\r\n\r\n".to_string();
        assert!(t.save(vec![gone]).await.0.unwrap_err().contains("409"));
        assert_eq!(fs::read_to_string(&part).unwrap(), "abcd");
    }

    #[tokio::test]
    async fn a_save_that_never_started_leaves_nothing() {
        let t = Setup::new();
        let gone = "HTTP/1.1 409 Conflict\r\nContent-Length: 0\r\n\r\n".to_string();
        assert!(t.save(vec![gone]).await.0.is_err());
        assert!(t.store.list().is_empty());
        assert_eq!(
            fs::read_dir(t.dir.path("films")).unwrap().count(),
            0,
            "no empty part left"
        );
    }

    #[tokio::test]
    async fn cancelling_deletes_the_part() {
        let t = Setup::new();
        let part = t.interrupted("abcd", Some(1000));
        // The server stalls after two bytes, so only cancelling can end this.
        let (url, _requests) = serve(vec![format!("STALL{}", partial("ef", "4-999/1000"))]);
        let source = Source::new(url, HeaderMap::new()).unwrap();
        let wanted = Wanted {
            dir: t.dir.path("films"),
            title: None,
            ext: None,
            move_part: false,
        };
        let (cancel, cancelled) = watch::channel(false);
        let mut report = |_, _| {
            cancel.send_replace(true);
        };
        let outcome = save(&t.store, 1, wanted, source, cancelled, &mut report).await;
        assert_eq!(outcome.unwrap_err(), "cancelled");
        assert!(!part.exists());
        assert_eq!(t.store.entry(1), Default::default());
    }

    #[tokio::test]
    async fn one_save_per_film() {
        let (slot, _cancel) = Slot::claim(-42).ok().unwrap();
        assert!(is_running(-42));
        let second = Slot::claim(-42).err().unwrap();
        slot.finish(Ok("path".into()));
        assert_eq!(wait_for(second).await.unwrap(), "path");
        assert!(!is_running(-42));
        drop(Slot::claim(-42).ok().unwrap());
        assert!(!is_running(-42));
    }
}
