// Pitch and singer-count values: the one parse and clamp
// (Dec 14, 2026 consolidation, Phase 2). Pure JS, no
// dependencies. Works in the browser (window.KaraokePitch)
// and in Node (require).
//
// The clamp ranges were never in dispute (pitch -5..+5
// semitones, singers 1..4), but the PARSING was open-coded
// at ~20 sites and had drifted: some paths kept a numeric
// pitch as-is, others ran it through parseInt (2.9 -> 2),
// depending on which door the value entered by. The rule
// now lives here:
//
//   pitchNum(x)     a number passes through untouched;
//                   anything else goes through parseInt
//                   (so "+2" and "2" both read as 2, and a
//                   float string "2.9" reads as 2). NaN
//                   when the value does not parse.
//   clampPitch(x, fallback)
//                   pitchNum clamped to -5..+5; the
//                   fallback (default 0) when it does not
//                   parse. A site that stores null for an
//                   unparseable pitch passes null.
//   clampSingers(x) an integer clamped to 1..4; an
//                   unparseable or missing count reads 1.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokePitch = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    function pitchNum(x) {
        return (typeof x === 'number' && !isNaN(x)) ? x : parseInt(x, 10);
    }

    function clampPitch(x, fallback) {
        var n = pitchNum(x);
        if (isNaN(n)) return fallback === undefined ? 0 : fallback;
        return Math.max(-5, Math.min(5, n));
    }

    function clampSingers(x) {
        return Math.max(1, Math.min(4, parseInt(x, 10) || 1));
    }

    return {
        pitchNum: pitchNum,
        clampPitch: clampPitch,
        clampSingers: clampSingers
    };
});
