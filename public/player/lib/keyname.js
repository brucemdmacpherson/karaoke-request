// Stored pitch_key -> note name (v3.9.52).
// Pure JS, no dependencies. Works in the browser
// (window.KaraokeKeyName) and in Node (require).
//
// LYRX stores a track's key in the XML pitch_key field as a
// number. Bruce's mapping (confirmed Dec 4, 2026, flats not
// sharps) is chromatic from A=1:
//
//   1=A   2=Bb  3=B   4=C   5=Db  6=D
//   7=Eb  8=E   9=F  10=Gb 11=G  12=Ab
//
// Ground truth from his library: December '63 stores 5 (Db),
// Don't Stop Believin' stores 8 (E), Piano Man / Let It Be /
// Hallelujah store 4 (C), Friends In Low Places stores 1 (A),
// Hey Jude stores 9 (F), Free Bird / Shallow store 11 (G).
// A stored 0 (most tracks: no key recorded), a non-number, or
// anything above 12 is not a key and displays blank.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeKeyName = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    var NAMES = {
        1: 'A', 2: 'Bb', 3: 'B', 4: 'C', 5: 'Db', 6: 'D',
        7: 'Eb', 8: 'E', 9: 'F', 10: 'Gb', 11: 'G', 12: 'Ab'
    };

    function keyName(value) {
        var n = Number(value);
        if (!isFinite(n)) return '';
        return NAMES[n] || '';
    }

    // The host's typed key (the TIME / BPM / KEY row edit) ->
    // the stored value: a number 1-12, or a note name in
    // flats or sharps ('Bb', 'f#', 'G' ...). A mode word a
    // working KJ naturally adds ('Ebm', 'Eb min', 'Eb minor',
    // 'C maj') still lands on the tonic: the stored value is
    // a tonic pitch class only, with no major/minor in the
    // display. Unicode accidentals ('E♭', 'F♯') are folded to
    // their ASCII forms. Null when the text is not a key, so
    // a typo never writes to the record.
    var PARSE = {
        a: 1, 'a#': 2, bb: 2, b: 3, c: 4, 'c#': 5, db: 5,
        d: 6, 'd#': 7, eb: 7, e: 8, f: 9, 'f#': 10, gb: 10,
        g: 11, 'g#': 12, ab: 12
    };

    function parseKeyInput(text) {
        if (text === null || text === undefined) return null;
        var s = String(text).trim().toLowerCase()
            .replace(/♭/g, 'b').replace(/♯/g, '#').replace(/♮/g, '');
        if (!s) return null;
        if (/^\d+$/.test(s)) {
            var n = parseInt(s, 10);
            return (n >= 1 && n <= 12) ? n : null;
        }
        if (PARSE[s]) return PARSE[s];
        // Optional mode suffix: 'ebm', 'eb min', 'f# minor',
        // 'c maj', 'c major'. Only stripped when what remains
        // is a plain note name, so junk stays junk.
        var m = s.match(/^([a-g][#b]?)\s*(minor|min|major|maj|m)$/);
        if (m && PARSE[m[1]]) return PARSE[m[1]];
        return null;
    }

    return { keyName: keyName, parseKeyInput: parseKeyInput, NAMES: NAMES };
});
