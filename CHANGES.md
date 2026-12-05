# Karaoke Request System v3.9.56 - Changes (2026-12-05)

Change record: `2026-12-05 | Buddy | Muse | Muse Spark | v3.9.56: Auto start drives filler on its own, preview next-up lines removed, next-track prefetch during playback, and singer history records at track attach.`

## NEW in v3.9.56: Auto start filler, faster track starts, attach-based history

- **Auto start drives filler on its own.** Checking Auto start is now sufficient by itself: filler starts at idle, at boot, and after Stop without anyone pushing Start Filler first. The v3.9.53 protections are unchanged (a failed filler start retries once, then the player goes idle; the next karaoke track is never auto-played when filler is configured).
- **Preview next-up lines removed.** The two "Next up" lines under the player preview window are gone; the queue beside the preview already shows what is next. The current-singer line above the preview and the ticker's next-singers display on the singer screen are unchanged.
- **Next-track prefetch.** While a track plays, the player loads the next queued track in the background through the full load pipeline, and caches resolved file handles, so Play starts fast. Prefetch activity and hits are recorded on the Load Diagnostics page.
- **Singer history records at track attach.** A history entry is created the moment a track is attached to an accepted request (or a track is added for a singer from the library), using the initials the singer or host entered, which are never derived or changed by the player or server. Changing the track later updates the same entry; manually deleting the song from the queue removes the entry; a song that clears organically (sung, rotation advance, queue clear) keeps its entry.

# Karaoke Request System v3.9.55 - Changes (2026-12-04)

Change record: `2026-12-04 | Buddy | Muse | Muse Spark | Delete a singer's whole song history from the dashboard: a confirmed "Delete history" button on the singer detail view, backed by a scoped server delete.`

## NEW in v3.9.55: Delete one singer's song history

- **What Bruce asked for.** The ability to delete a person's song history with a button.
- **Where the button lives.** The dashboard's History modal: open a singer (their detail view, the one listing every song they have sung) and there is now a red **🗑️ Delete history** button under the hide/show privacy button. Clicking it asks for confirmation first, naming the singer and how many entries will go ("Delete ALL song history for Name (IN)? This removes N entries for this singer only. This cannot be undone."), the same confirmed-destructive pattern as Clear All History for polls. Cancelling changes nothing.
- **What it deletes, and what it does not.** The new `POST /api/history/delete-singer` (admin only) removes every entry for that singer (name + initials, the key the history views group by) from the host's history store (`history.json`), and saves, so the deletion persists across reloads and devices. Other singers' history, the queue, Tonight's Rotation, and tonight's sung list are untouched: the per-person history and the global history are the same store, and the delete is scoped strictly to the one singer's entries in it. The singer's hidden-from-public flag is cleared too, so if they sing again they start clean. After deletion the singer disappears from the History list, their public "My Song History" lookup returns nothing, and add-from-history / the remembered pick no longer offer their old songs.
- **Tests.** `tests/delete-singer-history.test.js` boots a throwaway server, seeds two singers' history through the player-sync sung flow, and covers: deleting one singer removes only their entries (the other singer's history, tonight's sung list, and the queue are unchanged), the deletion is on disk in `history.json` and survives a server restart on the same data folder, the remembered pick and the public history lookup no longer offer the deleted singer's songs, a delete with missing name/initials is refused and changes nothing, and the dashboard wiring (button present in the singer detail view, confirmation naming the singer before the request is sent).

# Karaoke Request System v3.9.54 - Changes (2026-12-04)

Change record: `2026-12-04 | Buddy | Muse | Muse Spark | Load diagnostics page with a timestamped load log, warm-up bar that reports real boot progress, and first-load fixes: the prefetch warms the track Play will actually load and Play waits for an in-flight prefetch.`

## NEW in v3.9.54: Load Diagnostics, and a warm-up bar that progresses

- **What Bruce reported.** On v3.9.52 the first track still took a long time to load, and the warm-up loading bar "went from 0 to no bar, it didn't progress."
- **Why the bar never progressed.** The overlay paints from first paint with the fill at 0%, but the only code that moved the bar was `warmUpPlayer`, which `init()` calls LAST, after venue migration, settings, Spotify init, the library load (373k tracks from IndexedDB), and the folder restores. The bar sat at 0% for that whole slow stretch, then the warm-up stages (all fast except the prefetch) flashed by and the overlay lifted. Boot stages now report progress themselves (5% start, 25% library, 45% library loaded, 58% drive ready, 60% warm-up), the warm-up stages run 62% to 100%, and warm-up yields to the browser after each update so the bar paints before the next stage starts.
- **Load Diagnostics.** Every track-load and warm-up stage now appends a timestamped entry (wall clock + elapsed ms) to a ring buffer in localStorage: load requested, drive file read start/end, unzip start/end, inflate start/end (or warm-cache skips), decode start/end, CDG parse, first frame rendered, playback start, plus warm-up stage and prefetch start/end. The new **Load Diagnostics** page (linked next to the CDG Tester and Spotify Tester in the player header, NOT a panel in the player) shows the log, auto-refreshes every second, and has Copy and Clear buttons, so Bruce can capture a real slow load and send the log.
- **First-load fixes found in the code.** (1) The warm-up prefetch picked the first queue item with a trackId, paused or not, wherever `nowPlaying` pointed, while Play loads the `nowPlaying` item or the first unpaused one: a paused head or an advanced pointer meant the pre-read warmed a track nobody was about to play. The prefetch now mirrors Play's pick exactly. (2) A Play arriving while the prefetch was still running (a dashboard command is not blocked by the overlay) found `warmCache` empty and paid the full cold load alongside the prefetch; `loadTrack` now waits for an in-flight prefetch of the same track and uses its cache. What the split between drive read, unzip, and decode is on Bruce's drive cannot be settled from code; the diagnostics log now measures it on a real load.
- **Tests.** `tests/load-diagnostics.test.js` covers the log ring buffer (cap, format, clear), the diagnostics page and its header link, the presence of every required load-stage log event, the prefetch pick mirroring Play, Play waiting for an in-flight prefetch, and boot-stage progress calls in `init`.

# Karaoke Request System v3.9.53 - Changes (2026-12-04)

Change record: `2026-12-04 | Buddy | Muse | Muse Spark | Hotfix: the silence cutover is an end-of-track detector only, so a karaoke track's silent intro can no longer end it after a few seconds.`

## FIXED in v3.9.53: silent intros no longer end karaoke tracks

- **What Bruce reported.** On v3.9.52, karaoke tracks ended after about 2 seconds when the start of the song was silent. Karaoke tracks usually have silence at the beginning, and that silence must never be treated as the end of the song.
- **Root cause.** In `public/player/app.js`, `checkSilenceCutover` measured any sustained silence and passed its location to `onSilenceCutover` as an `endWindow` flag, but a non-end-window call was still allowed to fire whenever more than 20 seconds remained. A silent intro at position 0 therefore satisfied the old mid-track regime and ended the track once the 2.5 second sustained-silence threshold elapsed.
- **The fix.** The cutover now fires only for an eligible silent ending: the current track must already have produced non-silent audio, its decoded duration and playback position must both be known and finite, and the sustained silence must occur inside the final 20 seconds. All silence state (the current silent run, the heard-audio proof, and the track identity) resets when a new track loads. Silence with an unknown, NaN, or zero duration can never fire. Sustained silence in the final 20 seconds after the song has made sound still starts the filler as intended.
- **Tests.** `tests/silence-end-window.test.js` now covers silence at position 0 with the full track remaining, silence with an unknown duration, and an intro-silence -> audio -> end-window-silence sequence that fires only at the end; those three tests fail on the v3.9.52 code. The existing end-window, Auto start off, loud-audio, and brief-gap tests stay green.

## FIXED in v3.9.53: Auto start never autoplays the next karaoke track

- **What Bruce reported.** In the same live test, a track that ended mid-track handed the stage to the next track in the queue instead of starting the filler song. Auto start's only job is to auto-start filler; it must never autoplay the next karaoke track.
- **Root cause.** `onTrackEnded` in `public/player/app.js` kept the long-standing fallback "filler can't start -> play the next singer instead of dead air" for every filler failure: one `startFillerTrack` attempt returning false (a transient Spotify start failure, a filler-track restart failure) was enough to advance the queue, in both the singer-track branch (via `loadTrack`) and the filler-track branch (via `loadNowPlaying`).
- **The fix.** A new `fillerConfigured()` gate (Spotify linked, or a filler folder handle stored): with Auto start on and filler configured, a failed start is retried once and then the player goes idle with the reason on the main line; the queue never advances. The fallback survives only when no filler is configured at all. The Stop button is a track ending too: with Auto start on and filler configured, Stop ends the song through `onTrackEnded` so the filler takes the gap; otherwise Stop keeps its plain meaning.
- **Tests.** `tests/filler-no-advance.test.js` drives the real `onTrackEnded` with a scripted filler start: configured filler starts (queue put), a single failure is retried, a double failure goes idle with the reason and never advances, a filler-track end never hands the stage to a waiting singer, the no-filler-configured fallback still plays the next singer, and Auto start off still advances as before. The configured-failure tests fail on the v3.9.52 code.
- **How Bruce should test it.** Update the server (`sudo ./install.sh`), reload the player tab, and play a karaoke track that begins with several seconds of silence: it should keep playing into the song. Then play a track whose audio ends before its file does: the filler should start over the silent tail near the end.

# Karaoke Request System v3.9.52 - Changes (2026-12-04)

Change record: `2026-12-04 | Buddy | Muse | Muse Spark | Bruce's player batch: auto-start only starts filler over a silent ending (never a karaoke track), Stop clears the lyrics and re-cues the same singer, ticker margins and next-singers fixed, mid-song edits no longer stutter playback, library list shows Album, Prev/Next removed, dashboard cleaned up (no Player library note, U/R Karaoke Track DB rename, Songs Sung at the bottom), volume percentages, Add to Karaoke Track DB, title-only picker prefill with the change-file dialog in the player and Key shown as note names, queue buttons as symbols with a singer edit pencil, player warm-up overlay, and the album in the preview's current-singer line.`

## NEW and FIXED in v3.9.52: the player batch (PRs #58-#74)

- **Auto-start only starts filler (PR #58).** The silence cutover could never fire in the final ~20 seconds of a song, because the old guard reset the silence clock whenever less than 20 seconds remained. The cutover now measures sustained silence inside that end window too, so when a song's audio stops early the filler starts there instead of leaving dead air. Auto music still only ever starts filler, never a karaoke track.
- **Stop clears the lyrics (PR #59).** Stop now wipes the lyrics from the singer display and resets the song to 0 while keeping the track cued, so Play restarts the same singer's song from the top. Pause is unchanged and keeps the lyrics up.
- **Ticker margins (PR #60).** The ticker bar sits at the bottom of the screen with zero top margin and about 10px in from the sides.
- **No more mid-song edit stutter (PR #61).** Saving a track edit during a song used to trigger a full-catalog rebuild and a 373k-track backup upload that stuttered playback. Edits still apply in memory at once, but both pushes now wait until the song finishes (a manual "Back up now" still runs immediately).
- **Library list shows Album (PR #62).** The player library list drops the file-type badge and shows the Album (the LYRX albm field) instead, so versions from different karaoke makers are easy to tell apart.
- **Prev/Next removed (PR #63).** The player's previous/next buttons and the dashboard's Next button are gone. Play already plays the next queued karaoke track when nothing is playing.
- **Dashboard cleanup (PRs #64, #65, #66).** The "Player library and settings" element is removed (library and settings live in the player tab), the "Update / Replace DB" button is renamed "U/R Karaoke Track DB", and Songs Sung moves to the bottom of the dashboard as a fixed-height scroll list showing the last 5, so the window no longer grows all night.
- **Volume percentages (PR #67).** Every volume slider in the player (karaoke volume and both filler volume copies) shows a percentage readout next to it.
- **Spotify playlist size verified, no change needed (PR #68).** The 50-song cap Bruce saw was the Spotify tester's own display limit. The filler already pages the whole playlist through the /items endpoint at 100 per page, so the shuffle covers every song; a test now pins paging past 50 (300 tracks across full pages).
- **Add to Karaoke Track DB (PR #69).** New player buttons add files or a folder from the karaoke drive: file names are parsed (the disc name becomes the Album), one dialog lists every parsed song at once with editable Artist / Title / Album fields, and committing writes through the same path as library edits. Songs already in the database are skipped. Audio-only files are not added to the database; a separate dialog offers to put them in the local filler music folder instead.
- **Picker fixes and Key as note names (PR #70).** The change-file and select-file dialogs prefill their search with the song title only. Changing a song from the player now opens the change-file dialog in the player window instead of routing to the dashboard. The Key column shows note names using the flat table (1=A, 2=Bb, 3=B, 4=C, 5=Db, 6=D, 7=Eb, 8=E, 9=F, 10=Gb, 11=G, 12=Ab); a stored 0 or anything above 12 shows blank.
- **Queue buttons as symbols (PR #71).** The player queue buttons are now symbols (play, pause, change file, up, down, remove, with the words kept as tooltips), and a new pencil button next to Change file edits the singer's name and initials; the initials show in the row and sync to the dashboard.
- **Player warm-up (PR #72).** The player warms up automatically on load behind a full-page overlay (black at 50% opacity, loading bar, player unclickable) that primes the audio and decode paths and pre-loads the first queued track, so the first Play of the night is as fast as the rest. The overlay always lifts when warm-up finishes.
- **Ticker next-singers fixed (PR #73).** The singer display was ignoring the ticker settings the queue broadcast already carried, so "Include the next singers" stopped working even though the setting was on. It now applies them: the ticker stays up with its Ticker Text, the next-singers segment appears only when singers are actually in the queue, there is no "Waiting for songs" placeholder, and the separate Coming up list and Next up line are removed, so queued singers appear nowhere on the singer screen except in the ticker.
- **Album in the preview (PR #74).** The preview window's current-singer line now includes the Album (for example "Alice - Journey - Faithfully (SC10039)") so the host can see which version is playing. That line is not shown on the singer screen.
- **Tests.** Repo suite 95/95 (new tests for the silence end window, stop-clears-lyrics, deferred push while playing, add-tracks parsing, key names, ticker next singers, and Spotify paging past 50). The consolidated Node harness passes 451/451.
- **How Bruce should test it.** Update the server (`sudo ./install.sh`), reload the player tab, and let the warm-up overlay finish. Then: play a song and Stop it (lyrics clear, Play restarts the same singer); edit a track mid-song (no stutter); check the library list shows albums; open the change-file dialog from the player (title-only search, keys as note names); try Add to Karaoke Track DB with a file and a folder (the pickers need this live check in Chrome); watch the ticker with singers queued (names appear in the ticker only); and glance at the preview for the album in the current-singer line.

# Karaoke Request System v3.9.51 - Changes (2026-12-04)

Change record: `2026-12-04 | Buddy | Muse | Muse Spark | Spotify playlist reads use the post-migration /items endpoint: the February 2026 Web API migration retired /playlists/{id}/tracks (403 for Development Mode apps) and moved each entry's track from track to item, so the filler fetch failed and silently fell back to the context play that loops the same two songs.`

## FIXED in v3.9.51: Spotify playlist tracks load again

- **What Bruce reported.** Testing Spotify filler on v3.9.50: the same two songs again (with much faster response times otherwise), and the Spotify tester showed `GET /playlists/31dI32EoCrwZQv7bRwSZBv/tracks?limit=50` answering `403 Forbidden` with a bare `{"error": {"status": 403, "message": "Forbidden"}}` body.
- **Measured root cause: a Spotify platform change, not the link, the scopes, or Premium.** In Spotify's February 2026 Web API migration (enforced for existing apps in March 2026), the playlist contents endpoint was renamed from `GET /playlists/{id}/tracks` to `GET /playlists/{id}/items`; the old path now returns 403 for every Development Mode app regardless of token or scopes, and each entry's track object moved from `track` to `item`. The player still called the old path in both playlist reads in `public/player/lib/spotify.js`, so every playlist fetch failed. In `startSpotifyFiller` that failure is caught and the filler falls back to playing the playlist by its `context_uri`, which is the pre-v3.9.47 behavior that restarts Spotify's fixed shuffled order from the top and bounces between the first two tracks: the v3.9.47 client-side shuffle never ran, because its fetch was the call that 403'd. Liked Songs were unaffected (the `/me/tracks` library endpoint did not move).
- **The fix.** In `public/player/lib/spotify.js`: `getPlaylistTracks` and `getPlaylistTrackUris` now call `/playlists/{id}/items`; a new `trackOf` helper reads an entry's track from `item` or `track`, `getPlaylistTrackUris` uses it, and `getPlaylistTracks` normalizes the returned page (copies `item` onto `track`) so existing readers such as the Spotify tester keep working unchanged. Nothing else about the filler changes: the URIs are still shuffled client-side on every start, and the context play remains only as the fetch-failure fallback.
- **One Spotify rule to know.** Under the migration, the contents endpoint only returns a playlist's items to an account that owns the playlist or is a collaborator on it. A playlist Bruce merely follows will now load as empty (or refuse) even on the new endpoint; the remedy is to copy it into a playlist he owns and use that playlist in the player.
- **Tests.** `tests/spotify-filler-cycle.test.js` updated: paging fixtures now use the `/items` response shape (`item` in place of `track`), the expected request URLs pin `/items`, the skip test covers both shapes, and a new test pins `getPlaylistTracks` normalization. The consolidated Node harness gains a v3.9.51 static section.
- **How Bruce should test it.** Update the server (`sudo ./install.sh`), reload the player tab, and open the Spotify tester: load the playlist and confirm the track list fills in with no 403 in the request log. Then start Spotify filler with that playlist and let it run through several singer gaps: the songs should keep changing instead of alternating the same two. If the tester shows the playlist loading with zero tracks, the playlist is probably one you follow rather than own; copy it into your own playlist in Spotify and select that one in the player.

# Karaoke Request System v3.9.50 - Changes (2026-12-04)

Change record: `2026-12-04 | Buddy | Muse | Muse Spark | History adds belong in Tonight's Rotation and the player queue: the separate server-queue section from v3.9.42 is removed, and entries already in the server's local queue now show inside Tonight's Rotation itself with Send to player and Remove controls.`

## FIXED in v3.9.50: one queue display, Tonight's Rotation

- **What Bruce corrected.** v3.9.42 fixed the phantom queue entry by routing history adds to the player, but it also added a new dashboard section for songs stuck in the server's local queue. Bruce's requirement was simpler: a song added from history goes into Tonight's Rotation and the player queue, and that is the only place it appears. No new section.
- **What did not change.** The v3.9.42 routing stands: with the browser player on, adding from history goes via the player (remembered pick reused when there is one, track picker otherwise, Needs Attention when there is no version), never into a hidden local list. The singer page duplicate check still counts the same lists and now agrees with the one visible queue. `POST /api/queue/:id/send-to-player` and the local-queue remove endpoint are unchanged.
- **The fix.** In `public/admin.html`, `fetchQueue()` (player-mirror branch) now merges any entries in the server's local queue into the rotation list itself: they are appended to the mirrored player queue in the current rotation, flagged `localOrphan`, and rendered as tinted rows inside Tonight's Rotation with a "NOT IN PLAYER YET" badge plus working **Send to player** and **Remove** buttons on the row. The separate section below the rotation (heading, renderer, and its empty-queue special case) is deleted entirely; the dashboard has exactly one queue display. Nothing is stranded: a song stuck from before this fix appears in Tonight's Rotation the next time the dashboard loads, and can be sent to the player or removed right there.
- **Tests.** `tests/phantom-queue.test.js` updated (5 tests): a history add with the player on lands via the player with no local phantom; the singer duplicate check agrees with the visible queue and the song is removable and re-addable; a no-pick history add lands visibly in Needs Attention; a static check that admin.html contains no separate server-queue section and that fetchQueue merges local entries into the rotation list with in-row Send to player / Remove controls; and a pre-existing local-queue entry is part of that single list's data and can be sent to the player or removed. The consolidated Node harness gains a v3.9.50 section.
- **How Bruce should test it.** Update the server, reload the player tab, add a song from history, and confirm it appears in Tonight's Rotation and in the player queue, with no new section anywhere on the dashboard. If you still have a song stuck from before, confirm it now appears inside Tonight's Rotation itself (tinted, marked NOT IN PLAYER YET): tap Send to player to play it or Remove to clear it, and confirm it disappears. On the singer page, confirm the "already in the queue" message only appears when the song is actually visible in Tonight's Rotation.

# Karaoke Request System v3.9.49 - Changes (2026-12-04)

Change record: `2026-12-04 | Buddy | Muse | Muse Spark | Spotify link survives a server update and reload: a failed token refresh no longer wipes the stored tokens, concurrent refreshes share one call, and the player refreshes the link on load.`

## NEW in v3.9.49: Spotify link survives a server update and reload

- **What Bruce reported.** The Spotify client ID stays after a server update, but the link does not work until it is re-linked. (Correction to the original item: the client ID storage was fine and is not moved.)
- **Measured root cause: the link was destroyed at load, not at install.** The tokens live in IndexedDB (`meta` store, `spotifyTokens` / `spotifyProfile`, v3.9.6) and install.sh never touches IndexedDB, so the tokens survive the update itself. What kills them is the first load after it: the stored access token is an hour old by reload time, so it is expired on every reload that matters, and the first Spotify API call at load (`refreshSpotifyPlaylists` in `initSpotify`) refreshes it. Before this fix, `ensureToken` in `public/player/lib/spotify.js` called `saveTokens(null)` on ANY refresh failure: a transient network blip, a Spotify 5xx, or a rate limit deleted the refresh token from IndexedDB, the player showed "not linked", and only a full re-link restored it. Reproduced in Node against the real client: one 500 from the token endpoint wiped the stored tokens and the retry could never succeed. A second, related destroyer: concurrent refreshes (two callers refreshing at once, or the player and the Spotify tester in another tab) POSTed the same refresh token twice; Spotify rotates the refresh token, so the second POST got `invalid_grant` and wiped the fresh tokens the first POST had just saved. Reproduced: two concurrent `ensureToken` calls made 2 token-endpoint calls and left the store empty. The SDK device itself was fine: it re-registers on every filler start (`ensureSpotifyPlayer` / `createSdkPlayer`), but its token callback got an empty string once the tokens were wiped, so the SDK failed with `authentication_error` and the filler could not start.
- **The fix.** In `public/player/lib/spotify.js`: `ensureToken` now shares one in-flight refresh between concurrent callers (one token-endpoint call per expiry, no rotation race), and a failed refresh only clears the stored tokens on a definitive rejection (`invalid_grant`: refresh token revoked/expired, or `invalid_client`: Spotify no longer recognises the client ID). Any other failure keeps the stored tokens, so the next call retries with the same refresh token instead of forcing a re-link. `postToken` now attaches the structured error (`err.status`, `err.error`) so the refresh can tell the two apart. The SDK loader is also shared across wrappers in the page, so two filler starts racing on a reload share one script load instead of each overwriting `window.onSpotifyWebPlaybackSDKReady` and timing the first one out after 15 s. In `public/player/app.js`: `initSpotify` now refreshes the stored tokens up front on load, so the link is actually usable after the reload instead of only looking linked, and it says so in the status line when a refresh fails transiently (the link stays linked and retries on next use). `startSpotifyFiller` retries the profile fetch when the cached profile is missing before the Premium gate refuses, so a load-time profile failure no longer blocks the filler for the session. The client ID storage is unchanged.
- **Tests.** New `tests/spotify-link-restore.test.js` (10 tests: expired token refreshes and keeps the refresh token when Spotify does not rotate; a rotated refresh token is saved; a transient 500 keeps the stored tokens and the retry succeeds; a network error keeps the stored tokens; `invalid_grant` still clears the tokens; `invalid_client` still clears the tokens; concurrent refreshes make one token-endpoint call and keep the fresh tokens; a fresh token needs no refresh; a 401 retries once after a forced refresh; two SDK wrappers starting together share one script load and the SDK gets the refreshed token). The consolidated Node harness gains a v3.9.49 static + runtime section (single-flight refresh, no wipe on transient failure, clear only on `invalid_grant` / `invalid_client`, load-time restore in `initSpotify`, profile retry in `startSpotifyFiller`, shared SDK load).
- **How Bruce should test it.** Link Spotify once (or leave the current link as it is). Run a server update (`sudo ./install.sh`), then reload the player tab. Confirm the Spotify section still shows the linked account (not "not linked") and the filler source is still Spotify. Tap Start filler and confirm Spotify filler music plays with no re-linking, and that the dashboard filler controls still show the linked account and playlists. Leave the tab alone for over an hour (or just reload again the next day) and confirm the filler still starts without re-linking. Only a genuinely revoked Spotify login should now ask for a re-link.
# Karaoke Request System v3.9.48 - Changes (2026-12-04)

Change record: `2026-12-04 | Buddy | Muse | Muse Spark | Spotify filler no longer replays the last second of the previous song at a track change: an unexpected pause is re-checked against the live SDK state before anything resumes.`

## NEW in v3.9.48: no more hearing the end of the last filler song again at the switch

- **What Bruce reported.** When the filler moves to the next track, the tail end of the previous song is audible for about a second before the new song starts.
- **Root cause (measured, not guessed).** The local filler path was measured clean first, so it is not the source: driving the real player in headless Chromium with two distinct sine-tone filler mp3s (440 Hz / 880 Hz, fingerprinted per ScriptProcessorNode output block) showed the old tone's last audible sample before the new track starts in both a visible tab (old tone last audible 11.708 s, new track state at 11.753 s, decode 22 ms) and a hidden tab (old tone last audible 12.286 s, new track at 12.336 s, decode 22 ms), with no overlap and the new track fading in over 6 s. A realistic 4-minute mp3 decodes in ~400-480 ms, so the local switch has at most a short silence gap, never a replayed tail. The tail is on the Spotify path, reproduced in the same browser repro with a fake Spotify SDK player and a stubbed Web API: when the SDK reports a pause on the track that just ended (a stall while the next track buffers, or state lagging a start, which the v3.9.41 skip already assumes can last a couple of seconds), `onSpotifyPlayerState` in `public/player/app.js` resumed at once, and that `resume()` restarts the old track from its paused position, so its last second plays again before the SDK advances to the next song. The repro showed `resume()` called on a pause report at 179/180 s of the old track, and also on a genuine mid-track pause (which is intended and must keep working).
- **The fix.** `onSpotifyPlayerState` no longer resumes on an unexpected pause report. It schedules `scheduleSpotifyResumeCheck()`, which waits 1500 ms (`SPOTIFY_RESUME_CHECK_MS`) and re-reads the SDK's own live state (`getCurrentState()`). When the track has moved on, or is playing again, nothing resumes; only a pause that is still on the same track is resumed, about 1.5 s after the report. One check runs at most (repeat pause reports while one is pending do not stack), an unreadable live state resumes nothing, and a filler stopped meanwhile stays stopped. The waiting-singer branch (auto music off) is unchanged: the singer still takes the stage at once with the filler fading out over 6 s. The local filler path is untouched.
- **Tests.** New `tests/spotify-filler-resume.test.js` (7 tests driving the real extracted handler and helper in a vm with a fake SDK player and controllable timers: the check delay is 1500 ms, the handler no longer resumes at once, a boundary blip resumes nothing once the track has advanced, a genuine mid-track pause still resumes once, repeat reports do not stack a second resume, a filler stopped meanwhile stays stopped, an unreadable live state resumes nothing). The browser boundary repro (fake SDK, real player) passes after the fix: no `resume()` on the blip once the next track is playing, exactly one `resume()` on a genuine mid-track pause. The consolidated Node harness gains a v3.9.48 section (static checks, the new test file, the browser repro).
- **How Bruce should test it.** With the filler source set to Spotify (a playlist picked) and Auto start on: start the filler, let a song play to its end, and listen at the switch. The next song should start without the last second of the previous song playing again first. Repeat over several track changes. Then pause Spotify from another device (or the Spotify app) mid-song and confirm the filler resumes by itself after about a second and a half. With the local folder as the source, let a filler track end and confirm the switch is unchanged (the old track stops, the new one fades in over about 6 seconds).
# Karaoke Request System v3.9.47 - Changes (2026-12-04)

Change record: `2026-12-04 | Buddy | Muse | Muse Spark | Spotify filler cycles the whole playlist: a playlist restart no longer replays the top of one fixed shuffled order, so the filler stops alternating between the same two songs.`

## NEW in v3.9.47: Spotify filler cycles the whole playlist, no more two-song alternation

- **What Bruce reported.** The same two filler songs kept switching back and forth, even though the selected playlist held more than two songs. This is the Spotify playlist filler.
- **Measured root cause (not a guess).** The playlist path played the playlist by its `context_uri`, and Spotify replayed the same fixed shuffled order from the top on every restart (the v3.9.41 entry records this: a plain play "does not reshuffle"). The v3.9.41 skip-past-the-stopped-track guard (`advanceSpotifyFillerIfStale`) then turned that fixed order into a two-track trap. Simulating the v3.9.41 rule exactly as coded, with a 6-track shuffled order [A, B, C, D, E, F] and the singer interrupting one filler track into each gap (the common karaoke case), the heard sequence over 12 gaps is A, B, A, B, A, B, A, B, A, B, A, B: only 2 of 6 tracks, strictly alternating. The same result holds when two filler tracks play per gap (the gap plays A then B, the singer interrupts during B, the restart lands on A again because A is not the stopped-on track, so no skip fires). Two other hypotheses were checked and ruled out in the code: the playlist fetch is not truncated to two tracks, because the playlist path never fetches tracks at all (it hands Spotify a `context_uri`; `getPlaylistTracks` is only called by the Spotify tester page), and the shuffle is not stuck on two tracks (there is no client-side limit of two anywhere; `setShuffle(true)` on every start just re-sets an already-on shuffle, which does not reshuffle the order).
- **The fix.** The playlist path now works like the Liked Songs path already does: on every start it fetches the playlist's track URIs (`getPlaylistTrackUris` in `public/player/lib/spotify.js`, paged at 100 per page so a playlist of any size is fetched whole, skipping items with no playable track) and shuffles them client-side (`shuffleUris`, Fisher-Yates, same as `shuffleArray` in `app.js`), then plays that freshly shuffled URI list. Each restart therefore deals a new order and can land anywhere in the playlist. Simulating the fixed rule the same way (12 gaps, same 6-track playlist, two seeds) hears all 6 tracks with no alternation. The v3.9.41 stale-track guard is unchanged and still runs after every start: it is now the backstop for a reshuffle landing on the stopped-on track again. When the track list cannot be fetched at all, the start falls back to the old context play so the filler still starts; when the playlist is empty, the filler says so ("No tracks found in that Spotify playlist.") instead of starting a context that cannot play. The Liked Songs path is untouched (it already reshuffled on every start), and local-folder filler is untouched.
- **Tests.** New `tests/spotify-filler-cycle.test.js` (8 tests): `getPlaylistTrackUris` pages a 250-track playlist (100/100/50) and returns every URI in order, stops on a short first page, skips unplayable items and returns [] for an empty playlist, rejects when the list cannot be fetched, `getPlaylistTracks` forwards limit and offset, `shuffleUris` returns a fresh permutation of the full list without mutating its input, the client still exposes every call the filler start path uses, and an end-to-end model of the fixed start rule (real `getPlaylistTrackUris` + real `shuffleUris`, 12 singer gaps) hears all 6 tracks of a 6-track playlist with no two-song alternation. The consolidated Node harness gains a v3.9.47 static section (playlist branch fetches, shuffles, and plays the URI list; context play only as a fetch-failure fallback; empty playlist reported; v3.9.41 guard still in place).
- **How Bruce should test it.** Pick a playlist with many songs (ten or more, so the alternation would be obvious) as the Spotify filler source. Start the filler, let a song play, then start a karaoke song (or tap Stop filler and Start filler again) and repeat through several singer gaps. Confirm different songs cycle through across the gaps, and that no two songs keep alternating. Let one gap run long enough for two or three filler songs to play back to back and confirm those are different songs too. Also try a playlist with just two songs and confirm it still just plays those two (there is nothing else to cycle to), and check the Liked Songs source still works as before.
# Karaoke Request System v3.9.46 - Changes (2026-12-04)

Change record: `2026-12-04 | Buddy | Muse | Muse Spark | Filler auto-start is robust to a failed start attempt: the folder pick tries every file, the start retries a failed folder restore, and a failed auto-start says why on the main line.`

## NEW in v3.9.46: filler auto-start survives a failed start attempt

- **What Bruce reported.** Filler music is not autostarting at the end of a song on v3.9.41, even though the v3.9.37 fix (filler mode persisted and restored) is merged.
- **Measured root cause.** The core auto-start path works: measured in headless Chromium driving the real player, onTrackEnded fires at song end (the tick end check while the tab is visible, the SoundTouch pipeline end callback while it is hidden), the filler-mode and auto-music gates pass, and both filler sources start, in 11 shapes (local folder visible/hidden/mid-song toggle/waiting singers/reload with a real DB-saved handle/dashboard-driven, Spotify with a mocked API and SDK, video with and without decoded audio, and a 150 s song with the 90% mark 15 s before the end; the filler started within 0.3 s of the song ending in every shape). What fails is the single attempt: a song end gets exactly one filler start, and when that one attempt fails the room goes silent (or the next singer starts) with the reason visible only in the small filler-status line. Two single-attempt failures were measured. First, the folder pick: `pickFillerFolderFile` returned null on the first `getFile()` failure, so one stale entry (a file deleted, moved, or locked since the folder was enumerated) killed the auto-start whenever the random pick landed on it: 8 nulls in 12 picks with 4 stale entries among 6 files. Second, the folder restore: when the stored folder handle is not attached at load (permission lapsed, or the attach failed transiently at startup) while the mode survived the reload, the song end never retried the restore, so every song end failed the same way with the mode on and auto music on; reproduced in the browser (mode on, auto music on, folder detached, song ends into dead air, main line just "Nothing playing").
- **The fix.** Three changes in `public/player/app.js`, all on the auto-start path. (1) The pick tries every candidate file until one opens (shuffled, so the pick stays random; the no-repeat rule still keeps the file that just played out of the pool), and only returns null when no entry opens at all. (2) `startFillerTrack` retries the folder restore once when a handle is stored but not attached, before the pick, so a song end is not lost to a restore that failed at startup; when there is no stored handle there is nothing to restore and the pick reports that as before. (3) When the filler was wanted at song end but could not start and no singer follows, the main line shows the filler status reason instead of a bare "Nothing playing", so the host can fix it (reconnect the folder in the player settings, link Spotify) instead of wondering why the filler is silent; a following singer replaces the line when it loads. The Spotify path, the gates, and the end detection are untouched. Note: when the stored folder handle is gone entirely (or its permission is still 'prompt'), no code can re-attach it without the host's click; the fix retries the restore and makes the state impossible to miss, it cannot grant the permission itself.
- **Tests.** New `tests/filler-autostart.test.js` (6 tests: the real pick function driven in Node tries every candidate, still honours the no-repeat rule, returns null only when every entry fails or no folder is attached; static checks that the start retries the restore before the pick, and that a failed auto-start puts the reason on the main line). Browser repros against the fixed code: stale entries 8/12 nulls before, 0/12 after; restore retry at song end recovers a folder whose init restore failed (permission 'prompt' twice, then 'granted'); detached folder still cannot start without a re-pick, but the main line now shows the reason; the basic, mid-song, hidden-tab, waiting-singers, reload, dashboard-driven, Spotify, and video repros all still autostart the filler within 0.3 s of the song ending. The consolidated Node harness gains a v3.9.46 static section (pick retries every candidate, restore retry before the pick, reason on the main line).
- **How Bruce should test it.** Turn filler on with auto music on, play a karaoke song to the end, confirm filler starts within a couple of seconds. Then check the failure case: in the player settings, if the filler folder line says "permission needed - click Reconnect", click Reconnect, then play a song to the end and confirm the filler starts. If a song ends and the filler does not start, read the main player line: it now says why (for example "Pick a filler folder in the player settings to use local filler music.") instead of just "Nothing playing".
# Karaoke Request System v3.9.45 - Changes (2026-12-04)

Change record: `2026-12-04 | Buddy | Muse | Muse Spark | Singer display ticker bar has no top border: the gold line above the ticker text is gone on both the singer display and the preview.`

## FIXED in v3.9.45: the gold line above the ticker text is gone

- **What Bruce reported.** A screenshot of the singer display showed a yellowish/gold horizontal line above the ticker text at the bottom of the screen.
- **The cause.** The `#tickerBar` rule in `public/player/singer.html` still carried `border-top: 2px solid #ffd23f`, left over from before the v3.9.40 ticker rework made the bar transparent.
- **The fix.** The top border is removed (`border-top: none`). Nothing else about the ticker changes: the text is still white 24 px on the 48 px bar at the bottom, the background is still transparent, and the seamless scrolling loop and "Singing Now is..." content from v3.9.40 are untouched. The dashboard preview embeds the same page (`singer.html?embed=1`), so the line is gone there too.
- **Tests.** New `tests/ticker-border.test.js` (2 tests: the `#tickerBar` rule has no top border and no gold colour, and the text, size, position, transparency, and scroll animation are unchanged). The consolidated Node harness gains a v3.9.45 static section (no top border on the ticker bar, v3.9.40 ticker behaviour intact).
- **How Bruce should test it.** Open the singer display in its own window and the dashboard preview, start a song with the ticker enabled, and confirm there is no gold/yellow line above the ticker text in either place. The ticker text should scroll along the bottom exactly as before, with the lyrics visible through the ticker area behind it.
# Karaoke Request System v3.9.44 - Changes (2026-12-04)

Change record: `2026-12-04 | Buddy | Muse | Muse Spark | Track durations are filled in from the measured length when a track loads: the player records the decoded audio (or video) duration to the library record and the server backup, so the dashboard Time column fills in without a full re-import.`

## NEW in v3.9.44: Track duration (Time) is determined at load time and saved

- **What Bruce asked.** Is the time of the track being determined and added to the database? Only 11,509 of 373,368 tracks show a duration in the dashboard track picker's Time column; the rest are blank.
- **What the investigation found.** The import path is not the problem: v3.9.17 already reads the XML `duration_ms` into the library record (`durationMs`, -1 when unknown) in `public/player/app.js`, stores it in IndexedDB, keeps it in the server backup (`cleanLibraryBackup` in `server.js`), serves it as `timeMs` from `/library-search`, and the picker shows it as `m:ss` when known (`fmtPickerTime` in `public/admin.html`). The duration is simply not in the XML for most tracks: LYRX only writes `duration_ms` for about 11,500 of the 373,368 tracks, so the other ~362,000 records are -1 through no fault of the import. Nothing was guessed: no duration is invented for a track that has never been measured.
- **The fix.** The player now determines the duration from the media itself the first time a track loads and saves it back, incrementally, with no re-import. When a CDG or audio track finishes loading, the decoded audio buffer's length is the duration; for a video track it is the video element's length once its metadata loads. `recordKnownDuration` in `app.js` (called from `finishLoad` and from the video `loadedmetadata` handler) fills the record in only when its stored duration is unknown, pushes the single value to the server first via a new `pushDuration` call in `public/player/lib/serverlink.js`, and only then marks the local IndexedDB record known, so the local record and the server backup never disagree about whether a duration is known. A failed server report leaves the record unknown, so the next load retries it; a track whose duration is already known is never re-measured, and duplicate in-flight reports for the same track are skipped.
- **The server side.** New endpoint `POST /api/admin/venues/:id/player-backup-duration` (same admin-token auth as the other player endpoints) with body `{ trackId, durationMs }`. It validates the duration (1..86,400,000 ms, a full day at most), fills in only a record whose stored duration is unknown, and answers `{ success, updated, durationMs }`: `updated: false` with the stored value when the server already knows one, so the call is idempotent. Saving the backup bumps its mtime, so the picker's search cache (keyed by mtime) picks the new value up on the next search. No full backup re-upload and no re-import are needed: durations fill in one track at a time, as tracks are played, and survive a lost IndexedDB because they live in the server backup.
- **Tests.** New `tests/track-duration.test.js` (5 tests: `pushDuration` posts trackId and durationMs to the right endpoint with the admin token, reports `updated: false` when the server already knows the duration, and returns `ok: false` without throwing on a server error, a failed fetch, or a 401). The consolidated Node harness gains a v3.9.44 static section (endpoint, `pushDuration`, both load-time call sites, unknown-only guard) and live checks (fill an unknown duration, see it in `library-search` as `timeMs`, second fill is a no-op, bad durations are 400, unknown track and missing backup are 404).
- **How Bruce should test it.** Open the dashboard track picker and search for a track whose Time column is blank. Play that track in the player (any CDG, audio, or video track works). Then search for it in the picker again: the Time column should now show its duration (m:ss). Play a second track that already shows a time and confirm its time does not change. The duration stays saved: quit the player and reopen it, and the Time column still shows it. No re-import is needed, and the import does not need to be re-run.
# Karaoke Request System v3.9.43 - Changes (2026-12-04)

Change record: `2026-12-04 | Buddy | Muse | Muse Spark | Dashboard Play starts the song in about a second: an explicit Play no longer waits out the 6 s filler crossfade before loading, and zipped tracks inflate each entry once instead of twice.`

## NEW in v3.9.43: Dashboard Play starts the song promptly

- **What Bruce reported.** Hitting Play in the dashboard took a very long time to load the song.
- **Where the time went (measured, not guessed).** The Play path is: dashboard Play posts a `resume` command, the player picks it up on its poll (at once via the `player-poll-now` wake when both tabs are in the same browser, otherwise on the next 2 s tick), then `resumePlayback` loads the next singer. Timed in a Node repro driving the real player (`tests/play-speed.test.js`): with filler music playing between songs (the normal show state), Play took **6139 ms** before this fix. Of that, the filler fade-out was **6000 ms**: `resumePlayback` awaited the full `CROSSFADE_MS` crossfade before the song even started loading. The zip load itself was ~110 ms for a 5 MB mp3 + 300 KB cdg (measured with the vendored JSZip), of which ~50 ms was the mp3 and cdg each being inflated twice. The poll (0 ms with the wake, up to 2000 ms without) and the audio decode (~100 ms) were not the bottleneck, so neither was changed.
- **The fix.** An explicit host start now fades the filler out over a new `PLAY_FADE_MS` (1 s) instead of the 6 s crossfade: `resumePlayback` (dashboard Play and the player Play button), the dashboard Next command, the queue Play button, the player Prev/Next buttons, and the Change-file restart all pass `PLAY_FADE_MS` through a new `fadeOutMs` parameter on `loadTrack`/`loadNowPlaying` (a bad-zip skip keeps the same fade for the next song). Automatic transitions are untouched and keep the 6 s crossfade: a song ending into the next singer or filler, and filler ending into the next singer. Separately, the zipped-track load inflates each entry once: the blob URLs for the singer display are built from the same inflated bytes (`new Blob([audioBuf])`) instead of calling `entry.async('blob')` and then `entry.async('arraybuffer')`, which re-inflated each entry (JSZip does not cache). Measured after the fix: Play with filler playing takes **1069 ms** from click to music, and each zip entry is inflated exactly once.
- **Tests.** New `tests/play-speed.test.js` (3 tests): the fade constants separate an explicit Play (1 s) from the automatic crossfade (6 s); a timed repro drives the real player in a vm and asserts Play with filler playing starts the song within 3 s (1069 ms measured; 6139 ms pre-fix, so the same test fails on the old player); and a zipped-track load asserts the mp3 and cdg entries are each inflated exactly once with the blob URLs still produced. The consolidated Node harness gains a v3.9.43 static section (Play fade, single-inflate zip, fade constants on the test hook, plus a runtime run of the new test file).
- **How Bruce should test it.** With filler music playing between songs, hit Play in the dashboard and confirm the song starts within a couple of seconds (about 1 s) instead of after a long silence. Try it for the next singer after a song ends too, and hit Next in the dashboard while filler is playing: same quick start. The automatic crossfade is unchanged: let a song end with singers waiting and Auto start off, and the next singer still comes in over the longer crossfade.
# Karaoke Request System v3.9.42 - Changes (2026-12-04)

Change record: `2026-12-04 | Buddy | Muse | Muse Spark | Phantom queue entry fixed: a song added from history with the browser player on now goes to the player queue instead of a hidden local list, and songs stuck in the local queue are shown in the dashboard with a way to send them to the player or remove them.`

## NEW in v3.9.42: no more phantom queue entries

- **What Bruce reported.** On v3.9.41, adding a song from his song history said "added it to queue" but it never showed on the dashboard or the player. Adding the same song through the singer platform said it was already in the queue. And he could not clear it.
- **Root cause, measured.** `POST /api/queue/add-from-history` pushed straight into the host's local server queue (`st.queue`). With the browser player on, that list is read by nobody: the dashboard renders only the player mirror (`GET /api/admin/venues/:id/player`), and the player only ever pulls pending requests and commands from `/player-inbox`, never the local queue. So the song was in no visible queue. But the singer duplicate guard in `POST /api/request` counts the inbox, the local queue, the player queue, and the pending list, so it (correctly, from its side) said the song was already in the queue. And it could not be cleared because every dashboard remove/clear path in mirror mode sends player commands (`queue-remove`, `queue-clear`) at the player queue by queue id; the entry lived only in `st.queue`, which no UI rendered while the player was on, so no button could reach it. Even Clear Rotation left it behind.
- **The fix, part 1: history adds go to the player.** With the browser player on, `add-from-history` now routes the song exactly like a dashboard Accept: it joins the venue's pending list (Needs Attention) and an `accept-request` command carrying it is queued for the player (new `queueToPlayer` helper in `server.js`). The dashboard reuses the file the singer sang last time when there is one (remembered pick, one click, no picker, like Accept); otherwise it opens the track picker so the host picks the version first, and if there is no version in the library the song goes to Needs Attention with the reason, where the host can retry the pick or dismiss it. Either way the song is visible and actionable. With the player off, the local queue IS the queue, so the direct add stays. The add-from-history cap and duplicate guard now count the same four lists the singer check counts (inbox, local queue, player queue, pending list), so the two can no longer disagree about what "in the queue" means.
- **The fix, part 2: orphans are visible and clearable.** Songs already stuck in the local queue while the player is on (from before this fix, or from an Undo Sung restore) now show in the dashboard under "Queued on the server, not in the player", below the rotation, with a **Send to player** button and a remove button. Send to player moves the song to the pending list with an accept-request command (new `POST /api/queue/:id/send-to-player`, remembered pick reused when there is one, track picker otherwise); remove deletes it from the local queue (`POST /api/queue/:id/remove`, which already existed but was unreachable for these entries). Every list the duplicate guard reads is now rendered somewhere with a remove or dismiss path.
- **Singer page untouched.** No changes to `public/index.html` or `public/queue.html`: the duplicate message comes from the server's `/api/request` guard, and it now only fires for songs that are actually visible in the dashboard or the player.
- **Tests.** New `tests/phantom-queue.test.js` (4 tests, boots a throwaway server): add from history with the player on reaches the player queue and leaves no local phantom; the singer duplicate check agrees with the visible queue and the song can be removed and re-added; an add with no remembered pick lands visibly in Needs Attention and can be dismissed; an orphan already in the local queue is listed via `GET /api/queue` and can be sent to the player or removed. All 4 fail on v3.9.41 and pass on v3.9.42. The consolidated Node harness gains a v3.9.42 static + live section.
- **How Bruce should test it.** With the browser player on: open the dashboard, pick a singer in History (or Singer Mode > View This Singer's History), tap "+ Add to Queue" on a song they have sung before, and confirm it appears in Tonight's Rotation on the dashboard and in the player queue (it should show about a second after the tap). Try adding the same song again from the singer page and confirm it says the song is already in the queue (it now really is). Remove the song from the dashboard queue and confirm it is gone from the dashboard and the player, then add it again from history and confirm it works. If you still have the stuck song from before, it now shows under "Queued on the server, not in the player" below the rotation: tap "Send to player" to play it or the red X to remove it, and confirm it disappears from that section.

# Karaoke Request System v3.9.41 - Changes (2026-12-04)

Change record: `2026-12-04 | Buddy | Muse | Muse Spark | Start Filler plays a new song: a Spotify filler restart that replayed the track it stopped on now skips to the next track instead.`

## NEW in v3.9.41: Start Filler plays a NEW song, not the one that just played

- **What Bruce reported.** With Spotify filler, tapping Start Filler after stopping it restarted the previously played song from the top instead of playing a new one.
- **Which track it restarted, and why.** The Spotify playlist path. `startSpotifyFiller` plays the same playlist context again with no offset, and Spotify starts a context from the top of its current (shuffled) order, which does not reshuffle on a plain play; a paused context likewise resumes its current track from 0:00. So every manual restart replayed the first track of the shuffled order (or the paused track) from the beginning. The Liked Songs path mostly escaped this because it reshuffles its own URI list on every start, and local-folder filler never had it: `pickFillerFolderFile` already excludes the last file played when the folder holds more than one audio file.
- **The fix.** The player now remembers the URI of the Spotify filler track last heard (`lastSpotifyFillerTrackUri`, updated from the SDK state callback on every track report, including the paused track, and deliberately not cleared when the filler stops). After a Spotify filler start, a background check (same fire-and-forget pattern as the v3.9.34 playback verification, so it never holds the poll round) reads what Spotify is actually playing and, when it is still the track the filler stopped on, skips once to the next track in the shuffled context via a new `next()` call in the Spotify client (`POST /me/player/next`, scope `user-modify-playback-state`, already granted). The skip only fires while Spotify reports `is_playing` on that track, because its state can lag a start by a couple of seconds and skipping on a stale paused report could move the queue under a play that had not taken effect yet; a not-yet-playing state is retried (up to 3 attempts). When a different track is already playing, or the state cannot be read, playback is left alone. One skip only: a one-track playlist wraps to the same track under repeat, and there is nothing else to play.
- **Auto start after a song ends shares the same code**, so it benefits the same way: when the filler restarts after a singer's song ends, it moves on to the next song instead of resuming the track the singer interrupted. Nothing else about the auto-start behaviour changes.
- **Tests.** New `tests/spotify-filler-next.test.js` (3 tests: `next()` posts to `/me/player/next` with the device id, `next()` without a device id omits the query, and the client still exposes the filler calls the player uses). The consolidated Node harness gains a v3.9.41 static section (remembered last track, skip guard, `next()` in the client, local exclusion untouched).
- **How Bruce should test it.** With the filler source set to Spotify (a playlist picked): start the filler, let one song play, tap Stop filler, then tap Start filler and confirm a DIFFERENT song plays, not the same one from the top. Repeat the stop/start a few times; each start should move to a new song. With Liked Songs as the source, do the same stop/start check. With the local folder as the source, play a filler song, stop it, tap Start filler and confirm a different file plays (this already worked, and still does). Also let a karaoke song end with Auto start on and confirm the filler that follows is a new song, not the one the singer interrupted.

# Karaoke Request System v3.9.40 - Changes (2026-12-04)

Change record: `2026-12-04 | Buddy | Muse | Muse Spark | Singer display ticker is transparent on both the singer display and the preview, loops seamlessly with no jump, and reads custom text then "Singing Now is X. The next singers are: 1) ..., 2) ..., 3) ..." before a big gap and the repeat.`

## NEW in v3.9.40: the singer ticker is transparent, seamless, and reads the show

- **Transparent background on BOTH the singer display and the dashboard preview.** The `#tickerBar` in `public/player/singer.html` was painted solid dark (`#111`), so the scrolling ticker text sat on a black bar across the bottom and covered the lyrics behind it. The bar is now transparent in both places (the standalone singer window and the operator tab's preview, which is the same page embedded as `singer.html?embed=1`), so the lyrics (CDG, video, or LRC) and the background graphic show through behind the scrolling ticker text in either place. The earlier v3.9.40 draft had restored the solid `#111` bar for the embedded preview; that restore is removed.
- **Seamless loop, no jump back to the start.** The ticker span is now filled with an even number of identical copies of one full loop unit, wide enough that two copies cover the bar, and the `ticker-scroll` keyframes still move it exactly -50% (a whole number of units), so at the loop point the next copy sits exactly where the last one was and the scroll flows on continuously. Two causes of the old jump are fixed: a short ticker on a wide screen used to leave a blank stretch in every loop (now the unit repeats until it covers the bar), and every queue or settings broadcast used to restart the animation from the beginning even when the ticker text had not changed (now the animation only restarts when the loop unit actually changes).
- **Ticker content is now a repeating sequence, in this order.** (a) The custom ticker text from settings; (b) several spaces; (c) the next-singers segment, which reads `Singing Now is [current singer].    The next singers are: 1) [Name], 2) [Name], 3) [Name]`, with the number of names taken from the existing `tickerCount` setting (not hard-coded) and the current singer taken from the song on stage now; (d) a big gap; then the sequence repeats from (a). The gaps are non-breaking spaces, since plain spaces collapse inside the nowrap ticker span. When there is no current song the "Singing Now is ..." sentence is left out; when the next-singers list is empty or the "include next singers" setting is off, the whole segment is left out and the ticker shows just the custom text.
- **Ticker text, speed, and position are otherwise unchanged.** The text is still white 24 px on the 48 px bar at the bottom with the gold top border, and the scroll speed still scales with length at about 40 characters per second.
- **How Bruce should test it.** Open the singer display in its own window and the dashboard preview, start a song with the ticker enabled, and confirm the ticker text scrolls along the bottom with no black bar behind it in either place and the lyrics are visible through the ticker area behind the text. Watch a full loop and confirm the ticker scrolls smoothly with no jump back to the start. Confirm the content reads the custom text, then spaces, then `Singing Now is [name]. The next singers are: 1) ..., 2) ..., 3) ...` with as many names as the "next singers to show" setting asks for, then a big gap before it repeats.

# Karaoke Request System v3.9.39 - Changes (2026-12-04)

Change record: `2026-12-04 | Buddy | Muse | Muse Spark | Preview clears the lyrics and resumes the background graphic when a song ends.`

## NEW in v3.9.39: the preview goes back to the background when the song ends

- **Root cause.** When a song ended, the operator cleared its own current track but never told the singer display the song was over: `broadcastState()` returned silently with no current track, and the singer display only ever went idle when it had no song at all. So the preview mirror (the embedded singer display in the player dashboard) kept the finished song's kind, its CDG canvas stayed visible with the last frame painted on it, and the Sound Choice logo sat over the background graphic even though nothing was playing. The queue message already carried `idle: true` on every track end, but the singer display never read it.
- **The operator now broadcasts an explicit idle state.** `broadcastState()` posts `{type: 'state', idle: true, playing: false, position: 0, trackId: null}` when nothing is playing instead of sending nothing, and `onTrackEnded` now calls it on all three end paths (karaoke song, filler track, and no-queue-item), plus the local filler stop path. A reloaded preview learns it is idle from the hello reply too.
- **The singer display goes idle on either signal.** `applyState` treats an idle state as "show the background": it hides the CDG canvas, clears the singer name and song title, and shows the next singers / waiting line. `applyQueue` does the same when its message carries `idle: true`, which also covers a song removed or marked sung mid-show from the dashboard. `showIdle` now also resets the CDG decoder and repaints the canvas blank, so a reshown canvas can never flash the stale last frame, and it clears the track id so a later state for a new song is not mistaken for the old one.
- **Nothing changes while a song is playing.** Lyrics still paint the same way mid-song; the idle state is only sent when no track is current, and the filler path is untouched (a filler track still loads through `finishLoad`, which broadcasts its own song and state).
- **How Bruce should test it.** Open the player dashboard and start a CDG song (any Sound Choice track shows it clearly). While it plays, confirm the preview shows the lyrics. Let the song play to the end (or use the Next/stop path: let it end on its own). As soon as it ends, the preview must clear the lyrics and show the background graphic (logo/background image) again, with the singer name and song title cleared and the next singers (or "Waiting for the next song...") showing. Then start another song and confirm the lyrics paint again. With Auto start filler on, the same check applies after the filler track itself ends: the preview stays on the background, not on a frozen lyrics frame.

# Karaoke Request System v3.9.38 - Changes (2026-12-04)

Change record: `2026-12-04 | Buddy | Muse | Muse Spark | Auto-mark "Sung" at 90% of the track and show player-marked songs in the dashboard's Sung Tonight list.`

## NEW in v3.9.38: a song that plays 90% through is marked sung automatically

- **Auto-mark "Sung" at 90%.** When a queued song plays 90% through, the player marks it sung at once: it leaves the queue, lands in the sung list, and the next sync (within a round-trip, pushed at once instead of waiting for the next 2 s poll) carries it to the server, so the dashboard's Sung button for that song disappears without a manual click and the singer's song history records it. The song keeps playing to the end, and when it ends the next singer starts as before.
- **90% of the track's known duration, never a guess.** Decoded audio (CDG, audio, video-with-audio) uses the audio buffer duration; video played through its own audio uses the video element's duration. A track whose duration is unknown (live audio, metadata not loaded yet) is never marked sung on a guess. Filler music is never marked sung. The check also runs on the 500 ms hidden-tab interval, so a song that crosses 90% while the player tab is in the background is still marked on time.
- **A skipped or stopped song still counts.** The old behaviour only marked a song sung when it reached its natural end, so a song the host stopped or skipped early (or whose tail never triggered the end) stayed in the queue with its Sung button still showing. Now 90% played is enough, whatever ends the track.
- **Sung Tonight shows player-marked songs.** The dashboard's Sung Tonight list used to read only the host's local sung list, which the player never wrote to, so songs the player finished never appeared there even though the queue mirror had dropped them. It now also shows the player mirror's sung entries (with the time they were marked), so the list matches the queue. Undo still only restores songs the host marked in the dashboard, and the Undo button only appears when one of those exists; the player's own sung list is cleared from the player tab.
- **The sung state survives a reload.** The mark is saved to the player session and synced to the server, so reloading the player tab or the dashboard keeps the song sung instead of bringing its Sung button back.
- **How Bruce should test it.** Open the player and the dashboard for a venue. Start a song and let it play past 90% (for a 3 minute song, about 2:42 in). Without clicking anything, check the dashboard queue no longer shows that song or its Sung button, Sung Tonight lists it with the singer and song, and the singer's history shows it. Let the song play to the end and check the next singer starts as normal. Then start another song, skip it with Next before it ends but after 90%, and check it is also marked sung. As a negative check, skip a song before 90% and confirm it is NOT marked sung (it stays in the queue with its Sung button).

# Karaoke Request System v3.9.37 - Changes (2026-12-04)

Change record: `2026-12-04 | Buddy | Muse | Muse Spark | Filler mode is persisted across a player-tab reload, so auto filler and the silence cutover work after a reload.`

## NEW in v3.9.37: filler mode survives a player-tab reload

- **Root cause (measured, not guessed).** Bruce played a CDG song via the singer workflow with auto music ON; the song finished, then 20+ s of silence, and no filler started. The v3.9.34 fade fix did not resolve it because the fades were never the problem. Measured in headless Chromium against the real player, with a real filler folder and real audio: after a tab reload, `state.filler` (filler mode) was `false` while the `autoMusic` setting still read `true`. Filler mode lived only in memory (initialised `false`, set only by `setFiller`, never saved, never restored), while auto music is a persisted setting that defaults to on. Every automatic-filler gate requires the mode: `onTrackEnded` needs `state.filler && autoMusicOn()` to start filler after a song, and `fillerLooksStartable()` needs `state.filler` before the silence cutover may fire. So a reloaded tab showed "Auto music ON" and did neither: song end left `current = null` with no filler, and 4 s of measured silence on a track with 60 s left never cut over (`fillerLooksStartable() === false`). The rest of the path was proven working in the same run, so it is not a second bug: driving the real SoundTouch code in Node, the pipeline drains with `sourcePosition` exactly at the duration for pitch 0, +2 and -3, so both the v3.9.26 pipeline-end guard (`pos >= duration - 2`) and the tick end check fire; and with the mode on, a song ending starts filler, and the silence cutover fires after ~3.0 s of silence (2.5 s sustained + the 500 ms check) and filler takes over.
- **The fix.** Filler mode is now a persisted per-venue setting (`filler`, default `false`): `setFiller` saves it on every change (dashboard command and player button alike), and `loadSettings` restores `state.filler` from it before the UI paints, so the toggle button, the dashboard button, and the mode all agree after a reload. A reloaded tab whose mode was on also resumes filling the gap at once (same rule as turning auto music on while the filler is on and nothing is singing): `init` starts filler when the mode is on, auto music is on, and nothing is playing. When the filler folder has not re-attached yet (permission lapsed), the start just reports that and nothing plays; the host Reconnects the folder as before. Nothing about the end-of-song, pipeline-end, or silence-cutover logic itself changed: it was already correct, it just never got the chance to run.
- **How Bruce should test it.** (1) In the player, turn filler ON (Start filler) with auto music on, then reload the player tab. The filler button must still read Stop filler, and filler music must resume in the gap on its own (if the folder asks for a Reconnect, click it once and the filler starts). (2) Play a karaoke song to the end with auto music on and confirm filler starts within a couple of seconds of the song ending. (3) Play a track with a long quiet tail and confirm the filler cuts in about 3 s after the audio goes quiet instead of sitting in dead air. (4) Turn filler OFF, reload the tab, and confirm it stays off (a reload must never turn the filler on by itself).
- **Tests.** Browser repro (real player in headless Chromium, real filler folder + audio): 9/9 checks pass after the fix, 6/9 before it (the three failures before were exactly mode-lost-on-reload, song-end-no-filler, and gap-not-resumed). The consolidated Node harness gains a v3.9.37 static section (persisted `filler` setting, restore in `loadSettings`, save in `setFiller`, init auto-start).





# Karaoke Request System v3.9.36 - Changes (2026-12-04)

Change record: `2026-12-04 | Buddy | Muse | Muse Spark | Filler controls in the player playback controls: filler volume slider under the karaoke volume slider, Start/Stop filler button, and auto start checkbox.`

## NEW in v3.9.36: the filler can be driven from the main player view

- **Filler volume slider under the karaoke volume slider.** The Player panel in the player now has a second filler volume slider sitting directly underneath the karaoke track volume slider. It drives the same shared `fillerVolume` setting (default 0.9) as the Settings slider and the dashboard slider, so dragging any of the three moves the same value and the other two follow live. The Settings copy stays where it is and still works.
- **Start/Stop filler button in the playback controls.** The Player panel now has a Start filler button next to the new slider. It calls the same `setFiller` the dashboard button's command uses, so it starts filler even with singers waiting and fades it out on stop, and its label follows the mode (Start filler / Stop filler) whether the filler was started here or from the dashboard. The dashboard button follows this one too: the next sync poll reports the mode to the server.
- **Auto start checkbox in the playback controls.** The Player panel now has an Auto start checkbox next to the button. It drives the same `autoMusic` setting as the Settings checkbox and the dashboard toggle: when on, filler starts automatically after a karaoke song ends, even with singers waiting; when off, filler only plays when started by hand. Either checkbox follows a change made in the other one or on the dashboard.
- **How Bruce should test it.** Open the player and the dashboard. In the Player panel, drag the Filler volume slider under the karaoke Volume slider and check the Settings filler volume slider and the dashboard filler volume slider move to the same value (and vice versa). Tap Start filler in the Player panel and check filler music starts and the button reads Stop filler, and the dashboard button reads Stop filler too; tap it again and check the filler fades out and both buttons read Start filler. Uncheck Auto start in the Player panel and check the Settings Auto music checkbox and the dashboard Auto music toggle uncheck as well; with it off, let a karaoke song end and check no filler starts on its own, then tap Start filler and check it plays.

# Karaoke Request System v3.9.35 - Changes (2026-12-04)

Change record: `2026-12-04 | Buddy | Muse | Muse Spark | Start Filler button shows Starting on click, so the click is visible at once.`

## NEW in v3.9.35: the Start Filler button answers the click immediately

- **The button changes to "Starting filler" and disables itself synchronously on click**, before the command round-trips, so Bruce can see the click registered. Once the poll confirms the filler is on, it changes to "Stop filler" and is clickable again. If the server rejects the command, it restores "Start filler" (enabled) at once.
- **It never sticks on "Starting".** If the filler is still off for 3 consecutive polls after a start attempt (about 20-30 s), the button recovers to "Start filler" (enabled). The existing offline-disable behaviour is preserved: the button stays disabled while the player is offline.
- **How Bruce should test it.** Click Start filler and watch it change to Starting and grey out immediately. Once the filler is playing, confirm the button changes to Stop filler and is clickable again. If the filler fails to start, confirm the button returns to Start filler within about half a minute instead of sticking on "Starting".

# Karaoke Request System v3.9.34 - Changes (2026-12-04)

Change record: `2026-12-04 | Buddy | Muse | Muse Spark | Filler start fixed: the poll round no longer waits on the fade, so Start Filler flips the dashboard button at once and the filler is audible instead of SUPER delayed; the link reports failures instead of going silent.`

## NEW in v3.9.34: the filler starts, and the dashboard button flips at once

- **Root cause (found by driving the real player and dashboard in headless Chromium).** The dashboard Start Filler command reached the player and the filler track started, but the player's poll round awaited the 3 s fade-in before it posted its sync, so the server (and the dashboard button) did not learn the filler was on until the fade finished. Measured: the server learned `fillerOn: true` 3,305 ms after the command, and `false` 3,104 ms after Stop, both exactly the 3,000 ms fade. In real use the player tab sits in the background behind the dashboard, and Chrome throttles a background tab's timers, so the 3 s fade stretched to a minute or more: the button never flipped while Bruce watched, the filler sat at ~0 volume (fadeLevel 0.08 after 20 s in the repro) while Spotify reported playing, and the round stall pushed `lastSeen` past the dashboard's 60 s offline line, so the player looked intermittently disconnected.
- **The fades no longer hold the poll round up.** `playFillerFile` and `startSpotifyFiller` start the fade in the background instead of awaiting it, and `setFiller(false)` starts the fade-out in the background instead of awaiting it, so the sync that carries the new filler state goes out in the same poll round. Measured after the fix: the server learns the filler state 477 ms after Start and 208 ms after Stop. The auto filler after a song ends benefits the same way, since `onTrackEnded` awaits the same start path.
- **The fade itself is throttle-proof now.** `rampTo` measures progress from elapsed wall-clock time instead of counting steps, so a throttled tick jumps straight to the level its elapsed time calls for instead of crawling one 1/60th step per wakeup.
- **Spotify silence is the same fade, not routing.** Bruce confirmed the tab is not muted, karaoke audio plays through the same tab, and the Mac is set to the speakers, while Spotify reports playing on Karaoke Player Filler. The SDK device is the correct target by design; the silence was `spotifyFadeLevel` stuck near 0 under the throttled fade while Spotify reported playing. The fix above unblocks it, and the filler now verifies after a Spotify start (in the background, never blocking the round) that Spotify really is playing on this tab's SDK device: `getPlaybackState` was added to the Spotify client, and a paused queue or playback on another device is reported in the filler status (shown in the dashboard) instead of silence.
- **A start that cannot happen now says why.** Starting the filler while a song is loaded (playing or paused) used to turn the mode on with nothing audible and no reason given. `setFiller` now sets the filler status to "Filler is on, but a song is loaded. Finish or clear the song to hear filler music.", which the dashboard shows.
- **The link reports failures instead of going silent.** A failed inbox poll in `serverlink.js` now sets the player status line ("Show link: could not reach the server (...). Retrying."); the dashboard player panel now writes "Could not reach the server. Retrying..." / "Could not read the player state. Retrying..." when its poll fails, instead of silently keeping the last good state. The loop itself already retried forever and only stopped on a dead token (401); that behaviour is now covered by tests.
- **Tests.** New `tests/filler-link.test.js` (5 tests: failed inbox reported + retried, failed sync reported then cleared, `pollNow` re-polls at once, 401 stops the loop, `stop()` ends it). The consolidated Node harness gains a v3.9.34 static section (elapsed ramp, fire-and-forget fades, loaded-song reason, Spotify verification, failure reporting) and live filler command round-trip checks. Browser repro (real player + dashboard in Chromium): 11/11 checks pass, including the button flipping to Stop filler, the filler actually playing, auto filler after a song ends, and the loaded-song reason.

# Karaoke Request System v3.9.33 - Changes (2026-12-04)

Change record: `2026-12-04 | Buddy | Muse | Muse Spark | Spotify tester page: live playback diagnostics show where the audio actually went.`

## NEW in v3.9.33: a Spotify tester page (`/player/spotify-tester.html`)

- **The problem it diagnoses.** Bruce reported the Spotify player thinks it is playing a song, but no song actually plays. The player decides it is playing because it sent the play command, but the sound comes from the Web Playback SDK device in the operator tab, so if Spotify is playing on a different device, nothing comes out of this tab. This page makes that visible instead of guessable.
- **What it shows.** Link status (linked account name/email, Premium vs free, token present and when it expires, Client ID present), the SDK device in this tab (device ID, ready or not, device name, last SDK player-state event), and the current playback state from GET /me/player (is_playing, the active device name and ID, the track name/artists/URI, progress, volume, shuffle/repeat), plus the raw JSON.
- **Where is the audio?** A banner at the top says it plainly: green when Spotify is playing on this tab's SDK device, red "AUDIO IS ELSEWHERE" with the other device's name when Spotify is playing somewhere else, and idle when nothing is playing or paused.
- **Call log, with raw bodies.** Every Spotify API call the tester makes (transferPlayback, setShuffle, setRepeat, playOn, GET /me/player, /me, playlists, tracks, and the token endpoint) is logged with the request (endpoint, device_id, body) and the response (status, raw body or error). Raw bodies are shown, not just the status, so a 200 with a plain-text body instead of the usual empty 204 is visible. Access and refresh tokens are redacted in the log.
- **Controls.** Link/Unlink (same PKCE flow as the player, same IndexedDB tokens; after Spotify sends the tab back to the player page it returns here automatically), pick a track from a playlist or Liked Songs or paste a track URI, Test Play (connects the SDK device, transfers playback to it, plays the chosen track, then reads back /me/player), Transfer Playback, Refresh State. Each action logs its result in the call log.
- **Reuse, not duplication.** The tester uses the player's own `lib/spotify.js` helpers (createClient, createSdkPlayer) and `lib/db.js` (same IndexedDB tokens/profile/client ID). Three small read-only helpers were added to `lib/spotify.js` for it: `getPlaybackState()` (GET /me/player), `getLikedTracks()` and `getPlaylistTracks()` (names/artists for the picker). The filler playback path is untouched. The player page links the tester next to the CDG Tester link.
- **Routing and delay instrumentation (follow-up, same version).** Bruce confirmed Spotify says the song is playing on "Karaoke Filler Player" (the SDK device in the operator tab) and playback is super delayed, yet nothing comes out. The tester now makes both visible instead of guessable. *Routing:* a device list from GET /me/player/devices marks which device is this tab's SDK device and which is active, the SDK player's own volume (read from the SDK, plus Spotify's per-device volume) is shown, a tab-audio probe (a throwaway AudioContext, not the SDK's own path) shows whether the browser lets this tab make sound, and a routing verdict box says it plainly. The verdict states the SDK device IS the right target for a show: it is this Chrome tab, and Chrome plays out of the Mac's default output, so "playing on Karaoke Filler Player" is not the wrong device. *The narrowed fault:* Bruce also confirmed the tab is not muted and the Mac is on the speakers, and karaoke/CDG audio plays fine in this same tab, so a silent Spotify SDK is a Spotify SDK problem, not a Mac/tab problem. The tester now shows the SDK's own playback state next to the /me/player state, and watches whether the SDK's position actually advances while it claims to be playing (a 1-second getCurrentState() poll for up to 15 s after Test Play): if the position never moves, the verdict says "RIGHT DEVICE, SDK IS NOT RENDERING" instead of leaving the gap hidden. *Delay:* every call in the log now shows its round-trip time, and a Test Play run is timestamped step by step in a new section 6 timeline (clicked, SDK ready, transfer sent/answered, play sent/answered, SDK first reported playing, state read back), with the elapsed time between steps, so the slow hop (command round-trip vs. SDK/buffering vs. state read-back) is visible. The 1.5 s wait before reading state back is labelled as deliberate, not delay. Two read-only probes were added to `lib/spotify.js` (`getVolume`, `getCurrentState`); the filler playback path is still untouched.
- **How Bruce should test it.** Open https://karaokesinger.bmacpherson.ddns.net/player/spotify-tester.html, link if needed, pick a track (or paste a URI), hit Test Play, and report the banner plus the call log and the /me/player state: if the banner says AUDIO IS ELSEWHERE, note the device name; if it says playing on this tab's SDK device and there is still no sound, the problem is volume, the speaker, or the browser, not which device Spotify picked.

# Karaoke Request System v3.9.32 - Changes (2026-12-04)

Change record: `2026-12-04 | Buddy | Muse | Muse Spark | CDG decoder instruction mapping fixed: the switch used 0-8, the spec uses 1/2/6/20/24/28/30/31/38, so no lyric tiles were ever drawn.`

## NEW in v3.9.32: CDG lyrics actually paint (decoder instruction mapping fixed)

- **The decoder's instruction numbers were wrong.** `processPacket` in `public/player/lib/cdg.js` switched on cases 0-8, but the real CD+G instruction values (CD+G Revealed, Jim Bumgardner, from the Philips Red Book, corroborated by the Wikipedia CD+G instruction list) are 1 memory preset, 2 border preset, 6 tile block, 20 scroll preset, 24 scroll copy, 28 transparent color, 30 load CLUT low, 31 load CLUT high, 38 tile block XOR. The `& 0x3F` mask was already correct. Note the correction to the first report: tile block XOR is 38, not 7, and transparent color is 28, not 5.
- **That one numbering error explains the December 1963 symptom exactly.** Bruce's tester stats for "December, 1963 (Oh, What a Night)" were CLUT low 3564, border preset 592, tile block 9, unknown 10268, over 14433 graphics packets, with a canvas of 58752 non-black pixels in only 1 distinct color (a solid dark purple fill, no lyrics). Those counts are the raw instruction bytes: 6 appears 3564 times, 1 appears 592, 2 appears 9, and 10268 packets carry values above 8, and 3564 + 592 + 9 + 10268 = 14433. Under the real mapping that is 3564 tile blocks (the dominant instruction, as expected for lyrics), 592 memory presets, 9 border presets, and 10268 scrolls, CLUT loads, transparent-color sets and XOR tiles. The old decoder read the 3564 tile blocks as CLUT loads (so the palette was overwritten with tile data 3564 times), ignored the real CLUT loads (30/31) as unknown (so the real palette was never loaded), and drew only 9 tiles, hence the solid fill and no lyrics.
- **The fix is the switch labels only.** `public/player/lib/cdg.js`: cases are now 1, 2, 6, 20, 24, 28, 30, 31, 38, each calling the same rendering function as before. `drawTile`, `loadClut`, `scroll` and `fill` are untouched. The CDG tester's instruction counting (`public/player/cdg-tester.js`) now uses the real instruction names, so a tile block counts as a tile block and real CLUT loads count as CLUT loads instead of "unknown".
- **Verified without the real file in hand.** The December 1963 .cdg lives in Bruce's library, not in this repo, so verification is the spec plus Bruce's stats (which close exactly, above) plus a Node simulation driving the fixed decoder over a spec-faithful .cdg built with the real instruction numbers: tile blocks are now the dominant instruction, CLUT loads are a small count, and the render has many distinct colors with visible text, while the old decoder over the same bytes reproduces Bruce's symptom (palette never loaded, 1 distinct color, no tiles drawn).
- **Known follow-up, not fixed here.** The v3.9.14 synthetic test fixtures (`song.cdg` etc. in the test workspaces) were generated with the old wrong numbering, so they will not paint under the fixed decoder; they need regenerating with the real instruction values if they are reused. Separately, `scroll()` in `lib/cdg.js` reads the scroll direction from bits 0-1 of the scroll bytes, while the spec puts the scroll command in bits 4-5 (`(hScroll & 0x30) >> 4`); scroll packets are rare and this did not cause the December 1963 symptom, so it is left for a follow-up.
- **How Bruce should test it.** Load "December, 1963 (Oh, What a Night)" by The Four Seasons in the CDG tester (`/player/cdg-tester.html`): the instruction stats should now read tile block as the dominant count (about 3564), CLUT low/high as small counts, and unknown near zero, and the canvas should paint lyrics in several colors instead of a solid fill. Then play the same track in the singer display: the lyrics should paint there too.


# Karaoke Request System v3.9.31 - Changes (2026-12-03)

Change record: `2026-12-03 | Buddy | Muse | Muse Spark | Restore the server-side filler volume code lost in the v3.9.29 rebase.`

## NEW in v3.9.31: the filler volume slider works again

- **The server-side filler volume code is restored.** It was present in v3.9.28 (PR #31) and was lost when the v3.9.29 rebase took the branch copy of server.js, which predated it. The player and dashboard still had their filler-volume code, so the dashboard slider sent commands the server rejected with 400. Restored verbatim from v3.9.28: `fillerVolume: 0.9` in `defaultPlayerState`, sync storage (clamped 0..1), GET /player exposure, `'filler-volume'` in `PLAYER_COMMAND_TYPES` and in the 400 error text, and the validation block (non-number is a 400, out-of-range is clamped). No other code changed.
- **How it was caught:** the consolidated Node harness (223 checks) found 6 failures, all one cause. The harness is now at v3.9.30 with 223 checks and passes in full once this lands.

# Karaoke Request System v3.9.30 - Changes (2026-12-03)

Change record: `2026-12-03 | Buddy | Muse | Muse Spark | Accept-to-queue delay fixed: the inbox-accept path never woke the player, and the poll pushed a round-stale queue.`

## NEW in v3.9.30: an accepted request lands in the player queue and the Live Queue in about a second, not ~10 seconds

- **Diagnosis (traced hop by hop from the code, not guessed).** v3.9.21's wake only reached the player when the dashboard and player share a browser, and it was only wired to `playerCommand`. The normal New Requests accept never calls `playerCommand`: it POSTs the inbox accept endpoint, which queues an `accept-request` command on the server and nothing wakes the player, so the player waited up to 5 s for its next poll tick. Then the poll did the sync POST *before* the inbox GET, so the queue the sync pushed was a round stale: the accepted song only reached the server mirror (and the dashboard Live Queue) on the *next* poll, another 5 s. Then the dashboard's own refresh added up to 3 s. Worst case ~13 s, typically ~10 s, which is exactly what Bruce saw. The catalog/backup pushes were checked and are NOT the steady-state bottleneck: they are gated on dirty flags and a 60 s throttle, so a settled player skips them every round. But a push that is running (e.g. the big library push after an import) used to swallow a wake: `pollNow()` during a round only set `wakeNow`, and the re-poll waited out the whole multi-minute push.
- **The dashboard now wakes the player on every accept path.** `wakePlayer()` (extracted from `playerCommand`, same `player-poll-now` message on `karaoke-player-link`) is called after a successful inbox accept from the track picker, from the remembered-pick one-click accept, and from Send to Needs Attention, as well as from `playerCommand` as before. When the dashboard and player are in different browsers/devices the wake cannot arrive, so the poll is the fallback there.
- **The player poll fetches the inbox FIRST, then syncs from the updated queue.** The sync body is built after the inbox is applied, so the accepted song reaches the server mirror in the same round that picks it up, instead of one poll cycle later. The server poll stays the single source of truth and the ack still removes the applied commands, so a command is never applied twice.
- **The poll interval is 2 s, down from 5 s** (`POLL_MS` in `public/player/lib/serverlink.js`), and the dashboard refresh is 2 s, down from 3 s, so the cross-device fallback (dashboard on the phone, player on the Mac) is typically ~2-3 s instead of ~10 s.
- **A woken poll no longer queues behind a slow catalog/backup push.** If `pollNow()` fires while a round is running, that round skips the push phase; the dirty/version state is untouched, so the next poll retries the push, and the re-poll happens at once.
- **How Bruce should test it.** Open the dashboard and the player, have a singer request come in (or use an existing New Request), start a stopwatch when you tap Accept (after picking the track, if the picker opens), and stop it when the song appears in the player queue AND in Tonight's Rotation in the dashboard. Target: under ~2 seconds when the dashboard and player are in the same browser, typically ~2-3 seconds when the dashboard is on your phone and the player is on the Mac. If it is still slow, note which side is late (player queue vs. dashboard Live Queue) and whether the player was in the middle of a library/catalog upload at the time.
# Karaoke Request System v3.9.29 - Changes (2026-12-03)

Change record: `2026-12-03 | Buddy | Muse | Muse Spark | Silence / dead-air cutover: a karaoke track that goes quiet with at least 20 seconds left ends early and the auto filler music starts.`

## NEW in v3.9.29: a silent tail ends the track early and the filler takes over

- **The guard is 20 seconds left.** A karaoke track is only cut over when it still has at least 20 seconds to play (`SILENCE_MIN_REMAINING_S`). A track with less than 20 seconds left plays out naturally even if it goes quiet, so a normal ending is never cut short.
- **The trigger is sustained silence, not one quiet moment.** The player measures the real output of the SoundTouch pipeline with an `AnalyserNode` inserted between the playback node and the gain stage (a pass-through, so nothing audible changes, and the volume slider and fades act after it, so they cannot fool the measurement). Silence is an RMS level below 0.01, about -40 dBFS (`SILENCE_RMS_THRESHOLD`), sustained for 2.5 seconds (`SILENCE_CUTOVER_MS`). A brief gap between phrases does not trigger it.
- **The cutover ends the track as if it had finished.** `onSilenceCutover()` calls the existing `onTrackEnded()`, so the song is marked sung and the filler starts, fading in over `CROSSFADE_MS` (6 s, v3.9.27). The `trackEnding` guard from v3.9.26 dedupes the cutover against the position check and the pipeline end callback.
- **It only cuts over when the filler can actually take over.** Filler mode and auto music must both be on, and the filler source must look startable: a folder attached for local filler, or a linked Premium account for Spotify (`fillerLooksStartable()`). `startFillerTrack()`'s own result is the final arbiter inside `onTrackEnded()`, which falls back to the next singer when the filler cannot start. A track is never ended early into silence when there is no filler to take over. Karaoke tracks only: a filler track never cuts over.
- **It works while the player tab is in the background.** The check runs from `tick()` while the tab is visible and from a 500 ms interval (`SILENCE_CHECK_MS`, started in `init()`) while it is hidden, because Chrome pauses `requestAnimationFrame` for a hidden tab. One honest limit: if the browser throttles that interval to ~1 Hz, the cutover fires up to ~1 s after the sustained silence elapses. A tab playing audio is exempt from Chrome's intensive timer throttling, so it normally stays near 500 ms.
- **Two things it does not cover.** A video track with no decoded audio plays through the video element, past the analyser, so its silent tail is not cut over. And a track that opens with more than ~2.5 s of true digital silence will cut over early, exactly as the rule states (remaining time is what is guarded, not elapsed time); if that ever bites, an intro exemption is a one-constant follow-up.
- **Nothing else changed.** The fade constants (`FADE_MS`, `CROSSFADE_MS`), the end-detection guard, and the filler-volume setting are untouched. The silence clock resets on every new track, seek, restart, and pause.

## How to test

- Play a karaoke track that has a long silent tail (or a track with a quiet intro/outro) with auto music ON and filler on: once the audio goes silent with at least 20 seconds left, the track should end and the filler music should start instead of dead air.
- Play a track that goes quiet with less than 20 seconds left: it should play out naturally to the end, no early cutover.
- With filler off, or auto music off, or no filler folder picked (local) / Spotify unlinked (Spotify): a silent tail should play out naturally, the track is not ended early.
- While a filler track is playing, silence in it should not end it early: filler tracks never cut over.

# Karaoke Request System v3.9.28 - Changes (2026-12-03)

Change record: `2026-12-03 | Buddy | Muse | Muse Spark | Filler volume slider in the dashboard and the player, synced.`

## NEW in v3.9.28: a volume slider for the filler music

- **The dashboard Filler music section has a Filler volume slider, and so does the player (Settings, Filler music).** Both sliders drive the same setting, so moving one moves the other on the next sync: the dashboard sends a `filler-volume` player command (0..1, validated server-side), the player saves it and reports it back in its sync body, and the dashboard poll writes it back to its slider (only when the host is not dragging it, like the other filler controls).
- **The filler volume is a separate setting (`fillerVolume`, default 0.9), not the karaoke volume.** It multiplies only the filler paths: local filler through `applyGain` (only while the current track is a filler pseudo item) and Spotify filler through `applySpotifyVolume` (only while a Spotify filler track is playing). Karaoke tracks keep using the Player volume slider (`state.volume`) unchanged. Moving the slider while filler is playing changes the volume live.
- **It persists as a global setting** (like the filler folder name: one Mac, one output level), so it survives player reloads and stays the same across venues.
# Karaoke Request System v3.9.27 - Changes (2026-12-03)

Change record: `2026-12-03 | Buddy | Muse | Muse Spark | Crossfade durations split: 6 s between consecutive songs, 3 s for initial start and stop.`

## NEW in v3.9.27: songs crossfade over 6 seconds; starting and stopping filler fades over 3 seconds

- **Two named fade durations replace the single 2 second fade.** `FADE_MS` is now 3000: the plain fade for starting filler from silence and stopping it to silence. `CROSSFADE_MS` is 6000: the crossfade between consecutive songs. Both are named constants at the top of the fade block in `public/player/app.js`, so either is one edit to adjust.
- **A track ending now crossfades into what follows.** When a song ends, the next singer's track fades in over 6 seconds (`onTrackEnded` passes `CROSSFADE_MS` into `loadTrack`, which drops the gain to 0 before playback starts and ramps it up), and the filler that follows a finished song fades in over 6 seconds the same way, local or Spotify. When a filler track ends and a waiting singer takes the stage, that singer fades in over 6 seconds too.
- **Filler giving way to the next singer fades out over 6 seconds.** `loadTrack` fades a playing filler out over `CROSSFADE_MS` before the singer's track starts, and the same applies when the host presses Play/resume while filler is playing and when a Spotify filler track ends with a singer waiting. The outgoing fade is the crossfade there, so the incoming singer starts at full volume.
- **Starting filler from silence and stopping it still use the 3 second fade.** Toggling filler on or off (`setFiller`), and the dashboard filler-source / playlist switches, use the plain `FADE_MS` default. A host-started song (Next button, clicking a queue item) is unchanged and starts at full volume.
- **The fade mechanism is unchanged.** Same `rampTo` stepping, same generation counter, same gain stages. One honest limit: local audio shares a single gain stage, so the crossfade is sequential, not a sample-level overlap of two tracks at once (the side that still has audio fades over 6 seconds; when the outgoing track has already ended, the incoming one fades in over 6 seconds). A true overlap would need a separate gain per track, which is future work, not this change. Video tracks with no decoded audio buffer play through the video element rather than the gain stage, so the incoming fade-in does not apply to them.

## How to test

- Play a karaoke song and let it end: the next song (or the filler, with auto music on) should swell in over about 6 seconds, not cut in at full volume.
- While filler is playing, press Play to bring the next singer up: the filler should fade out over about 6 seconds, then the song starts.
- Start filler from silence (toggle filler on) and stop it (toggle filler off): the fade in and out should each take about 3 seconds.

# Karaoke Request System v3.9.26 - Changes (2026-12-03)

Change record: `2026-12-03 | Buddy | Muse | Muse Spark | Auto play after song end: the player advances when a track ends, even with the tab in the background.`

## NEW in v3.9.26: auto play after a song ends works with the player tab in the background

- **Root cause: the end of a track was only noticed by the `requestAnimationFrame` loop.** `tick()` checks the play position against the track duration, and that was the only end-of-track detection in the player: no `onended` handler, and the SoundTouch pipeline's own end signal (`filter.onEnd()`, called when the audio pipeline runs dry) was left as a noop because `startAt()` built the `SimpleFilter` with no callback. Chrome pauses `requestAnimationFrame` for a hidden tab, so during a show, with the host working in the dashboard tab and the player tab in the background, `tick()` stopped running, the song's end was never noticed, and the player sat in dead air: no filler, no next singer. The position check itself was verified sound (a Node simulation of the vendored SoundTouch pipeline shows `sourcePosition` reaches the full duration and the threshold is crossed); it was the delivery, rAF-only, that failed.
- **The player now listens to the audio pipeline's own end signal.** `startAt()` passes `onAudioPipelineEnded` as the `SimpleFilter` callback, so when the pipeline's output runs dry the player advances at once. The audio callback keeps firing in a background tab, unlike `tick()`. The callback only acts while a track is actually playing and the source is nearly consumed (within 2 s of the duration), so a spurious empty buffer mid-track, or a stale callback from a node replaced by a seek, cannot end the song early. Verified against the real vendored pipeline in Node: the callback fires when the last audible frame is delivered, the gate passes at the true end, and it blocks a mid-track empty buffer.
- **A re-entrancy guard stops the advance from running twice.** The end of a track can now be reported twice (tick's position check and the pipeline callback, at nearly the same moment). `onTrackEnded()` sets a `trackEnding` flag synchronously on entry and ignores a second call for the same track; the flag clears when a new track loads (`finishLoad`), so the next track's end is processed normally. Without it, the same song could be marked sung twice and the filler started twice, racing the next singer.
- **A video track whose audio could not be decoded now ends via the element's own `ended` event.** Such a track has no audio pipeline, so its end was also only seen by tick's video branch. The listener only advances video tracks with no audio buffer; audio-driven tracks are handled by the pipeline callback.
- **A filler track that cannot restart no longer strands waiting singers.** When a filler track ended and `startFillerTrack()` failed (no filler folder picked, no files), `onTrackEnded()` returned without starting a waiting singer. It now falls through to the waiting singer, matching the queue-item branch, which already did this.

## How to test

- Play a karaoke song with auto music ON and filler on; let it end naturally. The filler music (or the next singer) should start promptly with no dead air. Repeat with the player tab in the background (dashboard tab in front): the advance must still happen.
- With singers waiting and no filler folder picked, let a filler track end: the next singer should take the stage instead of silence.
# Karaoke Request System v3.9.25 - Changes (2026-12-03)

Change record: `2026-12-03 | Buddy | Muse | Muse Spark | CDG tester page: load a CDG and watch the decoder paint it, with full stats.`

## NEW in v3.9.25: a CDG tester page, so a black CDG canvas can be diagnosed instead of guessed at

- **`/player/cdg-tester.html` is a standalone diagnostic page.** Bruce is on v3.9.24 and the CDG painter is still black for "December, 1963 (Oh, What a Night)" by The Four Seasons, a Sound Choice file he confirms has CDG graphics, even after v3.9.23 sent the CDG bytes to the singer display. The singer name and title display; only the CDG does not paint. This page narrows it down without touching the singer display's rendering path.
- **Three ways to load a CDG.** A direct `.cdg` file picker (fastest check: does this file paint at all?), a library track picker that follows the player's real load path (zip mp3+cdg pair via JSZip, or a loose mp3 with its sibling .cdg, resolved through the picked karaoke folder), and a BroadcastChannel listener that mirrors the singer display exactly: it takes the operator's `song` message, uses `msg.cdgData` when present (source `bc-bytes`) and falls back to fetching `msg.cdgUrl` (source `bc-fetch`, same 3-attempt retry as singer.js). If the tester paints but the singer display stays black, the singer window is the problem; if the tester stays black too, the bytes are.
- **Live stats panel.** CDG bytes, total 24-byte packets, graphics packets (first byte 0x09), non-graphics packets, first-byte counts, per-instruction counts (memory preset, tile block, CLUT low/high, tile XOR, and unknown instructions), first/last graphics packet, duration, playhead, packets processed, canvas display state, non-black pixel count and distinct colors actually on the canvas, non-black palette entries, and an error list. A file whose packet counts look healthy but shows 0 non-black pixels decoded fine and painted nothing, which points at the palette, not the file.
- **Playback controls.** Play/Pause (300 packets per second against a local clock, like the singer display), Restart, Step +1s, and "Render full file now", which decodes every packet at once: if that paints but Play does not, the clock is the problem, not the bytes.
- **BroadcastChannel + load log.** Every `song` and `state` message received is logged with its cdgData size, cdgUrl presence, and cdgEmpty flag, so a song the operator plays but the display never hears is visible instead of silent. `window.__cdgTester()` exposes the live stats, like `window.__singer()`.
- **Linked from the player page.** A small "CDG Tester" link sits next to the Singer display button in the player header.

## How Bruce should test it

Open `/player/cdg-tester.html`, load the December 1963 track (search the library for "December 1963", or pick its `.cdg` file directly), press Play, and read the stats (bytes, packets, graphics packets, source, non-black pixels) and report them back. Or just play the song in the operator tab with the tester open: it listens on the BroadcastChannel and paints the same song message the singer display gets.

# Karaoke Request System v3.9.24 - Changes (2026-12-03)

Change record: `2026-12-03 | Buddy | Muse | Muse Spark | JSON body limit raised so the songbook CSV upload fits.`

## NEW in v3.9.24: the songbook CSV upload no longer fails with "entity too large"

- **The JSON body limit is 25 MB, up from 2 MB.** The songbook upload sends the whole CSV as JSON; the v6 file is 3.3 MB, so the old 2 MB limit rejected it with 413 "entity too large" before the endpoint's own 20 MB check ever ran. The chunked catalog/backup uploads stay ~1.5 MB per chunk and are unaffected; the songbook endpoint still enforces its own 20 MB.

# Karaoke Request System v3.9.23 - Changes (2026-12-03)

Change record: `2026-12-03 | Buddy | Muse | Muse Spark | CDG bytes sent to the singer display, no more blob URL fetch.`

## NEW in v3.9.23: the CDG bytes travel with the song, not a blob URL

- **The operator now sends the CDG bytes themselves in the song message.** The singer display was fetching the .cdg from a blob URL the operator created, but a blob URL is not reliably fetchable from the singer display (a separate window), so the fetch failed and the lyrics never painted even though the file has graphics. The bytes now travel over the BroadcastChannel (structured clone) and work in any window; the blob URL stays as a fallback for an old operator. The singer display prefers the bytes when they arrive and only fetches the blob URL when they did not.
- **The singer display reports how its CDG arrived.** `window.__singer()` now includes `cdgSource` ('bytes', 'fetch', or 'none'), alongside the existing `hasCdgData`, `cdgBytes`, `cdgGraphicsPackets`, and `canvasDisplay`, so a song with no lyrics can be diagnosed without guessing.

# Karaoke Request System v3.9.22 - Changes (2026-12-03)

Change record: `2026-12-03 | Buddy | Muse | Muse Spark | Songbook upload back in the Database menu, catalog 200k cap removed.`

## NEW in v3.9.22: the songbook upload is back, in the Database menu

- **The Database menu has a "📖 Update Songbook" option.** The Singer Songbook section was removed from the dashboard in v3.9.20 on the understanding that the Database button covered it, but it does not: "Update / Replace DB" replaces the SHARED library (all 373k tracks), not the singer songbook. So re-uploading the songbook CSV through the Database button went to the shared library and singers still saw the 200,000-song library catalog. The new option uploads the curated CSV (Artist,Title) for the active venue to the songbook endpoint, so singers search only those songs. Owner-only, like the rest of the Database menu.

## NEW in v3.9.22: the singer catalog is no longer capped at 200,000

- **`cleanPlayerCatalog` no longer slices to 200,000.** The old cap truncated the library catalog (373,368 tracks) so the singer page showed exactly 200,000 even when the full library was the catalog. The backup was uncapped in v3.9.17; the catalog matches it now, so the singer page shows the true count: 96,006 with the songbook set, 373,368 with the full library. A songbook (96k) was never affected by the cap.

# Karaoke Request System v3.9.21 - Changes (2026-12-03)

Change record: `2026-12-03 | Buddy | Muse | Muse Spark | Add Rotation only in the live queue, accepted requests land in the player at once, player settings tidy-up, Spotify shuffle 200 tolerated.`

## NEW in v3.9.21: Add Rotation lives only in the live queue area

- **The "Add Rotation" button is removed from the dashboard Player section.** The live queue (Tonight's Rotation) area already has its own Add Rotation button, so the Player section's copy was a duplicate. "Start Next Rotation" stays in the Player section.

## NEW in v3.9.21: accepted requests land in the player at once

- **Accepting a request adds it to the player queue immediately.** The player used to pick up dashboard commands only on its 5 s poll, so an accepted request could take up to 5 s to appear. The dashboard now wakes the player tab over the link BroadcastChannel the moment a command is queued, and the player polls at once (a `pollNow` that also re-polls at once if a round is already running). The server poll stays the single source of truth and the fallback when the player is in another browser, so a command is never applied twice.

## NEW in v3.9.21: player settings tidy-up

- **The "New singer placement" box is gone from the player Settings.** The dashboard is the main queue determination, so the player's placement setting was redundant. The player now always places new singers at the bottom of the rotation (the previous default); the dashboard's accept and queue controls decide placement.
- **Filler and Spotify are separate settings columns.** The Spotify settings (Client ID, Link/Unlink, playlist) were stacked under Filler music in one tall column; they now have their own column, so Singer display, Ticker, Filler music, and Spotify are about the same height and the Settings section takes up less vertical space.

## NEW in v3.9.21: Spotify filler tolerates a 200 from the shuffle endpoint

- **The filler no longer fails when Spotify's shuffle endpoint returns 200 with a plain-text body.** The shuffle endpoint returns 204 normally, but for the Web Playback SDK device it returns 200 with a short plain-text body (e.g. "tXD06esFMWTLltDK7zXoLA-gbAE"), which the API client treated as an error and stopped the filler. A command (PUT/POST/DELETE) that returns 2xx is now treated as a success even when the body is not JSON; only a data read (GET) still throws on a non-JSON body.

## NEW in v3.9.21: Edit track has Artist, Title, and Album only

- **The Edit track dialog now edits Artist, Title, and Album.** Genre and Notes / keywords are gone from the dialog; Album is new, and it writes back to the LYRX XML (`albm`) with "Sync changes to LYRX XML" like the other fields. The library search now covers the album too (and its placeholder says so).

## NEW in v3.9.21: the songbook survives an install

- **The player can no longer wipe the songbook with the library catalog.** After an install the player reloads and bumps its catalog version, so it tried to push the library catalog before it had learned (from the inbox) that a songbook is set, and that push overwrote the songbook, forcing a re-upload of the CSV. The server now refuses a library-catalog push while a songbook catalog is set (it reports success so the player marks the version synced and stops retrying).
- **The uploaded songbook CSV is kept on the server.** When the owner uploads the CSV, the raw file is saved next to the parsed catalog (`players/<venueId>/songbook.csv`), so the songbook source is retained across installs like the karaoke database. Clearing the songbook removes the CSV too.

---

# Karaoke Request System v3.9.20 - Changes (2026-12-03)

Change record: `2026-12-03 | Buddy | Muse | Muse Spark | Spotify playlists reach the dashboard (the player sync now carries them).`

## NEW in v3.9.20: the dashboard playlist picker shows your playlists

- **The dashboard Spotify playlist picker shows your playlists.** The player fetched the playlists into its own list (which filled the player's picker) but never wrote them to the player state that syncs to the server, so the dashboard's picker always saw an empty list. The fetch now keeps both in sync, and unlinking clears both. The dashboard picker shows the playlists once the player has synced after linking.

---

# Karaoke Request System v3.9.19 - Changes (2026-12-03)

Change record: `2026-12-03 | Buddy | Muse | Muse Spark | Spotify api() reports a non-JSON response body instead of a bare JSON parse error.`

## NEW in v3.9.19: Spotify API errors say what Spotify actually returned

- **Spotify API errors are diagnosable.** The Spotify Web API client read every response with `res.json()`, so a non-JSON reply (a stale token, a proxy error page, a plain-text reply) surfaced as a bare "Unexpected token ... is not valid JSON" with no hint of what came back. It now reads the body as text first and, when the body is not JSON, throws an error naming the endpoint, the status, and the first 120 characters of what Spotify actually returned.

---

# Karaoke Request System v3.9.18 - Changes (2026-12-03)

Change record: `2026-12-03 | Buddy | Muse | Muse Spark | Spotify OAuth scopes gain user-read-private so /me returns the product field and a Premium account is recognised.`

## NEW in v3.9.18: Spotify Premium is recognised

- **Spotify Premium accounts are recognised.** The player's Spotify login was not asking for the `user-read-private` scope, and Spotify's `/me` endpoint only returns the `product` field (premium/free) when that scope is granted. Without it the player could never see that an account is Premium and always reported "free account", even for a Premium account. The scope is now requested. After updating, Unlink and re-Link Spotify once in the player (the existing login was granted without the scope), and the filler status should read Premium.

---

# Karaoke Request System v3.9.17 - Changes (2026-12-03)

Change record: `2026-12-03 | Buddy | Muse | Muse Spark | Track picking moves to the admin dashboard (picker with Artist/Title/Album/Key/Time, server library search, full-library backup), player two-column layout (Preview+Library left, controls+Queue right), songbook moves to the dashboard (owner-only), Tonight's Rotation and the player Queue are linked mirrors, Change file in both places.`

## NEW in v3.9.17: pick tracks in the dashboard, and the rotation is one queue in two places

- **Track picking moves to the admin dashboard.** Accept in New Requests opens a track picker IN the dashboard (not a version dialog in the player). The picker searches the server's library database and shows a table with Artist, Title, Album, Key, and Time, with a manual search pre-filled with the requested title and artist (editable). Once a track is attached, the request moves to the player, which adds it to its queue (with the singer's pitch, under the same placement/rotation rules) and acks the request. The player no longer opens a version dialog. A repeat request from the same singer for the same song is still a one-click add with no picker (the remembered pick is checked in the dashboard first). A request with no matching version goes to Needs Attention with the reason, with Dismiss and Accept (retry the pick). The 5-song cap and duplicate guard are enforced at pick time.
- **The dashboard searches the full library.** A new admin endpoint (`GET /api/admin/venues/:id/library-search`) searches the server's library backup, accent-insensitively, in two modes: exact versions (same artist, same title or title + parenthetical tag, the singer's track first) and free-text search. Results are capped at 50. The library backup no longer caps at 200,000 records (the full 373,368-track library is stored and searchable), and the import now reads the XML `duration_ms` into the library record (as `durationMs`) so the Time column shows a duration when the database has one (about 11,500 tracks) and is blank otherwise.
- **Player layout, two columns (Bruce's confirmed layout).** Left column top to bottom: Preview (the singer-display mirror), then Library. Right column top to bottom: Player controls, then Queue (nestled directly underneath the controls). The Library is the same width as the Preview (both fill the left column); the Queue sits next to the Library (right column, adjacent).
- **The songbook moves to the admin dashboard (owner-only).** The songbook upload/clear/status panel is gone from the player. The owner uploads the curated songbook CSV in the dashboard; the server parses it (same RFC 4180 parser, same dedupe, same stable `sb:` ids) and stores it as the singer catalog. The player never overwrites a songbook catalog with the library-derived one while one is set (it reads the server's `songbookSet` flag on every poll); when the songbook is cleared, the player re-pushes the library catalog at once. Singers see the songbook when set and the full library otherwise, exactly as before.
- **Tonight's Rotation and the Queue are linked mirrors.** When the browser player is on, the dashboard's Tonight's Rotation shows the player's queue (same items, order, and rotation divider), and changes sync both ways: drag-and-drop reorder, rotation controls (Start Next Rotation / Add Rotation, and the rotation divider arrows and drag), pause-singer, and per-item actions (move up/down, edit, remove, mark sung, Change file) work in both places and the other side updates. The dashboard sends queue mutations to the player as commands (new `queue-move`, `queue-move-to`, `queue-remove`, `queue-mark-sung`, `queue-change-file`, `queue-move-boundary`, `queue-move-boundary-to`, `queue-edit`, `queue-clear` types); the player keeps pushing its queue state on every poll. The player Queue also gains drag-and-drop (rows and the Next Rotation divider), matching the dashboard. When the browser player is off, Tonight's Rotation is the server-local queue exactly as before.
- **Change file is in both places.** The Queue keeps the "Change file" action, and Tonight's Rotation gains the same action. Both open the dashboard track picker (Artist, Title, Album, Key, Time, manual search); the new pick replaces the attached track and the change syncs to the other side. A Change file tap in the player asks the dashboard to open the picker (over the link BroadcastChannel when the dashboard is in the same browser, and via a server `pendingChangeFile` flag the dashboard picks up on its next poll).
- **The version shows on the dashboard and the player.** A small version label (e.g. "v3.9.17") sits in the dashboard nav bar next to the venue name and in a footer at the bottom of the player, populated from GET /api/config so it always reflects the running server version.
- **The preview mirror recovers on its own when it misses a song.** The singer display (and the preview mirror iframe in particular) used to depend on catching the one song broadcast at song start, plus two 'hello' asks at load; if it missed those, it showed nothing until the next song. It now keeps asking for the song every 2 s until one arrives, the operator re-broadcasts the playing state every 3 s (with the track id, so the display can tell when it is showing a stale song and re-ask), and a failed CDG fetch is retried before the display falls back to the song title. A `window.__singer` debug hook exposes the display's internal state for tests.

---

# Karaoke Request System v3.9.16 - Changes (2026-12-03)

Change record: `2026-12-03 | Buddy | Muse | Muse Spark | Chunked backup/catalog pushes no longer race with themselves (per-kind in-flight guard); library backup shows a progress bar.`

## NEW in v3.9.16: the backup can no longer fail with "Backup chunk 0 is missing", and it shows its progress

- **Chunked pushes are serialized per kind.** The poll loop and the "Back up now" button both call the same push, and a slow push (the full 373k-record library is many ~1.5 MB chunks) used to be started twice: the first push to finish deleted the chunk dir, and the second one's finalize found chunk 0 missing and failed with 400. `pushCatalog` and `pushBackup` in `lib/serverlink.js` now refuse to start a second push of the same kind while one is in flight (the second call reports `skipped` + `inFlight`); the first push completes alone, and the dirty/version state is untouched, so the next poll retries whatever is still due. The 60 s throttle is unchanged; the guard is what stops the duplicate. "Back up now" clicked while a poll backup is running now says "A backup is already running." instead of starting a second push.
- **The backup shows a progress bar.** `pushChunked` reports progress (chunk index out of total chunks) through a callback, and the backup status area shows a progress bar plus "Backing up... chunk X of Y" while the push runs, then "Library backup saved to the server." when it finishes. The catalog push reports the same way (it shares `pushChunked`); its progress shows in the Show link status line, since the catalog has no dedicated status element.

---

# Karaoke Request System v3.9.15 - Changes (2026-12-03)

Change record: `2026-12-03 | Buddy | Muse | Muse Spark | Singer catalog is the curated songbook, not the full library (songbook CSV upload in the player, songbook pushed as the catalog, accent-insensitive version matching).`

## NEW in v3.9.15: singers search your curated songbook, not all 373k tracks

- **Singer songbook upload in the player.** A "Singer songbook" section (next to the Library) takes your curated songbook CSV (Artist,Title header, the cleaned v6 file). It parses in chunks so a 96k-row file does not freeze the tab, stores the songs in IndexedDB (a dedicated store, separate from the library), and shows how many songs it holds, which file it came from, and when it was uploaded. Uploading replaces the songbook; Clear removes it.
- **The songbook is the catalog singers search.** When a songbook is set, the player pushes the songbook as the venue's catalog (same chunked player-catalog endpoint) instead of the library-derived catalog, and stops pushing the library-derived catalog. With no songbook, the player pushes the library-derived catalog as before (the v3.9.12 audio-only filter stays as the fallback). The songbook is global, like the library, not per venue.
- **Songbook songs match library tracks by artist+title.** A songbook entry carries a stable synthetic id (`sb:` plus a hash of the folded artist+title), which rides along with the singer's request. The player matches it to a playable track in the full library, opening the version dialog when there are several versions, and the remembered-version one-click add still works. A songbook song with no library match goes to Needs Attention with the reason, as in v3.9.13.
- **Version matching is now accent-insensitive.** The songbook is ASCII (accents stripped when Bruce cleaned it) while library tracks may carry them, so `findVersions` now folds artist and title before comparing. The parenthetical version-tag rule is unchanged, so "Dancing Queen Bee" is still not a version of "Dancing Queen".

---

# Karaoke Request System v3.9.14 - Changes (2026-12-03)

Change record: `2026-12-03 | Buddy | Muse | Muse Spark | CDG video fix (track-matched zip pairs, empty-CDG status) + singer display (preview mirrors the singer display, lyrics full-screen, background and song text hidden while playing).`

## NEW in v3.9.14: CDG video renders, and the singer display is lyrics-first

- **CDG lyrics now reach the singer display.** The singer display fetches the .cdg from a blob URL the operator tab created, and the server's Content-Security-Policy (`connect-src`) did not allow `blob:`, so that fetch was blocked: the music played and the singer display stayed black, in production, for every CDG track. `connect-src` for /player/ now includes `blob:` (media-src already did). This was the actual cause of Bruce's report, found by running the browser suite against the real server (the earlier static-server repro had no CSP, so it did not show up there).
- **CDG tracks now play the right song from a zip.** The old code took the first mp3+cdg pair in a zip, which plays the wrong song when a zip holds several (the screen shows the right title, the speakers and the lyrics are another song). The player now matches the pair to the track (mp3 stem against the artist + title, then the title alone, then the zip's own file stem) and persists the matched pair on the track, so a multi-song zip plays the song the library entry refers to. A zip with one pair behaves exactly as before.
- **A .cdg file with no graphics is no longer a silent black screen.** When a CDG track loads and its .cdg file is empty or contains no graphics packets, the player says so in the status line ("No CDG graphics in ... The music plays without lyrics.") and the singer display shows the song title instead of a black canvas. The music still plays; the track is not marked missing.
- **The operator preview is now a live mirror of the singer display.** The stage's preview is an embedded copy of singer.html, so the operator sees exactly what the singers see: the same background when idle, the same lyrics while a song plays, the same ticker and overlays, updating live. The operator's own CDG/video surfaces are kept offscreen (not display:none, so a video track whose audio could not be decoded still plays its audio) because the code still drives them. The mirror is same-origin, so the server's framing policy now allows it: /player/ pages may frame same-origin pages, and singer.html allows same-origin framing (X-Frame-Options: SAMEORIGIN, frame-ancestors 'self'). Every other page keeps DENY / 'none'.
- **Lyrics fill the whole singer display, stretched to fill.** The CDG canvas and the video element are full-screen (width and height 100%, no letterboxing) while a song is playing.
- **While a song is playing, the singer sees only lyrics, the ticker, and the overlays.** The background image/video and the info text (singer name, song title, next-up line) are hidden during playback. When idle, or when a CDG has no graphics to show, the background and info text show as before. The message bar (show name/announcement) stays visible.

## Diagnosis note

- The CDG decode/render path itself was verified end to end in the headless harness with a synthetic CDG and a real CDG file (zip and loose pairs): the decoder, the operator tick, and the singer window's BroadcastChannel fetch all paint lyrics correctly when the server does not block the fetch. The defects found were three: (1) the server's CSP blocked the singer display's `blob:` fetch of the .cdg, so the singer display could never show lyrics in production (the headline cause of Bruce's report); (2) the first-pair zip matching above; (3) the silent failure on a .cdg with no graphics packets. All three are fixed here. A track that ends now also leaves the singer display on its last lyrics frame while the operator preview (the mirror) matches it, instead of the two disagreeing.

---

# Karaoke Request System v3.9.13 - Changes (2026-12-03)

Change record: `2026-12-03 | Buddy | Muse | Muse Spark | Request intake goes back to New Requests; Needs Attention holds only songs with issues; version dialog gains a manual search.`

## NEW in v3.9.13: new requests land in New Requests again

- **Requests land in the top New Requests section, whether the browser player is on or off.** `/api/request` no longer routes a request to the player's pending list when the browser player is on; it always goes to the local inbox. The 5-song cap and duplicate guard now count the inbox, the rotation, the player's synced queue, and the requests waiting in Needs Attention together, so a singer cannot dodge the cap by having songs in two places.
- **Accept in New Requests sends the request to the player.** The dashboard Accept calls a new venue endpoint (`POST /api/admin/venues/:id/inbox/:requestId/accept`). When the browser player is on, the request moves to the venue's pending list and an accept-request command is queued, so the player opens the version dialog for it (or adds the remembered pick with one click). Picking a version auto-adds it to the player queue and acks it out of the pending list. When the browser player is off, Accept joins the local rotation exactly as it always did.
- **Needs Attention is only the exception queue now.** It holds only songs the player could not add: no matching version in the library, a missing file, the singer at the 5-song cap, or a duplicate. Each item shows the issue/reason the player reported (a new `player-request-reason` endpoint), with Dismiss and Accept to retry the version pick. Its empty state no longer says new requests show up there.

## The version dialog gains a manual search

- **A search field, pre-filled with the requested title and artist.** The host can edit it, and the dialog re-searches the karaoke database and lists matching tracks to pick from, so a typo, alternate title, or different artist spelling in the request can still be found. The search is accent-insensitive (the same fold as the server's catalog search), so "Beyonce" finds "Beyoncé". Missing files, KCP streaming tracks, and audio-only files are left out; results are capped at 50.
- **The list on open is still the exact versions.** The search only takes over once the host edits it; clearing the search goes back to the exact versions. Picking a track from the search results adds it the same way, with the cap/duplicate guard enforced at pick time. The search works in change-file mode too, pre-filled with the queued song.

---

# Karaoke Request System v3.9.12 - Changes (2026-12-03)

Change record: `2026-12-03 | Buddy | Muse | Muse Spark | Filler controls and smooth transitions; auto music toggle; dashboard filler controls; filler folder picker; header venue name links to the singer website; audio-only files hidden from the library and the singer catalog.`

## NEW in v3.9.12: filler controls, auto music, and fades

- **Filler folder picker.** The player's filler settings have a "Pick filler folder" button (File System Access API, Chrome-only like the karaoke folder picker). It stores a separate folder handle in IndexedDB, distinct from the karaoke folder handle, and shows the currently selected folder name. The local filler plays audio files from that folder, read recursively and picked at random, never the same track twice in a row. The handle re-attaches across player reloads the same way the karaoke folder handle does (one-click Reconnect if permission lapses).
- **No library fallback any more.** If no filler folder is chosen, the local filler does NOT fall back to audio tracks from the library; it shows a status prompting the host to pick a filler folder. Audio-only files are not karaoke tracks (see below), so they are no longer treated as filler music either.
- **Dashboard filler controls (left half of the Player section).** The Player panel is two columns now: the left half is filler controls (source selector Local / Spotify, the Spotify playlist picker when Spotify, or the selected filler folder name when Local, a Start/Stop filler button, the auto music toggle, and a filler status line), and the right half keeps the transport (Play/Pause/Next, pitch, last seen), the rotation buttons, and Now Playing. The controls send new command types to the player (filler-source, filler-auto, spotify-playlist, following the existing PLAYER_COMMAND_TYPES pattern) and reflect the player's current filler state on every poll: source, on/off, auto toggle, status, folder name, Spotify link state, and playlists. The playlist options rebuild only when the list changes.
- **Auto music toggle (the master switch).** A persisted player setting, shown in the player's filler settings and in the dashboard's filler controls, default on. When it is ON and a karaoke song ends, the filler picks the next filler track and fades it in, EVEN IF singers are waiting in the queue; it fills the gap while the next singer gets ready, and the next singer's song starts when the host starts it (Play/Next), at which point the filler fades out. When it is OFF, there is no automatic filler; the filler only plays when manually started with Start filler. If the filler cannot start (no folder picked, Spotify not linked), the next singer takes the stage instead of dead air. The filler never starts while a singer is singing, only in the gap after a song ends.
- **Fades, about 2 seconds, both sources.** Starting the filler fades it in; pressing Stop filler fades it out instead of cutting off; a singer taking the stage fades the filler out first. Local fades ramp the audio element volume (Web Audio gain); Spotify fades ramp the Web Playback SDK volume in small steps. A newer fade supersedes an older one, so a host action always wins over a fade already running.
- **Spotify filler diagnosis.** The Spotify filler path was verified end-to-end in the headless harness with a linked account (stubbed SDK and API, as the v3.9.6 suite did): there is no code bug preventing it from starting. The only blocker is the account not being linked (the redirect_uri error Bruce hit was a Spotify app setting, not a code bug). The reason it did not start is now visible to the host in the dashboard's filler status line, not only in the player tab: a Spotify link error, a non-Premium account, a player not ready yet, and no Liked Songs are all surfaced there.

## The venue name in the dashboard header links to the singer website

- **The venue name itself is the link.** The header's venue label (e.g. "Village Idiot") is now a link to the venue's singer website, the same URL the QR code encodes (`<origin>/?code=<venue code>`), opening in a new tab. It keeps the gray badge with blue text, with a hover underline so it reads as clickable. The href is set wherever the label text is set, so it updates whenever the active venue changes. A venue with no code yet stays plain text with no href.

## Audio-only files are hidden from the library and the singer catalog

- **The library browser and search never list audio-only files.** Tracks with kind 'audio' are filtered where the library is displayed, so they do not appear in browse or search results. The filter is at display time, so it applies to the existing library immediately with no re-import.
- **The singer catalog excludes them too.** Audio tracks are left out of the catalog the player pushes to the server, so singers cannot request them. A library whose catalog was already synced pushes the filtered catalog once on upgrade (a one-time version bump), so this takes effect with no re-import either.
- **Playback is unchanged.** A track that is already queued still plays; this only changes what the library section and the catalog list.

---

# Karaoke Request System v3.9.11 - Changes (2026-12-03)

Change record: `2026-12-03 | Buddy | Muse | Muse Spark | Host-picked song versions; requests wait for Accept; remembered file picks; dashboard Player section loses Add a song and the queue display.`

## NEW in v3.9.11: the host picks which version of a song plays

- **Singer requests no longer auto-add.** A request from the website waits in the venue's pending list until the host Accepts or Dismisses it. The player used to add it on the next poll with the first exact artist+title match and no version choice.
- **Accept opens a version dialog in the player.** The dashboard's pending list has an Accept button per request. Accept sends the request to the player, which lists every version of that song in its library: same artist, same title or the title with a version tag ("Title (Remix)"), each row showing the title, the kind (CDG/AUDIO/VIDEO), and the file name so versions can be told apart. Missing files and KCP streaming tracks are left out. The host taps one version; it is added to the queue with the singer's pitch and the same placement and rotation rules as before, and the request leaves the pending list. The request's own track (the version the singer tapped) sorts first.
- **Remembered versions: one click, no dialog.** When a song is sung in the player, the singer's history entry now stores the karaoke file it was sung from (trackId and file path). When the same singer requests the same song again, the player looks that pick up and adds the same file with one click and no dialog. If the remembered file is gone or unplayable, the dialog opens so the host can pick another version. The 5-song cap and duplicate guard are checked at pick time in both paths; a blocked pick stays pending so the host can dismiss it.
- **Change the file of a queued song.** Player queue items have a "Change file" button. It opens the same version dialog for that song; picking a version swaps the queue item's file, keeping the singer, pitch, rotation, and position. If that song is the one playing, it restarts from the new file.
- **The dialog has a Dismiss path.** When no version of the song is in the library, the dialog says so and offers Dismiss, which drops the pending request on the server. Close / Not now leaves the request pending.
- **Dashboard Player section cleanup.** "Add a song" (the catalog search and its queue-add command) and the player queue display are gone from the Player panel; the queue lives in the player tab now. The remote transport controls stay (Play/Pause/Next, Start Next Rotation, Add Rotation, filler toggle, pitch), and so does the Now playing line. The pending list stays but is renamed "Needs Attention - Pending" (it was "Pending requests", which sounded the same as the "New Requests" inbox). The venue website banner field and the server 'ticker' command are unchanged. The song-library "Add Song to Database" modal is a different feature and is unchanged.

## Library backup no longer fails with a 413 (request entity too large)

Change record: `2026-12-03 | Buddy | Muse | Muse Spark | Library backup chunking is byte-aware so a chunk never exceeds the 2 MB body limit; server chunk cap raised to 1000.`

- **Chunking is byte-aware now.** The player uploads the library backup (and the mirrored catalog) in chunks of at most 5,000 records, but real library rows are bigger than the design assumed (long file paths and titles), so a full 5,000-record chunk's JSON could exceed the server's 2 MB body limit and Express rejected it with a 413 before the route handler ever ran. A failed chunk aborted the whole upload, so the backup never completed. A chunk is now cut when the next record would push its JSON past ~1.5 MB (measured as UTF-8, the way the server counts it), well under the limit even with the request envelope around it. The 5,000-record ceiling stays as a secondary cap. This applies to both the backup and the catalog upload, which share the same chunking.
- **The server accepts more chunks.** Smaller chunks mean more of them: a full 373k-track library can need several hundred. The server's chunk cap (UPLOAD_MAX_CHUNKS) is raised from 200 to 1000. The 2 MB JSON body limit and the 5,000-record per-chunk ceiling are unchanged.

---

# Karaoke Request System v3.9.10 - Changes (2026-12-03)

Change record: `2026-12-03 | Buddy | Muse | Muse Spark | Lazy zip check at playback; renumbered from v3.9.9 because Ken's fixes-phase1 branch took that number.`

## NEW in v3.9.10: the LYRX import is fast (lazy zip check at playback)

- **Import no longer opens zip files.** Resolving a zip track used to mean reading the whole .zip and parsing its entries with JSZip to confirm the mp3+cdg pair, one file read per zip track, about 750 tracks a minute on the real 373k-track library, so a full import took roughly 8 hours. Import now resolves a zip track by path only (the XML fnam, falling back to the existing filename search) and records it as found. The import produces the same library records (same ids, artist, title, genre, file paths) and the same progress reporting, just without the per-zip reads.
- **The zip contents are checked at playback time instead.** When a zip track loads, the player opens the zip (it has to read it anyway to play it) and finds the first mp3+cdg pair. A track whose zip is missing the pair, or cannot be opened at all, is marked missing right then, the status line names the track, and the queue moves on to the next song the way the Next button does. A track whose pair is found has its entries saved, so later loads use them directly. Tracks imported before this version already carry their entries and play exactly as before.
- **Non-zip tracks are unchanged.** Plain audio, video, and loose mp3+cdg pairs keep their existing existence checks.

---

# Karaoke Request System v3.9.8 - Changes (2026-12-03)

## NEW in v3.9.8: the ticker and singer-display look follow the venue

- **Player display settings are now per-venue.** The ticker (text, on/off, next singers, count, format), the background image and video, the overlays, and the logo are stored under the venue the player is running for, so each venue keeps its own look. Open the player for a different venue and that venue's settings show (defaults when it has never been set up); switch back and the first venue's settings are intact. The library, the Spotify account, the karaoke folder, and the LYRX XML handle stay shared across venues, as before.
- **One-time migration.** On first load after the upgrade, the current global ticker, background, overlays, and logo are copied into the current venue once, then the old global keys are cleared. Nothing else moves.
- **The overlays editor is now a dialog in the operator tab.** Edit Overlays opens a popup in the same tab instead of a separate window, with the same controls (list, Add/Remove/Up/Down, Clear, Load, Save as presets; text/image/video, font and color, file picker, 3x3 position grid, size/rotation/opacity). Edits still apply live to the singer display. `public/player/overlays.html` is gone.
- **The dashboard's Singer display ticker section is gone.** The player is the venue-specific editor now, so the dashboard copy was redundant. The venue's own ticker text field (the banner on the singer website) is unchanged.

---

# Karaoke Request System v3.9.7 - Changes (2026-12-03)

## FIXED in v3.9.7: "Sync changes to LYRX XML" could corrupt database.xml

- **Song titles with a dollar sign could be written wrong.** When an edited title, artist, or genre contained `$$`, `$'`, `$&`, or `` $` ``, the write-back treated those as special codes: `Cash $$ Money` lost a `$`, and `Song $' Title` broke the whole `<track>` line (duplicate attributes), which LYRX may refuse to load. The value is now written exactly as typed. The attribute match also checks the whole name, so `titl` can never match inside a longer attribute name.
- **First automated tests in the repo.** `npm test` now runs `tests/xmlwrite.test.js` (dollar-sign titles, XML special characters, other tracks left untouched). Found in the v3.9 review (docs/v3.9-review.md, finding 1).
- Still recommended: try a write-back on a copy of the real `database.xml` before using it on the live one.

---

# Karaoke Request System v3.9.6 - Changes (2026-12-03)

## NEW in v3.9.6: Spotify filler music

- **Filler music can now come from Spotify instead of the local folder.** Settings has a Filler music section with a source selector (Local folder, the default, or Spotify), a Spotify Client ID field, a Link Spotify account button, the linked account, and a playlist picker (your playlists, or Liked Songs). The dashboard's Start filler button still turns filler on and off; the source decides what plays. Spotify filler yields to a waiting singer at the next track boundary, exactly like the local filler does, and the volume slider drives the Spotify volume.
- **Spotify login uses PKCE (client ID only, no secret).** Clicking Link Spotify account opens Spotify's authorize page; Spotify redirects back to the player page, which exchanges the code for tokens and stores them in this browser only (IndexedDB). The access token refreshes itself before it expires. Unlink clears the tokens.
- **Spotify playback needs a Premium account.** The Web Playback SDK cannot play on a free account; if the linked account is not Premium, the player says so in the Filler music section instead of failing silently.
- **Register this redirect URI in your Spotify developer app** (Dashboard, your app, Edit Settings, Redirect URIs), exactly: `https://karaokesinger.bmacpherson.ddns.net/player/` — the player page itself handles the login return. The SDK loader is vendored (public/player/vendor/spotify-player.js), so the player still loads nothing from a CDN at show time except Spotify's own SDK iframe; if Spotify ever changes the loader, the CDN URL is https://sdk.scdn.co/spotify-player.js. The server CSP now allows api.spotify.com and accounts.spotify.com (connect) and sdk.scdn.co (frame) for /player/ only; every other page keeps the strict policy.
- **Local-folder filler is unchanged** and stays the default.

---

# Karaoke Request System v3.9.5 - Changes (2026-12-03)

## NEW in v3.9.5: LYRX-style Edit Video Overlays editor

- **One "Edit Overlays" button in the operator Settings opens a separate editor window**, mirroring LYRX's Edit Video Overlays dialog. The list shows every overlay with an enable checkbox and its name; Add (+), Remove (-), Up, Down reorder the list, Clear removes all of them (confirmed), and Load / Save as store and restore named presets in this browser.
- **Each overlay is a Text, an Image, or a Video.** Text overlays have a font family/size picker and a text color picker (the name is the text shown). Image/Video overlays have a file chooser; videos play muted on a loop on the singer display. Every overlay has a 3x3 position grid (top/middle/bottom, left/center/right), a Size slider (width as a percentage of the singer window for images/videos, font size for text), a Rotation slider in degrees, and an Opacity slider.
- **Changes apply live.** The editor saves to the player's IndexedDB and broadcasts on every change, so the singer display updates as you drag a slider. Overlays sit above the background and below the message bar, ticker, and full screen button; disabled overlays are not rendered. A fresh singer window shows the stored overlays even with no operator tab open. Nothing is uploaded to the server.
- **The old single logo is now one overlay.** On first load after the upgrade, if a v3.9.3 logo is set and the overlays list is empty, it is imported as one enabled overlay named "Logo" positioned top-left, and the old logo setting is cleared so it is never duplicated. The background image/video settings are unchanged and separate from overlays.

---

# Karaoke Request System v3.9.4 - Changes (2026-12-03)

## FIXED in v3.9.4: the singer-display ticker now scrolls

- **Ticker restart was wiping its own duration.** `updateTicker()` set the animation duration, then reset the animation with the `animation` shorthand, which resets every animation longhand including the duration back to 0s, so the ticker never moved. The duration is now set after the shorthand reset, and the stylesheet rule carries a real default duration (30s) so the ticker scrolls even before JavaScript sets one.

## CHANGED in v3.9.4: operator page layout

- **The song preview is one quadrant now.** The preview (CDG canvas, video, lyrics, now/next lines) sits in the top-left quadrant of the page and the player controls (progress slider, time, transport buttons, volume, pitch) sit in the right quadrant next to it, instead of the stage taking the full width. No controls moved functionally; every ID and all event wiring are unchanged.
- **The karaoke folder and show link sections moved to the bottom of the page**, after Settings. Library, Queue, Load a track directly, and Settings keep their relative order below the top row.
- **When the folder picker is unavailable, the page now says why.** Pick karaoke folder, Import LYRX database, and Pick database.xml file are greyed out when the browser cannot pick a folder, and the folder section now shows the reason where it can be seen: if the page is not on a secure connection (HTTPS), it says the picker needs HTTPS and to open the player at https://karaokesinger.bmacpherson.ddns.net/player/ instead of a plain http or LAN-IP address; otherwise it says to use Chrome.
- **The singer display's Full screen button hides completely while fullscreen.** It no longer fades out and back on mouse movement; it is display:none while fullscreen is active (exit with Escape or by closing the window) and returns as "Full screen" when fullscreen ends. The F key still toggles.

---

# Karaoke Request System v3.9.3 - Changes (2026-12-03)

## NEW in v3.9.3: singer display full screen and background/logo

- **Full screen button on the singer display.** Making the singer window full screen from the browser menu still left the address bar visible; the new "Full screen" button uses the Fullscreen API, which is what actually hides the browser chrome, so the singer sees only the video display. While full screen the button fades out a few seconds after the last mouse move and comes back on mouse move; the F key toggles too, and the button label follows the full screen state. If full screen is refused, the singer screen says so instead of failing silently.
- **Singer display background and overlays, set from the operator Settings.** The Singer display section now has a background image, a background video, and a logo/overlay image. Each is picked from a file input and stored as a blob in the player's IndexedDB, so it survives reloads and never leaves the browser (nothing is uploaded to the server). The singer display shows the background full-bleed behind the stage (video wins over the image when both are set, and plays muted on a loop) and the logo in the top-left corner, capped so it never crowds the lyrics. Each input shows the currently-set file name (or "none") and has a Clear button. Changes apply live to an open singer window and show in a fresh singer window even with no operator tab open.

---

# Karaoke Request System v3.9.2 - Changes (2026-12-03)

## FIXED in v3.9.2: the database.xml picker could silently fail to open

- **"Import LYRX database" no longer tries to open the file picker itself.** When `database.xml` is not at the folder root, the import first looks the folder up (an async step), and by the time it opened the picker the click's user gesture had expired, so Chrome refused to open the dialog with nothing visibly happening. The import now stops and tells you to click "Pick database.xml file..." instead, which opens the picker straight from the click, then click "Import LYRX database" again. If the XML is at the folder root, import still finds it directly and no picker is needed.
- **Non-Chrome browsers now show the player buttons as disabled.** Safari and Firefox cannot pick a folder or a file, but the "Pick database.xml file..." and "Import LYRX database" buttons stayed enabled and did nothing when clicked. They are now disabled with the "Use Chrome" notice, like the folder button already was. The player is Chrome-only.

---

# Karaoke Request System v3.9.1 - Changes (2026-12-03)

## FIXED in v3.9.1: the installer now copies the player and vendored libraries

- **install.sh skipped `public/player/` and `public/vendor/`.** The v3.9 update installed the new server and admin page but never copied the browser player files or the vendored Tailwind/qrcodejs libraries to `/opt/karaoke-system`, so `/player/` and `/vendor/*` 404'd on a server updated from v3.7: the player button opened nothing and the admin page loaded without styling or QR code generation. The installer now copies both directories on install/update (replaced wholesale, so no stale files survive), backs them up before an update, restores them on rollback, and fails loudly if they are missing from the source folder. If you updated to v3.9.0 already, just run the update again: `git pull && sudo ./install.sh`.

---

# Karaoke Request System v3.9 - Changes (2026-12-03)

## NEW in v3.9: the browser-only karaoke player

- **The player is now a Chrome tab served by this server (`/player/`), not a separate app.** It reads the karaoke folder and the LYRX `database.xml` straight from the Mac's drive (File System Access API), plays CDG/video/audio in the tab, and drives the singer display in a second window. Nothing is installed on the Mac and there is no player folder any more. Chrome only: Safari and Firefox cannot read a drive folder. The picked folder is retained in the browser (IndexedDB), so it re-attaches night to night without a new picker.
- **The dashboard is the whole show.** The Player panel opens the player tab (`/player/?venue=<id>`) and the singer display (`/player/singer.html`). Playback, pitch, add songs, rotation, filler, ticker, and the queue all live in the dashboard as before and drive the player through the server command queue. The library, LYRX import, metadata editing, XML write-back, and backup live in the player tab.
- **The Node player and its link token are gone.** The v3.7 player-link token (`POST /api/player/link`, the `/api/player/:venueCode/*` sync routes, the Generate link token UI) was removed. The browser player talks to the server with the host's own admin token (handed over from the dashboard tab when it opens, or entered in the player's own login form). The first sync for a venue turns the browser player on for it; the venue form has a "Turn off browser player" switch to revert to the local inbox.
- **Library backup on the server.** The player pushes its library (metadata only, never the song files) to the server as a backup, automatically when the library changes and on demand from the player tab. The dashboard Player panel shows the last backup time and track count. The player can restore the library from that backup. The catalog singers search (the mirrored player catalog) and the backup upload in 5000-record chunks, because the server caps JSON bodies at 2 MB and the real library is 373k tracks.
- **XML write-back.** Edits made in the player tab can be written back into the local `database.xml` ("Sync changes to LYRX XML"). The flow keeps a timestamped backup (`database.xml.bak-<timestamp>`) and writes a verified new copy first, then replaces the original (atomic rename when the XML lives in the picked folder). New tracks are appended with fresh ids.
- **Filler music in the browser player.** The dashboard's filler start/stop now plays random plain-audio tracks from the local library whenever no singer is singing. Filler yields to singers: it does not start while singers are waiting, and a singer request arriving during filler starts at the next track boundary instead of the filler looping. (Spotify filler and stems/key detection from the old Node player are not in this release.)
- **Singer requests and the 5-song cap work the same way**, now routed to the player's pending list when the browser player is on for the venue. The singer website itself is unchanged.

## REMOVED in v3.9

- The Node karaoke player repo is superseded (it stays untouched on GitHub for now). The server no longer accepts player-token auth, and `playerBaseUrl` is gone from the player state: the player is served by this server, so the dashboard knows its URL.

---

# Karaoke Request System v3.8 - Changes (2026-12-03)

## FIXED in v3.8: the five mediums (M1-M5) from the pre-deploy review

- **M1: a corrupt data file can no longer silently reset data or re-open owner registration.** The server validates every data file at boot (it must parse and have the expected shape) and refuses to start with a loud message when one doesn't. A corrupt file is preserved next to the original with a `.corrupt-<timestamp>` suffix instead of being overwritten. A finished setup with no owner account, and host data without an accounts file, also refuse to start. The setup wizard's owner creation stays gated on "no owner exists".
- **M2: suggestions and comments are capped, and notification emails are throttled.** Each host keeps only the newest 500 suggestions and 500 comments (older ones drop). Notification emails are throttled to at most one per host per kind every 15 minutes; the items are still stored and visible in the dashboard Messages section. Per-field length caps already existed (name 60, artist/title 120, comment text 2000).
- **M3: automatic data backups.** Every data write first copies the current file into `backups/` (at most one backup per file per hour; the newest 10 per file are kept). Bulk library imports and host deletion force a backup first. Restore is manual: stop the server, copy the backup over the live file, restart. See README "Backups" and `backups/README.txt`.
- **M4: no more CDN loads; Content-Security-Policy added.** Tailwind (Play CDN 3.4.17) and qrcodejs 1.0.0 are vendored into `public/vendor/` and served by the app. The server now sends a CSP header (`default-src 'self'`, plus `'unsafe-inline'` for scripts and styles, which the inline scripts and Tailwind's runtime style injection require). No page loads anything from an outside host any more; the only remaining `https://` URLs in the pages are plain links (Venmo, YouTube), not loads.
- **M5: passwords need 8 characters now, and logins are throttled per account.** New or changed passwords (setup, change-password, host creation, host reset) need at least 8 characters; existing passwords stay valid. Failed logins are throttled per account (10 failures in 15 minutes) in addition to the existing per-IP limit (20 in 15 minutes), so rotating IPs doesn't help a brute force. Unknown usernames are throttled the same way, so the throttle can't reveal whether a username exists.

## NEW in v3.8: QR codes with a white border + Save as PNG

- **Every QR code now has a 5px white border baked into the image** (the quiet zone), so it scans reliably even when downloaded or printed. The border is part of the PNG, not just on-screen padding.
- **Save QR Image button** next to each QR code (venue QR modal in the dashboard, singer-access step in the setup wizard). Downloads the bordered QR as a PNG named `karaoke-<venue-code>-qr.png`. The Print QR / Print QR Poster views use the same bordered image.

---

# Karaoke Request System v3.7 - Changes (2026-12-01)

## NEW in v3.7: Karaoke player sync (server side)

- **The karaoke player and the request system now talk to each other.** The player (a separate app, built in parallel) runs the show locally on the host's Mac and syncs with this server: it pushes its queue, now-playing song, pitch, rotation, and sung list, plus a mirror of its song catalog (artist/title/key/genre/trackId only, never song files). The server holds no audio, video, or CDG files, only that metadata.
- **Link a venue to a player.** In the dashboard, Venue > Modify Current Venue has a Player link section: Generate link token shows a token once (with a Copy button and the exact config.json sync block to paste into the player), and Revoke link cuts it off. The token itself is never stored: only its SHA-256 hash lives on the venue record, and the hash is never sent to any browser.
- **Singer requests go to the player when one is linked.** For a linked venue, a singer's request lands in the player's pending list (the player picks it up on its next poll) instead of the local inbox. The 5-song cap and duplicate guard count the pending requests plus the player's last-synced queue. A venue without a linked player works exactly as v3.6 did: local inbox, local rotation, nothing changes.
- **Song search follows the player.** When the venue has a mirrored player catalog, the singer song book searches that catalog (same bounded-term, accent-insensitive rules) and returns the trackId with each result, so the request can be matched to the player's track. Unlinked venues search the shared library as before. The response now says which one answered (`source: 'player'` or `source: 'library'`).
- **Player panel in the dashboard.** A Player button in the nav jumps to a new panel under the Sung Tonight list. For the active venue when linked, it shows the synced player state (now playing, queue grouped by rotation with the Next Rotation divider, pending requests) refreshed every 10 seconds, plus Next, Pause, Resume, pitch - / +, and a Dismiss button per pending request. When no player is linked, the panel says the venue works as before (local queue) and points at the Player link section.
- **Player API (the contract the player implements):** `POST /api/player/:venueCode/sync` (queue, nowPlaying, pitch, currentRotation, sung, optional catalog + catalogVersion), `GET /api/player/:venueCode/inbox` (pending requests + commands), `POST /api/player/:venueCode/ack` (confirm receipt). Auth is `Authorization: Bearer <token>` against the venue's token hash, compared timing-safe; missing or wrong token is 401, unknown venue code is 404. Admin endpoints: generate/revoke token, view the synced player state, queue a command (`next`, `pause`, `resume`, `set-pitch` with semitones clamped to -5..+5), dismiss a pending request. All player endpoints are rate-limited with the public limiter.

## FIXED in v3.7: H1 and H2 from the pre-deploy review

- **H1: the setup wizard's song endpoint was owner-only in name only.** `POST /api/setup/songs` had `requireAdmin` but no `requireOwner` and no check that setup was still incomplete, so any host could add songs at any time after setup, bypassing the owner-only library rule. It now requires the owner, returns 400 once setup is complete ("Setup is already complete..."), and slices artist/title to 200 chars like the other song endpoints.
- **H2: the server no longer listens on the network by default, and a failed certbot can no longer slip past.** The default `BIND_HOST` is now `127.0.0.1` (was `0.0.0.0`), and `install.sh` pins `BIND_HOST=127.0.0.1` in `.env` on every install/update, not just inside `setup-web`. A certbot failure in `setup-web` now prints a prominent failure banner and exits non-zero, so the operator cannot miss that HTTPS is not live.

## v3.7 addendum (2026-12-01) - player sync review note

See AUDIT.md for the review note on the new player endpoints (token hashing, timing-safe compare, rate limiting, no song files accepted) and the H1/H2 fixes. Test record in TESTS.md.

---

# Karaoke Request System v3.6 - Changes (2026-12-01)

## NEW in v3.6: Setup wizard renames the placeholder venue

- **One venue after setup, not two.** A fresh install used to start with a placeholder venue called "Default Venue", and the wizard's venue step added the venue you typed as a second one, so a new owner had a spare venue (and a spare current-month poll) to delete by hand. The wizard step now renames the placeholder instead: if you still have only the placeholder, it takes the name and color you type, keeps its venue code and its default poll, and no second venue is created. If the placeholder is already gone (renamed, deleted, or a v2 upgrade with real venues), the step creates a venue as before.

## NEW in v3.5: Rotation auto-advance, keep singers on next rotation, Add Rotation, Singer Mode one-tap add, sticky footer fix

- **Rotation advances itself.** When every singer in the current rotation has sung (marked Sung) and a later rotation is waiting, the dashboard moves to the next rotation on its own. No more tapping Start Next Rotation after the last singer of the night. Paused singers don't block it: they keep their old rotation number and are skipped by the check. If nobody is waiting in a later rotation, it stays put.
- **Start Next Rotation keeps your singers.** It used to delete anyone still left in the current rotation. Now it moves them into the next rotation instead, so a mistaken tap costs nothing: move the boundary back and they're where they were. The confirm dialog says so now.
- **Add Rotation button.** The purple "Next Rotation" divider bar can disappear if every next-rotation song gets moved up with the arrow. When it's gone and the current rotation has at least 2 singers, an **＋ Add Rotation** button appears under the queue: it splits the last singer of the current rotation into a new next rotation, which brings the bar back. From there the arrows and drag work as before.
- **Singer Mode adds in one tap.** In the dashboard's Singer Mode, tapping a song in the search results now adds it to the rotation and closes the dialog right away, the way singers adding their own songs works. The green "+ Add to Rotation" button at the bottom is gone. If the singer's name and initials aren't filled in yet, tapping a song shows a hint to fill them in first, then tap the song again.
- **Sticky footer gap fixed.** The pinned buttons at the bottom of the long dialogs sat a few pixels above the bottom edge, with scrolling list items visible underneath them. The dialog boxes no longer have bottom padding under the button bar, so the bar sits flush at the very bottom. Same 13 dashboard dialogs plus the singer's My Song History dialog.

## NEW in v3.4: Poll history delete + clear, newest first, sticky dialog buttons

- **Poll history: delete one month, or clear it all.** In the dashboard, **Theme Poll > View Poll History**, every month now has its own 🗑️ Delete button, and the bottom of the list has a **Clear All History** button. Both ask for confirmation first: deleting one month names the month and venue ("Delete the poll for December 2026 at Village Idiot?"), and clearing all names the count and says it covers all venues including the current month's live poll. Deleting a month removes that month's poll and its votes; clearing all removes every poll, and the host recreates one by saving a poll in Poll Manager. Both are per-host: a host can only delete their own polls.
- **Poll history is newest first now.** The list used to run oldest first, so the most recent poll was at the bottom. It now lists the most recent month at the top and the oldest at the bottom.
- **Dialog buttons stay at the bottom.** Every long dialog box in the dashboard (Songs, Database import, Settings, Owner portal, Messages, Hosts, Singer History, Poll Manager, Poll History, venue form, QR, Singer Mode, singer detail) and the singer's My Song History dialog now pins its buttons to the bottom of the box, so Close / Save / Load More are always visible while the list above scrolls. Short dialogs (change password, add/edit song, edit queue entry) already fit on screen and are unchanged.
- **v3.3 was superseded before install.** v3.3 was packaged but never installed; v3.4 includes everything in v3.3 (manager role, Owner portal, per-venue tips, owner-only song adds) plus the changes above. Install v3.4, not v3.3.

## NEW in v3.3: Manager role, Owner portal, per-venue tips, owner-only song adds

- **Manager role.** The owner can designate a host as a **Manager** (or back to Host) in the Hosts screen, or pick the role when creating an account. Managers can create other host accounts and reset host passwords. They cannot delete hosts, change roles, touch the song library, or touch any server-wide setting. Managers always create regular hosts, never other managers. A manager can only reset a regular host's password, never the owner's or another manager's.
- **Owner portal.** SMTP (Server Email) and the server-wide footer options moved out of the shared Settings screen into a dedicated **👑 Owner** portal in the nav, owner-only. You checked under a test account and confirmed hosts never saw the SMTP settings, the v3.2 gating was working. The move is still worth doing: it puts owner-only settings in their own place instead of inside the screen hosts use, and it removes a latent weakness in how the section was shown (a one-way un-hide that never re-hid it). The portal is a separate modal that only the owner can open, and both endpoints refuse non-owners server-side.
- **Tips are per venue now.** The tip link, label, and on/off switch moved from host settings into the Venue screen (Modify Current Venue / Create New Venue), so each venue decides for itself whether singers see a tip button. Some venues don't want tips: leave the link blank there and no button shows. Existing venues keep their old tip settings automatically (they inherit the host's previous tip setup on first boot after the upgrade). The owner's footer toggle for tips is still the master switch on top of each venue's setting.
- **Only the owner adds songs, even from Messages.** The v3.2 exception is closed: hosts can no longer add a singer-suggested song to the library from the Messages section (the button is hidden for them and the endpoint refuses non-owners). Instead, the owner's Messages screen has a **My venues / All hosts** switch: All hosts shows every host's suggestions and comments, tagged with the host and venue, and the owner can add any of them to the library from there. The owner's Messages badge counts new messages across all hosts, so a singer asking for a song at any venue shows up. Hosts still manage their own messages (mark reviewed, decline, delete, mark read); the owner can do the same on a host's messages from All hosts.
- **What didn't change:** suggestion and comment links stay server-wide (owner footer toggles, in the Owner portal now). Hosts keep their notification email, singer request options, and history settings.

## NEW in v3.2: Owner vs host permissions + footer options

- **Hosts no longer see the song library.** The 📁 Database menu and the 🎵 Songs button are owner-only in the dashboard, and the server now rejects hosts on every song-library endpoint (browse, add, edit, delete, export, replace, import preview/confirm) with a 403. Hiding the buttons is not the only protection; a host who knows the API addresses still gets refused.
- **SMTP stays owner-only** (it already was: the Server Email section and its endpoints are owner-only). Hosts keep their own notification email address and singer request options. (v3.3: tip settings moved to per-venue; SMTP moved to the 👑 Owner portal.)
- **Owner footer toggles.** The owner-only "Footer options (all hosts)" section has four switches: Tip the Host button, Suggest a Song link, Leave a Comment link, and My Song History button. These are company-wide and act as a master switch: off here hides the item on every host's singer pages even if that host has it on; on here does not force it on for a host who has it off. Everything defaults to on, so upgrading changes nothing until the owner touches it. Stored in `server-settings.json` (backed up and restored by install.sh). (v3.3: the toggles moved to the 👑 Owner portal.)
- **Closed in v3.3:** the v3.2 exception that let a host add a singer-suggested song to the shared library from Messages. Only the owner can add songs now; the owner's Messages screen has an All Hosts view for that.
- **Install note:** while making these changes, a file edit in the middle of the work corrupted server.js (a function got duplicated with a mangled line, and one edit was silently lost). The file was restored from the verified v3.1 package and the changes re-applied one at a time, then diffed against v3.1 to confirm the only differences are the intended ones, and the full test suite re-ran clean. See AUDIT.md v3.2 addendum.

## NEW in v3.1: Messages — one email, one dashboard section

- **One short email per message, no details in it.** When a singer leaves a song suggestion or a comment, the host for that venue gets a single email that only says they have messages and to check the admin dashboard. Song titles, artist names, and comment text never leave the server in email.
- **Server email is set up once, for the whole server.** Whoever deploys the site enters the SMTP details (host, port, SSL, username, password, from address, site URL) in the setup wizard or in the 👑 Owner portal (owner only). It lives in `server-email.json`. If you upgrade from v3.0, your old per-host SMTP setup is adopted automatically on first boot, so nothing has to be re-entered.
- **Each host only enters their own email address** in Settings > Message Notifications. A host cannot see or change the server SMTP settings.
- **One Messages section in the dashboard** replaces the two separate Suggestions and Comments buttons. It has a single badge (new suggestions + unread comments) and one modal with a Song Suggestions section and a Comments section, with status / read / delete controls. (v3.3: adding a suggested song to the library is owner-only; the owner gets an All Hosts view.)

## SECURITY AUDIT in v3.1 (full report: AUDIT.md)

Before this release, the whole package was reviewed as if by a top-tier programmer, including the latest PHP and SQL attack classes. PHP and SQL don't apply directly (no PHP, no SQL database — storage is JSON files), and the equivalents were checked anyway. What was found and fixed:

- **CRITICAL — stored XSS, singer to admin.** A singer's name could break out of an `onclick` handler and run code in the admin's browser, stealing the login token. Every affected spot now uses `data-*` attributes instead of interpolating data into JS strings.
- **HIGH — logo upload stored XSS.** An `.html` file claiming to be an image could be stored and served same-origin. Logos are now validated by extension *and* magic bytes, saved under server-generated names, and served with `nosniff` + a sandbox CSP.
- **HIGH — no rate limiting.** Login (20 attempts / 15 min) and public writes (60 / min) are now limited, and the request inbox caps at 500.
- **HIGH — first-boot takeover window.** A non-interactive install no longer leaves the server ownerless: it generates owner credentials and prints them. The installer also warns to run the setup wizard right away when no owner exists.
- **MEDIUM —** security headers added; the 100 KB JSON body limit raised to 2 MB (big import confirms used to fail with a 413); login timing oracle closed (unknown usernames cost the same as real ones); logout now invalidates the token server-side and a password change invalidates other sessions; CSV exports neutralize formula injection; song search is bounded; request/queue/song fields are capped and duplicate guards are accent-insensitive; import parsing is capped and can't crash the server; poll votes are one per browser (cookie).
- **LOW —** Express query parser set to `simple` (prototype-pollution class); `verifyPassword` no longer crashes on a malformed hash; `setup-web` asks for the SSH port instead of assuming 22 (no more UFW lockouts) and validates the domain; backups now include `server-email.json` and `setup.json`; `.env` and secret files are 0600; `npm install` runs with `--ignore-scripts`.
- **Two more bugs the live tests caught:** the v3.0-to-v3.1 SMTP migration was silently dropping the old settings (fixed), and the `/uploads` security headers never ran because of middleware ordering (fixed).
- **Live-tested:** 60 automated checks against a fresh server, all passing (wizard, migration, auth + rate limits, logo validation, CSV guard, polls, email flow, import caps, logout/token invalidation). Details in AUDIT.md.

Accepted risks (documented in AUDIT.md): no full CSP yet (inline scripts + Tailwind CDN), no file locking, tokens never expire except on restart (now mitigated by logout/change invalidation), SMTP password at rest in `server-email.json` (0600, owner-only), no automated test suite in the package.

## NEW in v3.0: Easy deploy (install.sh, systemd, wizard, HTTPS)

- **One script installs or updates everything:** `sudo ./install.sh` from the extracted folder. It installs Node 20 LTS if needed (via NodeSource on Ubuntu/Debian), copies the code to `/opt/karaoke-system`, installs the `karaoke` systemd service, and starts it. It never touches your data (`songs.json`, `accounts.json`, `hosts/`). On update it backs up the current code first, under `backups/<timestamp>/`.
- **Rollback and password reset:** `sudo ./install.sh rollback` restores the last backup. `sudo ./install.sh reset-owner-password` sets a new owner password.
- **First-run setup wizard:** after install, opening the server in a browser walks through owner account, first venue, songs, singer access (venue code + QR code), and optional email notifications. Until setup finishes, pages redirect to the wizard. If no owner credentials are given at install, the wizard creates the owner, so a fresh install never ships with a default password. Upgrades from v2 log in with the existing admin password and keep their venues.
- **Public web access:** `sudo ./install.sh setup-web` sets up nginx as a reverse proxy, the UFW firewall (SSH 22, HTTP 80, HTTPS 443, SSH allowed first so you cannot lock yourself out), and a free Let's Encrypt HTTPS certificate for your domain. The app then listens on localhost only (`BIND_HOST=127.0.0.1`). If the domain's DNS is not pointing at the server yet, certbot fails gracefully, the site still works over HTTP, and you re-run `setup-web` once DNS is ready.
- **README.md** in the package documents install, update, rollback, troubleshooting, and where everything lives.

## NEW in v3.0: Additive song import (monthly updates)

- **Database menu > "Import Songs (add to DB)"** uploads a cover file (CSV) and ADDS to the library. Nothing is replaced. The old "Update / Replace DB" still exists for full replacements.
- **Review screen before anything is added:** every row is classified as New, Already in library, or Possible match, with the matching existing song shown. Possible matches cover same title by a different artist, same artist with a near-identical title (typo or version), and swapped artist/title. Matching ignores accents and punctuation.
- **Per-row decisions:** Add, Edit (fix the artist/title, then add), or Ignore. Bulk buttons: Add all new, Ignore all duplicates, Ignore all possible matches. The server re-checks every approved row at confirm time, so a song only lands twice if you explicitly add it anyway.
- **Result:** a count of added vs skipped songs, and the library total.

## FIXED in v3.0: Admin dashboard layout

- The toolbar and the body now share one container width, so their left and right edges always line up however wide the window is (previously the dark toolbar bar stretched edge to edge while the body stopped at a fixed width).
- Toolbar buttons never wrap their labels or shrink into multi-line mush. The button row wraps to a second row as a whole instead, and every button stays single-line and readable.
- The page has a minimum layout width of 900px: a narrower browser window scrolls sideways instead of crushing the dashboard. (A web page cannot resize the browser window, so a minimum width plus scrolling is the fix.)

## NEW in v3.0: Venue Codes & QR Codes (how singers get in)

- **Every venue gets a short code** (4 characters, auto-generated, e.g. `K7X2`). The alphabet skips lookalikes (no 0/O, 1/I/L) so a code read off a TV or a printout is unambiguous. Codes are unique across the whole server, all hosts included.
- **Singer link:** `yourserver.com/?code=K7X2`. The host announces the code from the stage, or singers tap "🔑 Enter Venue Code" in the footer of the song book or queue page and type it in. A wrong code says "not found" instead of silently landing on the wrong venue.
- **QR generator in the admin dashboard:** each venue has a 📱 button on the venue picker. It shows a QR code encoding the full singer link, the venue code big underneath, a copy-link button, and a print button (prints a clean poster: venue name, QR, code). The link starts with the address the dashboard was opened on, so no configuration is needed; the host can override it if singers reach the server on a different address.
- **Custom codes:** a host can change a venue's code to something memorable (3-10 letters/numbers, e.g. `BRUCE`), as long as no other venue on the server uses it. The old code stops working when it changes.
- **No domain or DNS changes.** Codes and QR codes work on whatever domain the server already uses. Subdomains were deliberately NOT used: they would need wildcard DNS and wildcard certificates from every customer, which is too much setup for a self-hosted package.
- **Your existing QR still works.** A bare link with no code falls back to the owner's active venue, exactly as before.
- **Migration:** existing venues get a code automatically on first v3 boot. New venues get one on creation.

## NEW in v3.0: Song Suggestions & Comments (with email notifications)

- **Footer links on the singer pages** (song book and queue): "💡 Suggest a Song" and "💬 Leave a Comment".
- **Song suggestion form:** name, email, phone, artist, song title, and a link to the song (YouTube, Spotify, etc.). Name, artist, and title are required. Suggestions are stored in the host's `suggestions.json` database, newest first.
- **Comment form:** name, email, phone, and a text field. Name and comment are required. Stored in the host's `comments.json`.
- **Admin review:** new **💡 Suggestions** and **💬 Comments** buttons in the nav, with count badges (new suggestions, unread comments). Suggestions show the song, who suggested it, clickable email/phone links, the song link, venue, and date, with buttons to **Add to Song Library** (puts the song straight into the shared songbook, duplicate-safe), Mark Reviewed, Decline, or Delete. Comments show the text with Mark Read/Unread and Delete.
- **Email notifications (SMTP):** when a singer submits a suggestion or comment, the host gets an email with all the details and a link to the admin dashboard. Settings live in the Settings panel under "Email Notifications": SMTP server, port, SSL toggle (port 465) vs STARTTLS (port 587), username, password, from address, notification email, and optional site URL for the dashboard link. A **Send Test Email** button proves the settings work. Plain server + username + password, no APIs or OAuth tokens. Gmail: `smtp.gmail.com`, port 587, and an app password (Google Account > Security > App passwords), not your normal Gmail password.
- **Why SMTP, not POP or IMAP:** POP3 and IMAP only *read* mail from a mailbox. They cannot send mail. SMTP is the protocol that *sends* it, so the settings form collects SMTP details. The SMTP password is stored on the server and never sent back to the browser (the dashboard only gets a "saved" flag).
- **Per host:** suggestions, comments, and email settings are all per-host, like everything else in v3.0. Each host gets their own notifications.

## NEW in v3.0: Multi-Tenant Accounts (built to resell)

## NEW in v3.0: Multi-Tenant Accounts (built to resell)

- **Username + password login.** The admin dashboard now asks for a username and a password. Passwords are scrypt-hashed (Node built-in, no new dependencies). The old single `ADMIN_PASSWORD` login is gone.
- **Owner + host accounts.** One OWNER account per company, created on first boot from `OWNER_USERNAME` / `OWNER_PASSWORD` in `.env` (falls back to `ADMIN_PASSWORD`, then `admin` with a loud warning). The owner creates HOST accounts from the new **👥 Hosts** button in the admin nav (owner only): username, display name, temporary password. The owner can reset a host's password (logs out their sessions) or delete a host entirely (venues, queue, and history included).
- **Every host is fully separate.** Each host gets their own venues, queue, inbox, sung list, singer history, polls, privacy settings, and host settings (tip link, request fields). Hosts cannot see each other's data: the server scopes every admin call to the logged-in account's token. The owner is also a host and runs their own shows.
- **Song library stays shared.** All hosts in a company draw from the same `songs.json` songbook. Song management (add/edit/delete/upload/export) is available to any logged-in host.
- **Venue-scoped singer pages.** The song book and queue pages take `?venue=<id>`: `/ ?venue=<id>` and `/queue?venue=<id>`. Requests, rotation, history lookup, polls, and settings all resolve to the host who owns that venue. Without a venue param, pages fall back to the owner's active venue, so existing links and QR codes keep working.
- **Change your own password** from the account menu (top right of the dashboard).
- **Automatic v2 migration.** First v3 boot moves your v2 files (`state.json`, `venues.json`, `polls.json`, `history.json`) into the owner's folder. Your venues, queue, history, and settings carry over. The legacy files are left in place as backup. The updater never touches `songs.json`, `accounts.json`, or `hosts/`.

## NEW in v3.0: Settings Panel (finishes the v2.4 settings work)

- **⚙️ Settings button** in the admin nav opens a per-host settings panel. Everything here applies to your venues and singer pages only.
- **Tip the Host:** show/hide the button, set any tip URL (Venmo, Cash App, PayPal, etc.), and set the button label. Each host has their own tip link.
- **Singer pages:** show/hide the "My Song History" button, turn the public singer history lookup on/off, show/hide initials on the public queue (default off; initials are the history lookup key).
- **Song request dialog:** show/hide the Initials, Total Singers, and Pitch Adjustment fields. If Initials is hidden, initials are auto-derived from the singer's name (first + last initial) so history and the 5-song cap still work.
- **Settings are per host and persist** in that host's `state.json`.

## Carried over from v2.4 (behavior unchanged)

- Singer history with per-song counts, per-venue breakdown, pitch, and "+ Add to Queue" from history.
- Public "My Song History" lookup with "Sing Again" (pre-fills the request form with the last pitch used).
- History privacy: hide individual singers from the public lookup (indistinguishable from no history), global public-history kill-switch.
- Rotation system (rotation numbers, Next Rotation divider, Start Next Rotation, movable boundary, drag-and-drop queue songs, edit queue entries).
- Undo Sung, Pause singer, Tip the Host footer button.
- Song database management (search, edit, delete, add, export CSV) and history export CSV.
- Polls per venue per month, with vote tracking and history.

---

# Karaoke Request System v2.4 - Changes (2026-11-30)

## NEW in v2.4: Singer History

- **Every song marked SUNG is now recorded in a persistent history** (`history.json`). Each record includes the singer's name and initials, the song artist and title, pitch, number of singers, venue ID and name where it was sung, and timestamp.
- **New "History" button in the admin nav bar** (purple, next to Venue). Opens a modal showing all singers who have sung, with their total unique songs and total sings.
- **Click a singer to see their songs.** Each song shows:
  - Title and artist
  - Total count (how many times they sang that specific song)
  - Per-venue breakdown (e.g., "Village Idiot (3x), Another Venue (1x)")
  - Date range (first sung to last sung)
  - Pitch they used last time (e.g., "Pitch: +2")
  - **"+ Add to Queue" button** to put that song back in the rotation for that singer, using the same pitch and singer count as last time
- **Add to Queue from history:** Clicking the button adds the song directly to the rotation queue (not the inbox), using the singer's name/initials and pitch from history. The same 5-song cap and duplicate-song guard apply as web requests.
- **Search singers:** The history modal has a search box to filter by singer name or initials.
- **API:** New endpoint `GET /api/history` returns aggregated data grouped by singer, then by song, sorted by singer name and song count. New endpoint `POST /api/queue/add-from-history` adds a song from history to the queue.

## NEW in v2.4: Rotation System

- **Rotation numbers:** Each song in the queue now has a rotation number. When a singer adds a second song while they already have one in the current rotation, the new song goes to the next rotation. This keeps singers from singing twice in one rotation and preserves the order.
- **Admin queue shows rotation dividers:** The queue list groups songs by rotation. Songs in the next rotation appear under a "Next Rotation" divider with a purple border. A "Start Next Rotation" button appears at the bottom when there are singers waiting in the next rotation.
- **Public queue shows only the current rotation:** Singers viewing the live queue (`/queue`) only see the current rotation's singers. If there are singers waiting in the next rotation, an "--- End of Rotation ---" marker appears at the bottom.
- **Start Next Rotation:** Clicking the button in admin advances to the next rotation, clearing any leftover singers from the old rotation. The next rotation's singers become the active queue.
- **API:** `GET /api/rotation` now filters to the current rotation only, plus an end-of-rotation marker if more rotations exist. `POST /api/rotation/next` advances the rotation. `GET /api/rotation/status` returns the current rotation number and queue grouped by rotation.

## How history works

- History is append-only. Every time you mark a song as SUNG (via the checkbox in the rotation or the "done" endpoint), it records a new entry in `history.json`, including pitch and singer count.
- The history file persists across restarts and updates. The updater never touches `history.json`, just like `songs.json` and `state.json`.
- If you clear tonight's sung list, the history is NOT cleared. History is permanent until you manually delete `history.json`.
- Venue names are captured at sung time. If you rename a venue later, old history entries keep the old name.

## How to install

1. Unzip this package anywhere on the server, e.g. `~/karaoke-v2.4`.
2. Run `sudo ./update-v2.4.sh`
   It backs up the current version to `/opt/karaoke-system/backups/<timestamp>/`
   (with `latest` pointing at it), copies the v2.4 files in, restarts
   the `karaoke` service. Rollback: `sudo ./update-v2.4.sh rollback`.
3. Log in to the admin page again. v2 uses login tokens, and your old
   browser session will not carry over.
4. History starts empty. Songs sung after the update will appear. Past
   songs (from before v2.4) are not backfilled.
5. Rotation starts at 1. Existing queue items (from before v2.4) are treated as rotation 1.

Nothing else changes: venues.json, polls.json, songs.json, and
state.json stay where they are, and tonight's queue survives the
update (it's in state.json, which the updater never touches).

## Tested

- Booted the v2.4 server locally: `/api/history` returns empty array
  when no history exists, `/api/queue/add-from-history` adds to queue
  with correct position and rotation, admin page shows History button in nav bar.
- Verified the history modal opens, search filters singers, singer
  detail shows songs with counts, venues, and pitch, and Add to Queue works.
- Verified rotation assignment: second song from same singer goes to next rotation.
- Verified public queue shows only current rotation plus End of Rotation marker.
