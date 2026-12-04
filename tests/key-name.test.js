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
