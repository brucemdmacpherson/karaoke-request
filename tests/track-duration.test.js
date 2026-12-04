// Tests for the v3.9.44 track-duration fill-in
// (public/player/lib/serverlink.js pushDuration): the player
// reports a track's measured duration to the server so the
// dashboard Time column fills in for tracks whose LYRX XML
// had no duration_ms. The server endpoint itself is covered
// by the live checks in the consolidated Node harness
// (test-v3917-node.mjs, v3.9.44 section).
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const ServerLink = require('../public/player/lib/serverlink.js');

function okResponse(status, data) {
    return { status, json: async () => data };
}

function makeLink(fetchImpl) {
    return ServerLink.create({
        venueId: 'v1',
        getToken: () => 'tok',
        setToken: () => {},
        onStatus: () => {},
        onUnauthorized: () => {},
        getSyncBody: () => null,
        onInbox: async () => ({ requestIds: [], commandIds: [] }),
        getCatalog: () => null,
        getBackup: () => null
    });
}

test('pushDuration posts trackId and durationMs to the backup-duration endpoint', async (t) => {
    const realFetch = global.fetch;
    let seen = null;
    global.fetch = async (path, init) => {
        seen = { path, init };
        return okResponse(200, { success: true, updated: true, durationMs: 183000 });
    };
    t.after(() => { global.fetch = realFetch; });
    const link = makeLink(global.fetch);
    assert.equal(typeof link.pushDuration, 'function');
    const res = await link.pushDuration('lyrx:42', 183000);
    assert.deepEqual(res, { ok: true, updated: true, durationMs: 183000 });
    assert.equal(seen.path, '/api/admin/venues/v1/player-backup-duration');
    assert.equal(seen.init.method, 'POST');
    assert.equal(seen.init.headers['Authorization'], 'Bearer tok');
    assert.deepEqual(JSON.parse(seen.init.body), { trackId: 'lyrx:42', durationMs: 183000 });
});

test('pushDuration reports updated:false when the server already knows the duration', async (t) => {
    const realFetch = global.fetch;
    global.fetch = async () => okResponse(200, { success: true, updated: false, durationMs: 271000 });
    t.after(() => { global.fetch = realFetch; });
    const link = makeLink(global.fetch);
    const res = await link.pushDuration('lyrx:1', 183000);
    assert.deepEqual(res, { ok: true, updated: false, durationMs: 271000 });
});

test('pushDuration returns ok:false (never throws) on a server error', async (t) => {
    const realFetch = global.fetch;
    global.fetch = async () => okResponse(400, { error: 'Bad duration update: trackId and a durationMs of 1..86400000 are required.' });
    t.after(() => { global.fetch = realFetch; });
    const link = makeLink(global.fetch);
    const res = await link.pushDuration('lyrx:42', 0);
    assert.equal(res.ok, false);
    assert.match(res.error, /Bad duration update/);
});

test('pushDuration returns ok:false (never throws) when the fetch itself fails', async (t) => {
    const realFetch = global.fetch;
    global.fetch = async () => { throw new Error('network down'); };
    t.after(() => { global.fetch = realFetch; });
    const link = makeLink(global.fetch);
    const res = await link.pushDuration('lyrx:42', 183000);
    assert.equal(res.ok, false);
    assert.match(res.error, /network down/);
});

test('pushDuration reports unauthorized without throwing', async (t) => {
    const realFetch = global.fetch;
    global.fetch = async () => okResponse(401, { error: 'Unauthorized' });
    t.after(() => { global.fetch = realFetch; });
    const link = makeLink(global.fetch);
    const res = await link.pushDuration('lyrx:42', 183000);
    assert.deepEqual(res, { ok: false, error: 'unauthorized' });
});
