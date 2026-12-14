// Tests for Stop vs Pause on the singer display (v3.9.52):
// Pause keeps the lyrics up; Stop ends the song, resets it to 0,
// and clears the lyrics from the singer display (the song stays
// loaded, so Play restarts the same singer's song from the top).
//
// The singer half loads the real public/player/singer.js in a vm
// with a stub DOM and drives it with the operator's BroadcastChannel
// messages; the operator half pins the wiring in app.js that raises
// the stopped flag (stopPlayback) and carries it on the state
// broadcast, and that startAt / finishLoad clear it.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const PLAYER = path.join(ROOT, 'public', 'player');

function makeEl(id) {
    const classes = new Set();
    const el = {
        id, style: {}, textContent: '', innerHTML: '', className: '', dataset: {},
        src: '', currentTime: 0, paused: true, duration: 0, offsetWidth: 100,
        clientWidth: 800, scrollWidth: 100, value: '', disabled: false, children: [],
        classList: {
            toggle: (c, f) => { if (f) classes.add(c); else classes.delete(c); },
            contains: (c) => classes.has(c),
            add: (c) => classes.add(c),
            remove: (c) => classes.delete(c)
        },
        appendChild: (c) => { el.children.push(c); return c; },
        removeChild: () => {},
        addEventListener: () => {}, removeEventListener: () => {},
        getAttribute: () => null, setAttribute: () => {}, removeAttribute: () => {},
        getContext: () => ({
            fillRect: () => {}, clearRect: () => {}, drawImage: () => {},
            putImageData: () => {},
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
    const documentStub = {
        getElementById: (id) => (elements[id] || (elements[id] = makeEl(id))),
        createElement: () => makeEl('x'),
        body: makeEl('body'),
        addEventListener: () => {},
        documentElement: makeEl('html')
    };
    let bcInstance = null;
    class FakeBC {
        constructor() { this.onmessage = null; bcInstance = this; }
        postMessage() {}
        close() {}
    }
    const sandbox = {
        console, setTimeout, clearTimeout, setInterval, clearInterval,
        requestAnimationFrame: () => {},
        location: { search: '?venue=v1' },
        sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
        document: documentStub,
        BroadcastChannel: FakeBC,
        URLSearchParams,
        fetch: async () => { throw new Error('no fetch'); }
    };
    sandbox.window = sandbox;
    sandbox.self = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(PLAYER, 'lib', 'ticker.js'), 'utf8'), sandbox, { filename: 'ticker.js' });
    sandbox.window.CdgDecoder = {
        createDecoder: () => ({ reset: () => {}, render: () => {}, processRange: () => {}, packetsPerSecond: 300 }),
        countGraphicsPackets: () => 10
    };
    sandbox.window.Lrc = { parseLrc: () => [], lineAt: () => ({ index: -1, line: null, next: null }) };
    sandbox.window.KaraokeDB = {
        venueSettingKey: (v, n) => 'settings:' + (v ? v + ':' : '') + n,
        venueMediaKey: (v, n) => (v ? n + ':' + v : n),
        getSetting: async () => null,
        getMedia: async () => null
    };
    sandbox.window.Overlays = { render: () => {} };
    vm.runInContext(fs.readFileSync(path.join(PLAYER, 'singer.js'), 'utf8'), sandbox, { filename: 'singer.js' });
    return {
        elements,
        deliver: (msg) => { if (bcInstance && bcInstance.onmessage) bcInstance.onmessage({ data: msg }); },
        state: () => sandbox.window.__singer()
    };
}

function playSong(s) {
    s.deliver({ type: 'settings', settings: { tickerEnabled: false, tickerText: '', tickerIncludeNext: false, tickerCount: 3 } });
    s.deliver({
        type: 'song', kind: 'cdg', artist: 'Journey', title: "Don't Stop Believin'",
        singer: 'DJ Bruce', nextSinger: '', trackId: 'lyrx:1',
        cdgData: new Uint8Array(1024), cdgEmpty: false
    });
    s.deliver({ type: 'state', position: 30, duration: 265, playing: true, stopped: false, pitch: 0, singer: 'DJ Bruce', nextSinger: '', kind: 'cdg', trackId: 'lyrx:1' });
}

test('Stop clears the lyrics from the singer display; the song stays loaded', () => {
    const s = loadSinger();
    playSong(s);
    assert.strictEqual(s.elements['cdgCanvas'].style.display, 'block', 'canvas up while playing');
    s.deliver({ type: 'state', position: 0, duration: 265, playing: false, stopped: true, pitch: 0, singer: 'DJ Bruce', nextSinger: '', kind: 'cdg', trackId: 'lyrx:1' });
    assert.strictEqual(s.elements['cdgCanvas'].style.display, 'none', 'canvas cleared on Stop');
    const st = s.state();
    assert.strictEqual(st.kind, 'cdg', 'the song stays loaded after Stop (Play can restart it)');
    assert.strictEqual(st.playing, false, 'not playing after Stop');
});

test('Play after Stop repaints the stage', () => {
    const s = loadSinger();
    playSong(s);
    s.deliver({ type: 'state', position: 0, duration: 265, playing: false, stopped: true, pitch: 0, singer: 'DJ Bruce', nextSinger: '', kind: 'cdg', trackId: 'lyrx:1' });
    assert.strictEqual(s.elements['cdgCanvas'].style.display, 'none');
    s.deliver({ type: 'state', position: 0, duration: 265, playing: true, stopped: false, pitch: 0, singer: 'DJ Bruce', nextSinger: '', kind: 'cdg', trackId: 'lyrx:1' });
    assert.strictEqual(s.elements['cdgCanvas'].style.display, 'block', 'canvas back up when Play restarts the song');
});

test('Pause keeps the lyrics up', () => {
    const s = loadSinger();
    playSong(s);
    s.deliver({ type: 'state', position: 30, duration: 265, playing: false, stopped: false, pitch: 0, singer: 'DJ Bruce', nextSinger: '', kind: 'cdg', trackId: 'lyrx:1' });
    assert.strictEqual(s.elements['cdgCanvas'].style.display, 'block', 'canvas stays up on Pause');
});

test('operator wiring: stopPlayback raises the flag, the state broadcast carries it, play clears it', () => {
    const appJs = fs.readFileSync(path.join(PLAYER, 'app.js'), 'utf8');
    const stopBody = appJs.match(/function stopPlayback\(\) \{[\s\S]*?\n\}/);
    assert.ok(stopBody, 'stopPlayback exists');
    assert.ok(stopBody[0].includes('stageStopped = true;'), 'stopPlayback raises the stopped flag');
    assert.ok(stopBody[0].includes('state.position = trackStartPosition(state.current);'),
        'stopPlayback resets the position to the track start point (Dec 14, 2026: onset - 2 s, 0 when no onset was determined)');
    assert.ok(appJs.includes('stopped: stageStopped,'), 'broadcastState carries the stopped flag');
    const startBody = appJs.match(/function startAt\(offset\) \{[\s\S]*?\n\}/);
    assert.ok(startBody && startBody[0].includes('stageStopped = false;'), 'startAt clears the flag (Play restarts the song)');
    assert.ok(appJs.includes('stageStopped = false; // v3.9.52: a fresh track is cued, never stopped'), 'finishLoad clears the flag for a fresh track');
});
