// The dashboard Show mode toggle (No Player / Yes Player):
// Bruce's Dec 6, 2026 live test reported it as completely
// inert, "did nothing at all". The end-to-end trace (select ->
// setShowMode -> POST /show-mode -> the venue's
// player-state.json -> the dashboard's /player poll repaint)
// found every link wired: the mode's only consumer is the
// one-time no-player prompt on an unattached add, and in that
// test the player was open the whole time (a fresh heartbeat
// suppresses the prompt whatever the mode) while direct-insert
// put every request straight into the queue, so no prompt or
// accept moment ever arose for the mode to govern. These
// tests pin the wiring itself, so a genuinely dead control
// (the onchange naming a handler the page does not define, or
// the handler never issuing the /show-mode call) fails here,
// and pin the one real trap the trace found: a rejected fetch
// escaped setShowMode as an unhandled rejection, so a network
// hiccup made the toggle look dead and the select silently
// snapped back on the next poll. The failure now surfaces
// with the same alert as a server refusal.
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

// The page's own show-mode section: the state mirror, the
// prompt decision, the repaint, and the write/read/prompt
// calls, exactly as shipped in admin.html.
const sectionMatch = ADMIN_HTML.match(/(let showModeState = \{[\s\S]*?\n        \})\n        \/\/ First unattached add/);
assert.ok(sectionMatch, 'the show-mode section is found in admin.html');
const SHOW_MODE_SECTION = sectionMatch[1];

// Run the section in a vm with a stubbed DOM and adminFetch,
// the same extraction style as the decideUnattachedPrompt
// test in dashboard-no-needs-attention.test.js.
function makeDashboard(responder) {
    const calls = [];
    const alerts = [];
    const elements = {
        showModeSel: { value: '' },
        showModePresence: { innerText: '' }
    };
    const sandbox = {
        console,
        document: {
            activeElement: null,
            getElementById: (id) => elements[id] || null
        },
        // Dec 8, 2026: failures surface through the in-page
        // notice now, never a native dialog.
        showAdminNotice: (msg) => { alerts.push(String(msg)); },
        currentActiveVenueData: { id: 42, name: 'Village Idiot' },
        adminFetch: async (url, opts = {}) => { calls.push({ url, opts }); return responder(url, opts); }
    };
    vm.createContext(sandbox);
    vm.runInContext(SHOW_MODE_SECTION +
        '\nthis.__api = { setShowMode, decideUnattachedPrompt, renderShowMode, getState: () => showModeState };', sandbox);
    return { api: sandbox.__api, calls, alerts, elements };
}
const okWithMode = (mode) => async () => ({
    ok: true,
    json: async () => ({ showMode: mode, playerPresent: false, playerHeartbeatAt: null, showPromptLatched: false })
});

test('the select\'s onchange names a handler the page actually defines', () => {
    const tag = ADMIN_HTML.match(/<select id="showModeSel" onchange="([A-Za-z_$][\w$]*)\(this\.value\)"/);
    assert.ok(tag, 'the Show mode select carries an onchange handler call');
    const { api } = makeDashboard(okWithMode(''));
    assert.equal(typeof api[tag[1]], 'function',
        'the handler named by the onchange attribute (' + tag[1] + ') is defined by the page script: a dead control fails here');
});

test('changing the toggle issues the /show-mode POST and repaints from the response', async () => {
    const { api, calls, elements } = makeDashboard(okWithMode('dashboard'));
    await api.setShowMode('dashboard');
    assert.equal(calls.length, 1, 'exactly one request leaves the handler');
    assert.equal(calls[0].url, '/api/admin/venues/42/show-mode');
    assert.equal(calls[0].opts.method, 'POST');
    assert.deepEqual(JSON.parse(calls[0].opts.body), { showMode: 'dashboard' });
    assert.equal(api.getState().showMode, 'dashboard', 'the state mirror took the server answer');
    assert.equal(elements.showModeSel.value, 'dashboard', 'the control repaints to the stored mode');
    assert.match(elements.showModePresence.innerText, /not detected/, 'the presence line repaints too');
});

test('the toggle mode feeds the prompt decision: dashboard-only silences it, built-in does not', async () => {
    const { api } = makeDashboard(okWithMode('player'));
    await api.setShowMode('player');
    const after = api.decideUnattachedPrompt({
        mode: api.getState().showMode, playerPresent: false, promptLatched: false, hostInitiated: false
    });
    assert.equal(after, 'prompt', 'built-in player mode with the player absent fires the prompt (Dec 7, 2026 live failure: the manual mode set used to suppress it)');
    const dash = makeDashboard(okWithMode('dashboard'));
    await dash.api.setShowMode('dashboard');
    assert.equal(dash.api.decideUnattachedPrompt({
        mode: dash.api.getState().showMode, playerPresent: false, promptLatched: false, hostInitiated: false
    }), 'none', 'dashboard-only mode is the one set mode that never prompts');
    const unset = api.decideUnattachedPrompt({
        mode: '', playerPresent: false, promptLatched: false, hostInitiated: false
    });
    assert.equal(unset, 'prompt', 'the same inputs with no mode set do fire it (the decision itself is live)');
});

test('unsetting the toggle posts the empty mode', async () => {
    const { api, calls, elements } = makeDashboard(okWithMode(''));
    await api.setShowMode('');
    assert.deepEqual(JSON.parse(calls[0].opts.body), { showMode: '' });
    assert.equal(api.getState().showMode, '');
    assert.equal(elements.showModeSel.value, '');
});

test('a server-refused mode surfaces the server error', async () => {
    const refused = async () => ({ ok: false, json: async () => ({ error: 'showMode must be "player", "dashboard", or "" (unset).' }) });
    const { api, alerts } = makeDashboard(refused);
    await api.setShowMode('bogus');
    assert.deepEqual(alerts, ['showMode must be "player", "dashboard", or "" (unset).']);
});

test('a rejected fetch surfaces instead of vanishing (the toggle must never look dead)', async () => {
    const down = async () => { throw new Error('network down'); };
    const { api, alerts } = makeDashboard(down);
    await api.setShowMode('player');
    assert.deepEqual(alerts, ['Could not set the show mode.'],
        'the failure is reported, not swallowed as an unhandled rejection');
    assert.equal(api.getState().showMode, '', 'and no phantom mode is mirrored');
});

// --- Dashboard-only hides the Player section ---------------
// Bruce, Dec 7 2026: "No need to have a player section if not
// using the player." In Dashboard-only mode renderShowMode
// hides #playerSection (the Player heading + panel); the show
// mode toggle itself lives OUTSIDE that section in the markup
// and stays visible, so the mode can always be switched back.

function makeDashboardWithSection(responder) {
    const classes = new Set();
    const elements = {
        showModeSel: { value: '' },
        showModePresence: { innerText: '' },
        playerSection: {
            classList: {
                toggle: (cls, force) => {
                    const on = force === undefined ? !classes.has(cls) : !!force;
                    if (on) classes.add(cls); else classes.delete(cls);
                    return on;
                },
                contains: (cls) => classes.has(cls)
            }
        }
    };
    const sandbox = {
        console,
        document: {
            activeElement: null,
            getElementById: (id) => elements[id] || null
        },
        alert: () => {},
        currentActiveVenueData: { id: 42, name: 'Village Idiot' },
        adminFetch: async (url, opts = {}) => responder(url, opts)
    };
    vm.createContext(sandbox);
    vm.runInContext(SHOW_MODE_SECTION +
        '\nthis.__api = { setShowMode, renderShowMode, getState: () => showModeState };', sandbox);
    return { api: sandbox.__api, elements };
}

test('dashboard-only mode hides the Player section; player and unset modes show it', async () => {
    const dash = makeDashboardWithSection(okWithMode('dashboard'));
    await dash.api.setShowMode('dashboard');
    assert.equal(dash.elements.playerSection.classList.contains('hidden'), true,
        'the Player section is hidden in Dashboard-only mode');
    const player = makeDashboardWithSection(okWithMode('player'));
    await player.api.setShowMode('player');
    assert.equal(player.elements.playerSection.classList.contains('hidden'), false,
        'the Player section is visible in Built-in player mode');
    const unset = makeDashboardWithSection(okWithMode(''));
    await unset.api.setShowMode('');
    assert.equal(unset.elements.playerSection.classList.contains('hidden'), false,
        'the Player section is visible when no mode is set');
});

test('switching back from dashboard-only shows the Player section again', async () => {
    let mode = 'dashboard';
    const { api, elements } = makeDashboardWithSection(async () => ({
        ok: true,
        json: async () => ({ showMode: mode, playerPresent: false, playerHeartbeatAt: null, showPromptLatched: false })
    }));
    await api.setShowMode('dashboard');
    assert.equal(elements.playerSection.classList.contains('hidden'), true);
    mode = 'player';
    await api.setShowMode('player');
    assert.equal(elements.playerSection.classList.contains('hidden'), false,
        'the section returns when the mode is switched back, so nothing is stranded');
});

test('the markup wraps the Player panel in #playerSection and keeps the toggle outside it', () => {
    const sectionStart = ADMIN_HTML.indexOf('<div id="playerSection">');
    assert.ok(sectionStart >= 0, 'the #playerSection wrapper exists');
    const sectionEndMarker = ADMIN_HTML.indexOf('<!-- PR 2 of the queue redesign', sectionStart);
    assert.ok(sectionEndMarker > sectionStart, 'the section ends before the show-mode block');
    const sectionHtml = ADMIN_HTML.slice(sectionStart, sectionEndMarker);
    assert.ok(sectionHtml.includes('id="playerPanel"'), 'the Player panel is inside the section that hides');
    assert.ok(!sectionHtml.includes('showModeSel'),
        'the show mode toggle is NOT inside the hidden section: it stays reachable in Dashboard-only mode');
    assert.ok(ADMIN_HTML.indexOf('id="showModeSel"') > sectionEndMarker,
        'the toggle renders after the section, outside it');
});

// --- Regression: measure the section's real span ---------
// v3.9.80 shipped with the toggle block INSIDE #playerSection
// even though the comments said it stayed outside, so picking
// Dashboard only hid the toggle with the section and stranded
// the operator with no way to switch back (Bruce filmed it on
// the live dashboard, Dec 7, 2026). The markup test above did
// not catch it: it sliced the HTML at the PR 2 comment, which
// sat between the panel and the toggle INSIDE the section, so
// the slice excluded the toggle while the toggle was still in
// the hidden element. This test instead locates the section's
// element span by div nesting, the same structure the browser
// builds, so placement is measured rather than inferred from a
// nearby comment.

function divSpanByNesting(html, openTag) {
    const start = html.indexOf(openTag);
    assert.ok(start >= 0, openTag + ' exists in admin.html');
    const tagRe = /<div\b|<\/div>/g;
    tagRe.lastIndex = start;
    let depth = 0;
    let m;
    while ((m = tagRe.exec(html)) !== null) {
        depth += m[0] === '</div>' ? -1 : 1;
        if (depth === 0) return { start, end: tagRe.lastIndex };
    }
    assert.fail('unbalanced div nesting after ' + openTag);
}

test('by div nesting, the show mode toggle sits outside #playerSection', () => {
    const span = divSpanByNesting(ADMIN_HTML, '<div id="playerSection">');
    const sectionHtml = ADMIN_HTML.slice(span.start, span.end);
    assert.ok(sectionHtml.includes('id="playerPanel"'),
        'the span measured is the Player section (it wraps the Player panel)');
    const selIdx = ADMIN_HTML.indexOf('<select id="showModeSel"');
    assert.ok(selIdx >= 0, 'the Show mode select still exists');
    assert.ok(selIdx > span.end,
        'the Show mode select renders after #playerSection closes, outside the section renderShowMode hides');
    assert.ok(!sectionHtml.includes('id="showModeSel"'),
        'the select is not inside the hidden section');
    assert.ok(!sectionHtml.includes('id="showModePresence"'),
        'the presence line is not inside the hidden section either');
    assert.ok(!sectionHtml.includes('id="openPlayerPromptBar"'),
        'the Open player prompt bar is not inside the hidden section either');
    assert.ok(/<select id="showModeSel" onchange="setShowMode\(this\.value\)"/.test(ADMIN_HTML),
        'the select is still wired to setShowMode');
});

// --- Live server: the mode persists on disk ----------------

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
    LIVE = await fsp.mkdtemp(path.join(os.tmpdir(), 'show-mode-toggle-live-'));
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

test('a mode set through the endpoint is on disk in player-state.json and rides the poll read', async () => {
    let r = await api('POST', venuePath('show-mode'), { token: ownerToken, body: { showMode: 'dashboard' } });
    assert.equal(r.status, 200, 'set dashboard: ' + JSON.stringify(r.data));
    const onDisk = JSON.parse(await fsp.readFile(stateFile(), 'utf8'));
    assert.equal(onDisk.showMode, 'dashboard', 'the mode is persisted in the venue player state file, so a dashboard reload keeps it');
    r = await api('GET', venuePath('player'), { token: ownerToken });
    assert.equal(r.data.showMode, 'dashboard', 'the dashboard poll read carries the stored mode for the repaint');
    r = await api('POST', venuePath('show-mode'), { token: ownerToken, body: { showMode: '' } });
    assert.equal(r.status, 200);
    const cleared = JSON.parse(await fsp.readFile(stateFile(), 'utf8'));
    assert.equal(cleared.showMode, '', 'unsetting persists too');
    assert.equal(cleared.showPromptLatched, false, 'and the prompt re-arms for the new unset period');
});
