// Karaoke Creator shared logic. RE-HOMED Dec 9, 2026: this
// module was public/player/lib/creator.js in the karaoke app
// until the Creator left the dashboard (PR #230); it now lives
// with the standalone Creator service, its only consumer.
// Pure JS, no dependencies, UMD: the service requires it for
// the lyrics parsing/extraction helpers, the word-timing model
// (createWordSession / buildEnhancedLrc / parseEnhancedLrc),
// the OCR timing matcher (Mode 2), and the CDG package builder.
// Process boundaries (yt-dlp, separation, alignment) live in
// the service's pipeline modules; every function here is
// deterministic and side-effect free.
//
// The Creator flow (Dec 9, 2026 rebuild): paste a YouTube
// link or upload a file, separate the stems, enter the lyrics
// (typed/pasted, or filled by the optional LRCLIB/lyrics.ovh
// lookup), AI-align them, then correct the timing in the Sync
// Editor. The old dashboard helpers that survived the move
// but lost their last caller (Genius/web lyrics scraping, the
// line-tap session, the drive save plan, the tool-install
// plan) were removed in v0.8.12 (review 5.5) after a
// reachability pass over the service, its pages and the
// tests showed nothing referencing them.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeCreator = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    // --- YouTube links -------------------------------------------------

    // The video id from any of the YouTube URL shapes a host
    // might paste: watch?v=, youtu.be/, /shorts/, /live/,
    // /embed/, music.youtube.com watch links, or a bare id.
    // Returns '' when the text is not a YouTube link we accept.
    function parseYouTubeId(text) {
        var s = String(text || '').trim();
        if (!s) return '';
        if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
        var m = s.match(/(?:youtube\.com\/(?:watch\?[^#]*v=|shorts\/|live\/|embed\/|v\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/);
        return m ? m[1] : '';
    }

    function isYouTubeUrl(text) {
        return parseYouTubeId(text) !== '';
    }

    // --- Metadata guesses ----------------------------------------------

    // Video titles are messy: "Journey - Don't Stop Believin'
    // (Official Video)", "Don't Stop Believin' [Official Audio]",
    // "Journey – Don't Stop Believin' (Lyrics)". Strip the
    // bracketed marketing tails and the common suffix phrases,
    // then split on the first " - " (or en dash) into
    // artist/title when one is present. The uploader helps when
    // the title has no dash: a "... - Topic" channel is the
    // artist. Both fields are only a prefill; the studio shows
    // them editable before anything is saved.
    var TITLE_TAILS = [
        /\s*[\(\[][^\)\]]*\b(official|video|audio|lyric|lyrics|hd|hq|4k|remaster(?:ed)?|visualizer|mv|music video)\b[^\)\]]*[\)\]]\s*$/i,
        /\s*[\(\[][^\)\]]*[\)\]]\s*$/
    ];
    function cleanVideoTitle(raw) {
        var t = String(raw || '').replace(/\s+/g, ' ').trim();
        var changed = true;
        while (changed && t) {
            changed = false;
            for (var i = 0; i < TITLE_TAILS.length; i++) {
                var next = t.replace(TITLE_TAILS[i], '').trim();
                if (next !== t) { t = next; changed = true; }
            }
        }
        return t;
    }

    function guessArtistTitle(videoTitle, uploader) {
        var title = cleanVideoTitle(videoTitle);
        var up = String(uploader || '').replace(/\s+-\s+Topic\s*$/i, '').trim();
        var parts = title.split(/\s+[-–—]\s+/);
        if (parts.length >= 2 && parts[0].trim() && parts.slice(1).join(' - ').trim()) {
            return { artist: parts[0].trim(), title: parts.slice(1).join(' - ').trim() };
        }
        if (title && up && up.toLowerCase() !== 'youtube') {
            return { artist: up, title: title };
        }
        return { artist: '', title: title };
    }

    // --- Lyrics text -----------------------------------------------------

    // A fetched page counts as lyrics when the extraction has
    // at least a few full lines: it filters out search-result
    // stubs, consent walls, and 200-but-empty page shapes.
    function lyricsUsable(text) {
        var lines = String(text || '').split('\n').filter(function (l) { return l.trim().length > 0; });
        return lines.length >= 4 && String(text || '').trim().length >= 40;
    }

    // Lyric text is ALL CAPS by default (Bruce, Dec 9, 2026:
    // "I would prefer that the lyrics by default are caps" —
    // and CDG lyrics are traditionally uppercase). Applied at
    // every server intake seam — the lyrics save, the lyrics
    // fetch result, and session builds (lib/editor.js carries
    // the same one-liner) — so the stored job.lyrics and
    // everything derived from them (draft lines, editor
    // session text, CDG rendering, LRC export) are uppercase.
    // Unicode-aware (String.toUpperCase); non-letters pass
    // through unchanged, so count-in dash lines are naturally
    // unaffected. Artist and title are NOT lyric text and
    // never pass through here.
    function uppercaseLyrics(text) {
        return String(text === null || text === undefined ? '' : text).toUpperCase();
    }

    // --- Video auto-sync -------------------------------------
    // For a source that is already a karaoke track, the server
    // samples frames and OCRs the on-screen lyrics. The OCR is
    // never the lyric text: events detected in the frames are
    // fuzzy-matched against the studio's known lines, the
    // known text supplies the words and the video supplies
    // the timing. Where a frame marks the active line as
    // highlighted (the colour sweep has reached it), that
    // sing-start is preferred over the line's first
    // appearance, because karaoke lines often preview early.

    // Fold text the way OCR noise needs: case, accents and
    // punctuation gone, so "Dont stop be1ievin" and "Don't
    // Stop Believin'" land close (the digit is the fuzzy
    // matcher's problem, not the fold's).
    function foldOcrText(s) {
        var t = String(s || '');
        try { t = t.normalize('NFD').replace(/[̀-ͯ]/g, ''); } catch (e) {}
        return t.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
    }

    function levenshtein(a, b) {
        var m = a.length, n = b.length;
        if (!m) return n;
        if (!n) return m;
        var prev = [], cur = [], i, j;
        for (j = 0; j <= n; j++) prev[j] = j;
        for (i = 1; i <= m; i++) {
            cur[0] = i;
            for (j = 1; j <= n; j++) {
                cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
            }
            var tmp = prev; prev = cur; cur = tmp;
        }
        return prev[n];
    }

    // 0..1 similarity of two lyric lines: character-level
    // (Levenshtein ratio) blended with word overlap, both on
    // folded text, so typical OCR noise (a wrong letter, a
    // dropped apostrophe, a swapped word) still scores high.
    function lyricSimilarity(a, b) {
        var x = foldOcrText(a), y = foldOcrText(b);
        if (!x || !y) return 0;
        if (x === y) return 1;
        var ratio = 1 - levenshtein(x, y) / Math.max(x.length, y.length);
        var xs = {}, ys = {}, union = {}, inter = 0;
        x.split(' ').forEach(function (w) { xs[w] = 1; union[w] = 1; });
        y.split(' ').forEach(function (w) { ys[w] = 1; union[w] = 1; });
        Object.keys(xs).forEach(function (w) { if (ys[w]) inter++; });
        var jac = inter / Math.max(1, Object.keys(union).length);
        return Math.round((0.6 * ratio + 0.4 * jac) * 1000) / 1000;
    }

    // Turn frame observations into line events. An
    // observation is { t, lines: [{ text, highlighted }] }
    // (a bare string line counts as not highlighted). A line
    // that vanishes for more than GAP seconds and returns is
    // a NEW event (chorus repeats). One-frame flicker is
    // dropped unless the sweep marked it.
    var OCR_EVENT_GAP_S = 5;
    function detectLineEvents(observations) {
        var instances = [];
        var open = Object.create(null);
        (observations || []).forEach(function (obs) {
            if (!obs || typeof obs.t !== 'number') return;
            (obs.lines || []).forEach(function (line) {
                var text = typeof line === 'string' ? line : (line && line.text) || '';
                var key = foldOcrText(text);
                if (!key) return;
                var inst = open[key];
                if (!inst || obs.t - inst.lastT > OCR_EVENT_GAP_S) {
                    inst = { text: text, appearT: obs.t, singT: null, seen: 0, lastT: obs.t };
                    instances.push(inst);
                    open[key] = inst;
                }
                inst.seen++;
                inst.lastT = obs.t;
                if (line && line.highlighted && inst.singT === null) inst.singT = obs.t;
            });
        });
        return instances
            .filter(function (ev) { return ev.seen >= 2 || ev.singT !== null; })
            .sort(function (a, b) { return a.appearT - b.appearT; });
    }

    var OCR_MATCH_THRESHOLD = 0.55;
    // Match events to the known lyric lines, in order (both
    // sequences run in song order, so a match never looks
    // behind the last one taken). The stamp is the event's
    // sing-start when the sweep supplied one, else its first
    // appearance. Events with no confident match and known
    // lines with no event are reported, never guessed.
    function matchOcrEvents(events, knownLines) {
        var known = [];
        (knownLines || []).forEach(function (line, i) {
            if (foldOcrText(line)) known.push({ i: i, text: line });
        });
        var stamps = {};
        var matched = [];
        var unmatchedOcr = [];
        var cursor = 0;
        (events || []).forEach(function (ev) {
            var best = null;
            for (var j = cursor; j < known.length; j++) {
                var sc = lyricSimilarity(ev.text, known[j].text);
                if (!best || sc > best.score) best = { pos: j, score: sc };
                if (sc >= 0.92) break;
            }
            if (best && best.score >= OCR_MATCH_THRESHOLD) {
                var lineIndex = known[best.pos].i;
                var t = ev.singT !== null && ev.singT !== undefined ? ev.singT : ev.appearT;
                stamps[lineIndex] = Math.round(t * 100) / 100;
                matched.push({ lineIndex: lineIndex, t: stamps[lineIndex], score: best.score, viaHighlight: ev.singT !== null && ev.singT !== undefined });
                cursor = best.pos + 1;
            } else {
                unmatchedOcr.push(ev.text);
            }
        });
        var matchedIdx = {};
        matched.forEach(function (m) { matchedIdx[m.lineIndex] = true; });
        var unmatchedLines = known.filter(function (k) { return !matchedIdx[k.i]; }).map(function (k) { return k.i; });
        return { stamps: stamps, matched: matched, unmatchedOcr: unmatchedOcr, unmatchedLines: unmatchedLines };
    }

    // --- Lyric lines -----------------------------------------------------

    function splitLyricLines(lyricsText) {
        return String(lyricsText || '').replace(/\r\n?/g, '\n').split('\n').map(function (l) { return l.trim(); });
    }

    // --- File naming -----------------------------------------------------

    // The drive file name for a created track: "Artist - Title"
    // with the characters Windows/macOS file systems reject
    // stripped, whitespace collapsed, capped so the full name
    // stays well under path limits. The .mp3 and .lrc share the
    // base so the player's sidecar pairing finds the lyrics.
    function trackFileBase(artist, title) {
        var base = ((String(artist || '').trim() ? String(artist).trim() + ' - ' : '') + String(title || '').trim())
            .replace(/[\\/:*?"<>|]/g, '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 120)
            .trim();
        return base || 'Untitled';
    }

    // --- LRCLIB lyrics ---------------------------------------------------
    // LRCLIB (lrclib.net) is the keyless first-class lyrics source:
    // unlike the Genius API (metadata only, never lyrics text),
    // its /api/get returns one track object with plainLyrics and
    // /api/search returns an array of them. The server chain asks
    // LRCLIB first; these are the pure parsers.
    function parseLrclibLyrics(payload) {
        function usable(entry) {
            if (!entry || typeof entry !== 'object') return '';
            return typeof entry.plainLyrics === 'string' ? entry.plainLyrics.trim() : '';
        }
        if (Array.isArray(payload)) {
            for (var i = 0; i < payload.length; i++) {
                var text = usable(payload[i]);
                if (text) return text;
            }
            return '';
        }
        return usable(payload);
    }

    // yt-dlp --print-json metadata: prefer the structured
    // artist/track fields (music uploads carry them) over
    // scraping "Artist - Title" out of the video title. The
    // first Creator use prefilled NOTHING; this is the fix.
    function guessFromVideoInfo(meta) {
        if (!meta || typeof meta !== 'object') return { artist: '', title: '' };
        var track = typeof meta.track === 'string' ? meta.track.trim() : '';
        var artist = typeof meta.artist === 'string' ? meta.artist.replace(/\s+-\s+Topic\s*$/i, '').trim() : '';
        if (track && artist) return { artist: artist, title: cleanVideoTitle(track) };
        var guess = guessArtistTitle(meta.title || '', meta.uploader || meta.channel || '');
        if (track && !guess.title) guess.title = cleanVideoTitle(track);
        if (artist && !guess.artist) guess.artist = artist;
        return guess;
    }

    // --- Word timing model ----------------------------------------------
    // ONE model (Creator spec, Dec 7 2026) drives the tap
    // performance, the post-pass drag editor, the studio preview
    // and the .cdg render: lines of words, each word
    // { text, start, end } in seconds (null = untimed). Tap
    // semantics: keydown stamps the NEXT word's start, keyup
    // ends that word's hold (its end). Drag editing moves a
    // word's start or end edge, clamped so a word can never
    // cross its neighbours. Enhanced LRC carries the model:
    // [mm:ss.xx] line tag, then <mm:ss.xx>word ... and a
    // trailing <mm:ss.xx> end tag.
    function roundCentis(t) { return Math.round((Number(t) || 0) * 100) / 100; }

    function createWordSession(lyricsText) {
        var lines = splitLyricLines(lyricsText).map(function (text) {
            return {
                text: text,
                words: text ? text.split(/\s+/).filter(Boolean).map(function (w) { return { text: w, start: null, end: null }; }) : []
            };
        });
        return { lines: lines };
    }

    function nextWordPos(session) {
        for (var li = 0; li < session.lines.length; li++) {
            var words = session.lines[li].words;
            for (var wi = 0; wi < words.length; wi++) if (words[wi].start === null) return { line: li, word: wi };
        }
        return null;
    }

    // The latest time committed anywhere in the model. Taps
    // never stamp earlier than this: a performance cannot run
    // backwards.
    function wordSessionFloor(session) {
        var floor = 0;
        session.lines.forEach(function (line) {
            line.words.forEach(function (word) {
                if (word.start !== null) floor = Math.max(floor, word.start);
                if (word.end !== null) floor = Math.max(floor, word.end);
            });
        });
        return floor;
    }

    function wordTapDown(session, timeSec) {
        var pos = nextWordPos(session);
        if (!pos) return null;
        var t = roundCentis(Math.max(0, Number(timeSec) || 0, wordSessionFloor(session)));
        session.lines[pos.line].words[pos.word].start = t;
        return pos;
    }

    // The word currently "held": the last word with a start
    // but no end yet.
    function heldWordPos(session) {
        var held = null;
        session.lines.forEach(function (line, li) {
            line.words.forEach(function (word, wi) {
                if (word.start !== null && word.end === null) held = { line: li, word: wi };
            });
        });
        return held;
    }

    function wordTapUp(session, timeSec) {
        var pos = heldWordPos(session);
        if (!pos) return null;
        var word = session.lines[pos.line].words[pos.word];
        word.end = roundCentis(Math.max(Number(timeSec) || 0, word.start));
        return pos;
    }

    // Drag one edge ('start' | 'end') of one word. A start
    // cannot pass the previous word's end (or start) nor its
    // own end; an end cannot pass its own start nor the next
    // word's start. Returns the applied value, or null when
    // the word is not draggable yet (untimed).
    function moveWordEdge(session, lineIdx, wordIdx, edge, timeSec) {
        var line = session.lines[lineIdx];
        if (!line) return null;
        var word = line.words[wordIdx];
        if (!word || word.start === null) return null;
        var prev = line.words[wordIdx - 1] || null;
        var next = line.words[wordIdx + 1] || null;
        var t = roundCentis(Math.max(0, Number(timeSec) || 0));
        if (edge === 'start') {
            var lo = prev ? (prev.end !== null ? prev.end : prev.start) : 0;
            var hi = word.end !== null ? word.end : (next && next.start !== null ? next.start : Infinity);
            if (!isFinite(hi)) hi = Math.max(lo, t);
            word.start = Math.min(Math.max(t, lo), hi);
            return word.start;
        }
        if (edge === 'end') {
            var hi2 = next && next.start !== null ? next.start : Infinity;
            word.end = isFinite(hi2) ? Math.min(Math.max(t, word.start), hi2) : Math.max(t, word.start);
            return word.end;
        }
        return null;
    }

    // Clamp a whole-block shift so the span [start, end] stays
    // inside [0, durationSec] (no upper clamp when no duration
    // is given). Returns the delta that can actually apply.
    function clampShift(deltaSec, start, end, durationSec) {
        var d = Number(deltaSec) || 0;
        if (start + d < 0) d = -start;
        if (durationSec !== null && durationSec !== undefined && end + d > durationSec) d = durationSec - end;
        return d;
    }

    // Shift ONE whole word by delta seconds, its duration
    // preserved (Bruce, Dec 9, 2026: dragging a block's body
    // should move the block, not just trim its edges). Returns
    // the applied delta (after clamping), or null when the
    // word is untimed — an estimated word is stamped real by
    // the caller first, the same rule as edge grabs.
    function moveWordBlock(session, lineIdx, wordIdx, deltaSec, durationSec) {
        var line = session.lines[lineIdx];
        if (!line) return null;
        var word = line.words[wordIdx];
        if (!word || word.start === null) return null;
        var end = word.end !== null ? word.end : word.start;
        var d = clampShift(deltaSec, word.start, end, durationSec);
        word.start = roundCentis(word.start + d);
        word.end = roundCentis(end + d);
        return roundCentis(d);
    }

    // Shift EVERY timed word of a line by the same delta, so
    // the line's whole span moves with its internal spacing
    // intact. Untimed words stay untimed. Returns the applied
    // delta, or null when the line has no timed words.
    function moveLineBy(session, lineIdx, deltaSec, durationSec) {
        var line = session.lines[lineIdx];
        if (!line) return null;
        var span = wordLineTiming(session, lineIdx);
        if (!span) return null;
        var d = clampShift(deltaSec, span.start, span.end, durationSec);
        line.words.forEach(function (word) {
            if (word.start === null) return;
            word.start = roundCentis(word.start + d);
            if (word.end !== null) word.end = roundCentis(word.end + d);
        });
        return roundCentis(d);
    }

    // Line timing derived from its words: first word's start,
    // last timed word's end (or its start). Null when no word
    // on the line is timed.
    function wordLineTiming(session, lineIdx) {
        var line = session.lines[lineIdx];
        if (!line) return null;
        var start = null, end = null;
        for (var i = 0; i < line.words.length; i++) {
            var word = line.words[i];
            if (word.start !== null) {
                if (start === null) start = word.start;
                end = word.end !== null ? word.end : word.start;
            }
        }
        return start === null ? null : { start: start, end: end };
    }

    function formatLrcTimeInner(sec) {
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

    // Enhanced LRC from the word model. Lines with NO timed
    // word are dropped and counted (same contract as buildLrc:
    // an untimed line cannot be shown in sync). Untimed words
    // inside a timed line keep their text without a tag;
    // renderers interpolate.
    function buildEnhancedLrc(session, meta) {
        meta = meta || {};
        var out = [];
        if (meta.artist) out.push('[ar:' + String(meta.artist).replace(/[\[\]]/g, '') + ']');
        if (meta.title) out.push('[ti:' + String(meta.title).replace(/[\[\]]/g, '') + ']');
        out.push('[by:Karaoke Creator]');
        var dropped = 0;
        session.lines.forEach(function (line, li) {
            if (!line.words.length) return;
            var timing = wordLineTiming(session, li);
            if (!timing) { dropped++; return; }
            var parts = [];
            line.words.forEach(function (word) {
                parts.push((word.start !== null ? '<' + formatLrcTimeInner(word.start) + '>' : '') + word.text);
            });
            if (timing.end !== null && timing.end > timing.start) parts.push('<' + formatLrcTimeInner(timing.end) + '>');
            out.push('[' + formatLrcTimeInner(timing.start) + ']' + parts.join(' '));
        });
        return { lrc: out.join('\n') + '\n', dropped: dropped };
    }

    function parseLrcTimeTag(tag) {
        var m = /^(\d+):(\d+(?:\.\d+)?)$/.exec(String(tag || '').trim());
        if (!m) return null;
        return roundCentis(parseInt(m[1], 10) * 60 + parseFloat(m[2]));
    }

    // Parse plain OR enhanced LRC back into the word model
    // (the studio's "load timings from the LRC text" path).
    // Word ends come from the next word's start or the
    // trailing end tag; a plain line stamps only its first
    // word, like the line-level model did.
    function parseEnhancedLrc(text) {
        var session = { lines: [] };
        String(text || '').split(/\r?\n/).forEach(function (raw) {
            var line = raw.trim();
            if (!line) return;
            if (/^\[(ar|ti|al|by|offset|re|ve):/i.test(line)) return;
            var lineTag = /^\[(\d+:\d+(?:\.\d+)?)\]/.exec(line);
            var rest = lineTag ? line.slice(lineTag[0].length) : line;
            if (!rest.trim() && !lineTag) return;
            var words = [];
            var tokenRe = /<(\d+:\d+(?:\.\d+)?)>|([^<>]+)/g;
            var pendingStart = null, lastTag = null, m;
            while ((m = tokenRe.exec(rest)) !== null) {
                if (m[1] !== undefined) { pendingStart = parseLrcTimeTag(m[1]); lastTag = pendingStart; continue; }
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
            if (lineTag && words.length && words[0].start === null) words[0].start = parseLrcTimeTag(lineTag[1]);
            session.lines.push({ text: words.map(function (w) { return w.text; }).join(' '), words: words });
        });
        return session;
    }

    // --- CDG package ------------------------------------------------------
    // A created track ships as ONE zip holding "<base>.mp3"
    // (128 kbps) and "<base>.cdg" side by side, base =
    // "Custom - Artist - Title", disc ID "Custom" (Creator
    // spec, Dec 7 2026; the shape of the reference commercial
    // packages). The zip writer is a minimal STORE (no
    // compression) writer: deterministic and dependency-free.
    function cdgPackageBase(artist, title) {
        return 'Custom - ' + trackFileBase(artist, title);
    }

    var CRC32_TABLE = (function () {
        var table = [];
        for (var n = 0; n < 256; n++) {
            var c = n;
            for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
            table[n] = c >>> 0;
        }
        return table;
    })();

    function crc32(bytes) {
        var crc = 0xFFFFFFFF;
        for (var i = 0; i < bytes.length; i++) crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
        return (crc ^ 0xFFFFFFFF) >>> 0;
    }

    function zipEntryBytes(data) {
        if (data instanceof Uint8Array) return data;
        if (typeof data === 'string') return new TextEncoder().encode(data);
        if (typeof Buffer !== 'undefined' && Buffer.isBuffer && Buffer.isBuffer(data)) return new Uint8Array(data);
        if (data && data.byteLength !== undefined) return new Uint8Array(data);
        return new Uint8Array(0);
    }

    // entries: [{ name, data }] -> Uint8Array zip (STORE).
    function buildZipStore(entries) {
        var chunks = [], central = [], offset = 0;
        function push(bytes) { chunks.push(bytes); offset += bytes.length; }
        (entries || []).forEach(function (entry) {
            var nameBytes = new TextEncoder().encode(entry.name);
            var data = zipEntryBytes(entry.data);
            var crc = crc32(data);
            var local = new DataView(new ArrayBuffer(30));
            local.setUint32(0, 0x04034b50, true);
            local.setUint16(4, 20, true);
            local.setUint16(6, 0x0800, true);
            local.setUint16(8, 0, true);
            local.setUint16(10, 0, true);
            local.setUint16(12, 0x21, true);
            local.setUint32(14, crc, true);
            local.setUint32(18, data.length, true);
            local.setUint32(22, data.length, true);
            local.setUint16(26, nameBytes.length, true);
            local.setUint16(28, 0, true);
            var localOffset = offset;
            push(new Uint8Array(local.buffer)); push(nameBytes); push(data);
            var cen = new DataView(new ArrayBuffer(46));
            cen.setUint32(0, 0x02014b50, true);
            cen.setUint16(4, 20, true);
            cen.setUint16(6, 20, true);
            cen.setUint16(8, 0x0800, true);
            cen.setUint16(10, 0, true);
            cen.setUint16(12, 0, true);
            cen.setUint16(14, 0x21, true);
            cen.setUint32(16, crc, true);
            cen.setUint32(20, data.length, true);
            cen.setUint32(24, data.length, true);
            cen.setUint16(28, nameBytes.length, true);
            cen.setUint32(42, localOffset, true);
            central.push({ header: new Uint8Array(cen.buffer), nameBytes: nameBytes });
        });
        var centralStart = offset;
        central.forEach(function (c) { push(c.header); push(c.nameBytes); });
        var end = new DataView(new ArrayBuffer(22));
        end.setUint32(0, 0x06054b50, true);
        end.setUint16(8, entries.length, true);
        end.setUint16(10, entries.length, true);
        end.setUint32(12, offset - centralStart, true);
        end.setUint32(16, centralStart, true);
        push(new Uint8Array(end.buffer));
        var out = new Uint8Array(offset), at = 0;
        chunks.forEach(function (chunk) { out.set(chunk, at); at += chunk.length; });
        return out;
    }

    // --- Tool Dependencies -------------------------------------------------
    // The toolchain is NEVER installed automatically and never
    // folded into the app image (Creator spec, Dec 7 2026). The
    // studio's Tool Dependencies panel shows the minimum
    // requirements check FIRST (floor: 4 GB RAM, 2 CPU cores,
    // 5 GB free disk, measured against the actual machine) and
    // only proceeds when the machine clears it. Machines below
    // the floor lose the Creator nav button; the Creator then
    // lives in Owner Settings (placement 'owner-settings').
    var CREATOR_MINIMUMS = { ramBytes: 4 * 1024 * 1024 * 1024, cpus: 2, diskFreeBytes: 5 * 1024 * 1024 * 1024 };

    function checkRequirements(system) {
        var s = system || {};
        var checks = [
            { key: 'ram', label: 'RAM', need: CREATOR_MINIMUMS.ramBytes, have: typeof s.totalMemBytes === 'number' ? s.totalMemBytes : null, unit: 'bytes' },
            { key: 'cpus', label: 'CPU cores', need: CREATOR_MINIMUMS.cpus, have: typeof s.cpuCount === 'number' ? s.cpuCount : null, unit: 'count' },
            { key: 'disk', label: 'Free disk', need: CREATOR_MINIMUMS.diskFreeBytes, have: typeof s.diskFreeBytes === 'number' ? s.diskFreeBytes : null, unit: 'bytes' }
        ];
        checks.forEach(function (c) { c.ok = c.have !== null && c.have >= c.need; });
        return {
            checks: checks,
            meetsMinimums: checks.every(function (c) { return c.ok; }),
            known: checks.every(function (c) { return c.have !== null; })
        };
    }

    return {
        parseYouTubeId: parseYouTubeId,
        isYouTubeUrl: isYouTubeUrl,
        cleanVideoTitle: cleanVideoTitle,
        guessArtistTitle: guessArtistTitle,
        lyricsUsable: lyricsUsable,
        uppercaseLyrics: uppercaseLyrics,
        foldOcrText: foldOcrText,
        lyricSimilarity: lyricSimilarity,
        levenshtein: levenshtein,
        detectLineEvents: detectLineEvents,
        matchOcrEvents: matchOcrEvents,
        splitLyricLines: splitLyricLines,
        trackFileBase: trackFileBase,
        parseLrclibLyrics: parseLrclibLyrics,
        guessFromVideoInfo: guessFromVideoInfo,
        createWordSession: createWordSession,
        nextWordPos: nextWordPos,
        heldWordPos: heldWordPos,
        wordTapDown: wordTapDown,
        wordTapUp: wordTapUp,
        moveWordEdge: moveWordEdge,
        moveWordBlock: moveWordBlock,
        moveLineBy: moveLineBy,
        wordLineTiming: wordLineTiming,
        buildEnhancedLrc: buildEnhancedLrc,
        parseEnhancedLrc: parseEnhancedLrc,
        cdgPackageBase: cdgPackageBase,
        roundCentis: roundCentis,
        crc32: crc32,
        buildZipStore: buildZipStore,
        CREATOR_MINIMUMS: CREATOR_MINIMUMS,
        checkRequirements: checkRequirements,
    };
});
