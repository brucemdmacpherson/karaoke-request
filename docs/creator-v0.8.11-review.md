# Creator Service v0.8.11 Technical Review

Change record `2026-12-10 | kenmac | Antigravity | Gemini 4 Hydrogen | End-to-end code review of creator-service/ (v0.8.11, commit 736d116).`

Status `2026-12-10 | kenmac | Grok Build | Grok 4.7 | Closed. Every finding below was fixed in Creator v0.8.12 / app v3.9.100. See docs/status-2026-12-10.md. The text under this line is the original review and is left as written.`

Reviewed `creator-service/` at v0.8.11 (`736d116`) on `main`. Ran `node --test tests/creator-*.test.js` (157/157 passed). Deliberate-per-spec behaviors (uppercase lyrics at intake, no native dialogs, 34-char editor guide, native 288x192 16-color title card, CPU-forced MDX separation, instance config in `.env`) were respected and not flagged.

---

## 1. CDG Renderer (`creator-service/lib/cdgrender.js`)

### High — Green channel corrupted and blue shifted in CLUT packets
- **Location:** [cdgrender.js:122-125](../creator-service/lib/cdgrender.js#L122-L125)
- **What breaks:** `encodeColor` returns `[((r << 2) | (g >> 2)) & 0x3F, (((g & 0x03) << 6) | (b << 2)) & 0x3F]`. Masking the second byte with `& 0x3F` zeroes out `(g & 0x03) << 6`, dropping the low 2 bits of green on every color. Against the player's own [`decodeColor`](../public/player/lib/cdg.js#L19-L24), `#ffffff` (`g=15`) decodes as `g=12` (`#ffccff`, magenta-tinted). Against standard 6-bit CD+G hardware/players (which expect `((g & 0x03) << 4) | b`), `b << 2` also shifts blue into the wrong bits.
- **Fix direction:** Align `encodeColor` and `decodeColor` on the standard 6-bit CD+G CLUT layout (`((g & 0x03) << 4) | b`), and add a round-trip test in [creator-package.test.js](../tests/creator-package.test.js) asserting decoded RGB values.

### Medium — Odd-width words leave their last pixel column unswept
- **Location:** [cdgrender.js:681](../creator-service/lib/cdgrender.js#L681)
- **What breaks:** The sweep loop `for (var x = span.x0 + 2; x <= span.x1; x += 2)` stops 1 px short whenever `span.x1 - span.x0` is odd (routine with proportional canvas fonts in [titlecard.js](../creator-service/public/titlecard.js#L32-L55)), leaving the rightmost 1 px column of those words permanently in the unsung color.
- **Fix direction:** Iterate `for (var x = span.x0 + 2; x < span.x1 + 2; x += 2)` and clamp the active pixel check to `px < Math.min(x, span.x1)`.

### Medium — Rounding `drawAt` to 10 ms can violate staggered burst serialization
- **Location:** [cdgrender.js:641-646](../creator-service/lib/cdgrender.js#L641-L646)
- **What breaks:** `g.drawAt = Math.round(drawAt * 100) / 100` rounds down by up to 5 ms (~1.5 packets). When `serialFloor = prev.drawAt + prev.drawSeconds` ends just above a `.xx5` boundary, `g.drawAt` can round down into `prev`'s packet burst, causing `prev`'s burst and `g`'s burst to collide in the packer. Also, the first-word guard (`641`) only checks `prev = groups[gi - 1]`, not earlier groups if a burst is pushed back.
- **Fix direction:** Quantize `drawAt` up (`Math.ceil(drawAt * PACKETS_PER_SECOND) / PACKETS_PER_SECOND`) or keep exact packet-slot arithmetic rather than 0.01 s rounding.

### Low — Stamped count-in dashes with missing `end` are silently skipped
- **Location:** [cdgrender.js:394-396](../creator-service/lib/cdgrender.js#L394-L396), [cdgrender.js:680](../creator-service/lib/cdgrender.js#L680)
- **What breaks:** Unlike sung words (`420-422`), stamped count-in dashes do not normalize individual `w.end <= w.start` or `w.end == null`, so `!(span.end > span.start)` at line 680 skips sweeping them.
- **Fix direction:** Apply the same per-word end fallback (`w.end > w.start ? w.end : w.start + 0.4`) to stamped count-in dashes.

### Low — `buildCdg` packet buffer grows 1 packet at a time past `totalPackets`
- **Location:** [cdgrender.js:719-723](../creator-service/lib/cdgrender.js#L719-L723)
- **What breaks:** If late packet bursts push `lastIdx` past `out.length / 24`, every subsequent packet allocates a new `Uint8Array` and copies the entire stream.
- **Fix direction:** Pre-size `out` using `Math.max(totalPackets, Math.ceil((events[events.length - 1].t + 1) * PACKETS_PER_SECOND) + events.length)` or grow geometrically.

---

## 2. Job Pipeline, Re-sourcing, and Lifecycle

### Critical — Uploading an `.mp3` source destroys the file in-place
- **Location:** [pipeline.js:230-238](../creator-service/lib/pipeline.js#L230-L238)
- **What breaks:** In `uploadToPrefix`, if the uploaded file ends in `.mp3`, `destName` is `source.mp3` (or `audiosrc.mp3`/`timingsrc.mp3`), and line 238 invokes `ffmpeg -y -i .../source.mp3 ... .../source.mp3` with identical input and output paths. `ffmpeg -y` truncates the file before reading it, wiping the upload and failing the stage.
- **Fix direction:** Write the upload to a temporary name (e.g. `prefix + '.upload' + ext`) or encode to a temp `.mp3.tmp` and rename on success.

### High — Re-sourcing via upload does not remove old raw files or invalidate derived artifacts
- **Location:** [pipeline.js:228-261](../creator-service/lib/pipeline.js#L228-L261), [pipeline.js:437-445](../creator-service/lib/pipeline.js#L437-L445)
- **What breaks:** `downloadToPrefix` (`116`, `128`) calls `removePreviousRaw` and `invalidateDerived`, but `uploadToPrefix` / `acceptUpload` / `acceptUploadSource` call neither. Re-sourcing a job by uploading a new file leaves stale `waveform.json`, `instrumental.mp3`, `vocals.mp3`, `align.*`, `job.separation`, and previous `source.<other_ext>` on disk, so the Sync Editor and Packager continue using the old song's waveform and instrumental.
- **Fix direction:** Call `removePreviousRaw(dir, prefix)` before moving the new upload into place, and `invalidateDerived(job, prefix)` once `prefix + '.mp3'` is produced.

### High — `yt-dlp --dump-json` metadata is almost always truncated
- **Location:** [pipeline.js:25](../creator-service/lib/pipeline.js#L25), [pipeline.js:102-103](../creator-service/lib/pipeline.js#L102-L103)
- **What breaks:** `downloadToPrefix` uses `spawnCapture` for `yt-dlp --dump-json`, but `spawnCapture` caps `tail` to the last 4000 characters (`25`). Real YouTube `--dump-json` output is typically 20–80 KB, so `tail.slice(-4000)` cuts off the JSON object, `JSON.parse` fails, and `meta` (artist/title guess, duration) is lost.
- **Fix direction:** Use a separate capture helper (with a larger cap, e.g. 2 MB) for `--dump-json` instead of the 4000-byte log-tail `spawnCapture`.

### High — Stale `job` snapshots overwrite concurrent edits and queued separations bypass stage lock
- **Location:** [pipeline.js:57-67](../creator-service/lib/pipeline.js#L57-L67), [pipeline.js:70-89](../creator-service/lib/pipeline.js#L70-L89), [pipeline.js:270-275](../creator-service/lib/pipeline.js#L270-L275), [jobs.js:44-46](../creator-service/lib/jobs.js#L44-L46)
- **What breaks:**
  1. `setStage` and `stageLog` mutate and `store.save(job)` using the in-memory `job` captured when the stage started. Saving lyrics (`PUT /lyrics`), timings (`PUT /timings`), or title card (`PUT /titlecard`) while a stage is running is silently overwritten on the next log line or stage completion.
  2. `separate()` chains onto `this.separationChain` before calling `runStage`, so a second job's `separate` returns HTTP 202 with `stage.running === false`, allowing another stage (`align` or `download`) to run concurrently on the same job.
  3. `JobStore.save` uses a fixed `job.json.tmp` path, so concurrent saves on the same job race on the temp file.
- **Fix direction:** Reload `store.get(job.id)` before applying `stage` patches, use a unique temp filename per `save()`, and mark the job queued/running before returning 202.

### Medium — Mode 2 `sameSource` leaves stale `timingSource` flag and stale linked descriptor
- **Location:** [pipeline.js:404-410](../creator-service/lib/pipeline.js#L404-L410), [pipeline.js:462](../creator-service/lib/pipeline.js#L462)
- **What breaks:** `setSameSource(job, false)` sets `job.mode2.timing = null` but leaves `job.files.timingSource = true`. Conversely, when `sameSource === true` and the user re-sources `audio`, `setSlot(job, 'audio', ...)` does not refresh `job.mode2.timing`.
- **Fix direction:** Clear `job.files.timingSource = false` in `setSameSource(job, false)` and call `linkSameSource(job)` inside `setSlot(job, 'audio', ...)` whenever `job.mode2.sameSource` is true.

### Medium — Temporary directories (`separation/`, `extract-frames/`, `align.wav`) are never cleaned up
- **Location:** [pipeline.js:290-324](../creator-service/lib/pipeline.js#L290-L324), [pipeline.js:355](../creator-service/lib/pipeline.js#L355), [extract.js:708-712](../creator-service/lib/extract.js#L708-L712)
- **What breaks:** After separation finishes, `separation/` (including large `.wav` Demucs stems) remains on disk; after alignment, `align.wav` remains; after Mode 2 extraction, hundreds of upscaled PNGs in `extract-frames/` remain until the next run or job deletion.
- **Fix direction:** Remove `separation/`, `align.wav`, and `extract-frames/` in `finally` blocks after their outputs are copied/parsed.

---

## 3. Security and Access Control

### High — `KARAOKE_VENUE_ID` is dead/unwired; multi-venue accounts cannot register
- **Location:** [env.js:45-70](../creator-service/lib/env.js#L45-L70), [bridge.js:89](../creator-service/lib/bridge.js#L89), [package.js:229](../creator-service/lib/package.js#L229)
- **What breaks:** Both `.env.example:25` and `bridge.js:89` instruct the owner to set `KARAOKE_VENUE_ID` when the bridge account owns multiple venues, but `env.js` never reads `KARAOKE_VENUE_ID`, `server.js` never passes it, and `package.js:229` never forwards `venueId` to `bridge.registerPackage`. Multi-venue installs always fail registration.
- **Fix direction:** Read `KARAOKE_VENUE_ID` in `env.js` and pass it through `Packager` to `bridge.registerPackage({ venueId, ... })`.

### High — Placeholder bridge password `'change-me'` is treated as configured by `KaraokeBridge`
- **Location:** [env.js:68](../creator-service/lib/env.js#L68), [bridge.js:26](../creator-service/lib/bridge.js#L26), [server.js:43-47](../creator-service/server.js#L43-L47)
- **What breaks:** `env.js` uses `isSet()` so `config.bridgeConfigured` is `false` for placeholders like `'change-me'`, yet `server.js` passes `config.karaokePassword` unconditionally to `new KaraokeBridge(...)`. `bridge.configured()` only checks `!!this.password`, so it returns `true` and attempts localhost login with `'change-me'`.
- **Fix direction:** Pass `config.bridgeConfigured ? config.karaokePassword : ''` (or check `isSet`) when constructing `KaraokeBridge`.

### Medium — No rate limiting on `/api/login`; cookie lacks `Secure` flag
- **Location:** [server.js:315-330](../creator-service/server.js#L315-L330)
- **What breaks:** `/api/login` is exposed publicly at `/creator/api/login` with no per-IP backoff or lockout, allowing unlimited password guessing. Additionally, `creator_session` sets `HttpOnly; Path=/; SameSite=Lax` without `Secure` (even when `X-Forwarded-Proto: https` is set by nginx), and expired entries in `sessions` are never pruned unless presented.
- **Fix direction:** Add a simple in-memory sliding-window rate limiter per `X-Real-IP`/`remoteAddress` on `/api/login`, set `Secure` when `req.headers['x-forwarded-proto'] === 'https'`, and periodically prune expired `sessions`.

### Medium — `serveJobFile` does not destroy `fs.createReadStream` on client abort
- **Location:** [server.js:177](../creator-service/server.js#L177), [server.js:181](../creator-service/server.js#L181)
- **What breaks:** Rapid audio scrubbing in the Sync Editor aborts in-flight HTTP Range requests. `fs.createReadStream(...).pipe(res)` does not close the underlying file descriptor when `res` closes prematurely, risking FD exhaustion under heavy scrubbing.
- **Fix direction:** Use `stream.pipeline(fs.createReadStream(...), res, () => {})` or destroy the read stream on `res.on('close', ...)`.

### Medium — `multipart.js` leaks temp files, lacks field/header caps, and accepts truncated uploads
- **Location:** [multipart.js:34-39](../creator-service/lib/multipart.js#L34-L39), [60-67](../creator-service/lib/multipart.js#L60-L67), [78](../creator-service/lib/multipart.js#L78), [97-100](../creator-service/lib/multipart.js#L97-L100), [128-129](../creator-service/lib/multipart.js#L128-L129); [server.js:604-607](../creator-service/server.js#L604-L607)
- **What breaks:**
  1. On error/oversize (`fail`), partial `upload-*.bin` files are not unlinked and `req` is not destroyed.
  2. Sending multiple file parts or an invalid `slot` on `mode2/upload` leaves orphaned files in `store.dir(job.id)`.
  3. Non-file fields (`current.value`) and part headers (`state === 'headers'`) have no size limit, allowing unbounded memory growth.
  4. If the request stream ends while `state === 'body'` (missing closing `--boundary--`), line 129 resolves with a truncated file instead of rejecting.
- **Fix direction:** Unlink created temp files on `fail()`/error, cap header and text-field bytes, validate `state === 'done'` on `end`, and handle stream backpressure (`pause`/`drain`).

### Low — Service runs as `User=root` with no `MemoryMax`
- **Location:** [karaoke-creator.service:7](../creator-service/karaoke-creator.service#L7)
- **What breaks:** A bug or compromise in Node, `yt-dlp`, `ffmpeg`, or Python tools executes as `root`, and an OOM spike in child processes is unconstrained by systemd.
- **Fix direction:** Run under a dedicated unprivileged service user owning `/opt/karaoke-creator/data` and set `MemoryMax=`/`MemoryHigh=` in the unit file.

---

## 4. Resource Risks

### Medium — `align_runner.py` chunking can still produce oversized chunks and `write_slice` lacks bounds clamping
- **Location:** [align_runner.py:54-91](../creator-service/lib/align_runner.py#L54-L91), [98-100](../creator-service/lib/align_runner.py#L98-L100)
- **What breaks:** `plan_chunks` allocates `[start, end]` by token share across `duration`. If a song has few lines or one very wordy chorus line (or a long instrumental intro/outro), a single chunk can span much more than `CHUNK_SECONDS` (40 s), re-exposing wav2vec2's quadratic self-attention memory growth. Additionally, `write_slice` calls `w.setpos(int(start * sr))` without clamping to `w.getnframes()`, which raises `wave.Error` on float rounding at the end of a file.
- **Fix direction:** Clamp `start_f` to `[0, w.getnframes()]` in `write_slice`, and cap individual chunk audio durations if `end - start > CHUNK_SECONDS * 1.5`.

### Medium — Unbounded raw RGB video buffer in `extract.js` and unbounded PCM buffer in `offset.js`
- **Location:** [extract.js:647-661](../creator-service/lib/extract.js#L647-L661), [719](../creator-service/lib/extract.js#L719); [offset.js:162-177](../creator-service/lib/offset.js#L162-L177); [pipeline.js:529-530](../creator-service/lib/pipeline.js#L529-L530)
- **What breaks:** `extract.js` buffers the entire raw RGB24 stream (`320 * rawH * 3 * fps * duration`) in RAM with no `maxBytes` limit (~75–150+ MB for typical videos). `offset.js` `decodeMonoPcm` similarly buffers unbounded `ffmpeg` stdout, and `pipeline.js:529-530` holds both `timingPcm` and `audioPcm` in memory at once.
- **Fix direction:** Add `maxBytes` caps (like `server.js:215`) or stream/chunk raw RGB frames and PCM envelopes incrementally instead of buffering whole-song raw streams.

### Medium — Concurrent `waveformFor` calls race on `ffmpeg` and `waveform.json`
- **Location:** [server.js:226-256](../creator-service/server.js#L226-L256), [423](../creator-service/server.js#L423), [469](../creator-service/server.js#L469)
- **What breaks:** Opening the Sync Editor triggers `GET /editor` (which calls `waveformFor` when lyrics-first) and `GET /waveform` concurrently, spawning two `ffmpeg` decodes for the same file and writing `waveform.json` non-atomically.
- **Fix direction:** Deduplicate in-flight `waveformFor(job.id)` promises in a Map and write `waveform.json` via tmp + rename.

### Low — Mode 2 `extract.js` collapses all duet sweep colours to one global centroid
- **Location:** [extract.js:762-773](../creator-service/lib/extract.js#L762-L773)
- **What breaks:** `clusterWordColours` runs `k=2` across the whole video and `773` attaches that single global `sweptColour` centroid to every swept word instead of `w.colour.mean`, so duet videos with two distinct sweep colours cannot produce per-line singer hints.
- **Fix direction:** Pass `w.colour.mean` (the word's actual sampled colour) when `swept` is true.

---

## 5. Code Health and Tests

### High (Spec Violation) — Three native `alert(...)` calls remain in `creator-service/public/app.js`
- **Location:** [app.js:302](../creator-service/public/app.js#L302), [320](../creator-service/public/app.js#L320), [340](../creator-service/public/app.js#L340)
- **What breaks:** Directly violates the owner's standing rule ("no native alert or confirm dialogs anywhere"). [tests/no-native-dialogs.test.js](../tests/no-native-dialogs.test.js#L23) only scans `public/` and not `creator-service/public/`, so these were missed.
- **Fix direction:** Replace the three `alert(...)` calls with an in-page status/error element and extend `no-native-dialogs.test.js` to scan `creator-service/public/`.

### Medium — 2-second job poll destroys and recreates `<audio>` elements
- **Location:** [app.js:211-227](../creator-service/public/app.js#L211-L227)
- **What breaks:** `refreshJob()` runs `audio.innerHTML = ''` every 2 seconds while a job is open, cutting off audio preview playback on the landing page every 2 seconds.
- **Fix direction:** Only rebuild `<audio>` elements when the available file list or job ID actually changes.

### Low — Title card page ignores `ed.draft` fallback
- **Location:** [titlecard.js:286](../creator-service/public/titlecard.js#L286) vs [package.js:175](../creator-service/lib/package.js#L175)
- **What breaks:** `titlecard.js` passes `ed.timings` to `sessionToRenderLines`, whereas `package.js` uses `job.timings || job.draft`. If a user goes straight from alignment/extraction to Title Card without saving in the Sync Editor, `titlecard.js` errors with `"This job has no timed lyrics yet."`
- **Fix direction:** Use `ed.timings || ed.draft`.

### Low — Hardcoded domain and unescaped `sed` password substitution in `install.sh`
- **Location:** [install.sh:77-80](../creator-service/install.sh#L77-L80), [150](../creator-service/install.sh#L150)
- **What breaks:** Line 150 hardcodes `https://karaokesinger.bmacpherson.ddns.net/creator/`. Lines 77–80 use `sed` with `|` delimiter and unescaped replacement, which corrupts passwords containing `&`, `|`, or `\`.
- **Fix direction:** Derive or omit the hardcoded host in the echo, and write `.env` values using Node or `printf` instead of `sed`.

### Low — Dead code and duplicated helpers
- [creator.js](../creator-service/lib/creator.js) retains ~500+ lines of unused helpers from the old dashboard Creator (HTML/Genius scraping, old line-tap session, old `detectLineEvents`/`matchOcrEvents`, old `planToolInstall`, old `resolveCreatorSaveId`).
- `SINGER_COLOUR_PAIRS` ([editor.js:62-66](../creator-service/lib/editor.js#L62-L66) vs [cdgrender.js:84-88](../creator-service/lib/cdgrender.js#L84-L88)), `isCountInLine`, and `roundCentis` are duplicated across modules.

### Low — Test blind spots
- [creator-package.test.js](../tests/creator-package.test.js) tests `buildPalette()` in JS but never checks the decoded CLUT RGB values from `CdgDecoder`, missing the `encodeColor` bug.
- [creator-align.test.js](../tests/creator-align.test.js) mocks the runner with `node -e` and never exercises `align_runner.py` (`plan_chunks`, `write_slice`).
- [creator-poll-writeback.test.js](../tests/creator-poll-writeback.test.js) and [creator-restyle.test.js](../tests/creator-restyle.test.js) are static source-string checks rather than behavioral tests.

---

## Summary

- **Overall condition:** Solid, well-structured zero-dependency Node service with clear module boundaries and good test coverage on the pure-JS models, but several integration seams (`.mp3` upload re-encode, `yt-dlp --dump-json` 4000-byte tail truncation, `KARAOKE_VENUE_ID` unwired, CLUT green-bit masking, and `app.js` `alert()` calls) will bite real runs.
- **Top 3 findings to fix first:**
  1. **Fix `uploadToPrefix` in-place `.mp3` overwrite** (`pipeline.js:230-238`) and add `removePreviousRaw`/`invalidateDerived` to upload re-sourcing (`pipeline.js:228-261`).
  2. **Fix `encodeColor` CLUT green-bit masking** (`cdgrender.js:122-125`) so colors (including `#ffffff`) render accurately.
  3. **Wire `KARAOKE_VENUE_ID` in `env.js` / `package.js`** (`bridge.js:89`) and gate `KaraokeBridge` on `config.bridgeConfigured` (`server.js:43-47`), plus fix `yt-dlp --dump-json` truncation (`pipeline.js:102-103`).
- **Not verifiable from code alone:** Live behavior of `ctc-forced-aligner` (`align_runner.py`), `audio-separator` (MDX/Demucs), `tesseract` OCR accuracy/speed on real karaoke videos, and `yt-dlp` runtime behavior on the target host.
