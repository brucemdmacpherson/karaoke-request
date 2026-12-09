// Tests for the filler second audio path (Dec 5, 2026,
// third live round on the filler):
//
// Bruce's direction: "there needs to be a second audio path
// for the filler that can play at the same time as the
// karaoke track." Before this change, local filler was not a
// second path at all: playFillerFile loaded the file through
// finishLoad as a pseudo queue item, so it played through
// the karaoke track's exact chain (SoundTouch pipeline,
// analyser, the one shared gainNode, the one fadeLevel) in
// the karaoke track's one slot. The two could never sound
// together, and at a silence onset the track was stopped and
// unloaded BEFORE the filler started, so any delay or
// failure in the fire chain landed as dead air while the log
// claimed the filler was playing (Bruce's OBS recording with
// audio, Dec 5 2026: two of three filler windows were
// digital silence end to end despite 'filler playing
// confirmed').
//
// The fix: local filler plays on the filler deck (its own
// AudioContext, its own gain wired straight to that
// context's destination, its own sources and fade counter),
// and the silence onset fires the filler at the fire point
// WITHOUT ending the karaoke track, which then plays out its
// last audible seconds under the filler's fade-up and is
// ended at its audio end. These tests prove:
//  1. the two paths share nothing (contexts, gains, wiring);
//  2. both paths are live simultaneously in the overlap
//     window, and karaoke pause/stop events do not cut the
//     deck;
//  3. the deck's own end-of-file runs the ordinary filler
//     restart flow;
//  4. the Spotify fire (the SDK device is the other filler
//     path) also lands beside the ending track at the onset,
//     and logs which path it is on.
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
const APP_JS = fs.readFileSync(path.join(PLAYER, 'app.js'), 'utf8');
const RealJSZip = require(path.join(PLAYER, 'vendor', 'jszip.min.js'));

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const SR = 44100;

async function waitFor(fn, label, timeoutMs) {
    const t0 = Date.now();
    while (Date.now() - t0 < (timeoutMs || 8000)) {
        if (fn()) return;
        await sleep(25);
    }
    throw new Error('timed out waiting for ' + label);
}

// --- full-player harness (tests/filler-preload.test.js shape) ----------------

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

let decodeTotalSec = 40;
let decodeAudibleSec = 30;

function syntheticDecodedBuffer() {
    const data = new Float32Array(Math.floor(decodeTotalSec * SR));
    const aud = Math.floor(decodeAudibleSec * SR);
    for (let i = 0; i < aud; i++) data[i] = 0.5 * Math.sin(2 * Math.PI * 440 * i / SR);
    return {
        numberOfChannels: 1,
        length: data.length,
        sampleRate: SR,
        duration: decodeTotalSec,
        getChannelData: () => data
    };
}

// A recording AudioContext: every instance, gain, source and
// connection is kept, so a test can prove which path a node
// belongs to and whether anything disconnected or stopped it.
class FakeAudioContext {
    constructor() {
        this.state = 'running';
        this.currentTime = 0;
        this.destination = { kind: 'destination', ctx: this };
        this.gains = [];
        this.sources = [];
        this.resumeCalls = 0;
        this.suspendCalls = 0;
        FakeAudioContext.instances.push(this);
    }
    resume() { this.resumeCalls++; this.state = 'running'; return Promise.resolve(); }
    suspend() { this.suspendCalls++; this.state = 'suspended'; return Promise.resolve(); }
    createGain() {
        const g = {
            gain: { value: 1 }, connectedTo: [], disconnected: false,
            connect: function (t) { this.connectedTo.push(t); },
            disconnect: function () { this.disconnected = true; }
        };
        this.gains.push(g);
        return g;
    }
    createBufferSource() {
        const s = {
            buffer: null, onended: null, started: false, stopped: false,
            connectedTo: [], disconnected: false,
            connect: function (t) { this.connectedTo.push(t); },
            disconnect: function () { this.disconnected = true; },
            start: function () { this.started = true; },
            stop: function () { this.stopped = true; }
        };
        this.sources.push(s);
        return s;
    }
    createAnalyser() {
        return {
            fftSize: 2048, connect: () => {}, disconnect: () => {},
            getByteTimeDomainData: (arr) => { for (let i = 0; i < arr.length; i++) arr[i] = 128; }
        };
    }
    async decodeAudioData() { return syntheticDecodedBuffer(); }
}
FakeAudioContext.instances = [];

function memoryStorage() {
    const m = new Map();
    return {
        getItem: (k) => (m.has(k) ? m.get(k) : null),
        setItem: (k, v) => { m.set(k, String(v)); },
        removeItem: (k) => { m.delete(k); }
    };
}

async function loadEngine() {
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
        sessionStorage: memoryStorage(),
        localStorage: memoryStorage(),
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
        KaraokeSearch: require(path.join(PLAYER, 'lib', 'search.js')),
        KaraokeQueue: require(path.join(PLAYER, 'lib', 'queue.js')),
        KaraokeFiles: require(path.join(PLAYER, 'lib', 'files.js')),
        KaraokeResolve: require(path.join(PLAYER, 'lib', 'resolve.js')),
        KaraokeServerLink: require(path.join(PLAYER, 'lib', 'serverlink.js')),
        KaraokeXmlWrite: require(path.join(PLAYER, 'lib', 'xmlwrite.js')),
        KaraokeSpotify: require(path.join(PLAYER, 'lib', 'spotify.js')),
        KaraokeOverlays: require(path.join(PLAYER, 'lib', 'overlays.js')),
        Ticker: require(path.join(PLAYER, 'lib', 'ticker.js')),
        Lrc: require(path.join(PLAYER, 'lib', 'lrc.js')),
        KaraokeWaveform: require(path.join(PLAYER, 'lib', 'waveform.js')),
        KaraokeKeyName: require(path.join(PLAYER, 'lib', 'keyname.js')),
        KaraokeSync: require(path.join(PLAYER, 'lib', 'sync.js')),
        KaraokeAudioEnd: require(path.join(PLAYER, 'lib', 'audioend.js'))
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    sandbox.self = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(PLAYER, 'lib', 'loadlog.js'), 'utf8'), sandbox);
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
    sandbox.window.__engine.setFilterPositionForTest = (seconds) => {
        // Buffered playback (Dec 9, 2026): the position no
        // longer lives on a pipeline filter; it derives from
        // the audio context clock, re-based via the player hook.
        sandbox.window.__engine.playback.setPositionForTest(seconds);
    };
    sandbox.window.__engine.__logEntries = () => sandbox.KaraokeLoadLog.entries();
    sandbox.window.__engine.__audioContexts = () => FakeAudioContext.instances;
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

// One singer playing; a filler folder with ONE playable mp3
// attached; the filler mode turned on after the load.
async function seedPlayingSong(engine) {
    const zipBuf = await makeZip();
    const zipFile = { kind: 'file', name: 'Artist - Title.zip', getFile: async () => zipBuf };
    const folder = { kind: 'directory', name: 'Karaoke', values: async function* () { yield zipFile; } };
    engine.setRootHandleForTest(folder, 'Karaoke');
    const mp3 = new Blob([crypto.randomBytes(32 * 1024)], { type: 'audio/mpeg' });
    mp3.name = 'Filler Song.mp3';
    const fillerFile = { kind: 'file', name: 'Filler Song.mp3', getFile: async () => mp3 };
    const fillerFolder = { kind: 'directory', name: 'Filler', values: async function* () { yield fillerFile; } };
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
    await engine.loadTrack(item, true);
    assert.ok(engine.state.current, 'track loaded');
    assert.strictEqual(engine.state.playing, true, 'track playing');
    await engine.saveSetting('autoMusic', true);
    await engine.saveSetting('fillerVolume', 0.8);
    await engine.setFiller(true); // mode on; the loaded song blocks an immediate start
    assert.strictEqual(engine.state.filler, true, 'filler mode on');
}

function stopLink(engine) {
    try { if (engine.state.link) engine.state.link.stop(); } catch (e) {}
}

function logHas(engine, event, detailPart) {
    return engine.__logEntries().some(e => e.event === event && (!detailPart || String(e.detail || '').includes(detailPart)));
}

// Stage the pre-load and fire it at the onset; returns once
// the deck is sounding in the overlap window.
async function fireOnsetIntoOverlap(engine) {
    engine.setFilterPositionForTest(20.5); // inside the staging window (audioEnd - 10 s)
    engine.checkFillerPreload();
    await waitFor(() => engine.getFillerPreload() && engine.getFillerPreload().ready, 'the pre-load to stage');
    engine.setFilterPositionForTest(28.0); // the fire point: audioEnd - 2 s
    engine.checkAudioEndOnset();
    await waitFor(() => !!engine.getFillerDeck(), 'the filler deck to start at the fire point');
}

// --- 1+2. separate paths, the overlap, and karaoke lifecycle immunity --------

test('the deck is a separate path: it sounds during the overlap and karaoke stop/pause events do not cut it', async () => {
    decodeTotalSec = 40; decodeAudibleSec = 30; // audioEnd ~30, tail ~10
    const engine = await loadEngine();
    try {
        await seedPlayingSong(engine);
        const karaokeCtx = engine.__audioContexts()[0];
        assert.ok(karaokeCtx, 'the karaoke context exists');
        const karaokeGain = karaokeCtx.gains[0];
        assert.ok(karaokeGain, 'the karaoke gain exists');
        const karaokeGainBefore = karaokeGain.gain.value;

        await fireOnsetIntoOverlap(engine);

        // The overlap: BOTH paths live at once. The karaoke
        // track is still loaded and playing; the deck is
        // sounding on its own path.
        const deck = engine.getFillerDeck();
        assert.ok(deck && deck.playing, 'the deck is playing');
        assert.ok(engine.state.current && engine.state.current.trackId === 't1', 'the karaoke track is still on stage');
        assert.strictEqual(engine.state.playing, true, 'the karaoke track is still playing');
        assert.strictEqual((engine.state.queue.state.sung || []).length, 0, 'the song is not sung yet: it ends at its audio end, not at the fire point');
        assert.ok(logHas(engine, 'silence onset filler live'), 'the overlap is logged');
        assert.ok(logHas(engine, 'filler audio path', 'independent filler deck'), 'the filler start logs which path it is on');

        // Separate paths, structurally: different contexts,
        // different gains, and the deck's wiring touches
        // nothing of the karaoke path's.
        const info = engine.getFillerAudioInfo();
        assert.strictEqual(info.separateContext, true, 'the deck has its own audio context');
        assert.strictEqual(info.gainIsKaraokeGain, false, 'the deck gain is not the karaoke gain');
        assert.notStrictEqual(info.context, karaokeCtx, 'the deck context is not the karaoke context');
        assert.strictEqual(deck.source.connectedTo.length, 1, 'the deck source connects to exactly one node');
        assert.strictEqual(deck.source.connectedTo[0], info.gain, 'the deck source connects to the deck gain');
        assert.deepStrictEqual(info.gain.connectedTo, [info.context.destination], 'the deck gain connects straight to its own context destination');
        assert.ok(!karaokeCtx.gains.includes(info.gain), 'the deck gain was not created on the karaoke context');
        assert.ok(!karaokeCtx.sources.includes(deck.source), 'the deck source was not created on the karaoke context');

        // The deck fades up on its own gain while the karaoke
        // gain is left exactly where it was.
        await waitFor(() => info.gain.gain.value > 0, 'the deck fade-up to raise the deck gain');
        assert.strictEqual(karaokeGain.gain.value, karaokeGainBefore, 'the karaoke gain is untouched by the filler start and fade');
        assert.strictEqual(engine.getFadeLevel(), 1, 'the karaoke fade level is untouched');

        // The deferred end: the position reaches the audio
        // end, the song is sung and unloaded, and the deck
        // plays straight through it.
        engine.setFilterPositionForTest(30.5);
        engine.checkAudioEndOnset();
        await waitFor(() => (engine.state.queue.state.sung || []).length === 1, 'the song to be marked sung at its audio end');
        assert.strictEqual(engine.state.current, null, 'the karaoke track is unloaded');
        assert.ok(logHas(engine, 'silence onset track end'), 'the deferred end is logged');
        assert.ok(logHas(engine, 'filler start skipped', 'already playing on its own path'), 'the track end did not restart the filler');
        assert.strictEqual(engine.getFillerDeck(), deck, 'the same deck entry is still live');
        assert.strictEqual(deck.source.stopped, false, 'the deck source was not stopped by the track end');
        assert.strictEqual(deck.source.disconnected, false, 'the deck source was not disconnected by the track end');
        assert.strictEqual(info.gain.disconnected, false, 'the deck gain was not disconnected by the track end');
        assert.strictEqual(info.context.suspendCalls, 0, 'the deck context was never suspended');

        // The transport stop in the gap reaches the deck only
        // as the deck's own pause (pausePlayback's deck arm:
        // the same pause the filler pseudo track used to get):
        // the source stops, the entry stays, and the filler
        // still reads as on stage. Nothing disconnects or
        // suspends the deck's path.
        engine.stopPlayback();
        assert.strictEqual(engine.getFillerDeck(), deck, 'the deck entry survives a transport stop in the gap');
        assert.strictEqual(deck.playing, false, 'the deck is paused by the transport stop');
        assert.ok(engine.isFillerCurrent(), 'the filler still reads as current while paused');
        assert.strictEqual(info.gain.disconnected, false, 'the deck gain was not disconnected by the stop');
        assert.strictEqual(info.context.suspendCalls, 0, 'the deck context was never suspended');

        // The next singer takes the stage: the load fades the
        // (paused) deck out through the ordinary filler stop
        // and clears it.
        const item2 = { queueId: 'q2', trackId: 't1', singer: 'Next', artist: 'Test Artist', title: 'Test Title', kind: 'cdg', rotation: 1, paused: false };
        engine.state.queue.state.queue.push(item2);
        await engine.loadTrack(item2, true);
        assert.strictEqual(engine.getFillerDeck(), null, 'the deck is cleared when the next singer loads');
        assert.ok(engine.state.current && engine.state.current.item.queueId === 'q2', 'the next song is on stage');
        assert.strictEqual(engine.state.playing, true, 'the next song is playing');
    } finally {
        stopLink(engine);
    }
});

test('pausing the karaoke track during the overlap does not touch the deck', async () => {
    decodeTotalSec = 40; decodeAudibleSec = 30;
    const engine = await loadEngine();
    try {
        await seedPlayingSong(engine);
        await fireOnsetIntoOverlap(engine);
        const deck = engine.getFillerDeck();
        assert.ok(deck && deck.playing, 'the deck is playing in the overlap');
        engine.pausePlayback();
        assert.strictEqual(engine.state.playing, false, 'the karaoke track is paused');
        assert.strictEqual(deck.playing, true, 'the deck is still playing');
        assert.strictEqual(deck.source.stopped, false, 'the deck source was not stopped by the karaoke pause');
        assert.strictEqual(engine.getFillerDeck(), deck, 'the same deck entry is live');
    } finally {
        stopLink(engine);
    }
});

// --- 3. the deck's end of file runs the ordinary filler flow -----------------

test('when the deck file ends, the ordinary track-end flow restarts the filler on the deck', async () => {
    decodeTotalSec = 40; decodeAudibleSec = 30;
    const engine = await loadEngine();
    try {
        await seedPlayingSong(engine);
        // End the song the ordinary way: the filler starts in
        // the gap, on the deck.
        await engine.onTrackEnded();
        await waitFor(() => !!engine.getFillerDeck(), 'the filler to start on the deck in the gap');
        const first = engine.getFillerDeck();
        assert.ok(first.playing, 'the deck is playing');
        assert.strictEqual(engine.state.current, null, 'no karaoke track is loaded in the gap');
        // The file reaches its end on its own.
        first.source.onended();
        await waitFor(() => {
            const d = engine.getFillerDeck();
            return !!d && d !== first && d.playing;
        }, 'the filler to restart on a fresh deck entry');
        const second = engine.getFillerDeck();
        assert.notStrictEqual(second.source, first.source, 'the restart plays a fresh source');
        assert.strictEqual(second.source.started, true, 'the restarted source started');
        assert.ok(engine.isFillerCurrent(), 'the filler is still current after the restart');
    } finally {
        stopLink(engine);
    }
});

// --- 4. the Spotify fire at the onset (extraction) -----------------------------

test('the spotify fire lands beside the ending track at the onset and logs its path', async () => {
    const fireSrc = APP_JS.match(/async function fireSpotifyFiller\(staged, fadeMs, forLoadWindow, startGen\) \{[\s\S]*?\n\}/);
    assert.ok(fireSrc, 'fire function found in app.js');
    const calls = { playOn: [] };
    const logs = [];
    const client = {
        playOn: async (deviceId, spec) => { calls.playOn.push([deviceId, spec]); }
    };
    const sandbox = {
        console,
        state: {
            current: { onsetFire: true, item: { queueId: 'q1', title: 'Ending Song' } }, // the onset's ending track
            loadingQueueId: null,
            spotifyFillerPlaying: false,
            spotifyPauseIntentional: false,
            spotifyLastTrackUri: ''
        },
        fillerLog: (event, detail) => { logs.push({ event, detail }); },
        fillerSourceForLog: () => 'auto-start (song ended)',
        applySpotifyVolume: () => {},
        fadeSpotifyTo: async () => {},
        broadcastState: () => {},
        verifySpotifyFillerPlaying: () => {},
        advanceSpotifyFillerIfStale: () => {},
        setFillerStatus: () => {},
        $: () => ({ textContent: '' })
    };
    vm.createContext(sandbox);
    vm.runInContext('let fillerStartGen = 0;\n' + fireSrc[0] + '\nthis.__fire = fireSpotifyFiller;', sandbox);
    const staged = { client, deviceId: 'dev1', label: 'Liked Songs', playlistId: '', playSpec: { uris: ['spotify:track:a'] } };

    assert.strictEqual(await sandbox.__fire(staged, 1000, false, 0), true, 'the fire succeeds while the ending track is still loaded');
    assert.strictEqual(calls.playOn.length, 1, 'the play call landed during the overlap');
    assert.strictEqual(sandbox.state.spotifyFillerPlaying, true, 'the filler is marked playing');
    assert.ok(logs.some(l => l.event === 'started'), 'the start is logged');
    assert.ok(logs.some(l => l.event === 'audio path' && String(l.detail).includes('outside the karaoke Web Audio graph')),
        'the start logs that the SDK device is its own path, outside the karaoke graph');

    // The same fire against an ordinary loaded track (not
    // the onset's ending track) still refuses, as before.
    sandbox.state.current = { item: { queueId: 'q2', title: 'Another Song' } };
    sandbox.state.spotifyFillerPlaying = false;
    assert.strictEqual(await sandbox.__fire(staged, 1000, false, 0), false, 'a fire beside an ordinary loaded track still refuses');
    assert.strictEqual(calls.playOn.length, 1, 'no second play call');
});

// --- 5. source pins --------------------------------------------------------------

test('source pins: the karaoke gain carries no filler term and the filler load no longer goes through finishLoad', () => {
    const gainSrc = APP_JS.match(/function applyGain\(\) \{[\s\S]*?\n\}/);
    assert.ok(gainSrc, 'applyGain found in app.js');
    assert.ok(!gainSrc[0].includes('isFillerCurrent'), 'applyGain no longer branches on the filler');
    assert.ok(!gainSrc[0].includes('fillerVolumeLevel'), 'applyGain no longer multiplies the filler volume in');
    const playSrc = APP_JS.match(/async function playFillerFile\(file, fadeMs, preDecoded, forLoadWindow, startGen\) \{[\s\S]*?\n\}/);
    assert.ok(playSrc, 'playFillerFile found in app.js');
    assert.ok(!playSrc[0].includes('finishLoad'), 'playFillerFile no longer loads the filler as a karaoke track');
    assert.ok(playSrc[0].includes('startFillerDeck'), 'playFillerFile starts the filler deck');
    assert.ok(playSrc[0].includes("fillerLog('audio path'"), 'playFillerFile logs the filler audio path');
    const deckSrc = APP_JS.match(/function startFillerDeck\(file, buffer, fadeMs\) \{[\s\S]*?\n\}/);
    assert.ok(deckSrc, 'startFillerDeck found in app.js');
    assert.ok(deckSrc[0].includes('source.connect(fillerGainNode)'), 'the deck source connects to the deck gain only');
    const ensureSrc = APP_JS.match(/function ensureFillerAudio\(\) \{[\s\S]*?\n\}/);
    assert.ok(ensureSrc, 'ensureFillerAudio found in app.js');
    assert.ok(ensureSrc[0].includes('fillerGainNode.connect(fillerCtx.destination)'), 'the deck gain connects straight to the deck context destination');
});
