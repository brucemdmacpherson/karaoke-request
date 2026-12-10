// CDG (CD+Graphics) decoder. Pure JS, no dependencies.
// Works in the browser (window.CdgDecoder) and in Node (require).
// Packet format: 24 bytes. [0] = 0x09 (graphics command),
// [1] = instruction (low 6 bits), [4..19] = 16 data bytes.
// Screen is 300x216 pixels, 16-color palette, tiles are 6x12.
// Packet rate against the audio clock is 300 packets per second.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.CdgDecoder = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    var WIDTH = 300, HEIGHT = 216, PACKETS_PER_SECOND = 300;
    var TILE_W = 6, TILE_H = 12, COLS = 50, ROWS = 18;

    // One 12-bit CDG color is packed in 2 bytes, standard CD+G
    // layout (v3.9.100): byte0 bits 2-5 = red, byte0 bits 0-1 =
    // green's high 2 bits, byte1 bits 4-5 = green's low 2 bits,
    // byte1 bits 0-3 = blue. Channels are 4-bit, scaled to 8-bit.
    // (Before v3.9.100 this decoder used a house layout with green's
    // low bits in byte1 bits 6-7 and blue in bits 2-5, which only
    // matched this project's own encoders; commercial CDGs and the
    // Creator's standard encoder both use the layout below.)
    function decodeColor(b0, b1) {
        var r = (b0 & 0x3C) >> 2;
        var g = ((b0 & 0x03) << 2) | ((b1 & 0x30) >> 4);
        var b = b1 & 0x0F;
        return [r * 17, g * 17, b * 17];
    }

    // Count the graphics packets in a .cdg byte stream: a packet is
    // 24 bytes and a graphics packet has first byte 0x09. Module
    // level (not just on the decoder) so the player and the singer
    // display can validate a .cdg without building a decoder:
    // a .cdg with no graphics packets plays music with no lyrics
    // (v3.9.14: Bruce's CDG tracks played music with a black
    // screen and no message); the player surfaces that instead
    // of a silent black canvas.
    function countGraphicsPackets(data) {
        if (!data) return 0;
        var total = Math.floor(data.length / 24), n = 0;
        for (var i = 0; i < total; i++) if (data[i * 24] === 0x09) n++;
        return n;
    }

    function createDecoder() {
        var pixels = new Uint8Array(WIDTH * HEIGHT);
        var palette = [];
        for (var i = 0; i < 16; i++) palette.push([0, 0, 0]);
        var borderColor = 0;
        var transparentColor = 0;
        var dirty = true;

        function setPixel(x, y, color) {
            if (x < 0 || x >= WIDTH || y < 0 || y >= HEIGHT) return;
            pixels[y * WIDTH + x] = color & 0x0F;
        }

        function fill(color) {
            pixels.fill(color & 0x0F);
            dirty = true;
        }

        function fillBorder(color) {
            // Outer 6px ring around the 288x204 inner area.
            for (var x = 0; x < WIDTH; x++) {
                for (var y = 0; y < 6; y++) setPixel(x, y, color);
                for (var yy = HEIGHT - 6; yy < HEIGHT; yy++) setPixel(x, yy, color);
            }
            for (var y2 = 0; y2 < HEIGHT; y2++) {
                for (var xx = 0; xx < 6; xx++) setPixel(xx, y2, color);
                for (var xx2 = WIDTH - 6; xx2 < WIDTH; xx2++) setPixel(xx2, y2, color);
            }
            dirty = true;
        }

        function drawTile(d, xor) {
            var color0 = d[0] & 0x0F;
            var color1 = d[1] & 0x0F;
            var row = d[2] & 0x1F;
            var col = d[3] & 0x3F;
            if (row >= ROWS || col >= COLS) return;
            var baseX = col * TILE_W, baseY = row * TILE_H;
            for (var y = 0; y < TILE_H; y++) {
                var bits = d[4 + y] & 0x3F;
                for (var x = 0; x < TILE_W; x++) {
                    // Bit 0x20 is the leftmost pixel of the row.
                    var bit = (bits >> (5 - x)) & 1;
                    var px = baseX + x, py = baseY + y;
                    if (px >= WIDTH || py >= HEIGHT) continue;
                    var idx = py * WIDTH + px;
                    if (xor) {
                        pixels[idx] = (pixels[idx] ^ (bit ? color1 : color0)) & 0x0F;
                    } else {
                        pixels[idx] = bit ? color1 : color0;
                    }
                }
            }
            dirty = true;
        }

        function scroll(d, copy) {
            var color = d[0] & 0x0F;
            var h = d[1], v = d[2];
            var hCmd = h & 0x03, vCmd = v & 0x03;
            var hCopy = copy || (h & 0x10) !== 0;
            var vCopy = copy || (v & 0x10) !== 0;
            var dx = hCmd === 1 ? TILE_W : (hCmd === 2 ? -TILE_W : 0);
            var dy = vCmd === 1 ? TILE_H : (vCmd === 2 ? -TILE_H : 0);
            if (!dx && !dy) return;
            var next = new Uint8Array(WIDTH * HEIGHT);
            if (!hCopy && !vCopy) next.fill(color);
            for (var y = 0; y < HEIGHT; y++) {
                for (var x = 0; x < WIDTH; x++) {
                    var sx = x - dx, sy = y - dy;
                    if (sx >= 0 && sx < WIDTH && sy >= 0 && sy < HEIGHT) {
                        next[y * WIDTH + x] = pixels[sy * WIDTH + sx];
                    } else if (hCopy || vCopy) {
                        // Wrap around from the opposite edge.
                        var wx = ((sx % WIDTH) + WIDTH) % WIDTH;
                        var wy = ((sy % HEIGHT) + HEIGHT) % HEIGHT;
                        next[y * WIDTH + x] = pixels[wy * WIDTH + wx];
                    }
                }
            }
            pixels.set(next);
            dirty = true;
        }

        function loadClut(d, high) {
            var base = high ? 8 : 0;
            for (var i = 0; i < 8; i++) {
                palette[base + i] = decodeColor(d[i * 2], d[i * 2 + 1]);
            }
            dirty = true;
        }

        function processPacket(p) {
            if (!p || p.length < 24) return;
            if (p[0] !== 0x09) return; // Not a graphics packet.
            var inst = p[1] & 0x3F;
            var d = p.subarray(4, 20);
            // Instruction values per the CD+G spec (CD+G Revealed,
            // Jim Bumgardner, from the Philips Red Book): 1 memory
            // preset, 2 border preset, 6 tile block, 20 scroll
            // preset, 24 scroll copy, 28 transparent color,
            // 30 CLUT low, 31 CLUT high, 38 tile block XOR.
            // v3.9.32: the old 0-8 numbering was wrong, so real
            // tile blocks (6) were read as CLUT loads, real CLUT
            // loads (30/31) were ignored as unknown, and no lyric
            // tiles were ever drawn.
            switch (inst) {
                case 1: fill(d[0]); break;                       // Memory preset
                case 2: borderColor = d[0] & 0x0F; fillBorder(borderColor); break;
                case 6: drawTile(d, false); break;               // Tile block
                case 20: scroll(d, false); break;                // Scroll preset
                case 24: scroll(d, true); break;                 // Scroll copy
                case 28: transparentColor = d[0] & 0x0F; break;  // Transparent color
                case 30: loadClut(d, false); break;              // CLUT low (0-7)
                case 31: loadClut(d, true); break;               // CLUT high (8-15)
                case 38: drawTile(d, true); break;               // Tile block XOR
                default: break; // Unknown instruction, ignore.
            }
        }

        // Process packets [fromPacket, toPacket) from a Uint8Array of
        // 24-byte packets. Returns the number of packets processed.
        function processRange(data, fromPacket, toPacket) {
            var total = Math.floor(data.length / 24);
            if (fromPacket < 0) fromPacket = 0;
            if (toPacket > total) toPacket = total;
            for (var i = fromPacket; i < toPacket; i++) {
                processPacket(data.subarray(i * 24, i * 24 + 24));
            }
            return Math.max(0, toPacket - fromPacket);
        }

        // Count the graphics packets (first byte 0x09) in a CDG
        // byte array. A .cdg file with no graphics packets has no
        function reset() {
            pixels.fill(0);
            for (var i = 0; i < 16; i++) palette[i] = [0, 0, 0];
            borderColor = 0;
            transparentColor = 0;
            dirty = true;
        }

        // Render the current screen into a canvas 2d context. The
        // canvas should be 300x216; CSS scales it up.
        function render(ctx) {
            if (!dirty) return false;
            var img = ctx.createImageData(WIDTH, HEIGHT);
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
            width: WIDTH,
            height: HEIGHT,
            packetsPerSecond: PACKETS_PER_SECOND,
            pixels: pixels,
            palette: palette,
            processPacket: processPacket,
            processRange: processRange,
            countGraphicsPackets: countGraphicsPackets,
            render: render,
            reset: reset,
            isDirty: function () { return dirty; }
        };
    }

    return { createDecoder: createDecoder, decodeColor: decodeColor, countGraphicsPackets: countGraphicsPackets };
});
