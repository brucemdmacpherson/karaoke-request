// Bounded drive reads (v3.9.82, Bruce's Dec 7 2026 show-Mac
// failure). The Load Diagnostics log from that night:
//
//   9:27:18 PM  load requested — Becky - O-Town - All Or
//               Nothing [cdg/zip]; "waiting for next-track
//               prefetch — the pre-read of this track is
//               still running". No further entries for that
//               load ever: no read completion, no decode, no
//               error.
//   9:28:16 PM  retry: "drive file read start — resolving
//               the zip file on the drive". Nothing after
//               for 46 s.
//   9:29:02 PM  Jordan - Bop To The Top: same hang at the
//               same step.
//   9:29:12 PM  player reloaded; library load fine (that is
//               IndexedDB, not the drive); the warm-up
//               pre-read of Bop To The Top was still
//               "still running" 30 s after it started.
//
// Meanwhile Spotify filler played on its own path and every
// filler stop deferred to a singer track that was "loading",
// so the show wedged: karaoke never took the stage and the
// filler controls looked dead.
//
// The trace: every await in the chain is a bare platform
// call. fileForTrack awaits handle.getFile() /
// resolver.resolveSegments (directory values() iteration);
// the prefetch (buildWarmCache) awaits the same, plus
// openZipArchive's full-archive read and the byte reads;
// loadTrack awaits the prefetch promises themselves. A File
// System Access read whose volume has stopped answering
// neither resolves nor rejects, and with no bound anywhere,
// one dead read held the prefetch promise, the load waiting
// on it, and the loading marker (karaokeBusy) forever. A
// record with no _rel fails FAST by contrast (fileForTrack
// returns null -> "File is no longer on the drive"), so the
// healed-source shape of the two hanging tracks is not the
// mechanism: both reached "drive file read start" and
// awaited the platform.
//
// The fix: raceReadTimeout bounds each platform read (and
// loadTrack's waits on the prefetch promises). On timeout it
// logs "drive read timeout" and rejects with a
// driveReadTimeout error, so the prefetch settles (skipped),
// the load fails loudly (load failed + a status naming the
// drive), the loading marker releases, and a later load can
// proceed. These tests reproduce the hang shape (platform
// promises that never settle) against the extracted player
// functions and pin the bounded behavior.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const APP_JS = fs.readFileSync(path.join(ROOT, 'public', 'player', 'app.js'), 'utf8');

function extractFn(src, name, isAsync) {
    const re = new RegExp((isAsync ? 'async function ' : 'function ') + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\}');
    const m = src.match(re);
    assert.ok(m, 'expected to find ' + name + ' in app.js');
    return m[0];
}

const never = () => new Promise(() => {});
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// An engine with the extracted read path. The resolver stub
// is switchable: 'hang' makes every platform promise never
// settle (the Dec 7 shape), 'ok' answers at once, 'missing'
// resolves nothing. The read bound is shrunk to 60 ms
// through the DRIVE_READ_TIMEOUT_MS constant the helper
// consults, so the tests run in milliseconds, not 30 s.
function makeEngine(mode) {
    const logs = [];
    const state = { mode };
    const fakeFile = { name: 'SC0000-01 - O-Town - All Or Nothing.zip', size: 12345 };
    const resolver = {
        resolveSegments: async (segments) => {
            if (state.mode === 'hang') return never();
            if (state.mode === 'missing') return null;
            return { handle: { getFile: async () => fakeFile }, rel: segments.slice() };
        },
        listDir: async () => {
            if (state.mode === 'hang') return never();
            return null;
        }
    };
    const sandbox = {
        console, setTimeout, clearTimeout,
        resolver,
        trackHandleCache: new Map(),
        siblingHandleCache: new Map(),
        JSZip: { loadAsync: async () => never() },
        ResolveLib: { findZipPairForTrack: () => null, zipPairMatchesTrack: () => false },
        karaokeBusy: () => false,
        ensureAudio: () => {},
        audioCtx: { decodeAudioData: async () => ({ duration: 1, sampleRate: 44100, numberOfChannels: 2 }) },
        maybeAnalyseTrack: () => {},
        loadLog: (ev, detail) => { logs.push(ev + '|' + (detail || '')); }
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    const src = [
        'const DRIVE_READ_TIMEOUT_MS = 60;',
        'const AudioEndLib = window.KaraokeAudioEnd || null;',
        'const AUDIO_END_MIN_TAIL_S = 1.0;',
        extractFn(APP_JS, 'raceReadTimeout', false),
        extractFn(APP_JS, 'trackFileName', false),
        extractFn(APP_JS, 'fileForTrack', true),
        extractFn(APP_JS, 'siblingFile', true),
        extractFn(APP_JS, 'zipErrorKind', false),
        extractFn(APP_JS, 'loadZipJsFallback', false),
        extractFn(APP_JS, 'openZipArchive', true),
        extractFn(APP_JS, 'noteAudioEnd', false),
        extractFn(APP_JS, 'noteAudioStart', false),
        extractFn(APP_JS, 'buildWarmCache', true),
        'this.__x = { raceReadTimeout, fileForTrack, siblingFile, openZipArchive, buildWarmCache };'
    ].join('\n');
    vm.runInContext(src, sandbox);
    return { x: sandbox.__x, logs, fakeFile, setMode: (m) => { state.mode = m; } };
}

const ZIP_TRACK = {
    id: 't-hang', kind: 'cdg', source: 'zip', missing: false,
    artist: 'O-Town', title: 'All Or Nothing',
    _rel: ['Some Folder', 'SC0000-01 - O-Town - All Or Nothing.zip'],
    audioEntry: '', graphicsEntry: ''
};

// --- the helper itself ------------------------------------------------------

test('raceReadTimeout: a read that never settles rejects as a drive timeout and logs it', async () => {
    const e = makeEngine('ok');
    const started = Date.now();
    await assert.rejects(
        e.x.raceReadTimeout(never(), 'resolving the test file on the drive'),
        (err) => {
            assert.ok(err.driveReadTimeout, 'the error is flagged as a drive read timeout');
            assert.ok(/drive stopped answering/i.test(err.message), 'the message names the drive: ' + err.message);
            return true;
        });
    assert.ok(Date.now() - started < 5000, 'the rejection arrived at the bound, not never');
    assert.ok(e.logs.some(l => l.startsWith('drive read timeout|')), 'the abandonment is in the load log: ' + e.logs.join(' ; '));
});

test('raceReadTimeout: a read that answers in time passes its value through, untimed', async () => {
    const e = makeEngine('ok');
    assert.strictEqual(await e.x.raceReadTimeout(Promise.resolve(42), 'a fast read'), 42);
    assert.ok(!e.logs.some(l => l.startsWith('drive read timeout|')), 'no timeout was logged');
});

test('raceReadTimeout: a read that fails with its own error propagates that error, not a timeout', async () => {
    const e = makeEngine('ok');
    const boom = new Error('NotFoundError: gone');
    await assert.rejects(e.x.raceReadTimeout(Promise.reject(boom), 'a failing read'), (err) => err === boom);
    assert.ok(!e.logs.some(l => l.startsWith('drive read timeout|')), 'a real error is not rebranded as a timeout');
});

// --- fileForTrack: the 9:28 PM retry shape ----------------------------------

test('fileForTrack: a resolve that never settles fails the read instead of hanging it', async () => {
    const e = makeEngine('hang');
    await assert.rejects(e.x.fileForTrack(ZIP_TRACK), (err) => {
        assert.ok(err.driveReadTimeout, 'flagged as a drive read timeout');
        return true;
    });
    assert.ok(e.logs.some(l => l.startsWith('drive read timeout|')), 'logged: ' + e.logs.join(' ; '));
});

test('fileForTrack: after a timed-out read, a later read of the same track can proceed', async () => {
    const e = makeEngine('hang');
    await assert.rejects(e.x.fileForTrack(ZIP_TRACK), (err) => !!err.driveReadTimeout);
    // The drive answers again (woken, reconnected): the same
    // track resolves, proving the timeout did not wedge the
    // handle cache or the resolver for later loads.
    e.setMode('ok');
    const file = await e.x.fileForTrack(ZIP_TRACK);
    assert.strictEqual(file, e.fakeFile, 'the later read returns the file');
});

test('fileForTrack: a track that is not on the drive still fails fast with null, no timeout', async () => {
    const e = makeEngine('missing');
    assert.strictEqual(await e.x.fileForTrack(ZIP_TRACK), null, 'missing resolves to null as before');
    assert.ok(!e.logs.some(l => l.startsWith('drive read timeout|')), 'no timeout was logged for a fast null');
});

test('siblingFile: a folder listing that never settles fails instead of hanging', async () => {
    const e = makeEngine('hang');
    const pair = { id: 't-pair', kind: 'cdg', source: 'file', _rel: ['Pairs', 'x.mp3'], graphicsPath: 'x.cdg' };
    await assert.rejects(e.x.siblingFile(pair, 'x.cdg'), (err) => !!err.driveReadTimeout);
});

// --- openZipArchive: the archive read ---------------------------------------

test('openZipArchive: an archive read that never settles times out and is not misread as corruption', async () => {
    const e = makeEngine('ok'); // JSZip.loadAsync in this engine never settles
    await assert.rejects(e.x.openZipArchive({ name: 'x.zip' }), (err) => {
        assert.ok(err.driveReadTimeout, 'the failure is the drive timeout');
        assert.ok(!/compression .* unknown/.test(err.message), 'not the unsupported-compression verdict');
        return true;
    });
});

// --- the wedge itself: prefetch + the load's wait ----------------------------

test('the Dec 7 wedge: a hung pre-read settles, the load waiting on it is released, and a later load proceeds', async () => {
    const e = makeEngine('hang');
    // The next-track prefetch starts while the previous song
    // plays (startNextPrefetch's shape: build, catch, cache
    // or skip). On the unmodified code this promise never
    // settles, because buildWarmCache's drive read never
    // comes back.
    let prefetchError = null;
    const prefetch = (async () => {
        try { return await e.x.buildWarmCache(ZIP_TRACK); }
        catch (err) { prefetchError = err; return null; }
    })();
    // Play is pressed: loadTrack waits on the prefetch
    // promise, bounded the same way loadTrackLoad now waits.
    await assert.rejects(
        e.x.raceReadTimeout(prefetch, 'the next-track pre-read of this track'),
        (err) => !!err.driveReadTimeout);
    // The prefetch itself has also settled by now (its own
    // reads are bounded), with the timeout as its failure.
    const cache = await prefetch;
    assert.strictEqual(cache, null, 'the hung pre-read produced no cache');
    assert.ok(prefetchError && prefetchError.driveReadTimeout,
        'the prefetch failed with the drive timeout, so its skip can be logged: ' + (prefetchError && prefetchError.message));
    assert.ok(e.logs.some(l => l.startsWith('drive read timeout|')), 'the timeout is in the load log');
    // And the show is not wedged: once the drive answers, a
    // fresh load of the same track proceeds.
    e.setMode('ok');
    assert.strictEqual(await e.x.fileForTrack(ZIP_TRACK), e.fakeFile, 'a later load reads the track');
    await sleep(0); // let any stray timers drain before the test ends
});

// --- static pins on the load path -------------------------------------------

test('loadTrackLoad waits on both prefetch promises through the bounded race', () => {
    const start = APP_JS.indexOf('async function loadTrackLoad(');
    assert.ok(start !== -1, 'expected to find loadTrackLoad in app.js');
    const body = APP_JS.slice(start, APP_JS.indexOf('async function loadManualFiles', start));
    assert.ok(body.includes('raceReadTimeout(warmPrefetchPromise,'), 'the warm-up prefetch wait is bounded');
    assert.ok(body.includes('raceReadTimeout(nextPrefetch.promise,'), 'the next-track prefetch wait is bounded');
    assert.strictEqual(body.split("loadLog('prefetch wait timed out'").length - 1, 2,
        'both waits log the fall-through to a direct load');
    assert.ok(!APP_JS.includes('try { await warmPrefetchPromise; } catch (e) {}'), 'the old unbounded warm-up wait is gone');
    assert.ok(!APP_JS.includes('try { await nextPrefetch.promise; } catch (e) {}'), 'the old unbounded next-track wait is gone');
});

test('the read chain is bounded at every platform step', () => {
    const fft = extractFn(APP_JS, 'fileForTrack', true);
    assert.ok(fft.includes('raceReadTimeout(cached.getFile()'), 'the cached-handle read is bounded');
    assert.ok(fft.includes('raceReadTimeout((async () => {'), 'the fresh resolve + open is bounded as one read');
    const sib = extractFn(APP_JS, 'siblingFile', true);
    assert.ok(sib.includes('raceReadTimeout(\n        resolver.listDir(') || sib.includes('raceReadTimeout('), 'the sibling lookup is bounded');
    const zip = extractFn(APP_JS, 'openZipArchive', true);
    assert.ok(zip.includes('raceReadTimeout(JSZip.loadAsync(file)'), 'the archive read is bounded');
    const warm = extractFn(APP_JS, 'buildWarmCache', true);
    assert.ok(warm.includes('raceReadTimeout(file.arrayBuffer()'), 'the prefetch byte reads are bounded');
});

test('a drive timeout is never treated as corruption', () => {
    // The prefetch's two corruption catches return without
    // marking, the load's zip-open catch rethrows to the
    // plain failure path (no mark, no queue skip), and the
    // recheck keeps the mark's original reason.
    assert.strictEqual((APP_JS.match(/if \(e && e\.driveReadTimeout\) return null;/g) || []).length, 2,
        'both prefetch corruption catches exempt a drive timeout');
    assert.ok(APP_JS.includes('if (e && e.driveReadTimeout) throw e;'),
        'the load zip-open catch rethrows a drive timeout');
    assert.ok(APP_JS.includes('failure.driveReadTimeout && prev.reason'),
        'the recheck keeps the original reason on a drive timeout');
});
