// Consolidation Phase 4 (Dec 14, 2026): sign-in alignment
// (audit A11, Bruce's decision 7). The Creator adopts the
// main system's sign-in model: POST /api/login validates
// the submitted credentials against the main karaoke server
// (POST /api/auth over the registration bridge channel),
// and only an OWNER account there signs in. The main
// server's verdict is final while it is reachable (fail
// closed — the standalone password does NOT bypass it).
// Only when the main server cannot be reached at all does
// the standalone CREATOR_OWNER_* check run, as a break-glass
// so the owner is never locked out of the Creator by a
// main-server outage. The Creator keeps its own session
// cookie mechanics either way; these tests pin the policy
// against a stub main server.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { createCreatorServer } = require('../creator-service/server.js');
const { KaraokeBridge } = require('../creator-service/lib/bridge.js');

function listen(server) {
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

// A stub main karaoke server: boss/karaoke-pw is the owner,
// host/host-pw a non-owner account, everything else refused.
function stubMainServer() {
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
            if (req.url === '/api/auth') {
                const b = JSON.parse(body || '{}');
                if (b.username === 'boss' && b.password === 'karaoke-pw') {
                    return json(200, { success: true, token: 'tok', account: { id: 'a1', username: 'boss', role: 'owner' } });
                }
                if (b.username === 'host' && b.password === 'host-pw') {
                    return json(200, { success: true, token: 'tok', account: { id: 'a2', username: 'host', role: 'host' } });
                }
                return json(401, { error: 'Invalid username or password' });
            }
            return json(404, { error: 'not found' });
        });
    });
    return server;
}

async function startCreator(t, overrides) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-auth-'));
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
        karaokeBase: 'http://127.0.0.1:1', // dead: unreachable unless a test points it at the stub
        karaokeUsername: '',
        karaokePassword: '',
        bridgeConfigured: false
    }, overrides || {});
    const { server } = createCreatorServer(config);
    const port = await listen(server);
    t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    return 'http://127.0.0.1:' + port;
}

async function login(base, username, password) {
    const res = await fetch(base + '/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password })
    });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json, cookie: res.headers.get('set-cookie') };
}

test('auth alignment: the main server owner account signs in to the Creator', async (t) => {
    const stub = stubMainServer();
    const stubPort = await listen(stub);
    t.after(() => stub.close());
    const base = await startCreator(t, { karaokeBase: 'http://127.0.0.1:' + stubPort });
    const r = await login(base, 'boss', 'karaoke-pw');
    assert.equal(r.status, 200);
    assert.equal(r.json.via, 'main-server');
    assert.equal(r.json.username, 'boss');
    assert.ok(r.cookie && r.cookie.includes('creator_session='), 'the Creator issues its own session cookie');
    const session = await fetch(base + '/api/jobs', { headers: { Cookie: r.cookie.split(';')[0] } });
    assert.equal(session.status, 200, 'the issued session authenticates the owner surface');
    const anon = await fetch(base + '/api/jobs');
    assert.equal(anon.status, 401, 'without the session the surface stays closed');
});

test('auth alignment: a reachable main server is final — wrong creds and the standalone password both fail', async (t) => {
    const stub = stubMainServer();
    const stubPort = await listen(stub);
    t.after(() => stub.close());
    const base = await startCreator(t, { karaokeBase: 'http://127.0.0.1:' + stubPort });
    assert.equal((await login(base, 'boss', 'wrong-pw')).status, 401, 'wrong main-server password refused');
    assert.equal((await login(base, 'owner', 'creator-pw')).status, 401,
        'the standalone CREATOR_OWNER credentials do NOT bypass a reachable main server');
    assert.equal((await login(base, 'host', 'host-pw')).status, 401,
        'a valid non-owner account does not sign in: the Creator is owner-only');
});

test('auth alignment: main server unreachable — the standalone password is the break-glass, and only it', async (t) => {
    const base = await startCreator(t, {}); // karaokeBase is a dead port
    const ok = await login(base, 'owner', 'creator-pw');
    assert.equal(ok.status, 200, 'the owner is not locked out by a main-server outage');
    assert.equal(ok.json.via, 'break-glass');
    assert.equal((await login(base, 'owner', 'nope')).status, 401, 'a wrong standalone password still fails');
    assert.equal((await login(base, 'boss', 'karaoke-pw')).status, 401,
        'main-server credentials alone do not sign in while it is unreachable (nothing to validate them against)');
});

test('auth alignment: the bridge validator classifies ok / rejected / unreachable', async (t) => {
    const stub = stubMainServer();
    const stubPort = await listen(stub);
    t.after(() => stub.close());
    const bridge = new KaraokeBridge({ base: 'http://127.0.0.1:' + stubPort, username: '', password: '' });
    assert.equal((await bridge.validateCredentials('boss', 'karaoke-pw')).status, 'ok');
    assert.equal((await bridge.validateCredentials('boss', 'bad')).status, 'rejected');
    assert.equal((await bridge.validateCredentials('host', 'host-pw')).status, 'rejected', 'non-owner is a rejection, not a sign-in');
    const dead = new KaraokeBridge({ base: 'http://127.0.0.1:1', username: '', password: '' });
    assert.equal((await dead.validateCredentials('boss', 'karaoke-pw')).status, 'unreachable');
    const none = new KaraokeBridge({ base: '', username: '', password: '' });
    assert.equal((await none.validateCredentials('boss', 'karaoke-pw')).status, 'unreachable');
});
