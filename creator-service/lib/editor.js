// Sync Editor model layer (Creator rebuild step 5).
//
// Pure logic for the editor that corrects a
// job's draft word timings (the lib/creator.js word model:
// lines of words { text, start, end }, enhanced LRC as its file
// form). Everything the editor page does to a session lives
// here as a plain function or on the EditHistory class, so the
// page (public/editor.js, which loads this file as a browser
// script) and the tests drive exactly the same code. UMD, like
// lib/creator.js: the service requires it, the browser takes
// root.CreatorEditor. Its one shared helper, roundCentis, is
// lib/creator.js's own — the two modules each carried a copy
// until the Dec 14, 2026 consolidation, so the factory takes
// the Creator module as its dependency (the editor page loads
// creator-lib.js before editor-lib.js).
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
    if (typeof module !== 'undefined' && module.exports) module.exports = factory(require('./creator.js'));
    else root.CreatorEditor = factory(root.KaraokeCreator);
})(typeof self !== 'undefined' ? self : this, function (Creator) {
    'use strict';

    var roundCentis = Creator.roundCentis;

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

    // --- Page breaks (v0.8.35) ---------------------------------
    // Bruce places page breaks by hand in the Sync Editor:
    // a break BEFORE a line (line.pageBreak) makes the
    // compiled CDG start a new page at that line however
    // much room the current page has left; a break AFTER a
    // line (line.pageBreakAfter) is the same gap seen from
    // the line above, and is how the editor's Break below
    // on the last line is stored (there is no next line to
    // carry the before-flag). planPages honours both. The
    // flags are presentation only: they never touch a word
    // or line timing.
    function setPageBreak(session, lineIdx, on) {
        var line = session && session.lines[lineIdx];
        if (!line) return false;
        if (on) line.pageBreak = true; else delete line.pageBreak;
        return true;
    }

    function setPageBreakAfter(session, lineIdx, on) {
        var line = session && session.lines[lineIdx];
        if (!line) return false;
        if (on) line.pageBreakAfter = true; else delete line.pageBreakAfter;
        return true;
    }

    // Is there a page break in the gap above lines[i]?
    // Either side of the gap can carry it.
    function pageBreakBefore(lines, i) {
        if (!Array.isArray(lines) || !lines[i]) return false;
        return !!lines[i].pageBreak || !!(i > 0 && lines[i - 1] && lines[i - 1].pageBreakAfter);
    }

    // --- Auto-seeded page breaks (v0.8.36) -------------------
    // The other half of Bruce's v0.8.35 ask: the page breaks
    // should be "added in the sync editor automatically".
    // v0.8.35 shipped the hand controls only, so the breaks
    // pagination places on its own stayed invisible in the
    // editor — he opened it and found none there ("the auto
    // placed page breaks were not included upon first open
    // of sync editor"). seedPageBreaks closes that: called
    // once from the editor's load path, with the compiler's
    // own planner wired in by the caller, it materialises
    // every page start the planner produces as a pageBreak
    // flag on the session line that heads the page — the
    // same marker the Break above button writes, so the
    // seeded breaks show as the same dividers and move and
    // remove with the same controls.
    //
    // Once per job: the pass sets session.breaksSeeded,
    // which normalizeSession preserves, so the flag rides
    // every save. A job saved under v0.8.35 (manual breaks,
    // no flag) seeds once on its next open, honouring the
    // breaks already there; a job whose breaks Bruce has
    // since deleted by hand never grows them back.
    //
    // The seeded flags land exactly where planPages already
    // broke on capacity or on a manual break, so a seeded
    // session paginates page for page as it did unseeded,
    // and — the flags being presentation only — no word or
    // line timing moves. Seeding lives here and in the
    // editor's load path only: the compiler never calls it,
    // so a headless build of a job that was never opened in
    // the editor behaves exactly as v0.8.35.
    //
    // Which session lines reach the planner: one render
    // line per count-in line, and one per sung line with at
    // least one timed word — cdgrender.sessionToRenderLines'
    // inclusion rule, walked here so a planned page can be
    // traced back to the session line that heads it.
    function sessionLineRenders(line) {
        if (!line) return false;
        if (isCountInLine(line.text)) return true;
        var words = Array.isArray(line.words) ? line.words : [];
        return words.some(function (w) { return w && w.text !== undefined && typeof w.start === 'number'; });
    }

    // planner: { sessionToRenderLines, planPages,
    // rasterizeWord, spacePx, durationSec } — the compiler's
    // own pieces, supplied by the caller (the editor page
    // wires cdgrender and the package rasterizer the build
    // uses; the tests wire the node modules). Returns true
    // when the seeding pass ran — the flag is set whether
    // or not any break was needed — and false when the
    // session was already seeded, no planner was supplied,
    // or the planner's render lines cannot be traced back
    // to session lines (in which case nothing is written:
    // a partial seed would put breaks in the wrong gaps).
    function seedPageBreaks(session, planner) {
        if (!session || !Array.isArray(session.lines)) return false;
        if (session.breaksSeeded) return false;
        if (!planner || typeof planner.sessionToRenderLines !== 'function' || typeof planner.planPages !== 'function') return false;
        var renderLines = planner.sessionToRenderLines(session, planner.durationSec);
        var renderSessionIdx = [];
        session.lines.forEach(function (line, i) { if (sessionLineRenders(line)) renderSessionIdx.push(i); });
        if (!Array.isArray(renderLines) || renderSessionIdx.length !== renderLines.length) return false;
        var pages = planner.planPages(renderLines, planner.rasterizeWord, planner.spacePx);
        var starts = [];
        pages.forEach(function (page, pi) {
            if (pi === 0 || !page || !page.lines.length) return; // the first page's head is not a break
            var ri = renderLines.indexOf(page.lines[0]);
            if (ri < 0 || ri >= renderSessionIdx.length) return;
            starts.push(renderSessionIdx[ri]);
        });
        starts.forEach(function (si) {
            // A gap that already carries a break, on either
            // side, is already materialised: leave the
            // existing marker exactly where it sits.
            if (!pageBreakBefore(session.lines, si)) session.lines[si].pageBreak = true;
        });
        session.breaksSeeded = true;
        return true;
    }

    // CDG colour pairs per singer (spec: "each singer's lines in
    // its own colour pair (unswept/swept) within the CDG
    // palette"). The palette indices are slots in the 16-colour
    // CDG palette the package renderer will build; the hex
    // values are the same colours for the editor preview, so
    // what Bruce sees while editing is what the .cdg draws.
    // Both/default keeps the standard pair (white -> orange
    // #ff7700, the v0.8.32 default package style).
    var SINGER_COLOUR_PAIRS = {
        both: { unswept: '#ffffff', swept: '#ff7700', paletteUnswept: 7, paletteSwept: 10 },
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
    // window. One pip per "-" CHARACTER (Bruce's rule, Dec 9
    // 2026: "make 1 pip equal to '-' not '----'"): "-" is one
    // marker, "----" is four, "---- ----" is eight, however the
    // dashes are grouped into words.
    function isCountInLine(text) {
        var s = String(text || '');
        return s.indexOf('-') >= 0 && /^[\s-]*$/.test(s);
    }

    function countDashChars(s) {
        return String(s || '').split('-').length - 1;
    }

    function dashCount(line) {
        if (!line) return 0;
        var fromText = countDashChars(line.text);
        if (fromText > 0) return fromText;
        if (Array.isArray(line.words) && line.words.length) {
            return line.words.reduce(function (sum, w) { return sum + countDashChars(w && w.text); }, 0);
        }
        return 0;
    }

    // --- Session shape -------------------------------------------
    // Bring any stored session (draft, timings, an older save)
    // into the editor's shape: every line has text, a normalized
    // singer tag, and words with numeric-or-null start/end.
    // Lyric text rides ALL CAPS by default (Bruce, Dec 9,
    // 2026; Creator.uppercaseLyrics in lib/creator.js is the
    // same one-liner at the lyrics intakes). Every session
    // build passes line and word text through here, so a
    // session entering from any path — a draft built from
    // job.lyrics, an editor save with hand-edited lines —
    // keeps the convention. Unicode-aware; non-letters are
    // untouched, so count-in dash lines are unaffected.
    function capsText(s) {
        return String(s || '').toUpperCase();
    }

    function normalizeSession(session) {
        var out = { lines: [] };
        // Auto-seeded page breaks (v0.8.36): breaksSeeded
        // is the session-level marker that the editor's
        // first-open seeding pass has run for this job. It
        // rides here, beside the line-level break flags
        // below, or a save/load round trip would drop it
        // and the next open would seed all over again —
        // resurrecting breaks Bruce deleted by hand.
        if (session && session.breaksSeeded) out.breaksSeeded = true;
        var lines = (session && Array.isArray(session.lines)) ? session.lines : [];
        out.lines = lines.map(function (line) {
            var text = capsText((line && line.text) || '');
            var words = (line && Array.isArray(line.words) ? line.words : [])
                .map(function (w) {
                    return {
                        text: capsText((w && w.text) || ''),
                        start: w && typeof w.start === 'number' && isFinite(w.start) ? roundCentis(w.start) : null,
                        end: w && typeof w.end === 'number' && isFinite(w.end) ? roundCentis(w.end) : null
                    };
                });
            if (!words.length && text) {
                words = text.split(/\s+/).filter(Boolean).map(function (w) { return { text: w, start: null, end: null }; });
            }
            var outLine = { text: text || words.map(function (w) { return w.text; }).join(' '), singer: singerTagOf(line), words: words };
            // Page breaks (v0.8.35): a line may carry
            // pageBreak (the compiled CDG starts a new page
            // at this line) or pageBreakAfter (the break
            // falls after this line; set by the editor's
            // Break below on the last line). Every session
            // path — load, save, package — passes through
            // here, so the flags ride along explicitly or
            // they would be silently dropped.
            if (line && line.pageBreak) outLine.pageBreak = true;
            if (line && line.pageBreakAfter) outLine.pageBreakAfter = true;
            return outLine;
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

    // Default timings for a lyrics-first session (v0.8.1):
    // when the editor opens on lyrics that have never been
    // synced, the lines arrive already spread across the track
    // — the duration divided equally by the number of lines
    // that carry words (blank spacing lines take no slice),
    // each line's words sharing its slice evenly — so the
    // preview sweeps from the first play and every block
    // starts somewhere sensible to grab (Bruce: "default
    // timing should equally space out the lyrics across the
    // song... divided equally against the total track
    // length"). Starting points for editing, nothing more:
    // Save persists them like any timing, and an Align/Extract
    // run still overwrites the session wholesale. Count-in
    // lines take their slice like any other line; their pips
    // divide the window by dash count as usual. Lines that
    // already carry a timed word are left alone, and without
    // a usable duration the session stays untimed rather
    // than failing.
    function applyDefaultTimings(session, durationSec) {
        var dur = Number(durationSec);
        if (!session || !Array.isArray(session.lines) || !isFinite(dur) || dur <= 0) return session;
        var targets = session.lines.filter(function (line) {
            return line.words && line.words.length && line.words.every(function (w) { return w.start === null || w.start === undefined; });
        });
        if (!targets.length) return session;
        var slice = dur / targets.length;
        targets.forEach(function (line, i) {
            var start = i * slice;
            var share = slice / line.words.length;
            line.words.forEach(function (word, wi) {
                word.start = roundCentis(start + share * wi);
                word.end = roundCentis(start + share * (wi + 1));
            });
        });
        return session;
    }

    // Stamp ONE count-in line's words across a window: the
    // window is shared out by dash CHARACTER, so a word of
    // "----" covers four pips' worth of the window and the
    // stamped shares line up with the markers countInMarkers
    // lights. (Words with no dash in them — impossible on a
    // normalized count-in line, whose text is only dashes —
    // fall back to an equal per-word share.) Every word is
    // stamped and the shares chain: each word's end is the
    // next word's start, and the last word's end is the
    // window end. Returns false when there is nothing to
    // stamp (no words, or a window with no room).
    function stampCountInLine(session, li, win) {
        var line = session && session.lines[li];
        if (!line || !win || !line.words.length) return false;
        var span = win.end - win.start;
        if (!(span > 0)) return false;
        var perWord = line.words.map(function (w) { return countDashChars(w && w.text); });
        var total = perWord.reduce(function (a, b) { return a + b; }, 0);
        if (total <= 0 || total !== dashCount(line)) {
            var share = span / line.words.length;
            line.words.forEach(function (word, wi) {
                word.start = roundCentis(win.start + share * wi);
                word.end = roundCentis(win.start + share * (wi + 1));
            });
        } else {
            var before = 0;
            line.words.forEach(function (word, wi) {
                word.start = roundCentis(win.start + span * (before / total));
                before += perWord[wi];
                word.end = roundCentis(win.start + span * (before / total));
            });
        }
        return true;
    }

    // Stamp an untimed count-in line with its default window.
    // Timed count-in lines are left alone (the editor owns
    // them).
    function applyCountInDefaults(session, durationSec) {
        var changed = 0;
        session.lines.forEach(function (line, li) {
            if (!isCountInLine(line.text)) return;
            if (lineTiming(session, li)) return;
            var win = countInWindow(session, li, durationSec);
            if (win && stampCountInLine(session, li, win)) changed++;
        });
        return changed;
    }

    // Re-stamp a count-in line's pips evenly across the gap
    // the line sits in, whatever state they are in now
    // (Bruce, Dec 15, 2026: a hand-added count-in line came
    // out with five unevenly timed pips and the rest untimed,
    // its wide, overlapping and zero-width blocks nearly
    // impossible to grab and fix one by one). The window is
    // the previous timed line's end (or 0) to the next timed
    // sung line's start, with the song duration as the outer
    // bound. Returns true when the line was re-stamped.
    function spaceCountInEvenly(session, lineIdx, durationSec) {
        var line = session && session.lines[lineIdx];
        if (!line || !isCountInLine(line.text)) return false;
        var start = 0;
        for (var j = lineIdx - 1; j >= 0; j--) {
            var p = lineTiming(session, j);
            if (p) { start = p.end; break; }
        }
        var end = null;
        for (var i = lineIdx + 1; i < session.lines.length; i++) {
            if (isCountInLine(session.lines[i].text)) continue;
            var t = lineTiming(session, i);
            if (t) { end = t.start; break; }
        }
        if (end === null) {
            var own = lineTiming(session, lineIdx);
            if (own) end = own.end;
        }
        if (end === null && typeof durationSec === 'number' && durationSec > 0) end = durationSec;
        if (end === null) return false;
        if (typeof durationSec === 'number' && durationSec > 0 && end > durationSec) end = durationSec;
        if (start >= end) start = Math.max(0, end - Math.max(1, dashCount(line)));
        return stampCountInLine(session, lineIdx, { start: roundCentis(start), end: roundCentis(end) });
    }

    // Move ONE pip of a count-in line: its start goes to
    // newStart, clamped between the nearest timed neighbours'
    // starts (the line's ends are the outer clamps: 0 and the
    // song duration). The chain is maintained — the previous
    // timed word's end follows the moved start, and the moved
    // word's end stays on the next timed word's start.
    // Returns the new start, or null when the move does not
    // apply (not a count-in line, or the word is untimed).
    function moveCountInPip(session, lineIdx, wordIdx, newStart, durationSec) {
        var line = session && session.lines[lineIdx];
        if (!line || !isCountInLine(line.text)) return null;
        var word = line.words[wordIdx];
        if (!word || word.start === null || word.start === undefined) return null;
        var t = Number(newStart);
        if (!isFinite(t)) return null;
        var lo = 0, hi = null, prevIdx = -1, nextIdx = -1;
        for (var i = wordIdx - 1; i >= 0; i--) {
            if (line.words[i].start !== null && line.words[i].start !== undefined) { lo = line.words[i].start; prevIdx = i; break; }
        }
        for (var j = wordIdx + 1; j < line.words.length; j++) {
            if (line.words[j].start !== null && line.words[j].start !== undefined) { hi = line.words[j].start; nextIdx = j; break; }
        }
        if (hi === null && typeof durationSec === 'number' && durationSec > 0) hi = durationSec;
        var clamped = Math.max(lo, t);
        if (hi !== null) clamped = Math.min(hi, clamped);
        clamped = roundCentis(clamped);
        word.start = clamped;
        if (prevIdx >= 0) line.words[prevIdx].end = clamped;
        if (nextIdx >= 0) word.end = roundCentis(line.words[nextIdx].start);
        return clamped;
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

    // One line back to nothing (v0.8.25): every word untimed,
    // the words and text themselves untouched. This is the
    // per-line Reset line button's whole action — it used to
    // restore the draft's timings for the line, which is
    // what the toolbar's Restore button is for.
    function clearLineTimings(session, lineIdx) {
        var line = session && session.lines[lineIdx];
        if (!line) return false;
        line.words.forEach(function (word) { word.start = null; word.end = null; });
        return true;
    }

    // Clear timings from line `fromLine` to the end of the song
    // (Reset All Lines passes 0; Reset From Current passes the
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

    // The shrink floor for line fitting, in seconds PER
    // WORD: a fitted line's span may not shrink below one
    // of these per timed word, so every word's equal share
    // stays a grabbable chunk when Bruce switches to Words
    // mode. (The timeline's own floors — blocks draw at
    // >= 6 px with a 0.05 s span — are screen-space and
    // shrink away as the zoom comes out; this floor is in
    // seconds, so it holds at any zoom.)
    var MIN_WORD_SCALE_SEC = 0.15;

    // Stamp a line's timed words across [start, end] in
    // EQUAL shares (v0.8.25): timed word k of n takes
    // [start + share*k, start + share*(k+1)], chained, so
    // each word's end is the next word's start and the last
    // word ends at `end` — the same equal-share model as
    // Space pips evenly and the default timings. Untimed
    // words are NOT stamped: they keep no timing and keep
    // drawing as placeholders spread through the gaps,
    // exactly as the editor already draws them. Count-in
    // lines stamp through stampCountInLine instead, whose
    // shares are weighted by dash character, the model
    // every other count-in stamp uses (and stamping is
    // what gives a count-in line its timing at all).
    // Returns false when there is nothing to tile.
    function tileLineWords(session, lineIdx, start, end) {
        var line = session && session.lines[lineIdx];
        if (!line || !line.words.length) return false;
        if (isCountInLine(line.text)) {
            return stampCountInLine(session, lineIdx, { start: roundCentis(start), end: roundCentis(end) });
        }
        var timedCount = 0;
        line.words.forEach(function (w) {
            if (w.start !== null && w.start !== undefined) timedCount++;
        });
        if (!timedCount) return false;
        var share = (end - start) / timedCount;
        var k = 0;
        line.words.forEach(function (word) {
            if (word.start === null || word.start === undefined) return;
            word.start = roundCentis(start + share * k);
            k++;
            word.end = roundCentis(start + share * k);
        });
        return true;
    }

    // The tightest span a fit may leave a line: one floor
    // unit per timed word, so no equal share drops below
    // grabbable size. Count-in pips are handles, not spans,
    // and carry no floor (spaceCountInEvenly has none
    // either); the epsilon just keeps their window open.
    function minTileSpan(line) {
        if (isCountInLine(line.text)) return 0.01;
        var n = 0;
        line.words.forEach(function (w) {
            if (w.start !== null && w.start !== undefined) n++;
        });
        return n * MIN_WORD_SCALE_SEC;
    }

    // Lines mode edge drags (v0.8.25, Bruce, Dec 21, 2026):
    // sizing a line re-fits its words to the new span in
    // equal shares — "when I size a line, it needs to
    // automatically change the borders of the words to
    // equally fit. Right now, it adjusts the words
    // inconsistently." The proportional remap this replaces
    // (v0.8.2's scaleLineEnd) preserved each word's relative
    // width, so an uneven line stayed uneven however it was
    // sized. Either edge may be the dragged one: fitLineEnd
    // anchors the line's start and fits to the new end,
    // fitLineStart anchors the end and fits from the new
    // start; each clamps its own edge at the per-word
    // floor. Moving a whole line unchanged is the body
    // drag's job (moveLineBy), and setLineStart keeps its
    // rigid shift for the Set start tool. Each returns the
    // applied edge, or null when the line has no timing.
    function fitLineEnd(session, lineIdx, newEndSec) {
        var line = session && session.lines[lineIdx];
        if (!line) return null;
        var timing = lineTiming(session, lineIdx);
        if (!timing) return null;
        var target = Number(newEndSec);
        if (!isFinite(target)) return null;
        var start = timing.start;
        var newEnd = Math.max(target, start + minTileSpan(line));
        if (!tileLineWords(session, lineIdx, start, newEnd)) return null;
        var applied = lineTiming(session, lineIdx);
        return applied ? applied.end : roundCentis(newEnd);
    }

    function fitLineStart(session, lineIdx, newStartSec) {
        var line = session && session.lines[lineIdx];
        if (!line) return null;
        var timing = lineTiming(session, lineIdx);
        if (!timing) return null;
        var target = Number(newStartSec);
        if (!isFinite(target)) return null;
        var end = timing.end;
        var newStart = Math.max(0, Math.min(target, end - minTileSpan(line)));
        if (!tileLineWords(session, lineIdx, newStart, end)) return null;
        var applied = lineTiming(session, lineIdx);
        return applied ? applied.start : roundCentis(newStart);
    }

    // The zoom control is a PERCENTAGE of the opening fit
    // zoom (Bruce, Dec 10, 2026: "the zoom bar is WAY too
    // variable. The left should be 100%, and the right of
    // the bar should be maybe 200%"; raised to 300% later
    // the same day once he had used it, then to 500% the
    // next night after he had worked at 300%, and to 800%
    // later that night when he asked for a bit more zoom).
    // 100% is the pxPerSec the editor opens with for the
    // loaded job — the track fitted to about a 60 s window
    // — and the slider's right end is the MAX ZOOM SETTING:
    // 800% by default (exactly eight times the fit zoom),
    // but the setting itself is Bruce's to change in the
    // editor (the "Max zoom" field beside the slider,
    // persisted per machine; Dec 10, 2026: four releases in
    // one night just to move this number was enough). The
    // setting clamps to [200, 2000]; a percent outside
    // [100, the effective max] clamps to the nearer end; an
    // unusable base yields 0 rather than a NaN zoom. The old
    // slider was the raw pxPerSec on a linear 4..3000 scale,
    // so the whole useful editing band sat crushed in its
    // first sliver and the rest of the travel was
    // magnification nobody needs.
    var ZOOM_MIN_PERCENT = 100;
    var ZOOM_MAX_PERCENT = 800;
    var ZOOM_SETTING_MIN_PERCENT = 200;
    var ZOOM_SETTING_MAX_PERCENT = 2000;
    function clampZoomMaxPercent(value) {
        var max = Number(value);
        if (!isFinite(max)) return ZOOM_MAX_PERCENT;
        return Math.min(ZOOM_SETTING_MAX_PERCENT, Math.max(ZOOM_SETTING_MIN_PERCENT, max));
    }
    function zoomPxPerSec(basePxPerSec, percent, maxPercent) {
        var base = Number(basePxPerSec);
        if (!isFinite(base) || base <= 0) return 0;
        var cap = (maxPercent === undefined || maxPercent === null)
            ? ZOOM_MAX_PERCENT : clampZoomMaxPercent(maxPercent);
        var pct = Number(percent);
        if (!isFinite(pct)) pct = ZOOM_MIN_PERCENT;
        pct = Math.min(cap, Math.max(ZOOM_MIN_PERCENT, pct));
        return base * pct / 100;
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
        // A break after the original line falls after BOTH
        // halves now; it rides with the second half (the
        // first half keeps any break before the line).
        if (line.pageBreakAfter) { second.pageBreakAfter = true; delete line.pageBreakAfter; }
        line.words = line.words.slice(0, at);
        line.text = line.words.map(function (w) { return w.text; }).join(' ');
        session.lines.splice(lineIdx + 1, 0, second);
        return lineIdx + 1;
    }

    // Replace a line's text: words rebuild from the new text,
    // keeping timings positionally (word i keeps word i's
    // start/end) so a typo fix does not lose the sync. One
    // exception: a line whose text BECOMES a count-in line
    // while it carries no timings at all (the page flow for
    // a hand-made count-in: add a line, then type its
    // dashes) is a count-in line being created, so its pips
    // are stamped with the default window, the same rule
    // applyCountInDefaults uses at open. The same goes for
    // a lyric line in that state (v0.8.29): the add flow
    // types its text into a fresh line here, so its words
    // are stamped with equal shares of its window instead
    // of landing blank. A timed line's positional timings
    // are never re-stamped.
    function editLineText(session, lineIdx, text, durationSec) {
        var line = session && session.lines[lineIdx];
        if (!line) return false;
        var old = line.words;
        var pieces = String(text || '').split(/\s+/).filter(Boolean);
        line.words = pieces.map(function (piece, i) {
            var prev = old[i];
            return { text: piece, start: prev ? prev.start : null, end: prev ? prev.end : null };
        });
        line.text = pieces.join(' ');
        if (isCountInLine(line.text) && !lineTiming(session, lineIdx)) {
            var win = countInWindow(session, lineIdx, durationSec);
            if (win) stampCountInLine(session, lineIdx, win);
        } else if (!lineTiming(session, lineIdx)) {
            // The lyric counterpart of the count-in rule
            // above (v0.8.29): the page's Add above / Add
            // below flow inserts an empty line and the words
            // are born HERE, when the text is typed into it,
            // so a line whose words were (re)built while it
            // carries no timing at all is born real — equal
            // shares of its window, never blank borders. A
            // line with any timing keeps the positional
            // timings rebuilt above, untouched.
            retileLineWords(session, lineIdx, durationSec);
        }
        return true;
    }

    function deleteLine(session, lineIdx) {
        if (!session || !session.lines[lineIdx]) return false;
        session.lines.splice(lineIdx, 1);
        return true;
    }

    // Insert a fresh line at index, inheriting the singer tag
    // of the line at singerIdx (the line the add was invoked
    // on). A count-in line arrives already stamped — its pips
    // take the default window for its position, evenly shared
    // and chained, so a hand-made count-in never lands as
    // untimed or zero-width blocks (Bruce, Dec 15, 2026). A
    // lyric line arrives stamped too (v0.8.29, Bruce, Dec 21,
    // 2026: added lines' words "don't have timestamps and
    // therefore mess with the editing... they can be
    // determined by the line block"): its words take chained
    // equal shares of the window the display estimates for
    // its position (retileLineWords), so a new line never
    // exists with blank word borders. It stays untimed only
    // when no window can be derived at all (no timed line
    // anywhere and no song duration) — and a line inserted
    // with no text has no words to stamp until its text is
    // typed, which editLineText covers the same way. Returns
    // the new line's index.
    function insertLine(session, index, text, singerIdx, durationSec) {
        if (!session || !Array.isArray(session.lines) || !session.lines.length) return -1;
        var at = Math.max(0, Math.min(session.lines.length, index));
        var tagIdx = Math.max(0, Math.min(session.lines.length - 1, singerIdx));
        var body = String(text || '');
        session.lines.splice(at, 0, {
            text: body,
            singer: singerTagOf(session.lines[tagIdx]),
            words: body.split(/\s+/).filter(Boolean).map(function (w) { return { text: w, start: null, end: null }; })
        });
        if (isCountInLine(session.lines[at].text)) {
            var win = countInWindow(session, at, durationSec);
            if (win) stampCountInLine(session, at, win);
        } else {
            retileLineWords(session, at, durationSec);
        }
        return at;
    }

    // Insert a new line below lineIdx, inheriting its singer
    // tag. Returns the new line's index.
    function addLineBelow(session, lineIdx, text, durationSec) {
        if (!session || !session.lines[lineIdx]) return -1;
        return insertLine(session, lineIdx + 1, text, lineIdx, durationSec);
    }

    // Insert a new line above lineIdx (the first line
    // included: an intro count-in belongs before the first
    // sung line, and add-below alone could never put it
    // there). Returns the new line's index.
    function addLineAbove(session, lineIdx, text, durationSec) {
        if (!session || !session.lines[lineIdx]) return -1;
        return insertLine(session, lineIdx, text, lineIdx, durationSec);
    }

    // Swap a line with its neighbour: direction -1 moves it
    // up, +1 down. A no-op (false) at either end of the list
    // and for an unknown line.
    function moveLine(session, lineIdx, direction) {
        if (!session || !session.lines[lineIdx]) return false;
        var step = direction < 0 ? -1 : direction > 0 ? 1 : 0;
        var target = lineIdx + step;
        if (!step || target < 0 || target >= session.lines.length) return false;
        var tmp = session.lines[target];
        session.lines[target] = session.lines[lineIdx];
        session.lines[lineIdx] = tmp;
        return true;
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

    // --- Display blocks (Words mode placeholders) ------------------
    // blocksForSession only emits blocks for TIMED words, so in
    // a real draft — where the extraction or the aligner timed
    // some words and left the rest — Words mode showed a line
    // as just its first word (Bruce, Dec 9, 2026: "it really is
    // only displaying the first word... there is definitely
    // something broken there"). displayBlocksForSession is the
    // page's view of the same timeline: every word of every
    // line is represented. Untimed words get PLACEHOLDER blocks
    // (placeholder: true) distributed across the line's window —
    // the span between the timed words around them; words
    // before the first timed word reach back toward the
    // previous line's end, but words after the first timed
    // word never leave the line's own span (see
    // displayWordBlocks) — and dragging a placeholder's edge
    // stamps the real timing (the page stamps the word from
    // the block, then the normal edge move applies). Lines
    // mode delegates to blocksForSession
    // unchanged: a line block already stands for the whole
    // line, timed or not (untimed lines still draw nothing
    // there, as before).
    var PLACEHOLDER_SEC_PER_WORD = 0.35;

    // The window a line's untimed words spread across: the
    // line's own timed span when it has one, extended to the
    // previous line's end / next line's start; for a wholly
    // untimed line, its share of the gap between the timed
    // lines around it (runs of untimed lines split the gap in
    // proportion to their word counts), or an estimated span
    // at the song's edges. Null when nothing can be estimated
    // (no timed line anywhere and no song duration).
    function estimateLineWindows(session, durationSec) {
        var lines = (session && session.lines) || [];
        var timings = lines.map(function (line, li) { return lineTiming(session, li); });
        var dur = typeof durationSec === 'number' && durationSec > 0 ? durationSec : null;
        var windows = lines.map(function () { return null; });
        var timedIdx = [];
        timings.forEach(function (t, li) { if (t) timedIdx.push(li); });
        if (!timedIdx.length) {
            if (dur === null) return windows;
            var totalWords = lines.reduce(function (sum, l) { return sum + Math.max(1, l.words.length); }, 0);
            var at = 0;
            lines.forEach(function (line, li) {
                var span = dur * (Math.max(1, line.words.length) / totalWords);
                windows[li] = { start: roundCentis(at), end: roundCentis(at + span) };
                at += span;
            });
            return windows;
        }
        lines.forEach(function (line, li) {
            if (!timings[li]) return;
            var prevEnd = null, nextStart = null;
            for (var j = li - 1; j >= 0; j--) if (timings[j]) { prevEnd = timings[j].end; break; }
            for (var k = li + 1; k < lines.length; k++) if (timings[k]) { nextStart = timings[k].start; break; }
            var start = timings[li].start, end = timings[li].end;
            // Untimed words before the first timed word may
            // reach back to the previous line's end; untimed
            // words after the last timed word may reach the
            // next line's start.
            windows[li] = {
                start: start, end: end,
                leadFrom: prevEnd !== null && prevEnd < start ? prevEnd : null,
                trailTo: nextStart !== null && nextStart > end ? nextStart : null
            };
        });
        // Wholly untimed lines: walk the runs between timed
        // anchors and split each gap by word count.
        var li2 = 0;
        while (li2 < lines.length) {
            if (timings[li2]) { li2++; continue; }
            var runStart = li2;
            while (li2 < lines.length && !timings[li2]) li2++;
            var runEnd = li2 - 1; // inclusive
            var gapStart = null, gapEnd = null;
            for (var b = runStart - 1; b >= 0; b--) if (timings[b]) { gapStart = timings[b].end; break; }
            for (var a = runEnd + 1; a < lines.length; a++) if (timings[a]) { gapEnd = timings[a].start; break; }
            var runWords = 0;
            for (var r = runStart; r <= runEnd; r++) runWords += Math.max(1, lines[r].words.length);
            if (gapStart !== null && gapEnd !== null && gapEnd > gapStart) {
                var pos = gapStart;
                for (var r2 = runStart; r2 <= runEnd; r2++) {
                    var span2 = (gapEnd - gapStart) * (Math.max(1, lines[r2].words.length) / runWords);
                    windows[r2] = { start: roundCentis(pos), end: roundCentis(pos + span2) };
                    pos += span2;
                }
            } else if (gapStart !== null) {
                var pos2 = gapStart;
                for (var r3 = runStart; r3 <= runEnd; r3++) {
                    var span3 = Math.max(1, lines[r3].words.length) * PLACEHOLDER_SEC_PER_WORD;
                    var end3 = dur !== null ? Math.min(dur, pos2 + span3) : pos2 + span3;
                    windows[r3] = { start: roundCentis(pos2), end: roundCentis(Math.max(pos2, end3)) };
                    pos2 += span3;
                }
            } else if (gapEnd !== null) {
                var pos3 = gapEnd;
                for (var r4 = runEnd; r4 >= runStart; r4--) {
                    var span4 = Math.max(1, lines[r4].words.length) * PLACEHOLDER_SEC_PER_WORD;
                    var start4 = Math.max(0, pos3 - span4);
                    windows[r4] = { start: roundCentis(start4), end: roundCentis(pos3) };
                    pos3 = start4;
                }
            }
        }
        return windows;
    }

    // Distribute one line's words across its window: timed
    // words keep their real blocks; each run of untimed words
    // splits the gap it sits in (before the first timed word:
    // from leadFrom or an estimate back from the first start;
    // between timed words: the gap between them).
    //
    // Untimed words after the first timed word never leave
    // the line's own span [spanStart, spanEnd] (v0.8.26). The
    // extraction can leave a line with only its first word
    // timed and that word's end stretched across the whole
    // line (job cj-mxwdnzuy-a702ee, "You Will Be Found",
    // Dec 21, 2026: WELL, timed 28.8 to 33.42, six followers
    // untimed); the old trailing spread ran from that word's
    // end out to the next line's start, drawing the followers
    // in the gap between the lines — outside the block Lines
    // mode draws for the same line, which is what Bruce saw
    // flipping between the modes. So the tail of the line —
    // the last timed word plus any untimed followers — tiles
    // the span from that word's start to the span end in
    // equal shares (the fitLineEnd/fitLineStart model of
    // v0.8.25): the timed word keeps its real start and is
    // drawn one share wide, the followers tile the remaining
    // shares. With no followers the tiling is the identity:
    // one share is the word's real span.
    //
    // The same tiling covers an untimed run caught between
    // two timed words whose spans already meet or overlap
    // (the earlier word's end at or past the next word's
    // start): the gap is not a gap, so the run and the word
    // before it tile the segment from that word's start to
    // the next word's start in equal shares, instead of the
    // run getting no block at all. When even that segment is
    // inverted (the next word starts at or before this one),
    // the run draws as zero-width placeholders at the next
    // word's start — present, inside the line, honestly
    // degenerate like the data.
    //
    // Leading untimed words keep the reach-back above: they
    // precede the line's own span (the span starts at the
    // first timed word's start), so there is no room for
    // them inside it; their window is the reach-back
    // estimateLineWindows documents.
    function displayWordBlocks(session, line, li, win) {
        var out = [];
        var words = line.words || [];
        if (!words.length) return out;
        var timed = [];
        words.forEach(function (w, wi) { if (w.start !== null && w.start !== undefined) timed.push(wi); });
        var singer = singerTagOf(line);
        var countIn = isCountInLine(line.text);
        function pushBlock(wi, start, end, placeholder) {
            out.push({
                kind: 'word', line: li, word: wi, text: words[wi].text,
                start: roundCentis(start), end: roundCentis(Math.max(end, start)),
                singer: singer, countIn: countIn, placeholder: !!placeholder
            });
        }
        function spread(from, to, idxs) {
            if (!idxs.length || !(to > from)) return;
            var share = (to - from) / idxs.length;
            idxs.forEach(function (wi, k) { pushBlock(wi, from + share * k, from + share * (k + 1), true); });
        }
        if (!timed.length) {
            if (win) spread(win.start, win.end, words.map(function (w, wi) { return wi; }));
            return out;
        }
        function wordEnd(w) { return w.end !== null && w.end !== undefined ? w.end : w.start; }
        var first = timed[0];
        var last = timed[timed.length - 1];
        // The line's own span: the window estimateLineWindows
        // derived from these words (first timed start, last
        // timed end). win is set for every timed line when
        // the estimator ran; fall back to the words when a
        // caller bypassed it.
        var spanEnd = win && typeof win.end === 'number' ? win.end : wordEnd(words[last]);
        // Leading untimed words.
        if (first > 0) {
            var leadIdx = [];
            for (var i = 0; i < first; i++) leadIdx.push(i);
            var firstStart = words[first].start;
            var avg = avgTimedWordSpan(words, timed);
            var leadFrom = win && win.leadFrom !== null && win.leadFrom !== undefined
                ? win.leadFrom
                : Math.max(0, firstStart - leadIdx.length * avg);
            spread(leadFrom, firstStart, leadIdx);
        }
        // Trailing followers tile the tail with the last
        // timed word; precompute the share so the word's own
        // block below is drawn with it too.
        var trailIdx = [];
        for (var t = last + 1; t < words.length; t++) trailIdx.push(t);
        var tailShare = null;
        if (trailIdx.length) {
            var tailEnd = spanEnd;
            if (!(tailEnd > words[last].start)) {
                // The last timed word has no usable end (its
                // end is its start), so the span ends where
                // the tail begins: estimate the tail at the
                // line's average timed-word span per word
                // rather than stacking the followers on the
                // one instant.
                tailEnd = words[last].start + (trailIdx.length + 1) * avgTimedWordSpan(words, timed);
            }
            tailShare = (tailEnd - words[last].start) / (trailIdx.length + 1);
        }
        // Timed words and the gaps between them.
        timed.forEach(function (wi, k) {
            var w = words[wi];
            var nextWi = timed[k + 1];
            var gapIdx = [];
            if (nextWi !== undefined && nextWi > wi + 1) {
                for (var g = wi + 1; g < nextWi; g++) gapIdx.push(g);
            }
            var blockEnd = wordEnd(w);
            var gapMode = null, gapShare = 0;
            if (gapIdx.length) {
                var nextStart = words[nextWi].start;
                if (blockEnd < nextStart) {
                    gapMode = 'spread';
                } else if (nextStart > w.start) {
                    gapMode = 'tile';
                    gapShare = (nextStart - w.start) / (gapIdx.length + 1);
                    blockEnd = w.start + gapShare;
                } else {
                    gapMode = 'point';
                }
            }
            if (wi === last && tailShare !== null) blockEnd = w.start + tailShare;
            pushBlock(wi, w.start, blockEnd, false);
            if (gapMode === 'spread') {
                spread(wordEnd(w), words[nextWi].start, gapIdx);
            } else if (gapMode === 'tile') {
                gapIdx.forEach(function (g2, gi) {
                    pushBlock(g2, w.start + gapShare * (gi + 1), w.start + gapShare * (gi + 2), true);
                });
            } else if (gapMode === 'point') {
                gapIdx.forEach(function (g3) {
                    pushBlock(g3, words[nextWi].start, words[nextWi].start, true);
                });
            }
        });
        // Trailing untimed words: the remaining tail shares.
        if (tailShare !== null) {
            var lastStart = words[last].start;
            trailIdx.forEach(function (g4, gi) {
                pushBlock(g4, lastStart + tailShare * (gi + 1), lastStart + tailShare * (gi + 2), true);
            });
        }
        return out;
    }

    function avgTimedWordSpan(words, timedIdx) {
        var spans = [];
        timedIdx.forEach(function (wi) {
            var w = words[wi];
            if (w.end !== null && w.end !== undefined && w.end > w.start) spans.push(w.end - w.start);
        });
        if (!spans.length) return PLACEHOLDER_SEC_PER_WORD;
        return spans.reduce(function (a, b) { return a + b; }, 0) / spans.length;
    }

    function displayBlocksForSession(session, mode, durationSec) {
        if (mode === 'lines') return blocksForSession(session, mode);
        var windows = estimateLineWindows(session, durationSec);
        var blocks = [];
        ((session && session.lines) || []).forEach(function (line, li) {
            displayWordBlocks(session, line, li, windows[li]).forEach(function (b) { blocks.push(b); });
        });
        return blocks.sort(function (a, b) { return a.start - b.start; });
    }

    // The positions map the word-drag border rule consumes
    // (lib/creator.js moveWordEdge / moveWordBlock): for
    // every UNTIMED word, the placeholder span
    // displayBlocksForSession draws for it, as
    // positions[line][word] = { start, end } — so an untimed
    // word borders a drag at exactly the block the editor
    // draws for it (Bruce, Dec 15, 2026: the first word of a
    // line carries the start of that line's block). Timed
    // words are absent from the map — the rule prefers their
    // real timings. A word missing from the map has no
    // derivable position (no timed line anywhere to anchor
    // an estimate, and no duration) and sets no border.
    function placeholderPositions(session, durationSec) {
        var positions = [];
        displayBlocksForSession(session, 'words', durationSec).forEach(function (b) {
            if (!b.placeholder) return;
            if (!positions[b.line]) positions[b.line] = [];
            positions[b.line][b.word] = { start: b.start, end: b.end };
        });
        return positions;
    }

    // --- Grab-time reconciliation (Words mode) ------------------
    // v0.8.26 draws an equal-share TILING GROUP — a timed word
    // plus the untimed followers tiled with it (a line's tail,
    // or a run caught in a closed middle gap) — with the timed
    // word one share wide, but the word's STORED span can be
    // far wider: the extraction's stretched first word (job
    // cj-mxwdnzuy-a702ee line 5: WELL, stored 28.8 to 33.42,
    // drawn 28.8 to 29.46). The drag machinery works on stored
    // spans with borders taken from the followers' drawn
    // positions, so the first edge drag on that word clamped
    // its stored end straight down to the next follower's
    // drawn start: the line's window, derived from its only
    // timed word, collapsed to the first share, every word
    // crushed into 0.66s, and the pointer-up commit saved the
    // wreck (Bruce, Dec 21, 2026, live-checking v0.8.26).
    //
    // The page calls this when a word is first grabbed in
    // Words mode (edge grab on pointerdown, body-drag
    // activation): if the grabbed word belongs to a tiling
    // group whose drawn blocks disagree with the stored
    // timings, the WHOLE group's drawn spans are stamped as
    // the real timings first, and the drag then proceeds
    // against the reconciled state. It is the editor's
    // standing rule — grabbing a placeholder makes it real —
    // extended to the group, so the line's span survives:
    // after the stamp the group tiles exactly the span the
    // user saw, every word of it timed. Groups are read off
    // the display blocks themselves (a non-placeholder block
    // whose drawn span differs from its word's stored span,
    // plus the placeholder blocks tiled immediately after
    // it), so what is stamped can never diverge from what
    // was drawn. Words already drawn at their stored span —
    // fully timed lines, and timed words whose followers
    // spread across a real gap — are not in a tiling group:
    // a grab there writes nothing, and a follower in a real
    // gap keeps the page's single-word stamp. Count-in lines
    // are excluded: their words are pips with their own drag
    // path (moveCountInPip). Returns how many words were
    // stamped.
    function stampTilingGroup(session, lineIdx, wordIdx, durationSec) {
        var lines = (session && session.lines) || [];
        var line = lines[lineIdx];
        if (!line || !line.words || !line.words.length) return 0;
        if (typeof wordIdx !== 'number' || wordIdx < 0 || wordIdx >= line.words.length) return 0;
        if (isCountInLine(line.text)) return 0;
        var win = estimateLineWindows(session, durationSec)[lineIdx];
        var blocks = displayWordBlocks(session, line, lineIdx, win);
        function storedEnd(w) { return w.end !== null && w.end !== undefined ? w.end : w.start; }
        var i = 0;
        while (i < blocks.length) {
            var head = blocks[i];
            if (head.placeholder) { i++; continue; }
            var j = i + 1;
            while (j < blocks.length && blocks[j].placeholder) j++;
            var headWord = line.words[head.word];
            var differs = !!headWord && headWord.start !== null && headWord.start !== undefined &&
                (headWord.start !== head.start || storedEnd(headWord) !== head.end);
            if (j > i + 1 && differs) {
                var inGroup = wordIdx === head.word;
                for (var k = i + 1; k < j && !inGroup; k++) {
                    if (blocks[k].word === wordIdx) inGroup = true;
                }
                if (inGroup) {
                    var stamped = 0;
                    for (var m = i; m < j; m++) {
                        var w = line.words[blocks[m].word];
                        if (!w) continue;
                        if (w.start !== blocks[m].start || w.end !== blocks[m].end) {
                            w.start = blocks[m].start;
                            w.end = blocks[m].end;
                            stamped++;
                        }
                    }
                    return stamped;
                }
            }
            i = j;
        }
        return 0;
    }

    // --- Born-real lines (whole-line re-tile) ------------------
    // Bruce's rule (Dec 21, 2026): a line's words should
    // carry the timestamps the equal distribution rule gives
    // them from the line block — "the border of the words
    // shouldn't be blank. They can be determined by the line
    // block." Two shapes in his "You Will Be Found" job broke
    // it. Lines he added arrived with their words untimed
    // (insertLine left lyric lines blank; the text he typed
    // into them rebuilt the words untimed in editLineText),
    // so Words mode showed estimates and every edit fought
    // them. And line 44 (YOU ARE NOT ALONE) had exactly one
    // timed word — NOT, a 0.03s stamp in the middle of the
    // line (178.67 to 178.70) — with the words around it
    // untimed: it belongs to no tiling group (the leading
    // words precede the line's span, the timed word heads no
    // group), stampTilingGroup returned 0 for it, and its
    // drawn window was the 178.61 to 178.70 sliver around
    // that one stamp.
    //
    // retileLineWords is the whole-line counterpart of the
    // group stamp, called by the page on the first grab of a
    // line (Words-mode edge grab and body-drag activation,
    // and Lines-mode grabs too — an untimed line's edge drag
    // there had nothing for fitLineEnd/fitLineStart to fit,
    // and a one-timed-word line fit only that word) and by
    // the add-line flows at creation. When the line
    // QUALIFIES, every word is stamped in chained equal
    // shares across the line's current drawn window — the
    // extent of the blocks displayWordBlocks draws for it,
    // derived from the same display machinery, so the stamp
    // is the tiling the user already sees: for the
    // stretched-head and wholly untimed shapes those blocks
    // ARE equal shares of the window, so the result is
    // identical to what stampTilingGroup and the placeholder
    // spread produce; for the one-anchored-word shape the
    // anchor is replaced by its equal share like every other
    // word, which is the equal distribution rule itself. The
    // line's span (first share's start, last share's end)
    // is the drawn window's, unchanged.
    //
    // QUALIFYING — the scope is the protection for Bruce's
    // hand-timed work, and it is hard: a line with TWO OR
    // MORE timed words is never re-tiled (return 0;
    // stampTilingGroup's group behaviour owns those lines,
    // exactly as in v0.8.27), a count-in line is never
    // re-tiled (its pips keep their own stamp and drag
    // path), and a fully timed line writes nothing (one
    // timed word alone in its line re-tiles across its own
    // span, the identity). Only lines with zero timed words,
    // or exactly one — where the single timing is an anchor
    // the extraction or a stray click left, not a sync —
    // are re-tiled. Returns how many words' timings changed.
    function retileLineWords(session, lineIdx, durationSec) {
        var lines = (session && session.lines) || [];
        var line = lines[lineIdx];
        if (!line || !line.words || !line.words.length) return 0;
        if (isCountInLine(line.text)) return 0;
        var timedCount = 0;
        line.words.forEach(function (w) {
            if (w.start !== null && w.start !== undefined) timedCount++;
        });
        if (timedCount >= 2) return 0;
        var win = estimateLineWindows(session, durationSec)[lineIdx];
        var blocks = displayWordBlocks(session, line, lineIdx, win);
        if (blocks.length !== line.words.length) return 0;
        var seen = {};
        var start = null, end = null;
        for (var i = 0; i < blocks.length; i++) {
            if (seen[blocks[i].word]) return 0;
            seen[blocks[i].word] = true;
            if (start === null || blocks[i].start < start) start = blocks[i].start;
            if (end === null || blocks[i].end > end) end = blocks[i].end;
        }
        if (start === null || !(end > start)) return 0;
        var share = (end - start) / line.words.length;
        var changed = 0;
        line.words.forEach(function (w, wi) {
            var ws = roundCentis(start + share * wi);
            var we = roundCentis(start + share * (wi + 1));
            if (w.start !== ws || w.end !== we) {
                w.start = ws;
                w.end = we;
                changed++;
            }
        });
        return changed;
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
        setPageBreak: setPageBreak,
        setPageBreakAfter: setPageBreakAfter,
        pageBreakBefore: pageBreakBefore,
        seedPageBreaks: seedPageBreaks,
        SINGER_COLOUR_PAIRS: SINGER_COLOUR_PAIRS,
        colourPairForTag: colourPairForTag,
        colourPairForLine: colourPairForLine,
        isCountInLine: isCountInLine,
        dashCount: dashCount,
        countInWindow: countInWindow,
        countInMarkers: countInMarkers,
        stampCountInLine: stampCountInLine,
        applyCountInDefaults: applyCountInDefaults,
        spaceCountInEvenly: spaceCountInEvenly,
        moveCountInPip: moveCountInPip,
        applyDefaultTimings: applyDefaultTimings,
        shiftAllTimings: shiftAllTimings,
        clearLineTimings: clearLineTimings,
        clearTimings: clearTimings,
        restoreLineFromDraft: restoreLineFromDraft,
        restoreFromDraft: restoreFromDraft,
        setLineStart: setLineStart,
        fitLineEnd: fitLineEnd,
        fitLineStart: fitLineStart,
        MIN_WORD_SCALE_SEC: MIN_WORD_SCALE_SEC,
        zoomPxPerSec: zoomPxPerSec,
        clampZoomMaxPercent: clampZoomMaxPercent,
        ZOOM_MIN_PERCENT: ZOOM_MIN_PERCENT,
        ZOOM_MAX_PERCENT: ZOOM_MAX_PERCENT,
        ZOOM_SETTING_MIN_PERCENT: ZOOM_SETTING_MIN_PERCENT,
        ZOOM_SETTING_MAX_PERCENT: ZOOM_SETTING_MAX_PERCENT,
        splitLine: splitLine,
        editLineText: editLineText,
        deleteLine: deleteLine,
        insertLine: insertLine,
        addLineBelow: addLineBelow,
        addLineAbove: addLineAbove,
        moveLine: moveLine,
        peaksFromSamples: peaksFromSamples,
        blocksForSession: blocksForSession,
        displayBlocksForSession: displayBlocksForSession,
        placeholderPositions: placeholderPositions,
        stampTilingGroup: stampTilingGroup,
        retileLineWords: retileLineWords,
        estimateLineWindows: estimateLineWindows,
        EditHistory: EditHistory
    };
});
