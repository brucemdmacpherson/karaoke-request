// New Requests holding pen (restored Dec 6, 2026, reversing
// the v3.9.64 direct-insert redesign after live use): a fresh
// singer request NEVER enters a queue at submission. The one
// exemption is a verified history re-request (Sing Again with
// the remembered track), which Bruce exempted the same day:
// it inserts directly, and the tests below pin both the
// bypass and the verification that keeps fresh picks parked.
// For a player
// venue it parks in the venue's pendingRequests, inside the
// shared player-state file, so it survives with no dashboard
// or player open; the server's silent auto-attach runs only
// to store a suggestion for the host. The dashboard Accept
// (with the host's picked track, or the stored suggestion)
// is the only way in: it inserts into Tonight's Queue in
// placed order and records the history entry at attach. A
// Reject removes the request for good. An unaccepted request
// is not a queued item, so it earns no history entry. For a
// player-off venue the pen is the local inbox, as before.
//
// These tests boot a throwaway copy of the server (same
// pattern as direct-insert.test.js) and drive the real HTTP
// endpoints, reading the shared state file off disk where the
// file itself is the assertion. Run with: npm test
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

const venuePath = (suffix) => `/api/admin/venues/${encodeURIComponent(venueId)}/${suffix}`;
const stateFile = () => path.join(LIVE, 'players', String(venueId), 'player-state.json');
const readStateFile = () => JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
const pendingEntry = (title, singer) => (readStateFile().pendingRequests || []).find(r => r.title === title && (!singer || r.name === singer));
const queueRow = (title, singer) => (readStateFile().queue || []).find(q => q.title === title && (!singer || q.singer === singer));
const request = (body) => api('POST', '/api/request', { body: { venueId, code: venueCode, singers: 1, pitch: 0, ...body } });

async function historySong(name, artist, title) {
    const r = await api('GET', '/api/history', { token: ownerToken });
    assert.equal(r.status, 200, 'history list: ' + JSON.stringify(r.data));
    const singer = (r.data || []).find(s => s.name === name);
    if (!singer) return undefined;
    return (singer.songs || []).find(s => s.artist === artist && s.title === title);
}

test.before(async () => {
    LIVE = await fsp.mkdtemp(path.join(os.tmpdir(), 'new-requests-pen-live-'));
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
    // Turn the browser player on for the venue.
    r = await api('POST', venuePath('player-sync'), { token: ownerToken, body: { queue: [] } });
    assert.equal(r.status, 200, 'player sync: ' + JSON.stringify(r.data));
    assert.equal(r.data.browserPlayer, true);
    // Seed the server library file: one unique song, and one
    // song with two playable versions (no unique match).
    r = await api('POST', venuePath('player-backup'), {
        token: ownerToken,
        body: {
            chunk: 0, totalChunks: 1, libraryVersion: 1,
            library: [
                { id: 'lib:unique', artist: 'Unique Artist', title: 'Unique Song', kind: 'cdg', lyrxPath: '/music/unique.zip', durationMs: 1000 },
                { id: 'lib:dup1', artist: 'Dup Artist', title: 'Dup Song', kind: 'cdg', lyrxPath: '/music/dup1.zip', durationMs: 1000 },
                { id: 'lib:dup2', artist: 'Dup Artist', title: 'Dup Song', kind: 'cdg', lyrxPath: '/music/dup2.zip', durationMs: 1000 }
            ]
        }
    });
    assert.equal(r.status, 200, 'library backup seed: ' + JSON.stringify(r.data));
    assert.equal(r.data.count, 3);
});

test.after(async () => {
    if (serverProc && serverProc.exitCode === null) {
        serverProc.kill('SIGTERM');
        await new Promise((r) => { serverProc.on('exit', r); setTimeout(r, 3000); });
        if (serverProc.exitCode === null) serverProc.kill('SIGKILL');
    }
    if (LIVE) await fsp.rm(LIVE, { recursive: true, force: true }).catch(() => {});
});

test('a request parks in the pen in the shared file, not the queue, with a stored suggestion and no history', async () => {
    const r = await request({ name: 'Pen Singer', initials: 'PS', artist: 'Unique Artist', title: 'Unique Song' });
    assert.equal(r.status, 200, 'request: ' + JSON.stringify(r.data));
    assert.equal(r.data.status, 'pending', 'the singer is told the request is waiting, not queued');
    assert.equal(r.data.via, 'player');
    assert.ok(r.data.requestId, 'the pen entry id comes back');
    const entry = pendingEntry('Unique Song', 'Pen Singer');
    assert.ok(entry, 'the entry is in player-state.json at submission: ' + JSON.stringify(readStateFile().pendingRequests));
    assert.equal(entry.id, r.data.requestId);
    assert.equal(entry.initials, 'PS');
    assert.equal(entry.suggestedTrackId, 'lib:unique', 'the unique library match is stored as the suggestion only');
    assert.ok(!queueRow('Unique Song', 'Pen Singer'), 'nothing entered Tonight\'s Queue');
    // The dashboard read (GET /player) and the player's own
    // inbox poll both carry the waiting request: the pen is
    // the shared state, read by both clients.
    const panel = await api('GET', venuePath('player'), { token: ownerToken });
    assert.ok((panel.data.pendingRequests || []).some(x => x.id === r.data.requestId), 'GET /player shows the pen');
    assert.ok(!(panel.data.queue || []).some(q => q.title === 'Unique Song'), 'GET /player queue has no such row');
    const inbox = await api('GET', venuePath('player-inbox'), { token: ownerToken });
    assert.ok((inbox.data.requests || []).some(x => x.id === r.data.requestId), 'the player poll carries the pen entry');
    const song = await historySong('Pen Singer', 'Unique Artist', 'Unique Song');
    assert.equal(song, undefined, 'an unaccepted request records no history entry');
});

test('the singer catalog pick is stored on the entry; a multi-version song stores no suggestion', async () => {
    let r = await request({ name: 'Cat Singer', initials: 'CS', artist: 'Catalog Artist', title: 'Catalog Song', trackId: 'sb:123' });
    assert.equal(r.status, 200, 'request: ' + JSON.stringify(r.data));
    const cat = pendingEntry('Catalog Song', 'Cat Singer');
    assert.ok(cat);
    assert.equal(cat.trackId, 'sb:123', 'the singer\'s own catalog pick rides the entry');
    r = await request({ name: 'Dup Singer', initials: 'DS', artist: 'Dup Artist', title: 'Dup Song' });
    assert.equal(r.status, 200);
    const dup = pendingEntry('Dup Song', 'Dup Singer');
    assert.ok(dup);
    assert.equal(dup.suggestedTrackId, undefined, 'two playable versions is not a unique match, so no suggestion');
    assert.ok(!queueRow('Dup Song', 'Dup Singer'), 'still nothing in the queue');
});

test('cap and duplicate are enforced at submission counting the pen', async () => {
    // Duplicate: Pen Singer's Unique Song is already waiting.
    let r = await request({ name: 'Pen Singer', initials: 'PS', artist: 'Unique Artist', title: 'Unique Song' });
    assert.equal(r.status, 400, 'duplicate refused: ' + JSON.stringify(r.data));
    assert.match(r.data.error, /already have that song in the queue/);
    // Cap: five waiting songs land, the sixth is refused, and
    // none of them is in the queue.
    for (let i = 1; i <= 5; i++) {
        r = await request({ name: 'Cap Singer', initials: 'CP', artist: 'Cap Artist', title: 'Cap Song ' + i });
        assert.equal(r.status, 200, 'song ' + i + ' parks: ' + JSON.stringify(r.data));
    }
    assert.equal((readStateFile().pendingRequests || []).filter(x => x.name === 'Cap Singer').length, 5);
    assert.equal((readStateFile().queue || []).filter(q => q.singer === 'Cap Singer').length, 0, 'the cap singer has nothing in the queue');
    r = await request({ name: 'Cap Singer', initials: 'CP', artist: 'Cap Artist', title: 'Cap Song 6' });
    assert.equal(r.status, 400, 'the sixth is refused: ' + JSON.stringify(r.data));
    assert.match(r.data.error, /cap reached/i);
    assert.ok(!pendingEntry('Cap Song 6', 'Cap Singer'), 'the refused song is not in the pen either');
});

test('accept with the host pick moves the request into the queue in placed order, with history', async () => {
    const entry = pendingEntry('Unique Song', 'Pen Singer');
    assert.ok(entry);
    let r = await api('POST', venuePath('pending/' + encodeURIComponent(entry.id) + '/accept'), {
        token: ownerToken, body: { trackId: 'lib:unique' }
    });
    assert.equal(r.status, 200, 'accept: ' + JSON.stringify(r.data));
    assert.equal(r.data.trackId, 'lib:unique');
    assert.ok(!pendingEntry('Unique Song', 'Pen Singer'), 'the accepted entry left the pen');
    const row = queueRow('Unique Song', 'Pen Singer');
    assert.ok(row, 'the song is in Tonight\'s Queue now');
    assert.equal(row.trackId, 'lib:unique', 'with the host-confirmed track attached');
    assert.equal(row.queueId, r.data.queueId);
    assert.equal(row.rotation, 1);
    const song = await historySong('Pen Singer', 'Unique Artist', 'Unique Song');
    assert.ok(song, 'the history entry was recorded at accept (attach to a queued item)');
    assert.equal(song.totalCount, 1);
    // A second accept of the same id is a 404: the entry is gone.
    r = await api('POST', venuePath('pending/' + encodeURIComponent(entry.id) + '/accept'), {
        token: ownerToken, body: { trackId: 'lib:unique' }
    });
    assert.equal(r.status, 404, 'a consumed entry cannot be accepted twice');
    // Placed order: the same singer's next accepted song goes
    // to the next rotation, like any queue add. (Accepted with
    // no pick and no suggestion here, so it lands unattached
    // under its requested artist/title; the rotation assertion
    // is what this checks.)
    r = await request({ name: 'Pen Singer', initials: 'PS', artist: 'Other Artist', title: 'Other Song' });
    assert.equal(r.status, 200);
    const second = pendingEntry('Other Song', 'Pen Singer');
    assert.equal(second.suggestedTrackId, undefined, 'no library match, so no suggestion');
    r = await api('POST', venuePath('pending/' + encodeURIComponent(second.id) + '/accept'), {
        token: ownerToken, body: {}
    });
    assert.equal(r.status, 200, 'second accept: ' + JSON.stringify(r.data));
    assert.equal(r.data.trackId, null, 'no pick and no suggestion: the row lands unattached for a later host pick');
    assert.equal(queueRow('Other Song', 'Pen Singer').rotation, 2, 'already in the current rotation, so the new song lands in the next one');
});

test('accept with no body pick uses the stored suggestion', async () => {
    const r0 = await request({ name: 'Sugg Singer', initials: 'SS', artist: 'Unique Artist', title: 'Unique Song' });
    assert.equal(r0.status, 200);
    const entry = pendingEntry('Unique Song', 'Sugg Singer');
    assert.equal(entry.suggestedTrackId, 'lib:unique');
    const r = await api('POST', venuePath('pending/' + encodeURIComponent(entry.id) + '/accept'), {
        token: ownerToken, body: {}
    });
    assert.equal(r.status, 200, 'accept: ' + JSON.stringify(r.data));
    assert.equal(r.data.trackId, 'lib:unique', 'the suggestion became the attach');
    assert.equal(queueRow('Unique Song', 'Sugg Singer').trackId, 'lib:unique');
});

test('a history re-request with the remembered track bypasses the pen into the queue', async () => {
    // Seed the singer's history the way a performed song
    // leaves it: an entry carrying the track, and no queue
    // row (the player-history attach event records the entry
    // without queueing anything).
    let r = await api('POST', venuePath('player-history'), {
        token: ownerToken,
        body: { type: 'attach', queueId: 'q-hist-seed', name: 'Hist Singer', initials: 'HS', artist: 'Unique Artist', title: 'Unique Song', pitch: 0, trackId: 'lib:unique' }
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.recorded, true);
    // The public history lookup carries the remembered track
    // back to the singer page, whose Sing Again sends it.
    r = await api('GET', '/api/my-history?name=Hist%20Singer&initials=HS&venueId=' + encodeURIComponent(venueId));
    assert.equal(r.status, 200);
    assert.equal(r.data.found, true, 'my-history: ' + JSON.stringify(r.data));
    const mine = (r.data.songs || []).find(s => s.title === 'Unique Song');
    assert.ok(mine);
    assert.equal(mine.trackId, 'lib:unique', 'the remembered track rides the history listing');
    // The Sing Again submission: straight into Tonight's
    // Queue with the remembered track, no pen stop.
    r = await request({ name: 'Hist Singer', initials: 'HS', artist: 'Unique Artist', title: 'Unique Song', trackId: 'lib:unique', fromHistory: true });
    assert.equal(r.status, 200, 're-request: ' + JSON.stringify(r.data));
    assert.equal(r.data.status, 'queued', 'the singer is told they are in, not waiting');
    assert.equal(r.data.via, 'player');
    assert.equal(r.data.trackId, 'lib:unique');
    assert.ok(!pendingEntry('Unique Song', 'Hist Singer'), 'the re-request never touched the pen');
    const row = queueRow('Unique Song', 'Hist Singer');
    assert.ok(row, 'the song is in Tonight\'s Queue at submission');
    assert.equal(row.trackId, 'lib:unique', 'with the remembered track attached');
    assert.equal(row.queueId, r.data.queueId);
    // A refused history add surfaces the refusal: the same
    // re-request again is a duplicate, answered with an
    // error, and it does NOT quietly park in the pen instead.
    r = await request({ name: 'Hist Singer', initials: 'HS', artist: 'Unique Artist', title: 'Unique Song', trackId: 'lib:unique', fromHistory: true });
    assert.equal(r.status, 400, 'duplicate re-request refused: ' + JSON.stringify(r.data));
    assert.match(r.data.error, /already have that song in the queue/);
    assert.ok(!pendingEntry('Unique Song', 'Hist Singer'), 'the refused re-request is not parked either');
});

test('a history marker that does not check out still parks in the pen', async () => {
    // No history at all: the marker plus a real trackId is
    // not enough, the exemption is verified against the
    // singer's own history.
    let r = await request({ name: 'Forge Singer', initials: 'FS', artist: 'Unique Artist', title: 'Unique Song', trackId: 'lib:unique', fromHistory: true });
    assert.equal(r.status, 200, 'request: ' + JSON.stringify(r.data));
    assert.equal(r.data.status, 'pending', 'an unverifiable history claim parks like a fresh submission');
    assert.ok(pendingEntry('Unique Song', 'Forge Singer'));
    assert.ok(!queueRow('Unique Song', 'Forge Singer'));
    const forged = pendingEntry('Unique Song', 'Forge Singer');
    r = await api('POST', venuePath('pending/' + encodeURIComponent(forged.id) + '/dismiss'), { token: ownerToken, body: {} });
    assert.equal(r.status, 200, 'cleanup dismiss');
    // A remembered pick exists but the submitted track is a
    // DIFFERENT version: also parks (the exemption is for
    // the remembered track, not for any track).
    r = await api('POST', venuePath('player-history'), {
        token: ownerToken,
        body: { type: 'attach', queueId: 'q-hist-seed-2', name: 'Hist Singer', initials: 'HS', artist: 'Dup Artist', title: 'Dup Song', pitch: 0, trackId: 'lib:dup1' }
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.recorded, true);
    r = await request({ name: 'Hist Singer', initials: 'HS', artist: 'Dup Artist', title: 'Dup Song', trackId: 'lib:dup2', fromHistory: true });
    assert.equal(r.status, 200, 'mismatched re-request: ' + JSON.stringify(r.data));
    assert.equal(r.data.status, 'pending', 'a different version than the remembered one parks');
    assert.ok(pendingEntry('Dup Song', 'Hist Singer'));
    assert.ok(!queueRow('Dup Song', 'Hist Singer'));
    const mismatched = pendingEntry('Dup Song', 'Hist Singer');
    r = await api('POST', venuePath('pending/' + encodeURIComponent(mismatched.id) + '/dismiss'), { token: ownerToken, body: {} });
    assert.equal(r.status, 200, 'cleanup dismiss');
    // And the same song WITH the remembered track but no
    // history marker is a fresh submission: it parks too.
    r = await request({ name: 'Hist Singer', initials: 'HS', artist: 'Dup Artist', title: 'Dup Song', trackId: 'lib:dup1' });
    assert.equal(r.status, 200);
    assert.equal(r.data.status, 'pending', 'no marker, no bypass, even with the remembered trackId');
    assert.ok(pendingEntry('Dup Song', 'Hist Singer'));
    assert.ok(!queueRow('Dup Song', 'Hist Singer'));
    const fresh = pendingEntry('Dup Song', 'Hist Singer');
    r = await api('POST', venuePath('pending/' + encodeURIComponent(fresh.id) + '/dismiss'), { token: ownerToken, body: {} });
    assert.equal(r.status, 200, 'cleanup dismiss');
});

test('reject removes the request; it never reaches the queue and earns no history', async () => {
    const r0 = await request({ name: 'Rej Singer', initials: 'RS', artist: 'Nobody', title: 'Nothing Song' });
    assert.equal(r0.status, 200);
    const entry = pendingEntry('Nothing Song', 'Rej Singer');
    assert.ok(entry);
    let r = await api('POST', venuePath('pending/' + encodeURIComponent(entry.id) + '/dismiss'), { token: ownerToken, body: {} });
    assert.equal(r.status, 200, 'dismiss: ' + JSON.stringify(r.data));
    assert.ok(!pendingEntry('Nothing Song', 'Rej Singer'), 'the entry left the pen');
    assert.ok(!queueRow('Nothing Song', 'Rej Singer'), 'and it never entered the queue');
    r = await api('POST', venuePath('pending/' + encodeURIComponent(entry.id) + '/dismiss'), { token: ownerToken, body: {} });
    assert.equal(r.status, 404, 'a second dismiss is a 404');
    const song = await historySong('Rej Singer', 'Nobody', 'Nothing Song');
    assert.equal(song, undefined, 'a rejected request records no history');
});

test('an accept the live queue refuses (cap filled from the player side) keeps the request in the pen', async () => {
    const r0 = await request({ name: 'Sync Singer', initials: 'SY', artist: 'Unique Artist', title: 'Unique Song' });
    assert.equal(r0.status, 200);
    const entry = pendingEntry('Unique Song', 'Sync Singer');
    assert.ok(entry);
    // The player fills its own queue with five Sync Singer rows
    // directly (player-side adds never counted the pen), then
    // syncs that queue into the shared file.
    const five = [1, 2, 3, 4, 5].map(i => ({
        queueId: 'q-sync-' + i, trackId: null, artist: 'Sync Artist', title: 'Sync Song ' + i,
        singer: 'Sync Singer', initials: 'SY', kind: '', rotation: i, paused: false, pitch: 0
    }));
    let r = await api('POST', venuePath('player-sync'), { token: ownerToken, body: { queue: five } });
    assert.equal(r.status, 200, 'sync: ' + JSON.stringify(r.data));
    r = await api('POST', venuePath('pending/' + encodeURIComponent(entry.id) + '/accept'), {
        token: ownerToken, body: { trackId: 'lib:unique' }
    });
    assert.equal(r.status, 400, 'the accept is refused at the cap: ' + JSON.stringify(r.data));
    assert.match(r.data.error, /5 songs in the queue/);
    assert.ok(pendingEntry('Unique Song', 'Sync Singer'), 'the request stays in the pen for the host to act on later');
    assert.ok(!queueRow('Unique Song', 'Sync Singer'), 'and it did not enter the queue');
    // Clean up: reject it, and clear the synced rows.
    r = await api('POST', venuePath('pending/' + encodeURIComponent(entry.id) + '/dismiss'), { token: ownerToken, body: {} });
    assert.equal(r.status, 200);
    r = await api('POST', venuePath('player-sync'), { token: ownerToken, body: { queue: [] } });
    assert.equal(r.status, 200);
});

test('pen entries written in the file are NOT migrated into the queue on load', async () => {
    // Write an entry straight into the shared file, as a
    // waiting request sits between polls; a state read must
    // leave it waiting (the v3.9.64 first-touch migration that
    // flushed the pen into unattached queue rows is gone).
    const state = readStateFile();
    state.pendingRequests = [
        { id: 'pr-manual', name: 'Wait Singer', initials: 'WS', singers: 1, pitch: '0', artist: 'Wait Artist', title: 'Wait Song', timestamp: '2026-12-06T20:00:00.000Z' }
    ];
    fs.writeFileSync(stateFile(), JSON.stringify(state));
    const r = await api('GET', venuePath('player'), { token: ownerToken });
    assert.equal(r.status, 200);
    assert.ok((r.data.pendingRequests || []).some(x => x.id === 'pr-manual'), 'the entry is still waiting after a state read');
    assert.ok(!(r.data.queue || []).some(q => q.title === 'Wait Song'), 'it did not become a queue row');
    const onDisk = readStateFile();
    assert.ok((onDisk.pendingRequests || []).some(x => x.id === 'pr-manual'), 'the file on disk still holds it');
    const d = await api('POST', venuePath('pending/pr-manual/dismiss'), { token: ownerToken, body: {} });
    assert.equal(d.status, 200, 'cleanup dismiss');
});

test('player-off venues: a request parks in the local inbox, and the local accept queues it', async () => {
    let r = await api('POST', venuePath('player-disable'), { token: ownerToken, body: {} });
    assert.equal(r.status, 200);
    r = await request({ name: 'Local Singer', initials: 'LS', artist: 'Unique Artist', title: 'Unique Song' });
    assert.equal(r.status, 200, 'request: ' + JSON.stringify(r.data));
    assert.equal(r.data.status, 'pending');
    assert.equal(r.data.via, 'local');
    r = await api('GET', '/api/inbox', { token: ownerToken });
    const item = (r.data || []).find(q => q.title === 'Unique Song' && q.name === 'Local Singer');
    assert.ok(item, 'the request waits in the local inbox: ' + JSON.stringify(r.data));
    r = await api('GET', '/api/queue', { token: ownerToken });
    assert.ok(!(r.data || []).some(q => q.title === 'Unique Song' && q.name === 'Local Singer'), 'it is not in the local queue yet');
    r = await api('POST', '/api/inbox/' + item.id + '/accept', { token: ownerToken, body: {} });
    assert.equal(r.status, 200, 'local accept: ' + JSON.stringify(r.data));
    r = await api('GET', '/api/queue', { token: ownerToken });
    assert.ok((r.data || []).some(q => q.title === 'Unique Song' && q.name === 'Local Singer'), 'the accept moved it into the local queue');
    r = await api('GET', '/api/inbox', { token: ownerToken });
    assert.deepEqual(r.data, [], 'the inbox is empty again');
});
