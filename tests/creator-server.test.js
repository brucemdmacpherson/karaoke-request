// Karaoke Creator server pipeline (PR 1 of the Creator
// stack): job lifecycle for extraction and vocal removal,
// Genius search/lyrics, the songbook append endpoint, and
// the titleCard field surviving the library backup cleaner.
// Every external boundary is faked: yt-dlp and Demucs are
// small Node scripts the test writes and points the server
// at through its Creator env config, and Genius is a local
// HTTP server standing in for api.genius.com.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { startServer } = require('./helpers/server.js');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function writeFakeTools(dir) {
    // Fake yt-dlp: honours the -o template, writes a fake
    // source.mp3 plus the kept source.mp4, prints the JSON
    // metadata line the real tool prints.
    const ytdlp = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
fs.writeFileSync(path.join(path.dirname(process.argv[1]), 'yt-dlp-argv.json'), JSON.stringify(args));
const oi = args.indexOf('-o');
const tpl = args[oi + 1];
const mp3 = tpl.replace('%(ext)s', 'mp3');
const mp4 = tpl.replace('%(ext)s', 'mp4');
fs.writeFileSync(mp3, 'FAKEAUDIO');
fs.writeFileSync(mp4, 'FAKEVIDEO');
console.log(JSON.stringify({ title: "Test Artist - Test Song (Official Video)", uploader: "Test Artist - Topic" }));
`;
    // Fake Demucs: creates stems/<model>/<base>/no_vocals.mp3
    // under the -o directory for the input file.
    const demucs = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const oi = args.indexOf('-o');
const outDir = args[oi + 1];
const model = args[args.indexOf('-n') + 1];
const src = args[args.length - 1];
const base = path.basename(src).replace(/\\.[^.]+$/, '');
const dest = path.join(outDir, model, base);
fs.mkdirSync(dest, { recursive: true });
fs.writeFileSync(path.join(dest, 'no_vocals.mp3'), 'FAKEINSTRUMENTAL');
`;
    const y = path.join(dir, 'fake-yt-dlp');
    const d = path.join(dir, 'fake-demucs');
    fs.writeFileSync(y, ytdlp, { mode: 0o755 });
    fs.writeFileSync(d, demucs, { mode: 0o755 });
    return { ytdlp: y, demucs: d };
}

function startFakeGenius() {
    const server = http.createServer((req, res) => {
        const base = 'http://127.0.0.1:' + server.address().port;
        if (req.url.startsWith('/search')) {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ response: { hits: [
                { type: 'song', result: { id: 42, title: 'Test Song', primary_artist: { name: 'Test Artist' }, url: base + '/test-artist-test-song-lyrics' } }
            ] } }));
            return;
        }
        if (req.url.startsWith('/test-artist-test-song-lyrics')) {
            res.setHeader('Content-Type', 'text/html');
            res.end('<html><body><div data-lyrics-container="true">3 Contributors<br/>[Verse]<br/>First fake line<br/>Second fake line</div></body></html>');
            return;
        }
        res.statusCode = 404;
        res.end('nope');
    });
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function waitForJob(srv, token, venueId, jobId, want, timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
        const r = await srv.request('GET', `/api/admin/venues/${venueId}/creator/jobs/${jobId}`, undefined, { token });
        last = r.json && r.json.job;
        if (last && (last.status === want || last.status === 'error')) return last;
        await sleep(100);
    }
    throw new Error('job did not reach ' + want + ': ' + JSON.stringify(last));
}

test('creator pipeline: extract, remove vocals, genius, songbook append', async (t) => {
    const toolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-tools-'));
    const tools = writeFakeTools(toolDir);
    const genius = await startFakeGenius();
    const geniusBase = 'http://127.0.0.1:' + genius.address().port;
    const srv = await startServer({ env: {
        KARAOKE_CREATOR_YTDLP: tools.ytdlp,
        KARAOKE_CREATOR_SEPARATOR: tools.demucs,
        // MDX is the default engine since Dec 7, 2026; this
        // pipeline test fakes Demucs, so pin the engine.
        KARAOKE_CREATOR_ENGINE: 'demucs',
        GENIUS_ACCESS_TOKEN: 'test-token',
        KARAOKE_GENIUS_API_BASE: geniusBase
    } });
    t.after(async () => { await srv.stop(); genius.close(); fs.rmSync(toolDir, { recursive: true, force: true }); });

    const owner = await srv.login();
    let r = await srv.request('POST', '/api/setup/venue', { name: 'Creator Venue' }, { token: owner });
    assert.equal(r.status, 200);
    const venueId = r.json.venue.id;
    const vp = (s) => `/api/admin/venues/${encodeURIComponent(venueId)}/${s}`;

    // A bad link is refused before any job exists.
    r = await srv.request('POST', vp('creator/jobs'), { url: 'https://vimeo.com/123' }, { token: owner });
    assert.equal(r.status, 400);

    // Extraction runs as a job and prefills artist/title.
    r = await srv.request('POST', vp('creator/jobs'), { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }, { token: owner });
    assert.equal(r.status, 200);
    const jobId = r.json.job.id;
    let job = await waitForJob(srv, owner, venueId, jobId, 'ready');
    assert.equal(job.status, 'ready');
    // The extraction argv hands yt-dlp this app's own Node
    // as its JavaScript runtime (Dec 9, 2026): current
    // yt-dlp cannot extract from YouTube without one and
    // enables only deno by default.
    const ytdlpArgv = JSON.parse(fs.readFileSync(path.join(toolDir, 'yt-dlp-argv.json'), 'utf8'));
    const jsIdx = ytdlpArgv.indexOf('--js-runtimes');
    assert.ok(jsIdx !== -1, 'extraction passes --js-runtimes: ' + JSON.stringify(ytdlpArgv));
    assert.match(ytdlpArgv[jsIdx + 1], /^node:/, 'the runtime is node:<path to the app Node binary>');
    assert.equal(job.artist, 'Test Artist');
    assert.equal(job.title, 'Test Song');
    assert.equal(job.hasSource, true);
    assert.equal(job.hasVideo, true);
    assert.equal(job.hasInstrumental, false);

    // The source file is downloadable for the studio.
    const fileRes = await fetch(srv.base + vp(`creator/jobs/${jobId}/file/source`), { headers: { Authorization: 'Bearer ' + owner } });
    assert.equal(fileRes.status, 200);
    assert.equal(await fileRes.text(), 'FAKEAUDIO');

    // Remove vocals is an explicit step; then the
    // instrumental is ready and downloadable.
    r = await srv.request('POST', vp(`creator/jobs/${jobId}/remove-vocals`), {}, { token: owner });
    assert.equal(r.status, 200);
    job = await waitForJob(srv, owner, venueId, jobId, 'instrumental-ready');
    assert.equal(job.hasInstrumental, true);
    assert.equal(job.vocalSkipped, false);
    const instRes = await fetch(srv.base + vp(`creator/jobs/${jobId}/file/instrumental`), { headers: { Authorization: 'Bearer ' + owner } });
    assert.equal(await instRes.text(), 'FAKEINSTRUMENTAL');

    // Genius search + lyrics import through the fake API.
    r = await srv.request('GET', vp('creator/genius/search') + '?q=' + encodeURIComponent('Test Artist Test Song'), undefined, { token: owner });
    assert.equal(r.status, 200);
    assert.equal(r.json.configured, true);
    assert.equal(r.json.results.length, 1);
    assert.equal(r.json.results[0].artist, 'Test Artist');
    r = await srv.request('POST', vp('creator/genius/lyrics'), { url: r.json.results[0].url }, { token: owner });
    assert.equal(r.status, 200);
    assert.equal(r.json.lyrics, '[Verse]\nFirst fake line\nSecond fake line');

    // A non-Genius URL is refused (the server is not a
    // general fetcher).
    r = await srv.request('POST', vp('creator/genius/lyrics'), { url: 'https://example.com/anything' }, { token: owner });
    assert.equal(r.status, 400);

    // Songbook append: since the Dec 7, 2026 unification the
    // append always lands in the ONE shared songbook (the same
    // songs.json the Songs dialog edits), even before any CSV
    // upload, so a created track is requestable right away.
    const bookBefore = await srv.request('GET', vp('songbook'), undefined, { token: owner });
    const baseCount = bookBefore.json.count || 0;
    r = await srv.request('POST', vp('songbook/append'), { artist: 'Test Artist', title: 'Test Song' }, { token: owner });
    assert.equal(r.status, 200);
    assert.equal(r.json.added, true);
    assert.equal(r.json.songbookSet, true);
    assert.equal(r.json.count, baseCount + 1);

    // Uploading a curated songbook REPLACES the shared book
    // (the appended song goes with the rest), then appends
    // land and dedupe against the new book.
    r = await srv.request('POST', vp('songbook'), { csv: 'Artist,Title\nExisting Artist,Existing Song\n' }, { token: owner });
    assert.equal(r.status, 200);
    r = await srv.request('POST', vp('songbook/append'), { artist: 'Test Artist', title: 'Test Song' }, { token: owner });
    assert.equal(r.json.added, true);
    assert.equal(r.json.count, 2);
    r = await srv.request('POST', vp('songbook/append'), { artist: 'test artist', title: 'TEST SONG' }, { token: owner });
    assert.equal(r.json.added, false);
    assert.equal(r.json.reason, 'duplicate');
    // The retained CSV carries the appended row.
    const csv = fs.readFileSync(path.join(srv.dir, 'players', String(venueId), 'songbook.csv'), 'utf8');
    assert.match(csv, /Test Artist,Test Song/);
    // And the singer catalog answers it.
    r = await srv.request('GET', vp('songbook'), undefined, { token: owner });
    assert.equal(r.json.count, 2);

    // titleCard survives the library backup cleaner via the
    // per-track upsert (the write-through path the studio
    // save uses for the library record). The upsert needs an
    // existing backup file, so seed one through the chunked
    // backup upload first, like the player does.
    const seedRec = {
        id: 'lyrx:seed-1', lyrxId: 'seed-1', artist: 'Seed Artist', title: 'Seed Song', genre: '', notes: '',
        kind: 'cdg', origin: 'lyrx', lyrxAlbum: '', lyrxTrack: '', lyrxPath: '', lyrxPitchKey: '',
        durationMs: -1, explicit: false, ostatus: '', mediatype: '', missing: false, pathResolved: '',
        edited: false, _rel: null
    };
    r = await srv.request('POST', vp('player-backup'), { chunk: 0, totalChunks: 1, libraryVersion: 1, library: [seedRec] }, { token: owner });
    assert.equal(r.status, 200);
    r = await srv.request('POST', vp('player-backup-track'), { track: {
        id: 'local:creator-test', lyrxId: '', artist: 'Test Artist', title: 'Test Song', genre: '', notes: '',
        kind: 'audio', origin: 'added', lyrxAlbum: '', lyrxTrack: '', lyrxPath: '', lyrxPitchKey: '',
        durationMs: -1, explicit: false, ostatus: '', mediatype: '', missing: false, pathResolved: '',
        edited: false, _rel: null, titleCard: 'Test Artist - Test Song (Creator)'
    } }, { token: owner });
    assert.equal(r.status, 200);
    // Delta sync: the write-through journals the record, so the
    // stored library is read through the effective view (GET
    // player-backup: base + journal), which is what every
    // consumer sees; the raw base file gains the record only
    // when the journal compacts (tests/library-delta-backup
    // .test.js pins that split).
    r = await srv.request('GET', vp('player-backup'), undefined, { token: owner });
    assert.equal(r.status, 200);
    const rec = (r.json.library || []).find(x => x.id === 'local:creator-test');
    assert.ok(rec, 'created record present in the server library');
    assert.equal(rec.titleCard, 'Test Artist - Test Song (Creator)');

    // Job cleanup removes the job.
    r = await srv.request('DELETE', vp(`creator/jobs/${jobId}`), undefined, { token: owner });
    assert.equal(r.status, 200);
    r = await srv.request('GET', vp(`creator/jobs/${jobId}`), undefined, { token: owner });
    assert.equal(r.status, 404);
});

test('creator: skip-vocals path, missing separator error, genius unconfigured, host role allowed', async (t) => {
    const toolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-tools-'));
    const tools = writeFakeTools(toolDir);
    const srv = await startServer({ env: {
        KARAOKE_CREATOR_YTDLP: tools.ytdlp,
        KARAOKE_CREATOR_SEPARATOR: path.join(toolDir, 'demucs-not-here'),
        // Pin Demucs: MDX is the default engine since
        // Dec 7, 2026, and this test asserts the Demucs
        // missing-tool error by name.
        KARAOKE_CREATOR_ENGINE: 'demucs'
        // No GENIUS_ACCESS_TOKEN: search must answer configured:false.
    } });
    t.after(async () => { await srv.stop(); fs.rmSync(toolDir, { recursive: true, force: true }); });

    const owner = await srv.login();
    let r = await srv.request('POST', '/api/setup/venue', { name: 'Skip Venue' }, { token: owner });
    const venueId = r.json.venue.id;
    const vp = (s) => `/api/admin/venues/${encodeURIComponent(venueId)}/${s}`;

    // Genius without a token: configured false, no results,
    // and the studio falls back to paste (no error).
    r = await srv.request('GET', vp('creator/genius/search') + '?q=anything', undefined, { token: owner });
    assert.equal(r.status, 200);
    assert.equal(r.json.configured, false);
    assert.deepEqual(r.json.results, []);

    // A host account (not owner, not manager) can run the
    // Creator: the studio is open to any dashboard role.
    // Venues are per-account in this system, so the host
    // runs it against their own venue.
    r = await srv.request('POST', '/api/admin/hosts', { username: 'creatorhost', password: 'host-pass-9' }, { token: owner });
    assert.equal(r.status, 200);
    const host = await srv.login('creatorhost', 'host-pass-9');
    r = await srv.request('POST', '/api/setup/venue', { name: 'Host Venue' }, { token: host });
    assert.equal(r.status, 200);
    const hostVenueId = r.json.venue.id;
    const hp = (s) => `/api/admin/venues/${encodeURIComponent(hostVenueId)}/${s}`;

    r = await srv.request('POST', hp('creator/jobs'), { url: 'https://youtu.be/dQw4w9WgXcQ' }, { token: host });
    assert.equal(r.status, 200);
    const jobId = r.json.job.id;
    const job = await waitForJob(srv, host, hostVenueId, jobId, 'ready');
    assert.equal(job.status, 'ready');

    // Skip vocals: the extracted audio becomes the
    // instrumental as-is.
    r = await srv.request('POST', hp(`creator/jobs/${jobId}/skip-vocals`), {}, { token: host });
    assert.equal(r.status, 200);
    assert.equal(r.json.job.hasInstrumental, true);
    assert.equal(r.json.job.vocalSkipped, true);
    assert.equal(r.json.job.status, 'instrumental-ready');

    // A second job whose separator binary does not exist
    // lands in error with the tool named, not a hang.
    r = await srv.request('POST', hp('creator/jobs'), { url: 'https://youtu.be/dQw4w9WgXcQ' }, { token: host });
    const job2 = r.json.job.id;
    await waitForJob(srv, host, hostVenueId, job2, 'ready');
    r = await srv.request('POST', hp(`creator/jobs/${job2}/remove-vocals`), {}, { token: host });
    assert.equal(r.status, 200);
    const failed = await waitForJob(srv, host, hostVenueId, job2, 'error');
    assert.equal(failed.status, 'error');
    assert.match(failed.error, /Demucs is not installed on the server/);

    // Unauthenticated calls are refused.
    r = await srv.request('POST', vp('creator/jobs'), { url: 'https://youtu.be/dQw4w9WgXcQ' });
    assert.equal(r.status, 401);
});

// --- The lyrics source chain -----------------------------------
// A fake "web": a search endpoint answering DuckDuckGo-shaped
// HTML whose result links point at its own pages, plus a
// lyrics.ovh-shaped endpoint. Which pieces work is set per
// test, so the chain order and the fallbacks are observable.
function startFakeLyricsWeb(opts) {
    const o = Object.assign({ links: [], pages: {}, ovhLyrics: null, lrclibLyrics: null }, opts || {});
    const server = http.createServer((req, res) => {
        const base = 'http://127.0.0.1:' + server.address().port;
        if (req.url.startsWith('/api/get') || req.url.startsWith('/api/search')) {
            // LRCLIB shape: /api/get answers one object (404
            // when unknown), /api/search an array.
            if (o.lrclibLyrics) {
                res.setHeader('Content-Type', 'application/json');
                res.end(req.url.startsWith('/api/search')
                    ? JSON.stringify([{ plainLyrics: o.lrclibLyrics }])
                    : JSON.stringify({ plainLyrics: o.lrclibLyrics }));
            } else {
                res.statusCode = 404;
                res.end(JSON.stringify({ message: 'Not found' }));
            }
            return;
        }
        if (req.url.startsWith('/search')) {
            const anchors = o.links.map(u =>
                '<a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=' +
                encodeURIComponent(base + u) + '&amp;rut=x">result</a>').join('\n');
            res.setHeader('Content-Type', 'text/html');
            res.end('<html><body>' + anchors + '</body></html>');
            return;
        }
        if (req.url.startsWith('/v1/')) {
            if (o.ovhLyrics) {
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify({ lyrics: o.ovhLyrics }));
            } else {
                res.statusCode = 404;
                res.end(JSON.stringify({ error: 'No lyrics found' }));
            }
            return;
        }
        if (Object.prototype.hasOwnProperty.call(o.pages, req.url)) {
            res.setHeader('Content-Type', 'text/html');
            res.end(o.pages[req.url]);
            return;
        }
        res.statusCode = 404;
        res.end('nope');
    });
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}
const GENIUS_PAGE = '<html><body><div data-lyrics-container="true">9 Contributors<br/>[Chorus]<br/>Web search line one<br/>Web search line two<br/>Web search line three</div></body></html>';
const OVH_LYRICS = 'Ovh line one\nOvh line two\nOvh line three\nOvh line four';

async function lyricsFetchSetup(t, webOpts, extraEnv) {
    const web = await startFakeLyricsWeb(webOpts);
    const base = 'http://127.0.0.1:' + web.address().port;
    const srv = await startServer({ env: Object.assign({
        KARAOKE_LRCLIB_BASE: base,
        KARAOKE_LYRICS_SEARCH_BASE: base + '/search',
        KARAOKE_LYRICS_OVH_BASE: base
    }, extraEnv || {}) });
    t.after(async () => { await srv.stop(); web.close(); });
    const owner = await srv.login();
    const r = await srv.request('POST', '/api/setup/venue', { name: 'Lyrics Venue' }, { token: owner });
    const venueId = r.json.venue.id;
    return { srv, owner, url: `/api/admin/venues/${encodeURIComponent(venueId)}/creator/lyrics/fetch` };
}

test('lyrics chain: token-free web search is the default and retries past a broken result', async (t) => {
    const { srv, owner, url } = await lyricsFetchSetup(t, {
        links: ['/pages/broken', '/pages/genius'],
        pages: {
            '/pages/broken': '<html><body><p>consent wall</p></body></html>',
            '/pages/genius': GENIUS_PAGE
        }
    });
    const r = await srv.request('POST', url, { artist: 'Test Artist', title: 'Test Song' }, { token: owner });
    assert.equal(r.status, 200);
    assert.match(r.json.lyrics, /Web search line one/);
    assert.ok(r.json.source.startsWith('web:'), 'source names the web: ' + r.json.source);
    assert.deepEqual(r.json.tried, ['lrclib', 'web-search']);
});

test('lyrics chain: LRCLIB answers first when it has the song', async (t) => {
    const LRCLIB_LYRICS = 'Lrclib line one\nLrclib line two\nLrclib line three\nLrclib line four';
    const { srv, owner, url } = await lyricsFetchSetup(t, {
        links: ['/pages/genius'],
        pages: { '/pages/genius': GENIUS_PAGE },
        ovhLyrics: OVH_LYRICS,
        lrclibLyrics: LRCLIB_LYRICS
    });
    const r = await srv.request('POST', url, { artist: 'Test Artist', title: 'Test Song' }, { token: owner });
    assert.equal(r.status, 200);
    assert.equal(r.json.source, 'lrclib');
    assert.equal(r.json.lyrics, LRCLIB_LYRICS);
    assert.deepEqual(r.json.tried, ['lrclib'], 'LRCLIB is tried first and the chain stops there');
});

test('lyrics chain: the Genius API path wins when a token is configured', async (t) => {
    const genius = await startFakeGenius();
    t.after(() => genius.close());
    const geniusBase = 'http://127.0.0.1:' + genius.address().port;
    const { srv, owner, url } = await lyricsFetchSetup(t, {
        links: ['/pages/genius'],
        pages: { '/pages/genius': GENIUS_PAGE }
    }, {
        GENIUS_ACCESS_TOKEN: 'test-token',
        KARAOKE_GENIUS_API_BASE: geniusBase
    });
    const r = await srv.request('POST', url, { artist: 'Test Artist', title: 'Test Song' }, { token: owner });
    assert.equal(r.status, 200);
    assert.equal(r.json.source, 'genius-api');
    assert.match(r.json.lyrics, /First fake line/);
    assert.deepEqual(r.json.tried, ['lrclib', 'genius-api'], 'LRCLIB (keyless, no hit here) runs before the Genius API');
});

test('lyrics chain: lyrics.ovh catches what web search misses', async (t) => {
    const { srv, owner, url } = await lyricsFetchSetup(t, {
        links: [],
        pages: {},
        ovhLyrics: OVH_LYRICS
    });
    const r = await srv.request('POST', url, { artist: 'Test Artist', title: 'Test Song' }, { token: owner });
    assert.equal(r.status, 200);
    assert.equal(r.json.source, 'lyrics.ovh');
    assert.equal(r.json.lyrics, OVH_LYRICS);
    assert.deepEqual(r.json.tried, ['lrclib', 'web-search', 'lyrics.ovh']);
});

test('lyrics chain: every source failing answers plainly and keeps the paste fallback', async (t) => {
    const { srv, owner, url } = await lyricsFetchSetup(t, { links: [], pages: {}, ovhLyrics: null });
    const r = await srv.request('POST', url, { artist: 'Nobody', title: 'Nothing' }, { token: owner });
    assert.equal(r.status, 502);
    assert.match(r.json.error, /Paste them in instead/);
    assert.deepEqual(r.json.tried, ['lrclib', 'web-search', 'lyrics.ovh']);
    // No artist/title at all is a 400, not a chain run.
    const bad = await srv.request('POST', url, {}, { token: owner });
    assert.equal(bad.status, 400);
});
