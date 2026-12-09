// Tests for the playback stall watch (Dec 6, 2026): the pure
// drift math in lib/stallwatch.js, and the player wiring that
// samples the playback position against the wall clock and
// writes a "playback stall" line to the load diagnostics log.
// The wiring was built for the ScriptProcessor pitch pipe
// (a main-thread freeze starved it); since buffered playback
// (Dec 9, 2026) the sampled position is the audio context
// clock, so the wiring test now freezes THAT: the failure it
// guards is the audio clock itself stalling.
//
// The lib tests feed synthetic (wallMs, posMs) sample streams:
// healthy playback (including the ScriptProcessor's ~93 ms
// consumption quanta) must never fire; a freeze of the size
// Bruce's session-3 recording showed (0.14-0.17 s) must fire
// exactly once with the right size; seeks must never fire.
//
// The wiring test loads the real player in a vm like
// tests/defer-push-while-playing.test.js; since buffered
// playback (Dec 9, 2026) the position the watch samples comes
// from the audio context clock, so the test advances (or
// freezes) the fake context's currentTime by hand.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const StallWatch = require(path.join(ROOT, 'public', 'player', 'lib', 'stallwatch.js'));
const RealJSZip = require(path.join(ROOT, 'public', 'player', 'vendor', 'jszip.min.js'));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ---------------------------------------------------------------- lib math

test('stall watch: steady playback never fires', () => {
    const w = StallWatch.create({ thresholdMs: 100 });
    for (let t = 0; t <= 5000; t += 100) {
        assert.strictEqual(w.sample(t, t), null, 'sample at ' + t);
    }
});

test('stall watch: processor-quantum jitter never fires', () => {
    // The ScriptProcessor pulls the pipeline in 4096-frame
    // chunks (~93 ms at 44.1 kHz): sampled every 16 ms, the
    // position sits still for several samples then jumps a
    // whole quantum. The drift oscillates inside one quantum
    // and must stay under the threshold throughout.
    const w = StallWatch.create({ thresholdMs: 100 });
    for (let t = 0; t <= 5000; t += 16) {
        const pos = Math.floor(t / 93) * 93;
        assert.strictEqual(w.sample(t, pos), null, 'sample at ' + t);
    }
});

test('stall watch: an uncorroborated 160 ms freeze does not fire (the retune)', () => {
    // Pre-retune this fired: 160 ms of drift growth in one
    // sample was over the old 100 ms threshold. It is exactly
    // the size the SoundTouch ingestion pattern produces on
    // healthy playback (see the burst test below), so the
    // retuned watch drops it: no corroboration, and nowhere
    // near the sustained-drift threshold.
    const w = StallWatch.create({ thresholdMs: 100 });
    assert.strictEqual(w.sample(0, 0), null);
    assert.strictEqual(w.sample(100, 100), null);
    assert.strictEqual(w.sample(200, 200), null);
    assert.strictEqual(w.sample(400, 240), null, 'a lone 160 ms growth is not evidence any more');
    assert.strictEqual(w.sample(500, 340), null);
    assert.strictEqual(w.sample(600, 440), null);
});

test('stall watch: a corroborated 300 ms freeze fires once, sized right', () => {
    // A 300 ms freeze whose window holds a 300 ms long task:
    // the soft threshold (250 ms) plus corroboration confirms
    // it. Sampled densely (50 ms), the growth accumulates
    // inside one episode and fires once.
    const w = StallWatch.create({});
    const hint = { longTaskMaxMs: 300 };
    assert.strictEqual(w.sample(0, 0, hint), null);
    let hits = 0;
    let lastHit = null;
    for (let t = 50; t <= 1000; t += 50) {
        const pos = t <= 200 ? t : 200; // frozen at 200 from t=200 to t=500 (300 ms)
        const p = t <= 500 ? pos : 200 + (t - 500);
        const hit = w.sample(t, p, hint);
        if (hit) { hits++; lastHit = hit; }
    }
    assert.strictEqual(hits, 1, 'exactly one report for the freeze');
    assert.ok(lastHit.stallMs >= 250 && lastHit.stallMs <= 300, 'sized at the growth, got ' + lastHit.stallMs);
    assert.strictEqual(lastHit.corroborated, true);
});

test('stall watch: a sustained freeze with NO corroboration never fires, at any length', () => {
    // The recording evidence (Dec 7, 2026): even the 483 ms
    // spike had no audio dip, so drift alone is never
    // evidence. A 1000 ms position freeze with neither a
    // long task nor an audio gap behind it logs nothing.
    const w = StallWatch.create({});
    w.sample(0, 0);
    let hits = 0;
    for (let t = 100; t <= 2000; t += 100) {
        const pos = t <= 500 ? t : 500; // frozen at 500 for t in (500, 1500]
        const p = t <= 1500 ? pos : 500 + (t - 1500);
        if (w.sample(t, p)) hits++;
    }
    assert.strictEqual(hits, 0, 'uncorroborated drift must stay silent');
});

test('stall watch: an audio-gap-corroborated freeze fires per threshold of growth, not per sample', () => {
    // The same 1000 ms freeze, now confirmed by the
    // analyser's digital-zero gap: it logs once per 250 ms
    // threshold of new growth (three reports as the growth
    // crosses 300/600/900 at this sampling), not per sample.
    const w = StallWatch.create({});
    const hint = { audioGapMs: 600 };
    w.sample(0, 0, hint);
    let hits = 0;
    for (let t = 100; t <= 2000; t += 100) {
        const pos = t <= 500 ? t : 500;
        const p = t <= 1500 ? pos : 500 + (t - 1500);
        if (w.sample(t, p, hint)) hits++;
    }
    assert.strictEqual(hits, 3, 'three coalesced reports for a confirmed 1000 ms freeze, got ' + hits);
});

test('stall watch: the 483 ms shape fires only with corroboration', () => {
    // The live session's largest spike: between two samples
    // 483 ms of wall passed and the position did not keep
    // up. Bruce's recording shows the audio never dipped at
    // that moment, so on drift alone the retuned watch stays
    // silent; with a long task behind the window it reports
    // at its true size at once.
    const w = StallWatch.create({});
    w.sample(0, 0);
    w.sample(100, 100);
    assert.strictEqual(w.sample(583, 100), null, '483 ms of drift alone is not evidence');
    const w2 = StallWatch.create({});
    w2.sample(0, 0);
    w2.sample(100, 100);
    const hit = w2.sample(583, 100, { longTaskMaxMs: 400 });
    assert.ok(hit, 'a corroborated blocked window must fire');
    assert.strictEqual(Math.round(hit.stallMs), 483);
    assert.strictEqual(hit.confirmedBy, 'long task');
    // Playback resumes in lockstep: no second report.
    assert.strictEqual(w2.sample(683, 200, { longTaskMaxMs: 400 }), null);
});

test('stall watch: the SoundTouch ingestion burst pattern never fires, at any sample rate', () => {
    // THE v3.9.78 FLOOD, replayed. The vendored SoundTouch
    // filter ingests source in chunks of up to 16384 frames
    // (fillOutputBuffer): measured against the real vendor
    // code, sourcePosition jumps exactly 16384 frames
    // (371.5 ms at 44.1 kHz) on audio callbacks 0, 2, 6, 10,
    // ... and sits still for the 3 callbacks (~279 ms) in
    // between, while the audible output advances in real
    // time. Feed that exact ingestion pattern, sampled at
    // every cadence the player uses (rAF on a fast machine,
    // the heavy ~125 ms tick of the show machine, the 250 ms
    // and 500 ms interval cadences): the old 100 ms rule
    // fired per sample at 125 ms; the retuned watch must
    // stay silent for a full 65 s song at every cadence.
    const CB_MS = 4096 / 44.1; // one audio callback, ms
    const jumpAt = (cb) => cb === 0 || (cb >= 2 && (cb - 2) % 4 === 0);
    function ingestionPosAt(wallMs) {
        let pos = 0;
        for (let cb = 0; cb * CB_MS <= wallMs; cb++) {
            if (jumpAt(cb)) pos += 16384 / 44.1;
        }
        return pos;
    }
    for (const interval of [16.7, 100, 125, 250, 500]) {
        const w = StallWatch.create({});
        let fires = 0;
        for (let t = 0; t <= 65000; t += interval) {
            if (w.sample(t, ingestionPosAt(t))) fires++;
        }
        assert.strictEqual(fires, 0, 'no stall lines at a ' + interval + ' ms sample interval, got ' + fires);
    }
});

test('stall watch: a sub-threshold freeze does not fire', () => {
    const w = StallWatch.create({ thresholdMs: 100 });
    w.sample(0, 0);
    w.sample(100, 100);
    assert.strictEqual(w.sample(200, 140), null); // 60 ms lost
    assert.strictEqual(w.sample(300, 240), null);
});

test('stall watch: seeks re-base silently', () => {
    const w = StallWatch.create({ thresholdMs: 100 });
    w.sample(0, 0);
    w.sample(100, 100);
    // Seek 30 s forward: the position leaps past the wall.
    assert.strictEqual(w.sample(200, 30200), null);
    assert.strictEqual(w.sample(300, 30300), null);
    // Seek 20 s back: the position moves backwards.
    assert.strictEqual(w.sample(400, 10300), null);
    assert.strictEqual(w.sample(500, 10400), null);
    // And a genuine corroborated freeze after the seeks
    // still fires (500 ms of wall, 50 ms of position, with a
    // long task in the window).
    const hit = w.sample(1000, 10450, { longTaskMaxMs: 300 });
    assert.ok(hit, 'a freeze after a seek must still fire');
    assert.strictEqual(Math.round(hit.stallMs), 450);
});

test('stall watch: reset re-baselines', () => {
    const w = StallWatch.create({ thresholdMs: 100 });
    w.sample(0, 0);
    w.sample(100, 100);
    w.reset();
    // A wall jump across the reset (a pause, a new track) is
    // a fresh baseline, not a stall.
    assert.strictEqual(w.sample(10000, 100), null);
    assert.strictEqual(w.sample(10100, 200), null);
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

// The long-task observer double: captures the player's
// callback so a test can feed it entries by hand (the stall
// watch's corroboration hint reads them).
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

function stallEntries() {
    return LoadLog.entries().filter(e => e.event === 'playback stall');
}

test('player wiring: a frozen audio clock logs one playback stall line', async () => {
    LoadLog.clear();
    const { engine, sandbox } = await loadPlayer();
    try {
        await seedPlayingSong(engine);
        // Buffered playback (Dec 9, 2026): the sampled position
        // is the audio context clock. Advancing the fake
        // context's currentTime is healthy playback; freezing
        // it is the audio clock itself stalling (a hung output
        // device, an interrupted context), the failure the
        // watch now guards.
        const ctx = engine.outputDevice.getContext();
        assert.ok(ctx, 'the karaoke context exists');
        assert.ok(engine.playback.getPlayNode(), 'a plain source node is playing');

        // The load itself announces the decoded buffer's
        // memory residency in the log.
        const resident = LoadLog.entries().filter(e => e.event === 'playback memory resident');
        assert.strictEqual(resident.length, 1, 'one residency line for the load');
        assert.ok(/duration=180\.00s/.test(resident[0].detail), 'residency line carries the duration: ' + resident[0].detail);

        // Baseline sample, then healthy playback: the position
        // advances in lockstep with the wall clock.
        engine.samplePlaybackStall();
        ctx.currentTime += 0.25;
        await sleep(250);
        engine.samplePlaybackStall();
        assert.strictEqual(stallEntries().length, 0, 'healthy playback logs no stall');

        // Freeze the audio clock (the position stops advancing)
        // for over half a second of wall time, with a long
        // task in the window to corroborate it (the retuned
        // watch never logs drift alone): one stall line.
        feedLongTasks([300]);
        await sleep(550);
        engine.samplePlaybackStall();
        const hits = stallEntries();
        assert.strictEqual(hits.length, 1, 'exactly one stall line');
        const m = /stallMs=(\d+)/.exec(hits[0].detail);
        assert.ok(m, 'the line carries stallMs: ' + hits[0].detail);
        const stallMs = Number(m[1]);
        assert.ok(stallMs >= 400 && stallMs <= 800, 'stallMs in range, got ' + stallMs);
        assert.ok(hits[0].detail.includes('confirmedBy=long task'), 'the line names its confirmation: ' + hits[0].detail);
        assert.ok(hits[0].detail.includes('Test Artist - Test Title'), 'the line names the track');
        assert.ok(hits[0].detail.includes('last activity:'), 'the line carries the activity attribution');

        // Stopped: sampling is disarmed, no further lines.
        engine.stopPlayback();
        engine.samplePlaybackStall();
        await sleep(150);
        engine.samplePlaybackStall();
        assert.strictEqual(stallEntries().length, 1, 'no stall lines while stopped');
    } finally {
        try { if (engine.state.link) engine.state.link.stop(); } catch (e) {}
    }
});

test('player wiring: a frozen audio clock with NO corroboration logs nothing (the flood shape)', async () => {
    // The v3.9.78 live shape replayed through the real
    // player: the position stops advancing across repeated
    // samples (the old watch logged every one), but there is
    // no long task and no analyser in this harness (no
    // digital-zero gap evidence either), so the retuned
    // watch stays silent no matter how long the drift runs.
    // (The fake context's clock is never advanced here, so
    // the sampled position sits at 0 throughout.)
    LoadLog.clear();
    const { engine } = await loadPlayer();
    try {
        await seedPlayingSong(engine);
        engine.samplePlaybackStall();
        for (let i = 0; i < 5; i++) {
            await sleep(250);
            engine.samplePlaybackStall();
        }
        assert.strictEqual(stallEntries().length, 0, 'uncorroborated drift logs no stall lines');
        assert.strictEqual(
            LoadLog.entries().filter(e => e.event === 'playback header stall').length, 0,
            'and no header stall lines either');
    } finally {
        try { if (engine.state.link) engine.state.link.stop(); } catch (e) {}
    }
});

test('player wiring: releaseTrackBlobUrls revokes and untracks a load\'s blob URLs', async () => {
    // The heap audit's one clear retention: a load that
    // failed or was superseded after building its blob URLs
    // never reached finishLoad, so the URLs (and the Blob
    // byte copies behind them) stayed registered until some
    // later successful load revoked them. The release helper
    // the failed/superseded exits now call must revoke the
    // URLs and drop them from state.blobUrls at once.
    LoadLog.clear();
    const { engine } = await loadPlayer();
    try {
        await seedPlayingSong(engine);
        const current = engine.state.current;
        assert.ok(current.audioUrl && current.cdgUrl, 'the load built blob URLs');
        assert.strictEqual(engine.state.blobUrls.length, 2, 'both URLs are tracked');
        engine.releaseTrackBlobUrls(current);
        assert.strictEqual(engine.state.blobUrls.length, 0, 'the URLs are untracked at once');
        assert.strictEqual(current.audioUrl, null, 'the holder fields are cleared');
        assert.strictEqual(current.cdgUrl, null);
        // The failed/superseded exits in the load paths call
        // the helper (loadTrackLoad's catch and generation
        // guard, and loadManualFiles' catch).
        const src = fs.readFileSync(path.join(ROOT, 'public', 'player', 'app.js'), 'utf8');
        const calls = (src.match(/releaseTrackBlobUrls\(current\)/g) || []).length;
        assert.ok(calls >= 2, 'loadTrackLoad releases on its failure exits, found ' + calls);
        assert.ok(/releaseTrackBlobUrls\(local\)/.test(src), 'loadManualFiles releases on its failure exit');
    } finally {
        try { if (engine.state.link) engine.state.link.stop(); } catch (e) {}
    }
});
