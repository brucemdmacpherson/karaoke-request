// No title card on the singer display (Dec 20, 2026): Bruce's
// rule is that the singer name / song title card NEVER shows on
// the singer display, in any state. The card used to be the
// #singerName + #songTitle elements at the top of singer.html,
// populated by showSong and by applyState's singer branch,
// cleared on idle, deliberately restored by the v3.9.52 stop
// branch ("back to the background and the song title"), and
// kept up for a CDG with no graphics. His Dec 20, 2026
// screenshot caught it showing after he stopped a track
// halfway. The elements, their styles, the writes, and the fit
// machinery (fitTitleCard in singer.js + lib/titlecard.js) are
// all removed; the singer name and the song appear on this
// screen only in the ticker. These tests pin the removal in
// the sources and drive the real singer.js through the states
// that used to show the card: staged, playing, singer-change
// state, stopped, no-graphics CDG, and idle. The per-track
// titleCard DATA (library record field and its app.js
// plumbing) and the Creator's baked-in CDG cards are untouched
// and out of scope here.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PLAYER = path.join(__dirname, '..', 'public', 'player');
const singerHtml = fs.readFileSync(path.join(PLAYER, 'singer.html'), 'utf8');
const singerJs = fs.readFileSync(path.join(PLAYER, 'singer.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(PLAYER, 'index.html'), 'utf8');

// --- source pins --------------------------------------------------------

test('singer.html has no title card elements, styles, or fit lib', () => {
    assert.ok(!singerHtml.includes('id="singerName"'), 'the singer name element is gone');
    assert.ok(!singerHtml.includes('id="songTitle"'), 'the song line element is gone');
    assert.ok(!/#singerName\s*\{/.test(singerHtml), 'the singer name style rule is gone');
    assert.ok(!/#songTitle\s*\{/.test(singerHtml), 'the song line style rule is gone');
    assert.ok(!singerHtml.includes('src="lib/titlecard.js"'), 'the fit lib is no longer loaded');
    assert.ok(!fs.existsSync(path.join(PLAYER, 'lib', 'titlecard.js')), 'lib/titlecard.js is deleted');
});

test('singer.js never writes a singer name or song title to the DOM', () => {
    assert.ok(!singerJs.includes("$('singerName')"), 'no #singerName access remains');
    assert.ok(!singerJs.includes("$('songTitle')"), 'no #songTitle access remains');
    assert.ok(!singerJs.includes('fitTitleCard()') && !singerJs.includes('function fitTitleCard'),
        'the card fit machinery is gone (a historical comment may still name it)');
    assert.ok(!singerJs.includes('window.TitleCard'), 'the fit lib is not consulted');
});

test('both surfaces are still the same page', () => {
    assert.ok(indexHtml.includes('id="singerMirror"') && indexHtml.includes('singer.html?embed=1'),
        'the dashboard preview still embeds singer.html, so the removal covers both surfaces');
});

// --- singer.js behaviour (VM) --------------------------------------------

function makeElement() {
    const classes = new Set();
    return {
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
}

function loadSinger(graphicsPackets) {
    const els = {};
    const documentStub = {
        getElementById: (id) => (els[id] || (els[id] = makeElement())),
        createElement: () => makeElement(),
        addEventListener: () => {},
        fullscreenElement: null,
        documentElement: { style: { setProperty: () => {} } },
        body: makeElement()
    };
    let bcInstance = null;
    class FakeBroadcastChannel {
        constructor() { bcInstance = this; this.onmessage = null; }
        postMessage() {}
    }
    const sandbox = {
        console,
        document: documentStub,
        location: { search: '?venue=v1&embed=1' },
        sessionStorage: { getItem: () => null, setItem: () => {} },
        requestAnimationFrame: () => {},
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: () => 1,
        clearTimeout: () => {},
        URL: URL,
        BroadcastChannel: FakeBroadcastChannel,
        CdgDecoder: {
            countGraphicsPackets: () => graphicsPackets,
            createDecoder: () => ({
                reset: () => {},
                render: () => {},
                processRange: () => {},
                packetsPerSecond: 300,
                countGraphicsPackets: () => graphicsPackets
            })
        },
        KaraokeDB: {
            venueSettingKey: (v, n) => v + ':' + n,
            venueMediaKey: (v, n) => v + ':' + n,
            getMedia: async () => null,
            getSetting: async () => []
        },
        KaraokeOverlays: { normalizeList: (l) => l || [], styleFor: () => ({}) },
        Ticker: { buildText: () => '' },
        Lrc: { parseLrc: () => [], lineAt: () => ({ index: 0, line: null, next: null }) }
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(PLAYER, 'singer.js'), 'utf8'), sandbox);
    return {
        deliver: (msg) => { assert.ok(bcInstance); bcInstance.onmessage({ data: msg }); },
        el: (id) => documentStub.getElementById(id),
        singer: () => sandbox.__singer()
    };
}

const SONG = {
    type: 'song', kind: 'cdg', artist: 'Sound Choice', title: 'Test Song',
    singer: 'Bruce', trackId: 't1', cdgData: new Uint8Array(24).fill(9), cdgEmpty: false
};

function assertCardEmpty(s, when) {
    assert.strictEqual(s.el('singerName').textContent, '', 'singer name stays empty ' + when);
    assert.strictEqual(s.el('songTitle').textContent, '', 'song line stays empty ' + when);
}

test('staging and playing a song shows no title card', () => {
    const s = loadSinger(1);
    s.deliver(SONG);
    assertCardEmpty(s, 'when the song is staged');
    s.deliver({ type: 'state', playing: true, position: 3, trackId: 't1', singer: 'Bruce' });
    assertCardEmpty(s, 'while it plays');
    assert.strictEqual(s.singer().bodyPlayingVisual, true, 'full-screen lyrics behaviour is unchanged');
});

test('a state broadcast carrying a singer name shows no title card', () => {
    const s = loadSinger(1);
    s.deliver(SONG);
    s.deliver({ type: 'state', playing: true, position: 5, trackId: 't1', singer: 'A Different Singer' });
    assertCardEmpty(s, 'after a singer-change state broadcast');
});

test('stopping a song halfway shows no title card (the Dec 20 screenshot)', () => {
    const s = loadSinger(1);
    s.deliver(SONG);
    s.deliver({ type: 'state', playing: true, position: 90, trackId: 't1' });
    s.deliver({ type: 'state', stopped: true, playing: false, position: 0, trackId: 't1' });
    assertCardEmpty(s, 'after Stop');
    assert.strictEqual(s.el('cdgCanvas').style.display, 'none', 'the stop still clears the stage');
    assert.strictEqual(s.singer().idle, false, 'the song itself stays loaded after a stop, as before');
    // A Play after the Stop repaints the stage, still with no card.
    s.deliver({ type: 'state', playing: true, position: 0, trackId: 't1' });
    assert.strictEqual(s.el('cdgCanvas').style.display, 'block', 'play after stop repaints the stage');
    assertCardEmpty(s, 'after play-after-stop');
});

test('a CDG with no graphics shows background + ticker only, no title card', () => {
    const s = loadSinger(0);
    s.deliver(Object.assign({}, SONG, { cdgEmpty: true, cdgData: null }));
    assert.strictEqual(s.el('cdgCanvas').style.display, 'none', 'no canvas for a graphics-free CDG');
    assertCardEmpty(s, 'for a graphics-free CDG');
    s.deliver({ type: 'state', playing: true, position: 2, trackId: 't1' });
    assert.strictEqual(s.singer().bodyPlayingVisual, false, 'no visual means no full-screen lyrics mode');
    assertCardEmpty(s, 'while a graphics-free CDG plays');
});

test('a CDG whose bytes hold no graphics shows no title card either', () => {
    const s = loadSinger(0);
    s.deliver(SONG); // cdgEmpty:false from the operator, but the bytes say otherwise
    assert.strictEqual(s.singer().cdgEmpty, true, 'the display confirms the empty graphics itself');
    assert.strictEqual(s.el('cdgCanvas').style.display, 'none');
    assertCardEmpty(s, 'when the fetched bytes hold no graphics');
});

test('going idle after a song shows no title card', () => {
    const s = loadSinger(1);
    s.deliver(SONG);
    s.deliver({ type: 'state', idle: true, playing: false, position: 0, trackId: null });
    assert.strictEqual(s.singer().idle, true);
    assertCardEmpty(s, 'at idle');
});
