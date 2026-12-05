// Tests for Auto start loading UNCHECKED (Bruce live on
// v3.9.58, Dec 5 2026): the autoMusic setting had persisted
// ON, so every player boot armed the filler mode from the
// boot resume and Spotify filler started before he touched
// anything (his log shows it at 18:14, 18:15, 18:23, 18:27).
// His ruling: "Auto Start on the filler should load as
// unchecked... Play in this section of the dashboard should
// ONLY play the karaoke track. It shouldn't affect the filler
// song at all."
//
// The fix: loadSettings forces state.settings.autoMusic off
// after reading the stored settings (the stored value is not
// honored at load and not written back), and the DEFAULT is
// off too. Checking the box still turns it on for the session
// through saveSetting; the next reload starts unchecked
// again. The boot resume follows from autoMusicOn(), so it
// can no longer fire at boot. The dashboard Play path
// (resume command -> resumePlayback -> loadNowPlaying ->
// loadTrack) is pinned by audit tests: it never arms or
// starts the filler; its only filler interaction is stopping
// a filler that is already playing (the existing "Play
// pressed (a singer takes the stage)" behavior).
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

// --- loadSettings: the stored value is not honored at load ------------------

function extract(re, label) {
    const m = APP_JS.match(re);
    assert.ok(m, 'expected to find ' + label + ' in app.js');
    return m[0];
}

async function runLoadSettings(stored) {
    const defaultsSrc = extract(/const DEFAULT_SETTINGS = \{[\s\S]*?\n\};/, 'DEFAULT_SETTINGS');
    const loadSrc = extract(/async function loadSettings\(\) \{[\s\S]*?\n\}/, 'loadSettings');
    let uiApplied = false;
    const sandbox = {
        console,
        state: {},
        DB: { getSetting: async (k) => stored[k] },
        venueSettingKey: (name) => 'v1:' + name,
        applySettingsToUI: () => { uiApplied = true; }
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(defaultsSrc + '\n' + loadSrc +
        '\nthis.__load = loadSettings; this.__defaults = DEFAULT_SETTINGS;', sandbox);
    await sandbox.__load();
    return { settings: sandbox.state.settings, filler: sandbox.state.filler, defaults: sandbox.__defaults, uiApplied };
}

test('loadSettings: a stored autoMusic ON still loads unchecked', async () => {
    const r = await runLoadSettings({ 'v1:autoMusic': true, 'v1:tickerText': 'Stored ticker', 'v1:filler': true });
    assert.equal(r.settings.autoMusic, false,
        'Auto start is off after load even though the previous session stored it on');
    assert.equal(r.settings.tickerText, 'Stored ticker', 'other stored settings are still honored');
    assert.equal(r.filler, true, 'the filler MODE restore (v3.9.37) is untouched');
    assert.equal(r.uiApplied, true, 'the UI was painted from the loaded settings');
});

test('loadSettings: autoMusic loads off when stored off or never stored', async () => {
    assert.equal((await runLoadSettings({ 'v1:autoMusic': false })).settings.autoMusic, false);
    assert.equal((await runLoadSettings({})).settings.autoMusic, false);
    assert.equal((await runLoadSettings({})).defaults.autoMusic, false, 'the DEFAULT is off too');
});

// --- dashboard Play audit -----------------------------------------------------

function extractFn(name, isAsync) {
    return extract(new RegExp((isAsync ? 'async function ' : 'function ') + name + '\\([\\s\\S]*?\\n\\}'), name);
}

test('dashboard Play path never arms or starts the filler', () => {
    // The dashboard Play button sends the 'resume' command.
    assert.ok(APP_JS.includes("} else if (cmd.type === 'resume') {\n            await resumePlayback();"),
        'the dashboard resume command routes to resumePlayback');
    const resume = extractFn('resumePlayback', true);
    assert.ok(!resume.includes('armFillerMode'), 'resumePlayback never arms the filler mode');
    assert.ok(!resume.includes('startFillerTrack'), 'resumePlayback never starts the filler');
    assert.ok(!resume.includes('setFiller('), 'resumePlayback never toggles the filler mode');
    assert.ok(resume.includes('fadeOutFiller'), 'a playing filler is still stopped so the singer takes the stage');
    assert.ok(resume.includes('loadNowPlaying'), 'Play loads the karaoke track');
    const loadNow = extractFn('loadNowPlaying', true);
    assert.ok(!loadNow.includes('startFillerTrack') && !loadNow.includes('armFillerMode'),
        'loadNowPlaying only loads the karaoke track');
    const load = extractFn('loadTrackLoad', true);
    assert.ok(!load.includes('startFillerTrack(') && !load.includes('armFillerMode('),
        'the track load itself never starts or arms the filler');
    assert.ok(load.includes('fadeOutFiller'), 'a singer load still fades a playing filler out');
});

test('boot resume still gates on autoMusicOn (which now loads off)', () => {
    assert.ok(APP_JS.includes('if (autoMusicOn() && fillerConfigured() && !karaokeBusy() && !state.spotifyFillerPlaying && !state.fillerStopLatch)'),
        'the boot resume gate is unchanged: it follows autoMusicOn()');
    assert.ok(APP_JS.includes('state.settings.autoMusic = false;'),
        'loadSettings forces the in-memory value off');
});

// --- full player: boot with stored ON comes up silent ------------------------

const SR = 44100;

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

// A stored-settings DB: autoMusic was left ON by a previous
// session, and a filler folder handle is stored with permission
// granted and one playable file, so in the pre-fix player the
// boot resume WOULD have armed the mode and started the filler.
function makeDb() {
    const meta = new Map();
    const tracks = [];
    const mp3 = new Blob([crypto.randomBytes(32 * 1024)], { type: 'audio/mpeg' });
    mp3.name = 'Filler Song.mp3';
    const fileHandle = { kind: 'file', name: 'Filler Song.mp3', getFile: async () => mp3 };
    const fillerDir = {
        kind: 'directory', name: 'Filler',
        queryPermission: async () => 'granted',
        requestPermission: async () => 'granted',
        values: async function* () { yield fileHandle; }
    };
    const storedSettings = { 'v1:autoMusic': true };
    return {
        venueSettingKey: (v, n) => v + ':' + n,
        venueMediaKey: (v, n) => v + ':' + n,
        venueOverlayKey: (v, n) => v + ':' + n,
        getMeta: async (k) => (meta.has(k) ? meta.get(k) : null),
        setMeta: async (k, v) => { meta.set(k, v); },
        getSetting: async (k) => storedSettings[k],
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
        getFillerHandle: async () => ({ handle: fillerDir, name: 'Filler' }),
        saveFillerHandle: async () => {},
        clearFillerHandle: async () => {}
    };
}

function fakeDecodedBuffer() {
    const data = new Float32Array(SR * 10);
    for (let i = 0; i < SR * 6; i++) data[i] = 0.5 * Math.sin(2 * Math.PI * 440 * i / SR);
    return {
        numberOfChannels: 1, length: data.length, sampleRate: SR, duration: 10,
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
    async decodeAudioData() { return fakeDecodedBuffer(); }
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
        indexedDB: {},
        showDirectoryPicker: async () => { throw new Error('not used in this test'); },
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
    sandbox.window.__engine.__logEntries = () => sandbox.KaraokeLoadLog.entries();
    return sandbox.window.__engine;
}

test('player boot: stored Auto start ON comes up unchecked and the filler never starts', async () => {
    const engine = await loadEngine();
    try {
        // Give the fire-and-forget boot resume every chance to
        // fire (in the pre-fix player it armed the mode and
        // started the stored folder's filler here).
        await sleep(600);
        assert.equal(engine.autoMusicOn(), false, 'Auto start is off after boot despite the stored ON');
        assert.equal(engine.state.filler, false, 'the filler mode was not armed at boot');
        assert.equal(engine.state.current, null, 'nothing is playing after boot');
        const requests = engine.__logEntries().filter(e => e.event === 'filler start requested');
        assert.equal(requests.length, 0, 'no filler start was requested at boot, got: ' + JSON.stringify(requests));
        // Checking the box still works for the session.
        await engine.saveSetting('autoMusic', true);
        assert.equal(engine.autoMusicOn(), true, 'enabling Auto start in the session turns it on');
    } finally {
        try { if (engine.state.link) engine.state.link.stop(); } catch (e) {}
    }
});
