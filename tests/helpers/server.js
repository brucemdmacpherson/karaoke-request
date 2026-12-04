// Test helper: runs a throwaway copy of the karaoke server.
//
// The server keeps all its data next to server.js (accounts.json,
// hosts/, songs.json, ...). To keep tests away from real data, each
// call copies server.js, package.json and public/ into a new temp
// folder, links node_modules, and starts the copy on a free port
// (KARAOKE_PORT). Nothing is written to the repository.
'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');

const ROOT = path.join(__dirname, '..', '..');

function freePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.unref();
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const { port } = srv.address();
            srv.close(() => resolve(port));
        });
    });
}

// opts.env: extra environment for the server process.
// opts.files: { 'relative/path.json': object|string } written into the
//   temp folder before start (for example setup.json).
// opts.setupComplete (default true): finish the first-run wizard
//   through the API once the server is up, as the owner would.
async function startServer(opts = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karaoke-test-'));
    fs.copyFileSync(path.join(ROOT, 'server.js'), path.join(dir, 'server.js'));
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'package.json'));
    fs.cpSync(path.join(ROOT, 'public'), path.join(dir, 'public'), {
        recursive: true,
        filter: (src) => !src.includes(path.join('public', 'uploads'))
    });
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
    for (const [rel, content] of Object.entries(opts.files || {})) {
        const p = path.join(dir, rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content));
    }
    const port = await freePort();
    // Start from a clean environment: no SMTP or owner settings leak
    // in from the developer's shell.
    const env = { PATH: process.env.PATH, HOME: process.env.HOME };
    Object.assign(env, {
        KARAOKE_PORT: String(port),
        BIND_HOST: '127.0.0.1',
        OWNER_USERNAME: 'owner',
        OWNER_PASSWORD: 'owner-test-pass'
    }, opts.env || {});
    const child = spawn(process.execPath, ['server.js'], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    child.stdout.on('data', d => { log += d; });
    child.stderr.on('data', d => { log += d; });
    const started = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('server did not start:\n' + log)), 15000);
        const check = () => {
            if (log.includes('running on')) { clearTimeout(timer); resolve(); }
        };
        child.stdout.on('data', check);
        child.on('exit', (code) => { clearTimeout(timer); reject(new Error('server exited (' + code + '):\n' + log)); });
    });
    try {
        await started;
    } catch (e) {
        child.kill('SIGKILL');
        fs.rmSync(dir, { recursive: true, force: true });
        throw e;
    }
    const base = 'http://127.0.0.1:' + port;

    // Small fetch wrapper. body (object) is sent as JSON unless
    // opts.raw is given (sent as-is with opts.contentType).
    async function request(method, url, body, o = {}) {
        const headers = Object.assign({}, o.headers || {});
        if (o.token) headers['Authorization'] = 'Bearer ' + o.token;
        let payload;
        if (o.raw !== undefined) {
            payload = o.raw;
            if (o.contentType) headers['Content-Type'] = o.contentType;
        } else if (body !== undefined) {
            payload = JSON.stringify(body);
            headers['Content-Type'] = 'application/json';
        }
        const res = await fetch(base + url, { method, headers, body: payload, redirect: 'manual' });
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch (e) { /* not JSON */ }
        return { status: res.status, headers: res.headers, text, json };
    }
    async function login(username = 'owner', password = 'owner-test-pass') {
        const r = await request('POST', '/api/auth', { username, password });
        if (r.status !== 200) throw new Error('login failed: ' + r.status + ' ' + r.text);
        return r.json.token;
    }
    if (opts.setupComplete !== false) {
        const token = await login();
        const r = await request('POST', '/api/setup/complete', {}, { token });
        if (r.status !== 200) throw new Error('setup/complete failed: ' + r.status + ' ' + r.text);
        await request('POST', '/api/logout', {}, { token });
    }
    async function stop() {
        if (child.exitCode === null) {
            const exited = new Promise(r => child.once('exit', r));
            child.kill('SIGTERM');
            await exited;
        }
        fs.rmSync(dir, { recursive: true, force: true });
    }
    return { dir, port, base, request, login, stop, log: () => log };
}

module.exports = { startServer, ROOT };
