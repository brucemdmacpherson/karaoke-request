// Tests for the Dec 9, 2026 permissions work (Bruce: "we
// need to code all the permissions we're using to ask for
// permission"). The live failure it answers: the v3.9.94
// Output device dropdown showed only "System default" on
// Bruce's machine, which has eight outputs (his USB box is
// a Realtek USB2.0 Audio), because Chrome only exposes the
// audio output list to a page that holds microphone
// permission and the player had never asked. Built here:
// the device-list unlock (in-page explanation first, then
// getUserMedia, the mic stopped the instant the list is
// read, a fresh enumeration that then carries real device
// names) and a Permissions panel in Settings listing every
// permission the player uses with its state and its ask.
//
// Part 1 unit-tests lib/permissions.js (the row model).
// Part 2 loads the real player in a vm (the
// tests/output-device.test.js pattern) with a Chrome-shaped
// fake: before the mic grant, enumerateDevices returns only
// the default entry; after it, the full named list.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const RealJSZip = require(path.join(ROOT, 'public', 'player', 'vendor', 'jszip.min.js'));
const LoadLog = require(path.join(ROOT, 'public', 'player', 'lib', 'loadlog.js'));
const AudioDevice = require(path.join(ROOT, 'public', 'player', 'lib', 'audiodevice.js'));
const Permissions = require(path.join(ROOT, 'public', 'player', 'lib', 'permissions.js'));
const APP_JS = fs.readFileSync(path.join(ROOT, 'public', 'player', 'app.js'), 'utf8');
const INDEX_HTML = fs.readFileSync(path.join(ROOT, 'public', 'player', 'index.html'), 'utf8');
const PERMISSIONS_JS = fs.readFileSync(path.join(ROOT, 'public', 'player', 'lib', 'permissions.js'), 'utf8');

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

// --- Part 1: lib/permissions.js -----------------------------------------

test('lib: state normalization and labels', () => {
    assert.strictEqual(Permissions.normalizeState('granted'), 'granted');
    assert.strictEqual(Permissions.normalizeState('prompt'), 'prompt');
    assert.strictEqual(Permissions.normalizeState('denied'), 'denied');
    assert.strictEqual(Permissions.normalizeState('junk'), 'unknown');
    assert.strictEqual(Permissions.normalizeState(undefined), 'unknown');
    assert.strictEqual(Permissions.stateLabel('granted'), 'Allowed');
    assert.strictEqual(Permissions.stateLabel('prompt'), 'Not asked yet');
    assert.strictEqual(Permissions.stateLabel('denied'), 'Blocked');
    assert.strictEqual(Permissions.stateLabel('not-set'), 'Not picked yet');
    assert.strictEqual(Permissions.stateLabel('unsupported'), 'Not available in this browser');
});

test('lib: the unlock explanation says the player never records and the mic goes straight back off', () => {
    assert.ok(/never records/.test(Permissions.MIC_UNLOCK_EXPLANATION));
    assert.ok(/straight back off/.test(Permissions.MIC_UNLOCK_EXPLANATION));
    assert.ok(/System default/.test(Permissions.MIC_UNLOCK_EXPLANATION));
});

test('lib: rows for a fully allowed machine ask for nothing', () => {
    const rows = Permissions.buildRows({ microphone: 'granted', output: 'granted', karaokeFolder: 'granted', fillerFolder: 'granted' });
    assert.deepStrictEqual(rows.map(r => r.id), ['microphone', 'output', 'karaoke-folder', 'filler-folder']);
    assert.ok(rows.every(r => r.canAsk === false), 'nothing left to ask');
    assert.strictEqual(rows[0].stateLabel, 'Allowed');
    assert.strictEqual(rows[1].stateLabel, 'Available in this browser');
    assert.strictEqual(rows[2].stateLabel, 'Allowed');
});

test('lib: a not-yet-asked microphone can be asked; a blocked one cannot be re-asked from the page', () => {
    const prompt = Permissions.buildRows({ microphone: 'prompt', output: 'granted', karaokeFolder: 'granted', fillerFolder: 'granted' });
    assert.strictEqual(prompt[0].stateLabel, 'Not asked yet');
    assert.strictEqual(prompt[0].canAsk, true);
    assert.strictEqual(prompt[0].askLabel, 'Allow');
    const denied = Permissions.buildRows({ microphone: 'denied', output: 'granted', karaokeFolder: 'granted', fillerFolder: 'granted' });
    assert.strictEqual(denied[0].stateLabel, 'Blocked');
    assert.strictEqual(denied[0].canAsk, false, 'the browser will not show its prompt again');
    const unsupported = Permissions.buildRows({ microphone: 'unsupported', output: 'unsupported', karaokeFolder: 'granted', fillerFolder: 'granted' });
    assert.strictEqual(unsupported[0].stateLabel, 'Not available in this browser');
    assert.strictEqual(unsupported[0].canAsk, false);
    assert.strictEqual(unsupported[1].state, 'unsupported');
    assert.strictEqual(unsupported[1].stateLabel, 'Not available in this browser');
});

test('lib: folder rows distinguish not-picked from needs-reconnect', () => {
    const rows = Permissions.buildRows({ microphone: 'granted', output: 'granted', karaokeFolder: 'not-set', fillerFolder: 'prompt' });
    assert.strictEqual(rows[2].stateLabel, 'Not picked yet');
    assert.strictEqual(rows[2].askLabel, 'Pick folder');
    assert.strictEqual(rows[2].canAsk, true);
    assert.strictEqual(rows[3].stateLabel, 'Not asked yet');
    assert.strictEqual(rows[3].askLabel, 'Reconnect');
    assert.strictEqual(rows[3].canAsk, true);
});

// --- Part 2: the full player in a vm ------------------------------------

function makeElement() {
    const classes = new Set();
    const el = {
        style: {}, textContent: '', className: '', dataset: {},
        src: '', currentTime: 0, paused: true, duration: 0, offsetWidth: 0,
        value: '', disabled: false, readyState: 0, max: 0, min: 0, checked: false,
        children: [],
        classList: {
            toggle: (c, force) => { if (force) classes.add(c); else classes.delete(c); },
            contains: (c) => classes.has(c),
            add: (c) => classes.add(c),
            remove: (c) => classes.delete(c)
        },
        appendChild: function (child) { this.children.push(child); return child; },
        removeChild: () => {},
        addEventListener: () => {}, removeEventListener: () => {},
        getAttribute: () => null, setAttribute: () => {}, removeAttribute: () => {},
        getContext: () => ({ fillRect: () => {}, clearRect: () => {}, drawImage: () => {} }),
        querySelector: () => null, querySelectorAll: () => [],
        play: async () => {}, pause: () => {}, load: () => {},
        focus: () => {}, blur: () => {}, click: () => {},
        setPointerCapture: () => {}
    };
    // The stub's innerHTML must behave like the browser's:
    // assigning '' clears the children (the app's paints
    // rely on it), where a plain property would accumulate.
    let html = '';
    Object.defineProperty(el, 'innerHTML', {
        get: () => html,
        set: (v) => { html = v; if (v === '') el.children.length = 0; }
    });
    return el;
}

function makeDb(settingsStore) {
    const meta = new Map();
    const tracks = [];
    return {
        venueSettingKey: (v, n) => v + ':' + n,
        venueMediaKey: (v, n) => v + ':' + n,
        venueOverlayKey: (v, n) => v + ':' + n,
        getMeta: async (k) => (meta.has(k) ? meta.get(k) : null),
        setMeta: async (k, v) => { meta.set(k, v); },
        getSetting: async (k) => settingsStore.get(k),
        setSetting: async (k, v) => { settingsStore.set(k, v); },
        deleteSetting: async (k) => { settingsStore.delete(k); },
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
    constructor(opts) {
        this.state = 'running';
        this.currentTime = 0;
        this.destination = {};
        this.sinkId = (opts && typeof opts.sinkId === 'string') ? opts.sinkId : '';
        this.sampleRate = 48000;
        this.outputLatency = 0.01;
        this.baseLatency = 0.005;
    }
    async setSinkId(id) { this.sinkId = id || ''; }
    async close() { this.state = 'closed'; }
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
    async decodeAudioData() { return { duration: 180, sampleRate: this.sampleRate, numberOfChannels: 2 }; }
}

// Chrome's shape, before and after the microphone grant:
// before, enumerateDevices hands back only the default
// entry; after, the full list, with names. Bruce's machine:
// the Realtek USB2.0 Audio is the device that mattered.
const PRE_GRANT_DEVICES = [
    { kind: 'audiooutput', deviceId: 'default', label: '', groupId: 'g0' }
];
const POST_GRANT_DEVICES = [
    { kind: 'audiooutput', deviceId: 'default', label: 'Realtek USB2.0 Audio', groupId: 'g0' },
    { kind: 'audiooutput', deviceId: 'usb-realtek', label: 'Realtek USB2.0 Audio', groupId: 'g1' },
    { kind: 'audiooutput', deviceId: 'speakers', label: 'Internal Speakers', groupId: 'g2' },
    { kind: 'audioinput', deviceId: 'mic-1', label: 'Default Microphone', groupId: 'g3' }
];

async function loadEngine(opts) {
    const o = Object.assign({ settings: new Map(), micMode: 'grant' }, opts || {});
    const env = {
        micState: 'prompt',
        gumCalls: [],
        trackStopped: false
    };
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
        navigator: {
            mediaDevices: {
                enumerateDevices: async () => (env.micState === 'granted' ? POST_GRANT_DEVICES : PRE_GRANT_DEVICES).slice(),
                getUserMedia: async (constraints) => {
                    env.gumCalls.push(constraints);
                    if (o.micMode === 'deny') {
                        env.micState = 'denied'; // Chrome records the denial as the permission state
                        const err = new Error('Permission denied');
                        err.name = 'NotAllowedError';
                        throw err;
                    }
                    env.micState = 'granted';
                    return { getTracks: () => [{ stop: () => { env.trackStopped = true; } }] };
                },
                addEventListener: () => {}
            },
            permissions: {
                query: async (desc) => {
                    if (desc && desc.name === 'microphone') {
                        return { state: env.micState, addEventListener: () => {} };
                    }
                    throw new Error('unknown permission: ' + (desc && desc.name));
                }
            }
        },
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
        KaraokeDB: makeDb(o.settings),
        KaraokeLoadLog: LoadLog,
        KaraokeSync: require(path.join(ROOT, 'public', 'player', 'lib', 'sync.js')),
        KaraokeAudioDevice: AudioDevice,
        KaraokePermissions: Permissions,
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
    const engine = sandbox.window.__engine;
    engine.__els = els;
    engine.__env = env;
    engine.__logSince = (n) => LoadLog.entries().slice(n);
    engine.__logCount = () => LoadLog.entries().length;
    await waitFor(() => engine.getWarmupInfo().done, 'the boot warm-up to finish');
    return engine;
}

test('before the grant the dropdown holds only System default and the unlock is offered', async () => {
    const engine = await loadEngine({});
    await engine.outputDevice.refreshList();
    await engine.permissions.refreshMicState();
    assert.deepStrictEqual(engine.outputDevice.getList(), [], 'the pre-grant enumeration folds away to nothing');
    const sel = engine.__els.karaokeOutputDeviceSel;
    assert.strictEqual(sel.children.length, 1, 'the dropdown has exactly one option');
    assert.strictEqual(sel.children[0].textContent, 'System default');
    assert.strictEqual(engine.permissions.getMicState(), 'prompt');
    assert.strictEqual(engine.permissions.deviceListLocked(), true, 'the list reads as locked');
    assert.strictEqual(engine.__els.showAudioDevicesBtn.style.display, '', 'the Show audio devices button is offered');
});

test('the unlock: explanation first, one mic ask, mic stopped at once, the named list lands', async () => {
    const engine = await loadEngine({});
    await engine.outputDevice.refreshList();
    // The explanation is what shows before any browser prompt.
    engine.permissions.beginUnlock();
    assert.strictEqual(engine.__els.deviceUnlockBox.style.display, '', 'the explanation box is shown');
    assert.ok(/never records/.test(engine.__els.deviceUnlockText.textContent), 'the explanation says the player never records');
    assert.strictEqual(engine.__env.gumCalls.length, 0, 'no mic ask has happened yet');
    const logAt = engine.__logCount();
    const ok = await engine.permissions.unlock();
    assert.strictEqual(ok, true);
    assert.strictEqual(engine.__env.gumCalls.length, 1, 'exactly one mic ask');
    assert.strictEqual(engine.__env.gumCalls[0].audio, true, 'audio only');
    assert.deepStrictEqual(Object.keys(engine.__env.gumCalls[0]), ['audio'], 'no video, nothing else');
    assert.strictEqual(engine.__env.trackStopped, true, 'the mic track was stopped immediately');
    assert.strictEqual(engine.permissions.getMicState(), 'granted');
    const list = engine.outputDevice.getList();
    assert.deepStrictEqual(list.map(d => d.label), ['Realtek USB2.0 Audio', 'Internal Speakers'],
        'the devices now arrive with their real names');
    const sel = engine.__els.karaokeOutputDeviceSel;
    assert.ok(sel.children.some(c => c.textContent === 'Realtek USB2.0 Audio'), 'the dropdown offers the Realtek by name');
    assert.strictEqual(engine.permissions.deviceListLocked(), false, 'the list is unlocked');
    assert.strictEqual(engine.__els.showAudioDevicesBtn.style.display, 'none', 'the unlock button retires');
    assert.ok(engine.__logSince(logAt).some(e => e.event === 'audio device list unlocked'),
        'the unlock is logged by name');
    // And the unlocked device is choosable end to end.
    await engine.outputDevice.setDevice('usb-realtek');
    assert.strictEqual(engine.outputDevice.getSavedId(), 'usb-realtek');
    assert.strictEqual(engine.outputDevice.getContext().sinkId, 'usb-realtek');
});

test('denial: no throw, the list stays limited, the in-page status explains, the panel shows Blocked', async () => {
    const engine = await loadEngine({ micMode: 'deny' });
    await engine.outputDevice.refreshList();
    const logAt = engine.__logCount();
    const ok = await engine.permissions.unlock();
    assert.strictEqual(ok, false, 'the unlock reports the denial');
    assert.strictEqual(engine.permissions.getMicState(), 'denied');
    assert.deepStrictEqual(engine.outputDevice.getList(), [], 'the list is still limited');
    assert.strictEqual(engine.__els.karaokeOutputDeviceSel.children.length, 1, 'still only System default');
    assert.ok(/not allowed/.test(engine.__els.deviceUnlockStatus.textContent), 'the in-page status explains the denial');
    assert.ok(engine.__logSince(logAt).some(e => e.event === 'audio device list unlock denied'),
        'the denial is logged by name');
    const rows = await engine.permissions.paintPanel();
    const mic = rows.find(r => r.id === 'microphone');
    assert.strictEqual(mic.stateLabel, 'Blocked');
    assert.strictEqual(mic.canAsk, false, 'a blocked grant cannot be re-asked from the page');
});

test('the panel lists all four permissions with their states, and its mic ask runs the unlock', async () => {
    const engine = await loadEngine({});
    const rows = await engine.permissions.paintPanel();
    assert.deepStrictEqual(rows.map(r => r.id), ['microphone', 'output', 'karaoke-folder', 'filler-folder']);
    assert.strictEqual(rows[0].stateLabel, 'Not asked yet');
    assert.strictEqual(rows[0].canAsk, true);
    assert.strictEqual(rows[1].stateLabel, 'Available in this browser');
    assert.strictEqual(rows[2].state, 'not-set', 'no karaoke folder picked in this harness');
    assert.strictEqual(rows[2].askLabel, 'Pick folder');
    assert.strictEqual(rows[3].state, 'not-set');
    const host = engine.__els.permissionsList;
    assert.strictEqual(host.children.length, 4, 'four rows are painted');
    const micRow = host.children[0];
    assert.ok(/Microphone/.test(micRow.children[0].textContent), 'the row is titled');
    assert.ok(micRow.children.some(c => c.textContent === 'Allow'), 'the row carries its Allow button');
    // The panel's ask routes into the same unlock flow.
    await engine.permissions.ask('microphone');
    assert.strictEqual(engine.permissions.getMicState(), 'granted');
    assert.ok(engine.outputDevice.getList().some(d => d.label === 'Realtek USB2.0 Audio'),
        'the panel ask unlocked the named list');
});

test('the settings markup, the unlock affordance, and the script wiring are in place', () => {
    assert.ok(INDEX_HTML.includes('id="karaokeOutputDeviceSel"'), 'the dropdown is in the player page');
    assert.ok(INDEX_HTML.includes('id="showAudioDevicesBtn"'), 'the Show audio devices button is in the page');
    assert.ok(INDEX_HTML.includes('id="deviceUnlockBox"'), 'the explanation box is in the page');
    assert.ok(INDEX_HTML.includes('id="deviceUnlockContinueBtn"'), 'the Continue button is in the page');
    assert.ok(INDEX_HTML.includes('id="permissionsList"'), 'the Permissions panel host is in the page');
    assert.ok(INDEX_HTML.includes('lib/permissions.js'), 'the page loads the permissions lib');
    assert.ok(!/alert\(|confirm\(/.test(PERMISSIONS_JS), 'the permissions lib uses no native dialogs');
    assert.ok(APP_JS.includes('audio device list unlocked'), 'the unlock logs its success');
    assert.ok(APP_JS.includes('audio device list unlock denied'), 'the unlock logs its denial');
});
