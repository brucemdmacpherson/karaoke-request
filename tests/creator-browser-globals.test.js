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
