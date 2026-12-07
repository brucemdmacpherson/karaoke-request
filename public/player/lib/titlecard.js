// Singer-display title card fit. Pure JS, no dependencies.
// Works in the browser (window.TitleCard) and in Node (require).
//
// The title card is the singer name plus the song line
// ("Artist - Title", or a Creator titleCard) shown on
// singer.html before the lyrics take the screen. singer.html
// is BOTH surfaces: the standalone singer window and the
// dashboard preview (the operator tab embeds the same page as
// singer.html?embed=1), so this one fit covers both and they
// cannot drift apart.
//
// The card's base sizes are viewport-relative with pixel caps
// (singer name min(9vh, 72px), song line min(4vh, 32px)), which
// say nothing about the TEXT: a long artist/title (or a long
// custom title card, or a long singer name) wraps to more lines
// than the short preview frame has room for and overflows the
// content area (Dec 6-7, 2026 live sessions: "Bop To The Top"
// spilled out of its container in the dashboard preview).
// Wrapping alone cannot fix that; the text has to get smaller
// until it fits. This module is the pure math for that
// measure-and-shrink loop; singer.js does the measuring and
// applies the sizes. The base look (fonts, colours, position,
// timing) is untouched: text that already fits keeps scale 1
// and renders exactly as before.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.TitleCard = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    // Never shrink a line below this many CSS pixels, however
    // long the text: past it the card is unreadable anyway, and
    // the floor is what guarantees the shrink loop terminates.
    var MIN_FONT_PX = 8;
    // Safety margin on every shrink step: scroll/client
    // measurements are whole pixels and wrapping is not
    // perfectly linear in font size, so aim a hair under the
    // exact ratio and let the loop re-measure.
    var SAFETY = 0.98;

    // The scale (0 < s <= 1) that makes a box of
    // neededWidth x neededHeight fit inside
    // availWidth x availHeight, preserving proportions: the
    // tighter of the two ratios, capped at 1 (never grow).
    // A dimension whose needed or available size is not a
    // positive number imposes no constraint (an unmeasured or
    // hidden element must not shrink the card to nothing).
    function fitScale(neededWidth, availWidth, neededHeight, availHeight) {
        var scale = 1;
        var nw = Number(neededWidth), aw = Number(availWidth);
        var nh = Number(neededHeight), ah = Number(availHeight);
        if (nw > 0 && aw > 0 && nw > aw) scale = Math.min(scale, aw / nw);
        if (nh > 0 && ah > 0 && nh > ah) scale = Math.min(scale, ah / nh);
        return scale;
    }

    // basePx scaled by scale, floored at MIN_FONT_PX and never
    // above the base. A non-positive or non-finite base yields
    // 0 (the caller skips elements it cannot measure).
    function scaledSize(basePx, scale) {
        var base = Number(basePx);
        if (!isFinite(base) || base <= 0) return 0;
        var s = Number(scale);
        if (!isFinite(s) || s <= 0) s = 1;
        if (s > 1) s = 1;
        var size = base * s;
        if (size < MIN_FONT_PX) size = Math.min(MIN_FONT_PX, base);
        return Math.round(size * 100) / 100;
    }

    // One shrink step for an element currently at currentPx
    // whose content needs `needed` along the constraining axis
    // with `avail` available: the proportional next size, with
    // the safety margin, guaranteed strictly smaller than the
    // current size (by at least 0.5 px) so the caller's loop
    // always terminates, and floored at MIN_FONT_PX. When the
    // content already fits (needed <= avail) the current size
    // is returned unchanged.
    function fitStep(currentPx, needed, avail) {
        var cur = Number(currentPx);
        if (!isFinite(cur) || cur <= 0) return 0;
        var n = Number(needed), a = Number(avail);
        if (!(n > 0) || !(a > 0) || n <= a) return cur;
        var next = cur * (a / n) * SAFETY;
        if (next > cur - 0.5) next = cur - 0.5;
        if (next < MIN_FONT_PX) next = Math.min(MIN_FONT_PX, cur);
        return Math.round(next * 100) / 100;
    }

    return {
        MIN_FONT_PX: MIN_FONT_PX,
        SAFETY: SAFETY,
        fitScale: fitScale,
        scaledSize: scaledSize,
        fitStep: fitStep
    };
});
