// Tests for the filler auto-start hardening (v3.9.46): a song end
// must still start the filler when the folder pick hits a stale
// entry, and when the folder restore failed at startup.
//
// Measured in headless Chromium against the real player (v3.9.41):
// the core auto-start path works (onTrackEnded fires, the gates
// pass, both filler sources start), but a song end is lost whenever
// the filler start fails once: pickFillerFolderFile returned null
// on the first getFile() failure, so one stale entry (a file
// deleted, moved, or locked since the folder was enumerated)
// killed the auto-start whenever the random pick landed on it
// (8 nulls in 12 picks with 4 stale entries among 6 files); and
// startFillerTrack never retried a folder restore that failed at
// startup, so a lapsed permission at load meant dead air at every
// song end even though the mode and auto music were on (the only
// trace was the small filler-status line; the main line just said
// "Nothing playing").
//
// The fix: the pick tries every candidate file until one opens; the
// start retries the folder restore once when a handle is stored but
// not attached; and a failed auto-start with no singer following
// puts the reason on the main line instead of "Nothing playing".
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP_JS = fs.readFileSync(path.join(__dirname, '..', 'public', 'player', 'app.js'), 'utf8');

function extractFunction(src, name) {
    const m = src.match(new RegExp('async function ' + name + '\\(\\) \\{[\\s\\S]*?\\n\\}'));
    assert.ok(m, 'expected to find ' + name + ' in app.js');
    return m[0];
}

// Drive the real pickFillerFolderFile (extracted from app.js) with
// stubbed folder state: entries whose handle opens, and entries
// whose handle throws (stale: deleted, moved, or locked since the
// folder was enumerated).
function makePickHarness(entries) {
    const sandbox = {
        fillerFolderAttached: true,
        fillerHandle: { name: 'filler' },
        fillerFiles: entries.map(e => ({ handle: e.handle, name: e.name, path: e.name })),
        lastFillerFileName: '',
        enumerateFillerFiles: async () => { throw new Error('enumerate must not run with a non-empty list'); },
        updateFillerFolderUI: () => {},
        Math,
        console
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    const fnSrc = extractFunction(APP_JS, 'pickFillerFolderFile');
    vm.runInContext(fnSrc + '\nthis.__pick = pickFillerFolderFile;', sandbox);
    return {
        pick: () => vm.runInContext('__pick()', sandbox),
        get lastFillerFileName() { return sandbox.lastFillerFileName; },
        set lastFillerFileName(v) { sandbox.lastFillerFileName = v; },
        get fillerFiles() { return sandbox.fillerFiles; }
    };
}

function goodHandle(name) {
    return { getFile: async () => ({ name, arrayBuffer: async () => new ArrayBuffer(0) }) };
}
function staleHandle() {
    return { getFile: async () => { throw new Error('file is no longer on the drive'); } };
}

test('pick tries every candidate: stale entries do not kill the pick', async () => {
    const h = makePickHarness([
        { name: 'stale-1.mp3', handle: staleHandle() },
        { name: 'stale-2.mp3', handle: staleHandle() },
        { name: 'stale-3.mp3', handle: staleHandle() },
        { name: 'stale-4.mp3', handle: staleHandle() },
        { name: 'good-a.mp3', handle: goodHandle('good-a.mp3') },
        { name: 'good-b.mp3', handle: goodHandle('good-b.mp3') }
    ]);
    let nulls = 0;
    const picks = [];
    for (let i = 0; i < 12; i++) {
        const f = await h.pick();
        picks.push(f ? f.name : null);
        if (!f) nulls++;
    }
    assert.strictEqual(nulls, 0, 'expected no null picks with 2 good files among 6, got ' + nulls + ': ' + JSON.stringify(picks));
    assert.ok(picks.includes('good-a.mp3') && picks.includes('good-b.mp3'), 'expected both good files to be picked across the runs, got ' + JSON.stringify(picks));
});

test('pick still honours the no-repeat rule (the file that just played stays out)', async () => {
    const h = makePickHarness([
        { name: 'good-a.mp3', handle: goodHandle('good-a.mp3') },
        { name: 'good-b.mp3', handle: goodHandle('good-b.mp3') }
    ]);
    const first = await h.pick();
    assert.ok(first, 'expected a first pick');
    const second = await h.pick();
    assert.ok(second, 'expected a second pick');
    assert.notStrictEqual(second.name, first.name, 'the second pick must not repeat the file that just played');
});

test('pick returns null only when every entry fails to open', async () => {
    const h = makePickHarness([
        { name: 'stale-1.mp3', handle: staleHandle() },
        { name: 'stale-2.mp3', handle: staleHandle() }
    ]);
    const f = await h.pick();
    assert.strictEqual(f, null, 'expected null when no entry opens');
});

test('pick returns null when no folder is attached', async () => {
    const h = makePickHarness([{ name: 'good-a.mp3', handle: goodHandle('good-a.mp3') }]);
    // Detach by emptying the handle through the harness state: the
    // extracted function reads the sandbox globals, so rebuild it
    // with the folder detached.
    const sandbox = {
        fillerFolderAttached: false,
        fillerHandle: null,
        fillerFiles: [],
        lastFillerFileName: '',
        enumerateFillerFiles: async () => [],
        updateFillerFolderUI: () => {},
        Math,
        console
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(extractFunction(APP_JS, 'pickFillerFolderFile') + '\nthis.__pick = pickFillerFolderFile;', sandbox);
    const f = await vm.runInContext('__pick()', sandbox);
    assert.strictEqual(f, null, 'expected null with no folder attached');
});

test('startFillerTrack retries the folder restore when a handle is stored but not attached', () => {
    const m = APP_JS.match(/async function startFillerTrack\(fadeMs, forLoadWindow\) \{[\s\S]*?\n\}/);
    assert.ok(m, 'expected to find startFillerTrack in app.js');
    const body = m[0];
    const retryAt = body.indexOf('await restoreFillerFolder();');
    const pickAt = body.indexOf('pickFillerFolderFile()');
    assert.ok(retryAt !== -1, 'startFillerTrack must retry the folder restore');
    assert.ok(body.includes('if (!fillerFolderAttached && fillerHandle)'), 'the restore retry must only run when a handle is stored but not attached');
    assert.ok(pickAt !== -1 && retryAt < pickAt, 'the restore retry must run before the folder pick');
    assert.ok(body.includes("return startSpotifyFiller(fadeMs, forLoadWindow, startGen);"), 'the Spotify path must be untouched by the retry (local folder only)');
});

test('onTrackEnded shows why the filler did not start when no singer follows', () => {
    const m = APP_JS.match(/async function onTrackEnded\(\) \{[\s\S]*?\n\}/);
    assert.ok(m, 'expected to find onTrackEnded in app.js');
    const body = m[0];
    assert.ok(body.includes('let fillerFailedAtSongEnd = false;'), 'onTrackEnded must remember a failed filler start');
    assert.ok(body.includes('fillerFailedAtSongEnd = true;'), 'the flag must be set when startFillerTrack returns false');
    assert.ok(body.includes("(fillerFailedAtSongEnd && state.fillerStatus)"), 'the idle line must show the filler status reason when the filler failed');
    assert.ok(body.includes("? state.fillerStatus : 'Nothing playing';"), 'the idle line must still say "Nothing playing" when the filler was not wanted');
});
