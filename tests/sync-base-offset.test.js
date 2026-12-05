// Tests for the baked-in +200 ms global lyrics offset
// (Bruce live on v3.9.58, Dec 5 2026): with both sync sliders
// at 0 the lyrics still ran 200 ms ahead of the audio on every
// track, so a fixed +200 ms base (lib/sync.js BASE_OFFSET_MS)
// now rides underneath the per-track and system offsets in the
// effective graphics offset. It is not a slider: the System
// sync slider still starts at / displays 0, and the per-offset
// -300..+300 clamps are unchanged (the base sits outside them).
// Effective = base + system + track, same sign convention as
// PR #87 (positive = graphics rendered later).
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const PLAYER = path.join(__dirname, '..', 'public', 'player');
const Sync = require(path.join(PLAYER, 'lib', 'sync.js'));
const appJs = fs.readFileSync(path.join(PLAYER, 'app.js'), 'utf8');

test('the base offset is a named +200 ms constant', () => {
    assert.equal(Sync.BASE_OFFSET_MS, 200);
});

test('effective offset includes the base with both sliders at 0', () => {
    assert.equal(Sync.effectiveWithBaseMs(0, 0), 200,
        'no slider input still shifts the graphics by the base');
    assert.equal(Sync.effectiveWithBaseMs(100, 50), 350, 'base + track + system');
    assert.equal(Sync.effectiveWithBaseMs(-200, 75), 75, 'slider values can cancel the base');
    // The plain slider sum is untouched (PR #87 semantics).
    assert.equal(Sync.effectiveOffsetMs(0, 0), 0);
    assert.equal(Sync.effectiveOffsetMs(100, 50), 150);
});

test('per-offset clamps are unchanged; the base is outside them', () => {
    assert.equal(Sync.effectiveWithBaseMs(999, 0), 500, 'track clamps to +300, base adds on top');
    assert.equal(Sync.effectiveWithBaseMs(0, -999), -100, 'system clamps to -300, base adds on top');
    assert.equal(Sync.effectiveWithBaseMs(300, 300), 800, 'the sum is still not clamped');
    assert.equal(Sync.clampOffsetMs(999), 300);
    assert.equal(Sync.clampOffsetMs(-999), -300);
});

test('graphics position at zero sliders moves by exactly the base', () => {
    const eff = Sync.effectiveWithBaseMs(0, 0);
    assert.equal(Sync.graphicsPositionSeconds(10, eff), 9.8,
        'audio at 10 s renders the graphics for 9.8 s (graphics 200 ms later)');
});

test('player wiring: the effective offset carries the base, the sliders do not', () => {
    assert.ok(appJs.includes('const LYRICS_BASE_OFFSET_MS'), 'app.js names the base constant');
    assert.ok(appJs.includes('SyncLib.effectiveWithBaseMs(trackSyncOffsetMs(), systemSyncOffsetMs())'),
        'effectiveSyncOffsetMs goes through the base-inclusive sum');
    assert.ok(appJs.includes('LYRICS_BASE_OFFSET_MS + trackSyncOffsetMs() + systemSyncOffsetMs()'),
        'the no-lib fallback adds the base too');
    // The sliders still show only their own values: updateSyncUI
    // writes the track and system offsets, never the effective.
    const upd = appJs.match(/function updateSyncUI\(\) \{[\s\S]*?\n\}/);
    assert.ok(upd, 'updateSyncUI exists');
    assert.ok(!upd[0].includes('effectiveSyncOffsetMs'), 'the slider UI never displays the base');
    assert.ok(!upd[0].includes('BASE_OFFSET'), 'the slider UI never displays the base');
    // The base reaches the singer display through the existing
    // broadcast of the effective offset (song and state).
    assert.ok(appJs.includes('syncOffsetMs: effectiveSyncOffsetMs()'),
        'broadcasts carry the base-inclusive effective offset');
});
