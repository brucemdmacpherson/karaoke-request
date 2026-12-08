// PR F small riders (Ken's v3.9.67 review, approved by Bruce
// Dec 6, 2026):
//  (1) ticker repeat recalculation when size / viewport changes
//  (2) Spotify SDK self-heal harness keeps mocked timers referenced
//  (3) .gitignore / .dockerignore runtime exclusions
//  (4) Creator job lifecycle: cleanup after save, cancel on
//      delete/close, expiry incl. startup orphan sweep
//  (5) Creator capability report + studio display before work
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startServer } = require('./helpers/server.js');

const ROOT = path.join(__dirname, '..');
const PLAYER = path.join(ROOT, 'public', 'player');
const Ticker = require(path.join(PLAYER, 'lib', 'ticker.js'));
const Creator = require(path.join(PLAYER, 'lib', 'creator.js'));
const singerJs = fs.readFileSync(path.join(PLAYER, 'singer.js'), 'utf8');
const admin = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
const serverJs = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// --- (1) ticker repeat math -----------------------------------
test('ticker copiesForWidth: even copies spanning at least twice the bar', () => {
    assert.strictEqual(Ticker.copiesForWidth(2666, 1580), 2, 'wide unit at 200%: 2 copies already span 2x the bar');
    assert.strictEqual(Ticker.copiesForWidth(666.5, 1580), 6, 'same text at 50% (quarter width) needs 6 copies, not the stale 2');
    assert.strictEqual(Ticker.copiesForWidth(100, 1580), 12, 'tiny unit caps at COPIES_MAX');
    assert.strictEqual(Ticker.COPIES_MAX, 12);
    assert.strictEqual(Ticker.copiesForWidth(0, 1580), 2, 'unmeasured unit falls back to 2');
    assert.strictEqual(Ticker.copiesForWidth(500, 0), 2, 'unmeasured bar falls back to 2');
    for (const [u, b] of [[300, 1000], [450, 800], [1200, 1580], [700, 1920]]) {
        const c = Ticker.copiesForWidth(u, b);
        assert.strictEqual(c % 2, 0, 'copies stay even so the -50% loop is seamless');
        assert.ok(c * u >= b * 2 || c === 12, 'strip spans twice the bar (or is capped)');
    }
});

test('ticker: singer.js recalculates repeats on size/viewport change, preserving position', () => {
    assert.ok(singerJs.includes('function invalidateTickerLayout()'), 'layout invalidation helper exists');
    assert.ok(singerJs.includes('sizeKey !== lastTickerSizeKey'), 'a ticker SIZE change invalidates the built strip');
    assert.ok(singerJs.includes('window.Ticker.copiesForWidth'), 'repeat count uses the shared math');
    assert.ok(singerJs.includes("window.addEventListener('resize'"), 'viewport resize re-runs updateTicker');
    assert.ok(singerJs.includes('w !== lastTickerBarWidth'), 'resize invalidates only when the bar width actually moved');
    assert.ok(singerJs.includes('animationDelay'), 'animation position is preserved on a layout-only rebuild');
    assert.ok(singerJs.includes('if (unit === lastTickerUnit) return;'),
        'unchanged text with no layout change still skips the rebuild (no scroll snap on broadcasts)');
});

// --- (2) spotify harness timers --------------------------------
test('spotify self-heal harness: mocked timers stay referenced', () => {
    const src = fs.readFileSync(path.join(__dirname, 'spotify-sdk-self-heal.test.js'), 'utf8');
    const harness = src.slice(src.indexOf('function accelerateTimers'), src.indexOf('function stubDom'));
    assert.ok(!harness.includes('.unref()'), 'accelerateTimers must not unref the mocked watchdog timers');
    assert.ok(harness.includes('return realSetTimeout(fn, d, ...args);'), 'the referenced real timer handle is returned');
});

// --- (3) runtime exclusions -------------------------------------
test('runtime exclusions: players/ and update-check.json in .gitignore and .dockerignore', () => {
    const gi = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
    assert.ok(/^\/players\/$/m.test(gi), '.gitignore has root-level /players/');
    assert.ok(/^\/update-check\.json$/m.test(gi), '.gitignore has root-level /update-check.json');
    const di = fs.readFileSync(path.join(ROOT, '.dockerignore'), 'utf8');
    assert.ok(/^players$/m.test(di), '.dockerignore excludes players (build context)');
    assert.ok(/^update-check\.json$/m.test(di), '.dockerignore excludes update-check.json (build context)');
});

// --- (5) capability summary lib ---------------------------------
test('creator capabilitySummary names every tool available or missing', () => {
    const line = Creator.capabilitySummary({ tools: [
        { label: 'yt-dlp', available: true }, { label: 'Demucs', available: false },
        { label: 'ffmpeg', available: true }, { label: 'Tesseract', available: false }
    ] });
    assert.match(line, /yt-dlp available/);
    assert.match(line, /Demucs MISSING/);
    assert.match(line, /Tesseract/);
    const ok = Creator.capabilitySummary({ tools: [{ label: 'yt-dlp', available: true }] });
    assert.ok(!/MISSING/.test(ok), 'all-available report carries no warning');
    assert.match(Creator.capabilitySummary(null), /status unknown/);
});

test('creator studio displays capabilities on open, before accepting work', () => {
    assert.ok(admin.includes('id="creatorCapabilities"'), 'capability line element in the studio');
    const openBody = admin.slice(admin.indexOf('function openCreatorStudio()'), admin.indexOf('function creatorLoadCapabilities') > 0 ? admin.indexOf('// PR F riders 4+5') : 0);
    assert.ok(openBody.includes('creatorLoadCapabilities()'), 'openCreatorStudio loads capabilities');
    assert.ok(admin.includes("creatorVenuePath('creator/capabilities')"), 'studio reads the server report endpoint');
    assert.ok(admin.includes('KaraokeCreator.capabilitySummary'), 'studio renders via the shared summary');
    assert.ok(admin.includes("creatorToolAvailable('ytdlp')"), 'extraction is guarded on yt-dlp being present');
    assert.ok(serverJs.includes("app.get('/api/admin/venues/:id/creator/capabilities'"), 'server route exists');
    assert.ok(serverJs.includes('creatorCapabilities()'), 'server capability probe exists');
});

// --- (4) studio cleanup wiring (static) --------------------------
test('creator studio cleans up the job after save and on close (saved or not)', () => {
    assert.ok(admin.includes('function creatorCleanupJob()'), 'cleanup helper exists');
    const saveBody = admin.slice(admin.indexOf('creatorState.saved = true;'), admin.indexOf('creatorState.saved = true;') + 400);
    assert.ok(saveBody.includes('creatorCleanupJob();'), 'successful save cleans the job working files');
    const closeBody = admin.slice(admin.indexOf('function closeCreatorStudio()'), admin.indexOf('function closeCreatorStudio()') + 400);
    assert.ok(closeBody.includes('creatorCleanupJob();'), 'closing the studio cleans/cancels the job');
    assert.ok(!closeBody.includes('!creatorState.saved'), 'close no longer skips deletion for saved jobs');
});

// --- (4)+(5) server integration ----------------------------------
function writeFakeTools(dir, extra) {
    const ytdlp = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
const tpl = args[args.indexOf('-o') + 1];
fs.writeFileSync(tpl.replace('%(ext)s', 'mp3'), 'FAKEAUDIO');
fs.writeFileSync(tpl.replace('%(ext)s', 'mp4'), 'FAKEVIDEO');
console.log(JSON.stringify({ title: "Test Artist - Test Song (Official Video)", uploader: "Test Artist - Topic" }));
`;
    const y = path.join(dir, 'fake-yt-dlp');
    fs.writeFileSync(y, ytdlp, { mode: 0o755 });
    return Object.assign({ ytdlp: y }, extra || {});
}

test('creator capabilities endpoint reports available and missing tools', async (t) => {
    const toolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rider-tools-'));
    const tools = writeFakeTools(toolDir);
    const srv = await startServer({ env: {
        KARAOKE_CREATOR_YTDLP: tools.ytdlp,
        KARAOKE_CREATOR_SEPARATOR: path.join(toolDir, 'demucs-not-here'),
        KARAOKE_CREATOR_MDX_BIN: path.join(toolDir, 'audio-separator-not-here'),
        KARAOKE_CREATOR_FFMPEG: tools.ytdlp,
        KARAOKE_CREATOR_TESSERACT: path.join(toolDir, 'tesseract-not-here')
    } });
    t.after(async () => { await srv.stop(); fs.rmSync(toolDir, { recursive: true, force: true }); });
    const owner = await srv.login();
    const r0 = await srv.request('POST', '/api/setup/venue', { name: 'Cap Venue' }, { token: owner });
    const venueId = r0.json.venue.id;
    const r = await srv.request('GET', `/api/admin/venues/${venueId}/creator/capabilities`, undefined, { token: owner });
    assert.equal(r.status, 200);
    const cap = r.json.capabilities;
    // Five tools since Dec 7, 2026: audio-separator (the MDX
    // engine) joined the original four.
    assert.ok(cap && Array.isArray(cap.tools) && cap.tools.length === 5, 'report covers all five tools');
    const byKey = Object.fromEntries(cap.tools.map(x => [x.key, x.available]));
    assert.deepEqual(byKey, { ytdlp: true, audioseparator: false, demucs: false, ffmpeg: true, tesseract: false });
    assert.equal(cap.ok, false);
    assert.deepEqual(cap.missing.slice().sort(), ['Demucs', 'Tesseract', 'audio-separator']);
    for (const tool of cap.tools) assert.ok(tool.label && tool.bin && tool.neededFor, 'each tool entry is self-describing');
});

test('creator jobs: startup orphan sweep removes leftover job directories', async (t) => {
    const srv = await startServer({ files: {
        'players/999/creator-jobs/orphan-job-1/leftover.mp3': 'STALE',
        'players/999/creator-jobs/orphan-job-2/source.mp3': 'STALE'
    } });
    t.after(async () => { await srv.stop(); });
    assert.ok(!fs.existsSync(path.join(srv.dir, 'players', '999', 'creator-jobs', 'orphan-job-1')), 'orphan dir 1 swept on startup');
    assert.ok(!fs.existsSync(path.join(srv.dir, 'players', '999', 'creator-jobs', 'orphan-job-2')), 'orphan dir 2 swept on startup');
});

test('creator jobs: abandoned job expires after the TTL (files removed)', async (t) => {
    const toolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rider-tools-'));
    const tools = writeFakeTools(toolDir);
    const srv = await startServer({ env: {
        KARAOKE_CREATOR_YTDLP: tools.ytdlp,
        KARAOKE_CREATOR_JOB_TTL_MS: '800'
    } });
    t.after(async () => { await srv.stop(); fs.rmSync(toolDir, { recursive: true, force: true }); });
    const owner = await srv.login();
    const r0 = await srv.request('POST', '/api/setup/venue', { name: 'TTL Venue' }, { token: owner });
    const venueId = r0.json.venue.id;
    const vp = (s) => `/api/admin/venues/${encodeURIComponent(venueId)}/${s}`;
    const r = await srv.request('POST', vp('creator/jobs'), { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }, { token: owner });
    assert.equal(r.status, 200);
    const jobId = r.json.job.id;
    const jobDir = path.join(srv.dir, 'players', String(venueId), 'creator-jobs', jobId);
    assert.ok(fs.existsSync(jobDir), 'job dir exists while the job is live');
    const deadline = Date.now() + 8000;
    let status = 200;
    while (Date.now() < deadline) {
        const g = await srv.request('GET', vp(`creator/jobs/${jobId}`), undefined, { token: owner });
        status = g.status;
        if (status === 404) break;
        await sleep(150);
    }
    assert.equal(status, 404, 'expired job is gone from the server');
    assert.ok(!fs.existsSync(jobDir), 'expired job directory is removed');
});

test('creator jobs: DELETE cancels the running tool process', async (t) => {
    const toolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rider-tools-'));
    const heartbeat = path.join(toolDir, 'heartbeat.txt');
    const hang = `#!/usr/bin/env node
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(heartbeat)}, 'start\\n');
setInterval(() => { try { fs.appendFileSync(${JSON.stringify(heartbeat)}, 'x\\n'); } catch (e) {} }, 50);
`;
    const hangPath = path.join(toolDir, 'hang-yt-dlp');
    fs.writeFileSync(hangPath, hang, { mode: 0o755 });
    const srv = await startServer({ env: { KARAOKE_CREATOR_YTDLP: hangPath } });
    t.after(async () => { await srv.stop(); fs.rmSync(toolDir, { recursive: true, force: true }); });
    const owner = await srv.login();
    const r0 = await srv.request('POST', '/api/setup/venue', { name: 'Cancel Venue' }, { token: owner });
    const venueId = r0.json.venue.id;
    const vp = (s) => `/api/admin/venues/${encodeURIComponent(venueId)}/${s}`;
    const r = await srv.request('POST', vp('creator/jobs'), { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }, { token: owner });
    const jobId = r.json.job.id;
    // Wait until the hanging tool is actually running.
    const deadline = Date.now() + 5000;
    while ((!fs.existsSync(heartbeat) || !fs.readFileSync(heartbeat, 'utf8').includes('x')) && Date.now() < deadline) await sleep(50);
    assert.ok(fs.existsSync(heartbeat), 'hanging tool started');
    const del = await srv.request('DELETE', vp(`creator/jobs/${jobId}`), undefined, { token: owner });
    assert.equal(del.status, 200);
    await sleep(400); // allow SIGTERM + any in-flight tick
    const count1 = fs.readFileSync(heartbeat, 'utf8').length;
    await sleep(450);
    const count2 = fs.readFileSync(heartbeat, 'utf8').length;
    assert.equal(count2, count1, 'tool stopped writing after DELETE (process cancelled, not just files removed)');
    const g = await srv.request('GET', vp(`creator/jobs/${jobId}`), undefined, { token: owner });
    assert.equal(g.status, 404);
});
