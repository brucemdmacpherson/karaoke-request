// Dashboard filler button state + the removed Play section
// (Bruce live, Dec 6 2026):
//   1. "the Start Filler button always shows as Stop Filler
//      on first open." The button keyed off fillerOn, which is
//      the player's persisted filler MODE: a show routinely
//      ends with the mode on, so the next show's first poll
//      rendered "Stop filler" (and "Filler music is on.")
//      while the room was silent. The player now reports
//      fillerPlaying (filler audio actually sounding: the
//      local deck OR a Spotify track, both sources folded
//      into the one flag), the server stores and forwards it
//      (falling back to the mode for an older player build
//      that does not report it), and the dashboard button,
//      its state line, and the toggle all key off it via
//      fillerIsPlaying / decideFillerButton.
//   2. The player panel's Play / Pause / Pitch controls are
//      gone at Bruce's direction: they only did anything with
//      the player tab open, and the player keeps its own.
//      Start Next Rotation, the Now Playing line, and every
//      filler control stay.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const ADMIN_HTML = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
const APP_JS = fs.readFileSync(path.join(ROOT, 'public', 'player', 'app.js'), 'utf8');
const SERVER_JS = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');

function loadDecision() {
    const m = ADMIN_HTML.match(/function fillerIsPlaying\(data\) \{[\s\S]*?function decideFillerButton\(input\) \{[\s\S]*?\n {8}\}/);
    assert.ok(m, 'fillerIsPlaying + decideFillerButton found in admin.html');
    const sandbox = {};
    vm.createContext(sandbox);
    vm.runInContext(m[0] + '\nthis.__is = fillerIsPlaying; this.__decide = decideFillerButton;', sandbox);
    return sandbox;
}

test('filler stopped: the button offers Start', () => {
    const { __decide } = loadDecision();
    const v = __decide({ data: { fillerOn: false, fillerPlaying: false }, starting: false, startingPolls: 0, online: true });
    assert.equal(v.label, '🎵 Start filler');
    assert.equal(v.disabled, false);
    assert.equal(v.starting, false);
});

test('first open with the mode left on but nothing playing: the button offers Start (the reported bug)', () => {
    const { __decide, __is } = loadDecision();
    assert.equal(__is({ fillerOn: true, fillerPlaying: false }), false, 'a persisted mode is not playing');
    const v = __decide({ data: { fillerOn: true, fillerPlaying: false }, starting: false, startingPolls: 0, online: true });
    assert.equal(v.label, '🎵 Start filler', 'no Stop offer in a silent room');
});

test('filler actually playing: the button offers Stop, for either source', () => {
    const { __decide } = loadDecision();
    // The player folds both sources into fillerPlaying, so the
    // dashboard view is the same for local and Spotify.
    const v = __decide({ data: { fillerOn: true, fillerPlaying: true }, starting: false, startingPolls: 0, online: true });
    assert.equal(v.label, '⏹️ Stop filler');
    assert.equal(v.disabled, false);
    const off = __decide({ data: { fillerOn: true, fillerPlaying: true }, starting: false, startingPolls: 0, online: false });
    assert.equal(off.label, '⏹️ Stop filler');
    assert.equal(off.disabled, true, 'an offline player disables the button, label unchanged');
});

test('a player build without fillerPlaying falls back to the mode, as before', () => {
    const { __decide, __is } = loadDecision();
    assert.equal(__is({ fillerOn: true }), true);
    assert.equal(__is({ fillerOn: false }), false);
    assert.equal(__is(null), false);
    assert.equal(__decide({ data: { fillerOn: true }, starting: false, startingPolls: 0, online: true }).label, '⏹️ Stop filler');
    assert.equal(__decide({ data: { fillerOn: false }, starting: false, startingPolls: 0, online: true }).label, '🎵 Start filler');
});

test('a start in flight shows Starting, confirms to Stop when playing lands, and recovers to Start if it never does', () => {
    const { __decide } = loadDecision();
    let v = __decide({ data: { fillerOn: true, fillerPlaying: false }, starting: true, startingPolls: 0, online: true });
    assert.equal(v.label, '⏳ Starting filler');
    assert.equal(v.disabled, true);
    assert.equal(v.starting, true);
    assert.equal(v.startingPolls, 1);
    v = __decide({ data: { fillerOn: true, fillerPlaying: true }, starting: true, startingPolls: v.startingPolls, online: true });
    assert.equal(v.label, '⏹️ Stop filler', 'the playing state confirms the start');
    assert.equal(v.starting, false);
    v = __decide({ data: { fillerOn: true, fillerPlaying: false }, starting: true, startingPolls: 1, online: true });
    assert.equal(v.label, '⏳ Starting filler');
    v = __decide({ data: { fillerOn: true, fillerPlaying: false }, starting: true, startingPolls: v.startingPolls, online: true });
    assert.equal(v.label, '🎵 Start filler', 'three polls without playing: recover instead of sticking');
    assert.equal(v.starting, false);
});

test('a stop in flight shows Stopping, settles on the reported state, and recovers if the stop never lands', () => {
    const { __decide } = loadDecision();
    // The stop is commanded while the player still reports
    // playing (its fade is landing): the face is Stopping,
    // disabled, and the flag carries.
    let v = __decide({ data: { fillerOn: true, fillerPlaying: true }, starting: false, startingPolls: 0, stopping: true, stoppingPolls: 0, online: true });
    assert.equal(v.label, '⏳ Stopping filler');
    assert.equal(v.disabled, true);
    assert.equal(v.stopping, true);
    assert.equal(v.stoppingPolls, 1);
    // A poll reporting the filler off settles the face on the
    // reported state: Start, flag cleared.
    v = __decide({ data: { fillerOn: false, fillerPlaying: false }, starting: false, startingPolls: 0, stopping: true, stoppingPolls: v.stoppingPolls, online: true });
    assert.equal(v.label, '🎵 Start filler', 'the reported off state settles the button');
    assert.equal(v.stopping, false);
    // Three polls still reporting playing: recover to Stop
    // instead of sticking on Stopping.
    v = __decide({ data: { fillerOn: true, fillerPlaying: true }, starting: false, startingPolls: 0, stopping: true, stoppingPolls: 1, online: true });
    assert.equal(v.label, '⏳ Stopping filler');
    v = __decide({ data: { fillerOn: true, fillerPlaying: true }, starting: false, startingPolls: 0, stopping: true, stoppingPolls: v.stoppingPolls, online: true });
    assert.equal(v.label, '⏹️ Stop filler', 'three polls still playing: recover instead of sticking');
    assert.equal(v.stopping, false);
});

test('the stop path takes its in-flight face at once and refreshes the panel soon after a toggle', () => {
    assert.ok(ADMIN_HTML.includes("playerFillerStopping = true;"), 'the toggle marks the stop in flight');
    assert.ok(ADMIN_HTML.includes("stopBtn.innerText = '⏳ Stopping filler';"), 'the button shows Stopping from the click');
    assert.ok(ADMIN_HTML.includes('function refreshPlayerPanelSoon()'), 'a post-toggle quick refresh exists');
    assert.ok(ADMIN_HTML.includes('setTimeout(() => { loadPlayerPanel(); }, 800);'), 'the panel refreshes inside a second');
    assert.ok(ADMIN_HTML.includes('setTimeout(() => { loadPlayerPanel(); }, 2500);'), 'and again a couple of seconds later');
});

test('the poll and the toggle both source the button from fillerIsPlaying', () => {
    assert.ok(ADMIN_HTML.includes('decideFillerButton({ data, starting: playerFillerStarting, startingPolls: playerFillerStartingPolls, stopping: playerFillerStopping, stoppingPolls: playerFillerStoppingPolls, online })'),
        'loadPlayerPanel renders the button through decideFillerButton');
    assert.ok(ADMIN_HTML.includes('const on = !fillerIsPlaying(playerPanelState);'),
        'playerToggleFiller toggles from the same real state the label shows');
    assert.ok(ADMIN_HTML.includes('id="playerFillerBtn"'), 'the filler button itself stays');
    assert.ok(ADMIN_HTML.includes('onclick="playerToggleFiller()"'), 'the filler toggle handler stays');
});

test('the player reports the sounding state for both sources, and the server forwards it', () => {
    assert.ok(APP_JS.includes('fillerPlaying: !!(state.spotifyFillerPlaying || isFillerCurrent())'),
        'syncBody folds the Spotify flag and the local deck into fillerPlaying');
    assert.ok(SERVER_JS.includes('fillerPlaying: !!state.fillerPlaying'), 'the dashboard state endpoint returns fillerPlaying');
    assert.ok(SERVER_JS.includes('if (typeof body.fillerPlaying === \'boolean\') state.fillerPlaying = body.fillerPlaying;'),
        'the sync stores a reported fillerPlaying');
    assert.ok(SERVER_JS.includes('else if (typeof body.fillerOn === \'boolean\') state.fillerPlaying = body.fillerOn;'),
        'an older player build falls back to the mode it reports');
});

test('the dashboard Play / Pause / Pitch section is gone, and nothing dead is left behind', () => {
    assert.ok(!ADMIN_HTML.includes("playerCommand('resume')"), 'no Play (resume) command from the dashboard');
    assert.ok(!ADMIN_HTML.includes("playerCommand('pause')"), 'no Pause command from the dashboard');
    assert.ok(!ADMIN_HTML.includes('playerPitchStep'), 'the pitch stepper handler is removed');
    assert.ok(!ADMIN_HTML.includes('playerPitchLabel'), 'the pitch label is removed, with its poll write');
    assert.ok(!ADMIN_HTML.includes('▶️ Play</button>'), 'no Play button');
    assert.ok(!ADMIN_HTML.includes('⏸️ Pause</button>'), 'no Pause button');
    assert.ok(ADMIN_HTML.includes("playerCommand('rotation-next')"), 'Start Next Rotation stays');
    assert.ok(ADMIN_HTML.includes('id="playerNowPlaying"'), 'the Now Playing line stays');
    assert.ok(ADMIN_HTML.includes('id="playerLastSeen"'), 'the last-seen line stays');
    assert.ok(ADMIN_HTML.includes('id="playerFillerControls"'), 'the filler controls stay');
});
