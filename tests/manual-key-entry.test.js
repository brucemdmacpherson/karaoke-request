// Manual key entry (Bruce, Dec 5, 2026): "I attempted to
// enter the key for Bop To The Top and it refused to save a
// manual entry." Bop's key was never auto-detected (best
// correlation 0.41, under the 0.5 floor), its XML pitch_key
// is blank, so a typed key is the only key it can ever have.
//
// What the investigation found, and what this file pins:
//   1. The save itself (transport KEY editor -> setManualKey
//      -> IndexedDB -> server write-through) works for every
//      natural spelling, and these tests drive it through
//      the REAL editor wiring (click, type, Enter/blur) with
//      an event-capable DOM: the older suites' fake elements
//      had no-op addEventListener, so the flow itself was
//      never exercised.
//   2. The value did not survive: a LYRX re-import rebuilt
//      every record from the XML and replaced the library,
//      carrying over only edited text fields and sync
//      offsets. A typed key (and the detected BPM and the
//      analysis stamps) was wiped back to the XML value --
//      for Bop, blank forever. The import merge now carries
//      the player's own values (see the re-import tests).
//   3. A typed key had no manual mark (BPM has bpmManual,
//      the key had nothing), so nothing downstream could
//      tell a host key from a detected or imported one.
//      setManualKey now stamps keyManual, sanitiseTrack and
//      the server backup cleaner preserve it, detection
//      never fills over it, and the re-import merge treats
//      it as the host's own value that beats the XML.
//   4. A rejected save was silent: the setter returned
//      false and the editor just reverted, leaving no line
//      in Load Diagnostics and nothing on screen. A rejected
//      edit is now logged and shown on the status line, and
//      a click that cannot open the editor is logged too.
//   5. A typed MINOR key saved but did not survive as a
//      minor (the v3.9.78 live test: Hotel California's own
//      title card says Bm, the detector returned "B", and
//      typing 'Bm' into the editor reverted to 'B' on save).
//      The record stored only the tonic number, which cannot
//      say major from minor, and the detector computed the
//      mode and discarded it. The record now carries keyMode
//      alongside the tonic: the editor stores the typed mode,
//      the detector persists its mode, and sanitiseTrack,
//      the server backup cleaner, the write-through, the
//      search row, and the re-import merge all thread it
//      exactly as they thread keyManual.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const RealJSZip = require(path.join(ROOT, 'public', 'player', 'vendor', 'jszip.min.js'));
const Analysis = require(path.join(ROOT, 'public', 'player', 'lib', 'analysis.js'));
const KeyName = require(path.join(ROOT, 'public', 'player', 'lib', 'keyname.js'));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const SR = 44100;

// --- player harness (event-capable fake DOM) ---------------------------------

function makeElement() {
    const classes = new Set();
    const listeners = {};
    return {
        style: {}, textContent: '', innerHTML: '', className: '', dataset: {},
        src: '', currentTime: 0, paused: true, duration: 0, offsetWidth: 0,
        clientWidth: 800, clientHeight: 72,
        value: '', disabled: false, readyState: 0, max: 0, min: 0, checked: false,
        classList: {
            toggle: (c, force) => { if (force) classes.add(c); else classes.delete(c); },
            contains: (c) => classes.has(c),
            add: (c) => classes.add(c),
            remove: (c) => classes.delete(c)
        },
        appendChild: () => {}, removeChild: () => {},
        addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); },
        removeEventListener: () => {},
        __fire: (type, ev) => { for (const fn of (listeners[type] || [])) fn(ev || {}); },
        __listenerCount: (type) => (listeners[type] || []).length,
        getAttribute: () => null, setAttribute: () => {}, removeAttribute: () => {},
        getContext: () => ({ fillRect: () => {}, clearRect: () => {}, drawImage: () => {}, fillText: () => {} }),
        querySelector: () => null, querySelectorAll: () => [],
        play: async () => {}, pause: () => {}, load: () => {},
        focus: () => {}, blur: () => {}, click: () => {}, select: () => {},
        scrollIntoView: () => {},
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
        clearFillerHandle: async () => {},
        __tracks: tracks
    };
}

function midiFreq(m) { return 440 * Math.pow(2, (m - 69) / 12); }

// An A major progression with a 120 BPM click: the detector
// hears key A (1) and ~120 BPM in this buffer.
function songBuffer() {
    const chords = [[57, 61, 64], [62, 66, 69], [64, 68, 71], [57, 61, 64]];
    const data = new Float32Array(8 * SR);
    let cursor = 0;
    for (const chord of chords) {
        const len = 2 * SR;
        const tones = [chord[0] - 12, chord[0], chord[1], chord[2]];
        for (let i = 0; i < len; i++) {
            let v = 0;
            for (const m of tones) v += Math.sin(2 * Math.PI * midiFreq(m) * i / SR);
            data[cursor + i] = v * 0.18;
        }
        cursor += len;
    }
    const period = Math.floor(SR * 60 / 120);
    const burst = Math.floor(SR * 0.03);
    for (let beat = 0; beat * period + burst < data.length; beat++) {
        const start = beat * period;
        for (let i = 0; i < burst; i++) {
            data[start + i] += 0.7 * Math.exp(-i / (burst / 4)) * Math.sin(2 * Math.PI * 1500 * i / SR);
        }
    }
    return { numberOfChannels: 1, length: data.length, sampleRate: SR, duration: 8, getChannelData: () => data };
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
    async decodeAudioData() { return songBuffer(); }
}

async function loadEngine() {
    const els = {};
    const store = new Map();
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
    const db = makeDb();
    let putCount = 0;
    const origPut = db.putTrack;
    db.putTrack = async (t) => { putCount++; return origPut(t); };
    const sandbox = {
        console,
        document: documentStub,
        location: { search: '?venue=v1', href: 'http://localhost/player/?venue=v1', hash: '' },
        sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
        localStorage: {
            getItem: (k) => (store.has(k) ? store.get(k) : null),
            setItem: (k, v) => { store.set(k, String(v)); },
            removeItem: (k) => { store.delete(k); }
        },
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
        KaraokeDB: db,
        LyrixXml: require(path.join(ROOT, 'public', 'player', 'lib', 'xml.js')),
        KaraokeSearch: require(path.join(ROOT, 'public', 'player', 'lib', 'search.js')),
        KaraokeQueue: require(path.join(ROOT, 'public', 'player', 'lib', 'queue.js')),
        KaraokeFiles: require(path.join(ROOT, 'public', 'player', 'lib', 'files.js')),
        KaraokeResolve: require(path.join(ROOT, 'public', 'player', 'lib', 'resolve.js')),
        KaraokeServerLink: require(path.join(ROOT, 'public', 'player', 'lib', 'serverlink.js')),
        KaraokeXmlWrite: require(path.join(ROOT, 'public', 'player', 'lib', 'xmlwrite.js')),
        KaraokeSpotify: require(path.join(ROOT, 'public', 'player', 'lib', 'spotify.js')),
        KaraokeOverlays: require(path.join(ROOT, 'public', 'player', 'lib', 'overlays.js')),
        Ticker: require(path.join(ROOT, 'public', 'player', 'lib', 'ticker.js')),
        Lrc: require(path.join(ROOT, 'public', 'player', 'lib', 'lrc.js')),
        KaraokeWaveform: require(path.join(ROOT, 'public', 'player', 'lib', 'waveform.js')),
        KaraokeKeyName: KeyName,
        KaraokeSync: require(path.join(ROOT, 'public', 'player', 'lib', 'sync.js')),
        KaraokeAnalysis: Analysis
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    sandbox.self = sandbox;
    vm.createContext(sandbox);
    // The load log runs inside the context so its localStorage
    // is the in-memory stub and tests can read entries back.
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'public', 'player', 'lib', 'loadlog.js'), 'utf8'), sandbox);
    let code = fs.readFileSync(path.join(ROOT, 'public', 'player', 'app.js'), 'utf8');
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
    return { engine, els, db, sandbox, putCount: () => putCount };
}

async function makeZip() {
    const zip = new RealJSZip();
    zip.file('Artist - Title.mp3', crypto.randomBytes(64 * 1024));
    const cdg = Buffer.alloc(32 * 1024);
    for (let i = 0; i < cdg.length; i++) cdg[i] = i & 0xff;
    zip.file('Artist - Title.cdg', cdg);
    return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

// Bruce's Bop To The Top as his library carries it: the XML
// pitch_key is blank (''), the detector filled the BPM and
// spent its pass (best key correlation under the floor, so
// the key stayed blank).
async function seedBop(ctx, over) {
    const zipBuf = await makeZip();
    const zipFile = { kind: 'file', name: 'Artist - Title.zip', getFile: async () => zipBuf };
    const folder = { kind: 'directory', name: 'Karaoke', values: async function* () { yield zipFile; } };
    ctx.engine.setRootHandleForTest(folder, 'Karaoke');
    const track = Object.assign({
        id: 'lyrx:bop', kind: 'cdg', source: 'zip',
        _rel: ['Artist - Title.zip'],
        artist: 'High School Musical', title: 'Bop To The Top',
        audioEntry: 'Artist - Title.mp3', graphicsEntry: 'Artist - Title.cdg',
        lyrxPitchKey: '', bpm: 115, bpmManual: false,
        autoAnalysed: true, analysisVersion: Analysis.ANALYSIS_VERSION,
        durationMs: 120790
    }, over || {});
    ctx.engine.state.libraryById.set('lyrx:bop', track);
    ctx.engine.state.library = [track];
    const item = { queueId: 'q1', trackId: 'lyrx:bop', singer: 'Jordan', artist: 'High School Musical', title: 'Bop To The Top', kind: 'cdg', rotation: 1, paused: false };
    ctx.engine.state.queue.state.queue.push(item);
    ctx.engine.state.queue.state.nowPlaying = 'q1';
    return track;
}

function stopLink(engine) {
    try { if (engine.state.link) engine.state.link.stop(); } catch (e) {}
}

// Drive the real editor: click the KEY label, type, commit.
async function editKey(ctx, typed, viaEnter) {
    ctx.els.keyLabel.__fire('click');
    assert.notStrictEqual(ctx.els.keyEdit.style.display, 'none', 'the KEY editor opened');
    ctx.els.keyEdit.value = typed;
    if (viaEnter) ctx.els.keyEdit.__fire('keydown', { key: 'Enter', preventDefault: () => {} });
    else ctx.els.keyEdit.__fire('blur');
    await sleep(30);
}

// --- the save, through the real editor wiring --------------------------------

test('player: a typed key saves through the transport editor, every natural spelling', async () => {
    const ctx = await loadEngine();
    try {
        const track = await seedBop(ctx);
        assert.strictEqual(await ctx.engine.loadTrack(ctx.engine.state.queue.state.queue[0], false), true);
        const cases = [
            ['A', true, 1, null, 'A'], ['Bb', false, 2, null, 'Bb'], ['C', true, 4, null, 'C'],
            ['G', false, 11, null, 'G'], ['Eb', true, 7, null, 'Eb'], ['F#', false, 10, null, 'Gb'],
            ['7', true, 7, null, 'Eb'], ['12', false, 12, null, 'Ab'],
            ['Ebm', true, 7, 'minor', 'Ebm'], ['Db minor', false, 5, 'minor', 'Dbm'],
            ['B', true, 3, null, 'B'], ['Bm', false, 3, 'minor', 'Bm']
        ];
        for (const [typed, viaEnter, stored, mode, shown] of cases) {
            track.lyrxPitchKey = '';
            delete track.keyManual;
            delete track.keyMode;
            ctx.els.keyLabel.textContent = '-';
            await editKey(ctx, typed, viaEnter);
            assert.strictEqual(Number(track.lyrxPitchKey), stored, 'typed ' + typed + ' stored as ' + stored);
            assert.strictEqual(track.keyMode || null, mode, 'typed ' + typed + ' carries mode ' + mode);
            assert.strictEqual(track.keyManual, true, 'typed ' + typed + ' is marked manual');
            const rec = ctx.db.__tracks.find(t => t.id === 'lyrx:bop');
            assert.ok(rec, 'the record reached the library DB');
            assert.strictEqual(Number(rec.lyrxPitchKey), stored, 'typed ' + typed + ' persisted to the DB');
            assert.strictEqual(rec.keyMode || null, mode, 'the mode persisted to the DB for ' + typed);
            assert.strictEqual(rec.keyManual, true, 'the manual mark persisted to the DB');
            assert.strictEqual(ctx.els.keyLabel.textContent, shown,
                'the transport row shows ' + shown + ' after typing ' + typed);
        }
    } finally { stopLink(ctx.engine); }
});

test('player: junk key entries are rejected, change nothing, and are surfaced', async () => {
    const ctx = await loadEngine();
    try {
        const track = await seedBop(ctx);
        assert.strictEqual(await ctx.engine.loadTrack(ctx.engine.state.queue.state.queue[0], false), true);
        for (const junk of ['H', '0', '13', 'xyz']) {
            await editKey(ctx, junk, true);
            assert.strictEqual(track.lyrxPitchKey, '', 'junk ' + junk + ' wrote nothing');
            assert.ok(!track.keyManual, 'junk ' + junk + ' left no manual mark');
            assert.match(ctx.els.statusLine.textContent, /not a key I can save/,
                'the rejection is on the status line for ' + junk + ': ' + ctx.els.statusLine.textContent);
        }
        const logged = ctx.sandbox.KaraokeLoadLog.entries().map(e => e.event + ' ' + (e.detail || ''));
        assert.ok(logged.some(l => l.startsWith('KEY edit rejected')), 'the rejection is in Load Diagnostics: ' + logged.join(' | '));
    } finally { stopLink(ctx.engine); }
});

test('player: a no-change blur rewrites neither the key nor the BPM (#108 protection)', async () => {
    const ctx = await loadEngine();
    try {
        const track = await seedBop(ctx, { lyrxPitchKey: 7, keyManual: true, bpm: 104.65, bpmManual: false });
        assert.strictEqual(await ctx.engine.loadTrack(ctx.engine.state.queue.state.queue[0], false), true);
        const putsBefore = ctx.putCount();
        // KEY: open (prefilled with the shown name) and blur untouched.
        ctx.els.keyLabel.__fire('click');
        assert.strictEqual(ctx.els.keyEdit.value, 'Eb', 'the editor opens prefilled with the shown key');
        ctx.els.keyEdit.__fire('blur');
        await sleep(30);
        assert.strictEqual(ctx.putCount(), putsBefore, 'an untouched KEY blur wrote nothing');
        assert.strictEqual(Number(track.lyrxPitchKey), 7, 'the key is unchanged');
        assert.strictEqual(track.keyManual, true, 'the manual mark is unchanged');
        // BPM: the label shows the rounded 105; the record keeps 104.65.
        ctx.els.bpmLabel.__fire('click');
        assert.strictEqual(ctx.els.bpmEdit.value, '105', 'the BPM editor opens with the rounded display value');
        ctx.els.bpmEdit.__fire('blur');
        await sleep(30);
        assert.strictEqual(ctx.putCount(), putsBefore, 'an untouched BPM blur wrote nothing');
        assert.strictEqual(track.bpm, 104.65, 'the stored BPM keeps its two decimals');
        assert.strictEqual(track.bpmManual, false, 'the BPM was not marked manual by a no-change blur');
    } finally { stopLink(ctx.engine); }
});

test('player: detection never overwrites a manual key, even on the re-check path', async () => {
    const ctx = await loadEngine();
    try {
        // A v1-stamped record whose BPM is still blank earns
        // the v2 re-check; the buffer is in A, so an unguarded
        // pass would stamp key A over the host's Eb.
        const track = await seedBop(ctx, { bpm: undefined, bpmManual: false, autoAnalysed: true, analysisVersion: 1 });
        delete track.bpm;
        assert.strictEqual(await ctx.engine.analysis.setManualKey('lyrx:bop', 'Eb'), true);
        ctx.engine.analysis.maybeAnalyseTrack(track, songBuffer());
        const t0 = Date.now();
        while (Date.now() - t0 < 8000 && Number(track.analysisVersion) !== Analysis.ANALYSIS_VERSION) await sleep(50);
        assert.strictEqual(Number(track.analysisVersion), Analysis.ANALYSIS_VERSION, 'the re-check ran');
        assert.strictEqual(Number(track.lyrxPitchKey), 7, 'the manual key survived the re-check');
        assert.strictEqual(track.keyManual, true, 'the manual mark survived the re-check');
        assert.ok(Math.abs(track.bpm - 120) <= 3, 'the blank BPM was still filled, got ' + track.bpm);
        assert.strictEqual(track.bpmManual, false, 'the filled BPM is a detection, not a manual value');
        const rec = ctx.db.__tracks.find(t => t.id === 'lyrx:bop');
        assert.strictEqual(Number(rec.lyrxPitchKey), 7, 'the stored record keeps the manual key');
        assert.strictEqual(rec.keyManual, true, 'the stored record keeps the mark');
    } finally { stopLink(ctx.engine); }
});

test('player: a manual key survives a reload and displays from the stored record', async () => {
    const ctx = await loadEngine();
    try {
        await seedBop(ctx);
        assert.strictEqual(await ctx.engine.analysis.setManualKey('lyrx:bop', 'Eb'), true);
        await ctx.engine.loadLibraryFromDb();
        const reloaded = ctx.engine.state.libraryById.get('lyrx:bop');
        assert.ok(reloaded, 'the track is back after the reload');
        assert.strictEqual(Number(reloaded.lyrxPitchKey), 7, 'the key survived the reload');
        assert.strictEqual(reloaded.keyManual, true, 'the manual mark survived the reload');
        assert.strictEqual(KeyName.keyName(reloaded.lyrxPitchKey), 'Eb', 'the reloaded key displays as Eb');
        const out = ctx.engine.sync.sanitiseTrack(reloaded);
        assert.strictEqual(Number(out.lyrxPitchKey), 7, 'the backup shape keeps the key');
        assert.strictEqual(out.keyManual, true, 'the backup shape keeps the manual mark');
    } finally { stopLink(ctx.engine); }
});

// --- the re-import wipe (the reproduced refusal) ------------------------------

function bopXml(pitchKey) {
    return '<?xml version="1.0" encoding="UTF-8"?>\n<database>\n' +
        '<track id="4242" arti="High School Musical" titl="Bop To The Top" albm="Z Karaoke" ' +
        'fnam="High School Musical - Bop To The Top [Z Karaoke].zip" pitch_key="' + pitchKey + '" ' +
        'duration_ms="120790" mediatype="0" trck="" genr="" ostatus="" explicit="false"/>\n</database>';
}

async function runImport(ctx, xmlText, prev) {
    const xmlBlob = new Blob([xmlText], { type: 'text/xml' });
    const xmlEntry = { kind: 'file', name: 'database.xml', getFile: async () => xmlBlob };
    const folder = { kind: 'directory', name: 'Karaoke', values: async function* () { yield xmlEntry; } };
    ctx.engine.setRootHandleForTest(folder, 'Karaoke');
    ctx.engine.state.libraryById.set(prev.id, prev);
    ctx.engine.state.library = [prev];
    await ctx.db.putTrack(prev);
    await ctx.engine.importXml();
    await sleep(50);
    return ctx.engine.state.libraryById.get(prev.id);
}

test('player: a re-import no longer wipes a manual key (the Bop case)', async () => {
    const ctx = await loadEngine();
    try {
        const prev = {
            id: 'lyrx:4242', lyrxId: '4242', kind: 'cdg', source: 'zip',
            _rel: ['High School Musical - Bop To The Top [Z Karaoke].zip'],
            artist: 'High School Musical', title: 'Bop To The Top',
            lyrxAlbum: 'Z Karaoke', lyrxPath: 'High School Musical - Bop To The Top [Z Karaoke].zip',
            audioEntry: 'x.mp3', graphicsEntry: 'x.cdg',
            lyrxPitchKey: 7, keyManual: true, bpm: 115, bpmManual: false,
            autoAnalysed: true, analysisVersion: Analysis.ANALYSIS_VERSION,
            durationMs: 120790, missing: false, edited: false, syncOffsetMs: 0
        };
        const after = await runImport(ctx, bopXml('0'), prev);
        assert.ok(after, 'the track is in the imported library');
        assert.strictEqual(Number(after.lyrxPitchKey), 7, 'the manual key beat the blank XML pitch_key');
        assert.strictEqual(after.keyManual, true, 'the manual mark carried over');
        assert.strictEqual(after.bpm, 115, 'the detected BPM carried over (the XML has none)');
        assert.strictEqual(after.autoAnalysed, true, 'the analysis flag carried over');
        assert.strictEqual(Number(after.analysisVersion), Analysis.ANALYSIS_VERSION, 'the detector stamp carried over');
        const stored = ctx.db.__tracks.find(t => t.id === 'lyrx:4242');
        assert.strictEqual(Number(stored.lyrxPitchKey), 7, 'the stored record keeps the manual key after import');
    } finally { stopLink(ctx.engine); }
});

test('player: a re-import carries a minor key mode with its tonic, manual and detected alike', async () => {
    const ctx = await loadEngine();
    try {
        const baseRec = {
            id: 'lyrx:4242', lyrxId: '4242', kind: 'cdg', source: 'zip',
            _rel: ['High School Musical - Bop To The Top [Z Karaoke].zip'],
            artist: 'High School Musical', title: 'Bop To The Top',
            lyrxAlbum: 'Z Karaoke', lyrxPath: 'High School Musical - Bop To The Top [Z Karaoke].zip',
            audioEntry: 'x.mp3', graphicsEntry: 'x.cdg',
            lyrxPitchKey: 3, keyMode: 'minor', bpm: 115, bpmManual: false,
            autoAnalysed: true, analysisVersion: Analysis.ANALYSIS_VERSION,
            durationMs: 120790, missing: false, edited: false, syncOffsetMs: 0
        };
        // Manual minor: the host's Bm beats the blank XML key,
        // mode and all.
        const manual = await runImport(ctx, bopXml('0'), Object.assign({}, baseRec, { keyManual: true }));
        assert.strictEqual(Number(manual.lyrxPitchKey), 3, 'the manual tonic carried over');
        assert.strictEqual(manual.keyMode, 'minor', 'the manual key mode carried over');
        assert.strictEqual(KeyName.keyName(manual.lyrxPitchKey, manual.keyMode), 'Bm',
            'the re-imported record renders Bm, not B');
        // Detected minor: the XML has no key and no mode, so
        // both carry (the mode describes the carried tonic).
        const detected = await runImport(ctx, bopXml('0'), Object.assign({}, baseRec));
        assert.strictEqual(Number(detected.lyrxPitchKey), 3, 'the detected tonic carried over');
        assert.strictEqual(detected.keyMode, 'minor', 'the detected key mode carried over');
    } finally { stopLink(ctx.engine); }
});

test('player: an imported key that replaces a detected minor takes no mode with it', async () => {
    // The mode describes the tonic it was detected with.
    // When the XML pitch_key replaces that tonic, the old
    // mode must not ride along and misdescribe the new key:
    // the record is left modeless until something measures
    // or types the imported key's own mode. (Separate engine:
    // the player caches the database.xml handle, so a second
    // import in one engine re-reads the first file, exactly
    // as it re-reads the same file on the real drive.)
    const ctx = await loadEngine();
    try {
        const prev = {
            id: 'lyrx:4242', lyrxId: '4242', kind: 'cdg', source: 'zip',
            _rel: ['High School Musical - Bop To The Top [Z Karaoke].zip'],
            artist: 'High School Musical', title: 'Bop To The Top',
            lyrxAlbum: 'Z Karaoke', lyrxPath: 'High School Musical - Bop To The Top [Z Karaoke].zip',
            audioEntry: 'x.mp3', graphicsEntry: 'x.cdg',
            lyrxPitchKey: 3, keyMode: 'minor', bpm: 115, bpmManual: false,
            autoAnalysed: true, analysisVersion: Analysis.ANALYSIS_VERSION,
            durationMs: 120790, missing: false, edited: false, syncOffsetMs: 0
        };
        const after = await runImport(ctx, bopXml('4'), prev);
        assert.strictEqual(Number(after.lyrxPitchKey), 4, 'the XML pitch_key replaced the detected key');
        assert.ok(!after.keyMode, 'no mode from the replaced key rides the imported key');
    } finally { stopLink(ctx.engine); }
});

test('player: a re-import still lets an imported key win over a detected one', async () => {
    const ctx = await loadEngine();
    try {
        const prev = {
            id: 'lyrx:4242', lyrxId: '4242', kind: 'cdg', source: 'zip',
            _rel: ['High School Musical - Bop To The Top [Z Karaoke].zip'],
            artist: 'High School Musical', title: 'Bop To The Top',
            lyrxAlbum: 'Z Karaoke', lyrxPath: 'High School Musical - Bop To The Top [Z Karaoke].zip',
            audioEntry: 'x.mp3', graphicsEntry: 'x.cdg',
            lyrxPitchKey: 1, bpm: 98.5, bpmManual: true,
            autoAnalysed: true, analysisVersion: Analysis.ANALYSIS_VERSION,
            durationMs: 120790, missing: false, edited: false, syncOffsetMs: 0
        };
        const after = await runImport(ctx, bopXml('4'), prev);
        assert.strictEqual(Number(after.lyrxPitchKey), 4, 'the XML pitch_key replaced the merely detected key');
        assert.ok(!after.keyManual, 'no manual mark appears for an imported key');
        assert.strictEqual(after.bpm, 98.5, 'the manual BPM carried over');
        assert.strictEqual(after.bpmManual, true, 'the BPM manual flag carried over');
    } finally { stopLink(ctx.engine); }
});

// --- the server file: write-through, search row, full upload -----------------

let LIVE = null;
let serverProc = null;
let base = null;
let TOK = null;
let venueId = null;

async function api(method, p, opts = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (!opts.noAuth && TOK) headers.Authorization = 'Bearer ' + TOK;
    let res;
    try {
        res = await fetch(base + p, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
    } catch (e) { return { status: 0, data: null, error: e.message }; }
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { /* non-JSON body */ }
    return { status: res.status, data, text };
}

const venuePath = (suffix) => `/api/admin/venues/${encodeURIComponent(venueId)}/${suffix}`;

async function startLive() {
    serverProc = spawn(process.execPath, ['server.js'], {
        cwd: LIVE,
        env: { KARAOKE_PORT: '0', BIND_HOST: '127.0.0.1' },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    serverProc.stdout.on('data', (d) => { out += d.toString(); });
    serverProc.stderr.on('data', (d) => { out += d.toString(); });
    for (let i = 0; i < 50; i++) {
        const listening = out.match(/running on 127\.0\.0\.1:(\d+)/);
        if (listening) {
            base = 'http://127.0.0.1:' + listening[1];
            return;
        }
        if (serverProc.exitCode !== null || i === 49) assert.fail('live server did not start:\n' + out.slice(-2000));
        await sleep(200);
    }
}

test.before(async () => {
    LIVE = await fsp.mkdtemp(path.join(os.tmpdir(), 'manual-key-live-'));
    await Promise.all(['server.js', 'package.json', 'public'].map((name) =>
        fsp.cp(path.join(ROOT, name), path.join(LIVE, name), { recursive: true })
    ));
    await fsp.symlink(fs.realpathSync(path.join(ROOT, 'node_modules')), path.join(LIVE, 'node_modules'));
    await startLive();
    let r = await api('POST', '/api/setup/owner', { body: { username: 'owner', displayName: 'Owner', password: 'eight888' } });
    assert.equal(r.status, 200, 'owner setup: ' + JSON.stringify(r.data));
    TOK = r.data.token;
    r = await api('POST', '/api/setup/venue', { body: { name: 'Village Idiot' } });
    assert.equal(r.status, 200, 'venue setup: ' + JSON.stringify(r.data));
    venueId = r.data.venue.id;
    r = await api('POST', '/api/setup/complete', { body: {} });
    assert.equal(r.status, 200, 'setup complete: ' + JSON.stringify(r.data));
});

test.after(async () => {
    if (serverProc && serverProc.exitCode === null) {
        serverProc.kill('SIGTERM');
        await new Promise((r) => { serverProc.on('exit', r); setTimeout(r, 3000); });
        if (serverProc.exitCode === null) serverProc.kill('SIGKILL');
    }
    serverProc = null;
    if (LIVE) await fsp.rm(LIVE, { recursive: true, force: true });
});

// The record shape the player's backup carries (sanitiseTrack).
function bopRecord(over) {
    return Object.assign({
        id: 'lyrx:4242', lyrxId: '4242', artist: 'High School Musical', title: 'Bop To The Top',
        genre: '', notes: '', kind: 'cdg', origin: 'lyrx', lyrxAlbum: 'Z Karaoke', lyrxTrack: '',
        lyrxPath: 'High School Musical - Bop To The Top [Z Karaoke].zip',
        lyrxPitchKey: '', durationMs: 120790, explicit: false, ostatus: '',
        mediatype: '', missing: false, pathResolved: '', edited: false, _rel: null,
        bpm: 115, bpmManual: false, autoAnalysed: true, analysisVersion: 2, syncOffsetMs: 0
    }, over || {});
}

test('server: a manual key writes through, shows in search, and survives a full upload', async () => {
    // Seed the one library file the way the first backup does.
    let r = await api('POST', venuePath('player-backup'), {
        body: { chunk: 0, totalChunks: 1, libraryVersion: 1, library: [bopRecord()] }
    });
    assert.equal(r.status, 200, 'backup upload: ' + JSON.stringify(r.data));
    let s = await api('GET', venuePath('library-search') + '?q=bop');
    assert.equal(s.data.items.length, 1, 'the seeded track is searchable');
    assert.equal(s.data.items[0].key, '', 'the key starts blank, as in Bruce\'s library');
    assert.equal(s.data.items[0].keyMode, '', 'the row starts with no key mode');

    // The write-through the player sends on a manual save:
    // sanitiseTrack output, the key as the NUMBER the setter
    // stored, with the new manual mark. (The typed key here is
    // Eb minor: tonic 7 + keyMode 'minor'.)
    r = await api('POST', venuePath('player-backup-track'), {
        body: { track: bopRecord({ lyrxPitchKey: 7, keyManual: true, keyMode: 'minor' }) }
    });
    assert.equal(r.status, 200, 'upsert: ' + JSON.stringify(r.data));
    assert.equal(r.data.created, false, 'the record was replaced in place');

    r = await api('GET', venuePath('player-backup'));
    const stored = (r.data.library || []).find(t => t.id === 'lyrx:4242');
    assert.ok(stored, 'the record is in the server file');
    assert.equal(stored.lyrxPitchKey, '7', 'the server file carries the manual key');
    assert.equal(stored.keyManual, true, 'the server file carries the manual mark');
    assert.equal(stored.keyMode, 'minor', 'the server file carries the key mode');

    s = await api('GET', venuePath('library-search') + '?q=bop');
    assert.equal(s.data.items[0].key, '7', 'the picker search row carries the key (both pickers read this row)');
    assert.equal(s.data.items[0].keyMode, 'minor', 'the picker search row carries the key mode');
    assert.equal(KeyName.keyName(s.data.items[0].key, s.data.items[0].keyMode), 'Ebm', 'the row key displays as Ebm');

    // A later full backup upload must not lose any of the
    // three fields to the cleaner.
    r = await api('POST', venuePath('player-backup'), {
        body: { chunk: 0, totalChunks: 1, libraryVersion: 2, library: [bopRecord({ lyrxPitchKey: 7, keyManual: true, keyMode: 'minor' })] }
    });
    assert.equal(r.status, 200, 'second backup upload: ' + JSON.stringify(r.data));
    r = await api('GET', venuePath('player-backup'));
    const after = (r.data.library || []).find(t => t.id === 'lyrx:4242');
    assert.equal(after.lyrxPitchKey, '7', 'the key survives the full upload cleaner');
    assert.equal(after.keyManual, true, 'the manual mark survives the full upload cleaner');
    assert.equal(after.keyMode, 'minor', 'the key mode survives the full upload cleaner');
});
