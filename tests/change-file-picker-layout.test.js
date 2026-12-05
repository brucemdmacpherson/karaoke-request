// Tests for the player change-track dialog layout (Bruce,
// Dec 5 2026): the popup from the queue's change-track button
// did not match the admin dashboard's track picker, whose
// layout Bruce much prefers. The dialog now renders its
// results as a table with the dashboard picker's structure
// (columns Artist, Title, Album, Key, Time; the same editable
// prefilled search; one click on a row picks the track),
// styled in the player's dark theme. The corrupted marking
// is the dashboard's red Corrupted badge (dark palette),
// replacing the "(corrupted zip)" suffix. Change-track
// semantics at the time: applyChangeFile attach + history
// track-changed event + prefetch invalidation (the restart
// when playing was removed by the v3.9.60 playback-safety
// change; see tests/change-file-playback-safe.test.js);
// these tests pin the rendered structure and the row
// interaction, plus the dashboard-only elements that were
// deliberately NOT copied.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const PLAYER = path.join(ROOT, 'public', 'player');
const APP_JS = fs.readFileSync(path.join(PLAYER, 'app.js'), 'utf8');
const INDEX_HTML = fs.readFileSync(path.join(PLAYER, 'index.html'), 'utf8');
const Search = require(path.join(PLAYER, 'lib', 'search.js'));
const KeyName = require(path.join(PLAYER, 'lib', 'keyname.js'));

test('the dialog markup carries the dashboard picker table structure', () => {
    const at = INDEX_HTML.indexOf('id="changeFileDialog"');
    assert.ok(at >= 0, 'the change-file dialog exists');
    const dialog = INDEX_HTML.slice(at, at + 2200);
    assert.ok(dialog.includes('<table class="change-file-table">'), 'results render in a table');
    const cols = ['<th>Artist</th>', '<th>Title</th>', '<th>Album</th>', '<th>Key</th>', '<th>Time</th>'];
    let last = -1;
    for (const col of cols) {
        const i = dialog.indexOf(col);
        assert.ok(i > last, 'column header present, in dashboard order: ' + col);
        last = i;
    }
    assert.ok(dialog.includes('<tbody id="changeFileList"></tbody>'), 'results land in the table body');
    assert.ok(dialog.includes('id="changeFileSearch"'), 'the editable search field is kept');
    // Dashboard-only elements deliberately not copied.
    assert.ok(!dialog.includes('Needs Attention'), 'no Needs Attention button in the player dialog');
    assert.ok(!dialog.includes('Dismiss request'), 'no Dismiss request button in the player dialog');
});

test('the dialog styling stays the player dark theme (layout copy, not a color copy)', () => {
    assert.ok(INDEX_HTML.includes('#changeFileDialog {\n        background: #1a1a1a;'),
        'the dialog keeps its dark background');
    assert.ok(INDEX_HTML.includes('.corrupt-badge'), 'the corrupted badge has a dark-theme style');
    assert.ok(!INDEX_HTML.includes('bg-indigo-50'), 'no dashboard utility colors leaked into the player page');
});

test('renderChangeFileList no longer uses the "(corrupted zip)" suffix', () => {
    const m = APP_JS.match(/function renderChangeFileList\(precomputed\) \{[\s\S]*?\n\}/);
    assert.ok(m, 'renderChangeFileList found');
    assert.ok(!m[0].includes('(corrupted zip)'), 'the old suffix is gone');
    assert.ok(m[0].includes("badge.className = 'corrupt-badge'"), 'the badge is rendered instead');
    assert.ok(m[0].includes("document.createElement('tr')"), 'rows are table rows');
    assert.ok(m[0].includes("document.createElement('td')"), 'cells are table cells');
});

// --- rendering, with a recording fake DOM -------------------------------------

function fakeElement(tag) {
    return {
        tagName: String(tag || '').toUpperCase(),
        children: [],
        listeners: {},
        className: '',
        textContent: '',
        title: '',
        innerHTML: '',
        appendChild(child) { this.children.push(child); return child; },
        addEventListener(type, fn) { this.listeners[type] = fn; }
    };
}

function renderWith(tracks, query) {
    const els = {
        changeFileSearch: Object.assign(fakeElement('input'), { value: query || '' }),
        changeFileList: fakeElement('tbody'),
        changeFileStatus: fakeElement('p')
    };
    const applied = [];
    const sandbox = {
        console,
        state: { library: tracks },
        Search,
        KeyName,
        // v3.9.60: renderChangeFileList dispatches to a
        // throttled search while a track is on stage; these
        // rendering tests exercise the idle (full-speed) path,
        // so karaokeBusy reports false and the visible-tracks
        // cache is the plain non-audio filter.
        karaokeBusy: () => false,
        changeFileVisibleTracks: () => tracks.filter(t => t.kind !== 'audio'),
        changeFileSearchGen: 0,
        $: (id) => els[id],
        document: {
            createElement: (tag) => fakeElement(tag),
            createTextNode: (text) => ({ isText: true, textContent: text })
        },
        fmtTime: (s) => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0'),
        applyChangeFile: (track) => { applied.push(track); }
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    const src = APP_JS.match(/function renderChangeFileList\(precomputed\) \{[\s\S]*?\n\}/)[0];
    vm.runInContext(src + '\nthis.__render = renderChangeFileList;', sandbox);
    vm.runInContext('__render()', sandbox);
    return { els, applied };
}

const TRACKS = [
    { id: 't1', kind: 'cdg', artist: 'ABBA', title: 'Waterloo', lyrxAlbum: 'Gold', lyrxPitchKey: '4', durationMs: 187000 },
    { id: 't2', kind: 'cdg', artist: 'ABBA', title: 'Fernando', lyrxAlbum: '', lyrxPitchKey: '1', durationMs: 240000, corrupted: { at: 'x', reason: 'bad zip' } },
    { id: 't3', kind: 'cdg', artist: 'ABBA', title: 'Mamma Mia', lyrxAlbum: 'Gold', lyrxPitchKey: '', durationMs: -1, missing: true },
    { id: 't4', kind: 'audio', artist: 'ABBA', title: 'Audio Only', lyrxAlbum: '', lyrxPitchKey: '', durationMs: 1000 }
];

test('rows carry the five dashboard columns in order', () => {
    const { els } = renderWith(TRACKS, '');
    const rows = els.changeFileList.children;
    assert.strictEqual(rows.length, 3, 'audio-only tracks stay excluded');
    assert.ok(rows.every(r => r.tagName === 'TR'), 'every result is a table row');
    assert.deepStrictEqual(rows[0].children.map(c => c.textContent),
        ['ABBA', 'Waterloo', 'Gold', 'C', '3:07'],
        'artist, title, album, key (note name), time');
    assert.deepStrictEqual(rows[1].children.map(c => c.textContent),
        ['ABBA', 'Fernando', '', 'A', '4:00']);
    assert.ok(els.changeFileStatus.textContent.includes('3 track(s)'), 'the status line counts the results');
});

test('a corrupted track shows the Corrupted badge and stays clickable', () => {
    const { els, applied } = renderWith(TRACKS, '');
    const titleCell = els.changeFileList.children[1].children[1];
    const badge = titleCell.children.find(c => c.className === 'corrupt-badge');
    assert.ok(badge, 'the badge is in the title cell');
    assert.strictEqual(badge.textContent, 'Corrupted');
    assert.strictEqual(badge.title, 'bad zip', 'the badge tooltip carries the corruption reason');
    const row = els.changeFileList.children[1];
    assert.strictEqual(typeof row.listeners.click, 'function', 'a corrupted row stays pickable');
    row.listeners.click();
    assert.strictEqual(applied.length, 1);
    assert.strictEqual(applied[0].id, 't2', 'clicking applies the change with that track');
});

test('a missing track is dimmed, badged, and not clickable; a normal row click applies the change', () => {
    const { els, applied } = renderWith(TRACKS, '');
    const missingRow = els.changeFileList.children[2];
    assert.ok(missingRow.className.includes('missing'), 'the missing row is marked');
    const badge = missingRow.children[1].children.find(c => c.className === 'missing-badge');
    assert.ok(badge && badge.textContent === 'Missing', 'the missing badge shows');
    assert.strictEqual(missingRow.listeners.click, undefined, 'a missing track cannot be picked');
    els.changeFileList.children[0].listeners.click();
    assert.strictEqual(applied.length, 1);
    assert.strictEqual(applied[0].id, 't1', 'a normal row click goes through applyChangeFile (change-track semantics preserved)');
});
