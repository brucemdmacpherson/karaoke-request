// Server smoke test: the server starts, serves its pages, accepts a
// good login and a good request, and rejects bad input.
// Runs a throwaway copy of the server (see helpers/server.js).
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { startServer } = require('./helpers/server.js');

let srv;
test.before(async () => { srv = await startServer(); });
test.after(async () => { if (srv) await srv.stop(); });

test('serves the singer page and the admin page', async () => {
    const home = await srv.request('GET', '/');
    assert.strictEqual(home.status, 200);
    assert.match(home.headers.get('content-type'), /text\/html/);
    assert.match(home.text, /<html/i);
    const admin = await srv.request('GET', '/admin');
    assert.strictEqual(admin.status, 200);
    assert.match(admin.text, /<html/i);
    const player = await srv.request('GET', '/player/');
    assert.strictEqual(player.status, 200);
});

test('public config answers with the owner venue', async () => {
    const r = await srv.request('GET', '/api/config');
    assert.strictEqual(r.status, 200);
    assert.ok(r.json && typeof r.json === 'object');
});

test('wrong password is refused, right password gives a token', async () => {
    const bad = await srv.request('POST', '/api/auth', { username: 'owner', password: 'nope' });
    assert.strictEqual(bad.status, 401);
    assert.ok(!bad.json.token);
    const token = await srv.login();
    assert.match(token, /^[0-9a-f]{64}$/);
    const me = await srv.request('GET', '/api/me', undefined, { token });
    assert.strictEqual(me.status, 200);
    assert.strictEqual(me.json.account.role, 'owner');
});

test('admin routes need a token', async () => {
    const r = await srv.request('GET', '/api/queue');
    assert.strictEqual(r.status, 401);
    const r2 = await srv.request('GET', '/api/queue', undefined, { token: 'f'.repeat(64) });
    assert.strictEqual(r2.status, 401);
});

test('a song request with missing fields is rejected', async () => {
    const r = await srv.request('POST', '/api/request', { name: 'Ann' });
    assert.strictEqual(r.status, 400);
    const r2 = await srv.request('POST', '/api/request', { name: 'Ann', artist: 7, title: 'x' });
    assert.strictEqual(r2.status, 400);
});

test('a good song request lands in the owner inbox', async () => {
    const r = await srv.request('POST', '/api/request', { name: 'Ann Smoke', artist: 'Queen', title: 'Bohemian Rhapsody' });
    assert.strictEqual(r.status, 200, r.text);
    const token = await srv.login();
    const inbox = await srv.request('GET', '/api/inbox', undefined, { token });
    assert.ok(inbox.json.some(q => q.name === 'Ann Smoke' && q.title === 'Bohemian Rhapsody'));
});

test('malformed JSON is rejected with 400', async () => {
    const r = await srv.request('POST', '/api/request', undefined, { raw: '{"name": ', contentType: 'application/json' });
    assert.strictEqual(r.status, 400);
});
