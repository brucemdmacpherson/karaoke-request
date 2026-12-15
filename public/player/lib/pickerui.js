// Track picker rendering: ONE component, two themes
// (Dec 14, 2026 consolidation, Phase 4). Pure JS, no
// dependencies beyond the shared libs loaded before it
// (escapehtml.js, keyname.js, timefmt.js). Works in the
// browser (window.KaraokePickerUi) and in Node (require).
//
// Before this module the dashboard track picker
// (public/admin.html #trackPickerModal) and the player's
// change-file dialog (public/player/index.html
// #changeFileDialog) each rendered the same result table by
// hand — the dashboard as a template string, the player as
// DOM calls — and parity was maintained by comments and
// tests alone. Both now render through rowsHtml() here; the
// theme carries ONLY the styling (the dashboard's light
// Tailwind classes vs the player's dark classes), never the
// content. The row model (rowData) also normalises the two
// row shapes the surfaces receive: the server's
// library-search rows (trackId / album / key / timeMs / flat
// corrupted fields) and the player's library records (id /
// lyrxAlbum / lyrxPitchKey / durationMs / corrupted object).
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokePickerUi = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    function loadGlobal(name, path) {
        var lib = null;
        try { lib = (typeof globalThis !== 'undefined' ? globalThis : self)[name] || null; } catch (e) { lib = null; }
        if (!lib && typeof require === 'function') {
            try { lib = require(path); } catch (e) { lib = null; }
        }
        if (!lib) throw new Error(name + ' (' + path + ') must load before lib/pickerui.js');
        return lib;
    }
    var Esc = loadGlobal('KaraokeEscapeHTML', './escapehtml.js');
    var KeyName = loadGlobal('KaraokeKeyName', './keyname.js');
    var Timefmt = loadGlobal('KaraokeTimefmt', './timefmt.js');

    function esc(v) { return Esc.escapeHTML(v === null || v === undefined ? '' : v); }

    // Normalise one row of either shape into the render
    // model. opts.suggestedId marks the dashboard's Suggested
    // badge (the version the server would auto-attach).
    function rowData(item, opts) {
        opts = opts || {};
        var t = item || {};
        var id = (t.trackId !== undefined && t.trackId !== null) ? t.trackId : t.id;
        var badge = null;
        if (t.corrupted) {
            var kind, reason;
            if (typeof t.corrupted === 'object') {
                kind = t.corrupted.kind || '';
                reason = t.corrupted.reason || '';
            } else {
                kind = t.corruptedKind || '';
                reason = t.corruptedReason || '';
            }
            badge = { unsupported: kind === 'unsupported-compression', reason: reason };
        }
        return {
            id: id === undefined || id === null ? '' : String(id),
            artist: t.artist || '',
            title: t.title || '',
            album: (t.album !== undefined && t.album !== null) ? t.album : (t.lyrxAlbum || ''),
            keyText: KeyName.keyName(
                (t.key !== undefined && t.key !== null) ? t.key : t.lyrxPitchKey,
                t.keyMode) || '',
            timeText: Timefmt.formatMsRounded(
                (typeof t.timeMs === 'number') ? t.timeMs : t.durationMs),
            badge: badge,
            suggested: !!(opts.suggestedId !== undefined && opts.suggestedId !== null &&
                String(opts.suggestedId) !== '' && String(id) === String(opts.suggestedId))
        };
    }

    // The badge tooltip text. The surfaces historically used
    // the same words except the unsupported-compression
    // fallback reason; the theme keeps its own fallback so
    // neither surface's text changes.
    function badgeTitle(badge, theme) {
        if (badge.unsupported) {
            return 'Unsupported compression: ' + (badge.reason ||
                (theme === 'dashboard'
                    ? 'This zip uses a compression method the player cannot read'
                    : 'This zip failed to open or read'));
        }
        return badge.reason || 'This zip failed to open or read';
    }

    function badgeText(badge) { return badge.unsupported ? 'Unsupported' : 'Corrupted'; }

    // The results rows for one surface. opts:
    //   suggestedId  dashboard Suggested badge target
    //   recheck      (player theme) render the Recheck button
    //                on corrupted rows, as data-recheck="<id>"
    //   emptyText    when items is empty, the in-table empty
    //                row carries this text (both themes)
    function rowsHtml(items, theme, opts) {
        opts = opts || {};
        var list = items || [];
        if (!list.length) return emptyHtml(theme, opts.emptyText || '');
        return list.map(function (item) {
            var r = rowData(item, opts);
            if (theme === 'dashboard') {
                var badgeHtml = '';
                if (r.badge) {
                    badgeHtml = ' <span class="px-1.5 py-0.5 rounded ' +
                        (r.badge.unsupported ? 'bg-amber-100 text-amber-700' : 'bg-red-100 text-red-700') +
                        ' text-xs font-semibold" title="' + esc(badgeTitle(r.badge, theme)) + '">' +
                        esc(badgeText(r.badge)) + '</span>';
                }
                var suggestedHtml = r.suggested
                    ? ' <span class="px-1.5 py-0.5 rounded bg-green-100 text-green-700 text-xs font-semibold" title="The version the server would auto-attach for this request">Suggested</span>'
                    : '';
                return '\n                <tr class="border-b hover:bg-indigo-50 cursor-pointer" data-trackid="' + esc(r.id) + '">' +
                    '\n                    <td class="py-2 pr-3 font-medium text-gray-800">' + esc(r.artist) + '</td>' +
                    '\n                    <td class="py-2 pr-3 text-gray-800">' + esc(r.title) + badgeHtml + suggestedHtml + '</td>' +
                    '\n                    <td class="py-2 pr-3 text-gray-500">' + esc(r.album) + '</td>' +
                    '\n                    <td class="py-2 pr-3 text-gray-500">' + esc(r.keyText) + '</td>' +
                    '\n                    <td class="py-2 text-gray-500">' + esc(r.timeText) + '</td>' +
                    '\n                </tr>';
            }
            // Player theme (dark): plain cells, the shared
            // .corrupt-badge styling, and the Recheck control
            // on corrupted rows (the host acts on the verdict
            // from this dialog; the click handler lives in the
            // player and binds by data-recheck after render).
            var pBadge = '';
            if (r.badge) {
                pBadge = ' <span class="corrupt-badge" title="' + esc(badgeTitle(r.badge, theme)) + '">' +
                    esc(badgeText(r.badge)) + '</span>';
                if (opts.recheck) {
                    pBadge += ' <button type="button" class="corrupt-recheck-btn" data-recheck="' + esc(r.id) + '"' +
                        ' title="' + esc((r.badge.reason || 'This zip failed to open or read') +
                            ' Recheck re-reads the file from the drive and clears the mark if it reads clean.') + '">Recheck</button>';
                }
            }
            return '<tr class="change-file-row" data-trackid="' + esc(r.id) + '">' +
                '<td>' + esc(r.artist) + '</td>' +
                '<td>' + esc(r.title) + pBadge + '</td>' +
                '<td>' + esc(r.album) + '</td>' +
                '<td>' + esc(r.keyText) + '</td>' +
                '<td>' + esc(r.timeText) + '</td>' +
                '</tr>';
        }).join('');
    }

    // The in-table empty state, one cell spanning all five
    // columns, per theme.
    function emptyHtml(theme, message) {
        if (theme === 'dashboard') {
            return '<tr><td colspan="5" class="py-4 text-center text-gray-400">' + esc(message) + '</td></tr>';
        }
        return '<tr><td colspan="5" class="change-file-empty">' + esc(message) + '</td></tr>';
    }

    return {
        rowData: rowData,
        rowsHtml: rowsHtml,
        emptyHtml: emptyHtml
    };
});
