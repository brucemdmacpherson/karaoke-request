// Show name and Announcement settings removed (Dec 8, 2026,
// Bruce): the ticker already carries the show name and any
// announcement, so the player Settings no longer offer a "Show
// name" or "Announcement" field, and the singer display no longer
// renders a message bar from them. This test scans the player
// files so the fields and their rendering cannot quietly return.
// Values a browser already stored under the old keys are simply
// ignored; there is nothing to migrate. Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const PLAYER_FILES = [
    path.join(ROOT, 'public', 'player', 'index.html'),
    path.join(ROOT, 'public', 'player', 'app.js'),
    path.join(ROOT, 'public', 'player', 'singer.html'),
    path.join(ROOT, 'public', 'player', 'singer.js')
];
const REMOVED_TOKENS = ['showName', 'announcement', 'messageBar'];

test('player has no Show name or Announcement setting and no message bar', () => {
    const offenders = [];
    for (const file of PLAYER_FILES) {
        const lines = fs.readFileSync(file, 'utf8').split('\n');
        lines.forEach((line, i) => {
            for (const token of REMOVED_TOKENS) {
                if (line.includes(token)) {
                    offenders.push(path.relative(ROOT, file) + ':' + (i + 1) + ': ' + line.trim());
                }
            }
        });
    }
    assert.deepStrictEqual(offenders, [],
        'the Show name and Announcement settings were removed on purpose (Dec 8, 2026); the ticker carries that information');
});

test('the rest of the Singer display settings are still present', () => {
    const settingsHtml = fs.readFileSync(PLAYER_FILES[0], 'utf8');
    assert.ok(settingsHtml.includes('id="bgImageInput"'), 'Background image field stays');
    assert.ok(settingsHtml.includes('id="bgVideoInput"'), 'Background video field stays');
    assert.ok(settingsHtml.includes('id="editOverlaysBtn"'), 'Edit Overlays button stays');
    assert.ok(settingsHtml.includes('id="tickerTextInput"'), 'Ticker settings stay');
    const singerHtml = fs.readFileSync(PLAYER_FILES[2], 'utf8');
    assert.ok(singerHtml.includes('id="tickerBar"'), 'the ticker still renders on the singer display');
});
