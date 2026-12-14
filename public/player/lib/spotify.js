// Spotify filler for the browser player (window.KaraokeSpotify).
// Plain browser script, no dependencies; also loads in Node for
// tests (module.exports when available). Auth is the Authorization
// Code flow with PKCE: client ID only, no client secret anywhere
// (the browser player has no server side of its own to keep one).
// The Web Playback SDK plays through its own device in this tab;
// filler yields to a waiting singer at the next track boundary,
// exactly like the local-folder filler does.
//
// Redirect URI: instance config, never hardcoded. The server
// supplies it from its .env (SPOTIFY_REDIRECT_URI) through
// GET /api/config, and the player passes it in via
// setRedirectUri(). It must be exactly the URI registered in the
// operator's Spotify developer app, or Spotify refuses the login.
// Empty means "not configured": the link flow says so instead of
// sending the browser to Spotify with a wrong URI.
//
// Playback needs a Spotify Premium account: the SDK cannot play
// on a free account, and the player says so instead of failing
// silently.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeSpotify = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    var AUTH_URL = 'https://accounts.spotify.com/authorize';
    var TOKEN_URL = 'https://accounts.spotify.com/api/token';
    var API_BASE = 'https://api.spotify.com/v1';
    var SDK_PATH = 'vendor/spotify-player.js';
    // Set from server config (SPOTIFY_REDIRECT_URI in the server
    // .env) via setRedirectUri(); empty until configured.
    var REDIRECT_URI = '';
    var SCOPES = [
        'streaming',
        'user-read-playback-state',
        'user-modify-playback-state',
        'user-read-email',
        // v3.9.17: user-read-private is required for the /me
        // endpoint to return the `product` field (premium/free);
        // without it the player can never see a Premium account
        // and always reports "free account".
        'user-read-private',
        'playlist-read-private',
        'user-library-read'
    ];

    function defaultFetch() {
        if (typeof fetch !== 'undefined') return fetch;
        throw new Error('fetch is not available');
    }

    function base64Url(bytes) {
        var bin = '';
        for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        var b64 = (typeof btoa !== 'undefined') ? btoa(bin) : Buffer.from(bin, 'binary').toString('base64');
        return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }

    function randomBytes(n) {
        var bytes = new Uint8Array(n);
        if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
            crypto.getRandomValues(bytes);
        } else {
            for (var i = 0; i < n; i++) bytes[i] = Math.floor(Math.random() * 256);
        }
        return bytes;
    }

    // PKCE code verifier: 43-128 URL-safe characters.
    function generateVerifier() {
        return base64Url(randomBytes(64));
    }

    function generateState() {
        return base64Url(randomBytes(32));
    }

    function subtleCrypto() {
        if (typeof crypto !== 'undefined' && crypto.subtle) return crypto.subtle;
        throw new Error('Web Crypto is not available; Spotify login needs a secure (HTTPS) page.');
    }

    // S256 code challenge for a verifier.
    async function challengeFor(verifier) {
        var data = new TextEncoder().encode(verifier);
        var hash = await subtleCrypto().digest('SHA-256', data);
        return base64Url(new Uint8Array(hash));
    }

    function setRedirectUri(uri) {
        REDIRECT_URI = (uri || '').trim();
    }

    function getRedirectUri() {
        return REDIRECT_URI;
    }

    // The redirect URI a flow should use: an explicit per-call
    // value wins, then the server-configured one. Empty is a
    // configuration error, not a silent default: Spotify would
    // reject the login anyway, so fail here with the fix named.
    function configuredRedirectUri(opts) {
        var uri = (opts && opts.redirectUri) || REDIRECT_URI;
        if (!uri) {
            throw new Error('Spotify redirect URI is not configured on this server. ' +
                'Set SPOTIFY_REDIRECT_URI in the server .env to the exact redirect URI ' +
                'registered in your Spotify developer app, then reload this page.');
        }
        return uri;
    }

    function buildAuthUrl(opts) {
        var q = new URLSearchParams({
            response_type: 'code',
            client_id: opts.clientId,
            scope: SCOPES.join(' '),
            redirect_uri: configuredRedirectUri(opts),
            state: opts.state,
            code_challenge_method: 'S256',
            code_challenge: opts.challenge
        });
        return AUTH_URL + '?' + q.toString();
    }

    // Begin the PKCE link flow: the shared core of the
    // player's and the Spotify tester's Link buttons (Dec 14,
    // 2026 consolidation, Phase 2). Both pages used to run the
    // same steps by hand: validate the client ID, make sure a
    // redirect URI is configured, mint the verifier + state,
    // stash them in sessionStorage, and navigate to the auth
    // URL. The pages keep only their own status wording and
    // extras:
    //   opts.clientId      the developer-app client ID
    //   opts.ensureConfig  optional async hook run before the
    //                      redirect check (the player fetches
    //                      the server config when it has not
    //                      landed yet; the URI comes from it)
    //   opts.extraSession  extra sessionStorage entries to
    //                      stash with the PKCE pair (the
    //                      tester sets its return flag)
    //   opts.storage       sessionStorage stand-in (tests)
    //   opts.navigate      navigation stand-in (tests)
    // Resolves { ok: true } once navigation starts, or
    // { ok: false, reason } with reason 'no-client-id',
    // 'no-redirect-uri' or 'no-crypto' (with .error).
    async function beginLinkFlow(opts) {
        var o = opts || {};
        var clientId = String(o.clientId || '').trim();
        if (!clientId) return { ok: false, reason: 'no-client-id' };
        if (o.ensureConfig) { try { await o.ensureConfig(); } catch (e) {} }
        var redirectUri = getRedirectUri();
        if (!redirectUri) return { ok: false, reason: 'no-redirect-uri' };
        var verifier = generateVerifier();
        var stateParam = generateState();
        var challenge;
        try {
            challenge = await challengeFor(verifier);
        } catch (e) {
            return { ok: false, reason: 'no-crypto', error: e };
        }
        var store = o.storage || (typeof sessionStorage !== 'undefined' ? sessionStorage : null);
        if (store) {
            try {
                store.setItem('spotify-pkce-verifier', verifier);
                store.setItem('spotify-oauth-state', stateParam);
                if (o.extraSession) {
                    for (var k in o.extraSession) store.setItem(k, o.extraSession[k]);
                }
            } catch (e) {}
        }
        var url = buildAuthUrl({ clientId: clientId, state: stateParam, challenge: challenge, redirectUri: redirectUri });
        if (o.navigate) o.navigate(url);
        else if (typeof location !== 'undefined') location.href = url;
        return { ok: true };
    }

    async function postToken(params, fetchFn) {
        var f = fetchFn || defaultFetch();
        var res = await f(TOKEN_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams(params).toString()
        });
        var data = null;
        try { data = await res.json(); } catch (e) {}
        if (!res.ok) {
            // v3.9.49: keep the failure structured, so ensureToken
            // can tell a definitively dead refresh token
            // (invalid_grant: revoked/expired, or invalid_client:
            // Spotify no longer recognises the client ID) from a
            // transient failure (network, 5xx, rate limit) that
            // must NOT wipe the stored tokens.
            var err = new Error('Spotify token request failed (' + res.status + '): ' +
                ((data && data.error_description) || (data && data.error) || 'unknown error'));
            err.status = res.status;
            err.error = (data && data.error) || '';
            throw err;
        }
        return data;
    }

    // Exchange an authorization code for tokens.
    // Returns { accessToken, refreshToken, expiresIn }.
    async function exchangeCode(opts) {
        var data = await postToken({
            grant_type: 'authorization_code',
            code: opts.code,
            redirect_uri: configuredRedirectUri(opts),
            client_id: opts.clientId,
            code_verifier: opts.verifier
        }, opts.fetchFn);
        return {
            accessToken: data.access_token,
            refreshToken: data.refresh_token,
            expiresIn: data.expires_in || 3600
        };
    }

    // Refresh an access token. Spotify may rotate the refresh
    // token; when it does not return one, keep the old one.
    async function refreshTokens(opts) {
        var data = await postToken({
            grant_type: 'refresh_token',
            refresh_token: opts.refreshToken,
            client_id: opts.clientId
        }, opts.fetchFn);
        return {
            accessToken: data.access_token,
            refreshToken: data.refresh_token || opts.refreshToken,
            expiresIn: data.expires_in || 3600
        };
    }

    // v3.9.47: fresh order of track URIs for one filler start.
    // Same Fisher-Yates as shuffleArray in app.js, kept here so
    // the filler-cycle test can drive it in Node: a fresh shuffle
    // of the full list on every start is what keeps a playlist
    // restart from replaying the top of one fixed server-side
    // order. Returns a new array; the input is untouched. `rand`
    // is Math.random unless a test injects its own.
    function shuffleUris(uris, rand) {
        var copy = uris.slice();
        var r = rand || Math.random;
        for (var i = copy.length - 1; i > 0; i--) {
            var j = Math.floor(r() * (i + 1));
            var tmp = copy[i]; copy[i] = copy[j]; copy[j] = tmp;
        }
        return copy;
    }

    function tokensFromExchange(ex, refreshToken) {
        return {
            accessToken: ex.accessToken,
            refreshToken: ex.refreshToken || refreshToken || '',
            expiresAt: Date.now() + (ex.expiresIn || 3600) * 1000
        };
    }

    // Web API client bound to a token store. getTokens returns the
    // stored tokens ({accessToken, refreshToken, expiresAt}) or
    // null; saveTokens persists them (or clears them with null).
    // All API calls go through ensureToken, which refreshes the
    // access token when it is about to expire, and a 401 retries
    // once after a forced refresh.
    function createClient(opts) {
        var clientId = opts.clientId;
        var getTokens = opts.getTokens;
        var saveTokens = opts.saveTokens;
        var fetchFn = opts.fetchFn || defaultFetch();
        // v3.9.49: the refresh in flight, if any. Two callers
        // refreshing at once used to POST the same refresh token
        // twice; Spotify rotates the refresh token, so the second
        // POST got invalid_grant and the old code wiped the fresh
        // tokens the first POST had just saved. Callers now share
        // one refresh, so the token endpoint is hit once per
        // expiry and a loser can never wipe a winner's tokens.
        var refreshPromise = null;

        async function doRefresh(tokens) {
            try {
                var ex = await refreshTokens({ clientId: clientId, refreshToken: tokens.refreshToken, fetchFn: fetchFn });
                var next = tokensFromExchange(ex, tokens.refreshToken);
                await saveTokens(next);
                return next.accessToken;
            } catch (e) {
                // v3.9.49: a failed refresh must NOT destroy the
                // link. Before this, ANY failure (a transient
                // network blip, a Spotify 5xx, a rate limit) called
                // saveTokens(null), deleting the refresh token
                // from IndexedDB: the next load found no tokens,
                // the player showed "not linked", and only a full
                // re-link restored it. That is what Bruce hit
                // after every server update: the stored access
                // token is an hour old by reload time, so the
                // first API call at load refreshes, and any
                // failure at that moment killed the link for good.
                // Only a definitive rejection clears the stored
                // tokens: invalid_grant (refresh token revoked or
                // expired) or invalid_client (Spotify no longer
                // recognises the client ID). Anything else keeps
                // the stored tokens, so the next call retries
                // with the same refresh token instead of forcing
                // a re-link.
                if (e && (e.error === 'invalid_grant' || e.error === 'invalid_client')) {
                    await saveTokens(null);
                }
                return null;
            }
        }

        async function ensureToken(forceRefresh) {
            var tokens = await getTokens();
            if (!tokens || !tokens.accessToken) return null;
            if (!forceRefresh && tokens.expiresAt && tokens.expiresAt - Date.now() > 60000) {
                return tokens.accessToken;
            }
            if (!tokens.refreshToken) return null;
            if (refreshPromise) return refreshPromise;
            // The finally() wrapper settles after the refresh and
            // clears the slot first, so a caller arriving just
            // after the refresh reads the fresh tokens from the
            // store and returns them without refreshing again.
            refreshPromise = doRefresh(tokens);
            refreshPromise = refreshPromise.finally(function () { refreshPromise = null; });
            return refreshPromise;
        }

        async function api(path, options) {
            options = options || {};
            var token = await ensureToken(false);
            if (!token) throw new Error('Spotify is not linked.');
            var res = await fetchFn(API_BASE + path, {
                method: options.method || 'GET',
                headers: {
                    'Authorization': 'Bearer ' + token,
                    'Content-Type': 'application/json'
                },
                body: options.body !== undefined ? JSON.stringify(options.body) : undefined
            });
            if (res.status === 401 && !options._retried) {
                token = await ensureToken(true);
                if (!token) throw new Error('Spotify is not linked.');
                res = await fetchFn(API_BASE + path, {
                    method: options.method || 'GET',
                    headers: {
                        'Authorization': 'Bearer ' + token,
                        'Content-Type': 'application/json'
                    },
                    body: options.body !== undefined ? JSON.stringify(options.body) : undefined
                });
            }
            if (!res.ok) {
                throw new Error('Spotify API error ' + res.status + ' on ' + path);
            }
            if (res.status === 204) return null;
            // Read as text first so a non-JSON body (a stale token,
            // a proxy error page, a plain-text reply) produces a
            // diagnosable error instead of a bare JSON parse failure.
            // A command (PUT/POST/DELETE) that returns 2xx has
            // succeeded even if Spotify sent back a plain-text body
            // instead of the usual empty 204: the shuffle endpoint
            // does this for the Web Playback SDK device (200 with a
            // short plain-text body). Only a data read (GET) needs
            // JSON, so only a GET throws here.
            var text = await res.text();
            try {
                return JSON.parse(text);
            } catch (e) {
                if ((options.method || 'GET') !== 'GET') return null;
                throw new Error('Spotify API returned non-JSON on ' + path + ' (status ' + res.status + '): ' + String(text || '').slice(0, 120));
            }
        }

        // v3.9.51: Spotify's February 2026 Web API migration
        // renamed the playlist contents endpoint from
        // /playlists/{id}/tracks to /playlists/{id}/items (the old
        // path now answers 403 Forbidden for Development Mode
        // apps) and moved each entry's track object from `track`
        // to `item`. trackOf reads either shape, and
        // normalizePlaylistItems copies `item` onto `track` so
        // existing readers of a page keep working unchanged.
        function trackOf(entry) {
            if (!entry) return null;
            return entry.item || entry.track || null;
        }

        function normalizePlaylistItems(data) {
            var entries = (data && data.items) || [];
            for (var i = 0; i < entries.length; i++) {
                var t = trackOf(entries[i]);
                if (t && !entries[i].track) entries[i].track = t;
            }
            return data;
        }

        return {
            ensureToken: ensureToken,
            api: api,
            getProfile: function () { return api('/me'); },
            getPlaylists: function (limit) {
                return api('/me/playlists?limit=' + (limit || 50));
            },
            // Liked Songs, newest first. One page (50) is the
            // filler pool; the URIs are shuffled client-side.
            getLikedTrackUris: async function (limit) {
                var data = await api('/me/tracks?limit=' + (limit || 50));
                var uris = [];
                var items = (data && data.items) || [];
                for (var i = 0; i < items.length; i++) {
                    if (items[i].track && items[i].track.uri) uris.push(items[i].track.uri);
                }
                return uris;
            },
            // v3.9.33 (Spotify tester): the track picker needs
            // names/artists, not just URIs, and the tester needs
            // the live playback state. Both are plain GETs through
            // the same api() helper, so they get the same token
            // refresh and 401 retry as every other call.
            getLikedTracks: function (limit) {
                return api('/me/tracks?limit=' + (limit || 50));
            },
            // v3.9.51: reads the /items endpoint (see trackOf
            // above) and normalizes the page so callers can keep
            // reading each entry's `track`.
            getPlaylistTracks: async function (playlistId, limit, offset) {
                var q = '/playlists/' + encodeURIComponent(playlistId) + '/items?limit=' + (limit || 50);
                if (offset) q += '&offset=' + offset;
                return normalizePlaylistItems(await api(q));
            },
            // v3.9.47: every track URI in a playlist, in playlist
            // order, across as many pages as it takes (100 per
            // page). The filler used to play a playlist by handing
            // Spotify its context_uri, and Spotify replayed the
            // same fixed shuffled order from the top on every
            // restart, so the filler alternated between the first
            // two tracks (see startSpotifyFiller in app.js). The
            // playlist path now fetches the URIs and shuffles them
            // client-side on every start, exactly like the Liked
            // Songs path already does, so a restart can land
            // anywhere in the playlist instead of on the same two
            // tracks. Items with no playable track (unavailable
            // or local-file entries) are skipped, as
            // getLikedTrackUris already does. Stops on the first
            // short page; a defensive page cap keeps a weird API
            // reply from paging forever.
            getPlaylistTrackUris: async function (playlistId) {
                var uris = [];
                var offset = 0;
                var limit = 100;
                for (var page = 0; page < 20; page++) {
                    var data = await api('/playlists/' + encodeURIComponent(playlistId) + '/items?limit=' + limit + '&offset=' + offset);
                    var items = (data && data.items) || [];
                    for (var i = 0; i < items.length; i++) {
                        var tr = trackOf(items[i]);
                        if (tr && tr.uri) uris.push(tr.uri);
                    }
                    if (items.length < limit) break;
                    offset += limit;
                }
                return uris;
            },
            // Current playback state: is_playing, the active
            // device, the track, progress, volume, shuffle/repeat.
            // Returns null when Spotify reports 204 (no active
            // playback at all).
            getPlaybackState: function () {
                return api('/me/player');
            },
            transferPlayback: function (deviceId, play) {
                return api('/me/player', {
                    method: 'PUT',
                    body: { device_ids: [deviceId], play: !!play }
                });
            },
            setShuffle: function (deviceId, on) {
                return api('/me/player/shuffle?state=' + (on ? 'true' : 'false') + '&device_id=' + encodeURIComponent(deviceId), { method: 'PUT' });
            },
            setRepeat: function (deviceId, mode) {
                return api('/me/player/repeat?state=' + encodeURIComponent(mode || 'context') + '&device_id=' + encodeURIComponent(deviceId), { method: 'PUT' });
            },
            playOn: function (deviceId, body) {
                return api('/me/player/play?device_id=' + encodeURIComponent(deviceId), {
                    method: 'PUT',
                    body: body
                });
            },
            // v3.9.41: skip to the next track in the queue. The
            // filler restart uses it when a fresh start replays
            // the track that was playing when the filler stopped
            // (see advanceSpotifyFillerIfStale in app.js): a plain
            // play of the same playlist context starts it from
            // the top again instead of advancing, so the restart
            // has to move on one track itself. Scope
            // user-modify-playback-state is already granted.
            next: function (deviceId) {
                return api('/me/player/next' + (deviceId ? '?device_id=' + encodeURIComponent(deviceId) : ''), { method: 'POST' });
            }
        };
    }

    // v3.9.49: the SDK script load, shared by every wrapper in
    // this page. It used to live per wrapper, so two filler starts
    // racing on a reload (the auto-resume and a dashboard command,
    // say) each appended a script tag and each overwrote
    // window.onSpotifyWebPlaybackSDKReady: the first wrapper's
    // promise never resolved and its start failed with 'Spotify
    // SDK timed out.' after 15 s. One shared load means the second
    // wrapper just waits for the first one's load; a failed load
    // clears the slot so a later start retries it.
    var sdkLoadPromise = null;
    var sdkScriptEl = null;

    function loadSdkShared() {
        if (sdkLoadPromise) return sdkLoadPromise;
        sdkLoadPromise = new Promise(function (resolve, reject) {
            if (typeof window !== 'undefined' && window.Spotify && window.Spotify.Player) { resolve(); return; }
            var done = false;
            var timer = null;
            function ok() { if (!done) { done = true; if (timer) clearTimeout(timer); resolve(); } }
            function fail(msg, code) {
                if (done) return;
                done = true;
                if (timer) clearTimeout(timer);
                sdkLoadPromise = null;
                // Dec 5, 2026: drop the failed script element
                // too, and type the rejection (err.code). The
                // old fail() only cleared the promise slot, so
                // a retry appended a second element chasing
                // the same stalled request while the dead one
                // sat in the page; in Bruce's Dec 5 live test
                // the first filler attempt of the session hit
                // this 15 s timer, the song-end retry and a
                // manual start hit it again identically, and
                // only a tab reload (which wipes the DOM)
                // cured it. Removing the element makes a
                // retry a genuinely fresh fetch, and the code
                // lets the app classify the failure (healable
                // SDK load/connect class) instead of matching
                // the message string.
                if (s.parentNode) s.parentNode.removeChild(s);
                if (sdkScriptEl === s) sdkScriptEl = null;
                var err = new Error(msg);
                err.code = code;
                reject(err);
            }
            window.onSpotifyWebPlaybackSDKReady = ok;
            var s = document.createElement('script');
            sdkScriptEl = s;
            s.src = SDK_PATH;
            s.onerror = function () { fail('Could not load the Spotify SDK.', 'SDK_LOAD_ERROR'); };
            document.head.appendChild(s);
            timer = setTimeout(function () { fail('Spotify SDK timed out.', 'SDK_LOAD_TIMEOUT'); }, 15000);
        });
        return sdkLoadPromise;
    }

    // Web Playback SDK wrapper. The SDK loader is vendored
    // (vendor/spotify-player.js, same origin); it builds an
    // iframe at https://sdk.scdn.co/embedded/index.html, so the
    // server CSP allows that frame host for /player/ only.
    // getOAuthToken is called by the SDK whenever it needs a
    // token; it must call back with a fresh access token.
    function createSdkPlayer(opts) {
        var getOAuthToken = opts.getOAuthToken;
        var volume = (opts.volume === undefined) ? 0.5 : opts.volume;
        var onReady = opts.onReady || function () {};
        var onNotReady = opts.onNotReady || null;
        var onStateChange = opts.onStateChange || function () {};
        var onError = opts.onError || function () {};
        var player = null;
        var deviceId = null;

        function loadSdk() {
            return loadSdkShared();
        }

        // The SDK's own activation call: Spotify documents
        // activateElement() as the step that lets the device
        // produce audible output under the browser's autoplay
        // rules, and it is meant to be called from a user
        // gesture. Without it the device can sit silent while
        // Spotify's servers report it playing. The SDK may
        // refuse (or return nothing) when no gesture is in
        // flight; every failure is swallowed, activation is
        // best-effort and retried on later gestures by the
        // caller.
        function tryActivate() {
            try {
                if (!player || !player.activateElement) return Promise.resolve();
                var p = player.activateElement();
                if (p && p.catch) p.catch(function () {});
            } catch (e) { /* activation is best-effort */ }
            return Promise.resolve();
        }

        // Dec 5, 2026: the vendored SDK's own connect() has
        // no timeout of its own (it resolves only when its
        // iframe answers), so the whole connect — the SDK
        // connect call plus the ready wait — races one
        // deadline. A wedged iframe now produces a typed
        // error the app can heal from instead of an await
        // that never settles.
        var CONNECT_DEADLINE_MS = 10000;

        async function connect() {
            if (player && deviceId) return deviceId;
            if (player) {
                // A previous attempt left a player with no
                // device (its ready never arrived, or it went
                // not_ready): disconnect it before replacing
                // it. Overwriting it in place leaked a
                // connected "Karaoke Player Filler" Connect
                // device per failed attempt.
                try { player.disconnect(); } catch (e) {}
                player = null;
                deviceId = null;
            }
            await loadSdk();
            player = new window.Spotify.Player({
                name: 'Karaoke Player Filler',
                getOAuthToken: function (cb) {
                    Promise.resolve()
                        .then(function () { return getOAuthToken(); })
                        .then(function (t) { cb(t || ''); })
                        .catch(function () { cb(''); });
                },
                volume: volume
            });
            player.addListener('ready', function (e) {
                deviceId = e.device_id;
                onReady(deviceId);
            });
            player.addListener('not_ready', function () {
                // Dec 5, 2026: surface the drop. The app
                // keeps the device id this wrapper handed
                // out (state.spotifyDeviceId); if only the
                // wrapper's internal id is nulled here, the
                // app's fast path keeps handing out the dead
                // id forever and never reconnects. The
                // callback gets the id that just dropped so
                // the app can tell its own device apart from
                // a stale wrapper's late event.
                var droppedId = deviceId;
                deviceId = null;
                if (onNotReady && droppedId) onNotReady(droppedId);
            });
            player.addListener('initialization_error', function (e) { onError('initialization_error: ' + (e && e.message ? e.message : '')); });
            player.addListener('authentication_error', function (e) { onError('authentication_error: ' + (e && e.message ? e.message : '')); });
            player.addListener('account_error', function (e) { onError('account_error: ' + (e && e.message ? e.message : '')); });
            player.addListener('playback_error', function (e) { onError('playback_error: ' + (e && e.message ? e.message : '')); });
            player.addListener('player_state_changed', function (s) { onStateChange(s); });
            var deadlineTimer = null;
            var deadline = new Promise(function (resolve, reject) {
                deadlineTimer = setTimeout(function () {
                    var err = new Error('Spotify player connect timed out.');
                    err.code = 'SDK_CONNECT_TIMEOUT';
                    reject(err);
                }, CONNECT_DEADLINE_MS);
            });
            var readyWait = (async function () {
                var ok = await player.connect();
                if (!ok) {
                    var err = new Error('Could not connect the Spotify player.');
                    err.code = 'SDK_CONNECT_FAILED';
                    throw err;
                }
                // The 'ready' event delivers the device id;
                // wait briefly for it before returning.
                for (var i = 0; i < 50 && !deviceId; i++) {
                    await new Promise(function (r) { setTimeout(r, 100); });
                }
                if (!deviceId) {
                    var err2 = new Error('Spotify player did not become ready.');
                    err2.code = 'SDK_NOT_READY';
                    throw err2;
                }
                return deviceId;
            })();
            var id;
            try {
                id = await Promise.race([readyWait, deadline]);
            } catch (e) {
                // A failed connect discards the half-built
                // player (disconnect first): leaving it in
                // place leaked its Connect device, and the
                // next attempt must start from a clean slate
                // anyway (the app's heal rebuilds the whole
                // wrapper on this failure class).
                try { player.disconnect(); } catch (e2) {}
                player = null;
                deviceId = null;
                throw e;
            } finally {
                if (deadlineTimer) clearTimeout(deadlineTimer);
            }
            // Attempt activation as soon as the device exists;
            // if the browser wants a real gesture first, the
            // app re-attempts on pointer/key presses.
            tryActivate();
            return id;
        }

        return {
            connect: connect,
            getDeviceId: function () { return deviceId; },
            pause: function () { if (player) return player.pause().catch(function () {}); return Promise.resolve(); },
            resume: function () { if (player) return player.resume().catch(function () {}); return Promise.resolve(); },
            activateElement: tryActivate,
            setVolume: function (v) { if (player) return player.setVolume(v).catch(function () {}); return Promise.resolve(); },
            // v3.9.33 (Spotify tester): read-only probes so the
            // tester can show the SDK's own volume and live
            // state next to what /me/player reports. The SDK's
            // getCurrentState is how the tester learns whether
            // the position is actually advancing while Spotify
            // says "playing". Both resolve to null when the
            // player is not connected; neither changes playback.
            getVolume: function () { if (player) return player.getVolume().catch(function () { return null; }); return Promise.resolve(null); },
            getCurrentState: function () { if (player) return player.getCurrentState().catch(function () { return null; }); return Promise.resolve(null); },
            disconnect: function () {
                if (player) { player.disconnect(); player = null; deviceId = null; }
                return Promise.resolve();
            }
        };
    }

    var api = {
        AUTH_URL: AUTH_URL,
        TOKEN_URL: TOKEN_URL,
        API_BASE: API_BASE,
        SDK_PATH: SDK_PATH,
        SCOPES: SCOPES,
        setRedirectUri: setRedirectUri,
        getRedirectUri: getRedirectUri,
        generateVerifier: generateVerifier,
        generateState: generateState,
        challengeFor: challengeFor,
        buildAuthUrl: buildAuthUrl,
        beginLinkFlow: beginLinkFlow,
        exchangeCode: exchangeCode,
        refreshTokens: refreshTokens,
        tokensFromExchange: tokensFromExchange,
        shuffleUris: shuffleUris,
        createClient: createClient,
        createSdkPlayer: createSdkPlayer
    };
    // REDIRECT_URI stays readable as a property (the player reads
    // KaraokeSpotify.REDIRECT_URI), but it must reflect the value
    // set later via setRedirectUri(), so it is a live getter, not
    // the snapshot the factory started with.
    Object.defineProperty(api, 'REDIRECT_URI', {
        enumerable: true,
        get: function () { return REDIRECT_URI; }
    });
    return api;
});
