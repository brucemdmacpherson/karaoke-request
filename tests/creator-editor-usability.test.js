// Sync Editor usability (Bruce, Dec 9, 2026): "when I manually
// set a time on a line, it's just a little chunk. I cannot zoom
// in far enough to grab the edge to extend it." Plus the
// preview bug from his screenshot: the big line rendered as
// "I'velearnedtoslamonthebrake" — #preview is a flex row and
// flex layout drops the whitespace-only text nodes that used
// to separate the word spans. The model half (birth span in
// setLineStart) is covered in tests/creator-editor.test.js;
// this file pins the page half statically, in the style of
// tests/no-native-dialogs.test.js. Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const PUB = path.join(__dirname, '..', 'creator-service', 'public');
const EDITOR_HTML = fs.readFileSync(path.join(PUB, 'editor.html'), 'utf8');
const EDITOR_JS = fs.readFileSync(path.join(PUB, 'editor.js'), 'utf8');
const LIB = fs.readFileSync(path.join(__dirname, '..', 'creator-service', 'lib', 'editor.js'), 'utf8');

test('the zoom goes an order of magnitude deeper than before', () => {
    assert.ok(EDITOR_HTML.includes('id="zoomSlider" type="range" min="4" max="3000"'), 'zoom slider max is 3000 px/s');
    assert.ok(!EDITOR_HTML.includes('max="300"'), 'the old 300 px/s ceiling is gone');
    assert.ok(EDITOR_JS.includes('selTiming.start'), 'zoom anchors on the selected line');
    assert.ok(EDITOR_JS.includes('anchor - keepPx / pxPerSec'), 'the anchor keeps its on-screen pixel while zooming');
});

test('edge handles have a minimum on-screen grab width, nearest edge wins', () => {
    assert.ok(EDITOR_JS.includes('const GRAB_PX = 8;'), 'the grab width is a pixel constant, not a time tolerance');
    assert.ok(EDITOR_JS.includes('dStart < hitDist') && EDITOR_JS.includes('dEnd < hitDist'), 'the nearest edge wins across blocks');
    assert.ok(!EDITOR_JS.includes('edgeTol'), 'the old time-space edge tolerance is gone');
    assert.ok(EDITOR_JS.includes('Math.max(x1 + 6,'), 'blocks draw at least 6 px wide so the handles have something to sit on');
});

test('the birth span lives in the model, guarded against stomping real ends', () => {
    assert.ok(LIB.includes('function ensureLineSpan(session, lineIdx)'), 'ensureLineSpan exists');
    assert.ok(LIB.includes('MIN_LINE_SPAN_SEC = 2'), 'the last-line fallback span is 2 s');
    assert.ok(LIB.includes('timing.end - timing.start > SLIVER_SEC'), 'a line with a real end is left alone');
});

test('preview words carry their space inside the span (flex drops bare text nodes)', () => {
    assert.ok(EDITOR_JS.includes("span.textContent = word.text + (wi < line.words.length - 1 ? ' ' : '');"), 'the space rides inside the word span');
    assert.ok(!EDITOR_JS.includes("createTextNode(' ')"), 'no whitespace-only text nodes are appended between words');
    assert.ok(EDITOR_HTML.includes('flex-wrap: wrap'), 'the preview wraps long lines between words');
});
