// Tests for the Auto start end-window silence cutover (v3.9.52):
// the Auto start checkbox (auto music) has exactly one job, start
// the filler. It never starts a karaoke track. Most songs have
// sound until the last ~20 s, so on top of the v3.9.29 mid-track
// cutover (sustained silence with more than 20 s left), sustained
// REAL silence inside the final 20 s now fires the cutover too:
// the filler starts over the silent tail instead of the room
// sitting in dead air until the duration runs out. On the pre-fix
// player the end window was guarded off, so the first test fails
// there (the track plays out its silent tail untouched).
//
// These tests load the real player (public/player/app.js) in a vm
// with stubbed DOM/audio, like tests/play-speed.test.js. The
// analyser is fed digital silence (all bytes 128, RMS 0) or loud
// audio (bytes 200) per test, the decoded track length is chosen
// per test (a 15 s track sits inside the end window from position
// 0), and a controllable performance.now() drives the
// sustained-silence clock, so no test waits out the real 2.5 s.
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

// Per-test knobs: the byte the fake analyser reports (128 is
// digital silence, RMS 0; 200 is loud audio, RMS ~0.56) and the
// length of the fake decoded track.
let analyserByte = 128;
let decodeDuration = 180;
class FakeAudioContext {
    constructor() { this.state = 'running'; this.currentTime = 0; this.destination = {}; }
    resume() { return Promise.resolve(); }
    createGain() { return { gain: { value: 1 }, connect: () => {}, disconnect: () => {} }; }
    createAnalyser() {
        return {
            fftSize: 2048, connect: () => {}, disconnect: () => {},
            getByteTimeDomainData: (arr) => { for (let i = 0; i < arr.length; i++) arr[i] = analyserByte; }
        };
    }
    async decodeAudioData() { return { duration: decodeDuration, sampleRate: 44100, numberOfChannels: 2 }; }
}

let fakeNow = 100000;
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
        performance: { now: () => fakeNow },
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
    return sandbox.window.__engine;
}

async function makeZip() {
    const zip = new RealJSZip();
    zip.file('Artist - Title.mp3', crypto.randomBytes(64 * 1024));
    const cdg = Buffer.alloc(32 * 1024);
    for (let i = 0; i < cdg.length; i++) cdg[i] = i & 0xff;
    zip.file('Artist - Title.cdg', cdg);
    return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

// One singer queued and playing, filler mode on with an (empty)
// filler folder attached, auto music on: the filler looks
// startable, so a cutover fires onTrackEnded; the filler cannot
// actually start (no files) and no singer follows, so the
// observable result of a cutover is the song in the sung list.
async function seedPlayingSong(engine) {
    const zipBuf = await makeZip();
    const zipFile = { kind: 'file', name: 'Artist - Title.zip', getFile: async () => zipBuf };
    const folder = { kind: 'directory', name: 'Karaoke', values: async function* () { yield zipFile; } };
    engine.setRootHandleForTest(folder, 'Karaoke');
    const fillerFolder = { kind: 'directory', name: 'Filler', values: async function* () {} };
    engine.setFillerFolderHandleForTest(fillerFolder, 'Filler');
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
    await engine.setFiller(true);
    await engine.loadTrack(item, true);
    assert.ok(engine.state.current, 'track loaded');
    assert.strictEqual(engine.state.playing, true, 'track playing');
}

function stopLink(engine) {
    try { if (engine.state.link) engine.state.link.stop(); } catch (e) {}
}

test('silence inside the final 20 s fires the cutover (the end window is covered)', async () => {
    analyserByte = 128; // digital silence
    decodeDuration = 15; // the whole track is inside the end window
    fakeNow = 100000;
    const engine = await loadEngine();
    try {
        await seedPlayingSong(engine);
        engine.checkSilenceCutover(); // silent run starts
        fakeNow += 2600; // past SILENCE_CUTOVER_MS (2500)
        engine.checkSilenceCutover(); // sustained: fires
        await sleep(100);
        const sung = engine.state.queue.state.sung || [];
        assert.strictEqual(sung.length, 1, 'the silent-ending track was ended by the cutover');
        assert.strictEqual(engine.state.current, null, 'nothing left playing after the cutover');
    } finally {
        stopLink(engine);
    }
});

test('mid-track silence still cuts over (the v3.9.29 behavior is unchanged)', async () => {
    analyserByte = 128;
    decodeDuration = 180; // 180 s left at position 0: mid-track regime
    fakeNow = 200000;
    const engine = await loadEngine();
    try {
        await seedPlayingSong(engine);
        engine.checkSilenceCutover();
        fakeNow += 2600;
        engine.checkSilenceCutover();
        await sleep(100);
        assert.strictEqual((engine.state.queue.state.sung || []).length, 1, 'mid-track cutover fired');
    } finally {
        stopLink(engine);
    }
});

test('no cutover while Auto start (auto music) is off, even in the end window', async () => {
    analyserByte = 128;
    decodeDuration = 15;
    fakeNow = 300000;
    const engine = await loadEngine();
    try {
        await seedPlayingSong(engine);
        await engine.saveSetting('autoMusic', false);
        engine.checkSilenceCutover();
        fakeNow += 10000;
        engine.checkSilenceCutover();
        engine.onSilenceCutover(true); // even a direct end-window call is gated
        await sleep(100);
        assert.ok(engine.state.current, 'track still loaded with auto music off');
        assert.strictEqual((engine.state.queue.state.sung || []).length, 0, 'nothing marked sung');
    } finally {
        stopLink(engine);
    }
});

test('loud audio never cuts over (a normal ending with sound plays out)', async () => {
    analyserByte = 200; // loud: RMS well above the silence threshold
    decodeDuration = 15;
    fakeNow = 400000;
    const engine = await loadEngine();
    try {
        await seedPlayingSong(engine);
        engine.checkSilenceCutover();
        fakeNow += 10000;
        engine.checkSilenceCutover();
        await sleep(100);
        assert.ok(engine.state.current, 'track still loaded: no silence, no cutover');
        assert.strictEqual((engine.state.queue.state.sung || []).length, 0, 'nothing marked sung');
    } finally {
        stopLink(engine);
    }
});

test('a brief quiet gap does not fire the cutover (silence must be sustained)', async () => {
    analyserByte = 128;
    decodeDuration = 15;
    fakeNow = 500000;
    const engine = await loadEngine();
    try {
        await seedPlayingSong(engine);
        engine.checkSilenceCutover(); // silent run starts
        fakeNow += 1000; // only 1 s of silence (< 2.5 s)
        engine.checkSilenceCutover();
        await sleep(100);
        assert.ok(engine.state.current, 'track still loaded after a brief quiet gap');
        assert.strictEqual((engine.state.queue.state.sung || []).length, 0, 'nothing marked sung');
    } finally {
        stopLink(engine);
    }
});
