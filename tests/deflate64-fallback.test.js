// Tests for the Deflate64 fallback reader (Bruce, Dec 6
// 2026): JSZip rejects any archive holding a Deflate64
// (method 9) entry at load time, the whole archive, even
// when the file is perfectly valid — the Weezer SC8562-02
// case that PR #164 could only label "unsupported
// compression". openZipArchive (app.js) now reopens such an
// archive with zip.js (@zip.js/zip.js v2.25.1, vendored as
// public/player/vendor/zip-native.min.js, lazy-loaded on
// first use) behind a JSZip-shaped facade, and the three
// zip call sites (loadTrack, buildWarmCache, the corrupt
// recheck) route through it. An archive the fallback reads
// is a normal track: it plays, prefetches, and a recheck
// clears an existing method-9 mark. "Unsupported
// compression" is stamped/kept only when BOTH readers
// refuse the file (or the fallback cannot run at all), in
// which case the original JSZip error propagates unchanged.
//
// The fixture (tests/fixtures/deflate64-pair.zip, generator
// tests/fixtures/make-deflate64-fixture.mjs) is a REAL
// Deflate64 archive: no Deflate64 encoder exists in this
// environment (zip.js itself is decode-only for method 9),
// so the generator hand-encodes fixed-Huffman Deflate64
// streams using only the code space where Deflate64 and
// Deflate agree (literals; matches with length codes
// 257-264 and distance codes 0-29), over match-dense
// content (thousands of LZ77 matches per entry). Before
// being committed it was verified three ways: the vendored
// JSZip rejects it with the exact production error, zip.js
// inflates both entries byte-exact, and Info-ZIP UnZip
// 6.00 (an independent Deflate64 decoder) passes its CRC
// check and extracts both entries byte-exact. What this
// suite does NOT prove: Deflate64's extended length codes
// (lengths over 10 via codes 265-285, the 64K-window
// distances via codes 30/31) are not exercised by the
// fixture's encoder subset; Bruce's live check on the real
// Weezer pressing (encoded by Windows Explorer's encoder)
// remains the end-to-end proof for those, as the PR notes.
//
// Part 1 extracts the helper + recheck + warm build from
// app.js (the tests/corrupt-recheck.test.js pattern), with
// the real vendored zip.js loaded into the vm. Part 2
// drives the full player in a vm (the
// tests/corrupt-zip.test.js Part 1 pattern) through
// loadTrack. Part 3 is static checks.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const RealJSZip = require(path.join(ROOT, 'public', 'player', 'vendor', 'jszip.min.js'));
const RealCdg = require(path.join(ROOT, 'public', 'player', 'lib', 'cdg.js'));
const APP_JS = fs.readFileSync(path.join(ROOT, 'public', 'player', 'app.js'), 'utf8');
const INDEX_HTML = fs.readFileSync(path.join(ROOT, 'public', 'player', 'index.html'), 'utf8');
const ZIP_NATIVE = fs.readFileSync(path.join(ROOT, 'public', 'player', 'vendor', 'zip-native.min.js'), 'utf8');
const FIXTURE = fs.readFileSync(path.join(__dirname, 'fixtures', 'deflate64-pair.zip'));

// The exact error the vendored JSZip throws for the
// fixture (the magic is rendered as literal "\x09\x00"
// text in the message, not control characters).
const UNSUPPORTED_MSG = 'Corrupted zip : compression \\x09\\x00 unknown (inner file : a.mp3)';

// Deterministic fixture content (mirror of the copies in
// tests/fixtures/make-deflate64-fixture.mjs; the
// byte-exact assertions below fail loudly on any drift).
function mp3Bytes() {
    const out = [];
    out.push(0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00);
    let s = 0x12345678;
    const rnd = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return (s >> 8) & 0xff; };
    const period = [];
    for (let i = 0; i < 251; i++) period.push(rnd());
    for (let r = 0; r < 240; r++) {
        for (let i = 0; i < period.length; i++) out.push(period[i] ^ (r === 100 ? 0x55 : 0));
    }
    return Buffer.from(out);
}

function cdgBytes() {
    const out = Buffer.alloc(24 * 3000, 0);
    for (let p = 0; p < 3000; p++) {
        out[p * 24] = 0x09;
        for (let i = 1; i < 24; i++) out[p * 24 + i] = (p * 3 + i * 7) & 0x3f;
    }
    return out;
}

// Load the vendored zip.js into a vm context and return its
// global, the same shape the player's lazy <script> load
// produces in the browser.
function loadZipLibInto(sandbox) {
    vm.runInContext(ZIP_NATIVE, sandbox);
    assert.ok(sandbox.zip && sandbox.zip.ZipReader, 'the vendored zip.js provides the zip global');
    return sandbox.zip;
}

function baseSandbox(extra) {
    const sandbox = Object.assign({
        console,
        setTimeout, clearTimeout,
        URL, Blob, File, TextEncoder, TextDecoder, URLSearchParams,
        TransformStream, ReadableStream, WritableStream,
        CompressionStream, DecompressionStream, Response,
        navigator: {},
        location: { href: 'http://localhost/player/', search: '', hash: '' },
        crypto: require('node:crypto').webcrypto,
        btoa, atob
    }, extra || {});
    sandbox.window = sandbox;
    sandbox.self = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    return sandbox;
}

// --- Part 1: extracted helper / recheck / warm build ---------------------

function extractFn(src, name, isAsync) {
    const re = new RegExp((isAsync ? 'async function ' : 'function ') + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\}');
    const m = src.match(re);
    assert.ok(m, 'expected to find ' + name + ' in app.js');
    return m[0];
}

function makeEngine(opts) {
    const o = Object.assign({ withZip: true, files: {} }, opts || {});
    const putTracks = [];
    const pushed = [];
    const logs = [];
    const sandbox = baseSandbox({
        JSZip: RealJSZip,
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
        siblingFile: async () => null,
        maybeAnalyseTrack: () => {},
        karaokeBusy: () => false,
        ensureAudio: () => {},
        audioCtx: { decodeAudioData: async () => ({ duration: 1, sampleRate: 44100, numberOfChannels: 2 }) },
        state: { library: [] },
        loadLog: (ev, detail) => { logs.push(ev + '|' + (detail || '')); }
    });
    sandbox.window.CdgDecoder = RealCdg;
    if (o.withZip) loadZipLibInto(sandbox);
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
        extractFn(APP_JS, 'zipErrorKind', false),
        extractFn(APP_JS, 'markTrackCorrupted', true),
        // v3.9.82: openZipArchive and buildWarmCache bound
        // their drive reads through raceReadTimeout; extract
        // the helper too.
        extractFn(APP_JS, 'raceReadTimeout', false),
        extractFn(APP_JS, 'loadZipJsFallback', false),
        extractFn(APP_JS, 'openZipArchive', true),
        extractFn(APP_JS, 'mp3HeaderParses', false),
        extractFn(APP_JS, 'cdgParses', false),
        extractFn(APP_JS, 'noteAudioEnd', false),
        // The stall-log enrichment: buildWarmCache now also
        // ends with noteAudioStart (the music-start marker
        // rides the prefetch like the audio end). Extract it
        // too; with AudioEndLib absent it is the same no-op
        // noteAudioEnd is here.
        extractFn(APP_JS, 'noteAudioStart', false),
        extractFn(APP_JS, 'recheckCorruptedTrack', true),
        extractFn(APP_JS, 'buildWarmCache', true),
        'this.__x = { zipErrorKind, openZipArchive, recheckCorruptedTrack, buildWarmCache };'
    ].join('\n');
    vm.runInContext(src, sandbox);
    return { x: sandbox.__x, sandbox, putTracks, pushed, logs };
}

function markedTrack(extra) {
    return Object.assign({
        id: 't1', kind: 'cdg', source: 'zip', artist: 'Weezer', title: "Say It Ain't So",
        audioEntry: 'a.mp3', graphicsEntry: 'a.cdg', missing: false,
        corrupted: { at: '2026-12-06T00:00:00.000Z', reason: UNSUPPORTED_MSG, kind: 'unsupported-compression' }
    }, extra || {});
}

test('the fixture is a real Deflate64 archive: JSZip refuses it with the production error', async () => {
    await assert.rejects(RealJSZip.loadAsync(FIXTURE), (e) => {
        assert.ok(/compression .* unknown \(inner file/.test(e.message), 'the rejection is the unsupported-compression one: ' + e.message);
        return true;
    });
    const e = makeEngine({});
    assert.strictEqual(e.x.zipErrorKind(new Error(UNSUPPORTED_MSG)), 'unsupported-compression',
        'the classifier verdict matches the fixture failure mode');
    // zip.js itself reports both entries as method 9.
    const sandbox = baseSandbox({});
    const zipLib = loadZipLibInto(sandbox);
    zipLib.configure({ useWebWorkers: false });
    const reader = new zipLib.ZipReader(new zipLib.BlobReader(new Blob([FIXTURE])));
    const entries = await reader.getEntries();
    // Field-wise, not deepStrictEqual: the entries array was
    // built inside the vm realm, so its prototype differs.
    assert.strictEqual(entries.length, 2, 'the archive holds the pair');
    assert.strictEqual(entries[0].filename, 'a.mp3');
    assert.strictEqual(entries[0].compressionMethod, 9, 'the mp3 entry is Deflate64 (method 9)');
    assert.strictEqual(entries[1].filename, 'a.cdg');
    assert.strictEqual(entries[1].compressionMethod, 9, 'the cdg entry is Deflate64 (method 9)');
    await reader.close();
});

test('openZipArchive reads the Deflate64 fixture byte-exact through the fallback', async () => {
    const e = makeEngine({});
    const zip = await e.x.openZipArchive(FIXTURE);
    assert.deepStrictEqual(Object.keys(zip.files).sort(), ['a.cdg', 'a.mp3'], 'the facade lists both entries');
    const aE = zip.file('a.mp3');
    const cE = zip.file('a.cdg');
    assert.ok(aE && cE, 'zip.file resolves the pair');
    assert.strictEqual(aE.name, 'a.mp3', 'the facade entry carries its name');
    assert.strictEqual(zip.file('nope.mp3'), null, 'a missing name resolves to null, like JSZip');
    const audioBuf = await aE.async('arraybuffer');
    const cdgBuf = await cE.async('arraybuffer');
    assert.ok(Buffer.from(audioBuf).equals(mp3Bytes()), 'the mp3 entry inflates byte-exact (real Deflate64 decode)');
    assert.ok(Buffer.from(cdgBuf).equals(cdgBytes()), 'the cdg entry inflates byte-exact (real Deflate64 decode)');
    assert.ok(e.logs.some(l => l.startsWith('unzip fallback')), 'the fallback read is logged to diagnostics');
});

test('openZipArchive uses JSZip for ordinary archives, with zip.js absent', async () => {
    const z = new RealJSZip();
    z.file('a.mp3', mp3Bytes());
    z.file('a.cdg', cdgBytes());
    const buf = await z.generateAsync({ type: 'nodebuffer' });
    const e = makeEngine({ withZip: false });
    const zip = await e.x.openZipArchive(buf);
    const audioBuf = await zip.file('a.mp3').async('arraybuffer');
    assert.ok(Buffer.from(audioBuf).equals(mp3Bytes()), 'a store/deflate archive reads through the primary reader');
    assert.ok(!e.logs.some(l => l.startsWith('unzip fallback')), 'no fallback was engaged');
});

test('openZipArchive rethrows the original JSZip error when the fallback is unavailable', async () => {
    const e = makeEngine({ withZip: false });
    await assert.rejects(e.x.openZipArchive(FIXTURE), (err) => {
        assert.strictEqual(err.message, UNSUPPORTED_MSG, 'the original JSZip error propagates unchanged');
        return true;
    });
});

test('openZipArchive does not engage the fallback for a genuinely corrupt file', async () => {
    const e = makeEngine({});
    const garbage = Buffer.alloc(4096, 7);
    await assert.rejects(e.x.openZipArchive(garbage), (err) => {
        assert.ok(/Can't find end of central directory/.test(err.message), 'the JSZip corruption error propagates: ' + err.message);
        return true;
    });
    assert.ok(!e.logs.some(l => l.startsWith('unzip fallback')), 'no fallback was engaged');
});

test('a corrupted byte inside a Deflate64 entry fails the fallback read (CRC parity with JSZip)', async () => {
    const damaged = Buffer.from(FIXTURE);
    damaged[100] ^= 0xff; // inside the first entry's compressed data
    const e = makeEngine({});
    const zip = await e.x.openZipArchive(damaged);
    await assert.rejects(zip.file('a.mp3').async('arraybuffer'),
        'the entry read rejects instead of returning garbled bytes (the facade asks zip.js to verify the CRC)');
});

test('recheck clears an unsupported-compression mark when the archive reads via the fallback', async () => {
    const e = makeEngine({ files: { t1: FIXTURE } });
    const track = markedTrack();
    const ok = await e.x.recheckCorruptedTrack(track);
    assert.strictEqual(ok, true, 'the recheck passes: the file was never corrupt, just Deflate64');
    assert.ok(!track.corrupted, 'the mark is cleared entirely');
    assert.strictEqual(e.putTracks.length, 1, 'the cleared record was persisted');
    assert.ok(!e.putTracks[0].corrupted, 'the persisted record carries no mark');
    assert.strictEqual(e.pushed.length, 1, 'the clear was written through to the server library file');
    assert.ok(e.logs.some(l => l.startsWith('unzip fallback')), 'the read went through the fallback');
    assert.ok(e.logs.some(l => l.startsWith('track recheck passed')), 'the pass is logged');
});

test('recheck keeps the unsupported verdict when both readers refuse (fallback unavailable)', async () => {
    const e = makeEngine({ withZip: false, files: { t1: FIXTURE } });
    const track = markedTrack();
    const ok = await e.x.recheckCorruptedTrack(track);
    assert.strictEqual(ok, false, 'without zip.js the file still cannot be read');
    assert.ok(track.corrupted, 'the mark stays');
    assert.strictEqual(track.corrupted.kind, 'unsupported-compression',
        'the verdict stays unsupported compression, not corruption: the original JSZip error propagated');
    assert.ok(track.corrupted.lastCheckedAt, 'the attempt is stamped');
});

test('prefetch builds a warm cache from a Deflate64 archive and does not mark the track', async () => {
    const e = makeEngine({ files: { t1: FIXTURE } });
    const track = markedTrack({ corrupted: undefined });
    const cache = await e.x.buildWarmCache(track);
    assert.ok(cache && cache.trackId === 't1', 'the warm cache was built (this exact read branded the Weezer pressing during prefetch before)');
    assert.ok(Buffer.from(cache.audioBuf).equals(mp3Bytes()), 'the cached audio bytes are byte-exact');
    assert.ok(Buffer.from(cache.cdgBuf).equals(cdgBytes()), 'the cached cdg bytes are byte-exact');
    assert.ok(!track.corrupted, 'no mark was set');
});

// --- Part 2: the full player in a vm, through loadTrack -------------------

function makeElement() {
    const classes = new Set();
    return {
        style: {}, textContent: '', innerHTML: '', className: '', dataset: {},
        src: '', currentTime: 0, paused: true, duration: 0, offsetWidth: 0,
        value: '', disabled: false, readyState: 0, max: 0, min: 0, checked: false,
        classList: {
            toggle: (c, force) => { if (force) classes.add(c); else classes.delete(c); },
            contains: (c) => classes.has(c),
            add: (c) => classes.add(c),
            remove: (c) => classes.delete(c)
        },
        appendChild: () => {}, removeChild: () => {},
        addEventListener: () => {}, removeEventListener: () => {},
        getAttribute: () => null, setAttribute: () => {}, removeAttribute: () => {},
        getContext: () => ({ fillRect: () => {}, clearRect: () => {}, drawImage: () => {} }),
        querySelector: () => null, querySelectorAll: () => [],
        play: async () => {}, pause: () => {}, load: () => {},
        focus: () => {}, blur: () => {}, click: () => {},
        setPointerCapture: () => {}
    };
}

function makeDb() {
    const meta = new Map();
    const tracks = [];
    return {
        venueSettingKey: (v, n) => v + ':' + n,
        venueMediaKey: (v, n) => v + ':' + n,
        venueOverlayKey: (v, n) => v + ':' + n,
        getMeta: async (k) => (meta.has(k) ? meta.get(k) : null),
        setMeta: async (k, v) => { meta.set(k, v); },
        getSetting: async () => undefined,
        setSetting: async () => {},
        deleteSetting: async () => {},
        getAllTracks: async () => tracks.slice(),
        putTrack: async (t) => { const i = tracks.findIndex(x => x.id === t.id); if (i >= 0) tracks[i] = t; else tracks.push(t); },
        putTracks: async (list) => { for (const t of list) { const i = tracks.findIndex(x => x.id === t.id); if (i >= 0) tracks[i] = t; else tracks.push(t); } },
        clearTracks: async () => { tracks.length = 0; },
        getMedia: async () => null,
        setMedia: async () => {},
        clearMedia: async () => {},
        getHandle: async () => null,
        saveHandle: async () => {},
        clearHandle: async () => {},
        getFillerHandle: async () => null,
        saveFillerHandle: async () => {},
        clearFillerHandle: async () => {}
    };
}

class FakeAudioContext {
    constructor() { this.state = 'running'; this.currentTime = 0; this.destination = {}; }
    resume() { return Promise.resolve(); }
    createGain() { return { gain: { value: 1 }, connect: () => {}, disconnect: () => {} }; }
    createAnalyser() {
        return {
            fftSize: 2048, connect: () => {}, disconnect: () => {},
            getByteTimeDomainData: (arr) => { for (let i = 0; i < arr.length; i++) arr[i] = 200; }
        };
    }
    createBufferSource() {
        // Buffered playback (Dec 9, 2026): the karaoke path
        // plays through a plain buffer source.
        return { buffer: null, onended: null, connect: () => {}, disconnect: () => {}, start: () => {}, stop: () => {} };
    }
    async decodeAudioData() { return { duration: 180, sampleRate: 44100, numberOfChannels: 2 }; }
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function loadEngine() {
    const els = {};
    const documentStub = {
        getElementById: (id) => (els[id] || (els[id] = makeElement())),
        createElement: () => makeElement(),
        createTextNode: (text) => { const el = makeElement(); el.textContent = text; return el; },
        addEventListener: () => {},
        querySelector: () => null,
        querySelectorAll: () => [],
        fullscreenElement: null,
        documentElement: {},
        body: makeElement(),
        title: ''
    };
    class FakeBroadcastChannel {
        constructor() { this.onmessage = null; }
        postMessage() {}
        close() {}
    }
    const sandbox = baseSandbox({
        document: documentStub,
        sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
        localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
        requestAnimationFrame: () => 0,
        setInterval: () => 1,
        clearInterval: () => {},
        performance: { now: () => Date.now() },
        alert: () => {}, confirm: () => false,
        open: () => null,
        fetch: async () => ({ status: 404, ok: false, json: async () => ({}) }),
        BroadcastChannel: FakeBroadcastChannel,
        AudioContext: FakeAudioContext,
        JSZip: RealJSZip,
        CdgDecoder: {
            countGraphicsPackets: () => 1,
            createDecoder: () => ({ reset: () => {}, render: () => {}, processRange: () => {}, packetsPerSecond: 300, countGraphicsPackets: () => 1 })
        },
        KaraokeDB: makeDb(),
        KaraokeSearch: require(path.join(ROOT, 'public', 'player', 'lib', 'search.js')),
        KaraokeQueue: require(path.join(ROOT, 'public', 'player', 'lib', 'queue.js')),
        KaraokeFiles: require(path.join(ROOT, 'public', 'player', 'lib', 'files.js')),
        KaraokeResolve: require(path.join(ROOT, 'public', 'player', 'lib', 'resolve.js')),
        KaraokeServerLink: require(path.join(ROOT, 'public', 'player', 'lib', 'serverlink.js')),
        KaraokeXmlWrite: require(path.join(ROOT, 'public', 'player', 'lib', 'xmlwrite.js')),
        KaraokeSpotify: require(path.join(ROOT, 'public', 'player', 'lib', 'spotify.js')),
        KaraokeOverlays: require(path.join(ROOT, 'public', 'player', 'lib', 'overlays.js')),
        Ticker: require(path.join(ROOT, 'public', 'player', 'lib', 'ticker.js')),
        Lrc: require(path.join(ROOT, 'public', 'player', 'lib', 'lrc.js'))
    });
    // The vendored zip.js in the same context, as the
    // lazy <script> load would leave it in the browser.
    loadZipLibInto(sandbox);
    let code = APP_JS;
    const importRe = /^import \{[^}]*\} from '\.\/vendor\/soundtouch\.js';$/m;
    assert.ok(importRe.test(code), 'expected the soundtouch import line in app.js');
    code = code.replace(importRe,
        'class SoundTouch { constructor() { this.pitchSemitones = 0; } }\n' +
        'class SimpleFilter { constructor(source, soundTouch, onEnd) { this.source = source; this.soundTouch = soundTouch; this.onEnd = onEnd || null; this.sourcePosition = 0; window.__lastSimpleFilter = this; } }\n' +
        'class WebAudioBufferSource { constructor(buffer) { this.buffer = buffer; } }\n' +
        'function getWebAudioNode(ctx, filter) { return { connect: function () {}, disconnect: function () {} }; }');
    vm.runInContext(code, sandbox);
    const t0 = Date.now();
    while (!sandbox.window.__engine) {
        if (Date.now() - t0 > 10000) throw new Error('player init() never exposed window.__engine');
        await sleep(50);
    }
    return sandbox.window.__engine;
}

test('loadTrack plays a Deflate64 zip track and does not mark it', async () => {
    const engine = await loadEngine();
    const bytes = new Uint8Array(FIXTURE.buffer, FIXTURE.byteOffset, FIXTURE.byteLength);
    const handle = { kind: 'file', name: 'Artist - Title.zip', getFile: async () => bytes };
    const folder = { kind: 'directory', name: 'Karaoke', values: async function* () { yield handle; } };
    engine.setRootHandleForTest(folder, 'Karaoke');
    const track = {
        id: 't1', kind: 'cdg', source: 'zip',
        _rel: ['Artist - Title.zip'],
        artist: 'Test Artist', title: 'Test Title',
        audioEntry: 'a.mp3', graphicsEntry: 'a.cdg'
    };
    engine.state.libraryById.set('t1', track);
    engine.state.library = [track];
    const item = { queueId: 'q1', trackId: 't1', singer: 'Bruce', artist: 'Test Artist', title: 'Test Title', kind: 'cdg', rotation: 1, paused: false };
    engine.state.queue.state.queue.push(item);
    engine.state.queue.state.nowPlaying = 'q1';
    const ok = await engine.loadTrack(item, true);
    assert.strictEqual(ok, true, 'the Deflate64 track loads and reaches the stage');
    assert.ok(!track.corrupted, 'the track is NOT marked corrupted');
    assert.ok(!track.missing, 'the track is NOT marked missing');
});

// --- Part 3: static checks -------------------------------------------------

test('zip.js is vendored pinned, lazy-loaded, and routed at all three call sites', async () => {
    assert.ok(ZIP_NATIVE.includes('@zip.js/zip.js') && ZIP_NATIVE.includes('v2.25.1'),
        'the vendored file carries the zip.js v2.25.1 pin');
    assert.ok(!INDEX_HTML.includes('zip-native'),
        'index.html does NOT load zip.js eagerly: store/deflate archives pay nothing');
    assert.ok(APP_JS.includes("s.src = 'vendor/zip-native.min.js'"),
        'the fallback loader injects the script tag on first use');
    assert.strictEqual((APP_JS.match(/await openZipArchive\(file\)/g) || []).length, 3,
        'loadTrack, buildWarmCache and the recheck all open zips through the helper');
    // v3.9.82: the helper's own call is wrapped in the
    // drive-read bound (raceReadTimeout(JSZip.loadAsync(...))),
    // so the pin counts the call sites themselves, not the
    // old bare-await shape.
    assert.strictEqual((APP_JS.match(/JSZip\.loadAsync\(/g) || []).length, 3,
        'JSZip.loadAsync remains only inside the helper, loadManualFiles, and the Creator verify (both out of scope: neither marks tracks)');
    assert.ok(APP_JS.includes('openZipArchive,') && APP_JS.includes('window.__engine'),
        'the test hook exposes openZipArchive');
    assert.ok(APP_JS.includes("{ checkCrc32: true }"),
        'fallback entry reads verify the CRC, matching JSZip async() parity');
});
