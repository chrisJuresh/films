//! Film Index desktop: a window around https://films.chrisj.uk that adds mpv
//! playback and films saved on this PC. The site calls the commands below.

mod disk;
mod download;
mod files;
mod film;
mod films;
mod pace;
mod player;
mod ranges;
mod saves;
mod serve;
mod source;
mod update;
mod web;

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use tauri::{AppHandle, Manager, RunEvent, WindowEvent};

use films::Films;

/// Lock a mutex, carrying on if another thread panicked while holding it.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Bring the window back, as it may be hidden, minimised or behind others.
fn show(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

pub fn run() {
    // A new command must also be listed in permissions/app.toml.
    tauri::Builder::default()
        // Must come first. Opening the app again shows this copy instead: two couldn't share
        // a download, and an update closes them all.
        .plugin(tauri_plugin_single_instance::init(|app, _, _| show(app)))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(update::Found::default())
        .manage(Arc::<Films>::default())
        .setup(|app| {
            if let Ok(store) = saves::Store::open(app.handle()) {
                store.clean_up();
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // mpv gets the film from this app, so stay until it closes (see player.rs).
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.state::<Arc<Films>>().is_playing(None) && window.hide().is_ok() {
                    api.prevent_close();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            player::player_info,
            player::open_in_player,
            player::open_external,
            update::find_update,
            update::install_update,
            web::check_update,
            web::site_reachable,
            files::local_file,
            files::local_downloads,
            files::name_local_files,
            files::reveal_file,
            files::open_downloads_dir,
            files::pick_folder,
            files::move_local_file,
            files::delete_local_file,
            download::download_to_pc,
            download::cancel_download,
        ])
        .build(tauri::generate_context!())
        .expect("error while running the Film Index desktop app")
        .run(|app, event| match event {
            RunEvent::Exit => app.state::<Arc<Films>>().close(),
            // macOS doesn't start a second copy, but tells the first one.
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } => show(app),
            _ => {}
        });
}

#[cfg(test)]
mod tests;
