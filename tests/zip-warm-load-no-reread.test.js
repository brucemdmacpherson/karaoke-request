// Zip load slowness (Bruce, Dec 7 2026, v3.9.69 live test):
// zip-pressing track loads took ~73-96 s each on the show
// Mac, with the files on a slow TOSHIBA EXT external drive.
//
// Read-count trace of one zip load on the unmodified code:
//   cold load:  buildWarmCache is not involved; loadTrack
//     calls fileForTrack (handle resolution, no content
//     read) and openZipArchive(file), whose
//     JSZip.loadAsync reads the ENTIRE file once
//     (the vendored JSZip turns a Blob into bytes via
//     arrayBuffer()/readAsArrayBuffer). Entries then inflate
//     from memory and decodeAudioData works from memory:
//     exactly ONE end-to-end drive read. Minimal.
//   prefetched load: buildWarmCache paid that one read,
//     inflated the mp3+cdg pair and decoded the audio into
//     warmCache. loadTrack then called fileForTrack +
//     openZipArchive(file) AGAIN, before ever consulting
//     warmCache: a SECOND end-to-end read of the whole
//     archive, used only to enumerate entries and resolve
//     the pair, information the cache already carries in
//     its audioEntry/cdgEntry fields. The old inflate-skip
//     and decode-skip checks sat AFTER that re-open, so a
//     "prefetch hit" still paid a full cold archive read.
//   Deflate64 fallback: probed only when JSZip rejects
//     with the unsupported-compression error; not a factor
//     for ordinary store/deflate pressings.
//
// The fix: loadTrack's zip branch consults
// warmZipCacheFor(track) BEFORE any file access. On a hit
// it takes the cached inflated bytes (and, downstream, the
// cached decoded buffer) and never resolves or opens the
// file. The predicate only trusts a cache whose entry
// names do not contradict the record's stored entries, so
// a record corrected or swapped since the prefetch still
// takes the full cold open, which re-derives the pair.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const APP_JS = fs.readFileSync(path.join(ROOT, 'public', 'player', 'app.js'), 'utf8');

function extractFn(name) {
    const m = APP_JS.match(new RegExp('function ' + name + '\\([\\s\\S]*?\\n\\}'));
    assert.ok(m, 'expected to find ' + name + ' in app.js');
    return m[0];
}

function makePredicate(warmCache) {
    const sandbox = { warmCache };
    vm.createContext(sandbox);
    vm.runInContext(extractFn('warmZipCacheFor'), sandbox);
    return sandbox.warmZipCacheFor;
}

const TRACK = { id: 't1', audioEntry: 'Song.mp3', graphicsEntry: 'Song.cdg' };
const CACHE = {
    trackId: 't1',
    audioBuf: new ArrayBuffer(8), cdgBuf: new ArrayBuffer(8),
    audioEntry: 'Song.mp3', cdgEntry: 'Song.cdg',
    audioBuffer: { duration: 200 }
};

test('warm zip predicate: a complete cache for this track is consumed', () => {
    const pred = makePredicate(CACHE);
    assert.strictEqual(pred(TRACK), CACHE, 'the cache itself is returned for the load to consume');
});

test('warm zip predicate: no cache, another track, or incomplete bytes miss', () => {
    assert.strictEqual(makePredicate(null)(TRACK), null, 'no warm cache: cold path');
    assert.strictEqual(makePredicate({ ...CACHE, trackId: 'other' })(TRACK), null, 'a cache for a different track is not consumed');
    assert.strictEqual(makePredicate({ ...CACHE, audioBuf: null })(TRACK), null, 'missing inflated audio bytes: cold path');
    assert.strictEqual(makePredicate({ ...CACHE, cdgBuf: null })(TRACK), null, 'missing inflated cdg bytes: cold path');
    assert.strictEqual(makePredicate({ ...CACHE, audioEntry: '' })(TRACK), null, 'a cache that never resolved its entries is not trusted');
    assert.strictEqual(makePredicate({ ...CACHE, cdgEntry: '' })(TRACK), null, 'a cache that never resolved its entries is not trusted');
});

test('warm zip predicate: stored entries that contradict the cache miss', () => {
    const pred = makePredicate(CACHE);
    assert.strictEqual(pred({ ...TRACK, audioEntry: 'Other.mp3' }), null,
        'the record now names a different audio entry: the load must re-open and re-derive');
    assert.strictEqual(pred({ ...TRACK, graphicsEntry: 'Other.cdg' }), null,
        'the record now names a different graphics entry: the load must re-open and re-derive');
    assert.strictEqual(pred({ id: 't1' }), CACHE,
        'a record with no stored entries takes the cache pair (the prefetch derived it from the same archive)');
    assert.strictEqual(pred(null), null, 'no track: no cache');
});

test('loadTrack consults the warm zip cache before resolving or opening the file', () => {
    const start = APP_JS.indexOf('async function loadTrackLoad(');
    assert.ok(start !== -1, 'expected to find loadTrackLoad in app.js');
    const body = APP_JS.slice(start, APP_JS.indexOf('async function loadManualFiles', start));
    const zipBranch = body.slice(body.indexOf("if (track.source === 'zip')"));
    const warmAt = zipBranch.indexOf('warmZipCacheFor(track)');
    const fileAt = zipBranch.indexOf('await fileForTrack(track)');
    const openAt = zipBranch.indexOf('await openZipArchive(file)');
    assert.ok(warmAt !== -1, 'the zip branch must ask warmZipCacheFor first');
    assert.ok(fileAt !== -1 && openAt !== -1, 'the cold path still resolves and opens the archive');
    assert.ok(warmAt < fileAt && warmAt < openAt,
        'the warm check must run before any drive access, or the second full read still happens');
    assert.ok(zipBranch.includes("loadLog('unzip skipped'"), 'a warm zip hit is logged as unzip skipped');
    assert.ok(zipBranch.includes('audioBuf = warmZip.audioBuf') && zipBranch.includes('cdgBuf = warmZip.cdgBuf'),
        'a warm zip hit takes the inflated bytes from the cache');
});

test('the cold zip path is intact: open, pair resolution, inflate, corruption skip', () => {
    const start = APP_JS.indexOf('async function loadTrackLoad(');
    const body = APP_JS.slice(start, APP_JS.indexOf('async function loadManualFiles', start));
    const zipBranch = body.slice(body.indexOf("if (track.source === 'zip')"));
    assert.ok(zipBranch.includes('zip = await openZipArchive(file)'), 'a cache miss still opens the archive');
    assert.ok(zipBranch.includes('ResolveLib.findZipPairForTrack'), 'a cache miss still re-derives the pair from the archive');
    assert.ok(zipBranch.includes("audioEntry.async('arraybuffer')"), 'a cache miss still inflates the entries itself');
    assert.ok(zipBranch.includes('skipBadZipTrack'), 'an unreadable zip on the cold path still skips and marks as before');
    assert.ok(zipBranch.includes("loadLog('inflate skipped', 'warm cache holds the inflated bytes')"),
        'the diagnostics still distinguish a skipped inflate');
});
