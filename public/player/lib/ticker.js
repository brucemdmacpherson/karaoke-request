// Singer-display ticker content. Pure JS, no dependencies.
// Works in the browser (window.Ticker) and in Node (require).
// Builds the scrolling sequence from the ticker settings and the
// next singers in rotation order: the custom text first, then one
// entry per next singer, cycling. When only one source is on, the
// ticker shows just that source.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.Ticker = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    // One next-singer entry, formatted per the settings:
    // 'name' -> singer name only, 'song' -> song only,
    // 'name-song' -> "Singer - Artist - Title".
    function formatEntry(singer, format) {
        var name = singer.singer ? String(singer.singer) : 'Next singer';
        var song = (singer.artist ? singer.artist + ' - ' : '') + (singer.title || '');
        if (format === 'name') return name;
        if (format === 'song') return song || name;
        return song ? name + ' - ' + song : name;
    }

    // Returns the list of ticker items in display order, or [] when
    // the ticker should be hidden. settings: {tickerEnabled,
    // tickerText, tickerIncludeNext, tickerCount, tickerFormat}.
    // nextSingers: [{singer, artist, title}] in rotation order.
    function buildItems(settings, nextSingers) {
        if (!settings || !settings.tickerEnabled) return [];
        var items = [];
        var text = (settings.tickerText || '').trim();
        if (text) items.push({ kind: 'text', text: text });
        if (settings.tickerIncludeNext && nextSingers && nextSingers.length) {
            var count = Math.max(1, Math.min(10, Number(settings.tickerCount) || 3));
            var list = nextSingers.slice(0, count);
            for (var i = 0; i < list.length; i++) {
                items.push({ kind: 'singer', text: formatEntry(list[i], settings.tickerFormat || 'name-song') });
            }
        }
        return items;
    }

    // One scrolling string for the ticker bar, items joined with a
    // separator. Returns '' when there is nothing to show.
    function buildText(settings, nextSingers) {
        var items = buildItems(settings, nextSingers);
        if (!items.length) return '';
        var parts = [];
        for (var i = 0; i < items.length; i++) parts.push(items[i].text);
        return parts.join('   \u2022   ');
    }

    return { formatEntry: formatEntry, buildItems: buildItems, buildText: buildText };
});
