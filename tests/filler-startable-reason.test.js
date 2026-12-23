// Tests for the Dec 8, 2026 Flowers fix (3 of 3): the
// filler-not-startable log lines name the specific condition
// that failed. On Dec 8, 2026 the Spotify filler refused to
// start at 9:38 and 9:43 PM and both log lines bundled three
// causes into one sentence ("auto music off, the configured
// source is not ready, or a load is in flight"), so the
// failure could not be diagnosed from the log alone. The
// startable check now has a single source of truth,
// fillerStartBlocker, which returns '' when the filler looks
// startable or the one failed condition as a phrase; the two
// boolean gates are that phrase read as a yes/no, and both
// bundled log lines (the silence onset skip and the silence
// cutover gate) print the phrase. No behavior change: every
// gate outcome is pinned against the phrase here.
//
// Loads the real player in a vm (the
// tests/filler-load-gate.test.js pattern) and walks the
// blocker through each condition by driving the real state.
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
const APP_JS = fs.readFileSync(path.join(ROOT, 'public', 'player', 'app.js'), 'utf8');

const lsStore = new Map();
const localStorageStub = {
    getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
    setItem: (k, v) => { lsStore.set(k, String(v)); },
    removeItem: (k) => { lsStore.delete(k); }
};
global.localStorage = localStorageStub;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function waitFor(fn, what, timeoutMs) {
    const t0 = Date.now();
    while (!fn()) {
        if (Date.now() - t0 > (timeoutMs || 8000)) throw new Error('timed out waiting for ' + what);
        await sleep(25);
    }
}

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
    createBufferSource() {
        return { buffer: null, onended: null, connect: () => {}, disconnect: () => {}, start: () => {}, stop: () => {} };
    }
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
        localStorage: localStorageStub,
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

async function attachFillerWithSong(engine) {
    const mp3 = new Blob([crypto.randomBytes(32 * 1024)], { type: 'audio/mpeg' });
    mp3.name = 'Filler Song.mp3';
    const fileHandle = { kind: 'file', name: 'Filler Song.mp3', getFile: async () => mp3 };
    const folder = { kind: 'directory', name: 'Filler', values: async function* () { yield fileHandle; } };
    engine.setFillerFolderHandleForTest(folder, 'Filler');
    await waitFor(() => engine.getFillerFiles().length === 1, 'the filler folder enumeration');
}

test('the blocker names each condition, and the boolean gates agree with it', async () => {
    const engine = await loadEngine();
    const blocker = engine.fillerStartBlocker;
    assert.strictEqual(typeof blocker, 'function', 'the blocker is exposed for tests');
    // Boot state: Auto start loads unchecked (the standing
    // rule), so the first blocker is auto music itself.
    assert.strictEqual(blocker(false), 'auto music is off');
    assert.strictEqual(blocker(true), 'auto music is off');
    assert.strictEqual(engine.fillerLooksStartable(), false);
    assert.strictEqual(engine.fillerStartableAtTrackEnd(), false);
    // Auto music on, local source (the default), no folder:
    // the missing folder is the named blocker.
    await engine.saveSetting('autoMusic', true);
    assert.strictEqual(blocker(false), 'no filler folder is attached');
    assert.strictEqual(engine.fillerLooksStartable(), false);
    // A load in flight outranks the folder state, in both
    // variants (it is what the Dec 8 line could not separate).
    engine.state.loadingQueueId = 'qX';
    assert.strictEqual(blocker(false), 'a load is in flight');
    assert.strictEqual(blocker(true), 'a load is in flight');
    engine.state.loadingQueueId = null;
    // The stop latch blocks the plain check but NOT the
    // track-end variant (the onset replaces the track end,
    // where the latch clears): the two phrases must differ.
    engine.state.fillerStopLatch = true;
    assert.strictEqual(blocker(false), 'the host stopped the filler in this gap (stop latch)');
    assert.strictEqual(blocker(true), 'no filler folder is attached');
    assert.strictEqual(engine.fillerLooksStartable(), false);
    assert.strictEqual(engine.fillerStartableAtTrackEnd(), false);
    engine.state.fillerStopLatch = false;
    // Folder attached: startable, both variants, phrase empty.
    await attachFillerWithSong(engine);
    assert.strictEqual(blocker(false), '');
    assert.strictEqual(blocker(true), '');
    assert.strictEqual(engine.fillerLooksStartable(), true);
    assert.strictEqual(engine.fillerStartableAtTrackEnd(), true);
});

test('the Spotify branch names not-linked and not-Premium separately', async () => {
    const engine = await loadEngine();
    const blocker = engine.fillerStartBlocker;
    await engine.saveSetting('autoMusic', true);
    await engine.saveSetting('fillerSource', 'spotify');
    assert.strictEqual(blocker(false), 'Spotify is not linked');
    engine.spotify.setTokensForTest({ access_token: 'x', refresh_token: 'y' });
    // v3.9.120: the two blocking plan states have separate
    // phrases (the old single "Premium is not confirmed"
    // lumped them). No profile at all: the read failed.
    assert.strictEqual(blocker(false), 'the Spotify profile could not be read');
    assert.strictEqual(engine.fillerLooksStartable(), false);
    // An explicitly reported free plan blocks as free.
    engine.spotify.setProfileForTest({ product: 'free' });
    assert.strictEqual(blocker(false), 'Spotify reports the linked account as free (playback needs Premium)');
    assert.strictEqual(engine.fillerLooksStartable(), false);
    // A profile with no plan reported (Spotify's February
    // 2026 Development Mode shape) is NOT free and does not
    // block: the playback SDK judges it.
    engine.spotify.setProfileForTest({ displayName: 'Bruce', email: '', product: '' });
    assert.strictEqual(blocker(false), '');
    assert.strictEqual(engine.fillerLooksStartable(), true);
    engine.spotify.setProfileForTest({ product: 'premium' });
    assert.strictEqual(blocker(false), '');
    assert.strictEqual(engine.fillerLooksStartable(), true);
});

test('both bundled log lines now print the specific blocker (source wiring)', () => {
    assert.ok(APP_JS.includes("'reason=filler does not look startable at the track end: ' + fillerStartBlocker(true)"),
        'the silence onset skip line names the blocker');
    assert.ok(APP_JS.includes("'reason=silence cutover gate: filler does not look startable: ' + fillerStartBlocker(false)"),
        'the silence cutover gate line names the blocker');
    assert.ok(!APP_JS.includes('look startable (auto music off'),
        'neither log line prints the old bundled cause list any more');
});
