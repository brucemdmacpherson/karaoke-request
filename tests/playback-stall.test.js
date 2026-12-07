// Tests for the playback stall watch (Dec 6, 2026): the pure
// drift math in lib/stallwatch.js, and the player wiring that
// samples the SoundTouch pipeline's consumed position against
// the wall clock and writes a "playback stall" line to the
// load diagnostics log when the main thread freezes mid-song.
//
// The lib tests feed synthetic (wallMs, posMs) sample streams:
// healthy playback (including the ScriptProcessor's ~93 ms
// consumption quanta) must never fire; a freeze of the size
// Bruce's session-3 recording showed (0.14-0.17 s) must fire
// exactly once with the right size; seeks must never fire.
//
// The wiring test loads the real player in a vm like
// tests/defer-push-while-playing.test.js, with a SimpleFilter
// double whose sourcePosition the test advances by hand.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const StallWatch = require(path.join(ROOT, 'public', 'player', 'lib', 'stallwatch.js'));
const RealJSZip = require(path.join(ROOT, 'public', 'player', 'vendor', 'jszip.min.js'));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ---------------------------------------------------------------- lib math

test('stall watch: steady playback never fires', () => {
    const w = StallWatch.create({ thresholdMs: 100 });
    for (let t = 0; t <= 5000; t += 100) {
        assert.strictEqual(w.sample(t, t), null, 'sample at ' + t);
    }
});

test('stall watch: processor-quantum jitter never fires', () => {
    // The ScriptProcessor pulls the pipeline in 4096-frame
    // chunks (~93 ms at 44.1 kHz): sampled every 16 ms, the
    // position sits still for several samples then jumps a
    // whole quantum. The drift oscillates inside one quantum
    // and must stay under the threshold throughout.
    const w = StallWatch.create({ thresholdMs: 100 });
    for (let t = 0; t <= 5000; t += 16) {
        const pos = Math.floor(t / 93) * 93;
        assert.strictEqual(w.sample(t, pos), null, 'sample at ' + t);
    }
});

test('stall watch: a 160 ms freeze fires once, sized right', () => {
    const w = StallWatch.create({ thresholdMs: 100 });
    assert.strictEqual(w.sample(0, 0), null);
    assert.strictEqual(w.sample(100, 100), null);
    assert.strictEqual(w.sample(200, 200), null);
    // 200 ms of wall time, only 40 ms of position consumed:
    // a 160 ms freeze inside this window.
    const hit = w.sample(400, 240);
    assert.ok(hit, 'the freeze must fire');
    assert.strictEqual(Math.round(hit.stallMs), 160);
    // Playback resumes from where it froze: the drift stays
    // stepped up but does not grow, so no second report.
    assert.strictEqual(w.sample(500, 340), null);
    assert.strictEqual(w.sample(600, 440), null);
    // A second, separate freeze fires again.
    const hit2 = w.sample(800, 480);
    assert.ok(hit2, 'the second freeze must fire');
    assert.strictEqual(Math.round(hit2.stallMs), 160);
});

test('stall watch: a sub-threshold freeze does not fire', () => {
    const w = StallWatch.create({ thresholdMs: 100 });
    w.sample(0, 0);
    w.sample(100, 100);
    assert.strictEqual(w.sample(200, 140), null); // 60 ms lost
    assert.strictEqual(w.sample(300, 240), null);
});

test('stall watch: seeks re-base silently', () => {
    const w = StallWatch.create({ thresholdMs: 100 });
    w.sample(0, 0);
    w.sample(100, 100);
    // Seek 30 s forward: the position leaps past the wall.
    assert.strictEqual(w.sample(200, 30200), null);
    assert.strictEqual(w.sample(300, 30300), null);
    // Seek 20 s back: the position moves backwards.
    assert.strictEqual(w.sample(400, 10300), null);
    assert.strictEqual(w.sample(500, 10400), null);
    // And a genuine freeze after the seeks still fires.
    const hit = w.sample(700, 10450);
    assert.ok(hit, 'a freeze after a seek must still fire');
    assert.strictEqual(Math.round(hit.stallMs), 150);
});

test('stall watch: reset re-baselines', () => {
    const w = StallWatch.create({ thresholdMs: 100 });
    w.sample(0, 0);
    w.sample(100, 100);
    w.reset();
    // A wall jump across the reset (a pause, a new track) is
    // a fresh baseline, not a stall.
    assert.strictEqual(w.sample(10000, 100), null);
    assert.strictEqual(w.sample(10100, 200), null);
});

// ------------------------------------------------------------- player wiring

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
    createAnalyser() { return { fftSize: 2048, connect: () => {}, disconnect: () => {}, getByteTimeDomainData: () => {} }; }
    async decodeAudioData() { return { duration: 180, sampleRate: 44100, numberOfChannels: 2, length: 180 * 44100 }; }
}

// The load log lib resolves localStorage in this realm (it is
// require()d here and handed into the vm), so the stub lives
// on this realm's global as well as in the sandbox.
const storageData = new Map();
const localStorageStub = {
    getItem: (k) => (storageData.has(k) ? storageData.get(k) : null),
    setItem: (k, v) => { storageData.set(k, String(v)); },
    removeItem: (k) => { storageData.delete(k); }
};
global.localStorage = localStorageStub;
const LoadLog = require(path.join(ROOT, 'public', 'player', 'lib', 'loadlog.js'));

async function loadPlayer() {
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
    let code = fs.readFileSync(path.join(ROOT, 'public', 'player', 'app.js'), 'utf8');
    const importRe = /^import \{[^}]*\} from '\.\/vendor\/soundtouch\.js';$/m;
    assert.ok(importRe.test(code), 'expected the soundtouch import line in app.js');
    code = code.replace(importRe,
        'class SoundTouch { constructor() { this.pitchSemitones = 0; } }\n' +
        'class SimpleFilter { constructor(source, soundTouch, onEnd) { this.source = source; this.soundTouch = soundTouch; this.onEnd = onEnd || null; this.sourcePosition = 0; (window.__filters = window.__filters || []).push(this); } }\n' +
        'class WebAudioBufferSource { constructor(buffer) { this.buffer = buffer; } }\n' +
        'function getWebAudioNode(ctx, filter) { return { connect: function () {}, disconnect: function () {} }; }');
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

async function seedPlayingSong(engine) {
    const zipBuf = await makeZip();
    const zipFile = { kind: 'file', name: 'Artist - Title.zip', getFile: async () => zipBuf };
    const folder = { kind: 'directory', name: 'Karaoke', values: async function* () { yield zipFile; } };
    engine.setRootHandleForTest(folder, 'Karaoke');
    const track = {
        id: 't1', kind: 'cdg', source: 'zip',
        _rel: ['Artist - Title.zip'],
        artist: 'Test Artist', title: 'Test Title',
        audioEntry: 'Artist - Title.mp3', graphicsEntry: 'Artist - Title.cdg',
        bpm: 120, lyrxPitchKey: 5
    };
    engine.state.libraryById.set('t1', track);
    engine.state.library = [track];
    const item = { queueId: 'q1', trackId: 't1', singer: 'Bruce', artist: 'Test Artist', title: 'Test Title', kind: 'cdg', rotation: 1, paused: false };
    engine.state.queue.state.queue.push(item);
    engine.state.queue.state.nowPlaying = 'q1';
    await engine.loadTrack(item, true);
    assert.strictEqual(engine.state.playing, true, 'track playing');
}

function stallEntries() {
    return LoadLog.entries().filter(e => e.event === 'playback stall');
}

test('player wiring: a frozen pipeline logs one playback stall line', async () => {
    LoadLog.clear();
    const { engine, sandbox } = await loadPlayer();
    try {
        await seedPlayingSong(engine);
        const filters = sandbox.window.__filters || [];
        assert.ok(filters.length >= 1, 'a pipeline filter exists');
        const filter = filters[filters.length - 1];
        const sr = engine.state.current.audioBuffer.sampleRate;

        // The load itself announces the decoded buffer's
        // memory residency in the log.
        const resident = LoadLog.entries().filter(e => e.event === 'playback memory resident');
        assert.strictEqual(resident.length, 1, 'one residency line for the load');
        assert.ok(/duration=180\.00s/.test(resident[0].detail), 'residency line carries the duration: ' + resident[0].detail);

        // Baseline sample, then healthy playback: the position
        // advances in lockstep with the wall clock.
        engine.samplePlaybackStall();
        filter.sourcePosition += Math.floor(sr * 0.25);
        await sleep(250);
        engine.samplePlaybackStall();
        assert.strictEqual(stallEntries().length, 0, 'healthy playback logs no stall');

        // Freeze the pipeline (the position stops advancing)
        // for a quarter second of wall time: one stall line.
        await sleep(250);
        engine.samplePlaybackStall();
        const hits = stallEntries();
        assert.strictEqual(hits.length, 1, 'exactly one stall line');
        const m = /stallMs=(\d+)/.exec(hits[0].detail);
        assert.ok(m, 'the line carries stallMs: ' + hits[0].detail);
        const stallMs = Number(m[1]);
        assert.ok(stallMs >= 150 && stallMs <= 450, 'stallMs in range, got ' + stallMs);
        assert.ok(hits[0].detail.includes('Test Artist - Test Title'), 'the line names the track');
        assert.ok(hits[0].detail.includes('last activity:'), 'the line carries the activity attribution');

        // Stopped: sampling is disarmed, no further lines.
        engine.stopPlayback();
        engine.samplePlaybackStall();
        await sleep(150);
        engine.samplePlaybackStall();
        assert.strictEqual(stallEntries().length, 1, 'no stall lines while stopped');
    } finally {
        try { if (engine.state.link) engine.state.link.stop(); } catch (e) {}
    }
});
