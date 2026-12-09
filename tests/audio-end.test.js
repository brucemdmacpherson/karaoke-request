// Tests for the trailing-silence onset transition
// (lib/audioend.js + the player wiring in app.js).
//
// Bruce (Dec 5, 2026): "My goal is to have the filler music
// start as soon as the track quiets, not before it ends." The
// player precomputes the moment the audible audio ends from
// the decoded AudioBuffer (last sample above -50 dBFS); when
// playback reaches that point and at least 1 s of silent tail
// remains, the track ends there through onTrackEnded instead
// of playing the tail out. The gates are the existing ones
// (Auto start on + filler startable, via fillerLooksStartable).
// Second live round (same day): the fire point moved 1 s
// BEFORE the audio end, the onset gate became the track-end
// variant (the stop latch no longer blocks it), and the
// filler pre-loads at audioEnd - 10 s; those live in
// tests/filler-preload.test.js, with the lib predicate and
// the fire-point assertions updated here.
//
// The lib tests use synthetic buffers with known tails. The
// player tests load the real player in a vm like
// tests/silence-end-window.test.js, but the fake decoder
// returns a buffer with REAL channel data (sine, then digital
// silence), so the precompute sees the same shape it would
// see live.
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
const AudioEnd = require(path.join(ROOT, 'public', 'player', 'lib', 'audioend.js'));

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const SR = 44100;

// --- lib-level synthetic buffers -------------------------------------------

function fakeBuffer(channels, sampleRate) {
    return {
        numberOfChannels: channels.length,
        length: channels[0].length,
        sampleRate: sampleRate || SR,
        duration: channels[0].length / (sampleRate || SR),
        getChannelData: (ch) => channels[ch]
    };
}

// Sine at `amplitude` for the first `audibleSec`, then zeros.
function audioThenSilence(totalSec, audibleSec, amplitude) {
    const data = new Float32Array(Math.floor(totalSec * SR));
    const aud = Math.floor(audibleSec * SR);
    for (let i = 0; i < aud; i++) data[i] = (amplitude || 0.5) * Math.sin(2 * Math.PI * 440 * i / SR);
    return fakeBuffer([data]);
}

test('audio end: a known silent tail is measured at the onset of the silence', () => {
    const info = AudioEnd.computeAudioEnd(audioThenSilence(10, 6));
    assert.ok(info, 'info returned');
    assert.ok(Math.abs(info.audioEndSec - 6) < 0.06, 'audio end at ~6s, got ' + info.audioEndSec);
    assert.ok(Math.abs(info.durationSec - 10) < 0.001, 'duration 10s');
    assert.ok(Math.abs(info.tailSec - 4) < 0.06, 'tail ~4s, got ' + info.tailSec);
});

test('audio end: sound right up to the end is a no-op (zero tail)', () => {
    const info = AudioEnd.computeAudioEnd(audioThenSilence(8, 8));
    assert.ok(info, 'info returned');
    assert.ok(Math.abs(info.audioEndSec - 8) < 0.06, 'audio end at the end, got ' + info.audioEndSec);
    assert.ok(info.tailSec < 0.06, 'tail ~0, got ' + info.tailSec);
    assert.strictEqual(AudioEnd.onsetReached(8, info), false, 'a zero tail never triggers the onset');
});

test('audio end: a quiet passage in the middle does not create an early end', () => {
    // 3 s audio, 2 s silence, 3 s audio: the end silence is
    // only the (absent) final one, so the audio end is the end.
    const data = new Float32Array(8 * SR);
    for (let i = 0; i < 3 * SR; i++) data[i] = 0.5 * Math.sin(2 * Math.PI * 440 * i / SR);
    for (let i = 5 * SR; i < 8 * SR; i++) data[i] = 0.5 * Math.sin(2 * Math.PI * 440 * i / SR);
    const info = AudioEnd.computeAudioEnd(fakeBuffer([data]));
    assert.ok(info, 'info returned');
    assert.ok(Math.abs(info.audioEndSec - 8) < 0.06, 'audio end at 8s, got ' + info.audioEndSec);
    assert.ok(info.tailSec < 0.06, 'no tail, got ' + info.tailSec);
});

test('audio end: audio on any channel counts (the late channel sets the end)', () => {
    const left = new Float32Array(10 * SR);
    const right = new Float32Array(10 * SR);
    for (let i = 0; i < 4 * SR; i++) left[i] = 0.5 * Math.sin(2 * Math.PI * 440 * i / SR);
    for (let i = 0; i < 7 * SR; i++) right[i] = 0.5 * Math.sin(2 * Math.PI * 330 * i / SR);
    const info = AudioEnd.computeAudioEnd(fakeBuffer([left, right]));
    assert.ok(Math.abs(info.audioEndSec - 7) < 0.06, 'audio end at ~7s, got ' + info.audioEndSec);
});

test('audio end: a slow fade crosses the threshold at the quiet point', () => {
    // Linear fade from 0.5 to 0 across seconds 4..8 of an 8 s
    // buffer: the -50 dBFS crossing lands near the very end of
    // the fade, and that crossing is the reported audio end.
    const data = new Float32Array(8 * SR);
    for (let i = 0; i < 4 * SR; i++) data[i] = 0.5 * Math.sin(2 * Math.PI * 440 * i / SR);
    for (let i = 4 * SR; i < 8 * SR; i++) {
        const amp = 0.5 * (1 - (i - 4 * SR) / (4 * SR));
        data[i] = amp * Math.sin(2 * Math.PI * 440 * i / SR);
    }
    const info = AudioEnd.computeAudioEnd(fakeBuffer([data]));
    assert.ok(info.audioEndSec > 7.4 && info.audioEndSec <= 8.0,
        'fade crossing reported near the end of the fade, got ' + info.audioEndSec);
});

test('audio end: pure silence and unreadable buffers are undetermined (null)', () => {
    assert.strictEqual(AudioEnd.computeAudioEnd(fakeBuffer([new Float32Array(SR)])), null,
        'an all-silent buffer has no audio end');
    assert.strictEqual(AudioEnd.computeAudioEnd({ duration: 15, sampleRate: SR, numberOfChannels: 2 }), null,
        'a buffer without channel data cannot be scanned');
    assert.strictEqual(AudioEnd.computeAudioEnd(null), null);
    assert.strictEqual(AudioEnd.computeAudioEnd(undefined), null);
});

test('onset predicate: position, tail minimum, and null info', () => {
    const info = { audioEndSec: 6, durationSec: 10, tailSec: 4 };
    // Dec 5, 2026 (second live round): the fire point moved
    // to audioEnd - FIRE_LEAD_S, ahead of the silence. The
    // lead shipped at 1 s in v3.9.59; Bruce live-tested it,
    // called it "a lot better", and fine-tuned it to 2 s the
    // same day, so for a 6 s audio end the predicate fires
    // from 4.0 s.
    assert.strictEqual(AudioEnd.FIRE_LEAD_S, 2.0, 'the fire lead is 2 s');
    assert.strictEqual(AudioEnd.PRELOAD_LEAD_S, 10.0, 'the pre-load lead is 10 s');
    assert.strictEqual(AudioEnd.onsetReached(3.9, info), false, 'before the fire point');
    assert.strictEqual(AudioEnd.onsetReached(4.0, info), true, 'at the fire point (audioEnd - 2 s)');
    assert.strictEqual(AudioEnd.onsetReached(6, info), true, 'at the audio end itself');
    assert.strictEqual(AudioEnd.onsetReached(9, info), true, 'past the onset (a seek into the tail)');
    assert.strictEqual(AudioEnd.onsetReached(6, { audioEndSec: 6, durationSec: 6.5, tailSec: 0.5 }), false,
        'a tail under the 1 s minimum never triggers');
    assert.strictEqual(AudioEnd.onsetReached(6, null), false, 'no info, no trigger');
    assert.strictEqual(AudioEnd.onsetReached(NaN, info), false, 'no position, no trigger');
});

test('player wiring: onset events are logged in the diagnostics style', () => {
    const app = fs.readFileSync(path.join(ROOT, 'public', 'player', 'app.js'), 'utf8');
    const html = fs.readFileSync(path.join(ROOT, 'public', 'player', 'index.html'), 'utf8');
    assert.ok(app.includes('audio end detected'), 'the computed audio end is logged');
    assert.ok(app.includes('silence onset transition'), 'the firing is logged');
    assert.ok(app.includes('silence onset skipped'), 'a gated skip is logged');
    assert.ok(html.includes('lib/audioend.js'), 'the lib is loaded by the player page');
});

// --- full-player tests -------------------------------------------------------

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
        KaraokeWaveform: require(path.join(ROOT, 'public', 'player', 'lib', 'waveform.js')),
        KaraokeKeyName: require(path.join(ROOT, 'public', 'player', 'lib', 'keyname.js')),
        KaraokeSync: require(path.join(ROOT, 'public', 'player', 'lib', 'sync.js')),
        KaraokeAudioEnd: AudioEnd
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
    sandbox.window.__engine.setFilterPositionForTest = (seconds) => {
        // Buffered playback (Dec 9, 2026): the position no
        // longer lives on a pipeline filter; it derives from
        // the audio context clock, re-based via the player hook.
        sandbox.window.__engine.playback.setPositionForTest(seconds);
    };
    // The load log lives in the sandbox (its localStorage is
    // the in-memory stub); expose its entries on the engine.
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

// One singer queued and playing, filler mode on with an
// (empty) filler folder attached, auto music on: the filler
// looks startable, so an onset transition ends the song into
// the sung list (the filler itself cannot start, no files).
async function seedPlayingSong(engine, extraItems) {
    const zipBuf = await makeZip();
    const zipFile = { kind: 'file', name: 'Artist - Title.zip', getFile: async () => zipBuf };
    const folder = { kind: 'directory', name: 'Karaoke', values: async function* () { yield zipFile; } };
    engine.setRootHandleForTest(folder, 'Karaoke');
    const fillerFolder = { kind: 'directory', name: 'Filler', values: async function* () {} };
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
    for (const extra of (extraItems || [])) {
        engine.state.libraryById.set(extra.track.id, extra.track);
        engine.state.library.push(extra.track);
        engine.state.queue.state.queue.push(extra.item);
    }
    engine.state.queue.state.nowPlaying = 'q1';
    // Auto start now loads unchecked (the host enables it for
    // the session): these scenarios run with it on.
    await engine.saveSetting('autoMusic', true);
    await engine.setFiller(true);
    await engine.loadTrack(item, true);
    assert.ok(engine.state.current, 'track loaded');
    assert.strictEqual(engine.state.playing, true, 'track playing');
}

function stopLink(engine) {
    try { if (engine.state.link) engine.state.link.stop(); } catch (e) {}
}

test('player: reaching the precomputed audio end ends the track into the filler flow', async () => {
    decodeTotalSec = 10; decodeAudibleSec = 6; // 4 s silent tail
    const engine = await loadEngine();
    try {
        await seedPlayingSong(engine);
        const c = engine.state.current;
        assert.ok(typeof c.audioEndSec === 'number', 'the load computed an audio end');
        assert.ok(Math.abs(c.audioEndSec - 6) < 0.06, 'audio end ~6s, got ' + c.audioEndSec);
        assert.ok(Math.abs(c.audioTailSec - 4) < 0.06, 'tail ~4s, got ' + c.audioTailSec);

        engine.setFilterPositionForTest(3.9); // still audible, ahead of the fire point (6 - 2 s)
        engine.checkAudioEndOnset();
        await sleep(50);
        assert.ok(engine.state.current, 'no transition while the audio is still sounding');
        assert.strictEqual((engine.state.queue.state.sung || []).length, 0, 'nothing sung yet');

        engine.setFilterPositionForTest(6.1); // inside the silent tail
        engine.checkAudioEndOnset();
        await sleep(100);
        assert.strictEqual((engine.state.queue.state.sung || []).length, 1, 'the song was ended at the silence onset');
        assert.strictEqual(engine.state.current, null, 'nothing left playing after the transition');
    } finally {
        stopLink(engine);
    }
});

test('player: the onset transition is logged with the detected audio end', async () => {
    decodeTotalSec = 10; decodeAudibleSec = 6;
    const engine = await loadEngine();
    try {
        await seedPlayingSong(engine);
        assert.ok(engine.__logEntries().some(e => e.event === 'audio end detected'),
            'audio end detection logged');
        engine.setFilterPositionForTest(6.1);
        engine.checkAudioEndOnset();
        await sleep(50);
        assert.ok(engine.__logEntries().some(e => e.event === 'silence onset transition'),
            'the transition firing is logged');
    } finally {
        stopLink(engine);
    }
});

test('player: no onset transition while Auto start is off', async () => {
    decodeTotalSec = 10; decodeAudibleSec = 6;
    const engine = await loadEngine();
    try {
        await seedPlayingSong(engine);
        await engine.saveSetting('autoMusic', false);
        engine.setFilterPositionForTest(6.1);
        engine.checkAudioEndOnset();
        await sleep(100);
        assert.ok(engine.state.current, 'track still loaded with auto music off');
        assert.strictEqual((engine.state.queue.state.sung || []).length, 0, 'nothing marked sung');
    } finally {
        stopLink(engine);
    }
});

test('player: a paused track past the audio end does not transition', async () => {
    decodeTotalSec = 10; decodeAudibleSec = 6;
    const engine = await loadEngine();
    try {
        await seedPlayingSong(engine);
        engine.setFilterPositionForTest(6.1);
        engine.pausePlayback();
        assert.strictEqual(engine.state.playing, false, 'track paused');
        engine.checkAudioEndOnset();
        await sleep(100);
        assert.ok(engine.state.current, 'paused track still loaded');
        assert.strictEqual((engine.state.queue.state.sung || []).length, 0, 'nothing marked sung');
    } finally {
        stopLink(engine);
    }
});

test('player: a track with no silent tail never transitions early', async () => {
    decodeTotalSec = 10; decodeAudibleSec = 10; // sound to the very end
    const engine = await loadEngine();
    try {
        await seedPlayingSong(engine);
        const c = engine.state.current;
        assert.ok(typeof c.audioEndSec === 'number', 'audio end computed');
        assert.ok(c.audioTailSec < 1, 'tail under the minimum, got ' + c.audioTailSec);
        engine.setFilterPositionForTest(9.5);
        engine.checkAudioEndOnset();
        await sleep(100);
        assert.ok(engine.state.current, 'track still loaded: no tail, no early end');
        assert.strictEqual((engine.state.queue.state.sung || []).length, 0, 'nothing marked sung');
    } finally {
        stopLink(engine);
    }
});

test('player: the prefetch computes the audio end into the warm cache', async () => {
    decodeTotalSec = 10; decodeAudibleSec = 6;
    const engine = await loadEngine();
    try {
        const track2 = {
            id: 't2', kind: 'cdg', source: 'zip',
            _rel: ['Artist - Title.zip'],
            artist: 'Next Artist', title: 'Next Title',
            audioEntry: 'Artist - Title.mp3', graphicsEntry: 'Artist - Title.cdg'
        };
        const item2 = { queueId: 'q2', trackId: 't2', singer: 'Becky', artist: 'Next Artist', title: 'Next Title', kind: 'cdg', rotation: 1, paused: false };
        await seedPlayingSong(engine, [{ track: track2, item: item2 }]);
        // finishLoad kicked off the next-track prefetch; wait
        // for the warm cache to land.
        let cache = null;
        const t0 = Date.now();
        while (Date.now() - t0 < 5000) {
            cache = engine.getWarmCache();
            if (cache && cache.trackId === 't2') break;
            await sleep(50);
        }
        assert.ok(cache && cache.trackId === 't2', 'the next track was prefetched');
        assert.ok(typeof cache.audioEndSec === 'number', 'the warm cache carries the audio end');
        assert.ok(Math.abs(cache.audioEndSec - 6) < 0.06, 'prefetched audio end ~6s, got ' + cache.audioEndSec);
    } finally {
        stopLink(engine);
    }
});
