// Tests for the filler audibility fix (Dec 5, 2026, Bruce
// live on v3.9.60): the silence onset fired, the log said
// "filler started" ~0.5 s later, and the room still heard
// dead air until the karaoke track had completely finished.
// The diagnosis, from the code:
//
// - "filler started" is logged when Spotify's Web API
//   accepts the play command. Nothing in the start path
//   confirmed this tab's SDK device was rendering audio.
// - The SDK element was never activated: the vendored SDK
//   provides player.activateElement() (Spotify's documented
//   call, from a user gesture, that lets the device make
//   sound under Chrome's autoplay rules) and neither the
//   wrapper nor the app ever called it. The host runs the
//   show from the dashboard, so the player tab may get no
//   gesture of its own for long stretches; the filler's
//   audibility was hostage to incidental interaction with
//   the player tab instead of being an independent path.
// - The fire never started the device locally: no SDK
//   resume() call anywhere in the start path.
// - Audibility also waited on a setTimeout fade from 0
//   whose generation counter was shared with the karaoke
//   (local) fades: a superseding local fade silently
//   stranded the Spotify volume at ~0, no log, no recovery.
//
// The fix: the wrapper exposes activateElement() and tries
// it on connect; the app re-attempts it on every pointer /
// key press in the player tab; the fire kicks the device
// with the SDK's resume() right after the accepted play
// call and arms a confirmation; the first SDK state report
// showing a track playing logs "filler playing confirmed"
// with the track, its position, and the ms since the fire;
// the Spotify fade gets its own generation counter.
//
// The real functions are extracted from app.js and run in a
// vm, in the style of tests/spotify-now-playing.test.js, so
// this tests the shipped code, not a copy of it.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PLAYER_DIR = path.join(__dirname, '..', 'public', 'player');
const APP_JS = fs.readFileSync(path.join(PLAYER_DIR, 'app.js'), 'utf8');
const LIB_SPOTIFY = fs.readFileSync(path.join(PLAYER_DIR, 'lib', 'spotify.js'), 'utf8');
const KaraokeSpotify = require(path.join(PLAYER_DIR, 'lib', 'spotify.js'));

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Extract a top-level function body from app.js by brace
// matching, skipping strings and comments (the helper from
// tests/spotify-now-playing.test.js).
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

// --- the fire + state-report harness ------------------------------------------

function makeHarness() {
    const els = {};
    const el = (id) => els[id] || (els[id] = { textContent: '', hidden: id === 'nowSubLine', style: {} });
    el('nowLine').textContent = 'Nothing playing';
    el('nowSubLine');
    const calls = { pause: 0, resume: 0, playOn: [] };
    const logs = [];
    const player = {
        pause() { calls.pause++; return Promise.resolve(); },
        resume() { calls.resume++; return Promise.resolve(); },
        getCurrentState() { return Promise.resolve(null); },
        setVolume() { return Promise.resolve(); }
    };
    const state = {
        filler: true,
        current: null,
        loadingQueueId: null,
        spotifyFillerPlaying: false,
        spotifyPauseIntentional: false,
        spotifyLastTrackUri: '',
        spotifyFillerLabel: '',
        spotifyPlayConfirmAt: 0,
        spotifyPlayer: player,
        queue: { state: { queue: [] } }
    };
    const client = {
        playOn: async (deviceId, spec) => { calls.playOn.push([deviceId, spec]); }
    };
    const SRCS = [
        extractBlock(APP_JS, 'function spotifyTrackLabel(track) {'),
        extractBlock(APP_JS, 'function setNowSubLine(text) {'),
        extractBlock(APP_JS, 'async function fireSpotifyFiller(staged, fadeMs, forLoadWindow, startGen) {'),
        extractBlock(APP_JS, 'function pauseSpotifyFiller() {'),
        extractBlock(APP_JS, 'function onSpotifyPlayerState(s) {')
    ];
    const ctx = vm.createContext({
        state,
        $: el,
        CROSSFADE_MS: 6000,
        fillerLog: (event, detail) => logs.push({ event, detail }),
        fillerSourceForLog: () => 'auto-start (song ended)',
        setFillerStatus: () => {},
        broadcastState: () => {},
        applySpotifyVolume: () => {},
        fadeSpotifyTo: async () => true,
        verifySpotifyFillerPlaying: () => {},
        advanceSpotifyFillerIfStale: () => {},
        autoMusicOn: () => true,
        fadeOutFiller: async () => true,
        loadNowPlaying: async () => true,
        scheduleSpotifyResumeCheck: () => {},
        Promise
    });
    vm.runInContext('let lastSpotifyFillerTrackUri = \'\';\nlet spotifyFadeLevel = 1;\nlet fillerStartGen = 0;\n' + SRCS.join('\n'), ctx);
    return {
        els, state, calls, logs,
        fire: (staged, fadeMs) => ctx.fireSpotifyFiller(staged, fadeMs, false, 0),
        onState: ctx.onSpotifyPlayerState,
        pause: ctx.pauseSpotifyFiller,
        staged: { client, deviceId: 'dev1', prevUri: '', playSpec: { uris: ['spotify:track:x'] }, label: 'Village Idiot - Break Songs', playlistId: 'pl1' }
    };
}

const st = (uri, name, artists, paused, position) => ({
    paused: !!paused, position: position || 0, duration: 200000,
    track_window: { current_track: { uri, name, artists: (artists || []).map(n => ({ name: n })) } }
});

test('the fire completes while a karaoke teardown is still in flight, kicks the device, and arms the confirmation', async () => {
    const h = makeHarness();
    // A karaoke teardown that never finishes (the ending
    // track's pipeline being dismantled): the fire must not
    // wait on anything like it. The end flow has already
    // handed the stage over (state.current null, as
    // onTrackEnded leaves it), but nothing about the fire
    // may block on the old track being fully unloaded.
    let teardownSettled = false;
    const karaokeTeardown = new Promise(() => {});
    karaokeTeardown.then(() => { teardownSettled = true; });
    assert.strictEqual(await h.fire(h.staged, 1000), true, 'the fire succeeds');
    assert.strictEqual(teardownSettled, false, 'the karaoke teardown is still pending: the fire did not wait for it');
    assert.strictEqual(h.calls.playOn.length, 1, 'the play call was issued');
    assert.strictEqual(h.calls.resume, 1, 'the device was kicked locally with the SDK resume()');
    assert.ok(h.state.spotifyPlayConfirmAt > 0, 'the playing confirmation is armed');
    // Source pin: the fire body holds no karaoke teardown
    // calls at all, so nothing in it can wait on the track.
    const fireSrc = extractBlock(APP_JS, 'async function fireSpotifyFiller(staged, fadeMs, forLoadWindow, startGen) {');
    for (const banned of ['stopPlayback', 'stopNode', 'loadTrack', 'onTrackEnded']) {
        assert.ok(!fireSrc.includes(banned), 'fireSpotifyFiller must not call ' + banned);
    }
});

test('the fire gate is unchanged: a loaded karaoke track still refuses the fire', async () => {
    const h = makeHarness();
    h.state.current = { item: { queueId: 'q1', title: 'Valerie' } };
    assert.strictEqual(await h.fire(h.staged, 1000), false, 'the land-time re-check still refuses');
    assert.strictEqual(h.calls.playOn.length, 0, 'no play call');
    assert.strictEqual(h.calls.resume, 0, 'no device kick');
    assert.strictEqual(h.state.spotifyPlayConfirmAt, 0, 'no confirmation armed');
});

test('the first playing state report logs "filler playing confirmed" once, with position and elapsed time', async () => {
    const h = makeHarness();
    await h.fire(h.staged, 1000);
    const confirmed = () => h.logs.filter(l => l.event === 'playing confirmed');
    // A paused report first (the start has not taken effect
    // yet): no confirmation, and the marker stays armed.
    h.onState(st('spotify:track:1', 'Song One', ['Artist A'], true, 0));
    assert.strictEqual(confirmed().length, 0, 'a paused report does not confirm');
    assert.ok(h.state.spotifyPlayConfirmAt > 0, 'the confirmation is still armed');
    // The first report that shows the track playing.
    h.onState(st('spotify:track:1', 'Song One', ['Artist A'], false, 12300));
    assert.strictEqual(confirmed().length, 1, 'exactly one confirmation line');
    assert.ok(confirmed()[0].detail.includes('filler=spotify'), 'the line names the filler kind');
    assert.ok(confirmed()[0].detail.includes('track=Artist A - Song One'), 'the line names the track');
    assert.ok(confirmed()[0].detail.includes('position=12.3s'), 'the line carries the report position');
    assert.ok(/sinceFireMs=\d+/.test(confirmed()[0].detail), 'the line carries the ms since the fire');
    assert.strictEqual(h.state.spotifyPlayConfirmAt, 0, 'the marker is disarmed after confirming');
    // Later reports (same track, next track) never re-log it.
    h.onState(st('spotify:track:1', 'Song One', ['Artist A'], false, 15000));
    h.onState(st('spotify:track:2', 'Song Two', ['Artist B'], false, 100));
    assert.strictEqual(confirmed().length, 1, 'still exactly one confirmation for the start');
});

test('stopping the filler disarms the confirmation', async () => {
    const h = makeHarness();
    await h.fire(h.staged, 1000);
    assert.ok(h.state.spotifyPlayConfirmAt > 0, 'armed by the fire');
    h.pause();
    assert.strictEqual(h.state.spotifyPlayConfirmAt, 0, 'the pause dropped the armed confirmation');
    h.onState(st('spotify:track:1', 'Song One', ['Artist A'], false, 5000));
    assert.strictEqual(h.logs.filter(l => l.event === 'playing confirmed').length, 0,
        'no stale confirmation after the stop');
});

// --- the fade decoupling --------------------------------------------------------

function makeFadeHarness() {
    const SRCS = [
        extractBlock(APP_JS, 'function applyGain() {'),
        extractBlock(APP_JS, 'function applySpotifyVolume() {'),
        extractBlock(APP_JS, 'function cancelFade() {'),
        extractBlock(APP_JS, 'async function rampTo(get, set, target, ms, gen) {'),
        extractBlock(APP_JS, 'async function fadeLocalTo(target, ms) {'),
        extractBlock(APP_JS, 'async function fadeSpotifyTo(target, ms) {')
    ];
    const ctx = vm.createContext({
        state: {
            volume: 1,
            spotifyFillerPlaying: true,
            spotifyPlayer: { setVolume: () => Promise.resolve() }
        },
        gainNode: { gain: { value: 1 } },
        isFillerCurrent: () => false,
        fillerVolumeLevel: () => 1,
        setTimeout, clearTimeout,
        Promise
    });
    vm.runInContext(
        'let fadeLevel = 1;\nlet spotifyFadeLevel = 1;\n' +
        'const fadeGen = { n: 0 };\nconst spotifyFadeGen = { n: 0 };\n' +
        'const FADE_STEP_MS = 50;\n' + SRCS.join('\n') +
        '\nthis.__setSpotifyLevel = (v) => { spotifyFadeLevel = v; };\n' +
        'this.__getSpotifyLevel = () => spotifyFadeLevel;', ctx);
    return ctx;
}

test('a karaoke-side fade can no longer strand the Spotify fade-in at zero', async () => {
    // Source pins for the counter wiring the harness mirrors.
    assert.ok(APP_JS.includes('const spotifyFadeGen = { n: 0 };'), 'the Spotify fade has its own generation counter');
    assert.ok(extractBlock(APP_JS, 'async function fadeSpotifyTo(target, ms) {').includes('spotifyFadeGen'),
        'fadeSpotifyTo ramps on the Spotify counter');
    assert.ok(extractBlock(APP_JS, 'async function fadeLocalTo(target, ms) {').includes('fadeGen'),
        'fadeLocalTo ramps on the local counter');
    const h = makeFadeHarness();
    h.__setSpotifyLevel(0);
    const spotifyFade = h.fadeSpotifyTo(1, 400);
    await sleep(30);
    // A karaoke-side fade runs and completes mid-fade-in
    // (a track loading is the realistic source). With the
    // old shared counter this superseded the Spotify ramp
    // and left the SDK volume at ~0 for good.
    assert.strictEqual(await h.fadeLocalTo(0.5, 40), true, 'the local fade completes');
    assert.strictEqual(await spotifyFade, true, 'the Spotify fade was NOT superseded by the local fade');
    assert.strictEqual(h.__getSpotifyLevel(), 1, 'the Spotify volume reached full');
});

test('cancelFade still cancels a Spotify fade (and restores full volume itself)', async () => {
    const h = makeFadeHarness();
    h.__setSpotifyLevel(0);
    const spotifyFade = h.fadeSpotifyTo(1, 400);
    await sleep(30);
    h.cancelFade();
    assert.strictEqual(await spotifyFade, false, 'the cancelled ramp reports itself superseded');
    assert.strictEqual(h.__getSpotifyLevel(), 1, 'cancelFade restored the level to 1 outright');
});

// --- SDK activation --------------------------------------------------------------

test('the SDK wrapper activates the element on connect and exposes activateElement', async () => {
    let activateCalls = 0;
    class FakePlayer {
        constructor(opts) { this.opts = opts; this.listeners = {}; }
        addListener(name, cb) { this.listeners[name] = cb; }
        async connect() {
            if (this.listeners.ready) this.listeners.ready({ device_id: 'dev-fake' });
            return true;
        }
        activateElement() { activateCalls++; return Promise.resolve(); }
        pause() { return Promise.resolve(); }
        resume() { return Promise.resolve(); }
        setVolume() { return Promise.resolve(); }
        getVolume() { return Promise.resolve(0.9); }
        getCurrentState() { return Promise.resolve(null); }
        disconnect() {}
    }
    global.window = { Spotify: { Player: FakePlayer } };
    try {
        const sdk = KaraokeSpotify.createSdkPlayer({
            getOAuthToken: async () => 'tok',
            volume: 0.9,
            onReady: () => {},
            onStateChange: () => {},
            onError: () => {}
        });
        const deviceId = await sdk.connect();
        assert.strictEqual(deviceId, 'dev-fake', 'the wrapper connected');
        assert.ok(activateCalls >= 1, 'connect attempted activation once the device was ready');
        assert.strictEqual(typeof sdk.activateElement, 'function', 'the wrapper exposes activateElement');
        const before = activateCalls;
        await sdk.activateElement();
        assert.strictEqual(activateCalls, before + 1, 'the exposed activateElement forwards to the SDK player');
    } finally {
        delete global.window;
    }
    assert.ok(LIB_SPOTIFY.includes('activateElement: tryActivate'), 'the wrapper returns activateElement');
});

test('the app arms Spotify activation on gestures in the player tab', () => {
    assert.ok(APP_JS.includes('function armSpotifyGestureActivation()'), 'the arming function exists');
    assert.ok(APP_JS.includes("document.addEventListener('pointerdown', activate)"), 'pointer presses activate');
    assert.ok(APP_JS.includes("document.addEventListener('keydown', activate)"), 'key presses activate');
    const ensureSrc = extractBlock(APP_JS, 'async function ensureSpotifyPlayer() {');
    assert.ok(ensureSrc.includes('armSpotifyGestureActivation();'), 'ensureSpotifyPlayer arms it');
    const fireSrc = extractBlock(APP_JS, 'async function fireSpotifyFiller(staged, fadeMs, forLoadWindow, startGen) {');
    assert.ok(fireSrc.includes('state.spotifyPlayer.resume()'), 'the fire kicks the device with resume()');
    assert.ok(fireSrc.includes('state.spotifyPlayConfirmAt = Date.now();'), 'the fire arms the confirmation');
});
