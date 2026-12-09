// Ticker speed slider (Bruce, Dec 8, 2026, during the Village
// Idiot show): "Also need a ticker scroll speed adjuster.
// Whatever you think is best. It's too fast."
//
// Design under test:
//   - Before this change the ticker's pace was fixed in
//     singer.js: the strip's duration was its character length
//     over about 40 characters per second, floored at 15
//     seconds, with no setting anywhere.
//   - The setting is tickerSpeed, a PERCENTAGE of that base
//     pace, driven by a slider in the player's Ticker settings
//     (50..150 in 5% steps, with a percentage readout), saved
//     per venue through the same saveSetting path as the
//     ticker size slider beside it.
//   - The DEFAULT when unset is 70, deliberately slower than
//     the old pace, because Bruce finds the current speed too
//     fast; existing venues with nothing saved get 70 too.
//   - lib/ticker.js owns the math beside the size math:
//     clampSpeed cleans the stored value (50..150, default
//     70), and scrollSeconds divides the base duration by the
//     multiplier, so the duration scales INVERSELY with the
//     percentage (70% is a longer, slower scroll than 100%;
//     150% is shorter and faster). The 15-second floor applies
//     to the base duration, before the scaling.
//   - singer.js feeds scrollSeconds the built strip's length
//     and the venue's setting, and a speed-only change
//     invalidates the built strip (keeping the elapsed offset,
//     the applyTickerSize handoff) so the new pace lands on
//     the live display instead of waiting for the ticker text
//     to change.
//   - Only the speed moves: the ticker geometry (font
//     max(24px, 3.4vw), bar the rendered line plus 6 px, the
//     rgba(0,0,0,0.5) background, the stage reserve above the
//     bar) is Bruce-settled and pinned here against drift.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PLAYER = path.join(__dirname, '..', 'public', 'player');
const Ticker = require(path.join(PLAYER, 'lib', 'ticker.js'));
const singerHtml = fs.readFileSync(path.join(PLAYER, 'singer.html'), 'utf8');
const singerJs = fs.readFileSync(path.join(PLAYER, 'singer.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(PLAYER, 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(PLAYER, 'app.js'), 'utf8');

test('clampSpeed: the slower 70 default, rounding, and clamping to the slider range', () => {
    assert.strictEqual(Ticker.SPEED_DEFAULT, 70, 'the default is 70, slower than the old pace on purpose');
    assert.strictEqual(Ticker.SPEED_MIN, 50);
    assert.strictEqual(Ticker.SPEED_MAX, 150);
    assert.strictEqual(Ticker.clampSpeed(undefined), 70, 'unset is the default');
    assert.strictEqual(Ticker.clampSpeed(null), 70);
    assert.strictEqual(Ticker.clampSpeed(''), 70);
    assert.strictEqual(Ticker.clampSpeed('loud'), 70, 'non-numeric is the default');
    assert.strictEqual(Ticker.clampSpeed(100), 100);
    assert.strictEqual(Ticker.clampSpeed(87.6), 88, 'stored values are rounded');
    assert.strictEqual(Ticker.clampSpeed(10), 50, 'below the range clamps to the minimum');
    assert.strictEqual(Ticker.clampSpeed(999), 150, 'above the range clamps to the maximum');
    assert.strictEqual(Ticker.clampSpeed('120'), 120, 'numeric strings are accepted');
});

test('scrollSeconds: the base pace is the old fixed pace at 100 percent', () => {
    // 4000 characters at 40 characters per second is a 100
    // second base duration; the floor does not come into it.
    assert.strictEqual(Ticker.scrollSeconds(4000, 100), 100);
    assert.strictEqual(Ticker.scrollSeconds(2000, 100), 50);
    // The 15-second floor applies to the base: a 100-character
    // strip would be 2.5 raw seconds, floored to 15.
    assert.strictEqual(Ticker.scrollSeconds(100, 100), 15);
    assert.strictEqual(Ticker.scrollSeconds(0, 100), 15);
});

test('scrollSeconds: the duration scales inversely with the percentage', () => {
    const at100 = Ticker.scrollSeconds(4000, 100);
    const at70 = Ticker.scrollSeconds(4000, 70);
    const at150 = Ticker.scrollSeconds(4000, 150);
    assert.ok(Math.abs(at70 - 100 / 0.7) < 1e-9, '70% stretches the base duration by 1/0.7');
    assert.ok(Math.abs(at150 - 100 / 1.5) < 1e-9, '150% compresses the base duration to 1/1.5');
    assert.ok(at70 > at100, '70% scrolls slower (longer duration) than the old pace');
    assert.ok(at150 < at100, '150% scrolls faster (shorter duration) than the old pace');
    // The floor is part of the base, so it scales too.
    assert.strictEqual(Ticker.scrollSeconds(100, 150), 10, 'the floored base scales with the percentage');
    assert.ok(Math.abs(Ticker.scrollSeconds(100, 70) - 15 / 0.7) < 1e-9);
    // Unset means the 70 default, end to end.
    assert.strictEqual(Ticker.scrollSeconds(4000, undefined), at70, 'an unset speed runs at the slower default');
    // Out-of-range stored values clamp before they scale.
    assert.strictEqual(Ticker.scrollSeconds(4000, 999), at150);
    assert.strictEqual(Ticker.scrollSeconds(4000, 5), Ticker.scrollSeconds(4000, 50));
});

// --- the settings round-trip ------------------------------------------------
// Runs the real DEFAULT_SETTINGS, GLOBAL_SETTING_KEYS,
// venueSettingKey, saveSetting, and loadSettings from app.js
// against a stored-settings map keyed exactly like the player's
// IndexedDB rows: global keys under 'settings:<name>', per-venue
// keys under 'venue:<venueId>:<name>' (the same harness as
// tests/volume-persistence.test.js).

function extract(re, label) {
    const m = appJs.match(re);
    assert.ok(m, 'expected to find ' + label + ' in app.js');
    return m[0];
}

function makeSettingsSandbox(stored) {
    const src = [
        extract(/const DEFAULT_SETTINGS = \{[\s\S]*?\n\};/, 'DEFAULT_SETTINGS'),
        extract(/const GLOBAL_SETTING_KEYS = \{[^}]*\};/, 'GLOBAL_SETTING_KEYS'),
        extract(/function venueSettingKey\(name\) \{[\s\S]*?\n\}/, 'venueSettingKey'),
        extract(/async function saveSetting\(key, value\) \{[\s\S]*?\n\}/, 'saveSetting'),
        extract(/async function loadSettings\(\) \{[\s\S]*?\n\}/, 'loadSettings'),
        extract(/function tickerSpeedLevel\(\) \{[\s\S]*?\n\}/, 'tickerSpeedLevel')
    ].join('\n');
    const sandbox = {
        console,
        Ticker,
        state: { venueId: 'v1', settings: null, filler: false, volume: 0.5 },
        DB: {
            getSetting: async (k) => stored[k],
            setSetting: async (k, v) => { stored[k] = v; },
            venueSettingKey: (venueId, name) => 'venue:' + venueId + ':' + name
        },
        broadcastSettings: () => {},
        broadcastQueue: () => {},
        applySettingsToUI: () => {}
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(src + '\nthis.__save = saveSetting; this.__load = loadSettings;' +
        '\nthis.__level = tickerSpeedLevel; this.__defaults = DEFAULT_SETTINGS;', sandbox);
    return sandbox;
}

test('tickerSpeed round-trips through the per-venue settings save/load, defaulting to 70', async () => {
    const stored = {};
    const sb = makeSettingsSandbox(stored);
    assert.strictEqual(sb.__defaults.tickerSpeed, 70, 'DEFAULT_SETTINGS carries the slower 70 default');
    await sb.__load();
    assert.strictEqual(sb.state.settings.tickerSpeed, 70, 'a venue with nothing saved loads at 70');
    // Save through the real saveSetting (the slider's path): it
    // lands under the per-venue key, and a fresh load reads it
    // back.
    await sb.__save('tickerSpeed', 120);
    assert.strictEqual(stored['venue:v1:tickerSpeed'], 120, 'the value is stored per venue');
    assert.strictEqual(stored['settings:tickerSpeed'], undefined, 'and NOT under the global key');
    const sb2 = makeSettingsSandbox(stored);
    await sb2.__load();
    assert.strictEqual(sb2.state.settings.tickerSpeed, 120, 'a fresh load restores the saved speed');
    // Another venue sharing the same store is unaffected.
    const sb3 = makeSettingsSandbox(stored);
    sb3.state.venueId = 'v2';
    await sb3.__load();
    assert.strictEqual(sb3.state.settings.tickerSpeed, 70, 'the setting is per venue');
});

test('tickerSpeedLevel reads the stored value through the clamp', async () => {
    const sb = makeSettingsSandbox({});
    sb.state.settings = { tickerSpeed: 999 };
    assert.strictEqual(sb.__level(), 150, 'an over-range stored value reads back clamped to 150');
    sb.state.settings = { tickerSpeed: 10 };
    assert.strictEqual(sb.__level(), 50, 'an under-range stored value reads back clamped to 50');
    sb.state.settings = { tickerSpeed: undefined };
    assert.strictEqual(sb.__level(), 70, 'an unset value reads back as the 70 default');
    sb.state.settings = { tickerSpeed: 85 };
    assert.strictEqual(sb.__level(), 85, 'an in-range value passes through');
});

test('the slider lives in the Ticker settings, with a percentage readout', () => {
    const field = indexHtml.match(/<div class="field"><label>Ticker speed <input type="range" id="tickerSpeedSlider"[^>]*> <span id="tickerSpeedValue" class="value">70%<\/span><\/label><\/div>/);
    assert.ok(field, 'ticker speed slider field with readout, in the settings form');
    const slider = indexHtml.match(/<input type="range" id="tickerSpeedSlider"[^>]*>/)[0];
    assert.ok(slider.includes('min="50"') && slider.includes('max="150"'),
        'the slider spans the clamp range: ' + slider);
    assert.ok(slider.includes('step="5"'), 'the slider steps by 5 percent');
    assert.ok(slider.includes('value="70"'), 'the slider starts at the slower default');
    // It sits with the other ticker fields, right after the size.
    assert.ok(indexHtml.indexOf('id="tickerSpeedSlider"') > indexHtml.indexOf('id="tickerSizeSlider"'),
        'the speed slider is in the Ticker section, after the size slider');
});

test('app.js: tickerSpeed is a per-venue setting with the 70 default, wired like the size', () => {
    assert.ok(appJs.includes('tickerSpeed: 70,'), 'DEFAULT_SETTINGS carries tickerSpeed: 70');
    const globalKeys = appJs.match(/const GLOBAL_SETTING_KEYS = \{[^}]*\}/)[0];
    assert.ok(!globalKeys.includes('tickerSpeed'),
        'tickerSpeed is NOT a global setting, so venueSettingKey namespaces it per venue');
    assert.ok(appJs.includes("saveSetting('tickerSpeed', Number(tickerSpeedSlider.value))"),
        'slider input saves the setting (saveSetting persists + broadcasts)');
    assert.ok(appJs.includes("set('tickerSpeedSlider', tickerSpeedLevel());"),
        'applySettingsToUI paints the slider from the setting');
    assert.ok(appJs.includes('function updateTickerSpeedLabel()'),
        'the percentage readout has its own updater, called from applySettingsToUI');
    // The dashboard ticker command can carry the speed too, on
    // the same saveSetting path as the size beside it.
    assert.ok(appJs.includes("if (cmd.speed !== undefined) await saveSetting('tickerSpeed', cmd.speed);"),
        'dashboard ticker commands can set the speed');
});

test('singer.js paces the strip from the setting and re-paces live on a speed-only change', () => {
    assert.ok(singerJs.includes('window.Ticker.scrollSeconds(span.textContent.length, settings ? settings.tickerSpeed : undefined)'),
        'updateTicker computes the duration from the strip length and the venue speed setting');
    assert.ok(singerJs.includes('function applyTickerSpeed()'),
        'singer.js has the speed applier');
    assert.ok(singerJs.includes('window.Ticker.clampSpeed(settings ? settings.tickerSpeed : undefined)'),
        'the applier reads the setting through the shared clamp');
    // Both settings entry points apply it: the settings
    // broadcast handler and the queue broadcast (which also
    // carries settings), next to applyTickerSize.
    const applySettingsBody = singerJs.slice(singerJs.indexOf('function applySettings(s)'),
        singerJs.indexOf('function applySettings(s)') + 220);
    assert.ok(applySettingsBody.includes('applyTickerSpeed();'),
        'the settings broadcast applies the speed');
    const queueBody = singerJs.slice(singerJs.indexOf('function applyQueue(msg)'),
        singerJs.indexOf('function applyQueue(msg)') + 720);
    assert.ok(queueBody.includes('applyTickerSpeed();'),
        'the queue broadcast applies the speed');
});

test('scope guard: the settled ticker geometry and background are untouched', () => {
    assert.ok(singerHtml.includes(':root { --ticker-bar-height: calc(var(--ticker-font-size) * var(--ticker-line-height) + 6px); --ticker-font-size: max(24px, 3.4vw); --ticker-line-height: 1.2; --ticker-bottom-inset: 5px; }'),
        'the shared size definition (font max(24px, 3.4vw), bar the line plus 6 px) is unchanged');
    assert.ok(singerHtml.includes('background: rgba(0,0,0,0.5)'),
        'the 50% black ticker background (Bruce, Dec 6, 2026) is unchanged');
    assert.ok(singerHtml.includes('height: calc(100vh - var(--ticker-bar-height) - var(--ticker-bottom-inset))'),
        'the stage reserve above the ticker is unchanged');
});
