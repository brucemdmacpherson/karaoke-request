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
//   2. The dialog search. (Updated Dec 5, 2026 for the
//      one-server-library change: the primary search is now
//      the server's library-search round-trip, so during
//      playback there is no local scan at all; the sliced
//      local scan remains as the fallback when the server
//      cannot be reached, and for an unlinked player. The
//      tests pin both: with a link, "Searching..." then the
//      server's rows, zero scan yields; without one, while
//      karaokeBusy the sliced scan paints only when it
//      completes (the track never "ends" in the test, so
//      completion proves there is no defer-until-track-end),
//      and while idle the local search paints synchronously,
//      as before. A failed server search falls back to the
//      local library for that search only and logs it.)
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
const PickerUi = require(path.join(PLAYER, 'lib', 'pickerui.js'));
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

// Phase 4 (Dec 14, 2026): the dialog renders the shared
// picker component's markup (lib/pickerui.js) into the list
// instead of building DOM nodes, so the fake list derives
// its row/cell stand-ins from the rendered HTML.
function fakeListElement() {
    const el = { innerHTML: '', querySelectorAll: () => [] };
    Object.defineProperty(el, 'children', {
        get() {
            const rows = [];
            const rowRe = /<tr[^>]*>([\s\S]*?)<\/tr>/g;
            let m;
            while ((m = rowRe.exec(el.innerHTML)) !== null) {
                const cells = [];
                const cellRe = /<td[^>]*>([\s\S]*?)<\/td>/g;
                let c;
                while ((c = cellRe.exec(m[1])) !== null) {
                    cells.push({ textContent: c[1].replace(/<[^>]+>/g, '').trim() });
                }
                rows.push({ children: cells });
            }
            return rows;
        }
    });
    return el;
}

function makeDialogEngine(library, busy, opts) {
    const o = opts || {};
    const els = {
        changeFileSearch: Object.assign(fakeElement('input'), { value: '' }),
        changeFileList: fakeListElement(),
        changeFileStatus: fakeElement('p')
    };
    let yields = 0;
    const logs = [];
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
        // Dec 5, 2026 (one server library file): the dialog's
        // primary search is the server's library-search via
        // state.link; an engine without a link exercises the
        // local paths (the fallback, and the only path an
        // unlinked player has).
        state: { library, link: o.link || null, venueId: 'venue-1' },
        Picker: countingPicker,
        PickerUi,
        changeFileItem: null,
        KeyName,
        karaokeBusy: () => busy,
        loadLog: (ev, detail) => { logs.push(ev + '|' + (detail || '')); },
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
        'let changeFileFallbackReason = \'\';',
        extractFn(APP_JS, 'pickerRowToTrack', false),
        extractFn(APP_JS, 'changeFileVisibleTracks', false),
        extractFn(APP_JS, 'changeFileLocalSearch', false),
        extractFn(APP_JS, 'changeFileLocalFallback', false),
        extractFn(APP_JS, 'startChangeFileServerSearch', false),
        extractFn(APP_JS, 'startChangeFileThrottledSearch', false),
        extractFn(APP_JS, 'renderChangeFileList', false),
        'this.__render = renderChangeFileList;',
        'this.__setItem = (it) => { changeFileItem = it; };'
    ].join('\n');
    vm.runInContext(src, sandbox);
    return { els, render: () => sandbox.__render(), yields: () => yields, logs, setItem: (it) => sandbox.__setItem(it) };
}

// The four dialog tests below run the engine WITHOUT a
// server link: they pin the local search paths, which since
// the one-server-library change are the fallback (used for one
// search when the server cannot be reached) and the only path
// an unlinked player has. The server-first tests follow them.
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

// --- 2b. the dialog search, server-first (one server library file) ------------
// Dec 5, 2026: the dialog's primary search is the server's
// library-search endpoint, the same request the dashboard
// picker makes. These tests give the engine a fake link and
// pin: the server rows are what paint (even mid-playback,
// with no local scan at all), the empty field asks for the
// exact versions, and a failed server search falls back to
// the local library for that search only, with the fallback
// logged to Load Diagnostics.

function serverRow(over) {
    return Object.assign({
        trackId: 'srv-1', artist: 'Server Artist', title: 'Server Side Song',
        album: 'Server Album', key: '5', timeMs: 201000, kind: 'cdg',
        fileName: 'server.zip', corrupted: false, corruptedReason: ''
    }, over || {});
}

test('dialog search during playback asks the server and paints its rows, no local scan', async () => {
    const tracks = bigLibrary(300);
    tracks[7].title = 'Server Side Local Decoy';
    tracks[7]._hay = Search.haystack(tracks[7]);
    const urls = [];
    const link = {
        adminFetch: async (url) => {
            urls.push(url);
            await sleep(5);
            return { status: 200, data: { success: true, total: 1, backup: true, items: [serverRow()] } };
        }
    };
    const eng = makeDialogEngine(tracks, true, { link });
    eng.els.changeFileSearch.value = 'server side';
    eng.render();
    assert.strictEqual(eng.els.changeFileStatus.textContent, 'Searching...',
        'the round-trip announces itself while it is out');
    assert.strictEqual(eng.els.changeFileList.children.length, 0, 'nothing painted before the answer lands');
    await waitFor(() => eng.els.changeFileList.children.length === 1, 'the server rows to paint');
    const row = eng.els.changeFileList.children[0];
    assert.strictEqual(row.children[0].textContent, 'Server Artist', 'the painted row is the server\'s, not the local decoy\'s');
    assert.strictEqual(row.children[1].textContent, 'Server Side Song');
    assert.strictEqual(row.children[2].textContent, 'Server Album');
    assert.strictEqual(eng.yields(), 0, 'no local scan ran at all: the throttling requirement is met by there being no scan');
    assert.strictEqual(urls.length, 1);
    assert.ok(urls[0].startsWith('/api/admin/venues/venue-1/library-search?'), 'the request is the dashboard\'s endpoint: ' + urls[0]);
    assert.ok(urls[0].includes('q=server%20side'), 'the query rides in q: ' + urls[0]);
    assert.strictEqual(eng.logs.length, 0, 'a served search logs no fallback');
});

test('dialog empty field asks the server for the exact versions of the queued song', async () => {
    const urls = [];
    const link = {
        adminFetch: async (url) => {
            urls.push(url);
            return { status: 200, data: { success: true, total: 1, backup: true, items: [serverRow({ title: 'My Song (Karaoke Version)' })] } };
        }
    };
    const eng = makeDialogEngine(bigLibrary(50), false, { link });
    eng.setItem({ queueId: 'q1', artist: 'Some Artist', title: 'My Song', trackId: 'cur-9' });
    eng.els.changeFileSearch.value = '';
    eng.render();
    await waitFor(() => eng.els.changeFileList.children.length === 1, 'the versions rows to paint');
    assert.strictEqual(urls.length, 1);
    assert.ok(urls[0].includes('mode=versions'), 'versions mode: ' + urls[0]);
    assert.ok(urls[0].includes('artist=Some%20Artist'), 'the queued artist rides along: ' + urls[0]);
    assert.ok(urls[0].includes('title=My%20Song'), 'the queued title rides along: ' + urls[0]);
    assert.ok(urls[0].includes('trackId=cur-9'), 'the current track is named so the server pins it first: ' + urls[0]);
    assert.strictEqual(eng.els.changeFileList.children[0].children[1].textContent, 'My Song (Karaoke Version)');
});

test('a failed server search falls back to the local library for that search and logs it', async () => {
    const tracks = bigLibrary(300);
    tracks[42].title = 'Zebra Unique';
    tracks[42]._hay = Search.haystack(tracks[42]);
    const link = { adminFetch: async () => ({ status: 0, data: null, error: 'network' }) };
    const eng = makeDialogEngine(tracks, false, { link });
    eng.els.changeFileSearch.value = 'zebra';
    eng.render();
    await waitFor(() => eng.els.changeFileList.children.length === 1, 'the local fallback rows to paint');
    assert.strictEqual(eng.els.changeFileList.children[0].children[1].textContent, 'Zebra Unique',
        'the fallback paints the local copy\'s match');
    assert.ok(eng.logs.some(l => l.startsWith('picker search fell back to local library')),
        'the fallback is logged to Load Diagnostics: ' + JSON.stringify(eng.logs));
});

test('a failed server search during playback falls back to the throttled local scan', async () => {
    const tracks = bigLibrary(5000);
    tracks[4999].title = 'Deep Cut Finale';
    tracks[4999]._hay = Search.haystack(tracks[4999]);
    const link = { adminFetch: async () => ({ status: 0, data: null, error: 'network' }) };
    const eng = makeDialogEngine(tracks, true, { link });
    eng.els.changeFileSearch.value = 'deep cut';
    eng.render();
    await waitFor(() => eng.els.changeFileList.children.length === 1, 'the fallback scan to paint');
    assert.strictEqual(eng.els.changeFileList.children[0].children[1].textContent, 'Deep Cut Finale');
    assert.ok(eng.yields() >= 2, 'the fallback scan still yields in slices during playback (yields: ' + eng.yields() + ')');
    assert.ok(eng.logs.some(l => l.startsWith('picker search fell back to local library')),
        'the fallback is logged: ' + JSON.stringify(eng.logs));
});

test('a server with no library file yet falls back to the local library and logs it', async () => {
    const tracks = bigLibrary(300);
    tracks[42].title = 'Zebra Unique';
    tracks[42]._hay = Search.haystack(tracks[42]);
    const link = { adminFetch: async () => ({ status: 200, data: { success: true, total: 0, items: [], backup: false } }) };
    const eng = makeDialogEngine(tracks, false, { link });
    eng.els.changeFileSearch.value = 'zebra';
    eng.render();
    await waitFor(() => eng.els.changeFileList.children.length === 1, 'the local fallback rows to paint');
    assert.strictEqual(eng.els.changeFileList.children[0].children[1].textContent, 'Zebra Unique');
    assert.ok(eng.logs.some(l => l.includes('no library file')),
        'the log names the reason: ' + JSON.stringify(eng.logs));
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
        Files: require(path.join(ROOT, 'public', 'player', 'lib', 'files.js')),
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
        // Only the pacing yields count: they are the 0 ms
        // timers paceWarmPhase arms. v3.9.82: the warm build
        // also arms raceReadTimeout's long drive-read bound
        // around its byte reads; those timers pass their real
        // delay through, are cleared on settle (clearTimeout
        // below), and are not pacing yields.
        setTimeout: (fn, ms) => { if (!ms) yields++; return setTimeout(fn, ms); },
        clearTimeout,
        loadLog: (ev, detail) => { logs.push(ev + '|' + (detail || '')); }
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    const src = [
        'const SyncLib = window.KaraokeSync || null;',
        'const AudioEndLib = window.KaraokeAudioEnd || null;',
        'const AUDIO_END_MIN_TAIL_S = 1.0;',
        extractFn(APP_JS, 'clampSyncMs', false),
        // sanitiseTrack heals a degraded record's routing
        // through healTrackSource (round two); extract it and
        // its file-name helper too, with the real Files lib in
        // the sandbox above.
        extractFn(APP_JS, 'trackFileName', false),
        extractFn(APP_JS, 'healTrackSource', false),
        extractFn(APP_JS, 'sanitiseTrack', false),
        // markTrackCorrupted classifies through zipErrorKind,
        // and buildWarmCache opens zips through
        // openZipArchive; extract the helpers too (the warm
        // track below is a loose pair, so neither runs here).
        extractFn(APP_JS, 'zipErrorKind', false),
        // v3.9.82: openZipArchive and buildWarmCache bound
        // their drive reads through raceReadTimeout; extract
        // the helper too.
        extractFn(APP_JS, 'raceReadTimeout', false),
        extractFn(APP_JS, 'loadZipJsFallback', false),
        extractFn(APP_JS, 'openZipArchive', true),
        extractFn(APP_JS, 'markTrackCorrupted', true),
        extractFn(APP_JS, 'noteAudioEnd', false),
        // The stall-log enrichment: buildWarmCache now also
        // ends with noteAudioStart (the music-start marker
        // rides the prefetch like the audio end). Extract it
        // too; AudioEndLib is absent here, so it is the same
        // no-op noteAudioEnd is in this engine.
        extractFn(APP_JS, 'noteAudioStart', false),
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
