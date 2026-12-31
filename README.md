# Film Index

A self-hosted catalogue, tracker, and player for TSPDT's ranked film canon — the full **~26,500-film Starting List**, headlined by the **1,000 Greatest Films**. Browse the ranking, keep a per-user watchlist, fetch films into your media library with one click, and watch them in the browser or in mpv.

[![Container build](https://github.com/chrisJuresh/films/actions/workflows/deploy.yml/badge.svg)](https://github.com/chrisJuresh/films/actions/workflows/deploy.yml)
[![Desktop build](https://github.com/chrisJuresh/films/actions/workflows/desktop.yml/badge.svg)](https://github.com/chrisJuresh/films/actions/workflows/desktop.yml)
[![Latest desktop release](https://img.shields.io/github/v/release/chrisJuresh/films)](https://github.com/chrisJuresh/films/releases/latest)

["They Shoot Pictures, Don't They?"](https://theyshootpictures.com) aggregates thousands of critics' polls into an annual ranking of the greatest films ever made. Working through that list is a years-long project, and no single streaming service has more than a fraction of it. Film Index turns the list into a private cinema: a SvelteKit web app over a SQLite database synced from the official spreadsheet, wired into a Radarr/Prowlarr/qBittorrent home-server stack for acquisition and an ffmpeg/Intel-iGPU pipeline for playback, plus a Tauri desktop app for native mpv viewing.

It runs on my home server at **films.chrisj.uk**, behind a Cloudflare Tunnel with Cloudflare Access SSO, so the instance itself is private — but everything here is reproducible from this repo.


## Features

**Catalogue & tracking**

- The full TSPDT Starting List (~26,500 films) with per-edition rank history (charted on each film's page), synced idempotently from the official `.xls` — new editions need no schema change.
- Faceted browsing: search by title, director or year (accents and word order don't matter), decade, genre, country, colour, "new this edition", and download state, with infinite scroll, and a Back button that returns you to the same spot.
- Per-user watchlist / seen / rewatch / unfinished, keyed on your Cloudflare Access identity — no accounts to build, nothing to log into twice.
- Letterboxd import: drop in the export `.zip` (or just its `watched.csv` — parsed with a hand-written, zero-dependency ZIP reader), tracked separately from site state, with a reconciliation page for mismatches.
- TMDB + OMDb enrichment (posters, cast, trailers, IMDb/RT/Metacritic ratings) cached in SQLite and served from a local poster cache. Without API keys the app still works, with typographic posters.
- An age-rating slider that maps dozens of national certification systems (MPAA, BBFC, HK Cat I–III, Korean, Israeli, Thai…) onto one "minimum age" axis — most-restrictive-wins, so nothing unsuitable slips into a younger bracket.

**Acquisition (home-server integrations)**

- One-click Download via Radarr. Radarr misses releases when a film's festival year differs from TMDB's, or when a number in the title looks like a resolution (*"Jeanne Dielman, 23, quai du Commerce, 1080 Bruxelles"*). The app does its own matching on title and year, and tells Radarr which film a release is for, so those download like any other. Where Radarr won't take a release at all, it goes to qBittorrent directly and is imported by film id when it finishes.
- "Choose a release" lists everything on offer (quality, size, seeders, and why Radarr would skip it), with the recommended one marked. What a search finds is kept with its date and shown whenever you come back to the film, and a search carries on if you close the page.
- A Downloads page for what's on its way, what's still waiting for a release, and what needs attention, with progress on the posters too.
- If nothing is available yet, the film stays wanted and downloads by itself when something turns up.

**Playback**

- **In the browser**: plays the file directly when the browser can open it. Anything else is streamed as HLS, and you can skip anywhere: the picture is sent untouched if the browser can show it (H.264, HEVC, AV1) with only the sound converted, and otherwise converted on the Intel iGPU (VAAPI). It picks one quality before starting (the original, 1440p, 1080p or 720p, or choose your own in the player), waits until the rest will play through at your connection's speed, and never changes it on the way.
- **Compressed copies**: every film added here gets one by itself, as small as it can be while looking and sounding the same (AV1 with its quality checked against the original by VMAF, HDR as ordinary video, Opus in the film's language and English, English subtitles). A switch in the sidebar decides, per account, whether you watch and save those or the originals, and a film's page shows which one you get and lets you choose differently for that film. A badge on each film shows whether its copy is there, being made or waiting.
- **In mpv** via the desktop app: streams the file as it is, authenticates through Cloudflare Access automatically, resumes where you left off, and reports the position back so your watched-% stays in sync.
- **Offline**: "Save to PC" downloads the film to any folder (and moves it between folders and drives later) with resume-after-disconnect (HTTP Range), retry, and app-wide progress.
- Playback position is stored per user across all three modes.

## Architecture

```mermaid
flowchart LR
    subgraph Data
        XLS["TSPDT StartingList.xls"] -->|"sync/tspdt_sync.py<br>(idempotent, hash-diffed)"| DB[("tspdt.db<br>SQLite")]
        TMDB["TMDB / OMDb"] -->|enrichment cache| DB
    end

    subgraph Server["SvelteKit server (Node 22, zero runtime deps)"]
        DB --> APP["adapter-node app"]
        APP --> FF["ffmpeg<br>VAAPI stream / AV1 copies"]
        APP --> RAD["Radarr v3"]
        APP --> PRO["Prowlarr (more releases)"]
        APP --> QB["qBittorrent (last resort)"]
        RAD <--> QB
    end

    subgraph Clients
        B["Browser"] --> CF
        T["Tauri desktop app"] --> CF
        T -->|"open_in_player"| MPV["mpv"]
        MPV -->|"position"| T
    end

    CF["Cloudflare Tunnel + Access (SSO)"] --> APP
```

Three deliberate design choices shape the codebase:

1. **Zero runtime npm dependencies.** The server uses Node 22's built-in `node:sqlite`, `fetch`, and streams; the Letterboxd ZIP/CSV parsers are hand-written. `package.json` has only dev-dependencies, so the built output is fully self-contained.
2. **SQLite as the single source of truth.** The Python sync is set-based and transactional (insert / update / reactivate / soft-delete, detected via per-film content hashes), and the ranking page is served by a partial covering index — an index-only scan the sync report proves with `EXPLAIN QUERY PLAN`.
3. **Identity from the edge.** Cloudflare Access authenticates every request and injects the user's email as a header; the app trusts it only because the container's port is never published to the LAN (see [`deploy/README.md`](deploy/README.md) for the threat model).

## Project structure

```
sync/       Python pipeline: TSPDT .xls → SQLite (+ age-rating backfill)
src/        SvelteKit app
  lib/server/   the catalogue (in memory), the database, Radarr/Prowlarr/qBittorrent clients, streaming, metadata
  routes/       catalogue, film page, downloads tracker, letterboxd, /api/*
desktop/    Tauri v2 (Rust) desktop app — mpv playback, save-to-PC, updates
deploy/     Dockerfile, compose stack, deployment docs (tunnel + Access + GHCR)
test/       node:test suites, run against a mock Radarr/Prowlarr/qBittorrent
```

## Quick start (development)

Requires **Node ≥ 22** (the app uses the built-in `node:sqlite`) and **Python 3**.

```bash
# 1. Build the catalogue database (downloads the TSPDT spreadsheet)
pip install -r sync/requirements.txt
python sync/tspdt_sync.py

# 2. Run the app
npm install
npm run dev          # → http://localhost:5178
```

That's a working catalogue with typographic posters. Everything else is opt-in via environment variables — copy `.env.example` to `.env` and fill in what you use:

| Variable | Enables |
|---|---|
| `TSPDT_TMDB_KEY` | Poster/backdrop art, cast, trailers (free key) |
| `TSPDT_OMDB_KEY` | IMDb / Rotten Tomatoes / Metacritic ratings, plot |
| `RADARR_URL`, `RADARR_API_KEY`, `RADARR_ROOT_FOLDER`, `RADARR_QUALITY_PROFILE_ID` | The Download button (all four required) |
| `PROWLARR_URL`, `PROWLARR_API_KEY` | Releases Radarr's own search misses |
| `QBITTORRENT_URL`, `QBITTORRENT_USER`, `QBITTORRENT_PASS` | Last-resort downloads Radarr won't accept |
| `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` | Desktop-app auth (mpv/downloader) through Cloudflare Access |
| `VAAPI_DEVICE`, `MEDIA_ROOTS`, `RADARR_MEDIA_PREFIX` | iGPU transcoding + media-path mapping |
| `COMPRESSED_DIR`, `COMPRESSED_RESERVE_GB`, `COMPRESS_FFMPEG`, `COMPRESS_REST`, `COMPRESS=0` | Compressed copies: where they go (none are made until this is set), how much disk to leave free, an ffmpeg with libvmaf, hours in which no film is started (`02:50-04:30`), or none at all |

Playback features additionally need `ffmpeg`/`ffprobe` on the server (the production image ships them with the Intel VAAPI driver).

### Tests

```bash
npm test                               # the app
python test/tspdt_sync_manual.test.py  # the sync
cd desktop/src-tauri && cargo test     # the desktop app
```

The app's tests drive the real download code against a small in-memory Radarr, Prowlarr and qBittorrent ([`test/mock-stack.mjs`](test/mock-stack.mjs)), including the titles and dead links that used to defeat it.

## Deployment

The production stack is Docker Compose behind a Cloudflare Tunnel with Cloudflare Access in front — no open inbound ports. [`deploy/README.md`](deploy/README.md) documents the full setup: bind-mounted SQLite + poster cache, iGPU passthrough for VAAPI, the shared tunnel network (the tunnel and auto-updater live in my [infra](https://github.com/chrisJuresh/infra) stack), and the Access configuration.

CI/CD: every push to `main` that touches the app builds `deploy/Dockerfile` and publishes `ghcr.io/chrisjuresh/films:latest` ([workflow](.github/workflows/deploy.yml)); Watchtower on the server pulls it within about two minutes. Rollback is re-running an older workflow.

## Desktop app

A thin Tauri v2 wrapper around the site that adds native playback and offline copies — see [`desktop/README.md`](desktop/README.md). Installers for Windows (`.exe`/`.msi`), macOS (`.dmg`) and Linux (`.AppImage`/`.deb`/`.rpm`) are built by CI on a three-OS matrix and published on [GitHub Releases](https://github.com/chrisJuresh/films/releases/latest); the app updates itself when it opens.


## Status & limitations

Personal project, in active development (December 2026). Built for one homelab, so some defaults reflect that hardware (Intel UHD 770 iGPU, specific media mounts) — all overridable via environment variables. Known limitations:

- The live instance is private (Cloudflare Access). A public, login-free build of
  the catalogue runs at **[demo.films.chrisj.uk](https://demo.films.chrisj.uk)** —
  same ranking, search, facets and per-visitor lists, without the home-server
  integrations (see [`deploy/README.md`](deploy/README.md#public-demo)).
- The browser player has no subtitles yet, and plays the first soundtrack. mpv, through the desktop app, has both.
- mpv position sync captures where you stopped (via mpv's watch-later file on quit); continuous in-playback polling over mpv's IPC socket is a noted follow-up.
- The download pipeline assumes an existing Radarr (and optionally Prowlarr/qBittorrent) install; this app orchestrates your own tools rather than replacing them.

## Acknowledgements

- ["They Shoot Pictures, Don't They?"](https://theyshootpictures.com) — the extraordinary list this is built around.
- [TMDB](https://www.themoviedb.org/) and [OMDb](https://www.omdbapi.com/) for metadata (this product uses the TMDB API but is not endorsed or certified by TMDB).
