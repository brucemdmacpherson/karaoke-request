# Docs

Start with the latest Buddy review for release findings and recommendations. The technical review and cleanup plan cover the wider system.

| File | What it is | Read it if you are |
|---|---|---|
| [2026-12-11-handoff.md](2026-12-11-handoff.md) | Which security-roadmap items landed on main, which are on branch `security-roadmap` for Buddy to cherry-pick, and a paste-ready note. | Starting a session, or handing work to Buddy. Read this before the Dec 10 status. |
| [status-2026-12-10.md](status-2026-12-10.md) | Which review findings are fixed on current main, what is still open, whether the public site is ready, and the security roadmap. Includes paste-ready next steps. | Starting a session, or deciding what to build next. Read the Dec 11 handoff first. |
| [v3.9.67-buddy-handoff.md](v3.9.67-buddy-handoff.md) | Paste-ready fix order and acceptance checks for Buddy and Muse. Those items shipped in v3.9.69. | Tracing that review. Do not treat it as open work. |
| [v3.9.67-buddy-review.md](v3.9.67-buddy-review.md) | Review of v3.9.61–v3.9.67 with priorities and verification for Buddy. | Preparing the next release or rehearsing a show. |
| [v3.9.60-buddy-review.md](v3.9.60-buddy-review.md) | Review of history, track loading, filler transitions and the two track pickers. | Checking regressions from the previous review. |
| [v3.9.56-buddy-review.md](v3.9.56-buddy-review.md) | Review of the browser player through v3.9.56. | Tracing earlier player and history findings. |
| [technical-review.md](technical-review.md) | What the system is, how it fits together, what is done well, and the risks (High, Medium, Low) with file and line references. | Anyone who wants to understand the system or its risks. |
| [audit-review.md](audit-review.md) | A second look at `AUDIT.md`: which claims hold, which need correcting, and what the audit missed. | Anyone who will keep `AUDIT.md` current. |
| [search-improvements.md](search-improvements.md) | Song search: what to improve without an LLM, the LLM evaluation, and an implementation plan. The prototype is [search-prototype.js](search-prototype.js). | Anyone deciding on search or the LLM idea. |
| [cleanup-plan.md](cleanup-plan.md) | Decisions to make first, then the MoSCoW plan in phases, a working agreement, and the open questions. | Whoever sets the order of work. |
| [v3.9-review.md](v3.9-review.md) | Follow-up review of v3.7 to v3.9.6 (the browser karaoke player): what is good, a confirmed `database.xml` write-back bug with the fix, the Spotify terms question, and which first-review items were open on that date. The "still open" table is stale; see the status check. | Tracing that review. |
| [creator-v0.8.11-review.md](creator-v0.8.11-review.md) | End-to-end review of the standalone Creator at v0.8.11. The findings were fixed in v0.8.12. | Tracing that review. Do not treat it as open work. |
| [docker.md](docker.md) | How the Docker setup is built, why each decision was made, what it means for data and security, and its known limits. | Anyone who wants to run the app without installing it on the host. |

Related files outside this folder:

- `AUDIT.md`: the security record from the author (kept in place; the README and installer refer to it).
- `CHANGES.md`: the version history for each release.
- `README.md`: install and operating guide for the owner and hosts.

Finding IDs (H1, M3, L11 and so on) appear in the technical review and are reused in the plan and the audit review, so each item can be tracked across all three.

## Who edits these files (read this before you change anything)

Several people and AI tools work on this project, and they do not share a memory. Buddy makes the code changes and uses Muse. The reviewer uses Claude Code. Others may join later. Any of them, human or AI, may update the files here. So every change needs a record of who made it, when, and with what. This is for housekeeping and so the history stays understandable later.

**Rules for anyone (person or AI agent) who changes a file in this repo:**

1. **Date every change.** Use the full date, `YYYY-MM-DD`.
2. **Say who or what made it.** Give three things: the person (or "unattended" if no one reviewed it), the agent harness (the tool, for example Claude Code or Muse), and the model (for example Claude Sonnet 5.5). Use "none" for the harness and model if a person typed it by hand.
3. **Put the note in the file you changed.** For a review or plan document, add a line near the top or in a short "Change log" section at the bottom. For `CHANGES.md` and `AUDIT.md`, add it to the entry for that change. For code, put it in the commit message.
4. **Use this format** so it is easy to scan:

   `YYYY-MM-DD | person | harness | model | what changed and why`

   Example: `2026-12-03 | Ken | Claude Code | Claude Sonnet 5.5 | Marked resale-only findings as roadmap.`

5. **Read before you edit.** Another party may have changed the file since you last saw it. Check `git log` for the file first, and do not overwrite their notes.
6. **Do not rewrite history.** Add a new dated line instead of editing an old one. If an earlier note was wrong, say so in a new note.
7. **Code changes need Buddy's approval.** Documentation changes can go straight to `main`. Application code changes (`server.js`, `public/`, `install.sh`, and so on) should be agreed with Buddy first and made as small, separate commits, each with a test where possible (see the working agreement in [cleanup-plan.md](cleanup-plan.md)).
8. **AI agents: read this section at the start of a session and follow it.** If your harness has its own notes file (for example a memory or rules file), point it here.

### Change log for this folder

| Date | Person | Harness | Model | Change |
|---|---|---|---|---|
| 2026-12-01 | Ken | Claude Code | Claude (model not recorded) | Added the technical review, audit review, search improvements, and cleanup plan. |
| 2026-12-03 | Ken | Claude Code | Claude (model not recorded) | Added the v3.9 follow-up review. Marked resale-only findings as roadmap (personal use for now). |
| 2026-12-03 | Ken | Claude Code | Claude Sonnet 5.5 | Added this section on who edits these files and how to record changes. |
| 2026-12-03 | Ken | Claude Code | Claude Sonnet 5.5 | Added docker.md describing the first Docker setup and its design decisions. |
| 2026-12-06 | unattended | Codex | GPT-6 | Indexed the Buddy release reviews and added v3.9.67 findings and deployment notes. |
| 2026-12-06 | unattended | Codex | GPT-6 | Indexed the paste-ready implementation handoff for Buddy and Muse. |
| 2026-12-10 | kenmac | Grok Build | Grok 4.7 | Indexed the status check. Marked the closed reviews so they are not picked up as open work. |
| 2026-12-11 | kenmac | Grok Build | Grok 4.7 | Indexed the handoff that splits safe fixes on main from the security-roadmap branch. |
