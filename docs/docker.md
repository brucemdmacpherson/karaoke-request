# Running in Docker

## Start with Docker Compose

Install and start Docker Engine with the Compose plugin, or use Docker
Desktop in Linux container mode. Run `docker compose version` to check
that Compose is available and `docker info` to check that Docker is running.
Run the commands below from the directory containing `docker-compose.yaml`
on the Docker host. With Docker Desktop, keep the project in a folder
Docker can share.

On Linux or macOS, for a fresh install:

```sh
cp .env.example .env
```

Set a strong `OWNER_PASSWORD` in `.env` before the first start, or remove
both `OWNER_*` settings to create the owner in the setup wizard. Keep an
existing `.env` when updating. Then run:

```sh
./start-docker.sh
```

The script creates `data/`, runs Compose as your user ID and group ID,
and builds and starts the server. Open <http://localhost:12345/> and finish
the setup wizard. Use `./start-docker.sh logs` to follow startup logs.

To run Compose directly, create the host data directory before starting.
On Linux or macOS use:

```sh
mkdir -p data
export HOST_UID="$(id -u)" HOST_GID="$(id -g)"
docker compose up -d --build
```

In Windows PowerShell, use the following on a fresh install. Edit the
owner settings before running the last command. Keep the existing
`.env` on subsequent runs.

```powershell
Copy-Item .env.example .env
New-Item -ItemType Directory -Force data
docker compose up -d --build
```

Direct Compose defaults to UID/GID `1000:1000`. The container user needs
write access to `data/` and its existing contents. Check the logs and host
folder permissions if startup fails.

| Action | Compose command |
|---|---|
| Check status | `docker compose ps` |
| Follow logs | `docker compose logs -f karaoke` |
| Stop | `docker compose stop` |
| Stop and remove the container | `docker compose down` |
| Build and start, including after updating the checkout | `docker compose up -d --build` |

Use the same project directory and `data/` for updates. If port 12345 is
busy, set `HOST_PORT` in `.env` and open that port in the browser. The
default Docker port is reachable only on the Docker host. Set
`HOST_BIND=0.0.0.0` in `.env` to let singers on the LAN connect using the
host's IP and published port. The player uses Chrome's local file access,
which requires localhost or HTTPS. For public access, use a TLS reverse
proxy. [Example proxy configuration](../karaoke.nginx)

## Where data is saved

Compose maps the host's **`./data` to `/app`** inside the container. All
server files below are written directly to that host folder. They survive a
stop, reboot, `docker compose down`, and image rebuild or container
replacement. Use one server per data directory.

| On the Docker host | Contents |
|---|---|
| `data/accounts.json`, `data/setup.json` | Accounts and first-run setup |
| `data/songs.json` | Shared song list |
| `data/server-email.json`, `data/server-settings.json` | Server settings saved in the dashboard |
| `data/hosts/<account-id>/` | Venues, queues, history, polls, host settings and feedback |
| `data/players/<venue-id>/` | Synced player state, songbook, catalog and library metadata backups |
| `data/public/uploads/` | Uploaded venue logos |
| `data/backups/` | Automatic rotating copies of server JSON files |
| `.env` | Deployment settings and credentials, stored beside `data/` on the host |

The app keeps its data beside `server.js` and saves JSON using temporary
files and renames, so the mapping covers the directory. At startup the
entrypoint refreshes the shipped code and static files under `/app` and
preserves `public/uploads/`. Older data directories may also contain a
`node_modules` symlink from the previous entrypoint.

The Chrome player keeps its library metadata, folder permissions and
browser-only assets in the browser's profile. Keep using the same profile
and site URL, including the same port. The original karaoke and filler
media and LYRX `database.xml` live on the player's drive. Back that drive
up separately. In the Player panel, **Back up library now** copies player
library metadata to the server. A server restart can require signing in
again.

## Switch branches and update the checkout

`data/` and `.env` are ignored by Git and stay on disk when you switch
branches, pull, or merge in the same checkout. Docker reads the same
host directory every time Compose mounts `./data` at `/app`. No stash is
needed for the data. A regular `git stash` saves tracked changes and
doesn't include ignored files. Avoid `git clean -fdx` in this checkout
because it can delete both the data and `.env`.

The December 4 review used a separate Git worktree and rehearsed the
Docker upgrade and rollback against a separate data directory. Switching
the original checkout from `fixes-phase1` to `main` and merging the
review brought in the tracked code. The running container continued to
use the original checkout's `data/` throughout. A Git branch switch or
merge takes effect in Docker when you rebuild and recreate the container
with `./start-docker.sh`.

A new clone or separate Git worktree has its own `./data` and `.env`
paths. Keep running Compose from the original checkout to reuse its
files, or back up and restore them as described below. Confirm the host
path mounted at `/app` if you see a different library or venue list.

### If the setup wizard opens after an update

The wizard opens when `data/setup.json` is missing or setup is incomplete.
If the wizard recognizes your owner account and shows your venues and
songs, sign in as the existing owner and choose **Skip setup, I'll do it
in the dashboard**. That writes the completion record using the same
data directory.

If your existing venues or songs are missing, check which host folder
is mounted before continuing through the wizard:

```sh
docker inspect karaoke-request --format '{{range .Mounts}}{{println .Source "->" .Destination}}{{end}}'
```

Find the entry ending in `/app`. If the container is using a new folder,
restart from the original project directory or restore the original
data using the steps below.

### What the Add songs step saves

The count under **Add songs** is the number already saved in the shared
library, `data/songs.json`. The two gray examples in the text box are
formatting hints. Creating a venue saves the venue separately. To save
pasted songs, enter one `Artist - Title` line per song and click **Add
these songs**. The wizard reports how many it added and how many
duplicates it skipped. **Skip for now** leaves the library as it was,
including any songs saved on earlier visits. Restarting loads that same
library from disk.

After finishing setup, use **Songs** in the owner dashboard to add more
songs or import a CSV. For individual entries, use **+ Add Song**.

## Spotify filler and Creator

Set `SPOTIFY_REDIRECT_URI` in your local `.env` to the full redirect URI registered in your Spotify app. The scheme, hostname, path and trailing slash must match. Apply the environment change with `docker compose up -d`, then reload the player and check its Spotify settings. Configure tipping with the venue's Tip the Host settings in the dashboard.

The stock image runs the dashboard and player. Creator jobs require tools installed inside the container. Extraction uses yt-dlp and ffmpeg. Remove Vocals uses Demucs and its model. Video auto-sync uses ffmpeg and Tesseract. Installing the tools on the Docker host leaves them outside the container. Use a custom image that provides the tools and makes them available to the container user. See the `KARAOKE_CREATOR_*` settings for executable overrides. [Environment template](../.env.example) · [Dockerfile](../Dockerfile)

Creator working files live under `data/players/<venueId>/creator-jobs/` on the Docker host. The dashboard saves the finished MP3 and LRC to a folder selected in Chrome on the dashboard machine. Choose the root folder the player already uses so the recorded relative path points to the files. Include the karaoke drive in your backup plan.

## Back up and restore

To protect against disk loss or accidental deletion, back up **both
`data/` and `.env`** to another disk or a secure backup destination.
The rotating copies in `data/backups/` are on the same disk as the live
files. Treat the backup as private because it contains account records
and can contain SMTP credentials.

Stop the server before copying, so the backup captures a consistent set
of files. For example, on Linux or macOS, replace `/path/to/backup-drive`
with a directory on your backup disk:

```sh
./start-docker.sh stop
backup_file="/path/to/backup-drive/karaoke-$(date +%F-%H%M%S).tar.gz"
(umask 077; tar -czf "$backup_file" data .env) && tar -tzf "$backup_file" >/dev/null
docker compose start
```

Check that the archive command succeeded before relying on the backup.
On Windows, use `docker compose stop` and copy the same two items to
your secure backup destination. To restore, stop the server, move the
current `data/` and `.env` aside, then restore the archived copies to the
project directory.
Ensure the container user can write the restored data, then start it and
check the dashboard. A fresh checkout starts with an empty data directory
unless you bring the backup with you.

## Run the image without Compose

If using `docker run`, supply the same writable bind mount. The image
refuses to start without a writable mount at `/app`. This example is for
a Linux or macOS shell and assumes you already prepared `.env`:

```sh
mkdir -p data
docker build -t karaoke-request:local .
docker run -d --name karaoke-request --init --restart unless-stopped \
  --user "$(id -u):$(id -g)" --env-file .env \
  -e BIND_HOST=0.0.0.0 -e KARAOKE_PORT=12345 \
  -p 127.0.0.1:12345:12345 \
  --mount "type=bind,source=$(pwd -P)/data,target=/app" \
  karaoke-request:local
```

For later runs, reuse that same host directory in the mount. To use an
existing copy in another host directory, supply its absolute path as
the mount source.

## Change log

| Date | Person | Harness | Model | Change |
|---|---|---|---|---|
| 2026-12-03 | Ken | Claude Code | Claude Sonnet 5.5 | First version: Dockerfile, compose file, start script, and this document. |
| 2026-12-04 | unattended | Codex | GPT-6 | Recorded Docker upgrade and rollback checks and switched image builds to `npm ci` with a committed lockfile. |
| 2026-12-04 | unattended | Codex | GPT-6 | Documented the required host mount, standalone startup, backups and browser storage. |
| 2026-12-04 | unattended | Codex | GPT-6 | Explained how branch changes and the review worktree affect live Docker data, and how the setup wizard appends songs. |
| 2026-12-06 | unattended | Codex | GPT-6 | Documented Spotify setup and the Docker and drive requirements for Creator. |
