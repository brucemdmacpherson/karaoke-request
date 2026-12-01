# Second Look at AUDIT.md

Written for: the technical reviewer and Buddy. This file checks the claims in `AUDIT.md` (the v3.1 to v3.6 security record written by Bruce's assistant) against the code at commit `12dc2a8`. `AUDIT.md` itself stays where it is, because `README.md` and `install.sh` refer to it by that name.

Review date: 2026-12-01.

---

## 1. Overall

`AUDIT.md` is careful and honest. It names the attack classes it checked, says which ones do not apply (there is no PHP or SQL here), lists accepted risks, and records a process mistake from v3.2. Most of its fixes are in the code. The items I spot-checked were correct.

Three things need correcting or adding:

1. Some claims are slightly off (line count, the onclick claim, how strong the error handling is).
2. The 60-check live test suite it describes is not in the repository, so none of those results can be re-run.
3. It does not cover a few real issues: request misrouting to the owner (H1), an outdated mail library (H2), the home PC as host (H3), and the owner password left in `.env` (M1). See [technical-review.md](technical-review.md) for the full list.

## 2. Claims checked

| AUDIT.md claim | What the code shows | Verdict |
|---|---|---|
| Stored XSS via `onclick` fixed by `data-*` attributes (v3.1, CRITICAL) | Most dashboard handlers now use `data-*` and `this.dataset`. About 15 handlers still put ids in JS strings (see below). | Mostly fixed. Partly open as a pattern (L11). |
| Logo upload: extension allowlist, magic bytes, generated names, sandbox CSP | `saveLogoFile`, `logoMagicOk`, and the `/uploads` middleware match the description. Mount order is correct. | Confirmed. |
| Login rate limit 20 per 15 minutes; public writes 60 per minute | `authLimiter` and `publicLimiter` in `server.js` (lines 590 and 592) match. | Confirmed for the endpoints they cover. |
| "Public writes are limited" | Public reads are not limited: `/api/config`, `/api/settings`, `/api/rotation`, `/api/polls` GET, `/api/my-history`. | Incomplete (M7). |
| Timing oracle closed with a dummy scrypt check | `DUMMY_HASH` and the always-run check in `/api/auth`. | Confirmed. |
| Logout and password change invalidate tokens | `/api/logout`, and the other-token loop in `change-password`. Probe: a fake token returned 401. | Confirmed. |
| Tokens never expire except on restart | True. | Still open. Accepted in AUDIT, but see M3. |
| Query parser set to `simple` | `app.set('query parser', 'simple')` at line 555. | Confirmed. |
| `verifyPassword` no longer crashes on a bad hash | `try` around `timingSafeEqual`. | Confirmed. |
| `npm install --ignore-scripts` | Present in `install.sh` (lines 391, 461). | Confirmed. |
| `.env` mode 600, `accounts.json` and `server-email.json` 0600 | `chmod` present in `saveJson` and `install.sh`. | Confirmed. |
| SMTP password never sent to the browser | `/api/admin/server-email` returns `hasPassword` only. | Confirmed. |
| CSV formula injection neutralized | `csvCell` in `server.js`, used by both exports. | Confirmed. |
| Song search bounded | Query sliced to 100 characters and 5 terms. Probe: a 5,000-character query returned 200 quickly. | Confirmed. |
| No `eval`, no shell, no `Object.assign` of user data | `grep` over `server.js` found no `eval`, `child_process`, `Function(`, or `Object.assign`. | Confirmed. |
| "Verified clean: the only `${...}` inside `onclick` are server-generated numeric ids" | The ids are server-generated but are strings (for example `s` plus base-36 timestamp plus hex), not numbers. Some are inside quoted JS strings (`admin.html` lines 1799 to 1802, 1862 to 1863). | Safe today, but the description is inaccurate. |
| `server.js` is about 2,400 lines | 2,632 lines. | Minor correction. |
| 60 live checks passed (v3.1), 35 + 37 + 35 + 23 + 25 later | The test harness lived in `/tmp` and was lost. Nothing in the repo runs. `package.json` `test` script is a placeholder that exits with an error. | Cannot be verified. See section 3. |
| Global error handler returns 400 for everything, "cosmetic" | The handler sends `err.message` to the client. A malformed POST shows internal text. | Understated (M6). |
| `ownerAccount()` could crash on an empty account list, but is unreachable | The `/api` gate returns 503 until an owner exists, and the redirect blocks pages. Looks right. | Agree. |
| SMTP host can point at internal addresses (accepted) | Only the owner can set SMTP, so the exposure is limited. | Agree with the acceptance. |
| NodeSource `curl \| bash` and root `npm install` accepted | `install.sh` line 84 and the root install path. | Agree with the acceptance. Listed as L10. |
| Data backups are the operator's job (accepted) | Nothing automates it. | Agree, but this is the biggest operational gap (M10). |
| CVE and attack-class claims in section "The PHP and SQL question" | Not re-checked in this review. They are external facts. The PHP point is correct for this code: no PHP runs. | Not verified here. |
| Process: edits applied one at a time | Good practice; keep it. | Agree. |

## 3. The live test suite

`AUDIT.md` reports 60 checks in v3.1, then 35, 37, 35, 23, and 25 checks in later phases, all passing. The tests were written against a running server with curl or a script, and the v3.3 entry notes that the first harness was lost when `/tmp` was cleaned between sessions.

These results cannot be re-run from the repository. The v3.1 and v3.6 phase scripts should be recovered from wherever they were kept, or rewritten, and committed under a `tests/` folder with `npm test` wired up. This is the first item in the cleanup plan for that reason.

Until then, treat the pass counts as the author's claim, not a result this review could confirm. The review's own probe (see the technical review, section 5) reproduced the owner login, host access, and token checks, but not the full suite.

## 4. Things to add to AUDIT.md

These are not in the audit and should be added to its accepted-risks or fixed list once decided:

- **Request and suggestion misrouting to the owner (H1).** `resolvePublicHost()` falls back to the owner's venue for unknown or deleted venue ids and codes.
- **nodemailer 6.10.1 has known advisories (H2).** `npm audit` reports them. Upgrade path is a major version.
- **Home PC as production host (H3).** Plain HTTP on port 12345, bound to all interfaces by default.
- **Owner password kept in `.env` after first boot (M1).**
- **Owner creation window until the wizard is finished (M2).** The non-interactive install is covered; the interactive path is not.
- **Public history lookup by name and initials, and no rate limit on it (M5, M7).**
- **Singer personal data (email, phone) with no retention rule (M5).**
- **Five-song cap keyed on typed name (M8).**
- **systemd unit without hardening (M9).**
- **No lock file, so dependency versions drift (H2).**

## 5. Process notes

- The v3.2 incident (parallel edits corrupting `server.js`) was caught and recorded. The rule the audit adopts, apply edits one at a time and diff after, is a good one. Add it to a contributor note in `docs/` so it survives the next person.
- The audit mixes two jobs: a record of fixes and a description of the design. Splitting them would make each easier to keep current. The record can stay in `AUDIT.md`. The design notes are now in `docs/technical-review.md`.
- The author's statements about who verified what ("Bruce verified under a test host account") are useful history. Keep them as history, and do not treat them as tests.
