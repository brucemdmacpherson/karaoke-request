// Text folding: the one place the karaoke surfaces fold text
// for comparison and search (Dec 14, 2026 consolidation,
// Phase 2). Pure JS, no dependencies. Works in the browser
// (window.KaraokeFold) and in Node (require).
//
// Three folds live here because three jobs genuinely differ;
// each is named for its job so no caller has to guess which
// semantics it is getting:
//
//   foldText    accents stripped, lowercased, the shared
//               punctuation set REMOVED (so "Don't" -> "dont"),
//               trimmed. The search/matching fold: the server,
//               the picker, the songbook and the local library
//               search all compare on this, so a query behaves
//               the same on every surface ("celine" finds
//               "Céline" everywhere).
//   foldToWords the filename fold: lowercase, accents stripped,
//               every run of non-alphanumerics collapsed to ONE
//               space (so "Don't" -> "don t"), trimmed. Used to
//               compare file stems with artist/title text,
//               where word boundaries matter.
//   foldOcr     the Creator's OCR fold: lowercase, accents
//               stripped, non-alphanumerics collapsed to single
//               spaces, whitespace collapsed. The Creator
//               service carries its own copy (creator.js
//               foldOcrText — a separate service cannot load
//               this file); the parity tests pin the two to
//               identical output.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeFold = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    var PUNCT = /[.,/#!$%^&*;:{}=\-_`~()'"\\]/g;
    var MARKS = /[\u0300-\u036f]/g; // combining diacritical marks

    function foldText(t) {
        return String(t || '').normalize('NFD').replace(MARKS, '').toLowerCase()
            .replace(PUNCT, '').trim();
    }

    function foldToWords(s) {
        return String(s || '').toLowerCase().normalize('NFD')
            .replace(MARKS, '').replace(/[^a-z0-9]+/g, ' ').trim();
    }

    function foldOcr(s) {
        var t = String(s || '');
        try { t = t.normalize('NFD').replace(MARKS, ''); } catch (e) {}
        return t.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
    }

    return {
        foldText: foldText,
        foldToWords: foldToWords,
        foldOcr: foldOcr
    };
});
