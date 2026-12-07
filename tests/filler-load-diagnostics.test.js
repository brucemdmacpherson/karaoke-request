// Tests for the filler activity in the load diagnostics log
// (Workstream C, 2026-12-05). Bruce: "In order to troubleshoot
// this, I think the log should capture what's going on with the
// filler music." The change is LOGGING ONLY: app.js now writes
// filler events into the same KaraokeLoadLog the track loads use
// (public/player/lib/loadlog.js, shown by load-diagnostics.html),
// at the decision points, not just on success:
//
//   filler start requested / filler started /
//   filler start skipped (with the gate reason) /
//   filler start retry / filler mode armed /
//   filler stop requested / filler stopped / filler stop skipped /
//   filler track changed / filler error /
//   filler playing confirmed / filler sdk heal start /
//   filler sdk heal ok / filler sdk heal failed /
//   filler sdk not ready (the Dec 5, 2026 SDK self-heal)
//
// These tests run the real extracted functions (startFillerTrack,
// setFiller, fadeOutFillerInner, onTrackEnded) in vm sandboxes
// with a capturing loadLog, in the style of
// tests/filler-no-advance.test.js, plus source assertions for
// the Spotify paths (whose full machinery is too heavy to extract)
// and a shape check against the real load log library.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PLAYER = path.join(__dirname, '..', 'public', 'player');
const APP_JS = fs.readFileSync(path.join(PLAYER, 'app.js'), 'utf8');

function extractFunction(src, name, isAsync, args) {
    const re = new RegExp((isAsync ? 'async function ' : 'function ') + name +
        '\\(' + (args || '') + '\\) \\{[\\s\\S]*?\\n\\}');
    const m = src.match(re);
    assert.ok(m, 'expected to find ' + name + ' in app.js');
    return m[0];
}

function freshLogLib() {
    const store = new Map();
    global.localStorage = {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => { store.set(k, String(v)); },
        removeItem: (k) => { store.delete(k); }
    };
    delete require.cache[require.resolve(path.join(PLAYER, 'lib', 'loadlog.js'))];
    return require(path.join(PLAYER, 'lib', 'loadlog.js'));
}

test('a filler entry has the same shape as a load entry in the real log library', () => {
    const Log = freshLogLib();
    Log.log('filler start requested', 'source=manual; filler=spotify; mode=on; configured=yes');
    Log.log('filler start skipped', 'reason=filler mode is off; source=manual; filler=local file');
    const list = Log.entries();
    assert.strictEqual(list.length, 2);
    for (const e of list) {
        assert.ok(!isNaN(Date.parse(e.t)), 'entry carries a wall-clock timestamp');
        assert.ok(typeof e.ms === 'number', 'entry carries elapsed ms');
        assert.ok(e.event.startsWith('filler '), 'event is a filler event: ' + e.event);
        assert.ok(e.detail.includes('='), 'detail is key=value pairs: ' + e.detail);
    }
    const text = Log.format();
    assert.ok(/filler start requested/.test(text) && /reason=filler mode is off/.test(text),
        'the copied text carries the filler events and reasons: ' + text);
});

test('fillerLog prefixes every event with "filler " and goes through loadLog', () => {
    const logs = [];
    const sandbox = { loadLog: (event, detail) => logs.push({ event, detail }), console };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(extractFunction(APP_JS, 'fillerLog', false, 'event, detail') +
        '\nthis.__log = fillerLog;', sandbox);
    vm.runInContext("__log('started', 'source=manual; filler=local file; identity=X')", sandbox);
    assert.deepStrictEqual(logs, [{ event: 'filler started', detail: 'source=manual; filler=local file; identity=X' }]);
});

test('app.js logs every filler event kind at its decision points', () => {
    for (const ev of ['start requested', 'started', 'start skipped', 'start retry',
        'mode armed', 'stop requested', 'stopped', 'stop skipped', 'track changed', 'error',
        'playing confirmed', 'sdk heal start', 'sdk heal ok', 'sdk heal failed', 'sdk not ready']) {
        assert.ok(APP_JS.includes("fillerLog('" + ev + "'"), 'app.js must log "filler ' + ev + '"');
    }
    // The started / track-changed identities for Spotify.
    // (The label/playlist id now ride the staged start object
    // since the stage/fire split for the filler pre-load.)
    assert.ok(APP_JS.includes("'; filler=spotify; identity=' + staged.label"),
        'a Spotify start logs the playlist / Liked Songs identity');
    assert.ok(APP_JS.includes("'; playlist=' + staged.playlistId"),
        'a Spotify playlist start logs the playlist id');
    assert.ok(APP_JS.includes("fillerLog('track changed', 'filler=spotify; track='"),
        'a Spotify track change logs the new track');
    assert.ok(APP_JS.includes("'; uri=' + uri"),
        'a Spotify track change logs the track uri');
    // Stop reasons for the three stop paths Bruce named.
    assert.ok(APP_JS.includes("fillerStopReason = 'Play pressed (a singer takes the stage)';"),
        'Play pressed is a logged filler stop reason');
    assert.ok(APP_JS.includes("fillerStopReason = 'track load (a singer track is loading)';"),
        'a singer track load is a logged filler stop reason');
    assert.ok(APP_JS.includes("requestSource === 'manual' ? 'manual stop'"),
        'a manual stop is a logged filler stop reason');
    // The diagnostics page says filler activity is in the log.
    const page = fs.readFileSync(path.join(PLAYER, 'load-diagnostics.html'), 'utf8');
    assert.ok(page.includes('Filler music activity is logged'), 'the diagnostics page mentions the filler entries');
});

// --- startFillerTrack: gates log their reasons -------------------

function makeStartHarness(o) {
    const logs = [];
    const calls = { spotify: 0, play: 0 };
    const sandbox = {
        console,
        loadLog: (event, detail) => logs.push({ event, detail }),
        state: {
            filler: o.filler !== false,
            current: o.current || null,
            spotifyFillerPlaying: !!o.spotifyPlaying,
            spotifyTokens: o.spotifyTokens || null,
            settings: { fillerSource: o.source || 'local' }
        },
        fillerHandle: o.handle === undefined ? { name: 'Filler' } : o.handle,
        fillerFolderAttached: !!o.attached,
        restoreFillerFolder: async () => {},
        pickFillerFolderFile: async () => (o.pick === undefined ? { name: 'song.mp3' } : o.pick),
        playFillerFile: async () => { calls.play++; return true; },
        startSpotifyFiller: async () => { calls.spotify++; return true; },
        // The filler pre-load (Dec 5, 2026): never staged in
        // these scenarios, so the take is empty and the cold
        // paths below run exactly as before.
        takeFillerPreload: () => null,
        firePreloadedFiller: async () => false,
        setFillerStatus: () => {}
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    const src = [
        "let fillerStartSource = 'manual';",
        "let fillerStopReason = '';",
        "let fillerStartGen = 0;",
        extractFunction(APP_JS, 'fillerKindForLog', false),
        extractFunction(APP_JS, 'fillerSourceForLog', false),
        extractFunction(APP_JS, 'fillerLog', false, 'event, detail'),
        extractFunction(APP_JS, 'fillerConfigured', false),
        extractFunction(APP_JS, 'startFillerTrack', true, 'fadeMs, forLoadWindow'),
        'this.__start = startFillerTrack;'
    ].join('\n');
    vm.runInContext(src, sandbox);
    return { start: () => vm.runInContext('__start()', sandbox), logs, calls };
}

test('start requested is logged with source, kind, mode and configured state', async () => {
    const h = makeStartHarness({ attached: true });
    assert.strictEqual(await h.start(), true);
    assert.strictEqual(h.calls.play, 1, 'the local file plays');
    assert.strictEqual(h.logs[0].event, 'filler start requested');
    assert.strictEqual(h.logs[0].detail, 'source=manual; filler=local file; mode=on; configured=yes');
});

test('start skipped: filler mode off', async () => {
    const h = makeStartHarness({ filler: false, attached: true });
    assert.strictEqual(await h.start(), false);
    const skip = h.logs.find(l => l.event === 'filler start skipped');
    assert.ok(skip && skip.detail.includes('reason=filler mode is off'), JSON.stringify(h.logs));
    assert.strictEqual(h.calls.play, 0, 'nothing plays');
});

test('start skipped: a karaoke track is loaded (the busy gate on main)', async () => {
    const h = makeStartHarness({ attached: true, current: { item: { queueId: 'q1', title: 'Song X' }, title: 'Song X' } });
    assert.strictEqual(await h.start(), false);
    const skip = h.logs.find(l => l.event === 'filler start skipped');
    assert.ok(skip && skip.detail.includes('reason=karaoke track loaded (Song X)'), JSON.stringify(h.logs));
});

test('start skipped: Spotify filler already playing', async () => {
    const h = makeStartHarness({ attached: true, spotifyPlaying: true });
    assert.strictEqual(await h.start(), false);
    const skip = h.logs.find(l => l.event === 'filler start skipped');
    assert.ok(skip && skip.detail.includes('reason=Spotify filler already playing'), JSON.stringify(h.logs));
});

test('start skipped: local filler not configured (no folder picked)', async () => {
    const h = makeStartHarness({ handle: null, pick: null });
    assert.strictEqual(await h.start(), false);
    const skip = h.logs.find(l => l.event === 'filler start skipped');
    assert.ok(skip && skip.detail.includes('reason=not configured (no filler folder picked)'), JSON.stringify(h.logs));
});

test('start skipped: filler folder stored but not attached', async () => {
    const h = makeStartHarness({ attached: false, pick: null });
    assert.strictEqual(await h.start(), false);
    const skip = h.logs.find(l => l.event === 'filler start skipped');
    assert.ok(skip && skip.detail.includes('reason=filler folder not attached'), JSON.stringify(h.logs));
});

test('start skipped: folder attached but holds no playable files', async () => {
    const h = makeStartHarness({ attached: true, pick: null });
    assert.strictEqual(await h.start(), false);
    const skip = h.logs.find(l => l.event === 'filler start skipped');
    assert.ok(skip && skip.detail.includes('reason=no playable audio files in the filler folder'), JSON.stringify(h.logs));
});

test('a Spotify start is delegated and logged as a Spotify request', async () => {
    const h = makeStartHarness({ source: 'spotify', spotifyTokens: { accessToken: 'x' } });
    assert.strictEqual(await h.start(), true);
    assert.strictEqual(h.calls.spotify, 1, 'the Spotify filler start runs');
    assert.strictEqual(h.logs[0].detail, 'source=manual; filler=spotify; mode=on; configured=yes');
});

// --- setFiller: the manual / dashboard path -----------------------

function makeSetFillerHarness(o) {
    const logs = [];
    const calls = { start: 0, fadeOut: 0 };
    const els = {};
    const sandbox = {
        console,
        loadLog: (event, detail) => logs.push({ event, detail }),
        state: {
            filler: false,
            current: o.current || null,
            spotifyFillerPlaying: !!o.spotifyPlaying,
            settings: { fillerSource: o.source || 'local' }
        },
        fillerFadeOutPromise: null,
        saveSetting: async () => {},
        updateFillerToggleBtn: () => {},
        startFillerTrack: async () => { calls.start++; return true; },
        fadeOutFiller: async () => { calls.fadeOut++; return true; },
        // setFiller(false) cancels a staged filler pre-load;
        // none is staged in these scenarios.
        cancelFillerPreload: () => {},
        setFillerStatus: () => {},
        $: (id) => els[id] || (els[id] = { textContent: '', style: {} })
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    const src = [
        "let fillerStartSource = '';",
        "let fillerStopReason = '';",
        "let fillerStartGen = 0;",
        // The stop-landing state setFiller reads and writes
        // (Dec 7, 2026): declared so the extracted function
        // runs against the same module state as in app.js.
        "let fillerStopping = false;",
        "let fillerPromptStop = false;",
        extractFunction(APP_JS, 'fillerKindForLog', false),
        extractFunction(APP_JS, 'fillerSourceForLog', false),
        extractFunction(APP_JS, 'isFillerCurrent', false),
        extractFunction(APP_JS, 'fillerPlayingKindForLog', false),
        extractFunction(APP_JS, 'fillerLog', false, 'event, detail'),
        extractFunction(APP_JS, 'setFiller', true, 'on'),
        'this.__set = setFiller;'
    ].join('\n');
    vm.runInContext(src, sandbox);
    return { set: (on) => vm.runInContext('__set(' + on + ')', sandbox), logs, calls };
}

test('setFiller(true) with a song loaded logs the busy skip instead of silence', async () => {
    const h = makeSetFillerHarness({ current: { item: { queueId: 'q1', title: 'T' } } });
    await h.set(true);
    assert.strictEqual(h.calls.start, 0, 'the filler does not start over a song');
    const skip = h.logs.find(l => l.event === 'filler start skipped');
    assert.ok(skip && skip.detail.includes('reason=karaoke track loaded') && skip.detail.includes('source=manual'),
        JSON.stringify(h.logs));
});

test('setFiller(true) while idle starts the filler and logs no skip', async () => {
    const h = makeSetFillerHarness({});
    await h.set(true);
    assert.strictEqual(h.calls.start, 1, 'the filler start runs');
    assert.ok(!h.logs.some(l => l.event === 'filler start skipped'), JSON.stringify(h.logs));
});

test('setFiller(false) logs a manual stop request', async () => {
    const h = makeSetFillerHarness({ spotifyPlaying: true });
    await h.set(false);
    const req = h.logs.find(l => l.event === 'filler stop requested');
    assert.ok(req && req.detail.includes('reason=manual stop') && req.detail.includes('filler=spotify'),
        JSON.stringify(h.logs));
});

// --- fadeOutFillerInner: the actual stop --------------------------

function makeFadeHarness(o) {
    const logs = [];
    const els = {};
    const sandbox = {
        console,
        loadLog: (event, detail) => logs.push({ event, detail }),
        state: {
            current: o.current || null,
            spotifyFillerPlaying: !!o.spotifyPlaying,
            settings: { fillerSource: o.source || 'local' }
        },
        FADE_MS: 3000,
        fadeLevel: 1,
        spotifyFadeLevel: 1,
        fadeSpotifyTo: async () => o.fadeOk !== false,
        fadeLocalTo: async () => o.fadeOk !== false,
        pauseSpotifyFiller: () => {},
        applySpotifyVolume: () => {},
        applyGain: () => {},
        stopPlayback: () => {},
        broadcastState: () => {},
        broadcastQueue: () => {},
        setFillerStatus: () => {},
        $: (id) => els[id] || (els[id] = { textContent: '', style: {} })
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    const src = [
        "let fillerStartSource = '';",
        "let fillerStopReason = '';",
        "let fillerStartGen = 0;",
        // The prompt-stop flag fadeOutFillerInner consumes at
        // entry (Dec 7, 2026); it stays false in these fade
        // scenarios, so the faded paths run exactly as before.
        "let fillerPromptStop = false;",
        extractFunction(APP_JS, 'fillerKindForLog', false),
        extractFunction(APP_JS, 'isFillerCurrent', false),
        extractFunction(APP_JS, 'fillerPlayingKindForLog', false),
        extractFunction(APP_JS, 'fillerLog', false, 'event, detail'),
        extractFunction(APP_JS, 'setNowSubLine', false, 'text'),
        extractFunction(APP_JS, 'fadeOutFillerInner', true, 'ms'),
        'this.__fade = fadeOutFillerInner;',
        'this.__setReason = (r) => { fillerStopReason = r; };'
    ].join('\n');
    vm.runInContext(src, sandbox);
    return {
        fade: () => vm.runInContext('__fade()', sandbox),
        setReason: (r) => vm.runInContext('__setReason(' + JSON.stringify(r) + ')', sandbox),
        logs
    };
}

test('a Spotify fade-out logs filler stopped with the reason the caller set', async () => {
    const h = makeFadeHarness({ spotifyPlaying: true });
    h.setReason('Play pressed (a singer takes the stage)');
    assert.strictEqual(await h.fade(), true);
    const stopped = h.logs.find(l => l.event === 'filler stopped');
    assert.ok(stopped && stopped.detail === 'reason=Play pressed (a singer takes the stage); filler=spotify',
        JSON.stringify(h.logs));
});

test('a local fade-out logs filler stopped with the default reason', async () => {
    const h = makeFadeHarness({ current: { item: { queueId: 'filler-abc', title: 'Filler Song' } } });
    assert.strictEqual(await h.fade(), true);
    const stopped = h.logs.find(l => l.event === 'filler stopped');
    assert.ok(stopped && stopped.detail === 'reason=filler stop requested; filler=local file',
        JSON.stringify(h.logs));
});

test('a superseded fade-out logs filler stop skipped, not stopped', async () => {
    const h = makeFadeHarness({ spotifyPlaying: true, fadeOk: false });
    assert.strictEqual(await h.fade(), false);
    assert.ok(h.logs.some(l => l.event === 'filler stop skipped'), JSON.stringify(h.logs));
    assert.ok(!h.logs.some(l => l.event === 'filler stopped'), JSON.stringify(h.logs));
});

test('a fade-out with nothing playing logs no stop', async () => {
    const h = makeFadeHarness({});
    assert.strictEqual(await h.fade(), false);
    assert.ok(!h.logs.some(l => l.event === 'filler stopped' || l.event === 'filler stop skipped'),
        JSON.stringify(h.logs));
});

// --- onTrackEnded: retry-then-idle is logged ----------------------

function makeEndHarness(o) {
    const logs = [];
    const calls = { fillerStarts: 0 };
    const els = {};
    const nextItem = { queueId: 'q2', singer: 'Next Singer', artist: 'A', title: 'T', paused: false };
    const sandbox = {
        console,
        loadLog: (event, detail) => logs.push({ event, detail }),
        CROSSFADE_MS: 6000,
        trackEnding: false,
        fillerHandle: null,
        state: {
            filler: o.fillerMode !== false,
            fillerStatus: 'Filler could not start: test reason',
            spotifyTokens: { accessToken: 'x' },
            settings: { autoMusic: o.autoMusic !== false, fillerSource: 'spotify' },
            current: { item: { queueId: o.finishedQueueId || 'q1' }, kind: 'cdg', singer: 'Singer One' },
            queue: {
                state: { queue: [nextItem], nowPlaying: 'q2', currentRotation: 1 },
                markSung: () => ({ sung: { queueId: 'q1' }, nowPlaying: 'q2', currentRotation: 1 })
            }
        },
        $: (id) => els[id] || (els[id] = { textContent: '', style: {} }),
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
        loadTrack: async () => true,
        loadNowPlaying: async () => true
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    const src = [
        "let fillerStartSource = '';",
        "let fillerStopReason = '';",
        "let fillerStartGen = 0;",
        // The stop-landing flag updateFillerToggleBtn reads
        // (Dec 7, 2026); nothing is stopping in these song-end
        // scenarios.
        "let fillerStopping = false;",
        extractFunction(APP_JS, 'fillerKindForLog', false),
        extractFunction(APP_JS, 'fillerSourceForLog', false),
        extractFunction(APP_JS, 'fillerLog', false, 'event, detail'),
        extractFunction(APP_JS, 'autoMusicOn', false),
        extractFunction(APP_JS, 'fillerConfigured', false),
        extractFunction(APP_JS, 'updateFillerToggleBtn', false),
        extractFunction(APP_JS, 'armFillerMode', true),
        extractFunction(APP_JS, 'setNowSubLine', false, 'text'),
        extractFunction(APP_JS, 'onTrackEnded', true),
        'this.__end = onTrackEnded;'
    ].join('\n');
    vm.runInContext(src, sandbox);
    return { end: () => vm.runInContext('__end()', sandbox), logs, calls };
}

test('song end, configured filler failing twice: the retry and the dead-air skip are logged', async () => {
    const h = makeEndHarness({ fillerResults: [false, false] });
    await h.end();
    assert.strictEqual(h.calls.fillerStarts, 2, 'one start plus one retry (unchanged behavior)');
    const retry = h.logs.find(l => l.event === 'filler start retry');
    assert.ok(retry && retry.detail.includes('source=auto-start (song ended)'), JSON.stringify(h.logs));
    const skip = h.logs.find(l => l.event === 'filler start skipped');
    assert.ok(skip && skip.detail.includes('reason=retry failed'), JSON.stringify(h.logs));
});

test('song end with Auto start off: the skip is logged with that reason', async () => {
    const h = makeEndHarness({ fillerResults: [true], autoMusic: false });
    await h.end();
    assert.strictEqual(h.calls.fillerStarts, 0, 'no filler attempt with Auto start off (unchanged behavior)');
    const skip = h.logs.find(l => l.event === 'filler start skipped');
    assert.ok(skip && skip.detail.includes('reason=auto music (Auto start) is off'), JSON.stringify(h.logs));
});

test('filler track end, restart failing once then succeeding: only the retry is logged', async () => {
    const h = makeEndHarness({ fillerResults: [false, true], finishedQueueId: 'filler-abc' });
    await h.end();
    assert.strictEqual(h.calls.fillerStarts, 2, 'one restart plus one retry (unchanged behavior)');
    assert.ok(h.logs.some(l => l.event === 'filler start retry'), JSON.stringify(h.logs));
    assert.ok(!h.logs.some(l => l.event === 'filler start skipped'), JSON.stringify(h.logs));
});

test('arming the mode for an auto start is logged', async () => {
    const h = makeEndHarness({ fillerResults: [true], fillerMode: false });
    await h.end();
    const armed = h.logs.find(l => l.event === 'filler mode armed');
    assert.ok(armed && armed.detail.includes('source=auto-start (song ended)'), JSON.stringify(h.logs));
});
