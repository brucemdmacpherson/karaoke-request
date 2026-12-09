// Tests for the [cdg] loose-pair failure, round two (Bruce,
// Dec 7 2026): PR #168 (v3.9.70) stopped the server library
// file's cleaner from dropping the playback fields and taught
// the player's siblingFile to derive a loose pair's .cdg from
// its mp3. The named tracks STILL failed live on v3.9.71
// (Walking In Memphis [cdg] three times, Weezer [cdg] twice,
// the Weezer corrupt-mark Recheck three times, all "The .cdg
// file next to the mp3 is missing."), while the [cdg/zip]
// pressings of the same songs played.
//
// Confirmed root cause: the records degraded by the OLD
// cleaner are still what the live server file (and the
// player's IndexedDB, via adoption) holds, and for a CDG
// track whose file is a ZIP the dropped field that matters
// is `source`. Every playback path (track load, the prefetch
// warm build, the corrupt-mark recheck) routes zip-vs-loose
// on `track.source === 'zip'` alone. With source gone, a zip
// record takes the loose-pair branch and looks for a .cdg
// FILE next to the .zip, which does not exist: the pair is
// inside the archive. The Weezer SC8562-02 record proves the
// shape: it was corrupt-marked by a prefetch when it was
// still routed as a zip (the mark's error is JSZip's
// unsupported-compression error naming the .cdg entry INSIDE
// the archive), and its own mark write-through round-tripped
// through the old cleaner, which dropped source; the adopted
// record has routed loose ever since, so the recheck never
// reaches the zip reader and the Deflate64 fallback never
// gets its chance. PR #168's sibling derivation cannot help:
// the track is not a loose pair at all.
//
// The fix: a record's source is re-derived from its own file
// name (the resolved path, the resolved relative path's tail,
// or the LYRX path's tail) whenever the stored source is
// missing or contradicts it — a .zip file is a zip track, an
// audio file with no stored source is a loose/audio file.
// The derivation runs where records enter the player
// (sanitiseTrack, so adoption and every IndexedDB write carry
// it; the boot library load, healed in place and written
// back; a backup restore) and in the server cleaner, so the
// server file itself stops carrying the degraded shape. No
// re-import, no manual data repair: the records as they
// exist today heal on first contact.
//
// Part 1 drives the full player in a vm (the
// tests/deflate64-fallback.test.js pattern): the degraded
// records are seeded into the player's IndexedDB, the library
// is loaded from it the way boot loads it, and the tracks
// must load / recheck through the zip reader. Part 2 pins
// the derivation through the exposed sanitiseTrack. Part 3
// pins the server cleaner against a live server. Part 4 pins
// the 401 recovery in lib/serverlink.js (the same live
// session's write-through and picker-search 401s: the player
// held a token the server no longer knew — tokens die on
// every server restart, and installing a release restarts
// the service — and never re-asked the dashboard for its
// fresh one; adminFetch now retries once with a refreshed
// token before surfacing the 401).
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const RealJSZip = require(path.join(ROOT, 'public', 'player', 'vendor', 'jszip.min.js'));
const APP_JS = fs.readFileSync(path.join(ROOT, 'public', 'player', 'app.js'), 'utf8');
const ZIP_NATIVE = fs.readFileSync(path.join(ROOT, 'public', 'player', 'vendor', 'zip-native.min.js'), 'utf8');
const FIXTURE = fs.readFileSync(path.join(__dirname, 'fixtures', 'deflate64-pair.zip'));
const ServerLink = require(path.join(ROOT, 'public', 'player', 'lib', 'serverlink.js'));
const { startServer } = require('./helpers/server');

const UNSUPPORTED_MSG = 'Corrupted zip : compression \\x09\\x00 unknown (inner file : SC8562-02 - Weezer - Say It Ain\'t So.cdg)';
const WEEZER_ZIP = "SC8562-02 - Weezer - Say It Ain't So.zip";
const MEMPHIS_ZIP = 'SC8397-02 - Cohn, Marc - Walking In Memphis.zip';
const MEMPHIS_MP3 = 'SC8397-02 - Cohn, Marc - Walking In Memphis.mp3';
const MEMPHIS_CDG = 'SC8397-02 - Cohn, Marc - Walking In Memphis.cdg';

// --- shared fixture bytes -----------------------------------------------------

function mp3Bytes() {
    const head = Buffer.from('ID3', 'ascii');
    return Buffer.concat([head, Buffer.alloc(4096, 0x55)]);
}
function cdgBytes() {
    const out = Buffer.alloc(24 * 100, 0);
    for (let p = 0; p < 100; p++) out[p * 24] = 0x09;
    return out;
}
async function memphisZipBuffer() {
    const z = new RealJSZip();
    z.file(MEMPHIS_MP3, mp3Bytes());
    z.file(MEMPHIS_CDG, cdgBytes());
    return z.generateAsync({ type: 'nodebuffer' });
}

// The degraded record shape, exactly as the old cleaner left
// it in the live server file: kind and _rel survive, the
// playback fields (source, audioPath, graphicsPath,
// audioEntry, graphicsEntry, dir, path, zipUnverified) are
// gone or emptied.
function degradedZipRecord(over) {
    return Object.assign({
        id: 'lyrx:degraded', lyrxId: '0', artist: '', title: '', genre: '', notes: '',
        kind: 'cdg', origin: 'lyrx', lyrxAlbum: '', lyrxTrack: '', lyrxPath: '',
        lyrxPitchKey: '', durationMs: -1, explicit: false, ostatus: '', mediatype: '',
        missing: false, pathResolved: 'as-is', edited: false,
        source: '', dir: '', path: '', audioPath: '', graphicsPath: '',
        audioEntry: '', graphicsEntry: '', zipUnverified: false,
        _rel: null
    }, over || {});
}

// --- Part 1: the full player in a vm ------------------------------------------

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
        tracks,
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

function loadZipLibInto(sandbox) {
    vm.runInContext(ZIP_NATIVE, sandbox);
    assert.ok(sandbox.zip && sandbox.zip.ZipReader, 'the vendored zip.js provides the zip global');
    return sandbox.zip;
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
    const db = makeDb();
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
        KaraokeDB: db,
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
    return { engine: sandbox.window.__engine, db, sandbox };
}

function fileHandle(name, bytes) {
    return { kind: 'file', name, getFile: async () => bytes };
}
function dirHandle(name, children) {
    return { kind: 'directory', name, values: async function* () { for (const c of children) yield c; } };
}

test('round2 load: a zip record whose source was dropped loads through the zip reader', async () => {
    const { engine, db } = await loadEngine();
    const zipBuf = await memphisZipBuffer();
    engine.setRootHandleForTest(dirHandle('Karaoke', [fileHandle(MEMPHIS_ZIP, zipBuf)]), 'Karaoke');
    // The record as it sits in the player's IndexedDB today:
    // resolved long ago, then degraded on a server round trip.
    await db.putTrack(degradedZipRecord({
        id: 'lyrx:memphis', artist: 'Cohn, Marc', title: 'Walking In Memphis',
        lyrxPath: '/Volumes/TOSHIBA EXT/' + MEMPHIS_ZIP,
        _rel: [MEMPHIS_ZIP]
    }));
    await engine.loadLibraryFromDb();
    const track = engine.state.libraryById.get('lyrx:memphis');
    assert.ok(track, 'the record is in the library');
    assert.strictEqual(track.source, 'zip',
        'the boot load heals the routing from the record\'s own file name');
    const item = { queueId: 'q1', trackId: 'lyrx:memphis', singer: 'DJ Bruce', artist: 'Cohn, Marc', title: 'Walking In Memphis', kind: 'cdg', rotation: 1, paused: false };
    engine.state.queue.state.queue.push(item);
    engine.state.queue.state.nowPlaying = 'q1';
    const ok = await engine.loadTrack(item, true);
    assert.strictEqual(ok, true, 'the track loads and reaches the stage (before the fix it fails: the .cdg file next to the mp3 is missing)');
    assert.ok(!track.missing && !track.corrupted, 'no false mark is left on the track');
});

test('round2 recheck: the Weezer Deflate64 mark clears once the record routes as a zip again', async () => {
    const { engine, db } = await loadEngine();
    const bytes = new Uint8Array(FIXTURE.buffer, FIXTURE.byteOffset, FIXTURE.byteLength);
    engine.setRootHandleForTest(dirHandle('Karaoke', [fileHandle(WEEZER_ZIP, bytes)]), 'Karaoke');
    await db.putTrack(degradedZipRecord({
        id: 'lyrx:weezer', artist: 'Weezer', title: "Say It Ain't So",
        lyrxPath: '/Volumes/TOSHIBA EXT/' + WEEZER_ZIP,
        _rel: [WEEZER_ZIP],
        corrupted: { at: '2026-12-07T00:33:00.000Z', reason: UNSUPPORTED_MSG, kind: 'unsupported-compression' }
    }));
    await engine.loadLibraryFromDb();
    const track = engine.state.libraryById.get('lyrx:weezer');
    assert.ok(track && track.corrupted, 'the mark is on the record before the recheck');
    const ok = await engine.recheckCorruptedTrack(track);
    assert.strictEqual(ok, true, 'the recheck reaches the zip reader and reads the archive through the fallback');
    assert.ok(!track.corrupted, 'the mark is cleared (before the fix the recheck reports the .cdg next to the mp3 as missing and the mark can never clear)');
});

test('round2 adoption: an upsert in the degraded shape is healed as it is adopted', async () => {
    const { engine } = await loadEngine();
    const rec = degradedZipRecord({
        id: 'lyrx:memphis', artist: 'Cohn, Marc', title: 'Walking In Memphis',
        lyrxPath: '/Volumes/TOSHIBA EXT/' + MEMPHIS_ZIP,
        _rel: [MEMPHIS_ZIP],
        serverUpsertedAt: '2026-12-07T14:11:16.000Z'
    });
    await engine.adoptOrDeferLibraryUpserts([rec], 'inbox');
    const track = engine.state.libraryById.get('lyrx:memphis');
    assert.ok(track, 'the record was adopted');
    assert.strictEqual(track.source, 'zip', 'adoption heals the routing, so the adopted record plays');
});

// --- Part 2: the derivation, through the exposed sanitiseTrack -----------------

test('round2 sanitise: the source derivation rules', async () => {
    const { engine } = await loadEngine();
    const s = engine.sync.sanitiseTrack;
    // A zip file name wins over a missing or wrong stored source.
    assert.strictEqual(s(degradedZipRecord({ _rel: [MEMPHIS_ZIP] })).source, 'zip', '_rel tail .zip heals to zip');
    assert.strictEqual(s(degradedZipRecord({ path: MEMPHIS_ZIP })).source, 'zip', 'path .zip heals to zip');
    assert.strictEqual(s(degradedZipRecord({ lyrxPath: '/Volumes/TOSHIBA EXT/' + MEMPHIS_ZIP })).source, 'zip', 'lyrxPath tail .zip heals to zip');
    assert.strictEqual(s(degradedZipRecord({ source: 'file', _rel: [MEMPHIS_ZIP] })).source, 'zip',
        'a .zip file is never a loose pair: the extension corrects a wrong stored source');
    // A loose pair with its source dropped heals to file.
    assert.strictEqual(s(degradedZipRecord({ _rel: ['Pairs', MEMPHIS_MP3] })).source, 'file', '_rel tail .mp3 heals to file');
    // Healthy records are untouched.
    assert.strictEqual(s(degradedZipRecord({ source: 'zip', _rel: [MEMPHIS_ZIP] })).source, 'zip');
    assert.strictEqual(s(degradedZipRecord({ source: 'file', _rel: ['Pairs', MEMPHIS_MP3] })).source, 'file');
    // No usable file name: the stored source stands as-is.
    assert.strictEqual(s(degradedZipRecord({})).source, '', 'nothing to derive from, nothing invented');
});

// --- Part 3: the server cleaner heals the same way ------------------------------

test('round2 cleaner: the server library file heals a degraded zip record on the round trip', async () => {
    const srv = await startServer({});
    try {
        const token = await srv.login();
        let r = await srv.request('POST', '/api/setup/venue', { name: 'Round2 Venue' }, { token });
        assert.equal(r.status, 200, 'venue setup: ' + r.text);
        const venueId = r.json.venue.id;
        const vp = (s) => `/api/admin/venues/${encodeURIComponent(venueId)}/${s}`;
        const degraded = degradedZipRecord({
            id: 'lyrx:memphis', artist: 'Cohn, Marc', title: 'Walking In Memphis',
            lyrxPath: '/Volumes/TOSHIBA EXT/' + MEMPHIS_ZIP,
            _rel: [MEMPHIS_ZIP]
        });
        r = await srv.request('POST', vp('player-backup'), {
            chunk: 0, totalChunks: 1, libraryVersion: 1, library: [degraded]
        }, { token });
        assert.equal(r.status, 200, 'backup upload: ' + r.text);
        r = await srv.request('GET', vp('player-backup'), undefined, { token });
        assert.equal(r.status, 200);
        const back = r.json.library.find(t => t.id === 'lyrx:memphis');
        assert.ok(back, 'the record round-tripped');
        assert.strictEqual(back.source, 'zip',
            'the stored file no longer carries the degraded shape: source is re-derived from the file name');
    } finally {
        await srv.stop();
    }
});

// --- Part 4: the 401 recovery in lib/serverlink.js ------------------------------

function linkHarness(opts) {
    const o = Object.assign({ token: 'old-token', refresh: null, validTokens: ['new-token'] }, opts || {});
    const calls = [];
    const state = { token: o.token, unauthorized: 0, setTokens: [] };
    global.fetch = async (url, init) => {
        const auth = (init && init.headers && init.headers.Authorization) || '';
        const tok = auth.replace(/^Bearer /, '');
        calls.push({ url, tok });
        const okStatus = o.validTokens.includes(tok) ? 200 : 401;
        return { status: okStatus, json: async () => (okStatus === 200 ? { success: true } : { error: 'Admin login required' }) };
    };
    const link = ServerLink.create({
        venueId: 'v1',
        getToken: () => state.token,
        setToken: (t) => { state.setTokens.push(t); state.token = t; },
        onStatus: () => {},
        onUnauthorized: () => { state.unauthorized++; },
        getSyncBody: () => null,
        onInbox: async () => ({ requestIds: [], commandIds: [] }),
        refreshToken: o.refresh
    });
    return { link, calls, state };
}

test('401 recovery: a dead token is refreshed from the dashboard and the request retried once', async () => {
    const h = linkHarness({ refresh: async () => 'new-token' });
    const res = await h.link.adminFetch('/api/admin/venues/v1/library-search?q=x', { method: 'GET' });
    assert.strictEqual(res.status, 200, 'the retried request succeeds');
    assert.strictEqual(h.calls.length, 2, 'exactly one retry');
    assert.strictEqual(h.calls[0].tok, 'old-token');
    assert.strictEqual(h.calls[1].tok, 'new-token', 'the retry carries the refreshed token');
    assert.strictEqual(h.state.unauthorized, 0, 'the login form is never triggered');
});

test('401 recovery: the write-through (pushTrack) recovers the same way', async () => {
    const h = linkHarness({ refresh: async () => 'new-token' });
    const res = await h.link.pushTrack({ id: 'lyrx:memphis' });
    assert.deepStrictEqual(res, { ok: true, created: false }, 'the write-through lands after the refresh');
    assert.strictEqual(h.state.unauthorized, 0);
});

test('401 recovery: no fresh token available still surfaces the 401 exactly once', async () => {
    const h = linkHarness({ refresh: async () => null });
    const res = await h.link.adminFetch('/api/admin/venues/v1/player-inbox', { method: 'GET' });
    assert.strictEqual(res.status, 401);
    assert.strictEqual(h.calls.length, 1, 'no retry without a new token');
    assert.strictEqual(h.state.unauthorized, 1, 'onUnauthorized fires, as before');
});

test('401 recovery: the dashboard handing back the same dead token does not loop', async () => {
    const h = linkHarness({ refresh: async () => 'old-token' });
    const res = await h.link.adminFetch('/api/admin/venues/v1/player-inbox', { method: 'GET' });
    assert.strictEqual(res.status, 401);
    assert.strictEqual(h.calls.length, 1, 'the same token is not retried');
    assert.strictEqual(h.state.unauthorized, 1);
});

test('401 recovery: a refreshed token the server still rejects surfaces the 401 after one retry', async () => {
    const h = linkHarness({ refresh: async () => 'other-dead-token' });
    const res = await h.link.adminFetch('/api/admin/venues/v1/player-inbox', { method: 'GET' });
    assert.strictEqual(res.status, 401);
    assert.strictEqual(h.calls.length, 2, 'one retry, no loop');
    assert.strictEqual(h.state.unauthorized, 1);
});

test('401 recovery: without a refresh hook the behaviour is unchanged', async () => {
    const h = linkHarness({ refresh: null });
    const res = await h.link.adminFetch('/api/admin/venues/v1/player-inbox', { method: 'GET' });
    assert.strictEqual(res.status, 401);
    assert.strictEqual(h.calls.length, 1);
    assert.strictEqual(h.state.unauthorized, 1);
});
