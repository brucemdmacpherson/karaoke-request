// Editing a queue row allows the same singer count as adding one.
// Add caps at 4. Edit used to allow 10.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { startServer } = require('./helpers/server.js');

test('a queue edit clamps singers to 4', async (t) => {
    const srv = await startServer();
    t.after(() => srv.stop());
    const token = await srv.login();
    const cfg = await srv.request('GET', '/api/config');
    const posted = await srv.request('POST', '/api/request', {
        venueId: cfg.json.id, name: 'Ada', initials: 'AL', artist: 'Queen', title: 'Radio Ga Ga', singers: 2, pitch: 0
    });
    assert.strictEqual(posted.status, 200, posted.text);
    const inbox = await srv.request('GET', '/api/inbox', undefined, { token });
    const accepted = await srv.request('POST', '/api/inbox/' + inbox.json[0].id + '/accept', {}, { token });
    assert.strictEqual(accepted.status, 200, accepted.text);
    const rowId = inbox.json[0].id;
    const edited = await srv.request('POST', '/api/queue/' + rowId + '/edit', { singers: 10 }, { token });
    assert.strictEqual(edited.status, 200, edited.text);
    assert.strictEqual(edited.json.item.singers, 4);
    const three = await srv.request('POST', '/api/queue/' + rowId + '/edit', { singers: 3 }, { token });
    assert.strictEqual(three.json.item.singers, 3);
});
