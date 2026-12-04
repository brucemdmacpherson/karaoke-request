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

    return { buildSegment: buildSegment, buildItems: buildItems, buildText: buildText };
});
