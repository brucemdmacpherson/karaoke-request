# Tests - Karaoke Request System

## Automated test suite (`npm test`)

Added 2026-12-03 (cleanup plan item 1.1). The older sections below
record one-off manual and harness runs for v3.7 to v3.9. Their
harness scripts were never committed, so they cannot be re-run.
The suite in `tests/` replaces them going forward.

How to run, from a clean checkout:

```
npm ci        # or npm install
npm test
```

Needs Node 20 or newer (nodemailer 10 requires it; developed on Node 24). No network, no SMTP
server and no real data are needed.

How it works:

- `tests/helpers/server.js` copies `server.js`, `package.json` and
  `public/` into a new temp folder, links `node_modules`, and starts
  that copy on a free port. The port comes from the `KARAOKE_PORT`
  environment variable, which the server reads only for this
  purpose (normal installs keep 12345). The owner account comes
  from `OWNER_USERNAME` / `OWNER_PASSWORD`, and the helper finishes
  the setup wizard through the API. The temp folder is deleted when
  the test ends. Real data files are never touched, and a live
  server on port 12345 can keep running.
- Each test file starts its own server, so files do not share state.

| File | What it checks |
|---|---|
| `tests/xmlwrite.test.js` | LYRX `database.xml` write-back (v3.9.7 fix). |
| `tests/server-smoke.test.js` | Server starts; `/`, `/admin` and `/player/` serve HTML; `/api/config` answers; wrong password gets 401, right password gets a token; admin routes need a token; a request with missing or wrong-typed fields gets 400; a good request lands in the owner's inbox; malformed JSON gets 400. |
| `tests/email.test.js` | nodemailer is 10.x or newer; through the real nodemailer transport and a local SMTP sink (`tests/helpers/smtp-sink.js`, no real mail server): the owner's Server Email test, a host's test-email button, the song-suggestion and comment notices (with SMTP login), and a clean 400 with the server still up when SMTP is unreachable. |
| `tests/routing.test.js` | Public venue routing (H1): no venueId and no code falls back to the owner venue; a valid venueId or code reaches that venue's host; a bogus or deleted venueId or code (in body or query, and a bogus venueId even with a valid code) gets 404 and changes neither the owner's nor the host's inbox; suggestions and comments with a bad venue reach no inbox; every public read (`config`, `settings`, `polls`, `rotation`, `songs`, `my-history`, `polls/vote`) gets 404 for a bogus venueId. 8 of these tests fail on the code before the fix. |
| `tests/errors.test.js` | Generic errors (M6): malformed JSON, a JSON string body and an unsupported charset get `400 Bad request.`; a body over 2 MB gets 413; POSTs with no body or a `text/plain` body reach the route's own checks instead of a TypeError; an unexpected error (repeated `?q=` on song search) gets a generic 500 and is logged on the server; the logo type and size messages still reach the user. 7 of these tests fail on the code before the fix. |
| `tests/session.test.js` | Admin session timeout (M3): the default `ADMIN_IDLE_TIMEOUT_MS` is a named constant between 8 and 12 hours; with a 1.5 s test timeout (`KARAOKE_ADMIN_IDLE_MS`), an idle token gets 401 and a fresh login works; dashboard polling and browser-player sync (same token) keep a session alive for 3x the timeout; a password change ends the other sessions and keeps the current one; an owner reset of a host password ends that host's sessions; logout ends the session. The first two fail on the code before the fix; the rest guard behavior that was already there. |

Browser check for 3.1 (2026-12-03, run once by hand, not part of
`npm test`; needs Python Playwright and Chromium). A throwaway server
ran with an 8 s idle timeout. In headless Chromium: owner logs in on
`/admin`, picks the venue, and the dashboard shows; the dashboard left
open stays logged in for 24 s; `/player/?venue=<id>` gets the token
from the dashboard by the BroadcastChannel handoff and links; with the
dashboard tab closed, the player alone stays linked for 24 s (its 5 s
sync refreshes the token) and does not show its login form; with all
tabs closed the token gets 401 after the timeout; a fresh dashboard
login then works; no page script errors. 9 of 9 checks passed. With a
4 s timeout the player alone was logged out, because its 5 s sync is
longer than that timeout; at the real 12 hours this cannot happen.

Change log for this file:

| Date | Person | Harness | Model | Change |
|---|---|---|---|---|
| 2026-12-03 | Ken | Claude Code | Claude Opus 5.5 | Added the automated test suite section (cleanup plan 1.1). Title made version-neutral; the v3.7 record below is unchanged. |
| 2026-12-03 | Ken | Claude Code | Claude Opus 5.5 | Added `tests/email.test.js` and the SMTP sink (cleanup plan 1.3). Node minimum is now 20. |
| 2026-12-03 | Ken | Claude Code | Claude Opus 5.5 | Added `tests/routing.test.js` (cleanup plan 1.4). |
| 2026-12-03 | Ken | Claude Code | Claude Opus 5.5 | Added `tests/errors.test.js` (cleanup plan 1.6). |
| 2026-12-03 | Ken | Claude Code | Claude Opus 5.5 | Added `tests/session.test.js` and the browser check notes (cleanup plan 3.1). |

---

# Test record - Karaoke Request System v3.7 (2026-12-01)

How the v3.7 release was tested, and what was NOT tested here.

## Method

The real karaoke player is being built in parallel, so the player
was simulated with `fetch` calls against a throwaway copy of the
package in `/tmp/karaoke-v37test` (fresh install via the wizard,
port 12345, its own data directory, `npm install` from the
package's own `package.json`). The harness is
`/tmp/karaoke-v37test/test-v37.js` (not shipped in the package;
it was run twice from a clean data directory, the second run
after fixing a harness-only bug where GET calls passed a `null`
body). **73 checks, 73 passed** on the final run. No errors in
the server log during either run.

## A. Wizard / fresh install (regression)

- A1: `/api/setup-status` reports setup incomplete, no owner.
- A2: wizard owner creation returns 200 + token.
- A3: H1, owner adds songs during setup (200, 2 added).
- A4: H1, over-long artist sliced to exactly 200 chars.
- A5: wizard venue step renames the placeholder (`renamed: true`,
  name applied, code kept).
- A6: venue has a short code.
- A7: exactly 1 venue after the rename (the v3.6 fix still holds).
- A8: a second (unlinked) venue can be created for comparison.
- A9: `/api/setup/complete` returns 200.
- A10/A11: a host account can be created and can log in.

## B. H1 live checks

- B1: host (non-owner) gets **403** on `POST /api/setup/songs`.
- B2: owner gets **400** ("Setup is already complete...") on
  `POST /api/setup/songs` after setup is complete.
- A3/A4 (above): owner during setup can still add songs, with
  the 200-char caps applied.

## C. Player link

- C1: `POST /api/admin/venues/:id/player-token` returns 200 and
  a 64-char hex token.
- C2/C3: no `playerTokenHash` appears in `GET /api/venues` or in
  the public `GET /api/config` for the venue.
- C4: a host who does not own the venue gets **404** when
  generating a token for it.

## D. Player sync / inbox / ack

- D1: `POST /api/player/:code/sync` with a lowercase venue code
  and the right token returns 200 `{success:true}`.
- D2/D3: wrong token and missing token both return **401**.
- D4: unknown venue code returns **404**.
- D5/D6: `GET /api/player/:code/inbox` with a wrong token is
  401, with an unknown venue is 404.
- D7: `GET /api/admin/venues/:id/player` shows `linked: true`,
  the synced queue (3 entries), `nowPlaying`, pitch, rotation,
  and a `lastSeen` timestamp.
- D8: the admin player view contains no token or hash field.
- D9/D10: `players/<venueId>/player-state.json` and
  `player-catalog.json` exist on disk in the contract shape
  (state has queue/nowPlaying/pitch/currentRotation/sung/
  pendingRequests/pendingCommands; catalog has catalogVersion 7
  and 3 entries).
- D11: a sync with no `catalog` field leaves the mirrored
  catalog intact (3 entries still there).

## E. Singer request routing (linked venue)

- E1: a request to the linked venue returns 200
  `{success:true, status:'pending', via:'player'}`.
- E2: the request is NOT in the local inbox.
- E3: the player inbox endpoint returns it, with the `trackId`
  the singer page sent.
- E4: the same singer re-requesting the same song (different
  case) is rejected with 400 (duplicate guard, accent/case
  insensitive).
- E5: the 5-song cap counts pending requests plus the synced
  player queue (a 6th distinct song for the same singer is
  rejected with 400).
- E6: a request duplicating a song already in the synced player
  queue is rejected with 400.
- E7/E8: `POST /api/player/:code/ack` with the request id
  returns 200, and the request is gone from the player inbox.

## F. Admin commands, dismiss, revoke

- F1: `player-command` `next` returns 200 with a server-generated
  command id.
- F2: `set-pitch` with semitones 99 is clamped to +5.
- F3: an unknown command type returns 400.
- F4: a command to a venue with no linked player returns 400.
- F5: a host who does not own the venue gets 404.
- F6: the player inbox shows the queued `next` and `set-pitch`
  commands.
- F7: acking one command id removes only that command.
- F8/F9/F10: a pending request dismissed from the admin endpoint
  returns 200 and is gone from the player inbox.
- F11/F12/F13: revoking the token returns 200, the old token
  then gets 401 on sync, and the admin view reports
  `linked: false`.

## G. Song search: catalog vs library

- G1: search for the linked venue returns `source: 'player'`
  with catalog items including `trackId`, `key`, `genre`.
- G2: a song that exists only in the player catalog is found.
- G3: accent-insensitive catalog matching (`celine` finds
  `Céline Dion`).
- G4: a library-only song is NOT returned by the catalog search.
- G5: the same search for the unlinked venue returns
  `source: 'library'` with the library song and no `trackId`.
- G6: catalog search also works via `?code=` (lowercase code).

## H. Regression: local behavior for an unlinked venue

- H1: a request to the unlinked venue returns 200 with no
  `via` field (exactly the v3.6 response shape).
- H2: the request IS in the local inbox, with pitch `+1` and
  singers 2 stored as before.
- H3: accepting it into the rotation returns 200.
- H4: `/api/rotation/status` shows it at rotation 1.
- H5/H6: marking it sung returns 200 and it appears in the
  sung list.
- H7: `/api/rotation/next` still advances (rotation 2).

## I. Static checks

- I1: admin.html has the Player link section (token field,
  copy, generate, revoke).
- I2: admin.html has the Player panel with the 10-second
  refresh interval.
- I3: the panel wires Next / Pause / Resume / pitch - / +
  / per-request Dismiss.
- I4: index.html passes the venue param in the song search fetch.
- I5: index.html sends `trackId` with the request when the
  picked song came from a catalog result.
- I6: server.js defaults `BIND_HOST` to `127.0.0.1`.
- I7: install.sh sets `BIND_HOST 127.0.0.1` in the main install
  path (not only inside `setup-web`).
- I8: install.sh prints the `CERTBOT FAILED` banner and `die`s
  on certbot failure.
- I9: no new em dashes in admin.html (still exactly 3, all
  pre-existing: two role-option labels and one comment).
- I10: version strings are 3.7 (server.js), 3.7.0
  (package.json), 3.7 (install.sh).

## H2 checks (bind + certbot), done outside the harness

- With no `BIND_HOST` set, the test server printed
  `running on 127.0.0.1:12345` and `ss` showed
  `LISTEN 127.0.0.1:12345` (nothing on `0.0.0.0`).
- `bash -n install.sh` passes.
- The certbot-failure branch was verified by running the exact
  branch code with a stubbed `certbot` that exits 1: it printed
  the failure banner and exited with code 1 (it did not reach
  the code after the branch).
- The inline `<script>` blocks of admin.html and index.html
  were extracted and pass `node --check`.

## J. Songs modal search fix (2026-12-02)

Bug Bruce hit using the system at karaoke Dec 1: the admin Songs
modal search missed songs the singers' songbook found. Same
database (songs.json), different matching: the modal matched the
whole query as one phrase, the songbook splits it into terms.
Fixed by extracting one shared `searchLibrary(query)` helper used
by both `GET /api/songs` (library branch) and
`GET /api/songs/manage`; the modal keeps its pagination and
owner-only auth, only the matching changed.

Method: throwaway copy of the package in `/tmp/karaoke-modal-test`
(fresh install via the wizard, port 12345, its own data directory),
synthetic 262-song library (12 named songs incl. Queen / Bohemian
Rhapsody, Elton John / Tiny Dancer, Céline Dion / My Heart Will
Go On, plus 250 filler songs). Harness
`/tmp/karaoke-modal-test/test-modal.js` (not shipped).
**44 checks, 44 passed** on the final clean run. One harness-only
expectation error on the first run (a 6-term query's expected set;
the endpoints agreed, my hand-written expectation was wrong);
fixed and re-ran from a clean data directory.

- J1: single-word "queen" finds all 4 Queen/Dancing Queen songs
  in both endpoints.
- J2/J3: "bohemian rhapsody" and reversed "rhapsody bohemian"
  find Queen / Bohemian Rhapsody in both.
- J4/J5: artist+title words "queen bohemian" and 4-term
  "elton john tiny dancer" (and reversed) find their songs in
  both. The old phrase logic returned 0 matches for these four
  queries (verified by reimplementing the old match in the
  harness against the same library).
- J6: "celine" finds nothing in either endpoint
  (accent-sensitive, unchanged); "céline" finds Céline Dion
  in both.
- J7: no-match, empty, and punctuation-only queries agree;
  empty query returns total 262 with no items from `/api/songs`
  and the full list from `/api/songs/manage`.
- J8: "filler" (250 matches): `/api/songs` caps at 100 items;
  `/api/songs/manage` pages 100+100+50 with a 250-song union
  and total 250; "queen" pages 2+2 with a 4-song union.
- J9: edit index 3 (Jolene to Jolene (Remastered)) found by both
  endpoints with index 3; delete index 10 (Piano Man) gone from
  both, total drops to 261, and Filler Song 250 shifts to
  index 260.
- J10: `/api/songs/manage` without a token still returns 401.

Not tested: a real browser session using the Songs modal UI (the
modal JS was not changed, only the server matching); a 96k-song
library for timing (the shared helper is the same O(n) scan the
songbook already did).

## K. Player link by owner login (Dec 3, 2026; player v2.3.0 link flow)

Endpoint: `POST /api/player/link`, server.js. Same login check as
`/api/auth` (scrypt via `verifyPassword`, `DUMMY_HASH` for unknown
users), owner-only, rate-limited with `publicLimiter` plus
`authLimiter` (a password travels here). No `venueId` in the body
returns the owner's venue list (`publicVenue` + `linked` flag);
with `venueId` it issues a 64-hex token and stores only its
SHA-256 hash, exactly like the admin token endpoint. The password
is never logged or stored.

Throwaway instance (fresh data dir, port 12345, owner created via
`OWNER_USERNAME`/`OWNER_PASSWORD` env): harness in
`/tmp/link-test/` (copy of the repo + `npm install`).
- Correct login, no venueId: 200, venue list with the Default
  Venue (code RZG5, `linked: false`), no `playerTokenHash` in the
  response.
- Wrong password: 401. Unknown username: 401.
- With venueId: 200, token 64 hex chars; `POST
  /api/player/RZG5/sync` with that token: 200; with a bad token:
  401.

Not tested here: the player-side link UI (separate build), a
second venue token, revoke stopping sync (revoke endpoint
unchanged; covered by the player's end-to-end test), and a
non-owner account hitting the endpoint (no host accounts exist in
the throwaway setup).

## L. Dashboard hub: admin Player panel as the show control surface (Dec 3, 2026)

The Player panel in `public/admin.html` is now the full operator
control surface for the show, and `server.js` grew the command
set and the `playerBaseUrl` / `fillerOn` sync fields to support
it. **Singer-facing behavior is unchanged**: no singer page,
`GET /api/songs`, or `POST /api/request` was modified. The only
singer-visible difference remains the v3.7.0 one: a linked
venue's songbook serves the player's mirrored catalog. The
dashboard's add-song search is a new *consumer* of the existing
`GET /api/songs` (same call the singer page already makes).

Split (see also README "Dashboard hub"): dashboard-native
through the sync command channel are playback (Play = resume),
pause, next, pitch, add songs from the mirrored catalog,
rotation (Start Next Rotation, Add Rotation, pause/resume per
singer), filler start/stop, and the singer-display ticker
(text, on/off, next singers, count, format). Player-window
(one click from the dashboard, "Open player" /
"Open singer display") are everything needing the Mac's local
files: LYRX XML import, library search and metadata editing,
player settings (karaoke folder, LYRX path, filler source and
Spotify, placement, display background/branding), and per-track
key detection, stems, and lyrics.

Method: throwaway copy of the package in
`/tmp/karaoke-hub-test` (fresh data dir, owner created via
`OWNER_USERNAME`/`OWNER_PASSWORD` env). The copy's port was
patched to **12355** (throwaway copy only, not the repo: the
parallel player agent's throwaway request server holds 12345,
and the first harness run died mid-way at L39 with ECONNRESET
when that server took the port; the same run on 12355 passed
in full). The player was simulated with `fetch` calls; the
harness is `/tmp/karaoke-hub-test/test-hub.js` (not shipped).
**61 checks, 61 passed** on the clean run. No errors in the
server log.

- L0/L1: owner login returns a token; setup completes.
- L2-L4: venue list, second (unlinked) venue, host account.
- L5: unlinked player view returns `linked: false`,
  `playerBaseUrl: null`, `fillerOn: false`.
- L6: a command to an unlinked venue is 400.
- L7/L8: a host who does not own the venue gets 404 on
  player-command and on the player view.
- L9: `POST /api/player/link` issues a 64-hex token.
- L10: fake player sync with `playerBaseUrl`
  (`http://127.0.0.1:12346`), `fillerOn: true`, a 3-row queue,
  nowPlaying, pitch 2, and a 3-song catalog returns 200.
- L11: sync with a wrong token is 401.
- L12: the admin player view mirrors the sync (linked, base
  URL, filler on, 3 queue rows, nowPlaying, pitch, rotation).
- L13: the admin view carries no token or hash field.
- L14: a sync omitting `playerBaseUrl`/`fillerOn` keeps the
  stored values (additive fields; older players that do not
  send them keep working).
- L15: a sync with a `javascript:` base URL is ignored (the
  previous value is kept); only http(s) URLs are stored.
- L16: an over-long base URL is stored capped at 200 chars.
- L17/L18: the add-song catalog search finds Bohemian Rhapsody
  with `trackId`, source `player`, for the linked venue, and
  falls back to source `library` for the unlinked venue
  (regression of section G).
- L19-L23: Play sends `resume`; pause and next queue; set-pitch
  99 clamps to +5, -99 to -5.
- L24-L27: queue-add queues with trackId + singer; missing
  singer or trackId is 400; a 61-char singer is capped to 60.
- L28/L29: rotation-next and rotation-add queue with no payload.
- L30-L33: pause-singer queues with queueId + paused true, and
  paused false (resume singer); missing paused or paused as a
  string is 400.
- L34/L35: filler off queues with `on: false`; filler without
  an `on` boolean is 400.
- L36-L40: `ticker` queues with all fields; no fields is 400;
  a bad format is 400; count 99 clamps to 10; a non-numeric
  count is 400.
- L41/L42: an unknown command type and a missing type are 400.
- L43-L45: the stub player inbox holds all 14 queued commands
  in order, with the queue-add carrying trackId + singer and
  the ticker carrying text + format + count.
- L46: acking the command ids empties the inbox.
- L47: after a new simulated push, the admin view shows
  nowPlaying q2, pitch -1, filler off, 2 queue rows (state
  mirrors back).
- L48: `players/<venueId>/player-state.json` on disk has
  `playerBaseUrl` + `fillerOn`.
- L49-L58: static checks on the served admin.html: panel
  status + offline hint elements; Play/Pause/Next + pitch +
  rotation + filler controls; "Open player" / "Open singer
  display" buttons; add-song search + singer field + results;
  ticker controls; panel JS (`openPlayerWindow`,
  `playerToggleFiller`, `playerPauseSinger`,
  `playerSaveTicker`, `playerAddSong`, `PLAYER_OFFLINE_MS`);
  the Mac constraint hint ("Sound still comes from the Mac",
  background tab, dashboard must be open in the Mac's
  browser); per-row Pause/Resume singer + NOW PLAYING
  highlight; the LYRX/library pointer to the player window;
  the 10-second poll interval.
- L59: admin.html still has exactly 3 em dashes, all
  pre-existing; none added.
- L60: revoke returns 200, the admin view reports
  `linked: false`, and the old token gets 401 on sync.
- L61 (offline data check, after the harness): the
  player-state file's `lastSeen` was rewound 120 seconds and
  the admin endpoint still served it, so the panel's staleness
  input is a real timestamp 125s old, over the 60s threshold
  (the panel then shows the offline status and disables the
  controls).

Not tested: a real browser session clicking the panel controls
(the disable-on-offline path is verified by the static checks
plus L61's served stale timestamp, not by a DOM run); the real
player handling the new command types (queue-add,
rotation-next, rotation-add, pause-singer, filler, and the
extra `ticker` type: server-side only, the player handler
lands in integration); the real Mac player reporting its
`playerBaseUrl` (simulated here); real venue Wi-Fi / a live
show; the v3.1-v3.5 suites in full (only the regression areas
touched here were re-run: player sync/auth, link, revoke,
catalog search, local unlinked fallback).

## M. Integration: real player v2.3.0 + real server (Dec 3, 2026; 34/34)

Harness `/tmp/integration/test-integration.js` (kept in /tmp, not
shipped). Throwaway request server on 12345 (fresh data dir, env
owner) + throwaway player v2.3.0 on 12420 (4 ffmpeg-tone mp3s,
`SYNC_POLL_INTERVAL_MS=1000`). No stubs: link via the player's
`/api/link/connect` + `/api/link/venue` + `POST /api/config`
save, sync connected, mirrored catalog (all 4 tracks). Every
dashboard command queued through
`POST /api/admin/venues/:id/player-command` and verified to take
effect in the player: queue-add x2, set-pitch +2, pause, resume,
pause-singer, rotation-add, rotation-next, filler on/off, ticker
(this run added the missing `ticker` handler to the player's
`sync.js`; the server side already accepted it), next. Bad
payloads 400. Dashboard player view mirrored queue, pitch, and
`playerBaseUrl`. Singer request accepted (`via: 'player'`) and
landed in the player queue; songbook search works; singer
request flow and public singer pages untouched (no diff to
`public/index.html`, `public/queue.html`, or `public/setup.html`
since the v3.7.0 combine; the only `/api/songs` change since then
is the section-J shared-search refactor). Revoke: dashboard
unlinked, commands 400, player reports 401. Shutdown 200.

First run was 30/34: the 4 singer-section failures were
`publicLimiter` (60/min per IP) tripped by the player's 1s test
poll interval; production poll is 5s (~12/min), and the harness
waits out the 60s window before the singer section on re-run
(34/34). Do not set a 1s poll interval on a live show.

## N. v3.8: mediums M1-M5 + QR save (2026-12-03)

Fixes the five medium-severity items from the v3.6 pre-deploy
review plus a QR improvement (5px white border baked into the
image, Save QR Image button). Version 3.8.0.

Method: throwaway copy of the package in
`~/workspace/v38test/app` (fresh install via the wizard, port
12345, its own data directory, `npm install` from the package's
own `package.json`). Harnesses `~/workspace/v38test/test-v38.js`
(**76 checks, 76 passed**) and `~/workspace/v38test/test-qr.js`
(**24 checks, 24 passed**), both on a final clean run from a
fresh data directory (exit 0, no failures). The harnesses live
outside the package and are not shipped. (They were first built
in `/tmp/v38test`; a `/tmp` cleanup wiped that directory
mid-session, so they were rebuilt under `~/workspace/v38test`,
which survives.)

One real product bug found by the harness and fixed before the
final run: the M2 SMTP throttle set its timestamp only after
`sendMail` completed, so a burst of near-simultaneous
suggestions all passed the check before the first send finished
(first run: 6 SMTP connections for a burst of 10). Fixed by
claiming the throttle slot synchronously before the send starts
and releasing it on failure. The other first-run failures were
harness-expectation errors, not product bugs: A30 expected the
setup-songs endpoint to refuse while setup was still incomplete
(it legitimately accepts songs during setup; the gate is
owner-only + setup-complete, now tested that way); C5 expected
the restored library to contain the last imported song (the
latest backup is by design the state *before* that import);
D4/D6/D8 "restored" the `.corrupt-*` file itself, which just
re-introduced the corruption (restore from `backups/` instead).

- M1 (corrupt data): C2/C3/D1/D2/D5/D7: corrupting songs.json,
  accounts.json, setup.json, or a host state.json makes the
  server refuse to start with a loud `DATA PROBLEM` banner and
  preserves the corrupt file aside as `<file>.corrupt-<ts>`
  (never silently reset, never re-opened owner registration:
  D3, the server is not listening at all, so no re-registration
  is possible). C4/C5/D4/D8/D10: restoring from `backups/`
  starts the server and the data is back (songs present, owner
  can log in). D6: `setup.json` is written exactly once
  (`markSetupComplete`), so no backup of it can exist; the
  validator already moved the corrupt file aside, the server
  starts with setup incomplete and the owner account intact,
  and re-completing setup works (D6b/D6c). D9: deleting
  accounts.json while host data exists refuses to start.
- M2 (unbounded messages + SMTP flood): A18/A19: 600
  suggestions leave exactly the newest 500 stored, newest
  first. A20/A21/A22: same for 600 comments; a 5,000-char
  comment is accepted and stored capped at exactly 2,000
  chars. B3/B4 (mini SMTP server on 127.0.0.1:2525): a burst
  of 10 suggestions makes exactly 1 SMTP connection, a second
  burst makes 0 more. B5: all 20 burst suggestions are still
  stored.
- M3 (backups): A32/A33/A34: backups exist after the Phase A
  writes (accounts backed up, at most 10 per file). C1: 12
  forced import-confirms leave exactly 10 songs backups
  (rotation). C4/C5 and D4/D8/D10: restores from backup work
  (see M1).
- M4 (CDN + CSP): A23/A24/A25: all five pages (`/`,
  `/admin.html`, `/index.html`, `/queue.html`, `/setup.html`)
  serve 200 with no CDN host in the HTML
  (`cdn.tailwindcss.com`, `unpkg.com`, `cdn.jsdelivr.net`,
  `cdnjs.cloudflare.com`) and a CSP header containing
  `default-src 'self'`. A26/A27: `/vendor/tailwind.js` and
  `/vendor/qrcode.min.js` serve 200 from the app.
- M5 (passwords + login throttle): A3/A4/A5: 6- and 7-char
  owner passwords rejected (400), 8-char accepted. A8/A9:
  same at the change-password site. A10/A11: same at host
  creation. A12/A13: 2-char reset rejected, 10-char accepted.
  A14/A15/A16/A17: 10 failed logins for one account return
  401; the 11th from a *fresh IP* returns 429 (per-account
  throttle, IP rotation does not help); a different account
  from that same fresh IP is not throttled (401) and logs in
  fine with the right password (200).
- QR (test-qr.js, DOM stubs running the shipped
  `borderedQrCanvas` + save functions extracted from the
  pages): admin.html and setup.html both produce a 230x230
  canvas (220 QR + 5px border each side), white fill over the
  full canvas, QR drawn at offset (5,5) sized 220x220, so the
  outer 5px ring is white on all four sides; the Save button
  triggers a download of a `data:image/png` URL named
  `karaoke-<venue-code>-qr.png`.
- Regression re-run in the same harness: A28/A29 (shared song
  search, "queen bohemian" finds Bohemian Rhapsody in both
  `/api/songs` and `/api/songs/manage`), A30/A30a/A30b (H1:
  setup-songs 400 after setup completes, host gets 403),
  A31 (player link rejects a bad login, 401).

Not tested: a real browser session clicking Save QR Image or
printing the QR poster (verified by running the shipped JS
against DOM stubs, not a DOM run); a real SMTP server (a
minimal stub SMTP server counted connections); a real Ubuntu
server / systemd install (`install.sh` not run end to end);
the v3.1-v3.5 suites in full (only the regression areas
touched by v3.8 were re-run).

## What was NOT tested here

- **The real player.** All player behavior above is a
  simulation. The real player (separate build, same contract)
  has not been connected yet: real sync cadence, real catalog
  size, and the player's own handling of pending requests and
  commands still need an end-to-end run. **Update Dec 3:** the
  real player v2.3.0 has now been connected end to end; see
  section M above (34/34). What remains untested is a real
  venue network, a real show, and a real browser session.
- **Real venue Wi-Fi / a live show.** No singers, no bar
  network, no concurrent requests from many phones.
- **A real Ubuntu server / systemd install.** `install.sh`
  was not run end to end here (no root, no systemd, no nginx);
  only `bash -n` and the certbot-branch simulation above.
- **A real certbot run.** No domain and no DNS was available;
  the failure path was verified by code-path simulation only.
- **The admin Player panel in a real browser.** The panel HTML
  and JS are present and the script parses, but no browser
  session clicked Generate token, Next, or Dismiss.
- **The v3.1/v3.2/v3.3/v3.4/v3.5 suites in full.** Only the
  regression areas touched by v3.7 were re-run (wizard
  one-venue, local requests, rotation endpoints, H1). The
  earlier suites cover code v3.7 did not change.

## O. v3.9: browser-only player integration (2026-12-03)

Replaces the Node player (v2.3.0, superseded) with the
browser-only engine served by the request system at `/player/`.
Version 3.9.0. The dashboard Player panel is now the whole show:
it opens the operator page (`/player/?venue=<id>`) and the singer
display (`/player/singer.html`); the engine talks to the server
with the host's admin token (dashboard handoff or its own login
form). Singer requests route to the player's pending list when
the browser player is on for the venue; the server mirrors the
engine's catalog (singer search uses it) and stores the engine's
library backup (metadata only, chunked, 5000 records/chunk);
the engine writes library edits back into the local LYRX
`database.xml` (timestamped `.bak`, verified `.new` first,
atomic replace).

Method: throwaway copy of the package in
`~/workspace/v39test/app` (fresh install via the wizard, port
12345, its own data directory; `node_modules` copied from the
v38 test copy because the repo ships no `node_modules` and the
v3.9 dependencies are unchanged from v3.8). Harnesses
`~/workspace/v39test/test-v39.js` (**54 checks, 54 passed**)
and `~/workspace/v39test/test-v39-browser.mjs` (**28 checks, 28
passed**), both on a final clean run from a fresh data directory
(exit 0, no failures). The harnesses live outside the package
and are not shipped. Fixtures in `~/workspace/v39test/fixtures/`
are the Phase 1 engine fixtures (synthetic `database.xml`, 8
`<track>` elements of which 7 import; id 108 has no `fnam` and
is skipped).

**Phase 0 (regression):** the v3.8 harness
(`test-v38.js`, copied into `v39test`) was re-run against the
v3.9 code: the ONLY failure is A31 (`POST /api/player/link`
now returns 404 instead of 401) — expected, the token route
was removed. The QR harness (`test-qr.js`) passes 24/24 on
the v3.9 code. The v3.9 harness also spot-checks M1 (corrupt
`songs.json` refuses to start, restores cleanly) and M5
(6-char owner password rejected).

**Node harness (54 checks):** fresh wizard install; engine
pages serve 200 with CSP `media-src 'self' blob:`; old routes
gone (404 for `POST /api/player/link`,
`GET /api/player/:code/inbox`, `POST player-token`,
`POST /api/player/:code/sync`); player off = local inbox +
command refused (400); simulated engine sync turns
`browserPlayer` on and flips request routing to the pending
list; inbox + ack round-trip; chunked catalog (2 chunks,
bad index 400, missing chunk 400) and the mirrored catalog
drives singer search (`source: 'player'`, no fallback to the
shared library while a catalog exists); chunked backup (2
chunks) round-trips; `player-disable` restores local behavior.

**Browser harness (28 checks, headless Chromium):** engine
loads from the server with no console/page errors; owner login
form (no dashboard handoff) links the player; OPFS folder
populated with the fixture media, handle saved, page reloaded,
folder re-attaches with no picker and the link restarts
(token in `sessionStorage`); XML import 7 tracks (5 found, 1
missing, 1 streaming); catalog mirror + backup appear on the
server; a singer request from `/api/request` lands in the
engine queue and is acked; dashboard commands applied
(set-pitch, queue-add, ticker); filler yields to singers
(see below); synthetic CDG plays (now line, singer window
receives state, canvas renders lit pixels) and the video track
plays from a blob URL; backup push + clear + reload + restore
round-trips 7 tracks with `lyrxId` intact; XML write-back
updates the edited title in place in the OPFS `database.xml`,
keeps a `.bak`, leaves no `.new`, and the file still parses
with 8 `<track>` elements (id 108 untouched).

**One real product bug found by the harness and fixed:**
filler music looped forever once started — `onTrackEnded`'s
filler branch started another filler track without checking
the queue, so a singer request arriving during filler never
played on its own. Fixed in `public/player/app.js`: when a
filler track ends and singers are waiting, the next singer
plays instead (`loadNowPlaying`); filler only resumes when
the queue is empty. `setFiller(true)` likewise only starts a
filler track when no singer is waiting. Verified by the new
filler checks (filler on with singers waiting starts nothing;
after the queue clears a filler starts; a request arriving
during filler starts at the next track boundary).

**Harness-expectation errors fixed along the way (not product
bugs):** the link status line clears to empty after a
successful poll round, so the reload check now proves the
restart via the hidden login form + a fresh server
`lastSeen` instead of the transient status text; ticker
settings are flat on `state.settings`
(`tickerEnabled`/`tickerText`), not nested; a filler track's
id is `state.current.item.queueId`, not `state.current.id`;
the fixture XML has 8 `<track>` elements, not 7; the
synthetic video's `readyState` sits at 1 while playing, so
the video check asserts blob src + advancing `currentTime`
instead; the server learns filler state on the engine's next
5 s sync round, so the check polls for `fillerOn`.

## What was NOT tested in section O

- **The real Chrome folder picker on the Mac.** The picker
  dialog cannot be automated; the tests feed the engine a
  real OPFS folder handle (the exact retention path the picker
  feeds), so handle save / reload / re-attach is covered but
  the dialog itself is not.
- **The real 373k-track XML.** All XML work used the 8-track
  synthetic fixture. Streaming write-back of a ~165 MB file,
  import time, and IndexedDB size at full scale are
  unverified.
- **Real venue Wi-Fi / a live show.** No singers, no bar
  network, no concurrent requests from many phones, no
  second display, no real browser audio (headless Chromium
  was muted; playback was verified by state, canvas pixels,
  and advancing `currentTime`, not by hearing it).
- **A real Ubuntu server / systemd install.** `install.sh`
  was not run end to end here (no root, no systemd, no
  nginx); only the version bump in it was checked.
- **README.md was NOT updated for v3.9** (title line and the
  "Dashboard hub" section still describe the v3.7
  token-linked Node player). That update is outstanding and
  needs the parent agent's confirmation before proceeding.
  CHANGES.md, package.json, server.js VERSION, and
  install.sh VERSION are all at 3.9.0.
