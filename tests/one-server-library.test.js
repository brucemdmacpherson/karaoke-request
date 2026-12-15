// One server library file (Bruce, Dec 5 2026): the dashboard
// track picker and the player's change-track picker must read
// ONE library file on the server. His scenario: he changes a
// track on one side, opens the picker on the other side, and
// the change is already there. Before this change the
// dashboard searched the server's per-venue library file
// (players/<venueId>/library-backup.json, via the
// library-search endpoint) while the player's dialog searched
// its own IndexedDB copy, so the two could disagree.
//
// This file pins the unification:
//   1. The server library file is canonical: the backup
//      cleaner preserves every picker-relevant field the
//      player writes (the corrupted mark above all: the
//      cleaner used to drop it, so a full backup upload
//      silently erased corrupted marks and detected BPM from
//      the server file).
//   2. Parity: the server's library-search and lib/picker.js
//      (the dialog's fallback engine, the executable statement
//      of the rules) return identical rows, ids in order, for
//      the same queries over the same fixture library.
//   3. Write-through: POST /player-backup-track upserts one
//      record into the server file, and the next library
//      search from either side returns the edit (Bruce's
//      scenario, at the API level). Player-side call sites
//      and the link's pushTrack are pinned statically and by
//      unit test.
// The dialog's server-first search and logged local fallback
// are pinned in tests/change-file-playback-safe.test.js.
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
const SERVER_JS = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const SERVERLINK_JS = fs.readFileSync(path.join(ROOT, 'public', 'player', 'lib', 'serverlink.js'), 'utf8');
const Picker = require(path.join(ROOT, 'public', 'player', 'lib', 'picker.js'));
const ServerLink = require(path.join(ROOT, 'public', 'player', 'lib', 'serverlink.js'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- fixture library ----------------------------------------------------------
// Records in the shape the player's backup carries (the
// sanitiseTrack shape). The parity checks run Picker over
// these raw records and the server over its cleaned copy of
// the same upload; the cleaner preserves every field the
// matching reads, so the rows must agree exactly.
function rec(over) {
    return Object.assign({
        id: '', lyrxId: '', artist: '', title: '', genre: '', notes: '',
        kind: 'cdg', origin: 'lyrx', lyrxAlbum: '', lyrxTrack: '', lyrxPath: '',
        lyrxPitchKey: '', durationMs: -1, explicit: false, ostatus: '',
        mediatype: '', missing: false, pathResolved: '', edited: false, _rel: null
    }, over);
}
const FIXTURE = [
    rec({ id: 'a1', artist: 'ABBA', title: 'Waterloo', lyrxAlbum: 'Waterloo', lyrxPitchKey: '7', durationMs: 167000, lyrxPath: 'ABBA/Waterloo.zip' }),
    rec({ id: 'a2', artist: 'ABBA', title: 'Waterloo (Karaoke Version)', lyrxAlbum: 'Waterloo', lyrxPitchKey: '7', durationMs: 168000, lyrxPath: 'ABBA/Waterloo KV.zip' }),
    rec({ id: 'a3', artist: 'ABBA', title: 'Dancing Queen', lyrxAlbum: 'Arrival', lyrxPitchKey: '2', durationMs: 231000, lyrxPath: 'ABBA/Dancing Queen.zip', bpm: 100.96, autoAnalysed: true, analysisVersion: 2 }),
    rec({ id: 'c1', artist: 'Café del Mar Duo', title: 'Energía', lyrxAlbum: 'Sol', durationMs: 200000, lyrxPath: 'CDM/Energia.zip', corrupted: { at: '2026-12-05T00:00:00.000Z', reason: 'zip would not open' } }),
    rec({ id: 's1', artist: 'Sync Test', title: 'Offset Song', durationMs: 190000, lyrxPath: 'Sync/Offset.zip', syncOffsetMs: 450 }),
    rec({ id: 'm1', artist: 'Ghost', title: 'Missing Song', missing: true, lyrxPath: 'Ghost/Missing.zip' }),
    rec({ id: 'k1', artist: 'Stream', title: 'KCP Song', ostatus: '1', lyrxPath: 'Stream/KCP.zip' }),
    rec({ id: 'au1', artist: 'Audio', title: 'Audio Only Song', kind: 'audio', lyrxPath: 'Audio/Only.mp3' })
];

// --- throwaway server ---------------------------------------------------------

let LIVE = null;
let serverProc = null;
let base = null;
let TOK = null;
let venueId = null;

async function api(method, p, opts = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (!opts.noAuth && TOK) headers.Authorization = 'Bearer ' + TOK;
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
const search = (qs) => api('GET', venuePath('library-search') + '?' + qs);
const upsert = (track) => api('POST', venuePath('player-backup-track'), { body: { track } });

test.before(async () => {
    LIVE = await fsp.mkdtemp(path.join(os.tmpdir(), 'one-library-live-'));
    await Promise.all(['server.js', 'package.json', 'public'].map((name) =>
        fsp.cp(path.join(ROOT, name), path.join(LIVE, name), { recursive: true })
    ));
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
});

test.after(async () => {
    await stopLive();
    if (LIVE) await fsp.rm(LIVE, { recursive: true, force: true });
});

// --- the upsert endpoint, before any library file exists ----------------------

test('write-through before the first backup: 404, and bad bodies are 400', async () => {
    let r = await upsert(rec({ id: 'a1', artist: 'ABBA', title: 'Waterloo' }));
    assert.equal(r.status, 404, 'no library file yet, so there is nothing to upsert into: ' + JSON.stringify(r.data));
    r = await api('POST', venuePath('player-backup-track'), { body: {} });
    assert.equal(r.status, 400, 'a missing track object is a bad request');
    r = await api('POST', venuePath('player-backup-track'), { body: { track: { title: 'No id' } } });
    assert.equal(r.status, 400, 'a track without an id is a bad request');
    r = await api('POST', venuePath('player-backup-track'), { noAuth: true, body: { track: rec({ id: 'a1' }) } });
    assert.equal(r.status, 401, 'the endpoint is admin-only');
});

// --- seeding the one file ------------------------------------------------------

test('the library file seeds through the chunked backup upload', async () => {
    const r = await api('POST', venuePath('player-backup'), {
        body: { chunk: 0, totalChunks: 1, libraryVersion: 1, library: FIXTURE }
    });
    assert.equal(r.status, 200, 'backup upload: ' + JSON.stringify(r.data));
    const s = await search('q=abba');
    assert.equal(s.status, 200);
    assert.equal(s.data.backup, true);
    assert.deepEqual(s.data.items.map(i => i.trackId), ['a1', 'a2', 'a3'], 'the seeded rows are searchable in library order');
});

test('the cleaner preserves the corrupted mark, BPM and sync offset in the server file', async () => {
    const s = await search('q=energia');
    assert.equal(s.data.items.length, 1);
    assert.equal(s.data.items[0].trackId, 'c1');
    assert.equal(s.data.items[0].corrupted, true, 'the search row carries the corrupted mark (the cleaner used to drop it)');
    assert.equal(s.data.items[0].corruptedReason, 'zip would not open');
    const r = await api('GET', venuePath('player-backup'));
    assert.equal(r.status, 200);
    const byId = {};
    for (const t of r.data.library) byId[t.id] = t;
    assert.deepEqual(byId.c1.corrupted, { at: '2026-12-05T00:00:00.000Z', reason: 'zip would not open' },
        'the stored record keeps the mark itself, not just the search row');
    assert.equal(byId.a3.bpm, 100.96, 'the detected BPM survives the upload');
    assert.equal(byId.a3.autoAnalysed, true);
    assert.equal(byId.a3.analysisVersion, 2);
    assert.equal(byId.s1.syncOffsetMs, 450, 'the sync offset survives unchanged (450 ms is inside the widened +-3000 slider range)');
});

// --- parity: server search vs lib/picker.js over the same fixture --------------

test('parity: server library-search and lib/picker.js return identical rows', async () => {
    for (const q of ['abba', 'waterloo', 'cafe energia', 'song', 'dancing queen', 'zzzz']) {
        const s = await search('q=' + encodeURIComponent(q));
        assert.equal(s.status, 200, 'search ' + q);
        const local = Picker.search(FIXTURE, q).map(t => t.id);
        assert.deepEqual(s.data.items.map(i => i.trackId), local, 'query "' + q + '" returns the same ids in the same order');
    }
    for (const [artist, title, current] of [['ABBA', 'Waterloo', 'a1'], ['ABBA', 'Waterloo', 'a2'], ['ABBA', 'Dancing Queen', '']]) {
        const s = await search('mode=versions&artist=' + encodeURIComponent(artist) +
            '&title=' + encodeURIComponent(title) + '&trackId=' + encodeURIComponent(current));
        assert.equal(s.status, 200);
        const local = Picker.versions(FIXTURE, artist, title, current).map(t => t.id);
        assert.deepEqual(s.data.items.map(i => i.trackId), local,
            'versions of ' + artist + ' - ' + title + ' (current ' + (current || 'none') + ') agree');
    }
});

// --- write-through: Bruce's scenario at the API level --------------------------

test('write-through: an edit upserted from the player side is in the next search', async () => {
    const edited = rec({ id: 'a1', artist: 'ABBA', title: 'Waterloo (Remix)', lyrxAlbum: 'Waterloo Deluxe', lyrxPitchKey: '9', durationMs: 167000, lyrxPath: 'ABBA/Waterloo.zip', edited: true });
    const r = await upsert(edited);
    assert.equal(r.status, 200, 'upsert: ' + JSON.stringify(r.data));
    assert.equal(r.data.created, false, 'an existing id replaces in place');
    const s = await search('q=waterloo');
    const row = s.data.items.find(i => i.trackId === 'a1');
    assert.ok(row, 'the edited track is still searchable');
    assert.equal(row.title, 'Waterloo (Remix)', 'the next picker search shows the edit');
    assert.equal(row.album, 'Waterloo Deluxe');
    assert.equal(row.key, '9');
    const all = await search('q=abba');
    assert.deepEqual(all.data.items.map(i => i.trackId), ['a1', 'a2', 'a3'],
        'an in-place edit does not move the row: library order is search order');
});

test('write-through: a track added on the player side appears in the next search', async () => {
    const added = rec({ id: 'n1', artist: 'New Artist', title: 'Brand New Song', durationMs: 180000, lyrxPath: 'New/Brand New.zip' });
    const r = await upsert(added);
    assert.equal(r.status, 200);
    assert.equal(r.data.created, true, 'a new id appends');
    const s = await search('q=brand%20new');
    assert.deepEqual(s.data.items.map(i => i.trackId), ['n1']);
    const b = await api('GET', venuePath('player-backup'));
    // Phase 3 (C10): the backup wrapper carries no count any
    // more; the library length is the count.
    assert.ok(!('count' in b.data), 'the backup wrapper carries no count (Phase 3)');
    assert.equal(b.data.library.length, FIXTURE.length + 1, 'the file grew by exactly the added record');
});

test('a full backup upload still works after upserts and stays authoritative for snapshot records', async () => {
    const r = await api('POST', venuePath('player-backup'), {
        body: { chunk: 0, totalChunks: 1, libraryVersion: 2, library: FIXTURE }
    });
    assert.equal(r.status, 200, 're-upload: ' + JSON.stringify(r.data));
    const s = await search('q=waterloo');
    const row = s.data.items.find(i => i.trackId === 'a1');
    assert.equal(row.title, 'Waterloo', 'for a record the snapshot carries, the snapshot wins, as the restore path expects');
    // Library convergence (Ken v3.9.67 P1 #2, tests/library-convergence.test.js):
    // n1 was published through the upsert endpoint, so it carries
    // server-side provenance and a stale snapshot no longer erases
    // it. Snapshot-origin records the snapshot drops still leave.
    const kept = await search('q=brand%20new');
    assert.deepEqual(kept.data.items.map(i => i.trackId), ['n1'],
        'an upsert-published record survives a snapshot that does not carry it');
    assert.equal(r.data.preserved, 1, 'the upload reports the preserved record');
});

// --- the link's pushTrack ------------------------------------------------------

test('serverlink pushTrack posts the record to the upsert endpoint', async () => {
    const calls = [];
    const realFetch = global.fetch;
    global.fetch = async (url, init) => {
        calls.push({ url, init });
        return { status: 200, json: async () => ({ success: true, created: true }) };
    };
    try {
        const link = ServerLink.create({ venueId: 'venue-9', getToken: () => 'tok' });
        const res = await link.pushTrack({ id: 'x1', artist: 'A', title: 'T' });
        assert.deepEqual(res, { ok: true, created: true });
        assert.equal(calls.length, 1);
        assert.ok(calls[0].url.endsWith('/api/admin/venues/venue-9/player-backup-track'), 'url: ' + calls[0].url);
        assert.equal(calls[0].init.method, 'POST');
        assert.deepEqual(JSON.parse(calls[0].init.body), { track: { id: 'x1', artist: 'A', title: 'T' } });
        assert.equal(calls[0].init.headers.Authorization, 'Bearer tok');
    } finally {
        global.fetch = realFetch;
    }
});

test('serverlink pushTrack never throws: failures come back as ok:false', async () => {
    const realFetch = global.fetch;
    try {
        const link = ServerLink.create({ venueId: 'venue-9', getToken: () => 'tok' });
        global.fetch = async () => { throw new Error('server down'); };
        assert.equal((await link.pushTrack({ id: 'x1' })).ok, false, 'a network failure is a result, not a throw');
        global.fetch = async () => ({ status: 500, json: async () => ({ error: 'boom' }) });
        const res = await link.pushTrack({ id: 'x1' });
        assert.equal(res.ok, false);
        assert.equal(res.error, 'boom', 'the server\'s error message rides back');
    } finally {
        global.fetch = realFetch;
    }
});

// --- static pins: the wiring ---------------------------------------------------

function fnBody(src, name) {
    const re = new RegExp('(async function|function) ' + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\}');
    const m = src.match(re);
    assert.ok(m, 'expected to find ' + name);
    return m[0];
}

test('wiring: the player writes every picker-visible change through', () => {
    assert.ok(SERVER_JS.includes("app.post('/api/admin/venues/:id/player-backup-track'"), 'the upsert endpoint exists');
    assert.ok(SERVERLINK_JS.includes('pushTrack: pushTrack'), 'the link exports pushTrack');
    assert.ok(SERVERLINK_JS.includes("venuePath('/player-backup-track')"), 'pushTrack posts to the upsert endpoint');
    assert.ok(APP_JS.includes('async function pushTrackToServer(track)'), 'the player has the write-through helper');
    for (const fn of ['saveEdit', 'setManualBpm', 'setManualKey', 'markTrackCorrupted']) {
        assert.ok(fnBody(APP_JS, fn).includes('pushTrackToServer('), fn + ' writes its change through');
    }
    assert.ok(APP_JS.includes("loadLog('picker search fell back to local library'"),
        'the dialog fallback logs the exact Load Diagnostics line');
    assert.ok(APP_JS.includes("'/library-search?' + qs"), 'the dialog queries the server library-search');
});
