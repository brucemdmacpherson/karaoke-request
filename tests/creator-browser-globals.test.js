// Creator pages in a BROWSER-LIKE context (v0.8.21 regression).
//
// Every Creator test before this one drove the modules through
// node's require(), where lib/editor.js's UMD factory receives
// require('./creator.js') directly. The browser branch takes its
// dependency from a global instead — and the Dec 14, 2026
// consolidation wired that branch to root.Creator, a global
// nothing sets (lib/creator.js registers root.KaraokeCreator).
// The factory dereferenced undefined at load, window.CreatorEditor
// was never set, public/editor.js died at its top level before
// load() ran, and the Sync Editor opened as an empty shell (no
// lines, no waveform, no job name, no error) while all 1310 node
// tests stayed green.
//
// This test closes that hole: it evaluates the ACTUAL files the
// service serves, in the order each page's HTML loads them, in a
// node:vm context with no module/exports (the UMD browser branch
// is the only one that can run), a fresh global per page whose
// self/window are the global, and just enough DOM stub for the
// page scripts' top-level statements. It then asserts the
// globals each page script depends on are defined. Any future
// provider/consumer global-name mismatch of the same class
// throws during evaluation or fails an assertion here.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SERVICE_DIR = path.join(__dirname, '..', 'creator-service');

// The server's script routes (creator-service/server.js): the
// five *-lib.js routes serve lib/ files; every other script
// route serves the public/ file of the same name.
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

// A callable, self-returning stand-in for any DOM element: every
// property read yields the proxy again (so addEventListener,
// getContext, appendChild, ... all "work"), writes are absorbed,
// and primitive coercion yields '' (0 numerically). Only the
// page scripts' top-level statements run against it; anything
// past the first awaited api() call never happens because the
// fetch stub below never settles.
function makeElement() {
    const fn = function () { return proxy; };
    const proxy = new Proxy(fn, {
        get(target, prop) {
            if (prop === Symbol.toPrimitive) return () => '';
            if (prop === 'style' || prop === 'dataset') return {};
            if (prop === 'classList') {
                return { add() {}, remove() {}, toggle() {}, contains() { return false; } };
            }
            if (prop === 'children' || prop === 'options') return [];
            return proxy;
        },
        set() { return true; },
        apply() { return proxy; }
    });
    return proxy;
}

function browserContext() {
    const sandbox = {};
    sandbox.self = sandbox;
    sandbox.window = sandbox;
    sandbox.document = {
        getElementById: () => makeElement(),
        createElement: () => makeElement(),
        createElementNS: () => makeElement(),
        querySelector: () => makeElement(),
        querySelectorAll: () => [],
        addEventListener: () => {},
        body: makeElement(),
        documentElement: makeElement()
    };
    sandbox.location = { search: '?job=browser-globals-test', href: 'http://localhost/', reload: () => {} };
    sandbox.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
    sandbox.fetch = () => new Promise(() => {}); // never settles: page load() calls park at their first await
    sandbox.requestAnimationFrame = () => 0;
    sandbox.cancelAnimationFrame = () => {};
    sandbox.setTimeout = setTimeout;
    sandbox.clearTimeout = clearTimeout;
    sandbox.URL = URL;
    sandbox.URLSearchParams = URLSearchParams;
    sandbox.Image = class { constructor() { return makeElement(); } };
    sandbox.navigator = { userAgent: 'creator-browser-globals-test' };
    sandbox.addEventListener = () => {};
    sandbox.removeEventListener = () => {};
    vm.createContext(sandbox);
    return sandbox;
}

function loadPage(page) {
    const sandbox = browserContext();
    for (const src of pageScripts(page)) {
        const file = servedFile(src);
        assert.ok(fs.existsSync(file), page + ': script ' + src + ' has no served file at ' + file);
        const code = fs.readFileSync(file, 'utf8');
        try {
            vm.runInContext(code, sandbox, { filename: src });
        } catch (e) {
            assert.fail(page + ': evaluating ' + src + ' as a browser script threw: ' + (e && e.message));
        }
    }
    return sandbox;
}

function assertGlobals(sandbox, page, names) {
    for (const name of names) {
        assert.notStrictEqual(sandbox[name], undefined, page + ': global ' + name + ' is not defined after loading the page scripts in order');
    }
}

test('sync editor page: every script loads as a browser script and the editor globals resolve', () => {
    const sandbox = loadPage('editor.html');
    assertGlobals(sandbox, 'editor.html', [
        'Lrc', 'KaraokeCreator', 'CreatorEditor', 'KaraokeCdgPackets',
        'CdgRender', 'PkgBuild', 'KaraokeIntent'
    ]);
    assert.strictEqual(typeof sandbox.api, 'function', 'editor.html: api() helper is not defined');
    // The exact top-level reads public/editor.js makes before
    // load() is ever called — the statements that died in the
    // wild when CreatorEditor was undefined.
    assert.strictEqual(typeof sandbox.KaraokeCreator.roundCentis, 'function',
        'editor.html: KaraokeCreator.roundCentis (the editor factory dependency) is not a function');
    assert.ok(sandbox.CreatorEditor.SINGER_COLOUR_PAIRS && typeof sandbox.CreatorEditor.SINGER_COLOUR_PAIRS === 'object',
        'editor.html: CreatorEditor.SINGER_COLOUR_PAIRS missing (public/editor.js reads it at top level)');
    assert.strictEqual(typeof sandbox.CreatorEditor.ZOOM_MAX_PERCENT, 'number',
        'editor.html: CreatorEditor.ZOOM_MAX_PERCENT missing (public/editor.js reads it at top level)');
    const history = new sandbox.CreatorEditor.EditHistory(100);
    assert.ok(history && typeof history.reset === 'function',
        'editor.html: new CreatorEditor.EditHistory(100) does not produce a usable history');
});

test('sync editor page: the character guide measures 27 through the real rasterizer, browser way', () => {
    // v0.8.25: public/editor.js asks CdgRender.lineCharLimit
    // for the guide, passing PkgBuild.rasterizeWordCanvas —
    // the package builder's own canvas lettering. This
    // drives that exact call the browser way at Arial 16
    // set explicitly (the v0.8.31 default; since v0.8.32
    // the default is Tahoma 20, whose guide under the real
    // rasterizer is pinned in creator-sc-style.test.js):
    // the page's real scripts in a vm context, with a
    // canvas whose measureText returns MEASURED Arial Bold
    // advances (Liberation Sans Bold's hmtx table, Arial's
    // metric-compatible twin, read with fontTools and
    // cross-checked with PIL). The rasterizer ceils each
    // character, so the measured average over the
    // renderer's sample is 9.98px and floor(276 / 9.98)
    // = 27. A font constant change in pkgbuild.js that
    // moved the real guide would fail here, not just in
    // the Node-side derivation test.
    const ADV = { 'A': 11.555, 'B': 11.555, 'C': 11.555, 'D': 11.555, 'E': 10.672, 'F': 9.773, 'G': 12.445, 'H': 11.555, 'I': 4.445, 'J': 8.898, 'K': 11.555, 'L': 9.773, 'M': 13.328, 'N': 11.555, 'O': 12.445, 'P': 10.672, 'Q': 12.445, 'R': 11.555, 'S': 10.672, 'T': 9.773, 'U': 11.555, 'V': 10.672, 'W': 15.102, 'X': 10.672, 'Y': 10.672, 'Z': 9.773, 'a': 8.898, 'b': 9.773, 'c': 8.898, 'd': 9.773, 'e': 8.898, 'f': 5.328, 'g': 9.773, 'h': 9.773, 'i': 4.445, 'j': 4.445, 'k': 8.898, 'l': 4.445, 'm': 14.227, 'n': 9.773, 'o': 9.773, 'p': 9.773, 'q': 9.773, 'r': 6.227, 's': 8.898, 't': 5.328, 'u': 9.773, 'v': 8.898, 'w': 12.445, 'x': 8.898, 'y': 8.898, 'z': 8.000, '0': 8.898, '1': 8.898, '2': 8.898, '3': 8.898, '4': 8.898, '5': 8.898, '6': 8.898, '7': 8.898, '8': 8.898, '9': 8.898 };
    const sandbox = browserContext();
    const fakeCanvas = () => ({
        width: 0, height: 0,
        getContext: () => ({
            font: '',
            measureText: (s) => ({ width: String(s).split('').reduce((sum, ch) => sum + (ADV[ch] || 9), 0) }),
            fillText: () => {},
            getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(Math.max(0, w * h * 4)) })
        })
    });
    sandbox.document.createElement = (tag) => (tag === 'canvas' ? fakeCanvas() : makeElement());
    for (const src of pageScripts('editor.html')) {
        vm.runInContext(fs.readFileSync(servedFile(src), 'utf8'), sandbox, { filename: src });
    }
    assert.strictEqual(typeof sandbox.PkgBuild.rasterizeWordCanvas, 'function',
        'editor.html: PkgBuild.rasterizeWordCanvas missing');
    sandbox.PkgBuild.setPackageFont({ family: 'Arial', sizePx: 16 });
    assert.strictEqual(sandbox.CdgRender.lineCharLimit(sandbox.PkgBuild.rasterizeWordCanvas), 27,
        'the exact call public/editor.js makes yields the measured 16px guide of 27 characters');
    // The model functions the v0.8.25 buttons and lines-mode
    // drag call must exist on the browser global too (the
    // v0.8.21 lesson: Node-only coverage is not enough).
    assert.strictEqual(typeof sandbox.CreatorEditor.fitLineEnd, 'function',
        'editor.html: CreatorEditor.fitLineEnd missing in the browser branch');
    assert.strictEqual(typeof sandbox.CreatorEditor.fitLineStart, 'function',
        'editor.html: CreatorEditor.fitLineStart missing in the browser branch');
    assert.strictEqual(typeof sandbox.CreatorEditor.clearLineTimings, 'function',
        'editor.html: CreatorEditor.clearLineTimings missing in the browser branch');
    assert.strictEqual(sandbox.CreatorEditor.scaleLineEnd, undefined,
        'editor.html: the proportional scaler the fit replaced is gone');
});

test('sync editor page: Words mode tiles a stretched-first-word line inside its block, browser way', () => {
    // v0.8.26 regression, driven the way the page drives
    // it: the real editor.html scripts in a vm context, the
    // session built through the browser globals, and
    // CreatorEditor.displayBlocksForSession — the exact
    // call public/editor.js renders Words mode from. The
    // shape is job cj-mxwdnzuy-a702ee's line 5 ("You Will
    // Be Found", Dec 21, 2026): only WELL, timed, its end
    // stretched across the whole line (28.8 to 33.42), the
    // six followers untimed. Before the fix the followers
    // were drawn past 33.42, in the gap before the next
    // line at 35.5 — outside the block Lines mode draws.
    const sandbox = loadPage('editor.html');
    const E = sandbox.CreatorEditor;
    assert.strictEqual(typeof E.displayBlocksForSession, 'function',
        'editor.html: CreatorEditor.displayBlocksForSession missing in the browser branch');
    assert.strictEqual(typeof E.placeholderPositions, 'function',
        'editor.html: CreatorEditor.placeholderPositions missing in the browser branch');
    const s = sandbox.KaraokeCreator.createWordSession(
        'WELL, LET THAT LONELY FEELING WASH AWAY\nMAYBE THERE IS A REASON');
    const n = E.normalizeSession(s);
    n.lines[0].words[0].start = 28.8; n.lines[0].words[0].end = 33.42;
    n.lines[1].words[0].start = 35.5; n.lines[1].words[0].end = 36;
    const line = E.displayBlocksForSession(n, 'words', 224).filter((b) => b.line === 0);
    assert.equal(line.length, 7, 'every word of the line has a block');
    assert.ok(line.every((b) => b.start >= 28.8 && b.end <= 33.42),
        'every word block lies within the Lines block [28.8, 33.42]: ' +
        line.map((b) => b.text + ' ' + b.start + '-' + b.end).join(' | '));
    assert.equal(line[0].placeholder, false);
    assert.equal(line[0].start, 28.8, 'the timed word keeps its real start');
    assert.ok(line.slice(1).every((b) => b.placeholder === true));
    const shares = line.map((b) => Math.round((b.end - b.start) * 100));
    assert.ok(Math.max(...shares) - Math.min(...shares) <= 1,
        'shares are equal to the centisecond: ' + shares.join(','));
    const positions = E.placeholderPositions(n, 224);
    for (const b of line) {
        if (!b.placeholder) continue;
        assert.deepEqual(positions[0][b.word], { start: b.start, end: b.end },
            'placeholder position for ' + b.text + ' matches its drawn block');
    }
});

test('sync editor page: grabbing a stretched word\'s edge stamps its tiling group first, browser way', async () => {
    // v0.8.27 regression, driven through the page's REAL
    // pointer handlers. v0.8.26 drew WELL, one share wide
    // (28.8 to 29.46) while its stored end stayed 33.42, so
    // a first end-edge drag on the real job
    // (cj-mxwdnzuy-a702ee) clamped the stored end down to
    // LET's drawn start, collapsed the line's window to
    // the first share, and the pointer-up commit saved all
    // seven words crushed into 0.66s. This loads the
    // editor page with a DOM just real enough for the wave
    // canvas (the wave element records its listeners, the
    // api answers with the WELL, session), then dispatches
    // pointerdown on WELL,'s drawn end edge, a small
    // pointermove to 29.6, and pointerup — the exact
    // sequence a drag arrives as.
    const sandbox = browserContext();
    sandbox.devicePixelRatio = 1;
    // A canvas good enough for the package builder's
    // rasterizer (which renderLineList consults for the
    // character guide): fixed 10px per character, blank
    // image data of the requested size.
    sandbox.document.createElement = (tag) => {
        if (tag !== 'canvas') return makeElement();
        return {
            width: 0, height: 0,
            getContext: () => ({
                font: '', measureText: (s) => ({ width: String(s).length * 10 }),
                fillText: () => {},
                getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(Math.max(0, w * h * 4)) })
            })
        };
    };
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
    const elements = new Map();
    sandbox.document.getElementById = (id) => {
        if (!elements.has(id)) {
            elements.set(id, id === 'wave' ? waveEl
                : (id === 'instAudio' || id === 'vocAudio') ? audioEl() : makeElement());
        }
        return elements.get(id);
    };
    // Load every page script except the editor's own, with
    // the never-settling fetch: nothing can load yet, but
    // the browser globals exist to build the session with.
    const srcs = pageScripts('editor.html');
    for (const src of srcs) {
        if (src === 'editor.js') continue;
        vm.runInContext(fs.readFileSync(servedFile(src), 'utf8'), sandbox, { filename: src });
    }
    const E = sandbox.CreatorEditor;
    const raw = sandbox.KaraokeCreator.createWordSession(
        'HAVE YOU EVER FELT LIKE NOBODY WAS THERE?\n' +
        'WELL, LET THAT LONELY FEELING WASH AWAY\n' +
        'MAYBE THERE IS A REASON');
    const built = E.normalizeSession(raw);
    built.lines[0].words.forEach((w, i) => { w.start = 20 + i; w.end = 21 + i; });
    built.lines[1].words[0].start = 28.8; built.lines[1].words[0].end = 33.42;
    built.lines[2].words[0].start = 35.5; built.lines[2].words[0].end = 36;
    const timings = JSON.parse(JSON.stringify(built));
    sandbox.fetch = (url) => {
        const payload = String(url).includes('/waveform')
            ? { peaks: [], duration: 224 }
            : {
                job: { artist: 'Test', title: 'Grab Stamp', files: {} },
                draft: null, timings, restoreLabel: 'Restore', hasStems: false, draftSource: 'test'
            };
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
    };
    vm.runInContext(fs.readFileSync(servedFile('editor.js'), 'utf8'), sandbox, { filename: 'editor.js' });
    assert.strictEqual(typeof E.stampTilingGroup, 'function',
        'editor.html: CreatorEditor.stampTilingGroup missing in the browser branch');
    for (let i = 0; i < 200; i++) {
        await new Promise((r) => setImmediate(r));
        if (vm.runInContext('session !== null && waveDuration > 0', sandbox)) break;
    }
    assert.ok(vm.runInContext('session !== null', sandbox), 'the page load() completed against the stub api');
    // v0.8.35 opens the editor in Lines mode (Bruce's
    // default); this grab exercises the Words-mode drag
    // machinery, so switch the page's mode the way the
    // toggle leaves it before framing the line.
    vm.runInContext("mode = 'words';", sandbox);
    // Frame the line on screen: WELL, is drawn 28.8 to
    // 29.46, so at viewStart 20 and 100px/s its end edge
    // sits at clientX 946; the drag moves to 960 (29.6s).
    vm.runInContext('viewStart = 20; pxPerSec = 100;', sandbox);
    const fire = (type, ev) => { for (const fn of waveHandlers[type] || []) fn(ev); };
    fire('pointerdown', { clientX: 946, pointerId: 1 });
    fire('pointermove', { clientX: 960, pointerId: 1 });
    fire('pointerup', { pointerId: 1 });
    const words = JSON.parse(vm.runInContext('JSON.stringify(session.lines[1].words)', sandbox));
    assert.ok(words.every((w) => w.start !== null && w.end !== null),
        'every word of the line is real after the grab: ' + JSON.stringify(words));
    assert.deepEqual(words.map((w) => [w.start, w.end]),
        [[28.8, 29.46], [29.46, 30.12], [30.12, 30.78], [30.78, 31.44], [31.44, 32.1], [32.1, 32.76], [32.76, 33.42]],
        'the group was stamped at its drawn tiling and the drag moved only the grabbed edge');
    assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(CreatorEditor.lineTiming(session, 1))', sandbox)),
        { start: 28.8, end: 33.42 }, 'the line keeps its span through the whole drag');
});

// Loads the editor page against the line-44 session (job
// cj-mxwdnzuy-a702ee's YOU ARE NOT ALONE: YOU and ARE
// untimed, NOT carrying a lone 0.03s stamp at 178.67 to
// 178.70, ALONE untimed; the next line timed from 185),
// framed at viewStart 170 and 100px/s, and returns the
// sandbox plus a pointer-event firer for the wave canvas.
// Shared by the two v0.8.29 grab tests below.
async function loadLine44Page() {
    const sandbox = browserContext();
    sandbox.devicePixelRatio = 1;
    sandbox.document.createElement = (tag) => {
        if (tag !== 'canvas') return makeElement();
        return {
            width: 0, height: 0,
            getContext: () => ({
                font: '', measureText: (s) => ({ width: String(s).length * 10 }),
                fillText: () => {},
                getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(Math.max(0, w * h * 4)) })
            })
        };
    };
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
    const elements = new Map();
    sandbox.document.getElementById = (id) => {
        if (!elements.has(id)) {
            elements.set(id, id === 'wave' ? waveEl
                : (id === 'instAudio' || id === 'vocAudio') ? audioEl() : makeElement());
        }
        return elements.get(id);
    };
    const srcs = pageScripts('editor.html');
    for (const src of srcs) {
        if (src === 'editor.js') continue;
        vm.runInContext(fs.readFileSync(servedFile(src), 'utf8'), sandbox, { filename: src });
    }
    const E = sandbox.CreatorEditor;
    const raw = sandbox.KaraokeCreator.createWordSession('YOU ARE NOT ALONE\nEVEN WHEN YOU ARE NOT ALONE');
    const built = E.normalizeSession(raw);
    built.lines[0].words[2].start = 178.67; built.lines[0].words[2].end = 178.7;
    built.lines[1].words.forEach((w, i) => { w.start = 185 + i; w.end = 186 + i; });
    const timings = JSON.parse(JSON.stringify(built));
    sandbox.fetch = (url) => {
        const payload = String(url).includes('/waveform')
            ? { peaks: [], duration: 224 }
            : {
                job: { artist: 'Test', title: 'Line 44', files: {} },
                draft: null, timings, restoreLabel: 'Restore', hasStems: false, draftSource: 'test'
            };
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
    };
    vm.runInContext(fs.readFileSync(servedFile('editor.js'), 'utf8'), sandbox, { filename: 'editor.js' });
    assert.strictEqual(typeof E.retileLineWords, 'function',
        'editor.html: CreatorEditor.retileLineWords missing in the browser branch');
    for (let i = 0; i < 200; i++) {
        await new Promise((r) => setImmediate(r));
        if (vm.runInContext('session !== null && waveDuration > 0', sandbox)) break;
    }
    assert.ok(vm.runInContext('session !== null', sandbox), 'the page load() completed against the stub api');
    vm.runInContext('viewStart = 170; pxPerSec = 100;', sandbox);
    const fire = (type, ev) => { for (const fn of waveHandlers[type] || []) fn(ev); };
    return { sandbox, fire };
}

test('sync editor page: grabbing a word on the line-44 pattern re-tiles the whole line first, browser way', async () => {
    // v0.8.29 regression, driven through the page's REAL
    // pointer handlers. The line's drawn blocks at
    // viewStart 170, 100px/s: YOU 861-867, ARE 864-870,
    // NOT 867-873, ALONE 869-875 (the geometry floors
    // widen the slivers), so ALONE's end edge sits at
    // clientX 875. Before the fix, that grab stamped
    // ALONE alone off its placeholder sliver (178.69 to
    // 178.70) and left YOU and ARE blank; the first grab
    // now re-tiles the whole line into chained equal
    // shares of its drawn window (178.61 to 178.70), and
    // the drag then moves a real word.
    const { sandbox, fire } = await loadLine44Page();
    // v0.8.35 opens the editor in Lines mode; this grab
    // is the Words-mode one (its Lines-mode sibling below
    // sets its own mode), so switch first.
    vm.runInContext("mode = 'words';", sandbox);
    fire('pointerdown', { clientX: 875, pointerId: 1 });
    fire('pointermove', { clientX: 900, pointerId: 1 });
    fire('pointerup', { pointerId: 1 });
    const words = JSON.parse(vm.runInContext('JSON.stringify(session.lines[0].words)', sandbox));
    assert.ok(words.every((w) => w.start !== null && w.end !== null),
        'every word of the line is real after the grab: ' + JSON.stringify(words));
    assert.deepEqual(words.map((w) => [w.start, w.end]),
        [[178.61, 178.63], [178.63, 178.66], [178.66, 178.68], [178.68, 179]],
        'the line re-tiled into equal shares and the drag moved only ALONE\'s end, to 179');
    assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(CreatorEditor.lineTiming(session, 0))', sandbox)),
        { start: 178.61, end: 179 }, 'the line starts where its drawn window always started');
});

test('sync editor page: a Lines-mode edge grab on the line-44 pattern re-tiles before the fit, browser way', async () => {
    // The same line grabbed in LINES mode: its line block
    // is the lone stamp's span (178.67 to 178.70, drawn
    // 867 to 873 with the geometry floor), so its end edge
    // sits at clientX 873. Before the fix the fit that
    // followed tiled only NOT, the one timed word, and
    // left the rest blank; the grab now re-tiles the
    // whole line first, so the fit to 179.5 (clientX 950,
    // past the fit's 0.6s floor for four words) lands on
    // four real words starting at the drawn window's
    // start.
    const { sandbox, fire } = await loadLine44Page();
    vm.runInContext("mode = 'lines';", sandbox);
    fire('pointerdown', { clientX: 873, pointerId: 1 });
    fire('pointermove', { clientX: 950, pointerId: 1 });
    fire('pointerup', { pointerId: 1 });
    const words = JSON.parse(vm.runInContext('JSON.stringify(session.lines[0].words)', sandbox));
    assert.ok(words.every((w) => w.start !== null && w.end !== null),
        'every word of the line is real after the Lines-mode grab: ' + JSON.stringify(words));
    assert.equal(words[0].start, 178.61, 'the first word starts at the drawn window\'s start, not the lone stamp\'s');
    assert.equal(words[3].end, 179.5, 'the fit moved the line\'s end to the drag point');
    for (let i = 1; i < words.length; i++) assert.equal(words[i].start, words[i - 1].end, 'the fitted shares chain');
});

test('landing page: every script loads as a browser script and the app globals resolve', () => {
    const sandbox = loadPage('index.html');
    assertGlobals(sandbox, 'index.html', [
        'KaraokeCdgPackets', 'CdgRender', 'PkgBuild',
        'KaraokeTimefmt', 'KaraokeConfirm', 'KaraokeIntent'
    ]);
    assert.strictEqual(typeof sandbox.api, 'function', 'index.html: api() helper is not defined');
});

test('title card page: every script loads as a browser script and the page globals resolve', () => {
    const sandbox = loadPage('titlecard.html');
    assertGlobals(sandbox, 'titlecard.html', ['KaraokeCdgPackets', 'CdgRender', 'PkgBuild']);
    assert.strictEqual(typeof sandbox.api, 'function', 'titlecard.html: api() helper is not defined');
    assert.strictEqual(typeof sandbox.PkgBuild.rasterizeWordCanvas, 'function',
        'titlecard.html: PkgBuild.rasterizeWordCanvas missing (public/titlecard.js reads it at top level)');
    assert.strictEqual(typeof sandbox.PkgBuild.sampleLogoImage, 'function',
        'titlecard.html: PkgBuild.sampleLogoImage missing (public/titlecard.js reads it at top level)');
});
