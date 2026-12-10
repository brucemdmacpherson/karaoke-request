// Sync Editor model layer (Creator rebuild step 5).
//
// Pure, dependency-free logic for the editor that corrects a
// job's draft word timings (the lib/creator.js word model:
// lines of words { text, start, end }, enhanced LRC as its file
// form). Everything the editor page does to a session lives
// here as a plain function or on the EditHistory class, so the
// page (public/editor.js, which loads this file as a browser
// script) and the tests drive exactly the same code. UMD, like
// lib/creator.js: the service requires it, the browser takes
// root.CreatorEditor.
//
// What lives here: session normalization, shift-all, per-line
// edits (split / set start / edit text / reset / delete / add),
// undo/redo history, restore-from-draft, duet singer tags and
// their CDG colour pairs (the renderer itself lands with
// packaging in a later step; the pair selection is the model
// decision the renderer will consume), count-in ("-") line
// windows and marker times, waveform peak reduction, and the
// block list the waveform + minimap draw.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.CreatorEditor = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    function roundCentis(t) { return Math.round((Number(t) || 0) * 100) / 100; }

    function cloneSession(session) {
        return JSON.parse(JSON.stringify(session || { lines: [] }));
    }

    // --- Singer tags (duet) ------------------------------------
    // A line may carry singer: 'singer1' | 'singer2' | 'both'.
    // Untagged means Both/default (spec, Dec 9 2026). Alignment
    // ignores the tag; the renderer draws each singer's lines in
    // its own colour pair.
    var SINGER_TAGS = ['singer1', 'singer2', 'both'];

    function normalizeSingerTag(tag) {
        return SINGER_TAGS.indexOf(tag) >= 0 ? tag : 'both';
    }

    function singerTagOf(line) {
        return normalizeSingerTag(line && line.singer);
    }

    function setSingerTag(session, lineIdx, tag) {
        var line = session && session.lines[lineIdx];
        if (!line) return null;
        line.singer = normalizeSingerTag(tag);
        return line.singer;
    }

    // CDG colour pairs per singer (spec: "each singer's lines in
    // its own colour pair (unswept/swept) within the CDG
    // palette"). The palette indices are slots in the 16-colour
    // CDG palette the package renderer will build; the hex
    // values are the same colours for the editor preview, so
    // what Bruce sees while editing is what the .cdg draws.
    // Both/default keeps the standard pair (white -> yellow).
    var SINGER_COLOUR_PAIRS = {
        both: { unswept: '#f8fafc', swept: '#facc15', paletteUnswept: 7, paletteSwept: 10 },
        singer1: { unswept: '#bfdbfe', swept: '#3b82f6', paletteUnswept: 4, paletteSwept: 12 },
        singer2: { unswept: '#fbcfe8', swept: '#ec4899', paletteUnswept: 5, paletteSwept: 13 }
    };

    function colourPairForTag(tag) {
        return SINGER_COLOUR_PAIRS[normalizeSingerTag(tag)];
    }

    function colourPairForLine(line) {
        return colourPairForTag(singerTagOf(line));
    }

    // --- Count-in lines ------------------------------------------
    // A lyric line of only dashes ("- - - -") is a count-in line
    // (spec, Dec 9 2026): excluded from alignment upstream, and
    // rendered as markers lighting in sequence across its
    // window. Each "-" token is one marker.
    function isCountInLine(text) {
        var s = String(text || '');
        return s.indexOf('-') >= 0 && /^[\s-]*$/.test(s);
    }

    function dashCount(line) {
        if (!line) return 0;
        if (Array.isArray(line.words) && line.words.length) return line.words.length;
        return String(line.text || '').split(/\s+/).filter(function (w) { return w === '-'; }).length;
    }

    // --- Session shape -------------------------------------------
    // Bring any stored session (draft, timings, an older save)
    // into the editor's shape: every line has text, a normalized
    // singer tag, and words with numeric-or-null start/end.
    function normalizeSession(session) {
        var out = { lines: [] };
        var lines = (session && Array.isArray(session.lines)) ? session.lines : [];
        out.lines = lines.map(function (line) {
            var text = String((line && line.text) || '');
            var words = (line && Array.isArray(line.words) ? line.words : [])
                .map(function (w) {
                    return {
                        text: String((w && w.text) || ''),
                        start: w && typeof w.start === 'number' && isFinite(w.start) ? roundCentis(w.start) : null,
                        end: w && typeof w.end === 'number' && isFinite(w.end) ? roundCentis(w.end) : null
                    };
                });
            if (!words.length && text) {
                words = text.split(/\s+/).filter(Boolean).map(function (w) { return { text: w, start: null, end: null }; });
            }
            return { text: text || words.map(function (w) { return w.text; }).join(' '), singer: singerTagOf(line), words: words };
        });
        return out;
    }

    // Line timing derived from its words (same rule as
    // Creator.wordLineTiming): first timed word's start, last
    // timed word's end (or its start). Null when untimed.
    function lineTiming(session, lineIdx) {
        var line = session && session.lines[lineIdx];
        if (!line) return null;
        var start = null, end = null;
        line.words.forEach(function (word) {
            if (word.start !== null && word.start !== undefined) {
                if (start === null) start = word.start;
                end = word.end !== null && word.end !== undefined ? word.end : word.start;
            }
        });
        return start === null ? null : { start: start, end: end };
    }

    // --- Count-in windows ------------------------------------------
    // Default window (spec): the line ends where the next sung
    // (timed, non-count-in) line begins, and each dash takes an
    // equal share. The window start is the count-in line's own
    // start when it has one, else the previous timed line's end,
    // else one second per dash back from the end. Returns null
    // when no end can be determined (no later timed line and no
    // song duration to fall back on).
    function countInWindow(session, lineIdx, durationSec) {
        var line = session && session.lines[lineIdx];
        if (!line || !isCountInLine(line.text)) return null;
        var dashes = Math.max(1, dashCount(line));
        var own = lineTiming(session, lineIdx);
        var end = null;
        for (var i = lineIdx + 1; i < session.lines.length; i++) {
            if (isCountInLine(session.lines[i].text)) continue;
            var t = lineTiming(session, i);
            if (t) { end = t.start; break; }
        }
        if (end === null && own) end = own.end;
        if (end === null && typeof durationSec === 'number' && durationSec > 0) end = durationSec;
        if (end === null) return null;
        var start = null;
        if (own) start = own.start;
        if (start === null) {
            for (var j = lineIdx - 1; j >= 0; j--) {
                var p = lineTiming(session, j);
                if (p) { start = p.end; break; }
            }
        }
        if (start === null || start >= end) start = Math.max(0, end - dashes);
        return { start: roundCentis(start), end: roundCentis(end) };
    }

    // The marker light times for a count-in line: dash k lights
    // at start + k * (window / dashes).
    function countInMarkers(session, lineIdx, durationSec) {
        var win = countInWindow(session, lineIdx, durationSec);
        if (!win) return [];
        var line = session.lines[lineIdx];
        var dashes = Math.max(1, dashCount(line));
        var out = [];
        for (var k = 0; k < dashes; k++) {
            out.push({ index: k, at: roundCentis(win.start + (win.end - win.start) * (k / dashes)) });
        }
        return out;
    }

    // Stamp an untimed count-in line with its default window:
    // each dash word gets its equal share as start/end. Timed
    // count-in lines are left alone (the editor owns them).
    function applyCountInDefaults(session, durationSec) {
        var changed = 0;
        session.lines.forEach(function (line, li) {
            if (!isCountInLine(line.text)) return;
            if (lineTiming(session, li)) return;
            var win = countInWindow(session, li, durationSec);
            if (!win || !line.words.length) return;
            var share = (win.end - win.start) / line.words.length;
            line.words.forEach(function (word, wi) {
                word.start = roundCentis(win.start + share * wi);
                word.end = roundCentis(win.start + share * (wi + 1));
            });
            changed++;
        });
        return changed;
    }

    // --- Timing edits ----------------------------------------------
    // Shift EVERY timing in the song by deltaSec (the Shift All
    // control: -100ms / +100ms buttons, finer by typing). Times
    // clamp at 0; untimed words stay untimed. Returns how many
    // stamps moved.
    function shiftAllTimings(session, deltaSec) {
        var d = Number(deltaSec) || 0;
        var moved = 0;
        (session.lines || []).forEach(function (line) {
            line.words.forEach(function (word) {
                if (word.start !== null && word.start !== undefined) { word.start = roundCentis(Math.max(0, word.start + d)); moved++; }
                if (word.end !== null && word.end !== undefined) { word.end = roundCentis(Math.max(0, word.end + d)); moved++; }
            });
        });
        return moved;
    }

    function clearLineTimings(session, lineIdx) {
        var line = session && session.lines[lineIdx];
        if (!line) return false;
        line.words.forEach(function (word) { word.start = null; word.end = null; });
        return true;
    }

    // Clear timings from line `fromLine` to the end of the song
    // (Reset All passes 0; Reset From Current passes the
    // selected/current line).
    function clearTimings(session, fromLine) {
        var from = Math.max(0, fromLine | 0);
        var cleared = 0;
        (session.lines || []).forEach(function (line, li) {
            if (li < from) return;
            line.words.forEach(function (word) {
                if (word.start !== null || word.end !== null) cleared++;
                word.start = null; word.end = null;
            });
        });
        return cleared;
    }

    // Copy one line's word timings from the draft, positionally
    // (word i takes draft word i's start/end). Lines/words the
    // draft does not have are cleared, never invented.
    function restoreLineFromDraft(session, draft, lineIdx) {
        var line = session && session.lines[lineIdx];
        var dLine = draft && draft.lines[lineIdx];
        if (!line) return false;
        line.words.forEach(function (word, wi) {
            var dw = dLine && dLine.words[wi];
            word.start = dw && dw.start !== undefined ? dw.start : null;
            word.end = dw && dw.end !== undefined ? dw.end : null;
        });
        return true;
    }

    // Restore AI Sync / Restore Extracted Sync: every timing
    // returns to the stored draft (from line `fromLine`, default
    // the whole song; Reset From Current's restore flavour).
    // Text and singer tags are the editor's, only timings move.
    function restoreFromDraft(session, draft, fromLine) {
        var from = Math.max(0, (fromLine || 0) | 0);
        for (var li = from; li < session.lines.length; li++) restoreLineFromDraft(session, draft, li);
        return session;
    }

    // A line whose end is missing or sits on top of its start
    // is a sliver no editor can grab (Bruce, Dec 9, 2026: a
    // manually timed line "is just a little chunk"). When a
    // start is set on such a line, give it a birth span: it
    // ends where the next timed line begins, or this many
    // seconds later when nothing follows. A line that already
    // has a real end keeps it — deliberate short lines are
    // never stomped.
    var SLIVER_SEC = 0.05;
    var MIN_LINE_SPAN_SEC = 2;
    function ensureLineSpan(session, lineIdx) {
        var line = session && session.lines[lineIdx];
        if (!line) return;
        var timing = lineTiming(session, lineIdx);
        if (!timing) return;
        if (timing.end !== null && timing.end - timing.start > SLIVER_SEC) return;
        var end = null;
        for (var i = lineIdx + 1; i < session.lines.length; i++) {
            var nt = lineTiming(session, i);
            if (nt && nt.start > timing.start) { end = nt.start; break; }
        }
        if (end === null) end = timing.start + MIN_LINE_SPAN_SEC;
        var last = null;
        line.words.forEach(function (word) {
            if (word.start !== null && word.start !== undefined) last = word;
        });
        if (!last) return;
        if (end <= last.start) end = last.start + MIN_LINE_SPAN_SEC;
        last.end = roundCentis(end);
    }

    // Move a whole line so its first timed word starts at tSec:
    // every word on the line shifts by the same delta. An
    // untimed line gets its first word stamped at tSec. Either
    // way the line is left with a grabbable span (see
    // ensureLineSpan).
    function setLineStart(session, lineIdx, tSec) {
        var line = session && session.lines[lineIdx];
        if (!line || !line.words.length) return null;
        var t = roundCentis(Math.max(0, Number(tSec) || 0));
        var timing = lineTiming(session, lineIdx);
        if (!timing) {
            line.words[0].start = t;
            ensureLineSpan(session, lineIdx);
            return t;
        }
        var delta = t - timing.start;
        line.words.forEach(function (word) {
            if (word.start !== null) word.start = roundCentis(Math.max(0, word.start + delta));
            if (word.end !== null) word.end = roundCentis(Math.max(0, word.end + delta));
        });
        ensureLineSpan(session, lineIdx);
        return t;
    }

    // Split a line at word index atWord (the second half starts
    // at that word): two lines, timings and the singer tag carry
    // over. Returns the new line's index, or -1 when the split
    // point is not inside the line.
    function splitLine(session, lineIdx, atWord) {
        var line = session && session.lines[lineIdx];
        if (!line) return -1;
        var at = (atWord === undefined || atWord === null) ? Math.ceil(line.words.length / 2) : atWord | 0;
        if (at <= 0 || at >= line.words.length) return -1;
        var second = {
            text: line.words.slice(at).map(function (w) { return w.text; }).join(' '),
            singer: singerTagOf(line),
            words: line.words.slice(at)
        };
        line.words = line.words.slice(0, at);
        line.text = line.words.map(function (w) { return w.text; }).join(' ');
        session.lines.splice(lineIdx + 1, 0, second);
        return lineIdx + 1;
    }

    // Replace a line's text: words rebuild from the new text,
    // keeping timings positionally (word i keeps word i's
    // start/end) so a typo fix does not lose the sync.
    function editLineText(session, lineIdx, text) {
        var line = session && session.lines[lineIdx];
        if (!line) return false;
        var old = line.words;
        var pieces = String(text || '').split(/\s+/).filter(Boolean);
        line.words = pieces.map(function (piece, i) {
            var prev = old[i];
            return { text: piece, start: prev ? prev.start : null, end: prev ? prev.end : null };
        });
        line.text = pieces.join(' ');
        return true;
    }

    function deleteLine(session, lineIdx) {
        if (!session || !session.lines[lineIdx]) return false;
        session.lines.splice(lineIdx, 1);
        return true;
    }

    // Insert a new (untimed) line below lineIdx, inheriting its
    // singer tag. Returns the new line's index.
    function addLineBelow(session, lineIdx, text) {
        if (!session || !session.lines[lineIdx]) return -1;
        var line = {
            text: String(text || ''),
            singer: singerTagOf(session.lines[lineIdx]),
            words: String(text || '').split(/\s+/).filter(Boolean).map(function (w) { return { text: w, start: null, end: null }; })
        };
        session.lines.splice(lineIdx + 1, 0, line);
        return lineIdx + 1;
    }

    // --- Waveform --------------------------------------------------
    // Reduce mono float samples to per-bucket { min, max } peaks
    // for the waveform and minimap. Pure: the server feeds it
    // ffmpeg-decoded PCM, the tests feed it arrays.
    function peaksFromSamples(samples, bucketCount) {
        var n = samples ? samples.length : 0;
        var buckets = Math.max(1, bucketCount | 0);
        var out = [];
        if (!n) {
            for (var i = 0; i < buckets; i++) out.push({ min: 0, max: 0 });
            return out;
        }
        var per = n / buckets;
        for (var b = 0; b < buckets; b++) {
            var lo = Math.floor(b * per), hi = Math.max(lo + 1, Math.floor((b + 1) * per));
            var min = Infinity, max = -Infinity;
            for (var s = lo; s < hi && s < n; s++) {
                var v = samples[s];
                if (v < min) min = v;
                if (v > max) max = v;
            }
            if (!isFinite(min)) { min = 0; max = 0; }
            out.push({ min: Math.round(min * 1000) / 1000, max: Math.round(max * 1000) / 1000 });
        }
        return out;
    }

    // The block list the waveform (and minimap) draw: one block
    // per timed word in 'words' mode, one per timed line in
    // 'lines' mode. Untimed words/lines produce no block.
    function blocksForSession(session, mode) {
        var blocks = [];
        (session.lines || []).forEach(function (line, li) {
            if (mode === 'lines') {
                var t = lineTiming(session, li);
                if (t) blocks.push({ kind: 'line', line: li, word: -1, text: line.text, start: t.start, end: t.end, singer: singerTagOf(line), countIn: isCountInLine(line.text) });
                return;
            }
            line.words.forEach(function (word, wi) {
                if (word.start === null || word.start === undefined) return;
                blocks.push({
                    kind: 'word', line: li, word: wi, text: word.text,
                    start: word.start, end: word.end !== null && word.end !== undefined ? word.end : word.start,
                    singer: singerTagOf(line), countIn: isCountInLine(line.text)
                });
            });
        });
        return blocks.sort(function (a, b) { return a.start - b.start; });
    }

    // --- Undo / redo -------------------------------------------------
    // Snapshot history for the editor: commit() after every
    // mutation, undo()/redo() return the session to apply (a
    // fresh clone, so the caller can swap it in wholesale) or
    // null when there is nothing to go back/forward to.
    function EditHistory(limit) {
        this.limit = Math.max(1, limit || 100);
        this.present = null;
        this.undoStack = [];
        this.redoStack = [];
    }
    EditHistory.prototype.reset = function (session) {
        this.present = cloneSession(session);
        this.undoStack = [];
        this.redoStack = [];
        return cloneSession(this.present);
    };
    EditHistory.prototype.commit = function (session) {
        if (this.present) {
            this.undoStack.push(this.present);
            if (this.undoStack.length > this.limit) this.undoStack.shift();
        }
        this.present = cloneSession(session);
        this.redoStack = [];
        return cloneSession(this.present);
    };
    EditHistory.prototype.undo = function () {
        if (!this.undoStack.length) return null;
        this.redoStack.push(this.present);
        this.present = this.undoStack.pop();
        return cloneSession(this.present);
    };
    EditHistory.prototype.redo = function () {
        if (!this.redoStack.length) return null;
        this.undoStack.push(this.present);
        this.present = this.redoStack.pop();
        return cloneSession(this.present);
    };
    EditHistory.prototype.canUndo = function () { return this.undoStack.length > 0; };
    EditHistory.prototype.canRedo = function () { return this.redoStack.length > 0; };

    return {
        roundCentis: roundCentis,
        cloneSession: cloneSession,
        normalizeSession: normalizeSession,
        lineTiming: lineTiming,
        SINGER_TAGS: SINGER_TAGS,
        normalizeSingerTag: normalizeSingerTag,
        singerTagOf: singerTagOf,
        setSingerTag: setSingerTag,
        SINGER_COLOUR_PAIRS: SINGER_COLOUR_PAIRS,
        colourPairForTag: colourPairForTag,
        colourPairForLine: colourPairForLine,
        isCountInLine: isCountInLine,
        dashCount: dashCount,
        countInWindow: countInWindow,
        countInMarkers: countInMarkers,
        applyCountInDefaults: applyCountInDefaults,
        shiftAllTimings: shiftAllTimings,
        clearLineTimings: clearLineTimings,
        clearTimings: clearTimings,
        restoreLineFromDraft: restoreLineFromDraft,
        restoreFromDraft: restoreFromDraft,
        setLineStart: setLineStart,
        splitLine: splitLine,
        editLineText: editLineText,
        deleteLine: deleteLine,
        addLineBelow: addLineBelow,
        peaksFromSamples: peaksFromSamples,
        blocksForSession: blocksForSession,
        EditHistory: EditHistory
    };
});
