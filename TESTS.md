# Tests - Karaoke Request System v3.7 (2026-12-01)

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

## What was NOT tested here

- **The real player.** All player behavior above is a
  simulation. The real player (separate build, same contract)
  has not been connected yet: real sync cadence, real catalog
  size, and the player's own handling of pending requests and
  commands still need an end-to-end run.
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
