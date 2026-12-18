// Phase 2 of the Dec 14, 2026 consolidation (logic): one text
// fold (lib/fold.js) under the server, picker, songbook and
// local search; one time formatter (lib/timefmt.js, with the
// Creator-side equivalent and the Sync Editor's plain-seconds
// exception kept); one API-client family (lib/apiclient.js);
// one audio-buffer accessor (lib/audioutil.js); pitch/singer
// clamp helpers (lib/pitch.js) replacing the open-coded sites;
// the Creator's spawnCapture unified on the pipeline version
// and its caller-less checkRequirements copy deleted; one CSV
// row parser (lib/csvrows.js) under the songbook and server
// import policies; playback file access as a factory in
// lib/resolve.js (adopted by the CDG tester); the Spotify
// link flow shared by player and tester; atomic JSON writes
// aligned on the unique-temp pattern; one Levenshtein
// (lib/levenshtein.js, Creator copy pinned by parity).
// These tests behaviour-test the shared modules and pin, by
// source, that the copies are gone.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const Fold = require(path.join(ROOT, 'public/player/lib/fold.js'));
const Timefmt = require(path.join(ROOT, 'public/player/lib/timefmt.js'));
const CreatorTimefmt = require(path.join(ROOT, 'creator-service/public/timefmt.js'));
const AudioUtil = require(path.join(ROOT, 'public/player/lib/audioutil.js'));
const Pitch = require(path.join(ROOT, 'public/player/lib/pitch.js'));
const Api = require(path.join(ROOT, 'public/player/lib/apiclient.js'));
const CsvRows = require(path.join(ROOT, 'public/player/lib/csvrows.js'));
const Songbook = require(path.join(ROOT, 'public/player/lib/songbook.js'));
const Resolve = require(path.join(ROOT, 'public/player/lib/resolve.js'));
const Spotify = require(path.join(ROOT, 'public/player/lib/spotify.js'));
const Lev = require(path.join(ROOT, 'public/player/lib/levenshtein.js'));
const Creator = require(path.join(ROOT, 'creator-service/lib/creator.js'));
const Tools = require(path.join(ROOT, 'creator-service/lib/tools.js'));
const Pipeline = require(path.join(ROOT, 'creator-service/lib/pipeline.js'));

// ---------------------------------------------------------------- fold

test('fold: foldText strips accents, case and the punctuation set', () => {
    assert.equal(Fold.foldText('Céline Dion'), 'celine dion');
    assert.equal(Fold.foldText("Don't Stop!"), 'dont stop');
    assert.equal(Fold.foldText('AC/DC'), 'acdc');
    assert.equal(Fold.foldText('  Beyoncé — Halo  '), 'beyonce — halo'); // the em dash is not in the strip set
    assert.equal(Fold.foldText(''), '');
    assert.equal(Fold.foldText(null), '');
});

test('fold: foldToWords keeps word boundaries', () => {
    assert.equal(Fold.foldToWords("Don't"), 'don t');
    assert.equal(Fold.foldToWords('Céline   Dion'), 'celine dion');
    assert.equal(Fold.foldToWords('Song #2 (Live)'), 'song 2 live');
});

test('fold: foldOcr matches the Creator foldOcrText over fixtures', () => {
    const fixtures = [
        'Héllo, Wörld!', '  Multiple   Spaces  ', "Rock 'n' Roll",
        'A-B_C*D', 'naïve façade', '', '123 Go!', 'Ünïcodé — dash'
    ];
    for (const f of fixtures) {
        assert.equal(Fold.foldOcr(f), Creator.foldOcrText(f), 'foldOcr parity for ' + JSON.stringify(f));
    }
});

test('fold: the copies are gone (source pins)', () => {
    const picker = read('public/player/lib/picker.js');
    assert.ok(picker.includes('Fold.foldText'), 'picker delegates to Fold');
    const songbook = read('public/player/lib/songbook.js');
    assert.ok(songbook.includes('Fold.foldText'), 'songbook delegates to Fold');
    const search = read('public/player/lib/search.js');
    assert.ok(search.includes('foldText'), 'local search folds');
    const server = read('server.js');
    assert.ok(server.includes("require('./public/player/lib/fold.js')"), 'server requires the shared fold');
    assert.ok(server.includes('KaraokeFold.foldText'), 'server aliases to the shared fold');
    const resolve = read('public/player/lib/resolve.js');
    assert.ok(resolve.includes('Fold.foldToWords'), 'resolve uses foldToWords');
    assert.ok(!resolve.includes('function foldName'), 'resolve foldName copy is gone');
});

// ---------------------------------------------------------------- timefmt

test('timefmt: the four formatters', () => {
    assert.equal(Timefmt.formatTime(0), '0:00');
    assert.equal(Timefmt.formatTime(61.9), '1:01');
    assert.equal(Timefmt.formatTime(3599), '59:59');
    assert.equal(Timefmt.formatTime(3600), '60:00');
    assert.equal(Timefmt.formatTime(NaN), '0:00');
    assert.equal(Timefmt.formatTime(-5), '0:00');
    assert.equal(Timefmt.formatTimeMs(61.234), '1:01.234');
    assert.equal(Timefmt.formatTimeMs(0), '0:00.000');
    assert.equal(Timefmt.formatMsRounded(1500), '0:02');
    assert.equal(Timefmt.formatMsRounded(1499), '0:01');
    assert.equal(Timefmt.formatMsRounded(0), '');
    assert.equal(Timefmt.formatMsRounded(null), '');
    assert.equal(Timefmt.formatClockMs(61000), '1:01');
    assert.equal(Timefmt.formatClockMs(61999), '1:01');
    assert.equal(Timefmt.formatClockMs(null), '-');
    assert.equal(Timefmt.formatClockMs(undefined), '-');
});

test('timefmt: Creator equivalent is identical, editor exception kept', () => {
    for (const v of [0, 5, 61.9, 3599, 3600, NaN, -1]) {
        assert.equal(CreatorTimefmt.formatTime(v), Timefmt.formatTime(v));
        assert.equal(CreatorTimefmt.formatTimeMs(v), Timefmt.formatTimeMs(v));
    }
    for (const v of [0, 1500, 1499, null, 61000]) {
        assert.equal(CreatorTimefmt.formatMsRounded(v), Timefmt.formatMsRounded(v));
        assert.equal(CreatorTimefmt.formatClockMs(v), Timefmt.formatClockMs(v));
    }
    // Decision 8: the Sync Editor keeps plain-seconds display.
    const editor = read('creator-service/public/editor.js');
    assert.ok(editor.includes('toFixed(1)'), 'editor still formats plain seconds');
    assert.ok(!editor.includes('KaraokeTimefmt'), 'editor does not use the shared formatter');
});

// ---------------------------------------------------------------- audioutil

test('audioutil: reads AudioBuffer-shaped and test-double buffers', () => {
    const ch0 = new Float32Array([0.1, 0.2]);
    const ch1 = new Float32Array([0.3, 0.4]);
    const buf = {
        numberOfChannels: 2, length: 2, sampleRate: 48000,
        getChannelData: (i) => (i === 0 ? ch0 : ch1)
    };
    assert.equal(AudioUtil.channelData(buf, 0), ch0);
    assert.equal(AudioUtil.channelData(buf, 1), ch1);
    assert.equal(AudioUtil.channelCount(buf), 2);
    assert.equal(AudioUtil.sampleLength(buf), 2);
    assert.equal(AudioUtil.sampleRate(buf), 48000);
    // The test-double shape (plain channel arrays) still works.
    const dbl = { channels: [ch0], length: 2, sampleRate: 44100 };
    assert.equal(AudioUtil.channelData(dbl, 0), ch0);
    assert.equal(AudioUtil.channelCount(dbl), 1);
});

// ---------------------------------------------------------------- pitch

test('pitch: helpers pin the drift cases', () => {
    assert.equal(Pitch.pitchNum(2.9), 2.9);        // numbers pass through (float kept)
    assert.equal(Pitch.pitchNum('2.9'), 2);        // strings go through parseInt
    assert.equal(Pitch.pitchNum('x'), NaN);
    assert.equal(Pitch.clampPitch(7), 5);
    assert.equal(Pitch.clampPitch(-9), -5);
    assert.equal(Pitch.clampPitch(2.9), 2.9);
    assert.equal(Pitch.clampPitch('3'), 3);
    assert.equal(Pitch.clampPitch('x'), 0);
    assert.equal(Pitch.clampPitch('x', null), null);
    assert.equal(Pitch.clampPitch(undefined), 0);
    assert.equal(Pitch.clampSingers(0), 1);
    assert.equal(Pitch.clampSingers(4), 4);
    assert.equal(Pitch.clampSingers(9), 4);
    assert.equal(Pitch.clampSingers('2'), 2);
    assert.equal(Pitch.clampSingers('x'), 1);
});

test('pitch: open-coded clamps are gone from the server (source pin)', () => {
    const server = read('server.js');
    assert.ok(!server.includes('function pitchNum'), 'no local pitchNum definitions');
    assert.ok(server.includes('KaraokePitch.clampPitch'), 'server uses clampPitch');
    assert.ok(server.includes('KaraokePitch.clampSingers'), 'server uses clampSingers');
});

// ---------------------------------------------------------------- apiclient

function stubFetch(handler) {
    const calls = [];
    global.fetch = async (url, init) => { calls.push({ url, init }); return handler(url, init, calls.length); };
    return calls;
}
const jsonRes = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });

test('apiclient: adminFetch resolves {status, data} and adds the token', async () => {
    const calls = stubFetch(() => jsonRes(200, { hello: 'world' }));
    const adminFetch = Api.createAdminFetch({ getToken: () => 'tok1' });
    const out = await adminFetch('/api/x', { method: 'POST', body: '{}' });
    assert.equal(out.status, 200);
    assert.deepEqual(out.data, { hello: 'world' });
    assert.equal(calls[0].init.headers.Authorization, 'Bearer tok1');
    assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
});

test('apiclient: a 401 with a fresh token from the hook retries exactly once', async () => {
    let n = 0;
    stubFetch(() => (++n === 1 ? jsonRes(401, { error: 'expired' }) : jsonRes(200, { ok: true })));
    let saved = null, unauthorized = 0;
    const adminFetch = Api.createAdminFetch({
        getToken: () => 'old',
        setToken: (t) => { saved = t; },
        refreshToken: async () => 'new',
        onUnauthorized: () => { unauthorized++; }
    });
    const out = await adminFetch('/api/x');
    assert.equal(out.status, 200);
    assert.equal(saved, 'new');
    assert.equal(unauthorized, 0);
    assert.equal(n, 2);
});

test('apiclient: a 401 without a usable refresh surfaces onUnauthorized', async () => {
    stubFetch(() => jsonRes(401, { error: 'nope' }));
    let unauthorized = 0;
    const adminFetch = Api.createAdminFetch({
        getToken: () => 'old',
        refreshToken: async () => 'old', // same token: no retry
        onUnauthorized: () => { unauthorized++; }
    });
    const out = await adminFetch('/api/x');
    assert.equal(out.status, 401);
    assert.equal(unauthorized, 1);
});

test('apiclient: a network failure resolves to status 0, never throws', async () => {
    global.fetch = async () => { throw new Error('socket gone'); };
    const adminFetch = Api.createAdminFetch({ getToken: () => 't' });
    const out = await adminFetch('/api/x');
    assert.equal(out.status, 0);
    assert.equal(out.data, null);
    assert.match(out.error, /socket gone/);
    const pub = await Api.publicApi('/api/y');
    assert.equal(pub.status, 0);
});

test('apiclient: sessionFetch returns the raw Response and runs the 401 hook', async () => {
    const calls = stubFetch(() => jsonRes(401, {}));
    let unauthorized = 0;
    const sessionFetch = Api.createSessionFetch({
        getToken: () => 'tok9',
        onUnauthorized: () => { unauthorized++; }
    });
    const res = await sessionFetch('/api/z', { headers: { 'X-A': '1' } });
    assert.equal(res.status, 401);
    assert.equal(typeof res.json, 'function');
    assert.equal(calls[0].init.headers.Authorization, 'Bearer tok9');
    assert.equal(calls[0].init.headers['X-A'], '1');
    assert.equal(unauthorized, 1);
});

test('apiclient: the pages build on the shared contracts (source pins)', () => {
    const serverlink = read('public/player/lib/serverlink.js');
    assert.ok(serverlink.includes('ApiClient.createAdminFetch'), 'serverlink delegates');
    const admin = read('public/admin.html');
    assert.ok(admin.includes('KaraokeApi.createSessionFetch'), 'dashboard uses the session contract');
    const setup = read('public/setup.html');
    assert.ok(setup.includes('KaraokeApi.createSessionFetch'), 'setup uses the session contract');
    const shell = read('public/player/lib/singershell.js');
    assert.ok(shell.includes('KaraokeApi.publicApi'), 'singer shell uses publicApi');
    assert.ok(!shell.includes('await fetch('), 'no raw fetches left in the singer shell');
    assert.ok(read('public/venueid.html').includes('KaraokeApi.publicApi'), 'singer page uses publicApi');
    assert.ok(read('public/queue.html').includes('KaraokeApi.publicApi'), 'queue page uses publicApi');
});

// ---------------------------------------------------------------- Creator internals

test('creator: spawnCapture is the pipeline one, with a timeout', async () => {
    await assert.rejects(
        Pipeline.spawnCapture(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { timeoutMs: 120 }),
        /timed out/
    );
    const pkg = read('creator-service/lib/package.js');
    assert.ok(pkg.includes("require('./pipeline.js')"), 'package uses the pipeline spawnCapture');
    assert.ok(!pkg.includes('function spawnCapture'), 'package copy is gone');
});

test('creator: the caller-less checkRequirements copy is deleted', () => {
    assert.ok(!('checkRequirements' in Creator), 'creator.js copy gone');
    assert.ok(!('CREATOR_MINIMUMS' in Creator), 'CREATOR_MINIMUMS gone');
    assert.equal(typeof Tools.checkRequirements, 'function', 'the tools.js one (the used one) remains');
    const server = read('creator-service/server.js');
    assert.ok(server.includes('Tools.checkRequirements'), 'the service calls the tools.js one');
});

// ---------------------------------------------------------------- csv

test('csvrows: RFC 4180 splitting', () => {
    assert.deepEqual(CsvRows.parseCsvRows('a,b\nc,d'), [['a', 'b'], ['c', 'd']]);
    assert.deepEqual(CsvRows.parseCsvRows('a,b\r\nc,d\r\n'), [['a', 'b'], ['c', 'd']]);
    assert.deepEqual(CsvRows.parseCsvRows('"x,y","q""z"'), [['x,y', 'q"z']]);
    assert.deepEqual(CsvRows.parseCsvRows('"two\nlines",b'), [['two\nlines', 'b']]);
    assert.deepEqual(CsvRows.parseCsvRows('\uFEFFa,b'), [['a', 'b']]);
    assert.deepEqual(CsvRows.parseCsvRows('a,b\n\nc,d\n'), [['a', 'b'], ['c', 'd']]);
    assert.deepEqual(CsvRows.parseCsvRows(''), []);
    assert.deepEqual(CsvRows.parseCsvRows('single'), [['single']]);
});

test('csvrows: the scanner feeds in slices to the same rows', () => {
    const text = 'Artist,Title\n"Say ""Hi""",Multi\nLine,"Two\nLines"\nLast,NoNewline';
    const scanner = new CsvRows.CsvRowScanner();
    let rows = [];
    for (let off = 0; off < text.length; off += 7) rows = rows.concat(scanner.feed(text.slice(off, off + 7)));
    rows = rows.concat(scanner.finish());
    assert.deepEqual(rows, CsvRows.parseCsvRows(text));
});

test('csv: the songbook policy rides the shared parser', async () => {
    const csv = 'Artist,Title\nBeatles,Hey Jude\nBeatles,Hey Jude\n,No Artist\nLast,NoNewline';
    const r = await Songbook.parseSongbookCsv(csv);
    assert.equal(r.songs.length, 2);
    assert.equal(r.rows, 5); // header + 4 data rows
    assert.equal(r.skipped, 3); // header, the duplicate, the empty artist
    assert.ok(r.songs[0].id.startsWith('sb:'));
    const server = read('server.js');
    assert.ok(server.includes('KaraokeCsvRows.parseCsvRows'), 'server import uses the shared parser');
    assert.ok(!server.includes("require('csv-parser')"), 'csv-parser is gone from the server');
});

// ---------------------------------------------------------------- resolve factory

function mockHandle(name, file, hang) {
    return {
        kind: 'file', name,
        getFile: hang ? () => new Promise(() => {}) : async () => file
    };
}

test('resolve: createFileAccess resolves, caches and stem-scans like the player', async () => {
    const mp3 = { name: 'Song.mp3' };
    const cdg = { name: 'song.CDG' };
    const listing = new Map([
        ['song.mp3', { name: 'Song.mp3', kind: 'file', handle: mockHandle('Song.mp3', mp3) }],
        ['song.cdg', { name: 'song.CDG', kind: 'file', handle: mockHandle('song.CDG', cdg) }]
    ]);
    const resolver = {
        resolveSegments: async (rel) => {
            const e = listing.get(rel[rel.length - 1].toLowerCase());
            return e ? { handle: e.handle, rel } : null;
        },
        listDir: async () => listing
    };
    const access = Resolve.createFileAccess({ resolver });
    const track = { id: 't1', _rel: ['Song.mp3'] };
    assert.equal(await access.fileForTrack(track), mp3);
    // Stored sibling name is wrong case AND wrong name stem case: the scan finds it.
    assert.equal(await access.siblingFile(track, 'SONG.cdg'), cdg);
    // Missing track resolves to null, not a throw.
    assert.equal(await access.fileForTrack({ id: 't2', _rel: ['Nope.mp3'] }), null);
});

test('resolve: a hung drive read fails with the timeout flag', async () => {
    const resolver = {
        resolveSegments: async () => ({ handle: mockHandle('Song.mp3', null, true), rel: ['Song.mp3'] }),
        listDir: async () => new Map()
    };
    const access = Resolve.createFileAccess({ resolver, timeoutMs: 60 });
    await assert.rejects(access.fileForTrack({ id: 't9', _rel: ['Song.mp3'] }), (e) => {
        assert.equal(e.driveReadTimeout, true);
        assert.match(e.message, /drive stopped answering/);
        return true;
    });
});

test('resolve: the CDG tester adopts the factory (source pin)', () => {
    const tester = read('public/player/cdg-tester.js');
    assert.ok(tester.includes('createFileAccess'), 'tester uses createFileAccess');
});

// ---------------------------------------------------------------- spotify

test('spotify: beginLinkFlow validates, stashes and navigates', async () => {
    Spotify.setRedirectUri('https://example.test/player/');
    const store = new Map();
    const storage = { setItem: (k, v) => store.set(k, v), getItem: (k) => store.get(k) };
    let url = null;
    const noId = await Spotify.beginLinkFlow({ clientId: '  ', storage, navigate: (u) => { url = u; } });
    assert.equal(noId.ok, false);
    assert.equal(noId.reason, 'no-client-id');
    const ok = await Spotify.beginLinkFlow({
        clientId: 'cid123', storage, navigate: (u) => { url = u; },
        extraSession: { 'spotify-tester-return': '1' }
    });
    assert.equal(ok.ok, true);
    assert.ok(store.get('spotify-pkce-verifier'));
    assert.ok(store.get('spotify-oauth-state'));
    assert.equal(store.get('spotify-tester-return'), '1');
    assert.match(url, /^https:\/\/accounts\.spotify\.com\/authorize\?/);
    assert.match(url, /client_id=cid123/);
    assert.match(url, /code_challenge=/);
    Spotify.setRedirectUri('');
    const noUri = await Spotify.beginLinkFlow({ clientId: 'cid123', storage, navigate: () => {} });
    assert.equal(noUri.ok, false);
    assert.equal(noUri.reason, 'no-redirect-uri');
});

test('spotify: both pages use the shared flow (source pins)', () => {
    assert.ok(read('public/player/app.js').includes('beginLinkFlow'), 'player delegates');
    assert.ok(read('public/player/spotify-tester.js').includes('beginLinkFlow'), 'tester delegates');
});

// ---------------------------------------------------------------- atomic writes

test('atomic: the Creator writes through lib/atomic.js and leaves no temp behind', () => {
    const Atomic = require(path.join(ROOT, 'creator-service/lib/atomic.js'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-'));
    const file = path.join(dir, 'sub', 'job.json');
    Atomic.atomicWriteJson(file, { a: 1 }, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { a: 1 });
    Atomic.atomicWriteJson(file, { a: 2 }, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { a: 2 });
    const leftovers = [];
    (function walk(d) {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            if (e.isDirectory()) walk(path.join(d, e.name));
            else leftovers.push(e.name);
        }
    })(dir);
    assert.deepEqual(leftovers, ['job.json']);
    assert.ok(read('creator-service/lib/jobs.js').includes('atomicWriteJson'), 'jobs store uses it');
    assert.ok(read('creator-service/lib/package.js').includes('atomicWriteJson'), 'settings save uses it');
    assert.ok(!read('creator-service/lib/package.js').includes("settingsPath + '.tmp'"), 'fixed temp name gone');
    const server = read('server.js');
    assert.ok(server.includes("'.tmp-' + process.pid"), 'server saveJson uses a unique temp name');
    fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- levenshtein

test('levenshtein: shared distances, bounded superset, Creator parity', () => {
    const pairs = [['kitten', 'sitting', 3], ['flaw', 'lawn', 2], ['', 'abc', 3], ['abc', 'abc', 0], ['gumbo', 'gambol', 2], ['a', '', 1]];
    for (const [a, b, d] of pairs) {
        assert.equal(Lev.levenshtein(a, b), d, a + '/' + b);
        assert.equal(Creator.levenshtein(a, b), d, 'creator parity ' + a + '/' + b);
    }
    assert.equal(Lev.levenshtein('abc', 'abcdefgh', 2), 3); // length gap > max: max + 1
    assert.equal(Lev.levenshtein('kitten', 'sitting', 2), 3); // true distance when lengths are close
    const server = read('server.js');
    assert.ok(server.includes("require('./public/player/lib/levenshtein.js')"), 'server uses the shared one');
    assert.ok(!server.includes('function levenshtein'), 'server copy is gone');
});
