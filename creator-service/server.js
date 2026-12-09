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

const SERVICE_DIR = __dirname;
const pkg = JSON.parse(fs.readFileSync(path.join(SERVICE_DIR, 'package.json'), 'utf8'));

function createCreatorServer(config) {
    const store = new JobStore(config.jobsDir);
    fs.mkdirSync(config.assetsDir, { recursive: true });
    const bridge = new KaraokeBridge({
        base: config.karaokeBase,
        username: config.karaokeUsername,
        password: config.karaokePassword
    });
    const sessions = new Map(); // token -> { username, expiresAt }
    const SESSION_MS = 12 * 60 * 60 * 1000;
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
            ffmpeg: config.ffmpegBin || 'ffmpeg',
            ffprobe: config.ffprobeBin || 'ffprobe',
            audioSeparator: binInVenv('audio-separator', 'audio-separator'),
            demucs: binInVenv('demucs', 'demucs'),
            venvPython: binInVenv(process.platform === 'win32' ? 'python.exe' : 'python', 'python3')
        }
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

            if (p === '/api/login' && req.method === 'POST') {
                const body = await readJson(req);
                const username = String(body.username || '').trim().toLowerCase();
                const digest = crypto.createHash('sha256').update(String(body.password || '')).digest();
                const ok = config.ownerConfigured && passwordDigest &&
                    username === config.ownerUsername &&
                    crypto.timingSafeEqual(digest, passwordDigest);
                if (!ok) return sendJson(res, 401, { error: config.ownerConfigured ? 'Invalid username or password.' : 'The Creator owner password is not configured on the server (CREATOR_OWNER_PASSWORD in the service .env). Login is disabled until it is set.' });
                const token = crypto.randomBytes(32).toString('hex');
                sessions.set(token, { username, expiresAt: Date.now() + SESSION_MS });
                res.writeHead(200, {
                    'Content-Type': 'application/json',
                    'Set-Cookie': 'creator_session=' + token + '; HttpOnly; Path=/; SameSite=Lax; Max-Age=' + Math.floor(SESSION_MS / 1000)
                });
                return res.end(JSON.stringify({ success: true, username }));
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
                const job = store.create({ mode: body.mode, artist: body.artist, title: body.title });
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

            // Mode 1 pipeline stages. Long stages run async: the
            // route answers 202 and the job's stage field carries
            // progress + the log tail for the page to poll.
            const stageMatch = /^\/api\/jobs\/([A-Za-z0-9-]+)\/(source-url|upload|lyrics|lyrics\/fetch|separate|align|file\/[a-z]+)$/.exec(p);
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
                    if (body.lyrics !== undefined) job.lyrics = String(body.lyrics);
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
                if (action.startsWith('file/') && req.method === 'GET') {
                    const kind = action.slice(5);
                    const names = { source: 'source.mp3', instrumental: 'instrumental.mp3', vocals: 'vocals.mp3' };
                    if (!names[kind]) return sendJson(res, 404, { error: 'Unknown file kind' });
                    const filePath = path.join(store.dir(job.id), names[kind]);
                    if (!fs.existsSync(filePath)) return sendJson(res, 404, { error: 'That file does not exist yet for this job.' });
                    res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': fs.statSync(filePath).size });
                    return fs.createReadStream(filePath).pipe(res);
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
