// Time formatting: the one place the karaoke surfaces turn
// seconds (or milliseconds) into display text (Dec 14, 2026
// consolidation, Phase 2). Pure JS, no dependencies. Works in
// the browser (window.KaraokeTimefmt) and in Node (require).
//
// Before this module there were seven-plus m:ss copies and
// they had drifted (the Creator rounded where the player
// floored). The semantics here are the player's, and every
// surface delegates:
//
//   formatTime(sec)      whole seconds, floored, m:ss. Bad
//                        input (NaN, negative) reads 0:00.
//                        Minutes are not capped at 59.
//   formatTimeMs(sec)    m:ss.mmm, milliseconds rounded --
//                        the precise readout the START/END
//                        drag shows while dragging.
//   formatMsRounded(ms)  a millisecond duration rounded to
//                        the nearest second, m:ss; '' when the
//                        value is missing or not positive
//                        (the picker time cells).
//   formatClockMs(ms)    a millisecond duration floored to
//                        whole seconds, m:ss; '-' when the
//                        value is missing (the Spotify
//                        tester's clock).
//
// The Creator service carries the equivalent module
// (creator-service/public/timefmt.js -- a separate service
// cannot load this file); the parity tests pin the two to
// identical output. The Creator Sync Editor's plain-seconds
// readouts are a stated exception (Bruce, Dec 9, 2026) and
// do NOT use this module.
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
