// Tests for the version being single-sourced in package.json
// (Dec 6, 2026): package.json is the only hand-maintained version
// stamp. server.js reads its VERSION from package.json at
// runtime, install.sh reads it from package.json at install
// time, and the README title carries no version. Before this,
// the same version was stamped in five places and every release
// needed a bump PR just to keep the copies in sync.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { startServer } = require('./helpers/server.js');

const ROOT = path.join(__dirname, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

function read(rel) {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

test('package.json carries a well-formed version', () => {
    assert.match(PKG.version, /^\d+\.\d+\.\d+$/, PKG.version);
});

test('server.js derives VERSION from package.json, no literal stamp', () => {
    const serverJs = read('server.js');
    assert.ok(!/const VERSION = '\d+\.\d+\.\d+'/.test(serverJs),
        'server.js must not hardcode the version');
    assert.ok(serverJs.includes("require('./package.json').version"),
        'server.js must read the version from package.json');
});

test('install.sh derives VERSION from package.json, no literal stamp', () => {
    const installSh = read('install.sh');
    assert.ok(!/^VERSION="\d+\.\d+\.\d+"$/m.test(installSh),
        'install.sh must not hardcode the version');
    assert.ok(installSh.includes('"$SRC_DIR/package.json"'),
        'install.sh must read the version from package.json');
    // The extraction the script runs must resolve to the real version.
    const extracted = execFileSync('sed', ['-n',
        's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p',
        path.join(ROOT, 'package.json')], { encoding: 'utf8' })
        .split('\n')[0].trim();
    assert.strictEqual(extracted, PKG.version);
});

test('README title carries no version', () => {
    const firstLine = read('README.md').split('\n')[0];
    assert.strictEqual(firstLine, '# Karaoke Request System');
});

test('no live file besides package.json carries the version literal', () => {
    // CHANGES.md is the release history and package-lock.json is
    // npm-managed; both legitimately name past/current versions.
    // docs/ holds dated review documents, also historical.
    for (const rel of ['server.js', 'install.sh', 'README.md', 'Dockerfile',
        'docker-entrypoint.sh', 'start-docker.sh', 'docker-compose.yaml']) {
        assert.ok(!read(rel).includes(PKG.version),
            rel + ' must not carry the version literal ' + PKG.version);
    }
});

test('the running server reports the package.json version', async (t) => {
    const srv = await startServer();
    t.after(() => srv.stop());
    const r = await srv.request('GET', '/api/config');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.version, PKG.version);
});
