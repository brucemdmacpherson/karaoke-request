// Unknown venue must not fall through to the owner (roadmap S1).
// A request, suggestion, or history lookup that names a venue id
// or code which does not exist used to land in the owner's inbox.
// A request that names neither value still uses the owner's active
// venue, so old links keep working.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { startServer } = require('./helpers/server.js');

const SONG = { name: 'Ada', initials: 'AL', artist: 'Queen', title: 'Bohemian Rhapsody', singers: 1, pitch: 0 };

async function inbox(srv, token) {
    const r = await srv.request('GET', '/api/inbox', undefined, { token });
    assert.strictEqual(r.status, 200, r.text);
    return r.json;
}

test('a bad venue id is rejected and the owner inbox stays empty', async (t) => {
    const srv = await startServer();
    t.after(() => srv.stop());
    const token = await srv.login();
    const venues = await srv.request('GET', '/api/venues', undefined, { token });
    const venueId = venues.json[0].id;
    const bad = await srv.request('POST', '/api/request', { ...SONG, venueId: 'does-not-exist' });
    assert.strictEqual(bad.status, 404, bad.text);
    assert.match(bad.json.error, /not found/i);
    assert.strictEqual((await inbox(srv, token)).length, 0);
    const ok = await srv.request('POST', '/api/request', { ...SONG, venueId });
    assert.strictEqual(ok.status, 200, ok.text);
    assert.strictEqual((await inbox(srv, token)).length, 1);
});

test('a bad venue code is rejected', async (t) => {
    const srv = await startServer();
    t.after(() => srv.stop());
    const token = await srv.login();
    const bad = await srv.request('POST', '/api/request', { ...SONG, code: 'ZZZZ99' });
    assert.strictEqual(bad.status, 404, bad.text);
    assert.strictEqual((await inbox(srv, token)).length, 0);
    const cfg = await srv.request('GET', '/api/config');
    const good = await srv.request('POST', '/api/request', { ...SONG, code: cfg.json.code });
    assert.strictEqual(good.status, 200, good.text);
});

test('a bad venue id is not rescued by a valid code in the same request', async (t) => {
    const srv = await startServer();
    t.after(() => srv.stop());
    const token = await srv.login();
    const cfg = await srv.request('GET', '/api/config');
    const bad = await srv.request('POST', '/api/request', { ...SONG, venueId: 'nope', code: cfg.json.code });
    assert.strictEqual(bad.status, 404, bad.text);
    assert.strictEqual((await inbox(srv, token)).length, 0);
});

test('a deleted venue is rejected', async (t) => {
    const srv = await startServer();
    t.after(() => srv.stop());
    const token = await srv.login();
    const created = await srv.request('POST', '/api/venues', { name: 'Old Room' }, { token });
    assert.strictEqual(created.status, 200, created.text);
    const goneId = created.json.venue.id;
    const del = await srv.request('POST', '/api/venues/delete', { id: goneId }, { token });
    assert.strictEqual(del.status, 200, del.text);
    const bad = await srv.request('POST', '/api/request', { ...SONG, venueId: goneId });
    assert.strictEqual(bad.status, 404, bad.text);
    assert.strictEqual((await inbox(srv, token)).length, 0);
});

test('a request that names no venue still uses the owner venue', async (t) => {
    const srv = await startServer();
    t.after(() => srv.stop());
    const token = await srv.login();
    const ok = await srv.request('POST', '/api/request', SONG);
    assert.strictEqual(ok.status, 200, ok.text);
    const rows = await inbox(srv, token);
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].name, 'Ada');
});

test('config, history, and suggestions do not fall through on a bad venue', async (t) => {
    const srv = await startServer();
    t.after(() => srv.stop());
    const token = await srv.login();
    const venues = await srv.request('GET', '/api/venues', undefined, { token });
    const venueId = venues.json[0].id;
    const posted = await srv.request('POST', '/api/request', { ...SONG, venueId });
    assert.strictEqual(posted.status, 200, posted.text);
    const rows = await inbox(srv, token);
    assert.strictEqual(rows.length, 1);
    const accepted = await srv.request('POST', '/api/inbox/' + rows[0].id + '/accept', {}, { token });
    assert.strictEqual(accepted.status, 200, accepted.text);
    const sung = await srv.request('POST', '/api/queue/' + rows[0].id + '/sung', {}, { token });
    assert.strictEqual(sung.status, 200, sung.text);

    const cfg = await srv.request('GET', '/api/config?venueId=nope');
    assert.strictEqual(cfg.status, 404, cfg.text);
    const hist = await srv.request('GET', '/api/my-history?name=Ada&initials=AL&venueId=nope');
    assert.strictEqual(hist.status, 404, hist.text);
    const own = await srv.request('GET', '/api/my-history?name=Ada&initials=AL&venueId=' + encodeURIComponent(venueId));
    assert.strictEqual(own.status, 200, own.text);
    assert.strictEqual(own.json.found, true);
    assert.strictEqual(own.json.songs.length, 1);

    const sugg = await srv.request('POST', '/api/suggestions', {
        venueId: 'nope', name: 'Ada', artist: 'Queen', title: 'Missing'
    });
    assert.strictEqual(sugg.status, 404, sugg.text);
    const messages = await srv.request('GET', '/api/admin/suggestions', undefined, { token });
    assert.strictEqual(messages.json.length, 0);
});
