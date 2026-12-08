// Karaoke Creator word-timing model (Dec 7, 2026 spec):
// ONE model drives the tap performance, the post-pass drag
// editor, the studio preview and the .cdg render. These
// tests pin the model's semantics: keydown stamps the next
// word's start, keyup ends the hold, taps never run
// backwards, drag edits clamp against the neighbours, and
// the enhanced LRC round-trips through the parser.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const Creator = require('../public/player/lib/creator.js');

const LYRICS = 'First line here\nSecond line now\n\nThird one';

test('word session: lines split into words, blanks stay wordless', () => {
    const s = Creator.createWordSession(LYRICS);
    assert.equal(s.lines.length, 4);
    assert.deepEqual(s.lines[0].words.map(w => w.text), ['First', 'line', 'here']);
    assert.equal(s.lines[2].words.length, 0, 'blank lines are spacing, never timed');
    const p = Creator.wordSessionProgress(s);
    assert.equal(p.total, 8);
    assert.equal(p.stamped, 0);
    assert.equal(p.complete, false);
});

test('tap down stamps the next word, tap up ends its hold', () => {
    const s = Creator.createWordSession(LYRICS);
    let pos = Creator.wordTapDown(s, 1.0);
    assert.deepEqual(pos, { line: 0, word: 0 });
    assert.equal(s.lines[0].words[0].start, 1.0);
    assert.equal(s.lines[0].words[0].end, null, 'the word is held until keyup');
    pos = Creator.wordTapUp(s, 1.4);
    assert.deepEqual(pos, { line: 0, word: 0 });
    assert.equal(s.lines[0].words[0].end, 1.4);
    // Next tap goes to the next word, not the same one.
    pos = Creator.wordTapDown(s, 1.5);
    assert.deepEqual(pos, { line: 0, word: 1 });
    // A keyup with nothing held is a no-op.
    Creator.wordTapUp(s, 1.6);
    assert.equal(Creator.wordTapUp(s, 9.9), null);
});

test('taps never run backwards: a stamp clamps to the model floor', () => {
    const s = Creator.createWordSession(LYRICS);
    Creator.wordTapDown(s, 5.0);
    Creator.wordTapUp(s, 5.5);
    const pos = Creator.wordTapDown(s, 2.0);
    assert.equal(s.lines[pos.line].words[pos.word].start, 5.5, 'clamped to the last committed time');
});

test('a keyup before the word start ends at the start (no negative holds)', () => {
    const s = Creator.createWordSession(LYRICS);
    Creator.wordTapDown(s, 3.0);
    const pos = Creator.wordTapUp(s, 2.0);
    assert.equal(s.lines[pos.line].words[pos.word].end, 3.0);
});

test('undo removes the last tapped word completely', () => {
    const s = Creator.createWordSession(LYRICS);
    Creator.wordTapDown(s, 1.0); Creator.wordTapUp(s, 1.2);
    Creator.wordTapDown(s, 1.3);
    const pos = Creator.undoWordTap(s);
    assert.deepEqual(pos, { line: 0, word: 1 });
    assert.equal(s.lines[0].words[1].start, null);
    assert.equal(s.lines[0].words[0].start, 1.0, 'earlier words keep their timing');
    assert.equal(Creator.wordSessionProgress(s).stamped, 1);
});

test('line timing derives from the words', () => {
    const s = Creator.createWordSession(LYRICS);
    Creator.wordTapDown(s, 2.0); Creator.wordTapUp(s, 2.3);
    Creator.wordTapDown(s, 2.4); Creator.wordTapUp(s, 2.9);
    assert.deepEqual(Creator.wordLineTiming(s, 0), { start: 2.0, end: 2.9 });
    assert.equal(Creator.wordLineTiming(s, 1), null, 'an untimed line has no timing');
    assert.deepEqual(Creator.wordSessionLineStamps(s), [2.0, null, null, null]);
});

test('drag editing moves an edge and clamps against the neighbours', () => {
    const s = Creator.createWordSession(LYRICS);
    Creator.wordTapDown(s, 1.0); Creator.wordTapUp(s, 1.5);
    Creator.wordTapDown(s, 2.0); Creator.wordTapUp(s, 2.5);
    Creator.wordTapDown(s, 3.0); Creator.wordTapUp(s, 3.5);
    // Move word 1's start earlier: fine down to word 0's end.
    assert.equal(Creator.moveWordEdge(s, 0, 1, 'start', 1.8), 1.8);
    assert.equal(Creator.moveWordEdge(s, 0, 1, 'start', 0.5), 1.5, 'clamped at the previous word end');
    // Move word 1's end later: clamped at word 2's start.
    assert.equal(Creator.moveWordEdge(s, 0, 1, 'end', 9.0), 3.0);
    // An end cannot precede its own start.
    assert.equal(Creator.moveWordEdge(s, 0, 1, 'end', 0.1), 1.5);
    // Untimed words are not draggable.
    assert.equal(Creator.moveWordEdge(s, 1, 0, 'start', 5.0), null);
});

test('enhanced LRC: word tags out, and the parser reads them back', () => {
    const s = Creator.createWordSession('Hello brave world\nUntimed line\nLast line');
    Creator.wordTapDown(s, 0.5); Creator.wordTapUp(s, 0.8);
    Creator.wordTapDown(s, 0.9); Creator.wordTapUp(s, 1.2);
    Creator.wordTapDown(s, 1.3); Creator.wordTapUp(s, 2.0);
    // Skip the middle line entirely; time the last line.
    s.lines[2].words[0].start = 3.0; s.lines[2].words[0].end = 3.4;
    s.lines[2].words[1].start = 3.4; s.lines[2].words[1].end = 4.0;
    const out = Creator.buildEnhancedLrc(s, { artist: 'A', title: 'T' });
    assert.equal(out.dropped, 1, 'the untimed line is dropped and counted');
    assert.match(out.lrc, /\[ar:A\]/);
    assert.match(out.lrc, /\[00:00\.50\]<00:00\.50>Hello <00:00\.90>brave <00:01\.30>world <00:02\.00>/);
    const back = Creator.parseEnhancedLrc(out.lrc);
    assert.equal(back.lines.length, 2, 'metadata lines are not lyric lines');
    assert.deepEqual(back.lines[0].words.map(w => [w.text, w.start, w.end]), [
        ['Hello', 0.5, 0.9], ['brave', 0.9, 1.3], ['world', 1.3, 2.0]
    ]);
    assert.equal(Creator.wordSessionProgress(back).complete, true);
});

test('plain LRC parses into the model with first-word stamps', () => {
    const s = Creator.parseEnhancedLrc('[ar:X]\n[00:01.00]One two\n[00:03.50]Three four\n');
    assert.equal(s.lines.length, 2);
    assert.equal(s.lines[0].words[0].start, 1.0);
    assert.equal(s.lines[0].words[1].start, null, 'a plain line times only its first word');
    assert.equal(s.lines[1].words[0].start, 3.5);
});

test('line-stamp drafts (auto-sync) convert into the word model', () => {
    const s = Creator.wordSessionFromLineStamps('One two\nThree four', [1.25, null]);
    assert.equal(s.lines[0].words[0].start, 1.25);
    assert.equal(s.lines[0].words[1].start, null);
    assert.equal(s.lines[1].words[0].start, null);
});

test('LRCLIB payloads parse: get object, search array, misses', () => {
    assert.equal(Creator.parseLrclibLyrics({ plainLyrics: ' a\nb ' }), 'a\nb');
    assert.equal(Creator.parseLrclibLyrics([{ plainLyrics: '' }, { plainLyrics: 'x' }]), 'x');
    assert.equal(Creator.parseLrclibLyrics(null), '');
    assert.equal(Creator.parseLrclibLyrics({ syncedLyrics: '[00:01.00]x' }), '', 'synced-only payloads do not count');
});

test('prefill prefers yt-dlp structured artist/track fields', () => {
    assert.deepEqual(
        Creator.guessFromVideoInfo({ title: 'Some Video Title', artist: 'Real Artist', track: 'Real Song (Official)' }),
        { artist: 'Real Artist', title: 'Real Song' });
    assert.deepEqual(
        Creator.guessFromVideoInfo({ title: 'Test Artist - Test Song (Official Video)', uploader: 'Test Artist - Topic' }),
        { artist: 'Test Artist', title: 'Test Song' },
        'the title-scrape fallback still works when no structured fields exist');
    assert.deepEqual(Creator.guessFromVideoInfo(null), { artist: '', title: '' });
});
