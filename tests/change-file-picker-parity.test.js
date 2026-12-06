// Parity tests for the player change-track dialog vs the
// admin dashboard track picker (Bruce, live, Dec 5 2026:
// after PR #105 copied the dashboard's table layout into the
// player dialog, he checked it and said "It's not the same
// as the admin dashboard"). A diff of the two dialogs found
// the remaining differences were in behavior and structure,
// not the table itself; this file pins the fixes:
//
//   - lib/picker.js runs the dashboard's own search rules
//     (the server's library-search semantics): foldText
//     (accents stripped, punctuation removed), every term
//     matched against the folded artist + title ONLY (the
//     old player search also matched album, genre and
//     notes, and never folded accents, so the two pickers
//     returned different rows for the same query), the exact
//     versions on an empty field with the attached track
//     pinned first, playable tracks only, a 50-row cap, and
//     the dashboard's rounding time format.
//   - the dialog carries the dashboard's subtitle line, its
//     search placeholder and 200 ms debounce, and no longer
//     focuses/selects the search field on open (the
//     dashboard doesn't).
//
// (Dec 5, 2026, later the same day: Bruce closed the
// data-source split this file originally left in place. The
// dialog no longer searches the player's own live library;
// it queries the server's one library file through the same
// library-search endpoint as the dashboard, so the rules in
// lib/picker.js now serve as the executable statement of the
// server's semantics and as the dialog's local fallback.
// tests/one-server-library.test.js pins the server endpoint
// and lib/picker.js to identical rows over the same fixture.)
// Change-track semantics (applyChangeFile) are untouched.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const PLAYER = path.join(ROOT, 'public', 'player');
const APP_JS = fs.readFileSync(path.join(PLAYER, 'app.js'), 'utf8');
const INDEX_HTML = fs.readFileSync(path.join(PLAYER, 'index.html'), 'utf8');
const Picker = require(path.join(PLAYER, 'lib', 'picker.js'));

const LIB = [
    { id: 'a1', kind: 'cdg', artist: 'Beyoncé', title: 'Halo', lyrxAlbum: 'I Am... Sasha Fierce', durationMs: 261600 },
    { id: 'a2', kind: 'cdg', artist: 'Mr Mister', title: 'Kyrie', lyrxAlbum: 'Welcome To The Real World', durationMs: 267000 },
    { id: 'a3', kind: 'cdg', artist: 'Mr. Mister', title: 'Broken Wings', lyrxAlbum: 'Welcome To The Real World', durationMs: 331000 },
    { id: 'a4', kind: 'cdg', artist: 'ABBA', title: 'Gold', lyrxAlbum: 'Gold', durationMs: 200000 },
    { id: 'a5', kind: 'cdg', artist: 'Someone', title: 'Kyrie Eleison', lyrxAlbum: '', durationMs: 100000, missing: true },
    { id: 'a6', kind: 'cdg', artist: 'Someone', title: 'Kyrie (Live)', lyrxAlbum: '', durationMs: 100000, ostatus: '1' }
];

test('foldText mirrors the server: accents and punctuation stripped, lowercased', () => {
    assert.strictEqual(Picker.foldText('Beyoncé'), 'beyonce');
    assert.strictEqual(Picker.foldText('Mr. Mister'), 'mr mister');
    assert.strictEqual(Picker.foldText("Don't Stop!"), 'dont stop');
    assert.strictEqual(Picker.foldText('  AC/DC  '), 'acdc');
    assert.strictEqual(Picker.foldText(''), '');
    assert.strictEqual(Picker.foldText(null), '');
});

test('search matches folded terms against the folded artist + title only', () => {
    // Accent folding: the dashboard finds Beyoncé with "beyonce".
    assert.deepStrictEqual(Picker.search(LIB, 'beyonce halo').map(t => t.id), ['a1']);
    // Punctuation folding: "Mr. Mister" and "Mr Mister" are the same artist.
    assert.deepStrictEqual(Picker.search(LIB, 'mr mister kyrie').map(t => t.id), ['a2']);
    // Every term must hit: a term that only appears in the
    // ALBUM does not match (the old player search matched it).
    assert.deepStrictEqual(Picker.search(LIB, 'sasha').map(t => t.id), [],
        'an album-only term finds nothing, as in the dashboard');
    assert.deepStrictEqual(Picker.search(LIB, 'real world').map(t => t.id), [],
        'album words do not leak into the search');
    // A genre/notes-only term would have matched the old
    // search too; the picker haystack has neither field.
    assert.deepStrictEqual(Picker.search(LIB, 'gold').map(t => t.id), ['a4'],
        'a title hit still works');
});

test('search holds only playable tracks and caps at 50 rows', () => {
    assert.deepStrictEqual(Picker.search(LIB, 'kyrie').map(t => t.id), ['a2'],
        'the missing and the streaming Kyrie tracks are excluded');
    const many = [];
    for (let i = 0; i < 60; i++) many.push({ id: 'm' + i, kind: 'cdg', artist: 'Same', title: 'Song ' + i });
    assert.strictEqual(Picker.search(many, 'same').length, 50, 'the dashboard cap');
    assert.deepStrictEqual(Picker.search(LIB, ''), [], 'an empty query is the versions view, not a search');
});

test('versions: exact versions of the song, attached track pinned first', () => {
    const tracks = [
        { id: 'v2', kind: 'cdg', artist: 'ABBA', title: 'Waterloo (Karaoke Version)' },
        { id: 'v1', kind: 'cdg', artist: 'ABBA', title: 'Waterloo' },
        { id: 'v3', kind: 'cdg', artist: 'ABBA', title: 'Waterloo', missing: true },
        { id: 'v4', kind: 'cdg', artist: 'Abba', title: 'Waterloo (Remix)' },
        { id: 'v5', kind: 'cdg', artist: 'Other', title: 'Waterloo' }
    ];
    assert.deepStrictEqual(Picker.versions(tracks, 'ABBA', 'Waterloo', '').map(t => t.id),
        ['v1', 'v2', 'v4'], 'folded artist equality, parenthetical versions included, missing excluded, sorted by title');
    assert.deepStrictEqual(Picker.versions(tracks, 'ABBA', 'Waterloo', 'v4').map(t => t.id),
        ['v4', 'v1', 'v2'], 'the attached track sorts first');
    assert.deepStrictEqual(Picker.versions(tracks, 'ABBA', 'Waterloo (Remix)', '').map(t => t.id),
        ['v1', 'v2', 'v4'], 'a parenthetical on the requested title still finds the plain version');
    assert.deepStrictEqual(Picker.versions(tracks, 'Nobody', 'Waterloo', ''), [], 'a different artist has no versions');
    assert.deepStrictEqual(Picker.versions(tracks, '', 'Waterloo', ''), [], 'no artist, no versions (the server rule)');
    assert.deepStrictEqual(Picker.versions(tracks, 'ABBA', '', ''), [], 'no title, no versions (the server rule)');
});

test('fmtTimeMs is the dashboard fmtPickerTime: rounded, blank when unknown', () => {
    assert.strictEqual(Picker.fmtTimeMs(187000), '3:07');
    assert.strictEqual(Picker.fmtTimeMs(187600), '3:08', 'rounds to the nearest second (the player fmtTime floored)');
    assert.strictEqual(Picker.fmtTimeMs(59999), '1:00');
    assert.strictEqual(Picker.fmtTimeMs(0), '');
    assert.strictEqual(Picker.fmtTimeMs(-1), '');
    assert.strictEqual(Picker.fmtTimeMs(undefined), '');
    assert.strictEqual(Picker.fmtTimeMs('abc'), '');
});

test('openChangeFileDialog sets the dashboard subtitle and does not focus the search', () => {
    const m = APP_JS.match(/function openChangeFileDialog\(item\) \{[\s\S]*?\n\}/);
    assert.ok(m, 'openChangeFileDialog found');
    assert.ok(m[0].includes("$('changeFileSub').textContent = (item.artist ? item.artist + ' - ' : '') + (item.title || '');"),
        'the subtitle is the dashboard change-mode line: artist - title');
    assert.ok(!m[0].includes('.focus()'), 'no focus steal on open (the dashboard picker does not focus its search)');
    assert.ok(!m[0].includes('.select()'), 'the prefilled title is not selected on open');
    assert.ok(m[0].includes('renderChangeFileList()'), 'results still render on open');
});

test('the search input is debounced 200 ms, like the dashboard picker', () => {
    assert.ok(APP_JS.includes('changeFileSearchTimer = setTimeout(renderChangeFileList, 200)'),
        'edits re-render after the dashboard debounce');
    assert.ok(!APP_JS.includes("$('changeFileSearch').addEventListener('input', renderChangeFileList);"),
        'the old immediate per-keystroke render is gone');
});

test('the player page loads lib/picker.js before app.js', () => {
    const libAt = INDEX_HTML.indexOf('<script src="lib/picker.js"></script>');
    const appAt = INDEX_HTML.indexOf('src="app.js"');
    assert.ok(libAt >= 0 && appAt > libAt, 'picker.js is loaded ahead of the app module');
    assert.ok(APP_JS.includes('const Picker = window.KaraokePicker;'), 'app.js binds the lib');
});
