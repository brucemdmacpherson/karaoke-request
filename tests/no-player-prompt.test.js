// Regression: the no-player prompt never fired in the
// Dec 7, 2026 v3.9.69 live test (Village Idiot, dashboard at
// /admin). The venue was in Built-in player mode, the player
// was closed, and a singer submission parked correctly in the
// New Requests pen, but the prompt stayed silent; in the same
// session Dashboard-only mode correctly showed no prompt.
//
// Root cause, two coupled defects:
//  1. Dashboard decision (decideUnattachedPrompt in
//     public/admin.html): "any mode set means no prompt", so
//     explicitly choosing Built-in player mode suppressed the
//     prompt exactly when it was supposed to fire. Only
//     Dashboard-only mode may suppress it.
//  2. Server latch (server.js): showPromptLatched was only
//     re-armed by unsetting the mode. A prompt answered No in
//     an earlier show latches AND sets built-in player mode,
//     so the latch stayed set forever in that mode and would
//     have suppressed the prompt even with defect 1 fixed.
//     Explicitly setting the show mode now re-arms it.
//
// Presence itself was traced and is sound: playerPresent is
// a heartbeat stamped server-side on the player's own polls
// with a 60 s window (a stale heartbeat reads not present),
// and the pen poll path (fetchInbox -> noteNewPendingRequests
// -> maybePromptForUnattached) was wired. Both are exercised
// below so a future break in either fails here.
//
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const ADMIN_HTML = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

function extract(re, label) {
    const m = ADMIN_HTML.match(re);
    assert.ok(m, label + ' found in admin.html');
    return m[0];
}
const DECIDE_SRC = extract(/function decideUnattachedPrompt\(input\) \{[\s\S]*?\n {8}\}/, 'decideUnattachedPrompt');
const MAYBE_SRC = extract(/async function maybePromptForUnattached\(ctx\) \{[\s\S]*?\n {8}\}/, 'maybePromptForUnattached');
const NOTE_SRC = extract(/let knownPendingIds = null;[\s\S]*?\n {8}\}\n/, 'noteNewPendingRequests block');

// A dashboard page wired to a fake server-side show-mode
// state, using the page's own decision, prompt, and
// pen-arrival functions exactly as shipped.
function makeDashboard(srv) {
    let shownCount = 0;
    const modal = {
        classList: {
            remove: (cls) => { if (cls === 'hidden') shownCount++; },
            add: () => {}
        }
    };
    const preamble = `
        let showModeState = { showMode: '', playerPresent: false, playerHeartbeatAt: null, showPromptLatched: false };
        let showPromptCtx = null;
        let showPromptInFlight = false;
        const __srv = ${JSON.stringify(srv)};
        function __syncFromSrv() {
            showModeState = {
                showMode: __srv.showMode || '',
                playerPresent: !!__srv.playerPresent,
                playerHeartbeatAt: __srv.playerHeartbeatAt || null,
                showPromptLatched: !!__srv.showPromptLatched
            };
        }
        async function loadShowMode() { __syncFromSrv(); return showModeState; }
        async function postShowPrompt(choice) {
            __srv.showPromptLatched = true;
            if (choice === 'yes') __srv.showMode = 'dashboard';
            else if (choice === 'no') __srv.showMode = 'player';
            __syncFromSrv();
            return Object.assign({}, __srv);
        }
    `;
    const sandbox = {
        console,
        document: { getElementById: (id) => (id === 'showModePromptModal' ? modal : null) },
        currentActiveVenueData: { id: 42, name: 'Village Idiot' }
    };
    vm.createContext(sandbox);
    vm.runInContext(preamble + '\n' + DECIDE_SRC + '\n' + MAYBE_SRC + '\n' + NOTE_SRC +
        '\nthis.__api = { noteNewPendingRequests, decideUnattachedPrompt, srv: __srv };', sandbox);
    return { api: sandbox.__api, shown: () => shownCount };
}
const pen = (...ids) => ids.map((id) => ({ id, name: 'Singer', initials: 'S', artist: 'A', title: 'T' }));

test('live sequence: built-in mode + player absent + pen arrival fires the prompt exactly once', async () => {
    const { api, shown } = makeDashboard({ showMode: 'player', playerPresent: false, playerHeartbeatAt: null, showPromptLatched: false });
    api.noteNewPendingRequests(pen());            // first poll seeds the known set
    await flush();
    assert.equal(shown(), 0, 'nothing new yet: no prompt');
    api.noteNewPendingRequests(pen('r1'));        // the live pen arrival
    await flush();
    assert.equal(shown(), 1, 'the prompt fired on the first pen arrival in built-in mode');
    assert.equal(api.srv.showPromptLatched, true, 'showing latched it server-side at once');
    api.noteNewPendingRequests(pen('r1', 'r2'));  // a second arrival in the same show
    await flush();
    assert.equal(shown(), 1, 'and it never fired again this show');
});

test('dashboard-only mode never fires the prompt', async () => {
    const { api, shown } = makeDashboard({ showMode: 'dashboard', playerPresent: false, playerHeartbeatAt: null, showPromptLatched: false });
    api.noteNewPendingRequests(pen());
    api.noteNewPendingRequests(pen('r1'));
    await flush();
    assert.equal(shown(), 0, 'the host already said the show runs without the player');
});

test('built-in mode with the player actually present never fires', async () => {
    const { api, shown } = makeDashboard({ showMode: 'player', playerPresent: true, playerHeartbeatAt: new Date().toISOString(), showPromptLatched: false });
    api.noteNewPendingRequests(pen());
    api.noteNewPendingRequests(pen('r1'));
    await flush();
    assert.equal(shown(), 0, 'a fresh heartbeat means the player is there');
});

test('unset mode still fires, and a latched prompt stays latched within its period', async () => {
    const unset = makeDashboard({ showMode: '', playerPresent: false, playerHeartbeatAt: null, showPromptLatched: false });
    unset.api.noteNewPendingRequests(pen());
    unset.api.noteNewPendingRequests(pen('r1'));
    await flush();
    assert.equal(unset.shown(), 1, 'the original unset behavior is preserved');

    const latched = makeDashboard({ showMode: 'player', playerPresent: false, playerHeartbeatAt: null, showPromptLatched: true });
    latched.api.noteNewPendingRequests(pen());
    latched.api.noteNewPendingRequests(pen('r1'));
    await flush();
    assert.equal(latched.shown(), 0, 'a latch from this same prompt period still suppresses (the re-arm is the server fix, below)');
});

test('the decision matrix matches the spec', () => {
    const { api } = makeDashboard({ showMode: '', playerPresent: false, playerHeartbeatAt: null, showPromptLatched: false });
    const d = api.decideUnattachedPrompt;
    assert.equal(d({ mode: 'player', playerPresent: false, promptLatched: false }), 'prompt');
    assert.equal(d({ mode: '', playerPresent: false, promptLatched: false }), 'prompt');
    assert.equal(d({ mode: 'dashboard', playerPresent: false, promptLatched: false }), 'none');
    assert.equal(d({ mode: 'player', playerPresent: true, promptLatched: false }), 'none');
    assert.equal(d({ mode: 'player', playerPresent: false, promptLatched: true }), 'none');
});

// --- Live server: the latch re-arm --------------------------

let LIVE = null;
let serverProc = null;
let base = null;
let ownerToken = null;
let venueId = null;

async function api(method, p, opts = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (opts.token) headers.Authorization = 'Bearer ' + opts.token;
    let res;
    try {
        res = await fetch(base + p, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
    } catch (e) { return { status: 0, data: null, error: e.message }; }
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { /* non-JSON body */ }
    return { status: res.status, data, text };
}
const venuePath = (suffix) => `/api/admin/venues/${encodeURIComponent(venueId)}/${suffix}`;

test.before(async () => {
    LIVE = await fsp.mkdtemp(path.join(os.tmpdir(), 'no-player-prompt-live-'));
    await Promise.all(['server.js', 'package.json', 'public'].map((name) =>
        fsp.cp(path.join(ROOT, name), path.join(LIVE, name), { recursive: true })
    ));
    await fsp.symlink(fs.realpathSync(path.join(ROOT, 'node_modules')), path.join(LIVE, 'node_modules'));
    serverProc = spawn(process.execPath, ['server.js'], {
        cwd: LIVE,
        env: { KARAOKE_PORT: '0', BIND_HOST: '127.0.0.1' },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    serverProc.stdout.on('data', (d) => { out += d.toString(); });
    serverProc.stderr.on('data', (d) => { out += d.toString(); });
    for (let i = 0; i < 50; i++) {
        const listening = out.match(/running on 127\.0\.0\.1:(\d+)/);
        if (listening) { base = 'http://127.0.0.1:' + listening[1]; break; }
        if (serverProc.exitCode !== null || i === 49) assert.fail('live server did not start:\n' + out.slice(-2000));
        await sleep(200);
    }
    let r = await api('POST', '/api/setup/owner', { body: { username: 'owner', displayName: 'Owner', password: 'eight888' } });
    assert.equal(r.status, 200, 'owner setup: ' + JSON.stringify(r.data));
    ownerToken = r.data.token;
    r = await api('POST', '/api/setup/venue', { token: ownerToken, body: { name: 'Village Idiot' } });
    assert.equal(r.status, 200, 'venue setup: ' + JSON.stringify(r.data));
    venueId = r.data.venue.id;
    r = await api('POST', '/api/setup/complete', { token: ownerToken, body: {} });
    assert.equal(r.status, 200, 'setup complete: ' + JSON.stringify(r.data));
});

test.after(async () => {
    if (serverProc && serverProc.exitCode === null) {
        serverProc.kill('SIGTERM');
        await new Promise((r) => { serverProc.on('exit', r); setTimeout(r, 3000); });
        if (serverProc.exitCode === null) serverProc.kill('SIGKILL');
    }
    if (LIVE) await fsp.rm(LIVE, { recursive: true, force: true }).catch(() => {});
});

test('explicitly setting built-in player mode re-arms a latch left by an earlier show', async () => {
    // Yesterday's end state: the prompt fired, the host
    // answered No, so the venue sits in built-in player mode
    // with the latch set. That latch used to suppress the
    // prompt for every later show in this mode.
    let r = await api('POST', venuePath('show-prompt'), { token: ownerToken, body: { choice: 'no' } });
    assert.equal(r.status, 200);
    assert.equal(r.data.showMode, 'player');
    assert.equal(r.data.showPromptLatched, true, 'the earlier answer latched the prompt');

    r = await api('GET', venuePath('show-mode'), { token: ownerToken });
    assert.equal(r.data.playerPresent, false, 'no player has checked in today');
    assert.equal(r.data.showPromptLatched, true, 'the stale latch is what the dashboard would read');

    // Today's setup: the host picks Built-in player for this
    // show. That explicit choice starts a fresh prompt period.
    r = await api('POST', venuePath('show-mode'), { token: ownerToken, body: { showMode: 'player' } });
    assert.equal(r.status, 200);
    assert.equal(r.data.showMode, 'player');
    assert.equal(r.data.showPromptLatched, false, 'setting the mode re-arms the one-time prompt');

    r = await api('GET', venuePath('player'), { token: ownerToken });
    assert.equal(r.data.showMode, 'player', 'the dashboard poll carries built-in mode');
    assert.equal(r.data.playerPresent, false, 'and no fresh heartbeat');
    assert.equal(r.data.showPromptLatched, false, 'and an unlatched prompt: the exact inputs that must fire it');

    // Answering the new prompt latches it again, and nothing
    // in the answer path re-arms it.
    r = await api('POST', venuePath('show-prompt'), { token: ownerToken, body: { choice: 'shown' } });
    assert.equal(r.data.showPromptLatched, true, 'the new showing latches again');
    r = await api('POST', venuePath('show-prompt'), { token: ownerToken, body: { choice: 'no' } });
    assert.equal(r.data.showMode, 'player');
    assert.equal(r.data.showPromptLatched, true, 'answering No keeps it latched for this show');
});
