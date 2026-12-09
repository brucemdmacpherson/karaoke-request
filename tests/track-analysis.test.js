// Tests for tempo + key auto-detection (lib/analysis.js and
// the player wiring in app.js).
//
// Bruce (Dec 5, 2026): "Are we able to build our own BPM
// detector and then save it to the database?" -- and key
// detection rides the same pass. The detectors run on the
// AudioBuffer the player already decoded, off the playback
// path, at most once per track per detector version, and
// only ever FILL blanks on the record: bpm (manual values
// flagged and never replaced) and lyrxPitchKey in the
// library's 1-12, A=1 representation. The host can click
// the BPM / KEY readouts and correct either by hand.
//
// Detector v2 adds the Krumhansl MINOR profile (v1 tested
// major only and left minor-centred tracks like "Bop To
// The Top" with a permanently blank key), logs a key miss
// with the best score it saw, and stamps each record with
// analysisVersion so a v1 record with a blank key earns
// exactly one re-check under v2.
//
// The lib tests use synthetic buffers with known tempos
// (click tracks) and known tonal centres (chord
// progressions). The player tests load the real player in a
// vm like tests/silence-end-window.test.js, with the fake
// decoder returning a song-shaped buffer (an A major
// progression with a 120 BPM click under it).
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
const Analysis = require(path.join(ROOT, 'public', 'player', 'lib', 'analysis.js'));
const KeyName = require(path.join(ROOT, 'public', 'player', 'lib', 'keyname.js'));

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const SR = 44100;

function fakeBuffer(channels, sampleRate) {
    return {
        numberOfChannels: channels.length,
        length: channels[0].length,
        sampleRate: sampleRate || SR,
        duration: channels[0].length / (sampleRate || SR),
        getChannelData: (ch) => channels[ch]
    };
}

function midiFreq(m) { return 440 * Math.pow(2, (m - 69) / 12); }

// A click track: a short decaying burst on every beat.
function clickTrack(bpm, seconds) {
    const data = new Float32Array(Math.floor(seconds * SR));
    const period = Math.floor(SR * 60 / bpm);
    const burst = Math.floor(SR * 0.03);
    for (let beat = 0; beat * period + burst < data.length; beat++) {
        const start = beat * period;
        for (let i = 0; i < burst; i++) {
            data[start + i] += Math.exp(-i / (burst / 4)) * Math.sin(2 * Math.PI * 1500 * i / SR);
        }
    }
    return fakeBuffer([data]);
}

// A chord progression: each chord is its triad (two octaves
// of root, plus third and fifth) held for chordSec seconds.
function chordTrack(chords, chordSec, repeats) {
    const totalSec = chords.length * chordSec * (repeats || 1);
    const data = new Float32Array(Math.floor(totalSec * SR));
    let cursor = 0;
    for (let r = 0; r < (repeats || 1); r++) {
        for (const chord of chords) {
            const len = Math.floor(chordSec * SR);
            const tones = [chord[0] - 12, chord[0], chord[1], chord[2]];
            for (let i = 0; i < len; i++) {
                let v = 0;
                for (const m of tones) v += Math.sin(2 * Math.PI * midiFreq(m) * i / SR);
                data[cursor + i] = v * 0.18;
            }
            cursor += len;
        }
    }
    return fakeBuffer([data]);
}

// --- tempo -------------------------------------------------------------------

test('tempo: click tracks are detected within tolerance', () => {
    for (const bpm of [90, 120, 140]) {
        const got = Analysis.detectTempo(clickTrack(bpm, 16));
        assert.ok(got, 'detected at ' + bpm);
        assert.ok(Math.abs(got.bpm - bpm) <= 3, bpm + ' BPM detected as ' + got.bpm);
    }
});

test('tempo: a 60 BPM click track folds up an octave into the plausible range', () => {
    // The fold is deliberate (below ~70 doubles): a genuine
    // 60 reads as 120, the double-time interpretation.
    const got = Analysis.detectTempo(clickTrack(60, 24));
    assert.ok(got, 'detected');
    assert.ok(Math.abs(got.bpm - 120) <= 3, 'folded to ~120, got ' + got.bpm);
    assert.strictEqual(Analysis.foldBpm(60), 120);
    assert.strictEqual(Analysis.foldBpm(200), 100);
    assert.strictEqual(Analysis.foldBpm(120), 120);
    assert.strictEqual(Analysis.foldBpm(0), null);
});

test('tempo: a steady tone and silence produce no confident save', () => {
    const steady = new Float32Array(8 * SR);
    for (let i = 0; i < steady.length; i++) steady[i] = 0.5 * Math.sin(2 * Math.PI * 440 * i / SR);
    assert.strictEqual(Analysis.detectTempo(fakeBuffer([steady])), null,
        'a constant tone has no beat: unknown, not a guess');
    assert.strictEqual(Analysis.detectTempo(fakeBuffer([new Float32Array(8 * SR)])), null,
        'silence has no beat');
    assert.strictEqual(Analysis.detectTempo({ duration: 10, sampleRate: SR, numberOfChannels: 2 }), null,
        'an unreadable buffer is unknown');
    assert.strictEqual(Analysis.detectTempo(null), null);
});

// --- key ---------------------------------------------------------------------

test('key: chord progressions are detected as the right pitch class', () => {
    // A major: A D E A -> library value 1 (A)
    const a = Analysis.detectKey(chordTrack([[57, 61, 64], [62, 66, 69], [64, 68, 71], [57, 61, 64]], 2, 2));
    assert.ok(a, 'A major detected');
    assert.strictEqual(a.key, 1, 'A major reads as A (1), got ' + a.key + ' (' + KeyName.keyName(a.key) + ')');
    // C major: C F G C -> 4 (C)
    const c = Analysis.detectKey(chordTrack([[60, 64, 67], [65, 69, 72], [67, 71, 74], [60, 64, 67]], 2, 2));
    assert.ok(c, 'C major detected');
    assert.strictEqual(c.key, 4, 'C major reads as C (4), got ' + c.key);
    // G major: G C D G -> 11 (G)
    const g = Analysis.detectKey(chordTrack([[67, 71, 74], [60, 64, 67], [62, 66, 69], [67, 71, 74]], 2, 2));
    assert.ok(g, 'G major detected');
    assert.strictEqual(g.key, 11, 'G major reads as G (11), got ' + g.key);
});

test('key: the pitch-class conversion matches the settled A=1 mapping', () => {
    assert.strictEqual(Analysis.keyValueForPitchClass(9), 1, 'A');
    assert.strictEqual(Analysis.keyValueForPitchClass(10), 2, 'Bb');
    assert.strictEqual(Analysis.keyValueForPitchClass(11), 3, 'B');
    assert.strictEqual(Analysis.keyValueForPitchClass(0), 4, 'C');
    assert.strictEqual(Analysis.keyValueForPitchClass(2), 6, 'D');
    assert.strictEqual(Analysis.keyValueForPitchClass(4), 8, 'E');
    assert.strictEqual(Analysis.keyValueForPitchClass(8), 12, 'Ab');
    assert.strictEqual(Analysis.detectKey(fakeBuffer([new Float32Array(8 * SR)])), null,
        'silence has no key');
});

// A tone profile shaped like an A-minor tonal centre the
// major profile fits poorly: strong tonic and minor third,
// a weak fifth. Detector v1 (major profile only) returned
// null for this shape: the "Bop To The Top" failure, a real
// track that got its BPM and a permanently blank key.
function minorProfileTrack() {
    const weights = [6.59, 2.60, 4.95, 6.29, 3.19, 4.09, 2.47, 2.69, 1.81, 1.75, 2.39, 4.74];
    const data = new Float32Array(8 * SR);
    for (let i = 0; i < data.length; i++) {
        let v = 0;
        for (let k = 0; k < 12; k++) v += weights[k] * 0.05 * Math.sin(2 * Math.PI * midiFreq(57 + k) * i / SR);
        data[i] = v;
    }
    return fakeBuffer([data]);
}

test('key: a minor tonal centre the major profile missed is now detected', () => {
    const got = Analysis.detectKey(minorProfileTrack());
    assert.ok(got, 'the minor-shaped profile is detected under v2');
    assert.strictEqual(got.pitchClass, 9, 'the tonic is A, got pitch class ' + got.pitchClass);
    assert.strictEqual(got.key, 1, 'A maps to library value 1, got ' + got.key);
    assert.strictEqual(got.mode, 'minor', 'the win came from the minor profile, got ' + got.mode);
    // A natural-minor progression: Am Dm E Am.
    const prog = Analysis.detectKey(chordTrack([[57, 60, 64], [62, 65, 69], [64, 68, 71], [57, 60, 64]], 2, 2));
    assert.ok(prog, 'A minor progression detected');
    assert.strictEqual(prog.pitchClass, 9, 'A minor reads as pitch class A, got ' + prog.pitchClass);
    assert.strictEqual(prog.mode, 'minor', 'the minor progression wins via the minor profile, got ' + prog.mode);
});

test('key: major detection is unchanged by the minor candidates', () => {
    const a = Analysis.detectKey(chordTrack([[57, 61, 64], [62, 66, 69], [64, 68, 71], [57, 61, 64]], 2, 2));
    assert.ok(a, 'A major still detected');
    assert.strictEqual(a.key, 1, 'A major still reads as A (1)');
    assert.strictEqual(a.mode, 'major', 'the A major win still comes from the major profile, got ' + a.mode);
});

test('key: a below-floor miss reports the best score it saw', () => {
    // All twelve pitch classes at equal strength: a flat
    // chroma fits no key, major or minor.
    const data = new Float32Array(8 * SR);
    for (let i = 0; i < data.length; i++) {
        let v = 0;
        for (let k = 0; k < 12; k++) v += 0.05 * Math.sin(2 * Math.PI * midiFreq(57 + k) * i / SR);
        data[i] = v;
    }
    const buf = fakeBuffer([data]);
    assert.strictEqual(Analysis.detectKey(buf), null, 'a flat chroma is still unknown, not a guess');
    const detailed = Analysis.detectKeyDetailed(buf);
    assert.strictEqual(detailed.key, null, 'the detailed result agrees: no key');
    assert.ok(typeof detailed.best === 'number' && detailed.best > 0 && detailed.best < Analysis.KEY_MIN_CONFIDENCE,
        'the miss exposes its best score (got ' + detailed.best + '), so the log can say how close it came');
    const whole = Analysis.analyse(buf);
    assert.strictEqual(whole.key, null, 'analyse agrees: no key');
    assert.strictEqual(whole.keyBest, detailed.best, 'analyse carries the same best score for the log line');
    // Silence has no chroma at all: no score to report.
    assert.deepStrictEqual(Analysis.detectKeyDetailed(fakeBuffer([new Float32Array(8 * SR)])),
        { key: null, best: null }, 'silence reports no best score');
});

test('key input parsing: names, sharps, and numbers; junk rejected', () => {
    assert.strictEqual(KeyName.parseKeyInput('Bb'), 2);
    assert.strictEqual(KeyName.parseKeyInput('f#'), 10);
    assert.strictEqual(KeyName.parseKeyInput('G'), 11);
    assert.strictEqual(KeyName.parseKeyInput(' a '), 1);
    assert.strictEqual(KeyName.parseKeyInput('4'), 4);
    assert.strictEqual(KeyName.parseKeyInput('12'), 12);
    assert.strictEqual(KeyName.parseKeyInput('13'), null);
    assert.strictEqual(KeyName.parseKeyInput('0'), null);
    assert.strictEqual(KeyName.parseKeyInput('H'), null);
    assert.strictEqual(KeyName.parseKeyInput(''), null);
    assert.strictEqual(KeyName.parseKeyInput(null), null);
});

test('player wiring: the analysis lib is loaded and the row values are editable', () => {
    const app = fs.readFileSync(path.join(ROOT, 'public', 'player', 'app.js'), 'utf8');
    const html = fs.readFileSync(path.join(ROOT, 'public', 'player', 'index.html'), 'utf8');
    assert.ok(html.includes('lib/analysis.js'), 'the lib is loaded by the player page');
    assert.ok(html.includes('id="bpmEdit"') && html.includes('id="keyEdit"'), 'edit inputs exist for both values');
    assert.ok(app.includes('maybeAnalyseTrack'), 'the deferred analysis pass exists');
    assert.ok(app.includes('setManualBpm') && app.includes('setManualKey'), 'manual setters exist');
});

// --- full-player tests ---------------------------------------------------------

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
        clearFillerHandle: async () => {},
        __tracks: tracks
    };
}

// The song the fake decoder hands back: an A major
// progression (2 s chords) with a 120 BPM click under it.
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
    return {
        numberOfChannels: 1,
        length: data.length,
        sampleRate: SR,
        duration: 8,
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
    createBufferSource() {
        // Buffered playback (Dec 9, 2026): the karaoke path
        // plays through a plain buffer source.
        return { buffer: null, onended: null, connect: () => {}, disconnect: () => {}, start: () => {}, stop: () => {} };
    }
    async decodeAudioData() { return songBuffer(); }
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
    const db = makeDb();
    let putCount = 0;
    const origPut = db.putTrack;
    db.putTrack = async (t) => { putCount++; return origPut(t); };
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
        Lrc: require(path.join(ROOT, 'public', 'player', 'lib', 'lrc.js')),
        KaraokeWaveform: require(path.join(ROOT, 'public', 'player', 'lib', 'waveform.js')),
        KaraokeKeyName: KeyName,
        KaraokeSync: require(path.join(ROOT, 'public', 'player', 'lib', 'sync.js')),
        KaraokeAnalysis: Analysis
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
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
    engine.__dbTracks = () => db.__tracks;
    engine.__putCount = () => putCount;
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

async function seedTrack(engine, trackFields) {
    const zipBuf = await makeZip();
    const zipFile = { kind: 'file', name: 'Artist - Title.zip', getFile: async () => zipBuf };
    const folder = { kind: 'directory', name: 'Karaoke', values: async function* () { yield zipFile; } };
    engine.setRootHandleForTest(folder, 'Karaoke');
    const track = Object.assign({
        id: 't1', kind: 'cdg', source: 'zip',
        _rel: ['Artist - Title.zip'],
        artist: 'Test Artist', title: 'Test Title',
        audioEntry: 'Artist - Title.mp3', graphicsEntry: 'Artist - Title.cdg'
    }, trackFields || {});
    engine.state.libraryById.set('t1', track);
    engine.state.library = [track];
    const item = { queueId: 'q1', trackId: 't1', singer: 'Bruce', artist: 'Test Artist', title: 'Test Title', kind: 'cdg', rotation: 1, paused: false };
    engine.state.queue.state.queue.push(item);
    engine.state.queue.state.nowPlaying = 'q1';
    return track;
}

async function waitAnalysed(engine, track, ms) {
    const t0 = Date.now();
    while (Date.now() - t0 < (ms || 8000)) {
        if (track.autoAnalysed) return true;
        await sleep(50);
    }
    return false;
}

async function waitAnalysisVersion(track, version, ms) {
    const t0 = Date.now();
    while (Date.now() - t0 < (ms || 8000)) {
        if (Number(track.analysisVersion) === version) return true;
        await sleep(50);
    }
    return false;
}

function stopLink(engine) {
    try { if (engine.state.link) engine.state.link.stop(); } catch (e) {}
}

test('player: a track missing both values is analysed once and the results persist', async () => {
    const engine = await loadEngine();
    try {
        const track = await seedTrack(engine, {});
        await engine.loadTrack(engine.state.queue.state.queue[0], true);
        // Playback deferral (Dec 6, 2026): the pass now holds
        // while the loaded song plays (pinned in
        // tests/playback-deferral.test.js), so stop the song
        // to let it run; the detection assertions below are
        // unchanged.
        engine.stopPlayback();
        assert.ok(await waitAnalysed(engine, track), 'the deferred pass ran');
        assert.ok(Math.abs(track.bpm - 120) <= 3, 'detected bpm ~120 saved, got ' + track.bpm);
        assert.strictEqual(track.bpmManual, false, 'a detected bpm is not flagged manual');
        assert.strictEqual(Number(track.lyrxPitchKey), 1, 'detected key A saved into lyrxPitchKey, got ' + track.lyrxPitchKey);
        assert.strictEqual(track.keyMode, 'major', 'the detected mode is saved with the tonic (v3), got ' + track.keyMode);
        const stored = engine.__dbTracks().find(t => t.id === 't1');
        assert.ok(stored, 'the record reached the library DB');
        assert.ok(Math.abs(stored.bpm - 120) <= 3, 'the stored record carries the bpm');
        assert.strictEqual(Number(stored.lyrxPitchKey), 1, 'the stored record carries the key');
        assert.strictEqual(stored.keyMode, 'major', 'the stored record carries the key mode');
        assert.strictEqual(stored.autoAnalysed, true, 'the stored record carries the analysed flag');
        assert.strictEqual(stored.analysisVersion, Analysis.ANALYSIS_VERSION,
            'the stored record carries the detector version stamp');
        // Serialize round trip (the IndexedDB / backup shape):
        const out = engine.sync.sanitiseTrack(track);
        assert.ok(Math.abs(out.bpm - 120) <= 3 && out.autoAnalysed === true && Number(out.lyrxPitchKey) === 1 &&
            out.analysisVersion === Analysis.ANALYSIS_VERSION && out.keyMode === 'major',
            'bpm, key, key mode, the flag and the version stamp survive sanitiseTrack');
    } finally {
        stopLink(engine);
    }
});

test('player: an imported pitch_key is never re-analyzed or overwritten', async () => {
    const engine = await loadEngine();
    try {
        // The audio is in A; the import says C (4). The import wins.
        const track = await seedTrack(engine, { lyrxPitchKey: '4' });
        await engine.loadTrack(engine.state.queue.state.queue[0], true);
        // Playback deferral (Dec 6, 2026): stop the song so
        // the held pass can run, as in the test above.
        engine.stopPlayback();
        assert.ok(await waitAnalysed(engine, track), 'the pass ran (for the missing bpm)');
        assert.strictEqual(String(track.lyrxPitchKey), '4', 'the imported key is untouched');
        assert.ok(Math.abs(track.bpm - 120) <= 3, 'the missing bpm was still filled, got ' + track.bpm);
    } finally {
        stopLink(engine);
    }
});

test('player: a manual BPM wins over detection, and a manual key edit saves', async () => {
    const engine = await loadEngine();
    try {
        const track = await seedTrack(engine, {});
        assert.strictEqual(await engine.analysis.setManualBpm('t1', 95), true, 'manual bpm accepted');
        await engine.loadTrack(engine.state.queue.state.queue[0], true);
        // Playback deferral (Dec 6, 2026): stop the song so
        // the held pass can run, as in the tests above.
        engine.stopPlayback();
        assert.ok(await waitAnalysed(engine, track), 'the pass ran (for the missing key)');
        assert.strictEqual(track.bpm, 95, 'the manual bpm was not replaced by the detected ~120');
        assert.strictEqual(track.bpmManual, true, 'still flagged manual');
        assert.strictEqual(Number(track.lyrxPitchKey), 1, 'the blank key was filled by detection');

        assert.strictEqual(await engine.analysis.setManualKey('t1', 'Bb'), true, 'manual key by name accepted');
        assert.strictEqual(Number(track.lyrxPitchKey), 2, 'the manual key replaced the detected one');
        assert.strictEqual(await engine.analysis.setManualKey('t1', 'H'), false, 'junk key input rejected');
        assert.strictEqual(Number(track.lyrxPitchKey), 2, 'the key is unchanged after junk input');
        assert.strictEqual(await engine.analysis.setManualBpm('t1', 'fast'), false, 'junk bpm rejected');
        const stored = engine.__dbTracks().find(t => t.id === 't1');
        assert.strictEqual(Number(stored.lyrxPitchKey), 2, 'the manual key persisted');
        assert.strictEqual(stored.bpm, 95, 'the manual bpm persisted');
    } finally {
        stopLink(engine);
    }
});

test('player: a track that already has both values is not analysed again', async () => {
    const engine = await loadEngine();
    try {
        const track = await seedTrack(engine, { bpm: 88, lyrxPitchKey: 6, autoAnalysed: true });
        const before = engine.__putCount();
        engine.analysis.maybeAnalyseTrack(track, songBuffer());
        await sleep(400);
        assert.strictEqual(engine.__putCount(), before, 'no library write: the pass did not run');
        assert.strictEqual(track.bpm, 88, 'bpm untouched');
        assert.strictEqual(Number(track.lyrxPitchKey), 6, 'key untouched');
    } finally {
        stopLink(engine);
    }
});

// The Bop To The Top shape, as v1 left it in the library:
// BPM saved, key blank, autoAnalysed set, and NO version
// stamp (v1 shipped before the stamp existed). The v2
// detector earns that record exactly one re-check.
test('player: a v1-stamped blank-key track gets exactly one re-check under v2', async () => {
    const engine = await loadEngine();
    try {
        const track = await seedTrack(engine, { bpm: 115, autoAnalysed: true });
        engine.analysis.maybeAnalyseTrack(track, songBuffer());
        assert.ok(await waitAnalysisVersion(track, Analysis.ANALYSIS_VERSION),
            'the re-check ran and stamped the current detector version');
        assert.strictEqual(track.bpm, 115, 'the saved bpm was not re-analyzed or replaced');
        assert.strictEqual(Number(track.lyrxPitchKey), 1, 'the blank key was filled by the re-check');
        const stored = engine.__dbTracks().find(t => t.id === 't1');
        assert.strictEqual(stored.analysisVersion, Analysis.ANALYSIS_VERSION,
            'the version stamp persisted, so the re-check cannot repeat');
        // Even if the key were STILL blank after the re-check,
        // the current detector does not get a second pass.
        delete track.lyrxPitchKey;
        const before = engine.__putCount();
        engine.analysis.maybeAnalyseTrack(track, songBuffer());
        await sleep(400);
        assert.strictEqual(engine.__putCount(), before, 'no second pass at the current version');
        assert.ok(!track.lyrxPitchKey, 'the key stays blank: the lock held');
    } finally {
        stopLink(engine);
    }
});

// The Hotel California shape, as detector v2 left it in the
// library: the tonic was detected and saved, the winning
// mode was computed and discarded, so the record carries a
// key with no mode and a v2 stamp. Detector v3 earns that
// record exactly one re-check whose only key job is the
// mode capture.
test('player: a v2-stamped keyed track gets one mode-capture re-check under v3', async () => {
    const engine = await loadEngine();
    try {
        const track = await seedTrack(engine, {
            bpm: 115, lyrxPitchKey: 1, autoAnalysed: true, analysisVersion: 2
        });
        // The A-minor progression the lib tests pin as key 1,
        // mode minor: the fresh pass hears the stored tonic
        // with the mode v2 threw away.
        const minorBuf = chordTrack([[57, 60, 64], [62, 65, 69], [64, 68, 71], [57, 60, 64]], 2, 2);
        engine.analysis.maybeAnalyseTrack(track, minorBuf);
        assert.ok(await waitAnalysisVersion(track, Analysis.ANALYSIS_VERSION),
            'the mode-capture re-check ran and stamped v3');
        assert.strictEqual(Number(track.lyrxPitchKey), 1, 'the stored tonic was not re-analyzed or replaced');
        assert.strictEqual(track.keyMode, 'minor', 'the discarded mode was captured, got ' + track.keyMode);
        const stored = engine.__dbTracks().find(t => t.id === 't1');
        assert.strictEqual(stored.keyMode, 'minor', 'the captured mode persisted');
        assert.strictEqual(engine.sync.sanitiseTrack(track).keyMode, 'minor',
            'the captured mode survives sanitiseTrack');
        // And it cannot repeat: at the current stamp the
        // track is done, mode and all.
        const before = engine.__putCount();
        engine.analysis.maybeAnalyseTrack(track, minorBuf);
        await sleep(400);
        assert.strictEqual(engine.__putCount(), before, 'no second pass after the capture');
    } finally {
        stopLink(engine);
    }
});

test('player: a mode capture that hears a different tonic adopts nothing', async () => {
    const engine = await loadEngine();
    try {
        // Stored key D (6) at v2; the buffer is in A. The
        // pass still runs (and stamps v3, ending the
        // re-check), but a mode that belongs to another tonic
        // is never borrowed for the stored key.
        const track = await seedTrack(engine, {
            bpm: 115, lyrxPitchKey: 6, autoAnalysed: true, analysisVersion: 2
        });
        engine.analysis.maybeAnalyseTrack(track, songBuffer());
        assert.ok(await waitAnalysisVersion(track, Analysis.ANALYSIS_VERSION),
            'the re-check ran and stamped v3');
        assert.strictEqual(Number(track.lyrxPitchKey), 6, 'the stored key is untouched');
        assert.ok(!track.keyMode, 'no mode was adopted from a different tonic');
    } finally {
        stopLink(engine);
    }
});

test('player: a current-version blank-key track is not re-analysed', async () => {
    const engine = await loadEngine();
    try {
        const track = await seedTrack(engine, {
            bpm: 115, autoAnalysed: true, analysisVersion: Analysis.ANALYSIS_VERSION
        });
        const before = engine.__putCount();
        engine.analysis.maybeAnalyseTrack(track, songBuffer());
        await sleep(400);
        assert.strictEqual(engine.__putCount(), before, 'no library write: the pass did not run');
        assert.ok(!track.lyrxPitchKey, 'key still blank and untouched');
    } finally {
        stopLink(engine);
    }
});

test('player: a track with a key never re-runs, whatever its stamp', async () => {
    const engine = await loadEngine();
    try {
        // No version stamp (a v1 record) but the key is
        // already there: there is nothing for v2 to fill.
        const track = await seedTrack(engine, { bpm: 115, lyrxPitchKey: 6, autoAnalysed: true });
        const before = engine.__putCount();
        engine.analysis.maybeAnalyseTrack(track, songBuffer());
        await sleep(400);
        assert.strictEqual(engine.__putCount(), before, 'no library write: the pass did not run');
        assert.strictEqual(Number(track.lyrxPitchKey), 6, 'key untouched');
    } finally {
        stopLink(engine);
    }
});
