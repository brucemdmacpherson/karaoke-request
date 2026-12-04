// Tests for the Spotify filler cycling fix (v3.9.47): the same two
// filler songs kept switching back and forth even though the selected
// playlist held more songs. Measured root cause (see the repro in the
// v3.9.47 CHANGES.md entry): the playlist path played the playlist by
// its context_uri, and Spotify replayed the same fixed shuffled order
// from the top on every restart, so the v3.9.41 skip-past-the-stopped
// track guard bounced the filler between the first two tracks of that
// order (A, B, A, B, ... over successive singer gaps, tracks 3+ never
// heard). The playlist path now fetches the playlist's track URIs and
// shuffles them client-side on every start, like the Liked Songs path
// already does. These tests drive the real client code behind that:
// getPlaylistTrackUris pages the whole list, and shuffleUris deals a
// fresh order of the full list on every start. The app.js wiring
// (playlist branch fetches, shuffles, and plays the URI list, with the
// context play only as a fetch-failure fallback) is covered by the
// consolidated Node harness's v3.9.47 static section.
// v3.9.51: Spotify's February 2026 API migration renamed the playlist
// contents endpoint to /playlists/{id}/items (the old /tracks path
// answers 403 for Development Mode apps) and moved each entry's
// track from `track` to `item`; these tests now page the new shape
// and pin the new URLs.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const Spotify = require('../public/player/lib/spotify.js');

const TOKENS = { accessToken: 'tok', refreshToken: 'refresh', expiresAt: Date.now() + 3600000 };

function page(items) {
    return { status: 200, ok: true, text: async () => JSON.stringify({ items }) };
}

function trackPage(from, count) {
    // v3.9.51: pages use the post-migration /items shape, where
    // each entry carries its track under `item`, not `track`.
    const items = [];
    for (let i = 0; i < count; i++) items.push({ item: { uri: 'spotify:track:t' + (from + i) } });
    return items;
}

// Fake fetch serving canned playlist pages keyed by offset.
function pagingFetch(pages) {
    const calls = [];
    const fetchFn = async (url, options) => {
        calls.push({ url: String(url), method: (options && options.method) || 'GET' });
        const m = String(url).match(/offset=(\d+)/);
        const offset = m ? Number(m[1]) : 0;
        if (!Object.prototype.hasOwnProperty.call(pages, offset)) {
            return { status: 404, ok: false, text: async () => '{"error":"not found"}' };
        }
        return page(pages[offset]);
    };
    return { fetchFn, calls };
}

function makeClient(fetchFn) {
    return Spotify.createClient({
        clientId: 'client-id',
        getTokens: async () => TOKENS,
        saveTokens: async () => {},
        fetchFn
    });
}

// Deterministic PRNG (mulberry32) so the cycling simulation is repeatable.
function mulberry32(seed) {
    let a = seed;
    return function () {
        a |= 0; a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

test('getPlaylistTrackUris pages a 250-track playlist (100/100/50) and returns every URI in order', async () => {
    const { fetchFn, calls } = pagingFetch({
        0: trackPage(0, 100), 100: trackPage(100, 100), 200: trackPage(200, 50)
    });
    const client = makeClient(fetchFn);
    const uris = await client.getPlaylistTrackUris('playlist-1');
    assert.strictEqual(uris.length, 250, 'expected 250 URIs, got ' + uris.length);
    assert.strictEqual(uris[0], 'spotify:track:t0');
    assert.strictEqual(uris[99], 'spotify:track:t99');
    assert.strictEqual(uris[100], 'spotify:track:t100');
    assert.strictEqual(uris[249], 'spotify:track:t249');
    assert.deepStrictEqual(
        calls.map(c => c.url),
        [
            'https://api.spotify.com/v1/playlists/playlist-1/items?limit=100&offset=0',
            'https://api.spotify.com/v1/playlists/playlist-1/items?limit=100&offset=100',
            'https://api.spotify.com/v1/playlists/playlist-1/items?limit=100&offset=200'
        ],
        'expected one GET per page, in offset order'
    );
});

test('getPlaylistTrackUris keeps paging past 50 and past full pages until a short page ends the list', async () => {
    // v3.9.52 (Bruce item 16): the 50 Bruce saw was the Spotify
    // TESTER's display limit (spotify-tester.js asks
    // getPlaylistTracks for one page of 50). The filler itself
    // uses getPlaylistTrackUris, which pages the whole playlist
    // at 100 per page. A playlist whose pages are all exactly
    // full needs one more request, answered short/empty, to know
    // it is done: 300 tracks = 3 full pages + the empty page.
    const { fetchFn, calls } = pagingFetch({
        0: trackPage(0, 100), 100: trackPage(100, 100), 200: trackPage(200, 100), 300: []
    });
    const client = makeClient(fetchFn);
    const uris = await client.getPlaylistTrackUris('playlist-1');
    assert.strictEqual(uris.length, 300, 'expected all 300 URIs, got ' + uris.length);
    assert.strictEqual(uris[299], 'spotify:track:t299');
    assert.strictEqual(calls.length, 4, 'expected 3 full pages plus the terminating short page, got ' + calls.length + ' calls');
});

test('getPlaylistTrackUris stops on a short first page and never asks for page two', async () => {
    const { fetchFn, calls } = pagingFetch({ 0: trackPage(0, 7) });
    const client = makeClient(fetchFn);
    const uris = await client.getPlaylistTrackUris('playlist-1');
    assert.strictEqual(uris.length, 7);
    assert.strictEqual(calls.length, 1, 'expected one API call, got ' + calls.length);
});

test('getPlaylistTrackUris skips items with no playable track and returns [] for an empty playlist', async () => {
    const { fetchFn } = pagingFetch({
        0: [{ item: null }, { item: {} }, { item: { uri: 'spotify:track:ok' } }, {}, { item: { uri: '' } }, { track: { uri: 'spotify:track:legacy' } }]
    });
    const client = makeClient(fetchFn);
    assert.deepStrictEqual(await client.getPlaylistTrackUris('playlist-1'), ['spotify:track:ok', 'spotify:track:legacy']);
    const empty = pagingFetch({ 0: [] });
    assert.deepStrictEqual(await makeClient(empty.fetchFn).getPlaylistTrackUris('playlist-1'), []);
});

test('getPlaylistTrackUris rejects when the track list cannot be fetched (the player falls back to a context play)', async () => {
    const client = makeClient(async () => ({ status: 500, ok: false, text: async () => 'boom' }));
    await assert.rejects(client.getPlaylistTrackUris('playlist-1'), /Spotify API error 500/);
});

test('getPlaylistTracks forwards limit and offset in the request URL', async () => {
    const { fetchFn, calls } = pagingFetch({ 200: [] });
    const client = makeClient(fetchFn);
    await client.getPlaylistTracks('playlist-1', 100, 200);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].url, 'https://api.spotify.com/v1/playlists/playlist-1/items?limit=100&offset=200');
});

test('getPlaylistTracks normalizes the /items shape so readers still find .track', async () => {
    const { fetchFn } = pagingFetch({
        0: [{ item: { uri: 'spotify:track:x', name: 'Song X' } }, { track: { uri: 'spotify:track:y', name: 'Song Y' } }, { item: null }]
    });
    const client = makeClient(fetchFn);
    const data = await client.getPlaylistTracks('playlist-1', 50);
    assert.strictEqual(data.items[0].track.uri, 'spotify:track:x');
    assert.strictEqual(data.items[1].track.uri, 'spotify:track:y');
    assert.strictEqual(data.items[2].track, undefined);
});

test('shuffleUris returns a fresh permutation of the full list and leaves the input untouched', () => {
    const uris = ['A', 'B', 'C', 'D', 'E', 'F'];
    for (const seed of [7, 99, 1234]) {
        const out = Spotify.shuffleUris(uris, mulberry32(seed));
        assert.strictEqual(out.length, uris.length, 'shuffled list lost or gained tracks');
        assert.deepStrictEqual([...out].sort(), [...uris].sort(), 'shuffled list is not the whole playlist');
        assert.deepStrictEqual(uris, ['A', 'B', 'C', 'D', 'E', 'F'], 'shuffleUris must not mutate its input');
    }
    const orders = new Set([7, 99, 1234, 5, 42].map(s => Spotify.shuffleUris(uris, mulberry32(s)).join(',')));
    assert.ok(orders.size > 1, 'expected different seeds to deal different orders, got ' + [...orders]);
});

test('the client still exposes every call the filler start path uses', () => {
    const client = makeClient(async () => page([]));
    for (const name of ['playOn', 'setShuffle', 'setRepeat', 'getPlaybackState', 'transferPlayback', 'getLikedTrackUris', 'getPlaylistTrackUris', 'next']) {
        assert.strictEqual(typeof client[name], 'function', 'expected client.' + name + ' to be a function');
    }
    assert.strictEqual(typeof Spotify.shuffleUris, 'function', 'expected Spotify.shuffleUris to be exported');
});

// End-to-end model of the fixed start rule, driven by the real
// exported functions: each singer gap restarts the filler from a
// freshly shuffled full playlist (the app.js playlist branch), the
// v3.9.41 skip-if-same guard still applies to the reshuffle landing
// on the stopped-on track, and the singer interrupts one track into
// the gap (the common case that used to trap the filler on A/B).
// Over 12 gaps the filler must hear the whole 6-track playlist and
// must not strictly alternate between two tracks. (The old rule, a
// fixed order with the same guard, hears A, B, A, B, ... and only
// 2 of 6 tracks; that simulation is in the v3.9.47 CHANGES.md entry.)
test('the fixed start rule cycles the whole playlist across singer gaps instead of alternating two songs', async () => {
    const { fetchFn } = pagingFetch({ 0: trackPage(0, 6) });
    const client = makeClient(fetchFn);
    const uris = await client.getPlaylistTrackUris('playlist-1');
    assert.strictEqual(uris.length, 6);
    const rand = mulberry32(7);
    let prevUri = '';
    const heard = [];
    for (let gap = 0; gap < 12; gap++) {
        const order = Spotify.shuffleUris(uris, rand);
        let current = order[0];
        if (prevUri && current === prevUri) current = order[1]; // v3.9.41 guard, as in app.js
        heard.push(current);
        prevUri = current; // singer interrupts during this track
    }
    const distinct = [...new Set(heard)];
    assert.strictEqual(distinct.length, 6, 'expected all 6 playlist tracks across 12 gaps, heard: ' + heard.join(' '));
    assert.ok(!heard.every((t, i) => t === heard[i % 2]), 'filler still alternates between two songs: ' + heard.join(' '));
});
