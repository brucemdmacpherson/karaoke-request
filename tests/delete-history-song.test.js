// Per-song history delete: the dashboard singer detail view can
// already wipe a singer's ENTIRE history (delete-singer, v3.9.55);
// Bruce also needs to remove ONE song from a singer's history.
// Each song row in that view aggregates every entry for the singer
// with the same artist + title (the grouping GET /api/history
// uses), so deleting the song removes all of its entries at once:
// a song sung 2x is one row with a count of 2, and the whole row
// goes (the dashboard confirmation says so when the count is
// above 1). The endpoint is POST /api/history/delete-song.
//
// The delete is scoped strictly to that singer + that song in the
// host's history.json: the singer's other songs, other singers,
// the queue, and Tonight's Sung (a different store) must survive
// it, the removal must persist on disk and across a restart, and
// deleting a song the singer does not have is a no-op success
// that leaves the file intact.
//
// These tests boot a throwaway copy of the server (same pattern as
// delete-singer-history.test.js) and seed history through the
// player's attach events. Run with: npm test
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

async function findFile(name) {
    const hits = [];
    async function walk(dir) {
        for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
            const p = path.join(dir, e.name);
            if (e.isDirectory()) await walk(p);
            else if (e.name === name) hits.push(p);
        }
    }
    await walk(LIVE);
    return hits;
}

const venuePath = (suffix) => `/api/admin/venues/${encodeURIComponent(venueId)}/${suffix}`;
const pickPath = (name, initials, artist, title) =>
    venuePath('remembered-pick') + `?name=${encodeURIComponent(name)}&initials=${encodeURIComponent(initials)}&artist=${encodeURIComponent(artist)}&title=${encodeURIComponent(title)}`;

test.before(async () => {
    LIVE = await fsp.mkdtemp(path.join(os.tmpdir(), 'delete-song-live-'));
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

    // Seed history through the player's attach events: Will Singer
    // (WS) sang Dancing Queen TWICE (two queue items, so two
    // entries that aggregate into one row with a count of 2) and
    // Faithfully once; DJ Bruce (DB) sang one song. A player-sync
    // carrying the same songs fills Tonight's Sung, a different
    // store the delete must leave alone.
    const sungSeeds = [
        { queueId: 'q-will-1', singer: 'Will Singer', artist: 'ABBA', title: 'Dancing Queen', pitch: 0, trackId: 'lyrx:6' },
        { queueId: 'q-will-2', singer: 'Will Singer', artist: 'ABBA', title: 'Dancing Queen', pitch: 0 },
        { queueId: 'q-will-3', singer: 'Will Singer', artist: 'Journey', title: 'Faithfully', pitch: 0, trackId: 'lyrx:7' },
        { queueId: 'q-bruce-1', singer: 'DJ Bruce', artist: 'Four Seasons', title: "December '63 (Oh What A Night)", pitch: 0, trackId: 'lyrx:9' }
    ];
    r = await api('POST', venuePath('player-sync'), { token: ownerToken, body: { queue: [], sung: sungSeeds } });
    assert.equal(r.status, 200, 'seed player sync: ' + JSON.stringify(r.data));
    for (const seed of sungSeeds) {
        r = await api('POST', venuePath('player-history'), {
            token: ownerToken,
            body: { type: 'attach', queueId: seed.queueId, name: seed.singer, initials: seed.singer === 'Will Singer' ? 'WS' : 'DB', artist: seed.artist, title: seed.title, pitch: seed.pitch, trackId: seed.trackId }
        });
        assert.equal(r.status, 200, 'seed attach history: ' + JSON.stringify(r.data));
        assert.equal(r.data.recorded, true, 'attach recorded: ' + JSON.stringify(r.data));
    }
});

test.after(async () => {
    await stopLive();
    if (LIVE) await fsp.rm(LIVE, { recursive: true, force: true }).catch(() => {});
});

test('seeded history aggregates the twice-sung song into one row with a count of 2', async () => {
    const r = await api('GET', '/api/history', { token: ownerToken });
    assert.equal(r.status, 200);
    const will = r.data.find(s => s.name === 'Will Singer');
    assert.ok(will, 'Will Singer is in the history list');
    assert.equal(will.totalSongs, 2);
    assert.equal(will.totalSings, 3);
    const dq = will.songs.find(s => s.title === 'Dancing Queen');
    assert.ok(dq, 'Dancing Queen row exists');
    assert.equal(dq.totalCount, 2, 'the two entries aggregate into one row of 2');
    const bruce = r.data.find(s => s.name === 'DJ Bruce');
    assert.ok(bruce, 'DJ Bruce is in the history list');
    assert.equal(bruce.totalSings, 1);
    const pick = await api('GET', pickPath('Will Singer', 'WS', 'Journey', 'Faithfully'), { token: ownerToken });
    assert.equal(pick.status, 200);
    assert.equal(pick.data.found, true);
    assert.equal(pick.data.trackId, 'lyrx:7');
});

test('deleting one song removes its whole entry; the singer\'s other song and the other singer survive', async () => {
    const r = await api('POST', '/api/history/delete-song', { token: ownerToken, body: { name: 'Will Singer', initials: 'WS', artist: 'ABBA', title: 'Dancing Queen' } });
    assert.equal(r.status, 200, 'delete succeeds: ' + JSON.stringify(r.data));
    assert.equal(r.data.success, true);
    assert.equal(r.data.removed, 2, 'both Dancing Queen entries were removed, the whole aggregated row');

    const hist = await api('GET', '/api/history', { token: ownerToken });
    assert.equal(hist.status, 200);
    const will = hist.data.find(s => s.name === 'Will Singer');
    assert.ok(will, 'Will is still in the history list with his other song');
    assert.equal(will.totalSongs, 1, 'unique count recomputed');
    assert.equal(will.totalSings, 1, 'total count recomputed');
    assert.equal(will.songs.length, 1);
    assert.equal(will.songs[0].title, 'Faithfully');
    const bruce = hist.data.find(s => s.name === 'DJ Bruce');
    assert.ok(bruce, 'DJ Bruce is untouched');
    assert.equal(bruce.totalSings, 1);
    assert.equal(bruce.songs[0].title, "December '63 (Oh What A Night)");

    // Tonight's sung list (the player's sung record) is a different
    // store and must be untouched: all four sung entries remain.
    const stateFiles = await findFile('player-state.json');
    assert.equal(stateFiles.length, 1);
    const playerState = JSON.parse(await fsp.readFile(stateFiles[0], 'utf8'));
    assert.equal(playerState.sung.length, 4, 'tonight\'s sung list still holds all four songs');

    // The deleted song no longer feeds the add-from-history pick;
    // the surviving song's pick still works, and the public lookup
    // shows only the surviving song.
    const gonePick = await api('GET', pickPath('Will Singer', 'WS', 'ABBA', 'Dancing Queen'), { token: ownerToken });
    assert.equal(gonePick.status, 200);
    assert.equal(gonePick.data.found, false, 'remembered pick no longer offers the deleted song');
    const keptPick = await api('GET', pickPath('Will Singer', 'WS', 'Journey', 'Faithfully'), { token: ownerToken });
    assert.equal(keptPick.status, 200);
    assert.equal(keptPick.data.found, true, 'the surviving song\'s pick still works');
    assert.equal(keptPick.data.trackId, 'lyrx:7');
    const mine = await api('GET', `/api/my-history?name=${encodeURIComponent('Will Singer')}&initials=WS&venueId=${encodeURIComponent(venueId)}`);
    assert.equal(mine.status, 200);
    assert.equal(mine.data.found, true);
    assert.deepEqual(mine.data.songs.map(s => s.title), ['Faithfully'], 'public history shows only the surviving song');
});

test('deleting a song that is not in that singer\'s history is a no-op success and changes nothing', async () => {
    // A song the singer never sang.
    let r = await api('POST', '/api/history/delete-song', { token: ownerToken, body: { name: 'Will Singer', initials: 'WS', artist: 'ABBA', title: 'Waterloo' } });
    assert.equal(r.status, 200);
    assert.equal(r.data.removed, 0);
    // Another singer's song, named under Will: must not reach
    // across singers.
    r = await api('POST', '/api/history/delete-song', { token: ownerToken, body: { name: 'Will Singer', initials: 'WS', artist: 'Four Seasons', title: "December '63 (Oh What A Night)" } });
    assert.equal(r.status, 200);
    assert.equal(r.data.removed, 0, 'a song belonging to another singer is not removed');
    // The already-deleted song, sent again by a stale panel.
    r = await api('POST', '/api/history/delete-song', { token: ownerToken, body: { name: 'Will Singer', initials: 'WS', artist: 'ABBA', title: 'Dancing Queen' } });
    assert.equal(r.status, 200);
    assert.equal(r.data.removed, 0);

    const hist = await api('GET', '/api/history', { token: ownerToken });
    assert.equal(hist.status, 200, 'history still reads cleanly after the no-op deletes');
    assert.equal(hist.data.length, 2);
    assert.equal(hist.data.find(s => s.name === 'Will Singer').totalSings, 1);
    assert.equal(hist.data.find(s => s.name === 'DJ Bruce').totalSings, 1);
});

test('a delete-song with any missing field is refused and changes nothing', async () => {
    const bodies = [
        {},
        { initials: 'WS', artist: 'Journey', title: 'Faithfully' },
        { name: 'Will Singer', artist: 'Journey', title: 'Faithfully' },
        { name: 'Will Singer', initials: 'WS', title: 'Faithfully' },
        { name: 'Will Singer', initials: 'WS', artist: 'Journey' }
    ];
    for (const body of bodies) {
        const r = await api('POST', '/api/history/delete-song', { token: ownerToken, body });
        assert.equal(r.status, 400, 'refused: ' + JSON.stringify(body));
    }
    const hist = await api('GET', '/api/history', { token: ownerToken });
    assert.equal(hist.data.length, 2);
    assert.equal(hist.data.find(s => s.name === 'Will Singer').totalSings, 1, 'Will\'s history is unchanged');
});

test('deleting the singer\'s last song leaves a clean empty history for them, persisted across a restart', async () => {
    const r = await api('POST', '/api/history/delete-song', { token: ownerToken, body: { name: 'Will Singer', initials: 'WS', artist: 'Journey', title: 'Faithfully' } });
    assert.equal(r.status, 200);
    assert.equal(r.data.removed, 1);

    const hist = await api('GET', '/api/history', { token: ownerToken });
    assert.equal(hist.status, 200);
    assert.equal(hist.data.find(s => s.name === 'Will Singer'), undefined, 'Will no longer appears once his last song is gone');
    assert.equal(hist.data.length, 1);
    assert.equal(hist.data[0].name, 'DJ Bruce');

    const files = await findFile('history.json');
    assert.equal(files.length, 1);
    const stored = JSON.parse(await fsp.readFile(files[0], 'utf8'));
    assert.ok(Array.isArray(stored), 'history.json is still a valid array');
    assert.equal(stored.length, 1, 'only DJ Bruce\'s entry remains on disk');
    assert.equal(stored[0].name, 'DJ Bruce');

    await stopLive();
    await startLive();
    const login = await api('POST', '/api/auth', { body: { username: 'owner', password: 'eight888' } });
    assert.equal(login.status, 200, 'login after restart: ' + JSON.stringify(login.data));
    ownerToken = login.data.token;
    const after = await api('GET', '/api/history', { token: ownerToken });
    assert.equal(after.status, 200);
    assert.equal(after.data.length, 1, 'after restart only DJ Bruce remains');
    assert.equal(after.data[0].name, 'DJ Bruce');
});

test('a song on a blank-key or name-only history row deletes by its stored (empty) values', async () => {
    // Same Dec 7, 2026 ruling as delete-singer: a record stored
    // with a blank name and/or blank initials must still be
    // deletable from the dashboard, by the values it was stored
    // with. Seed both shapes through the player's attach events.
    const seeds = [
        { queueId: 'q-blank-1', name: '', initials: '', artist: 'ABBA', title: 'Waterloo', pitch: 0 },
        { queueId: 'q-solo-1', name: 'Solo Name', initials: '', artist: 'Journey', title: 'Open Arms', pitch: 0 }
    ];
    for (const seed of seeds) {
        const r = await api('POST', venuePath('player-history'), {
            token: ownerToken,
            body: { type: 'attach', queueId: seed.queueId, name: seed.name, initials: seed.initials, artist: seed.artist, title: seed.title, pitch: seed.pitch }
        });
        assert.equal(r.status, 200, 'seed attach: ' + JSON.stringify(r.data));
        assert.equal(r.data.recorded, true, 'attach recorded: ' + JSON.stringify(r.data));
    }
    let hist = await api('GET', '/api/history', { token: ownerToken });
    assert.equal(hist.status, 200);
    assert.ok(hist.data.find(s => s.name === '' && s.initials === ''), 'the blank-key group is listed');
    assert.ok(hist.data.find(s => s.name === 'Solo Name' && s.initials === ''), 'the name-only singer is listed');

    // The blank key must not reach a NAMED singer's song.
    let r = await api('POST', '/api/history/delete-song', { token: ownerToken, body: { name: '', initials: '', artist: 'Four Seasons', title: "December '63 (Oh What A Night)" } });
    assert.equal(r.status, 200);
    assert.equal(r.data.removed, 0, 'the blank key does not over-match onto DJ Bruce\'s song');

    // Delete the blank-key row's song by its stored values.
    r = await api('POST', '/api/history/delete-song', { token: ownerToken, body: { name: '', initials: '', artist: 'ABBA', title: 'Waterloo' } });
    assert.equal(r.status, 200, 'blank-key delete-song succeeds: ' + JSON.stringify(r.data));
    assert.equal(r.data.removed, 1);
    hist = await api('GET', '/api/history', { token: ownerToken });
    assert.equal(hist.data.find(s => s.name === '' && s.initials === ''), undefined, 'blank-key group is gone once its only song is deleted');
    assert.ok(hist.data.find(s => s.name === 'Solo Name'), 'Solo Name survives');

    // And the name-with-empty-initials row.
    r = await api('POST', '/api/history/delete-song', { token: ownerToken, body: { name: 'Solo Name', initials: '', artist: 'Journey', title: 'Open Arms' } });
    assert.equal(r.status, 200);
    assert.equal(r.data.removed, 1);
    hist = await api('GET', '/api/history', { token: ownerToken });
    assert.equal(hist.data.find(s => s.name === 'Solo Name'), undefined, 'Solo Name is gone');
    assert.equal(hist.data.length, 1, 'only DJ Bruce remains');
    assert.equal(hist.data[0].name, 'DJ Bruce');
});

test('dashboard wiring: each song row carries a delete control that confirms (naming the count) before it sends', () => {
    const admin = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
    // The per-song delete button is rendered with each song row in
    // the singer detail list.
    const renderStart = admin.indexOf('function renderSingerDetailList()');
    assert.ok(renderStart !== -1, 'renderSingerDetailList exists');
    const renderFn = admin.slice(renderStart, admin.indexOf('async function deleteHistorySong', renderStart));
    assert.ok(renderFn.includes('deleteHistorySong(this.dataset'), 'each song row wires its delete button to the handler');
    assert.ok(renderFn.includes('data-count='), 'the row passes the song\'s sung count to the handler');

    // The handler confirms first, and only sends after the guard;
    // for a multi-sing song the confirmation says the whole entry
    // goes, so the count is not a surprise.
    const fnStart = admin.indexOf('async function deleteHistorySong(');
    assert.ok(fnStart !== -1, 'deleteHistorySong handler exists');
    const fn = admin.slice(fnStart, admin.indexOf('\n        }', fnStart));
    const confirmAt = fn.indexOf('askConfirm(');
    const fetchAt = fn.indexOf("adminFetch('/api/history/delete-song'");
    assert.ok(confirmAt !== -1, 'handler asks for confirmation');
    assert.ok(fetchAt !== -1, 'handler calls the delete-song endpoint');
    assert.ok(confirmAt < fetchAt, 'confirmation comes before the request');
    assert.ok(fn.includes('if (!(await askConfirm(') && fn.includes('return'), 'a cancelled in-page confirmation returns without sending (Dec 8, 2026: no native dialogs)');
    assert.ok(fn.includes('whole entry'), 'the confirmation warns that a multi-sing song loses its whole entry');
    assert.ok(fn.includes('${title}'), 'the confirmation names the song');

    const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    assert.ok(server.includes("app.post('/api/history/delete-song', requireAdmin"), 'server route exists and is admin-only');
});
