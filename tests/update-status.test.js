// Idle-gated auto-update (v3.9.85): the server publishes
// update-status.json (versions from the update-check cache, the
// count of dashboard sessions active in the last 15 minutes, and
// the newest player last-seen), and scripts/auto-update.sh on
// the host reads it hourly and updates only when the platform is
// idle. These tests pin:
//   1. The activity tracker: touch counts inside the window,
//      entries expire past it, logout removes at once, and
//      retainOnly drops tokens that are no longer live logins.
//   2. The status payload: exact field set, the version facts
//      passing through from the update-check derivation, and
//      malformed input degrading to safe values (never a false
//      updateAvailable, never a negative session count).
//   3. The atomic write: tmp + rename, valid JSON on disk, no
//      .tmp left behind.
//   4. End to end against a throwaway server: the file exists at
//      boot with the running version and zero sessions, a login
//      publishes one active session at once, and logout returns
//      it to zero.
//   5. The shell script: bash -n is clean, and a --dry-run
//      against fabricated status files makes the right decision
//      (no update available; idle with an update would update;
//      an active session holds it off).
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { startServer } = require('./helpers/server.js');
const UpdateStatus = require('../public/player/lib/updatestatus.js');
const UpdateCheck = require('../public/player/lib/updatecheck.js');

const ROOT = path.join(__dirname, '..');
const RUNNING_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const MIN = 60 * 1000;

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

// ---------- 1. activity tracker ----------

test('activity tracker counts sessions inside the window and expires them past it', () => {
    const tracker = UpdateStatus.createActivityTracker(15 * MIN);
    const t0 = 1_000_000_000_000;
    tracker.touch('token-a', t0);
    tracker.touch('token-b', t0 + 5 * MIN);
    assert.strictEqual(tracker.countActive(t0 + 10 * MIN), 2);
    // token-a was last active 16 minutes ago: outside the window.
    assert.strictEqual(tracker.countActive(t0 + 16 * MIN), 1);
    // Both stale now.
    assert.strictEqual(tracker.countActive(t0 + 21 * MIN), 0);
    assert.strictEqual(tracker.size(), 0, 'countActive prunes as it counts');
});

test('activity tracker: a re-touch refreshes the window, remove forgets at once', () => {
    const tracker = UpdateStatus.createActivityTracker(15 * MIN);
    const t0 = 1_000_000_000_000;
    tracker.touch('token-a', t0);
    tracker.touch('token-a', t0 + 14 * MIN);
    assert.strictEqual(tracker.countActive(t0 + 20 * MIN), 1, 'the refresh moved the expiry');
    tracker.remove('token-a');
    assert.strictEqual(tracker.countActive(t0 + 20 * MIN), 0, 'logout removes immediately');
    tracker.touch('', t0);
    tracker.touch(null, t0);
    assert.strictEqual(tracker.size(), 0, 'empty tokens are never tracked');
});

test('activity tracker: retainOnly drops tokens that are no longer live logins', () => {
    const tracker = UpdateStatus.createActivityTracker(15 * MIN);
    const t0 = 1_000_000_000_000;
    tracker.touch('token-a', t0);
    tracker.touch('token-b', t0);
    tracker.retainOnly(new Map([['token-a', 'acct-1']]));
    assert.strictEqual(tracker.countActive(t0), 1);
    tracker.retainOnly(new Set());
    assert.strictEqual(tracker.countActive(t0), 0);
});

// ---------- 2. status payload ----------

test('buildStatus passes the update-check derivation through and stamps writtenAt', () => {
    const now = Date.parse('2026-12-08T15:00:00.000Z');
    const update = UpdateCheck.buildUpdateStatus(
        { checkedAt: now, latestVersion: '3.9.99', summary: 'x', lastLoggedVersion: null, lastError: null },
        '3.9.84', true);
    const status = UpdateStatus.buildStatus({
        update, activeSessions: 2, playerLastSeenAt: '2026-12-08T14:58:00.000Z', nowMs: now
    });
    assert.deepStrictEqual(status, {
        currentVersion: '3.9.84',
        latestVersion: '3.9.99',
        updateAvailable: true,
        activeSessions: 2,
        playerLastSeenAt: '2026-12-08T14:58:00.000Z',
        writtenAt: '2026-12-08T15:00:00.000Z'
    });
});

test('buildStatus degrades malformed input to safe values', () => {
    const status = UpdateStatus.buildStatus({ update: null, activeSessions: -3, playerLastSeenAt: '', nowMs: 0 });
    assert.strictEqual(status.currentVersion, null);
    assert.strictEqual(status.latestVersion, null);
    assert.strictEqual(status.updateAvailable, false, 'unknown can never read as an available update');
    assert.strictEqual(status.activeSessions, 0, 'counts clamp at zero');
    assert.strictEqual(status.playerLastSeenAt, null);
    assert.strictEqual(status.writtenAt, '1970-01-01T00:00:00.000Z');
    const empty = UpdateStatus.buildStatus();
    assert.strictEqual(empty.updateAvailable, false);
    assert.strictEqual(empty.activeSessions, 0);
});

// ---------- 3. atomic write ----------

test('writeStatusFile writes valid JSON atomically and leaves no tmp file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karaoke-status-'));
    try {
        const file = path.join(dir, 'update-status.json');
        const status = UpdateStatus.buildStatus({
            update: UpdateCheck.buildUpdateStatus({}, RUNNING_VERSION, true),
            activeSessions: 0, playerLastSeenAt: null, nowMs: Date.now()
        });
        UpdateStatus.writeStatusFile(fs, file, status);
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), status);
        assert.strictEqual(fs.existsSync(file + '.tmp'), false);
        // A second write replaces cleanly.
        UpdateStatus.writeStatusFile(fs, file, { ...status, activeSessions: 1 });
        assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).activeSessions, 1);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

// ---------- 4. end to end ----------

test('server publishes update-status.json: boot state, login counts, logout clears', async () => {
    const srv = await startServer();
    try {
        const file = path.join(srv.dir, 'update-status.json');
        const boot = await waitFor(() => {
            try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
        });
        assert.strictEqual(boot.currentVersion, RUNNING_VERSION);
        assert.strictEqual(boot.updateAvailable, false);
        assert.strictEqual(boot.activeSessions, 0, 'the setup login logged out again, so nothing is active');
        assert.strictEqual(boot.playerLastSeenAt, null, 'no player has synced yet');
        assert.ok(Math.abs(Date.now() - Date.parse(boot.writtenAt)) < 60 * 1000, 'writtenAt is fresh');

        const token = await srv.login();
        const during = JSON.parse(fs.readFileSync(file, 'utf8'));
        assert.strictEqual(during.activeSessions, 1, 'login publishes the active session at once');

        const r = await srv.request('POST', '/api/logout', {}, { token });
        assert.strictEqual(r.status, 200);
        const after = JSON.parse(fs.readFileSync(file, 'utf8'));
        assert.strictEqual(after.activeSessions, 0, 'logout clears the count at once');
    } finally {
        await srv.stop();
    }
});

// ---------- 5. the shell script ----------

const SCRIPT = path.join(ROOT, 'scripts', 'auto-update.sh');

function dryRun(status) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karaoke-autoupdate-'));
    try {
        fs.writeFileSync(path.join(dir, 'update-status.json'), JSON.stringify(status));
        const out = execFileSync('bash', [SCRIPT, '--dry-run'], {
            env: {
                PATH: process.env.PATH, HOME: dir,
                CHECKOUT_DIR: dir, DATA_DIR: dir,
                LOG_FILE: path.join(dir, 'auto-update.log'),
                LOCK_FILE: path.join(dir, 'lock')
            },
            encoding: 'utf8'
        });
        return out;
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

test('auto-update.sh passes bash -n', () => {
    execFileSync('bash', ['-n', SCRIPT]);
});

test('auto-update.sh dry-run: no update available is a quiet no-op', () => {
    const out = dryRun({
        currentVersion: '3.9.84', latestVersion: '3.9.84', updateAvailable: false,
        activeSessions: 0, playerLastSeenAt: null, writtenAt: new Date().toISOString()
    });
    assert.match(out, /no update available/);
});

test('auto-update.sh dry-run: idle with an update available would update', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karaoke-autoupdate-'));
    try {
        // A fake Docker checkout so layout detection has a path to name.
        fs.mkdirSync(path.join(dir, 'data'));
        fs.writeFileSync(path.join(dir, 'docker-compose.yaml'), 'services: {}\n');
        fs.writeFileSync(path.join(dir, 'update-status.json'), JSON.stringify({
            currentVersion: '3.9.84', latestVersion: '3.9.85', updateAvailable: true,
            activeSessions: 0, playerLastSeenAt: null, writtenAt: new Date().toISOString()
        }));
        const out = execFileSync('bash', [SCRIPT, '--dry-run'], {
            env: {
                PATH: process.env.PATH, HOME: dir,
                CHECKOUT_DIR: dir, DATA_DIR: dir,
                LOG_FILE: path.join(dir, 'auto-update.log'),
                LOCK_FILE: path.join(dir, 'lock')
            },
            encoding: 'utf8'
        });
        assert.match(out, /DRY RUN: platform is idle and update 3\.9\.84 -> 3\.9\.85 is available; would update now via the docker path/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('auto-update.sh dry-run: an active session or a live player holds the update off', () => {
    const base = {
        currentVersion: '3.9.84', latestVersion: '3.9.85', updateAvailable: true,
        writtenAt: new Date().toISOString()
    };
    const bySession = dryRun({ ...base, activeSessions: 1, playerLastSeenAt: null });
    assert.match(bySession, /dashboard session\(s\) were active/);
    const byPlayer = dryRun({ ...base, activeSessions: 0, playerLastSeenAt: new Date().toISOString() });
    assert.match(byPlayer, /a player synced \d+s ago/);
    const stale = dryRun({ ...base, activeSessions: 0, playerLastSeenAt: null, writtenAt: new Date(Date.now() - 3600 * 1000).toISOString() });
    assert.match(stale, /status file is stale/);
});
