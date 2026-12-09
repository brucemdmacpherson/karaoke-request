// Tests for the Dec 8, 2026 Flowers fix (1 of 3): a failed
// load frees the stage. Bruce's Dec 8, 2026 show: Flowers
// played from memory, he stopped it ~17 s in (Stop leaves the
// track loaded), and the re-cue went back to a karaoke drive
// that had stopped answering. The load failed, but the stopped
// track stayed on stage, so karaokeBusy() read true forever
// and even a manual filler start was skipped with "karaoke
// track loaded": no song and no filler, and Bruce finished
// the night on LYRX. A load failure for the track ON stage
// (same queue row, or the same library track cued again) now
// clears the stage and logs the clear, so the filler can
// start and cover. The guards are pinned too: a PLAYING track
// is never cleared by a failed load, and a different track's
// failure leaves the staged track alone.
//
// Loads the real player in a vm (the
// tests/filler-load-gate.test.js pattern). The failing re-cue
// is driven by swapping the karaoke folder for an empty one,
// so the load dies on the "file is no longer on the drive"
// throw into the same catch the drive-timeout rethrow lands
// in live.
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

// The load log persists through localStorage (lib/loadlog.js
// reads the global in this context), so the stub must really
// store, like tests/catalog-push-stage-hold.test.js.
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
    async decodeAudioData() { return { duration: 180, sampleRate: 44100, numberOfChannels: 2, length: 44100 * 180 }; }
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

function folderWith(handles) {
    return { kind: 'directory', name: 'Karaoke', values: async function* () { for (const h of handles) yield h; } };
}

function seedTrack(engine, fileHandle) {
    engine.setRootHandleForTest(folderWith([fileHandle]), 'Karaoke');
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
    return item;
}

async function attachFillerWithSong(engine) {
    const mp3 = new Blob([crypto.randomBytes(32 * 1024)], { type: 'audio/mpeg' });
    mp3.name = 'Filler Song.mp3';
    const fileHandle = { kind: 'file', name: 'Filler Song.mp3', getFile: async () => mp3 };
    const folder = { kind: 'directory', name: 'Filler', values: async function* () { yield fileHandle; } };
    engine.setFillerFolderHandleForTest(folder, 'Filler');
    await waitFor(() => engine.getFillerFiles().length === 1, 'the filler folder enumeration');
}

test('the Flowers replay: a failed re-cue of the stopped track on stage frees the stage and the filler can start', async () => {
    const engine = await loadEngine();
    await engine.saveSetting('autoMusic', true);
    const zipBuf = await makeZip();
    const handle = { kind: 'file', name: 'Artist - Title.zip', getFile: async () => zipBuf };
    const item = seedTrack(engine, handle);
    // Flowers plays, then the host stops it: Stop leaves the
    // track loaded on stage.
    assert.strictEqual(await engine.loadTrack(item, true), true, 'the first load succeeds');
    assert.strictEqual(engine.state.current.trackId, 't1', 'the track is on stage');
    assert.strictEqual(engine.state.playing, true, 'the track is playing');
    engine.stopPlayback();
    assert.ok(engine.state.current, 'Stop leaves the track loaded');
    assert.strictEqual(engine.state.playing, false, 'the track is stopped, not playing');
    assert.strictEqual(engine.karaokeBusy(), true, 'a stopped track on stage is karaoke-busy: the wedge state');
    // Arm the filler so a start CAN cover once the stage frees.
    // While wedged, turning the filler on starts nothing: the
    // manual-start gate reads the staged track and skips with
    // "karaoke track loaded" (the exact skip from Bruce's log).
    await attachFillerWithSong(engine);
    const skipAt = engine.__logCount();
    await engine.setFiller(true);
    assert.strictEqual(engine.state.current.trackId, 't1', 'the filler did not take the stage while wedged');
    assert.ok(engine.__logSince(skipAt).some(e => e.event === 'filler start skipped' && /karaoke track loaded/.test(e.detail || '')),
        'the manual filler start was skipped for the staged track, as in the live log');
    // The drive dies: the folder now answers with nothing, and
    // the host re-cues the same row. The load fails.
    engine.setRootHandleForTest(folderWith([]), 'Karaoke');
    const logAt = engine.__logCount();
    assert.strictEqual(await engine.loadTrack(item, true), false, 'the re-cue load fails with the drive gone');
    // The stage is free, the clear is logged, and the filler
    // can start and cover.
    assert.strictEqual(engine.state.current, null, 'the failed re-cue cleared the stage');
    assert.strictEqual(engine.karaokeBusy(), false, 'the stage no longer reads karaoke-busy');
    const entries = engine.__logSince(logAt);
    assert.ok(entries.some(e => e.event === 'load failed'), 'the failure itself is logged');
    assert.ok(entries.some(e => e.event === 'stage cleared after failed load'),
        'the stage clear is logged by name');
    assert.strictEqual(await engine.startFillerTrack(), true, 'a filler start is no longer skipped after the clear');
});

test('guard: a failed load never clears a track that is PLAYING', async () => {
    const engine = await loadEngine();
    const zipBuf = await makeZip();
    const handle = { kind: 'file', name: 'Artist - Title.zip', getFile: async () => zipBuf };
    const item = seedTrack(engine, handle);
    assert.strictEqual(await engine.loadTrack(item, true), true, 'the load succeeds');
    assert.strictEqual(engine.state.playing, true, 'the track is playing');
    // A re-cue attempt for the same row fails (drive gone)
    // while the track is sounding: the playing track stays.
    engine.setRootHandleForTest(folderWith([]), 'Karaoke');
    assert.strictEqual(await engine.loadTrack(item, true), false, 'the second load fails');
    assert.ok(engine.state.current, 'the playing track is still on stage');
    assert.strictEqual(engine.state.current.trackId, 't1');
    assert.strictEqual(engine.state.playing, true, 'and it is still playing');
});

test('guard: a different track\'s failed load leaves the staged track alone', async () => {
    const engine = await loadEngine();
    const zipBuf = await makeZip();
    const handle = { kind: 'file', name: 'Artist - Title.zip', getFile: async () => zipBuf };
    const item = seedTrack(engine, handle);
    assert.strictEqual(await engine.loadTrack(item, true), true, 'the first track loads');
    engine.stopPlayback();
    assert.ok(engine.state.current, 'the first track sits stopped on stage');
    // A second track whose file is not on the drive fails to
    // load: the staged track is untouched.
    const track2 = {
        id: 't2', kind: 'cdg', source: 'zip',
        _rel: ['Other - Song.zip'],
        artist: 'Other', title: 'Song',
        audioEntry: 'Other - Song.mp3', graphicsEntry: 'Other - Song.cdg'
    };
    engine.state.libraryById.set('t2', track2);
    engine.state.library.push(track2);
    const item2 = { queueId: 'q2', trackId: 't2', singer: 'Sam', artist: 'Other', title: 'Song', kind: 'cdg', rotation: 1, paused: false };
    engine.state.queue.state.queue.push(item2);
    const logAt = engine.__logCount();
    assert.strictEqual(await engine.loadTrack(item2, true), false, 'the second track cannot load');
    assert.ok(engine.state.current, 'the staged track survives another track\'s failure');
    assert.strictEqual(engine.state.current.trackId, 't1');
    assert.ok(!engine.__logSince(logAt).some(e => e.event === 'stage cleared after failed load'),
        'no stage clear was logged');
});

test('guard: the helper refuses a stale generation and an empty stage', async () => {
    const engine = await loadEngine();
    const item = { queueId: 'q1', trackId: 't1' };
    assert.strictEqual(engine.clearStageAfterFailedLoad(item, -1), false,
        'nothing on stage and a stale generation: no clear');
    assert.strictEqual(engine.state.current, null);
});
