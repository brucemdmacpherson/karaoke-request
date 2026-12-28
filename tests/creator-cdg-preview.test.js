// Creator v0.8.30: the Sync Editor's CDG-true preview.
//
// Bruce, Dec 22, 2026: "in the creator, I really think I
// want the preview in the sync editor to reflect what the
// actual CDG file will look like, that way I can space the
// lines the way I want." The old preview painted the current
// line only, as DOM word spans in a reference colour scheme,
// with CSS spacing — one line, no screen grouping, no
// wrapping, no real colours or sweep.
//
// The replacement has no layout of its own: the live session
// compiles through the package build's own assembly
// (PkgBuild.compileLines over CdgRender.buildCdg) and
// CdgRender's frame player decodes those exact bytes to the
// frame at the playhead. These tests pin the agreement that
// makes the preview trustworthy: for a fixture session
// (count-in, a line long enough to wrap, both duet pairs, a
// second page), the frame player's screen at any second is
// pixel-for-pixel the screen the PLAYER's own decoder
// (public/player/lib/cdg.js — the code that plays compiled
// packages back) produces from the same bytes. The second
// half drives the same agreement the browser way, in the
// v0.8.21 style: the editor page's real scripts evaluated
// as browser globals in a vm, compiling through the real
// PkgBuild assembly and its canvas rasterizer.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const R = require('../creator-service/lib/cdgrender.js');
const CdgDecoder = require('../public/player/lib/cdg.js');

const SERVICE_DIR = path.join(__dirname, '..', 'creator-service');
const PKGBUILD_JS = fs.readFileSync(path.join(SERVICE_DIR, 'public', 'pkgbuild.js'), 'utf8');

// The fixture: a count-in (its window derives from the
// first sung line: dashes at 2, 3, 4, 5), three lines
// long enough to wrap onto a second row each (singer1,
// singer2, singer1) filling the first page's seven rows
// (v0.8.34), and a "both" line on the second page.
const SESSION = { lines: [
    { text: '- - - -', singer: 'both', words: [] },
    { text: 'Hello world again this is a longer line to wrap around', singer: 'singer1', words: [
        { text: 'Hello', start: 6, end: 6.5 }, { text: 'world', start: 6.6, end: 7.1 }, { text: 'again', start: 7.2, end: 7.6 },
        { text: 'this', start: 7.7, end: 8 }, { text: 'is', start: 8.1, end: 8.3 }, { text: 'a', start: 8.4, end: 8.5 },
        { text: 'longer', start: 8.6, end: 9.1 }, { text: 'line', start: 9.2, end: 9.6 }, { text: 'to', start: 9.7, end: 9.9 },
        { text: 'wrap', start: 10, end: 10.4 }, { text: 'around', start: 10.5, end: 11.2 }] },
    { text: 'Second line here with enough words to wrap as well', singer: 'singer2', words: [
        { text: 'Second', start: 12, end: 12.2 }, { text: 'line', start: 12.25, end: 12.45 }, { text: 'here', start: 12.5, end: 12.7 },
        { text: 'with', start: 12.75, end: 12.9 }, { text: 'enough', start: 12.95, end: 13.15 }, { text: 'words', start: 13.2, end: 13.4 },
        { text: 'to', start: 13.45, end: 13.55 }, { text: 'wrap', start: 13.6, end: 13.8 }, { text: 'as', start: 13.85, end: 13.95 },
        { text: 'well', start: 14, end: 14.2 }] },
    { text: 'One more line before the final one sings out', singer: 'singer1', words: [
        { text: 'One', start: 14.5, end: 14.65 }, { text: 'more', start: 14.7, end: 14.85 }, { text: 'line', start: 14.9, end: 15.05 },
        { text: 'before', start: 15.1, end: 15.3 }, { text: 'the', start: 15.35, end: 15.45 }, { text: 'final', start: 15.5, end: 15.7 },
        { text: 'one', start: 15.75, end: 15.85 }, { text: 'sings', start: 15.9, end: 16.05 }, { text: 'out', start: 16.1, end: 16.25 }] },
    { text: 'Final line now', singer: 'both', words: [
        { text: 'Final', start: 17, end: 17.5 }, { text: 'line', start: 17.6, end: 18 }, { text: 'now', start: 18.1, end: 18.8 }] }
] };
const DURATION = 30;
const TIMES = [0, 0.5, 1, 2.35, 2.5, 4, 5.9, 6.25, 7, 9.5, 11.3, 12.3, 13.9, 14.5, 16.8, 18.5, 29.9];

function compileNode() {
    const lines = R.sessionToRenderLines(SESSION, DURATION);
    const palette = R.buildPalette({ bgHex: '#102030', titleHex: '#ffffff' });
    const titleTiles = R.composeTitleTiles({ card: { artist: 'Test Artist', title: 'Test Title', extraLine: '' }, spacePx: 6 });
    return R.buildCdg({ lines, durationSec: DURATION, palette, titleTiles, spacePx: 6 });
}

// The reference screen: the player's own decoder fed the
// same bytes up to the packet slot t falls in — the exact
// convention the frame player uses.
function referenceFrame(bytes, t) {
    const dec = CdgDecoder.createDecoder();
    dec.processRange(bytes, 0, Math.floor(t * R.PACKETS_PER_SECOND));
    return dec;
}

function assertAgreement(bytes, t) {
    const f = R.renderFrameAt(bytes, t);
    const dec = referenceFrame(bytes, t);
    assert.ok(Buffer.from(f.pixels).equals(Buffer.from(dec.pixels)),
        'frame pixels at ' + t + 's match the player decoder on the same bytes');
    assert.deepEqual(f.palette, dec.palette, 'frame palette at ' + t + 's matches the player decoder');
    return f;
}

function frameCounts(frame) {
    const counts = {};
    for (const v of frame.pixels) counts[v] = (counts[v] || 0) + 1;
    return counts;
}

function bandCounts(frame, y0, y1) {
    const counts = {};
    for (let y = y0; y < y1; y++) {
        for (let x = 0; x < frame.width; x++) {
            const v = frame.pixels[y * frame.width + x];
            counts[v] = (counts[v] || 0) + 1;
        }
    }
    return counts;
}

test('frame player: the preview frame is the compiled file, decoded exactly as the player decodes it', () => {
    const bytes = compileNode();
    assert.ok(bytes.length > 0 && bytes.length % 24 === 0, 'the fixture compiles to whole packets');
    for (const t of TIMES) assertAgreement(bytes, t);
});

test('frame player: incremental advance matches one-shot frames, and a seek back replays', () => {
    const bytes = compileNode();
    const player = R.createFramePlayer(bytes);
    for (const t of TIMES) {
        const f = player.advanceTo(t);
        const fresh = R.renderFrameAt(bytes, t);
        assert.ok(Buffer.from(f.pixels).equals(Buffer.from(fresh.pixels)), 'incremental frame at ' + t + 's matches the one-shot frame');
    }
    const back = player.advanceTo(2.5);
    const freshBack = R.renderFrameAt(bytes, 2.5);
    assert.ok(Buffer.from(back.pixels).equals(Buffer.from(freshBack.pixels)), 'seeking back replays to the same frame');
    assert.deepEqual(back.palette, freshBack.palette, 'palette after the seek back matches');
});

test('frame player: renderTo paints only when the screen changed', () => {
    const bytes = compileNode();
    const painted = [];
    const ctx = {
        createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
        putImageData: (img) => painted.push(img)
    };
    const player = R.createFramePlayer(bytes);
    assert.strictEqual(player.renderTo(ctx, 1), true, 'the first paint renders');
    assert.strictEqual(player.renderTo(ctx, 1), false, 'the same instant does not repaint');
    assert.strictEqual(player.renderTo(ctx, 6.25), true, 'advancing into the sweep repaints');
    assert.strictEqual(painted.length, 2, 'exactly two paints happened');
    assert.strictEqual(painted[0].data.length, 300 * 216 * 4, 'the painted image is the full CDG raster');
});

test('frame semantics: title card first, count-in markers in sequence, the sweep, the wrap, the next page', () => {
    const bytes = compileNode();
    // Lyric instants below are authored + TIMING_SHIFT_S
    // (the v0.8.37 package timeline); the card's own
    // instants (1s) do not move.
    const S = R.TIMING_SHIFT_S;
    // During the card's hold the screen is the card: title
    // colour present, no lyric colours yet (page 1's first
    // draw waits out the card).
    const card = frameCounts(R.renderFrameAt(bytes, 1));
    assert.ok((card[3] || 0) > 0, 'title card text (palette 3) is on screen at 1s');
    assert.strictEqual(card[7] || 0, 0, 'no lyric pixels at 1s');
    // Count-in: the dashes are pips (v0.8.32) — filled
    // blocks at the top row band (tile rows 2-3, y 24..47)
    // drawn in the SUNG colour (10) from the start, never
    // the unsung colour, and each block's sweep takes it
    // to the background, so the band empties in sequence:
    // blocks are present at authored 2.5s (the first
    // mid-disappear), fewer remain at authored 5.9s, and
    // none are left once the count-in window has passed.
    const early = bandCounts(R.renderFrameAt(bytes, 2.5 + S), 24, 48);
    assert.ok((early[10] || 0) > 0, 'the count-in pips are on screen in the sung colour at authored 2.5s');
    assert.strictEqual(early[7] || 0, 0, 'no unsung-colour pixels in the pip band: pips are born sung');
    const late = bandCounts(R.renderFrameAt(bytes, 5.9 + S), 24, 48);
    assert.ok((late[10] || 0) < (early[10] || 0), 'fewer pips remain at authored 5.9s: they disappear in sequence');
    const gone = bandCounts(R.renderFrameAt(bytes, 6.5 + S), 24, 48);
    assert.strictEqual(gone[10] || 0, 0, 'every pip has swept away to the background after the count-in');
    // Mid-word sweep on the singer1 line: at authored
    // 6.25s "Hello" (6.0 to 6.5) is half swept, so its
    // pair shows both the unswept (4) and swept (12)
    // colours.
    const mid = frameCounts(R.renderFrameAt(bytes, 6.25 + S));
    assert.ok((mid[4] || 0) > 0 && (mid[12] || 0) > 0, 'the singer1 pair shows both colours mid-word');
    // The wrapped line occupies two row bands of the page:
    // its rows sit at tile rows 4 and 6 (y 48..71 and
    // 72..95), directly below the count-in's band (the
    // stride is the band itself since v0.8.34).
    const singing = R.renderFrameAt(bytes, 10 + S);
    const row1 = bandCounts(singing, 48, 72);
    const row2 = bandCounts(singing, 72, 96);
    assert.ok(((row1[4] || 0) + (row1[12] || 0)) > 0, 'the wrapped line has glyphs on its first row');
    assert.ok(((row2[4] || 0) + (row2[12] || 0)) > 0, 'the wrapped line has glyphs on its second row');
    // After the line ends (authored 11.2s) every glyph of
    // it has swept: no singer1-unswept pixels remain
    // anywhere.
    const done = frameCounts(R.renderFrameAt(bytes, 11.3 + S));
    assert.strictEqual(done[4] || 0, 0, 'no unswept singer1 pixels remain after the line');
    assert.ok((done[12] || 0) > 0, 'the swept singer1 pixels are on screen');
    // The second page replaces the first: at authored
    // 17.2s the final line is drawn (unswept "both",
    // palette 7) and the first page's swept singer2
    // pixels are gone.
    const page2 = frameCounts(R.renderFrameAt(bytes, 17.2 + S));
    assert.ok((page2[7] || 0) > 0, 'the second page line is drawn at authored 17.2s');
    assert.strictEqual(page2[13] || 0, 0, 'the first page was cleared by the second page preset');
});

test('the package build and the preview share one compile assembly', () => {
    assert.ok(PKGBUILD_JS.includes('async function loadCardRender(jobId, api)'), 'the card assembly is factored out of buildPackage');
    assert.ok(PKGBUILD_JS.includes('function compileLines(input)'), 'the compile call is factored out of buildPackage');
    assert.ok(PKGBUILD_JS.includes('const cdg = compileLines({ lines, durationSec: duration, palette, titleTiles });'),
        'buildPackage compiles through the shared call');
    assert.ok(PKGBUILD_JS.includes('loadCardRender, compileLines'), 'both helpers are exported for the editor preview');
});

// --- Browser way (the v0.8.21 style) ---------------------------
// The editor page's actual scripts, in the page's load
// order, evaluated in a vm with no module/exports so the
// UMD browser branches are the only ones that can run. The
// canvas stub really rasterizes (a filled block per
// character), so PkgBuild.rasterizeWordCanvas — the
// package's own lettering — produces real bitmaps and the
// compile through PkgBuild.compileLines is the package's
// compile, not a stand-in.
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

class FakeCtx {
    constructor(cv) { this.cv = cv; this.font = ''; this.textBaseline = 'alphabetic'; this.fillStyle = '#000'; }
    measureText(s) { return { width: String(s).length * 10 }; }
    fillText(text, x, y) {
        const g = this.cv.grid();
        const top = Math.round(y) - 6;
        String(text).split('').forEach((ch, i) => {
            if (ch === ' ') return;
            for (let yy = top; yy < top + 12; yy++) {
                for (let xx = x + i * 10 + 1; xx < x + i * 10 + 9; xx++) {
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

function browserContext() {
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
    sandbox.location = { search: '?job=cdg-preview-test', href: 'http://localhost/', reload: () => {} };
    sandbox.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
    sandbox.fetch = () => new Promise(() => {}); // never settles: the page load() parks at its first await
    sandbox.requestAnimationFrame = () => 0;
    sandbox.cancelAnimationFrame = () => {};
    sandbox.setTimeout = setTimeout;
    sandbox.clearTimeout = clearTimeout;
    sandbox.URL = URL;
    sandbox.URLSearchParams = URLSearchParams;
    sandbox.Image = class { constructor() { return makeElement(); } };
    sandbox.navigator = { userAgent: 'creator-cdg-preview-test' };
    sandbox.addEventListener = () => {};
    sandbox.removeEventListener = () => {};
    vm.createContext(sandbox);
    return sandbox;
}

test('sync editor page, browser way: the preview compiles through PkgBuild and its frames match the compiled file', () => {
    const sandbox = browserContext();
    for (const src of pageScripts('editor.html')) {
        const code = fs.readFileSync(servedFile(src), 'utf8');
        vm.runInContext(code, sandbox, { filename: src });
    }
    assert.strictEqual(typeof sandbox.PkgBuild.compileLines, 'function', 'PkgBuild.compileLines resolves on the browser global');
    assert.strictEqual(typeof sandbox.PkgBuild.loadCardRender, 'function', 'PkgBuild.loadCardRender resolves on the browser global');
    assert.strictEqual(typeof sandbox.CdgRender.createFramePlayer, 'function', 'CdgRender.createFramePlayer resolves on the browser global');
    assert.strictEqual(typeof sandbox.CdgRender.renderFrameAt, 'function', 'CdgRender.renderFrameAt resolves on the browser global');

    sandbox.__session = SESSION;
    const bytes = Uint8Array.from(vm.runInContext(`
        (function () {
            // Pin the package font to Arial 16 (the size
            // this test's row-band geometry was written
            // for); the v0.8.32 default is Tahoma 20, whose
            // taller lettering pages differently — that
            // geometry is pinned in creator-package-font.
            PkgBuild.setPackageFont({ family: 'Arial', sizePx: 16 });
            const lines = CdgRender.sessionToRenderLines(__session, ${DURATION});
            const palette = CdgRender.buildPalette({ bgHex: '#102030', titleHex: '#ffffff' });
            const titleTiles = CdgRender.composeTitleTiles({
                card: { artist: 'Test Artist', title: 'Test Title', extraLine: '' },
                rasterizeWord: PkgBuild.rasterizeWordCanvas, spacePx: 6
            });
            __bytes = PkgBuild.compileLines({ lines, durationSec: ${DURATION}, palette, titleTiles });
            __frameJson = (t) => {
                const f = CdgRender.renderFrameAt(__bytes, t);
                return JSON.stringify({ pixels: Array.from(f.pixels), palette: f.palette, width: f.width, height: f.height });
            };
            return Array.from(__bytes);
        })()
    `, sandbox));
    assert.ok(bytes.length > 0 && bytes.length % 24 === 0, 'the browser-way compile produced whole packets');

    // Every sampled frame the browser-global frame player
    // renders equals the player decoder's screen on the
    // same bytes (frames cross the realm boundary as JSON,
    // the established pattern for vm results).
    for (const t of TIMES) {
        const f = JSON.parse(vm.runInContext('__frameJson(' + t + ')', sandbox));
        const dec = referenceFrame(bytes, t);
        assert.ok(Buffer.from(f.pixels).equals(Buffer.from(dec.pixels)),
            'browser-way frame pixels at ' + t + 's match the player decoder');
        assert.deepEqual(f.palette, dec.palette, 'browser-way palette at ' + t + 's matches the player decoder');
    }

    // And the browser-compiled frames carry the same story
    // as the Node-compiled ones: card first, count-in pips
    // born in the sung colour and disappearing in sequence,
    // a mid-word sweep in the singer1 pair, the long line
    // wrapped over two rows.
    const frameAt = (t) => JSON.parse(vm.runInContext('__frameJson(' + t + ')', sandbox));
    // Lyric instants are authored + TIMING_SHIFT_S (the
    // v0.8.37 package timeline); the card's do not move.
    const S = R.TIMING_SHIFT_S;
    const cardF = frameAt(1);
    assert.ok((frameCounts(cardF)[3] || 0) > 0, 'browser way: the title card is on screen at 1s');
    const early = bandCounts(frameAt(2.5 + S), 24, 48);
    assert.ok((early[10] || 0) > 0, 'browser way: the count-in pips are on screen in the sung colour at authored 2.5s');
    assert.strictEqual(early[7] || 0, 0, 'browser way: no unsung-colour pixels in the pip band');
    const mid = frameCounts(frameAt(6.25 + S));
    assert.ok((mid[4] || 0) > 0 && (mid[12] || 0) > 0, 'browser way: the singer1 pair shows both colours mid-word');
    const singing = frameAt(10 + S);
    const row1 = bandCounts(singing, 48, 72);
    const row2 = bandCounts(singing, 72, 96);
    assert.ok(((row1[4] || 0) + (row1[12] || 0)) > 0, 'browser way: the wrapped line has glyphs on its first row');
    assert.ok(((row2[4] || 0) + (row2[12] || 0)) > 0, 'browser way: the wrapped line has glyphs on its second row');
});
