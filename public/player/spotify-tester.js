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
// Routing instrumentation: the tester also lists every device
// Spotify knows about (GET /me/player/devices), marks which one
// is this tab's SDK device and which one is active, and shows the
// SDK player's own volume and whether its position is actually
// advancing. That is the gap Bruce hit: Spotify reported playing
// on the SDK device ("Karaoke Filler Player") and the tab was not
// muted and the machine was on the speakers (karaoke audio plays fine
// in this same tab), yet nothing came out. The SDK device IS the
// right target, it plays through the browser out of the machine's
// default output, so when it reports playing but renders nothing
// the fault is inside the Spotify SDK path, and the verdict box
// in section 2 says exactly that instead of leaving it hidden.
//
// Delay instrumentation: every API call is timed (send to
// response) in the call log, and a Test Play run is timestamped
// step by step (command sent, Spotify answered, SDK first
// reported playing, state read back) in the timeline in
// section 6, so the slow hop is visible instead of guessed.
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
    // The shared formatter (lib/timefmt.js, loaded before
    // this script; Dec 14, 2026 consolidation).
    function fmtClock(ms) {
        return window.KaraokeTimefmt.formatClockMs(ms);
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
    var sdkVolume = null;   // 0..1 from the SDK's own getVolume(), null = not read yet
    var sdkPositionMs = null;
    var sdkDurationMs = null;
    var sdkStateEvents = 0; // player_state_changed events seen
    var sdkPositionAdvanced = false; // a later position sample was bigger while playing: the SDK is rendering
    var sdkPositionSamples = 0;      // getCurrentState() samples taken while playing
    var sdkLastPositionMs = null;
    var sdkPollTimer = null; // interval polling getCurrentState() during a Test Play run
    var sdkPollSamplesLeft = 0;
    var lastDevices = null; // GET /me/player/devices result
    var probeCtx = null;    // probe AudioContext (NOT the SDK's own context): shows whether this tab may make sound
    var probeState = 'not created yet';
    var selectedUri = '';
    var selectedLabel = '';
    var lastPlaybackState = null; // last GET /me/player result (null = 204/none)

    // --- Test Play timeline -----------------------------------------
    // performance.now() timestamps for one Test Play run, so the
    // slow hop is visible: command sent, Spotify answered, SDK
    // first reported playing, state read back. The call log times
    // each individual API round-trip; the timeline times the run.
    var runStart = null;    // performance.now() at Test Play click
    var timeline = [];      // {label, at (ms since run start), wall}
    var runFirstPlayingLogged = false;
    var runTransferMs = null;
    var runPlayMs = null;

    function nowMs() {
        return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    }

    function timelineStep(label) {
        if (runStart === null) return;
        timeline.push({ label: label, at: nowMs() - runStart, wall: new Date() });
        renderTimeline();
    }

    function fmtMs(ms) {
        if (ms === null || ms === undefined || isNaN(ms)) return '-';
        if (ms < 1000) return Math.round(ms) + ' ms';
        return (ms / 1000).toFixed(1) + ' s';
    }

    function renderTimeline() {
        var list = $('timelineList');
        list.innerHTML = '';
        if (!timeline.length) {
            list.appendChild(el('li', 'No Test Play run yet.'));
            return;
        }
        timeline.forEach(function (step, i) {
            var li = document.createElement('li');
            li.appendChild(el('span', step.wall.toLocaleTimeString(), 't'));
            li.appendChild(el('span', step.label + '  '));
            li.appendChild(el('span', '+' + fmtMs(step.at) + ' since Test Play clicked' +
                (i > 0 ? ' (+' + fmtMs(step.at - timeline[i - 1].at) + ' since previous step)' : ''), 'ms'));
            list.appendChild(li);
        });
        var summary = $('timelineSummary');
        if (timeline.length) {
            var total = timeline[timeline.length - 1].at;
            var bits = ['Run total so far: ' + fmtMs(total) + '.'];
            if (runTransferMs !== null) bits.push('Transfer round-trip: ' + fmtMs(runTransferMs) + '.');
            if (runPlayMs !== null) bits.push('Play round-trip: ' + fmtMs(runPlayMs) + '.');
            var firstPlaying = null;
            timeline.forEach(function (s) { if (firstPlaying === null && s.label.indexOf('SDK first reported playing') === 0) firstPlaying = s.at; });
            if (firstPlaying !== null) bits.push('Click to SDK first playing: ' + fmtMs(firstPlaying) + '.');
            summary.textContent = bits.join(' ');
        }
    }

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
                    ? 'ERROR: ' + e.error + (e.ms !== null && e.ms !== undefined ? ' (after ' + fmtMs(e.ms) + ')' : '')
                    : 'status ' + e.status + (e.statusText ? ' ' + e.statusText : '') +
                        (e.ms !== null && e.ms !== undefined ? ' - ' + fmtMs(e.ms) + ' round-trip' : '');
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
        var t0 = nowMs();
        var res;
        try {
            res = await fetch(url, opts);
        } catch (err) {
            addLog({ kind: 'api', method: method, url: label, body: redact(opts.body || ''), ms: Math.round(nowMs() - t0), error: err && err.message ? err.message : String(err) });
            throw err;
        }
        // Clone before anyone reads the body, so api() can still
        // read the original (res.text() / res.json()).
        var raw = '';
        try { raw = await res.clone().text(); } catch (err) { raw = '(could not read body: ' + (err && err.message ? err.message : err) + ')'; }
        addLog({ kind: 'api', method: method, url: label, body: redact(opts.body || ''), ms: Math.round(nowMs() - t0), status: res.status, statusText: res.statusText || '', rawBody: redact(raw).slice(0, 4000) });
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
        // The flow itself is the shared one
        // (KaraokeSpotify.beginLinkFlow, Dec 14, 2026
        // consolidation): the redirect URI is server instance
        // config, loaded into the lib by init(); with none
        // configured the login cannot work, so say so here.
        // The tester adds its return flag: the player page
        // completes the OAuth callback (the redirect URI is
        // fixed to the player page) and sends the tab back
        // here when the flag is set (v3.9.33).
        var res = await Spotify.beginLinkFlow({
            clientId: clientId,
            extraSession: { 'spotify-tester-return': '1' }
        });
        if (res.ok) return;
        if (res.reason === 'no-redirect-uri') {
            setLinkStatus('Spotify is not configured on this server. This installation\u2019s redirect URI should be ' + window.location.origin + '/player/' + ': register it in your Spotify developer app and set SPOTIFY_REDIRECT_URI in the server .env (or set SITE_URL to this address) to match, then reload this page.');
        } else if (res.reason === 'no-crypto') {
            setLinkStatus('Spotify login needs a secure (HTTPS) page: ' + (res.error && res.error.message ? res.error.message : res.error));
        }
    }

    async function unlinkSpotify() {
        await disconnectSdk();
        await saveTokens(null);
        await saveProfile(null);
        lastPlaybackState = null;
        lastDevices = null;
        updateDevicesUI();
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
                updateRoutingVerdict();
                refreshSdkVolume();
                refreshDevices();
            },
            onStateChange: function (s) {
                sdkLastState = s;
                sdkStateEvents++;
                var track = s && s.track_window && s.track_window.current_track;
                // Position is the only in-browser proof the SDK is
                // rendering audio: a playing SDK whose position
                // never moves is silent even though Spotify says
                // "playing". Events alone do not prove it, the SDK
                // only fires them on state changes, so the
                // getCurrentState() poll during a Test Play run
                // (see pollSdkState) takes the samples that
                // settle it; events feed the same check here.
                if (s && typeof s.position === 'number') {
                    sdkPositionMs = s.position;
                    if (typeof s.duration === 'number') sdkDurationMs = s.duration;
                    if (sdkLastPositionMs !== null && s.position > sdkLastPositionMs && !s.paused) sdkPositionAdvanced = true;
                    sdkLastPositionMs = s.position;
                }
                if (s && !s.paused && runStart !== null && !runFirstPlayingLogged) {
                    runFirstPlayingLogged = true;
                    timelineStep('SDK first reported playing (position ' + fmtClock(sdkPositionMs) + ')');
                }
                logSdkEvent('player_state_changed', (s ? (s.paused ? 'paused' : 'playing') : 'no state') +
                    (track ? ' - ' + ((track.artists || []).map(function (a) { return a.name; }).join(', ') + ' - ' + track.name) : '') +
                    (typeof sdkPositionMs === 'number' ? ' (position ' + fmtClock(sdkPositionMs) + ')' : ''));
                updateSdkUI();
                updateRoutingVerdict();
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
        stopSdkPoll();
        if (sdkPlayer) {
            try { await sdkPlayer.disconnect(); } catch (e) {}
            sdkPlayer = null;
        }
        sdkDeviceId = null;
        sdkReady = false;
        sdkLastState = null;
        sdkVolume = null;
        sdkPositionMs = null;
        sdkDurationMs = null;
        sdkStateEvents = 0;
        sdkPositionAdvanced = false;
        sdkPositionSamples = 0;
        sdkLastPositionMs = null;
        logSdkEvent('disconnect', 'SDK device disconnected.');
        updateSdkUI();
        updateAudioBanner();
        updateRoutingVerdict();
        updateDevicesUI();
    }

    // --- device list (GET /me/player/devices) ------------------------
    // Shows every device Spotify knows about, so the routing
    // question is answered from Spotify's own list instead of a
    // guess: which one is this tab's SDK device, which one is
    // active, and what volume Spotify reports for each.
    async function refreshDevices() {
        if (!tokens) return;
        try {
            var data = await spotifyClient().api('/me/player/devices');
            lastDevices = (data && data.devices) || [];
        } catch (e) {
            lastDevices = null;
            setLinkStatus('Could not list Spotify devices: ' + (e && e.message ? e.message : e));
        }
        updateDevicesUI();
    }

    function updateDevicesUI() {
        var list = $('deviceList');
        list.innerHTML = '';
        if (!lastDevices) {
            list.appendChild(el('li', 'No device list fetched yet. Hit "Refresh device list".'));
            return;
        }
        if (!lastDevices.length) {
            list.appendChild(el('li', 'Spotify reports no devices at all.'));
            return;
        }
        lastDevices.forEach(function (d) {
            var li = document.createElement('li');
            var text = (d.name || '(unnamed device)') + ' - ' + (d.type || '?') +
                (d.volume_percent !== undefined && d.volume_percent !== null ? ' - volume ' + d.volume_percent + '%' : '') +
                (d.id ? ' - ' + String(d.id).slice(0, 8) + '...' : '');
            li.appendChild(el('span', text));
            if (d.id && d.id === sdkDeviceId) li.appendChild(el('span', '  [THIS TAB\'S SDK DEVICE]', 'tag'));
            if (d.is_active) li.appendChild(el('span', '  [ACTIVE - Spotify is playing here]', 'tag'));
            list.appendChild(li);
        });
    }

    // --- SDK volume / state probes ------------------------------------
    async function refreshSdkVolume() {
        if (!sdkPlayer) { sdkVolume = null; updateSdkUI(); return; }
        try {
            var v = await sdkPlayer.getVolume();
            sdkVolume = (typeof v === 'number') ? v : null;
        } catch (e) { sdkVolume = null; }
        updateSdkUI();
    }

    // One live read of the SDK's own state (position, paused).
    // Used by "Refresh SDK state" and by the poll during a run.
    async function readSdkState() {
        if (!sdkPlayer) return null;
        var s = null;
        try { s = await sdkPlayer.getCurrentState(); } catch (e) { s = null; }
        if (!s) return null;
        sdkLastState = s;
        sdkStateEvents++;
        if (typeof s.position === 'number') {
            sdkPositionMs = s.position;
            if (typeof s.duration === 'number') sdkDurationMs = s.duration;
            if (sdkLastPositionMs !== null && s.position > sdkLastPositionMs && !s.paused) sdkPositionAdvanced = true;
            sdkLastPositionMs = s.position;
        }
        return s;
    }

    async function refreshSdkState() {
        if (!sdkPlayer) { setTestPlayStatus('Connect the SDK device first.'); return; }
        ensureProbeCtx();
        await refreshSdkVolume();
        var s = await readSdkState();
        if (s) {
            logSdkEvent('state read', (s.paused ? 'paused' : 'playing') + ' (position ' + fmtClock(sdkPositionMs) + ')');
        } else {
            logSdkEvent('state read', 'SDK returned no state.');
        }
        updateSdkUI();
        updateRoutingVerdict();
    }

    // During a Test Play run the SDK only fires
    // player_state_changed on state changes, not on every
    // position tick, so a playing SDK can sit silent with no
    // further events. Poll getCurrentState() once a second for
    // up to 15 s: if the position moves while playing, the SDK
    // is rendering; if it never moves, the SDK is stuck.
    function startSdkPoll() {
        stopSdkPoll();
        sdkPositionSamples = 0;
        sdkPollSamplesLeft = 15;
        sdkPollTimer = setInterval(async function () {
            if (sdkPollSamplesLeft <= 0) { stopSdkPoll(); return; }
            sdkPollSamplesLeft--;
            var s = await readSdkState();
            if (s && !s.paused) sdkPositionSamples++;
            updateSdkUI();
            updateRoutingVerdict();
            if (sdkPositionAdvanced) {
                logSdkEvent('position poll', 'SDK position is advancing (' + fmtClock(sdkPositionMs) + '): the SDK is rendering audio.');
                stopSdkPoll();
            } else if (sdkPollSamplesLeft <= 0) {
                logSdkEvent('position poll', 'SDK position never advanced after 15 s of polling while Spotify says playing: the SDK is not rendering audio.');
            }
        }, 1000);
    }

    function stopSdkPoll() {
        if (sdkPollTimer) { clearInterval(sdkPollTimer); sdkPollTimer = null; }
    }

    // --- tab audio probe ----------------------------------------------
    // A throwaway AudioContext in this tab: it is NOT the SDK's
    // own audio path, it only shows whether the browser lets
    // this tab make sound at all. Created on a user gesture, so
    // a 'suspended' state here means the browser is blocking
    // audio in this tab. Karaoke/CDG audio already plays in
    // this tab, so expect 'running'; a suspended probe would
    // be surprising and worth reporting.
    function ensureProbeCtx() {
        if (probeCtx) { probeState = probeCtx.state; updateSdkUI(); return; }
        try {
            var AC = window.AudioContext || window.webkitAudioContext;
            if (!AC) { probeState = 'not available in this browser'; updateSdkUI(); return; }
            probeCtx = new AC();
            probeState = probeCtx.state;
            probeCtx.addEventListener('statechange', function () {
                probeState = probeCtx.state;
                updateSdkUI();
            });
        } catch (e) {
            probeState = 'could not create: ' + (e && e.message ? e.message : e);
        }
        updateSdkUI();
    }

    async function resumeProbeCtx() {
        ensureProbeCtx();
        if (probeCtx) {
            try { await probeCtx.resume(); } catch (e) {}
            probeState = probeCtx.state;
            logSdkEvent('audio probe resumed', 'Tab AudioContext state is now ' + probeCtx.state + '.');
            updateSdkUI();
        }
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
            updateRoutingVerdict();
            await refreshDevices();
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
    // in the call log with its raw response, and every step is
    // timestamped in the section 6 timeline, so a super-delayed
    // start shows which hop was slow: the transfer round-trip,
    // the play round-trip, the SDK taking seconds to report
    // playing, or the state read-back. The position poll runs
    // while the track plays: if the SDK's position never moves,
    // the SDK is rendering nothing even though Spotify says
    // "playing", and the verdict in section 2 says so.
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
        // Fresh run: reset the timeline, the SDK render tracking
        // (a new track starts at position 0), and the probe.
        runStart = nowMs();
        timeline = [];
        runFirstPlayingLogged = false;
        runTransferMs = null;
        runPlayMs = null;
        sdkPositionAdvanced = false;
        sdkPositionSamples = 0;
        sdkLastPositionMs = null;
        sdkPositionMs = null;
        timelineStep('Test Play clicked');
        ensureProbeCtx();
        renderTimeline();
        setTestPlayStatus('Connecting the SDK device in this tab...');
        var deviceId = await connectSdk();
        if (!deviceId) {
            timelineStep('SDK connect failed');
            setTestPlayStatus('Could not connect the SDK device. See the call log.');
            return;
        }
        timelineStep('SDK device ready');
        setTestPlayStatus('Transferring playback to this tab\'s SDK device (' + deviceId.slice(0, 8) + '...)...');
        var t0 = nowMs();
        try {
            await spotifyClient().transferPlayback(deviceId, false);
        } catch (e) {
            runTransferMs = Math.round(nowMs() - t0);
            timelineStep('Transfer FAILED after ' + fmtMs(runTransferMs));
            setTestPlayStatus('Transfer failed: ' + (e && e.message ? e.message : e) + ' See the call log.');
            return;
        }
        runTransferMs = Math.round(nowMs() - t0);
        timelineStep('Transfer response received (' + fmtMs(runTransferMs) + ' round-trip)');
        setTestPlayStatus('Playing the track on the SDK device...');
        t0 = nowMs();
        try {
            await spotifyClient().playOn(deviceId, { uris: [uri] });
        } catch (e) {
            runPlayMs = Math.round(nowMs() - t0);
            timelineStep('Play FAILED after ' + fmtMs(runPlayMs));
            setTestPlayStatus('Play failed: ' + (e && e.message ? e.message : e) + ' See the call log.');
            return;
        }
        runPlayMs = Math.round(nowMs() - t0);
        timelineStep('Play response received (' + fmtMs(runPlayMs) + ' round-trip)');
        startSdkPoll();
        setTestPlayStatus('Play command sent. Reading back /me/player to see where the audio went...');
        timelineStep('Waiting 1.5 s before reading state back (deliberate pause, not delay)');
        await sleep(1500);
        timelineStep('State refresh sent');
        await refreshState();
        timelineStep('State refresh received');
        await refreshSdkVolume();
        updateRoutingVerdict();
        setTestPlayStatus('Done. Check the banner above, the routing verdict in section 2, and the timeline in section 6: they say plainly which device Spotify is playing on, whether the SDK is rendering audio, and which hop was slow.');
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
        else if (profile.product) { plan.textContent = profile.product + ' - playback needs Premium'; plan.className = 'bad'; }
        // v3.9.120: a blank product is Spotify not reporting
        // a plan (the February 2026 Development Mode shape),
        // not a free account; the old fallback printed
        // "free" for exactly the accounts it could not see.
        else { plan.textContent = 'not reported by Spotify (the SDK will judge)'; plan.className = ''; }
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
        var vol = $('statSdkVolume');
        if (sdkVolume === null || sdkVolume === undefined) {
            vol.textContent = sdkPlayer ? 'not read yet (hit "Refresh SDK state")' : '-';
            vol.className = '';
        } else {
            vol.textContent = Math.round(sdkVolume * 100) + '%' + (sdkVolume === 0 ? ' - MUTED AT THE SDK: this alone explains silence' : '');
            vol.className = sdkVolume === 0 ? 'bad' : 'good';
        }
        var pos = $('statSdkPosition');
        if (sdkPositionMs === null || sdkPositionMs === undefined) {
            pos.textContent = '-';
            pos.className = '';
        } else {
            pos.textContent = fmtClock(sdkPositionMs) + ' / ' + fmtClock(sdkDurationMs) +
                ' (' + sdkPositionSamples + ' position sample' + (sdkPositionSamples === 1 ? '' : 's') + ' while playing)';
            pos.className = '';
        }
        var rend = $('statSdkRendering');
        if (!sdkPlayer) { rend.textContent = '-'; rend.className = ''; }
        else if (!sdkLastState || sdkLastState.paused) {
            rend.textContent = sdkPositionAdvanced ? 'YES, earlier (position advanced while playing)' : 'not playing right now';
            rend.className = '';
        } else if (sdkPositionAdvanced) {
            rend.textContent = 'YES - position is advancing (' + fmtClock(sdkPositionMs) + '), the SDK is rendering audio';
            rend.className = 'good';
        } else if (sdkPositionSamples >= 3 || sdkStateEvents >= 2) {
            rend.textContent = 'NO - SDK says playing but its position has not advanced (' + fmtClock(sdkPositionMs) + ' after ' + sdkPositionSamples + ' samples): the SDK is rendering nothing';
            rend.className = 'bad';
        } else {
            rend.textContent = 'unknown yet - waiting for position samples (polling for up to 15 s after Test Play)';
            rend.className = '';
        }
        var probe = $('statAudioProbe');
        probe.textContent = probeState + (probeCtx ? ' (a probe AudioContext in this tab, not the SDK\'s own audio path)' : '');
        probe.className = probeState === 'running' ? 'good' : (probeState === 'suspended' ? 'bad' : '');
        $('connectSdkBtn').disabled = sdkReady;
        $('disconnectSdkBtn').disabled = !sdkPlayer;
    }

    // The routing verdict: the one box that answers Bruce's
    // question. The SDK device IS the right target, it is this
    // Chrome tab and Chrome plays out of the machine's default
    // output (the speakers), so "playing on Karaoke Filler
    // Player" is not the wrong device. When Spotify says
    // playing on the SDK device and the SDK's position never
    // advances, the fault is inside the Spotify SDK path: the
    // tab is not muted and karaoke audio plays fine in this
    // same tab, so the SDK is rendering nothing while claiming
    // to play. That gap, not the device choice, is the bug.
    function updateRoutingVerdict() {
        var box = $('routingVerdict');
        var s = lastPlaybackState;
        if (!s) {
            box.className = 'idle';
            box.textContent = 'No playback state yet. Hit "Refresh State" or "Test Play".';
            return;
        }
        var activeId = s.device && s.device.id;
        var activeName = (s.device && s.device.name) || '(unknown device)';
        var isSdk = !!(sdkDeviceId && activeId === sdkDeviceId);
        if (!s.is_playing) {
            box.className = 'idle';
            box.textContent = 'Spotify is PAUSED on "' + activeName + '". Nothing is playing right now, so there is no routing problem to diagnose.';
            return;
        }
        if (!isSdk) {
            box.className = 'bad';
            box.textContent = 'WRONG DEVICE: Spotify is playing on "' + activeName + '", not on this tab\'s SDK device. The correct target for a show is this tab\'s SDK device ("Karaoke Player Filler" in Spotify\'s device list): it is this Chrome tab, and Chrome plays out of the machine\'s default output. Hit "Test Play" to move playback here.';
            return;
        }
        if (sdkVolume === 0) {
            box.className = 'bad';
            box.textContent = 'RIGHT DEVICE, MUTED AT THE SDK: Spotify is playing on this tab\'s SDK device, which is the correct target (this Chrome tab, out of the machine\'s default output), but the SDK volume is 0%. Turn the SDK volume up.';
            return;
        }
        if (sdkLastState && !sdkLastState.paused && !sdkPositionAdvanced && (sdkPositionSamples >= 3 || sdkStateEvents >= 2)) {
            box.className = 'bad';
            box.textContent = 'RIGHT DEVICE, SDK IS NOT RENDERING: Spotify is playing on this tab\'s SDK device, which is the correct target (this Chrome tab, out of the machine\'s default output), and the SDK agrees it is playing, but its position has not advanced (stuck at ' + fmtClock(sdkPositionMs) + '). The SDK is rendering no audio. This tab is not muted and karaoke audio plays fine in this same tab, so the fault is inside the Spotify SDK path, not the machine, the speakers, or the tab.';
            return;
        }
        if (sdkPositionAdvanced) {
            box.className = 'good';
            box.textContent = 'AUDIO PATH CHECKS OUT: Spotify is playing on this tab\'s SDK device, which is the correct target (this Chrome tab, out of the machine\'s default output), and the SDK position is advancing, so the SDK is rendering audio. If you still hear nothing, check the SDK volume above and the machine speaker volume.';
            return;
        }
        box.className = 'idle';
        box.textContent = 'Spotify is playing on this tab\'s SDK device, which is the correct target (this Chrome tab, out of the machine\'s default output). The SDK has not reported enough position samples yet to confirm it is rendering: hit "Refresh SDK state" or run "Test Play" and watch the "SDK rendering audio?" row.';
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
            updateRoutingVerdict();
            return;
        }
        var activeId = s.device && s.device.id;
        var activeName = (s.device && s.device.name) || '(unknown device)';
        if (!s.is_playing) {
            banner.className = 'idle';
            banner.textContent = 'Spotify is PAUSED on "' + activeName + '". Nothing is playing right now.';
            updateRoutingVerdict();
            return;
        }
        if (!sdkDeviceId) {
            banner.className = 'bad';
            banner.textContent = 'Spotify is PLAYING on "' + activeName + '", but this tab has no SDK device connected yet, so no audio can come out of this tab. Hit "Connect SDK device" or "Test Play".';
            updateRoutingVerdict();
            return;
        }
        if (activeId !== sdkDeviceId) {
            banner.className = 'bad';
            banner.textContent = 'AUDIO IS ELSEWHERE: Spotify is playing on "' + activeName + '", NOT on this tab\'s SDK device. That is why the player thinks it is playing but you hear nothing here. Hit "Test Play" to transfer playback to this tab\'s SDK device.';
            updateRoutingVerdict();
            return;
        }
        banner.className = 'good';
        banner.textContent = 'Playing on THIS tab\'s SDK device ("' + activeName + '"). This is the correct target: the SDK device is this Chrome tab, and Chrome plays out of the machine\'s default output. If you still hear nothing, check the SDK volume and the "SDK rendering audio?" row in section 2: the SDK can report playing while rendering nothing.';
    }

    // --- init ---------------------------------------------------------
    async function init() {
        // The Spotify redirect URI is server instance config
        // (SPOTIFY_REDIRECT_URI in the server .env), served by
        // GET /api/config like the player page does.
        try {
            var cfgRes = await fetch('/api/config');
            if (cfgRes.ok) {
                var cfg = await cfgRes.json();
                if (cfg && cfg.spotifyRedirectUri) Spotify.setRedirectUri(cfg.spotifyRedirectUri);
            }
        } catch (e) { /* no config: the link flow says so when used */ }
        updateLinkUI();
        updateSdkUI();
        updatePlaybackUI();
        updateRoutingVerdict();
        updateDevicesUI();
        renderLog();
        renderTimeline();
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
            await refreshSdkVolume();
        }
        // Refresh the token countdown once a minute.
        setInterval(updateLinkUI, 60000);
    }

    $('linkBtn').addEventListener('click', linkSpotify);
    $('unlinkBtn').addEventListener('click', unlinkSpotify);
    $('refreshProfileBtn').addEventListener('click', refreshProfile);
    $('connectSdkBtn').addEventListener('click', function () { ensureProbeCtx(); connectSdk(); });
    $('disconnectSdkBtn').addEventListener('click', disconnectSdk);
    $('refreshSdkBtn').addEventListener('click', refreshSdkState);
    $('refreshDevicesBtn').addEventListener('click', refreshDevices);
    $('resumeAudioBtn').addEventListener('click', resumeProbeCtx);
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
        refreshDevices: refreshDevices,
        refreshSdkState: refreshSdkState,
        getSdkDeviceId: function () { return sdkDeviceId; },
        getCallLog: function () { return callLog; },
        getTimeline: function () { return timeline; },
        getSdkRendering: function () { return { positionMs: sdkPositionMs, advanced: sdkPositionAdvanced, samples: sdkPositionSamples, volume: sdkVolume }; }
    };

    init();
})();
