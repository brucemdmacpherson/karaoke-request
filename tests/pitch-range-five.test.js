// Pitch range is -5..+5 semitones in half steps (Bruce,
// Dec 8, 2026): the request-to-player pitch path itself was
// live-verified, but the singer form and the server clamps
// still stopped at +/-4, so a singer could not ask for the
// fifth semitone the player's engine already applies. The
// form selects (singer request form + dashboard Singer Mode
// add) gain the -5/+5 options, and every server clamp that
// was +/-4 (request submission, host add, queue edit) is now
// +/-5, matching the clamps the player sync and the pitch
// engine already used. Out-of-range values clamp to the
// nearest end, as before. Server tests boot a throwaway copy
// (same pattern as rotation-live-queue.test.js). Run: npm test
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
const INDEX_HTML = fs.readFileSync(path.join(ROOT, 'public', 'venueid.html'), 'utf8');
const ADMIN_HTML = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
const SERVER_JS = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');

let LIVE = null;
let serverProc = null;
let base = null;
let ownerToken = null;
let venueId = null;
let venueCode = null;

async function api(method, p, opts = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (opts.token) headers.Authorization = 'Bearer ' + opts.token;
    let res;
    try {
        res = await fetch(base + p, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
    } catch (e) { return { status: 0, data: null, error: e.message }; }
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { /* non-JSON body */ }
    return { status: res.status, data, text };
}

test.before(async () => {
    LIVE = await fsp.mkdtemp(path.join(os.tmpdir(), 'pitch-range-'));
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
    let r = await api('POST', '/api/setup/owner', { body: { username: 'owner', displayName: 'Owner', password: 'eight888' } });
    assert.equal(r.status, 200, 'owner setup: ' + JSON.stringify(r.data));
    ownerToken = r.data.token;
    r = await api('POST', '/api/setup/venue', { token: ownerToken, body: { name: 'Village Idiot' } });
    assert.equal(r.status, 200, 'venue setup: ' + JSON.stringify(r.data));
    venueId = r.data.venue.id;
    venueCode = r.data.venue.code;
    r = await api('POST', '/api/setup/complete', { token: ownerToken, body: {} });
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

async function requestPitch(pitch, tag) {
    const r = await api('POST', '/api/request', {
        body: { venueId, code: venueCode, name: 'Pitch ' + tag, initials: 'PT', singers: 1, pitch, artist: 'Artist ' + tag, title: 'Song ' + tag }
    });
    assert.equal(r.status, 200, 'request: ' + JSON.stringify(r.data));
    const inbox = await api('GET', '/api/inbox', { token: ownerToken });
    assert.equal(inbox.status, 200);
    const item = (inbox.data || []).find(i => i.title === 'Song ' + tag);
    assert.ok(item, 'the request parked in the inbox');
    return item;
}

test('a +5 request is stored as +5, not clamped to +4', async () => {
    const item = await requestPitch('+5', 'Plus5');
    assert.equal(item.pitch, '+5');
});

test('a -5 request is stored as -5', async () => {
    const item = await requestPitch('-5', 'Minus5');
    assert.equal(item.pitch, '-5');
});

test('out-of-range requests clamp to the nearest end of -5..+5', async () => {
    assert.equal((await requestPitch('+9', 'Plus9')).pitch, '+5');
    assert.equal((await requestPitch('-9', 'Minus9')).pitch, '-5');
});

test('both pitch selects offer the full -5..+5 half-step range', () => {
    for (const [name, html] of [['request form', INDEX_HTML], ['dashboard Singer Mode', ADMIN_HTML]]) {
        assert.ok(html.includes('<option value="-5">-5</option>'), name + ' offers -5');
        assert.ok(html.includes('<option value="+5">+5</option>'), name + ' offers +5');
    }
});

test('no +/-4 pitch clamp remains in the server', () => {
    assert.ok(!/Math\.max\(-4, Math\.min\(4, parseInt\(pitch/.test(SERVER_JS), 'no max(-4, min(4)) pitch clamp');
    assert.ok(!/Math\.min\(4, Math\.max\(-4, parseInt\(pitch/.test(SERVER_JS), 'no min(4, max(-4)) pitch clamp');
});
