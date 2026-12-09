// Per-track volume trim for the browser player (Bruce,
// Dec 8, 2026): "One for the track itself, that saves with
// the track. Not all tracks are gained the same."
//
// Pure logic, no DOM: works in the browser
// (window.KaraokeTrackVolume) and in Node (require), like
// lib/sync.js and lib/cdg.js.
//
// The value lives on the track's library record as
// `trackVolume`: a gain multiplier, 0..2, where 1 is the
// track's own recorded level (no change). An absent field
// means unity, so a track the host never touched sounds
// exactly as it always has, and the record only grows the
// field once a trim is actually saved.
//
// The slider, though, LOOKS like the player's other volume
// sliders: a plain 0..100 bar whose right end reads 100.
// Bruce's mapping: the bar's travel is doubled on the
// backend, so position 50 (the middle of the bar) is 100%
// gain, position 100 (the right end) is 200%, and position
// 0 is silence. gain = position x 2 percent. The middle of
// the bar is therefore the no-change spot, and the player
// marks it with a tick so it is findable at a glance.
//
// The trim multiplies the karaoke path only, on top of the
// overall volume: effective karaoke gain = overall volume
// x track trim x fade. The filler (Spotify SDK or the local
// filler deck) has its own gain stages and never reads this
// value.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeTrackVolume = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    var MIN_GAIN = 0;
    var MAX_GAIN = 2;
    var UNITY_GAIN = 1;
    var UNITY_POSITION = 50;

    // A stored or computed gain, clamped to 0..2. Junk (NaN,
    // non-numeric, absent) reads as unity: a corrupt value
    // must never mute or blast a track.
    function clampGain(v) {
        var n = Number(v);
        if (!isFinite(n)) return UNITY_GAIN;
        return Math.max(MIN_GAIN, Math.min(MAX_GAIN, n));
    }

    // A slider position, clamped to the bar's 0..100 travel.
    // Junk reads as the middle (unity), for the same reason.
    function clampPosition(pos) {
        var n = Number(pos);
        if (!isFinite(n)) return UNITY_POSITION;
        return Math.max(0, Math.min(100, Math.round(n)));
    }

    // The doubled mapping: position 50 -> gain 1,
    // position 100 -> gain 2, position 0 -> gain 0.
    function gainForPosition(pos) {
        return clampPosition(pos) * 2 / 100;
    }

    function positionForGain(gain) {
        return Math.round(clampGain(gain) * 50);
    }

    // The trim a record carries: the stored gain, or unity
    // when the field is absent or unusable.
    function gainOf(track) {
        if (!track) return UNITY_GAIN;
        return clampGain(track.trackVolume);
    }

    // The value to WRITE on a record for a gain: the gain
    // rounded to two decimals, or null at unity, where the
    // field comes off the record entirely (absent IS unity,
    // so the canonical stored shape never carries a no-op
    // trim). Zero is a real trim (the host muted the track),
    // so the keep test is not a truthiness one.
    function recordValueForGain(gain) {
        var g = Math.round(clampGain(gain) * 100) / 100;
        return g === UNITY_GAIN ? null : g;
    }

    return {
        MIN_GAIN: MIN_GAIN,
        MAX_GAIN: MAX_GAIN,
        UNITY_GAIN: UNITY_GAIN,
        UNITY_POSITION: UNITY_POSITION,
        clampGain: clampGain,
        clampPosition: clampPosition,
        gainForPosition: gainForPosition,
        positionForGain: positionForGain,
        gainOf: gainOf,
        recordValueForGain: recordValueForGain
    };
});
