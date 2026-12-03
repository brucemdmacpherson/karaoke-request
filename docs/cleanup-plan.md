# Cleanup and Roadmap Plan

Written for: the technical reviewer (who sets the order of work) and Buddy (who does or approves it). Each item points back to a finding ID in [technical-review.md](technical-review.md) (H = high, M = medium, L = low) or [audit-review.md](audit-review.md).

Review date: 2026-12-01.

## How to read the priorities (MoSCoW)

- **Must:** needed before the system serves another karaoke company, or any public singer traffic that is not a trusted room.
- **Should:** needed within the next few months. Real risk, but not blocking.
- **Could:** good to do when there is time or a second customer. Quality and future-proofing.
- **Won't (for now):** named so nobody spends time on them yet.

Effort is a rough guide: **S** under a day, **M** a few days, **L** a week or more. These are estimates for one careful person, not commitments.

---

## Phase 0: Decisions first (no code)

These decide the shape of everything after. Settle them before writing code, because the answers change the work.

| # | Decision | Why it matters | Who |
|---|---|---|---|
| D1 | **Where does it run?** Keep on the home PC, or move to a small hosted Linux server (a VPS). | The home PC exposes the home network if a port is forwarded (H3). A hosted server is the normal answer for something other companies depend on. | Buddy and the reviewer |
| D2 | **AI scope.** Resolved: "with AI" meant an AI code review. An LLM for free-form song and content search is a roadmap item (Phase 4), not current scope. | Keeps the near-term plan small. | Resolved |
| D3 | **Song library license.** Confirm the ~96,000-song catalog may be used by other companies through this system. Pending: owner is checking with the source. | A licensing problem outweighs any code issue. | Owner (pending) |
| D4 | **Who maintains it?** Resolved: Buddy manages it after this review. | Updates, backups, and support fall to him. The reviewer is available for help and a second look. | Resolved |
| D5 | **Where it runs.** Resolved: Buddy's home server runs Linux (not Windows, as first noted). Distro and version still to confirm. | `install.sh` supports Ubuntu and Debian. | Buddy (distro to confirm) |
| D7 | **Branching model.** Working answer: keep it simple, commit to `main` with short-lived branches only when a change is risky. Revisit once Buddy's comfort with git is clear. | Fewer moving parts for a semi-technical maintainer. | Buddy and reviewer |
| D6 | **Singer data policy.** How long to keep names, emails, phone numbers, and history; whether public history lookup stays on by default. | Needed for the privacy notice and the code change in M5. | Buddy |

---

## Phase 1: Must (stabilize the code)

Small, high-value fixes. Each one should land as its own commit with a test (see 1.1).

| # | Item | Finding | Effort | Done when |
|---|---|---|---|---|
| 1.1 | **Recover or write the test suite and commit it.** Put scripts under `tests/`, wire `npm test`. Start with the existing 60 checks if they can be found. | AUDIT section 3 | M | `npm test` runs and passes on a clean checkout. |
| 1.2 | **Commit `package-lock.json`.** Run `npm install` once, commit the lock file. | H2 | S | Clean install gives the same versions every time. |
| 1.3 | **Upgrade `nodemailer` to 10.x.** Run the email tests (suggestion and comment notifications, test-email button, owner test). | H2 | S to M | `npm audit --omit=dev` is clean, email tests pass. |
| 1.4 | **Stop misrouting requests.** In `resolvePublicHost()`, an explicit `venueId` or `code` that does not match returns an error. Only a request with neither value falls back to the owner's venue. Add a test for each case, including a deleted venue. | H1 | S | Probe from the review: a bogus `venueId` returns an error, and the owner's inbox stays empty. |
| 1.5 | **Remove the owner password from `.env` after first boot.** Keep it only for the first boot. Update the install summary and README. | M1 | S | After first boot, `.env` has no `OWNER_PASSWORD` line. |
| 1.6 | **Generic error responses.** Log the real error on the server, return a short message to the client. Guard `req.body` once with middleware. | M6 | S | Malformed POST returns a generic 400 with no internal text. |
| 1.7 | **Owner creation only from the local machine, or generated at install.** Close the wizard window for interactive installs as well. | M2 | S | Interactive install with a blank owner cannot be claimed from another machine. |

**Exit criteria for Phase 1:** tests pass, dependency audit is clean, the routing probe is fixed, and the owner password is no longer kept in plain text.

### Phase 1 status (2026-12-03)

Done on branch `fixes-phase1` (approved by Buddy), not yet merged into `main`. Details are in CHANGES.md, AUDIT.md (v3.9.9 addendum) and TESTS.md.

| # | Status | Notes |
|---|---|---|
| 1.1 | Done | `npm test` runs 43 tests from `tests/`. Each test file starts its own throwaway copy of the server in a temp folder, so real data is never touched. The server reads `KARAOKE_PORT` (tests only) so tests can run next to a live server. |
| 1.2 | Done | `package-lock.json` committed. Use `npm ci` for a clean install. |
| 1.3 | Done | nodemailer 10.6.3, `npm audit --omit=dev` clean. **Node 20 is now the minimum** (`install.sh` updated). Email tests use a local SMTP stand-in (`tests/helpers/smtp-sink.js`), not a real mail server. |
| 1.4 | Done | Unknown or deleted `venueId`/`code` gets 404 on all 10 public routes. See follow-up 1.8 for the singer-page side. |
| 1.5 | Open | Not in this batch. |
| 1.6 | Done | Generic error messages; real errors logged. See follow-up 1.9. |
| 1.7 | Open | Not in this batch. |
| 3.1 | Done (early) | 12-hour idle timeout (`ADMIN_IDLE_TIMEOUT_MS`), refreshed by every admin call, so an open dashboard or linked player never logs out mid-show. Expiry on password change was already in place. `KARAOKE_ADMIN_IDLE_MS` shortens it for tests only. |

How "a test that would have failed before the fix" was checked: each new test file was also run once against the previous `server.js`. Routing: 8 tests failed there; errors: 7; session: 2. All pass on the fixed code. Those failures are the proof, not open problems.

Not tested: real SMTP delivery, a real `install.sh` or Docker install, a real 12-hour wait, real Chrome on the show Mac. A one-off browser check (Playwright, headless Chromium) of dashboard login and the player handoff passed 9 of 9; it is described in TESTS.md and is not part of `npm test`.

### Follow-ups found during Phase 1 (ready to pick up, need Buddy's approval)

| # | Item | Found in | Effort | Done when |
|---|---|---|---|---|
| 1.8 | **Old `?venue=` links: show the venue-code box.** Since 1.4, a link or QR code for a deleted venue gets 404 from `/api/config` and `/api/songs`. `public/index.html` does not handle that: the song list stays on its loading state and the singer gets no message. Fix in the page only: when `/api/config` answers 404, open the existing join (venue code) box with a short message ("This venue link is out of date. Enter the code shown at the bar.") and stop loading. Make `fetchSongs` check `res.ok` and show "Couldn't load songs" instead of failing. Same pattern in `public/queue.html`. No server change. | 1.4 | S | Browser test: `/?venue=<deleted id>` shows the code box; entering a valid code loads that venue. Current links unchanged. |
| 1.9 | **Repeated query keys crash some routes.** With the `simple` query parser, `?q=a&q=b` arrives as an array, and code that calls `.trim()` on it throws. Affected: `GET /api/songs` (`q`), `GET /api/my-history` (`name`, `initials`), and the owner's song list search (`q`). Since 1.6 this is a generic 500 that is logged, so nothing leaks, but anyone can fill the log. Fix: one small middleware in `server.js`, next to the `req.body` guard, that keeps the first value when a query key arrives as an array. That covers every route, including future ones. | 1.6 testing | S | Added to `tests/errors.test.js`: `?q=a&q=b` on `/api/songs` and a repeated `name` on `/api/my-history` return 200. Both fail on the current code. |

Decisions (2026-12-03, Ken):

- **1.8: wanted.** Ken prefers the venue-code box for deleted venues. Ready to pick up.
- **1.9: won't do for now.** Singers never type searches into the address bar; the pages always send one value. Only a hand-made request (a script or bot) can send a repeated key, and since 1.6 it gets a generic error and a log line, with nothing leaked. Revisit only if the log fills with these.

Version note: this batch was first numbered v3.9.8 on the branch, but Buddy's PR #12 (per-venue player settings) shipped as v3.9.8 on `main` the same day. When `main` was merged into the branch (2026-12-03), the phase 1 release was renumbered **v3.9.9**.

---

## Phase 2: Must (run it safely)

Depends on decision D1.

| # | Item | Finding | Effort | Done when |
|---|---|---|---|---|
| 2.1 | **Host the server on Linux** (per D1). If it stays on the Linux home server: only nginx on 80 and 443 reachable from outside, app on localhost only, machine used for this job alone. | H3 | M to L | Port 12345 is not reachable from outside. HTTPS works. |
| 2.2 | **Nightly backups with a tested restore.** Back up `songs.json`, `accounts.json`, `server-email.json`, `server-settings.json`, `setup.json`, and `hosts/`. Keep 14 days. Restore once on a second machine and write down the steps. | M10 | S to M | A backup file restores a working server. |
| 2.3 | **Restrict the systemd unit.** Add `NoNewPrivileges=true`, `ProtectSystem=strict`, `ReadWritePaths=` for data files only, `PrivateTmp=true`. Confirm the app still starts and saves. | M9 | S | `systemctl status` shows running, and a saved request persists after restart. |
| 2.4 | **Health check.** A `/healthz` route that returns 200 when the data files load, and a note in the README on how to watch it. | M10 | S | Monitoring can tell when the process is up but broken. |

---

## Phase 3: Should (protect people's data and accounts)

| # | Item | Finding | Effort | Done when |
|---|---|---|---|---|
| 3.1 | **Admin session timeout.** Idle timeout (8 to 12 hours) and expiry on password change. | M3 | S | An idle token stops working after the set time. |
| 3.2 | **Raise the password minimum to 10 characters.** Update the wizard and the Hosts screen text. Consider a short lockout after repeated failures per account. | M4 | S | A 6-character password is refused. |
| 3.3 | **Singer data policy in code** (per D6): retention job, delete-my-data action for the host, public history lookup opt-in per venue. | M5 | M | Records older than the set period are removed. Host can delete one singer's data. |
| 3.4 | **Privacy notice on the singer pages**, with a link to the policy text. | M5 | S | Notice appears on index and queue pages. |
| 3.5 | **Rate limits on every public read**, and a tighter limit on `/api/my-history`. | M7 | S | Probe: rapid repeated history lookups get a 429. |
| 3.6 | **Singer request cap keyed on a browser cookie**, not typed name. Keep the server check. | M8 | S | Changing the typed name does not reset the five-song cap. |
| 3.7 | **Remove inline `onclick` string building** in `admin.html`. Use `data-*` attributes everywhere. | L11 | M | No `onclick` attribute contains `${` in any page. |
| 3.8 | **Pin third-party scripts** (add `integrity` hashes) and move Tailwind to a build step, or at least a pinned CDN build. Self-host `qrcodejs`. | L9 | M | Pages load with no unpinned script. |
| 3.9 | **Content Security Policy.** Start in report-only mode. Move inline scripts to files, then enforce. | M3 | L | CSP report shows no violations on normal use. |
| 3.10 | **Better song search, small step** (full plan and prototype in [search-improvements.md](search-improvements.md)). Accent folding in the search path (reuse `foldText`), results sorted by match quality (whole word before partial), and a 5-character typo rule. Keep the AND-of-terms logic. Add the sample table from the technical review as tests. | L12 | S to M | "celine" finds "Céline Dion"; "ring" ranks "Ring of Fire" above "Bring Me to Life". |

---

## Phase 4: Could (quality and growth)

| # | Item | Finding | Effort | Notes |
|---|---|---|---|---|
| 4.1 | **Move data to SQLite** (the database step discussed for later, when the JSON files stop being enough). Do it behind one data-access module, then move each file type across with a one-time import script and a rollback copy. | M10 | L | Fixes the multi-file save problem. Keeps the JSON files as the backup format for a while. |
| 4.2 | **Split `server.js`** into modules: auth, venues, requests and queue, polls, messages, songs, mail. | Maintainability (no single finding) | M | Each module under about 500 lines. Behavior unchanged, covered by the test suite from 1.1. |
| 4.3 | **Clean up small items:** deleted venue codes released; logo files removed when a host is deleted; the unused `diskStorage`; one shared `escapeHTML`; `server-settings.json` added to `.gitignore`; header comment version; singer edit limit matched to add limit; venue names keyed by id not name. | L1 to L8 | S | Each one a separate small commit. |
| 4.4 | **Tenant isolation tests.** Automated checks that each host cannot read or change another host's venues, queue, history, polls, or messages. | Verified by hand only so far | M | Runs as part of `npm test`. |
| 4.5 | **Structured logs and a short operator runbook** (start, stop, back up, restore, rotate owner password, add a host). | Operational | S | Buddy can follow it without help. |
| 4.6 | **Docker and Compose packaging** (see the roadmap section above). Optional. | Operational | M | Same app runs on the home server and the paid cloud host. |
| 4.7 | **LLM for intent search** (vague or descriptive requests, not typo fixing). Evaluated in [search-improvements.md](search-improvements.md): not in the search path now. Builds on item 3.10 and the zero-result log. Natural-language questions over the library and venue content. Needs a written spec first: data sent to a model provider, cost per query, who can use it, and what happens when the model is wrong. | Roadmap, owner idea | L | Not started until the spec is written and the license question (D3) is closed. |

---

## Phase 5: Won't (for now)

- A rewrite into a framework or a mobile app. The current pages work on phones. Revisit only with a second paying customer.
- In-app payments or tip processing beyond the existing tip link.
- AI features such as LLM-based search. Roadmap item (Phase 4, below), started only after a written spec.
- Multi-server clustering. One process is enough at this scale, and adding it now would cost more than it returns.

---

## Working agreement

These are habits, not features. They prevent the v3.2 problem from happening again.

1. **One change at a time.** Edit one file, test, commit. Do not batch several edits to `server.js`.
2. **Every fix gets a test** that would have failed before the fix.
3. **Keep `AUDIT.md` as the record of what was fixed,** and add a dated entry when something changes.
4. **Back up before any upgrade.** `install.sh` backs up code. Data backups come from item 2.2.
5. **Do not commit runtime data.** `.gitignore` already covers `songs.json`, `accounts.json`, `hosts/`, and `.env`. Keep it that way.
6. **Write the CHANGES entry in plain language** for the host, not just the code.

## Open questions for Buddy

Answered so far: AI meant an AI code review (D2); Buddy will manage it (D4); the host is a Linux server at home (D5).

1. Which Linux distro and version is the home server running, and is it the same box that will stay the host? (D1, D5)
2. Where did the song catalog come from, and what does its license allow? Owner is checking. (D3)
3. How long should singer names, emails, and phone numbers be kept, and should the public history lookup stay on? (D6)
4. How comfortable is Buddy with git and the command line? This decides how much branching and how much hand-holding the docs need. (D7)

## Roadmap: Docker and hosting (added after the Buddy call)

Optional. Not needed to fix the Must items. Suggested as a Phase 4 item, with the reasons below.

**Idea:** package the app as a Docker image with a Docker Compose file. The data folders (`songs.json`, `accounts.json`, `hosts/`, `server-email.json`, `server-settings.json`, `setup.json`, `public/uploads/`) and `.env` become mounted volumes, so they survive image updates.

**Why it helps:**
- The app runs in a container with fewer permissions than a user account on the host. A bug in the app has less room to reach the rest of the machine.
- Updates become "pull new image, restart" instead of copying files by hand.
- The same Compose file runs on the home server now and on the already-paid cloud host the owner has, which already runs Docker. Moving later means copying the folder and the volume data.
- Setup is simple enough for an AI agent to write the Compose file and a runbook.

**Cautions before doing it:**
- **Docker can bypass UFW.** Ports published with Docker are written into iptables directly, so a UFW rule that blocks them may not apply. Bind published ports to `127.0.0.1` and let nginx face the internet, or check the firewall after each change.
- **Back up the volumes, not the image.** The image holds code only. Item 2.2 backups must cover the mounted data folders.
- **Keep secrets out of the image.** `.env` stays a mounted file, never copied in during build.
- **Node dependencies are installed inside the image.** Pin the base image version and commit the lock file (item 1.2) first.
- **Extra moving part.** A semi-technical maintainer needs to learn `docker compose up`, `logs`, and `restart`. Write a one-page runbook (item 4.5) before handing it over.

**Suggested order:** finish Phase 1 and 2 on the bare install first, then containerize once the backup and restore steps are proven.

## Suggested first week

1. Confirm D1 (home server or cloud host) and the distro, and wait on D3 (license) from the owner.
2. Do items 1.1 to 1.3 (tests, lock file, mail library). These are low risk and make later work safer.
3. Do item 1.4 (the routing fix). It is the one bug a singer can trigger by accident.
4. Do item 1.5 (remove the owner password from `.env`).
5. Schedule a backup test (item 2.2) before anything else changes on the live machine.

## Change log

| Date | Person | Harness | Model | Change |
|---|---|---|---|---|
| 2026-12-03 | Ken | Claude Code | Claude Opus 5.5 | Added Phase 1 status, follow-ups 1.8 and 1.9 with recommended fixes, and the version note about the v3.9.8 clash with Buddy's PR #12. Earlier rows of this plan were not changed. |
| 2026-12-03 | Ken | Claude Code | Claude Opus 5.5 | Recorded Ken's decisions: 1.8 wanted (venue-code box), 1.9 won't do for now (not reachable from the singer pages). |
| 2026-12-03 | Ken | Claude Code | Claude Opus 5.5 | Merged `main` (Buddy's PR #12, v3.9.8) into `fixes-phase1`; phase 1 release renumbered v3.9.9. |
