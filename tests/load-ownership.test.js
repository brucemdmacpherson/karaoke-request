// Tests for Ken's v3.9.67 review P1 #5 (load ownership),
// reproduced FIRST against the shipped code (the review finding
// was code traces only, not a reproduction):
//
//   (1) A -> B -> A on the same queue row: the load-promise
//       dedupe map reused the FIRST A promise for the second A
//       press, so the host's last press resolved with the
//       superseded first load (false) and B, not A, reached the
//       stage.
//   (2) A superseded load's late cleanup cleared the CURRENT
//       load's busy marker (state.loadingQueueId) on the same
//       row, because the clear compared only the queue id, which
//       both loads share.
//   (3) skipBadZipTrack awaited its library write (the corrupt
//       mark's DB.putTrack) with no ownership check afterwards,
//       so a failed ZIP load whose write finished after a
//       different load had started still advanced the queue and
//       stomped the newer load's track.
//
// All three reproduced on the pre-fix code with the scenarios
// below (each failed as described) and pass after the fix scopes
// dedupe, busy state, and queue advance to the current load
// attempt (generation ownership checks after awaits).
//
// The harness drives the real player in a vm (the
// tests/corrupt-zip.test.js pattern), with per-track zip file
// handles whose reads only complete when the test releases them.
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
async function waitFor(cond, what, timeoutMs) {
    const t0 = Date.now();
    while (!cond()) {
        // Generous: under a full `npm test` run dozens of test
        // processes share the box, and a process can be
        // descheduled for long wall-clock stretches between
        // polls; the waits here are on gated reads that either
        // start promptly in-process or never start at all.
        if (Date.now() - t0 > (timeoutMs || 120000)) throw new Error('timed out waiting for ' + what);
        await sleep(10);
    }
}
function deferred() {
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    return { promise, resolve };
}

// --- Player vm harness (tests/corrupt-zip.test.js pattern) ---------------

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

// putGate: when armed for a track id, DB.putTrack for that track
// waits until the test releases it (claim 3's slow library write).
function makeDb(putGate) {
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
        putTrack: async (t) => {
            if (putGate && putGate.armed && t && t.id === putGate.trackId) await putGate.promise;
            const i = tracks.findIndex(x => x.id === t.id); if (i >= 0) tracks[i] = t; else tracks.push(t);
        },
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
    createAnalyser() {
        return {
            fftSize: 2048, connect: () => {}, disconnect: () => {},
            getByteTimeDomainData: (arr) => { for (let i = 0; i < arr.length; i++) arr[i] = 200; }
        };
    }
    createBufferSource() {
        // Buffered playback (Dec 9, 2026): the karaoke path
        // plays through a plain buffer source.
        return { buffer: null, onended: null, connect: () => {}, disconnect: () => {}, start: () => {}, stop: () => {} };
    }
    async decodeAudioData() { return { duration: 180, sampleRate: 44100, numberOfChannels: 2 }; }
}

async function loadEngine(putGate) {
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
        KaraokeDB: makeDb(putGate),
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

// --- Seeding ---------------------------------------------------------------

async function makeZipBuf(stem) {
    const zip = new RealJSZip();
    zip.file(stem + '.mp3', crypto.randomBytes(4096));
    const cdg = Buffer.alloc(2048);
    for (let i = 0; i < cdg.length; i++) cdg[i] = i & 0xff;
    zip.file(stem + '.cdg', cdg);
    return zip.generateAsync({ type: 'nodebuffer' });
}

// A zip file handle whose reads only complete on release();
// release is order-independent and resolves every pending read.
function gatedHandle(name, buf) {
    const h = {
        kind: 'file', name, calls: 0, _released: false, _waiters: [],
        getFile: () => {
            h.calls++;
            if (h._released) return Promise.resolve(buf);
            return new Promise(res => { h._waiters.push(res); });
        },
        release: () => {
            h._released = true;
            const w = h._waiters.splice(0);
            for (const res of w) res(buf);
        }
    };
    return h;
}

function seedFolder(engine, handles) {
    const folder = { kind: 'directory', name: 'Karaoke', values: async function* () { for (const h of handles) yield h; } };
    engine.setRootHandleForTest(folder, 'Karaoke');
}

function addZipTrack(engine, id, stem) {
    const track = {
        id, kind: 'cdg', source: 'zip',
        _rel: [stem + '.zip'],
        artist: 'Test Artist', title: stem,
        audioEntry: stem + '.mp3', graphicsEntry: stem + '.cdg'
    };
    engine.state.libraryById.set(id, track);
    engine.state.library.push(track);
    return track;
}

function addItem(engine, queueId, trackId, singer) {
    const item = { queueId, trackId, singer, artist: 'Test Artist', title: trackId, kind: 'cdg', rotation: 1, paused: false };
    engine.state.queue.state.queue.push(item);
    return item;
}

// --- Claim 1: A -> B -> A dedupe reuse -------------------------------------

// Each scenario boots a full player vm; run them strictly one
// at a time (the test runner otherwise starts the top-level
// tests concurrently, and three vm boots at once on a small CI
// box can starve a gated drive read past its wait).
const serial = (() => {
    let chain = Promise.resolve();
    return (name, fn) => test(name, async () => {
        let release;
        const mine = new Promise(r => { release = r; });
        const prev = chain;
        chain = mine;
        await prev;
        try { await fn(); } finally { release(); }
    });
})();

serial('claim 1: A -> B -> A on the same row loads A (the last press), not the superseded first A or B', async () => {
    const engine = await loadEngine(null);
    const hA = gatedHandle('Alpha.zip', await makeZipBuf('Alpha'));
    const hB = gatedHandle('Beta.zip', await makeZipBuf('Beta'));
    seedFolder(engine, [hA, hB]);
    engine.state.library = [];
    addZipTrack(engine, 'tA', 'Alpha');
    addZipTrack(engine, 'tB', 'Beta');
    const item = addItem(engine, 'q1', 'tA', 'Bruce');
    engine.state.queue.state.nowPlaying = 'q1';

    const pA1 = engine.loadTrack(item, true);
    await waitFor(() => hA.calls === 1, 'the first A drive read to start');
    item.trackId = 'tB';
    const pB = engine.loadTrack(item, true);
    await waitFor(() => hB.calls === 1, 'the B drive read to start');
    item.trackId = 'tA';
    const pA2 = engine.loadTrack(item, true);

    hA.release();
    hB.release();
    const [rA1, rB, rA2] = await Promise.all([pA1, pB, pA2]);
    assert.strictEqual(rA1, false, 'the first A load was superseded by B and drops its result');
    assert.strictEqual(rB, false, 'the B load was superseded by the second A press and drops its result');
    assert.strictEqual(rA2, true, 'the second A press is a real load of its own and completes');
    assert.ok(engine.state.current, 'a track is on stage');
    assert.strictEqual(engine.state.current.trackId, 'tA', 'the last press (A) is the track on stage');
});

// --- Claim 2: superseded cleanup clears the current busy marker ------------

serial('claim 2: a superseded load finishing late does not clear the current load busy marker on the same row', async () => {
    const engine = await loadEngine(null);
    const hA = gatedHandle('Alpha.zip', await makeZipBuf('Alpha'));
    const hB = gatedHandle('Beta.zip', await makeZipBuf('Beta'));
    seedFolder(engine, [hA, hB]);
    engine.state.library = [];
    addZipTrack(engine, 'tA', 'Alpha');
    addZipTrack(engine, 'tB', 'Beta');
    const item = addItem(engine, 'q1', 'tA', 'Bruce');
    engine.state.queue.state.nowPlaying = 'q1';

    const pA = engine.loadTrack(item, true);
    await waitFor(() => hA.calls === 1, 'the A drive read to start');
    item.trackId = 'tB';
    const pB = engine.loadTrack(item, true);
    await waitFor(() => hB.calls === 1, 'the B drive read to start');
    assert.strictEqual(engine.state.loadingQueueId, 'q1', 'precondition: the row reads busy under B');

    hA.release();
    assert.strictEqual(await pA, false, 'the superseded A load drops its result');
    assert.strictEqual(engine.state.loadingQueueId, 'q1',
        'B is still loading on this row, so the busy marker survives A finishing late');
    assert.strictEqual(engine.karaokeBusy(), true, 'the load window still reads karaoke-busy');

    hB.release();
    assert.strictEqual(await pB, true, 'the current B load completes');
    assert.strictEqual(engine.state.current.trackId, 'tB', 'B reaches the stage');
});

// --- Claim 3: failed ZIP advancing the queue after its library write -------

serial('claim 3: a failed ZIP whose library write finishes after a different load started does not advance the queue', async () => {
    const gate = deferred();
    const putGate = { armed: true, trackId: 'tBad', promise: gate.promise };
    const engine = await loadEngine(putGate);
    const garbage = crypto.randomBytes(8192);
    const hBad = { kind: 'file', name: 'Bad.zip', getFile: async () => garbage };
    const hNext = { kind: 'file', name: 'Next.zip', getFile: async () => makeZipBuf('Next') };
    const hOther = { kind: 'file', name: 'Other.zip', getFile: async () => makeZipBuf('Other') };
    seedFolder(engine, [hBad, hNext, hOther]);
    engine.state.library = [];
    addZipTrack(engine, 'tBad', 'Bad');
    addZipTrack(engine, 'tNext', 'Next');
    addZipTrack(engine, 'tOther', 'Other');
    const badItem = addItem(engine, 'q1', 'tBad', 'Bruce');
    addItem(engine, 'q2', 'tNext', 'Carol');
    const otherItem = addItem(engine, 'q3', 'tOther', 'Dave');
    engine.state.queue.state.nowPlaying = 'q1';

    // The corrupt zip fails to open; the skip path starts its
    // corrupt mark, whose DB write the gate holds open.
    const pBad = engine.loadTrack(badItem, true);
    await waitFor(() => {
        const t = engine.state.libraryById.get('tBad');
        return t.corrupted && engine.state.libraryById.get('tBad');
    }, 'the corrupt mark to be attempted', 2000).catch(() => {});
    await sleep(100); // let the skip reach the gated DB write

    // A different load starts and completes during the write.
    assert.strictEqual(await engine.loadTrack(otherItem, true), true, 'the other load completes during the write');
    assert.strictEqual(engine.state.current.trackId, 'tOther', 'the other track is on stage');

    gate.resolve();
    assert.strictEqual(await pBad, false, 'the failed ZIP load itself does not play');
    const badTrack = engine.state.libraryById.get('tBad');
    assert.ok(badTrack.corrupted, 'the corrupt mark still lands (marking is not the queue advance)');
    assert.strictEqual(engine.state.current.trackId, 'tOther',
        'the queue does not advance over the newer load: its track stays on stage');
    assert.notStrictEqual(engine.state.queue.state.nowPlaying, 'q2',
        'the queue pointer was not moved to the next row by the superseded skip');
});
