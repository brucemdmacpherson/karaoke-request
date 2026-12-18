// Edit Queue Entry pitch dropdown (Bruce, Dec 9, 2026):
// editing a Tonight's Rotation entry showed Pitch as a free
// text box while every other pitch field in the app (the
// singer request form's #reqPitch, the dashboard manual
// add's #smPitch) is the -5..+5 dropdown from the pitch spec
// (range -5 to +5 in 1-semitone steps, positives spelled
// with the plus sign). The dialog now carries the identical
// select under the same id, so the open/save code keeps
// working; a stored pitch is normalized to the matching
// option value on open (pitchOptionValue), because a queue
// item's pitch can arrive as a number or without the plus
// sign and a <select> set to a value it does not carry
// selects nothing. These tests pin:
//   1. #editQueuePitch is a <select> whose option set
//      (values AND labels) is identical to #smPitch and
//      #reqPitch, and the old text input is gone.
//   2. pitchOptionValue normalization: 2 -> "+2",
//      "-2" -> "-2", 0 -> "0", out-of-range and unreadable
//      values -> "0".
//   3. The open -> save round trip through real select
//      semantics: the value saveEditQueue would store is
//      always one of the canonical option values, in the
//      same spelling the other pitch paths store.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const ADMIN_HTML = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
const INDEX_HTML = fs.readFileSync(path.join(ROOT, 'public', 'venueid.html'), 'utf8');

function selectBlock(html, id) {
    const start = html.indexOf('<select id="' + id + '"');
    assert.ok(start >= 0, 'select present: #' + id);
    const end = html.indexOf('</select>', start);
    assert.ok(end > start, 'select closes: #' + id);
    return html.slice(start, end);
}

function optionsOf(html, id) {
    const block = selectBlock(html, id);
    const out = [];
    const re = /<option\s+value="([^"]*)"[^>]*>([^<]*)<\/option>/g;
    let m;
    while ((m = re.exec(block)) !== null) out.push({ value: m[1], label: m[2] });
    return out;
}

function extractFunction(src, name) {
    const marker = 'function ' + name + '(';
    const fnStart = src.indexOf(marker);
    assert.ok(fnStart >= 0, 'function present: ' + name);
    let depth = 0;
    let i = src.indexOf('{', fnStart);
    const open = i;
    for (; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}') { depth--; if (depth === 0) break; }
    }
    assert.ok(depth === 0 && i > open, 'balanced function body for ' + name);
    return src.slice(fnStart, i + 1);
}

const pitchOptionValue = new Function(
    extractFunction(ADMIN_HTML, 'pitchOptionValue') +
    '\nreturn pitchOptionValue;'
)();

const EXPECTED_OPTIONS = [
    { value: '-5', label: '-5' }, { value: '-4', label: '-4' },
    { value: '-3', label: '-3' }, { value: '-2', label: '-2' },
    { value: '-1', label: '-1' }, { value: '0', label: '0 (Original)' },
    { value: '+1', label: '+1' }, { value: '+2', label: '+2' },
    { value: '+3', label: '+3' }, { value: '+4', label: '+4' },
    { value: '+5', label: '+5' }
];

test('the reference pitch selects carry the spec option set', () => {
    assert.deepStrictEqual(optionsOf(ADMIN_HTML, 'smPitch'), EXPECTED_OPTIONS);
    assert.deepStrictEqual(optionsOf(INDEX_HTML, 'reqPitch'), EXPECTED_OPTIONS);
});

test('edit queue pitch is a select with the identical option set', () => {
    assert.deepStrictEqual(optionsOf(ADMIN_HTML, 'editQueuePitch'), EXPECTED_OPTIONS);
    assert.ok(!ADMIN_HTML.includes('<input id="editQueuePitch"'),
        'the old pitch text input is gone');
    assert.ok(!ADMIN_HTML.includes('placeholder="0, +2, -1..."'),
        'the old free-text placeholder is gone');
});

test('pitchOptionValue normalizes stored pitches to option values', () => {
    const cases = [
        [2, '+2'], ['2', '+2'], ['+2', '+2'],
        [-2, '-2'], ['-2', '-2'],
        [0, '0'], ['0', '0'], ['+0', '0'], ['-0', '0'],
        [5, '+5'], ['+5', '+5'], [-5, '-5'], ['-5', '-5'],
        [' -3 ', '-3'], [' +4 ', '+4'],
        [6, '0'], [-6, '0'], [99, '0'],
        ['abc', '0'], ['', '0'], [null, '0'], [undefined, '0'], ['+', '0']
    ];
    for (const [input, expected] of cases) {
        assert.strictEqual(pitchOptionValue(input), expected,
            'pitchOptionValue(' + JSON.stringify(input) + ')');
    }
});

// A minimal stand-in for a real <select>'s value semantics:
// assigning a value the control does not carry leaves it
// with no selection (value ''), which is exactly why the
// open path normalizes first.
function fakeSelect(optionValues) {
    return {
        _value: '',
        set value(v) { this._value = optionValues.includes(String(v)) ? String(v) : ''; },
        get value() { return this._value; }
    };
}

test('open then save round-trips a stored pitch in canonical spelling', () => {
    const values = EXPECTED_OPTIONS.map(o => o.value);
    const roundTrips = [
        [2, '+2'], ['2', '+2'], ['+2', '+2'], [-2, '-2'], ['-2', '-2'],
        [0, '0'], ['0', '0'], [5, '+5'], [-5, '-5'],
        [7, '0'], ['junk', '0'], [null, '0'], [undefined, '0']
    ];
    for (const [stored, expected] of roundTrips) {
        const sel = fakeSelect(values);
        sel.value = pitchOptionValue(stored); // openEditQueueModal
        const saved = sel.value || '0';       // saveEditQueue
        assert.strictEqual(saved, expected,
            'round trip of stored ' + JSON.stringify(stored));
        assert.ok(values.includes(saved), 'saved value is a real option value');
    }
});

test('the dialog wiring uses the normalizer on open and the field on save', () => {
    assert.ok(ADMIN_HTML.includes(
        "document.getElementById('editQueuePitch').value = pitchOptionValue(item.pitch);"),
        'openEditQueueModal normalizes the stored pitch into the select');
    assert.ok(ADMIN_HTML.includes(
        "pitch: document.getElementById('editQueuePitch').value || '0'"),
        'saveEditQueue stores the select value, the spelling the other pitch paths store');
});
