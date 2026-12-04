// Email notification paths, through the real nodemailer transport
// and a local SMTP sink (helpers/smtp-sink.js). Covers: the owner's
// Server Email test, a host's test-email button, the suggestion and
// comment notices, and a clean error when SMTP is down.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const { startServer } = require('./helpers/server.js');
const { startSmtpSink } = require('./helpers/smtp-sink.js');

let srv, sink, ownerToken;
const OWNER_MAIL = 'owner@example.test';
const HOST_MAIL = 'host@example.test';
const toIs = (addr) => (m) => m.to.includes(addr);

test.before(async () => {
    sink = await startSmtpSink();
    srv = await startServer();
    ownerToken = await srv.login();
    // Owner sets up server SMTP through the API, as in Settings > Server Email.
    const r = await srv.request('POST', '/api/admin/server-email', {
        enabled: true, smtpHost: '127.0.0.1', smtpPort: sink.port, smtpSecure: false,
        smtpUser: 'mailer', smtpPass: 'mail-pass', fromAddress: 'karaoke@example.test'
    }, { token: ownerToken });
    assert.strictEqual(r.status, 200, r.text);
    const n = await srv.request('POST', '/api/admin/email-settings', { notifyEmail: OWNER_MAIL }, { token: ownerToken });
    assert.strictEqual(n.status, 200, n.text);
});
test.after(async () => {
    if (srv) await srv.stop();
    if (sink) await sink.close();
});

test('installed nodemailer is 10.x or newer (audit fix, plan 1.3)', () => {
    const v = require('nodemailer/package.json').version;
    assert.ok(Number(v.split('.')[0]) >= 10, 'nodemailer ' + v);
});

test('owner Server Email test sends through SMTP with auth', async () => {
    const r = await srv.request('POST', '/api/admin/server-email/test', {}, { token: ownerToken });
    assert.strictEqual(r.status, 200, r.text);
    const m = await sink.waitForMessage(toIs(OWNER_MAIL));
    assert.strictEqual(m.from, 'karaoke@example.test');
    assert.deepStrictEqual(m.auth, { user: 'mailer', pass: 'mail-pass' });
    assert.match(m.data, /You have a new test message/);
});

test('host test-email button sends to the host address', async () => {
    const c = await srv.request('POST', '/api/admin/hosts', { username: 'mailhost', password: 'host-pass-1' }, { token: ownerToken });
    assert.strictEqual(c.status, 200, c.text);
    const hostToken = await srv.login('mailhost', 'host-pass-1');
    const s = await srv.request('POST', '/api/admin/email-settings', { notifyEmail: HOST_MAIL }, { token: hostToken });
    assert.strictEqual(s.status, 200);
    const r = await srv.request('POST', '/api/admin/email-settings/test', {}, { token: hostToken });
    assert.strictEqual(r.status, 200, r.text);
    const m = await sink.waitForMessage(toIs(HOST_MAIL));
    assert.match(m.data, /You have a new test message/);
});

test('a singer song suggestion notifies the host', async () => {
    const r = await srv.request('POST', '/api/suggestions', { name: 'Sam', artist: 'ABBA', title: 'Waterloo' });
    assert.strictEqual(r.status, 200, r.text);
    const m = await sink.waitForMessage(x => x.to.includes(OWNER_MAIL) && /new song suggestion/.test(x.data));
    // Details stay in the dashboard, not in the email.
    assert.doesNotMatch(m.data, /Waterloo/);
});

test('a singer comment notifies the host', async () => {
    const r = await srv.request('POST', '/api/comments', { name: 'Sam', text: 'Great night!' });
    assert.strictEqual(r.status, 200, r.text);
    const m = await sink.waitForMessage(x => x.to.includes(OWNER_MAIL) && /new comment/.test(x.data));
    assert.doesNotMatch(m.data, /Great night/);
});

test('SMTP down: test-email returns an error and the server keeps running', async () => {
    // A port with nothing listening on it.
    const dead = await new Promise((resolve) => {
        const s = net.createServer();
        s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
    });
    const u = await srv.request('POST', '/api/admin/server-email', { smtpPort: dead }, { token: ownerToken });
    assert.strictEqual(u.status, 200);
    const c = await srv.request('POST', '/api/admin/hosts', { username: 'deadmail', password: 'host-pass-2' }, { token: ownerToken });
    assert.strictEqual(c.status, 200, c.text);
    const t = await srv.login('deadmail', 'host-pass-2');
    await srv.request('POST', '/api/admin/email-settings', { notifyEmail: 'dead@example.test' }, { token: t });
    const r = await srv.request('POST', '/api/admin/email-settings/test', {}, { token: t });
    assert.strictEqual(r.status, 400);
    assert.ok(r.json && r.json.error);
    const alive = await srv.request('GET', '/api/config');
    assert.strictEqual(alive.status, 200);
});
