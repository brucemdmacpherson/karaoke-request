// Delta library backup (Dec 7, 2026): routine library sync is
// changes-only. Before this change the server library backup
// lived in ONE file (players/<venueId>/library-backup.json,
// 262 MB / 373k records live) and every change paid a
// whole-file toll: a full snapshot push reassembled, cleaned,
// merged and rewrote the entire file in memory (the push that
// OOM-killed the live server mid-show, 3.3 GB peak), and the
// per-record endpoints (player-backup-track,
// player-backup-duration) loaded and re-saved the whole file
// for ONE record.
//
// Now per-record changes land in a small per-venue journal
// (library-journal.json) next to the base file:
//   - POST player-backup-delta takes {upserts, deletes} and
//     journals them (cleaned + serverUpsertedAt-stamped +
//     queued for linked players, exactly like
//     player-backup-track), or 404s with needsFullBackup when
//     the venue has no base backup yet.
//   - player-backup-track / player-backup-duration write
//     through the journal too.
//   - GET player-backup returns base + journal applied
//     (upserts replace in place, tombstones remove).
//   - A full snapshot push runs its convergence merge over
//     the effective library and then clears the journal.
//   - The journal compacts into the base file once it grows
//     past LIBRARY_JOURNAL_MAX_ENTRIES (2000), triggered after
//     a write response, never inside one.
//
// These tests pin the contract at the API level against a
// live throwaway server, including the central cost claim:
// after seeding, NO per-record operation changes the base
// file's bytes or mtime.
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

function rec(over) {
    return Object.assign({
        id: '', lyrxId: '', artist: '', title: '', genre: '', notes: '',
        kind: 'cdg', origin: 'lyrx', lyrxAlbum: '', lyrxTrack: '', lyrxPath: '',
        lyrxPitchKey: '', durationMs: -1, explicit: false, ostatus: '',
        mediatype: '', missing: false, pathResolved: '', edited: false, _rel: null
    }, over);
}
const SEED = [
    rec({ id: 'd1', artist: 'Delta One', title: 'First Song', durationMs: 100000, lyrxPath: 'Delta/First.zip' }),
    rec({ id: 'd2', artist: 'Delta Two', title: 'Second Song', durationMs: 110000, lyrxPath: 'Delta/Second.zip' }),
    rec({ id: 'd3', artist: 'Delta Three', title: 'Third Song', lyrxPath: 'Delta/Third.zip' })
];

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
        if (listening) { base = 'http://127.0.0.1:' + listening[1]; return; }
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
const baseFile = () => path.join(LIVE, 'players', String(venueId), 'library-backup.json');
const journalFile = () => path.join(LIVE, 'players', String(venueId), 'library-journal.json');
const baseSnapshot = () => {
    const stat = fs.statSync(baseFile());
    return { bytes: fs.readFileSync(baseFile(), 'utf8'), mtimeMs: stat.mtimeMs };
};
function assertBaseUntouched(snap, what) {
    const now = baseSnapshot();
    assert.equal(now.bytes, snap.bytes, what + ': the base backup file bytes are unchanged');
    assert.equal(now.mtimeMs, snap.mtimeMs, what + ': the base backup file mtime is unchanged');
}
const getBackup = () => api('GET', venuePath('player-backup'));
const search = (qs) => api('GET', venuePath('library-search') + '?' + qs);
const delta = (body, opts) => api('POST', venuePath('player-backup-delta'), Object.assign({ body }, opts));

test.before(async () => {
    LIVE = await fsp.mkdtemp(path.join(os.tmpdir(), 'delta-live-'));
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
});

test.after(async () => {
    await stopLive();
    if (LIVE) await fsp.rm(LIVE, { recursive: true, force: true });
});

// --- before any base backup exists -------------------------------------------

test('delta before the first backup: 404 needsFullBackup, auth and caps enforced', async () => {
    let r = await delta({ upserts: [rec({ id: 'x1', artist: 'X', title: 'Y' })], deletes: [] });
    assert.equal(r.status, 404, 'no base backup yet: ' + JSON.stringify(r.data));
    assert.equal(r.data.needsFullBackup, true, 'the player is told to fall back to the full snapshot push');
    r = await delta({ upserts: [rec({ id: 'x1' })] }, { noAuth: true });
    assert.equal(r.status, 401, 'the delta endpoint is admin-only');
    r = await delta({ upserts: 'nope' });
    assert.equal(r.status, 400, 'upserts must be an array');
    const tooMany = Array.from({ length: 5001 }, (_, i) => rec({ id: 'cap' + i }));
    r = await delta({ upserts: tooMany });
    assert.equal(r.status, 400, 'a batch over the chunk cap is refused, not truncated');
    assert.ok(!fs.existsSync(baseFile()), 'no base file was created by the refused deltas');
});

// --- seeding -------------------------------------------------------------------

test('the base backup seeds through the chunked full snapshot push', async () => {
    const r = await api('POST', venuePath('player-backup'), {
        body: { chunk: 0, totalChunks: 1, libraryVersion: 1, library: SEED }
    });
    assert.equal(r.status, 200, 'seed push: ' + JSON.stringify(r.data));
    const b = await getBackup();
    assert.deepEqual(b.data.library.map(t => t.id), ['d1', 'd2', 'd3']);
    assert.ok(!fs.existsSync(journalFile()), 'no journal exists before the first delta');
});

// --- the delta endpoint ----------------------------------------------------------

test('delta upserts journal the changes and leave the base file untouched', async () => {
    const snap = baseSnapshot();
    const edited = rec({ id: 'd2', artist: 'Delta Two', title: 'Second Song (Remix)', durationMs: 111000, lyrxPath: 'Delta/Second.zip', edited: true });
    const added = rec({ id: 'd4', artist: 'Delta Four', title: 'Fourth Song', durationMs: 120000, lyrxPath: 'Delta/Fourth.zip' });
    const r = await delta({ upserts: [edited, added, { title: 'no id, skipped' }], deletes: [], libraryVersion: 2 });
    assert.equal(r.status, 200, 'delta: ' + JSON.stringify(r.data));
    assert.equal(r.data.applied, 2);
    assert.equal(r.data.skipped, 1, 'a record with no id is counted as skipped, not stored');
    assertBaseUntouched(snap, 'delta upsert');
    const journal = JSON.parse(fs.readFileSync(journalFile(), 'utf8'));
    assert.ok(journal.upserts.d2 && journal.upserts.d4, 'the journal holds both records');
    assert.ok(journal.upserts.d2.serverUpsertedAt, 'journaled records carry the convergence provenance stamp');
    assert.equal(journal.upserts.d2.title, 'Second Song (Remix)');
    const b = await getBackup();
    assert.deepEqual(b.data.library.map(t => t.id), ['d1', 'd2', 'd3', 'd4'],
        'restore sees the edit in place and the new record appended (library order is search order)');
    assert.equal(b.data.library[1].title, 'Second Song (Remix)');
    // Phase 3 (C10): the backup wrapper no longer carries a
    // count; it is the library length, derivable on read.
    assert.ok(!('count' in b.data), 'the backup wrapper carries no count (Phase 3)');
    assert.equal(b.data.library.length, 4);
    const s = await search('q=second%20remix');
    assert.deepEqual(s.data.items.map(i => i.trackId), ['d2'], 'the picker search reflects the journaled edit');
    const stateFile = JSON.parse(fs.readFileSync(path.join(LIVE, 'players', String(venueId), 'player-state.json'), 'utf8'));
    const pending = stateFile.pendingLibraryUpserts || [];
    assert.ok(pending.some(p => p && p.id === 'd4'), 'delta records are queued for delivery to linked players');
});

test('delta tombstones hide a record everywhere except the base file', async () => {
    const snap = baseSnapshot();
    const r = await delta({ upserts: [], deletes: ['d1'] });
    assert.equal(r.status, 200);
    assert.equal(r.data.deleted, 1);
    assertBaseUntouched(snap, 'delta tombstone');
    const stored = JSON.parse(fs.readFileSync(baseFile(), 'utf8'));
    assert.ok(stored.library.some(t => t.id === 'd1'), 'the base file still holds the tombstoned record (compaction removes it)');
    const b = await getBackup();
    assert.deepEqual(b.data.library.map(t => t.id), ['d2', 'd3', 'd4'], 'restore no longer returns the tombstoned record');
    const s = await search('q=first%20song');
    assert.deepEqual(s.data.items.map(i => i.trackId), [], 'search no longer returns the tombstoned record');
    // A re-add of the same id clears the tombstone.
    const r2 = await delta({ upserts: [rec({ id: 'd1', artist: 'Delta One', title: 'First Song', durationMs: 100000, lyrxPath: 'Delta/First.zip' })], deletes: [] });
    assert.equal(r2.status, 200);
    const b2 = await getBackup();
    assert.ok(b2.data.library.some(t => t.id === 'd1'), 'a re-added record is back in the effective library');
});

// --- the per-record endpoints write through the journal -------------------------

test('player-backup-track journals its record and never rewrites the base file', async () => {
    const snap = baseSnapshot();
    const added = rec({ id: 'd5', artist: 'Delta Five', title: 'Fifth Song', durationMs: 130000, lyrxPath: 'Delta/Fifth.zip' });
    let r = await api('POST', venuePath('player-backup-track'), { body: { track: added } });
    assert.equal(r.status, 200, 'track upsert: ' + JSON.stringify(r.data));
    assert.equal(r.data.created, true, 'a new id reports created');
    assert.equal(r.data.count, 5, 'the count is the effective library size (d1..d5)');
    assertBaseUntouched(snap, 'player-backup-track create');
    const edited = rec({ id: 'd5', artist: 'Delta Five', title: 'Fifth Song (Live)', durationMs: 130000, lyrxPath: 'Delta/Fifth.zip', edited: true });
    r = await api('POST', venuePath('player-backup-track'), { body: { track: edited } });
    assert.equal(r.data.created, false, 'an existing id replaces in place');
    assert.equal(r.data.count, 5);
    assertBaseUntouched(snap, 'player-backup-track edit');
    const s = await search('q=fifth%20live');
    assert.deepEqual(s.data.items.map(i => i.trackId), ['d5'], 'the next search shows the write-through edit');
});

test('player-backup-duration fills through the journal and never rewrites the base file', async () => {
    const snap = baseSnapshot();
    let r = await api('POST', venuePath('player-backup-duration'), { body: { trackId: 'd3', durationMs: 123456 } });
    assert.equal(r.status, 200, 'duration fill: ' + JSON.stringify(r.data));
    assert.deepEqual({ updated: r.data.updated, durationMs: r.data.durationMs }, { updated: true, durationMs: 123456 });
    assertBaseUntouched(snap, 'player-backup-duration fill');
    const b = await getBackup();
    assert.equal(b.data.library.find(t => t.id === 'd3').durationMs, 123456, 'restore sees the filled duration');
    r = await api('POST', venuePath('player-backup-duration'), { body: { trackId: 'd3', durationMs: 999999 } });
    assert.deepEqual({ updated: r.data.updated, durationMs: r.data.durationMs }, { updated: false, durationMs: 123456 },
        'a known duration is never clobbered by a later fill');
    assertBaseUntouched(snap, 'player-backup-duration no-op');
    r = await api('POST', venuePath('player-backup-duration'), { body: { trackId: 'nope', durationMs: 1000 } });
    assert.equal(r.status, 404, 'an unknown track is still a 404');
});

// --- a full snapshot supersedes the journal --------------------------------------

test('a full snapshot push merges over the effective library and clears the journal', async () => {
    assert.ok(fs.existsSync(journalFile()), 'the journal exists before the snapshot');
    // The snapshot carries the ORIGINAL seed (it never saw d4/d5
    // or the d2 remix): convergence preservation must keep the
    // journal-published records, exactly as it keeps records
    // published into the base file.
    const r = await api('POST', venuePath('player-backup'), {
        body: { chunk: 0, totalChunks: 1, libraryVersion: 3, library: SEED }
    });
    assert.equal(r.status, 200, 'snapshot: ' + JSON.stringify(r.data));
    assert.ok(!fs.existsSync(journalFile()), 'the snapshot supersedes and clears the journal');
    const b = await getBackup();
    const byId = {};
    for (const t of b.data.library) byId[t.id] = t;
    assert.equal(b.data.library.length, 5, 'snapshot records plus the preserved journal records');
    assert.equal(byId.d2.title, 'Second Song', 'for a record the snapshot carries, the snapshot wins');
    assert.equal(byId.d4.title, 'Fourth Song', 'a delta-published record survives a snapshot that never saw it');
    assert.equal(byId.d5.title, 'Fifth Song (Live)', 'a write-through record survives too');
    assert.ok(byId.d2.serverUpsertedAt, 'a stamped id keeps its stamp through the snapshot (provenance is never lost)');
    // Duration fills carry no provenance stamp (the duration
    // endpoint never stamped), so a snapshot that carries the
    // record wins over the fill: exactly the pre-journal
    // behavior, when the fill lived in the base file.
    // Phase 3: -1 (unknown) is the default and is omitted on
    // write, so absence is what -1 reads as everywhere.
    assert.equal(byId.d3.durationMs ?? -1, -1, 'an unstamped duration fill yields to a snapshot carrying the record (pre-journal parity)');
});

// --- compaction ----------------------------------------------------------------------

test('the journal compacts into the base file once it passes the entry cap', async () => {
    const many = [];
    for (let i = 0; i < 2001; i++) {
        many.push(rec({ id: 'bulk' + i, artist: 'Bulk', title: 'Bulk Song ' + i, lyrxPath: 'Bulk/' + i + '.zip' }));
    }
    const r = await delta({ upserts: many, deletes: [] });
    assert.equal(r.status, 200, 'bulk delta: ' + JSON.stringify(r.data));
    assert.equal(r.data.applied, 2001);
    // Compaction is scheduled after the response; poll for the
    // journal to disappear and the base file to hold everything.
    let compacted = false;
    for (let i = 0; i < 50 && !compacted; i++) {
        await sleep(200);
        compacted = !fs.existsSync(journalFile());
    }
    assert.ok(compacted, 'the over-cap journal was folded into the base file');
    const stored = JSON.parse(fs.readFileSync(baseFile(), 'utf8'));
    assert.equal(stored.library.length, 2006, 'the base file now holds the snapshot records plus the compacted delta');
    assert.ok(stored.library.some(t => t.id === 'bulk2000'), 'a compacted record is in the base file itself');
    const b = await getBackup();
    assert.equal(b.data.library.length, 2006, 'restore still returns the whole effective library');
});
