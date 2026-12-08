// State-truth fixes (Bruce live on v3.9.78, Dec 7, 2026):
// five places where a surface disagreed with the actual
// state of the show.
//   1. The dashboard "Open singer display" link opened
//      /player/singer.html with NO venue, so the standalone
//      display was black when idle or during filler (no
//      logo, no QR codes, no filler info) while the
//      venue-linked preview showed the branded idle screen.
//      The link now carries ?venue= like the player link,
//      and singer.html falls back to the localStorage venue
//      the operator tab writes when the param is absent.
//   2. The dashboard "Now playing" line read the queue's
//      nowPlaying pointer, which outlives its playback: it
//      named a finished song while filler played and minutes
//      after playback stopped. The player now reports its
//      stage state (playing / paused / filler / idle, plus
//      the on-stage track) in its sync; the server stores
//      and forwards it; the dashboard renders from it via
//      decideNowPlaying.
//   3. The player's filler button keyed off the persisted
//      filler MODE, so after a stage takeover stopped the
//      filler (mode untouched) it still read "Stop filler"
//      while the dashboard correctly read "Start filler".
//      The label now follows the filler actually sounding,
//      refreshed on every filler state change.
//   4. Sing Again / Add to Queue for a song already in
//      tonight's rotation was refused by the duplicate
//      guard with no usable feedback. The server marks the
//      refusal duplicate:true and the dashboard says plainly
//      the song is already in Tonight's Rotation (the alert
//      style the New Requests accept path uses), leaving
//      the modal open. The guard itself is unchanged.
//   5. A missing singer name rendered blank or as "()":
//      the player toast read "Changed the file for to ...",
//      and no-singer songs rendered "()" in Sung Tonight
//      and singer history. singerLabel (dashboard) and the
//      'the singer' fallback (player toast) cover every
//      surface consistently.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const ADMIN_HTML = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
const APP_JS = fs.readFileSync(path.join(ROOT, 'public', 'player', 'app.js'), 'utf8');
const SINGER_JS = fs.readFileSync(path.join(ROOT, 'public', 'player', 'singer.js'), 'utf8');
const SERVER_JS = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Brace-matching extractor (the suite's pattern): pulls one
// whole function out of a source file so the test runs the
// shipped code, not a copy of it.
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

// --- 1. Singer display venue --------------------------------

test('the dashboard singer-display link carries the venue, like the player link', () => {
    const opened = [];
    const sandbox = {
        currentActiveVenueData: { id: 'venue 42' },
        window: { open: (url) => opened.push(url) }
    };
    vm.createContext(sandbox);
    vm.runInContext(extractBlock(ADMIN_HTML, 'function openPlayerWindow(page) {') + '\nthis.__open = openPlayerWindow;', sandbox);
    sandbox.__open('singer.html');
    sandbox.__open('');
    assert.deepEqual(opened, [
        '/player/singer.html?venue=venue%2042',
        '/player/?venue=venue%2042'
    ]);
});

test('singer.html falls back to a stored venue when the param is absent', () => {
    const sessIdx = SINGER_JS.indexOf("sessionStorage.getItem('playerVenueId')");
    const localIdx = SINGER_JS.indexOf("localStorage.getItem('playerVenueId')");
    assert.ok(sessIdx !== -1 && localIdx > sessIdx,
        'the localStorage fallback runs after the sessionStorage one');
    assert.ok(APP_JS.includes("localStorage.setItem('playerVenueId', state.venueId)"),
        'the operator tab writes the venue to localStorage for that fallback');
});

// --- 2. Dashboard Now playing --------------------------------

function loadNowPlaying() {
    const sandbox = {};
    vm.createContext(sandbox);
    vm.runInContext(
        extractBlock(ADMIN_HTML, 'function singerLabel(name, initials) {') + '\n' +
        extractBlock(ADMIN_HTML, 'function decideNowPlaying(data) {') +
        '\nthis.__decide = decideNowPlaying; this.__label = singerLabel;',
        sandbox);
    return sandbox;
}

test('now playing follows the reported stage state, never the stale pointer', () => {
    const { __decide } = loadNowPlaying();
    const stalePointer = {
        queue: [{ queueId: 'q1', title: 'Hotel California', artist: 'Eagles', singer: 'ZZ Test Singer' }],
        nowPlaying: 'q1'
    };
    // The live repro: filler playing, pointer still on the
    // finished song.
    assert.deepEqual(__decide({ ...stalePointer, playbackState: 'filler', fillerPlaying: true }),
        { kind: 'filler' });
    // And minutes later, stopped and idle, pointer unchanged.
    assert.deepEqual(__decide({ ...stalePointer, playbackState: 'idle', fillerPlaying: false }),
        { kind: 'idle' });
    // A track actually on stage wins, with its own fields.
    assert.deepEqual(__decide({
        ...stalePointer, playbackState: 'playing',
        playbackTitle: 'Walking In Memphis', playbackArtist: 'Marc Cohn', playbackSinger: 'Ann'
    }), { kind: 'playing', title: 'Walking In Memphis', artist: 'Marc Cohn', singer: 'Ann' });
    assert.equal(__decide({ ...stalePointer, playbackState: 'paused', playbackTitle: 'X', playbackArtist: 'Y', playbackSinger: '' }).kind,
        'paused');
    // An older player build (no playbackState) falls back to
    // the pointer, the best it can say.
    assert.deepEqual(__decide(stalePointer),
        { kind: 'playing', title: 'Hotel California', artist: 'Eagles', singer: 'ZZ Test Singer' });
    assert.deepEqual(__decide({ queue: [], nowPlaying: null }), { kind: 'idle' });
    assert.deepEqual(__decide(null), { kind: 'idle' });
});

test('the player reports its stage state in the sync, and the server stores and forwards it', () => {
    // Player side: stagePlaybackForSync, run for real.
    const sandbox = {
        state: { current: null, playing: false, spotifyFillerPlaying: false },
        isFillerCurrent: () => false
    };
    vm.createContext(sandbox);
    vm.runInContext(extractBlock(APP_JS, 'function stagePlaybackForSync() {') + '\nthis.__stage = stagePlaybackForSync;', sandbox);
    assert.deepEqual(sandbox.__stage(), { playbackState: 'idle', playbackTitle: '', playbackArtist: '', playbackSinger: '' });
    sandbox.state.spotifyFillerPlaying = true;
    assert.equal(sandbox.__stage().playbackState, 'filler');
    sandbox.state.spotifyFillerPlaying = false;
    sandbox.state.current = { item: { title: 'Hotel California', artist: 'Eagles', singer: 'ZZ Test Singer' }, title: 'Hotel California' };
    sandbox.state.playing = true;
    assert.deepEqual(sandbox.__stage(), {
        playbackState: 'playing', playbackTitle: 'Hotel California',
        playbackArtist: 'Eagles', playbackSinger: 'ZZ Test Singer'
    });
    sandbox.state.playing = false;
    assert.equal(sandbox.__stage().playbackState, 'paused', 'a loaded, cued track is paused, not idle');
    // syncBody carries it, the sync handler validates and
    // stores it, and the dashboard endpoint returns it.
    assert.ok(APP_JS.includes('...(typeof stagePlaybackForSync === \'function\' ? stagePlaybackForSync() : {})'),
        'syncBody spreads the stage state');
    assert.ok(SERVER_JS.includes("if (['playing', 'paused', 'filler', 'idle'].includes(body.playbackState)) state.playbackState = body.playbackState;"),
        'the sync handler validates and stores playbackState');
    assert.ok(SERVER_JS.includes("playbackState: state.playbackState || 'idle'"),
        'the dashboard state endpoint returns playbackState');
    assert.ok(ADMIN_HTML.includes('const npv = decideNowPlaying(data);'),
        'loadPlayerPanel renders the line through decideNowPlaying');
});

// --- 3. Player filler button ---------------------------------

function loadFillerButton() {
    const els = {};
    const sandbox = {
        state: { filler: true, spotifyFillerPlaying: false },
        fillerCurrent: false,
        $: (id) => els[id] || (els[id] = { textContent: '', disabled: false, style: {} })
    };
    sandbox.isFillerCurrent = () => sandbox.fillerCurrent;
    vm.createContext(sandbox);
    vm.runInContext(
        'let fillerStopping = false;\n' +
        extractBlock(APP_JS, 'function fillerActuallyPlaying() {') + '\n' +
        extractBlock(APP_JS, 'function updateFillerToggleBtn() {') +
        '\nthis.__update = updateFillerToggleBtn; this.__setStopping = (v) => { fillerStopping = v; };',
        sandbox);
    return { sandbox, btn: () => els.fillerToggleBtn };
}

test('the player filler button follows the sounding state, not the mode (the live bug)', () => {
    const h = loadFillerButton();
    // Mode on, filler was playing, then a stage takeover
    // stopped it: the mode is untouched, nothing is sounding.
    h.sandbox.state.filler = true;
    h.sandbox.state.spotifyFillerPlaying = false;
    h.sandbox.fillerCurrent = false;
    h.sandbox.__update();
    assert.equal(h.btn().textContent, '▶ Start filler', 'no Stop offer for a filler that already stopped');
    // Local filler sounding on the deck.
    h.sandbox.fillerCurrent = true;
    h.sandbox.__update();
    assert.equal(h.btn().textContent, '■ Stop filler');
    // Spotify filler sounding.
    h.sandbox.fillerCurrent = false;
    h.sandbox.state.spotifyFillerPlaying = true;
    h.sandbox.__update();
    assert.equal(h.btn().textContent, '■ Stop filler');
    // A stop landing still owns the button.
    h.sandbox.__setStopping(true);
    h.sandbox.__update();
    assert.equal(h.btn().textContent, '■ Stopping filler…');
    assert.equal(h.btn().disabled, true);
});

test('every filler state change refreshes the player button', () => {
    assert.ok(APP_JS.includes("if (typeof updateFillerToggleBtn === 'function') updateFillerToggleBtn();"),
        'the state-change sites (fade-out, deck start/stop, Spotify start/pause) refresh the button');
    const fade = extractBlock(APP_JS, 'async function fadeOutFiller(ms) {');
    assert.ok(fade.includes('updateFillerToggleBtn'),
        'fadeOutFiller (every stop path runs through it) refreshes the button');
    assert.ok(APP_JS.includes('await setFiller(!fillerActuallyPlaying());'),
        'the button toggles the sounding state its label shows');
});

// --- 5. Blank singer names -----------------------------------

test('singerLabel never renders blank or as empty parens', () => {
    const { __label } = loadNowPlaying();
    assert.equal(__label('', ''), 'Unknown singer');
    assert.equal(__label(null, undefined), 'Unknown singer');
    assert.equal(__label('  ', ' '), 'Unknown singer');
    assert.equal(__label('Ann', ''), 'Ann', 'a name with no initials renders as just the name');
    assert.equal(__label('Ann', 'AN'), 'Ann (AN)');
});

test('the blank-singer surfaces all render through the fallback', () => {
    assert.ok(ADMIN_HTML.includes('escapeHTML(singerLabel(s.name, s.initials))'),
        'Sung Tonight and the history singers list use singerLabel');
    assert.ok(ADMIN_HTML.includes('escapeHTML(singerLabel(req.name, req.initials))'),
        "Tonight's Rotation rows use singerLabel");
    assert.ok(ADMIN_HTML.includes('innerText = singerLabel(selectedSinger.name, selectedSinger.initials);'),
        'the singer detail title uses singerLabel');
    // The player toast: both change-file paths use the same
    // 'the singer' fallback the local path already had.
    assert.ok(!APP_JS.includes("(item.singer || '') + ' to '"),
        'no change-file toast interpolates a blank singer');
    assert.equal(APP_JS.split("(item.singer || 'the singer')").length - 1, 2,
        'both change-file toasts use the fallback');
});

// --- 4. Sing Again duplicate feedback (dashboard side) -------

test('a duplicate history add notices that the song is already in the rotation, and keeps the modal open', async () => {
    const alerts = [];
    let closed = false;
    const sandbox = {
        adminFetch: async () => ({
            ok: false,
            json: async () => ({ duplicate: true, error: 'This singer already has that song in the queue.' })
        }),
        // Dec 8, 2026: the feedback is the in-page notice now,
        // never a native dialog.
        showAdminNotice: (msg) => alerts.push(msg),
        afterAccept: () => {},
        refreshDashboard: () => {},
        maybePromptForUnattached: () => {}
    };
    vm.createContext(sandbox);
    vm.runInContext(
        extractBlock(ADMIN_HTML, 'function singerLabel(name, initials) {') + '\n' +
        extractBlock(ADMIN_HTML, 'async function postHistorySong(name, initials, artist, title, pitch, singers, trackId, closeFn) {') +
        '\nthis.__post = postHistorySong;',
        sandbox);
    await sandbox.__post('Ann', 'AN', 'Eagles', 'Hotel California', '0', 1, null, () => { closed = true; });
    assert.equal(alerts.length, 1, 'exactly one piece of feedback: ' + JSON.stringify(alerts));
    assert.ok(alerts[0].includes('"Hotel California" by Eagles is already in Tonight\'s Rotation for Ann (AN)'),
        'the notice names the song, the singer, and the rotation: ' + alerts[0]);
    assert.ok(alerts[0].includes('It was not added again.'));
    assert.equal(closed, false, 'the modal stays open on a refusal, like the accept path');
});

// --- 4 + 2. Server integration --------------------------------
// Boot a throwaway copy of the server (the direct-insert
// pattern) and drive the real endpoints: the duplicate
// refusal carries its marker and adds nothing, and the
// reported stage state reaches the dashboard endpoint.

let LIVE = null;
let serverProc = null;
let base = null;
let ownerToken = null;
let venueId = null;

async function api(method, p, opts = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (opts.token) headers.Authorization = 'Bearer ' + opts.token;
    let res;
    try {
        res = await fetch(base + p, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
    } catch (e) { return { status: 0, data: null, error: e.message }; }
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { /* non-JSON body */ }
    return { status: res.status, data, text };
}
const venuePath = (suffix) => `/api/admin/venues/${encodeURIComponent(venueId)}/${suffix}`;

test.before(async () => {
    LIVE = await fsp.mkdtemp(path.join(os.tmpdir(), 'state-truth-live-'));
    await Promise.all(['server.js', 'package.json', 'public'].map((name) =>
        fsp.cp(path.join(ROOT, name), path.join(LIVE, name), { recursive: true })
    ));
    await fsp.symlink(fs.realpathSync(path.join(ROOT, 'node_modules')), path.join(LIVE, 'node_modules'));
    serverProc = spawn(process.execPath, ['server.js'], {
        cwd: LIVE,
        env: { KARAOKE_PORT: '0', BIND_HOST: '127.0.0.1' },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    serverProc.stdout.on('data', (d) => { out += d.toString(); });
    serverProc.stderr.on('data', (d) => { out += d.toString(); });
    for (let i = 0; i < 50; i++) {
        const listening = out.match(/running on 127\.0\.0\.1:(\d+)/);
        if (listening) { base = 'http://127.0.0.1:' + listening[1]; break; }
        if (serverProc.exitCode !== null || i === 49) assert.fail('live server did not start:\n' + out.slice(-2000));
        await sleep(200);
    }
    let r = await api('POST', '/api/setup/owner', { body: { username: 'owner', displayName: 'Owner', password: 'eight888' } });
    assert.equal(r.status, 200, 'owner setup: ' + JSON.stringify(r.data));
    ownerToken = r.data.token;
    r = await api('POST', '/api/setup/venue', { token: ownerToken, body: { name: 'Village Idiot' } });
    assert.equal(r.status, 200, 'venue setup: ' + JSON.stringify(r.data));
    venueId = r.data.venue.id;
    r = await api('POST', '/api/setup/complete', { token: ownerToken, body: {} });
    assert.equal(r.status, 200, 'setup complete: ' + JSON.stringify(r.data));
});

test.after(async () => {
    if (serverProc && serverProc.exitCode === null) {
        serverProc.kill('SIGTERM');
        await new Promise((r) => { serverProc.on('exit', r); setTimeout(r, 3000); });
        if (serverProc.exitCode === null) serverProc.kill('SIGKILL');
    }
    if (LIVE) await fsp.rm(LIVE, { recursive: true, force: true }).catch(() => {});
});

test('server: the reported stage state reaches the dashboard endpoint, pointer and all', async () => {
    const queue = [{
        queueId: 'q1', trackId: 't1', artist: 'Eagles', title: 'Hotel California',
        singer: 'ZZ Test Singer', initials: '', kind: 'cdg', rotation: 1, paused: false, pitch: 0
    }];
    let r = await api('POST', venuePath('player-sync'), {
        token: ownerToken,
        body: {
            queue, nowPlaying: 'q1', fillerPlaying: false,
            playbackState: 'playing', playbackTitle: 'Hotel California',
            playbackArtist: 'Eagles', playbackSinger: 'ZZ Test Singer'
        }
    });
    assert.equal(r.status, 200, 'player sync: ' + JSON.stringify(r.data));
    r = await api('GET', venuePath('player'), { token: ownerToken });
    assert.equal(r.status, 200);
    assert.equal(r.data.playbackState, 'playing');
    assert.equal(r.data.playbackTitle, 'Hotel California');
    assert.equal(r.data.playbackSinger, 'ZZ Test Singer');

    // The track ends and filler takes the gap: the pointer
    // still says q1, the stage state tells the truth.
    r = await api('POST', venuePath('player-sync'), {
        token: ownerToken,
        body: { queue, nowPlaying: 'q1', fillerPlaying: true, playbackState: 'filler', playbackTitle: '', playbackArtist: '', playbackSinger: '' }
    });
    assert.equal(r.status, 200);
    r = await api('GET', venuePath('player'), { token: ownerToken });
    assert.equal(r.data.nowPlaying, 'q1', 'the pointer is untouched, as shipped');
    assert.equal(r.data.playbackState, 'filler', 'the stage state is the truth the dashboard renders');

    r = await api('POST', venuePath('player-sync'), {
        token: ownerToken,
        body: { queue, nowPlaying: 'q1', fillerPlaying: false, playbackState: 'idle', playbackTitle: '', playbackArtist: '', playbackSinger: '' }
    });
    assert.equal(r.status, 200);
    r = await api('GET', venuePath('player'), { token: ownerToken });
    assert.equal(r.data.playbackState, 'idle');
});

test('server: a duplicate history add is refused with the duplicate marker and adds nothing', async () => {
    // Hotel California for ZZ Test Singer is already in the
    // shared queue from the syncs above.
    const before = await api('GET', venuePath('player'), { token: ownerToken });
    const countBefore = (before.data.queue || []).length;
    const r = await api('POST', '/api/queue/add-from-history', {
        token: ownerToken,
        body: { name: 'ZZ Test Singer', initials: 'ZZ', artist: 'Eagles', title: 'Hotel California', pitch: '0', singers: 1 }
    });
    assert.equal(r.status, 400, 'the guard still refuses: ' + JSON.stringify(r.data));
    assert.equal(r.data.duplicate, true, 'the refusal is marked as a duplicate');
    assert.match(r.data.error, /already has that song in the queue/);
    const after = await api('GET', venuePath('player'), { token: ownerToken });
    assert.equal((after.data.queue || []).length, countBefore, 'nothing was added');
});
