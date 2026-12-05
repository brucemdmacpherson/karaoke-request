// Tests for the Spotify filler track-boundary fix (v3.9.48): an
// unexpected pause report used to resume at once, so a pause that
// arrives at a track boundary (the SDK stalls while the next track
// buffers) restarted the track that just ended and the room heard
// its last second again before the next song started. The handler
// now waits SPOTIFY_RESUME_CHECK_MS and re-reads the SDK's live
// state before resuming anything (see scheduleSpotifyResumeCheck
// in public/player/app.js). A genuine pause still resumes, just
// after the check.
// The real handler and helper are extracted from app.js and run
// in a vm with a fake SDK player and controllable timers, so this
// tests the shipped code, not a copy of it. Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP_JS = fs.readFileSync(path.join(__dirname, '..', 'public', 'player', 'app.js'), 'utf8');

// Extract a top-level function (or const) body from app.js by
// brace matching, skipping strings and comments, so the test runs
// the shipped code.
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

const HANDLER_SRC = extractBlock(APP_JS, 'function onSpotifyPlayerState(s) {');
const HELPER_SRC = extractBlock(APP_JS, 'function scheduleSpotifyResumeCheck() {');
// Dec 5, 2026: the handler also renders the Spotify filler's
// song/playlist lines under the preview (see
// tests/spotify-now-playing.test.js); it needs the real
// small-line helper in scope.
const SUBLINE_SRC = extractBlock(APP_JS, 'function setNowSubLine(text) {');
const CHECK_MS = Number((APP_JS.match(/const SPOTIFY_RESUME_CHECK_MS = (\d+);/) || [])[1]);

function makePlayer() {
    return {
        resumeCalls: 0,
        liveState: null,
        throwOnState: false,
        resume() { this.resumeCalls++; return Promise.resolve(); },
        pause() { return Promise.resolve(); },
        getCurrentState() {
            if (this.throwOnState) return Promise.reject(new Error('no state'));
            return Promise.resolve(this.liveState);
        }
    };
}

function makeHarness() {
    const player = makePlayer();
    const state = {
        filler: true,
        spotifyFillerPlaying: true,
        spotifyPauseIntentional: false,
        spotifyLastTrackUri: '',
        spotifyPlayer: player,
        queue: { state: { queue: [] } }
    };
    const timers = [];
    const ctx = vm.createContext({
        state,
        CROSSFADE_MS: 6000,
        // Filler load-diagnostics logging (Workstream C): the
        // extracted handler logs Spotify filler track changes;
        // the log sink is a no-op here.
        fillerLog: () => {},
        autoMusicOn: () => true,
        fadeOutFiller: async () => true,
        loadNowPlaying: async () => true,
        spotifyTrackLabel: () => 'label',
        $: () => ({ textContent: '' }),
        setTimeout: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
        clearTimeout: () => {},
        Promise
    });
    vm.runInContext('let lastSpotifyFillerTrackUri = \'\';\nlet spotifyResumeCheckTimer = null;\n'
        + 'const SPOTIFY_RESUME_CHECK_MS = ' + CHECK_MS + ';\n'
        + SUBLINE_SRC + '\n' + HANDLER_SRC + '\n' + HELPER_SRC, ctx);
    return {
        state, player, timers,
        onState: ctx.onSpotifyPlayerState,
        runTimer: async (i) => { await timers[i].fn(); await new Promise(r => setImmediate(r)); }
    };
}

const st = (paused, pos, dur, uri) => ({
    paused, position: pos, duration: dur,
    track_window: { current_track: { uri, name: 'Song', artists: [{ name: 'Artist' }] } }
});
const A = 'spotify:track:AAA';
const B = 'spotify:track:BBB';

test('the check delay is 1500 ms', () => {
    assert.strictEqual(CHECK_MS, 1500, 'SPOTIFY_RESUME_CHECK_MS should be 1500, got ' + CHECK_MS);
});

test('onSpotifyPlayerState no longer resumes at once', () => {
    assert.ok(!HANDLER_SRC.includes('.resume()'), 'handler must not call resume() directly');
    assert.ok(HANDLER_SRC.includes('scheduleSpotifyResumeCheck()'), 'handler must schedule the delayed check');
});

test('boundary blip: no resume at once, and none once the track has advanced', async () => {
    const h = makeHarness();
    h.onState(st(false, 1000, 180000, A)); // A playing
    assert.strictEqual(h.player.resumeCalls, 0);
    h.onState(st(true, 179000, 180000, A)); // blip: paused on A, 1 s before its end
    assert.strictEqual(h.player.resumeCalls, 0, 'the blip must not resume at once');
    assert.strictEqual(h.timers.length, 1, 'one delayed check should be scheduled');
    assert.strictEqual(h.timers[0].ms, 1500, 'the check waits 1500 ms');
    // The SDK advances to B on its own inside the wait.
    h.player.liveState = st(false, 0, 200000, B);
    await h.runTimer(0);
    assert.strictEqual(h.player.resumeCalls, 0, 'an advanced track must never be resumed');
});

test('genuine mid-track pause still resumes after the check', async () => {
    const h = makeHarness();
    h.onState(st(false, 1000, 180000, A));
    h.onState(st(false, 0, 200000, B)); // B playing (track change)
    h.onState(st(true, 60000, 200000, B)); // genuine pause mid-track
    assert.strictEqual(h.player.resumeCalls, 0, 'no resume before the check runs');
    h.player.liveState = st(true, 60000, 200000, B); // still paused on B
    await h.runTimer(0);
    assert.strictEqual(h.player.resumeCalls, 1, 'a genuine pause must resume once');
});

test('repeat pause reports while a check is pending do not stack a second resume', async () => {
    const h = makeHarness();
    h.onState(st(false, 1000, 180000, A));
    h.onState(st(true, 60000, 180000, A));
    h.onState(st(true, 60000, 180000, A));
    h.onState(st(true, 60000, 180000, A));
    assert.strictEqual(h.timers.length, 1, 'one check in flight at most');
    h.player.liveState = st(true, 60000, 180000, A);
    await h.runTimer(0);
    assert.strictEqual(h.player.resumeCalls, 1, 'exactly one resume');
});

test('no resume when the filler was stopped while the check was pending', async () => {
    const h = makeHarness();
    h.onState(st(false, 1000, 180000, A));
    h.onState(st(true, 60000, 180000, A));
    h.state.spotifyFillerPlaying = false; // host stopped the filler meanwhile
    h.player.liveState = st(true, 60000, 180000, A);
    await h.runTimer(0);
    assert.strictEqual(h.player.resumeCalls, 0, 'a stopped filler stays stopped');
});

test('no resume when the live state cannot be read', async () => {
    const h = makeHarness();
    h.onState(st(false, 1000, 180000, A));
    h.onState(st(true, 60000, 180000, A));
    h.player.liveState = null; // getCurrentState resolves null
    await h.runTimer(0);
    assert.strictEqual(h.player.resumeCalls, 0, 'an unreadable state resumes nothing');

    const h2 = makeHarness();
    h2.onState(st(false, 1000, 180000, A));
    h2.onState(st(true, 60000, 180000, A));
    h2.player.throwOnState = true; // getCurrentState rejects
    await h2.runTimer(0);
    assert.strictEqual(h2.player.resumeCalls, 0, 'a failed state read resumes nothing');
});
