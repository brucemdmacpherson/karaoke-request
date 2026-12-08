// Tests for the Dec 6, 2026 filler start cancellation
// (Ken's v3.9.67 review, P2): a Stop pressed, or a singer
// taking the stage, while a filler start was still in flight
// could lose. The local path re-checked karaoke-busy only
// after the decode, and a Stop during the decode found no
// deck yet and did nothing, so the deck started after the
// stop; the Spotify path checked only before the play call,
// and a Stop during that call found spotifyFillerPlaying
// still false and did nothing, so the filler started after
// the stop and the late resolution could even resume the
// SDK after the stage was taken. The fix threads a start
// generation (fillerStartGen in app.js) through both start
// paths: every filler stop and stage takeover bumps it, and
// each land-time point (staging, decode, the play call, and
// just after the play call lands) re-checks the generation
// the start captured. The local tests run the whole player
// in a vm (the tests/filler-load-gate.test.js pattern) with
// the filler file's read held by the test; the Spotify
// tests extract the real setFiller and fireSpotifyFiller
// with a play call the test holds. Run with: npm test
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

// --- local path: a Stop during the start's read/decode ----

// Attach a filler folder whose one file's read only
// completes when the test releases it: the decode window
// from the bug report, held open.
async function attachHeldFiller(engine) {
    const held = { calls: 0, _release: null, _released: false };
    held.release = () => { held._released = true; if (held._release) held._release(); };
    const mp3 = {
        name: 'Filler Song.mp3',
        arrayBuffer: () => {
            held.calls++;
            if (held._released) return Promise.resolve(new ArrayBuffer(8));
            return new Promise(res => { held._release = () => res(new ArrayBuffer(8)); });
        }
    };
    const fileHandle = { kind: 'file', name: 'Filler Song.mp3', getFile: async () => mp3 };
    const folder = { kind: 'directory', name: 'Filler', values: async function* () { yield fileHandle; } };
    engine.setFillerFolderHandleForTest(folder, 'Filler');
    await waitFor(() => engine.getFillerFiles().length === 1, 'the filler folder enumeration');
    return held;
}

test('Stop during a local filler start (file still reading) cancels the start', async () => {
    const engine = await loadEngine();
    const held = await attachHeldFiller(engine);
    const startP = engine.setFiller(true);
    await waitFor(() => held.calls === 1, 'the filler file read to start');
    // The Stop lands while the start is still reading the
    // file: no deck exists yet, so the shipped stop had
    // nothing to stop and the deck started anyway.
    await engine.setFiller(false);
    assert.strictEqual(engine.state.fillerStopLatch, true, 'the stop latched as usual');
    held.release();
    await startP;
    assert.strictEqual(engine.getFillerDeck(), null, 'no deck started after the stop');
    assert.strictEqual(engine.isFillerCurrent(), false, 'the filler is not playing');
    assert.strictEqual(engine.state.playing, false, 'nothing is playing');
});

test('an undisturbed local filler start still plays (normal start unaffected)', async () => {
    const engine = await loadEngine();
    await attachFillerWithSong(engine);
    await engine.setFiller(true);
    await waitFor(() => engine.isFillerCurrent() && engine.state.playing, 'the filler to be playing');
    assert.ok(engine.getFillerDeck(), 'the deck is up');
    assert.strictEqual(engine.getFillerDeck().playing, true, 'the deck is sounding');
});

// --- Spotify path: a Stop during the play call --------------

// Brace-matching extractor (the spotify-filler-resume.test.js
// pattern): pulls one whole function out of app.js.
function extractBlock(src, startMarker) {
    const start = src.indexOf(startMarker);
    assert.notStrictEqual(start, -1, 'marker not found: ' + startMarker);
    const open = src.indexOf('{', start);
    let depth = 0;
    let inSingle = false, inDouble = false, inTemplate = false, inLine = false, inBlock = false, esc = false;
    for (let i = open; i < src.length; i++) {
        const ch = src[i], next = src[i + 1];
        if (inLine) { if (ch === '\n') inLine = false; continue; }
        if (inBlock) { if (ch === '*' && next === '/') { inBlock = false; i++; } continue; }
        if (inSingle) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '\'') inSingle = false; continue; }
        if (inDouble) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inDouble = false; continue; }
        if (inTemplate) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '`') inTemplate = false; continue; }
        if (ch === '/' && next === '/') { inLine = true; continue; }
        if (ch === '/' && next === '*') { inBlock = true; continue; }
        if (ch === '\'') { inSingle = true; continue; }
        if (ch === '"') { inDouble = true; continue; }
        if (ch === '`') { inTemplate = true; continue; }
        if (ch === '{') depth++;
        if (ch === '}') { depth--; if (depth === 0) return src.slice(start, i + 1); }
    }
    throw new Error('unbalanced braces after: ' + startMarker);
}

function extractFn(src, name, isAsync, args) {
    const re = new RegExp((isAsync ? 'async function ' : 'function ') + name +
        '\\(' + (args || '') + '\\) \\{[\\s\\S]*?\\n\\}');
    const m = src.match(re);
    assert.ok(m, 'expected to find ' + name + ' in app.js');
    return m[0];
}

// A harness with the REAL setFiller (the Stop) and the REAL
// fireSpotifyFiller + pauseSpotifyFiller, and a Spotify play
// call the test holds open.
function makeSpotifyStopHarness() {
    const fs = require('node:fs');
    const APP_JS = fs.readFileSync(require('node:path').join(__dirname, '..', 'public', 'player', 'app.js'), 'utf8');
    const logs = [];
    const calls = { pause: 0, resume: 0, playOn: 0 };
    const play = { _release: null, _released: false };
    const player = {
        pause: () => { calls.pause++; return Promise.resolve(); },
        resume: () => { calls.resume++; return Promise.resolve(); },
        setVolume: () => Promise.resolve(),
        getCurrentState: async () => null
    };
    const client = {
        playOn: () => {
            calls.playOn++;
            if (play._released) return Promise.resolve();
            return new Promise(res => { play._release = () => res(); });
        }
    };
    const els = {};
    const sandbox = {
        console,
        loadLog: (event, detail) => logs.push({ event: 'loadlog:' + event, detail }),
        state: {
            filler: true,
            fillerStopLatch: false,
            current: null,
            loadingQueueId: null,
            spotifyFillerPlaying: false,
            spotifyPauseIntentional: false,
            spotifyLastTrackUri: '',
            spotifyFillerLabel: '',
            spotifyPlayer: player,
            settings: {}
        },
        saveSetting: async () => {},
        // Dec 8, 2026: setFiller attempts filler audio
        // activation on a start; stubbed here (pinned in
        // tests/filler-audio-activation.test.js).
        attemptSpotifyActivation: () => {},
        updateFillerToggleBtn: () => {},
        startFillerTrack: async () => true,
        fadeOutFiller: async () => true,
        cancelFillerPreload: () => {},
        setFillerStatus: () => {},
        spotifyFillerStatus: () => {},
        spotifyConfirmClear: () => {},
        setNowSubLine: () => {},
        applySpotifyVolume: () => {},
        fadeSpotifyTo: async () => true,
        verifySpotifyFillerPlaying: () => {},
        advanceSpotifyFillerIfStale: () => {},
        broadcastState: () => {},
        $: (id) => els[id] || (els[id] = { textContent: '', style: {} }),
        Promise
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    const src = [
        "let fillerStartSource = '';",
        "let fillerStopReason = '';",
        "let fillerStartGen = 0;",
        // The stop-landing state setFiller reads and writes
        // (Dec 7, 2026): declared so the extracted function
        // runs against the same module state as in app.js.
        "let fillerStopping = false;",
        "let spotifyHealAttempted = false;",
        "let fillerFadeOutPromise = null;",
        "let spotifyFadeLevel = 1;",
        extractFn(APP_JS, 'fillerKindForLog', false),
        extractFn(APP_JS, 'fillerSourceForLog', false),
        extractFn(APP_JS, 'isFillerCurrent', false),
        extractFn(APP_JS, 'fillerPlayingKindForLog', false),
        extractFn(APP_JS, 'fillerLog', false, 'event, detail'),
        extractFn(APP_JS, 'setFiller', true, 'on'),
        extractBlock(APP_JS, 'function pauseSpotifyFiller() {'),
        extractBlock(APP_JS, 'async function fireSpotifyFiller(staged, fadeMs, forLoadWindow, startGen) {'),
        'this.__set = setFiller;',
        'this.__fire = fireSpotifyFiller;',
        // The exact statement the stage-takeover stop blocks
        // run (the track-load stop and the Play-press stop in
        // app.js), exposed so the late-resolution test can
        // issue a takeover against this harness.
        'this.__takeover = () => { fillerStartGen++; };'
    ].join('\n');
    vm.runInContext(src, sandbox);
    const staged = { client, deviceId: 'dev1', label: 'Liked Songs', playlistId: '', playSpec: { uris: ['spotify:track:a'] }, prevUri: '' };
    return {
        sandbox, logs, calls, staged,
        set: (on) => sandbox.__set(on),
        fire: (gen) => sandbox.__fire(staged, 1000, false, gen),
        takeover: () => sandbox.__takeover(),
        releasePlay: () => { play._released = true; if (play._release) play._release(); }
    };
}

test('Stop during a delayed Spotify start: the late play is paused at once and never resumes', async () => {
    const h = makeSpotifyStopHarness();
    const fireP = h.fire(0); // generation 0: the current one
    assert.strictEqual(h.calls.playOn, 1, 'the play call is in flight');
    // The host presses Stop while the play call is still out:
    // spotifyFillerPlaying is still false, so the shipped
    // stop had nothing to pause and the filler started when
    // the call landed.
    await h.set(false);
    h.releasePlay();
    assert.strictEqual(await fireP, false, 'the start reports cancelled');
    assert.strictEqual(h.calls.pause, 1, 'the device was paused the moment the late play landed');
    assert.strictEqual(h.calls.resume, 0, 'the SDK was never kicked after the stop');
    assert.strictEqual(h.sandbox.state.spotifyFillerPlaying, false, 'the filler is not marked playing');
    assert.ok(h.logs.some(l => l.event === 'loadlog:filler start cancelled'),
        'the cancellation is in Load Diagnostics: ' + JSON.stringify(h.logs));
});

test('a Spotify play resolving after a singer took the stage does not resume the SDK', async () => {
    const h = makeSpotifyStopHarness();
    const fireP = h.fire(0);
    assert.strictEqual(h.calls.playOn, 1, 'the play call is in flight');
    // A singer takes the stage while the play call is out:
    // the takeover stop runs (the generation bump in the
    // load/Play stop blocks) and the stage fills.
    h.takeover();
    h.sandbox.state.current = { item: { queueId: 'q9', title: 'Singer Song' } };
    h.releasePlay();
    assert.strictEqual(await fireP, false, 'the start reports cancelled');
    assert.strictEqual(h.calls.pause, 1, 'the late play was paused at once');
    assert.strictEqual(h.calls.resume, 0, 'the SDK was not resumed over the singer');
    assert.strictEqual(h.sandbox.state.spotifyFillerPlaying, false, 'the filler is not marked playing');
});

test('an undisturbed Spotify fire still starts (normal start unaffected)', async () => {
    const h = makeSpotifyStopHarness();
    h.releasePlay(); // the play call resolves at once
    assert.strictEqual(await h.fire(0), true, 'the fire succeeds');
    assert.strictEqual(h.sandbox.state.spotifyFillerPlaying, true, 'the filler is marked playing');
    assert.strictEqual(h.calls.resume, 1, 'the device was kicked as usual');
    assert.strictEqual(h.calls.pause, 0, 'nothing was paused');
});
