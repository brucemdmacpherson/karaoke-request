// Tests for the silence-onset corrections (Dec 5, 2026,
// second live round on v3.9.58):
//
// 1. The onset fires BEFORE the audio end (the fade-up
//    lands on the silence instead of trailing it): 1 s as
//    first shipped in v3.9.59, fine-tuned to 2 s after
//    Bruce live-tested that build. The lib predicate side
//    lives in tests/audio-end.test.js.
// 2. The onset treats the manual-stop latch as the natural
//    track end does (clears it): Bruce stopped the filler
//    during Bop To The Top's load (18:15:36), the latch then
//    blocked that song's onset ("silence onset skipped
//    reason=... stop latch holds"), and the filler only
//    started after the track fully unloaded (18:17:42). His
//    words: "the auto filler is now not starting until 1
//    second after the track is unloaded. We moved backwards."
// 3. The filler PRE-LOAD (his addition): at audioEnd - 10 s
//    the next filler is staged silently (local: picked and
//    decoded; Spotify: connected, transferred, track list
//    resolved, everything but the play call), and at the fire
//    point the staged filler fires. Seek, pause, stop, a new
//    track load, or a filler stop cancels the pre-load.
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

// --- full-player harness (tests/audio-end.test.js shape) ---------------------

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
            getByteTimeDomainData: (arr) => { for (let i = 0; i < arr.length; i++) arr[i] = 128; }
        };
    }
    async decodeAudioData() { return syntheticDecodedBuffer(); }
}

function memoryStorage() {
    const m = new Map();
    return {
        getItem: (k) => (m.has(k) ? m.get(k) : null),
        setItem: (k, v) => { m.set(k, String(v)); },
        removeItem: (k) => { m.delete(k); }
    };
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
// attached; the filler mode turned on after the load (so the
// mode is on without anything having played yet).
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
    // Auto start now loads unchecked (the host enables it for
    // the session): these scenarios run with it on.
    await engine.saveSetting('autoMusic', true);
    await engine.setFiller(true); // mode on; the loaded song blocks an immediate start
    assert.strictEqual(engine.state.filler, true, 'filler mode on');
}

function stopLink(engine) {
    try { if (engine.state.link) engine.state.link.stop(); } catch (e) {}
}

function logHas(engine, event, detailPart) {
    return engine.__logEntries().some(e => e.event === event && (!detailPart || String(e.detail || '').includes(detailPart)));
}

// --- the Bop To The Top regression -------------------------------------------

test('a stop latch set during the track does not block its onset (Bop To The Top regression)', async () => {
    decodeTotalSec = 10; decodeAudibleSec = 6; // audioEnd ~6, fire point 4.0
    const engine = await loadEngine();
    try {
        await seedPlayingSong(engine);
        // Bruce pressed Stop filler while this track was
        // loading: the latch is set before the onset arrives.
        engine.state.fillerStopLatch = true;
        engine.setFilterPositionForTest(4.0); // the fire point: audioEnd - 2 s
        engine.checkAudioEndOnset();
        await waitFor(() => engine.isFillerCurrent(), 'the filler to start at the onset, on its own path');
        assert.strictEqual(engine.state.fillerStopLatch, false, 'the onset cleared the latch, as the natural end does');
        assert.ok(logHas(engine, 'silence onset stop latch cleared'), 'the latch clearing is logged');
        assert.ok(!logHas(engine, 'silence onset skipped'), 'the onset was not skipped');
        // The second audio path: at the fire point the filler
        // is sounding on its own path while the song is still
        // on stage, not yet sung. The song ends when its audio
        // end is reached, and the filler plays on.
        assert.strictEqual((engine.state.queue.state.sung || []).length, 0, 'the song is not marked sung at the fire point');
        assert.ok(engine.state.current && engine.state.current.trackId === 't1', 'the song is still the current track during the overlap');
        engine.setFilterPositionForTest(6.5); // past the audio end (~6)
        engine.checkAudioEndOnset();
        await waitFor(() => (engine.state.queue.state.sung || []).length === 1, 'the song to be marked sung when its audio end is reached');
        assert.ok(engine.isFillerCurrent(), 'the filler is still playing after the song ended');
    } finally {
        stopLink(engine);
    }
});

// --- the pre-load --------------------------------------------------------------

test('pre-load stages at audioEnd - 10 s silently and fires at audioEnd - 2 s with no second decode', async () => {
    decodeTotalSec = 40; decodeAudibleSec = 30; // audioEnd ~30, tail ~10
    const engine = await loadEngine();
    try {
        await seedPlayingSong(engine);
        const c = engine.state.current;
        assert.ok(Math.abs(c.audioEndSec - 30) < 0.1, 'audio end ~30s, got ' + c.audioEndSec);
        assert.strictEqual(engine.getAudioEndConstants().fireLeadS, 2, 'fire lead exposed as 2 s');
        assert.strictEqual(engine.getAudioEndConstants().preloadLeadS, 10, 'pre-load lead exposed as 10 s');

        engine.setFilterPositionForTest(19.5); // before the staging window (20 s)
        engine.checkFillerPreload();
        assert.strictEqual(engine.getFillerPreload(), null, 'nothing staged before the window');

        engine.setFilterPositionForTest(20.5); // inside the window
        engine.checkFillerPreload();
        await waitFor(() => logHas(engine, 'filler preload ready'), 'the pre-load to finish staging');
        const slot = engine.getFillerPreload();
        assert.ok(slot && slot.ready, 'a ready pre-load is staged');
        assert.ok(slot.local && slot.local.buffer, 'staging holds the decoded filler buffer');
        const stagedBuffer = slot.local.buffer;
        assert.strictEqual(engine.state.current.trackId, 't1', 'the karaoke track is still on stage');
        assert.ok(!logHas(engine, 'filler started'), 'nothing audible started during staging');

        engine.setFilterPositionForTest(28.0); // the fire point: audioEnd - 2 s
        engine.checkAudioEndOnset();
        await waitFor(() => engine.isFillerCurrent(), 'the pre-loaded filler to fire at the onset');
        // The second audio path: the filler fires onto the
        // deck while the song plays out its last audible
        // seconds, so at the fire point the song is not ended:
        // not sung, still the current track, and the deck is
        // sounding the pre-decoded buffer itself.
        assert.strictEqual((engine.state.queue.state.sung || []).length, 0, 'the song is not marked sung at the fire point');
        assert.strictEqual(engine.state.current.trackId, 't1', 'the karaoke track is still on stage during the overlap');
        const deck = engine.getFillerDeck();
        assert.ok(deck, 'the filler is playing on the deck');
        assert.strictEqual(deck.buffer, stagedBuffer,
            'the fire played the pre-decoded buffer itself (no second decode at the fire point)');
        assert.strictEqual(engine.getFillerPreload(), null, 'the pre-load slot was consumed');
        assert.ok(logHas(engine, 'silence onset filler live'), 'the overlap is logged');

        engine.setFilterPositionForTest(30.5); // past the audio end (~30)
        engine.checkAudioEndOnset();
        await waitFor(() => (engine.state.queue.state.sung || []).length === 1, 'the song to be marked sung at its audio end');
        assert.ok(engine.isFillerCurrent(), 'the filler is still playing after the song ended');
        assert.strictEqual(engine.getFillerDeck().buffer, stagedBuffer, 'the same deck entry is still sounding');
    } finally {
        stopLink(engine);
    }
});

test('pre-load is cancelled by a seek, a pause, and a filler stop', async () => {
    decodeTotalSec = 40; decodeAudibleSec = 30;
    const engine = await loadEngine();
    try {
        await seedPlayingSong(engine);
        const stage = async () => {
            engine.setFilterPositionForTest(20.5);
            engine.checkFillerPreload();
            await waitFor(() => engine.getFillerPreload() && engine.getFillerPreload().ready, 'the pre-load to stage');
        };
        await stage();
        engine.seekTo(5);
        assert.strictEqual(engine.getFillerPreload(), null, 'a seek cancels the pre-load');
        assert.ok(logHas(engine, 'filler preload cancelled', 'seek'), 'the seek cancellation is logged');

        await stage();
        engine.pausePlayback();
        assert.strictEqual(engine.getFillerPreload(), null, 'a pause cancels the pre-load');
        assert.ok(logHas(engine, 'filler preload cancelled', 'paused'), 'the pause cancellation is logged');

        // Resume the song so the next staging window is live
        // again, re-stage, then stop the filler.
        await engine.resumePlayback();
        await waitFor(() => engine.state.playing, 'the song to resume');
        await stage();
        await engine.setFiller(false);
        assert.strictEqual(engine.getFillerPreload(), null, 'a filler stop cancels the pre-load');
        assert.ok(logHas(engine, 'filler preload cancelled', 'filler stopped'), 'the stop cancellation is logged');
    } finally {
        stopLink(engine);
    }
});

test('a track with under 10 s of audible audio skips the pre-load stage', async () => {
    decodeTotalSec = 12; decodeAudibleSec = 9; // audioEnd ~9 < the 10 s lead
    const engine = await loadEngine();
    try {
        await seedPlayingSong(engine);
        engine.setFilterPositionForTest(0.5);
        engine.checkFillerPreload();
        await sleep(100);
        assert.strictEqual(engine.getFillerPreload(), null, 'no pre-load for a short track');
        assert.ok(!logHas(engine, 'filler preload requested'), 'no staging was requested');
    } finally {
        stopLink(engine);
    }
});

// --- Spotify staging: everything but the play call -----------------------------

test('spotify staging runs every step except the play call; firing is the play call', async () => {
    const stageSrc = APP_JS.match(/async function stageSpotifyFiller\(forPreload, forLoadWindow, startGen\) \{[\s\S]*?\n\}/);
    const fireSrc = APP_JS.match(/async function fireSpotifyFiller\(staged, fadeMs, forLoadWindow, startGen\) \{[\s\S]*?\n\}/);
    assert.ok(stageSrc && fireSrc, 'stage/fire functions found in app.js');
    const calls = { transfer: [], playOn: [] };
    const client = {
        transferPlayback: async (deviceId, play) => { calls.transfer.push([deviceId, play]); },
        setShuffle: async () => {},
        setRepeat: async () => {},
        getLikedTrackUris: async () => ['spotify:track:a', 'spotify:track:b'],
        getPlaylistTrackUris: async () => [],
        playOn: async (deviceId, spec) => { calls.playOn.push([deviceId, spec]); }
    };
    const sandbox = {
        console,
        state: {
            spotifyTokens: { access_token: 'x' },
            spotifyProfile: { product: 'premium' },
            settings: { spotifyPlaylistId: '' },
            current: { item: { queueId: 'q1' } }, // a karaoke track is playing: staging must still work
            loadingQueueId: null,
            spotifyFillerPlaying: false,
            spotifyPauseIntentional: false,
            spotifyLastTrackUri: ''
        },
        spotifyClient: () => client,
        ensureSpotifyPlayer: async () => 'dev1',
        spotifyPremiumOk: () => true,
        spotifyPlanState: () => 'premium',
        refreshSpotifyProfile: async () => {},
        lastSpotifyFillerTrackUri: '',
        fillerLog: () => {},
        spotifyFillerStatus: () => {},
        fillerSourceForLog: () => 'manual',
        spotifyPlaylistName: () => '',
        shuffleArray: (arr) => arr,
        applySpotifyVolume: () => {},
        fadeSpotifyTo: async () => {},
        verifySpotifyFillerPlaying: () => {},
        advanceSpotifyFillerIfStale: () => {},
        broadcastState: () => {},
        setFillerStatus: () => {},
        $: () => ({ textContent: '' }),
        window: { KaraokeSpotify: { shuffleUris: (u) => u.slice() } }
    };
    sandbox.window.state = sandbox.state;
    vm.createContext(sandbox);
    vm.runInContext('let fillerStartGen = 0;\n' + stageSrc[0] + '\n' + fireSrc[0] +
        '\nthis.__stage = stageSpotifyFiller; this.__fire = fireSpotifyFiller;', sandbox);

    const staged = await sandbox.__stage(true);
    assert.ok(staged, 'staging succeeded while a karaoke track plays');
    assert.deepStrictEqual(calls.transfer, [['dev1', false]], 'playback transferred, paused');
    assert.strictEqual(calls.playOn.length, 0, 'NO play call during staging');
    assert.ok(staged.playSpec && Array.isArray(staged.playSpec.uris) && staged.playSpec.uris.length === 2,
        'the play spec (Liked Songs URIs) was resolved during staging');

    // A cold start while a track is loaded still refuses at
    // the land-time re-check (v3.9.57 behavior preserved).
    assert.strictEqual(await sandbox.__stage(false, false, 0), null, 'a non-preload stage refuses while a track is loaded');
    assert.strictEqual(calls.playOn.length, 0, 'still no play call');

    sandbox.state.current = null; // the track ended: fire
    assert.strictEqual(await sandbox.__fire(staged, 1000, false, 0), true, 'the fire succeeds on an empty stage');
    assert.strictEqual(calls.playOn.length, 1, 'the fire is exactly the play call');
    assert.deepStrictEqual(calls.playOn[0][1], staged.playSpec, 'the fire plays the staged spec');
    assert.strictEqual(sandbox.state.spotifyFillerPlaying, true, 'the filler is marked playing');
});
