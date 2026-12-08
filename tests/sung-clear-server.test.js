// Sung-clear fix, server half (Dec 7, 2026): the dashboard's
// Clear sung list only emptied the host's LOCAL sung list.
// Since v3.9.38, GET /api/sung merges that list with the
// browser player's sung list from the venue's shared
// player-state file (flagged fromPlayer), so for a player-run
// show the merged list came straight back on the next fetch
// and Clear looked like it did nothing (Bruce's live report:
// the Village Idiot file held 34 player sung entries and the
// dashboard list never emptied). A comment above GET /api/sung
// even claimed the player's list "is cleared from the player
// tab", but no such control exists in the player.
//
// The fix follows the dashboard queue-mutation pattern: POST
// /api/sung/clear still empties the local list, and when the
// browser player is on for the active venue it ALSO empties
// the shared file's sung list at the same moment and queues a
// sung-clear command (same pendingCommands mechanism and id
// shape as the player-command endpoint), so the player
// empties its own copy when it picks the command up and its
// next sync settles the file empty instead of resurrecting
// the old entries.
//
// These tests boot a throwaway copy of the server (same
// pattern as dashboard-queue-populate.test.js) and pin, as
// one linear show narrative:
//   1. The local flow and Undo behave exactly as before with
//      the player off (request -> inbox -> accept -> sung;
//      undo restores the item; sung again).
//   2. Player entries merge into GET /api/sung once a player
//      sync seeds them.
//   3. Undo in the merged world still restores ONLY the
//      locally-marked entry; with the local list empty it
//      400s and the player entries are untouched.
//   4. Clear empties BOTH halves at once: GET /api/sung is
//      empty, the file's sung is empty, and exactly one
//      sung-clear command is queued in the file.
//   5. After the player acks the command and syncs its
//      emptied list, the list stays empty, and a NEW player
//      entry sung after the clear shows again (the clear is
//      not a sticky suppression).
//   6. With the player disabled, Clear is local-only again
//      and queues nothing: the file's sung and
//      pendingCommands are untouched.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let LIVE = null;
let serverProc = null;
let base = null;
let ownerToken = null;
let venueId = null;
let venueCode = null;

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

async function startLive() {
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
        if (listening) {
            base = 'http://127.0.0.1:' + listening[1];
            return;
        }
        if (serverProc.exitCode !== null || i === 49) assert.fail('live server did not start:\n' + out.slice(-2000));
        await sleep(200);
    }
}

async function stopLive() {
    if (serverProc && serverProc.exitCode === null) {
        serverProc.kill('SIGTERM');
        await new Promise((r) => { serverProc.on('exit', r); setTimeout(r, 3000); });
        if (serverProc.exitCode === null) serverProc.kill('SIGKILL');
    }
    serverProc = null;
}

const venuePath = (suffix) => `/api/admin/venues/${encodeURIComponent(venueId)}/${suffix}`;
const getSung = () => api('GET', '/api/sung', { token: ownerToken });
const postSync = (body) => api('POST', venuePath('player-sync'), { token: ownerToken, body });
const playerStateDiskPath = () => path.join(LIVE, 'players', String(venueId), 'player-state.json');
const readStateFile = () => JSON.parse(fs.readFileSync(playerStateDiskPath(), 'utf8'));

const playerSung = (queueId, singer, initials, title) => ({
    queueId, singer, initials, artist: 'Player Artist', title,
    pitch: 0, trackId: 'lyrx:' + queueId, sungAt: '2026-12-07T20:00:00.000Z'
});
const P1 = playerSung('q-sc-1', 'Player Pam', 'PP', 'Player Song One');
const P2 = playerSung('q-sc-2', 'Player Pete', 'PT', 'Player Song Two');
const P3 = playerSung('q-sc-3', 'Post-Clear Pat', 'PC', 'Sung After The Clear');

// Drive one singer through the LOCAL path (the browser
// player is off or disabled): request parks in the local
// inbox, the host accepts it into the local queue, and the
// queue item is marked sung. Returns the local queue id.
async function localSungEntry(name, initials, title) {
    // Singer requests carry name AND initials (both required
    // since Dec 7, 2026); this helper used to omit initials and
    // lean on the server's old derive-from-name fallback.
    let r = await api('POST', '/api/request', {
        body: { venueId, code: venueCode, name, initials, artist: 'Local Artist', title, singers: 1, pitch: 0 }
    });
    assert.equal(r.status, 200, 'request: ' + JSON.stringify(r.data));
    assert.equal(r.data.via, 'local', 'with the player off the request parks in the local inbox');
    const inbox = await api('GET', '/api/inbox', { token: ownerToken });
    const entry = (inbox.data || []).find(q => q.name === name && q.title === title);
    assert.ok(entry, 'the request is waiting in the local inbox');
    r = await api('POST', venuePath(`inbox/${entry.id}/accept`), { token: ownerToken, body: {} });
    assert.equal(r.status, 200, 'accept: ' + JSON.stringify(r.data));
    const queue = await api('GET', '/api/queue', { token: ownerToken });
    const item = (queue.data || []).find(q => q.name === name && q.title === title);
    assert.ok(item, 'the accepted request is in the local queue');
    r = await api('POST', `/api/queue/${item.id}/sung`, { token: ownerToken, body: {} });
    assert.equal(r.status, 200, 'mark sung: ' + JSON.stringify(r.data));
    return item.id;
}

test.before(async () => {
    LIVE = await fsp.mkdtemp(path.join(os.tmpdir(), 'sung-clear-live-'));
    await Promise.all(['server.js', 'package.json', 'public'].map((name) =>
        fsp.cp(path.join(ROOT, name), path.join(LIVE, name), { recursive: true })
    ));
    await fsp.symlink(fs.realpathSync(path.join(ROOT, 'node_modules')), path.join(LIVE, 'node_modules'));
    await startLive();
    let r = await api('POST', '/api/setup/owner', { body: { username: 'owner', displayName: 'Owner', password: 'eight888' } });
    assert.equal(r.status, 200, 'owner setup: ' + JSON.stringify(r.data));
    ownerToken = r.data.token;
    r = await api('POST', '/api/setup/venue', { token: ownerToken, body: { name: 'Village Idiot' } });
    assert.equal(r.status, 200, 'venue setup: ' + JSON.stringify(r.data));
    venueId = r.data.venue.id;
    venueCode = r.data.venue.code;
    r = await api('POST', '/api/setup/complete', { token: ownerToken, body: {} });
    assert.equal(r.status, 200, 'setup complete: ' + JSON.stringify(r.data));
    // Deliberately NO player sync yet: the player starts off.
});

test.after(async () => {
    await stopLive();
    if (LIVE) await fsp.rm(LIVE, { recursive: true, force: true }).catch(() => {});
});

test('local flow with the player off: mark sung lists locally, undo restores, sung again relists', async () => {
    const id = await localSungEntry('Local Lou', 'LL', 'Local Song');
    let sung = await getSung();
    assert.equal(sung.data.length, 1, 'one local sung entry');
    assert.equal(sung.data[0].name, 'Local Lou');
    assert.ok(!sung.data[0].fromPlayer, 'a local entry carries no fromPlayer flag');

    let r = await api('POST', '/api/sung/undo', { token: ownerToken, body: {} });
    assert.equal(r.status, 200, 'undo: ' + JSON.stringify(r.data));
    const queue = await api('GET', '/api/queue', { token: ownerToken });
    assert.ok((queue.data || []).some(q => q.id === id && q.name === 'Local Lou'),
        'undo restored the item to the local queue');
    sung = await getSung();
    assert.deepEqual(sung.data, [], 'the sung list is empty after the undo');

    r = await api('POST', `/api/queue/${id}/sung`, { token: ownerToken, body: {} });
    assert.equal(r.status, 200, 'mark sung again: ' + JSON.stringify(r.data));
    sung = await getSung();
    assert.equal(sung.data.length, 1, 'Lou is on the sung list again for the merge test');
});

test('a player sync seeds the player half, and GET /api/sung merges local first, player flagged', async () => {
    const r = await postSync({ queue: [], sung: [P1, P2], currentRotation: 1 });
    assert.equal(r.status, 200, 'player sync: ' + JSON.stringify(r.data));
    assert.equal(r.data.browserPlayer, true, 'the sync turned the browser player on');

    const sung = await getSung();
    assert.equal(sung.data.length, 3, 'the merged list carries both halves');
    assert.equal(sung.data[0].name, 'Local Lou', 'local entries come first');
    assert.ok(!sung.data[0].fromPlayer);
    const fromPlayer = sung.data.filter(s => s.fromPlayer);
    assert.deepEqual(fromPlayer.map(s => s.queueId), ['q-sc-1', 'q-sc-2'],
        'the player entries ride along, flagged fromPlayer');
    assert.deepEqual(fromPlayer.map(s => s.name), ['Player Pam', 'Player Pete'],
        'normalised to the local shape (singer -> name)');
});

test('undo in the merged world restores only the local entry; player entries are untouchable', async () => {
    let r = await api('POST', '/api/sung/undo', { token: ownerToken, body: {} });
    assert.equal(r.status, 200, 'undo pops the local entry: ' + JSON.stringify(r.data));
    assert.equal(r.data.restored.name, 'Local Lou');
    let sung = await getSung();
    assert.deepEqual((sung.data || []).map(s => s.queueId), ['q-sc-1', 'q-sc-2'],
        'only the player entries remain');

    r = await api('POST', '/api/sung/undo', { token: ownerToken, body: {} });
    assert.equal(r.status, 400, 'with the local list empty there is nothing to undo: ' + JSON.stringify(r.data));
    sung = await getSung();
    assert.deepEqual((sung.data || []).map(s => s.queueId), ['q-sc-1', 'q-sc-2'],
        'the refused undo left the player entries exactly as they were');

    // Put Lou back on the local sung list for the clear test.
    const queue = await api('GET', '/api/queue', { token: ownerToken });
    const lou = (queue.data || []).find(q => q.name === 'Local Lou');
    assert.ok(lou, 'the undone item is waiting in the local queue');
    r = await api('POST', `/api/queue/${lou.id}/sung`, { token: ownerToken, body: {} });
    assert.equal(r.status, 200, 'mark sung again: ' + JSON.stringify(r.data));
    sung = await getSung();
    assert.equal(sung.data.length, 3, 'the merged list is whole again');
});

test('clear empties both halves at once and queues exactly one sung-clear command', async () => {
    const r = await api('POST', '/api/sung/clear', { token: ownerToken, body: {} });
    assert.equal(r.status, 200, 'clear: ' + JSON.stringify(r.data));

    const sung = await getSung();
    assert.deepEqual(sung.data, [], 'Sung Tonight is empty at once: the player half went too');

    const file = readStateFile();
    assert.deepEqual(file.sung, [], 'the shared file\'s sung list emptied at command time');
    assert.equal((file.pendingCommands || []).length, 1, 'exactly one command was queued');
    const cmd = file.pendingCommands[0];
    assert.equal(cmd.type, 'sung-clear', 'the queued command is the new sung-clear type');
    assert.ok(/^cmd-/.test(cmd.id), 'the command carries the standard cmd- id shape');

    const p = await api('GET', venuePath('player'), { token: ownerToken });
    assert.deepEqual(p.data.sung, [], 'the player read the dashboard polls agrees: no sung entries');
});

test('after the player acks sung-clear and syncs its emptied list, the list stays empty; new entries still show', async () => {
    // The player picks the command up on its inbox poll and
    // acks it (its own application of the command is pinned
    // by tests/sung-clear-player.test.js).
    const inbox = await api('GET', venuePath('player-inbox'), { token: ownerToken });
    assert.equal(inbox.status, 200, 'inbox poll: ' + JSON.stringify(inbox.data));
    const cmd = (inbox.data.commands || []).find(c => c.type === 'sung-clear');
    assert.ok(cmd, 'the sung-clear command is waiting in the inbox');
    let r = await api('POST', venuePath('player-ack'), { token: ownerToken, body: { commandIds: [cmd.id] } });
    assert.equal(r.status, 200, 'ack: ' + JSON.stringify(r.data));
    assert.deepEqual(readStateFile().pendingCommands, [], 'the ack drained the command');

    // The player's first sync after applying the command
    // carries its emptied list: the end state the race
    // converges to (a stale sync landing before the command
    // can flicker the old list back for one poll cycle; this
    // one settles it).
    r = await postSync({ queue: [], sung: [], currentRotation: 1 });
    assert.equal(r.status, 200, 'post-clear sync: ' + JSON.stringify(r.data));
    let sung = await getSung();
    assert.deepEqual(sung.data, [], 'the list stays empty after the player syncs');
    assert.deepEqual(readStateFile().sung, [], 'and the file stays empty');

    // The clear is a point-in-time emptying, not a
    // suppression: the next song the player marks sung shows
    // up exactly as before.
    r = await postSync({ queue: [], sung: [P3], currentRotation: 1 });
    assert.equal(r.status, 200, 'new-entry sync: ' + JSON.stringify(r.data));
    sung = await getSung();
    assert.deepEqual((sung.data || []).map(s => s.queueId), ['q-sc-3'],
        'a song sung after the clear lists normally');
});

test('with the player disabled, clear is local-only and the file is untouched', async () => {
    let r = await api('POST', venuePath('player-disable'), { token: ownerToken, body: {} });
    assert.equal(r.status, 200, 'disable: ' + JSON.stringify(r.data));
    assert.equal(r.data.browserPlayer, false);

    await localSungEntry('Local Nina', 'LN', 'Nina Song');
    let sung = await getSung();
    assert.deepEqual((sung.data || []).map(s => s.name), ['Local Nina'],
        'while disabled the list is local-only (Pat, in the file, does not merge in)');

    const before = readStateFile();
    assert.deepEqual((before.sung || []).map(s => s.queueId), ['q-sc-3'], 'the file still holds Pat');
    assert.deepEqual(before.pendingCommands, [], 'and no commands are waiting');

    r = await api('POST', '/api/sung/clear', { token: ownerToken, body: {} });
    assert.equal(r.status, 200, 'clear while disabled: ' + JSON.stringify(r.data));
    sung = await getSung();
    assert.deepEqual(sung.data, [], 'the local list cleared');

    const after = readStateFile();
    assert.deepEqual((after.sung || []).map(s => s.queueId), ['q-sc-3'],
        'the file\'s sung list was NOT touched while the player is disabled');
    assert.deepEqual(after.pendingCommands, [], 'and no sung-clear command was queued');
});
