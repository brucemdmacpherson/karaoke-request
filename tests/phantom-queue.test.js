// v3.9.42: phantom queue entry. Bruce's report on v3.9.41: a song
// added from his song history said "added to queue" but never
// showed on the dashboard or the player; adding the same song
// through the singer platform said it was already in the queue;
// and he could not clear it.
//
// Root cause: POST /api/queue/add-from-history pushed straight
// into the host's local st.queue, but with the browser player on
// the dashboard renders only the player mirror and the player
// only ever pulls pending requests, so the entry was in no
// visible queue. The singer duplicate guard counted st.queue,
// so it (correctly, from its side) said the song was queued.
// And every dashboard remove/clear path in mirror mode sends
// player commands at the player queue, so nothing could reach
// the entry in st.queue.
//
// The fix (v3.9.42): with the player on, add-from-history routes
// the song to the player instead of the local queue, reusing
// the remembered pick when there is one; orphans already in
// the local queue are listed by GET /api/queue and can be sent
// to the player or removed.
//
// PR 1 of the queue redesign (direct insert): the routing is
// no longer a pending list + accept-request command. The song
// writes straight into the shared player queue file at
// submission, with the remembered pick silently attached; the
// assertions below follow that model (visible in the player
// queue at once, no pending entry, no accept command). That
// is still the model for HOST adds like this one; singer
// submissions went back to waiting in the New Requests pen
// (Dec 6, 2026), which the duplicate/re-add test below now
// asserts.
//
// v3.9.50 correction: there is NO separate dashboard section
// for those local-queue entries. fetchQueue() in admin.html
// merges them into Tonight's Rotation itself (flagged
// localOrphan, in the current rotation), each row carrying
// Send to player and Remove controls. One queue display only.
//
// These tests boot a throwaway copy of the server (same pattern
// as the consolidated harness) and drive the exact report:
// add from history -> visible in the player queue -> singer
// duplicate agrees -> removable -> re-addable.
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
let base;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let LIVE = null;
let serverProc = null;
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

test.before(async () => {
    LIVE = await fsp.mkdtemp(path.join(os.tmpdir(), 'phantom-queue-live-'));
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
        if (listening) {
            base = 'http://127.0.0.1:' + listening[1];
            break;
        }
        if (serverProc.exitCode !== null || i === 49) assert.fail('live server did not start:\n' + out.slice(-2000));
        await sleep(200);
    }
    let r = await api('POST', '/api/setup/owner', { body: { username: 'owner', displayName: 'Owner', password: 'eight888' } });
    assert.equal(r.status, 200, 'owner setup: ' + JSON.stringify(r.data));
    ownerToken = r.data.token;
    r = await api('POST', '/api/setup/venue', { token: ownerToken, body: { name: 'Village Idiot' } });
    assert.equal(r.status, 200, 'venue setup: ' + JSON.stringify(r.data));
    venueId = r.data.venue.id;
    venueCode = r.data.venue.code;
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

const venuePath = (suffix) => `/api/admin/venues/${encodeURIComponent(venueId)}/${suffix}`;
const playerPath = () => venuePath('player');
const inboxPath = () => venuePath('player-inbox');
const historySong = { name: 'Dave Allen', initials: 'DA', artist: 'ABBA', title: 'Dancing Queen', pitch: '0', singers: 1 };

test('add from history with the player on reaches the player, not the local queue', async () => {
    // Turn the browser player on (a player sync does that) and
    // seed Dave's history with the file he sang last time, so
    // the remembered pick exists.
    let r = await api('POST', venuePath('player-sync'), { token: ownerToken, body: { queue: [] } });
    assert.equal(r.status, 200, 'player sync turns the player on: ' + JSON.stringify(r.data));
    assert.equal(r.data.browserPlayer, true);
    r = await api('POST', venuePath('player-sync'), {
        token: ownerToken,
        body: {
            queue: [],
            sung: [{ queueId: 'q-seed', singer: 'Dave Allen', artist: 'ABBA', title: 'Dancing Queen', pitch: 0, trackId: 'lyrx:6' }],
        },
    });
    assert.equal(r.status, 200, 'seed player sync: ' + JSON.stringify(r.data));
    // History is attach-based now: the sync's sung list no longer
    // records it, so Dave's history entry (the remembered pick's
    // source) is seeded with the player's attach event instead.
    r = await api('POST', venuePath('player-history'), {
        token: ownerToken,
        body: { type: 'attach', queueId: 'q-seed', name: 'Dave Allen', initials: 'DA', artist: 'ABBA', title: 'Dancing Queen', pitch: 0, trackId: 'lyrx:6' },
    });
    assert.equal(r.status, 200, 'seed attach history: ' + JSON.stringify(r.data));
    assert.equal(r.data.recorded, true, 'attach recorded: ' + JSON.stringify(r.data));
    r = await api('GET', `/api/admin/venues/${encodeURIComponent(venueId)}/remembered-pick?name=Dave%20Allen&initials=DA&artist=ABBA&title=Dancing%20Queen`, { token: ownerToken });
    assert.equal(r.status, 200);
    assert.equal(r.data.found, true, 'remembered pick found: ' + JSON.stringify(r.data));
    assert.equal(r.data.trackId, 'lyrx:6');

    // The exact report, step 1: add the song from history.
    r = await api('POST', '/api/queue/add-from-history', { token: ownerToken, body: { ...historySong } });
    assert.equal(r.status, 200, 'add from history succeeds: ' + JSON.stringify(r.data));
    assert.equal(r.data.via, 'player', 'with the player on the song goes via the player: ' + JSON.stringify(r.data));
    assert.equal(r.data.needsPick, false, 'the remembered pick supplies the track: ' + JSON.stringify(r.data));
    assert.ok(r.data.queueId, 'the shared-queue row id comes back');
    const addedQueueId = r.data.queueId;

    // No phantom: the local queue must NOT hold it.
    r = await api('GET', '/api/queue', { token: ownerToken });
    assert.equal(r.status, 200);
    assert.ok(!r.data.some((q) => q.title === 'Dancing Queen'), 'local queue has no phantom entry: ' + JSON.stringify(r.data));

    // It IS in the shared player queue at once, with the
    // remembered track attached, and there is no pending entry
    // and no accept-request command for it.
    r = await api('GET', playerPath(), { token: ownerToken });
    assert.equal(r.status, 200);
    const row = (r.data.queue || []).find((q) => q.title === 'Dancing Queen' && q.singer === 'Dave Allen');
    assert.ok(row, 'player queue (dashboard mirror) shows the song at once: ' + JSON.stringify(r.data.queue));
    assert.equal(row.trackId, 'lyrx:6', 'the row carries the remembered track');
    assert.equal(row.queueId, addedQueueId, 'the row in the file is the row the insert returned');
    r = await api('GET', inboxPath(), { token: ownerToken });
    assert.equal(r.status, 200);
    assert.ok(!(r.data.requests || []).some((x) => x.title === 'Dancing Queen'), 'nothing waits in a pending list');
    assert.ok(!(r.data.commands || []).some((c) => c.type === 'accept-request'), 'no accept-request command was queued');
});

test('the singer duplicate check agrees with the visible queue, and the song can be removed and re-added', async () => {
    // The song is in the player queue now, so the singer page
    // must say so, and that statement must be TRUE (it is
    // visible in the dashboard mirror and the player).
    let r = await api('POST', '/api/request', {
        body: { name: 'Dave Allen', initials: 'DA', singers: 1, pitch: 0, artist: 'ABBA', title: 'Dancing Queen', venueId, code: venueCode },
    });
    assert.equal(r.status, 400, 'duplicate singer request is refused: ' + JSON.stringify(r.data));
    assert.match(r.data.error, /already have that song in the queue/);
    // The guard is not blanket-blocking: a different song works.
    r = await api('POST', '/api/request', {
        body: { name: 'Dave Allen', initials: 'DA', singers: 1, pitch: 0, artist: 'ABBA', title: 'Mamma Mia', venueId, code: venueCode },
    });
    assert.equal(r.status, 200, 'a different song is accepted: ' + JSON.stringify(r.data));
    // The host-side duplicate guard agrees too.
    r = await api('POST', '/api/queue/add-from-history', { token: ownerToken, body: { ...historySong } });
    assert.equal(r.status, 400, 'add from history refuses the duplicate: ' + JSON.stringify(r.data));
    assert.match(r.data.error, /already has that song in the queue/);

    // Remove it the way the dashboard does in mirror mode
    // (queue-remove player command, applied to the shared file
    // at command time), and the song is gone everywhere and
    // re-addable.
    r = await api('GET', playerPath(), { token: ownerToken });
    const dq = (r.data.queue || []).find((q) => q.title === 'Dancing Queen');
    assert.ok(dq, 'the song is in the shared queue before removal');
    r = await api('POST', venuePath('player-command'), { token: ownerToken, body: { type: 'queue-remove', queueId: dq.queueId } });
    assert.equal(r.status, 200, 'dashboard remove queues the command: ' + JSON.stringify(r.data));
    r = await api('GET', playerPath(), { token: ownerToken });
    assert.ok(!(r.data.queue || []).some((q) => q.title === 'Dancing Queen'), 'player queue no longer has it');
    r = await api('POST', '/api/request', {
        body: { name: 'Dave Allen', initials: 'DA', singers: 1, pitch: 0, artist: 'ABBA', title: 'Dancing Queen', venueId, code: venueCode },
    });
    assert.equal(r.status, 200, 're-adding after removal works: ' + JSON.stringify(r.data));
    assert.equal(r.data.status, 'pending', 'the re-add waits in New Requests (the holding pen is back): ' + JSON.stringify(r.data));
    // Clean up the re-added request and the other singer
    // request so later tests start clean (both wait in the
    // pen now, not the queue).
    r = await api('GET', playerPath(), { token: ownerToken });
    for (const q of (r.data.queue || []).filter((x) => x.singer === 'Dave Allen')) {
        await api('POST', venuePath('player-command'), { token: ownerToken, body: { type: 'queue-remove', queueId: q.queueId } });
    }
    for (const x of (r.data.pendingRequests || []).filter((x) => x.name === 'Dave Allen')) {
        await api('POST', venuePath('pending/' + encodeURIComponent(x.id) + '/dismiss'), { token: ownerToken, body: {} });
    }
});

test('add from history with no remembered pick lands in the player queue unattached, not in a hidden list', async () => {
    // Erin never sang this song: no remembered pick, no track.
    let r = await api('POST', '/api/queue/add-from-history', {
        token: ownerToken,
        body: { name: 'Erin', initials: 'E', artist: 'ABBA', title: 'Waterloo', pitch: '0', singers: 1 },
    });
    assert.equal(r.status, 200, 'add from history succeeds: ' + JSON.stringify(r.data));
    assert.equal(r.data.via, 'player');
    assert.equal(r.data.needsPick, true, 'no version attached yet: ' + JSON.stringify(r.data));
    r = await api('GET', '/api/queue', { token: ownerToken });
    assert.ok(!r.data.some((q) => q.title === 'Waterloo'), 'no phantom in the local queue');
    r = await api('GET', playerPath(), { token: ownerToken });
    const row = (r.data.queue || []).find((q) => q.title === 'Waterloo');
    assert.ok(row, 'the song is visible in the shared player queue: ' + JSON.stringify(r.data.queue));
    assert.equal(row.trackId, null, 'the row is unattached (trackId null)');
    r = await api('GET', inboxPath(), { token: ownerToken });
    assert.ok(!(r.data.requests || []).some((x) => x.title === 'Waterloo'), 'nothing waits in a pending list');
    // The host can clear it from the queue.
    r = await api('POST', venuePath('player-command'), { token: ownerToken, body: { type: 'queue-remove', queueId: row.queueId } });
    assert.equal(r.status, 200, 'remove works: ' + JSON.stringify(r.data));
    r = await api('GET', playerPath(), { token: ownerToken });
    assert.ok(!(r.data.queue || []).some((q) => q.title === 'Waterloo'), 'removed from the player queue');
});

test('the dashboard has no separate orphan section: local entries merge into Tonight\'s Rotation', async () => {
    const adminHtml = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
    assert.ok(!adminHtml.includes('Queued on the server, not in the player'),
        'admin.html must not contain the separate orphan section heading');
    assert.ok(!adminHtml.includes('orphanQueueHtml'),
        'admin.html must not render a separate orphan section');
    // The single-list merge: fetchQueue appends local-queue
    // entries to the player-mirror queue, flagged localOrphan
    // and placed in the current rotation.
    assert.ok(adminHtml.includes('queue = queue.concat(localOrphanQueue.map'),
        'fetchQueue merges the local queue into the rotation list data');
    assert.ok(adminHtml.includes('localOrphan: true'),
        'merged entries are flagged localOrphan');
    assert.ok(adminHtml.includes('rotation: currentRotation'),
        'merged entries sit in the current rotation of Tonight\'s Rotation');
    // The in-rotation row carries both working controls.
    assert.ok(adminHtml.includes('sendLocalQueueToPlayer(${rowId})'),
        'merged row has a Send to player control');
    assert.ok(adminHtml.includes('removeLocalQueueItem(${rowId})'),
        'merged row has a Remove control');
    assert.ok(adminHtml.includes('NOT IN PLAYER YET'),
        'merged rows are visually distinguishable');
});

test('a pre-existing local-queue entry is part of the single Tonight\'s Rotation list data and can be sent to the player or removed', async () => {
    // Build an orphan the old way: player off, add from history
    // (local path), player back on. fetchQueue reads
    // GET /api/queue and merges exactly these entries into
    // Tonight's Rotation (see the static test above).
    let r = await api('POST', venuePath('player-disable'), { token: ownerToken, body: {} });
    assert.equal(r.status, 200);
    r = await api('POST', '/api/queue/add-from-history', {
        token: ownerToken,
        body: { name: 'Frank', initials: 'F', artist: 'ABBA', title: 'Fernando', pitch: '0', singers: 1 },
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.via, 'local', 'player off: local add: ' + JSON.stringify(r.data));
    r = await api('POST', venuePath('player-sync'), { token: ownerToken, body: { queue: [] } });
    assert.equal(r.data.browserPlayer, true, 'player back on');
    r = await api('GET', playerPath(), { token: ownerToken });
    assert.ok(!(r.data.queue || []).some((q) => q.title === 'Fernando'), 'player queue does not show the orphan');
    r = await api('GET', '/api/queue', { token: ownerToken });
    const orphan = (r.data || []).find((q) => q.title === 'Fernando');
    assert.ok(orphan, 'GET /api/queue lists the entry fetchQueue merges into Tonight\'s Rotation: ' + JSON.stringify(r.data));

    // Send it to the player: it leaves the local queue and
    // direct-inserts into the shared player queue with the
    // picked track attached.
    r = await api('POST', `/api/queue/${orphan.id}/send-to-player`, { token: ownerToken, body: { trackId: 'lyrx:9' } });
    assert.equal(r.status, 200, 'send to player succeeds: ' + JSON.stringify(r.data));
    assert.ok(r.data.queueId, 'the shared-queue row id comes back');
    assert.equal(r.data.needsPick, false);
    r = await api('GET', '/api/queue', { token: ownerToken });
    assert.ok(!r.data.some((q) => q.title === 'Fernando'), 'orphan left the local queue');
    r = await api('GET', playerPath(), { token: ownerToken });
    const sent = (r.data.queue || []).find((q) => q.title === 'Fernando');
    assert.ok(sent, 'orphan is in the shared player queue: ' + JSON.stringify(r.data.queue));
    assert.equal(sent.trackId, 'lyrx:9');
    r = await api('GET', inboxPath(), { token: ownerToken });
    assert.ok(!(r.data.requests || []).some((x) => x.title === 'Fernando'), 'nothing waits in a pending list');
    assert.ok(!(r.data.commands || []).some((c) => c.type === 'accept-request'), 'no accept-request command was queued');

    // A second orphan can be cleared outright.
    r = await api('POST', venuePath('player-disable'), { token: ownerToken, body: {} });
    assert.equal(r.status, 200);
    r = await api('POST', '/api/queue/add-from-history', {
        token: ownerToken,
        body: { name: 'Gina', initials: 'G', artist: 'ABBA', title: 'Gimme! Gimme! Gimme!', pitch: '0', singers: 1 },
    });
    assert.equal(r.status, 200);
    r = await api('POST', venuePath('player-sync'), { token: ownerToken, body: { queue: [] } });
    assert.equal(r.data.browserPlayer, true);
    r = await api('GET', '/api/queue', { token: ownerToken });
    const orphan2 = (r.data || []).find((q) => q.title === 'Gimme! Gimme! Gimme!');
    assert.ok(orphan2, 'second orphan listed');
    r = await api('POST', `/api/queue/${orphan2.id}/remove`, { token: ownerToken });
    assert.equal(r.status, 200, 'local remove clears the orphan: ' + JSON.stringify(r.data));
    r = await api('GET', '/api/queue', { token: ownerToken });
    assert.ok(!r.data.some((q) => q.title === 'Gimme! Gimme! Gimme!'), 'orphan gone from the local queue');
    // And the sent-to-player row can be removed from the queue too.
    r = await api('POST', venuePath('player-command'), { token: ownerToken, body: { type: 'queue-remove', queueId: sent.queueId } });
    assert.equal(r.status, 200);
});

test('player status notices new songbooks and library backups after earlier polls', async () => {
    const token = ownerToken;
    const before = await api('GET', playerPath(), { token });
    assert.equal(before.data.songbookSet, false);
    assert.equal(before.data.backupCount, 0);

    const songbook = venuePath('songbook');
    const csv = 'Artist,Title\n' + Array.from({ length: 105 }, (_, i) => 'Céline,Song ' + i).join('\n');
    const uploaded = await api('POST', songbook, { token, body: { csv } });
    assert.equal(uploaded.status, 200);
    const inbox = await api('GET', inboxPath(), { token });
    assert.equal(inbox.data.songbookCount, 105);
    const search = await api('GET', '/api/songs?code=' + encodeURIComponent(venueCode) + '&q=celine%20song');
    // Dec 7, 2026 unification: the upload replaced the ONE
    // shared songbook, so the book itself answers singer search.
    assert.equal(search.data.source, 'songbook');
    assert.equal(search.data.total, 105);
    assert.equal(search.data.items.length, 100);
    assert.equal(search.data.items[0].title, 'Song 0');

    for (const count of [1, 2]) {
        const backup = await api('POST', venuePath('player-backup'), {
            token, body: { chunk: 0, totalChunks: 1, libraryVersion: count, library: Array.from({ length: count }, (_, id) => ({ id, title: 'Test' })) }
        });
        assert.equal(backup.status, 200);
        const panel = await api('GET', playerPath(), { token });
        assert.equal(panel.data.backupCount, count);
        assert.equal(panel.data.songbookSet, true);
    }
    assert.equal((await api('POST', songbook + '/clear', { token, body: {} })).status, 200);
    assert.equal((await api('GET', inboxPath(), { token })).data.songbookSet, false);
});
