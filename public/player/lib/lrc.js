// LRC synced-lyrics parsing. Pure JS, no dependencies.
// Works in the browser (window.Lrc) and in Node (require).
// Supports [mm:ss.xx] and [mm:ss] tags, multiple tags on one
// line, and the [offset:+/-ms] header (applied to all times).
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.Lrc = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    var TAG = /\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g;

    function parseLrc(text) {
        var lines = [];
        var offset = 0;
        if (!text) return lines;
        var rawLines = String(text).split(/\r?\n/);
        for (var i = 0; i < rawLines.length; i++) {
            var line = rawLines[i];
            var off = line.match(/^\[offset:\s*([+-]?\d+)\s*\]$/i);
            if (off) { offset = parseInt(off[1], 10) || 0; continue; }
            if (/^\[(ti|ar|al|by|length|#):/i.test(line)) continue; // metadata, skip
            var tags = [];
            var m;
            TAG.lastIndex = 0;
            while ((m = TAG.exec(line)) !== null) {
                var min = parseInt(m[1], 10);
                var sec = parseInt(m[2], 10);
                var frac = m[3] ? parseInt((m[3] + '000').slice(0, 3), 10) : 0;
                tags.push(min * 60 + sec + frac / 1000);
            }
            if (!tags.length) continue;
            var textPart = line.replace(TAG, '').trim();
            for (var t = 0; t < tags.length; t++) {
                lines.push({ time: tags[t] + offset / 1000, text: textPart });
            }
        }
        lines.sort(function (a, b) { return a.time - b.time; });
        return lines;
    }

    // Index of the line playing at time t (seconds), or -1 when no
    // line has started yet. Returns {index, line, next}.
    function lineAt(lines, t) {
        if (!lines || !lines.length) return { index: -1, line: null, next: null };
        var idx = -1;
        for (var i = 0; i < lines.length; i++) {
            if (lines[i].time <= t) idx = i;
            else break;
        }
        return {
            index: idx,
            line: idx >= 0 ? lines[idx] : null,
            next: idx + 1 < lines.length ? lines[idx + 1] : null
        };
    }

    return { parseLrc: parseLrc, lineAt: lineAt };
});
