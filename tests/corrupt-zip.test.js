// Tests for the v3.9.57 corrupted-zip marking (Bruce, Dec 5
// 2026): "if during load, a file is found to have a corrupted
// zip, it gets marked as corrupted in the track picker."
//
// The determination is deliberately narrow: only a zip-parse
// failure (JSZip.loadAsync rejects the file) or an inflate
// failure (an entry's async() read fails: bad structure, CRC
// errors, truncated data) marks a track. A file missing from
// the drive, a zip with no mp3+cdg pair inside, and audio the
// decoder rejects are NOT corruption. The mark persists on
// the library record ({at, reason}), rides sanitiseTrack into
// IndexedDB, the library backup and the catalog push, shows
// in the pickers (dashboard accept picker via the
// library-search row, the player's change-file dialog and
// library browser), and never deletes, hides, or blocks the
// track. Prefetch (buildWarmCache) makes the same
// determination and skips tracks already marked.
//
// Part 1 drives the real player in a vm (the
// tests/silence-end-window.test.js pattern). Part 2 extracts
// buildWarmCache / markTrackCorrupted / sanitiseTrack (the
// tests/filler-no-advance.test.js pattern). Part 3 is static
// checks on the picker surfaces.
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
const APP_JS = fs.readFileSync(path.join(ROOT, 'public', 'player', 'app.js'), 'utf8');
const SERVER_JS = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const ADMIN_HTML = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
const PICKERUI_JS = fs.readFileSync(path.join(ROOT, 'public', 'player', 'lib', 'pickerui.js'), 'utf8');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// --- Part 1: the full player in a vm ------------------------------------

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
    async decodeAudioData() { return { duration: 180, sampleRate: 44100, numberOfChannels: 2 }; }
}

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
    const sandbox = {
        console,
        document: documentStub,
        location: { search: '?venue=v1', href: 'http://localhost/player/?venue=v1', hash: '' },
        sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
        localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
        requestAnimationFrame: () => 0,
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout, clearTimeout,
        URL, Blob, File, TextDecoder, TextEncoder, URLSearchParams,
        performance: { now: () => Date.now() },
        navigator: {},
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
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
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

function seedTrack(engine, fileHandle) {
    const folder = { kind: 'directory', name: 'Karaoke', values: async function* () { yield fileHandle; } };
    engine.setRootHandleForTest(folder, 'Karaoke');
    const track = {
        id: 't1', kind: 'cdg', source: 'zip',
        _rel: ['Artist - Title.zip'],
        artist: 'Test Artist', title: 'Test Title',
        audioEntry: 'Artist - Title.mp3', graphicsEntry: 'Artist - Title.cdg'
    };
    engine.state.libraryById.set('t1', track);
    engine.state.library = [track];
    const item = { queueId: 'q1', trackId: 't1', singer: 'Bruce', artist: 'Test Artist', title: 'Test Title', kind: 'cdg', rotation: 1, paused: false };
    engine.state.queue.state.queue.push(item);
    engine.state.queue.state.nowPlaying = 'q1';
    return item;
}

test('a load that finds a corrupt zip marks the track corrupted, not missing', async () => {
    const engine = await loadEngine();
    const garbage = crypto.randomBytes(8192);
    const handle = { kind: 'file', name: 'Artist - Title.zip', getFile: async () => garbage };
    const item = seedTrack(engine, handle);
    const ok = await engine.loadTrack(item, true);
    assert.strictEqual(ok, false, 'the corrupt track cannot play');
    const track = engine.state.libraryById.get('t1');
    assert.ok(track.corrupted, 'the track is marked corrupted');
    assert.ok(typeof track.corrupted.at === 'string' && track.corrupted.at.length > 0, 'the mark carries when it happened');
    assert.ok(typeof track.corrupted.reason === 'string' && track.corrupted.reason.length > 0, 'the mark carries why');
    assert.ok(!track.missing, 'a corrupt zip is NOT marked missing (it stays in the library, pickable)');
});

test('a load whose file is missing from the drive does NOT mark the track corrupted', async () => {
    const engine = await loadEngine();
    const other = { kind: 'file', name: 'Other Song.zip', getFile: async () => crypto.randomBytes(16) };
    const item = seedTrack(engine, other);
    const ok = await engine.loadTrack(item, true);
    assert.strictEqual(ok, false, 'the missing track cannot play');
    const track = engine.state.libraryById.get('t1');
    assert.ok(!track.corrupted, 'a missing file is not corruption');
    assert.ok(!track.missing, 'this path does not mark missing either');
});

// --- Part 2: extracted buildWarmCache / markTrackCorrupted ---------------

function extractFn(src, name, isAsync) {
    const re = new RegExp((isAsync ? 'async function ' : 'function ') + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\}');
    const m = src.match(re);
    assert.ok(m, 'expected to find ' + name + ' in app.js');
    return m[0];
}

function makeWarmEngine(opts) {
    const o = Object.assign({ jszip: null, file: {}, fileNull: false }, opts || {});
    const putTracks = [];
    const logs = [];
    let fileCalls = 0;
    const sandbox = {
        console,
        // v3.9.82: openZipArchive / buildWarmCache bound their
        // drive reads through raceReadTimeout, which needs the
        // timers in scope.
        setTimeout, clearTimeout,
        // The read bound the extracted raceReadTimeout reads;
        // a test can shrink it to prove a hang fails fast.
        DRIVE_READ_TIMEOUT_MS: o.timeoutMs || 30000,
        JSZip: o.jszip,
        Files: require(path.join(ROOT, 'public', 'player', 'lib', 'files.js')),
        ResolveLib: { findZipPairForTrack: () => null, zipPairMatchesTrack: () => false },
        DB: { putTrack: async (t) => { putTracks.push(t); } },
        fileForTrack: async () => { fileCalls++; return o.fileNull ? null : o.file; },
        siblingFile: async () => null,
        // buildWarmCache now schedules the tempo/key analysis
        // pass (maybeAnalyseTrack) after a decode; the pass is
        // irrelevant to the corruption determinations here and
        // is stubbed out like the other environment pieces.
        maybeAnalyseTrack: () => {},
        // markTrackCorrupted now also writes the mark through
        // to the server library file (one server library file);
        // the write-through is covered by
        // tests/one-server-library.test.js and stubbed here.
        pushTrackToServer: () => {},
        // v3.9.60: buildWarmCache paces its phases while a
        // karaoke track is on stage; nothing is on stage in
        // this engine, so the pacing is a no-op here.
        karaokeBusy: () => false,
        ensureAudio: () => {},
        audioCtx: { decodeAudioData: async () => ({ duration: 1, sampleRate: 44100, numberOfChannels: 2 }) },
        bumpCatalogVersion: () => {},
        markBackupDirty: () => {},
        loadLog: (ev, detail) => { logs.push(ev + '|' + (detail || '')); }
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    const src = [
        // v3.9.57 merge: sanitiseTrack now also carries the
        // per-track sync offset (PR #87), which runs through
        // clampSyncMs; extract it too, with SyncLib absent so
        // its inline fallback clamp is what runs here.
        'const SyncLib = window.KaraokeSync || null;',
        // The trailing-silence onset work: buildWarmCache now
        // ends with noteAudioEnd (the prefetch computes the
        // audio end into the cache). Extract it too, with
        // AudioEndLib absent so it is the no-op it is in any
        // environment without the lib; the fake decoded buffer
        // here carries no channel data in any case.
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
        // markTrackCorrupted now classifies the error through
        // zipErrorKind (the unsupported-compression verdict);
        // extract it too or the mark call throws in this engine.
        extractFn(APP_JS, 'zipErrorKind', false),
        extractFn(APP_JS, 'markTrackCorrupted', true),
        extractFn(APP_JS, 'noteAudioEnd', false),
        // The stall-log enrichment: buildWarmCache now also
        // ends with noteAudioStart (the music-start marker
        // rides the prefetch like the audio end). Extract it
        // too; with AudioEndLib absent it is the same no-op
        // noteAudioEnd is here.
        extractFn(APP_JS, 'noteAudioStart', false),
        // buildWarmCache opens zips through openZipArchive
        // (the Deflate64 fallback helper); extract it and its
        // loader too. This engine provides no window.zip, so
        // the fallback is unavailable here and an
        // unsupported-compression error would rethrow as-is;
        // no case below produces one.
        // v3.9.82: both now bound their drive reads through
        // raceReadTimeout; extract the helper too.
        extractFn(APP_JS, 'raceReadTimeout', false),
        extractFn(APP_JS, 'loadZipJsFallback', false),
        extractFn(APP_JS, 'openZipArchive', true),
        extractFn(APP_JS, 'buildWarmCache', true),
        'this.__warm = buildWarmCache; this.__san = sanitiseTrack;'
    ].join('\n');
    vm.runInContext(src, sandbox);
    return { warm: (t) => sandbox.__warm(t), san: (r) => sandbox.__san(r), putTracks, logs, fileCalls: () => fileCalls };
}

function warmTrack() {
    return { id: 't1', kind: 'cdg', source: 'zip', artist: 'A', title: 'T', audioEntry: 'a.mp3', graphicsEntry: 'a.cdg', missing: false };
}

test('prefetch: a zip that cannot be opened marks the track corrupted and yields no cache', async () => {
    const e = makeWarmEngine({ jszip: { loadAsync: async () => { throw new Error("Can't find end of central directory"); } } });
    const track = warmTrack();
    assert.strictEqual(await e.warm(track), null, 'no cache from a corrupt zip');
    assert.ok(track.corrupted, 'the track is marked corrupted');
    assert.ok(track.corrupted.reason.includes('central directory'), 'the reason is the zip error');
    assert.strictEqual(e.putTracks.length, 1, 'the mark was persisted');
    assert.ok(e.putTracks[0].corrupted, 'the persisted record carries the flag');
    assert.ok(!track.missing, 'not marked missing');
});

test('prefetch: a zip entry that cannot be inflated marks the track corrupted', async () => {
    const entry = (name) => ({ name, async: async () => { throw new Error('Bad CRC'); } });
    const e = makeWarmEngine({
        jszip: { loadAsync: async () => ({ files: { 'a.mp3': {}, 'a.cdg': {} }, file: (n) => entry(n) }) }
    });
    const track = warmTrack();
    assert.strictEqual(await e.warm(track), null, 'no cache when an entry will not inflate');
    assert.ok(track.corrupted, 'the track is marked corrupted');
    assert.ok(track.corrupted.reason.includes('Bad CRC'), 'the reason is the inflate error');
});

test('prefetch: a zip read that never settles times out and does NOT mark the track corrupted', async () => {
    // v3.9.82: the Dec 7 2026 hang shape at the prefetch
    // layer: the archive read never resolves and never
    // rejects. The bound must settle the prefetch (no cache),
    // log the timeout, and leave the track UNMARKED: the
    // drive stopping is not corruption.
    const e = makeWarmEngine({
        jszip: { loadAsync: () => new Promise(() => {}) },
        timeoutMs: 60
    });
    const track = warmTrack();
    assert.strictEqual(await e.warm(track), null, 'no cache from a read that never settles');
    assert.ok(!track.corrupted, 'a drive timeout must not brand the track corrupted');
    assert.strictEqual(e.putTracks.length, 0, 'nothing was persisted (no mark written)');
    assert.ok(e.logs.some(l => l.startsWith('drive read timeout|')), 'the timeout is in the load log');
});

test('prefetch: a missing file does NOT mark the track corrupted', async () => {
    const e = makeWarmEngine({ fileNull: true, jszip: { loadAsync: async () => { throw new Error('must not be called'); } } });
    const track = warmTrack();
    assert.strictEqual(await e.warm(track), null, 'no cache for a missing file');
    assert.ok(!track.corrupted, 'a missing file is not corruption');
    assert.strictEqual(e.putTracks.length, 0, 'nothing was persisted');
});

test('prefetch: a track already marked corrupted is skipped without a drive read', async () => {
    const e = makeWarmEngine({ jszip: { loadAsync: async () => { throw new Error('must not be called'); } } });
    const track = warmTrack();
    track.corrupted = { at: '2026-12-05T00:00:00.000Z', reason: 'earlier failure' };
    assert.strictEqual(await e.warm(track), null, 'no cache for a corrupted track');
    assert.strictEqual(e.fileCalls(), 0, 'the file was never read');
    assert.ok(e.logs.some(l => l.startsWith('prefetch skipped')), 'the skip is logged to diagnostics');
});

test('prefetch: a healthy zip builds a cache and is not marked', async () => {
    const z = new RealJSZip();
    z.file('a.mp3', crypto.randomBytes(1024));
    z.file('a.cdg', crypto.randomBytes(1024));
    const buf = await z.generateAsync({ type: 'nodebuffer' });
    const e = makeWarmEngine({ jszip: RealJSZip, file: buf });
    const track = warmTrack();
    const cache = await e.warm(track);
    assert.ok(cache && cache.trackId === 't1', 'the cache was built');
    assert.ok(!track.corrupted, 'a healthy zip is not marked');
});

test('the corrupted flag survives the library serialize path (sanitiseTrack)', async () => {
    const e = makeWarmEngine({});
    const out = e.san({ id: 't1', artist: 'A', corrupted: { at: '2026-12-05T00:00:00.000Z', reason: 'Bad CRC' }, _hay: 'search index' });
    assert.deepStrictEqual(out.corrupted, { at: '2026-12-05T00:00:00.000Z', reason: 'Bad CRC' },
        'the flag rides the record into IndexedDB, the backup and the catalog push');
    assert.strictEqual(out._hay, undefined, 'the search index is still stripped');
});

// --- Part 3: the picker surfaces ------------------------------------------

test('picker surfaces carry the corrupted marker', async () => {
    assert.ok(SERVER_JS.includes('corrupted: !!t.corrupted'), 'the library-search row carries the flag to the dashboard picker');
    assert.ok(SERVER_JS.includes('corruptedReason'), 'the row carries the reason for the badge tooltip');
    // Phase 4: both pickers render through the shared
    // component (lib/pickerui.js); the badge lives there.
    assert.ok(PICKERUI_JS.includes("badge.unsupported ? 'Unsupported' : 'Corrupted'") && ADMIN_HTML.includes('KaraokePickerUi.rowsHtml'),
        'the dashboard accept picker renders a Corrupted badge (via the shared component)');
    assert.ok(APP_JS.includes("track.corrupted.kind === 'unsupported-compression' ? ' (unsupported compression)' : ' (corrupted zip)'"),
        'the library browser suffixes the row with the mark verdict: (unsupported compression) for that kind, (corrupted zip) otherwise (the change-file dialog uses the badge, below)');
    assert.ok(PICKERUI_JS.includes('class="corrupt-badge"') && PICKERUI_JS.includes("'Corrupted'"),
        'the player change-file dialog shows the dashboard-style Corrupted badge (Dec 5, 2026 layout copy; rendered by the shared component since Phase 4)');
    assert.ok(APP_JS.includes("Marked corrupted in the library."), 'the load path reports the mark in the status line');
    assert.ok(APP_JS.includes("is marked corrupted'"), 'the prefetch skip explains itself in the diagnostics log');
});
