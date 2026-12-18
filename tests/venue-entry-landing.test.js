// Venue entry landing (Dec 8, 2026): the bare root of the site
// used to land on the owner's current venue's singer page,
// because the singer page loaded /api/config with no venue named
// and resolvePublicHost's fallback answered with the owner's
// active venue. Bruce: the root should land on an "Enter Venue
// ID" box; the QR code (?code=) still takes singers straight to
// the right venue, but nothing defaults to his venue. The singer
// page now binds only from the URL and shows the entry screen
// otherwise, and the venue lookup endpoint also resolves a full
// venue ID (matchedBy says which matched).
//
// Business homepage move (Dec 17, 2026): the root now serves the
// Turn It Up Entertainment business page, and the singer entry
// page lives at /venueid (public/venueid.html). New QR codes
// encode /venueid?code=; printed posters encoding /?code= keep
// working because a root URL carrying ?code= or ?venue= answers
// 302 to the same URL under /venueid. These tests boot a
// throwaway copy of the server (same pattern as
// rotation-live-queue.test.js) and drive the real HTTP routes,
// plus static checks on the served page's gate. Run with: npm test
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

test.before(async () => {
    LIVE = await fsp.mkdtemp(path.join(os.tmpdir(), 'venue-entry-'));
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
    const ownerToken = r.data.token;
    r = await api('POST', '/api/setup/venue', { token: ownerToken, body: { name: 'Village Idiot' } });
    assert.equal(r.status, 200, 'venue setup: ' + JSON.stringify(r.data));
    venueId = r.data.venue.id;
    // Finish the wizard: until setup is marked complete, / is
    // redirected to the setup page and the singer page never serves.
    r = await api('POST', '/api/setup/complete', { token: ownerToken, body: {} });
    assert.equal(r.status, 200, 'setup complete: ' + JSON.stringify(r.data));
    r = await api('GET', `/api/config?venueId=${encodeURIComponent(venueId)}`);
    assert.equal(r.status, 200, 'config by venue id: ' + JSON.stringify(r.data));
    venueCode = r.data.code;
    assert.ok(venueCode, 'the venue has a short code');
});

test.after(async () => {
    if (serverProc) serverProc.kill('SIGKILL');
    if (LIVE) await fsp.rm(LIVE, { recursive: true, force: true });
});

test('the short venue code resolves as a code', async () => {
    const r = await api('GET', `/api/venue-by-code?code=${encodeURIComponent(venueCode)}`);
    assert.equal(r.status, 200);
    assert.equal(r.data.found, true);
    assert.equal(r.data.matchedBy, 'code');
    assert.equal(String(r.data.venueId), String(venueId));
});

test('a full venue ID resolves as an id', async () => {
    const r = await api('GET', `/api/venue-by-code?code=${encodeURIComponent(venueId)}`);
    assert.equal(r.status, 200);
    assert.equal(r.data.found, true);
    assert.equal(r.data.matchedBy, 'id');
    assert.equal(String(r.data.venueId), String(venueId));
});

test('an unknown entry is found:false, never a fallback venue', async () => {
    const r = await api('GET', '/api/venue-by-code?code=ZZZZ99');
    assert.equal(r.status, 200);
    assert.equal(r.data.found, false);
    assert.equal(r.data.venueId, undefined);
});

test('direct links still bind: config by code and by venue id', async () => {
    let r = await api('GET', `/api/config?code=${encodeURIComponent(venueCode)}`);
    assert.equal(r.status, 200);
    assert.equal(String(r.data.id), String(venueId), 'the QR-code route (?code=) binds the venue');
    r = await api('GET', `/api/config?venueId=${encodeURIComponent(venueId)}`);
    assert.equal(r.status, 200);
    assert.equal(String(r.data.id), String(venueId), 'the venue route (?venue=) binds the venue');
});

test('the served root page is the business homepage, not the entry screen', async () => {
    const res = await fetch(base + '/');
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('Turn It Up Entertainment'), 'root serves the business page');
    assert.ok(!html.includes('id="venueEntry"'), 'root no longer serves the venue entry screen');
});

test('the served /venueid page carries the venue entry screen', async () => {
    const res = await fetch(base + '/venueid');
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('id="venueEntry"'), 'entry screen container is served');
    assert.ok(html.includes('Enter Venue ID'), 'entry screen is labelled Enter Venue ID');
    assert.ok(html.includes('id="venueEntryInput"'), 'entry screen has the entry box');
    assert.ok(html.includes('id="venueEntryError"'), 'entry screen has an in-page error line');
});

test('printed-poster root links redirect into the venue flow', async () => {
    // Posters printed before Dec 17, 2026 encode /?code=<CODE>;
    // venue links used /?venue=<id>. Both must land on /venueid
    // with the query string preserved.
    let res = await fetch(base + `/?code=${encodeURIComponent(venueCode)}`, { redirect: 'manual' });
    assert.equal(res.status, 302, 'root ?code= redirects');
    assert.equal(res.headers.get('location'), `/venueid?code=${encodeURIComponent(venueCode)}`);
    res = await fetch(base + `/?venue=${encodeURIComponent(venueId)}`, { redirect: 'manual' });
    assert.equal(res.status, 302, 'root ?venue= redirects');
    assert.equal(res.headers.get('location'), `/venueid?venue=${encodeURIComponent(venueId)}`);
    res = await fetch(base + `/index.html?code=${encodeURIComponent(venueCode)}`, { redirect: 'manual' });
    assert.equal(res.status, 302, '/index.html ?code= redirects');
    assert.equal(res.headers.get('location'), `/venueid?code=${encodeURIComponent(venueCode)}`);
    // And following the poster link lands on the singer page.
    res = await fetch(base + `/?code=${encodeURIComponent(venueCode)}`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('id="venueEntry"'), 'the redirected poster link serves the singer page');
});

test('new QR codes and singer links point at /venueid', () => {
    const admin = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
    assert.ok(admin.includes('${base}/venueid?code='), 'dashboard QR encodes /venueid?code=');
    assert.ok(!admin.includes('${base}/?code='), 'dashboard QR no longer encodes the bare root');
    const setup = fs.readFileSync(path.join(ROOT, 'public', 'setup.html'), 'utf8');
    assert.ok(setup.includes("window.location.origin + '/venueid?code='"), 'setup access link uses /venueid?code=');
    const business = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
    assert.ok(business.includes('href="/venueid"'), 'the hosted business page singer links point at /venueid');
    assert.ok(!business.includes('href="https://turnitupent.us"'), 'no hosted singer link points at the bare domain root');
});

test('page wiring: the boot gate binds only from the URL', () => {
    const html = fs.readFileSync(path.join(ROOT, 'public', 'venueid.html'), 'utf8');
    assert.ok(
        html.includes('if (!venueParam && !codeParam) { showVenueEntry(false); return; }'),
        'a bare root shows the entry screen and returns before any venue load'
    );
    assert.ok(
        html.includes('if (!codeOk) { showVenueEntry(true); return; }'),
        'an unresolved code lands on the entry screen with the error, not a default venue'
    );
    assert.ok(html.includes('function showVenueEntry(withError)'), 'the entry screen has a show function');
    assert.ok(html.includes('function submitVenueEntry()'), 'the entry screen has a submit handler');
    assert.ok(
        html.includes("document.getElementById('singerApp').classList.add('hidden')"),
        'the entry screen hides the singer app, so no venue branding shows behind it'
    );
});
