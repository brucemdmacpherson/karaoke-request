// Tests for the Dec 8, 2026 USB audio work (workstream A):
// a default audio device dropdown in the player settings,
// tied to the karaoke track only. Bruce runs show audio
// through a USB device because the Mac's headphone jack
// risks line noise; all earlier testing used the built-in
// output, so the USB path was first exercised live on
// Dec 8, 2026: the device added output latency the fixed
// +200 ms sync base did not cover (he hand-set the system
// slider to +500 ms), and a sample-rate fight colored the
// audio. Built here: the choice persists per machine as the
// global karaokeOutputDeviceId setting; the karaoke context
// is constructed on the chosen device, so its sample rate is
// the device's own rate and the decoder resamples once; the
// device's reported output latency folds into the lyric sync
// automatically underneath the sliders; a device that
// disappears falls back to the default output with a log
// line (the saved choice is kept and returns on replug); a
// browser that cannot route audio disables the control with
// an in-page note. The filler paths are never routed (the
// filler context is a separate object and is asserted
// untouched in shape only where the suite already covers it).
//
// Part 1 unit-tests lib/audiodevice.js directly. Part 2 loads
// the real player in a vm (the tests/filler-load-gate.test.js
// pattern) with a device-aware fake context: the USB device
// runs at 44.1 kHz with 300 ms of output latency, the
// built-in output at 48 kHz with 10 ms: the Dec 8 gap in
// miniature, including the +200 base + 300 device = +500
// total Bruce had to hand-set that night.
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
const AudioDevice = require(path.join(ROOT, 'public', 'player', 'lib', 'audiodevice.js'));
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

// --- Part 1: lib/audiodevice.js -----------------------------------------

test('lib: support detection', () => {
    assert.strictEqual(AudioDevice.sinkSelectionSupported({ setSinkId: async () => {} }), true);
    assert.strictEqual(AudioDevice.sinkSelectionSupported({}), false);
    assert.strictEqual(AudioDevice.sinkSelectionSupported(null), false);
    assert.strictEqual(AudioDevice.enumerationSupported({ mediaDevices: { enumerateDevices: async () => [] } }), true);
    assert.strictEqual(AudioDevice.enumerationSupported({}), false);
    assert.strictEqual(AudioDevice.enumerationSupported(null), false);
});

test('lib: device latency prefers outputLatency, falls back to baseLatency, junk reads 0', () => {
    assert.strictEqual(AudioDevice.deviceLatencyMs({ outputLatency: 0.3, baseLatency: 0.005 }), 300);
    assert.strictEqual(AudioDevice.deviceLatencyMs({ baseLatency: 0.012 }), 12);
    assert.strictEqual(AudioDevice.deviceLatencyMs({ outputLatency: 0, baseLatency: 0.012 }), 12);
    assert.strictEqual(AudioDevice.deviceLatencyMs({ outputLatency: NaN, baseLatency: undefined }), 0);
    assert.strictEqual(AudioDevice.deviceLatencyMs({}), 0);
    assert.strictEqual(AudioDevice.deviceLatencyMs(null), 0);
});

test('lib: the device list keeps audio outputs, folds the browser default, and names the unlabeled', () => {
    const list = AudioDevice.outputDevices([
        { kind: 'audiooutput', deviceId: 'default', label: 'MacBook Pro Speakers' },
        { kind: 'audiooutput', deviceId: '', label: '' },
        { kind: 'audiooutput', deviceId: 'usb-1', label: 'USB Audio' },
        { kind: 'audioinput', deviceId: 'mic-1', label: 'Mic' },
        { kind: 'audiooutput', deviceId: 'usb-2', label: '' },
        { kind: 'audiooutput', deviceId: 'usb-3' }
    ]);
    assert.deepStrictEqual(list, [
        { deviceId: 'usb-1', label: 'USB Audio' },
        { deviceId: 'usb-2', label: 'Output 1' },
        { deviceId: 'usb-3', label: 'Output 2' }
    ]);
    assert.deepStrictEqual(AudioDevice.outputDevices(null), []);
    assert.deepStrictEqual(AudioDevice.outputDevices('junk'), []);
});

// --- Part 2: the full player in a vm ------------------------------------

function makeElement() {
    const classes = new Set();
    return {
        style: {}, textContent: '', innerHTML: '', className: '', dataset: {},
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

// A context whose sink behaves like the Dec 8 hardware: the
// USB device (usb-1) runs at 44.1 kHz and reports 300 ms of
// output latency; anything else (the built-in output) runs
// at 48 kHz with 10 ms. setSinkId moves the sink (and its
// latency) but NOT the rate: the rate is a construction-time
// property, which is why the app rebuilds the context on a
// clear stage instead of only rerouting it.
class FakeAudioContext {
    constructor(opts) {
        this.state = 'running';
        this.currentTime = 0;
        this.destination = {};
        this.sinkId = (opts && typeof opts.sinkId === 'string') ? opts.sinkId : '';
        this.sampleRate = this.sinkId === 'usb-1' ? 44100 : 48000;
        this.outputLatency = this.sinkId === 'usb-1' ? 0.3 : 0.01;
        this.baseLatency = 0.005;
    }
    async setSinkId(id) {
        this.sinkId = id || '';
        this.outputLatency = this.sinkId === 'usb-1' ? 0.3 : 0.01;
    }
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

// A context from a browser with no routing support at all:
// no setSinkId anywhere, not even on the prototype.
class NoSinkAudioContext {
    constructor() {
        this.state = 'running';
        this.currentTime = 0;
        this.destination = {};
        this.sampleRate = 48000;
        this.baseLatency = 0.005;
    }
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
    async decodeAudioData() { return { duration: 180, sampleRate: 48000, numberOfChannels: 2 }; }
}

const USB_DEVICE = { kind: 'audiooutput', deviceId: 'usb-1', label: 'USB Audio Device', groupId: 'g1' };
const DEFAULT_DEVICE = { kind: 'audiooutput', deviceId: 'default', label: 'MacBook Pro Speakers', groupId: 'g0' };

async function loadEngine(opts) {
    const o = Object.assign({ settings: new Map(), devices: [DEFAULT_DEVICE, USB_DEVICE], contextClass: FakeAudioContext }, opts || {});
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
                enumerateDevices: async () => o.devices.slice(),
                addEventListener: () => {}
            }
        },
        alert: () => {}, confirm: () => false,
        open: () => null,
        fetch: async () => ({ status: 404, ok: false, json: async () => ({}) }),
        BroadcastChannel: FakeBroadcastChannel,
        AudioContext: o.contextClass,
        JSZip: RealJSZip,
        CdgDecoder: {
            countGraphicsPackets: () => 1,
            createDecoder: () => ({ reset: () => {}, render: () => {}, processRange: () => {}, packetsPerSecond: 300, countGraphicsPackets: () => 1 })
        },
        KaraokeDB: makeDb(o.settings),
        KaraokeLoadLog: LoadLog,
        KaraokeSync: require(path.join(ROOT, 'public', 'player', 'lib', 'sync.js')),
        KaraokeAudioDevice: AudioDevice,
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
    engine.__logSince = (n) => LoadLog.entries().slice(n);
    engine.__logCount = () => LoadLog.entries().length;
    await waitFor(() => engine.getWarmupInfo().done, 'the boot warm-up to finish');
    return engine;
}

test('the choice persists per machine under the global settings key and is restored on load', async () => {
    const store = new Map();
    const engine = await loadEngine({ settings: store });
    await engine.outputDevice.setDevice('usb-1');
    assert.strictEqual(store.get('settings:karaokeOutputDeviceId'), 'usb-1',
        'the choice is stored under the global (machine-level) settings key');
    assert.strictEqual(engine.outputDevice.getSavedId(), 'usb-1');
    // A fresh player on the same machine restores the choice
    // and builds its context on the device before any track
    // plays: sink and rate are the device\'s from the start.
    const engine2 = await loadEngine({ settings: store });
    assert.strictEqual(engine2.outputDevice.getSavedId(), 'usb-1', 'the choice is restored on load');
    const ctx2 = engine2.outputDevice.getContext();
    assert.ok(ctx2, 'the warm-up built a context');
    assert.strictEqual(ctx2.sinkId, 'usb-1', 'the restored context is constructed on the saved device');
    assert.strictEqual(ctx2.sampleRate, 44100, 'and at the device\'s own sample rate');
    assert.strictEqual(engine2.outputDevice.getLatencyMs(), 300, 'and its latency is already folded in');
});

test('choosing a device on a clear stage rebuilds the context at the device rate; the sync folds the device latency in', async () => {
    const engine = await loadEngine({});
    const before = engine.outputDevice.getContext();
    assert.ok(before, 'the warm-up built a context');
    assert.strictEqual(before.sinkId, '', 'the boot context is on the default output');
    assert.strictEqual(before.sampleRate, 48000);
    assert.strictEqual(engine.sync.effectiveSyncOffsetMs(), 210,
        'default device: the +200 ms base plus its 10 ms of reported latency');
    await engine.outputDevice.setDevice('usb-1');
    const after = engine.outputDevice.getContext();
    assert.notStrictEqual(after, before, 'the context was rebuilt for the device');
    assert.strictEqual(before.state, 'closed', 'the old context was closed');
    assert.strictEqual(after.sinkId, 'usb-1');
    assert.strictEqual(after.sampleRate, 44100, 'the rebuilt context runs at the USB device\'s rate, so the decoder resamples once');
    assert.strictEqual(engine.outputDevice.getLatencyMs(), 300);
    assert.strictEqual(engine.sync.effectiveSyncOffsetMs(), 500,
        'USB device: +200 base + 300 device latency = the +500 Bruce had to hand-set on Dec 8, now automatic');
    // Back to the default: the compensation follows the device.
    await engine.outputDevice.setDevice('');
    assert.strictEqual(engine.outputDevice.getContext().sinkId, '');
    assert.strictEqual(engine.sync.effectiveSyncOffsetMs(), 210);
});

test('a device that disappears falls back to the default output with a log line; replugging it restores it', async () => {
    const devices = [DEFAULT_DEVICE, USB_DEVICE];
    const engine = await loadEngine({ devices });
    await engine.outputDevice.setDevice('usb-1');
    assert.strictEqual(engine.outputDevice.getContext().sinkId, 'usb-1', 'precondition: the USB device has the output');
    // Unplug: the device leaves the enumeration.
    devices.splice(1, 1);
    const logAt = engine.__logCount();
    await engine.outputDevice.handleChange();
    assert.strictEqual(engine.outputDevice.getContext().sinkId, '', 'the output fell back to the system default');
    assert.strictEqual(engine.outputDevice.getLatencyMs(), 10, 'the sync compensation follows the fallback');
    assert.ok(engine.__logSince(logAt).some(e => e.event === 'output device fallback'),
        'the fallback is logged by name');
    assert.strictEqual(engine.outputDevice.getSavedId(), 'usb-1', 'the saved choice is kept');
    // Replug: the saved device takes the output back.
    devices.push(USB_DEVICE);
    await engine.outputDevice.handleChange();
    assert.strictEqual(engine.outputDevice.getContext().sinkId, 'usb-1', 'the replugged device has the output again');
    assert.strictEqual(engine.outputDevice.getLatencyMs(), 300);
});

test('with a track on stage the live context reroutes in place and the rate rebuild waits', async () => {
    const engine = await loadEngine({});
    // Stage a track directly (the shape finishLoad leaves):
    // the apply must not rebuild the context under it.
    const ctxBefore = engine.outputDevice.getContext();
    engine.state.current = { item: { queueId: 'q1' }, trackId: 't1', kind: 'cdg', title: 'Song', artist: 'Singer' };
    const logAt = engine.__logCount();
    await engine.outputDevice.setDevice('usb-1');
    const ctxAfter = engine.outputDevice.getContext();
    assert.strictEqual(ctxAfter, ctxBefore, 'the live context was NOT rebuilt under a staged track');
    assert.strictEqual(ctxAfter.sinkId, 'usb-1', 'it was rerouted to the chosen device');
    assert.strictEqual(ctxAfter.sampleRate, 48000, 'its rate is unchanged until the next clear-stage rebuild');
    assert.ok(engine.__logSince(logAt).some(e => e.event === 'output device rerouted'),
        'the in-place reroute is logged');
    engine.state.current = null;
});

test('a browser that cannot route audio disables the control with an in-page note and never throws', async () => {
    const engine = await loadEngine({ contextClass: NoSinkAudioContext });
    assert.strictEqual(engine.outputDevice.supported(), false, 'no setSinkId: routing is unsupported');
    const sel = engine.__els.karaokeOutputDeviceSel;
    assert.ok(sel, 'the dropdown exists');
    assert.strictEqual(sel.disabled, true, 'the dropdown is disabled');
    assert.ok(/cannot choose an output device/.test(engine.__els.karaokeOutputDeviceNote.textContent || ''),
        'the in-page note explains the degradation');
    await engine.outputDevice.setDevice('usb-1'); // must not throw
    assert.strictEqual(engine.outputDevice.getLatencyMs(), 0, 'no device latency is folded in');
    assert.strictEqual(engine.sync.effectiveSyncOffsetMs(), 200, 'the sync is the base alone');
});

test('the settings markup and script wiring are in place', () => {
    assert.ok(INDEX_HTML.includes('id="karaokeOutputDeviceSel"'), 'the dropdown is in the player page');
    assert.ok(INDEX_HTML.includes('id="karaokeOutputDeviceNote"'), 'the note line is in the player page');
    assert.ok(INDEX_HTML.includes('lib/audiodevice.js'), 'the page loads the device lib');
    assert.ok(!/alert\(|confirm\(/.test(fs.readFileSync(path.join(ROOT, 'public', 'player', 'lib', 'audiodevice.js'), 'utf8')),
        'the device lib uses no native dialogs');
});
