//! Shared test helpers, and a check that both pages may call every command.

use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use tauri::ipc::{CallbackFn, InvokeBody};
use tauri::test::{get_ipc_response, mock_builder, INVOKE_KEY};
use tauri::webview::InvokeRequest;
use tauri::Manager;

pub struct TempDir(PathBuf);

impl TempDir {
    pub fn new() -> TempDir {
        TempDir::new_in(&std::env::temp_dir())
    }

    pub fn new_in(root: &Path) -> TempDir {
        static COUNT: AtomicU32 = AtomicU32::new(0);
        let n = COUNT.fetch_add(1, Ordering::Relaxed);
        let dir = root.join(format!("films-desktop-test-{}-{n}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        TempDir(dir)
    }

    pub fn path(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A local HTTP server giving one canned response per connection, then nothing.
/// "STALL" in front keeps the connection open afterwards. Requests are sent back.
pub fn serve(responses: Vec<String>) -> (String, mpsc::Receiver<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/film", listener.local_addr().unwrap());
    let (sender, requests) = mpsc::channel();
    std::thread::spawn(move || {
        for response in responses {
            let (mut socket, _) = listener.accept().unwrap();
            let lines = BufReader::new(&socket).lines().map_while(Result::ok);
            let request: Vec<String> = lines.take_while(|line| !line.is_empty()).collect();
            let _ = sender.send(request.join("\n"));
            let stall = response.strip_prefix("STALL");
            let _ = socket.write_all(stall.unwrap_or(&response).as_bytes());
            if stall.is_some() {
                std::thread::sleep(Duration::from_secs(30));
            }
        }
    });
    (url, requests)
}

/// A stand-in for the site with one film: it sends parts, isn't too fast, can drop
/// connections, and remembers every byte it sent.
pub struct Site {
    pub url: String,
    pub film: Mutex<Arc<Vec<u8>>>,
    /// Bytes a second, all connections together.
    pub speed: AtomicU64,
    /// Drop each connection after this many bytes. 0 for never.
    pub drop_after: AtomicU64,
    /// Drop every connection at once.
    pub down: AtomicBool,
    /// Each piece sent: start and end.
    pub sent: Mutex<Vec<(u64, u64)>>,
    /// When the next piece may go out.
    next: Mutex<Instant>,
}

impl Site {
    pub fn start(film: Vec<u8>, speed: u64) -> Arc<Site> {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let site = Arc::new(Site {
            url: format!("http://{}/film", listener.local_addr().unwrap()),
            film: Mutex::new(Arc::new(film)),
            speed: speed.into(),
            drop_after: 0.into(),
            down: false.into(),
            sent: Mutex::default(),
            next: Mutex::new(Instant::now()),
        });
        let served = site.clone();
        std::thread::spawn(move || {
            for socket in listener.incoming().map_while(Result::ok) {
                let site = served.clone();
                std::thread::spawn(move || while site.answer(&socket).is_some() {});
            }
        });
        site
    }

    fn answer(&self, mut socket: &TcpStream) -> Option<()> {
        let lines = BufReader::new(socket).lines().map_while(Result::ok);
        let request: Vec<String> = lines.take_while(|line| !line.is_empty()).collect();
        let request = request.join("\n").to_ascii_lowercase();
        let (_, range) = request.split_once("range: bytes=")?;
        let (start, end) = range.lines().next()?.split_once('-')?;
        if self.down.load(Ordering::Relaxed) {
            return None;
        }
        let film = self.film.lock().unwrap().clone();
        let total = film.len();
        let start: usize = start.parse().ok()?;
        let end = end.parse::<usize>().map_or(total, |end| total.min(end + 1));
        if start >= total {
            let head = format!(
                "HTTP/1.1 416 Range Not Satisfiable\r\nETag: \"{total}-{}\"\r\n\
                 Content-Range: bytes */{total}\r\nContent-Length: 0\r\n\r\n",
                film[0]
            );
            return socket.write_all(head.as_bytes()).ok();
        }
        let head = format!(
            "HTTP/1.1 206 Partial Content\r\nContent-Type: video/x-matroska\r\n\
             ETag: \"{total}-{}\"\r\nContent-Range: bytes {start}-{}/{total}\r\n\
             Content-Length: {}\r\n\r\n",
            film[0],
            end - 1,
            end - start
        );
        socket.write_all(head.as_bytes()).ok()?;
        let drop_after = self.drop_after.load(Ordering::Relaxed) as usize;
        let mut at = start;
        while at < end {
            let piece = (end - at).min(16 * 1024);
            let speed = self.speed.load(Ordering::Relaxed) as f64;
            let wait = {
                let mut next = self.next.lock().unwrap();
                *next = (*next).max(Instant::now()) + Duration::from_secs_f64(piece as f64 / speed);
                next.saturating_duration_since(Instant::now())
            };
            std::thread::sleep(wait);
            socket.write_all(&film[at..at + piece]).ok()?;
            let sent = (at as u64, (at + piece) as u64);
            self.sent.lock().unwrap().push(sent);
            at += piece;
            if drop_after > 0 && at - start >= drop_after {
                let _ = socket.shutdown(std::net::Shutdown::Both);
                return None;
            }
        }
        Some(())
    }

    /// How many bytes were sent, and how many of those for a second time.
    pub fn count(&self) -> (u64, u64) {
        let mut once = crate::ranges::Ranges::default();
        let mut total = 0;
        for &(start, end) in self.sent.lock().unwrap().iter() {
            once.insert(start, end);
            total += end - start;
        }
        (total, total - once.len())
    }
}

#[test]
fn both_pages_may_call_every_command() {
    let mut context = tauri::generate_context!();
    context.config_mut().identifier = "uk.chrisj.films.desktop.test".to_string();
    context.config_mut().app.windows.clear();
    // The permission check runs before the handler, so a stub that says yes will do.
    let app = mock_builder()
        .invoke_handler(|invoke| {
            invoke.resolver.resolve("allowed");
            true
        })
        .build(context)
        .unwrap();
    let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    let call = |url: &str, command: &str| {
        let request = InvokeRequest {
            cmd: command.to_string(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: url.parse().unwrap(),
            body: InvokeBody::default(),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.to_string(),
        };
        get_ipc_response(&window, request).is_ok()
    };
    let local = if cfg!(windows) {
        "http://tauri.localhost/"
    } else {
        "tauri://localhost/"
    };
    // Every command in lib.rs's generate_handler!, read from the source so none is forgotten.
    let source = include_str!("lib.rs");
    let list = source
        .split("generate_handler![")
        .nth(1)
        .unwrap()
        .split(']')
        .next()
        .unwrap();
    let commands: Vec<&str> = list
        .split(',')
        .filter_map(|c| c.trim().split("::").nth(1))
        .collect();
    assert_eq!(commands.len(), 17);
    for command in commands {
        assert!(call(local, command), "{command} from the local page");
        assert!(
            call("https://films.chrisj.uk/film/1", command),
            "{command} from the site"
        );
        assert!(
            !call("https://example.com/", command),
            "{command} from elsewhere"
        );
    }
    // Tauri makes a data folder for the window; only ever removes an empty one.
    let _ = std::fs::remove_dir(app.path().app_local_data_dir().unwrap());
}
