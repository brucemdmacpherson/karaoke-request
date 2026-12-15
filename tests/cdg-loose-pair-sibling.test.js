// Tests for the loose mp3+g pair load failure (Bruce, Dec 7 2026):
// a loose pair (an .mp3 with a sibling .cdg next to it on the
// drive) failed to load and failed recheck with "The .cdg file
// next to the mp3 is missing." even though the .cdg was right
// there (Bop To The Top, O-Town - All Or Nothing, Weezer - Say
// It Ain't So, Walking In Memphis, Waving Through A Window).
//
// Confirmed root cause, in two halves:
//   1. The scan side never trusted a stored name: at import,
//      resolveTrackFiles derives the sibling's name from the
//      mp3 it actually resolved, in the folder it actually
//      resolved in, and finds the pair. The load side instead
//      trusted the record's stored graphicsPath string, via
//      siblingFile's exact-name lookup.
//   2. The server library file's cleaner
//      (cleanLibraryBackupRecord) dropped the playback fields
//      (source, audioPath, graphicsPath, audioEntry,
//      graphicsEntry, dir, path, zipUnverified) while carefully
//      preserving _rel and kind. Every record the player writes
//      through (an Add commit, an Edit, a corrupted mark, a
//      duration) comes back through the upsert queue and is
//      adopted in place of the local record, graphicsPath gone.
//      From then on siblingFile looked up the literal string
//      "undefined" in the folder listing and reported a present
//      .cdg as missing. The same swap between a warm-cache build
//      and a load is the session-3 split (prefetch hit, load
//      fail): loadTrack re-checks the sibling before it ever
//      looks at the warm bytes.
//
// The fix, also in two halves:
//   - siblingFile (shared by load, prefetch and recheck) treats
//     the stored name as a first-try hint: on a miss it derives
//     the sibling from the track's own mp3 (same folder, same
//     stem, the wanted extension, case-insensitive), the same
//     derivation the import scan applies. Null only when no
//     stem-matching file truly exists in that folder. This also
//     heals the records already degraded in the live server
//     file, with no re-import.
//   - cleanLibraryBackupRecord preserves the playback fields,
//     so a record stops degrading on the round trip.
//
// Part 1 exercises the extracted siblingFile against a stub
// resolver. Part 2 runs the real resolver (lib/resolve.js)
// over a mock drive: import finds the pair, the record is
// degraded the way the old cleaner degraded it, and the load
// lookup must still find the .cdg. Part 3 pins the cleaner
// against a live server.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { startServer } = require('./helpers/server');

const ROOT = path.join(__dirname, '..');
const APP_JS = fs.readFileSync(path.join(ROOT, 'public', 'player', 'app.js'), 'utf8');
const ResolveLib = require(path.join(ROOT, 'public', 'player', 'lib', 'resolve.js'));

// --- shared fixtures ----------------------------------------------------------

const WEEZER_MP3 = "SC8562-2 - Weezer - Say It Ain't So.mp3";
const WEEZER_CDG = "SC8562-2 - Weezer - Say It Ain't So.cdg";
const WEEZER_CDG_STALE = "SC8562-02 - Weezer - Say It Ain't So.cdg";
const OTHER_MP3 = 'DK999-01 - Someone - Other Song.mp3';
const OTHER_CDG = 'DK999-01 - Someone - Other Song.cdg';

// --- Part 1: the extracted siblingFile over a stub resolver -------------------

function extractFn(src, name, isAsync) {
    const re = new RegExp((isAsync ? 'async function ' : 'function ') + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\}');
    const m = src.match(re);
    assert.ok(m, 'expected to find ' + name + ' in app.js');
    return m[0];
}

function fileEntry(name) {
    return { name, kind: 'file', handle: { getFile: async () => ({ name }) } };
}

// A resolver with resolve.js's listDir shape: a Map of
// lower-cased entry name -> {name, kind, handle}, or null.
function stubResolver(folders) {
    return {
        listDir: async (segments) => {
            const key = segments.join('/');
            if (!(key in folders)) return null;
            const listing = new Map();
            for (const e of folders[key]) listing.set(e.name.toLowerCase(), e);
            return listing;
        }
    };
}

function makeSiblingFn(resolver) {
    const sandbox = { console, setTimeout, clearTimeout, resolver, siblingHandleCache: new Map() };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    // v3.9.82: siblingFile bounds its drive reads through
    // raceReadTimeout; extract the helper alongside it.
    vm.runInContext(extractFn(APP_JS, 'raceReadTimeout', false) + '\n' +
        extractFn(APP_JS, 'siblingFile', true) + '\nthis.__siblingFile = siblingFile;', sandbox);
    return sandbox.__siblingFile;
}

const PAIRS_FOLDER = [fileEntry(WEEZER_MP3), fileEntry(WEEZER_CDG), fileEntry(OTHER_MP3), fileEntry(OTHER_CDG)];
const weezerTrack = (over) => Object.assign({ id: 't-weezer', kind: 'cdg', source: 'file', _rel: ['Pairs', WEEZER_MP3], graphicsPath: WEEZER_CDG }, over);

test('sibling: the stored graphicsPath name resolves, as before', async () => {
    const siblingFile = makeSiblingFn(stubResolver({ Pairs: PAIRS_FOLDER }));
    const f = await siblingFile(weezerTrack(), WEEZER_CDG);
    assert.ok(f, 'the exact stored name must keep working');
    assert.equal(f.name, WEEZER_CDG);
});

test('sibling: a record that lost graphicsPath on the server round trip still finds its .cdg', async () => {
    const siblingFile = makeSiblingFn(stubResolver({ Pairs: PAIRS_FOLDER }));
    // The degraded shape cleanLibraryBackupRecord used to hand
    // back: kind and _rel survive, the playback fields are gone.
    const degraded = weezerTrack({ source: undefined, graphicsPath: undefined, audioPath: undefined, path: undefined, dir: undefined });
    const f = await siblingFile(degraded, degraded.graphicsPath);
    assert.ok(f, 'the .cdg exists in the folder; only the stored name was lost');
    assert.equal(f.name, WEEZER_CDG);
});

test('sibling: prefetch-hit / load-fail split - the record swapped mid-session still loads', async () => {
    const siblingFile = makeSiblingFn(stubResolver({ Pairs: PAIRS_FOLDER }));
    // The warm build runs against the healthy local record...
    const warm = await siblingFile(weezerTrack(), WEEZER_CDG);
    assert.ok(warm, 'prefetch finds the pair');
    // ...then the inbox poll adopts the server-cleaned record
    // over it (same id), and the load re-checks the sibling
    // against THAT record before touching the warm bytes.
    const degraded = weezerTrack({ source: undefined, graphicsPath: undefined });
    const loaded = await siblingFile(degraded, degraded.graphicsPath);
    assert.ok(loaded, 'the load must find the same .cdg the prefetch found');
    assert.equal(loaded.name, WEEZER_CDG);
});

test('sibling: a stale stored name falls back to the mp3 stem in the same folder', async () => {
    const siblingFile = makeSiblingFn(stubResolver({ Pairs: PAIRS_FOLDER }));
    const f = await siblingFile(weezerTrack({ graphicsPath: WEEZER_CDG_STALE }), WEEZER_CDG_STALE);
    assert.ok(f, 'the hint missed, but a cdg with the mp3 stem is in the folder');
    assert.equal(f.name, WEEZER_CDG);
});

test('sibling: case differences between the stored name and the drive still resolve', async () => {
    const folder = [fileEntry(OTHER_MP3), fileEntry('DK999-01 - Someone - Other Song.CDG')];
    const siblingFile = makeSiblingFn(stubResolver({ Pairs: folder }));
    const track = { id: 't-other', kind: 'cdg', source: 'file', _rel: ['Pairs', OTHER_MP3], graphicsPath: OTHER_CDG };
    const f = await siblingFile(track, OTHER_CDG.toLowerCase());
    assert.ok(f);
    assert.equal(f.name, 'DK999-01 - Someone - Other Song.CDG');
});

test('sibling: no stem-matching .cdg in the folder is still a miss (no false match)', async () => {
    const siblingFile = makeSiblingFn(stubResolver({ Pairs: PAIRS_FOLDER }));
    const ghost = { id: 't-ghost', kind: 'cdg', source: 'file', _rel: ['Pairs', 'Ghost - Nothing Here.mp3'], graphicsPath: 'Ghost - Nothing Here.cdg' };
    const f = await siblingFile(ghost, ghost.graphicsPath);
    assert.equal(f, null, "another song's .cdg must not be handed over");
});

test('sibling: the stem fallback honours the requested extension (.lrc sidecar)', async () => {
    const folder = [fileEntry(WEEZER_MP3), fileEntry(WEEZER_CDG), fileEntry("SC8562-2 - Weezer - Say It Ain't So.lrc")];
    const siblingFile = makeSiblingFn(stubResolver({ Pairs: folder }));
    const f = await siblingFile(weezerTrack(), 'A Stale Name.lrc');
    assert.ok(f, 'the sidecar with the mp3 stem is the sibling for its extension too');
    assert.equal(f.name, "SC8562-2 - Weezer - Say It Ain't So.lrc");
});

// --- Part 2: the real resolver - import finds it, degraded record loads it ----

function mockFile(name, bytes) {
    return {
        kind: 'file', name,
        getFile: async () => ({ name, size: bytes.length, arrayBuffer: async () => bytes.slice().buffer })
    };
}
function mockDir(name, children) {
    return {
        kind: 'directory', name,
        values: async function* () { for (const c of children) yield c; }
    };
}

test('resolver integration: import classifies the pair, and the load lookup survives the degraded record', async () => {
    const mp3Bytes = Buffer.alloc(64, 0); mp3Bytes.write('ID3', 0, 'ascii');
    const cdgBytes = Buffer.alloc(24 * 10, 0x09);
    const root = mockDir('TOSHIBA EXT', [
        mockDir('Pairs', [mockFile(WEEZER_MP3, mp3Bytes), mockFile(WEEZER_CDG, cdgBytes)])
    ]);
    const resolver = new ResolveLib.FileResolver(root);
    const track = { lyrxPath: '/Volumes/TOSHIBA EXT/Pairs/' + WEEZER_MP3, mediatype: '' };
    await resolver.resolveTrackFiles(track);
    assert.equal(track.missing, false, 'the import scan resolves the mp3');
    assert.equal(track.kind, 'cdg', 'the import scan classifies the pair as cdg');
    assert.equal(track.graphicsPath, WEEZER_CDG, 'the scan derives the sibling name from the resolved mp3');

    // Degrade the record exactly the way the old server cleaner
    // degraded it on the round trip, then run the player's load
    // lookup (the extracted siblingFile) over the SAME resolver.
    for (const k of ['source', 'audioPath', 'graphicsPath', 'audioEntry', 'graphicsEntry', 'dir', 'path', 'zipUnverified']) delete track[k];
    const sandbox = { console, setTimeout, clearTimeout, resolver, siblingHandleCache: new Map() };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(extractFn(APP_JS, 'raceReadTimeout', false) + '\n' +
        extractFn(APP_JS, 'siblingFile', true) + '\nthis.__siblingFile = siblingFile;', sandbox);
    const f = await sandbox.__siblingFile(track, track.graphicsPath);
    assert.ok(f, 'load must find the .cdg the import scan found, degraded record or not');
    assert.equal(f.name, WEEZER_CDG);
});

// --- Part 3: the server cleaner keeps the playback fields ---------------------

function pairRecord(over) {
    return Object.assign({
        id: 'pair1', lyrxId: '', artist: 'Weezer', title: "Say It Ain't So", genre: '', notes: '',
        kind: 'cdg', origin: 'lyrx', lyrxAlbum: '', lyrxTrack: '',
        lyrxPath: '/Volumes/TOSHIBA EXT/Pairs/' + WEEZER_MP3,
        lyrxPitchKey: '', durationMs: -1, explicit: false, ostatus: '', mediatype: '',
        missing: false, pathResolved: 'as-is', edited: false,
        source: 'file', dir: 'Pairs', path: WEEZER_MP3,
        audioPath: WEEZER_MP3, graphicsPath: WEEZER_CDG,
        audioEntry: '', graphicsEntry: '', zipUnverified: false,
        _rel: ['Pairs', WEEZER_MP3]
    }, over);
}

test('cleaner: the server library file preserves the playback fields on upload and upsert', async () => {
    const srv = await startServer({});
    try {
        const token = await srv.login();
        let r = await srv.request('POST', '/api/setup/venue', { name: 'Pair Venue' }, { token });
        assert.equal(r.status, 200, 'venue setup: ' + r.text);
        const venueId = r.json.venue.id;
        const vp = (s) => `/api/admin/venues/${encodeURIComponent(venueId)}/${s}`;

        const zipRec = pairRecord({
            id: 'zip1', title: 'Zipped Song', source: 'zip', zipUnverified: true,
            audioPath: '', graphicsPath: '', audioEntry: 'inner.mp3', graphicsEntry: 'inner.cdg',
            path: 'Zipped Song.zip', lyrxPath: '/Volumes/TOSHIBA EXT/Pairs/Zipped Song.zip', _rel: ['Pairs', 'Zipped Song.zip']
        });
        r = await srv.request('POST', vp('player-backup'), {
            chunk: 0, totalChunks: 1, libraryVersion: 1, library: [pairRecord(), zipRec]
        }, { token });
        assert.equal(r.status, 200, 'backup upload: ' + r.text);

        r = await srv.request('GET', vp('player-backup'), undefined, { token });
        assert.equal(r.status, 200);
        const byId = {};
        for (const t of r.json.library) byId[t.id] = t;
        assert.equal(byId.pair1.source, 'file', 'the loose pair keeps its source');
        assert.equal(byId.pair1.graphicsPath, WEEZER_CDG, 'the loose pair keeps its graphicsPath');
        assert.equal(byId.pair1.audioPath, WEEZER_MP3);
        assert.equal(byId.pair1.path, WEEZER_MP3);
        assert.equal(byId.pair1.dir, 'Pairs');
        assert.equal(byId.zip1.source, 'zip', 'the zip keeps its source, so it is never routed to the loose-pair branch');
        assert.equal(byId.zip1.audioEntry, 'inner.mp3');
        assert.equal(byId.zip1.graphicsEntry, 'inner.cdg');
        // Phase 3 (Dec 14, 2026): the stored file no longer
        // carries zipUnverified at all. Verification is stored
        // inverted (zipVerified:true, only on a checked zip),
        // so this unverified zip stores neither flag; absence
        // is what "not checked" means now, and the player
        // translates it back on ingest.
        assert.ok(!('zipUnverified' in byId.zip1), 'the stored file never carries zipUnverified (Phase 3)');
        assert.ok(!('zipVerified' in byId.zip1), 'an unverified zip stores no verified flag');

        // The write-through path cleans through the same function.
        r = await srv.request('POST', vp('player-backup-track'), { track: pairRecord({ title: "Say It Ain't So (edit)" }) }, { token });
        assert.equal(r.status, 200, 'upsert: ' + r.text);
        r = await srv.request('GET', vp('player-backup'), undefined, { token });
        const again = {};
        for (const t of r.json.library) again[t.id] = t;
        assert.equal(again.pair1.graphicsPath, WEEZER_CDG, 'the upserted record keeps its graphicsPath');
        assert.equal(again.pair1.source, 'file');
    } finally {
        await srv.stop();
    }
});
