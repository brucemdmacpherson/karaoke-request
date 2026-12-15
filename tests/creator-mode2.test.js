// Mode 2 (Creator rebuild step 6): two-source jobs, timing
// extraction via the OCR boundary with per-word sweep marks
// and per-line appearance fallback, offset/drift measurement
// by envelope cross-correlation, and the extraction draft's
// handoff to the Sync Editor (draftSource 'extraction').
// ffmpeg / tesseract / PCM decoding are faked at the same
// boundaries the existing creator tests fake — no live
// YouTube, no real OCR.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const Extract = require('../creator-service/lib/extract.js');
const Offset = require('../creator-service/lib/offset.js');
const Creator = require('../creator-service/lib/creator.js');
const { JobStore } = require('../creator-service/lib/jobs.js');
const { Pipeline } = require('../creator-service/lib/pipeline.js');
const { createCreatorServer } = require('../creator-service/server.js');

// --- observation builders ------------------------------------
// A karaoke video at 2 fps: each line appears, then the sweep
// crosses its words one by one. sweptAt maps word index ->
// the frame time it turns.
function lineObs(text, appearT, sweptAt, colour) {
    const words = text.split(' ');
    const obs = [];
    const times = [appearT];
    for (const t of Object.values(sweptAt || {})) if (!times.includes(t)) times.push(t);
    times.sort((a, b) => a - b);
    for (const t of times) {
        obs.push({
            t,
            lines: [{
                text,
                highlighted: Object.keys(sweptAt || {}).some(k => sweptAt[k] <= t),
                words: words.map((w, i) => ({
                    text: w,
                    swept: sweptAt && sweptAt[i] !== undefined && sweptAt[i] <= t,
                    colour: sweptAt && sweptAt[i] !== undefined && sweptAt[i] <= t ? colour : undefined
                }))
            }]
        });
    }
    return obs;
}

function songObservations() {
    return [
        ...lineObs('Hello brave world', 10, { 0: 10.5, 1: 11, 2: 11.5 }),
        ...lineObs('Second line sings', 14, { 0: 14.5, 1: 15, 2: 15.5 }),
        // Third line: on screen, never swept (the fallback case).
        { t: 20, lines: [{ text: 'Third quiet line', highlighted: false, words: [{ text: 'Third', swept: false }, { text: 'quiet', swept: false }, { text: 'line', swept: false }] }] },
        { t: 21, lines: [{ text: 'Third quiet line', highlighted: false, words: [{ text: 'Third', swept: false }, { text: 'quiet', swept: false }, { text: 'line', swept: false }] }] },
        { t: 22, lines: [{ text: 'Third quiet line', highlighted: false, words: [{ text: 'Third', swept: false }, { text: 'quiet', swept: false }, { text: 'line', swept: false }] }] }
    ];
}

const LYRICS = '- - -\nHello brave world\nSecond line sings\nThird quiet line\nNever seen line';

test('mode2 extract: sweep marks stamp per-word timings; the unswept line degrades and is flagged', () => {
    const { session, report } = Extract.buildExtractionDraft(LYRICS, songObservations());
    // Count-in line: excluded from matching, never timed, never "unmatched".
    assert.equal(session.lines[0].words.every(w => w.start === null), true);
    assert.equal(report.unmatchedLines.includes(0), false);
    // Swept lines take their word starts from the sweep marks.
    assert.deepEqual(session.lines[1].words.map(w => w.start), [10.5, 11, 11.5]);
    assert.deepEqual(session.lines[2].words.map(w => w.start), [14.5, 15, 15.5]);
    assert.ok(report.sweptLines.includes(1) && report.sweptLines.includes(2));
    // The unswept line degrades to appearance timing, evenly
    // interpolated across its window, and is FLAGGED.
    const third = session.lines[3];
    assert.equal(third.words[0].start, 20);
    assert.ok(third.words[1].start > third.words[0].start && third.words[2].start > third.words[1].start);
    assert.equal(report.degradedLines.length, 2);
    assert.equal(report.degradedLines[0].lineIndex, 3);
    assert.match(report.degradedLines[0].reason, /no sweep marks/);
    // A line never seen on screen no longer stays untimed:
    // it gets an interpolated window after the last matched
    // line, is flagged degraded with the interpolation
    // reason, and is listed as interpolated (never as a
    // match, so offset anchors stay honest).
    const never = session.lines[4];
    assert.ok(never.words.every(w => w.start !== null), 'the never-seen line carries interpolated word times');
    assert.ok(never.words[0].start >= third.words[2].end, 'its window follows the previous line');
    for (let i = 1; i < never.words.length; i++) assert.ok(never.words[i].start > never.words[i - 1].start);
    assert.deepEqual(report.interpolatedLines, [4]);
    assert.equal(report.degradedLines[1].lineIndex, 4);
    assert.match(report.degradedLines[1].reason, /interpolated/);
    assert.deepEqual(report.unmatchedLines, []);
    assert.equal(report.matched.length, 3, 'interpolated lines never count as matches');
    assert.equal(report.usable, true);
});

test('mode2 extract: garble-variant readings merge into one event with unioned marks', () => {
    // The same displayed line read two slightly different
    // ways across its frames (the stylised-font failure):
    // keyed by exact text, these are two starved instances.
    const obs = [];
    for (let f = 0; f < 4; f++) {
        obs.push({ t: 10 + f * 0.5, lines: [{ text: 'DEIOre L CVerl) Lull Ule KEY', highlighted: f >= 2, words: [{ text: 'DEIOre', swept: f >= 2 }, { text: 'L', swept: false }] }] });
        obs.push({ t: 10.25 + f * 0.5, lines: [{ text: 'DEIOre 1 CVerl) LUll Ule KEY', highlighted: false, words: [{ text: 'DEIOre', swept: false }, { text: '1', swept: false }] }] });
    }
    const events = Extract.buildSweepEvents(obs);
    assert.equal(events.length, 1, 'the two garbles of one display moment are one event');
    assert.equal(events[0].appearT, 10);
    assert.ok(events[0].wordMarks.length >= 1, 'sweep marks survive the merge');
    // The same text far away in time is a repeat, not a variant.
    const obs2 = [...obs, { t: 90, lines: [{ text: 'DEIOre L CVerl) Lull Ule KEY', highlighted: false, words: [] }] }, { t: 91, lines: [{ text: 'DEIOre L CVerl) Lull Ule KEY', highlighted: false, words: [] }] }];
    assert.equal(Extract.buildSweepEvents(obs2).length, 2, 'a chorus repeat stays its own event');
});

test('mode2 extract: the soft scorer reads garbled lines the exact-token scorer cannot', () => {
    const garbled = 'DEIOre L CVerl) Lull Ule KEY';
    const knownLine = 'Before I even turn the key';
    assert.ok(Creator.lyricSimilarity(garbled, knownLine) < Extract.MATCH_THRESHOLD,
        'the production similarity alone cannot attach this garble');
    assert.ok(Extract.extractionSimilarity(garbled, knownLine) >= Extract.MATCH_THRESHOLD,
        'the soft token overlap attaches it');
    // A genuinely different line still cannot attach.
    assert.ok(Extract.extractionSimilarity('Completely other words here now', knownLine) < Extract.MATCH_THRESHOLD);
    assert.ok(Extract.extractionSimilarity('Waving through a window oh', 'Is anybody waving back at me') < Extract.MATCH_THRESHOLD);
});

test('mode2 extract: an unmatched line between two matches is interpolated, flagged, and not a match', () => {
    const obs = [
        ...lineObs('Hello brave world', 10, { 0: 10.5, 1: 11, 2: 11.5 }),
        ...lineObs('Second line sings', 20, { 0: 20.5, 1: 21, 2: 21.5 })
    ];
    const { session, report } = Extract.buildExtractionDraft('Hello brave world\nMiddle unseen line\nSecond line sings', obs);
    assert.equal(report.matched.length, 2);
    assert.deepEqual(report.interpolatedLines, [1]);
    const mid = session.lines[1];
    assert.ok(mid.words.every(w => w.start !== null));
    assert.ok(mid.words[0].start > 11.5 && mid.words[mid.words.length - 1].start < 20.5,
        'the interpolated window sits between the matched lines');
    const flag = report.degradedLines.find(d => d.lineIndex === 1);
    assert.ok(flag && /interpolated/.test(flag.reason), 'flagged degraded with the interpolation reason');
    assert.deepEqual(report.unmatchedLines, []);
});

test('mode2 extract: a video with no readable sweep at all still produces a draft', () => {
    const obs = [
        { t: 5, lines: [{ text: 'Hello brave world', highlighted: false, words: [] }] },
        { t: 6, lines: [{ text: 'Hello brave world', highlighted: false, words: [] }] },
        { t: 9, lines: [{ text: 'Second line sings', highlighted: false, words: [] }] },
        { t: 10, lines: [{ text: 'Second line sings', highlighted: false, words: [] }] }
    ];
    const { session, report } = Extract.buildExtractionDraft('Hello brave world\nSecond line sings', obs);
    assert.equal(report.matched.length, 2);
    assert.equal(report.degradedLines.length, 2);
    assert.equal(session.lines[0].words[0].start, 5);
    assert.equal(session.lines[1].words[0].start, 9);
});

test('mode2 extract: partial sweep coverage degrades only that line', () => {
    const obs = [
        ...lineObs('Hello brave world', 10, { 0: 10.5 }), // 1 of 3 words swept
        ...lineObs('Second line sings', 14, { 0: 14.5, 1: 15, 2: 15.5 })
    ];
    const { report } = Extract.buildExtractionDraft('Hello brave world\nSecond line sings', obs);
    assert.deepEqual(report.degradedLines.map(d => d.lineIndex), [0]);
    assert.match(report.degradedLines[0].reason, /only 1 of 3/);
    assert.deepEqual(report.sweptLines, [1]);
});

test('mode2 extract: duet colour hint suggests singer tags only for blue/pink sweeps', () => {
    assert.equal(Extract.suggestSingerTag([40, 90, 230]), 'singer1');
    assert.equal(Extract.suggestSingerTag([240, 90, 170]), 'singer2');
    assert.equal(Extract.suggestSingerTag([250, 220, 60]), null); // yellow sweep: no hint
    assert.equal(Extract.suggestSingerTag([240, 240, 240]), null); // white: not saturated
    const obs = lineObs('Hello brave world', 10, { 0: 10.5, 1: 11, 2: 11.5 }, [40, 90, 230]);
    const { session } = Extract.buildExtractionDraft('Hello brave world', obs);
    assert.equal(session.lines[0].singer, 'singer1');
});

// --- word-stream matcher (v0.8.20, Bruce's design) -----------
// Two rows of one wrapped line on screen together, the
// sweep crossing the words in order across both rows.
function wrappedObs() {
    const rowA = "AND I'M SITTIN' HERE";
    const rowB = 'JUST PARKED OUT BY THE LAKE';
    const sweptAt = { 'A0': 30.5, 'A1': 31, 'A2': 31.5, 'A3': 32, 'B0': 32.5, 'B1': 33, 'B2': 33.5, 'B3': 34, 'B4': 34.5, 'B5': 35 };
    const times = [30, ...Object.values(sweptAt)];
    return times.map(t => ({
        t,
        lines: [
            { text: rowA, highlighted: t >= 30.5, words: rowA.split(' ').map((w, i) => ({ text: w, swept: sweptAt['A' + i] <= t })) },
            { text: rowB, highlighted: t >= 32.5, words: rowB.split(' ').map((w, i) => ({ text: w, swept: sweptAt['B' + i] <= t })) }
        ]
    }));
}

test('mode2 wordstream: a wrapped two-row line is fully timed by word alignment', () => {
    const line = "AND I'M SITTIN' HERE JUST PARKED OUT BY THE LAKE";
    const { session, report } = Extract.buildExtractionDraft(line, wrappedObs());
    // The line matcher could never attach either row (each
    // is a fragment of the line); the word stream times the
    // whole line, word by word, from the sweep.
    assert.equal(report.matched.length, 1);
    assert.deepEqual(report.sweptLines, [0]);
    assert.deepEqual(session.lines[0].words.map(w => w.start),
        [30.5, 31, 31.5, 32, 32.5, 33, 33.5, 34, 34.5, 35]);
    assert.deepEqual(report.degradedLines, []);
    assert.deepEqual(report.mismatches, [], 'every word read as typed: nothing to call out');
});

test('mode2 wordstream: an early fragment aligns to the FIRST occurrence of a repeated line', () => {
    const obs = [
        // A fragment of the repeated line, early (its first
        // occurrence): only the first three words are read.
        { t: 10, lines: [{ text: 'Parked out by', highlighted: false, words: [{ text: 'Parked', swept: false }, { text: 'out', swept: false }, { text: 'by', swept: false }] }] },
        { t: 10.5, lines: [{ text: 'Parked out by', highlighted: false, words: [{ text: 'Parked', swept: false }, { text: 'out', swept: false }, { text: 'by', swept: false }] }] },
        // The other two lines in full, two frames each, never swept.
        { t: 20, lines: [{ text: 'Eighty miles from Santa Fe', highlighted: false, words: 'Eighty miles from Santa Fe'.split(' ').map(w => ({ text: w, swept: false })) }] },
        { t: 21, lines: [{ text: 'Eighty miles from Santa Fe', highlighted: false, words: 'Eighty miles from Santa Fe'.split(' ').map(w => ({ text: w, swept: false })) }] },
        { t: 40, lines: [{ text: 'Parked out by the lake', highlighted: false, words: 'Parked out by the lake'.split(' ').map(w => ({ text: w, swept: false })) }] },
        { t: 41, lines: [{ text: 'Parked out by the lake', highlighted: false, words: 'Parked out by the lake'.split(' ').map(w => ({ text: w, swept: false })) }] }
    ];
    const lyrics = 'Parked out by the lake\nEighty miles from Santa Fe\nParked out by the lake';
    const { session, report } = Extract.buildExtractionDraft(lyrics, obs);
    // The fragment times the FIRST occurrence (from ~10 s),
    // the full later reading times the repeat (from ~40 s);
    // the fragment never steals the later line's place.
    assert.ok(session.lines[0].words[0].start >= 10 && session.lines[0].words[0].start < 11,
        'first occurrence timed from the fragment, got ' + session.lines[0].words[0].start);
    assert.ok(session.lines[2].words[0].start >= 40, 'the repeat is timed from its own reading');
    assert.ok(session.lines[1].words[0].start >= 20 && session.lines[1].words[0].start < 21);
    // The two words of the first line that its fragment
    // never showed are called out as not seen; the fully
    // read repeat has nothing to call out.
    const first = report.mismatches.find(mm => mm.lineIndex === 0);
    assert.ok(first, 'the partial first line carries a mismatch callout');
    assert.deepEqual(first.missing, ['the', 'lake']);
    assert.equal(report.mismatches.find(mm => mm.lineIndex === 2), undefined);
});

test('mode2 wordstream: a different word on screen is called out with read vs typed', () => {
    // The video sings "late" where the typed lyrics say
    // "lake", and adds a "yeah" the lyrics do not have.
    const obs = lineObs('Parked out by the late yeah', 50, { 0: 50.5, 1: 51, 2: 51.5, 3: 52, 4: 52.5, 5: 53 });
    // A never-sung garbled re-read of the same line (a title
    // card, a stray variant) is NOT called out as extra
    // words: only words the sweep crossed count as sung.
    for (const t of [60, 61]) {
        obs.push({ t, lines: [{ text: 'Porked oat bi the loch', highlighted: false, words: 'Porked oat bi the loch'.split(' ').map(w => ({ text: w, swept: false })) }] });
    }
    const { session, report } = Extract.buildExtractionDraft('Parked out by the lake', obs);
    assert.deepEqual(report.sweptLines, [0], 'the line still times from its sweep');
    assert.equal(report.mismatches.length, 1);
    const mm = report.mismatches[0];
    assert.equal(mm.lineIndex, 0);
    assert.deepEqual(mm.substitutions, [{ typed: 'lake', read: 'late' }]);
    assert.deepEqual(mm.missing, []);
    assert.deepEqual(mm.extra, ['yeah']);
    // The typed lyrics are never rewritten by a callout.
    assert.equal(session.lines[0].text, 'Parked out by the lake');
});

test('mode2 wordstream: a swept variant re-read is not called out as extra words', () => {
    // The same line read a second time, swept, slightly
    // garbled ("betta"), plus one genuinely extra sung word
    // ("yeah"). The garble is a variant re-read of words the
    // clean reading already paired, so only "yeah" is
    // called out.
    const obs = [
        ...lineObs('Alpha beta gamma', 10, { 0: 10.5, 1: 11, 2: 11.5 }),
        ...lineObs('Alpha betta gamma yeah', 30, { 0: 30.5, 1: 31, 2: 31.5, 3: 32 })
    ];
    const { report } = Extract.buildExtractionDraft('Alpha beta gamma', obs);
    assert.deepEqual(report.sweptLines, [0]);
    assert.equal(report.mismatches.length, 1);
    assert.deepEqual(report.mismatches[0].extra, ['yeah']);
    assert.deepEqual(report.mismatches[0].substitutions, []);
    assert.deepEqual(report.mismatches[0].missing, []);
});

test('mode2 wordstream: alignment prefers the earliest occurrence on ties', () => {
    const known = Extract.buildKnownStream(['la la', 'la la']).stream;
    const observed = [{ text: 'la', folded: 'la' }];
    const aln = Extract.alignWordStreams(known, observed);
    assert.deepEqual(aln.pairs.map(p => p.knownPos), [0], 'the single read word pairs with the first la');
    // A fragment cannot jump a repeat: pairing the second
    // word of the song with the repeat would have to skip
    // the words in between, and the skip costs forbid it.
    const known2 = Extract.buildKnownStream(['one two', 'one two']).stream;
    const aln2 = Extract.alignWordStreams(known2, [{ text: 'one', folded: 'one' }, { text: 'two', folded: 'two' }]);
    assert.deepEqual(aln2.pairs.map(p => p.knownPos), [0, 1]);
});

test('mode2 wordstream: Sing King-style single-row lines time exactly as the old matcher timed them', () => {
    const lyrics = 'Shining bright tonight\nDancing in the moonlight\nQuiet humming softly now';
    const obs = [
        ...lineObs('Shining bright tonight', 10, { 0: 10.5, 1: 11, 2: 11.5 }),
        ...lineObs('Dancing in the moonlight', 14, { 0: 14.5, 1: 15, 2: 15.5 }),
        { t: 20, lines: [{ text: 'Quiet humming softly now', highlighted: false, words: [{ text: 'Quiet', swept: false }, { text: 'humming', swept: false }, { text: 'softly', swept: false }, { text: 'now', swept: false }] }] },
        { t: 21, lines: [{ text: 'Quiet humming softly now', highlighted: false, words: [{ text: 'Quiet', swept: false }, { text: 'humming', swept: false }, { text: 'softly', swept: false }, { text: 'now', swept: false }] }] },
        { t: 22, lines: [{ text: 'Quiet humming softly now', highlighted: false, words: [{ text: 'Quiet', swept: false }, { text: 'humming', swept: false }, { text: 'softly', swept: false }, { text: 'now', swept: false }] }] }
    ];
    const knownLines = lyrics.split('\n');
    const oldResult = Extract.matchExtraction(knownLines, Extract.buildSweepEvents(obs));
    const newResult = Extract.matchWordAlignment(knownLines, obs);
    assert.ok(newResult, 'the word-stream matcher handled the fixture');
    for (const lineIndex of [0, 1, 2]) {
        assert.deepEqual(newResult.perLine[lineIndex].words, oldResult.perLine[lineIndex].words,
            'line ' + lineIndex + ' word timings are unchanged');
        assert.equal(newResult.perLine[lineIndex].mode, oldResult.perLine[lineIndex].mode);
    }
    assert.deepEqual(newResult.sweptLines, oldResult.sweptLines);
    assert.deepEqual(newResult.degraded.map(d => d.reason), oldResult.degraded.map(d => d.reason));
});

test('mode2 colour: blend fraction, clustering and the swept-cluster vote on synthetic samples', () => {
    const unswept = [240, 240, 240], swept = [250, 200, 40];
    assert.equal(Extract.blendFraction(unswept, unswept, swept), 0);
    assert.equal(Extract.blendFraction(swept, unswept, swept), 1);
    assert.ok(Math.abs(Extract.blendFraction([245, 220, 140], unswept, swept) - 0.5) < 0.05);
    // Samples: half near white, half near yellow.
    const samples = [];
    for (let i = 0; i < 10; i++) samples.push({ mean: [238 + i % 3, 238, 236], n: 20 });
    for (let i = 0; i < 10; i++) samples.push({ mean: [248, 198 + i % 3, 42], n: 20 });
    const centroids = Extract.clusterWordColours(samples);
    assert.ok(centroids, 'two clusters found');
    // Groups: each word starts white and ends yellow -> yellow is the sweep.
    const groups = [
        [{ mean: [240, 240, 240], n: 5 }, { mean: [244, 219, 141], n: 5 }, { mean: [250, 200, 40], n: 5 }],
        [{ mean: [239, 241, 238], n: 5 }, { mean: [246, 215, 130], n: 5 }, { mean: [249, 201, 41], n: 5 }]
    ];
    const idx = Extract.pickSweptCluster(groups, centroids);
    assert.ok(idx >= 0);
    const c = centroids[idx];
    assert.ok(c[0] > 240 && c[1] > 180 && c[1] < 215 && c[2] < 80, 'the yellow centroid is the sweep: ' + c);
    // One colour only: no sweep to read.
    assert.equal(Extract.clusterWordColours(samples.slice(0, 10).map(s => ({ mean: [240, 240, 240], n: 5 }))), null);
});

test('mode2 colour: wordColourInFrame reads the bright text pixels inside a box', () => {
    const width = 8, height = 4;
    const data = new Uint8Array(width * height * 3);
    // Paint a 3x2 yellow block at (2,1) on a black frame.
    for (let y = 1; y < 3; y++) for (let x = 2; x < 5; x++) {
        const off = (y * width + x) * 3;
        data[off] = 250; data[off + 1] = 200; data[off + 2] = 40;
    }
    const inside = Extract.wordColourInFrame({ data, width, height }, { x: 2, y: 1, w: 3, h: 2 });
    assert.deepEqual(inside.mean, [250, 200, 40]);
    assert.equal(inside.n, 6);
    assert.equal(Extract.wordColourInFrame({ data, width, height }, { x: 6, y: 0, w: 2, h: 2 }), null);
});

test('mode2 ocr: parseTsvWords groups words into lines with boxes', () => {
    const tsv = [
        'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
        '5\t1\t1\t1\t1\t1\t10\t20\t40\t12\t95\tHello',
        '5\t1\t1\t1\t1\t2\t55\t20\t45\t12\t93\tbrave',
        '5\t1\t1\t1\t2\t1\t10\t40\t50\t12\t90\tSecond'
    ].join('\n');
    const lines = Extract.parseTsvWords(tsv);
    assert.equal(lines.length, 2);
    assert.equal(lines[0].text, 'Hello brave');
    assert.equal(lines[0].words[1].box.x, 55);
});

// --- offset ---------------------------------------------------
function pulseEnv(pulses, totalSec, hopSec = 0.05) {
    const env = new Float32Array(Math.ceil(totalSec / hopSec));
    for (const [t, amp] of pulses) {
        const i = Math.round(t / hopSec);
        // A distinctive burst shape so correlation has something to lock onto.
        for (let k = 0; k < 6; k++) if (env[i + k] !== undefined) env[i + k] = amp * (1 - k * 0.12);
    }
    return env;
}

test('mode2 offset: a pure shift measures equal offsets at both anchors, no stretch', () => {
    const hopSec = 0.05;
    const shape = [[5, 1], [12, 0.7], [20, 0.9], [31, 0.6], [44, 1], [58, 0.8], [70, 0.65], [85, 0.95]];
    const timing = pulseEnv(shape, 100, hopSec);
    const audio = pulseEnv(shape.map(([t, a]) => [t + 2.3, a]), 100, hopSec);
    const m = Offset.measureOffset({ timingEnv: timing, audioEnv: audio, hopSec, firstLineT: 5, lastLineT: 85 });
    assert.ok(m, 'measured');
    assert.ok(Math.abs(m.offsetFirst - 2.3) <= 0.1, 'offsetFirst ' + m.offsetFirst);
    assert.ok(Math.abs(m.offsetLast - 2.3) <= 0.1, 'offsetLast ' + m.offsetLast);
    assert.equal(m.stretchApplied, false);
    assert.equal(m.b, 1);
});

test('mode2 offset: disagreeing anchors surface drift and the stretch maps timings', () => {
    const hopSec = 0.05;
    const shape = [[5, 1], [12, 0.7], [20, 0.9], [31, 0.6], [44, 1], [58, 0.8], [70, 0.65], [85, 0.95]];
    // Audio source: timing * 1.02 + 1.0 (starts 1s late, runs 2% slow).
    const audio = pulseEnv(shape.map(([t, a]) => [t * 1.02 + 1.0, a]), 110, hopSec);
    const timing = pulseEnv(shape, 100, hopSec);
    const m = Offset.measureOffset({ timingEnv: timing, audioEnv: audio, hopSec, firstLineT: 5, lastLineT: 85 });
    assert.ok(m, 'measured');
    assert.ok(Math.abs(m.offsetFirst - 1.1) <= 0.15, 'offsetFirst ' + m.offsetFirst);
    assert.ok(Math.abs(m.offsetLast - 2.7) <= 0.15, 'offsetLast ' + m.offsetLast);
    assert.ok(m.drift > Offset.DRIFT_THRESHOLD_S, 'drift surfaced: ' + m.drift);
    assert.equal(m.stretchApplied, true);
    assert.ok(Math.abs(m.b - 1.02) < 0.005, 'stretch factor ' + m.b);
    // The map sends a timing-source stamp to its audio-source time.
    const session = Creator.createWordSession('One line');
    session.lines[0].words[0].start = 44; session.lines[0].words[0].end = 44.5;
    Offset.applyTimeMap(session, m);
    assert.ok(Math.abs(session.lines[0].words[0].start - (44 * 1.02 + 1.0)) <= 0.15, 'mapped ' + session.lines[0].words[0].start);
});

test('mode2 offset: silence measures nothing (the caller keeps timings unshifted)', () => {
    const silent = new Float32Array(2000);
    assert.equal(Offset.measureOffset({ timingEnv: silent, audioEnv: silent, hopSec: 0.05, firstLineT: 5, lastLineT: 50 }), null);
});

// --- pipeline end to end (fake boundaries) ---------------------
function writeBin(dir, name, body) {
    const p = path.join(dir, name);
    fs.writeFileSync(p, '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
    return p;
}

function fakeBins(root) {
    const binDir = path.join(root, 'fakebin');
    fs.mkdirSync(binDir, { recursive: true });
    const ffmpeg = writeBin(binDir, 'ffmpeg', 'for last; do :; done; prev=""; for a in "$@"; do if [ "$prev" = "-i" ]; then cp "$a" "$last"; fi; prev="$a"; done; exit 0');
    const ffprobe = writeBin(binDir, 'ffprobe', 'for last; do :; done; case "$last" in *.mp4) echo video;; *) echo audio;; esac; exit 0');
    return { ffmpeg, ffprobe, ytdlp: path.join(binDir, 'yt-dlp'), audioSeparator: '', demucs: '', venvPython: '' };
}

// Synthetic PCM: bursts at the given seconds (8 kHz mono).
function pcmWithBursts(times, totalSec = 40) {
    const rate = 8000;
    const pcm = new Float32Array(Math.floor(totalSec * rate));
    for (const t of times) {
        const start = Math.floor(t * rate);
        for (let i = 0; i < 2400 && start + i < pcm.length; i++) pcm[start + i] = 0.8 * (1 - i / 2400);
    }
    return pcm;
}

function fakeDecodePcm() {
    // Timing audio bursts at the observed line starts; the
    // audio source carries the same bursts 1.5 s later.
    return async (file) => {
        if (file.includes('timingsrc')) return pcmWithBursts([10.5, 14.5, 20.5, 25, 30, 35]);
        return pcmWithBursts([12, 16, 22, 26.5, 31.5, 36.5]);
    };
}

async function mode2Job(t, extraOpts) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-m2-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const store = new JobStore(path.join(root, 'jobs'));
    const job = store.create({ mode: 2, artist: 'A', title: 'T' });
    const pipeline = new Pipeline(Object.assign({
        store, bins: fakeBins(root), venvDir: path.join(root, 'venv'),
        modelDir: path.join(root, 'models'),
        ocrBoundary: { sampleObservations: async () => songObservations() },
        decodePcm: fakeDecodePcm()
    }, extraOpts || {}));
    return { root, store, job, pipeline };
}

async function upload(pipeline, store, job, slot, name, bytes) {
    const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'm2up-')), name);
    fs.writeFileSync(p, bytes);
    await pipeline.acceptUploadSource(store.get(job.id), slot, { filename: name, path: p });
}

test('mode2 pipeline: two uploads + extraction produce an extraction draft with the offset applied', async (t) => {
    const { store, job, pipeline } = await mode2Job(t);
    await upload(pipeline, store, job, 'audio', 'song.mp3', 'audio bytes');
    await upload(pipeline, store, job, 'timing', 'karaoke.mp4', 'video bytes');
    let fresh = store.get(job.id);
    assert.equal(fresh.mode2.audio.mp3, 'audiosrc.mp3');
    assert.equal(fresh.mode2.timing.videoFile, 'timingsrc.mp4');
    assert.equal(fresh.files.source, true, 'the audio source is the package audio (source.mp3)');
    assert.ok(fs.existsSync(path.join(store.dir(job.id), 'source.mp3')));

    fresh.lyrics = LYRICS;
    store.save(fresh);
    await pipeline.extract(store.get(job.id));
    fresh = store.get(job.id);
    assert.equal(fresh.status, 'extracted');
    assert.equal(fresh.draftSource, 'extraction');
    assert.ok(fresh.draft);
    // Draft timings are in AUDIO-source time: the +1.5 s shift applied.
    assert.ok(Math.abs(fresh.draft.lines[1].words[0].start - 12) <= 0.15, 'shifted start ' + fresh.draft.lines[1].words[0].start);
    assert.equal(fresh.extractInfo.offset.measured, true);
    assert.ok(Math.abs(fresh.extractInfo.offset.offsetFirst - 1.5) <= 0.15);
    // Degraded: line 3 (appearance fallback) and line 4 (the
    // never-seen line, interpolated after the last match).
    assert.equal(fresh.extractInfo.degradedLines.length, 2);
    assert.equal(fresh.extractInfo.degradedLines[0].lineIndex, 3);
    assert.deepEqual(fresh.extractInfo.interpolatedLines, [4]);
    assert.equal(fresh.extractInfo.degradedLines[1].lineIndex, 4);
    assert.match(fresh.extractInfo.degradedLines[1].reason, /interpolated/);
});

test('mode2 pipeline: pure rebrand links the timing source to the audio source', async (t) => {
    const { store, job, pipeline } = await mode2Job(t);
    // One uploaded karaoke video serves as both sources.
    await upload(pipeline, store, job, 'audio', 'karaoke.mp4', 'video bytes');
    pipeline.setSameSource(store.get(job.id), true);
    let fresh = store.get(job.id);
    assert.equal(fresh.mode2.sameSource, true);
    assert.equal(fresh.mode2.timing.videoFile, 'audiosrc.mp4');
    assert.equal(fresh.mode2.timing.linkedFromAudio, true);
    fresh.lyrics = LYRICS;
    store.save(fresh);
    await pipeline.extract(store.get(job.id));
    fresh = store.get(job.id);
    assert.equal(fresh.status, 'extracted');
    assert.equal(fresh.draftSource, 'extraction');
    // Same audio on both sides: the measured offset is ~0.
    assert.ok(Math.abs(fresh.extractInfo.offset.offsetFirst) <= 0.15, 'offset ' + fresh.extractInfo.offset.offsetFirst);
});

test('mode2 pipeline: extraction refuses honestly when a source is missing or has no video', async (t) => {
    const { store, job, pipeline } = await mode2Job(t);
    let fresh = store.get(job.id);
    fresh.lyrics = LYRICS;
    store.save(fresh);
    await assert.rejects(() => pipeline.extract(store.get(job.id)), /no audio source/);
    await upload(pipeline, store, job, 'audio', 'song.mp3', 'audio bytes');
    // Timing source uploaded as audio-only: extraction must
    // refuse with the no-video-stream message, not an ffmpeg error.
    await upload(pipeline, store, job, 'timing', 'song.mp3', 'audio bytes');
    await assert.rejects(() => pipeline.extract(store.get(job.id)), /no video stream/);
    fresh = store.get(job.id);
    assert.equal(fresh.stage.error.includes('no video stream'), true);
});

// --- editor handoff ---------------------------------------------
function listen(server) {
    return new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port)));
}

async function call(base, method, p, body, cookie) {
    const res = await fetch(base + p, {
        method,
        headers: Object.assign(body === undefined ? {} : { 'Content-Type': 'application/json' }, cookie ? { Cookie: cookie } : {}),
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await res.text();
    let json = {};
    try { json = JSON.parse(text); } catch (e) { /* text body */ }
    return { status: res.status, json, text, cookie: res.headers.get('set-cookie') };
}

test('mode2 editor handoff: an extraction draft opens with Restore Extracted Sync', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-m2-svc-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const svc = createCreatorServer({
        dataDir: path.join(dir, 'data'),
        jobsDir: path.join(dir, 'data', 'jobs'),
        assetsDir: path.join(dir, 'data', 'assets'),
        venvDir: path.join(dir, 'venv'),
        modelDir: path.join(dir, 'data', 'models'),
        ownerUsername: 'owner',
        ownerPassword: 'creator-pw',
        ownerConfigured: true,
        karaokeBase: 'http://127.0.0.1:1',
        karaokeUsername: '',
        karaokePassword: '',
        bridgeConfigured: false
    });
    const port = await listen(svc.server);
    t.after(() => svc.server.close());
    const base = 'http://127.0.0.1:' + port;
    const login = await call(base, 'POST', '/api/login', { username: 'owner', password: 'creator-pw' });
    assert.equal(login.status, 200);
    const cookie = login.cookie.split(';')[0];

    const job = svc.store.create({ mode: 2, artist: 'A', title: 'T' });
    const { session } = Extract.buildExtractionDraft('Hello brave world', lineObs('Hello brave world', 10, { 0: 10.5, 1: 11, 2: 11.5 }));
    job.draft = session;
    job.timings = session;
    job.draftSource = 'extraction';
    job.extractInfo = { matched: 1, degradedLines: [], offset: { measured: true, offsetFirst: 1.5, offsetLast: 1.5, drift: 0, stretchApplied: false } };
    svc.store.save(job);

    const out = await call(base, 'GET', '/api/jobs/' + job.id + '/editor', undefined, cookie);
    assert.equal(out.status, 200);
    assert.equal(out.json.draftSource, 'extraction');
    assert.equal(out.json.restoreLabel, 'Restore Extracted Sync');
    assert.equal(out.json.draft.lines[0].words[0].start, 10.5);
    assert.equal(out.json.hasStems, false, 'Mode 2 has no stems: the editor stem toggle stays absent');
});

test('ocr boundary: sampleObservations reports progress per frame', async (t) => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-ocr-'));
    t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
    const frameBytes = 320 * 240 * 3; // rawW 320, rawH from the 320x240 probe (full frame)
    const boundary = Extract.createOcrBoundary({
        probeSize: async () => ({ width: 320, height: 240 }),
        runText: async (bin, argv) => {
            if (bin === 'tesseract') {
                return 'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n';
            }
            // ffmpeg frame sampling: materialize 4 stills at the pattern path.
            const pattern = argv[argv.length - 1];
            for (let i = 1; i <= 4; i++) {
                fs.writeFileSync(pattern.replace('%05d', String(i).padStart(5, '0')), 'png');
            }
            return '';
        },
        runBinary: async () => Buffer.alloc(frameBytes * 4)
    });
    const calls = [];
    const observations = await boundary.sampleObservations(path.join(workDir, 'timing.mp4'), {
        workDir, onProgress: (done, total) => calls.push([done, total])
    });
    assert.equal(observations.length, 4);
    assert.deepEqual(calls, [[0, 4], [1, 4], [2, 4], [3, 4], [4, 4]]);
});

test('mode2 ocr: stills are prepped (upscale + grayscale) and box mapping divides the upscale back out', async (t) => {
    // Geometry: for a 320x240 video the colour stream is the
    // FULL frame at 320x240 (re-pinned Dec 15, 2026: the old
    // pin was the lower-60% crop's 320x144) and a tesseract
    // box (in the 2x prepped frame) maps into it at half
    // scale on both axes.
    const geo = Extract.ocrFrameGeometry({ width: 320, height: 240 });
    assert.equal(geo.rawW, 320);
    assert.equal(geo.rawH, 240);
    assert.equal(geo.scaleX, 0.5);
    assert.equal(geo.scaleY, 0.5);
    assert.ok(Extract.OCR_PREP_FILTER.includes('scale=iw*2:ih*2'), 'stills are upscaled for tesseract');
    assert.ok(Extract.OCR_PREP_FILTER.includes('format=gray'), 'stills are grayscaled for tesseract');

    // The boundary's stills command carries the prep chain.
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-ocr-'));
    t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
    const seen = [];
    const boundary = Extract.createOcrBoundary({
        probeSize: async () => ({ width: 320, height: 240 }),
        runText: async (bin, argv) => {
            seen.push(argv.join(' '));
            if (bin === 'tesseract') return 'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n';
            const pattern = argv[argv.length - 1];
            fs.writeFileSync(pattern.replace('%05d', '00001'), 'png');
            return '';
        },
        runBinary: async () => Buffer.alloc(320 * 240 * 3)
    });
    await boundary.sampleObservations(path.join(workDir, 'timing.mp4'), { workDir });
    const stills = seen.find(a => a.includes('frame-%05d'));
    assert.ok(stills && stills.includes(Extract.OCR_PREP_FILTER), 'the frame sampling applies the OCR prep filter');
    assert.ok(stills && !stills.includes('crop'), 'the frame sampling does not crop the frame');
});

test('ocr boundary: a line in the TOP of the frame is observed (full frame, Dec 15, 2026 regression)', async (t) => {
    // The old boundary cropped frames to the lower 60%
    // before OCR, so a lyric line sitting in the top strip
    // was never read at all: Bruce's Zipper Karaoke job
    // ("Parked Out By The Lake", lines stacked over the
    // whole frame) matched 4 of 41 lines. This drives the
    // real boundary with fakes whose only word sits at the
    // top of the frame and pins that it is observed, colour
    // sampled at its true (unshifted) position, and swept.
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-ocr-'));
    t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
    const W = 320, H = 240, frameBytes = W * H * 3;
    // Raw-stream box at the very top of the frame: y 10..22
    // of 240 — inside the strip the old crop discarded
    // (it kept only y >= 96).
    const box = { x: 10, y: 10, w: 30, h: 12 };
    const frame = (col) => {
        const buf = Buffer.alloc(frameBytes);
        for (let y = box.y; y < box.y + box.h; y++) for (let x = box.x; x < box.x + box.w; x++) {
            const o = (y * W + x) * 3; buf[o] = col[0]; buf[o + 1] = col[1]; buf[o + 2] = col[2];
        }
        return buf;
    };
    // Five frames (four white, then gold): the colour
    // clustering needs at least four samples to separate
    // the unswept and swept colours at all.
    const raw = Buffer.concat([frame([240, 240, 240]), frame([240, 240, 240]), frame([240, 240, 240]), frame([240, 240, 240]), frame([255, 215, 0])]);
    const header = 'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext';
    // Tesseract boxes are in the 2x prepped frame: raw box * 2.
    const row = ['5', '1', '1', '1', '1', '1', String(box.x * 2), String(box.y * 2), String(box.w * 2), String(box.h * 2), '90', 'TOPLINE'].join('\t');
    const tsv = header + '\n' + row + '\n';
    const seen = [];
    const boundary = Extract.createOcrBoundary({
        probeSize: async () => ({ width: 320, height: 240 }),
        runText: async (bin, argv) => {
            seen.push(argv.join(' '));
            if (bin === 'tesseract') return tsv;
            const pattern = argv[argv.length - 1];
            for (let i = 1; i <= 5; i++) fs.writeFileSync(pattern.replace('%05d', String(i).padStart(5, '0')), 'png');
            return '';
        },
        runBinary: async (bin, argv) => { seen.push('RAW ' + argv.join(' ')); return raw; }
    });
    const observations = await boundary.sampleObservations(path.join(workDir, 'timing.mp4'), { workDir, fps: 1 });
    const stills = seen.find(a => a.includes('frame-%05d'));
    assert.ok(stills && !stills.includes('crop'), 'the stills sampling reads the full frame');
    const rawArgv = seen.find(a => a.startsWith('RAW '));
    assert.ok(rawArgv && !rawArgv.includes('crop'), 'the colour stream reads the full frame');
    assert.ok(rawArgv && rawArgv.includes('scale=320:240'), 'the colour stream is the full frame scaled to 320x240');
    assert.equal(observations.length, 5);
    const first = observations[0].lines.find(l => l.text.includes('TOPLINE'));
    assert.ok(first, 'the top-of-frame line is observed in the first frame');
    assert.equal(first.words[0].swept, false, 'the word starts unswept');
    const last = observations[4].lines.find(l => l.text.includes('TOPLINE'));
    assert.ok(last, 'the top-of-frame line is observed in the last frame');
    assert.equal(last.words[0].swept, true, 'the top-of-frame word is read as swept once its colour changes');
    assert.deepEqual(last.words[0].colour, [255, 215, 0], 'its colour is sampled at its true top-of-frame position');
});

test('mode2 pipeline: extraction lands frame progress on the job stage, throttled', async (t) => {
    let midRun = null;
    const { store, job, pipeline } = await mode2Job(t, {
        ocrBoundary: {
            sampleObservations: async (videoPath, opts) => {
                assert.equal(typeof opts.onProgress, 'function', 'the pipeline passes a progress callback');
                opts.onProgress(0, 12);
                opts.onProgress(3, 12); // not first/last/%5: throttled away, no save
                opts.onProgress(5, 12);
                midRun = store.get(job.id).stage.progress;
                opts.onProgress(12, 12);
                return songObservations();
            }
        }
    });
    await upload(pipeline, store, job, 'audio', 'song.mp3', 'audio bytes');
    await upload(pipeline, store, job, 'timing', 'karaoke.mp4', 'video bytes');
    const fresh = store.get(job.id);
    fresh.lyrics = LYRICS;
    store.save(fresh);
    await pipeline.extract(store.get(job.id));
    assert.deepEqual(midRun, { done: 5, total: 12 }, 'the persisted stage carried the throttled mid-run progress');
    const done = store.get(job.id);
    assert.deepEqual(done.stage.progress, { done: 12, total: 12 }, 'the final frame count stays on the stage');
    assert.equal(done.stage.name, 'extract');
    assert.equal(done.stage.running, false);
});

test('ocr boundary: sampled frames are cleaned up after extraction (review 2.6)', async (t) => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-ocr-'));
    t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
    const frameBytes = 320 * 240 * 3;
    const boundary = Extract.createOcrBoundary({
        probeSize: async () => ({ width: 320, height: 240 }),
        runText: async (bin, argv) => {
            if (bin === 'tesseract') {
                return 'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n';
            }
            const pattern = argv[argv.length - 1];
            for (let i = 1; i <= 2; i++) {
                fs.writeFileSync(pattern.replace('%05d', String(i).padStart(5, '0')), 'png');
            }
            return '';
        },
        runBinary: async () => Buffer.alloc(frameBytes * 2)
    });
    await boundary.sampleObservations(path.join(workDir, 'timing.mp4'), { workDir });
    assert.equal(fs.existsSync(path.join(workDir, 'extract-frames')), false, 'the frames temp dir is removed once observations are built');
});

test('ocr boundary: a swept word keeps its OWN colour, not the global centroid (review 4.4)', async (t) => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-ocr-'));
    t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
    const W = 320, H = 240, frameBytes = W * H * 3;
    // Two words on two lines. Frames 1-2: both white
    // (unswept; two samples so each word's group reaches the
    // swept-cluster picker's 3-sample minimum). Frame 3:
    // word A sweeps to [255,215,0], word B to [255,180,0] —
    // same swept cluster, different own colours.
    const boxA = { x: 10, y: 10, w: 30, h: 12 }, boxB = { x: 10, y: 60, w: 30, h: 12 };
    const frame = (colA, colB) => {
        const buf = Buffer.alloc(frameBytes);
        const fill = (box, col) => {
            for (let y = box.y; y < box.y + box.h; y++) for (let x = box.x; x < box.x + box.w; x++) {
                const o = (y * W + x) * 3; buf[o] = col[0]; buf[o + 1] = col[1]; buf[o + 2] = col[2];
            }
        };
        fill(boxA, colA); fill(boxB, colB);
        return buf;
    };
    const raw = Buffer.concat([frame([240, 240, 240], [240, 240, 240]), frame([240, 240, 240], [240, 240, 240]), frame([255, 215, 0], [255, 180, 0])]);
    const header = 'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext';
    // Tesseract boxes are in the 2x prepped frame: raw box * 2.
    const row = (block, text, box) => ['5', '1', String(block), '1', '1', '1', String(box.x * 2), String(box.y * 2), String(box.w * 2), String(box.h * 2), '90', text].join('\t');
    const tsv = [header, row(1, 'AAA', boxA), row(2, 'BBB', boxB)].join('\n') + '\n';
    const boundary = Extract.createOcrBoundary({
        probeSize: async () => ({ width: 320, height: 240 }),
        runText: async (bin, argv) => {
            if (bin === 'tesseract') return tsv;
            const pattern = argv[argv.length - 1];
            for (let i = 1; i <= 3; i++) fs.writeFileSync(pattern.replace('%05d', String(i).padStart(5, '0')), 'png');
            return '';
        },
        runBinary: async () => raw
    });
    const observations = await boundary.sampleObservations(path.join(workDir, 'timing.mp4'), { workDir, fps: 1 });
    const f2 = observations[2];
    const wordA = f2.lines.find(l => l.text.includes('AAA')).words[0];
    const wordB = f2.lines.find(l => l.text.includes('BBB')).words[0];
    assert.equal(wordA.swept, true);
    assert.equal(wordB.swept, true);
    assert.deepEqual(wordA.colour, [255, 215, 0], 'word A keeps its own swept colour');
    assert.deepEqual(wordB.colour, [255, 180, 0], 'word B keeps its own swept colour, not the shared centroid');
});
