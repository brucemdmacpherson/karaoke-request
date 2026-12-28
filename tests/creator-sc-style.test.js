// Creator v0.8.32: the Sound Choice lyric look is the
// default package style, and "-" renders as an SC pip.
//
// Bruce, Dec 23, 2026, on his SC10098-05 disc (Smash Mouth,
// All Star): "I only want the lyrics piece of soundchoice
// emulated. I like the font, the size, the sweeps, the
// background, etc. Make it the default look with the other
// settings we added as choices to customize" — and for the
// pips: "just when I do a '-' I want it to be that pip
// style", "the pip should be the orange SC style pip, and
// the sweep goes to the background color so it 'disappears'".
//
// The measured reference (analysis notes in the karaoke
// goal's hidden_files, sc-style-analysis-2026-12-23):
// background #111111, unsung #FFFFFF, sweep landing on
// #FF7700; lyric cap height 15.0 CDG px and a weighted
// average advance of 13.0 px per character over the disc's
// ALL CAPS lines. The disc's own count-in blocks measure
// 14 wide x 19 tall CDG px at a 36px pitch — a little
// larger than its cap height; a pip inside a lyric line
// is sized from the line's own font instead, a cap-height
// square in the cap band, per Bruce's "roughly cap-height
// square" spec.
//
// Font choice, measured with fontTools against the real
// font files on this machine (Arial's metric twin
// Liberation Sans Bold standing in for Arial; published
// metrics for the Microsoft faces, which are not
// redistributable here): Tahoma 20 lands cap height
// ~14.6px (reference 15.0), caps advance ~13.6px
// (reference 13.0) and mixed-sample advance ~11.2px —
// the closest of the v0.8.31 family list. Runners-up:
// Trebuchet MS 20 (cap ~14.6, caps ~13.3, sample ~11.5),
// Verdana 20 (cap ~20px — far too tall), Arial 22
// (cap ~15.1 but caps advance ~15.1, too wide).
//
// Pins here:
//   - the new defaults: card background #111111, the
//     'both' pair #ffffff -> #ff7700 (palette 7 -> 10),
//     default font Tahoma 20, and the editor/renderer
//     twin agreement on the pair;
//   - explicit settings untouched: a palette built from
//     explicit card colours keeps every v0.8.31 slot but
//     the 'both' pair, and the explicit-Arial byte
//     identity lives in creator-package-font.test.js;
//   - pips: a dash-only word lays out as cap-height
//     square blocks on the pip layer (one per dash), a
//     mixed word keeps its hyphen glyph, a compiled pip
//     is born in the sung colour, sweeps to the
//     background and is gone, a count-in line's pips
//     disappear in sequence, and no sung-colour pixel
//     appears before any sweep anywhere a "-" was not
//     typed;
//   - the character guide re-measures at the new default
//     through the real rasterizer, browser way.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const R = require('../creator-service/lib/cdgrender.js');
const Editor = require('../creator-service/lib/editor.js');
const { validateCard, PACKAGE_FONT_DEFAULT } = require('../creator-service/lib/package.js');

const SERVICE_DIR = path.join(__dirname, '..', 'creator-service');

// --- The defaults ----------------------------------------------

test('defaults: a job with no settings gets the SC palette and Tahoma 20', () => {
    assert.deepEqual(PACKAGE_FONT_DEFAULT, { family: 'Tahoma', sizePx: 20 }, 'the default font is Tahoma 20');
    const card = validateCard({});
    assert.strictEqual(card.bgColour, '#111111', 'the default card background is #111111');
    assert.strictEqual(card.fontFamily, 'Tahoma', 'the default card family is Tahoma');
    assert.strictEqual(card.fontSizePx, 20, 'the default card size is 20');
    const pal = R.buildPalette({ bgHex: card.bgColour, titleHex: card.textColour });
    assert.deepEqual(pal[0], [1, 1, 1], 'palette 0 is #111111');
    assert.deepEqual(pal[7], [15, 15, 15], 'unsung is #ffffff');
    assert.deepEqual(pal[10], [15, 7, 0], 'sung is #ff7700');
    assert.deepEqual(R.buildPalette({})[0], [1, 1, 1], 'the palette builder itself defaults the background to #111111');
});

test('defaults: the editor pair twin agrees with the renderer pair', () => {
    const pair = Editor.SINGER_COLOUR_PAIRS.both;
    assert.strictEqual(pair.unswept, '#ffffff', 'the editor twin unswept is #ffffff');
    assert.strictEqual(pair.swept, '#ff7700', 'the editor twin swept is #ff7700');
    assert.strictEqual(R.SINGER_HEX.both.unswept, pair.unswept, 'the renderer and editor unswept hexes agree');
    assert.strictEqual(R.SINGER_HEX.both.swept, pair.swept, 'the renderer and editor swept hexes agree');
});

test('explicit settings: a palette from explicit card colours keeps the v0.8.31 slots', () => {
    const pal = R.buildPalette({ bgHex: '#102030', titleHex: '#ffffff', logoColours: [[255, 0, 0]] });
    assert.deepEqual(pal[0], [1, 2, 3], 'an explicit background is honoured');
    assert.deepEqual(pal[3], [15, 15, 15], 'the title colour slot is unchanged');
    assert.deepEqual(pal[4], [11, 13, 15], 'singer1 unswept #bfdbfe, unchanged');
    assert.deepEqual(pal[12], [3, 8, 15], 'singer1 swept #3b82f6, unchanged');
    assert.deepEqual(pal[5], [15, 12, 14], 'singer2 unswept #fbcfe8, unchanged');
    assert.deepEqual(pal[13], [14, 4, 9], 'singer2 swept #ec4899, unchanged');
    assert.deepEqual(pal[R.LOGO_SLOTS[0]], [15, 0, 0], 'the logo slot is unchanged');
    const card = validateCard({ bgColour: '#102030', fontFamily: 'Verdana', fontSizePx: 22 });
    assert.strictEqual(card.bgColour, '#102030', 'an explicit background survives validation');
    assert.strictEqual(card.fontFamily, 'Verdana', 'an explicit family survives validation');
    assert.strictEqual(card.fontSizePx, 22, 'an explicit size survives validation');
});

// --- Pip layout --------------------------------------------------

test('pips: a dash-only word is a pip word; a dash inside a word is not', () => {
    assert.strictEqual(R.isPipWord('-'), true);
    assert.strictEqual(R.isPipWord('---'), true);
    assert.strictEqual(R.isPipWord('WELL-KNOWN'), false, 'a hyphenated word keeps its glyph');
    assert.strictEqual(R.isPipWord('A'), false);
    assert.strictEqual(R.isPipWord(''), false);
});

test('pips: the layout puts cap-height square blocks on the pip layer, one per dash', () => {
    // The renderer's fallback rasterizer draws capitals in
    // rows 6..17 of its 24 rows: a 12px cap band, so a pip
    // is a solid 12x12 square and a dash cell is max(the
    // 8px dash advance, 12) = 12px wide.
    const laid = R.layoutLine([{ text: 'HOLD' }, { text: '-' }, { text: 'ON' }]);
    assert.strictEqual(laid.spans[1].pip, true, 'the dash word span is flagged as a pip');
    assert.strictEqual(laid.spans[0].pip, false, 'a lyric word span is not');
    let pipPx = 0, glyphPx = 0;
    laid.pipRows.forEach((row) => row.forEach((v) => { if (v) pipPx++; }));
    laid.rows.forEach((row) => row.forEach((v) => { if (v) glyphPx++; }));
    assert.strictEqual(pipPx, 144, 'one pip is a solid 12x12 block');
    assert.ok(glyphPx > 0, 'the lyric words still draw glyphs');
    // The block is a filled rectangle in the cap band:
    // rows 6..17, at the pip span's x range.
    const { x0, x1 } = laid.spans[1];
    assert.strictEqual(x1 - x0, 12, 'the pip word takes one 12px cell');
    for (let y = 6; y < 18; y++) {
        for (let x = x0; x < x1; x++) assert.strictEqual(laid.pipRows[y][x], 1, 'the block is solid at ' + x + ',' + y);
    }
    assert.strictEqual(laid.pipRows[5][x0], 0, 'nothing above the cap band');
    assert.strictEqual(laid.pipRows[18][x0], 0, 'nothing below the cap band');
    // A three-dash word is three blocks side by side.
    const three = R.layoutLine([{ text: '---' }]);
    let threePx = 0;
    three.pipRows.forEach((row) => row.forEach((v) => { if (v) threePx++; }));
    assert.strictEqual(threePx, 3 * 144, 'three dashes are three blocks');
    assert.strictEqual(three.width, 36, 'three 12px cells');
    // A hyphenated word lays out glyphs only.
    const mixed = R.layoutLine([{ text: 'WELL-KNOWN' }]);
    let mixedPips = 0;
    mixed.pipRows.forEach((row) => row.forEach((v) => { if (v) mixedPips++; }));
    assert.strictEqual(mixedPips, 0, 'no pip layer under a hyphenated word');
});

// --- Pip compile behaviour ---------------------------------------

const PIP_SESSION = { lines: [
    { text: 'HOLD - ON', singer: 'both', words: [
        { text: 'HOLD', start: 10, end: 11 }, { text: '-', start: 11, end: 12 }, { text: 'ON', start: 12, end: 13 }] },
    { text: 'PLAIN LINE', singer: 'both', words: [
        { text: 'PLAIN', start: 20, end: 21 }, { text: 'LINE', start: 21, end: 22 }] }
] };

function compileSc(session, paletteOpts) {
    const lines = R.sessionToRenderLines(session, 30);
    const palette = R.buildPalette(paletteOpts || { bgHex: '#111111', titleHex: '#ffffff' });
    return { bytes: R.buildCdg({ lines, durationSec: 30, palette }), lines };
}

function frameCount(bytes, t, idx) {
    const f = R.renderFrameAt(bytes, t);
    let n = 0;
    for (const p of f.pixels) if (p === idx) n++;
    return n;
}

// The pip block's rectangle in a compiled frame, derived
// from the renderer's own layout and paging: the pip
// word's span in its row, the row's tile position, and
// the centring shift buildCdg applies.
function pipRect(lines) {
    const pages = R.planPages(lines);
    const row = pages[0].rows[0];
    const laid = row.laid;
    const span = laid.spans.find((s) => s.pip);
    const offsetTiles = Math.max(0, Math.floor((R.CANVAS_W - laid.width) / 2 / 6));
    return {
        x0: (1 + offsetTiles) * 6 + span.x0, x1: (1 + offsetTiles) * 6 + span.x1,
        y0: row.row * 12 + 6, y1: row.row * 12 + 18
    };
}

function rectCount(bytes, t, rect, idx) {
    const f = R.renderFrameAt(bytes, t);
    let n = 0;
    for (let y = rect.y0; y < rect.y1; y++) {
        for (let x = rect.x0; x < rect.x1; x++) if (f.pixels[y * f.width + x] === idx) n++;
    }
    return n;
}

test('pips: a compiled pip is born sung, sweeps to the background, and is gone', () => {
    const { bytes, lines } = compileSc(PIP_SESSION);
    const rect = pipRect(lines);
    // Sample instants are authored + TIMING_SHIFT_S (the
    // v0.8.37 package timeline).
    const S = R.TIMING_SHIFT_S;
    // Before the pip's window (its line drawn ahead, the
    // first word not yet sweeping): the ONLY sung-colour
    // pixels on the whole screen are the pip block.
    assert.strictEqual(frameCount(bytes, 9 + S, 10), 144, 'the pip alone wears the sung colour before any sweep');
    assert.strictEqual(rectCount(bytes, 9 + S, rect, 10), 144, 'the pip block is solid sung colour before its window');
    assert.strictEqual(rectCount(bytes, 9 + S, rect, 7), 0, 'the pip never wears the unsung colour');
    // Mid-window the block is part gone.
    const mid = rectCount(bytes, 11.5 + S, rect, 10);
    assert.ok(mid > 0 && mid < 144, 'the pip is half swept away mid-window (got ' + mid + ')');
    // After the window the block has disappeared into the
    // background, while the line's glyphs remain on screen.
    assert.strictEqual(rectCount(bytes, 12.5 + S, rect, 10), 0, 'the pip is gone after its window');
    assert.ok(frameCount(bytes, 12.5 + S, 7) + frameCount(bytes, 12.5 + S, 10) > 0, 'the lyric glyphs are still on screen');
    // The plain line carries no pip: it draws ahead of
    // its authored 20s start on the same page's second
    // row (tile rows 9-10 since v0.8.35 centred the
    // two-line page, y 108..131), so at authored 19s its
    // band holds unsung glyphs and NO sung pixels —
    // nothing wears the sung colour ahead of its sweep
    // where no "-" was typed.
    const f19 = R.renderFrameAt(bytes, 19 + S);
    let bandSung = 0, bandUnsung = 0;
    for (let y = 108; y < 132; y++) {
        for (let x = 0; x < f19.width; x++) {
            if (f19.pixels[y * f19.width + x] === 10) bandSung++;
            if (f19.pixels[y * f19.width + x] === 7) bandUnsung++;
        }
    }
    assert.ok(bandUnsung > 0, 'the plain line is drawn in its band at 19s');
    assert.strictEqual(bandSung, 0, 'no sung pixels in the plain line band before its sweep: no pip without a dash');
});

test('pips: a count-in line disappears block by block, and only where dashes were typed', () => {
    const session = { lines: [
        { text: '- - -', singer: 'both', words: [] },
        { text: 'FIRST LINE', singer: 'both', words: [
            { text: 'FIRST', start: 6, end: 7 }, { text: 'LINE', start: 7, end: 8 }] }
    ] };
    const { bytes } = compileSc(session);
    // Sample instants are authored + TIMING_SHIFT_S (the
    // v0.8.37 package timeline).
    const S = R.TIMING_SHIFT_S;
    // The count-in window derives to three dashes in
    // equal shares over the three seconds before the
    // first word (3, 4, 5), and the group draws ahead of
    // that: at authored 1s the screen holds three solid
    // blocks and nothing else sung.
    assert.strictEqual(frameCount(bytes, 1 + S, 10), 3 * 144, 'three pip blocks, all sung, before the count-in runs');
    assert.strictEqual(frameCount(bytes, 1 + S, 7), 0, 'no unsung pixels yet: the lyric line has not drawn');
    // By authored 5.9s every dash window has passed or is
    // passing: strictly fewer block pixels remain than at
    // authored 1s.
    assert.ok(frameCount(bytes, 5.9 + S, 10) < 3 * 144, 'the blocks disappear in sequence across the count-in');
    // After the first line has sung (authored 8s), its
    // glyphs are swept sung and stay; the pips are long
    // gone — the frame's sung pixels are glyphs, and the
    // count-in's band (tile rows 7-8 since v0.8.35
    // centred the two-line page, y 84..107) holds none
    // of them.
    const f9 = R.renderFrameAt(bytes, 9 + S);
    let top = 0;
    for (let y = 84; y < 108; y++) for (let x = 0; x < f9.width; x++) if (f9.pixels[y * f9.width + x] === 10) top++;
    assert.strictEqual(top, 0, 'no sung pixels left in the count-in band after it ran');
});

test('pips: with explicit colours the pip uses the job sung colour and disappears into the job background', () => {
    const { bytes, lines } = compileSc(PIP_SESSION, { bgHex: '#102030', titleHex: '#ffffff' });
    const rect = pipRect(lines);
    const S = R.TIMING_SHIFT_S; // package timeline (v0.8.37)
    const f = R.renderFrameAt(bytes, 9 + S);
    assert.deepEqual(f.palette[0], [17, 34, 51], 'the job background #102030 sits at palette 0 (the decoder x17 expansion of [1, 2, 3])');
    assert.strictEqual(rectCount(bytes, 9 + S, rect, 10), 144, 'the pip is born in the job sung colour (palette 10)');
    assert.strictEqual(rectCount(bytes, 12.5 + S, rect, 10), 0, 'and sweeps away into the job background');
});

// --- The guide at the new default, browser way -------------------
// A compact font-aware canvas stub (the creator-package-
// font pattern): each family measures with its own
// per-character factor, so the rasterizer's guide
// derivation runs against measurably different faces.
const LIB_ROUTES = {
    'creator-lib.js': 'lib/creator.js',
    'editor-lib.js': 'lib/editor.js',
    'lrc-lib.js': 'lib/lrc.js',
    'cdgpackets-lib.js': 'lib/cdgpackets.js',
    'cdgrender-lib.js': 'lib/cdgrender.js'
};

function pageScripts(page) {
    const html = fs.readFileSync(path.join(SERVICE_DIR, 'public', page), 'utf8');
    const srcs = [];
    const re = /<script\s+src="([^"]+)"><\/script>/g;
    let m;
    while ((m = re.exec(html)) !== null) srcs.push(m[1]);
    return srcs;
}

function makeElement() {
    const fn = function () { return proxy; };
    const proxy = new Proxy(fn, {
        get(target, prop) {
            if (prop === Symbol.toPrimitive) return () => '';
            if (prop === 'style' || prop === 'dataset') return {};
            if (prop === 'classList') return { add() {}, remove() {}, toggle() {}, contains() { return false; } };
            if (prop === 'children' || prop === 'options') return [];
            return proxy;
        },
        set() { return true; },
        apply() { return proxy; }
    });
    return proxy;
}

const FONT_FACTORS = { 'Arial Black': 0.72, 'Courier New': 0.6, Verdana: 0.62, Tahoma: 0.55, 'Trebuchet MS': 0.52, Impact: 0.45, Arial: 0.55 };
function parseStubFont(font) {
    const m = /(\d+(?:\.\d+)?)px/.exec(String(font || ''));
    const size = m ? parseFloat(m[1]) : 16;
    let family = 'Arial';
    for (const f of Object.keys(FONT_FACTORS)) if (String(font).includes(f)) { family = f; break; }
    return { size, family, factor: FONT_FACTORS[family] };
}

class FakeCtx {
    constructor(cv) { this.cv = cv; this.font = ''; this.textBaseline = 'alphabetic'; this.fillStyle = '#000'; }
    measureText(s) {
        const p = parseStubFont(this.font);
        return { width: String(s).length * p.size * p.factor };
    }
    fillText(text, x, y) {
        const p = parseStubFont(this.font);
        const g = this.cv.grid();
        const cellW = p.size * p.factor;
        const gw = cellW * 0.8, gh = p.size * 0.75;
        const top = Math.round(y - gh / 2);
        String(text).split('').forEach((ch, i) => {
            if (ch === ' ') return;
            for (let yy = top; yy < top + gh; yy++) {
                for (let xx = Math.round(x + i * cellW + cellW * 0.1); xx < x + i * cellW + cellW * 0.1 + gw; xx++) {
                    if (yy >= 0 && yy < this.cv.height && xx >= 0 && xx < this.cv.width) g[yy * this.cv.width + xx] = 1;
                }
            }
        });
    }
    getImageData(x, y, w, h) {
        const data = new Uint8ClampedArray(Math.max(0, w * h * 4));
        const g = this.cv.grid();
        for (let yy = 0; yy < h; yy++) {
            for (let xx = 0; xx < w; xx++) {
                if (g[(y + yy) * this.cv.width + (x + xx)]) data[(yy * w + xx) * 4 + 3] = 255;
            }
        }
        return { data };
    }
}

class FakeCanvas {
    constructor() { this.width = 300; this.height = 150; this._g = null; }
    grid() {
        if (!this._g || this._g.length !== this.width * this.height) this._g = new Uint8Array(this.width * this.height);
        return this._g;
    }
    getContext() { return new FakeCtx(this); }
}

test('guide: the character limit re-measures at the Tahoma 20 default through the real rasterizer', () => {
    const sandbox = {};
    sandbox.self = sandbox;
    sandbox.window = sandbox;
    sandbox.document = {
        getElementById: () => makeElement(),
        createElement: (tag) => (tag === 'canvas' ? new FakeCanvas() : makeElement()),
        createElementNS: () => makeElement(),
        querySelector: () => makeElement(),
        querySelectorAll: () => [],
        addEventListener: () => {},
        body: makeElement(),
        documentElement: makeElement()
    };
    sandbox.location = { search: '?job=sc-style-test', href: 'http://localhost/', reload: () => {} };
    sandbox.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
    sandbox.fetch = () => new Promise(() => {});
    sandbox.requestAnimationFrame = () => 0;
    sandbox.cancelAnimationFrame = () => {};
    sandbox.setTimeout = setTimeout;
    sandbox.clearTimeout = clearTimeout;
    sandbox.URL = URL;
    sandbox.URLSearchParams = URLSearchParams;
    sandbox.Image = class { constructor() { return makeElement(); } };
    sandbox.navigator = { userAgent: 'creator-sc-style-test' };
    sandbox.addEventListener = () => {};
    sandbox.removeEventListener = () => {};
    vm.createContext(sandbox);
    for (const src of pageScripts('editor.html')) {
        const rel = LIB_ROUTES[src] || path.join('public', src);
        vm.runInContext(fs.readFileSync(path.join(SERVICE_DIR, rel), 'utf8'), sandbox, { filename: src });
    }
    assert.deepEqual(JSON.parse(JSON.stringify(sandbox.PkgBuild.getPackageFont())),
        { family: 'Tahoma', sizePx: 20 }, 'the browser rasterizer starts on the new default');
    // Under the stub metrics Tahoma measures 0.55 of the
    // size per character: 11px at 20px, so floor(276/11)
    // = 25 characters — the v0.8.25 derivation, re-run at
    // the new default by the same call the editor makes.
    assert.strictEqual(sandbox.CdgRender.lineCharLimit(sandbox.PkgBuild.rasterizeWordCanvas), 25,
        'the guide at the default is 25 characters under the stub metrics');
});
