// Generic error responses (cleanup plan 1.6, finding M6).
// Bad input gets a short 4xx; unexpected errors get a generic 500.
// No parser text, stack, or JavaScript error text reaches the client,
// and the real error is logged on the server.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { startServer } = require('./helpers/server.js');

let srv, token;
test.before(async () => { srv = await startServer(); token = await srv.login(); });
test.after(async () => { if (srv) await srv.stop(); });

// Text that would mean an internal message leaked.
const LEAK = /Cannot read|undefined|is not a function|JSON|Unexpected|token|charset|entity|position|\.js:\d|at [A-Za-z.]+ \(/i;
function noLeak(r) {
    assert.ok(r.json && typeof r.json.error === 'string', 'JSON error body: ' + r.text);
    assert.doesNotMatch(r.json.error, LEAK, 'leaked: ' + r.json.error);
}

test('malformed JSON gets a generic 400', async () => {
    const r = await srv.request('POST', '/api/request', undefined, { raw: '{"name": ', contentType: 'application/json' });
    assert.strictEqual(r.status, 400);
    assert.strictEqual(r.json.error, 'Bad request.');
    noLeak(r);
});

test('a JSON string instead of an object gets a generic 400', async () => {
    const r = await srv.request('POST', '/api/request', undefined, { raw: '"hi"', contentType: 'application/json' });
    assert.strictEqual(r.status, 400);
    assert.strictEqual(r.json.error, 'Bad request.');
});

test('an unsupported charset gets a generic 400', async () => {
    const r = await srv.request('POST', '/api/request', undefined, { raw: '{}', contentType: 'application/json; charset=klingon' });
    assert.strictEqual(r.status, 400);
    assert.strictEqual(r.json.error, 'Bad request.');
});

test('a body over the 2 MB limit gets 413 with no parser text', async () => {
    const raw = JSON.stringify({ x: 'a'.repeat(3 * 1024 * 1024) });
    const r = await srv.request('POST', '/api/request', undefined, { raw, contentType: 'application/json' });
    assert.strictEqual(r.status, 413);
    noLeak(r);
});

test('POST with no body is handled by the route, not a TypeError', async () => {
    const vote = await srv.request('POST', '/api/polls/vote');
    assert.ok(vote.status >= 400 && vote.status < 500, String(vote.status));
    noLeak(vote);
    const auth = await srv.request('POST', '/api/auth');
    assert.strictEqual(auth.status, 401);
    noLeak(auth);
    const plain = await srv.request('POST', '/api/auth', undefined, { raw: 'hello', contentType: 'text/plain' });
    assert.strictEqual(plain.status, 401);
    const hosts = await srv.request('POST', '/api/admin/hosts', undefined, { token });
    assert.strictEqual(hosts.status, 400);
    assert.match(hosts.json.error, /Username must be/);
});

test('an unexpected server error gets a generic 500 and is logged', async () => {
    // A repeated ?q= arrives as an array and the song search throws.
    const r = await srv.request('GET', '/api/songs?q=abc&q=def');
    assert.strictEqual(r.status, 500);
    assert.strictEqual(r.json.error, 'Something went wrong on the server. Please try again.');
    noLeak(r);
    assert.match(srv.log(), /Error on GET \/api\/songs/);
});

test('user-facing upload messages still come through', async () => {
    const fd = new FormData();
    fd.append('name', 'Logo Test');
    fd.append('logo', new Blob(['not an image'], { type: 'text/html' }), 'evil.html');
    const res = await fetch(srv.base + '/api/venues', { method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: fd });
    assert.strictEqual(res.status, 400);
    const body = await res.json();
    assert.strictEqual(body.error, 'Logo must be a PNG, JPG, GIF, or WebP image');
});

test('an over-size logo gets a plain message', async () => {
    const fd = new FormData();
    fd.append('name', 'Big Logo');
    fd.append('logo', new Blob([new Uint8Array(6 * 1024 * 1024)], { type: 'image/png' }), 'big.png');
    const res = await fetch(srv.base + '/api/venues', { method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: fd });
    assert.strictEqual(res.status, 400);
    assert.strictEqual((await res.json()).error, 'The file is too large.');
});
