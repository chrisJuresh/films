//! Shared test helpers, and a check that both pages may call every command.

use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc;
use std::time::Duration;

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
    assert_eq!(commands.len(), 15);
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
