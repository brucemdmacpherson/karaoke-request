// "Machine", not "Mac" (Dec 8, 2026, Bruce): Chrome runs on
// many operating systems, so the app never calls the computer
// running the player a "Mac". Shipped client text, UI strings,
// and comments say "machine" ("the machine's drive", "open the
// player on your machine"). This test scans the shipped client
// tree (plus server.js, whose comments describe the same
// machine) for a standalone word "Mac" so the wording cannot
// quietly regress. "MacPherson" (a name) and "macOS" (a specific
// OS, named on purpose where it matters) are not matches: the
// word-boundary pattern cannot match inside "MacPherson", and
// "macOS" is a different casing. Vendored third-party files are
// excluded by directory (listed explicitly): public/vendor and
// public/player/vendor. Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
const VENDOR_DIRS = [
    path.join(PUBLIC, 'vendor'),
    path.join(PUBLIC, 'player', 'vendor')
];
const MAC_WORD = /\bMac\b/;

function clientFiles(dir) {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (VENDOR_DIRS.includes(full)) continue;
            out.push(...clientFiles(full));
        } else if (/\.(?:html?|js)$/i.test(entry.name)) {
            out.push(full);
        }
    }
    return out;
}

test('no shipped client file calls the computer a "Mac"', () => {
    const files = clientFiles(PUBLIC);
    files.push(path.join(ROOT, 'server.js'));
    assert.ok(files.length > 20, 'the scan actually covers the client tree (' + files.length + ' files)');
    const offenders = [];
    for (const file of files) {
        const lines = fs.readFileSync(file, 'utf8').split('\n');
        lines.forEach((line, i) => {
            if (MAC_WORD.test(line)) {
                offenders.push(path.relative(ROOT, file) + ':' + (i + 1) + ': ' + line.trim());
            }
        });
    }
    assert.deepStrictEqual(offenders, [],
        'call the computer a "machine", not a "Mac" (Dec 8, 2026); Chrome is not Mac-only');
});
