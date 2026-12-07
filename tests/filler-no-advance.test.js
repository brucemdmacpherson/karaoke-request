// Auto start must never autoplay the next karaoke track
// (v3.9.53, Bruce live on v3.9.52). Bruce's item 1 spec is
// absolute: Auto start's only job is to auto-start filler. On
// v3.9.52 a track that ended mid-track handed the stage to the
// next queued singer instead of starting the filler, because
// onTrackEnded's long-standing fallback ("filler can't start ->
// play the next singer instead of dead air") fired whenever a
// single filler start attempt returned false: a transient
// Spotify start failure, or a filler-track restart failure, was
// enough.
//
// The fix: when filler is CONFIGURED (Spotify linked, or a
// filler folder handle stored), a failed start is retried once
// and then the player goes idle with the reason on the main
// line; the queue never advances. The fallback survives only
// when no filler is configured at all.
//
// The real onTrackEnded, fillerConfigured, and autoMusicOn are
// extracted from app.js and run in a vm with stubbed transport:
// startFillerTrack is scripted per case, and loadTrack /
// loadNowPlaying are spies, so "the queue advanced" is directly
// observable.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP_JS = fs.readFileSync(path.join(__dirname, '..', 'public', 'player', 'app.js'), 'utf8');

function extractFunction(src, name, isAsync) {
    const re = new RegExp((isAsync ? 'async function ' : 'function ') + name + '\\(\\) \\{[\\s\\S]*?\\n\\}');
    const m = src.match(re);
    assert.ok(m, 'expected to find ' + name + ' in app.js');
    return m[0];
}

function makeEngine(opts) {
    const o = Object.assign({
        fillerResults: [true],     // startFillerTrack outcomes, in call order
        fillerSource: 'spotify',
        spotifyTokens: { accessToken: 'x' },
        fillerHandle: null,
        autoMusic: true,
        fillerMode: true,
        finishedQueueId: 'q1',     // the track that just ended
        waitingSinger: true
    }, opts || {});
    const calls = { fillerStarts: 0, loadTrack: [], loadNowPlaying: 0 };
    const els = {};
    const el = (id) => els[id] || (els[id] = { textContent: '', style: {} });
    const nextItem = { queueId: 'q2', singer: 'Next Singer', artist: 'A', title: 'T', paused: false };
    const sandbox = {
        console,
        CROSSFADE_MS: 6000,
        trackEnding: false,
        fillerHandle: o.fillerHandle,
        state: {
            filler: o.fillerMode,
            fillerStatus: 'Filler could not start: test reason',
            spotifyTokens: o.spotifyTokens,
            settings: { autoMusic: o.autoMusic, fillerSource: o.fillerSource },
            current: { item: { queueId: o.finishedQueueId }, kind: 'cdg', singer: 'Singer One' },
            queue: {
                state: {
                    queue: o.waitingSinger ? [nextItem] : [],
                    nowPlaying: 'q2',
                    currentRotation: 1
                },
                markSung: () => ({ sung: { queueId: o.finishedQueueId }, nowPlaying: 'q2', currentRotation: 1 })
            }
        },
        $: el,
        // Filler load-diagnostics logging (Workstream C): the
        // extracted functions log their filler decisions; the log
        // sink is a no-op here (the log shapes are pinned by
        // tests/filler-load-diagnostics.test.js).
        fillerLog: () => {},
        // Dec 5, 2026: onTrackEnded also clears the small line
        // under the now line when a filler track ends; that DOM
        // helper is stubbed here (its display behavior is
        // covered by tests/spotify-now-playing.test.js).
        setNowSubLine: () => {},
        fillerKindForLog: () => 'spotify',
        fillerSourceForLog: () => 'test',
        stopPlayback: () => {},
        saveSetting: async () => {},
        saveQueueSession: () => {},
        refreshQueue: () => {},
        broadcastState: () => {},
        broadcastQueue: () => {},
        startFillerTrack: async () => {
            calls.fillerStarts++;
            return o.fillerResults[Math.min(calls.fillerStarts - 1, o.fillerResults.length - 1)];
        },
        loadTrack: async (item) => { calls.loadTrack.push(item.queueId); return true; },
        loadNowPlaying: async () => { calls.loadNowPlaying++; return true; }
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    const src = [
        // The stop-landing flag updateFillerToggleBtn reads
        // (Dec 7, 2026); nothing is stopping in these scenarios.
        'let fillerStopping = false;',
        extractFunction(APP_JS, 'autoMusicOn', false),
        extractFunction(APP_JS, 'fillerConfigured', false),
        extractFunction(APP_JS, 'updateFillerToggleBtn', false),
        extractFunction(APP_JS, 'armFillerMode', true),
        extractFunction(APP_JS, 'onTrackEnded', true),
        'this.__end = onTrackEnded; this.__configured = fillerConfigured;'
    ].join('\n');
    vm.runInContext(src, sandbox);
    return { end: () => vm.runInContext('__end()', sandbox), calls, els, sandbox };
}

test('track ends mid-track, Auto start on, filler configured: filler starts, queue does not advance', async () => {
    const e = makeEngine({ fillerResults: [true] });
    await e.end();
    assert.strictEqual(e.calls.fillerStarts, 1, 'the filler start was attempted');
    assert.deepStrictEqual(e.calls.loadTrack, [], 'loadTrack must not run: the next karaoke track never autoplays');
    assert.strictEqual(e.calls.loadNowPlaying, 0, 'loadNowPlaying must not run');
});

test('configured filler failing once is retried, and the retry success still keeps the queue put', async () => {
    const e = makeEngine({ fillerResults: [false, true] });
    await e.end();
    assert.strictEqual(e.calls.fillerStarts, 2, 'a configured filler gets one retry');
    assert.deepStrictEqual(e.calls.loadTrack, [], 'the queue must not advance');
    assert.strictEqual(e.calls.loadNowPlaying, 0, 'the queue must not advance');
});

test('configured filler failing twice goes idle with the reason, never advances the queue', async () => {
    const e = makeEngine({ fillerResults: [false, false] });
    await e.end();
    assert.strictEqual(e.calls.fillerStarts, 2, 'one start plus one retry');
    assert.deepStrictEqual(e.calls.loadTrack, [], 'the queue must not advance even when the filler cannot start');
    assert.strictEqual(e.calls.loadNowPlaying, 0, 'the queue must not advance even when the filler cannot start');
    assert.strictEqual(e.els.nowLine.textContent, 'Filler could not start: test reason',
        'the idle line carries the filler reason instead of a bare Nothing playing');
});

test('no filler configured at all: the legacy fallback still plays the next singer', async () => {
    const e = makeEngine({ fillerResults: [false], spotifyTokens: null });
    await e.end();
    assert.strictEqual(e.calls.fillerStarts, 1, 'no retry when nothing is configured');
    assert.deepStrictEqual(e.calls.loadTrack, ['q2'], 'with no filler configured, the next singer still takes the stage');
});

test('a filler track ending with configured filler restarts the filler, not the waiting singer', async () => {
    const e = makeEngine({ fillerResults: [false, true], finishedQueueId: 'filler-abc' });
    await e.end();
    assert.strictEqual(e.calls.fillerStarts, 2, 'the filler restart was attempted and retried');
    assert.strictEqual(e.calls.loadNowPlaying, 0, 'the waiting singer must not take the stage');
    assert.deepStrictEqual(e.calls.loadTrack, [], 'the queue must not advance');
});

test('a filler track ending, configured filler failing twice: idle, waiting singer NOT started', async () => {
    const e = makeEngine({ fillerResults: [false, false], finishedQueueId: 'filler-abc' });
    await e.end();
    assert.strictEqual(e.calls.fillerStarts, 2, 'one restart plus one retry');
    assert.strictEqual(e.calls.loadNowPlaying, 0, 'Auto start must never autoplay the next karaoke track');
});

test('Auto start off: a finished song still hands the stage to the next singer, as before', async () => {
    const e = makeEngine({ autoMusic: false });
    await e.end();
    assert.strictEqual(e.calls.fillerStarts, 0, 'no filler attempt with Auto start off');
    assert.deepStrictEqual(e.calls.loadTrack, ['q2'], 'the next singer takes the stage when Auto start is off');
});

// v3.9.56 (Bruce live on v3.9.55, Dec 5 2026): with Auto start
// checked and Spotify linked, the filler only auto-started
// after he had pushed Start Filler once; with the mode never
// pushed, a song end went idle. The fix: fillerConfigured no
// longer asks the mode, and the automatic paths arm the mode
// themselves (armFillerMode) when Auto start is on and a
// source is configured.
test('mode never pushed, Auto start on, filler configured: the filler starts and the mode arms', async () => {
    const e = makeEngine({ fillerMode: false, fillerResults: [true] });
    await e.end();
    assert.strictEqual(e.calls.fillerStarts, 1, 'the filler start was attempted without a manual Start Filler');
    assert.deepStrictEqual(e.calls.loadTrack, [], 'the next karaoke track never autoplays');
    assert.strictEqual(e.calls.loadNowPlaying, 0, 'loadNowPlaying must not run');
    assert.strictEqual(e.sandbox.state.filler, true, 'the auto start armed the filler mode');
});

test('mode never pushed, configured filler failing twice: retry, then idle with the reason, no advance', async () => {
    const e = makeEngine({ fillerMode: false, fillerResults: [false, false] });
    await e.end();
    assert.strictEqual(e.calls.fillerStarts, 2, 'one start plus one retry');
    assert.deepStrictEqual(e.calls.loadTrack, [], 'the queue must not advance even when the filler cannot start');
    assert.strictEqual(e.els.nowLine.textContent, 'Filler could not start: test reason',
        'the idle line carries the filler reason');
});

test('mode never pushed and nothing configured: the legacy fallback still plays the next singer', async () => {
    const e = makeEngine({ fillerMode: false, fillerResults: [false], spotifyTokens: null });
    await e.end();
    assert.strictEqual(e.calls.fillerStarts, 0, 'no filler attempt when nothing is configured and the mode is off');
    assert.deepStrictEqual(e.calls.loadTrack, ['q2'], 'with no filler configured, the next singer still takes the stage');
    assert.strictEqual(e.sandbox.state.filler, false, 'the mode stays off');
});

test('mode never pushed, Auto start off: no arming, the next singer takes the stage', async () => {
    const e = makeEngine({ fillerMode: false, autoMusic: false });
    await e.end();
    assert.strictEqual(e.calls.fillerStarts, 0, 'no filler attempt with Auto start off');
    assert.deepStrictEqual(e.calls.loadTrack, ['q2'], 'the next singer takes the stage when Auto start is off');
    assert.strictEqual(e.sandbox.state.filler, false, 'Auto start off never arms the mode');
});

test('a filler track ending, mode off but configured: the filler restarts and the mode arms', async () => {
    const e = makeEngine({ fillerMode: false, fillerResults: [true], finishedQueueId: 'filler-abc' });
    await e.end();
    assert.strictEqual(e.calls.fillerStarts, 1, 'the filler restart was attempted');
    assert.strictEqual(e.calls.loadNowPlaying, 0, 'the waiting singer must not take the stage');
    assert.strictEqual(e.sandbox.state.filler, true, 'the restart armed the filler mode');
});

test('Stop routes a loaded singer track through the track-end filler path when filler is configured', () => {
    const m = APP_JS.match(/\$\('stopBtn'\)\.addEventListener\('click', async \(\) => \{[\s\S]*?\}\);/);
    assert.ok(m, 'expected to find the stop button handler in app.js');
    assert.ok(m[0].includes('await onTrackEnded();'), 'Stop ends the track through onTrackEnded so the filler takes the gap');
    assert.ok(m[0].includes('fillerConfigured()'), 'the Stop routing is gated on filler being configured');
    // Dec 6, 2026: the plain Stop now goes through the host
    // Stop fade wrapper (it fades the track out over 2 s and
    // then runs the same plain stop), and the track-end
    // route fades first via runStopFade; the routing pinned
    // here is unchanged.
    assert.ok(m[0].includes('await runStopFade(state.current);'), 'the track-end route fades the track out first');
    assert.ok(m[0].includes('await stopPlaybackWithFade();'), 'the plain Stop remains for every other case (through the Stop fade wrapper)');
});
