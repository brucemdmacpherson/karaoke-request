// Attach-based singer history for the browser player: the
// history entry is written when a track is ATTACHED to a queue
// item (the player-history endpoint's attach event), updated in
// place when the item's track changes, removed only when the
// item is manually deleted from the queue, and left alone when
// the item leaves the queue any other way. The player-sync sung
// list no longer records history. Initials are stored exactly
// as the player sends them (entered by the singer or the host);
// the server never derives them from the name on this path.
//
// These tests boot a throwaway copy of the server (same pattern
// as delete-singer-history.test.js) and drive the real HTTP
// endpoints. Run with: npm test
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

const venuePath = (suffix) => `/api/admin/venues/${encodeURIComponent(venueId)}/${suffix}`;
const historyEvent = (body) => api('POST', venuePath('player-history'), { token: ownerToken, body });

// The aggregated History view for one singer+song, or undefined.
async function historySong(name, artist, title) {
    const r = await api('GET', '/api/history', { token: ownerToken });
    assert.equal(r.status, 200, 'history list: ' + JSON.stringify(r.data));
    const singer = (r.data || []).find(s => s.name === name);
    if (!singer) return undefined;
    return (singer.songs || []).find(s => s.artist === artist && s.title === title);
}

test.before(async () => {
    LIVE = await fsp.mkdtemp(path.join(os.tmpdir(), 'history-attach-live-'));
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
    // Turn the browser player on for the venue.
    r = await api('POST', venuePath('player-sync'), { token: ownerToken, body: { queue: [] } });
    assert.equal(r.status, 200, 'player sync: ' + JSON.stringify(r.data));
});

test.after(async () => {
    await stopLive();
    if (LIVE) await fsp.rm(LIVE, { recursive: true, force: true }).catch(() => {});
});

test('the player-history endpoint requires admin and a queueId', async () => {
    let r = await api('POST', venuePath('player-history'), { body: { type: 'attach', queueId: 'q-x' } });
    assert.equal(r.status, 401, 'no token is refused: ' + r.status);
    r = await historyEvent({ type: 'attach', name: 'No Queue' });
    assert.equal(r.status, 400, 'a missing queueId is refused: ' + JSON.stringify(r.data));
    r = await historyEvent({ type: 'bogus', queueId: 'q-x' });
    assert.equal(r.status, 400, 'an unknown event type is refused: ' + JSON.stringify(r.data));
});

test('attach creates the entry at once, initials exactly as entered', async () => {
    // "Dave J Brown" derived would be "DB"; the entered "DJB"
    // must survive unchanged.
    const r = await historyEvent({ type: 'attach', queueId: 'q-h1', name: 'Dave J Brown', initials: 'DJB', artist: 'Hist Artist', title: 'Hist Song', pitch: 2, singers: 1, trackId: 'lyrx:42', filePath: '/music/hist.zip' });
    assert.equal(r.status, 200, 'attach: ' + JSON.stringify(r.data));
    assert.equal(r.data.recorded, true);
    const song = await historySong('Dave J Brown', 'Hist Artist', 'Hist Song');
    assert.ok(song, 'the entry exists immediately, before any playback');
    assert.equal(song.totalCount, 1);
    const hist = await api('GET', '/api/history', { token: ownerToken });
    const singer = hist.data.find(s => s.name === 'Dave J Brown');
    assert.equal(singer.initials, 'DJB', 'initials stored as entered, never re-derived');
    // The remembered pick sees the attached file.
    const pick = await api('GET', venuePath('remembered-pick') + '?name=Dave%20J%20Brown&initials=DJB&artist=Hist%20Artist&title=Hist%20Song', { token: ownerToken });
    assert.equal(pick.data.found, true, 'remembered pick finds the attached track');
    assert.equal(pick.data.trackId, 'lyrx:42');
});

test('a repeated attach for the same queue item does not duplicate', async () => {
    const r = await historyEvent({ type: 'attach', queueId: 'q-h1', name: 'Dave J Brown', initials: 'DJB', artist: 'Hist Artist', title: 'Hist Song', pitch: 2, trackId: 'lyrx:42' });
    assert.equal(r.status, 200);
    const song = await historySong('Dave J Brown', 'Hist Artist', 'Hist Song');
    assert.equal(song.totalCount, 1, 'still one entry for the queue item');
});

test('a second queue item for the same song is a second entry', async () => {
    const r = await historyEvent({ type: 'attach', queueId: 'q-h2', name: 'Dave J Brown', initials: 'DJB', artist: 'Hist Artist', title: 'Hist Song', pitch: 0, trackId: 'lyrx:42' });
    assert.equal(r.status, 200);
    const song = await historySong('Dave J Brown', 'Hist Artist', 'Hist Song');
    assert.equal(song.totalCount, 2, 'two performances, two entries');
    // Clean q-h2 back off so later counts stay simple.
    const d = await historyEvent({ type: 'manual-delete', queueId: 'q-h2' });
    assert.equal(d.data.removed, 1);
    const after = await historySong('Dave J Brown', 'Hist Artist', 'Hist Song');
    assert.equal(after.totalCount, 1);
});

test('track-changed updates the same entry, never a second one', async () => {
    const r = await historyEvent({ type: 'track-changed', queueId: 'q-h1', name: 'Dave J Brown', initials: 'DJB', artist: 'Hist Artist', title: 'Hist Song (Alt Take)', pitch: 2, trackId: 'lyrx:43' });
    assert.equal(r.status, 200, 'track-changed: ' + JSON.stringify(r.data));
    const oldSong = await historySong('Dave J Brown', 'Hist Artist', 'Hist Song');
    assert.equal(oldSong, undefined, 'the entry no longer shows the old track');
    const newSong = await historySong('Dave J Brown', 'Hist Artist', 'Hist Song (Alt Take)');
    assert.ok(newSong, 'the same entry now shows the new track');
    assert.equal(newSong.totalCount, 1, 'no second entry was created');
    const pick = await api('GET', venuePath('remembered-pick') + '?name=Dave%20J%20Brown&initials=DJB&artist=Hist%20Artist&title=' + encodeURIComponent('Hist Song (Alt Take)'), { token: ownerToken });
    assert.equal(pick.data.found, true);
    assert.equal(pick.data.trackId, 'lyrx:43', 'the remembered pick follows the new track');
});

test('a player-sync sung list records nothing and removes nothing', async () => {
    // The item is sung (organic clear): it appears in the sync's
    // sung list. Its attach entry must stay, and a sung entry
    // for a queue item that was never attached must NOT create
    // history (the old diff path is gone).
    const r = await api('POST', venuePath('player-sync'), {
        token: ownerToken,
        body: {
            queue: [],
            sung: [
                { queueId: 'q-h1', singer: 'Dave J Brown', artist: 'Hist Artist', title: 'Hist Song (Alt Take)', pitch: 2, trackId: 'lyrx:43' },
                { queueId: 'q-never-attached', singer: 'Ghost Singer', artist: 'Ghost Artist', title: 'Ghost Song', pitch: 0, trackId: 'lyrx:99' }
            ]
        }
    });
    assert.equal(r.status, 200, 'sync: ' + JSON.stringify(r.data));
    const song = await historySong('Dave J Brown', 'Hist Artist', 'Hist Song (Alt Take)');
    assert.ok(song, 'the sung item keeps its attach entry');
    assert.equal(song.totalCount, 1, 'the sync did not record it a second time');
    const ghost = await historySong('Ghost Singer', 'Ghost Artist', 'Ghost Song');
    assert.equal(ghost, undefined, 'an unattached sung entry creates no history');
});

test('manual-delete removes exactly that queue item entry', async () => {
    const r = await historyEvent({ type: 'manual-delete', queueId: 'q-h1' });
    assert.equal(r.status, 200);
    assert.equal(r.data.removed, 1, 'one entry removed');
    const song = await historySong('Dave J Brown', 'Hist Artist', 'Hist Song (Alt Take)');
    assert.equal(song, undefined, 'the entry is gone');
    const again = await historyEvent({ type: 'manual-delete', queueId: 'q-h1' });
    assert.equal(again.data.removed, 0, 'a repeated delete is a no-op');
});

test('attach with no initials stores none (never derived)', async () => {
    const r = await historyEvent({ type: 'attach', queueId: 'q-h3', name: 'Solo Name', initials: '', artist: 'Hist Artist', title: 'Solo Song', pitch: 0 });
    assert.equal(r.status, 200);
    const hist = await api('GET', '/api/history', { token: ownerToken });
    const singer = (hist.data || []).find(s => s.name === 'Solo Name');
    assert.ok(singer, 'the entry exists');
    assert.equal(singer.initials, '', 'initials stay empty instead of a derived "SN"');
    await historyEvent({ type: 'manual-delete', queueId: 'q-h3' });
});
