// Public venue routing (cleanup plan 1.4, finding H1).
// An explicit venueId or code that does not match a live venue must
// get an error, and nothing may land in the owner's inbox. Only a
// request with neither value falls back to the owner's venue.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { startServer } = require('./helpers/server.js');

let srv, ownerToken, hostToken, live, gone;
let n = 0;
const song = (extra) => Object.assign({ name: 'Singer ' + (++n), artist: 'Queen', title: 'Song ' + n }, extra);
const inboxOf = async (token) => (await srv.request('GET', '/api/inbox', undefined, { token })).json;

test.before(async () => {
    srv = await startServer();
    ownerToken = await srv.login();
    const c = await srv.request('POST', '/api/admin/hosts', { username: 'venuehost', password: 'host-pass-1' }, { token: ownerToken });
    assert.strictEqual(c.status, 200, c.text);
    hostToken = await srv.login('venuehost', 'host-pass-1');
    const a = await srv.request('POST', '/api/venues', { name: 'Live Bar' }, { token: hostToken });
    assert.strictEqual(a.status, 200, a.text);
    live = a.json.venue;
    const b = await srv.request('POST', '/api/venues', { name: 'Closed Bar' }, { token: hostToken });
    assert.strictEqual(b.status, 200, b.text);
    gone = b.json.venue;
    const d = await srv.request('POST', '/api/venues/delete', { id: gone.id }, { token: hostToken });
    assert.strictEqual(d.status, 200, d.text);
    assert.ok(live.code && gone.code, 'venues have codes');
});
test.after(async () => { if (srv) await srv.stop(); });

test('no venueId and no code: falls back to the owner venue', async () => {
    const s = song();
    const r = await srv.request('POST', '/api/request', s);
    assert.strictEqual(r.status, 200, r.text);
    assert.ok((await inboxOf(ownerToken)).some(q => q.name === s.name));
    const cfg = await srv.request('GET', '/api/config');
    assert.strictEqual(cfg.status, 200);
});

test('a valid venueId routes to that venue host', async () => {
    const s = song({ venueId: live.id });
    const r = await srv.request('POST', '/api/request', s);
    assert.strictEqual(r.status, 200, r.text);
    assert.ok((await inboxOf(hostToken)).some(q => q.name === s.name));
    assert.ok(!(await inboxOf(ownerToken)).some(q => q.name === s.name));
});

test('a valid code routes to that venue host', async () => {
    const s = song({ code: live.code.toLowerCase() });
    const r = await srv.request('POST', '/api/request', s);
    assert.strictEqual(r.status, 200, r.text);
    assert.ok((await inboxOf(hostToken)).some(q => q.name === s.name));
    const cfg = await srv.request('GET', '/api/config?code=' + encodeURIComponent(live.code));
    assert.strictEqual(cfg.status, 200);
    assert.strictEqual(cfg.json.id, live.id);
});

// Each bad target must give 404 and leave both inboxes unchanged.
const BAD = [
    ['a bogus venueId', () => ({ venueId: 'v-does-not-exist' })],
    ['a bogus code', () => ({ code: 'ZZZZZZ' })],
    ['a deleted venue id', () => ({ venueId: gone.id })],
    ['a deleted venue code', () => ({ code: gone.code })],
    ['a bogus venueId with a valid code', () => ({ venueId: 'v-does-not-exist', code: live.code })]
];
for (const [label, target] of BAD) {
    test(label + ' is refused and reaches no inbox', async () => {
        const ownerBefore = (await inboxOf(ownerToken)).length;
        const hostBefore = (await inboxOf(hostToken)).length;
        const r = await srv.request('POST', '/api/request', song(target()));
        assert.strictEqual(r.status, 404, r.text);
        assert.match(r.json.error, /venue link is not valid/);
        assert.strictEqual((await inboxOf(ownerToken)).length, ownerBefore);
        assert.strictEqual((await inboxOf(hostToken)).length, hostBefore);
    });
}

test('venueId in the query string is checked too', async () => {
    const ownerBefore = (await inboxOf(ownerToken)).length;
    const r = await srv.request('POST', '/api/request?venueId=nope', song());
    assert.strictEqual(r.status, 404);
    assert.strictEqual((await inboxOf(ownerToken)).length, ownerBefore);
});

test('a bogus venueId puts no suggestion or comment in the owner inbox', async () => {
    const s = await srv.request('POST', '/api/suggestions', { name: 'Sam', artist: 'ABBA', title: 'Waterloo', venueId: 'bogus' });
    assert.strictEqual(s.status, 404);
    const c = await srv.request('POST', '/api/comments', { name: 'Sam', text: 'hi', venueId: gone.id });
    assert.strictEqual(c.status, 404);
    const sugg = await srv.request('GET', '/api/admin/suggestions', undefined, { token: ownerToken });
    const comm = await srv.request('GET', '/api/admin/comments', undefined, { token: ownerToken });
    assert.strictEqual(JSON.stringify(sugg.json).includes('Waterloo'), false);
    assert.strictEqual(JSON.stringify(comm.json).includes('"hi"'), false);
});

test('public reads with a bogus venueId get 404, not the owner venue', async () => {
    for (const url of ['/api/config', '/api/settings', '/api/polls', '/api/rotation', '/api/songs?q=a&', '/api/my-history?name=a&initials=b&']) {
        const sep = url.endsWith('&') ? '' : '?';
        const r = await srv.request('GET', url + sep + 'venueId=bogus');
        assert.strictEqual(r.status, 404, url + ' -> ' + r.status);
    }
    const v = await srv.request('POST', '/api/polls/vote', { venueId: 'bogus', optionId: 'x' });
    assert.strictEqual(v.status, 404);
});
