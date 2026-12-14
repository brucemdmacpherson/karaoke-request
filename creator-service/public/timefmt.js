// Time formatting for the Creator pages: the Creator-side
// equivalent of the karaoke player's lib/timefmt.js (Dec 14,
// 2026 consolidation, Phase 2). The Creator is a separate
// service and cannot load the player's file, so the module
// lives here too; the parity tests pin the two to identical
// output, so they cannot drift silently.
//
//   formatTime(sec)      whole seconds, floored, m:ss. Bad
//                        input (NaN, negative) reads 0:00.
//   formatTimeMs(sec)    m:ss.mmm, milliseconds rounded.
//   formatMsRounded(ms)  milliseconds rounded to the nearest
//                        second, m:ss; '' when missing or not
//                        positive.
//   formatClockMs(ms)    milliseconds floored, m:ss; '-'
//                        when missing.
//
// The Sync Editor's plain-seconds readouts are a stated
// exception (Bruce, Dec 9, 2026) and do NOT use this module.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeTimefmt = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    function formatTime(sec) {
        var s = Number(sec);
        if (!isFinite(s) || s < 0) s = 0;
        var m = Math.floor(s / 60);
        var whole = Math.floor(s - m * 60);
        return String(m) + ':' + String(whole).padStart(2, '0');
    }

    function formatTimeMs(sec) {
        var s = Number(sec);
        if (!isFinite(s) || s < 0) s = 0;
        var totalMs = Math.round(s * 1000);
        var m = Math.floor(totalMs / 60000);
        var whole = Math.floor((totalMs - m * 60000) / 1000);
        var ms = totalMs - m * 60000 - whole * 1000;
        return String(m) + ':' + String(whole).padStart(2, '0') + '.' + String(ms).padStart(3, '0');
    }

    function formatMsRounded(ms) {
        var v = parseInt(ms, 10);
        if (isNaN(v) || v <= 0) return '';
        var s = Math.round(v / 1000);
        return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
    }

    function formatClockMs(ms) {
        if (ms === null || ms === undefined || isNaN(ms)) return '-';
        var total = Math.floor(ms / 1000);
        return Math.floor(total / 60) + ':' + String(total % 60).padStart(2, '0');
    }

    return {
        formatTime: formatTime,
        formatTimeMs: formatTimeMs,
        formatMsRounded: formatMsRounded,
        formatClockMs: formatClockMs
    };
});
