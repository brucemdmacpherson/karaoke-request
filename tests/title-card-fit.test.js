// Title card fit (Dec 7, 2026): on the singer display the title
// card (#singerName + #songTitle in singer.html) overflowed its
// container in the dashboard preview for "Bop To The Top" in the
// Dec 6-7, 2026 live sessions. The card's base sizes are
// viewport-relative (min(9vh, 72px) / min(4vh, 32px)), which say
// nothing about the text, so a long artist/title (or custom
// titleCard, or singer name) wraps to more lines than the short
// preview frame holds. Fix: both lines wrap anywhere, and
// singer.js runs a bounded measure-and-shrink loop driven by the
// pure math in public/player/lib/titlecard.js, shrinking both
// font sizes until the measured card fits the content area.
// singer.html is BOTH surfaces (standalone singer window and the
// dashboard preview, which embeds singer.html?embed=1), so the
// one fix covers both. Text that already fits keeps scale 1 and
// renders exactly as before.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PLAYER = path.join(__dirname, '..', 'public', 'player');
const TitleCard = require(path.join(PLAYER, 'lib', 'titlecard.js'));
const singerHtml = fs.readFileSync(path.join(PLAYER, 'singer.html'), 'utf8');
const singerJs = fs.readFileSync(path.join(PLAYER, 'singer.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(PLAYER, 'index.html'), 'utf8');

// --- pure sizing math -------------------------------------------------

test('fitScale is 1 when the card already fits', () => {
    assert.strictEqual(TitleCard.fitScale(200, 300, 80, 100), 1);
    assert.strictEqual(TitleCard.fitScale(300, 300, 100, 100), 1, 'exactly fitting is fitting');
});

test('fitScale shrinks by the tighter of the width and height ratios', () => {
    assert.strictEqual(TitleCard.fitScale(600, 300, 80, 100), 0.5, 'width constrains');
    assert.strictEqual(TitleCard.fitScale(200, 300, 200, 100), 0.5, 'height constrains');
    assert.strictEqual(TitleCard.fitScale(600, 300, 400, 100), 0.25, 'the tighter ratio wins');
});

test('fitScale never grows and ignores unmeasured dimensions', () => {
    assert.strictEqual(TitleCard.fitScale(10, 300, 10, 100), 1, 'never above 1');
    assert.strictEqual(TitleCard.fitScale(0, 0, 0, 0), 1, 'all-zero measurements impose no constraint');
    assert.strictEqual(TitleCard.fitScale(600, 0, 50, 100), 1, 'a zero available width is unmeasured, not a shrink to nothing');
    assert.strictEqual(TitleCard.fitScale(undefined, 300, NaN, 100), 1);
});

test('fitScale handles arbitrary lengths, not one song', () => {
    // A 10x-too-tall card and a 3x-too-wide card, and both at once.
    assert.strictEqual(TitleCard.fitScale(100, 300, 1000, 100), 0.1);
    assert.ok(Math.abs(TitleCard.fitScale(900, 300, 10, 100) - 1 / 3) < 1e-9);
    const s = TitleCard.fitScale(5000, 250, 5000, 90);
    assert.ok(s > 0 && s <= 0.018, 'extreme text still gets a positive, tiny scale: ' + s);
});

test('scaledSize scales, floors at MIN_FONT_PX, and never exceeds the base', () => {
    assert.strictEqual(TitleCard.scaledSize(72, 1), 72);
    assert.strictEqual(TitleCard.scaledSize(72, 0.5), 36);
    assert.strictEqual(TitleCard.scaledSize(72, 2), 72, 'a scale above 1 is clamped to the base');
    assert.strictEqual(TitleCard.scaledSize(32, 0.1), TitleCard.MIN_FONT_PX, 'the absolute floor applies');
    assert.strictEqual(TitleCard.scaledSize(6, 0.5), 6, 'a base already under the floor is left alone');
    assert.strictEqual(TitleCard.scaledSize(0, 0.5), 0, 'an unmeasurable base yields 0 so the caller skips it');
    assert.strictEqual(TitleCard.scaledSize(NaN, 0.5), 0);
});

test('fitStep returns the current size when it fits and a strictly smaller, floored size when it does not', () => {
    assert.strictEqual(TitleCard.fitStep(32, 90, 100), 32, 'fits: unchanged');
    const next = TitleCard.fitStep(32, 200, 100);
    assert.ok(next < 32 && next > 0, 'overflowing: strictly smaller, so the loop terminates: ' + next);
    assert.strictEqual(TitleCard.fitStep(TitleCard.MIN_FONT_PX, 500, 100), TitleCard.MIN_FONT_PX,
        'at the floor it stops shrinking');
    // Repeated steps from a huge overflow reach the floor and stop.
    let px = 72;
    for (let i = 0; i < 50; i++) px = TitleCard.fitStep(px, 1000, 100);
    assert.strictEqual(px, TitleCard.MIN_FONT_PX);
});

// --- the shared page ----------------------------------------------------

test('the card keeps its base look and gains wrap-anywhere in singer.html', () => {
    assert.ok(singerHtml.includes('#singerName { font-size: min(9vh, 72px); font-weight: bold; color: #ffd23f;'),
        'singer name base size, weight and colour unchanged');
    assert.ok(singerHtml.includes('#songTitle { font-size: min(4vh, 32px); color: #ccc;'),
        'song line base size and colour unchanged');
    const nameRule = singerHtml.match(/#singerName \{[^}]*\}/)[0];
    const titleRule = singerHtml.match(/#songTitle \{[^}]*\}/)[0];
    assert.ok(nameRule.includes('overflow-wrap: break-word'), 'a long unbroken singer name cannot spill sideways');
    assert.ok(titleRule.includes('overflow-wrap: break-word'), 'a long unbroken title/artist cannot spill sideways');
    assert.ok(nameRule.includes('max-width: 100%') && titleRule.includes('max-width: 100%'));
});

test('both surfaces are the same page and load the fit lib before singer.js', () => {
    assert.ok(indexHtml.includes('id="singerMirror"') && indexHtml.includes('singer.html?embed=1'),
        'the dashboard preview embeds singer.html');
    const libAt = singerHtml.indexOf('lib/titlecard.js');
    const appAt = singerHtml.indexOf('src="singer.js"');
    assert.ok(libAt > -1 && appAt > libAt, 'titlecard.js loads before singer.js');
    assert.ok(singerJs.includes('function fitTitleCard()'), 'singer.js runs the fit');
    assert.ok(singerJs.includes('fitTitleCard();'), 'the fit is actually called');
});

// --- singer.js integration (VM, simulated measurements) ------------------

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
        offsetWidth: 0,
        clientWidth: 0,
        clientHeight: 0,
        scrollWidth: 0,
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

// A card line whose rendered height is heightPerPx times its
// current font size (a long line wrapping to several lines).
function cardLine(baseFontPx, heightPerPx) {
    const el = makeElement();
    el.__baseFontPx = baseFontPx;
    Object.defineProperty(el, 'clientHeight', {
        get() { return Math.round((parseFloat(el.style.fontSize) || baseFontPx) * heightPerPx); }
    });
    Object.defineProperty(el, 'clientWidth', { get() { return 300; } });
    Object.defineProperty(el, 'scrollWidth', { get() { return 300; } });
    return el;
}

function loadSinger(nameLine, titleLine) {
    const els = {};
    els.singerName = nameLine;
    els.songTitle = titleLine;
    const content = makeElement();
    content.clientWidth = 300;
    content.clientHeight = 100; // the short preview frame
    els.content = content;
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
        TitleCard: TitleCard,
        getComputedStyle: (el) => ({ fontSize: String(parseFloat(el.style.fontSize) || el.__baseFontPx || 16) + 'px' }),
        CdgDecoder: {
            countGraphicsPackets: () => 1,
            createDecoder: () => ({
                reset: () => {}, render: () => {}, processRange: () => {},
                packetsPerSecond: 300, countGraphicsPackets: () => 1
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
        els
    };
}

const SONG = {
    type: 'song', kind: 'cdg', artist: 'Some Very Long Artist Name Featuring Several Guests',
    title: 'Bop To The Top', singer: 'A Singer With A Rather Long Name', trackId: 't1',
    cdgData: new Uint8Array(24).fill(9), cdgEmpty: false
};

test('a card too tall for the preview frame is shrunk until the measured card fits', () => {
    // Base card: name 48px font at 2.5x = 120px tall, song line
    // 24px at 3x = 72px: 192px into a 100px frame (the live bug).
    const s = loadSinger(cardLine(48, 2.5), cardLine(24, 3));
    s.deliver(SONG);
    const namePx = parseFloat(s.els.singerName.style.fontSize);
    const titlePx = parseFloat(s.els.songTitle.style.fontSize);
    assert.ok(namePx > 0 && namePx < 48, 'the singer name shrank from its base: ' + namePx);
    assert.ok(titlePx > 0 && titlePx < 24, 'the song line shrank from its base: ' + titlePx);
    const total = s.els.singerName.clientHeight + s.els.songTitle.clientHeight;
    assert.ok(total <= 100, 'the measured card now fits the frame: ' + total + 'px <= 100px');
});

test('a card that already fits keeps its base sizes (no inline size set)', () => {
    const s = loadSinger(cardLine(48, 1), cardLine(24, 1)); // 72px into 100px
    s.deliver(SONG);
    assert.strictEqual(s.els.singerName.style.fontSize, '', 'no shrink applied to the singer name');
    assert.strictEqual(s.els.songTitle.style.fontSize, '', 'no shrink applied to the song line');
});

test('going idle clears a previous card\'s shrink', () => {
    const s = loadSinger(cardLine(48, 2.5), cardLine(24, 3));
    s.deliver(SONG);
    assert.ok(parseFloat(s.els.singerName.style.fontSize) < 48);
    s.deliver({ type: 'state', idle: true, playing: false, position: 0, trackId: null });
    assert.strictEqual(s.els.singerName.style.fontSize, '', 'the shrink does not carry into the next card');
    assert.strictEqual(s.els.songTitle.style.fontSize, '');
});
