// Stored audio end (Bruce, Dec 6, 2026): the audio end the
// player detects from the decoded buffer (lib/audioend.js)
// is saved onto the track's library record (audioEndMs, with
// audioEndManual marking a value the host set with the END
// readout in the TIME / BPM / KEY row), so a song that
// gets used a lot never needs re-detecting. Three linked
// behaviors are covered here:
//
//   1. Persistence: a fresh detection is written to the
//      record (IndexedDB through sanitiseTrack, the shape the
//      per-track write-through and the full upload both
//      send), a second load uses the stored value and logs
//      'audio end from library' instead of detecting again,
//      the prefetch path persists too, and the server library
//      file preserves both fields through the per-track
//      upsert and a full upload (the backup cleaner dropped
//      new fields once before; PR #124).
//   2. The waveform marker: drawn at the audio end's fraction
//      of the waveform width, full height, in its own colour,
//      and the END readout shows the effective end in the
//      whole-second m:ss style of TIME.
//   3. The manual override: the END readout is a
//      click-and-drag control (10 ms per pixel, 1 ms with
//      Shift; the waveform marker and the precise m:ss.mmm
//      readout track the drag live, persistence happens once
//      on release). A committed drag sets audioEndMs +
//      audioEndManual, the live holder and the silence-onset
//      timing move with it, detection never overwrites it,
//      it survives a reload from the library store and a
//      LYRX re-import, a double-click on the readout returns
//      the track to detection, and a zero-net drag, an
//      unloaded press, and junk / out-of-range values at the
//      setter behave sanely (PR #124: a rejection is
//      surfaced, never silent).
//   4. The auto-mark basis (Dec 6, 2026): the 90%
//      auto-mark-Sung rule measures against the effective
//      audio end above, not the full file duration, so a
//      song with a long repetitive outro counts as sung
//      once the host stops it past 90% of the audible part.
//      With no audio end resolved it falls back to the file
//      duration exactly as before, a manual END value moves
//      the mark point with it, an end that overruns the
//      duration is clamped to the duration, and with
//      neither length known nothing is marked.
//
// The harness merges the manual-key-entry one (event-capable
// fake DOM driving the real editors) with the audio-end one
// (zip-backed tracks, sine-then-silence decode double whose
// audible length tests can move between loads to prove a
// stored value is used instead of a fresh scan).
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const RealJSZip = require(path.join(ROOT, 'public', 'player', 'vendor', 'jszip.min.js'));
const Analysis = require(path.join(ROOT, 'public', 'player', 'lib', 'analysis.js'));
const Waveform = require(path.join(ROOT, 'public', 'player', 'lib', 'waveform.js'));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const SR = 44100;

// --- player harness (event-capable fake DOM) ---------------------------------

function makeElement() {
    const classes = new Set();
    const listeners = {};
    return {
        style: {}, textContent: '', innerHTML: '', className: '', dataset: {},
        src: '', currentTime: 0, paused: true, duration: 0, offsetWidth: 0,
        clientWidth: 800, clientHeight: 72,
        value: '', disabled: false, readyState: 0, max: 0, min: 0, checked: false,
        classList: {
            toggle: (c, force) => { if (force) classes.add(c); else classes.delete(c); },
            contains: (c) => classes.has(c),
            add: (c) => classes.add(c),
            remove: (c) => classes.delete(c)
        },
        appendChild: () => {}, removeChild: () => {},
        addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); },
        removeEventListener: () => {},
        __fire: (type, ev) => { for (const fn of (listeners[type] || [])) fn(ev || {}); },
        __listenerCount: (type) => (listeners[type] || []).length,
        getAttribute: () => null, setAttribute: () => {}, removeAttribute: () => {},
        getContext: () => ({ fillRect: () => {}, clearRect: () => {}, drawImage: () => {}, fillText: () => {} }),
        querySelector: () => null, querySelectorAll: () => [],
        play: async () => {}, pause: () => {}, load: () => {},
        focus: () => {}, blur: () => {}, click: () => {}, select: () => {},
        scrollIntoView: () => {},
        setPointerCapture: () => {},
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 72 })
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
        clearFillerHandle: async () => {},
        __tracks: tracks
    };
}

// Per-test decode shape: total length and how much of it is
// audible sine before the digital-silence tail.
let decodeTotalSec = 10;
let decodeAudibleSec = 6;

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
    createAnalyser() {
        return {
            fftSize: 2048, connect: () => {}, disconnect: () => {},
            getByteTimeDomainData: (arr) => { for (let i = 0; i < arr.length; i++) arr[i] = 128; }
        };
    }
    createBufferSource() {
        // Buffered playback (Dec 9, 2026): the karaoke path
        // plays through a plain buffer source.
        return { buffer: null, onended: null, connect: () => {}, disconnect: () => {}, start: () => {}, stop: () => {} };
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
    const db = makeDb();
    let putCount = 0;
    const origPut = db.putTrack;
    db.putTrack = async (t) => { putCount++; return origPut(t); };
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
        KaraokeDB: db,
        LyrixXml: require(path.join(ROOT, 'public', 'player', 'lib', 'xml.js')),
        KaraokeSearch: require(path.join(ROOT, 'public', 'player', 'lib', 'search.js')),
        KaraokeQueue: require(path.join(ROOT, 'public', 'player', 'lib', 'queue.js')),
        KaraokeFiles: require(path.join(ROOT, 'public', 'player', 'lib', 'files.js')),
        KaraokeResolve: require(path.join(ROOT, 'public', 'player', 'lib', 'resolve.js')),
        KaraokeServerLink: require(path.join(ROOT, 'public', 'player', 'lib', 'serverlink.js')),
        KaraokeXmlWrite: require(path.join(ROOT, 'public', 'player', 'lib', 'xmlwrite.js')),
        KaraokeSpotify: require(path.join(ROOT, 'public', 'player', 'lib', 'spotify.js')),
        KaraokeOverlays: require(path.join(ROOT, 'public', 'player', 'lib', 'overlays.js')),
        Ticker: require(path.join(ROOT, 'public', 'player', 'lib', 'ticker.js')),
        Lrc: require(path.join(ROOT, 'public', 'player', 'lib', 'lrc.js')),
        KaraokeWaveform: Waveform,
        KaraokeKeyName: require(path.join(ROOT, 'public', 'player', 'lib', 'keyname.js')),
        KaraokeSync: require(path.join(ROOT, 'public', 'player', 'lib', 'sync.js')),
        KaraokeAnalysis: Analysis,
        KaraokeAudioEnd: require(path.join(ROOT, 'public', 'player', 'lib', 'audioend.js'))
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    sandbox.self = sandbox;
    vm.createContext(sandbox);
    // The load log runs inside the context so its localStorage
    // is the in-memory stub and tests can read entries back.
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'public', 'player', 'lib', 'loadlog.js'), 'utf8'), sandbox);
    let code = fs.readFileSync(path.join(ROOT, 'public', 'player', 'app.js'), 'utf8');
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
    engine.setFilterPositionForTest = (seconds) => {
        // Buffered playback (Dec 9, 2026): the position no
        // longer lives on a pipeline filter; it derives from
        // the audio context clock, re-based via the player hook.
        engine.playback.setPositionForTest(seconds);
    };
    engine.__logEntries = () => sandbox.KaraokeLoadLog.entries();
    return { engine, els, db, sandbox, putCount: () => putCount };
}

async function makeZip() {
    const zip = new RealJSZip();
    zip.file('Artist - Title.mp3', crypto.randomBytes(64 * 1024));
    const cdg = Buffer.alloc(32 * 1024);
    for (let i = 0; i < cdg.length; i++) cdg[i] = i & 0xff;
    zip.file('Artist - Title.cdg', cdg);
    return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

function trackShape(over) {
    return Object.assign({
        id: 't1', kind: 'cdg', source: 'zip',
        _rel: ['Artist - Title.zip'],
        artist: 'Test Artist', title: 'Test Title',
        audioEntry: 'Artist - Title.mp3', graphicsEntry: 'Artist - Title.cdg',
        lyrxPitchKey: '', durationMs: 10000,
        // The analysis pass is not what these tests exercise;
        // stamp the record so it stays out of the way (the
        // manual-key suite's seed does the same).
        autoAnalysed: true, analysisVersion: Analysis.ANALYSIS_VERSION
    }, over || {});
}

function queueItemFor(track, queueId) {
    return {
        queueId: queueId || 'q1', trackId: track.id, singer: 'Bruce',
        artist: track.artist, title: track.title, kind: 'cdg', rotation: 1, paused: false
    };
}

// One singer queued with the given track loaded (not
// autoplayed): the decode double decides its audio end.
async function seedAndLoad(ctx, track, extraItems) {
    const zipBuf = await makeZip();
    const zipFile = { kind: 'file', name: 'Artist - Title.zip', getFile: async () => zipBuf };
    const folder = { kind: 'directory', name: 'Karaoke', values: async function* () { yield zipFile; } };
    ctx.engine.setRootHandleForTest(folder, 'Karaoke');
    ctx.engine.state.libraryById.set(track.id, track);
    ctx.engine.state.library = [track];
    const item = queueItemFor(track);
    ctx.engine.state.queue.state.queue.push(item);
    for (const extra of (extraItems || [])) {
        ctx.engine.state.libraryById.set(extra.track.id, extra.track);
        ctx.engine.state.library.push(extra.track);
        ctx.engine.state.queue.state.queue.push(extra.item);
    }
    ctx.engine.state.queue.state.nowPlaying = item.queueId;
    assert.strictEqual(await ctx.engine.loadTrack(item, false), true, 'the seed track loaded');
    return item;
}

// The same, playing, with the filler startable (an attached,
// empty filler folder and auto music on): the onset test's
// shape, from the audio-end suite.
async function seedPlaying(ctx, track) {
    const zipBuf = await makeZip();
    const zipFile = { kind: 'file', name: 'Artist - Title.zip', getFile: async () => zipBuf };
    const folder = { kind: 'directory', name: 'Karaoke', values: async function* () { yield zipFile; } };
    ctx.engine.setRootHandleForTest(folder, 'Karaoke');
    const fillerFolder = { kind: 'directory', name: 'Filler', values: async function* () {} };
    ctx.engine.setFillerFolderHandleForTest(fillerFolder, 'Filler');
    ctx.engine.state.libraryById.set(track.id, track);
    ctx.engine.state.library = [track];
    const item = queueItemFor(track);
    ctx.engine.state.queue.state.queue.push(item);
    ctx.engine.state.queue.state.nowPlaying = item.queueId;
    await ctx.engine.saveSetting('autoMusic', true);
    await ctx.engine.setFiller(true);
    await ctx.engine.loadTrack(item, true);
    assert.ok(ctx.engine.state.current, 'track loaded');
    assert.strictEqual(ctx.engine.state.playing, true, 'track playing');
    return item;
}

function stopLink(engine) {
    try { if (engine.state.link) engine.state.link.stop(); } catch (e) {}
}

// Drive the real END drag control: press on the readout,
// move by dx pixels (optionally with Shift for the fine
// rate), and release, like the host would. Separate steps
// are available to tests that assert mid-drag state.
const END_DRAG_START_X = 200;
function endPointerDown(ctx, x) {
    ctx.els.endLabel.__fire('pointerdown', { clientX: x === undefined ? END_DRAG_START_X : x, pointerId: 1, preventDefault: () => {} });
}
function endPointerMove(ctx, x, shiftKey) {
    ctx.els.endLabel.__fire('pointermove', { clientX: x, pointerId: 1, shiftKey: !!shiftKey });
}
function endPointerUp(ctx) {
    ctx.els.endLabel.__fire('pointerup', { pointerId: 1 });
}
async function dragEnd(ctx, dx, opts) {
    const o = opts || {};
    endPointerDown(ctx);
    if (dx) endPointerMove(ctx, END_DRAG_START_X + dx, o.shiftKey);
    endPointerUp(ctx);
    await sleep(30);
}

function logHas(ctx, event, part) {
    return ctx.engine.__logEntries().some(e => e.event === event && (!part || String(e.detail || '').includes(part)));
}

const until = async (fn, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) { if (fn()) return true; await sleep(10); }
    return fn();
};


// --- lib/waveform.js: the time parser and the marker math --------------------

test('waveform parseTimeInput reads m:ss and plain seconds and refuses junk', () => {
    const parse = Waveform.parseTimeInput;
    assert.strictEqual(typeof parse, 'function');
    assert.strictEqual(parse('4:17'), 257);
    assert.strictEqual(parse('0:06'), 6);
    assert.strictEqual(parse('1:02.5'), 62.5);
    assert.strictEqual(parse('90'), 90);
    assert.strictEqual(parse(' 2:00 '), 120);
    assert.strictEqual(parse('abc'), null);
    assert.strictEqual(parse(''), null);
    assert.strictEqual(parse('4:60'), null, 'a seconds part of 60 is not a time');
    assert.strictEqual(parse('4:'), null);
    assert.strictEqual(parse('-30'), null);
    assert.strictEqual(parse('0'), null, 'zero is no end at all');
    assert.strictEqual(parse('0:00'), null);
    assert.strictEqual(parse(null), null);
});

test('waveform audioEndMarkerX places the marker at the end fraction of the width', () => {
    const markerX = Waveform.audioEndMarkerX;
    assert.strictEqual(typeof markerX, 'function');
    assert.strictEqual(markerX(6, 10, 800), 480);
    assert.strictEqual(markerX(5, 10, 800), 400);
    assert.strictEqual(markerX(0, 10, 800), -1, 'an end of zero is no audible audio: nothing to mark');
    assert.strictEqual(markerX(10, 10, 800), 800);
    assert.strictEqual(markerX(12, 10, 800), 800, 'an end past the duration clamps to the right edge');
    assert.strictEqual(markerX(-1, 10, 800), -1);
    assert.strictEqual(markerX(NaN, 10, 800), -1);
    assert.strictEqual(markerX(6, 0, 800), -1);
    assert.strictEqual(markerX(6, 10, 0), -1);
});

test('waveform dragAudioEndSec moves the end in milliseconds and clamps to the track', () => {
    const drag = Waveform.dragAudioEndSec;
    assert.strictEqual(typeof drag, 'function');
    assert.strictEqual(Waveform.DRAG_MS_PER_PX, 10, 'the standard rate is 10 ms per pixel');
    assert.strictEqual(Waveform.DRAG_FINE_MS_PER_PX, 1, 'the Shift rate is 1 ms per pixel');
    assert.strictEqual(drag(6, 30, 10, false), 6.3, '30 px right at 10 ms/px is +0.300 s');
    assert.strictEqual(drag(6, -100, 10, false), 5, '100 px left is -1.000 s');
    assert.strictEqual(drag(6, 1, 10, false), 6.01, 'one pixel is a full 10 ms step');
    assert.strictEqual(drag(6, 100, 10, true), 6.1, 'Shift drags at 1 ms/px: 100 px is +0.100 s');
    assert.strictEqual(drag(6, -10000, 10, false), 0, 'the drag clamps at the track start');
    assert.strictEqual(drag(6, 10000, 10, false), 10, 'the drag clamps at the track duration');
    assert.strictEqual(drag(6, 10000, 0, false), 106, 'an unknown duration clamps only at zero');
    assert.strictEqual(drag(6, 0, 10, false), 6, 'no travel, no change');
});

test('waveform formatTimeMs shows the precise m:ss.mmm the END drag displays', () => {
    const fmt = Waveform.formatTimeMs;
    assert.strictEqual(typeof fmt, 'function');
    assert.strictEqual(fmt(6.3), '0:06.300');
    assert.strictEqual(fmt(257.123), '4:17.123');
    assert.strictEqual(fmt(5), '0:05.000');
    assert.strictEqual(fmt(0), '0:00.000');
});

// --- persistence: detection saves, the stored value is used ------------------

test('player: a fresh detection is saved onto the track record and into the library store', async () => {
    decodeTotalSec = 10; decodeAudibleSec = 6;
    const ctx = await loadEngine();
    try {
        const track = trackShape();
        await seedAndLoad(ctx, track);
        const c = ctx.engine.state.current;
        assert.ok(Math.abs(c.audioEndSec - 6) < 0.06, 'the end was detected at ~6s, got ' + c.audioEndSec);
        assert.ok(logHas(ctx, 'audio end detected'), 'the detection is logged as a detection');
        assert.ok(!logHas(ctx, 'audio end from library'), 'nothing was read from the library on a first load');
        assert.ok(Math.abs(track.audioEndMs - 6000) < 60, 'the record carries the detected end, got ' + track.audioEndMs);
        assert.ok(!track.audioEndManual, 'a detected value is not marked manual');
        const stored = ctx.db.__tracks.find(t => t.id === 't1');
        assert.ok(stored && Math.abs(stored.audioEndMs - 6000) < 60, 'the value reached the library store');
        assert.ok(!stored.audioEndManual);
        // The write-through shape: sanitiseTrack is what the
        // per-track upsert and the full upload both send.
        const clean = ctx.engine.sync.sanitiseTrack(track);
        assert.strictEqual(clean.audioEndMs, track.audioEndMs, 'sanitiseTrack keeps the stored end');
        assert.strictEqual(clean.audioEndManual, false);
        // And the END readout shows it in the TIME display style.
        assert.strictEqual(ctx.els.endLabel.textContent, '0:06');
    } finally { stopLink(ctx.engine); }
});

test('player: a second load uses the stored audio end and does not detect again', async () => {
    decodeTotalSec = 10; decodeAudibleSec = 6;
    const ctx = await loadEngine();
    try {
        const track = trackShape();
        const item = await seedAndLoad(ctx, track);
        const storedMs = track.audioEndMs;
        // The file under the record now decodes differently: a
        // fresh scan would find the end at ~8s. The stored
        // value must win and the scan must not run.
        decodeAudibleSec = 8;
        const loggedBefore = ctx.engine.__logEntries().length;
        assert.strictEqual(await ctx.engine.loadTrack(item, false), true);
        const c = ctx.engine.state.current;
        assert.ok(Math.abs(c.audioEndSec - storedMs / 1000) < 0.001,
            'the holder end is the stored value, got ' + c.audioEndSec);
        const fresh = ctx.engine.__logEntries().slice(loggedBefore);
        assert.ok(fresh.some(e => e.event === 'audio end from library' && String(e.detail || '').includes('stored detection')),
            'the log shows the stored value was used');
        assert.ok(!fresh.some(e => e.event === 'audio end detected'), 'no second detection ran');
        assert.strictEqual(track.audioEndMs, storedMs, 'the stored value was not rewritten');
    } finally { stopLink(ctx.engine); }
});

test('player: the prefetch path persists the detected end for the warmed track too', async () => {
    decodeTotalSec = 10; decodeAudibleSec = 6;
    const ctx = await loadEngine();
    try {
        const t1 = trackShape();
        const t2 = trackShape({ id: 't2', title: 'Second Song' });
        await seedAndLoad(ctx, t1, [{ track: t2, item: queueItemFor(t2, 'q2') }]);
        const warmed = await until(() => {
            const cache = ctx.engine.getWarmCache();
            return cache && cache.trackId === 't2' && typeof cache.audioEndSec === 'number';
        });
        assert.ok(warmed, 'the next track was prefetched with an audio end');
        assert.ok(Math.abs(t2.audioEndMs - 6000) < 60,
            'the prefetched detection was saved on the record, got ' + t2.audioEndMs);
        const stored = ctx.db.__tracks.find(t => t.id === 't2');
        assert.ok(stored && Math.abs(stored.audioEndMs - 6000) < 60, 'and in the library store');
    } finally { stopLink(ctx.engine); }
});

// --- the waveform marker ------------------------------------------------------

test('player: the waveform draws the audio-end marker at the end fraction, full height', async () => {
    decodeTotalSec = 10; decodeAudibleSec = 6;
    const ctx = await loadEngine();
    try {
        const calls = [];
        const recorder = {
            fillStyle: '', strokeStyle: '', lineWidth: 1, font: '', textBaseline: '',
            clearRect() {}, fillText() {}, drawImage() {}, beginPath() {}, fill() {},
            fillRect(x, y, w, h) { calls.push({ fillStyle: this.fillStyle, x, y, w, h }); }
        };
        const waveEl = ctx.sandbox.document.getElementById('waveform');
        waveEl.getContext = () => recorder;
        const track = trackShape();
        await seedAndLoad(ctx, track);
        calls.length = 0;
        // Force a redraw: pressing on the END readout starts
        // a drag, which redraws with the marker in place (the
        // release is a zero-net drag and writes nothing).
        endPointerDown(ctx);
        endPointerUp(ctx);
        const marker = calls.find(c2 => c2.fillStyle === '#ff5252');
        assert.ok(marker, 'a marker bar was drawn in the marker colour');
        assert.ok(Math.abs(marker.x - 480) <= 2, 'the marker sits at 60% of the 800px waveform, got x=' + marker.x);
        assert.strictEqual(marker.y, 0);
        assert.strictEqual(marker.h, 72, 'the marker spans the full waveform height');
        assert.ok(marker.w >= 1 && marker.w <= 3, 'the marker is a thin bar, got w=' + marker.w);
    } finally { stopLink(ctx.engine); }
});

test('player: the waveform end marker is not draggable; waveform drags still seek only', async () => {
    decodeTotalSec = 10; decodeAudibleSec = 6;
    const ctx = await loadEngine();
    try {
        const track = trackShape();
        await seedAndLoad(ctx, track);
        const detectedMs = track.audioEndMs;
        const waveEl = ctx.sandbox.document.getElementById('waveform');
        // Press right on the marker's x (480 of 800) and drag:
        // the waveform's own contract is seek, and it must not
        // touch the audio end.
        waveEl.__fire('pointerdown', { clientX: 480, pointerId: 7, preventDefault: () => {} });
        assert.strictEqual(ctx.engine.state.seeking, true, 'the waveform press starts a seek');
        waveEl.__fire('pointermove', { clientX: 240, pointerId: 7 });
        waveEl.__fire('pointerup', { pointerId: 7 });
        await sleep(30);
        assert.strictEqual(ctx.engine.state.seeking, false, 'the seek finished on release');
        assert.strictEqual(track.audioEndMs, detectedMs, 'the audio end did not move with the waveform drag');
        assert.ok(!track.audioEndManual, 'no manual mark from a waveform drag');
        assert.ok(!logHas(ctx, 'audio end set manually'), 'nothing about the drag was saved as an end edit');
        assert.ok(Math.abs(ctx.engine.state.current.audioEndSec - 6) < 0.06, 'the holder end is still the detected one');
    } finally { stopLink(ctx.engine); }
});

// --- the manual override ------------------------------------------------------

test('player: a committed END drag saves, marks, updates the live holder and the readout', async () => {
    decodeTotalSec = 10; decodeAudibleSec = 6;
    const ctx = await loadEngine();
    try {
        const track = trackShape();
        await seedAndLoad(ctx, track);
        await dragEnd(ctx, -100); // 100 px left at 10 ms/px: 6s -> 5s
        assert.strictEqual(track.audioEndMs, 5000, 'the dragged end is on the record');
        assert.strictEqual(track.audioEndManual, true, 'and marked manual');
        const stored = ctx.db.__tracks.find(t => t.id === 't1');
        assert.strictEqual(stored.audioEndMs, 5000, 'the drag reached the library store');
        assert.strictEqual(stored.audioEndManual, true);
        assert.strictEqual(ctx.engine.state.current.audioEndSec, 5, 'the live holder moved to the dragged end');
        assert.strictEqual(ctx.engine.state.current.audioTailSec, 5, 'the tail is the rest of the track');
        assert.strictEqual(ctx.els.endLabel.textContent, '0:05', 'the readout settles back to m:ss showing the dragged end');
        assert.ok(logHas(ctx, 'audio end set manually'), 'the drag save is logged');
    } finally { stopLink(ctx.engine); }
});

test('player: during an END drag the marker and precise readout move live, and nothing persists until release', async () => {
    decodeTotalSec = 10; decodeAudibleSec = 6;
    const ctx = await loadEngine();
    try {
        const calls = [];
        const recorder = {
            fillStyle: '', strokeStyle: '', lineWidth: 1, font: '', textBaseline: '',
            clearRect() {}, fillText() {}, drawImage() {}, beginPath() {}, fill() {},
            fillRect(x, y, w, h) { calls.push({ fillStyle: this.fillStyle, x, y, w, h }); }
        };
        const waveEl = ctx.sandbox.document.getElementById('waveform');
        waveEl.getContext = () => recorder;
        const track = trackShape();
        await seedAndLoad(ctx, track);
        const detectedMs = track.audioEndMs;
        const putsBefore = ctx.putCount();
        endPointerDown(ctx);
        endPointerMove(ctx, END_DRAG_START_X + 30); // +30 px: 6s -> 6.3s
        assert.strictEqual(ctx.engine.state.current.audioEndSec, 6.3, 'the live holder follows the drag');
        assert.strictEqual(ctx.els.endLabel.textContent, '0:06.300', 'the readout shows the precise m:ss.mmm mid-drag');
        const marker = calls.filter(c2 => c2.fillStyle === '#ff5252').pop();
        assert.ok(marker, 'the marker redrew during the drag');
        assert.ok(Math.abs(marker.x - 504) <= 2, 'the marker tracks the drag: 6.3s of 10s is x=504, got x=' + marker.x);
        assert.strictEqual(track.audioEndMs, detectedMs, 'the record is untouched mid-drag');
        assert.strictEqual(ctx.putCount(), putsBefore, 'nothing was written mid-drag');
        endPointerUp(ctx);
        await sleep(30);
        assert.strictEqual(track.audioEndMs, 6300, 'the release committed the dragged value');
        assert.strictEqual(track.audioEndManual, true);
        assert.strictEqual(ctx.putCount(), putsBefore + 1, 'the commit wrote exactly once');
        assert.strictEqual(ctx.els.endLabel.textContent, '0:06', 'the readout settles back to whole-second m:ss');
    } finally { stopLink(ctx.engine); }
});

test('player: a Shift drag moves the end at the fine 1 ms rate, and the drag clamps at the track bounds', async () => {
    decodeTotalSec = 10; decodeAudibleSec = 6;
    const ctx = await loadEngine();
    try {
        const track = trackShape();
        await seedAndLoad(ctx, track);
        await dragEnd(ctx, 100, { shiftKey: true }); // +100 px at 1 ms/px: 6s -> 6.1s
        assert.strictEqual(track.audioEndMs, 6100, 'the fine rate moved the end by 100 ms, got ' + track.audioEndMs);
        await dragEnd(ctx, 100000); // far past the end of the track
        assert.strictEqual(track.audioEndMs, 10000, 'the drag clamped at the track duration');
        assert.strictEqual(ctx.engine.state.current.audioEndSec, 10);
        // Dragging all the way to zero clamps the value at 0,
        // which is no end at all: the commit is refused with
        // the reason surfaced, and the saved end stands.
        await dragEnd(ctx, -100000);
        assert.strictEqual(track.audioEndMs, 10000, 'the saved end survived the refused zero commit');
        assert.ok(logHas(ctx, 'END drag rejected'), 'the refusal is in Load Diagnostics');
        assert.match(ctx.els.statusLine.textContent, /cannot be saved/, 'the reason is on the status line');
        assert.strictEqual(ctx.engine.state.current.audioEndSec, 10, 'the holder returned to the saved end');
    } finally { stopLink(ctx.engine); }
});

test('player: the silence-onset timing consumes the manual end, not the detected one', async () => {
    decodeTotalSec = 10; decodeAudibleSec = 6;
    const ctx = await loadEngine();
    try {
        const track = trackShape();
        await seedPlaying(ctx, track);
        const c = ctx.engine.state.current;
        assert.ok(Math.abs(c.audioEndSec - 6) < 0.06, 'detected end ~6s, got ' + c.audioEndSec);
        // 3.5s in: the fire point for the detected end (6s
        // less the 2s lead = 4.0) is not reached, nothing fires.
        ctx.engine.setFilterPositionForTest(3.5);
        ctx.engine.checkAudioEndOnset();
        await sleep(50);
        assert.strictEqual((ctx.engine.state.queue.state.sung || []).length, 0, 'no onset fire before the detected fire point');
        // The host corrects the end to 5s: the fire point
        // moves to 3.0s, already passed, so the same position
        // now fires the transition.
        assert.strictEqual(await ctx.engine.analysis.setManualAudioEnd('t1', '0:05'), true);
        assert.strictEqual(c.audioEndSec, 5, 'the playing holder carries the manual end');
        ctx.engine.checkAudioEndOnset();
        await sleep(50);
        assert.strictEqual((ctx.engine.state.queue.state.sung || []).length, 1, 'the onset fired at the manual end timing');
    } finally { stopLink(ctx.engine); }
});

test('player: detection never overwrites a manual value on a later load', async () => {
    decodeTotalSec = 10; decodeAudibleSec = 6;
    const ctx = await loadEngine();
    try {
        const track = trackShape();
        const item = await seedAndLoad(ctx, track);
        assert.strictEqual(await ctx.engine.analysis.setManualAudioEnd('t1', '0:05'), true);
        const loggedBefore = ctx.engine.__logEntries().length;
        assert.strictEqual(await ctx.engine.loadTrack(item, false), true);
        assert.strictEqual(track.audioEndMs, 5000, 'the manual value survived the reload untouched');
        assert.strictEqual(track.audioEndManual, true);
        assert.strictEqual(ctx.engine.state.current.audioEndSec, 5, 'the holder uses the manual end');
        const fresh = ctx.engine.__logEntries().slice(loggedBefore);
        assert.ok(fresh.some(e => e.event === 'audio end from library' && String(e.detail || '').includes('manual')),
            'the log names the manual source');
        assert.ok(!fresh.some(e => e.event === 'audio end detected'), 'detection did not run over the manual value');
    } finally { stopLink(ctx.engine); }
});

test('player: a manual end survives a reload from the library store', async () => {
    decodeTotalSec = 10; decodeAudibleSec = 6;
    const ctx = await loadEngine();
    try {
        const track = trackShape();
        await seedAndLoad(ctx, track);
        assert.strictEqual(await ctx.engine.analysis.setManualAudioEnd('t1', '0:05'), true);
        await ctx.engine.loadLibraryFromDb();
        const reloaded = ctx.engine.state.libraryById.get('t1');
        assert.ok(reloaded, 'the track is back after the reload');
        assert.strictEqual(reloaded.audioEndMs, 5000);
        assert.strictEqual(reloaded.audioEndManual, true);
        const clean = ctx.engine.sync.sanitiseTrack(reloaded);
        assert.strictEqual(clean.audioEndMs, 5000, 'the write-through shape keeps the manual end');
        assert.strictEqual(clean.audioEndManual, true, 'and its manual mark');
    } finally { stopLink(ctx.engine); }
});

test('player: double-clicking the END readout removes the manual mark and returns the track to detection', async () => {
    decodeTotalSec = 10; decodeAudibleSec = 6;
    const ctx = await loadEngine();
    try {
        const track = trackShape();
        await seedAndLoad(ctx, track);
        await dragEnd(ctx, -100);
        assert.strictEqual(track.audioEndManual, true);
        assert.strictEqual(track.audioEndMs, 5000);
        ctx.els.endLabel.__fire('dblclick');
        await sleep(50);
        assert.ok(logHas(ctx, 'audio end cleared'), 'the reset is logged');
        assert.ok(!track.audioEndManual, 'the manual mark is gone');
        assert.ok(Math.abs(track.audioEndMs - 6000) < 60,
            'the record holds the re-detected end again, got ' + track.audioEndMs);
        assert.ok(Math.abs(ctx.engine.state.current.audioEndSec - 6) < 0.06,
            'the live holder is back on the detected end');
        assert.strictEqual(ctx.els.endLabel.textContent, '0:06');
    } finally { stopLink(ctx.engine); }
});

test('player: pressing END with no track loaded is refused in the log, and the setter refuses junk values', async () => {
    decodeTotalSec = 10; decodeAudibleSec = 6;
    const ctx = await loadEngine();
    try {
        // Nothing loaded: the press cannot start a drag, and
        // the refusal is logged rather than silent.
        endPointerDown(ctx);
        assert.ok(logHas(ctx, 'END edit unavailable'), 'the unloaded press is logged as unavailable');
        const track = trackShape();
        await seedAndLoad(ctx, track);
        const detectedMs = track.audioEndMs;
        // The programmatic setter behind the drag still
        // refuses what it cannot save.
        for (const bad of ['abc', '4:60', '0:11', '-3']) {
            assert.strictEqual(await ctx.engine.analysis.setManualAudioEnd('t1', bad), false,
                'the setter refused ' + JSON.stringify(bad));
            assert.strictEqual(track.audioEndMs, detectedMs, 'the record is unchanged after ' + JSON.stringify(bad));
            assert.ok(!track.audioEndManual, 'no manual mark after ' + JSON.stringify(bad));
        }
        assert.strictEqual(await ctx.engine.analysis.setManualAudioEnd('t1', 0), false, 'a numeric zero is no end at all');
        assert.strictEqual(track.audioEndMs, detectedMs);
        assert.strictEqual(ctx.els.endLabel.textContent, '0:06', 'the readout still shows the real end');
    } finally { stopLink(ctx.engine); }
});

test('player: a zero-net END drag rewrites nothing (stored precision and source kept)', async () => {
    decodeTotalSec = 10; decodeAudibleSec = 6;
    const ctx = await loadEngine();
    try {
        const track = trackShape();
        await seedAndLoad(ctx, track);
        const beforeMs = track.audioEndMs;
        const putsBefore = ctx.putCount();
        // Out and back to the exact start point: the drag
        // happened, but nothing changed, so nothing may be
        // written (a write would also stamp the value manual).
        endPointerDown(ctx);
        endPointerMove(ctx, END_DRAG_START_X + 60);
        endPointerMove(ctx, END_DRAG_START_X);
        endPointerUp(ctx);
        await sleep(30);
        assert.strictEqual(ctx.putCount(), putsBefore, 'nothing was written back');
        assert.strictEqual(track.audioEndMs, beforeMs, 'the full-precision stored value is untouched');
        assert.ok(!track.audioEndManual, 'a zero-net drag does not turn a detection into a manual value');
        assert.ok(Math.abs(ctx.engine.state.current.audioEndSec - 6) < 0.06, 'the holder is back on the detected end');
        assert.strictEqual(ctx.els.endLabel.textContent, '0:06');
    } finally { stopLink(ctx.engine); }
});

// --- re-import: the stored end (manual or detected) carries over --------------

function bopXml() {
    return '<?xml version="1.0" encoding="UTF-8"?>\n<database>\n' +
        '<track id="4242" arti="High School Musical" titl="Bop To The Top" albm="Z Karaoke" ' +
        'fnam="High School Musical - Bop To The Top [Z Karaoke].zip" pitch_key="0" ' +
        'duration_ms="120790" mediatype="0" trck="" genr="" ostatus="" explicit="false"/>\n</database>';
}

async function runImport(ctx, prev) {
    const xmlBlob = new Blob([bopXml()], { type: 'text/xml' });
    const xmlEntry = { kind: 'file', name: 'database.xml', getFile: async () => xmlBlob };
    const folder = { kind: 'directory', name: 'Karaoke', values: async function* () { yield xmlEntry; } };
    ctx.engine.setRootHandleForTest(folder, 'Karaoke');
    ctx.engine.state.libraryById.set(prev.id, prev);
    ctx.engine.state.library = [prev];
    await ctx.db.putTrack(prev);
    await ctx.engine.importXml();
    await sleep(50);
    return ctx.engine.state.libraryById.get(prev.id);
}

function bopPrev(over) {
    return Object.assign({
        id: 'lyrx:4242', lyrxId: '4242', kind: 'cdg', source: 'zip',
        _rel: ['High School Musical - Bop To The Top [Z Karaoke].zip'],
        artist: 'High School Musical', title: 'Bop To The Top',
        lyrxAlbum: 'Z Karaoke', lyrxPath: 'High School Musical - Bop To The Top [Z Karaoke].zip',
        audioEntry: 'x.mp3', graphicsEntry: 'x.cdg',
        lyrxPitchKey: '', durationMs: 120790, missing: false, edited: false, syncOffsetMs: 0
    }, over || {});
}

test('player: a LYRX re-import carries a manual audio end over (the XML has no such field)', async () => {
    const ctx = await loadEngine();
    try {
        const after = await runImport(ctx, bopPrev({ audioEndMs: 118500, audioEndManual: true }));
        assert.ok(after, 'the track is in the imported library');
        assert.strictEqual(after.audioEndMs, 118500, 'the manual end survived the re-import');
        assert.strictEqual(after.audioEndManual, true, 'and its manual mark');
        const stored = ctx.db.__tracks.find(t => t.id === 'lyrx:4242');
        assert.strictEqual(stored.audioEndMs, 118500, 'the stored record keeps it after import');
        assert.strictEqual(stored.audioEndManual, true);
    } finally { stopLink(ctx.engine); }
});

test('player: a LYRX re-import carries a detected audio end over too', async () => {
    const ctx = await loadEngine();
    try {
        const after = await runImport(ctx, bopPrev({ audioEndMs: 119120, audioEndManual: false }));
        assert.ok(after, 'the track is in the imported library');
        assert.strictEqual(after.audioEndMs, 119120, 'the detected end survived the re-import');
        assert.ok(!after.audioEndManual, 'still a detection, not a manual value');
    } finally { stopLink(ctx.engine); }
});

test('player: sanitiseTrack drops a manual mark with no value and junk ends entirely', async () => {
    const ctx = await loadEngine();
    try {
        const clean = ctx.engine.sync.sanitiseTrack;
        const marked = clean(trackShape({ audioEndMs: 5000, audioEndManual: true }));
        assert.strictEqual(marked.audioEndMs, 5000);
        assert.strictEqual(marked.audioEndManual, true);
        const markOnly = clean(trackShape({ audioEndManual: true }));
        assert.strictEqual(markOnly.audioEndMs, undefined, 'a mark with no value cannot ride');
        assert.strictEqual(markOnly.audioEndManual, undefined, 'so it can never block a fresh detection');
        const junk = clean(trackShape({ audioEndMs: -5, audioEndManual: true }));
        assert.strictEqual(junk.audioEndMs, undefined);
        assert.strictEqual(junk.audioEndManual, undefined);
        const none = clean(trackShape());
        assert.strictEqual(none.audioEndMs, undefined, 'a record with no end gains none');
        assert.strictEqual(none.audioEndManual, undefined);
    } finally { stopLink(ctx.engine); }
});

// --- the server file: write-through and full upload ----------------------------

let LIVE = null;
let serverProc = null;
let base = null;
let TOK = null;
let venueId = null;

async function api(method, p, opts = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (!opts.noAuth && TOK) headers.Authorization = 'Bearer ' + TOK;
    let res;
    try {
        res = await fetch(base + p, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
    } catch (e) { return { status: 0, data: null, error: e.message }; }
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { /* non-JSON body */ }
    return { status: res.status, data, text };
}

const venuePath = (suffix) => `/api/admin/venues/${encodeURIComponent(venueId)}/${suffix}`;

async function startLive() {
    serverProc = spawn(process.execPath, ['server.js'], {
        cwd: LIVE,
        env: { KARAOKE_PORT: '0', BIND_HOST: '127.0.0.1' },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    serverProc.stdout.on('data', (d) => { out += d.toString(); });
    serverProc.stderr.on('data', (d) => { out += d.toString(); });
    for (let i = 0; i < 50; i++) {
        const listening = out.match(/running on 127\.0\.0\.1:(\d+)/);
        if (listening) {
            base = 'http://127.0.0.1:' + listening[1];
            return;
        }
        if (serverProc.exitCode !== null || i === 49) assert.fail('live server did not start:\n' + out.slice(-2000));
        await sleep(200);
    }
}

test.before(async () => {
    LIVE = await fsp.mkdtemp(path.join(os.tmpdir(), 'audio-end-live-'));
    await Promise.all(['server.js', 'package.json', 'public'].map((name) =>
        fsp.cp(path.join(ROOT, name), path.join(LIVE, name), { recursive: true })
    ));
    await fsp.symlink(fs.realpathSync(path.join(ROOT, 'node_modules')), path.join(LIVE, 'node_modules'));
    await startLive();
    let r = await api('POST', '/api/setup/owner', { body: { username: 'owner', displayName: 'Owner', password: 'eight888' } });
    assert.strictEqual(r.status, 200, 'owner setup: ' + JSON.stringify(r.data));
    TOK = r.data.token;
    r = await api('POST', '/api/setup/venue', { body: { name: 'Village Idiot' } });
    assert.strictEqual(r.status, 200, 'venue setup: ' + JSON.stringify(r.data));
    venueId = r.data.venue.id;
    r = await api('POST', '/api/setup/complete', { body: {} });
    assert.strictEqual(r.status, 200, 'setup complete: ' + JSON.stringify(r.data));
});

test.after(async () => {
    if (serverProc && serverProc.exitCode === null) {
        serverProc.kill('SIGTERM');
        await new Promise((r) => { serverProc.on('exit', r); setTimeout(r, 3000); });
        if (serverProc.exitCode === null) serverProc.kill('SIGKILL');
    }
    serverProc = null;
    if (LIVE) await fsp.rm(LIVE, { recursive: true, force: true });
});

// The record shape the player's backup carries (sanitiseTrack).
function srvRecord(over) {
    return Object.assign({
        id: 'lyrx:4242', lyrxId: '4242', artist: 'High School Musical', title: 'Bop To The Top',
        genre: '', notes: '', kind: 'cdg', origin: 'lyrx', lyrxAlbum: 'Z Karaoke', lyrxTrack: '',
        lyrxPath: 'High School Musical - Bop To The Top [Z Karaoke].zip',
        lyrxPitchKey: '', durationMs: 120790, explicit: false, ostatus: '',
        mediatype: '', missing: false, pathResolved: '', edited: false, _rel: null,
        bpm: 115, bpmManual: false, autoAnalysed: true, analysisVersion: 2, syncOffsetMs: 0
    }, over || {});
}

test('server: the stored audio end writes through and survives a full upload', async () => {
    let r = await api('POST', venuePath('player-backup'), {
        body: { chunk: 0, totalChunks: 1, libraryVersion: 1, library: [srvRecord()] }
    });
    assert.strictEqual(r.status, 200, 'backup upload: ' + JSON.stringify(r.data));

    // The write-through the player sends when a detection is
    // saved or the host types an END value.
    r = await api('POST', venuePath('player-backup-track'), {
        body: { track: srvRecord({ audioEndMs: 118500, audioEndManual: true }) }
    });
    assert.strictEqual(r.status, 200, 'upsert: ' + JSON.stringify(r.data));
    assert.strictEqual(r.data.created, false, 'the record was replaced in place');

    r = await api('GET', venuePath('player-backup'));
    const stored = (r.data.library || []).find(t => t.id === 'lyrx:4242');
    assert.ok(stored, 'the record is in the server file');
    assert.strictEqual(stored.audioEndMs, 118500, 'the server file carries the stored end');
    assert.strictEqual(stored.audioEndManual, true, 'the server file carries the manual mark');

    // A later full backup upload must not lose either field
    // to the cleaner.
    r = await api('POST', venuePath('player-backup'), {
        body: { chunk: 0, totalChunks: 1, libraryVersion: 2, library: [srvRecord({ audioEndMs: 118500, audioEndManual: true })] }
    });
    assert.strictEqual(r.status, 200, 'second backup upload: ' + JSON.stringify(r.data));
    r = await api('GET', venuePath('player-backup'));
    const after = (r.data.library || []).find(t => t.id === 'lyrx:4242');
    assert.strictEqual(after.audioEndMs, 118500, 'the end survives the full upload cleaner');
    assert.strictEqual(after.audioEndManual, true, 'the manual mark survives the full upload cleaner');

    // A record that never had the fields gains none.
    r = await api('POST', venuePath('player-backup'), {
        body: { chunk: 0, totalChunks: 1, libraryVersion: 3, library: [srvRecord()] }
    });
    assert.strictEqual(r.status, 200, 'third backup upload: ' + JSON.stringify(r.data));
    r = await api('GET', venuePath('player-backup'));
    const plain = (r.data.library || []).find(t => t.id === 'lyrx:4242');
    assert.strictEqual(plain.audioEndMs, undefined, 'no end appears from nowhere');
    assert.strictEqual(plain.audioEndManual, undefined);
});

// --- wiring: the page and the engine carry the feature -------------------------

test('the player page has the END readout as a drag control, and the engine logs the outcomes distinctly', () => {
    const html = fs.readFileSync(path.join(ROOT, 'public/player/index.html'), 'utf8');
    assert.ok(html.includes('id="endLabel"'), 'the END readout is in the controls box');
    assert.ok(!html.includes('id="endEdit"'), 'the typed END editor is gone: END is drag-only');
    const app = fs.readFileSync(path.join(ROOT, 'public/player/app.js'), 'utf8');
    assert.ok(app.includes('wireEndDrag'), 'the END drag control is wired');
    assert.ok(app.includes('dragAudioEndSec'), 'the drag goes through the waveform lib drag math');
    assert.ok(app.includes('audio end from library'), 'the stored-value load is logged distinctly');
    assert.ok(app.includes('audio end set manually'), 'the manual save is logged');
    assert.ok(app.includes('audio end cleared'), 'the clear is logged');
    const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    assert.ok(server.includes('audioEndManual'), 'the server cleaner knows the manual mark');
});

// --- the auto-mark basis ------------------------------------------------------
// The 90% auto-mark-Sung rule measures against the
// effective audio end, not the file duration (Bruce,
// Dec 6, 2026: singers finish during the long repetitive
// outro and the host stops the track early). These drive
// the real autoMarkSungAt90 through the playing seed: the
// decode double makes a 300 s file whose audible audio
// ends at 240 s, so the two bases land 54 s apart (216 s
// against the end, 270 s against the file) and a position
// between them separates the rules cleanly.

test('player: the 90% auto-mark measures against the effective audio end, not the file length', async () => {
    decodeTotalSec = 300; decodeAudibleSec = 240;
    const ctx = await loadEngine();
    try {
        const track = trackShape({ durationMs: 300000 });
        await seedPlaying(ctx, track);
        const c = ctx.engine.state.current;
        assert.ok(Math.abs(c.audioEndSec - 240) < 0.5, 'the effective end resolved to ~240s, got ' + c.audioEndSec);
        // 210s: past neither mark point (216 audio-end, 270
        // file). Nothing is marked.
        ctx.engine.setFilterPositionForTest(210);
        ctx.engine.autoMarkSungAt90();
        assert.strictEqual((ctx.engine.state.queue.state.sung || []).length, 0, 'no mark at 210s');
        // 220s: past 90% of the audio end (216) but well
        // short of 90% of the file (270). The old rule would
        // leave the song unmarked here; the new one marks.
        ctx.engine.setFilterPositionForTest(220);
        ctx.engine.autoMarkSungAt90();
        assert.strictEqual((ctx.engine.state.queue.state.sung || []).length, 1,
            'marked sung at 220s: 90% of the 240s audio end, not 90% of the 300s file');
    } finally { stopLink(ctx.engine); }
});

test('player: with no audio end resolved, the auto-mark falls back to 90% of the file duration', async () => {
    // An all-silence buffer: detection finds no audible
    // audio and leaves the holder's end unset, while the
    // duration is still known. That is the runtime state
    // the fallback exists for (never detected, or a kind
    // with no audio end concept).
    decodeTotalSec = 300; decodeAudibleSec = 0;
    const ctx = await loadEngine();
    try {
        const track = trackShape({ durationMs: 300000 });
        await seedPlaying(ctx, track);
        const c = ctx.engine.state.current;
        assert.ok(typeof c.audioEndSec !== 'number', 'no audio end was resolved for the silent buffer');
        // 260s: past 90% of where an end would sit if one
        // were guessed, but short of 90% of the file (270).
        ctx.engine.setFilterPositionForTest(260);
        ctx.engine.autoMarkSungAt90();
        assert.strictEqual((ctx.engine.state.queue.state.sung || []).length, 0, 'no mark at 260s on the fallback basis');
        ctx.engine.setFilterPositionForTest(275);
        ctx.engine.autoMarkSungAt90();
        assert.strictEqual((ctx.engine.state.queue.state.sung || []).length, 1,
            'marked at 275s: the old 90%-of-duration rule, preserved');
    } finally { stopLink(ctx.engine); }
});

test('player: a manual END value moves the auto-mark point with it', async () => {
    decodeTotalSec = 300; decodeAudibleSec = 240;
    const ctx = await loadEngine();
    try {
        const track = trackShape({ durationMs: 300000 });
        await seedPlaying(ctx, track);
        const c = ctx.engine.state.current;
        // 170s is short of both mark points in play below
        // (216 detected, 180 manual): nothing marks.
        ctx.engine.setFilterPositionForTest(170);
        ctx.engine.autoMarkSungAt90();
        assert.strictEqual((ctx.engine.state.queue.state.sung || []).length, 0, 'no mark at 170s');
        // The host drags END to 200s: the mark point moves
        // to 180s, so the same performance now counts once
        // it passes that.
        assert.strictEqual(await ctx.engine.analysis.setManualAudioEnd('t1', '3:20'), true);
        assert.strictEqual(c.audioEndSec, 200, 'the playing holder carries the manual end');
        ctx.engine.setFilterPositionForTest(190);
        ctx.engine.autoMarkSungAt90();
        assert.strictEqual((ctx.engine.state.queue.state.sung || []).length, 1,
            'marked at 190s: past 90% of the manual 200s end, short of 90% of the detected 240s end');
    } finally { stopLink(ctx.engine); }
});

test('player: an audio end that overruns the duration is clamped, so the mark never lands past the file end', async () => {
    decodeTotalSec = 300; decodeAudibleSec = 240;
    const ctx = await loadEngine();
    try {
        const track = trackShape({ durationMs: 300000 });
        await seedPlaying(ctx, track);
        const c = ctx.engine.state.current;
        // A stale resolved end past the end of the file
        // (the state a manual value from a longer pressing
        // of the same record would leave): unclamped, the
        // mark point would be 360s, beyond the file itself.
        c.audioEndSec = 400;
        ctx.engine.setFilterPositionForTest(280);
        ctx.engine.autoMarkSungAt90();
        assert.strictEqual((ctx.engine.state.queue.state.sung || []).length, 1,
            'marked at 280s: the basis clamped to the 300s duration, mark point 270s');
    } finally { stopLink(ctx.engine); }
});

test('player: with neither an audio end nor a duration known, the auto-mark marks nothing', async () => {
    decodeTotalSec = 10; decodeAudibleSec = 6;
    const ctx = await loadEngine();
    try {
        const track = trackShape();
        await seedPlaying(ctx, track);
        const c = ctx.engine.state.current;
        // Strip both lengths the rule could measure against
        // (the live-audio / metadata-not-loaded state): the
        // decode double's buffer reports no duration, no end
        // was resolved, and the engine duration is unset.
        c.audioBuffer.duration = 0;
        c.audioEndSec = undefined;
        ctx.engine.state.duration = 0;
        ctx.engine.state.position = 999;
        ctx.engine.autoMarkSungAt90();
        assert.strictEqual((ctx.engine.state.queue.state.sung || []).length, 0,
            'no mark on a guess when neither length is known');
    } finally { stopLink(ctx.engine); }
});
