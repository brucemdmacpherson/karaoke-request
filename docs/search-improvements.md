# Song Search: Improvements and the LLM Question

Written for: the technical reviewer and Buddy. This note follows up on finding L12 and item 3.10 in the plan. It covers what to improve in the current search, whether an LLM is worth using, and a suggested implementation. The prototype is in [search-prototype.js](search-prototype.js). It was run only on sample data and a synthetic library, not on the real 96,000-song file.

Review date: 2026-12-01.

---

## 1. Short answer

- **Yes, the search can be better, and it does not need an LLM.** The current search is already decent: word order does not matter, punctuation is ignored, and partial words match. Its three real gaps are accents, typos, and ranking. Each has a plain, cheap fix.
- **An LLM for typo fixing is overkill.** It adds delay and cost on every keystroke-driven search, and a deterministic fuzzy match handles the same typos in tens of milliseconds.
- **An LLM is worth considering only for a different job:** questions the search cannot express at all ("rock songs from the 80s with a female lead", "something for a birthday"). That is roadmap item 4.7, and it should wait for real demand.
- **Before any of that, measure.** Log what singers type when the search returns nothing. That costs almost nothing and shows which problem actually happens most. The feedback Buddy gets is positive, which is a good sign; the log will show where it is not.

## 2. Current behavior (for reference)

From the technical review, "How song search works":

1. Clean the query: lowercase, strip punctuation, split into words, keep at most 5.
2. Keep a song only if every query word is a substring of its cleaned artist or title.
3. Return the first 100 matches in file order.

Gaps, with the sample results from the review:

| Query | Today | Problem |
|---|---|---|
| `celine` | No result | Accents not folded |
| `bohemian rapsody` | No result | No typo tolerance |
| `ring` | Matches "Bring Me to Life" as a substring, with no ranking to put "Ring of Fire" first | Substring match ranks nothing |
| Common word in a large library | Good match can fall past the 100-result cap | No ranking, only file order |

## 3. Recommended improvements (no LLM)

Ranked by value for the effort.

**1. Log zero-result and slow searches (S).** Store the query text, the time, and the count, with no singer name or IP. Review it each month. This is the cheapest way to decide what to fix next.

**2. Accent folding in the search path (S).** The duplicate check already uses `foldText`. Calling it in the search path fixes `celine`. Low risk.

**3. Ranking by match quality (S to M).** Order results: exact word match first, then word-start match, then substring, then fuzzy. Within those, prefer songs where all words matched. This fixes the `ring` case and makes the 100-result cap safe.

**4. Typo tolerance by edit distance (S to M).** For words of 4 or more characters, accept a vocabulary word within 1 edit (2 edits for 7 or more characters). Match against a vocabulary of distinct words, not every song. This fixes `rapsody`, `romace`, `whitny`. The typo rule only runs when a word has no exact or prefix hit, so normal searches stay fast.

**5. Ignore common filler words (S).** Words like "the", "a", "of", "and", "i" can match almost any song. Dropping them from the AND requirement (when something else remains) avoids zero results for queries like "the rhapsody". Small gain, easy to test.

**6. Optional: a "did you mean" line when results are thin (S).** If the best result is a fuzzy match, show "Showing results for ..." or "Did you mean ...". This sets expectations without a model.

## 4. Prototype results

[search-prototype.js](search-prototype.js) implements items 2, 3, 4, and 5 in about 150 lines, with no dependency. It was run on 12 sample songs:

| Query | Top result |
|---|---|
| `queen rhapsody` / `rhapsody queen` | Queen, Bohemian Rhapsody |
| `bohemian rapsody` (typo) | Queen, Bohemian Rhapsody |
| `celine` (no accent) | Céline Dion, My Heart Will Go On |
| `ring` | Johnny Cash, Ring of Fire (ranked above Bring Me to Life) |
| `bring` | Bon Jovi, Bring Me to Life |
| `ac/dc` | AC/DC, Back in Black |
| `believing` | Journey, Don't Stop Believin' (fuzzy) |
| `whitny houston` (typo) | Whitney Houston, I Wanna Dance with Somebody |
| `bad romace` (typo) | Lady Gaga, Bad Romance |

**Speed on a synthetic library** (96,000 songs, 67,500 distinct words, random text, so a rough guess at real data):

| Step | Time |
|---|---|
| Build the index (once, at startup or after a library change) | about 0.5 to 0.9 seconds |
| Normal query | 10 to 100 ms |
| Worst case: typo query with no exact hits | about 300 ms |

300 ms in the worst case is acceptable for a singer search. If it becomes a problem, group the vocabulary by length, which cuts the typo scan by roughly half, or cache results for repeated queries.

**Caveat:** the synthetic words are random, so real-world timings will differ. Measure on the real `songs.json` before shipping.

## 5. The LLM question

**What an LLM would add:** it can read a messy guess ("that song from the movie with the boat and the ice", "sad Bee Gees song") and map it to a title. It can also answer questions the search cannot express at all.

**Cost in processing and money:**
- A small hosted model takes roughly half a second to a few seconds per request, depending on the model and the network. Every search would wait for it, or the search would need a fallback path.
- Each call costs a fraction of a cent. The exact figure depends on the provider's current pricing, which should be checked before any decision. Volume is what matters: a busy night at one venue can run hundreds of searches, and many venues would multiply that.
- A model running on the home server instead would need a GPU or a lot of CPU, which is far more hardware than this app uses today (the whole server is a small Node process).
- Each search would also send the singer's query to an outside company. That is minor for song names, but it is a new data flow that the privacy notice would need to describe.

**Where it is overkill:** typos, accents, and word order. A deterministic fuzzy match handles them in milliseconds for nothing. Asking a model to fix "rapsody" is like using a crane to hang a picture.

**Where it could help:** intent and vague descriptions. Those are real use cases, but they are a different product feature, not a better search box.

**Is it a waste of geek time?** For search quality alone, yes. The items in section 3 cover the common failures. For the intent feature, it is a reasonable project, but it should wait until the zero-result log shows singers asking for things the search cannot do.

**Verdict:** no LLM in the search path now. Build items 1 to 5. Revisit the LLM only for the intent feature, and only after two things are true: the zero-result log shows real demand, and the license question for the song library is closed.

**If the LLM is built later, keep it as a fallback, not the default:**
- Run the deterministic search first. Call the model only when the result count is zero or the best score is low.
- Give the model the candidate list from the search, not the whole library, and have it pick from those. That keeps answers grounded in songs that exist and keeps the prompt small.
- Cache answers for repeated queries.
- Set a monthly spending cap and log the count per venue.
- Describe it in the privacy notice.

## 6. Suggested implementation (for the improvements in section 3)

**Where it fits in the code:** replace the body of `GET /api/songs` (`server.js` 1477 to 1496) with a call to a search module. The current code is small, so the change is contained.

**Steps:**

1. **Index at load and on change.** Build the index once when `songs.json` loads, and rebuild it whenever the library changes. The library changes in these places: `/api/upload`, `/api/songs/:index/edit`, `/api/songs/:index/delete`, `/api/songs/add`, `/api/songs/import-confirm`, `/api/admin/suggestions/:id/add-to-library`, and `/api/setup/songs`. Put the rebuild in one helper and call it from each. Missing one of these would return stale results.
2. **Fold once.** Store the folded artist, title, and word set on each song, as the current code already does for `na` and `nt`.
3. **Score per word, then combine.** Use the scoring in `docs/search-prototype.js`. Keep the rule that every word must match, with a fallback to any-word matching if nothing matches, ranked lower.
4. **Log zero-result queries.** Append one line per zero-result query to a log file, with no singer name, IP, or venue id beyond what is needed. Rotate it monthly.
5. **Tests.** Turn the sample table in section 4 into a test file. Each row is a test: query in, expected top result out. Add a timing check that fails if a normal query takes more than 100 ms on a generated 96,000-song library.
6. **Rollout.** Ship behind a single setting (`SEARCH_MODE=legacy|scored`), run both for a week, and compare the zero-result log and the number of times singers retype a query. Remove the legacy path after that.

**What not to change:** keep the API response shape (`{ total, items: [{ artist, title }] }`) so the singer page and the dashboard need no changes.

**Effort:** about 1 to 2 days for one careful person, including tests and the log. The zero-result log alone is under an hour.

## 7. Open points

- Confirm the real vocabulary size and worst-case timing on the actual `songs.json` before setting a performance target.
- Decide how long zero-result logs are kept, and mention them in the privacy notice (plan item 3.4). They are query text, which can contain names.
- Decide whether "did you mean" is wanted at all. Buddy's feedback so far is positive, so the change should be measured, not assumed.
