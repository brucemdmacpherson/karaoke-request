// Audio/lyrics sync offsets for the browser player.
// Pure logic, no DOM: works in the browser (window.KaraokeSync)
// and in Node (require), like lib/cdg.js and lib/lrc.js.
//
// Two offsets combine:
//   track offset  - per library track, saved on the track record
//                   as syncOffsetMs (persisted through the library
//                   serialize / IndexedDB / server-backup path).
//   system offset - one player-level setting (systemSyncOffsetMs),
//                   persisted with the other player settings.
// Effective offset = system + track. Each slider is -300..+300 ms.
//
// Sign convention: a POSITIVE offset means the graphics are
// rendered LATER relative to the audio. The graphics clock is
// therefore the audio position MINUS the effective offset:
// at audio position t with a +100 ms offset, the renderer shows
// the graphics for t - 0.100 s. (The task brief also said "add
// the effective offset to the position used for graphics
// rendering"; adding would make positive values show graphics
// EARLIER, the opposite of the brief's own positive definition,
// so the user-visible definition wins here and the position is
// reduced by the offset. The sum itself is still track + system.)
// Only the graphics/LRC/video clock moves; the audio never moves.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeSync = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    var MIN_MS = -300;
    var MAX_MS = 300;

    function clampOffsetMs(value) {
        var n = Number(value);
        if (!isFinite(n)) return 0;
        n = Math.round(n);
        if (n < MIN_MS) return MIN_MS;
        if (n > MAX_MS) return MAX_MS;
        return n;
    }

    function trackOffsetMs(track) {
        return clampOffsetMs(track ? track.syncOffsetMs : 0);
    }

    function effectiveOffsetMs(trackValue, systemValue) {
        // Each input is clamped to the slider range; the sum is
        // deliberately NOT clamped, so +300 track and +300 system
        // really do shift by 600 ms.
        return clampOffsetMs(trackValue) + clampOffsetMs(systemValue);
    }

    // The position the graphics renderer should use for a given
    // audio position (both in seconds), for an effective offset
    // in milliseconds. Never negative: graphics cannot start
    // before the start of the file.
    function graphicsPositionSeconds(audioPositionSeconds, effectiveMs) {
        var pos = Number(audioPositionSeconds);
        if (!isFinite(pos) || pos < 0) pos = 0;
        var eff = Number(effectiveMs);
        if (!isFinite(eff)) eff = 0;
        var shifted = pos - eff / 1000;
        return shifted > 0 ? shifted : 0;
    }

    // The slider value to show for a track record: its saved
    // offset, or 0 for a missing / manual / unsaved track.
    function sliderValueForTrack(track) {
        return trackOffsetMs(track);
    }

    return {
        MIN_MS: MIN_MS,
        MAX_MS: MAX_MS,
        clampOffsetMs: clampOffsetMs,
        trackOffsetMs: trackOffsetMs,
        effectiveOffsetMs: effectiveOffsetMs,
        graphicsPositionSeconds: graphicsPositionSeconds,
        sliderValueForTrack: sliderValueForTrack
    };
});
