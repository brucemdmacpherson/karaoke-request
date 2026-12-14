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
// searchChunked / versionsChunked are the same scans in
// bounded, yielding slices (identical results), for callers
// that must not block the main thread during playback.
// Both lists hold only playable tracks: no missing files, no
// KCP streaming tracks (ostatus '1'), no audio-only tracks,
// exactly the server's `playable` rule (and the same rule the
// player's catalog uses). A corrupt zip stays listed and
// pickable; it is badged, not blocked (v3.9.57).
//
// Dec 5, 2026 (one server library file): the dialog now asks
// the server's library-search endpoint directly, the same
// request the dashboard picker makes, so this module is no
// longer the dialog's primary engine. It remains the
// executable statement of the matching rules (the parity
// tests pin the server endpoint and this module to identical
// rows over the same fixture) and the engine of the dialog's
// local fallback search, used for one search only when the
// server cannot be reached.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokePicker = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    var LIMIT = 50;

    // The one fold (lib/fold.js, Dec 14, 2026 consolidation):
    // the server, this module and the songbook all fold through
    // KaraokeFold.foldText, so the copies cannot drift again.
    var Fold = null;
    try { Fold = (typeof globalThis !== 'undefined' ? globalThis : self).KaraokeFold || null; } catch (e) { Fold = null; }
    if (!Fold && typeof require === 'function') {
        try { Fold = require('./fold.js'); } catch (e) { Fold = null; }
    }
    if (!Fold) throw new Error('KaraokeFold (lib/fold.js) must load before lib/picker.js');

    var Timefmt = null;
    try { Timefmt = (typeof globalThis !== 'undefined' ? globalThis : self).KaraokeTimefmt || null; } catch (e) { Timefmt = null; }
    if (!Timefmt && typeof require === 'function') {
        try { Timefmt = require('./timefmt.js'); } catch (e) { Timefmt = null; }
    }
    if (!Timefmt) throw new Error('KaraokeTimefmt (lib/timefmt.js) must load before lib/picker.js');

    function foldText(t) {
        return Fold.foldText(t);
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

    // Chunked twin of search(): identical results, but the
    // scan runs in bounded slices with a yield between them,
    // so a caller can keep the main thread responsive during
    // playback (the player's change-file dialog throttles its
    // search this way while a track is on stage). Resolves
    // null when cancelled via opts.isCancelled, distinct from
    // an empty result set. opts: { chunkSize, yieldFn,
    // isCancelled }.
    function searchChunked(tracks, query, options) {
        var terms = foldText(String(query || '')).split(/\s+/).filter(Boolean);
        var opts = options || {};
        var chunkSize = (opts.chunkSize > 0) ? Math.floor(opts.chunkSize) : 8192;
        var yieldFn = (typeof opts.yieldFn === 'function') ? opts.yieldFn
            : function () { return new Promise(function (res) { setTimeout(res, 0); }); };
        var isCancelled = (typeof opts.isCancelled === 'function') ? opts.isCancelled : null;
        if (!terms.length) return Promise.resolve([]);
        var out = [];
        var i = 0;
        function step() {
            if (isCancelled && isCancelled()) return null;
            var end = Math.min(i + chunkSize, tracks.length);
            for (; i < end; i++) {
                var track = tracks[i];
                if (!playable(track)) continue;
                var hay = foldText(track.artist) + ' ' + foldText(track.title);
                var ok = true;
                for (var j = 0; j < terms.length; j++) {
                    if (hay.indexOf(terms[j]) === -1) { ok = false; break; }
                }
                if (ok) {
                    out.push(track);
                    if (out.length >= LIMIT) return out;
                }
            }
            if (i >= tracks.length) return out;
            return yieldFn().then(step);
        }
        return Promise.resolve().then(step);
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

    // Chunked twin of versions(): identical results (same
    // collection, same sort, same cap), but the library scan
    // runs in bounded slices with a yield between them; the
    // sort happens once the collection completes. Resolves
    // null when cancelled via opts.isCancelled. opts:
    // { chunkSize, yieldFn, isCancelled }.
    function versionsChunked(tracks, artist, title, preferredId, options) {
        var a = foldText(artist);
        var t = foldText(title);
        if (!a || !t) return Promise.resolve([]);
        var opts = options || {};
        var chunkSize = (opts.chunkSize > 0) ? Math.floor(opts.chunkSize) : 8192;
        var yieldFn = (typeof opts.yieldFn === 'function') ? opts.yieldFn
            : function () { return new Promise(function (res) { setTimeout(res, 0); }); };
        var isCancelled = (typeof opts.isCancelled === 'function') ? opts.isCancelled : null;
        var rawT = String(title || '').trim().toLowerCase();
        var base = rawT.replace(/\s*\([^)]*\)$/, '');
        var roots = base === rawT ? [rawT] : [rawT, base];
        var baseFold = foldText(base);
        var foldRoots = baseFold === t ? [t] : [t, baseFold];
        var pref = String(preferredId || '');
        var out = [];
        var i = 0;
        function step() {
            if (isCancelled && isCancelled()) return null;
            var end = Math.min(i + chunkSize, tracks.length);
            for (; i < end; i++) {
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
            if (i >= tracks.length) {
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
            return yieldFn().then(step);
        }
        return Promise.resolve().then(step);
    }

    // The dashboard picker's time cell (fmtPickerTime in
    // admin.html): milliseconds rounded to the nearest second,
    // m:ss; blank when the time is missing or not positive.
    // The implementation is the shared one (lib/timefmt.js).
    function fmtTimeMs(timeMs) {
        return Timefmt.formatMsRounded(timeMs);
    }

    return {
        LIMIT: LIMIT,
        foldText: foldText,
        playable: playable,
        search: search,
        searchChunked: searchChunked,
        versions: versions,
        versionsChunked: versionsChunked,
        fmtTimeMs: fmtTimeMs
    };
});
