// CSV row parsing: the one implementation (Dec 14, 2026
// consolidation, Phase 2). Pure JS, no dependencies. Works in
// the browser (window.KaraokeCsvRows) and in Node (require).
//
// parseCsvRows(text) splits CSV text into rows of field
// strings following RFC 4180: a field wrapped in double
// quotes may hold commas and line breaks, and "" inside a
// quoted field is an escaped quote. A leading byte-order
// mark is stripped; LF and CRLF both end a row; a final row
// with no trailing line break is included; completely empty
// lines produce no row. Fields come back RAW: header
// detection, trimming, row caps and dedupe are the caller's
// policy, layered on top (the songbook's parseSongbookCsv
// and the server's songbook-import parse both do exactly
// that over this parser).
//
// CsvRowScanner is the same parser in feed form for callers
// that process a big file in slices (the songbook import
// yields to the tab between slices): feed(text) returns the
// rows completed by that slice; finish() flushes a final
// unterminated row. feed() expects the text from the START
// of the file: the BOM is stripped from the first slice.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeCsvRows = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    function CsvRowScanner() {
        this.fields = [];
        this.field = '';
        this.inQuotes = false;
        this.started = false; // any content seen for the current row
        this.firstSlice = true;
    }

    // Returns the rows completed by this slice of input.
    CsvRowScanner.prototype.feed = function (text) {
        var rows = [];
        var s = String(text == null ? '' : text);
        if (this.firstSlice) {
            this.firstSlice = false;
            if (s.charCodeAt(0) === 0xFEFF) s = s.slice(1);
        }
        for (var i = 0; i < s.length; i++) {
            var ch = s[i];
            if (this.inQuotes) {
                if (ch === '"') {
                    if (s[i + 1] === '"') { this.field += '"'; i++; }
                    else this.inQuotes = false;
                } else this.field += ch;
                continue;
            }
            if (ch === '"') { this.inQuotes = true; this.started = true; }
            else if (ch === ',') { this.fields.push(this.field); this.field = ''; this.started = true; }
            else if (ch === '\n' || ch === '\r') {
                if (ch === '\r' && s[i + 1] === '\n') i++;
                this.fields.push(this.field);
                this.field = '';
                if (this.started || this.fields.length > 1 || this.fields[0] !== '') rows.push(this.fields);
                this.fields = [];
                this.started = false;
            } else { this.field += ch; this.started = true; }
        }
        return rows;
    };

    // Flushes the final row when the input does not end with
    // a line break; returns [] when nothing is pending.
    CsvRowScanner.prototype.finish = function () {
        if (!this.started && !this.fields.length && this.field === '') return [];
        this.fields.push(this.field);
        this.field = '';
        var row = this.fields;
        this.fields = [];
        this.started = false;
        return [row];
    };

    function parseCsvRows(text) {
        var scanner = new CsvRowScanner();
        var rows = scanner.feed(text);
        return rows.concat(scanner.finish());
    }

    return { parseCsvRows: parseCsvRows, CsvRowScanner: CsvRowScanner };
});
