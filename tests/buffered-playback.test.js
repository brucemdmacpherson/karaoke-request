// Tests for buffered playback (Dec 9, 2026): the karaoke
// track no longer plays in real time through SoundTouch via a
// ScriptProcessorNode. Bruce's Dec 9 test heard coloration
// ("wrong inflections" on vocals) on the track path only, on
// every output device, at pitch 0 and shifted alike, while
// Spotify and the local filler (plain source playback) were
// clean; the code trace showed startAt building the SoundTouch
// chain unconditionally, and SoundTouch's overlap-add is not
// transparent at unity. The fix: playback is a plain
// AudioBufferSourceNode at every pitch. Pitch 0 plays the
// decoded buffer as-is; a shift is rendered over the full
// decoded buffer into a new buffer at load/stage time
// (renderPitchBuffer driving the vendored SoundTouch through
// SimpleFilter extract), and a mid-track pitch change renders
// the rest of the song from the current position, then swaps.
//
// These tests load the real player in a vm like
// tests/playback-stall.test.js, but inject the REAL vendored
// SoundTouch classes (IIFE-wrapped) instead of doubles, with a
// fake AudioContext whose decode returns a synthetic sine, so
// the render loop runs for real: a +2 semitone render must
// come back with (approximately) the source duration and a
// measurably higher zero-crossing rate. Run with: npm test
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

const APP_SRC = fs.readFileSync(path.join(ROOT, 'public', 'player', 'app.js'), 'utf8');

// ------------------------------------------------------------ structure

test('structure: the play path holds no real-time pitch pipeline', () => {
    assert.ok(!/getWebAudioNode/.test(APP_SRC), 'app.js no longer imports or calls getWebAudioNode');
    assert.ok(!/createScriptProcessor/.test(APP_SRC), 'app.js never creates a ScriptProcessorNode');
    const start = APP_SRC.indexOf('function startAt(offset)');
    assert.ok(start >= 0, 'startAt exists');
    const body = APP_SRC.slice(start, APP_SRC.indexOf('\nfunction ', start + 10));
    assert.ok(/createBufferSource/.test(body), 'startAt plays through a plain buffer source');
    assert.ok(!/SoundTouch|SimpleFilter/.test(body), 'startAt builds no SoundTouch chain');
    assert.ok(!/let soundTouch|let filter|webNode/.test(APP_SRC), 'the pipeline globals are gone');
});

// ------------------------------------------------------------ fakes

const TONE_SECONDS = 6;
const TONE_RATE = 44100;
const TONE_HZ = 220;

class FakeAudioBuffer {
    constructor(channels, length, sampleRate) {
        this.numberOfChannels = channels;
        this.length = length;
        this.sampleRate = sampleRate;
        this._data = [];
        for (let i = 0; i < channels; i++) this._data.push(new Float32Array(length));
    }
    get duration() { return this.length / this.sampleRate; }
    getChannelData(ch) { return this._data[ch]; }
    copyToChannel(source, ch, offset = 0) { this._data[ch].set(source, offset); }
}

function makeToneBuffer() {
    const len = TONE_SECONDS * TONE_RATE;
    const buf = new FakeAudioBuffer(2, len, TONE_RATE);
    for (let ch = 0; ch < 2; ch++) {
        const d = buf.getChannelData(ch);
        for (let i = 0; i < len; i++) d[i] = 0.5 * Math.sin(2 * Math.PI * TONE_HZ * i / TONE_RATE);
    }
    return buf;
}

class FakeBufferSource {
    constructor(ctx) {
        this.ctx = ctx;
        this.buffer = null;
        this.onended = null;
        this.startCall = null;
        this.stopCalled = false;
        ctx.sources.push(this);
    }
    connect() {}
    disconnect() {}
    start(when, offset) { this.startCall = { when: when || 0, offset: offset || 0 }; }
    stop() { this.stopCalled = true; }
}

class FakeAudioContext {
    constructor() {
        this.state = 'running';
        this.currentTime = 0;
        this.destination = {};
        this.sources = [];
        this.scriptProcessorCalls = 0;
        FakeAudioContext.instances.push(this);
    }
    resume() { return Promise.resolve(); }
    createGain() { return { gain: { value: 1 }, connect: () => {}, disconnect: () => {} }; }
    createAnalyser() {
        return {
            fftSize: 2048, connect: () => {}, disconnect: () => {},
            getByteTimeDomainData: (arr) => { for (let i = 0; i < arr.length; i++) arr[i] = 128; }
        };
    }
    createBuffer(ch, len, sr) { return new FakeAudioBuffer(ch, len, sr); }
    createBufferSource() { return new FakeBufferSource(this); }
    createScriptProcessor() { this.scriptProcessorCalls++; return { connect: () => {}, disconnect: () => {}, onaudioprocess: null }; }
    async decodeAudioData() { return makeToneBuffer(); }
}
FakeAudioContext.instances = [];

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

class FakePerformanceObserver {
    constructor(cb) { this.cb = cb; }
    observe() {}
    disconnect() {}
}

const storageData = new Map();
const localStorageStub = {
    getItem: (k) => (storageData.has(k) ? storageData.get(k) : null),
    setItem: (k, v) => { storageData.set(k, String(v)); },
    removeItem: (k) => { storageData.delete(k); }
};
global.localStorage = localStorageStub;
const LoadLog = require(path.join(ROOT, 'public', 'player', 'lib', 'loadlog.js'));
const StallWatch = require(path.join(ROOT, 'public', 'player', 'lib', 'stallwatch.js'));

// The real vendored SoundTouch, wrapped so its top-level
// class and const names cannot collide with the player's.
function soundTouchPrelude() {
    let src = fs.readFileSync(path.join(ROOT, 'public', 'player', 'vendor', 'soundtouch.js'), 'utf8');
    src = src.replace(/export\s*\{[^}]*\};?/, 'return { SoundTouch, SimpleFilter, WebAudioBufferSource, getWebAudioNode };');
    src = src.replace(/\/\/# sourceMappingURL=.*$/m, '');
    return 'const { SoundTouch, SimpleFilter, WebAudioBufferSource } = (() => {\n' + src + '\n})();\n';
}

async function loadPlayer() {
    FakeAudioContext.instances = [];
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
        PerformanceObserver: FakePerformanceObserver,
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
        KaraokeStallWatch: StallWatch,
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
    let code = APP_SRC;
    const importRe = /^import \{[^}]*\} from '\.\/vendor\/soundtouch\.js';$/m;
    assert.ok(importRe.test(code), 'expected the soundtouch import line in app.js');
    code = code.replace(importRe, soundTouchPrelude());
    vm.runInContext(code, sandbox);
    const t0 = Date.now();
    while (!sandbox.window.__engine) {
        if (Date.now() - t0 > 10000) throw new Error('player init() never exposed window.__engine');
        await sleep(50);
    }
    return { engine: sandbox.window.__engine, sandbox };
}

async function makeZip() {
    const zip = new RealJSZip();
    zip.file('Artist - Title.mp3', crypto.randomBytes(64 * 1024));
    const cdg = Buffer.alloc(32 * 1024);
    for (let i = 0; i < cdg.length; i++) cdg[i] = i & 0xff;
    zip.file('Artist - Title.cdg', cdg);
    return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

async function seedSong(engine, extra) {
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
    const item = Object.assign({
        queueId: 'q1', trackId: 't1', singer: 'Bruce', artist: 'Test Artist',
        title: 'Test Title', kind: 'cdg', rotation: 1, paused: false
    }, extra || {});
    engine.state.queue.state.queue.push(item);
    engine.state.queue.state.nowPlaying = 'q1';
    await engine.loadTrack(item, true);
    assert.strictEqual(engine.state.playing, true, 'track playing');
    return item;
}

function zeroCrossingsPerSecond(buffer, fromSec, toSec) {
    const d = buffer.getChannelData(0);
    const sr = buffer.sampleRate;
    let crossings = 0;
    for (let i = Math.floor(fromSec * sr) + 1; i < Math.floor(toSec * sr); i++) {
        if ((d[i - 1] < 0 && d[i] >= 0) || (d[i - 1] >= 0 && d[i] < 0)) crossings++;
    }
    return crossings / (toSec - fromSec);
}

async function waitFor(fn, what, timeoutMs = 15000) {
    const t0 = Date.now();
    for (;;) {
        const v = fn();
        if (v) return v;
        if (Date.now() - t0 > timeoutMs) throw new Error('timed out waiting for ' + what);
        await sleep(25);
    }
}

// ------------------------------------------------------------ pitch 0

test('pitch 0: playback is the decoded buffer on a plain source, no pipeline', async () => {
    LoadLog.clear();
    const { engine } = await loadPlayer();
    try {
        await seedSong(engine);
        const c = engine.state.current;
        const pb = engine.playback;
        const node = pb.getPlayNode();
        assert.ok(node, 'a play node is live');
        assert.strictEqual(node.buffer, c.audioBuffer, 'the node plays the decoded buffer itself');
        assert.strictEqual(c.playBuffer, null, 'no render was produced at pitch 0');
        assert.ok(node.startCall, 'the node was started');
        assert.strictEqual(node.startCall.offset, 0, 'started at the top');
        const ctx = engine.outputDevice.getContext();
        assert.strictEqual(ctx.scriptProcessorCalls, 0, 'no ScriptProcessor was ever created');
        // The render log stays silent at pitch 0.
        assert.strictEqual(LoadLog.entries().filter(e => e.event === 'pitch render').length, 0);
    } finally {
        try { if (engine.state.link) engine.state.link.stop(); } catch (e) {}
    }
});

test('position comes from the audio context clock, and pause captures it', async () => {
    const { engine } = await loadPlayer();
    try {
        await seedSong(engine);
        const pb = engine.playback;
        const ctx = engine.outputDevice.getContext();
        assert.strictEqual(pb.currentPosition(), 0, 'position starts at 0');
        ctx.currentTime = 3.25;
        assert.ok(Math.abs(pb.currentPosition() - 3.25) < 0.001,
            'position tracks the context clock, got ' + pb.currentPosition());
        engine.pausePlayback();
        assert.ok(Math.abs(engine.state.position - 3.25) < 0.001,
            'pause captured the clock position, got ' + engine.state.position);
        assert.strictEqual(engine.state.playing, false);
    } finally {
        try { if (engine.state.link) engine.state.link.stop(); } catch (e) {}
    }
});

test('a seek replaces the node, retires the old one, and starts at the offset', async () => {
    const { engine } = await loadPlayer();
    try {
        await seedSong(engine);
        const pb = engine.playback;
        const old = pb.getPlayNode();
        engine.seekTo(2);
        const node = pb.getPlayNode();
        assert.ok(node && node !== old, 'a fresh node started');
        assert.strictEqual(old.onended, null, 'the retired node lost its end handler');
        assert.strictEqual(old.stopCalled, true, 'the retired node was stopped');
        assert.strictEqual(node.startCall.offset, 2, 'the new node started at the seek offset');
        assert.strictEqual(pb.currentPosition(), 2, 'the position clock re-based at the seek');
    } finally {
        try { if (engine.state.link) engine.state.link.stop(); } catch (e) {}
    }
});

test('the source node ending ends the track (the hidden-tab end signal)', async () => {
    const { engine } = await loadPlayer();
    try {
        await seedSong(engine);
        const node = engine.playback.getPlayNode();
        assert.ok(node && typeof node.onended === 'function', 'the node carries an end handler');
        node.onended();
        await sleep(80);
        assert.strictEqual(engine.state.playing, false, 'the track ended');
        assert.strictEqual(engine.playback.getPlayNode(), null, 'the play node is released');
    } finally {
        try { if (engine.state.link) engine.state.link.stop(); } catch (e) {}
    }
});

// ------------------------------------------------------------ the render

test('a shifted load renders the pitch into a buffer at load time', async () => {
    LoadLog.clear();
    const { engine } = await loadPlayer();
    try {
        await seedSong(engine, { pitch: 2 });
        const c = engine.state.current;
        assert.strictEqual(engine.state.pitch, 2, 'the request pitch is in force');
        assert.ok(c.playBuffer, 'a rendered buffer was prepared at load');
        assert.strictEqual(c.playPitch, 2);
        const node = engine.playback.getPlayNode();
        assert.ok(node, 'a play node is live');
        assert.strictEqual(node.buffer, c.playBuffer, 'playback runs the rendered buffer, not the decoded one');
        // Duration: approximately the source's (the Stretch
        // strands its tail window, as the old pipeline did).
        assert.ok(c.playBuffer.duration > c.audioBuffer.duration - 1.0,
            'rendered duration close under the source: ' + c.playBuffer.duration + ' vs ' + c.audioBuffer.duration);
        assert.ok(c.playBuffer.duration <= c.audioBuffer.duration + 0.05,
            'rendered duration does not exceed the source');
        // Content: +2 semitones raises a 220 Hz sine's
        // zero-crossing rate by ~2^(2/12) = 1.122.
        const srcZ = zeroCrossingsPerSecond(c.audioBuffer, 2, 3);
        const outZ = zeroCrossingsPerSecond(c.playBuffer, 2, 3);
        const ratio = outZ / srcZ;
        assert.ok(ratio > 1.05 && ratio < 1.20,
            'the rendered tone is shifted up by about 2 semitones (zcr ratio ' + ratio.toFixed(3) + ')');
        // The render was logged with its cost.
        const renders = LoadLog.entries().filter(e => e.event === 'pitch render');
        assert.strictEqual(renders.length, 1, 'one render line');
        assert.ok(/semitones=2/.test(renders[0].detail) && /renderMs=\d+/.test(renders[0].detail),
            'the line names the shift and its cost: ' + renders[0].detail);
    } finally {
        try { if (engine.state.link) engine.state.link.stop(); } catch (e) {}
    }
});

test('renderPitchBuffer: a tone at -3 semitones drops in pitch, duration holds', async () => {
    const { engine } = await loadPlayer();
    try {
        const src = makeToneBuffer();
        const out = await engine.playback.renderPitchBuffer(src, -3);
        assert.ok(out, 'a buffer came back');
        assert.ok(out.duration > src.duration - 1.0 && out.duration <= src.duration + 0.05,
            'duration approximately preserved: ' + out.duration + ' vs ' + src.duration);
        const ratio = zeroCrossingsPerSecond(out, 2, 3) / zeroCrossingsPerSecond(src, 2, 3);
        assert.ok(ratio > 0.80 && ratio < 0.90,
            'the rendered tone is shifted down by about 3 semitones (zcr ratio ' + ratio.toFixed(3) + ')');
        assert.strictEqual(await engine.playback.renderPitchBuffer(src, 0), null, 'pitch 0 renders nothing');
    } finally {
        try { if (engine.state.link) engine.state.link.stop(); } catch (e) {}
    }
});

// ------------------------------------------------------------ pitch changes

test('a mid-track pitch change renders from the position, then swaps; back to 0 is plain', async () => {
    LoadLog.clear();
    const { engine } = await loadPlayer();
    try {
        await seedSong(engine);
        const c = engine.state.current;
        const pb = engine.playback;
        const ctx = engine.outputDevice.getContext();
        // One second into the song.
        ctx.currentTime = 1.0;
        assert.ok(Math.abs(pb.currentPosition() - 1.0) < 0.001);
        pb.setPitch(2);
        const node = await waitFor(() => {
            const n = pb.getPlayNode();
            return (n && c.playSegment && n.buffer === c.playSegment.buffer) ? n : null;
        }, 'the pitch swap to restart on a rendered segment');
        assert.strictEqual(c.playSegment.pitch, 2);
        assert.ok(Math.abs(c.playSegment.base - 1.0) < 0.001, 'the segment starts at the change position');
        assert.strictEqual(node.startCall.offset, 0, 'the segment node starts at its own top');
        assert.ok(Math.abs(pb.currentPosition() - 1.0) < 0.35,
            'position is continuous across the swap, got ' + pb.currentPosition());
        const lines = LoadLog.entries().filter(e => e.event === 'pitch change rendered');
        assert.strictEqual(lines.length, 1, 'the swap was logged');
        assert.ok(/gapMs=\d+/.test(lines[0].detail), 'the line names the gap: ' + lines[0].detail);
        // Back to 0: the decoded buffer plays from the position.
        pb.setPitch(0);
        const plain = await waitFor(() => {
            const n = pb.getPlayNode();
            return (n && n.buffer === c.audioBuffer) ? n : null;
        }, 'the return to unshifted playback');
        assert.ok(plain, 'playing the decoded buffer again');
        assert.strictEqual(c.playSegment, null, 'the segment is dropped at pitch 0');
    } finally {
        try { if (engine.state.link) engine.state.link.stop(); } catch (e) {}
    }
});
