// Version update check (v3.9.65): the server periodically
// compares its running version against main on GitHub (package
// .json version + the top CHANGES.md entry) and the dashboard
// shows a dismissible "Update available" notice with a link to
// the retained Docker artifact. The repo is private, so the
// check needs a read-only token from the server env; with no
// token, or when a check fails, the feature is silent.
//
// These tests fake the GitHub boundary with a local HTTP server
// (UPDATE_CHECK_API_BASE points the server at it) and pin:
//   1. Version comparison: equal, older, newer, malformed.
//   2. Parsing: package.json version, GitHub contents decoding,
//      the CHANGES.md top entry (version + change-record
//      summary).
//   3. Detection end to end: a newer main version surfaces at
//      GET /api/update-check with the summary, the artifact
//      name, and the download URL, and logs one clear line.
//   4. The 6-hour cooldown: a fresh cached result means the
//      boot check makes NO fetch, and the endpoint serves the
//      cached result.
//   5. The silent paths: no token -> no fetch, no update; a
//      failed fetch -> no update, no error, server healthy.
//   6. Role gating: the endpoint requires a dashboard login
//      (any role; an owner token is used here) and 401s without
//      one.
//   7. The dashboard banner: element, fetch, per-version
//      localStorage dismissal, and render conditions.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const { startServer } = require('./helpers/server.js');
const UpdateCheck = require('../public/player/lib/updatecheck.js');

const ROOT = path.join(__dirname, '..');
const ADMIN_HTML = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
const RUNNING_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeoutMs = 10000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const v = await fn();
        if (v) return v;
        if (Date.now() > deadline) throw new Error('waitFor timed out');
        await sleep(100);
    }
}

// A fake GitHub contents API: serves package.json and CHANGES.md
// for a given "main" version, counts every hit.
function fakeGithub(mainVersion) {
    const state = { hits: 0, paths: [], authHeaders: [] };
    const changes = [
        `# Karaoke Request System v${mainVersion} - Changes (2026-12-06)`,
        '',
        `Change record: \`2026-12-06 | Buddy | Muse | Muse Spark | v${mainVersion}: a fake release for the update-check tests.\``,
        '',
        `## NEW in v${mainVersion}: fake release`,
        ''
    ].join('\n');
    const server = http.createServer((req, res) => {
        state.hits++;
        state.paths.push(req.url);
        state.authHeaders.push(req.headers.authorization || null);
        let body = null;
        if (req.url.includes('/contents/package.json')) body = JSON.stringify({ name: 'package.json', version: mainVersion }, null, 2);
        else if (req.url.includes('/contents/CHANGES.md')) body = changes;
        if (body === null) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end('{}'); }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ content: Buffer.from(body, 'utf8').toString('base64'), encoding: 'base64' }));
    });
    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve({ server, state, base: 'http://127.0.0.1:' + server.address().port }));
    });
}

// --- Pure logic ------------------------------------------------

test('version comparison: equal, older, newer, numeric segments', () => {
    assert.strictEqual(UpdateCheck.compareVersions('3.9.64', '3.9.64'), 0);
    assert.strictEqual(UpdateCheck.compareVersions('3.9.63', '3.9.64'), -1);
    assert.strictEqual(UpdateCheck.compareVersions('3.9.65', '3.9.64'), 1);
    assert.strictEqual(UpdateCheck.compareVersions('3.10.0', '3.9.99'), 1, 'segments compare numerically, not lexically');
    assert.strictEqual(UpdateCheck.compareVersions('v3.9.65', '3.9.64'), 1, 'a leading v is tolerated');
    assert.strictEqual(UpdateCheck.isNewerVersion('3.9.65', '3.9.64'), true);
    assert.strictEqual(UpdateCheck.isNewerVersion('3.9.64', '3.9.64'), false, 'equal is not newer');
    assert.strictEqual(UpdateCheck.isNewerVersion('3.9.63', '3.9.64'), false, 'older is not newer');
});

test('version comparison: malformed input is null, never a guess', () => {
    for (const bad of ['', 'abc', '3.9', '3.9.x', '3.9.64.1', null, undefined, 3964, {}]) {
        assert.strictEqual(UpdateCheck.compareVersions(bad, '3.9.64'), null, JSON.stringify(bad));
        assert.strictEqual(UpdateCheck.isNewerVersion(bad, '3.9.64'), false, JSON.stringify(bad));
    }
});

test('package.json version parsing', () => {
    assert.strictEqual(UpdateCheck.parsePackageJsonVersion(JSON.stringify({ name: 'x', version: '3.9.65' })), '3.9.65');
    assert.strictEqual(UpdateCheck.parsePackageJsonVersion('{"version":"banana"}'), null);
    assert.strictEqual(UpdateCheck.parsePackageJsonVersion('not json'), null);
    assert.strictEqual(UpdateCheck.parsePackageJsonVersion('{}'), null);
    assert.strictEqual(UpdateCheck.parsePackageJsonVersion(null), null);
});

test('GitHub contents decoding', () => {
    const text = '# Changes\n\n- Something happened.\n';
    const b64 = Buffer.from(text, 'utf8').toString('base64');
    const wrapped = b64.replace(/.{8}/g, '$&\n'); // the API wraps base64 in newlines
    assert.strictEqual(UpdateCheck.decodeGithubContent({ content: wrapped, encoding: 'base64' }), text);
    assert.strictEqual(UpdateCheck.decodeGithubContent(null), null);
    assert.strictEqual(UpdateCheck.decodeGithubContent({}), null);
    assert.strictEqual(UpdateCheck.decodeGithubContent({ content: 42 }), null);
});

test('CHANGES.md top entry: version and change-record summary', () => {
    const fixture = [
        '# Karaoke Request System v3.9.65 - Changes (2026-12-06)',
        '',
        'Change record: `2026-12-06 | Buddy | Muse | Muse Spark | v3.9.65: the Creator studio lands, plus a ticker fix.`',
        '',
        '## NEW in v3.9.65: everything',
        ''
    ].join('\n');
    const top = UpdateCheck.parseChangelogTopEntry(fixture);
    assert.strictEqual(top.version, '3.9.65');
    assert.ok(top.summary.includes('the Creator studio lands'), 'summary is the change-record text: ' + top.summary);
    assert.ok(!top.summary.includes('Buddy'), 'the record prefix is stripped');
});

test('CHANGES.md top entry: fallbacks stay honest', () => {
    const headingOnly = '# Karaoke Request System v3.9.66 - Changes (2026-12-07)\n\n## NEW in v3.9.66: small things\n';
    const top = UpdateCheck.parseChangelogTopEntry(headingOnly);
    assert.strictEqual(top.version, '3.9.66');
    assert.ok(top.summary.includes('small things'));
    assert.deepStrictEqual(UpdateCheck.parseChangelogTopEntry(''), { version: null, summary: null });
    assert.deepStrictEqual(UpdateCheck.parseChangelogTopEntry(null), { version: null, summary: null });
});

test('artifact name and download URL', () => {
    assert.strictEqual(UpdateCheck.artifactNameFor('3.9.65'), 'karaoke-request-3.9.65');
    assert.strictEqual(UpdateCheck.artifactNameFor('banana'), null);
    assert.ok(UpdateCheck.downloadUrlFor().includes('github.com/brucemdmacpherson/karaoke-request/actions'));
});

test('status payload: update only when strictly newer and parseable', () => {
    // The fixture stays above any 3.x release so a patch bump of the
    // app does not make "newer" older than the running version.
    const newer = UpdateCheck.buildUpdateStatus({ checkedAt: 1000, latestVersion: '9.9.99', summary: 's' }, RUNNING_VERSION, true);
    assert.strictEqual(newer.updateAvailable, true);
    assert.strictEqual(newer.artifactName, 'karaoke-request-9.9.99');
    assert.strictEqual(newer.currentVersion, RUNNING_VERSION);
    assert.ok(newer.checkedAt);
    const same = UpdateCheck.buildUpdateStatus({ checkedAt: 1000, latestVersion: RUNNING_VERSION, summary: 's' }, RUNNING_VERSION, true);
    assert.strictEqual(same.updateAvailable, false);
    assert.strictEqual(same.summary, null, 'no summary rides along when there is no update');
    const empty = UpdateCheck.buildUpdateStatus(null, RUNNING_VERSION, false);
    assert.strictEqual(empty.updateAvailable, false);
    assert.strictEqual(empty.latestVersion, null);
    assert.strictEqual(empty.checkedAt, null);
    assert.strictEqual(empty.configured, false);
});

// --- Server behavior (GitHub boundary faked) -------------------

test('detection: a newer main version surfaces at the endpoint and logs one line', async (t) => {
    const gh = await fakeGithub('9.9.99');
    t.after(() => gh.server.close());
    const srv = await startServer({ env: { UPDATE_CHECK_TOKEN: 'test-token', UPDATE_CHECK_API_BASE: gh.base, UPDATE_CHECK_BOOT_DELAY_MS: '0' } });
    t.after(() => srv.stop());
    const token = await srv.login();
    const status = await waitFor(async () => {
        const r = await srv.request('GET', '/api/update-check', undefined, { token });
        return (r.json && r.json.updateAvailable) ? r.json : null;
    });
    assert.strictEqual(status.latestVersion, '9.9.99');
    assert.strictEqual(status.currentVersion, RUNNING_VERSION);
    assert.ok(status.summary.includes('a fake release for the update-check tests'), 'summary: ' + status.summary);
    assert.strictEqual(status.artifactName, 'karaoke-request-9.9.99');
    assert.ok(status.downloadUrl.includes('/actions/workflows/docker-build.yml'), 'download URL: ' + status.downloadUrl);
    assert.ok(status.checkedAt, 'checkedAt is reported');
    assert.strictEqual(status.configured, true);
    assert.strictEqual(gh.state.hits, 2, 'one check fetches package.json and CHANGES.md exactly once');
    assert.ok(gh.state.authHeaders.every(h => h === 'Bearer test-token'),
        'a configured token is sent as a Bearer header on every fetch: ' + JSON.stringify(gh.state.authHeaders));
    await waitFor(() => srv.log().includes('Update available: v9.9.99'), 5000);
});

test('cooldown: a fresh cached result means no fetch at boot, and the endpoint serves the cache', async (t) => {
    const gh = await fakeGithub('9.9.98');
    t.after(() => gh.server.close());
    const srv = await startServer({
        env: { UPDATE_CHECK_TOKEN: 'test-token', UPDATE_CHECK_API_BASE: gh.base, UPDATE_CHECK_BOOT_DELAY_MS: '0' },
        files: { 'update-check.json': { checkedAt: Date.now(), latestVersion: '9.9.97', summary: 'seeded summary', lastLoggedVersion: '9.9.97', lastError: null } }
    });
    t.after(() => srv.stop());
    await sleep(1500); // long past the boot check's moment
    assert.strictEqual(gh.state.hits, 0, 'no fetch inside the 6-hour cooldown');
    const token = await srv.login();
    const r = await srv.request('GET', '/api/update-check', undefined, { token });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.updateAvailable, true);
    assert.strictEqual(r.json.latestVersion, '9.9.97', 'the cached result is served, not the fake GitHub one');
    assert.strictEqual(r.json.summary, 'seeded summary');
});

test('tokenless path: with no token the check still runs (public repo) and sends no Authorization header', async (t) => {
    // Supersedes the pre-public-repo behavior pinned here before
    // Dec 7, 2026 ("no token, no check"), which left a fresh
    // install on an old version with no notice at all: the repo
    // is public, so the unauthenticated API serves the check.
    const gh = await fakeGithub('9.9.99');
    t.after(() => gh.server.close());
    const srv = await startServer({ env: { UPDATE_CHECK_API_BASE: gh.base, UPDATE_CHECK_BOOT_DELAY_MS: '0' } });
    t.after(() => srv.stop());
    const token = await srv.login();
    const status = await waitFor(async () => {
        const r = await srv.request('GET', '/api/update-check', undefined, { token });
        return (r.json && r.json.updateAvailable) ? r.json : null;
    });
    assert.strictEqual(status.latestVersion, '9.9.99');
    assert.strictEqual(status.configured, true, 'the check needs no configuration on a public repo');
    assert.strictEqual(gh.state.hits, 2, 'the tokenless check fetches package.json and CHANGES.md');
    assert.ok(gh.state.authHeaders.every(h => h === null),
        'no Authorization header goes out without a token (an empty Bearer would 401): ' + JSON.stringify(gh.state.authHeaders));
});

test('silent path: a failed fetch reports no update and the server stays healthy', async (t) => {
    const srv = await startServer({ env: { UPDATE_CHECK_TOKEN: 'test-token', UPDATE_CHECK_API_BASE: 'http://127.0.0.1:1', UPDATE_CHECK_BOOT_DELAY_MS: '0' } });
    t.after(() => srv.stop());
    const token = await srv.login();
    // Wait until the failed attempt has been recorded in the cache
    // (checkedAt set), then confirm the endpoint stays quiet.
    await waitFor(async () => {
        const raw = fs.readFileSync(path.join(srv.dir, 'update-check.json'), 'utf8');
        const cache = JSON.parse(raw);
        return cache.checkedAt > 0 && cache.lastError ? cache : null;
    });
    const r = await srv.request('GET', '/api/update-check', undefined, { token });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.updateAvailable, false);
    const cfg = await srv.request('GET', '/api/config');
    assert.strictEqual(cfg.status, 200, 'the server is unaffected by the failed check');
});

test('equal version on main is not an update', async (t) => {
    const gh = await fakeGithub(RUNNING_VERSION);
    t.after(() => gh.server.close());
    const srv = await startServer({ env: { UPDATE_CHECK_TOKEN: 'test-token', UPDATE_CHECK_API_BASE: gh.base, UPDATE_CHECK_BOOT_DELAY_MS: '0' } });
    t.after(() => srv.stop());
    const token = await srv.login();
    const status = await waitFor(async () => {
        const r = await srv.request('GET', '/api/update-check', undefined, { token });
        return (r.json && r.json.checkedAt) ? r.json : null;
    });
    assert.strictEqual(status.updateAvailable, false);
    assert.strictEqual(status.latestVersion, RUNNING_VERSION);
    assert.ok(!srv.log().includes('Update available'), 'no detection line for an equal version');
});

test('the endpoint requires a dashboard login', async (t) => {
    const srv = await startServer();
    t.after(() => srv.stop());
    const r = await srv.request('GET', '/api/update-check');
    assert.strictEqual(r.status, 401);
    const bad = await srv.request('GET', '/api/update-check', undefined, { token: 'not-a-token' });
    assert.strictEqual(bad.status, 401);
});

// --- Dashboard banner ------------------------------------------

test('admin.html carries the update notice, wired to the endpoint', () => {
    assert.ok(ADMIN_HTML.includes('id="updateNotice"'), 'notice element exists');
    assert.ok(ADMIN_HTML.includes('id="updateNoticeText"'), 'headline element exists');
    assert.ok(ADMIN_HTML.includes('id="updateNoticeSummary"'), 'summary element exists');
    assert.ok(ADMIN_HTML.includes('id="updateNoticeDownload"'), 'download link exists');
    assert.ok(ADMIN_HTML.includes('Update available: v'), 'the headline names the new version');
    assert.ok(ADMIN_HTML.includes("adminFetch('/api/update-check')"), 'the dashboard reads the status endpoint');
    assert.ok(ADMIN_HTML.includes('fetchUpdateNotice()'), 'the status read runs on load and login');
});

test('dismissal is per version in localStorage, so it survives reloads and a later version re-shows', () => {
    assert.ok(ADMIN_HTML.includes('karaokeUpdateDismissed:'), 'dismissal key is per user');
    assert.ok(ADMIN_HTML.includes('localStorage.setItem(updateNoticeDismissKey(), updateNoticeInfo.latestVersion)'), 'dismiss stores the version');
    assert.ok(ADMIN_HTML.includes('dismissed !== d.latestVersion'), 'the banner shows only when the known version was not dismissed');
    assert.ok(ADMIN_HTML.includes('d.updateAvailable && d.latestVersion'), 'the banner shows only when an update is known');
});
