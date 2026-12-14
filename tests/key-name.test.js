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

test('parseKeyInputWithMode: the typed mode comes back with the tonic', () => {
    // A stated mode is reported: minor spellings -> 'minor',
    // major spellings -> 'major'. This is what lets a typed
    // 'Bm' store tonic 3 + minor and render 'Bm' again,
    // instead of reverting to 'B' (the v3.9.78 live failure).
    assert.deepStrictEqual(KeyName.parseKeyInputWithMode('Bm'), { value: 3, mode: 'minor' });
    assert.deepStrictEqual(KeyName.parseKeyInputWithMode('B minor'), { value: 3, mode: 'minor' });
    assert.deepStrictEqual(KeyName.parseKeyInputWithMode('Ebm'), { value: 7, mode: 'minor' });
    assert.deepStrictEqual(KeyName.parseKeyInputWithMode('Eb min'), { value: 7, mode: 'minor' });
    assert.deepStrictEqual(KeyName.parseKeyInputWithMode('F#m'), { value: 10, mode: 'minor' });
    assert.deepStrictEqual(KeyName.parseKeyInputWithMode('C maj'), { value: 4, mode: 'major' });
    assert.deepStrictEqual(KeyName.parseKeyInputWithMode('C major'), { value: 4, mode: 'major' });
    // A bare name or a number states no mode.
    assert.deepStrictEqual(KeyName.parseKeyInputWithMode('B'), { value: 3, mode: null });
    assert.deepStrictEqual(KeyName.parseKeyInputWithMode('Bb'), { value: 2, mode: null });
    assert.deepStrictEqual(KeyName.parseKeyInputWithMode('7'), { value: 7, mode: null });
    // The round trip: every label in the key list parses to
    // its own value (a minor label also reports its mode; a
    // bare major label states none) and renders back to
    // itself.
    for (const e of KeyName.keyList()) {
        const parsed = KeyName.parseKeyInputWithMode(e.label);
        assert.strictEqual(parsed.value, e.value, 'parses ' + e.label);
        assert.strictEqual(parsed.mode, e.mode === 'minor' ? 'minor' : null, 'mode of ' + e.label);
        assert.strictEqual(KeyName.keyName(parsed.value, parsed.mode), e.label, 'renders ' + e.label);
    }
    // Junk is still rejected, in both parsers.
    for (const v of ['H', '0', '13', '', 'xyz', 'minor', 'm', null, undefined]) {
        assert.strictEqual(KeyName.parseKeyInputWithMode(v), null, JSON.stringify(v));
    }
});

test('minor keys render in short notation: G minor is Gm (Bruce, Dec 7, 2026)', () => {
    const expected = {
        1: 'Am', 2: 'Bbm', 3: 'Bm', 4: 'Cm', 5: 'Dbm', 6: 'Dm',
        7: 'Ebm', 8: 'Em', 9: 'Fm', 10: 'Gbm', 11: 'Gm', 12: 'Abm'
    };
    for (const [stored, name] of Object.entries(expected)) {
        assert.strictEqual(KeyName.keyName(stored, 'minor'), name, 'minor stored ' + stored);
        assert.strictEqual(KeyName.keyName(Number(stored), 'minor'), name, 'minor numeric ' + stored);
        assert.strictEqual(KeyName.MINOR_NAMES[stored], name, 'MINOR_NAMES ' + stored);
        // The major display of the same stored value is untouched.
        assert.strictEqual(KeyName.keyName(stored), KeyName.NAMES[stored], 'major stored ' + stored);
        assert.strictEqual(KeyName.keyName(stored, 'major'), KeyName.NAMES[stored], 'explicit major ' + stored);
    }
    // The decided case, spelled out: not 'Gmin', not 'G Minor', not bare 'G'.
    assert.strictEqual(KeyName.keyName(11, 'minor'), 'Gm');
    assert.strictEqual(KeyName.keyName(11, 'min'), 'Gm');
    assert.strictEqual(KeyName.keyName(11, 'm'), 'Gm');
});

test('minor rendering keeps the blank rules: 0, above 12, and non-numbers', () => {
    for (const v of [0, '0', 13, '13', 23, '', null, undefined, 'abc', NaN]) {
        assert.strictEqual(KeyName.keyName(v, 'minor'), '', 'minor ' + JSON.stringify(v));
    }
});

test('keyList: the selectable key list carries every major and every minor, Gm included', () => {
    const list = KeyName.keyList();
    assert.strictEqual(list.length, 24, '12 tonics x 2 modes');
    const labels = list.map(e => e.label);
    for (const name of ['A', 'Bb', 'B', 'C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab',
        'Am', 'Bbm', 'Bm', 'Cm', 'Dbm', 'Dm', 'Ebm', 'Em', 'Fm', 'Gbm', 'Gm', 'Abm']) {
        assert.ok(labels.includes(name), 'list includes ' + name);
    }
    assert.deepStrictEqual(list.find(e => e.label === 'Gm'), { value: 11, mode: 'minor', label: 'Gm' });
    assert.deepStrictEqual(list.find(e => e.label === 'G'), { value: 11, mode: 'major', label: 'G' });
    // Chromatic order, major before its minor, and every label
    // round-trips: the formatter renders it, the parser stores it.
    for (let i = 0; i < list.length; i++) {
        const e = list[i];
        assert.strictEqual(e.value, Math.floor(i / 2) + 1, 'order at ' + i);
        assert.strictEqual(e.mode, i % 2 === 0 ? 'major' : 'minor', 'mode order at ' + i);
        assert.strictEqual(KeyName.keyName(e.value, e.mode), e.label, 'renders ' + e.label);
        assert.strictEqual(KeyName.parseKeyInput(e.label), e.value, 'parses ' + e.label);
    }
});

test('dashboard: admin.html loads lib/keyname.js and its picker helpers delegate to it, Gm included', () => {
    // Dec 14, 2026 consolidation: the dashboard used to carry
    // copied PICKER_KEY_NAMES / PICKER_KEY_MINOR_NAMES tables
    // ("keep the two in sync"); it now loads the lib and the
    // picker helpers delegate, so there is nothing to drift.
    const fs = require('node:fs');
    const path = require('node:path');
    const vm = require('node:vm');
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin.html'), 'utf8');
    assert.ok(html.includes('/player/lib/keyname.js'), 'admin.html loads lib/keyname.js');
    assert.ok(!html.includes('PICKER_KEY_NAMES'), 'the copied tables are gone');
    const fn = html.match(/function pickerKeyName\(value, mode\) \{[\s\S]*?\n        \}/);
    assert.ok(fn, 'pickerKeyName(value, mode) present in admin.html');
    const listFn = html.match(/function pickerKeyList\(\) \{[\s\S]*?\n        \}/);
    assert.ok(listFn, 'pickerKeyList() present in admin.html');
    const sandbox = { window: { KaraokeKeyName: KeyName } };
    vm.createContext(sandbox);
    vm.runInContext([fn[0], listFn[0],
        'this.__name = pickerKeyName; this.__list = pickerKeyList;'].join('\n'), sandbox);
    assert.strictEqual(sandbox.__name(11, 'minor'), 'Gm');
    assert.strictEqual(sandbox.__name(11), 'G');
    assert.strictEqual(sandbox.__name(1, 'minor'), 'Am');
    assert.strictEqual(sandbox.__name(12, 'minor'), 'Abm');
    assert.strictEqual(sandbox.__name(0, 'minor'), '');
    assert.strictEqual(sandbox.__name(13, 'minor'), '');
    const list = sandbox.__list();
    assert.strictEqual(list.length, 24);
    const gm = list.find(e => e.label === 'Gm');
    assert.ok(gm && gm.value === 11 && gm.mode === 'minor', 'dashboard list carries Gm at value 11 minor');
    // The dashboard list and the player list are the same list.
    assert.deepStrictEqual(Array.from(list, e => e.label), KeyName.keyList().map(e => e.label));
});

test('parseKeyInput: junk is rejected so a typo never writes', () => {
    for (const v of ['H', '0', '13', '-1', '', '   ', 'xyz', 'minor', 'm', null, undefined]) {
        assert.strictEqual(KeyName.parseKeyInput(v), null, JSON.stringify(v));
    }
});
