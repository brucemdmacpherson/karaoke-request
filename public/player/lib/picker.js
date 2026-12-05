// Track picker matching for the player's change-file dialog.
// Pure JS, no dependencies. Works in the browser
// (window.KaraokePicker) and in Node (require).
//
// These are the SAME rules the admin dashboard's track picker
// runs on the server (server.js, GET .../library-search), so
// the player's change-file dialog and the dashboard picker
// return the same rows for the same song and the same query:
//   foldText   accents stripped, lowercased, punctuation
//              removed (the server's foldText, verbatim).
//   search     every folded query term must appear in the
//              folded "artist title"; library order; cap 50.
//   versions   the exact versions of one song: folded artist
//              equal, folded title equal (a trailing
//              parenthetical tag on either side ignored), the
//              currently attached track first, then by title
//              and id; cap 50.
// Both lists hold only playable tracks: no missing files, no
// KCP streaming tracks (ostatus '1'), no audio-only tracks,
// exactly the server's `playable` rule (and the same rule the
// player's catalog uses). A corrupt zip stays listed and
// pickable; it is badged, not blocked (v3.9.57).
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokePicker = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    var LIMIT = 50;

    // The server's foldText (server.js), character for
    // character: NFD, strip combining marks, lowercase, strip
    // the punctuation set, trim.
    function foldText(t) {
        return (t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
            .replace(/[.,/#!$%^&*;:{}=\-_`~()'\"\\]/g, '').trim();
    }

    function playable(t) {
        return !!t && !t.missing && String(t.ostatus || '') !== '1' && String(t.kind || '') !== 'audio';
    }

    // Free-text search, mirroring the server's q= mode: every
    // folded term in the folded artist + title (NOT album,
    // genre or notes), in library order, capped at LIMIT.
    function search(tracks, query) {
        var terms = foldText(String(query || '')).split(/\s+/).filter(Boolean);
        if (!terms.length) return [];
        var out = [];
        for (var i = 0; i < tracks.length; i++) {
            var track = tracks[i];
            if (!playable(track)) continue;
            var hay = foldText(track.artist) + ' ' + foldText(track.title);
            var ok = true;
            for (var j = 0; j < terms.length; j++) {
                if (hay.indexOf(terms[j]) === -1) { ok = false; break; }
            }
            if (ok) {
                out.push(track);
                if (out.length >= LIMIT) break;
            }
        }
        return out;
    }

    // The exact versions of one song, mirroring the server's
    // mode=versions: folded artist equality, then a title hit
    // on the folded title (with or without a trailing
    // parenthetical) or on the raw lowercased title (exact, or
    // the title plus a trailing parenthetical group). The
    // preferred track (the one currently attached) sorts
    // first, then title, then id. No folded artist or title
    // means no versions, as on the server.
    function versions(tracks, artist, title, preferredId) {
        var a = foldText(artist);
        var t = foldText(title);
        if (!a || !t) return [];
        var rawT = String(title || '').trim().toLowerCase();
        var base = rawT.replace(/\s*\([^)]*\)$/, '');
        var roots = base === rawT ? [rawT] : [rawT, base];
        var baseFold = foldText(base);
        var foldRoots = baseFold === t ? [t] : [t, baseFold];
        var pref = String(preferredId || '');
        var out = [];
        for (var i = 0; i < tracks.length; i++) {
            var track = tracks[i];
            if (!playable(track)) continue;
            if (foldText(track.artist) !== a) continue;
            var tt = String(track.title || '').trim().toLowerCase();
            var tf = foldText(track.title);
            var hit = foldRoots.some(function (r) { return tf === r; }) ||
                roots.some(function (r) {
                    return tt === r || (tt.indexOf(r + ' (') === 0 && tt.charAt(tt.length - 1) === ')');
                });
            if (!hit) continue;
            out.push(track);
        }
        out.sort(function (x, y) {
            if (pref) {
                var xp = String(x.id) === pref;
                var yp = String(y.id) === pref;
                if (xp && !yp) return -1;
                if (yp && !xp) return 1;
            }
            var byTitle = String(x.title || '').localeCompare(String(y.title || ''));
            if (byTitle) return byTitle;
            return String(x.id || '').localeCompare(String(y.id || ''));
        });
        return out.slice(0, LIMIT);
    }

    // The dashboard picker's time cell (fmtPickerTime in
    // admin.html): milliseconds rounded to the nearest second,
    // m:ss; blank when the time is missing or not positive.
    function fmtTimeMs(timeMs) {
        var ms = parseInt(timeMs, 10);
        if (isNaN(ms) || ms <= 0) return '';
        var s = Math.round(ms / 1000);
        return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
    }

    return {
        LIMIT: LIMIT,
        foldText: foldText,
        playable: playable,
        search: search,
        versions: versions,
        fmtTimeMs: fmtTimeMs
    };
});
