# Karaoke Request System v3.8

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

## Requirements

- Ubuntu 20.04+ (or another Debian-based distro)
- Node.js 18+ (install.sh installs Node 20 LTS automatically if needed)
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
3. **Songs** (paste `Artist - Title` lines, or skip and import a CSV
   later from the dashboard)
4. **Singer access** (venue code, singer link, and QR code, with
   copy-link and print-poster buttons)
5. **Email notifications** (optional: server SMTP settings, plus your
   own notification email address; also in the dashboard under
   Settings > Server Email and Settings > Message Notifications)
6. **Done** (opens the admin dashboard)

You can skip any step. Setup only runs once; the dashboard has
everything afterwards.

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

## Dashboard hub: the linked karaoke player (v3.7)

The admin dashboard is the hub for the whole show. The karaoke
player runs on Bruce's Mac as the audio engine and file source;
the dashboard drives it from anywhere, and the player windows
are Mac-local.

**How it links.** In the dashboard, Venue > Modify Current
Venue > Player link generates a 64-hex link token (only its
SHA-256 hash is stored). The player links itself with the
owner's login (`POST /api/player/link`) or by pasting the token
into its config. The player then pushes its state (queue, now
playing, pitch, rotation, catalog) to the server every second
when anything changes, and polls the server inbox for singer
requests and host commands. The server never holds song files:
it only mirrors catalog metadata (artist/title/key/genre/
trackId) for the singer songbook.

**What lives in the dashboard (Player panel).** Play, Pause,
Next, pitch (-5 to +5, current value shown), add songs from the
mirrored player catalog (search + singer name, only songs the
Mac player can actually play), rotation controls (Start Next
Rotation, Add Rotation, pause/resume per singer in the queue),
filler music start/stop, the singer-display ticker (text,
on/off, next singers, count, format), and the queue grouped by
rotation with now playing highlighted. The panel polls the
synced player state every 10 seconds and mirrors it back. Play
sends the `resume` command; there is no separate `play` type.

**What opens the player's own page in a new window.** Library
work (LYRX XML import, library search, metadata editing),
player settings (karaoke folder, LYRX path, filler source and
Spotify, new-singer placement, singer-display background and
branding), and per-track key detection, stems, and lyrics all
need the Mac's local files, so they open from the dashboard's
"Open player" button (`<player address>/`) instead of living in
the dashboard. The singer display opens the same way
(`<player address>/singer.html`). The split rule is simple:
anything that can work remotely through the sync command
channel lives directly in the dashboard; anything that needs
local file access opens the player's page in a new window, so
it is still one click from the dashboard.

**Mac constraint.** Sound still comes from the Mac: the player
operator page must stay open in a background tab on the Mac
for sound, and the player windows above open on the Mac, so
the dashboard must be open in the Mac's browser on show night
for those buttons to work. Queue and request management in the
dashboard works from anywhere; the player windows are
Mac-local. The panel says the same thing in a hint above the
controls.

**Unlinked or offline.** When no player is linked to the venue,
the panel says so and the venue works as before (local inbox
and rotation). When a linked player has not synced in the last
~60 seconds, the panel says it is offline, shows a hint to
open the player on the Mac, and the controls are disabled, not
dead. The "Open player" and "Open singer display" buttons are
also disabled until the player reports its own address
(`playerBaseUrl`) in a sync.

**Commands the dashboard can send** (`POST
/api/admin/venues/:id/player-command`, admin only, queued for
the player to pick up on its next inbox poll): `next`, `pause`,
`resume`, `set-pitch` (semitones, clamped -5 to 5),
`queue-add` (trackId, singer), `rotation-next`,
`rotation-add`, `pause-singer` (queueId, paused boolean),
`filler` (on boolean), and `ticker` (enabled, text,
includeNext, count 1-10, format name/song/name-song). The
`ticker` type is server-side only for now: the dashboard sends
it, and the player-side handler for it lands in integration.
All payload fields are validated and capped on the server; a
bad payload is a 400 and nothing is queued.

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

## Rollback

```bash
sudo ./install.sh rollback
```

Restores the last backup's code and restarts the service. Data is
left alone on purpose.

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
- The app serves its own pages with a Content-Security-Policy
  (`default-src 'self'`; inline scripts and styles are still allowed
  because the pages use them). Tailwind and the QR library are
  vendored in `public/vendor/`, so no page loads anything from an
  outside host.
