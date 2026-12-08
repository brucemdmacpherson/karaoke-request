// v3.9.55: delete one singer's whole song history from the
// dashboard. Bruce asked for a button that deletes a person's song
// history. The button lives on the singer detail view in the
// dashboard History modal (the place an operator looks at one
// singer's past songs), asks for confirmation naming the singer
// first (the Clear All History pattern), and calls
// POST /api/history/delete-singer.
//
// The per-person history and the global history are the SAME store:
// the host's history.json holds one flat array of sung entries for
// every singer. The delete is scoped strictly to the named singer's
// entries (name + initials, the key every history view groups by),
// so other singers, the queue, Tonight's Rotation, and tonight's
// sung list must all survive it, and the removal must persist on
// disk and across a restart.
//
// These tests boot a throwaway copy of the server (same pattern as
// phantom-queue.test.js) and seed history through the player's
// attach events (the player-history endpoint); a player-sync with
// the same songs in its sung list fills Tonight's Sung, which is
// a different store. Run with: npm test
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

test.before(async () => {
    LIVE = await fsp.mkdtemp(path.join(os.tmpdir(), 'delete-history-live-'));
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

    // Seed two singers' history through the player's attach
    // events: Will Singer (WS) has two songs attached, DJ Bruce
    // (DB) one. A player-sync carrying the same songs in its sung
    // list fills the player's sung record (Tonight's Sung), which
    // the delete must leave alone; the sync itself records no
    // history any more.
    r = await api('POST', venuePath('player-sync'), {
        token: ownerToken,
        body: {
            queue: [],
            sung: [
                { queueId: 'q-will-1', singer: 'Will Singer', artist: 'ABBA', title: 'Dancing Queen', pitch: 0, trackId: 'lyrx:6' },
                { queueId: 'q-will-2', singer: 'Will Singer', artist: 'Journey', title: 'Faithfully', pitch: 0 },
                { queueId: 'q-bruce-1', singer: 'DJ Bruce', artist: 'Four Seasons', title: "December '63 (Oh What A Night)", pitch: 0, trackId: 'lyrx:9' }
            ]
        }
    });
    assert.equal(r.status, 200, 'seed player sync: ' + JSON.stringify(r.data));
    const attachSeeds = [
        { queueId: 'q-will-1', name: 'Will Singer', initials: 'WS', artist: 'ABBA', title: 'Dancing Queen', pitch: 0, trackId: 'lyrx:6' },
        { queueId: 'q-will-2', name: 'Will Singer', initials: 'WS', artist: 'Journey', title: 'Faithfully', pitch: 0 },
        { queueId: 'q-bruce-1', name: 'DJ Bruce', initials: 'DB', artist: 'Four Seasons', title: "December '63 (Oh What A Night)", pitch: 0, trackId: 'lyrx:9' }
    ];
    for (const seed of attachSeeds) {
        r = await api('POST', venuePath('player-history'), { token: ownerToken, body: { type: 'attach', ...seed } });
        assert.equal(r.status, 200, 'seed attach history: ' + JSON.stringify(r.data));
        assert.equal(r.data.recorded, true, 'attach recorded: ' + JSON.stringify(r.data));
    }
});

test.after(async () => {
    await stopLive();
    if (LIVE) await fsp.rm(LIVE, { recursive: true, force: true }).catch(() => {});
});

test('seeded history shows both singers, aggregated per person', async () => {
    const r = await api('GET', '/api/history', { token: ownerToken });
    assert.equal(r.status, 200);
    const will = r.data.find(s => s.name === 'Will Singer');
    const bruce = r.data.find(s => s.name === 'DJ Bruce');
    assert.ok(will, 'Will Singer is in the history list');
    assert.equal(will.initials, 'WS');
    assert.equal(will.totalSings, 2);
    assert.equal(will.totalSongs, 2);
    assert.ok(bruce, 'DJ Bruce is in the history list');
    assert.equal(bruce.totalSings, 1);
    // The remembered pick (the add-from-history shortcut) sees Will's file.
    const pick = await api('GET', venuePath('remembered-pick') + '?name=Will%20Singer&initials=WS&artist=ABBA&title=Dancing%20Queen', { token: ownerToken });
    assert.equal(pick.status, 200);
    assert.equal(pick.data.found, true);
    assert.equal(pick.data.trackId, 'lyrx:6');
});

test('deleting one singer removes only their entries; sung list and the other singer survive', async () => {
    const r = await api('POST', '/api/history/delete-singer', { token: ownerToken, body: { name: 'Will Singer', initials: 'WS' } });
    assert.equal(r.status, 200, 'delete succeeds: ' + JSON.stringify(r.data));
    assert.equal(r.data.success, true);
    assert.equal(r.data.removed, 2, 'both of Will\'s entries were removed');

    const hist = await api('GET', '/api/history', { token: ownerToken });
    assert.equal(hist.status, 200);
    assert.equal(hist.data.find(s => s.name === 'Will Singer'), undefined, 'Will is gone from the history list');
    const bruce = hist.data.find(s => s.name === 'DJ Bruce');
    assert.ok(bruce, 'DJ Bruce is still there');
    assert.equal(bruce.totalSings, 1);
    assert.equal(bruce.songs[0].title, "December '63 (Oh What A Night)");

    // Tonight's sung list (the player's sung record) is a different
    // store and must be untouched: all three sung entries remain.
    const stateFiles = await findFile('player-state.json');
    assert.equal(stateFiles.length, 1);
    const playerState = JSON.parse(await fsp.readFile(stateFiles[0], 'utf8'));
    assert.equal(playerState.sung.length, 3, 'tonight\'s sung list still holds all three songs');

    // The add-from-history flow no longer offers Will's old songs:
    // no remembered pick, and the public lookup finds nothing.
    const pick = await api('GET', venuePath('remembered-pick') + '?name=Will%20Singer&initials=WS&artist=ABBA&title=Dancing%20Queen', { token: ownerToken });
    assert.equal(pick.status, 200);
    assert.equal(pick.data.found, false, 'remembered pick no longer offers Will\'s song');
    const mine = await api('GET', `/api/my-history?name=${encodeURIComponent('Will Singer')}&initials=WS&venueId=${encodeURIComponent(venueId)}`);
    assert.equal(mine.status, 200);
    assert.equal(mine.data.found, false, 'public history lookup returns nothing for Will');
    assert.deepEqual(mine.data.songs, []);
});

test('the deletion is persisted in history.json and survives a restart', async () => {
    const files = await findFile('history.json');
    assert.equal(files.length, 1);
    const stored = JSON.parse(await fsp.readFile(files[0], 'utf8'));
    assert.ok(Array.isArray(stored));
    assert.equal(stored.length, 1, 'only one entry remains on disk');
    assert.equal(stored[0].name, 'DJ Bruce');

    await stopLive();
    await startLive();
    const login = await api('POST', '/api/auth', { body: { username: 'owner', password: 'eight888' } });
    assert.equal(login.status, 200, 'login after restart: ' + JSON.stringify(login.data));
    ownerToken = login.data.token;
    const hist = await api('GET', '/api/history', { token: ownerToken });
    assert.equal(hist.status, 200);
    assert.equal(hist.data.length, 1, 'after restart only DJ Bruce remains');
    assert.equal(hist.data[0].name, 'DJ Bruce');
});

test('a delete with a missing name or initials FIELD is refused and changes nothing', async () => {
    // The fields must be present as strings; what changed on
    // Dec 7, 2026 is that their VALUES may be empty (see the
    // blank-key test below). A body missing a field entirely is
    // malformed and still refused.
    for (const body of [{}, { name: 'DJ Bruce' }, { initials: 'DB' }]) {
        const r = await api('POST', '/api/history/delete-singer', { token: ownerToken, body });
        assert.equal(r.status, 400, 'refused: ' + JSON.stringify(body));
    }
    const hist = await api('GET', '/api/history', { token: ownerToken });
    assert.equal(hist.data.length, 1);
    assert.equal(hist.data[0].totalSings, 1, 'DJ Bruce\'s history is unchanged');
});

test('deleting a singer with no history is a no-op success', async () => {
    const r = await api('POST', '/api/history/delete-singer', { token: ownerToken, body: { name: 'Nobody Here', initials: 'NH' } });
    assert.equal(r.status, 200);
    assert.equal(r.data.removed, 0);
    const hist = await api('GET', '/api/history', { token: ownerToken });
    assert.equal(hist.data.length, 1);
});

test('blank-key and name-only history rows are listed, and delete by their stored (empty) values', async () => {
    // Records stored with no singer at all (blank name AND
    // initials, from songs queued with nobody attached) and with
    // a name but no initials used to be undeletable: the endpoint
    // refused any delete without a non-empty name and initials.
    // Bruce, Dec 7, 2026: the dashboard deletes the record it
    // displays; name + initials are only the singer-side lookup
    // key. Seed both shapes through the player's attach events,
    // plus a second DJ Bruce under different initials to prove
    // same-name records stay distinct.
    const seeds = [
        { queueId: 'q-blank-1', name: '', initials: '', artist: 'ABBA', title: 'Waterloo', pitch: 0 },
        { queueId: 'q-solo-1', name: 'Solo Name', initials: '', artist: 'Journey', title: 'Open Arms', pitch: 0 },
        { queueId: 'q-bruce-2', name: 'DJ Bruce', initials: 'DX', artist: 'ABBA', title: 'Fernando', pitch: 0 }
    ];
    for (const seed of seeds) {
        const r = await api('POST', venuePath('player-history'), { token: ownerToken, body: { type: 'attach', ...seed } });
        assert.equal(r.status, 200, 'seed attach: ' + JSON.stringify(r.data));
        assert.equal(r.data.recorded, true, 'attach recorded: ' + JSON.stringify(r.data));
    }
    let hist = await api('GET', '/api/history', { token: ownerToken });
    assert.equal(hist.status, 200);
    const blank = hist.data.find(s => s.name === '' && s.initials === '');
    assert.ok(blank, 'the blank-key group is listed');
    assert.equal(blank.totalSings, 1);
    const solo = hist.data.find(s => s.name === 'Solo Name');
    assert.ok(solo, 'the name-only singer is listed');
    assert.equal(solo.initials, '');

    // An empty-initials delete for a name that has no such
    // record removes nothing: DJ Bruce exists under DB and DX,
    // never under ''.
    let r = await api('POST', '/api/history/delete-singer', { token: ownerToken, body: { name: 'DJ Bruce', initials: '' } });
    assert.equal(r.status, 200);
    assert.equal(r.data.removed, 0, 'no over-match onto the named singer\'s keyed records');

    // The blank-key group deletes by its stored empty values,
    // and only that group goes.
    r = await api('POST', '/api/history/delete-singer', { token: ownerToken, body: { name: '', initials: '' } });
    assert.equal(r.status, 200, 'blank-key delete succeeds: ' + JSON.stringify(r.data));
    assert.equal(r.data.removed, 1);
    hist = await api('GET', '/api/history', { token: ownerToken });
    assert.equal(hist.data.find(s => s.name === '' && s.initials === ''), undefined, 'blank-key group is gone');
    assert.ok(hist.data.find(s => s.name === 'Solo Name'), 'Solo Name survives the blank-key delete');
    assert.equal(hist.data.filter(s => s.name === 'DJ Bruce').length, 2, 'both DJ Bruce keys survive');

    // The name-with-empty-initials singer deletes the same way.
    r = await api('POST', '/api/history/delete-singer', { token: ownerToken, body: { name: 'Solo Name', initials: '' } });
    assert.equal(r.status, 200);
    assert.equal(r.data.removed, 1);
    hist = await api('GET', '/api/history', { token: ownerToken });
    assert.equal(hist.data.find(s => s.name === 'Solo Name'), undefined, 'Solo Name is gone');

    // Same name, different initials stay distinct: deleting DX
    // leaves DB (the singer every earlier test used) untouched.
    r = await api('POST', '/api/history/delete-singer', { token: ownerToken, body: { name: 'DJ Bruce', initials: 'DX' } });
    assert.equal(r.status, 200);
    assert.equal(r.data.removed, 1);
    hist = await api('GET', '/api/history', { token: ownerToken });
    const bruces = hist.data.filter(s => s.name === 'DJ Bruce');
    assert.equal(bruces.length, 1, 'only one DJ Bruce key remains');
    assert.equal(bruces[0].initials, 'DB');
    assert.equal(bruces[0].totalSings, 1);
});

test('dashboard wiring: the button sits on the singer detail view and confirms before it sends', () => {
    const admin = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
    // The button is inside the singer detail modal (the per-person
    // history view), after the modal opens and before it closes.
    const modalStart = admin.indexOf('id="singerDetailModal"');
    const modalEnd = admin.indexOf('SINGER MODE MODAL');
    assert.ok(modalStart !== -1 && modalEnd > modalStart, 'singer detail modal found');
    const modal = admin.slice(modalStart, modalEnd);
    assert.ok(modal.includes('onclick="deleteSingerHistory()"'), 'delete button is on the singer detail view');
    assert.ok(modal.includes('Delete history'), 'button is labeled Delete history');

    // The handler confirms first, naming the singer, and the
    // request is only reachable after the confirm guard: a
    // cancelled confirmation returns early and changes nothing.
    const fnStart = admin.indexOf('async function deleteSingerHistory()');
    assert.ok(fnStart !== -1, 'deleteSingerHistory handler exists');
    const fn = admin.slice(fnStart, admin.indexOf('\n        }', fnStart));
    const confirmAt = fn.indexOf('askConfirm(');
    const fetchAt = fn.indexOf("adminFetch('/api/history/delete-singer'");
    assert.ok(confirmAt !== -1, 'handler asks for confirmation');
    assert.ok(fetchAt !== -1, 'handler calls the delete endpoint');
    assert.ok(confirmAt < fetchAt, 'confirmation comes before the request');
    assert.ok(fn.includes('if (!(await askConfirm(') && fn.includes('return'), 'a cancelled in-page confirmation returns without sending (Dec 8, 2026: no native dialogs)');
    // The confirmation names the singer through singerLabel, so
    // a blank-key singer reads "Unknown singer" instead of a
    // bare " ()" (the label replaced the raw `${name} (${initials})`
    // interpolation when blank-key deletes landed).
    assert.ok(fn.includes('singerLabel(name, initials)'), 'the confirmation names the singer via singerLabel');

    const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    assert.ok(server.includes("app.post('/api/history/delete-singer', requireAdmin"), 'server route exists and is admin-only');
});
