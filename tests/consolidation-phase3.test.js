// Dec 14, 2026: consolidation Phase 3 (stored-data slimming),
// as amended by Bruce's decisions. Pins:
//  - omit-when-default serialisation on NEW library-backup
//    writes (Decision 3): defaults are absent from the stored
//    record, real values survive the round trip;
//  - the track notes field is gone (Decision 5) and the
//    phantom player `key` field is stripped by sanitiseTrack;
//  - zip verification is stored inverted (zipVerified:true
//    only, Decision 3): both input shapes (the player's
//    zipUnverified:false and the stored zipVerified:true)
//    mean verified, and the player translates the stored
//    shape back on ingest;
//  - bpm is the only BPM field (Decision 6): the waveform
//    label ignores lyrxBpm / tempo;
//  - the singer catalog is DERIVED from the library backup
//    (Decision 2): parity with the player's own build rule,
//    no per-venue catalog file is stored, and the retired
//    push endpoint discards chunks without writing;
//  - boot maintenance retires a stored catalog only when a
//    library backup exists to derive from, and sweeps
//    abandoned .upload-* dirs;
//  - retention (Decision 9): history capped at 500 entries
//    per singer, polls pruned past 24 months (active and
//    undatable polls kept);
//  - venueName is resolved at read time (audit C9): entries
//    stored without it still display the venue's name;
//  - the removed machinery stays removed (source pins).
//
// Boots a throwaway copy of the server, same pattern as
// songbook-unify.test.js. Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const PLAYER = path.join(ROOT, 'public', 'player');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- waveform: bpm is the only BPM field (Decision 6) -------

test('waveform bpmLabel reads bpm only; lyrxBpm and tempo are ignored', () => {
    const Waveform = require(path.join(PLAYER, 'lib', 'waveform.js'));
    assert.equal(Waveform.bpmLabel({ bpm: 104.65 }), '105');
    assert.equal(Waveform.bpmLabel({ lyrxBpm: 120 }), '', 'lyrxBpm no longer read');
    assert.equal(Waveform.bpmLabel({ tempo: 120 }), '', 'tempo no longer read');
    assert.equal(Waveform.bpmLabel({ bpm: 0 }), '');
    assert.equal(Waveform.bpmLabel({}), '');
    assert.equal(Waveform.bpmLabel(null), '');
});

// --- player sanitiseTrack: Phase 3 record shape -------------

function extractFn(src, name) {
    // Single-line body first (clampSyncMs is a one-liner),
    // then the multi-line form ending at a column-0 brace.
    const oneLine = src.match(new RegExp('function ' + name + '\\([^)]*\\) \\{[^\\n]*\\}'));
    if (oneLine) return oneLine[0];
    const m = src.match(new RegExp('function ' + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\}'));
    assert.ok(m, 'expected to find ' + name + ' in app.js');
    return m[0];
}

test('player sanitiseTrack drops notes/key, omits syncOffsetMs at 0, translates zipVerified', () => {
    const appSrc = fs.readFileSync(path.join(PLAYER, 'app.js'), 'utf8');
    const Files = require(path.join(PLAYER, 'lib', 'files.js'));
    const sandbox = { Files, SyncLib: null, console };
    vm.createContext(sandbox);
    vm.runInContext([
        extractFn(appSrc, 'clampSyncMs'),
        extractFn(appSrc, 'trackFileName'),
        extractFn(appSrc, 'healTrackSource'),
        extractFn(appSrc, 'sanitiseTrack'),
        'this.sanitiseTrack = sanitiseTrack;'
    ].join('\n'), sandbox);
    const sanitiseTrack = sandbox.sanitiseTrack;

    // A record in the player's working shape.
    const working = sanitiseTrack({
        id: 'lyrx:1', artist: 'A', title: 'T', kind: 'cdg',
        lyrxPath: 'A - T.zip', source: 'zip',
        notes: 'a note', key: 5, syncOffsetMs: 0, zipUnverified: true
    });
    assert.ok(!('notes' in working), 'notes dropped');
    assert.ok(!('key' in working), 'phantom key dropped');
    assert.ok(!('syncOffsetMs' in working), 'syncOffsetMs 0 omitted');
    assert.equal(working.zipUnverified, true, 'working shape untouched');

    // A non-zero offset survives.
    const shifted = sanitiseTrack({ id: 'lyrx:2', kind: 'cdg', lyrxPath: 'B.zip', syncOffsetMs: -250 });
    assert.equal(shifted.syncOffsetMs, -250);

    // The stored (server) shape translates back on ingest:
    // zipVerified:true means the zip was checked.
    const verified = sanitiseTrack({
        id: 'lyrx:3', artist: 'A', title: 'T', kind: 'cdg',
        lyrxPath: 'A - T.zip', zipVerified: true
    });
    assert.equal(verified.source, 'zip');
    assert.equal(verified.zipUnverified, false, 'verified zip reads as checked');
    assert.ok(!('zipVerified' in verified), 'server field does not ride into the player');

    // zipVerified present but not true on a zip: not checked.
    const unchecked = sanitiseTrack({
        id: 'lyrx:4', artist: 'A', title: 'T', kind: 'cdg',
        lyrxPath: 'A - T.zip', zipVerified: false
    });
    assert.equal(unchecked.zipUnverified, true);
    assert.ok(!('zipVerified' in unchecked));

    // A zip record carrying NEITHER flag is the stored shape
    // with the verified mark absent: not checked either.
    const flagless = sanitiseTrack({
        id: 'lyrx:5', artist: 'A', title: 'T', kind: 'cdg', lyrxPath: 'A - T.zip'
    });
    assert.equal(flagless.source, 'zip');
    assert.equal(flagless.zipUnverified, true, 'a flagless stored zip reads as unverified');
});

// --- source pins: the removed machinery stays removed -------

test('removed catalog machinery is gone from the player, the link, and the server', () => {
    const appSrc = fs.readFileSync(path.join(PLAYER, 'app.js'), 'utf8');
    const linkSrc = fs.readFileSync(path.join(PLAYER, 'lib', 'serverlink.js'), 'utf8');
    const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    for (const gone of ['catalogForPush', 'bumpCatalogVersion', 'updateServerSongbookSet', 'catalogSyncedVersion']) {
        assert.ok(!appSrc.includes(gone), 'app.js no longer carries ' + gone);
    }
    for (const gone of ['pushCatalog', 'getCatalog', 'onCatalogPushed', 'player-catalog']) {
        assert.ok(!linkSrc.includes(gone), 'serverlink.js no longer carries ' + gone);
    }
    for (const gone of ['function loadPlayerCatalog', 'function savePlayerCatalog', 'keptSongbook']) {
        assert.ok(!serverSrc.includes(gone), 'server.js no longer carries ' + gone);
    }
    // Library-backup rotation keeps 2 (Decision 4).
    assert.ok(/BACKUP_KEEP_LIBRARY_FILE = 2/.test(serverSrc), 'library backups keep 2');
});

// --- live server: migration, round trip, parity, retention -

let LIVE = null;
let serverProc = null;
let base = null;
let ownerToken = null;
let venue = null;
let ownerId = null;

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

async function startServer() {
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

async function stopServer() {
    if (serverProc && serverProc.exitCode === null) {
        serverProc.kill('SIGTERM');
        await new Promise((r) => { serverProc.on('exit', r); setTimeout(r, 3000); });
        if (serverProc.exitCode === null) serverProc.kill('SIGKILL');
    }
    serverProc = null;
}

const venuePath = (v, suffix) => `/api/admin/venues/${encodeURIComponent(v.id)}/${suffix}`;

test.before(async () => {
    LIVE = await fsp.mkdtemp(path.join(os.tmpdir(), 'phase3-live-'));
    await Promise.all(['server.js', 'package.json', 'public'].map((name) =>
        fsp.cp(path.join(ROOT, name), path.join(LIVE, name), { recursive: true })
    ));
    await fsp.symlink(fs.realpathSync(path.join(ROOT, 'node_modules')), path.join(LIVE, 'node_modules'));

    // Boot-maintenance seeds: one venue dir with a stored
    // catalog AND a library backup (catalog retires, upload
    // dir sweeps), one with a catalog only (catalog stays).
    const mig1 = path.join(LIVE, 'players', 'venueMig1');
    await fsp.mkdir(path.join(mig1, '.upload-backup-7'), { recursive: true });
    await fsp.writeFile(path.join(mig1, '.upload-backup-7', 'chunk-0.json'), '[]');
    await fsp.writeFile(path.join(mig1, 'player-catalog.json'), JSON.stringify({ catalog: [] }));
    await fsp.writeFile(path.join(mig1, 'library-backup.json'), JSON.stringify({ library: [] }));
    const mig2 = path.join(LIVE, 'players', 'venueMig2');
    await fsp.mkdir(mig2, { recursive: true });
    await fsp.writeFile(path.join(mig2, 'player-catalog.json'), JSON.stringify({ catalog: [] }));

    await startServer();

    let r = await api('POST', '/api/setup/owner', { body: { username: 'owner', displayName: 'Owner', password: 'eight888' } });
    assert.equal(r.status, 200, 'owner setup: ' + JSON.stringify(r.data));
    ownerToken = r.data.token;
    r = await api('POST', '/api/setup/venue', { token: ownerToken, body: { name: 'Village Idiot' } });
    assert.equal(r.status, 200, 'venue setup: ' + JSON.stringify(r.data));
    venue = r.data.venue;
    r = await api('POST', '/api/setup/complete', { token: ownerToken, body: {} });
    assert.equal(r.status, 200, 'setup complete: ' + JSON.stringify(r.data));
    const hostDirs = fs.readdirSync(path.join(LIVE, 'hosts'));
    assert.equal(hostDirs.length, 1);
    ownerId = hostDirs[0];
});

test.after(async () => {
    await stopServer();
    if (LIVE) await fsp.rm(LIVE, { recursive: true, force: true }).catch(() => {});
});

test('boot maintenance retires the stored catalog only with a backup to derive from, and sweeps upload dirs', async () => {
    const mig1Catalog = path.join(LIVE, 'players', 'venueMig1', 'player-catalog.json');
    const mig1Upload = path.join(LIVE, 'players', 'venueMig1', '.upload-backup-7');
    const deadline = Date.now() + 8000;
    while ((fs.existsSync(mig1Catalog) || fs.existsSync(mig1Upload)) && Date.now() < deadline) await sleep(100);
    assert.equal(fs.existsSync(mig1Catalog), false, 'stored catalog retired when a library backup exists');
    assert.equal(fs.existsSync(mig1Upload), false, 'abandoned upload dir swept');
    assert.equal(fs.existsSync(path.join(LIVE, 'players', 'venueMig1', 'library-backup.json')), true, 'the backup itself is untouched');
    assert.equal(fs.existsSync(path.join(LIVE, 'players', 'venueMig2', 'player-catalog.json')), true,
        'a catalog with no backup to derive from is left in place');
});

const FIXTURE = [
    { id: 'lyrx:100', artist: 'Parity Artist', title: 'Parity Song One', kind: 'cdg', origin: 'lyrx', lyrxPath: 'Parity Artist - Parity Song One.zip', lyrxPitchKey: '7', genre: 'Rock', durationMs: 201000, source: 'zip', zipUnverified: true },
    { id: 'lyrx:101', artist: 'Parity Artist', title: 'Parity Song Two', kind: 'cdg', origin: 'lyrx', lyrxPath: 'Parity Artist - Parity Song Two.zip', lyrxPitchKey: '', genre: '', durationMs: -1, source: 'zip', zipUnverified: false },
    { id: 'lyrx:102', artist: 'Gone Artist', title: 'Missing Song', kind: 'cdg', origin: 'lyrx', lyrxPath: 'Gone.zip', missing: true },
    { id: 'lyrx:103', artist: 'Stream Artist', title: 'Streaming Song', kind: 'cdg', origin: 'lyrx', lyrxPath: 'Stream.zip', ostatus: '1' },
    { id: 'lyrx:104', artist: 'Audio Artist', title: 'Audio Only Song', kind: 'audio', origin: 'lyrx', lyrxPath: 'Audio.mp3' },
    { id: 'lyrx:105', artist: 'Notes Artist', title: 'Notes Song', kind: 'cdg', origin: 'lyrx', lyrxPath: 'Notes.zip', notes: 'drop me', genre: 'Pop', syncOffsetMs: 0 },
    { id: 'lyrx:106', artist: 'Full Artist', title: 'Full Song', kind: 'cdg', origin: 'lyrx', lyrxPath: 'Full.zip', genre: 'Jazz', durationMs: 187000, syncOffsetMs: -250, bpm: 104.65, explicit: true, edited: true, source: 'zip', zipVerified: true }
];

async function pushFixture() {
    const push = await api('POST', venuePath(venue, 'player-backup'), {
        token: ownerToken,
        body: { chunk: 0, totalChunks: 1, libraryVersion: 1, library: FIXTURE }
    });
    assert.equal(push.status, 200, 'backup push: ' + JSON.stringify(push.data));
    return push;
}

test('library backup writes omit defaults, drop notes, and store zipVerified only on verified zips', async () => {
    await pushFixture();
    const stored = JSON.parse(fs.readFileSync(path.join(LIVE, 'players', String(venue.id), 'library-backup.json'), 'utf8'));
    // Wrapper hygiene (C10): no count, no venueCode on this file.
    assert.ok(!('count' in stored), 'backup wrapper carries no count');
    assert.ok(!('venueCode' in stored), 'backup wrapper carries no venueCode');
    const byId = new Map(stored.library.map(t => [t.id, t]));

    const bare = byId.get('lyrx:105');
    assert.ok(bare, 'notes-song record stored');
    assert.ok(!('notes' in bare), 'notes dropped (Decision 5)');
    assert.ok(!('syncOffsetMs' in bare), 'syncOffsetMs 0 omitted (Decision 3)');
    assert.ok(!('durationMs' in bare), 'durationMs -1 omitted');
    assert.ok(!('explicit' in bare) && !('missing' in bare) && !('edited' in bare), 'false booleans omitted');
    assert.equal(bare.genre, 'Pop', 'real values survive');

    const one = byId.get('lyrx:100');
    assert.equal(one.durationMs, 201000);
    assert.ok(!('zipVerified' in one), 'unverified zip stores no flag');
    assert.ok(!('zipUnverified' in one), 'the player-shaped flag is never stored');

    const two = byId.get('lyrx:101');
    assert.equal(two.zipVerified, true, 'zipUnverified:false (player shape) stores as zipVerified:true');
    assert.ok(!('durationMs' in two), 'durationMs -1 omitted on the verified record too');

    const full = byId.get('lyrx:106');
    assert.equal(full.zipVerified, true, 'zipVerified:true (stored shape) round-trips');
    assert.equal(full.syncOffsetMs, -250, 'non-zero sync offset kept');
    assert.equal(full.bpm, 104.65);
    assert.equal(full.explicit, true);
    assert.equal(full.edited, true);
});

test('singer search derives the catalog from the library backup with player-rule parity', async () => {
    // The player's own build rule (the retired catalogForPush):
    // the expected rows, computed here from the fixture.
    const expected = FIXTURE
        .filter(t => !t.missing && t.ostatus !== '1' && t.kind !== 'audio')
        .map(t => ({ trackId: t.id, artist: t.artist, title: t.title, key: t.lyrxPitchKey || '', genre: t.genre || '' }));
    assert.equal(expected.length, 4, 'fixture sanity: 4 of 7 records are catalog rows');

    const search = (q) => api('GET', '/api/songs?code=' + encodeURIComponent(venue.code) + '&q=' + encodeURIComponent(q));
    // 'artist' is a term in every fixture artist name, so it
    // enumerates the whole derived catalog.
    let s = await search('artist');
    assert.equal(s.data.source, 'player');
    assert.equal(s.data.total, expected.length, 'derived catalog total matches the player rule');
    assert.deepEqual(s.data.items.map(i => i.trackId).sort(), expected.map(e => e.trackId).sort());
    const one = s.data.items.find(i => i.trackId === 'lyrx:100');
    assert.equal(one.key, '7');
    assert.equal(one.genre, 'Rock');

    // The filtered-out records never surface.
    for (const q of ['missing', 'streaming', 'audio only']) {
        s = await search(q);
        assert.equal(s.data.items.length, 0, q + ' is not in the derived catalog');
    }
    // No per-venue catalog file was written by any of this.
    assert.equal(fs.existsSync(path.join(LIVE, 'players', String(venue.id), 'player-catalog.json')), false);
});

test('the retired catalog endpoint discards chunks and writes nothing', async () => {
    const push = await api('POST', venuePath(venue, 'player-catalog'), {
        token: ownerToken,
        body: { chunk: 0, totalChunks: 1, catalogVersion: 9, catalog: [{ trackId: 'lyrx:x', artist: 'Ghost', title: 'Ghost Song', key: '', genre: '' }] }
    });
    assert.equal(push.status, 200, 'stub acks the final chunk: ' + JSON.stringify(push.data));
    assert.equal(push.data.retired, true);
    assert.equal(fs.existsSync(path.join(LIVE, 'players', String(venue.id), 'player-catalog.json')), false, 'nothing was written');
    const s = await api('GET', '/api/songs?code=' + encodeURIComponent(venue.code) + '&q=ghost');
    assert.equal(s.data.items.length, 0, 'the discarded push never reaches singer search');
});

test('retention prunes history per singer and polls past 24 months; venueName resolves at read time', async () => {
    // Seed the owner's host files while the server is stopped,
    // so the prunes run through loadHost on the next boot.
    await stopServer();
    const hostDir = path.join(LIVE, 'hosts', ownerId);

    const base = Date.UTC(2026, 0, 1, 0, 0, 0);
    const history = [];
    for (let i = 0; i < 501; i++) {
        history.push({
            name: 'Heavy', initials: 'HS', artist: 'Parity Artist', title: 'Song ' + i,
            venueId: venue.id, sungAt: new Date(base + i * 60000).toISOString(),
            updatedAt: new Date(base + i * 60000).toISOString()
        });
    }
    for (let i = 0; i < 3; i++) {
        history.push({
            name: 'Light', initials: 'LS', artist: 'Parity Artist', title: 'Light Song ' + i,
            venueId: venue.id, sungAt: new Date(base + i * 60000).toISOString(),
            updatedAt: new Date(base + i * 60000).toISOString()
        });
    }
    fs.writeFileSync(path.join(hostDir, 'history.json'), JSON.stringify(history));
    // A suggestion stored the Phase 3 way: venueId only.
    fs.writeFileSync(path.join(hostDir, 'suggestions.json'), JSON.stringify([
        { venueId: venue.id, name: 'Sue', text: 'More cowbell', createdAt: new Date(base).toISOString() }
    ]));

    const state = JSON.parse(fs.readFileSync(path.join(hostDir, 'state.json'), 'utf8'));
    const now = new Date();
    const monthIndex = (y, m) => y * 12 + (m - 1);
    const fromIndex = (idx) => ({ year: Math.floor(idx / 12), month: (idx % 12) + 1 });
    const old = fromIndex(monthIndex(now.getFullYear(), now.getMonth() + 1) - 25);
    state.polls = [
        { venueId: venue.id, ...old, active: false, targetMonthYear: 'OLD-INACTIVE', options: [], voters: {} },
        { venueId: venue.id, ...old, active: true, targetMonthYear: 'OLD-ACTIVE', options: [], voters: {} },
        { venueId: venue.id, month: now.getMonth() + 1, year: now.getFullYear(), active: false, targetMonthYear: 'CURRENT', options: [], voters: {} },
        { venueId: venue.id, active: false, targetMonthYear: 'UNDATABLE', options: [], voters: {} }
    ];
    fs.writeFileSync(path.join(hostDir, 'state.json'), JSON.stringify(state));

    await startServer();
    const login = await api('POST', '/api/auth', { body: { username: 'owner', password: 'eight888' } });
    assert.equal(login.status, 200, 'login after restart: ' + JSON.stringify(login.data));
    const token = login.data.token;

    // Trigger loadHost, then read the pruned stores back.
    const hist = await api('GET', '/api/history', { token });
    assert.equal(hist.status, 200);
    const storedHistory = JSON.parse(fs.readFileSync(path.join(hostDir, 'history.json'), 'utf8'));
    const heavy = storedHistory.filter(h => h.name === 'Heavy');
    const light = storedHistory.filter(h => h.name === 'Light');
    assert.equal(heavy.length, 500, 'heavy singer capped at 500');
    assert.equal(light.length, 3, 'other singers untouched');
    assert.ok(heavy.some(h => h.title === 'Song 500'), 'the newest entry survives');
    assert.ok(!heavy.some(h => h.title === 'Song 0'), 'the oldest entry is pruned');

    const storedState = JSON.parse(fs.readFileSync(path.join(hostDir, 'state.json'), 'utf8'));
    const labels = storedState.polls.map(p => p.targetMonthYear);
    assert.ok(!labels.includes('OLD-INACTIVE'), 'inactive poll past 24 months pruned');
    assert.ok(labels.includes('OLD-ACTIVE'), 'an active poll is never pruned');
    assert.ok(labels.includes('CURRENT'), 'current poll kept');
    assert.ok(labels.includes('UNDATABLE'), 'undatable poll kept');

    // Read-time venueName (C9): the seeded history entries
    // carry no venueName, yet the aggregation names the venue.
    const heavyAgg = hist.data.singers ? hist.data.singers.find(s => s.name === 'Heavy') : null;
    const aggJson = JSON.stringify(hist.data);
    assert.ok(aggJson.includes('Village Idiot'), 'history aggregation resolves the venue name at read time' + (heavyAgg ? '' : ' (shape: ' + aggJson.slice(0, 200) + ')'));

    const sugs = await api('GET', '/api/admin/suggestions', { token });
    assert.equal(sugs.status, 200);
    assert.equal(sugs.data[0].venueName, 'Village Idiot', 'suggestion venueName resolved at read time');
});
