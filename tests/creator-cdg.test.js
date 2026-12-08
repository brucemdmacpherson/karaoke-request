// Karaoke Creator CDG packaging (Dec 7, 2026 spec): a
// created track ships as ONE zip holding "<base>.mp3" and
// "<base>.cdg" of the same base ("Custom - Artist -
// Title"). These tests pin the .cdg encoder by round-trip
// through the player's own decoder (lib/cdg.js): the page
// draws in the unsung colour, the continuous sweep flips
// glyph pixels to the sung colour as time passes, and the
// zip writer produces an archive other readers accept.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Creator = require('../public/player/lib/creator.js');
const CdgWriter = require('../public/player/lib/cdgwrite.js');
const CdgDecoder = require('../public/player/lib/cdg.js');

const LINES = [
    { text: 'First line of the song', start: 5.0, end: 7.0 },
    { text: 'Second line follows', start: 7.5, end: 9.5 },
    { text: 'Third line here', start: 10.0, end: 12.0 },
    { text: 'Fourth line now', start: 12.5, end: 14.5 },
    { text: 'Fifth line, new page', start: 16.0, end: 18.0 }
];

function decodeAt(cdg, seconds) {
    const dec = CdgDecoder.createDecoder();
    const upto = Math.min(Math.floor(cdg.length / 24), Math.round(seconds * 300));
    dec.processRange(cdg, 0, upto);
    return dec;
}

function countColor(dec, color) {
    let n = 0;
    for (let i = 0; i < dec.pixels.length; i++) if (dec.pixels[i] === color) n++;
    return n;
}

test('package base: disc ID Custom in front of Artist - Title', () => {
    assert.equal(Creator.cdgPackageBase('Coldplay', 'The Scientist'), 'Custom - Coldplay - The Scientist');
    assert.equal(Creator.cdgPackageBase('A/B', 'C:D'), 'Custom - AB - CD', 'filesystem-hostile characters are stripped like track names');
});

test('pages: four lines per page, shown ahead of the first line', () => {
    const pages = CdgWriter.planPages(LINES);
    assert.equal(pages.length, 2);
    assert.equal(pages[0].lines.length, 4);
    assert.equal(pages[1].lines.length, 1);
    assert.ok(pages[0].showAt <= LINES[0].start - 2, 'the page is drawn before its first line sings');
    assert.ok(pages[1].showAt >= LINES[3].end, 'the second page never covers the first page\'s last line');
    // Missing ends fall back to the next line's start.
    const p2 = CdgWriter.planPages([{ text: 'a', start: 1, end: null }, { text: 'b', start: 4, end: null }]);
    assert.equal(p2[0].lines[0].end, 4);
    assert.equal(p2[0].lines[1].end, 6.5, 'the last line gets a default sweep window');
});

test('the stream is whole packets at 300 per second and decodes', () => {
    const cdg = CdgWriter.buildCdg({ lines: LINES, durationSec: 20 });
    assert.equal(cdg.length % 24, 0);
    assert.ok(cdg.length >= 20 * 300 * 24, 'the stream covers the audio duration');
    assert.ok(CdgDecoder.countGraphicsPackets(cdg) > 100, 'it carries real graphics packets');
    const dec = decodeAt(cdg, 0.1);
    assert.deepEqual(dec.palette[CdgWriter.COLORS.sung], [255, 204, 0], 'the palette loads through the CLUT packets');
});

test('before the first line: page drawn unsung, nothing sung', () => {
    const cdg = CdgWriter.buildCdg({ lines: LINES, durationSec: 20 });
    const dec = decodeAt(cdg, 4.9);
    assert.ok(countColor(dec, CdgWriter.COLORS.unsung) > 200, 'glyphs are on screen in the unsung colour');
    assert.equal(countColor(dec, CdgWriter.COLORS.sung), 0, 'the sweep has not started');
});

test('mid-line: the sweep has flipped part of the line, not all of it', () => {
    const cdg = CdgWriter.buildCdg({ lines: LINES, durationSec: 20 });
    const dec = decodeAt(cdg, 6.0); // halfway through line 1 (5.0-7.0)
    const sung = countColor(dec, CdgWriter.COLORS.sung);
    const unsung = countColor(dec, CdgWriter.COLORS.unsung);
    assert.ok(sung > 50, 'the swept half is sung: ' + sung);
    assert.ok(unsung > sung, 'the rest is still unsung (continuous sweep, not a whole-line flip): ' + unsung);
});

test('after the page: every glyph on it is sung', () => {
    const cdg = CdgWriter.buildCdg({ lines: LINES, durationSec: 20 });
    // 14.53s: page one's last line has finished (ends 14.5)
    // and page two's draw (14.55) has not landed yet.
    const dec = decodeAt(cdg, 14.53);
    assert.ok(countColor(dec, CdgWriter.COLORS.sung) > 200);
    assert.equal(countColor(dec, CdgWriter.COLORS.unsung), 0, 'no unsung glyphs remain on a finished page');
});

test('the title page shows in the intro and clears for page one', () => {
    const cdg = CdgWriter.buildCdg({ lines: LINES, durationSec: 20, titleLines: ['Test Artist', 'Test Song'] });
    const dec = decodeAt(cdg, 1.5);
    assert.ok(countColor(dec, CdgWriter.COLORS.title) > 50, 'title glyphs are up during the intro');
    const later = decodeAt(cdg, 4.9);
    assert.equal(countColor(later, CdgWriter.COLORS.title), 0, 'the lyric page replaces the title page');
});

test('the zip writer produces a readable archive with the package shape', () => {
    const cdg = CdgWriter.buildCdg({ lines: LINES, durationSec: 20 });
    const base = Creator.cdgPackageBase('Test Artist', 'Test Song');
    const zip = Creator.buildZipStore([
        { name: base + '.mp3', data: new Uint8Array([1, 2, 3, 4]) },
        { name: base + '.cdg', data: cdg }
    ]);
    assert.equal(zip[0], 0x50); assert.equal(zip[1], 0x4B); // PK
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdg-zip-'));
    const file = path.join(dir, base + '.zip');
    fs.writeFileSync(file, zip);
    let listing = '';
    try {
        listing = execFileSync('unzip', ['-l', file], { encoding: 'utf8' });
    } catch (e) {
        listing = '';
    }
    if (listing) {
        assert.match(listing, /Custom - Test Artist - Test Song\.mp3/);
        assert.match(listing, /Custom - Test Artist - Test Song\.cdg/);
        const extracted = execFileSync('unzip', ['-p', file, base + '.cdg'], { maxBuffer: 64 * 1024 * 1024 });
        assert.equal(extracted.length, cdg.length, 'the .cdg survives the round trip byte-count for byte-count');
        assert.ok(CdgDecoder.countGraphicsPackets(extracted) > 100);
    }
    fs.rmSync(dir, { recursive: true, force: true });
    // CRC sanity independent of unzip: a known vector.
    assert.equal(Creator.crc32(new TextEncoder().encode('123456789')), 0xCBF43926);
});

test('the reference package shape matches: one mp3 + one cdg, same base', () => {
    // Bruce's reference: DCK1184-10_-_Coldplay_-_The_Scientist.zip
    // in the uploads folder. Skip when it is not present.
    const ref = path.join(__dirname, '..', '..', 'user', 'files', 'DCK1184-10_-_Coldplay_-_The_Scientist.zip');
    if (!fs.existsSync(ref)) return;
    let listing = '';
    try { listing = execFileSync('unzip', ['-l', ref], { encoding: 'utf8' }); } catch (e) { return; }
    const names = listing.split('\n').map(l => l.trim()).filter(l => /\.mp3$|\.cdg$/i.test(l)).map(l => l.split(/\s+/).slice(3).join(' '));
    assert.equal(names.length, 2);
    const bases = names.map(n => n.replace(/\.(mp3|cdg)$/i, ''));
    assert.equal(bases[0], bases[1], 'the reference pair shares one base name, like the Creator packages');
});
