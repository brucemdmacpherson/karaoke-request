// Tests for the per-output-device sync trim (Dec 20, 2026):
// a sync offset saved per audio output device, keyed by the
// device label Chrome shows, in the deviceSyncTrimsMs player
// setting (persisted with the other player settings exactly
// like systemSyncOffsetMs). Only the currently selected
// device's trim applies, on top of the +200 ms base, the
// system offset, and the track offset; the device's reported
// latency fold-in is unchanged. Bruce's reason: his CDG sync
// test measured the graphics running ~90 ms behind the audio
// in the room on the Realtek USB2.0 output, more delay than
// that device reports, so the Realtek carries a -90 ms trim.
//
// Coverage: the pure trim logic in lib/sync.js (sanitise /
// lookup / full sum), a storage round trip through the real
// app.js trim functions (extracted and evaluated with a fake
// settings store standing in for IndexedDB), and source pins
// for the settings default, the global-key list, the
// effective-offset wiring, and the player markup.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const PLAYER = path.join(ROOT, 'public', 'player');
const Sync = require(path.join(PLAYER, 'lib', 'sync.js'));
const appJs = fs.readFileSync(path.join(PLAYER, 'app.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(PLAYER, 'index.html'), 'utf8');

const REALTEK = 'Realtek USB2.0 Audio (0bda:402e)';

// --- pure logic: sanitise ---------------------------------------------------

test('sanitiseDeviceSyncTrims keeps label -> clamped ms and drops junk', () => {
    const clean = Sync.sanitiseDeviceSyncTrims({
        [REALTEK]: -90,
        'Built-in Output': 250,
        'Over range': 9999,
        'Under range': -9999,
        'Fractional': 105.6,
        'Not a number': 'abc',
        '': 500,
        '   ': 500
    });
    assert.deepEqual(clean, {
        [REALTEK]: -90,
        'Built-in Output': 250,
        'Over range': 3000,
        'Under range': -3000,
        'Fractional': 106,
        'Not a number': 0
    });
});

test('sanitiseDeviceSyncTrims reads non-objects as an empty map', () => {
    assert.deepEqual(Sync.sanitiseDeviceSyncTrims(null), {});
    assert.deepEqual(Sync.sanitiseDeviceSyncTrims(undefined), {});
    assert.deepEqual(Sync.sanitiseDeviceSyncTrims(42), {});
    assert.deepEqual(Sync.sanitiseDeviceSyncTrims('nope'), {});
    assert.deepEqual(Sync.sanitiseDeviceSyncTrims([-90]), {});
    assert.deepEqual(Sync.sanitiseDeviceSyncTrims({}), {});
});

test('the trim map survives a JSON storage round trip unchanged', () => {
    // Player settings persist through IndexedDB (structured
    // clone); JSON is the strictest common denominator, so a
    // map that round trips through JSON round trips there.
    const stored = { [REALTEK]: -90, 'Built-in Output': 120 };
    const reloaded = Sync.sanitiseDeviceSyncTrims(JSON.parse(JSON.stringify(stored)));
    assert.deepEqual(reloaded, stored);
    assert.equal(Sync.deviceTrimMs(reloaded, REALTEK), -90);
});

// --- pure logic: lookup -----------------------------------------------------

test('deviceTrimMs returns the saved trim for a label, else 0', () => {
    const map = { [REALTEK]: -90, 'Built-in Output': 120 };
    assert.equal(Sync.deviceTrimMs(map, REALTEK), -90);
    assert.equal(Sync.deviceTrimMs(map, 'Built-in Output'), 120);
    // Unlisted device: no trim.
    assert.equal(Sync.deviceTrimMs(map, 'Some Other Device'), 0);
    assert.equal(Sync.deviceTrimMs({}, REALTEK), 0);
    // Junk inputs never throw and never trim.
    assert.equal(Sync.deviceTrimMs(null, REALTEK), 0);
    assert.equal(Sync.deviceTrimMs(map, ''), 0);
    assert.equal(Sync.deviceTrimMs(map, null), 0);
    assert.equal(Sync.deviceTrimMs(map, undefined), 0);
    // A corrupt stored value is clamped on the way out.
    assert.equal(Sync.deviceTrimMs({ [REALTEK]: 99999 }, REALTEK), 3000);
});

// --- pure logic: the effective sum ------------------------------------------

test('effectiveTotalMs is base + track + system + device trim', () => {
    // Bruce's measured case: both sliders at 0, the Realtek
    // trim at -90 against the +200 base leaves +110.
    assert.equal(Sync.effectiveTotalMs(0, 0, -90), 110);
    assert.equal(Sync.effectiveTotalMs(0, 0, 0), 200);
    assert.equal(Sync.effectiveTotalMs(100, 50, -90), 260);
    assert.equal(Sync.effectiveTotalMs(-200, 75, 25), 100);
    // Each input clamps to the slider range; the sum does not.
    assert.equal(Sync.effectiveTotalMs(9999, 0, 0), 3200);
    assert.equal(Sync.effectiveTotalMs(0, 0, 9999), 3200);
    assert.equal(Sync.effectiveTotalMs(3000, 3000, 3000), 9200);
    assert.equal(Sync.effectiveTotalMs(0, 0, 'abc'), 200);
});

// --- app-level round trip through the real app.js functions -----------------

// Extract the trim functions from app.js and run them against
// a fake settings store: saveSetting stands in for the real
// one (which writes state.settings plus IndexedDB), so a set
// followed by a device switch and switch back proves the trim
// is stored per device label and read back for the selected
// device only.
function loadTrimHarness() {
    const names = ['currentOutputDeviceLabel', 'deviceSyncTrims', 'deviceSyncTrimMs', 'setDeviceSyncTrimMs'];
    let code = '';
    for (const name of names) {
        const re = new RegExp('(?:async )?function ' + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\}');
        const m = appJs.match(re);
        assert.ok(m, name + ' exists in app.js');
        code += m[0] + '\n';
    }
    const harness = {
        savedId: '',
        deviceList: [],
        state: { settings: {}, playing: false },
        savedKeys: []
    };
    const sandbox = {
        SyncLib: Sync,
        clampSyncMs: (v) => Sync.clampOffsetMs(v),
        SYSTEM_DEFAULT_DEVICE_LABEL: 'System default',
        state: harness.state,
        savedKaraokeOutputDeviceId: () => harness.savedId,
        saveSetting: async (key, value) => { harness.state.settings[key] = value; harness.savedKeys.push(key); },
        updateSyncUI: () => {},
        broadcastState: () => {},
        updateLyricsDisplay: () => {}
    };
    // karaokeDeviceList is a live binding in the sandbox: the
    // extracted functions read the global, so hand them a
    // getter-backed view of the harness list.
    Object.defineProperty(sandbox, 'karaokeDeviceList', { get: () => harness.deviceList });
    vm.createContext(sandbox);
    vm.runInContext(code + '\nthis.__t = { currentOutputDeviceLabel, deviceSyncTrims, deviceSyncTrimMs, setDeviceSyncTrimMs };', sandbox);
    harness.api = sandbox.__t;
    return harness;
}

test('app round trip: a trim set for one device follows that device only', async () => {
    const h = loadTrimHarness();
    h.deviceList = [
        { deviceId: 'usb1', label: REALTEK },
        { deviceId: 'builtin', label: 'Built-in Output' }
    ];
    // System default selected: no trim anywhere yet.
    h.savedId = '';
    assert.equal(h.api.currentOutputDeviceLabel(), 'System default');
    assert.equal(h.api.deviceSyncTrimMs(), 0);
    // Set the Realtek's measured trim while it is selected.
    h.savedId = 'usb1';
    assert.equal(h.api.currentOutputDeviceLabel(), REALTEK);
    await h.api.setDeviceSyncTrimMs(-90);
    assert.deepEqual(h.savedKeys, ['deviceSyncTrimsMs'], 'the trim saves through the player settings path');
    assert.deepEqual(h.state.settings.deviceSyncTrimsMs, { [REALTEK]: -90 });
    assert.equal(h.api.deviceSyncTrimMs(), -90);
    // Switch to the built-in output: its (unset) trim is 0,
    // and the Realtek's -90 does not leak onto it.
    h.savedId = 'builtin';
    assert.equal(h.api.deviceSyncTrimMs(), 0);
    // A trim for the built-in output is its own entry.
    await h.api.setDeviceSyncTrimMs(120);
    assert.deepEqual(h.state.settings.deviceSyncTrimsMs, { [REALTEK]: -90, 'Built-in Output': 120 });
    // Back on the Realtek, its trim is still there.
    h.savedId = 'usb1';
    assert.equal(h.api.deviceSyncTrimMs(), -90);
    // The stored map survives a reload-shaped round trip:
    // a fresh settings object parsed back from JSON.
    h.state.settings.deviceSyncTrimsMs = JSON.parse(JSON.stringify(h.state.settings.deviceSyncTrimsMs));
    assert.equal(h.api.deviceSyncTrimMs(), -90);
    // Reset writes 0 for the selected device.
    await h.api.setDeviceSyncTrimMs(0);
    assert.equal(h.api.deviceSyncTrimMs(), 0);
});

test('app round trip: an unconnected saved device reads no trim and takes no write', async () => {
    const h = loadTrimHarness();
    h.deviceList = [{ deviceId: 'usb1', label: REALTEK }];
    h.state.settings.deviceSyncTrimsMs = { [REALTEK]: -90 };
    // The saved device is not in the enumerated list: its
    // label is unknown, so the trim reads 0 (never a guess
    // from some other device) and a set is refused outright.
    h.savedId = 'gone-device';
    assert.equal(h.api.currentOutputDeviceLabel(), null);
    assert.equal(h.api.deviceSyncTrimMs(), 0);
    await h.api.setDeviceSyncTrimMs(500);
    assert.deepEqual(h.state.settings.deviceSyncTrimsMs, { [REALTEK]: -90 }, 'no write happened');
    assert.deepEqual(h.savedKeys, []);
});

// --- source pins --------------------------------------------------------------

test('the trim setting is a global player setting with an empty-map default', () => {
    assert.ok(appJs.includes('deviceSyncTrimsMs: {}'), 'DEFAULT_SETTINGS carries the trim map');
    const globals = appJs.match(/const GLOBAL_SETTING_KEYS = \{[^}]*\}/);
    assert.ok(globals, 'GLOBAL_SETTING_KEYS exists');
    assert.ok(globals[0].includes('deviceSyncTrimsMs: true'),
        'the trim map persists globally like the system sync and the output device choice');
    assert.ok(appJs.includes("saveSetting('deviceSyncTrimsMs', map)"),
        'writes go through saveSetting, the same path as systemSyncOffsetMs');
});

test('the effective offset includes the selected device trim', () => {
    assert.ok(appJs.includes('SyncLib.effectiveTotalMs(trackSyncOffsetMs(), systemSyncOffsetMs(), deviceSyncTrimMs())'),
        'effectiveSyncOffsetMs sums base + track + system + device trim');
    assert.ok(appJs.includes('deviceSyncTrimMs: deviceSyncTrimMs()'),
        'the singer broadcasts carry the trim alongside the other sync components');
});

test('player markup: the Device trim slider sits with the output device control', () => {
    const slider = indexHtml.match(/<input type="range" id="deviceSyncSlider"[^>]*>/);
    assert.ok(slider, 'deviceSyncSlider exists');
    assert.ok(slider[0].includes('min="-3000"') && slider[0].includes('max="3000"') && slider[0].includes('step="10"'),
        'the trim slider spans -3000..+3000 in 10 ms steps like the other sync sliders');
    assert.ok(indexHtml.includes('id="deviceSyncValue"'), 'ms readout present');
    assert.ok(indexHtml.includes('id="deviceSyncResetBtn"'), 'reset-to-0 button present');
    assert.ok(indexHtml.includes('id="deviceSyncDeviceName"'), 'the control names the device it trims');
    // The trim block sits directly under the output device
    // dropdown it belongs to: after the dropdown, before the
    // Track sync controls further down the panel.
    const iDevice = indexHtml.indexOf('id="karaokeOutputDeviceSel"');
    const iTrim = indexHtml.indexOf('id="deviceSyncSlider"');
    const iTrack = indexHtml.indexOf('id="trackSyncSlider"');
    assert.ok(iDevice !== -1 && iTrim > iDevice && iTrack > iTrim,
        'the trim slider is under the output device dropdown, above the Track sync slider');
    // The slider is wired like the other sync sliders.
    assert.ok(appJs.includes("deviceSyncSlider.addEventListener('input'"), 'slider input drives setDeviceSyncTrimMs');
    assert.ok(appJs.includes("deviceSyncResetBtn.addEventListener('click'"), 'reset button wired');
});
