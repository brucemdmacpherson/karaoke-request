// Creator v0.8.33: tighter line spacing in compiled
// packages.
//
// Bruce, Dec 23, 2026, after seeing decoded frames of the
// v0.8.32 Sound Choice default: SC packs its lines at
// about a 24px pitch, while the Creator's Tahoma 20
// default sat at 30px word rows (a 48px pitch, three
// lines per page) and looked airy by comparison. The ask:
// decrease the spacing between lines.
//
// The spacing comes from PkgBuild.wordCanvasHeight():
// the word canvas height scales with the font size, and
// cdgrender's planPages derives the page geometry (line
// pitch, lines per page) from the bitmap height. v0.8.33
// changes the derivation from 1.5x to 1.2x and moves the
// rasterizer's baseline from a pixel below the canvas
// middle to the true middle. At the 20px default the word
// bitmaps go 30 -> 24 rows and the pitch 48px -> 36px;
// the page capacity stays at the renderer's four-row cap
// (it was already four at 30px — the win is the pitch,
// which is the spacing Bruce pointed at). The change is
// global: it follows the font size for every job, default
// and explicit settings alike (28px: 42 -> 34 rows,
// stride 5 tiles -> 4, pitch 60px -> 48px, capacity
// 3 -> 4; 16px: 24 -> 19 rows, centred in the standing
// 24-row band as before). Per-job stored settings do
// not change.
//
// v0.8.34 note (Dec 23, 2026): the page-geometry pin in
// this file was re-based when the stride became the band
// itself (see tests/creator-sc-pitch.test.js for the full
// pin set). At this file's default the pitch is now the
// band's own 24px and a page fits seven lines; the 30-row
// contrast stub below now strides at its own 3-tile band
// (36px, four per page by fit) — the geometry v0.8.33
// shipped at the default. Everything else in this file
// (the 1.2x derivation, the baseline, the no-clip pins)
// is untouched by that change: the bitmap heights did
// not move, only the stride and capacity derived from
// them.
//
// Why 1.2x is the smallest safe multiplier (measured, not
// guessed — the measurements behind this build):
//   - Canvas 'middle' baseline centres the font's em box
//     (hhea ascent/descent), and every package family's
//     ink hangs BELOW that middle: the ink span is not
//     centred on the em box. The binding numbers are the
//     ink extents above/below the em middle, in em:
//       Arial        0.540 / 0.569   (exact: Liberation
//                      Sans Bold, Arial's metric twin,
//                      per-glyph control-point boxes)
//       Courier New  0.565 / 0.488   (exact: Liberation
//                      Mono Bold, its metric twin)
//       Tahoma       0.528 / 0.604   (Capsize metrics from
//       Verdana      0.528 / 0.608    the real font files;
//       Trebuchet MS 0.555 / 0.581    tops bounded by cap
//       Impact       0.588 / 0.461    height + the accent
//       Arial Black  0.519 / 0.607    rise measured on the
//                      twins, bottoms by parentheses at
//                      the descent line — in both exact
//                      twins the parens sit at or above
//                      it; Arial Black's depth sits on
//                      Arial's design grid, its inflated
//                      hhea box only moves the anchor)
//   - Rendered at this rasterizer's own alpha threshold
//     (FreeType, the hardest-hinting common renderer),
//     the exact twins at 1.2x with the true-middle
//     baseline lose NO ink row at any size 10-28 over
//     all-caps lyric lines, mixed case with descenders
//     and parentheses, digits and punctuation. With the
//     old +1px baseline every descender string in Arial
//     lost its bottom tip row at 11 of 19 sizes — the
//     offset, not the multiplier, was the forcing factor,
//     which is why the baseline moved with the height.
//   - The analytic pin below holds the bounds table to
//     the shipped arithmetic with one threshold-edge row
//     of tolerance: a control-point overshoot under a
//     pixel deep on a tapered descender/paren tip is
//     exactly what the alpha>100 cutoff drops. All-caps
//     lyric lines — the Creator's actual content — keep
//     at least a full pixel of margin in every family.
//
// Pins here:
//   - the canvas height is round(1.2 x size) across the
//     range, browser way, and the default's ink sits
//     centred in its 24 rows (the true-middle baseline);
//   - page geometry at the default through the real
//     rasterizer: 7 lines per page at rows [2,4,6,...]
//     (the band's own 24px pitch, v0.8.34), against the
//     30-row stub (4 per page at [2,5,8,11], a 36px
//     pitch — the stride is the band at every height);
//   - no clip, browser way: representative strings (caps
//     lyric lines, mixed case with descenders, parens)
//     keep clear of the canvas edge rows for every family
//     at the min, default and max sizes;
//   - the analytic ink-bounds pin over all seven
//     families and every size 10-28;
//   - pips at the new default stay cap-height squares in
//     the cap band measured from the same rasterizer;
//   - title card words (mixed case, descenders) rasterize
//     unclipped through the shared rasterizer, and the
//     width-based character guide still reads 25 at the
//     default (it does not follow the height).
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const R = require('../creator-service/lib/cdgrender.js');

const SERVICE_DIR = path.join(__dirname, '..', 'creator-service');
const SPEC_FAMILIES = ['Arial', 'Arial Black', 'Verdana', 'Tahoma', 'Trebuchet MS', 'Impact', 'Courier New'];

// --- Browser way harness (the creator-package-font.test.js
// pattern: the editor page's scripts in a vm over a
// font-aware canvas stub) -----------------------------------
const LIB_ROUTES = {
    'creator-lib.js': 'lib/creator.js',
    'editor-lib.js': 'lib/editor.js',
    'lrc-lib.js': 'lib/lrc.js',
    'cdgpackets-lib.js': 'lib/cdgpackets.js',
    'cdgrender-lib.js': 'lib/cdgrender.js'
};

function servedFile(src) {
    const rel = LIB_ROUTES[src] || path.join('public', src);
    return path.join(SERVICE_DIR, rel);
}

function pageScripts(page) {
    const html = fs.readFileSync(path.join(SERVICE_DIR, 'public', page), 'utf8');
    const srcs = [];
    const re = /<script\s+src="([^"]+)"><\/script>/g;
    let m;
    while ((m = re.exec(html)) !== null) srcs.push(m[1]);
    assert.ok(srcs.length > 0, page + ' declares no script tags');
    return srcs;
}

function loadEditorScripts(sandbox) {
    for (const src of pageScripts('editor.html')) {
        vm.runInContext(fs.readFileSync(servedFile(src), 'utf8'), sandbox, { filename: src });
    }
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
        this.cv.fontsUsed.push(this.font);
        return { width: String(s).length * p.size * p.factor };
    }
    fillText(text, x, y) {
        const p = parseStubFont(this.font);
        this.cv.fontsUsed.push(this.font);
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
    constructor(registry) { this.width = 300; this.height = 150; this._g = null; this.fontsUsed = []; if (registry) registry.push(this); }
    grid() {
        if (!this._g || this._g.length !== this.width * this.height) this._g = new Uint8Array(this.width * this.height);
        return this._g;
    }
    getContext() { return new FakeCtx(this); }
}

function browserContext(canvases) {
    const sandbox = {};
    sandbox.self = sandbox;
    sandbox.window = sandbox;
    sandbox.document = {
        getElementById: () => makeElement(),
        createElement: (tag) => (tag === 'canvas' ? new FakeCanvas(canvases) : makeElement()),
        createElementNS: () => makeElement(),
        querySelector: () => makeElement(),
        querySelectorAll: () => [],
        addEventListener: () => {},
        body: makeElement(),
        documentElement: makeElement()
    };
    sandbox.location = { search: '?job=line-spacing-test', href: 'http://localhost/', reload: () => {} };
    sandbox.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
    sandbox.fetch = () => new Promise(() => {});
    sandbox.requestAnimationFrame = () => 0;
    sandbox.cancelAnimationFrame = () => {};
    sandbox.setTimeout = setTimeout;
    sandbox.clearTimeout = clearTimeout;
    sandbox.URL = URL;
    sandbox.URLSearchParams = URLSearchParams;
    sandbox.Image = class { constructor() { return makeElement(); } };
    sandbox.navigator = { userAgent: 'creator-line-spacing-test' };
    sandbox.addEventListener = () => {};
    sandbox.removeEventListener = () => {};
    vm.createContext(sandbox);
    return sandbox;
}

function bridge(sandbox) {
    return (word) => {
        sandbox.__w = String(word);
        return vm.runInContext('PkgBuild.rasterizeWordCanvas(__w)', sandbox);
    };
}

function setFont(sandbox, family, sizePx) {
    sandbox.__font = { family, sizePx };
    vm.runInContext('PkgBuild.setPackageFont(__font)', sandbox);
}

function inkRowsOf(bmp) {
    const out = [];
    bmp.rows.forEach((row, y) => { if (row.some((v) => v)) out.push(y); });
    return out;
}

function mkLines(n, t0) {
    const out = [];
    let t = t0;
    for (let i = 0; i < n; i++) {
        const words = [{ text: 'WORD' + i, start: t, end: t + 1 }, { text: 'NEXT', start: t + 1.2, end: t + 2.2 }];
        out.push({ text: 'WORD' + i + ' NEXT', start: t, end: t + 2.2, unsung: 7, sung: 10, words });
        t += 4;
    }
    return out;
}

// --- The derivation -----------------------------------------

test('the word canvas height is 1.2x the font size across the range', () => {
    const sandbox = browserContext([]);
    loadEditorScripts(sandbox);
    const rast = bridge(sandbox);
    const cases = [[10, 12], [12, 14], [16, 19], [20, 24], [24, 29], [28, 34]];
    for (const [size, rows] of cases) {
        setFont(sandbox, 'Tahoma', size);
        assert.strictEqual(rast('HELLO').rows.length, rows, `Tahoma ${size}px rasterizes into ${rows} rows (1.2x)`);
    }
});

test('the baseline sits at the true middle: the default ink is centred in its 24 rows', () => {
    const sandbox = browserContext([]);
    loadEditorScripts(sandbox);
    const rast = bridge(sandbox);
    // The stub draws a glyph box 0.75 x size tall centred
    // on the fillText y: at the 20px default the box is 15
    // rows, and a true-middle baseline (y=12 in 24 rows)
    // seats it at rows 5..19. The old +1px offset would
    // seat it one row lower.
    const ink = inkRowsOf(rast('HELLO'));
    assert.deepEqual([ink[0], ink[ink.length - 1]], [5, 19], 'the glyph box sits centred in the canvas, not a pixel low');
});

test('page geometry at the default: seven lines per page at the band\'s own 24px pitch (v0.8.34)', () => {
    const sandbox = browserContext([]);
    loadEditorScripts(sandbox);
    const rast = bridge(sandbox);
    const pages = R.planPages(mkLines(9, 5), rast, 6);
    assert.deepEqual(pages.map((p) => p.rows.length), [7, 2], 'seven lines per page at the Tahoma 20 default (the SC count, by fit)');
    assert.deepEqual(pages[0].rows.map((r) => r.row), [2, 4, 6, 8, 10, 12, 14], 'rows at a stride of 2 tiles: the 24px band itself, no separator row');

    // The 30-row bitmap of the 1.5x era (v0.8.32 and
    // before), for contrast: it strides at its own band
    // too now — 3 tiles, a 36px pitch, four per page by
    // fit — which is exactly the geometry v0.8.33 shipped
    // at the 24-row default. The separator row is gone at
    // every height; what the height still decides is the
    // band, and the band decides the pitch.
    const stub30 = (word) => {
        const w = Math.max(1, String(word).length * 11);
        const rows = [];
        for (let y = 0; y < 30; y++) { const row = new Uint8Array(w); if (y >= 8 && y < 23) row.fill(1); rows.push(row); }
        return { width: w, rows };
    };
    const before = R.planPages(mkLines(9, 5), stub30, 6);
    assert.deepEqual(before.map((p) => p.rows.length), [4, 4, 1], 'a 30-row bitmap fits four lines per page by fit');
    // v0.8.35 centres the page's block vertically: four
    // rows at a 3-tile stride span 12 of the area's 15
    // tile rows, so the block drops one tile from the old
    // top anchor (rows 2,5,8,11 before centering).
    assert.deepEqual(before[0].rows.map((r) => r.row), [3, 6, 9, 12], 'a 30-row bitmap strides at its own 3-tile band (36px pitch), centred as a block');
});

// --- No clip -------------------------------------------------

const REPRESENTATIVE = [
    'SOMEBODY ONCE TOLD ME',
    'THE SHARPEST TOOL IN THE SHED',
    'Gypsy Queen (Live)',
    "Don't Stop (Remix) [Live]",
    'WELL-KNOWN',
    'gjpqyQ',
    '([{'
];

test('no clip: representative strings keep clear of the canvas edges for every family at min, default and max size', () => {
    const sandbox = browserContext([]);
    loadEditorScripts(sandbox);
    const rast = bridge(sandbox);
    for (const family of SPEC_FAMILIES) {
        for (const size of [10, 20, 28]) {
            setFont(sandbox, family, size);
            for (const line of REPRESENTATIVE) {
                for (const word of line.split(' ')) {
                    const bmp = rast(word);
                    const ink = inkRowsOf(bmp);
                    assert.ok(ink.length > 0, `${family} ${size}px: "${word}" rasterizes with ink`);
                    assert.ok(ink[0] > 0, `${family} ${size}px: "${word}" keeps clear of the canvas top (first ink row ${ink[0]})`);
                    assert.ok(ink[ink.length - 1] < bmp.rows.length - 1,
                        `${family} ${size}px: "${word}" keeps clear of the canvas bottom (last ink row ${ink[ink.length - 1]} of ${bmp.rows.length})`);
                }
            }
        }
    }
});

// Ink extents above/below the em-box middle, in em, from
// the measurements in the header. The tolerance is the
// rasterizer's own threshold row: the exact families are
// held to half a pixel (their true control-point
// overshoot peaks at 0.26px, Arial 11px below; rendered,
// they lost nothing), the bounded families to one pixel
// (their worst bound overshoot is 0.80px, Verdana 26px
// below — a sub-pixel tip on a descender or parenthesis,
// the class the alpha>100 cutoff drops).
const INK_EM = {
    'Arial': [0.5396, 0.5688, 0.5],
    'Arial Black': [0.5186, 0.6074, 1],
    'Verdana': [0.5276, 0.6077, 1],
    'Tahoma': [0.5283, 0.6035, 1],
    'Trebuchet MS': [0.5552, 0.5806, 1],
    'Impact': [0.5879, 0.4614, 1],
    'Courier New': [0.5649, 0.4883, 0.5]
};

test('the measured ink of all seven families fits the 1.2x canvas at every size', () => {
    for (const family of SPEC_FAMILIES) {
        const [above, below, tol] = INK_EM[family];
        for (let size = 10; size <= 28; size++) {
            const h = Math.round(size * 1.2);
            const y = Math.round(h / 2);
            assert.ok(above * size <= y + tol,
                `${family} ${size}px: ink above the middle (${(above * size).toFixed(2)}px) fits the ${y} rows above the baseline`);
            assert.ok(below * size <= (h - y) + tol,
                `${family} ${size}px: ink below the middle (${(below * size).toFixed(2)}px) fits the ${h - y} rows below the baseline`);
        }
    }
});

// --- Consumers ------------------------------------------------

test('pips at the new default stay cap-height squares in the cap band of the same rasterizer', () => {
    const sandbox = browserContext([]);
    loadEditorScripts(sandbox);
    const rast = bridge(sandbox);
    const laid = R.layoutLine([{ text: '-' }], rast, 6);
    assert.strictEqual(laid.rows.length, 24, 'the line band is 24 rows at the default');
    const pipInk = inkRowsOf({ rows: laid.pipRows });
    const capInk = inkRowsOf(rast('H'));
    assert.ok(pipInk.length > 0, 'the pip draws');
    assert.deepEqual(pipInk, capInk, 'the pip occupies exactly the cap band the H probe measures');
    assert.deepEqual(inkRowsOf(laid), [], 'a lone dash word leaves the glyph layer empty (it is a pip, not a hyphen)');
});

test('title card text rasterizes unclipped through the shared rasterizer, and the character guide does not move', () => {
    const sandbox = browserContext([]);
    loadEditorScripts(sandbox);
    const rast = bridge(sandbox);
    // The title card shares rasterizeWordCanvas: mixed-case
    // card text with descenders and parentheses must keep
    // clear of the canvas edges at the default, and the
    // card must still compose.
    for (const word of ['Gypsy', 'Queen', '(Live)', "Don't", 'Stop', 'Believin', 'MacPherson']) {
        const bmp = rast(word);
        const ink = inkRowsOf(bmp);
        assert.ok(ink.length > 0 && ink[0] > 0 && ink[ink.length - 1] < bmp.rows.length - 1,
            `title word "${word}" rasterizes unclipped at the default`);
    }
    const tiles = R.composeTitleTiles({
        card: { artist: "Don't Stop", title: 'Gypsy Queen (Live)', extraLine: '' },
        rasterizeWord: rast, spacePx: 6
    });
    assert.ok(tiles && tiles.length > 0, 'the title card composes at the new default geometry');
    const limit = vm.runInContext('CdgRender.lineCharLimit(PkgBuild.rasterizeWordCanvas)', sandbox);
    assert.strictEqual(limit, 25, 'the character guide is width-based and still reads 25 at the default');
});
