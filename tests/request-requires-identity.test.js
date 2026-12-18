// Name AND initials are required on singer requests (Bruce,
// Dec 7, 2026): "They can't submit a song without those two
// things." Before this change a venue could hide the initials
// field on the request dialog (the requestShowInitials setting),
// and the server derived initials from the singer's name when
// none arrived; requests could also land with no usable key at
// all. That is how history entries with blank name/initials were
// created: nobody could look them up on the singer side, and the
// dashboard could not delete them either.
//
// Now: the request dialog always shows name and initials and
// requires both (the page refuses with a message before sending,
// and POST /api/request refuses too, since a page check can be
// bypassed); the requestShowInitials venue option is removed
// (no longer a default, no longer writable through the settings
// endpoint, no longer read by the singer page); and the
// derive-initials-from-name fallback is gone from the singer
// submission path. The initials box itself stays displayed, on
// the form and (via showInitialsOnQueue, untouched) on the
// public queue. The singer-side history lookup still keys on
// name + initials, unchanged.
//
// These tests boot a throwaway copy of the server (same pattern
// as new-requests-pen.test.js) and drive the real endpoints.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let LIVE = null;
let serverProc = null;
let base = null;
let ownerToken = null;
let venueId = null;
let venueCode = null;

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
const request = (body) => api('POST', '/api/request', { body: { venueId, code: venueCode, singers: 1, pitch: 0, ...body } });

test.before(async () => {
    LIVE = await fsp.mkdtemp(path.join(os.tmpdir(), 'request-identity-live-'));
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
        if (listening) {
            base = 'http://127.0.0.1:' + listening[1];
            break;
        }
        if (serverProc.exitCode !== null || i === 49) assert.fail('live server did not start:\n' + out.slice(-2000));
        await sleep(200);
    }
    let r = await api('POST', '/api/setup/owner', { body: { username: 'owner', displayName: 'Owner', password: 'eight888' } });
    assert.equal(r.status, 200, 'owner setup: ' + JSON.stringify(r.data));
    ownerToken = r.data.token;
    r = await api('POST', '/api/setup/venue', { token: ownerToken, body: { name: 'Village Idiot' } });
    assert.equal(r.status, 200, 'venue setup: ' + JSON.stringify(r.data));
    venueId = r.data.venue.id;
    venueCode = r.data.venue.code;
    r = await api('POST', '/api/setup/complete', { token: ownerToken, body: {} });
    assert.equal(r.status, 200, 'setup complete: ' + JSON.stringify(r.data));
    // The browser player stays OFF: requests park in the local
    // inbox, which the assertions below read back.
});

test.after(async () => {
    if (serverProc && serverProc.exitCode === null) {
        serverProc.kill('SIGTERM');
        await new Promise((r) => { serverProc.on('exit', r); setTimeout(r, 3000); });
        if (serverProc.exitCode === null) serverProc.kill('SIGKILL');
    }
    if (LIVE) await fsp.rm(LIVE, { recursive: true, force: true }).catch(() => {});
});

test('a singer request missing name or initials is refused by the endpoint', async () => {
    const bodies = [
        { artist: 'Some Artist', title: 'Some Song', initials: 'SS' },
        { artist: 'Some Artist', title: 'Some Song', name: 'Some Singer' },
        { artist: 'Some Artist', title: 'Some Song', name: 'Some Singer', initials: '' },
        { artist: 'Some Artist', title: 'Some Song', name: 'Some Singer', initials: '   ' },
        { artist: 'Some Artist', title: 'Some Song', name: '   ', initials: 'SS' },
        { artist: 'Some Artist', title: 'Some Song', name: 42, initials: 'SS' },
        { artist: 'Some Artist', title: 'Some Song', name: 'Some Singer', initials: 42 }
    ];
    for (const body of bodies) {
        const r = await request(body);
        assert.equal(r.status, 400, 'refused: ' + JSON.stringify(body) + ' -> ' + JSON.stringify(r.data));
        assert.match(r.data.error, /initials/, 'the refusal names initials: ' + JSON.stringify(body));
    }
    const inbox = await api('GET', '/api/inbox', { token: ownerToken });
    assert.equal(inbox.status, 200);
    assert.equal((inbox.data || []).length, 0, 'nothing from the refused requests reached the inbox');
});

test('a request with both name and initials is accepted, initials stored as entered (never derived)', async () => {
    // 'ZZ' is deliberately NOT what deriving from "Pen Singer"
    // would produce ('PS'): if a derive fallback ever came back,
    // the stored row would show it.
    const r = await request({ name: 'Pen Singer', initials: 'zz', artist: 'Some Artist', title: 'Some Song' });
    assert.equal(r.status, 200, 'request accepted: ' + JSON.stringify(r.data));
    const inbox = await api('GET', '/api/inbox', { token: ownerToken });
    assert.equal(inbox.status, 200);
    const entry = (inbox.data || []).find(q => q.name === 'Pen Singer' && q.title === 'Some Song');
    assert.ok(entry, 'the request is waiting in the inbox');
    assert.equal(entry.initials, 'ZZ', 'initials are the singer\'s own, uppercased, not derived from the name');
});

test('the removed requestShowInitials option no longer softens the requirement', async () => {
    // Writing the old option through the settings endpoint must
    // not bring the softening back: the key is no longer
    // writable, so it never lands as false.
    let r = await api('POST', '/api/admin/settings', { token: ownerToken, body: { requestShowInitials: false } });
    assert.equal(r.status, 200, 'settings write still succeeds: ' + JSON.stringify(r.data));
    assert.notEqual(r.data.settings.requestShowInitials, false, 'the removed option is not stored as false');
    r = await api('GET', '/api/admin/settings', { token: ownerToken });
    assert.equal(r.status, 200);
    assert.notEqual(r.data.requestShowInitials, false, 'admin settings never report the option off');
    r = await api('GET', '/api/settings?venueId=' + encodeURIComponent(venueId));
    assert.equal(r.status, 200);
    assert.notEqual(r.data.requestShowInitials, false, 'public settings never report the option off');

    // And with the write attempted, a request without initials
    // is STILL refused: there is no setting that softens it.
    r = await request({ name: 'Soft Singer', artist: 'Some Artist', title: 'Soft Song' });
    assert.equal(r.status, 400, 'still refused after the settings write: ' + JSON.stringify(r.data));
    assert.match(r.data.error, /initials/);
});

test('singer-side history lookup still keys on name + initials, unchanged', async () => {
    // Seed one history entry through the player's attach events.
    let r = await api('POST', venuePath('player-history'), {
        token: ownerToken,
        body: { type: 'attach', queueId: 'q-hist-1', name: 'Hist Singer', initials: 'HS', artist: 'Hist Artist', title: 'Hist Song', pitch: 0 }
    });
    assert.equal(r.status, 200, 'seed attach: ' + JSON.stringify(r.data));
    assert.equal(r.data.recorded, true);

    r = await api('GET', `/api/my-history?name=${encodeURIComponent('Hist Singer')}&initials=HS&venueId=${encodeURIComponent(venueId)}`);
    assert.equal(r.status, 200);
    assert.equal(r.data.found, true, 'the singer finds their history with name + initials');
    assert.deepEqual(r.data.songs.map(s => s.title), ['Hist Song']);

    r = await api('GET', `/api/my-history?name=${encodeURIComponent('Hist Singer')}&initials=XX&venueId=${encodeURIComponent(venueId)}`);
    assert.equal(r.status, 200);
    assert.equal(r.data.found, false, 'wrong initials find nothing, as before');

    r = await api('GET', `/api/my-history?name=${encodeURIComponent('Hist Singer')}&venueId=${encodeURIComponent(venueId)}`);
    assert.equal(r.status, 200);
    assert.equal(r.data.found, false, 'no initials, no lookup, as before');
});

test('page wiring: the singer page always shows initials, refuses without the pair, and never derives', () => {
    const page = fs.readFileSync(path.join(ROOT, 'public', 'venueid.html'), 'utf8');
    assert.ok(!page.includes('requestShowInitials'), 'the singer page no longer reads the removed option');
    assert.ok(!page.includes('deriveInitials'), 'the singer page no longer derives initials from the name');
    assert.ok(page.includes('id="reqInitials" required'), 'the initials input is present and required');
    assert.ok(page.includes('id="reqName" required'), 'the name input is present and required');
    const submitAt = page.indexOf("requestForm.addEventListener('submit'");
    assert.ok(submitAt !== -1, 'submit handler exists');
    const submit = page.slice(submitAt, page.indexOf('localStorage.setItem', submitAt));
    assert.ok(submit.includes('if (!name || !initials)'), 'the submit handler refuses without both name and initials');
    assert.ok(submit.includes('Please enter your name and your initials'), 'the refusal tells the singer what is missing');
    assert.ok(!submit.includes('deriveInitials'), 'the submit handler never fills initials in');

    const admin = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
    assert.ok(!admin.includes('setRequestShowInitials'), 'the dashboard no longer offers the Show Initials field toggle');
    assert.ok(admin.includes('id="setShowInitialsOnQueue"'), 'the public-queue initials display toggle stays');
});
