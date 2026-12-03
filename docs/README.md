# Docs

Technical review of the karaoke request system, December 2026. Start with the review, then the plan.

| File | What it is | Read it if you are |
|---|---|---|
| [technical-review.md](technical-review.md) | What the system is, how it fits together, what is done well, and the risks (High, Medium, Low) with file and line references. | Anyone who wants to understand the system or its risks. |
| [audit-review.md](audit-review.md) | A second look at `AUDIT.md`: which claims hold, which need correcting, and what the audit missed. | Anyone who will keep `AUDIT.md` current. |
| [search-improvements.md](search-improvements.md) | Song search: what to improve without an LLM, the LLM evaluation, and an implementation plan. The prototype is [search-prototype.js](search-prototype.js). | Anyone deciding on search or the LLM idea. |
| [cleanup-plan.md](cleanup-plan.md) | Decisions to make first, then the MoSCoW plan in phases, a working agreement, and the open questions. | Whoever sets the order of work. |
| [v3.9-review.md](v3.9-review.md) | Follow-up review of v3.7 to v3.9.6 (the browser karaoke player): what is good, a confirmed `database.xml` write-back bug with the fix, the Spotify terms question, and which first-review items are still open. | Buddy, before using the browser player at a paying show. |

Related files outside this folder:

- `AUDIT.md`: the security record from the author (kept in place; the README and installer refer to it).
- `CHANGES.md`: the version history for each release.
- `README.md`: install and operating guide for the owner and hosts.

Finding IDs (H1, M3, L11 and so on) appear in the technical review and are reused in the plan and the audit review, so each item can be tracked across all three.

No application code was changed in this review. The only changes are the files in this folder and a short section in the main README.
