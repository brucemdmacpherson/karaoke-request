// Tests for the Dec 8, 2026 Flowers fix (2 of 3): the cued
// track's warm copy survives, so a re-cue plays from memory.
// Bruce's Dec 8, 2026 show: Flowers was prefetched and
// decoded, played from memory, stopped ~17 s in, and re-cued
// onto a drive that had stopped answering; the re-cue read
// the drive and died. Traced in the code: the load that took
// Flowers consumed the warm cache and DROPPED the entry
// (warmCache = null at the decode skip), so by the re-cue no
// in-memory copy existed outside the playing buffer, and the
// next-track prefetch for "Crazy" never even landed (its own
// drive read timed out). Consumption, not eviction, dropped
// the copy, so a prefetch-skip alone cannot fix it: the
// consumed entry now moves to a second, protected slot
// (stagedCache) at the load's commit point, keyed to the
// staged queue item, and a re-cue of that item re-enters
// through it with no drive read. The prefetch slot stays
// single and cycles as before, so the next track's instant
// start is preserved (asserted below).
//
// The spec's shape, driven end to end in the real player
// (vm, the tests/filler-load-gate.test.js pattern): cue track
// A warm, let the prefetch build for track B land, re-cue A
// with the drive dead for A, and A plays from memory.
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
    const engine = sandbox.window.__engine;
    engine.__logSince = (n) => LoadLog.entries().slice(n);
    engine.__logCount = () => LoadLog.entries().length;
    // Let the boot warm-up (empty queue) settle before seeding.
    await waitFor(() => engine.getWarmupInfo().done, 'the boot warm-up to finish');
    return engine;
}

async function makeZip(stem) {
    const zip = new RealJSZip();
    zip.file(stem + '.mp3', crypto.randomBytes(64 * 1024));
    const cdg = Buffer.alloc(32 * 1024);
    for (let i = 0; i < cdg.length; i++) cdg[i] = i & 0xff;
    zip.file(stem + '.cdg', cdg);
    return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

function countingHandle(name, buf) {
    const h = { kind: 'file', name, calls: 0, getFile: async () => { h.calls++; return buf; } };
    return h;
}

function deadHandle(name) {
    const h = {
        kind: 'file', name, calls: 0,
        getFile: async () => { h.calls++; throw new Error('The drive stopped answering'); }
    };
    return h;
}

function folderWith(handles) {
    return { kind: 'directory', name: 'Karaoke', values: async function* () { for (const h of handles) yield h; } };
}

const TRACK_A = { id: 't1', zipName: 'Alpha - One.zip', stem: 'Alpha - One', artist: 'Alpha', title: 'One' };
const TRACK_B = { id: 't2', zipName: 'Beta - Two.zip', stem: 'Beta - Two', artist: 'Beta', title: 'Two' };

function seedTwoTracks(engine, handleA, handleB) {
    engine.setRootHandleForTest(folderWith([handleA, handleB]), 'Karaoke');
    const mk = (t) => ({
        id: t.id, kind: 'cdg', source: 'zip', _rel: [t.zipName],
        artist: t.artist, title: t.title,
        audioEntry: t.stem + '.mp3', graphicsEntry: t.stem + '.cdg'
    });
    const trackA = mk(TRACK_A);
    const trackB = mk(TRACK_B);
    engine.state.libraryById.set('t1', trackA);
    engine.state.libraryById.set('t2', trackB);
    engine.state.library = [trackA, trackB];
    const itemA = { queueId: 'q1', trackId: 't1', singer: 'Harji & Lyss', artist: 'Alpha', title: 'One', kind: 'cdg', rotation: 1, paused: false };
    const itemB = { queueId: 'q2', trackId: 't2', singer: 'Sam', artist: 'Beta', title: 'Two', kind: 'cdg', rotation: 1, paused: false };
    engine.state.queue.state.queue.push(itemA, itemB);
    engine.state.queue.state.nowPlaying = 'q1';
    return { itemA, itemB };
}

test('cue A warm, prefetch B lands, re-cue A on a dead drive: A plays from memory with no drive read', async () => {
    const engine = await loadEngine();
    const bufA = await makeZip(TRACK_A.stem);
    const bufB = await makeZip(TRACK_B.stem);
    const handleA = countingHandle(TRACK_A.zipName, bufA);
    const handleB = countingHandle(TRACK_B.zipName, bufB);
    const { itemA, itemB } = seedTwoTracks(engine, handleA, handleB);
    // Warm A the way the boot warm-up does (the head of the
    // queue), so its first Play is a warm hit.
    await engine.warmUpPlayer();
    assert.strictEqual(engine.getWarmCache() && engine.getWarmCache().trackId, 't1', 'the warm-up prefetch cached A');
    assert.strictEqual(handleA.calls, 1, 'the prefetch read A once');
    // Cue A: a warm hit. The consumed entry must survive as
    // the staged track's retained copy.
    assert.strictEqual(await engine.loadTrack(itemA, true), true, 'A loads');
    assert.strictEqual(handleA.calls, 1, 'the warm load read nothing more from the drive');
    assert.strictEqual(engine.state.current.trackId, 't1', 'A is on stage');
    const staged = engine.getStagedCache();
    assert.ok(staged && staged.trackId === 't1' && staged.queueId === 'q1',
        'the consumed warm entry is retained as the staged copy');
    // The prefetch build for B runs (finishLoad aimed it) and
    // lands in the prefetch slot WITHOUT evicting A's copy.
    await waitFor(() => engine.getWarmCache() && engine.getWarmCache().trackId === 't2',
        'the next-track prefetch for B to land');
    assert.strictEqual(handleB.calls, 1, 'the prefetch read B once');
    assert.strictEqual(engine.getStagedCache().trackId, 't1', 'A\'s retained copy survived B\'s prefetch');
    // The host stops A, the drive dies for A, and A is
    // re-cued: it must play from the retained copy. The
    // replacement A handle throws on any read, so a drive
    // touch fails the load outright.
    engine.stopPlayback();
    const deadA = deadHandle(TRACK_A.zipName);
    const handleB2 = countingHandle(TRACK_B.zipName, bufB);
    engine.setRootHandleForTest(folderWith([deadA, handleB2]), 'Karaoke');
    const logAt = engine.__logCount();
    assert.strictEqual(await engine.loadTrack(itemA, true), true, 'the re-cue succeeds from memory');
    assert.strictEqual(deadA.calls, 0, 'the re-cue never touched the drive for A');
    assert.strictEqual(engine.state.current.trackId, 't1', 'A is on stage again');
    assert.strictEqual(engine.state.playing, true, 'A is playing');
    assert.ok(engine.__logSince(logAt).some(e => e.event === 'staged warm cache hit'),
        'the staged-cache hit is logged');
    // The normal flow is intact: B is still prefetched for
    // its turn and starts without a load-time drive read.
    await waitFor(() => engine.getWarmCache() && engine.getWarmCache().trackId === 't2',
        'the prefetch for B to re-aim after the re-cue');
    assert.strictEqual(await engine.loadTrack(itemB, true), true, 'B loads');
    assert.strictEqual(handleB2.calls, 1, 'B was read once, by its prefetch; the load itself read nothing');
    assert.strictEqual(engine.getStagedCache().trackId, 't2', 'the retained copy now belongs to B');
});

test('a cold first load stages no retained copy (the boundary of the fix)', async () => {
    const engine = await loadEngine();
    const bufA = await makeZip(TRACK_A.stem);
    const bufB = await makeZip(TRACK_B.stem);
    const handleA = countingHandle(TRACK_A.zipName, bufA);
    const handleB = countingHandle(TRACK_B.zipName, bufB);
    const { itemA } = seedTwoTracks(engine, handleA, handleB);
    // No warm-up: the first load is cold, so there is no warm
    // entry to retain. (The failed re-cue then falls to the
    // failed-load stage clear, covered by
    // tests/failed-load-frees-stage.test.js.)
    assert.strictEqual(await engine.loadTrack(itemA, true), true, 'the cold load succeeds');
    assert.strictEqual(handleA.calls, 1, 'the cold load read the drive');
    assert.strictEqual(engine.getStagedCache(), null, 'a cold load retains no staged copy');
});

test('the retained copy is keyed to the queue item: a new row for the same track loads cold', async () => {
    const engine = await loadEngine();
    const bufA = await makeZip(TRACK_A.stem);
    const bufB = await makeZip(TRACK_B.stem);
    const handleA = countingHandle(TRACK_A.zipName, bufA);
    const handleB = countingHandle(TRACK_B.zipName, bufB);
    const { itemA } = seedTwoTracks(engine, handleA, handleB);
    await engine.warmUpPlayer();
    assert.strictEqual(await engine.loadTrack(itemA, true), true, 'A loads warm');
    assert.ok(engine.getStagedCache(), 'the staged copy exists for q1');
    engine.stopPlayback();
    // A different queue row for the same track (a re-queue /
    // Sing Again shape) does not inherit q1's retained copy:
    // with the drive dead for A, its load fails instead of
    // silently reusing the other row's copy.
    const deadA = deadHandle(TRACK_A.zipName);
    engine.setRootHandleForTest(folderWith([deadA, handleB]), 'Karaoke');
    const itemA2 = { queueId: 'q9', trackId: 't1', singer: 'Harji & Lyss', artist: 'Alpha', title: 'One', kind: 'cdg', rotation: 2, paused: false };
    engine.state.queue.state.queue.push(itemA2);
    assert.strictEqual(await engine.loadTrack(itemA2, true), false, 'the new row cannot reuse the staged copy');
    assert.ok(deadA.calls >= 1, 'the new row\'s load really went to the drive');
});
