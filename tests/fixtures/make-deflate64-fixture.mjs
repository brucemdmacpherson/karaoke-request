// Generator for tests/fixtures/deflate64-pair.zip, the
// Deflate64 (zip method 9) fixture used by
// tests/deflate64-fallback.test.js. NOT part of the test run
// (npm test globs tests/*.test.js only); run by hand to
// regenerate the fixture:
//
//   node tests/fixtures/make-deflate64-fixture.mjs
//
// Why hand-rolled: no Deflate64 ENCODER exists in this
// environment (zip.js reads Deflate64 but reports
// compression: false for it; Python zipfile, Info-ZIP zip and
// Node have no method-9 writer either; 7-Zip is not
// installed). The encoder below writes fixed-Huffman
// Deflate64 blocks using only the code space where Deflate64
// and Deflate agree bit-for-bit: literals, and LZ77 matches
// with length codes 257-264 (lengths 3-10, zero extra bits —
// the length bases 3..10 are identical in both formats) and
// distance codes 0-29 (the classic base/extra table;
// Deflate64 only ADDS codes 30/31 to reach its 64K window).
// The fixed literal/length and distance code-length tables
// are identical in both formats, so the streams are valid
// Deflate64 streams that nonetheless exercise real LZ77
// match decoding (the fixture content is match-dense:
// thousands of matches per entry, not literal-only).
//
// The generated fixture was verified three ways before
// being committed (Dec 6, 2026):
//   - the vendored JSZip rejects it with the exact
//     production error "Corrupted zip : compression \x09\x00
//     unknown (inner file : a.mp3)";
//   - zip.js (the vendored zip-native build) inflates both
//     entries byte-exact;
//   - Info-ZIP UnZip 6.00, an independent Deflate64 decoder,
//     passes `unzip -t` (CRC check) and extracts both
//     entries byte-exact.
// The test file carries its own copy of the two content
// builders below and asserts byte-exact inflation against
// them, so any drift between this generator and the test
// fails the suite loudly instead of silently testing
// nothing.
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------- deterministic content (mirror of the copies in
// tests/deflate64-fallback.test.js; keep them in sync) ----------
export function mp3Bytes() {
    const out = [];
    out.push(0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00);
    let s = 0x12345678;
    const rnd = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return (s >> 8) & 0xff; };
    const period = [];
    for (let i = 0; i < 251; i++) period.push(rnd());
    for (let r = 0; r < 240; r++) {
        for (let i = 0; i < period.length; i++) out.push(period[i] ^ (r === 100 ? 0x55 : 0));
    }
    return Buffer.from(out);
}

export function cdgBytes() {
    const out = Buffer.alloc(24 * 3000, 0);
    for (let p = 0; p < 3000; p++) {
        out[p * 24] = 0x09;
        for (let i = 1; i < 24; i++) out[p * 24 + i] = (p * 3 + i * 7) & 0x3f;
    }
    return out;
}

// ---------- CRC32 ----------
const CRC_TABLE = (() => {
    const t = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        t[n] = c;
    }
    return t;
})();
export function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

// ---------- Deflate64 encoder (fixed Huffman) ----------
class BitWriter {
    constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
    bits(value, count) { // integer field, LSB first (extra bits, block header)
        this.acc |= (value & ((1 << count) - 1)) << this.nbits;
        this.nbits += count;
        while (this.nbits >= 8) { this.bytes.push(this.acc & 0xff); this.acc >>= 8; this.nbits -= 8; }
    }
    huff(code, count) { // Huffman code, MSB first
        for (let i = count - 1; i >= 0; i--) this.bits((code >> i) & 1, 1);
    }
    finish() {
        if (this.nbits > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; }
        return Buffer.from(this.bytes);
    }
}

function emitLiteral(w, b) {
    if (b < 144) w.huff(0x30 + b, 8);
    else w.huff(0x190 + (b - 144), 9);
}
function emitLength(w, len) { // len 3..10 -> symbols 257..264, 7-bit fixed codes, no extra bits
    w.huff(257 + (len - 3) - 256, 7);
}
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
function emitDistance(w, dist) {
    let sym = 0;
    for (let i = 0; i < DIST_BASE.length; i++) {
        const next = i + 1 < DIST_BASE.length ? DIST_BASE[i + 1] : DIST_BASE[i] + (1 << DIST_EXTRA[i]);
        if (dist >= DIST_BASE[i] && dist < next) { sym = i; break; }
    }
    w.huff(sym, 5);
    if (DIST_EXTRA[sym]) w.bits(dist - DIST_BASE[sym], DIST_EXTRA[sym]);
}

export function deflate64Encode(data) {
    const w = new BitWriter();
    w.bits(1, 1); // BFINAL
    w.bits(1, 2); // BTYPE = 01 fixed Huffman
    let i = 0;
    while (i < data.length) {
        let bestLen = 0, bestDist = 0;
        const maxBack = Math.min(i, 4096);
        const maxLen = Math.min(10, data.length - i);
        if (maxLen >= 3) {
            for (let back = 1; back <= maxBack; back++) {
                let len = 0;
                while (len < maxLen && data[i + len] === data[i - back + len]) len++;
                if (len >= 3 && len > bestLen) { bestLen = len; bestDist = back; if (len === maxLen) break; }
            }
        }
        if (bestLen >= 3) {
            emitLength(w, bestLen);
            emitDistance(w, bestDist);
            i += bestLen;
        } else {
            emitLiteral(w, data[i]);
            i++;
        }
    }
    w.huff(0, 7); // end of block (symbol 256)
    return w.finish();
}

// ---------- zip container (method 9 entries) ----------
export function buildZip(entries) {
    const chunks = [];
    const central = [];
    let offset = 0;
    const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;
    for (const e of entries) {
        const name = Buffer.from(e.name, 'utf8');
        const crc = crc32(e.data);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4); // version needed to extract: 2.0 (Deflate64)
        local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
        local.writeUInt16LE(9, 8); // method 9 = Deflate64
        local.writeUInt16LE(0, 10);
        local.writeUInt16LE(dosDate, 12);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(e.stream.length, 18);
        local.writeUInt32LE(e.data.length, 22);
        local.writeUInt16LE(name.length, 26);
        local.writeUInt16LE(0, 28);
        chunks.push(local, name, e.stream);
        const cen = Buffer.alloc(46);
        cen.writeUInt32LE(0x02014b50, 0);
        cen.writeUInt16LE(20, 4);
        cen.writeUInt16LE(20, 6);
        cen.writeUInt16LE(0x0800, 8);
        cen.writeUInt16LE(9, 10);
        cen.writeUInt16LE(0, 12);
        cen.writeUInt16LE(dosDate, 14);
        cen.writeUInt32LE(crc, 16);
        cen.writeUInt32LE(e.stream.length, 20);
        cen.writeUInt32LE(e.data.length, 24);
        cen.writeUInt16LE(name.length, 28);
        cen.writeUInt32LE(offset, 42);
        central.push(Buffer.concat([cen, name]));
        offset += local.length + name.length + e.stream.length;
    }
    const cd = Buffer.concat(central);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cd.length, 12);
    eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...chunks, cd, eocd]);
}

if (import.meta.url === `file://${process.argv[1]}`) {
    const mp3 = mp3Bytes();
    const cdg = cdgBytes();
    const zip = buildZip([
        { name: 'a.mp3', data: mp3, stream: deflate64Encode(mp3) },
        { name: 'a.cdg', data: cdg, stream: deflate64Encode(cdg) }
    ]);
    const out = join(dirname(fileURLToPath(import.meta.url)), 'deflate64-pair.zip');
    writeFileSync(out, zip);
    console.log('wrote', out, zip.length, 'bytes');
}
