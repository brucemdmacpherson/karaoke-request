// Tests for the Release workflow automation (PR #149, Dec 6, 2026):
// feature PRs add their entry under "## Unreleased" in CHANGES.md
// and carry no version; cutting a release is one manual run of the
// Release workflow, which bumps the patch version, promotes the
// Unreleased entries with scripts/promote-changelog.mjs, commits to
// main, and dispatches the Docker build. The Docker workflow no
// longer builds on plain pushes, so a merge push cannot emit an
// artifact stamped with the previous version's number.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'promote-changelog.mjs');
const SCRIPT_URL = pathToFileURL(SCRIPT).href;

function read(rel) {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

const FIXTURE = [
    '## Unreleased',
    '',
    '- **First thing (PR #1).** Details one.',
    '- **Second thing (PR #2).** Details two.',
    '',
    '# Karaoke Request System v1.0.0 - Changes (2026-01-01)',
    '',
    'Change record: `2026-01-01 | Buddy | Muse | Muse Spark | v1.0.0: the old release.`',
    '',
    '## NEW in v1.0.0',
    '',
    '- old entry stays',
    '',
].join('\n');

test('checkUnreleased accepts an Unreleased section with content', async () => {
    const { checkUnreleased } = await import(SCRIPT_URL);
    const check = checkUnreleased(FIXTURE);
    assert.strictEqual(check.ok, true);
    assert.ok(check.body.includes('First thing'));
});

test('checkUnreleased fails when the heading is missing', async () => {
    const { checkUnreleased } = await import(SCRIPT_URL);
    const check = checkUnreleased('# Karaoke Request System v1.0.0 - Changes (2026-01-01)\n');
    assert.strictEqual(check.ok, false);
    assert.match(check.reason, /no "## Unreleased" section/);
});

test('checkUnreleased fails when the section is empty', async () => {
    const { checkUnreleased } = await import(SCRIPT_URL);
    const empty = '## Unreleased\n\n# Karaoke Request System v1.0.0 - Changes (2026-01-01)\n';
    const check = checkUnreleased(empty);
    assert.strictEqual(check.ok, false);
    assert.match(check.reason, /empty/);
});

test('promoteChangelog promotes, dates, and preserves older entries', async () => {
    const { promoteChangelog, checkUnreleased } = await import(SCRIPT_URL);
    const out = promoteChangelog(FIXTURE, { version: '1.0.1', date: '2026-01-02' });
    // A fresh empty Unreleased heading is reseeded on top.
    assert.ok(out.startsWith('## Unreleased\n\n# Karaoke Request System v1.0.1 - Changes (2026-01-02)'),
        out.split('\n').slice(0, 3).join('\n'));
    assert.strictEqual(checkUnreleased(out).ok, false,
        'the reseeded Unreleased section must be empty');
    // The change record summarizes the bullets' bold leads.
    assert.ok(out.includes('Change record: `2026-01-02 | Release | GitHub Actions | workflow | ' +
        'v1.0.1: First thing (PR #1); Second thing (PR #2).`'));
    // The entries move under the new version heading, unchanged.
    assert.ok(out.includes('## NEW in v1.0.1\n\n- **First thing (PR #1).** Details one.\n' +
        '- **Second thing (PR #2).** Details two.'));
    // Older sections survive, after the new one, byte for byte.
    const oldTail = FIXTURE.slice(FIXTURE.indexOf('# Karaoke Request System v1.0.0'));
    assert.ok(out.endsWith(oldTail));
    assert.ok(out.indexOf('v1.0.1 - Changes') < out.indexOf('v1.0.0 - Changes'));
});

test('promoteChangelog refuses an empty Unreleased section', async () => {
    const { promoteChangelog } = await import(SCRIPT_URL);
    assert.throws(
        () => promoteChangelog('## Unreleased\n\n# Older\n', { version: '1.0.1', date: '2026-01-02' }),
        /empty/);
    assert.throws(
        () => promoteChangelog(FIXTURE, { version: 'banana', date: '2026-01-02' }),
        /X\.Y\.Z/);
});

test('CLI --check passes on the repo CHANGES.md and fails on an empty one', () => {
    const okRun = spawnSync(process.execPath, [SCRIPT, '--check'], { encoding: 'utf8' });
    assert.strictEqual(okRun.status, 0, okRun.stderr);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'promote-check-'));
    const file = path.join(dir, 'CHANGES.md');
    fs.writeFileSync(file, '## Unreleased\n\n# Older\n');
    const badRun = spawnSync(process.execPath,
        [SCRIPT, '--check', '--file', file], { encoding: 'utf8' });
    assert.strictEqual(badRun.status, 1);
    assert.match(badRun.stderr, /empty/);
});

test('CLI promotion rewrites a changelog copy in place', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'promote-run-'));
    const file = path.join(dir, 'CHANGES.md');
    fs.writeFileSync(file, FIXTURE);
    const run = spawnSync(process.execPath,
        [SCRIPT, '--version', '2.0.0', '--date', '2026-02-03', '--file', file],
        { encoding: 'utf8' });
    assert.strictEqual(run.status, 0, run.stderr);
    const out = fs.readFileSync(file, 'utf8');
    assert.ok(out.includes('# Karaoke Request System v2.0.0 - Changes (2026-02-03)'));
    assert.ok(out.includes('- old entry stays'));
});

test('the repo CHANGES.md carries the promoted v3.9.68 stack entries', () => {
    // The stack entries were seeded under Unreleased by PRs
    // #148/#149 and promoted into the v3.9.68 section when the
    // first Release run cut that version, so they are asserted
    // there now; the check/promotion behavior itself is covered
    // against fixtures above, not against live seed content.
    const changes = read('CHANGES.md');
    assert.strictEqual(changes.indexOf('## Unreleased'), 0,
        'CHANGES.md tops with the Unreleased section');
    const v68 = changes.indexOf('# Karaoke Request System v3.9.68 - Changes');
    assert.ok(v68 > 0, 'the v3.9.68 section exists below Unreleased');
    const v67 = changes.indexOf('# Karaoke Request System v3.9.67 - Changes', v68);
    const section = changes.slice(v68, v67 === -1 ? undefined : v67);
    assert.ok(section.includes('PR #148'), 'the promoted v3.9.68 section covers the single-source PR');
    assert.ok(section.includes('PR #149'), 'the promoted v3.9.68 section covers the Release workflow PR');
});

test('release.yml is dispatch-only, can push and dispatch, and runs the release steps', () => {
    const yml = read('.github/workflows/release.yml');
    assert.match(yml, /^on:\n  workflow_dispatch:/m, 'Release must be workflow_dispatch only');
    assert.ok(!/^ {2}push:/m.test(yml), 'Release must not trigger on push');
    assert.match(yml, /permissions:\n  contents: write\n  actions: write/,
        'Release needs contents+actions write');
    assert.ok(yml.includes('promote-changelog.mjs --check'),
        'Release must refuse an empty Unreleased section first');
    assert.ok(yml.includes('npm version patch'), 'Release must bump via npm version patch');
    assert.ok(yml.includes('promote-changelog.mjs --version'),
        'Release must promote the changelog for the new version');
    assert.ok(yml.includes('gh workflow run docker-build.yml'),
        'Release must dispatch the Docker build');
});

test('docker-build.yml no longer builds on plain pushes but keeps the artifact contract', () => {
    const yml = read('.github/workflows/docker-build.yml');
    assert.match(yml, /^on:\n  workflow_dispatch:/m, 'Docker build must be dispatch-only');
    assert.ok(!/^ {2}push:/m.test(yml), 'Docker build must not trigger on push');
    assert.ok(yml.includes("require('./package.json').version"),
        'artifact version still comes from package.json');
    assert.ok(yml.includes('karaoke-request-${{ steps.version.outputs.version }}'),
        'artifact naming is unchanged');
    assert.ok(yml.includes('retention-days: 90'), 'artifact retention stays 90 days');
});
