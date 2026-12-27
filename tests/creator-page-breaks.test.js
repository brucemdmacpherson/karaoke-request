// Creator v0.8.35: hand-placed page breaks, per-page
// vertical centering, and Lines as the Sync Editor's
// default view.
//
// Bruce, Dec 27, 2026: "I would like the ability to add
// a page break, where the lyrics are generated on a new
// page, I would also like the lyrics centered
// horizontally and vertically based on how many lines
// are on the page. At the same time, I want the page
// breaks added in the sync editor automatically. so
// there should be a add break above and below for each
// line. I also want the default toggle to be Lines
// instead of Words when you first open the creator. I
// will always start with lines and then fine tune with
// words."
//
// The change:
//   - a session line may carry pageBreak (a new CDG page
//     starts at this line) or pageBreakAfter (the break
//     falls after this line — the editor's Break below on
//     the last line, where no next line can carry the
//     before-flag). lib/editor.js owns the flags
//     (normalizeSession preserves them — every load, save
//     and package path passes through it — plus the
//     setPageBreak / setPageBreakAfter / pageBreakBefore
//     helpers the editor page calls); cdgrender's
//     sessionToRenderLines copies them onto render lines
//     and planPages honours them: a break forces a new
//     page at its line however much room the page has
//     left, and never mints an empty page. The flags are
//     presentation only: no word or line timing moves.
//   - planPages centres each page's block of display
//     rows vertically: half the slack between the block
//     and the text area (floored to whole tile rows) goes
//     above the block. Horizontal centering is unchanged
//     (per-row, since v0.8.8). A full seven-row page has
//     one tile of slack, so it does not move; a two-line
//     page floats to the middle. The title card does not
//     go through planPages and is untouched.
//   - the Sync Editor gains a Break above / Break below
//     button on every line (toggles, lit when set), a
//     visible page-break divider row in the line list
//     with its own Remove break button, and opens in
//     Lines mode (public/editor.js' mode starts 'lines'
//     and the mode select pre-selects Lines).
//
// Pins here:
//   - a break forces a new page with space remaining
//     (before-flag, after-flag, first-line no-op,
//     consecutive breaks mint no empty pages);
//   - the flags survive normalizeSession and a JSON
//     save/load round trip, ride sessionToRenderLines
//     (sung and count-in lines), and splitLine hands a
//     break-after to the second half;
//   - breaks move no timings: the render lines of a
//     session with breaks carry identical word timings
//     to the same session without;
//   - centering: a 2-line page anchors at tile row 7, a
//     7-line page stays at row 2, a 1-line page at row 8
//     (default band), pitch inside a page unchanged, and
//     a compiled 2-line page's ink lands in the centred
//     band, not the old top anchor;
//   - the editor page wiring: mode default and the
//     break controls, pinned the browser way by source
//     (the pattern creator-editor-usability.test.js
//     uses for page pins).
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const R = require('../creator-service/lib/cdgrender.js');
const E = require('../creator-service/lib/editor.js');

const SERVICE_DIR = path.join(__dirname, '..', 'creator-service');

// --- planPages geometry (stub rasterizer) ----------------
// Same stub shape as creator-sc-pitch.test.js: word
// bitmaps `height` rows tall, 11px per character.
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

// --- Breaks in pagination --------------------------------

test('breaks: pageBreak forces a new page with room to spare', () => {
    const lines = mkLines(4, 5);
    lines[2].pageBreak = true;
    const pages = R.planPages(lines, stubRaster(24), 6);
    assert.deepEqual(pages.map((p) => p.lines.length), [2, 2], 'four lines that fit one page split 2 + 2 at the break');
    assert.strictEqual(pages[1].lines[0], lines[2], 'the second page starts at the break line');
});

test('breaks: pageBreakAfter on the previous line forces the same split', () => {
    const lines = mkLines(4, 5);
    lines[1].pageBreakAfter = true;
    const pages = R.planPages(lines, stubRaster(24), 6);
    assert.deepEqual(pages.map((p) => p.lines.length), [2, 2]);
    assert.strictEqual(pages[1].lines[0], lines[2]);
});

test('breaks: a break on the first line, and consecutive breaks, mint no empty page', () => {
    const first = mkLines(4, 5);
    first[0].pageBreak = true;
    assert.deepEqual(R.planPages(first, stubRaster(24), 6).map((p) => p.lines.length), [4], 'a break before the first line is a no-op');
    const every = mkLines(3, 5);
    every.forEach((l) => { l.pageBreak = true; });
    const pages = R.planPages(every, stubRaster(24), 6);
    assert.deepEqual(pages.map((p) => p.lines.length), [1, 1, 1], 'each line on its own page, no empty page between');
    for (const p of pages) assert.ok(p.rows.length > 0, 'every page carries rows');
});

test('breaks: capacity still rules when no break is placed', () => {
    const pages = R.planPages(mkLines(15, 5), stubRaster(24), 6);
    assert.deepEqual(pages.map((p) => p.rows.length), [7, 7, 1], 'the v0.8.34 fit is unchanged without breaks');
});

// --- The flags survive the session plumbing --------------

function mkSession() {
    return {
        lines: [
            { text: 'FIRST LINE HERE', singer: 'both', words: [{ text: 'FIRST', start: 5, end: 6 }, { text: 'LINE', start: 6.2, end: 7 }, { text: 'HERE', start: 7.2, end: 8 }] },
            { text: 'SECOND LINE NOW', singer: 'both', words: [{ text: 'SECOND', start: 10, end: 11 }, { text: 'LINE', start: 11.2, end: 12 }, { text: 'NOW', start: 12.2, end: 13 }] },
            { text: '- - -', singer: 'both', words: [{ text: '-', start: 15, end: 15.5 }, { text: '-', start: 16, end: 16.5 }, { text: '-', start: 17, end: 17.5 }] },
            { text: 'LAST LINE TODAY', singer: 'both', words: [{ text: 'LAST', start: 20, end: 21 }, { text: 'LINE', start: 21.2, end: 22 }, { text: 'TODAY', start: 22.2, end: 23 }] }
        ]
    };
}

test('flags: normalizeSession preserves pageBreak and pageBreakAfter, and only when set', () => {
    const s = mkSession();
    s.lines[1].pageBreak = true;
    s.lines[3].pageBreakAfter = true;
    const n = E.normalizeSession(s);
    assert.strictEqual(n.lines[1].pageBreak, true);
    assert.strictEqual(n.lines[3].pageBreakAfter, true);
    assert.ok(!('pageBreak' in n.lines[0]), 'an unset flag stays absent, so old sessions keep their exact shape');
    assert.ok(!('pageBreakAfter' in n.lines[1]));
});

test('flags: a JSON save/load round trip keeps the breaks', () => {
    const s = mkSession();
    E.setPageBreak(s, 2, true);
    E.setPageBreakAfter(s, 3, true);
    const revived = E.normalizeSession(JSON.parse(JSON.stringify(E.normalizeSession(s))));
    assert.strictEqual(revived.lines[2].pageBreak, true, 'the break survives save -> load -> normalize');
    assert.strictEqual(revived.lines[3].pageBreakAfter, true);
    E.setPageBreak(revived, 2, false);
    assert.ok(!('pageBreak' in E.normalizeSession(revived).lines[2]), 'removing the break sticks through normalize too');
});

test('flags: the editor helpers read the gap from either side', () => {
    const s = mkSession();
    assert.strictEqual(E.pageBreakBefore(s.lines, 1), false);
    E.setPageBreakAfter(s, 0, true);
    assert.strictEqual(E.pageBreakBefore(s.lines, 1), true, 'the line above\'s after-flag marks the gap');
    E.setPageBreakAfter(s, 0, false);
    E.setPageBreak(s, 1, true);
    assert.strictEqual(E.pageBreakBefore(s.lines, 1), true, 'the line\'s own before-flag marks the gap');
    assert.strictEqual(E.pageBreakBefore(s.lines, 0), false, 'nothing sits above the first line');
});

test('flags: splitLine hands a break-after to the second half', () => {
    const s = mkSession();
    E.setPageBreakAfter(s, 0, true);
    const at = E.splitLine(s, 0, 1);
    assert.strictEqual(at, 1);
    assert.ok(!('pageBreakAfter' in s.lines[0]), 'the first half no longer carries it');
    assert.strictEqual(s.lines[1].pageBreakAfter, true, 'the break still falls after the whole original line');
});

test('flags: sessionToRenderLines carries the breaks onto sung and count-in render lines', () => {
    const s = E.normalizeSession((() => { const x = mkSession(); x.lines[1].pageBreak = true; x.lines[2].pageBreak = true; x.lines[3].pageBreakAfter = true; return x; })());
    const rl = R.sessionToRenderLines(s, 30);
    assert.strictEqual(rl.length, 4);
    assert.strictEqual(rl[1].pageBreak, true, 'sung line carries its break');
    assert.strictEqual(rl[2].pageBreak, true, 'count-in line carries its break');
    assert.strictEqual(rl[2].countIn, true);
    assert.strictEqual(rl[3].pageBreakAfter, true);
    assert.ok(!('pageBreak' in rl[0]));
});

test('flags: breaks move no timings', () => {
    const plain = R.sessionToRenderLines(E.normalizeSession(mkSession()), 30);
    const broken = R.sessionToRenderLines(E.normalizeSession((() => { const x = mkSession(); x.lines[1].pageBreak = true; x.lines[3].pageBreakAfter = true; return x; })()), 30);
    const timings = (lines) => lines.map((l) => [l.start, l.end, l.words.map((w) => [w.start, w.end])]);
    assert.deepEqual(timings(broken), timings(plain), 'every line and word timing is identical with breaks placed');
    const pages = R.planPages(broken, stubRaster(24), 6);
    assert.deepEqual(pages.map((p) => p.lines.length), [1, 3], 'and the break still splits the pages');
});

// --- Vertical centering ------------------------------------
// Default band: 24-row bitmaps, bandTiles 2, stride 2.
// The text area spans tile rows 2..16 (15 rows). A page
// of n display rows spans (n - 1) * 2 + 2 tile rows; half
// the slack, floored, goes above it.

test('centering: a short page floats to the middle, a full page stays put', () => {
    const two = R.planPages(mkLines(2, 5), stubRaster(24), 6);
    assert.deepEqual(two[0].rows.map((r) => r.row), [7, 9], 'two lines: block spans 4 tile rows, slack 11, 5 above -> rows 7 and 9');
    const seven = R.planPages(mkLines(7, 5), stubRaster(24), 6);
    assert.deepEqual(seven[0].rows.map((r) => r.row), [2, 4, 6, 8, 10, 12, 14], 'seven lines: block spans 14 of 15 tile rows, no slack worth moving for');
    const one = R.planPages(mkLines(1, 5), stubRaster(24), 6);
    assert.deepEqual(one[0].rows.map((r) => r.row), [8], 'one line sits at the middle row');
});

test('centering: the pitch inside a page is unchanged, and the block stays inside the text area', () => {
    const pages = R.planPages(mkLines(3, 5), stubRaster(24), 6);
    const rows = pages[0].rows.map((r) => r.row);
    assert.deepEqual(rows, [6, 8, 10], 'three lines: block spans 6, slack 9, 4 above');
    for (let i = 1; i < rows.length; i++) assert.strictEqual(rows[i] - rows[i - 1], 2, 'rows still stride by the band itself');
    const lastBandEnd = rows[rows.length - 1] + 1;
    assert.ok(rows[0] >= 2 && lastBandEnd <= 16, 'the centred block keeps both canvas margins');
    // Above and below slack differ by at most the odd tile.
    assert.ok(Math.abs((rows[0] - 2) - (16 - lastBandEnd)) <= 1, 'the block is centred within a tile row');
});

test('centering: every page centres on its own line count', () => {
    const lines = mkLines(9, 5);
    lines[7].pageBreak = true;
    const pages = R.planPages(lines, stubRaster(24), 6);
    assert.deepEqual(pages.map((p) => p.rows.length), [7, 2]);
    assert.deepEqual(pages[0].rows.map((r) => r.row), [2, 4, 6, 8, 10, 12, 14], 'the full page stays top-anchored');
    assert.deepEqual(pages[1].rows.map((r) => r.row), [7, 9], 'the broken-off two-line page centres on its own count');
});

test('centering: a compiled two-line page inks in the centred band, not at the old top anchor', () => {
    const lines = mkLines(2, 5).map((l) => Object.assign({ unsung: 7, sung: 10 }, l));
    const cdg = R.buildCdg({ lines, durationSec: 20, palette: R.buildPalette({}) });
    // Just after the second line starts the whole page is
    // drawn; scan the frame for ink rows.
    const frame = R.renderFrameAt(Buffer.from(cdg), 12);
    let minY = Infinity, maxY = -Infinity;
    for (let y = 0; y < frame.height; y++) {
        for (let x = 0; x < frame.width; x++) {
            if (frame.pixels[y * frame.width + x] !== 0) { if (y < minY) minY = y; if (y > maxY) maxY = y; }
        }
    }
    assert.ok(minY !== Infinity, 'the page drew ink');
    const minTile = Math.floor(minY / 12), maxTile = Math.floor(maxY / 12);
    assert.ok(minTile >= 6 && maxTile <= 10, 'ink sits in the centred bands (tile rows 7-10), got tiles ' + minTile + '-' + maxTile);
    assert.ok(minTile > 3, 'nothing inks up at the old top anchor (tile rows 2-3)');
});

// --- Editor page wiring ------------------------------------

test('editor: the Sync Editor opens in Lines mode', () => {
    const js = fs.readFileSync(path.join(SERVICE_DIR, 'public', 'editor.js'), 'utf8');
    assert.ok(/let mode = 'lines';/.test(js), 'the mode state starts at lines (Bruce starts with lines, fine-tunes with words)');
    assert.ok(!/let mode = 'words';/.test(js), 'words is no longer the initial mode');
});

test('editor: the mode select pre-selects Lines', () => {
    const html = fs.readFileSync(path.join(SERVICE_DIR, 'public', 'editor.html'), 'utf8');
    assert.ok(/<option value="lines" selected>Lines<\/option>/.test(html), 'the Lines option is the selected one');
    assert.ok(!/<option value="words" selected>/.test(html), 'Words is not pre-selected');
});

test('editor: every line carries Break above / Break below, and breaks render as a divider', () => {
    const js = fs.readFileSync(path.join(SERVICE_DIR, 'public', 'editor.js'), 'utf8');
    assert.ok(js.includes("mkBtn('Break above'"), 'a Break above button is built per line');
    assert.ok(js.includes("mkBtn('Break below'"), 'a Break below button is built per line');
    assert.ok(js.includes('E.setPageBreak(session, li'), 'Break above writes the line\'s own flag through the model');
    assert.ok(js.includes('E.setPageBreakAfter(session, li'), 'Break below on the last line writes the after-flag');
    assert.ok(js.includes('pageBreakRow'), 'the divider row is rendered');
    assert.ok(js.includes('Remove break'), 'the divider carries its own remove button');
    const html = fs.readFileSync(path.join(SERVICE_DIR, 'public', 'editor.html'), 'utf8');
    assert.ok(html.includes('.pageBreakRow'), 'the divider has styling');
});
