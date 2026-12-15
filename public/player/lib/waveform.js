// Waveform progress helpers for the player transport.
// Pure JS, no dependencies. Works in the browser
// (window.KaraokeWaveform) and in Node (require), like the
// other player libs (keyname.js, xml.js, ...).
//
// The player already decodes the full karaoke track into an
// AudioBuffer at load time, so the waveform comes from that
// buffer: one value per bucket, normalised so the loudest
// bucket is 1. No extra file reads and no extra decode.
// computePeaks takes the max absolute sample per bucket;
// computeEnvelope (Dec 8, 2026) takes the bucket's RMS
// energy instead, which is what the player draws: a single
// kick-drum transient no longer fills its whole column, so
// the shape reads like the LYRX waveform Bruce compared it
// against.
//
// BPM: no library track record carries a BPM from the
// import. The LYRX XML import (trackRecordFromXml in app.js)
// reads id, arti, titl, genr, fnam, albm, trck, mediatype,
// pitch_key, explicit, ostatus and duration_ms -- there is
// no bpm / tempo attribute in the XML field set, none in the
// fixture XML the write-back lib mirrors, and no bpm field on
// the records the server keeps (server.js sanitises
// lyrxPitchKey / durationMs only). The value reaches the
// record another way: the player's own detector
// (lib/analysis.js) estimates the tempo from the decoded
// audio in a background pass and saves it, or the host clicks
// the readout and types one in. bpmLabel itself still only
// FORMATS a value the record actually carries (bpm, the one
// BPM field since Phase 3); it never estimates or detects
// anything.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeWaveform = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    var DEFAULT_BUCKETS = 800;

    // The m:ss formatters are the shared lib/timefmt.js ones
    // (Dec 14, 2026 consolidation, Phase 2); this module keeps
    // the names for its existing callers.
    var Timefmt = null;
    try { Timefmt = (typeof globalThis !== 'undefined' ? globalThis : self).KaraokeTimefmt || null; } catch (e) { Timefmt = null; }
    if (!Timefmt && typeof require === 'function') {
        try { Timefmt = require('./timefmt.js'); } catch (e) { Timefmt = null; }
    }
    if (!Timefmt) throw new Error('KaraokeTimefmt (lib/timefmt.js) must load before lib/waveform.js');

    // Buffer access is the shared lib/audioutil.js (Dec 14,
    // 2026 consolidation, Phase 2); the local names below
    // delegate so this module's call sites are unchanged.
    var AudioUtil = null;
    try { AudioUtil = (typeof globalThis !== 'undefined' ? globalThis : self).KaraokeAudioUtil || null; } catch (e) { AudioUtil = null; }
    if (!AudioUtil && typeof require === 'function') {
        try { AudioUtil = require('./audioutil.js'); } catch (e) { AudioUtil = null; }
    }
    if (!AudioUtil) throw new Error('KaraokeAudioUtil (lib/audioutil.js) must load before lib/waveform.js');

    // Channel data from a real AudioBuffer (getChannelData) or
    // from a plain test double ({ channelData: [Float32Array] }
    // or { channels: [...] }): the shared lib/audioutil.js.
    function channelData() { return AudioUtil.channelData.apply(null, arguments); }

    function channelCount() { return AudioUtil.channelCount.apply(null, arguments); }

    function sampleLength() { return AudioUtil.sampleLength.apply(null, arguments); }

    // Peaks for `buffer`: a Float32Array of `bucketCount`
    // values in 0..1 (max absolute sample per bucket, across
    // every channel), normalised to the loudest bucket.
    // Returns an empty Float32Array for a missing / empty /
    // silent buffer's shape problems; silence yields zeros.
    function computePeaks(buffer, bucketCount) {
        var count = Math.floor(Number(bucketCount)) || DEFAULT_BUCKETS;
        if (count < 1) count = DEFAULT_BUCKETS;
        var peaks = new Float32Array(count);
        var len = sampleLength(buffer);
        var chans = channelCount(buffer);
        if (!len || !chans) return peaks;
        var max = 0;
        for (var b = 0; b < count; b++) {
            var start = Math.floor(b * len / count);
            var end = Math.floor((b + 1) * len / count);
            if (end <= start) end = start + 1;
            var peak = 0;
            for (var ch = 0; ch < chans; ch++) {
                var data = channelData(buffer, ch);
                if (!data) continue;
                for (var i = start; i < end && i < data.length; i++) {
                    var v = Math.abs(data[i]);
                    if (v > peak) peak = v;
                }
            }
            peaks[b] = peak;
            if (peak > max) max = peak;
        }
        if (max > 0) {
            for (var j = 0; j < count; j++) peaks[j] = peaks[j] / max;
        }
        return peaks;
    }

    // Averaged envelope for `buffer`: a Float32Array of
    // `bucketCount` values in 0..1, the RMS (root mean
    // square) energy of each bucket across every channel,
    // normalised so the loudest bucket is 1 (Dec 8, 2026,
    // Bruce: "smooth out the soundwave, remove the peaks, so
    // it shows like the LYRX waveform; if you removed the
    // bars that come probably from the kick drum, you can see
    // a more recognizable shape"). A bucket holding one loud
    // transient among quiet samples reads near the quiet
    // level here, where computePeaks reads the transient.
    // Same buffer access and normalisation contract as
    // computePeaks; silence and missing buffers yield zeros.
    function computeEnvelope(buffer, bucketCount) {
        var count = Math.floor(Number(bucketCount)) || DEFAULT_BUCKETS;
        if (count < 1) count = DEFAULT_BUCKETS;
        var env = new Float32Array(count);
        var len = sampleLength(buffer);
        var chans = channelCount(buffer);
        if (!len || !chans) return env;
        var max = 0;
        for (var b = 0; b < count; b++) {
            var start = Math.floor(b * len / count);
            var end = Math.floor((b + 1) * len / count);
            if (end <= start) end = start + 1;
            var sumSq = 0;
            var n = 0;
            for (var ch = 0; ch < chans; ch++) {
                var data = channelData(buffer, ch);
                if (!data) continue;
                for (var i = start; i < end && i < data.length; i++) {
                    sumSq += data[i] * data[i];
                    n++;
                }
            }
            var rms = n > 0 ? Math.sqrt(sumSq / n) : 0;
            env[b] = rms;
            if (rms > max) max = rms;
        }
        if (max > 0) {
            for (var j = 0; j < count; j++) env[j] = env[j] / max;
        }
        return env;
    }

    // Display headroom (Bruce live on v3.9.58, Dec 5 2026):
    // every waveform looked blown out, almost solid. The peaks
    // above normalise the loudest moment to 1.0, and a mastered
    // karaoke track sits near full scale for most of its length,
    // so the bars slammed the top and bottom almost everywhere.
    // The DATA stays as computed (progress, seek, and any other
    // consumer keep the true peaks); only the DRAWING scales
    // each peak down by 5 dB, so a full-scale peak reaches
    // 10^(-5/20) ~= 56% of the half-height and the shape of the
    // song reads again.
    var DISPLAY_GAIN_DB = -5;
    var DISPLAY_GAIN = Math.pow(10, DISPLAY_GAIN_DB / 20);

    // One peak value -> the fraction of the half-height to
    // draw. Clamped to 0..1; anything non-numeric draws as
    // silence.
    function scalePeakForDisplay(peak) {
        var p = Number(peak);
        if (!isFinite(p) || p <= 0) return 0;
        var scaled = p * DISPLAY_GAIN;
        return scaled > 1 ? 1 : scaled;
    }

    // Playback position -> fraction of the waveform width.
    function fractionForTime(positionSec, durationSec) {
        var d = Number(durationSec);
        if (!isFinite(d) || d <= 0) return 0;
        var p = Number(positionSec);
        if (!isFinite(p) || p <= 0) return 0;
        if (p >= d) return 1;
        return p / d;
    }

    // A click / drag position on the waveform -> seek time.
    function timeForFraction(fraction, durationSec) {
        var d = Number(durationSec);
        if (!isFinite(d) || d <= 0) return 0;
        var f = Number(fraction);
        if (!isFinite(f) || f <= 0) return 0;
        if (f >= 1) return d;
        return f * d;
    }

    // Pointer x within an element -> fraction along it.
    function fractionForOffset(offsetX, widthPx) {
        var w = Number(widthPx);
        if (!isFinite(w) || w <= 0) return 0;
        var x = Number(offsetX);
        if (!isFinite(x) || x <= 0) return 0;
        if (x >= w) return 1;
        return x / w;
    }

    // TIME readout: whole seconds, m:ss (Bruce, Dec 5, 2026:
    // drop the tenths; 240.31s reads "4:00"). Minutes are not
    // capped at 59; karaoke tracks are a few minutes long.
    // Display only: the position/duration values themselves
    // keep their full precision. The implementation is the
    // shared one (lib/timefmt.js).
    function formatTime(sec) {
        return Timefmt.formatTime(sec);
    }

    // Parse a host-typed time for the END readout edit: the
    // 'm:ss' shape formatTime produces ('4:17', '0:06', with
    // an optional fractional part '4:17.5'), or plain seconds
    // ('257', '257.5'). Returns seconds, or null for anything
    // else (junk, a zero or negative value, a seconds part of
    // 60 or more). The mirror of lib/keyname.js parseKeyInput:
    // the setter in app.js decides what a parsed value may do
    // (range against the track's duration); this only reads
    // the text.
    function parseTimeInput(input) {
        if (input === null || input === undefined) return null;
        var s = String(input).trim();
        if (!s) return null;
        var m = s.match(/^(\d+):([0-5]?\d(?:\.\d+)?)$/);
        if (m) {
            var v = Number(m[1]) * 60 + Number(m[2]);
            return (isFinite(v) && v > 0) ? v : null;
        }
        if (/^\d+(?:\.\d+)?$/.test(s)) {
            var plain = Number(s);
            return (isFinite(plain) && plain > 0) ? plain : null;
        }
        return null;
    }

    // Precise time for the END drag (Bruce, Dec 6, 2026): while
    // the host drags the END readout the value moves in
    // milliseconds, so the field shows m:ss.mmm for the drag's
    // duration and sub-second movement stays visible. Idle the
    // readout is formatTime's whole-second m:ss, like TIME.
    // The implementation is the shared one (lib/timefmt.js).
    function formatTimeMs(sec) {
        return Timefmt.formatTimeMs(sec);
    }

    // END drag math (Bruce, Dec 6, 2026): dragging the END
    // readout left/right moves the audio end by milliseconds
    // behind the m:ss display: DRAG_MS_PER_PX per pixel of
    // horizontal travel, DRAG_FINE_MS_PER_PX with Shift held.
    // The result is rounded to whole milliseconds and clamped
    // to [0, durationSec] (a duration of 0 or unknown clamps
    // only at zero). Pure: the caller owns the live holder,
    // the marker redraw, and the commit on release.
    var DRAG_MS_PER_PX = 10;
    var DRAG_FINE_MS_PER_PX = 1;
    function dragAudioEndSec(startSec, deltaPx, durationSec, fine) {
        var start = Number(startSec);
        if (!isFinite(start) || start < 0) start = 0;
        var dx = Number(deltaPx);
        if (!isFinite(dx)) dx = 0;
        var rate = (fine ? DRAG_FINE_MS_PER_PX : DRAG_MS_PER_PX) / 1000;
        var v = start + dx * rate;
        if (v < 0) v = 0;
        var dur = Number(durationSec);
        if (isFinite(dur) && dur > 0 && v > dur) v = dur;
        return Math.round(v * 1000) / 1000;
    }

    // The audio-end marker's x position in a waveform of
    // `widthPx` device pixels: the vertical bar the player
    // draws where the audible audio stops and the silent tail
    // begins (Bruce, Dec 6, 2026: "a | added to the waveform,
    // identifying the track end position"). -1 when there is
    // nothing to mark (no usable end, no duration, no width).
    // An end at the very start draws nothing either; an end
    // at the duration returns the full width and the caller
    // clamps the bar inside the canvas.
    function audioEndMarkerX(audioEndSec, durationSec, widthPx) {
        var w = Number(widthPx);
        if (!isFinite(w) || w <= 0) return -1;
        var f = fractionForTime(audioEndSec, durationSec);
        if (!(f > 0)) return -1;
        return Math.round(f * w);
    }

    // START drag math (Bruce, Dec 14, 2026): the head's
    // mirror of the END drag. Dragging the START readout
    // left/right moves the audio start by the same
    // milliseconds-per-pixel rates (DRAG_MS_PER_PX, Shift for
    // DRAG_FINE_MS_PER_PX), rounded to whole milliseconds and
    // clamped to [0, durationSec], so the two readouts feel
    // identical in the hand. The math is the end's, shared
    // rather than copied, so the rates can never drift apart.
    function dragAudioStartSec(startSec, deltaPx, durationSec, fine) {
        return dragAudioEndSec(startSec, deltaPx, durationSec, fine);
    }

    // The audio-start marker's x position: the vertical bar
    // the player draws where the audible audio begins and
    // the silent header ends, the head's mirror of the end
    // marker (display only; the drag lives on the START
    // readout, like the end's). -1 when there is nothing to
    // mark; a start at 0 draws nothing either (there is no
    // header to identify).
    function audioStartMarkerX(audioStartSec, durationSec, widthPx) {
        return audioEndMarkerX(audioStartSec, durationSec, widthPx);
    }

    // BPM display text: the value only when the track record
    // actually carries one (see the header note), shown as a
    // whole number (Bruce, Dec 5, 2026: drop the decimals;
    // 104.65 reads "105"). The stored value keeps its two
    // decimals; only this label rounds. Anything absent,
    // non-numeric or non-positive displays blank.
    // Dec 14, 2026 (Phase 3, Decision 6): `bpm` is the ONLY
    // BPM field. The lyrxBpm / tempo fallback branches that
    // used to sit here are gone: nothing anywhere writes
    // those names (Bruce confirmed), so the branches only
    // ever fired on records written outside this system.
    function bpmLabel(track) {
        if (!track) return '';
        var raw = null;
        if (track.bpm !== undefined && track.bpm !== null && track.bpm !== '') raw = track.bpm;
        if (raw === null) return '';
        var n = Number(raw);
        if (!isFinite(n) || n <= 0) return '';
        return String(Math.round(n));
    }

    return {
        DEFAULT_BUCKETS: DEFAULT_BUCKETS,
        computePeaks: computePeaks,
        computeEnvelope: computeEnvelope,
        DISPLAY_GAIN_DB: DISPLAY_GAIN_DB,
        DISPLAY_GAIN: DISPLAY_GAIN,
        scalePeakForDisplay: scalePeakForDisplay,
        fractionForTime: fractionForTime,
        timeForFraction: timeForFraction,
        fractionForOffset: fractionForOffset,
        formatTime: formatTime,
        formatTimeMs: formatTimeMs,
        dragAudioEndSec: dragAudioEndSec,
        dragAudioStartSec: dragAudioStartSec,
        DRAG_MS_PER_PX: DRAG_MS_PER_PX,
        DRAG_FINE_MS_PER_PX: DRAG_FINE_MS_PER_PX,
        parseTimeInput: parseTimeInput,
        audioEndMarkerX: audioEndMarkerX,
        audioStartMarkerX: audioStartMarkerX,
        bpmLabel: bpmLabel
    };
});
