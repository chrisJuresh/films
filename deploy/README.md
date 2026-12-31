# Deployment

`https://films.chrisj.uk` is served from the home server (`a3server`) by a small
Docker Compose stack, exposed through the shared **Cloudflare Tunnel** (the
`a3server` tunnel, which also serves `which.chrisj.uk` and `a3.chrisj.uk`) and
gated by **Cloudflare Access** (SSO) — no open inbound ports, home IP hidden,
TLS at Cloudflare's edge.

## Pieces

- **films** — the SvelteKit (`adapter-node`) server running `node build` on
  Node 22. Its SQLite DB and poster cache are **bind-mounted** from the host so
  they survive image updates:
  - `/srv/films/tspdt.db` (+ `-wal`/`-shm`) — the catalogue + watchlist/seen +
    metadata cache, built by `sync/tspdt_sync.py` (see below).
  - `/srv/films/.postercache/` — downloaded poster/backdrop art.

  The container attaches to the shared **`a3server`** docker network so the
  cloudflared tunnel can reach it at `http://films:3000`, and to the private
  **`a3-arr`** network for Radarr. Only `127.0.0.1:8100` is published on the
  host, for local health checks.
- **watchtower** — auto-pulls new images CI pushes to GHCR. Scoped to `films`
  only, so it never touches the rest of the homelab.

## Shared edge network

All publicly-served origins on this box share one cloudflared tunnel over one
docker network, both named **`a3server`**. The tunnel itself is defined in the
`which` project's compose; other stacks (this one) attach to the network as
`external`. Create it once (idempotent):

```bash
docker network create a3server
```

## CI/CD

`.github/workflows/deploy.yml` builds `deploy/Dockerfile` and pushes
`ghcr.io/chrisjuresh/films:latest` on every push to `main` that touches the app
(using the built-in `GITHUB_TOKEN` — no secrets to configure). Watchtower on the
server pulls it within ~2 min. Rollback = re-run an older workflow or
`docker compose pull` a pinned tag.

> **GHCR visibility:** because the `films` repo is public, the published `films`
> package inherits public visibility, so Watchtower pulls it anonymously — no
> action needed. If the repo is ever made private, either make the package
> public (GitHub → Packages → `films` → Package settings → visibility) or run
> `docker login ghcr.io` on the server and mount the config into Watchtower.

## Cloudflare (one-time, in the dashboard or via API)

Token-based tunnels keep their ingress rules in Cloudflare, not on the host:

1. **Networks → Tunnels → `a3server` → Public Hostnames → Add**:
   - Subdomain `films`, domain `chrisj.uk`
   - Service **HTTP** → `films:3000`
   (also create the `films` CNAME → `<tunnel-id>.cfargotunnel.com`, proxied).
2. **Access → Applications → Add** a self-hosted app for `films.chrisj.uk` with a
   policy allowing your identity (same as `a3.chrisj.uk`).

## Per-user watchlist / seen

Watchlist and "seen" state are **per Cloudflare-Access user**: `src/hooks.server.js`
reads the `Cf-Access-Authenticated-User-Email` header that Access injects and
keys the `user_status` table on it. This is only safe because the container's
port is **not** published to the LAN — the app is reachable solely through the
Access-gated tunnel, so the header can't be forged by an outside client. Do not
expose port 3000 publicly. (With no Access in front — dev or the loopback health
check — everyone shares a single `local` identity.)

## First-time / manual deploy (on the server)

```bash
# 1. Build the database (host, one-time — needs xlrd):
python3 -m venv ~/films/.venv
~/films/.venv/bin/pip install -r ~/films/sync/requirements.txt
sudo mkdir -p /srv/films && sudo chown 1001:1001 /srv/films   # 1001 = chris
cd /srv/films && ~/films/.venv/bin/python ~/films/sync/tspdt_sync.py

# 2. (optional) Metadata and Radarr settings:
cp ~/films/deploy/.env.example ~/films/deploy/.env   # then edit

# 3. Build + start (CI publishes the image later; this builds it locally now):
docker network create a3server 2>/dev/null || true
cd ~/films/deploy
docker compose build films
docker compose up -d
curl -sSf http://127.0.0.1:8100/ >/dev/null && echo "films is up"
```

## Radarr Download button

Set `RADARR_URL`, `RADARR_API_KEY`, `RADARR_ROOT_FOLDER`, and
`RADARR_QUALITY_PROFILE_ID` in `deploy/.env`, then recreate the films service
with `docker compose up -d films`. The URL must be reachable from inside the
films container; this compose file joins Radarr's existing `a3-arr` network, so
the `radarr` service resolves at `http://radarr:7878`. The root folder is the
movie-library path as Radarr sees it. You can find profile ids from Radarr's
`GET /api/v3/qualityprofile` endpoint.

The API key stays on the server. Clicking Download adds the film to Radarr if it
isn't there, picks the best release and starts it. If nothing is available the
film stays monitored and downloads when something turns up.

## Compressed copies

The server makes a compressed copy of every film that was added here, one at a
time, newest first, and of each new download when it arrives. Films that something
else added to the same Radarr are told apart by their quality profile, and are only
done when someone asks on the film's page. The originals are only read. Everyone chooses for themselves, with the switch in the sidebar, whether
they watch and save originals or compressed copies.

The copies are meant to be indistinguishable on a Dell S3220DGF and a hi-fi:
10-bit AV1 at no more than 2560x1440, HDR turned into ordinary video, and Opus
sound with every channel (height speakers mixed into the front). They have the main
soundtrack in the film's own language and in English, and English subtitles. Each film's quality is found by compressing clips from it and
comparing them with the original (VMAF). A film that wouldn't get at least a
fifth smaller keeps its original. How it works, and the numbers to change, are at
the top of [`compress.js`](../src/lib/server/compress.js).

It gives way to everything else on the server but uses every idle core (about 3 GB of memory), and takes a few hours a
film. Progress is on the Downloads page. Make the folder before the first start,
or Docker makes it as root and the app can't write to it:

```bash
sudo mkdir -p /mnt/bay6/compressed && sudo chown 1001:1001 /mnt/bay6/compressed
cd ~/films/deploy && docker compose up -d films
```

No film is started between 02:50 and 04:30 (`COMPRESS_REST`), for the server's
nightly jobs.

Set `FILMS_COMPRESSED` in `deploy/.env` to keep them somewhere else, and
`COMPRESS=0` to stop making them. Deleting a film in Radarr leaves its copy.

## Public demo

`https://demo.films.chrisj.uk` is the same image with `DEMO_MODE=1`. What that
changes is defined in one place, [`src/lib/server/demo.js`](../src/lib/server/demo.js):

- **No login.** There is no Access application in front of it, so each visitor
  gets an opaque random id in an `httpOnly` cookie and that becomes
  `locals.user`. Every per-user table is already keyed on that column, so one
  visitor's lists are invisible to every other visitor — no data-layer change.
- **The home-server routes are refused**, not hidden: `hooks.server.js` returns
  404 for them before any handler runs. "Watch" becomes legal availability
  (TMDB's JustWatch feed, cached in `film_watch`).
- **Add film is kept, but read-only.** The dialog and its TMDB search are worth
  showing, so `/api/manual-films` answers `GET` — metered per visitor, since the
  endpoint is public and spends our TMDB key — while `POST` is refused with 403.
  A watchlist entry is one visitor's row; a manual film is a row in the shared
  catalogue, so it is not one visitor's to add. The dialog's Add button is
  disabled and says why, and the hook refuses a hand-made POST regardless.
- **The container has nothing to reach anyway**: no `a3-arr` network, no iGPU
  device, no media mount, no Radarr credentials.

### Why Vercel is in front of it

Cloudflare's Universal SSL covers `chrisj.uk` and `*.chrisj.uk` but **not** a
third-level name, so a proxied `demo.films.chrisj.uk` would serve a certificate
that doesn't match. A cert for it needs Advanced Certificate Manager (paid). So:

```
demo.films.chrisj.uk   Vercel (free cert for the exact name, DNS-only record)
        │  rewrite
        ▼
films-demo.chrisj.uk   Cloudflare tunnel (proxied) -> http://films-demo:3000
```

`ORIGIN` is set to the Vercel hostname, so that is the origin SvelteKit's CSRF
check compares against and the canonical name in generated URLs.

That front is one `vercel.json` rewrite and nothing else, kept in
[`vercel-demo/`](vercel-demo/README.md). Vercel deploys it straight from this
repo (root directory `deploy/vercel-demo`, production branch `main`), so a push
that touches it is the whole deploy — and pushes that don't are skipped. Its DNS
record must stay **unproxied**; that README says why.

### Seeding / re-seeding its database

The demo runs on its **own copy** at `/srv/films-demo`, never the private one:

```bash
node ~/films/deploy/demo-db.mjs /srv/films/tspdt.db /srv/films-demo/tspdt.db
docker compose up -d films-demo
```

`demo-db.mjs` uses `VACUUM INTO` (no downtime for the live site) and then drops
`user_status`, `lb_seen`, `lb_unmatched`, `playback` and `film_download`, and
anonymises `manual_films.added_by` — so no personal viewing history and no
library state reach the public copy. Re-run it after each catalogue sync.

## Refreshing the catalogue (new TSPDT edition / data)

```bash
cd /srv/films && ~/films/.venv/bin/python ~/films/sync/tspdt_sync.py   # idempotent
# no restart needed; the running server reads the updated DB live.
```
