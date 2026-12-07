// Library convergence (Ken v3.9.67 review P1 #2): a Creator
// save publishes its record to the server library through
// player-backup-track, but an already-open player works from
// its local library copy; when that player later uploaded a
// full library snapshot, the snapshot blindly replaced the
// server library and the Creator record disappeared, even
// though its files and its songbook entry survived.
//
// The fix pinned here:
//   1. Provenance: player-backup-track stamps each record it
//      publishes (serverUpsertedAt, preserved by the backup
//      cleaner) and queues it for the player.
//   2. Snapshot merge: a full backup upload preserves stamped
//      records absent from the snapshot (and reports them as
//      preservedTracks), carries the stamp forward when the
//      snapshot holds the record without it, and stays
//      authoritative for snapshot-origin records.
//   3. Delivery: pending records ride the player's inbox poll
//      (libraryUpserts) until acked via player-ack
//      (libraryUpsertIds), so an already-open player adopts
//      one without a reload and an offline player receives it
//      on reconnect. Player-side adoption + the backup-push
//      preservedTracks path are pinned in the serverlink and
//      static-wiring tests below.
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
const APP_JS = fs.readFileSync(path.join(ROOT, 'public', 'player', 'app.js'), 'utf8');
const SERVERLINK_JS = fs.readFileSync(path.join(ROOT, 'public', 'player', 'lib', 'serverlink.js'), 'utf8');
const ServerLink = require(path.join(ROOT, 'public', 'player', 'lib', 'serverlink.js'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function rec(over) {
    return Object.assign({
        id: '', lyrxId: '', artist: '', title: '', genre: '', notes: '',
        kind: 'cdg', origin: 'lyrx', lyrxAlbum: '', lyrxTrack: '', lyrxPath: '',
        lyrxPitchKey: '', durationMs: -1, explicit: false, ostatus: '',
        mediatype: '', missing: false, pathResolved: '', edited: false, _rel: null
    }, over);
}
const SNAPSHOT = [
    rec({ id: 'a1', artist: 'ABBA', title: 'Waterloo', lyrxPath: 'ABBA/Waterloo.zip', durationMs: 167000 }),
    rec({ id: 'a2', artist: 'ABBA', title: 'Dancing Queen', lyrxPath: 'ABBA/Dancing Queen.zip', durationMs: 231000 })
];
// The Creator studio's record shape (public/admin.html creatorSave).
const CREATOR = rec({
    id: 'local:creator1', artist: 'New Artist', title: 'Creator Song',
    kind: 'audio', origin: 'added', durationMs: 180000, _rel: ['New Artist - Creator Song.mp3'],
    titleCard: 'New Artist - Creator Song'
});

let LIVE = null, serverProc = null, base = null, TOK = null, venueId = null;
async function api(method, p, opts = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (!opts.noAuth && TOK) headers.Authorization = 'Bearer ' + TOK;
    let res;
    try { res = await fetch(base + p, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined }); }
    catch (e) { return { status: 0, data: null, error: e.message }; }
    const text = await res.text();
    let data = null; try { data = JSON.parse(text); } catch (e) {}
    return { status: res.status, data, text };
}
async function startLive() {
    serverProc = spawn(process.execPath, ['server.js'], { cwd: LIVE, env: { KARAOKE_PORT: '0', BIND_HOST: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    serverProc.stdout.on('data', (d) => { out += d.toString(); });
    serverProc.stderr.on('data', (d) => { out += d.toString(); });
    for (let i = 0; i < 50; i++) {
        const m = out.match(/running on 127\.0\.0\.1:(\d+)/);
        if (m) { base = 'http://127.0.0.1:' + m[1]; return; }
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
const uploadSnapshot = (library, version) => api('POST', venuePath('player-backup'), { body: { chunk: 0, totalChunks: 1, libraryVersion: version, library } });
const getBackup = () => api('GET', venuePath('player-backup'));
const inbox = () => api('GET', venuePath('player-inbox'));

test.before(async () => {
    LIVE = await fsp.mkdtemp(path.join(os.tmpdir(), 'libconv-live-'));
    await Promise.all(['server.js', 'package.json', 'public'].map((name) =>
        fsp.cp(path.join(ROOT, name), path.join(LIVE, name), { recursive: true })));
    await fsp.symlink(fs.realpathSync(path.join(ROOT, 'node_modules')), path.join(LIVE, 'node_modules'));
    await startLive();
    let r = await api('POST', '/api/setup/owner', { body: { username: 'owner', displayName: 'Owner', password: 'eight888' } });
    assert.equal(r.status, 200, 'owner setup: ' + JSON.stringify(r.data));
    TOK = r.data.token;
    r = await api('POST', '/api/setup/venue', { body: { name: 'Village Idiot' } });
    assert.equal(r.status, 200, 'venue setup: ' + JSON.stringify(r.data));
    venueId = r.data.venue.id;
    r = await api('POST', '/api/setup/complete', { body: {} });
    assert.equal(r.status, 200, 'setup complete: ' + JSON.stringify(r.data));
    // A curated songbook, so the Creator append has somewhere to land.
    r = await api('POST', venuePath('songbook'), { body: { csv: 'Artist,Title\nABBA,Waterloo\n' } });
    assert.equal(r.status, 200, 'songbook upload: ' + JSON.stringify(r.data));
});
test.after(async () => { await stopLive(); if (LIVE) await fsp.rm(LIVE, { recursive: true, force: true }); });

// --- Ken's exact sequence ------------------------------------------------------

test('Ken sequence: snapshot, Creator publish, stale snapshot — the record survives', async () => {
    let r = await uploadSnapshot(SNAPSHOT, 1);
    assert.equal(r.status, 200); assert.equal(r.data.count, 2);
    r = await api('POST', venuePath('player-backup-track'), { body: { track: CREATOR } });
    assert.equal(r.status, 200, 'creator publish: ' + JSON.stringify(r.data));
    assert.equal(r.data.created, true);
    r = await api('POST', venuePath('songbook/append'), { body: { artist: CREATOR.artist, title: CREATOR.title } });
    assert.equal(r.status, 200); assert.equal(r.data.added, true, 'songbook entry lands: ' + JSON.stringify(r.data));
    let b = await getBackup();
    assert.deepEqual(b.data.library.map(t => t.id), ['a1', 'a2', 'local:creator1']);
    const stamped = b.data.library.find(t => t.id === 'local:creator1');
    assert.ok(stamped.serverUpsertedAt, 'the published record carries the server-upsert provenance stamp');
    assert.deepEqual(stamped._rel, ['New Artist - Creator Song.mp3'], 'the record still points at its drive file');
    // The stale player uploads its next snapshot: same local library, no Creator record.
    r = await uploadSnapshot(SNAPSHOT, 2);
    assert.equal(r.status, 200, 'stale snapshot reports success: ' + JSON.stringify(r.data));
    assert.equal(r.data.preserved, 1, 'the upload reports the preserved record');
    assert.deepEqual(r.data.preservedTracks.map(t => t.id), ['local:creator1'],
        'the preserved record rides the backup response back to the uploading player');
    b = await getBackup();
    assert.deepEqual(b.data.library.map(t => t.id), ['a1', 'a2', 'local:creator1'],
        'the Creator record is still in the server library after the stale backup');
    // Record, files and songbook agree after the backup.
    const onDisk = JSON.parse(fs.readFileSync(path.join(LIVE, 'players', String(venueId), 'library-backup.json'), 'utf8'));
    assert.ok(onDisk.library.some(t => t.id === 'local:creator1' && (t._rel || [])[0] === 'New Artist - Creator Song.mp3'),
        'the on-disk library record and its file reference agree');
    const csv = fs.readFileSync(path.join(LIVE, 'players', String(venueId), 'songbook.csv'), 'utf8');
    assert.ok(csv.includes('New Artist,Creator Song'), 'the songbook entry survived the same backup');
});

// --- delivery ------------------------------------------------------------------

test('delivery: the published record rides the inbox until the player acks it', async () => {
    // The player was "offline" (never polled) during the save above:
    // the record is still waiting on its first poll after reconnect.
    let r = await inbox();
    assert.equal(r.status, 200);
    assert.deepEqual((r.data.libraryUpserts || []).map(t => t.id), ['local:creator1'],
        'the inbox delivers the published record to the player');
    r = await api('POST', venuePath('player-ack'), { body: { libraryUpsertIds: ['local:creator1'] } });
    assert.equal(r.status, 200);
    r = await inbox();
    assert.deepEqual(r.data.libraryUpserts || [], [], 'an acked upsert is not delivered again');
});

test('delivery survives a server restart (the offline player case)', async () => {
    let r = await api('POST', venuePath('player-backup-track'), { body: { track: rec({ id: 'local:creator2', artist: 'Second', title: 'Offline Song', kind: 'audio', origin: 'added', _rel: ['Second - Offline Song.mp3'] }) } });
    assert.equal(r.status, 200);
    await stopLive();
    await startLive();
    // Server sessions are in-memory: log the owner back in.
    r = await api('POST', '/api/auth', { noAuth: true, body: { username: 'owner', password: 'eight888' } });
    assert.equal(r.status, 200, 're-login after restart: ' + JSON.stringify(r.data));
    TOK = r.data.token;
    r = await inbox();
    assert.deepEqual((r.data.libraryUpserts || []).map(t => t.id), ['local:creator2'],
        'a record published while the player was away is delivered after a restart, with no restore or reload');
    r = await api('POST', venuePath('player-ack'), { body: { libraryUpsertIds: ['local:creator2'] } });
    assert.equal(r.status, 200);
});

// --- save -> adopt -> back up (the already-open player, converged) --------------

test('after adoption, the player snapshot carries the record and nothing is preserved or lost', async () => {
    const b = await getBackup();
    const adopted = b.data.library; // what the player adopted: the full server library
    const r = await uploadSnapshot(adopted, 3);
    assert.equal(r.status, 200);
    assert.equal(r.data.preserved, 0, 'a snapshot that carries the records preserves nothing: it already agrees');
    const after = await getBackup();
    assert.deepEqual(after.data.library.map(t => t.id), ['a1', 'a2', 'local:creator1', 'local:creator2']);
    const c1 = after.data.library.find(t => t.id === 'local:creator1');
    assert.ok(c1.serverUpsertedAt, 'provenance survives a snapshot that carries the record');
    assert.equal(c1.titleCard, 'New Artist - Creator Song', 'the title card survives the round trip');
});

test('the stamp is carried forward when a snapshot holds the record without it', async () => {
    const unstamped = SNAPSHOT.concat([rec({ id: 'local:creator1', artist: 'New Artist', title: 'Creator Song', kind: 'audio', origin: 'added', _rel: ['New Artist - Creator Song.mp3'] })]);
    const r = await uploadSnapshot(unstamped, 4);
    assert.equal(r.status, 200);
    const b = await getBackup();
    const c1 = b.data.library.find(t => t.id === 'local:creator1');
    assert.ok(c1 && c1.serverUpsertedAt, 'the snapshot copy regains the stamp from the server record');
    const r2 = await uploadSnapshot(SNAPSHOT, 5);
    assert.equal(r2.data.preserved, 2, 'both published records are preserved against a later stale snapshot');
});

test('snapshot-origin records still leave when a snapshot drops them', async () => {
    let r = await uploadSnapshot(SNAPSHOT.concat([rec({ id: 'snap1', artist: 'Temp', title: 'Snapshot Only' })]), 6);
    assert.equal(r.status, 200);
    let b = await getBackup();
    assert.ok(b.data.library.some(t => t.id === 'snap1'), 'the snapshot-only record landed');
    r = await uploadSnapshot(SNAPSHOT.concat(b.data.library.filter(t => String(t.id).startsWith('local:'))), 7);
    assert.equal(r.status, 200);
    b = await getBackup();
    assert.ok(!b.data.library.some(t => t.id === 'snap1'), 'a dropped snapshot-origin record leaves: the snapshot stays authoritative for its own records');
    assert.ok(b.data.library.some(t => t.id === 'local:creator1'), 'the published records remain');
});

// --- serverlink: delivery + backup response -------------------------------------

test('serverlink poll acks the library upsert ids onInbox returns', async () => {
    const calls = [];
    const realFetch = global.fetch;
    global.fetch = async (url, init) => {
        calls.push({ url, init });
        if (String(url).includes('/player-inbox')) return { status: 200, json: async () => ({ requests: [], commands: [], libraryUpserts: [{ id: 'local:creator1' }] }) };
        return { status: 200, json: async () => ({ success: true }) };
    };
    try {
        let seen = null;
        const link = ServerLink.create({
            venueId: 'venue-9', getToken: () => 'tok',
            getSyncBody: () => null,
            onInbox: async (inboxData) => { seen = inboxData; return { requestIds: [], commandIds: [], libraryUpsertIds: ['local:creator1'] }; }
        });
        link.start();
        await sleep(300);
        link.stop();
        assert.deepEqual((seen.libraryUpserts || []).map(t => t.id), ['local:creator1'], 'the inbox payload reaches onInbox');
        const ack = calls.find(c => String(c.url).includes('/player-ack'));
        assert.ok(ack, 'an ack was posted');
        assert.deepEqual(JSON.parse(ack.init.body).libraryUpsertIds, ['local:creator1'], 'the ack carries the adopted upsert ids');
    } finally { global.fetch = realFetch; }
});

test('serverlink backup push surfaces the preserved records from the final chunk', async () => {
    const realFetch = global.fetch;
    global.fetch = async () => ({ status: 200, json: async () => ({ success: true, count: 3, preserved: 1, preservedTracks: [{ id: 'local:creator1' }] }) });
    try {
        let pushedArgs = null;
        const link = ServerLink.create({
            venueId: 'venue-9', getToken: () => 'tok',
            getBackup: () => ({ library: [{ id: 'a1' }], version: 7 }),
            onBackupPushed: (version, preservedTracks) => { pushedArgs = { version, preservedTracks }; }
        });
        const res = await link.pushBackupNow();
        assert.equal(res.ok, true);
        assert.deepEqual(res.preservedTracks.map(t => t.id), ['local:creator1'], 'pushBackupNow returns the preserved records');
        assert.deepEqual(pushedArgs.preservedTracks.map(t => t.id), ['local:creator1'], 'onBackupPushed receives them for local adoption');
    } finally { global.fetch = realFetch; }
});

// --- static pins: the player wiring ----------------------------------------------

test('wiring: the player adopts inbox upserts and backup-preserved records', () => {
    assert.ok(APP_JS.includes('async function adoptLibraryUpserts(records)'), 'the player has the adoption helper');
    const adopt = APP_JS.slice(APP_JS.indexOf('async function adoptLibraryUpserts'));
    const body = adopt.slice(0, adopt.indexOf('\n}\n'));
    assert.ok(body.includes('DB.putTrack'), 'adoption writes the record to IndexedDB (the playback library)');
    assert.ok(body.includes('markBackupDirty()'), 'adoption marks the backup dirty, so the next snapshot carries the record');
    assert.ok(APP_JS.includes('adoptOrDeferLibraryUpserts(inbox.libraryUpserts || [], \'inbox\')'), 'the inbox handler adopts delivered records (through the playback deferral gate)');
    assert.ok(APP_JS.includes('libraryUpsertIds: libraryUpsertIds'), 'the inbox handler returns the ids for the ack');
    assert.ok(APP_JS.includes('adoptOrDeferLibraryUpserts(preservedTracks, \'backup push\')'), 'a backup push adopts the records the server preserved (through the playback deferral gate)');
    assert.ok(SERVERLINK_JS.includes('libraryUpsertIds: libIds'), 'the link posts the upsert ack');
    assert.ok(SERVERLINK_JS.includes('preservedTracks'), 'the link surfaces preserved records from the backup response');
});
