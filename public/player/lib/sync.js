// Audio/lyrics sync offsets for the browser player.
// Pure logic, no DOM: works in the browser (window.KaraokeSync)
// and in Node (require), like lib/cdg.js and lib/lrc.js.
//
// Three offsets combine:
//   track offset  - per library track, saved on the track record
//                   as syncOffsetMs (persisted through the library
//                   serialize / IndexedDB / server-backup path).
//   system offset - one player-level setting (systemSyncOffsetMs),
//                   persisted with the other player settings.
//   base offset   - a fixed +200 ms correction baked into the
//                   render (BASE_OFFSET_MS below), measured on
//                   Bruce's live setup: with both sliders at 0 the
//                   lyrics still ran 200 ms ahead of the audio on
//                   every track, so the correction is global and
//                   is NOT a slider and never shows on one. The
//                   System sync slider still starts at / displays
//                   0; the base sits underneath it.
// Effective offset = base + system + track. Each slider is
// -3000..+3000 ms; the base is outside those clamps.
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

    var MIN_MS = -3000;
    var MAX_MS = 3000;

    // The baked-in global lyrics correction (see the header):
    // +200 ms on every track, measured live by Bruce
    // (Dec 5, 2026). Positive, so graphics render 200 ms later
    // than the sliders alone would put them.
    var BASE_OFFSET_MS = 200;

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
        // deliberately NOT clamped, so +3000 track and +3000 system
        // really do shift by 6000 ms.
        return clampOffsetMs(trackValue) + clampOffsetMs(systemValue);
    }

    // The offset the renderer actually uses: the baked-in base
    // correction plus the two slider offsets. The base is NOT
    // clamped to the slider range (it is not a slider value).
    function effectiveWithBaseMs(trackValue, systemValue) {
        return BASE_OFFSET_MS + effectiveOffsetMs(trackValue, systemValue);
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
        BASE_OFFSET_MS: BASE_OFFSET_MS,
        clampOffsetMs: clampOffsetMs,
        trackOffsetMs: trackOffsetMs,
        effectiveOffsetMs: effectiveOffsetMs,
        effectiveWithBaseMs: effectiveWithBaseMs,
        graphicsPositionSeconds: graphicsPositionSeconds,
        sliderValueForTrack: sliderValueForTrack
    };
});
