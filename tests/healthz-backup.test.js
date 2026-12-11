// /healthz and the data snapshot scripts (roadmap S8, the parts
// that do not change the running show). /healthz is 200 while the
// data files parse and 503 when one is corrupt. backup-data.sh
// copies a tree, keeps 14 snapshots, and restore-data.sh puts one
// back.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startServer, ROOT } = require('./helpers/server.js');

test('healthz is 200 on a healthy server and 503 when a data file is corrupt', async (t) => {
    const srv = await startServer();
    t.after(() => srv.stop());
    const ok = await srv.request('GET', '/healthz');
    assert.strictEqual(ok.status, 200, ok.text);
    assert.strictEqual(ok.json.ok, true);
    fs.writeFileSync(path.join(srv.dir, 'songs.json'), '{');
    const bad = await srv.request('GET', '/healthz');
    assert.strictEqual(bad.status, 503, bad.text);
    assert.strictEqual(bad.json.ok, false);
    assert.ok(!/songs\.json/.test(bad.text));
});

test('backup and restore round-trip, and only 14 snapshots are kept', () => {
    const app = fs.mkdtempSync(path.join(os.tmpdir(), 'karaoke-backup-app-'));
    const snaps = fs.mkdtempSync(path.join(os.tmpdir(), 'karaoke-backup-snaps-'));
    fs.writeFileSync(path.join(app, 'accounts.json'), '[{"id":"owner-1"}]');
    fs.writeFileSync(path.join(app, 'songs.json'), '[{"artist":"Queen","title":"Radio Ga Ga"}]');
    fs.mkdirSync(path.join(app, 'hosts', 'owner-1'), { recursive: true });
    fs.writeFileSync(path.join(app, 'hosts', 'owner-1', 'state.json'), '{"inbox":[]}');
    const backup = path.join(ROOT, 'scripts', 'backup-data.sh');
    const restore = path.join(ROOT, 'scripts', 'restore-data.sh');
    const made = [];
    for (let i = 0; i < 15; i++) {
        const dest = execFileSync(backup, [app, snaps], { encoding: 'utf8' }).trim();
        made.push(dest);
        const now = Date.now() + (i + 1) * 1000;
        fs.utimesSync(dest, now / 1000, now / 1000);
    }
    const left = fs.readdirSync(snaps).filter(name => fs.statSync(path.join(snaps, name)).isDirectory());
    assert.strictEqual(left.length, 14);
    assert.ok(!left.includes(path.basename(made[0])), 'the oldest snapshot was removed');
    const newest = made[made.length - 1];
    assert.strictEqual(
        fs.readFileSync(path.join(newest, 'songs.json'), 'utf8'),
        '[{"artist":"Queen","title":"Radio Ga Ga"}]'
    );
    fs.writeFileSync(path.join(app, 'songs.json'), '[]');
    fs.rmSync(path.join(app, 'hosts'), { recursive: true });
    execFileSync(restore, [app, newest], { encoding: 'utf8' });
    assert.strictEqual(
        fs.readFileSync(path.join(app, 'songs.json'), 'utf8'),
        '[{"artist":"Queen","title":"Radio Ga Ga"}]'
    );
    assert.ok(fs.existsSync(path.join(app, 'hosts', 'owner-1', 'state.json')));
    fs.rmSync(app, { recursive: true, force: true });
    fs.rmSync(snaps, { recursive: true, force: true });
});
