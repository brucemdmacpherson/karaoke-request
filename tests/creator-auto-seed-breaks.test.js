// Creator v0.8.36: page breaks auto-seeded in the Sync
// Editor on first open.
//
// Bruce, Dec 27, 2026 (on v0.8.35, which shipped the
// hand-placed breaks only): "the auto placed page breaks
// were not included upon first open of sync editor, but I
// placed the page breaks where I want anyway." His
// original v0.8.35 ask had the breaks "added in the sync
// editor automatically"; the automatic half is this
// change.
//
// The change:
//   - Editor.seedPageBreaks(session, planner), called
//     once from the Sync Editor's load path with the
//     compiler's own planner wired in (cdgrender's
//     sessionToRenderLines + planPages and the package
//     rasterizer the build uses, at the job's saved font),
//     materialises every page start the planner produces
//     as a pageBreak flag on the session line that heads
//     the page — the same marker v0.8.35's Break above
//     writes, so the seeded breaks render as the same
//     dividers and move/remove with the same controls.
//   - Once per job: the pass sets session.breaksSeeded,
//     which Editor.normalizeSession now preserves beside
//     the line-level flags, so the flag rides every save.
//     A v0.8.35-saved job (manual breaks, no flag) seeds
//     once on its next open, honouring the breaks already
//     there; a job whose breaks were deleted by hand and
//     saved never grows them back.
//   - The compiler never calls the seeding pass: a
//     headless build of a job that was never opened in
//     the editor behaves exactly as v0.8.35, and a seeded
//     session paginates page for page as it did unseeded,
//     timings untouched.
//
// Pins here:
//   - (a) a multi-page session with no breaks seeds
//     breaks exactly at the planner's page starts;
//   - (b) a seeded session paginates page-for-page
//     identical to the same session unseeded, with every
//     word timing unchanged;
//   - (c) the flag survives normalizeSession and a JSON
//     save/load round trip, and after seeding + deleting
//     a break + saving, a reload does NOT re-seed;
//   - (d) a session with existing manual breaks and no
//     flag keeps them where they were (either flag shape)
//     and seeds only the remaining auto page starts;
//   - the render-line trace-back skips untimed sung
//     lines and counts count-in lines, so a break lands
//     on the session line that actually heads the page;
//   - (e) browser way: the real editor page, loaded
//     against a stub api serving a 20-line session,
//     opens with the seeded flags on the session AND the
//     break dividers in the rendered line list — the
//     v0.8.35 miss was an editor-surface gap, so the pin
//     sits at the editor surface, not only in the model.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const R = require('../creator-service/lib/cdgrender.js');
const E = require('../creator-service/lib/editor.js');

const SERVICE_DIR = path.join(__dirname, '..', 'creator-service');

// --- Planner wiring (stub rasterizer) --------------------
// Same stub shape as creator-page-breaks.test.js: word
// bitmaps `height` rows tall, 11px per character. At the
// 24-row default band the fit capacity is seven rows.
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

function planner(durationSec) {
    return {
        sessionToRenderLines: R.sessionToRenderLines,
        planPages: R.planPages,
        rasterizeWord: stubRaster(24),
        spacePx: 6,
        durationSec: durationSec === undefined ? 200 : durationSec
    };
}

// n sung lines, two timed words each, five seconds apart.
function mkSession(n) {
    const lines = [];
    for (let i = 0; i < n; i++) {
        const start = 5 + i * 5;
        lines.push({
            text: 'WORD' + i + ' ONE', singer: 'both',
            words: [
                { text: 'WORD' + i, start, end: start + 1 },
                { text: 'ONE', start: start + 1.2, end: start + 2 }
            ]
        });
    }
    return { lines };
}

function breakIndexes(session) {
    const out = [];
    session.lines.forEach((line, i) => { if (line.pageBreak) out.push(i); });
    return out;
}

function pageShape(session) {
    const renderLines = R.sessionToRenderLines(E.normalizeSession(session), 200);
    const pages = R.planPages(renderLines, stubRaster(24), 6);
    return pages.map((p) => ({
        starts: p.lines.map((l) => l.start),
        rows: p.rows.map((r) => r.row)
    }));
}

function allTimings(session) {
    return session.lines.map((l) => l.words.map((w) => [w.start, w.end]));
}

// --- (a) Seeding lands on the planner's page starts ------

test('seed: a 15-line session seeds breaks at the capacity page starts', () => {
    const s = E.normalizeSession(mkSession(15));
    assert.strictEqual(E.seedPageBreaks(s, planner()), true, 'the seeding pass ran');
    assert.strictEqual(s.breaksSeeded, true, 'the pass marks the session seeded');
    assert.deepEqual(breakIndexes(s), [7, 14], 'pages of seven: breaks head lines 7 and 14');
    assert.deepEqual(allTimings(s), allTimings(mkSession(15)), 'no word timing moved');
});

test('seed: a session that fits one page seeds no breaks but still sets the flag', () => {
    const s = E.normalizeSession(mkSession(4));
    assert.strictEqual(E.seedPageBreaks(s, planner()), true);
    assert.deepEqual(breakIndexes(s), [], 'one page, no page starts past the first');
    assert.strictEqual(s.breaksSeeded, true, 'the pass ran; the next open will not re-plan');
});

test('seed: an already-seeded session is left exactly alone', () => {
    const s = E.normalizeSession(mkSession(15));
    E.seedPageBreaks(s, planner());
    const before = JSON.stringify(s);
    assert.strictEqual(E.seedPageBreaks(s, planner()), false, 'the second pass refuses');
    assert.strictEqual(JSON.stringify(s), before, 'nothing was rewritten');
});

test('seed: no planner, no seeding (and no flag)', () => {
    const s = E.normalizeSession(mkSession(15));
    assert.strictEqual(E.seedPageBreaks(s), false);
    assert.strictEqual(E.seedPageBreaks(s, {}), false);
    assert.ok(!('breaksSeeded' in s), 'a refused pass leaves the session unmarked, so a later open can still seed');
    assert.deepEqual(breakIndexes(s), []);
});

// --- (b) The output invariant ------------------------------

test('seed: a seeded session paginates page-for-page as it did unseeded', () => {
    const s = E.normalizeSession(mkSession(15));
    const before = pageShape(s);
    assert.deepEqual(before.map((p) => p.starts.length), [7, 7, 1], 'the unseeded plan is 7 + 7 + 1');
    E.seedPageBreaks(s, planner());
    assert.deepEqual(pageShape(s), before, 'same pages, same lines per page, same centred rows');
});

test('seed: the invariant holds with a count-in line and an untimed line in the mix', () => {
    const s = mkSession(10);
    // An untimed sung line at index 1 never reaches the
    // planner; a count-in line at index 9 always does.
    s.lines[1].words.forEach((w) => { w.start = null; w.end = null; });
    s.lines[9] = {
        text: '- - -', singer: 'both',
        words: [{ text: '-', start: 50, end: 50.5 }, { text: '-', start: 51, end: 51.5 }, { text: '-', start: 52, end: 52.5 }]
    };
    const n = E.normalizeSession(s);
    const before = pageShape(n);
    // Render lines: session 0, 2..8 (eight sung) plus the
    // count-in at 9 — nine in all. The eighth render line
    // is session line 8, so page two starts there, NOT at
    // session line 7.
    assert.deepEqual(before.map((p) => p.starts.length), [7, 2], 'eight sung renders + the count-in paginate 7 + 2');
    assert.strictEqual(E.seedPageBreaks(n, planner()), true);
    assert.deepEqual(breakIndexes(n), [8], 'the break lands on the session line that heads page two');
    assert.deepEqual(pageShape(n), before, 'seeded pagination is the unseeded pagination');
});

// --- (c) Seed once: the flag rides the save ----------------

test('seed: breaksSeeded survives normalizeSession and a JSON round trip', () => {
    const s = E.normalizeSession(mkSession(15));
    E.seedPageBreaks(s, planner());
    const revived = E.normalizeSession(JSON.parse(JSON.stringify(E.normalizeSession(s))));
    assert.strictEqual(revived.breaksSeeded, true, 'the flag rides save -> load -> normalize');
    assert.deepEqual(breakIndexes(revived), [7, 14], 'and so do the seeded breaks');
    const plain = E.normalizeSession(mkSession(3));
    assert.ok(!('breaksSeeded' in plain), 'an unseeded session keeps its exact shape');
});

test('seed: delete a seeded break, save, reload — the break stays deleted', () => {
    const s = E.normalizeSession(mkSession(15));
    E.seedPageBreaks(s, planner());
    E.setPageBreak(s, 7, false);
    assert.deepEqual(breakIndexes(s), [14], 'one break deleted by hand');
    const revived = E.normalizeSession(JSON.parse(JSON.stringify(E.normalizeSession(s))));
    assert.strictEqual(E.seedPageBreaks(revived, planner()), false, 'the flag blocks a re-seed on the next open');
    assert.deepEqual(breakIndexes(revived), [14], 'the deleted break does not grow back');
    assert.strictEqual(revived.breaksSeeded, true);
});

test('seed: deleting EVERY seeded break still does not re-seed', () => {
    const s = E.normalizeSession(mkSession(15));
    E.seedPageBreaks(s, planner());
    E.setPageBreak(s, 7, false);
    E.setPageBreak(s, 14, false);
    const revived = E.normalizeSession(JSON.parse(JSON.stringify(E.normalizeSession(s))));
    assert.strictEqual(E.seedPageBreaks(revived, planner()), false);
    assert.deepEqual(breakIndexes(revived), [], 'an empty break set is Bruce\'s choice now, not a seeding candidate');
});

// --- (d) v0.8.35 jobs: manual breaks honoured ---------------

test('seed: a v0.8.35 job keeps its manual break and seeds the remaining page starts', () => {
    const s = mkSession(15);
    s.lines[3].pageBreak = true; // placed by hand under v0.8.35; no breaksSeeded anywhere
    const n = E.normalizeSession(s);
    assert.ok(!('breaksSeeded' in n), 'the job predates the flag');
    const before = pageShape(n);
    assert.deepEqual(before.map((p) => p.starts.length), [3, 7, 5], 'the manual break shapes the plan: 3 + 7 + 5');
    assert.strictEqual(E.seedPageBreaks(n, planner()), true, 'the job seeds once on its next open');
    assert.deepEqual(breakIndexes(n), [3, 10], 'the manual break stands at 3; the one remaining auto start seeds at 10');
    assert.strictEqual(n.breaksSeeded, true);
    assert.deepEqual(pageShape(n), before, 'pagination is unchanged by the seeding');
});

test('seed: a manual break carried by the previous line\'s after-flag is left as the marker', () => {
    const s = mkSession(15);
    s.lines[2].pageBreakAfter = true; // Break below on line 2, the other flag shape
    const n = E.normalizeSession(s);
    assert.strictEqual(E.seedPageBreaks(n, planner()), true);
    assert.strictEqual(n.lines[2].pageBreakAfter, true, 'the after-flag is untouched');
    assert.ok(!('pageBreak' in n.lines[3]), 'no duplicate before-flag is planted in the same gap');
    assert.deepEqual(breakIndexes(n), [10], 'only the later auto start is seeded');
});

// --- Editor page wiring (source pins) ------------------------

test('seed: the editor page seeds on load, with the compiler\'s own planner', () => {
    const js = fs.readFileSync(path.join(SERVICE_DIR, 'public', 'editor.js'), 'utf8');
    assert.ok(js.includes('E.seedPageBreaks(session, {'), 'load() calls the seeding pass on the loaded session');
    assert.ok(js.includes('sessionToRenderLines: CdgRender.sessionToRenderLines'), 'the planner is cdgrender\'s own conversion');
    assert.ok(js.includes('planPages: CdgRender.planPages'), 'the planner is cdgrender\'s own pagination');
    assert.ok(js.includes('rasterizeWord: PkgBuild.rasterizeWordCanvas'), 'the rasterizer is the package build\'s');
    assert.ok(js.includes('spacePx: 6'), 'the space is the compile path\'s');
    assert.ok(js.includes('history.reset(session);'), 'the seeded session becomes the history baseline');
});

// --- (e) Browser way: dividers on first open -----------------
//
// The real editor.html scripts in a vm context, a DOM just
// real enough for the line list (elements record their
// children, so the rendered dividers can be counted), and
// a stub api serving a 20-line session. This is the exact
// surface v0.8.35 missed: the model had the breaks, the
// editor showed none.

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

function proxyEl() {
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

// A minimal element that behaves like one for the line
// list's purposes: children accumulate through
// appendChild, and setting innerHTML = '' clears them,
// the two behaviours renderLineList relies on.
class FakeEl {
    constructor(tag) {
        this.tagName = String(tag || 'div').toUpperCase();
        this.children = [];
        this.options = [];
        this.style = {};
        this.className = '';
        this.textContent = '';
        this.value = '';
        this.title = '';
        this.disabled = false;
        this.clientWidth = 0;
        this.clientHeight = 0;
        this.classList = { add() {}, remove() {}, toggle() {}, contains() { return false; } };
        this._html = '';
    }
    set innerHTML(v) { this._html = v; if (v === '') this.children = []; }
    get innerHTML() { return this._html; }
    appendChild(c) { this.children.push(c); return c; }
    addEventListener() {}
    removeEventListener() {}
    setPointerCapture() {}
    getBoundingClientRect() { return { left: 0, top: 0, width: 1120, height: 80 }; }
    getContext() { return proxyEl(); }
}

test('seed: a freshly opened editor shows the seeded break dividers, browser way', async () => {
    const sandbox = {};
    sandbox.self = sandbox;
    sandbox.window = sandbox;
    sandbox.devicePixelRatio = 1;
    sandbox.document = {
        getElementById: () => proxyEl(),
        createElement: () => proxyEl(),
        createElementNS: () => proxyEl(),
        querySelector: () => proxyEl(),
        querySelectorAll: () => [],
        addEventListener: () => {},
        body: proxyEl(),
        documentElement: proxyEl()
    };
    sandbox.location = { search: '?job=auto-seed-test', href: 'http://localhost/', reload: () => {} };
    sandbox.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
    sandbox.fetch = () => new Promise(() => {});
    sandbox.requestAnimationFrame = () => 0;
    sandbox.cancelAnimationFrame = () => {};
    sandbox.setTimeout = setTimeout;
    sandbox.clearTimeout = clearTimeout;
    sandbox.URL = URL;
    sandbox.URLSearchParams = URLSearchParams;
    sandbox.Image = class { constructor() { return proxyEl(); } };
    sandbox.navigator = { userAgent: 'creator-auto-seed-test' };
    sandbox.addEventListener = () => {};
    sandbox.removeEventListener = () => {};
    vm.createContext(sandbox);

    // A canvas good enough for the package rasterizer:
    // fixed 10px per character, blank image data of the
    // requested size (24-row word bitmaps at the default
    // font, so the fit capacity is seven lines a page).
    sandbox.document.createElement = (tag) => {
        if (tag !== 'canvas') return new FakeEl(tag);
        return {
            width: 0, height: 0,
            getContext: () => ({
                font: '', measureText: (s) => ({ width: String(s).length * 10 }),
                fillText: () => {},
                getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(Math.max(0, w * h * 4)) })
            })
        };
    };
    const waveEl = {
        clientWidth: 1120, clientHeight: 80, width: 0, height: 0, style: {},
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 1120, height: 80 }),
        getContext: () => proxyEl(),
        setPointerCapture: () => {},
        addEventListener: () => {},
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
                : (id === 'instAudio' || id === 'vocAudio') ? audioEl() : new FakeEl('div'));
        }
        return elements.get(id);
    };

    const srcs = pageScripts('editor.html');
    for (const src of srcs) {
        if (src === 'editor.js') continue;
        vm.runInContext(fs.readFileSync(servedFile(src), 'utf8'), sandbox, { filename: src });
    }
    const EB = sandbox.CreatorEditor;
    assert.strictEqual(typeof EB.seedPageBreaks, 'function',
        'editor.html: CreatorEditor.seedPageBreaks missing in the browser branch');
    // Twenty timed lines, served the way the editor
    // endpoint serves them (already normalized).
    const timings = JSON.parse(JSON.stringify(EB.normalizeSession(mkSession(20))));
    sandbox.fetch = (url) => {
        const payload = String(url).includes('/waveform')
            ? { peaks: [], duration: 200 }
            : {
                job: { artist: 'Test', title: 'Auto Seed', files: {} },
                draft: null, timings, restoreLabel: 'Restore', hasStems: false, draftSource: 'test'
            };
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
    };
    vm.runInContext(fs.readFileSync(servedFile('editor.js'), 'utf8'), sandbox, { filename: 'editor.js' });
    for (let i = 0; i < 200; i++) {
        await new Promise((r) => setImmediate(r));
        if (vm.runInContext('session !== null && session.breaksSeeded === true', sandbox)) break;
    }
    assert.ok(vm.runInContext('session !== null && session.breaksSeeded === true', sandbox),
        'the page load() seeded the session on first open');
    const flags = JSON.parse(vm.runInContext('JSON.stringify(session.lines.map((l) => !!l.pageBreak))', sandbox));
    assert.deepEqual(flags.map((f, i) => (f ? i : -1)).filter((i) => i >= 0), [7, 14],
        'twenty lines at seven a page: seeded breaks head lines 7 and 14');
    const list = elements.get('lineList');
    assert.ok(list, 'the line list element was rendered');
    const dividers = list.children.filter((c) => c.className === 'pageBreakRow');
    assert.strictEqual(dividers.length, 2, 'both seeded breaks render as dividers in the line list on first open');
    const rows = list.children.filter((c) => c.className && c.className.startsWith('lineRow'));
    assert.strictEqual(rows.length, 20, 'every line still renders its row');
});
