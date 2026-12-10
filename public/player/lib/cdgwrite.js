// CDG (CD+Graphics) ENCODER for Karaoke Creator tracks.
// Pure JS, no dependencies, UMD like lib/cdg.js (the decoder):
// the dashboard studio loads it to render a created track's
// .cdg from the word-timing model, and the Node test suite
// requires it directly (round-tripping through the decoder).
//
// Rendering model (Creator spec, Dec 7 2026): the classic
// CONTINUOUS LINE SWEEP. Lyric lines are grouped into pages of
// up to 4 lines; a page is drawn in the "unsung" colour a
// couple of seconds before its first line starts, then each
// line is swept left-to-right in the "sung" colour with tile
// block XOR packets (the technique the commercial packages
// use: the XOR of the two colours flips glyph pixels as the
// sweep front passes them). Packet rate is 300/second against
// the audio clock, exactly what lib/cdg.js decodes.
//
// Text rasterization is INJECTED: rasterizeLine(text) returns
// { width, rows } where rows is 24 pixel rows (2 tile rows) of
// 0/1 values. The studio passes a canvas rasterizer (real font
// rendering); the built-in default draws one solid block per
// character, which keeps the packet structure identical for
// tests and headless use but is NOT real lettering.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.CdgWriter = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    var PACKET_BYTES = 24, PACKETS_PER_SECOND = 300;
    var TILE_W = 6, TILE_H = 12, COLS = 50, ROWS = 18;
    var COLOR_BG = 0, COLOR_UNSUNG = 1, COLOR_SUNG = 2, COLOR_TITLE = 3;
    var LINES_PER_PAGE = 4;
    var LINE_STRIDE_ROWS = 3;      // 2 tile rows of text + 1 gap row
    var FIRST_LINE_ROW = 2;        // below the border + a margin row
    var TEXT_COL = 1;              // first text tile column (inside border)
    var MAX_TEXT_PX = 288;         // inner width: cols 1..48
    var PAGE_LEAD_IN_S = 2.5;      // page drawn this long before its first line
    var TITLE_AT_S = 0.3;

    // 4-bit-per-channel CDG colour packing, standard CD+G layout
    // (inverse of lib/cdg.js decodeColor as of v3.9.100): byte 1 =
    // 00RRRRGG, byte 2 = 00GGBBBB.
    function encodeColor(r, g, b) {
        r &= 0x0F; g &= 0x0F; b &= 0x0F;
        return [((r << 2) | (g >> 2)) & 0x3F, (((g & 0x03) << 4) | b) & 0x3F];
    }

    var PALETTE = (function () {
        var colors = [];
        for (var i = 0; i < 16; i++) colors.push([0, 0, 0]);
        colors[COLOR_BG] = [0, 0, 0];          // black
        colors[COLOR_UNSUNG] = [9, 11, 14];    // pale blue-grey
        colors[COLOR_SUNG] = [15, 12, 0];      // yellow
        colors[COLOR_TITLE] = [15, 15, 15];    // white
        return colors;
    })();

    function packet(instruction, data16) {
        var p = new Uint8Array(PACKET_BYTES);
        p[0] = 0x09;
        p[1] = instruction & 0x3F;
        for (var i = 0; i < 16; i++) p[4 + i] = (data16 && data16[i]) || 0;
        return p;
    }

    function clutPacket(high) {
        var data = [];
        var base = high ? 8 : 0;
        for (var i = 0; i < 8; i++) {
            var enc = encodeColor(PALETTE[base + i][0], PALETTE[base + i][1], PALETTE[base + i][2]);
            data.push(enc[0], enc[1]);
        }
        return packet(high ? 31 : 30, data);
    }

    function memoryPresetPacket(color) {
        return packet(1, [color & 0x0F, 0]);
    }

    function borderPresetPacket(color) {
        return packet(2, [color & 0x0F]);
    }

    // One tile block (or XOR) packet from a 12x6 pixel block of
    // 0/1 glyph bits. color0 applies to 0 bits, color1 to 1 bits
    // (for XOR: the value XORed into those pixels).
    function tilePacket(xor, color0, color1, row, col, block) {
        var data = [color0 & 0x0F, color1 & 0x0F, row & 0x1F, col & 0x3F];
        for (var y = 0; y < TILE_H; y++) {
            var bits = 0;
            for (var x = 0; x < TILE_W; x++) {
                if (block[y] && block[y][x]) bits |= (0x20 >> x);
            }
            data.push(bits);
        }
        return packet(xor ? 38 : 6, data);
    }

    // The fallback rasterizer: one solid block per character.
    // Deterministic and structurally identical to a real render
    // (same tiles, same sweeps), but the glyphs are blocks, not
    // letters. Browser callers pass a canvas rasterizer.
    function defaultRasterizeLine(text) {
        var s = String(text || '');
        var cellW = 8, width = Math.min(MAX_TEXT_PX, s.length * cellW);
        var rows = [];
        for (var y = 0; y < 24; y++) {
            var row = new Uint8Array(width);
            if (y >= 6 && y <= 17) {
                for (var cx = 0; cx < s.length; cx++) {
                    if (s[cx] === ' ') continue;
                    for (var x = cx * cellW + 1; x < Math.min(width, cx * cellW + 6); x++) row[x] = 1;
                }
            }
            rows.push(row);
        }
        return { width: width, rows: rows };
    }

    // Slice a line bitmap into the non-empty 12x6 tile blocks
    // at a screen tile position (row, col). Returns
    // [{ row, col, block }] with block = 12 rows of 6 bits.
    function lineTiles(bitmap, row, col) {
        var out = [];
        var tilesWide = Math.ceil(Math.min(bitmap.width, MAX_TEXT_PX) / TILE_W);
        for (var t = 0; t < 2; t++) {
            for (var tc = 0; tc < tilesWide; tc++) {
                var block = [], any = false;
                for (var y = 0; y < TILE_H; y++) {
                    var brow = [];
                    for (var x = 0; x < TILE_W; x++) {
                        var px = tc * TILE_W + x;
                        var v = (bitmap.rows[t * TILE_H + y] && bitmap.rows[t * TILE_H + y][px]) ? 1 : 0;
                        brow.push(v);
                        if (v) any = true;
                    }
                    block.push(brow);
                }
                if (any) out.push({ row: row + t, col: col + tc, block: block });
            }
        }
        return out;
    }

    // Group timed lines into pages. lines: [{ text, start, end }]
    // in song order (end may be null: falls back to the next
    // line's start, then to start + 2.5s). A page shows at
    // max(previous page's last end + a beat, first start -
    // PAGE_LEAD_IN_S, 0).
    function planPages(lines) {
        var timed = [];
        (lines || []).forEach(function (line, i, all) {
            if (!line || !line.text || line.start === null || line.start === undefined) return;
            var end = line.end;
            if (end === null || end === undefined || end <= line.start) {
                var next = all[i + 1];
                end = next && next.start !== null && next.start !== undefined && next.start > line.start ? next.start : line.start + 2.5;
            }
            timed.push({ text: line.text, start: line.start, end: end });
        });
        var pages = [];
        for (var i = 0; i < timed.length; i += LINES_PER_PAGE) {
            var group = timed.slice(i, i + LINES_PER_PAGE);
            var prevEnd = pages.length ? pages[pages.length - 1].lines[pages[pages.length - 1].lines.length - 1].end : 0;
            var showAt = Math.max(0, prevEnd + 0.05, group[0].start - PAGE_LEAD_IN_S);
            if (pages.length && showAt < prevEnd) showAt = prevEnd;
            pages.push({
                showAt: Math.round(showAt * 100) / 100,
                lines: group.map(function (line, li) {
                    return { text: line.text, start: line.start, end: line.end, row: FIRST_LINE_ROW + li * LINE_STRIDE_ROWS };
                })
            });
        }
        return pages;
    }

    // Build the full .cdg byte stream.
    // input: { lines: [{ text, start, end }], durationSec,
    //          titleLines: [artist, title] (optional),
    //          rasterizeLine: fn (optional) }
    function buildCdg(input) {
        input = input || {};
        var rasterize = typeof input.rasterizeLine === 'function' ? input.rasterizeLine : defaultRasterizeLine;
        var events = [];   // { t, packet }
        function emit(t, pkt) { events.push({ t: Math.max(0, t), packet: pkt, seq: events.length }); }

        emit(0, clutPacket(false));
        emit(0, clutPacket(true));
        emit(0, borderPresetPacket(COLOR_BG));
        emit(0, memoryPresetPacket(COLOR_BG));

        var pages = planPages(input.lines);

        // Title page: only when the intro leaves room for it.
        var titleLines = (input.titleLines || []).filter(function (s) { return String(s || '').trim(); });
        if (titleLines.length && pages.length && pages[0].showAt > TITLE_AT_S + 0.5) {
            titleLines.slice(0, 2).forEach(function (text, li) {
                var bitmap = rasterize(String(text));
                lineTiles(bitmap, FIRST_LINE_ROW + 2 + li * LINE_STRIDE_ROWS, TEXT_COL).forEach(function (tile) {
                    emit(TITLE_AT_S, tilePacket(false, COLOR_BG, COLOR_TITLE, tile.row, tile.col, tile.block));
                });
            });
        }

        pages.forEach(function (page) {
            emit(page.showAt, memoryPresetPacket(COLOR_BG));
            page.lines.forEach(function (line) {
                var bitmap = rasterize(line.text);
                var tiles = lineTiles(bitmap, line.row, TEXT_COL);
                tiles.forEach(function (tile) {
                    emit(page.showAt, tilePacket(false, COLOR_BG, COLOR_UNSUNG, tile.row, tile.col, tile.block));
                });
                // The continuous sweep: walk the sweep front
                // across the bitmap in 2px steps; at each step,
                // XOR the newly covered glyph pixels of every
                // tile the front has entered. XOR colour pair
                // (0, UNSUNG^SUNG) flips glyph pixels from the
                // unsung colour to the sung colour and leaves
                // background pixels untouched.
                var width = Math.min(bitmap.width, MAX_TEXT_PX);
                var dur = Math.max(0.05, line.end - line.start);
                var xorColor = (COLOR_UNSUNG ^ COLOR_SUNG) & 0x0F;
                for (var x = 2; x <= width; x += 2) {
                    var t = line.start + dur * (x / width);
                    tiles.forEach(function (tile) {
                        var tileX = (tile.col - TEXT_COL) * TILE_W;
                        if (x <= tileX || x > tileX + TILE_W + 2) return;
                        var block = tile.block.map(function (brow, by) {
                            return brow.map(function (v, bx) {
                                var px = tileX + bx;
                                return v && px >= x - 2 && px < x ? 1 : 0;
                            });
                        });
                        if (block.some(function (brow) { return brow.some(Boolean); })) {
                            emit(t, tilePacket(true, 0, xorColor, tile.row, tile.col, block));
                        }
                    });
                }
            });
        });

        // Schedule: strictly increasing packet indices, each
        // event at or after its time (300 packets/second).
        events.sort(function (a, b) { return (a.t - b.t) || (a.seq - b.seq); });
        var lastEnd = pages.length ? pages[pages.length - 1].lines[pages[pages.length - 1].lines.length - 1].end : 0;
        var totalPackets = Math.ceil(Math.max(input.durationSec || 0, lastEnd + 0.5) * PACKETS_PER_SECOND);
        var out = new Uint8Array(Math.max(totalPackets, events.length) * PACKET_BYTES);
        var lastIdx = -1;
        events.forEach(function (ev) {
            var idx = Math.round(ev.t * PACKETS_PER_SECOND);
            if (idx <= lastIdx) idx = lastIdx + 1;
            lastIdx = idx;
            if ((idx + 1) * PACKET_BYTES > out.length) {
                var bigger = new Uint8Array((idx + 1) * PACKET_BYTES);
                bigger.set(out);
                out = bigger;
            }
            out.set(ev.packet, idx * PACKET_BYTES);
        });
        return out;
    }

    return {
        buildCdg: buildCdg,
        planPages: planPages,
        defaultRasterizeLine: defaultRasterizeLine,
        encodeColor: encodeColor,
        COLORS: { bg: COLOR_BG, unsung: COLOR_UNSUNG, sung: COLOR_SUNG, title: COLOR_TITLE },
        PACKETS_PER_SECOND: PACKETS_PER_SECOND
    };
});
