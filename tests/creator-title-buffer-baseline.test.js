// Creator v0.8.37: the title card silence buffer and the
// measured -88 ms sync baseline.
//
// Bruce, Dec 27, 2026, chose the silence-buffer design for
// the baked-in title card: it draws at 0.3s and holds 2s
// over the audio, so a first word starting before ~2.3s
// had its sweep clamped late (the beep test's first word
// measured +527 ms). At package build the audio gains
// 3.0s of silence at its head and every lyric timing
// shifts by the same 3.0s, so the card plays over silence
// and the song starts after it. The same day, Bruce's
// phone recording of the BEEP SYNC TEST package (zero
// track sync, zero device trim, built-in headphone
// output; report at ~/workspace/beep-sync-analysis/
// REPORT.md) measured graphics running late by a
// consistent ~88 ms end to end — median +70.9 ms
// player-side across BEEP02-BEEP16 plus the renderer's
// uniform +16.7 ms sweep constant, zero drift — and he
// approved baking in a -88 ms baseline: lyric timings
// advance 88 ms relative to the audio.
//
// Net build transform, pinned here: timings land at
// authored + 3.000 - 0.088 = authored + 2.912s; the audio
// is padded +3.000s; sweeps therefore sit ~71 ms AHEAD of
// the sounds they belong to, for every word including the
// first. The transform lives in the shared build path
// (CdgRender.buildCdg) so the package and the Sync Editor
// preview agree; the stored job's authored timings are
// never rewritten.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const R = require('../creator-service/lib/cdgrender.js');
const { JobStore } = require('../creator-service/lib/jobs.js');
const { Packager } = require('../creator-service/lib/package.js');

const SERVICE_DIR = path.join(__dirname, '..', 'creator-service');
const FFMPEG_OK = spawnSync('ffmpeg', ['-version']).status === 0;

// The beep session from the Dec 27 measurement: 16 words
// in 4 lines of 4, starts at exactly 2.0, 4.0, ..., 32.0,
// each 0.3s long.
function beepSession() {
    const lines = [];
    for (let l = 0; l < 4; l++) {
        const words = [];
        for (let w = 0; w < 4; w++) {
            const n = l * 4 + w + 1;
            const start = 2 * n;
            words.push({ text: 'BEEP' + String(n).padStart(2, '0'), start, end: start + 0.3 });
        }
        lines.push({ text: words.map((x) => x.text).join(' '), singer: 'both', words });
    }
    return { lines };
}

function compileBeep() {
    const session = beepSession();
    const lines = R.sessionToRenderLines(session, 34);
    const palette = R.buildPalette({ bgHex: '#111111', titleHex: '#ffffff' });
    const titleTiles = R.composeTitleTiles({
        card: { artist: 'Creator Test', title: 'BEEP SYNC TEST', extraLine: '' }, spacePx: 6
    });
    const report = {};
    const bytes = R.buildCdg({ lines, durationSec: 34, palette, titleTiles, report });
    return { session, lines, bytes, report };
}

// A word's on-screen rectangle from the renderer's own
// layout (the pipRect pattern): its laid span, the row's
// tile position, and the row's centring offset.
function wordRect(lines, lineIdx, wordIdx) {
    const pages = R.planPages(lines);
    assert.strictEqual(pages.length, 1, 'the beep session fits one page');
    const row = pages[0].rows[lineIdx];
    const span = row.laid.spans[wordIdx];
    const offsetTiles = Math.max(0, Math.floor((R.CANVAS_W - row.laid.width) / 2 / 6));
    return {
        x0: (1 + offsetTiles) * 6 + span.x0, x1: (1 + offsetTiles) * 6 + span.x1,
        y0: row.row * 12, y1: row.row * 12 + 24
    };
}

function rectColourCount(frame, rect, idx) {
    let n = 0;
    for (let y = rect.y0; y < rect.y1; y++) {
        for (let x = rect.x0; x < rect.x1; x++) if (frame.pixels[y * frame.width + x] === idx) n++;
    }
    return n;
}

// The first packet slot at which any pixel of the word's
// rectangle wears the sung colour: the sweep front has
// reached the word. One frame player advances
// monotonically through the words in time order.
function measureOnsets(bytes, lines, session) {
    const player = R.createFramePlayer(bytes);
    const onsets = [];
    session.lines.forEach((line, li) => {
        line.words.forEach((word, wi) => {
            const rect = wordRect(lines, li, wi);
            const fromSlot = Math.max(0, Math.floor((word.start + R.TIMING_SHIFT_S - 0.1) * R.PACKETS_PER_SECOND));
            const toSlot = Math.ceil((word.start + R.TIMING_SHIFT_S + 0.2) * R.PACKETS_PER_SECOND);
            let onset = null;
            for (let slot = fromSlot; slot <= toSlot; slot++) {
                const frame = player.advanceTo(slot / R.PACKETS_PER_SECOND);
                if (rectColourCount(frame, rect, 10) > 0) { onset = slot / R.PACKETS_PER_SECOND; break; }
            }
            onsets.push({ word: word.text, authored: word.start, onset });
        });
    });
    return onsets;
}

test('title buffer + baseline: the constants are single, named, and pinned', () => {
    assert.strictEqual(R.TITLE_CARD_BUFFER_S, 3, 'the buffer is 3.0s');
    assert.strictEqual(R.BASELINE_ADVANCE_MS, 88, 'the baseline advance is 88 ms');
    assert.ok(Math.abs(R.TIMING_SHIFT_S - 2.912) < 1e-9, 'the net timing shift is +2.912s');
    const renderSrc = fs.readFileSync(path.join(SERVICE_DIR, 'lib', 'cdgrender.js'), 'utf8');
    assert.ok(/BASELINE_ADVANCE_MS = 88;/.test(renderSrc), 'the baseline is one named constant in the renderer');
    assert.ok(/TITLE_CARD_BUFFER_S = 3\.0;/.test(renderSrc), 'the buffer is one named constant in the renderer');
    const packageSrc = fs.readFileSync(path.join(SERVICE_DIR, 'lib', 'package.js'), 'utf8');
    assert.ok(packageSrc.includes('CdgRender.TITLE_CARD_BUFFER_S'), 'the audio pad reads the renderer\'s buffer constant, so the two halves cannot drift');
    const editorSrc = fs.readFileSync(path.join(SERVICE_DIR, 'public', 'editor.js'), 'utf8');
    assert.ok(editorSrc.includes('CdgRender.TIMING_SHIFT_S'), 'the editor preview compensates its clock by the same shift');
});

test('title buffer + baseline: buildCdg shifts a copy and never mutates or rewrites its input', () => {
    const session = beepSession();
    const lines = R.sessionToRenderLines(session, 34);
    const before = JSON.stringify(lines);
    const palette = R.buildPalette({ bgHex: '#111111', titleHex: '#ffffff' });
    const report = {};
    R.buildCdg({ lines, durationSec: 34, palette, report });
    assert.strictEqual(JSON.stringify(lines), before, 'the render lines handed to buildCdg are byte-identical after the build');
    assert.strictEqual(lines[0].words[0].start, 2, 'the first authored start is still 2.0s: the shift is build-time only');
    assert.strictEqual(report.timingShiftSec, 2.912, 'the build report carries the net shift');
    assert.strictEqual(report.titleBufferSec, 3, 'the build report carries the buffer');
    assert.strictEqual(report.baselineAdvanceMs, 88, 'the build report carries the baseline');
});

test('title buffer + baseline: every beep word sweeps ~71 ms ahead of its padded beep, BEEP01 included', () => {
    const { session, lines, bytes, report } = compileBeep();
    // No line's first sweep slips late anywhere — the
    // title card clamp that cost BEEP01 +527 ms in the
    // Dec 27 measurement is structurally gone.
    for (const slips of report.pageLineSlips) {
        for (const s of slips) assert.ok(s <= 0.005, 'no line slips late, got ' + s);
    }
    const onsets = measureOnsets(bytes, lines, session);
    assert.strictEqual(onsets.length, 16, 'all sixteen words measured');
    const offsets = onsets.map((o) => o.onset - o.authored);
    const sorted = [...offsets].sort((a, b) => a - b);
    const median = sorted[8];
    // The transform plus the renderer's own sweep
    // constant: authored + 2.912 + ~0.017.
    assert.ok(median > 2.912 + 0.005 && median < 2.912 + 0.03,
        'the median sweep offset is the shift plus the renderer constant, got ' + median);
    for (const o of onsets) {
        const off = o.onset - o.authored;
        assert.ok(Math.abs(off - median) <= 0.012,
            o.word + ' sweeps uniformly with the rest (offset ' + off + ' vs median ' + median + ')');
        // Against the padded audio, whose beeps sit at
        // authored + 3.000: the sweep leads the sound.
        const lead = (o.authored + R.TITLE_CARD_BUFFER_S) - o.onset;
        assert.ok(lead > 0.055 && lead < 0.095,
            o.word + ' leads its padded beep by ~71 ms (got ' + (lead * 1000).toFixed(1) + ' ms)');
    }
    const b1 = onsets[0];
    assert.strictEqual(b1.word, 'BEEP01');
    assert.ok(Math.abs((b1.onset - b1.authored) - median) <= 0.012,
        'BEEP01 is in the same band as every other word: no title card clamp');
});

test('title buffer + baseline: a word authored at 0.0s lands at the shift, never negative, never clamped', () => {
    const session = { lines: [
        { text: 'NOW', singer: 'both', words: [{ text: 'NOW', start: 0, end: 0.3 }] }
    ] };
    const lines = R.sessionToRenderLines(session, 4);
    const palette = R.buildPalette({ bgHex: '#111111', titleHex: '#ffffff' });
    const report = {};
    const bytes = R.buildCdg({ lines, durationSec: 4, palette, report });
    assert.ok(bytes.length > 0 && bytes.length % 24 === 0, 'the instant-start compile is a whole number of packets');
    assert.ok(report.pageLineSlips[0][0] <= 0.005, 'the instant first word does not slip, got ' + report.pageLineSlips[0][0]);
    const onsets = measureOnsets(bytes, lines, session);
    assert.strictEqual(onsets.length, 1);
    const off = onsets[0].onset - 0;
    assert.ok(off > 2.912 + 0.005 && off < 2.912 + 0.03,
        'the word sweeps at the shift plus the renderer constant, got ' + off);
});

// Decode an audio file to mono samples and return the
// first sample past the threshold, in seconds, plus the
// total duration.
function firstSound(file) {
    const out = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 's16le', '-ac', '1', '-ar', '44100', '-'], { maxBuffer: 64 * 1024 * 1024 });
    assert.strictEqual(out.status, 0, 'ffmpeg decodes ' + path.basename(file) + ': ' + String(out.stderr || ''));
    const buf = out.stdout;
    const total = buf.length / 2;
    for (let i = 0; i < total; i++) {
        if (Math.abs(buf.readInt16LE(i * 2)) > 1000) return { at: i / 44100, duration: total / 44100 };
    }
    return { at: null, duration: total / 44100 };
}

test('title buffer: the built package audio carries the 3.0s of silence at its head', { skip: !FFMPEG_OK }, async (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-v0837-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const store = new JobStore(dataDir);
    const job = store.create({ title: 'Buffer Test', artist: 'Test', mode: 2 });
    const dir = store.dir(job.id);
    // Source: six seconds, digitally silent except a
    // 440 Hz burst at 1.0-1.2s, synthesised per-sample.
    const gen = spawnSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi',
        '-i', 'aevalsrc=0.8*sin(2*PI*440*t)*between(t\\,1.0\\,1.2):sample_rate=44100',
        '-t', '6', '-codec:a', 'libmp3lame', '-b:a', '128k', path.join(dir, 'source.mp3')]);
    assert.strictEqual(gen.status, 0, 'the source synthesises: ' + String(gen.stderr || ''));
    job.timings = { lines: [
        { text: 'ONE WORD', singer: 'both', words: [
            { text: 'ONE', start: 1, end: 1.5 }, { text: 'WORD', start: 1.6, end: 2.1 }] }
    ] };
    job.draft = JSON.parse(JSON.stringify(job.timings));
    job.sourceMeta = { durationSec: 6 };
    store.save(job);
    const timingsBefore = JSON.stringify(store.get(job.id).timings);
    const draftBefore = JSON.stringify(store.get(job.id).draft);

    const packager = new Packager({ store, dataDir, bridge: { configured: () => false }, venueId: '' });
    const out = await packager.packageJob(store.get(job.id), {});
    assert.ok(out && out.package && out.package.zipFile, 'the package builds');

    const src = firstSound(path.join(dir, 'source.mp3'));
    const pkg = firstSound(path.join(dir, 'package.mp3'));
    assert.ok(src.at !== null && pkg.at !== null, 'both files carry the burst');
    const pad = pkg.at - src.at;
    assert.ok(Math.abs(pad - R.TITLE_CARD_BUFFER_S) <= 0.015,
        'the package\'s first sound is the source\'s plus the 3.0s buffer (got ' + pad.toFixed(4) + 's)');
    assert.ok(Math.abs((pkg.duration - src.duration) - R.TITLE_CARD_BUFFER_S) <= 0.15,
        'the package runs the buffer longer than the source (got ' + (pkg.duration - src.duration).toFixed(3) + 's)');

    // The build recorded itself on the job but did not
    // touch what Bruce authored: the stored timings and
    // the pristine draft are byte-identical.
    const after = store.get(job.id);
    assert.strictEqual(JSON.stringify(after.timings), timingsBefore, 'the stored timings are byte-identical after the build');
    assert.strictEqual(JSON.stringify(after.draft), draftBefore, 'the stored draft is byte-identical after the build');
    assert.strictEqual(after.timings.lines[0].words[0].start, 1, 'the first authored start is still 1.0s in the stored job');
    assert.strictEqual(after.package.render.timingShiftSec, 2.912, 'the job\'s build record carries the shift');
});
