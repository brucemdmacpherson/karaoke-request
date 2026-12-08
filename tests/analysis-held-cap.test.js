// Held analysis pass cap (Dec 8, 2026): a deferred BPM/key
// analysis pass pins its track's whole decoded AudioBuffer
// (80-97 MB each, measured on the show Mac) for as long as it
// waits out the song on stage, and nothing bounded how many
// could stack up during a busy stretch; Bruce's Dec 8 session
// RAM climbed 60% -> 76% over ~15 tracks. The warm cache
// itself is single-slot by design (one playing track + one
// prefetched next); the unbounded retention was here. At most
// 2 passes stay held; a new hold drops the oldest, releases
// its buffer, removes the track from analysisInFlight (so it
// earns a fresh pass on its next load), and logs the eviction
// with the track name and approximate MB freed. A dropped
// pass's re-check timer fires once and does nothing. The
// waveform envelope cache likewise became an LRU capped at
// 100 instead of a clear-all at 500. These tests extract the
// real functions from app.js into a stubbed sandbox where a
// song is always on stage (every pass defers). Run: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP_JS = fs.readFileSync(path.join(__dirname, '..', 'public', 'player', 'app.js'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function extractThrough(src, startMarker, fnMarker) {
    const start = src.indexOf(startMarker);
    assert.ok(start >= 0, 'start marker present: ' + startMarker);
    const fnStart = src.indexOf(fnMarker, start);
    assert.ok(fnStart >= 0, 'function marker present: ' + fnMarker);
    let depth = 0;
    let i = src.indexOf('{', fnStart);
    const open = i;
    for (; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}') { depth--; if (depth === 0) break; }
    }
    assert.ok(depth === 0 && i > open, 'balanced function body for ' + fnMarker);
    return src.slice(start, i + 1);
}

function extractFunction(src, name) {
    const marker = 'function ' + name + '(';
    const fnStart = src.indexOf(marker);
    assert.ok(fnStart >= 0, 'function present: ' + name);
    let depth = 0;
    let i = src.indexOf('{', fnStart);
    const open = i;
    for (; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}') { depth--; if (depth === 0) break; }
    }
    assert.ok(depth === 0 && i > open, 'balanced function body for ' + name);
    return src.slice(fnStart, i + 1);
}

function makeHarness() {
    const logs = [];
    const calls = { analyse: 0 };
    const sandbox = {
        console, setTimeout, clearTimeout,
        AnalysisLib: { analyse: () => { calls.analyse++; return null; } },
        ANALYSIS_DETECTOR_VERSION: 3,
        analysisInFlight: new Set(),
        trackHasBpm: () => false,
        trackHasKey: () => false,
        trackNeedsKeyModeCapture: () => false,
        trackAnalysisVersion: () => 0,
        karaokeSongPlaying: () => true, // a song is always on stage: every pass defers
        loadLog: (event, detail) => logs.push({ event, detail })
    };
    vm.createContext(sandbox);
    const src = [
        extractThrough(APP_JS, 'const deferredAnalysisRuns', 'function capDeferredAnalysisRuns'),
        extractFunction(APP_JS, 'maybeAnalyseTrack'),
        'globalThis.__api = { maybeAnalyseTrack, held: () => deferredAnalysisRuns.size, inFlight: analysisInFlight };'
    ].join('\n');
    vm.runInContext(src, sandbox);
    return { api: sandbox.__api, logs, calls };
}

function fakeTrack(n) {
    return { id: 't' + n, artist: 'Artist ' + n, title: 'Song ' + n };
}
function fakeBuffer() {
    // ~67 MB decoded: 8,820,000 samples x 2 channels x 4 bytes.
    return { length: 8820000, numberOfChannels: 2, duration: 200, sampleRate: 44100 };
}

test('held passes cap at 2: the oldest is evicted, logged, and free to re-earn a pass', async () => {
    const h = makeHarness();
    for (const n of [1, 2, 3, 4]) h.api.maybeAnalyseTrack(fakeTrack(n), fakeBuffer());
    await sleep(30); // the setTimeout(0) scheduling lands the runs in the deferral branch
    assert.strictEqual(h.api.held(), 2, 'only the two most recent passes stay held');
    assert.ok(!h.api.inFlight.has('t1') && !h.api.inFlight.has('t2'),
        'the evicted tracks leave analysisInFlight, so a later load re-earns a pass');
    assert.ok(h.api.inFlight.has('t3') && h.api.inFlight.has('t4'),
        'the surviving held passes keep their in-flight marks');
    const evictions = h.logs.filter((l) => l.event === 'track analysis evicted');
    assert.strictEqual(evictions.length, 2, 'one eviction line per dropped pass');
    assert.ok(evictions[0].detail.includes('Artist 1 - Song 1'), 'the first eviction names the oldest track');
    assert.ok(evictions[0].detail.includes('approxMB=67'), 'the eviction names the approximate size released: ' + evictions[0].detail);
    assert.ok(evictions[1].detail.includes('Artist 2 - Song 2'), 'the second eviction names the next-oldest track');
});

test('an evicted pass never runs, even when its re-check timer fires', async () => {
    const h = makeHarness();
    for (const n of [1, 2, 3]) h.api.maybeAnalyseTrack(fakeTrack(n), fakeBuffer());
    await sleep(30);
    assert.strictEqual(h.api.held(), 2);
    await sleep(1150); // the held passes' 1s re-checks fire (stage still busy: they hold again)
    assert.strictEqual(h.api.held(), 2, 'the survivors hold again without growing the set');
    assert.strictEqual(h.calls.analyse, 0, 'no pass ran while the stage was busy, evicted or not');
    assert.strictEqual(h.logs.filter((l) => l.event === 'track analysis evicted').length, 1,
        'the re-checks do not stack up new evictions');
});

test('wiring: the cap is enforced from the deferral branch, and the envelope cache is LRU-bounded', () => {
    const maybe = extractFunction(APP_JS, 'maybeAnalyseTrack');
    assert.ok(maybe.includes('deferredAnalysisRuns.add(run);') && maybe.includes('capDeferredAnalysisRuns(run);'),
        'a hold enforces the cap');
    assert.ok(maybe.includes('if (run.__analysisDropped) return;'), 'a dropped pass stops at its re-check');
    assert.ok(APP_JS.includes('const WAVEFORM_CACHE_MAX = 100;'), 'the envelope cache has an LRU cap');
    assert.ok(!APP_JS.includes('waveformPeaksCache.size > 500'), 'the old clear-all-at-500 bound is gone');
});
