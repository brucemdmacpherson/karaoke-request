// Drive resilience (Dec 9, 2026): bounded load retry,
// keep-alive, and a boot check for the karaoke drive
// (Bruce's TOSHIBA EXT USB drive).
//
// The live evidence, in Bruce's own sessions:
// - Dec 8 show: the drive stopped answering mid-show and
//   never came back. A load that retries forever would have
//   wedged that night behind a load that never fails and a
//   stage that never frees, so the retry is BOUNDED: 5 s
//   between attempts, about a 90 s window, then the load
//   fails through the normal path (which frees the stage so
//   the filler can cover, the Dec 8 fix), and a Cancel
//   control abandons the load at once.
// - Dec 9 test session: the first song timed out at the
//   15 s read bound after the drive sat untouched for
//   ~19 minutes, and the SAME load succeeded on a manual
//   retry moments later. That transient shape is what the
//   retry absorbs, what the keep-alive touch (one tiny read
//   every 3 minutes while a folder is attached) works to
//   prevent, and what the boot check (one test read at
//   startup) surfaces at setup instead of at the first song.
//
// Loads the real player in a vm (the
// tests/failed-load-frees-stage.test.js pattern), with the
// three timing constants shrunk by string replacement so
// the tests run in milliseconds: read bound 120 ms, retry
// delay 30 ms, retry window 400 ms (a "long window" profile
// for the cancel test). A hanging getFile stands in for the
// dead drive: raceReadTimeout abandons it at the bound and
// the load's failure path is the same catch the live
// timeout lands in.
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
const INDEX_HTML = fs.readFileSync(path.join(ROOT, 'public', 'player', 'index.html'), 'utf8');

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

// timing profiles: the production constants, shrunk.
const FAST = { read: 120, delay: 30, window: 400 };
const LONG = { read: 120, delay: 500, window: 6000 };

async function loadEngine(timing) {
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
    const shrink = (decl, value) => {
        assert.ok(code.includes(decl), 'expected the constant declaration: ' + decl);
        code = code.replace(decl, decl.replace(/= \d+/, '= ' + value));
    };
    shrink('const DRIVE_READ_TIMEOUT_MS = 15000;', timing.read);
    shrink('const DRIVE_RETRY_DELAY_MS = 5000;', timing.delay);
    shrink('const DRIVE_RETRY_WINDOW_MS = 90000;', timing.window);
    vm.runInContext(code, sandbox);
    const t0 = Date.now();
    while (!sandbox.window.__engine) {
        if (Date.now() - t0 > 10000) throw new Error('player init() never exposed window.__engine');
        await sleep(50);
    }
    const engine = sandbox.window.__engine;
    engine.__els = els;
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

// A folder whose directory iteration itself never answers:
// the probe's shape of a dead drive.
function hangingFolder() {
    return { kind: 'directory', name: 'Karaoke', values: () => ({ next: () => new Promise(() => {}) }) };
}

const never = () => new Promise(() => {});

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

test('production shape: constants, the cancel control, and the wiring pins', () => {
    assert.ok(APP_JS.includes('const DRIVE_RETRY_DELAY_MS = 5000;'), 'the retry delay is 5 s');
    assert.ok(APP_JS.includes('const DRIVE_RETRY_WINDOW_MS = 90000;'), 'the retry window is about 90 s');
    assert.ok(APP_JS.includes('const DRIVE_KEEPALIVE_MS = 180000;'), 'the keep-alive period is 3 minutes');
    assert.ok(INDEX_HTML.includes('id="driveRetryCancelBtn"'), 'the cancel control exists in the header');
    assert.ok(/id="driveRetryCancelBtn"[^>]*style="display:none"/.test(INDEX_HTML),
        'the cancel control starts hidden');
    assert.ok(APP_JS.includes("$('driveRetryCancelBtn').addEventListener('click', cancelDriveRetry);"),
        'the cancel control is wired to cancelDriveRetry');
    assert.ok(APP_JS.includes('if (attached) await checkDriveAtBoot();'),
        'init runs the boot check when the folder attached');
    assert.ok(APP_JS.includes('startDriveKeepAlive();'), 'attaching the folder starts the keep-alive');
    assert.ok(APP_JS.includes('stopDriveKeepAlive();'), 'forgetting the folder stops the keep-alive');
    // The retry wrapper has exactly one caller (loadTrack):
    // the prefetch paths never come through it.
    const calls = APP_JS.split('loadWithDriveRetry(').length - 1;
    assert.strictEqual(calls, 2, 'loadWithDriveRetry is defined once and called once (from loadTrack)');
    const loadAt = APP_JS.indexOf('async function loadTrack(');
    const callAt = APP_JS.indexOf('const p = loadWithDriveRetry(item, autoplay');
    const loadLoadAt = APP_JS.indexOf('async function loadTrackLoad(');
    assert.ok(loadAt >= 0 && callAt > loadAt && callAt < loadLoadAt,
        'the one call site sits inside loadTrack');
});

test('transient stall: a load whose first read times out succeeds on the retry', async () => {
    const engine = await loadEngine(FAST);
    const zipBuf = await makeZip();
    let getFileCalls = 0;
    const handle = {
        kind: 'file', name: 'Artist - Title.zip',
        getFile: () => { getFileCalls++; return getFileCalls === 1 ? never() : Promise.resolve(zipBuf); }
    };
    const item = seedTrack(engine, handle);
    const logAt = engine.__logCount();
    assert.strictEqual(await engine.loadTrack(item, true), true, 'the load succeeds after the retry');
    assert.strictEqual(engine.state.current.trackId, 't1', 'the track is on stage');
    assert.ok(getFileCalls >= 2, 'the drive was read again after the timeout (calls: ' + getFileCalls + ')');
    const entries = engine.__logSince(logAt);
    assert.ok(entries.some(e => e.event === 'drive read timeout'), 'the first read timed out at the bound');
    assert.ok(entries.some(e => e.event === 'drive read retry' && /attempt 1/.test(e.detail || '')),
        'the retry is logged by attempt');
    assert.ok(!entries.some(e => e.event === 'drive read retry' && /giving up/.test(e.detail || '')),
        'the retry did not give up');
    assert.ok(!engine.state.libraryById.get('t1').corrupted, 'a timeout never marks the track corrupted');
});

test('window expiry: the load fails, the stage frees, and nothing is marked corrupted', async () => {
    const engine = await loadEngine(FAST);
    const zipBuf = await makeZip();
    const good = { kind: 'file', name: 'Artist - Title.zip', getFile: async () => zipBuf };
    const item = seedTrack(engine, good);
    // The Flowers shape: the track plays, the host stops it
    // (Stop leaves it on stage), then the drive dies and the
    // host re-cues the same row.
    assert.strictEqual(await engine.loadTrack(item, true), true, 'the first load succeeds');
    engine.stopPlayback();
    assert.ok(engine.state.current, 'Stop leaves the track on stage');
    engine.setRootHandleForTest(folderWith([{
        kind: 'file', name: 'Artist - Title.zip', getFile: () => never()
    }]), 'Karaoke');
    const logAt = engine.__logCount();
    assert.strictEqual(await engine.loadTrack(item, true), false, 'the re-cue load fails once the window runs out');
    const entries = engine.__logSince(logAt);
    const retries = entries.filter(e => e.event === 'drive read retry' && /attempt \d+/.test(e.detail || ''));
    assert.ok(retries.length >= 2, 'the load retried more than once inside the window (got ' + retries.length + ')');
    assert.ok(entries.some(e => e.event === 'drive read retry' && /giving up/.test(e.detail || '')),
        'the give-up is logged');
    assert.strictEqual(engine.state.current, null, 'the failed load freed the stage');
    assert.strictEqual(engine.karaokeBusy(), false, 'the stage no longer reads karaoke-busy, so the filler can cover');
    assert.ok(entries.some(e => e.event === 'stage cleared after failed load'), 'the stage clear is logged');
    assert.ok(!engine.state.libraryById.get('t1').corrupted, 'a timeout never marks the track corrupted');
});

test('cancel: the host abandons a retrying load at once', async () => {
    const engine = await loadEngine(LONG);
    let getFileCalls = 0;
    const handle = { kind: 'file', name: 'Artist - Title.zip', getFile: () => { getFileCalls++; return never(); } };
    const item = seedTrack(engine, handle);
    const logAt = engine.__logCount();
    const t0 = Date.now();
    const pending = engine.loadTrack(item, true);
    // Wait until the first attempt has timed out and the load
    // is sitting in its retry wait, cancel control showing.
    await waitFor(() => engine.__els.driveRetryCancelBtn &&
        engine.__els.driveRetryCancelBtn.style.display === '', 'the cancel control to show', 4000);
    engine.cancelDriveRetry();
    const ok = await pending;
    const elapsed = Date.now() - t0;
    assert.strictEqual(ok, false, 'the cancelled load does not succeed');
    assert.ok(elapsed < 3000, 'the cancel settled the load promptly (' + elapsed + ' ms), not at the window end');
    const entries = engine.__logSince(logAt);
    assert.ok(entries.some(e => e.event === 'drive read retry' && /cancelled/.test(e.detail || '')),
        'the cancel is logged');
    assert.strictEqual(engine.__els.statusLine.textContent, 'Load cancelled. The drive was not answering.',
        'the status line says the load was cancelled');
    assert.strictEqual(engine.__els.driveRetryCancelBtn.style.display, 'none',
        'the cancel control hides once the load settles');
    assert.strictEqual(engine.state.current, null, 'nothing took the stage');
});

test('prefetch never retries: a hanging next track is read once and skipped', async () => {
    const engine = await loadEngine(FAST);
    const zipBuf = await makeZip();
    const good = { kind: 'file', name: 'Artist - Title.zip', getFile: async () => zipBuf };
    const item = seedTrack(engine, good);
    let nextGetFileCalls = 0;
    const hangHandle = { kind: 'file', name: 'Other - Song.zip', getFile: () => { nextGetFileCalls++; return never(); } };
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
    // Re-attach with both files on the drive, then play t1:
    // the next-track prefetch for t2 starts on its own.
    engine.setRootHandleForTest(folderWith([good, hangHandle]), 'Karaoke');
    const logAt = engine.__logCount();
    assert.strictEqual(await engine.loadTrack(item, true), true, 'the first track loads');
    await waitFor(() => nextGetFileCalls >= 1, 'the prefetch to read the next track', 4000);
    await sleep(600);
    const entries = engine.__logSince(logAt);
    assert.ok(!entries.some(e => e.event === 'drive read retry'),
        'no retry was logged for the prefetch');
    assert.ok(nextGetFileCalls <= 2,
        'the prefetch read the hanging track a bounded number of times, not on a retry loop (calls: ' + nextGetFileCalls + ')');
    assert.ok(!engine.state.libraryById.get('t2').corrupted, 'the prefetch timeout marks nothing corrupted');
});

test('keep-alive and boot check: silent with no folder, answering with one, warning on a dead one', async () => {
    const engine = await loadEngine(FAST);
    // No folder attached: the keep-alive is off and a tick is
    // a no-op (nothing read, nothing logged).
    assert.strictEqual(engine.getDriveKeepAliveOn(), false, 'no folder, no keep-alive');
    assert.strictEqual(await engine.probeDrive(), false, 'no folder, the probe cannot answer');
    let logAt = engine.__logCount();
    await engine.driveKeepAliveTick();
    assert.ok(!engine.__logSince(logAt).some(e => e.event === 'drive keep-alive failed'),
        'a tick with no folder logs nothing');
    // A live folder: attach starts the keep-alive, the probe
    // answers, the boot check logs the answer.
    engine.setRootHandleForTest(folderWith([]), 'Karaoke');
    assert.strictEqual(engine.getDriveKeepAliveOn(), true, 'attaching the folder starts the keep-alive');
    assert.strictEqual(await engine.probeDrive(), true, 'the probe answers on a live folder');
    logAt = engine.__logCount();
    assert.strictEqual(await engine.checkDriveAtBoot(), true, 'the boot check passes on a live drive');
    assert.ok(engine.__logSince(logAt).some(e => e.event === 'drive check' && /answered a test read/.test(e.detail || '')),
        'the boot check logs the drive answering');
    await engine.driveKeepAliveTick();
    assert.ok(!engine.__logSince(logAt).some(e => e.event === 'drive keep-alive failed'),
        'a tick on a live drive logs no failure');
    // Forgetting the folder stops the keep-alive.
    await engine.forgetFolder();
    assert.strictEqual(engine.getDriveKeepAliveOn(), false, 'forgetting the folder stops the keep-alive');
    // A dead drive: the boot check and the keep-alive both
    // say so in the log, as warnings only.
    engine.setRootHandleForTest(hangingFolder(), 'Karaoke');
    logAt = engine.__logCount();
    assert.strictEqual(await engine.checkDriveAtBoot(), false, 'the boot check fails on a dead drive');
    assert.ok(engine.__logSince(logAt).some(e => e.event === 'drive check' && /did NOT answer/.test(e.detail || '')),
        'the boot check logs the drive not answering');
    await engine.driveKeepAliveTick();
    assert.ok(engine.__logSince(logAt).some(e => e.event === 'drive keep-alive failed'),
        'the keep-alive failure is logged distinctly');
});
