// Ticker size slider (Bruce, Dec 6, 2026): Bruce installed
// v3.9.66, liked the ticker at the #140 size as a starting
// point, and wants it bigger, with a slider in the player's
// Ticker settings to make adjusting it easy.
//
// Design under test:
//   - The setting is tickerSize, a PERCENTAGE of the shared
//     base definition on :root in singer.html (text
//     max(24px, 3.4vw); bar the rendered line (text size x
//     LINE_HEIGHT 1.2) plus 6 px, so 3 px
//     of background sits above the line and 3 px below).
//     PR #140's original base grew with the viewport height
//     (vh); the growth term was rebased to the stage width
//     (vw), which is what the stage itself scales with, after
//     the vh terms proved to sit below the pixel floors in the
//     preview and at 720p. 100 is the default and reproduces
//     the base rendering exactly; the range is 50..200.
//   - lib/ticker.js owns the math: clampSize cleans the stored
//     value, sizeVars scales BOTH terms of the text value by
//     the same factor and derives the bar from the scaled text
//     (calc(<text> * LINE_HEIGHT + 6px)), so the width growth survives at
//     every size and the padding around the line never moves.
//     (Before Dec 7, 2026 the bar scaled as its own max() at
//     exactly twice the text; Bruce found the empty band too
//     tall, so the 2:1 proportion is gone.)
//   - singer.js applies the variables as inline properties on
//     the root element wherever settings land (the settings
//     broadcast and the queue broadcast), so the singer window
//     and the embedded preview (the same page) resize together,
//     live, while every consumer (bar height, text size,
//     content reserve, status offset) keeps reading the same
//     two variables.
//   - app.js persists tickerSize per venue like the other
//     ticker settings (it is NOT in GLOBAL_SETTING_KEYS),
//     paints the slider and its percentage readout in
//     applySettingsToUI, and saves on slider input.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const PLAYER = path.join(__dirname, '..', 'public', 'player');
const Ticker = require(path.join(PLAYER, 'lib', 'ticker.js'));
const singerHtml = fs.readFileSync(path.join(PLAYER, 'singer.html'), 'utf8');
const singerJs = fs.readFileSync(path.join(PLAYER, 'singer.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(PLAYER, 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(PLAYER, 'app.js'), 'utf8');

test('clampSize: default, rounding, and clamping to the slider range', () => {
    assert.strictEqual(Ticker.SIZE_DEFAULT, 100);
    assert.strictEqual(Ticker.SIZE_MIN, 50);
    assert.strictEqual(Ticker.SIZE_MAX, 200);
    assert.strictEqual(Ticker.clampSize(undefined), 100, 'unset is the default');
    assert.strictEqual(Ticker.clampSize(null), 100);
    assert.strictEqual(Ticker.clampSize('loud'), 100, 'non-numeric is the default');
    assert.strictEqual(Ticker.clampSize(100), 100);
    assert.strictEqual(Ticker.clampSize(137.6), 138, 'stored values are rounded');
    assert.strictEqual(Ticker.clampSize(20), 50, 'below the range clamps to the minimum');
    assert.strictEqual(Ticker.clampSize(999), 200, 'above the range clamps to the maximum');
    assert.strictEqual(Ticker.clampSize('150'), 150, 'numeric strings are accepted');
});

test('sizeVars at 100 percent reproduces the base definition exactly', () => {
    const vars = Ticker.sizeVars(100);
    assert.strictEqual(vars.fontSize, 'max(24px, 3.4vw)');
    assert.strictEqual(vars.barHeight, 'calc(max(24px, 3.4vw) * 1.2 + 6px)');
    assert.strictEqual(Ticker.sizeVars(undefined).barHeight, 'calc(max(24px, 3.4vw) * 1.2 + 6px)',
        'an unset size is the base definition');
    // And that is the same sizing singer.html carries as its
    // static :root default (the bar there is the font variable
    // plus the same 6 px), so the default setting changes
    // nothing.
    assert.ok(singerHtml.includes(':root { --ticker-bar-height: calc(var(--ticker-font-size) * var(--ticker-line-height) + 6px); --ticker-font-size: max(24px, 3.4vw); --ticker-line-height: 1.2; --ticker-bottom-inset: 5px; }'),
        'singer.html static default is the same sizing as sizeVars(100)');
});

test('sizeVars scales both terms of the text value by the one factor and derives the bar from it', () => {
    assert.deepStrictEqual(Ticker.sizeVars(200), {
        barHeight: 'calc(max(48px, 6.8vw) * 1.2 + 6px)', fontSize: 'max(48px, 6.8vw)'
    });
    assert.deepStrictEqual(Ticker.sizeVars(50), {
        barHeight: 'calc(max(12px, 1.7vw) * 1.2 + 6px)', fontSize: 'max(12px, 1.7vw)'
    });
    assert.deepStrictEqual(Ticker.sizeVars(150), {
        barHeight: 'calc(max(36px, 5.1vw) * 1.2 + 6px)', fontSize: 'max(36px, 5.1vw)'
    });
    // Out-of-range requests land on the clamped extremes.
    assert.deepStrictEqual(Ticker.sizeVars(1000), Ticker.sizeVars(200));
    assert.deepStrictEqual(Ticker.sizeVars(1), Ticker.sizeVars(50));
    // No float noise in the CSS at awkward percentages.
    assert.deepStrictEqual(Ticker.sizeVars(105), {
        barHeight: 'calc(max(25.2px, 3.57vw) * 1.2 + 6px)', fontSize: 'max(25.2px, 3.57vw)'
    });
});

test('the bar is the rendered line plus a constant 6 px at every size', () => {
    // Dec 7, 2026: the line the browser renders is the font
    // size x LINE_HEIGHT (see lib/ticker.js: a 1 em line box
    // clips the fonts' 1.12-1.19 em glyph box), so the bar is
    // that line plus the constant pad, and the pad itself is
    // never a proportion of the size.
    assert.strictEqual(Ticker.BAR_PAD_PX, 6, 'the padding constant is 6 px total (3 px a side)');
    assert.strictEqual(Ticker.LINE_HEIGHT, 1.2, 'the line-height constant matches singer.html');
    for (const pct of [50, 75, 100, 125, 160, 200]) {
        const vars = Ticker.sizeVars(pct);
        assert.strictEqual(vars.barHeight, 'calc(' + vars.fontSize + ' * ' + Ticker.LINE_HEIGHT + ' + 6px)',
            pct + '%: bar height is the scaled line (font x LINE_HEIGHT) plus the constant 6 px');
    }
});

test('the slider lives in the Ticker settings, with a percentage readout', () => {
    const field = indexHtml.match(/<div class="field"><label>Ticker size <input type="range" id="tickerSizeSlider"[^>]*> <span id="tickerSizeValue" class="value">100%<\/span><\/label><\/div>/);
    assert.ok(field, 'ticker size slider field with readout, in the settings form');
    const slider = indexHtml.match(/<input type="range" id="tickerSizeSlider"[^>]*>/)[0];
    assert.ok(slider.includes('min="50"') && slider.includes('max="200"'),
        'the slider spans the clamp range: ' + slider);
    assert.ok(slider.includes('value="100"'), 'the slider starts at the default');
    // It sits with the other ticker fields, after the count.
    assert.ok(indexHtml.indexOf('id="tickerSizeSlider"') > indexHtml.indexOf('id="tickerCountInput"'),
        'the slider is in the Ticker section, after the next-singers count');
});

test('app.js: tickerSize is a per-venue setting with the 100 default', () => {
    assert.ok(appJs.includes('tickerSize: 100,'), 'DEFAULT_SETTINGS carries tickerSize: 100');
    const globalKeys = appJs.match(/const GLOBAL_SETTING_KEYS = \{[^}]*\}/)[0];
    assert.ok(!globalKeys.includes('tickerSize'),
        'tickerSize is NOT a global setting, so venueSettingKey namespaces it per venue');
    // The slider saves on input (live, like the volume sliders),
    // and the settings UI paints slider + readout from the setting.
    assert.ok(appJs.includes("saveSetting('tickerSize', Number(tickerSizeSlider.value))"),
        'slider input saves the setting (saveSetting persists + broadcasts)');
    assert.ok(appJs.includes("set('tickerSizeSlider', tickerSizeLevel());"),
        'applySettingsToUI paints the slider from the setting');
    assert.ok(appJs.includes('function updateTickerSizeLabel()'),
        'the percentage readout has its own updater, called from applySettingsToUI');
    // The dashboard ticker command can carry the size too, on the
    // same saveSetting path as count/format.
    assert.ok(appJs.includes("if (cmd.size !== undefined) await saveSetting('tickerSize', cmd.size);"),
        'dashboard ticker commands can set the size');
});

test('singer.js consumes the setting into the shared variables wherever settings land', () => {
    assert.ok(singerJs.includes('function applyTickerSize()'),
        'singer.js has the size applier');
    assert.ok(singerJs.includes("rootStyle.setProperty('--ticker-bar-height', vars.barHeight);"),
        'the bar variable is set from sizeVars');
    assert.ok(singerJs.includes("rootStyle.setProperty('--ticker-font-size', vars.fontSize);"),
        'the font variable is set from sizeVars');
    assert.ok(singerJs.includes('window.Ticker.sizeVars(settings ? settings.tickerSize : undefined)'),
        'the value comes from the broadcast settings, through the shared lib math');
    // Both settings entry points apply it: the settings broadcast
    // handler and the queue broadcast (which also carries settings).
    const applySettingsBody = singerJs.slice(singerJs.indexOf('function applySettings(s)'),
        singerJs.indexOf('function applySettings(s)') + 200);
    assert.ok(applySettingsBody.includes('applyTickerSize();'),
        'the settings broadcast applies the size');
    const queueBody = singerJs.slice(singerJs.indexOf('function applyQueue(msg)'),
        singerJs.indexOf('function applyQueue(msg)') + 700);
    assert.ok(queueBody.includes('applyTickerSize();'),
        'the queue broadcast applies the size');
    // The consumers still read the variables, so a size change
    // moves the layout with it (also pinned by ticker-size.test.js).
    assert.ok(singerHtml.includes('#content { position: relative; z-index: 1; height: calc(100vh - var(--ticker-bar-height) - var(--ticker-bottom-inset));'),
        'the content reserve still tracks the bar variable');
    assert.ok(singerHtml.includes('bottom: calc(var(--ticker-bar-height) + var(--ticker-bottom-inset) + 16px)'),
        'the status offset still tracks the bar variable');
});
