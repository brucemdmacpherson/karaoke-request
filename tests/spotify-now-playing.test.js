// Tests for the Spotify filler now-playing display (Dec 5,
// 2026, Bruce live on v3.9.59): while Spotify filler plays,
// the player's now line should name the SONG Spotify is
// playing (artist - title, the normal size) with the playlist
// name under it in smaller text, instead of showing only the
// filler identity ('Filler music (Spotify): <playlist>') for
// the whole run. The render is driven by the SDK state
// reports the player already receives (onSpotifyPlayerState):
// every report with a named track refreshes both lines, so
// the first song of a run shows too and the song swaps as the
// playlist advances. Before the first report (or on a report
// with no named track, e.g. an ad), the start's fallback line
// stands, exactly what the line showed before this change.
// Local filler already puts its file name on the now line via
// finishLoad; finishLoad now labels the small line 'Filler
// music' for it (pinned by source below, like the other
// finishLoad pins in this suite).
// The real functions are extracted from app.js and run in a
// vm with a fake element registry, so this tests the shipped
// code, not a copy of it. Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PLAYER_DIR = path.join(__dirname, '..', 'public', 'player');
const APP_JS = fs.readFileSync(path.join(PLAYER_DIR, 'app.js'), 'utf8');
const INDEX_HTML = fs.readFileSync(path.join(PLAYER_DIR, 'index.html'), 'utf8');
const STYLE_CSS = fs.readFileSync(path.join(PLAYER_DIR, 'style.css'), 'utf8');

// Extract a top-level function body from app.js by brace
// matching, skipping strings and comments, so the test runs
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

const SRCS = [
    extractBlock(APP_JS, 'function spotifyTrackLabel(track) {'),
    extractBlock(APP_JS, 'function setNowSubLine(text) {'),
    extractBlock(APP_JS, 'async function fireSpotifyFiller(staged, fadeMs, forLoadWindow, startGen) {'),
    extractBlock(APP_JS, 'function pauseSpotifyFiller() {'),
    extractBlock(APP_JS, 'function onSpotifyPlayerState(s) {')
];

function makeHarness() {
    const els = {};
    const el = (id) => els[id] || (els[id] = { textContent: '', hidden: id === 'nowSubLine', style: {} });
    el('nowLine').textContent = 'Nothing playing';
    el('nowSubLine'); // in the page from load (hidden); created here so tests can read it before any render touches it
    const calls = { pause: 0, playOn: [] };
    const player = {
        pause() { calls.pause++; return Promise.resolve(); },
        resume() { return Promise.resolve(); },
        getCurrentState() { return Promise.resolve(null); }
    };
    const state = {
        filler: true,
        current: null,
        loadingQueueId: null,
        spotifyFillerPlaying: false,
        spotifyPauseIntentional: false,
        spotifyLastTrackUri: '',
        spotifyFillerLabel: '',
        spotifyPlayer: player,
        queue: { state: { queue: [] } }
    };
    const client = {
        playOn: async (deviceId, spec) => { calls.playOn.push([deviceId, spec]); }
    };
    const ctx = vm.createContext({
        state,
        $: el,
        CROSSFADE_MS: 6000,
        fillerLog: () => {},
        fillerSourceForLog: () => 'test',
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
        els, state, calls,
        fire: (staged, fadeMs) => ctx.fireSpotifyFiller(staged, fadeMs, false, 0),
        onState: ctx.onSpotifyPlayerState,
        pause: ctx.pauseSpotifyFiller,
        staged: { client, deviceId: 'dev1', prevUri: '', playSpec: { uris: ['spotify:track:x'] }, label: 'Chill Mix', playlistId: 'pl1' }
    };
}

const st = (uri, name, artists) => ({
    paused: false, position: 0, duration: 200000,
    track_window: { current_track: { uri, name, artists: (artists || []).map(n => ({ name: n })) } }
});

test('the now-sub line exists under the now line and is styled smaller and muted', () => {
    const nowIdx = INDEX_HTML.indexOf('id="nowLine"');
    const subIdx = INDEX_HTML.indexOf('id="nowSubLine"');
    assert.ok(nowIdx !== -1 && subIdx > nowIdx, 'nowSubLine sits under nowLine in the stage section');
    const nowSize = Number((STYLE_CSS.match(/#nowLine \{ font-size: (\d+)px/) || [])[1]);
    const subRule = STYLE_CSS.match(/#nowSubLine \{([^}]*)\}/);
    assert.ok(subRule, 'style.css styles #nowSubLine');
    const subSize = Number((subRule[1].match(/font-size: (\d+)px/) || [])[1]);
    assert.ok(subSize > 0 && subSize < nowSize,
        'the playlist line is smaller than the now line (' + subSize + 'px < ' + nowSize + 'px)');
});

test('a Spotify start shows the old fallback line and remembers the playlist', async () => {
    const h = makeHarness();
    assert.strictEqual(await h.fire(h.staged, 1000), true, 'the staged start fires');
    assert.strictEqual(h.els.nowLine.textContent, 'Filler music (Spotify): Chill Mix',
        'before the first SDK report, the now line is the filler identity, as before');
    assert.strictEqual(h.state.spotifyFillerLabel, 'Chill Mix', 'the playlist name is remembered for the small line');
    assert.strictEqual(h.els.nowSubLine.textContent, '', 'no small line until a song is reported');
    assert.strictEqual(h.els.nowSubLine.hidden, true, 'the small line stays hidden until a song is reported');
});

test('the first state report puts the song on the now line and the playlist under it', async () => {
    const h = makeHarness();
    await h.fire(h.staged, 1000);
    h.onState(st('spotify:track:1', 'Song One', ['Artist A']));
    assert.strictEqual(h.els.nowLine.textContent, 'Artist A - Song One',
        'the song (artist - title) is the main now-playing text');
    assert.strictEqual(h.els.nowSubLine.textContent, 'Chill Mix', 'the playlist name is the small line');
    assert.strictEqual(h.els.nowSubLine.hidden, false, 'the small line is visible');
});

test('a track change swaps the song and keeps the playlist line', async () => {
    const h = makeHarness();
    await h.fire(h.staged, 1000);
    h.onState(st('spotify:track:1', 'Song One', ['Artist A']));
    h.onState(st('spotify:track:2', 'Song Two', ['Artist B', 'Artist C']));
    assert.strictEqual(h.els.nowLine.textContent, 'Artist B, Artist C - Song Two',
        'the new song replaces the old one');
    assert.strictEqual(h.els.nowSubLine.textContent, 'Chill Mix', 'the playlist line stays');
    assert.strictEqual(h.els.nowSubLine.hidden, false);
});

test('reports with no named track leave the fallback standing', async () => {
    const h = makeHarness();
    await h.fire(h.staged, 1000);
    h.onState(null);
    h.onState({ paused: false, track_window: { current_track: null } });
    h.onState(st('spotify:ad:1', '', []));
    assert.strictEqual(h.els.nowLine.textContent, 'Filler music (Spotify): Chill Mix',
        'no song reported yet: the fallback line is untouched');
    assert.strictEqual(h.els.nowSubLine.hidden, true, 'no playlist line without a song');
});

test('pausing the Spotify filler clears both lines', async () => {
    const h = makeHarness();
    await h.fire(h.staged, 1000);
    h.onState(st('spotify:track:1', 'Song One', ['Artist A']));
    h.pause();
    assert.strictEqual(h.calls.pause, 1, 'the SDK player was paused');
    assert.strictEqual(h.els.nowLine.textContent, 'Nothing playing', 'the now line clears');
    assert.strictEqual(h.els.nowSubLine.textContent, '', 'the playlist line clears');
    assert.strictEqual(h.els.nowSubLine.hidden, true, 'the playlist line hides');
    assert.strictEqual(h.state.spotifyFillerLabel, '', 'the remembered playlist is dropped');
});

test('finishLoad labels the small line for local filler and clears it for a singer', () => {
    const finish = extractBlock(APP_JS, 'function finishLoad(current, autoplay) {');
    assert.ok(finish.includes("indexOf('filler-') === 0") && finish.includes("'Filler music'"),
        'a local filler file (filler- queue id) labels the small line: its file name is already the now line');
    assert.ok(finish.includes('setNowSubLine('), 'finishLoad owns the small line on every stage change');
});
