// Tests for the player change-track dialog layout (Bruce,
// Dec 5 2026): the popup from the queue's change-track button
// did not match the admin dashboard's track picker, whose
// layout Bruce much prefers. The dialog renders its results
// as a table with the dashboard picker's structure (columns
// Artist, Title, Album, Key, Time; the same editable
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
//
// Parity pass (Dec 5, 2026): Bruce live-checked the result
// and it still was not the same as the dashboard picker, so
// the dialog now also matches the dashboard on: the
// "artist - title" subtitle, the section order (title,
// subtitle, search, table, status, footer "Not now" button,
// hint), the search placeholder and input type, the 200 ms
// search debounce, the dashboard's own search rules
// (lib/picker.js: folded artist+title matching, exact
// versions on an empty field, playable tracks only, 50-row
// cap, rounding time format), the in-table empty row, and
// no result-count line. Unplayable tracks (missing files,
// KCP streaming, audio-only) are excluded outright, as the
// dashboard's picker excludes them, instead of showing
// dimmed with a Missing badge. The parity pins for the
// search rules themselves live in
// tests/change-file-picker-parity.test.js.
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
const Picker = require(path.join(PLAYER, 'lib', 'picker.js'));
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

test('the dialog sections follow the dashboard order: title, subtitle, search, table, status, footer, hint', () => {
    const at = INDEX_HTML.indexOf('id="changeFileDialog"');
    const dialog = INDEX_HTML.slice(at, at + 2200);
    const order = [
        'id="changeFileTitle"',
        'id="changeFileSub"',
        'id="changeFileSearch"',
        'id="changeFileList"',
        'id="changeFileStatus"',
        'id="changeFileCloseBtn"',
        'change-file-hint'
    ];
    let last = -1;
    for (const marker of order) {
        const i = dialog.indexOf(marker);
        assert.ok(i > last, 'section present, in dashboard order: ' + marker);
        last = i;
    }
    assert.ok(dialog.includes('placeholder="Search the karaoke library..."'),
        'the search placeholder is the dashboard pickers');
    assert.ok(dialog.includes('<input type="text" id="changeFileSearch"'),
        'the search field is a text input, like the dashboard (not type=search)');
    assert.ok(dialog.includes('>Not now</button>'),
        'the footer close button carries the dashboard change-mode label');
    assert.ok(dialog.includes('Tap a row to attach that track.'),
        'the dashboard hint text is under the footer');
});

test('the dialog styling stays the player dark theme (layout copy, not a color copy)', () => {
    assert.ok(INDEX_HTML.includes('#changeFileDialog {\n        background: #1a1a1a;'),
        'the dialog keeps its dark background');
    assert.ok(INDEX_HTML.includes('.corrupt-badge'), 'the corrupted badge has a dark-theme style');
    assert.ok(!INDEX_HTML.includes('bg-indigo-50'), 'no dashboard utility colors leaked into the player page');
    assert.ok(INDEX_HTML.includes('width: min(768px, 96vw)'), 'the card is the dashboard pickers max-w-3xl wide');
    assert.ok(!INDEX_HTML.includes('.missing-badge'), 'the Missing badge styling is gone (unplayable tracks are excluded, as in the dashboard)');
});

test('renderChangeFileList renders through the shared picker component (Phase 4)', () => {
    const m = APP_JS.match(/function renderChangeFileList\(precomputed\) \{[\s\S]*?\n\}/);
    assert.ok(m, 'renderChangeFileList found');
    assert.ok(!m[0].includes('(corrupted zip)'), 'the old suffix is gone');
    assert.ok(m[0].includes("PickerUi.rowsHtml(results, 'player', { recheck: true })"),
        'the rows come from the one shared component (lib/pickerui.js), in the player theme');
    assert.ok(m[0].includes('PickerUi.emptyHtml'), 'the empty row comes from the component too');
    assert.ok(!m[0].includes('missing-badge'), 'no Missing badge: unplayable tracks never reach the render');
    assert.ok(m[0].includes('Picker.search(state.library, query)'), 'the search runs the dashboard rules (lib/picker.js)');
    assert.ok(m[0].includes('Picker.versions(state.library'), 'an empty field shows the exact versions, like the dashboard');
    assert.ok(require('node:fs').readFileSync(path.join(PLAYER, 'lib', 'pickerui.js'), 'utf8').includes('Timefmt.formatMsRounded'),
        'the component formats times with the dashboard rounding format (the same one Picker.fmtTimeMs wraps)');
    assert.ok(!m[0].includes('track(s)'), 'no result-count line, as in the dashboard');
    assert.ok(INDEX_HTML.includes('lib/pickerui.js'), 'the player page loads the shared component');
});

// --- rendering, through the shared component's markup -------------------------
// Phase 4 (Dec 14, 2026): the player renders the component's
// HTML (lib/pickerui.js) instead of building DOM nodes, the
// dashboard's own pattern. The harness below executes the
// real renderChangeFileList against a list element that
// captures innerHTML and hands back clickable stand-ins for
// the rows and Recheck buttons the markup declares, so the
// structure AND the click behaviour stay pinned.

const PickerUi = require(path.join(PLAYER, 'lib', 'pickerui.js'));

function fakeClickable(attrs) {
    return {
        attrs,
        listeners: {},
        disabled: false,
        textContent: '',
        getAttribute(name) { return this.attrs[name] || null; },
        addEventListener(type, fn) { this.listeners[type] = fn; }
    };
}

function fakeListElement() {
    // Clickable stand-ins are cached per attribute value, so
    // the objects a test retrieves are the very ones the
    // render bound its listeners to.
    const cache = new Map();
    return {
        innerHTML: '',
        querySelectorAll(selector) {
            const attr = selector.includes('data-recheck') ? 'data-recheck' : 'data-trackid';
            const out = [];
            const re = new RegExp(attr + '="([^"]+)"', 'g');
            let m;
            while ((m = re.exec(this.innerHTML)) !== null) {
                const key = attr + '=' + m[1];
                if (!cache.has(key)) cache.set(key, fakeClickable({ [attr]: m[1] }));
                out.push(cache.get(key));
            }
            return out;
        }
    };
}

function fakeElement(tag) {
    return { tagName: String(tag || '').toUpperCase(), value: '', textContent: '' };
}

function rowHtmlList(html) {
    return html.split('<tr class="change-file-row"').slice(1).map(r => '<tr class="change-file-row"' + r);
}

function cellTexts(rowHtml) {
    const cells = [];
    const re = /<td>([\s\S]*?)<\/td>/g;
    let m;
    while ((m = re.exec(rowHtml)) !== null) cells.push(m[1].replace(/<[^>]+>/g, '').trim());
    return cells;
}

function renderWith(tracks, query, item) {
    const els = {
        changeFileSearch: Object.assign(fakeElement('input'), { value: query || '' }),
        changeFileList: fakeListElement(),
        changeFileStatus: fakeElement('p')
    };
    const applied = [];
    const sandbox = {
        console,
        state: { library: tracks },
        Picker,
        PickerUi,
        KeyName,
        // renderChangeFileList dispatches to a throttled
        // search while a track is on stage; these rendering
        // tests exercise the idle (full-speed) path, so
        // karaokeBusy reports false and the visible-tracks
        // cache is the plain non-audio filter.
        karaokeBusy: () => false,
        changeFileVisibleTracks: () => tracks.filter(t => t.kind !== 'audio'),
        changeFileSearchGen: 0,
        changeFileItem: item || null,
        $: (id) => els[id],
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
    { id: 't4', kind: 'audio', artist: 'ABBA', title: 'Audio Only', lyrxAlbum: '', lyrxPitchKey: '', durationMs: 1000 },
    { id: 't5', kind: 'cdg', artist: 'ABBA', title: 'Streaming Only', lyrxAlbum: '', lyrxPitchKey: '', durationMs: 1000, ostatus: '1' }
];

test('rows carry the five dashboard columns in order', () => {
    const { els } = renderWith(TRACKS, 'ABBA');
    const rows = rowHtmlList(els.changeFileList.innerHTML);
    assert.strictEqual(rows.length, 2, 'only the playable tracks render');
    assert.deepStrictEqual(cellTexts(rows[0]),
        ['ABBA', 'Waterloo', 'Gold', 'C', '3:07'],
        'artist, title, album, key (note name), time');
    assert.deepStrictEqual(cellTexts(rows[1]).slice(0, 1), ['ABBA']);
    assert.ok(cellTexts(rows[1])[1].startsWith('Fernando'), 'the title cell leads with the title');
    assert.deepStrictEqual(cellTexts(rows[1]).slice(2), ['', 'A', '4:00']);
    assert.strictEqual(els.changeFileStatus.textContent, '', 'no result-count line, as in the dashboard');
});

test('a corrupted track shows the Corrupted badge and stays clickable', () => {
    const { els, applied } = renderWith(TRACKS, 'ABBA');
    const rows = rowHtmlList(els.changeFileList.innerHTML);
    assert.ok(rows[1].includes('<span class="corrupt-badge" title="bad zip">Corrupted</span>'),
        'the badge is in the title cell, its tooltip carrying the corruption reason');
    const clickables = els.changeFileList.querySelectorAll('tr[data-trackid]');
    assert.strictEqual(clickables.length, 2, 'both rows are clickable');
    clickables[1].listeners.click();
    assert.strictEqual(applied.length, 1);
    assert.strictEqual(applied[0].id, 't2', 'clicking applies the change with that track');
});

test('unplayable tracks are excluded outright, as the dashboard picker excludes them', () => {
    const { els } = renderWith(TRACKS, 'ABBA');
    const html = els.changeFileList.innerHTML;
    assert.ok(!html.includes('Mamma Mia'), 'a missing file is not offered (no dimmed row, no Missing badge)');
    assert.ok(!html.includes('Streaming Only'), 'a KCP streaming track (ostatus 1) is not offered');
    assert.ok(!html.includes('Audio Only'), 'an audio-only track is not offered');
});

test('an empty search field shows the exact versions, the attached track first', () => {
    const tracks = TRACKS.concat([
        { id: 't6', kind: 'cdg', artist: 'ABBA', title: 'Waterloo (Karaoke Version)', lyrxAlbum: '', lyrxPitchKey: '', durationMs: 190000 }
    ]);
    const item = { singer: 'Sam', artist: 'ABBA', title: 'Waterloo', trackId: 't6' };
    const { els } = renderWith(tracks, '', item);
    const titles = rowHtmlList(els.changeFileList.innerHTML).map(r => cellTexts(r)[1]);
    assert.deepStrictEqual(titles, ['Waterloo (Karaoke Version)', 'Waterloo'],
        'both versions, the currently attached track pinned first');
});

test('no matches render the dashboard in-table empty row', () => {
    const { els } = renderWith(TRACKS, 'zzzz nothing');
    assert.strictEqual(els.changeFileList.innerHTML,
        '<tr><td colspan="5" class="change-file-empty">No tracks match. Try different words, or dismiss the request.</td></tr>',
        'one empty-state row, a single cell spanning all five columns, the dashboard pickers empty-state text verbatim');
    assert.strictEqual(els.changeFileStatus.textContent, '', 'the search view leaves the status blank, as the dashboard does');
});

test('a song with no versions in the library gets the versions-empty status', () => {
    const item = { singer: 'Sam', artist: 'Nobody', title: 'Not In The Library', trackId: '' };
    const { els } = renderWith(TRACKS, '', item);
    assert.strictEqual(els.changeFileStatus.textContent,
        'No version of this song is in the library. Try the search.',
        'the dashboard versions-empty status, without the admin-only Needs Attention clause');
});