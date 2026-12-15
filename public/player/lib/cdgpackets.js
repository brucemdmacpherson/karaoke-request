// CDG packet primitives: the one implementation of the
// CD+Graphics packet machinery (Dec 14, 2026 consolidation,
// Phase 4). Pure JS, no dependencies. Works in the browser
// (window.KaraokeCdgPackets) and in Node (require).
//
// Before this module the packet code lived twice: the legacy
// writer (public/player/lib/cdgwrite.js) and the Creator's
// renderer (creator-service/lib/cdgrender.js, "adapted from"
// the writer). The split had already bitten once: the
// v3.9.100 CLUT fix had to be applied in three places. Both
// encoders now build every packet through this module and
// keep only their own palette/paging policy.
//
// The Creator is a separate service and cannot load this
// file, so the module lives there too
// (creator-service/lib/cdgpackets.js); the two bodies are
// identical and the Phase 4 tests pin both encoders to
// byte-identical output on a fixture set, decoded through
// the shared decoder (lib/cdg.js), so the copies cannot
// drift silently.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeCdgPackets = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    var PACKET_BYTES = 24, PACKETS_PER_SECOND = 300;
    var TILE_W = 6, TILE_H = 12;

    // 4-bit-per-channel CDG colour packing, standard CD+G
    // layout (inverse of lib/cdg.js decodeColor as of
    // v3.9.100): byte 1 = 00RRRRGG, byte 2 = 00GGBBBB.
    function encodeColor(r, g, b) {
        r &= 0x0F; g &= 0x0F; b &= 0x0F;
        return [((r << 2) | (g >> 2)) & 0x3F, (((g & 0x03) << 4) | b) & 0x3F];
    }

    function packet(instruction, data16) {
        var p = new Uint8Array(PACKET_BYTES);
        p[0] = 0x09;
        p[1] = instruction & 0x3F;
        for (var i = 0; i < 16; i++) p[4 + i] = (data16 && data16[i]) || 0;
        return p;
    }

    // One CLUT (colour lookup table) packet: the low half
    // (colours 0-7, instruction 30) or the high half (8-15,
    // instruction 31) of a 16-entry palette of 4-bit [r,g,b].
    function clutPacket(palette, high) {
        var data = [];
        var base = high ? 8 : 0;
        for (var i = 0; i < 8; i++) {
            var enc = encodeColor(palette[base + i][0], palette[base + i][1], palette[base + i][2]);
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

    // One tile block (or XOR) packet from a 12x6 pixel block
    // of 0/1 glyph bits. color0 applies to 0 bits, color1 to
    // 1 bits (for XOR: the value XORed into those pixels).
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

    // Slice a 24-row bitmap (rows of 0/1 values) into the
    // non-empty 12x6 tile blocks at a screen tile position
    // (row, col), scanning tilesWide tile columns. Returns
    // [{ row, col, block }] with block = 12 rows of 6 bits.
    // The caller owns tilesWide: the legacy writer scans the
    // bitmap's own width, the Creator renderer scans the
    // full 288px canvas width.
    function lineTiles(rows, row, col, tilesWide) {
        var out = [];
        for (var t = 0; t < 2; t++) {
            for (var tc = 0; tc < tilesWide; tc++) {
                var block = [], any = false;
                for (var y = 0; y < TILE_H; y++) {
                    var brow = [];
                    for (var x = 0; x < TILE_W; x++) {
                        var v = (rows[t * TILE_H + y] && rows[t * TILE_H + y][tc * TILE_W + x]) ? 1 : 0;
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

    return {
        PACKET_BYTES: PACKET_BYTES,
        PACKETS_PER_SECOND: PACKETS_PER_SECOND,
        TILE_W: TILE_W,
        TILE_H: TILE_H,
        encodeColor: encodeColor,
        packet: packet,
        clutPacket: clutPacket,
        memoryPresetPacket: memoryPresetPacket,
        borderPresetPacket: borderPresetPacket,
        tilePacket: tilePacket,
        lineTiles: lineTiles
    };
});
