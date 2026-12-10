// The Creator pages were restyled to the MyKaraoke Video
// reference at Bruce's direction (Dec 9, 2026: "this creator
// doesn't look like the one i sent you for reference", full
// scope across all pages). The restyle is presentation and
// layout only; there is no DOM harness for these pages, so
// this test pins the shared studio palette and the editor's
// reference layout/colour scheme in the shipped sources, in
// the static style of tests/no-native-dialogs.test.js.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const PUB = path.join(__dirname, '..', 'creator-service', 'public');
const INDEX = fs.readFileSync(path.join(PUB, 'index.html'), 'utf8');
const EDITOR_HTML = fs.readFileSync(path.join(PUB, 'editor.html'), 'utf8');
const EDITOR_JS = fs.readFileSync(path.join(PUB, 'editor.js'), 'utf8');
const TITLECARD = fs.readFileSync(path.join(PUB, 'titlecard.html'), 'utf8');

test('all Creator pages share the near-black studio palette', () => {
    for (const [name, src] of [['index', INDEX], ['editor', EDITOR_HTML], ['titlecard', TITLECARD]]) {
        assert.ok(src.includes('background: #0a0a0f'), name + ' page uses the near-black background');
        assert.ok(src.includes('#17171f'), name + ' page uses the dark panel colour');
        assert.ok(src.includes('#7c3aed'), name + ' page uses the purple primary accent');
        assert.ok(!src.includes('#111827') && !src.includes('#1f2937'), name + ' page is off the old slate palette');
    }
});

test('the Sync Editor toolbar carries the reference accent classes', () => {
    assert.ok(EDITOR_HTML.includes('id="startSyncBtn" class="purple"'), 'Start Sync is purple');
    assert.ok(EDITOR_HTML.includes('id="resetFromBtn" class="orange"'), 'Reset From Current is orange');
    assert.ok(EDITOR_HTML.includes('id="resetAllBtn" class="red"'), 'Reset All is red');
    assert.ok(EDITOR_HTML.includes('id="saveBtn" class="green"'), 'Save is green');
    assert.ok(EDITOR_HTML.includes('id="shiftDownBtn" class="blue"'), 'Shift All -100ms is blue');
    assert.ok(EDITOR_HTML.includes('id="shiftUpBtn" class="blue"'), 'Shift All +100ms is blue');
});

test('the Sync Editor is one integrated screen: toolbar, lines left, preview centre, timeline strip last', () => {
    const toolbar = EDITOR_HTML.indexOf('id="startSyncBtn"');
    const lines = EDITOR_HTML.indexOf('id="lineList"');
    const preview = EDITOR_HTML.indexOf('id="preview"');
    const wave = EDITOR_HTML.indexOf('id="wave"');
    assert.ok(toolbar > -1 && lines > toolbar, 'toolbar sits above the line list');
    assert.ok(preview > lines, 'preview sits in the column beside the line list');
    assert.ok(wave > preview, 'the timeline strip sits below the preview');
    for (const id of ['playBtn', 'rateSel', 'stemSel', 'modeSel', 'zoomSlider', 'minimap', 'undoBtn', 'redoBtn', 'restoreBtn', 'downloadBtn']) {
        assert.ok(EDITOR_HTML.includes('id="' + id + '"'), id + ' survived the rearrangement');
    }
});

test('the editor canvas and preview use the reference colour scheme', () => {
    assert.ok(EDITOR_JS.includes("return '#16a34a';"), 'timeline blocks are green');
    assert.ok(EDITOR_JS.includes("'rgba(167,139,250,0.85)'"), 'the waveform is purple');
    assert.ok(EDITOR_JS.includes("'rgba(124,58,237,0.35)'"), 'the minimap bed is purple');
    assert.ok(EDITOR_JS.includes("ctx.strokeStyle = '#f8fafc';"), 'the playhead is white');
    assert.ok(EDITOR_JS.includes("wi < currentWord ? '#22c55e' : wi === currentWord ? '#facc15'"), 'preview: sung green, current word yellow');
    assert.ok(!EDITOR_JS.includes('#38bdf8'), 'the old sky-blue block colour is gone');
    assert.ok(!EDITOR_JS.includes('#475569'), 'the old slate waveform colour is gone');
});

test('the extraction progress bar survived the restyle, in studio green', () => {
    assert.ok(INDEX.includes('id="jobProgressFill"'), 'progress fill still exists');
    assert.ok(INDEX.includes('background:#22c55e'), 'progress fill is green now');
});
