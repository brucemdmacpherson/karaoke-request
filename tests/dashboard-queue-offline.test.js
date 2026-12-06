// Shared queue file: dashboard queue edits with NO player
// connected (Bruce's live report, Dec 5, 2026, and his
// architecture ruling the same day). The queue lives in one
// server-side file (the venue's player-state.json) that the
// dashboard and the player both reference: the dashboard
// renders it and edits it directly, the player adopts it on
// boot and writes its changes through on every sync. Before
// this fix, a dashboard queue-remove / queue-mark-sung only
// queued a command for the player and never touched the
// mirrored queue, so with the player closed the singers
// persisted in Tonight's Rotation (delete + OK confirm, Sung
// checkbox, both) until a player window happened to load and
// apply the commands.
//
// These tests boot a throwaway copy of the server (same
// pattern as history-attach.test.js) and drive the real HTTP
// endpoints. They pin:
//   1. An offline delete removes the singer from the shared
//      queue at once (the dashboard's next read shows them
//      gone), removes their attach-based history entry (a
//      manual delete), and still queues the command so the
//      player converges when it returns.
//   2. An offline Sung moves the singer to the shared sung
//      list at once (Sung Tonight shows them), and their
//      history entry STAYS (an organic clear).
//   3. A returning player's stale sync (its restored session
//      queue still carries both singers) cannot resurrect
//      either one in the queue or undo the sung entry, and
//      the deleted singer's history entry stays deleted.
//   4. The player's convergence (ack + a sync of its real,
//      post-command queue, plus the manual-delete event its
//      remove handler sends when the item was in its local
//      queue) changes nothing a second time: every effect
//      lands exactly once.
//   5. The online flow (player connected and syncing) ends in
//      exactly the same state as before.
//   6. An offline Clear Rotation empties the shared queue at
//      once, resets the rotation, and leaves history alone.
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
const historyEvent = (body) => api('POST', venuePath('player-history'), { token: ownerToken, body });

// The aggregated History view for one singer+song, or undefined.
async function historySong(name, artist, title) {
    const r = await api('GET', '/api/history', { token: ownerToken });
    assert.equal(r.status, 200, 'history list: ' + JSON.stringify(r.data));
    const singer = (r.data || []).find(s => s.name === name);
    if (!singer) return undefined;
    return (singer.songs || []).find(s => s.artist === artist && s.title === title);
}

const queueItem = (queueId, singer, initials, artist, title, trackId) => ({
    queueId, trackId, artist, title, singer, initials, kind: 'cdg', rotation: 1, paused: false, pitch: 0
});

// Queue an item the way a live player would: its attach event
// lands (the history entry), then a sync puts it in the shared
// queue file.
async function seedQueued(item) {
    const a = await historyEvent({
        type: 'attach', queueId: item.queueId, name: item.singer, initials: item.initials,
        artist: item.artist, title: item.title, pitch: 0, singers: 1, trackId: item.trackId
    });
    assert.equal(a.status, 200, 'attach: ' + JSON.stringify(a.data));
    const p = await getPlayer();
    const queue = (p.data.queue || []).concat([item]);
    const s = await postSync({ queue, sung: p.data.sung || [], currentRotation: 1 });
    assert.equal(s.status, 200, 'seed sync: ' + JSON.stringify(s.data));
}

test.before(async () => {
    LIVE = await fsp.mkdtemp(path.join(os.tmpdir(), 'dash-queue-offline-live-'));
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
    // Turn the browser player on for the venue (the first sync
    // establishes the shared queue file).
    r = await postSync({ queue: [] });
    assert.equal(r.status, 200, 'player sync: ' + JSON.stringify(r.data));
});

test.after(async () => {
    await stopLive();
    if (LIVE) await fsp.rm(LIVE, { recursive: true, force: true }).catch(() => {});
});

test('offline delete and Sung apply to the shared queue at once, with the right history outcomes', async () => {
    const will = queueItem('q-off-1', 'Will', 'W', 'Lightfoot, Gordon', 'Wreck Of The Edmund Fitzgerald', 'lyrx:100');
    const jordan = queueItem('q-off-2', 'Jordan', 'J', 'High School Musical', 'Bop To The Top', 'lyrx:101');
    await seedQueued(will);
    await seedQueued(jordan);
    let p = await getPlayer();
    assert.deepEqual(p.data.queue.map(q => q.queueId), ['q-off-1', 'q-off-2'], 'both singers are in the shared queue');
    assert.ok(await historySong('Will', 'Lightfoot, Gordon', 'Wreck Of The Edmund Fitzgerald'), 'Will has his attach entry');
    assert.ok(await historySong('Jordan', 'High School Musical', 'Bop To The Top'), 'Jordan has his attach entry');

    // The player is closed now. Bruce deletes Will (X button,
    // OK in the confirm dialog).
    let r = await postCommand({ type: 'queue-remove', queueId: 'q-off-1' });
    assert.equal(r.status, 200, 'queue-remove accepted: ' + JSON.stringify(r.data));
    p = await getPlayer();
    assert.deepEqual(p.data.queue.map(q => q.queueId), ['q-off-2'], 'Will is gone from the shared queue at once, no player connected');
    assert.equal(await historySong('Will', 'Lightfoot, Gordon', 'Wreck Of The Edmund Fitzgerald'), undefined,
        'a dashboard delete is a manual delete: the history entry is removed at once');
    assert.ok(await historySong('Jordan', 'High School Musical', 'Bop To The Top'), 'Jordan is untouched');
    assert.ok(p.data.pendingCommands.some(c => c.type === 'queue-remove' && c.queueId === 'q-off-1'),
        'the command still waits for the player, so its own queue converges when it returns');

    // And marks Jordan Sung (the Sung checkbox).
    r = await postCommand({ type: 'queue-mark-sung', queueId: 'q-off-2' });
    assert.equal(r.status, 200, 'queue-mark-sung accepted: ' + JSON.stringify(r.data));
    p = await getPlayer();
    assert.deepEqual(p.data.queue, [], 'the shared queue is empty at once');
    const sungEntry = (p.data.sung || []).find(s => s && s.queueId === 'q-off-2');
    assert.ok(sungEntry, 'Jordan is in the shared sung list at once');
    assert.equal(sungEntry.singer, 'Jordan');
    assert.ok(sungEntry.sungAt, 'the sung entry carries its time');
    const sungTonight = await api('GET', '/api/sung', { token: ownerToken });
    assert.ok((sungTonight.data || []).some(s => s.queueId === 'q-off-2' && s.name === 'Jordan'),
        'Sung Tonight shows Jordan without any player');
    const jordanSong = await historySong('Jordan', 'High School Musical', 'Bop To The Top');
    assert.ok(jordanSong, 'marking Sung is an organic clear: the history entry stays');
    assert.equal(jordanSong.totalCount, 1, 'still exactly one entry');
});

test('a returning player cannot resurrect the offline edits, and convergence applies nothing twice', async () => {
    const will = queueItem('q-off-1', 'Will', 'W', 'Lightfoot, Gordon', 'Wreck Of The Edmund Fitzgerald', 'lyrx:100');
    const jordan = queueItem('q-off-2', 'Jordan', 'J', 'High School Musical', 'Bop To The Top', 'lyrx:101');
    // The player reopens with its restored session queue, which
    // still carries BOTH singers, and its sung list is empty.
    // (Its poll applies the inbox before syncing, but a sync
    // built from the stale restore must not be able to undo
    // the dashboard's edits either; the pending commands are
    // the reconciliation record.)
    let r = await postSync({ queue: [will, jordan], sung: [], currentRotation: 1 });
    assert.equal(r.status, 200, 'stale sync: ' + JSON.stringify(r.data));
    let p = await getPlayer();
    assert.deepEqual(p.data.queue, [], 'the stale sync did not resurrect either singer into the shared queue');
    assert.ok((p.data.sung || []).some(s => s && s.queueId === 'q-off-2'), 'the offline sung entry survived the stale sync');
    assert.equal(await historySong('Will', 'Lightfoot, Gordon', 'Wreck Of The Edmund Fitzgerald'), undefined,
        'the deleted entry stays deleted (no backfill resurrection)');
    const jordanSong = await historySong('Jordan', 'High School Musical', 'Bop To The Top');
    assert.ok(jordanSong && jordanSong.totalCount === 1, 'Jordan still has exactly one entry');

    // The player applies the two commands (its local queue
    // empties; for Will, whose item WAS in its local queue, its
    // remove handler sends the manual-delete event, as in the
    // online flow), acks them, and syncs its converged state.
    const cmdIds = p.data.pendingCommands
        .filter(c => c.type === 'queue-remove' || c.type === 'queue-mark-sung')
        .map(c => c.id);
    assert.equal(cmdIds.length, 2, 'both commands were still pending until the player acked them');
    const del = await historyEvent({ type: 'manual-delete', queueId: 'q-off-1' });
    assert.equal(del.status, 200);
    assert.equal(del.data.removed, 0, 'the player-reported delete finds the entry already removed: the effect landed exactly once');
    r = await api('POST', venuePath('player-ack'), { token: ownerToken, body: { commandIds: cmdIds } });
    assert.equal(r.status, 200, 'ack: ' + JSON.stringify(r.data));
    r = await postSync({
        queue: [],
        sung: [{ queueId: 'q-off-2', singer: 'Jordan', initials: 'J', artist: 'High School Musical', title: 'Bop To The Top', pitch: 0, trackId: 'lyrx:101', sungAt: new Date().toISOString() }],
        currentRotation: 1
    });
    assert.equal(r.status, 200, 'converged sync: ' + JSON.stringify(r.data));
    p = await getPlayer();
    assert.deepEqual(p.data.queue, [], 'the shared queue stays empty after convergence');
    assert.equal((p.data.sung || []).filter(s => s && s.queueId === 'q-off-2').length, 1, 'Jordan appears in the sung list exactly once');
    assert.equal(await historySong('Will', 'Lightfoot, Gordon', 'Wreck Of The Edmund Fitzgerald'), undefined, 'Will stays deleted');
    const after = await historySong('Jordan', 'High School Musical', 'Bop To The Top');
    assert.ok(after && after.totalCount === 1, 'Jordan keeps exactly one entry after convergence');
});

test('the online flow (player connected) ends in the same state as before', async () => {
    const becky = queueItem('q-on-1', 'Becky', 'B', 'Ronson, Mark', 'Valerie', 'lyrx:200');
    const marc = queueItem('q-on-2', 'Marc', 'M', 'Cohn, Marc', 'Walking In Memphis', 'lyrx:201');
    await seedQueued(becky);
    await seedQueued(marc);
    // Player connected: the dashboard delete goes out, the
    // player applies it on its next poll (manual-delete event,
    // ack) and syncs the item away.
    let r = await postCommand({ type: 'queue-remove', queueId: 'q-on-1' });
    assert.equal(r.status, 200);
    let p = await getPlayer();
    const cmd = p.data.pendingCommands.find(c => c.type === 'queue-remove' && c.queueId === 'q-on-1');
    assert.ok(cmd, 'the command queued for the connected player');
    const del = await historyEvent({ type: 'manual-delete', queueId: 'q-on-1' });
    assert.equal(del.data.removed, 0, 'the entry was already removed at command time; the player event is a no-op');
    await api('POST', venuePath('player-ack'), { token: ownerToken, body: { commandIds: [cmd.id] } });
    r = await postSync({ queue: [marc], sung: p.data.sung || [], currentRotation: 1 });
    assert.equal(r.status, 200);
    p = await getPlayer();
    assert.deepEqual(p.data.queue.map(q => q.queueId), ['q-on-2'], 'Becky is out of the queue');
    assert.equal(await historySong('Becky', 'Ronson, Mark', 'Valerie'), undefined, 'Becky has no history entry');
    // Online Sung, same shape.
    r = await postCommand({ type: 'queue-mark-sung', queueId: 'q-on-2' });
    assert.equal(r.status, 200);
    p = await getPlayer();
    const sungCmd = p.data.pendingCommands.find(c => c.type === 'queue-mark-sung' && c.queueId === 'q-on-2');
    assert.ok(sungCmd, 'the sung command queued');
    await api('POST', venuePath('player-ack'), { token: ownerToken, body: { commandIds: [sungCmd.id] } });
    r = await postSync({
        queue: [],
        sung: [{ queueId: 'q-on-2', singer: 'Marc', initials: 'M', artist: 'Cohn, Marc', title: 'Walking In Memphis', pitch: 0, trackId: 'lyrx:201', sungAt: new Date().toISOString() }],
        currentRotation: 1
    });
    assert.equal(r.status, 200);
    p = await getPlayer();
    assert.deepEqual(p.data.queue, [], 'the queue is empty');
    assert.equal((p.data.sung || []).filter(s => s && s.queueId === 'q-on-2').length, 1, 'Marc is in the sung list once');
    const marcSong = await historySong('Marc', 'Cohn, Marc', 'Walking In Memphis');
    assert.ok(marcSong && marcSong.totalCount === 1, 'Marc keeps his one history entry');
});

test('offline Clear Rotation empties the shared queue at once and leaves history alone', async () => {
    const one = queueItem('q-clr-1', 'Singer One', 'SO', 'Clear Artist', 'Clear Song One', 'lyrx:300');
    const two = queueItem('q-clr-2', 'Singer Two', 'ST', 'Clear Artist', 'Clear Song Two', 'lyrx:301');
    await seedQueued(one);
    await seedQueued(two);
    let p = await getPlayer();
    assert.equal(p.data.queue.length, 2, 'both singers queued');
    const r = await postCommand({ type: 'queue-clear' });
    assert.equal(r.status, 200, 'queue-clear accepted: ' + JSON.stringify(r.data));
    p = await getPlayer();
    assert.deepEqual(p.data.queue, [], 'the shared queue emptied at once, no player connected');
    assert.equal(p.data.currentRotation, 1, 'the rotation reset, as the player clear does');
    assert.ok(await historySong('Singer One', 'Clear Artist', 'Clear Song One'), 'a clear is organic: the first entry stays');
    assert.ok(await historySong('Singer Two', 'Clear Artist', 'Clear Song Two'), 'the second entry stays');
    // The returning player converges on the emptied file: it
    // adopts the file on boot (covered client-side by
    // player-adopt-server-queue.test.js), applies the queued
    // clear to its own queue, acks it, and syncs the empty
    // queue. The file stays empty and history is untouched.
    const clearCmd = (p.data.pendingCommands || []).find(c => c.type === 'queue-clear');
    assert.ok(clearCmd, 'the clear still queued for the player to apply');
    const ack = await api('POST', venuePath('player-ack'), { token: ownerToken, body: { commandIds: [clearCmd.id] } });
    assert.equal(ack.status, 200, 'ack accepted: ' + JSON.stringify(ack.data));
    const s = await postSync({ queue: [], sung: p.data.sung || [], currentRotation: 1 });
    assert.equal(s.status, 200);
    p = await getPlayer();
    assert.deepEqual(p.data.queue, [], 'the file stays empty once the player converges');
    assert.ok(await historySong('Singer One', 'Clear Artist', 'Clear Song One'), 'the first entry still stands after convergence');
    assert.ok(await historySong('Singer Two', 'Clear Artist', 'Clear Song Two'), 'the second entry still stands after convergence');
});
