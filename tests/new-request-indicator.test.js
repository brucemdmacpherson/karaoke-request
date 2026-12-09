// New-request indicator (Bruce, Dec 8, 2026): the player
// header flashes "You have a new song request!" while singer
// requests wait in the venue's New Requests pen, and clears
// when the pen empties (the host accepted or dismissed the
// last one on the dashboard). The sync inbox already carries
// the pending list on every poll (server.js sends requests:
// state.pendingRequests); the player only reads the count, it
// never acks or consumes a pending request (applyServerRequests
// stays the no-op stub). Before the first inbox arrives the
// element stays in its initial hidden state.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const APP_JS = fs.readFileSync(path.join(ROOT, 'public', 'player', 'app.js'), 'utf8');
const PLAYER_HTML = fs.readFileSync(path.join(ROOT, 'public', 'player', 'index.html'), 'utf8');
const PLAYER_CSS = fs.readFileSync(path.join(ROOT, 'public', 'player', 'style.css'), 'utf8');

function extract(re, label) {
    const m = APP_JS.match(re);
    assert.ok(m, 'expected to find ' + label + ' in app.js');
    return m[0];
}

// Runs the real updateNewRequestIndicator against a fake
// element standing in for #newRequestAlert, with the same $
// helper shape app.js uses.
function runIndicator() {
    const src = extract(/function updateNewRequestIndicator\(requests\) \{[\s\S]*?\n\}/, 'updateNewRequestIndicator');
    const el = { hidden: true };
    const sandbox = {
        console,
        $: (id) => (id === 'newRequestAlert' ? el : null)
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(src + '\nthis.__update = updateNewRequestIndicator;', sandbox);
    return { update: sandbox.__update, el };
}

test('served player page: the header carries the alert element with the exact words, starting hidden', () => {
    const m = PLAYER_HTML.match(/<span class="new-request-alert" id="newRequestAlert" hidden>([^<]*)<\/span>/);
    assert.ok(m, 'expected the #newRequestAlert span in the player header');
    assert.equal(m[1], 'You have a new song request!');
    // It lives in the header bar, before the spacer that pushes
    // the Singer display / Diagnostics buttons to the right.
    const header = PLAYER_HTML.slice(PLAYER_HTML.indexOf('<header>'), PLAYER_HTML.indexOf('</header>'));
    assert.ok(header.includes('id="newRequestAlert"'), 'the alert is inside the header bar');
    assert.ok(header.indexOf('id="statusLine"') < header.indexOf('id="newRequestAlert"'),
        'the alert sits after the status line in the header row');
});

test('player CSS: the alert flashes by CSS animation only, and keeps its space while hidden', () => {
    assert.match(PLAYER_CSS, /header \.new-request-alert \{[^}]*visibility: hidden;/,
        'hidden state reserves the space (visibility, not display)');
    assert.match(PLAYER_CSS, /header \.new-request-alert:not\(\[hidden\]\) \{[^}]*animation: new-request-flash/,
        'visible state runs the flash animation');
    assert.match(PLAYER_CSS, /@keyframes new-request-flash \{/, 'the flash keyframes exist');
});

test('indicator: an empty pending list keeps the alert hidden', () => {
    const { update, el } = runIndicator();
    update([]);
    assert.equal(el.hidden, true);
});

test('indicator: one pending request shows the alert', () => {
    const { update, el } = runIndicator();
    update([{ id: 'r1', name: 'Singer', song: 'A Song' }]);
    assert.equal(el.hidden, false);
});

test('indicator: several pending requests show the alert', () => {
    const { update, el } = runIndicator();
    update([{ id: 'r1' }, { id: 'r2' }, { id: 'r3' }]);
    assert.equal(el.hidden, false);
});

test('indicator: the alert clears when the pen empties after an accept or dismiss', () => {
    const { update, el } = runIndicator();
    update([{ id: 'r1' }, { id: 'r2' }]);
    assert.equal(el.hidden, false);
    update([]);
    assert.equal(el.hidden, true, 'last pending request gone: alert hidden again');
});

test('indicator: a missing or malformed list hides the alert instead of throwing', () => {
    const { update, el } = runIndicator();
    el.hidden = false;
    update(undefined);
    assert.equal(el.hidden, true);
    el.hidden = false;
    update(null);
    assert.equal(el.hidden, true);
});

test('wiring: every inbox poll refreshes the indicator from the pending list', () => {
    assert.match(APP_JS, /updateNewRequestIndicator\(inbox\.requests \|\| \[\]\);/,
        'onInbox drives the indicator from inbox.requests on every poll');
});

test('the pending-request pass itself is unchanged: applyServerRequests still acks nothing', async () => {
    const src = extract(/async function applyServerRequests\(requests\) \{[\s\S]*?\n\}/, 'applyServerRequests');
    const sandbox = { console };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(src + '\nthis.__apply = applyServerRequests;', sandbox);
    assert.deepEqual(await sandbox.__apply([{ id: 'r1' }]), [], 'no request ids are acked');
});
