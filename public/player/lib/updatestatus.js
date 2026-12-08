// Idle-gated auto-update: the server-side status half (v3.9.85).
// The server already knows three things a host-side update script
// cannot see on its own: which version it runs, whether the
// periodic update check found a newer one, and whether anyone is
// using the platform right now. This module is the pure logic for
// publishing those facts as one small JSON file
// (update-status.json, next to the other data files): a session
// activity tracker (counts only, never identities or tokens), the
// status payload shape, and the atomic file write. The timers, the
// admin-token map, and the player-state reads live in server.js;
// the host-side consumer is scripts/auto-update.sh, which reads
// the file once an hour and updates only when the platform is
// idle. UMD like the other libs, so the Node test suite can load
// it directly.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeUpdateStatus = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    // A dashboard session counts as "active" when it made an
    // authenticated request within this window. Fifteen minutes
    // matches the host script's default idle window, so a host who
    // is clicking around the dashboard always holds the update
    // off, while a login left open overnight does not.
    var SESSION_WINDOW_MS = 15 * 60 * 1000;

    // How often server.js rewrites the status file. The host
    // script treats a file older than five minutes as a wedged or
    // stopped server and refuses to update, so the write interval
    // stays well under that.
    var WRITE_INTERVAL_MS = 30 * 1000;

    // Session activity: token -> last-activity timestamp (ms).
    // Only the COUNT ever leaves the server; the tokens themselves
    // stay in this map and in server.js's admin-token map.
    function createActivityTracker(windowMs) {
        var win = (typeof windowMs === 'number' && windowMs > 0) ? windowMs : SESSION_WINDOW_MS;
        var lastActivity = new Map();

        function prune(now) {
            lastActivity.forEach(function (ts, token) {
                if (now - ts > win) lastActivity.delete(token);
            });
        }

        return {
            windowMs: win,
            // Record activity for a token (login, or any
            // authenticated request).
            touch: function (token, nowMs) {
                if (!token) return;
                lastActivity.set(token, (typeof nowMs === 'number') ? nowMs : Date.now());
            },
            // Forget a token at once (logout).
            remove: function (token) {
                lastActivity.delete(token);
            },
            // Drop every token that is no longer a live login
            // (logged out elsewhere, or the server's token map was
            // rebuilt). Accepts a Map or a Set (anything with .has).
            retainOnly: function (liveTokens) {
                if (!liveTokens || typeof liveTokens.has !== 'function') return;
                lastActivity.forEach(function (_ts, token) {
                    if (!liveTokens.has(token)) lastActivity.delete(token);
                });
            },
            prune: prune,
            // Sessions active inside the window, as of nowMs.
            countActive: function (nowMs) {
                var now = (typeof nowMs === 'number') ? nowMs : Date.now();
                prune(now);
                return lastActivity.size;
            },
            size: function () { return lastActivity.size; }
        };
    }

    // The status file payload. `update` is the object
    // UpdateCheck.buildUpdateStatus returns for the running
    // server, so the file's version facts can never drift from
    // the dashboard banner's: same cache, same derivation, and no
    // second GitHub poller. playerLastSeenAt is an ISO string or
    // null (no player has ever synced).
    function buildStatus(input) {
        var u = (input && typeof input === 'object' && input.update && typeof input.update === 'object')
            ? input.update : {};
        var now = (input && typeof input.nowMs === 'number') ? input.nowMs : Date.now();
        return {
            currentVersion: typeof u.currentVersion === 'string' ? u.currentVersion : null,
            latestVersion: typeof u.latestVersion === 'string' ? u.latestVersion : null,
            updateAvailable: u.updateAvailable === true,
            activeSessions: (input && typeof input.activeSessions === 'number' && input.activeSessions > 0)
                ? Math.floor(input.activeSessions) : 0,
            playerLastSeenAt: (input && typeof input.playerLastSeenAt === 'string' && input.playerLastSeenAt)
                ? input.playerLastSeenAt : null,
            writtenAt: new Date(now).toISOString()
        };
    }

    // Atomic write: tmp file + rename, so the host script never
    // reads a half-written file. Deliberately NOT server.js's
    // saveJson: that helper backs the current file up before every
    // overwrite, and a file rewritten every 30 seconds would flood
    // the backups folder with copies of a status snapshot nobody
    // needs to keep.
    function writeStatusFile(fsImpl, file, status) {
        var tmp = file + '.tmp';
        fsImpl.writeFileSync(tmp, JSON.stringify(status));
        fsImpl.renameSync(tmp, file);
    }

    return {
        SESSION_WINDOW_MS: SESSION_WINDOW_MS,
        WRITE_INTERVAL_MS: WRITE_INTERVAL_MS,
        createActivityTracker: createActivityTracker,
        buildStatus: buildStatus,
        writeStatusFile: writeStatusFile
    };
});
