// Stored pitch_key -> note name (v3.9.52, Bruce item 11c).
// Bruce's flat mapping, chromatic from A=1, confirmed against
// his library Dec 4, 2026. Stored 0 (no key recorded), a
// non-number, or anything above 12 displays blank.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const KeyName = require('../public/player/lib/keyname.js');

test('the full flat mapping, 1 through 12', () => {
    const expected = {
        1: 'A', 2: 'Bb', 3: 'B', 4: 'C', 5: 'Db', 6: 'D',
        7: 'Eb', 8: 'E', 9: 'F', 10: 'Gb', 11: 'G', 12: 'Ab'
    };
    for (const [stored, name] of Object.entries(expected)) {
        assert.strictEqual(KeyName.keyName(stored), name, 'stored ' + stored);
        assert.strictEqual(KeyName.keyName(Number(stored)), name, 'numeric ' + stored);
    }
});

test("Bruce's ground-truth tracks", () => {
    assert.strictEqual(KeyName.keyName('5'), 'Db'); // December '63
    assert.strictEqual(KeyName.keyName('8'), 'E');  // Don't Stop Believin'
    assert.strictEqual(KeyName.keyName('4'), 'C');  // Piano Man
    assert.strictEqual(KeyName.keyName('1'), 'A');  // Friends In Low Places
    assert.strictEqual(KeyName.keyName('9'), 'F');  // Hey Jude
    assert.strictEqual(KeyName.keyName('11'), 'G'); // Free Bird
});

test('0, above 12, and non-numbers display blank', () => {
    for (const v of [0, '0', 13, '13', 23, '', null, undefined, 'abc', NaN]) {
        assert.strictEqual(KeyName.keyName(v), '', JSON.stringify(v));
    }
});

test('parseKeyInput: note names in flats and sharps land on the chromatic numbers', () => {
    const expected = {
        A: 1, 'A#': 2, Bb: 2, B: 3, C: 4, 'C#': 5, Db: 5, D: 6,
        'D#': 7, Eb: 7, E: 8, F: 9, 'F#': 10, Gb: 10, G: 11, 'G#': 12, Ab: 12
    };
    for (const [typed, stored] of Object.entries(expected)) {
        assert.strictEqual(KeyName.parseKeyInput(typed), stored, typed);
        assert.strictEqual(KeyName.parseKeyInput(typed.toLowerCase()), stored, typed.toLowerCase());
        assert.strictEqual(KeyName.parseKeyInput(' ' + typed + ' '), stored, 'padded ' + typed);
    }
    for (let n = 1; n <= 12; n++) {
        assert.strictEqual(KeyName.parseKeyInput(String(n)), n, 'numeric ' + n);
    }
});

test('parseKeyInput: mode words and unicode accidentals still land on the tonic', () => {
    assert.strictEqual(KeyName.parseKeyInput('Ebm'), 7);
    assert.strictEqual(KeyName.parseKeyInput('Eb min'), 7);
    assert.strictEqual(KeyName.parseKeyInput('Eb minor'), 7);
    assert.strictEqual(KeyName.parseKeyInput('F#m'), 10);
    assert.strictEqual(KeyName.parseKeyInput('Am'), 1);
    assert.strictEqual(KeyName.parseKeyInput('C maj'), 4);
    assert.strictEqual(KeyName.parseKeyInput('C major'), 4);
    assert.strictEqual(KeyName.parseKeyInput('E♭'), 7);
    assert.strictEqual(KeyName.parseKeyInput('F♯'), 10);
});

test('parseKeyInput: junk is rejected so a typo never writes', () => {
    for (const v of ['H', '0', '13', '-1', '', '   ', 'xyz', 'minor', 'm', null, undefined]) {
        assert.strictEqual(KeyName.parseKeyInput(v), null, JSON.stringify(v));
    }
});
