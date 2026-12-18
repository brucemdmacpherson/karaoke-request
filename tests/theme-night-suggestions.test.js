// Theme Night Suggestions (Dec 17, 2026, Bruce's ask for the
// Dec 29 Boy Bands vs Girl Groups night): the singer page gets
// a "Theme Night Suggestions" button opening a list of up to
// 100 library songs for the venue's current theme night.
// Tapping a song opens the normal request dialog, so the
// standing request rules (name AND initials, no exceptions)
// are untouched. A host setting (themeNightSuggestionsEnabled,
// default ON) hides the button and empties the endpoint.
//
// WHICH songs appear is NOT in the code (Bruce's amendment the
// same evening): it comes from the venue's own editable file,
// players/<venueId>/theme-night.json, next to the venue's
// player-state.json and library-backup.json:
//   { "artists": ["NSYNC", "Spice Girls"],
//     "songs": [{ "artist": "TLC", "title": "No Scrubs" }] }
// "artists" pulls in every library song by those artists,
// "songs" names individual songs; either way a suggestion must
// exist in the library (the shared songbook when one is set,
// else the venue's derived player catalog, the same precedence
// as GET /api/songs). Next month the host swaps the file's
// contents (in Modify Venue, or by hand on the server) and the
// same button works for the next theme.
//
// Pins here:
//  - the setting defaults on, rides the public settings read,
//    and the admin write path accepts it;
//  - no theme file (or an empty one) means no suggestions, and
//    a corrupt file empties the list instead of breaking;
//  - the admin theme-night endpoints round-trip the file, and
//    the POST sanitizes what it stores;
//  - an artists entry derives the list from the library and
//    the list caps at 100 even with more matches;
//  - a songs entry names a song even when its artist is not
//    listed, and a named song that is not in the library never
//    appears;
//  - turning the setting off empties the endpoint, and back on
//    restores it;
//  - a theme-song request without initials is still refused;
//  - the markup wiring: the button + modal on the singer page,
//    the settings checkbox load/save in admin, the Modify Venue
//    editor, and a theme pick routing into openModal.
//
// Boots a throwaway copy of the server, same pattern as
// songbook-unify.test.js. Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const VENUE_HTML = fs.readFileSync(path.join(ROOT, 'public', 'venueid.html'), 'utf8');
const ADMIN_HTML = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
const SERVER_JS = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
let base;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- Static pins: markup and wiring -------------------------

test('the singer page carries the Theme Night Suggestions button and modal', () => {
    assert.ok(VENUE_HTML.includes('id="themeNightBtn"'), 'the button exists');
    assert.ok(VENUE_HTML.includes('Theme Night Suggestions'), 'the button is labeled Theme Night Suggestions');
    assert.ok(VENUE_HTML.includes('onclick="openThemeNight()"'), 'the button opens the suggestions list');
    assert.ok(VENUE_HTML.includes('id="themeNightModal"'), 'the suggestions modal exists');
    assert.ok(VENUE_HTML.includes('id="themeNightList"'), 'the modal has its list element');
    assert.ok(VENUE_HTML.includes('/api/theme-suggestions'), 'the page reads the suggestions endpoint');
});

test('the singer page shows the button only while the setting is on', () => {
    const btnTag = VENUE_HTML.match(/<button id="themeNightBtn"[^>]*>/);
    assert.ok(btnTag, 'the button tag is found');
    assert.ok(btnTag[0].includes('hidden'), 'the button starts hidden: it appears only once settings confirm the feature is on');
    assert.ok(VENUE_HTML.includes("document.getElementById('themeNightBtn').classList.toggle('hidden', s.themeNightSuggestionsEnabled === false)"),
        'the settings hook hides the button when the host setting is off');
});

test('a theme pick routes into the normal request dialog', () => {
    assert.ok(VENUE_HTML.includes('function pickThemeSong(artist, title, trackId)'),
        'the pick handler exists');
    const pick = VENUE_HTML.slice(VENUE_HTML.indexOf('function pickThemeSong'));
    assert.ok(pick.slice(0, 200).includes('openModal(artist, title, trackId)'),
        'picking a theme song opens openModal, the same dialog a search pick uses');
});

test('admin settings load and save the toggle', () => {
    assert.ok(ADMIN_HTML.includes('id="setThemeNightSuggestionsEnabled"'), 'the settings checkbox exists');
    assert.ok(ADMIN_HTML.includes("document.getElementById('setThemeNightSuggestionsEnabled').checked = s.themeNightSuggestionsEnabled !== false"),
        'opening Settings paints the checkbox from the stored setting (absent = on)');
    assert.ok(ADMIN_HTML.includes("themeNightSuggestionsEnabled: document.getElementById('setThemeNightSuggestionsEnabled').checked"),
        'saving Settings sends the toggle');
});

test('the Modify Venue dialog carries the theme list editor', () => {
    assert.ok(ADMIN_HTML.includes('id="themeNightSection"'), 'the editor section exists in the venue form');
    assert.ok(ADMIN_HTML.includes('id="vThemeNightJson"'), 'the editor textarea exists');
    assert.ok(ADMIN_HTML.includes('loadThemeNightEditor()'), 'opening the venue dialog loads the current list');
    assert.ok(ADMIN_HTML.includes('saveThemeNightList()'), 'the editor has its save');
    assert.ok(ADMIN_HTML.includes('/theme-night'), 'the editor talks to the theme-night endpoints');
});

test('the server defaults the setting on and keeps no baked-in theme list', () => {
    assert.ok(/themeNightSuggestionsEnabled: true/.test(SERVER_JS),
        'DEFAULT_SETTINGS carries themeNightSuggestionsEnabled: true');
    assert.ok(!SERVER_JS.includes('THEME_NIGHT_ARTISTS'),
        'no hardcoded artist list: the venue theme-night.json file is the list');
    assert.ok(SERVER_JS.includes("'theme-night.json'"),
        'the server names the per-venue theme file');
});

// --- Live server --------------------------------------------

let LIVE = null;
let serverProc = null;
let ownerToken = null;
let venue = null;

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
    LIVE = await fsp.mkdtemp(path.join(os.tmpdir(), 'theme-night-live-'));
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
    venue = r.data.venue;
    r = await api('POST', '/api/setup/complete', { token: ownerToken, body: {} });
    assert.equal(r.status, 200, 'setup complete: ' + JSON.stringify(r.data));

    // A book with 130 songs by two theme artists (65 NSYNC +
    // 60 Spice Girls), 3 Boyz II Men, 2 Destiny's Child, one
    // TLC song, and 2 non-theme rows.
    const rows = ['Artist,Title'];
    for (let i = 1; i <= 65; i++) rows.push(`NSYNC,Boy Song ${i}`);
    for (let i = 1; i <= 60; i++) rows.push(`Spice Girls,Girl Song ${i}`);
    rows.push('Boyz II Men,Motownphilly');
    rows.push('Boyz II Men,End of the Road');
    rows.push('Boyz II Men,Water Runs Dry');
    rows.push("Destiny's Child,Say My Name");
    rows.push("Destiny's Child,Survivor");
    rows.push('TLC,No Scrubs');
    rows.push('Metallica,Enter Sandman');
    rows.push('ABBA,Waterloo');
    const up = await api('POST', `/api/admin/venues/${encodeURIComponent(venue.id)}/songbook`, {
        token: ownerToken, body: { csv: rows.join('\n') + '\n' }
    });
    assert.equal(up.status, 200, 'songbook upload: ' + JSON.stringify(up.data));
    assert.equal(up.data.count, 133);
});

test.after(async () => {
    if (serverProc && serverProc.exitCode === null) {
        serverProc.kill('SIGTERM');
        await new Promise((r) => { serverProc.on('exit', r); setTimeout(r, 3000); });
        if (serverProc.exitCode === null) serverProc.kill('SIGKILL');
    }
    if (LIVE) await fsp.rm(LIVE, { recursive: true, force: true }).catch(() => {});
});

const suggestions = () => api('GET', '/api/theme-suggestions?venueId=' + encodeURIComponent(venue.id));
const publicSettings = () => api('GET', '/api/settings?venueId=' + encodeURIComponent(venue.id));
const themeNightPath = () => `/api/admin/venues/${encodeURIComponent(venue.id)}/theme-night`;
const themeFileOnDisk = () => path.join(LIVE, 'players', String(venue.id), 'theme-night.json');

test('the setting defaults on in the public settings read', async () => {
    const s = await publicSettings();
    assert.equal(s.status, 200);
    assert.equal(s.data.themeNightSuggestionsEnabled, true,
        'a host who never touched Settings has the feature on');
});

test('with no theme file the endpoint is enabled but empty, and the admin read is empty', async () => {
    const r = await suggestions();
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.enabled, true);
    assert.deepEqual(r.data.items, [], 'no theme file, no suggestions');
    const g = await api('GET', themeNightPath(), { token: ownerToken });
    assert.equal(g.status, 200);
    assert.deepEqual(g.data.artists, []);
    assert.deepEqual(g.data.songs, []);
});

test('the admin POST writes the venue file and the list derives from it, capped at 100', async () => {
    const post = await api('POST', themeNightPath(), {
        token: ownerToken,
        body: { artists: ['NSYNC', 'Spice Girls', 'Boyz II Men', "Destiny's Child"], songs: [] }
    });
    assert.equal(post.status, 200, JSON.stringify(post.data));
    assert.deepEqual(post.data.artists, ['NSYNC', 'Spice Girls', 'Boyz II Men', "Destiny's Child"]);

    const onDisk = JSON.parse(await fsp.readFile(themeFileOnDisk(), 'utf8'));
    assert.deepEqual(onDisk.artists, post.data.artists,
        'the list is a plain file in the venue folder, editable by hand');

    const r = await suggestions();
    assert.equal(r.data.enabled, true);
    assert.equal(r.data.total, 130, 'all 130 songs by the listed artists are counted');
    assert.equal(r.data.items.length, 100, 'the list itself is capped at 100');
    const allowed = new Set(['NSYNC', 'Spice Girls', 'Boyz II Men', "Destiny's Child"]);
    for (const item of r.data.items) {
        assert.ok(allowed.has(item.artist), 'only listed artists appear, got: ' + item.artist);
        assert.ok(item.title, 'every item carries a title');
    }
});

test('a songs entry names a song without listing its artist; a song missing from the library never appears', async () => {
    const post = await api('POST', themeNightPath(), {
        token: ownerToken,
        body: {
            artists: [],
            songs: [
                { artist: 'TLC', title: 'No Scrubs' },
                { artist: 'TLC', title: 'Not In The Library' }
            ]
        }
    });
    assert.equal(post.status, 200, JSON.stringify(post.data));
    const r = await suggestions();
    assert.equal(r.data.total, 1, 'only the named song that exists in the library counts');
    assert.deepEqual(r.data.items, [{ artist: 'TLC', title: 'No Scrubs' }]);
});

test('the POST sanitizes junk out of what it stores', async () => {
    const post = await api('POST', themeNightPath(), {
        token: ownerToken,
        body: {
            artists: ['NSYNC', ' nsync ', '', 42, 'NSYNC'],
            songs: [{ artist: 'TLC', title: 'No Scrubs' }, { artist: '', title: 'X' }, { title: 'Y' }, 'junk', null]
        }
    });
    assert.equal(post.status, 200, JSON.stringify(post.data));
    assert.deepEqual(post.data.artists, ['NSYNC'], 'duplicates, blanks, and non-strings are dropped');
    assert.deepEqual(post.data.songs, [{ artist: 'TLC', title: 'No Scrubs' }], 'only complete song entries survive');
});

test('a corrupt theme file empties the list instead of breaking the endpoint', async () => {
    await fsp.mkdir(path.dirname(themeFileOnDisk()), { recursive: true });
    await fsp.writeFile(themeFileOnDisk(), '{ this is not json');
    const r = await suggestions();
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.enabled, true);
    assert.deepEqual(r.data.items, [], 'a hand-edit typo means no suggestions, not an error');
    // Restore a working list for the tests below.
    const post = await api('POST', themeNightPath(), {
        token: ownerToken, body: { artists: ['NSYNC'], songs: [] }
    });
    assert.equal(post.status, 200);
});

test('turning the setting off empties the endpoint and the public read; back on restores it', async () => {
    let r = await api('POST', '/api/admin/settings', { token: ownerToken, body: { themeNightSuggestionsEnabled: false } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.settings.themeNightSuggestionsEnabled, false, 'the admin write accepts the toggle');

    const off = await suggestions();
    assert.equal(off.data.enabled, false, 'the endpoint reports the feature off');
    assert.deepEqual(off.data.items, [], 'and serves no songs while off');
    const sOff = await publicSettings();
    assert.equal(sOff.data.themeNightSuggestionsEnabled, false,
        'the public settings read carries the off state the singer page hides the button from');

    r = await api('POST', '/api/admin/settings', { token: ownerToken, body: { themeNightSuggestionsEnabled: true } });
    assert.equal(r.status, 200);
    const on = await suggestions();
    assert.equal(on.data.enabled, true);
    assert.equal(on.data.items.length, 65, 'the NSYNC list from the venue file is back when the setting returns');
});

test('a theme song still needs name AND initials through the normal request flow', async () => {
    const noInitials = await api('POST', '/api/request', {
        body: { name: 'Test Singer', artist: 'NSYNC', title: 'Boy Song 1', venueId: venue.id }
    });
    assert.equal(noInitials.status, 400, 'no initials, no request: ' + JSON.stringify(noInitials.data));
    const ok = await api('POST', '/api/request', {
        body: { name: 'Test Singer', initials: 'TS', artist: 'NSYNC', title: 'Boy Song 1', venueId: venue.id }
    });
    assert.equal(ok.status, 200, 'the same song with the pair goes through: ' + JSON.stringify(ok.data));
});
