// The five-song cap also follows a browser cookie (roadmap S7,
// the cap only). Retyping the name does not reset it. The
// name-and-initials cap still applies on its own.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { startServer } = require('./helpers/server.js');

function cookieFrom(res) {
    const raw = res.headers.get('set-cookie') || '';
    const m = raw.match(/karaoke_singer=([A-Za-z0-9]+)/);
    return m ? 'karaoke_singer=' + m[1] : '';
}

test('changing the typed name does not reset the five-song cap', async (t) => {
    const srv = await startServer();
    t.after(() => srv.stop());
    const cfg = await srv.request('GET', '/api/config');
    const venueId = cfg.json.id;
    let cookie = '';
    for (let i = 0; i < 5; i++) {
        const r = await srv.request('POST', '/api/request', {
            venueId, name: 'Ada', initials: 'AL', artist: 'Queen', title: 'Song ' + i, singers: 1, pitch: 0
        }, { headers: cookie ? { cookie } : {} });
        assert.strictEqual(r.status, 200, r.text);
        if (!cookie) cookie = cookieFrom(r);
    }
    assert.ok(cookie, 'the first request sets a singer cookie');
    const renamed = await srv.request('POST', '/api/request', {
        venueId, name: 'Bob', initials: 'BB', artist: 'Queen', title: 'Another Song', singers: 1, pitch: 0
    }, { headers: { cookie } });
    assert.strictEqual(renamed.status, 400, renamed.text);
    assert.match(renamed.json.error, /cap/i);
    const otherPhone = await srv.request('POST', '/api/request', {
        venueId, name: 'Cara', initials: 'CC', artist: 'Queen', title: 'A Third Song', singers: 1, pitch: 0
    });
    assert.strictEqual(otherPhone.status, 200, otherPhone.text);
});
