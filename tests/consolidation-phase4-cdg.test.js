// Consolidation Phase 4 (Dec 14, 2026): the CDG packet
// primitives live in ONE shared module now —
// public/player/lib/cdgpackets.js for the karaoke app and its
// Creator-side twin creator-service/lib/cdgpackets.js — and
// both encoders (the legacy writer lib/cdgwrite.js and the
// Creator renderer creator-service/lib/cdgrender.js) build
// every packet through it, keeping only their palette and
// paging policy.
//
// THE GATE: the golden SHA-256 hashes below were computed
// from the PRE-Phase-4 encoders (origin/main at v3.9.107,
// before the extraction) over the fixture set in this file.
// The refactored encoders must reproduce those bytes exactly,
// and the streams must decode through the shared decoder
// (public/player/lib/cdg.js) to the expected palette and
// pixels. If a hash ever changes on purpose, the change is a
// format change, not a refactor, and needs its own approval.
//
// RE-BASELINED for Creator v0.8.32 (Dec 23, 2026), the
// approved format change that made the Sound Choice lyric
// look the default package style: the render.* hashes moved
// for exactly the two approved reasons — the 'both' singer
// pair's swept colour (#facc15 -> #ff7700; the unswept
// #f8fafc -> #ffffff quantizes identically, and a dash-free
// fixture differs from the old encoder in exactly one
// packet, the high CLUT load carrying palette index 10)
// and the fixture's '----' words now rendering as pip
// blocks (drawn in the sung colour, swept to the
// background) instead of hyphen glyphs. The writer.*
// hashes are untouched: the legacy writer did not change.
//
// RE-BASELINED AGAIN for Creator v0.8.34 (Dec 23, 2026),
// the approved format change that matched Sound Choice's
// line spacing exactly: planPages strides display rows at
// the line band itself (no separator tile row) and fits up
// to seven rows per page, so the render.* hashes moved for
// the geometry only. Confinement, proven against the
// v0.8.33 encoder before re-baselining: a dash-free
// three-line fixture that pages identically under both
// geometries produces streams differing in exactly 228
// bytes, every one of them the row byte of a tile packet
// (display rows moving 5->4, 6->5, 8->6, 9->7), with an
// identical render report; and this gate's own fixtures
// carry identical packet-payload multisets old vs new
// once tile row bytes and packet slots are set aside —
// the only other difference is one fewer memory preset
// (the fixture's pages pack [3,4,1] -> [7,1]). The
// writer.* hashes are untouched again: the legacy writer
// keeps its own geometry and did not change.
//
// RE-BASELINED AGAIN for Creator v0.8.35 (Dec 27, 2026),
// the approved format change that centres each page's
// block of rows vertically (and adds hand-placed page
// breaks, which no fixture here exercises): planPages
// shifts a page's rows down by half the slack between
// its block and the text area, so the render.* hashes
// moved for the placement only. Confinement, proven
// against the v0.8.34 encoder before re-baselining: all
// three render fixtures keep their exact stream lengths
// and differ only in tile-packet row bytes — 140 bytes
// in full/noCard, 162 in variedRaster, every one at the
// row offset of its packet and every one a +6 delta,
// because the fixture's full seven-row page does not
// move (no slack) and its closing one-line page centres
// from tile row 2 to tile row 8. The render report is
// byte-identical (its pageRows are per-page row counts,
// which do not move), so render.reportJson keeps its
// hash. The writer.* hashes are untouched a third time.
//
// RE-BASELINED AGAIN for Creator v0.8.37 (Dec 27, 2026),
// the approved format change that puts compiled packages
// on the package timeline: buildCdg shifts every lyric
// timing by TIMING_SHIFT_S (+2.912 s = the 3.0 s title
// card buffer the package audio is padded with, minus
// the 88 ms sync baseline from the Dec 27, 2026 BEEP SYNC
// TEST measurement) and grows the duration by the buffer.
// Confinement, proven against the v0.8.36 encoder before
// re-baselining: all three render fixtures keep their
// exact packet counts and their packet-payload MULTISETS
// are byte-identical old vs new — the same packets, only
// their slots move; the title card window (0.3–2.3 s)
// decodes to identical frames at equal times, and lyric
// frames decode identically at matched instants (old at
// authored t, new at t + 2.912), with at most a one-packet
// (3.3 ms) quantization phase on individual sweep steps,
// the shift being 873.6 slots. The render report moves
// only where the title card's 2.3 s first-page floor
// chains into it (pageDrawLeads[0] and the first page's
// pageLineSlips: the first page's draw stays floored at
// 2.3 s while its lines move +2.912 s) and gains the three
// transform fields (timingShiftSec, titleBufferSec,
// baselineAdvanceMs), so render.reportJson's hash moves
// for exactly those fields. The writer.* hashes are
// untouched a fourth time.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const Writer = require(path.join(ROOT, 'public/player/lib/cdgwrite.js'));
const Render = require(path.join(ROOT, 'creator-service/lib/cdgrender.js'));
const PacketsApp = require(path.join(ROOT, 'public/player/lib/cdgpackets.js'));
const PacketsCreator = require(path.join(ROOT, 'creator-service/lib/cdgpackets.js'));
const Cdg = require(path.join(ROOT, 'public/player/lib/cdg.js'));

function hash(bytes) {
    return crypto.createHash('sha256').update(Buffer.from(bytes)).digest('hex');
}

// A deterministic non-default rasterizer: block letters with
// per-character variation, so tile slicing and sweeps see
// irregular bitmaps (the default rasterizer is uniform).
function variedRaster(text) {
    const s = String(text || '');
    const cellW = 9, width = Math.min(288, s.length * cellW);
    const rows = [];
    for (let y = 0; y < 24; y++) {
        const row = new Uint8Array(width);
        if (y >= 4 && y <= 19) {
            for (let cx = 0; cx < s.length; cx++) {
                if (s[cx] === ' ') continue;
                const seed = s.charCodeAt(cx) + cx * 7;
                for (let x = cx * cellW + 1; x < Math.min(width, cx * cellW + 7); x++) {
                    if (((x + y + seed) % 3) !== 0) row[x] = 1;
                }
            }
        }
        rows.push(row);
    }
    return { width, rows };
}

const WRITER_LINES = [
    { text: 'HELLO WORLD THIS IS A TEST', start: 3.0, end: 6.5 },
    { text: 'SECOND LINE OF THE SONG', start: 6.5, end: 9.25 },
    { text: 'A MUCH LONGER LINE THAT RUNS CLOSE TO THE EDGE OF THE SCREEN FOR SURE', start: 9.5, end: 14.0 },
    { text: 'SHORT', start: 14.25, end: 15.0 },
    { text: 'FIFTH LINE STARTS A NEW PAGE', start: 16.0, end: 19.5 },
    { text: 'SIXTH AND LAST LINE', start: 19.5, end: 22.0 }
];

function writerFixtures() {
    return {
        defaultRaster: Writer.buildCdg({
            lines: WRITER_LINES, durationSec: 24,
            titleLines: ['Test Artist', 'Test Title']
        }),
        variedRaster: Writer.buildCdg({
            lines: WRITER_LINES, durationSec: 24,
            titleLines: ['Test Artist', 'Test Title'],
            rasterizeLine: variedRaster
        }),
        noTitle: Writer.buildCdg({ lines: WRITER_LINES.slice(0, 2), durationSec: 10 }),
        empty: Writer.buildCdg({ lines: [], durationSec: 3 })
    };
}

const SESSION = {
    lines: [
        { text: '---- ----', singer: 'both', words: [
            { text: '----', start: 1.0, end: 2.0 }, { text: '----', start: 2.0, end: 3.0 }
        ] },
        { text: 'HELLO WORLD THIS IS A TEST', singer: 'both', words: [
            { text: 'HELLO', start: 3.0, end: 3.6 }, { text: 'WORLD', start: 3.6, end: 4.2 },
            { text: 'THIS', start: 4.2, end: 4.7 }, { text: 'IS', start: 4.7, end: 5.0 },
            { text: 'A', start: 5.0, end: 5.2 }, { text: 'TEST', start: 5.2, end: 6.5 }
        ] },
        { text: 'SECOND LINE SUNG BY ONE', singer: 'singer1', words: [
            { text: 'SECOND', start: 6.5, end: 7.2 }, { text: 'LINE', start: 7.2, end: 7.8 },
            { text: 'SUNG', start: 7.8, end: 8.3 }, { text: 'BY', start: 8.3, end: 8.6 },
            { text: 'ONE', start: 8.6, end: 9.25 }
        ] },
        { text: 'THIRD LINE SUNG BY TWO WITH A VERY LONG RUN OF WORDS TO FORCE WRAPPING ONTO ANOTHER ROW OF THE PAGE', singer: 'singer2', words: [
            { text: 'THIRD', start: 9.5, end: 10.0 }, { text: 'LINE', start: 10.0, end: 10.5 },
            { text: 'SUNG', start: 10.5, end: 11.0 }, { text: 'BY', start: 11.0, end: 11.3 },
            { text: 'TWO', start: 11.3, end: 11.8 }, { text: 'WITH', start: 11.8, end: 12.2 },
            { text: 'A', start: 12.2, end: 12.4 }, { text: 'VERY', start: 12.4, end: 12.9 },
            { text: 'LONG', start: 12.9, end: 13.4 }, { text: 'RUN', start: 13.4, end: 13.8 },
            { text: 'OF', start: 13.8, end: 14.1 }, { text: 'WORDS', start: 14.1, end: 14.8 },
            { text: 'TO', start: 14.8, end: 15.1 }, { text: 'FORCE', start: 15.1, end: 15.9 },
            { text: 'WRAPPING', start: 15.9, end: 16.9 }, { text: 'ONTO', start: 16.9, end: 17.5 },
            { text: 'ANOTHER', start: 17.5, end: 18.4 }, { text: 'ROW', start: 18.4, end: 18.9 },
            { text: 'OF', start: 18.9, end: 19.2 }, { text: 'THE', start: 19.2, end: 19.6 },
            { text: 'PAGE', start: 19.6, end: 20.5 }
        ] },
        { text: 'LAST LINE TOGETHER', singer: 'both', words: [
            { text: 'LAST', start: 21.0, end: 21.6 }, { text: 'LINE', start: 21.6, end: 22.2 },
            { text: 'TOGETHER', start: 22.2, end: 23.5 }
        ] }
    ]
};

function renderFixtures() {
    const lines = Render.sessionToRenderLines(SESSION, 26);
    const palette = Render.buildPalette({
        bgHex: '#102030', titleHex: '#ffeecc',
        logoColours: [[255, 0, 0], [0, 255, 0], '#0000ff', [12, 34, 56]]
    });
    const titleTiles = Render.composeTitleTiles({
        card: { artist: 'Test Artist', title: 'Test Title', extraLine: 'Sing along', logoX: 200, logoY: 120 },
        logo: { width: 12, height: 12, indices: new Uint8Array(144).map((_, i) => (i % 5 === 0 ? 1 : 0)) }
    });
    const report = {};
    return {
        full: Render.buildCdg({ lines, durationSec: 26, palette, titleTiles }),
        variedRaster: Render.buildCdg({ lines, durationSec: 26, palette, titleTiles, rasterizeWord: variedRaster, spacePx: 10 }),
        noCard: Render.buildCdg({ lines, durationSec: 26, palette }),
        withReport: Render.buildCdg({ lines, durationSec: 26, palette, titleTiles, report }),
        reportJson: JSON.stringify(report)
    };
}

// Golden hashes: writer.* from the pre-Phase-4 encoders,
// render.* re-baselined at v0.8.37 (see header).
const GOLDEN = {
    'writer.defaultRaster': '0538df8edd63d64cb469a33f50ef20278356731f47140d063a77a9918d43d52b',
    'writer.variedRaster': 'a9320477aaba6dfda30467a83a344e876a2b91560a991632e9fe5e9c05cabd45',
    'writer.noTitle': 'c8207a4b9f16ca79e4365b1fba9a23a9aa73ebc169e1ce54c47cb17e76c5e026',
    'writer.empty': 'a7483cec3a6276ad92f87994fed387899426fee921be89b700f0d64a2068bfb1',
    'render.full': '249862389e9c115e766c613c1a68d545f971b0d3ad9bd72521bd10d5ed8b8dc0',
    'render.variedRaster': '3df749916a6c4b51835285571acaa6257dff798b12335a9000bb7ba4636abb74',
    'render.noCard': '50a3e61f2d0b7271ce80409942e5e2c7d00ef1324bcbaf8efe434781507dae9b',
    'render.withReport': '249862389e9c115e766c613c1a68d545f971b0d3ad9bd72521bd10d5ed8b8dc0',
    'render.reportJson': '024086fc3aedb34617ea62f42271d3c9e12f54b6c24cb7c828dc59780e90b2ee'
};

test('cdg gate: the legacy writer output is byte-identical to the pre-Phase-4 encoder', () => {
    const fx = writerFixtures();
    for (const k of Object.keys(fx)) {
        assert.strictEqual(hash(fx[k]), GOLDEN['writer.' + k], 'writer.' + k + ' changed bytes');
    }
});

test('cdg gate: the Creator renderer output is byte-identical to the pre-Phase-4 encoder', () => {
    const fx = renderFixtures();
    for (const k of Object.keys(fx)) {
        assert.strictEqual(hash(fx[k]), GOLDEN['render.' + k], 'render.' + k + ' changed bytes');
    }
});

test('cdg gate: the two packet-module twins emit identical bytes', () => {
    const palette = [];
    for (let i = 0; i < 16; i++) palette.push([i & 0x0F, (i * 3) & 0x0F, (i * 7) & 0x0F]);
    const block = [];
    for (let y = 0; y < 12; y++) { const row = []; for (let x = 0; x < 6; x++) row.push((x + y) % 2); block.push(row); }
    const rows = [];
    for (let y = 0; y < 24; y++) { const row = new Uint8Array(288); for (let x = 0; x < 288; x++) row[x] = (x * y) % 5 === 0 ? 1 : 0; rows.push(row); }
    const calls = [
        ['encodeColor', [15, 12, 3]],
        ['packet', [6, [1, 2, 3, 4]]],
        ['clutPacket', [palette, false]],
        ['clutPacket', [palette, true]],
        ['memoryPresetPacket', [5]],
        ['borderPresetPacket', [9]],
        ['tilePacket', [false, 0, 2, 3, 4, block]],
        ['tilePacket', [true, 0, 3, 3, 4, block]],
        ['lineTiles', [rows, 2, 1, 48]],
        ['lineTiles', [rows, 2, 1, 7]]
    ];
    for (const [fn, args] of calls) {
        const a = PacketsApp[fn](...args);
        const b = PacketsCreator[fn](...args);
        assert.strictEqual(JSON.stringify(a), JSON.stringify(b), fn + ' differs between the twins');
    }
});

test('cdg gate: the fixture streams decode through the shared decoder', () => {
    // Writer stream: palette is the writer's fixed palette
    // (index 2 = yellow sung colour 15,12,0 in 4-bit; the
    // decoder scales palette entries to 8-bit by x17).
    const wfx = writerFixtures();
    const dec = Cdg.createDecoder();
    dec.processRange(wfx.defaultRaster, 0, wfx.defaultRaster.length);
    assert.deepStrictEqual(Array.from(dec.palette[2]), [15 * 17, 12 * 17, 0], 'writer palette index 2');
    let sungPixels = 0;
    for (let i = 0; i < dec.pixels.length; i++) if (dec.pixels[i] === 2) sungPixels++;
    assert.ok(sungPixels > 100, 'writer stream paints swept pixels in the sung colour, got ' + sungPixels);

    // Creator stream: palette comes from buildPalette
    // (bg #102030 -> 4-bit [1,2,3]).
    const rfx = renderFixtures();
    const dec2 = Cdg.createDecoder();
    dec2.processRange(rfx.full, 0, rfx.full.length);
    assert.deepStrictEqual(Array.from(dec2.palette[0]), [1 * 17, 2 * 17, 3 * 17], 'creator palette index 0 is the card background');
    let painted = 0;
    for (let i = 0; i < dec2.pixels.length; i++) if (dec2.pixels[i] !== 0) painted++;
    assert.ok(painted > 500, 'creator stream paints the title card and lyrics, got ' + painted);
});
