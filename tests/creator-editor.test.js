// Sync Editor (Creator rebuild step 5): the editor model in
// creator-service/lib/editor.js (shift all, undo/redo, restore,
// singer tags + CDG colour pairs, count-in windows, line edits,
// waveform peaks/blocks) and the service's editor endpoints
// (open on draft, save timings without touching the draft,
// enhanced-LRC download, waveform peaks via ffmpeg).
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Editor = require('../creator-service/lib/editor.js');
const Creator = require('../creator-service/lib/creator.js');
const { createCreatorServer } = require('../creator-service/server.js');

function timedSession() {
    // The fixture passes through normalizeSession, so since
    // v0.8.1 its lyric text is ALL CAPS (the caps convention);
    // text assertions below expect the capped form. In-memory
    // edit operations (editLineText, addLineBelow) do not
    // re-normalize — caps are applied at session builds and
    // saves — so text typed through them keeps its case here.
    const s = Creator.createWordSession('First line here\n- - -\nSecond line');
    s.lines[0].words[0].start = 1.0; s.lines[0].words[0].end = 1.3;
    s.lines[0].words[1].start = 1.35; s.lines[0].words[1].end = 1.6;
    s.lines[0].words[2].start = 1.65; s.lines[0].words[2].end = 2.0;
    s.lines[2].words[0].start = 5.0; s.lines[2].words[0].end = 5.4;
    s.lines[2].words[1].start = 5.45; s.lines[2].words[1].end = 5.9;
    return Editor.normalizeSession(s);
}

test('editor: shiftAllTimings moves every stamp by the delta and clamps at zero', () => {
    const s = timedSession();
    const moved = Editor.shiftAllTimings(s, 0.1);
    assert.equal(moved, 10);
    assert.equal(s.lines[0].words[0].start, 1.1);
    assert.equal(s.lines[2].words[1].end, 6.0);
    Editor.shiftAllTimings(s, -100);
    assert.equal(s.lines[0].words[0].start, 0);
    // The count-in line's words were never timed and stay untimed.
    assert.equal(s.lines[1].words[0].start, null);
});

test('editor: EditHistory undoes and redoes commits, and a new commit clears redo', () => {
    const h = new Editor.EditHistory(10);
    const s = timedSession();
    h.reset(s);
    assert.equal(h.canUndo(), false);
    Editor.shiftAllTimings(s, 1);
    h.commit(s);
    Editor.shiftAllTimings(s, 1);
    h.commit(s);
    assert.equal(s.lines[0].words[0].start, 3.0);
    const back = h.undo();
    assert.equal(back.lines[0].words[0].start, 2.0);
    assert.equal(h.canRedo(), true);
    const fwd = h.redo();
    assert.equal(fwd.lines[0].words[0].start, 3.0);
    h.undo();
    Editor.shiftAllTimings(back, 5);
    h.commit(back);
    assert.equal(h.canRedo(), false);
    // Snapshots are clones: mutating a returned session never rewrites history.
    back.lines[0].words[0].start = 99;
    assert.notEqual(h.undo().lines[0].words[0].start, 99);
});

test('editor: restoreFromDraft returns timings to the draft but keeps editor text and tags', () => {
    const draft = timedSession();
    const s = Editor.cloneSession(draft);
    Editor.shiftAllTimings(s, 2);
    Editor.setSingerTag(s, 0, 'singer1');
    Editor.editLineText(s, 2, 'Second line fixed');
    Editor.restoreFromDraft(s, draft, 0);
    assert.equal(s.lines[0].words[0].start, 1.0);
    assert.equal(s.lines[2].words[0].start, 5.0);
    assert.equal(s.lines[0].singer, 'singer1');
    assert.equal(s.lines[2].text, 'Second line fixed');
    // From-line flavour: earlier lines keep their edits.
    Editor.shiftAllTimings(s, 2);
    Editor.restoreFromDraft(s, draft, 2);
    assert.equal(s.lines[0].words[0].start, 3.0);
    assert.equal(s.lines[2].words[0].start, 5.0);
});

test('editor: singer tags normalize, persist through a JSON round trip, and default to both', () => {
    const s = timedSession();
    assert.equal(Editor.singerTagOf(s.lines[0]), 'both');
    Editor.setSingerTag(s, 0, 'singer2');
    Editor.setSingerTag(s, 2, 'nonsense');
    assert.equal(s.lines[2].singer, 'both');
    const round = Editor.normalizeSession(JSON.parse(JSON.stringify(s)));
    assert.equal(round.lines[0].singer, 'singer2');
    assert.equal(round.lines[1].singer, 'both');
    assert.equal(Editor.setSingerTag(s, 99, 'singer1'), null);
});

test('editor: each singer gets a distinct CDG colour pair inside the 16-colour palette', () => {
    const pairs = ['both', 'singer1', 'singer2'].map((tag) => Editor.colourPairForTag(tag));
    const keys = pairs.map((p) => p.paletteUnswept + '/' + p.paletteSwept);
    assert.equal(new Set(keys).size, 3);
    for (const p of pairs) {
        assert.ok(p.paletteUnswept >= 0 && p.paletteUnswept <= 15);
        assert.ok(p.paletteSwept >= 0 && p.paletteSwept <= 15);
        assert.notEqual(p.unswept, p.swept);
    }
    // Untagged lines take the standard (both) pair.
    assert.deepEqual(Editor.colourPairForLine({ text: 'x', words: [] }), Editor.colourPairForTag('both'));
    assert.deepEqual(Editor.colourPairForLine({ text: 'x', singer: 'singer1', words: [] }), Editor.colourPairForTag('singer1'));
});

test('editor: count-in window defaults to ending where the next sung line begins, dashes in equal shares', () => {
    const s = timedSession();
    assert.equal(Editor.isCountInLine('- - -'), true);
    assert.equal(Editor.isCountInLine('Second line'), false);
    const win = Editor.countInWindow(s, 1);
    assert.equal(win.end, 5.0);
    assert.equal(win.start, 2.0); // previous line's end
    const markers = Editor.countInMarkers(s, 1);
    assert.deepEqual(markers.map((m) => m.at), [2.0, 3.0, 4.0]);
    // A non-count-in line has no window.
    assert.equal(Editor.countInWindow(s, 0), null);
});

test('editor: applyCountInDefaults stamps an untimed count-in line and leaves timed ones alone', () => {
    const s = timedSession();
    const changed = Editor.applyCountInDefaults(s);
    assert.equal(changed, 1);
    assert.deepEqual(s.lines[1].words.map((w) => [w.start, w.end]), [[2, 3], [3, 4], [4, 5]]);
    assert.equal(Editor.applyCountInDefaults(s), 0);
});

test('editor: addLineAbove inserts above any line, the first included, inheriting its singer tag', () => {
    const s = timedSession();
    Editor.setSingerTag(s, 0, 'singer1');
    const top = Editor.addLineAbove(s, 0, 'Intro line');
    assert.equal(top, 0);
    assert.equal(s.lines[0].text, 'Intro line');
    assert.equal(s.lines[0].singer, 'singer1');
    assert.equal(s.lines[1].text, 'FIRST LINE HERE');
    const mid = Editor.addLineAbove(s, 2, 'Above the count-in');
    assert.equal(mid, 2);
    assert.equal(s.lines[3].text, '- - -');
    assert.equal(Editor.addLineAbove(s, 99, 'Nope'), -1);
    // addLineBelow still lands under the invoked line.
    const below = Editor.addLineBelow(s, 0, 'Under the intro');
    assert.equal(below, 1);
    assert.equal(s.lines[1].text, 'Under the intro');
});

test('editor: moveLine swaps a line with its neighbour and is a no-op at the ends', () => {
    const s = timedSession();
    assert.equal(Editor.moveLine(s, 0, -1), false);
    assert.equal(s.lines[0].text, 'FIRST LINE HERE');
    assert.equal(Editor.moveLine(s, 0, 1), true);
    assert.equal(s.lines[0].text, '- - -');
    assert.equal(s.lines[1].text, 'FIRST LINE HERE');
    assert.equal(Editor.moveLine(s, 2, 1), false);
    assert.equal(s.lines[2].text, 'SECOND LINE');
    assert.equal(Editor.moveLine(s, 2, -1), true);
    assert.equal(s.lines[1].text, 'SECOND LINE');
    assert.equal(Editor.moveLine(s, 99, 1), false);
    assert.equal(Editor.moveLine(s, 0, 0), false);
});

test('editor: a count-in line added above or below arrives with every pip stamped, even and chained', () => {
    // Above the first sung line (starts 13.9): the window
    // runs one second per dash back from that start, the only
    // anchor countInWindow has at the top of the song.
    const s = Editor.normalizeSession({ lines: [
        { text: 'First sung line', words: [
            { text: 'First', start: 13.9, end: 14.4 },
            { text: 'sung', start: 14.4, end: 14.9 },
            { text: 'line', start: 14.9, end: 15.6 }
        ] }
    ] });
    const ni = Editor.addLineAbove(s, 0, '- - - -');
    assert.equal(ni, 0);
    assert.deepEqual(s.lines[0].words.map((w) => [w.start, w.end]), [[9.9, 10.9], [10.9, 11.9], [11.9, 12.9], [12.9, 13.9]]);
    // Below a timed line, between two timed lines: the
    // window is the gap, shared by dash.
    const s2 = timedSession();
    const nb = Editor.addLineBelow(s2, 0, '- -');
    assert.deepEqual(s2.lines[nb].words.map((w) => [w.start, w.end]), [[2, 3.5], [3.5, 5]]);
    // A lyric line added the same way is born real too
    // (v0.8.29): its words take chained equal shares of
    // its window — here [2, 3.2], the new line's
    // 2-of-5-words share of the 2..5 gap it splits with
    // the untimed count-in line after it.
    const s3 = timedSession();
    const nl = Editor.addLineBelow(s3, 0, 'Brand new');
    assert.deepEqual(s3.lines[nl].words.map((w) => [w.start, w.end]), [[2, 2.6], [2.6, 3.2]]);
});

test('editor: typing dashes into a fresh line stamps its pips; a timed line is never re-stamped', () => {
    const s = timedSession();
    const ni = Editor.addLineBelow(s, 0, '');
    Editor.editLineText(s, ni, '- - -');
    // The new line sits between line 0 (ends 2.0) and the
    // next sung line (starts 5.0): three pips share 2..5.
    assert.deepEqual(s.lines[ni].words.map((w) => [w.start, w.end]), [[2, 3], [3, 4], [4, 5]]);
    // Editing a TIMED count-in line's text keeps its stamps.
    const s2 = timedSession();
    Editor.applyCountInDefaults(s2);
    Editor.editLineText(s2, 1, '- - - -');
    assert.equal(s2.lines[1].words[0].start, 2);
    assert.equal(s2.lines[1].words[3].start, null);
});

function bruceCountInSession() {
    // Bruce's actual line (Dec 15, 2026), reduced to the
    // fixture the fix is measured against: 12 pips, the
    // first five unevenly timed (one zero-width), the rest
    // untimed, above a first sung line starting at 13.9.
    const s = Editor.normalizeSession({ lines: [
        { text: '- - - - - - - - - - - -', words: [] },
        { text: 'First sung line', words: [
            { text: 'First', start: 13.9, end: 14.4 },
            { text: 'sung', start: 14.4, end: 14.9 },
            { text: 'line', start: 14.9, end: 15.6 }
        ] }
    ] });
    const messy = [[0.78, 2.5], [2.5, 6.28], [6.28, 6.28], [6.28, 9.93], [9.93, 13.63]];
    messy.forEach(([a, b], i) => { s.lines[0].words[i].start = a; s.lines[0].words[i].end = b; });
    return s;
}

test('editor: spaceCountInEvenly repairs a hand-made count-in line end to end', () => {
    const s = bruceCountInSession();
    assert.equal(Editor.spaceCountInEvenly(s, 0, 216), true);
    const words = s.lines[0].words;
    assert.equal(words.length, 12);
    words.forEach((w, i) => {
        assert.notEqual(w.start, null, 'pip ' + i + ' is timed');
        assert.notEqual(w.end, null, 'pip ' + i + ' has an end');
        assert.ok(w.end > w.start, 'pip ' + i + ' is not zero-width');
        if (i > 0) assert.equal(w.start, words[i - 1].end, 'pip ' + i + ' chains to the previous pip');
        if (i > 0) assert.ok(w.start > words[i - 1].start, 'pip ' + i + ' start increases');
    });
    assert.equal(words[0].start, 0);
    assert.equal(words[11].end, 13.9);
    // Even shares: every pip spans the same width (to the
    // centisecond the stamps are rounded to).
    const widths = words.map((w) => Math.round((w.end - w.start) * 100));
    assert.ok(Math.max(...widths) - Math.min(...widths) <= 1, 'pip widths are even: ' + widths.join(','));
    // A lyric line refuses, and an unknown line refuses.
    assert.equal(Editor.spaceCountInEvenly(s, 1, 216), false);
    assert.equal(Editor.spaceCountInEvenly(s, 99, 216), false);
});

test('editor: moveCountInPip moves one pip start, clamped between its neighbours, chain intact', () => {
    const s = timedSession();
    Editor.applyCountInDefaults(s); // count-in words at [2,3] [3,4] [4,5]
    assert.equal(Editor.moveCountInPip(s, 1, 1, 3.6), 3.6);
    assert.deepEqual(s.lines[1].words.map((w) => [w.start, w.end]), [[2, 3.6], [3.6, 4], [4, 5]]);
    // Clamped at the next pip's start, then at the previous.
    assert.equal(Editor.moveCountInPip(s, 1, 1, 99), 4);
    assert.equal(Editor.moveCountInPip(s, 1, 1, -5), 2);
    assert.deepEqual(s.lines[1].words.map((w) => [w.start, w.end]), [[2, 2], [2, 4], [4, 5]]);
    // The last pip's end is free to stay; its start clamps
    // at the duration when one is given.
    assert.equal(Editor.moveCountInPip(s, 1, 2, 99, 20), 20);
    assert.equal(s.lines[1].words[2].start, 20);
    assert.equal(s.lines[1].words[1].end, 20);
    // Refusals: a lyric line, an untimed word, a bad index.
    assert.equal(Editor.moveCountInPip(s, 0, 0, 1), null);
    const s2 = timedSession();
    assert.equal(Editor.moveCountInPip(s2, 1, 0, 1), null);
    assert.equal(Editor.moveCountInPip(s, 99, 0, 1), null);
});

test('editor: line edits split, set start, edit text, add and delete', () => {
    const s = timedSession();
    assert.equal(Editor.splitLine(s, 0, 2), 1);
    assert.equal(s.lines[0].text, 'FIRST LINE');
    assert.equal(s.lines[1].text, 'HERE');
    assert.equal(s.lines[1].words[0].start, 1.65);
    Editor.setLineStart(s, 1, 3.5);
    assert.equal(s.lines[1].words[0].start, 3.5);
    Editor.editLineText(s, 0, 'First verse');
    assert.equal(s.lines[0].words[0].start, 1.0); // timing kept positionally
    assert.equal(s.lines[0].words[1].text, 'verse');
    const added = Editor.addLineBelow(s, 0, 'Brand new');
    assert.equal(s.lines[added].text, 'Brand new');
    // Born real (v0.8.29): equal shares of the window
    // between the line above (ends 1.6) and HERE (3.5).
    assert.deepEqual(s.lines[added].words.map((w) => [w.start, w.end]), [[1.6, 2.55], [2.55, 3.5]]);
    assert.equal(Editor.deleteLine(s, added), true);
    assert.equal(s.lines[1].text, 'HERE');
    Editor.clearTimings(s, 1);
    assert.equal(s.lines[0].words[0].start, 1.0);
    assert.equal(Editor.lineTiming(s, 1), null);
});

test('editor: reset line clears the line\'s timings only, words and text stay', () => {
    // Bruce, Dec 21, 2026: Reset line takes the line back
    // to NOTHING. It no longer restores what the sync
    // produced — restoring the draft is the toolbar
    // Restore's job, and restoreFromDraft keeps doing it
    // (covered by its own test above).
    const s = timedSession();
    assert.equal(Editor.clearLineTimings(s, 0), true);
    assert.equal(Editor.lineTiming(s, 0), null, 'the line has no timing left');
    assert.deepEqual(s.lines[0].words.map((w) => [w.text, w.start, w.end]),
        [['FIRST', null, null], ['LINE', null, null], ['HERE', null, null]],
        'every word is untimed and every word is still there');
    assert.equal(s.lines[0].text, 'FIRST LINE HERE', 'the line text is untouched');
    assert.equal(s.lines[2].words[0].start, 5.0, 'other lines keep their timings');
});

test('editor: reset all lines clears every line\'s timings, words and text stay', () => {
    const s = timedSession();
    Editor.clearTimings(s, 0);
    s.lines.forEach((line, li) => {
        assert.equal(Editor.lineTiming(s, li), null, 'line ' + li + ' is untimed');
        line.words.forEach((w) => assert.deepEqual([w.start, w.end], [null, null]));
    });
    assert.equal(s.lines[0].text, 'FIRST LINE HERE');
    assert.equal(s.lines[2].text, 'SECOND LINE');
    assert.equal(s.lines[0].words.length, 3, 'no words were removed');
});

test('editor: setLineStart on an untimed line births a span ending at the next line', () => {
    const s = timedSession();
    // Line 1 is the untimed count-in line; line 2 starts at 5.0.
    Editor.setLineStart(s, 1, 3.0);
    const t = Editor.lineTiming(s, 1);
    assert.equal(t.start, 3.0);
    assert.equal(t.end, 5.0, 'the fresh line ends where the next timed line begins, not on its own start');
});

test('editor: setLineStart on the last untimed line births the minimum span', () => {
    const s = Creator.createWordSession('Only line\nTrailing line');
    const norm = Editor.normalizeSession(s);
    Editor.setLineStart(norm, 1, 10.0);
    const t = Editor.lineTiming(norm, 1);
    assert.equal(t.start, 10.0);
    assert.equal(t.end, 12.0, 'nothing follows, so the line gets the 2 s minimum span');
});

test('editor: setLineStart never stomps a line that already has a real end', () => {
    const s = timedSession();
    Editor.setLineStart(s, 0, 2.0); // shift by +1: words keep their span
    const t = Editor.lineTiming(s, 0);
    assert.equal(t.start, 2.0);
    assert.equal(t.end, 3.0, 'the original 1.0 s span is preserved');
    // A deliberately short but real line (0.3 s) also keeps its end.
    const s2 = Creator.createWordSession('Short one\nNext line');
    const n2 = Editor.normalizeSession(s2);
    n2.lines[0].words[0].start = 1.0; n2.lines[0].words[0].end = 1.3;
    n2.lines[1].words[0].start = 4.0; n2.lines[1].words[0].end = 4.5;
    Editor.setLineStart(n2, 0, 1.5);
    assert.equal(Editor.lineTiming(n2, 0).end, 1.8, 'short-but-real end shifts with the line, not extended');
});

test('editor: setLineStart rescues a timed sliver (end on its start)', () => {
    const s = Creator.createWordSession('Sliver line\nNext line');
    const n = Editor.normalizeSession(s);
    n.lines[0].words[0].start = 2.0; n.lines[0].words[0].end = 2.0;
    n.lines[1].words[0].start = 6.0; n.lines[1].words[0].end = 6.5;
    Editor.setLineStart(n, 0, 2.5);
    const t = Editor.lineTiming(n, 0);
    assert.equal(t.start, 2.5);
    assert.equal(t.end, 6.0, 'the sliver is extended to the next line start');
});

function evenLineSession() {
    // Three 0.4 s words back to back, span 2.0..3.2 — clean
    // numbers for proportional assertions.
    const s = Creator.createWordSession('One two three');
    const n = Editor.normalizeSession(s);
    n.lines[0].words[0].start = 2.0; n.lines[0].words[0].end = 2.4;
    n.lines[0].words[1].start = 2.4; n.lines[0].words[1].end = 2.8;
    n.lines[0].words[2].start = 2.8; n.lines[0].words[2].end = 3.2;
    return n;
}

test('editor: fitLineEnd re-tiles the line\'s words into equal shares of the new span', () => {
    // Bruce, Dec 21, 2026: sizing a line must change the
    // words' borders to EQUALLY fit the new span. The old
    // proportional scaler kept an uneven line's words uneven
    // (durations [0.3, 0.25, 0.35] would have stayed in
    // proportion); the fit replaces them with equal shares.
    const s = timedSession();
    // Line 0 spans 1.0..2.0: words [1.0,1.3] [1.35,1.6] [1.65,2.0].
    const applied = Editor.fitLineEnd(s, 0, 4.0);
    assert.equal(applied, 4.0);
    assert.deepEqual(s.lines[0].words.map((w) => [w.start, w.end]),
        [[1.0, 2.0], [2.0, 3.0], [3.0, 4.0]],
        'every word takes an equal third of the new span, chained end to start');
    assert.equal(s.lines[2].words[0].start, 5.0, 'other lines are untouched');
});

test('editor: fitLineEnd shrinks the line into equal shares too', () => {
    const s = evenLineSession();
    const applied = Editor.fitLineEnd(s, 0, 2.6);
    assert.equal(applied, 2.6);
    assert.deepEqual(s.lines[0].words.map((w) => [w.start, w.end]),
        [[2.0, 2.2], [2.2, 2.4], [2.4, 2.6]],
        'the whole span re-tiles, not just the last word\'s end');
});

test('editor: fitLineEnd clamps the shrink at the per-word floor', () => {
    const s = evenLineSession();
    // Three timed words at the 0.15 s floor each: the span
    // can go no lower than 0.45 s, however far the drag
    // travels, so every equal share stays grabbable.
    const applied = Editor.fitLineEnd(s, 0, 2.1);
    assert.equal(applied, 2.45);
    assert.deepEqual(s.lines[0].words.map((w) => [w.start, w.end]),
        [[2.0, 2.15], [2.15, 2.3], [2.3, 2.45]],
        'every word keeps an equal 0.15 s share at the floor');
});

test('editor: fitLineEnd leaves untimed words untimed and refuses an untimed line', () => {
    const s = Creator.createWordSession('One two three');
    const n = Editor.normalizeSession(s);
    n.lines[0].words[0].start = 2.0; n.lines[0].words[0].end = 2.4;
    n.lines[0].words[2].start = 2.8; n.lines[0].words[2].end = 3.2;
    const applied = Editor.fitLineEnd(n, 0, 4.4);
    assert.equal(applied, 4.4);
    assert.deepEqual(n.lines[0].words.map((w) => [w.start, w.end]),
        [[2.0, 3.2], [null, null], [3.2, 4.4]],
        'the two timed words split the new span evenly; the untimed word is not stamped');
    const s2 = timedSession();
    assert.equal(Editor.fitLineEnd(s2, 1, 9.0), null, 'the untimed count-in line has nothing to fit');
    assert.equal(s2.lines[1].words[0].start, null);
});

test('editor: fitLineStart re-tiles from the new start with the end anchored', () => {
    const s = evenLineSession();
    // Line spans 2.0..3.2; fitting from 1.0 leaves the end
    // at 3.2 and shares the 2.2 s span three equal ways.
    const applied = Editor.fitLineStart(s, 0, 1.0);
    assert.equal(applied, 1.0);
    assert.deepEqual(s.lines[0].words.map((w) => [w.start, w.end]),
        [[1.0, 1.73], [1.73, 2.47], [2.47, 3.2]],
        'equal shares chained from the new start up to the anchored end');
    assert.equal(Editor.lineTiming(s, 0).end, 3.2, 'the end never moved');
});

test('editor: fitLineStart clamps at zero and at the per-word floor', () => {
    const s = evenLineSession();
    const applied = Editor.fitLineStart(s, 0, 3.1);
    assert.equal(applied, 2.75, 'the start can come no closer than 3 x 0.15 s to the end');
    assert.deepEqual(s.lines[0].words.map((w) => [w.start, w.end]),
        [[2.75, 2.9], [2.9, 3.05], [3.05, 3.2]]);
    const s2 = evenLineSession();
    assert.equal(Editor.fitLineStart(s2, 0, -5), 0, 'the start clamps at zero');
    assert.equal(Editor.lineTiming(s2, 0).end, 3.2);
});

test('editor: fitting a count-in line re-stamps its pips across the new span', () => {
    const s = timedSession();
    // Time the count-in line unevenly by hand first.
    s.lines[1].words[0].start = 3.0; s.lines[1].words[0].end = 3.1;
    s.lines[1].words[1].start = 3.9; s.lines[1].words[1].end = 4.0;
    s.lines[1].words[2].start = 4.0; s.lines[1].words[2].end = 4.05;
    const applied = Editor.fitLineEnd(s, 1, 4.5);
    assert.equal(applied, 4.5);
    assert.deepEqual(s.lines[1].words.map((w) => [w.start, w.end]),
        [[3.0, 3.5], [3.5, 4.0], [4.0, 4.5]],
        'three dashes share the fitted span evenly, chained');
});

test('editor: zoomPxPerSec maps the slider percent onto the opening fit zoom', () => {
    // Bruce, Dec 10, 2026: the zoom bar's left is 100% (the
    // pxPerSec the editor opens with) and its right is the
    // Max zoom setting, 800% by default (exactly eight times
    // the fit zoom; the hardcoded cap went 200% to 300%,
    // then to 500%, then to 800% as he used the bar, one
    // release per step, before the cap became a setting) —
    // not the old linear 4..3000 px/s. Called with no
    // setting, the mapping is the default behaviour.
    assert.equal(Editor.ZOOM_MIN_PERCENT, 100);
    assert.equal(Editor.ZOOM_MAX_PERCENT, 800);
    assert.equal(Editor.zoomPxPerSec(40, 100), 40, '100% is the fit zoom itself');
    assert.equal(Editor.zoomPxPerSec(40, 200), 80, '200% is exactly twice the fit zoom');
    assert.equal(Editor.zoomPxPerSec(40, 300), 120, '300% is exactly three times the fit zoom');
    assert.equal(Editor.zoomPxPerSec(40, 500), 200, '500% is exactly five times the fit zoom');
    assert.equal(Editor.zoomPxPerSec(40, 800), 320, '800% is exactly eight times the fit zoom');
    assert.equal(Editor.zoomPxPerSec(40, 900), 320, 'a percent past the right end clamps at the default 800%');
    assert.equal(Editor.zoomPxPerSec(40, 20), 40, 'a percent below the left end clamps at 100%');
    assert.equal(Editor.zoomPxPerSec(0, 150), 0, 'an unusable base yields 0, not NaN');
    assert.equal(Editor.zoomPxPerSec(40, NaN), 40, 'an unusable percent falls back to 100%');
});

test('editor: the Max zoom setting re-bounds the slider mapping', () => {
    // The setting (the field beside the slider) is bounded
    // to [200, 2000] and defaults to 800; zoomPxPerSec takes
    // it as the effective cap.
    assert.equal(Editor.ZOOM_SETTING_MIN_PERCENT, 200);
    assert.equal(Editor.ZOOM_SETTING_MAX_PERCENT, 2000);
    assert.equal(Editor.clampZoomMaxPercent(800), 800, 'the default passes through');
    assert.equal(Editor.clampZoomMaxPercent(1200), 1200, 'a setting inside the bounds passes through');
    assert.equal(Editor.clampZoomMaxPercent(100), 200, 'a setting below the floor clamps up to 200%');
    assert.equal(Editor.clampZoomMaxPercent(5000), 2000, 'a setting above the ceiling clamps down to 2000%');
    assert.equal(Editor.clampZoomMaxPercent(NaN), 800, 'an unusable setting falls back to the 800% default');
    assert.equal(Editor.zoomPxPerSec(40, 1200, 1200), 480, 'a 1200% setting permits 1200%');
    assert.equal(Editor.zoomPxPerSec(40, 1300, 1200), 480, 'a percent past a 1200% setting clamps at 1200%');
    assert.equal(Editor.zoomPxPerSec(40, 900, 300), 120, 'lowering the max to 300% re-bounds a 900% zoom');
    assert.equal(Editor.zoomPxPerSec(40, 5000, 99999), 800, 'an out-of-range setting clamps to 2000% before it caps');
    assert.equal(Editor.zoomPxPerSec(40, 900, NaN), 320, 'an unusable setting falls back to the 800% default cap');
});

test('editor: peaksFromSamples reduces to per-bucket min/max', () => {
    const samples = new Float32Array([0, 0.5, -0.5, 1, 0, -1, 0.25, -0.25]);
    const peaks = Editor.peaksFromSamples(samples, 2);
    assert.deepEqual(peaks, [{ min: -0.5, max: 1 }, { min: -1, max: 0.25 }]);
    assert.deepEqual(Editor.peaksFromSamples([], 3), [{ min: 0, max: 0 }, { min: 0, max: 0 }, { min: 0, max: 0 }]);
});

test('editor: blocksForSession emits word blocks and line blocks, skipping untimed', () => {
    const s = timedSession();
    Editor.applyCountInDefaults(s);
    const words = Editor.blocksForSession(s, 'words');
    assert.equal(words.length, 8); // 3 + 3 count-in dashes + 2
    assert.equal(words[0].text, 'FIRST');
    const lines = Editor.blocksForSession(s, 'lines');
    assert.equal(lines.length, 3);
    assert.deepEqual([lines[1].start, lines[1].end, lines[1].countIn], [2, 5, true]);
});

test('editor: dashCount counts dash characters, not words (1 pip = "-")', () => {
    // Bruce's rule, Dec 9, 2026: 'make 1 pip equal to "-" not
    // "----"'. However the dashes are grouped into words, the
    // pip count is the character count.
    assert.equal(Editor.dashCount({ text: '-', words: [{ text: '-' }] }), 1);
    assert.equal(Editor.dashCount({ text: '----', words: [{ text: '----' }] }), 4);
    assert.equal(Editor.dashCount({ text: '---- ----', words: [{ text: '----' }, { text: '----' }] }), 8);
    assert.equal(Editor.dashCount({ text: '- - - -', words: [{ text: '-' }, { text: '-' }, { text: '-' }, { text: '-' }] }), 4);
    assert.equal(Editor.dashCount({ text: '-- --', words: [{ text: '--' }, { text: '--' }] }), 4);
    assert.equal(Editor.dashCount(null), 0);
});

test('editor: a "----" count-in line lights four pips across its window', () => {
    const s = Creator.createWordSession('First line\n----\nSecond line');
    const n = Editor.normalizeSession(s);
    n.lines[0].words[0].start = 0; n.lines[0].words[0].end = 2;
    n.lines[2].words[0].start = 6; n.lines[2].words[0].end = 7;
    const markers = Editor.countInMarkers(n, 1);
    assert.deepEqual(markers.map((m) => m.at), [2, 3, 4, 5]);
    // And its default stamp covers the whole window with the
    // single four-dash word (four pips' worth), not a quarter.
    Editor.applyCountInDefaults(n);
    assert.deepEqual(n.lines[1].words.map((w) => [w.start, w.end]), [[2, 6]]);
});

test('editor: displayBlocksForSession represents every word; untimed words are placeholders in the line window', () => {
    const s = Creator.createWordSession('Alpha one two\nBravo three four five\nCharlie six');
    const n = Editor.normalizeSession(s);
    // Line 0: only the first word is timed (the classic
    // extraction-draft shape that showed just one block).
    n.lines[0].words[0].start = 10; n.lines[0].words[0].end = 10.4;
    // Line 1: wholly untimed. Line 2: timed.
    n.lines[2].words[0].start = 20; n.lines[2].words[0].end = 20.5;
    n.lines[2].words[1].start = 20.6; n.lines[2].words[1].end = 21;
    const blocks = Editor.displayBlocksForSession(n, 'words', 30);
    assert.equal(blocks.length, 9, 'every word of every line has a block');
    const byLine = (li) => blocks.filter((b) => b.line === li);
    // Line 0's tail (the timed word plus its untimed
    // followers) tiles the line's own span [10, 10.4] in
    // equal shares (v0.8.26): the timed word keeps its real
    // start, drawn one share wide, and the followers are
    // placeholders inside the span — never spread past the
    // line's end toward the next line.
    assert.equal(byLine(0)[0].placeholder, false);
    assert.equal(byLine(0)[0].start, 10);
    assert.ok(byLine(0).every((b) => b.start >= 10 && b.end <= 10.4),
        'every line 0 block lies inside the line span');
    assert.ok(byLine(0).slice(1).every((b) => b.placeholder === true));
    const shares0 = byLine(0).map((b) => Math.round((b.end - b.start) * 100));
    assert.ok(Math.max(...shares0) - Math.min(...shares0) <= 1,
        'line 0 shares are equal to the centisecond: ' + shares0.join(','));
    // The wholly untimed line's placeholders fill the gap
    // between the timed lines around it, in order.
    const l1 = byLine(1);
    assert.ok(l1.every((b) => b.placeholder === true));
    assert.ok(l1[0].start >= 10.4 && l1[l1.length - 1].end <= 20);
    for (let i = 1; i < l1.length; i++) assert.ok(l1[i].start >= l1[i - 1].start);
    // Timed words are never placeholders.
    assert.ok(byLine(2).every((b) => b.placeholder === false));
    // blocksForSession itself is unchanged: timed words only.
    assert.equal(Editor.blocksForSession(n, 'words').length, 3);
    // Lines mode delegates unchanged.
    assert.deepEqual(Editor.displayBlocksForSession(n, 'lines', 30), Editor.blocksForSession(n, 'lines'));
});

test('editor: Words mode tiles a stretched-first-word line inside its own block (You Will Be Found shape)', () => {
    // Regression, Dec 21, 2026 (Bruce, flipping between
    // Lines and Words on job cj-mxwdnzuy-a702ee): the
    // extraction left most lines with only the first word
    // timed and its end stretched across the whole line.
    // Lines mode drew the line block correctly; Words mode
    // drew that word as one giant block and spread the
    // untimed followers past the line's end, into the gap
    // before the next line — "all messed up and not in the
    // Lines block".
    const s = Creator.createWordSession(
        'HAVE YOU EVER FELT LIKE NOBODY WAS THERE?\n' +
        'WELL, LET THAT LONELY FEELING WASH AWAY\n' +
        'MAYBE THERE IS A REASON');
    const n = Editor.normalizeSession(s);
    n.lines[0].words.forEach((w, i) => { w.start = 20 + i; w.end = 21 + i; });
    // The real line 5 timings from the job.
    n.lines[1].words[0].start = 28.8; n.lines[1].words[0].end = 33.42;
    n.lines[2].words[0].start = 35.5; n.lines[2].words[0].end = 36;
    const blocks = Editor.displayBlocksForSession(n, 'words', 224);
    const line = blocks.filter((b) => b.line === 1);
    assert.equal(line.length, 7, 'every word of the line has a block');
    // The Lines-mode block for the same line, for comparison.
    assert.deepEqual(Editor.lineTiming(n, 1), { start: 28.8, end: 33.42 });
    assert.ok(line.every((b) => b.start >= 28.8 && b.end <= 33.42),
        'every word block lies within the Lines block [28.8, 33.42]: ' +
        line.map((b) => b.text + ' ' + b.start + '-' + b.end).join(' | '));
    // Equal shares: the timed word keeps its real start and
    // one share; the followers tile the rest.
    assert.equal(line[0].placeholder, false);
    assert.equal(line[0].start, 28.8);
    assert.ok(line.slice(1).every((b) => b.placeholder === true));
    const shares = line.map((b) => Math.round((b.end - b.start) * 100));
    assert.ok(Math.max(...shares) - Math.min(...shares) <= 1,
        'shares are equal to the centisecond: ' + shares.join(','));
    // The stored timings are untouched (display-only fix).
    assert.equal(n.lines[1].words[0].end, 33.42);
    assert.equal(n.lines[1].words[1].start, null);
    // placeholderPositions stays exactly consistent with
    // what is drawn (the word-drag border rule consumes it).
    const positions = Editor.placeholderPositions(n, 224);
    for (const b of line) {
        if (!b.placeholder) continue;
        assert.deepEqual(positions[1][b.word], { start: b.start, end: b.end },
            'placeholder position for ' + b.text + ' matches its drawn block');
    }
});

test('editor: Words mode gives an untimed run caught between overlapping timed words blocks inside the line', () => {
    // Sibling case in the same code: ONE's end (12.5) is at
    // or past THREE's start (12.0), so the old gap spread
    // had nowhere to go and TWO got no block at all.
    const s = Creator.createWordSession('ONE TWO THREE');
    const n = Editor.normalizeSession(s);
    n.lines[0].words[0].start = 10; n.lines[0].words[0].end = 12.5;
    n.lines[0].words[2].start = 12; n.lines[0].words[2].end = 13;
    const blocks = Editor.displayBlocksForSession(n, 'words', 30);
    assert.equal(blocks.length, 3, 'every word has a block, TWO included');
    const byWord = (wi) => blocks.find((b) => b.word === wi);
    // ONE and TWO tile the segment [10, 12] in equal shares;
    // THREE keeps its real block.
    assert.deepEqual([byWord(0).start, byWord(0).end], [10, 11]);
    assert.deepEqual([byWord(1).start, byWord(1).end], [11, 12]);
    assert.equal(byWord(1).placeholder, true);
    assert.deepEqual([byWord(2).start, byWord(2).end], [12, 13]);
    assert.ok(blocks.every((b) => b.start >= 10 && b.end <= 13),
        'every block lies within the line span [10, 13]');
    const positions = Editor.placeholderPositions(n, 30);
    assert.deepEqual(positions[0][1], { start: 11, end: 12 });
});

test('editor: stampTilingGroup reconciles the WELL, line at grab time, and the drag that wrecked it now behaves', () => {
    // Regression, Dec 21, 2026 (Bruce, live-checking
    // v0.8.26): the tiling fix drew WELL, one share wide
    // (28.8 to 29.46) but its stored end stayed 33.42, so
    // the first end-edge drag clamped the stored end down
    // to LET's drawn start, the line's window collapsed to
    // the first share, and the commit saved all seven words
    // crushed into 0.66s. The grab-time stamp reconciles
    // the whole tiling group to what is drawn, first.
    const s = Creator.createWordSession(
        'HAVE YOU EVER FELT LIKE NOBODY WAS THERE?\n' +
        'WELL, LET THAT LONELY FEELING WASH AWAY\n' +
        'MAYBE THERE IS A REASON');
    const n = Editor.normalizeSession(s);
    n.lines[0].words.forEach((w, i) => { w.start = 20 + i; w.end = 21 + i; });
    n.lines[1].words[0].start = 28.8; n.lines[1].words[0].end = 33.42;
    n.lines[2].words[0].start = 35.5; n.lines[2].words[0].end = 36;
    // Before any grab, the stored timings are the raw
    // extraction shape: only WELL, timed, stretched.
    assert.equal(Editor.stampTilingGroup(n, 1, 0, 224), 7, 'the whole group stamps');
    const words = n.lines[1].words;
    assert.ok(words.every((w) => w.start !== null && w.end !== null), 'every word of the line is now timed');
    assert.equal(words[0].start, 28.8);
    assert.equal(words[6].end, 33.42, 'AWAY still ends the line where the line always ended');
    assert.deepEqual(Editor.lineTiming(n, 1), { start: 28.8, end: 33.42 },
        'the line span is identical before and after the stamp');
    for (let i = 1; i < words.length; i++) assert.equal(words[i].start, words[i - 1].end, 'shares chain end to start');
    const shares = words.map((w) => Math.round((w.end - w.start) * 100));
    assert.ok(Math.max(...shares) - Math.min(...shares) <= 1,
        'shares are equal to the centisecond: ' + shares.join(','));
    // No placeholders remain on the line, so the border
    // snapshot the page takes after the stamp is empty for
    // it and the drag runs on real timings alone.
    assert.equal(Editor.placeholderPositions(n, 224)[1], undefined);
    // The drag that used to wreck the line: end edge of
    // WELL, toward 29.6. It clamps at LET's now-real start
    // (29.46) instead of snapping the stored end down from
    // 33.42, and the line keeps its span.
    const end = Creator.moveWordEdge(n, 1, 0, 'end', 29.6, Editor.placeholderPositions(n, 224));
    assert.equal(end, 29.46);
    assert.equal(n.lines[1].words[0].end, 29.46);
    assert.equal(n.lines[1].words[6].end, 33.42);
    assert.deepEqual(Editor.lineTiming(n, 1), { start: 28.8, end: 33.42 });
    // A second grab on the reconciled line is a no-op:
    // drawn and stored now agree everywhere on it.
    assert.equal(Editor.stampTilingGroup(n, 1, 3, 224), 0);
});

test('editor: stampTilingGroup stamps the whole group whichever member is grabbed', () => {
    const s = Creator.createWordSession('WELL, LET THAT LONELY FEELING WASH AWAY\nNEXT LINE HERE');
    const n = Editor.normalizeSession(s);
    n.lines[0].words[0].start = 28.8; n.lines[0].words[0].end = 33.42;
    n.lines[1].words[0].start = 35.5; n.lines[1].words[0].end = 36;
    // Grabbing a middle follower (FEELING, word 4) stamps
    // the same seven words to the same tiling.
    assert.equal(Editor.stampTilingGroup(n, 0, 4, 224), 7);
    assert.deepEqual(n.lines[0].words.map((w) => [w.start, w.end]),
        [[28.8, 29.46], [29.46, 30.12], [30.12, 30.78], [30.78, 31.44], [31.44, 32.1], [32.1, 32.76], [32.76, 33.42]]);
});

test('editor: stampTilingGroup reconciles a tiled middle-gap group', () => {
    // The v0.8.26 sibling shape: ONE's stored end (12.5)
    // reaches past THREE's start (12), so ONE and TWO tile
    // the segment [10, 12] on screen while ONE's stored
    // span says 10 to 12.5.
    const s = Creator.createWordSession('ONE TWO THREE');
    const n = Editor.normalizeSession(s);
    n.lines[0].words[0].start = 10; n.lines[0].words[0].end = 12.5;
    n.lines[0].words[2].start = 12; n.lines[0].words[2].end = 13;
    assert.equal(Editor.stampTilingGroup(n, 0, 0, 30), 2, 'ONE and TWO stamp; THREE was already real');
    assert.deepEqual(n.lines[0].words.map((w) => [w.start, w.end]), [[10, 11], [11, 12], [12, 13]]);
    assert.deepEqual(Editor.lineTiming(n, 0), { start: 10, end: 13 }, 'the line span is preserved');
    // And the group behaves under a drag afterwards: ONE's
    // end clamps at TWO's real start, not at its old span.
    const end = Creator.moveWordEdge(n, 0, 0, 'end', 11.4, Editor.placeholderPositions(n, 30));
    assert.equal(end, 11);
    assert.equal(n.lines[0].words[2].end, 13);
});

test('editor: stampTilingGroup writes nothing where drawn and stored already agree', () => {
    // A fully timed line: no group, no writes, whichever
    // word is grabbed.
    const s = Creator.createWordSession('FULLY TIMED LINE HERE');
    const n = Editor.normalizeSession(s);
    n.lines[0].words.forEach((w, i) => { w.start = 5 + i * 1.3; w.end = 6 + i * 1.3; });
    const before = JSON.stringify(n);
    for (let wi = 0; wi < 4; wi++) assert.equal(Editor.stampTilingGroup(n, 0, wi, 30), 0);
    assert.equal(JSON.stringify(n), before, 'the session is byte-identical after the grabs');
    // A timed word whose followers spread across a REAL gap
    // is drawn at its stored span, so it is not a tiling
    // group either — and neither is its follower: the
    // follower keeps the page's single-word stamp, so the
    // helper leaves it untimed.
    const s2 = Creator.createWordSession('AAA BBB CCC');
    const n2 = Editor.normalizeSession(s2);
    n2.lines[0].words[0].start = 10; n2.lines[0].words[0].end = 11;
    n2.lines[0].words[2].start = 13; n2.lines[0].words[2].end = 14;
    assert.equal(Editor.stampTilingGroup(n2, 0, 0, 30), 0);
    assert.equal(Editor.stampTilingGroup(n2, 0, 1, 30), 0);
    assert.equal(n2.lines[0].words[1].start, null, 'the gap follower is still untimed after the helper');
    // Count-in lines are excluded outright: pips have their
    // own drag path and the helper never touches them.
    const s3 = Creator.createWordSession('- - - -\nLYRIC LINE HERE');
    const n3 = Editor.normalizeSession(s3);
    n3.lines[1].words[0].start = 10; n3.lines[1].words[0].end = 11;
    assert.equal(Editor.stampTilingGroup(n3, 0, 0, 30), 0);
    assert.ok(n3.lines[0].words.every((w) => w.start === null), 'the pips stay untimed');
});

test('editor: retileLineWords gives the line-44 pattern real equal shares on first grab', () => {
    // Regression, Dec 21, 2026 (Bruce, on the "You Will Be
    // Found" job cj-mxwdnzuy-a702ee): line 44, YOU ARE NOT
    // ALONE, carries exactly one timed word — NOT, a 0.03s
    // stamp in the middle of the line (178.67 to 178.70) —
    // with YOU and ARE untimed before it and ALONE untimed
    // after. It belongs to no tiling group (the leading
    // words precede the line's span; the timed word heads
    // no group), so stampTilingGroup returns 0 and the
    // words stay blank estimates in a 178.61 to 178.70
    // sliver. Bruce's rule: the timestamps come from the
    // equal distribution rule, determined by the line
    // block. The first grab re-tiles the whole line.
    const s = Creator.createWordSession('YOU ARE NOT ALONE\nEVEN WHEN YOU ARE NOT ALONE');
    const n = Editor.normalizeSession(s);
    n.lines[0].words[2].start = 178.67; n.lines[0].words[2].end = 178.7;
    n.lines[1].words.forEach((w, i) => { w.start = 185 + i; w.end = 186 + i; });
    // The drawn window the re-tile must respect: the
    // leading words reach back from NOT's start by the
    // line's average timed span, 178.61 to 178.70.
    const drawn = Editor.displayBlocksForSession(n, 'words', 224).filter((b) => b.line === 0);
    assert.deepEqual(drawn.map((b) => [b.start, b.end]),
        [[178.61, 178.64], [178.64, 178.67], [178.67, 178.69], [178.69, 178.7]]);
    assert.equal(Editor.stampTilingGroup(n, 0, 0, 224), 0, 'the group stamp owns nothing here');
    assert.equal(Editor.retileLineWords(n, 0, 224), 4, 'all four words are stamped');
    const words = n.lines[0].words;
    assert.deepEqual(words.map((w) => [w.start, w.end]),
        [[178.61, 178.63], [178.63, 178.66], [178.66, 178.68], [178.68, 178.7]],
        'chained equal shares across the drawn window');
    assert.deepEqual(Editor.lineTiming(n, 0), { start: 178.61, end: 178.7 },
        'the line span is the drawn window, unchanged');
    const shares = words.map((w) => Math.round((w.end - w.start) * 100));
    assert.ok(Math.max(...shares) - Math.min(...shares) <= 1,
        'shares are equal to the centisecond: ' + shares.join(','));
    // Drawn and stored now agree: the display draws the
    // real words, no placeholders remain on the line.
    const after = Editor.displayBlocksForSession(n, 'words', 224).filter((b) => b.line === 0);
    assert.ok(after.every((b) => !b.placeholder));
    assert.deepEqual(after.map((b) => [b.start, b.end]), words.map((w) => [w.start, w.end]));
    assert.equal(Editor.placeholderPositions(n, 224)[0], undefined);
    // A subsequent edge drag behaves like a normal word
    // drag: NOT's end toward 178.69 clamps at ALONE's now
    // real start (178.68) instead of the old sliver math.
    const end = Creator.moveWordEdge(n, 0, 2, 'end', 178.69, Editor.placeholderPositions(n, 224));
    assert.equal(end, 178.68);
    assert.deepEqual(Editor.lineTiming(n, 0), { start: 178.61, end: 178.7 });
    // And a second grab writes nothing: the line is fully
    // timed now, out of the re-tile's scope.
    const before = JSON.stringify(n);
    assert.equal(Editor.retileLineWords(n, 0, 224), 0);
    assert.equal(JSON.stringify(n), before);
});

test('editor: retileLineWords reproduces the v0.8.27 tiling on the stretched-head line', () => {
    // The WELL, pattern (one timed word stretched across
    // the line, followers untimed) qualifies for the
    // whole-line re-tile too, and must land on exactly the
    // tiling stampTilingGroup produced in v0.8.27.
    const build = () => {
        const s = Creator.createWordSession(
            'HAVE YOU EVER FELT LIKE NOBODY WAS THERE?\n' +
            'WELL, LET THAT LONELY FEELING WASH AWAY\n' +
            'MAYBE THERE IS A REASON');
        const n = Editor.normalizeSession(s);
        n.lines[0].words.forEach((w, i) => { w.start = 20 + i; w.end = 21 + i; });
        n.lines[1].words[0].start = 28.8; n.lines[1].words[0].end = 33.42;
        n.lines[2].words[0].start = 35.5; n.lines[2].words[0].end = 36;
        return n;
    };
    const viaGroup = build();
    assert.equal(Editor.stampTilingGroup(viaGroup, 1, 0, 224), 7);
    const viaRetile = build();
    assert.equal(Editor.retileLineWords(viaRetile, 1, 224), 7, 'the whole line re-tiles');
    assert.deepEqual(viaRetile.lines[1].words, viaGroup.lines[1].words,
        'the re-tile lands on the same seven chained shares as the group stamp');
    assert.deepEqual(viaRetile.lines[1].words.map((w) => [w.start, w.end]),
        [[28.8, 29.46], [29.46, 30.12], [30.12, 30.78], [30.78, 31.44], [31.44, 32.1], [32.1, 32.76], [32.76, 33.42]]);
    assert.deepEqual(Editor.lineTiming(viaRetile, 1), { start: 28.8, end: 33.42 },
        'the line span is identical before and after');
});

test('editor: retileLineWords stamps a wholly untimed line across its estimated window', () => {
    // A line with no timed word at all: its window is its
    // share of the gap between the timed lines around it
    // (here the whole gap, 14 to 20), and the first grab
    // makes that estimate real in equal shares.
    const s = Creator.createWordSession('FIRST LINE IS TIMED\nBRAND NEW LINE HERE\nSECOND LINE IS TIMED');
    const n = Editor.normalizeSession(s);
    n.lines[0].words.forEach((w, i) => { w.start = 10 + i; w.end = 11 + i; });
    n.lines[2].words.forEach((w, i) => { w.start = 20 + i; w.end = 21 + i; });
    assert.equal(Editor.retileLineWords(n, 1, 224), 4);
    assert.deepEqual(n.lines[1].words.map((w) => [w.start, w.end]),
        [[14, 15.5], [15.5, 17], [17, 18.5], [18.5, 20]]);
    assert.deepEqual(Editor.lineTiming(n, 1), { start: 14, end: 20 });
});

test('editor: retileLineWords never touches a line with two or more timed words', () => {
    // The hard scope rule: three properly hand-timed words
    // (uneven, deliberate) plus two untimed followers. The
    // re-tile must write nothing — the hand timings are
    // Bruce's — while the v0.8.27 group stamp keeps owning
    // the tail exactly as before.
    const s = Creator.createWordSession('AAA BBB CCC DDD EEE');
    const n = Editor.normalizeSession(s);
    n.lines[0].words[0].start = 10; n.lines[0].words[0].end = 10.4;
    n.lines[0].words[1].start = 10.4; n.lines[0].words[1].end = 11.9;
    n.lines[0].words[2].start = 12.5; n.lines[0].words[2].end = 13;
    const before = JSON.stringify(n);
    assert.equal(Editor.retileLineWords(n, 0, 30), 0);
    assert.equal(JSON.stringify(n), before, 'the session is byte-identical after the re-tile attempt');
    assert.equal(Editor.stampTilingGroup(n, 0, 4, 30), 3,
        'the group stamp still reconciles the tail for this line');
    assert.deepEqual(n.lines[0].words.slice(0, 3).map((w) => [w.start, w.end]),
        [[10, 10.4], [10.4, 11.9], [12.5, 12.67]],
        'the hand-timed words kept their starts; only the group head\'s drawn share moved its end');
});

test('editor: retileLineWords writes nothing on fully timed and count-in lines', () => {
    // Fully timed, uneven on purpose: nothing to re-tile.
    const s = Creator.createWordSession('FULLY TIMED LINE HERE');
    const n = Editor.normalizeSession(s);
    n.lines[0].words.forEach((w, i) => { w.start = 5 + i * 1.3; w.end = 6 + i * 1.3; });
    const before = JSON.stringify(n);
    assert.equal(Editor.retileLineWords(n, 0, 30), 0);
    assert.equal(JSON.stringify(n), before, 'byte-identical after the grab');
    // One word, timed, alone in its line: the re-tile
    // across its own span is the identity.
    const s1 = Creator.createWordSession('SOLO\nNEXT LINE HERE');
    const n1 = Editor.normalizeSession(s1);
    n1.lines[0].words[0].start = 7; n1.lines[0].words[0].end = 8.25;
    n1.lines[1].words[0].start = 10; n1.lines[1].words[0].end = 11;
    const before1 = JSON.stringify(n1);
    assert.equal(Editor.retileLineWords(n1, 0, 30), 0);
    assert.equal(JSON.stringify(n1), before1);
    // Count-in lines are excluded outright, timed pip or
    // not: their stamp and drag paths are their own.
    const s2 = Creator.createWordSession('- - - -\nLYRIC LINE HERE');
    const n2 = Editor.normalizeSession(s2);
    n2.lines[1].words[0].start = 10; n2.lines[1].words[0].end = 11;
    assert.equal(Editor.retileLineWords(n2, 0, 30), 0);
    assert.ok(n2.lines[0].words.every((w) => w.start === null), 'the pips stay untimed');
    n2.lines[0].words[1].start = 3; n2.lines[0].words[1].end = 4;
    assert.equal(Editor.retileLineWords(n2, 0, 30), 0, 'even a single timed pip keeps the line excluded');
});

test('editor: lines added through the add flows are born real', () => {
    // Bruce, Dec 21, 2026: lines he added in the Sync
    // Editor arrived with blank word borders and messed
    // with the editing. A line created through the add
    // flow now carries real equal-share timings from
    // creation, across the window its position gives it
    // (the gap between the timed lines around it).
    const build = () => {
        const s = Creator.createWordSession('FIRST LINE IS TIMED\nSECOND LINE IS TIMED');
        const n = Editor.normalizeSession(s);
        n.lines[0].words.forEach((w, i) => { w.start = 10 + i; w.end = 11 + i; });
        n.lines[1].words.forEach((w, i) => { w.start = 20 + i; w.end = 21 + i; });
        return n;
    };
    // Added with its text (the model path): stamped at
    // insertion, chained equal shares across 14 to 20.
    const n = build();
    const ni = Editor.addLineBelow(n, 0, 'BRAND NEW LINE', 224);
    assert.equal(ni, 1);
    assert.ok(n.lines[ni].words.every((w) => w.start !== null && w.end !== null),
        'every word of the added line is timed at creation');
    assert.deepEqual(n.lines[ni].words.map((w) => [w.start, w.end]),
        [[14, 16], [16, 18], [18, 20]]);
    // The page's real sequence — Add inserts an EMPTY line
    // and the words are born when the text is typed into
    // it (editLineText): born real the same way.
    const n2 = build();
    const ni2 = Editor.addLineBelow(n2, 0, '', 224);
    assert.equal(n2.lines[ni2].words.length, 0, 'the inserted line starts empty, as the page makes it');
    Editor.editLineText(n2, ni2, 'TYPED WORDS HERE', 224);
    assert.deepEqual(n2.lines[ni2].words.map((w) => [w.start, w.end]),
        [[14, 16], [16, 18], [18, 20]],
        'typing the text into the fresh line stamps its words across the same window');
    // Typing into a TIMED line keeps its positional
    // timings exactly (the typo-fix path is untouched).
    const n3 = build();
    Editor.editLineText(n3, 0, 'FIRST LINE WAS TIMED', 224);
    assert.deepEqual(n3.lines[0].words.map((w) => [w.start, w.end]),
        [[10, 11], [11, 12], [12, 13], [13, 14]]);
    // A count-in line added the same way keeps its own
    // arrival: pips stamped by the dash-weighted stamp
    // across its count-in window, and the re-tile never
    // touches it afterwards.
    const n4 = build();
    const ni4 = Editor.addLineBelow(n4, 0, '- - - -', 224);
    assert.deepEqual(n4.lines[ni4].words.map((w) => [w.start, w.end]),
        [[14, 15.5], [15.5, 17], [17, 18.5], [18.5, 20]]);
    assert.equal(Editor.retileLineWords(n4, ni4, 224), 0);
});

test('editor: displayBlocksForSession spreads a fully untimed session across the song duration', () => {
    const s = Editor.normalizeSession(Creator.createWordSession('One two\nThree four'));
    const blocks = Editor.displayBlocksForSession(s, 'words', 40);
    assert.equal(blocks.length, 4);
    assert.ok(blocks.every((b) => b.placeholder === true));
    assert.equal(blocks[0].start, 0);
    assert.ok(blocks[blocks.length - 1].end <= 40);
    // With no duration and no timed line there is nothing to
    // estimate from: no blocks, honestly.
    assert.equal(Editor.displayBlocksForSession(s, 'words').length, 0);
});

// --- Endpoints -------------------------------------------------------
function listen(server) {
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

async function startCreator(t, configOverrides) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-editor-'));
    const config = Object.assign({
        envFile: path.join(dir, '.env'),
        port: 0,
        bind: '127.0.0.1',
        dataDir: path.join(dir, 'data'),
        jobsDir: path.join(dir, 'data', 'jobs'),
        assetsDir: path.join(dir, 'data', 'assets'),
        ownerUsername: 'owner',
        ownerPassword: 'creator-pw',
        ownerConfigured: true,
        karaokeBase: 'http://127.0.0.1:1',
        karaokeUsername: '',
        karaokePassword: '',
        bridgeConfigured: false
    }, configOverrides || {});
    const svc = createCreatorServer(config);
    const port = await listen(svc.server);
    t.after(() => { svc.server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    return { base: 'http://127.0.0.1:' + port, store: svc.store, dir };
}

async function call(base, method, p, body, cookie) {
    const res = await fetch(base + p, {
        method,
        headers: Object.assign(body === undefined ? {} : { 'Content-Type': 'application/json' }, cookie ? { Cookie: cookie } : {}),
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await res.text();
    let json = {};
    try { json = JSON.parse(text); } catch (e) { /* downloads are text */ }
    return { status: res.status, json, text, headers: res.headers, cookie: res.headers.get('set-cookie') };
}

async function login(base) {
    const r = await call(base, 'POST', '/api/login', { username: 'owner', password: 'creator-pw' });
    assert.equal(r.status, 200);
    return r.cookie.split(';')[0];
}

function seedJob(store, extra) {
    const job = store.create({ mode: 1, artist: 'A', title: 'T' });
    job.draft = timedSession();
    job.timings = Editor.cloneSession(job.draft);
    job.draftSource = 'ai';
    Object.assign(job, extra || {});
    store.save(job);
    return job;
}

test('editor endpoints: editor opens on the draft; extraction drafts get the extraction restore label', async (t) => {
    const { base, store } = await startCreator(t);
    const cookie = await login(base);
    const job = seedJob(store);
    const noAuth = await call(base, 'GET', '/api/jobs/' + job.id + '/editor');
    assert.equal(noAuth.status, 401);
    const out = await call(base, 'GET', '/api/jobs/' + job.id + '/editor', undefined, cookie);
    assert.equal(out.status, 200);
    assert.equal(out.json.restoreLabel, 'Restore AI Sync');
    assert.equal(out.json.draftSource, 'ai');
    assert.equal(out.json.timings.lines[0].words[0].start, 1.0);
    assert.equal(out.json.hasStems, false);
    // The count-in line arrives with its default window stamped.
    assert.equal(out.json.timings.lines[1].words[0].start, 2.0);
    const job2 = seedJob(store, { draftSource: 'extraction' });
    const out2 = await call(base, 'GET', '/api/jobs/' + job2.id + '/editor', undefined, cookie);
    assert.equal(out2.json.restoreLabel, 'Restore Extracted Sync');
    const missing = await call(base, 'GET', '/api/jobs/cj-nope/editor', undefined, cookie);
    assert.equal(missing.status, 404);
});

test('editor endpoints: saving timings persists tags and timings and never touches the draft', async (t) => {
    const { base, store } = await startCreator(t);
    const cookie = await login(base);
    const job = seedJob(store);
    const edited = Editor.cloneSession(job.timings);
    Editor.shiftAllTimings(edited, 0.5);
    Editor.setSingerTag(edited, 0, 'singer1');
    const saved = await call(base, 'PUT', '/api/jobs/' + job.id + '/timings', { session: edited }, cookie);
    assert.equal(saved.status, 200);
    assert.match(saved.json.lrc, /<00:01\.50>FIRST/);
    const after = store.get(job.id);
    assert.equal(after.timings.lines[0].words[0].start, 1.5);
    assert.equal(after.timings.lines[0].singer, 'singer1');
    assert.equal(after.draft.lines[0].words[0].start, 1.0); // draft untouched: Restore still has the original
    const bad = await call(base, 'PUT', '/api/jobs/' + job.id + '/timings', { session: { nope: true } }, cookie);
    assert.equal(bad.status, 400);
    const lrc = await call(base, 'GET', '/api/jobs/' + job.id + '/lyrics.lrc', undefined, cookie);
    assert.equal(lrc.status, 200);
    assert.match(lrc.headers.get('content-disposition'), /attachment; filename="A - T\.lrc"/);
    assert.match(lrc.text, /\[00:01\.50\]<00:01\.50>FIRST/);
});

test('editor endpoints: waveform is 404 without audio and returns peaks with ffmpeg present', async (t) => {
    const { base, store, dir } = await startCreator(t);
    const cookie = await login(base);
    const job = seedJob(store);
    const none = await call(base, 'GET', '/api/jobs/' + job.id + '/waveform', undefined, cookie);
    assert.equal(none.status, 404);

    // Fake ffmpeg/ffprobe: ffprobe prints a duration, ffmpeg
    // writes one second of f32le PCM (alternating +/-0.5).
    const binDir = path.join(dir, 'fakebin');
    fs.mkdirSync(binDir, { recursive: true });
    const ffprobePath = path.join(binDir, 'ffprobe');
    fs.writeFileSync(ffprobePath, '#!/bin/sh\necho 1.0\n');
    const ffmpegPath = path.join(binDir, 'ffmpeg');
    fs.writeFileSync(ffmpegPath, '#!/usr/bin/env node\nconst b = Buffer.alloc(8000 * 4); for (let i = 0; i < 8000; i++) b.writeFloatLE(i % 2 ? -0.5 : 0.5, i * 4); process.stdout.write(b);\n');
    fs.chmodSync(ffprobePath, 0o755);
    fs.chmodSync(ffmpegPath, 0o755);

    const svc2 = await startCreator(t, { ffmpegBin: ffmpegPath, ffprobeBin: ffprobePath });
    const cookie2 = await login(svc2.base);
    const job2 = seedJob(svc2.store);
    fs.writeFileSync(path.join(svc2.store.dir(job2.id), 'instrumental.mp3'), 'fake audio');
    const wave = await call(svc2.base, 'GET', '/api/jobs/' + job2.id + '/waveform', undefined, cookie2);
    assert.equal(wave.status, 200);
    assert.equal(wave.json.duration, 1.0);
    assert.equal(wave.json.peaks.length, 2000);
    assert.deepEqual(wave.json.peaks[0], { min: -0.5, max: 0.5 });
    // Second read is served from the cache file in the job dir.
    assert.ok(fs.existsSync(path.join(svc2.store.dir(job2.id), 'waveform.json')));
});

test('editor: moveWordBlock shifts a whole word with its duration preserved', () => {
    const s = Creator.createWordSession('One two three');
    s.lines[0].words[0].start = 1.0; s.lines[0].words[0].end = 1.3;
    s.lines[0].words[1].start = 1.35; s.lines[0].words[1].end = 1.6;
    const applied = Creator.moveWordBlock(s, 0, 1, 0.5, 10);
    assert.equal(applied, 0.5);
    assert.equal(s.lines[0].words[1].start, 1.85);
    assert.equal(s.lines[0].words[1].end, 2.1, 'the word keeps its 0.25s duration');
    assert.equal(s.lines[0].words[0].start, 1.0, 'neighbour words do not move');
    // Back toward the previous word: since the Dec 15, 2026
    // border rule, a body drag may not cross the previous
    // timed word's end, so the shift clamps at that border
    // (start 1.3, exactly word[0]'s end) instead of running
    // to zero as it did before the rule. (Re-pinned here
    // deliberately: the old -1.85-to-zero expectation WAS
    // the neighbour-crossing behaviour the rule removes.)
    const clamped = Creator.moveWordBlock(s, 0, 1, -3, 10);
    assert.equal(clamped, -0.55);
    assert.equal(s.lines[0].words[1].start, 1.3);
    assert.equal(s.lines[0].words[1].end, 1.55);
    // Forward past the end: the shift clamps at the duration.
    const clampedEnd = Creator.moveWordBlock(s, 0, 1, 99, 10);
    assert.equal(s.lines[0].words[1].end, 10);
    assert.equal(s.lines[0].words[1].start, 9.75);
    // Untimed words refuse, like moveWordEdge.
    assert.equal(Creator.moveWordBlock(s, 0, 2, 0.5, 10), null);
    assert.equal(s.lines[0].words[2].start, null);
});

test('editor: word edge drags stop at the border across line boundaries', () => {
    const s = Creator.createWordSession('First line\nSecond line');
    // Line 1: words at [2.0, 2.3] and [2.35, 2.7].
    s.lines[0].words[0].start = 2.0; s.lines[0].words[0].end = 2.3;
    s.lines[0].words[1].start = 2.35; s.lines[0].words[1].end = 2.7;
    // Line 2: words at [2.75, 3.1] and [3.2, 3.6] — back-to-back
    // with line 1 in the song, though on a separate line.
    s.lines[1].words[0].start = 2.75; s.lines[1].words[0].end = 3.1;
    s.lines[1].words[1].start = 3.2; s.lines[1].words[1].end = 3.6;

    // (a) The first word of line 2 cannot start before line 1's
    // last word ends (2.7) — and CAN move right up to that border.
    const atBorder = Creator.moveWordEdge(s, 1, 0, 'start', 2.7);
    assert.equal(atBorder, 2.7);
    assert.equal(s.lines[1].words[0].start, 2.7);
    const pastBorder = Creator.moveWordEdge(s, 1, 0, 'start', 1.0);
    assert.equal(pastBorder, 2.7, 'the start clamps at the previous line\'s last word end');
    assert.equal(s.lines[1].words[0].start, 2.7);

    // (b) The last word of line 1 cannot end after line 2's
    // first word starts (2.7, where it now sits).
    const endPast = Creator.moveWordEdge(s, 0, 1, 'end', 3.5);
    assert.equal(endPast, 2.7, 'the end clamps at the next line\'s first word start');
    assert.equal(s.lines[0].words[1].end, 2.7);
    // Right up to the border is fine.
    const endAt = Creator.moveWordEdge(s, 0, 1, 'end', 2.7);
    assert.equal(endAt, 2.7);
});

test('editor: word body drags clamp at both borders across a line boundary', () => {
    const s = Creator.createWordSession('Alpha beta\nGamma delta');
    s.lines[0].words[0].start = 1.0; s.lines[0].words[0].end = 1.4;
    s.lines[0].words[1].start = 1.5; s.lines[0].words[1].end = 1.9;
    s.lines[1].words[0].start = 2.0; s.lines[1].words[0].end = 2.5;
    s.lines[1].words[1].start = 2.6; s.lines[1].words[1].end = 3.0;

    // (c) Drag line 2's first word far left: it stops with its
    // start on line 1's last word end (1.9), duration preserved.
    const back = Creator.moveWordBlock(s, 1, 0, -5, 10);
    assert.equal(back, -0.1);
    assert.equal(s.lines[1].words[0].start, 1.9);
    assert.equal(s.lines[1].words[0].end, 2.4);
    // Drag line 1's last word far right: it stops with its end
    // on line 2's first word start (1.9, where it now sits).
    const fwd = Creator.moveWordBlock(s, 0, 1, 5, 10);
    assert.equal(fwd, 0, 'already touching the border: no forward shift applies');
    assert.equal(s.lines[0].words[1].start, 1.5);
    assert.equal(s.lines[0].words[1].end, 1.9);
    // And a word mid-line still stops at its within-line
    // neighbour, exactly as before the rule.
    const mid = Creator.moveWordBlock(s, 1, 1, -5, 10);
    assert.equal(mid, -0.2);
    assert.equal(s.lines[1].words[1].start, 2.4, 'stops on the previous word\'s end within the line');
});

test('editor: untimed words still border a drag at the block the editor draws for them', () => {
    // (e, as corrected by Bruce, Dec 15, 2026: an untimed word
    // is NOT skipped — it has a border, because its line has a
    // block with a start; the first word of a line carries the
    // start of that line's block. The positions map is the
    // editor model's own placeholder derivation.)
    const s = Creator.createWordSession('One two\nThree four\nFive six');
    s.lines[0].words[0].start = 1.0; s.lines[0].words[0].end = 1.4;
    s.lines[0].words[1].start = 1.5; s.lines[0].words[1].end = 1.9;
    // Line 2 ('Three four') is wholly untimed.
    s.lines[2].words[0].start = 6.0; s.lines[2].words[0].end = 6.4;
    s.lines[2].words[1].start = 6.5; s.lines[2].words[1].end = 6.9;
    const positions = Editor.placeholderPositions(s, 10);
    // The untimed line's drawn window is its share of the gap
    // between the timed lines around it: [1.9, 6.0], split by
    // word — so 'Three', its first word, is drawn starting at
    // the line block's start, 1.9.
    assert.deepEqual(positions[1][0], { start: 1.9, end: 3.95 });
    assert.deepEqual(positions[1][1], { start: 3.95, end: 6.0 });

    // The previous line's last word cannot end past the
    // untimed line's block start: an end drag to 5.0 stops
    // at 1.9, exactly where the editor draws 'Three'.
    const end = Creator.moveWordEdge(s, 0, 1, 'end', 5.0, positions);
    assert.equal(end, 1.9, 'the untimed first word of the next line blocks at its block start');
    assert.equal(s.lines[0].words[1].end, 1.9);
    // And the next timed line's first word cannot start
    // before the untimed line's last drawn word ends (6.0).
    const start = Creator.moveWordEdge(s, 2, 0, 'start', 0.5, positions);
    assert.equal(start, 6.0, 'the untimed line\'s last word borders by its drawn end');

    // An untimed word INSIDE a line borders by its drawn span
    // too: here 'Two' is drawn across the gap [1.4, 2.0].
    const s2 = Creator.createWordSession('One two three');
    s2.lines[0].words[0].start = 1.0; s2.lines[0].words[0].end = 1.4;
    s2.lines[0].words[2].start = 2.0; s2.lines[0].words[2].end = 2.4;
    const pos2 = Editor.placeholderPositions(s2, 10);
    assert.deepEqual(pos2[0][1], { start: 1.4, end: 2.0 });
    assert.equal(Creator.moveWordEdge(s2, 0, 2, 'start', 1.2, pos2), 2.0,
        'Three\'s start stops at untimed Two\'s drawn end');
    assert.equal(Creator.moveWordEdge(s2, 0, 0, 'end', 1.8, pos2), 1.4,
        'One\'s end stops at untimed Two\'s drawn start');
    // Body drags honour the same drawn borders. Placeholder
    // spans TILE the gaps they sit in, so the border sits
    // exactly at the dragged word's current edge: the word
    // is frozen toward the untimed neighbour, free away.
    assert.equal(Creator.moveWordBlock(s2, 0, 2, -1, 10, pos2), 0,
        'Three cannot body-drag back over untimed Two\'s drawn span');
    assert.equal(Creator.moveWordBlock(s2, 0, 0, 1, 10, pos2), 0,
        'One cannot body-drag forward over untimed Two\'s drawn span');
    assert.equal(Creator.moveWordBlock(s2, 0, 2, 1, 10, pos2), 1,
        'dragging AWAY from the untimed neighbour still applies in full');

    // Only when NO position can be derived does the border
    // fall away: a session with no timed word anywhere and
    // no duration yields an empty positions map...
    const s3 = Creator.createWordSession('All untimed\nHere too');
    const pos3 = Editor.placeholderPositions(s3, null);
    assert.ok(!pos3.length || pos3.every(l => !l || !l.length), 'no derivable positions without an anchor or a duration');
    // ...and a drag called without positions keeps only the
    // word's own-span clamps, as before the rule.
    const s4 = Creator.createWordSession('One two\nThree four');
    s4.lines[0].words[0].start = 1.0; s4.lines[0].words[0].end = 1.4;
    s4.lines[0].words[1].start = 1.5; s4.lines[0].words[1].end = 1.9;
    assert.equal(Creator.moveWordEdge(s4, 0, 1, 'end', 5.0), 5.0,
        'no positions supplied: the untimed next line sets no border');
});

test('editor: word drags on pre-overlapped words never break the span or throw', () => {
    const s = Creator.createWordSession('Wide word\nInside it');
    // Line 1's word spans [1.0, 5.0]; line 2's first word sits
    // INSIDE it at [2.0, 3.0] — a pre-existing overlap, the
    // extraction-leftover shape.
    s.lines[0].words[0].start = 1.0; s.lines[0].words[0].end = 5.0;
    s.lines[0].words[1].start = 5.1; s.lines[0].words[1].end = 5.5;
    s.lines[1].words[0].start = 2.0; s.lines[1].words[0].end = 3.0;
    s.lines[1].words[1].start = 6.0; s.lines[1].words[1].end = 6.4;

    // Start edge of the inside word: the previous word in
    // flattened order ('word', end 5.5) ends past this word's
    // own end (3.0) — no legal position, so the edge does not
    // move and the span stands.
    const st = Creator.moveWordEdge(s, 1, 0, 'start', 2.5);
    assert.equal(st, 2.0);
    assert.equal(s.lines[1].words[0].start, 2.0);
    assert.equal(s.lines[1].words[0].end, 3.0);
    // End edge of 'word' ([5.1, 5.5]): the next word in
    // flattened order is 'Inside', starting at 2.0 — before
    // 'word' itself starts. The end has no legal position
    // either, so it does not move rather than collapsing
    // below the word's own start.
    const en = Creator.moveWordEdge(s, 0, 1, 'end', 5.3);
    assert.equal(en, 5.5);
    assert.equal(s.lines[0].words[1].end, 5.5);
    assert.ok(s.lines[0].words[1].start <= s.lines[0].words[1].end, 'span stays valid');
    // Body drag of the inside word leftwards: already past
    // the previous border, so the border does not yank it —
    // it just cannot move FURTHER left; rightward still works.
    const left = Creator.moveWordBlock(s, 1, 0, -1, 10);
    assert.equal(left, 0, 'no further leftward move past an already-crossed border');
    assert.equal(s.lines[1].words[0].start, 2.0);
    const right = Creator.moveWordBlock(s, 1, 0, 0.5, 10);
    assert.equal(right, 0.5, 'dragging back out of the overlap still works');
    assert.equal(s.lines[1].words[0].start, 2.5);
    assert.equal(s.lines[1].words[0].end, 3.5);
});

test('editor: line-mode drags still overlap freely (no word border rule on lines)', () => {
    const s = Creator.createWordSession('First line\nSecond line');
    s.lines[0].words[0].start = 2.0; s.lines[0].words[0].end = 2.4;
    s.lines[0].words[1].start = 2.5; s.lines[0].words[1].end = 2.9;
    s.lines[1].words[0].start = 4.0; s.lines[1].words[0].end = 4.4;
    s.lines[1].words[1].start = 4.5; s.lines[1].words[1].end = 4.9;
    const norm = Editor.normalizeSession(s);

    // (f) setLineStart shifts line 2 back OVER line 1's words —
    // allowed, unchanged by the word border rule: rearranging
    // lines sometimes needs the overlap.
    Editor.setLineStart(norm, 1, 2.2);
    assert.equal(norm.lines[1].words[0].start, 2.2);
    assert.ok(norm.lines[1].words[0].start < norm.lines[0].words[1].end,
        'the moved line\'s first word now overlaps the previous line — line drags stay free');
    // fitLineEnd stretches line 1 forward over line 2's
    // territory just as freely.
    const before = norm.lines[0].words.map(w => [w.start, w.end]);
    Editor.fitLineEnd(norm, 0, 6.0);
    assert.ok(norm.lines[0].words[1].end > norm.lines[1].words[0].start,
        'the fitted line\'s last word now ends after the next line starts — still allowed');
    assert.notDeepEqual(norm.lines[0].words.map(w => [w.start, w.end]), before, 'the fit actually moved words');
});

test('editor: moveLineBy shifts every timed word of a line by the same delta', () => {
    const s = Creator.createWordSession('First line here\nSecond line');
    s.lines[0].words[0].start = 2.0; s.lines[0].words[0].end = 2.3;
    s.lines[0].words[1].start = 2.35; s.lines[0].words[1].end = 2.6;
    // words[2] stays untimed on purpose.
    s.lines[1].words[0].start = 6.0; s.lines[1].words[0].end = 6.4;
    const applied = Creator.moveLineBy(s, 0, 1.5, 10);
    assert.equal(applied, 1.5);
    assert.equal(s.lines[0].words[0].start, 3.5);
    assert.equal(s.lines[0].words[1].start, 3.85, 'internal spacing is preserved');
    assert.equal(s.lines[0].words[1].end, 4.1);
    assert.equal(s.lines[0].words[2].start, null, 'untimed words stay untimed');
    assert.equal(s.lines[1].words[0].start, 6.0, 'other lines do not move');
    // The whole span clamps at the track end and at zero.
    const toEnd = Creator.moveLineBy(s, 0, 99, 10);
    assert.equal(s.lines[0].words[1].end, 10);
    const toStart = Creator.moveLineBy(s, 0, -99, 10);
    assert.equal(s.lines[0].words[0].start, 0);
    assert.equal(toStart, -9.4);
    // A line with no timed words has nothing to move.
    const s2 = Creator.createWordSession('Nothing timed');
    assert.equal(Creator.moveLineBy(s2, 0, 1, 10), null);
});
