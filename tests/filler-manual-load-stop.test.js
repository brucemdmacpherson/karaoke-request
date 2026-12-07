// Tests for the Dec 7, 2026 filler cue fix, released by Bruce
// after being held: cueing or loading a karaoke track stops the
// filler, whichever entry point loads it. Every queue and
// dashboard load funnels through loadTrack, whose commit point
// stops the filler (tests/filler-cue-stop-timing.test.js), but
// loadManualFiles (the player's file picker and drag-and-drop:
// loose files with no library entry) called finishLoad
// directly and never stopped anything, so the local filler
// deck kept sounding on its own audio path under the dropped
// track and Spotify filler kept playing under it too. The
// manual load now runs the same commit-point stop (preload
// cancel, start-generation bump, fadeOutFiller over
// PLAY_FADE_MS, the explicit-host-start track-load fade) once
// its files are decoded, so a pick that fails to decode leaves
// the filler playing. The player runs whole in a vm (the
// tests/filler-cue-stop-timing.test.js pattern).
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

// Node's URL.createObjectURL only accepts real Blobs; the
// manual-load path hands it the host's picked file objects, so
// the sandbox URL mints throwaway blob URLs instead.
let blobSeq = 0;
class TestURL extends URL {}
TestURL.createObjectURL = () => 'blob:test-' + (++blobSeq);
TestURL.revokeObjectURL = () => {};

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
        URL: TestURL, Blob, File, TextDecoder, TextEncoder, URLSearchParams,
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

async function attachFillerWithSong(engine) {
    const mp3 = new Blob([crypto.randomBytes(32 * 1024)], { type: 'audio/mpeg' });
    mp3.name = 'Filler Song.mp3';
    const fileHandle = { kind: 'file', name: 'Filler Song.mp3', getFile: async () => mp3 };
    const folder = { kind: 'directory', name: 'Filler', values: async function* () { yield fileHandle; } };
    engine.setFillerFolderHandleForTest(folder, 'Filler');
    await waitFor(() => engine.getFillerFiles().length === 1, 'the filler folder enumeration');
}

function manualPair() {
    const mp3Buf = new Uint8Array(64 * 1024).buffer;
    const cdgBuf = new Uint8Array(32 * 1024).buffer;
    return [
        { name: 'Dropped Song.mp3', arrayBuffer: async () => mp3Buf },
        { name: 'Dropped Song.cdg', arrayBuffer: async () => cdgBuf }
    ];
}

test('manual load during local filler: the deck stops and the dropped track takes the stage', async () => {
    const engine = await loadEngine();
    await attachFillerWithSong(engine);
    await engine.setFiller(true);
    await waitFor(() => engine.isFillerCurrent() && engine.state.playing, 'the filler to be playing');
    const deck = engine.getFillerDeck();
    assert.ok(deck && deck.playing, 'precondition: the filler deck is sounding');
    const ok = await engine.loadManualFiles(manualPair());
    assert.strictEqual(ok, true, 'the manual load completes');
    assert.strictEqual(engine.getFillerDeck(), null, 'the filler deck stopped for the manual load');
    assert.strictEqual(engine.isFillerCurrent(), false, 'no filler remains over the song');
    assert.strictEqual(engine.state.current.title, 'Dropped Song', 'the dropped track is on stage');
    assert.strictEqual(engine.state.playing, true, 'the dropped track is playing');
});

test('manual load during Spotify filler: the SDK is paused when the dropped track takes the stage', async () => {
    const engine = await loadEngine();
    const calls = { pause: 0, volumes: [] };
    engine.state.spotifyPlayer = {
        setVolume: (v) => { calls.volumes.push(v); return Promise.resolve(); },
        pause: () => { calls.pause++; return Promise.resolve(); },
        resume: () => Promise.resolve(),
        getCurrentState: async () => null
    };
    engine.state.spotifyFillerPlaying = true;
    const ok = await engine.loadManualFiles(manualPair());
    assert.strictEqual(ok, true, 'the manual load completes');
    assert.strictEqual(calls.pause, 1, 'the SDK was paused exactly once (no double stop)');
    assert.strictEqual(engine.state.spotifyFillerPlaying, false, 'the filler is off after the take');
    assert.strictEqual(engine.state.current.title, 'Dropped Song', 'the dropped track is on stage');
    assert.strictEqual(engine.state.playing, true, 'the dropped track is playing');
});

test('a manual load whose files fail to decode leaves the filler playing', async () => {
    const engine = await loadEngine();
    await attachFillerWithSong(engine);
    await engine.setFiller(true);
    await waitFor(() => engine.isFillerCurrent() && engine.state.playing, 'the filler to be playing');
    const bad = [
        { name: 'Broken Song.mp3', arrayBuffer: async () => new Uint8Array(64 * 1024).buffer },
        { name: 'Broken Song.cdg', arrayBuffer: async () => { throw new Error('read failed'); } }
    ];
    const ok = await engine.loadManualFiles(bad);
    assert.strictEqual(ok, false, 'the broken load fails');
    assert.strictEqual(engine.isFillerCurrent(), true, 'the filler is still playing after the failed load');
    assert.ok(engine.getFillerDeck(), 'the filler deck is still up');
    assert.strictEqual(engine.getFillerDeck().playing, true, 'the deck never stopped');
});
