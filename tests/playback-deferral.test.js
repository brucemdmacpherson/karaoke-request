// Tests for playback deferral of background work (Dec 6, 2026):
// while a karaoke song plays, the main thread belongs to the
// ScriptProcessor audio callback, so two kinds of background
// work wait for a clear stage:
//
//   1. Library upsert adoptions (adoptOrDeferLibraryUpserts):
//      a changed record costs IndexedDB writes plus a full
//      indexLibrary() rebuild over the whole library. Held
//      records are not acked (the server redelivers them), are
//      deduped by id while held, and flush when playback
//      stops. With the stage clear they adopt at once, as
//      before.
//   2. BPM/key analysis (maybeAnalyseTrack): one synchronous
//      pass over the decoded buffer. While a song plays the
//      pass re-checks instead of running; once the stage
//      clears it runs exactly once.
//
// Loads the real player in a vm like
// tests/defer-push-while-playing.test.js, with a counting
// KaraokeAnalysis double. Run with: npm test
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
const StallWatch = require(path.join(ROOT, 'public', 'player', 'lib', 'stallwatch.js'));

let analyseCalls = 0;
const FakeAnalysis = {
    ANALYSIS_VERSION: 7,
    analyse: () => {
        analyseCalls++;
        return { bpm: { bpm: 121.5, confidence: 0.9 }, key: { key: 5, confidence: 0.9 }, keyBest: 0.9 };
    }
};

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
        KaraokeAnalysis: FakeAnalysis,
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

function stopLink(engine) {
    try { if (engine.state.link) engine.state.link.stop(); } catch (e) {}
}

test('library upserts are held while a song plays and flush when it stops', async () => {
    LoadLog.clear();
    const engine = await loadPlayer();
    try {
        await seedPlayingSong(engine);
        const rec1 = { id: 'up1', kind: 'cdg', artist: 'Up', title: 'One', serverUpsertedAt: '2026-12-06T20:00:00.000Z' };
        const rec2 = { id: 'up2', kind: 'cdg', artist: 'Up', title: 'Two', serverUpsertedAt: '2026-12-06T20:00:01.000Z' };

        // Mid-song: nothing is adopted, nothing is acked, the
        // records are held.
        const acked1 = await engine.adoptOrDeferLibraryUpserts([rec1], 'inbox');
        assert.deepStrictEqual(Array.from(acked1), [], 'no acks while a song plays');
        assert.strictEqual(engine.state.libraryById.has('up1'), false, 'not adopted mid-song');
        assert.strictEqual(engine.getDeferredLibraryUpserts().length, 1, 'one record held');

        // A second delivery while still playing adds to the
        // hold; a redelivery of the same id dedupes.
        await engine.adoptOrDeferLibraryUpserts([rec2], 'inbox');
        await engine.adoptOrDeferLibraryUpserts([rec1], 'inbox');
        assert.strictEqual(engine.getDeferredLibraryUpserts().length, 2, 'held records dedupe by id');
        assert.strictEqual(engine.state.libraryById.has('up2'), false, 'still not adopted mid-song');
        const deferredLogs = LoadLog.entries().filter(e => e.event === 'library upsert deferred');
        assert.ok(deferredLogs.length >= 1, 'the deferral is logged');

        // Stop the song: the pause/stop path flushes the hold
        // (the hold empties first, then the adoption lands, so
        // wait for the records themselves).
        engine.stopPlayback();
        const t0 = Date.now();
        while (!(engine.state.libraryById.has('up1') && engine.state.libraryById.has('up2'))) {
            if (Date.now() - t0 > 3000) throw new Error('deferred upserts never flushed');
            await sleep(25);
        }
        assert.strictEqual(engine.getDeferredLibraryUpserts().length, 0, 'the hold is empty after the flush');
        assert.strictEqual(engine.state.libraryById.has('up1'), true, 'up1 adopted after the song stopped');
        assert.strictEqual(engine.state.libraryById.has('up2'), true, 'up2 adopted after the song stopped');
        const flushLogs = LoadLog.entries().filter(e => e.event === 'library upsert flush');
        assert.strictEqual(flushLogs.length, 1, 'one flush line');

        // Stage clear: adoption is immediate again, with acks.
        const rec3 = { id: 'up3', kind: 'cdg', artist: 'Up', title: 'Three', serverUpsertedAt: '2026-12-06T20:00:02.000Z' };
        const acked3 = await engine.adoptOrDeferLibraryUpserts([rec3], 'inbox');
        assert.deepStrictEqual(Array.from(acked3), ['up3'], 'idle adoption acks at once');
        assert.strictEqual(engine.state.libraryById.has('up3'), true, 'idle adoption lands at once');
    } finally {
        stopLink(engine);
    }
});

test('BPM/key analysis waits for a clear stage, then runs once', async () => {
    LoadLog.clear();
    analyseCalls = 0;
    const engine = await loadPlayer();
    try {
        await seedPlayingSong(engine);
        assert.strictEqual(analyseCalls, 0, 'the seeded track already has bpm+key, so no pass ran for it');
        const track = { id: 'an1', kind: 'cdg', artist: 'Ana', title: 'Song' };
        engine.analysis.maybeAnalyseTrack(track, { duration: 100, sampleRate: 44100 });
        // The first schedule fires at once, sees the busy
        // stage, and holds: no analysis while the song plays.
        await sleep(300);
        assert.strictEqual(analyseCalls, 0, 'no analysis mid-song');
        const deferLogs = LoadLog.entries().filter(e => e.event === 'track analysis deferred');
        assert.strictEqual(deferLogs.length, 1, 'the analysis deferral is logged once');

        // The song stops: the held pass runs, exactly once.
        engine.stopPlayback();
        const t0 = Date.now();
        while (analyseCalls === 0) {
            if (Date.now() - t0 > 3000) throw new Error('deferred analysis never ran');
            await sleep(25);
        }
        await sleep(150);
        assert.strictEqual(analyseCalls, 1, 'the held pass ran exactly once');
        assert.strictEqual(track.bpm, 121.5, 'the detected bpm landed on the record');
    } finally {
        stopLink(engine);
    }
});
