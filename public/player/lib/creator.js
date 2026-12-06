// Karaoke Creator shared logic (v3.9.65, Creator studio).
// Pure JS, no dependencies, UMD like the other player libs:
// the server requires it for the Genius response parsing and
// lyrics extraction, the dashboard studio loads it for the
// tap-sync session and LRC building, and the Node test suite
// requires it directly. Process boundaries (yt-dlp, Demucs,
// the Genius HTTP calls themselves) live in server.js; every
// function here is deterministic and side-effect free.
//
// The Creator flow (Bruce, Dec 6 2026): paste a YouTube link,
// extract the audio on the server, press "Remove vocals" for
// stem separation (quality over speed), import PLAIN lyrics
// from a Genius search (there is deliberately no pre-synced
// lyrics step), then tap-sync those lyrics against the
// instrumental to build the synced LRC the track ships with.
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

    // --- Genius ----------------------------------------------------------

    // The Genius search endpoint answers
    // { response: { hits: [ { result: { id, title,
    // primary_artist: { name }, url, ... } } ] } }.
    // Keep only song results with a page URL; the lyrics step
    // fetches that page (server-side) and extracts the text.
    function parseGeniusSearch(json) {
        var hits = (json && json.response && Array.isArray(json.response.hits)) ? json.response.hits : [];
        var out = [];
        for (var i = 0; i < hits.length; i++) {
            var r = hits[i] && hits[i].result;
            if (!r || !r.url) continue;
            var hitType = (hits[i] && hits[i].type) || r.type;
            if (hitType && hitType !== 'song') continue;
            out.push({
                id: r.id || 0,
                title: String(r.title || '').trim(),
                artist: String((r.primary_artist && r.primary_artist.name) || '').trim(),
                url: String(r.url)
            });
        }
        return out;
    }

    // Only genuine Genius song pages may be fetched for lyrics:
    // the URL comes back from search results a host picks, and
    // the server must never be turned into a general fetcher.
    function isGeniusSongUrl(url) {
        try {
            var u = new URL(String(url || ''));
            return u.protocol === 'https:' && (u.hostname === 'genius.com' || u.hostname === 'www.genius.com');
        } catch (e) {
            return false;
        }
    }

    // --- Token-free lyrics web search ----------------------------------
    // The default lyrics path needs no API key: a web search
    // for "<artist> <title> lyrics" (DuckDuckGo's HTML
    // endpoint tolerates this; Google does not), then fetch
    // the best lyrics page and extract the text. These are
    // the pure pieces; server.js does the fetching.

    // Result links out of a DuckDuckGo HTML results page.
    // Result anchors carry class "result__a" and an href that
    // is either the target itself or a /l/?uddg=<encoded>
    // redirect. Returns the decoded target URLs in result
    // order, deduped.
    function parseSearchResults(html) {
        var out = [];
        var seen = Object.create(null);
        var re = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"/g;
        var m;
        var text = String(html || '');
        while ((m = re.exec(text)) !== null) {
            var href = decodeEntities(m[1]);
            var target = href;
            var uddg = href.match(/[?&]uddg=([^&]+)/);
            if (uddg) {
                try { target = decodeURIComponent(uddg[1]); } catch (e) { continue; }
            }
            if (!/^https?:\/\//i.test(target)) continue;
            if (seen[target]) continue;
            seen[target] = true;
            out.push(target);
        }
        return out;
    }

    // Lyrics sites worth fetching, best first. Genius pages
    // are directly fetchable once the URL is known (no token
    // needed for the page itself), and the other big lyrics
    // sites have stable page shapes the extractors know.
    var LYRICS_HOSTS = [
        'genius.com', 'www.genius.com',
        'musixmatch.com', 'www.musixmatch.com',
        'azlyrics.com', 'www.azlyrics.com',
        'lyrics.com', 'www.lyrics.com',
        'songlyrics.com', 'www.songlyrics.com',
        'lyricsmode.com', 'www.lyricsmode.com',
        'metrolyrics.com', 'www.metrolyrics.com'
    ];
    function isLyricsHostUrl(url) {
        try {
            var u = new URL(String(url || ''));
            return (u.protocol === 'https:' || u.protocol === 'http:') && LYRICS_HOSTS.indexOf(u.hostname) >= 0;
        } catch (e) {
            return false;
        }
    }

    // Order candidates for fetching: known lyrics hosts
    // first (in LYRICS_HOSTS order), everything else after,
    // stable within each group.
    function rankLyricsCandidates(urls) {
        function rank(u) {
            try {
                var i = LYRICS_HOSTS.indexOf(new URL(u).hostname);
                return i >= 0 ? i : LYRICS_HOSTS.length;
            } catch (e) {
                return LYRICS_HOSTS.length + 1;
            }
        }
        return (urls || []).map(function (u, i) { return { u: u, i: i, r: rank(u) }; })
            .sort(function (a, b) { return (a.r - b.r) || (a.i - b.i); })
            .map(function (x) { return x.u; });
    }

    // A fetched page counts as lyrics when the extraction has
    // at least a few full lines: it filters out search-result
    // stubs, consent walls, and 200-but-empty page shapes.
    function lyricsUsable(text) {
        var lines = String(text || '').split('\n').filter(function (l) { return l.trim().length > 0; });
        return lines.length >= 4 && String(text || '').trim().length >= 40;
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

    // The whole draft: a tap-sync session for the known
    // lyrics with the matched stamps applied, plus the
    // report the studio shows. usable means at least two
    // lines got confident stamps; below that the draft is
    // not worth loading and the host falls back to tap sync
    // with nothing lost.
    function buildAutoSyncSession(knownText, observations) {
        var session = createTapSession(knownText);
        var events = detectLineEvents(observations);
        var m = matchOcrEvents(events, session.lines);
        Object.keys(m.stamps).forEach(function (k) { session.stamps[k] = m.stamps[k]; });
        return {
            lines: session.lines,
            stamps: session.stamps,
            matched: m.matched,
            unmatchedOcr: m.unmatchedOcr,
            unmatchedLines: m.unmatchedLines,
            usable: m.matched.length >= 2
        };
    }

    function stripToLines(html) {
        var body = String(html || '');
        body = body.replace(/<script[\s\S]*?<\/script>/gi, ' ');
        body = body.replace(/<style[\s\S]*?<\/style>/gi, ' ');
        body = body.replace(/<!--[\s\S]*?-->/g, ' ');
        body = body.replace(/<br\s*\/?>/gi, '\n');
        body = body.replace(/<\/(p|div|li|h\d|tr)>/gi, '\n');
        body = body.replace(/<[^>]+>/g, '');
        return decodeEntities(body);
    }

    // Generic fallback: the lyrics are the densest run of
    // consecutive non-empty lines on the page (nav and footer
    // lines are short and broken up by blanks; lyric blocks
    // run long). Returns '' when no run looks like lyrics.
    function extractLyricsGeneric(html) {
        var lines = stripToLines(html).split('\n').map(function (l) { return l.trim(); });
        var best = [], run = [];
        for (var i = 0; i <= lines.length; i++) {
            if (i < lines.length && lines[i]) { run.push(lines[i]); continue; }
            if (run.length > best.length) best = run;
            run = [];
        }
        var text = best.join('\n');
        return lyricsUsable(text) ? text : '';
    }

    // Extract the plain lyrics from a fetched lyrics page.
    // Site-shaped extractors first (picked by page content,
    // not just host, so a Genius-shaped page extracts the
    // same wherever it was served from), then the generic
    // block extraction. Returns '' when nothing usable is
    // on the page.
    function extractLyricsFromPage(html) {
        var text = String(html || '');
        if (text.indexOf('data-lyrics-container') >= 0) {
            var g = extractGeniusLyrics(text);
            if (lyricsUsable(g)) return g;
        }
        // Musixmatch: the lyric body lives in
        // mxm-lyrics__content spans.
        if (text.indexOf('mxm-lyrics__content') >= 0 || text.indexOf('lyrics__content__ok') >= 0) {
            var parts = [];
            var re = /<span[^>]*class="[^"]*(?:mxm-lyrics__content|lyrics__content__ok)[^"]*"[^>]*>([\s\S]*?)<\/span>/g;
            var m;
            while ((m = re.exec(text)) !== null) parts.push(m[1]);
            if (parts.length) {
                var mm = stripToLines(parts.join('\n')).split('\n').map(function (l) { return l.trim(); }).filter(Boolean).join('\n');
                if (lyricsUsable(mm)) return mm;
            }
        }
        // AZLyrics: the lyrics sit in the bare div after the
        // "Usage of azlyrics.com content" comment.
        var az = text.match(/Usage of azlyrics\.com content[\s\S]*?<div[^>]*>([\s\S]*?)<\/div>/);
        if (az) {
            var azText = stripToLines(az[1]).split('\n').map(function (l) { return l.trim(); }).filter(Boolean).join('\n');
            if (lyricsUsable(azText)) return azText;
        }
        return extractLyricsGeneric(text);
    }

    function decodeEntities(s) {
        return String(s || '')
            .replace(/&amp;/g, '&')
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&quot;/g, '"')
            .replace(/&#x27;|&#39;|&apos;/g, "'")
            .replace(/&#x2F;/g, '/')
            .replace(/&nbsp;/g, ' ');
    }

    // Genius pages carry the lyrics in one or more
    // <div data-lyrics-container="true"> blocks: lines are
    // separated by <br>, inline tags (links, italics) wrap some
    // words, and section headers arrive as [Verse], [Chorus]
    // lines, which the tap-sync editor keeps as unsung marker
    // lines the host can leave unstamped or delete. Returns ''
    // when no container is found (the page shape changed, or
    // the song is instrumental / not yet transcribed).
    function extractGeniusLyrics(html) {
        var text = String(html || '');
        var blocks = [];
        var re = /<div[^>]*data-lyrics-container="true"[^>]*>([\s\S]*?)<\/div>/g;
        var m;
        while ((m = re.exec(text)) !== null) blocks.push(m[1]);
        if (!blocks.length) return '';
        var body = blocks.join('\n');
        body = body.replace(/<br\s*\/?>/gi, '\n');
        body = body.replace(/<[^>]+>/g, '');
        body = decodeEntities(body);
        var lines = body.split('\n').map(function (l) { return l.replace(/\s+$/g, '').trim(); });
        // Drop the leading "Contributor" / "Translations" chrome
        // Genius prepends inside the first container, and any
        // trailing embed prompt.
        while (lines.length && (/^\d+\s+Contributors?$/.test(lines[0]) || /^Translations$/i.test(lines[0]) || lines[0] === '')) lines.shift();
        while (lines.length && (lines[lines.length - 1] === '' || /^Embed$/i.test(lines[lines.length - 1]) || /You might also like/i.test(lines[lines.length - 1]))) lines.pop();
        return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
    }

    // --- Tap sync --------------------------------------------------------

    // A tap-sync session: the lyric lines (blank lines are
    // spacing, never stamped) and one stamp (seconds) or null
    // per line. tap() stamps the next unstamped non-blank line;
    // undo() clears the last stamp. The session is a plain
    // object so the studio can keep it in a variable and the
    // tests can drive it without a DOM.
    function splitLyricLines(lyricsText) {
        return String(lyricsText || '').replace(/\r\n?/g, '\n').split('\n').map(function (l) { return l.trim(); });
    }

    function createTapSession(lyricsText) {
        var lines = splitLyricLines(lyricsText);
        return { lines: lines, stamps: lines.map(function () { return null; }) };
    }

    function nextTapIndex(session) {
        for (var i = 0; i < session.lines.length; i++) {
            if (session.lines[i] && session.stamps[i] === null) return i;
        }
        return -1;
    }

    // Stamp the next line at timeSec (playback position when
    // the host tapped). Stamps are clamped to be non-decreasing:
    // a late double-tap can never move a line before the
    // previous one. Returns the stamped index, or -1 when every
    // line is stamped.
    function tap(session, timeSec) {
        var idx = nextTapIndex(session);
        if (idx < 0) return -1;
        var t = Math.max(0, Number(timeSec) || 0);
        for (var i = idx - 1; i >= 0; i--) {
            if (session.stamps[i] !== null) { t = Math.max(t, session.stamps[i]); break; }
        }
        session.stamps[idx] = Math.round(t * 100) / 100;
        return idx;
    }

    function undoTap(session) {
        for (var i = session.stamps.length - 1; i >= 0; i--) {
            if (session.stamps[i] !== null) { session.stamps[i] = null; return i; }
        }
        return -1;
    }

    function tapProgress(session) {
        var total = 0, done = 0;
        for (var i = 0; i < session.lines.length; i++) {
            if (!session.lines[i]) continue;
            total++;
            if (session.stamps[i] !== null) done++;
        }
        return { stamped: done, total: total, complete: total > 0 && done === total };
    }

    // [mm:ss.xx], the LRC convention lib/lrc.js parses.
    function formatLrcTime(sec) {
        var t = Math.max(0, Number(sec) || 0);
        var min = Math.floor(t / 60);
        var s = t - min * 60;
        var whole = Math.floor(s);
        var cs = Math.round((s - whole) * 100);
        if (cs === 100) { whole += 1; cs = 0; }
        if (whole === 60) { min += 1; whole = 0; }
        function pad(n) { return (n < 10 ? '0' : '') + n; }
        return '[' + pad(min) + ':' + pad(whole) + '.' + pad(cs) + ']';
    }

    // The synced LRC for a finished session: metadata headers
    // (the player's parser skips them), one tagged line per
    // stamped lyric line. Unstamped non-blank lines are left
    // out and counted in `dropped`, so the caller can warn
    // instead of silently shipping a partial sync.
    function buildLrc(session, meta) {
        meta = meta || {};
        var out = [];
        if (meta.artist) out.push('[ar:' + String(meta.artist).replace(/[\[\]]/g, '') + ']');
        if (meta.title) out.push('[ti:' + String(meta.title).replace(/[\[\]]/g, '') + ']');
        out.push('[by:Karaoke Creator]');
        var dropped = 0;
        for (var i = 0; i < session.lines.length; i++) {
            var line = session.lines[i];
            if (!line) continue;
            if (session.stamps[i] === null) { dropped++; continue; }
            out.push(formatLrcTime(session.stamps[i]) + line);
        }
        return { lrc: out.join('\n') + '\n', dropped: dropped };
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

    // Creator capability summary (PR F rider 5): one plain
    // line naming every tool as available or missing, plus a
    // warning sentence when anything is missing, so the studio
    // can show it BEFORE accepting work. Accepts the server
    // report shape { tools: [{label, available}], ... }.
    function capabilitySummary(cap) {
        var tools = (cap && cap.tools) || [];
        if (!tools.length) return 'Creator tools: status unknown.';
        var parts = tools.map(function (t) {
            return t.label + (t.available ? ' available' : ' MISSING');
        });
        var missing = tools.filter(function (t) { return !t.available; })
            .map(function (t) { return t.label; });
        var line = 'Creator tools: ' + parts.join(', ') + '.';
        if (missing.length) {
            line += ' Missing tools must be installed on the server before that step can run: ' + missing.join(', ') + '.';
        }
        return line;
    }

    // --- Safe save (v3.9.67 review P1 #1) --------------------------------
    // The save identity, collision plan, concurrency guard and
    // the two-file write itself. Unlike the helpers above these
    // touch the drive, but only through the directory handle the
    // caller passes in, so tests drive them with a fake folder.
    // Rules: detect a collision BEFORE writing anything, never
    // overwrite without an explicit host confirmation, keep ONE
    // library ID across retries of the same save, block a second
    // save while one is in flight, and never publish (publish:
    // false) when the LRC write fails after the MP3 succeeded.

    // One ID per (job, file base): a retry reuses the stored ID,
    // a different job or name mints a fresh one via makeId.
    function resolveCreatorSaveId(state, key, makeId) {
        state = state || {};
        if (state.saveId && state.saveKey === key) return state.saveId;
        var id = makeId();
        state.saveId = id;
        state.saveKey = key;
        return id;
    }

    function tryBeginCreatorSave(state) {
        if (!state || state.saving) return false;
        state.saving = true;
        return true;
    }

    function endCreatorSave(state) {
        if (state) state.saving = false;
    }

    function planCreatorSave(existing, confirmedReplace) {
        var collision = !!(existing && (existing.mp3 || existing.lrc));
        if (!collision) return { action: 'write', collision: false, needsConfirmation: false };
        if (confirmedReplace) return { action: 'replace', collision: true, needsConfirmation: false };
        return { action: 'blocked', collision: true, needsConfirmation: true };
    }

    function shouldPublishCreatorSave(result) {
        return !!(result && result.ok && result.mp3Written && result.lrcWritten);
    }

    async function driveFileExists(dir, name) {
        try {
            await dir.getFileHandle(name);
            return true;
        } catch (e) {
            if (e && (e.name === 'NotFoundError' || e.code === 8)) return false;
            // Some implementations surface a plain not-found message.
            if (e && /not found|notfound|no such file/i.test(String(e.message || e))) return false;
            throw e;
        }
    }

    async function writeOneDriveFile(dir, name, data) {
        var handle = await dir.getFileHandle(name, { create: true });
        var writable = await handle.createWritable();
        try {
            await writable.write(data);
        } catch (e) {
            try { await writable.close(); } catch (ignored) {}
            throw e;
        }
        await writable.close();
    }

    // Writes base + '.mp3' then base + '.lrc' (names overridable
    // via options.mp3Name / options.lrcName). options.confirmReplace
    // may be a boolean or a (possibly async) function called with
    // the collision details; anything falsy blocks the write
    // before a single byte lands. The result's `publish` flag is
    // the ONLY signal the caller may use to publish the library
    // record: it is true solely when both files are on the drive.
    async function writeCreatorTrackFiles(dir, base, mp3Data, lrcText, options) {
        options = options || {};
        var mp3Name = options.mp3Name || (base + '.mp3');
        var lrcName = options.lrcName || (base + '.lrc');
        var existing = {
            mp3: await driveFileExists(dir, mp3Name),
            lrc: await driveFileExists(dir, lrcName)
        };
        var confirmed = options.confirmReplace;
        if (typeof confirmed === 'function') {
            confirmed = planCreatorSave(existing, false).needsConfirmation
                ? await confirmed({ base: base, mp3Name: mp3Name, lrcName: lrcName, existingMp3: existing.mp3, existingLrc: existing.lrc })
                : true;
        }
        var plan = planCreatorSave(existing, !!confirmed);
        if (plan.action === 'blocked') {
            return { ok: false, blocked: true, collision: true, needsConfirmation: true, publish: false, mp3Written: false, lrcWritten: false, wrote: [], existing: existing,
                error: mp3Name + ' / ' + lrcName + ' already exist on the drive and were not overwritten.' };
        }
        try {
            await writeOneDriveFile(dir, mp3Name, mp3Data);
        } catch (e) {
            return { ok: false, incomplete: false, publish: false, mp3Written: false, lrcWritten: false, wrote: [], existing: existing, error: e };
        }
        try {
            await writeOneDriveFile(dir, lrcName, lrcText);
        } catch (e) {
            return { ok: false, incomplete: true, publish: false, mp3Written: true, lrcWritten: false, wrote: [mp3Name], existing: existing, error: e,
                message: 'Incomplete save: ' + mp3Name + ' was written to the drive, but ' + lrcName + ' failed, so the track was NOT added to the library.' };
        }
        return { ok: true, collision: plan.collision, publish: true, mp3Written: true, lrcWritten: true, wrote: [mp3Name, lrcName], existing: existing };
    }

    return {
        parseYouTubeId: parseYouTubeId,
        isYouTubeUrl: isYouTubeUrl,
        cleanVideoTitle: cleanVideoTitle,
        guessArtistTitle: guessArtistTitle,
        parseGeniusSearch: parseGeniusSearch,
        isGeniusSongUrl: isGeniusSongUrl,
        extractGeniusLyrics: extractGeniusLyrics,
        parseSearchResults: parseSearchResults,
        LYRICS_HOSTS: LYRICS_HOSTS,
        isLyricsHostUrl: isLyricsHostUrl,
        rankLyricsCandidates: rankLyricsCandidates,
        lyricsUsable: lyricsUsable,
        extractLyricsFromPage: extractLyricsFromPage,
        foldOcrText: foldOcrText,
        lyricSimilarity: lyricSimilarity,
        detectLineEvents: detectLineEvents,
        matchOcrEvents: matchOcrEvents,
        buildAutoSyncSession: buildAutoSyncSession,
        splitLyricLines: splitLyricLines,
        createTapSession: createTapSession,
        nextTapIndex: nextTapIndex,
        tap: tap,
        undoTap: undoTap,
        tapProgress: tapProgress,
        formatLrcTime: formatLrcTime,
        buildLrc: buildLrc,
        trackFileBase: trackFileBase,
        capabilitySummary: capabilitySummary,
        resolveCreatorSaveId: resolveCreatorSaveId,
        tryBeginCreatorSave: tryBeginCreatorSave,
        endCreatorSave: endCreatorSave,
        planCreatorSave: planCreatorSave,
        shouldPublishCreatorSave: shouldPublishCreatorSave,
        writeCreatorTrackFiles: writeCreatorTrackFiles
    };
});
