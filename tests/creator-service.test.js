// Standalone Karaoke Creator service (Creator rebuild step 2):
// the service that replaced the dashboard Creator. Pins the
// fail-closed owner login, the session flow, the job store's
// HTTP surface, and the registration bridge against a fake
// karaoke server (auth -> venues -> per-track upsert + songbook
// append, with the Bearer token the bridge logged in with).
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createCreatorServer } = require('../creator-service/server.js');
const { JobStore } = require('../creator-service/lib/jobs.js');
const { KaraokeBridge } = require('../creator-service/lib/bridge.js');
const { loadConfig } = require('../creator-service/lib/env.js');

function listen(server) {
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function fakeKaraoke(venues) {
    const calls = [];
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
            calls.push({ method: req.method, url: req.url, auth: req.headers.authorization || null, body: body ? JSON.parse(body) : null });
            if (req.url === '/api/auth') {
                const b = JSON.parse(body || '{}');
                if (b.username === 'boss' && b.password === 'karaoke-pw') return json(200, { success: true, token: 'tok-123', account: { id: 'a1', username: 'boss', role: 'owner' } });
                return json(401, { error: 'Invalid username or password' });
            }
            if (req.headers.authorization !== 'Bearer tok-123') return json(401, { error: 'Admin login required' });
            if (req.url === '/api/venues') return json(200, venues);
            if (/^\/api\/admin\/venues\/[^/]+\/player-backup-track$/.test(req.url)) return json(200, { success: true, created: true });
            if (/^\/api\/admin\/venues\/[^/]+\/songbook\/append$/.test(req.url)) return json(200, { success: true, added: true });
            return json(404, { error: 'not found' });
        });
    });
    return { server, calls };
}

async function startCreator(t, configOverrides) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-svc-'));
    const config = Object.assign({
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
    }, configOverrides || {});
    const { server } = createCreatorServer(config);
    const port = await listen(server);
    t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    return { base: 'http://127.0.0.1:' + port, config };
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

async function login(base, username, password) {
    // Default: the standalone owner credentials, which sign
    // in through the break-glass path whenever the karaoke
    // server is unreachable (the default test config points
    // karaokeBase at a dead port). A test whose karaoke
    // server IS reachable passes the main-server owner
    // credentials instead: since the Phase 4 sign-in
    // alignment, a reachable main server's verdict is final.
    const r = await call(base, 'POST', '/api/login', {
        username: username || 'owner',
        password: password || 'creator-pw'
    });
    assert.equal(r.status, 200);
    return r.cookie.split(';')[0];
}

test('creator service: health is open, everything else needs the owner login', async (t) => {
    const { base } = await startCreator(t);
    const health = await call(base, 'GET', '/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.service, 'karaoke-creator');
    assert.equal(health.json.ownerConfigured, true);
    const jobs = await call(base, 'GET', '/api/jobs');
    assert.equal(jobs.status, 401);
});

test('creator service: login fails closed when the owner password is not configured', async (t) => {
    const { base } = await startCreator(t, { ownerConfigured: false, ownerPassword: '' });
    const r = await call(base, 'POST', '/api/login', { username: 'owner', password: 'anything' });
    assert.equal(r.status, 401);
    assert.match(r.json.error, /not configured/);
});

test('creator service: wrong password is refused, right password opens the job surface', async (t) => {
    const { base } = await startCreator(t);
    const bad = await call(base, 'POST', '/api/login', { username: 'owner', password: 'nope' });
    assert.equal(bad.status, 401);
    const cookie = await login(base);
    const created = await call(base, 'POST', '/api/jobs', { mode: 2, artist: 'A', title: 'T' }, cookie);
    assert.equal(created.status, 201);
    assert.equal(created.json.job.mode, 2);
    const list = await call(base, 'GET', '/api/jobs', undefined, cookie);
    assert.equal(list.json.jobs.length, 1);
    const got = await call(base, 'GET', '/api/jobs/' + created.json.job.id, undefined, cookie);
    assert.equal(got.json.job.title, 'T');
    const del = await call(base, 'DELETE', '/api/jobs/' + created.json.job.id, undefined, cookie);
    assert.equal(del.status, 200);
    const gone = await call(base, 'GET', '/api/jobs/' + created.json.job.id, undefined, cookie);
    assert.equal(gone.status, 404);
});

test('creator bridge: registerPackage logs in, upserts the track and appends the songbook entry', async (t) => {
    const fake = fakeKaraoke([{ id: 'v1', name: 'Village Idiot' }]);
    const port = await listen(fake.server);
    t.after(() => fake.server.close());
    const bridge = new KaraokeBridge({ base: 'http://127.0.0.1:' + port, username: 'boss', password: 'karaoke-pw' });
    const out = await bridge.registerPackage({ track: { id: 'local:x', artist: 'A', title: 'T' }, artist: 'A', title: 'T' });
    assert.equal(out.venueId, 'v1');
    const urls = fake.calls.map(c => c.method + ' ' + c.url);
    assert.deepEqual(urls, [
        'POST /api/auth',
        'GET /api/venues',
        'POST /api/admin/venues/v1/player-backup-track',
        'POST /api/admin/venues/v1/songbook/append'
    ]);
    assert.equal(fake.calls[2].auth, 'Bearer tok-123');
    assert.equal(fake.calls[2].body.track.id, 'local:x');
});

test('creator bridge: several venues and no preference is an honest error, never a guess', async (t) => {
    const fake = fakeKaraoke([{ id: 'v1', name: 'One' }, { id: 'v2', name: 'Two' }]);
    const port = await listen(fake.server);
    t.after(() => fake.server.close());
    const bridge = new KaraokeBridge({ base: 'http://127.0.0.1:' + port, username: 'boss', password: 'karaoke-pw' });
    await assert.rejects(() => bridge.resolveVenueId(''), /2 venues/);
    assert.equal(await bridge.resolveVenueId('v2'), 'v2');
});

test('creator service: bridge status reports the karaoke install it can reach', async (t) => {
    const fake = fakeKaraoke([{ id: 'v1', name: 'Village Idiot' }]);
    const port = await listen(fake.server);
    t.after(() => fake.server.close());
    const { base } = await startCreator(t, {
        karaokeBase: 'http://127.0.0.1:' + port,
        karaokeUsername: 'boss',
        karaokePassword: 'karaoke-pw',
        bridgeConfigured: true
    });
    const cookie = await login(base, 'boss', 'karaoke-pw');
    const s = await call(base, 'GET', '/api/bridge/status', undefined, cookie);
    assert.equal(s.json.ok, true);
    assert.deepEqual(s.json.venues, [{ id: 'v1', name: 'Village Idiot' }]);
});

test('creator env: placeholders and blanks do not count as configured', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-env-'));
    fs.writeFileSync(path.join(dir, '.env'), 'CREATOR_OWNER_PASSWORD=change-me\nKARAOKE_OWNER_USERNAME=boss\nKARAOKE_OWNER_PASSWORD=\n');
    const prev = process.env.CREATOR_ENV_FILE;
    process.env.CREATOR_ENV_FILE = path.join(dir, '.env');
    try {
        const cfg = loadConfig(dir);
        assert.equal(cfg.ownerConfigured, false);
        assert.equal(cfg.bridgeConfigured, false);
    } finally {
        if (prev === undefined) delete process.env.CREATOR_ENV_FILE; else process.env.CREATOR_ENV_FILE = prev;
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('boot reconciles a stage left running by a previous service life', () => {
    // The Dec 9, 2026 OOM: the kernel killed the unit mid-align
    // and the job's stage stayed { running: true } forever,
    // wedging the job. Booting the service must clear it.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-reconcile-'));
    try {
        const jobsDir = path.join(dir, 'data', 'jobs');
        const seed = new JobStore(jobsDir);
        const stale = seed.create({ mode: 2, title: 'Waving Through A Window' });
        stale.stage = { name: 'align', running: true, error: null, log: ['align: preparing the audio'], progress: null, startedAt: '2026-12-10T04:53:11.344Z' };
        seed.save(stale);
        const done = seed.create({ mode: 1, title: 'Finished Job' });
        done.stage = { name: 'align', running: false, error: null, log: ['aligner placed 10 words'], progress: { done: 2, total: 2 } };
        seed.save(done);

        createCreatorServer({
            envFile: path.join(dir, '.env'),
            port: 0,
            bind: '127.0.0.1',
            dataDir: path.join(dir, 'data'),
            jobsDir,
            assetsDir: path.join(dir, 'data', 'assets'),
            ownerUsername: 'owner',
            ownerPassword: 'creator-pw',
            ownerConfigured: true,
            karaokeBase: 'http://127.0.0.1:1',
            karaokeUsername: '',
            karaokePassword: '',
            bridgeConfigured: false
        });

        const after = new JobStore(jobsDir);
        const cleared = after.get(stale.id);
        assert.equal(cleared.stage.running, false, 'the stale stage no longer reads running');
        assert.equal(cleared.stage.error, 'interrupted');
        assert.equal(cleared.stage.log[0], 'align: preparing the audio', 'the original log survives');
        assert.match(cleared.stage.log[cleared.stage.log.length - 1], /restarted while this stage was running; marked interrupted/);
        const untouched = after.get(done.id);
        assert.deepEqual(untouched.stage, done.stage, 'a finished stage is left exactly as it was');
        assert.equal(after.reconcileInterruptedStages(), 0, 'a second sweep finds nothing left to clear');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('bridge: KARAOKE_VENUE_ID is loaded from config and placeholder bridge password stays unconfigured', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-venue-'));
    try {
        fs.writeFileSync(path.join(dir, '.env'), [
            'CREATOR_OWNER_PASSWORD=secret',
            'KARAOKE_OWNER_USERNAME=owner',
            'KARAOKE_OWNER_PASSWORD=change-me',
            'KARAOKE_VENUE_ID=venue-42'
        ].join('\n'));
        const cfg = loadConfig(dir);
        assert.equal(cfg.karaokeVenueId, 'venue-42');
        assert.equal(cfg.bridgeConfigured, false, 'placeholder bridge password does not count as configured');
        const { bridge } = createCreatorServer(cfg);
        assert.equal(bridge.configured(), false, 'bridge does not attempt login with placeholder password');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('creator service: login throttles after repeated failures (review 3.3)', async (t) => {
    const { base } = await startCreator(t);
    for (let i = 0; i < 10; i++) {
        const r = await call(base, 'POST', '/api/login', { username: 'owner', password: 'wrong-' + i });
        assert.equal(r.status, 401, 'failure ' + (i + 1) + ' is a plain 401');
    }
    const throttled = await call(base, 'POST', '/api/login', { username: 'owner', password: 'creator-pw' });
    assert.equal(throttled.status, 429, 'even the right password is throttled inside the window');
});

test('creator service: session cookie is Secure when the request arrived over https (review 3.3)', async (t) => {
    const { base } = await startCreator(t);
    const res = await fetch(base + '/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'https' },
        body: JSON.stringify({ username: 'owner', password: 'creator-pw' })
    });
    assert.equal(res.status, 200);
    const cookie = res.headers.get('set-cookie') || '';
    assert.ok(cookie.includes('; Secure'), 'cookie carries Secure behind the https proxy: ' + cookie);
    const plain = await call(base, 'POST', '/api/login', { username: 'owner', password: 'creator-pw' });
    assert.ok(!(plain.cookie || '').includes('; Secure'), 'plain http login stays usable without Secure');
});
