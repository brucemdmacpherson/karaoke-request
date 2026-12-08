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
//
// Eviction protection (Dec 7, 2026): the ring used to be a
// plain newest-300 slice, so any one chatty event class could
// evict everything else. The v3.9.78 live test showed the
// playback stall watcher doing exactly that: hundreds of
// artifact stall lines in a minute pushed the genuine load
// and prefetch history out of the ring before the log was
// even opened. Stall-class entries (the two stall events)
// now have a reserved-share cap of their own: at most
// STALL_MAX of the ring may be stall entries, and when the
// ring overflows, stall entries are evicted before any other
// entry is touched. The stall watcher is also retuned and
// coalesces its reports (lib/stallwatch.js), so this cap is
// the backstop, not the primary defence: a stall flood can
// now only ever spend its own share, never the load history.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeLoadLog = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    var KEY = 'karaokeLoadLog.v1';
    var MAX = 300;
    var STALL_MAX = 100;
    var STALL_EVENTS = { 'playback stall': true, 'playback header stall': true };
    var sessionStart = null;

    function isStallEvent(event) { return !!STALL_EVENTS[event]; }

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
            list = trim(list);
            writeAll(list);
        } catch (e) { /* diagnostics must never break playback */ }
    }

    // Enforce the ring size with the stall-share protection:
    // stall entries beyond STALL_MAX are dropped oldest-first,
    // and a ring still over MAX sheds its oldest stall entries
    // before any load/prefetch/filler entry is evicted. Only
    // when no stall entries remain does the plain oldest-first
    // slice apply.
    function trim(list) {
        var stallCount = 0;
        for (var i = 0; i < list.length; i++) if (isStallEvent(list[i].event)) stallCount++;
        var out = list.filter(function (e) {
            if (!isStallEvent(e.event)) return true;
            if (stallCount > STALL_MAX) { stallCount--; return false; }
            return true;
        });
        while (out.length > MAX) {
            var idx = -1;
            for (var j = 0; j < out.length; j++) {
                if (isStallEvent(out[j].event)) { idx = j; break; }
            }
            if (idx === -1) break;
            out.splice(idx, 1);
        }
        if (out.length > MAX) out = out.slice(out.length - MAX);
        return out;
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

    return {
        log: log, entries: entries, clear: clear, format: format,
        KEY: KEY, MAX: MAX, STALL_MAX: STALL_MAX, isStallEvent: isStallEvent
    };
});
