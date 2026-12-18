// PR 2 of the queue redesign (dashboard): the Needs
// Attention panel is gone from public/admin.html (unattached
// rows carry a small "no track" marker in Tonight's Rotation
// instead), the dead accept-request player command call is
// gone, a per-venue show mode (unset / built-in player /
// dashboard only) is stored server-side with a dashboard
// toggle, player presence is a FRESH HEARTBEAT stamped
// server-side on the player's existing polls (never the
// sticky browserPlayer flag), and the one-time no-player
// prompt latches: it fires once per mode-unset period, its
// Yes sets dashboard-only mode, its No sets built-in player
// mode. The track picker never opens on request arrival: it
// opens only on an explicit host action (a queue row action,
// or Accept on a waiting request).
//
// New Requests restore (Dec 6, 2026): singer submissions
// wait in the New Requests pen again instead of
// direct-inserting, so the no-player prompt detection moved
// from fetchQueue (new unattached queue rows) to fetchInbox
// (new pen arrivals), and an inbox Accept now opens the
// track picker for the host to confirm the track before the
// song joins the rotation.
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
const INDEX_HTML = fs.readFileSync(path.join(ROOT, 'public', 'venueid.html'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- Static dashboard checks --------------------------------

test('admin.html has no Needs Attention panel, handlers, or accept-request call', () => {
    assert.ok(!ADMIN_HTML.includes('Needs Attention'), 'no Needs Attention text anywhere in the dashboard');
    assert.ok(!ADMIN_HTML.includes('playerPendingList'), 'no pending list element');
    assert.ok(!ADMIN_HTML.includes('playerPendingCount'), 'no pending count element');
    assert.ok(!ADMIN_HTML.includes('acceptPlayerRequest'), 'no Needs Attention Accept handler');
    assert.ok(!ADMIN_HTML.includes('dismissPlayerRequest'), 'no Needs Attention Dismiss handler');
    assert.ok(!ADMIN_HTML.includes('sendTrackPickerToNeedsAttention'), 'no send-to-panel picker path');
    assert.ok(!ADMIN_HTML.includes('accept-request'), 'no accept-request player command call');
    assert.ok(!ADMIN_HTML.includes('player-dismiss-request'), 'the retired dismiss endpoint is not called');
    assert.ok(!ADMIN_HTML.includes('player-request-reason'), 'the retired reason endpoint is not called');
    assert.ok(!ADMIN_HTML.includes('pendingRequestId'), 'no pending-request picker context remains');
});

test('unattached queue rows render the small "no track" marker', () => {
    assert.ok(ADMIN_HTML.includes('no track'), 'the marker text is in the queue row render');
    const m = ADMIN_HTML.match(/function fetchQueue\(\) \{[\s\S]*?\n {8}async function removeLocalQueueItem/);
    assert.ok(m, 'fetchQueue found');
    assert.ok(m[0].includes("!req.trackId ? '<span"), 'the marker is conditional on the row having no track');
});

test('the show-mode toggle and the one-time prompt modal exist in the dashboard', () => {
    assert.ok(ADMIN_HTML.includes('id="showModeSel"'), 'the per-venue show mode toggle exists');
    assert.ok(ADMIN_HTML.includes('onchange="setShowMode(this.value)"'), 'the toggle writes through setShowMode');
    assert.ok(ADMIN_HTML.includes('value="player"'), 'built-in player option');
    assert.ok(ADMIN_HTML.includes('value="dashboard"'), 'dashboard only option');
    assert.ok(ADMIN_HTML.includes('id="showModePromptModal"'), 'the prompt modal exists');
    assert.ok(ADMIN_HTML.includes("The built in player isn't detected as being open. Do you wish to run the show today without using the built in player?"),
        'the prompt wording is Bruce\'s, verbatim');
    assert.ok(ADMIN_HTML.includes('id="openPlayerPromptBar"'), 'the singer-request No path shows an Open player button instead of a popup');
});

test('decideUnattachedPrompt fires once and latches (decision logic, no browser)', () => {
    const m = ADMIN_HTML.match(/function decideUnattachedPrompt\(input\) \{[\s\S]*?\n {8}\}/);
    assert.ok(m, 'decideUnattachedPrompt found in admin.html');
    const sandbox = {};
    vm.createContext(sandbox);
    vm.runInContext(m[0] + '\nthis.__decide = decideUnattachedPrompt;', sandbox);
    const d = sandbox.__decide;
    assert.equal(d({ mode: '', playerPresent: false, promptLatched: false, hostInitiated: true }), 'prompt', 'unset + no player + unlatched fires');
    assert.equal(d({ mode: '', playerPresent: false, promptLatched: false, hostInitiated: false }), 'prompt', 'the singer-request case fires the prompt too');
    assert.equal(d({ mode: '', playerPresent: false, promptLatched: true, hostInitiated: true }), 'none', 'latched: never again this prompt period');
    assert.equal(d({ mode: 'dashboard', playerPresent: false, promptLatched: false, hostInitiated: true }), 'none', 'dashboard-only mode set: no prompt');
    assert.equal(d({ mode: 'player', playerPresent: false, promptLatched: false, hostInitiated: true }), 'prompt', 'built-in mode set with the player absent: the prompt fires (Dec 7, 2026 live failure)');
    assert.equal(d({ mode: 'player', playerPresent: false, promptLatched: true, hostInitiated: false }), 'none', 'built-in mode but latched: no second prompt this period');
    assert.equal(d({ mode: 'player', playerPresent: true, promptLatched: false, hostInitiated: false }), 'none', 'built-in mode with the player present: no prompt');
    assert.equal(d({ mode: '', playerPresent: true, promptLatched: false, hostInitiated: true }), 'none', 'a fresh heartbeat means the player is there: no prompt');
});

test('the picker opens only on an explicit host action, never on request arrival', () => {
    // fetchInbox renders the waiting requests and runs the
    // no-player prompt detection for new pen arrivals;
    // fetchQueue renders the rotation. Neither may open the
    // track picker on its own.
    const inbox = ADMIN_HTML.match(/async function fetchInbox\(\) \{[\s\S]*?\n {8}\}/);
    assert.ok(inbox, 'fetchInbox found');
    assert.ok(!inbox[0].includes('openTrackPicker'), 'fetchInbox never opens the picker');
    assert.ok(inbox[0].includes('noteNewPendingRequests(pending)'), 'fetchInbox runs the pen-arrival prompt detection');
    const queue = ADMIN_HTML.match(/async function fetchQueue\(\) \{[\s\S]*?\n {8}async function removeLocalQueueItem/);
    assert.ok(queue, 'fetchQueue found');
    assert.ok(!queue[0].includes('openTrackPicker'), 'fetchQueue never opens the picker on arrival');
    assert.ok(!queue[0].includes('noteUnattachedQueueRows'), 'the queue-row arrival detection is gone with direct insert');
    // Accept is the explicit host action that opens it: an
    // inbox Accept (venue active) and a pen Accept both route
    // through the picker so the host confirms the track.
    const accept = ADMIN_HTML.match(/async function acceptReq\(id\) \{[\s\S]*?\n {8}\}/);
    assert.ok(accept, 'acceptReq found');
    assert.ok(accept[0].includes('openTrackPicker'), 'an inbox Accept opens the picker for the host to confirm the track');
    const penStart = ADMIN_HTML.indexOf('function acceptPendingReq');
    assert.ok(penStart >= 0, 'acceptPendingReq found');
    assert.ok(ADMIN_HTML.slice(penStart, penStart + 900).includes('openTrackPicker'), 'a pen Accept opens the picker too');
    // The picker also opens from the explicit row action.
    assert.ok(ADMIN_HTML.includes('onclick="openChangeFilePicker(${rowId})"'), 'Attach/Change Track stays an explicit row action');
});

test('singer page toast says the request waits for the host', () => {
    assert.ok(INDEX_HTML.includes('Request sent to the host! Once you are added'), 'the toast matches the holding-pen flow');
    assert.ok(!INDEX_HTML.includes('You are in the queue!'), 'no direct-insert toast wording remains');
});

// --- Live server checks: mode storage + heartbeat -----------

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
const stateFile = () => path.join(LIVE, 'players', String(venueId), 'player-state.json');

test.before(async () => {
    LIVE = await fsp.mkdtemp(path.join(os.tmpdir(), 'dash-no-needs-attention-live-'));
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

test('show mode round-trips server-side and rides the player state read', async () => {
    let r = await api('GET', venuePath('show-mode'), { token: ownerToken });
    assert.equal(r.status, 200);
    assert.equal(r.data.showMode, '', 'a fresh venue starts unset');
    assert.equal(r.data.playerPresent, false, 'and no player has checked in');
    assert.equal(r.data.showPromptLatched, false);

    r = await api('POST', venuePath('show-mode'), { token: ownerToken, body: { showMode: 'dashboard' } });
    assert.equal(r.status, 200, 'set dashboard: ' + JSON.stringify(r.data));
    assert.equal(r.data.showMode, 'dashboard');
    r = await api('GET', venuePath('show-mode'), { token: ownerToken });
    assert.equal(r.data.showMode, 'dashboard', 'the mode persisted server-side');
    r = await api('GET', venuePath('player'), { token: ownerToken });
    assert.equal(r.data.showMode, 'dashboard', 'GET /player carries the mode for the dashboard poll');

    r = await api('POST', venuePath('show-mode'), { token: ownerToken, body: { showMode: 'bogus' } });
    assert.equal(r.status, 400, 'a bogus mode is refused');
    r = await api('GET', venuePath('show-mode'), { token: ownerToken });
    assert.equal(r.data.showMode, 'dashboard', 'and the stored mode is untouched');
});

test('the prompt endpoint latches, Yes sets dashboard-only, No sets built-in, unsetting re-arms', async () => {
    let r = await api('POST', venuePath('show-mode'), { token: ownerToken, body: { showMode: '' } });
    assert.equal(r.data.showMode, '');
    assert.equal(r.data.showPromptLatched, false, 'unset starts a fresh, unlatched period');

    r = await api('POST', venuePath('show-prompt'), { token: ownerToken, body: { choice: 'shown' } });
    assert.equal(r.status, 200);
    assert.equal(r.data.showPromptLatched, true, 'showing the prompt latches it');
    assert.equal(r.data.showMode, '', "'shown' alone does not pick a mode");

    r = await api('POST', venuePath('show-prompt'), { token: ownerToken, body: { choice: 'yes' } });
    assert.equal(r.data.showMode, 'dashboard', 'Yes runs the show without the built-in player');
    assert.equal(r.data.showPromptLatched, true);

    r = await api('POST', venuePath('show-mode'), { token: ownerToken, body: { showMode: '' } });
    assert.equal(r.data.showPromptLatched, false, 'unsetting the mode re-arms the prompt for the new unset period');
    r = await api('POST', venuePath('show-prompt'), { token: ownerToken, body: { choice: 'no' } });
    assert.equal(r.data.showMode, 'player', 'No sets built-in player mode');
    r = await api('POST', venuePath('show-prompt'), { token: ownerToken, body: { choice: 'maybe' } });
    assert.equal(r.status, 400, 'a bogus choice is refused');
});

test('the player-inbox poll stamps a fresh heartbeat; a stale heartbeat reads as not present', async () => {
    let r = await api('GET', venuePath('show-mode'), { token: ownerToken });
    assert.equal(r.data.playerPresent, false, 'no heartbeat yet: not present (the sticky flag is never consulted)');

    r = await api('GET', venuePath('player-inbox'), { token: ownerToken });
    assert.equal(r.status, 200, 'the player\'s existing inbox poll: ' + JSON.stringify(r.data));
    r = await api('GET', venuePath('show-mode'), { token: ownerToken });
    assert.equal(r.data.playerPresent, true, 'the inbox poll stamped the heartbeat');
    assert.ok(r.data.playerHeartbeatAt, 'the heartbeat time is exposed');
    assert.ok(Math.abs(Date.now() - Date.parse(r.data.playerHeartbeatAt)) < 30000, 'and it is fresh');

    // Age the heartbeat on disk, as a player that closed
    // five minutes ago would leave it.
    const state = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    state.playerHeartbeatAt = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    fs.writeFileSync(stateFile(), JSON.stringify(state));
    r = await api('GET', venuePath('show-mode'), { token: ownerToken });
    assert.equal(r.data.playerPresent, false, 'a five-minute-old heartbeat is stale: not present');
    r = await api('GET', venuePath('player'), { token: ownerToken });
    assert.equal(r.data.playerPresent, false, 'GET /player agrees');
});
