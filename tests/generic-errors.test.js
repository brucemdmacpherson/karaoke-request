// Client errors must not echo internal messages (roadmap S6).
// A vote with no JSON body used to answer 400 with
// "Cannot read properties of undefined (reading 'venueId')".
// The real error stays in the server log.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { startServer } = require('./helpers/server.js');

test('a vote with no body does not leak an internal message', async (t) => {
    const srv = await startServer();
    t.after(() => srv.stop());
    const r = await srv.request('POST', '/api/polls/vote', undefined, { raw: '', contentType: '' });
    assert.notStrictEqual(r.status, 500, r.text);
    assert.ok(!/Cannot read properties/.test(r.text), r.text);
    assert.ok(!/venueId/.test(r.text), r.text);
});

test('malformed JSON gets a fixed message', async (t) => {
    const srv = await startServer();
    t.after(() => srv.stop());
    const r = await srv.request('POST', '/api/polls/vote', undefined, {
        raw: '{',
        contentType: 'application/json'
    });
    assert.strictEqual(r.status, 400, r.text);
    assert.strictEqual(r.json.error, 'Could not read that request.');
    assert.ok(!/Expected|JSON|position/i.test(r.json.error));
});

test('an import with no body is a plain refusal', async (t) => {
    const srv = await startServer();
    t.after(() => srv.stop());
    const token = await srv.login();
    const r = await srv.request('POST', '/api/songs/import-confirm', undefined, { token });
    assert.strictEqual(r.status, 400, r.text);
    assert.strictEqual(r.json.error, 'Nothing to import.');
});
