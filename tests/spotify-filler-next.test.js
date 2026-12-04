// Tests for the Spotify filler restart fix (v3.9.41): a manual
// Start Filler after a Stop replayed the track the filler stopped
// on, because a plain play of the same playlist context starts it
// from the top again. The player now skips once past that track
// (see advanceSpotifyFillerIfStale in public/player/app.js), and
// the skip goes through client.next() here: POST /me/player/next.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const Spotify = require('../public/player/lib/spotify.js');

const TOKENS = { accessToken: 'tok', refreshToken: 'refresh', expiresAt: Date.now() + 3600000 };

function makeClient(calls) {
    return Spotify.createClient({
        clientId: 'client-id',
        getTokens: async () => TOKENS,
        saveTokens: async () => {},
        fetchFn: async (url, options) => {
            calls.push({ url: String(url), method: (options && options.method) || 'GET' });
            return { status: 204, ok: true, text: async () => '' };
        }
    });
}

test('next(deviceId) skips via POST /me/player/next on that device', async () => {
    const calls = [];
    const client = makeClient(calls);
    await client.next('device-123');
    assert.strictEqual(calls.length, 1, 'expected one API call, got ' + calls.length);
    assert.strictEqual(calls[0].method, 'POST');
    assert.strictEqual(calls[0].url, 'https://api.spotify.com/v1/me/player/next?device_id=device-123');
});

test('next() without a device id calls /me/player/next with no device query', async () => {
    const calls = [];
    const client = makeClient(calls);
    await client.next();
    assert.strictEqual(calls.length, 1, 'expected one API call, got ' + calls.length);
    assert.strictEqual(calls[0].method, 'POST');
    assert.strictEqual(calls[0].url, 'https://api.spotify.com/v1/me/player/next');
});

test('the client still exposes every call the filler start path uses', () => {
    const client = makeClient([]);
    for (const name of ['playOn', 'setShuffle', 'setRepeat', 'getPlaybackState', 'transferPlayback', 'getLikedTrackUris', 'next']) {
        assert.strictEqual(typeof client[name], 'function', 'expected client.' + name + ' to be a function');
    }
});
