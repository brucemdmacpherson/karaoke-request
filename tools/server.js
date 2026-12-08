// Karaoke Creator TOOLS SERVICE: the optional companion
// container for Docker installs (Creator spec, Dec 7 2026).
// The heavy toolchain (yt-dlp, ffmpeg, tesseract,
// audio-separator/MDX, demucs) lives HERE, in a separate
// image the operator starts once with the compose profile;
// the app image never carries it (~2 GB) and the app never
// installs anything automatically. The app holds NO Docker
// daemon access: it speaks only this small HTTP API.
//
//   GET  /capabilities      probe the five tools
//   POST /run {argv}        start a tool run (allowlisted
//                           tool basenames only), answer {id}
//   GET  /run/:id           { state, exitCode, stdout, stderr }
//   POST /run/:id/cancel    terminate a run
//
// This container mounts the same data folder at /app as the
// app container, so the absolute job paths the app passes in
// argv resolve to the same files here.
'use strict';
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const path = require('node:path');

const PORT = Number(process.env.TOOLS_PORT) > 0 ? Number(process.env.TOOLS_PORT) : 8077;
const TOOL_DEFS = [
    { key: 'ytdlp', bin: 'yt-dlp' },
    { key: 'audioseparator', bin: 'audio-separator' },
    { key: 'demucs', bin: 'demucs' },
    { key: 'ffmpeg', bin: 'ffmpeg' },
    { key: 'tesseract', bin: 'tesseract' }
];
const ALLOWED_BINS = new Set(TOOL_DEFS.map(d => d.bin));

function probeTools() {
    return TOOL_DEFS.map(d => {
        let available = true, error = null;
        try {
            const r = spawnSync(d.bin, ['--version'], { timeout: 10000, windowsHide: true, stdio: 'ignore' });
            if (r && r.error) { available = false; error = String(r.error.code || r.error.message || 'not found'); }
        } catch (e) { available = false; error = String((e && e.code) || (e && e.message) || 'not found'); }
        return { key: d.key, available, error };
    });
}

const runs = new Map();
let runSeq = 0;

function startRun(argv) {
    const id = 'run-' + (++runSeq) + '-' + Date.now().toString(36);
    const run = { id, state: 'running', exitCode: null, stdout: '', stderr: '', child: null, startedAt: Date.now() };
    runs.set(id, run);
    let child;
    try {
        child = spawn(argv[0], argv.slice(1), { windowsHide: true });
    } catch (e) {
        run.state = 'done';
        run.exitCode = -1;
        run.stderr = 'could not start: ' + e.message;
        return run;
    }
    run.child = child;
    child.stdout.on('data', d => { run.stdout += d; if (run.stdout.length > 4 * 1024 * 1024) run.stdout = run.stdout.slice(-4 * 1024 * 1024); });
    child.stderr.on('data', d => { run.stderr += d; if (run.stderr.length > 64 * 1024) run.stderr = run.stderr.slice(-64 * 1024); });
    child.on('error', err => {
        run.state = 'done';
        run.exitCode = -1;
        run.stderr += '\ncould not start: ' + (err && err.message ? err.message : err);
        run.child = null;
    });
    child.on('close', code => {
        run.state = 'done';
        run.exitCode = code === null ? -1 : code;
        run.child = null;
    });
    return run;
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        let data = '';
        req.on('data', c => { data += c; if (data.length > 1024 * 1024) { reject(new Error('body too large')); req.destroy(); } });
        req.on('end', () => resolve(data));
        req.on('error', reject);
    });
}

const server = http.createServer(async (req, res) => {
    const send = (status, obj) => {
        const body = JSON.stringify(obj);
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(body);
    };
    try {
        const url = new URL(req.url, 'http://tools');
        if (req.method === 'GET' && url.pathname === '/capabilities') {
            return send(200, { tools: probeTools(), checkedAt: new Date().toISOString() });
        }
        if (req.method === 'POST' && url.pathname === '/run') {
            const body = JSON.parse(await readBody(req) || '{}');
            const argv = Array.isArray(body.argv) ? body.argv.map(String) : [];
            if (!argv.length) return send(400, { error: 'argv is required' });
            // Allowlist by basename: the app may be configured
            // with a path, but only the five Creator tools may
            // ever run here, resolved on THIS container's PATH.
            const base = path.basename(argv[0]);
            if (!ALLOWED_BINS.has(base)) return send(400, { error: 'tool not allowed: ' + base });
            const run = startRun([base].concat(argv.slice(1)));
            return send(200, { id: run.id });
        }
        const m = url.pathname.match(/^\/run\/([^/]+)(\/cancel)?$/);
        if (m) {
            const run = runs.get(decodeURIComponent(m[1]));
            if (!run) return send(404, { error: 'run not found' });
            if (req.method === 'POST' && m[2]) {
                if (run.child) {
                    try { run.child.kill('SIGTERM'); } catch (e) {}
                    const child = run.child;
                    setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) {} }, 250).unref();
                }
                return send(200, { ok: true });
            }
            if (req.method === 'GET') {
                return send(200, { state: run.state, exitCode: run.exitCode, stdout: run.stdout, stderr: run.stderr });
            }
        }
        return send(404, { error: 'not found' });
    } catch (e) {
        return send(500, { error: String(e && e.message ? e.message : e) });
    }
});

server.listen(PORT, '0.0.0.0', () => {
    console.log('karaoke creator tools service listening on ' + PORT);
});
