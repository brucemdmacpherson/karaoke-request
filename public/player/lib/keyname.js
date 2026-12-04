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

    return { keyName: keyName, NAMES: NAMES };
});
