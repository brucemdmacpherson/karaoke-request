// Standalone Creator step 7: title card + packaging.
// Pins the built CDG palette (card colours, the editor's
// pinned singer pairs, logo slots), the composed title tiles
// (text + placed logo, per-colour XOR tiles), the session ->
// render-line conversion (count-in default windows, singer
// pairs, untimed lines dropped), a full .cdg round-trip
// through the PLAYER's own decoder (title visible during the
// intro, word sweep flipping pixels to the sung colour), and
// the Packager end to end (128k encode via a fake runner, zip
// contents, package record, bridge registration recorded —
// and honestly absent when the bridge is not configured).
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const R = require('../creator-service/lib/cdgrender.js');
const { Packager, validateCard } = require('../creator-service/lib/package.js');
const { JobStore } = require('../creator-service/lib/jobs.js');
const CdgDecoder = require('../public/player/lib/cdg.js');

const SESSION = { lines: [
    { text: '- - - -', singer: 'both', words: [] },
    { text: 'Hello world again', singer: 'singer1', words: [
        { text: 'Hello', start: 6, end: 6.5 }, { text: 'world', start: 6.6, end: 7.1 }, { text: 'again', start: 7.2, end: 8 }] },
    { text: 'Second line here', singer: 'both', words: [
        { text: 'Second', start: 9, end: 9.5 }, { text: 'line', start: 9.6, end: 10 }, { text: 'here', start: 10.1, end: 10.8 }] },
    { text: 'Untimed tail', singer: 'both', words: [{ text: 'Untimed', start: null, end: null }] }
] };

test('package palette: card colours, pinned singer pairs, logo slots', () => {
    const pal = R.buildPalette({ bgHex: '#102030', titleHex: '#ffffff', logoColours: [[255, 0, 0], '#00ff00'] });
    assert.deepEqual(pal[0], [1, 2, 3], 'background at index 0, 4-bit quantized');
    assert.deepEqual(pal[3], [15, 15, 15], 'title text colour at index 3');
    assert.deepEqual(pal[7], [15, 15, 15], 'both unswept #ffffff');
    assert.deepEqual(pal[10], [15, 7, 0], 'both swept #ff7700 (v0.8.32)');
    assert.deepEqual(pal[4], [11, 13, 15], 'singer1 unswept #bfdbfe');
    assert.deepEqual(pal[12], [3, 8, 15], 'singer1 swept #3b82f6');
    assert.deepEqual(pal[5], [15, 12, 14], 'singer2 unswept #fbcfe8');
    assert.deepEqual(pal[13], [14, 4, 9], 'singer2 swept #ec4899');
    assert.deepEqual(pal[R.LOGO_SLOTS[0]], [15, 0, 0], 'first logo colour in the first logo slot');
    assert.deepEqual(pal[R.LOGO_SLOTS[1]], [0, 15, 0], 'second logo colour in the second logo slot');
});

test('package title tiles: text in the title colour, logo pixels in their slot', () => {
    const logo = { width: 6, height: 12, indices: new Uint8Array(72).fill(R.LOGO_SLOTS[0]) };
    const tiles = R.composeTitleTiles({
        card: { artist: 'Dean Summerwind', title: 'Parked By The Lake', extraLine: 'Karaoke', logoX: 200, logoY: 100 },
        logo
    });
    assert.ok(tiles.length > 10, 'the card composes to many tiles');
    assert.ok(tiles.some((t) => t.colour === R.TITLE_COLOUR), 'text tiles carry the title colour');
    const logoTiles = tiles.filter((t) => t.colour === R.LOGO_SLOTS[0]);
    assert.ok(logoTiles.length >= 1, 'the placed logo produces tiles in its slot colour');
    // Logo at x=200 -> canvas tile column 1 + floor(200/6) = 34.
    assert.ok(logoTiles.every((t) => t.col >= 34), 'logo tiles sit at the placed position');
});

test('package render lines: count-in window, singer pairs, untimed dropped', () => {
    const lines = R.sessionToRenderLines(SESSION, 12);
    assert.equal(lines.length, 3, 'the untimed line is dropped');
    const ci = lines[0];
    assert.equal(ci.countIn, true);
    assert.equal(ci.end, 6, 'count-in window ends where the next sung line begins');
    assert.equal(ci.words.length, 4, 'one marker per dash');
    assert.ok(ci.words[0].start < ci.words[1].start && ci.words[3].end <= 6, 'markers take equal shares in order');
    assert.equal(lines[1].unsung, 4, 'singer1 unswept index');
    assert.equal(lines[1].sung, 12, 'singer1 swept index');
    assert.equal(lines[2].unsung, 7, 'both unswept index');
});

function decodeAt(cdg, seconds) {
    const dec = CdgDecoder.createDecoder();
    const upto = Math.min(Math.floor(cdg.length / 24), Math.round(seconds * 300));
    dec.processRange(cdg, 0, upto);
    return dec;
}
function countColour(dec, colour) {
    let n = 0;
    for (let i = 0; i < dec.pixels.length; i++) if (dec.pixels[i] === colour) n++;
    return n;
}

test('package cdg: round-trips through the player decoder (title, then word sweep)', () => {
    const palette = R.buildPalette({ bgHex: '#000000', titleHex: '#ffffff', logoColours: [] });
    const titleTiles = R.composeTitleTiles({ card: { artist: 'Dean Summerwind', title: 'Parked By The Lake', extraLine: '', logoX: 0, logoY: 0 } });
    // A dedicated session whose first page draws at 3.5s (the
    // title card's window); the count-in sits before line 2.
    const rtSession = { lines: [
        { text: 'Hello world again', singer: 'singer1', words: [
            { text: 'Hello', start: 6, end: 6.5 }, { text: 'world', start: 6.6, end: 7.1 }, { text: 'again', start: 7.2, end: 8 }] },
        { text: '- - - -', singer: 'both', words: [] },
        { text: 'Second line here', singer: 'both', words: [
            { text: 'Second', start: 9, end: 9.5 }, { text: 'line', start: 9.6, end: 10 }, { text: 'here', start: 10.1, end: 10.8 }] }
    ] };
    const lines = R.sessionToRenderLines(rtSession, 12);
    const cdg = R.buildCdg({ lines, durationSec: 12, palette, titleTiles });
    assert.equal(cdg.length % 24, 0, 'whole packets');
    assert.ok(cdg.length >= 12 * 300 * 24, 'the stream covers the song duration');
    const duringTitle = decodeAt(cdg, 1.0);
    assert.ok(countColour(duringTitle, R.TITLE_COLOUR) > 50, 'the title card is on screen during the intro');
    // The lyric events below sit on the PACKAGE timeline
    // (v0.8.37): the compiled stream carries every authored
    // time + TIMING_SHIFT_S, so the decode instants shift
    // with the words they watch. The title card above does
    // not move — it still opens at TITLE_AT_S.
    const S = R.TIMING_SHIFT_S;
    const beforeSweep = decodeAt(cdg, 6.05 + S);
    const afterFirstWord = decodeAt(cdg, 6.55 + S);
    assert.ok(countColour(afterFirstWord, 12) > countColour(beforeSweep, 12),
        'the first word flips to the singer1 swept colour as its window passes');
    const afterCountIn = decodeAt(cdg, 8.9 + S);
    assert.ok(countColour(afterCountIn, 10) > 0, 'count-in markers have lit (both swept colour) before the line');
});

test('package cdg: a set title card opens an instant-start song (2s hold, first page clamped)', () => {
    const palette = R.buildPalette({ bgHex: '#000000', titleHex: '#ffffff', logoColours: [] });
    const titleTiles = R.composeTitleTiles({ card: { artist: 'Dean Summerwind', title: 'Parked By The Lake', extraLine: '', logoX: 0, logoY: 0 } });
    // Bruce's case: the first word starts at 0, so the first
    // page wants to draw at ~0s — the old gate dropped the
    // card outright. The card must still open the package.
    const instant = { lines: [
        { text: 'Hello world', singer: 'both', words: [
            { text: 'Hello', start: 0, end: 0.5 }, { text: 'world', start: 0.6, end: 1.1 }] }
    ] };
    const lines = R.sessionToRenderLines(instant, 6);
    const report = {};
    const cdg = R.buildCdg({ lines, durationSec: 6, palette, titleTiles, report });
    assert.equal(report.titleCardIncluded, true, 'the set card is reported included');
    const duringCard = decodeAt(cdg, 1.0);
    assert.ok(countColour(duringCard, R.TITLE_COLOUR) > 50, 'the card is on screen at 1s');
    const lateCard = decodeAt(cdg, R.TITLE_AT_S + R.TITLE_HOLD_S - 0.1);
    assert.ok(countColour(lateCard, R.TITLE_COLOUR) > 50, 'the card still holds just before its 2s are up');
    assert.equal(countColour(lateCard, 7), 0, 'the first page has not drawn over the card yet');
    assert.equal(countColour(lateCard, 10), 0, 'no swept lyric pixels before the page');
    assert.equal(countColour(lateCard, 13), 0, 'no ghost sweep pixels over the card (7 ^ 10)');
    const afterCard = decodeAt(cdg, R.TITLE_AT_S + R.TITLE_HOLD_S + 0.3);
    assert.ok(countColour(afterCard, 7) + countColour(afterCard, 10) > 0, 'the first page appears right after the card');
    // Control: no card set, no clamp — the same song's page
    // draws at its natural ~0s.
    const bareReport = {};
    const bare = R.buildCdg({ lines, durationSec: 6, palette, report: bareReport });
    assert.equal(bareReport.titleCardIncluded, false);
    const early = decodeAt(bare, 0.5);
    assert.ok(countColour(early, 7) + countColour(early, 10) > 0, 'without a card the page draws immediately');
});

// Deterministic wide rasterizer for the fit fixtures: a
// solid ink band, 12px per character, so natural widths are
// exact arithmetic.
function wideRaster(word) {
    const width = String(word || '').length * 12;
    const rows = [];
    for (let y = 0; y < 24; y++) {
        const row = new Uint8Array(width);
        if (y >= 6 && y <= 17) row.fill(1);
        rows.push(row);
    }
    return { width, rows };
}

// Densest rasterizer for the draw-ahead fixtures: solid
// ink in all 24 rows, 12px per character, so a full-width
// row inks every tile it touches.
function denseRaster(word) {
    const width = String(word || '').length * 12;
    const rows = [];
    for (let y = 0; y < 24; y++) rows.push(new Uint8Array(width).fill(1));
    return { width, rows };
}

// Stream-level packet inspection: one entry per 24-byte
// slot ({ inst, c0, c1, row, col } for a graphics packet,
// null for filler), so a test can assert WHERE in the
// stream a packet landed, not just what the screen shows.
function packetSlots(cdg) {
    const out = [];
    for (let i = 0; i < cdg.length / 24; i++) {
        const o = i * 24;
        if (cdg[o] !== 0x09) { out.push(null); continue; }
        out.push({ inst: cdg[o + 1] & 0x3F, c0: cdg[o + 4] & 0x0F, c1: cdg[o + 5] & 0x0F, row: cdg[o + 6] & 0x1F, col: cdg[o + 7] & 0x3F });
    }
    return out;
}
// Slots of the memory-preset packets (instruction 1):
// entry 0 is the stream-init preset at t=0; the rest are
// the page draws, in page order.
function presetSlots(slots) {
    const out = [];
    slots.forEach((s, i) => { if (s && s.inst === 1) out.push(i); });
    return out;
}
// A page's draw burst at its preset slot: the preset plus
// the run of normal tile packets (instruction 6) right
// after it, and the slot of the first XOR (sweep) packet
// at or after the burst (skipping filler slots).
function burstAt(slots, presetSlot) {
    let n = 0;
    while (slots[presetSlot + 1 + n] && slots[presetSlot + 1 + n].inst === 6) n++;
    let sw = presetSlot + 1 + n;
    while (sw < slots.length && !(slots[sw] && slots[sw].inst === 38)) sw++;
    return { packets: 1 + n, firstSweep: sw < slots.length ? sw : -1 };
}

// Ink bounds within a screen-row band, in decoder pixels
// (the canvas sits at offset x=6, so a rendered width is
// right - left + 1 and the canvas centre is x=150).
function bandInk(dec, colours, y0, y1) {
    let left = -1, right = -1;
    for (let y = y0; y <= y1; y++) {
        for (let x = 0; x < 300; x++) {
            if (colours.indexOf(dec.pixels[y * 300 + x]) >= 0) {
                if (left < 0 || x < left) left = x;
                if (x > right) right = x;
            }
        }
    }
    return left < 0 ? { left: -1, right: -1, width: 0 } : { left, right, width: right - left + 1 };
}
function countColourBand(dec, colour, y0, y1) {
    let n = 0;
    for (let y = y0; y <= y1; y++) {
        for (let x = 0; x < 300; x++) if (dec.pixels[y * 300 + x] === colour) n++;
    }
    return n;
}
// Screen-row band (decoder y range) for display row k
// of a page holding pageRows display rows: the band is
// 2 tile rows (the stride is the band itself since
// v0.8.34), and since v0.8.35 the page's block is
// centred vertically — the first row's tile row is
// FIRST_LINE_ROW (2) plus half the slack between the
// block ((pageRows - 1) * 2 + 2 tile rows) and the text
// area's 15 tile rows, floored.
function pageAnchor(pageRows) { return 2 + Math.floor((15 - ((pageRows - 1) * 2 + 2)) / 2); }
function rowBand(k, pageRows) { const y = (pageAnchor(pageRows) + 2 * k) * 12; return [y, y + 23]; }

test('package cdg: an over-wide line wraps at a word boundary, every row centred, nothing squeezed', () => {
    const palette = R.buildPalette({ bgHex: '#000000', titleHex: '#ffffff', logoColours: [] });
    // Line A natural width: 23 chars x 12 + 5 spaces x 10 =
    // 326 — over the safe width. Wrapping breaks it after
    // THE (cumulative 256 <= 276; WORST would reach 326), so
    // row 1 is 256 wide and row 2 is WORST alone (60). Line B
    // (118) joins the same page as its third row. No page
    // scale may engage: wrapping, not shrinking, does the fit.
    const lineA = { text: 'BEFORE I LEAD WITH THE WORST', start: 5, end: 7.6, unsung: 7, sung: 10, words: [
        { text: 'BEFORE', start: 5, end: 5.4 }, { text: 'I', start: 5.5, end: 5.7 },
        { text: 'LEAD', start: 5.8, end: 6.2 }, { text: 'WITH', start: 6.3, end: 6.7 },
        { text: 'THE', start: 6.8, end: 7.0 }, { text: 'WORST', start: 7.1, end: 7.6 }] };
    const lineB = { text: 'SHORT LINE', start: 8, end: 8.9, unsung: 4, sung: 12, words: [
        { text: 'SHORT', start: 8, end: 8.4 }, { text: 'LINE', start: 8.5, end: 8.9 }] };
    const report = {};
    const cdg = R.buildCdg({ lines: [lineA, lineB], durationSec: 12, palette, rasterizeWord: wideRaster, spacePx: 10, report });
    assert.deepEqual(report.pageScales, [1], 'wrapping fits the page: no squeeze anywhere');
    assert.deepEqual(report.pageRows, [3], 'the page holds A row 1, A row 2, then B');
    const dec = decodeAt(cdg, 10);
    const [a1y0, a1y1] = rowBand(0, 3);
    const row1 = bandInk(dec, [7, 10], a1y0, a1y1);
    assert.equal(row1.width, 256, 'row 1 ends at the word boundary before WORST');
    assert.ok(Math.abs((row1.left + row1.right) / 2 - 150) <= 6, 'row 1 is centred on the canvas');
    const [a2y0, a2y1] = rowBand(1, 3);
    const row2 = bandInk(dec, [7, 10], a2y0, a2y1);
    assert.equal(row2.width, 60, 'row 2 is WORST alone at natural size');
    assert.ok(Math.abs((row2.left + row2.right) / 2 - 150) <= 6, 'row 2 is centred');
    const [by0, by1] = rowBand(2, 3);
    const rowB = bandInk(dec, [4, 12], by0, by1);
    assert.equal(rowB.width, 118, 'the short line renders at its exact natural width (no page-wide shrink)');
    assert.ok(Math.abs((rowB.left + rowB.right) / 2 - 150) <= 6, 'the short line is centred too');
});

test('package cdg: a normal-width page renders unscaled, centred, on its timing', () => {
    const palette = R.buildPalette({ bgHex: '#000000', titleHex: '#ffffff', logoColours: [] });
    // Natural width: 15 chars x 12 + 2 spaces x 10 = 200,
    // inside the safe width: no wrap, no squeeze — only the
    // centring moves it.
    const line = { text: 'FIFTEEN LETTER GO', start: 3, end: 4.4, unsung: 7, sung: 10, words: [
        { text: 'FIFTEEN', start: 3, end: 3.5 }, { text: 'LETTER', start: 3.6, end: 4.0 },
        { text: 'GO', start: 4.1, end: 4.4 }] };
    const report = {};
    const cdg = R.buildCdg({ lines: [line], durationSec: 8, palette, rasterizeWord: wideRaster, spacePx: 10, report });
    assert.deepEqual(report.pageScales, [1], 'no page is scaled');
    assert.deepEqual(report.pageRows, [1], 'one line, one row');
    const [y0, y1] = rowBand(0, 1);
    const early = decodeAt(cdg, 0.4);
    assert.equal(bandInk(early, [7, 10], y0, y1).width, 0, 'nothing draws before the page lead-in (timing unchanged)');
    const dec = decodeAt(cdg, 6);
    const ink = bandInk(dec, [7, 10], y0, y1);
    assert.equal(ink.width, 200, 'the line renders at its exact natural width');
    assert.ok(Math.abs((ink.left + ink.right) / 2 - 150) <= 6, 'and it is centred on the canvas');
});

test('package cdg: pages are packed by rows — a line never splits across pages', () => {
    const palette = R.buildPalette({ bgHex: '#000000', titleHex: '#ffffff', logoColours: [] });
    // Three lines, each 13 words of 3 chars (36px, gap 10):
    // six words fit a row (266), so each line wraps to 3
    // rows (6 + 6 + 1). Two lines take 6 of page 1's 7
    // rows (the v0.8.34 fit capacity); the third line
    // would take the page to 9, so it starts page 2, whole.
    const mk = (singer, start, tag) => {
        const words = [];
        for (let i = 0; i < 13; i++) words.push({ text: tag + i, start: start + i * 0.28, end: start + i * 0.28 + 0.22 });
        return { text: words.map((w) => w.text).join(' '), start, end: start + 3.58, unsung: singer[0], sung: singer[1], words };
    };
    const l1 = mk([4, 12], 5, 'AA');
    const l2 = mk([7, 10], 10, 'BB');
    const l3 = mk([5, 13], 22, 'CC');
    const report = {};
    const cdg = R.buildCdg({ lines: [l1, l2, l3], durationSec: 28, palette, rasterizeWord: wideRaster, spacePx: 10, report });
    assert.deepEqual(report.pageRows, [6, 3], 'page 1 holds two wrapped lines; the third line opens page 2');
    assert.deepEqual(report.pageScales, [1, 1], 'no page needed the shrink backstop');
    // Decode instants ride the package timeline (v0.8.37):
    // authored + TIMING_SHIFT_S, as in the round-trip test.
    const mid = decodeAt(cdg, 15 + R.TIMING_SHIFT_S);
    assert.equal(countColour(mid, 5) + countColour(mid, 13), 0, 'the third line is not on page 1');
    const [r6y0, r6y1] = rowBand(5, 6);
    assert.ok(bandInk(mid, [7, 10], r6y0, r6y1).width > 0, 'page 1 row 6 is the second line\'s last wrapped row (the line was not split)');
    const late = decodeAt(cdg, 21 + R.TIMING_SHIFT_S);
    assert.ok(countColour(late, 5) > 0, 'the third line appears on page 2 at its lead-in');
});

test('package cdg: the sweep follows words across wrapped rows', () => {
    const palette = R.buildPalette({ bgHex: '#000000', titleHex: '#ffffff', logoColours: [] });
    // One line, 7 words of 3 chars: words 1-6 on row 1,
    // word 7 alone on row 2. Each word must flip on its own
    // row, in its own window.
    const starts = [5.0, 5.4, 5.8, 6.2, 6.6, 7.0, 7.4];
    const words = starts.map((s, i) => ({ text: 'W' + i + 'X', start: s, end: s + (i === 6 ? 0.4 : 0.3) }));
    const line = { text: words.map((w) => w.text).join(' '), start: 5, end: 7.8, unsung: 7, sung: 10, words };
    const report = {};
    const cdg = R.buildCdg({ lines: [line], durationSec: 10, palette, rasterizeWord: wideRaster, spacePx: 10, report });
    assert.deepEqual(report.pageRows, [2], 'the line wrapped to two rows on one page');
    const [r1y0, r1y1] = rowBand(0, 2);
    const [r2y0, r2y1] = rowBand(1, 2);
    const before7 = decodeAt(cdg, 7.35 + R.TIMING_SHIFT_S);
    assert.ok(countColourBand(before7, 10, r1y0, r1y1) > 0, 'row 1 words have swept by their windows');
    assert.equal(countColourBand(before7, 10, r2y0, r2y1), 0, 'the row 2 word has not swept before its window');
    const after7 = decodeAt(cdg, 7.9 + R.TIMING_SHIFT_S);
    assert.ok(countColourBand(after7, 10, r2y0, r2y1) > 0, 'the row 2 word sweeps in its own window, on its own row');
});

test('package cdg: the shrink backstop still covers what wrapping cannot fit', () => {
    const palette = R.buildPalette({ bgHex: '#000000', titleHex: '#ffffff', logoColours: [] });
    // (a) A single word wider than the safe width (30 chars
    // x 12 = 360) cannot wrap; it sits alone on its row and
    // the page scale squeezes the page to fit it.
    const wide = { text: 'WIDE GO', start: 5, end: 6.4, unsung: 7, sung: 10, words: [
        { text: 'X'.repeat(30), start: 5, end: 6 }, { text: 'GO', start: 6.1, end: 6.4 }] };
    const reportA = {};
    const cdgA = R.buildCdg({ lines: [wide], durationSec: 10, palette, rasterizeWord: wideRaster, spacePx: 10, report: reportA });
    assert.ok(Math.abs(reportA.pageScales[0] - R.SAFE_TEXT_PX / 360) < 1e-9, 'the wide word sets the backstop scale');
    const [wy0, wy1] = rowBand(0, 2);
    const decA = decodeAt(cdgA, 8);
    const inkA = bandInk(decA, [7, 10], wy0, wy1);
    assert.ok(inkA.width <= R.SAFE_TEXT_PX && inkA.width >= R.SAFE_TEXT_PX - 6, 'the squeezed row fits the safe width, got ' + inkA.width);
    // (b) A line that would wrap past the page's 7-row
    // budget (57 short words: 8 per row = 8 rows) is kept
    // whole on one row and scaled to the legibility floor.
    const words = [];
    for (let i = 0; i < 57; i++) words.push({ text: 'AB', start: 3 + i * 0.2, end: 3 + i * 0.2 + 0.15 });
    const longLine = { text: words.map((w) => w.text).join(' '), start: 3, end: 14.35, unsung: 7, sung: 10, words };
    const reportB = {};
    R.buildCdg({ lines: [longLine], durationSec: 16, palette, rasterizeWord: wideRaster, spacePx: 10, report: reportB });
    assert.deepEqual(reportB.pageRows, [1], 'the over-budget line stays whole on one row');
    assert.deepEqual(reportB.pageScales, [R.MIN_PAGE_SCALE], 'and the backstop scale is the floor');
});

test('package cdg: an over-wide count-in line wraps too', () => {
    const palette = R.buildPalette({ bgHex: '#000000', titleHex: '#ffffff', logoColours: [] });
    // 16 dashes: 13 fit a row (13 x 12 + 12 x 10 = 276), the
    // remaining 3 wrap to a second row; the sung line takes
    // the page's third row. No scaling anywhere. Since
    // v0.8.32 the dashes are pips: under wideRaster a pip
    // cell is max(its 12px dash advance, its 12px cap
    // band) = 12px, the same word width the glyph had, so
    // the wrap lands where it always did. The frame is
    // read at 2.5s, inside the plateau the package
    // timeline (v0.8.37) leaves: the group's draw burst
    // starts at 0.412s (the shifted first dash, 2.912s,
    // minus the ordinary lead) and lands well before
    // 2.5s, and the first pip's disappearance does not
    // begin until its window opens at 2.912s — a pip
    // disappears as its window runs, so the rows' full
    // extent is only visible in that plateau. (Before
    // v0.8.37 the same plateau sat at the stream's head
    // and the frame was read at 0.3s.)
    const session = { lines: [
        { text: '- - - - - - - - - - - - - - - -', singer: 'both', words: [] },
        { text: 'Hello world', singer: 'both', words: [
            { text: 'Hello', start: 6, end: 6.5 }, { text: 'world', start: 6.6, end: 7.1 }] }
    ] };
    const lines = R.sessionToRenderLines(session, 12);
    const report = {};
    const cdg = R.buildCdg({ lines, durationSec: 12, palette, rasterizeWord: wideRaster, spacePx: 10, report });
    assert.deepEqual(report.pageScales, [1], 'the count-in wrapped: no squeeze');
    assert.deepEqual(report.pageRows, [3], 'two count-in rows plus the sung line');
    const dec = decodeAt(cdg, 2.5);
    const [c1y0, c1y1] = rowBand(0, 3);
    const first = bandInk(dec, [7, 10], c1y0, c1y1);
    assert.equal(first.width, R.SAFE_TEXT_PX, 'the first count-in row fills the safe width exactly');
    const [c2y0, c2y1] = rowBand(1, 3);
    assert.equal(bandInk(dec, [7, 10], c2y0, c2y1).width, 56, 'the remaining dashes wrapped to the second row');
});

test('package cdg: draw-ahead — a dense page is scheduled from its packet count, first sweep on time', () => {
    const palette = R.buildPalette({ bgHex: '#000000', titleHex: '#ffffff', logoColours: [] });
    // Four full-width rows, every tile inked (a single
    // row's burst is bounded by the tile geometry — 48
    // tile columns x 2 tile rows = 96 tiles at most — and
    // this fixture's rows carry 92). Since v0.8.11 the
    // draw is staggered per line group, so the burst at
    // the preset is the FIRST group only (the preset plus
    // the first row's 92 tiles); the scheduler sizes each
    // group's lead from its own count, and the render
    // report's per-page draw time keeps its v0.8.10
    // meaning for that first group. (Pages hold up to
    // seven rows since v0.8.34; the per-group burst at
    // the preset is what this fixture pins, and it does
    // not depend on how many groups share the page.)
    const mk = (start) => {
        const w = { text: 'X'.repeat(23), start, end: start + 2 };
        return { text: w.text, start, end: start + 2, unsung: 7, sung: 10, words: [w] };
    };
    const lines = [mk(10), mk(12.5), mk(15), mk(17.5)];
    const report = {};
    const cdg = R.buildCdg({ lines, durationSec: 25, palette, rasterizeWord: denseRaster, spacePx: 0, report });
    const slots = packetSlots(cdg);
    const presets = presetSlots(slots);
    const burst = burstAt(slots, presets[1]);
    assert.equal(burst.packets, 93, 'the preset plus the first line group\'s 92 tiles');
    assert.equal(report.pageDrawSeconds[0], Math.round(burst.packets / R.PACKETS_PER_SECOND * 1000) / 1000,
        'the reported draw time is the first group\'s actual emitted packet count over the packet rate');
    assert.equal(report.pageDrawSeconds[0], 0.31);
    assert.deepEqual(report.pageLineDrawSeconds[0], [0.31, 0.307, 0.307, 0.307],
        'every group is counted separately: the first carries the preset, the rest are 92 tiles each');
    assert.ok(report.pageLineSlips[0].every((s) => s <= 0), 'with room to draw ahead, every line sweeps on time');
    // The first group's burst (0.31s) plus the margin
    // still fits inside the ordinary lead, so this page
    // keeps it exactly — and because the draw was
    // scheduled ahead of the word, the first sweep packet
    // lands on its own timestamp (the first 2px step of
    // the first word's window), not at the end of the
    // burst.
    // The lead is the ordinary lead to within one packet
    // slot: the v0.8.37 shift is 873.6 slots, so the
    // slot-ceiling on draw times leaves up to a slot of
    // residue in the reported lead (2.499 for 2.5).
    assert.ok(Math.abs(report.pageDrawLeads[0] - R.PAGE_LEAD_IN_S) <= 1 / R.PACKETS_PER_SECOND + 0.001,
        'the ordinary lead covers this draw (to within the slot ceiling), got ' + report.pageDrawLeads[0]);
    // Stream slots sit on the package timeline (v0.8.37):
    // the first word's authored 10s is 10 + TIMING_SHIFT_S
    // in the stream, and its draw one lead before that.
    assert.equal(presets[1], Math.round((10 + R.TIMING_SHIFT_S - R.PAGE_LEAD_IN_S) * R.PACKETS_PER_SECOND), 'the draw starts one lead before the first word');
    const firstStepT = 10 + R.TIMING_SHIFT_S + 2 * (2 / 276); // word window (10+S)..(12+S), span 276px, first front step at x=2
    assert.ok(Math.abs(burst.firstSweep - Math.round(firstStepT * R.PACKETS_PER_SECOND)) <= 1,
        'the first sweep packet lands at its word-start step within one packet slot');
    const early = decodeAt(cdg, 10.1 + R.TIMING_SHIFT_S);
    assert.ok(countColour(early, 10) > 0, 'the first word is already sweeping just after its start');
});

// Two pages back to back: page 1 fills the row budget
// (seven dense lines, v0.8.34) and its last word ends at
// 12.5; page 2 (seven dense lines) has its first word at
// 12.8, only 0.3s later. Shared by the residue test and
// the no-early-draw test.
function backToBackCdg() {
    const palette = R.buildPalette({ bgHex: '#000000', titleHex: '#ffffff', logoColours: [] });
    const one = (start, end) => {
        const w = { text: 'X'.repeat(23), start, end };
        return { text: w.text, start, end, unsung: 7, sung: 10, words: [w] };
    };
    const lines = [
        one(2, 3.5), one(3.5, 5), one(5, 6.5), one(6.5, 8),
        one(8, 9.5), one(9.5, 11), one(11, 12.5),
        one(12.8, 14.8), one(14.8, 16.8), one(16.8, 18.8), one(18.8, 20.8),
        one(20.8, 22.8), one(22.8, 24.8), one(24.8, 26.8)
    ];
    const report = {};
    const cdg = R.buildCdg({ lines, durationSec: 29, palette, rasterizeWord: denseRaster, spacePx: 0, report });
    return { cdg, report, slots: packetSlots(cdg) };
}

test('package cdg: draw-ahead — a back-to-back page draws from the previous page\'s end, slip is only the residue', () => {
    const { cdg, report, slots } = backToBackCdg();
    const presets = presetSlots(slots);
    // The floor binds: page 2 may not draw before page 1's
    // last word ends (12.5 authored, 12.5 + TIMING_SHIFT_S
    // in the stream since v0.8.37) plus the small gap,
    // however far ahead its draw would ideally start.
    assert.equal(presets[2], Math.round((12.5 + R.TIMING_SHIFT_S + 0.05) * R.PACKETS_PER_SECOND),
        'page 2 draws at the previous page\'s end plus the gap, the earliest legal slot');
    assert.ok(Math.abs(report.pageDrawLeads[1] - 0.25) <= 1 / R.PACKETS_PER_SECOND + 0.001,
        'the effective lead is the 0.3s gap minus the 0.05 draw gap (to within the v0.8.37 slot ceiling), got ' + report.pageDrawLeads[1]);
    assert.equal(report.pageDrawSeconds[1], 0.31, 'page 2\'s first group (preset + one dense row) is the burst that matters at the boundary');
    // The first group's burst (0.31s) cannot fit the
    // 0.25s of stream before the first word (12.8), so the
    // first sweep queues right behind THAT burst — and
    // the slip is EXACTLY that overrun, the format's hard
    // limit, with nothing added by the scheduling. In
    // v0.8.10 the whole page's 1.23s burst stood in front
    // of this word and the same fixture slipped 0.98s.
    const burst = burstAt(slots, presets[2]);
    assert.equal(burst.packets, 93);
    assert.equal(burst.firstSweep, presets[2] + burst.packets, 'the first sweep follows the first group\'s burst immediately');
    const slip = (burst.firstSweep - Math.round((12.8 + R.TIMING_SHIFT_S) * R.PACKETS_PER_SECOND)) / R.PACKETS_PER_SECOND;
    assert.ok(Math.abs(slip - (burst.packets / R.PACKETS_PER_SECOND - 0.25)) < 0.01,
        'the slip is only the first group\'s unavoidable residue (its draw time minus the available gap), got ' + slip);
    assert.ok(Math.abs(report.pageLineSlips[1][0] - 0.06) <= 1 / R.PACKETS_PER_SECOND + 0.001,
        'the report carries the same residue for the first line (to within the v0.8.37 slot ceiling), got ' + report.pageLineSlips[1][0]);
    assert.ok(report.pageLineSlips[1].slice(1).every((s) => s < 0),
        'every later line of the back-to-back page draws inside the earlier lines\' singing time and sweeps on time');
});

test('package cdg: draw-ahead — an easy page keeps the 2.5s lead exactly', () => {
    const palette = R.buildPalette({ bgHex: '#000000', titleHex: '#ffffff', logoColours: [] });
    const line = { text: 'FIFTEEN LETTER GO', start: 10, end: 11.4, unsung: 7, sung: 10, words: [
        { text: 'FIFTEEN', start: 10, end: 10.5 }, { text: 'LETTER', start: 10.6, end: 11 },
        { text: 'GO', start: 11.1, end: 11.4 }] };
    const report = {};
    const cdg = R.buildCdg({ lines: [line], durationSec: 14, palette, rasterizeWord: wideRaster, spacePx: 10, report });
    const slots = packetSlots(cdg);
    const presets = presetSlots(slots);
    const burst = burstAt(slots, presets[1]);
    assert.equal(burst.packets, 65, 'a light page: 64 tiles (the word gaps leave tile columns uninked) plus the preset');
    assert.equal(report.pageDrawSeconds[0], Math.round(burst.packets / R.PACKETS_PER_SECOND * 1000) / 1000, 'the reported draw time matches the stream');
    assert.ok(report.pageDrawSeconds[0] + R.DRAW_AHEAD_MARGIN_S < R.PAGE_LEAD_IN_S, 'the draw fits well inside the ordinary lead');
    assert.ok(Math.abs(report.pageDrawLeads[0] - R.PAGE_LEAD_IN_S) <= 1 / R.PACKETS_PER_SECOND + 0.001,
        'the lead used is the ordinary lead (to within the v0.8.37 slot ceiling), got ' + report.pageDrawLeads[0]);
    assert.equal(presets[1], Math.round((10 + R.TIMING_SHIFT_S - R.PAGE_LEAD_IN_S) * R.PACKETS_PER_SECOND),
        'the draw starts exactly one ordinary lead before the first word (authored 10s, shifted by the v0.8.37 transform), as before v0.8.10');
});

test('package cdg: draw-ahead — page 1 never draws before a set title card\'s hold ends', () => {
    const palette = R.buildPalette({ bgHex: '#000000', titleHex: '#ffffff', logoColours: [] });
    const titleTiles = R.composeTitleTiles({ card: { artist: 'Dean Summerwind', title: 'Parked By The Lake', extraLine: '', logoX: 0, logoY: 0 } });
    // Instant-start song (first word at 0): the draw-ahead
    // ideal is far in the past, so the card floor decides.
    const instant = { lines: [
        { text: 'Hello world', singer: 'both', words: [
            { text: 'Hello', start: 0, end: 0.5 }, { text: 'world', start: 0.6, end: 1.1 }] }
    ] };
    const lines = R.sessionToRenderLines(instant, 6);
    const report = {};
    const cdg = R.buildCdg({ lines, durationSec: 6, palette, titleTiles, report });
    const slots = packetSlots(cdg);
    const presets = presetSlots(slots);
    const cardEnd = Math.round((R.TITLE_AT_S + R.TITLE_HOLD_S) * R.PACKETS_PER_SECOND);
    assert.ok(presets[1] >= cardEnd, 'no page draw packet precedes the card\'s hold end');
    assert.equal(presets[1], cardEnd, 'the draw starts the moment the card releases the screen');
    // Since v0.8.37 the first word sits at TIMING_SHIFT_S
    // (2.912s), past the card's end: the floor still
    // decides WHERE the draw starts (its ideal, 0.412s,
    // precedes the floor), but it costs nothing any more —
    // the lead is the buffer's remainder after the card,
    // a positive 0.612s, where the pre-buffer renderer
    // reported -2.3s (the page drawing 2.3s AFTER its
    // first word was due, the clamp this build removes).
    assert.equal(report.pageDrawLeads[0],
        Math.round((R.TIMING_SHIFT_S - (R.TITLE_AT_S + R.TITLE_HOLD_S)) * 1000) / 1000,
        'the report shows the buffer honestly: the page draws 0.612s ahead of its first word, not 2.3s behind it');
});

test('package cdg: draw-ahead — no page draws before the previous page\'s last sweep', () => {
    const { slots } = backToBackCdg();
    const presets = presetSlots(slots);
    let lastSweep1 = -1;
    for (let i = 0; i < presets[2]; i++) if (slots[i] && slots[i].inst === 38) lastSweep1 = i;
    assert.ok(lastSweep1 > 0, 'page 1 has sweep packets');
    assert.ok(lastSweep1 <= Math.round((12.5 + R.TIMING_SHIFT_S) * R.PACKETS_PER_SECOND) + 2,
        'page 1\'s last sweep lands at its last word\'s end (12.5 authored, shifted by the v0.8.37 transform), within the few slots the packer spends serialising the front\'s final same-instant packets — its own lead was ample');
    assert.ok(presets[2] > lastSweep1, 'page 2\'s draw (preset) comes strictly after page 1\'s final sweep packet');
});

// Slots of packets of one instruction within a tile-row
// band (a display row's two tile rows: display row k of
// a pageRows-row page sits at tile rows anchor + 2k and
// anchor + 2k + 1, the anchor being FIRST_LINE_ROW plus
// the v0.8.35 centring shift for that page's row count),
// at or after a starting slot — used to pin one line
// group's draw and sweep packets in the stream.
function bandSlots(slots, inst, tileRows, from) {
    const out = [];
    slots.forEach((s, i) => { if (i >= from && s && s.inst === inst && tileRows.indexOf(s.row) >= 0) out.push(i); });
    return out;
}
function displayTileRows(k, pageRows) { const a = pageAnchor(pageRows); return [a + 2 * k, a + 2 * k + 1]; }

test('package cdg: staggered draw — later lines of a back-to-back page sweep on time in the stream', () => {
    // The same back-to-back timings as the residue
    // fixture but with light lines (two short words each).
    // The dense fixture cannot carry this assertion: its
    // pages are the heaviest the format admits and their
    // total packet demand inside a line's window exceeds
    // the stream rate under ANY schedule, so a few slots
    // of queueing there are capacity, not scheduling (the
    // dense case is pinned at the schedule level by the
    // residue test's report assertions). At real-song
    // densities the stream has room, and each later line's
    // first sweep must land on its own word-start step.
    const palette = R.buildPalette({ bgHex: '#000000', titleHex: '#ffffff', logoColours: [] });
    const light = (start, end) => ({ text: 'AAAA BBBB', start, end, unsung: 7, sung: 10, words: [
        { text: 'AAAA', start, end: start + 0.9 }, { text: 'BBBB', start: start + 1.1, end }] });
    const lines = [
        light(2, 3.5), light(3.5, 5), light(5, 6.5), light(6.5, 8),
        light(8, 9.5), light(9.5, 11), light(11, 12.5),
        light(12.8, 14.8), light(14.8, 16.8), light(16.8, 18.8), light(18.8, 20.8),
        light(20.8, 22.8), light(22.8, 24.8), light(24.8, 26.8)
    ];
    const report = {};
    const cdg = R.buildCdg({ lines, durationSec: 29, palette, rasterizeWord: wideRaster, spacePx: 10, report });
    const slots = packetSlots(cdg);
    const presets = presetSlots(slots);
    assert.ok(report.pageLineSlips[1].every((s) => s < 0), 'every line of the back-to-back page is scheduled on time');
    [14.8, 16.8, 18.8].forEach((start, i) => {
        const sweeps = bandSlots(slots, 38, displayTileRows(i + 1, 7), presets[2]);
        assert.ok(sweeps.length > 0, 'line ' + (i + 2) + ' of page 2 has sweep packets');
        // First step of the first word's window: the word
        // spans 48px (4 chars x 12), the front steps 2px
        // into it over the word's 0.9s. The stream sits on
        // the package timeline (v0.8.37), so the authored
        // start shifts by TIMING_SHIFT_S.
        const firstStepT = start + R.TIMING_SHIFT_S + 0.9 * (2 / 48);
        assert.ok(Math.abs(sweeps[0] - Math.round(firstStepT * R.PACKETS_PER_SECOND)) <= 2,
            'line ' + (i + 2) + '\'s first sweep lands at its word-start step (' + start + 's) within two slots, got slot ' + sweeps[0]);
    });
});

test('package cdg: staggered draw — no sweep precedes its own group\'s last tile, no group tile precedes the previous page\'s last sweep', () => {
    const { slots } = backToBackCdg();
    const presets = presetSlots(slots);
    let lastSweep1 = -1;
    for (let i = 0; i < presets[2]; i++) if (slots[i] && slots[i].inst === 38) lastSweep1 = i;
    assert.ok(lastSweep1 > 0, 'page 1 has sweep packets');
    for (let k = 0; k < 4; k++) {
        const tiles = bandSlots(slots, 6, displayTileRows(k, 7), presets[2]);
        const sweeps = bandSlots(slots, 38, displayTileRows(k, 7), presets[2]);
        assert.ok(tiles.length > 0 && sweeps.length > 0, 'page 2 row ' + k + ' has both draw and sweep packets');
        assert.ok(tiles[0] > lastSweep1, 'page 2 row ' + k + '\'s first tile comes after page 1\'s final sweep packet');
        assert.ok(tiles[tiles.length - 1] < sweeps[0],
            'page 2 row ' + k + '\'s sweep starts only after its own group\'s last tile (no ghost XOR over an unpainted row)');
    }
});

test('package cdg: staggered draw — an easy page keeps the first group\'s 2.5s lead and every group finishes before its line', () => {
    const palette = R.buildPalette({ bgHex: '#000000', titleHex: '#ffffff', logoColours: [] });
    const mk = (text, start) => ({ text, start, end: start + 1.4, unsung: 7, sung: 10, words: [
        { text: text.split(' ')[0], start, end: start + 0.6 },
        { text: text.split(' ')[1], start: start + 0.7, end: start + 1.4 }] });
    const lines = [mk('FIRST LINE', 10), mk('SECOND LINE', 14), mk('THIRD LINE', 18)];
    const report = {};
    const cdg = R.buildCdg({ lines, durationSec: 22, palette, rasterizeWord: wideRaster, spacePx: 10, report });
    const slots = packetSlots(cdg);
    const presets = presetSlots(slots);
    assert.ok(Math.abs(report.pageDrawLeads[0] - R.PAGE_LEAD_IN_S) <= 1 / R.PACKETS_PER_SECOND + 0.001,
        'the first group keeps the ordinary lead (to within the v0.8.37 slot ceiling), got ' + report.pageDrawLeads[0]);
    assert.equal(presets[1], Math.round((10 + R.TIMING_SHIFT_S - R.PAGE_LEAD_IN_S) * R.PACKETS_PER_SECOND),
        'the page preset starts exactly one ordinary lead before the first word (authored 10s, shifted by the v0.8.37 transform), as in v0.8.10');
    assert.equal(report.pageLineDrawSeconds[0].length, 3, 'three lines, three groups');
    assert.ok(report.pageLineSlips[0].every((s) => s < 0), 'every group finishes painting before its line starts');
    const burst = burstAt(slots, presets[1]);
    assert.equal(report.pageLineDrawSeconds[0][0], Math.round(burst.packets / R.PACKETS_PER_SECOND * 1000) / 1000,
        'the first group\'s reported draw time matches the burst at the preset in the stream');
});

test('package cdg: staggered draw — a wrapped line\'s rows are one group, fully drawn before its first sweep', () => {
    const palette = R.buildPalette({ bgHex: '#000000', titleHex: '#ffffff', logoColours: [] });
    // Line A wraps to rows 1-2 and line B takes row 3 of
    // a three-row page; since v0.8.35 the block is centred
    // (anchor tile row 6), so A's rows sit at tile rows
    // {6,7} and {8,9} and B's at {10,11}. A's sweep
    // continues onto its second row, so both rows are due
    // at A's start: they must form ONE group.
    const lineA = { text: 'BEFORE I LEAD WITH THE WORST', start: 5, end: 7.6, unsung: 7, sung: 10, words: [
        { text: 'BEFORE', start: 5, end: 5.4 }, { text: 'I', start: 5.5, end: 5.7 },
        { text: 'LEAD', start: 5.8, end: 6.2 }, { text: 'WITH', start: 6.3, end: 6.7 },
        { text: 'THE', start: 6.8, end: 7.0 }, { text: 'WORST', start: 7.1, end: 7.6 }] };
    const lineB = { text: 'SHORT LINE', start: 8, end: 8.9, unsung: 4, sung: 12, words: [
        { text: 'SHORT', start: 8, end: 8.4 }, { text: 'LINE', start: 8.5, end: 8.9 }] };
    const report = {};
    const cdg = R.buildCdg({ lines: [lineA, lineB], durationSec: 12, palette, rasterizeWord: wideRaster, spacePx: 10, report });
    assert.equal(report.pageLineDrawSeconds[0].length, 2, 'two source lines make two groups, however many rows A wraps into');
    const slots = packetSlots(cdg);
    const presets = presetSlots(slots);
    const aTiles = bandSlots(slots, 6, [6, 7, 8, 9], presets[1]);
    const aSweeps = bandSlots(slots, 38, [6, 7, 8, 9], presets[1]);
    assert.ok(aTiles.length > 0 && aSweeps.length > 0, 'group A has draw and sweep packets across both its rows');
    assert.equal(report.pageLineDrawSeconds[0][0], Math.round((aTiles.length + 1) / R.PACKETS_PER_SECOND * 1000) / 1000,
        'group A\'s counted burst covers BOTH wrapped rows plus the preset');
    assert.ok(aTiles[aTiles.length - 1] < aSweeps[0], 'both of A\'s rows are fully drawn before A\'s first sweep packet');
    assert.ok(report.pageLineSlips[0][0] <= 0, 'group A sweeps on time');
});

test('package cdg: staggered draw — page 1\'s first group tiles never precede a set title card\'s hold end', () => {
    const palette = R.buildPalette({ bgHex: '#000000', titleHex: '#ffffff', logoColours: [] });
    const titleTiles = R.composeTitleTiles({ card: { artist: 'Dean Summerwind', title: 'Parked By The Lake', extraLine: '', logoX: 0, logoY: 0 } });
    const instant = { lines: [
        { text: 'Hello world', singer: 'both', words: [
            { text: 'Hello', start: 0, end: 0.5 }, { text: 'world', start: 0.6, end: 1.1 }] }
    ] };
    const lines = R.sessionToRenderLines(instant, 6);
    const report = {};
    const cdg = R.buildCdg({ lines, durationSec: 6, palette, titleTiles, report });
    const slots = packetSlots(cdg);
    const presets = presetSlots(slots);
    const cardEnd = Math.round((R.TITLE_AT_S + R.TITLE_HOLD_S) * R.PACKETS_PER_SECOND);
    assert.equal(presets[1], cardEnd, 'the preset still clamps to the card\'s hold end');
    const tiles = bandSlots(slots, 6, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17], presets[1]);
    assert.ok(tiles.length > 0, 'the first group has tile packets');
    assert.ok(tiles[0] >= cardEnd, 'no first-group tile packet precedes the card\'s hold end either');
    assert.equal(report.pageLineDrawSeconds[0].length, 1, 'the single line is a single group');
});

test('package cdg: staggered draw — a count-in line is a group due at its first dash', () => {
    const palette = R.buildPalette({ bgHex: '#000000', titleHex: '#ffffff', logoColours: [] });
    // Unstamped count-in: its window ends where the sung
    // line begins (6s) and runs one second per dash, so
    // the first dash is due at 2s. The count-in is a
    // render line like any other: its group is scheduled
    // from the first dash, ahead of it.
    const session = { lines: [
        { text: '- - - -', singer: 'both', words: [] },
        { text: 'Hello world again', singer: 'singer1', words: [
            { text: 'Hello', start: 6, end: 6.5 }, { text: 'world', start: 6.6, end: 7.1 }, { text: 'again', start: 7.2, end: 8 }] },
        { text: 'Second line here', singer: 'both', words: [
            { text: 'Second', start: 9, end: 9.5 }, { text: 'line', start: 9.6, end: 10 }, { text: 'here', start: 10.1, end: 10.8 }] }
    ] };
    const lines = R.sessionToRenderLines(session, 12);
    const report = {};
    const cdg = R.buildCdg({ lines, durationSec: 12, palette, report });
    assert.equal(report.pageLineDrawSeconds[0].length, 3, 'count-in plus two sung lines: three groups on one page');
    // Before v0.8.37 this lead read 2s: the first dash was
    // due at 2s authored and its draw clamped at the
    // stream's start (0). On the package timeline the dash
    // is due at 2 + TIMING_SHIFT_S and the draw no longer
    // clamps, so the group gets the full ordinary lead.
    assert.ok(Math.abs(report.pageDrawLeads[0] - R.PAGE_LEAD_IN_S) <= 1 / R.PACKETS_PER_SECOND + 0.001,
        'the first group\'s lead is the ordinary lead, measured from the first dash (2s authored, shifted; to within the v0.8.37 slot ceiling), got ' + report.pageDrawLeads[0]);
    assert.ok(report.pageLineSlips[0][0] <= 0, 'the count-in group is fully drawn before the first dash is due');
    const slots = packetSlots(cdg);
    const presets = presetSlots(slots);
    const ciTiles = bandSlots(slots, 6, displayTileRows(0, 3), presets[1]);
    const ciSweeps = bandSlots(slots, 38, displayTileRows(0, 3), presets[1]);
    assert.ok(ciTiles.length > 0 && ciSweeps.length > 0, 'the count-in row has draw and sweep packets');
    assert.ok(ciTiles[ciTiles.length - 1] < ciSweeps[0], 'the dashes are painted before the first one lights');
    assert.ok(ciSweeps[0] >= Math.round((2 + R.TIMING_SHIFT_S) * R.PACKETS_PER_SECOND), 'the first dash lights no earlier than its due time (2s authored, shifted)');
});

test('renderer metrics: the editor line guide derives from the safe width and the measured character width', () => {
    // Piece 2's derivation, pinned at its home in the
    // renderer: the default lyric rasterizer measures 8px
    // per character, the layout's word gap costs one more
    // cell, so a line of N characters (words joined by
    // single spaces) renders N x 8 px wide and
    // floor(276 / 8) = 34 characters fit the CDG at 100%.
    assert.equal(R.measureAvgCharPx(R.defaultRasterizeWord), 8, 'the default rasterizer measures 8px per character');
    assert.equal(R.AVG_CHAR_PX, 8, 'the module-level measurement matches');
    assert.equal(R.LINE_CHAR_LIMIT, Math.floor(R.SAFE_TEXT_PX / R.AVG_CHAR_PX), 'the limit is safe width / character width');
    assert.equal(R.LINE_CHAR_LIMIT, 34, 'the guide is 34 characters');
    const atLimit = R.layoutLine([{ text: 'A'.repeat(R.LINE_CHAR_LIMIT) }], R.defaultRasterizeWord, 8);
    assert.ok(atLimit.width <= R.SAFE_TEXT_PX, 'a line at the limit fits at natural size');
    const overLimit = R.layoutLine([{ text: 'A'.repeat(R.LINE_CHAR_LIMIT + 1) }], R.defaultRasterizeWord, 8);
    assert.ok(overLimit.width > R.SAFE_TEXT_PX, 'limit + 1 character overflows');
    const spaced = R.layoutLine(['AAAA', 'BBBB', 'CCCC', 'DDDD', 'EEEE', 'FFFF', 'GGGG'].map((text) => ({ text })), R.defaultRasterizeWord, 8);
    assert.equal(spaced.width, 34 * 8, 'a 34-character line with spaces costs one cell per space, as derived');
    assert.ok(spaced.width <= R.SAFE_TEXT_PX, 'and fits');
});

test('renderer metrics: the guide measured through the real 16px rasterizer is 27 characters', () => {
    // v0.8.25 (Bruce, Dec 21, 2026): the Sync Editor's guide
    // must reflect the font packages are actually built
    // with — bold 16px Arial — not the block fallback's 8px
    // cells (which understated the real font at every size:
    // the same measurement at 19px gives 23, at 21px 21).
    // lineCharLimit(rasterizer) is that measurement. The
    // rasterizer below reproduces the package builder's
    // canvas measureText at bold 16px Arial from MEASURED
    // advances: Liberation Sans Bold's hmtx table (Arial
    // Bold's metric-compatible twin), read with fontTools
    // and cross-checked with PIL — average advance over
    // the renderer's own character sample is 9.67px, and
    // the builder's rasterizer ceils each character, so
    // the measured average it sees is 9.98px and
    // floor(276 / 9.98) = 27.
    const ADV = { 'A': 11.555, 'B': 11.555, 'C': 11.555, 'D': 11.555, 'E': 10.672, 'F': 9.773, 'G': 12.445, 'H': 11.555, 'I': 4.445, 'J': 8.898, 'K': 11.555, 'L': 9.773, 'M': 13.328, 'N': 11.555, 'O': 12.445, 'P': 10.672, 'Q': 12.445, 'R': 11.555, 'S': 10.672, 'T': 9.773, 'U': 11.555, 'V': 10.672, 'W': 15.102, 'X': 10.672, 'Y': 10.672, 'Z': 9.773, 'a': 8.898, 'b': 9.773, 'c': 8.898, 'd': 9.773, 'e': 8.898, 'f': 5.328, 'g': 9.773, 'h': 9.773, 'i': 4.445, 'j': 4.445, 'k': 8.898, 'l': 4.445, 'm': 14.227, 'n': 9.773, 'o': 9.773, 'p': 9.773, 'q': 9.773, 'r': 6.227, 's': 8.898, 't': 5.328, 'u': 9.773, 'v': 8.898, 'w': 12.445, 'x': 8.898, 'y': 8.898, 'z': 8.000, '0': 8.898, '1': 8.898, '2': 8.898, '3': 8.898, '4': 8.898, '5': 8.898, '6': 8.898, '7': 8.898, '8': 8.898, '9': 8.898 };
    const arial16 = (word) => ({
        width: Math.max(1, Math.ceil(String(word || '').split('').reduce((sum, ch) => sum + (ADV[ch] || 9), 0))),
        rows: []
    });
    const avg = R.measureAvgCharPx(arial16);
    assert.ok(Math.abs(avg - 9.98) < 0.01, 'the measured average character width at bold 16px is 9.98px, got ' + avg);
    assert.equal(R.lineCharLimit(arial16), 27, 'floor(276 / 9.98) = 27 characters fit the safe width at 16px');
    assert.equal(R.lineCharLimit(null), R.LINE_CHAR_LIMIT, 'no rasterizer: the fallback figure stands');
    assert.equal(R.lineCharLimit(() => ({ width: 0, rows: [] })), R.LINE_CHAR_LIMIT, 'a degenerate rasterizer falls back too');
});

test('package card validation: colours checked, placement clamped', () => {
    const card = validateCard({ bgColour: 'red', textColour: '#ABCDEF', logoX: -50, logoY: 9999, logoWidth: 5000 });
    assert.equal(card.bgColour, '#111111', 'a non-hex colour falls back');
    assert.equal(card.textColour, '#abcdef', 'a hex colour is kept, lowercased');
    assert.equal(card.logoX, 0);
    assert.equal(card.logoY, 191);
    assert.equal(card.logoWidth, 288);
});

function makePackager(t, bridge) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-pkg-'));
    const store = new JobStore(path.join(dir, 'data', 'jobs'));
    const packager = new Packager({
        store, dataDir: path.join(dir, 'data'), bridge,
        ffmpegRunner: async (inPath, outPath) => { fs.writeFileSync(outPath, Buffer.from('fake-mp3-128k')); }
    });
    const job = store.create({ artist: 'Dean Summerwind', title: 'Parked By The Lake' });
    const jobDir = store.dir(job.id);
    fs.writeFileSync(path.join(jobDir, 'source.mp3'), Buffer.from('source-audio'));
    job.timings = SESSION;
    job.sourceMeta = { durationSec: 12 };
    store.save(job);
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return { packager, store, job, jobDir };
}

test('package build: zip holds the pair, record is honest, registration runs', async (t) => {
    const calls = [];
    const bridge = {
        configured: () => true,
        registerPackage: async (args) => { calls.push(args); return { venueId: 'v1' }; }
    };
    const { packager, store, job, jobDir } = makePackager(t, bridge);
    const out = await packager.packageJob(store.get(job.id), {});
    assert.equal(out.status, 'packaged');
    assert.equal(out.package.base, 'Custom - Dean Summerwind - Parked By The Lake');
    assert.equal(out.package.renderedBy, 'server', 'no posted bytes: the headless render path');
    assert.equal(out.package.render.titleCardIncluded, true, 'the render report records the included card');
    assert.ok(Array.isArray(out.package.render.pageScales), 'the render report records the page scales');
    assert.deepEqual(out.package.render.pageRows, [3], 'the render report records the per-page row counts (count-in + two lines, one page)');
    assert.deepEqual(out.package.registration, { ok: true, venueId: 'v1' });
    assert.equal(calls.length, 1, 'the bridge registered exactly once');
    assert.equal(calls[0].track.fileName, 'Custom - Dean Summerwind - Parked By The Lake.zip');
    assert.equal(calls[0].track.discId, 'Custom');
    const zip = fs.readFileSync(path.join(jobDir, 'package.zip'));
    assert.equal(zip.subarray(0, 2).toString(), 'PK');
    assert.ok(zip.includes(Buffer.from('Custom - Dean Summerwind - Parked By The Lake.mp3')), 'zip holds the mp3');
    assert.ok(zip.includes(Buffer.from('Custom - Dean Summerwind - Parked By The Lake.cdg')), 'zip holds the cdg');
    assert.ok(fs.existsSync(path.join(jobDir, 'package.mp3')), 'the 128k package audio was written');
});

test('package build: posted page-rendered cdg is used verbatim; no bridge, no registration', async (t) => {
    const { packager, store, job } = makePackager(t, null);
    const fakeCdg = Buffer.alloc(24 * 10, 9);
    const out = await packager.packageJob(store.get(job.id), { cdgBytes: fakeCdg });
    assert.equal(out.package.renderedBy, 'page');
    assert.equal(out.package.cdgBytes, 240);
    assert.equal(out.package.registration, null, 'unconfigured bridge: registration stays null, never faked');
    await assert.rejects(() => packager.packageJob(store.get(job.id), { cdgBytes: Buffer.alloc(25) }),
        /whole number of CDG packets/);
});

test('package build: refuses a job with no timed lyrics or no audio', async (t) => {
    const { packager, store, job, jobDir } = makePackager(t, null);
    const bare = store.create({ artist: 'A', title: 'B' });
    await assert.rejects(() => packager.packageJob(bare, {}), /no timed lyrics/);
    const noAudio = store.get(job.id);
    fs.rmSync(path.join(jobDir, 'source.mp3'));
    await assert.rejects(() => packager.packageJob(noAudio, {}), /no package audio/);
});

test('package preset + logo asset: saved at service level and seed new cards', async (t) => {
    const { packager, store, job } = makePackager(t, null);
    packager.savePreset({ bgColour: '#112233', textColour: '#ffee00', extraLine: 'Turn It Up', logoX: 10, logoY: 20, logoWidth: 120 });
    const meta = packager.saveLogo(Buffer.from('png-bytes'), 'image/png', { width: 400, height: 200 });
    assert.equal(meta.bytes, 9);
    assert.equal(packager.logoBuffer().toString(), 'png-bytes');
    const card = packager.cardFor(store.get(job.id));
    assert.equal(card.bgColour, '#112233', 'the preset seeds the job card');
    assert.equal(card.extraLine, 'Turn It Up');
    assert.equal(card.title, 'Parked By The Lake', 'the job title fills the empty card title');
    // A fresh Packager over the same data dir sees the same preset.
    const again = new Packager({ store, dataDir: packager.dataDir, bridge: null, ffmpegRunner: async () => {} });
    assert.equal(again.getPreset().bgColour, '#112233', 'the preset persists on disk');
});

test('package cdg: CLUT round-trips full 4-bit green channel through CdgDecoder', () => {
    const palette = R.buildPalette({ bgHex: '#000000', titleHex: '#ffffff', logoColours: [] });
    const titleTiles = R.composeTitleTiles({ card: { title: 'WHITE', bgColour: '#000000', textColour: '#ffffff' } });
    const cdg = R.buildCdg({
        lines: [{ text: 'HI', start: 5, end: 6, unsung: 7, sung: 10, words: [{ text: 'HI', start: 5, end: 6 }] }],
        durationSec: 7, palette, titleTiles
    });
    const dec = decodeAt(cdg, 1.0);
    // Title colour index 3 (#ffffff -> [255, 255, 255]) must not lose green bits.
    assert.deepStrictEqual(dec.palette[3], [255, 255, 255]);
});

// v0.8.12: the CLUT bytes on the wire must follow the STANDARD
// CD+G layout, verified here with a decoder written in this test
// from the spec (byte 1 = 00RRRRGG, byte 2 = 00GGBBBB) rather
// than the project's own decoder, so an encoder/decoder pair that
// agreed with each other but not with the standard would fail.
function standardDecodeColor(b0, b1) {
    const r = (b0 >> 2) & 0x0F;
    const g = ((b0 & 0x03) << 2) | ((b1 >> 4) & 0x03);
    const b = b1 & 0x0F;
    return [r * 17, g * 17, b * 17];
}

test('package cdg: CLUT packets on the wire decode to the palette under an independent standard decoder', () => {
    const palette = R.buildPalette({
        bgHex: '#102030', titleHex: '#ffffff',
        logoColours: ['#0000ff', '#00ff00', '#3b82f6']
    });
    const cdg = R.buildCdg({
        lines: [{ text: 'HI', start: 5, end: 6, unsung: 7, sung: 10, words: [{ text: 'HI', start: 5, end: 6 }] }],
        durationSec: 7, palette
    });
    // Find the first low (30) and high (31) CLUT load packets.
    const found = {};
    for (let off = 0; off + 24 <= cdg.length; off += 24) {
        if (cdg[off] !== 0x09) continue;
        const instr = cdg[off + 1] & 0x3F;
        if ((instr === 30 || instr === 31) && !(instr in found)) found[instr] = off;
        if (found[30] !== undefined && found[31] !== undefined) break;
    }
    assert.ok(found[30] !== undefined && found[31] !== undefined, 'both CLUT packets are emitted');
    for (let i = 0; i < 16; i++) {
        const pkt = found[i < 8 ? 30 : 31], slot = i % 8;
        const decoded = standardDecodeColor(cdg[pkt + 4 + slot * 2], cdg[pkt + 5 + slot * 2]);
        assert.deepStrictEqual(decoded, palette[i].map((v) => v * 17), 'palette index ' + i + ' survives the wire in standard layout');
    }
    // Named spot checks: white (idx 3), pure blue, pure green, mixed.
    assert.deepStrictEqual(palette[3], [15, 15, 15]);
    assert.deepStrictEqual(palette[R.LOGO_SLOTS[0]], [0, 0, 15]);
    assert.deepStrictEqual(palette[R.LOGO_SLOTS[1]], [0, 15, 0]);
    assert.deepStrictEqual(palette[R.LOGO_SLOTS[2]], [3, 8, 15]);
});

test('player decoder: hand-computed standard CLUT byte pairs decode to the spec colours', () => {
    // Byte pairs computed by hand from the standard layout
    // (byte 1 = (r << 2) | (g >> 2); byte 2 = ((g & 3) << 4) | b).
    assert.deepStrictEqual(CdgDecoder.decodeColor(0x3F, 0x3F), [255, 255, 255], 'white (15,15,15)');
    assert.deepStrictEqual(CdgDecoder.decodeColor(0x00, 0x0F), [0, 0, 255], 'pure blue (0,0,15)');
    assert.deepStrictEqual(CdgDecoder.decodeColor(0x03, 0x30), [0, 255, 0], 'pure green (0,15,0)');
    assert.deepStrictEqual(CdgDecoder.decodeColor(0x0E, 0x0F), [51, 136, 255], 'mixed (3,8,15)');
    assert.deepStrictEqual(CdgDecoder.decodeColor(0x2F, 0x1F), [187, 221, 255], 'mixed with green low bits (11,13,15)');
});

test('package cdg: odd-width word sweeps every pixel column including the last', () => {
    const oddRaster = () => {
        const rows = [];
        for (let y = 0; y < 24; y++) {
            const row = new Uint8Array(5);
            if (y >= 6 && y <= 17) row.fill(1);
            rows.push(row);
        }
        return { width: 5, rows };
    };
    const palette = R.buildPalette({ bgHex: '#000000', titleHex: '#ffffff', logoColours: [] });
    const cdg = R.buildCdg({
        lines: [{ text: 'A', start: 4, end: 5, unsung: 7, sung: 10, words: [{ text: 'A', start: 4, end: 5 }] }],
        durationSec: 6, palette, rasterizeWord: oddRaster
    });
    const dec = decodeAt(cdg, 5.5 + R.TIMING_SHIFT_S);
    assert.equal(countColour(dec, 7), 0, 'no unsung pixel column left behind on an odd-width word');
    assert.ok(countColour(dec, 10) > 0, 'word swept to sung colour');
});

test('package cdg: group draw times quantize UP to exact packet slots (review 1.3)', () => {
    const palette = R.buildPalette({ bgHex: '#000000', titleHex: '#ffffff', logoColours: [] });
    // Line start 10.001 authored -> 12.913 on the package
    // timeline (v0.8.37) -> raw drawAt = 12.913 - 2.5 =
    // 10.413, which is NOT a packet slot (10.413 * 300 =
    // 3123.9). The old 10 ms rounding put the preset at
    // slot 3123 (10.41s), up to 5 ms before the scheduled
    // time and potentially inside a previous burst;
    // slot-exact ceiling puts it at slot 3124.
    const lines = [{ text: 'HI', start: 10.001, end: 11, unsung: 7, sung: 10, words: [{ text: 'HI', start: 10.001, end: 11 }] }];
    const cdg = R.buildCdg({ lines, durationSec: 12, palette });
    const slots = packetSlots(cdg);
    const presets = presetSlots(slots);
    assert.equal(presets[1], 3124, 'page preset lands on the ceiling packet slot, not rounded down');
    assert.equal(presets[1], Math.ceil((10.001 + R.TIMING_SHIFT_S - R.PAGE_LEAD_IN_S) * R.PACKETS_PER_SECOND),
        'the slot is the ceiling of the shifted start minus the lead, as derived');
});

test('package session: stamped count-in dash with a missing end gets the standard fallback (review 1.4)', () => {
    const session = { lines: [
        { text: '- - -', singer: 'both', words: [
            { text: '-', start: 2, end: 2.5 }, { text: '-', start: 2.5, end: null }, { text: '-', start: 3, end: 3.5 }] },
        { text: 'Hello', singer: 'both', words: [{ text: 'Hello', start: 5, end: 6 }] }
    ] };
    const lines = R.sessionToRenderLines(session, 8);
    assert.equal(lines[0].countIn, true);
    assert.equal(lines[0].words[1].end, 2.9, 'missing dash end falls back to start + 0.4 instead of being skipped by the sweep');
    assert.equal(lines[0].words[0].end, 2.5, 'a well-formed dash end is untouched');
});
