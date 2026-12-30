//! Film Index desktop: a window around https://films.chrisj.uk that adds mpv
//! playback and films saved on this PC. The site calls the commands below.

mod download;
mod files;
mod player;
mod saves;
mod update;
mod web;

use std::sync::{Mutex, MutexGuard, PoisonError};

use tauri::Manager;

/// Lock a mutex, carrying on if another thread panicked while holding it.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

pub fn run() {
    // A new command must also be listed in permissions/app.toml.
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(update::Found::default())
        .setup(|app| {
            app.manage(update::Running::new(app.handle())?);
            Ok(())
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
        .run(tauri::generate_context!())
        .expect("error while running the Film Index desktop app");
}

#[cfg(test)]
mod tests;
