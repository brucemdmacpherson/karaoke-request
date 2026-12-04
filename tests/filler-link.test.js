// Tests for the player<->dashboard link (public/player/lib/serverlink.js):
// a failed poll must say so and keep retrying, a wake during a round
// must re-poll at once, and the loop must survive transient failures.
// v3.9.34: the filler-start fix decoupled the fades from the poll round,
// so a round no longer stalls behind a fade; these tests lock in the
// loop side of that: the round always finishes, reports, and retries.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const ServerLink = require('../public/player/lib/serverlink.js');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function okResponse(data) {
    return { status: 200, json: async () => (data === undefined ? {} : data) };
}

function makeLink(fetchImpl, hooks) {
    hooks = hooks || {};
    const statuses = [];
    const link = ServerLink.create({
        venueId: 'v1',
        getToken: () => 'tok',
        setToken: () => {},
        onStatus: (t) => statuses.push(t),
        onUnauthorized: hooks.onUnauthorized || (() => {}),
        getSyncBody: () => ({ queue: [] }),
        onInbox: hooks.onInbox || (async () => ({ requestIds: [], commandIds: [] })),
        getCatalog: hooks.getCatalog,
        getBackup: hooks.getBackup
    });
    return { link, statuses };
}

test('a failed inbox poll reports the failure and the loop keeps retrying', async (t) => {
    const realFetch = global.fetch;
    let inboxCalls = 0;
    global.fetch = async (path) => {
        if (String(path).includes('player-inbox')) {
            inboxCalls++;
            throw new Error('network down');
        }
        return okResponse({});
    };
    t.after(() => { global.fetch = realFetch; });
    const { link, statuses } = makeLink(global.fetch);
    link.start();
    try {
        await sleep(ServerLink.POLL_MS + 1500);
        assert.ok(statuses.some(s => /could not reach the server/i.test(s)),
            'expected a "could not reach the server" status, got: ' + JSON.stringify(statuses));
        assert.ok(inboxCalls >= 2, 'expected the loop to retry the inbox, got ' + inboxCalls + ' calls');
        assert.strictEqual(link.isRunning(), true);
    } finally {
        link.stop();
    }
});

test('a failed sync is reported, and a later good round clears the status', async (t) => {
    const realFetch = global.fetch;
    let syncCalls = 0;
    global.fetch = async (path) => {
        if (String(path).includes('player-inbox')) return okResponse({ commands: [], requests: [], songbookSet: false });
        if (String(path).includes('player-sync')) {
            syncCalls++;
            if (syncCalls === 1) return { status: 500, json: async () => ({ error: 'boom' }) };
            return okResponse({});
        }
        return okResponse({});
    };
    t.after(() => { global.fetch = realFetch; });
    const { link, statuses } = makeLink(global.fetch);
    link.start();
    try {
        await sleep(1200);
        assert.ok(statuses.some(s => /sync failed/i.test(s)),
            'expected a "sync failed" status, got: ' + JSON.stringify(statuses));
        await sleep(ServerLink.POLL_MS + 1200);
        assert.ok(syncCalls >= 2, 'expected a retry sync, got ' + syncCalls + ' calls');
        assert.strictEqual(statuses[statuses.length - 1], '',
            'expected the last status to clear after a good round, got: ' + JSON.stringify(statuses));
    } finally {
        link.stop();
    }
});

test('pollNow during a round re-polls at once instead of waiting the interval', async (t) => {
    const realFetch = global.fetch;
    let inboxCalls = 0;
    global.fetch = async (path) => {
        if (String(path).includes('player-inbox')) {
            inboxCalls++;
            return okResponse({ commands: [], requests: [], songbookSet: false });
        }
        return okResponse({});
    };
    t.after(() => { global.fetch = realFetch; });
    // A slow inbox (600 ms) stands in for a round doing real work.
    const { link } = makeLink(global.fetch, {
        onInbox: async () => { await sleep(600); return { requestIds: [], commandIds: [] }; }
    });
    link.start();
    try {
        await sleep(900); // first round (600 ms) is done; next is scheduled ~2 s out
        assert.strictEqual(inboxCalls, 1, 'expected 1 inbox call before the wake, got ' + inboxCalls);
        link.pollNow(); // must poll at once, not after the interval
        await sleep(900);
        assert.ok(inboxCalls >= 2, 'expected a woken second poll, got ' + inboxCalls + ' calls');
    } finally {
        link.stop();
    }
});

test('a 401 stops the loop and reports unauthorized (dead token needs a login)', async (t) => {
    const realFetch = global.fetch;
    global.fetch = async () => ({ status: 401, json: async () => ({}) });
    t.after(() => { global.fetch = realFetch; });
    let unauthorized = 0;
    const { link } = makeLink(global.fetch, {
        // Mirror the player (app.js onUnauthorized): a dead token
        // stops the link and shows the login form; the loop must
        // not spin on 401s forever.
        onUnauthorized: () => { unauthorized++; link.stop(); }
    });
    link.start();
    try {
        await sleep(800);
        assert.ok(unauthorized >= 1, 'expected onUnauthorized to fire on a 401');
        assert.strictEqual(link.isRunning(), false, 'a dead token must stop the loop, not spin on 401s');
    } finally {
        link.stop();
    }
});

test('stop() ends the loop: no more polls after it', async (t) => {
    const realFetch = global.fetch;
    let inboxCalls = 0;
    global.fetch = async (path) => {
        if (String(path).includes('player-inbox')) {
            inboxCalls++;
            return okResponse({ commands: [], requests: [], songbookSet: false });
        }
        return okResponse({});
    };
    t.after(() => { global.fetch = realFetch; });
    const { link } = makeLink(global.fetch);
    link.start();
    await sleep(600);
    link.stop();
    const atStop = inboxCalls;
    await sleep(ServerLink.POLL_MS + 500);
    assert.strictEqual(link.isRunning(), false);
    assert.strictEqual(inboxCalls, atStop, 'expected no polls after stop(), got ' + (inboxCalls - atStop) + ' more');
});

test('a dashboard wake syncs a command while a backup chunk is still uploading', { timeout: 1500 }, async () => {
    let allowUpload;
    let uploadStarted;
    let commandSynced;
    let uploadCalls = 0;
    let commandPending = false;
    const upload = new Promise(resolve => { allowUpload = resolve; });
    const uploading = new Promise(resolve => { uploadStarted = resolve; });
    const synced = new Promise(resolve => { commandSynced = resolve; });
    const originalFetch = global.fetch;
    global.fetch = async (path) => {
        if (path.endsWith('/player-backup')) {
            uploadCalls++;
            uploadStarted();
            await upload;
        }
        if (path.endsWith('/player-inbox') && commandPending) return okResponse({ commands: [{ id: 'play' }] });
        if (path.endsWith('/player-sync') && commandPending) commandSynced();
        return okResponse({});
    };
    const { link } = makeLink(global.fetch, {
        getBackup: () => ({ version: 1, library: [{ id: 'track' }] })
    });
    try {
        link.start();
        await uploading;
        commandPending = true;
        link.pollNow();
        let timer;
        const timedOut = new Promise((resolve, reject) => {
            timer = setTimeout(() => reject(new Error('queue sync waited for the backup')), 1000);
        });
        try { await Promise.race([synced, timedOut]); }
        finally { clearTimeout(timer); }
        assert.deepEqual(await link.pushBackupNow(), { ok: true, skipped: true, inFlight: true });
        assert.equal(uploadCalls, 1);
    } finally {
        link.stop();
        allowUpload();
        global.fetch = originalFetch;
    }
});
