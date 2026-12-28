// Sync Editor usability (Bruce, Dec 9, 2026): "when I manually
// set a time on a line, it's just a little chunk. I cannot zoom
// in far enough to grab the edge to extend it." Plus the
// preview bug from his screenshot: the big line rendered as
// "I'velearnedtoslamonthebrake" — #preview is a flex row and
// flex layout drops the whitespace-only text nodes that used
// to separate the word spans (and, it turned out live, also
// trims a space carried inside a span: the v0.8.0 separation
// is a flex column-gap instead). Plus the mover-bar round:
// the minimap click that never sought the audio, and the
// dedicated transport scrub bar. The model half (birth span
// in setLineStart, placeholder display blocks) is covered in
// tests/creator-editor.test.js; this file pins the page half
// statically, in the style of tests/no-native-dialogs.test.js.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const PUB = path.join(__dirname, '..', 'creator-service', 'public');
const EDITOR_HTML = fs.readFileSync(path.join(PUB, 'editor.html'), 'utf8');
const EDITOR_JS = fs.readFileSync(path.join(PUB, 'editor.js'), 'utf8');
const LIB = fs.readFileSync(path.join(__dirname, '..', 'creator-service', 'lib', 'editor.js'), 'utf8');

test('the zoom slider is a percentage of the opening fit zoom, 100% to the Max zoom setting', () => {
    // Bruce, Dec 10, 2026: the old slider was the raw
    // pxPerSec on a linear 4..3000 scale — "the zoom bar is
    // WAY too variable. The left should be 100%, and the
    // right of the bar should be maybe 200%." The hardcoded
    // cap then went 300%, 500%, 800%, one release per step,
    // before it became a per-machine setting defaulting to
    // 800%. The static HTML carries that default; the page
    // script re-bounds the slider from the stored setting.
    // The model half (the percent -> pxPerSec mapping) is
    // covered in tests/creator-editor.test.js; this pins
    // the page half.
    assert.ok(EDITOR_HTML.includes('id="zoomSlider" type="range" min="100" max="800" value="100"'), 'the slider runs 100% to the 800% default and starts at 100%');
    assert.ok(!EDITOR_HTML.includes('max="3000"'), 'the 3000 px/s ceiling is gone');
    assert.ok(!EDITOR_JS.includes('pxPerSec = parseFloat($(\'zoomSlider\').value)'), 'the slider value is no longer used as a raw pxPerSec');
    assert.ok(EDITOR_JS.includes('pxPerSec = E.zoomPxPerSec(basePxPerSec, parseFloat($(\'zoomSlider\').value), zoomMaxPercent)'), 'the slider percent maps through the model helper under the effective max');
    assert.ok(EDITOR_JS.includes('basePxPerSec = Math.max(4, $(\'wave\').clientWidth / Math.min(waveDuration, 60))'), 'load captures the fit zoom as the 100% base');
    assert.ok(EDITOR_JS.includes("$('zoomSlider').value = '100';"), 'load sets the slider to 100%');
    assert.ok(EDITOR_JS.includes('selTiming.start'), 'zoom anchors on the selected line');
    assert.ok(EDITOR_JS.includes('anchor - keepPx / pxPerSec'), 'the anchor keeps its on-screen pixel while zooming');
});

test('the Max zoom field rescales the slider in place and persists per machine', () => {
    // Bruce approved the spec Dec 10, 2026: "make the zoom
    // cap a setting instead of a release." The field sits
    // beside the slider (200% to 2000%, step 100, default
    // 800%), changing it re-bounds the slider in the same
    // session, and the value persists in localStorage on
    // the Creator origin.
    assert.ok(EDITOR_HTML.includes('id="zoomMaxInput" type="number" min="200" max="2000" step="100" value="800"'), 'the Max zoom field carries the setting bounds and the 800% default');
    assert.ok(EDITOR_JS.includes("const ZOOM_MAX_STORAGE_KEY = 'creatorEditorZoomMaxPercent';"), 'the persistence key is plainly named');
    assert.ok(EDITOR_JS.includes('localStorage.getItem(ZOOM_MAX_STORAGE_KEY)'), 'the stored setting is read at startup');
    assert.ok(EDITOR_JS.includes('let zoomMaxPercent = E.ZOOM_MAX_PERCENT;'), 'the setting starts at the 800% default');
    assert.ok(EDITOR_JS.includes('zoomMaxPercent = E.clampZoomMaxPercent(storedZoomMax)'), 'a stored value is clamped into the setting bounds');
    assert.ok(EDITOR_JS.includes("$('zoomSlider').max = String(zoomMaxPercent);"), 'the slider max is set from the setting');
    assert.ok(EDITOR_JS.includes("$('zoomMaxInput').addEventListener('change'"), 'the field has a change handler');
    assert.ok(EDITOR_JS.includes('localStorage.setItem(ZOOM_MAX_STORAGE_KEY, String(zoomMaxPercent))'), 'a change persists the new setting');
    assert.ok(EDITOR_JS.includes("if (parseFloat($('zoomSlider').value) > zoomMaxPercent)"), 'a zoom above the new max is detected');
    assert.ok(EDITOR_JS.includes("$('zoomSlider').value = String(zoomMaxPercent);"), 'that zoom clamps down to the new max');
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

test('the preview is the CDG canvas at the graphics resolution, not word spans (v0.8.30)', () => {
    // Bruce, Dec 22, 2026: the preview must reflect what the
    // actual CDG file will look like, so he can space the
    // lines the way he wants. The word-span preview this test
    // used to pin (and the whole flex whitespace saga it
    // carried: v0.7.0's dropped text nodes, v0.7.1's trimmed
    // in-span space, the column-gap mechanism) is replaced
    // by a canvas at the CDG graphics resolution painting
    // the compiled frame at the playhead. The frame-level
    // agreement with the compiled file is proven in
    // tests/creator-cdg-preview.test.js; this pins the page
    // wiring.
    assert.ok(EDITOR_HTML.includes('<canvas id="preview" width="300" height="216"></canvas>'), 'the preview is a 300x216 canvas');
    const m = EDITOR_HTML.match(/#preview\s*\{([^}]*)\}/);
    assert.ok(m, 'the #preview rule exists');
    assert.ok(/image-rendering:\s*pixelated/.test(m[1]), 'the scaled frame renders pixelated, like the real output');
    assert.ok(!/column-gap/.test(m[1]), 'the flex word-gap mechanism is gone with the spans');
    // v0.8.37: the pane paints the frame at the playhead
    // PLUS the build's timing shift — the compiled stream
    // is on package time (buffer + baseline) while the
    // editor's audio is the unpadded source, so the shift
    // is what makes the preview show the frame the
    // audience sees at the authored instant.
    assert.ok(EDITOR_JS.includes('previewPlayer.renderTo(previewCtx, (master.currentTime || 0) + CdgRender.TIMING_SHIFT_S)'), 'the pane paints the frame at the playhead, shifted onto package time');
    assert.ok(EDITOR_JS.includes('PkgBuild.compileLines'), 'the preview compiles the live session through the package assembly');
    assert.ok(EDITOR_JS.includes('PkgBuild.loadCardRender'), 'the preview renders the job card through the shared card assembly');
    assert.ok(!EDITOR_JS.includes('span.textContent = word.text;'), 'no word spans are built for the preview');
});

test('the minimap click seeks the audio, not just the window', () => {
    // The old handler only moved viewStart; the audio never
    // moved and the tick loop snapped the window back to the
    // playhead, which read as "the song restarts" on every
    // click. Pin that the click path computes a song time
    // from the click fraction and SEEKS it.
    const body = EDITOR_JS.slice(EDITOR_JS.indexOf('function minimapSeek'), EDITOR_JS.indexOf("$('minimap').addEventListener('pointermove'"));
    assert.ok(body.includes('const t = frac * dur;'), 'the click fraction becomes a song time');
    assert.ok(body.includes('seek(t);'), 'the minimap click seeks the audio to the clicked position');
    assert.ok(body.includes('viewStart'), 'the window still centres on the click');
    assert.ok(!EDITOR_JS.includes('frac * duration() - visibleSec() / 2'), 'the old window-only minimap math is gone');
});

test('a dedicated transport scrub bar sits by Play and seeks on input', () => {
    assert.ok(EDITOR_HTML.includes('id="scrubBar"'), 'the scrub bar is in the transport row');
    assert.ok(EDITOR_HTML.indexOf('id="scrubBar"') > EDITOR_HTML.indexOf('id="playBtn"'), 'the scrub bar sits beside the Play button');
    assert.ok(EDITOR_JS.includes("$('scrubBar').addEventListener('input'"), 'scrubbing seeks on input');
    assert.ok(EDITOR_JS.includes("seek((parseFloat($('scrubBar').value) / 1000) * dur);"), 'the scrub position maps to a song time and seeks it');
    assert.ok(EDITOR_JS.includes('if (!scrubbing && dur > 0)'), 'the tick loop does not fight the thumb while scrubbing');
});

test('editor: every time readout is plain seconds, matching the Set Start field', () => {
    // Bruce, Dec 9, 2026: the Set Start field takes plain
    // seconds (12.5), so the editor's readouts must speak
    // seconds too — no m:ss conversion in his head. fmt() is
    // the single formatter behind the transport readout and
    // the line-list badges.
    assert.ok(EDITOR_JS.includes('return t.toFixed(1);'),
        'fmt renders plain seconds with one decimal');
    assert.ok(!EDITOR_JS.includes('Math.floor(t / 60)'),
        'the m:ss minute split is gone from the editor');
    assert.ok(!EDITOR_JS.includes('--:--') && !EDITOR_HTML.includes('--:--'),
        'the m:ss-shaped placeholder is gone');
    assert.ok(EDITOR_JS.includes("return '--.-';"), 'the untimed placeholder is seconds-shaped');
    assert.ok(EDITOR_HTML.includes('>0.0 / 0.0</span>'),
        'the transport label starts in seconds before the first paint');
    // The Set Start field itself is unchanged: raw seconds in,
    // centisecond steps.
    assert.ok(EDITOR_JS.includes("startInput.type = 'number'; startInput.step = '0.01';"),
        'Set Start still takes raw seconds');
});

test('a block body press becomes a whole-block move once the pointer travels', () => {
    // Bruce, Dec 9, 2026: moving a word or line meant trimming
    // the front edge, then the back edge — "I think it should
    // be the center of the block." The page half: a press
    // inside a block arms a pending move; past the threshold
    // it drives the clamped model helpers; a press that never
    // travels stays a click (select + seek on release).
    assert.ok(EDITOR_JS.includes('let pendingMove = null'), 'the pending-move state exists');
    assert.ok(EDITOR_JS.includes('MOVE_THRESHOLD_PX'), 'a travel threshold separates click from move');
    assert.ok(EDITOR_JS.includes('C.moveWordBlock(session, pm.block.line, pm.block.word, step, duration(), pm.positions)'), 'words mode moves the whole word, border positions included');
    assert.ok(EDITOR_JS.includes('C.moveLineBy(session, pm.block.line, step, duration())'), 'lines mode moves the whole line');
    assert.ok(EDITOR_JS.includes('pm.applied += appliedNow'), 'the shift tracks what actually applied, so boundaries do not stick');
    assert.ok(EDITOR_JS.includes('else if (seekOnClick) seek(pm.block.start);'), 'an untravelled press still seeks to the block start');
    assert.ok(EDITOR_JS.includes("if (pm.block.placeholder && pm.block.word >= 0)"), 'a placeholder body stamps real before moving, like an edge grab');
    assert.ok(EDITOR_JS.includes("'grabbing'"), 'the cursor shows the move while it runs');
    assert.ok(EDITOR_JS.includes("hit.edge ? 'ew-resize' : 'grab'"), 'hover cursor separates edge trims from body moves');
});

test('word drags carry the border rule: drawn positions snapshot in, model clamps', () => {
    // Bruce, Dec 15, 2026: a dragged word may not overlap its
    // neighbours — the words before and after it in the song,
    // across line boundaries included — while whole-line
    // drags stay free to overlap. The clamp lives in the
    // model (lib/creator.js); this pins the page half: each
    // words-mode drag snapshots the untimed words' drawn
    // placeholder positions from the editor model (after any
    // placeholder stamp makes the grabbed word real) and
    // hands them to the model calls, and lines mode / pip
    // drags get no snapshot and no clamp.
    assert.ok(EDITOR_JS.includes('drag.positions = (mode === \'words\' && hit.edge !== \'pip\')'),
        'an edge grab snapshots positions for words mode only, pips excluded');
    assert.ok(EDITOR_JS.includes('pm.positions = E.placeholderPositions(session, duration());'),
        'a body move snapshots positions at activation, after its stamp');
    assert.ok(EDITOR_JS.includes('C.moveWordEdge(session, block.line, block.word, edge, t, drag.positions)'),
        'the edge drag passes its snapshot to the model');
    assert.ok(EDITOR_JS.includes("E.placeholderPositions(session, duration())"),
        'the snapshot is the editor model\'s own placeholder derivation');
    assert.ok(EDITOR_JS.includes('C.moveLineBy(session, pm.block.line, step, duration())'),
        'lines-mode body moves keep the old call: no positions, no clamp');
    assert.ok(EDITOR_JS.includes('E.moveCountInPip(session, block.line, block.word, t, duration());'),
        'pip drags keep their own clamped helper, untouched');
});

test('only lines over the CDG character guide are flagged, with the overage', () => {
    // Bruce, Dec 10, 2026: no character count on every line —
    // only a flag on lines over the renderer's limit, stating
    // HOW MANY characters over ("7 over"). The limit itself
    // is derived in the renderer (safe width / measured
    // character width) and pinned in
    // tests/creator-package.test.js; this pins the page half:
    // the shared value, the overage-only badge, its styling.
    assert.ok(EDITOR_HTML.includes('<script src="cdgrender-lib.js"></script>'), 'the editor page loads the renderer module');
    assert.ok(EDITOR_HTML.indexOf('cdgrender-lib.js') < EDITOR_HTML.indexOf('src="editor.js"'), 'the renderer loads before the editor script that reads it');
    assert.ok(EDITOR_JS.includes('CdgRender.lineCharLimit('), 'the page reads the shared limit, never a local copy');
    assert.ok(EDITOR_JS.includes('PkgBuild.rasterizeWordCanvas'), 'the limit is measured through the package builder\'s rasterizer, so it tracks the shipped lyric font');
    assert.ok(EDITOR_JS.includes("const over = lineLimit ? (line.text || '').length - lineLimit : 0;"), 'the overage is text length minus the limit');
    assert.ok(EDITOR_JS.includes('if (over > 0)'), 'a line at or under the limit gets no flag');
    assert.ok(EDITOR_JS.includes("chars.textContent = over + ' over';"), 'the flag states the overage number');
    assert.ok(EDITOR_JS.includes("chars.className = 'lchars';"), 'the flag is a styled badge');
    assert.ok(/\.lineRow \.lchars\s*\{[^}]*background:\s*#dc2626/.test(EDITOR_HTML), 'the badge has its own in-page styling');
    assert.ok(!EDITOR_JS.includes('chars.textContent = (line.text'), 'no per-line character count is shown on within-limit lines');
});

test('line tools offer add above, move up/down, and space pips evenly on count-in lines', () => {
    // Bruce, Dec 15, 2026: an intro count-in belongs BEFORE
    // the first sung line, but only add-below existed, and a
    // hand-made count-in's pips came out uneven, overlapping
    // and partly untimed. The page half: the new tools ride
    // the same commitEdit history path as every other edit,
    // and the space-evenly button shows on count-in lines
    // only. The model half is covered in
    // tests/creator-editor.test.js.
    assert.ok(EDITOR_JS.includes("mkBtn('Add above'"), 'an Add above button exists');
    assert.ok(EDITOR_JS.includes("E.addLineAbove(session, li, '', duration())"), 'add above goes through the model with the song duration for count-in stamping');
    assert.ok(EDITOR_JS.includes("mkBtn('Add below'") && EDITOR_JS.includes("E.addLineBelow(session, li, '', duration())"), 'add below passes the duration too');
    assert.ok(EDITOR_JS.includes("mkBtn('Move up'") && EDITOR_JS.includes('E.moveLine(session, li, -1)'), 'move up swaps with the line above');
    assert.ok(EDITOR_JS.includes("mkBtn('Move down'") && EDITOR_JS.includes('E.moveLine(session, li, 1)'), 'move down swaps with the line below');
    assert.ok(EDITOR_JS.includes('if (E.isCountInLine(line.text))'), 'the space-evenly button is gated on count-in lines');
    assert.ok(EDITOR_JS.includes("mkBtn('Space pips evenly'"), 'a Space pips evenly button exists');
    assert.ok(EDITOR_JS.includes('E.spaceCountInEvenly(session, li, duration())'), 'space-evenly re-stamps through the model');
    assert.ok(EDITOR_JS.includes('E.editLineText(session, li, textInput.value, duration())'), 'typing text passes the duration so a fresh count-in line stamps its pips');
    assert.ok(LIB.includes('function addLineAbove(session, lineIdx, text, durationSec)'), 'the model has addLineAbove');
    assert.ok(LIB.includes('function moveLine(session, lineIdx, direction)'), 'the model has moveLine');
    assert.ok(LIB.includes('function spaceCountInEvenly(session, lineIdx, durationSec)'), 'the model has spaceCountInEvenly');
});

test('count-in pips draw and hit-test as slim handles at their start, dragged as pips', () => {
    // The waveform half of the pip cleanup: in Words mode a
    // count-in word block is a fixed-width handle at its
    // start (its span width is what made pips un-grabbable),
    // a hit on the handle is a pip drag routed to the
    // model's pip move, and sung-word geometry is untouched
    // (the span formula still lives in blockGeom).
    assert.ok(EDITOR_JS.includes('const PIP_HANDLE_PX = 6;'), 'the handle width is a fixed pixel constant');
    assert.ok(EDITOR_JS.includes('function blockGeom(block)'), 'draw and hit-test share one geometry helper');
    assert.ok(EDITOR_JS.includes('block.countIn) return { x1, x2: x1 + PIP_HANDLE_PX };'), 'a count-in word block takes handle geometry');
    assert.ok(EDITOR_JS.includes('Math.max(x1 + 6,'), 'sung blocks keep their span geometry');
    assert.ok(EDITOR_JS.includes("edge: 'pip'"), 'a hit on a pip handle is a pip drag, not an edge trim or body move');
    assert.ok(EDITOR_JS.includes("else if (edge === 'pip')"), 'the drag loop routes pips separately');
    assert.ok(EDITOR_JS.includes('E.moveCountInPip(session, block.line, block.word, t, duration())'), 'a pip drag moves the pip start through the model');
    assert.ok(LIB.includes('function moveCountInPip(session, lineIdx, wordIdx, newStart, durationSec)'), 'the model has moveCountInPip');
});

test('the lines-mode edges re-fit the line\'s words into equal shares', () => {
    // Bruce, Dec 21, 2026: "when I size a line, it needs to
    // automatically change the borders of the words to
    // equally fit. Right now, it adjusts the words
    // inconsistently." The model half (equal-share tiling,
    // per-word floor) is covered in tests/creator-editor.test.js;
    // this pins the page half: EITHER lines-mode edge drives
    // its fit helper (the other edge anchors), the body drag
    // is what moves a whole line, and the proportional
    // scaler the fit replaced is gone from both files.
    assert.ok(LIB.includes('function fitLineEnd(session, lineIdx, newEndSec)'), 'the end-edge fit helper exists in the model');
    assert.ok(LIB.includes('function fitLineStart(session, lineIdx, newStartSec)'), 'the start-edge fit helper exists in the model');
    assert.ok(LIB.includes('MIN_WORD_SCALE_SEC = 0.15'), 'the per-word shrink floor is 0.15 s of real time, not screen space');
    assert.ok(EDITOR_JS.includes('E.fitLineEnd(session, block.line, t);'), 'the lines-mode end drag calls the end fit');
    assert.ok(EDITOR_JS.includes('E.fitLineStart(session, block.line, t);'), 'the lines-mode start drag calls the start fit');
    assert.ok(!EDITOR_JS.includes('scaleLineEnd') && !LIB.includes('function scaleLineEnd'), 'the proportional scaler is gone');
    assert.ok(!EDITOR_JS.includes("C.moveWordEdge(session, block.line, wi, 'end', t)"), 'the last-word-only end drag stays gone');
});

test('reset line clears timings only; reset all lines clears every line; restore still restores', () => {
    // Bruce, Dec 21, 2026: Reset line takes the line back
    // to nothing, NOT back to what the sync produced, and
    // a Reset All Lines button does the same for the whole
    // song. The model half (clearLineTimings / clearTimings
    // clear stamps and keep words) is covered in
    // tests/creator-editor.test.js; this pins the page
    // half: the per-line button calls the clear, never the
    // draft restore; the toolbar button is labelled Reset
    // All Lines and clears from line 0; and the separate
    // Restore button keeps the draft-restore path.
    assert.ok(EDITOR_JS.includes("mkBtn('Reset line'"), 'a per-line Reset line button exists');
    assert.ok(EDITOR_JS.includes('E.clearLineTimings(session, li); commitEdit();'), 'reset line clears the line\'s timings through the model');
    assert.ok(!EDITOR_JS.includes('E.restoreLineFromDraft(session, draft, li)'), 'reset line no longer restores the draft');
    assert.ok(EDITOR_HTML.includes('id="resetAllBtn" class="red">Reset All Lines</button>'), 'the toolbar button is labelled Reset All Lines');
    assert.ok(EDITOR_JS.includes("E.clearTimings(session, 0); commitEdit();"), 'reset all lines clears from the first line');
    assert.ok(EDITOR_JS.includes('E.restoreFromDraft(session, draft, 0); commitEdit();'), 'the Restore button still restores the draft');
    assert.ok(LIB.includes('function restoreLineFromDraft(session, draft, lineIdx)'), 'the model keeps the per-line draft restore behind Restore');
});
