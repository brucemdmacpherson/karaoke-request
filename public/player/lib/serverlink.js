// Server link for the browser player. Talks to the request
// server with the host's own admin token (the same token the
// dashboard uses), so there is no separate player token. Polls
// every 2 seconds: pushes the queue/now-playing/pitch state,
// picks up pending singer requests + host commands, and acks
// what the player applied. The mirrored catalog and the library
// backup are too big for one JSON body (the server caps bodies
// at 2 MB), so they upload in chunks. Real library rows are
// bigger than the design assumed (long file paths and titles),
// so a 5000-record chunk can exceed 2 MB and the server rejects
// it with a 413 before the route handler runs. Chunking is
// therefore byte-aware: a chunk is cut when the next record
// would push its JSON past ~1.5 MB, well under the limit even
// with the request envelope around it. The record count stays
// as a secondary ceiling.
// Routine library backup sync is NOT the chunked snapshot:
// the app tracks the records it changed since the last
// acknowledged sync and this link pushes only those to the
// server's player-backup-delta endpoint (which journals them
// server-side without touching the base backup file). The
// chunked full snapshot remains for first sync, recovery and
// the host's manual "Back up now".
// Pure JS + fetch; UMD like the other libs so the Node harness
// can load it (fetch/BroadcastChannel are only touched at run
// time, behind typeof guards).
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeServerLink = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    // The admin fetch contract is the shared one
    // (lib/apiclient.js, Dec 14, 2026 consolidation, Phase 2).
    var ApiClient = null;
    try { ApiClient = (typeof globalThis !== 'undefined' ? globalThis : self).KaraokeApi || null; } catch (e) { ApiClient = null; }
    if (!ApiClient && typeof require === 'function') {
        try { ApiClient = require('./apiclient.js'); } catch (e) { ApiClient = null; }
    }
    if (!ApiClient) throw new Error('KaraokeApi (lib/apiclient.js) must load before lib/serverlink.js');

    var POLL_MS = 2000;
    var CHUNK_RECORDS = 5000;
    var CHUNK_BYTES = 1500000;
    // Delta library sync batches: upserts are full records, so
    // they batch smaller than a backup chunk (the shared byte
    // cap in splitIntoChunks still applies on top); deletes are
    // bare ids and ride in much larger slices.
    var DELTA_CHUNK_RECORDS = 1000;
    var DELTA_DELETE_BATCH = 5000;
    var LINK_CHANNEL = 'karaoke-player-link';

    // Byte length of a string as UTF-8 (what the server counts
    // against its 2 MB body limit), without TextEncoder so this
    // stays plain JS in the browser and in Node.
    function utf8Length(s) {
        var n = 0;
        for (var i = 0; i < s.length; i++) {
            var c = s.charCodeAt(i);
            if (c < 0x80) n += 1;
            else if (c < 0x800) n += 2;
            else if (c >= 0xD800 && c <= 0xDBFF) { n += 4; i++; }
            else n += 3;
        }
        return n;
    }

    // Split an array into chunks of at most CHUNK_RECORDS records
    // and at most CHUNK_BYTES of JSON. A single record bigger than
    // the byte budget still goes in a chunk of its own (a record
    // cannot be split). Exported for the tests (and so the player
    // can show progress).
    function splitIntoChunks(items, size) {
        var out = [];
        var maxRecords = size || CHUNK_RECORDS;
        var chunk = [];
        var bytes = 0;
        for (var i = 0; i < items.length; i++) {
            var rec = items[i];
            var recBytes = 0;
            try { recBytes = utf8Length(JSON.stringify(rec)) + 1; } catch (e) { recBytes = 0; }
            if (chunk.length && (chunk.length >= maxRecords || bytes + recBytes > CHUNK_BYTES)) {
                out.push(chunk);
                chunk = [];
                bytes = 0;
            }
            chunk.push(rec);
            bytes += recBytes;
        }
        if (chunk.length || !out.length) out.push(chunk);
        return out;
    }

    function createLink(opts) {
        opts = opts || {};
        var venueId = String(opts.venueId || '');
        var getToken = opts.getToken || function () { return null; };
        var setToken = opts.setToken || function () {};
        // Optional: async (failedToken) -> a fresher token, or
        // null. Consulted once per request on a 401 before the
        // 401 is surfaced (see adminFetch).
        var refreshToken = opts.refreshToken || null;
        var onStatus = opts.onStatus || function () {};
        var onUnauthorized = opts.onUnauthorized || function () {};
        var getSyncBody = opts.getSyncBody || function () { return null; };
        var onInbox = opts.onInbox || function () { return Promise.resolve({ requestIds: [], commandIds: [] }); };
        var getBackup = opts.getBackup || function () { return null; };
        var onBackupPushed = opts.onBackupPushed || function () {};
        var onBackupProgress = opts.onBackupProgress || function () {};
        // Delta library sync (optional): getBackupDelta returns
        // the records changed since the last acknowledged sync
        // ({upserts, deletes, seq, version}) or null when no
        // delta is due; onBackupDeltaPushed(job) fires once the
        // server has acknowledged every batch, and
        // onBackupDeltaNeedsFull(job) fires when the server has
        // no base backup yet, just before the push falls back
        // to the full snapshot below.
        var getBackupDelta = opts.getBackupDelta || null;
        var onBackupDeltaPushed = opts.onBackupDeltaPushed || function () {};
        var onBackupDeltaNeedsFull = opts.onBackupDeltaNeedsFull || function () {};

        var timer = null;
        var running = false;
        var polling = false;
        var stopped = false;
        // v3.9.20: set by pollNow() when a poll is already in
        // flight, so the round that is running polls again at once
        // when it finishes instead of waiting the full interval.
        var wakeNow = false;
        var uploading = false;
        var pollStatus = '';
        var uploadStatus = '';

        function reportStatus() {
            onStatus(pollStatus || uploadStatus);
        }

        // v3.9.16: one chunked push at a time. The poll
        // and the "Back up now" button both call pushBackup, and
        // a slow push (the full 373k-record library
        // is many ~1.5 MB chunks) used to be started twice: the
        // second push's finalize found the chunk dir already
        // deleted by the first and failed with "Backup chunk 0 is
        // missing". While a push is in flight, a second
        // call is skipped (it reports inFlight) and
        // the first push completes alone; the dirty/version state
        // is untouched, so the next poll retries what is still due.
        var backupInFlight = false;

        function venuePath(suffix) {
            return '/api/admin/venues/' + encodeURIComponent(venueId) + suffix;
        }

        // Admin fetch with the stored token. A 401 means the
        // token is gone (server restarted or logged out
        // elsewhere). Tokens live only in the server's memory,
        // so EVERY install (which restarts the service) kills
        // the token this tab holds, while the dashboard in the
        // same browser may already hold a fresh one from its
        // re-login. Before surfacing the 401, one refresh is
        // attempted through the app's refreshToken hook (the
        // dashboard handoff): a genuinely different token earns
        // exactly one retry of this request. Only when no hook
        // is set, the hook yields nothing new, or the retry is
        // also refused does the 401 surface and the player is
        // told to show its login form, as before.
        var adminFetch = ApiClient.createAdminFetch({
            getToken: getToken,
            setToken: setToken,
            refreshToken: refreshToken,
            onUnauthorized: onUnauthorized
        });

        // Log in as a host/owner (same endpoint as the dashboard
        // login). Returns the token, or throws with the server's
        // error message.
        async function login(username, password) {
            var res;
            try {
                res = await fetch('/api/auth', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ username: username, password: password })
                });
            } catch (e) {
                throw new Error('Could not reach the server.');
            }
            var data = null;
            try { data = await res.json(); } catch (e) {}
            if (!res.ok || !data || !data.token) {
                throw new Error((data && data.error) || 'Login failed.');
            }
            setToken(data.token);
            return data.token;
        }

        // Ask the admin dashboard (if it is open in another tab of
        // this browser) for its admin token, over a BroadcastChannel.
        // The dashboard answers only for the venue it has open.
        // Resolves with the token, or null when nobody answers
        // within the timeout. No token is ever put in a URL or in
        // persistent storage by this handoff.
        function requestTokenHandoff(timeoutMs) {
            return new Promise(function (resolve) {
                if (typeof BroadcastChannel === 'undefined') { resolve(null); return; }
                var ch;
                try { ch = new BroadcastChannel(LINK_CHANNEL); } catch (e) { resolve(null); return; }
                var done = false;
                var timerId = setTimeout(function () {
                    if (done) return;
                    done = true;
                    try { ch.close(); } catch (e) {}
                    resolve(null);
                }, timeoutMs || 3000);
                ch.onmessage = function (ev) {
                    var msg = ev.data || {};
                    if (msg.type === 'player-token' && String(msg.venueId) === venueId && msg.token) {
                        if (done) return;
                        done = true;
                        clearTimeout(timerId);
                        try { ch.close(); } catch (e) {}
                        resolve(String(msg.token));
                    }
                };
                try { ch.postMessage({ type: 'player-hello', venueId: venueId }); } catch (e) {}
            });
        }

        // One chunked upload of the library backup;
        // items is the full array, version distinguishes one
        // upload from the next. Returns {ok, count} or {ok:false,
        // error}. A failed chunk aborts the upload; the next
        // attempt re-sends every chunk from 0, which the server
        // accepts (chunk files are overwritten). onProgress, when
        // given, is called with (done, total) chunks: (0, total)
        // at the start, then after each chunk that was accepted,
        // so the player UI can show a progress bar.
        // (There used to be a second chunked upload, the singer
        // catalog; Phase 3 retired it — the server derives the
        // catalog from this backup, so the backup is the only
        // bulk upload left.)
        async function pushChunked(kind, items, version, onProgress) {
            var chunks = splitIntoChunks(items, CHUNK_RECORDS);
            var endpoint = venuePath('/player-backup');
            var field = 'library';
            var versionField = 'libraryVersion';
            if (typeof onProgress === 'function') { try { onProgress(0, chunks.length); } catch (e) {} }
            var lastData = null;
            for (var i = 0; i < chunks.length; i++) {
                if (stopped) return { ok: false, error: 'link stopped' };
                var body = { chunk: i, totalChunks: chunks.length };
                body[field] = chunks[i];
                body[versionField] = version;
                var res = await adminFetch(endpoint, { method: 'POST', body: JSON.stringify(body) });
                if (res.status === 401) return { ok: false, error: 'unauthorized' };
                if (res.status !== 200) {
                    return { ok: false, error: (res.data && res.data.error) || ('Chunk ' + (i + 1) + ' of ' + chunks.length + ' failed.') };
                }
                lastData = res.data || null;
                if (typeof onProgress === 'function') { try { onProgress(i + 1, chunks.length); } catch (e) {} }
            }
            // The final chunk's response is the assembled
            // result: for a backup it carries the server-side
            // records the snapshot did not contain and the
            // server preserved (library convergence), so the
            // caller can adopt them locally in the same round.
            return { ok: true, count: items.length, data: lastData, preservedTracks: (lastData && lastData.preservedTracks) || [] };
        }

        // One delta library sync: the changed records only,
        // in idempotent batches (upserts replace by id on the
        // server, tombstones repeat harmlessly), so a batch
        // that fails halfway leaves the rest safe to re-send
        // whole on the next round; the app's dirty set is only
        // cleared when EVERY batch is acknowledged. A 404
        // with needsFullBackup means the server holds no base
        // backup for the venue yet and the caller must fall
        // back to the full snapshot push.
        async function pushBackupDelta(job) {
            var upserts = Array.isArray(job.upserts) ? job.upserts : [];
            var deletes = (Array.isArray(job.deletes) ? job.deletes : []).map(function (id) { return String(id); });
            var upBatches = splitIntoChunks(upserts, DELTA_CHUNK_RECORDS);
            var delBatches = [];
            for (var i = 0; i < deletes.length; i += DELTA_DELETE_BATCH) {
                delBatches.push(deletes.slice(i, i + DELTA_DELETE_BATCH));
            }
            var rounds = Math.max(upBatches.length, delBatches.length);
            var lastData = null;
            for (var r = 0; r < rounds; r++) {
                if (stopped) return { ok: false, error: 'link stopped' };
                var body = {
                    upserts: upBatches[r] || [],
                    deletes: delBatches[r] || [],
                    libraryVersion: job.version || 0
                };
                var res = await adminFetch(venuePath('/player-backup-delta'), { method: 'POST', body: JSON.stringify(body) });
                if (res.status === 401) return { ok: false, error: 'unauthorized' };
                if (res.status === 404 && res.data && res.data.needsFullBackup) {
                    return { ok: false, needsFullBackup: true, error: 'no server backup yet' };
                }
                if (res.status !== 200) {
                    return { ok: false, error: (res.data && res.data.error) || ('Delta sync failed (' + res.status + ').') };
                }
                lastData = res.data || null;
            }
            return { ok: true, data: lastData };
        }

        // The routine backup sync is the delta (changes only:
        // a handful of records on a show night, not the whole
        // 373k library). The chunked full snapshot below stays
        // for first sync (the server's needsFullBackup answer),
        // recovery, and the app's explicit manual push, which
        // suppresses the delta job itself.
        async function pushBackup() {
            if (backupInFlight) return { ok: true, skipped: true, inFlight: true };
            var job = null;
            try { job = typeof getBackupDelta === 'function' ? getBackupDelta() : null; } catch (e) { job = null; }
            if (job && ((job.upserts && job.upserts.length) || (job.deletes && job.deletes.length))) {
                backupInFlight = true;
                try {
                    var dres = await pushBackupDelta(job);
                    if (dres.ok) {
                        try { onBackupDeltaPushed(job, dres.data); } catch (e) {}
                        return { ok: true, delta: true, count: (job.upserts || []).length };
                    }
                    if (!dres.needsFullBackup) return dres;
                    try { onBackupDeltaNeedsFull(job); } catch (e) {}
                    // No base backup on the server yet: fall
                    // through to the full snapshot push.
                } finally {
                    backupInFlight = false;
                }
            }
            var b = getBackup();
            if (!b) return { ok: true, skipped: true };
            backupInFlight = true;
            try {
                var res = await pushChunked('backup', b.library || [], b.version || 0, onBackupProgress);
                if (res.ok) onBackupPushed(b.version || 0, res.preservedTracks || []);
                return res;
            } finally {
                backupInFlight = false;
            }
        }

        // One raw download attempt for fetchBackup: resolves
        // with the Response so the body can be streamed chunk
        // by chunk. fetch only rejects on a network failure,
        // which is exactly the "download failed" signal the
        // fetchBackup contract below is built on.
        function downloadBackupOnce(url, token) {
            var headers = {};
            if (token) headers['Authorization'] = 'Bearer ' + token;
            return fetch(url, { method: 'GET', headers: headers });
        }

        // Fetch the stored library backup. The body is
        // streamed and reassembled here so a large backup (the
        // full library runs to ~185 MB of JSON) can report
        // download progress: onProgress, when given, is called
        // with { received, total } as chunks arrive, total
        // being the Content-Length (0 when the server sent
        // none, in which case received is a running byte
        // count). Resolves with the backup object, or null
        // when the server genuinely has no backup stored (its
        // answer to that is 200 with a null library). A FAILED
        // download (network error, a non-200 answer, a body
        // that does not parse, or a 401 the token refresh
        // could not cure) THROWS with the reason instead of
        // returning null, so a caller can tell "the download
        // failed" from "there is no backup": this used to
        // return null for both, and the restore flow then
        // wrongly announced that no backup existed yet. The
        // token handling mirrors adminFetch (one refresh and
        // one retry on a 401, then onUnauthorized). The other
        // caller, the picker's fallback refresh, already
        // catches and logs, so the throw is safe there.
        async function fetchBackup(onProgress) {
            var url = venuePath('/player-backup');
            var res = await downloadBackupOnce(url, getToken());
            if (res.status === 401 && refreshToken) {
                var fresh = null;
                try { fresh = await refreshToken(getToken()); } catch (e) { fresh = null; }
                if (fresh && String(fresh) !== String(getToken() || '')) {
                    setToken(String(fresh));
                    try {
                        if (res.body && typeof res.body.cancel === 'function') {
                            var cancelled = res.body.cancel();
                            if (cancelled && typeof cancelled.catch === 'function') cancelled.catch(function () {});
                        }
                    } catch (e) {}
                    res = await downloadBackupOnce(url, getToken());
                }
            }
            if (res.status === 401) {
                onUnauthorized();
                throw new Error('the player is not signed in to the show');
            }
            if (res.status !== 200) {
                throw new Error('the server answered ' + res.status);
            }
            var total = 0;
            try { total = Number(res.headers.get('Content-Length')) || 0; } catch (e) { total = 0; }
            var text;
            if (res.body && typeof res.body.getReader === 'function') {
                var reader = res.body.getReader();
                var chunks = [];
                var received = 0;
                for (;;) {
                    var step = await reader.read();
                    if (step.done) break;
                    chunks.push(step.value);
                    received += step.value.byteLength;
                    if (onProgress) { try { onProgress({ received: received, total: total }); } catch (e) {} }
                }
                var joined = new Uint8Array(received);
                var offset = 0;
                for (var i = 0; i < chunks.length; i++) {
                    joined.set(chunks[i], offset);
                    offset += chunks[i].byteLength;
                }
                text = new TextDecoder('utf-8').decode(joined);
            } else {
                text = await res.text();
                if (onProgress) { try { onProgress({ received: text.length, total: total }); } catch (e) {} }
            }
            var data = null;
            try { data = JSON.parse(text); } catch (e) {
                throw new Error('the downloaded backup could not be read (it may be incomplete)');
            }
            if (!data || !Array.isArray(data.library) || !data.library.length) return null;
            return data;
        }

        // The backup's saved-at stamp and size only
        // (v3.9.119), for the three-copy comparison the app
        // runs at start and at link time: downloading the
        // whole backup just to learn its date would pull
        // ~185 MB on every start. Resolves with
        // { updatedAt, libraryVersion, count }, or null when
        // the server cannot be reached, answers an error, or
        // holds no backup (a null updatedAt): the caller
        // treats all of those as "the server copy cannot
        // win", which is the drive copy's cue.
        async function fetchBackupStamp() {
            var res = await adminFetch(venuePath('/player-backup-stamp'), { method: 'GET' });
            if (res.status !== 200 || !res.data || !res.data.updatedAt) return null;
            return res.data;
        }

        // v3.9.44: report one track's measured duration to the
        // server, so the dashboard Time column fills in for a
        // track whose XML had no duration_ms. Returns
        // {ok, updated, durationMs} or {ok:false, error}; it
        // never throws, so a failed report never blocks
        // playback — the player retries it the next time the
        // track loads.
        async function pushDuration(trackId, durationMs) {
            var res;
            try {
                res = await adminFetch(venuePath('/player-backup-duration'), {
                    method: 'POST',
                    body: JSON.stringify({ trackId: String(trackId || ''), durationMs: durationMs })
                });
            } catch (e) {
                return { ok: false, error: e && e.message ? e.message : String(e) };
            }
            if (res.status === 401) return { ok: false, error: 'unauthorized' };
            if (res.status !== 200) return { ok: false, error: (res.data && res.data.error) || res.error || 'duration update failed' };
            var data = res.data || {};
            return { ok: true, updated: !!data.updated, durationMs: data.durationMs };
        }

        // Dec 5, 2026 (one server library file): write ONE
        // changed track record through to the server's library
        // file, so an edit made in the player (Edit Track, a
        // BPM/Key save, a corrupted mark, an added track) is in
        // the file the dashboard picker searches, and in the
        // player's own picker the next time it opens, without
        // waiting for the deferred full backup upload. Returns
        // {ok, created} or {ok:false, error}; it never throws,
        // so a failed write-through never blocks the edit — the
        // record is already saved locally and the next full
        // backup upload reconciles the server file.
        async function pushTrack(track) {
            var res;
            try {
                res = await adminFetch(venuePath('/player-backup-track'), {
                    method: 'POST',
                    body: JSON.stringify({ track: track || null })
                });
            } catch (e) {
                return { ok: false, error: e && e.message ? e.message : String(e) };
            }
            if (res.status === 401) return { ok: false, error: 'unauthorized' };
            if (res.status !== 200) return { ok: false, error: (res.data && res.data.error) || res.error || 'track update failed' };
            var data = res.data || {};
            return { ok: true, created: !!data.created };
        }

        // Append one song to the venue's singer songbook (the
        // server's shared append: deduped on folded
        // artist+title; a venue whose catalog is the library
        // itself answers added:false, which is fine). Used by
        // the Add to Karaoke Track DB flow so a track the host
        // adds mid-show is singer-requestable right away, the
        // same landing spot the Creator studio's save uses.
        async function appendSongbook(artist, title) {
            var res;
            try {
                res = await adminFetch(venuePath('/songbook/append'), {
                    method: 'POST',
                    body: JSON.stringify({ artist: artist || '', title: title || '' })
                });
            } catch (e) {
                return { ok: false, error: e && e.message ? e.message : String(e) };
            }
            if (res.status === 401) return { ok: false, error: 'unauthorized' };
            if (res.status !== 200) return { ok: false, error: (res.data && res.data.error) || res.error || 'songbook append failed' };
            var data = res.data || {};
            return { ok: true, added: !!data.added, reason: data.reason || '' };
        }

        // Bulk transfers run in the background so show commands can
        // still wake the poll while a backup chunk is pending.
        async function pushPendingUploads() {
            if (!running || stopped || uploading || backupInFlight) return;
            uploading = true;
            try {
                var bak = await pushBackup();
                if (stopped) return;
                if (!bak.ok) uploadStatus = 'Show link: library backup failed (' + bak.error + '). Retrying.';
                else if (!bak.skipped) uploadStatus = '';
                reportStatus();
            } catch (e) {
                if (!stopped) {
                    uploadStatus = 'Show link: upload failed (' + e.message + '). Retrying.';
                    reportStatus();
                }
            } finally {
                uploading = false;
            }
        }

        // Apply and acknowledge the inbox before building the state
        // mirror so accepted songs appear in this same round.
        async function poll() {
            if (stopped || polling) return;
            polling = true;
            var failed = false;
            try {
                var inbox = await adminFetch(venuePath('/player-inbox'), { method: 'GET' });
                if (inbox.status === 401) return;
                if (inbox.status === 200 && inbox.data) {
                    var acked = await onInbox(inbox.data);
                    var reqIds = (acked && acked.requestIds) || [];
                    var cmdIds = (acked && acked.commandIds) || [];
                    var libIds = (acked && acked.libraryUpsertIds) || [];
                    if (reqIds.length || cmdIds.length || libIds.length) {
                        await adminFetch(venuePath('/player-ack'), {
                            method: 'POST',
                            body: JSON.stringify({ requestIds: reqIds, commandIds: cmdIds, libraryUpsertIds: libIds })
                        });
                    }
                } else if (inbox.status !== 200) {
                    failed = true;
                    pollStatus = 'Show link: could not reach the server (' + (inbox.error || 'inbox failed') + '). Retrying.';
                }
                // The sync body is built here, after the inbox was
                // applied, so it carries the newly accepted song
                // to the server mirror in this same round.
                var body = getSyncBody();
                if (body) {
                    var sync = await adminFetch(venuePath('/player-sync'), { method: 'POST', body: JSON.stringify(body) });
                    if (sync.status === 401) return;
                    if (sync.status !== 200) {
                        failed = true;
                        pollStatus = 'Show link: sync failed (' + (sync.data && sync.data.error ? sync.data.error : 'server error') + '). Retrying.';
                    }
                }
                if (!failed) pollStatus = '';
                reportStatus();
                if (!failed && !wakeNow) void pushPendingUploads();
            } catch (e) {
                pollStatus = 'Show link: ' + (e && e.message ? e.message : 'error') + '. Retrying.';
                reportStatus();
            } finally {
                polling = false;
                if (running && !stopped) {
                    if (wakeNow) { wakeNow = false; timer = setTimeout(poll, 0); }
                    else timer = setTimeout(poll, POLL_MS);
                }
            }
        }

        // v3.9.20: poll at once instead of waiting for the next
        // 2 s tick. The dashboard calls this (over the link
        // BroadcastChannel) right after it queues a player
        // command, so an accepted request lands in the player
        // queue immediately instead of up to 2 s later. If a
        // round is already running, wakeNow makes that round
        // poll again the moment it finishes. The server poll
        // stays the single source of truth; this only makes it
        // happen sooner, so a command is never applied twice.
        function pollNow() {
            if (stopped) return;
            if (polling) { wakeNow = true; return; }
            if (timer) { clearTimeout(timer); timer = null; }
            poll();
        }

        function start() {
            if (running) return;
            running = true;
            stopped = false;
            poll();
        }

        function stop() {
            running = false;
            stopped = true;
            if (timer) { clearTimeout(timer); timer = null; }
        }

        return {
            venueId: venueId,
            start: start,
            stop: stop,
            pollNow: pollNow,
            isRunning: function () { return running && !stopped; },
            login: login,
            requestTokenHandoff: requestTokenHandoff,
            pushBackupNow: pushBackup,
            pushBackupDeltaNow: pushBackupDelta,
            pushDuration: pushDuration,
            pushTrack: pushTrack,
            appendSongbook: appendSongbook,
            fetchBackup: fetchBackup,
            fetchBackupStamp: fetchBackupStamp,
            adminFetch: adminFetch
        };
    }

    return {
        create: createLink,
        splitIntoChunks: splitIntoChunks,
        utf8Length: utf8Length,
        POLL_MS: POLL_MS,
        CHUNK_RECORDS: CHUNK_RECORDS,
        CHUNK_BYTES: CHUNK_BYTES,
        DELTA_CHUNK_RECORDS: DELTA_CHUNK_RECORDS,
        DELTA_DELETE_BATCH: DELTA_DELETE_BATCH,
        LINK_CHANNEL: LINK_CHANNEL
    };
});
