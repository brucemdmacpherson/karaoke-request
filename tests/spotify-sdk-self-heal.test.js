// Tests for the Spotify SDK self-heal (Dec 5, 2026, Bruce
// live on v3.9.61): the first filler attempt of the session
// hit "Spotify SDK timed out.", the pre-load was cancelled,
// the song-end retry and a later manual start timed out
// identically, and the system left dead air until Bruce
// reloaded the player tab, after which staging took ~1.6 s
// and every start confirmed playing. The diagnosis, from
// the code (see the diagnosis write-up):
//
// - The timeout is the SDK *script load* (a 15 s timer in
//   loadSdkShared), not connect() and not the play call.
// - The pre-load starts 10 s before the fire point, so a
//   cold first load can never finish inside its own window.
// - A failed load cleared only the promise slot: the dead
//   <script> element stayed in the page, and every retry
//   re-entered the identical chain changing no condition,
//   so nothing recovered in-session. Only the reload,
//   which wipes the DOM, cured it.
// - Two latent wedges nearby: state.spotifyDeviceId was
//   never cleared when the SDK dropped the device (the
//   wrapper nulled only its own internal id), so the app
//   handed out a dead device id forever; and a connect()
//   that failed after constructing its Spotify.Player left
//   it connected, leaking a "Karaoke Player Filler" device
//   per failed attempt (the vendored connect() also has no
//   timeout of its own, so a wedged iframe hung forever).
//
// The fix, pinned here:
// - lib/spotify.js: load failures are typed (err.code) and
//   remove the failed script element, so a retry is a fresh
//   fetch; connect() races one 10 s deadline, disconnects a
//   stale player before replacing it and on any failure,
//   surfaces not_ready (with the dropped id) and the
//   account_error / playback_error events.
// - app.js: a staging failure in the typed SDK class gets
//   ONE automatic heal per start chain (disconnect, clear,
//   rebuild through ensureSpotifyPlayer) and re-runs the
//   whole staging body, so every gate and land-time
//   re-check still applies; a second failure is the hard
//   stop and surfaces exactly as before. not_ready clears
//   the app-side device id and logs "sdk not ready".
// - Diagnostics: "filler sdk heal start / ok / failed" and
//   "filler sdk not ready" lines distinguish a healed start
//   from a clean one.
//
// Lib tests use the real lib with stubbed window/document
// (the spotify-link-restore seam); app tests extract the
// real functions into a vm (the filler-playing-confirmed
// seam). Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PLAYER_DIR = path.join(__dirname, '..', 'public', 'player');
const APP_JS = fs.readFileSync(path.join(PLAYER_DIR, 'app.js'), 'utf8');
const LIB_SPOTIFY = fs.readFileSync(path.join(PLAYER_DIR, 'lib', 'spotify.js'), 'utf8');
const LIB_PATH = path.join(PLAYER_DIR, 'lib', 'spotify.js');

const realSetTimeout = global.setTimeout;
const sleep = (ms) => new Promise(r => realSetTimeout(r, ms));

// A fresh copy of the lib per test: the shared script load
// is module state, and one test's load must not leak into
// the next.
function freshSpotify() {
    delete require.cache[require.resolve(LIB_PATH)];
    return require(LIB_PATH);
}

// Compress the timers the wrapper arms so the failure
// paths run in milliseconds: opts.long squashes the 15 s
// load watchdog and the 10 s connect deadline to 15 ms;
// opts.poll squashes the 100 ms ready poll to ~0 (used on
// its own for the not-ready test, where the deadline must
// NOT beat the ready wait). The runner's own timers are
// untouched apart from delays the wrapper itself requested.
function accelerateTimers(t, opts) {
    opts = opts || { long: true };
    global.setTimeout = (fn, ms, ...args) => {
        let d = ms;
        if (opts.long && ms >= 10000) d = 15;
        else if (opts.poll && ms === 100) d = 0;
        // Keep the handle REFERENCED (PR F rider 2): unref'ing the
        // mocked watchdog timers let Node exit with the test's
        // promise still pending, so Node 22 cancelled all 10
        // self-heal tests. Referenced timers keep the event loop
        // alive until the squashed watchdog actually fires.
        return realSetTimeout(fn, d, ...args);
    };
    t.after(() => { global.setTimeout = realSetTimeout; });
}

function stubDom(t, win) {
    const realWindow = global.window;
    const realDocument = global.document;
    const appended = [];
    const head = {
        children: [],
        appendChild(el) { el.parentNode = head; head.children.push(el); appended.push(el); },
        removeChild(el) {
            const i = head.children.indexOf(el);
            if (i >= 0) head.children.splice(i, 1);
            el.parentNode = null;
        }
    };
    global.window = win;
    global.document = {
        createElement: () => ({ src: '', onerror: null, parentNode: null }),
        head
    };
    t.after(() => { global.window = realWindow; global.document = realDocument; });
    return { appended, head };
}

class WorkingPlayer {
    constructor(opts) { this.opts = opts; this.listeners = {}; }
    addListener(name, cb) { this.listeners[name] = cb; }
    connect() {
        if (this.listeners.ready) this.listeners.ready({ device_id: 'dev-good' });
        return Promise.resolve(true);
    }
    activateElement() { return Promise.resolve(); }
    disconnect() {}
}

// --- the script load: typed timeout, element cleanup, fresh retry --------------

test('a script load timeout is typed, removes the failed element, and a retry fetches fresh', async (t) => {
    accelerateTimers(t);
    const Spotify = freshSpotify();
    const dom = stubDom(t, {});
    const sdk = Spotify.createSdkPlayer({
        getOAuthToken: async () => 'tok',
        onReady: () => {}, onStateChange: () => {}, onError: () => {}
    });
    // The SDK never arrives: the ready callback never fires.
    await assert.rejects(sdk.connect(), (e) => {
        assert.strictEqual(e.message, 'Spotify SDK timed out.', 'the message is unchanged');
        assert.strictEqual(e.code, 'SDK_LOAD_TIMEOUT', 'the failure is typed for the heal classifier');
        return true;
    });
    assert.strictEqual(dom.appended.length, 1, 'one script element was appended');
    assert.strictEqual(dom.head.children.length, 0, 'the failed element was removed from the page');

    // The retry must be a genuinely fresh load: a second
    // element, not the dead one reused.
    const p2 = sdk.connect();
    await sleep(10);
    assert.strictEqual(dom.appended.length, 2, 'the retry appended a fresh script element');
    global.window.Spotify = { Player: WorkingPlayer };
    global.window.onSpotifyWebPlaybackSDKReady();
    assert.strictEqual(await p2, 'dev-good', 'the retried load connects');
    // Source pins for the cleanup and the typing.
    assert.ok(LIB_SPOTIFY.includes('parentNode.removeChild(s)'), 'the failed script element is removed');
    assert.ok(LIB_SPOTIFY.includes("err.code = code"), 'load failures carry a typed code');
});

// --- the connect: bounded, and a failure leaves no device behind ---------------

test('a wedged SDK connect() is bounded by the deadline and disconnects the half-built player', async (t) => {
    accelerateTimers(t);
    const Spotify = freshSpotify();
    const events = [];
    class WedgedPlayer {
        constructor(opts) { this.opts = opts; this.listeners = {}; events.push('construct:wedged'); }
        addListener(name, cb) { this.listeners[name] = cb; }
        connect() { return new Promise(() => {}); } // the iframe never answers
        disconnect() { events.push('disconnect:wedged'); }
    }
    class GoodPlayer extends WorkingPlayer {
        constructor(opts) { super(opts); events.push('construct:good'); }
    }
    stubDom(t, { Spotify: { Player: WedgedPlayer } });
    const sdk = Spotify.createSdkPlayer({
        getOAuthToken: async () => 'tok',
        onReady: () => {}, onStateChange: () => {}, onError: () => {}
    });
    await assert.rejects(sdk.connect(), (e) => {
        assert.strictEqual(e.code, 'SDK_CONNECT_TIMEOUT', 'a wedged connect produces the typed deadline error');
        return true;
    });
    assert.deepStrictEqual(events, ['construct:wedged', 'disconnect:wedged'],
        'the half-built player was disconnected, not left connected');
    global.window.Spotify = { Player: GoodPlayer };
    assert.strictEqual(await sdk.connect(), 'dev-good', 'the retry connects on a fresh player');
    assert.deepStrictEqual(events, ['construct:wedged', 'disconnect:wedged', 'construct:good'],
        'the replacement was built only after the wedged player was disconnected');
});

test('a connect whose ready never arrives is typed, disconnects, and re-entry replaces cleanly', async (t) => {
    accelerateTimers(t, { poll: true });
    const Spotify = freshSpotify();
    let disconnects = 0;
    class NeverReadyPlayer {
        constructor(opts) { this.opts = opts; this.listeners = {}; }
        addListener(name, cb) { this.listeners[name] = cb; }
        connect() { return Promise.resolve(true); } // connects, but no ready event
        disconnect() { disconnects++; }
    }
    stubDom(t, { Spotify: { Player: NeverReadyPlayer } });
    const sdk = Spotify.createSdkPlayer({
        getOAuthToken: async () => 'tok',
        onReady: () => {}, onStateChange: () => {}, onError: () => {}
    });
    await assert.rejects(sdk.connect(), (e) => {
        assert.strictEqual(e.message, 'Spotify player did not become ready.', 'the message is unchanged');
        assert.strictEqual(e.code, 'SDK_NOT_READY', 'the failure is typed');
        return true;
    });
    assert.strictEqual(disconnects, 1, 'the unready player was disconnected on failure');
    assert.strictEqual(sdk.getDeviceId(), null, 'no device id survives the failure');
    // Source pin: connect() disconnects a stale internal
    // player before constructing its replacement (the
    // disconnect-before-replace guard for the re-entry path).
    const connectSrc = LIB_SPOTIFY.slice(LIB_SPOTIFY.indexOf('async function connect()'));
    assert.ok(connectSrc.indexOf('try { player.disconnect(); }') !== -1 &&
        connectSrc.indexOf('try { player.disconnect(); }') < connectSrc.indexOf('player = new window.Spotify.Player'),
        'a stale player is disconnected before the replacement is constructed');
});

test('not_ready surfaces the dropped device id, and account/playback errors reach onError', async (t) => {
    const Spotify = freshSpotify();
    const notReady = [];
    const errors = [];
    let instance = null;
    class CapturingPlayer extends WorkingPlayer {
        constructor(opts) { super(opts); instance = this; }
    }
    stubDom(t, { Spotify: { Player: CapturingPlayer } });
    const sdk = Spotify.createSdkPlayer({
        getOAuthToken: async () => 'tok',
        onReady: () => {},
        onNotReady: (id) => notReady.push(id),
        onStateChange: () => {},
        onError: (m) => errors.push(m)
    });
    assert.strictEqual(await sdk.connect(), 'dev-good');
    assert.ok(instance, 'the player was constructed');
    instance.listeners.not_ready();
    assert.deepStrictEqual(notReady, ['dev-good'], 'onNotReady received the dropped device id');
    assert.strictEqual(sdk.getDeviceId(), null, 'the wrapper internal id is cleared');
    instance.listeners.account_error({ message: 'premium required' });
    instance.listeners.playback_error({ message: 'decode failed' });
    assert.deepStrictEqual(errors, ['account_error: premium required', 'playback_error: decode failed'],
        'account_error and playback_error are wired into onError');
});

// --- the app: heal, hard stop, stale device, gates -----------------------------

function extractBlock(src, startMarker) {
    const start = src.indexOf(startMarker);
    assert.notStrictEqual(start, -1, 'marker not found: ' + startMarker);
    const open = src.indexOf('{', start);
    assert.notStrictEqual(open, -1, 'no opening brace after: ' + startMarker);
    let depth = 0;
    let inSingle = false, inDouble = false, inTemplate = false, inLine = false, inBlock = false, esc = false;
    for (let i = open; i < src.length; i++) {
        const ch = src[i], next = src[i + 1];
        if (inLine) { if (ch === '\n') inLine = false; continue; }
        if (inBlock) { if (ch === '*' && next === '/') { inBlock = false; i++; } continue; }
        if (inSingle) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '\'') inSingle = false; continue; }
        if (inDouble) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inDouble = false; continue; }
        if (inTemplate) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '`') inTemplate = false; continue; }
        if (ch === '/' && next === '/') { inLine = true; continue; }
        if (ch === '/' && next === '*') { inBlock = true; continue; }
        if (ch === '\'') { inSingle = true; continue; }
        if (ch === '"') { inDouble = true; continue; }
        if (ch === '`') { inTemplate = true; continue; }
        if (ch === '{') depth++;
        if (ch === '}') { depth--; if (depth === 0) return src.slice(start, i + 1); }
    }
    throw new Error('unbalanced braces after: ' + startMarker);
}

function timeoutError() {
    const e = new Error('Spotify SDK timed out.');
    e.code = 'SDK_LOAD_TIMEOUT';
    return e;
}

// behaviour scripts for the fake SDK factory: each entry is
// consumed by one createSdkPlayer call, in order.
//   { fail: err }              connect() rejects with err
//   { device: 'dev-x', onConnect: fn }  connect() succeeds
function makeHealHarness(behaviours, stateExtra) {
    const logs = [];
    const statuses = [];
    const wrappers = [];
    const clientCalls = { transfer: 0, liked: 0 };
    const client = {
        ensureToken: async () => 'tok',
        transferPlayback: async () => { clientCalls.transfer++; },
        setShuffle: async () => {},
        setRepeat: async () => {},
        getLikedTrackUris: async () => { clientCalls.liked++; return ['spotify:track:a', 'spotify:track:b']; },
        getPlaylistTrackUris: async () => []
    };
    const factory = {
        createSdkPlayer: (opts) => {
            const b = behaviours[wrappers.length];
            assert.ok(b, 'the factory was asked for more wrappers than the script provides');
            const w = {
                opts,
                disconnectCalls: 0,
                disconnect() { w.disconnectCalls++; return Promise.resolve(); },
                resume() { return Promise.resolve(); },
                pause() { return Promise.resolve(); },
                connect: async () => {
                    if (b.fail) throw b.fail;
                    if (b.onConnect) b.onConnect();
                    opts.onReady(b.device);
                    return b.device;
                }
            };
            wrappers.push(w);
            return w;
        },
        shuffleUris: (u) => u.slice()
    };
    const state = Object.assign({
        filler: true,
        current: null,
        loadingQueueId: null,
        volume: 0.9,
        spotifyTokens: { accessToken: 'x' },
        spotifyProfile: { product: 'premium' },
        spotifyPlayer: null,
        spotifyDeviceId: null,
        spotifyFillerPlaying: false,
        fillerStopLatch: false,
        settings: { spotifyPlaylistId: '' }
    }, stateExtra || {});
    const SRCS = [
        extractBlock(APP_JS, 'function fillerKindForLog() {'),
        extractBlock(APP_JS, 'function fillerSourceForLog() {'),
        extractBlock(APP_JS, 'function fillerLog(event, detail) {'),
        extractBlock(APP_JS, 'function isSdkHealableError(e) {'),
        extractBlock(APP_JS, 'async function healSpotifySdk(err) {'),
        extractBlock(APP_JS, 'async function ensureSpotifyPlayer() {'),
        extractBlock(APP_JS, 'async function stageSpotifyFiller(forPreload, forLoadWindow, startGen) {')
    ];
    const ctx = vm.createContext({
        state,
        window: { KaraokeSpotify: factory },
        loadLog: (event, detail) => logs.push({ event, detail }),
        spotifyClient: () => client,
        refreshSpotifyProfile: async () => {},
        spotifyPremiumOk: () => true,
        spotifyPlanState: () => 'premium',
        spotifyPlaylistName: () => '',
        shuffleArray: (a) => a,
        spotifyFillerStatus: (text) => statuses.push(text),
        spotifySetStatus: () => {},
        onSpotifyPlayerState: () => {},
        armSpotifyGestureActivation: () => {},
        Promise
    });
    vm.runInContext(
        "let fillerStartSource = 'auto-start (song ended)';\n" +
        "let lastSpotifyFillerTrackUri = '';\n" +
        'let spotifyHealAttempted = false;\nlet fillerStartGen = 0;\n' + SRCS.join('\n') +
        '\nthis.__stage = (forPreload, forLoadWindow, startGen) => stageSpotifyFiller(forPreload, forLoadWindow, typeof startGen === \'number\' ? startGen : fillerStartGen); this.__ensure = ensureSpotifyPlayer;' +
        '\nthis.__getHealFlag = () => spotifyHealAttempted;' +
        '\nthis.__setHealFlag = (v) => { spotifyHealAttempted = v; };', ctx);
    return { ctx, state, logs, statuses, wrappers, clientCalls, stage: ctx.__stage, ensure: ctx.__ensure };
}

const healStarts = (h) => h.logs.filter(l => l.event === 'filler sdk heal start');

test('a first start whose SDK load times out heals once and stages', async () => {
    const h = makeHealHarness([{ fail: timeoutError() }, { device: 'dev-healed' }]);
    const staged = await h.stage(false);
    assert.ok(staged, 'the healed start staged');
    assert.strictEqual(staged.deviceId, 'dev-healed', 'the staged start rides the rebuilt player');
    assert.strictEqual(h.wrappers.length, 2, 'exactly the failed wrapper and the rebuilt one');
    assert.strictEqual(healStarts(h).length, 1, 'exactly one heal was attempted');
    assert.ok(healStarts(h)[0].detail.includes('reason=SDK_LOAD_TIMEOUT'), 'the heal start names the failure class');
    assert.ok(healStarts(h)[0].detail.includes('source=auto-start (song ended)'), 'the heal start names the source');
    const ok = h.logs.filter(l => l.event === 'filler sdk heal ok');
    assert.strictEqual(ok.length, 1, 'the heal success is logged');
    assert.ok(/stagingMs=\d+/.test(ok[0].detail), 'the heal success carries its timing');
    assert.ok(!h.logs.some(l => l.event === 'filler error'), 'a healed failure is not surfaced as an error');
    assert.strictEqual(h.state.spotifyPlayer, h.wrappers[1], 'the rebuilt wrapper is the live one');
    assert.strictEqual(h.state.spotifyDeviceId, 'dev-healed');
    assert.strictEqual(h.ctx.__getHealFlag(), false, 'the successful connect re-armed the heal for a later failure');
});

test('a second failure hard-stops after exactly one heal, and the song-end retry cannot stack another', async () => {
    const h = makeHealHarness([
        { fail: timeoutError() }, { fail: timeoutError() }, // first start + its heal
        { fail: timeoutError() },                            // the song-end retry's own attempt
        { fail: timeoutError() }, { device: 'dev-late' }     // a fresh manual start + its heal
    ]);
    assert.strictEqual(await h.stage(false), null, 'the first start fails');
    assert.strictEqual(h.wrappers.length, 2, 'the start and its one heal rebuild');
    assert.strictEqual(healStarts(h).length, 1, 'one heal for the first start');
    const failed = h.logs.filter(l => l.event === 'filler sdk heal failed');
    assert.strictEqual(failed.length, 1, 'the failed heal is logged');
    assert.ok(failed[0].detail.includes('error=Spotify SDK timed out.'), 'the heal failure names the error');
    assert.ok(h.logs.some(l => l.event === 'filler error' && l.detail.includes('Spotify SDK timed out.')),
        'the failure then surfaces exactly as it did before the heal existed');
    assert.strictEqual(h.ctx.__getHealFlag(), true, 'no successful connect happened, so the heal stays spent');

    // The song-end handler's single retry re-enters the start:
    // it must behave as today (one plain attempt, no heal).
    assert.strictEqual(await h.stage(false), null, 'the retry fails too');
    assert.strictEqual(h.wrappers.length, 3, 'the retry made its own attempt but no heal rebuild');
    assert.strictEqual(healStarts(h).length, 1, 'the retry did not stack a second heal');

    // A fresh manual start re-arms the heal (setFiller(true)
    // clears the flag; pinned by source below).
    h.ctx.__setHealFlag(false);
    const staged = await h.stage(false);
    assert.ok(staged && staged.deviceId === 'dev-late', 'the fresh start heals and stages');
    assert.strictEqual(healStarts(h).length, 2, 'the re-armed heal ran for the fresh start');
    const setFillerSrc = extractBlock(APP_JS, 'async function setFiller(on) {');
    assert.ok(setFillerSrc.includes('spotifyHealAttempted = false;'),
        'setFiller (the manual / dashboard start path) re-arms the heal');
});

test('failures outside the SDK load/connect class never heal', async () => {
    const apiErr = new Error('Spotify API error 500 on /me/player');
    const h1 = makeHealHarness([{ fail: apiErr }]);
    assert.strictEqual(await h1.stage(false), null, 'the API failure still fails the start');
    assert.strictEqual(h1.wrappers.length, 1, 'no heal rebuild was attempted');
    assert.strictEqual(healStarts(h1).length, 0, 'no heal for an API error');
    assert.ok(h1.logs.some(l => l.event === 'filler error'), 'the failure surfaces as before');

    const grantErr = new Error('Spotify token request failed (400): invalid_grant');
    grantErr.code = 'invalid_grant';
    const h2 = makeHealHarness([{ fail: grantErr }]);
    assert.strictEqual(await h2.stage(false), null, 'the token failure still fails the start');
    assert.strictEqual(h2.wrappers.length, 1, 'no heal rebuild for a token failure');
    assert.strictEqual(healStarts(h2).length, 0, 'no heal for a token-class failure');
});

test('not_ready clears the stale device id so the next start reconnects, and a stale event is ignored', async () => {
    const h = makeHealHarness([{ device: 'dev-old' }, { device: 'dev-new' }]);
    assert.strictEqual(await h.ensure(), 'dev-old');
    assert.strictEqual(h.state.spotifyDeviceId, 'dev-old');
    // A late event for an id the state does not hold (an old
    // wrapper dropping after a newer connect) must not clear
    // the live connection.
    h.wrappers[0].opts.onNotReady('dev-older');
    assert.strictEqual(h.state.spotifyDeviceId, 'dev-old', 'the stale event changed nothing');
    assert.ok(!h.logs.some(l => l.event === 'filler sdk not ready'), 'the stale event is not logged');
    // The live device drops: the app-side pair clears, the
    // drop is logged, and the next ensure reconnects instead
    // of handing the dead id out of the fast path forever.
    h.wrappers[0].opts.onNotReady('dev-old');
    assert.strictEqual(h.state.spotifyDeviceId, null, 'the dead device id is cleared');
    assert.strictEqual(h.state.spotifyPlayer, null, 'the dropped wrapper is cleared');
    assert.strictEqual(h.wrappers[0].disconnectCalls, 1, 'the dropped wrapper was disconnected');
    const nr = h.logs.filter(l => l.event === 'filler sdk not ready');
    assert.strictEqual(nr.length, 1, 'the drop is logged once');
    assert.ok(nr[0].detail.includes('device=dev-old'), 'the line names the dropped device');
    assert.strictEqual(await h.ensure(), 'dev-new', 'the next start reconnected with a fresh device');
    assert.strictEqual(h.wrappers.length, 2, 'a new wrapper was built for the reconnect');
});

test('a heal racing a karaoke load still abandons at the land-time re-check, and never touches the stop latch', async () => {
    const h = makeHealHarness([
        { fail: timeoutError() },
        { device: 'dev-healed', onConnect: () => { h.state.current = { item: { queueId: 'q1', title: 'Singer Song' } }; } }
    ], { fillerStopLatch: true });
    const staged = await h.stage(false);
    assert.strictEqual(staged, null, 'the healed staging abandoned when a track had loaded meanwhile');
    assert.strictEqual(h.clientCalls.transfer, 1, 'the healed attempt ran its staging steps');
    assert.strictEqual(h.clientCalls.liked, 0, 'the land-time re-check stopped it before the play spec was built');
    assert.ok(h.logs.some(l => l.event === 'filler sdk heal ok'), 'the heal itself succeeded; the abandon is the re-check');
    assert.strictEqual(h.state.fillerStopLatch, true, 'the stop latch survived the heal untouched');
    const healSrc = extractBlock(APP_JS, 'async function healSpotifySdk(err) {');
    assert.ok(!healSrc.includes('fillerStopLatch'), 'the heal never touches the stop latch');
    assert.ok(!healSrc.includes('spotifyTokens'), 'the heal never touches the stored tokens');
});

test('the heal also runs for a pre-load staging, and a failed heal there stays silent as staging does', async () => {
    const ok = makeHealHarness([{ fail: timeoutError() }, { device: 'dev-pre' }]);
    const staged = await ok.stage(true);
    assert.ok(staged && staged.deviceId === 'dev-pre', 'the pre-load staging healed and staged');
    assert.strictEqual(healStarts(ok).length, 1, 'the heal ran inside the pre-load staging');
    assert.ok(!ok.logs.some(l => l.event === 'filler error'), 'no error line from a healed pre-load');

    const bad = makeHealHarness([{ fail: timeoutError() }, { fail: timeoutError() }]);
    assert.strictEqual(await bad.stage(true), null, 'the pre-load staging still fails after its one heal');
    assert.strictEqual(healStarts(bad).length, 1, 'the pre-load got exactly one heal');
    assert.ok(bad.logs.some(l => l.event === 'filler sdk heal failed'), 'the failed heal is in the log');
    assert.ok(!bad.logs.some(l => l.event === 'filler error'), 'a pre-load failure logs no error line (suppressed as today)');
    assert.strictEqual(bad.statuses.length, 0, 'a pre-load failure sets no filler status (suppressed as today)');
});
