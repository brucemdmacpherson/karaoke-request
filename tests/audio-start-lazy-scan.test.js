// Tests for the computeAudioStart lazy window scan
// (Dec 7, 2026, the Pokemon Theme stutter follow-up):
//
// The v3.9.71 stall log's family (b): multiple 221-451 ms
// stalls during Pokemon Theme, EACH carrying a ~300 ms
// long task recorded since the previous stall, with the JS
// heap over 1 GB. The audit found the long task in
// lib/audioend.js: computeAudioStart (new in v3.9.71 for
// the stall-log enrichment) peaked EVERY 50 ms window of
// the whole decoded buffer up front, a synchronous pass
// over every sample of every channel (~18.5M samples for a
// stereo 3.5-minute track), even though the walk only ever
// reads windows from the start up to the first sustained
// audible window plus its 250 ms sustain lookahead.
// Measured on the pre-fix code: 115-200 ms in Node for a
// 210 s stereo buffer whose music starts at 5 s (the
// matching computeAudioEnd, which walks from the end and
// stops at the first audible window, took 0.2 ms). The
// scan runs on the main thread inside buildWarmCache
// (noteAudioStart is called right after the warm build's
// last pacing yield, with no yield inside the scan) while
// the previous song is playing, which is exactly a ~300 ms
// main-thread task against the ScriptProcessor audio
// callback on the show machine.
//
// The fix computes window peaks lazily (memoised) and
// stops at the first sustained window. These tests pin:
//   1. the marker is IDENTICAL to the original full-scan
//      algorithm across the shapes that matter (a reference
//      copy of the original algorithm lives below);
//   2. the scan's sample reads are bounded by the marker
//      position, not the buffer length (a counting channel
//      proves the tail of the buffer is never read).
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const AudioEnd = require(path.join(ROOT, 'public', 'player', 'lib', 'audioend.js'));
const SR = 44100;
const THRESHOLD = AudioEnd.THRESHOLD;
const WINDOW_MS = AudioEnd.WINDOW_MS;
const SUSTAIN_MS = AudioEnd.SUSTAIN_MS;

// The ORIGINAL (pre-fix) computeAudioStart algorithm,
// copied in spirit from v3.9.71: peak every window up
// front, then walk. The lazy scan must agree with it
// exactly on every shape.
function referenceAudioStart(buffer) {
    const sr = buffer.sampleRate;
    const len = buffer.length;
    const chans = buffer.numberOfChannels;
    const winSamples = Math.max(1, Math.round(sr * WINDOW_MS / 1000));
    const winCount = Math.ceil(len / winSamples);
    const sustainWins = Math.max(1, Math.round(SUSTAIN_MS / WINDOW_MS));
    function peakInRange(start, end) {
        let peak = 0;
        for (let ch = 0; ch < chans; ch++) {
            const data = buffer.getChannelData(ch);
            const stop = Math.min(end, data.length);
            for (let i = start; i < stop; i++) {
                let v = data[i];
                if (v < 0) v = -v;
                if (v > peak) peak = v;
            }
        }
        return peak;
    }
    const peaks = new Array(winCount);
    for (let w = 0; w < winCount; w++) {
        peaks[w] = peakInRange(w * winSamples, Math.min(len, (w + 1) * winSamples));
    }
    for (let c = 0; c < winCount; c++) {
        if (peaks[c] <= THRESHOLD) continue;
        let sustained = (winCount - 1 - c) < sustainWins;
        for (let k = c + 1; !sustained && k < winCount && k - c <= sustainWins; k++) {
            if (peaks[k] > THRESHOLD) sustained = true;
        }
        if (!sustained) continue;
        const start = c * winSamples;
        const end = Math.min(len, start + winSamples);
        let first = -1;
        for (let ch = 0; ch < chans; ch++) {
            const data = buffer.getChannelData(ch);
            for (let i = start; i < Math.min(end, data.length); i++) {
                let v = data[i];
                if (v < 0) v = -v;
                if (v > THRESHOLD) { if (first < 0 || i < first) first = i; break; }
            }
        }
        if (first < 0) first = start;
        return { audioStartSec: first / sr, durationSec: buffer.duration, headSec: first / sr };
    }
    return null;
}

function fakeBuffer(channels) {
    return {
        numberOfChannels: channels.length,
        length: channels[0].length,
        sampleRate: SR,
        duration: channels[0].length / SR,
        getChannelData: (ch) => channels[ch]
    };
}

function fill(data, fromSec, toSec, amp) {
    const from = Math.floor(fromSec * SR), to = Math.floor(toSec * SR);
    for (let i = from; i < to && i < data.length; i++) data[i] = amp || 0.5;
    return data;
}

const SHAPES = {
    'music after a 5 s header': () => fakeBuffer([fill(new Float32Array(30 * SR), 5, 30)]),
    'music from zero': () => fakeBuffer([fill(new Float32Array(12 * SR), 0, 12)]),
    'lone click then music': () => {
        const d = fill(new Float32Array(12 * SR), 4, 12);
        d[Math.floor(0.5 * SR)] = 0.9;
        return fakeBuffer([d]);
    },
    'lone blip only (undetermined)': () => {
        const d = new Float32Array(10 * SR);
        for (let i = 100000; i < 101000; i++) d[i] = 0.5;
        return fakeBuffer([d]);
    },
    'pure silence (undetermined)': () => fakeBuffer([new Float32Array(6 * SR)]),
    'sound only in the final 250 ms': () => fakeBuffer([fill(new Float32Array(10 * SR), 9.9, 10)]),
    'quiet passage after the start': () => {
        const d = fill(new Float32Array(9 * SR), 0, 3);
        fill(d, 6, 9);
        return fakeBuffer([d]);
    },
    'second channel only, starting at 4 s': () => {
        const l = new Float32Array(10 * SR);
        const r = fill(new Float32Array(10 * SR), 4, 10);
        return fakeBuffer([l, r]);
    },
    'scattered blips before the music': () => {
        const d = fill(new Float32Array(20 * SR), 12, 20);
        for (const s of [1, 3, 5, 7]) d[Math.floor(s * SR)] = 0.9;
        return fakeBuffer([d]);
    }
};

for (const [name, make] of Object.entries(SHAPES)) {
    test('lazy scan matches the full-scan marker: ' + name, () => {
        const buf = make();
        assert.deepStrictEqual(AudioEnd.computeAudioStart(buf), referenceAudioStart(buf));
    });
}

test('lazy scan never reads the buffer past the marker plus its sustain lookahead', () => {
    // A counting channel: every numeric-index read is
    // tallied. 60 s stereo, music from 5 s: the lazy scan
    // may read the header windows, the first sustained
    // window, its sustain lookahead, and the refinement
    // pass over that one window, per channel. The old
    // full scan read all 2 x 60 s of samples.
    let reads = 0;
    function countingChannel(data) {
        return new Proxy(data, {
            get(target, prop) {
                if (typeof prop === 'string' && /^\d+$/.test(prop)) reads++;
                return Reflect.get(target, prop, target);
            }
        });
    }
    const chans = [];
    for (let ch = 0; ch < 2; ch++) {
        chans.push(countingChannel(fill(new Float32Array(60 * SR), 5, 60)));
    }
    const buf = {
        numberOfChannels: 2,
        length: 60 * SR,
        sampleRate: SR,
        duration: 60,
        getChannelData: (ch) => chans[ch]
    };
    const info = AudioEnd.computeAudioStart(buf);
    assert.ok(info, 'info returned');
    assert.ok(Math.abs(info.audioStartSec - 5) < 0.06, 'marker at ~5 s, got ' + info.audioStartSec);
    const totalSamples = 2 * 60 * SR;
    assert.ok(reads < totalSamples * 0.2,
        'reads bounded near the marker: ' + reads + ' of ' + totalSamples + ' samples read');
});

test('lazy scan of a silent buffer still returns null (the one shape that must scan to the end)', () => {
    assert.strictEqual(AudioEnd.computeAudioStart(fakeBuffer([new Float32Array(4 * SR)])), null);
});
