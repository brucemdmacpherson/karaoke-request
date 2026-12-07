// Owner password fail-closed: the server must never create the
// owner account from a hardcoded fallback password.
//
// - Env password set (OWNER_PASSWORD): owner login works exactly
//   as before.
// - Legacy env password set (ADMIN_PASSWORD only): owner login
//   still works, as before.
// - Env password unset (username given, both password variables
//   empty): no owner account is created, owner login is rejected,
//   the startup log names the fix (set OWNER_PASSWORD in the
//   server .env), and the rest of the server keeps serving.
// - Source guard: server.js carries no fallback expression that
//   substitutes a default value for the env owner password.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { startServer, ROOT } = require('./helpers/server.js');

test('env password set: owner login works as before', async (t) => {
    const srv = await startServer();
    t.after(() => srv.stop());
    const token = await srv.login('owner', 'owner-test-pass');
    assert.ok(token, 'expected a login token');
    const me = await srv.request('GET', '/api/me', undefined, { token });
    assert.strictEqual(me.status, 200, me.text);
    assert.strictEqual(me.json.account.role, 'owner');
    const bad = await srv.request('POST', '/api/auth', { username: 'owner', password: 'not-the-password' });
    assert.strictEqual(bad.status, 401, bad.text);
});

test('legacy ADMIN_PASSWORD only: owner login still works', async (t) => {
    // setupComplete: false because the helper's own setup login uses
    // the OWNER_PASSWORD default, which this case deliberately unsets.
    const srv = await startServer({
        setupComplete: false,
        env: { OWNER_PASSWORD: '', ADMIN_PASSWORD: 'legacy-env-pass' }
    });
    t.after(() => srv.stop());
    const token = await srv.login('owner', 'legacy-env-pass');
    assert.ok(token, 'expected a login token via ADMIN_PASSWORD');
});

test('env password unset: login rejected, no owner created, server stays up, log names the fix', async (t) => {
    const srv = await startServer({
        setupComplete: false,
        env: { OWNER_PASSWORD: '', ADMIN_PASSWORD: '' }
    });
    t.after(() => srv.stop());

    // The rest of the site keeps serving.
    const status = await srv.request('GET', '/api/setup-status');
    assert.strictEqual(status.status, 200, status.text);
    assert.strictEqual(status.json.ownerExists, false);
    // The root page redirects to the setup wizard while no owner
    // exists (its normal no-owner behavior), and the wizard serves.
    const home = await srv.request('GET', '/');
    assert.strictEqual(home.status, 302, home.text.slice(0, 200));
    const wizard = await srv.request('GET', '/setup.html');
    assert.strictEqual(wizard.status, 200, wizard.text.slice(0, 200));

    // No owner account was persisted.
    const accountsFile = path.join(srv.dir, 'accounts.json');
    if (fs.existsSync(accountsFile)) {
        const accounts = JSON.parse(fs.readFileSync(accountsFile, 'utf8'));
        assert.ok(!accounts.some(a => a.role === 'owner'),
            'accounts.json must not contain an owner created from a fallback');
    }

    // Owner login fails closed for any attempted password. With no
    // owner in existence, the server's no-owner API gate answers
    // /api/auth with 503 before the login handler runs (401 would
    // be the handler's own rejection); either way the attempt is
    // rejected and no token is issued.
    for (const attempt of ['any-attempt-1', 'owner-test-pass', '']) {
        const r = await srv.request('POST', '/api/auth', { username: 'owner', password: attempt });
        assert.ok(r.status === 401 || r.status === 503,
            'attempt should be rejected (401 or 503), got ' + r.status + ': ' + r.text);
        assert.ok(!r.json || !r.json.token, 'no token may be issued');
    }

    // The startup log names the fix and the env variable.
    const log = srv.log();
    assert.match(log, /Owner password is not set/);
    assert.match(log, /OWNER_PASSWORD/);
    assert.match(log, /server \.env/);
    assert.match(log, /owner login is disabled/);
});

test('source guard: no fallback default for the env owner password', () => {
    const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    assert.doesNotMatch(src, /envPass\s*\|\|/, 'env owner password must not fall back to a default value');
    assert.doesNotMatch(src, /ownerPassword\s*=\s*envPass/, 'no intermediate owner password variable fed by a fallback');
    assert.doesNotMatch(src, /DEFAULT password/, 'no default-password warning path remains');
    assert.match(src, /Owner password is not set: no owner account was created and owner login is disabled\. Set OWNER_PASSWORD in the server \.env file/);
});

test('placeholder OWNER_PASSWORD (<redacted>): treated as unset, no owner created, log names the placeholder', async (t) => {
    // Regression for the Dec 7, 2026 turnitupent.us deploy: the
    // shipped .env.example carried OWNER_PASSWORD=<redacted> as its
    // example value, a verbatim copy became the live .env, and the
    // server created a public owner account whose password was the
    // literal placeholder. A placeholder must behave exactly like
    // no password at all.
    const srv = await startServer({
        setupComplete: false,
        env: { OWNER_PASSWORD: '<redacted>', ADMIN_PASSWORD: '' }
    });
    t.after(() => srv.stop());

    const status = await srv.request('GET', '/api/setup-status');
    assert.strictEqual(status.status, 200, status.text);
    assert.strictEqual(status.json.ownerExists, false);

    const accountsFile = path.join(srv.dir, 'accounts.json');
    if (fs.existsSync(accountsFile)) {
        const accounts = JSON.parse(fs.readFileSync(accountsFile, 'utf8'));
        assert.ok(!accounts.some(a => a.role === 'owner'),
            'accounts.json must not contain an owner created from a placeholder');
    }

    // Not even the placeholder itself can log in.
    const r = await srv.request('POST', '/api/auth', { username: 'admin', password: '<redacted>' });
    assert.ok(r.status === 401 || r.status === 503,
        'placeholder login should be rejected (401 or 503), got ' + r.status + ': ' + r.text);
    assert.ok(!r.json || !r.json.token, 'no token may be issued');

    const log = srv.log();
    assert.match(log, /Owner password is a placeholder/);
    assert.match(log, /no owner account was created/);
});

test('placeholder ADMIN_PASSWORD (changeme): treated as unset too', async (t) => {
    const srv = await startServer({
        setupComplete: false,
        env: { OWNER_PASSWORD: '', ADMIN_PASSWORD: 'changeme' }
    });
    t.after(() => srv.stop());
    const status = await srv.request('GET', '/api/setup-status');
    assert.strictEqual(status.status, 200, status.text);
    assert.strictEqual(status.json.ownerExists, false);
    assert.match(srv.log(), /Owner password is a placeholder/);
});

test('example env file ships no active owner password', () => {
    // The other half of the Dec 7, 2026 fix: .env.example must not
    // carry an uncommented OWNER_PASSWORD with a value, or the next
    // verbatim copy recreates the placeholder owner even with the
    // server-side guard as the only line of defense.
    const example = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
    for (const line of example.split(/\r?\n/)) {
        if (/^\s*#/.test(line)) continue;
        assert.doesNotMatch(line, /^OWNER_PASSWORD=\S/,
            '.env.example must not set an active OWNER_PASSWORD value');
    }
});
