// Standalone Karaoke Creator service, v0.8.1 pieces 3 + 5:
// lyrics enter in ALL CAPS, and the Sync Editor opens on the
// lyrics box with default timings.
//
// Piece 3 (Bruce, Dec 9, 2026: "I would prefer that the lyrics
// by default are caps"): lyric text is uppercased at every
// server intake — the lyrics save (PUT /api/jobs/:id/lyrics),
// the fetch result (pipeline.fetchLyrics, both sources), and
// session builds (Editor.normalizeSession) — so job.lyrics and
// everything derived (draft lines, editor session text, CDG
// rendering, LRC export) are uppercase, while artist/title are
// never touched. Found at the fetch seam and fixed with it:
// the LRCLIB branch could never fire — parseLrclibLyrics
// returns the lyrics STRING, and the branch tested `.lyrics`
// on it (always undefined), so LRCLIB results were silently
// discarded and every fetch fell through to lyrics.ovh.
//
// Piece 5 (Bruce: "the sync editor should get the lyrics line
// by line based on the lyrics box on the first screen... I
// don't want to have to extract Sync in order to start editing
// the lyrics"; and "default timing should equally space out
// the lyrics across the song... divided equally against the
// total track length"): GET /api/jobs/:id/editor, when the job
// has saved lyrics but no timings session, serves a session
// built from the lyrics — one line per lyrics line, words
// split, count-in lines recognised — with the track duration
// divided equally across the lines and each line's words
// spread evenly over its slice (Editor.applyDefaultTimings).
// The fallback is served, never saved; an existing timings
// session is returned untouched, and Align/Extract still
// overwrite timings wholesale when they run.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createCreatorServer } = require('../creator-service/server.js');
const Creator = require('../creator-service/lib/creator.js');
const Editor = require('../creator-service/lib/editor.js');
const { Pipeline } = require('../creator-service/lib/pipeline.js');

function listen(server) {
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

async function startCreator(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-intake-'));
    const config = {
        envFile: path.join(dir, '.env'),
        port: 0,
        bind: '127.0.0.1',
        dataDir: path.join(dir, 'data'),
        jobsDir: path.join(dir, 'data', 'jobs'),
        assetsDir: path.join(dir, 'data', 'assets'),
        ownerUsername: 'owner',
        ownerPassword: 'creator-pw',
        ownerConfigured: true,
        karaokeBase: 'http://127.0.0.1:1',
        karaokeUsername: '',
        karaokePassword: '',
        bridgeConfigured: false
    };
    const svc = createCreatorServer(config);
    const port = await listen(svc.server);
    t.after(() => { svc.server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    return { base: 'http://127.0.0.1:' + port, config, store: svc.store };
}

async function call(base, method, p, body, cookie) {
    const res = await fetch(base + p, {
        method,
        headers: Object.assign(body === undefined ? {} : { 'Content-Type': 'application/json' }, cookie ? { Cookie: cookie } : {}),
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json, cookie: res.headers.get('set-cookie') };
}

async function login(base) {
    const r = await call(base, 'POST', '/api/login', { username: 'owner', password: 'creator-pw' });
    assert.equal(r.status, 200);
    return r.cookie.split(';')[0];
}

async function createJob(base, cookie, body) {
    const r = await call(base, 'POST', '/api/jobs', body || { mode: 2, artist: 'A', title: 'T' }, cookie);
    assert.equal(r.status, 201);
    return r.json.job;
}

// --- Piece 3: the normaliser itself --------------------------------

test('caps: uppercaseLyrics uppercases Unicode-aware and leaves non-letters alone', () => {
    assert.equal(Creator.uppercaseLyrics('hello World, again'), 'HELLO WORLD, AGAIN');
    assert.equal(Creator.uppercaseLyrics('café ß ü'), 'CAFÉ SS Ü');
    assert.equal(Creator.uppercaseLyrics('---- ----'), '---- ----');
    assert.equal(Creator.uppercaseLyrics('123 !!! (yeah)'), '123 !!! (YEAH)');
    assert.equal(Creator.uppercaseLyrics(''), '');
    assert.equal(Creator.uppercaseLyrics(null), '');
    assert.equal(Creator.uppercaseLyrics(undefined), '');
});

test('caps: normalizeSession caps line and word text, timings and tags untouched', () => {
    const s = Editor.normalizeSession({ lines: [
        { text: 'hello world', singer: '1', words: [{ text: 'hello', start: 1, end: 1.5 }, { text: 'world', start: 1.5, end: 2 }] },
        { text: '---- ----', words: [] }
    ] });
    assert.equal(s.lines[0].text, 'HELLO WORLD');
    assert.deepEqual(s.lines[0].words.map(w => w.text), ['HELLO', 'WORLD']);
    assert.equal(s.lines[0].words[0].start, 1);
    assert.equal(s.lines[0].words[1].end, 2);
    assert.equal(s.lines[1].text, '---- ----');
});

// --- Piece 3: the server seams --------------------------------------

test('caps: the lyrics save stores caps and never touches artist or title', async (t) => {
    const { base } = await startCreator(t);
    const cookie = await login(base);
    const job = await createJob(base, cookie, { mode: 1, artist: 'Mixed Case', title: 'Some Title' });
    const saved = await call(base, 'PUT', '/api/jobs/' + job.id + '/lyrics',
        { artist: 'Mixed Case', title: 'Some Title', lyrics: 'first line\nSecond Line\n---- ----\n' }, cookie);
    assert.equal(saved.status, 200);
    assert.equal(saved.json.job.lyrics, 'FIRST LINE\nSECOND LINE\n---- ----\n');
    assert.equal(saved.json.job.artist, 'Mixed Case');
    assert.equal(saved.json.job.title, 'Some Title');
});

test('caps: an editor timings save stores the session and its LRC in caps', async (t) => {
    const { base } = await startCreator(t);
    const cookie = await login(base);
    const job = await createJob(base, cookie);
    const session = { lines: [{ text: 'hello world', words: [{ text: 'hello', start: 1, end: 1.5 }, { text: 'world', start: 1.5, end: 2 }] }] };
    const saved = await call(base, 'PUT', '/api/jobs/' + job.id + '/timings', { session }, cookie);
    assert.equal(saved.status, 200);
    assert.equal(saved.json.job.timings.lines[0].text, 'HELLO WORLD');
    assert.deepEqual(saved.json.job.timings.lines[0].words.map(w => w.text), ['HELLO', 'WORLD']);
    assert.match(saved.json.job.timingsLrc, /HELLO/);
});

test('caps: the lyrics fetch returns caps from LRCLIB (whose branch can fire again)', async (t) => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
        if (String(url).includes('lrclib.net')) {
            return { ok: true, json: async () => [{ plainLyrics: 'line one\nline two\nline three\nline four\n' }] };
        }
        return { ok: false, json: async () => ({}) };
    };
    t.after(() => { globalThis.fetch = realFetch; });
    const pipeline = new Pipeline({ store: null, bins: {}, venvDir: '', modelDir: '' });
    const out = await pipeline.fetchLyrics('A', 'T');
    assert.equal(out.source, 'lrclib');
    assert.equal(out.lyrics, 'LINE ONE\nLINE TWO\nLINE THREE\nLINE FOUR');
});

test('caps: the lyrics fetch returns caps from lyrics.ovh when LRCLIB has nothing', async (t) => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
        if (String(url).includes('lrclib.net')) return { ok: false, json: async () => ({}) };
        if (String(url).includes('lyrics.ovh')) {
            return { ok: true, json: async () => ({ lyrics: 'alpha line one\nbravo line two\ncharlie line three\ndelta line four\n' }) };
        }
        return { ok: false, json: async () => ({}) };
    };
    t.after(() => { globalThis.fetch = realFetch; });
    const pipeline = new Pipeline({ store: null, bins: {}, venvDir: '', modelDir: '' });
    const out = await pipeline.fetchLyrics('A', 'T');
    assert.equal(out.source, 'lyrics.ovh');
    assert.equal(out.lyrics, 'ALPHA LINE ONE\nBRAVO LINE TWO\nCHARLIE LINE THREE\nDELTA LINE FOUR');
});

// --- Piece 5: default timings in the model --------------------------

test('default timings: lines split the duration equally and words spread within their slice', () => {
    const s = Editor.normalizeSession(Creator.createWordSession('one two\nalpha beta gamma\n---- ----\nlast'));
    Editor.applyDefaultTimings(s, 120);
    const wins = s.lines.map(l => [l.words[0].start, l.words[l.words.length - 1].end]);
    assert.deepEqual(wins, [[0, 30], [30, 60], [60, 90], [90, 120]]);
    assert.deepEqual(s.lines[0].words.map(w => [w.start, w.end]), [[0, 15], [15, 30]]);
    assert.deepEqual(s.lines[1].words.map(w => [w.start, w.end]), [[30, 40], [40, 50], [50, 60]]);
    assert.deepEqual(s.lines[3].words.map(w => [w.start, w.end]), [[90, 120]]);
    // In order and non-overlapping across the whole session.
    const flat = s.lines.flatMap(l => l.words);
    for (let i = 1; i < flat.length; i++) assert.ok(flat[i].start >= flat[i - 1].end, 'word ' + i + ' starts no earlier than the previous word ends');
});

test('default timings: no usable duration leaves the session untimed, and timed lines are left alone', () => {
    const s = Editor.normalizeSession(Creator.createWordSession('one two\nthree four'));
    Editor.applyDefaultTimings(s, null);
    assert.ok(s.lines.every(l => l.words.every(w => w.start === null)));
    Editor.applyDefaultTimings(s, 0);
    assert.ok(s.lines.every(l => l.words.every(w => w.start === null)));
    const mixed = Editor.normalizeSession({ lines: [
        { text: 'already timed', words: [{ text: 'already', start: 5, end: 6 }, { text: 'timed', start: 6, end: 7 }] },
        { text: 'not timed', words: [{ text: 'not', start: null, end: null }, { text: 'timed', start: null, end: null }] }
    ] });
    Editor.applyDefaultTimings(mixed, 100);
    assert.equal(mixed.lines[0].words[0].start, 5);
    assert.deepEqual(mixed.lines[1].words.map(w => [w.start, w.end]), [[0, 50], [50, 100]]);
});

test('default timings: blank spacing lines take no slice', () => {
    const s = Editor.normalizeSession(Creator.createWordSession('one\n\ntwo\nthree'));
    Editor.applyDefaultTimings(s, 90);
    const timedLines = s.lines.filter(l => l.words.length);
    assert.deepEqual(timedLines.map(l => [l.words[0].start, l.words[0].end]), [[0, 30], [30, 60], [60, 90]]);
});

// --- Piece 5: the editor endpoint -----------------------------------

function seedLyricsJob(store, extra) {
    const job = store.create({ mode: 2, artist: 'A', title: 'T' });
    job.lyrics = 'FIRST LINE HERE\nSECOND LINE HERE\nTHIRD LINE HERE\nFOURTH LINE HERE';
    job.sourceMeta = { durationSec: 120 };
    Object.assign(job, extra || {});
    store.save(job);
    return job;
}

test('editor fallback: lyrics with no timings open line by line with equal default timings', async (t) => {
    const { base, store } = await startCreator(t);
    const cookie = await login(base);
    const job = seedLyricsJob(store);
    const out = await call(base, 'GET', '/api/jobs/' + job.id + '/editor', undefined, cookie);
    assert.equal(out.status, 200);
    assert.equal(out.json.draft, null);
    const lines = out.json.timings.lines;
    assert.equal(lines.length, 4);
    assert.deepEqual(lines.map(l => l.text), ['FIRST LINE HERE', 'SECOND LINE HERE', 'THIRD LINE HERE', 'FOURTH LINE HERE']);
    assert.deepEqual(lines.map(l => l.words.map(w => w.text)), [
        ['FIRST', 'LINE', 'HERE'], ['SECOND', 'LINE', 'HERE'], ['THIRD', 'LINE', 'HERE'], ['FOURTH', 'LINE', 'HERE']
    ]);
    // 120 s over 4 lines: 30 s slices, 3 words sharing each slice.
    assert.deepEqual(lines.map(l => [l.words[0].start, l.words[2].end]), [[0, 30], [30, 60], [60, 90], [90, 120]]);
    assert.deepEqual(lines[0].words.map(w => [w.start, w.end]), [[0, 10], [10, 20], [20, 30]]);
    // The fallback is served, not saved: the stored job still has no timings.
    const stored = await call(base, 'GET', '/api/jobs/' + job.id, undefined, cookie);
    assert.equal(stored.json.job.timings, undefined);
});

test('editor fallback: a count-in line takes its equal slice and its pips divide it by dash count', async (t) => {
    const { base, store } = await startCreator(t);
    const cookie = await login(base);
    const job = seedLyricsJob(store, { lyrics: '---- ----\nFIRST SUNG LINE\nSECOND SUNG LINE', sourceMeta: { durationSec: 90 } });
    const out = await call(base, 'GET', '/api/jobs/' + job.id + '/editor', undefined, cookie);
    const lines = out.json.timings.lines;
    assert.equal(lines.length, 3);
    assert.equal(lines[0].text, '---- ----');
    assert.deepEqual(lines[0].words.map(w => [w.start, w.end]), [[0, 15], [15, 30]]);
    const markers = Editor.countInMarkers(out.json.timings, 0, 90);
    assert.equal(markers.length, 8);
    assert.equal(markers[0].at, 0);
    assert.equal(markers[7].at, 26.25);
});

test('editor fallback: an existing timings session is returned untouched', async (t) => {
    const { base, store } = await startCreator(t);
    const cookie = await login(base);
    const timings = { lines: [{ text: 'KEPT AS IS', words: [{ text: 'KEPT', start: 3.25, end: 4 }, { text: 'AS', start: 4, end: 4.5 }, { text: 'IS', start: 4.5, end: 5 }] }] };
    const job = seedLyricsJob(store, { timings });
    const out = await call(base, 'GET', '/api/jobs/' + job.id + '/editor', undefined, cookie);
    assert.equal(out.json.timings.lines.length, 1);
    assert.equal(out.json.timings.lines[0].words[0].start, 3.25);
    assert.equal(out.json.timings.lines[0].words[2].end, 5);
});

test('editor fallback: no lyrics and no timings still opens, empty', async (t) => {
    const { base, store } = await startCreator(t);
    const cookie = await login(base);
    const job = store.create({ mode: 2, artist: 'A', title: 'T' });
    store.save(job);
    const out = await call(base, 'GET', '/api/jobs/' + job.id + '/editor', undefined, cookie);
    assert.equal(out.status, 200);
    assert.deepEqual(out.json.timings.lines, []);
});

test('editor fallback: lowercase lyrics saved through the page arrive capped and timed', async (t) => {
    const { base } = await startCreator(t);
    const cookie = await login(base);
    const job = await createJob(base, cookie);
    await call(base, 'PUT', '/api/jobs/' + job.id + '/lyrics', { lyrics: 'first line\nsecond line' }, cookie);
    const out = await call(base, 'GET', '/api/jobs/' + job.id + '/editor', undefined, cookie);
    assert.deepEqual(out.json.timings.lines.map(l => l.text), ['FIRST LINE', 'SECOND LINE']);
    // No audio and no duration metadata on this job: untimed, not an error.
    assert.ok(out.json.timings.lines.every(l => l.words.every(w => w.start === null)));
});
