// Regression test for the track picker initial-search bug
// (Bruce, live, Dec 5 2026): when the dashboard track picker
// opened, the song results did NOT load. They only appeared
// after he clicked into the search field and deleted a
// character. Cause: openTrackPicker ran only the exact-
// versions load (mode=versions, which requires the request's
// artist AND title to match the library backup exactly), and
// the broader library SEARCH with the prefilled query ran
// only in response to an input event. Whenever the request's
// artist/title differed at all from the library's (his live
// case: the request said "Mr. Mister", the library holds
// "Mr Mister"), versions came back empty and the picker sat
// empty until the first edit.
//
// Fix: openTrackPicker now runs searchTrackPicker with the
// prefilled query on open, so the songs are simply there.
// Clearing the field still routes to the exact versions
// (searchTrackPicker's empty-query path), and editing still
// re-searches, unchanged.
//
// The player's change-track dialog was checked too: it runs
// its render (with the prefilled title) on open already
// (openChangeFileDialog calls renderChangeFileList), so it
// does not have this flaw; a pin below keeps it that way.
//
// These tests extract the picker functions from admin.html
// and run them with a scripted adminFetch, in the style of
// tests/history-outbox.test.js.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const ADMIN_HTML = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
const APP_JS = fs.readFileSync(path.join(ROOT, 'public', 'player', 'app.js'), 'utf8');

function extract(name, isAsync) {
    const re = new RegExp((isAsync ? 'async function ' : 'function ') + name + '\\([\\s\\S]*?\\n {8}\\}');
    const m = ADMIN_HTML.match(re);
    assert.ok(m, 'expected to find ' + name + ' in admin.html');
    return m[0];
}

function makePickerEnv() {
    const fetches = [];
    const els = {};
    function el(id) {
        if (!els[id]) {
            els[id] = {
                textContent: '', value: '', innerHTML: '', style: {},
                classList: {
                    _set: new Set(id === 'trackPickerModal' ? ['hidden'] : []),
                    add(c) { this._set.add(c); },
                    remove(c) { this._set.delete(c); },
                    toggle(c, force) { if (force) this._set.add(c); else this._set.delete(c); },
                    contains(c) { return this._set.has(c); }
                },
                querySelectorAll: () => []
            };
        }
        return els[id];
    }
    const versionsItems = []; // the exact-match load finds nothing (the live case)
    const searchItems = [{ trackId: 't1', artist: 'Mr Mister', title: 'Kyrie', album: 'Welcome To The Real World', key: '4', timeMs: 267000, kind: 'cdg' }];
    const sandbox = {
        console,
        document: { getElementById: el },
        currentActiveVenueData: { id: 'v1' },
        // Dec 14, 2026: pickerKeyName delegates to the shared
        // lib the page loads (lib/keyname.js); the harness
        // supplies the real module the same way.
        KaraokeKeyName: require(path.join(ROOT, 'public', 'player', 'lib', 'keyname.js')),
        // Same pattern: fmtPickerTime delegates to the shared
        // lib/timefmt.js the page loads in its head.
        KaraokeTimefmt: require(path.join(ROOT, 'public', 'player', 'lib', 'timefmt.js')),
        // Dec 14, 2026 (Phase 4): renderTrackPickerList
        // delegates to the shared picker component
        // (lib/pickerui.js) the page loads; same supply.
        KaraokePickerUi: require(path.join(ROOT, 'public', 'player', 'lib', 'pickerui.js')),
        escapeHTML: (s) => String(s == null ? '' : s),
        URLSearchParams,
        adminFetch: async (url) => {
            fetches.push(url);
            const isVersions = url.includes('mode=versions');
            return {
                ok: true,
                json: async () => ({ backup: true, items: isVersions ? versionsItems : searchItems })
            };
        }
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    const src = [
        'let trackPickerCtx = null;',
        'let trackPickerTimer = null;',
        // Dec 8, 2026: the picker's open generation (stale
        // responses are discarded against it).
        'let trackPickerGen = 0;',
        extract('fmtPickerTime', false),
        extract('pickerKeyName', false),
        extract('renderTrackPickerList', false),
        extract('loadTrackPickerVersions', true),
        extract('searchTrackPicker', true),
        extract('openTrackPicker', false),
        'this.__open = openTrackPicker; this.__search = searchTrackPicker;'
    ].join('\n');
    vm.runInContext(src, sandbox);
    return { sandbox, fetches, els };
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

test('opening the picker runs the search with the prefilled query, no input event needed', async () => {
    const env = makePickerEnv();
    env.sandbox.__open({ mode: 'request', name: 'Will', artist: 'Mr. Mister', title: 'Kyrie', pitch: '0', singers: 1 });
    await sleep(50); // let the open-time fetch settle; NO input event is fired
    const searchFetch = env.fetches.find(u => u.includes('q=Kyrie'));
    assert.ok(searchFetch, 'a library search for the prefilled title ran on open; fetches were: ' + JSON.stringify(env.fetches));
    assert.ok(!env.fetches.some(u => u.includes('mode=versions')),
        'the exact-versions load is not the open-time load any more');
    assert.ok(env.els.trackPickerList.innerHTML.includes('Kyrie'),
        'the results are rendered in the list on open');
    assert.ok(env.els.trackPickerList.innerHTML.includes('Mr Mister'),
        'the library artist (not the request spelling) is what shows');
});

test('editing and clearing keep their behavior: an edit re-searches, clearing returns to the exact versions', async () => {
    const env = makePickerEnv();
    env.sandbox.__open({ mode: 'request', name: 'Will', artist: 'Mr. Mister', title: 'Kyrie', pitch: '0', singers: 1 });
    await sleep(50);
    env.fetches.length = 0;
    await env.sandbox.__search('Kyri');
    assert.ok(env.fetches.some(u => u.includes('q=Kyri')), 'an edit re-searches with the edited query');
    env.fetches.length = 0;
    await env.sandbox.__search('');
    assert.ok(env.fetches.some(u => u.includes('mode=versions')), 'clearing the field returns to the exact versions load');
    env.fetches.length = 0;
    await env.sandbox.__search('   ');
    assert.ok(env.fetches.some(u => u.includes('mode=versions')), 'a whitespace-only query also returns to versions');
});

test('a new open clears the previous results at once, and a late response for the old request never renders', async () => {
    // A scripted fetch whose resolution this test controls,
    // so the first request's search can land AFTER the second
    // request has already opened (the Dec 8, 2026 staleness:
    // the previous request's rows stayed visible and clickable
    // for an extended period, risking the wrong attach).
    const pending = [];
    const env = makePickerEnv();
    env.sandbox.adminFetch = (url) => {
        env.fetches.push(url);
        return new Promise((resolve) => pending.push({ url, resolve }));
    };
    const itemsFor = (title) => [{ trackId: 't-' + title, artist: 'A ' + title, title, album: '', key: '4', timeMs: 1000, kind: 'cdg' }];
    env.sandbox.__open({ mode: 'request', name: 'First', artist: 'A One', title: 'One', pitch: '0', singers: 1 });
    env.sandbox.__open({ mode: 'request', name: 'Second', artist: 'A Two', title: 'Two', pitch: '0', singers: 1 });
    assert.ok(env.els.trackPickerList.innerHTML.includes('Searching the library'),
        'the second open shows a searching row, not the first request\'s results');
    assert.ok(!env.els.trackPickerList.innerHTML.includes('data-trackid'),
        'no clickable rows from the previous request remain');
    // The FIRST request's response lands late: it must be
    // discarded, not rendered under the second request.
    const first = pending.find(p => p.url.includes('q=One'));
    assert.ok(first, 'the first search was issued');
    first.resolve({ ok: true, json: async () => ({ backup: true, items: itemsFor('One') }) });
    await sleep(30);
    assert.ok(!env.els.trackPickerList.innerHTML.includes('t-One'),
        'the stale response for the first request is dropped');
    assert.ok(env.els.trackPickerList.innerHTML.includes('Searching the library'),
        'the list is still waiting on the current request');
    // The current request's response lands: it renders.
    const second = pending.find(p => p.url.includes('q=Two'));
    assert.ok(second, 'the second search was issued');
    second.resolve({ ok: true, json: async () => ({ backup: true, items: itemsFor('Two') }) });
    await sleep(30);
    assert.ok(env.els.trackPickerList.innerHTML.includes('t-Two'), 'the current request\'s results render');
    assert.strictEqual(env.els.trackPickerStatus.textContent, '', 'the searching status clears when results land');
});

test('static pin: openTrackPicker runs the prefilled search on open', () => {
    const m = ADMIN_HTML.match(/function openTrackPicker\(ctx\) \{[\s\S]*?\n {8}\}/);
    assert.ok(m, 'openTrackPicker found in admin.html');
    assert.ok(m[0].includes("searchTrackPicker(document.getElementById('trackPickerSearch').value)"),
        'open runs searchTrackPicker with the field value (the prefilled query)');
});

test('the player change-track dialog already searches on open (pin against regressing it)', () => {
    const m = APP_JS.match(/function openChangeFileDialog\(item\) \{[\s\S]*?\n\}/);
    assert.ok(m, 'openChangeFileDialog found in app.js');
    assert.ok(m[0].includes('renderChangeFileList()'), 'the player dialog renders its results on open');
    assert.ok(m[0].indexOf('renderChangeFileList()') < m[0].indexOf('showModal()'),
        'the render happens as part of opening, not in response to an input event');
});
