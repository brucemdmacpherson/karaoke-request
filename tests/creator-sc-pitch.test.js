// Creator v0.8.34: the line pitch matches Sound Choice
// exactly.
//
// Bruce, Dec 23, 2026, after the v0.8.33 frames (36px
// pitch, four lines a page): "yeah, make it tighter" —
// the full SC match over keeping 36px. SC runs a 24px
// pitch (two CDG tile rows, no gap) and packs seven
// lines per page; the Creator's remaining gap was in
// cdgrender's planPages, which strode display rows at
// the 24px line band PLUS one blank 12px tile row as a
// separator (LINE_STRIDE_ROWS 3) and hard-capped a page
// at four display rows (ROWS_PER_PAGE 4).
//
// The change, all in planPages' geometry derivation:
//   - the stride IS the line band's own tile rows at
//     every font size (the separator tile is gone), so
//     adjacent lines touch and the pitch is the band:
//     24px at the standard height, the band's own height
//     rounded up to whole tiles above that;
//   - page capacity is by fit against the visible
//     canvas, capped at seven display rows (the SC
//     count): a row counts only while its whole band
//     ends at or above the canvas's last tile row, so
//     bands keep the same one-tile margin at the bottom
//     of the canvas that the first row keeps at the top,
//     and no band ever sits flush against the border —
//     the pre-v0.8.34 fit counted the border tile row
//     itself as usable at big sizes, and the four-row
//     cap hid how much room the fit actually had;
//   - the 24-row minimum band in layoutLine stays: the
//     pitch comes from the stride, not from shrinking
//     the band the glyphs sit in.
//
// What did NOT change, and where it is pinned: the tile
// slicer emits exactly the bitmap's own tile rows, so a
// line's draw still writes only inside its own band
// (adjacent bands sharing an edge cannot smear — the
// frame pins below); the draw-ahead scheduler's rules
// are untouched (per-group leads from packet counts,
// page floors, the first-word guard), and the long-song
// pin below re-proves them at seven rows a page; page
// clearing is still the next page's memory preset (the
// stream scan below bounds each page's packets by its
// own preset); pip geometry and behaviour are unchanged
// (cap-height blocks, born sung, swept to background —
// pinned at the new stride below, and in full in
// creator-sc-style.test.js); the title card does not go
// through planPages and its composed tiles are
// byte-identical (the confinement proof in
// consolidation-phase4-cdg.test.js); the Sync Editor
// preview compiles through the same buildCdg, so it
// stays byte-identical with the package build
// (creator-cdg-preview.test.js); the character guide is
// width-based and still reads 25 at the default
// (creator-line-spacing.test.js).
//
// Pins here:
//   - stride and pitch at the default: 2 tiles, 24px,
//     rows [2,4,6,8,10,12,14], capacity 7 by fit;
//   - geometry at 16px (a 19-row bitmap in the standing
//     24-row band: stride 2, capacity 7) and at 28px (a
//     34-row bitmap: a 3-tile band, stride 3, 36px
//     pitch, capacity 4 by fit), plus the in-between
//     heights (30-row and 42-row bands);
//   - the same geometry browser way, through the real
//     package rasterizer at the default and at explicit
//     16px and 28px settings;
//   - a compiled 7-row page whose every row lands inside
//     the visible canvas: ink in all seven bands, none
//     in the border ring or the bottom margin row;
//   - a 21-line song's draw-ahead schedule: every group
//     on time at seven rows a page, and in the packet
//     stream no row's sweep begins before that row's
//     draw has completed;
//   - a pip at the new stride: born sung in its band,
//     and the next line's touching band carries no sung
//     pixels before its own sweep.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const R = require('../creator-service/lib/cdgrender.js');

const SERVICE_DIR = path.join(__dirname, '..', 'creator-service');

// --- planPages geometry (stub rasterizers) ---------------

// A rasterizer whose word bitmaps are `height` rows tall
// (ink in the middle rows), 11px per character — the
// probe word 'M' sets planPages' line height.
function stubRaster(height) {
    return (word) => {
        const w = Math.max(1, String(word).length * 11);
        const rows = [];
        for (let y = 0; y < height; y++) {
            const row = new Uint8Array(w);
            if (y >= Math.floor(height / 3) && y < Math.ceil((2 * height) / 3)) row.fill(1);
            rows.push(row);
        }
        return { width: w, rows };
    };
}

function mkLines(n, step) {
    const lines = [];
    for (let i = 0; i < n; i++) {
        const start = 5 + i * step;
        lines.push({
            text: 'WORD' + i + ' ONE', start, end: start + 2,
            words: [
                { text: 'WORD' + i, start, end: start + 1 },
                { text: 'ONE', start: start + 1.2, end: start + 2 }
            ]
        });
    }
    return lines;
}

test('geometry: the default band strides at its own 2 tile rows — a 24px pitch, seven rows a page', () => {
    const pages = R.planPages(mkLines(15, 5), stubRaster(24), 6);
    assert.deepEqual(pages.map((p) => p.rows.length), [7, 7, 1], 'fifteen lines pack 7 + 7 + 1: capacity is the fit, capped at the SC count of seven');
    const rows = pages[0].rows.map((r) => r.row);
    assert.deepEqual(rows, [2, 4, 6, 8, 10, 12, 14], 'rows stride by the band itself, no separator tile');
    for (let i = 1; i < rows.length; i++) {
        assert.strictEqual((rows[i] - rows[i - 1]) * 12, 24, 'the pitch between rows ' + i + ' and ' + (i + 1) + ' is 24px, the Sound Choice pitch');
    }
    const last = rows[rows.length - 1];
    // The canvas is 16 tile rows tall starting at tile
    // row 1 (the module's CANVAS_ROW / CANVAS_H), so its
    // last tile row is 16 and the seventh band (tile rows
    // 14-15) ends one tile above it: the bottom margin
    // matches the one-tile margin the first row keeps at
    // the top.
    assert.strictEqual(last + 1, 15, 'the seventh band ends at tile row 15, one above the canvas\'s last tile row (16)');
});

test('geometry: a shorter bitmap keeps the standing band — 16px geometry (19-row bitmap, stride 2)', () => {
    const pages = R.planPages(mkLines(15, 5), stubRaster(19), 6);
    assert.deepEqual(pages.map((p) => p.rows.length), [7, 7, 1], 'a 19-row bitmap (16px at 1.2x) pages like the default: the band floor holds');
    assert.deepEqual(pages[0].rows.map((r) => r.row), [2, 4, 6, 8, 10, 12, 14], 'stride 2 tiles at 16px too');
    const tiny = R.planPages(mkLines(8, 5), stubRaster(12), 6);
    assert.deepEqual(tiny.map((p) => p.rows.length), [7, 1], 'even a 12-row bitmap cannot shrink the band: the pitch never goes below 24px');
});

test('geometry: taller bands stride at their own tile rows — 28px (34-row bitmap, stride 3, capacity by fit)', () => {
    const pages = R.planPages(mkLines(9, 5), stubRaster(34), 6);
    assert.deepEqual(pages.map((p) => p.rows.length), [4, 4, 1], 'a 34-row band fits four rows a page (a fifth band would end past the canvas\'s last tile row)');
    // v0.8.35 centres each page's block vertically: the
    // four-row pages below span 12 of the text area's 15
    // tile rows and drop one tile from the old top anchor
    // (rows 2,5,8,11 before centering); the three-row
    // 42px page spans 12 too and drops the same one tile.
    assert.deepEqual(pages[0].rows.map((r) => r.row), [3, 6, 9, 12], 'rows at a stride of 3 tiles: a 36px pitch, the band itself with no separator');
    const mid = R.planPages(mkLines(9, 5), stubRaster(30), 6);
    assert.deepEqual(mid.map((p) => p.rows.length), [4, 4, 1], 'a 30-row bitmap takes the same 3-tile band');
    assert.deepEqual(mid[0].rows.map((r) => r.row), [3, 6, 9, 12]);
    const tall = R.planPages(mkLines(9, 5), stubRaster(42), 6);
    assert.deepEqual(tall.map((p) => p.rows.length), [3, 3, 3], 'a 42-row band (4 tiles) fits three rows a page');
    assert.deepEqual(tall[0].rows.map((r) => r.row), [3, 7, 11], 'rows at a stride of 4 tiles');
});

// --- The same geometry, browser way ----------------------
// The editor page's real scripts (the v0.8.21 harness):
// PkgBuild's canvas rasterizer is the probe planPages
// reads, so these are the geometries a real package
// build produces at each setting.

function browserContext() {
    const canvases = [];
    class StubCanvas {
        constructor() { this.width = 0; this.height = 0; this.fontsUsed = []; canvases.push(this); }
        getContext() {
            const self = this;
            return {
                font: '', fillStyle: '', textBaseline: '', textAlign: '',
                clearRect() {}, fillRect() {},
                measureText(text) {
                    self.fontsUsed.push(this.font);
                    const m = /(\d+(?:\.\d+)?)px/.exec(this.font || '');
                    const size = m ? parseFloat(m[1]) : 16;
                    return { width: String(text).length * size * 0.55 };
                },
                fillText(text, x, y) {
                    self.fontsUsed.push(this.font);
                    const m = /(\d+(?:\.\d+)?)px/.exec(this.font || '');
                    const size = m ? parseFloat(m[1]) : 16;
                    const cw = size * 0.55;
                    if (!self._px) self._px = new Map();
                    const baseline = Math.round(self.height / 2 + size * 0.35);
                    for (let i = 0; i < String(text).length; i++) {
                        if (String(text)[i] === ' ') continue;
                        for (let yy = Math.max(0, baseline - Math.round(size * 0.7)); yy < Math.min(self.height, baseline); yy++) {
                            for (let xx = Math.round(x + i * cw); xx < Math.round(x + (i + 1) * cw) - 1; xx++) self._px.set(xx + ',' + yy, 1);
                        }
                    }
                },
                getImageData(x, y, w, h) {
                    const data = new Uint8ClampedArray(w * h * 4);
                    if (self._px) for (const key of self._px.keys()) {
                        const [px, py] = key.split(',').map(Number);
                        if (px >= x && px < x + w && py >= y && py < y + h) data[((py - y) * w + (px - x)) * 4 + 3] = 255;
                    }
                    return { data, width: w, height: h };
                }
            };
        }
    }
    const makeElement = () => ({
        style: {}, dataset: {}, children: [], textContent: '', innerHTML: '', value: '',
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
        appendChild(c) { this.children.push(c); return c; },
        addEventListener() {}, removeEventListener() {},
        querySelector: () => null, querySelectorAll: () => [],
        getBoundingClientRect: () => ({ width: 800, height: 200, left: 0, top: 0 }),
        getContext: () => null, focus() {}, click() {}
    });
    const documentStub = {
        createElement: (tag) => (tag === 'canvas' ? new StubCanvas() : makeElement()),
        querySelector: () => null, querySelectorAll: () => [],
        getElementById: () => null, addEventListener() {}, body: makeElement()
    };
    const sandbox = {
        console, setTimeout, clearTimeout, setInterval, clearInterval,
        URL, URLSearchParams, Blob: class {}, Promise, document: documentStub,
        location: { href: 'http://creator.test/creator/editor.html', search: '' },
        history: { replaceState() {} },
        addEventListener() {}, removeEventListener() {},
        fetch: () => Promise.reject(new Error('no network in tests')),
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        navigator: { userAgent: 'creator-sc-pitch-test' },
        Image: class { constructor() { return makeElement(); } }
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    return sandbox;
}

function loadEditorScripts(sandbox) {
    for (const rel of ['lib/cdgpackets.js', 'lib/cdgrender.js', 'public/pkgbuild.js']) {
        vm.runInContext(fs.readFileSync(path.join(SERVICE_DIR, rel), 'utf8'), sandbox, { filename: rel });
    }
}

test('browser way: the real rasterizer pages at the SC pitch at the default, and at 16px and 28px settings', () => {
    const sandbox = browserContext();
    loadEditorScripts(sandbox);
    const R2 = sandbox.CdgRender;
    const rast = (word) => sandbox.PkgBuild.rasterizeWordCanvas(word);

    // The v0.8.32 default (Tahoma 20, 24-row bitmaps).
    assert.strictEqual(rast('M').rows.length, 24, 'the default word canvas is 24 rows');
    const pages = R2.planPages(mkLines(9, 5), rast, 6);
    assert.deepEqual(pages.map((p) => p.rows.length), [7, 2], 'the default fits seven lines a page through the real rasterizer');
    assert.deepEqual(pages[0].rows.map((r) => r.row), [2, 4, 6, 8, 10, 12, 14], 'the default pitch is the band itself: 24px');

    // Explicit Arial 16: 19-row bitmaps in the standing
    // 24-row band — the same geometry.
    vm.runInContext('PkgBuild.setPackageFont({ family: "Arial", sizePx: 16 })', sandbox);
    assert.strictEqual(rast('M').rows.length, 19, 'explicit 16px rasterizes into 19 rows');
    const small = R2.planPages(mkLines(9, 5), rast, 6);
    assert.deepEqual(small.map((p) => p.rows.length), [7, 2], '16px pages like the default (the band floor)');
    assert.deepEqual(small[0].rows.map((r) => r.row), [2, 4, 6, 8, 10, 12, 14]);

    // Explicit Courier New 28: 34-row bitmaps — a 3-tile
    // band, stride 3, four a page by fit.
    vm.runInContext('PkgBuild.setPackageFont({ family: "Courier New", sizePx: 28 })', sandbox);
    assert.strictEqual(rast('M').rows.length, 34, 'explicit 28px rasterizes into 34 rows');
    const big = R2.planPages(mkLines(9, 5), rast, 6);
    assert.deepEqual(big.map((p) => p.rows.length), [4, 4, 1], '28px fits four lines a page by fit');
    assert.deepEqual(big[0].rows.map((r) => r.row), [3, 6, 9, 12], '28px strides at its own 3-tile band (36px), centred as a block (v0.8.35)');
});

// --- A compiled seven-row page stays inside the canvas ---

test('compiled frame: a full seven-row page paints inside the visible canvas, with the bottom margin row clear', () => {
    const lines = [];
    for (let i = 0; i < 7; i++) {
        const start = 3 + i * 3;
        lines.push({
            text: 'LINE ' + i, start, end: start + 2, unsung: 7, sung: 10,
            words: [
                { text: 'LINE', start, end: start + 1 },
                { text: 'N' + i, start: start + 1.2, end: start + 2 }
            ]
        });
    }
    const bytes = R.buildCdg({ lines, durationSec: 30, palette: R.buildPalette({}) });
    const f = R.renderFrameAt(bytes, 25);
    // Every band carries lyric ink once its line has sung.
    for (let k = 0; k < 7; k++) {
        const y0 = (2 + 2 * k) * 12;
        let ink = 0;
        for (let y = y0; y < y0 + 24; y++) for (let x = 0; x < f.width; x++) {
            if (f.pixels[y * f.width + x] === 7 || f.pixels[y * f.width + x] === 10) ink++;
        }
        assert.ok(ink > 0, 'display row ' + (k + 1) + ' of seven paints in its band (y ' + y0 + '..' + (y0 + 23) + ')');
    }
    // Nothing lyric-coloured anywhere outside the visible
    // canvas: not in the border ring, and not in the
    // one-tile margin row under the seventh band. (The
    // canvas starts at tile (1, 1) — x 6, y 12 — and spans
    // the module's CANVAS_W x CANVAS_H.)
    let outside = 0;
    for (let y = 0; y < f.height; y++) for (let x = 0; x < f.width; x++) {
        const inCanvas = x >= 6 && x < 6 + R.CANVAS_W && y >= 12 && y < 12 + R.CANVAS_H;
        if (!inCanvas && (f.pixels[y * f.width + x] === 7 || f.pixels[y * f.width + x] === 10)) outside++;
    }
    assert.strictEqual(outside, 0, 'no lyric pixels in the border ring or below the canvas: seven rows fit with the margin to spare');
});

// --- Draw-ahead scheduling at seven rows a page ----------

// The densest single-word line the default-size geometry
// admits (every tile inked), reused from the package
// tests: 92 tiles per row.
function denseRaster(text) {
    const width = Math.min(288, String(text || '').length * 12);
    const rows = [];
    for (let y = 0; y < 24; y++) {
        const row = new Uint8Array(width);
        if (y >= 4 && y <= 19) row.fill(1);
        rows.push(row);
    }
    return { width, rows };
}

function packetSlots(cdg) {
    const out = [];
    for (let i = 0; i < cdg.length / 24; i++) {
        const o = i * 24;
        if (cdg[o] !== 0x09) { out.push(null); continue; }
        out.push({ inst: cdg[o + 1] & 0x3F, row: cdg[o + 6] & 0x1F });
    }
    return out;
}

test('long song: 21 dense lines over three seven-row pages all draw ahead on time, no sweep inside a draw', () => {
    const lines = [];
    for (let i = 0; i < 21; i++) {
        const start = 3 + i * 2;
        lines.push({
            text: 'X'.repeat(23), start, end: start + 1.5, unsung: 7, sung: 10,
            words: [{ text: 'X'.repeat(23), start, end: start + 1.5 }]
        });
    }
    const report = {};
    const bytes = R.buildCdg({ lines, durationSec: 48, palette: R.buildPalette({}), rasterizeWord: denseRaster, spacePx: 0, report });
    assert.deepEqual(report.pageRows, [7, 7, 7], 'the song packs into three full seven-row pages');
    report.pageLineSlips.forEach((slips, p) => {
        slips.forEach((s, g) => assert.ok(s <= 0, 'page ' + (p + 1) + ' group ' + (g + 1) + ' draws ahead on time (slip ' + s + ')'));
    });

    // In the packet stream itself: within each page's own
    // span (its preset to the next page's), every display
    // row's draw packets all land before that row's first
    // sweep packet — a sweep never queues inside or ahead
    // of its own row's draw burst, even with seven rows
    // sharing the page and the bands touching.
    const slots = packetSlots(bytes);
    const presets = [];
    slots.forEach((s, i) => { if (s && s.inst === 1) presets.push(i); });
    assert.strictEqual(presets.length, 4, 'the stream init plus one preset per page');
    for (let p = 0; p < 3; p++) {
        const from = presets[p + 1];
        const to = p + 2 < presets.length ? presets[p + 2] : slots.length;
        for (let k = 0; k < 7; k++) {
            const rows = [2 + 2 * k, 3 + 2 * k];
            let lastDraw = -1, firstSweep = -1;
            for (let i = from; i < to; i++) {
                const s = slots[i];
                if (!s || rows.indexOf(s.row) < 0) continue;
                if (s.inst === 6) lastDraw = i;
                if (s.inst === 38 && firstSweep < 0) firstSweep = i;
            }
            assert.ok(lastDraw >= from, 'page ' + (p + 1) + ' row ' + (k + 1) + ' draws in its page span');
            assert.ok(firstSweep > lastDraw, 'page ' + (p + 1) + ' row ' + (k + 1) + ': the first sweep follows the completed draw');
            const lineStart = 3 + (p * 7 + k) * 2;
            assert.ok(firstSweep >= Math.round(lineStart * R.PACKETS_PER_SECOND) - 2,
                'page ' + (p + 1) + ' row ' + (k + 1) + ': no sweep fires before its word starts');
        }
    }
});

// --- Pips at the new stride -------------------------------

test('pips: at stride 2 a pip is born sung in its band and the touching band below stays clean', () => {
    const session = { lines: [
        { text: 'HOLD - ON', singer: 'both', words: [
            { text: 'HOLD', start: 3, end: 4 }, { text: '-', start: 4, end: 5 }, { text: 'ON', start: 5, end: 6 }] },
        { text: 'NEXT LINE', singer: 'both', words: [
            { text: 'NEXT', start: 9, end: 10 }, { text: 'LINE', start: 10, end: 11 }] }
    ] };
    const lines = R.sessionToRenderLines(session, 16);
    const pages = R.planPages(lines);
    assert.strictEqual(pages.length, 1, 'both lines share the page');
    assert.deepEqual(pages[0].rows.map((r) => r.row), [7, 9], 'the pip line and its follower sit in touching bands (tile rows 7 and 9, centred as a two-row block since v0.8.35)');
    const row = pages[0].rows[0];
    const span = row.laid.spans.find((s) => s.pip);
    assert.ok(span, 'the dash planned as a pip');
    const offsetTiles = Math.max(0, Math.floor((R.CANVAS_W - row.laid.width) / 2 / 6));
    const rect = {
        x0: (1 + offsetTiles) * 6 + span.x0, x1: (1 + offsetTiles) * 6 + span.x1,
        y0: row.row * 12 + 6, y1: row.row * 12 + 18
    };
    const bytes = R.buildCdg({ lines, durationSec: 16, palette: R.buildPalette({ bgHex: '#111111', titleHex: '#ffffff' }) });
    const countIn = (t, idx, y0, y1) => {
        const f = R.renderFrameAt(bytes, t);
        let n = 0;
        for (let y = y0; y < y1; y++) for (let x = 0; x < f.width; x++) if (f.pixels[y * f.width + x] === idx) n++;
        return n;
    };
    const rectCount = (t, idx) => {
        const f = R.renderFrameAt(bytes, t);
        let n = 0;
        for (let y = rect.y0; y < rect.y1; y++) for (let x = rect.x0; x < rect.x1; x++) if (f.pixels[y * f.width + x] === idx) n++;
        return n;
    };
    // Sample instants are authored + TIMING_SHIFT_S (the
    // v0.8.37 package timeline). Drawn ahead of its
    // authored 3s line start, the pip is born sung at
    // authored 2s — cap-height, in its own band, before
    // any sweep.
    const S = R.TIMING_SHIFT_S;
    assert.strictEqual(rectCount(2 + S, 10), (rect.x1 - rect.x0) * (rect.y1 - rect.y0), 'the pip block is solid sung colour before its window, at the new stride');
    // The follower's band (tile rows 9-10, y 108..131)
    // touches the pip's band; drawn ahead of its
    // authored 9s start it holds unsung glyphs at
    // authored 8s and NO sung pixels — the pip's draw
    // and disappearance never leaked across the shared
    // edge.
    assert.ok(countIn(8 + S, 7, 108, 132) > 0, 'the next line is drawn in the touching band below');
    assert.strictEqual(countIn(8 + S, 10, 108, 132), 0, 'no sung pixels leaked into the touching band: adjacent draws stay in their own bands');
});
