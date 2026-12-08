// Tests for the Dec 7, 2026 filler stop landing fix
// (Bruce live, show Mac, v3.9.71): every manual Spotify
// filler stop took ~3.0 s from "filler stop requested" to
// "filler stopped" (3.017 / 3.023 / 3.043 s in the log),
// because fadeOutFillerInner ramped the volume for the full
// FADE_MS before it issued the pause; and a start pressed
// inside that window fired the same millisecond the stop
// completed (14:10:39.246Z), restarting the track, because
// setFiller(true) waited out the in-flight fade-out and then
// started. The track-load stop (PLAY_FADE_MS) took ~1 s,
// which is why loading a karaoke track "worked" when the
// Stop filler button appeared not to.
//
// The fix, all in public/player/app.js:
//   - The fade-out itself is deliberate and stays (Bruce's
//     ruling, Dec 7 2026): a host stop ramps the volume over
//     the fade and pauses when the ramp completes, exactly
//     as before. An earlier revision of this fix paused
//     Spotify at once instead; Bruce rejected that, he
//     wants the fade out.
//   - fillerStopping marks the landing window, from the
//     moment a host stop begins until the fade completes
//     and the pause lands: the player toggle button shows
//     "Stopping filler…" disabled, and setFiller(true)
//     inside the window logs a skip and is dropped, never
//     replayed after the stop. setFiller(true) no longer
//     awaits an in-flight fade-out.
//   - A dashboard Start filler command in the first command
//     batch after the player opens logs "filler queued
//     start" (it was queued while the player was closed),
//     and the dashboard button, when the panel knows the
//     player is not there, says the start is queued instead
//     of showing "Starting".
//
// The stop tests extract the REAL setFiller, fadeOutFiller,
// fadeOutFillerInner, pauseSpotifyFiller and
// updateFillerToggleBtn (the filler-stop-cancels-start
// harness pattern) with fades the test holds open and
// releases, so the fade-then-pause order and the landing
// window are both observable.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const APP_JS = fs.readFileSync(path.join(ROOT, 'public', 'player', 'app.js'), 'utf8');
const ADMIN_HTML = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function deferred() {
    let res;
    const p = new Promise(r => { res = r; });
    return { p, res };
}

// Brace-matching extractor (the filler-stop-cancels-start
// pattern): pulls one whole function out of app.js.
function extractBlock(src, startMarker) {
    const start = src.indexOf(startMarker);
    assert.notStrictEqual(start, -1, 'marker not found: ' + startMarker);
    const open = src.indexOf('{', start);
    let depth = 0;
    let inSingle = false, inDouble = false, inTemplate = false, inLine = false, inBlock = false, esc = false;
    for (let i = open; i < src.length; i++) {
        const ch = src[i], next = src[i + 1];
        if (inLine) { if (ch === '\n') inLine = false; continue; }
        if (inBlock) { if (ch === '*' && next === '/') { inBlock = false; i++; } continue; }
        if (inSingle) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '\'') inSingle = false; continue; }
        if (inDouble) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inDouble = false; continue; }
        if (inTemplate) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '`') inTemplate = false; continue; }
        if (ch === '/' && next === '/') { inLine = true; continue; }
        if (ch === '/' && next === '*') { inBlock = true; continue; }
        if (ch === '\'') { inSingle = true; continue; }
        if (ch === '"') { inDouble = true; continue; }
        if (ch === '`') { inTemplate = true; continue; }
        if (ch === '{') depth++;
        if (ch === '}') { depth--; if (depth === 0) return src.slice(start, i + 1); }
    }
    throw new Error('unbalanced braces after: ' + startMarker);
}

function extractFn(src, name, isAsync, args) {
    const re = new RegExp((isAsync ? 'async function ' : 'function ') + name +
        '\\(' + (args || '') + '\\) \\{[\\s\\S]*?\\n\\}');
    const m = src.match(re);
    assert.ok(m, 'expected to find ' + name + ' in app.js');
    return m[0];
}

// A harness with the REAL stop path. opts.spotifyPlaying
// starts a Spotify filler; opts.localCurrent starts a local
// filler in the legacy state.current shape. The Spotify and
// local fades are gates the test holds and releases, so the
// order the stop runs in (fade first, pause at its end) and
// the landing window around it are observable.
function makeStopHarness(opts) {
    const o = opts || {};
    const logs = [];
    const calls = { pause: 0, start: 0, fadeSpotifyTo: 0, fadeLocalTo: 0, stopPlayback: 0 };
    const spotifyGate = deferred();
    const localGate = deferred();
    const player = {
        pause: () => { calls.pause++; return Promise.resolve(); },
        resume: () => Promise.resolve(),
        setVolume: () => Promise.resolve(),
        getCurrentState: async () => null
    };
    const els = {};
    const sandbox = {
        console,
        loadLog: (event, detail) => logs.push({ event, detail }),
        state: {
            filler: true,
            fillerStopLatch: false,
            current: o.localCurrent
                ? { item: { queueId: 'filler-1', title: 'Filler Song' }, title: 'Filler Song' }
                : null,
            fillerDeck: null,
            loadingQueueId: null,
            spotifyFillerPlaying: !!o.spotifyPlaying,
            spotifyPauseIntentional: false,
            spotifyPlayConfirmAt: 0,
            spotifyLastTrackUri: '',
            spotifyFillerLabel: '',
            spotifyPlayer: o.spotifyPlaying ? player : null,
            volume: 0.9,
            settings: { fillerSource: o.spotifyPlaying ? 'spotify' : 'local' }
        },
        FADE_MS: 3000,
        saveSetting: async () => {},
        // Dec 8, 2026: setFiller attempts filler audio
        // activation on a start; stubbed here (its own
        // behaviour is pinned in
        // tests/filler-audio-activation.test.js).
        attemptSpotifyActivation: () => {},
        startFillerTrack: async () => { calls.start++; return true; },
        cancelFillerPreload: () => {},
        setFillerStatus: () => {},
        setNowSubLine: () => {},
        applySpotifyVolume: () => {},
        applyGain: () => {},
        stopPlayback: () => { calls.stopPlayback++; },
        stopFillerDeck: () => {},
        broadcastState: () => {},
        broadcastQueue: () => {},
        fadeSpotifyTo: () => { calls.fadeSpotifyTo++; return spotifyGate.p; },
        fadeLocalTo: () => { calls.fadeLocalTo++; return localGate.p; },
        $: (id) => els[id] || (els[id] = { textContent: '', style: {}, disabled: false }),
        Promise
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    const src = [
        "let fillerStartSource = '';",
        "let fillerStopReason = '';",
        "let fillerStartGen = 0;",
        "let fillerStopping = false;",
        "let spotifyHealAttempted = false;",
        "let fillerFadeOutPromise = null;",
        "let spotifyFadeLevel = 1;",
        "let fadeLevel = 1;",
        "let spotifyFadeGen = { n: 0 };",
        extractFn(APP_JS, 'fillerKindForLog', false),
        extractFn(APP_JS, 'fillerSourceForLog', false),
        extractFn(APP_JS, 'isFillerCurrent', false),
        extractFn(APP_JS, 'fillerPlayingKindForLog', false),
        extractFn(APP_JS, 'fillerLog', false, 'event, detail'),
        extractFn(APP_JS, 'updateFillerToggleBtn', false),
        extractFn(APP_JS, 'fadeOutFiller', true, 'ms'),
        extractFn(APP_JS, 'fadeOutFillerInner', true, 'ms'),
        extractBlock(APP_JS, 'function pauseSpotifyFiller() {'),
        extractFn(APP_JS, 'setFiller', true, 'on'),
        'this.__set = setFiller;',
        'this.__fadeOut = fadeOutFiller;',
        'this.__isStopping = () => fillerStopping;'
    ].join('\n');
    vm.runInContext(src, sandbox);
    return {
        sandbox, logs, calls, els,
        set: (on) => sandbox.__set(on),
        fadeOut: () => sandbox.__fadeOut(),
        isStopping: () => sandbox.__isStopping(),
        releaseSpotifyFade: () => spotifyGate.res(true),
        releaseLocalFade: () => localGate.res(true),
        btn: () => els.fillerToggleBtn
    };
}

test('a manual Spotify stop fades out first and pauses when the ramp completes', async () => {
    const h = makeStopHarness({ spotifyPlaying: true });
    // The Spotify fade gate is held open: the stop must be
    // sitting in the ramp, unpaused, for as long as the fade
    // runs. The fade is the stop (Bruce's ruling, Dec 7
    // 2026: the fade-out stays); the pause lands at its end,
    // the pre-fix ordering.
    await h.set(false);
    await sleep(25);
    assert.strictEqual(h.calls.fadeSpotifyTo, 1, 'the stop started the volume ramp');
    assert.strictEqual(h.calls.pause, 0, 'nothing paused before the ramp completed');
    assert.strictEqual(h.isStopping(), true, 'the stop is still landing while the fade runs');
    assert.strictEqual(h.btn().textContent, '■ Stopping filler…', 'the button shows the stop landing');
    assert.strictEqual(h.btn().disabled, true, 'the button cannot be pressed back into a start');

    h.releaseSpotifyFade();
    await sleep(25);
    assert.strictEqual(h.calls.pause, 1, 'the pause followed the completed ramp');
    assert.strictEqual(h.sandbox.state.spotifyFillerPlaying, false, 'the filler is marked stopped');
    const stopped = h.logs.find(l => l.event === 'filler stopped');
    assert.ok(stopped && stopped.detail.includes('reason=manual stop') && stopped.detail.includes('filler=spotify'),
        'the stop is logged as landed: ' + JSON.stringify(h.logs));
    assert.strictEqual(h.isStopping(), false, 'the landing window closed with the stop');
    assert.strictEqual(h.btn().textContent, '▶ Start filler', 'the button offers Start again');
    assert.strictEqual(h.btn().disabled, false, 'the button is usable again');
});

test('a start pressed while a stop is landing is dropped, and a later start works', async () => {
    const h = makeStopHarness({ localCurrent: true });
    await h.set(false);
    await sleep(25);
    // The local fade is still held open: the stop is landing.
    assert.strictEqual(h.calls.fadeLocalTo, 1, 'the local fade-out is in flight');
    assert.strictEqual(h.isStopping(), true, 'the stop is still landing');
    assert.strictEqual(h.btn().textContent, '■ Stopping filler…', 'the button shows the stop landing');
    assert.strictEqual(h.btn().disabled, true, 'the button cannot be pressed back into a start');

    // The press that restarted the filler in the live log:
    // issued inside the stop window. It must be dropped, not
    // replayed when the stop lands.
    const startP = h.set(true);
    await sleep(25);
    assert.strictEqual(h.calls.start, 0, 'no start fired during the stop');
    assert.strictEqual(h.sandbox.state.filler, false, 'the mode stayed off');
    const skip = h.logs.find(l => l.event === 'filler start skipped');
    assert.ok(skip && skip.detail.includes('a filler stop is still landing'),
        'the dropped start is logged: ' + JSON.stringify(h.logs));
    await startP;

    // The stop lands; a fresh press after it starts as usual.
    h.releaseLocalFade();
    await sleep(25);
    assert.strictEqual(h.calls.stopPlayback, 1, 'the held stop landed when its fade finished');
    assert.strictEqual(h.isStopping(), false, 'the landing window closed');
    await h.set(true);
    assert.strictEqual(h.calls.start, 1, 'a start after the stop landed runs');
    assert.strictEqual(h.sandbox.state.filler, true, 'the mode is on');
});

test('a transition fade ramps before it pauses', async () => {
    // A bare fadeOutFiller (the track-load / source-switch
    // shape) keeps the designed ramp-then-pause order, the
    // same order a host stop runs.
    const h = makeStopHarness({ spotifyPlaying: true });
    const fadeP = h.fadeOut();
    await sleep(25);
    assert.strictEqual(h.calls.fadeSpotifyTo, 1, 'the ramp started');
    assert.strictEqual(h.calls.pause, 0, 'nothing paused before the ramp finished');
    h.releaseSpotifyFade();
    assert.strictEqual(await fadeP, true, 'the fade reports the stop');
    assert.strictEqual(h.calls.pause, 1, 'the pause followed the ramp');
});

// --- the queued start on player open ------------------------

test('the first command batch is the boot batch; later batches are not', async () => {
    const sandbox = { console };
    vm.createContext(sandbox);
    const src = [
        'let serverCommandBatchSeen = false;',
        'let applyingBootBatch = false;',
        'const adoptedCommandIds = new Set();',
        'this.__applied = [];',
        'this.applyServerCommand = async (cmd) => { __applied.push({ id: cmd.id, boot: applyingBootBatch }); };',
        extractFn(APP_JS, 'applyServerCommands', true, 'commands'),
        'this.__run = applyServerCommands;'
    ].join('\n');
    vm.runInContext(src, sandbox);
    // The acked arrays and the recorded entries live in the
    // vm realm; round-trip them before comparing.
    const ackA = JSON.parse(JSON.stringify(await sandbox.__run([{ id: 'a' }])));
    const ackB = JSON.parse(JSON.stringify(await sandbox.__run([{ id: 'b' }])));
    assert.deepStrictEqual(ackA, ['a'], 'the first batch acks');
    assert.deepStrictEqual(ackB, ['b'], 'the second batch acks');
    const applied = JSON.parse(JSON.stringify(vm.runInContext('__applied', sandbox)));
    assert.deepStrictEqual(applied, [{ id: 'a', boot: true }, { id: 'b', boot: false }],
        'only the first batch runs under the boot-batch flag');
});

test('wiring: a queued dashboard start logs itself, and the dashboard names a missing player', () => {
    const cmdSection = APP_JS.slice(APP_JS.indexOf('async function applyServerCommand(cmd) {'),
        APP_JS.indexOf('async function applyServerCommands'));
    assert.ok(cmdSection.includes("fillerLog('queued start'"), 'the filler command logs a queued start');
    assert.ok(cmdSection.includes('cmd.on && applyingBootBatch'), 'the queued start is gated on the boot batch');

    const toggleAt = ADMIN_HTML.indexOf('async function playerToggleFiller()');
    assert.notStrictEqual(toggleAt, -1, 'playerToggleFiller found in admin.html');
    const toggle = ADMIN_HTML.slice(toggleAt, toggleAt + 2500);
    assert.ok(toggle.includes('const on = !fillerIsPlaying(playerPanelState);'),
        'the toggle still keys off the sounding state');
    const notedAt = toggle.indexOf('Player not detected');
    const startingAt = toggle.indexOf('playerFillerStarting = true;');
    assert.ok(notedAt !== -1, 'the toggle names the missing player');
    assert.ok(startingAt !== -1 && notedAt < startingAt,
        'the not-detected surface comes before the optimistic Starting state');
    assert.ok(toggle.includes('This start is queued'), 'the dashboard says the start is queued, not started');
});
