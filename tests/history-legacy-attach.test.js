// Legacy history attach healing (Dec 6, 2026): history
// entries written before the attach-based history (v3.9.56)
// recorded a performance, not an attach, and their track
// reference can be a file path only, a trackId in a form the
// current library no longer mints, or an entry filed under
// the TRACK's artist credit rather than the credit the song
// is requested under. The remembered-pick lookup read
// trackId alone under the exact credit, so those entries
// silently stopped resolving: Bruce's live report had
// Becky's Shiny (whose entry knew the exact file,
// DISMOANA-06) arrive in the player unattached, while
// Jordan's Bop To The Top, recorded by the current build,
// attached fine. The fix: a read-time normalizer upgrades
// legacy entries in place against the venue library
// (file path -> current trackId), the remembered pick falls
// back to the singer's own entry for the same title under
// any credit, the insert-time resolution can use a stored
// file path directly, and an intended attach that STILL
// cannot resolve lands on the row as an attachError naming
// the song, the reference, and the reason (the player logs
// it in Load Diagnostics on adoption) instead of failing
// silently. A genuinely trackless entry still lands
// unattached with no error.
//
// These tests boot a throwaway copy of the server, seed a
// library with a two-version song and a one-version song,
// stop, write legacy-shaped entries into the host's history
// file on disk, restart, and drive the real endpoints.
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

const venuePath = (suffix) => `/api/admin/venues/${encodeURIComponent(venueId)}/${suffix}`;
const stateFile = () => path.join(LIVE, 'players', String(venueId), 'player-state.json');
const readStateFile = () => JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
const queueRow = (singer, title) => (readStateFile().queue || []).find(q => q.singer === singer && q.title === title);
const historyFile = () => {
    const dirs = fs.readdirSync(path.join(LIVE, 'hosts'));
    return path.join(LIVE, 'hosts', dirs[0], 'history.json');
};
const readHistory = () => JSON.parse(fs.readFileSync(historyFile(), 'utf8'));
const addFromHistory = (body) => api('POST', '/api/queue/add-from-history', { token: ownerToken, body: { pitch: 0, singers: 1, ...body } });

async function boot() {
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
async function stop() {
    if (!serverProc || serverProc.exitCode !== null) return;
    serverProc.kill('SIGTERM');
    await new Promise((r) => { serverProc.on('exit', r); setTimeout(r, 3000); });
    if (serverProc.exitCode === null) serverProc.kill('SIGKILL');
}

test.before(async () => {
    LIVE = await fsp.mkdtemp(path.join(os.tmpdir(), 'legacy-attach-live-'));
    await Promise.all(['server.js', 'package.json', 'public'].map((name) =>
        fsp.cp(path.join(ROOT, name), path.join(LIVE, name), { recursive: true })
    ));
    await fsp.symlink(fs.realpathSync(path.join(ROOT, 'node_modules')), path.join(LIVE, 'node_modules'));
    await boot();
    let r = await api('POST', '/api/setup/owner', { body: { username: 'owner', displayName: 'Owner', password: 'eight888' } });
    assert.equal(r.status, 200, 'owner setup: ' + JSON.stringify(r.data));
    ownerToken = r.data.token;
    r = await api('POST', '/api/setup/venue', { token: ownerToken, body: { name: 'Village Idiot' } });
    assert.equal(r.status, 200, 'venue setup: ' + JSON.stringify(r.data));
    venueId = r.data.venue.id;
    r = await api('POST', '/api/setup/complete', { token: ownerToken, body: {} });
    assert.equal(r.status, 200, 'setup complete: ' + JSON.stringify(r.data));
    r = await api('POST', venuePath('player-sync'), { token: ownerToken, body: { queue: [] } });
    assert.equal(r.status, 200, 'player sync: ' + JSON.stringify(r.data));
    assert.equal(r.data.browserPlayer, true);
    // Shiny exists in TWO playable versions (so the unique
    // exact match can never rescue it); Bop in exactly one.
    r = await api('POST', venuePath('player-backup'), {
        token: ownerToken,
        body: {
            chunk: 0, totalChunks: 1, libraryVersion: 1,
            library: [
                { id: 'lyrx:1001', artist: 'Moana', title: 'Shiny', kind: 'cdg', lyrxPath: 'DISMOANA-06 - Moana - Shiny.zip', durationMs: 189000 },
                { id: 'lyrx:1002', artist: 'Moana', title: 'Shiny', kind: 'cdg', lyrxPath: 'PKDS-2214 - Moana - Shiny.zip', durationMs: 189000 },
                { id: 'lyrx:2001', artist: 'High School Musical', title: 'Bop To The Top', kind: 'cdg', lyrxPath: 'ZMP114-01 - High School Musical - Bop To The Top.zip', durationMs: 120000 }
            ]
        }
    });
    assert.equal(r.status, 200, 'library backup seed: ' + JSON.stringify(r.data));
    assert.equal(r.data.count, 3);
    await stop();

    // Legacy-shaped entries, written straight into the host's
    // history file the way the older builds left them.
    const V = { venueId, venueName: 'Village Idiot', pitch: '0', singers: 1 };
    const entries = [
        // The Shiny shape: the reference is the file path
        // only, no trackId, no queueId, no updatedAt.
        { name: 'Becky', initials: 'BK', artist: 'Moana', title: 'Shiny', ...V, sungAt: '2026-11-14T02:00:00.000Z', filePath: 'DISMOANA-06 - Moana - Shiny.zip' },
        // A stale trackId form (the file name as the id, from
        // before the XML carried id attributes) plus the path.
        { name: 'Heidi', initials: 'HE', artist: 'Moana', title: 'Shiny', ...V, sungAt: '2026-11-14T02:05:00.000Z', trackId: 'lyrx:DISMOANA-06 - Moana - Shiny.zip', filePath: 'DISMOANA-06 - Moana - Shiny.zip' },
        // Filed under the TRACK's artist credit, not the
        // credit the song is requested under.
        { name: 'Carol', initials: 'CA', artist: 'Disney', title: 'Shiny', ...V, sungAt: '2026-11-14T02:10:00.000Z', trackId: 'lyrx:1001', filePath: 'DISMOANA-06 - Moana - Shiny.zip' },
        // The referenced file is gone from the library.
        { name: 'Grace', initials: 'GR', artist: 'Moana', title: 'Shiny', ...V, sungAt: '2026-11-14T02:15:00.000Z', filePath: 'GONE-01 - Moana - Shiny.zip' },
        // Genuinely trackless: no trackId, no filePath.
        { name: 'Frank', initials: 'FR', artist: 'Moana', title: 'Shiny', ...V, sungAt: '2026-11-14T02:20:00.000Z' },
        // Stale trackId ALONE (no file path to heal through):
        // the id names nothing in the current library, but
        // Bop has exactly one current version.
        { name: 'Ingrid', initials: 'IN', artist: 'High School Musical', title: 'Bop To The Top', ...V, sungAt: '2026-11-14T02:25:00.000Z', trackId: 'lyrx:STALE-999' },
        // Stale trackId AND a file path that is also gone,
        // with a unique current match available (Bop again).
        { name: 'Judy', initials: 'JU', artist: 'High School Musical', title: 'Bop To The Top', ...V, sungAt: '2026-11-14T02:30:00.000Z', trackId: 'lyrx:STALE-998', filePath: 'GONE-99 - High School Musical - Bop To The Top.zip' },
        // Stale trackId AND a gone file, and NO unique
        // current match (Shiny has two versions).
        { name: 'Karen', initials: 'KA', artist: 'Moana', title: 'Shiny', ...V, sungAt: '2026-11-14T02:35:00.000Z', trackId: 'lyrx:STALE-997', filePath: 'GONE-02 - Moana - Shiny.zip' },
        // Stale trackId alone and no unique match either.
        { name: 'Lisa', initials: 'LI', artist: 'Moana', title: 'Shiny', ...V, sungAt: '2026-11-14T02:40:00.000Z', trackId: 'lyrx:STALE-996' },
        // Control: a current-shape attach entry (Jordan/Bop).
        { name: 'Jordan', initials: 'JV', artist: 'High School Musical', title: 'Bop To The Top', ...V, sungAt: '2026-12-05T02:00:00.000Z', updatedAt: '2026-12-05T02:00:00.000Z', queueId: 'q7', trackId: 'lyrx:2001', filePath: 'ZMP114-01 - High School Musical - Bop To The Top.zip' }
    ];
    fs.writeFileSync(historyFile(), JSON.stringify(entries));
    await boot();
    // Sessions are in-memory; the restart needs a fresh login.
    r = await api('POST', '/api/auth', { body: { username: 'owner', password: 'eight888' } });
    assert.equal(r.status, 200, 're-login: ' + JSON.stringify(r.data));
    ownerToken = r.data.token;
});

test.after(async () => {
    await stop();
    if (LIVE) await fsp.rm(LIVE, { recursive: true, force: true }).catch(() => {});
});

test('legacy file-path-only entry (the Shiny shape) lands attached, and the entry is upgraded on disk', async () => {
    const r = await addFromHistory({ name: 'Becky', initials: 'BK', artist: 'Moana', title: 'Shiny' });
    assert.equal(r.status, 200, 'add: ' + JSON.stringify(r.data));
    assert.equal(r.data.trackId, 'lyrx:1001', 'the file path resolved to its library track');
    const row = queueRow('Becky', 'Shiny');
    assert.ok(row, 'the row is in the shared queue file');
    assert.equal(row.trackId, 'lyrx:1001');
    assert.ok(!row.attachError, 'no attach error on a healed row');
    const entry = readHistory().find(e => e.name === 'Becky' && e.title === 'Shiny' && !e.queueId);
    assert.ok(entry, 'the legacy entry is still there');
    assert.equal(entry.trackId, 'lyrx:1001', 'the normalizer stamped the current trackId onto the legacy entry');
});

test('stale trackId form heals through the same entry\u2019s file path', async () => {
    const r = await addFromHistory({ name: 'Heidi', initials: 'HE', artist: 'Moana', title: 'Shiny' });
    assert.equal(r.status, 200, 'add: ' + JSON.stringify(r.data));
    assert.equal(r.data.trackId, 'lyrx:1001', 'the resolved library id wins over the stale stored id');
    assert.equal(queueRow('Heidi', 'Shiny').trackId, 'lyrx:1001');
    const entry = readHistory().find(e => e.name === 'Heidi' && e.title === 'Shiny' && !e.queueId);
    assert.equal(entry.trackId, 'lyrx:1001', 'the stored entry was upgraded to the current id form');
});

test('an entry filed under the track\u2019s artist credit still resolves for the requested credit', async () => {
    const pick = await api('GET', venuePath('remembered-pick') + '?name=Carol&initials=CA&artist=Moana&title=Shiny', { token: ownerToken });
    assert.equal(pick.data.found, true, 'the remembered pick finds the singer\u2019s own entry under its other credit');
    assert.equal(pick.data.trackId, 'lyrx:1001');
    const r = await addFromHistory({ name: 'Carol', initials: 'CA', artist: 'Moana', title: 'Shiny' });
    assert.equal(r.status, 200, 'add: ' + JSON.stringify(r.data));
    assert.equal(r.data.trackId, 'lyrx:1001');
    assert.equal(queueRow('Carol', 'Shiny').trackId, 'lyrx:1001');
});

test('current-shape entry (the Bop control) still lands attached', async () => {
    const r = await addFromHistory({ name: 'Jordan', initials: 'JV', artist: 'High School Musical', title: 'Bop To The Top' });
    assert.equal(r.status, 200, 'add: ' + JSON.stringify(r.data));
    assert.equal(r.data.trackId, 'lyrx:2001');
    assert.equal(queueRow('Jordan', 'Bop To The Top').trackId, 'lyrx:2001');
});

test('an intended attach that cannot resolve lands unattached WITH the reason on the row', async () => {
    const r = await addFromHistory({ name: 'Grace', initials: 'GR', artist: 'Moana', title: 'Shiny' });
    assert.equal(r.status, 200, 'add: ' + JSON.stringify(r.data));
    assert.equal(r.data.trackId, null, 'no resolution, no attach');
    const row = queueRow('Grace', 'Shiny');
    assert.ok(row, 'the row is in the shared queue file');
    assert.equal(row.trackId, null);
    assert.ok(row.attachError, 'the failure is recorded on the row, not silent');
    assert.match(row.attachError, /Shiny/);
    assert.match(row.attachError, /Grace/);
    assert.match(row.attachError, /GONE-01 - Moana - Shiny\.zip/, 'the intended reference is named');
    assert.match(row.attachError, /not in the venue library/, 'the reason is named');
});

test('a genuinely trackless entry lands unattached with NO attach error', async () => {
    const r = await addFromHistory({ name: 'Frank', initials: 'FR', artist: 'Moana', title: 'Shiny' });
    assert.equal(r.status, 200, 'add: ' + JSON.stringify(r.data));
    assert.equal(r.data.trackId, null);
    const row = queueRow('Frank', 'Shiny');
    assert.ok(row);
    assert.equal(row.trackId, null);
    assert.ok(!row.attachError, 'nothing was intended, so nothing is reported as failed');
});

test('stale trackId alone falls through to the unique current match', async () => {
    const r = await addFromHistory({ name: 'Ingrid', initials: 'IN', artist: 'High School Musical', title: 'Bop To The Top' });
    assert.equal(r.status, 200, 'add: ' + JSON.stringify(r.data));
    assert.equal(r.data.trackId, 'lyrx:2001', 'the stale id is not returned; the unique current match attaches');
    const row = queueRow('Ingrid', 'Bop To The Top');
    assert.ok(row, 'the row is in the shared queue file');
    assert.equal(row.trackId, 'lyrx:2001');
    assert.ok(!row.attachError, 'no attach error when a later resolution step succeeds');
});

test('stale trackId plus a missing file still attaches the unique current match', async () => {
    const r = await addFromHistory({ name: 'Judy', initials: 'JU', artist: 'High School Musical', title: 'Bop To The Top' });
    assert.equal(r.status, 200, 'add: ' + JSON.stringify(r.data));
    assert.equal(r.data.trackId, 'lyrx:2001', 'path and id both dead, so the unique exact match wins');
    const row = queueRow('Judy', 'Bop To The Top');
    assert.ok(row, 'the row is in the shared queue file');
    assert.equal(row.trackId, 'lyrx:2001');
    assert.ok(!row.attachError, 'no attach error when a later resolution step succeeds');
});

test('stale trackId plus a missing file with NO match lands unattached WITH the reason', async () => {
    const r = await addFromHistory({ name: 'Karen', initials: 'KA', artist: 'Moana', title: 'Shiny' });
    assert.equal(r.status, 200, 'add: ' + JSON.stringify(r.data));
    assert.equal(r.data.trackId, null, 'the stale id must not be queued as if attached');
    const row = queueRow('Karen', 'Shiny');
    assert.ok(row, 'the row is in the shared queue file');
    assert.equal(row.trackId, null);
    assert.ok(row.attachError, 'the failure is recorded on the row, not silent');
    assert.match(row.attachError, /Shiny/);
    assert.match(row.attachError, /Karen/);
    assert.match(row.attachError, /lyrx:STALE-997/, 'the stale track reference is named');
    assert.match(row.attachError, /not in the venue library/, 'the reason is named');
});

test('stale trackId alone with NO match lands unattached WITH the reason', async () => {
    const r = await addFromHistory({ name: 'Lisa', initials: 'LI', artist: 'Moana', title: 'Shiny' });
    assert.equal(r.status, 200, 'add: ' + JSON.stringify(r.data));
    assert.equal(r.data.trackId, null, 'the stale id must not be queued as if attached');
    const row = queueRow('Lisa', 'Shiny');
    assert.ok(row, 'the row is in the shared queue file');
    assert.equal(row.trackId, null);
    assert.ok(row.attachError, 'the failure is recorded on the row, not silent');
    assert.match(row.attachError, /lyrx:STALE-996/, 'the stale track reference is named');
    assert.match(row.attachError, /not in the venue library/, 'the reason is named');
});

test('the player logs an adopted row\u2019s attachError in Load Diagnostics', async () => {
    const src = fs.readFileSync(path.join(ROOT, 'public', 'player', 'app.js'), 'utf8');
    const merge = src.slice(src.indexOf('function mergeDirectInsertRows'), src.indexOf('function adoptDirectInsertRows'));
    assert.match(merge, /attachError/, 'mid-session adoption reads the row\u2019s attachError');
    assert.match(merge, /loadLog\('attach unresolved'/, 'mid-session adoption logs it');
    const adopt = src.slice(src.indexOf('async function adoptServerQueueState'), src.indexOf('// --- Unattached rows'));
    assert.match(adopt, /attachError/, 'boot adoption reads the row\u2019s attachError');
    assert.match(adopt, /loadLog\('attach unresolved'/, 'boot adoption logs it');
});
