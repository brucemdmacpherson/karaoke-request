// LYRX XML streaming parser. Pure JS, no dependencies.
// Works in the browser (window.LyrixXml) and in Node (require).
// Mirrors the Node player's parseLyrixXml (server.js): LYRX writes
// one <track ... /> element per line, so the file is parsed line by
// line and never loaded whole -- the real file is ~165 MB / 373k
// tracks. Feed it decoded text chunks (TextDecoder with
// { stream: true } in the browser); call finish() at the end.
// Fields used: id, arti, titl, genr, fnam, albm, trck, mediatype,
// pitch_key, explicit, ostatus. <list>/<item> playlist entries are
// skipped; only <track ... /> elements are parsed.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.LyrixXml = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    function decodeXmlEntities(s) {
        return String(s || '')
            .replace(/&#x([0-9a-fA-F]+);/g, function (_, h) { return String.fromCodePoint(parseInt(h, 16)); })
            .replace(/&#(\d+);/g, function (_, d) { return String.fromCodePoint(parseInt(d, 10)); })
            .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
            .replace(/&quot;/g, '"').replace(/&apos;/g, "'");
    }

    // Parse the attributes of one <track ... /> element into an
    // object. Returns null when the element has no attributes.
    function parseTrackAttrs(attrStr) {
        var attrs = {};
        var re = /([\w:.-]+)="([^"]*)"/g;
        var m;
        var found = false;
        while ((m = re.exec(attrStr)) !== null) {
            attrs[m[1]] = decodeXmlEntities(m[2]);
            found = true;
        }
        return found ? attrs : null;
    }

    function createParser() {
        var entries = [];
        var skipped = 0;
        var sawDatabase = false;
        var sawTrack = false;
        var lineBuf = '';   // partial line carried across chunks
        var elemBuf = '';   // element accumulated across lines

        // Process one complete line. Returns the number of track
        // entries parsed from it (0 or more).
        function processLine(line) {
            var added = 0;
            if (line.indexOf('<database') !== -1) sawDatabase = true;
            if (line.indexOf('<track ') !== -1) sawTrack = true;
            elemBuf += line;
            // A <track> element is one line in LYRX output, but
            // accumulate until it closes in case it ever spans
            // lines. '<tracks>' has no space after 'track', so it
            // never starts an accumulation; <item> playlist entries
            // are skipped the same way.
            if (elemBuf.indexOf('<track ') === -1) { elemBuf = ''; return 0; }
            if (!/\/>\s*$/.test(elemBuf)) return 0;
            var buf = elemBuf;
            elemBuf = '';
            var re = /<track\s([^>]*?)\/>/g;
            var m;
            var any = false;
            while ((m = re.exec(buf)) !== null) {
                any = true;
                var attrs = parseTrackAttrs(m[1]);
                if (!attrs || !attrs.fnam) { skipped++; continue; }
                entries.push(attrs);
                added++;
            }
            if (!any) skipped++;
            return added;
        }

        return {
            // Feed a decoded text chunk. Returns the number of
            // track entries parsed from the completed lines in it.
            write: function (chunk) {
                var added = 0;
                var text = lineBuf + String(chunk || '');
                var start = 0;
                var nl;
                while ((nl = text.indexOf('\n', start)) !== -1) {
                    added += processLine(text.slice(start, nl));
                    start = nl + 1;
                }
                lineBuf = text.slice(start);
                return added;
            },
            // Flush the last partial line (if any) and return the
            // full result.
            finish: function () {
                if (lineBuf) processLine(lineBuf);
                lineBuf = '';
                return {
                    entries: entries,
                    skipped: skipped,
                    sawDatabase: sawDatabase,
                    sawTrack: sawTrack
                };
            },
            get entryCount() { return entries.length; },
            get skippedCount() { return skipped; }
        };
    }

    return {
        decodeXmlEntities: decodeXmlEntities,
        parseTrackAttrs: parseTrackAttrs,
        createParser: createParser
    };
});
