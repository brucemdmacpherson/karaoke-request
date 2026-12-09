// Tests for the dashboard Play speed fix (v3.9.43): hitting Play in
// the dashboard took ~6 s to start a song, and every zipped track
// inflated its mp3 and cdg twice.
//
// The measured bottleneck was the filler fade-out, not the poll or
// the decode. With filler music playing between songs (the normal
// show state), resumePlayback awaited the full 6 s CROSSFADE_MS
// before the song even started loading: 6139 ms from Play to music
// on the pre-fix code. An explicit host Play now fades the filler
// out over PLAY_FADE_MS (1 s), and the zip path inflates each entry
// once (the blob URLs are built from the same bytes).
//
// These tests load the real player (public/player/app.js) in a vm
// with stubbed DOM/audio and the real UMD libs, drive it through
// the window.__engine test hook, and time it: a timed repro, not a
// source grep. The same tests fail on the pre-fix player (Play took
// 6139 ms, each zip entry inflated twice).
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
    const el = {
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
    return el;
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
        getSetting: async () => null,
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

// Instrumented JSZip: counts how many times each zip entry is
// inflated (entry.async calls), by name. The app under test
// loads its zips through this object (window.JSZip).
function makeCountingJSZip() {
    const counts = { audio: 0, cdg: 0, other: 0 };
    function CountingJSZip() { return new RealJSZip(); }
    CountingJSZip.loadAsync = async function (data, opts) {
        const z = await RealJSZip.loadAsync(data, opts);
        const origFile = z.file.bind(z);
        z.file = function (name) {
            const entry = origFile(name);
            if (!entry || entry.__counted) return entry;
            entry.__counted = true;
            const origAsync = entry.async.bind(entry);
            entry.async = function (type) {
                if (/\.mp3$/i.test(String(name))) counts.audio++;
                else if (/\.cdg$/i.test(String(name))) counts.cdg++;
                else counts.other++;
                return origAsync(type);
            };
            return entry;
        };
        return z;
    };
    return { CountingJSZip, counts };
}

class FakeAudioContext {
    constructor() {
        this.state = 'running'; this.currentTime = 0; this.destination = {};
    }
    resume() { return Promise.resolve(); }
    createGain() { return { gain: { value: 1 }, connect: () => {}, disconnect: () => {} }; }
    createAnalyser() { return { fftSize: 2048, connect: () => {}, disconnect: () => {}, getByteTimeDomainData: () => {} }; }
    createBufferSource() {
        // Buffered playback (Dec 9, 2026): the karaoke path
        // plays through a plain buffer source.
        return { buffer: null, onended: null, connect: () => {}, disconnect: () => {}, start: () => {}, stop: () => {} };
    }
    async decodeAudioData(buf) {
        FakeAudioContext.decodedBytes.push(buf.byteLength);
        return { duration: 180, sampleRate: 44100, numberOfChannels: 2 };
    }
}
FakeAudioContext.decodedBytes = [];

async function loadEngine() {
    const { CountingJSZip, counts } = makeCountingJSZip();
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
    const posted = [];
    class FakeBroadcastChannel {
        constructor() { this.onmessage = null; }
        postMessage(msg) { posted.push(msg); }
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
        performance,
        navigator: {},
        alert: () => {}, confirm: () => false,
        open: () => null,
        fetch: async () => ({ status: 404, ok: false, json: async () => ({}) }),
        BroadcastChannel: FakeBroadcastChannel,
        AudioContext: FakeAudioContext,
        JSZip: CountingJSZip,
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
    // The one ES import: replace with stubs (the player runs as a
    // module in the browser; the test runs it as a classic script).
    const importRe = /^import \{[^}]*\} from '\.\/vendor\/soundtouch\.js';$/m;
    assert.ok(importRe.test(code), 'expected the soundtouch import line in app.js');
    code = code.replace(importRe,
        'class SoundTouch { constructor() { this.pitchSemitones = 0; } }\n' +
        'class SimpleFilter { constructor(source, soundTouch, onEnd) { this.source = source; this.soundTouch = soundTouch; this.onEnd = onEnd || null; this.sourcePosition = 0; } }\n' +
        'class WebAudioBufferSource { constructor(buffer) { this.buffer = buffer; } }\n' +
        'function getWebAudioNode(ctx, filter) { return { connect: function () {}, disconnect: function () {} }; }');
    vm.runInContext(code, sandbox);
    // init() runs async at the bottom; wait for the test hook.
    const t0 = Date.now();
    while (!sandbox.window.__engine) {
        if (Date.now() - t0 > 10000) {
            const status = els['statusLine'] ? els['statusLine'].textContent : '(no statusLine)';
            throw new Error('player init() never exposed window.__engine; statusLine=' + JSON.stringify(status));
        }
        await sleep(50);
    }
    return { engine: sandbox.window.__engine, sandbox, counts, posted };
}

// A realistic karaoke zip: a 1 MB mp3 (true random bytes, so it
// does not compress, like real mp3 data) plus a 32 KB cdg.
async function makeZip() {
    const mp3 = crypto.randomBytes(1024 * 1024);
    const cdg = Buffer.alloc(32 * 1024);
    for (let i = 0; i < cdg.length; i++) cdg[i] = i & 0xff;
    const zip = new RealJSZip();
    zip.file('Artist - Title.mp3', mp3);
    zip.file('Artist - Title.cdg', cdg);
    const zipBuf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    return { zipBuf, mp3Bytes: mp3.length, cdgBytes: cdg.length };
}

function mockFolder(zipBuf) {
    const zipFile = { kind: 'file', name: 'Artist - Title.zip', getFile: async () => zipBuf };
    return {
        kind: 'directory', name: 'Karaoke',
        values: async function* () { yield zipFile; }
    };
}

function seedShow(engine) {
    const track = {
        id: 't1', kind: 'cdg', source: 'zip',
        _rel: ['Artist - Title.zip'],
        artist: 'Test Artist', title: 'Test Title',
        audioEntry: 'Artist - Title.mp3', graphicsEntry: 'Artist - Title.cdg'
    };
    engine.state.libraryById.set('t1', track);
    engine.state.library = [track];
    const item = { queueId: 'q1', trackId: 't1', singer: 'Bruce', artist: 'Test Artist', title: 'Test Title', kind: 'cdg' };
    engine.state.queue.state.queue.push(item);
    engine.state.queue.state.nowPlaying = 'q1';
    return { track, item };
}

function stopLink(engine) {
    try { if (engine.state.link) engine.state.link.stop(); } catch (e) {}
}

test('the fade constants separate an explicit Play from the automatic crossfade', async () => {
    const { engine } = await loadEngine();
    try {
        const fades = engine.getFadeConstants();
        assert.strictEqual(fades.fadeMs, 3000, 'plain fade unchanged');
        assert.strictEqual(fades.crossfadeMs, 6000, 'automatic song-to-song crossfade unchanged');
        assert.strictEqual(fades.playFadeMs, 1000, 'explicit Play fades the filler out over 1 s, not 6 s');
        assert.ok(fades.playFadeMs < fades.crossfadeMs, 'Play must be quicker than the crossfade');
    } finally {
        stopLink(engine);
    }
});

test('Play with filler playing starts the song in about a second, not ~6 s', async () => {
    const { engine } = await loadEngine();
    try {
        const { zipBuf, mp3Bytes } = await makeZip();
        engine.setRootHandleForTest(mockFolder(zipBuf), 'Karaoke');
        seedShow(engine);
        // Filler music is playing between songs (the normal show
        // state): the pre-fix Play waited out the whole 6 s
        // crossfade here before the song even started loading
        // (6139 ms measured), so the host heard nothing for ~6 s
        // after the click.
        engine.state.current = { item: { queueId: 'filler-x' }, kind: 'audio', audioBuffer: { duration: 200, sampleRate: 44100 } };
        engine.state.playing = false;
        FakeAudioContext.decodedBytes = [];
        const t0 = Date.now();
        await engine.resumePlayback();
        const elapsed = Date.now() - t0;
        assert.ok(elapsed < 3000, 'expected Play to start the song within 3 s, took ' + elapsed + ' ms');
        assert.strictEqual(engine.state.current.trackId, 't1', 'expected the queued song to be current');
        assert.strictEqual(engine.state.playing, true, 'expected the song to be playing');
        assert.deepStrictEqual(FakeAudioContext.decodedBytes, [mp3Bytes], 'expected the full mp3 decoded once');
    } finally {
        stopLink(engine);
    }
});

test('a zipped track inflates each entry exactly once', async () => {
    const { engine, counts } = await loadEngine();
    try {
        const { zipBuf, cdgBytes } = await makeZip();
        engine.setRootHandleForTest(mockFolder(zipBuf), 'Karaoke');
        const { item } = seedShow(engine);
        engine.state.current = null;
        counts.audio = 0; counts.cdg = 0;
        const ok = await engine.loadTrack(item, true, 0, undefined, 1000);
        assert.strictEqual(ok, true, 'expected loadTrack to succeed');
        // The old code called entry.async('blob') and then
        // entry.async('arraybuffer') for each entry, and JSZip
        // re-inflates on every call: 2 inflates per entry.
        assert.strictEqual(counts.audio, 1, 'expected the mp3 inflated once, got ' + counts.audio);
        assert.strictEqual(counts.cdg, 1, 'expected the cdg inflated once, got ' + counts.cdg);
        assert.ok(engine.state.current.cdgData && engine.state.current.cdgData.length === cdgBytes,
            'expected cdgData of ' + cdgBytes + ' bytes');
        assert.ok(engine.state.current.audioUrl && engine.state.current.audioUrl.indexOf('blob:') === 0,
            'expected an audio blob URL for the singer display');
        assert.ok(engine.state.current.cdgUrl && engine.state.current.cdgUrl.indexOf('blob:') === 0,
            'expected a cdg blob URL for the singer display');
    } finally {
        stopLink(engine);
    }
});
