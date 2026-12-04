# Running in Docker

2026-12-03. First version of a Docker setup, so the karaoke server can run without installing anything on the host except Docker. It is a template for Buddy to adopt, adjust or throw away.

## Why

Buddy does not want the app running natively on his machine, and neither does Ken. `install.sh` is the bare-metal path (Node, nginx, systemd, ufw, certbot). That is right for a public server. For local use it installs far more than needed. Docker keeps the app, its dependencies and its data in one place that can be started, stopped and deleted cleanly.

## Quick start

```
cp .env.example .env      # then set OWNER_PASSWORD (start-docker.sh does the copy if .env is missing)
./start-docker.sh         # build and start in the background
```

Open http://localhost:12345/. Other commands: `./start-docker.sh logs`, `stop`, `down` (removes the container, keeps `./data`).

## The files

| File | Purpose |
|---|---|
| `Dockerfile` | node:22-alpine image holding the code and production dependencies in `/opt/dist`. |
| `docker-entrypoint.sh` | On every start, copies the code from `/opt/dist` into `/app`, then runs `node server.js`. |
| `docker-compose.yaml` | One service. Loads `.env`, forces `BIND_HOST=0.0.0.0`, maps the port, mounts `./data` at `/app`. |
| `start-docker.sh` | Wrapper: creates `.env` if missing, sets the host uid/gid, builds and starts. |
| `.dockerignore` | Keeps `.env`, data, docs and the bare-metal files out of the image. |

`data/` was added to `.gitignore`. `.env` was already ignored.

## Decisions, and what each one means

**1. The whole `/app` is a bind mount (`./data:/app`), and the entrypoint copies the code in.**
The app does not have a data directory. It writes `accounts.json`, `setup.json`, `songs.json`, `hosts/`, `players/`, `backups/` and `public/uploads/` next to `server.js` (paths are built from `__dirname`). Saves write a temp file and rename it over the original (`server.js:171-174`), which fails on a single-file bind mount, and a symlink would be replaced by the rename. So the data cannot be mounted file by file. Mounting the whole directory works with no code change.
- Impact: rebuilding the image updates the code (the entrypoint refreshes `server.js` and `public/` on start) and never touches accounts, hosts, uploads or backups. `public/uploads/` (venue logos) is preserved when `public/` is refreshed.
- Impact: `./data` also contains a copy of the code and a `node_modules` symlink. Do not edit those copies; they are overwritten on start. Only the data is yours.
- Cleaner alternative: if the app gets a `DATA_DIR` setting, mount just that directory and drop the entrypoint copy step. That is an application change, so it needs Buddy's agreement (docs README, rule 7).

**2. A bind mount (`./data`), not a named Docker volume.**
Buddy can see, back up and delete the data with ordinary file tools. The app's own `backups/` folder is visible too. The cost is host file ownership, handled in decision 3.

**3. The container runs as the host user (`HOST_UID`/`HOST_GID`).**
`start-docker.sh` exports them. Files in `./data` are then owned by the person running it, not by root. If you run `docker compose` directly instead of the script, they default to 1000:1000.

**4. `.env` is passed with `env_file`, and `BIND_HOST` is overridden to `0.0.0.0` in the compose file.**
Inside a container the app must listen on all interfaces or the port mapping cannot reach it. The server's default is `127.0.0.1`, which is correct on bare metal but would make the container unreachable. Who can reach the app from outside is decided by the port mapping instead.
- Impact: the secrets in `.env` are not baked into the image (`.dockerignore` excludes it). They exist only as environment variables at run time.

**5. The port is published on `127.0.0.1` only.**
`"${HOST_BIND:-127.0.0.1}:${HOST_PORT:-12345}:12345"`. Same safe-by-default stance as `BIND_HOST` in the app: a bare start is not on the network. Set `HOST_BIND=0.0.0.0` for LAN access (for example phones on the same wifi for the queue page). Set `HOST_PORT` if 12345 is taken.

**6. One Dockerfile, one compose file, no base/override split.**
Ken asked whether compose should inherit a base Dockerfile. Compose does not inherit Dockerfiles. The usual split is `docker-compose.yaml` plus an optional `docker-compose.override.yaml` for dev tweaks. That is not needed with one service and one environment, so it is left out. Add an override file later if dev and production settings diverge.

**7. `install.sh`, nginx and systemd files are not used.**
They are the bare-metal path and are excluded from the image. For a public deployment, put a reverse proxy with TLS in front of the published port (the existing `karaoke.nginx` shows the proxy settings the app expects: `X-Forwarded-*` headers, 60m upload limit, long timeouts).

**8. A healthcheck is included.**
It requests `/` every 30 seconds, so `docker ps` shows healthy or unhealthy.

## Verified (2026-12-03)

Built and run on Ken's machine (Docker Compose v5.8.1). The log showed `Owner account "admin" created`, `Karaoke server v3.9.7 running on 0.0.0.0:12345`, and `curl localhost:12345/` returned 302 to the setup wizard. The December 4 review rehearsed an upgrade and rollback with an isolated bind mount. The owner account, venue, queue item, and uploaded file survived. The automated suite also delivered test messages to a local SMTP server from Docker. Production SMTP and reverse-proxy behavior still need a deployment check.

## Known limits and next steps

- **Single instance.** The app holds state in memory and in JSON files. Do not run two containers on the same `./data`.
- **Data in the repo folder.** `./data` sits beside the code. Move it by changing the mount path in `docker-compose.yaml` (for example `/srv/karaoke:/app`).
- **Runs the image's Node 22.** `install.sh` installs its own Node version. If a Node-version difference shows up, change the `FROM` line.
- **Backups.** The app's rotating `backups/` live in the same folder as the live data, so they do not protect against losing the folder. Copy `./data` elsewhere.

## Change log

| Date | Person | Harness | Model | Change |
|---|---|---|---|---|
| 2026-12-03 | Ken | Claude Code | Claude Sonnet 5.5 | First version: Dockerfile, compose file, start script, and this document. |
| 2026-12-04 | unattended | Codex | GPT-6 | Recorded Docker upgrade and rollback checks and switched image builds to `npm ci` with a committed lockfile. |
