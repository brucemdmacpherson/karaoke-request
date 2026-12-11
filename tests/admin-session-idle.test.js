// Admin tokens expire after a quiet stretch, and a password
// change drops the other sessions (roadmap S3). The idle window
// is 12 hours unless ADMIN_IDLE_MS is set. The show machine
// must leave that unset. An active dashboard keeps its token:
// every authenticated request moves the deadline.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { startServer } = require('./helpers/server.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('an idle admin token stops working, and activity keeps it', async (t) => {
    const srv = await startServer({ env: { ADMIN_IDLE_MS: '800' } });
    t.after(() => srv.stop());
    const idle = await srv.login();
    await sleep(900);
    const dead = await srv.request('GET', '/api/me', undefined, { token: idle });
    assert.strictEqual(dead.status, 401, dead.text);

    const live = await srv.login();
    await sleep(500);
    const mid = await srv.request('GET', '/api/me', undefined, { token: live });
    assert.strictEqual(mid.status, 200, mid.text);
    await sleep(500);
    const still = await srv.request('GET', '/api/me', undefined, { token: live });
    assert.strictEqual(still.status, 200, still.text);
    await sleep(900);
    const later = await srv.request('GET', '/api/me', undefined, { token: live });
    assert.strictEqual(later.status, 401, later.text);
});

test('changing the password drops the other session and keeps this one', async (t) => {
    const srv = await startServer();
    t.after(() => srv.stop());
    const other = await srv.login();
    const current = await srv.login();
    const changed = await srv.request('POST', '/api/admin/change-password', {
        currentPassword: 'owner-test-pass',
        newPassword: 'owner-test-pass-2'
    }, { token: current });
    assert.strictEqual(changed.status, 200, changed.text);
    const dropped = await srv.request('GET', '/api/me', undefined, { token: other });
    assert.strictEqual(dropped.status, 401, dropped.text);
    const kept = await srv.request('GET', '/api/me', undefined, { token: current });
    assert.strictEqual(kept.status, 200, kept.text);
});
