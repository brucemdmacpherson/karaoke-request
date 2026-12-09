// Tests for the catalog push stage hold (Dec 8, 2026,
// v3.9.92): the player's full-catalog push (~36 MB build +
// chunked upload for a 373k library) is held while a karaoke
// track is on stage, with diagnostics lines, and flushed as one
// push carrying the latest catalog when the stage clears. The
// live failure: during the Dec 8, 2026 show a catalog push that
// started in a stage-clear window ran into the next song (the
// server's player-catalog.json landed 8:53:04 PM, half a minute
// into the following track, set off by the previous track's end
// saving the next track's BPM/key analysis) and the song
// stuttered with the host touching nothing. The v3.9.52 gate
// deferred the push while a song sounded but was silent and
// stateless; this pins the explicit hold: deferral + flush log
// lines in the style of the library-upsert deferral, coalescing
// of changes that arrive under the hold, synced-version
// bookkeeping that only advances on a real push, and a held
// push surviving a link cycle.
//
// Loads the real player in a vm like
// tests/defer-push-while-playing.test.js, with the real load
// log so the diagnostics lines can be read back.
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
const LoadLog = require(path.join(ROOT, 'public', 'player', 'lib', 'loadlog.js'));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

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

// The load log lib resolves localStorage in this realm (it is
// required here, not inside the vm), so the stub has to live on
// the Node global as well as in the sandbox (the same pattern
// as tests/playback-deferral.test.js). Entries accumulate
// across the engines in this file; tests slice from a base
// offset taken after their own setup.
const store = new Map();
const localStorageStub = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); }
};
global.localStorage = localStorageStub;

class FakeAudioContext {
    constructor() { this.state = 'running'; this.currentTime = 0; this.destination = {}; }
    resume() { return Promise.resolve(); }
    createGain() { return { gain: { value: 1 }, connect: () => {}, disconnect: () => {} }; }
    createAnalyser() { return { fftSize: 2048, connect: () => {}, disconnect: () => {}, getByteTimeDomainData: () => {} }; }
    createBufferSource() {
        // Buffered playback (Dec 9, 2026): the karaoke path
        // plays through a plain buffer source.
        return { buffer: null, onended: null, connect: () => {}, disconnect: () => {}, start: () => {}, stop: () => {} };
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
        localStorage: localStorageStub,
        requestAnimationFrame: () => 0,
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout, clearTimeout,
        URL, Blob, File, TextDecoder, TextEncoder, URLSearchParams,
        performance,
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
        KaraokeLoadLog: LoadLog,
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
    let code = fs.readFileSync(path.join(ROOT, 'public', 'player', 'app.js'), 'utf8');
    const importRe = /^import \{[^}]*\} from '\.\/vendor\/soundtouch\.js';$/m;
    assert.ok(importRe.test(code), 'expected the soundtouch import line in app.js');
    code = code.replace(importRe,
        'class SoundTouch { constructor() { this.pitchSemitones = 0; } }\n' +
        'class SimpleFilter { constructor(source, soundTouch, onEnd) { this.source = source; this.soundTouch = soundTouch; this.onEnd = onEnd || null; this.sourcePosition = 0; } }\n' +
        'class WebAudioBufferSource { constructor(buffer) { this.buffer = buffer; } }\n' +
        'function getWebAudioNode(ctx, filter) { return { connect: function () {}, disconnect: function () {} }; }');
    vm.runInContext(code, sandbox);
    const t0 = Date.now();
    while (!sandbox.window.__engine) {
        if (Date.now() - t0 > 10000) throw new Error('player init() never exposed window.__engine');
        await sleep(50);
    }
    const engine = sandbox.window.__engine;
    engine.__logEntries = () => LoadLog.entries();
    engine.__logSince = (n) => LoadLog.entries().slice(n);
    return engine;
}

async function makeZip() {
    const zip = new RealJSZip();
    zip.file('Artist - Title.mp3', crypto.randomBytes(64 * 1024));
    const cdg = Buffer.alloc(32 * 1024);
    for (let i = 0; i < cdg.length; i++) cdg[i] = i & 0xff;
    zip.file('Artist - Title.cdg', cdg);
    return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

async function seedPlayingSong(engine) {
    const zipBuf = await makeZip();
    const zipFile = { kind: 'file', name: 'Artist - Title.zip', getFile: async () => zipBuf };
    const folder = { kind: 'directory', name: 'Karaoke', values: async function* () { yield zipFile; } };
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
    await engine.loadTrack(item, true);
    assert.strictEqual(engine.state.playing, true, 'track playing');
}

function clearStage(engine) {
    engine.state.playing = false;
    engine.state.current = null;
    engine.state.loadingQueueId = null;
}

function stopLink(engine) {
    try { if (engine.state.link) engine.state.link.stop(); } catch (e) {}
}

function events(entries, name) {
    return entries.filter(e => e.event === name);
}

test('a catalog change during playback starts no push, logs the deferral once, and moves no bookkeeping', async () => {
    const engine = await loadEngine();
    try {
        await seedPlayingSong(engine);
        const base = engine.__logEntries().length;
        const syncedBefore = engine.state.catalogSyncedVersion;
        engine.bumpCatalogVersion();
        assert.strictEqual(engine.catalogForPush(), null, 'no catalog payload while a song plays');
        assert.strictEqual(engine.catalogForPush(), null, 'still no payload on the next poll');
        const logged = events(engine.__logSince(base), 'catalog push deferred');
        assert.strictEqual(logged.length, 1, 'one deferral line for the hold, not one per poll');
        assert.ok(logged[0].detail.includes('version ' + engine.state.catalogVersion),
            'the deferral names the held version: ' + logged[0].detail);
        assert.ok(logged[0].detail.includes('held until the song ends'),
            'the deferral says the push waits for the song: ' + logged[0].detail);
        assert.strictEqual(engine.state.catalogSyncedVersion, syncedBefore,
            'synced version does not advance while the push is held');
    } finally {
        stopLink(engine);
    }
});

test('changes during one song coalesce: one flush on stage clear carrying the latest version', async () => {
    const engine = await loadEngine();
    try {
        await seedPlayingSong(engine);
        const base = engine.__logEntries().length;
        engine.bumpCatalogVersion();
        assert.strictEqual(engine.catalogForPush(), null, 'first change held');
        engine.bumpCatalogVersion();
        assert.strictEqual(engine.catalogForPush(), null, 'second change held too');
        const heldVersion = engine.state.catalogVersion;
        clearStage(engine);
        const payload = engine.catalogForPush();
        assert.ok(payload, 'the flush goes out once the stage is clear');
        assert.strictEqual(payload.version, heldVersion, 'the single flush carries the latest version');
        assert.ok(Array.isArray(payload.catalog), 'the flush carries the rebuilt catalog');
        const flushed = events(engine.__logSince(base), 'catalog push flush');
        assert.strictEqual(flushed.length, 1, 'exactly one flush line for the coalesced push');
        assert.ok(flushed[0].detail.includes('version ' + heldVersion),
            'the flush names the released version: ' + flushed[0].detail);
        // What the link's onCatalogPushed does once the upload lands:
        engine.state.catalogSyncedVersion = payload.version;
        assert.strictEqual(engine.catalogForPush(), null, 'nothing left owed after the push lands');
    } finally {
        stopLink(engine);
    }
});

test('a held push is not lost when the link cycles: it still flushes on the next clear-stage consult', async () => {
    const engine = await loadEngine();
    try {
        await seedPlayingSong(engine);
        engine.bumpCatalogVersion();
        assert.strictEqual(engine.catalogForPush(), null, 'change held during the song');
        const heldVersion = engine.state.catalogVersion;
        stopLink(engine); // the link goes away mid-hold (restart, re-login, tab cycle)
        clearStage(engine);
        const payload = engine.catalogForPush();
        assert.ok(payload, 'the owed catalog still goes out after the link cycle');
        assert.strictEqual(payload.version, heldVersion, 'and it is the version that was held');
    } finally {
        stopLink(engine);
    }
});

test('a catalog change with a clear stage pushes at once, with no deferral logged', async () => {
    const engine = await loadEngine();
    try {
        const base = engine.__logEntries().length;
        engine.bumpCatalogVersion();
        const payload = engine.catalogForPush();
        assert.ok(payload, 'payload available immediately on a clear stage');
        assert.strictEqual(payload.version, engine.state.catalogVersion);
        assert.strictEqual(events(engine.__logSince(base), 'catalog push deferred').length, 0,
            'no deferral line when nothing was held');
    } finally {
        stopLink(engine);
    }
});

test('a track load in flight holds the push too: the load window is part of the stage', async () => {
    const engine = await loadEngine();
    try {
        const base = engine.__logEntries().length;
        engine.state.loadingQueueId = 'q-load';
        engine.bumpCatalogVersion();
        assert.strictEqual(engine.catalogForPush(), null, 'no push starts into a load window');
        assert.strictEqual(events(engine.__logSince(base), 'catalog push deferred').length, 1,
            'the load-window hold is logged like a playing hold');
        engine.state.loadingQueueId = null;
        assert.ok(engine.catalogForPush(), 'the push goes once the load window closes');
    } finally {
        stopLink(engine);
    }
});
