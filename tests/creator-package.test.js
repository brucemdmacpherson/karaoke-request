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
    assert.deepEqual(pal[7], [15, 15, 15], 'both unswept #f8fafc');
    assert.deepEqual(pal[10], [15, 12, 1], 'both swept #facc15');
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
    const beforeSweep = decodeAt(cdg, 6.05);
    const afterFirstWord = decodeAt(cdg, 6.55);
    assert.ok(countColour(afterFirstWord, 12) > countColour(beforeSweep, 12),
        'the first word flips to the singer1 swept colour as its window passes');
    const afterCountIn = decodeAt(cdg, 8.9);
    assert.ok(countColour(afterCountIn, 10) > 0, 'count-in markers have lit (both swept colour) before the line');
});

test('package card validation: colours checked, placement clamped', () => {
    const card = validateCard({ bgColour: 'red', textColour: '#ABCDEF', logoX: -50, logoY: 9999, logoWidth: 5000 });
    assert.equal(card.bgColour, '#000000', 'a non-hex colour falls back');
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
