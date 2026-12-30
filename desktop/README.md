# Film Index desktop

A [Tauri v2](https://v2.tauri.app) window around **https://films.chrisj.uk** that adds two things a
browser can't do: play films in **mpv**, and save them to this PC ("Save to PC"). Everything else is
the website itself.

## How it works

- `dist/index.html` is the start page. It checks that the site answers, then goes there. If the site
  can't be reached it keeps retrying and lists the films saved on this PC, ready to play.
- Before that it installs a newer version of the app, if there is one (see Updates).
- `src-tauri/src/` holds the commands both pages call through `window.__TAURI__`:
  - `player.rs`: mpv, and opening links. When mpv closes, the site is told where you stopped or that
    the film finished.
  - `download.rs`: saving a film. Interrupted saves resume, in another folder if asked; one save per
    film at a time.
  - `films.rs` and `film.rs`: the films being watched or saved, see below.
  - `files.rs`: list, name, reveal, move and delete saved films.
  - `saves.rs`: `saves.json` (in the app's config folder), which records where each film was saved,
    and `unfinished.json`, which records which parts of unfinished ones are here.
  - `update.rs`: installs a new release when the app opens.
  - `web.rs`: tells the site about a new release, and checks whether the site is up.
- A new command must be added to `lib.rs` and to `permissions/app.toml`, or it is blocked. A test
  checks this for both pages.
- The site is updated separately from installed apps, so existing commands, arguments and fields must
  keep working. Only add.

## Watching and saving share one download

mpv doesn't play from the site but from the app (`serve.rs`, only reachable from this PC), and the app
fetches each part of the film once, for watching and saving alike.

- `film.rs` decides what to fetch: first what the viewer needs, then the gaps they skipped over. It
  asks the site for one part at a time (`source.rs`), so a skip never wastes what is on its way.
- `waiting.lua` runs in mpv. It holds the film at the start, after a skip and when it runs dry, until
  `pace.rs` expects the rest to play without stopping. Pressing play starts it anyway.
- A film that is only watched is kept in the app's cache folder, about 8 GB around the viewer, or more
  if it takes that to play through. It is deleted when mpv closes, or when the app next opens.
- An unfinished save is a `.saving` file, which can have gaps. The `.part` files of version 0.3 have
  none, and carry on as `.saving` files.
- If the site sends another file than the one a save is of, that may be for a moment, so the save only
  starts over once the site has sent the same other file for a minute.
- If the window is closed while mpv plays, the app stays out of sight until mpv closes. Opening the
  app again brings the window back: there is only ever one copy.
- If any of this fails, mpv plays from the site, as in version 0.3. The film is then downloaded twice
  if it is also being saved. That is always so on a drive that can't hold files with gaps (exFAT).

## Build

You need [Rust](https://rustup.rs), Node, and Tauri's
[system packages](https://v2.tauri.app/start/prerequisites).

```sh
cd desktop
npm install
npm run tauri icon ../static/favicon.svg   # once; the icons aren't in git
npm run dev                                # run it, with the installed app closed
npm run build -- --no-sign                 # make an installer
cd src-tauri && cargo test
```

`cargo test real_mpv -- --ignored --nocapture` plays a film in a real mpv from a slow test server.
Set `FILMS_TEST_MPV` to the mpv program and `FILMS_TEST_FILM` to a film of about 100 s and 1 MB/s. With
`FILMS_TEST_OTHER_DRIVE` set to a folder on another drive, `cargo test` also moves films between drives,
and with `FILMS_TEST_NO_GAPS_DRIVE` set to one on an exFAT drive, it checks that the app notices.

Windows uses `src-tauri/windows.ico` instead, which is in git. Up to 40 px it holds the simpler drawing in
`windows-small.svg`, drawn again for each size so its edges fall on whole pixels, and from 48 px the
full icon. The first picture in it, 144 px, is the one the taskbar and title bar shrink.

Pushing a change under `desktop/` to `main` builds the installers on GitHub and publishes them as
`films-desktop-v<version>`. Set the version in `tauri.conf.json`, `Cargo.toml` and `package.json`.

## Updates

When the app opens it reads `latest.json` from the newest GitHub release. If that is a newer version,
it downloads the installer, checks its signature, installs it and starts again.

- If anything goes wrong the app just opens, and tries that version again a day later. Meanwhile the
  site shows an "Update the app" link.
- On Linux only the AppImage updates itself. The `.deb` and `.rpm` have to be installed by hand.
- Updates are signed with a private key that is not in this repo. GitHub has it as the secrets
  `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`; the matching public key is in
  `tauri.conf.json`. **If the private key is lost, installed apps can't update any more** and need
  one install by hand with a new key.

## Good to know

- Install mpv separately (Windows: `winget install mpv.net`). The app finds it without a restart.
- Sign in through Cloudflare Access the first time; the session is remembered.
- If the server is down but Cloudflare still answers, the site counts as reachable and you see
  Cloudflare's page, not the offline list.
- The installers aren't code-signed, so Windows and macOS warn when you first open them.
