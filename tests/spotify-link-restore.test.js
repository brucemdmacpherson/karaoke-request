// Tests for the Spotify link restore fix (v3.9.49): after a server
// update and a player tab reload, the Spotify link must keep working
// with no re-linking. The stored access token is an hour old by
// reload time, so the first API call at load refreshes it; before
// this fix ANY refresh failure wiped the stored tokens
// (saveTokens(null)), and two concurrent refreshes raced Spotify's
// refresh-token rotation so the loser wiped the winner's fresh
// tokens. Both left the player showing "not linked" until Bruce
// re-linked. A failed refresh now keeps the stored tokens (only a
// definitive invalid_grant / invalid_client clears them), and
// concurrent refreshes share one token-endpoint call.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const Spotify = require('../public/player/lib/spotify.js');

const EXPIRED = { accessToken: 'old-access', refreshToken: 'rt-old', expiresAt: Date.now() - 3600000 };
const FRESH = { accessToken: 'fresh-access', refreshToken: 'rt-old', expiresAt: Date.now() + 3600000 };

function jsonRes(status, body) {
    return { status, ok: status >= 200 && status < 300, json: async () => body, text: async () => JSON.stringify(body) };
}

function makeClient(store, fetchFn) {
    return Spotify.createClient({
        clientId: 'client-id',
        getTokens: async () => store.tokens,
        saveTokens: async (t) => { store.tokens = t; },
        fetchFn
    });
}

test('expired access token refreshes and the stored tokens are replaced, refresh token kept when Spotify does not rotate', async () => {
    const store = { tokens: { ...EXPIRED } };
    let tokenCalls = 0;
    const client = makeClient(store, async (url) => {
        if (String(url).includes('/api/token')) {
            tokenCalls++;
            return jsonRes(200, { access_token: 'new-access', expires_in: 3600 });
        }
        return jsonRes(200, {});
    });
    const token = await client.ensureToken(false);
    assert.strictEqual(token, 'new-access');
    assert.strictEqual(tokenCalls, 1);
    assert.strictEqual(store.tokens.accessToken, 'new-access');
    assert.strictEqual(store.tokens.refreshToken, 'rt-old', 'no rotation: the old refresh token must be kept');
    assert.ok(store.tokens.expiresAt > Date.now());
});

test('a rotated refresh token from Spotify is saved', async () => {
    const store = { tokens: { ...EXPIRED } };
    const client = makeClient(store, async (url) => {
        if (String(url).includes('/api/token')) {
            return jsonRes(200, { access_token: 'new-access', refresh_token: 'rt-new', expires_in: 3600 });
        }
        return jsonRes(200, {});
    });
    assert.strictEqual(await client.ensureToken(false), 'new-access');
    assert.strictEqual(store.tokens.refreshToken, 'rt-new');
});

test('a transient refresh failure (500) keeps the stored tokens, and the next call retries with the same refresh token', async () => {
    const store = { tokens: { ...EXPIRED } };
    let tokenCalls = 0;
    const client = makeClient(store, async (url) => {
        if (String(url).includes('/api/token')) {
            tokenCalls++;
            if (tokenCalls === 1) return jsonRes(500, { error: 'server_error' });
            return jsonRes(200, { access_token: 'new-access', expires_in: 3600 });
        }
        return jsonRes(200, {});
    });
    assert.strictEqual(await client.ensureToken(false), null, 'first attempt fails');
    assert.deepStrictEqual(store.tokens, EXPIRED, 'a transient failure must NOT wipe the stored tokens');
    assert.strictEqual(await client.ensureToken(false), 'new-access', 'retry with the kept refresh token succeeds');
    assert.strictEqual(tokenCalls, 2);
    assert.strictEqual(store.tokens.accessToken, 'new-access');
});

test('a network error during refresh keeps the stored tokens', async () => {
    const store = { tokens: { ...EXPIRED } };
    let calls = 0;
    const client = makeClient(store, async (url) => {
        if (String(url).includes('/api/token')) {
            calls++;
            if (calls === 1) throw new Error('network down');
            return jsonRes(200, { access_token: 'new-access', expires_in: 3600 });
        }
        return jsonRes(200, {});
    });
    assert.strictEqual(await client.ensureToken(false), null);
    assert.deepStrictEqual(store.tokens, EXPIRED, 'a network failure must NOT wipe the stored tokens');
    assert.strictEqual(await client.ensureToken(false), 'new-access');
});

test('a revoked refresh token (invalid_grant) still clears the stored tokens: that link really is dead', async () => {
    const store = { tokens: { ...EXPIRED } };
    const client = makeClient(store, async (url) => {
        if (String(url).includes('/api/token')) return jsonRes(400, { error: 'invalid_grant', error_description: 'Refresh token revoked' });
        return jsonRes(200, {});
    });
    assert.strictEqual(await client.ensureToken(false), null);
    assert.strictEqual(store.tokens, null, 'invalid_grant must clear the tokens so the player shows unlinked, not linked-but-broken');
});

test('an unrecognised client ID (invalid_client) still clears the stored tokens', async () => {
    const store = { tokens: { ...EXPIRED } };
    const client = makeClient(store, async (url) => {
        if (String(url).includes('/api/token')) return jsonRes(400, { error: 'invalid_client', error_description: 'Invalid client' });
        return jsonRes(200, {});
    });
    assert.strictEqual(await client.ensureToken(false), null);
    assert.strictEqual(store.tokens, null);
});

test('concurrent refreshes share one token-endpoint call and keep the fresh tokens', async () => {
    const store = { tokens: { ...EXPIRED } };
    let tokenCalls = 0;
    const client = makeClient(store, async (url) => {
        if (String(url).includes('/api/token')) {
            tokenCalls++;
            await new Promise(r => setTimeout(r, 20));
            // Spotify rotates: the first refresh issues rt-new and
            // invalidates rt-old, so a second POST with rt-old
            // would get invalid_grant.
            if (tokenCalls === 1) return jsonRes(200, { access_token: 'new-access', refresh_token: 'rt-new', expires_in: 3600 });
            return jsonRes(400, { error: 'invalid_grant' });
        }
        return jsonRes(200, {});
    });
    const [t1, t2] = await Promise.all([client.ensureToken(false), client.ensureToken(false)]);
    assert.strictEqual(tokenCalls, 1, 'expected one token-endpoint call, got ' + tokenCalls);
    assert.strictEqual(t1, 'new-access');
    assert.strictEqual(t2, 'new-access');
    assert.strictEqual(store.tokens.accessToken, 'new-access');
    assert.strictEqual(store.tokens.refreshToken, 'rt-new', 'the fresh tokens must survive, not be wiped by the loser');
});

test('a fresh access token is returned without a refresh, and no refresh token means no wipe attempt', async () => {
    const store = { tokens: { ...FRESH } };
    let tokenCalls = 0;
    const client = makeClient(store, async (url) => {
        if (String(url).includes('/api/token')) { tokenCalls++; return jsonRes(200, { access_token: 'x', expires_in: 3600 }); }
        return jsonRes(200, {});
    });
    assert.strictEqual(await client.ensureToken(false), 'fresh-access');
    assert.strictEqual(tokenCalls, 0);
    const noRefresh = { tokens: { accessToken: 'old-access', refreshToken: '', expiresAt: Date.now() - 1000 } };
    const client2 = makeClient(noRefresh, async () => jsonRes(200, { access_token: 'x', expires_in: 3600 }));
    assert.strictEqual(await client2.ensureToken(false), null);
    assert.deepStrictEqual(noRefresh.tokens, { accessToken: 'old-access', refreshToken: '', expiresAt: noRefresh.tokens.expiresAt });
});

test('a 401 retries once after a forced refresh and returns the data', async () => {
    const store = { tokens: { ...EXPIRED } };
    let apiCalls = 0;
    const client = makeClient(store, async (url) => {
        if (String(url).includes('/api/token')) {
            return jsonRes(200, { access_token: 'new-access', expires_in: 3600 });
        }
        apiCalls++;
        if (apiCalls === 1) return jsonRes(401, { error: { status: 401, message: 'token expired' } });
        return jsonRes(200, { display_name: 'Bruce', product: 'premium' });
    });
    const me = await client.getProfile();
    assert.strictEqual(me.product, 'premium');
    assert.strictEqual(store.tokens.accessToken, 'new-access');
});

// The SDK re-registers on reload with a refreshed token: two
// wrappers starting at once (auto-resume + a dashboard command)
// share one script load, and the SDK's token callback gets the
// refreshed access token, not an empty string.
test('two SDK wrappers starting together share one script load and the SDK gets the refreshed token', async (t) => {
    const realSetTimeout = global.setTimeout;
    // The loader arms a 15 s watchdog timer; unref it so it cannot
    // hold this test file's process open after the test passes.
    global.setTimeout = (fn, ms, ...args) => {
        const h = realSetTimeout(fn, ms, ...args);
        if (ms >= 15000 && h && typeof h.unref === 'function') h.unref();
        return h;
    };
    const store = { tokens: { ...EXPIRED } };
    const client = makeClient(store, async (url) => {
        if (String(url).includes('/api/token')) return jsonRes(200, { access_token: 'fresh-access', expires_in: 3600 });
        return jsonRes(200, {});
    });
    const appended = [];
    const realWindow = global.window;
    const realDocument = global.document;
    global.window = {};
    global.document = {
        createElement: () => ({}),
        head: { appendChild: (el) => { appended.push(el); } }
    };
    t.after(() => {
        global.setTimeout = realSetTimeout;
        global.window = realWindow;
        global.document = realDocument;
    });
    class FakePlayer {
        constructor(opts) { this.opts = opts; this.listeners = {}; }
        addListener(ev, fn) { this.listeners[ev] = fn; }
        connect() {
            // The real SDK asks for a token when it connects.
            this.opts.getOAuthToken((tok) => { this.tokenSeen = tok; });
            setTimeout(() => { if (this.listeners.ready) this.listeners.ready({ device_id: 'dev-1' }); }, 0);
            return Promise.resolve(true);
        }
        pause() { return Promise.resolve(); }
        resume() { return Promise.resolve(); }
        setVolume() { return Promise.resolve(); }
        disconnect() {}
    }
    const sdk1 = Spotify.createSdkPlayer({
        getOAuthToken: async () => client.ensureToken(),
        onReady: () => {}
    });
    const sdk2 = Spotify.createSdkPlayer({
        getOAuthToken: async () => client.ensureToken(),
        onReady: () => {}
    });
    const p1 = sdk1.connect();
    const p2 = sdk2.connect();
    // Let both wrappers reach the shared load, then deliver the SDK.
    await new Promise(r => realSetTimeout(r, 10));
    global.window.Spotify = { Player: FakePlayer };
    global.window.onSpotifyWebPlaybackSDKReady();
    const [d1, d2] = await Promise.all([p1, p2]);
    assert.strictEqual(d1, 'dev-1');
    assert.strictEqual(d2, 'dev-1');
    assert.strictEqual(appended.length, 1, 'expected one SDK script tag for two concurrent starts, got ' + appended.length);
    assert.strictEqual(store.tokens.accessToken, 'fresh-access', 'the SDK token callback must have refreshed the expired token');
});
