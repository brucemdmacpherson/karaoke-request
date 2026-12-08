// Load diagnostics + warm-up progress (v3.9.54, Bruce live on
// v3.9.52): the first track still loaded slowly and the warm-up
// bar "went from 0 to no bar, it didn't progress".
//
// The bar's root cause is in init's ordering: warmUpPlayer was
// the only code that moved the bar and init called it LAST,
// after the library load and every restore, so the bar sat at
// 0% for the whole slow stretch and then flashed through the
// fast stages. Boot stages now report progress themselves.
//
// Two first-load defects were visible in the code: the prefetch
// picked the first queue item with a trackId (paused or not,
// wherever nowPlaying pointed) while Play loads the nowPlaying
// or first unpaused item, so it could warm the wrong track; and
// a Play arriving mid-prefetch found warmCache empty and paid
// the full cold load alongside the prefetch.
//
// The diagnostics log itself (lib/loadlog.js) is exercised
// directly in Node with an in-memory localStorage.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const PLAYER = path.join(__dirname, '..', 'public', 'player');
const APP_JS = fs.readFileSync(path.join(PLAYER, 'app.js'), 'utf8');
const INDEX_HTML = fs.readFileSync(path.join(PLAYER, 'index.html'), 'utf8');

function freshLog() {
    const store = new Map();
    global.localStorage = {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => { store.set(k, String(v)); },
        removeItem: (k) => { store.delete(k); }
    };
    delete require.cache[require.resolve(path.join(PLAYER, 'lib', 'loadlog.js'))];
    return require(path.join(PLAYER, 'lib', 'loadlog.js'));
}

test('the load log records timestamped entries and formats them for copying', () => {
    const Log = freshLog();
    Log.log('load requested', 'Will - Artist - Title [cdg/zip]');
    Log.log('decode end', 'duration 200.00s');
    const list = Log.entries();
    assert.strictEqual(list.length, 2);
    assert.ok(!isNaN(Date.parse(list[0].t)), 'entries carry a wall-clock timestamp');
    assert.ok(typeof list[0].ms === 'number' && list[1].ms >= list[0].ms, 'entries carry elapsed ms');
    const text = Log.format();
    assert.ok(text.includes('load requested') && text.includes('Will - Artist - Title'), 'format carries event and detail: ' + text);
    assert.ok(/\+\d+ms/.test(text), 'format carries the elapsed time: ' + text);
    Log.clear();
    assert.strictEqual(Log.entries().length, 0, 'clear empties the log');
});

test('the load log is a ring buffer capped at MAX entries', () => {
    const Log = freshLog();
    for (let i = 0; i < Log.MAX + 25; i++) Log.log('event ' + i, '');
    const list = Log.entries();
    assert.strictEqual(list.length, Log.MAX, 'the buffer is capped');
    assert.strictEqual(list[list.length - 1].event, 'event ' + (Log.MAX + 24), 'the newest entry survives');
    assert.strictEqual(list[0].event, 'event 25', 'the oldest entries fall off');
});

test('the diagnostics page exists, auto-refreshes, and has copy and clear buttons', () => {
    const page = fs.readFileSync(path.join(PLAYER, 'load-diagnostics.html'), 'utf8');
    assert.ok(page.includes('id="copyBtn"'), 'copy button present');
    assert.ok(page.includes('id="clearBtn"'), 'clear button present');
    assert.ok(page.includes('setInterval(render, 1000)'), 'the page auto-refreshes');
    assert.ok(page.includes('lib/loadlog.js'), 'the page reads the shared load log');
});

test('the diagnostics page is linked next to the other testers in the player header', () => {
    const cdg = INDEX_HTML.indexOf('cdg-tester.html');
    const spotify = INDEX_HTML.indexOf('spotify-tester.html');
    const diag = INDEX_HTML.indexOf('load-diagnostics.html');
    assert.ok(cdg !== -1 && spotify !== -1 && diag !== -1, 'all three tester links are in the header');
    assert.ok(diag > spotify && spotify > cdg, 'the diagnostics link sits next to the other testers');
    assert.ok(INDEX_HTML.includes('lib/loadlog.js'), 'the player page loads the load log library');
});

test('loadTrack logs every required stage', () => {
    for (const ev of ['load requested', 'drive file read start', 'drive file read end',
        'unzip start', 'unzip end', 'decode start', 'decode end', 'load failed']) {
        assert.ok(APP_JS.includes("loadLog('" + ev + "'"), 'loadTrack must log "' + ev + '"');
    }
    assert.ok(APP_JS.includes("loadLog('cdg parse'"), 'the CDG parse is logged');
    assert.ok(APP_JS.includes("loadLog('first frame rendered'"), 'the first frame is logged');
    assert.ok(APP_JS.includes("loadLog(autoplay ? 'playback start'"), 'playback start is logged');
    assert.ok(APP_JS.includes("loadLog('warm-up stage start'") && APP_JS.includes("loadLog('warm-up stage end'"),
        'warm-up stages are logged');
    assert.ok(APP_JS.includes("loadLog('warm-up prefetch start'") && APP_JS.includes("loadLog('warm-up prefetch end'"),
        'the prefetch is logged');
});

test('the prefetch warms the track Play will actually load', () => {
    const m = APP_JS.match(/async function prefetchFirstTrack\(\) \{[\s\S]*?\n\}/);
    assert.ok(m, 'expected to find prefetchFirstTrack in app.js');
    assert.ok(m[0].includes('i.queueId === q.nowPlaying && !i.paused'),
        'the prefetch must prefer the nowPlaying item, like loadNowPlaying');
    assert.ok(m[0].includes('q.queue.find(i => !i.paused && i.trackId)'),
        'the prefetch must fall back to the first unpaused item, like loadNowPlaying');
});

test('Play waits for an in-flight prefetch of the same track', () => {
    assert.ok(APP_JS.includes('warmPrefetchPromise && warmPrefetchTrackId === track.id'),
        'loadTrack must check for an in-flight prefetch of this track');
    assert.ok(APP_JS.includes('await warmPrefetchPromise'),
        'loadTrack must await the in-flight prefetch');
});

// Next-track prefetch (v3.9.56, Bruce's Dec 5 2026 load log):
// the drive read is the whole delay (6.2 s / 12.6 s on the
// first loads after boot, under a second once the drive is
// awake; unzip, inflate and decode each under a second). The
// warm-up reader (buildWarmCache) now also runs for the track
// after the one playing, so its read happens during the song.
test('the warm-up prefetch and the next-track prefetch share one reader', () => {
    assert.ok(APP_JS.includes('async function buildWarmCache(track)'),
        'the read+inflate+decode pipeline lives in buildWarmCache');
    const warm = APP_JS.match(/async function prefetchFirstTrack\(\) \{[\s\S]*?\n\}/);
    assert.ok(warm && warm[0].includes('await buildWarmCache(track)'),
        'the warm-up prefetch uses the shared reader');
    assert.ok(APP_JS.includes('function startNextPrefetch(item, track)'),
        'the next-track prefetch exists');
});

test('the next-track prefetch is aimed from load and from queue changes, and logged', () => {
    assert.ok(APP_JS.includes('function maybePrefetchNext()'), 'the aiming function exists');
    const finish = APP_JS.match(/function finishLoad\(current, autoplay\) \{[\s\S]*?\n\}/);
    assert.ok(finish && finish[0].includes('maybePrefetchNext();'),
        'a finished load aims the prefetch at the next track');
    const refresh = APP_JS.match(/function refreshQueue\(\) \{[\s\S]*?\n\}/);
    assert.ok(refresh && refresh[0].includes('maybePrefetchNext();'),
        'a queue change re-aims or discards the prefetch');
    for (const ev of ['next-track prefetch start', 'next-track prefetch end', 'next-track prefetch discarded', 'prefetch hit']) {
        assert.ok(APP_JS.includes("loadLog('" + ev + "'"), 'the load log must record "' + ev + '"');
    }
});

test('Play consumes the next-track prefetch and a different cued track abandons it', () => {
    assert.ok(APP_JS.includes('nextPrefetch && nextPrefetch.trackId === track.id'),
        'loadTrack must check for a next-track prefetch of this track');
    // v3.9.82: the wait is bounded (raceReadTimeout), so a
    // pre-read whose drive read never settles cannot hold
    // the load forever; the pin follows the new shape.
    assert.ok(APP_JS.includes('raceReadTimeout(nextPrefetch.promise,'),
        'loadTrack must wait (bounded) for an in-flight next-track prefetch');
    assert.ok(APP_JS.includes('warmCache.queueId === item.queueId'),
        'the prefetch hit is keyed to the queue entry, not just the track');
    assert.ok(APP_JS.includes('nextPrefetch.queueId !== item.queueId'),
        'a load of a different queue entry abandons the prefetch');
    assert.ok(APP_JS.includes('function invalidateNextPrefetch(reason)'),
        'invalidation is one shared path');
});

test('resolved file handles are cached per track for the session', () => {
    // v3.9.82: fileForTrack resolves and opens under one
    // bounded read and caches the handle it resolved; the
    // pin follows the new local's name.
    assert.ok(APP_JS.includes('trackHandleCache.set(track.id, resolved.handle)'),
        'fileForTrack caches the resolved handle by track id');
    assert.ok(APP_JS.includes('siblingHandleCache.set(key, entry.handle)'),
        'siblingFile caches the resolved handle by track and file name');
    assert.ok(APP_JS.includes('clearHandleCaches();'),
        'the caches are cleared when the drive root changes');
});

test('boot stages report warm-up progress before warmUpPlayer runs', () => {
    const init = APP_JS.match(/async function init\(\) \{[\s\S]*?\n\}/);
    assert.ok(init, 'expected to find init in app.js');
    const body = init[0];
    const libraryAt = body.indexOf('loadLibraryFromDb()');
    const progressBeforeLibrary = body.indexOf("setWarmupProgress(25, 'Loading the library...')");
    assert.ok(progressBeforeLibrary !== -1 && progressBeforeLibrary < libraryAt,
        'progress must be reported before the library load, not only after it');
    assert.ok(body.includes("setWarmupProgress(45,"), 'progress after the library load');
    assert.ok(body.includes("setWarmupProgress(58,"), 'progress after the drive attach');
    const warm = APP_JS.match(/async function warmUpPlayer\(\) \{[\s\S]*?\n\}/);
    assert.ok(warm, 'expected to find warmUpPlayer in app.js');
    assert.ok(warm[0].includes('setTimeout(r, 0)'), 'warm-up yields so the bar paints between stages');
});
