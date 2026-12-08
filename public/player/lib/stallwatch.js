// Playback stall watch for the browser player
// (window.KaraokeStallWatch). Plain browser script, no
// dependencies; also loads in Node for tests (module.exports
// when available), like lib/loadlog.js.
//
// Why this exists (Dec 6, 2026): the karaoke audio path runs
// through a ScriptProcessorNode (the SoundTouch pitch pipe),
// whose onaudioprocess callback executes on the main thread.
// When the main thread is blocked, the pipeline stops being
// pulled and the output goes digitally silent for the length
// of the block, even though the decoded buffer sits in memory.
// Bruce's session-3 live test recorded two such gaps
// (0.17 s and 0.14 s) that no log line could explain. This
// watch turns the next one into evidence: it compares the
// playback position actually consumed (the SoundTouch
// filter's sourcePosition, which only advances when the audio
// callback pulls it) against the wall clock.
//
// THE v3.9.78 FLOOD, diagnosed Dec 7, 2026 (the retune below):
// sourcePosition is NOT the audible position. It is the
// filter's INPUT ingestion position: FilterSupport's
// fillOutputBuffer tops the pipe's input buffer up in chunks
// of up to 16384 source frames at a time, so sourcePosition
// sits perfectly still for three to four audio callbacks
// (~280-370 ms of real, steadily sounding playback) and then
// jumps a whole chunk at once (verified against the vendored
// soundtouch.js: jumps of exactly 16384 frames = 371 ms at
// 44.1 kHz, still runs of 3 callbacks = ~279 ms). The old
// watch fired whenever the drift grew by >= 100 ms between
// two samples, and its samples ride the player's tick()
// (requestAnimationFrame). On the loaded show machine a tick
// frame ran ~100-130 ms (CDG render, waveform, singer
// broadcast), so any sample landing inside an inter-chunk
// gap saw the position unchanged across a whole ~125 ms
// frame and reported a "stall" of almost exactly one frame
// interval; when the chunk jump landed inside a sample, the
// position leapt past the wall clock and the seek re-base
// silently reset the baseline, so the cycle repeated at the
// sampling cadence instead of latching once. Result: ~100-130
// ms stall lines at ~4-8 Hz, 273 lines in 65 s, every one
// with longTasks=0 and the audio advancing in real time (the
// output buffer drains steadily between ingestion bursts),
// and the 300-entry diagnostics log ring evicted the genuine
// load/prefetch history inside a minute. Reproduced offline:
// the old math fed the real filter's ingestion pattern at a
// 125 ms sample interval emits a stall line per sample,
// stallMs=125 every time; at a true 60 fps interval it stays
// silent, which is why the flood only showed on the show
// machine.
//
// The recording settled what the flood was (Bruce's audio
// recording of the same live test, analysed Dec 7, 2026):
// NO audible dropout anywhere in the checked windows at a
// -50 dB / 70 ms silence threshold, and at the exact moment
// of the one large spike the old watch reported (483 ms,
// 19:11:38 EST) the recorded audio never dips at all. The
// only in-song quiet moments were Walking In Memphis's own
// musical breaks (smooth decays to about -67 dB and back).
// So even a LARGE drift reading can occur with no audio
// gap: position drift by itself is not evidence of a
// stutter, at any size. This retune is about log
// truthfulness and history eviction, not about fixing
// audible dropouts, because there were none to fix.
//
// The retune therefore does not trust drift alone, at all:
//   * A drift-growth EPISODE opens when the drift grows and
//     closes when it recovers (the chunk jump lands). An
//     episode is the unit of evidence, not a sample.
//   * An episode logs only when it is CONFIRMED by evidence
//     independent of the drift math, supplied by the caller
//     as a hint: a main-thread LONG TASK of >= 150 ms since
//     the watch was armed or last reported (a block that
//     size starves the 93 ms processor quantum for real), or
//     an AUDIO GAP of >= 200 ms: the caller's analyser
//     measuring sample-exact digital zero (a starved
//     ScriptProcessor outputs exact zeros; a quiet musical
//     break, even at -67 dB, does not) after the track has
//     been heard sounding. Drift with neither corroboration
//     NEVER logs, however large: the 483 ms spike is the
//     proof that uncorroborated drift can be pure artifact.
//   * A confirmed episode also needs meaningful growth: the
//     net drift growth since the last report reaches the
//     threshold (250 ms), or a single sample grows by
//     >= 300 ms (a corroborated blocked window reports at
//     its true size immediately).
//   * A confirmed episode logs ONCE per threshold of new
//     growth: a continuing freeze re-logs only after another
//     threshold of growth, so a long freeze is a handful of
//     lines, not one per sample.
//   * Seeks and restarts still re-base silently, exactly as
//     before.
//
// What this still catches: a real main-thread freeze (its
// own long task confirms it, at 285 ms as readily as at
// 831 ms), and a real output starvation from any cause (the
// digital-zero gap confirms it, whatever the drift did).
// What it drops: the ~115 ms constant-cadence artifact, and
// any drift excursion, large or small, with no independent
// evidence behind it.
//
// Stall classification (Dec 7, 2026, the stall-log
// enrichment): Bruce's correction is that the quiet at the
// head of a karaoke track is intentional silence, the title
// card stretch where the lyrics display is up before the
// music starts. A stall inside that header is not a stutter
// candidate: nothing was sounding, so nothing could be
// heard to break. classifyStall splits a stall event by the
// track's audio start marker (lib/audioend.js
// computeAudioStart): before the marker it is a 'header'
// stall, logged separately and never counted toward the
// track's stutter tally; at or after it, a 'stutter'. With
// no marker known (detection undetermined), everything is
// a 'stutter', exactly the pre-enrichment behavior. Header
// episodes pass through the same confirmation above, so the
// header no longer produces artifact lines either; it only
// ever logs a confirmed, coalesced episode of its own.
//
// The lyric cross-check (lyricPrecedesMarker): where a
// timed lyric file exists, its first timed word should fall
// at or after the marker (an instrumental intro sits
// between the marker and the first word, never the other
// way round). A first word WELL BEFORE the marker says the
// marker scan missed real sound, a quiet opening under the
// -50 dBFS threshold, and the caller logs the marker as
// suspect. "Well before" carries a tolerance because lyric
// lines are hand-timed and commonly lead the vocal a
// little; only a gap past the tolerance flags.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeStallWatch = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    // The growth threshold: net drift growth since the last
    // report that a CONFIRMED episode needs before it logs.
    var DEFAULT_THRESHOLD_MS = 250;
    // Single-sample drift growth that, when confirmed, logs
    // at once at its true size instead of waiting for the
    // growth threshold to accumulate.
    var SINGLE_SAMPLE_MS = 300;
    // A long task at least this long corroborates an episode
    // (see the header note).
    var CORROBORATION_MS = 150;
    // An audio gap (sample-exact digital zero at the
    // analyser, after sound was heard) at least this long
    // corroborates an episode.
    var AUDIO_GAP_MS = 200;

    function createStallWatch(options) {
        var thresholdMs = (options && isFinite(options.thresholdMs) && options.thresholdMs > 0)
            ? options.thresholdMs : DEFAULT_THRESHOLD_MS;
        var singleMs = (options && isFinite(options.singleSampleMs) && options.singleSampleMs > 0)
            ? options.singleSampleMs : SINGLE_SAMPLE_MS;
        var corroborationMs = (options && isFinite(options.corroborationMs) && options.corroborationMs > 0)
            ? options.corroborationMs : CORROBORATION_MS;
        var audioGapMs = (options && isFinite(options.audioGapMs) && options.audioGapMs > 0)
            ? options.audioGapMs : AUDIO_GAP_MS;
        var base = null;     // { wallMs, posMs } the drift is measured from
        var last = null;     // previous sample { wallMs, posMs }
        var lastDrift = 0;   // drift at the previous sample
        // The open drift-growth episode, or null: { startDrift,
        // firedGrowth, confirmedBy }. startDrift is the drift
        // when the episode opened; the episode's growth is the
        // current drift minus startDrift. firedGrowth is how
        // much of that growth has already been logged, so a
        // continuing episode re-logs only per fresh threshold.
        // confirmedBy is null until a hint corroborates the
        // episode ('long task', 'audio gap', or both joined).
        var episode = null;

        function reset() {
            base = null;
            last = null;
            lastDrift = 0;
            episode = null;
        }

        // Feed one sample. hint (optional) is
        // { longTaskMaxMs, audioGapMs }: the caller's
        // independent evidence (see the header note): the
        // longest main-thread long task observed since the
        // watch was armed or last reported, and the current
        // unbroken run of sample-exact digital zero at the
        // analyser after sound was heard. Returns null, or
        // { stallMs, driftMs, wallMs, posMs, corroborated,
        // confirmedBy } when the open episode confirms:
        // stallMs is the growth logged by this report (the
        // single-sample jump, or the growth since the
        // episode's last report). Uncorroborated drift NEVER
        // returns a report, at any size.
        function sample(wallMs, posMs, hint) {
            if (!isFinite(wallMs) || !isFinite(posMs)) { reset(); return null; }
            if (base === null) {
                base = { wallMs: wallMs, posMs: posMs };
                last = { wallMs: wallMs, posMs: posMs };
                lastDrift = 0;
                return null;
            }
            var wallDelta = wallMs - last.wallMs;
            var posDelta = posMs - last.posMs;
            last = { wallMs: wallMs, posMs: posMs };
            if (wallDelta <= 0) return null;
            // The position jumped discontinuously: backwards
            // (a seek back, a restart) or forwards faster than
            // the wall clock moved (a seek forward), which real
            // consumption can never do. Re-base silently. (An
            // ingestion chunk jump can also trip this at fast
            // sample rates; re-basing there is harmless, the
            // drift was about to recover anyway.)
            if (posDelta < 0 || posDelta > wallDelta + thresholdMs) {
                base = { wallMs: wallMs, posMs: posMs };
                lastDrift = 0;
                episode = null;
                return null;
            }
            var drift = (wallMs - base.wallMs) - (posMs - base.posMs);
            var grew = drift - lastDrift;
            lastDrift = drift;
            var byTask = !!(hint && isFinite(hint.longTaskMaxMs) &&
                hint.longTaskMaxMs >= corroborationMs);
            var byGap = !!(hint && isFinite(hint.audioGapMs) &&
                hint.audioGapMs >= audioGapMs);
            if (episode === null) {
                if (grew <= 0) return null;
                episode = { startDrift: drift - grew, firedGrowth: 0, confirmedBy: null };
            }
            if (byTask || byGap) {
                var kinds = [];
                if (byTask) kinds.push('long task');
                if (byGap) kinds.push('audio gap');
                var joined = kinds.join(' + ');
                if (!episode.confirmedBy) episode.confirmedBy = joined;
                else if (episode.confirmedBy.indexOf(joined) === -1 &&
                    joined.indexOf(episode.confirmedBy) === -1) {
                    episode.confirmedBy = episode.confirmedBy + ' + ' + joined;
                }
            }
            var growth = drift - episode.startDrift;
            if (growth <= 0) { episode = null; return null; }
            // No independent evidence, no report: drift alone
            // is not evidence (the 483 ms spike had no audio
            // dip at all; see the header note).
            if (!episode.confirmedBy) return null;
            var unlogged = growth - episode.firedGrowth;
            var fireMs = 0;
            if (grew >= singleMs) fireMs = grew;
            else if (unlogged >= thresholdMs) fireMs = unlogged;
            if (!fireMs) return null;
            episode.firedGrowth = growth;
            return {
                stallMs: fireMs, driftMs: drift, wallMs: wallMs, posMs: posMs,
                corroborated: true, confirmedBy: episode.confirmedBy
            };
        }

        return {
            sample: sample, reset: reset,
            thresholdMs: thresholdMs,
            singleSampleMs: singleMs, corroborationMs: corroborationMs,
            audioGapMs: audioGapMs
        };
    }

    // The lyric cross-check tolerance: the first timed lyric
    // must precede the audio start marker by MORE than this
    // before the marker is flagged suspect.
    var LYRIC_MARKER_TOLERANCE_S = 2.0;

    // 'header' when the song position is before the track's
    // audio start marker, 'stutter' otherwise. A marker of 0
    // (the music starts with the file) or an unknown marker
    // classifies every stall as a stutter.
    function classifyStall(positionSec, audioStartSec) {
        if (typeof audioStartSec === 'number' && isFinite(audioStartSec) && audioStartSec > 0) {
            var pos = Number(positionSec);
            if (isFinite(pos) && pos < audioStartSec) return 'header';
        }
        return 'stutter';
    }

    // True when the first timed lyric falls well before the
    // detected audio start marker (see the header note).
    // Undetermined inputs never flag.
    function lyricPrecedesMarker(audioStartSec, firstLyricSec, toleranceSec) {
        var tol = (typeof toleranceSec === 'number' && isFinite(toleranceSec) && toleranceSec >= 0)
            ? toleranceSec : LYRIC_MARKER_TOLERANCE_S;
        if (typeof audioStartSec !== 'number' || !isFinite(audioStartSec)) return false;
        if (typeof firstLyricSec !== 'number' || !isFinite(firstLyricSec)) return false;
        return firstLyricSec < audioStartSec - tol;
    }

    return {
        create: createStallWatch,
        DEFAULT_THRESHOLD_MS: DEFAULT_THRESHOLD_MS,
        SINGLE_SAMPLE_MS: SINGLE_SAMPLE_MS,
        CORROBORATION_MS: CORROBORATION_MS,
        AUDIO_GAP_MS: AUDIO_GAP_MS,
        LYRIC_MARKER_TOLERANCE_S: LYRIC_MARKER_TOLERANCE_S,
        classifyStall: classifyStall,
        lyricPrecedesMarker: lyricPrecedesMarker
    };
});
