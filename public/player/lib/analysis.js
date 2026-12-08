// Tempo (BPM) and key detection for the player, from the
// AudioBuffer the player already decoded at load time.
// Pure JS, no dependencies. Works in the browser
// (window.KaraokeAnalysis) and in Node (require), like the
// other player libs (waveform.js, audioend.js, ...).
//
// Bruce (Dec 5, 2026): "Are we able to build our own BPM
// detector and then save it to the database?" Yes, and key
// detection rides the same pass. No library track record
// carries a BPM (the LYRX XML has no bpm field), and most
// records have no pitch_key either, so the TIME / BPM / KEY
// row showed dashes. This lib estimates both from the audio;
// app.js runs it OFF the playback path (after playback has
// started, or during prefetch), at most once per track per
// detector version (ANALYSIS_VERSION, below), and
// saves the results onto the track record (bpm, and
// lyrxPitchKey in the library's own 1-12, A=1 representation).
// It only ever FILLS blanks: an imported pitch_key, a
// detected value, and above all a value the host typed in by
// hand are never overwritten.
//
// TEMPO method: an onset envelope (frame energy flux: the
// positive part of the frame-to-frame energy change, 1024
// sample frames at a 512 hop) is autocorrelated over the lag
// range for 40-240 BPM; the strongest lag (parabolic-refined)
// is the beat period. The result is octave-folded into
// 70-180 BPM (below 70 doubles, above 180 halves), the
// plausible range for this catalogue. Confidence is the peak
// autocorrelation relative to the zero-lag value; below the
// threshold the track is reported as unknown rather than
// guessed. A steady tone or silence has no onset flux, so it
// reports unknown: there is no beat to find.
//
// KEY method: a chromagram. The mono mixdown is decimated by
// 4 (to ~11 kHz), framed at 1024 samples, and each frame with
// real energy contributes Goertzel magnitudes at the
// equal-tempered notes C2-C5, folded into 12 pitch classes.
// The chroma profile is Pearson-correlated against BOTH
// Krumhansl key profiles, major and minor, each rotated to
// all 12 tonics (24 candidates); the best-correlating
// candidate wins, and a weak best correlation reports
// unknown. Detector version 1 (v3.9.58) tested the major
// profile only, and a minor-centred track whose chroma fits
// no major rotation (Bruce's "Bop To The Top": BPM found, key
// blank) came back unknown; version 2 tests both profiles.
// HONEST LIMITS: this estimates a tonic pitch class and a
// mode; the mode is only as good as the profile fit (a minor
// track whose chroma sits close to its relative major can
// still come back major, and a strong dominant can pull the
// tonic estimate to the fifth). Detector version 2 computed
// the mode and the save threw it away ("reported for logging
// only"), so the library kept the tonic alone and a minor key
// displayed as its major; version 3 persists the mode on the
// record (keyMode, alongside the tonic), and a v2-stamped
// record with a key but no mode earns one re-check under v3
// that can capture it. That is also why the host can click
// the KEY readout and correct either part by hand.
//
// Both detectors cap how much audio they scan (tempo the
// first 180 s, key the first 120 s: karaoke tonal centre and
// tempo are established well inside that), so the one-time
// background pass stays bounded on long tracks.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeAnalysis = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    var TEMPO_FRAME = 1024;
    var TEMPO_HOP = 512;
    var TEMPO_MIN_BPM = 40;
    var TEMPO_MAX_BPM = 240;
    var FOLD_MIN_BPM = 70;
    var FOLD_MAX_BPM = 180;
    var TEMPO_MIN_CONFIDENCE = 0.12;
    var TEMPO_MAX_SECONDS = 180;

    var KEY_DECIMATE = 4;
    var KEY_FRAME = 1024;
    var KEY_MIN_RMS = 0.02;
    var KEY_MIN_CONFIDENCE = 0.5;
    var KEY_MAX_SECONDS = 120;
    var KEY_MIDI_LO = 36; // C2
    var KEY_MIDI_HI = 72; // C5
    // Krumhansl-Kessler key profiles, by interval from the
    // tonic (0 = tonic ... 11 = leading tone).
    var MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
    var MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
    // Detector version, stamped onto the track record by
    // app.js (analysisVersion) so a track passed over by an
    // older detector gets exactly one re-check under a newer
    // one. Version 1 was the major-only key detector of
    // v3.9.58 (it shipped before the stamp existed, so its
    // records carry autoAnalysed with no analysisVersion);
    // version 2 adds the minor profile; version 3 persists
    // the winning mode on the record (keyMode) instead of
    // discarding it, which is the only reason a v2-stamped
    // keyed record needs its one re-check.
    var ANALYSIS_VERSION = 3;

    // --- buffer access (mirrors lib/waveform.js) ----------------

    function channelData(buffer, ch) {
        if (!buffer) return null;
        if (typeof buffer.getChannelData === 'function') {
            try { return buffer.getChannelData(ch); } catch (e) { return null; }
        }
        var sets = buffer.channelData || buffer.channels || null;
        return sets ? (sets[ch] || null) : null;
    }

    function channelCount(buffer) {
        if (!buffer) return 0;
        if (typeof buffer.numberOfChannels === 'number') return buffer.numberOfChannels;
        var sets = buffer.channelData || buffer.channels || null;
        return sets ? sets.length : 0;
    }

    function sampleLength(buffer) {
        if (!buffer) return 0;
        if (typeof buffer.length === 'number') return buffer.length;
        var d = channelData(buffer, 0);
        return d ? d.length : 0;
    }

    function sampleRate(buffer) {
        var sr = buffer ? Number(buffer.sampleRate) : NaN;
        return isFinite(sr) && sr > 0 ? sr : 0;
    }

    // Mono mixdown (channel average), capped at maxSeconds.
    // Returns { data, sampleRate } or null when the buffer's
    // samples cannot be read.
    function monoSamples(buffer, maxSeconds) {
        var sr = sampleRate(buffer);
        var len = sampleLength(buffer);
        var chans = channelCount(buffer);
        if (!sr || !len || !chans) return null;
        var cap = len;
        if (maxSeconds) cap = Math.min(len, Math.floor(sr * maxSeconds));
        var sets = [];
        for (var ch = 0; ch < chans; ch++) {
            var d = channelData(buffer, ch);
            if (!d) return null;
            sets.push(d);
        }
        var out = new Float32Array(cap);
        for (var i = 0; i < cap; i++) {
            var sum = 0;
            for (var c = 0; c < chans; c++) sum += sets[c][i] || 0;
            out[i] = sum / chans;
        }
        return { data: out, sampleRate: sr };
    }

    // --- tempo ---------------------------------------------------

    function foldBpm(bpm) {
        var b = Number(bpm);
        if (!isFinite(b) || b <= 0) return null;
        while (b < FOLD_MIN_BPM) b *= 2;
        while (b > FOLD_MAX_BPM) b /= 2;
        return b;
    }

    // { bpm, confidence } or null when no confident beat exists.
    function detectTempo(buffer) {
        var mono = monoSamples(buffer, TEMPO_MAX_SECONDS);
        if (!mono) return null;
        var data = mono.data, sr = mono.sampleRate;
        var frameCount = Math.floor((data.length - TEMPO_FRAME) / TEMPO_HOP) + 1;
        if (frameCount < 16) return null; // far too short to hold a tempo
        // Onset envelope: positive energy flux per frame.
        var flux = new Float32Array(frameCount);
        var prevEnergy = 0, fluxEnergy = 0;
        for (var f = 0; f < frameCount; f++) {
            var start = f * TEMPO_HOP;
            var energy = 0;
            for (var i = 0; i < TEMPO_FRAME; i++) {
                var v = data[start + i];
                energy += v * v;
            }
            var rise = energy - prevEnergy;
            flux[f] = rise > 0 ? rise : 0;
            fluxEnergy += flux[f] * flux[f];
            prevEnergy = energy;
        }
        if (!(fluxEnergy > 0)) return null; // steady or silent: no onsets at all
        var fps = sr / TEMPO_HOP;
        var lagMin = Math.max(2, Math.floor((60 / TEMPO_MAX_BPM) * fps));
        var lagMax = Math.min(frameCount - 2, Math.ceil((60 / TEMPO_MIN_BPM) * fps));
        if (lagMax <= lagMin) return null;
        var autocorr = function (lag) {
            var sum = 0;
            for (var j = 0; j + lag < frameCount; j++) sum += flux[j] * flux[j + lag];
            return sum;
        };
        var zeroLag = autocorr(0);
        if (!(zeroLag > 0)) return null;
        var bestLag = -1, bestVal = 0;
        for (var lag = lagMin; lag <= lagMax; lag++) {
            var val = autocorr(lag);
            if (val > bestVal) { bestVal = val; bestLag = lag; }
        }
        if (bestLag < 0 || !(bestVal > 0)) return null;
        var confidence = bestVal / zeroLag;
        if (confidence < TEMPO_MIN_CONFIDENCE) return null;
        // Parabolic refinement around the peak lag.
        var refined = bestLag;
        if (bestLag > lagMin && bestLag < lagMax) {
            var a = autocorr(bestLag - 1), b = bestVal, c = autocorr(bestLag + 1);
            var denom = a - 2 * b + c;
            if (denom !== 0) {
                var shift = 0.5 * (a - c) / denom;
                if (isFinite(shift) && Math.abs(shift) <= 1) refined = bestLag + shift;
            }
        }
        var bpm = foldBpm(60 * fps / refined);
        if (bpm === null) return null;
        return { bpm: Math.round(bpm * 100) / 100, confidence: confidence };
    }

    // --- key -----------------------------------------------------

    // Library pitch-key value (chromatic, A=1) for a pitch
    // class in C=0 terms (0=C, 9=A, ...).
    function keyValueForPitchClass(pc) {
        var n = ((Math.round(pc) % 12) + 12) % 12;
        return ((n + 3) % 12) + 1;
    }

    function pearson(xs, ys) {
        var n = xs.length;
        var mx = 0, my = 0, i;
        for (i = 0; i < n; i++) { mx += xs[i]; my += ys[i]; }
        mx /= n; my /= n;
        var num = 0, dx = 0, dy = 0;
        for (i = 0; i < n; i++) {
            var a = xs[i] - mx, b = ys[i] - my;
            num += a * b; dx += a * a; dy += b * b;
        }
        if (dx <= 0 || dy <= 0) return 0;
        return num / Math.sqrt(dx * dy);
    }

    // Detailed key result: { key, best }. `key` is the
    // detection ({ key, pitchClass, confidence, mode } with
    // `key` in the library representation, 1-12 A=1, and
    // `pitchClass` the same tonic in C=0 terms, for tests and
    // logging) or null when no candidate cleared the
    // confidence floor. `best` is the strongest correlation
    // seen across all 24 candidates even on a miss, so the
    // caller can log how close the track came; it is null
    // when the buffer yielded no chroma at all (silence,
    // unreadable), where there is no score to report.
    function detectKeyDetailed(buffer) {
        var mono = monoSamples(buffer, KEY_MAX_SECONDS);
        if (!mono) return { key: null, best: null };
        var sr = mono.sampleRate / KEY_DECIMATE;
        var len = Math.floor(mono.data.length / KEY_DECIMATE);
        if (len < KEY_FRAME * 4) return { key: null, best: null };
        var data = new Float32Array(len);
        for (var i = 0; i < len; i++) {
            var s = 0;
            for (var k = 0; k < KEY_DECIMATE; k++) s += mono.data[i * KEY_DECIMATE + k];
            data[i] = s / KEY_DECIMATE;
        }
        // Goertzel coefficients per note, computed once.
        var notes = [];
        for (var m = KEY_MIDI_LO; m <= KEY_MIDI_HI; m++) {
            var freq = 440 * Math.pow(2, (m - 69) / 12);
            notes.push({ pc: m % 12, coeff: 2 * Math.cos(2 * Math.PI * freq / sr) });
        }
        var chroma = new Float32Array(12);
        var framesUsed = 0;
        for (var start = 0; start + KEY_FRAME <= len; start += KEY_FRAME) {
            var rms = 0;
            for (var j = 0; j < KEY_FRAME; j++) rms += data[start + j] * data[start + j];
            rms = Math.sqrt(rms / KEY_FRAME);
            if (rms < KEY_MIN_RMS) continue; // silence proves nothing about the key
            framesUsed++;
            for (var n = 0; n < notes.length; n++) {
                var coeff = notes[n].coeff;
                var s1 = 0, s2 = 0;
                for (var t = 0; t < KEY_FRAME; t++) {
                    var s0 = data[start + t] + coeff * s1 - s2;
                    s2 = s1; s1 = s0;
                }
                var power = s1 * s1 + s2 * s2 - coeff * s1 * s2;
                chroma[notes[n].pc] += Math.sqrt(Math.max(0, power)) / KEY_FRAME;
            }
        }
        if (!framesUsed) return { key: null, best: null };
        var total = 0;
        for (var p = 0; p < 12; p++) total += chroma[p];
        if (!(total > 0)) return { key: null, best: null };
        var chromaArr = Array.from(chroma);
        // 24 candidates: both profiles at every tonic. The
        // winning mode rides the result: since detector v3
        // the caller persists it on the record (keyMode)
        // alongside the tonic pitch class.
        var candidates = [
            { profile: MAJOR_PROFILE, mode: 'major' },
            { profile: MINOR_PROFILE, mode: 'minor' }
        ];
        var bestPc = -1, bestR = -Infinity, bestMode = null;
        for (var c = 0; c < candidates.length; c++) {
            for (var tonic = 0; tonic < 12; tonic++) {
                var profile = new Array(12);
                for (var idx = 0; idx < 12; idx++) profile[idx] = candidates[c].profile[(idx - tonic + 12) % 12];
                var r = pearson(chromaArr, profile);
                if (r > bestR) { bestR = r; bestPc = tonic; bestMode = candidates[c].mode; }
            }
        }
        var best = isFinite(bestR) ? bestR : null;
        if (bestPc < 0 || bestR < KEY_MIN_CONFIDENCE) return { key: null, best: best };
        return {
            key: {
                key: keyValueForPitchClass(bestPc),
                pitchClass: bestPc,
                confidence: bestR,
                mode: bestMode
            },
            best: best
        };
    }

    // { key, pitchClass, confidence, mode } or null.
    function detectKey(buffer) {
        return detectKeyDetailed(buffer).key;
    }

    // One pass over the buffer for both estimates; either may
    // be null independently. `keyBest` carries the strongest
    // key correlation even when `key` is null, so a miss is
    // diagnosable from the log.
    function analyse(buffer) {
        var kd = detectKeyDetailed(buffer);
        return { bpm: detectTempo(buffer), key: kd.key, keyBest: kd.best };
    }

    return {
        detectTempo: detectTempo,
        detectKey: detectKey,
        detectKeyDetailed: detectKeyDetailed,
        analyse: analyse,
        foldBpm: foldBpm,
        keyValueForPitchClass: keyValueForPitchClass,
        TEMPO_MIN_CONFIDENCE: TEMPO_MIN_CONFIDENCE,
        KEY_MIN_CONFIDENCE: KEY_MIN_CONFIDENCE,
        MAJOR_PROFILE: MAJOR_PROFILE,
        MINOR_PROFILE: MINOR_PROFILE,
        ANALYSIS_VERSION: ANALYSIS_VERSION
    };
});
