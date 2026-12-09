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
    // singer.html: text max(24px, 3.4vw), bar the text's LINE
    // height (font size x LINE_HEIGHT) plus 6 px.
    //
    // Dec 7, 2026 (live failure of the font + 6 bar, PRs #180
    // and #186): the bar was calc(font-size + 6px) on the
    // assumption that line-height: 1 makes the rendered line
    // exactly one font size tall. It does not. A font's glyph
    // box (ascent + descent, the box descenders actually paint
    // in) is BIGGER than 1 em for every font in the singer
    // page's stack (about 1.12 em for Arial/Liberation, 1.16 em
    // for DejaVu, 1.19 em for -apple-system/SF), and the excess
    // grows WITH the font size while the 6 px pad does not:
    // measured in headless Chromium at 1920 px wide, the glyph
    // box was 73 px in the 71.3 px bar at 100% (clipped top and
    // bottom by the bar's overflow: hidden) and 146 px in the
    // 136.5 px bar at 200%, its descender edge landing 0.6 px
    // from the viewport bottom, past the bar's bottom edge and
    // the 5 px inset alike. The visible letters also sat low
    // and off-centre: flex centring centres the LINE box, and
    // the cap height sits well below the ascent line, so the
    // bar read as a tall empty band above the letters with the
    // descenders crowded at the bottom. Fix: the line-height
    // itself is now LINE_HEIGHT (1.2, at or above the glyph-box
    // ratio of every font in the stack), the span renders at
    // that line-height, and the bar is sized from the line
    // height the text actually gets: font x LINE_HEIGHT + 6 px
    // of pad (3 px above the line, 3 px below). The glyph box
    // now fits INSIDE the line box at every size, so nothing
    // is clipped and the pad around the glyphs never goes
    // negative as the slider grows.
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
    // pixel floor is unchanged, so the text never renders
    // smaller than the old fixed size. The slider scales BOTH
    // terms of the text value by the same factor, so the width
    // growth is preserved at every size; the bar is then
    // derived from the scaled text, calc(<text> * LINE_HEIGHT
    // + 6px), so the padding around the line stays constant at
    // every size. (Until Dec 7, 2026 the bar was its own max() at
    // exactly twice the text, a 2:1 proportion; Bruce found
    // the empty band of background above and below the line
    // too tall, so the bar now hugs the text instead.) 100 is
    // the default and reproduces the base definition exactly.
    var SIZE_MIN = 50;
    var SIZE_MAX = 200;
    var SIZE_DEFAULT = 100;
    var FONT_PX = 24, FONT_VW = 3.4;
    // The text's line-height, as a multiple of the font size.
    // It must be at least the glyph-box ratio (ascent +
    // descent, in em) of every font in singer.html's stack
    // (Arial/Liberation 1.12, DejaVu 1.16, SF 1.19), or the
    // glyph box overflows the line box and the bar clips it
    // (see the note above). singer.html's --ticker-line-height
    // and the #tickerText line-height carry this same value;
    // tests cross-check all three against each other.
    var LINE_HEIGHT = 1.2;
    // The bar's total padding around the text line: 3 px above
    // and 3 px below, constant at every slider size. The line
    // is LINE_HEIGHT x the font size tall (the span's
    // line-height in singer.html), and the flex-centered bar
    // (align-items: center) splits the 6 px evenly around it.
    var BAR_PAD_PX = 6;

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
    // sizeVars(150) -> { barHeight: 'calc(max(36px, 5.1vw) * 1.2 + 6px)',
    // fontSize: 'max(36px, 5.1vw)' }. The bar is the font value
    // scaled by LINE_HEIGHT (the line the browser actually
    // renders) plus the pad constant. Numbers are rounded to two
    // decimals so float noise (3.4 * 1.05) never leaks into the CSS.
    function sizeVars(value) {
        var f = clampSize(value) / 100;
        var fmt = function (n) { return String(Math.round(n * 100) / 100); };
        var fontSize = 'max(' + fmt(FONT_PX * f) + 'px, ' + fmt(FONT_VW * f) + 'vw)';
        return {
            barHeight: 'calc(' + fontSize + ' * ' + LINE_HEIGHT + ' + ' + BAR_PAD_PX + 'px)',
            fontSize: fontSize
        };
    }

    // --- ticker speed (the speed slider in the player settings) --
    // The scroll pace is a percentage of the base pace singer.js
    // has always used: the strip's duration is its character
    // length over CHARS_PER_SECOND, with a MIN_SECONDS floor so a
    // very short strip still takes a readable while to cross.
    // The duration scales INVERSELY with the percentage: 70%
    // stretches the base duration by 1/0.7 (slower), 150%
    // compresses it to 1/1.5 (faster). Bruce, Dec 8, 2026: the
    // base pace is too fast, so the default is 70, deliberately
    // slower than the pace the singer display has today; a venue
    // with nothing saved runs at 70, not at the old 100. The
    // slider range is 50..150 in the player settings.
    var SPEED_MIN = 50;
    var SPEED_MAX = 150;
    var SPEED_DEFAULT = 70;
    var CHARS_PER_SECOND = 40;
    var MIN_SECONDS = 15;

    // The stored slider value, cleaned, with the same guards as
    // clampSize: null and '' fall back to the default rather than
    // clamping Number(null) = 0 up to the minimum.
    function clampSpeed(value) {
        if (value === null || value === undefined || value === '') return SPEED_DEFAULT;
        var n = Number(value);
        if (!isFinite(n)) return SPEED_DEFAULT;
        return Math.max(SPEED_MIN, Math.min(SPEED_MAX, Math.round(n)));
    }

    // The scroll duration in seconds for a strip of textLength
    // characters at a speed percentage: the base duration (length
    // over CHARS_PER_SECOND, floored at MIN_SECONDS) divided by
    // the speed multiplier, so a lower percentage is a longer,
    // slower scroll. Pure math so it is unit-tested; singer.js
    // feeds it the built strip's length and the venue's setting.
    function scrollSeconds(textLength, speedValue) {
        var len = Number(textLength) || 0;
        var base = Math.max(MIN_SECONDS, Math.round(len / CHARS_PER_SECOND));
        return base / (clampSpeed(speedValue) / 100);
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
        LINE_HEIGHT: LINE_HEIGHT, BAR_PAD_PX: BAR_PAD_PX,
        clampSize: clampSize, sizeVars: sizeVars,
        SPEED_MIN: SPEED_MIN, SPEED_MAX: SPEED_MAX, SPEED_DEFAULT: SPEED_DEFAULT,
        CHARS_PER_SECOND: CHARS_PER_SECOND, MIN_SECONDS: MIN_SECONDS,
        clampSpeed: clampSpeed, scrollSeconds: scrollSeconds,
        COPIES_MAX: COPIES_MAX, copiesForWidth: copiesForWidth
    };
});
