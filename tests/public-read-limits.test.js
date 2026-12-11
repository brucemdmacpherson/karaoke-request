// Public reads are rate-limited (roadmap S2). History is tighter
// than config, because it returns a singer's songs to anyone who
// can guess a name and two initials. The config ceiling is high
// on purpose: a room of phones on one venue Wi-Fi shares an IP,
// and the singer page polls config every 3 seconds.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { startServer } = require('./helpers/server.js');

test('history lookups past 30 in a minute are refused', async (t) => {
    const srv = await startServer();
    t.after(() => srv.stop());
    const token = await srv.login();
    const venues = await srv.request('GET', '/api/venues', undefined, { token });
    const venueId = venues.json[0].id;
    let last = null;
    for (let i = 0; i < 31; i++) {
        last = await srv.request('GET', '/api/my-history?name=Ada&initials=AL&venueId=' + encodeURIComponent(venueId));
    }
    assert.strictEqual(last.status, 429, last.text);
    assert.match(last.json.error, /history/i);
});

test('a normal config read is not limited', async (t) => {
    const srv = await startServer();
    t.after(() => srv.stop());
    const r = await srv.request('GET', '/api/config');
    assert.strictEqual(r.status, 200, r.text);
});
