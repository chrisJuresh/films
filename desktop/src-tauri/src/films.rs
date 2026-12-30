//! The films being saved or watched right now, at most one file for each.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::film::{Fate, Film, Wanted, FIRST_PART};
use crate::lock;
use crate::saves::{Store, Unfinished};
use crate::serve::Server;
use crate::source::{Answer, Source, Stop};

/// Finding out about a film may take this long.
const OPEN_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Default)]
pub struct Films {
    open: Mutex<Vec<Arc<Film>>>,
    /// One film is opened at a time, so nobody opens the same one twice.
    opening: tokio::sync::Mutex<()>,
    server: tokio::sync::OnceCell<Server>,
}

/// A player that is open. The film is let go when this is dropped.
pub struct Watching {
    films: Arc<Films>,
    pub film: Arc<Film>,
    /// Where the player gets the film.
    pub url: String,
}

impl Drop for Watching {
    fn drop(&mut self) {
        if let Some(server) = self.films.server.get() {
            server.remove(&self.url);
        }
        self.films.leave(&self.film);
    }
}

impl Films {
    /// Start saving a film, with whatever is here of it already.
    pub async fn save(
        &self,
        store: &Store,
        id: i64,
        wanted: &Wanted,
        source: &Arc<Source>,
    ) -> Result<Arc<Film>, Stop> {
        let _one = self.opening.lock().await;
        let new = |answer: Answer| {
            let film = Arc::new(Film::new(store, id, source, &answer));
            film.use_source(source, Some(answer));
            film
        };
        let mut film = match self.find(store, id, source, true).await? {
            Found::Film(film) => film,
            Found::Other(answer) => new(answer),
        };
        if !film.save(wanted)? {
            if film.fate() == Fate::Unfinished {
                return Err(Stop::Disk(
                    "That drive can't hold a film with parts missing. \
                     Finish saving it where it is first, then move it."
                        .into(),
                ));
            }
            film = new(source.get(0, FIRST_PART).await?);
            film.save(wanted)?;
        }
        let mut open = lock(&self.open);
        if !open.iter().any(|f| Arc::ptr_eq(f, &film)) {
            open.push(film.clone());
        }
        drop(open);
        film.wake();
        Ok(film)
    }

    /// Let a player have a film, from what is here already and the site.
    pub async fn watch(
        self: &Arc<Self>,
        store: &Store,
        id: i64,
        source: &Arc<Source>,
    ) -> Result<Watching, Stop> {
        let server = self.server.get_or_try_init(Server::start).await;
        let server = server.map_err(|e| Stop::Disk(e.to_string()))?;
        let _one = self.opening.lock().await;
        let film = match self.find(store, id, source, false).await? {
            Found::Film(film) if film.can_have_gaps() || film.first_gap().is_none() => film,
            Found::Film(film) => {
                // Being saved from front to back. The player can't take from the middle of that.
                let film = film.beside();
                Arc::new(film)
            }
            Found::Other(answer) => {
                let film = Film::new(store, id, source, &answer);
                film.make_temporary();
                film.use_source(source, Some(answer));
                Arc::new(film)
            }
        };
        let url = server.add(&film).map_err(|e| Stop::Disk(e.to_string()))?;
        film.add_watcher();
        let mut open = lock(&self.open);
        if !open.iter().any(|f| Arc::ptr_eq(f, &film)) {
            open.push(film.clone());
        }
        drop(open);
        film.wake();
        Ok(Watching {
            films: self.clone(),
            url,
            film,
        })
    }

    /// The film if we have some of what `source` gives, else the start of what it does give.
    /// For a save, an unfinished one is never passed over: if it is of another file, that is
    /// an error, and only `Stop::Changed` is a reason to discard it.
    async fn find(
        &self,
        store: &Store,
        id: i64,
        source: &Arc<Source>,
        saving: bool,
    ) -> Result<Found, Stop> {
        let answer = |start, end| async move {
            let answer = tokio::time::timeout(OPEN_TIMEOUT, source.get(start, end)).await;
            answer.unwrap_or_else(|_| Err(Stop::Retry("the site didn't answer".into())))
        };
        let mut films: Vec<_> = {
            let mut open = lock(&self.open);
            // After trouble with its file, open that afresh.
            open.retain(|film| film.is_watched() || film.is_running() || !film.is_broken());
            open.iter().filter(|film| film.id == id).cloned().collect()
        };
        let unfinished = films.iter().find(|film| film.fate() == Fate::Unfinished);
        let unfinished = unfinished.cloned();
        let saved = if unfinished.is_none() {
            store.find_unfinished(id).map_err(Stop::Disk)?
        } else {
            None
        };
        if saving && (unfinished.is_some() || saved.is_some()) {
            films.retain(|film| film.fate() == Fate::Unfinished);
        }
        if let Some(film) = films.iter().find(|film| film.is_fetching(&source.url)) {
            film.use_source(source, None);
            return Ok(Found::Film(film.clone()));
        }

        // Ask for something we need anyway, and see whether it is of the same file.
        let gap = if films.iter().any(|film| film.is_running()) {
            (0, 1) // it is fetching what it needs itself
        } else if let Some(film) = &unfinished {
            film.first_gap().unwrap_or((0, 1))
        } else if let Some(saved) = &saved {
            let have = saved.have();
            let gap = have.gaps(0, saved.total.unwrap_or(u64::MAX)).next();
            gap.unwrap_or((0, 1))
        } else {
            (0, FIRST_PART)
        };
        let first = answer(gap.0, gap.1.min(gap.0 + FIRST_PART)).await?;
        for film in &films {
            if first.same_file(Some(film.total), film.tag.as_deref()) {
                let needed = !film.is_running() && film.first_gap().is_some_and(|g| g == gap);
                film.use_source(source, needed.then_some(first));
                return Ok(Found::Film(film.clone()));
            }
        }
        if let Some(film) = unfinished.filter(|_| saving) {
            source.check(&first, film.total, film.tag.as_deref())?;
        }
        let same = |saved: Unfinished| {
            // An old save may not say how big the film is, but it is at least this big.
            let end = saved.have().iter().last().map_or(0, |range| range.1);
            let total = saved.total.unwrap_or(first.total.max(end));
            source.check(&first, total, saved.tag.as_deref())?;
            Ok(saved)
        };
        match saved.map(same) {
            Some(Ok(saved)) => {
                let film = Film::unfinished(store, id, source, &first, saved)?;
                let needed = film.first_gap().is_some_and(|g| g.0 == gap.0);
                film.use_source(source, needed.then_some(first));
                let film = Arc::new(film);
                lock(&self.open).push(film.clone());
                return Ok(Found::Film(film));
            }
            Some(Err(stop)) if saving => return Err(stop),
            _ => {}
        }
        let from_start = gap == (0, FIRST_PART) || first.end == first.total && first.start == 0;
        Ok(Found::Other(if from_start {
            first
        } else {
            drop(first);
            answer(0, FIRST_PART).await?
        }))
    }

    /// A player closed.
    fn leave(&self, film: &Arc<Film>) {
        let mut open = lock(&self.open);
        if film.remove_watcher() {
            open.retain(|f| !Arc::ptr_eq(f, film));
        }
        drop(open);
        film.record();
    }

    /// A save has ended, one way or another.
    pub fn saved(&self, film: &Arc<Film>) {
        film.record();
        if !film.is_watched() && film.fate() == Fate::Finished {
            lock(&self.open).retain(|f| !Arc::ptr_eq(f, film));
        }
    }

    /// Delete an unfinished save. If the film is being watched, that goes on.
    pub fn discard(&self, store: &Store, id: i64) -> Result<(), String> {
        let mut open = lock(&self.open);
        let mut films = open.iter();
        let unfinished = films.find(|film| film.id == id && film.fate() == Fate::Unfinished);
        let Some(film) = unfinished.cloned() else {
            return store.discard(id);
        };
        film.forget()?;
        open.retain(|f| !Arc::ptr_eq(f, &film) || film.is_watched());
        Ok(())
    }

    /// Is this film being watched, or with None, any film?
    pub fn is_playing(&self, id: Option<i64>) -> bool {
        let open = lock(&self.open);
        let mut films = open.iter().filter(|film| id.is_none_or(|id| film.id == id));
        films.any(|film| film.is_watched())
    }

    /// The app is closing: note how far every save got.
    pub fn close(&self) {
        for film in lock(&self.open).drain(..) {
            match film.fate() {
                Fate::Unfinished => film.record(),
                Fate::Temporary => film.delete(),
                Fate::Finished => {}
            }
        }
    }
}

enum Found {
    Film(Arc<Film>),
    Other(Answer),
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::film::Saving;
    use crate::tests::{Site, TempDir};
    use reqwest::header::{HeaderMap, RANGE};
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::Ordering;
    use std::time::Instant;

    const MB: usize = 1 << 20;

    /// Bytes that are different everywhere.
    fn content(size: usize, seed: u64) -> Vec<u8> {
        let mut state = seed;
        let numbers = std::iter::repeat_with(move || {
            state = state
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            (state >> 32) as u32
        });
        numbers.take(size / 4).flat_map(u32::to_le_bytes).collect()
    }

    struct Setup {
        dir: TempDir,
        store: Store,
        films: Arc<Films>,
        site: Arc<Site>,
        content: Vec<u8>,
        /// How long the site must send another film before we believe it.
        patience: Duration,
    }

    impl Setup {
        fn new(size: usize, speed: usize) -> Setup {
            let dir = TempDir::new();
            let content = content(size, 1);
            Setup {
                store: Store::at(&dir.path("config"), &dir.path("cache")).unwrap(),
                films: Arc::default(),
                site: Site::start(content.clone(), speed as u64),
                content,
                dir,
                patience: Duration::from_secs(60),
            }
        }

        fn source(&self) -> Arc<Source> {
            let mut source = Source::new(self.site.url.clone(), HeaderMap::new()).unwrap();
            source.backoff = Duration::from_millis(20);
            source.patience = self.patience;
            Arc::new(source)
        }

        fn site_sends(&self, film: &[u8]) {
            *self.site.film.lock().unwrap() = Arc::new(film.to_vec());
        }

        /// Every byte the record says is here must be the right one.
        fn check_record(&self) -> Unfinished {
            let film = self.store.find_unfinished(1).unwrap().unwrap();
            for part in &film.parts {
                let file = fs::read(&part.path).unwrap();
                for (start, end) in part.have.iter() {
                    let range = start as usize..end as usize;
                    assert!(file[range.clone()] == self.content[range], "{start}..{end}");
                }
            }
            film
        }

        async fn watch(&self) -> Watching {
            let watching = self.films.watch(&self.store, 1, &self.source()).await;
            watching.ok().unwrap()
        }

        async fn save_in(&self, dir: &Path) -> Arc<Film> {
            self.try_save_in(dir).await.unwrap()
        }

        async fn try_save_in(&self, dir: &Path) -> Result<Arc<Film>, Stop> {
            let wanted = Wanted {
                path: dir.join("Ran (1985).mkv"),
                title: Some("Ran (1985)".into()),
                move_part: true,
            };
            let source = self.source();
            self.films.save(&self.store, 1, &wanted, &source).await
        }

        async fn save(&self) -> Arc<Film> {
            self.save_in(&self.dir.path("films")).await
        }

        /// Read `size` bytes from `at` as mpv does, asking for everything after it.
        async fn play(&self, watching: &Watching, at: usize, size: usize) {
            let mut connection = Connection::open(&watching.url, at).await;
            connection.expect(&self.content[at..at + size]).await;
        }

        fn is_whole(&self, path: &Path) {
            assert!(fs::read(path).unwrap() == self.content, "a different film");
            assert_eq!(self.store.find_saved(1).as_deref(), Some(path));
            assert_eq!(self.store.find_unfinished(1).unwrap(), None);
        }

        fn watching_files(&self) -> usize {
            fs::read_dir(&self.store.watching).map_or(0, Iterator::count)
        }
    }

    struct Connection {
        response: reqwest::Response,
        rest: Vec<u8>,
    }

    impl Connection {
        async fn open(url: &str, at: usize) -> Connection {
            let request = reqwest::Client::new().get(url);
            let request = request.header(RANGE, format!("bytes={at}-"));
            let response = request.send().await.unwrap();
            assert_eq!(response.status(), 206);
            Connection {
                response,
                rest: Vec::new(),
            }
        }

        async fn expect(&mut self, bytes: &[u8]) {
            while self.rest.len() < bytes.len() {
                let chunk = self.response.chunk().await.unwrap();
                self.rest.extend(chunk.expect("cut short"));
            }
            assert!(self.rest[..bytes.len()] == *bytes, "the wrong bytes");
            self.rest.drain(..bytes.len());
        }
    }

    async fn done(film: &Film) -> PathBuf {
        let mut changes = film.changes();
        loop {
            changes.borrow_and_update();
            match film.saving() {
                Saving::Yes => changes.changed().await.unwrap(),
                Saving::Done(path) => return path,
                other => panic!("{other:?}"),
            }
        }
    }

    async fn until(what: impl Fn() -> bool) {
        for _ in 0..2000 {
            if what() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("it never happened");
    }

    #[tokio::test]
    async fn watching_and_saving_fetch_everything_once() {
        let t = Setup::new(60 * MB, 30 * MB);
        let watching = t.watch().await;
        t.play(&watching, 0, 3 * MB).await;
        // Saving carries on with what was only being watched.
        let film = t.save().await;
        assert!(Arc::ptr_eq(&film, &watching.film));
        assert_eq!(t.watching_files(), 0);

        let skipped = Instant::now();
        t.play(&watching, 40 * MB, MB).await;
        let skipped = skipped.elapsed();
        t.play(&watching, 15 * MB, 2 * MB).await;
        t.play(&watching, 59 * MB, MB).await;
        // Reading on while the save finishes and the file gets its real name.
        let mut connection = Connection::open(&watching.url, 20 * MB).await;
        connection.expect(&t.content[20 * MB..21 * MB]).await;
        let path = done(&film).await;
        connection.expect(&t.content[21 * MB..]).await;
        t.play(&watching, 5 * MB, 20 * MB).await;

        assert_eq!(path, t.dir.path("films").join("Ran (1985).mkv"));
        t.is_whole(&path);
        assert_eq!(t.site.count(), (60 * MB as u64, 0), "sent, and sent twice");
        // From front to back it would have taken more than a second to get there.
        println!("after skipping: {skipped:?}");
        assert!(skipped < Duration::from_millis(900), "{skipped:?}");
        drop((watching, connection));
        assert!(!t.films.is_playing(None));
        assert!(path.exists(), "still there after the player closes");
    }

    #[tokio::test]
    async fn dropped_connections_cost_next_to_nothing() {
        let t = Setup::new(40 * MB, 60 * MB);
        t.site.drop_after.store(700_000, Ordering::Relaxed);
        let film = t.save().await;
        let watching = t.watch().await;
        t.play(&watching, 30 * MB, 4 * MB).await;
        t.is_whole(&done(&film).await);
        let (sent, twice) = t.site.count();
        println!("sent {sent}, twice {twice}");
        assert!(twice < MB as u64, "{twice}");
    }

    #[tokio::test]
    async fn a_save_goes_on_after_the_player_closes_and_the_other_way_round() {
        let t = Setup::new(30 * MB, 30 * MB);
        let film = t.save().await;
        let watching = t.watch().await;
        t.play(&watching, 20 * MB, MB).await;
        drop(watching);
        assert_eq!(film.saving(), Saving::Yes);

        let watching = t.watch().await;
        t.play(&watching, 10 * MB, MB).await;
        let folder = t.dir.path("films");
        assert_eq!(fs::read_dir(&folder).unwrap().count(), 1);
        t.films.discard(&t.store, 1).unwrap();
        assert_eq!(fs::read_dir(&folder).unwrap().count(), 0, "deleted at once");
        assert!(t.store.list().is_empty());
        t.play(&watching, 5 * MB, 20 * MB).await;

        // Saving after all, with what the player still had.
        let film = t.save().await;
        t.is_whole(&done(&film).await);
        assert_eq!(t.site.count(), (30 * MB as u64, 0));
        assert_eq!(t.watching_files(), 0);
    }

    #[tokio::test]
    async fn carries_on_after_the_app_closes() {
        let mut t = Setup::new(40 * MB, 30 * MB);
        let film = t.save().await;
        let watching = t.watch().await;
        t.play(&watching, 25 * MB, 5 * MB).await;
        t.films.close();
        let before = t.store.find_unfinished(1).unwrap().unwrap().have();
        assert!(before.iter().count() > 1, "with a gap: {before:?}");
        // What happens by itself when an app is gone: everything stops, files are closed.
        drop(watching);
        film.crash();
        tokio::time::sleep(Duration::from_millis(500)).await;
        t.site.sent.lock().unwrap().clear();

        t.films = Arc::default();
        let film = t.save().await;
        t.is_whole(&done(&film).await);
        let expected = 40 * MB as u64 - before.len();
        assert_eq!(t.site.count(), (expected, 0), "only what was missing");
    }

    /// With FILMS_TEST_OTHER_DRIVE naming a folder on another drive, this copies.
    #[tokio::test]
    async fn moves_what_was_watched_to_the_chosen_folder() {
        let t = Setup::new(40 * MB, 20 * MB);
        let other = std::env::var_os("FILMS_TEST_OTHER_DRIVE");
        let other = other.map(|root| TempDir::new_in(Path::new(&root)));
        let folder = other
            .as_ref()
            .map_or(t.dir.path("else"), |dir| dir.path("films"));
        let watching = t.watch().await;
        t.play(&watching, 20 * MB, 6 * MB).await;
        let film = t.save_in(&folder).await;
        t.play(&watching, 19 * MB, 9 * MB).await;
        let path = done(&film).await;
        assert_eq!(path.parent(), Some(folder.as_path()));
        t.is_whole(&path);
        assert_eq!(t.site.count(), (40 * MB as u64, 0));
        assert_eq!(t.watching_files(), 0);
    }

    /// The same when the old place can't be renamed, as between two drives.
    #[tokio::test]
    async fn copies_when_it_cannot_rename() {
        let t = Setup::new(40 * MB, 20 * MB);
        let watching = t.watch().await;
        t.play(&watching, 20 * MB, 6 * MB).await;
        fs::remove_dir_all(&t.store.watching).unwrap(); // the open file lives on
        let film = t.save().await;
        t.play(&watching, 19 * MB, 9 * MB).await;
        t.is_whole(&done(&film).await);
        assert_eq!(t.site.count(), (40 * MB as u64, 0));
    }

    #[tokio::test]
    async fn only_watching_keeps_to_its_space_and_leaves_nothing() {
        let t = Setup::new(60 * MB, 200 * MB);
        let watching = t.watch().await;
        watching.film.limit_to(16 * MB as u64);
        let mut connection = Connection::open(&watching.url, 0).await;
        tokio::time::sleep(Duration::from_millis(800)).await;
        // It gets well ahead, and then waits for the viewer.
        let ahead = watching.film.received();
        assert!(
            (10 * MB as u64..=16 * MB as u64).contains(&ahead),
            "{ahead}"
        );
        for start in (0..60 * MB).step_by(5 * MB) {
            connection.expect(&t.content[start..start + 5 * MB]).await;
            assert!(watching.film.received() <= 17 * MB as u64);
        }
        assert_eq!(t.site.count(), (60 * MB as u64, 0));
        // Going back to what is gone fetches it again.
        t.play(&watching, 0, MB).await;
        assert_eq!(t.watching_files(), 1);
        drop(watching);
        assert_eq!(t.watching_files(), 0);
        assert!(t.store.list().is_empty());
    }

    #[tokio::test]
    async fn a_connection_ends_when_the_player_has_closed() {
        let t = Setup::new(20 * MB, 5 * MB);
        let watching = t.watch().await;
        let mut connection = Connection::open(&watching.url, 0).await;
        connection.expect(&t.content[..MB]).await;
        drop(watching);
        while let Ok(Some(_)) = connection.response.chunk().await {}
    }

    #[tokio::test]
    async fn plays_straight_from_the_site_without_room() {
        let t = Setup::new(20 * MB, 200 * MB);
        t.site.drop_after.store(3_000_000, Ordering::Relaxed);
        let watching = t.watch().await;
        watching.film.stop_storing();
        t.play(&watching, 2 * MB, 18 * MB).await;
        // A save stores it after all.
        t.site.drop_after.store(0, Ordering::Relaxed);
        let film = t.save().await;
        t.is_whole(&done(&film).await);
    }

    #[tokio::test]
    async fn an_outage_only_ends_a_save_that_nobody_watches() {
        // Far longer than what can be on its way when the site goes down.
        let t = Setup::new(120 * MB, 10 * MB);
        let film = t.save().await;
        let watching = t.watch().await;
        until(|| film.received() > 3 * MB as u64).await;
        let down = |down| t.site.down.store(down, Ordering::Relaxed);
        down(true);
        let trouble = || {
            let message = film.hold(0.0, 60.0, None);
            message.is_some_and(|text| text.contains("Can't reach"))
        };
        until(trouble).await;
        tokio::time::sleep(Duration::from_millis(1500)).await; // far more than six tries
        assert_eq!(film.saving(), Saving::Yes);
        down(false);
        let before = film.received();
        until(|| film.received() > before + 3 * MB as u64).await;
        assert!(!trouble());
        drop(watching);
        down(true);
        until(|| matches!(film.saving(), Saving::Stopped(Stop::Fail(_)))).await;
        t.films.saved(&film);
        assert_eq!(t.check_record().have().len(), film.received());
        assert_eq!(t.site.count().1, 0);
    }

    #[tokio::test]
    async fn another_film_for_a_moment_costs_nothing() {
        let t = Setup::new(40 * MB, 20 * MB);
        let film = t.save().await;
        until(|| film.received() > 5 * MB as u64).await;
        t.site_sends(&content(4 * MB, 2));
        let doubt = || {
            film.hold(0.0, 60.0, None)
                .is_some_and(|text| text.contains("Can't reach"))
        };
        until(doubt).await;
        tokio::time::sleep(Duration::from_millis(1500)).await; // far more than six tries
        assert_eq!(film.saving(), Saving::Yes);
        assert!(film.received() > 5 * MB as u64);
        t.site_sends(&t.content);
        t.is_whole(&done(&film).await);
    }

    /// The same, but it is the first thing we hear when carrying on with a save.
    #[tokio::test]
    async fn another_film_does_not_replace_an_unfinished_one() {
        let mut t = Setup::new(40 * MB, 20 * MB);
        let film = t.save().await;
        until(|| film.received() > 8 * MB as u64).await;
        t.films.close();
        film.crash();
        t.films = Arc::default();
        let before = t.check_record();

        let other = content(12 * MB, 2);
        t.site_sends(&other);
        let watching = t.watch().await; // plays what there is to play
        let mut connection = Connection::open(&watching.url, 0).await;
        connection.expect(&other[..MB]).await;
        for _ in 0..5 {
            let result = t.try_save_in(&t.dir.path("films")).await;
            assert!(matches!(result, Err(Stop::Retry(_))));
        }
        assert_eq!(t.check_record(), before);

        t.site_sends(&t.content);
        let film = t.save().await;
        assert!(film.received() >= before.have().len());
        t.is_whole(&done(&film).await);
    }

    /// While another program has the file open without letting it be deleted.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_save_that_cannot_be_deleted_stays_whole() {
        use std::os::windows::fs::OpenOptionsExt;
        let t = Setup::new(60 * MB, 40 * MB);
        let film = t.save().await;
        let watching = t.watch().await;
        until(|| film.received() > 20 * MB as u64).await;
        let path = t.dir.path("films").join("Ran (1985).mkv.saving");
        const FILE_SHARE_READ_WRITE: u32 = 3;
        let mut options = fs::OpenOptions::new();
        let other_program = options.read(true).share_mode(FILE_SHARE_READ_WRITE);
        let other_program = other_program.open(&path).unwrap();
        assert!(t.films.discard(&t.store, 1).is_err());
        assert_eq!((film.fate(), film.saving()), (Fate::Unfinished, Saving::No));

        // If it were only being watched now, this would free most of it.
        film.limit_to(8 * MB as u64);
        t.play(&watching, 30 * MB, 20 * MB).await;
        film.record();
        assert!(t.check_record().have().len() > 20 * MB as u64);
        drop(other_program);
        let film = t.save().await;
        t.is_whole(&done(&film).await);
    }

    #[tokio::test]
    async fn a_drive_without_gaps_does_not_lose_the_save() {
        let t = Setup::new(40 * MB, 20 * MB);
        let film = t.save().await;
        let watching = t.watch().await;
        t.play(&watching, 25 * MB, 5 * MB).await;
        drop(watching);
        t.films.close();
        film.crash();
        let before = t.check_record();
        assert!(before.have().iter().count() > 1, "with a gap");

        let t = Setup {
            films: Arc::default(),
            ..t
        };
        let result = t.try_save_in(&t.dir.path("no-gaps")).await;
        assert!(matches!(result, Err(Stop::Disk(text)) if text.contains("parts missing")));
        assert_eq!(t.check_record(), before);
        let left = fs::read_dir(t.dir.path("no-gaps")).unwrap().count();
        assert_eq!(left, 0, "no empty file");
        let film = t.save().await;
        t.is_whole(&done(&film).await);
    }

    #[tokio::test]
    async fn a_skip_goes_on_when_space_cannot_be_freed() {
        let t = Setup::new(60 * MB, 100 * MB);
        let watching = t.watch().await;
        watching.film.limit_to(16 * MB as u64);
        t.play(&watching, 0, MB).await;
        until(|| watching.film.is_full()).await;
        // From here on, anything more needs something else freed first, which fails.
        watching.film.limit_to(watching.film.received());
        watching.film.make_read_only();
        let skip = t.play(&watching, 40 * MB, 5 * MB);
        let skip = tokio::time::timeout(Duration::from_secs(20), skip).await;
        skip.expect("it waits for ever");
    }

    #[tokio::test]
    async fn starts_over_when_the_film_changes() {
        let mut t = Setup::new(40 * MB, 20 * MB);
        t.patience = Duration::from_millis(500);
        let film = t.save().await;
        until(|| film.received() > 5 * MB as u64).await;
        t.content = content(30 * MB, 2);
        t.site_sends(&t.content);
        until(|| film.saving() == Saving::Stopped(Stop::Changed)).await;
        t.films.discard(&t.store, 1).unwrap();
        let film = t.save().await;
        t.is_whole(&done(&film).await);
    }

    #[tokio::test]
    async fn holds_the_film_until_the_rest_plays_through() {
        let t = Setup::new(40 * MB, 4 * MB);
        let watching = t.watch().await;
        let film = &watching.film;
        let _player = Connection::open(&watching.url, 0).await;
        // 5 MB a second of film, which is more than arrives.
        let hold = || film.hold(0.0, 8.0, None);
        assert_eq!(hold(), Some(crate::pace::message(None)), "no speed yet");
        until(|| hold().is_some_and(|text| text.contains(": about "))).await;
        let started = Instant::now();
        until(|| hold().is_none()).await;
        println!("held for {:?}", started.elapsed());
        assert!(film.received() > 15 * MB as u64, "{}", film.received());
        until(|| film.received() == 40 * MB as u64).await;
        assert_eq!(film.hold(0.0, 8.0, None), None);
    }

    #[tokio::test]
    async fn addresses_work_only_while_the_player_is_open() {
        let t = Setup::new(MB, 100 * MB);
        let watching = t.watch().await;
        let url = watching.url.clone();
        assert!(url.starts_with("http://127.0.0.1:"));
        let client = reqwest::Client::new();
        let status = |url: String| async { client.get(url).send().await.unwrap().status() };
        assert_eq!(status(url.clone()).await, 200);
        assert_eq!(status(format!("{url}0")).await, 404);
        let head = client.head(&url).send().await.unwrap();
        assert_eq!(head.headers()["content-length"], "1048576");
        assert_eq!(head.headers()["content-type"], "video/x-matroska");
        assert_eq!(client.post(&url).send().await.unwrap().status(), 405);
        let past = client.get(&url).header(RANGE, "bytes=1048576-");
        assert_eq!(past.send().await.unwrap().status(), 416);
        drop(watching);
        assert_eq!(status(url).await, 404);
    }
}
