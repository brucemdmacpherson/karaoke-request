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

    // The one fold (lib/fold.js, Dec 14, 2026 consolidation):
    // KaraokeFold.foldText, the same rule the server and the
    // picker fold with. The songbook is ASCII (accents stripped
    // when Bruce cleaned it) while library tracks may carry
    // them, so the fold is what lets a songbook row match its
    // library track.
    var Fold = null;
    try { Fold = (typeof globalThis !== 'undefined' ? globalThis : self).KaraokeFold || null; } catch (e) { Fold = null; }
    if (!Fold && typeof require === 'function') {
        try { Fold = require('./fold.js'); } catch (e) { Fold = null; }
    }
    if (!Fold) throw new Error('KaraokeFold (lib/fold.js) must load before lib/songbook.js');

    // Row splitting is the shared CSV parser (lib/csvrows.js,
    // Dec 14, 2026 consolidation, Phase 2); only the songbook
    // policy (header skip, dedupe, counts) lives here.
    var CsvRows = null;
    try { CsvRows = (typeof globalThis !== 'undefined' ? globalThis : self).KaraokeCsvRows || null; } catch (e) { CsvRows = null; }
    if (!CsvRows && typeof require === 'function') {
        try { CsvRows = require('./csvrows.js'); } catch (e) { CsvRows = null; }
    }
    if (!CsvRows) throw new Error('KaraokeCsvRows (lib/csvrows.js) must load before lib/songbook.js');

    function foldSongbookText(t) {
        return Fold.foldText(t);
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
        var scanner = new CsvRows.CsvRowScanner();
        var songs = [];
        var seen = Object.create(null);
        var rows = 0, skipped = 0;
        function takeRow(fields) {
            rows++;
            var artist = (fields[0] || '').trim();
            var title = (fields[1] || '').trim();
            if (foldSongbookText(artist) === 'artist' && foldSongbookText(title) === 'title') { skipped++; return; }
            if (!artist || !title) { skipped++; return; }
            var id = songbookId(artist, title);
            if (seen[id]) { skipped++; return; }
            seen[id] = true;
            songs.push({ id: id, artist: artist, title: title });
        }
        // Feed the text in slices so a 96k-row file does not
        // freeze the player tab: every 5000 rows the progress
        // callback fires and the loop yields, as the hand
        // parser here used to.
        var SLICE = 65536;
        var lastYield = 0;
        for (var off = 0; off < text.length; off += SLICE) {
            var doneRows = scanner.feed(text.slice(off, off + SLICE));
            for (var r = 0; r < doneRows.length; r++) takeRow(doneRows[r]);
            if (rows - lastYield >= 5000) {
                lastYield = rows;
                if (onProgress) onProgress({ rows: rows, songs: songs.length });
                await new Promise(function (res) { setTimeout(res, 0); });
            }
        }
        var tail = scanner.finish();
        for (var t = 0; t < tail.length; t++) takeRow(tail[t]);
        return { songs: songs, rows: rows, skipped: skipped };
    }

    return {
        foldSongbookText: foldSongbookText,
        songbookId: songbookId,
        parseSongbookCsv: parseSongbookCsv
    };
});
