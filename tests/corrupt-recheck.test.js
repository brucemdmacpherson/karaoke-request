// Tests for the corrupt-mark recheck (Bruce, Dec 6 2026):
// a corrupted mark just parrots whatever the zip reader
// threw, possibly during a background prefetch, and before
// this build nothing ever re-read the file, so a mark was
// effectively permanent. The recheck performs a fresh FULL
// read from the drive (archive opens, both entries inflate,
// the mp3 header parses, the cdg packets parse), explicitly
// NOT the throttled prefetch path: on success the mark is
// cleared entirely and written through to the server library
// file; on failure the mark stays with a refreshed reason and
// a lastCheckedAt stamp.
//
// The same build splits the verdict: JSZip's "compression
// ... unknown (inner file : ...)" error means the entry uses
// a compression method the vendored reader cannot inflate
// (Deflate64 is method 9; JSZip supports store/deflate only).
// That is "unsupported compression", not corruption, and new
// marks from load/prefetch now carry it as corrupted.kind.
//
// Part 1 extracts the recheck and its helpers from app.js
// (the tests/corrupt-zip.test.js Part 2 pattern). Part 2 is
// static checks on the UI surfaces and the server side.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const RealJSZip = require(path.join(ROOT, 'public', 'player', 'vendor', 'jszip.min.js'));
const RealCdg = require(path.join(ROOT, 'public', 'player', 'lib', 'cdg.js'));
const APP_JS = fs.readFileSync(path.join(ROOT, 'public', 'player', 'app.js'), 'utf8');
const INDEX_HTML = fs.readFileSync(path.join(ROOT, 'public', 'player', 'index.html'), 'utf8');
const SERVER_JS = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const ADMIN_HTML = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
const PICKERUI_JS = fs.readFileSync(path.join(ROOT, 'public', 'player', 'lib', 'pickerui.js'), 'utf8');

const UNSUPPORTED_MSG = 'Corrupted zip : compression \u0009\u0000 unknown (inner file : SC8562-02 - Weezer - Say It Ain\'t So.cdg)';

// --- Part 1: extracted recheck engine ------------------------------------

function extractFn(src, name, isAsync) {
    const re = new RegExp((isAsync ? 'async function ' : 'function ') + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\}');
    const m = src.match(re);
    assert.ok(m, 'expected to find ' + name + ' in app.js');
    return m[0];
}

function makeEngine(opts) {
    const o = Object.assign({
        jszip: RealJSZip,
        files: {},          // track.id -> file value for fileForTrack
        siblings: {},       // track.id -> file value for siblingFile
        busy: false
    }, opts || {});
    const putTracks = [];
    const pushed = [];
    const logs = [];
    const sandbox = {
        console,
        setTimeout, clearTimeout,
        JSZip: o.jszip,
        Files: require(path.join(ROOT, 'public', 'player', 'lib', 'files.js')),
        ResolveLib: {
            findZipPairForTrack: () => ({ audioEntry: 'a.mp3', graphicsEntry: 'a.cdg' }),
            zipPairMatchesTrack: () => true
        },
        DB: { putTrack: async (t) => { putTracks.push(t); } },
        pushTrackToServer: (t) => { pushed.push(t); },
        bumpCatalogVersion: () => {},
        markBackupDirty: () => {},
        fileForTrack: async (track) => (track.id in o.files ? o.files[track.id] : null),
        siblingFile: async (track) => (track.id in o.siblings ? o.siblings[track.id] : null),
        karaokeBusy: () => o.busy,
        state: { library: [] },
        loadLog: (ev, detail) => { logs.push(ev + '|' + (detail || '')); }
    };
    sandbox.window = sandbox;
    sandbox.window.CdgDecoder = RealCdg;
    vm.createContext(sandbox);
    const src = [
        'const SyncLib = window.KaraokeSync || null;',
        extractFn(APP_JS, 'clampSyncMs', false),
        // sanitiseTrack heals a degraded record's routing
        // through healTrackSource (round two); extract it and
        // its file-name helper too, with the real Files lib in
        // the sandbox above.
        extractFn(APP_JS, 'trackFileName', false),
        extractFn(APP_JS, 'healTrackSource', false),
        extractFn(APP_JS, 'sanitiseTrack', false),
        extractFn(APP_JS, 'zipErrorKind', false),
        extractFn(APP_JS, 'markTrackCorrupted', true),
        // The recheck opens zips through openZipArchive (the
        // Deflate64 fallback helper); extract it and its
        // loader too. This engine provides no window.zip, so
        // the fallback is unavailable here: the cases below
        // pin the behavior when only JSZip can be tried.
        // tests/deflate64-fallback.test.js covers the same
        // recheck with the real zip.js present.
        // v3.9.82: openZipArchive bounds its drive reads
        // through raceReadTimeout; extract the helper too.
        extractFn(APP_JS, 'raceReadTimeout', false),
        extractFn(APP_JS, 'loadZipJsFallback', false),
        extractFn(APP_JS, 'openZipArchive', true),
        extractFn(APP_JS, 'mp3HeaderParses', false),
        extractFn(APP_JS, 'cdgParses', false),
        extractFn(APP_JS, 'recheckCorruptedTrack', true),
        extractFn(APP_JS, 'recheckAllCorruptedTracks', true),
        'this.__x = { zipErrorKind, markTrackCorrupted, recheckCorruptedTrack, recheckAllCorruptedTracks };'
    ].join('\n');
    vm.runInContext(src, sandbox);
    return { x: sandbox.__x, sandbox, putTracks, pushed, logs };
}

function mp3Bytes() {
    // An ID3v2 header is enough for the header check.
    const b = Buffer.alloc(2048, 0);
    b.write('ID3', 0, 'ascii');
    return b;
}

function cdgBytes() {
    // 100 packets, every packet a graphics packet (0x09).
    const b = Buffer.alloc(24 * 100, 0);
    for (let i = 0; i < 100; i++) b[i * 24] = 0x09;
    return b;
}

async function healthyZip() {
    const z = new RealJSZip();
    z.file('a.mp3', mp3Bytes());
    z.file('a.cdg', cdgBytes());
    return z.generateAsync({ type: 'nodebuffer' });
}

function markedTrack(extra) {
    return Object.assign({
        id: 't1', kind: 'cdg', source: 'zip', artist: 'A', title: 'T',
        audioEntry: 'a.mp3', graphicsEntry: 'a.cdg', missing: false,
        corrupted: { at: '2026-12-05T00:00:00.000Z', reason: 'earlier failure' }
    }, extra || {});
}

test('zipErrorKind classifies the unsupported-compression error and nothing else', async () => {
    const e = makeEngine({});
    assert.strictEqual(e.x.zipErrorKind(new Error(UNSUPPORTED_MSG)), 'unsupported-compression',
        'the Deflate64-style JSZip error is the unsupported verdict');
    assert.strictEqual(e.x.zipErrorKind(new Error('Bad CRC')), null, 'a CRC failure is genuine corruption');
    assert.strictEqual(e.x.zipErrorKind(new Error("Can't find end of central directory")), null,
        'an unopenable archive is genuine corruption');
});

test('markTrackCorrupted stamps the kind for an unsupported-compression error only', async () => {
    const e = makeEngine({});
    const t1 = markedTrack({ corrupted: undefined });
    await e.x.markTrackCorrupted(t1, new Error(UNSUPPORTED_MSG));
    assert.ok(t1.corrupted, 'the mark is set');
    assert.strictEqual(t1.corrupted.kind, 'unsupported-compression', 'the verdict rides the mark');
    const t2 = markedTrack({ id: 't2', corrupted: undefined });
    await e.x.markTrackCorrupted(t2, new Error('Bad CRC'));
    assert.ok(t2.corrupted && !('kind' in t2.corrupted), 'a genuine corruption carries no kind (absent = corrupt)');
});

test('recheck clears the mark when the file reads clean', async () => {
    const e = makeEngine({ files: { t1: await healthyZip() } });
    const track = markedTrack();
    const ok = await e.x.recheckCorruptedTrack(track);
    assert.strictEqual(ok, true, 'the recheck passes');
    assert.ok(!track.corrupted, 'the mark is cleared entirely');
    assert.strictEqual(e.putTracks.length, 1, 'the cleared record was persisted');
    assert.ok(!e.putTracks[0].corrupted, 'the persisted record carries no mark');
    assert.strictEqual(e.pushed.length, 1, 'the clear was written through to the server library file');
    assert.ok(e.logs.some(l => l.startsWith('track recheck passed')), 'the pass is logged to diagnostics');
});

test('recheck keeps the mark with a refreshed reason and lastCheckedAt for a genuinely bad file', async () => {
    const e = makeEngine({ files: { t1: crypto.randomBytes(4096) } });
    const track = markedTrack();
    const ok = await e.x.recheckCorruptedTrack(track);
    assert.strictEqual(ok, false, 'the recheck fails');
    assert.ok(track.corrupted, 'the mark stays');
    assert.strictEqual(track.corrupted.at, '2026-12-05T00:00:00.000Z', 'the original mark time is preserved');
    assert.ok(track.corrupted.reason.length > 0 && track.corrupted.reason !== 'earlier failure',
        'the reason is refreshed with today\'s error');
    assert.ok(typeof track.corrupted.lastCheckedAt === 'string' && track.corrupted.lastCheckedAt >= track.corrupted.at,
        'the recheck attempt is stamped');
    assert.strictEqual(e.putTracks.length, 1, 'the refreshed mark was persisted');
    assert.ok(e.putTracks[0].corrupted && e.putTracks[0].corrupted.lastCheckedAt, 'the persisted record carries the stamp');
});

test('recheck of a Deflate64 zip keeps the mark but reclassifies it as unsupported compression', async () => {
    const entry = (name) => ({ name, async: async () => { throw new Error(UNSUPPORTED_MSG); } });
    const fakeZip = {
        loadAsync: async () => ({
            files: { 'a.mp3': {}, 'a.cdg': {} },
            file: (n) => entry(n)
        })
    };
    const e = makeEngine({ jszip: fakeZip, files: { t1: Buffer.alloc(64) } });
    const track = markedTrack();
    const ok = await e.x.recheckCorruptedTrack(track);
    assert.strictEqual(ok, false, 'this reader still cannot read the file');
    assert.ok(track.corrupted, 'the mark stays');
    assert.strictEqual(track.corrupted.kind, 'unsupported-compression',
        'the verdict is corrected: not corrupt, unsupported compression');
    assert.ok(track.corrupted.reason.includes('unknown (inner file'), 'the reason is the reader error');
    assert.ok(track.corrupted.lastCheckedAt, 'the attempt is stamped');
});

test('recheck refuses a well-formed zip whose mp3 entry is not audio', async () => {
    const z = new RealJSZip();
    // Deterministic non-audio: plain ASCII text has no 0xFF
    // bytes, so no accidental MPEG frame sync can appear in
    // it (random bytes would flake this test ~40% of runs).
    z.file('a.mp3', Buffer.from('this is not an mp3 file, just text bytes repeated. '.repeat(64)));
    z.file('a.cdg', cdgBytes());
    const buf = await z.generateAsync({ type: 'nodebuffer' });
    const e = makeEngine({ files: { t1: buf } });
    const track = markedTrack();
    const ok = await e.x.recheckCorruptedTrack(track);
    assert.strictEqual(ok, false, 'a zip of noise is not a working track');
    assert.ok(track.corrupted && /mp3 entry/.test(track.corrupted.reason), 'the reason names the failing check');
});

test('recheck completes while a track is on stage (the pacing yields, never blocks)', async () => {
    const e = makeEngine({ files: { t1: await healthyZip() }, busy: true });
    const track = markedTrack();
    const ok = await e.x.recheckCorruptedTrack(track);
    assert.strictEqual(ok, true, 'the recheck still clears the mark during playback');
    assert.ok(!track.corrupted, 'the mark is cleared');
});

test('recheck validates a loose mp3+cdg pair too', async () => {
    const ab = (buf) => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    const e = makeEngine({
        files: { t1: { arrayBuffer: async () => ab(mp3Bytes()) } },
        siblings: { t1: { arrayBuffer: async () => ab(cdgBytes()) } }
    });
    const track = markedTrack({ source: 'pair', graphicsPath: 'a.cdg' });
    delete track.audioEntry; delete track.graphicsEntry;
    const ok = await e.x.recheckCorruptedTrack(track);
    assert.strictEqual(ok, true, 'a healthy loose pair passes');
    assert.ok(!track.corrupted, 'the mark is cleared');
});

test('recheckAllCorruptedTracks sweeps only the marked tracks and reports the split', async () => {
    const good = await healthyZip();
    const e = makeEngine({ files: { t1: good, t2: crypto.randomBytes(1024) } });
    const t1 = markedTrack();
    const t2 = markedTrack({ id: 't2' });
    const t3 = { id: 't3', kind: 'cdg', source: 'zip', artist: 'A', title: 'Unmarked' };
    e.sandbox.state.library = [t1, t2, t3];
    const res = await e.x.recheckAllCorruptedTracks();
    // Field-wise, not deepStrictEqual: res was built inside
    // the vm realm, so its prototype differs from this realm's.
    assert.strictEqual(res.total, 2, 'two marked tracks were swept');
    assert.strictEqual(res.cleared, 1, 'one of them cleared');
    assert.ok(!t1.corrupted, 'the healthy file\'s mark is gone');
    assert.ok(t2.corrupted, 'the bad file stays marked');
});

// --- Part 2: the surfaces --------------------------------------------------

test('the recheck surfaces exist in the player UI', async () => {
    assert.ok(APP_JS.includes("recheck.textContent = 'Recheck'"), 'the library row carries a Recheck button for marked tracks');
    assert.ok(APP_JS.includes('async function recheckCorruptedTrack(track)'), 'the recheck itself exists');
    assert.ok(APP_JS.includes('async function recheckAllCorruptedTracks()'), 'the sweep exists');
    assert.ok(INDEX_HTML.includes('id="recheckAllBtn"') && INDEX_HTML.includes('id="recheckAllRow"'),
        'the library section has the Recheck All row');
    assert.ok(INDEX_HTML.includes('id="editRecheckBtn"') && INDEX_HTML.includes('id="editCorruptRow"'),
        'the Edit panel has the verdict line and its Recheck button');
    // Phase 4: the picker rows render through the shared
    // component (lib/pickerui.js); the verdict distinction
    // lives there now, for both surfaces.
    assert.ok(PICKERUI_JS.includes("badge.unsupported ? 'Unsupported' : 'Corrupted'"),
        'the shared picker component badges the unsupported verdict distinctly');
    assert.ok(APP_JS.includes('row.corruptedKind'), 'the player picker row mapping carries the verdict kind from the server');
});

test('the server carries the verdict kind and the recheck stamp', async () => {
    assert.ok(SERVER_JS.includes("out.corrupted.kind = 'unsupported-compression'"),
        'the backup cleaner preserves the unsupported-compression kind in the server library file');
    assert.ok(SERVER_JS.includes('out.corrupted.lastCheckedAt'), 'the cleaner preserves the recheck stamp');
    assert.ok(SERVER_JS.includes('corruptedKind'), 'the library-search row carries the kind to both pickers');
    assert.ok(PICKERUI_JS.includes("kind === 'unsupported-compression'") && PICKERUI_JS.includes("'Unsupported'"),
        'the dashboard picker badges the unsupported verdict distinctly from Corrupted (via the shared component)');
});
