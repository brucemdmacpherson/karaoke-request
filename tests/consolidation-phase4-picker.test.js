// Consolidation Phase 4 (Dec 14, 2026): the track picker is
// ONE render component (public/player/lib/pickerui.js) with
// two themes — the dashboard's light Tailwind markup and the
// player's dark change-file markup — fed by a row model that
// normalises BOTH row shapes (the server's library-search
// rows and the player's library records). The player's
// offline fallback stays (Bruce's decision 10) and gains a
// weekly sync (public/player/lib/fallbacksync.js): the
// staleness check and merge policy are pinned here, and the
// app wiring (refresh-on-open-when-stale, never on stage,
// stamp on restore) is pinned by source checks.
//
// NOTE for the reader: service-level parity only. Bruce's
// live verification of the picker on a real show setup is
// still required before this item is called done.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const PLAYER = path.join(ROOT, 'public', 'player');
const PickerUi = require(path.join(PLAYER, 'lib', 'pickerui.js'));
const FallbackSync = require(path.join(PLAYER, 'lib', 'fallbacksync.js'));
const APP_JS = fs.readFileSync(path.join(PLAYER, 'app.js'), 'utf8');
const INDEX_HTML = fs.readFileSync(path.join(PLAYER, 'index.html'), 'utf8');
const ADMIN_HTML = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');

// The same logical track in both shapes the surfaces receive.
const SERVER_ROW = {
    trackId: 't1', artist: 'ABBA', title: 'Waterloo', album: 'Gold',
    key: '4', keyMode: '', timeMs: 187000,
    corrupted: true, corruptedKind: '', corruptedReason: 'bad zip'
};
const PLAYER_TRACK = {
    id: 't1', artist: 'ABBA', title: 'Waterloo', lyrxAlbum: 'Gold',
    lyrxPitchKey: '4', keyMode: '', durationMs: 187000,
    corrupted: { at: 'x', reason: 'bad zip', kind: '' }
};
const CLEAN_SERVER_ROW = {
    trackId: 't2', artist: 'ABBA', title: 'Fernando', album: '',
    key: '1', keyMode: 'm', timeMs: 240000
};
const CLEAN_PLAYER_TRACK = {
    id: 't2', artist: 'ABBA', title: 'Fernando', lyrxAlbum: '',
    lyrxPitchKey: '1', keyMode: 'm', durationMs: 240000
};

test('pickerui: the row model normalises both shapes to the same render data', () => {
    assert.deepStrictEqual(PickerUi.rowData(SERVER_ROW), PickerUi.rowData(PLAYER_TRACK));
    assert.deepStrictEqual(PickerUi.rowData(CLEAN_SERVER_ROW), PickerUi.rowData(CLEAN_PLAYER_TRACK));
    const d = PickerUi.rowData(SERVER_ROW);
    assert.strictEqual(d.keyText, 'C');
    assert.strictEqual(d.timeText, '3:07');
    assert.deepStrictEqual(d.badge, { unsupported: false, reason: 'bad zip' });
    assert.strictEqual(PickerUi.rowData(CLEAN_SERVER_ROW).badge, null);
});

test('pickerui: dashboard theme renders the established dashboard markup', () => {
    const html = PickerUi.rowsHtml([CLEAN_SERVER_ROW, SERVER_ROW], 'dashboard', { suggestedId: 't2' });
    assert.ok(html.includes('<tr class="border-b hover:bg-indigo-50 cursor-pointer" data-trackid="t2">'), html);
    assert.ok(html.includes('<td class="py-2 pr-3 font-medium text-gray-800">ABBA</td>'));
    assert.ok(html.includes('<span class="px-1.5 py-0.5 rounded bg-green-100 text-green-700 text-xs font-semibold" title="The version the server would auto-attach for this request">Suggested</span>'),
        'the Suggested badge renders for the suggested row only');
    assert.strictEqual((html.match(/Suggested/g) || []).length, 1);
    assert.ok(html.includes('<span class="px-1.5 py-0.5 rounded bg-red-100 text-red-700 text-xs font-semibold" title="bad zip">Corrupted</span>'));
    assert.ok(!html.includes('corrupt-badge'), 'no player classes leak into the dashboard theme');
});

test('pickerui: player theme renders the established dark markup, with Recheck only when asked', () => {
    const html = PickerUi.rowsHtml([PLAYER_TRACK], 'player', { recheck: true });
    assert.ok(html.startsWith('<tr class="change-file-row" data-trackid="t1">'), html);
    assert.ok(html.includes('<span class="corrupt-badge" title="bad zip">Corrupted</span>'));
    assert.ok(html.includes('<button type="button" class="corrupt-recheck-btn" data-recheck="t1"'), 'the Recheck control renders');
    const noRecheck = PickerUi.rowsHtml([PLAYER_TRACK], 'player', {});
    assert.ok(!noRecheck.includes('data-recheck'), 'no Recheck control without the option');
    const clean = PickerUi.rowsHtml([CLEAN_PLAYER_TRACK], 'player', { recheck: true });
    assert.ok(!clean.includes('corrupt-badge') && !clean.includes('data-recheck'), 'a clean row carries neither badge nor button');
    assert.ok(!html.includes('bg-indigo-50'), 'no dashboard classes leak into the player theme');
});

test('pickerui: the unsupported verdict keeps its distinct wording on both themes', () => {
    const row = Object.assign({}, SERVER_ROW, { corruptedKind: 'unsupported-compression' });
    const dash = PickerUi.rowsHtml([row], 'dashboard', {});
    assert.ok(dash.includes('bg-amber-100 text-amber-700'), 'amber badge on the dashboard');
    assert.ok(dash.includes('title="Unsupported compression: bad zip">Unsupported</span>'));
    const play = PickerUi.rowsHtml([Object.assign({}, PLAYER_TRACK, {
        corrupted: { at: 'x', reason: 'bad zip', kind: 'unsupported-compression' }
    })], 'player', { recheck: true });
    assert.ok(play.includes('title="Unsupported compression: bad zip">Unsupported</span>'));
});

test('pickerui: every rendered field is escaped, in text and attributes', () => {
    const evil = {
        trackId: 'x" onmouseover="alert(1)', artist: '<script>alert(1)</script>',
        title: 'A & B "quoted"', album: '<b>bold</b>', key: '4', keyMode: '', timeMs: 1000,
        corrupted: true, corruptedKind: '', corruptedReason: 'bad "zip" <here>'
    };
    for (const theme of ['dashboard', 'player']) {
        const html = PickerUi.rowsHtml([evil], theme, { recheck: true });
        assert.ok(!html.includes('<script>'), theme + ': no raw script tag');
        assert.ok(!html.includes('onmouseover="alert'), theme + ': the id cannot break out of its attribute');
        assert.ok(html.includes('&lt;script&gt;'), theme + ': the artist is escaped');
        assert.ok(html.includes('A &amp; B &quot;quoted&quot;'), theme + ': the title is escaped');
        assert.ok(html.includes('title="bad &quot;zip&quot; &lt;here&gt;"') ||
            html.includes('Unsupported compression: bad &quot;zip&quot; &lt;here&gt;'), theme + ': the badge tooltip is escaped');
    }
});

test('pickerui: the empty states match both surfaces established rows', () => {
    assert.strictEqual(PickerUi.rowsHtml([], 'dashboard', { emptyText: 'No tracks match. Try different words, or dismiss the request.' }),
        '<tr><td colspan="5" class="py-4 text-center text-gray-400">No tracks match. Try different words, or dismiss the request.</td></tr>');
    assert.strictEqual(PickerUi.rowsHtml([], 'player', { emptyText: 'No tracks match. Try different words, or dismiss the request.' }),
        '<tr><td colspan="5" class="change-file-empty">No tracks match. Try different words, or dismiss the request.</td></tr>');
});

test('picker wiring: both surfaces load and call the one component', () => {
    assert.ok(ADMIN_HTML.includes('/player/lib/pickerui.js'), 'the dashboard loads the component');
    assert.ok(ADMIN_HTML.includes("window.KaraokePickerUi.rowsHtml(items || [], 'dashboard'"),
        'the dashboard renders through it');
    assert.ok(INDEX_HTML.includes('lib/pickerui.js'), 'the player page loads the component');
    assert.ok(APP_JS.includes("PickerUi.rowsHtml(results, 'player', { recheck: true })"),
        'the player renders through it');
    assert.ok(!ADMIN_HTML.includes('pickerCorruptBadge'), 'the dashboard hand-rolled badge copy is gone');
});

// --- The weekly sync (decision 10) -------------------------------------------

test('fallbacksync: a week is the staleness line', () => {
    const now = 100 * FallbackSync.WEEK_MS;
    assert.strictEqual(FallbackSync.isStale(0, now), true, 'no stamp is stale');
    assert.strictEqual(FallbackSync.isStale(null, now), true);
    assert.strictEqual(FallbackSync.isStale(now - FallbackSync.WEEK_MS + 1, now), false, 'just under a week is fresh');
    assert.strictEqual(FallbackSync.isStale(now - FallbackSync.WEEK_MS, now), true, 'a week old is stale');
    assert.strictEqual(FallbackSync.isStale(now - 2 * FallbackSync.WEEK_MS, now), true);
});

test('fallbacksync: the merge takes the server record unless the local copy is protected', () => {
    const local = [
        { id: 'a', title: 'Old A', edited: false },
        { id: 'b', title: 'Local Edit B', edited: true },
        { id: 'c', title: 'Local Only C' },
        { id: 'd', title: 'Dirty D' }
    ];
    const server = [
        { id: 'a', title: 'New A' },
        { id: 'b', title: 'Server B' },
        { id: 'd', title: 'Server D' },
        { id: 'e', title: 'Server Only E' }
    ];
    const merged = FallbackSync.mergeServerTracks(local, server, new Set(['b', 'd']));
    assert.deepStrictEqual(merged.tracks.map(t => t.title),
        ['New A', 'Local Edit B', 'Local Only C', 'Dirty D', 'Server Only E']);
    assert.strictEqual(merged.replaced, 1, 'only the clean shared record was replaced');
    assert.strictEqual(merged.added, 1, 'the server-only record was adopted, nothing deleted');
});

test('fallbacksync wiring: refresh-on-open-when-stale, stage-safe, stamped on restore', () => {
    assert.ok(INDEX_HTML.includes('lib/fallbacksync.js'), 'the player page loads the sync lib');
    assert.ok(APP_JS.includes('function maybeRefreshPickerFallback()'), 'the refresh exists');
    assert.ok(APP_JS.includes('FallbackSync.isStale(pickerFallbackSyncStamp(), Date.now())'),
        'the staleness check gates the refresh');
    assert.ok(APP_JS.includes('if (karaokeBusy()) return; // the stage comes first; the next open tries again'),
        'the refresh never runs while a track is on stage');
    const open = APP_JS.match(/function openChangeFileDialog\(item\) \{[\s\S]*?\n\}/);
    assert.ok(open && open[0].includes('maybeRefreshPickerFallback();'),
        'opening the change-file dialog triggers the check');
    const restore = APP_JS.match(/async function restoreBackup\(\) \{[\s\S]*?\n\}/);
    assert.ok(restore && restore[0].includes('stampPickerFallbackSync();'),
        'a backup restore stamps the sync (a restore is a refresh)');
    assert.ok(APP_JS.includes('FallbackSync.mergeServerTracks(state.library, serverTracks, protectedIds)'),
        'the refresh merges through the pinned policy');
});
