// Spotify tester (v3.9.33): a standalone diagnostic page for the
// "player thinks it is playing but nothing comes out" problem.
// The player decides it is playing because it sent the play command;
// the sound only comes out of the device Spotify is actually
// playing on, which is the Web Playback SDK device in the operator
// tab. This page shows, live: the linked account, the SDK device
// in THIS tab, the current playback state from GET /me/player, and
// a raw log of every Spotify API call (request + status + raw
// response body). If Spotify is playing on a different device than
// the SDK device, the banner at the top says so plainly.
//
// It reuses the player's own helpers (window.KaraokeSpotify and
// window.KaraokeDB): same IndexedDB tokens/profile/client ID, same
// PKCE link flow, same API client and SDK wrapper. It does not
// touch the filler playback path; the operator tab's filler is
// untouched by anything here.
(function () {
    'use strict';

    var DB = window.KaraokeDB;
    var Spotify = window.KaraokeSpotify;

    function $(id) { return document.getElementById(id); }
    function el(tag, text, cls) {
        var n = document.createElement(tag);
        if (text !== undefined && text !== null) n.textContent = text;
        if (cls) n.className = cls;
        return n;
    }
    function fmtClock(ms) {
        if (ms === null || ms === undefined || isNaN(ms)) return '-';
        var total = Math.floor(ms / 1000);
        return Math.floor(total / 60) + ':' + String(total % 60).padStart(2, '0');
    }
    function fmtTime(ts) {
        if (!ts) return '-';
        return new Date(ts).toLocaleTimeString();
    }
    function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

    // --- state ------------------------------------------------------
    var tokens = null;      // {accessToken, refreshToken, expiresAt}
    var profile = null;     // {displayName, email, product}
    var clientId = '';
    var sdkPlayer = null;
    var sdkDeviceId = null;
    var sdkReady = false;
    var sdkLastState = null;
    var selectedUri = '';
    var selectedLabel = '';
    var lastPlaybackState = null; // last GET /me/player result (null = 204/none)

    // --- call log ---------------------------------------------------
    // Every Spotify request goes through loggingFetch, which clones
    // the response and reads the clone, so the raw body is captured
    // without consuming the body the api() helper needs. Token
    // values are redacted before anything is rendered: the log
    // shows that a token call happened and what Spotify answered,
    // never the token itself.
    var callLog = [];

    function redact(text) {
        if (!text) return text;
        return String(text)
            .replace(/("(?:access_token|refresh_token|code|code_verifier)"\s*:\s*")[^"]*(")/g, '$1[redacted]$2')
            .replace(/(access_token|refresh_token|code|code_verifier)=[^&\s"]*/g, '$1=[redacted]');
    }

    function addLog(entry) {
        entry.at = new Date();
        callLog.unshift(entry);
        if (callLog.length > 200) callLog.length = 200;
        renderLog();
    }

    function renderLog() {
        var list = $('callLog');
        list.innerHTML = '';
        if (!callLog.length) {
            list.appendChild(el('li', 'No calls yet.'));
            return;
        }
        callLog.forEach(function (e) {
            var li = document.createElement('li');
            if (e.kind === 'sdk') li.className = 'sdk-event';
            li.appendChild(el('span', e.at.toLocaleTimeString(), 't'));
            if (e.kind === 'sdk') {
                li.appendChild(el('span', 'SDK event: ' + e.label, 'req'));
                if (e.detail) li.appendChild(el('div', e.detail, 'resp'));
            } else {
                li.appendChild(el('span', (e.method || 'GET') + ' ' + e.url, 'req'));
                if (e.body !== undefined && e.body !== null && e.body !== '') {
                    li.appendChild(el('div', 'request body: ' + e.body, 'resp'));
                }
                var status = el('div', '', e.error ? 'err' : 'ok');
                status.textContent = e.error
                    ? 'ERROR: ' + e.error
                    : 'status ' + e.status + (e.statusText ? ' ' + e.statusText : '');
                li.appendChild(status);
                if (e.rawBody !== undefined && e.rawBody !== null && e.rawBody !== '') {
                    li.appendChild(el('div', 'raw response body: ' + e.rawBody, 'resp'));
                } else if (!e.error) {
                    li.appendChild(el('div', 'raw response body: (empty)', 'resp'));
                }
            }
            list.appendChild(li);
        });
    }

    function logSdkEvent(label, detail) {
        addLog({ kind: 'sdk', label: label, detail: detail || '' });
    }

    async function loggingFetch(url, opts) {
        opts = opts || {};
        var method = opts.method || 'GET';
        var label = String(url).replace('https://api.spotify.com/v1', '').replace('https://accounts.spotify.com', 'accounts.spotify.com');
        var res;
        try {
            res = await fetch(url, opts);
        } catch (err) {
            addLog({ kind: 'api', method: method, url: label, body: redact(opts.body || ''), error: err && err.message ? err.message : String(err) });
            throw err;
        }
        // Clone before anyone reads the body, so api() can still
        // read the original (res.text() / res.json()).
        var raw = '';
        try { raw = await res.clone().text(); } catch (err) { raw = '(could not read body: ' + (err && err.message ? err.message : err) + ')'; }
        addLog({ kind: 'api', method: method, url: label, body: redact(opts.body || ''), status: res.status, statusText: res.statusText || '', rawBody: redact(raw).slice(0, 4000) });
        return res;
    }

    // --- Spotify client (same helpers as the player) ----------------
    function spotifyClient() {
        return Spotify.createClient({
            clientId: clientId,
            getTokens: async function () { return tokens; },
            saveTokens: saveTokens,
            fetchFn: loggingFetch
        });
    }

    async function saveTokens(next) {
        tokens = next;
        try { await DB.setMeta('spotifyTokens', next || null); } catch (e) {}
        updateLinkUI();
    }

    async function saveProfile(next) {
        profile = next;
        try { await DB.setMeta('spotifyProfile', next || null); } catch (e) {}
        updateLinkUI();
    }

    // --- link / unlink (same PKCE flow as the player) ---------------
    async function linkSpotify() {
        if (!clientId) {
            setLinkStatus('Enter your Spotify Client ID in the player settings first (player page, Spotify section).');
            return;
        }
        var verifier = Spotify.generateVerifier();
        var stateParam = Spotify.generateState();
        var challenge;
        try {
            challenge = await Spotify.challengeFor(verifier);
        } catch (e) {
            setLinkStatus('Spotify login needs a secure (HTTPS) page: ' + (e && e.message ? e.message : e));
            return;
        }
        try {
            sessionStorage.setItem('spotify-pkce-verifier', verifier);
            sessionStorage.setItem('spotify-oauth-state', stateParam);
            // v3.9.33: the player page completes the OAuth callback
            // (the redirect URI is fixed to the player page) and
            // sends the tab back here when this flag is set.
            sessionStorage.setItem('spotify-tester-return', '1');
        } catch (e) {}
        location.href = Spotify.buildAuthUrl({ clientId: clientId, state: stateParam, challenge: challenge });
    }

    async function unlinkSpotify() {
        await disconnectSdk();
        await saveTokens(null);
        await saveProfile(null);
        lastPlaybackState = null;
        updatePlaybackUI();
        updateAudioBanner();
        setLinkStatus('Spotify account unlinked.');
    }

    async function refreshProfile() {
        if (!tokens) { setLinkStatus('Spotify is not linked.'); return; }
        try {
            var me = await spotifyClient().getProfile();
            await saveProfile({ displayName: me.display_name || '', email: me.email || '', product: me.product || '' });
            setLinkStatus('Account refreshed.');
        } catch (e) {
            setLinkStatus('Could not read the account: ' + (e && e.message ? e.message : e));
        }
    }

    // --- SDK device (this tab) --------------------------------------
    async function connectSdk() {
        if (sdkPlayer && sdkDeviceId) return sdkDeviceId;
        if (!tokens) {
            setLinkStatus('Link Spotify first: the SDK device needs a token.');
            return null;
        }
        var client = spotifyClient();
        sdkPlayer = Spotify.createSdkPlayer({
            getOAuthToken: async function () {
                var t = await client.ensureToken();
                return t || '';
            },
            volume: 0.9,
            onReady: function (deviceId) {
                sdkDeviceId = deviceId;
                sdkReady = true;
                logSdkEvent('ready', 'device_id ' + deviceId);
                updateSdkUI();
                updateAudioBanner();
            },
            onStateChange: function (s) {
                sdkLastState = s;
                var track = s && s.track_window && s.track_window.current_track;
                logSdkEvent('player_state_changed', (s ? (s.paused ? 'paused' : 'playing') : 'no state') +
                    (track ? ' - ' + ((track.artists || []).map(function (a) { return a.name; }).join(', ') + ' - ' + track.name) : ''));
                updateSdkUI();
            },
            onError: function (msg) {
                logSdkEvent('error', msg);
                setLinkStatus('Spotify player: ' + msg);
            }
        });
        try {
            var id = await sdkPlayer.connect();
            sdkDeviceId = id;
            sdkReady = true;
            updateSdkUI();
            updateAudioBanner();
            return id;
        } catch (e) {
            logSdkEvent('error', 'connect failed: ' + (e && e.message ? e.message : e));
            setLinkStatus('Could not connect the Spotify SDK device: ' + (e && e.message ? e.message : e));
            sdkPlayer = null;
            updateSdkUI();
            return null;
        }
    }

    async function disconnectSdk() {
        if (sdkPlayer) {
            try { await sdkPlayer.disconnect(); } catch (e) {}
            sdkPlayer = null;
        }
        sdkDeviceId = null;
        sdkReady = false;
        sdkLastState = null;
        logSdkEvent('disconnect', 'SDK device disconnected.');
        updateSdkUI();
        updateAudioBanner();
    }

    // --- playback state ---------------------------------------------
    async function refreshState() {
        if (!tokens) {
            setLinkStatus('Spotify is not linked.');
            return null;
        }
        try {
            var state = await spotifyClient().getPlaybackState();
            lastPlaybackState = state; // null = 204, no active playback
            updatePlaybackUI();
            updateAudioBanner();
            return state;
        } catch (e) {
            setLinkStatus('Could not read playback state: ' + (e && e.message ? e.message : e));
            return null;
        }
    }

    async function transferPlaybackHere(play) {
        var deviceId = await connectSdk();
        if (!deviceId) return false;
        try {
            await spotifyClient().transferPlayback(deviceId, !!play);
            return true;
        } catch (e) {
            setTestPlayStatus('Transfer failed: ' + (e && e.message ? e.message : e));
            return false;
        }
    }

    // Test Play: transfer playback to THIS tab's SDK device, then
    // play the chosen track on it, then read back /me/player so the
    // banner shows where the audio actually went. Every step lands
    // in the call log with its raw response.
    async function testPlay() {
        var uri = ($('trackUriInput').value || '').trim() || selectedUri;
        if (!uri) {
            setTestPlayStatus('Pick a track from the list or paste a track URI first.');
            return;
        }
        if (!tokens) {
            setTestPlayStatus('Link Spotify first.');
            return;
        }
        if (profile && profile.product && profile.product !== 'premium') {
            setTestPlayStatus('Note: this account is "' + profile.product + '", not Premium, so the SDK may refuse to play. Trying anyway; the call log will show what Spotify says.');
        }
        setTestPlayStatus('Connecting the SDK device in this tab...');
        var deviceId = await connectSdk();
        if (!deviceId) {
            setTestPlayStatus('Could not connect the SDK device. See the call log.');
            return;
        }
        setTestPlayStatus('Transferring playback to this tab\'s SDK device (' + deviceId.slice(0, 8) + '...)...');
        try {
            await spotifyClient().transferPlayback(deviceId, false);
        } catch (e) {
            setTestPlayStatus('Transfer failed: ' + (e && e.message ? e.message : e) + ' See the call log.');
            return;
        }
        setTestPlayStatus('Playing the track on the SDK device...');
        try {
            await spotifyClient().playOn(deviceId, { uris: [uri] });
        } catch (e) {
            setTestPlayStatus('Play failed: ' + (e && e.message ? e.message : e) + ' See the call log.');
            return;
        }
        setTestPlayStatus('Play command sent. Reading back /me/player to see where the audio went...');
        await sleep(1500);
        await refreshState();
        setTestPlayStatus('Done. Check the banner above: it says plainly which device Spotify is playing on.');
    }

    // --- track picker -------------------------------------------------
    async function loadPlaylists() {
        var sel = $('playlistSel');
        if (!tokens) return;
        try {
            var data = await spotifyClient().getPlaylists(50);
            var current = sel.value;
            sel.innerHTML = '';
            var liked = el('option', 'Liked Songs');
            liked.value = '';
            sel.appendChild(liked);
            ((data && data.items) || []).forEach(function (p) {
                var opt = el('option', (p.name || 'Untitled playlist') + ' (' + (p.tracks ? p.tracks.total : '?') + ' tracks)');
                opt.value = p.id;
                sel.appendChild(opt);
            });
            sel.value = current;
        } catch (e) {
            setLinkStatus('Could not load Spotify playlists: ' + (e && e.message ? e.message : e));
        }
    }

    function trackLabel(track) {
        if (!track) return '';
        var artists = (track.artists || []).map(function (a) { return a.name; }).filter(Boolean).join(', ');
        return artists ? artists + ' - ' + (track.name || '') : (track.name || '');
    }

    async function loadTracks() {
        var playlistId = $('playlistSel').value;
        var list = $('trackResults');
        list.innerHTML = '';
        list.appendChild(el('li', 'Loading...'));
        if (!tokens) {
            list.innerHTML = '';
            list.appendChild(el('li', 'Link Spotify first.'));
            return;
        }
        try {
            var data = playlistId
                ? await spotifyClient().getPlaylistTracks(playlistId, 50)
                : await spotifyClient().getLikedTracks(50);
            var items = (data && data.items) || [];
            list.innerHTML = '';
            if (!items.length) {
                list.appendChild(el('li', 'No tracks found here.'));
                return;
            }
            items.forEach(function (item) {
                var track = item.track || item;
                if (!track || !track.uri) return;
                var li = document.createElement('li');
                li.appendChild(el('div', trackLabel(track)));
                li.appendChild(el('div', track.uri, 'uri'));
                li.addEventListener('click', function () {
                    selectedUri = track.uri;
                    selectedLabel = trackLabel(track);
                    $('trackUriInput').value = track.uri;
                    $('selectedTrackLabel').textContent = selectedLabel;
                    Array.prototype.forEach.call(list.children, function (c) { c.classList.remove('selected'); });
                    li.classList.add('selected');
                });
                list.appendChild(li);
            });
        } catch (e) {
            list.innerHTML = '';
            list.appendChild(el('li', 'Could not load tracks: ' + (e && e.message ? e.message : e)));
        }
    }

    // --- UI -----------------------------------------------------------
    function setLinkStatus(text) { $('linkStatus').textContent = text || ''; }
    function setTestPlayStatus(text) { $('testPlayStatus').textContent = text || ''; }

    function updateLinkUI() {
        var linked = !!tokens;
        $('statAccount').textContent = linked
            ? (profile ? (profile.displayName || profile.email || 'Spotify user') + (profile.email && profile.displayName ? ' (' + profile.email + ')' : '') : 'Linked (account details not loaded yet)')
            : 'Not linked';
        var plan = $('statPlan');
        if (!linked) { plan.textContent = '-'; plan.className = ''; }
        else if (!profile) { plan.textContent = 'unknown (hit "Refresh account")'; plan.className = ''; }
        else if (profile.product === 'premium') { plan.textContent = 'Premium'; plan.className = 'good'; }
        else { plan.textContent = (profile.product || 'free') + ' - playback needs Premium'; plan.className = 'bad'; }
        $('statClientId').textContent = clientId ? clientId.slice(0, 8) + '...' + ' (saved in player settings)' : 'MISSING - enter it in the player settings first';
        $('statClientId').className = clientId ? '' : 'bad';
        $('statToken').textContent = linked ? 'present' : 'absent';
        $('statToken').className = linked ? 'good' : 'bad';
        var exp = $('statTokenExpiry');
        if (!linked || !tokens || !tokens.expiresAt) { exp.textContent = '-'; exp.className = ''; }
        else {
            var msLeft = tokens.expiresAt - Date.now();
            exp.textContent = fmtTime(tokens.expiresAt) + (msLeft > 0 ? ' (in ' + Math.round(msLeft / 60000) + ' min)' : ' (EXPIRED ' + Math.round(-msLeft / 60000) + ' min ago)');
            exp.className = msLeft > 0 ? 'good' : 'bad';
        }
        $('linkBtn').style.display = linked ? 'none' : '';
        $('unlinkBtn').style.display = linked ? '' : 'none';
    }

    function updateSdkUI() {
        var ready = $('statSdkReady');
        ready.textContent = sdkReady ? 'ready' : (sdkPlayer ? 'connecting...' : 'not connected');
        ready.className = sdkReady ? 'good' : '';
        $('statSdkDeviceId').textContent = sdkDeviceId || '-';
        $('statSdkState').textContent = sdkLastState
            ? (sdkLastState.paused ? 'paused' : 'playing') +
                (sdkLastState.track_window && sdkLastState.track_window.current_track
                    ? ' - ' + trackLabel(sdkLastState.track_window.current_track) : '')
            : '-';
        $('connectSdkBtn').disabled = sdkReady;
        $('disconnectSdkBtn').disabled = !sdkPlayer;
    }

    function updatePlaybackUI() {
        var s = lastPlaybackState;
        $('statStateAt').textContent = new Date().toLocaleTimeString();
        if (!s) {
            $('statPlaying').textContent = 'No active playback (Spotify returned 204 / nothing playing)';
            $('statPlaying').className = '';
            $('statActiveDevice').textContent = '-';
            $('statActiveDeviceId').textContent = '-';
            $('statTrack').textContent = '-';
            $('statTrackUri').textContent = '-';
            $('statProgress').textContent = '-';
            $('statVolume').textContent = '-';
            $('statShuffleRepeat').textContent = '-';
            $('stateRaw').textContent = 'No state fetched yet (or Spotify returned 204: nothing is playing anywhere).';
            return;
        }
        var playing = $('statPlaying');
        playing.textContent = s.is_playing ? 'YES - playing' : 'No - paused/stopped';
        playing.className = s.is_playing ? 'good' : '';
        $('statActiveDevice').textContent = (s.device && s.device.name) || '(unknown device)';
        $('statActiveDeviceId').textContent = (s.device && s.device.id) || '-';
        var item = s.item || null;
        $('statTrack').textContent = item ? trackLabel(item) : '-';
        $('statTrackUri').textContent = (item && item.uri) || '-';
        $('statProgress').textContent = fmtClock(s.progress_ms) + ' / ' + fmtClock(item ? item.duration_ms : null);
        $('statVolume').textContent = (s.device && s.device.volume_percent !== undefined && s.device.volume_percent !== null)
            ? s.device.volume_percent + '%' : '-';
        $('statShuffleRepeat').textContent = 'shuffle ' + (s.shuffle_state ? 'on' : 'off') + ' / repeat ' + (s.repeat_state || '-');
        try { $('stateRaw').textContent = JSON.stringify(s, null, 2); }
        catch (e) { $('stateRaw').textContent = String(s); }
    }

    // The whole point of this page: say plainly where the audio
    // went. The SDK device in this tab is the only device that
    // makes sound here; anything else is silence in this room.
    function updateAudioBanner() {
        var banner = $('audioBanner');
        var s = lastPlaybackState;
        if (!s) {
            banner.className = 'idle';
            banner.textContent = 'Spotify reports no active playback. Nothing is playing anywhere.';
            return;
        }
        var activeId = s.device && s.device.id;
        var activeName = (s.device && s.device.name) || '(unknown device)';
        if (!s.is_playing) {
            banner.className = 'idle';
            banner.textContent = 'Spotify is PAUSED on "' + activeName + '". Nothing is playing right now.';
            return;
        }
        if (!sdkDeviceId) {
            banner.className = 'bad';
            banner.textContent = 'Spotify is PLAYING on "' + activeName + '", but this tab has no SDK device connected yet, so no audio can come out of this tab. Hit "Connect SDK device" or "Test Play".';
            return;
        }
        if (activeId !== sdkDeviceId) {
            banner.className = 'bad';
            banner.textContent = 'AUDIO IS ELSEWHERE: Spotify is playing on "' + activeName + '", NOT on this tab\'s SDK device. That is why the player thinks it is playing but you hear nothing here. Hit "Test Play" to transfer playback to this tab\'s SDK device.';
            return;
        }
        banner.className = 'good';
        banner.textContent = 'Playing on THIS tab\'s SDK device ("' + activeName + '"). If you still hear nothing, the problem is volume, the speaker, or the browser, not which device Spotify picked.';
    }

    // --- init ---------------------------------------------------------
    async function init() {
        updateLinkUI();
        updateSdkUI();
        updatePlaybackUI();
        renderLog();
        try { tokens = await DB.getMeta('spotifyTokens'); } catch (e) { tokens = null; }
        try { profile = await DB.getMeta('spotifyProfile'); } catch (e) { profile = null; }
        try { clientId = (await DB.getSetting('settings:spotifyClientId', '')) || ''; } catch (e) { clientId = ''; }
        updateLinkUI();
        if (tokens) {
            if (!profile) await refreshProfile();
            await loadPlaylists();
            await refreshState();
            // Connect this tab's SDK device so the device section
            // is live on arrival; it only registers a device, it
            // does not move playback or start anything.
            await connectSdk();
        }
        // Refresh the token countdown once a minute.
        setInterval(updateLinkUI, 60000);
    }

    $('linkBtn').addEventListener('click', linkSpotify);
    $('unlinkBtn').addEventListener('click', unlinkSpotify);
    $('refreshProfileBtn').addEventListener('click', refreshProfile);
    $('connectSdkBtn').addEventListener('click', connectSdk);
    $('disconnectSdkBtn').addEventListener('click', disconnectSdk);
    $('refreshStateBtn').addEventListener('click', refreshState);
    $('transferBtn').addEventListener('click', async function () {
        setTestPlayStatus('Transferring playback to this tab\'s SDK device...');
        if (await transferPlaybackHere(true)) {
            await sleep(1000);
            await refreshState();
            setTestPlayStatus('Transfer sent. Check the banner: it says which device Spotify is playing on now.');
        }
    });
    $('loadTracksBtn').addEventListener('click', loadTracks);
    $('testPlayBtn').addEventListener('click', testPlay);
    $('clearLogBtn').addEventListener('click', function () { callLog = []; renderLog(); });
    $('trackUriInput').addEventListener('input', function () {
        selectedUri = ($('trackUriInput').value || '').trim();
        if (selectedUri) $('selectedTrackLabel').textContent = selectedUri;
    });

    window.__spotifyTester = {
        refreshState: refreshState,
        testPlay: testPlay,
        connectSdk: connectSdk,
        getSdkDeviceId: function () { return sdkDeviceId; },
        getCallLog: function () { return callLog; }
    };

    init();
})();
