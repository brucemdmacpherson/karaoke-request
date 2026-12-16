// Mode 2 timing extraction: the timing source's on-screen
// lyrics supply the timing, the known lyrics supply the words.
//
// Reused from the old dashboard Creator (removed in PR #230,
// recovered from git history at the pre-extraction tree): the
// OCR text fold, the Levenshtein/word-overlap line similarity
// and the ordered fuzzy matcher in lib/creator.js
// (foldOcrText / lyricSimilarity / detectLineEvents /
// matchOcrEvents). The old boundary only ever reported
// appearance timing (its own comment: the matcher's
// sweep-preference "activates when a boundary supplies
// highlight marks, which needs a colour-analysis pass the
// stock tools here do not provide"). This module is that
// colour-analysis pass plus the per-word sweep consumption
// the spec decided for v1 (Dec 9, 2026):
//
//   - The OCR boundary samples frames (ffmpeg), reads words
//     and their boxes (tesseract TSV), and measures each word's
//     mean text colour from the frame pixels. Across the video
//     the words' colours cluster into the unswept and swept
//     colours; which cluster is the sweep is decided by time
//     (within a repeated line+word, the colour that ARRIVES
//     later is the sweep), and each word's swept fraction is
//     its colour's projection onto the unswept->swept axis.
//   - buildSweepEvents turns observations into line events
//     carrying per-word first-swept marks (the highlight data
//     the matcher consumes), mirroring detectLineEvents' gap
//     and flicker rules.
//   - matchExtraction stamps word timings from the marks when
//     a line's sweep reads cleanly; a line whose sweep cannot
//     be read degrades to appearance timing with its words
//     interpolated across the line's window, and is FLAGGED in
//     the report so Bruce checks those lines first. A video
//     whose sweep cannot be read at all still produces a
//     draft, never a dead end.
//   - Count-in ("-") lines are excluded from matching (the
//     model's rule, same as alignment): they fold to nothing
//     and are never matched targets.
//
// Observation shape (what a boundary emits, what the pure
// functions consume):
//   { t, lines: [{ text, highlighted?, words:
//       [{ text, swept, colour? }] }] }
// `swept` is the boundary's per-word verdict for that frame;
// `colour` is the swept colour observed for that word (an
// [r,g,b] triple) when swept, used only as a duet hint.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const Creator = require('./creator.js');
const Align = require('./align.js');

// Shared with creator.js (v0.8.12, review 5.5): the identical
// private copies in each module were deduped onto the one
// exported implementation.
const roundCentis = Creator.roundCentis;

// --- Sweep events -------------------------------------------
// Same instance rules as Creator.detectLineEvents: a line
// that vanishes for more than GAP seconds and returns is a
// new event (chorus repeats); one-frame flicker is dropped
// unless the sweep marked it. On top of that, each instance
// records the first time each word position was seen swept.
const EVENT_GAP_S = 5;

function frameInterval(observations) {
    const ts = (observations || []).map(o => o && o.t).filter(t => typeof t === 'number').sort((a, b) => a - b);
    if (ts.length < 2) return 0.5;
    const gaps = [];
    for (let i = 1; i < ts.length; i++) if (ts[i] > ts[i - 1]) gaps.push(ts[i] - ts[i - 1]);
    if (!gaps.length) return 0.5;
    gaps.sort((a, b) => a - b);
    return gaps[Math.floor(gaps.length / 2)];
}

function buildSweepEvents(observations) {
    const interval = frameInterval(observations);
    const instances = [];
    const open = Object.create(null);
    (observations || []).forEach((obs) => {
        if (!obs || typeof obs.t !== 'number') return;
        (obs.lines || []).forEach((line) => {
            const text = typeof line === 'string' ? line : (line && line.text) || '';
            const key = Creator.foldOcrText(text);
            if (!key) return;
            let inst = open[key];
            if (!inst || obs.t - inst.lastT > EVENT_GAP_S) {
                inst = {
                    text, appearT: obs.t, singT: null, lastT: obs.t, seen: 0,
                    wordMarks: Object.create(null), wordCount: 0,
                    colourVotes: Object.create(null)
                };
                instances.push(inst);
                open[key] = inst;
            }
            inst.seen++;
            inst.lastT = obs.t;
            const words = (line && Array.isArray(line.words)) ? line.words : [];
            if (words.length > inst.wordCount) inst.wordCount = words.length;
            let anySwept = false;
            words.forEach((w, wi) => {
                if (w && w.swept) {
                    anySwept = true;
                    if (inst.wordMarks[wi] === undefined) inst.wordMarks[wi] = obs.t;
                    if (Array.isArray(w.colour)) {
                        const ck = w.colour.map(c => Math.round(c / 32)).join(',');
                        inst.colourVotes[ck] = (inst.colourVotes[ck] || 0) + 1;
                        inst.colourByKey = inst.colourByKey || Object.create(null);
                        inst.colourByKey[ck] = w.colour;
                    }
                }
            });
            if ((line && line.highlighted) || anySwept) {
                if (inst.singT === null) inst.singT = obs.t;
            }
        });
    });
    return mergeSimilarEvents(instances)
        .filter(ev => ev.seen >= 2 || ev.singT !== null)
        .map(ev => {
            let colourHint = null;
            let best = 0;
            for (const ck of Object.keys(ev.colourVotes)) {
                if (ev.colourVotes[ck] > best) { best = ev.colourVotes[ck]; colourHint = ev.colourByKey[ck]; }
            }
            return {
                text: ev.text,
                appearT: ev.appearT,
                singT: ev.singT,
                endT: roundCentis(ev.lastT + interval),
                wordCount: ev.wordCount,
                wordMarks: Object.keys(ev.wordMarks)
                    .map(k => ({ index: Number(k), t: ev.wordMarks[k] }))
                    .sort((a, b) => a.index - b.index),
                colourHint
            };
        })
        .sort((a, b) => a.appearT - b.appearT);
}

// Merge readings that are variants of the same on-screen
// line. The instance key above is the EXACT folded text, so
// a stylised lyric font that OCR reads three slightly
// different ways ("DEIOre L CVerl) Lull Ule KEY" and two
// near-identical garbles) fragments one displayed line into
// several starved instances: each too short-lived to trust,
// their sweep marks scattered across the fragments. Two
// instances merge when their spans overlap (or nearly
// touch — variants of one display moment) AND their texts
// are highly similar; the most-read variant supplies the
// merged text, sweep marks union with the earliest time per
// word, and colour votes add up. Chorus repeats minutes
// apart never merge (their spans are nowhere near each
// other), and the similarity bar sits well above the match
// threshold so merely-related lines stay separate.
const MERGE_SIMILARITY = 0.75;
const MERGE_GAP_S = 2;

function mergeSimilarEvents(instances) {
    const sorted = (instances || []).slice().sort((a, b) => a.appearT - b.appearT);
    const merged = [];
    for (const inst of sorted) {
        let target = null;
        for (const m of merged) {
            if (inst.appearT > m.lastT + MERGE_GAP_S) continue;
            if (Creator.lyricSimilarity(inst.text, m.text) >= MERGE_SIMILARITY) { target = m; break; }
        }
        if (!target) { merged.push(inst); continue; }
        target.lastT = Math.max(target.lastT, inst.lastT);
        if (inst.singT !== null && inst.singT !== undefined) {
            target.singT = target.singT === null || target.singT === undefined
                ? inst.singT : Math.min(target.singT, inst.singT);
        }
        if (inst.seen > target.seen) target.text = inst.text;
        target.seen += inst.seen;
        target.wordCount = Math.max(target.wordCount, inst.wordCount);
        for (const k of Object.keys(inst.wordMarks || {})) {
            if (target.wordMarks[k] === undefined || inst.wordMarks[k] < target.wordMarks[k]) {
                target.wordMarks[k] = inst.wordMarks[k];
            }
        }
        for (const ck of Object.keys(inst.colourVotes || {})) {
            target.colourVotes[ck] = (target.colourVotes[ck] || 0) + inst.colourVotes[ck];
            if (inst.colourByKey && inst.colourByKey[ck]) {
                target.colourByKey = target.colourByKey || Object.create(null);
                target.colourByKey[ck] = inst.colourByKey[ck];
            }
        }
    }
    return merged;
}

// Judge one event's marks as a usable sweep for a line of
// `wordTotal` known words: enough marks, in time order, and
// the mark curve spans the line. Returns { ok, reason }.
function judgeSweep(event, wordTotal) {
    const marks = event.wordMarks || [];
    if (!marks.length) return { ok: false, reason: 'no sweep marks were read for this line' };
    const need = Math.max(1, Math.ceil(wordTotal * 0.5));
    if (marks.length < need) {
        return { ok: false, reason: 'only ' + marks.length + ' of ' + wordTotal + ' words showed a readable sweep' };
    }
    let violations = 0;
    for (let i = 1; i < marks.length; i++) if (marks[i].t < marks[i - 1].t - 0.05) violations++;
    if (violations > 1) return { ok: false, reason: 'the sweep marks were out of order' };
    return { ok: true, reason: null };
}

// Word start times from a mark curve: marks are (observed
// word index, t); known word k sits at fraction k/(n-1) of
// the line, observed word i at i/(m-1). Interpolate the curve
// at each known word's fraction; outside the curve's span,
// clamp to the line window edges.
function wordStartsFromMarks(event, wordTotal, lineStart, lineEnd) {
    const marks = event.wordMarks;
    const m = Math.max(2, event.wordCount || marks.length + 1);
    const pts = marks.map(mk => ({ f: mk.index / (m - 1), t: mk.t }));
    const starts = [];
    for (let k = 0; k < wordTotal; k++) {
        const f = wordTotal > 1 ? k / (wordTotal - 1) : 0;
        let t;
        const lastPt = pts[pts.length - 1];
        if (f <= pts[0].f) t = k === 0 ? lineStart : pts[0].t;
        else if (f >= lastPt.f) {
            // At the last mark: the mark's own time. Beyond it
            // (words the OCR saw fewer of), run out toward the
            // line end at the same proportional pace.
            t = lastPt.f >= 1 || f === lastPt.f
                ? lastPt.t
                : lastPt.t + (lineEnd - lastPt.t) * ((f - lastPt.f) / (1 - lastPt.f));
        } else {
            t = pts[pts.length - 1].t;
            for (let i = 1; i < pts.length; i++) {
                if (f <= pts[i].f) {
                    const span = pts[i].f - pts[i - 1].f;
                    const u = span > 0 ? (f - pts[i - 1].f) / span : 0;
                    t = pts[i - 1].t + (pts[i].t - pts[i - 1].t) * u;
                    break;
                }
            }
        }
        starts.push(roundCentis(Math.max(lineStart, Math.min(t, lineEnd))));
    }
    // Marks must never run backwards in the stamped draft.
    for (let k = 1; k < starts.length; k++) if (starts[k] < starts[k - 1]) starts[k] = starts[k - 1];
    return starts;
}

// --- Duet colour hint ---------------------------------------
// MAY suggest a singer tag from the timing source's own duet
// colours (spec: a hint only, Bruce's tag to correct). The
// editor's pairs are blue for Singer 1 and pink for Singer 2,
// so only those hues suggest; a plain red/yellow/green sweep
// suggests nothing.
function suggestSingerTag(rgb) {
    if (!Array.isArray(rgb) || rgb.length < 3) return null;
    const r = rgb[0] / 255, g = rgb[1] / 255, b = rgb[2] / 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    const d = max - min;
    if (d < 0.25) return null; // not saturated enough to be a duet colour
    let h;
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60; if (h < 0) h += 360;
    if (h >= 190 && h <= 260) return 'singer1';
    if (h >= 280 && h <= 350) return 'singer2';
    return null;
}

// --- Matching ------------------------------------------------
// The ordered fuzzy match from the old Creator (in-order scan,
// never looks behind the last match taken), extended from
// line stamps to word timings with the per-line
// sweep/appearance decision. knownLines are the session's
// line texts; count-in lines are excluded as targets. Since
// v0.8.20 this is the FALLBACK matcher: buildExtractionDraft
// runs Bruce's word-stream alignment (below) first and only
// lands here when the streams are too large for its tables.
//
// The scorer is extraction-specific. lyricSimilarity blends
// its character ratio with an exact-token Jaccard, and the
// Jaccard collapses when the OCR garbles most words of a
// line (the Sing King case: one exact token in six), even
// though the garble is visibly the same line — its raw
// character ratio stays informative (0.59 for a line the
// blend scores 0.39). So the extraction score is the better
// of the two: the production blend, or the raw folded
// character ratio. Measured on the live job's 65 real
// garbled readings: at the 0.50 threshold this attaches 33
// whose true line outscored every other line, and attaches
// nothing to a wrong line; the production blend alone
// attached 13. The ordered scan (a match only ever moves
// forward) is the second guard. Very short lines skip the
// character path: ratios on a handful of characters are
// noise, so they keep the production score.
const MATCH_THRESHOLD = 0.5;

function extractionSimilarity(a, b) {
    const base = Creator.lyricSimilarity(a, b);
    const x = Creator.foldOcrText(a), y = Creator.foldOcrText(b);
    if (!x || !y) return base;
    if (Math.min(x.length, y.length) < 8) return base;
    const charRatio = 1 - Creator.levenshtein(x, y) / Math.max(x.length, y.length);
    return Math.max(base, Math.round(charRatio * 1000) / 1000);
}

function matchExtraction(knownLines, events) {
    const known = [];
    (knownLines || []).forEach((line, i) => {
        if (Align.isCountInLine(line)) return;
        if (Creator.foldOcrText(line)) known.push({ i, text: line });
    });
    const perLine = Object.create(null);
    const matched = [];
    const unmatchedOcr = [];
    let cursor = 0;
    (events || []).forEach((ev) => {
        let best = null;
        for (let j = cursor; j < known.length; j++) {
            const sc = extractionSimilarity(ev.text, known[j].text);
            if (!best || sc > best.score) best = { pos: j, score: sc };
            if (sc >= 0.92) break;
        }
        if (best && best.score >= MATCH_THRESHOLD) {
            const lineIndex = known[best.pos].i;
            const lineStart = ev.singT !== null && ev.singT !== undefined ? ev.singT : ev.appearT;
            perLine[lineIndex] = {
                lineIndex, score: best.score, event: ev,
                start: roundCentis(lineStart), end: roundCentis(ev.endT || lineStart + 3)
            };
            matched.push(perLine[lineIndex]);
            cursor = best.pos + 1;
        } else {
            unmatchedOcr.push(ev.text);
        }
    });
    // A line's window ends where the next matched line starts
    // when that is later (the sweep window the fallback
    // interpolates across).
    const ordered = matched.slice().sort((a, b) => a.lineIndex - b.lineIndex);
    ordered.forEach((entry, k) => {
        const next = ordered[k + 1];
        // The window never runs into the next matched line.
        if (next && next.start > entry.start && next.start < entry.end) entry.end = next.start;
        if (entry.end <= entry.start) entry.end = roundCentis(entry.start + 2);
    });

    const degraded = [];
    const sweptLines = [];
    for (const entry of ordered) {
        const wordTotal = String(knownLines[entry.lineIndex]).split(/\s+/).filter(Boolean).length;
        const verdict = judgeSweep(entry.event, wordTotal);
        let starts;
        if (verdict.ok) {
            starts = wordStartsFromMarks(entry.event, wordTotal, entry.start, entry.end);
            entry.mode = 'sweep';
            sweptLines.push(entry.lineIndex);
        } else {
            starts = [];
            for (let k = 0; k < wordTotal; k++) {
                starts.push(roundCentis(entry.start + (entry.end - entry.start) * (wordTotal > 1 ? k / wordTotal : 0)));
            }
            entry.mode = 'appearance';
            entry.degradedReason = verdict.reason;
            degraded.push({ lineIndex: entry.lineIndex, text: knownLines[entry.lineIndex], reason: verdict.reason });
        }
        entry.words = starts.map((s, k) => ({
            start: s,
            end: k + 1 < starts.length ? starts[k + 1] : entry.end
        }));
        entry.singerHint = suggestSingerTag(entry.event.colourHint);
    }
    // Fallback for lines no event matched: interpolate their
    // windows between the matched lines around them and
    // distribute word times evenly inside, so the draft
    // carries an editable estimate for EVERY line instead of
    // leaving most of the song untimed (the live Sing King
    // job matched 12 of 62 lines, which starved the editor's
    // sweep and Words mode). Interpolated lines are flagged
    // degraded with their own reason, and stay OUT of
    // `matched` — the offset measurement anchors on real
    // matches only.
    const interpolated = interpolateUnmatched(known, perLine, knownLines);
    for (const entry of interpolated) {
        degraded.push({ lineIndex: entry.lineIndex, text: knownLines[entry.lineIndex], reason: entry.degradedReason });
    }

    const matchedIdx = Object.create(null);
    matched.forEach(m => { matchedIdx[m.lineIndex] = true; });
    const unmatchedLines = known.filter(k => !matchedIdx[k.i] && !perLine[k.i]).map(k => k.i);
    return { perLine, matched: ordered, degraded, sweptLines, unmatchedLines, unmatchedOcr, interpolatedLines: interpolated.map(e => e.lineIndex) };
}

// Estimated span of one unmatched line when only one side is
// anchored: roughly 0.45 s per word, never under 1.2 s.
function estimateLineSpan(text) {
    const words = String(text || '').split(/\s+/).filter(Boolean).length;
    return Math.max(1.2, words * 0.45);
}

// Give every run of unmatched known lines between two
// matched anchors (or one anchor and a song edge) a window:
// the gap split in proportion to word counts, words spread
// evenly inside their line's share. Returns the new perLine
// entries (also written into perLine).
function interpolateUnmatched(known, perLine, knownLines) {
    const out = [];
    const matchedPos = [];
    known.forEach((k, pos) => { if (perLine[k.i]) matchedPos.push(pos); });
    if (!matchedPos.length) return out;
    const anchors = matchedPos.concat([known.length]);
    let prevPos = -1;
    for (const nextPos of anchors) {
        const runStart = prevPos + 1, runEnd = nextPos - 1;
        if (runEnd >= runStart) {
            const prevEntry = prevPos >= 0 ? perLine[known[prevPos].i] : null;
            const nextEntry = nextPos < known.length ? perLine[known[nextPos].i] : null;
            let gapStart, gapEnd;
            if (prevEntry && nextEntry) { gapStart = prevEntry.end; gapEnd = nextEntry.start; }
            else if (nextEntry) {
                gapEnd = nextEntry.start;
                let est = 0;
                for (let r = runStart; r <= runEnd; r++) est += estimateLineSpan(knownLines[known[r].i]);
                gapStart = Math.max(0, gapEnd - est);
            } else {
                gapStart = prevEntry.end;
                let est = 0;
                for (let r = runStart; r <= runEnd; r++) est += estimateLineSpan(knownLines[known[r].i]);
                gapEnd = gapStart + est;
            }
            if (gapEnd > gapStart) {
                let totalWords = 0;
                for (let r = runStart; r <= runEnd; r++) {
                    totalWords += Math.max(1, String(knownLines[known[r].i]).split(/\s+/).filter(Boolean).length);
                }
                let pos = gapStart;
                for (let r = runStart; r <= runEnd; r++) {
                    const lineIndex = known[r].i;
                    const wordTotal = String(knownLines[lineIndex]).split(/\s+/).filter(Boolean).length;
                    const span = (gapEnd - gapStart) * (Math.max(1, wordTotal) / totalWords);
                    const start = roundCentis(pos), end = roundCentis(pos + span);
                    const starts = [];
                    for (let k = 0; k < wordTotal; k++) {
                        starts.push(roundCentis(start + (end - start) * (wordTotal > 1 ? k / wordTotal : 0)));
                    }
                    const entry = {
                        lineIndex, score: 0, event: null,
                        start, end, mode: 'interpolated',
                        degradedReason: 'the line was not read on screen; its timing is interpolated between the matched lines around it',
                        singerHint: null,
                        words: starts.map((s, k) => ({ start: s, end: k + 1 < starts.length ? starts[k + 1] : end }))
                    };
                    perLine[lineIndex] = entry;
                    out.push(entry);
                    pos += span;
                }
            }
        }
        prevPos = nextPos;
    }
    return out;
}

// --- Word-stream matching (v0.8.20, Bruce's design) ---------
// The line matcher above treats each typed line as a unit
// and hunts for that exact line on screen, in order. Two
// measured failures on Bruce's Zipper Karaoke job (Dec 15,
// 2026; 9 of 41 lines matched under the full-frame
// extractor): the video wraps one lyric line across two
// on-screen rows, so no single event carries the full line;
// and the song repeats its lines heavily, so the greedy
// forward scan can attach a fragment to a later repeat and
// skip the true line.
//
// Bruce's replacement design: line boundaries do not
// participate in matching at all. The known lyrics flatten
// into one ordered stream of words; the words read off the
// screen flatten into another; a whole-song, order-
// preserving alignment (dynamic programming, similarity-
// based substitution gains, explicit skip costs on both
// sides) pairs them up. A screen fragment cannot jump to a
// later repeat without the alignment accounting for every
// word in between. Each typed line then takes its timing
// from its own aligned words — the sweep-crossing time for
// a word read as swept, else its first appearance — and
// the per-line sweep/appearance/interpolated verdicts are
// derived exactly as the line matcher derived them, so the
// draft shape and the degraded report keep their meanings.
// The alignment's disagreements are reported per line as
// word mismatches (below): they inform, they never rewrite
// Bruce's lyrics.
const WORD_ALIGN_MIN_SIM = 0.4;   // below this, two words may not pair at all
const WORD_SKIP_COST = 0.45;      // per skipped word, either stream
const MISMATCH_FLAG_SIM = 0.85;   // a pair reading differently past this is flagged
const WORD_DP_CELL_CAP = 4000000; // past this the DP's tables are too big; fall back

// Similarity of two FOLDED words: the character ratio, so
// an OCR garble of the right word ("deiore" for "before")
// still scores well above a genuinely different word.
function wordSimilarity(a, b) {
    if (!a || !b) return 0;
    if (a === b) return 1;
    const ratio = 1 - Creator.levenshtein(a, b) / Math.max(a.length, b.length);
    return Math.round(ratio * 1000) / 1000;
}

// The known side: every word of every matchable line, in
// song order, each remembering its line and its position
// in that line. Count-in lines are excluded (the model's
// rule, same as the line matcher), and a word that folds
// to nothing (pure punctuation) cannot be read on screen,
// so it takes no stream slot; lineWords maps each line's
// word positions to stream slots (-1 for no slot).
function buildKnownStream(knownLines) {
    const stream = [];
    const lineWords = [];
    (knownLines || []).forEach((line, i) => {
        const countable = !Align.isCountInLine(line) && !!Creator.foldOcrText(line);
        const words = String(line || '').split(/\s+/).filter(Boolean);
        lineWords[i] = words.map((w, wi) => {
            if (!countable) return -1;
            const folded = Creator.foldOcrText(w);
            if (!folded) return -1;
            stream.push({ text: w, folded, lineIndex: i, wordIndex: wi });
            return stream.length - 1;
        });
    });
    return { stream, lineWords };
}

// The screen side: the sweep events the existing machinery
// already builds (one per displayed line instance, garble
// variants merged, flicker dropped) flattened into word
// tokens in display order. Each token carries its line
// instance's first-appearance time and, when the sweep was
// read crossing it, the first time it was seen swept. A
// token that folds to nothing is screen noise (a music
// note, a logo glyph) and takes no slot.
function buildObservedStream(observations) {
    const events = buildSweepEvents(observations);
    const stream = [];
    events.forEach((ev, eventIndex) => {
        const marks = Object.create(null);
        (ev.wordMarks || []).forEach(mk => { marks[mk.index] = mk.t; });
        String(ev.text || '').split(/\s+/).filter(Boolean).forEach((w, wi) => {
            const folded = Creator.foldOcrText(w);
            if (!folded) return;
            stream.push({
                text: w, folded,
                tAppear: ev.appearT,
                tSwept: marks[wi] !== undefined ? marks[wi] : null,
                sung: ev.singT !== null && ev.singT !== undefined,
                colourHint: ev.colourHint, eventIndex
            });
        });
    });
    return { stream, events };
}

// Whole-song, order-preserving alignment of the two word
// streams (Needleman-Wunsch over word similarities).
// Pairing two words gains their similarity; skipping a
// word on either side costs WORD_SKIP_COST, so pairing a
// garble of the right word (similarity ~0.6) beats skipping
// both sides, and a fragment can only reach a later repeat
// by paying for every word in between. On exact score ties
// the stored move prefers skipping over pairing, which
// pushes every match to the EARLIEST position it can
// occupy on both axes — the first occurrence of a repeat,
// never a later one. Returns the aligned pairs plus the
// skipped positions on each side.
const MOVE_DIAG = 1, MOVE_SKIP_KNOWN = 2, MOVE_SKIP_OBS = 3;
function alignWordStreams(known, observed) {
    const n = known.length, m = observed.length;
    const W = m + 1;
    const score = new Float64Array((n + 1) * W);
    const move = new Int8Array((n + 1) * W);
    for (let i = 1; i <= n; i++) { score[i * W] = -WORD_SKIP_COST * i; move[i * W] = MOVE_SKIP_KNOWN; }
    for (let j = 1; j <= m; j++) { score[j] = -WORD_SKIP_COST * j; move[j] = MOVE_SKIP_OBS; }
    for (let i = 1; i <= n; i++) {
        for (let j = 1; j <= m; j++) {
            const sim = wordSimilarity(known[i - 1].folded, observed[j - 1].folded);
            let best = score[i * W + (j - 1)] - WORD_SKIP_COST, mv = MOVE_SKIP_OBS;
            if (sim >= WORD_ALIGN_MIN_SIM) {
                const diag = score[(i - 1) * W + (j - 1)] + sim;
                if (diag >= best) { best = diag; mv = MOVE_DIAG; }
            }
            const skipKnown = score[(i - 1) * W + j] - WORD_SKIP_COST;
            if (skipKnown >= best) { best = skipKnown; mv = MOVE_SKIP_KNOWN; }
            score[i * W + j] = best;
            move[i * W + j] = mv;
        }
    }
    const pairs = [];        // { knownPos, obsPos, sim }
    const skippedKnown = []; // stream positions, ascending
    const skippedObs = [];   // stream positions, ascending
    let i = n, j = m;
    while (i > 0 || j > 0) {
        const mv = move[i * W + j];
        if (i > 0 && j > 0 && mv === MOVE_DIAG) {
            pairs.push({ knownPos: i - 1, obsPos: j - 1, sim: wordSimilarity(known[i - 1].folded, observed[j - 1].folded) });
            i--; j--;
        } else if (i > 0 && (j === 0 || mv === MOVE_SKIP_KNOWN)) {
            skippedKnown.push(i - 1); i--;
        } else {
            skippedObs.push(j - 1); j--;
        }
    }
    pairs.reverse(); skippedKnown.reverse(); skippedObs.reverse();
    return { pairs, skippedKnown, skippedObs };
}

// The word-stream matcher: same result shape as
// matchExtraction (perLine entries, matched, degraded,
// sweptLines, interpolated and unmatched lines) plus the
// per-line word mismatches the alignment disagreed on.
// Returns null when the streams are too large for the DP
// tables, so the caller can fall back to the line matcher.
function matchWordAlignment(knownLines, observations) {
    const known = [];
    (knownLines || []).forEach((line, i) => {
        if (Align.isCountInLine(line)) return;
        if (Creator.foldOcrText(line)) known.push({ i, text: line });
    });
    const { stream: knownStream } = buildKnownStream(knownLines);
    const { stream: obsStream, events } = buildObservedStream(observations);
    if (knownStream.length * Math.max(1, obsStream.length) > WORD_DP_CELL_CAP) return null;
    const aln = alignWordStreams(knownStream, obsStream);
    const pairByKnown = new Map();
    for (const p of aln.pairs) pairByKnown.set(p.knownPos, p);
    const pairLineAtObs = new Map();
    for (const p of aln.pairs) pairLineAtObs.set(p.obsPos, knownStream[p.knownPos].lineIndex);

    // Attribute the screen words that aligned to nothing to
    // the line they followed on screen (extras before the
    // first paired word belong to that word's line). Only
    // words the sweep actually crossed are called out: a
    // displayed-but-never-sung reading is as often a title
    // card or a garbled re-read of a neighbouring line as a
    // real extra word, and on the live Zipper job the
    // unfiltered list ran to dozens of junk tokens per line.
    // A word read the same way several times around one
    // line is listed once.
    const extraByLine = Object.create(null);
    {
        const extraPos = new Set(aln.skippedObs);
        const seenExtra = Object.create(null);
        let lastLine = null;
        for (let j = 0; j < obsStream.length; j++) {
            if (pairLineAtObs.has(j)) { lastLine = pairLineAtObs.get(j); continue; }
            if (!extraPos.has(j) || !obsStream[j].sung) continue;
            const target = lastLine !== null ? lastLine
                : (aln.pairs.length ? knownStream[aln.pairs[0].knownPos].lineIndex : null);
            if (target === null) continue;
            const dedupeKey = target + '|' + obsStream[j].folded;
            if (seenExtra[dedupeKey]) continue;
            seenExtra[dedupeKey] = true;
            (extraByLine[target] = extraByLine[target] || []).push({ text: obsStream[j].text, folded: obsStream[j].folded });
        }
    }
    // A called-out extra that closely resembles a word of
    // this line or a neighbouring line (typed, or read and
    // paired) is a variant re-read of that word — the stack
    // shows each line for seconds and OCR reads it several
    // ways — not an extra word in the song. Suppress those;
    // what survives is a sung word nothing nearby explains.
    const nearFoldedByLine = Object.create(null);
    {
        const collect = (lineIndex, folded) => {
            (nearFoldedByLine[lineIndex] = nearFoldedByLine[lineIndex] || []).push(folded);
        };
        for (const tok of knownStream) collect(tok.lineIndex, tok.folded);
        for (const p of aln.pairs) collect(knownStream[p.knownPos].lineIndex, obsStream[p.obsPos].folded);
    }
    const extraTextsByLine = Object.create(null);
    for (const lineKey of Object.keys(extraByLine)) {
        const lineIndex = Number(lineKey);
        const near = [];
        for (let l = lineIndex - 2; l <= lineIndex + 2; l++) {
            if (nearFoldedByLine[l]) near.push(...nearFoldedByLine[l]);
        }
        extraTextsByLine[lineIndex] = extraByLine[lineKey]
            .filter(e => !near.some(f => wordSimilarity(e.folded, f) >= 0.6))
            .map(e => e.text);
    }
    const missingByLine = Object.create(null);
    for (const pos of aln.skippedKnown) {
        const tok = knownStream[pos];
        (missingByLine[tok.lineIndex] = missingByLine[tok.lineIndex] || []).push(tok.text);
    }

    const perLine = Object.create(null);
    const matched = [];
    for (const k of known) {
        const aligned = [];
        knownStream.forEach((tok, pos) => {
            if (tok.lineIndex !== k.i) return;
            const p = pairByKnown.get(pos);
            if (p) aligned.push({ tok, obs: obsStream[p.obsPos], sim: p.sim });
        });
        if (!aligned.length) continue;
        aligned.sort((a, b) => a.tok.wordIndex - b.tok.wordIndex);
        const wordTotal = String(knownLines[k.i]).split(/\s+/).filter(Boolean).length;
        const marks = aligned
            .filter(a => a.obs.tSwept !== null)
            .map(a => ({ index: a.tok.wordIndex, t: a.obs.tSwept }));
        // The line's window: it starts when its sweep first
        // crossed a word, else when its first word appeared;
        // it ends when the last display instance carrying
        // its words left the screen.
        const start = marks.length
            ? Math.min(...marks.map(mk => mk.t))
            : Math.min(...aligned.map(a => a.obs.tAppear));
        const end = Math.max(...aligned.map(a => events[a.obs.eventIndex].endT));
        const simSum = aligned.reduce((s, a) => s + a.sim, 0);
        const evCounts = Object.create(null);
        for (const a of aligned) evCounts[a.obs.eventIndex] = (evCounts[a.obs.eventIndex] || 0) + 1;
        let mainEvent = aligned[0].obs.eventIndex;
        for (const idx of Object.keys(evCounts)) if (evCounts[idx] > evCounts[mainEvent]) mainEvent = Number(idx);
        perLine[k.i] = {
            lineIndex: k.i,
            score: Math.round((simSum / aligned.length) * 1000) / 1000,
            event: events[mainEvent],
            start: roundCentis(start), end: roundCentis(end),
            _aligned: aligned, _marks: marks, _wordTotal: wordTotal
        };
        matched.push(perLine[k.i]);
    }
    // The window rules are the line matcher's: a window
    // never runs into the next matched line, and never
    // collapses to nothing.
    const ordered = matched.slice().sort((a, b) => a.lineIndex - b.lineIndex);
    ordered.forEach((entry, idx) => {
        const next = ordered[idx + 1];
        if (next && next.start > entry.start && next.start < entry.end) entry.end = next.start;
        if (entry.end <= entry.start) entry.end = roundCentis(entry.start + 2);
    });

    const degraded = [];
    const sweptLines = [];
    const mismatches = [];
    for (const entry of ordered) {
        const wordTotal = entry._wordTotal;
        const verdict = judgeSweep({ wordMarks: entry._marks }, wordTotal);
        let starts;
        if (verdict.ok) {
            starts = wordStartsFromMarks({ wordMarks: entry._marks, wordCount: wordTotal }, wordTotal, entry.start, entry.end);
            entry.mode = 'sweep';
            sweptLines.push(entry.lineIndex);
        } else {
            starts = [];
            for (let w = 0; w < wordTotal; w++) {
                starts.push(roundCentis(entry.start + (entry.end - entry.start) * (wordTotal > 1 ? w / wordTotal : 0)));
            }
            entry.mode = 'appearance';
            entry.degradedReason = verdict.reason;
            degraded.push({ lineIndex: entry.lineIndex, text: knownLines[entry.lineIndex], reason: verdict.reason });
        }
        entry.words = starts.map((s, w) => ({
            start: s,
            end: w + 1 < starts.length ? starts[w + 1] : entry.end
        }));
        entry.singerHint = suggestSingerTag(entry.event ? entry.event.colourHint : null);
        // The mismatch callout for this line: pairs that read
        // differently, typed words the screen never showed,
        // screen words that belonged to no typed word. Only
        // lines at least partly read from the screen appear
        // here; a line read not at all already carries the
        // interpolated flag below.
        const substitutions = entry._aligned
            .filter(a => a.tok.folded !== a.obs.folded && a.sim < MISMATCH_FLAG_SIM)
            .map(a => ({ typed: a.tok.text, read: a.obs.text }));
        const missing = missingByLine[entry.lineIndex] || [];
        const extra = extraTextsByLine[entry.lineIndex] || [];
        if (substitutions.length || missing.length || extra.length) {
            mismatches.push({
                lineIndex: entry.lineIndex, text: knownLines[entry.lineIndex],
                substitutions, missing, extra
            });
        }
        delete entry._aligned; delete entry._marks; delete entry._wordTotal;
    }

    const interpolated = interpolateUnmatched(known, perLine, knownLines);
    for (const entry of interpolated) {
        degraded.push({ lineIndex: entry.lineIndex, text: knownLines[entry.lineIndex], reason: entry.degradedReason });
    }
    const unmatchedLines = known.filter(k => !perLine[k.i]).map(k => k.i);
    const unmatchedOcr = [];
    {
        const byEvent = Object.create(null);
        for (const pos of aln.skippedObs) {
            const tok = obsStream[pos];
            (byEvent[tok.eventIndex] = byEvent[tok.eventIndex] || []).push(tok.text);
        }
        for (const idx of Object.keys(byEvent).sort((a, b) => a - b)) unmatchedOcr.push(byEvent[idx].join(' '));
    }
    return { perLine, matched: ordered, degraded, sweptLines, unmatchedLines, unmatchedOcr, interpolatedLines: interpolated.map(e => e.lineIndex), mismatches };
}

// Always returns a session: matched lines carry sweep or
// appearance timing, lines no event matched carry
// interpolated timing between their matched neighbours, and
// every estimated line is flagged degraded — never a dead
// end, never a silent guess.
function buildExtractionDraft(lyricsText, observations) {
    const session = Creator.createWordSession(lyricsText);
    const knownLines = session.lines.map(l => l.text);
    // Bruce's word-stream alignment is the matcher (v0.8.20);
    // the line matcher remains only as the fallback for
    // streams too large for the alignment tables.
    let m = matchWordAlignment(knownLines, observations);
    if (!m) {
        const events = buildSweepEvents(observations);
        m = matchExtraction(knownLines, events);
        m.mismatches = [];
    }
    // Every perLine entry lands in the draft: true matches
    // (sweep or appearance) and the interpolated fallbacks
    // for lines no event matched.
    const entries = Object.keys(m.perLine).map(k => m.perLine[k]).sort((a, b) => a.lineIndex - b.lineIndex);
    for (const entry of entries) {
        const line = session.lines[entry.lineIndex];
        entry.words.forEach((w, wi) => {
            if (line.words[wi]) {
                line.words[wi].start = w.start;
                line.words[wi].end = w.end;
            }
        });
        if (entry.singerHint) line.singer = entry.singerHint;
    }
    return {
        session,
        report: {
            matched: m.matched.map(e => ({ lineIndex: e.lineIndex, t: e.start, score: e.score, mode: e.mode })),
            sweptLines: m.sweptLines,
            degradedLines: m.degraded,
            interpolatedLines: m.interpolatedLines,
            unmatchedLines: m.unmatchedLines,
            unmatchedOcr: m.unmatchedOcr,
            mismatches: m.mismatches || [],
            usable: m.matched.length >= 2
        }
    };
}

// --- Colour analysis (pure, synthetic-frame testable) --------
// A word's swept fraction: project its mean text colour onto
// the unswept->swept axis. 0 = fully unswept colour, 1 =
// fully swept colour.
function blendFraction(mean, unswept, swept) {
    if (!mean || !unswept || !swept) return 0;
    let num = 0, den = 0;
    for (let c = 0; c < 3; c++) {
        const axis = swept[c] - unswept[c];
        num += (mean[c] - unswept[c]) * axis;
        den += axis * axis;
    }
    if (den === 0) return 0;
    return Math.max(0, Math.min(1, num / den));
}

// Two-colour clustering of word colour samples across the
// whole video: k-means (k=2) over the samples weighted by
// their text-pixel counts, seeded with the two most distant
// samples. Returns [centroidA, centroidB] or null when the
// samples do not separate into two colours.
function clusterWordColours(samples) {
    const pts = (samples || []).filter(s => s && Array.isArray(s.mean) && s.n > 0);
    if (pts.length < 4) return null;
    let seedA = pts[0], seedB = pts[0], bestD = -1;
    for (const p of pts) for (const q of pts) {
        const d = (p.mean[0] - q.mean[0]) ** 2 + (p.mean[1] - q.mean[1]) ** 2 + (p.mean[2] - q.mean[2]) ** 2;
        if (d > bestD) { bestD = d; seedA = p; seedB = q; }
    }
    if (bestD < 30 * 30) return null; // effectively one colour: no sweep to read
    let centroids = [seedA.mean.slice(), seedB.mean.slice()];
    for (let iter = 0; iter < 12; iter++) {
        const sums = [[0, 0, 0, 0], [0, 0, 0, 0]];
        for (const p of pts) {
            const dA = (p.mean[0] - centroids[0][0]) ** 2 + (p.mean[1] - centroids[0][1]) ** 2 + (p.mean[2] - centroids[0][2]) ** 2;
            const dB = (p.mean[0] - centroids[1][0]) ** 2 + (p.mean[1] - centroids[1][1]) ** 2 + (p.mean[2] - centroids[1][2]) ** 2;
            const s = dA <= dB ? sums[0] : sums[1];
            s[0] += p.mean[0] * p.n; s[1] += p.mean[1] * p.n; s[2] += p.mean[2] * p.n; s[3] += p.n;
        }
        const next = sums.map(s => s[3] > 0 ? [s[0] / s[3], s[1] / s[3], s[2] / s[3]] : null);
        if (!next[0] || !next[1]) return null;
        const moved = Math.abs(next[0][0] - centroids[0][0]) + Math.abs(next[1][0] - centroids[1][0]);
        centroids = next;
        if (moved < 0.5) break;
    }
    return centroids;
}

// Which cluster is the SWEPT colour: within a repeated
// (line, word) group seen across frames, the colour that
// arrives LATER is the sweep crossing that word. Groups vote;
// the majority cluster wins. Returns the winning centroid
// index, or -1 when no group shows a colour change (no
// readable sweep anywhere).
function pickSweptCluster(groups, centroids) {
    if (!centroids) return -1;
    const votes = [0, 0];
    for (const group of groups || []) {
        if (!group || group.length < 3) continue;
        const assign = (mean) => {
            const dA = (mean[0] - centroids[0][0]) ** 2 + (mean[1] - centroids[0][1]) ** 2 + (mean[2] - centroids[0][2]) ** 2;
            const dB = (mean[0] - centroids[1][0]) ** 2 + (mean[1] - centroids[1][1]) ** 2 + (mean[2] - centroids[1][2]) ** 2;
            return dA <= dB ? 0 : 1;
        };
        const first = assign(group[0].mean);
        const last = assign(group[group.length - 1].mean);
        if (first !== last) votes[last]++;
    }
    if (votes[0] === votes[1]) return -1;
    return votes[0] > votes[1] ? 0 : 1;
}

// Mean colour of the text pixels inside one box of a raw
// RGB frame. Text pixels are the bright ones (the lyric
// region of a karaoke video is dark behind bright text).
function wordColourInFrame(frame, box, lumThreshold = 150) {
    const { data, width, height } = frame;
    const x0 = Math.max(0, Math.floor(box.x)), x1 = Math.min(width, Math.ceil(box.x + box.w));
    const y0 = Math.max(0, Math.floor(box.y)), y1 = Math.min(height, Math.ceil(box.y + box.h));
    let r = 0, g = 0, b = 0, n = 0;
    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
            const off = (y * width + x) * 3;
            const lum = 0.2126 * data[off] + 0.7152 * data[off + 1] + 0.0722 * data[off + 2];
            if (lum >= lumThreshold) { r += data[off]; g += data[off + 1]; b += data[off + 2]; n++; }
        }
    }
    if (!n) return null;
    return { mean: [r / n, g / n, b / n], n };
}

// Parse tesseract TSV output into lines of words with boxes.
function parseTsvWords(tsv) {
    const lines = String(tsv || '').split(/\r?\n/);
    if (!lines.length) return [];
    const header = lines[0].split('\t');
    const col = (name) => header.indexOf(name);
    const ci = {
        level: col('level'), block: col('block_num'), par: col('par_num'),
        line: col('line_num'), left: col('left'), top: col('top'),
        width: col('width'), height: col('height'), text: col('text')
    };
    if (ci.level < 0 || ci.text < 0) return [];
    const groups = new Map();
    for (let i = 1; i < lines.length; i++) {
        if (!lines[i].trim()) continue;
        const f = lines[i].split('\t');
        if (Number(f[ci.level]) !== 5) continue;
        const text = (f[ci.text] || '').trim();
        if (!text) continue;
        const key = [f[ci.block], f[ci.par], f[ci.line]].join('/');
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push({
            text,
            box: {
                x: Number(f[ci.left]) || 0, y: Number(f[ci.top]) || 0,
                w: Number(f[ci.width]) || 0, h: Number(f[ci.height]) || 0
            }
        });
    }
    return Array.from(groups.values()).map(words => ({
        text: words.map(w => w.text).join(' '),
        words
    }));
}

// --- The OCR boundary ----------------------------------------
// Real work: ffmpeg samples frames twice (PNG stills for
// tesseract, a small raw RGB stream for colour), tesseract
// reads each still as TSV. Every external step is injectable
// so tests drive the boundary with fakes and never touch a
// real video or OCR run.
function spawnText(bin, argv, timeoutMs = 120000) {
    return new Promise((resolve, reject) => {
        const child = spawn(bin, argv, { windowsHide: true });
        let out = '';
        const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(bin + ' timed out')); }, timeoutMs);
        child.stdout.on('data', d => { out += d; });
        child.stderr.on('data', () => {});
        child.on('error', (e) => { clearTimeout(timer); reject(e); });
        child.on('close', (code) => {
            clearTimeout(timer);
            if (code === 0) resolve(out);
            else reject(new Error(bin + ' exited with code ' + code));
        });
    });
}

function spawnBinary(bin, argv, timeoutMs = 20 * 60 * 1000, maxBytes = 0) {
    return new Promise((resolve, reject) => {
        const child = spawn(bin, argv, { windowsHide: true });
        const chunks = [];
        let bytes = 0;
        const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(bin + ' timed out')); }, timeoutMs);
        child.stdout.on('data', d => {
            bytes += d.length;
            // Bounded capture (v0.8.12, review 4.2): a raw
            // video stream grows with the video's length;
            // past the caller's cap the run is stopped with
            // a named error instead of buffering without
            // limit.
            if (maxBytes > 0 && bytes > maxBytes) {
                clearTimeout(timer);
                child.kill('SIGKILL');
                reject(new Error(bin + ' produced more than ' + maxBytes + ' bytes of output; refusing to buffer it all'));
                return;
            }
            chunks.push(d);
        });
        child.stderr.on('data', () => {});
        child.on('error', (e) => { clearTimeout(timer); reject(e); });
        child.on('close', (code) => {
            clearTimeout(timer);
            if (code === 0) resolve(Buffer.concat(chunks));
            else reject(new Error(bin + ' exited with code ' + code));
        });
    });
}

// OCR frame preparation: the stills tesseract reads are the
// full frame upscaled 2x (lanczos) and grayscaled. The stock
// boundary fed tesseract the native-resolution frame, and on
// the Sing King video (a stylised lyric font at modest
// resolution) most lines came back garbled past recognition.
// Upscaling is the single biggest cheap win for tesseract on
// small text; the word boxes tesseract reports are in the
// PREPPED frame's pixels, so the colour sampling maps them
// back through ocrFrameGeometry, which divides the upscale
// back out.
const OCR_UPSCALE = 2;
const OCR_PREP_FILTER = 'scale=iw*' + OCR_UPSCALE + ':ih*' + OCR_UPSCALE + ':flags=lanczos,format=gray';

// Geometry shared by the boundary and its tests: the raw
// colour stream's dimensions (320 wide, the full frame's
// aspect) and the factors that map a tesseract box
// (prepped-frame pixels) into raw-stream pixels.
function ocrFrameGeometry(size) {
    const rawW = 320;
    const rawH = Math.max(2, Math.round(size.height * (rawW / size.width)));
    return {
        rawW, rawH,
        scaleX: rawW / (size.width * OCR_UPSCALE),
        scaleY: rawH / (size.height * OCR_UPSCALE)
    };
}

function createOcrBoundary({ ffmpeg = 'ffmpeg', ffprobe = 'ffprobe', tesseract = 'tesseract', runText, runBinary, probeSize } = {}) {
    const text = runText || ((bin, argv, ms) => spawnText(bin, argv, ms));
    const binary = runBinary || ((bin, argv, ms, maxBytes) => spawnBinary(bin, argv, ms, maxBytes));

    async function videoSize(videoPath) {
        if (probeSize) return probeSize(videoPath);
        const out = await text(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', videoPath], 30000);
        const parts = String(out).trim().split(',').map(Number);
        if (parts.length < 2 || !parts[0] || !parts[1]) throw new Error('ffprobe could not read the timing video dimensions.');
        return { width: parts[0], height: parts[1] };
    }

    // Sample observations from a karaoke video. fps defaults
    // to 3: fine enough to catch word sweeps on typical
    // karaoke pacing, coarse enough to keep the OCR pass
    // bounded. Frames are read FULL (no crop): the old
    // boundary cropped to the lower 60%, which fit videos
    // whose lyrics sit low on screen, but stacked-line
    // videos (Zipper Karaoke: up to five lines spread over
    // nearly the whole frame) put most lines in the strip
    // the crop threw away — Bruce's "Parked Out By The Lake"
    // job matched 4 of 41 lines that way (Dec 15, 2026).
    async function sampleObservations(videoPath, { workDir, fps = 3, onProgress } = {}) {
        const framesDir = path.join(workDir, 'extract-frames');
        fs.rmSync(framesDir, { recursive: true, force: true });
        fs.mkdirSync(framesDir, { recursive: true });
        try {
            await text(ffmpeg, ['-y', '-v', 'error', '-i', videoPath, '-vf', 'fps=' + fps + ',' + OCR_PREP_FILTER, path.join(framesDir, 'frame-%05d.png')], 20 * 60 * 1000);
            const frameFiles = fs.readdirSync(framesDir).filter(f => /^frame-\d+\.png$/i.test(f)).sort();
            if (!frameFiles.length) throw new Error('ffmpeg sampled no frames from the timing video.');

            const size = await videoSize(videoPath);
            const geo = ocrFrameGeometry(size);
            const rawW = geo.rawW, rawH = geo.rawH;
            const frameBytes = rawW * rawH * 3;
            // The raw pass samples the same fps as the PNG
            // pass above, so its frame count cannot
            // legitimately exceed the PNG count; cap the buffer
            // there (plus slack) instead of buffering a raw
            // stream of unbounded length (review 4.2).
            const raw = await binary(ffmpeg, ['-y', '-v', 'error', '-i', videoPath, '-vf', 'fps=' + fps + ',scale=' + rawW + ':' + rawH, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], 20 * 60 * 1000, frameBytes * (frameFiles.length + 2));
            const rawFrames = Math.floor(raw.length / frameBytes);

            // Pass 1: OCR + per-word colours, frame by frame.
            const perFrame = [];
            const colourSamples = [];
            const groups = new Map(); // folded line + word index -> [{mean}...] in time order
            const count = Math.min(frameFiles.length, rawFrames || frameFiles.length);
            if (onProgress) onProgress(0, count);
            for (let i = 0; i < count; i++) {
                const tsv = await text(tesseract, [path.join(framesDir, frameFiles[i]), 'stdout', '--psm', '6', 'tsv'], 60000);
                const lines = parseTsvWords(tsv);
                const frame = rawFrames > i
                    ? { data: raw.subarray(i * frameBytes, (i + 1) * frameBytes), width: rawW, height: rawH }
                    : null;
                const scaleX = frame ? geo.scaleX : 1;
                const scaleY = frame ? geo.scaleY : 1;
                const obsLines = lines.map(line => {
                    const words = line.words.map(w => {
                        let colour = null;
                        if (frame) {
                            colour = wordColourInFrame(frame, {
                                x: w.box.x * scaleX, y: w.box.y * scaleY,
                                w: w.box.w * scaleX, h: w.box.h * scaleY
                            });
                        }
                        if (colour) {
                            colourSamples.push(colour);
                            const gk = Creator.foldOcrText(line.text) + '#' + line.words.indexOf(w);
                            if (!groups.has(gk)) groups.set(gk, []);
                            groups.get(gk).push(colour);
                        }
                        return { text: w.text, colour };
                    });
                    return { text: line.text, words };
                });
                perFrame.push({ t: roundCentis(i / fps), lines: obsLines });
                if (onProgress) onProgress(i + 1, count);
            }

            // Pass 2: cluster the colours, decide which is the
            // sweep, and mark each word's swept verdict.
            const centroids = clusterWordColours(colourSamples);
            const sweptIdx = centroids ? pickSweptCluster(Array.from(groups.values()), centroids) : -1;
            const sweptColour = sweptIdx >= 0 ? centroids[sweptIdx] : null;
            const unsweptColour = sweptIdx >= 0 ? centroids[1 - sweptIdx] : null;
            for (const obs of perFrame) {
                for (const line of obs.lines) {
                    line.words = line.words.map(w => {
                        let swept = false;
                        if (sweptColour && w.colour) {
                            swept = blendFraction(w.colour.mean, unsweptColour, sweptColour) > 0.5;
                        }
                        // The word's OWN sampled colour, not the
                        // global swept centroid (v0.8.12, review
                        // 4.4): downstream votes per-line colour
                        // hints from these, and one global
                        // centroid erases the second singer's
                        // colour in duet videos.
                        return { text: w.text, swept, colour: swept ? w.colour.mean : undefined };
                    });
                    line.highlighted = line.words.some(w => w.swept);
                }
            }
            return perFrame.map(o => ({ t: o.t, lines: o.lines.map(l => ({ text: l.text, highlighted: l.highlighted, words: l.words })) }));
        } finally {
            // The sampled frames are a temp artifact
            // (review 2.6): hundreds of upscaled PNGs,
            // removed once the observations are built,
            // on success and failure alike.
            fs.rmSync(framesDir, { recursive: true, force: true });
        }
    }

    return { sampleObservations, videoSize };
}

module.exports = {
    EVENT_GAP_S, MATCH_THRESHOLD, MERGE_SIMILARITY,
    frameInterval, buildSweepEvents, mergeSimilarEvents, judgeSweep, wordStartsFromMarks,
    suggestSingerTag, extractionSimilarity, matchExtraction, buildExtractionDraft,
    wordSimilarity, buildKnownStream, buildObservedStream, alignWordStreams, matchWordAlignment,
    blendFraction, clusterWordColours, pickSweptCluster, wordColourInFrame,
    parseTsvWords, createOcrBoundary, OCR_UPSCALE, OCR_PREP_FILTER, ocrFrameGeometry
};
