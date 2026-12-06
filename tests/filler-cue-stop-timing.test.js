// Tests for the Dec 6, 2026 cue fix (Bruce's v3.9.63 live
// test): cueing the next karaoke track killed the Spotify
// filler audibly ahead of the load's own stop, and a cue
// landing in a song's final seconds silenced the filler for
// the whole transition. Root causes in the shipped code:
//   (a) loadTrackLoad faded the filler out at LOAD START, so
//       the filler was silent for the entire load window
//       (a cold drive read runs 6-40 s) even though the cued
//       track only takes the stage at finishLoad, and a cue
//       whose load then failed had killed the music for
//       nothing. The stop (and cancelFade, which would
//       otherwise freeze the filler's fade-in ramp mid-level)
//       now runs at the load's commit point, just before
//       finishLoad: the filler plays until the cued track
//       actually takes the stage, no earlier.
//   (b) a cue load in flight blocked the filler at the track
//       end too: the silence onset's gate and onTrackEnded's
//       in-flight branch both refused, and loadTrack dropped
//       the staged pre-load, so no filler ever started for
//       that transition. onTrackEnded now starts the filler
//       for the load window (the commit point stops it at
//       the take), and a pre-load staged for the track still
//       on stage survives the cue so the window start can
//       fire it.
// The player runs whole in a vm (the
// tests/filler-load-gate.test.js pattern), with a zip whose
// getFile() only resolves when the test releases it: the
// slow drive from the bug report. Run with: npm test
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

// --- Part 1: the full player in a vm ------------------------------------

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
        // The filler deck's sources (the deck is the local
        // filler's own audio path; it plays buffer sources on
        // its own context).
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
        localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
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

async function makeZip() {
    const zip = new RealJSZip();
    zip.file('Artist - Title.mp3', crypto.randomBytes(64 * 1024));
    const cdg = Buffer.alloc(32 * 1024);
    for (let i = 0; i < cdg.length; i++) cdg[i] = i & 0xff;
    zip.file('Artist - Title.cdg', cdg);
    return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

// A zip file handle whose read only completes when the test
// releases it: the slow external drive from the bug report.
// release() is order-independent (releasing before the read
// starts still completes the read when it comes), and calls
// counts how many reads were started.
function slowZipHandle(zipBuf) {
    const h = {
        kind: 'file', name: 'Artist - Title.zip', calls: 0, _release: null, _released: false,
        getFile: () => {
            h.calls++;
            if (h._released) return Promise.resolve(zipBuf);
            return new Promise(res => { h._release = () => res(zipBuf); });
        },
        release: () => { h._released = true; if (h._release) h._release(); }
    };
    return h;
}

function fastZipHandle(zipBuf) {
    return { kind: 'file', name: 'Artist - Title.zip', getFile: async () => zipBuf };
}

function seedTrack(engine, fileHandle) {
    const folder = { kind: 'directory', name: 'Karaoke', values: async function* () { yield fileHandle; } };
    engine.setRootHandleForTest(folder, 'Karaoke');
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

// A zip file handle with a distinct name whose read only
// completes when the test releases it (see slowZipHandle).
function namedSlowZipHandle(zipBuf, name) {
    const h = {
        kind: 'file', name, calls: 0, _release: null, _released: false,
        getFile: () => {
            h.calls++;
            if (h._released) return Promise.resolve(zipBuf);
            return new Promise(res => { h._release = () => res(zipBuf); });
        },
        release: () => { h._released = true; if (h._release) h._release(); }
    };
    return h;
}

function namedFastZipHandle(zipBuf, name) {
    return { kind: 'file', name, getFile: async () => zipBuf };
}

// Seed one track + queue item against a folder that yields
// every given handle (the two-song transition test).
function seedTrackAgainst(engine, folder, trackId, queueId, zipName, singer) {
    const track = {
        id: trackId, kind: 'cdg', source: 'zip',
        _rel: [zipName],
        artist: 'Test Artist', title: 'Song ' + trackId,
        audioEntry: 'Artist - Title.mp3', graphicsEntry: 'Artist - Title.cdg'
    };
    engine.state.libraryById.set(trackId, track);
    engine.state.library.push(track);
    const item = { queueId, trackId, singer, artist: 'Test Artist', title: 'Song ' + trackId, kind: 'cdg', rotation: 1, paused: false };
    engine.state.queue.state.queue.push(item);
    return item;
}

test('cue during local filler: the filler plays through the load window and stops at the stage take', async () => {
    const engine = await loadEngine();
    await attachFillerWithSong(engine);
    await engine.setFiller(true);
    await waitFor(() => engine.isFillerCurrent() && engine.state.playing, 'the filler to be playing');
    const deck = engine.getFillerDeck();
    assert.ok(deck && deck.playing, 'precondition: the filler deck is sounding');
    const zipBuf = await makeZip();
    const slow = slowZipHandle(zipBuf);
    const item = seedTrack(engine, slow);
    const loadP = engine.loadTrack(item, true, 0, undefined, 60);
    await waitFor(() => slow.calls === 1, 'the karaoke drive read to start');
    await sleep(150);
    assert.strictEqual(engine.getFillerDeck(), deck, 'the same deck is still up during the load');
    assert.strictEqual(deck.playing, true, 'the deck is still playing during the load');
    assert.strictEqual(engine.isFillerCurrent(), true, 'the filler is untouched by the cue');
    slow.release();
    assert.strictEqual(await loadP, true, 'the load completes');
    assert.strictEqual(engine.getFillerDeck(), null, 'the filler stopped when the cued track took the stage');
    assert.strictEqual(engine.isFillerCurrent(), false, 'no filler remains over the song');
    assert.strictEqual(engine.state.current.trackId, 't1', 'the karaoke track is on stage');
    assert.strictEqual(engine.state.playing, true, 'the karaoke track is playing');
});

test('cue during Spotify filler: no pause and no duck during the load; the stop lands at the stage take', async () => {
    const engine = await loadEngine();
    const calls = { pause: 0, volumes: [] };
    engine.state.spotifyPlayer = {
        setVolume: (v) => { calls.volumes.push(v); return Promise.resolve(); },
        pause: () => { calls.pause++; return Promise.resolve(); },
        resume: () => Promise.resolve(),
        getCurrentState: async () => null
    };
    engine.state.spotifyFillerPlaying = true;
    const zipBuf = await makeZip();
    const slow = slowZipHandle(zipBuf);
    const item = seedTrack(engine, slow);
    const loadP = engine.loadTrack(item, true, 0, undefined, 60);
    await waitFor(() => slow.calls === 1, 'the karaoke drive read to start');
    await sleep(150);
    assert.strictEqual(calls.pause, 0, 'the SDK was not paused during the load');
    assert.strictEqual(engine.state.spotifyFillerPlaying, true, 'the filler is still marked playing during the load');
    assert.strictEqual(engine.getSpotifyFadeLevel(), 1, 'the Spotify fade level was not driven down during the load');
    slow.release();
    assert.strictEqual(await loadP, true, 'the load completes');
    assert.strictEqual(calls.pause, 1, 'the SDK was paused when the cued track took the stage');
    assert.strictEqual(engine.state.spotifyFillerPlaying, false, 'the filler is off after the take');
    assert.strictEqual(engine.state.current.trackId, 't1', 'the karaoke track is on stage');
    assert.strictEqual(engine.state.playing, true, 'the karaoke track is playing');
});

test('cue landing in a song\u2019s final seconds: the filler starts for the load window and stops at the take', async () => {
    const engine = await loadEngine();
    await engine.saveSetting('autoMusic', true);
    await attachFillerWithSong(engine);
    const zipBuf = await makeZip();
    const fast = namedFastZipHandle(zipBuf, 'One.zip');
    const slow = namedSlowZipHandle(zipBuf, 'Two.zip');
    const folder = { kind: 'directory', name: 'Karaoke', values: async function* () { yield fast; yield slow; } };
    engine.setRootHandleForTest(folder, 'Karaoke');
    const item1 = seedTrackAgainst(engine, folder, 't1', 'q1', 'One.zip', 'Singer One');
    engine.state.queue.state.nowPlaying = 'q1';
    assert.strictEqual(await engine.loadTrack(item1, true), true, 'the first song loads');
    assert.strictEqual(engine.state.playing, true, 'the first song is playing');
    // The next singer is added and cued only now, so no
    // background prefetch of it exists: the cue load below is
    // the one read of its file.
    const item2 = seedTrackAgainst(engine, folder, 't2', 'q2', 'Two.zip', 'Singer Two');
    const loadP = engine.loadTrack(item2, true, 0, undefined, 60);
    await waitFor(() => slow.calls === 1, 'the cue drive read to start');
    assert.strictEqual(engine.state.loadingQueueId, 'q2', 'the cue load is in flight');
    // The first song ends while the cue is still loading: the
    // filler starts for the load window instead of the
    // transition going silent.
    await engine.onTrackEnded();
    assert.strictEqual(engine.isFillerCurrent(), true, 'the filler started for the load window');
    assert.ok(engine.getFillerDeck(), 'the filler is on its deck during the window');
    assert.strictEqual(slow.calls, 1, 'the track end cued no second load');
    // The cue lands: the filler stops and the cued track
    // takes the stage.
    slow.release();
    assert.strictEqual(await loadP, true, 'the cue load completes');
    assert.strictEqual(engine.isFillerCurrent(), false, 'the filler stopped at the stage take');
    assert.strictEqual(engine.getFillerDeck(), null, 'the deck is down after the take');
    assert.strictEqual(engine.state.current.trackId, 't2', 'the cued track is on stage');
    assert.strictEqual(engine.state.playing, true, 'the cued track is playing');
});

test('a cue whose load fails leaves the filler playing', async () => {
    const engine = await loadEngine();
    await attachFillerWithSong(engine);
    await engine.setFiller(true);
    await waitFor(() => engine.isFillerCurrent() && engine.state.playing, 'the filler to be playing');
    // A corrupt zip: the read succeeds, the unzip fails, and
    // with no next item to skip to the load gives up. The
    // filler it would once have stopped at load start is
    // still playing.
    const badHandle = { kind: 'file', name: 'Artist - Title.zip', getFile: async () => Buffer.from('this is not a zip file') };
    const item = seedTrack(engine, badHandle);
    const ok = await engine.loadTrack(item, true, 0, undefined, 60);
    assert.strictEqual(ok, false, 'the corrupt load fails');
    assert.strictEqual(engine.isFillerCurrent(), true, 'the filler is still playing after the failed cue');
    assert.ok(engine.getFillerDeck(), 'the filler deck is still up');
    assert.strictEqual(engine.getFillerDeck().playing, true, 'the deck never stopped');
});
