// Weekly sync for the change-file picker's local fallback
// (Dec 14, 2026 consolidation, Phase 4; Bruce's decision 10:
// the offline fallback stays, with a weekly sync to minimise
// drift). Pure JS, no dependencies. Works in the browser
// (window.KaraokeFallbackSync) and in Node (require).
//
// The picker's primary search is the server's library-search
// endpoint; the local fallback (lib/picker.js over the
// player's own library copy) serves a search only when the
// server cannot be reached. That local copy is the player's
// working library, so it is normally current — but a player
// that has not linked in a while can hold a stale copy, and
// the fallback would quietly serve stale rows. The app
// therefore stamps the last refresh from the server source
// and, when the change-file dialog opens with a stamp older
// than a week (and nothing on stage), refreshes the local
// copy from the server backup in the background: the merge
// below. The dialog never waits for it; the search on screen
// runs against the copy in hand, as the fallback always has.
//
// Merge policy (non-destructive, like the library
// convergence the sync loop already runs): the server
// record wins for a track the local copy has not edited;
// a locally edited or not-yet-pushed record (the protected
// ids) keeps its local value; server records the local copy
// lacks are adopted; local records the server lacks are
// kept (they may be adds the next backup push has not
// carried yet). Nothing is deleted by a refresh.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeFallbackSync = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    var WEEK_MS = 7 * 24 * 60 * 60 * 1000;

    // Stale when there is no usable stamp, or the stamp is at
    // least a week old.
    function isStale(lastSyncMs, nowMs) {
        var last = Number(lastSyncMs);
        if (!isFinite(last) || last <= 0) return true;
        var now = Number(nowMs);
        if (!isFinite(now)) return true;
        return (now - last) >= WEEK_MS;
    }

    function idOf(t) { return String((t && (t.id !== undefined && t.id !== null ? t.id : t.trackId)) || ''); }

    // mergeServerTracks(localTracks, serverTracks, protectedIds)
    // protectedIds: a Set, a Map, or a plain object whose keys
    // are the ids to keep local. Returns
    // { tracks, replaced, added } — tracks in local order
    // with adopted server records appended at the end.
    function mergeServerTracks(localTracks, serverTracks, protectedIds) {
        function isProtected(id) {
            if (!protectedIds) return false;
            if (typeof protectedIds.has === 'function') return protectedIds.has(id);
            return Object.prototype.hasOwnProperty.call(protectedIds, id);
        }
        var serverById = new Map();
        (serverTracks || []).forEach(function (t) {
            var id = idOf(t);
            if (id) serverById.set(id, t);
        });
        var seen = new Set();
        var replaced = 0;
        var tracks = (localTracks || []).map(function (local) {
            var id = idOf(local);
            if (!id) return local;
            seen.add(id);
            var server = serverById.get(id);
            if (server && !isProtected(id)) { replaced++; return server; }
            return local;
        });
        var added = 0;
        (serverTracks || []).forEach(function (t) {
            var id = idOf(t);
            if (id && !seen.has(id)) { seen.add(id); tracks.push(t); added++; }
        });
        return { tracks: tracks, replaced: replaced, added: added };
    }

    return {
        WEEK_MS: WEEK_MS,
        isStale: isStale,
        mergeServerTracks: mergeServerTracks
    };
});
