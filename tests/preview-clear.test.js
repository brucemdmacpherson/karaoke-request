// Tests for the singer display going idle when a song ends
// (v3.9.39): the operator broadcasts an explicit idle state (and
// the queue message already carried idle:true), and the display
// must clear the CDG canvas back to the background graphic,
// clear the singer/song state, and stop re-asking for a song.
// A plain pause (playing:false, no idle flag) must NOT clear
// the lyrics. Since Dec 20, 2026 the display has no title card
// at all (see tests/singer-no-title-card.test.js), so the
// singerName/songTitle elements are never populated in ANY
// state; the assertions below pin that they stay empty.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function makeElement() {
    const classes = new Set();
    const el = {
        style: {},
        textContent: '',
        innerHTML: '',
        className: '',
        dataset: {},
        src: '',
        currentTime: 0,
        paused: true,
        duration: 0,
        offsetWidth: 0,
        classList: {
            toggle: (c, force) => { if (force) classes.add(c); else classes.delete(c); },
            contains: (c) => classes.has(c),
            add: (c) => classes.add(c),
            remove: (c) => classes.delete(c)
        },
        appendChild: () => {},
        removeChild: () => {},
        addEventListener: () => {},
        getAttribute: () => null,
        setAttribute: () => {},
        removeAttribute: () => {},
        getContext: () => ({}),
        play: async () => {},
        pause: () => {},
        load: () => {}
    };
    return el;
}

function loadSinger() {
    const els = {};
    const documentStub = {
        getElementById: (id) => (els[id] || (els[id] = makeElement())),
        createElement: () => makeElement(),
        addEventListener: () => {},
        fullscreenElement: null,
        documentElement: {},
        body: makeElement()
    };
    let bcInstance = null;
    const posted = [];
    class FakeBroadcastChannel {
        constructor() { bcInstance = this; this.onmessage = null; }
        postMessage(msg) { posted.push(msg); }
    }
    const sandbox = {
        console,
        document: documentStub,
        location: { search: '?venue=v1&embed=1' },
        sessionStorage: { getItem: () => null, setItem: () => {} },
        requestAnimationFrame: () => {},
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: (fn) => 1,
        clearTimeout: () => {},
        URL: URL,
        BroadcastChannel: FakeBroadcastChannel,
        CdgDecoder: {
            countGraphicsPackets: () => 1,
            createDecoder: () => ({
                reset: () => {},
                render: () => {},
                processRange: () => {},
                packetsPerSecond: 300,
                countGraphicsPackets: () => 1
            })
        },
        KaraokeDB: {
            venueSettingKey: (v, n) => v + ':' + n,
            venueMediaKey: (v, n) => v + ':' + n,
            getMedia: async () => null,
            getSetting: async () => []
        },
        KaraokeOverlays: {
            normalizeList: (l) => l || [],
            styleFor: () => ({})
        },
        Ticker: { buildText: () => '' },
        Lrc: { parseLrc: () => [], lineAt: () => ({ index: 0, line: null, next: null }) }
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    const code = fs.readFileSync(path.join(__dirname, '..', 'public', 'player', 'singer.js'), 'utf8');
    vm.runInContext(code, sandbox);
    const deliver = (msg) => { assert.ok(bcInstance, 'expected a BroadcastChannel'); bcInstance.onmessage({ data: msg }); };
    const singer = () => sandbox.__singer();
    const el = (id) => documentStub.getElementById(id);
    return { deliver, singer, el, posted };
}

const SONG = {
    type: 'song', kind: 'cdg', artist: 'Sound Choice', title: 'Test Song',
    singer: 'Bruce', trackId: 't1', cdgData: new Uint8Array(24).fill(9), cdgEmpty: false
};

test('an idle state after a song clears the CDG canvas and the singer/song', (t) => {
    const s = loadSinger();
    s.deliver(SONG);
    assert.strictEqual(s.el('cdgCanvas').style.display, 'block');
    assert.strictEqual(s.el('singerName').textContent, '', 'no title card: staging a song writes no singer name');
    assert.strictEqual(s.el('songTitle').textContent, '', 'no title card: staging a song writes no song line');
    assert.strictEqual(s.singer().idle, false);
    s.deliver({ type: 'state', playing: true, position: 1, trackId: 't1' });
    assert.strictEqual(s.el('cdgCanvas').style.display, 'block');
    // The track ends: the operator broadcasts the idle state.
    s.deliver({ type: 'state', idle: true, playing: false, position: 0, trackId: null });
    assert.strictEqual(s.singer().idle, true);
    assert.strictEqual(s.el('cdgCanvas').style.display, 'none');
    assert.strictEqual(s.el('singerName').textContent, '');
    assert.strictEqual(s.el('songTitle').textContent, '');
    assert.strictEqual(s.singer().bodyPlayingVisual, false);
});

test('a queue message with idle:true also clears the preview', (t) => {
    const s = loadSinger();
    s.deliver(SONG);
    assert.strictEqual(s.el('cdgCanvas').style.display, 'block');
    s.deliver({ type: 'queue', nextSingers: [], idle: true });
    assert.strictEqual(s.singer().idle, true);
    assert.strictEqual(s.el('cdgCanvas').style.display, 'none');
    assert.strictEqual(s.el('singerName').textContent, '');
});

test('a pause (playing:false, no idle flag) keeps the lyrics up', (t) => {
    const s = loadSinger();
    s.deliver(SONG);
    s.deliver({ type: 'state', playing: false, position: 12, trackId: 't1' });
    assert.strictEqual(s.singer().idle, false);
    assert.strictEqual(s.el('cdgCanvas').style.display, 'block');
    assert.strictEqual(s.el('singerName').textContent, '', 'no title card: a pause writes no singer name either');
});

test('after going idle, a new song paints again', (t) => {
    const s = loadSinger();
    s.deliver(SONG);
    s.deliver({ type: 'state', idle: true, playing: false, position: 0, trackId: null });
    assert.strictEqual(s.singer().idle, true);
    s.deliver(Object.assign({}, SONG, { trackId: 't2', title: 'Next Song' }));
    assert.strictEqual(s.singer().idle, false);
    assert.strictEqual(s.el('cdgCanvas').style.display, 'block');
    assert.strictEqual(s.el('songTitle').textContent, '', 'no title card: the new song writes no song line');
    assert.strictEqual(s.el('singerName').textContent, '', 'no title card: the new song writes no singer name');
});
