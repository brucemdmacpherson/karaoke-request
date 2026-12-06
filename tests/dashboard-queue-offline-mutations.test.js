// Shared queue file, extension: EVERY dashboard queue
// mutation applies to the shared server queue file at command
// time, not just remove / mark-sung / clear (those are pinned
// by dashboard-queue-offline.test.js). Bruce's follow-up
// question, Dec 5, 2026: "any moves are also applied to that
// file too right, not just the things you called out?" They
// are now: queue-move, queue-move-to, queue-move-boundary,
// queue-move-boundary-to, queue-change-file, queue-edit,
// pause-singer, rotation-next, and rotation-add all land in
// players/<venueId>/player-state.json the moment the
// dashboard sends them, with the player's own queue semantics
// (the order/rotation ones run through lib/queue.js itself).
//
// These tests boot a throwaway copy of the server (same
// pattern as dashboard-queue-offline.test.js) and drive the
// real HTTP endpoints. For EACH covered type they pin:
//   1. A dashboard command with no player connected changes
//      the shared state the way the player would.
//   2. A subsequent dashboard read (GET player state) shows it.
//   3. A stale player-sync (built from the pre-command queue)
//      does not revert it while the command is un-acked.
// Plus: queue-change-file settles the attach-based history
// entry at command time, and the returning player's own
// track-changed event for the same pick lands as a no-op, so
// the update happens exactly once; and playback commands
// (next, set-pitch) stay command-only.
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

async function historySong(name, artist, title) {
    const r = await api('GET', '/api/history', { token: ownerToken });
    assert.equal(r.status, 200, 'history list: ' + JSON.stringify(r.data));
    const singer = (r.data || []).find(s => s.name === name);
    if (!singer) return undefined;
    return (singer.songs || []).find(s => s.artist === artist && s.title === title);
}

async function rememberedPick(name, initials, artist, title) {
    const q = new URLSearchParams({ name, initials, artist, title });
    const r = await api('GET', venuePath('remembered-pick') + '?' + q.toString(), { token: ownerToken });
    assert.equal(r.status, 200, 'remembered pick: ' + JSON.stringify(r.data));
    return r.data;
}

const item = (queueId, singer, artist, title, extra = {}) => ({
    queueId,
    trackId: extra.trackId !== undefined ? extra.trackId : null,
    artist, title, singer,
    initials: extra.initials || '',
    kind: 'cdg',
    rotation: extra.rotation || 1,
    paused: !!extra.paused,
    pitch: extra.pitch || 0
});

// Ack every pending command, then empty the show: each test
// starts from the same clean shared file.
async function resetShow() {
    const p = await getPlayer();
    const ids = (p.data.pendingCommands || []).map(c => c.id);
    if (ids.length) {
        const r = await api('POST', venuePath('player-ack'), { token: ownerToken, body: { commandIds: ids } });
        assert.equal(r.status, 200, 'reset ack: ' + JSON.stringify(r.data));
    }
    const s = await postSync({ queue: [], sung: [], currentRotation: 1 });
    assert.equal(s.status, 200, 'reset sync: ' + JSON.stringify(s.data));
}

// Put items into the shared queue the way a live player's
// sync does (optionally after their attach events).
async function seedQueue(items, currentRotation = 1) {
    const s = await postSync({ queue: items, sung: [], currentRotation });
    assert.equal(s.status, 200, 'seed sync: ' + JSON.stringify(s.data));
}

async function seedAttached(it) {
    const a = await historyEvent({
        type: 'attach', queueId: it.queueId, name: it.singer, initials: it.initials,
        artist: it.artist, title: it.title, pitch: it.pitch || 0, singers: 1,
        trackId: it.trackId, filePath: it.filePath || null
    });
    assert.equal(a.status, 200, 'attach: ' + JSON.stringify(a.data));
}

async function ackCommand(type, queueId) {
    const p = await getPlayer();
    const cmd = (p.data.pendingCommands || []).find(c => c.type === type && (queueId === undefined || String(c.queueId) === String(queueId)));
    assert.ok(cmd, 'the ' + type + ' command is pending for the player');
    const r = await api('POST', venuePath('player-ack'), { token: ownerToken, body: { commandIds: [cmd.id] } });
    assert.equal(r.status, 200, 'ack: ' + JSON.stringify(r.data));
    return cmd;
}

const ids = (queue) => queue.map(q => q.queueId);
const rots = (queue) => queue.map(q => q.rotation);

test.before(async () => {
    LIVE = await fsp.mkdtemp(path.join(os.tmpdir(), 'dash-queue-mutations-live-'));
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
    r = await postSync({ queue: [] });
    assert.equal(r.status, 200, 'player sync: ' + JSON.stringify(r.data));
});

test.after(async () => {
    await stopLive();
    if (LIVE) await fsp.rm(LIVE, { recursive: true, force: true }).catch(() => {});
});

test('offline queue-move reorders the shared queue, and a stale sync cannot move it back', async () => {
    await resetShow();
    const a = item('q-mv-a', 'Mover A', 'Move Artist', 'Song A');
    const b = item('q-mv-b', 'Mover B', 'Move Artist', 'Song B');
    const c = item('q-mv-c', 'Mover C', 'Move Artist', 'Song C');
    await seedQueue([a, b, c]);
    const r = await postCommand({ type: 'queue-move', queueId: 'q-mv-c', direction: 'up' });
    assert.equal(r.status, 200, 'queue-move accepted: ' + JSON.stringify(r.data));
    let p = await getPlayer();
    assert.deepEqual(ids(p.data.queue), ['q-mv-a', 'q-mv-c', 'q-mv-b'], 'the move is in the shared queue at once, no player connected');
    assert.ok(p.data.pendingCommands.some(cmd => cmd.type === 'queue-move' && cmd.queueId === 'q-mv-c'), 'the command still waits for the player to converge');
    // A sync built from the pre-move queue crosses the command.
    const s = await postSync({ queue: [a, b, c], sung: [], currentRotation: 1 });
    assert.equal(s.status, 200);
    p = await getPlayer();
    assert.deepEqual(ids(p.data.queue), ['q-mv-a', 'q-mv-c', 'q-mv-b'], 'the stale sync did not revert the move');
    // Convergence: the player applies the move, acks, syncs
    // the same order. Nothing changes a second time.
    await ackCommand('queue-move', 'q-mv-c');
    await postSync({ queue: [a, c, b], sung: [], currentRotation: 1 });
    p = await getPlayer();
    assert.deepEqual(ids(p.data.queue), ['q-mv-a', 'q-mv-c', 'q-mv-b'], 'the converged sync agrees with the file');
});

test('offline queue-move-to reorders the shared queue, including the rotation a cross-divider drop adopts', async () => {
    await resetShow();
    const a = item('q-mt-a', 'Drag A', 'Drag Artist', 'Song A');
    const b = item('q-mt-b', 'Drag B', 'Drag Artist', 'Song B');
    const c = item('q-mt-c', 'Drag C', 'Drag Artist', 'Song C');
    await seedQueue([a, b, c]);
    let r = await postCommand({ type: 'queue-move-to', queueId: 'q-mt-a', index: 2 });
    assert.equal(r.status, 200, 'queue-move-to accepted: ' + JSON.stringify(r.data));
    let p = await getPlayer();
    assert.deepEqual(ids(p.data.queue), ['q-mt-b', 'q-mt-c', 'q-mt-a'], 'the drag is in the shared queue at once');
    await postSync({ queue: [a, b, c], sung: [], currentRotation: 1 });
    p = await getPlayer();
    assert.deepEqual(ids(p.data.queue), ['q-mt-b', 'q-mt-c', 'q-mt-a'], 'the stale sync did not revert the drag');

    await resetShow();
    const x = item('q-mx-a', 'Cross A', 'Cross Artist', 'Song A', { rotation: 1 });
    const y = item('q-mx-b', 'Cross B', 'Cross Artist', 'Song B', { rotation: 1 });
    const z = item('q-mx-c', 'Cross C', 'Cross Artist', 'Song C', { rotation: 2 });
    await seedQueue([x, y, z], 1);
    r = await postCommand({ type: 'queue-move-to', queueId: 'q-mx-c', index: 0 });
    assert.equal(r.status, 200, 'cross-divider move-to accepted: ' + JSON.stringify(r.data));
    p = await getPlayer();
    assert.deepEqual(ids(p.data.queue), ['q-mx-c', 'q-mx-a', 'q-mx-b'], 'the dropped song leads the queue');
    assert.deepEqual(rots(p.data.queue), [1, 1, 1], 'it adopted the landing rotation, exactly as the player moveTo does');
    await postSync({ queue: [x, y, z], sung: [], currentRotation: 1 });
    p = await getPlayer();
    assert.deepEqual(ids(p.data.queue), ['q-mx-c', 'q-mx-a', 'q-mx-b'], 'the stale sync did not revert the cross-divider drag');
    assert.deepEqual(rots(p.data.queue), [1, 1, 1], 'nor the adopted rotation');
});

test('offline queue-move-boundary and queue-move-boundary-to move the divider in the shared queue', async () => {
    await resetShow();
    const a = item('q-bd-a', 'Bound A', 'Bound Artist', 'Song A', { rotation: 1 });
    const b = item('q-bd-b', 'Bound B', 'Bound Artist', 'Song B', { rotation: 1 });
    const c = item('q-bd-c', 'Bound C', 'Bound Artist', 'Song C', { rotation: 2 });
    await seedQueue([a, b, c], 1);
    let r = await postCommand({ type: 'queue-move-boundary', direction: 'down' });
    assert.equal(r.status, 200, 'boundary down accepted: ' + JSON.stringify(r.data));
    let p = await getPlayer();
    assert.deepEqual(rots(p.data.queue), [1, 2, 2], 'the last current-rotation song moved down at once');
    await postSync({ queue: [a, b, c], sung: [], currentRotation: 1 });
    p = await getPlayer();
    assert.deepEqual(rots(p.data.queue), [1, 2, 2], 'the stale sync did not move the divider back');
    await ackCommand('queue-move-boundary');
    r = await postCommand({ type: 'queue-move-boundary', direction: 'up' });
    assert.equal(r.status, 200, 'boundary up accepted: ' + JSON.stringify(r.data));
    p = await getPlayer();
    assert.deepEqual(rots(p.data.queue), [1, 1, 2], 'the first next-rotation song pulled back up at once');
    await postSync({
        queue: [item('q-bd-a', 'Bound A', 'Bound Artist', 'Song A', { rotation: 1 }),
            item('q-bd-b', 'Bound B', 'Bound Artist', 'Song B', { rotation: 2 }),
            item('q-bd-c', 'Bound C', 'Bound Artist', 'Song C', { rotation: 2 })],
        sung: [], currentRotation: 1
    });
    p = await getPlayer();
    assert.deepEqual(rots(p.data.queue), [1, 1, 2], 'the stale sync did not undo the pull-up either');

    await resetShow();
    const d = item('q-bt-a', 'DragBound A', 'DragBound Artist', 'Song A');
    const e = item('q-bt-b', 'DragBound B', 'DragBound Artist', 'Song B');
    const f = item('q-bt-c', 'DragBound C', 'DragBound Artist', 'Song C');
    await seedQueue([d, e, f], 1);
    r = await postCommand({ type: 'queue-move-boundary-to', index: 1 });
    assert.equal(r.status, 200, 'boundary-to accepted: ' + JSON.stringify(r.data));
    p = await getPlayer();
    assert.deepEqual(rots(p.data.queue), [1, 2, 2], 'songs at and below the drop position moved to the next rotation at once');
    await postSync({ queue: [d, e, f], sung: [], currentRotation: 1 });
    p = await getPlayer();
    assert.deepEqual(rots(p.data.queue), [1, 2, 2], 'the stale sync did not revert the divider drag');
});

test('offline pause-singer toggles the shared queue item, and a stale sync cannot unpause it', async () => {
    await resetShow();
    const a = item('q-ps-a', 'Pauser', 'Pause Artist', 'Pause Song');
    await seedQueue([a]);
    let r = await postCommand({ type: 'pause-singer', queueId: 'q-ps-a', paused: true });
    assert.equal(r.status, 200, 'pause-singer accepted: ' + JSON.stringify(r.data));
    let p = await getPlayer();
    assert.equal(p.data.queue[0].paused, true, 'the singer is paused in the shared queue at once');
    await postSync({ queue: [a], sung: [], currentRotation: 1 });
    p = await getPlayer();
    assert.equal(p.data.queue[0].paused, true, 'the stale sync (paused: false) did not unpause them');
    await ackCommand('pause-singer', 'q-ps-a');
    r = await postCommand({ type: 'pause-singer', queueId: 'q-ps-a', paused: false });
    assert.equal(r.status, 200);
    p = await getPlayer();
    assert.equal(p.data.queue[0].paused, false, 'unpausing lands at once too');
});

test('offline queue-edit rewrites the shared queue item and leaves history as the player leaves it', async () => {
    await resetShow();
    const a = item('q-ed-a', 'Edith', 'Old Artist', 'Old Title', { trackId: 'lyrx:700', initials: 'E' });
    await seedAttached(a);
    await seedQueue([a]);
    assert.ok(await historySong('Edith', 'Old Artist', 'Old Title'), 'the attach entry exists');
    const r = await postCommand({ type: 'queue-edit', queueId: 'q-ed-a', singer: 'Edith Piaf', artist: 'New Artist', title: 'New Title', pitch: 2 });
    assert.equal(r.status, 200, 'queue-edit accepted: ' + JSON.stringify(r.data));
    let p = await getPlayer();
    const got = p.data.queue.find(q => q.queueId === 'q-ed-a');
    assert.equal(got.singer, 'Edith Piaf', 'the singer edit is in the shared queue at once');
    assert.equal(got.artist, 'New Artist');
    assert.equal(got.title, 'New Title');
    assert.equal(got.pitch, 2, 'the pitch edit lands too');
    assert.equal(got.trackId, 'lyrx:700', 'an edit does not change the track');
    // The player's edit handler sends no history event, so
    // the attach entry keeps the attach-time song: parity.
    const before = await historySong('Edith', 'Old Artist', 'Old Title');
    assert.ok(before && before.totalCount === 1, 'the history entry is untouched by an edit, as in the player');
    await postSync({ queue: [a], sung: [], currentRotation: 1 });
    p = await getPlayer();
    const kept = p.data.queue.find(q => q.queueId === 'q-ed-a');
    assert.equal(kept.singer, 'Edith Piaf', 'the stale sync did not revert the edit');
    assert.equal(kept.artist, 'New Artist');
    assert.equal(kept.pitch, 2);
});

test('offline queue-change-file swaps the track in the shared queue and settles history exactly once', async () => {
    await resetShow();
    const a = item('q-cf-a', 'Carla', 'Orig Artist', 'Orig Title', { trackId: 'lyrx:100', initials: 'C' });
    await seedAttached({ ...a, filePath: 'D:/tracks/orig.zip' });
    await seedQueue([a]);
    let pick = await rememberedPick('Carla', 'C', 'Orig Artist', 'Orig Title');
    assert.equal(pick.found, true, 'the remembered pick exists before the change');
    assert.equal(pick.trackId, 'lyrx:100');

    const r = await postCommand({ type: 'queue-change-file', queueId: 'q-cf-a', trackId: 'lyrx:555', artist: 'Picked Artist', title: 'Picked Title', kind: 'cdg' });
    assert.equal(r.status, 200, 'queue-change-file accepted: ' + JSON.stringify(r.data));
    let p = await getPlayer();
    const got = p.data.queue.find(q => q.queueId === 'q-cf-a');
    assert.equal(got.trackId, 'lyrx:555', 'the shared queue item carries the new track at once');
    assert.equal(got.artist, 'Picked Artist');
    assert.equal(got.title, 'Picked Title');
    assert.equal(got.singer, 'Carla', 'the singer is kept');
    const moved = await historySong('Carla', 'Picked Artist', 'Picked Title');
    assert.ok(moved && moved.totalCount === 1, 'the history entry followed the pick at command time, exactly one entry');
    assert.equal(await historySong('Carla', 'Orig Artist', 'Orig Title'), undefined, 'the entry no longer sits under the old song');
    pick = await rememberedPick('Carla', 'C', 'Picked Artist', 'Picked Title');
    assert.equal(pick.found, true);
    assert.equal(pick.trackId, 'lyrx:555', 'the remembered pick now returns the new track');
    assert.equal(pick.filePath || '', '', 'the old file path is not paired with the new track (the command carries no path)');

    // A stale sync carrying the pre-change item cannot swap
    // the old track back.
    await postSync({ queue: [a], sung: [], currentRotation: 1 });
    p = await getPlayer();
    const kept = p.data.queue.find(q => q.queueId === 'q-cf-a');
    assert.equal(kept.trackId, 'lyrx:555', 'the stale sync did not revert the file change');
    assert.equal(kept.artist, 'Picked Artist');

    // The returning player applies the command and sends its
    // own track-changed event for the same pick: the upsert
    // rewrites the same values on the same entry, so the
    // update still stands at exactly one entry, now with the
    // new track's real file path restored.
    const ev = await historyEvent({
        type: 'track-changed', queueId: 'q-cf-a', name: 'Carla', initials: 'C',
        artist: 'Picked Artist', title: 'Picked Title', pitch: 0, singers: 1,
        trackId: 'lyrx:555', filePath: 'D:/tracks/picked.zip'
    });
    assert.equal(ev.status, 200, 'track-changed event: ' + JSON.stringify(ev.data));
    const after = await historySong('Carla', 'Picked Artist', 'Picked Title');
    assert.ok(after && after.totalCount === 1, 'the player-reported change landed as a no-op: still exactly one entry');
    pick = await rememberedPick('Carla', 'C', 'Picked Artist', 'Picked Title');
    assert.equal(pick.trackId, 'lyrx:555');
    assert.equal(pick.filePath, 'D:/tracks/picked.zip', 'the player event restored the new track path');
});

test('offline rotation-next advances the shared rotation, and a stale sync cannot roll it back', async () => {
    await resetShow();
    const a = item('q-rn-a', 'Next A', 'Next Artist', 'Song A', { rotation: 1 });
    const b = item('q-rn-b', 'Next B', 'Next Artist', 'Song B', { rotation: 1 });
    const c = item('q-rn-c', 'Next C', 'Next Artist', 'Song C', { rotation: 2 });
    await seedQueue([a, b, c], 1);
    const r = await postCommand({ type: 'rotation-next' });
    assert.equal(r.status, 200, 'rotation-next accepted: ' + JSON.stringify(r.data));
    let p = await getPlayer();
    assert.equal(p.data.currentRotation, 2, 'the shared rotation advanced at once');
    assert.deepEqual(rots(p.data.queue), [2, 2, 2], 'the current rotation singers moved up, as rotationNext does');
    await postSync({ queue: [a, b, c], sung: [], currentRotation: 1 });
    p = await getPlayer();
    assert.equal(p.data.currentRotation, 2, 'the stale sync did not roll the rotation back');
    assert.deepEqual(rots(p.data.queue), [2, 2, 2], 'nor the per-item rotations');
    await ackCommand('rotation-next');
    await postSync({
        queue: [item('q-rn-a', 'Next A', 'Next Artist', 'Song A', { rotation: 2 }),
            item('q-rn-b', 'Next B', 'Next Artist', 'Song B', { rotation: 2 }),
            item('q-rn-c', 'Next C', 'Next Artist', 'Song C', { rotation: 2 })],
        sung: [], currentRotation: 2
    });
    p = await getPlayer();
    assert.equal(p.data.currentRotation, 2, 'the converged sync agrees');
    assert.deepEqual(rots(p.data.queue), [2, 2, 2]);
});

test('offline rotation-add splits the last singer in the shared queue, and is a no-op when a next rotation exists', async () => {
    await resetShow();
    const a = item('q-ra-a', 'Add A', 'Add Artist', 'Song A');
    const b = item('q-ra-b', 'Add B', 'Add Artist', 'Song B');
    const c = item('q-ra-c', 'Add C', 'Add Artist', 'Song C');
    await seedQueue([a, b, c], 1);
    const r = await postCommand({ type: 'rotation-add' });
    assert.equal(r.status, 200, 'rotation-add accepted: ' + JSON.stringify(r.data));
    let p = await getPlayer();
    assert.deepEqual(rots(p.data.queue), [1, 1, 2], 'the last singer split into a new next rotation at once');
    assert.equal(p.data.currentRotation, 1, 'the current rotation did not advance');
    await postSync({ queue: [a, b, c], sung: [], currentRotation: 1 });
    p = await getPlayer();
    assert.deepEqual(rots(p.data.queue), [1, 1, 2], 'the stale sync did not revert the split');

    await resetShow();
    const x = item('q-rb-a', 'AddTwo A', 'AddTwo Artist', 'Song A', { rotation: 1 });
    const y = item('q-rb-b', 'AddTwo B', 'AddTwo Artist', 'Song B', { rotation: 2 });
    await seedQueue([x, y], 1);
    const r2 = await postCommand({ type: 'rotation-add' });
    assert.equal(r2.status, 200);
    p = await getPlayer();
    assert.deepEqual(rots(p.data.queue), [1, 2], 'with a next rotation already waiting, the mirror does what the player does: nothing');
});

test('playback commands stay command-only and never touch the shared queue', async () => {
    await resetShow();
    const a = item('q-pb-a', 'Player', 'Play Artist', 'Play Song');
    await seedQueue([a]);
    let r = await postCommand({ type: 'next' });
    assert.equal(r.status, 200, 'next accepted: ' + JSON.stringify(r.data));
    r = await postCommand({ type: 'set-pitch', semitones: 2 });
    assert.equal(r.status, 200, 'set-pitch accepted: ' + JSON.stringify(r.data));
    const p = await getPlayer();
    assert.deepEqual(ids(p.data.queue), ['q-pb-a'], 'the queue is untouched by playback commands');
    assert.equal(p.data.queue[0].pitch, 0, 'the queued item pitch is untouched');
    assert.equal(p.data.pitch, 0, 'the shared pitch is untouched until a player applies and syncs');
    assert.equal((p.data.pendingCommands || []).filter(cmd => cmd.type === 'next' || cmd.type === 'set-pitch').length, 2, 'both commands simply wait for the player');
});
