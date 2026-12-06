// Direct insert (PR 1 of the queue redesign): singer requests
// and dashboard adds no longer stop in an inbox, a pending
// list (Needs Attention), or an accept-request command. They
// write straight into the shared queue file
// (players/<venueId>/player-state.json) at submission, through
// the player's own queue module server-side, with the player's
// rotation placement, 5-song cap, and duplicate rules enforced
// against that queue. Before inserting, the server silently
// tries to attach a track in this order: (a) the request's own
// catalog trackId, (b) the remembered pick, (c) a unique exact
// library match; no winner means the row is queued with
// trackId null (unattached). Pre-existing pendingRequests
// migrate into the queue as unattached rows on first touch,
// with their failure reason kept as the row's note, and no
// accept-request command survives that could resurrect a
// dismissed request. An unattached row marked Sung records
// its sing in history with no track; an attached insert
// records its history entry at insert time.
//
// These tests boot a throwaway copy of the server (same
// pattern as history-attach.test.js) and drive the real HTTP
// endpoints, reading the shared queue file off disk where the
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
    LIVE = await fsp.mkdtemp(path.join(os.tmpdir(), 'direct-insert-live-'));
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
    // song with two playable versions.
    r = await api('POST', venuePath('player-backup'), {
        token: ownerToken,
        body: {
            chunk: 0, totalChunks: 1, libraryVersion: 1,
            library: [
                { id: 'lib:unique', artist: 'Unique Artist', title: 'Unique Song', kind: 'cdg', lyrxPath: '/music/unique.zip', durationMs: 1000 },
                { id: 'lib:dup1', artist: 'Dup Artist', title: 'Dup Song', kind: 'cdg', lyrxPath: '/music/dup1.zip', durationMs: 1000 },
                { id: 'lib:dup2', artist: 'Dup Artist', title: 'Dup Song', kind: 'cdg', lyrxPath: '/music/dup2.zip', durationMs: 1000 },
                // Rem Song in TWO versions, one of them the
                // remembered pick seeded in test (b): with a
                // venue library present, a remembered id is
                // validated against it (a stale id falls
                // through to path / unique-match resolution),
                // so the remembered track must be IN the
                // library to win; two versions keep the
                // unique-match step from rescuing it instead.
                { id: 'lyrx:rem', artist: 'Rem Artist', title: 'Rem Song', kind: 'cdg', lyrxPath: '/music/rem.zip', durationMs: 1000 },
                { id: 'lyrx:rem-alt', artist: 'Rem Artist', title: 'Rem Song', kind: 'cdg', lyrxPath: '/music/rem-alt.zip', durationMs: 1000 }
            ]
        }
    });
    assert.equal(r.status, 200, 'library backup seed: ' + JSON.stringify(r.data));
    assert.equal(r.data.count, 5);
});

test.after(async () => {
    if (serverProc && serverProc.exitCode === null) {
        serverProc.kill('SIGTERM');
        await new Promise((r) => { serverProc.on('exit', r); setTimeout(r, 3000); });
        if (serverProc.exitCode === null) serverProc.kill('SIGKILL');
    }
    if (LIVE) await fsp.rm(LIVE, { recursive: true, force: true }).catch(() => {});
});

test('auto-attach (a): the request catalog trackId lands on the row in the shared file, with history', async () => {
    const r = await request({ name: 'Cat Singer', initials: 'CS', artist: 'Catalog Artist', title: 'Catalog Song', trackId: 'sb:123' });
    assert.equal(r.status, 200, 'request: ' + JSON.stringify(r.data));
    assert.equal(r.data.status, 'queued');
    assert.equal(r.data.trackId, 'sb:123');
    const row = queueRow('Catalog Song', 'Cat Singer');
    assert.ok(row, 'the row is in player-state.json at submission: ' + JSON.stringify(readStateFile().queue));
    assert.equal(row.trackId, 'sb:123');
    assert.equal(row.queueId, r.data.queueId);
    const song = await historySong('Cat Singer', 'Catalog Artist', 'Catalog Song');
    assert.ok(song, 'the attached insert recorded its history entry at once');
    assert.equal(song.totalCount, 1);
});

test('auto-attach (b): the remembered pick lands on the row when the request carries no trackId', async () => {
    // Seed Rem Singer's history with the file they sang last time.
    let r = await api('POST', venuePath('player-history'), {
        token: ownerToken,
        body: { type: 'attach', queueId: 'q-rem-seed', name: 'Rem Singer', initials: 'RS', artist: 'Rem Artist', title: 'Rem Song', pitch: 0, trackId: 'lyrx:rem' }
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.recorded, true);
    r = await request({ name: 'Rem Singer', initials: 'RS', artist: 'Rem Artist', title: 'Rem Song' });
    assert.equal(r.status, 200, 'request: ' + JSON.stringify(r.data));
    assert.equal(r.data.trackId, 'lyrx:rem', 'the remembered pick won');
    const row = queueRow('Rem Song', 'Rem Singer');
    assert.ok(row);
    assert.equal(row.trackId, 'lyrx:rem');
    const song = await historySong('Rem Singer', 'Rem Artist', 'Rem Song');
    assert.equal(song.totalCount, 2, 'seed entry plus the new attached insert entry');
});

test('auto-attach (c): a unique exact library match lands on the row, with history carrying the track', async () => {
    const r = await request({ name: 'Uni Singer', initials: 'US', artist: 'Unique Artist', title: 'Unique Song' });
    assert.equal(r.status, 200, 'request: ' + JSON.stringify(r.data));
    assert.equal(r.data.trackId, 'lib:unique', 'the one playable version won');
    const row = queueRow('Unique Song', 'Uni Singer');
    assert.ok(row);
    assert.equal(row.trackId, 'lib:unique');
    const song = await historySong('Uni Singer', 'Unique Artist', 'Unique Song');
    assert.ok(song, 'the attached insert recorded history');
    const pick = await api('GET', venuePath('remembered-pick') + '?name=Uni%20Singer&initials=US&artist=Unique%20Artist&title=Unique%20Song', { token: ownerToken });
    assert.equal(pick.data.found, true, 'the history entry carries the track');
    assert.equal(pick.data.trackId, 'lib:unique');
});

test('no auto-attach winner: the row inserts unattached (multi-version and no-match alike)', async () => {
    let r = await request({ name: 'Dup Singer', initials: 'DS', artist: 'Dup Artist', title: 'Dup Song' });
    assert.equal(r.status, 200, 'request: ' + JSON.stringify(r.data));
    assert.equal(r.data.trackId, null, 'two playable versions is not a unique match');
    const row = queueRow('Dup Song', 'Dup Singer');
    assert.ok(row, 'the unattached row is in player-state.json');
    assert.equal(row.trackId, null);
    r = await request({ name: 'No Match', initials: 'NM', artist: 'Nobody', title: 'Nothing Song' });
    assert.equal(r.status, 200);
    assert.equal(r.data.trackId, null);
    assert.equal(queueRow('Nothing Song', 'No Match').trackId, null);
    const song = await historySong('Dup Singer', 'Dup Artist', 'Dup Song');
    assert.equal(song, undefined, 'an unattached insert records no history yet');
});

test('rotation placement matches the player queue: a repeat singer goes to the next rotation', async () => {
    const first = queueRow('Unique Song', 'Uni Singer');
    assert.equal(first.rotation, 1);
    const r = await request({ name: 'Uni Singer', initials: 'US', artist: 'Other Artist', title: 'Other Song' });
    assert.equal(r.status, 200);
    const second = queueRow('Other Song', 'Uni Singer');
    assert.ok(second);
    assert.equal(second.rotation, 2, 'already in the current rotation, so the new song lands in the next one');
});

test('cap and duplicate are enforced at submission against the shared queue', async () => {
    // Duplicate: Uni Singer already has Unique Song queued.
    let r = await request({ name: 'Uni Singer', initials: 'US', artist: 'Unique Artist', title: 'Unique Song' });
    assert.equal(r.status, 400, 'duplicate refused: ' + JSON.stringify(r.data));
    assert.match(r.data.error, /already have that song in the queue/);
    // Cap: five songs for one singer land, the sixth is refused.
    for (let i = 1; i <= 5; i++) {
        r = await request({ name: 'Cap Singer', initials: 'CP', artist: 'Cap Artist', title: 'Cap Song ' + i });
        assert.equal(r.status, 200, 'song ' + i + ' lands: ' + JSON.stringify(r.data));
    }
    assert.equal((readStateFile().queue || []).filter(q => q.singer === 'Cap Singer').length, 5);
    r = await request({ name: 'Cap Singer', initials: 'CP', artist: 'Cap Artist', title: 'Cap Song 6' });
    assert.equal(r.status, 400, 'the sixth is refused: ' + JSON.stringify(r.data));
    assert.match(r.data.error, /cap reached/i);
    assert.ok(!queueRow('Cap Song 6', 'Cap Singer'), 'the refused song is not in the file');
});

test('pre-existing pendingRequests migrate into unattached queue rows, reason as note, no zombie command', async () => {
    // Write the old shape straight into the shared file, as a
    // pre-upgrade venue would carry it: two pending entries
    // (one with a failure reason), one orphaned accept-request
    // command whose request was already dismissed (the zombie),
    // and one unrelated command that must survive.
    const state = readStateFile();
    state.pendingRequests = [
        { id: 'pr-old1', name: 'Mig Singer', initials: 'MS', singers: 2, pitch: '+1', artist: 'Mig Artist', title: 'Mig Song', timestamp: '2026-12-05T20:00:00.000Z', reason: 'No version in the library' },
        { id: 'pr-old2', name: 'Mig Two', initials: 'MT', singers: 1, pitch: '0', artist: 'Mig Artist', title: 'Mig Song Two', timestamp: '2026-12-05T20:05:00.000Z' }
    ];
    state.pendingCommands = [
        { id: 'cmd-zombie', type: 'accept-request', requestId: 'pr-dismissed', name: 'Ghost', artist: 'Ghost Artist', title: 'Ghost Song' },
        { id: 'cmd-keep', type: 'next' }
    ];
    fs.writeFileSync(stateFile(), JSON.stringify(state));
    // First touch (any player-state read) migrates.
    let r = await api('GET', venuePath('player'), { token: ownerToken });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.pendingRequests, [], 'the pending list is empty after migration');
    const mig = (r.data.queue || []).find(q => q.title === 'Mig Song');
    assert.ok(mig, 'the pending entry is a queue row now: ' + JSON.stringify(r.data.queue));
    assert.equal(mig.trackId, null, 'migrated rows are unattached');
    assert.equal(mig.singer, 'Mig Singer');
    assert.equal(mig.initials, 'MS');
    assert.equal(mig.singers, 2, 'singers preserved');
    assert.equal(mig.pitch, 1, 'pitch preserved');
    assert.equal(mig.note, 'No version in the library', 'the failure reason rides as the internal note');
    const mig2 = (r.data.queue || []).find(q => q.title === 'Mig Song Two');
    assert.ok(mig2 && mig2.trackId === null, 'the second entry migrated too');
    assert.ok(!(r.data.pendingCommands || []).some(c => c.type === 'accept-request'),
        'no accept-request command survives, so the dismissed song cannot resurrect');
    assert.ok((r.data.pendingCommands || []).some(c => c.id === 'cmd-keep'), 'unrelated commands are untouched');
    // The migration persisted to the file itself, and a second
    // touch does not migrate twice.
    const onDisk = readStateFile();
    assert.deepEqual(onDisk.pendingRequests, []);
    assert.ok(!(onDisk.pendingCommands || []).some(c => c.type === 'accept-request'));
    r = await api('GET', venuePath('player'), { token: ownerToken });
    assert.equal((r.data.queue || []).filter(q => q.title === 'Mig Song').length, 1, 'migration happens exactly once');
});

test('an unattached row marked Sung from the dashboard records history with no track', async () => {
    const row = queueRow('Dup Song', 'Dup Singer');
    assert.ok(row && row.trackId === null);
    const r = await api('POST', venuePath('player-command'), { token: ownerToken, body: { type: 'queue-mark-sung', queueId: row.queueId } });
    assert.equal(r.status, 200, 'mark sung: ' + JSON.stringify(r.data));
    const song = await historySong('Dup Singer', 'Dup Artist', 'Dup Song');
    assert.ok(song, 'the sing was recorded, not dropped');
    assert.equal(song.totalCount, 1);
    const pick = await api('GET', venuePath('remembered-pick') + '?name=Dup%20Singer&initials=DS&artist=Dup%20Artist&title=Dup%20Song', { token: ownerToken });
    assert.equal(pick.data.found, false, 'the entry remembers no track');
});

test('an unattached row the player marks sung (sync sung list) records history with no track', async () => {
    const row = queueRow('Nothing Song', 'No Match');
    assert.ok(row && row.trackId === null);
    const current = readStateFile().queue;
    const r = await api('POST', venuePath('player-sync'), {
        token: ownerToken,
        body: {
            queue: current.filter(q => q.queueId !== row.queueId).map(q => ({
                queueId: q.queueId, trackId: q.trackId, artist: q.artist, title: q.title,
                singer: q.singer, initials: q.initials || '', kind: q.kind || '',
                rotation: q.rotation, paused: !!q.paused, pitch: q.pitch || 0
            })),
            sung: [{ queueId: row.queueId, singer: 'No Match', initials: 'NM', artist: 'Nobody', title: 'Nothing Song', pitch: 0, trackId: null }]
        }
    });
    assert.equal(r.status, 200, 'sync: ' + JSON.stringify(r.data));
    const song = await historySong('No Match', 'Nobody', 'Nothing Song');
    assert.ok(song, 'the sing was recorded from the sync, not dropped');
    assert.equal(song.totalCount, 1);
    const after = await api('GET', venuePath('player'), { token: ownerToken });
    assert.ok(!(after.data.queue || []).some(q => q.queueId === row.queueId), 'the sung row stays out of the queue');
});

test('the retired pending endpoints are gone and accept-request is no longer a command type', async () => {
    let r = await api('POST', venuePath('player-dismiss-request'), { token: ownerToken, body: { requestId: 'pr-old1' } });
    assert.equal(r.status, 404, 'player-dismiss-request is removed: ' + r.status);
    r = await api('POST', venuePath('player-request-reason'), { token: ownerToken, body: { requestId: 'pr-old1', reason: 'x' } });
    assert.equal(r.status, 404, 'player-request-reason is removed: ' + r.status);
    r = await api('POST', venuePath('player-command'), { token: ownerToken, body: { type: 'accept-request', requestId: 'pr-x', name: 'X', artist: 'A', title: 'T' } });
    assert.equal(r.status, 400, 'accept-request commands are refused: ' + JSON.stringify(r.data));
});

test('player-off venues: a request inserts straight into the local queue the same way', async () => {
    let r = await api('POST', venuePath('player-disable'), { token: ownerToken, body: {} });
    assert.equal(r.status, 200);
    r = await request({ name: 'Local Singer', initials: 'LS', artist: 'Unique Artist', title: 'Unique Song' });
    assert.equal(r.status, 200, 'request: ' + JSON.stringify(r.data));
    assert.equal(r.data.via, 'local');
    assert.equal(r.data.trackId, 'lib:unique', 'the same silent auto-attach order applies locally');
    r = await api('GET', '/api/queue', { token: ownerToken });
    const row = (r.data || []).find(q => q.title === 'Unique Song' && q.name === 'Local Singer');
    assert.ok(row, 'the song is in the local queue at submission: ' + JSON.stringify(r.data));
    assert.equal(row.trackId, 'lib:unique');
    r = await api('GET', '/api/inbox', { token: ownerToken });
    assert.deepEqual(r.data, [], 'nothing stopped in the inbox');
    const song = await historySong('Local Singer', 'Unique Artist', 'Unique Song');
    assert.ok(song, 'the attached local insert recorded history');
});
