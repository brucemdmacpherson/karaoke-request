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
// callback pulls it) against the wall clock. Healthy playback
// keeps the two in lockstep to within one processor quantum
// (~93 ms at 4096 frames / 44.1 kHz); a main-thread freeze
// steps the drift up by the freeze length and the position
// never catches up, so the step is visible at the next sample.
//
// Pure math only: the caller feeds (wallMs, posMs) samples
// while a track plays and gets back a stall event when the
// drift grows by at least the threshold between samples.
// Seeks and restarts move the position discontinuously (back,
// or forwards faster than the wall clock); those samples
// re-base the watch silently instead of reporting.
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
// a 'stutter', exactly the pre-enrichment behavior.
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
    var DEFAULT_THRESHOLD_MS = 100;

    function createStallWatch(options) {
        var thresholdMs = (options && isFinite(options.thresholdMs) && options.thresholdMs > 0)
            ? options.thresholdMs : DEFAULT_THRESHOLD_MS;
        var base = null;     // { wallMs, posMs } the drift is measured from
        var last = null;     // previous sample { wallMs, posMs }
        var lastDrift = 0;   // drift at the previous sample

        function reset() {
            base = null;
            last = null;
            lastDrift = 0;
        }

        // Feed one sample. Returns null, or
        // { stallMs, driftMs, wallMs, posMs } when the drift
        // grew by >= thresholdMs since the previous sample:
        // the position fell that much further behind the wall
        // clock inside one sample window, which is the freeze.
        function sample(wallMs, posMs) {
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
            // consumption can never do. Re-base silently.
            if (posDelta < 0 || posDelta > wallDelta + thresholdMs) {
                base = { wallMs: wallMs, posMs: posMs };
                lastDrift = 0;
                return null;
            }
            var drift = (wallMs - base.wallMs) - (posMs - base.posMs);
            var grew = drift - lastDrift;
            lastDrift = drift;
            if (grew >= thresholdMs) {
                return { stallMs: grew, driftMs: drift, wallMs: wallMs, posMs: posMs };
            }
            return null;
        }

        return { sample: sample, reset: reset, thresholdMs: thresholdMs };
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
        LYRIC_MARKER_TOLERANCE_S: LYRIC_MARKER_TOLERANCE_S,
        classifyStall: classifyStall,
        lyricPrecedesMarker: lyricPrecedesMarker
    };
});
