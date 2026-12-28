// Creator v0.8.31: package-wide font controls.
// Creator v0.8.32: the default font is Tahoma 20.
// Creator v0.8.33: the word canvas height is 1.2x the font
// size (was 1.5x) and the baseline sits at the canvas's
// true middle; the tighter geometry is pinned in
// creator-line-spacing.test.js.
// Creator v0.8.34: planPages strides rows at the band
// itself (24px pitch at the standard height, up to seven
// rows per page); the geometry pins below follow, and the
// full pin set lives in creator-sc-pitch.test.js.
//
// Bruce, Dec 22, 2026: a dropdown of CDG-compatible font
// styles and a size box — not per line, one font and one
// size for the whole package. The setting lives on the
// job's saved title card (lib/package.js validates it) and
// drives PkgBuild's shared canvas rasterizer, so the
// lyrics, the baked-in title card, the Sync Editor preview
// and the character guide all follow it. In v0.8.31 the
// default was Arial 16, the font the rasterizer hard-coded
// before the setting existed; v0.8.32 makes Tahoma 20 the
// default (the Sound Choice lyric look, measured against
// Bruce's reference disc), and only a job with an explicit
// font saved is untouched by the change.
//
// Pins here:
//   - the card validation (defaults, keep, clamp, reject)
//     and the family list's twin agreement between
//     lib/package.js and public/pkgbuild.js;
//   - the renderer's page geometry (stride and page
//     capacity follow the word height: the band itself is
//     the stride at every height since v0.8.34);
//   - browser way (the v0.8.21 style): at the v0.8.32
//     default the rasterizer uses the Tahoma 20 font string
//     and a 24px canvas (20px at 1.2x since v0.8.33); with
//     Arial 16 set explicitly (the v0.8.31 default) the
//     rasterizer keeps exactly the old font string, while
//     the canvas geometry follows the global v0.8.33
//     derivation (19 rows at 16px), so a compile is no
//     longer byte-identical to the frozen v0.8.30
//     rasterizer — what survives is the ink: same widths,
//     same glyph pixels, same page geometry, same stream
//     length, with the lettering seated one row higher in
//     its band; at a non-default font the rasterization
//     measurably differs and the character limit
//     re-measures smaller;
//   - the Sync Editor wiring, driven through the page's
//     real load and handlers against a stub api: the
//     controls open on the job's saved font, a change
//     applies to the shared rasterizer at once, and Save
//     writes the font to the card after the timings.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const R = require('../creator-service/lib/cdgrender.js');
const { validateCard, PACKAGE_FONT_FAMILIES, PACKAGE_FONT_DEFAULT } = require('../creator-service/lib/package.js');

const SERVICE_DIR = path.join(__dirname, '..', 'creator-service');
const EDITOR_HTML = fs.readFileSync(path.join(SERVICE_DIR, 'public', 'editor.html'), 'utf8');
const TITLECARD_HTML = fs.readFileSync(path.join(SERVICE_DIR, 'public', 'titlecard.html'), 'utf8');

const SPEC_FAMILIES = ['Arial', 'Arial Black', 'Verdana', 'Tahoma', 'Trebuchet MS', 'Impact', 'Courier New'];

// --- Card validation -------------------------------------------

test('card validation: the package font defaults to Tahoma 20 and is kept, clamped and rejected sanely', () => {
    assert.deepEqual(PACKAGE_FONT_FAMILIES, SPEC_FAMILIES, 'the server family list is the spec list');
    assert.deepEqual(PACKAGE_FONT_DEFAULT, { family: 'Tahoma', sizePx: 20 }, 'the default is Tahoma 20 (v0.8.32)');
    const blank = validateCard({});
    assert.strictEqual(blank.fontFamily, 'Tahoma', 'a card with no font saved defaults the family');
    assert.strictEqual(blank.fontSizePx, 20, 'a card with no font saved defaults the size');
    const kept = validateCard({ fontFamily: 'Impact', fontSizePx: 22 });
    assert.strictEqual(kept.fontFamily, 'Impact', 'a listed family is kept');
    assert.strictEqual(kept.fontSizePx, 22, 'an in-range size is kept');
    assert.strictEqual(validateCard({ fontFamily: 'Comic Sans MS' }).fontFamily, 'Tahoma', 'an unlisted family falls back to the default');
    assert.strictEqual(validateCard({ fontSizePx: 99 }).fontSizePx, 28, 'the size clamps to 28');
    assert.strictEqual(validateCard({ fontSizePx: 4 }).fontSizePx, 10, 'the size clamps to 10');
    assert.strictEqual(validateCard({ fontSizePx: 'big' }).fontSizePx, 20, 'a non-numeric size falls back to the default');
    const based = validateCard({}, { fontFamily: 'Verdana', fontSizePx: 20 });
    assert.strictEqual(based.fontFamily, 'Verdana', 'a base card font carries through validation');
    assert.strictEqual(based.fontSizePx, 20, 'a base card size carries through validation');
});

// --- Renderer geometry -----------------------------------------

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

// A rasterizer with 42px word bitmaps (a 28px package
// font's canvas height): 12px per character, glyphs in the
// middle band.
function tallRasterizer(word) {
    const w = Math.max(1, String(word).length * 12);
    const rows = [];
    for (let y = 0; y < 42; y++) {
        const row = new Uint8Array(w);
        if (y >= 8 && y < 34) row.fill(1);
        rows.push(row);
    }
    return { width: w, rows };
}

test('renderer geometry: the standard line height strides at the band itself and fits seven rows', () => {
    const pages = R.planPages(mkLines(6, 5));
    assert.deepEqual(pages.map((p) => p.rows.length), [6], 'six one-row lines share one page (seven fit, v0.8.34)');
    assert.deepEqual(pages[0].rows.map((r) => r.row), [3, 5, 7, 9, 11, 13], 'rows at a stride of 2 tiles: the 24px band itself, no separator row — centred as a six-row block since v0.8.35 (one tile of slack each side)');
});

test('renderer geometry: a tall package font widens the stride and fits fewer lines per page', () => {
    const pages = R.planPages(mkLines(6, 5), tallRasterizer, 6);
    assert.deepEqual(pages.map((p) => p.rows.length), [3, 3], 'a 42px line fits three rows to a page');
    assert.deepEqual(pages[0].rows.map((r) => r.row), [3, 7, 11], 'rows at a stride of 4 tiles (the 42px band\'s own tile rows, no gap), centred as a block since v0.8.35');
    // And the tall compile paints all three bands: the
    // third line's band (tile rows 11-14, y 132+) carries
    // glyphs once its group has drawn.
    const bytes = R.buildCdg({ lines: mkLines(3, 5), durationSec: 30, palette: R.buildPalette({}), rasterizeWord: tallRasterizer, spacePx: 6 });
    // Sampled at authored 12s: on the package timeline
    // (v0.8.37) that is 12 + TIMING_SHIFT_S.
    const f = R.renderFrameAt(bytes, 12 + R.TIMING_SHIFT_S);
    let low = 0;
    for (let y = 132; y < 216; y++) for (let x = 0; x < 300; x++) if (f.pixels[y * 300 + x] === 7 || f.pixels[y * 300 + x] === 10) low++;
    assert.ok(low > 0, 'the third tall line paints in its own low band');
});

// --- Browser way -------------------------------------------------
// The editor page's scripts in a vm, with a canvas stub
// whose metrics are font-aware (each family has its own
// per-character factor, the size scales it), so the
// rasterizer's font string, canvas height and cache keying
// run for real against measurably different faces — the
// v0.8.25 measured-advances pattern, generalized.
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
    sandbox.location = { search: '?job=package-font-test', href: 'http://localhost/', reload: () => {} };
    sandbox.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
    sandbox.fetch = () => new Promise(() => {});
    sandbox.requestAnimationFrame = () => 0;
    sandbox.cancelAnimationFrame = () => {};
    sandbox.setTimeout = setTimeout;
    sandbox.clearTimeout = clearTimeout;
    sandbox.URL = URL;
    sandbox.URLSearchParams = URLSearchParams;
    sandbox.Image = class { constructor() { return makeElement(); } };
    sandbox.navigator = { userAgent: 'creator-package-font-test' };
    sandbox.addEventListener = () => {};
    sandbox.removeEventListener = () => {};
    vm.createContext(sandbox);
    return sandbox;
}

function loadEditorScripts(sandbox) {
    for (const src of pageScripts('editor.html')) {
        vm.runInContext(fs.readFileSync(servedFile(src), 'utf8'), sandbox, { filename: src });
    }
}

const SESSION = { lines: [
    { text: '- - - -', singer: 'both', words: [] },
    { text: 'Hello world again', singer: 'singer1', words: [
        { text: 'Hello', start: 6, end: 6.5 }, { text: 'world', start: 6.6, end: 7.1 }, { text: 'again', start: 7.2, end: 8 }] },
    { text: 'Second line here', singer: 'both', words: [
        { text: 'Second', start: 9, end: 9.5 }, { text: 'line', start: 9.6, end: 10 }, { text: 'here', start: 10.1, end: 10.8 }] }
] };

// A frozen copy of the v0.8.30 rasterizer (the hard-coded
// font string, the 24px canvas, the y=13 baseline), run
// over the same stub document: the geometry reference for
// a job with Arial 16 saved explicitly. Up to v0.8.32 an
// explicit Arial 16 compile was byte-identical to this;
// v0.8.33 tightens the canvas derivation globally, so the
// test below pins what survives instead (the font string,
// the ink, the page geometry, the stream length).
function frozenRasterizer(doc) {
    const cache = new Map();
    return function (word) {
        if (cache.has(word)) return cache.get(word);
        const font = 'bold 16px Arial, Helvetica, sans-serif';
        const meas = doc.createElement('canvas').getContext('2d');
        meas.font = font;
        const width = Math.max(1, Math.ceil(meas.measureText(String(word || '')).width));
        const c = doc.createElement('canvas');
        c.width = width; c.height = 24;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.font = font;
        ctx.textBaseline = 'middle';
        ctx.fillStyle = '#fff';
        ctx.fillText(String(word || ''), 0, 13);
        const data = ctx.getImageData(0, 0, width, 24).data;
        const rows = [];
        for (let y = 0; y < 24; y++) {
            const row = new Uint8Array(width);
            for (let x = 0; x < width; x++) if (data[(y * width + x) * 4 + 3] > 100) row[x] = 1;
            rows.push(row);
        }
        const out = { width, rows };
        cache.set(word, out);
        return out;
    };
}

test('browser way: the family lists agree, the default is Tahoma 20, and explicit Arial 16 keeps its font string under the v0.8.33 geometry', () => {
    const canvases = [];
    const sandbox = browserContext(canvases);
    loadEditorScripts(sandbox);
    assert.deepEqual(Array.from(sandbox.PkgBuild.FONT_FAMILIES), SPEC_FAMILIES, 'the browser family list is the spec list');
    assert.deepEqual(Array.from(sandbox.PkgBuild.FONT_FAMILIES), PACKAGE_FONT_FAMILIES, 'the browser and server family lists agree (the twin pin)');
    assert.deepEqual(JSON.parse(JSON.stringify(sandbox.PkgBuild.getPackageFont())), { family: 'Tahoma', sizePx: 20 },
        'the rasterizer starts on the v0.8.32 default font');

    const word = vm.runInContext('PkgBuild.rasterizeWordCanvas("HELLO")', sandbox);
    assert.strictEqual(word.rows.length, 24, 'the default word canvas is 24px tall (20px at 1.2x, v0.8.33)');
    const used = new Set();
    for (const cv of canvases) for (const f of cv.fontsUsed) used.add(f);
    assert.deepEqual([...used], ['bold 20px "Tahoma", Arial, Helvetica, sans-serif'],
        'the only font string used at the default is the Tahoma 20 string');

    // An explicit setting keeps its font string exactly:
    // Arial 16 was the v0.8.31 default, so a job that saved
    // it (or picks it now) renders with the exact v0.8.30
    // string. The canvas geometry is global, though:
    // v0.8.33 derives 19 rows at 16px (was 24) with the
    // baseline at the true middle, so the compile is no
    // longer byte-identical to the frozen v0.8.30
    // rasterizer. What the tightening must not touch is
    // the ink itself: same word widths, same glyph pixel
    // count per word (nothing clipped), same page geometry
    // (a 19-row bitmap still pages at the standard stride,
    // centred in the 24-row band), same stream length.
    // The session carries no dash words: a "-" word is a
    // pip now (v0.8.32), a rendering change of its own,
    // pinned in creator-sc-style.test.js.
    vm.runInContext('PkgBuild.setPackageFont({ family: "Arial", sizePx: 16 })', sandbox);
    const world = vm.runInContext('PkgBuild.rasterizeWordCanvas("WORLD")', sandbox);
    assert.strictEqual(world.rows.length, 19, 'explicit Arial 16 rasterizes into 19 rows under the 1.2x derivation');
    const usedAfter = new Set();
    for (const cv of canvases) for (const f of cv.fontsUsed) usedAfter.add(f);
    assert.ok(usedAfter.has('bold 16px Arial, Helvetica, sans-serif'),
        'explicit Arial 16 uses the exact v0.8.30 font string');
    const frozen = frozenRasterizer(sandbox.document);
    const frozenWorld = frozen('WORLD');
    assert.strictEqual(world.width, frozenWorld.width, 'the word width is unchanged by the tighter canvas');
    const inkOf = (bmp) => bmp.rows.reduce((n, row) => n + row.reduce((a, v) => a + v, 0), 0);
    assert.strictEqual(inkOf(world), inkOf(frozenWorld), 'no glyph ink is lost to the tighter canvas (nothing clipped)');
    const lines = R.sessionToRenderLines({ lines: SESSION.lines.slice(1) }, 30);
    const palette = R.buildPalette({ bgHex: '#102030', titleHex: '#ffffff' });
    const tiles = R.composeTitleTiles({ card: { artist: 'Test Artist', title: 'Test Title', extraLine: '' }, rasterizeWord: frozen, spacePx: 6 });
    sandbox.__lines = lines;
    sandbox.__palette = palette;
    sandbox.__tiles = tiles;
    const bytesNew = Uint8Array.from(vm.runInContext(
        'Array.from(PkgBuild.compileLines({ lines: __lines, durationSec: 30, palette: __palette, titleTiles: __tiles }))', sandbox));
    const bytesOld = R.buildCdg({ lines, durationSec: 30, palette, titleTiles: tiles, rasterizeWord: frozen, spacePx: 6 });
    assert.ok(!Buffer.from(bytesNew).equals(Buffer.from(bytesOld)),
        'the v0.8.33 geometry moves the lettering, so the bytes differ from the v0.8.30 rasterizer compile on purpose');
    assert.strictEqual(bytesNew.length, bytesOld.length,
        'the tighter canvas changes no packet counts: same pages, same tiles, same sweeps');
});

test('browser way: a non-default font rasterizes measurably differently and the character limit re-measures', () => {
    const sandbox = browserContext([]);
    loadEditorScripts(sandbox);
    const base = vm.runInContext('PkgBuild.rasterizeWordCanvas("HELLO")', sandbox);
    const baseLimit = vm.runInContext('CdgRender.lineCharLimit(PkgBuild.rasterizeWordCanvas)', sandbox);
    assert.strictEqual(baseLimit, 25, 'the guide at the Tahoma 20 default under the stub metrics (11px average characters)');

    vm.runInContext('PkgBuild.setPackageFont({ family: "Courier New", sizePx: 20 })', sandbox);
    const changed = vm.runInContext('PkgBuild.rasterizeWordCanvas("HELLO")', sandbox);
    assert.strictEqual(changed.rows.length, 24, 'the word canvas height follows the size (20px -> 24px at 1.2x, v0.8.33)');
    assert.notStrictEqual(changed.width, base.width, 'the word width differs from the Tahoma 20 baseline');
    assert.strictEqual(changed.width, 60, 'Courier New at 20px measures 12px per character under the stub metrics');
    assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(PkgBuild.getPackageFont())', sandbox)),
        { family: 'Courier New', sizePx: 20 }, 'the applied font reads back');

    vm.runInContext('PkgBuild.setPackageFont({ family: "Courier New", sizePx: 28 })', sandbox);
    const bigLimit = vm.runInContext('CdgRender.lineCharLimit(PkgBuild.rasterizeWordCanvas)', sandbox);
    assert.strictEqual(bigLimit, 16, 'the guide re-measures at the bigger font (17px average characters)');
    assert.ok(bigLimit < baseLimit, 'the bigger font fits fewer characters per row');

    assert.deepEqual(JSON.parse(vm.runInContext(
        'JSON.stringify(PkgBuild.setPackageFont({ family: "Bogus", sizePx: 99 }))', sandbox)),
        { family: 'Tahoma', sizePx: 28 }, 'an unlisted family falls back and the size clamps, in the browser sanitizer too');
});

// --- Editor wiring, driven through the real page -----------------

test('the page wiring: the font controls sit beside the preview in the editor and on the title card page', () => {
    const previewAt = EDITOR_HTML.indexOf('id="preview"');
    const fontAt = EDITOR_HTML.indexOf('id="fontFamilySel"');
    assert.ok(fontAt > -1 && fontAt < previewAt, 'the font dropdown sits beside (just above) the preview canvas');
    assert.ok(EDITOR_HTML.includes('id="fontSizeInput" type="number" min="10" max="28" step="1"'), 'the size box carries the 10 to 28 bounds');
    assert.ok(TITLECARD_HTML.includes('id="tcFontFamily"'), 'the title card page carries the font dropdown');
    assert.ok(TITLECARD_HTML.includes('id="tcFontSize"'), 'the title card page carries the size box');
});

test('sync editor, browser way: controls open on the saved font, a change applies at once, Save writes it to the card', async () => {
    const sandbox = browserContext([]);
    sandbox.devicePixelRatio = 1;
    const waveHandlers = {};
    const waveEl = {
        clientWidth: 1120, clientHeight: 80, width: 0, height: 0, style: {},
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 1120, height: 80 }),
        getContext: () => makeElement(),
        setPointerCapture: () => {},
        addEventListener: (type, fn) => { (waveHandlers[type] = waveHandlers[type] || []).push(fn); },
        removeEventListener: () => {}
    };
    const audioEl = () => ({
        duration: 0, currentTime: 0, paused: true, src: '', playbackRate: 1, volume: 1,
        addEventListener: () => {}, removeEventListener: () => {}, play: () => {}, pause: () => {}
    });
    const fontSelEl = {
        value: '', options: [], style: {}, _h: {},
        appendChild(opt) { this.options.push(opt); },
        addEventListener(type, fn) { this._h[type] = fn; }
    };
    const fontSizeEl = { value: '', style: {}, _h: {}, addEventListener(type, fn) { this._h[type] = fn; } };
    const saveBtnEl = { style: {} };
    const elements = new Map();
    sandbox.document.getElementById = (id) => {
        if (!elements.has(id)) {
            elements.set(id, id === 'wave' ? waveEl
                : (id === 'instAudio' || id === 'vocAudio') ? audioEl()
                : id === 'fontFamilySel' ? fontSelEl
                : id === 'fontSizeInput' ? fontSizeEl
                : id === 'fontNote' ? { textContent: '', style: {} }
                : id === 'saveBtn' ? saveBtnEl
                : id === 'saveNote' ? { textContent: '', style: {} }
                : id === 'preview' ? { getContext: () => ({ createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }), putImageData: () => {} }), style: {} }
                : makeElement());
        }
        return elements.get(id);
    };
    const srcs = pageScripts('editor.html');
    for (const src of srcs) {
        if (src === 'editor.js') continue;
        vm.runInContext(fs.readFileSync(servedFile(src), 'utf8'), sandbox, { filename: src });
    }
    const E = sandbox.CreatorEditor;
    const raw = sandbox.KaraokeCreator.createWordSession('HELLO WORLD AGAIN\nSECOND LINE HERE');
    const built = E.normalizeSession(raw);
    built.lines[0].words.forEach((w, i) => { w.start = 6 + i; w.end = 7 + i; });
    built.lines[1].words.forEach((w, i) => { w.start = 10 + i; w.end = 11 + i; });
    const timings = JSON.parse(JSON.stringify(built));
    const fixtureCard = {
        artist: 'Test', title: 'Font Song', extraLine: '', bgColour: '#102030', textColour: '#ffffff',
        logoX: 96, logoY: 8, logoWidth: 96, useLogo: false, fontFamily: 'Verdana', fontSizePx: 20
    };
    const calls = [];
    sandbox.fetch = (url, opts) => {
        const u = String(url);
        const method = (opts && opts.method) || 'GET';
        calls.push({ url: u, method, body: opts && opts.body ? JSON.parse(opts.body) : null });
        let payload;
        if (u.includes('/waveform')) payload = { peaks: [], duration: 224 };
        else if (u.includes('/titlecard')) payload = method === 'PUT' ? { card: fixtureCard } : { card: fixtureCard };
        else if (u.includes('/timings')) payload = { dropped: 0 };
        else payload = {
            job: { artist: 'Test', title: 'Font Song', files: {} },
            draft: null, timings, restoreLabel: 'Restore', hasStems: false, draftSource: 'test'
        };
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
    };
    vm.runInContext(fs.readFileSync(servedFile('editor.js'), 'utf8'), sandbox, { filename: 'editor.js' });
    for (let i = 0; i < 300; i++) {
        await new Promise((r) => setImmediate(r));
        if (vm.runInContext('session !== null && previewCard !== null', sandbox)) break;
    }
    assert.ok(vm.runInContext('previewCard !== null', sandbox), 'the page load() completed and the card render loaded');

    // The controls open on the job's saved font, and the
    // shared rasterizer carries it.
    assert.strictEqual(fontSelEl.value, 'Verdana', 'the dropdown opens on the saved family');
    assert.strictEqual(fontSizeEl.value, '20', 'the size box opens on the saved size');
    assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(PkgBuild.getPackageFont())', sandbox)),
        { family: 'Verdana', sizePx: 20 }, 'the saved font is applied to the shared rasterizer');
    assert.strictEqual(vm.runInContext('fontDirty', sandbox), false, 'nothing is dirty before Bruce touches the controls');

    // A change applies at once and marks the font dirty.
    fontSelEl.value = 'Impact';
    fontSizeEl.value = '22';
    fontSelEl._h.change();
    assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(PkgBuild.getPackageFont())', sandbox)),
        { family: 'Impact', sizePx: 22 }, 'the change applies to the shared rasterizer immediately');
    assert.strictEqual(vm.runInContext('fontDirty', sandbox), true, 'the change marks the package font dirty');

    // Save writes the timings first, then the font to the
    // card, and clears the flag.
    calls.length = 0;
    await saveBtnEl.onclick();
    const timingsPut = calls.findIndex((c) => c.method === 'PUT' && c.url.includes('/timings'));
    const cardPut = calls.findIndex((c) => c.method === 'PUT' && c.url.includes('/titlecard'));
    assert.ok(timingsPut > -1, 'Save wrote the timings');
    assert.ok(cardPut > timingsPut, 'Save wrote the card after the timings');
    assert.strictEqual(calls[cardPut].body.card.fontFamily, 'Impact', 'the saved card carries the new family');
    assert.strictEqual(calls[cardPut].body.card.fontSizePx, 22, 'the saved card carries the new size');
    assert.strictEqual(calls[cardPut].body.card.bgColour, '#102030', 'the rest of the card survives the read-modify-write');
    assert.strictEqual(vm.runInContext('fontDirty', sandbox), false, 'the dirty flag clears after the save');
});
