// Version update check (v3.9.65): pure logic for the server's
// periodic "is a newer version out" check. The server compares
// its running VERSION against the version on the repo's main
// branch (package.json via the GitHub API) and shows the top
// CHANGES.md entry as the "what changed" summary. This module is
// only the parsing / comparison / payload shaping; the fetch,
// the cache file, and the timers live in server.js. UMD like the
// other libs, so the Node test suite can load it directly.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeUpdateCheck = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    var REPO = 'brucemdmacpherson/karaoke-request';

    // Parse "3.9.64" (an optional leading "v" is fine) into
    // [3, 9, 64]. Anything else - missing segments, non-numeric
    // segments, non-strings - is null, never a guess.
    function parseVersion(v) {
        if (typeof v !== 'string') return null;
        var m = v.trim().match(/^v?(\d+)\.(\d+)\.(\d+)$/);
        if (!m) return null;
        return [Number(m[1]), Number(m[2]), Number(m[3])];
    }

    // -1 / 0 / 1, or null when either side is malformed.
    function compareVersions(a, b) {
        var pa = parseVersion(a);
        var pb = parseVersion(b);
        if (!pa || !pb) return null;
        for (var i = 0; i < 3; i++) {
            if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
        }
        return 0;
    }

    // "Newer" means strictly greater, and only when both parse.
    function isNewerVersion(latest, current) {
        return compareVersions(latest, current) === 1;
    }

    // The version string out of a package.json document, or null.
    function parsePackageJsonVersion(text) {
        if (typeof text !== 'string') return null;
        try {
            var pkg = JSON.parse(text);
            return parseVersion(pkg && pkg.version) ? String(pkg.version).trim().replace(/^v/, '') : null;
        } catch (e) { return null; }
    }

    // The GitHub contents API returns file bodies base64-encoded
    // (wrapped with newlines). Decode one of those responses
    // ({ content, encoding }) back to text, or null.
    function decodeGithubContent(apiJson) {
        if (!apiJson || typeof apiJson !== 'object') return null;
        if (typeof apiJson.content !== 'string') return null;
        try {
            return Buffer.from(apiJson.content.replace(/\s+/g, ''), 'base64').toString('utf8');
        } catch (e) { return null; }
    }

    // The top entry of CHANGES.md: the version from the first
    // "# Karaoke Request System vX.Y.Z - Changes" heading, and
    // the summary from that entry's "Change record:" line (the
    // text after the standard `date | person | harness | model |`
    // prefix). Falls back to the first "## NEW in vX.Y.Z:"
    // heading when an entry has no change-record line.
    function parseChangelogTopEntry(text) {
        var out = { version: null, summary: null };
        if (typeof text !== 'string' || !text) return out;
        var head = text.match(/^#\s+.*?\bv(\d+\.\d+\.\d+)\b/m);
        if (head) out.version = head[1];
        var rec = text.match(/Change record:\s*`([^`]+)`/);
        if (rec) {
            var parts = rec[1].split(' | ');
            var summary = (parts.length >= 5 ? parts.slice(4).join(' | ') : rec[1]).trim();
            if (summary) out.summary = summary.length > 500 ? summary.slice(0, 497).trimEnd() + '...' : summary;
            return out;
        }
        var section = text.match(/^##\s+(NEW in v\d+\.\d+\.\d+:[^\n]*)/m);
        if (section) out.summary = section[1].trim();
        return out;
    }

    // The retained Docker artifact for a version (built by
    // .github/workflows/docker-build.yml on push to main), and
    // the Actions area where retained artifacts are downloaded.
    function artifactNameFor(version) {
        return parseVersion(version) ? 'karaoke-request-' + String(version).trim().replace(/^v/, '') : null;
    }
    function downloadUrlFor() {
        return 'https://github.com/' + REPO + '/actions/workflows/docker-build.yml';
    }

    // The payload GET /api/update-check serves, shaped from the
    // persisted cache record. updateAvailable is true only when
    // the cached latest version parses and is strictly newer
    // than the running one; anything unknown stays false, so a
    // missing or failed check can never raise a false banner.
    function buildUpdateStatus(cache, currentVersion, configured) {
        var c = (cache && typeof cache === 'object') ? cache : {};
        var latest = parseVersion(c.latestVersion) ? String(c.latestVersion).trim().replace(/^v/, '') : null;
        var available = !!latest && isNewerVersion(latest, currentVersion);
        return {
            currentVersion: currentVersion,
            latestVersion: latest,
            updateAvailable: available,
            summary: available && typeof c.summary === 'string' && c.summary ? c.summary : null,
            artifactName: available ? artifactNameFor(latest) : null,
            downloadUrl: downloadUrlFor(),
            checkedAt: typeof c.checkedAt === 'number' && c.checkedAt > 0 ? new Date(c.checkedAt).toISOString() : null,
            configured: !!configured
        };
    }

    return {
        REPO: REPO,
        parseVersion: parseVersion,
        compareVersions: compareVersions,
        isNewerVersion: isNewerVersion,
        parsePackageJsonVersion: parsePackageJsonVersion,
        decodeGithubContent: decodeGithubContent,
        parseChangelogTopEntry: parseChangelogTopEntry,
        artifactNameFor: artifactNameFor,
        downloadUrlFor: downloadUrlFor,
        buildUpdateStatus: buildUpdateStatus
    };
});
