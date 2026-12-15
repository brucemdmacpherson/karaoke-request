// LRC synced lyrics: the ONE implementation (Dec 14, 2026
// consolidation, Phase 4). Pure JS, no dependencies. Works in
// the browser (window.Lrc) and in Node (require).
//
// Before this module there were two: the player's line-level
// parser here (millisecond precision, honoured [offset:]) and
// the Creator's word-level build/parse inside
// creator-service/lib/creator.js (centisecond precision — a
// player -> Creator -> player round trip lost the third
// timing digit — and [offset:] skipped). The unified rules:
//
//   - Times are kept at MILLISECOND precision internally
//     (seconds as floats); centiseconds exist only at the
//     output boundary (formatTime / buildEnhanced), because
//     the LRC text format itself is centisecond-based.
//   - ONE offset policy: an [offset:+/-ms] header shifts
//     every time in the file, in both front ends.
//   - parsePlain(text)   -> [{ time, text }] line-level rows
//     (the player's original parseLrc, kept as an alias).
//   - parseEnhanced(text) -> the Creator word model
//     { lines: [{ text, words: [{ text, start, end }] }] }.
//   - buildEnhanced(session, meta) -> enhanced LRC text.
//
// The Creator is a separate service and cannot load this
// file, so the module lives there too
// (creator-service/lib/lrc.js); the two bodies are identical
// and the Phase 4 tests pin both to identical results over
// the fixture set, so they cannot drift silently.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.Lrc = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    // One time-tag parser for both front ends: "m:ss",
    // "m:ss.x", "m:ss.xx", "m:ss.xxx" (the fraction separator
    // may be '.' or ':'). Returns seconds at full precision
    // (milliseconds and beyond — parsing NEVER rounds), or
    // null for a non-tag.
    function parseTimeTag(tag) {
        var m = /^(\d+):(\d{1,2}(?:[.:]\d+)?)$/.exec(String(tag || '').trim());
        if (!m) return null;
        return parseInt(m[1], 10) * 60 + parseFloat(m[2].replace(':', '.'));
    }

    // The output formatter: centiseconds, with the carry
    // handled (59.999 -> 1:00.00). This is the ONLY place
    // precision is dropped, at the text boundary.
    function formatTime(sec) {
        var t = Math.max(0, Number(sec) || 0);
        var min = Math.floor(t / 60);
        var s = t - min * 60;
        var whole = Math.floor(s);
        var cs = Math.round((s - whole) * 100);
        if (cs === 100) { whole += 1; cs = 0; }
        if (whole === 60) { min += 1; whole = 0; }
        function pad(n) { return (n < 10 ? '0' : '') + n; }
        return pad(min) + ':' + pad(whole) + '.' + pad(cs);
    }

    // The [offset:+/-ms] header value in milliseconds
    // (0 when the file carries none). One policy for both
    // front ends: the offset is ADDED to every time.
    function parseOffsetMs(text) {
        var m = /^\[offset:\s*([+-]?\d+)\s*\]/im.exec(String(text || ''));
        return m ? (parseInt(m[1], 10) || 0) : 0;
    }

    // --- Plain LRC (line level) --------------------------------
    var TAG = /\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g;

    function parsePlain(text) {
        var lines = [];
        if (!text) return lines;
        var offset = parseOffsetMs(text) / 1000;
        var rawLines = String(text).split(/\r?\n/);
        for (var i = 0; i < rawLines.length; i++) {
            var line = rawLines[i];
            if (/^\[offset:/i.test(line)) continue;
            if (/^\[(ti|ar|al|by|length|#):/i.test(line)) continue; // metadata, skip
            var tags = [];
            var m;
            TAG.lastIndex = 0;
            while ((m = TAG.exec(line)) !== null) {
                var t = parseTimeTag(m[1] + ':' + m[2] + (m[3] ? '.' + m[3] : ''));
                if (t !== null) tags.push(t);
            }
            if (!tags.length) continue;
            var textPart = line.replace(TAG, '').trim();
            for (var k = 0; k < tags.length; k++) {
                lines.push({ time: tags[k] + offset, text: textPart });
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

    // --- Enhanced LRC (word level) ------------------------------
    // Line timing derived from a line's words: first timed
    // word's start, last timed word's end (or its start).
    // Null when no word is timed.
    function lineTiming(words) {
        var start = null, end = null;
        var list = words || [];
        for (var i = 0; i < list.length; i++) {
            var word = list[i];
            if (word.start !== null && word.start !== undefined) {
                if (start === null) start = word.start;
                end = (word.end !== null && word.end !== undefined) ? word.end : word.start;
            }
        }
        return start === null ? null : { start: start, end: end };
    }

    // Enhanced LRC from the word model. Lines with NO timed
    // word are dropped and counted (an untimed line cannot be
    // shown in sync). Untimed words inside a timed line keep
    // their text without a tag; renderers interpolate.
    function buildEnhanced(session, meta) {
        meta = meta || {};
        var out = [];
        if (meta.artist) out.push('[ar:' + String(meta.artist).replace(/[\[\]]/g, '') + ']');
        if (meta.title) out.push('[ti:' + String(meta.title).replace(/[\[\]]/g, '') + ']');
        out.push('[by:Karaoke Creator]');
        var dropped = 0;
        (session && session.lines || []).forEach(function (line) {
            if (!line.words || !line.words.length) return;
            var timing = lineTiming(line.words);
            if (!timing) { dropped++; return; }
            var parts = [];
            line.words.forEach(function (word) {
                parts.push((word.start !== null ? '<' + formatTime(word.start) + '>' : '') + word.text);
            });
            if (timing.end !== null && timing.end > timing.start) parts.push('<' + formatTime(timing.end) + '>');
            out.push('[' + formatTime(timing.start) + ']' + parts.join(' '));
        });
        return { lrc: out.join('\n') + '\n', dropped: dropped };
    }

    // Parse plain OR enhanced LRC back into the word model.
    // Word ends come from the next word's start or the
    // trailing end tag; a plain line stamps only its first
    // word, like the line-level model did. Times keep
    // millisecond precision, and the [offset:] header shifts
    // every stamp (the unified policy).
    function parseEnhanced(text) {
        var offset = parseOffsetMs(text) / 1000;
        function shifted(tag) {
            var v = parseTimeTag(tag);
            return v === null ? null : v + offset;
        }
        var session = { lines: [] };
        String(text || '').split(/\r?\n/).forEach(function (raw) {
            var line = raw.trim();
            if (!line) return;
            if (/^\[(ar|ti|al|by|offset|re|ve):/i.test(line)) return;
            var lineTag = /^\[(\d+:\d+(?:[.:]\d+)?)\]/.exec(line);
            var rest = lineTag ? line.slice(lineTag[0].length) : line;
            if (!rest.trim() && !lineTag) return;
            var words = [];
            var tokenRe = /<(\d+:\d+(?:[.:]\d+)?)>|([^<>]+)/g;
            var pendingStart = null, lastTag = null, m;
            while ((m = tokenRe.exec(rest)) !== null) {
                if (m[1] !== undefined) { pendingStart = shifted(m[1]); lastTag = pendingStart; continue; }
                m[2].split(/\s+/).filter(Boolean).forEach(function (piece) {
                    words.push({ text: piece, start: pendingStart, end: null });
                    pendingStart = null;
                });
            }
            for (var i = 0; i < words.length; i++) {
                if (words[i].start === null) continue;
                var nextStart = null;
                for (var j = i + 1; j < words.length; j++) if (words[j].start !== null) { nextStart = words[j].start; break; }
                words[i].end = nextStart !== null ? nextStart : (lastTag !== null && lastTag > words[i].start ? lastTag : null);
            }
            if (lineTag && words.length && words[0].start === null) words[0].start = shifted(lineTag[1]);
            session.lines.push({ text: words.map(function (w) { return w.text; }).join(' '), words: words });
        });
        return session;
    }

    return {
        parseTimeTag: parseTimeTag,
        formatTime: formatTime,
        parseOffsetMs: parseOffsetMs,
        parsePlain: parsePlain,
        parseLrc: parsePlain,
        lineAt: lineAt,
        lineTiming: lineTiming,
        buildEnhanced: buildEnhanced,
        parseEnhanced: parseEnhanced
    };
});
