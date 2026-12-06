// Shared queue file: the dashboard must see the queue with
// NO player ever having synced (Bruce's live report, Dec 5,
// 2026: "the songs didn't populate into the queue until the
// player loaded"). The venue's player-state.json has been the
// single source of truth for the queue since the shared-queue
// work, but three read/command paths keyed off the persisted
// venue.browserPlayer flag instead, and that flag is only set
// by a player sync:
//   - GET /api/admin/venues/:id/player reported it, and the
//     dashboard's fetchQueue chose local-vs-mirror from the
//     Player panel poll's copy of it (also racy: the first
//     render after picking a venue runs before the panel
//     poll), so Tonight's Rotation rendered the empty local
//     queue until a player loaded.
//   - GET /api/sung returned only the local list.
//   - POST player-command 400'd, so the dashboard's offline
//     queue edits were refused too.
// The fix derives "on" from the canonical file (healing the
// persisted flag so it sticks), honors an explicit
// player-disable via a persisted marker the file's existence
// cannot override, and fetchQueue now reads the same
// GET /player answer itself. These tests boot a throwaway
// copy of the server (same pattern as
// dashboard-queue-offline.test.js), write a player-state.json
// straight to disk with NO sync ever made, and pin:
//   1. GET /player returns the file's queue/sung with
//      browserPlayer: true, GET /api/sung includes the file's
//      sung entries, and the healed flag is persisted in the
//      host state on disk.
//   2. A server restart against the same data dir keeps
//      those reads.
//   3. A dashboard queue-remove and a relative queue-move
//      land in the file at once (no 400), and the returning
//      player's boot (inbox poll, ack of the adopted
//      commands, sync of the adopted queue) neither
//      resurrects the removed singer nor applies the
//      relative move a second time.
//   4. player-disable still turns the mirror off even though
//      the file stays on disk (reads local-only, commands
//      400), and the next player sync turns it back on.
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
const getPlayer = () => api('GET', venuePath('player'), { token: ownerToken });
const postCommand = (body) => api('POST', venuePath('player-command'), { token: ownerToken, body });
const postSync = (body) => api('POST', venuePath('player-sync'), { token: ownerToken, body });
const playerStateDiskPath = () => path.join(LIVE, 'players', String(venueId), 'player-state.json');

const queueItem = (queueId, singer, initials, title, trackId) => ({
    queueId, trackId, artist: 'Seeded Artist', title, singer, initials, kind: 'cdg', rotation: 1, paused: false, pitch: 0
});
const ANA = queueItem('q-pop-1', 'Ana', 'A', 'Seeded Song One', 'lyrx:901');
const BEN = queueItem('q-pop-2', 'Ben', 'B', 'Seeded Song Two', 'lyrx:902');
const CYD = queueItem('q-pop-3', 'Cyd', 'C', 'Seeded Song Three', 'lyrx:903');
const SUNG = {
    queueId: 'q-pop-0', singer: 'Zed', initials: 'Z', artist: 'Seeded Artist',
    title: 'Seeded Sung Song', pitch: 0, trackId: 'lyrx:900', sungAt: '2026-12-05T20:00:00.000Z'
};

// Write the shared queue file exactly where the server reads
// it, the way a previous night's player sync left it. No sync
// is ever posted before this in the suite: the persisted
// browserPlayer flag starts unset.
async function seedFileOnDisk() {
    await fsp.mkdir(path.dirname(playerStateDiskPath()), { recursive: true });
    await fsp.writeFile(playerStateDiskPath(), JSON.stringify({
        venueId, venueCode: '', updatedAt: '2026-12-05T20:05:00.000Z', lastSeen: '2026-12-05T20:05:00.000Z',
        queue: [ANA, BEN, CYD], nowPlaying: null, pitch: 0, currentRotation: 1,
        sung: [SUNG], pendingRequests: [], pendingCommands: []
    }, null, 2));
}

async function persistedVenue() {
    const hostsDir = path.join(LIVE, 'hosts');
    const accounts = await fsp.readdir(hostsDir);
    assert.equal(accounts.length, 1, 'exactly one host in the throwaway data dir');
    const state = JSON.parse(await fsp.readFile(path.join(hostsDir, accounts[0], 'state.json'), 'utf8'));
    return (state.venues || []).find(v => String(v.id) === String(venueId));
}

test.before(async () => {
    LIVE = await fsp.mkdtemp(path.join(os.tmpdir(), 'dash-queue-populate-live-'));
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
    r = await api('POST', '/api/setup/complete', { token: ownerToken, body: {} });
    assert.equal(r.status, 200, 'setup complete: ' + JSON.stringify(r.data));
    // Deliberately NO player-sync here: that is the whole
    // point of this suite.
});

test.after(async () => {
    await stopLive();
    if (LIVE) await fsp.rm(LIVE, { recursive: true, force: true }).catch(() => {});
});

test('a queue file on disk with no sync ever populates the dashboard reads, and the healed flag persists', async () => {
    // Baseline: no file, no flag, nothing to show.
    let p = await getPlayer();
    assert.equal(p.status, 200);
    assert.equal(p.data.browserPlayer, false, 'no file and no sync: the player reads as off');
    assert.deepEqual(p.data.queue, [], 'and the queue is empty');
    let sung = await api('GET', '/api/sung', { token: ownerToken });
    assert.deepEqual(sung.data, [], 'Sung Tonight is the (empty) local list');

    await seedFileOnDisk();

    p = await getPlayer();
    assert.equal(p.data.browserPlayer, true, 'the file on disk turns the read on, no sync needed');
    assert.deepEqual(p.data.queue.map(q => q.queueId), ['q-pop-1', 'q-pop-2', 'q-pop-3'],
        'Tonight\'s Rotation reads the file\'s queue immediately');
    assert.deepEqual((p.data.sung || []).map(s => s.queueId), ['q-pop-0'], 'and its sung list');
    sung = await api('GET', '/api/sung', { token: ownerToken });
    const fromPlayer = (sung.data || []).find(s => s.queueId === 'q-pop-0');
    assert.ok(fromPlayer && fromPlayer.fromPlayer === true && fromPlayer.name === 'Zed',
        'Sung Tonight includes the file\'s sung entry, flagged fromPlayer');

    const venue = await persistedVenue();
    assert.equal(venue.browserPlayer, true, 'the derived flag was healed into the persisted host state');
    assert.ok(!venue.browserPlayerDisabled, 'and no disable marker is recorded');
});

test('a server restart against the same data dir keeps the file-backed reads', async () => {
    await stopLive();
    await startLive();
    // Admin tokens live in memory only: log back in.
    const r = await api('POST', '/api/auth', { body: { username: 'owner', password: 'eight888' } });
    assert.equal(r.status, 200, 're-login after restart: ' + JSON.stringify(r.data));
    ownerToken = r.data.token;
    const p = await getPlayer();
    assert.equal(p.data.browserPlayer, true, 'still on after the restart');
    assert.deepEqual(p.data.queue.map(q => q.queueId), ['q-pop-1', 'q-pop-2', 'q-pop-3'], 'the queue still comes from the file');
    const sung = await api('GET', '/api/sung', { token: ownerToken });
    assert.ok((sung.data || []).some(s => s.queueId === 'q-pop-0'), 'the sung entry still merges in');
});

test('dashboard edits land in the seeded file at once, and the returning player boot applies nothing twice', async () => {
    // No player connected: the dashboard removes Ana and moves
    // Cyd up. Both must be accepted (the command gate derives
    // from the file now) and visible in the file at once.
    let r = await postCommand({ type: 'queue-remove', queueId: 'q-pop-1' });
    assert.equal(r.status, 200, 'queue-remove accepted with no player ever synced: ' + JSON.stringify(r.data));
    r = await postCommand({ type: 'queue-move', queueId: 'q-pop-3', direction: 'up' });
    assert.equal(r.status, 200, 'queue-move accepted: ' + JSON.stringify(r.data));
    let p = await getPlayer();
    assert.deepEqual(p.data.queue.map(q => q.queueId), ['q-pop-3', 'q-pop-2'],
        'the remove and the relative move are both in the shared file at once');

    // The player boots: it polls its inbox (learning the two
    // commands), adopts the file's queue as its own, acks the
    // adopted commands WITHOUT re-applying them, and syncs the
    // adopted queue back.
    const inbox = await api('GET', venuePath('player-inbox'), { token: ownerToken });
    assert.equal(inbox.status, 200, 'inbox poll: ' + JSON.stringify(inbox.data));
    const cmdIds = (inbox.data.commands || []).map(c => c.id);
    assert.equal(cmdIds.length, 2, 'both dashboard commands were waiting in the inbox');
    r = await api('POST', venuePath('player-ack'), { token: ownerToken, body: { commandIds: cmdIds } });
    assert.equal(r.status, 200, 'ack of the adopted commands: ' + JSON.stringify(r.data));
    r = await postSync({ queue: [CYD, BEN], sung: [SUNG], currentRotation: 1 });
    assert.equal(r.status, 200, 'adopted sync: ' + JSON.stringify(r.data));

    p = await getPlayer();
    assert.deepEqual(p.data.queue.map(q => q.queueId), ['q-pop-3', 'q-pop-2'],
        'no resurrection of the removed singer, and the relative move was not applied a second time (it would have put Ben first)');
    assert.deepEqual((p.data.sung || []).map(s => s.queueId), ['q-pop-0'], 'the sung entry survived the boot');
    assert.deepEqual(p.data.pendingCommands, [], 'the inbox is drained');
});

test('player-disable turns the mirror off despite the file on disk, and the next sync turns it back on', async () => {
    let r = await api('POST', venuePath('player-disable'), { token: ownerToken, body: {} });
    assert.equal(r.status, 200, 'disable accepted: ' + JSON.stringify(r.data));
    assert.equal(r.data.browserPlayer, false);
    assert.ok(fs.existsSync(playerStateDiskPath()), 'the state file intentionally stays on disk while disabled');

    let p = await getPlayer();
    assert.equal(p.data.browserPlayer, false, 'the mirror reads off: the explicit disable wins over the file');
    const sung = await api('GET', '/api/sung', { token: ownerToken });
    assert.ok(!(sung.data || []).some(s => s.queueId === 'q-pop-0'), 'Sung Tonight is local-only again');
    r = await postCommand({ type: 'queue-remove', queueId: 'q-pop-2' });
    assert.equal(r.status, 400, 'dashboard commands are refused while disabled: ' + JSON.stringify(r.data));

    // The player is opened again and syncs: the disable lifts.
    r = await postSync({ queue: [CYD, BEN], sung: [SUNG], currentRotation: 1 });
    assert.equal(r.status, 200, 're-open sync: ' + JSON.stringify(r.data));
    assert.equal(r.data.browserPlayer, true, 'the sync reports the player on again');
    p = await getPlayer();
    assert.equal(p.data.browserPlayer, true, 'and the reads agree');
    assert.deepEqual(p.data.queue.map(q => q.queueId), ['q-pop-3', 'q-pop-2'], 'the file\'s queue is visible again');
    const sung2 = await api('GET', '/api/sung', { token: ownerToken });
    assert.ok((sung2.data || []).some(s => s.queueId === 'q-pop-0'), 'the sung entry merges in again');
});
