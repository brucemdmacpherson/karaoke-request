// No native dialogs anywhere (Dec 8, 2026, Bruce's standing
// rule): the browser's blocking dialog calls are banned from
// every shipped client file. On the show setup, the dashboard
// and the player are same-site tabs sharing a renderer
// process, and a native dialog blocks its main thread: Bruce
// isolated the Dec 8 karaoke-track stutter to exactly those
// moments (the post-add OK popup, the rotation removal
// question), while Spotify filler, playing through its own
// element, never stuttered. The dashboard now uses
// showAdminNotice / askConfirm / askPassword, the player
// showPlayerNotice / askPlayerConfirm, and the overlay editor
// askEditorConfirm / askEditorName, all in-page. This test
// scans the shipped client tree so the rule cannot quietly
// regress. Vendored third-party files are excluded by
// directory (listed explicitly): public/vendor and
// public/player/vendor. Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const PUBLIC = path.join(__dirname, '..', 'public');
const CREATOR_PUBLIC = path.join(__dirname, '..', 'creator-service', 'public');
const VENDOR_DIRS = [
    path.join(PUBLIC, 'vendor'),
    path.join(PUBLIC, 'player', 'vendor')
];
const CALL_PATTERNS = [
    { name: 'alert call', re: /\balert\s*\(/ },
    { name: 'confirm call', re: /\bconfirm\s*\(/ },
    { name: 'prompt call', re: /\bprompt\s*\(/ }
];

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

test('no shipped client file calls a native dialog', () => {
    const files = clientFiles(PUBLIC).concat(clientFiles(CREATOR_PUBLIC));
    assert.ok(files.length > 20, 'the scan actually covers the client tree (' + files.length + ' files)');
    const offenders = [];
    for (const file of files) {
        const src = fs.readFileSync(file, 'utf8');
        for (const { name, re } of CALL_PATTERNS) {
            if (re.test(src)) offenders.push(path.relative(path.join(__dirname, '..'), file) + ': ' + name);
        }
    }
    assert.deepStrictEqual(offenders, [],
        'native dialogs are banned (Dec 8, 2026); use the in-page notice/confirm helpers instead');
});

test('the in-page replacements exist in each surface', () => {
    // Since the Dec 14, 2026 consolidation (Phase 1) the helpers
    // are thin wrappers over the shared lib/notice.js and
    // lib/confirm.js components, which build the one banner and
    // the one modal per page; the per-surface modal markup the
    // pages used to hand-copy is gone.
    const admin = fs.readFileSync(path.join(PUBLIC, 'admin.html'), 'utf8');
    assert.ok(admin.includes('function showAdminNotice('), 'dashboard notice helper exists');
    assert.ok(admin.includes('function askConfirm('), 'dashboard confirm helper exists');
    assert.ok(admin.includes('function askPassword('), 'dashboard password-entry helper exists');
    assert.ok(admin.includes('/player/lib/notice.js'), 'dashboard loads the shared notice component');
    assert.ok(admin.includes('/player/lib/confirm.js'), 'dashboard loads the shared confirm module');
    assert.ok(admin.includes('KaraokeNotice.create'), 'dashboard notice is the shared component');
    assert.ok(admin.includes('KaraokeConfirm.shared'), 'dashboard dialog is the shared instance');
    assert.ok(!admin.includes('id="adminConfirmModal"'), 'dashboard hand-copied confirm markup is gone');
    const app = fs.readFileSync(path.join(PUBLIC, 'player', 'app.js'), 'utf8');
    assert.ok(app.includes('function askPlayerConfirm('), 'player confirm helper exists');
    assert.ok(app.includes('function showPlayerNotice('), 'player notice helper exists');
    assert.ok(app.includes('KaraokeConfirm.shared'), 'player dialog is the shared instance');
    const playerHtml = fs.readFileSync(path.join(PUBLIC, 'player', 'index.html'), 'utf8');
    assert.ok(playerHtml.includes('lib/confirm.js'), 'player page loads the shared confirm module');
    assert.ok(playerHtml.includes('lib/notice.js'), 'player page loads the shared notice component');
    assert.ok(!playerHtml.includes('id="playerConfirmModal"'), 'player hand-copied confirm markup is gone');
    assert.ok(!playerHtml.includes('id="editorConfirmModal"'), 'editor hand-copied confirm markup is gone');
    const editor = fs.readFileSync(path.join(PUBLIC, 'player', 'overlays.js'), 'utf8');
    assert.ok(editor.includes('function askEditorConfirm('), 'editor confirm helper exists');
    assert.ok(editor.includes('function askEditorName('), 'editor name-entry helper exists');
    assert.ok(editor.includes('KaraokeConfirm.shared'), 'editor asks through the same shared instance as the player');
});

test('the history-add success popup is gone, not replaced', () => {
    const admin = fs.readFileSync(path.join(PUBLIC, 'admin.html'), 'utf8');
    assert.ok(!admin.includes('to the player queue.`'), 'no "Added ... to the player queue." popup text remains');
    assert.ok(!admin.includes('to the rotation (position #'), 'no "Added ... to the rotation (position #N)." popup text remains');
    assert.ok(admin.includes('if (data.needsPick)'), 'the no-track-yet case still surfaces, as a notice');
});
