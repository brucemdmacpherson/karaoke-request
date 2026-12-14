// Library search. Pure JS; folds through lib/fold.js.
// Works in the browser (window.KaraokeSearch) and in Node (require).
// The matching rule is the same one the singers' songbook and the
// Node player's /api/library use: the query is folded (accents
// stripped, lowercased, punctuation removed -- KaraokeFold.foldText,
// the one fold every surface shares since the Dec 14, 2026
// consolidation) and split into terms, and EVERY term must appear
// in the folded artist, title, album, genre, or notes, in any
// order. A single word and a multi-word query like "queen
// bohemian" both work; a phrase that never occurs contiguously
// still matches when each word is present. Before the fold, this
// module only lowercased, so a local search missed "celine" for
// "Céline" where the server search hit it.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeSearch = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    var Fold = null;
    try { Fold = (typeof globalThis !== 'undefined' ? globalThis : self).KaraokeFold || null; } catch (e) { Fold = null; }
    if (!Fold && typeof require === 'function') {
        try { Fold = require('./fold.js'); } catch (e) { Fold = null; }
    }
    if (!Fold) throw new Error('KaraokeFold (lib/fold.js) must load before lib/search.js');

    // The searchable text for one track, folded. Computed once
    // at import and kept on the in-memory record as _hay so a search
    // over a large library does not rebuild strings per keystroke.
    function haystack(track) {
        return Fold.foldText((track.artist || '') + ' ' + (track.title || '') +
            ' ' + (track.lyrxAlbum || '') + ' ' + (track.genre || '') + ' ' + (track.notes || ''));
    }

    function termsFor(query) {
        var q = Fold.foldText(query);
        if (!q) return [];
        return q.split(/\s+/).filter(Boolean);
    }

    // An empty RAW query lists the library (the no-terms branch
    // of the searches below); a query that folds away to nothing
    // (pure punctuation) matches nothing, as it did before the
    // fold, when its terms simply never appeared in a haystack.
    function rawQueryEmpty(query) {
        return !String(query || '').trim();
    }

    function matches(track, terms) {
        if (!terms.length) return true;
        var hay = track._hay !== undefined ? track._hay : haystack(track);
        for (var i = 0; i < terms.length; i++) {
            if (hay.indexOf(terms[i]) === -1) return false;
        }
        return true;
    }

    // Returns the matching tracks in library order, capped at
    // `limit` (default 100). The library array is not modified.
    function searchTracks(tracks, query, limit) {
        var terms = termsFor(query);
        var cap = (limit === undefined) ? 100 : limit;
        if (!terms.length) return rawQueryEmpty(query) ? tracks.slice(0, cap) : [];
        var out = [];
        for (var i = 0; i < tracks.length; i++) {
            if (matches(tracks[i], terms)) {
                out.push(tracks[i]);
                if (out.length >= cap) break;
            }
        }
        return out;
    }

    // The same search as searchTracks, run in slices: at most
    // `options.chunkSize` records are scanned per synchronous
    // slice, and the scan yields (options.yieldFn, default a
    // setTimeout promise) between slices, so a full-library
    // scan never runs as one long main-thread block. The
    // results are identical to searchTracks (same order, same
    // cap). Resolves to the results array, or to null when
    // options.isCancelled() reports the scan was superseded
    // (a newer keystroke, a closed dialog) before it finished.
    // Added for the player's change-track dialog (v3.9.60):
    // while a singer is on stage the dialog search uses this
    // so searching cannot stall the playback/render loop; it
    // makes steady progress and completes when it completes.
    function searchTracksChunked(tracks, query, limit, options) {
        var terms = termsFor(query);
        var cap = (limit === undefined) ? 100 : limit;
        var opts = options || {};
        var chunkSize = (opts.chunkSize > 0) ? Math.floor(opts.chunkSize) : 8192;
        var yieldFn = (typeof opts.yieldFn === 'function') ? opts.yieldFn
            : function () { return new Promise(function (res) { setTimeout(res, 0); }); };
        var isCancelled = (typeof opts.isCancelled === 'function') ? opts.isCancelled : null;
        if (!terms.length) return Promise.resolve(rawQueryEmpty(query) ? tracks.slice(0, cap) : []);
        var out = [];
        var i = 0;
        function step() {
            if (isCancelled && isCancelled()) return null;
            var end = Math.min(i + chunkSize, tracks.length);
            for (; i < end; i++) {
                if (matches(tracks[i], terms)) {
                    out.push(tracks[i]);
                    if (out.length >= cap) return out;
                }
            }
            if (i >= tracks.length) return out;
            return yieldFn().then(step);
        }
        return Promise.resolve().then(step);
    }

    return {
        haystack: haystack,
        termsFor: termsFor,
        matches: matches,
        searchTracks: searchTracks,
        searchTracksChunked: searchTracksChunked
    };
});
