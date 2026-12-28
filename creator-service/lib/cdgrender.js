// CDG renderer for the standalone Creator (Creator rebuild
// step 7). Adapted from the player's lib/cdgwrite.js encoder
// (same packet machinery, same geometry, round-trips through
// the player's lib/cdg.js decoder), extended for the rebuild:
//   - the palette is BUILT per package: the title card's
//     background colour at index 0, its text colour at index 3,
//     the Sync Editor's duet singer pairs at their pinned
//     indices (4/12, 5/13, 7/10), and up to eight quantized
//     logo colours in the remaining slots;
//   - the sweep follows WORD timings: each word's pixel span
//     flips from unsung to sung across that word's own window
//     (the continuous front of the old writer is the fallback
//     for a line without word stamps);
//   - the title card is a composed 288x192 index canvas (text
//     bitmaps + the placed logo), sliced into per-colour XOR
//     tile packets, so a tile may carry several colours;
//   - count-in ("-") lines arrive as dash words with marker
//     windows and light in sequence like any other span.
// Text rasterization is INJECTED (rasterizeWord): the title
// card page passes a canvas rasterizer with real lettering; the
// built-in default draws one block per character, structurally
// identical but not real lettering (the caveat this format has
// always carried headless).
//
// The packet primitives (encodeColor, packet, CLUT / preset /
// tile packets, lineTiles) are the shared module
// lib/cdgpackets.js (Dec 14, 2026 consolidation, Phase 4; the
// Creator-side twin of the player's lib/cdgpackets.js), also
// consumed by the legacy writer; this file keeps only its
// palette building and paging policy. It also carries the
// frame player (v0.8.30): a decoder for compiled streams,
// so the Sync Editor's preview can paint the exact frame a
// compiled .cdg shows at any second.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.CdgRender = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    var Packets = null;
    try { Packets = (typeof globalThis !== 'undefined' ? globalThis : self).KaraokeCdgPackets || null; } catch (e) { Packets = null; }
    if (!Packets && typeof require === 'function') {
        try { Packets = require('./cdgpackets.js'); } catch (e) { Packets = null; }
    }
    if (!Packets) throw new Error('KaraokeCdgPackets (lib/cdgpackets.js) must load before lib/cdgrender.js');

    var PACKET_BYTES = Packets.PACKET_BYTES, PACKETS_PER_SECOND = Packets.PACKETS_PER_SECOND;
    var TILE_W = Packets.TILE_W, TILE_H = Packets.TILE_H, COLS = 50, ROWS = 18;
    var CANVAS_W = 288, CANVAS_H = 192, CANVAS_COL = 1, CANVAS_ROW = 1;
    var FIRST_LINE_ROW = 2, TEXT_COL = 1;
    var MAX_TEXT_PX = 288, PAGE_LEAD_IN_S = 2.5, TITLE_AT_S = 0.3;
    // A set title card ALWAYS opens the package: it emits at
    // TITLE_AT_S and holds TITLE_HOLD_S seconds before the
    // first lyric page may draw over it.
    var TITLE_HOLD_S = 2;
    // Package timing transform (v0.8.37). A compiled package
    // does not run on the authored timeline: two shifts move
    // every lyric timing between the session Bruce timed and
    // the stream that ships, both applied here in buildCdg —
    // the one compile the package build (server and page)
    // and the Sync Editor preview share — and NEVER written
    // back to the stored session, whose timings stay exactly
    // as authored.
    //
    // TITLE_CARD_BUFFER_S: seconds of silence the package
    // build prepends to the package audio (lib/package.js
    // encodePackageMp3 delays by this same constant, so the
    // two halves cannot drift apart). The card above owns
    // the screen until TITLE_AT_S + TITLE_HOLD_S (2.3 s);
    // with the audio padded by the buffer and the lyrics
    // shifted by it too, the card plays over that inserted
    // silence and the song proper starts after it, so no
    // first word — however early Bruce timed it — can
    // collide with the card's first-page floor and have its
    // sweep clamped late (the beep test's first word slipped
    // +527 ms that way under v0.8.36). Bruce chose this
    // silence-buffer design over shortening the card on
    // Dec 27, 2026.
    var TITLE_CARD_BUFFER_S = 3.0;
    // BASELINE_ADVANCE_MS: the sync baseline from the
    // Dec 27, 2026 BEEP SYNC TEST measurement (phone
    // recording of a compiled package playing in the karaoke
    // player at zero track sync and zero device trim;
    // ~/workspace/beep-sync-analysis/REPORT.md): graphics
    // ran late by a consistent ~88 ms end to end — a median
    // +70.9 ms of player-side lag across BEEP02-BEEP16 plus
    // this renderer's own uniform +16.7 ms sweep constant,
    // with zero drift. Advancing every lyric timing by this
    // many milliseconds relative to the audio cancels the
    // whole chain. It is deliberately ONE named constant:
    // when a future measurement re-tunes the baseline, this
    // is the only number that moves. (The renderer's +16.7
    // ms sweep behaviour itself is unchanged; this advance
    // covers it.)
    var BASELINE_ADVANCE_MS = 88;
    // The net shift buildCdg applies to lyric timings:
    // +3.000 s of buffer, then -0.088 s of baseline, so a
    // timing lands at authored + 2.912 s while the padded
    // audio's content lands at authored + 3.000 s. The
    // smallest authored start (0) still lands at 2.912 s,
    // so the transform never makes a timing negative and
    // nothing is clamped by it.
    var TIMING_SHIFT_S = TITLE_CARD_BUFFER_S - BASELINE_ADVANCE_MS / 1000;
    // Lyric rows are fitted to this width: the 288px canvas
    // minus one tile (6px) of margin on each side. A source
    // line is word-wrapped at natural size into rows inside
    // this width and every row is centred on the canvas
    // (v0.8.8); the uniform page squeeze (never below
    // MIN_PAGE_SCALE, the legibility floor) survives only as
    // the backstop for a row that wrapping cannot fit (a
    // single word wider than the safe width, or a line kept
    // whole because it would wrap past the page's row
    // budget).
    var SAFE_TEXT_PX = CANVAS_W - 2 * TILE_W, MIN_PAGE_SCALE = 0.5;
    // A page holds at most this many DISPLAY ROWS: seven,
    // the Sound Choice count, as a hard cap — planPages
    // fits as many rows as the visible canvas honestly
    // holds (see its fit rule) and never more than this.
    // Pages are packed by rows, not by source lines, and
    // a source line never splits across pages — so a page
    // often shows 2 or 3 source lines when wrapping is
    // heavy, which Bruce explicitly accepted.
    var ROWS_PER_PAGE = 7;
    // Draw-ahead scheduling (v0.8.10): a draw is a burst
    // of packets (memory preset + tiles) that the stream
    // can only carry at PACKETS_PER_SECOND, so the burst
    // occupies drawPackets / PACKETS_PER_SECOND seconds of
    // stream and any sweep packet timestamped inside it
    // queues behind the whole burst. buildCdg therefore
    // schedules each draw start from its ACTUAL packet
    // count: the draw begins drawSeconds +
    // DRAW_AHEAD_MARGIN_S before the first word it serves,
    // so the painting finishes just before that word is
    // due to sweep. PAGE_LEAD_IN_S remains the ordinary
    // lead and a floor for the schedule: the draw-ahead
    // lead only ever extends past it as far as a draw
    // truly needs.
    // Staggered per-line draw (v0.8.11): the unit of
    // scheduling is no longer the page but the LINE GROUP
    // (one source line and every row it wraps into). Only
    // a page's first group must land before the page's
    // first word; later groups are due at their own line's
    // start and paint while the earlier lines sing, so a
    // back-to-back page boundary only holds the first
    // line's burst hostage, not the whole page's.
    var DRAW_AHEAD_MARGIN_S = 0.1;
    var TITLE_COLOUR = 3;
    var LOGO_SLOTS = [1, 2, 6, 8, 9, 11, 14, 15];
    // The Sync Editor's singer pairs (lib/editor.js
    // SINGER_COLOUR_PAIRS), as hex; indices are pinned there.
    // The 'both' pair carries the default package style
    // (v0.8.32): white unsung sweeping to orange #ff7700,
    // the Sound Choice lyric look Bruce picked from his
    // SC10098-05 disc, measured in the analysis notes
    // (white in, orange out, on the #111111 background the
    // card now defaults to). The duet pairs are unchanged.
    var SINGER_HEX = {
        both: { unswept: '#ffffff', swept: '#ff7700', paletteUnswept: 7, paletteSwept: 10 },
        singer1: { unswept: '#bfdbfe', swept: '#3b82f6', paletteUnswept: 4, paletteSwept: 12 },
        singer2: { unswept: '#fbcfe8', swept: '#ec4899', paletteUnswept: 5, paletteSwept: 13 }
    };

    function hexToCdg(hex) {
        var m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
        if (!m) return [0, 0, 0];
        var n = parseInt(m[1], 16);
        return [((n >> 16) & 0xFF) >> 4, ((n >> 8) & 0xFF) >> 4, (n & 0xFF) >> 4];
    }

    function rgbToCdg(r, g, b) {
        return [(r & 0xFF) >> 4, (g & 0xFF) >> 4, (b & 0xFF) >> 4];
    }

    // Palette layout (16 entries of 4-bit [r,g,b]):
    //   0 background (the card's bg colour), 3 title text,
    //   singer pairs at their pinned indices, logo colours in
    //   LOGO_SLOTS in the order given (at most 8).
    function buildPalette(opts) {
        opts = opts || {};
        var pal = [];
        for (var i = 0; i < 16; i++) pal.push([0, 0, 0]);
        pal[0] = hexToCdg(opts.bgHex || '#111111');
        pal[TITLE_COLOUR] = hexToCdg(opts.titleHex || '#ffffff');
        Object.keys(SINGER_HEX).forEach(function (k) {
            var p = SINGER_HEX[k];
            pal[p.paletteUnswept] = hexToCdg(p.unswept);
            pal[p.paletteSwept] = hexToCdg(p.swept);
        });
        (opts.logoColours || []).slice(0, LOGO_SLOTS.length).forEach(function (c, i) {
            pal[LOGO_SLOTS[i]] = Array.isArray(c) ? rgbToCdg(c[0], c[1], c[2]) : hexToCdg(c);
        });
        return pal;
    }

    // The packet primitives themselves are the shared module
    // (lib/cdgpackets.js): encodeColor is the standard CD+G
    // CLUT packing (byte 1 = 00RRRRGG, byte 2 = 00GGBBBB),
    // matching the player decoder (public/player/lib/cdg.js
    // decodeColor) AND every standards-based CD+G player, so
    // compiled packages travel.
    var packet = Packets.packet;
    var clutPacket = Packets.clutPacket;
    var memoryPresetPacket = Packets.memoryPresetPacket;
    var borderPresetPacket = Packets.borderPresetPacket;
    var tilePacket = Packets.tilePacket;

    // Fallback rasterizer: one solid block per character.
    function defaultRasterizeWord(word) {
        var s = String(word || '');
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

    // The Sync Editor's per-line character guide (v0.8.8,
    // piece 2): how many characters a lyric line may carry
    // before it would overflow the CDG safe width at natural
    // size. Derived, not invented: the built-in lyric
    // rasterizer's measured average character width over a
    // representative sample (8px per character cell for the
    // default rasterizer), and the layout's word gap at its
    // default (spacePx 8) costs exactly one more character
    // cell per gap, so a line of N characters (words joined
    // by single spaces, as the editor stores them) renders
    // N * AVG_CHAR_PX wide. floor(SAFE_TEXT_PX / AVG_CHAR_PX)
    // characters therefore fit at 100% with no wrap and no
    // squeeze. It is a GUIDE for the editor only: nothing
    // blocks on it, and the renderer's wrap (piece 1) covers
    // lines that legitimately run longer.
    var CHAR_SAMPLE = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    function measureAvgCharPx(rasterizeWord) {
        var rasterize = rasterizeWord || defaultRasterizeWord;
        var total = 0;
        for (var i = 0; i < CHAR_SAMPLE.length; i++) total += rasterize(CHAR_SAMPLE[i]).width;
        return total / CHAR_SAMPLE.length;
    }
    var AVG_CHAR_PX = measureAvgCharPx();
    var LINE_CHAR_LIMIT = Math.floor(SAFE_TEXT_PX / AVG_CHAR_PX);

    // The same guide measured through a REAL rasterizer
    // (v0.8.25): LINE_CHAR_LIMIT above is derived from the
    // block fallback rasterizer's 8px cells, which never
    // reflected the shipped lyric font at any size. The Sync
    // Editor passes the package builder's own canvas
    // rasterizer (PkgBuild.rasterizeWordCanvas, the lettering
    // every package is actually built with), so the guide
    // tracks the font constant in pkgbuild.js: at bold 16px
    // Arial the sample's measured average is 9.98px per
    // character (Arial Bold advances, cross-checked against
    // Liberation Sans Bold, its metric-compatible twin), and
    // floor(276 / 9.98) = 27 characters fit the safe width.
    // With no rasterizer supplied (or a degenerate one) the
    // fallback figure stands.
    function lineCharLimit(rasterizeWord) {
        if (!rasterizeWord) return LINE_CHAR_LIMIT;
        var avg = measureAvgCharPx(rasterizeWord);
        return avg > 0 ? Math.floor(SAFE_TEXT_PX / avg) : LINE_CHAR_LIMIT;
    }

    // --- Pip words (v0.8.32) ----------------------------------
    // A word of only dashes is Bruce's pip character: in a
    // compiled package it renders as a filled square block,
    // the Sound Choice pip, instead of hyphen glyphs. The
    // block is a square of the active font's cap height,
    // sitting in the cap band, one block per dash, each in a
    // cell at least the dash's own advance wide. The block
    // pixels travel on their own layer (pipRows alongside
    // rows) because their colour behaviour is the reverse
    // of a glyph's: buildCdg draws them in the line's SUNG
    // colour and the sweep XORs them to the background, so
    // a pip disappears when its moment passes, exactly as
    // the SC count-in blocks do. A dash inside a longer word
    // ("WELL-KNOWN") is not a pip word and keeps its hyphen
    // glyph. The editor's own display never sees any of
    // this; only the compiled rendering changes.
    var PIP_WORD_RE = /^-+$/;
    function isPipWord(text) { return PIP_WORD_RE.test(String(text || '').trim()); }

    // Measure the active rasterizer: the cap band (the
    // filled rows of an 'H') and the dash advance. Returns
    // null when the rasterizer draws nothing measurable, in
    // which case a pip word falls back to its glyphs.
    function pipProbes(rasterize) {
        var cap = rasterize('H');
        if (!cap || !cap.rows || !cap.rows.length || !cap.width) return null;
        var top = -1, bottom = -1;
        for (var y = 0; y < cap.rows.length; y++) {
            var row = cap.rows[y], any = false;
            for (var x = 0; x < cap.width; x++) if (row[x]) { any = true; break; }
            if (any) { if (top < 0) top = y; bottom = y; }
        }
        if (top < 0) return null;
        var dash = rasterize('-');
        return {
            height: cap.rows.length, top: top, side: bottom - top + 1,
            adv: dash && dash.width > 0 ? dash.width : 0
        };
    }

    // The pip word's two layers: empty glyph rows (the word
    // still takes its width and its span) and the block(s)
    // on the pip layer.
    function pipBitmap(word, probes) {
        var n = String(word).trim().length;
        var cellW = Math.max(probes.adv, probes.side, 1);
        var width = cellW * n;
        var rows = [], pipRows = [];
        for (var y = 0; y < probes.height; y++) { rows.push(new Uint8Array(width)); pipRows.push(new Uint8Array(width)); }
        for (var i = 0; i < n; i++) {
            var x0 = i * cellW + Math.floor((cellW - probes.side) / 2);
            for (var yy = probes.top; yy < probes.top + probes.side; yy++) {
                for (var xx = x0; xx < x0 + probes.side; xx++) pipRows[yy][xx] = 1;
            }
        }
        return { width: width, rows: rows, pipRows: pipRows };
    }

    // Lay a line's words out left to right. Returns the composed
    // bitmap plus each word's pixel span, so the sweep can
    // follow word timings. The composition is at NATURAL
    // width (rows run past CANVAS_W when the line does): the
    // caller decides what to clip or squeeze (buildCdg fits
    // each page to SAFE_TEXT_PX; the title card's draw clips
    // at the canvas edge, as it always has). The bitmap is 24
    // rows tall for the standard rasterizers; a taller word
    // bitmap (a package font above 16px, v0.8.31) grows it,
    // and a shorter one centres in the 24 rows, so one
    // package's lettering sits consistently in its rows.
    // Pip words (above) compose onto the parallel pipRows
    // layer and their spans carry pip: true.
    function layoutLine(words, rasterizeWord, spacePx) {
        var rasterize = rasterizeWord || defaultRasterizeWord;
        var space = typeof spacePx === 'number' ? spacePx : 8;
        var probes = null, probesDone = false;
        var bmps = (words || []).map(function (w) {
            if (isPipWord(w.text)) {
                if (!probesDone) { probes = pipProbes(rasterize); probesDone = true; }
                if (probes) return pipBitmap(w.text, probes);
            }
            var bmp = rasterize(w.text);
            return { width: bmp.width, rows: bmp.rows, pipRows: null };
        });
        var natural = 0;
        bmps.forEach(function (bmp, wi) { if (wi > 0) natural += space; natural += bmp.width; });
        var rowW = Math.max(CANVAS_W, natural);
        var height = 24;
        bmps.forEach(function (bmp) { if (bmp.rows && bmp.rows.length > height) height = bmp.rows.length; });
        var rows = [], pipRows = [];
        for (var y = 0; y < height; y++) { rows.push(new Uint8Array(rowW)); pipRows.push(new Uint8Array(rowW)); }
        var spans = [], x = 0;
        bmps.forEach(function (bmp, wi) {
            if (wi > 0) x += space;
            var yOff = Math.max(0, Math.floor((24 - bmp.rows.length) / 2));
            for (var ry = 0; ry < bmp.rows.length; ry++) {
                var src = bmp.rows[ry];
                if (!src) continue;
                for (var px = 0; px < bmp.width; px++) if (src[px]) rows[ry + yOff][x + px] = 1;
            }
            if (bmp.pipRows) {
                for (var py = 0; py < bmp.pipRows.length; py++) {
                    var psrc = bmp.pipRows[py];
                    if (!psrc) continue;
                    for (var ppx = 0; ppx < bmp.width; ppx++) if (psrc[ppx]) pipRows[py + yOff][x + ppx] = 1;
                }
            }
            spans.push({ x0: x, x1: x + bmp.width, pip: !!bmp.pipRows });
            x += bmp.width;
        });
        return { width: natural, rows: rows, pipRows: pipRows, spans: spans };
    }

    // Squeeze a laid-out line horizontally by `scale` (< 1):
    // nearest-source sampling of the composed bitmap, spans
    // scaled with it so the sweep still tracks the words.
    // Output rows are CANVAS_W wide again.
    function scaleLaidLine(laid, scale) {
        var outW = Math.max(1, Math.min(SAFE_TEXT_PX, Math.round(laid.width * scale)));
        function scaleRows(srcRows) {
            return (srcRows || []).map(function (row) {
                var out = new Uint8Array(CANVAS_W);
                for (var x = 0; x < outW; x++) {
                    var sx = Math.min(laid.width - 1, Math.floor(x / scale));
                    if (sx >= 0 && row[sx]) out[x] = 1;
                }
                return out;
            });
        }
        var spans = laid.spans.map(function (span) {
            return { x0: Math.round(span.x0 * scale), x1: Math.round(span.x1 * scale), pip: !!span.pip };
        });
        return { width: outW, rows: scaleRows(laid.rows), pipRows: laid.pipRows ? scaleRows(laid.pipRows) : null, spans: spans };
    }

    // Slice a composed line bitmap (rows x CANVAS_W of 0/1)
    // into tile blocks at a screen position: the shared slicer
    // (lib/cdgpackets.js), scanning the full canvas width.
    // The shared slicer scans exactly two tile rows (the 24px
    // line geometry); a taller bitmap (a package font above
    // 16px, v0.8.31) slices its extra tile rows the same way
    // here and appends them in the same tile-row order.
    // Either way the emitted tiles span exactly the bitmap's
    // own tile rows — ceil(height / TILE_H) of them, the
    // band planPages strides by (v0.8.34) — so with adjacent
    // bands sharing an edge, a line's draw still writes only
    // inside its own band and can never smear into the line
    // above or below it.
    function lineTiles(rows, row, col) {
        var tilesWide = Math.ceil(CANVAS_W / TILE_W);
        var out = Packets.lineTiles(rows, row, col, tilesWide);
        for (var t = 2; t * TILE_H < rows.length; t++) {
            for (var tc = 0; tc < tilesWide; tc++) {
                var block = [], any = false;
                for (var y = 0; y < TILE_H; y++) {
                    var brow = [];
                    for (var x = 0; x < TILE_W; x++) {
                        var srcRow = rows[t * TILE_H + y];
                        var v = (srcRow && srcRow[tc * TILE_W + x]) ? 1 : 0;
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

    // --- Title card canvas ------------------------------------
    function createCanvas() {
        return { w: CANVAS_W, h: CANVAS_H, px: new Uint8Array(CANVAS_W * CANVAS_H) };
    }

    function drawBitmap(canvas, bitmap, x0, y0, colour) {
        for (var y = 0; y < bitmap.rows.length; y++) {
            var cy = y0 + y;
            if (cy < 0 || cy >= canvas.h) continue;
            var row = bitmap.rows[y];
            for (var x = 0; x < bitmap.width; x++) {
                var cx = x0 + x;
                if (cx < 0 || cx >= canvas.w) continue;
                if (row[x]) canvas.px[cy * canvas.w + cx] = colour;
            }
        }
    }

    // logo: { width, height, indices: Uint8Array of palette
    // indices, 0 = transparent }.
    function drawLogo(canvas, logo, x0, y0) {
        if (!logo) return;
        for (var y = 0; y < logo.height; y++) {
            var cy = y0 + y;
            if (cy < 0 || cy >= canvas.h) continue;
            for (var x = 0; x < logo.width; x++) {
                var cx = x0 + x;
                if (cx < 0 || cx >= canvas.w) continue;
                var v = logo.indices[y * logo.width + x];
                if (v) canvas.px[cy * canvas.w + cx] = v;
            }
        }
    }

    // Slice the title canvas into per-colour XOR tile specs:
    // [{ row, col, colour, block }]. The screen sits at the
    // background colour when the card shows, so an XOR of the
    // target colour paints exactly that colour's pixels.
    function canvasToTiles(canvas) {
        var out = [];
        var tilesX = Math.ceil(canvas.w / TILE_W), tilesY = Math.ceil(canvas.h / TILE_H);
        for (var ty = 0; ty < tilesY; ty++) {
            for (var tx = 0; tx < tilesX; tx++) {
                var byColour = {};
                for (var y = 0; y < TILE_H; y++) {
                    for (var x = 0; x < TILE_W; x++) {
                        var px = (ty * TILE_H + y) * canvas.w + (tx * TILE_W + x);
                        var v = canvas.px[px];
                        if (!v) continue;
                        if (!byColour[v]) {
                            var empty = [];
                            for (var yy = 0; yy < TILE_H; yy++) empty.push([0, 0, 0, 0, 0, 0]);
                            byColour[v] = empty;
                        }
                        byColour[v][y][x] = 1;
                    }
                }
                Object.keys(byColour).forEach(function (colour) {
                    out.push({ row: CANVAS_ROW + ty, col: CANVAS_COL + tx, colour: Number(colour), block: byColour[colour] });
                });
            }
        }
        return out;
    }

    // Compose the title card: artist and title and the optional
    // extra line centred as text (title colour), the logo at
    // its placed position. Text vertical anchors suit a 24px
    // rasterizer; a taller canvas font simply overlaps less
    // neatly, never incorrectly.
    function composeTitleTiles(opts) {
        opts = opts || {};
        var card = opts.card || {};
        var rasterize = opts.rasterizeWord || defaultRasterizeWord;
        var canvas = createCanvas();
        function centredLine(text, y) {
            var s = String(text || '').trim();
            if (!s) return;
            var words = s.split(/\s+/).map(function (w) { return { text: w }; });
            var laid = layoutLine(words, rasterize, opts.spacePx);
            // Rebuild a bitmap object from the laid-out rows.
            var lx = Math.max(0, Math.round((CANVAS_W - laid.width) / 2));
            drawBitmap(canvas, { width: laid.width, rows: laid.rows }, lx, y, TITLE_COLOUR);
            // A dash-only word on the card draws its pip
            // blocks in the title colour too (the pip layer
            // carries no glyph pixels of its own).
            if (laid.pipRows) drawBitmap(canvas, { width: laid.width, rows: laid.pipRows }, lx, y, TITLE_COLOUR);
        }
        centredLine(card.artist, 30);
        centredLine(card.title, 78);
        centredLine(card.extraLine, 126);
        if (opts.logo) {
            drawLogo(canvas, opts.logo, Math.round(card.logoX || 0), Math.round(card.logoY || 0));
        }
        return canvasToTiles(canvas);
    }

    // --- Session -> render lines -------------------------------
    function isCountInText(text) {
        var s = String(text || '');
        return s.indexOf('-') >= 0 && /^[\s-]*$/.test(s);
    }

    function singerPair(tag) {
        var key = tag === 'singer1' || tag === 'singer2' ? tag : 'both';
        var p = SINGER_HEX[key];
        return { unsung: p.paletteUnswept, sung: p.paletteSwept };
    }

    // Page breaks (v0.8.35) ride from the session line to
    // its render line: pageBreak starts a new page at this
    // line in planPages, pageBreakAfter starts one at the
    // next line. Presentation only — the copies below never
    // touch a timing.
    function carryPageBreak(srcLine, renderLine) {
        if (srcLine && srcLine.pageBreak) renderLine.pageBreak = true;
        if (srcLine && srcLine.pageBreakAfter) renderLine.pageBreakAfter = true;
    }

    // Convert an editor session ({ lines: [{ text, singer,
    // words: [{ text, start, end }] }] }) into render lines.
    // Count-in lines without stamps get the standard window:
    // ending where the next sung line begins, each dash an
    // equal share (the editor stamps the same default when it
    // opens; this covers a session packaged without opening
    // the editor first).
    function sessionToRenderLines(session, durationSec) {
        var src = (session && session.lines) || [];
        var out = [];
        src.forEach(function (line, li) {
            var words = (line.words || []).filter(function (w) { return w && w.text !== undefined; });
            var pair = singerPair(line.singer);
            if (isCountInText(line.text)) {
                var dashes = words.length ? words : String(line.text).replace(/\s+/g, ' ').trim().split(' ').filter(Boolean).map(function (t) { return { text: t, start: null, end: null }; });
                var stamped = dashes.length && dashes.every(function (w) { return typeof w.start === 'number'; });
                var start, end;
                if (stamped) {
                    start = dashes[0].start;
                    end = dashes[dashes.length - 1].end || dashes[dashes.length - 1].start + 1;
                    // Per-dash end fallback, same as sung words
                    // below (v0.8.12, review 1.4): a stamped dash
                    // with a missing or degenerate end was
                    // silently skipped by the sweep loop.
                    dashes = dashes.map(function (w) {
                        return { text: w.text, start: w.start, end: (typeof w.end === 'number' && w.end > w.start) ? w.end : w.start + 0.4 };
                    });
                } else {
                    var next = null;
                    for (var j = li + 1; j < src.length; j++) {
                        var nw = (src[j].words || []).find(function (w) { return typeof w.start === 'number'; });
                        if (nw) { next = nw.start; break; }
                    }
                    end = typeof next === 'number' ? next : (durationSec || 0);
                    start = Math.max(0, end - Math.max(1, dashes.length));
                    var share = (end - start) / Math.max(1, dashes.length);
                    dashes = dashes.map(function (w, i) {
                        return { text: w.text, start: start + i * share, end: start + (i + 1) * share };
                    });
                }
                var ciLine = { text: line.text, start: start, end: end, unsung: pair.unsung, sung: pair.sung, words: dashes, countIn: true };
                carryPageBreak(line, ciLine);
                out.push(ciLine);
                return;
            }
            var timed = words.filter(function (w) { return typeof w.start === 'number'; });
            if (!timed.length) return; // an untimed line cannot render
            var lstart = timed[0].start;
            var lend = timed[timed.length - 1].end;
            if (typeof lend !== 'number' || lend <= lstart) lend = lstart + 2.5;
            var rl = {
                text: line.text, start: lstart, end: lend, unsung: pair.unsung, sung: pair.sung,
                words: timed.map(function (w) {
                    return { text: w.text, start: w.start, end: (typeof w.end === 'number' && w.end > w.start) ? w.end : w.start + 0.4 };
                })
            };
            carryPageBreak(line, rl);
            out.push(rl);
        });
        return out;
    }

    // Word-wrap one render line at natural size: greedily
    // pack its words into rows whose composed width fits
    // SAFE_TEXT_PX, breaking only at word boundaries. Returns
    // [{ words, laid }] — each row's words (the line's own
    // word objects, so timings carry) and its composed
    // bitmap. A word wider than the safe width sits alone on
    // its row and overflows it; the page scale in buildCdg
    // is the backstop for that row. A line that would wrap
    // past the page's row budget (planPages' fit capacity:
    // ROWS_PER_PAGE at the standard line height, less under
    // a tall package font) is NOT wrapped at all: it stays
    // whole on a single (over-wide) row and the same
    // backstop shrinks it, because a source line never
    // splits across pages and a page cannot hold it
    // either way.
    function wrapLineRows(line, rasterizeWord, spacePx, maxRows) {
        var rasterize = rasterizeWord || defaultRasterizeWord;
        var rowBudget = typeof maxRows === 'number' ? maxRows : ROWS_PER_PAGE;
        var words = line.words && line.words.length ? line.words : [{ text: line.text, start: line.start, end: line.end }];
        var full = layoutLine(words, rasterize, spacePx);
        var groups = [], a = 0;
        for (var b = 0; b < words.length; b++) {
            if (b > a && full.spans[b].x1 - full.spans[a].x0 > SAFE_TEXT_PX) {
                groups.push([a, b]);
                a = b;
            }
        }
        groups.push([a, words.length]);
        if (groups.length > rowBudget) groups = [[0, words.length]];
        return groups.map(function (g) {
            var subset = words.slice(g[0], g[1]);
            return { words: subset, laid: layoutLine(subset, rasterize, spacePx) };
        });
    }

    // Group render lines into pages of display ROWS: pack
    // lines into a page until the next line's wrapped rows
    // would exceed the page's fit capacity, then start a
    // new page. A hand-placed page break (v0.8.35: a line's
    // pageBreak, or the previous line's pageBreakAfter)
    // starts a new page at that line regardless of the
    // room left. Once the pages are packed, each page's
    // rows are centred vertically as a block (v0.8.35):
    // the block of display rows sits in the middle of the
    // same text area the fit rule measures, instead of
    // always starting at FIRST_LINE_ROW — a full page
    // barely moves, a two-line page floats to the middle.
    // The showAt computed here is the starting
    // point (the old writer's rule: PAGE_LEAD_IN_S before
    // the first line sings, never before the previous
    // page's last line has ended); buildCdg re-schedules
    // each page's draw per line group from the groups'
    // actual packet counts (draw-ahead v0.8.10, staggered
    // per line v0.8.11) before emitting. Each page
    // carries its source lines (in order) and its rows
    // (each with the screen row it draws at).
    function planPages(lines, rasterizeWord, spacePx) {
        var timed = (lines || []).filter(function (l) { return l && typeof l.start === 'number'; });
        // Page geometry follows the rasterizer's word height
        // (v0.8.31): the line band is the word bitmap's
        // height floored at the standard 24px (layoutLine
        // centres a shorter bitmap in that band, so the
        // band never shrinks below it). The stride IS the
        // band's own tile rows at every font size (v0.8.34):
        // the one-tile separator row every earlier geometry
        // carried is gone, so adjacent lines touch and the
        // pitch is the band itself — 24px at the standard
        // height, the Sound Choice pitch Bruce asked to
        // match exactly, and a taller bitmap's own height
        // rounded up to whole tiles above that (a 34-row
        // bitmap strides 3 tiles, 36px). Capacity is by
        // fit: a display row counts only while its whole
        // band ends at or above the canvas's last tile row
        // (CANVAS_ROW + CANVAS_H / TILE_H - 1), so bands
        // keep the same one-tile margin at the bottom of
        // the visible canvas that FIRST_LINE_ROW keeps at
        // the top, and no band ever sits flush against the
        // border or reaches into it — the pre-v0.8.34 fit
        // let a low band end on the canvas's bottom edge
        // at big sizes, and the four-row cap hid how much
        // room the fit actually had. The fit count is
        // capped at ROWS_PER_PAGE (seven, the SC count).
        var rasterize = rasterizeWord || defaultRasterizeWord;
        var linePx = 24;
        if (timed.length) {
            var probe = rasterize('M');
            if (probe && probe.rows && probe.rows.length > linePx) linePx = probe.rows.length;
        }
        var bandTiles = Math.ceil(linePx / TILE_H);
        var stride = bandTiles;
        var lastBandEnd = CANVAS_ROW + CANVAS_H / TILE_H - 1;
        var fit = 0;
        while (FIRST_LINE_ROW + fit * stride + bandTiles <= lastBandEnd) fit++;
        var capacity = Math.max(1, Math.min(ROWS_PER_PAGE, fit));
        var pages = [];
        var page = null;
        var prevLine = null;
        timed.forEach(function (line) {
            var rows = wrapLineRows(line, rasterizeWord, spacePx, capacity);
            // A hand break forces a new page at this line
            // however much room the current page has left
            // (v0.8.35). Only a page already holding lines
            // can be broken away from, so a break on the
            // first line, or two breaks in a row, never
            // mints an empty page.
            var handBreak = !!(page && page.lines.length && (line.pageBreak || (prevLine && prevLine.pageBreakAfter)));
            if (!page || handBreak || page.rows.length + rows.length > capacity) {
                var prevEnd = pages.length ? pages[pages.length - 1].lines[pages[pages.length - 1].lines.length - 1].end : 0;
                var showAt = Math.max(0, prevEnd + 0.05, line.start - PAGE_LEAD_IN_S);
                if (pages.length && showAt < prevEnd) showAt = prevEnd;
                page = { showAt: Math.round(showAt * 100) / 100, rows: [], lines: [] };
                pages.push(page);
            }
            rows.forEach(function (row) {
                page.rows.push({
                    line: line, words: row.words, laid: row.laid,
                    row: FIRST_LINE_ROW + page.rows.length * stride
                });
            });
            page.lines.push(line);
            prevLine = line;
        });
        // Centre each page's block of rows vertically
        // (v0.8.35): the block spans (rows - 1) strides
        // plus its last band; the text area spans
        // FIRST_LINE_ROW through lastBandEnd. Half the
        // slack (floored to whole tile rows) goes above
        // the block, the rest below, so a page's rows keep
        // their pitch and only their anchor moves. A page
        // at full capacity has no slack worth moving for.
        var areaSpan = lastBandEnd - FIRST_LINE_ROW + 1;
        pages.forEach(function (p) {
            if (!p.rows.length) return;
            var blockSpan = (p.rows.length - 1) * stride + bandTiles;
            var shift = Math.floor((areaSpan - blockSpan) / 2);
            if (shift > 0) p.rows.forEach(function (r) { r.row += shift; });
        });
        return pages;
    }

    // Copy a render line with every timing (the line's own
    // start/end and each word's) moved by dt seconds. The
    // package timing transform works on copies: buildCdg
    // never mutates the lines it is handed, so the session
    // behind them keeps its authored timings untouched.
    function shiftRenderLine(line, dt) {
        var out = Object.assign({}, line);
        if (typeof line.start === 'number') out.start = line.start + dt;
        if (typeof line.end === 'number') out.end = line.end + dt;
        if (Array.isArray(line.words)) {
            out.words = line.words.map(function (w) {
                var c = Object.assign({}, w);
                if (typeof w.start === 'number') c.start = w.start + dt;
                if (typeof w.end === 'number') c.end = w.end + dt;
                return c;
            });
        }
        return out;
    }

    // Build the full .cdg stream.
    // input: { lines (render lines), durationSec, palette,
    //          titleTiles, rasterizeWord, spacePx }
    // The lines arrive on the AUTHORED timeline and leave on
    // the PACKAGE timeline: every timing shifts by
    // TIMING_SHIFT_S (the v0.8.37 transform above) and the
    // duration grows by the full TITLE_CARD_BUFFER_S, to
    // match the padded package audio. The title card is not
    // shifted — it still emits at TITLE_AT_S and holds
    // TITLE_HOLD_S, now over the buffer's silence.
    function buildCdg(input) {
        input = input || {};
        var palette = input.palette || buildPalette({});
        var rasterize = input.rasterizeWord || defaultRasterizeWord;
        var lines = (input.lines || []).map(function (l) { return shiftRenderLine(l, TIMING_SHIFT_S); });
        var durationSec = (typeof input.durationSec === 'number' && input.durationSec > 0)
            ? input.durationSec + TITLE_CARD_BUFFER_S : input.durationSec;
        var events = [];
        function emit(t, pkt) { events.push({ t: Math.max(0, t), packet: pkt, seq: events.length }); }

        emit(0, clutPacket(palette, false));
        emit(0, clutPacket(palette, true));
        emit(0, borderPresetPacket(0));
        emit(0, memoryPresetPacket(0));

        var pages = planPages(lines, rasterize, input.spacePx);

        // A set title card ALWAYS opens the package: it emits
        // at TITLE_AT_S and holds for TITLE_HOLD_S seconds,
        // and the first lyric page's draw clamps to no
        // earlier than the card's end (the floor in the
        // draw-ahead scheduling below). Since v0.8.37 the
        // lyric timings arrive here already shifted by the
        // title card buffer, so the earliest possible first
        // word (authored 0) sits at 2.912 s, past the card's
        // 2.3 s end: the floor is now a backstop no real
        // timing can reach, not the clamp that used to slip
        // instant-start songs' first sweeps. No first-page
        // timing may silently drop a card that was set.
        var hasCard = !!(input.titleTiles && input.titleTiles.length);
        if (hasCard) {
            input.titleTiles.forEach(function (tile) {
                emit(TITLE_AT_S, tilePacket(true, 0, tile.colour, tile.row, tile.col, tile.block));
            });
        }
        if (input.report) {
            input.report.titleCardIncluded = hasCard;
            // The package timing transform this stream was
            // compiled under (v0.8.37), recorded so a stored
            // render report always says which timeline its
            // page times are on: they are package times,
            // authored + timingShiftSec.
            input.report.timingShiftSec = TIMING_SHIFT_S;
            input.report.titleBufferSec = TITLE_CARD_BUFFER_S;
            input.report.baselineAdvanceMs = BASELINE_ADVANCE_MS;
            input.report.pageScales = [];
            input.report.pageRows = [];
            input.report.pageDrawSeconds = [];
            input.report.pageDrawLeads = [];
            input.report.pageLineDrawSeconds = [];
            input.report.pageLineSlips = [];
        }

        pages.forEach(function (page, pageIndex) {
            // Wrapping (planPages) already brought every row
            // inside SAFE_TEXT_PX at natural size, so the
            // uniform page scale is the BACKSTOP only: it
            // engages when a row still overflows (a single
            // word wider than the safe width, or a line kept
            // whole past the row budget) and squeezes the
            // whole page by one factor, floored at
            // MIN_PAGE_SCALE — a row wider than
            // SAFE_TEXT_PX / MIN_PAGE_SCALE still runs past
            // at the floor, the legibility trade v0.8.7 made.
            var widest = 0;
            page.rows.forEach(function (row) { if (row.laid.width > widest) widest = row.laid.width; });
            var scale = widest > SAFE_TEXT_PX ? Math.max(MIN_PAGE_SCALE, SAFE_TEXT_PX / widest) : 1;

            // Prepare every row's tiles BEFORE emitting any
            // of them: the draw-ahead scheduling below needs
            // the page's true draw packet count up front.
            // Centre each row on the canvas: shift it right
            // by half the slack, snapped DOWN to whole tiles
            // (tile blocks are the draw granularity); the
            // sub-tile remainder, under 6px, is the precision
            // limit of the format. The sweep math stays in
            // bitmap coordinates (tileX from the unshifted
            // columns); only the emitted tile columns carry
            // the shift.
            var prepared = page.rows.map(function (row) {
                var laid = scale < 1 ? scaleLaidLine(row.laid, scale) : row.laid;
                var offsetTiles = Math.max(0, Math.floor((CANVAS_W - laid.width) / 2 / TILE_W));
                return {
                    row: row, laid: laid, offsetTiles: offsetTiles,
                    tiles: lineTiles(laid.rows, row.row, TEXT_COL),
                    pipTiles: laid.pipRows ? lineTiles(laid.pipRows, row.row, TEXT_COL) : []
                };
            });
            // Staggered per-line draw (v0.8.11; see
            // DRAW_AHEAD_MARGIN_S): group the page's rows by
            // source line — a line group holds every row the
            // line wraps into, because a wrapped line's
            // sweep continues onto its next row, so the
            // whole group is due at the line's start. Each
            // group is scheduled like a page was in v0.8.10:
            // its draw starts lead seconds before its line's
            // first word, where the lead covers the group's
            // own burst plus the margin and never less than
            // the ordinary PAGE_LEAD_IN_S. The floors: the
            // page's memory preset and its first group keep
            // the v0.8.10 floors exactly (page 1 never draws
            // over a set title card, or before 0; a later
            // page never draws before the previous page's
            // last word has ended + the small gap — a page
            // cannot paint over the previous page while it
            // is still singing), and a later group never
            // draws before its own page's preset. When a
            // floor forces a draw later than the ideal, the
            // burst overruns into that line's first word and
            // its sweep slips by the residue: that residue
            // is the format's hard limit, not a scheduling
            // choice, and the render report shows it per
            // line (pageLineSlips: draw finish minus the
            // line's first word, so at or below zero means
            // the line swept on time). The page-level fields
            // keep their v0.8.10 meaning for the first
            // group, whose burst carries the memory preset.
            var groups = [];
            prepared.forEach(function (p) {
                var g = groups[groups.length - 1];
                if (!g || g.line !== p.row.line) {
                    g = { line: p.row.line, rows: [], drawPackets: 0, drawSeconds: 0, drawAt: 0 };
                    groups.push(g);
                }
                g.rows.push(p);
                g.drawPackets += p.tiles.length + p.pipTiles.length;
            });
            groups[0].drawPackets += 1; // the memory preset
            var pageFloor;
            if (pageIndex === 0) {
                pageFloor = hasCard ? TITLE_AT_S + TITLE_HOLD_S : 0;
            } else {
                var prevLines = pages[pageIndex - 1].lines;
                pageFloor = prevLines[prevLines.length - 1].end + 0.05;
            }
            groups.forEach(function (g, gi) {
                g.drawSeconds = g.drawPackets / PACKETS_PER_SECOND;
                var lead = Math.max(PAGE_LEAD_IN_S, g.drawSeconds + DRAW_AHEAD_MARGIN_S);
                var drawAt = Math.max(gi === 0 ? pageFloor : groups[0].drawAt, g.line.start - lead);
                if (gi > 0) {
                    var prev = groups[gi - 1];
                    var serialFloor = prev.drawAt + prev.drawSeconds;
                    // Serialisation guard: a burst may not
                    // be scheduled inside the previous
                    // group's burst — the packer serialises
                    // same-instant packets anyway, and the
                    // schedule (and the report's slips) must
                    // say where the burst truly lands.
                    drawAt = Math.max(drawAt, serialFloor);
                    // First-word guard: a burst still in
                    // flight across the previous line's
                    // first word queues that word's whole
                    // sweep behind it (the burst's packets
                    // all sort before the sweep's first
                    // step), so when a burst would straddle
                    // that word, pull it earlier to clear
                    // the word by the margin — the stream
                    // there is the previous line's lead-in
                    // and is idle. The floors still win when
                    // they bind: a floored page boundary is
                    // the hard-limit case, not this one.
                    if (drawAt <= prev.line.start && drawAt + g.drawSeconds > prev.line.start - DRAW_AHEAD_MARGIN_S) {
                        drawAt = Math.max(gi === 0 ? pageFloor : groups[0].drawAt, serialFloor,
                            prev.line.start - g.drawSeconds - DRAW_AHEAD_MARGIN_S);
                    }
                }
                // Quantize UP to an exact packet slot
                // (v0.8.12, review 1.3): rounding to 10 ms
                // could round DOWN by up to 5 ms (~1.5
                // packets), into the previous group's burst,
                // silently breaking the serialisation floor
                // above. Slot-exact arithmetic keeps the
                // schedule the packer actually emits.
                g.drawAt = Math.ceil(drawAt * PACKETS_PER_SECOND) / PACKETS_PER_SECOND;
            });
            page.showAt = groups[0].drawAt;

            if (input.report) {
                input.report.pageScales.push(scale);
                input.report.pageRows.push(page.rows.length);
                input.report.pageDrawSeconds.push(Math.round(groups[0].drawSeconds * 1000) / 1000);
                input.report.pageDrawLeads.push(Math.round((page.lines[0].start - page.showAt) * 1000) / 1000);
                input.report.pageLineDrawSeconds.push(groups.map(function (g) { return Math.round(g.drawSeconds * 1000) / 1000; }));
                input.report.pageLineSlips.push(groups.map(function (g) { return Math.round((g.drawAt + g.drawSeconds - g.line.start) * 1000) / 1000; }));
            }

            emit(page.showAt, memoryPresetPacket(0));
            groups.forEach(function (g) { g.rows.forEach(function (p) {
                var row = p.row;
                var line = row.line;
                var laid = p.laid;
                var tiles = p.tiles;
                tiles.forEach(function (tile) {
                    emit(g.drawAt, tilePacket(false, 0, line.unsung, tile.row, tile.col + p.offsetTiles, tile.block));
                });
                // Pip blocks draw with the line group too, in
                // the line's SUNG colour (v0.8.32): a pip is
                // born sung and its sweep below takes it to
                // the background, the Sound Choice behaviour.
                p.pipTiles.forEach(function (tile) {
                    emit(g.drawAt, tilePacket(false, 0, line.sung, tile.row, tile.col + p.offsetTiles, tile.block));
                });
                // Per-word sweep: within each word's own
                // window, walk the front across its pixel span
                // in 2px steps, XORing newly covered glyph
                // pixels (unsung ^ sung flips them). The spans
                // are this ROW's words, so a wrapped line's
                // sweep simply continues onto its next row.
                // A pip span sweeps its own tile layer with
                // (sung ^ background): background is palette
                // index 0 by construction, so the XOR colour
                // is the sung index itself, and a swept pip
                // pixel lands on the background and disappears.
                var xorColour = (line.unsung ^ line.sung) & 0x0F;
                var spans = row.words.map(function (w, wi) {
                    var span = laid.spans[wi] || { x0: 0, x1: laid.width };
                    return { x0: span.x0, x1: span.x1, start: w.start, end: w.end, pip: !!span.pip };
                });
                spans.forEach(function (span) {
                    if (!(span.x1 > span.x0) || !(span.end > span.start)) return;
                    var spanTiles = span.pip ? p.pipTiles : tiles;
                    var spanXor = span.pip ? (line.sung & 0x0F) : xorColour;
                    for (var x = span.x0 + 2; x < span.x1 + 2; x += 2) {
                        var sweepX = Math.min(x, span.x1);
                        var t = span.start + (span.end - span.start) * ((sweepX - span.x0) / (span.x1 - span.x0));
                        // A sweep packet may never precede its
                        // own line group's draw (the title card
                        // can hold page 1's first group past a
                        // word's window): it would XOR ghost
                        // pixels over a row that has not been
                        // painted yet. Clamped to the group
                        // draw, the word simply lands already
                        // sung.
                        if (t < g.drawAt) t = g.drawAt;
                        spanTiles.forEach(function (tile) {
                            var tileX = (tile.col - TEXT_COL) * TILE_W;
                            if (sweepX <= tileX || x - 2 >= tileX + TILE_W) return;
                            var block = tile.block.map(function (brow, by) {
                                return brow.map(function (v, bx) {
                                    var px = tileX + bx;
                                    return v && px >= x - 2 && px < sweepX ? 1 : 0;
                                });
                            });
                            if (block.some(function (brow) { return brow.some(Boolean); })) {
                                emit(t, tilePacket(true, 0, spanXor, tile.row, tile.col + p.offsetTiles, block));
                            }
                        });
                    }
                });
            }); });
        });

        events.sort(function (a, b) { return (a.t - b.t) || (a.seq - b.seq); });
        var lastEnd = pages.length ? pages[pages.length - 1].lines[pages[pages.length - 1].lines.length - 1].end : 0;
        var totalPackets = Math.ceil(Math.max(durationSec || 0, lastEnd + 0.5) * PACKETS_PER_SECOND);
        // Pre-size for serialisation overflow too (v0.8.12,
        // review 1.5): bursts pushed past their timestamps can
        // carry the final index beyond the duration estimate,
        // and the buffer used to grow one packet (one full copy)
        // at a time from there. Size for the last event's slot
        // plus every event serialising behind it, and grow
        // geometrically as a backstop.
        var lastEventSlot = events.length ? Math.round(events[events.length - 1].t * PACKETS_PER_SECOND) : 0;
        var out = new Uint8Array(Math.max(totalPackets, events.length, lastEventSlot + events.length) * PACKET_BYTES);
        var lastIdx = -1;
        events.forEach(function (ev) {
            var idx = Math.round(ev.t * PACKETS_PER_SECOND);
            if (idx <= lastIdx) idx = lastIdx + 1;
            lastIdx = idx;
            if ((idx + 1) * PACKET_BYTES > out.length) {
                var bigger = new Uint8Array(Math.max((idx + 1) * 2, out.length * 2 / PACKET_BYTES) * PACKET_BYTES);
                bigger.set(out);
                out = bigger;
            }
            out.set(ev.packet, idx * PACKET_BYTES);
        });
        return out;
    }

    // --- Frame player (v0.8.30) --------------------------------
    // Decode a compiled stream back to the screen it shows at
    // a given second. The Sync Editor's preview paints exactly
    // this frame, so what Bruce spaces and splits lines
    // against is the compiled file itself: the preview runs
    // the live session through the same compile the package
    // build uses (PkgBuild.compileLines over buildCdg) and
    // decodes THOSE bytes. There is no second layout anywhere
    // in the path — wrapping, page composition, row positions,
    // singer colours, the per-word sweep and the draw-ahead
    // slips are whatever buildCdg put in the stream.
    //
    // The decode semantics mirror the player's decoder
    // (public/player/lib/cdg.js) packet for packet: memory
    // and border presets, tile blocks and XOR tiles, scroll
    // presets and copies, CLUT loads, the standard colour
    // layout. The two decoders are twins in the cdgpackets
    // sense, and tests/creator-cdg-preview.test.js pins them
    // to identical frames on fixture streams so the copies
    // cannot drift silently.
    //
    // The screen is the full CDG raster: 300x216 palette
    // indices (the 288x192 canvas buildCdg composes onto sits
    // inside it at tile offset 1,1, the border ring around it
    // carried by the border preset).
    var FRAME_W = 300, FRAME_H = 216, FRAME_COLS = 50, FRAME_ROWS = 18;

    // The player's decodeColor: one 12-bit CDG colour packed
    // in 2 bytes, channels scaled to 8-bit by *17.
    function frameDecodeColor(b0, b1) {
        var r = (b0 & 0x3C) >> 2;
        var g = ((b0 & 0x03) << 2) | ((b1 & 0x30) >> 4);
        var b = b1 & 0x0F;
        return [r * 17, g * 17, b * 17];
    }

    function createFramePlayer(bytes) {
        var data = bytes || new Uint8Array(0);
        var totalPackets = Math.floor(data.length / PACKET_BYTES);
        var pixels = new Uint8Array(FRAME_W * FRAME_H);
        var palette = [];
        for (var i = 0; i < 16; i++) palette.push([0, 0, 0]);
        var cursor = 0; // packets applied so far
        var dirty = true;

        function setPixel(x, y, color) {
            if (x < 0 || x >= FRAME_W || y < 0 || y >= FRAME_H) return;
            pixels[y * FRAME_W + x] = color & 0x0F;
        }

        function fill(color) {
            pixels.fill(color & 0x0F);
            dirty = true;
        }

        function fillBorder(color) {
            // Outer 6px ring around the inner area, as the
            // player's decoder paints it.
            for (var x = 0; x < FRAME_W; x++) {
                for (var y = 0; y < 6; y++) setPixel(x, y, color);
                for (var yy = FRAME_H - 6; yy < FRAME_H; yy++) setPixel(x, yy, color);
            }
            for (var y2 = 0; y2 < FRAME_H; y2++) {
                for (var xx = 0; xx < 6; xx++) setPixel(xx, y2, color);
                for (var xx2 = FRAME_W - 6; xx2 < FRAME_W; xx2++) setPixel(xx2, y2, color);
            }
            dirty = true;
        }

        // d is the byte offset of the packet's 16 data bytes.
        function drawTile(d, xor) {
            var color0 = data[d] & 0x0F;
            var color1 = data[d + 1] & 0x0F;
            var row = data[d + 2] & 0x1F;
            var col = data[d + 3] & 0x3F;
            if (row >= FRAME_ROWS || col >= FRAME_COLS) return;
            var baseX = col * TILE_W, baseY = row * TILE_H;
            for (var y = 0; y < TILE_H; y++) {
                var bits = data[d + 4 + y] & 0x3F;
                for (var x = 0; x < TILE_W; x++) {
                    var bit = (bits >> (5 - x)) & 1;
                    var px = baseX + x, py = baseY + y;
                    if (px >= FRAME_W || py >= FRAME_H) continue;
                    var idx = py * FRAME_W + px;
                    if (xor) pixels[idx] = (pixels[idx] ^ (bit ? color1 : color0)) & 0x0F;
                    else pixels[idx] = bit ? color1 : color0;
                }
            }
            dirty = true;
        }

        function scroll(d, copy) {
            var color = data[d] & 0x0F;
            var h = data[d + 1], v = data[d + 2];
            var hCmd = h & 0x03, vCmd = v & 0x03;
            var hCopy = copy || (h & 0x10) !== 0;
            var vCopy = copy || (v & 0x10) !== 0;
            var dx = hCmd === 1 ? TILE_W : (hCmd === 2 ? -TILE_W : 0);
            var dy = vCmd === 1 ? TILE_H : (vCmd === 2 ? -TILE_H : 0);
            if (!dx && !dy) return;
            var next = new Uint8Array(FRAME_W * FRAME_H);
            if (!hCopy && !vCopy) next.fill(color);
            for (var y = 0; y < FRAME_H; y++) {
                for (var x = 0; x < FRAME_W; x++) {
                    var sx = x - dx, sy = y - dy;
                    if (sx >= 0 && sx < FRAME_W && sy >= 0 && sy < FRAME_H) {
                        next[y * FRAME_W + x] = pixels[sy * FRAME_W + sx];
                    } else if (hCopy || vCopy) {
                        var wx = ((sx % FRAME_W) + FRAME_W) % FRAME_W;
                        var wy = ((sy % FRAME_H) + FRAME_H) % FRAME_H;
                        next[y * FRAME_W + x] = pixels[wy * FRAME_W + wx];
                    }
                }
            }
            pixels.set(next);
            dirty = true;
        }

        function loadClut(d, high) {
            var base = high ? 8 : 0;
            for (var i = 0; i < 8; i++) {
                palette[base + i] = frameDecodeColor(data[d + i * 2], data[d + i * 2 + 1]);
            }
            dirty = true;
        }

        function processPacketAt(off) {
            if (data[off] !== 0x09) return; // not a graphics packet
            var inst = data[off + 1] & 0x3F;
            var d = off + 4;
            // Instruction values per the CD+G spec, the same
            // numbering the player's decoder switches on.
            switch (inst) {
                case 1: fill(data[d]); break;                    // memory preset
                case 2: fillBorder(data[d] & 0x0F); break;       // border preset
                case 6: drawTile(d, false); break;               // tile block
                case 20: scroll(d, false); break;                // scroll preset
                case 24: scroll(d, true); break;                 // scroll copy
                case 28: break;                                  // transparent colour: no index change
                case 30: loadClut(d, false); break;              // CLUT low (0-7)
                case 31: loadClut(d, true); break;               // CLUT high (8-15)
                case 38: drawTile(d, true); break;               // tile block XOR
                default: break;                                  // unknown: ignore
            }
        }

        function reset() {
            pixels.fill(0);
            for (var i = 0; i < 16; i++) palette[i] = [0, 0, 0];
            cursor = 0;
            dirty = true;
        }

        function frame() {
            return { pixels: pixels, palette: palette, width: FRAME_W, height: FRAME_H };
        }

        // Advance the screen to time t (seconds since the
        // stream's start) and return the frame. Packets apply
        // in stream order up to the packet slot t falls in:
        // incrementally while time moves forward (a handful
        // of packets per animation frame), and a seek back
        // resets and replays from the top, exactly as a CDG
        // player rides the same stream.
        function advanceTo(t) {
            var target = Math.floor(Math.max(0, t || 0) * PACKETS_PER_SECOND);
            if (target > totalPackets) target = totalPackets;
            if (target < cursor) reset();
            while (cursor < target) { processPacketAt(cursor * PACKET_BYTES); cursor++; }
            return frame();
        }

        // Paint the frame at time t into a 2d context whose
        // canvas is FRAME_W x FRAME_H (CSS scales it up; the
        // editor's canvas asks for pixelated rendering so it
        // reads like the real output). Returns false when the
        // screen has not changed since the last paint.
        function renderTo(ctx, t) {
            advanceTo(t);
            if (!dirty) return false;
            var img = ctx.createImageData(FRAME_W, FRAME_H);
            var out = img.data;
            for (var i = 0; i < pixels.length; i++) {
                var c = palette[pixels[i]];
                out[i * 4] = c[0];
                out[i * 4 + 1] = c[1];
                out[i * 4 + 2] = c[2];
                out[i * 4 + 3] = 255;
            }
            ctx.putImageData(img, 0, 0);
            dirty = false;
            return true;
        }

        return {
            advanceTo: advanceTo,
            frame: frame,
            renderTo: renderTo,
            packetCount: totalPackets,
            durationSec: totalPackets / PACKETS_PER_SECOND
        };
    }

    // One-shot: the frame a compiled stream shows at time t.
    function renderFrameAt(bytes, t) {
        return createFramePlayer(bytes).advanceTo(t);
    }

    return {
        buildCdg: buildCdg,
        createFramePlayer: createFramePlayer,
        renderFrameAt: renderFrameAt,
        FRAME_W: FRAME_W,
        FRAME_H: FRAME_H,
        buildPalette: buildPalette,
        composeTitleTiles: composeTitleTiles,
        createCanvas: createCanvas,
        drawBitmap: drawBitmap,
        drawLogo: drawLogo,
        canvasToTiles: canvasToTiles,
        layoutLine: layoutLine,
        wrapLineRows: wrapLineRows,
        planPages: planPages,
        measureAvgCharPx: measureAvgCharPx,
        AVG_CHAR_PX: AVG_CHAR_PX,
        LINE_CHAR_LIMIT: LINE_CHAR_LIMIT,
        lineCharLimit: lineCharLimit,
        ROWS_PER_PAGE: ROWS_PER_PAGE,
        sessionToRenderLines: sessionToRenderLines,
        defaultRasterizeWord: defaultRasterizeWord,
        hexToCdg: hexToCdg,
        isCountInText: isCountInText,
        isPipWord: isPipWord,
        TITLE_COLOUR: TITLE_COLOUR,
        TITLE_AT_S: TITLE_AT_S,
        TITLE_HOLD_S: TITLE_HOLD_S,
        TITLE_CARD_BUFFER_S: TITLE_CARD_BUFFER_S,
        BASELINE_ADVANCE_MS: BASELINE_ADVANCE_MS,
        TIMING_SHIFT_S: TIMING_SHIFT_S,
        shiftRenderLine: shiftRenderLine,
        PAGE_LEAD_IN_S: PAGE_LEAD_IN_S,
        DRAW_AHEAD_MARGIN_S: DRAW_AHEAD_MARGIN_S,
        SAFE_TEXT_PX: SAFE_TEXT_PX,
        MIN_PAGE_SCALE: MIN_PAGE_SCALE,
        LOGO_SLOTS: LOGO_SLOTS,
        SINGER_HEX: SINGER_HEX,
        CANVAS_W: CANVAS_W,
        CANVAS_H: CANVAS_H,
        PACKETS_PER_SECOND: PACKETS_PER_SECOND
    };
});
