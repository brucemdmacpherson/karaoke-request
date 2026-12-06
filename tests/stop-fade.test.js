// Tests for the host Stop fade (Bruce, Dec 6, 2026): pressing
// Stop on a karaoke track ramps the track's gain to zero over
// 2 seconds before the ordinary stop teardown runs, instead
// of cutting the song dead. The fade lives in wrappers
// (runStopFade / stopPlaybackWithFade) used by the host Stop
// entry points only: stopPlayback itself, and the track-end
// flow that calls it, are untouched, so a natural end, the
// silence-onset transition, and the filler paths keep their
// exact behavior.
//
// The real rampTo / fadeLocalTo / runStopFade /
// stopPlaybackWithFade are extracted from app.js and run in a
// vm against a virtual clock (rampTo measures from Date.now,
// so the clock makes the 2 s ramp deterministic), with
// stopPlayback stubbed to record the teardown and reproduce
// its visible effects (playing false, position 0, stage
// stopped). The wiring (Stop button branches, dashboard
// stage-stop commands, transport guards) is pinned against
// the app.js source.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP_JS = fs.readFileSync(path.join(__dirname, '..', 'public', 'player', 'app.js'), 'utf8');

// Extract a top-level function body from app.js by brace
// matching, skipping strings and comments, so the test runs
// the shipped code (tests/spotify-filler-resume.test.js shape).
function extractBlock(src, startMarker) {
    const start = src.indexOf(startMarker);
    assert.notStrictEqual(start, -1, 'marker not found: ' + startMarker);
    const open = src.indexOf('{', start);
    assert.notStrictEqual(open, -1, 'no opening brace after: ' + startMarker);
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

function extractConst(src, name) {
    const m = src.match(new RegExp('const ' + name + ' = [^;]*;'));
    assert.ok(m, 'expected to find const ' + name + ' in app.js');
    return m[0];
}

const TRACK = { queueId: 'q1', artist: 'Journey', title: "Don't Stop Believin'", kind: 'cdg' };

function makeWorld(opts) {
    const o = Object.assign({ playing: true, filler: false, current: TRACK }, opts || {});
    let now = 0;
    const timers = [];
    const calls = { stopPlayback: 0, gains: [] };
    const logs = [];
    const sandbox = {
        console,
        Date: { now: () => now },
        setTimeout: (fn, ms) => { const t = { at: now + (ms || 0), fn, cleared: false }; timers.push(t); return t; },
        clearTimeout: (t) => { if (t) t.cleared = true; },
        state: {
            current: o.current,
            playing: o.playing,
            position: 30,
            volume: 0.8
        },
        trackEnding: false,
        stageStopped: false,
        stopFadeInProgress: false,
        stopFadePromise: null,
        stopFadeTeardownPromise: null,
        fadeLevel: 1,
        fadeGen: { n: 0 },
        gainNode: null,
        isFillerCurrent: () => o.filler,
        loadLog: (event, detail) => { logs.push([event, detail]); },
        applyGain: () => { calls.gains.push(sandbox.state.volume * sandbox.fadeLevel); },
        // The teardown stand-in: records the call and
        // reproduces stopPlayback's visible end state.
        stopPlayback: () => {
            calls.stopPlayback++;
            sandbox.state.playing = false;
            sandbox.state.position = 0;
            sandbox.stageStopped = true;
        }
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(extractConst(APP_JS, 'STOP_FADE_MS'), sandbox);
    vm.runInContext(extractConst(APP_JS, 'FADE_STEP_MS'), sandbox);
    vm.runInContext(extractBlock(APP_JS, 'async function rampTo(get, set, target, ms, gen) {'), sandbox);
    vm.runInContext(extractBlock(APP_JS, 'async function fadeLocalTo(target, ms) {'), sandbox);
    vm.runInContext(extractBlock(APP_JS, 'function runStopFade(c) {'), sandbox);
    vm.runInContext(extractBlock(APP_JS, 'async function stopPlaybackWithFade() {'), sandbox);

    const flush = async () => { for (let i = 0; i < 25; i++) await Promise.resolve(); };
    async function advance(ms) {
        const target = now + ms;
        for (;;) {
            const due = timers.filter(t => !t.cleared && t.at <= target).sort((a, b) => a.at - b.at)[0];
            if (!due) break;
            now = due.at;
            due.cleared = true;
            due.fn();
            await flush();
        }
        now = target;
        await flush();
    }
    return { sandbox, calls, logs, advance, flush };
}

test('STOP_FADE_MS is 2 seconds', () => {
    const m = APP_JS.match(/const STOP_FADE_MS = (\d+);/);
    assert.ok(m, 'STOP_FADE_MS is declared');
    assert.strictEqual(Number(m[1]), 2000);
});

test('Stop ramps the gain over 2 s and runs the teardown only after the fade', async () => {
    const w = makeWorld();
    const p = w.sandbox.stopPlaybackWithFade();
    await w.flush();
    assert.strictEqual(w.calls.stopPlayback, 0, 'teardown has not run at Stop time');
    assert.strictEqual(w.sandbox.stopFadeInProgress, true, 'the stopping state is raised during the fade');
    await w.advance(1000);
    assert.ok(Math.abs(w.sandbox.fadeLevel - 0.5) < 0.03, 'halfway through the fade the level is ~0.5, got ' + w.sandbox.fadeLevel);
    assert.strictEqual(w.calls.stopPlayback, 0, 'teardown still has not run mid-fade');
    await w.advance(1000);
    await p;
    assert.strictEqual(w.calls.stopPlayback, 1, 'teardown ran once, after the fade completed');
    assert.strictEqual(w.sandbox.fadeLevel, 1, 'the karaoke gain is handed back at full for the next Play');
    assert.strictEqual(w.sandbox.stopFadeInProgress, false, 'the stopping state clears');
    const start = w.logs.find(l => l[0] === 'stop fade start');
    const end = w.logs.find(l => l[0] === 'stop fade end');
    assert.ok(start && start[1].includes("Don't Stop Believin'"), 'stop fade start is logged with the track name');
    assert.ok(start[1].includes('fadeMs=2000'), 'stop fade start logs the fade length');
    assert.ok(end && end[1].includes('completed=yes'), 'stop fade end is logged as completed');
});

test('post-stop state matches the plain stop outcome', async () => {
    const w = makeWorld();
    const p = w.sandbox.stopPlaybackWithFade();
    await w.advance(2000);
    await p;
    assert.strictEqual(w.sandbox.state.playing, false, 'not playing after Stop');
    assert.strictEqual(w.sandbox.state.position, 0, 'position reset to 0, as the plain stop does');
    assert.strictEqual(w.sandbox.stageStopped, true, 'the stage-stopped flag is raised, as the plain stop does');
    assert.ok(w.sandbox.state.current, 'the track stays loaded, as the plain stop leaves it');
});

test('a second Stop during the fade is a no-op: teardown runs once', async () => {
    const w = makeWorld();
    const p1 = w.sandbox.stopPlaybackWithFade();
    await w.advance(500);
    const p2 = w.sandbox.stopPlaybackWithFade();
    const p3 = w.sandbox.runStopFade(w.sandbox.state.current);
    await w.advance(2000);
    await Promise.all([p1, p2, p3]);
    assert.strictEqual(w.calls.stopPlayback, 1, 'teardown ran exactly once');
    assert.strictEqual(w.logs.filter(l => l[0] === 'stop fade start').length, 1, 'only one fade started');
});

test('a natural end during the fade owns the teardown: it runs once, not twice', async () => {
    const w = makeWorld();
    const p = w.sandbox.stopPlaybackWithFade();
    await w.advance(500);
    // The track reaches its natural end mid-fade: the
    // track-end flow sets its guard and runs the teardown
    // itself (the stub stands in for its stopPlayback call).
    w.sandbox.trackEnding = true;
    w.sandbox.stopPlayback();
    await w.advance(2000);
    await p;
    assert.strictEqual(w.calls.stopPlayback, 1, 'teardown ran exactly once in total');
    const end = w.logs.find(l => l[0] === 'stop fade end');
    assert.ok(end && end[1].includes('completed=no'), 'the fade reports it did not complete the stop');
});

test('Stop with nothing playing is a clean no-op fade-wise, exactly the plain stop', async () => {
    const w = makeWorld({ current: null, playing: false });
    await w.sandbox.stopPlaybackWithFade();
    assert.strictEqual(w.calls.stopPlayback, 1, 'the plain stop still runs');
    assert.strictEqual(w.logs.filter(l => l[0] === 'stop fade start').length, 0, 'no fade was started');
    assert.strictEqual(w.sandbox.fadeLevel, 1, 'the gain is untouched');
});

test('Stop on a loaded but paused track does not fade; the plain stop runs', async () => {
    const w = makeWorld({ playing: false });
    await w.sandbox.stopPlaybackWithFade();
    assert.strictEqual(w.calls.stopPlayback, 1);
    assert.strictEqual(w.logs.filter(l => l[0] === 'stop fade start').length, 0, 'no fade for a track that is not sounding');
});

test('Stop with a filler on stage does not fade the karaoke gain', async () => {
    const w = makeWorld({ filler: true });
    await w.sandbox.stopPlaybackWithFade();
    assert.strictEqual(w.calls.stopPlayback, 1, 'the plain stop still runs');
    assert.strictEqual(w.logs.filter(l => l[0] === 'stop fade start').length, 0, 'no karaoke fade for a filler');
    assert.strictEqual(w.sandbox.fadeLevel, 1, 'the karaoke gain is untouched');
});

test('wiring: the Stop button fades in both branches, and only there plus the dashboard stage-stops', () => {
    const stopBtn = extractBlock(APP_JS, "$('stopBtn').addEventListener('click', async () => {");
    assert.ok(stopBtn.includes('await runStopFade(state.current);'), 'the Auto start Stop branch fades before the end flow');
    assert.ok(stopBtn.indexOf('runStopFade') < stopBtn.indexOf('onTrackEnded()'), 'the fade precedes onTrackEnded in the Auto start branch');
    assert.ok(stopBtn.includes('await stopPlaybackWithFade();'), 'the plain Stop branch uses the fade wrapper');
    assert.ok(!stopBtn.includes('\n        stopPlayback();'), 'the plain Stop branch no longer calls the bare stop');

    const cmdSection = APP_JS.slice(APP_JS.indexOf('async function applyServerCommand(cmd) {'), APP_JS.indexOf('async function applyServerCommands'));
    const fadedStops = (cmdSection.match(/await stopPlaybackWithFade\(\);/g) || []).length;
    assert.strictEqual(fadedStops, 3, 'queue-remove, queue-mark-sung, and queue-clear fade the stage stop');
    assert.ok(cmdSection.includes("if (!stopFadeInProgress) pausePlayback();"), 'a dashboard Pause during the fade is ignored');

    const rowRemove = APP_JS.slice(APP_JS.indexOf("mkBtn('✕', 'Remove'"), APP_JS.indexOf('// --- library UI'));
    assert.ok(rowRemove.includes('await stopPlaybackWithFade();'), 'the player queue-row Remove fades the stage stop');
});

test('wiring: the internal stop paths are unchanged (no fade inside stopPlayback or onTrackEnded)', () => {
    const stopBody = extractBlock(APP_JS, 'function stopPlayback() {');
    assert.ok(!stopBody.includes('fadeLocalTo') && !stopBody.includes('runStopFade') && !stopBody.includes('STOP_FADE'),
        'stopPlayback itself carries no fade: the track-end flow that calls it is unchanged');
    assert.ok(APP_JS.includes('async function onTrackEnded() {'), 'onTrackEnded keeps its exact signature and shape');
    const seek = extractBlock(APP_JS, 'function seekTo(t) {');
    assert.ok(seek.includes('if (stopFadeInProgress) return;'), 'seek leaves a fading track alone');
    assert.ok(APP_JS.includes('stopPlaybackWithFade, runStopFade, isStopFading:'), 'the test API exposes the fade wrapper');
    assert.ok(APP_JS.includes('stopFadeMs: STOP_FADE_MS'), 'the fade constants expose the stop fade length');
});
