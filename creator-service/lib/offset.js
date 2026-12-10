// Mode 2 offset measurement: how far the timing source's
// audio runs from the audio source's audio, measured by
// cross-correlating their energy envelopes.
//
// The measurement is ANCHORED at both ends of the song (spec,
// Mode 2 step 3): a coarse whole-song correlation finds the
// rough lag, then local correlations around the first and
// last sung lines refine it. When the two anchors disagree
// beyond DRIFT_THRESHOLD_S, the sources run at slightly
// different tempos and the implied linear stretch is applied
// to every timing; either way the numbers are stored on the
// job and shown, never applied silently.
//
// The mapping is audioT = a + b * timingT. With no drift,
// b = 1 and a is the anchors' mean offset. All functions here
// are pure envelope math except decodeMonoPcm, the one ffmpeg
// boundary (injectable at the pipeline for tests).
'use strict';
const { spawn } = require('node:child_process');
const Creator = require('./creator.js');

const DRIFT_THRESHOLD_S = 0.3;
const MIN_ANCHOR_SCORE = 0.2;

// Shared implementation (v0.8.12, review 5.5).
const roundCentis = Creator.roundCentis;

// RMS energy envelope of mono samples at hopSec resolution.
function envelopeFromSamples(samples, sampleRate, hopSec = 0.05) {
    const hop = Math.max(1, Math.round(sampleRate * hopSec));
    const out = new Float32Array(Math.ceil(samples.length / hop));
    for (let i = 0; i < out.length; i++) {
        let sum = 0;
        const start = i * hop;
        const end = Math.min(samples.length, start + hop);
        for (let j = start; j < end; j++) sum += samples[j] * samples[j];
        out[i] = Math.sqrt(sum / Math.max(1, end - start));
    }
    return out;
}

// Normalized cross-correlation of a reference window against
// the target envelope over a lag range. lag is in envelope
// samples: target time = reference time + lag * hopSec.
// Returns { lagSamples, lagSec, score } for the best lag, or
// null when the window is unusable (silent / out of range).
function correlateWindow(refEnv, targetEnv, { startSec = 0, windowSec, lagMinSec = 0, lagMaxSec = 0, hopSec = 0.05 } = {}) {
    const start = Math.round(startSec / hopSec);
    const len = Math.round(windowSec / hopSec);
    if (len < 8 || start < 0 || start + len > refEnv.length) return null;
    let refMean = 0;
    for (let i = 0; i < len; i++) refMean += refEnv[start + i];
    refMean /= len;
    let refVar = 0;
    for (let i = 0; i < len; i++) refVar += (refEnv[start + i] - refMean) ** 2;
    if (refVar <= 1e-12) return null; // silence carries no timing
    const lagMin = Math.round(lagMinSec / hopSec);
    const lagMax = Math.round(lagMaxSec / hopSec);
    let best = null;
    for (let lag = lagMin; lag <= lagMax; lag++) {
        const tStart = start + lag;
        if (tStart < 0 || tStart + len > targetEnv.length) continue;
        let tMean = 0;
        for (let i = 0; i < len; i++) tMean += targetEnv[tStart + i];
        tMean /= len;
        let cov = 0, tVar = 0;
        for (let i = 0; i < len; i++) {
            const d = targetEnv[tStart + i] - tMean;
            cov += (refEnv[start + i] - refMean) * d;
            tVar += d * d;
        }
        if (tVar <= 1e-12) continue;
        const score = cov / Math.sqrt(refVar * tVar);
        if (!best || score > best.score) best = { lagSamples: lag, lagSec: roundCentis(lag * hopSec), score: Math.round(score * 1000) / 1000 };
    }
    return best;
}

// Coarse whole-song lag: correlate the reference's full
// envelope (in chunks, averaged) against the target over a
// wide lag range. Chunked so a long song stays cheap and a
// single loud section cannot dominate.
function coarseLag(refEnv, targetEnv, { hopSec = 0.05, maxLagSec = 60 } = {}) {
    const chunkSec = 20;
    const results = [];
    const totalSec = refEnv.length * hopSec;
    for (let s = 0; s + chunkSec <= totalSec; s += chunkSec) {
        const r = correlateWindow(refEnv, targetEnv, {
            startSec: s, windowSec: chunkSec,
            lagMinSec: -maxLagSec, lagMaxSec: maxLagSec, hopSec
        });
        if (r && r.score >= MIN_ANCHOR_SCORE) results.push(r);
    }
    if (!results.length) return null;
    results.sort((a, b) => a.lagSamples - b.lagSamples);
    const median = results[Math.floor(results.length / 2)];
    return { lagSec: median.lagSec, score: median.score, chunks: results.length };
}

// The full measurement. firstLineT / lastLineT are the first
// and last sung lines' start times in TIMING-source time.
// Returns null when neither anchor correlates (the caller
// then applies no shift and says so on the job).
function measureOffset({ timingEnv, audioEnv, hopSec = 0.05, firstLineT, lastLineT }) {
    if (!timingEnv || !audioEnv || typeof firstLineT !== 'number') return null;
    const coarse = coarseLag(timingEnv, audioEnv, { hopSec });
    if (!coarse) return null;
    const anchor = (lineT) => correlateWindow(timingEnv, audioEnv, {
        startSec: Math.max(0, lineT - 2), windowSec: 10,
        lagMinSec: coarse.lagSec - 2, lagMaxSec: coarse.lagSec + 2, hopSec
    });
    const first = anchor(firstLineT);
    const hasLast = typeof lastLineT === 'number' && lastLineT > firstLineT + 5;
    const last = hasLast ? anchor(lastLineT) : null;
    const usable = (r) => r && r.score >= MIN_ANCHOR_SCORE;
    if (!usable(first) && !usable(last)) return null;

    let offsetFirst, offsetLast, t1, t2;
    if (usable(first) && usable(last)) {
        offsetFirst = first.lagSec; offsetLast = last.lagSec;
        t1 = firstLineT; t2 = lastLineT;
    } else if (usable(first)) {
        offsetFirst = offsetLast = first.lagSec; t1 = t2 = firstLineT;
    } else {
        offsetFirst = offsetLast = last.lagSec; t1 = t2 = lastLineT;
    }
    const drift = roundCentis(offsetLast - offsetFirst);
    let a, b, stretchApplied = false;
    if (Math.abs(drift) > DRIFT_THRESHOLD_S && t2 > t1) {
        b = ((t2 + offsetLast) - (t1 + offsetFirst)) / (t2 - t1);
        a = (t1 + offsetFirst) - b * t1;
        stretchApplied = true;
    } else {
        b = 1;
        a = (offsetFirst + offsetLast) / 2;
    }
    return {
        offsetFirst: roundCentis(offsetFirst),
        offsetLast: roundCentis(offsetLast),
        drift,
        stretchApplied,
        a: Math.round(a * 10000) / 10000,
        b: Math.round(b * 100000) / 100000,
        scoreFirst: usable(first) ? first.score : null,
        scoreLast: usable(last) ? last.score : null,
        coarseLagSec: coarse.lagSec
    };
}

// Apply the measured map to every stamped word in a session.
function applyTimeMap(session, { a, b }) {
    let moved = 0;
    for (const line of (session && session.lines) || []) {
        for (const word of line.words || []) {
            if (typeof word.start === 'number') { word.start = roundCentis(Math.max(0, a + b * word.start)); moved++; }
            if (typeof word.end === 'number') { word.end = roundCentis(Math.max(0, a + b * word.end)); moved++; }
        }
    }
    return moved;
}

// The one boundary: decode an audio file to mono PCM with
// ffmpeg (same decode the editor waveform uses). The decode
// is capped (v0.8.12, review 4.2): maxSeconds of audio at
// the decode rate (default 30 minutes, far past any song)
// bounds the buffered PCM; past it the decode stops with a
// named error instead of growing without limit.
function decodeMonoPcm(ffmpegBin, filePath, { sampleRate = 8000, timeoutMs = 10 * 60 * 1000, maxSeconds = 1800 } = {}) {
    const maxBytes = sampleRate * 4 * maxSeconds;
    return new Promise((resolve, reject) => {
        const child = spawn(ffmpegBin, ['-v', 'error', '-i', filePath, '-ac', '1', '-ar', String(sampleRate), '-f', 'f32le', 'pipe:1'], { windowsHide: true });
        const chunks = [];
        let bytes = 0;
        const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('ffmpeg timed out decoding ' + filePath)); }, timeoutMs);
        child.stdout.on('data', d => {
            bytes += d.length;
            if (bytes > maxBytes) {
                clearTimeout(timer);
                child.kill('SIGKILL');
                reject(new Error('ffmpeg decode of ' + filePath + ' exceeded ' + maxSeconds + 's of audio; refusing to buffer more'));
                return;
            }
            chunks.push(d);
        });
        child.stderr.on('data', () => {});
        child.on('error', (e) => { clearTimeout(timer); reject(e); });
        child.on('close', (code) => {
            clearTimeout(timer);
            if (code !== 0) return reject(new Error('ffmpeg exited with code ' + code + ' decoding ' + filePath));
            const buf = Buffer.concat(chunks);
            resolve(new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 4)));
        });
    });
}

module.exports = {
    DRIFT_THRESHOLD_S, MIN_ANCHOR_SCORE,
    envelopeFromSamples, correlateWindow, coarseLag, measureOffset,
    applyTimeMap, decodeMonoPcm
};
