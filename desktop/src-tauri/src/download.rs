//! "Save to PC": the commands, one save per film at a time. film.rs does the fetching.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter, State, WebviewWindow};
use tokio::sync::watch;

use crate::film::{Saving, Wanted, MAX_FAILURES};
use crate::films::Films;
use crate::lock;
use crate::saves::{file_size, file_stem, same_dir, Store};
use crate::source::{auth_headers, Source, Stop};

const CANCELLED: &str = "cancelled";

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
/// what was already downloaded along. What a player has of the film already is kept too.
/// Emits `films-download-progress`, always ending with `done: true` (and `error` if it failed).
#[tauri::command]
#[allow(clippy::too_many_arguments)] // the names are the site's API
pub async fn download_to_pc(
    app: AppHandle,
    window: WebviewWindow,
    films: State<'_, Arc<Films>>,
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
            path: dir.join(file_name(id, title.as_deref(), ext.as_deref())),
            title,
            move_part: move_part.unwrap_or(false),
        };
        save(&films, &store, id, wanted, source, cancel, &mut report).await
    }
    .await;
    emit(received, total, true, outcome.as_ref().err().cloned());
    slot.finish(outcome.clone());
    outcome
}

/// Stop saving a film and delete what was downloaded so far. Also clears away an
/// interrupted save. The save itself ends with the error "cancelled". Returns whether the
/// film is being watched, which goes on.
#[tauri::command]
pub async fn cancel_download(
    app: AppHandle,
    films: State<'_, Arc<Films>>,
    id: i64,
) -> Result<bool, String> {
    let running = lock(&RUNNING).get(&id).map(|save| {
        save.cancel.send_replace(true);
        save.outcome.clone()
    });
    if let Some(outcome) = running {
        let _ = wait_for(outcome).await;
    }
    films.discard(&Store::open(&app)?, id)?;
    Ok(films.is_playing(Some(id)))
}

fn file_name(id: i64, title: Option<&str>, ext: Option<&str>) -> String {
    let stem = title.and_then(file_stem).unwrap_or_else(|| id.to_string());
    let ext: String = ext
        .unwrap_or_default()
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .take(5)
        .collect();
    let ext = if ext.is_empty() { "mp4" } else { &ext };
    format!("{stem}.{ext}")
}

type Report<'a> = &'a mut (dyn FnMut(u64, u64) + Send);

async fn save(
    films: &Films,
    store: &Store,
    id: i64,
    wanted: Wanted,
    source: Source,
    mut cancel: watch::Receiver<bool>,
    report: Report<'_>,
) -> Outcome {
    let text = |path: &Path| path.to_string_lossy().into_owned();
    if let Some(saved) = store.find_saved(id) {
        let dir = |path: &Path| path.parent().map(Path::to_path_buf);
        if let (Some(a), Some(b)) = (dir(&saved), dir(&wanted.path)) {
            if same_dir(&a, &b) {
                let size = file_size(&saved);
                report(size, size);
                return Ok(text(&saved));
            }
        }
    }

    let source = Arc::new(source);
    let mut failures = 0;
    loop {
        let stop = tokio::select! {
            result = attempt(films, store, id, &wanted, &source, report) => match result {
                Ok(path) => return Ok(text(&path)),
                Err(stop) => stop,
            },
            () = wait_until_cancelled(&mut cancel) => return cancelled(films, store, id),
        };
        let error = match stop {
            Stop::Retry(error) => error,
            Stop::Changed => {
                films.discard(store, id)?;
                "the film changed on the server".to_string()
            }
            Stop::Fail(error) | Stop::Disk(error) => {
                // Keep what there is to carry on from, unless it is nothing.
                let left = store.find_unfinished(id).unwrap_or_default();
                if left.is_some_and(|film| film.have().is_empty()) {
                    let _ = films.discard(store, id);
                }
                return Err(error);
            }
        };
        failures += 1;
        if failures >= MAX_FAILURES && !source.in_doubt() {
            return Err(format!(
                "Download kept failing — gave up after {failures} tries ({error})."
            ));
        }
        let pause = source.backoff * 2u32.pow(failures.min(5) - 1);
        if tokio::time::timeout(pause, wait_until_cancelled(&mut cancel))
            .await
            .is_ok()
        {
            return cancelled(films, store, id);
        }
    }
}

/// Start, or carry on with, the save, and follow it until it ends.
async fn attempt(
    films: &Films,
    store: &Store,
    id: i64,
    wanted: &Wanted,
    source: &Arc<Source>,
    report: &mut (dyn FnMut(u64, u64) + Send),
) -> Result<PathBuf, Stop> {
    let film = films.save(store, id, wanted, source).await?;
    let mut changes = film.changes();
    loop {
        changes.borrow_and_update();
        let saving = film.saving();
        report(film.received(), film.total);
        match saving {
            Saving::Yes => {}
            Saving::Done(path) => {
                films.saved(&film);
                return Ok(path);
            }
            Saving::Stopped(stop) => {
                films.saved(&film);
                return Err(stop);
            }
            Saving::No => return Err(Stop::Fail(CANCELLED.to_string())),
        }
        let _ = changes.changed().await;
        tokio::time::sleep(Duration::from_millis(100)).await; // a few reports a second will do
    }
}

fn cancelled(films: &Films, store: &Store, id: i64) -> Outcome {
    let _ = films.discard(store, id); // cancel_download tries again and reports failure
    Err(CANCELLED.to_string())
}

async fn wait_until_cancelled(cancel: &mut watch::Receiver<bool>) {
    if cancel.wait_for(|&cancelled| cancelled).await.is_err() {
        std::future::pending::<()>().await; // nobody left who could cancel
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::source::LOGIN_NEEDED;
    use crate::tests::{serve, TempDir};
    use reqwest::header::HeaderMap;
    use std::fs;

    #[test]
    fn wanted_names() {
        let name = |title: Option<&str>, ext: Option<&str>| file_name(-3, title, ext);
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
        films: Films,
    }

    impl Setup {
        fn new() -> Setup {
            let dir = TempDir::new();
            let store = Store::at(&dir.path("config"), &dir.path("cache")).unwrap();
            let films = Films::default();
            Setup { dir, store, films }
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
            let title = "Ran: 1985";
            let wanted = Wanted {
                path: dir.join(file_name(1, Some(title), Some("mkv"))),
                title: Some(title.into()),
                move_part,
            };
            let (films, store) = (&self.films, &self.store);
            let (_cancel, cancelled) = watch::channel(false);
            let outcome = save(films, store, 1, wanted, source, cancelled, &mut |_, _| {}).await;
            let range = |r: String| {
                let line = r
                    .lines()
                    .find(|l| l.to_ascii_lowercase().starts_with("range:"))?;
                Some(line[6..].trim().to_string())
            };
            (outcome, requests.try_iter().map(range).collect())
        }

        /// An interrupted save of film 1 in another folder, by app 0.3.3.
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
        let first = format!("bytes=0-{}", (2 << 20) - 1);
        assert_eq!(ranges, [Some(first), Some("bytes=4-9".to_string())]);
        assert_eq!(t.store.entry(1).title.as_deref(), Some("Ran: 1985"));
        assert_eq!(t.store.find_unfinished(1).unwrap(), None);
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
        assert_eq!(ranges, [Some("bytes=4-9".to_string())]);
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
        // Nothing is known about the film yet, so it is still where it was.
        assert_eq!(
            t.store.find_unfinished(1).unwrap().unwrap().parts[0].path,
            part
        );
        // Now the server answers, but only that once.
        let answer = vec![partial("ef", "4-9/10")];
        assert!(t.save_to(dir.clone(), true, answer).await.0.is_err());
        let moved = t.store.find_unfinished(1).unwrap().unwrap();
        assert_eq!(moved.parts[0].path, dir.join("Ran - 1985.mkv.saving"));
        let content = fs::read_to_string(&moved.parts[0].path).unwrap();
        assert_eq!(content, "abcdef");
        assert_eq!((moved.total, moved.have()), (Some(10), vec![(0, 6)].into()));
        assert!(!part.exists());
    }

    #[tokio::test]
    async fn a_folder_that_cannot_be_used_leaves_the_part_alone() {
        let t = Setup::new();
        let part = t.interrupted("abcd", Some(10));
        fs::write(t.dir.path("a file"), "").unwrap();
        let answer = vec![partial("efghij", "4-9/10")];
        assert!(t
            .save_to(t.dir.path("a file"), true, answer)
            .await
            .0
            .is_err());
        let unfinished = t.store.find_unfinished(1).unwrap().unwrap();
        assert_eq!(unfinished.parts[0].path, part.with_extension("saving"));
        let content = fs::read_to_string(&unfinished.parts[0].path).unwrap();
        assert_eq!(content, "abcd");
    }

    #[tokio::test]
    async fn starts_over_when_the_server_ignores_the_range() {
        let t = Setup::new();
        t.interrupted("abcd", Some(10));
        let (outcome, _) = t.save(vec![ok("0123456789", 10)]).await;
        assert_eq!(fs::read_to_string(outcome.unwrap()).unwrap(), "0123456789");
    }

    #[tokio::test]
    async fn one_answer_about_another_film_does_not_cost_the_part() {
        for wrong in [
            partial("efgh", "4-7/8"),
            partial("ijkl", "4-11/12"),
            not_satisfiable(3),
            "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Length: 0\r\n\r\n".to_string(),
        ] {
            let t = Setup::new();
            t.interrupted("abcd", Some(10));
            // The first is asked before starting, the other two along the way.
            let answers = vec![
                wrong.clone(),
                partial("EF", "4-5/10"),
                wrong,
                partial("x", "0-0/10"), // another part than asked for
                partial("GHIJ", "6-9/10"),
            ];
            let (outcome, _) = t.save(answers).await;
            assert_eq!(fs::read_to_string(outcome.unwrap()).unwrap(), "abcdEFGHIJ");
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
        let unfinished = || t.store.find_unfinished(1).unwrap().unwrap().have();
        assert_eq!(unfinished(), vec![(0, 4)].into());

        let login = "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 5\r\n\r\nlogin"
            .to_string();
        assert_eq!(t.save(vec![login]).await.0.unwrap_err(), LOGIN_NEEDED);
        let gone = "HTTP/1.1 409 Conflict\r\nContent-Length: 0\r\n\r\n".to_string();
        assert!(t.save(vec![gone]).await.0.unwrap_err().contains("409"));
        assert_eq!(unfinished(), vec![(0, 4)].into());
        assert_eq!(fs::read_to_string(&part).unwrap(), "abcd");
    }

    #[tokio::test]
    async fn a_save_that_never_started_leaves_nothing() {
        let t = Setup::new();
        let gone = "HTTP/1.1 409 Conflict\r\nContent-Length: 0\r\n\r\n".to_string();
        assert!(t.save(vec![gone]).await.0.is_err());
        assert!(t.store.list().is_empty());
        assert_eq!(
            fs::read_dir(t.dir.path("films")).map_or(0, Iterator::count),
            0,
            "no empty file left"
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
            path: t.dir.path("films").join("1.mkv"),
            title: None,
            move_part: false,
        };
        let (cancel, cancelled) = watch::channel(false);
        let mut report = |_, _| {
            cancel.send_replace(true);
        };
        let (films, store) = (&t.films, &t.store);
        let outcome = save(films, store, 1, wanted, source, cancelled, &mut report).await;
        assert_eq!(outcome.unwrap_err(), "cancelled");
        assert!(!part.exists() && !part.with_extension("saving").exists());
        assert_eq!(t.store.entry(1), Default::default());
        assert_eq!(t.store.find_unfinished(1).unwrap(), None);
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
