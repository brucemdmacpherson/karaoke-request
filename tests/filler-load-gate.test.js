// Tests for the v3.9.57 filler auto-start / Play fix (Bruce
// live, Dec 5 2026): with Auto start checked and no filler
// playing, pressing Play on a queued karaoke track started the
// filler during the track's load, the filler could not be
// stopped, and the karaoke track never played. Root causes
// covered here:
//   (a) every automatic filler-start gate tested only
//       state.current, which is assigned at the END of a load,
//       so the whole load window (6-27 s on the host's drive)
//       looked like an idle gap. A load in flight is now
//       karaoke-busy and blocks every automatic start,
//       including a start that was fired earlier and lands late.
//   (b) pressing Play while filler plays still stops the
//       filler, and auto-start stays out of the whole load.
// Dec 6, 2026 (the cue fix): (b)'s stop TIMING changed. The
// load used to fade the filler at load start, so a cue
// silenced the filler for the whole load window (6-40 s on a
// cold drive) and a failed cue killed it for nothing. The
// stop now runs at the load's commit point, when the cued
// track takes the stage: test (b) below asserts the filler
// keeps playing through the window and stops at the take.
// The same fix changed the Part 2 in-flight rule: a track
// ending while a cue load is in flight now starts the filler
// FOR the load window (the commit point stops it at the
// take), instead of leaving the transition silent.
//   (c) a manual Stop filler latched nothing, so the PR #80
//       arming paths restarted the filler on the same idle
//       moment. A manual stop now latches until a karaoke
//       track has played and ended (or the tab reloads).
//   (d) loadTrack had no re-entrancy guard: each Play press
//       during a load restarted the drive read from byte zero,
//       so a slow track could never finish loading. Repeat
//       presses for the same item now share the in-flight load.
//
// Part 1 loads the real player in a vm (the
// tests/silence-end-window.test.js pattern) and drives it with
// a zip file whose getFile() only resolves when the test
// releases it: the slow drive from the bug report. Part 2
// extracts onTrackEnded / karaokeBusy (the
// tests/filler-no-advance.test.js pattern) for the latch and
// in-flight transition rules.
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

test('(a) Play with a slow load in flight: auto-start never fires and the track reaches playback', async () => {
    const engine = await loadEngine();
    // Auto start loads unchecked now; the host enables it for
    // the session, which is the state this scenario tests.
    await engine.saveSetting('autoMusic', true);
    assert.strictEqual(engine.autoMusicOn(), true, 'precondition: Auto start is on');
    const zipBuf = await makeZip();
    const slow = slowZipHandle(zipBuf);
    const item = seedTrack(engine, slow);
    // Arm the filler mode while no folder is attached, so the
    // manual start inside setFiller cannot play anything; then
    // attach a filler folder holding a real song. From here a
    // filler start WOULD succeed if any gate let it through.
    await engine.setFiller(true);
    assert.strictEqual(engine.state.filler, true, 'the filler mode is armed');
    assert.strictEqual(engine.state.current, null, 'nothing is playing');
    await attachFillerWithSong(engine);
    assert.strictEqual(engine.fillerLooksStartable(), true, 'control: the filler looks startable while truly idle');
    // Press Play: the drive read hangs until released.
    const loadP = engine.loadTrack(item, true, 0, undefined, 60);
    await waitFor(() => slow.calls === 1, 'the drive read to start');
    assert.strictEqual(engine.state.loadingQueueId, 'q1', 'the load is marked in flight');
    assert.strictEqual(engine.karaokeBusy(), true, 'a loading karaoke track is karaoke-busy');
    assert.strictEqual(engine.fillerLooksStartable(), false, 'the cutover gate refuses during a load');
    assert.strictEqual(await engine.startFillerTrack(), false, 'an automatic filler start is refused during the load');
    assert.strictEqual(engine.state.current, null, 'no filler landed during the load');
    assert.strictEqual(engine.isFillerCurrent(), false);
    slow.release();
    assert.strictEqual(await loadP, true, 'the load completes once the drive read finishes');
    assert.strictEqual(engine.state.current.trackId, 't1', 'the karaoke track is on stage');
    assert.strictEqual(engine.state.playing, true, 'the karaoke track is playing');
    assert.strictEqual(engine.isFillerCurrent(), false, 'the filler never played');
});

test('(b) filler playing + Play: the filler plays through the load and stops when the track takes the stage', async () => {
    const engine = await loadEngine();
    await attachFillerWithSong(engine);
    await engine.setFiller(true);
    await waitFor(() => engine.isFillerCurrent() && engine.state.playing, 'the filler to be playing');
    const zipBuf = await makeZip();
    const slow = slowZipHandle(zipBuf);
    const item = seedTrack(engine, slow);
    const loadP = engine.loadTrack(item, true, 0, undefined, 60);
    await waitFor(() => slow.calls === 1, 'the karaoke drive read to start');
    // Dec 6, 2026 (the cue fix): the load no longer stops the
    // filler at load start. The filler plays through the load
    // window; the stop lands at the commit point, when the
    // cued track takes the stage (asserted after the release).
    assert.strictEqual(engine.isFillerCurrent(), true, 'the filler keeps playing during the load window');
    assert.strictEqual(engine.state.current, null, 'the stage is empty while the track loads');
    assert.strictEqual(engine.karaokeBusy(), true, 'the load window is karaoke-busy');
    assert.strictEqual(await engine.startFillerTrack(), false, 'auto-start does not restart the filler during the load');
    assert.strictEqual(engine.isFillerCurrent(), true, 'the filler stayed on during the load');
    slow.release();
    assert.strictEqual(await loadP, true, 'the load completes');
    assert.strictEqual(engine.state.current.trackId, 't1', 'the karaoke track reached the stage');
    assert.strictEqual(engine.state.playing, true, 'the karaoke track is playing');
    assert.strictEqual(engine.isFillerCurrent(), false, 'the filler stopped at the stage take and did not come back over the song');
});

test('(d) repeated Play presses during one in-flight load produce a single load', async () => {
    const engine = await loadEngine();
    const zipBuf = await makeZip();
    const slow = slowZipHandle(zipBuf);
    const item = seedTrack(engine, slow);
    const p1 = engine.loadTrack(item, true);
    const p2 = engine.loadTrack(item, true);
    const p3 = engine.loadTrack(item, true);
    await waitFor(() => slow.calls === 1, 'the drive read to start');
    await sleep(200);
    assert.strictEqual(slow.calls, 1, 'the drive read started exactly once');
    slow.release();
    const results = await Promise.all([p1, p2, p3]);
    assert.deepStrictEqual(results, [true, true, true], 'every Play press resolves with the one load');
    assert.strictEqual(slow.calls, 1, 'still exactly one drive read after completion');
    assert.strictEqual(engine.state.current.trackId, 't1', 'the track is on stage');
    assert.strictEqual(engine.state.playing, true, 'the track is playing');
});

test('(c) a manual Stop filler sticks for the gap; auto-start resumes after a song plays and ends', async () => {
    const engine = await loadEngine();
    // Auto start loads unchecked now; enable it for the
    // session so the song-end auto-start below can run.
    await engine.saveSetting('autoMusic', true);
    await attachFillerWithSong(engine);
    await engine.setFiller(true);
    await waitFor(() => engine.isFillerCurrent() && engine.state.playing, 'the filler to be playing');
    await engine.setFiller(false);
    assert.strictEqual(engine.state.fillerStopLatch, true, 'the manual stop latched');
    assert.strictEqual(engine.state.filler, false, 'the filler mode is off');
    assert.strictEqual(engine.fillerLooksStartable(), false, 'no automatic path sees the gap as startable while latched');
    await waitFor(() => engine.state.current === null, 'the stopped filler to leave the stage', 9000);
    assert.strictEqual(await engine.startFillerTrack(), false, 'the filler stays stopped in the same gap');
    // A song plays and ends: the genuine later idle transition.
    const zipBuf = await makeZip();
    const item = seedTrack(engine, fastZipHandle(zipBuf));
    assert.strictEqual(await engine.loadTrack(item, true), true, 'the song loads');
    assert.strictEqual(engine.state.playing, true, 'the song is playing');
    assert.strictEqual(engine.state.fillerStopLatch, true, 'the latch holds while the song plays');
    await engine.onTrackEnded();
    assert.strictEqual(engine.state.fillerStopLatch, false, 'the song end cleared the latch');
    assert.strictEqual(engine.isFillerCurrent(), true, 'auto-start filled the new gap');
});

// --- Part 2: extracted transition rules ---------------------------------

function extractFunction(src, name, isAsync) {
    const re = new RegExp((isAsync ? 'async function ' : 'function ') + name + '\\(\\) \\{[\\s\\S]*?\\n\\}');
    const m = src.match(re);
    assert.ok(m, 'expected to find ' + name + ' in app.js');
    return m[0];
}

function makeEndEngine(opts) {
    const o = Object.assign({
        fillerResults: [true],
        autoMusic: true,
        fillerMode: false,
        latch: false,
        loadingQueueId: null,
        finishedQueueId: 'q1',
        waitingSinger: true
    }, opts || {});
    const calls = { fillerStarts: 0, loadTrack: [], loadNowPlaying: 0 };
    const els = {};
    const el = (id) => els[id] || (els[id] = { textContent: '', style: {} });
    const nextItem = { queueId: 'q2', singer: 'Next Singer', artist: 'A', title: 'T', paused: false };
    const sandbox = {
        console,
        CROSSFADE_MS: 6000,
        trackEnding: false,
        fillerHandle: { name: 'Filler' },
        state: {
            filler: o.fillerMode,
            fillerStatus: 'Filler could not start: test reason',
            fillerStopLatch: o.latch,
            loadingQueueId: o.loadingQueueId,
            spotifyTokens: null,
            settings: { autoMusic: o.autoMusic, fillerSource: 'local' },
            current: { item: { queueId: o.finishedQueueId }, kind: 'cdg', singer: 'Singer One' },
            queue: {
                state: {
                    queue: o.waitingSinger ? [nextItem] : [],
                    nowPlaying: 'q2',
                    currentRotation: 1
                },
                markSung: () => ({ sung: { queueId: o.finishedQueueId }, nowPlaying: 'q2', currentRotation: 1 })
            }
        },
        $: el,
        stopPlayback: () => {},
        saveSetting: async () => {},
        saveQueueSession: () => {},
        refreshQueue: () => {},
        broadcastState: () => {},
        broadcastQueue: () => {},
        updatePlayBtn: () => {},
        updatePlayButton: () => {},
        startFillerTrack: async () => {
            calls.fillerStarts++;
            return o.fillerResults[Math.min(calls.fillerStarts - 1, o.fillerResults.length - 1)];
        },
        loadTrack: async (item) => { calls.loadTrack.push(item.queueId); return true; },
        loadNowPlaying: async () => { calls.loadNowPlaying++; return true; },
        // v3.9.57 merge: onTrackEnded / armFillerMode also write
        // the filler diagnostics log (PR #89); the log sink and
        // the kind helper are stubbed here, the source/reason
        // globals are declared in the extracted source below.
        // Dec 5, 2026: onTrackEnded also clears the small line
        // under the now line when a filler track ends; that DOM
        // helper is stubbed here (its display behavior is
        // covered by tests/spotify-now-playing.test.js).
        setNowSubLine: () => {},
        fillerLog: () => {},
        fillerKindForLog: () => 'local file',
        fillerSourceForLog: () => 'auto-start'
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    const src = [
        'let fillerStartSource = "";',
        'let fillerStopReason = "";',
        // The stop-landing flag updateFillerToggleBtn reads
        // (Dec 7, 2026); nothing is stopping in these scenarios.
        'let fillerStopping = false;',
        extractFunction(APP_JS, 'isFillerCurrent', false),
        extractFunction(APP_JS, 'karaokeBusy', false),
        extractFunction(APP_JS, 'autoMusicOn', false),
        extractFunction(APP_JS, 'fillerConfigured', false),
        extractFunction(APP_JS, 'updateFillerToggleBtn', false),
        extractFunction(APP_JS, 'armFillerMode', true),
        extractFunction(APP_JS, 'onTrackEnded', true),
        'this.__end = onTrackEnded; this.__busy = karaokeBusy;'
    ].join('\n');
    vm.runInContext(src, sandbox);
    return {
        end: () => vm.runInContext('__end()', sandbox),
        busy: () => vm.runInContext('__busy()', sandbox),
        calls, sandbox
    };
}

test('(c) a filler track ending while the stop latch is set does not restart the filler', async () => {
    const e = makeEndEngine({ latch: true, fillerMode: true, finishedQueueId: 'filler-abc' });
    await e.end();
    assert.strictEqual(e.calls.fillerStarts, 0, 'the latched stop is not undone by the filler track ending');
    assert.strictEqual(e.sandbox.state.fillerStopLatch, true, 'the latch survives a filler end: it is the same idle moment');
});

test('(c) a karaoke track ending clears the stop latch and auto-start fills the new gap', async () => {
    const e = makeEndEngine({ latch: true, finishedQueueId: 'q1' });
    await e.end();
    assert.strictEqual(e.sandbox.state.fillerStopLatch, false, 'the latch cleared at the song end');
    assert.strictEqual(e.calls.fillerStarts, 1, 'the filler started for the new gap');
    assert.deepStrictEqual(e.calls.loadTrack, [], 'the queue did not advance');
});

test('(a) a track ending while the next load is in flight starts the filler for the load window, and cues no second load', async () => {
    const e = makeEndEngine({ loadingQueueId: 'q2', finishedQueueId: 'q1' });
    await e.end();
    // Dec 6, 2026 (the cue fix): the in-flight cue load owns
    // the stage when it lands, but the gap until then is this
    // track's gap, so the filler starts for the window (the
    // load's commit point stops it at the take). Before this,
    // the load blocked the start and the transition was
    // silent for the whole load.
    assert.strictEqual(e.calls.fillerStarts, 1, 'the filler started for the load window');
    assert.deepStrictEqual(e.calls.loadTrack, [], 'no second load was cued');
    assert.strictEqual(e.calls.loadNowPlaying, 0, 'the queue did not advance');
    assert.strictEqual(e.sandbox.state.current, null, 'the finished track left the stage');
});

test('(a) a track ending while the next load is in flight, with Auto start off, starts no filler and cues no second load', async () => {
    const e = makeEndEngine({ loadingQueueId: 'q2', finishedQueueId: 'q1', autoMusic: false });
    await e.end();
    assert.strictEqual(e.calls.fillerStarts, 0, 'no filler start with Auto start off');
    assert.deepStrictEqual(e.calls.loadTrack, [], 'no second load was cued');
    assert.strictEqual(e.calls.loadNowPlaying, 0, 'the queue did not advance');
    assert.strictEqual(e.sandbox.state.current, null, 'the finished track left the stage');
});

test('karaokeBusy covers loading, loaded and paused karaoke, but not filler or idle', async () => {
    const e = makeEndEngine({});
    const s = e.sandbox.state;
    s.current = null;
    s.loadingQueueId = 'q9';
    assert.strictEqual(e.busy(), true, 'loading counts as busy');
    s.loadingQueueId = null;
    s.current = { item: { queueId: 'q1' } };
    assert.strictEqual(e.busy(), true, 'a loaded or paused karaoke track counts as busy');
    s.current = { item: { queueId: 'filler-1' } };
    assert.strictEqual(e.busy(), false, 'a filler track is not karaoke-busy');
    s.current = null;
    assert.strictEqual(e.busy(), false, 'an idle player is not busy');
});
