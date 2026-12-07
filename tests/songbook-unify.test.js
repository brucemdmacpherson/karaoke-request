// Dec 7, 2026: songbook unification (Bruce). Before this, the
// dashboard SONGS button edited songs.json while an uploaded
// songbook CSV went to a separate per-venue player catalog, and
// singer search read the catalog, so Songs-dialog edits never
// reached singers. Bruce: the Songs button is how he updates
// the public songbook, so they must be the same database, one
// shared book for all venues.
//
// The unified model pinned here:
//  - a CSV upload REPLACES the shared book (songs.json), and the
//    Songs dialog (GET /api/songs/manage) sees the same rows;
//  - singer search answers from the shared book (source
//    'songbook') at every venue while the book is non-empty,
//    ahead of any venue player catalog;
//  - a Songs-dialog add (POST /api/songs/add) is immediately
//    visible to singer search;
//  - a player catalog push always lands as the venue's library
//    mirror (no keptSongbook holdback), and it replaces a
//    legacy pre-unification 'songbook' catalog file;
//  - clearing the book empties it for every venue, and singer
//    search falls back to the venue catalog (source 'player')
//    or the empty library result (source 'library');
//  - search stays accent-insensitive ("celine" finds "Céline"),
//    as the old catalog search was.
//
// Boots a throwaway copy of the server, same pattern as
// phantom-queue.test.js. Run with: npm test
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
let venueA = null;
let venueB = null;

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
    LIVE = await fsp.mkdtemp(path.join(os.tmpdir(), 'songbook-unify-live-'));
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
    venueA = r.data.venue;
    r = await api('POST', '/api/setup/complete', { token: ownerToken, body: {} });
    assert.equal(r.status, 200, 'setup complete: ' + JSON.stringify(r.data));
    // A second venue, created the way the dashboard does it
    // (multipart form), to prove the book is shared across venues.
    const form = new FormData();
    form.append('name', 'Second Stage');
    const res = await fetch(base + '/api/venues', { method: 'POST', headers: { Authorization: 'Bearer ' + ownerToken }, body: form });
    const data = await res.json();
    assert.equal(res.status, 200, 'second venue: ' + JSON.stringify(data));
    venueB = data.venue;
});

test.after(async () => {
    if (serverProc && serverProc.exitCode === null) {
        serverProc.kill('SIGTERM');
        await new Promise((r) => { serverProc.on('exit', r); setTimeout(r, 3000); });
        if (serverProc.exitCode === null) serverProc.kill('SIGKILL');
    }
    if (LIVE) await fsp.rm(LIVE, { recursive: true, force: true }).catch(() => {});
});

const venuePath = (venue, suffix) => `/api/admin/venues/${encodeURIComponent(venue.id)}/${suffix}`;
const search = (venue, q) => api('GET', '/api/songs?code=' + encodeURIComponent(venue.code) + '&q=' + encodeURIComponent(q));

test('a songbook upload replaces the shared book and the Songs dialog sees the same rows', async () => {
    const csv = 'Artist,Title\nCéline,My Heart Will Go On\nABBA,Waterloo\n';
    const up = await api('POST', venuePath(venueA, 'songbook'), { token: ownerToken, body: { csv } });
    assert.equal(up.status, 200, 'upload: ' + JSON.stringify(up.data));
    assert.equal(up.data.count, 2);

    // The Songs dialog reads the same store the upload wrote.
    const manage = await api('GET', '/api/songs/manage?q=celine', { token: ownerToken });
    assert.equal(manage.status, 200);
    assert.equal(manage.data.total, 1);
    assert.equal(manage.data.songs[0].artist, 'Céline');

    // The book is shared: the OTHER venue's status reports it too.
    const statusB = await api('GET', venuePath(venueB, 'songbook'), { token: ownerToken });
    assert.equal(statusB.data.songbookSet, true);
    assert.equal(statusB.data.count, 2);
});

test('singer search answers from the shared book at every venue, accents folded', async () => {
    let s = await search(venueA, 'celine');
    assert.equal(s.data.source, 'songbook');
    assert.equal(s.data.total, 2);
    assert.equal(s.data.items.length, 1);
    assert.equal(s.data.items[0].artist, 'Céline');

    s = await search(venueB, 'waterloo');
    assert.equal(s.data.source, 'songbook');
    assert.equal(s.data.items.length, 1);
    assert.equal(s.data.items[0].artist, 'ABBA');
});

test('a Songs dialog add reaches singer search at once', async () => {
    const add = await api('POST', '/api/songs/add', { token: ownerToken, body: { artist: 'New Artist', title: 'New Song' } });
    assert.equal(add.status, 200, 'add: ' + JSON.stringify(add.data));
    const s = await search(venueB, 'new artist');
    assert.equal(s.data.source, 'songbook');
    assert.equal(s.data.items.length, 1);
    assert.equal(s.data.items[0].title, 'New Song');
    const statusA = await api('GET', venuePath(venueA, 'songbook'), { token: ownerToken });
    assert.equal(statusA.data.count, 3);
});

test('the book wins over a venue player catalog, and catalog pushes are never held back', async () => {
    const push = await api('POST', venuePath(venueB, 'player-catalog'), {
        token: ownerToken,
        body: { chunk: 0, totalChunks: 1, catalogVersion: 1, catalog: [{ trackId: 'lyrx:1', artist: 'Catalog Only', title: 'Catalog Song', key: '', genre: '' }] }
    });
    assert.equal(push.status, 200, 'catalog push: ' + JSON.stringify(push.data));
    assert.notEqual(push.data.keptSongbook, true, 'no keptSongbook holdback since the unification');

    const s = await search(venueB, 'catalog');
    assert.equal(s.data.source, 'songbook');
    assert.equal(s.data.items.length, 0, 'the catalog song stays hidden behind the book');
});

test('clearing the book empties it for every venue and singer search falls back to the catalog', async () => {
    const clear = await api('POST', venuePath(venueA, 'songbook/clear'), { token: ownerToken, body: {} });
    assert.equal(clear.status, 200);
    const statusB = await api('GET', venuePath(venueB, 'songbook'), { token: ownerToken });
    assert.equal(statusB.data.songbookSet, false);
    assert.equal(statusB.data.count, 0);

    // Venue B has a catalog: it answers again, with trackIds.
    let s = await search(venueB, 'catalog');
    assert.equal(s.data.source, 'player');
    assert.equal(s.data.items.length, 1);
    assert.equal(s.data.items[0].trackId, 'lyrx:1');

    // Venue A has no catalog and the book is empty.
    s = await search(venueA, 'celine');
    assert.equal(s.data.source, 'library');
    assert.equal(s.data.total, 0);
});

test('a legacy songbook catalog file is replaced by the next library push', async () => {
    const file = path.join(LIVE, 'players', String(venueB.id), 'player-catalog.json');
    const legacy = JSON.parse(fs.readFileSync(file, 'utf8'));
    legacy.source = 'songbook';
    legacy.songbookCount = legacy.catalog.length;
    fs.writeFileSync(file, JSON.stringify(legacy));

    const push = await api('POST', venuePath(venueB, 'player-catalog'), {
        token: ownerToken,
        body: { chunk: 0, totalChunks: 1, catalogVersion: 2, catalog: [{ trackId: 'lyrx:2', artist: 'Fresh', title: 'Fresh Song', key: '', genre: '' }] }
    });
    assert.equal(push.status, 200);
    const after = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(after.source, 'library');
    assert.equal(after.catalog.length, 1);
    assert.equal(after.catalog[0].trackId, 'lyrx:2');

    const s = await search(venueB, 'fresh');
    assert.equal(s.data.source, 'player');
    assert.equal(s.data.items[0].title, 'Fresh Song');
});
