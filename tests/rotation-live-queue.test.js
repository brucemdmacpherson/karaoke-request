// /api/rotation serves the LIVE queue (Dec 8, 2026): for a
// browser-player venue the queue lives in the shared
// player-state file, but the public rotation endpoint kept
// reading the host's local queue, which stays empty once the
// player runs the show. Bruce's Dec 8, 2026 live check: two
// songs in the queue, https://turnitupent.us/queue showed
// nothing, and GET /api/rotation returned [] while
// players/<venueId>/player-state.json held the real queue.
// The endpoint now reads the shared file for player venues
// (same current-rotation slice the dashboard shows: current
// rotation only, paused singers hidden, an End of Rotation
// marker when a later rotation is waiting), and keeps the
// local queue as the source for venues with no player.
// These tests boot a throwaway copy of the server (same
// pattern as direct-insert.test.js) and drive the real HTTP
// endpoint, writing the shared queue file directly because
// the file is the source under test. Run with: npm test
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

function writePlayerState(queue, currentRotation) {
    const saved = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    saved.queue = queue;
    saved.currentRotation = currentRotation;
    fs.writeFileSync(stateFile(), JSON.stringify(saved, null, 2));
}

const row = (singer, initials, rotation, paused) => ({
    queueId: 'q-' + singer, trackId: 'lib:x', artist: 'Some Artist', title: 'Some Song',
    singer, initials, kind: 'cdg', rotation, paused: !!paused, singers: 1, pitch: 0
});

test.before(async () => {
    LIVE = await fsp.mkdtemp(path.join(os.tmpdir(), 'rotation-live-'));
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
        if (listening) { base = 'http://127.0.0.1:' + listening[1]; break; }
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

test('no player yet: the local (empty) queue answers, an empty rotation', async () => {
    const r = await api('GET', '/api/rotation?venueId=' + encodeURIComponent(venueId));
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, []);
});

test('player venue: the rotation comes from the shared queue file, current rotation only', async () => {
    // Turn the browser player on for the venue (creates the
    // shared player-state file and the venue flag).
    let r = await api('POST', venuePath('player-sync'), { token: ownerToken, body: { queue: [] } });
    assert.equal(r.status, 200, 'player sync: ' + JSON.stringify(r.data));
    assert.equal(r.data.browserPlayer, true);
    writePlayerState([
        row('Jordan', 'JV', 1, false),
        row('Paused Pat', 'PP', 1, true),
        row('Second Sue', 'SS', 1, false),
        row('Next Round Ned', 'NN', 2, false)
    ], 1);
    r = await api('GET', '/api/rotation?venueId=' + encodeURIComponent(venueId));
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, [
        { position: 1, name: 'Jordan' },
        { position: 2, name: 'Second Sue' },
        { position: null, name: '--- End of Rotation ---', isMarker: true }
    ], 'current rotation only, paused hidden, later rotation marked: ' + JSON.stringify(r.data));
});

test('the venue code resolves to the same live rotation', async () => {
    const r = await api('GET', '/api/rotation?code=' + encodeURIComponent(venueCode));
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.map(x => x.name), ['Jordan', 'Second Sue', '--- End of Rotation ---']);
});

test('advancing the current rotation in the file moves the public slice with it', async () => {
    writePlayerState([
        row('Jordan', 'JV', 1, false),
        row('Next Round Ned', 'NN', 2, false)
    ], 2);
    const r = await api('GET', '/api/rotation?venueId=' + encodeURIComponent(venueId));
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, [{ position: 1, name: 'Next Round Ned' }]);
});

test('initials ride along only when the host enabled them on the public queue', async () => {
    writePlayerState([row('Jordan', 'JV', 1, false)], 1);
    let r = await api('GET', '/api/rotation?venueId=' + encodeURIComponent(venueId));
    assert.deepEqual(r.data, [{ position: 1, name: 'Jordan' }], 'initials hidden by default');
    r = await api('POST', '/api/admin/settings', { token: ownerToken, body: { showInitialsOnQueue: true } });
    assert.equal(r.status, 200, 'settings write: ' + JSON.stringify(r.data));
    r = await api('GET', '/api/rotation?venueId=' + encodeURIComponent(venueId));
    assert.deepEqual(r.data, [{ position: 1, name: 'Jordan', initials: 'JV' }], 'initials shown once enabled');
});
