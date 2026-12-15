// Consolidation Phase 4 (Dec 14, 2026): LRC is ONE module —
// public/player/lib/lrc.js for the karaoke app and its
// Creator-side twin creator-service/lib/lrc.js — with
// parsePlain + parseEnhanced front ends, millisecond
// precision internally (centisecond formatting only at the
// output boundary), and ONE offset policy ([offset:] shifts
// every time, in both front ends). The Creator's word-model
// build/parse (creator.js buildEnhancedLrc /
// parseEnhancedLrc) delegate to it.
//
// Before the unification the Creator's copies rounded every
// parsed stamp to centiseconds (a player -> Creator ->
// player round trip lost the third digit) and skipped the
// [offset:] header the player honours. These tests pin the
// new behaviour and the twin parity.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const LrcApp = require(path.join(ROOT, 'public/player/lib/lrc.js'));
const LrcCreator = require(path.join(ROOT, 'creator-service/lib/lrc.js'));
const Creator = require(path.join(ROOT, 'creator-service/lib/creator.js'));

const PLAIN = [
    '[ti:Some Title]',
    '[ar:Some Artist]',
    '[offset:+250]',
    '[00:01.234]first line here',
    '[00:05.5]second line',
    '[00:10]third line',
    '[00:12.00][00:20.00]repeated line',
    'not a lyric line',
    '[00:15.678]fourth line'
].join('\n');

const ENHANCED = [
    '[ar:Some Artist]',
    '[ti:Some Title]',
    '[offset:-100]',
    '[00:01.234]<00:01.234>first <00:01.987>line <00:02.500>here <00:03.001>',
    '[00:05.500]plain line only',
    '[00:07.000]<00:07.000>timed <00:07.250>words untimed tail'
].join('\n');

const SESSION = {
    lines: [
        { text: 'first line here', words: [
            { text: 'first', start: 1.234, end: 1.987 },
            { text: 'line', start: 1.987, end: 2.5 },
            { text: 'here', start: 2.5, end: 3.001 }
        ] },
        { text: 'untimed line', words: [
            { text: 'untimed', start: null, end: null },
            { text: 'line', start: null, end: null }
        ] },
        { text: 'second timed', words: [
            { text: 'second', start: 65.432, end: 66.0 },
            { text: 'timed', start: 66.0, end: 67.891 }
        ] }
    ]
};

test('lrc twins: identical results over the fixture set', () => {
    for (const [name, lib] of [['app', LrcApp], ['creator', LrcCreator]]) {
        assert.strictEqual(typeof lib.parsePlain, 'function', name);
        assert.strictEqual(typeof lib.parseEnhanced, 'function', name);
        assert.strictEqual(typeof lib.buildEnhanced, 'function', name);
    }
    assert.deepStrictEqual(LrcCreator.parsePlain(PLAIN), LrcApp.parsePlain(PLAIN));
    assert.deepStrictEqual(LrcCreator.parseEnhanced(ENHANCED), LrcApp.parseEnhanced(ENHANCED));
    assert.deepStrictEqual(LrcCreator.buildEnhanced(SESSION, { artist: 'A', title: 'T' }),
        LrcApp.buildEnhanced(SESSION, { artist: 'A', title: 'T' }));
    for (const v of [0, 0.004, 0.005, 1.234, 59.999, 60, 61.005, 3599.999, 3600.5]) {
        assert.strictEqual(LrcCreator.formatTime(v), LrcApp.formatTime(v), 'formatTime ' + v);
        assert.strictEqual(LrcCreator.parseTimeTag('1:02.345'), LrcApp.parseTimeTag('1:02.345'));
    }
});

test('lrc: millisecond precision survives the round trip (no centisecond rounding on parse)', () => {
    const parsed = LrcApp.parseEnhanced(ENHANCED);
    // offset -100ms applied: 1.234 -> 1.134, still 3-digit precise.
    assert.strictEqual(parsed.lines[0].words[0].start, 1.134);
    assert.strictEqual(parsed.lines[0].words[1].start, 1.887);
    assert.strictEqual(parsed.lines[0].words[2].end, 2.901);
    const built = LrcApp.buildEnhanced(SESSION, {});
    assert.ok(built.lrc.includes('[01:05.43]'), built.lrc);
    const back = LrcApp.parseEnhanced(built.lrc);
    assert.strictEqual(back.lines[1].words[0].start, 65.43, 'output boundary is centisecond; the model value was 65.432');
});

test('lrc: one offset policy — [offset:] shifts plain AND enhanced, both signs', () => {
    const plain = LrcApp.parsePlain(PLAIN);
    const first = plain.find(l => l.text === 'first line here');
    assert.strictEqual(first.time, 1.234 + 0.25);
    const plainEnhanced = LrcApp.parseEnhanced('[offset:+250]\n[00:01.234]<00:01.234>word <00:02.000>');
    assert.strictEqual(plainEnhanced.lines[0].words[0].start, 1.484);
    // The Creator wrapper follows the same policy (it ignored offset before).
    const viaCreator = Creator.parseEnhancedLrc(ENHANCED);
    assert.strictEqual(viaCreator.lines[0].words[0].start, 1.134);
});

test('lrc: parsePlain keeps the player contract (multi-tag lines, metadata skipped, sorted)', () => {
    const plain = LrcApp.parsePlain(PLAIN);
    assert.deepStrictEqual(plain.map(l => l.text), [
        'first line here', 'second line', 'third line', 'repeated line', 'fourth line', 'repeated line'
    ]);
    assert.strictEqual(LrcApp.parseLrc, LrcApp.parsePlain, 'parseLrc stays as the alias the player calls');
    assert.strictEqual(LrcApp.lineAt(plain, 6).line.text, 'second line');
});

test('lrc: the Creator delegates — build/parse through creator.js match the shared module', () => {
    assert.deepStrictEqual(Creator.buildEnhancedLrc(SESSION, { artist: 'A', title: 'T' }),
        LrcCreator.buildEnhanced(SESSION, { artist: 'A', title: 'T' }));
    assert.deepStrictEqual(Creator.parseEnhancedLrc(ENHANCED), LrcCreator.parseEnhanced(ENHANCED));
    // wordLineTiming delegates to the shared lineTiming.
    assert.deepStrictEqual(Creator.wordLineTiming(SESSION, 0), { start: 1.234, end: 3.001 });
    assert.strictEqual(Creator.wordLineTiming(SESSION, 1), null);
    assert.strictEqual(Creator.wordLineTiming(SESSION, 99), null);
});

test('lrc: buildEnhanced output format is unchanged for centisecond-clean sessions', () => {
    const clean = {
        lines: [{ text: 'Hello brave world', words: [
            { text: 'Hello', start: 0.5, end: 0.8 },
            { text: 'brave', start: 0.9, end: 1.2 },
            { text: 'world', start: 1.3, end: 1.8 }
        ] }]
    };
    const out = LrcApp.buildEnhanced(clean, { artist: 'A', title: 'T' });
    assert.strictEqual(out.lrc,
        '[ar:A]\n[ti:T]\n[by:Karaoke Creator]\n[00:00.50]<00:00.50>Hello <00:00.90>brave <00:01.30>world <00:01.80>\n');
    assert.strictEqual(out.dropped, 0);
});
