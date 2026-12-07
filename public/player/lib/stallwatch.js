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

    return { create: createStallWatch, DEFAULT_THRESHOLD_MS: DEFAULT_THRESHOLD_MS };
});
