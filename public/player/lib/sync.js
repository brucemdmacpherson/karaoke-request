// Audio/lyrics sync offsets for the browser player.
// Pure logic, no DOM: works in the browser (window.KaraokeSync)
// and in Node (require), like lib/cdg.js and lib/lrc.js.
//
// Four offsets combine:
//   track offset  - per library track, saved on the track record
//                   as syncOffsetMs (persisted through the library
//                   serialize / IndexedDB / server-backup path).
//   system offset - one player-level setting (systemSyncOffsetMs),
//                   persisted with the other player settings.
//   device trim   - one offset per audio OUTPUT DEVICE, keyed by
//                   the device's label (the name Chrome shows,
//                   e.g. "Realtek USB2.0 Audio (0bda:402e)"), in
//                   the deviceSyncTrimsMs player setting, persisted
//                   with the other player settings exactly like
//                   the system offset. Only the trim of the
//                   currently selected output device applies; an
//                   unlisted device trims by 0. (Dec 20, 2026:
//                   Bruce's CDG sync test measured the graphics
//                   running ~90 ms behind the audio in the room
//                   on the Realtek USB output, a delay the
//                   device's own reported latency did not cover,
//                   so the USB device carries a -90 ms trim.)
//   base offset   - a fixed +200 ms correction baked into the
//                   render (BASE_OFFSET_MS below), measured on
//                   Bruce's live setup: with both sliders at 0 the
//                   lyrics still ran 200 ms ahead of the audio on
//                   every track, so the correction is global and
//                   is NOT a slider and never shows on one. The
//                   System sync slider still starts at / displays
//                   0; the base sits underneath it.
// Effective offset = base + system + track + device trim. Each
// slider is -3000..+3000 ms; the base is outside those clamps.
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

    // Clean a stored per-device trim map: an object whose keys
    // are output device labels and whose values are trim
    // offsets. Anything that is not a plain object reads as an
    // empty map; blank labels are dropped; every value passes
    // through the slider clamp, so junk stored by anything else
    // can never push a trim outside -3000..+3000.
    function sanitiseDeviceSyncTrims(value) {
        var out = {};
        if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
        for (var label in value) {
            if (!Object.prototype.hasOwnProperty.call(value, label)) continue;
            var key = String(label).trim();
            if (!key) continue;
            out[key] = clampOffsetMs(value[label]);
        }
        return out;
    }

    // The trim saved for one output device label, or 0 when the
    // device has no saved trim (the normal case: only a device
    // Bruce has measured and trimmed appears in the map).
    function deviceTrimMs(trims, label) {
        if (!label || typeof label !== 'string') return 0;
        var map = sanitiseDeviceSyncTrims(trims);
        var key = label.trim();
        if (!key || !Object.prototype.hasOwnProperty.call(map, key)) return 0;
        return map[key];
    }

    // The full slider-side sum the renderer uses: the baked-in
    // base plus the track, system, and selected-device offsets.
    // Each slider value is clamped to its range; the sum is
    // deliberately NOT clamped (same rule as effectiveOffsetMs).
    function effectiveTotalMs(trackValue, systemValue, deviceTrimValue) {
        return BASE_OFFSET_MS + effectiveOffsetMs(trackValue, systemValue) + clampOffsetMs(deviceTrimValue);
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
        sanitiseDeviceSyncTrims: sanitiseDeviceSyncTrims,
        deviceTrimMs: deviceTrimMs,
        effectiveTotalMs: effectiveTotalMs,
        graphicsPositionSeconds: graphicsPositionSeconds,
        sliderValueForTrack: sliderValueForTrack
    };
});
