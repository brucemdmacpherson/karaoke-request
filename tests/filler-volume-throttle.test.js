// Filler volume slider throttle (Dec 8, 2026): dragging the
// filler volume slider while a karaoke track played stuttered
// the karaoke track, because every input tick ran saveSetting
// (IndexedDB write + settings broadcast + queue broadcast),
// applySettingsToUI (a full settings-panel repaint), and the
// three gain applies on the shared main thread. The drag now
// updates the in-memory value, the sibling slider, and the
// percentage readouts immediately, throttles the gain applies
// to about 5/sec, and persists once on release (change). These
// tests extract the real handlers from app.js into a stubbed
// sandbox and pin the wiring by source. Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP_JS = fs.readFileSync(path.join(__dirname, '..', 'public', 'player', 'app.js'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function extractRegion(src, startMarker, fnMarker) {
    const start = src.indexOf(startMarker);
    assert.ok(start >= 0, 'start marker present: ' + startMarker);
    const fnStart = src.indexOf(fnMarker, start);
    assert.ok(fnStart >= 0, 'function marker present: ' + fnMarker);
    let depth = 0;
    let i = src.indexOf('{', fnStart);
    const open = i;
    for (; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}') { depth--; if (depth === 0) break; }
    }
    assert.ok(depth === 0 && i > open, 'balanced function body for ' + fnMarker);
    return src.slice(start, i + 1);
}

function makeHarness() {
    const region = extractRegion(APP_JS,
        'let fillerVolumeApplyTimer = null;',
        'function onFillerVolumeChange');
    const calls = { gain: 0, spotify: 0, fillerGain: 0, labels: 0, saves: [] };
    const els = {
        fillerVolumeSlider: { value: '50' },
        fillerVolumeSliderPlayback: { value: '50' }
    };
    const sandbox = {
        state: { settings: { fillerVolume: 0.5 } },
        $: (id) => els[id] || null,
        applyGain: () => { calls.gain++; },
        applySpotifyVolume: () => { calls.spotify++; },
        applyFillerGain: () => { calls.fillerGain++; },
        updateVolumeLabels: () => { calls.labels++; },
        saveSetting: (key, value) => { calls.saves.push([key, value]); return Promise.resolve(); },
        setTimeout, clearTimeout, console
    };
    vm.createContext(sandbox);
    vm.runInContext(region + '\n;globalThis.__api = { onFillerVolumeInput, onFillerVolumeChange };', sandbox);
    return { api: sandbox.__api, calls, els, sandbox };
}

test('a drag updates value, sibling slider, and labels at once, but applies are throttled and nothing persists per tick', async () => {
    const h = makeHarness();
    const src = h.els.fillerVolumeSlider;
    for (let i = 0; i < 10; i++) {
        src.value = String(50 + i);
        h.api.onFillerVolumeInput(src);
    }
    assert.strictEqual(h.sandbox.state.settings.fillerVolume, 0.59, 'the in-memory value tracks the drag at once');
    assert.strictEqual(h.els.fillerVolumeSliderPlayback.value, '59', 'the sibling slider follows immediately');
    assert.strictEqual(h.calls.labels, 10, 'the readouts refresh per tick (cheap text writes)');
    assert.strictEqual(h.calls.saves.length, 0, 'no persistence during the drag');
    assert.strictEqual(h.calls.gain, 0, 'no gain apply has run yet inside the throttle window');
    await sleep(260);
    assert.strictEqual(h.calls.gain, 1, 'one throttled apply round after the window, not one per tick');
    assert.strictEqual(h.calls.spotify, 1, 'the Spotify volume apply is throttled the same way');
    assert.strictEqual(h.calls.fillerGain, 1, 'the filler gain apply is throttled the same way');
    assert.strictEqual(h.calls.saves.length, 0, 'still nothing persisted before release');
});

test('release persists exactly once, at the released value, with a final apply', async () => {
    const h = makeHarness();
    const src = h.els.fillerVolumeSliderPlayback;
    src.value = '72';
    h.api.onFillerVolumeInput(src);
    src.value = '75';
    h.api.onFillerVolumeInput(src);
    h.api.onFillerVolumeChange(src);
    assert.deepStrictEqual(h.calls.saves, [['fillerVolume', 0.75]], 'one persist, at the released value');
    assert.strictEqual(h.calls.gain, 1, 'the final apply runs at release');
    await sleep(260);
    assert.strictEqual(h.calls.gain, 1, 'the pending throttled apply was cancelled by the release apply');
});

test('wiring: both filler sliders route through the throttled handlers', () => {
    for (const id of ['fillerVolumeSlider', 'fillerVolumeSliderPlayback']) {
        const inputAt = APP_JS.indexOf("$('" + id + "').addEventListener('input'");
        assert.ok(inputAt >= 0, id + ' has an input handler');
        const inputSrc = APP_JS.slice(inputAt, inputAt + 160);
        assert.ok(inputSrc.includes('onFillerVolumeInput'), id + ' input goes through the throttle');
        assert.ok(!inputSrc.includes('saveSetting'), id + ' input does not persist per tick');
        const changeAt = APP_JS.indexOf("$('" + id + "').addEventListener('change'");
        assert.ok(changeAt >= 0, id + ' has a change handler (the release persist)');
        assert.ok(APP_JS.slice(changeAt, changeAt + 160).includes('onFillerVolumeChange'),
            id + ' change goes through the release handler');
    }
});
