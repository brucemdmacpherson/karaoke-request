// Volume persistence (Bruce, Dec 8, 2026): the overall
// (karaoke) volume and the filler volume are retained show to
// show, and both default to 50% when nothing was ever saved.
//
// Pre-fix behavior, traced before changing anything: the
// filler volume already persisted as a global IndexedDB
// setting (saveSetting on slider release, restored by
// loadSettings), but its default was 0.9. The overall volume
// never persisted at all: it lived only in state.volume,
// initialized to 0.9 in the state literal, the volume slider's
// input handler never saved it, and nothing restored it, so
// every player load reset the karaoke volume to 90% and the
// host had to set it again at every show.
//
// The fix: 'volume' joins DEFAULT_SETTINGS and
// GLOBAL_SETTING_KEYS (one machine, one output level, like the
// filler volume); loadSettings restores it into state.volume
// before the UI paints, so the first sound matches the slider;
// applySettingsToUI paints the slider from state.volume; the
// slider persists once on release (change), the same
// release-persist the filler volume uses, while the drag stays
// gain-only per tick; and both defaults are 0.5 everywhere they
// appear (settings defaults, the filler level fallback, the
// HTML slider defaults, the dashboard mirror, and the server's
// seed/fallback for an unreported filler level).
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const APP_JS = fs.readFileSync(path.join(ROOT, 'public', 'player', 'app.js'), 'utf8');
const PLAYER_HTML = fs.readFileSync(path.join(ROOT, 'public', 'player', 'index.html'), 'utf8');
const ADMIN_HTML = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
const SERVER_JS = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');

function extract(re, label) {
    const m = APP_JS.match(re);
    assert.ok(m, 'expected to find ' + label + ' in app.js');
    return m[0];
}

// --- loadSettings with the real keying --------------------------------------
// Runs the real DEFAULT_SETTINGS, GLOBAL_SETTING_KEYS,
// venueSettingKey, and loadSettings against a stored-settings
// map keyed exactly like the player's IndexedDB rows: global
// keys under 'settings:<name>', per-venue keys under
// 'venue:<venueId>:<name>'.

async function runLoadSettings(stored) {
    const defaultsSrc = extract(/const DEFAULT_SETTINGS = \{[\s\S]*?\n\};/, 'DEFAULT_SETTINGS');
    const globalSrc = extract(/const GLOBAL_SETTING_KEYS = \{[^}]*\};/, 'GLOBAL_SETTING_KEYS');
    const keySrc = extract(/function venueSettingKey\(name\) \{[\s\S]*?\n\}/, 'venueSettingKey');
    const loadSrc = extract(/async function loadSettings\(\) \{[\s\S]*?\n\}/, 'loadSettings');
    const sandbox = {
        console,
        state: { venueId: 'v1', settings: null, filler: false, volume: 0.5 },
        DB: {
            getSetting: async (k) => stored[k],
            venueSettingKey: (venueId, name) => 'venue:' + venueId + ':' + name
        },
        applySettingsToUI: () => {}
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(defaultsSrc + '\n' + globalSrc + '\n' + keySrc + '\n' + loadSrc +
        '\nthis.__load = loadSettings; this.__defaults = DEFAULT_SETTINGS;', sandbox);
    await sandbox.__load();
    return { state: sandbox.state, defaults: sandbox.__defaults };
}

test('defaults: both volumes are 0.5 in DEFAULT_SETTINGS', async () => {
    const r = await runLoadSettings({});
    assert.equal(r.defaults.volume, 0.5, 'the overall volume default is 50%');
    assert.equal(r.defaults.fillerVolume, 0.5, 'the filler volume default is 50%');
});

test('unset storage loads both volumes at 50%', async () => {
    const r = await runLoadSettings({});
    assert.equal(r.state.settings.volume, 0.5, 'the volume setting falls back to the default');
    assert.equal(r.state.settings.fillerVolume, 0.5, 'the filler setting falls back to the default');
    assert.equal(r.state.volume, 0.5, 'the live karaoke level (what the gain paths read) starts at 50%');
});

test('a saved overall volume is restored on load, from the global row', async () => {
    // The 'venue:v1:volume' row is a decoy: volume is a global
    // (machine-level) setting, so loadSettings must read the
    // 'settings:volume' row and never a per-venue one.
    const r = await runLoadSettings({ 'settings:volume': 0.72, 'venue:v1:volume': 0.99 });
    assert.equal(r.state.volume, 0.72, 'state.volume is restored from the stored setting');
    assert.equal(r.state.settings.volume, 0.72, 'the setting itself round-trips');
});

test('a saved filler volume is restored on load', async () => {
    const r = await runLoadSettings({ 'settings:fillerVolume': 0.33 });
    assert.equal(r.state.settings.fillerVolume, 0.33, 'the stored filler level is honored');
});

test('a corrupt stored overall volume is clamped into range', async () => {
    const r = await runLoadSettings({ 'settings:volume': 1.4 });
    assert.equal(r.state.volume, 1, 'an out-of-range stored value cannot push the gain past full');
});

// --- the filler level fallback ----------------------------------------------

test('fillerVolumeLevel: 0.5 fallback, stored value honored, clamped', () => {
    const src = extract(/function fillerVolumeLevel\(\) \{[\s\S]*?\n\}/, 'fillerVolumeLevel');
    const sandbox = { state: { settings: {} }, console };
    vm.createContext(sandbox);
    vm.runInContext(src + '\nthis.__level = fillerVolumeLevel;', sandbox);
    assert.equal(sandbox.__level(), 0.5, 'no stored filler volume reads as 50%');
    sandbox.state.settings = { fillerVolume: 0.8 };
    assert.equal(sandbox.__level(), 0.8, 'a stored filler volume is honored');
    sandbox.state.settings = { fillerVolume: 7 };
    assert.equal(sandbox.__level(), 1, 'an out-of-range filler volume clamps to full');
    sandbox.state.settings = null;
    assert.equal(sandbox.__level(), 0.5, 'no settings object at all still reads as 50%');
});

// --- the karaoke volume slider wiring ---------------------------------------
// Runs the real input/change handler registrations against a
// stub slider: the drag must move the live level (and its
// in-memory settings mirror) with no persistence per tick, and
// the release must persist exactly once.

function makeVolumeWiring() {
    const start = APP_JS.indexOf("$('volumeSlider').addEventListener('input'");
    assert.ok(start >= 0, 'the volume slider input handler is registered');
    const end = APP_JS.indexOf('// v3.9.28: filler volume slider', start);
    assert.ok(end > start, 'the wiring region ends at the filler slider block');
    const region = APP_JS.slice(start, end);
    const handlers = {};
    const el = { value: '50', addEventListener: (type, fn) => { handlers[type] = fn; } };
    const calls = { gain: 0, saves: [] };
    const sandbox = {
        state: { volume: 0.5, settings: { volume: 0.5 } },
        $: (id) => (id === 'volumeSlider' ? el : null),
        applyGain: () => { calls.gain++; },
        applySpotifyVolume: () => {},
        applyFillerGain: () => {},
        updateVolumeLabels: () => {},
        saveSetting: (k, v) => { calls.saves.push([k, v]); },
        console
    };
    vm.createContext(sandbox);
    vm.runInContext(region, sandbox);
    return { handlers, el, calls, sandbox };
}

test('volume drag moves the live level and mirrors it in memory, persisting nothing per tick', () => {
    const h = makeVolumeWiring();
    assert.equal(typeof h.handlers.input, 'function', 'an input handler is registered');
    h.el.value = '68';
    h.handlers.input();
    assert.equal(h.sandbox.state.volume, 0.68, 'the live level tracks the drag');
    assert.equal(h.sandbox.state.settings.volume, 0.68, 'the in-memory setting mirrors the drag');
    assert.equal(h.calls.gain, 1, 'the gain applies live during the drag');
    assert.equal(h.calls.saves.length, 0, 'nothing persists during the drag');
});

test('volume release persists exactly once, at the released value', () => {
    const h = makeVolumeWiring();
    assert.equal(typeof h.handlers.change, 'function', 'a change handler is registered (the release persist)');
    h.el.value = '72';
    h.handlers.input();
    h.el.value = '75';
    h.handlers.input();
    h.handlers.change();
    assert.deepEqual(h.calls.saves, [['volume', 0.75]], 'one persist of the volume setting, at the released value');
});

// --- source pins --------------------------------------------------------------

test('wiring: the settings UI paints the karaoke slider from the restored level', () => {
    assert.ok(APP_JS.includes("set('volumeSlider', Math.round("),
        'applySettingsToUI paints the volume slider (from state.volume, restored by loadSettings)');
    assert.ok(/pitch: 0,\n    volume: 0\.5,/.test(APP_JS),
        'the state literal also starts at 50%, so nothing before loadSettings can sound at the old 90%');
    const globalKeys = APP_JS.match(/const GLOBAL_SETTING_KEYS = \{[^}]*\}/)[0];
    assert.ok(globalKeys.includes('volume: true'), 'volume is a global setting (machine-level, not per-venue)');
    assert.ok(globalKeys.includes('fillerVolume: true'), 'fillerVolume stays a global setting');
});

test('HTML defaults: every volume slider starts at 50', () => {
    for (const id of ['volumeSlider', 'fillerVolumeSlider', 'fillerVolumeSliderPlayback']) {
        const tag = PLAYER_HTML.match(new RegExp('<input type="range" id="' + id + '"[^>]*>'))[0];
        assert.ok(tag.includes('value="50"'), id + ' starts at 50 in the player page: ' + tag);
    }
    const dash = ADMIN_HTML.match(/<input type="range" id="playerFillerVolumeSlider"[^>]*>/)[0];
    assert.ok(dash.includes('value="50"'), 'the dashboard filler slider starts at 50: ' + dash);
});

test('no stale 90% volume default survives in the player or the server seeds', () => {
    assert.ok(!APP_JS.includes('fillerVolume: 0.9'), 'the filler default in app.js is no longer 0.9');
    assert.ok(!/fillerVolume[^\n]*0\.9/.test(SERVER_JS),
        'the server seed and unreported-level fallback for fillerVolume are no longer 0.9');
    assert.ok(SERVER_JS.includes('fillerVolume: 0.5,'), 'the server seeds the filler level at the new default');
    assert.ok(!ADMIN_HTML.includes('data.fillerVolume === undefined ? 0.9'),
        'the dashboard no longer falls back to 90% for an older player');
});
