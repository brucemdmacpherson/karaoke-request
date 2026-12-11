# Karaoke Request System

Multi-tenant karaoke song request system. One server, one owner account,
plus host accounts the owner creates. Each host has their own venues,
queue, inbox, sung list, singer history, polls, and settings. The song
library is shared company-wide.

Singers open the song book in a browser, request songs, and watch the
queue. No app to install. Each venue has a short code (e.g. `K7X2`) and
a printable QR code.

## Technical review (December 2026)

A technical helper has joined the project to review the code, the
security record, and the deployment, and to plan the next cleanup.
The review and the prioritized plan are in [docs/](docs/README.md):
start with [docs/technical-review.md](docs/technical-review.md) and
[docs/cleanup-plan.md](docs/cleanup-plan.md). No application code was
changed in this review.

## Run in Docker

With Docker and Compose running, copy `.env.example` to `.env` on the
first install, configure the owner password, and run `./start-docker.sh`
from the project directory. Open <http://localhost:12345/>. Compose
saves server data in the host's `data/` folder. The same folder is reused
after shutdown, container removal, and image rebuilds. Back up `data/`
and `.env` together. [Docker setup and restore guide](docs/docker.md)

2026-12-04 | unattended | Codex | GPT-6 | Added the Docker quick start and clarified setup, song imports, and browser storage.

## Native installation requirements

- Ubuntu 20.04+ (or another Debian-based distro)
- Node.js 20+ (install.sh installs Node 20 automatically if needed)
- Port 12345 for the app, plus 80/443 if you use nginx + HTTPS

## Install

On the server:

```bash
unzip karaoke-request-v3.6.zip
cd karaoke-request-v3.6
sudo ./install.sh
```

That is the whole install. It installs Node if needed, copies the files
to `/opt/karaoke-system`, installs the `karaoke` systemd service, and
starts it. It never touches your data: `songs.json`, `accounts.json`,
and `hosts/` are left alone on every install and update.

If you give it an owner username and password, it saves them to
`/opt/karaoke-system/.env`. If you skip that, the first-run setup
wizard creates the owner account in the browser instead.

## First-run setup wizard

Open `http://<server-ip>:12345/` in a browser after install. Until
setup is finished, every page redirects to the wizard. It walks
through, in order:

1. **Owner account** (skipped if one already exists, then it asks
   you to log in)
2. **First venue** (name, color, venue code; existing venues from a
   v2 upgrade are shown and kept). A fresh install starts with one
   placeholder venue called "Default Venue"; this step renames it
   to the name you type, so you end up with one venue, not two.
3. **Songs** (paste `Artist - Title` lines and click **Add these songs**.
   The app keeps existing entries and skips duplicates. After setup, add
   more songs or import a CSV from the owner's **Songs** menu.)
4. **Singer access** (venue code, singer link, and QR code, with
   copy-link and print-poster buttons)
5. **Email notifications** (optional: server SMTP settings, plus your
   own notification email address; also in the dashboard under
   Settings > Server Email and Settings > Message Notifications)
6. **Done** (opens the admin dashboard)

You can skip any step. The wizard stops appearing once you finish or
choose **Skip setup, I'll do it in the dashboard**. Either action saves
`setup.json`. [Docker setup and branch changes](docs/docker.md#switch-branches-and-update-the-checkout)

## Public web access: nginx + firewall + HTTPS

For singers to reach the server on a normal web address instead of
`http://<ip>:12345`, run:

```bash
sudo ./install.sh setup-web
```

It asks for the domain singers will use (e.g. `karaoke.example.com`)
and an email for the certificate. It then:

- installs nginx and sets it up as a reverse proxy to the app
  (listening on 127.0.0.1:12345 only, so the app is not exposed
  directly)
- installs and enables UFW, allowing SSH (it asks which port you SSH
  in on, default 22), HTTP (80), and HTTPS (443) — SSH is allowed
  first, so you are not locked out
- gets a free Let's Encrypt certificate with certbot and enables
  HTTPS (auto-renewal is set up by certbot)

If the domain's DNS is not pointing at the server yet, certbot fails
and the installer says so: the site still works over HTTP, and you
can re-run `sudo ./install.sh setup-web` once DNS is ready.

`install.sh` also offers this step at the end of a normal install.
If you have no domain, skip it: singers use
`http://<server-ip>:12345/` directly, and the firewall (if enabled)
allows port 12345 instead.

## Singers

- Song book: `https://yourdomain.com/` or `http://<ip>:12345/`
- By venue code: `/?code=K7X2` (or tap "Enter Venue Code" in the
  footer and type the code)
- Queue page: `/queue` (same code handling)
- Each venue's code and QR code are in the admin dashboard: pick a
  venue, tap the 📱 button. Codes are 3-10 letters/numbers, unique
  across the server, and can be changed to something memorable.
  Every QR code has a 5px white border baked into the image, and a
  Save QR Image button downloads it as a PNG
  (`karaoke-<venue-code>-qr.png`).

## Hosts (owner and managers)

In the admin dashboard, the 👥 Hosts button creates host accounts
(username + password). Hosts log in at `/admin` and see only their
own venues, queue, history, and settings. The owner can reset a
host's password or delete a host from the same panel.

**Managers.** The owner can designate a host as a **Manager** (or
back to Host) in the Hosts panel, or pick the role when creating an
account. Managers can create other host accounts and reset host
passwords (regular hosts only, never the owner or another
manager). Managers cannot delete hosts, change roles, touch the
song library, or touch any server-wide setting. Managers always
create regular hosts, never other managers.

**What hosts can and can't do.** Hosts run their own shows: venues,
queue, singer history, polls, messages, and their own settings
(notification email, request-dialog fields). Tip buttons are set
per venue now, in the Venue screen, so a venue decides for itself
whether singers see one. Hosts do NOT see the song library: the 📁
Database menu and the 🎵 Songs button are owner-only, and the
server rejects hosts on those endpoints too, so hiding the buttons
is not the only protection. Adding a singer-suggested song to the
library is owner-only as well: the owner's Messages screen has a
My venues / All hosts switch, and in All hosts the owner can add
any host's suggestion from there. Server email (SMTP) is
owner-only, in the 👑 Owner portal.

**Owner portal (owner only).** The 👑 Owner button in the nav
opens the Owner portal, which holds the server email (SMTP)
settings and the footer options below. Only the owner sees it.

**Footer options (owner only).** In the Owner portal there is a
"Footer options (all hosts)" section, with four switches: Tip the
Host button, Suggest a Song link, Leave a Comment link, and My
Song History button. These are company-wide and act as a master
switch: turning one off hides it on every host's singer pages,
even if that host (or venue, for tips) has it turned on. Turning
one on here does not force it on for a host or venue that has it
off. Everything defaults to on, so upgrading changes nothing until
the owner touches it. The choices live in `server-settings.json`
on the server, backed up and restored by `install.sh` like the
other settings files.

## Theme night polls

Each venue has a monthly theme poll (singers vote on the next
theme night). In the dashboard, **Theme Poll > Manage Poll** edits
the current month's poll for the active venue, and **Theme Poll >
View Poll History** shows every past month's poll and its votes.

**Poll history is newest first.** The most recent month is at the
top, the oldest at the bottom.

**Deleting poll history.** Every month in the history list has its
own 🗑️ Delete button, and the bottom of the list has a **Clear
All History** button. Both ask for confirmation first: deleting
one month names the month and venue, and clearing all names how
many polls it will delete and says it covers all venues,
including the current month's live poll. Clearing all removes
every poll; the host recreates one by saving a poll in Poll
Manager. A host can only delete their own polls.

**Dialog buttons.** In every long dialog box (Songs, Database
import, Settings, Owner portal, Messages, Hosts, Singer History,
Poll Manager, Poll History, venue form, QR, Singer Mode, singer
detail) and the singer's My Song History dialog, the buttons are
pinned to the bottom of the box, so Close / Save / Load More stay
visible while the list above scrolls. The button bar sits flush
at the very bottom of the box, with no scrolling list visible
underneath it.

## Rotation

The dashboard groups the queue by rotation. Singers see only
their rotation's names on the public queue page, with an "End of
Rotation" marker when more rotations are waiting.

**Auto-advance.** When every singer in the current rotation has
sung and a later rotation is waiting, the rotation moves to the
next one on its own. Paused singers don't block it; they keep
their old rotation number.

**Start Next Rotation.** The ▶️ Start Next Rotation button moves
anyone still left in the current rotation into the next rotation
instead of removing them, so a mistaken tap is recoverable by
moving the boundary back.

**Add Rotation.** The purple "Next Rotation" divider bar can
disappear if every next-rotation song gets moved up with the
arrow. When it's gone and the current rotation has at least 2
singers, an **＋ Add Rotation** button appears under the queue:
it splits the last singer of the current rotation into a new
next rotation, which brings the bar back. The arrows and drag
adjust it from there.

**Singer Mode.** In the dashboard's Singer Mode, tapping a song
in the search results adds it to the rotation and closes the
dialog right away. Fill in the singer's name and initials first;
if they're missing, tapping a song says so instead of adding it.

## Dashboard hub: the browser-only karaoke player (v3.9)

The admin dashboard is the hub for the whole show, and the
player runs entirely in a Chrome tab on the machine. There is no
separate player app, no local server, and nothing to install
on the machine. The server serves the player pages at `/player/`
(operator page) and `/player/singer.html` (singer display).

**Chrome only.** The player reads the karaoke drive straight
from the browser with the File System Access API, which
Safari and Firefox do not support. On show night, open the
dashboard in Chrome on the machine and pick the karaoke drive
folder once. The folder is retained: Chrome stores the folder
handle, so it re-attaches night to night without picking it
again (at most a one-click permission prompt).

**How it works.** The player reads the LYRX `database.xml`
from the picked folder and plays the song files straight from
the drive in the tab: CDG (mp3+g zips and loose pairs) and
video, pitch -5 to +5. IndexedDB keeps the library across tab
closures in the same Chrome profile and at the same site URL.
Song files stay on the drive. The server mirrors catalog
metadata (artist/title/key/genre/trackId) for the singer songbook.

**Library backup.** The player pushes its library (metadata
only, never files) to the server automatically when it
changes and on demand ("Back up library now"), stored under
`players/<venueId>/`. The Player panel shows the last backup
time and track count, and "Restore library from server backup"
replaces the browser's library (confirmed dialog).

**XML write-back.** "Sync changes to LYRX XML" writes edited
and newly added tracks back into the local `database.xml`
through the retained folder handle: edits replace the artist,
title, and genre in place (other attributes byte-identical),
new tracks append before `</tracks>` with fresh ids. A
timestamped `database.xml.bak-<ts>` is kept, and the write is
verified before the original is replaced.

**What lives in the dashboard (Player panel).** Play, Pause,
Next, pitch (-5 to +5, current value shown), add songs from
the mirrored player catalog (search + singer name, only songs
the machine player can actually play), rotation controls (Start
Next Rotation, Add Rotation, pause/resume per singer in the
queue), filler music start/stop, the singer-display ticker
(text, on/off, next singers, count, format), and the queue
grouped by rotation with now playing highlighted. The panel
polls the player state every 10 seconds and mirrors it back.
Play sends the `resume` command; there is no separate `play`
type.

**Singer requests.** When the browser player is on for a
venue, singer requests go to the player's pending list (the
5-song cap and duplicate guard are unchanged) and the engine
adds them to its queue. When it is off, requests go to the
local dashboard inbox as before. The singer website is
unchanged.

**Machine constraint.** Sound still comes from the machine: the player
operator page must stay open in a tab on the machine for sound,
and the singer display opens as a second window from the
dashboard. Queue and request management in the dashboard
works from anywhere; playback is machine-local. The panel says
the same thing in a hint above the controls.

**Not linked or offline.** When the browser player is off for
a venue, the panel says so and the venue works as before
(local inbox and rotation). The "Open player" and "Open singer
display" buttons open the player pages served by this server.

**Commands the dashboard can send** (`POST
/api/admin/venues/:id/player-command`, admin only, queued for
the player to pick up on its next inbox poll): `next`, `pause`,
`resume`, `set-pitch` (semitones, clamped -5 to 5),
`queue-add` (trackId, singer), `rotation-next`,
`rotation-add`, `pause-singer` (queueId, paused boolean),
`filler` (on boolean), and `ticker` (enabled, text,
includeNext, count 1-10, format name/song/name-song).

**Superseded.** The v3.7 Node player (the separate
`karaoke-player` repo, linked with a 64-hex token) is
superseded by this browser player. The token link endpoints
(`POST /api/player/link`, `/api/player/:venueCode/sync|inbox|
ack`) are removed.
## Updating

```bash
unzip karaoke-request-v3.6.zip
cd karaoke-request-v3.6
sudo ./install.sh
```

The installer detects the existing install, backs up the current
code to `/opt/karaoke-system/backups/<timestamp>/`, installs the new
files, runs `npm install`, and restarts the service. Data is never
touched.

### Automatic updates (idle-gated)

The server can keep itself current without anyone watching for
the "Update available" notice, as long as it only ever updates
while nobody is using it. Two halves:

- **The server publishes `update-status.json`** in its data
  directory (next to `update-check.json`), rewritten every 30
  seconds: the running version, the latest version its own
  update check found, whether an update is available, how many
  dashboard sessions were active in the last 15 minutes (a count
  only, never who), and when a player last synced.
- **`scripts/auto-update.sh` runs on the host machine** (it
  ships in this repo; it never runs inside the app). Once an
  hour it reads the status file and applies the update only
  when the platform is idle: the file is fresh (a missing or
  stale file means the server is down, and the script never
  updates then), no dashboard session was active in the last
  15 minutes, and no player synced in the last 15 minutes. It
  then runs the host's normal update path (Docker: `git pull`
  + `docker compose up -d --build`; native: `git pull` +
  `./install.sh`) and verifies the new version answers at
  `/api/config`. Every decision, taken or skipped, is one line
  in the log (`~/karaoke-auto-update.log` by default). A failed
  update logs and stops: there is no retry loop and no
  automatic rollback.

Enable it on a Docker host with cron (hourly):

```bash
crontab -e
# add (adjust the checkout path):
17 * * * * cd /path/to/karaoke-request && DATA_DIR=/path/to/karaoke-request/data ./scripts/auto-update.sh
```

Enable it on a native install with a systemd timer (hourly):

```ini
# /etc/systemd/system/karaoke-auto-update.service
[Unit]
Description=Idle-gated auto-update for the karaoke server
After=network-online.target

[Service]
Type=oneshot
Environment=DATA_DIR=/opt/karaoke-system
ExecStart=/path/to/karaoke-request/scripts/auto-update.sh

# /etc/systemd/system/karaoke-auto-update.timer
[Unit]
Description=Run the karaoke auto-update check hourly

[Timer]
OnCalendar=hourly
Persistent=true

[Install]
WantedBy=timers.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now karaoke-auto-update.timer
```

Try it by hand first: `scripts/auto-update.sh --dry-run` logs
the decision it would make right now and changes nothing. The
idle window, data directory, and log location are environment
variables (`IDLE_WINDOW_MINUTES`, `DATA_DIR`, `LOG_FILE`); see
the header of the script for the full list.

## Rollback

```bash
sudo ./install.sh rollback
```

Restores the last backup's code and restarts the service. Data is
left alone on purpose.

## Releasing (maintainers)

The version is single-sourced in `package.json`; no other live file
carries a version stamp (server.js and install.sh both read it from
there). Releases are cut by automation, not by a version-bump PR:

- **Feature PRs carry no version.** A PR that changes behavior adds
  its entry under the `## Unreleased` heading at the top of
  `CHANGES.md` and touches no version stamp.
- **Merging does not change the version.** `main` can sit ahead of
  the last release, and the Docker workflow no longer builds on
  plain pushes, so a merge push never emits an artifact stamped
  with the previous version's number.
- **Releasing is one manual run.** In the Actions tab, run the
  **Release** workflow. It refuses to run when the Unreleased
  section is missing or empty, bumps the patch version
  (`npm version patch`, syncing `package.json` and
  `package-lock.json`), promotes the Unreleased entries in
  `CHANGES.md` to the new versioned section
  (`scripts/promote-changelog.mjs`), commits the result straight to
  `main`, and dispatches the Docker build.
- **The artifact appears under the new version.** The Docker build
  runs once, from the bumped commit, and retains
  `karaoke-request-<version>` as a downloadable Actions artifact
  for 90 days, as before. The dashboard update check reads the
  version from `package.json` on `main`, so it notices the new
  release on its next check, and installing it works exactly as in
  Updating above.

## Reset the owner password

```bash
sudo ./install.sh reset-owner-password
```

You can also change it from the dashboard (Account section).

## Where things live

- App: `/opt/karaoke-system/` (`server.js`, `public/`, `package.json`)
- Data: `songs.json` (shared library), `accounts.json` (logins),
  `hosts/<account-id>/` (venues, queue, history, settings, feedback),
  `setup.json` (first-run wizard state)
- Player sync state: `players/<venue-id>/player-state.json`
  (synced queue/now playing/pitch/rotation, pending requests and
  commands, the player's base URL) and
  `players/<venue-id>/player-catalog.json` (mirrored catalog
  metadata only, never song files)
- Backups: `/opt/karaoke-system/backups/<timestamp>/` holds the
  installer rollback copies of the *code*. Automatic *data* backups
  live in `/opt/karaoke-system/backups/` as
  `<file>.<timestamp>.json` (see "Backups" below).
- Service: `/etc/systemd/system/karaoke.service`
- Web: `/etc/nginx/sites-available/karaoke` (when setup-web ran)

Back up `songs.json`, `accounts.json`, and `hosts/` yourself; the
installer never deletes them, but a disk failure would. The server
also makes automatic data backups (see "Backups" below).

## Backups (v3.8)

Every data write first copies the current file into `backups/`:
`songs.json`, `accounts.json`, `setup.json`, `server-email.json`,
`server-settings.json`, each host's `state.json` / `history.json` /
`suggestions.json` / `comments.json`, and the player sync files.
At most one backup per file per hour; the newest 10 per file are
kept, older ones are deleted automatically. Bulk library imports
and host deletion force a backup first.

To restore a file:

```bash
sudo systemctl stop karaoke
cp /opt/karaoke-system/backups/accounts.2026-12-03T00-00-00.json /opt/karaoke-system/accounts.json
sudo systemctl start karaoke
```

A corrupt data file is preserved next to the live file with a
`.corrupt-<timestamp>` suffix instead of being overwritten; the
server refuses to start until you restore a good copy (see
Troubleshooting).

A whole-folder snapshot is separate from those per-write copies.
`scripts/backup-data.sh` copies `accounts.json`, `songs.json`,
`setup.json`, `server-email.json`, `server-settings.json`, `hosts/`,
`players/`, and `public/uploads/` into a timestamped folder and keeps
the newest 14. It does not install itself. Take a snapshot while the
service is running; stop the service only to restore:

```bash
scripts/backup-data.sh /opt/karaoke-system /var/backups/karaoke-data
sudo systemctl stop karaoke
scripts/restore-data.sh /opt/karaoke-system /var/backups/karaoke-data/<stamp>
sudo systemctl start karaoke
```

`GET /healthz` returns 200 when those data files still parse, and 503
when one of them does not. A missing file is fine. The body is
`{"ok":true}` or `{"ok":false}` and never includes the file path.

## Useful commands

```bash
systemctl status karaoke          # is it running?
journalctl -u karaoke -f          # watch the live log
systemctl restart karaoke         # restart after a config change
sudo ./install.sh rollback        # undo the last update
```

## Troubleshooting

- **Page won't load:** `systemctl status karaoke`. If it failed,
  `journalctl -u karaoke -n 50` shows why. Common cause: port 12345
  already in use by an old copy (stop it first).
- **Setup wizard keeps appearing:** it only finishes when you reach
  the Done step (or use the Skip link). It is per-install, not
  per-browser.
- **HTTPS didn't work:** DNS for the domain must point at the server
  before certbot can issue a certificate. Check with
  `dig +short yourdomain.com` and re-run
  `sudo ./install.sh setup-web`.
- **Locked out of the firewall:** UFW allows SSH before it is
  enabled, but if you are locked out anyway, you need console
  access to the server to run `ufw disable`.
- **Server refuses to start with a DATA PROBLEM message:** a data
  file is corrupt or inconsistent (for example setup is complete
  but the owner account is gone). The message names the file; the
  corrupt file is preserved next to the live one with a
  `.corrupt-<timestamp>` suffix. Restore a good copy from
  `backups/` (see "Backups" above) and start the server again.
  Never delete `accounts.json` by hand: with host data still
  present, the server treats that as damage, not a fresh install.
- **Forgot the owner password:** `sudo ./install.sh reset-owner-password`.
- **Songs missing after an upgrade:** they live in `songs.json`,
  which updates never touch. If the file is gone, restore it from
  a backup or re-import the CSV from the dashboard.

## Security notes

- Passwords are hashed with scrypt (Node built-in). Admin tokens are
  random 32-byte values kept in server memory; they are lost on
  restart, so everyone logs in again after a restart. Logging out
  invalidates the token immediately, and changing your password
  invalidates your other sessions.
- Login is rate-limited (20 attempts per 15 minutes per IP, plus 10
  failed attempts per 15 minutes per account) and public writes are
  limited too (60 per minute per IP). New or changed passwords need
  at least 8 characters; existing passwords stay valid.
- The app itself serves plain HTTP on port 12345. Use nginx +
  certbot (above) for HTTPS in production.
- Email: the server SMTP setup lives in `server-email.json`
  (owner-only, file permissions 0600) and each host's notification
  address is just an email address in their own settings. The SMTP
  password is never sent back to the browser. Keep the server's
  filesystem private.
- Venue logos are validated as real images and served with a sandbox
  policy, so a smuggled file can't run as a page.
- Full security audit (including the PHP/SQL attack classes, rate
  limiting, and every fix): see AUDIT.md in this package. A second
  look at that audit, with items it does not cover yet, is in
  [docs/audit-review.md](docs/audit-review.md).
- Instance-specific values (this install's public hostname, the
  Spotify redirect URI, payment/tip handles, tokens) live in local
  config only: the server `.env` and per-venue settings. They are
  never hardcoded in committed files; committed files carry
  placeholders (for example `.env.example`) only.
- The app serves its own pages with a Content-Security-Policy
  (`default-src 'self'`; inline scripts and styles are still allowed
  because the pages use them). Tailwind and the QR library are
  vendored in `public/vendor/`, so no page loads anything from an
  outside host.
