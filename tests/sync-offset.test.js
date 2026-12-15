// Tests for audio/lyrics sync controls: per-track "Track sync"
// and player-level "System sync" sliders (-3000..+3000 ms) that
// shift the LYRICS/CDG graphics clock, never the audio.
// Effective offset = track + system. Positive = graphics
// rendered later, so the graphics position is the audio
// position minus the effective offset (lib/sync.js).
//
// Coverage: the pure sync logic (require), per-track persistence
// through the player's serialize path (sanitiseTrack, extracted
// from app.js and evaluated, plus a JSON serialize/reload round
// trip), the slider-shows-loaded-track wiring (source pins on
// app.js, matching the style of stop-clears-lyrics.test.js),
// and the singer display's graphics rendering at the offset
// position (the real singer.js in a vm, driven by the operator's
// BroadcastChannel messages).
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const PLAYER = path.join(ROOT, 'public', 'player');
const Sync = require(path.join(PLAYER, 'lib', 'sync.js'));
const appJs = fs.readFileSync(path.join(PLAYER, 'app.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(PLAYER, 'index.html'), 'utf8');

// --- pure logic -------------------------------------------------------------

test('clampOffsetMs clamps to -3000..+3000 and defaults junk to 0', () => {
    assert.equal(Sync.clampOffsetMs(0), 0);
    assert.equal(Sync.clampOffsetMs(120), 120);
    // Inside the widened range (beyond the old +-300), unchanged.
    assert.equal(Sync.clampOffsetMs(999), 999);
    assert.equal(Sync.clampOffsetMs(-2500), -2500);
    assert.equal(Sync.clampOffsetMs(9999), 3000);
    assert.equal(Sync.clampOffsetMs(-9999), -3000);
    assert.equal(Sync.clampOffsetMs('abc'), 0);
    assert.equal(Sync.clampOffsetMs(undefined), 0);
    assert.equal(Sync.clampOffsetMs(105.6), 106);
});

test('effective offset is the sum of track and system offsets', () => {
    assert.equal(Sync.effectiveOffsetMs(100, 50), 150);
    assert.equal(Sync.effectiveOffsetMs(-200, 75), -125);
    assert.equal(Sync.effectiveOffsetMs(0, 0), 0);
    // Each side clamps to the slider range; the sum does not.
    assert.equal(Sync.effectiveOffsetMs(300, 300), 600);
    assert.equal(Sync.effectiveOffsetMs(999, 0), 999);
    assert.equal(Sync.effectiveOffsetMs(3000, 3000), 6000);
    assert.equal(Sync.effectiveOffsetMs(9999, 0), 3000);
});

test('graphics render position uses the offset (positive = graphics later)', () => {
    assert.equal(Sync.graphicsPositionSeconds(10, 0), 10);
    assert.equal(Sync.graphicsPositionSeconds(10, 100), 9.9);
    assert.equal(Sync.graphicsPositionSeconds(10, -250), 10.25);
    // Second-scale offsets (the reason for the widened range).
    assert.equal(Sync.graphicsPositionSeconds(10, 2000), 8);
    assert.equal(Sync.graphicsPositionSeconds(10, -2000), 12);
    // Never before the start of the file.
    assert.equal(Sync.graphicsPositionSeconds(0.05, 300), 0);
    assert.equal(Sync.graphicsPositionSeconds(10, NaN), 10);
});

// --- per-track persistence through serialize/reload -------------------------

// Extract the real sanitiseTrack from app.js (the function every
// IndexedDB write and the server backup go through) and run it
// with the real clamp from lib/sync.js.
function loadSanitiseTrack() {
    const m = appJs.match(/function sanitiseTrack\(rec\) \{[\s\S]*?\n\}/);
    assert.ok(m, 'sanitiseTrack exists in app.js');
    const sandbox = { clampSyncMs: (v) => Sync.clampOffsetMs(v) };
    vm.createContext(sandbox);
    vm.runInContext(m[0] + '\nthis.__sanitiseTrack = sanitiseTrack;', sandbox);
    return sandbox.__sanitiseTrack;
}

test('offset persists per track through serialize/reload', () => {
    const sanitiseTrack = loadSanitiseTrack();
    const trackA = { id: 'lyrx:1', artist: 'A', title: 'One', syncOffsetMs: 140, _hay: 'x' };
    const trackB = { id: 'lyrx:2', artist: 'B', title: 'Two', syncOffsetMs: -80, _hay: 'y' };
    const trackC = { id: 'lyrx:3', artist: 'C', title: 'Three', _hay: 'z' };
    // Serialize the way IndexedDB / the server backup store them.
    const stored = JSON.parse(JSON.stringify([trackA, trackB, trackC].map(sanitiseTrack)));
    assert.equal(stored[0].syncOffsetMs, 140, 'track A keeps its offset');
    assert.equal(stored[1].syncOffsetMs, -80, 'track B keeps its own (different) offset');
    // Phase 3 (Decision 3): 0 is the default and is omitted on
    // write; every reader (sliderValueForTrack below) treats
    // the absent field as 0, so the reload value is unchanged.
    assert.equal(stored[2].syncOffsetMs, undefined, 'a track with no offset stores no field (Phase 3 omit-when-default)');
    assert.equal(stored[0]._hay, undefined, 'in-memory-only fields still stripped');
    // Reload: the slider value for each reloaded record.
    assert.equal(Sync.sliderValueForTrack(stored[0]), 140);
    assert.equal(Sync.sliderValueForTrack(stored[1]), -80);
    assert.equal(Sync.sliderValueForTrack(stored[2]), 0);
    // Out-of-range stored values are normalised on serialize.
    // A >300 ms offset (inside the widened range) persists
    // unchanged, including a value saved under the old range;
    // only beyond +-3000 is it normalised on serialize.
    assert.equal(sanitiseTrack({ id: 'x', syncOffsetMs: 250 }).syncOffsetMs, 250);
    assert.equal(sanitiseTrack({ id: 'x', syncOffsetMs: 2000 }).syncOffsetMs, 2000);
    assert.equal(sanitiseTrack({ id: 'x', syncOffsetMs: 5000 }).syncOffsetMs, 3000);
});

test('backup path serializes through sanitiseTrack too', () => {
    assert.ok(appJs.includes('backupCache = state.library.map(t => sanitiseTrack(t));'),
        'backupForPush maps the library through sanitiseTrack, so the offset reaches the server backup');
    assert.ok(appJs.includes('await DB.putTrack(sanitiseTrack(track))'),
        'track writes go through sanitiseTrack into IndexedDB');
});

// --- slider wiring ------------------------------------------------------------

test('sliders exist with the brief range, step, labels and readouts', () => {
    assert.ok(indexHtml.includes('id="trackSyncSlider" min="-3000" max="3000" step="10"'), 'Track sync slider range/step');
    assert.ok(indexHtml.includes('id="systemSyncSlider" min="-3000" max="3000" step="10"'), 'System sync slider range/step');
    assert.ok(indexHtml.includes('Track sync'), 'Track sync label');
    assert.ok(indexHtml.includes('System sync'), 'System sync label');
    assert.ok(indexHtml.includes('id="trackSyncValue"'), 'track ms readout');
    assert.ok(indexHtml.includes('id="systemSyncValue"'), 'system ms readout');
    assert.ok(indexHtml.includes('id="trackSyncResetBtn"'), 'track reset button');
    assert.ok(indexHtml.includes('id="systemSyncResetBtn"'), 'system reset button');
    // System sync sits directly under the preview (stage section).
    const stage = indexHtml.indexOf('id="singerMirror"');
    const sys = indexHtml.indexOf('id="systemSyncSlider"');
    const lib = indexHtml.indexOf('<h2>Library</h2>');
    assert.ok(stage >= 0 && sys > stage && sys < lib, 'System sync slider is under the preview window');
});

test('slider shows the newly loaded track saved value', () => {
    // loadTrack copies the library record's saved offset onto
    // the loaded track; finishLoad refreshes the sync UI; the
    // UI reads the loaded track's offset.
    assert.ok(appJs.includes('syncOffsetMs: clampSyncMs(track.syncOffsetMs)'),
        'loadTrack carries the track record offset onto state.current');
    const finish = appJs.match(/function finishLoad\(current, autoplay\) \{[\s\S]*?\n\}/);
    assert.ok(finish && finish[0].includes('updateSyncUI();'), 'finishLoad refreshes the sync sliders');
    const upd = appJs.match(/function updateSyncUI\(\) \{[\s\S]*?\n\}/);
    assert.ok(upd && upd[0].includes('trackSyncOffsetMs()') && upd[0].includes("$('trackSyncSlider')"),
        'updateSyncUI writes the loaded track offset into the Track sync slider');
    assert.equal(Sync.sliderValueForTrack({ syncOffsetMs: 230 }), 230);
    assert.equal(Sync.sliderValueForTrack({ syncOffsetMs: -40 }), -40);
    assert.equal(Sync.sliderValueForTrack(null), 0);
});

test('player wiring: settings persistence, graphics clocks, video path', () => {
    assert.ok(appJs.includes('systemSyncOffsetMs: 0'), 'system offset is a player setting with default 0');
    assert.ok(appJs.includes('systemSyncOffsetMs: true'), 'system offset persists as a global player setting');
    assert.ok(appJs.includes('function effectiveSyncOffsetMs()'), 'effective offset helper exists');
    assert.ok(appJs.includes('graphicsPositionSeconds(pos)'), 'CDG tick renders at the graphics position');
    assert.ok(appJs.includes('graphicsPositionSeconds(t)'), 'seek renders CDG at the graphics position');
    assert.ok(appJs.includes('window.Lrc.lineAt(c.lyrics, graphicsPositionSeconds(currentPosition()))'),
        'LRC lyrics use the graphics position');
    assert.ok(appJs.includes('const gPos = graphicsPositionSeconds(pos);'),
        'video-with-decoded-audio element clock uses the graphics position');
    assert.ok(appJs.includes("saveSetting('systemSyncOffsetMs'"), 'system slider saves through saveSetting');
    assert.ok(appJs.includes('syncOffsetMs: effectiveSyncOffsetMs()'),
        'the effective offset is broadcast to the singer display');
});

// --- singer display renders graphics at the offset position -------------------

function makeEl(id) {
    const classes = new Set();
    const el = {
        id, style: {}, textContent: '', innerHTML: '', className: '', dataset: {},
        src: '', currentTime: 0, paused: true, duration: 0, offsetWidth: 100,
        clientWidth: 800, scrollWidth: 100, value: '', disabled: false, children: [],
        classList: {
            toggle: (c, f) => { if (f) classes.add(c); else classes.delete(c); },
            contains: (c) => classes.has(c), add: (c) => classes.add(c), remove: (c) => classes.delete(c)
        },
        appendChild: (c) => { el.children.push(c); return c; }, removeChild: () => {},
        addEventListener: () => {}, removeEventListener: () => {},
        getAttribute: () => null, setAttribute: () => {}, removeAttribute: () => {},
        getContext: () => ({
            fillRect: () => {}, clearRect: () => {}, drawImage: () => {}, putImageData: () => {},
            createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) })
        }),
        querySelector: () => null, querySelectorAll: () => [],
        play: async () => {}, pause: () => { el.paused = true; }, load: () => {},
        focus: () => {}, blur: () => {}, click: () => {}
    };
    return el;
}

function loadSinger() {
    const elements = {};
    const ranges = [];
    const documentStub = {
        getElementById: (id) => (elements[id] || (elements[id] = makeEl(id))),
        createElement: () => makeEl('x'),
        body: makeEl('body'), addEventListener: () => {}, documentElement: makeEl('html')
    };
    let bcInstance = null;
    class FakeBC { constructor() { this.onmessage = null; bcInstance = this; } postMessage() {} close() {} }
    const sandbox = {
        console, setTimeout, clearTimeout, setInterval, clearInterval,
        requestAnimationFrame: () => {}, location: { search: '?venue=v1' },
        sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
        document: documentStub, BroadcastChannel: FakeBC, URLSearchParams,
        fetch: async () => { throw new Error('no fetch'); }
    };
    sandbox.window = sandbox; sandbox.self = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(PLAYER, 'lib', 'ticker.js'), 'utf8'), sandbox, { filename: 'ticker.js' });
    vm.runInContext(fs.readFileSync(path.join(PLAYER, 'lib', 'sync.js'), 'utf8'), sandbox, { filename: 'sync.js' });
    sandbox.window.CdgDecoder = {
        createDecoder: () => ({
            reset: () => { ranges.length = 0; }, render: () => {},
            processRange: (data, from, to) => { ranges.push([from, to]); },
            packetsPerSecond: 300
        }),
        countGraphicsPackets: () => 10
    };
    sandbox.window.Lrc = { parseLrc: () => [], lineAt: () => ({ index: -1, line: null, next: null }) };
    sandbox.window.KaraokeDB = {
        venueSettingKey: (v, n) => 'settings:' + (v ? v + ':' : '') + n,
        venueMediaKey: (v, n) => (v ? n + ':' + v : n),
        getSetting: async () => null, getMedia: async () => null
    };
    sandbox.window.KaraokeOverlays = { normalizeList: (l) => l || [], styleFor: () => ({}) };
    vm.runInContext(fs.readFileSync(path.join(PLAYER, 'singer.js'), 'utf8'), sandbox, { filename: 'singer.js' });
    return {
        ranges,
        deliver: (msg) => { if (bcInstance && bcInstance.onmessage) bcInstance.onmessage({ data: msg }); },
        state: () => sandbox.window.__singer()
    };
}

test('singer display renders CDG packets at the offset graphics position', () => {
    const s = loadSinger();
    s.deliver({ type: 'settings', settings: { tickerEnabled: false } });
    s.deliver({
        type: 'song', kind: 'cdg', artist: 'A', title: 'T', singer: 'S', trackId: 'lyrx:1',
        cdgData: new Uint8Array(24 * 4000), cdgEmpty: false, syncOffsetMs: 200
    });
    s.deliver({
        type: 'state', position: 10, duration: 100, playing: true, stopped: false,
        kind: 'cdg', trackId: 'lyrx:1', syncOffsetMs: 200
    });
    const st = s.state();
    assert.equal(st.syncOffsetMs, 200);
    // Audio at 10 s, graphics 200 ms later => graphics at 9.8 s
    // => packet target floor(9.8 * 300) = 2940, not 3000.
    assert.equal(st.lastPacket, 2940);
    assert.deepEqual(s.ranges[s.ranges.length - 1], [0, 2940]);
});
