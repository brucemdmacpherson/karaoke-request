// Tests for the stall-log enrichment (Dec 7, 2026):
//
//   1. The music-start marker (lib/audioend.js
//      computeAudioStart): the head mirror of the audio end
//      detection. Same -50 dBFS threshold, same 50 ms
//      windows, scanned forward for the first SUSTAINED
//      sound, refined to the first sample above the
//      threshold. Bruce's correction: the quiet at the head
//      of a karaoke track is intentional silence (the title
//      card), so the marker is where the music actually
//      starts, and only what happens after it can stutter.
//   2. Stall classification (lib/stallwatch.js
//      classifyStall): a stall before the marker is a
//      header stall, logged separately and never counted
//      as a stutter; at/after it, or with no marker known,
//      a stutter, exactly the pre-enrichment behavior.
//   3. The lyric cross-check (lyricPrecedesMarker): a
//      first timed lyric well BEFORE the marker flags the
//      marker suspect; after it is a normal instrumental
//      intro and never flags.
//   4. The player wiring: the marker is detected at load,
//      logged once with the track name and the m:ss marker,
//      persisted on the record as audioStartMs (through
//      sanitiseTrack and the server backup cleaner), a
//      stored value wins over a changed file's fresh scan,
//      a pre-marker freeze logs "playback header stall"
//      only, and a post-marker freeze logs "playback stall"
//      carrying the heap, the long-task roll-up since the
//      last stall, the tab visibility/focus, and the
//      AudioContext state and clock.
//
// The wiring tests load the real player in a vm like
// tests/playback-stall.test.js, but the fake decoder
// returns a buffer with REAL channel data (a silent header,
// then a sine), so the marker precompute sees the same
// shape it would see live; the header length is a knob the
// tests move between loads to prove a stored value is used
// instead of a fresh scan.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const AudioEnd = require(path.join(ROOT, 'public', 'player', 'lib', 'audioend.js'));
const StallWatch = require(path.join(ROOT, 'public', 'player', 'lib', 'stallwatch.js'));
const RealJSZip = require(path.join(ROOT, 'public', 'player', 'vendor', 'jszip.min.js'));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const SR = 44100;

// ------------------------------------------------------------ lib: the marker

function fakeBuffer(channels, sampleRate) {
    return {
        numberOfChannels: channels.length,
        length: channels[0].length,
        sampleRate: sampleRate || SR,
        duration: channels[0].length / (sampleRate || SR),
        getChannelData: (ch) => channels[ch]
    };
}

// Digital silence for the first `headerSec`, then a sine.
function silenceThenAudio(totalSec, headerSec, amplitude) {
    const data = new Float32Array(Math.floor(totalSec * SR));
    const from = Math.floor(headerSec * SR);
    for (let i = from; i < data.length; i++) data[i] = (amplitude || 0.5) * Math.sin(2 * Math.PI * 440 * i / SR);
    return fakeBuffer([data]);
}

test('audio start: a long silent header is measured at the onset of the music', () => {
    // The Dancing Queen shape from the Dec 7 capture: about
    // nine seconds of title-card silence, then the music.
    const info = AudioEnd.computeAudioStart(silenceThenAudio(19, 9));
    assert.ok(info, 'info returned');
    assert.ok(Math.abs(info.audioStartSec - 9) < 0.06, 'audio start at ~9s, got ' + info.audioStartSec);
    assert.ok(Math.abs(info.durationSec - 19) < 0.001, 'duration 19s');
    assert.ok(Math.abs(info.headSec - 9) < 0.06, 'head ~9s, got ' + info.headSec);
});

test('audio start: no header is a marker at zero', () => {
    const info = AudioEnd.computeAudioStart(silenceThenAudio(8, 0));
    assert.ok(info, 'info returned');
    assert.ok(info.audioStartSec < 0.06, 'audio start ~0, got ' + info.audioStartSec);
    assert.ok(info.headSec < 0.06, 'head ~0, got ' + info.headSec);
});

test('audio start: a lone click in the header is not the music starting', () => {
    // One hot sample at 0.5 s, silence until the music at
    // 3 s: the click is not sustained, so the marker is the
    // music, not the click.
    const buf = silenceThenAudio(9, 3);
    buf.getChannelData(0)[Math.floor(0.5 * SR)] = 0.9;
    const info = AudioEnd.computeAudioStart(buf);
    assert.ok(info, 'info returned');
    assert.ok(Math.abs(info.audioStartSec - 3) < 0.06, 'audio start at ~3s, got ' + info.audioStartSec);
});

test('audio start: a lone short blip in an otherwise silent track is undetermined', () => {
    // A ~23 ms blip fully inside one 50 ms window at ~2.27 s
    // of a 10 s silent buffer: not sustained, and not in the
    // final stretch, so there is no music start to report.
    const data = new Float32Array(10 * SR);
    for (let i = 100000; i < 101000; i++) data[i] = 0.5 * Math.sin(2 * Math.PI * 440 * i / SR);
    assert.strictEqual(AudioEnd.computeAudioStart(fakeBuffer([data])), null);
});

test('audio start: a quiet passage after the start does not move the marker', () => {
    // Sound 0-3 s, silence 3-5 s, sound 5-8 s: the marker is
    // the first sound, at ~0.
    const data = new Float32Array(8 * SR);
    for (let i = 0; i < 3 * SR; i++) data[i] = 0.5 * Math.sin(2 * Math.PI * 440 * i / SR);
    for (let i = 5 * SR; i < 8 * SR; i++) data[i] = 0.5 * Math.sin(2 * Math.PI * 440 * i / SR);
    const info = AudioEnd.computeAudioStart(fakeBuffer([data]));
    assert.ok(info, 'info returned');
    assert.ok(info.audioStartSec < 0.06, 'audio start ~0, got ' + info.audioStartSec);
});

test('audio start: audio on any channel counts (the late channel sets the start)', () => {
    const left = new Float32Array(10 * SR);
    const right = new Float32Array(10 * SR);
    for (let i = 4 * SR; i < 10 * SR; i++) right[i] = 0.5 * Math.sin(2 * Math.PI * 330 * i / SR);
    const info = AudioEnd.computeAudioStart(fakeBuffer([left, right]));
    assert.ok(info, 'info returned');
    assert.ok(Math.abs(info.audioStartSec - 4) < 0.06, 'audio start at ~4s, got ' + info.audioStartSec);
});

test('audio start: a fade-in crosses the threshold at the audible point', () => {
    // 1 s of silence, then a linear fade 0 -> 0.5 across
    // 2 s: the -50 dBFS crossing lands just after the fade
    // begins, and that crossing is the reported start.
    const data = new Float32Array(6 * SR);
    for (let i = SR; i < 3 * SR; i++) {
        const amp = 0.5 * (i - SR) / (2 * SR);
        data[i] = amp * Math.sin(2 * Math.PI * 440 * i / SR);
    }
    for (let i = 3 * SR; i < 6 * SR; i++) data[i] = 0.5 * Math.sin(2 * Math.PI * 440 * i / SR);
    const info = AudioEnd.computeAudioStart(fakeBuffer([data]));
    assert.ok(info, 'info returned');
    assert.ok(info.audioStartSec > 0.9 && info.audioStartSec < 1.25,
        'fade crossing reported at the start of the fade, got ' + info.audioStartSec);
});

test('audio start: pure silence and unreadable buffers are undetermined (null)', () => {
    assert.strictEqual(AudioEnd.computeAudioStart(fakeBuffer([new Float32Array(SR)])), null,
        'an all-silent buffer has no audio start');
    assert.strictEqual(AudioEnd.computeAudioStart({ duration: 15, sampleRate: SR, numberOfChannels: 2 }), null,
        'a buffer without channel data cannot be scanned');
    assert.strictEqual(AudioEnd.computeAudioStart(null), null);
    assert.strictEqual(AudioEnd.computeAudioStart(undefined), null);
});

// ------------------------------------------------------- lib: classification

test('classify: before the marker is a header stall, at or after is a stutter', () => {
    assert.strictEqual(StallWatch.classifyStall(3, 9), 'header');
    assert.strictEqual(StallWatch.classifyStall(8.999, 9), 'header');
    assert.strictEqual(StallWatch.classifyStall(9, 9), 'stutter', 'at the marker the music has started');
    assert.strictEqual(StallWatch.classifyStall(12, 9), 'stutter');
});

test('classify: no marker, a zero marker, or a junk position keeps the old behavior', () => {
    assert.strictEqual(StallWatch.classifyStall(3, null), 'stutter');
    assert.strictEqual(StallWatch.classifyStall(3, undefined), 'stutter');
    assert.strictEqual(StallWatch.classifyStall(3, NaN), 'stutter');
    assert.strictEqual(StallWatch.classifyStall(0.5, 0), 'stutter', 'a zero marker means the music starts with the file');
    assert.strictEqual(StallWatch.classifyStall(NaN, 9), 'stutter');
});

// ------------------------------------------------------ lib: lyric cross-check

test('lyric check: a first word after the marker is a normal intro, never a flag', () => {
    assert.strictEqual(StallWatch.lyricPrecedesMarker(9, 12), false);
    assert.strictEqual(StallWatch.lyricPrecedesMarker(9, 9), false, 'a word at the marker is fine');
    assert.strictEqual(StallWatch.lyricPrecedesMarker(2, 20), false, 'a long instrumental intro is fine');
});

test('lyric check: a first word well before the marker flags it', () => {
    assert.strictEqual(StallWatch.lyricPrecedesMarker(9, 5), true, 'four seconds early is well before');
    assert.strictEqual(StallWatch.lyricPrecedesMarker(9, 6.99), true, 'just past the tolerance still flags');
});

test('lyric check: a first word a little before the marker is hand-timing slop, no flag', () => {
    assert.strictEqual(StallWatch.lyricPrecedesMarker(9, 8), false, 'one second early is within tolerance');
    assert.strictEqual(StallWatch.lyricPrecedesMarker(9, 7), false, 'exactly at the tolerance edge does not flag');
    assert.strictEqual(StallWatch.lyricPrecedesMarker(9, 8, 0.5), true, 'a tighter caller tolerance flags it');
});

test('lyric check: undetermined inputs never flag', () => {
    assert.strictEqual(StallWatch.lyricPrecedesMarker(null, 1), false);
    assert.strictEqual(StallWatch.lyricPrecedesMarker(9, null), false);
    assert.strictEqual(StallWatch.lyricPrecedesMarker(NaN, NaN), false);
    assert.strictEqual(StallWatch.lyricPrecedesMarker(undefined, undefined), false);
});

// ------------------------------------------- record shape: the server cleaner

function extractFn(src, name) {
    const re = new RegExp('function ' + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\}');
    const m = src.match(re);
    assert.ok(m, 'expected to find ' + name);
    return m[0];
}

test('server cleaner: audioStartMs survives the library backup round trip, zero included', () => {
    const SERVER_JS = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    const sandbox = { console };
    vm.createContext(sandbox);
    vm.runInContext(extractFn(SERVER_JS, 'cleanLibraryBackupRecord') +
        '\nthis.__clean = cleanLibraryBackupRecord;', sandbox);
    const clean = sandbox.__clean;
    assert.strictEqual(clean({ audioStartMs: 2500 }).audioStartMs, 2500);
    assert.strictEqual(clean({ audioStartMs: 0 }).audioStartMs, 0,
        'zero is a real detected start and must survive');
    assert.ok(!('audioStartMs' in clean({ audioStartMs: -1 })), 'a negative start is dropped');
    assert.ok(!('audioStartMs' in clean({})), 'an absent start stays absent');
    assert.ok(!('audioStartMs' in clean({ audioStartMs: 'soon' })), 'a junk start is dropped');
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

// The decode knobs: the synthetic buffer is digital silence
// for decodeHeaderSec, then a sine to decodeTotalSec.
let decodeHeaderSec = 2;
let decodeTotalSec = 30;

function syntheticDecodedBuffer() {
    const data = new Float32Array(Math.floor(decodeTotalSec * SR));
    const from = Math.floor(decodeHeaderSec * SR);
    for (let i = from; i < data.length; i++) data[i] = 0.5 * Math.sin(2 * Math.PI * 440 * i / SR);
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

// The long-task observer double: captures the player's
// callback so a test can feed it entries by hand.
let longTaskCallback = null;
class FakePerformanceObserver {
    constructor(cb) { longTaskCallback = cb; }
    observe() {}
    disconnect() {}
}
function feedLongTasks(durations) {
    assert.ok(longTaskCallback, 'the player started the long-task observer at init');
    longTaskCallback({ getEntries: () => durations.map(d => ({ duration: d })) });
}

// The load log lib resolves localStorage in this realm (it
// is require()d here and handed into the vm), so the stub
// lives on this realm's global as well as in the sandbox.
const storageData = new Map();
const localStorageStub = {
    getItem: (k) => (storageData.has(k) ? storageData.get(k) : null),
    setItem: (k, v) => { storageData.set(k, String(v)); },
    removeItem: (k) => { storageData.delete(k); }
};
global.localStorage = localStorageStub;
const LoadLog = require(path.join(ROOT, 'public', 'player', 'lib', 'loadlog.js'));

async function loadPlayer() {
    longTaskCallback = null;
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
        title: '',
        visibilityState: 'visible',
        hasFocus: () => true
    };
    class FakeBroadcastChannel {
        constructor() { this.onmessage = null; }
        postMessage() {}
        close() {}
    }
    // A performance double with Chrome's memory reading:
    // 51 MiB of JS heap, so the stall line's heap field has
    // a known value to assert.
    const performanceDouble = {
        now: () => performance.now(),
        memory: { usedJSHeapSize: 51 * 1048576, jsHeapSizeLimit: 2048 * 1048576 }
    };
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
        performance: performanceDouble,
        PerformanceObserver: FakePerformanceObserver,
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
        KaraokeAudioEnd: AudioEnd,
        KaraokeSearch: require(path.join(ROOT, 'public', 'player', 'lib', 'search.js')),
        KaraokeQueue: require(path.join(ROOT, 'public', 'player', 'lib', 'queue.js')),
        KaraokeFiles: require(path.join(ROOT, 'public', 'player', 'lib', 'files.js')),
        KaraokeResolve: require(path.join(ROOT, 'public', 'player', 'lib', 'resolve.js')),
        KaraokeServerLink: require(path.join(ROOT, 'public', 'player', 'lib', 'serverlink.js')),
        KaraokeXmlWrite: require(path.join(ROOT, 'public', 'player', 'lib', 'xmlwrite.js')),
        KaraokeSpotify: require(path.join(ROOT, 'public', 'player', 'lib', 'spotify.js')),
        KaraokeOverlays: require(path.join(ROOT, 'public', 'player', 'lib', 'overlays.js')),
        KaraokeWaveform: require(path.join(ROOT, 'public', 'player', 'lib', 'waveform.js')),
        KaraokeKeyName: require(path.join(ROOT, 'public', 'player', 'lib', 'keyname.js')),
        KaraokeSync: require(path.join(ROOT, 'public', 'player', 'lib', 'sync.js')),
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

async function seedPlayingSong(engine, trackOver) {
    const zipBuf = await makeZip();
    const zipFile = { kind: 'file', name: 'Artist - Title.zip', getFile: async () => zipBuf };
    const folder = { kind: 'directory', name: 'Karaoke', values: async function* () { yield zipFile; } };
    engine.setRootHandleForTest(folder, 'Karaoke');
    const track = Object.assign({
        id: 't1', kind: 'cdg', source: 'zip',
        _rel: ['Artist - Title.zip'],
        artist: 'Test Artist', title: 'Test Title',
        audioEntry: 'Artist - Title.mp3', graphicsEntry: 'Artist - Title.cdg',
        bpm: 120, lyrxPitchKey: 5
    }, trackOver || {});
    engine.state.libraryById.set('t1', track);
    engine.state.library = [track];
    const item = { queueId: 'q1', trackId: 't1', singer: 'Bruce', artist: 'Test Artist', title: 'Test Title', kind: 'cdg', rotation: 1, paused: false };
    engine.state.queue.state.queue.push(item);
    engine.state.queue.state.nowPlaying = 'q1';
    await engine.loadTrack(item, true);
    assert.strictEqual(engine.state.playing, true, 'track playing');
    return track;
}

const entriesNamed = (name) => LoadLog.entries().filter(e => e.event === name);

test('player wiring: the marker is detected, logged in m:ss, persisted, and classifies stalls', async () => {
    LoadLog.clear();
    decodeHeaderSec = 2;
    decodeTotalSec = 30;
    const { engine, sandbox } = await loadPlayer();
    try {
        const track = await seedPlayingSong(engine);

        // The load logged the marker once, in m:ss, naming
        // the track, and saved it on the record.
        const detected = entriesNamed('audio start detected');
        assert.strictEqual(detected.length, 1, 'one marker line for the load');
        assert.ok(detected[0].detail.includes('audioStart=0:02'), 'the marker is logged in m:ss: ' + detected[0].detail);
        assert.ok(detected[0].detail.includes('Test Artist - Test Title'), 'the line names the track');
        assert.ok(Math.abs(track.audioStartMs - 2000) < 60, 'the record carries the detected start, got ' + track.audioStartMs);
        assert.ok(Math.abs(engine.state.current.audioStartSec - 2) < 0.1, 'the holder carries the marker');
        const clean = engine.sync.sanitiseTrack(track);
        assert.strictEqual(clean.audioStartMs, track.audioStartMs, 'sanitiseTrack keeps the stored start');

        // Buffered playback (Dec 9, 2026): the sampled position
        // is the audio context clock; advancing the fake
        // context's currentTime is playback, freezing it is
        // the stall.
        const ctx = engine.outputDevice.getContext();
        assert.ok(ctx, 'the karaoke context exists');
        assert.ok(engine.playback.getPlayNode(), 'a plain source node is playing');

        // A freeze INSIDE the silent header (the position
        // sits at 0s, marker 2s), corroborated by a long task
        // (the retuned watch never logs drift alone): a
        // header stall, and no stutter line.
        engine.samplePlaybackStall();
        feedLongTasks([200]);
        await sleep(550);
        engine.samplePlaybackStall();
        const headerHits = entriesNamed('playback header stall');
        assert.strictEqual(headerHits.length, 1, 'exactly one header stall line');
        assert.ok(headerHits[0].detail.includes('audioStart=0:02'), 'the header line carries the marker: ' + headerHits[0].detail);
        assert.strictEqual(entriesNamed('playback stall').length, 0, 'a header freeze is not a stutter');

        // Long tasks land in the roll-up after the header
        // stall took its snapshot (the 200 ms task above).
        feedLongTasks([160, 40]);

        // Healthy lockstep past the marker (position ~2.2s).
        for (let i = 0; i < 2; i++) {
            ctx.currentTime += 1.1;
            await sleep(1100);
            engine.samplePlaybackStall();
        }
        assert.strictEqual(entriesNamed('playback stall').length, 0, 'healthy playback past the marker logs no stall');

        // A freeze AFTER the marker: a stutter line carrying
        // every enrichment field. The 160 ms task above is
        // still in the corroboration hint (nothing has
        // reported since it landed), so the episode confirms.
        await sleep(550);
        engine.samplePlaybackStall();
        const hits = entriesNamed('playback stall');
        assert.strictEqual(hits.length, 1, 'exactly one stutter line');
        const d = hits[0].detail;
        assert.ok(/stallMs=\d+/.test(d), 'the line carries stallMs: ' + d);
        assert.ok(d.includes('confirmedBy=long task'), 'the line names its confirmation: ' + d);
        assert.ok(d.includes('Test Artist - Test Title'), 'the line names the track');
        assert.ok(d.includes('last activity:'), 'the line carries the activity attribution');
        assert.ok(d.includes('heap=51.0MB'), 'the line carries the JS heap: ' + d);
        assert.ok(d.includes('longTasks=2 tasks, 200ms total, longest 160ms'), 'the line carries the long-task roll-up: ' + d);
        assert.ok(d.includes('tab=visible, focused'), 'the line carries the tab state: ' + d);
        assert.ok(d.includes('audioCtx=running@'), 'the line carries the AudioContext state and clock: ' + d);

        // The roll-up reset with that line: a second freeze
        // needs fresh corroboration (a new long task), and
        // then reports an empty roll-up window.
        feedLongTasks([180]);
        await sleep(550);
        engine.samplePlaybackStall();
        const hits2 = entriesNamed('playback stall');
        assert.strictEqual(hits2.length, 2, 'the second freeze logs too');
        assert.ok(hits2[1].detail.includes('longTasks=1 tasks, 180ms total, longest 180ms'),
            'the roll-up was reset by the first stutter line, so only the fresh 180 ms task is in this window: ' + hits2[1].detail);

        // Stopped: sampling is disarmed, no further lines.
        engine.stopPlayback();
        engine.samplePlaybackStall();
        await sleep(150);
        engine.samplePlaybackStall();
        assert.strictEqual(entriesNamed('playback stall').length, 2, 'no stall lines while stopped');
        assert.strictEqual(entriesNamed('playback header stall').length, 1, 'no header lines while stopped');
    } finally {
        try { if (engine.state.link) engine.state.link.stop(); } catch (e) {}
    }
});

test('player wiring: a stored audio start wins over a changed file', async () => {
    LoadLog.clear();
    // The file under the record now starts at 5 s, but the
    // record carries a stored 2 s detection: the stored
    // value is applied and no fresh detection runs.
    decodeHeaderSec = 5;
    decodeTotalSec = 30;
    const { engine } = await loadPlayer();
    try {
        const track = await seedPlayingSong(engine, { audioStartMs: 2000 });
        assert.strictEqual(entriesNamed('audio start detected').length, 0, 'no fresh detection ran');
        const fromLib = entriesNamed('audio start from library');
        assert.strictEqual(fromLib.length, 1, 'the stored value was applied');
        assert.ok(fromLib[0].detail.includes('audioStart=0:02'), 'the stored marker is the logged one: ' + fromLib[0].detail);
        assert.ok(Math.abs(engine.state.current.audioStartSec - 2) < 0.001, 'the holder carries the stored marker');
        assert.strictEqual(track.audioStartMs, 2000, 'the stored value was not rewritten');
    } finally {
        try { if (engine.state.link) engine.state.link.stop(); } catch (e) {}
    }
});

test('player wiring: the lyric cross-check flags only a first word well before the marker', async () => {
    LoadLog.clear();
    decodeHeaderSec = 6;
    decodeTotalSec = 30;
    const { engine } = await loadPlayer();
    try {
        await seedPlayingSong(engine);
        const current = engine.state.current;
        assert.ok(Math.abs(current.audioStartSec - 6) < 0.1, 'marker at ~6s, got ' + current.audioStartSec);
        assert.strictEqual(entriesNamed('audio start suspect').length, 0,
            'no lyric file at load, no flag');

        // A first word after the marker (an instrumental
        // intro): normal, no flag.
        current.lyrics = [{ time: 12.0, text: 'First sung line' }];
        current.audioStartLyricChecked = false;
        engine.checkAudioStartLyrics(current);
        assert.strictEqual(entriesNamed('audio start suspect').length, 0, 'an intro before the first word never flags');

        // A first word well before the marker: the scan must
        // have missed real sound, so the marker is suspect.
        current.lyrics = [{ time: 1.0, text: 'Impossibly early line' }];
        current.audioStartLyricChecked = false;
        engine.checkAudioStartLyrics(current);
        const flags = entriesNamed('audio start suspect');
        assert.strictEqual(flags.length, 1, 'exactly one suspect line');
        assert.ok(flags[0].detail.includes('first timed lyric at 0:01'), 'the flag names the lyric moment: ' + flags[0].detail);
        assert.ok(flags[0].detail.includes('audio start 0:06'), 'the flag names the marker: ' + flags[0].detail);
        assert.ok(flags[0].detail.includes('Test Artist - Test Title'), 'the flag names the track');

        // No timed lyrics at all: the check stays silent.
        current.lyrics = null;
        current.lyricsText = null;
        current.audioStartLyricChecked = false;
        engine.checkAudioStartLyrics(current);
        assert.strictEqual(entriesNamed('audio start suspect').length, 1, 'no lyric file, no new flag');
    } finally {
        try { if (engine.state.link) engine.state.link.stop(); } catch (e) {}
    }
});
