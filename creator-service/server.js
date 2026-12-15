// Karaoke Creator — standalone service (PlexServer only).
//
// The Creator left the karaoke dashboard completely (Dec 9, 2026
// spec, "Where it lives"): this is its own process on its own
// localhost port, served by nginx at /creator/ on the karaoke
// site's domain. It builds karaoke tracks (heavy work: downloads,
// stem separation, alignment) away from the show server, and
// registers finished packages into the karaoke install through
// the bridge (lib/bridge.js) — never by writing its data files.
//
// Access: its own owner login. The password lives in this
// service's .env (CREATOR_OWNER_PASSWORD); when it is unset or
// still the shipped placeholder, login fails closed.
// Zero dependencies: plain node:http, so the install on the box
// needs no npm step.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { loadConfig } = require('./lib/env.js');
const { JobStore } = require('./lib/jobs.js');
const { KaraokeBridge } = require('./lib/bridge.js');
const Tools = require('./lib/tools.js');
const { Pipeline } = require('./lib/pipeline.js');
const { parseMultipart } = require('./lib/multipart.js');
const Creator = require('./lib/creator.js');
const Editor = require('./lib/editor.js');
const { Packager } = require('./lib/package.js');
const { atomicWriteJson } = require('./lib/atomic.js');
const { spawn } = require('node:child_process');
const stream = require('node:stream');

const SERVICE_DIR = __dirname;
const pkg = JSON.parse(fs.readFileSync(path.join(SERVICE_DIR, 'package.json'), 'utf8'));

function createCreatorServer(config) {
    const store = new JobStore(config.jobsDir);
    // Any stage still marked running is a leftover from a
    // previous life of this process (crash / OOM kill / restart);
    // reconcile before anything can act on the stale flag.
    const reconciled = store.reconcileInterruptedStages();
    if (reconciled) console.log('Reconciled ' + reconciled + ' job(s) whose stage was left running by a previous service life.');
    fs.mkdirSync(config.assetsDir, { recursive: true });
    const bridge = new KaraokeBridge({
        base: config.karaokeBase,
        username: config.bridgeConfigured ? config.karaokeUsername : '',
        password: config.bridgeConfigured ? config.karaokePassword : ''
    });
    const sessions = new Map(); // token -> { username, expiresAt }
    const SESSION_MS = 12 * 60 * 60 * 1000;
    // Expired sessions are pruned on a timer, not only when
    // a stale cookie happens to be presented (v0.8.12,
    // review 3.3).
    const sessionPrune = setInterval(() => {
        const now = Date.now();
        for (const [token, s] of sessions) if (s.expiresAt < now) sessions.delete(token);
    }, 10 * 60 * 1000);
    if (sessionPrune.unref) sessionPrune.unref();
    // Login throttling (review 3.3): /api/login is public
    // (behind nginx at /creator/), so failed attempts per
    // client IP are windowed; past the cap the route answers
    // 429 until the window drains. A successful login clears
    // the client's slate.
    const loginFailures = new Map(); // ip -> [failure timestamps]
    const LOGIN_WINDOW_MS = 10 * 60 * 1000;
    const LOGIN_MAX_FAILURES = 10;
    function loginClientIp(req) {
        return String(req.headers['x-real-ip'] || req.socket.remoteAddress || 'unknown');
    }
    function loginThrottled(ip) {
        const now = Date.now();
        const recent = (loginFailures.get(ip) || []).filter((t) => now - t < LOGIN_WINDOW_MS);
        loginFailures.set(ip, recent);
        return recent.length >= LOGIN_MAX_FAILURES;
    }
    function noteLoginFailure(ip) {
        const arr = loginFailures.get(ip) || [];
        arr.push(Date.now());
        loginFailures.set(ip, arr);
    }
    const probes = Tools.makeProbes(config.pythonBin || 'python3');
    const venvDir = config.venvDir || path.join(SERVICE_DIR, 'creator-venv');
    const installRunner = new Tools.InstallRunner({ venvDir, pythonBin: config.pythonBin || 'python3' });
    const venvBin = Tools.venvBinDir(venvDir);
    const binInVenv = (name, fallback) => {
        const p = path.join(venvBin, name);
        return fs.existsSync(p) ? p : fallback;
    };
    const pipeline = new Pipeline({
        store,
        venvDir,
        modelDir: config.modelDir || path.join(SERVICE_DIR, 'models'),
        alignRunnerPath: config.alignRunnerPath || undefined,
        bins: {
            ytdlp: binInVenv('yt-dlp', 'yt-dlp'),
            tesseract: config.tesseractBin || 'tesseract',
            ffmpeg: config.ffmpegBin || 'ffmpeg',
            ffprobe: config.ffprobeBin || 'ffprobe',
            audioSeparator: binInVenv('audio-separator', 'audio-separator'),
            demucs: binInVenv('demucs', 'demucs'),
            venvPython: binInVenv(process.platform === 'win32' ? 'python.exe' : 'python', 'python3')
        }
    });
    const packager = new Packager({
        store,
        dataDir: config.dataDir,
        bridge,
        venueId: config.karaokeVenueId || undefined,
        ffmpegBin: config.ffmpegBin || 'ffmpeg'
    });

    function toolsReport() {
        const info = Tools.systemInfo(config.dataDir);
        const probed = Tools.probeTools({ venvDir, probes });
        return {
            tools: probed.tools,
            venv: probed.venv,
            system: info,
            requirements: Tools.checkRequirements(info),
            plan: Tools.buildInstallPlan(probed)
        };
    }

    const passwordDigest = config.ownerConfigured
        ? crypto.createHash('sha256').update(String(config.ownerPassword)).digest()
        : null;

    function sessionFrom(req) {
        const cookie = req.headers.cookie || '';
        const m = /(?:^|;\s*)creator_session=([0-9a-f]{64})/.exec(cookie);
        if (!m) return null;
        const s = sessions.get(m[1]);
        if (!s) return null;
        if (s.expiresAt < Date.now()) { sessions.delete(m[1]); return null; }
        return s;
    }

    function sendJson(res, status, obj) {
        const body = JSON.stringify(obj);
        res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
        res.end(body);
    }

    // Job audio files are served with HTTP Range support. The
    // Sync Editor's audio elements must be able to SEEK — the
    // scrub bar, a waveform click, the minimap and the arrow keys
    // all set currentTime — and a browser cannot seek into an
    // unbuffered position against a plain 200 stream: it re-reads
    // from byte zero, so playback "restarts" (Bruce, Dec 9, 2026).
    // Behaviour: Accept-Ranges on every file response; one Range
    // (bounded bytes=a-b, open-ended bytes=a-, suffix bytes=-b)
    // gets a 206 with Content-Range and exactly that slice, the
    // end clamped to the file; an unsatisfiable range (start at
    // or past EOF, end before start, zero suffix) gets a 416 with
    // Content-Range: bytes */size; a malformed or multi-range
    // header is ignored and the whole file streams as 200,
    // exactly as before this change.
    function serveJobFile(req, res, filePath) {
        const stat = fs.statSync(filePath);
        const size = stat.size;
        // Cache validation: re-sourcing a job replaces these
        // files in place (same name, new bytes), so a browser
        // must never replay the old audio from its cache.
        // no-cache forces a revalidation before every reuse;
        // the ETag (size + mtime) makes that revalidation a
        // cheap 304 while the file is unchanged — and a
        // replacement always changes it, so the editor gets
        // the new song on its next open.
        const etag = '"' + size + '-' + Math.round(stat.mtimeMs) + '"';
        const cacheHeaders = { 'Cache-Control': 'no-cache', ETag: etag, 'Last-Modified': stat.mtime.toUTCString() };
        const ifNoneMatch = req.headers['if-none-match'];
        if (typeof ifNoneMatch === 'string' && (ifNoneMatch.trim() === etag || ifNoneMatch.trim() === '*')) {
            res.writeHead(304, cacheHeaders);
            return res.end();
        }
        const ifModifiedSince = req.headers['if-modified-since'];
        if (typeof ifModifiedSince === 'string') {
            const since = Date.parse(ifModifiedSince);
            if (isFinite(since) && Math.floor(stat.mtimeMs / 1000) <= Math.floor(since / 1000)) {
                res.writeHead(304, cacheHeaders);
                return res.end();
            }
        }
        const base = Object.assign({ 'Content-Type': 'audio/mpeg', 'Accept-Ranges': 'bytes' }, cacheHeaders);
        const header = req.headers.range;
        if (typeof header === 'string') {
            const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
            if (m && (m[1] !== '' || m[2] !== '')) {
                let start = null;
                let end = null;
                let unsatisfiable = false;
                if (m[1] === '') {
                    const suffix = parseInt(m[2], 10);
                    if (suffix <= 0) unsatisfiable = true;
                    else { start = Math.max(0, size - suffix); end = size - 1; }
                } else {
                    start = parseInt(m[1], 10);
                    end = m[2] === '' ? size - 1 : Math.min(parseInt(m[2], 10), size - 1);
                    if (start >= size || end < start) unsatisfiable = true;
                }
                if (unsatisfiable) {
                    res.writeHead(416, Object.assign({ 'Accept-Ranges': 'bytes', 'Content-Range': 'bytes */' + size, 'Content-Length': 0 }, cacheHeaders));
                    return res.end();
                }
                res.writeHead(206, Object.assign({}, base, {
                    'Content-Range': 'bytes ' + start + '-' + end + '/' + size,
                    'Content-Length': end - start + 1
                }));
                return pipeFile(res, fs.createReadStream(filePath, { start, end }));
            }
        }
        res.writeHead(200, Object.assign({}, base, { 'Content-Length': size }));
        return pipeFile(res, fs.createReadStream(filePath));
    }

    // Stream a file to the response, destroying the read
    // stream when the client goes away (v0.8.12, review 3.4):
    // the editor's scrubbing aborts Range requests constantly,
    // and a bare .pipe() left the file descriptor open on the
    // orphaned read stream. stream.pipeline tears down both
    // sides on close or error.
    function pipeFile(res, readStream) {
        stream.pipeline(readStream, res, () => {});
    }

    function readBody(req, limit = 1024 * 1024) {
        return new Promise((resolve, reject) => {
            const chunks = [];
            let size = 0;
            req.on('data', (c) => {
                size += c.length;
                if (size > limit) { reject(new Error('Body too large')); req.destroy(); return; }
                chunks.push(c);
            });
            req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
            req.on('error', reject);
        });
    }

    async function readJson(req) {
        const text = await readBody(req);
        if (!text) return {};
        return JSON.parse(text);
    }

    // Waveform peaks for the sync editor: decode the job's
    // package audio (instrumental, else source) to mono PCM with
    // ffmpeg and reduce it with the editor model's peak reducer.
    // Cached per audio file (name + size + mtime) in the job dir.
    function runCapture(bin, argv, maxBytes) {
        return new Promise((resolve, reject) => {
            const child = spawn(bin, argv, { windowsHide: true });
            const chunks = [];
            let size = 0;
            child.stdout.on('data', (c) => {
                size += c.length;
                if (size <= (maxBytes || 64 * 1024 * 1024)) chunks.push(c);
            });
            child.stderr.on('data', () => {});
            child.on('error', reject);
            child.on('close', (code) => {
                if (code === 0) resolve(Buffer.concat(chunks));
                else reject(new Error(bin + ' exited with code ' + code));
            });
        });
    }

    // In-flight waveform computations, by job id
    // (v0.8.12, review 4.3): opening the editor fires the
    // /editor and /waveform requests together, and both used
    // to spawn their own ffmpeg decode of the same file and
    // race writes to waveform.json. One shared promise per
    // job; the entry clears when it settles.
    const waveformInFlight = new Map();

    function waveformFor(job) {
        const pending = waveformInFlight.get(job.id);
        if (pending) return pending;
        const run = computeWaveform(job);
        waveformInFlight.set(job.id, run);
        const clear = () => { if (waveformInFlight.get(job.id) === run) waveformInFlight.delete(job.id); };
        run.then(clear, clear);
        return run;
    }

    async function computeWaveform(job) {
        const dir = store.dir(job.id);
        const name = fs.existsSync(path.join(dir, 'instrumental.mp3')) ? 'instrumental.mp3'
            : fs.existsSync(path.join(dir, 'source.mp3')) ? 'source.mp3' : null;
        if (!name) return null;
        const filePath = path.join(dir, name);
        const stat = fs.statSync(filePath);
        const cachePath = path.join(dir, 'waveform.json');
        try {
            const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
            if (cached.file === name && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached;
        } catch (e) { /* no usable cache */ }
        const ffmpeg = config.ffmpegBin || 'ffmpeg';
        const ffprobe = config.ffprobeBin || 'ffprobe';
        let duration = null;
        try {
            const out = await runCapture(ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', filePath], 4096);
            const parsed = parseFloat(String(out).trim());
            if (isFinite(parsed) && parsed > 0) duration = parsed;
        } catch (e) { /* duration falls back to the audio element's */ }
        const pcm = await runCapture(ffmpeg, ['-v', 'error', '-i', filePath, '-ac', '1', '-ar', '8000', '-f', 'f32le', 'pipe:1']);
        const samples = new Float32Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.length / 4));
        if (!duration && samples.length) duration = samples.length / 8000;
        const result = {
            file: name, size: stat.size, mtimeMs: stat.mtimeMs,
            duration, sampleRate: 8000,
            peaks: Editor.peaksFromSamples(samples, 2000)
        };
        try {
            // Atomic publish (the service's one, lib/atomic.js):
            // a reader must never see a half-written cache file.
            atomicWriteJson(cachePath, result);
        } catch (e) { /* cache is a nicety */ }
        return result;
    }

    const server = http.createServer(async (req, res) => {
        try {
            const url = new URL(req.url, 'http://localhost');
            const p = url.pathname;

            if (p === '/health') {
                return sendJson(res, 200, { ok: true, service: 'karaoke-creator', version: pkg.version, ownerConfigured: config.ownerConfigured });
            }

            if (p === '/' || p === '/index.html') {
                const html = fs.readFileSync(path.join(SERVICE_DIR, 'public', 'index.html'), 'utf8');
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                return res.end(html);
            }
            if (p === '/app.js') {
                const js = fs.readFileSync(path.join(SERVICE_DIR, 'public', 'app.js'), 'utf8');
                res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
                return res.end(js);
            }
            if (p === '/editor.html') {
                const html = fs.readFileSync(path.join(SERVICE_DIR, 'public', 'editor.html'), 'utf8');
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                return res.end(html);
            }
            if (p === '/editor.js') {
                const js = fs.readFileSync(path.join(SERVICE_DIR, 'public', 'editor.js'), 'utf8');
                res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
                return res.end(js);
            }
            // The editor page loads the same UMD model modules the
            // service requires, so page and tests share one logic.
            if (p === '/creator-lib.js') {
                const js = fs.readFileSync(path.join(SERVICE_DIR, 'lib', 'creator.js'), 'utf8');
                res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
                return res.end(js);
            }
            if (p === '/editor-lib.js') {
                const js = fs.readFileSync(path.join(SERVICE_DIR, 'lib', 'editor.js'), 'utf8');
                res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
                return res.end(js);
            }
            if (p === '/titlecard.html') {
                const html = fs.readFileSync(path.join(SERVICE_DIR, 'public', 'titlecard.html'), 'utf8');
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                return res.end(html);
            }
            if (p === '/titlecard.js') {
                const js = fs.readFileSync(path.join(SERVICE_DIR, 'public', 'titlecard.js'), 'utf8');
                res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
                return res.end(js);
            }
            if (p === '/pkgbuild.js') {
                const js = fs.readFileSync(path.join(SERVICE_DIR, 'public', 'pkgbuild.js'), 'utf8');
                res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
                return res.end(js);
            }
            if (p === '/api.js') {
                const js = fs.readFileSync(path.join(SERVICE_DIR, 'public', 'api.js'), 'utf8');
                res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
                return res.end(js);
            }
            if (p === '/timefmt.js') {
                const js = fs.readFileSync(path.join(SERVICE_DIR, 'public', 'timefmt.js'), 'utf8');
                res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
                return res.end(js);
            }
            if (p === '/confirm.js') {
                const js = fs.readFileSync(path.join(SERVICE_DIR, 'public', 'confirm.js'), 'utf8');
                res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
                return res.end(js);
            }
            if (p === '/intent.js') {
                const js = fs.readFileSync(path.join(SERVICE_DIR, 'public', 'intent.js'), 'utf8');
                res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
                return res.end(js);
            }
            if (p === '/lrc-lib.js') {
                const js = fs.readFileSync(path.join(SERVICE_DIR, 'lib', 'lrc.js'), 'utf8');
                res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
                return res.end(js);
            }
            if (p === '/cdgpackets-lib.js') {
                const js = fs.readFileSync(path.join(SERVICE_DIR, 'lib', 'cdgpackets.js'), 'utf8');
                res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
                return res.end(js);
            }
            if (p === '/cdgrender-lib.js') {
                const js = fs.readFileSync(path.join(SERVICE_DIR, 'lib', 'cdgrender.js'), 'utf8');
                res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
                return res.end(js);
            }

            if (p === '/api/login' && req.method === 'POST') {
                const clientIp = loginClientIp(req);
                if (loginThrottled(clientIp)) return sendJson(res, 429, { error: 'Too many failed login attempts. Wait a few minutes and try again.' });
                const body = await readJson(req);
                const username = String(body.username || '').trim().toLowerCase();
                const password = String(body.password || '');
                // Sign-in alignment (Dec 14, 2026 consolidation,
                // Phase 4; decision 7): the Creator sign-in IS
                // the main system's owner sign-in. The submitted
                // credentials are validated against the main
                // karaoke server over the bridge channel, and
                // only an OWNER account there signs in here.
                // When the main server answers, its verdict is
                // final (fail closed: no local bypass). Only
                // when it cannot be reached at all does the
                // standalone CREATOR_OWNER_* check run, as a
                // break-glass so the owner is never locked out
                // of the Creator by a main-server outage; every
                // break-glass offer is logged.
                const verdict = await bridge.validateCredentials(String(body.username || '').trim(), password);
                let ok = false;
                let sessionUsername = username;
                let via = 'main-server';
                if (verdict.status === 'ok') {
                    ok = true;
                    sessionUsername = String(verdict.account.username).toLowerCase();
                } else if (verdict.status === 'unreachable') {
                    via = 'break-glass';
                    console.log('[creator] main server unreachable for sign-in (' + (verdict.detail || 'no detail') + '); break-glass standalone sign-in offered');
                    const digest = crypto.createHash('sha256').update(password).digest();
                    ok = !!(config.ownerConfigured && passwordDigest &&
                        username === config.ownerUsername &&
                        crypto.timingSafeEqual(digest, passwordDigest));
                }
                if (!ok) {
                    noteLoginFailure(clientIp);
                    return sendJson(res, 401, { error: config.ownerConfigured ? 'Invalid username or password.' : 'The Creator owner password is not configured on the server (CREATOR_OWNER_PASSWORD in the service .env). Login is disabled until it is set.' });
                }
                loginFailures.delete(clientIp);
                const token = crypto.randomBytes(32).toString('hex');
                sessions.set(token, { username: sessionUsername, expiresAt: Date.now() + SESSION_MS });
                // Secure when the request arrived over HTTPS
                // (nginx sets X-Forwarded-Proto); plain HTTP
                // on the LAN/localhost keeps working without.
                const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
                res.writeHead(200, {
                    'Content-Type': 'application/json',
                    'Set-Cookie': 'creator_session=' + token + '; HttpOnly; Path=/; SameSite=Lax' + secure + '; Max-Age=' + Math.floor(SESSION_MS / 1000)
                });
                return res.end(JSON.stringify({ success: true, username: sessionUsername, via }));
            }

            // Everything below requires the owner session.
            const session = sessionFrom(req);
            if (!session) return sendJson(res, 401, { error: 'Creator login required' });

            if (p === '/api/logout' && req.method === 'POST') {
                const m = /(?:^|;\s*)creator_session=([0-9a-f]{64})/.exec(req.headers.cookie || '');
                if (m) sessions.delete(m[1]);
                res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'creator_session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0' });
                return res.end(JSON.stringify({ success: true }));
            }
            if (p === '/api/me') return sendJson(res, 200, { username: session.username, version: pkg.version });
            if (p === '/api/bridge/status') return sendJson(res, 200, await bridge.status());

            if (p === '/api/tools' && req.method === 'GET') return sendJson(res, 200, toolsReport());
            if (p === '/api/tools/install' && req.method === 'GET') return sendJson(res, 200, { install: installRunner.view() });
            if (p === '/api/tools/install' && req.method === 'POST') {
                const report = toolsReport();
                if (!report.requirements.ok) {
                    return sendJson(res, 400, { error: 'This machine is below the Creator minimum requirements: ' + report.requirements.unmet.join('; ') + '. Nothing was installed.' });
                }
                if (report.plan.blocked) {
                    return sendJson(res, 200, { install: null, manual: report.plan.manual });
                }
                if (!report.plan.steps.length) {
                    return sendJson(res, 200, { install: null, manual: report.plan.manual, note: 'Every Python tool is already installed.' });
                }
                if (!installRunner.start(report.plan)) {
                    return sendJson(res, 409, { error: 'A tool install is already running.' });
                }
                return sendJson(res, 202, { install: installRunner.view() });
            }

            if (p === '/api/jobs' && req.method === 'GET') return sendJson(res, 200, { jobs: store.list() });
            if (p === '/api/jobs' && req.method === 'POST') {
                const body = await readJson(req);
                const job = store.create({ mode: body.mode, intent: body.intent, artist: body.artist, title: body.title });
                return sendJson(res, 201, { job });
            }
            const jobMatch = /^\/api\/jobs\/([A-Za-z0-9-]+)$/.exec(p);
            if (jobMatch && req.method === 'GET') {
                const job = store.get(jobMatch[1]);
                if (!job) return sendJson(res, 404, { error: 'No such job' });
                return sendJson(res, 200, { job });
            }
            if (jobMatch && req.method === 'DELETE') {
                store.remove(jobMatch[1]);
                return sendJson(res, 200, { success: true });
            }

            // Sync Editor (step 5). The editor opens on the job's
            // stored draft, whichever step produced it: Mode 1's
            // alignment draft today, Mode 2's extraction draft
            // later (draftSource 'extraction' switches the restore
            // button's label, nothing else). Saving writes the
            // edited timings back to job.timings; job.draft is
            // NEVER touched here, so Restore always has the
            // original to return to.
            const editorMatch = /^\/api\/jobs\/([A-Za-z0-9-]+)\/(editor|timings|lyrics\.lrc|waveform)$/.exec(p);
            if (editorMatch) {
                const job = store.get(editorMatch[1]);
                if (!job) return sendJson(res, 404, { error: 'No such job' });
                const action = editorMatch[2];
                const draftSource = job.draftSource || (job.mode === 2 ? 'extraction' : 'ai');
                if (action === 'editor' && req.method === 'GET') {
                    const draft = job.draft ? Editor.normalizeSession(job.draft) : null;
                    let timings = Editor.normalizeSession(job.timings || job.draft || { lines: [] });
                    // Lyrics first (v0.8.1): a job with saved
                    // lyrics but no sync yet still opens in the
                    // editor, session built from the lyrics box
                    // line by line, words split, count-in lines
                    // recognised, everything untimed — Bruce:
                    // "I don't want to have to extract Sync in
                    // order to start editing the lyrics." The
                    // fallback is supplied here so the page needs
                    // no special case; it is served, never saved,
                    // and an Align/Extract run still overwrites
                    // job.timings wholesale when it happens.
                    if (!timings.lines.length && String(job.lyrics || '').trim()) {
                        timings = Editor.normalizeSession(Creator.createWordSession(job.lyrics));
                        // Default timings (v0.8.1): the lines
                        // arrive spread evenly across the track
                        // (Editor.applyDefaultTimings) so the
                        // first play sweeps and every block
                        // starts somewhere grabbable. Duration
                        // is the waveform/probe figure the
                        // editor itself reports, with the
                        // download metadata as a fallback; no
                        // measurable duration leaves the lines
                        // untimed rather than failing the open.
                        let durationSec = job.sourceMeta && job.sourceMeta.durationSec || null;
                        try {
                            const wave = await waveformFor(job);
                            if (wave && wave.duration) durationSec = wave.duration;
                        } catch (e) { /* duration stays whatever the metadata said */ }
                        Editor.applyDefaultTimings(timings, durationSec);
                    }
                    Editor.applyCountInDefaults(timings, job.sourceMeta && job.sourceMeta.durationSec || null);
                    return sendJson(res, 200, {
                        job: {
                            id: job.id, mode: job.mode, artist: job.artist, title: job.title,
                            status: job.status, files: job.files || {},
                            separation: job.separation || null
                        },
                        draftSource,
                        restoreLabel: draftSource === 'extraction' ? 'Restore Extracted Sync' : 'Restore AI Sync',
                        draft,
                        timings,
                        hasStems: !!(job.files && job.files.instrumental && job.files.vocals),
                        singerColourPairs: Editor.SINGER_COLOUR_PAIRS
                    });
                }
                if (action === 'timings' && req.method === 'PUT') {
                    const body = await readJson(req);
                    if (!body.session || !Array.isArray(body.session.lines)) {
                        return sendJson(res, 400, { error: 'A timings session with lines is required.' });
                    }
                    job.timings = Editor.normalizeSession(body.session);
                    const built = Creator.buildEnhancedLrc(job.timings, { artist: job.artist, title: job.title });
                    job.timingsLrc = built.lrc;
                    job.timingsDropped = built.dropped;
                    job.timingsSavedAt = new Date().toISOString();
                    store.save(job);
                    return sendJson(res, 200, { job, lrc: built.lrc, dropped: built.dropped });
                }
                if (action === 'lyrics.lrc' && req.method === 'GET') {
                    const session = Editor.normalizeSession(job.timings || job.draft || { lines: [] });
                    const built = Creator.buildEnhancedLrc(session, { artist: job.artist, title: job.title });
                    const name = Creator.trackFileBase(job.artist, job.title) + '.lrc';
                    res.writeHead(200, {
                        'Content-Type': 'text/plain; charset=utf-8',
                        'Content-Disposition': 'attachment; filename="' + name.replace(/"/g, '') + '"',
                        'Content-Length': Buffer.byteLength(built.lrc)
                    });
                    return res.end(built.lrc);
                }
                if (action === 'waveform' && req.method === 'GET') {
                    try {
                        const wave = await waveformFor(job);
                        if (!wave) return sendJson(res, 404, { error: 'That job has no audio yet.' });
                        return sendJson(res, 200, wave);
                    } catch (e) {
                        return sendJson(res, 502, { error: 'Waveform unavailable: ' + e.message });
                    }
                }
            }

            // Title card + packaging (step 7). The house
            // preset and the shared logo asset live at service
            // level; each job carries its own card. Packaging
            // renders (or accepts the page's render of) the
            // .cdg, re-encodes the audio at 128 kbps, zips the
            // pair and registers through the bridge.
            if (p === '/api/settings/title-card' && req.method === 'GET') {
                return sendJson(res, 200, { preset: packager.getPreset(), logo: packager.getLogoMeta() });
            }
            if (p === '/api/settings/title-card/preset' && req.method === 'PUT') {
                const body = await readJson(req);
                return sendJson(res, 200, { preset: packager.savePreset(body.card || {}) });
            }
            if (p === '/api/settings/title-card/logo' && req.method === 'GET') {
                const buf = packager.logoBuffer();
                const meta = packager.getLogoMeta();
                if (!buf) return sendJson(res, 404, { error: 'No logo asset has been uploaded yet.' });
                res.writeHead(200, { 'Content-Type': (meta && meta.contentType) || 'application/octet-stream', 'Content-Length': buf.length });
                return res.end(buf);
            }
            if (p === '/api/settings/title-card/logo' && req.method === 'POST') {
                const text = await readBody(req, 12 * 1024 * 1024);
                const body = JSON.parse(text || '{}');
                if (!body.dataBase64) return sendJson(res, 400, { error: 'dataBase64 is required.' });
                const buf = Buffer.from(String(body.dataBase64), 'base64');
                if (!buf.length || buf.length > 8 * 1024 * 1024) return sendJson(res, 400, { error: 'The logo must be between 1 byte and 8 MB.' });
                const meta = packager.saveLogo(buf, body.contentType, { width: body.width, height: body.height });
                return sendJson(res, 200, { logo: meta });
            }
            const packageMatch = /^\/api\/jobs\/([A-Za-z0-9-]+)\/(titlecard|package|package\.zip)$/.exec(p);
            if (packageMatch) {
                const job = store.get(packageMatch[1]);
                if (!job) return sendJson(res, 404, { error: 'No such job' });
                const action = packageMatch[2];
                if (action === 'titlecard' && req.method === 'GET') {
                    return sendJson(res, 200, {
                        card: packager.cardFor(job),
                        preset: packager.getPreset(),
                        logo: packager.getLogoMeta(),
                        intro: packager.introInfo(job),
                        package: job.package || null
                    });
                }
                if (action === 'titlecard' && req.method === 'PUT') {
                    const body = await readJson(req);
                    const card = packager.saveCard(job, body.card || {});
                    return sendJson(res, 200, { card, intro: packager.introInfo(job) });
                }
                if (action === 'package' && req.method === 'POST') {
                    const text = await readBody(req, 16 * 1024 * 1024);
                    const body = text ? JSON.parse(text) : {};
                    try {
                        const out = await packager.packageJob(job, {
                            cdgBytes: body.cdgBase64 ? Buffer.from(String(body.cdgBase64), 'base64') : null
                        });
                        return sendJson(res, 200, { job: out, package: out.package });
                    } catch (e) {
                        return sendJson(res, 400, { error: e.message });
                    }
                }
                if (action === 'package.zip' && req.method === 'GET') {
                    const zipPath = path.join(store.dir(job.id), 'package.zip');
                    if (!job.package || !fs.existsSync(zipPath)) return sendJson(res, 404, { error: 'That job has not been packaged yet.' });
                    res.writeHead(200, {
                        'Content-Type': 'application/zip',
                        'Content-Disposition': 'attachment; filename="' + (job.package.base + '.zip').replace(/"/g, '') + '"',
                        'Content-Length': fs.statSync(zipPath).size
                    });
                    return fs.createReadStream(zipPath).pipe(res);
                }
            }

            // Mode 1 pipeline stages. Long stages run async: the
            // route answers 202 and the job's stage field carries
            // progress + the log tail for the page to poll.
            const stageMatch = /^\/api\/jobs\/([A-Za-z0-9-]+)\/(source-url|upload|lyrics|lyrics\/fetch|separate|align|mode2\/source-url|mode2\/upload|mode2\/same-source|extract|file\/[a-z]+)$/.exec(p);
            if (stageMatch) {
                const job = store.get(stageMatch[1]);
                if (!job) return sendJson(res, 404, { error: 'No such job' });
                const action = stageMatch[2];
                const runAsync = (fn) => {
                    fn().catch(() => { /* the error lives on the job's stage */ });
                    return sendJson(res, 202, { job: store.get(job.id) });
                };
                if (action === 'source-url' && req.method === 'POST') {
                    const body = await readJson(req);
                    if (!body.url) return sendJson(res, 400, { error: 'A url is required.' });
                    return runAsync(() => pipeline.download(job, String(body.url)));
                }
                if (action === 'upload' && req.method === 'POST') {
                    const { file } = await parseMultipart(req, store.dir(job.id));
                    if (!file) return sendJson(res, 400, { error: 'No file was uploaded.' });
                    return runAsync(() => pipeline.acceptUpload(job, file));
                }
                if (action === 'lyrics' && req.method === 'PUT') {
                    const body = await readJson(req);
                    if (body.artist !== undefined) job.artist = String(body.artist);
                    if (body.title !== undefined) job.title = String(body.title);
                    if (body.lyrics !== undefined) job.lyrics = Creator.uppercaseLyrics(body.lyrics);
                    store.save(job);
                    return sendJson(res, 200, { job });
                }
                if (action === 'lyrics/fetch' && req.method === 'POST') {
                    const body = await readJson(req);
                    const out = await pipeline.fetchLyrics(String(body.artist || job.artist || ''), String(body.title || job.title || ''));
                    if (!out.lyrics) return sendJson(res, 502, { error: 'No lyrics found from the lookup sources. Paste them in instead.', tried: out.tried });
                    return sendJson(res, 200, out);
                }
                if (action === 'separate' && req.method === 'POST') {
                    const body = await readJson(req);
                    return runAsync(() => pipeline.separate(job, { mode: body.mode || 'full', engine: body.engine || 'mdx' }));
                }
                if (action === 'align' && req.method === 'POST') {
                    return runAsync(() => pipeline.align(job));
                }
                // Mode 2 (step 6): two sources, each a YouTube
                // link or an uploaded file, then timing
                // extraction. same-source expresses the pure
                // rebrand (timing source = audio source).
                if (action === 'mode2/source-url' && req.method === 'POST') {
                    const body = await readJson(req);
                    if (!body.url) return sendJson(res, 400, { error: 'A url is required.' });
                    if (body.slot !== 'audio' && body.slot !== 'timing') return sendJson(res, 400, { error: 'slot must be "audio" or "timing".' });
                    return runAsync(() => pipeline.downloadSource(job, body.slot, String(body.url)));
                }
                if (action === 'mode2/upload' && req.method === 'POST') {
                    const { file, fields } = await parseMultipart(req, store.dir(job.id));
                    if (!file) return sendJson(res, 400, { error: 'No file was uploaded.' });
                    const slot = String(fields.slot || '');
                    if (slot !== 'audio' && slot !== 'timing') {
                        // A rejected upload must not orphan
                        // its temp file in the job dir
                        // (review 3.5).
                        fs.rm(file.path, { force: true }, () => {});
                        return sendJson(res, 400, { error: 'slot must be "audio" or "timing".' });
                    }
                    return runAsync(() => pipeline.acceptUploadSource(job, slot, file));
                }
                if (action === 'mode2/same-source' && req.method === 'POST') {
                    const body = await readJson(req);
                    try {
                        pipeline.setSameSource(job, !!body.same);
                    } catch (e) {
                        return sendJson(res, 400, { error: e.message });
                    }
                    return sendJson(res, 200, { job: store.get(job.id) });
                }
                if (action === 'extract' && req.method === 'POST') {
                    return runAsync(() => pipeline.extract(job));
                }
                if (action.startsWith('file/') && req.method === 'GET') {
                    const kind = action.slice(5);
                    const names = { source: 'source.mp3', instrumental: 'instrumental.mp3', vocals: 'vocals.mp3', timing: 'timingsrc.mp3' };
                    if (!names[kind]) return sendJson(res, 404, { error: 'Unknown file kind' });
                    const filePath = path.join(store.dir(job.id), names[kind]);
                    if (!fs.existsSync(filePath)) return sendJson(res, 404, { error: 'That file does not exist yet for this job.' });
                    return serveJobFile(req, res, filePath);
                }
            }

            return sendJson(res, 404, { error: 'Not found' });
        } catch (e) {
            return sendJson(res, 500, { error: e.message || String(e) });
        }
    });

    return { server, store, bridge, config };
}

if (require.main === module) {
    const config = loadConfig(SERVICE_DIR);
    const { server } = createCreatorServer(config);
    server.listen(config.port, config.bind, () => {
        console.log('Karaoke Creator service v' + pkg.version + ' listening on ' + config.bind + ':' + config.port);
        if (!config.ownerConfigured) console.log('WARNING: CREATOR_OWNER_PASSWORD is not set in ' + config.envFile + '; login is disabled (fail-closed).');
        if (!config.bridgeConfigured) console.log('NOTE: karaoke bridge credentials are not set; package registration is disabled until KARAOKE_OWNER_USERNAME/PASSWORD are in ' + config.envFile + '.');
    });
}

module.exports = { createCreatorServer };
