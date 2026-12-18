// Tests for instance-specific values living in local config,
// never in committed code (Bruce's rule, Dec 6, 2026): the
// install's public hostname / Spotify redirect URI and the
// host's Venmo handle used to be hardcoded in the player and
// the singer pages. The redirect URI now comes from the server
// .env (SPOTIFY_REDIRECT_URI) through GET /api/config, and the
// Tip the Host button only ever shows a venue-configured tip
// link (per-venue settings), starting hidden with a placeholder
// href so no handle is baked into the page.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { startServer } = require('./helpers/server.js');

const ROOT = path.join(__dirname, '..');
const INSTANCE_HOSTNAME = 'karaokesinger.bmacpherson.ddns.net';
const REAL_VENMO_ID = '2456926596104192374';

function read(rel) {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function freshSpotify() {
    const p = require.resolve('../public/player/lib/spotify.js');
    delete require.cache[p];
    return require(p);
}

// --- server: /api/config carries the env value -------------------

test('GET /api/config serves the Spotify redirect URI from the server env', async (t) => {
    const srv = await startServer({ env: { SPOTIFY_REDIRECT_URI: 'https://karaoke.example.com/player/' } });
    t.after(() => srv.stop());
    const r = await srv.request('GET', '/api/config');
    assert.equal(r.status, 200);
    assert.equal(r.json.spotifyRedirectUri, 'https://karaoke.example.com/player/');
});

test('GET /api/config reports an empty redirect URI when none is configured', async (t) => {
    const srv = await startServer();
    t.after(() => srv.stop());
    const r = await srv.request('GET', '/api/config');
    assert.equal(r.status, 200);
    assert.equal(r.json.spotifyRedirectUri, '');
});

// --- spotify lib: configured URI or a clear refusal --------------

test('spotify lib has no redirect URI until server config sets one, and the auth URL refuses to build', () => {
    const S = freshSpotify();
    assert.equal(S.getRedirectUri(), '');
    assert.equal(S.REDIRECT_URI, '');
    assert.throws(
        () => S.buildAuthUrl({ clientId: 'cid', state: 's', challenge: 'c' }),
        /SPOTIFY_REDIRECT_URI/,
        'building an auth URL with no configured URI must name the missing env setting');
});

test('spotify lib uses the configured URI for the auth URL and the token exchange', async () => {
    const S = freshSpotify();
    S.setRedirectUri('https://karaoke.example.com/player/');
    assert.equal(S.getRedirectUri(), 'https://karaoke.example.com/player/');
    assert.equal(S.REDIRECT_URI, 'https://karaoke.example.com/player/',
        'the REDIRECT_URI property stays live after setRedirectUri');
    const url = S.buildAuthUrl({ clientId: 'cid', state: 's', challenge: 'c' });
    assert.ok(url.includes('redirect_uri=' + encodeURIComponent('https://karaoke.example.com/player/')),
        'auth URL carries the configured redirect URI: ' + url);
    let body = null;
    const ex = await S.exchangeCode({
        clientId: 'cid', code: 'the-code', verifier: 'the-verifier',
        fetchFn: async (u, opts) => {
            body = opts.body;
            return { ok: true, status: 200, json: async () => ({ access_token: 'acc', refresh_token: 'ref', expires_in: 3600 }) };
        }
    });
    assert.equal(ex.accessToken, 'acc');
    assert.ok(String(body).includes('redirect_uri=https%3A%2F%2Fkaraoke.example.com%2Fplayer%2F'),
        'token exchange posts the configured redirect URI: ' + body);
});

// --- player wiring -------------------------------------------------

test('player and tester take the redirect URI from /api/config and guard the link flow', () => {
    const app = read('public/player/app.js');
    assert.ok(app.includes('data.spotifyRedirectUri') && app.includes('setRedirectUri'),
        'player stores the /api/config redirect URI on the Spotify lib');
    assert.ok(app.includes('SPOTIFY_REDIRECT_URI in the server .env'),
        'player link flow names the env setting when nothing is configured');
    const tester = read('public/player/spotify-tester.js');
    assert.ok(tester.includes("fetch('/api/config')") && tester.includes('setRedirectUri'),
        'tester loads the redirect URI from /api/config too');
    assert.ok(tester.includes('SPOTIFY_REDIRECT_URI in the server .env'),
        'tester link flow names the env setting when nothing is configured');
});

// --- tip button -----------------------------------------------------

test('tip button starts hidden with a placeholder href on both singer pages', () => {
    for (const rel of ['public/venueid.html', 'public/queue.html']) {
        const html = read(rel);
        const wrap = html.match(/<div id="tipButtonWrap"[^>]*>/);
        assert.ok(wrap && wrap[0].includes('hidden'),
            rel + ': the tip wrap must start hidden, got: ' + (wrap && wrap[0]));
        const link = html.match(/<a id="tipLink"[^>]*>/);
        assert.ok(link && link[0].includes('href="#"'),
            rel + ': the tip link must start as a placeholder, got: ' + (link && link[0]));
    }
});

test('singer pages show the tip button only from the configured tip link', () => {
    // Since the Dec 14, 2026 consolidation (Phase 1) the tip
    // gating lives once in the shared singer shell both pages
    // load (player/lib/singershell.js), not as a copy per page.
    const shell = read('public/player/lib/singershell.js');
    assert.ok(shell.includes('s.tipEnabled && s.tipUrl'),
        'the shared shell gates the tip button on a configured tip link');
    assert.ok(shell.includes("$('tipLink').href = s.tipUrl"),
        'the shared shell sets the tip href from settings, never a default');
    for (const rel of ['public/venueid.html', 'public/queue.html']) {
        assert.ok(read(rel).includes('/player/lib/singershell.js'),
            rel + ' loads the shared shell that gates the tip button');
    }
});

// --- the rule itself --------------------------------------------------

test('no committed live file carries the instance hostname or the real Venmo handle', () => {
    const textExts = new Set(['.js', '.html', '.css', '.json', '.md', '.txt']);
    const files = [];
    (function walk(dir) {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, e.name);
            if (e.isDirectory()) { if (e.name !== 'uploads') walk(p); }
            else if (textExts.has(path.extname(e.name))) files.push(p);
        }
    })(path.join(ROOT, 'public'));
    files.push(path.join(ROOT, 'server.js'), path.join(ROOT, '.env.example'));
    assert.ok(files.length > 20, 'scan actually covered the live tree: ' + files.length);
    for (const f of files) {
        const text = fs.readFileSync(f, 'utf8');
        assert.ok(!text.includes(INSTANCE_HOSTNAME),
            path.relative(ROOT, f) + ' still contains the instance hostname');
        assert.ok(!text.includes(REAL_VENMO_ID),
            path.relative(ROOT, f) + ' still contains the real Venmo handle');
    }
});

test('.env.example documents SPOTIFY_REDIRECT_URI with a placeholder and the exact-match warning', () => {
    const example = read('.env.example');
    assert.ok(example.includes('SPOTIFY_REDIRECT_URI=https://karaoke.example.com/player/'),
        'example env carries an obvious placeholder URI');
    assert.ok(example.includes('character') && example.includes('registered in your Spotify developer app'),
        'example env warns the value must be the full registered redirect URI');
});

test('GET /api/config derives the redirect URI from SITE_URL when SPOTIFY_REDIRECT_URI is unset', async (t) => {
    const srv = await startServer({ env: { SITE_URL: 'https://karaoke.example.com' } });
    t.after(() => srv.stop());
    const r = await srv.request('GET', '/api/config');
    assert.equal(r.status, 200);
    assert.equal(r.json.spotifyRedirectUri, 'https://karaoke.example.com/player/');
    assert.equal(r.json.spotifyRedirectUriSource, 'siteUrl');
});

test('GET /api/config normalizes a trailing slash on SITE_URL when deriving', async (t) => {
    const srv = await startServer({ env: { SITE_URL: 'https://karaoke.example.com/' } });
    t.after(() => srv.stop());
    const r = await srv.request('GET', '/api/config');
    assert.equal(r.json.spotifyRedirectUri, 'https://karaoke.example.com/player/');
    assert.equal(r.json.spotifyRedirectUriSource, 'siteUrl');
});

test('GET /api/config: an explicit SPOTIFY_REDIRECT_URI wins over the SITE_URL derivation', async (t) => {
    const srv = await startServer({ env: { SITE_URL: 'https://karaoke.example.com', SPOTIFY_REDIRECT_URI: 'https://other.example.com/player/' } });
    t.after(() => srv.stop());
    const r = await srv.request('GET', '/api/config');
    assert.equal(r.json.spotifyRedirectUri, 'https://other.example.com/player/');
    assert.equal(r.json.spotifyRedirectUriSource, 'env');
});

test('GET /api/config reports an empty source when no redirect URI is configured or derivable', async (t) => {
    const srv = await startServer();
    t.after(() => srv.stop());
    const r = await srv.request('GET', '/api/config');
    assert.equal(r.json.spotifyRedirectUri, '');
    assert.equal(r.json.spotifyRedirectUriSource, '');
});

test('player names the derived redirect URI it needs when nothing is configured', () => {
    const app = read('public/player/app.js');
    assert.ok(app.includes('spotifyRedirectUriSource'),
        'player reads the redirect URI source from /api/config');
    assert.ok(app.includes("window.location.origin + '/player/'"),
        'player derives the candidate URI from its own address');
    assert.ok(app.includes('This installation') && app.includes('redirect URI should be'),
        'player names the URI a fresh installation needs');
    const page = read('public/player/index.html');
    assert.ok(page.includes('spotifyRedirectDerived'),
        'the Spotify hint has a slot for the derived-URI note');
});
