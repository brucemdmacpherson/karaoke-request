// Deleting a host removes that host's venue logo files. The host
// folder was already removed; the files in public/uploads were not.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { startServer } = require('./helpers/server.js');

test('deleting a host deletes its venue logos', async (t) => {
    const srv = await startServer();
    t.after(() => srv.stop());
    const owner = await srv.login();
    const created = await srv.request('POST', '/api/admin/hosts', {
        username: 'hostlogo', displayName: 'Logo Host', password: 'eight888'
    }, { token: owner });
    assert.strictEqual(created.status, 200, created.text);
    const hostId = created.json.account.id;
    const hostToken = await srv.login('hostlogo', 'eight888');
    const venues = await srv.request('GET', '/api/venues', undefined, { token: hostToken });
    assert.strictEqual(venues.status, 200, venues.text);
    const png = Buffer.from([
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
        0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52
    ]);
    const form = new FormData();
    form.append('id', String(venues.json[0].id));
    form.append('logo', new Blob([png], { type: 'image/png' }), 'logo.png');
    const updated = await fetch(srv.base + '/api/venues/update', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + hostToken },
        body: form
    });
    const body = await updated.json();
    assert.strictEqual(updated.status, 200, JSON.stringify(body));
    assert.ok(body.venue.logo && body.venue.logo.startsWith('/uploads/'), body.venue.logo);
    const logoPath = path.join(srv.dir, 'public', body.venue.logo.slice(1));
    assert.ok(fs.existsSync(logoPath), logoPath);
    const del = await srv.request('DELETE', '/api/admin/hosts/' + encodeURIComponent(hostId), undefined, { token: owner });
    assert.strictEqual(del.status, 200, del.text);
    assert.ok(!fs.existsSync(logoPath), 'logo file should be removed with the host');
});
