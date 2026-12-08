// Karaoke Creator separation engines + package registration
// (Dec 7, 2026 spec):
//   - MDX (audio-separator, UVR-MDX-NET-Inst_HQ_3) is the
//     DEFAULT engine; Demucs htdemucs_ft stays selectable.
//   - One separation at a time across all jobs.
//   - After separation the server encodes the 128 kbps
//     package MP3 (file kind 'package').
//   - Extraction prefill prefers yt-dlp's structured
//     artist/track metadata.
//   - A finished Creator package record (kind 'cdg',
//     source 'zip') published through player-backup-track
//     survives a later stale player snapshot WITH its
//     playback fields intact: the registration fix.
// Every external boundary is faked with small Node scripts,
// the creator-server.test.js pattern.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startServer } = require('./helpers/server.js');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function writeFakeTools(dir, opts = {}) {
    // yt-dlp: writes source.mp3 + source.mp4, prints metadata
    // with STRUCTURED artist/track fields whose values differ
    // from the video title, so the prefill source is visible.
    const ytdlp = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
const tpl = args[args.indexOf('-o') + 1];
fs.writeFileSync(tpl.replace('%(ext)s', 'mp3'), 'FAKEAUDIO');
fs.writeFileSync(tpl.replace('%(ext)s', 'mp4'), 'FAKEVIDEO');
console.log(JSON.stringify({ title: "Uploader Video Title", uploader: "Some Channel", artist: "Meta Artist", track: "Meta Song" }));
`;
    // audio-separator (MDX): writes
    // "<base>_(Instrumental)_<model>.mp3" into --output_dir.
    const sep = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const outDir = args[args.indexOf('--output_dir') + 1];
const model = args[args.indexOf('--model_filename') + 1].replace(/\\.ckpt$/, '');
const src = args[0];
const base = path.basename(src).replace(/\\.[^.]+$/, '');
${opts.slow ? "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2500);" : ''}
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, base + '_(Instrumental)_' + model + '.mp3'), 'FAKEMDX');
fs.writeFileSync(path.join(outDir, base + '_(Vocals)_' + model + '.mp3'), 'FAKEVOCALS');
`;
    // Demucs: stems/<model>/<base>/no_vocals.mp3 under -o.
    const demucs = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const outDir = args[args.indexOf('-o') + 1];
const model = args[args.indexOf('-n') + 1];
const src = args[args.length - 1];
const base = path.basename(src).replace(/\\.[^.]+$/, '');
const dest = path.join(outDir, model, base);
fs.mkdirSync(dest, { recursive: true });
fs.writeFileSync(path.join(dest, 'no_vocals.mp3'), 'FAKEDEMUCS');
`;
    // ffmpeg: the package encode writes its destination (the
    // last argument).
    const ffmpeg = `#!/usr/bin/env node
const fs = require('fs');
fs.writeFileSync(process.argv[process.argv.length - 1], 'FAKE128K');
`;
    const files = {
        ytdlp: path.join(dir, 'fake-yt-dlp'),
        sep: path.join(dir, 'fake-audio-separator'),
        demucs: path.join(dir, 'fake-demucs'),
        ffmpeg: path.join(dir, 'fake-ffmpeg')
    };
    fs.writeFileSync(files.ytdlp, ytdlp, { mode: 0o755 });
    fs.writeFileSync(files.sep, sep, { mode: 0o755 });
    fs.writeFileSync(files.demucs, demucs, { mode: 0o755 });
    fs.writeFileSync(files.ffmpeg, ffmpeg, { mode: 0o755 });
    return files;
}

async function waitForJob(srv, token, venueId, jobId, want, timeoutMs = 20000) {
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

async function makeVenue(srv, token, name) {
    const r = await srv.request('POST', '/api/setup/venue', { name }, { token });
    assert.equal(r.status, 200);
    return r.json.venue.id;
}
const vp = (venueId, s) => `/api/admin/venues/${encodeURIComponent(venueId)}/${s}`;

test('MDX is the default engine; prefill uses structured metadata; the package encodes', async (t) => {
    const toolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-engines-'));
    const tools = writeFakeTools(toolDir);
    const srv = await startServer({ env: {
        KARAOKE_CREATOR_YTDLP: tools.ytdlp,
        KARAOKE_CREATOR_MDX_BIN: tools.sep,
        KARAOKE_CREATOR_SEPARATOR: tools.demucs,
        KARAOKE_CREATOR_FFMPEG: tools.ffmpeg
        // No KARAOKE_CREATOR_ENGINE: MDX must be the default.
    } });
    t.after(async () => { await srv.stop(); fs.rmSync(toolDir, { recursive: true, force: true }); });
    const owner = await srv.login();
    const venueId = await makeVenue(srv, owner, 'Engine Venue');

    let r = await srv.request('POST', vp(venueId, 'creator/jobs'), { url: 'https://youtu.be/dQw4w9WgXcQ' }, { token: owner });
    const jobId = r.json.job.id;
    const job = await waitForJob(srv, owner, venueId, jobId, 'ready');
    assert.equal(job.artist, 'Meta Artist', 'prefill comes from the structured artist field, not the video title');
    assert.equal(job.title, 'Meta Song', 'prefill comes from the structured track field');

    r = await srv.request('POST', vp(venueId, `creator/jobs/${jobId}/remove-vocals`), {}, { token: owner });
    assert.equal(r.status, 200);
    assert.equal(r.json.job.engine, 'mdx', 'no engine requested: the job runs MDX');
    const done = await waitForJob(srv, owner, venueId, jobId, 'instrumental-ready');
    assert.equal(done.hasInstrumental, true);
    assert.equal(done.hasPackage, true, 'the package audio was encoded after separation');
    const inst = await fetch(srv.base + vp(venueId, `creator/jobs/${jobId}/file/instrumental`), { headers: { Authorization: 'Bearer ' + owner } });
    assert.equal(await inst.text(), 'FAKEMDX', 'the instrumental is the MDX output, not the vocal stem');
    const pkg = await fetch(srv.base + vp(venueId, `creator/jobs/${jobId}/file/package`), { headers: { Authorization: 'Bearer ' + owner } });
    assert.equal(await pkg.text(), 'FAKE128K', 'the package file is the ffmpeg 128k encode');
});

test('Demucs stays selectable as the best-quality engine', async (t) => {
    const toolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-engines-'));
    const tools = writeFakeTools(toolDir);
    const srv = await startServer({ env: {
        KARAOKE_CREATOR_YTDLP: tools.ytdlp,
        KARAOKE_CREATOR_MDX_BIN: tools.sep,
        KARAOKE_CREATOR_SEPARATOR: tools.demucs,
        KARAOKE_CREATOR_FFMPEG: tools.ffmpeg
    } });
    t.after(async () => { await srv.stop(); fs.rmSync(toolDir, { recursive: true, force: true }); });
    const owner = await srv.login();
    const venueId = await makeVenue(srv, owner, 'Demucs Venue');
    let r = await srv.request('POST', vp(venueId, 'creator/jobs'), { url: 'https://youtu.be/dQw4w9WgXcQ' }, { token: owner });
    const jobId = r.json.job.id;
    await waitForJob(srv, owner, venueId, jobId, 'ready');
    r = await srv.request('POST', vp(venueId, `creator/jobs/${jobId}/remove-vocals`), { engine: 'demucs' }, { token: owner });
    assert.equal(r.status, 200);
    assert.equal(r.json.job.engine, 'demucs');
    const done = await waitForJob(srv, owner, venueId, jobId, 'instrumental-ready');
    assert.equal(done.hasPackage, true);
    const inst = await fetch(srv.base + vp(venueId, `creator/jobs/${jobId}/file/instrumental`), { headers: { Authorization: 'Bearer ' + owner } });
    assert.equal(await inst.text(), 'FAKEDEMUCS');
});

test('one separation at a time: a second job is refused while one runs', async (t) => {
    const toolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-engines-'));
    const tools = writeFakeTools(toolDir, { slow: true });
    const srv = await startServer({ env: {
        KARAOKE_CREATOR_YTDLP: tools.ytdlp,
        KARAOKE_CREATOR_MDX_BIN: tools.sep,
        KARAOKE_CREATOR_FFMPEG: tools.ffmpeg
    } });
    t.after(async () => { await srv.stop(); fs.rmSync(toolDir, { recursive: true, force: true }); });
    const owner = await srv.login();
    const venueId = await makeVenue(srv, owner, 'Lock Venue');
    let r = await srv.request('POST', vp(venueId, 'creator/jobs'), { url: 'https://youtu.be/dQw4w9WgXcQ' }, { token: owner });
    const jobA = r.json.job.id;
    await waitForJob(srv, owner, venueId, jobA, 'ready');
    r = await srv.request('POST', vp(venueId, 'creator/jobs'), { url: 'https://youtu.be/dQw4w9WgXcQ' }, { token: owner });
    const jobB = r.json.job.id;
    await waitForJob(srv, owner, venueId, jobB, 'ready');
    r = await srv.request('POST', vp(venueId, `creator/jobs/${jobA}/remove-vocals`), {}, { token: owner });
    assert.equal(r.status, 200);
    r = await srv.request('POST', vp(venueId, `creator/jobs/${jobB}/remove-vocals`), {}, { token: owner });
    assert.equal(r.status, 409, 'the second separation is refused while the first runs');
    assert.match(r.json.error, /one job at a time/);
    const done = await waitForJob(srv, owner, venueId, jobA, 'instrumental-ready');
    assert.equal(done.hasInstrumental, true);
    // And once it finishes, the lock is free again.
    r = await srv.request('POST', vp(venueId, `creator/jobs/${jobB}/remove-vocals`), {}, { token: owner });
    assert.equal(r.status, 200);
    await waitForJob(srv, owner, venueId, jobB, 'instrumental-ready');
});

test('a missing MDX binary names audio-separator in the job error', async (t) => {
    const toolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-engines-'));
    const tools = writeFakeTools(toolDir);
    const srv = await startServer({ env: {
        KARAOKE_CREATOR_YTDLP: tools.ytdlp,
        KARAOKE_CREATOR_MDX_BIN: path.join(toolDir, 'audio-separator-not-here')
    } });
    t.after(async () => { await srv.stop(); fs.rmSync(toolDir, { recursive: true, force: true }); });
    const owner = await srv.login();
    const venueId = await makeVenue(srv, owner, 'Missing Venue');
    let r = await srv.request('POST', vp(venueId, 'creator/jobs'), { url: 'https://youtu.be/dQw4w9WgXcQ' }, { token: owner });
    const jobId = r.json.job.id;
    await waitForJob(srv, owner, venueId, jobId, 'ready');
    r = await srv.request('POST', vp(venueId, `creator/jobs/${jobId}/remove-vocals`), {}, { token: owner });
    assert.equal(r.status, 200);
    const failed = await waitForJob(srv, owner, venueId, jobId, 'error');
    assert.match(failed.error, /audio-separator is not installed on the server/);
});

// --- Registration: the CDG package record survives --------
// The first Creator use's track (Waving Through A Window)
// ended up as one of the source-broken records: the old
// save's record shape (kind 'audio', no zip routing) lost
// its playback fields in the library cleaner. The package
// record shape is pinned here through the same gauntlet the
// convergence suite runs: publish, then a stale snapshot.
test('registration: the CDG package record survives a stale player snapshot whole', async (t) => {
    const srv = await startServer();
    t.after(async () => { await srv.stop(); });
    const owner = await srv.login();
    const venueId = await makeVenue(srv, owner, 'Registration Venue');
    const seed = {
        id: 'lyrx:seed-1', lyrxId: 'seed-1', artist: 'Seed Artist', title: 'Seed Song', genre: '', notes: '',
        kind: 'cdg', origin: 'lyrx', lyrxAlbum: '', lyrxTrack: '', lyrxPath: '', lyrxPitchKey: '',
        durationMs: -1, explicit: false, ostatus: '', mediatype: '', missing: false, pathResolved: '',
        edited: false, _rel: null
    };
    let r = await srv.request('POST', vp(venueId, 'player-backup'), { chunk: 0, totalChunks: 1, libraryVersion: 1, library: [seed] }, { token: owner });
    assert.equal(r.status, 200);
    // The record exactly as the reworked studio publishes it.
    const base = 'Custom - Test Artist - Test Song';
    const record = {
        id: 'local:creator-pkg', lyrxId: '', artist: 'Test Artist', title: 'Test Song', genre: '', notes: '',
        kind: 'cdg', origin: 'added', lyrxAlbum: '', lyrxTrack: '', lyrxPath: '', lyrxPitchKey: '',
        durationMs: 180000, explicit: false, ostatus: '', mediatype: '', missing: false, pathResolved: '',
        edited: false, source: 'zip', path: base + '.zip', _rel: [base + '.zip'],
        audioEntry: base + '.mp3', graphicsEntry: base + '.cdg',
        titleCard: 'Test Artist - Test Song'
    };
    r = await srv.request('POST', vp(venueId, 'player-backup-track'), { track: record }, { token: owner });
    assert.equal(r.status, 200, 'publish: ' + JSON.stringify(r.json));
    r = await srv.request('GET', vp(venueId, 'player-backup'), undefined, { token: owner });
    let rec = (r.json.library || []).find(x => x.id === 'local:creator-pkg');
    assert.ok(rec, 'the package record is in the server library');
    assert.ok(rec.serverUpsertedAt, 'it carries the server-upsert provenance stamp');
    assert.equal(rec.source, 'zip');
    assert.equal(rec.audioEntry, base + '.mp3');
    assert.equal(rec.graphicsEntry, base + '.cdg');
    // The stale snapshot: the player uploads a library that
    // predates the save (seed only).
    r = await srv.request('POST', vp(venueId, 'player-backup'), { chunk: 0, totalChunks: 1, libraryVersion: 2, library: [seed] }, { token: owner });
    assert.equal(r.status, 200);
    assert.ok((r.json.preservedTracks || []).some(x => x.id === 'local:creator-pkg'), 'the snapshot upload reports the record as preserved');
    r = await srv.request('GET', vp(venueId, 'player-backup'), undefined, { token: owner });
    rec = (r.json.library || []).find(x => x.id === 'local:creator-pkg');
    assert.ok(rec, 'the package record survives the stale snapshot');
    assert.equal(rec.kind, 'cdg');
    assert.equal(rec.source, 'zip', 'the zip routing survives (this is what the Waving record lost)');
    assert.equal(rec.path, base + '.zip');
    assert.deepEqual(rec._rel, [base + '.zip']);
    assert.equal(rec.audioEntry, base + '.mp3');
    assert.equal(rec.graphicsEntry, base + '.cdg');
    assert.equal(rec.titleCard, 'Test Artist - Test Song');
    assert.ok(rec.serverUpsertedAt, 'the provenance stamp survives too');
});
