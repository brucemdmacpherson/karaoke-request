// Tests for the playback-safe change-track flow (Bruce, live
// Dec 5 2026): selecting Change Track in the player while a
// singer was performing made the playing song skip, apparently
// from the load the operation put on the player. Bruce works
// on songs while singers sing, so the whole flow (open the
// dialog, search in it, attach a different track to a queued
// song) must never disturb the track on stage. His ruling on
// the trade-off: "the playing track is the priority; the work
// does not need to be instantaneous, it just doesn't need to
// completely defer during a song." So during playback the
// dialog search and the attach's warm-cache consequence run
// CONCURRENTLY but throttled, in small yielding slices that
// make steady progress and complete when they complete; full
// speed when nothing is playing. These tests pin:
//   1. lib/search.js searchTracksChunked: identical results
//      to searchTracks, scanned in bounded slices with yields
//      between them, cancellable.
//   2. The dialog: while karaokeBusy, renderChangeFileList
//      shows "Searching..." and paints only when the sliced
//      scan completes (the track never "ends" in the test, so
//      completion proves there is no defer-until-track-end);
//      while idle it paints synchronously, as before.
//   3. applyChangeFile: the attach and the history event are
//      immediate even during playback; the stale prefetch /
//      warm cache for the edited next-up item is discarded and
//      re-aimed; the on-stage item is record-only (no reload);
//      and the previously undefined syncNow() now exists, so
//      the flow no longer throws mid-apply.
//   4. buildWarmCache paces its phases with yields while a
//      track is on stage (logging 'warm build throttled'
//      once) and never yields when idle.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const PLAYER = path.join(ROOT, 'public', 'player');
const APP_JS = fs.readFileSync(path.join(PLAYER, 'app.js'), 'utf8');
const Search = require(path.join(PLAYER, 'lib', 'search.js'));
const Picker = require(path.join(PLAYER, 'lib', 'picker.js'));
const KeyName = require(path.join(PLAYER, 'lib', 'keyname.js'));

function extractFn(src, name, isAsync) {
    const re = new RegExp((isAsync ? 'async function ' : 'function ') + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\}');
    const m = src.match(re);
    assert.ok(m, 'expected to find ' + name + ' in app.js');
    return m[0];
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function waitFor(pred, what) {
    const deadline = Date.now() + 5000;
    while (!pred()) {
        if (Date.now() > deadline) assert.fail('timed out waiting for ' + what);
        await sleep(5);
    }
}

// --- 1. the chunked library search -------------------------------------------

function bigLibrary(n) {
    const tracks = [];
    for (let i = 0; i < n; i++) {
        const t = { id: 't' + i, kind: 'cdg', artist: 'Artist ' + (i % 50), title: 'Song Number ' + i };
        t._hay = Search.haystack(t);
        tracks.push(t);
    }
    return tracks;
}

test('chunked search returns exactly what searchTracks returns', async () => {
    const tracks = bigLibrary(3000);
    tracks[2999].title = 'Unique Zebra Finale';
    tracks[2999]._hay = Search.haystack(tracks[2999]);
    for (const q of ['song', 'artist 7 song', 'unique zebra', 'nothing matches this', '']) {
        const sync = Search.searchTracks(tracks, q, 100);
        const chunked = await Search.searchTracksChunked(tracks, q, 100, { chunkSize: 250, yieldFn: () => Promise.resolve() });
        assert.deepStrictEqual(chunked.map(t => t.id), sync.map(t => t.id), 'same results for query ' + JSON.stringify(q));
    }
});

test('chunked search scans in bounded slices and yields between them', async () => {
    const tracks = bigLibrary(10000);
    let yields = 0;
    const out = await Search.searchTracksChunked(tracks, 'no such song anywhere', 100, {
        chunkSize: 500,
        yieldFn: () => { yields++; return Promise.resolve(); }
    });
    assert.deepStrictEqual(out, [], 'a no-match query scans the whole library and finds nothing');
    assert.strictEqual(yields, 19, 'a 10000-record scan at 500/slice yields 19 times (20 slices, no long single block)');
});

test('chunked search makes progress slice by slice, then completes', async () => {
    const tracks = bigLibrary(4000);
    let yields = 0;
    let settled = false;
    const p = Search.searchTracksChunked(tracks, 'song number 3999', 100, {
        chunkSize: 1000,
        yieldFn: () => { yields++; return sleep(1); }
    }).then(r => { settled = true; return r; });
    await sleep(0);
    assert.ok(!settled, 'not settled after the first slice: the scan is genuinely sliced');
    const out = await p;
    assert.ok(yields >= 2, 'multiple slices ran before completion');
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].id, 't3999', 'the deep match is found without any external trigger (no deferral)');
});

test('a cancelled chunked search stops early and resolves null', async () => {
    const tracks = bigLibrary(10000);
    let checks = 0;
    const out = await Search.searchTracksChunked(tracks, 'nothing here', 100, {
        chunkSize: 500,
        yieldFn: () => Promise.resolve(),
        isCancelled: () => { checks++; return checks > 3; }
    });
    assert.strictEqual(out, null, 'cancellation resolves null, distinct from an empty result set');
    assert.ok(checks <= 5, 'the scan stopped shortly after cancellation instead of running to the end');
});

// --- 2. the dialog search, extracted ------------------------------------------

function fakeElement(tag) {
    return {
        tagName: String(tag || '').toUpperCase(),
        children: [],
        listeners: {},
        className: '',
        textContent: '',
        title: '',
        innerHTML: '',
        appendChild(child) { this.children.push(child); return child; },
        addEventListener(type, fn) { this.listeners[type] = fn; }
    };
}

function makeDialogEngine(library, busy) {
    const els = {
        changeFileSearch: Object.assign(fakeElement('input'), { value: '' }),
        changeFileList: fakeElement('tbody'),
        changeFileStatus: fakeElement('p')
    };
    let yields = 0;
    // The dialog's throttled scan runs the dashboard's own
    // matching rules via lib/picker.js (the parity merge: the
    // chunked twins Picker.searchChunked / Picker.
    // versionsChunked, identical results to the synchronous
    // Picker scans). Wrap searchChunked to count its yields.
    const countingPicker = Object.assign({}, Picker, {
        searchChunked(tracks, q, opts) {
            return Picker.searchChunked(tracks, q, Object.assign({}, opts, {
                yieldFn: () => { yields++; return sleep(0); }
            }));
        }
    });
    const sandbox = {
        console,
        setTimeout,
        state: { library },
        Picker: countingPicker,
        changeFileItem: null,
        KeyName,
        karaokeBusy: () => busy,
        $: (id) => els[id],
        document: {
            createElement: (tag) => fakeElement(tag),
            createTextNode: (text) => ({ isText: true, textContent: text })
        },
        fmtTime: (s) => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0'),
        applyChangeFile: () => {}
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    const prelude = APP_JS.match(/const CHANGE_FILE_SEARCH_CHUNK = \d+;\nlet changeFileSearchGen = \d+;\nlet changeFileVisibleCache = null;[^\n]*/)[0];
    const src = [
        prelude,
        extractFn(APP_JS, 'changeFileVisibleTracks', false),
        extractFn(APP_JS, 'startChangeFileThrottledSearch', false),
        extractFn(APP_JS, 'renderChangeFileList', false),
        'this.__render = renderChangeFileList;'
    ].join('\n');
    vm.runInContext(src, sandbox);
    return { els, render: () => sandbox.__render(), yields: () => yields };
}

test('dialog search during playback: "Searching..." first, sliced scan, paints on completion', async () => {
    const tracks = bigLibrary(5000);
    const eng = makeDialogEngine(tracks, true);
    eng.els.changeFileSearch.value = 'no match anywhere';
    eng.render();
    assert.strictEqual(eng.els.changeFileStatus.textContent, 'Searching...',
        'the throttled search announces itself instead of blocking');
    assert.strictEqual(eng.els.changeFileList.children.length, 0, 'nothing painted yet, and the caller was not blocked');
    // karaokeBusy stays true for the whole test: the track on
    // stage never ends, so completion here proves the work is
    // throttled-concurrent, not deferred to track end.
    await waitFor(() => eng.els.changeFileList.children.length === 1, 'the throttled scan to complete and paint');
    // The parity dialog's empty state: the dashboard's
    // in-table empty row, and the status line left blank.
    assert.strictEqual(eng.els.changeFileStatus.textContent, '');
    assert.strictEqual(eng.els.changeFileList.children[0].children[0].textContent,
        'No tracks match. Try different words, or dismiss the request.');
    assert.ok(eng.yields() >= 2, 'the 5000-record scan ran in slices (yields: ' + eng.yields() + ')');
});

test('dialog search during playback finds and paints a deep match', async () => {
    const tracks = bigLibrary(5000);
    tracks[4999].title = 'Deep Cut Finale';
    tracks[4999]._hay = Search.haystack(tracks[4999]);
    const eng = makeDialogEngine(tracks, true);
    eng.els.changeFileSearch.value = 'deep cut';
    eng.render();
    await waitFor(() => eng.els.changeFileList.children.length === 1, 'the deep match to paint');
    assert.strictEqual(eng.els.changeFileList.children[0].children[1].textContent, 'Deep Cut Finale',
        'the painted row is the deep match');
    assert.strictEqual(eng.els.changeFileStatus.textContent, '', 'no result-count line, as in the dashboard picker');
});

test('a newer keystroke supersedes an in-flight throttled search', async () => {
    const tracks = bigLibrary(5000);
    tracks[10].title = 'Bravo Song';
    tracks[10]._hay = Search.haystack(tracks[10]);
    const eng = makeDialogEngine(tracks, true);
    eng.els.changeFileSearch.value = 'zzz no match';
    eng.render();
    eng.els.changeFileSearch.value = 'bravo';
    eng.render();
    await waitFor(() => eng.els.changeFileList.children.length === 1, 'the newer search to paint');
    assert.strictEqual(eng.els.changeFileList.children[0].children[1].textContent, 'Bravo Song',
        'the painted results are the newer query\u2019s, not the superseded scan\u2019s');
});

test('dialog search while idle paints synchronously, exactly as before', () => {
    const tracks = bigLibrary(300);
    tracks[42].title = 'Zebra Unique';
    tracks[42]._hay = Search.haystack(tracks[42]);
    const eng = makeDialogEngine(tracks, false);
    eng.els.changeFileSearch.value = 'zebra';
    eng.render();
    assert.strictEqual(eng.els.changeFileList.children.length, 1, 'idle search paints in the same call');
    assert.strictEqual(eng.els.changeFileStatus.textContent, '', 'no result-count line, as in the dashboard picker');
    assert.strictEqual(eng.yields(), 0, 'the idle path never touches the chunked scanner');
});

// --- 3. applyChangeFile, extracted ---------------------------------------------

function makeApplyEngine(opts) {
    const o = Object.assign({ onStage: false, prefetchForEdited: true, warmForEdited: false }, opts || {});
    const singer = { queueId: 'q-stage', singer: 'On Stage', trackId: 'old-stage' };
    const edited = { queueId: 'q-next', singer: 'Next Up', trackId: 'old-next', artist: 'Old', title: 'Old Song', kind: 'cdg' };
    const other = { queueId: 'q-other', singer: 'Later', trackId: 'old-other' };
    const calls = { history: [], maybePrefetch: 0, loadTrack: 0, pollNow: 0, status: [], logs: [], renderQueue: 0 };
    const sandbox = {
        console,
        state: {
            current: o.onStage ? { item: edited } : { item: singer },
            queue: { state: { nowPlaying: o.onStage ? edited.queueId : singer.queueId } },
            link: { pollNow: () => { calls.pollNow++; } }
        },
        $: () => ({ close: () => {} }),
        sendHistoryEvent: (type, item, track) => { calls.history.push({ type, queueId: item.queueId, trackId: track.id }); },
        renderQueue: () => { calls.renderQueue++; },
        maybePrefetchNext: () => { calls.maybePrefetch++; },
        loadTrack: () => { calls.loadTrack++; },
        loadLog: (ev, detail) => { calls.logs.push(ev + '|' + (detail || '')); },
        setStatus: (t) => { calls.status.push(t); }
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    const src = [
        'let changeFileItem = null;',
        'let nextPrefetch = null;',
        'let warmCache = null;',
        'let nextPrefetchGen = 0;',
        extractFn(APP_JS, 'invalidateNextPrefetch', false),
        extractFn(APP_JS, 'syncNow', false),
        extractFn(APP_JS, 'rewarmChangedFile', false),
        extractFn(APP_JS, 'applyChangeFile', false),
        'this.__apply = applyChangeFile;',
        'this.__set = (ci, np, wc) => { changeFileItem = ci; nextPrefetch = np; warmCache = wc; };',
        'this.__get = () => ({ nextPrefetch, warmCache });'
    ].join('\n');
    vm.runInContext(src, sandbox);
    const newTrack = { id: 'new-next', artist: 'New', title: 'New Song', kind: 'cdg' };
    sandbox.__set(edited,
        o.prefetchForEdited ? { queueId: edited.queueId, trackId: 'old-next', promise: null } : null,
        o.warmForEdited ? { queueId: edited.queueId, trackId: 'old-next' } : null);
    return { sandbox, calls, edited, other, newTrack };
}

test('apply during playback: attach + history are immediate, stale prefetch discarded and re-aimed, no reload', () => {
    const eng = makeApplyEngine({});
    eng.sandbox.__apply(eng.newTrack);
    assert.strictEqual(eng.edited.trackId, 'new-next', 'the attach itself landed at once');
    assert.strictEqual(eng.edited.artist, 'New');
    assert.deepStrictEqual(eng.calls.history, [{ type: 'track-changed', queueId: 'q-next', trackId: 'new-next' }],
        'the history track-changed event fired immediately');
    assert.strictEqual(eng.calls.loadTrack, 0, 'nothing was loaded or reloaded');
    assert.ok(eng.calls.logs.some(l => l.startsWith('next-track prefetch discarded')),
        'the stale prefetch (old track, same queueId) was discarded');
    assert.strictEqual(eng.sandbox.__get().nextPrefetch, null, 'the stale prefetch is gone');
    assert.strictEqual(eng.calls.maybePrefetch, 1, 'the prefetch was re-aimed at the new track');
    assert.strictEqual(eng.calls.pollNow, 1, 'syncNow pushed the queue state (and did not throw)');
    assert.strictEqual(eng.calls.status.length, 1, 'the confirmation status was reached (no mid-flow throw)');
});

test('apply to the item on stage is record-only: attach lands, no re-warm, no reload', () => {
    const eng = makeApplyEngine({ onStage: true });
    eng.sandbox.__apply(eng.newTrack);
    assert.strictEqual(eng.edited.trackId, 'new-next', 'the attach is recorded for the playing item too');
    assert.strictEqual(eng.calls.history.length, 1, 'the history event still fires');
    assert.strictEqual(eng.calls.maybePrefetch, 0, 'no warm work is aimed at the item being performed');
    assert.strictEqual(eng.calls.loadTrack, 0, 'the performance is NOT restarted on the new file');
});

test('apply with a completed warm cache for the old track drops the stale cache', () => {
    const eng = makeApplyEngine({ prefetchForEdited: false, warmForEdited: true });
    eng.sandbox.__apply(eng.newTrack);
    assert.strictEqual(eng.sandbox.__get().warmCache, null, 'the stale warm cache was dropped');
    assert.ok(eng.calls.logs.some(l => l.startsWith('next-track prefetch discarded')));
    assert.strictEqual(eng.calls.maybePrefetch, 1, 'the prefetch re-aim still runs');
});

test('syncNow is defined and applyChangeFile no longer carries the singer restart', () => {
    assert.ok(APP_JS.includes('function syncNow()'), 'syncNow is defined (it was called but undefined before)');
    const body = extractFn(APP_JS, 'applyChangeFile', false);
    assert.ok(!body.includes('loadTrack('), 'applyChangeFile never loads a track: no mid-performance restart');
    assert.ok(body.includes("sendHistoryEvent('track-changed', item, track)"), 'the attach history event is kept');
});

// --- 4. buildWarmCache pacing, extracted ---------------------------------------

function makeWarmEngine(busy) {
    const logs = [];
    let yields = 0;
    const fakeFile = { arrayBuffer: async () => new ArrayBuffer(16) };
    const sandbox = {
        console,
        JSZip: { loadAsync: async () => { throw new Error('not a zip path'); } },
        ResolveLib: { findZipPairForTrack: () => null, zipPairMatchesTrack: () => false },
        DB: { putTrack: async () => {} },
        fileForTrack: async () => fakeFile,
        siblingFile: async () => fakeFile,
        maybeAnalyseTrack: () => {},
        ensureAudio: () => {},
        audioCtx: { decodeAudioData: async () => ({ duration: 1, sampleRate: 44100, numberOfChannels: 2 }) },
        bumpCatalogVersion: () => {},
        markBackupDirty: () => {},
        karaokeBusy: () => busy,
        setTimeout: (fn) => { yields++; return setTimeout(fn, 0); },
        loadLog: (ev, detail) => { logs.push(ev + '|' + (detail || '')); }
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    const src = [
        'const SyncLib = window.KaraokeSync || null;',
        'const AudioEndLib = window.KaraokeAudioEnd || null;',
        'const AUDIO_END_MIN_TAIL_S = 1.0;',
        extractFn(APP_JS, 'clampSyncMs', false),
        extractFn(APP_JS, 'sanitiseTrack', false),
        extractFn(APP_JS, 'markTrackCorrupted', true),
        extractFn(APP_JS, 'noteAudioEnd', false),
        extractFn(APP_JS, 'buildWarmCache', true),
        'this.__warm = buildWarmCache;'
    ].join('\n');
    vm.runInContext(src, sandbox);
    return { warm: (t) => sandbox.__warm(t), logs, yields: () => yields };
}

const WARM_TRACK = { id: 't1', kind: 'cdg', source: 'pair', artist: 'A', title: 'T', missing: false };

test('warm build during playback yields between phases, logs throttled once, and completes without the song ending', async () => {
    const eng = makeWarmEngine(true);
    // karaokeBusy reports true for the entire build: the song
    // never ends, so completion proves throttled concurrency,
    // not deferral.
    const cache = await eng.warm(Object.assign({}, WARM_TRACK));
    assert.ok(cache && cache.audioBuffer, 'the warm cache was built during playback');
    assert.ok(eng.yields() >= 3, 'the build yielded at its phase boundaries (yields: ' + eng.yields() + ')');
    assert.strictEqual(eng.logs.filter(l => l.startsWith('warm build throttled')).length, 1,
        'the throttled run logged exactly once');
});

test('warm build while idle never yields and never logs throttled', async () => {
    const eng = makeWarmEngine(false);
    const cache = await eng.warm(Object.assign({}, WARM_TRACK));
    assert.ok(cache && cache.audioBuffer, 'the idle warm build works as before');
    assert.strictEqual(eng.yields(), 0, 'full speed: no pacing yields when nothing is playing');
    assert.strictEqual(eng.logs.filter(l => l.startsWith('warm build throttled')).length, 0);
});
