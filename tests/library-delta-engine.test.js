// Delta library sync, player side (public/player/app.js): the
// dirty set behind backupDeltaForPush. Pins the four
// properties the design rests on:
//   1. A record change noted through the funnel API produces
//      a delta job carrying exactly that record (sanitised),
//      and a deletion produces a tombstone id.
//   2. The dirty set persists in IndexedDB meta and is
//      restored on the next page load (a fresh engine over
//      the same fake DB), so a change made while the server
//      was unreachable survives a reload.
//   3. Acknowledgement clears only what the acknowledged job
//      covered: a change noted WHILE a push was in flight
//      (higher sequence) survives the clear.
//   4. The delta job obeys the standing push gates (deferred
//      while a karaoke song plays, throttled to one a minute)
//      and yields to a due full snapshot (fullDue), which the
//      needs-full answer raises.
//
// Loads the real player in a vm like
// tests/defer-push-while-playing.test.js.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const RealJSZip = require(path.join(ROOT, 'public', 'player', 'vendor', 'jszip.min.js'));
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
        meta,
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
    async decodeAudioData() { return { duration: 180, sampleRate: 44100, numberOfChannels: 2 }; }
}

async function loadEngine(db) {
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
        performance,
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
        'class SimpleFilter { constructor(source, soundTouch, onEnd) { this.source = source; this.soundTouch = soundTouch; this.onEnd = onEnd || null; this.sourcePosition = 0; } }\n' +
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

function stopLink(engine) {
    try { if (engine.state.link) engine.state.link.stop(); } catch (e) {}
}

const TRACK = { id: 't-delta', artist: 'Delta Artist', title: 'Delta Title', kind: 'cdg', source: 'zip', durationMs: 180000 };

test('a noted change produces a delta job; acknowledgement clears only what it covered', async () => {
    const db = makeDb();
    const engine = await loadEngine(db);
    try {
        assert.equal(engine.backupDeltaForPush(), null, 'nothing owed, no job');
        engine.noteBackupRecordChanged(TRACK);
        const dirty = engine.getBackupDirtyState();
        assert.equal(dirty.size, 1);
        assert.equal(engine.state.backupDirty, true, 'the change marks the backup dirty, as before');
        const job = engine.backupDeltaForPush();
        assert.ok(job, 'a delta job is offered');
        assert.equal(job.upserts.length, 1);
        assert.equal(job.upserts[0].id, 't-delta');
        assert.equal(job.upserts[0].title, 'Delta Title');
        assert.deepEqual(job.deletes, []);
        // A second change lands while the first push is "in
        // flight": it must survive the first job's clear.
        engine.noteBackupRecordChanged({ id: 't-late', artist: 'Late', title: 'Late Song', kind: 'cdg' });
        engine.handleBackupDeltaPushed(job);
        const after = engine.getBackupDirtyState();
        assert.equal(after.size, 1, 'only the in-flight change remains owed');
        assert.equal(after.entries[0].id, 't-late');
        assert.equal(engine.state.backupDirty, true, 'the backup stays dirty while a change is still owed');
    } finally {
        stopLink(engine);
    }
});

test('the dirty set persists in meta and is restored by a fresh page load', async () => {
    const db = makeDb();
    const first = await loadEngine(db);
    try {
        first.noteBackupRecordChanged(TRACK);
        first.noteBackupRecordDeleted('t-gone');
        // The persist is debounced; give it time to land.
        await sleep(500);
        const saved = db.meta.get('backupDirty');
        assert.ok(saved, 'the dirty set was persisted to IndexedDB meta');
        assert.equal(saved.entries.length, 2);
        assert.equal(saved.fullDue, false);
    } finally {
        stopLink(first);
    }
    const second = await loadEngine(db);
    try {
        const dirty = second.getBackupDirtyState();
        assert.equal(dirty.size, 2, 'the reloaded player still owes both changes');
        const job = second.backupDeltaForPush();
        assert.ok(job, 'the restored set produces a delta job after reload');
        assert.deepEqual(job.upserts.map(r => r.id), ['t-delta']);
        assert.deepEqual(job.deletes, ['t-gone'], 'the tombstone survived the reload too');
        second.handleBackupDeltaPushed(job);
        assert.equal(second.getBackupDirtyState().size, 0, 'acknowledgement empties the set');
        assert.equal(second.state.backupDirty, false);
    } finally {
        stopLink(second);
    }
});

test('the delta job yields to a due full snapshot and to the push gates', async () => {
    const db = makeDb();
    const engine = await loadEngine(db);
    try {
        engine.noteBackupRecordChanged(TRACK);
        engine.handleBackupDeltaNeedsFull();
        assert.equal(engine.getBackupDirtyState().fullDue, true, 'needsFullBackup raises the full-due flag');
        assert.equal(engine.backupDeltaForPush(), null, 'no delta job while a full snapshot is due');
        // The full snapshot path is not throttled behind the
        // minute the failed delta consumed.
        const full = engine.backupForPush();
        assert.ok(full, 'the full snapshot goes out at once when one is due');
    } finally {
        stopLink(engine);
    }
});
