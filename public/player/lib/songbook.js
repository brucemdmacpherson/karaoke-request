// Singer songbook (v3.9.15): Bruce's curated songbook CSV is what
// singers search, instead of the full 373k-track library. The
// songbook is a CSV with an "Artist,Title" header (Bruce's cleaned
// v6 file, ~96k songs). This lib parses it and gives each song a
// stable synthetic id, so the songbook can ride the same
// player-catalog push the library-derived catalog uses, and a
// singer request can be matched back to a library track by
// artist+title. Pure JS, UMD like the other libs, so the Node
// harness can load it (no browser APIs here; the File read and
// the IndexedDB store live in app.js / lib/db.js).
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeSongbook = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    // Accent-insensitive fold, the same rule as foldPlayerText in
    // app.js and foldText on the server (NFD, strip combining
    // diacritics, lowercase, strip punctuation). The songbook is
    // ASCII (accents stripped when Bruce cleaned it) while library
    // tracks may carry them, so the fold is what lets a songbook
    // row match its library track.
    function foldSongbookText(t) {
        return String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
            .replace(/[.,/#!$%^&*;:{}=\-_`~()'"\\]/g, '').trim();
    }

    // FNV-1a 32-bit hash, as 8 hex chars. Deterministic across
    // loads and browsers, so the same songbook row always gets
    // the same id, and a re-upload of the same file produces the
    // same catalog ids (the singer site and the request flow can
    // rely on them).
    function fnv1aHex(s) {
        var h = 0x811c9dc5;
        for (var i = 0; i < s.length; i++) {
            h ^= s.charCodeAt(i);
            h = Math.imul(h, 0x01000193) >>> 0;
        }
        return ('0000000' + h.toString(16)).slice(-8);
    }

    // Stable synthetic id for a songbook row. The 'sb:' prefix
    // keeps songbook ids apart from library track ids ('lyrx:').
    function songbookId(artist, title) {
        return 'sb:' + fnv1aHex(foldSongbookText(artist) + '\n' + foldSongbookText(title));
    }

    // Parse a songbook CSV into [{ id, artist, title }]. RFC 4180:
    // quoted fields may hold commas, "" is an escaped quote, and
    // CRLF or LF both end a row. The header row ("Artist,Title")
    // is skipped wherever it appears; blank rows and rows with an
    // empty artist or title are skipped (counted in `skipped`).
    // Duplicate artist+title pairs are kept once (first wins).
    // Async and chunked: it yields to the UI every 5000 rows, so
    // a 96k-row file does not freeze the player tab while it
    // parses. Returns { songs, rows, skipped }.
    async function parseSongbookCsv(text, onProgress) {
        if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
        var songs = [];
        var seen = Object.create(null);
        var rows = 0, skipped = 0;
        var fields = [], field = '', inQuotes = false;
        var i = 0, n = text.length;
        function flushField() { fields.push(field); field = ''; }
        async function flushRow() {
            flushField();
            rows++;
            var artist = (fields[0] || '').trim();
            var title = (fields[1] || '').trim();
            fields = [];
            if (foldSongbookText(artist) === 'artist' && foldSongbookText(title) === 'title') { skipped++; return; }
            if (!artist || !title) { skipped++; return; }
            var id = songbookId(artist, title);
            if (seen[id]) { skipped++; return; }
            seen[id] = true;
            songs.push({ id: id, artist: artist, title: title });
            if (rows % 5000 === 0) {
                if (onProgress) onProgress({ rows: rows, songs: songs.length });
                await new Promise(function (r) { setTimeout(r, 0); });
            }
        }
        while (i < n) {
            var c = text[i];
            if (inQuotes) {
                if (c === '"') {
                    if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
                    inQuotes = false; i++; continue;
                }
                field += c; i++; continue;
            }
            if (c === '"') { inQuotes = true; i++; continue; }
            if (c === ',') { flushField(); i++; continue; }
            if (c === '\r') { i++; continue; }
            if (c === '\n') { await flushRow(); i++; continue; }
            field += c; i++;
        }
        if (field.length || fields.length) await flushRow();
        return { songs: songs, rows: rows, skipped: skipped };
    }

    return {
        foldSongbookText: foldSongbookText,
        songbookId: songbookId,
        parseSongbookCsv: parseSongbookCsv
    };
});
