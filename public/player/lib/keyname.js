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
//
// KEY LISTS (Bruce, Dec 7, 2026: "by Gm I mean list key
// minors"): wherever keys are listed or selectable, the list
// carries BOTH modes for every tonic: the major names above
// and the minor keys in short notation, the tonic name plus a
// bare 'm' (11 minor = 'Gm', never 'Gmin' or 'G Minor').
// keyList() below is that list, derived from the two tables so
// it cannot drift from the display mapping.
//
// KEY MODE (Dec 7, 2026, later): the tonic number alone
// cannot say whether a key is major or minor, and the live
// test that evening showed the cost: the detector computed
// Hotel California as B MINOR and the library kept only the
// tonic, so the row showed 'B', and a host typing 'Bm' into
// the KEY row edit watched it revert to 'B' on save. The
// record now carries the mode alongside the tonic in a
// separate field (keyMode: 'major' | 'minor'; the chromatic
// number mapping above is untouched), the detector persists
// the mode it already computed, and parseKeyInputWithMode
// below returns the mode the host typed so 'Bm' stores tonic
// 3 + minor and renders 'Bm' again. A record with no keyMode
// renders exactly as before (the major name).
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeKeyName = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    var NAMES = {
        1: 'A', 2: 'Bb', 3: 'B', 4: 'C', 5: 'Db', 6: 'D',
        7: 'Eb', 8: 'E', 9: 'F', 10: 'Gb', 11: 'G', 12: 'Ab'
    };

    // Minor keys in short notation (Bruce, Dec 7, 2026): the
    // tonic's flat name plus 'm'. 11 = 'Gm'.
    var MINOR_NAMES = {
        1: 'Am', 2: 'Bbm', 3: 'Bm', 4: 'Cm', 5: 'Dbm', 6: 'Dm',
        7: 'Ebm', 8: 'Em', 9: 'Fm', 10: 'Gbm', 11: 'Gm', 12: 'Abm'
    };

    function isMinorMode(mode) {
        var s = String(mode || '').trim().toLowerCase();
        return s === 'minor' || s === 'min' || s === 'm';
    }

    // keyName(value) is the major/pitch-class display, exactly
    // as before. keyName(value, 'minor') renders the same
    // stored value as a minor key in short notation, so
    // keyName(11, 'minor') is 'Gm'. Blank rules are shared:
    // 0, above 12, and non-numbers are blank in both modes.
    function keyName(value, mode) {
        var n = Number(value);
        if (!isFinite(n)) return '';
        return (isMinorMode(mode) ? MINOR_NAMES[n] : NAMES[n]) || '';
    }

    // The full key list for selectors and listings: every
    // tonic in chromatic order (A=1 .. Ab=12), major first
    // then its minor, 24 entries of
    // { value, mode, label } — e.g. { value: 11, mode:
    // 'major', label: 'G' } and { value: 11, mode: 'minor',
    // label: 'Gm' }. Built from the tables above, so the list
    // and the display mapping can never disagree.
    function keyList() {
        var out = [];
        for (var n = 1; n <= 12; n++) {
            out.push({ value: n, mode: 'major', label: NAMES[n] });
            out.push({ value: n, mode: 'minor', label: MINOR_NAMES[n] });
        }
        return out;
    }

    // The host's typed key (the TIME / BPM / KEY row edit) ->
    // the stored value: a number 1-12, or a note name in
    // flats or sharps ('Bb', 'f#', 'G' ...). Unicode
    // accidentals ('E♭', 'F♯') are folded to their ASCII
    // forms. Null when the text is not a key, so a typo never
    // writes to the record.
    //
    // parseKeyInput returns the tonic only (the original
    // contract, kept for its callers and tests).
    // parseKeyInputWithMode returns { value, mode } as well:
    // mode is 'minor' or 'major' when the text states one
    // ('Ebm', 'Eb min', 'Eb minor', 'C maj', 'C major'), and
    // null when it does not (a bare note name or a number
    // states no mode; the caller decides what an unstated
    // mode means for the record, and the display of a bare
    // tonic is the major name either way).
    var PARSE = {
        a: 1, 'a#': 2, bb: 2, b: 3, c: 4, 'c#': 5, db: 5,
        d: 6, 'd#': 7, eb: 7, e: 8, f: 9, 'f#': 10, gb: 10,
        g: 11, 'g#': 12, ab: 12
    };

    function parseKeyInputWithMode(text) {
        if (text === null || text === undefined) return null;
        var s = String(text).trim().toLowerCase()
            .replace(/♭/g, 'b').replace(/♯/g, '#').replace(/♮/g, '');
        if (!s) return null;
        if (/^\d+$/.test(s)) {
            var n = parseInt(s, 10);
            return (n >= 1 && n <= 12) ? { value: n, mode: null } : null;
        }
        if (PARSE[s]) return { value: PARSE[s], mode: null };
        // Optional mode suffix: 'ebm', 'eb min', 'f# minor',
        // 'c maj', 'c major'. Only stripped when what remains
        // is a plain note name, so junk stays junk.
        var m = s.match(/^([a-g][#b]?)\s*(minor|min|major|maj|m)$/);
        if (m && PARSE[m[1]]) {
            return { value: PARSE[m[1]], mode: isMinorMode(m[2]) ? 'minor' : 'major' };
        }
        return null;
    }

    function parseKeyInput(text) {
        var parsed = parseKeyInputWithMode(text);
        return parsed ? parsed.value : null;
    }

    return { keyName: keyName, parseKeyInput: parseKeyInput, parseKeyInputWithMode: parseKeyInputWithMode, NAMES: NAMES, MINOR_NAMES: MINOR_NAMES, keyList: keyList };
});
