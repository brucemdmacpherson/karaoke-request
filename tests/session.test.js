// Admin session timeout (cleanup plan 3.1, finding M3).
// The server runs with a short idle timeout (KARAOKE_ADMIN_IDLE_MS,
// a test-only setting) so a test can watch a token expire. The real
// default is the ADMIN_IDLE_TIMEOUT_MS constant in server.js.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { startServer, ROOT } = require('./helpers/server.js');

const IDLE_MS = 1500;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let srv, venueId;

test.before(async () => {
    srv = await startServer({ env: { KARAOKE_ADMIN_IDLE_MS: String(IDLE_MS) } });
    const t = await srv.login();
    const v = await srv.request('GET', '/api/venues', undefined, { token: t });
    venueId = v.json[0].id;
});
test.after(async () => { if (srv) await srv.stop(); });

test('the default idle timeout is a named constant between 8 and 12 hours', () => {
    const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    const m = src.match(/const ADMIN_IDLE_TIMEOUT_MS = ([\d\s*]+);/);
    assert.ok(m, 'ADMIN_IDLE_TIMEOUT_MS constant not found');
    const ms = m[1].split('*').reduce((a, b) => a * Number(b.trim()), 1);
    assert.ok(ms >= 8 * 3600e3 && ms <= 12 * 3600e3, 'timeout is ' + ms / 3600e3 + ' h');
});

test('an idle token stops working after the timeout', async () => {
    const token = await srv.login();
    assert.strictEqual((await srv.request('GET', '/api/me', undefined, { token })).status, 200);
    await sleep(IDLE_MS + 700);
    const r = await srv.request('GET', '/api/me', undefined, { token });
    assert.strictEqual(r.status, 401);
    assert.match(r.json.error, /timed out/);
    // Stays dead, and a fresh login works.
    assert.strictEqual((await srv.request('GET', '/api/queue', undefined, { token })).status, 401);
    const fresh = await srv.login();
    assert.strictEqual((await srv.request('GET', '/api/me', undefined, { token: fresh })).status, 200);
});

test('dashboard polling keeps the token alive past the timeout', async () => {
    const token = await srv.login();
    const end = Date.now() + IDLE_MS * 3;
    while (Date.now() < end) {
        const r = await srv.request('GET', '/api/inbox', undefined, { token });
        assert.strictEqual(r.status, 200);
        await sleep(IDLE_MS / 4);
    }
    assert.strictEqual((await srv.request('GET', '/api/me', undefined, { token })).status, 200);
});

test('browser player sync with the dashboard token keeps it alive', async () => {
    // The player tab uses the same admin token (handed over by the
    // dashboard), and syncs on its own while the dashboard sits idle.
    const token = await srv.login();
    const end = Date.now() + IDLE_MS * 3;
    while (Date.now() < end) {
        const s = await srv.request('POST', '/api/admin/venues/' + venueId + '/player-sync', { queue: [], nowPlaying: null }, { token });
        assert.strictEqual(s.status, 200, s.text);
        const i = await srv.request('GET', '/api/admin/venues/' + venueId + '/player-inbox', undefined, { token });
        assert.strictEqual(i.status, 200, i.text);
        await sleep(IDLE_MS / 4);
    }
    // Back on the dashboard after the show: still logged in.
    assert.strictEqual((await srv.request('GET', '/api/me', undefined, { token })).status, 200);
});

test('a password change ends the other sessions, keeps this one', async () => {
    const a = await srv.login();
    const b = await srv.login();
    const r = await srv.request('POST', '/api/admin/change-password', { currentPassword: 'owner-test-pass', newPassword: 'owner-new-pass' }, { token: a });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual((await srv.request('GET', '/api/me', undefined, { token: a })).status, 200);
    assert.strictEqual((await srv.request('GET', '/api/me', undefined, { token: b })).status, 401);
    // Put it back for the other tests.
    const back = await srv.request('POST', '/api/admin/change-password', { currentPassword: 'owner-new-pass', newPassword: 'owner-test-pass' }, { token: a });
    assert.strictEqual(back.status, 200);
});

test('a password reset by the owner ends all of that host\'s sessions', async () => {
    const owner = await srv.login();
    const c = await srv.request('POST', '/api/admin/hosts', { username: 'resethost', password: 'host-pass-1' }, { token: owner });
    assert.strictEqual(c.status, 200, c.text);
    const h = await srv.login('resethost', 'host-pass-1');
    const r = await srv.request('POST', '/api/admin/hosts/' + c.json.account.id + '/reset-password', { password: 'host-pass-2' }, { token: owner });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual((await srv.request('GET', '/api/me', undefined, { token: h })).status, 401);
    await srv.login('resethost', 'host-pass-2');
});

test('logout ends the session', async () => {
    const t = await srv.login();
    assert.strictEqual((await srv.request('POST', '/api/logout', {}, { token: t })).status, 200);
    assert.strictEqual((await srv.request('GET', '/api/me', undefined, { token: t })).status, 401);
});
