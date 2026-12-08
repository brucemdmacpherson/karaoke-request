// Filler audio activation (Dec 8, 2026): the first Spotify
// filler start of a session, commanded from the dashboard
// into a player tab that has never been interacted with,
// reported "playing confirmed" but was silent for its whole
// first song (the browser's autoplay rules keep the SDK
// element silent until the tab itself gets a gesture; after
// one click in the tab, later dashboard starts sounded at
// once). The player now tracks the armed state: the first
// click/keypress in the tab arms it and logs "filler audio
// armed" in the load log; every filler start (manual,
// dashboard, or the automatic silence-onset start) attempts
// activation through attemptSpotifyActivation, which logs
// "filler audio not armed" once when a start lands in a
// never-interacted tab, so the next silent start is
// diagnosable from the log alone. These tests extract the
// real functions from app.js into a stubbed sandbox and pin
// the wiring by source. Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP_JS = fs.readFileSync(path.join(__dirname, '..', 'public', 'player', 'app.js'), 'utf8');

// Slice from a start marker through the balanced closing
// brace of the function that begins at the second marker.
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
        'let spotifyAudioArmed = false;',
        'function armSpotifyGestureActivation()');
    const calls = { activate: 0, resume: 0, logs: [] };
    const listeners = {};
    const sandbox = {
        state: { spotifyPlayer: { activateElement() { calls.activate++; return Promise.resolve(); } } },
        fillerCtx: { state: 'suspended', resume() { calls.resume++; } },
        loadLog: (event, detail) => { calls.logs.push(event + ' | ' + detail); },
        document: { addEventListener: (name, fn) => { listeners[name] = fn; } },
        console
    };
    vm.createContext(sandbox);
    vm.runInContext(region + '\n;globalThis.__api = { attemptSpotifyActivation, armSpotifyGestureActivation, armed: () => spotifyAudioArmed };', sandbox);
    return { api: sandbox.__api, calls, listeners };
}

test('a filler start attempts activation, and an unarmed tab is named in the load log once', () => {
    const h = makeHarness();
    h.api.attemptSpotifyActivation('filler start');
    assert.strictEqual(h.calls.activate, 1, 'the SDK element activation is attempted on the start');
    assert.strictEqual(h.calls.resume, 1, 'the local filler context resume is attempted on the start');
    assert.strictEqual(h.api.armed(), false, 'no gesture yet: still unarmed');
    const unarmed = h.calls.logs.filter((l) => l.startsWith('filler audio not armed'));
    assert.strictEqual(unarmed.length, 1, 'the unarmed start leaves one load-log line');
    assert.ok(unarmed[0].includes('filler start'), 'the line names the start context');
    h.api.attemptSpotifyActivation('spotify filler start');
    assert.strictEqual(h.calls.logs.filter((l) => l.startsWith('filler audio not armed')).length, 1,
        'a second unarmed start does not spam the log');
});

test('the first gesture in the tab arms filler audio and logs it', () => {
    const h = makeHarness();
    h.api.armSpotifyGestureActivation();
    assert.ok(typeof h.listeners.pointerdown === 'function', 'pointerdown is armed');
    assert.ok(typeof h.listeners.keydown === 'function', 'keydown is armed');
    h.listeners.pointerdown();
    assert.strictEqual(h.api.armed(), true, 'the gesture arms the tab');
    assert.ok(h.calls.activate >= 1, 'the gesture attempts activation');
    assert.strictEqual(h.calls.logs.filter((l) => l.startsWith('filler audio armed')).length, 1,
        'the arming is logged once');
    h.api.attemptSpotifyActivation('filler start');
    assert.strictEqual(h.calls.logs.filter((l) => l.startsWith('filler audio not armed')).length, 0,
        'an armed start logs no unarmed warning');
});

test('wiring: every filler start path attempts activation', () => {
    const setFillerAt = APP_JS.indexOf('async function setFiller(on) {');
    assert.ok(setFillerAt >= 0, 'setFiller exists');
    const setFillerSrc = APP_JS.slice(setFillerAt, setFillerAt + 4000);
    assert.ok(setFillerSrc.includes("attemptSpotifyActivation('filler start')"),
        'setFiller (manual button + dashboard command) attempts activation on a start');
    const startAt = APP_JS.indexOf('async function startSpotifyFiller(');
    assert.ok(startAt >= 0, 'startSpotifyFiller exists');
    const startSrc = APP_JS.slice(startAt, startAt + 1200);
    assert.ok(startSrc.includes("attemptSpotifyActivation('spotify filler start')"),
        'startSpotifyFiller (the silence-onset path) attempts activation too');
});
