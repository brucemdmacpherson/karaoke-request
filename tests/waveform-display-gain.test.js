// Tests for the waveform DISPLAY headroom (Bruce live on
// v3.9.58, Dec 5 2026): every song's waveform looked blown
// out, almost solid, because computePeaks normalizes the
// loudest moment to full height and a mastered karaoke track
// sits near full scale for most of its length. The fix is
// display-only: the peaks DATA is unchanged, and the render
// scales each peak by DISPLAY_GAIN = 10^(-5/20) ~= 0.562
// (5 dB of headroom), so a full-scale peak reaches ~56% of
// the half-height instead of slamming the top.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const PLAYER = path.join(ROOT, 'public', 'player');
const APP_JS = fs.readFileSync(path.join(PLAYER, 'app.js'), 'utf8');
const Waveform = require(path.join(PLAYER, 'lib', 'waveform.js'));

test('display gain is exactly -5 dB', () => {
    assert.equal(Waveform.DISPLAY_GAIN_DB, -5);
    assert.ok(Math.abs(Waveform.DISPLAY_GAIN - Math.pow(10, -5 / 20)) < 1e-12,
        'gain is 10^(-5/20)');
    assert.ok(Math.abs(Waveform.DISPLAY_GAIN - 0.5623) < 0.001,
        'gain is about 0.562, got ' + Waveform.DISPLAY_GAIN);
});

test('scalePeakForDisplay scales and clamps', () => {
    assert.equal(Waveform.scalePeakForDisplay(0), 0);
    assert.ok(Math.abs(Waveform.scalePeakForDisplay(1) - Waveform.DISPLAY_GAIN) < 1e-12,
        'a full-scale peak draws at the gain, not at full height');
    assert.ok(Math.abs(Waveform.scalePeakForDisplay(0.5) - 0.5 * Waveform.DISPLAY_GAIN) < 1e-12);
    assert.equal(Waveform.scalePeakForDisplay(2), 1, 'over-unity peaks clamp to full height');
    assert.equal(Waveform.scalePeakForDisplay(-0.5), 0, 'negative peaks clamp to zero');
    assert.equal(Waveform.scalePeakForDisplay(NaN), 0, 'NaN peaks draw as silence');
    assert.equal(Waveform.scalePeakForDisplay(undefined), 0);
});

test('computePeaks is unchanged: peaks data still normalizes to full scale', () => {
    // A constant half-amplitude signal: the loudest moment is
    // 0.5, and normalization still brings it to 1.0 in the
    // DATA (the headroom lives only in the render scaling).
    const SR = 44100;
    const data = new Float32Array(SR);
    for (let i = 0; i < data.length; i++) data[i] = 0.5;
    const buffer = { numberOfChannels: 1, sampleRate: SR, duration: 1, getChannelData: () => data };
    const peaks = Waveform.computePeaks(buffer, 100);
    assert.equal(peaks.length, 100);
    assert.ok(Math.abs(Math.max.apply(null, peaks) - 1) < 1e-9,
        'peak data still reaches 1.0; only the drawing is scaled');
});

test('the render path applies the display scaling', () => {
    const m = APP_JS.match(/function drawWaveform\(\) \{[\s\S]*?\n\}/);
    assert.ok(m, 'expected drawWaveform in app.js');
    assert.ok(m[0].includes('Waveform.scalePeakForDisplay(peak) * (mid - dpr)'),
        'drawWaveform scales each peak for display');
    assert.ok(!m[0].includes('Math.max(dpr * 0.75, peak * (mid - dpr))'),
        'the old unscaled peak draw is gone');
});
