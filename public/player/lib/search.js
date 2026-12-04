// Library search. Pure JS, no dependencies.
// Works in the browser (window.KaraokeSearch) and in Node (require).
// The matching rule is the same one the singers' songbook and the
// Node player's /api/library use: the query is lowercased and split
// into terms, and EVERY term must appear in the artist, title,
// genre, or notes, in any order. A single word and a multi-word
// query like "queen bohemian" both work; a phrase that never occurs
// contiguously still matches when each word is present.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeSearch = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    // The searchable text for one track, lowercased. Computed once
    // at import and kept on the in-memory record as _hay so a search
    // over a large library does not rebuild strings per keystroke.
    function haystack(track) {
        return ((track.artist || '') + ' ' + (track.title || '') +
            ' ' + (track.lyrxAlbum || '') + ' ' + (track.genre || '') + ' ' + (track.notes || '')).toLowerCase();
    }

    function termsFor(query) {
        var q = String(query || '').trim().toLowerCase();
        if (!q) return [];
        return q.split(/\s+/).filter(Boolean);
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
        if (!terms.length) return tracks.slice(0, cap);
        var out = [];
        for (var i = 0; i < tracks.length; i++) {
            if (matches(tracks[i], terms)) {
                out.push(tracks[i]);
                if (out.length >= cap) break;
            }
        }
        return out;
    }

    return {
        haystack: haystack,
        termsFor: termsFor,
        matches: matches,
        searchTracks: searchTracks
    };
});
