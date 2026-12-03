# Working together: Buddy (Muse) and Ken (Claude Code)

Written for: Buddy and Muse, and for Ken and Claude Code. All four change this repo, often on the same day.

## Do our changes conflict?

Usually not. Branches keep the work apart while it is in progress. Git only stops at a **conflict** when two branches change **the same lines of the same file**, and that only shows up when the branches are merged. Git does not prevent conflicts. It finds them at merge time, and a person or agent then picks the right lines.

Who touches what:

| Area | Mostly changed by |
|---|---|
| `public/player/`, `public/admin.html`, the flow and look | Buddy (Muse) |
| `server.js` fixes, `tests/`, `docs/` | Ken (Claude Code), from the cleanup plan |

The files **both** sides change on almost every release are where conflicts happen:

- The version number: `server.js` (`const VERSION`), `package.json`, `package-lock.json`, `install.sh` (header and `VERSION=`), and the title line of `README.md`.
- The top of `CHANGES.md`.

That is exactly what happened on 2026-12-03. Buddy's PR #12 and the `fixes-phase1` branch were both called v3.9.8. The fix was to merge `main` into `fixes-phase1` and renumber the phase 1 release v3.9.9.

## The routine (both sides)

1. **Start new work from the latest `main`:**
   ```
   git checkout main
   git pull
   git checkout -b feature-short-name
   ```
2. **Never push straight to `main`.** Push the branch and open a pull request (PR) on GitHub.
3. **Before you open or merge a PR, bring in the latest `main`, and test:**
   ```
   git fetch origin
   git merge origin/main
   npm ci
   npm test
   ```
   If git reports a conflict, fix it on the branch, not on `main`. For version lines, see rule 4. `npm test` must show 0 failures before the merge.
4. **Version numbers:** look at the top of `CHANGES.md` on the latest `main` and take the **next** patch number. If someone else took it in the meantime, renumber yours when you merge `main` in.
5. **Merge one PR at a time.** After a PR is merged, the other open branch merges `main` in again (step 3) before it is merged.
6. **Keep the tests.** Do not delete, skip or weaken anything in `tests/` to make `npm test` pass. If a test fails after your change, either your change broke something, or the test needs updating because the behavior changed on purpose. In the second case, say so in the commit message.
7. **Node 20 or newer** is required (the mail library needs it).
8. **Leave these alone unless that is the task:** the `KARAOKE_PORT` and `KARAOKE_ADMIN_IDLE_MS` lines in `server.js` (the tests use them), `tests/helpers/`, and `public/player/lib/xmlwrite.js` (it has its own tests).
9. **Record who made each change** (see "Who edits these files" in [README.md](README.md)): `YYYY-MM-DD | person | harness | model | what changed`, in the commit message or the file.
10. **Never commit runtime data:** `songs.json`, `accounts.json`, `hosts/`, `.env`, `data/`.

## Change log

| Date | Person | Harness | Model | Change |
|---|---|---|---|---|
| 2026-12-03 | Ken | Claude Code | Claude Opus 5.5 | First version, after the v3.9.8 version clash between PR #12 and `fixes-phase1`. |
