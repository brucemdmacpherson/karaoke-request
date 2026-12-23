// Spotify Premium gate, three-state plan semantics
// (v3.9.120). Bruce linked Spotify on his Windows machine
// and the account line read "Linked as Bruce - free
// account (playback needs Premium)" even though the
// account is Premium: Spotify's February 2026 API changes
// removed product, email and country from GET /me for
// Development Mode apps created after the change, and his
// developer app was created Dec 3, 2026, so his profile
// arrives with display_name only. The old gate treated a
// missing product as free and blocked him forever. Now:
// product 'premium' is Premium; a present non-premium
// product is an explicit free report and still blocks; a
// missing product is "not reported" (the line says so, the
// filler may attempt, and the Web Playback SDK judges); a
// failed profile read still blocks, with its own reason.
// These tests drive the real refreshSpotifyProfile through
// the engine's test hooks with a routed fetch standing in
// for api.spotify.com, and pin the gate, the account line,
// the blocker phrase and the profile log line for each of
// the four shapes. The harness follows
// tests/filler-startable-reason.test.js.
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
const APP_JS = fs.readFileSync(path.join(ROOT, 'public', 'player', 'app.js'), 'utf8');

const lsStore = new Map();
const localStorageStub = {
    getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
    setItem: (k, v) => { lsStore.set(k, String(v)); },
    removeItem: (k) => { lsStore.delete(k); }
};
global.localStorage = localStorageStub;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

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
    async decodeAudioData() { return { duration: 180, sampleRate: 44100, numberOfChannels: 2 }; }
}

function meResponse(status, obj) {
    const text = obj === null ? '' : JSON.stringify(obj);
    return {
        status, ok: status >= 200 && status < 300,
        text: async () => text,
        json: async () => JSON.parse(text)
    };
}

// meResponder(url) answers the /me request; anything else
// gets the 404 stub.
async function loadEngine(meResponder) {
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
    const fetchStub = async (url) => {
        if (String(url).includes('api.spotify.com/v1/me')) return meResponder(String(url));
        return { status: 404, ok: false, json: async () => ({}), text: async () => '' };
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
        performance: { now: () => Date.now() },
        navigator: {},
        alert: () => {}, confirm: () => false,
        open: () => null,
        fetch: fetchStub,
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
        KaraokeDriveLibrary: require(path.join(ROOT, 'public', 'player', 'lib', 'drivelibrary.js')),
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
    return { engine: sandbox.window.__engine, els };
}

async function linkedEngine(meResponder) {
    const { engine, els } = await loadEngine(meResponder);
    LoadLog.clear();
    await engine.saveSetting('autoMusic', true);
    await engine.saveSetting('fillerSource', 'spotify');
    engine.spotify.setTokensForTest({ accessToken: 'x', refreshToken: 'y', expiresAt: Date.now() + 3600000 });
    await engine.spotify.refreshProfile();
    const profileLogs = LoadLog.entries().filter(e => e.event === 'spotify profile');
    return { engine, els, profileLog: profileLogs.length ? profileLogs[profileLogs.length - 1] : null };
}

test('product premium: allowed, the line says Premium, the log names the product', async () => {
    const { engine, els, profileLog } = await linkedEngine(() =>
        meResponse(200, { display_name: 'Bruce', email: 'bruce@example.com', product: 'premium' }));
    assert.strictEqual(engine.spotify.isPremium(), true);
    assert.strictEqual(engine.fillerStartBlocker(false), '');
    assert.strictEqual(els.spotifyAccountLine.textContent, 'Linked as Bruce (bruce@example.com) - Premium');
    assert.ok(profileLog && profileLog.detail.includes('product=premium'), 'log: ' + (profileLog && profileLog.detail));
});

test('product free: blocked as free, the line says free, the log names the product', async () => {
    const { engine, els, profileLog } = await linkedEngine(() =>
        meResponse(200, { display_name: 'Bruce', product: 'free' }));
    assert.strictEqual(engine.spotify.isPremium(), false);
    assert.strictEqual(engine.fillerStartBlocker(false), 'Spotify reports the linked account as free (playback needs Premium)');
    assert.strictEqual(els.spotifyAccountLine.textContent, 'Linked as Bruce - free account (playback needs Premium)');
    assert.ok(profileLog && profileLog.detail.includes('product=free'), 'log: ' + (profileLog && profileLog.detail));
});

test('product missing (the February 2026 shape): allowed to attempt, the line says not reported, the log says so', async () => {
    const { engine, els, profileLog } = await linkedEngine(() =>
        meResponse(200, { display_name: 'Bruce' }));
    assert.strictEqual(engine.spotify.getProfile().product, '');
    assert.strictEqual(engine.spotify.isPremium(), true);
    assert.strictEqual(engine.fillerStartBlocker(false), '');
    assert.strictEqual(engine.fillerLooksStartable(), true);
    assert.strictEqual(els.spotifyAccountLine.textContent, 'Linked as Bruce - Spotify did not report a plan');
    assert.ok(profileLog && profileLog.detail.includes('product not reported'), 'log: ' + (profileLog && profileLog.detail));
});

test('profile read failure: blocked with its own reason, and the log carries the error', async () => {
    const { engine, profileLog } = await linkedEngine(() => meResponse(404, { error: 'not found' }));
    assert.strictEqual(engine.spotify.getProfile(), null);
    assert.strictEqual(engine.spotify.isPremium(), false);
    assert.strictEqual(engine.fillerStartBlocker(false), 'the Spotify profile could not be read');
    assert.strictEqual(engine.fillerLooksStartable(), false);
    assert.ok(profileLog && profileLog.detail.includes('read failed') && profileLog.detail.includes('404'),
        'log: ' + (profileLog && profileLog.detail));
});

test('source pins: the lumped messages are gone and the tester page agrees', () => {
    assert.ok(!APP_JS.includes('Spotify account is not Premium (or the profile could not be read)'),
        'the lumped filler skip message is gone');
    assert.ok(!APP_JS.includes("profile.product || 'free'"), 'no blank-product-is-free fallback in app.js');
    const tester = fs.readFileSync(path.join(ROOT, 'public', 'player', 'spotify-tester.js'), 'utf8');
    assert.ok(!tester.includes("profile.product || 'free'"), 'the tester page no longer calls a blank product free');
    assert.ok(tester.includes('not reported by Spotify'), 'the tester page names the unreported plan');
    assert.ok(APP_JS.includes("fillerLog('playback refused'"), 'an SDK account refusal is logged plainly');
});
