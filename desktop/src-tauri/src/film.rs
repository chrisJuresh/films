//! A film that is being saved, watched, or both. Either way it is one file on this PC, and
//! no part of it is fetched twice. What someone is watching comes first, then the rest.
//!
//! The site is asked for small parts, each to its end. So after a skip the new place can be
//! asked for straight away, without throwing out what was already on its way.

use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use tokio::sync::{watch, Notify};
use tokio::task::JoinSet;

use crate::pace::{self, Profile, Speed, View};
use crate::ranges::Ranges;
use crate::saves::{free_path, reserve, same_dir, Part, Store, Unfinished};
use crate::source::{Answer, Source, Stop};
use crate::{disk, lock};

/// Parts being fetched at once, so the connection isn't idle between two, and how many when
/// the viewer needs something else as well.
const REQUESTS: usize = 2;
const URGENT_REQUESTS: usize = 4;

/// How much to ask for before the speed is known. After that, about a second's worth.
pub const FIRST_PART: u64 = 2 << 20;
const SMALLEST_PART: u64 = 1 << 20;
const LARGEST_PART: u64 = 64 << 20;

/// Most space for a film that is only watched, unless playing it through takes more. An
/// eighth of it is for what the viewer has seen already.
const WATCHING_SPACE: u64 = 8_000_000_000;
/// Always leave this much of the drive free.
const SPARE_SPACE: u64 = 5_000_000_000;
/// With less than this there is no point: play straight from the site.
const LEAST_SPACE: u64 = 1_000_000_000;

/// Give up saving after this many failures in a row without getting any further.
pub const MAX_FAILURES: u32 = 6;

/// How often to note what has arrived, for after a crash.
const RECORD_EVERY: Duration = Duration::from_secs(10);
const TICK: Duration = Duration::from_millis(250);

/// What becomes of the file.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Fate {
    /// Only for watching: deleted when the player closes.
    Temporary,
    /// A save, to be carried on with later if it stops. In unfinished.json.
    Unfinished,
    Finished,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Saving {
    No,
    Yes,
    Done(PathBuf),
    Stopped(Stop),
}

/// Where to save a film.
pub struct Wanted {
    /// Path of the finished film, if that name is free.
    pub path: PathBuf,
    pub title: Option<String>,
    /// Bring an unfinished save there instead of finishing it where it is.
    pub move_part: bool,
}

struct Piece {
    /// None once it is deleted: then it's only there for as long as we have it open.
    path: Option<PathBuf>,
    file: Arc<File>,
    have: Ranges,
}

struct State {
    source: Arc<Source>,
    /// New parts go into the first. While the film is moved to another drive, there is a
    /// second with what hasn't been copied yet.
    pieces: Vec<Piece>,
    copying: bool,
    /// The drive can hold a file with gaps. If not, it is filled from front to back.
    gaps: bool,
    fate: Fate,
    saving: Saving,
    title: Option<String>,
    watchers: usize,
    /// Where each connection from the player is reading, oldest first, and the latest place.
    readers: Vec<(u64, u64)>,
    last_read: u64,
    /// Parts being fetched: key, start (moves up as it arrives), end.
    claims: Vec<(u64, u64, u64)>,
    next_key: u64,
    /// An answer that has yet to be read, from finding out about the film.
    first: Option<Answer>,
    running: bool,
    /// Space a temporary film may take, and what that may grow to.
    limit: u64,
    most: u64,
    /// Nothing more to fetch until the viewer gets further.
    full: bool,
    /// Can't be stored here, so what is missing goes straight from the site to the player.
    straight: bool,
    /// The site has another file now.
    over: bool,
    arrived: u64,
    speed: Speed,
    /// Why nothing arrives at the moment.
    trouble: Option<String>,
}

impl State {
    fn have(&self) -> Ranges {
        let mut pieces = self.pieces.iter().map(|piece| &piece.have);
        let mut have = pieces.next().cloned().unwrap_or_default();
        for (start, end) in pieces.flat_map(Ranges::iter) {
            have.insert(start, end);
        }
        have
    }

    fn wanted(&self) -> bool {
        self.saving == Saving::Yes || self.watchers > 0
    }

    /// Bytes to fetch ahead of a viewer who isn't saving the film.
    fn ahead(&self) -> u64 {
        self.limit - self.limit / 8
    }

    fn part_size(&self) -> u64 {
        let size = self.speed.reliable().map_or(FIRST_PART, |speed| {
            (speed as u64).clamp(SMALLEST_PART, LARGEST_PART)
        });
        size.min(self.limit / 16)
    }

    /// Places to fetch from, the most pressing first, and whether a viewer is waiting there.
    fn places(&self, taken: &Ranges, total: u64) -> (Vec<u64>, bool) {
        let mut places: Vec<u64> = self.readers.iter().rev().map(|reader| reader.1).collect();
        if places.is_empty() && self.watchers > 0 {
            places.push(self.last_read);
        }
        let waits = |at: &u64| *at < total && taken.until(*at) == *at;
        places.sort_by_key(|at| !waits(at)); // otherwise the newest first, as they were
        let urgent = places.first().is_some_and(waits);
        (places, urgent)
    }

    /// Free what is furthest from the viewers, so that `room` more bytes fit in the limit.
    /// False if there is still no room.
    fn make_room(&mut self, have: &Ranges, places: &[u64], room: u64) -> bool {
        let target = self.limit.saturating_sub(room);
        let from = places.iter().min().map_or(0, |&at| at);
        let to = places.iter().max().map_or(0, |&at| at);
        let near = (
            from.saturating_sub(self.limit / 8),
            to.saturating_add(self.ahead()),
        );
        for (start, end) in surplus(have, target, near) {
            for piece in &mut self.pieces {
                if disk::free(&piece.file, start, end).is_err() {
                    self.straight = true; // or it would go on growing
                    return false;
                }
                piece.have.remove(start, end);
            }
        }
        self.have().len() <= target
    }
}

/// What to fetch next, given what is here or on its way: from `places` onwards, at most
/// `ahead` further, and then if we want `all` of it, whatever is missing from the start.
fn next(
    taken: &Ranges,
    total: u64,
    places: &[u64],
    ahead: u64,
    all: bool,
    size: u64,
) -> Option<(u64, u64)> {
    let near = places.iter().find_map(|&at| {
        let gap = taken.gaps(at, total).next()?;
        (gap.0 == at || gap.0.saturating_add(size) <= at.saturating_add(ahead)).then_some(gap)
    });
    let from_start = || taken.gaps(0, total).next().filter(|_| all);
    let (start, end) = near.or_else(from_start)?;
    Some((start, end.min(start + size)))
}

/// What to delete to be left with `target` bytes: first what comes before `near`, then what
/// comes after it, from the far end. Never anything in it.
fn surplus(have: &Ranges, target: u64, near: (u64, u64)) -> Vec<(u64, u64)> {
    let mut excess = have.len().saturating_sub(target);
    let mut surplus = Vec::new();
    for (start, end) in have.iter() {
        let size = end.min(near.0).saturating_sub(start).min(excess);
        surplus.push((start, start + size));
        excess -= size;
    }
    for (start, end) in have.iter().rev() {
        let size = end.saturating_sub(start.max(near.1)).min(excess);
        surplus.push((end - size, end));
        excess -= size;
    }
    surplus.retain(|(start, end)| start < end);
    surplus
}

fn disk_error(e: std::io::Error) -> Stop {
    Stop::Disk(format!("Couldn't write to disk: {e}"))
}

pub struct Film {
    pub id: i64,
    pub total: u64,
    pub tag: Option<String>,
    /// The Content-Type it came with.
    pub kind: String,
    store: Store,
    state: Mutex<State>,
    /// Held while changing what unfinished.json says about this film. Locked before `state`.
    recording: Mutex<()>,
    /// Something arrived, or won't.
    changed: watch::Sender<()>,
    /// There may be something to fetch.
    work: Notify,
}

impl Film {
    /// A film we have nothing of yet, and nowhere to put.
    pub fn new(store: &Store, id: i64, source: &Arc<Source>, facts: &Answer) -> Film {
        let (tag, kind) = (facts.tag.clone(), facts.kind.clone());
        Film::of(store.clone(), id, source.clone(), facts.total, tag, kind)
    }

    /// The same film for a player, never stored: it all comes straight from the site.
    pub fn beside(&self) -> Film {
        let source = self.lock().source.clone();
        let (tag, kind) = (self.tag.clone(), self.kind.clone());
        let film = Film::of(self.store.clone(), self.id, source, self.total, tag, kind);
        film.lock().straight = true;
        film
    }

    fn of(
        store: Store,
        id: i64,
        source: Arc<Source>,
        total: u64,
        tag: Option<String>,
        kind: String,
    ) -> Film {
        let state = State {
            source,
            pieces: Vec::new(),
            copying: false,
            gaps: true,
            fate: Fate::Temporary,
            saving: Saving::No,
            title: None,
            watchers: 0,
            readers: Vec::new(),
            last_read: 0,
            claims: Vec::new(),
            next_key: 0,
            first: None,
            running: false,
            limit: WATCHING_SPACE,
            most: WATCHING_SPACE,
            full: false,
            straight: false,
            over: false,
            arrived: 0,
            speed: Speed::default(),
            trouble: None,
        };
        Film {
            id,
            total,
            tag,
            kind,
            store,
            state: Mutex::new(state),
            recording: Mutex::default(),
            changed: watch::Sender::new(()),
            work: Notify::new(),
        }
    }

    /// The rest of a save that stopped.
    pub fn unfinished(
        store: &Store,
        id: i64,
        source: &Arc<Source>,
        facts: &Answer,
        mut saved: Unfinished,
    ) -> Result<Film, Stop> {
        let film = Film::new(store, id, source, facts);
        {
            let mut state = film.lock();
            store.adopt(id, &mut saved).map_err(Stop::Disk)?;
            for Part { path, have } in saved.parts {
                let file = disk::open(&path)
                    .map_err(|e| Stop::Disk(format!("Couldn't open {}: {e}", path.display())))?;
                state.gaps &= disk::allow_gaps(&file, &path);
                state.pieces.push(Piece {
                    path: Some(path),
                    file: Arc::new(file),
                    have,
                });
            }
            // If this turns out too much, what doesn't fit is played without storing it.
            state.most = WATCHING_SPACE.max(film.total);
            state.title = saved.title;
            state.fate = Fate::Unfinished;
        }
        Ok(film)
    }

    /// Store what is watched in the cache folder, or if there is little room, nowhere.
    pub fn make_temporary(&self) {
        let dir = &self.store.watching;
        let open = || {
            fs::create_dir_all(dir)?;
            let most = disk::space(dir)?.saturating_sub(SPARE_SPACE);
            let path = reserve(&dir.join(format!("{}.film", self.id)))?;
            Ok::<_, std::io::Error>((most, disk::open(&path)?, path))
        };
        let mut state = self.lock();
        match open() {
            Ok((most, file, path)) if most >= LEAST_SPACE && disk::allow_gaps(&file, &path) => {
                (state.limit, state.most) = (WATCHING_SPACE.min(most), most);
                state.pieces.push(Piece {
                    path: Some(path),
                    file: Arc::new(file),
                    have: Ranges::default(),
                });
            }
            Ok((_, _, path)) => {
                let _ = fs::remove_file(path);
                state.straight = true;
            }
            Err(_) => state.straight = true,
        }
    }

    #[cfg(test)]
    pub fn limit_to(&self, limit: u64) {
        let mut state = self.lock();
        (state.limit, state.most) = (limit, limit);
    }

    #[cfg(test)]
    pub fn crash(&self) {
        let mut state = self.lock();
        state.saving = Saving::No;
        state.pieces.clear();
    }

    #[cfg(test)]
    pub fn make_read_only(&self) {
        let mut state = self.lock();
        let path = state.pieces[0].path.clone().unwrap();
        state.pieces[0].file = Arc::new(File::open(path).unwrap());
    }

    #[cfg(test)]
    pub fn is_full(&self) -> bool {
        self.lock().full
    }

    #[cfg(test)]
    pub fn stop_storing(&self) {
        self.lock().straight = true;
        self.changed.send_replace(());
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        lock(&self.state)
    }

    pub fn fate(&self) -> Fate {
        self.lock().fate
    }

    pub fn is_watched(&self) -> bool {
        self.lock().watchers > 0
    }

    pub fn is_running(&self) -> bool {
        self.lock().running
    }

    pub fn is_straight(&self) -> bool {
        self.lock().straight
    }

    pub fn is_over(&self) -> bool {
        self.lock().over
    }

    /// Nothing more can be stored in its file.
    pub fn is_broken(&self) -> bool {
        self.is_straight() || self.is_over()
    }

    pub fn can_have_gaps(&self) -> bool {
        self.lock().gaps
    }

    pub fn saving(&self) -> Saving {
        self.lock().saving.clone()
    }

    /// Bytes of the film that are here.
    pub fn received(&self) -> u64 {
        self.lock().have().len()
    }

    /// Is it being fetched from this address already?
    pub fn is_fetching(&self, url: &str) -> bool {
        let state = self.lock();
        state.running && !state.over && !state.straight && state.source.url == url
    }

    pub fn first_gap(&self) -> Option<(u64, u64)> {
        let have = self.lock().have();
        let gap = have.gaps(0, self.total).next();
        gap
    }

    /// Fetch from `source` from now on, starting with an answer it has already given.
    pub fn use_source(&self, source: &Arc<Source>, first: Option<Answer>) {
        let mut state = self.lock();
        state.source = source.clone();
        state.first = first.or(state.first.take());
        state.over = false;
        state.over = false;
    }

    pub fn add_watcher(&self) {
        self.lock().watchers += 1;
    }

    /// A player closed. True if there is no more use for the film now; its file is deleted
    /// if it was only for watching.
    pub fn remove_watcher(&self) -> bool {
        let mut state = self.lock();
        state.watchers -= 1;
        if state.wanted() || state.fate == Fate::Unfinished {
            return false;
        }
        if state.fate == Fate::Temporary {
            state.delete();
        }
        drop(state);
        self.changed.send_replace(());
        true
    }

    /// Start saving it as `wanted`, along with whatever is here already. False if that drive
    /// can't hold a file with gaps, as this one has or could get.
    pub fn save(self: &Arc<Self>, wanted: &Wanted) -> Result<bool, Stop> {
        let _recording = lock(&self.recording);
        let mut state = self.lock();
        let dir = wanted.path.parent().unwrap_or(Path::new(""));
        let in_place = state.fate == Fate::Unfinished
            && state.pieces.first().is_some_and(|piece| {
                let place = piece.path.as_ref().and_then(|path| path.parent());
                !wanted.move_part || place.is_some_and(|place| same_dir(place, dir))
            });
        if !in_place {
            let error =
                |e: std::io::Error| Stop::Disk(format!("Couldn't save to {}: {e}", dir.display()));
            let path = fs::create_dir_all(dir)
                .and_then(|()| reserve(&wanted.path))
                .map_err(error)?;
            let renames = |piece: &Piece| {
                let old = piece.path.as_ref();
                old.is_some_and(|old| disk::rename(old, &path).is_ok())
            };
            // Within one drive a rename is instant. Otherwise it's copied in the background.
            if state.pieces.first().is_some_and(renames) {
                state.pieces[0].path = Some(path);
            } else {
                let opened = disk::open(&path).inspect_err(|_| {
                    let _ = fs::remove_file(&path);
                });
                let file = Arc::new(opened.map_err(error)?);
                let gaps = disk::allow_gaps(&file, &path);
                let from_front = state.have().iter().all(|(start, _)| start == 0);
                if !gaps && (state.watchers > 0 || !from_front) {
                    let _ = fs::remove_file(&path);
                    return Ok(false);
                }
                state.gaps = gaps;
                let have = Ranges::default();
                let path = Some(path);
                state.pieces.insert(0, Piece { path, file, have });
            }
            state.fate = Fate::Unfinished;
        }
        state.title = wanted.title.clone().or(state.title.take());
        state.straight = false;
        state.saving = Saving::Yes;
        let film = describe(self, &state);
        if state.pieces.len() > 1 && !state.copying {
            state.copying = true;
            let film = self.clone();
            std::thread::spawn(move || film.copy_over());
        }
        drop(state);
        self.store.record(self.id, Some(film)).map_err(Stop::Disk)?;
        Ok(true)
    }

    /// Copy what is still on another drive to where the film goes now.
    fn copy_over(&self) {
        let mut buffer = vec![0; 4 << 20];
        loop {
            let mut state = self.lock();
            let first = match state.pieces.as_slice() {
                [to, .., from] if state.fate == Fate::Unfinished => {
                    Some((to.file.clone(), from.file.clone(), from.have.iter().next()))
                }
                _ => None,
            };
            let Some((to, from, range)) = first else {
                state.copying = false;
                return;
            };
            let Some((start, end)) = range else {
                // Besides us and the list, someone may still be writing what just arrived.
                if Arc::strong_count(&from) > 2 {
                    drop(state);
                    std::thread::sleep(Duration::from_millis(1));
                    continue;
                }
                let done = state.pieces.pop().and_then(|piece| piece.path);
                drop(state);
                self.record(); // before deleting, so that a crash loses nothing
                let _ = done.map(fs::remove_file);
                self.work.notify_one();
                continue;
            };
            drop(state);
            let size = buffer.len().min((end - start) as usize);
            let copied = disk::read_at(&from, &mut buffer[..size], start).and_then(|n| {
                disk::write_at(&to, &buffer[..n], start)?;
                Ok(n as u64)
            });
            let mut state = self.lock();
            match copied {
                Ok(n) if n > 0 => {
                    for piece in &mut state.pieces {
                        if Arc::ptr_eq(&piece.file, &to) {
                            piece.have.insert(start, start + n);
                        } else if Arc::ptr_eq(&piece.file, &from) {
                            piece.have.remove(start, start + n);
                        }
                    }
                }
                result => {
                    let why = result
                        .err()
                        .map_or("it is cut short".into(), |e| e.to_string());
                    state.copying = false;
                    if state.saving == Saving::Yes {
                        let error = format!("Couldn't move what's already saved: {why}");
                        state.saving = Saving::Stopped(Stop::Disk(error));
                    }
                    drop(state);
                    self.changed.send_replace(());
                    return;
                }
            }
        }
    }

    /// Stop saving and delete what was saved. What is here is only for whoever is watching
    /// now. If something can't be deleted, that is still an unfinished save.
    pub fn forget(&self) -> Result<(), String> {
        let _recording = lock(&self.recording);
        self.lock().saving = Saving::No;
        let deleted = self.store.discard(self.id);
        let mut state = self.lock();
        if deleted.is_err() {
            let exists = |piece: &Piece| piece.path.as_ref().is_some_and(|path| path.is_file());
            state.pieces.retain(exists);
            return deleted;
        }
        // Only now that no record lists its files may parts of them be freed.
        state.fate = Fate::Temporary;
        for piece in &mut state.pieces {
            piece.path = None;
        }
        // It's here, so keep it for the viewer.
        state.limit = state.limit.max(state.have().len());
        self.work.notify_one();
        Ok(())
    }

    /// Delete the file of a film that was only watched.
    pub fn delete(&self) {
        self.lock().delete();
        self.changed.send_replace(());
    }

    /// Note in unfinished.json what has arrived.
    pub fn record(&self) {
        let _recording = lock(&self.recording);
        let state = self.lock();
        if state.fate != Fate::Unfinished {
            return;
        }
        let film = describe(self, &state);
        let files: Vec<_> = state
            .pieces
            .iter()
            .map(|piece| piece.file.clone())
            .collect();
        drop(state);
        // First make sure it is on the disk, even if the power goes.
        if files.iter().all(|file| file.sync_data().is_ok()) {
            let _ = self.store.record(self.id, Some(film));
        }
    }

    /// Give a film that is all here its real name.
    fn finish(&self) -> Result<PathBuf, Stop> {
        let _recording = lock(&self.recording);
        let state = self.lock();
        if state.fate != Fate::Unfinished {
            return Err(Stop::Fail("it was deleted meanwhile".into()));
        }
        let from = state.pieces[0].path.clone().unwrap_or_default();
        let file = state.pieces[0].file.clone();
        let title = state.title.clone();
        drop(state);
        file.sync_all().map_err(disk_error)?;
        let path = free_path(&from.with_extension(""));
        // Registered first, so that a crash can't leave a film we don't know of.
        let before = self.store.entry(self.id).path;
        let register = |path: Option<String>| {
            let change = |save: &mut crate::saves::Save| {
                save.path = path;
                save.title = title.clone().or(save.title.take());
            };
            self.store.update(self.id, change).map_err(Stop::Disk)
        };
        register(Some(path.to_string_lossy().into_owned()))?;
        if let Err(e) = fs::rename(&from, &path) {
            register(before)?;
            let error = format!("Couldn't finish saving {}: {e}", path.display());
            return Err(Stop::Disk(error));
        }
        self.store.record(self.id, None).map_err(Stop::Disk)?;
        let mut state = self.lock();
        // Other programs can't open it while we could still write to it.
        if let Ok(file) = File::open(&path) {
            state.pieces[0].file = Arc::new(file);
        }
        state.pieces[0].path = Some(path.clone());
        state.fate = Fate::Finished;
        Ok(path)
    }

    /// Get going, or notice what has changed.
    pub fn wake(self: &Arc<Self>) {
        let mut state = self.lock();
        if state.running {
            self.work.notify_one();
        } else {
            state.running = true;
            tokio::spawn(self.clone().run());
        }
    }

    /// Fetch for as long as someone wants the film.
    async fn run(self: Arc<Self>) {
        let mut requests = JoinSet::new();
        let mut tick = tokio::time::interval(TICK);
        let mut recorder: Option<tokio::task::JoinHandle<()>> = None;
        let mut recorded = Instant::now();
        let mut measured = (Instant::now(), self.lock().arrived);
        let (mut failures, mut failed_at) = (0, 0);
        let mut again = Instant::now(); // not before this
        let mut finished = false;
        loop {
            while again <= Instant::now() {
                let Some((claim, source, answer)) = self.claim(requests.len()) else {
                    break;
                };
                requests.spawn(claim.fetch(source, answer));
            }
            // Without a save to report a failure to, try only once.
            let finish = !finished || self.saving() == Saving::Yes;
            if finish && requests.is_empty() && self.is_whole() {
                finished = true;
                let film = self.clone();
                let result = tokio::task::spawn_blocking(move || film.finish()).await;
                let mut state = self.lock();
                if state.saving == Saving::Yes {
                    state.saving = match result {
                        Ok(Ok(path)) => Saving::Done(path),
                        Ok(Err(stop)) => Saving::Stopped(stop),
                        Err(e) => Saving::Stopped(Stop::Fail(e.to_string())),
                    };
                }
                drop(state);
                self.changed.send_replace(());
            }
            {
                let mut state = self.lock();
                if !state.wanted() {
                    state.running = false;
                    break;
                }
            }

            tokio::select! {
                Some(result) = requests.join_next() => {
                    let result = result.unwrap_or_else(|e| Err(Stop::Retry(e.to_string())));
                    let mut state = self.lock();
                    let error = match result {
                        Ok(()) => continue,
                        Err(Stop::Changed) => {
                            state.over = true;
                            state.stop_saving(Stop::Changed);
                            None
                        }
                        Err(Stop::Disk(e)) => {
                            state.straight = true;
                            state.stop_saving(Stop::Disk(e));
                            None
                        }
                        Err(Stop::Fail(e)) => Some((true, e)),
                        Err(Stop::Retry(e)) => Some((false, e)),
                    };
                    // Requests that fail together count once.
                    if let Some((fatal, e)) = error.filter(|_| again <= Instant::now()) {
                        failures = if state.arrived > failed_at { 1 } else { failures + 1 };
                        failed_at = state.arrived;
                        again = Instant::now() + state.source.backoff * 2u32.pow(failures.min(5) - 1);
                        state.trouble = Some(e.clone());
                        // While someone is watching there is always reason to try again.
                        if fatal {
                            state.stop_saving(Stop::Fail(e));
                        } else if failures >= MAX_FAILURES
                            && state.watchers == 0
                            && !state.source.in_doubt()
                        {
                            state.stop_saving(Stop::Fail(format!(
                                "Download kept failing — gave up after {failures} tries ({e})."
                            )));
                        }
                    }
                    drop(state);
                    self.changed.send_replace(());
                }
                _ = tick.tick() => {}
                () = self.work.notified() => {}
            }

            let (since, before) = measured;
            if since.elapsed() >= TICK {
                let mut state = self.lock();
                if !state.claims.is_empty() {
                    let bytes = state.arrived - before;
                    state.speed.add(since.elapsed().as_secs_f64(), bytes);
                }
                measured = (Instant::now(), state.arrived);
            }
            let idle = recorder.as_ref().is_none_or(|task| task.is_finished());
            if recorded.elapsed() >= RECORD_EVERY && idle {
                recorded = Instant::now();
                let film = self.clone();
                recorder = Some(tokio::task::spawn_blocking(move || film.record()));
            }
        }
    }

    /// A save that has arrived completely, in one place.
    fn is_whole(&self) -> bool {
        let state = self.lock();
        state.fate == Fate::Unfinished
            && !state.over
            && state.pieces.len() == 1
            && state.pieces[0].have.missing(0, self.total) == 0
    }

    /// Choose what to fetch next, if it's worth another request on top of `requests`.
    fn claim(self: &Arc<Self>, requests: usize) -> Option<(Claimed, Arc<Source>, Option<Answer>)> {
        let mut state = self.lock();
        if state.over || state.straight || state.pieces.is_empty() || !state.wanted() {
            return None;
        }
        if !state.gaps && state.pieces.len() > 1 {
            return None; // what comes before it is still being copied
        }
        let first = state.first.take();
        let range = if let Some(answer) = &first {
            Some((answer.start, answer.end))
        } else {
            let have = state.have();
            let mut taken = have.clone();
            for &(_, start, end) in &state.claims {
                taken.insert(start, end);
            }
            let (places, urgent) = state.places(&taken, self.total);
            if requests >= if urgent { URGENT_REQUESTS } else { REQUESTS } {
                return None;
            }
            let size = state.part_size();
            let saving = state.saving == Saving::Yes;
            let coming = taken.len() - have.len();
            let room = state.fate != Fate::Temporary
                || have.len() + coming + size <= state.limit
                || state.make_room(&have, &places, coming + size);
            if state.straight {
                self.changed.send_replace(()); // readers must get it from the site now
            }
            let ahead = if saving { u64::MAX } else { state.ahead() };
            // Someone who is waiting gets what they need, room or not.
            let range = next(&taken, self.total, &places, ahead, saving, size);
            range.filter(|_| (room || urgent) && !state.straight)
        };
        state.full = range.is_none() && state.claims.is_empty();
        let (start, end) = range?;
        let key = state.next_key;
        state.next_key += 1;
        state.claims.push((key, start, end));
        let claim = Claimed {
            film: self.clone(),
            key,
            start,
            end,
        };
        Some((claim, state.source.clone(), first))
    }

    /// A connection from the player, reading from `at`.
    pub fn reader(self: &Arc<Self>, at: u64) -> Reader {
        let mut state = self.lock();
        let key = state.next_key;
        state.next_key += 1;
        state.readers.push((key, at));
        Reader {
            film: self.clone(),
            key,
            changed: self.changed.subscribe(),
        }
    }

    /// Wait until something arrives, or something else happens to the film.
    pub fn changes(&self) -> watch::Receiver<()> {
        self.changed.subscribe()
    }

    /// What to tell a viewer at `now` seconds who should wait before playing on, or None if
    /// the rest will play through. `length` is the film's, or 0 if it isn't known.
    pub fn hold(&self, now: f64, length: f64, profile: Option<&Profile>) -> Option<String> {
        let mut state = self.lock();
        let from = state.readers.last().map_or(state.last_read, |r| r.1);
        let have = state.have();
        let storing = !state.straight && !state.over && !state.pieces.is_empty();
        if !storing || have.missing(from, self.total) == 0 {
            return None;
        }
        if state.trouble.is_some() {
            return Some(
                "Can't reach the site. Trying again…\nPress play to watch what is here already."
                    .into(),
            );
        }
        let speed = state.speed.reliable().filter(|_| length > 0.0);
        let Some(speed) = speed else {
            return Some(pace::message(None)).filter(|_| !state.full);
        };
        let even = Profile::even(length, self.total);
        let (profile, speed) = match profile {
            Some(profile) => (profile, speed),
            None => (&even, speed * 0.8), // busy scenes may take a lot more than the average
        };
        let wait = |until| {
            pace::wait(&View {
                profile,
                have: &have,
                now,
                from,
                until,
                speed,
            })
        };
        if state.saving == Saving::Yes {
            return Some(wait(self.total))
                .filter(|&s| s > 0.0)
                .map(|s| pace::message(Some(s)));
        }
        // Playing it through may take more space than we would normally use.
        let seconds = wait(self.total);
        let until = from.saturating_add(state.ahead()).min(self.total);
        let needed = until - from - have.missing(from, until) + (seconds * speed) as u64;
        let limit = (needed + needed / 7 + LARGEST_PART).min(state.most);
        if seconds > 0.0 && limit > state.limit {
            state.limit = limit;
            state.full = false;
        }
        let seconds = wait(from.saturating_add(state.ahead()));
        (seconds > 0.0 && !state.full).then(|| pace::message(Some(seconds)))
    }
}

impl State {
    fn delete(&mut self) {
        for path in self.pieces.drain(..).filter_map(|piece| piece.path) {
            let _ = fs::remove_file(path);
        }
    }

    fn stop_saving(&mut self, why: Stop) {
        if self.saving == Saving::Yes {
            self.saving = Saving::Stopped(why);
        }
    }
}

fn describe(film: &Film, state: &State) -> Unfinished {
    let part = |piece: &Piece| {
        let (path, have) = (piece.path.clone()?, piece.have.clone());
        Some(Part { path, have })
    };
    Unfinished {
        title: state.title.clone(),
        total: Some(film.total),
        tag: film.tag.clone(),
        parts: state.pieces.iter().filter_map(part).collect(),
    }
}

/// A part being fetched, so that nothing else fetches it too. Given up when dropped.
struct Claimed {
    film: Arc<Film>,
    key: u64,
    start: u64,
    end: u64,
}

impl Drop for Claimed {
    fn drop(&mut self) {
        self.film.lock().claims.retain(|claim| claim.0 != self.key);
    }
}

impl Claimed {
    async fn fetch(self, source: Arc<Source>, answer: Option<Answer>) -> Result<(), Stop> {
        let film = &self.film;
        let mut answer = match answer {
            Some(answer) => answer,
            None => source.get(self.start, self.end).await?,
        };
        source.check(&answer, film.total, film.tag.as_deref())?;
        if answer.start != self.start {
            let error = "the server sent another part than we asked for";
            return Err(Stop::Retry(error.into()));
        }
        let mut at = self.start;
        while let Some(chunk) = answer.chunk().await? {
            let chunk = chunk.as_ref();
            let chunk = &chunk[..chunk.len().min((self.end - at) as usize)];
            let Some(file) = film.lock().pieces.first().map(|piece| piece.file.clone()) else {
                return Ok(()); // deleted meanwhile
            };
            disk::write_at(&file, chunk, at).map_err(disk_error)?;
            let from = at;
            at += chunk.len() as u64;

            let mut state = film.lock();
            let pieces = &mut state.pieces;
            if let Some(piece) = pieces.iter_mut().find(|p| Arc::ptr_eq(&p.file, &file)) {
                piece.have.insert(from, at);
            }
            if let Some(claim) = state.claims.iter_mut().find(|claim| claim.0 == self.key) {
                claim.1 = at;
            }
            state.arrived += at - from;
            state.trouble = None;
            drop(state);
            film.changed.send_replace(());
        }
        if at < self.end {
            return Err(Stop::Retry("the connection dropped".to_string()));
        }
        Ok(())
    }
}

/// What a reader gets.
pub enum Read {
    Bytes(usize),
    /// It isn't here and won't be: get it from the site.
    Straight(Arc<Source>),
    /// There is no more of this film to be had.
    Over,
}

pub struct Reader {
    film: Arc<Film>,
    key: u64,
    changed: watch::Receiver<()>,
}

impl Reader {
    /// Read from `at`, waiting for it to arrive if need be.
    pub async fn read(&mut self, at: u64, buffer: &mut [u8]) -> Result<Read, std::io::Error> {
        loop {
            self.changed.borrow_and_update();
            if let Some((file, until)) = self.find(at) {
                let size = buffer.len().min((until - at) as usize);
                return disk::read_at(&file, &mut buffer[..size], at).map(Read::Bytes);
            }
            {
                let state = self.film.lock();
                if state.straight {
                    return Ok(Read::Straight(state.source.clone()));
                }
                // Without pieces its file was deleted, as the player has closed.
                if state.over || state.pieces.is_empty() {
                    return Ok(Read::Over);
                }
            }
            self.film.work.notify_one();
            if self.changed.changed().await.is_err() {
                return Ok(Read::Over);
            }
        }
    }

    /// Note that this is where we are, and look for a file that has it.
    fn find(&self, at: u64) -> Option<(Arc<File>, u64)> {
        let mut state = self.film.lock();
        state.last_read = at;
        if let Some(reader) = state.readers.iter_mut().find(|r| r.0 == self.key) {
            reader.1 = at;
        }
        let mut pieces = state.pieces.iter();
        pieces.find_map(|piece| {
            let until = piece.have.until(at);
            (until > at).then(|| (piece.file.clone(), until))
        })
    }
}

impl Drop for Reader {
    fn drop(&mut self) {
        self.film.lock().readers.retain(|r| r.0 != self.key);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ranges(list: &[(u64, u64)]) -> Ranges {
        list.to_vec().into()
    }

    #[test]
    fn fetches_what_a_viewer_needs_before_filling_gaps() {
        let taken = ranges(&[(0, 100), (300, 400)]);
        let next = |places: &[u64], ahead, all| next(&taken, 1000, places, ahead, all, 50);
        // Only saving: from the start.
        assert_eq!(next(&[], u64::MAX, true), Some((100, 150)));
        // After a skip: from there, then on past what is here already.
        assert_eq!(next(&[600], u64::MAX, true), Some((600, 650)));
        assert_eq!(next(&[350], u64::MAX, true), Some((400, 450)));
        // The most pressing place goes first.
        assert_eq!(next(&[700, 100], u64::MAX, true), Some((700, 750)));
        // Up to a gap's end, not into what is here.
        assert_eq!(next(&[280], u64::MAX, true), Some((280, 300)));
    }

    #[test]
    fn goes_back_for_the_gaps_only_when_saving() {
        let taken = ranges(&[(0, 100), (300, 1000)]);
        assert_eq!(next(&taken, 1000, &[500], 900, true, 50), Some((100, 150)));
        assert_eq!(next(&taken, 1000, &[500], 900, false, 50), None);
        let whole = ranges(&[(0, 1000)]);
        assert_eq!(next(&whole, 1000, &[500], u64::MAX, true, 50), None);
    }

    #[test]
    fn stays_within_reach_of_a_viewer_who_is_not_saving() {
        let taken = ranges(&[(0, 200)]);
        let next = |ahead| next(&taken, 1000, &[100], ahead, false, 50);
        assert_eq!(next(150), Some((200, 250)));
        assert_eq!(next(149), None);
    }

    #[test]
    fn frees_what_is_furthest_from_the_viewer() {
        let have = ranges(&[(0, 100), (200, 300), (500, 600), (800, 900)]);
        let surplus = |target| surplus(&have, target, (250, 550));
        assert_eq!(surplus(400), []);
        // First what they have seen, from the start.
        assert_eq!(surplus(370), [(0, 30)]);
        assert_eq!(surplus(260), [(0, 100), (200, 240)]);
        // Then from the end, and never what is near them.
        assert_eq!(surplus(200), [(0, 100), (200, 250), (850, 900)]);
        assert_eq!(surplus(0), [(0, 100), (200, 250), (800, 900), (550, 600)]);
    }
}
