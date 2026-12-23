// Restore progress readout (v3.9.118): the player's
// "Restore library from server backup" used to sit on one
// "Fetching..." line while ~185 MB downloaded and 373k
// records were written, so it looked dead (Bruce, Dec 22,
// 2026, restoring on a fresh Windows Chrome). The link's
// fetchBackup now streams the download with a progress
// callback, and a failed download is reported as a failure
// instead of the old misleading "No library backup on the
// server yet." (the error used to be swallowed and both
// cases returned null). These tests pin the link contract;
// the app-side wiring is pinned by source checks below.
//
// Mocked fetch, in the style of tests/library-delta-link.test.js.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const ServerLink = require('../public/player/lib/serverlink.js');

// A fetch Response stand-in whose body streams in small
// chunks, like a real 185 MB download arriving piecemeal.
function streamResponse(status, text, opts = {}) {
    const bytes = new TextEncoder().encode(text);
    const chunkSize = opts.chunkSize || 7;
    const store = new Map();
    if (!opts.noLength) store.set('content-length', String(bytes.byteLength));
    return {
        status,
        headers: {
            get: (name) => {
                const key = String(name).toLowerCase();
                return store.has(key) ? store.get(key) : null;
            }
        },
        body: {
            getReader: () => {
                let i = 0;
                return {
                    read: async () => {
                        if (i >= bytes.byteLength) return { done: true, value: undefined };
                        const end = Math.min(bytes.byteLength, i + chunkSize);
                        const value = bytes.slice(i, end);
                        i = end;
                        return { done: false, value };
                    },
                    cancel: async () => {}
                };
            },
            cancel: async () => {}
        },
        text: async () => text,
        json: async () => JSON.parse(text)
    };
}

function makeLink(t, fetchImpl, opts = {}) {
    const realFetch = global.fetch;
    global.fetch = fetchImpl;
    t.after(() => { global.fetch = realFetch; });
    const calls = { unauthorized: 0, tokens: [] };
    let token = opts.token || 'tok';
    const link = ServerLink.create({
        venueId: 'v1',
        getToken: () => token,
        setToken: (fresh) => { token = String(fresh); },
        refreshToken: opts.refreshToken || null,
        onStatus: () => {},
        onUnauthorized: () => { calls.unauthorized++; },
        getSyncBody: () => null,
        onInbox: async () => ({ requestIds: [], commandIds: [] }),
        getBackup: () => null,
        onBackupPushed: () => {}
    });
    return { link, calls, getToken: () => token };
}

const BACKUP = {
    venueId: 'v1',
    updatedAt: '2026-12-22T02:00:00.000Z',
    libraryVersion: 9,
    library: [
        { id: 'a', artist: 'Céline Dion', title: 'My Heart Will Go On' },
        { id: 'b', artist: 'Artist B', title: 'Title B' }
    ]
};

test('fetchBackup streams the body, reports byte progress, and returns the parsed backup', async (t) => {
    const text = JSON.stringify(BACKUP);
    const total = new TextEncoder().encode(text).byteLength;
    const seenAuth = [];
    const { link } = makeLink(t, async (path, init) => {
        seenAuth.push(init.headers.Authorization);
        return streamResponse(200, text, { chunkSize: 7 });
    });
    const progress = [];
    const backup = await link.fetchBackup((p) => progress.push(p));
    assert.equal(backup.library.length, 2);
    assert.equal(backup.library[0].artist, 'Céline Dion', 'UTF-8 split across chunk boundaries reassembles intact');
    assert.equal(backup.updatedAt, BACKUP.updatedAt);
    assert.deepEqual(seenAuth, ['Bearer tok']);
    assert.ok(progress.length > 3, 'progress fires as chunks arrive, not once at the end');
    assert.equal(progress[progress.length - 1].received, total, 'the last report lands on the full byte count');
    assert.equal(progress[progress.length - 1].total, total, 'total is the Content-Length');
    for (let i = 1; i < progress.length; i++) {
        assert.ok(progress[i].received > progress[i - 1].received, 'received climbs monotonically');
    }
});

test('fetchBackup without a Content-Length reports bytes so far with total 0', async (t) => {
    const text = JSON.stringify(BACKUP);
    const { link } = makeLink(t, async () => streamResponse(200, text, { noLength: true, chunkSize: 64 }));
    const progress = [];
    const backup = await link.fetchBackup((p) => progress.push(p));
    assert.equal(backup.library.length, 2);
    assert.ok(progress.length >= 1);
    assert.equal(progress[progress.length - 1].total, 0);
    assert.equal(progress[progress.length - 1].received, new TextEncoder().encode(text).byteLength);
});

test('fetchBackup still works with no progress callback (the fallback-sync caller)', async (t) => {
    const { link } = makeLink(t, async () => streamResponse(200, JSON.stringify(BACKUP)));
    const backup = await link.fetchBackup();
    assert.equal(backup.library.length, 2);
});

test('a genuinely missing backup resolves null (200 with a null or empty library)', async (t) => {
    const { link } = makeLink(t, async () => streamResponse(200, JSON.stringify({ library: null })));
    assert.equal(await link.fetchBackup(), null);
    const { link: link2 } = makeLink(t, async () => streamResponse(200, JSON.stringify({ library: [] })));
    assert.equal(await link2.fetchBackup(), null);
});

test('a network failure rejects instead of resolving null, so the restore can say the download failed', async (t) => {
    const { link } = makeLink(t, async () => { throw new Error('socket hang up'); });
    await assert.rejects(() => link.fetchBackup(), /socket hang up/);
});

test('a non-200 answer rejects with the status, not a silent null', async (t) => {
    const { link } = makeLink(t, async () => streamResponse(500, JSON.stringify({ error: 'boom' })));
    await assert.rejects(() => link.fetchBackup(), /server answered 500/);
});

test('an unparseable body rejects as an incomplete download', async (t) => {
    const { link } = makeLink(t, async () => streamResponse(200, '{"library":[{"id":"a"'));
    await assert.rejects(() => link.fetchBackup(), /could not be read/);
});

test('a 401 earns one refresh and one retry with the fresh token', async (t) => {
    const seenAuth = [];
    let attempt = 0;
    const { link, getToken } = makeLink(t, async (path, init) => {
        attempt++;
        seenAuth.push(init.headers.Authorization);
        if (attempt === 1) return streamResponse(401, JSON.stringify({ error: 'expired' }));
        return streamResponse(200, JSON.stringify(BACKUP));
    }, {
        token: 'stale',
        refreshToken: async () => 'fresh'
    });
    const backup = await link.fetchBackup();
    assert.equal(backup.library.length, 2);
    assert.deepEqual(seenAuth, ['Bearer stale', 'Bearer fresh']);
    assert.equal(getToken(), 'fresh', 'the fresh token is stored for later calls');
});

test('a 401 the refresh cannot cure rejects as a sign-in failure and surfaces onUnauthorized', async (t) => {
    const { link, calls } = makeLink(t, async () => streamResponse(401, JSON.stringify({ error: 'expired' })), {
        refreshToken: async () => null
    });
    await assert.rejects(() => link.fetchBackup(), /not signed in/);
    assert.equal(calls.unauthorized, 1);
});

test('app.js restore wiring: progress on both phases, and a download failure is named as one', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'player', 'app.js'), 'utf8');
    assert.match(src, /state\.link\.fetchBackup\(progress\.download\)/, 'the restore passes the download progress callback');
    assert.match(src, /DB\.putTracks\(tracks, progress \? progress\.write : undefined\)/, 'the shared apply step passes the write progress callback');
    assert.match(src, /Could not download the server backup:/, 'a failed download gets its own status message');
    assert.match(src, /Downloading the server backup:/, 'the download readout names its phase');
    assert.match(src, /Writing the library:/, 'the write readout names its phase');
    assert.match(src, /No library backup on the server yet\./, 'the genuine no-backup message stays for the empty case');
    assert.doesNotMatch(src, /try \{ backup = await state\.link\.fetchBackup\(\); \} catch \(e\) \{\}/, 'the old error swallow is gone');
});
