# Technical Review: Karaoke Request System v3.6

Written for: the technical reviewer (family helper) and Buddy, the owner, who is semi-technical. Sections 1 to 3 explain what the system is and how it fits together. Section 4 lists the risks. Section 5 says what was checked and how.

Review date: 2026-12-01. Code reviewed: commit `12dc2a8` on `main`. This review changed no application code. The only edits are files under `docs/` and a short section in `README.md`.

---

## 1. What the system is

A web app that lets singers at a karaoke night search a shared song library on their phone, request a song, and watch the rotation queue. The host (the venue operator) runs a dashboard to accept requests, order the queue, mark songs sung, and manage polls, messages, and history.

Key facts:

- **Runtime:** Node.js (Express 5) in one process. No PHP, no SQL database.
- **Storage:** plain JSON files on disk. The song library is one file (`songs.json`, about 96,000 songs). Each host's data lives in `hosts/<account-id>/` (queue, history, venues, polls, suggestions, comments). Logins are in `accounts.json`. Mail settings are in `server-email.json`.
- **Front end:** four plain HTML pages with inline JavaScript and Tailwind loaded from a CDN. No build step. Pages: `index.html` (singer song book), `queue.html` (singer queue view), `admin.html` (host dashboard, about 2,850 lines), `setup.html` (first-run wizard).
- **Multi-tenant:** one owner account (the company), plus host accounts the owner creates, plus optional managers. Each host sees only their own venues and queue. The song library is shared.
- **Deployment:** `install.sh` (Ubuntu/Debian) copies files to `/opt/karaoke-system`, installs a systemd service called `karaoke`, and can set up nginx, UFW, and a Let's Encrypt certificate (`install.sh setup-web`).
- **Size:** `server.js` is 2,632 lines in one file. Front-end pages total about 4,460 lines.

## 2. How the pieces fit

```
Singer phone ──HTTPS──> nginx (80/443, optional)
                           │ proxy to 127.0.0.1:12345
                           ▼
                   Node app (server.js, systemd "karaoke")
                    ├── public/*.html          (served as static files)
                    ├── /api/* (public)        singer song search, requests, polls, votes
                    ├── /api/* (admin)         host dashboard, Bearer token from /api/auth
                    ├── /api/admin/* (owner)   songs library, SMTP, footer options, all-hosts messages
                    └── data files: songs.json, accounts.json, server-email.json,
                                    server-settings.json, setup.json, hosts/<id>/*.json
```

Request path for a singer: the page calls `/api/config`, `/api/songs`, `/api/request`. The server picks a venue from `venueId` or `code`, then writes the request to that host's **inbox**. The host accepts it into the **queue** (rotation). Marking a song sung writes a **history** record used by the singer's "My Song History" lookup.

Auth path: `POST /api/auth` checks username and password (scrypt hash), returns a random 32-byte token held in server memory. The dashboard stores that token in `sessionStorage` and sends it as `Authorization: Bearer`. Restarting the server logs everyone out.

### How song search works

The singer search (`GET /api/songs`, `server.js` lines 1477 to 1496) is not fuzzy in the typo-tolerant sense, and it does not use regex or an OR match. The algorithm is:

1. **Clean the query.** Cut it to 100 characters, lowercase it, and strip punctuation (dots, commas, slashes, hyphens, quotes, brackets, and similar symbols; the full list is in `normalizeText`). Split on spaces. Keep at most 5 terms.
2. **Clean each song.** The library's artist and title were cleaned the same way when loaded (`normalizeText`, line 632), so they are stored as lowercase strings with punctuation removed.
3. **Match every term as a substring, with AND.** A song is kept only if each query term appears somewhere in the cleaned title or the cleaned artist. Terms do not need to be in order, and they can match part of a word.
4. **Return the first 100 hits** in the order they sit in `songs.json`. There is no relevance score and no sort.

I ran this exact logic on sample data to confirm the behavior:

| Query | Result | What it means |
|---|---|---|
| `queen rhapsody` and `rhapsody queen` | Both find "Bohemian Rhapsody" | Word order does not matter. |
| `bring` or `ring` | Both find "Bring Me to Life" | Partial words match, so `ring` finds `bring`. Results are not ranked by word boundary. |
| `ac/dc` or `acdc` | Both find "AC/DC" | Punctuation is ignored on both sides. |
| `bohemian rapsody` (typo) | No result | No typo tolerance. |
| `celine` | No result | Accents are not folded. "Céline" needs the accent typed. |
| `believing` | No result | Only the exact stem matches. |

So the answer to "regex with an OR per word?" is no. It is closer to: split into words, require all of them as substrings, and clean punctuation and case on both sides.

Other search code, for context:
- **Host dashboard search** (`GET /api/songs/manage`, owner only) uses the same cleaning, one term, substring match.
- **Import duplicate check** is the only place with real fuzzy matching. `levenshtein()` (line 2233) computes edit distance, and `titlesClose()` (line 2247) accepts titles within 2 edits or where one contains the other. It is used to flag "possible" duplicates in a monthly CSV import, not for searching.
- **Accent folding (`foldText`)** exists and is used for duplicate checks, but the search path does not call it. That is the gap behind the `celine` row above.

## 3. What is done well

These were checked by reading the code and, where noted, by running a copy of the server (see section 5).

- **Password storage:** scrypt with a per-password random salt. Login always runs a hash check, even for unknown usernames, so response time does not reveal which usernames exist. Verified: a wrong password and an unknown token both return 401.
- **Server-side permission checks:** the song library endpoints, Server Email, footer options, and role changes check the caller's role on the server, not just in the UI. Verified: a host gets 403 on `/api/admin/all-messages`.
- **Output escaping:** the dashboard and singer pages escape user text with `escapeHTML` before inserting it into HTML. The earlier stored-XSS bug (singer name executing in the admin's browser) was fixed by using `data-*` attributes. I sampled about 15 render sites across the four pages and found no unescaped user text. Venue colors are validated as hex on the server.
- **No CSRF surface:** the admin API uses a bearer token in a header, not a cookie, so cross-site form posts cannot use it.
- **Upload safety:** logo files are checked by magic bytes, saved under generated names, and served with `Content-Security-Policy: default-src 'none'; sandbox` and `nosniff`.
- **CSV safety:** exported cells beginning with `= + - @ | %` are prefixed with an apostrophe to block spreadsheet formula injection.
- **Input limits:** names, songs, venues, and search queries are length-capped. Song search is bounded. CSV imports have row caps.
- **Writes are atomic per file:** `saveJson` writes a temp file and renames it. Writes are synchronous, so Node's single thread cannot interleave two writes to the same file.
- **Installer:** `npm install --ignore-scripts`, `.env` set to mode 600, owner password generated when none is given, SSH port asked before UFW is enabled, domain name validated before it goes into nginx config.
- **Rate limits:** login and owner creation 20 attempts per 15 minutes per IP; public writes 60 per minute per IP. Trust proxy is limited to loopback, so a client cannot fake its IP through `X-Forwarded-For`.

## 4. Findings

Severity meaning: **High** = fix before the system serves other businesses or the public. **Medium** = fix in the next round. **Low** = cleanup. Each finding has a file and line reference so it can be found again.

### High

**H1. Requests and suggestions with an unknown venue go to the owner's inbox.**
`resolvePublicHost()` in `server.js` (lines 527 to 548) falls back to the owner's active venue whenever `venueId` or `code` is missing, unknown, or belongs to a deleted venue. So a singer who scans an old QR code for a deleted venue, or types a wrong code, has their request routed into the owner's inbox. The host never sees it, and the owner sees a venue name they did not expect.
*Verified:* on a test copy, a request with a made-up `venueId` and a request with an unknown `code` both landed in the owner's inbox. A suggestion with a made-up `venueId` was filed under the owner's venue.
*Fix:* when a `venueId` or `code` is given but does not match, return a clear error. Keep the owner fallback only for requests that send neither value (old links).

**H2. Outdated mail library with known advisories.**
`npm audit --omit=dev` reports `nodemailer` 6.10.1 (range `<=10.1.3`) at high severity, with about 17 linked advisories. Most concern the address parser (denial of service on crafted addresses), a raw-message option that can read local files or make requests, and TLS handling in the OAuth2 path. The app uses plain username and password SMTP and never passes the raw or OAuth2 options, so practical exposure is lower than the list suggests. Still, the fix is a major version bump to 10.x. There is no `package-lock.json` in the repo, so dependency versions are not pinned.
*Fix:* upgrade `nodemailer`, run the email test flow, commit a lock file.

**H3. Home PC as the production server.**
The app listens on port 12345 over plain HTTP. By default it binds to all interfaces (`BIND_HOST=0.0.0.0`). If the home router forwards a port to the PC, the PC and the home network behind it are reachable from the internet. Admin tokens and host data live on that machine. Buddy confirmed (2026-12-01) that the host is a Linux server at home, not a Windows PC as first thought. `install.sh` supports Ubuntu and Debian, so the distro and version still need confirming.
*Fix:* decision needed (see the cleanup plan, section on decisions). Options: a small hosted Linux server, or the home PC kept off the public internet with only nginx and HTTPS exposed and the machine dedicated to this job.

### Medium

**M1. Owner password stays in plain text in `.env`.**
`install.sh` writes `OWNER_PASSWORD=` into `/opt/karaoke-system/.env` (line 326). The server reads it only when it creates the first owner account, but the value stays in the file forever. Anyone who can read that file has the owner login.
*Fix:* after the first boot, delete `OWNER_PASSWORD` from `.env` and say so in the install summary.

**M2. Owner creation is open until the setup wizard is finished.**
Until an owner exists, `POST /api/setup/owner` accepts anyone who can reach the port. The installer closes this for non-interactive installs by generating a password. An interactive install that leaves the owner blank, or any install reached before the wizard runs, leaves the window open. On a home network, anyone on the Wi-Fi can reach it.
*Fix:* generate the owner during install whenever the install is done by an operator. Or require the wizard to be opened from the local machine only.

**M3. Admin sessions never expire and the token sits in browser storage.**
Tokens live in server memory with no idle timeout. The dashboard keeps the token in `sessionStorage`, where any script on the page can read it. The strict Content Security Policy that would limit that is not set, because the pages use inline scripts and a CDN. Escaping is consistent today, so the risk is a future bug, not a current one.
*Fix:* idle timeout (for example 8 to 12 hours) and sign-out on password reset. Longer term: move inline scripts into files and add a CSP.

**M4. Password minimum is 6 characters.**
Owner and host passwords need only 6 characters, with no complexity or breach check. Per-IP rate limiting does not stop a distributed guessing attempt.
*Fix:* raise the minimum to 10 or more, and consider a per-account lockout after repeated failures.

**M5. Singer personal data is stored with no retention rule.**
Song suggestions and comments store the singer's name, email address, and phone number. Singer history stores names and initials indefinitely. The public "My Song History" lookup returns a singer's full history to anyone who types their name and two initials. Hosts can hide a singer, but that is opt-in. There is no privacy notice on the singer pages and no way to delete one person's data except by deleting messages one at a time.
*Fix:* decide on a retention period, add a short privacy notice to the singer pages, make the public history lookup opt-in per venue, and add a delete-my-data path.

**M6. Error responses expose internal messages.**
The global error handler (`server.js` line 2618) returns `err.message` to the client. Several routes read `req.body.x` without checking that a JSON body was sent. In Express 5 that makes `req.body` undefined, so the request fails with an internal message.
*Verified:* a POST to `/api/polls/vote` without a JSON body returned `Cannot read properties of undefined (reading 'venueId')`.
*Fix:* return generic messages for unexpected errors, log the detail on the server, and guard `req.body` in one place.

**M7. Public read endpoints are not rate limited.**
`/api/config`, `/api/settings`, `/api/rotation`, `/api/polls` (GET), and `/api/my-history` have no limiter. Only writes and song search have one. The history lookup is the most sensitive: a script can walk through name and initial combinations quickly.
*Fix:* add the public limiter to these, and limit `/api/my-history` more tightly.

**M8. The five-song cap is easy to get around.**
The cap is keyed on the name and initials the singer types. A singer who changes their name or initials gets a fresh allowance. Since no account or device identity is involved, the cap only stops careless repeats.
*Fix:* key the cap on a per-browser cookie, the same approach used for poll votes, and keep the server-side check.

**M9. The systemd service has no hardening.**
`karaoke.service` runs the app as the `karaoke` user, but `/opt/karaoke-system` is owned by that same user, so the app can rewrite its own code. No `NoNewPrivileges`, `ProtectSystem`, or `PrivateTmp` is set.
*Fix:* add those options and limit writes to the data paths.

**M10. Data durability relies on the operator.**
Each host's data is spread across several files that are saved one after another, not together. A crash between two saves can leave them out of step. Nothing backs up `songs.json`, `accounts.json`, `hosts/`, or `server-email.json` automatically. `install.sh` backs up code only, by design. Every singer request also causes four synchronous file writes.
*Fix:* a nightly backup job with a tested restore, and later a real database (see the cleanup plan).

### Low

- **L1. Deleted venue codes stay reserved.** `allVenueCodes()` does not skip deleted venues, so their codes are never reused. Harmless, but surprising.
- **L2. Logo files are orphaned when a host is deleted.** `DELETE /api/admin/hosts/:id` removes the host folder but not the venue logos in `public/uploads/`.
- **L3. Singer edit limit is 10 but singer add limit is 4.** `/api/queue/:id/edit` allows up to 10 singers. Adding a request allows 4.
- **L4. Duplicate `escapeHTML` helpers** exist in `index.html`, `queue.html`, `admin.html`, and a differently named helper in `setup.html`. They work, but a fix to one will not reach the others.
- **L5. Dead code.** `diskStorage` in `server.js` is defined and never used.
- **L6. Header comment says v3.0** while the constant says `VERSION = '3.6'`.
- **L7. `.gitignore` does not list `server-settings.json`.** It holds only footer switches, so it is not secret, but it is runtime data and belongs in the ignore list.
- **L8. Venue name used as an object key.** Song history counts venues by name (`song.venues[h.venueName]`). A venue named `__proto__` would misbehave. Use the venue id instead.
- **L9. Unpinned third-party scripts.** `index.html`, `queue.html`, `admin.html`, and `setup.html` load Tailwind from `cdn.tailwindcss.com` (the browser build meant for development) and `qrcodejs` from cdnjs with no integrity hash. A CDN change or compromise runs code in the admin's browser.
- **L10. Installer is Ubuntu and Debian only, and runs NodeSource's `curl | bash`.** This is the normal way to install Node on those systems, but it trusts that script.
- **L11. Inline `onclick` handlers still build JavaScript strings from data.** About 15 buttons in `admin.html` (for example line 1799, `onclick="addSuggestionToLibrary('${s.id}' ...)"`, and lines 1862 to 1863 for comments) put ids inside single-quoted JavaScript strings. Today those ids are generated by the server (letters, base-36 timestamps, hex), so they cannot carry a quote character and this is not exploitable. But it is the exact pattern behind the earlier critical XSS, and a future id format change could reopen it. Switch these to `data-*` attributes like the rest of the dashboard.

- **L12. Song search ignores accents, ranks nothing, and has no typo tolerance.** Searching "celine" misses "Céline Dion" because the search path skips the accent folding that the duplicate check already uses (`foldText`). Results come back in library file order, so a common word can push the wanted song past the 100-result cap. Fix: call `foldText` in the search path, sort by match quality (exact word, then word start, then substring), and add a conservative typo rule for terms of 5 or more characters. Test with the table in the search section above.

### Business and scope questions (not code defects)

- **AI features (resolved as roadmap):** "with AI" in the brief meant an AI review of the code, not a feature. The owner's longer-term idea is an LLM that lets singers or hosts ask free-form questions to find songs or content. That is a roadmap item, not current scope. The code has no AI feature today.
- **Song library licensing (open):** the library is about 96,000 songs loaded from a CSV. Whether the license covers reselling the system to other karaoke companies is pending. The owner is checking with the library's source and will report back. This matters more than any code finding.
- **Who maintains it (resolved):** Buddy will manage the system after this review. Support and backup duties come with that.
- **Name:** "Turn It Up Entertainment" is the planned company name. Domain and branding are not in the code.

## 5. What was checked and how

- **Read in full:** `server.js`, `README.md`, `AUDIT.md`, `CHANGES.md` (headings and recent entries), `install.sh`, `karaoke.service`, `karaoke.nginx`, `.env.example`, `.gitignore`, `package.json`.
- **Searched across the four HTML pages:** every place user text is written into HTML, every use of `innerHTML`, `document.write`, `sessionStorage`, `localStorage`, and every external script.
- **Syntax:** `node --check server.js` passes.
- **Dependencies:** `npm install --ignore-scripts --omit=dev` in a scratch copy, then `npm audit --omit=dev` (result in H2).
- **Runtime probe:** a copy of the server was started on `127.0.0.1` in a scratch folder (not the repo, not the live server). The probe covered owner login, host creation, venue routing (H1), host access to owner-only endpoints, wrong password, fake token, a 5,000-character search, and a non-JSON POST (M6). Results are quoted in the findings above. The scratch copy was stopped afterward.
- **Not checked:** the live deployment at the home PC (no access or permission to test it); the 60-check test suite described in `AUDIT.md` (it is not in the repo, see the audit review); mobile layout; browser behavior across devices; the nginx and certbot setup on a real domain.

## 6. Strengths in short

The code is careful for a semi-technical author. The security work in `AUDIT.md` is real: most fixes are present in the code, and the ones I spot-checked are correct. Multi-tenant separation is enforced on the server. The main problems are operational (where it runs, backups, the owner password in `.env`), one routing bug (H1), and one outdated dependency (H2).

See [cleanup-plan.md](cleanup-plan.md) for the prioritized plan and [audit-review.md](audit-review.md) for a second look at `AUDIT.md`.
