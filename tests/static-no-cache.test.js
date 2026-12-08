// App code files are served with Cache-Control: no-cache
// (Dec 8, 2026). serve-static's default header (public,
// max-age=0) reached Bruce's browser as "public,
// max-age=14400" for /player/app.js on turnitupent.us, so
// after the Dec 8, 2026 install the show Mac's browser ran the
// previous release's player for the whole session and the
// drive-read timeout fix appeared broken; only a hard reload
// (Cmd+Shift+R) picked the new code up. The static mount now
// stamps no-cache on HTML/JS/CSS, so a normal load
// revalidates (ETag still answers 304 when nothing changed)
// and a release takes effect on the next ordinary page load.
// These tests boot a throwaway copy of the server (same
// pattern as rotation-live-queue.test.js) and read the real
// response headers. Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let LIVE = null;
let serverProc = null;
let base = null;

async function api(method, p, opts = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (opts.token) headers.Authorization = 'Bearer ' + opts.token;
    const res = await fetch(base + p, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { /* non-JSON body */ }
    return { status: res.status, data };
}

test.before(async () => {
    LIVE = await fsp.mkdtemp(path.join(os.tmpdir(), 'static-nocache-'));
    await Promise.all(['server.js', 'package.json', 'public'].map((name) =>
        fsp.cp(path.join(ROOT, name), path.join(LIVE, name), { recursive: true })
    ));
    await fsp.symlink(fs.realpathSync(path.join(ROOT, 'node_modules')), path.join(LIVE, 'node_modules'));
    serverProc = spawn(process.execPath, ['server.js'], {
        cwd: LIVE,
        env: { KARAOKE_PORT: '0', BIND_HOST: '127.0.0.1' },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    serverProc.stdout.on('data', (d) => { out += d.toString(); });
    serverProc.stderr.on('data', (d) => { out += d.toString(); });
    for (let i = 0; i < 50; i++) {
        const listening = out.match(/running on 127\.0\.0\.1:(\d+)/);
        if (listening) { base = 'http://127.0.0.1:' + listening[1]; break; }
        if (serverProc.exitCode !== null || i === 49) assert.fail('live server did not start:\n' + out.slice(-2000));
        await sleep(200);
    }
    // Finish setup so the app pages serve instead of
    // redirecting to the setup wizard.
    let r = await api('POST', '/api/setup/owner', { body: { username: 'owner', displayName: 'Owner', password: 'eight888' } });
    assert.equal(r.status, 200, 'owner setup: ' + JSON.stringify(r.data));
    const token = r.data.token;
    r = await api('POST', '/api/setup/venue', { token, body: { name: 'Village Idiot' } });
    assert.equal(r.status, 200, 'venue setup: ' + JSON.stringify(r.data));
    r = await api('POST', '/api/setup/complete', { token, body: {} });
    assert.equal(r.status, 200, 'setup complete: ' + JSON.stringify(r.data));
});

test.after(async () => {
    if (serverProc && serverProc.exitCode === null) {
        serverProc.kill('SIGTERM');
        await new Promise((r) => { serverProc.on('exit', r); setTimeout(r, 3000); });
        if (serverProc.exitCode === null) serverProc.kill('SIGKILL');
    }
    if (LIVE) await fsp.rm(LIVE, { recursive: true, force: true }).catch(() => {});
});

async function cacheControl(p, headers) {
    const res = await fetch(base + p, { headers: headers || {} });
    await res.text();
    return { status: res.status, cc: res.headers.get('cache-control') || '', etag: res.headers.get('etag') };
}

test('the player bundle revalidates instead of riding a 4-hour cache', async () => {
    const r = await cacheControl('/player/app.js');
    assert.equal(r.status, 200);
    assert.ok(r.cc.includes('no-cache'), 'app.js Cache-Control is no-cache, got: ' + r.cc);
    assert.ok(!/max-age=14400/.test(r.cc), 'no 4-hour max-age remains: ' + r.cc);
});

test('app pages and styles revalidate too', async () => {
    for (const p of ['/player/', '/admin.html', '/queue.html', '/player/style.css']) {
        const r = await cacheControl(p);
        assert.equal(r.status, 200, p + ' serves');
        assert.ok(r.cc.includes('no-cache'), p + ' Cache-Control is no-cache, got: ' + r.cc);
    }
});

test('revalidation still answers 304 for an unchanged file', async () => {
    const first = await cacheControl('/player/app.js');
    assert.ok(first.etag, 'the bundle carries an ETag');
    // Raw http on purpose: undici's fetch stamps its own
    // "cache-control: no-cache" REQUEST header, which by spec
    // forces a full 200 revalidation. A browser's ordinary
    // revalidation sends only the conditional header, which
    // is the path this test pins.
    const status = await new Promise((resolve, reject) => {
        const u = new URL(base + '/player/app.js');
        const req = require('node:http').get(
            { host: u.hostname, port: u.port, path: u.pathname, headers: { 'If-None-Match': first.etag } },
            (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }
        );
        req.on('error', reject);
    });
    assert.equal(status, 304, 'an unchanged bundle revalidates to 304, got ' + status);
});
