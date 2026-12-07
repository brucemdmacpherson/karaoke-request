// Singer-display ticker content. Pure JS, no dependencies.
// Works in the browser (window.Ticker) and in Node (require).
// Builds one full loop of the scrolling ticker from the ticker
// settings, the current singer, and the next singers in rotation
// order. One loop, in order:
//   (a) the custom ticker text,
//   (b) several spaces,
//   (c) the next-singers segment: "Singing Now is [current singer].
//       The next singers are: 1) [Name], 2) [Name], 3) [Name]",
//       with as many names as the tickerCount setting asks for,
//   (d) a BIG gap, after which the loop repeats from (a).
// Gaps are non-breaking spaces: plain spaces collapse inside the
// nowrap ticker span, so a run of regular spaces would render as
// one. NBSP keeps the visible gap. The caller repeats this unit
// (see singer.js updateTicker) so the -50% scroll animation loops
// seamlessly with no jump back to the start.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.Ticker = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    // Several spaces between the custom text and the next-singers
    // segment, and between the two sentences of the segment.
    var SMALL_GAP = '\u00A0\u00A0\u00A0\u00A0';
    // The big gap at the end of the loop, before it repeats.
    var BIG_GAP = '\u00A0'.repeat(24);

    // The next-singers segment, or '' when there is nothing to
    // list. settings: {tickerIncludeNext, tickerCount}.
    // nextSingers: [{singer, ...}] in rotation order.
    // currentSinger: the name of the singer on stage now, or ''.
    function buildSegment(settings, nextSingers, currentSinger) {
        if (!settings || !settings.tickerIncludeNext) return '';
        if (!nextSingers || !nextSingers.length) return '';
        var count = Math.max(1, Math.min(10, Number(settings.tickerCount) || 3));
        var names = nextSingers.slice(0, count).map(function (s) {
            return s && s.singer ? String(s.singer) : 'Next singer';
        });
        var numbered = names.map(function (name, i) {
            return (i + 1) + ') ' + name;
        }).join(', ');
        var segment = '';
        if (currentSinger) segment += 'Singing Now is ' + String(currentSinger) + '.' + SMALL_GAP;
        return segment + 'The next singers are: ' + numbered;
    }

    // Returns the loop segments in display order: the custom text
    // first, then the next-singers segment. Each entry is
    // {kind, text}. Returns [] when the ticker should be hidden.
    // settings: {tickerEnabled, tickerText, tickerIncludeNext,
    // tickerCount}. nextSingers: [{singer, ...}] in rotation order.
    // currentSinger: the name of the singer on stage now, or ''.
    function buildItems(settings, nextSingers, currentSinger) {
        if (!settings || !settings.tickerEnabled) return [];
        var items = [];
        var text = (settings.tickerText || '').trim();
        if (text) items.push({ kind: 'text', text: text });
        var segment = buildSegment(settings, nextSingers, currentSinger);
        if (segment) items.push({ kind: 'singers', text: segment });
        return items;
    }

    // One full loop of the scrolling ticker: the custom text, several
    // spaces, the next-singers segment, then a big gap before the
    // loop repeats. Returns '' when there is nothing to show.
    function buildText(settings, nextSingers, currentSinger) {
        var items = buildItems(settings, nextSingers, currentSinger);
        if (!items.length) return '';
        var parts = [];
        for (var i = 0; i < items.length; i++) parts.push(items[i].text);
        return parts.join(SMALL_GAP) + BIG_GAP;
    }

    // --- ticker size (the size slider in the player settings) ------
    // The size is a percentage of the shared base definition in
    // singer.html: bar max(48px, 6.8vw), text max(24px, 3.4vw).
    // PR #140 sized the ticker from the viewport HEIGHT (vh), but
    // the stage scales with its WIDTH (the CDG canvas is
    // width: 100%), so the vh terms fell below the pixel floors
    // in the short preview iframe and even at 720p full screen
    // (3vh = 21.6px < the 24px floor) and the ticker sat pinned
    // at its 24px / 48px minimums while the stage grew around
    // it. The growth term is now vw: inside singer.html, vw is
    // the surface's own width on both surfaces (the preview
    // iframe's viewport width IS the preview width), so the one
    // definition still covers both and they cannot drift. The
    // pixel floors are unchanged, so the ticker never renders
    // smaller than the old fixed sizes. The slider scales BOTH
    // terms of both values by the same factor, so the width
    // growth is preserved at every size, and the bar and the
    // text stay in their 2:1 proportion because one factor
    // drives both. 100 is the default and reproduces the base
    // definition exactly, string for string.
    var SIZE_MIN = 50;
    var SIZE_MAX = 200;
    var SIZE_DEFAULT = 100;
    var BAR_PX = 48, BAR_VW = 6.8, FONT_PX = 24, FONT_VW = 3.4;

    // The stored slider value, cleaned: a finite number rounded
    // and clamped to the slider range; anything else is the
    // default. null and '' need the explicit guard: Number(null)
    // and Number('') are 0, which would clamp to the minimum
    // instead of falling back to the default.
    function clampSize(value) {
        if (value === null || value === undefined || value === '') return SIZE_DEFAULT;
        var n = Number(value);
        if (!isFinite(n)) return SIZE_DEFAULT;
        return Math.max(SIZE_MIN, Math.min(SIZE_MAX, Math.round(n)));
    }

    // The two CSS variable values for a slider percentage, e.g.
    // sizeVars(150) -> { barHeight: 'max(72px, 10.2vw)',
    // fontSize: 'max(36px, 5.1vw)' }. Numbers are rounded to two
    // decimals so float noise (6.8 * 1.05) never leaks into the CSS.
    function sizeVars(value) {
        var f = clampSize(value) / 100;
        var fmt = function (n) { return String(Math.round(n * 100) / 100); };
        return {
            barHeight: 'max(' + fmt(BAR_PX * f) + 'px, ' + fmt(BAR_VW * f) + 'vw)',
            fontSize: 'max(' + fmt(FONT_PX * f) + 'px, ' + fmt(FONT_VW * f) + 'vw)'
        };
    }

    // --- ticker repeat count (PR F rider 1) -----------------------
    // The seamless loop moves the span -50%, so the span must hold
    // an EVEN number of copies and span at least twice the bar
    // width. The count depends on the RENDERED unit width, which
    // changes with the ticker size and the viewport width even
    // when the text itself is unchanged: shrinking 200% -> 50%
    // quarters the unit width, so a count computed at 200% leaves
    // the strip shorter than twice the bar and a blank stretch
    // scrolls through. Pure math so it is unit-tested.
    var COPIES_MAX = 12;
    function copiesForWidth(unitWidth, barWidth) {
        var u = Number(unitWidth) || 0;
        var b = Number(barWidth) || 0;
        if (u <= 0 || b <= 0) return 2;
        var copies = 2;
        while (copies * u < b * 2 && copies < COPIES_MAX) copies += 2;
        return copies;
    }

    return {
        buildSegment: buildSegment, buildItems: buildItems, buildText: buildText,
        SIZE_MIN: SIZE_MIN, SIZE_MAX: SIZE_MAX, SIZE_DEFAULT: SIZE_DEFAULT,
        clampSize: clampSize, sizeVars: sizeVars,
        COPIES_MAX: COPIES_MAX, copiesForWidth: copiesForWidth
    };
});
