// Filename parsing for "Add to Karaoke Track DB" (v3.9.52).
// Pure JS, no dependencies. Works in the browser
// (window.KaraokeAddTracks) and in Node (require).
//
// Karaoke files on the drive are named with dashes:
//   "SC10039 - Journey - Don't Stop Believin'.zip"
//   "Journey - Don't Stop Believin' - SC10039.zip"
//   "DCK1204-08 - Four Seasons - December '63.zip"
//   "Journey - Don't Stop Believin'.zip"        (no disc)
// The disc name (SC10039, DCK1204-08) becomes the Album: it is
// the karaoke creator's disc, which is how the host tells
// versions apart. The parse is only a starting point: the Add
// dialog shows every parsed song with editable Artist / Title /
// Album fields before anything is committed to the database.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeAddTracks = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    // A disc id: a short letter prefix, then digits, then any mix
    // of word characters and dashes (SC10039, DCK1204-08, SF391,
    // KCP1234). Plain words and ordinary numbers (a year, a track
    // count) do not match: the prefix must be letters and the
    // whole segment must be short.
    function isDiscId(seg) {
        var s = String(seg || '').trim();
        if (!s || s.length > 16) return false;
        // "Disc 2" (a set position, not a disc name) must not be
        // mistaken for a disc id.
        if (/^disc\b/i.test(s)) return false;
        return /^[A-Za-z]{1,6}\s?\d[\w-]*$/.test(s);
    }

    function stripExt(name) {
        var n = String(name || '');
        var i = n.lastIndexOf('.');
        return i > 0 ? n.slice(0, i) : n;
    }

    // Parse one karaoke file name into { artist, title, album }.
    // album is the disc name when the file name carries one,
    // blank otherwise. Segments are split on " - " (the LYRX
    // convention); a title containing " - " keeps its tail.
    function parseFileName(name) {
        var base = stripExt(name).trim();
        var parts = base.split(/\s+-\s+/).map(function (p) { return p.trim(); }).filter(Boolean);
        var out = { artist: '', title: '', album: '' };
        if (!parts.length) return out;
        if (parts.length === 1) {
            out.title = parts[0];
            return out;
        }
        if (isDiscId(parts[0])) {
            out.album = parts[0];
            if (parts.length === 2) {
                out.title = parts[1];
            } else {
                out.artist = parts[1];
                out.title = parts.slice(2).join(' - ');
            }
            return out;
        }
        if (parts.length >= 3 && isDiscId(parts[parts.length - 1])) {
            out.album = parts[parts.length - 1];
            out.artist = parts[0];
            out.title = parts.slice(1, -1).join(' - ');
            return out;
        }
        out.artist = parts[0];
        out.title = parts.slice(1).join(' - ');
        return out;
    }

    return { isDiscId: isDiscId, parseFileName: parseFileName };
});
