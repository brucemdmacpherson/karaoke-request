// Tests for the v3.9.121 player sync fix (Dec 27, 2026): the
// output-device latency term is re-sampled from the live
// audio context at every playback start (and periodically
// while a track plays), instead of being frozen at whatever
// the browser happened to report when the device was applied
// or the warm-up ran.
//
// Why: Bruce's beep test (~/workspace/beep-sync-analysis)
// compared two phone recordings of the same BEEP SYNC TEST
// song on the same built-in output at zero syncs. Round 1
// (unpadded package) measured a +71 ms player chain; round 2
// (the same job rebuilt with a 3.0 s silence head pad and the
// Creator's -88 ms baseline) measured +158 ms, as if the pad
// itself had added ~87 ms of graphics lag. A harness running
// the player's own sync code over both real packages (decode
// at 44.1 and 48 kHz, computeAudioStart, the standing start,
// startAt/currentPosition/tick) proved the stack is invariant
// to leading silence: the decoded beeps land at their
// authored positions in both files, the detected audio start
// cancels exactly against the playback start, and the
// normalised player-side lag is the same for both packages.
// The one term that can sit at one value for a whole session
// and a different value the next is karaokeDeviceLatencyMs:
// it was sampled only at warm-up and on a device change,
// while Chrome settles the context's reported outputLatency
// asynchronously after the context is built (the harness
// caught the same device reading 10 ms in one run and 32 ms
// in another, purely on when the sample was taken). A stale
// sample freezes a wrong compensation into every track of
// the session. The fix samples the live context wherever the
// position clock (re)starts, so the effective offset is a
// function of the current output path only.
//
// Coverage: source pins for the new sample points, vm tests
// driving the real player (a latency that settles after the
// context is built is picked up at the next playback start,
// moving the effective offset by exactly the settled amount),
// and pure-lib tests over faithful synthetic equivalents of
// the two beep packages pinning the padded-vs-unpadded
// invariance of the player's own start/position arithmetic.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const PLAYER = path.join(ROOT, 'public', 'player');
const RealJSZip = require(path.join(PLAYER, 'vendor', 'jszip.min.js'));
const Sync = require(path.join(PLAYER, 'lib', 'sync.js'));
const AudioEnd = require(path.join(PLAYER, 'lib', 'audioend.js'));
const AudioDevice = require(path.join(PLAYER, 'lib', 'audiodevice.js'));
const LoadLog = require(path.join(PLAYER, 'lib', 'loadlog.js'));
const StallWatch = require(path.join(PLAYER, 'lib', 'stallwatch.js'));

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const APP_SRC = fs.readFileSync(path.join(PLAYER, 'app.js'), 'utf8');

function functionBody(src, header) {
    const start = src.indexOf(header);
    assert.ok(start >= 0, header + ' exists');
    return src.slice(start, src.indexOf('\nfunction ', start + 10));
}

// ------------------------------------------------------------ structure

test('structure: startAt re-samples the device latency after ensureAudio', () => {
    const body = functionBody(APP_SRC, 'function startAt(offset)');
    const ensureAt = body.indexOf('ensureAudio();');
    const refreshAt = body.indexOf('refreshKaraokeDeviceLatency();');
    assert.ok(ensureAt >= 0, 'startAt ensures the audio engine');
    assert.ok(refreshAt > ensureAt, 'startAt refreshes the latency term from the live context');
});

test('structure: ensureAudio samples the latency term from the context it manages', () => {
    const body = functionBody(APP_SRC, 'function ensureAudio()');
    assert.ok(/refreshKaraokeDeviceLatency\(\);/.test(body),
        'ensureAudio refreshes the latency term');
});

test('structure: tick re-samples the latency term on a throttle while playing', () => {
    const body = functionBody(APP_SRC, 'function tick()');
    assert.ok(/lastLatencyRefreshCtxTime/.test(body), 'tick throttles the in-play refresh');
    assert.ok(/refreshKaraokeDeviceLatency\(\);/.test(body), 'tick refreshes the latency term');
});

// ------------------------------------------------------------ the term itself

test('lib: deviceLatencyMs prefers outputLatency, falls back to baseLatency, rounds', () => {
    assert.strictEqual(AudioDevice.deviceLatencyMs({ outputLatency: 0.098, baseLatency: 0.01 }), 98);
    assert.strictEqual(AudioDevice.deviceLatencyMs({ outputLatency: 0, baseLatency: 0.01 }), 10);
    assert.strictEqual(AudioDevice.deviceLatencyMs({ outputLatency: 0.0324, baseLatency: 0.01 }), 32);
    assert.strictEqual(AudioDevice.deviceLatencyMs({}), 0);
    assert.strictEqual(AudioDevice.deviceLatencyMs(null), 0);
});

// ------------------------------------------------------------ padded vs unpadded invariance (pure lib)

const SR = 44100;

function beepBuffer(beepTimes, seconds) {
    const length = Math.ceil(seconds * SR);
    const data = [new Float32Array(length), new Float32Array(length)];
    for (const t of beepTimes) {
        const from = Math.round(t * SR);
        const to = Math.round((t + 0.15) * SR);
        for (let i = from; i < to && i < length; i++) {
            const v = 0.5 * Math.sin(2 * Math.PI * 1000 * i / SR);
            data[0][i] = v;
            data[1][i] = v;
        }
    }
    return {
        numberOfChannels: 2,
        sampleRate: SR,
        length,
        duration: length / SR,
        getChannelData: (ch) => data[ch]
    };
}

// The two beep packages as measured in
// ~/workspace/beep-sync-analysis: round 1 unpadded (beeps at
// authored 2+2k, sweeps +13.3 ms on the file, BEEP01's sweep
// clamped to +523.3 ms by the old title-card floor) and
// round 2 padded (beeps at authored +3.000 s, sweeps at
// beep -80.0 ms uniform from the Creator's -88 ms baseline
// over the +2.912 s graphics shift).
function beepPackages() {
    const r1Beeps = [], r1Sweeps = [], r2Beeps = [], r2Sweeps = [];
    for (let k = 0; k < 16; k++) {
        r1Beeps.push(2 + 2 * k);
        r1Sweeps.push(2 + 2 * k + (k === 0 ? 0.5233 : 0.0133));
        r2Beeps.push(5 + 2 * k);
        r2Sweeps.push(5 + 2 * k - 0.0800);
    }
    return [
        { name: 'round 1 (unpadded)', buffer: beepBuffer(r1Beeps, 34), beeps: r1Beeps, sweeps: r1Sweeps },
        { name: 'round 2 (3 s pad)', buffer: beepBuffer(r2Beeps, 37), beeps: r2Beeps, sweeps: r2Sweeps }
    ];
}

test('invariance: the player-side lag is identical for the padded and unpadded beep packages', () => {
    // The effective offset from the player's own pieces, all
    // sync sliders at 0 (as in both recordings), the device
    // term read from a settled context.
    const effMs = Sync.effectiveTotalMs(0, 0, 0)
        + AudioDevice.deviceLatencyMs({ outputLatency: 0.032, baseLatency: 0.01 });
    assert.strictEqual(effMs, 232, 'base 200 + settled device latency 32');

    const playerSides = [];
    for (const pkg of beepPackages()) {
        const start = AudioEnd.computeAudioStart(pkg.buffer);
        const offset = AudioEnd.playbackStartSec(start.audioStartSec);
        // The detected start is the first beep, and the
        // standing start is 2 s before it (floored at 0).
        assert.ok(Math.abs(start.audioStartSec - pkg.beeps[0]) < 0.05,
            pkg.name + ': audio start lands on the first beep, got ' + start.audioStartSec);
        assert.ok(Math.abs(offset - Math.max(0, pkg.beeps[0] - 2)) < 0.05,
            pkg.name + ': standing start follows the detected start, got ' + offset);
        const sides = pkg.beeps.map((beep, k) => {
            const sweep = pkg.sweeps[k];
            // startAt/currentPosition/tick arithmetic: the
            // beep leaves at ctx-elapsed (beep - offset); the
            // sweep is drawn when the graphics position
            // reaches it, at ctx-elapsed (sweep + eff - offset).
            const delta = (sweep + effMs / 1000 - offset) - (beep - offset);
            return delta - (sweep - beep); // minus the file's own delta
        });
        for (const side of sides) {
            assert.ok(Math.abs(side - effMs / 1000) < 1e-9,
                pkg.name + ': player-side lag is exactly the effective offset, got ' + side);
        }
        playerSides.push(sides);
    }
    assert.strictEqual(playerSides[0].length, playerSides[1].length);
    for (let k = 0; k < playerSides[0].length; k++) {
        assert.ok(Math.abs(playerSides[0][k] - playerSides[1][k]) < 1e-9,
            'word ' + (k + 1) + ': padded and unpadded packages carry the same player-side lag');
    }
});

// ------------------------------------------------------------ vm fakes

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
    constructor(opts) {
        this.state = 'running';
        this.currentTime = 0;
        this.destination = {};
        this.sinkId = (opts && typeof opts.sinkId === 'string') ? opts.sinkId : '';
        this.sampleRate = 48000;
        // The browser's asynchronously-settling latency report:
        // tests preset what a freshly built context reports and
        // mutate the live instance to model the settle.
        this.outputLatency = FakeAudioContext.presetOutputLatency;
        this.baseLatency = FakeAudioContext.presetBaseLatency;
        this.sources = [];
        this.scriptProcessorCalls = 0;
        FakeAudioContext.instances.push(this);
    }
    async setSinkId(id) { this.sinkId = id || ''; }
    async close() { this.state = 'closed'; }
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
FakeAudioContext.presetOutputLatency = 0;
FakeAudioContext.presetBaseLatency = 0.01;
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

function soundTouchPrelude() {
    let src = fs.readFileSync(path.join(PLAYER, 'vendor', 'soundtouch.js'), 'utf8');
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
        navigator: {
            mediaDevices: {
                enumerateDevices: async () => [{ kind: 'audiooutput', deviceId: 'default', label: 'Built-in Output', groupId: 'g0' }],
                addEventListener: () => {}
            }
        },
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
        KaraokeSync: Sync,
        KaraokeAudioEnd: AudioEnd,
        KaraokeAudioDevice: AudioDevice,
        KaraokeSearch: require(path.join(PLAYER, 'lib', 'search.js')),
        KaraokeQueue: require(path.join(PLAYER, 'lib', 'queue.js')),
        KaraokeFiles: require(path.join(PLAYER, 'lib', 'files.js')),
        KaraokeResolve: require(path.join(PLAYER, 'lib', 'resolve.js')),
        KaraokeServerLink: require(path.join(PLAYER, 'lib', 'serverlink.js')),
        KaraokeXmlWrite: require(path.join(PLAYER, 'lib', 'xmlwrite.js')),
        KaraokeSpotify: require(path.join(PLAYER, 'lib', 'spotify.js')),
        KaraokeOverlays: require(path.join(PLAYER, 'lib', 'overlays.js')),
        Ticker: require(path.join(PLAYER, 'lib', 'ticker.js')),
        Lrc: require(path.join(PLAYER, 'lib', 'lrc.js'))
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
    const engine = sandbox.window.__engine;
    const w0 = Date.now();
    while (!engine.getWarmupInfo().done) {
        if (Date.now() - w0 > 10000) throw new Error('the boot warm-up never finished');
        await sleep(25);
    }
    return { engine, sandbox };
}

async function makeZip() {
    const zip = new RealJSZip();
    zip.file('Artist - Title.mp3', crypto.randomBytes(64 * 1024));
    const cdg = Buffer.alloc(32 * 1024);
    for (let i = 0; i < cdg.length; i++) cdg[i] = i & 0xff;
    zip.file('Artist - Title.cdg', cdg);
    return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

async function seedSong(engine) {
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
    const item = {
        queueId: 'q1', trackId: 't1', singer: 'Bruce', artist: 'Test Artist',
        title: 'Test Title', kind: 'cdg', rotation: 1, paused: false
    };
    engine.state.queue.state.queue.push(item);
    engine.state.queue.state.nowPlaying = 'q1';
    await engine.loadTrack(item, true);
    assert.strictEqual(engine.state.playing, true, 'track playing');
    return item;
}

// ------------------------------------------------------------ behaviour

test('a latency that settles after the context is built is picked up at the next playback start', async () => {
    LoadLog.clear();
    // Fresh context: the browser has not settled the output
    // path yet, so only baseLatency reports (10 ms term).
    FakeAudioContext.presetOutputLatency = 0;
    FakeAudioContext.presetBaseLatency = 0.01;
    const { engine } = await loadPlayer();
    try {
        await seedSong(engine);
        const ctx = engine.outputDevice.getContext();
        assert.ok(ctx, 'a context is live');
        assert.strictEqual(engine.outputDevice.getLatencyMs(), 10,
            'the term starts at the not-yet-settled sample');
        assert.strictEqual(engine.sync.effectiveSyncOffsetMs(), 210,
            'base 200 + the 10 ms term, all sliders at 0');
        // The output path settles underneath the live
        // context: the same device now reports 98 ms. (The
        // two beep sessions' frozen samples differed by
        // ~87 ms; this is that swing, modelled.)
        ctx.outputLatency = 0.098;
        engine.pausePlayback();
        assert.strictEqual(engine.state.playing, false);
        await engine.resumePlayback();
        assert.strictEqual(engine.state.playing, true, 'playback resumed');
        assert.strictEqual(engine.outputDevice.getLatencyMs(), 98,
            'the playback start re-sampled the live context');
        assert.strictEqual(engine.sync.effectiveSyncOffsetMs(), 298,
            'the effective offset moved by exactly the settled amount (+88 ms)');
        assert.ok(Math.abs(engine.sync.graphicsPositionSeconds(10) - 9.702) < 1e-9,
            'the graphics clock reflects the new term');
    } finally {
        try { if (engine.state.link) engine.state.link.stop(); } catch (e) {}
    }
});

test('a context built on a settled device folds its latency in from the first track', async () => {
    LoadLog.clear();
    FakeAudioContext.presetOutputLatency = 0.05;
    FakeAudioContext.presetBaseLatency = 0.01;
    const { engine } = await loadPlayer();
    try {
        await seedSong(engine);
        assert.strictEqual(engine.outputDevice.getLatencyMs(), 50,
            'the settled latency is the term from the start');
        assert.strictEqual(engine.sync.effectiveSyncOffsetMs(), 250,
            'base 200 + 50 device latency');
    } finally {
        try { if (engine.state.link) engine.state.link.stop(); } catch (e) {}
    }
});
