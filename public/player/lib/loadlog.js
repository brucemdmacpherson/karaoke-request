// Load diagnostics log for the browser player
// (window.KaraokeLoadLog). Plain browser script, no
// dependencies; also loads in Node for tests (module.exports
// when available).
//
// app.js appends one entry per track-load and warm-up stage,
// and one per filler-music event (event names starting with
// "filler ": start requested / started / start skipped /
// stopped / track changed / error, each with its reason):
// { t: wall-clock ISO time, ms: elapsed since this page
// session's first entry, event, detail }. Entries persist in
// localStorage as a ring buffer (newest last, capped), so the
// separate load-diagnostics page (same origin, same browser)
// can display the log of a real load after the fact, and Bruce
// can copy it out and send it. Logging never throws: a full or
// unavailable localStorage just drops entries.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeLoadLog = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    var KEY = 'karaokeLoadLog.v1';
    var MAX = 300;
    var sessionStart = null;

    function store() {
        try {
            if (typeof localStorage !== 'undefined' && localStorage) return localStorage;
        } catch (e) {}
        return null;
    }

    function readAll() {
        var s = store();
        if (!s) return [];
        try {
            var raw = s.getItem(KEY);
            var list = raw ? JSON.parse(raw) : [];
            return Array.isArray(list) ? list : [];
        } catch (e) { return []; }
    }

    function writeAll(list) {
        var s = store();
        if (!s) return;
        try { s.setItem(KEY, JSON.stringify(list)); } catch (e) {}
    }

    function log(event, detail) {
        try {
            var now = Date.now();
            if (sessionStart === null) sessionStart = now;
            var list = readAll();
            list.push({
                t: new Date(now).toISOString(),
                ms: now - sessionStart,
                event: String(event || ''),
                detail: String(detail || '')
            });
            if (list.length > MAX) list = list.slice(list.length - MAX);
            writeAll(list);
        } catch (e) { /* diagnostics must never break playback */ }
    }

    function entries() { return readAll(); }

    function clear() {
        var s = store();
        if (!s) return;
        try { s.removeItem(KEY); } catch (e) {}
        sessionStart = null;
    }

    // One line per entry: wall clock, elapsed, event, detail.
    // This is the text the diagnostics page copies out.
    function format(list) {
        return (list || readAll()).map(function (e) {
            return e.t + '  +' + e.ms + 'ms  ' + e.event +
                (e.detail ? '  ' + e.detail : '');
        }).join('\n');
    }

    return { log: log, entries: entries, clear: clear, format: format, KEY: KEY, MAX: MAX };
});
