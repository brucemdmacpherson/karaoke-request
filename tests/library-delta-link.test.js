// Delta library sync, link side (public/player/lib/serverlink.js
// pushBackup): the routine backup push sends ONLY the records
// the app reports changed (its getBackupDelta job) to the
// server's player-backup-delta endpoint, in idempotent
// batches. The chunked full snapshot stays for first sync
// (the server answers the delta with 404 needsFullBackup),
// recovery, and the manual push (which suppresses the delta
// job in the app). The app's dirty set is cleared only through
// the onBackupDeltaPushed callback, which fires once EVERY
// batch is acknowledged; any other failure leaves the job
// unacknowledged so the next round re-sends it whole.
//
// Mocked fetch, in the style of tests/track-duration.test.js.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const ServerLink = require('../public/player/lib/serverlink.js');

function okResponse(status, data) {
    return { status, json: async () => data };
}

function rec(id) {
    return { id, artist: 'Artist ' + id, title: 'Title ' + id };
}

function makeLink(t, fetchImpl, opts = {}) {
    const realFetch = global.fetch;
    global.fetch = fetchImpl;
    t.after(() => { global.fetch = realFetch; });
    const calls = { deltaPushed: [], needsFull: [], fullPushed: [] };
    const link = ServerLink.create({
        venueId: 'v1',
        getToken: () => 'tok',
        setToken: () => {},
        onStatus: () => {},
        onUnauthorized: () => {},
        getSyncBody: () => null,
        onInbox: async () => ({ requestIds: [], commandIds: [] }),
        getCatalog: () => null,
        getBackup: opts.getBackup || (() => null),
        onBackupPushed: (version, preserved) => { calls.fullPushed.push({ version, preserved }); },
        getBackupDelta: opts.getBackupDelta || (() => null),
        onBackupDeltaPushed: (job, data) => { calls.deltaPushed.push({ job, data }); },
        onBackupDeltaNeedsFull: (job) => { calls.needsFull.push(job); }
    });
    return { link, calls };
}

test('a delta job posts only the changed records and acknowledges on success', async (t) => {
    const seen = [];
    const { link, calls } = makeLink(t, async (path, init) => {
        seen.push({ path, body: JSON.parse(init.body) });
        return okResponse(200, { success: true, applied: 2, deleted: 1, skipped: 0, journalEntries: 3 });
    }, {
        getBackupDelta: () => ({ upserts: [rec('a'), rec('b')], deletes: ['gone1'], seq: 7, version: 42 }),
        getBackup: () => { throw new Error('the full snapshot must not be built for a delta sync'); }
    });
    const res = await link.pushBackupNow();
    assert.equal(res.ok, true);
    assert.equal(res.delta, true);
    assert.equal(seen.length, 1, 'one batch for a small dirty set');
    assert.equal(seen[0].path, '/api/admin/venues/v1/player-backup-delta');
    assert.deepEqual(seen[0].body.upserts.map(r => r.id), ['a', 'b']);
    assert.deepEqual(seen[0].body.deletes, ['gone1']);
    assert.equal(seen[0].body.libraryVersion, 42);
    assert.equal(calls.deltaPushed.length, 1, 'the app is told the delta landed, so it can clear the dirty set');
    assert.equal(calls.deltaPushed[0].job.seq, 7, 'the job (and its sequence) is handed back for the clear');
    assert.equal(calls.needsFull.length, 0);
    assert.equal(calls.fullPushed.length, 0);
});

test('a large delta job batches under the record cap and acknowledges once', async (t) => {
    const seen = [];
    const upserts = [];
    for (let i = 0; i < 2500; i++) upserts.push(rec('r' + i));
    const { link, calls } = makeLink(t, async (path, init) => {
        seen.push(JSON.parse(init.body));
        return okResponse(200, { success: true });
    }, {
        getBackupDelta: () => ({ upserts, deletes: [], seq: 3, version: 1 })
    });
    const res = await link.pushBackupNow();
    assert.equal(res.ok, true);
    assert.equal(seen.length, 3, '2500 records batch at the 1000-record delta cap');
    assert.deepEqual(seen.map(b => b.upserts.length), [1000, 1000, 500]);
    assert.equal(calls.deltaPushed.length, 1, 'one acknowledgement after the last batch');
});

test('needsFullBackup falls back to the chunked full snapshot push', async (t) => {
    const paths = [];
    const fullLibrary = [rec('a'), rec('b')];
    const { link, calls } = makeLink(t, async (path, init) => {
        paths.push(path);
        if (path.endsWith('/player-backup-delta')) {
            return okResponse(404, { error: 'No library backup yet for this venue.', needsFullBackup: true });
        }
        return okResponse(200, { success: true, count: 2, preserved: 0, preservedTracks: [] });
    }, {
        getBackupDelta: () => ({ upserts: [rec('a')], deletes: [], seq: 1, version: 5 }),
        getBackup: () => ({ library: fullLibrary, version: 5 })
    });
    const res = await link.pushBackupNow();
    assert.equal(res.ok, true);
    assert.equal(calls.needsFull.length, 1, 'the app is told a full sync is now due');
    assert.equal(calls.deltaPushed.length, 0, 'the delta itself was not acknowledged');
    assert.deepEqual(paths, [
        '/api/admin/venues/v1/player-backup-delta',
        '/api/admin/venues/v1/player-backup'
    ], 'the delta attempt is followed by the full snapshot push');
    assert.equal(calls.fullPushed.length, 1, 'the full push acknowledgement still fires');
    assert.equal(calls.fullPushed[0].version, 5);
});

test('a delta failure does NOT fall back and does NOT acknowledge', async (t) => {
    let backupBuilt = false;
    const { link, calls } = makeLink(t, async () => okResponse(500, { error: 'boom' }), {
        getBackupDelta: () => ({ upserts: [rec('a')], deletes: [], seq: 1, version: 1 }),
        getBackup: () => { backupBuilt = true; return { library: [rec('a')], version: 1 }; }
    });
    const res = await link.pushBackupNow();
    assert.equal(res.ok, false);
    assert.match(res.error, /boom/);
    assert.equal(backupBuilt, false, 'no silent full push after a delta error (the dirty set must survive for a retry)');
    assert.equal(calls.deltaPushed.length, 0);
    assert.equal(calls.needsFull.length, 0);
});

test('a delta 401 reports unauthorized without falling back', async (t) => {
    const { link, calls } = makeLink(t, async () => okResponse(401, { error: 'Unauthorized' }), {
        getBackupDelta: () => ({ upserts: [rec('a')], deletes: [], seq: 1, version: 1 }),
        getBackup: () => { throw new Error('must not build a full backup after a 401'); }
    });
    const res = await link.pushBackupNow();
    assert.deepEqual(res, { ok: false, error: 'unauthorized' });
    assert.equal(calls.deltaPushed.length, 0);
    assert.equal(calls.needsFull.length, 0);
});

test('no delta job: the push is the plain full snapshot, as before', async (t) => {
    const paths = [];
    const { link, calls } = makeLink(t, async (path) => {
        paths.push(path);
        return okResponse(200, { success: true, count: 1, preserved: 0, preservedTracks: [] });
    }, {
        getBackupDelta: () => null,
        getBackup: () => ({ library: [rec('a')], version: 9 })
    });
    const res = await link.pushBackupNow();
    assert.equal(res.ok, true);
    assert.deepEqual(paths, ['/api/admin/venues/v1/player-backup'], 'only the snapshot endpoint is called');
    assert.equal(calls.fullPushed.length, 1);
    assert.equal(calls.deltaPushed.length, 0);
});

test('an empty delta job goes straight to the full snapshot decision', async (t) => {
    const paths = [];
    const { link } = makeLink(t, async (path) => {
        paths.push(path);
        return okResponse(200, { success: true, count: 0, preserved: 0, preservedTracks: [] });
    }, {
        getBackupDelta: () => ({ upserts: [], deletes: [], seq: 0, version: 1 }),
        getBackup: () => ({ library: [], version: 1 })
    });
    const res = await link.pushBackupNow();
    assert.equal(res.ok, true);
    assert.deepEqual(paths, ['/api/admin/venues/v1/player-backup'], 'an empty job never posts an empty delta');
});
