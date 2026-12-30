# Film Index desktop

A [Tauri v2](https://v2.tauri.app) window around **https://films.chrisj.uk** that adds two things a
browser can't do: play films in **mpv**, and save them to this PC ("Save to PC"). Everything else is
the website itself.

## How it works

- `dist/index.html` is the start page. It checks that the site answers, then goes there. If the site
  can't be reached it keeps retrying and lists the films saved on this PC, ready to play.
- `src-tauri/src/` holds the commands both pages call through `window.__TAURI__`:
  - `player.rs`: mpv, and opening links. When mpv closes, the site is told where you stopped or that
    the film finished.
  - `download.rs`: saving a film. Interrupted saves resume; one save per film at a time.
  - `files.rs`: list, name, reveal, move and delete saved films.
  - `saves.rs`: `saves.json` (in the app's config folder), which records where each film was saved.
  - `web.rs`: checks for a new release, and whether the site is up.
- A new command must be added to `lib.rs` and to `permissions/app.toml`, or it is blocked. A test
  checks this for both pages.
- The site is updated separately from installed apps, so existing commands, arguments and fields must
  keep working. Only add.

## Build

You need [Rust](https://rustup.rs), Node, and Tauri's
[system packages](https://v2.tauri.app/start/prerequisites).

```sh
cd desktop
npm install
npm run tauri icon ../static/favicon.svg   # once; the icons aren't in git
npm run dev                                # run it
npm run build                              # make an installer
cd src-tauri && cargo test
```

Windows uses `src-tauri/windows.ico` instead, which is in git. Up to 40 px it holds the simpler drawing in
`windows-small.svg`, drawn again for each size so its edges fall on whole pixels, and from 48 px the
full icon. The first picture in it, 144 px, is the one the taskbar and title bar shrink.

Pushing a change under `desktop/` to `main` builds the installers on GitHub and publishes them as
`films-desktop-v<version>`. Set the version in `tauri.conf.json`, `Cargo.toml` and `package.json`.

## Good to know

- Install mpv separately (Windows: `winget install mpv.net`). The app finds it without a restart.
- Sign in through Cloudflare Access the first time; the session is remembered.
- If the server is down but Cloudflare still answers, the site counts as reachable and you see
  Cloudflare's page, not the offline list.
- The installers aren't code-signed, so Windows and macOS warn when you first open them.
