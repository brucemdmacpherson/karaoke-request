// Karaoke Creator video auto-sync (PR 3 of the Creator
// stack): line-change detection over frame observations,
// highlight sing-start preference, fuzzy matching of noisy
// OCR against the known lyric lines, the draft session, the
// server OCR boundary with faked ffmpeg/Tesseract, and the
// studio's karaoke-source toggle wiring.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { startServer } = require('./helpers/server.js');

const Creator = require(path.join(__dirname, '..', 'public', 'player', 'lib', 'creator.js'));
const admin = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin.html'), 'utf8');

const L = (text, highlighted) => ({ text, highlighted: !!highlighted });

test('detectLineEvents finds line changes and drops one-frame flicker', () => {
    const obs = [
        { t: 0.0, lines: [] },
        { t: 0.5, lines: [L('Flicker once')] },
        { t: 1.0, lines: [L('First real line')] },
        { t: 1.5, lines: [L('First real line')] },
        { t: 3.0, lines: [L('First real line'), L('Second real line')] },
        { t: 3.5, lines: [L('Second real line')] },
        { t: 4.0, lines: [L('Second real line')] }
    ];
    const events = Creator.detectLineEvents(obs);
    assert.equal(events.length, 2);
    assert.equal(events[0].text, 'First real line');
    assert.equal(events[0].appearT, 1.0);
    assert.equal(events[1].text, 'Second real line');
    assert.equal(events[1].appearT, 3.0);
});

test('the highlight sing-start is preferred over the appearance time', () => {
    // The line previews at 2.0s; the sweep reaches it at 3.5s.
    const obs = [
        { t: 2.0, lines: [L('Sing me now')] },
        { t: 2.5, lines: [L('Sing me now')] },
        { t: 3.5, lines: [L('Sing me now', true)] },
        { t: 4.0, lines: [L('Sing me now', true)] }
    ];
    const built = Creator.buildAutoSyncSession('Sing me now\nAnother line\nThird line', obs.concat([
        { t: 5.0, lines: [L('Another line', true)] },
        { t: 5.5, lines: [L('Another line', true)] },
        { t: 6.0, lines: [L('Third line', true)] },
        { t: 6.5, lines: [L('Third line', true)] }
    ]));
    assert.equal(built.stamps[0], 3.5);
    assert.equal(built.matched[0].viaHighlight, true);
    assert.equal(built.usable, true);
});

test('a repeated line after a gap is a new event (chorus repeats)', () => {
    const obs = [
        { t: 1.0, lines: [L('Same chorus')] }, { t: 1.5, lines: [L('Same chorus')] },
        { t: 3.0, lines: [L('A verse line')] }, { t: 3.5, lines: [L('A verse line')] },
        { t: 20.0, lines: [L('Same chorus')] }, { t: 20.5, lines: [L('Same chorus')] }
    ];
    const built = Creator.buildAutoSyncSession('Same chorus\nA verse line\nSame chorus', obs);
    assert.equal(built.stamps[0], 1.0);
    assert.equal(built.stamps[1], 3.0);
    assert.equal(built.stamps[2], 20.0);
    assert.deepEqual(built.unmatchedLines, []);
});

test('noisy OCR fuzzy-matches the known line; gibberish and unseen lines are flagged', () => {
    assert.ok(Creator.lyricSimilarity("Dont stop be1ievin", "Don't Stop Believin'") >= 0.55,
        'OCR noise still matches: ' + Creator.lyricSimilarity("Dont stop be1ievin", "Don't Stop Believin'"));
    const obs = [
        { t: 1.0, lines: [L('Dont stop be1ievin')] }, { t: 1.5, lines: [L('Dont stop be1ievin')] },
        { t: 2.0, lines: [L('xqz wobble gorp')] }, { t: 2.5, lines: [L('xqz wobble gorp')] },
        { t: 3.0, lines: [L('Hold on to that feeling')] }, { t: 3.5, lines: [L('Hold on to that feeling')] }
    ];
    const built = Creator.buildAutoSyncSession("Don't Stop Believin'\nHold on to that feeling\nNever shown line", obs);
    assert.equal(built.stamps[0], 1.0);
    assert.equal(built.stamps[1], 3.0);
    assert.deepEqual(built.unmatchedOcr, ['xqz wobble gorp']);
    assert.deepEqual(built.unmatchedLines, [2]);
    assert.equal(built.usable, true);
});

test('nothing usable on screen means no draft, and the fallback keeps the lyrics', () => {
    const built = Creator.buildAutoSyncSession('Line one\nLine two\nLine three', []);
    assert.equal(built.usable, false);
    assert.equal(built.matched.length, 0);
    assert.deepEqual(built.unmatchedLines, [0, 1, 2]);
});

// --- Server boundary with faked ffmpeg / Tesseract ---------
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function writeFakeAutoSyncTools(dir, frames) {
    const ytdlp = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
const tpl = args[args.indexOf('-o') + 1];
fs.writeFileSync(tpl.replace('%(ext)s', 'mp3'), 'FAKEAUDIO');
fs.writeFileSync(tpl.replace('%(ext)s', 'mp4'), 'FAKEVIDEO');
console.log(JSON.stringify({ title: "Karaoke Artist - Karaoke Song (Karaoke Version)", uploader: "Karaoke Artist" }));
`;
    const frameJson = JSON.stringify(frames);
    const ffmpeg = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const pattern = args[args.length - 1];
const frames = ${frameJson};
frames.forEach((text, i) => {
    const name = pattern.replace('%05d', String(i + 1).padStart(5, '0'));
    fs.mkdirSync(path.dirname(name), { recursive: true });
    fs.writeFileSync(name, text);
});
`;
    const tesseract = `#!/usr/bin/env node
const fs = require('fs');
process.stdout.write(fs.readFileSync(process.argv[2], 'utf8'));
`;
    const y = path.join(dir, 'fake-yt-dlp');
    const f = path.join(dir, 'fake-ffmpeg');
    const te = path.join(dir, 'fake-tesseract');
    fs.writeFileSync(y, ytdlp, { mode: 0o755 });
    fs.writeFileSync(f, ffmpeg, { mode: 0o755 });
    fs.writeFileSync(te, tesseract, { mode: 0o755 });
    return { ytdlp: y, ffmpeg: f, tesseract: te };
}
async function waitForAutoSync(srv, token, venueId, jobId, timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
        const r = await srv.request('GET', `/api/admin/venues/${venueId}/creator/jobs/${jobId}`, undefined, { token });
        last = r.json && r.json.job;
        if (last && (last.autoSync || last.status === 'error')) return last;
        await sleep(100);
    }
    throw new Error('auto-sync did not finish: ' + JSON.stringify(last));
}

test('server auto-sync: frames are OCRed, matched, and drafted onto the known lines', async (t) => {
    const toolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autosync-tools-'));
    const tools = writeFakeAutoSyncTools(toolDir, [
        '',
        'First fake line',
        'First fake line',
        'First fake line\nSecond fake line',
        'Second fake line',
        'Second fake line'
    ]);
    const srv = await startServer({ env: {
        KARAOKE_CREATOR_YTDLP: tools.ytdlp,
        KARAOKE_CREATOR_FFMPEG: tools.ffmpeg,
        KARAOKE_CREATOR_TESSERACT: tools.tesseract
    } });
    t.after(async () => { await srv.stop(); fs.rmSync(toolDir, { recursive: true, force: true }); });
    const owner = await srv.login();
    let r = await srv.request('POST', '/api/setup/venue', { name: 'AutoSync Venue' }, { token: owner });
    const venueId = r.json.venue.id;
    const vp = (s) => `/api/admin/venues/${encodeURIComponent(venueId)}/${s}`;

    r = await srv.request('POST', vp('creator/jobs'), { url: 'https://youtu.be/dQw4w9WgXcQ' }, { token: owner });
    const jobId = r.json.job.id;
    // Wait for extraction to finish (status ready).
    let job = null;
    for (let i = 0; i < 100; i++) {
        const g = await srv.request('GET', vp(`creator/jobs/${jobId}`), undefined, { token: owner });
        job = g.json.job;
        if (job.status === 'ready' || job.status === 'error') break;
        await sleep(100);
    }
    assert.equal(job.status, 'ready');
    assert.equal(job.hasVideo, true);

    // Auto-sync refuses to run without the known lyrics.
    r = await srv.request('POST', vp(`creator/jobs/${jobId}/auto-sync`), { lyrics: '' }, { token: owner });
    assert.equal(r.status, 400);

    r = await srv.request('POST', vp(`creator/jobs/${jobId}/auto-sync`), { lyrics: 'First fake line\nSecond fake line\nThird fake line' }, { token: owner });
    assert.equal(r.status, 200);
    job = await waitForAutoSync(srv, owner, venueId, jobId);
    assert.ok(job.autoSync, 'the job carries the draft');
    assert.equal(job.autoSync.usable, true);
    assert.equal(job.autoSync.stamps[0], 0.5);  // frame 2 at 2 fps
    assert.equal(job.autoSync.stamps[1], 1.5);  // frame 4 at 2 fps
    assert.deepEqual(job.autoSync.unmatchedLines, [2]);
});

test('server auto-sync: a missing Tesseract is a clear job error, not a hang', async (t) => {
    const toolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autosync-tools-'));
    const tools = writeFakeAutoSyncTools(toolDir, ['First fake line', 'First fake line']);
    const srv = await startServer({ env: {
        KARAOKE_CREATOR_YTDLP: tools.ytdlp,
        KARAOKE_CREATOR_FFMPEG: tools.ffmpeg,
        KARAOKE_CREATOR_TESSERACT: path.join(toolDir, 'tesseract-not-here')
    } });
    t.after(async () => { await srv.stop(); fs.rmSync(toolDir, { recursive: true, force: true }); });
    const owner = await srv.login();
    let r = await srv.request('POST', '/api/setup/venue', { name: 'NoTess Venue' }, { token: owner });
    const venueId = r.json.venue.id;
    const vp = (s) => `/api/admin/venues/${encodeURIComponent(venueId)}/${s}`;
    r = await srv.request('POST', vp('creator/jobs'), { url: 'https://youtu.be/dQw4w9WgXcQ' }, { token: owner });
    const jobId = r.json.job.id;
    for (let i = 0; i < 100; i++) {
        const g = await srv.request('GET', vp(`creator/jobs/${jobId}`), undefined, { token: owner });
        if (g.json.job.status === 'ready' || g.json.job.status === 'error') break;
        await sleep(100);
    }
    r = await srv.request('POST', vp(`creator/jobs/${jobId}/auto-sync`), { lyrics: 'First fake line\nSecond fake line' }, { token: owner });
    assert.equal(r.status, 200);
    const job = await waitForAutoSync(srv, owner, venueId, jobId);
    assert.equal(job.status, 'error');
    assert.match(job.error, /Tesseract is not installed on the server/);
});

// --- The kept-video pick (Dec 9, 2026) ----------------------
// --keep-video also keeps the audio-only format the MP3 was
// extracted from (source.f251.webm in the live job), and the
// old first-match pick chose it: auto-sync fed ffmpeg an
// audio-only file and died with "Output file does not contain
// any stream". The pick now probes candidates with ffprobe.
function writeFakePickTools(dir, withVideo) {
    const ytdlp = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
const tpl = args[args.indexOf('-o') + 1];
fs.writeFileSync(tpl.replace('%(ext)s', 'mp3'), 'FAKEAUDIO');
fs.writeFileSync(tpl.replace('%(ext)s', 'f251.webm'), 'FAKEAUDIOONLY');
${withVideo ? "fs.writeFileSync(tpl.replace('%(ext)s', 'mp4'), 'FAKEVIDEO');" : ''}
console.log(JSON.stringify({ title: "Karaoke Artist - Karaoke Song (Karaoke Version)", uploader: "Karaoke Artist" }));
`;
    // ffprobe: a video stream exists only in the .mp4.
    const ffprobe = `#!/usr/bin/env node
const file = process.argv[process.argv.length - 1];
if (/\\.mp4$/i.test(file)) process.stdout.write('video\\n');
`;
    // ffmpeg: records its argv (so the test can see WHICH file
    // auto-sync sampled) and writes the two canned frames.
    const ffmpeg = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
fs.writeFileSync(path.join(path.dirname(process.argv[1]), 'ffmpeg-argv.json'), JSON.stringify(args));
const pattern = args[args.length - 1];
['First fake line', 'First fake line'].forEach((text, i) => {
    const name = pattern.replace('%05d', String(i + 1).padStart(5, '0'));
    fs.mkdirSync(path.dirname(name), { recursive: true });
    fs.writeFileSync(name, text);
});
`;
    const tesseract = `#!/usr/bin/env node
const fs = require('fs');
process.stdout.write(fs.readFileSync(process.argv[2], 'utf8'));
`;
    const tools = {
        ytdlp: path.join(dir, 'fake-yt-dlp'),
        ffprobe: path.join(dir, 'fake-ffprobe'),
        ffmpeg: path.join(dir, 'fake-ffmpeg'),
        tesseract: path.join(dir, 'fake-tesseract')
    };
    fs.writeFileSync(tools.ytdlp, ytdlp, { mode: 0o755 });
    fs.writeFileSync(tools.ffprobe, ffprobe, { mode: 0o755 });
    fs.writeFileSync(tools.ffmpeg, ffmpeg, { mode: 0o755 });
    fs.writeFileSync(tools.tesseract, tesseract, { mode: 0o755 });
    return tools;
}
async function makePickJob(t, tools) {
    const srv = await startServer({ env: {
        KARAOKE_CREATOR_YTDLP: tools.ytdlp,
        KARAOKE_CREATOR_FFPROBE: tools.ffprobe,
        KARAOKE_CREATOR_FFMPEG: tools.ffmpeg,
        KARAOKE_CREATOR_TESSERACT: tools.tesseract
    } });
    t.after(async () => { await srv.stop(); });
    const owner = await srv.login();
    const r = await srv.request('POST', '/api/setup/venue', { name: 'Pick Venue' }, { token: owner });
    const venueId = r.json.venue.id;
    const vp = (s) => `/api/admin/venues/${encodeURIComponent(venueId)}/${s}`;
    const jr = await srv.request('POST', vp('creator/jobs'), { url: 'https://youtu.be/dQw4w9WgXcQ' }, { token: owner });
    const jobId = jr.json.job.id;
    let job = null;
    for (let i = 0; i < 100; i++) {
        const g = await srv.request('GET', vp(`creator/jobs/${jobId}`), undefined, { token: owner });
        job = g.json.job;
        if (job.status === 'ready' || job.status === 'error') break;
        await sleep(100);
    }
    assert.equal(job.status, 'ready');
    return { srv, owner, venueId, vp, jobId, job };
}

test('video pick: the kept audio-only file is not mistaken for the video', async (t) => {
    const toolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pick-tools-'));
    t.after(() => { fs.rmSync(toolDir, { recursive: true, force: true }); });
    const tools = writeFakePickTools(toolDir, true);
    const { srv, owner, venueId, vp, jobId, job } = await makePickJob(t, tools);
    assert.equal(job.hasVideo, true, 'the job kept a video');
    const r = await srv.request('POST', vp(`creator/jobs/${jobId}/auto-sync`), { lyrics: 'First fake line\nSecond fake line' }, { token: owner });
    assert.equal(r.status, 200);
    const done = await waitForAutoSync(srv, owner, venueId, jobId);
    assert.ok(done.autoSync, 'auto-sync produced its draft from the sampled frames');
    const argv = JSON.parse(fs.readFileSync(path.join(toolDir, 'ffmpeg-argv.json'), 'utf8'));
    const input = argv[argv.indexOf('-i') + 1];
    assert.ok(/source\.mp4$/i.test(input), 'auto-sync sampled the real video file, not the audio-only keep: ' + input);
});

test('video pick: when every kept file is audio-only, the job honestly has no video', async (t) => {
    const toolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pick-tools-'));
    t.after(() => { fs.rmSync(toolDir, { recursive: true, force: true }); });
    const tools = writeFakePickTools(toolDir, false);
    const { srv, owner, vp, jobId, job } = await makePickJob(t, tools);
    assert.equal(job.hasVideo, false, 'no candidate carries a video stream, so no video is claimed');
    const r = await srv.request('POST', vp(`creator/jobs/${jobId}/auto-sync`), { lyrics: 'First fake line' }, { token: owner });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /needs the downloaded video/, 'the refusal is the clear no-video message, not an ffmpeg failure');
});

test('studio: the karaoke-source toggle wires skip-vocals and auto-sync', () => {
    assert.ok(admin.includes('id="creatorKaraokeToggle"'));
    assert.ok(admin.includes('id="creatorSkipBtn"'));
    assert.ok(admin.includes('id="creatorAutoSyncBtn"'));
    assert.ok(admin.includes('function creatorKaraokeToggleChanged()'));
    assert.ok(admin.includes('/skip-vocals'), 'skip path wired to the PR 1 endpoint');
    assert.ok(admin.includes('/auto-sync'), 'auto-sync wired');
    assert.ok(admin.includes('function creatorConsumeAutoSync(autoSync)'));
    assert.ok(admin.includes('autoSync.unmatchedLines'), 'unmatched lines are flagged into the editor');
    assert.ok(admin.includes('creatorState.uncertain'), 'the tap list marks uncertain lines');
});
