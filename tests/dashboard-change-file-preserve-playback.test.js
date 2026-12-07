// Dashboard Change Track must preserve playback (Bruce
// decision, Dec 7, 2026).
//
// The two change-track paths used to differ:
//   - The player's own picker (applyChangeFile in
//     public/player/app.js) swaps the track attached to the
//     queue item metadata-only: the item's trackId / artist /
//     title / kind change, the history entry follows via a
//     'track-changed' event, the queue syncs, and when the
//     edited item is the one ON STAGE the attach is
//     record-only: nothing stops, reloads, or restarts, and
//     no warm/prefetch work is aimed at the performing item.
//     For a non-playing item it rewarms (rewarmChangedFile):
//     a stale prefetch / warm cache keyed to the old track is
//     discarded and the prefetch re-aimed at the new track.
//   - The dashboard path (admin.html pickTrack ->
//     playerCommand('queue-change-file') -> the server applies
//     the swap to the shared queue file at command time and
//     queues the command -> the player's applyServerCommand
//     'queue-change-file' branch) did the same metadata swap
//     and history event, but when the item was the one on
//     stage (nowPlaying) it then called stopPlayback(),
//     cleared state.current, and loadTrack()ed the item from
//     the new file: the singer's performance stopped and
//     restarted mid-song. It also never rewarmed a changed
//     next-up item and never pushed an immediate sync.
//
// These tests extract the REAL applyServerCommand (plus the
// real syncNow / rewarmChangedFile / invalidateNextPrefetch
// it now shares with the picker path) into a vm sandbox with
// a loaded, playing on-stage track, and pin:
//   1. On-stage dashboard change: attachment + history swap
//      land, playback is untouched (no stop of either kind,
//      no load, state.current intact), no rewarm is aimed at
//      the performing item, and the change syncs at once.
//   2. Non-playing next-up dashboard change: simple swap as
//      before, PLUS the picker's rewarm: the stale prefetch /
//      warm cache for the old track is discarded and the
//      prefetch re-aimed; the on-stage track is untouched.
//   3. Non-playing later singer: swap lands, the next-up
//      prefetch (for a different item) is left alone, no
//      stop/load anywhere.
//   4. Wiring: the dashboard branch carries no stop/load at
//      all, and the server's command-time shared-file swap
//      (the sync path both sides read) is unchanged.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const APP_JS = fs.readFileSync(path.join(ROOT, 'public', 'player', 'app.js'), 'utf8');
const SERVER_JS = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');

// Brace-matching extractor: pulls one whole function out of
// app.js even when its body nests blocks (applyServerCommand
// is one long if/else chain).
function extractBlock(src, startMarker) {
    const start = src.indexOf(startMarker);
    assert.notStrictEqual(start, -1, 'marker not found: ' + startMarker);
    const open = src.indexOf('{', start);
    let depth = 0;
    let inSingle = false, inDouble = false, inTemplate = false, inLine = false, inBlock = false, esc = false;
    for (let i = open; i < src.length; i++) {
        const ch = src[i], next = src[i + 1];
        if (inLine) { if (ch === '\n') inLine = false; continue; }
        if (inBlock) { if (ch === '*' && next === '/') { inBlock = false; i++; } continue; }
        if (inSingle) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '\'') inSingle = false; continue; }
        if (inDouble) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inDouble = false; continue; }
        if (inTemplate) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '`') inTemplate = false; continue; }
        if (ch === '/' && next === '/') { inLine = true; continue; }
        if (ch === '/' && next === '*') { inBlock = true; continue; }
        if (ch === '\'') { inSingle = true; continue; }
        if (ch === '"') { inDouble = true; continue; }
        if (ch === '`') { inTemplate = true; continue; }
        if (ch === '{') depth++;
        else if (ch === '}') { depth--; if (depth === 0) return src.slice(start, i + 1); }
    }
    assert.fail('unbalanced braces from marker: ' + startMarker);
}

function extractFn(src, name, isAsync) {
    const re = new RegExp((isAsync ? 'async function ' : 'function ') + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\}');
    const m = src.match(re);
    assert.ok(m, 'expected to find ' + name + ' in app.js');
    return m[0];
}

const NEW_TRACK = { id: 'new-track', artist: 'New Artist', title: 'New Title', kind: 'cdg' };

function makeEngine(opts) {
    const o = Object.assign({ editedIsStage: true }, opts || {});
    const stage = { queueId: 'q-stage', singer: 'On Stage', initials: 'OS', trackId: 'old-stage', artist: 'Old Artist', title: 'Old Title', kind: 'cdg', pitch: 0, singers: 1 };
    const next = { queueId: 'q-next', singer: 'Next Up', initials: 'NU', trackId: 'old-next', artist: 'Next Old', title: 'Next Old Song', kind: 'cdg', pitch: 0, singers: 1 };
    const later = { queueId: 'q-later', singer: 'Later', initials: 'LA', trackId: 'old-later', artist: 'Later Old', title: 'Later Old Song', kind: 'cdg', pitch: 0, singers: 1 };
    const edited = o.editedIsStage ? stage : (o.edited === 'later' ? later : next);
    // The performance on stage: state.current is the loaded
    // track object the stage is actually playing. It is a
    // distinct object from any queue item; preserving
    // playback means this reference (and the calls that would
    // tear it down) survive the command untouched.
    const performance = { item: stage, loadedTrackId: 'old-stage', positionSec: 83.5 };
    const calls = {
        stopPlayback: 0, stopPlaybackWithFade: 0, loadTrack: [],
        history: [], maybePrefetch: 0, pollNow: 0, status: [], logs: [],
        saveQueueSession: 0, refreshQueue: 0
    };
    const sandbox = {
        console,
        PLAY_FADE_MS: 1000,
        state: {
            current: performance,
            queue: { state: { queue: [stage, next, later], nowPlaying: stage.queueId, sung: [] } },
            libraryById: new Map([[NEW_TRACK.id, NEW_TRACK]]),
            link: { pollNow: () => { calls.pollNow++; } }
        },
        $: () => ({ textContent: '' }),
        sendHistoryEvent: (type, item, track) => { calls.history.push({ type, queueId: item.queueId, trackId: track ? track.id : null }); },
        saveQueueSession: () => { calls.saveQueueSession++; },
        refreshQueue: () => { calls.refreshQueue++; },
        renderQueue: () => {},
        setStatus: (t) => { calls.status.push(String(t)); },
        stopPlayback: () => { calls.stopPlayback++; },
        stopPlaybackWithFade: async () => { calls.stopPlaybackWithFade++; },
        loadTrack: async (...args) => { calls.loadTrack.push(args); return true; },
        loadLog: (ev, detail) => { calls.logs.push(ev + '|' + (detail || '')); },
        maybePrefetchNext: () => { calls.maybePrefetch++; }
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    const src = [
        'let nextPrefetch = null;',
        'let warmCache = null;',
        'let nextPrefetchGen = 0;',
        extractFn(APP_JS, 'invalidateNextPrefetch', false),
        extractFn(APP_JS, 'syncNow', false),
        extractFn(APP_JS, 'rewarmChangedFile', false),
        extractBlock(APP_JS, 'async function applyServerCommand(cmd) {'),
        'this.__apply = applyServerCommand;',
        'this.__setWarm = (np, wc) => { nextPrefetch = np; warmCache = wc; };',
        'this.__getWarm = () => ({ nextPrefetch, warmCache });'
    ].join('\n');
    vm.runInContext(src, sandbox);
    return { sandbox, calls, stage, next, later, edited, performance };
}

const changeCmd = (item) => ({
    type: 'queue-change-file', queueId: item.queueId,
    trackId: NEW_TRACK.id, artist: NEW_TRACK.artist, title: NEW_TRACK.title, kind: 'cdg'
});

test('dashboard change on the ON-STAGE singer: attachment swaps, playback keeps playing', async () => {
    const eng = makeEngine({ editedIsStage: true });
    // A prefetch aimed at the NEXT singer must survive: the
    // rewarm is only for the edited item, and the edited item
    // here is the one performing.
    eng.sandbox.__setWarm({ queueId: eng.next.queueId, trackId: 'old-next', promise: null }, null);
    await eng.sandbox.__apply(changeCmd(eng.stage));
    // The attachment swap landed on the queue item, durably
    // (session save) and in the rendered queue.
    assert.strictEqual(eng.stage.trackId, 'new-track', 'the queue item now carries the new track');
    assert.strictEqual(eng.stage.artist, 'New Artist');
    assert.strictEqual(eng.stage.title, 'New Title');
    assert.strictEqual(eng.stage.kind, 'cdg');
    assert.strictEqual(eng.calls.saveQueueSession, 1, 'the swap was saved with the queue session');
    assert.strictEqual(eng.calls.refreshQueue, 1, 'the queue re-rendered');
    // The history entry follows the new track, keyed by the
    // same queue item.
    assert.deepStrictEqual(eng.calls.history, [{ type: 'track-changed', queueId: 'q-stage', trackId: 'new-track' }],
        'one track-changed history event for the on-stage item, carrying the new track');
    // Playback preserved: no stop of either kind, no reload,
    // and the loaded performance object is exactly as it was.
    assert.strictEqual(eng.calls.stopPlayback, 0, 'stopPlayback never ran: the performance was not stopped');
    assert.strictEqual(eng.calls.stopPlaybackWithFade, 0, 'no faded stop either');
    assert.deepStrictEqual(eng.calls.loadTrack, [], 'loadTrack never ran: the new file was not loaded under the singer');
    assert.strictEqual(eng.sandbox.state.current, eng.performance, 'state.current is untouched: the same performance is still on stage');
    assert.strictEqual(eng.performance.loadedTrackId, 'old-stage', 'the stage keeps playing the file it started with, to its end');
    assert.strictEqual(eng.performance.positionSec, 83.5, 'the playback position was not reset');
    // Record-only for the performing item, exactly like the
    // player's picker: no rewarm / prefetch work aimed at it.
    assert.strictEqual(eng.calls.maybePrefetch, 0, 'no rewarm was aimed at the performing item');
    assert.deepStrictEqual(eng.sandbox.__getWarm().nextPrefetch, { queueId: 'q-next', trackId: 'old-next', promise: null },
        'the next singer\'s prefetch was left alone');
    // The change still syncs at once through the link (the
    // shared server queue file already carries it from the
    // server's command-time swap; this push confirms the
    // player's copy agrees instead of waiting for a poll).
    assert.strictEqual(eng.calls.pollNow, 1, 'syncNow pushed the swapped queue state at once');
    assert.strictEqual(eng.calls.status.length, 1, 'the confirmation status was reached');
});

test('dashboard change on the next-up (non-playing) singer: swap plus picker-style rewarm, stage untouched', async () => {
    const eng = makeEngine({ editedIsStage: false, edited: 'next' });
    // The stale warm work for the edited item: a prefetch and
    // a completed warm cache, both keyed to the OLD track.
    eng.sandbox.__setWarm(
        { queueId: eng.next.queueId, trackId: 'old-next', promise: null },
        { queueId: eng.next.queueId, trackId: 'old-next' });
    await eng.sandbox.__apply(changeCmd(eng.next));
    assert.strictEqual(eng.next.trackId, 'new-track', 'the attachment swapped, as before');
    assert.strictEqual(eng.next.artist, 'New Artist');
    assert.strictEqual(eng.next.title, 'New Title');
    assert.deepStrictEqual(eng.calls.history, [{ type: 'track-changed', queueId: 'q-next', trackId: 'new-track' }],
        'the history entry follows the new track');
    assert.strictEqual(eng.calls.stopPlayback, 0, 'nothing stopped');
    assert.strictEqual(eng.calls.stopPlaybackWithFade, 0, 'nothing faded out');
    assert.deepStrictEqual(eng.calls.loadTrack, [], 'nothing loaded: a queued swap is metadata-only');
    assert.strictEqual(eng.sandbox.state.current, eng.performance, 'the on-stage performance is untouched');
    // The picker's rewarm consequence: stale warm work for
    // the edited item is discarded and the prefetch re-aimed
    // at the new track (its build paces itself in yielding
    // slices while a song is on stage, per the settled rule).
    assert.strictEqual(eng.sandbox.__getWarm().nextPrefetch, null, 'the stale prefetch for the old track was discarded');
    assert.strictEqual(eng.sandbox.__getWarm().warmCache, null, 'the stale warm cache for the old track was dropped');
    assert.ok(eng.calls.logs.some(l => l.startsWith('next-track prefetch discarded')),
        'the discard was logged');
    assert.strictEqual(eng.calls.maybePrefetch, 1, 'the prefetch was re-aimed at the new track');
    assert.strictEqual(eng.calls.pollNow, 1, 'the swap synced at once');
});

test('dashboard change on a later (non-playing, not next) singer: simple swap, next-up prefetch left alone', async () => {
    const eng = makeEngine({ editedIsStage: false, edited: 'later' });
    eng.sandbox.__setWarm({ queueId: eng.next.queueId, trackId: 'old-next', promise: null }, null);
    await eng.sandbox.__apply(changeCmd(eng.later));
    assert.strictEqual(eng.later.trackId, 'new-track', 'the attachment swapped');
    assert.deepStrictEqual(eng.calls.history, [{ type: 'track-changed', queueId: 'q-later', trackId: 'new-track' }]);
    assert.strictEqual(eng.calls.stopPlayback, 0);
    assert.strictEqual(eng.calls.stopPlaybackWithFade, 0);
    assert.deepStrictEqual(eng.calls.loadTrack, [], 'no load for a queued singer');
    assert.strictEqual(eng.sandbox.state.current, eng.performance, 'the performance is untouched');
    assert.deepStrictEqual(eng.sandbox.__getWarm().nextPrefetch, { queueId: 'q-next', trackId: 'old-next', promise: null },
        'the next singer\'s prefetch still aims at the next singer\'s (unchanged) track');
    assert.strictEqual(eng.calls.pollNow, 1, 'the swap synced at once');
});

test('wiring: the dashboard change-file branch has no stop/load, and the shared-file swap is unchanged', () => {
    const cmdSection = APP_JS.slice(APP_JS.indexOf('async function applyServerCommand(cmd) {'),
        APP_JS.indexOf('async function applyServerCommands'));
    const branchAt = cmdSection.indexOf("cmd.type === 'queue-change-file'");
    assert.notStrictEqual(branchAt, -1, 'the queue-change-file branch exists');
    const branch = cmdSection.slice(branchAt, cmdSection.indexOf("cmd.type === 'queue-move-boundary'", branchAt));
    assert.ok(!branch.includes('stopPlayback'), 'the branch never stops playback (plain or faded)');
    assert.ok(!branch.includes('loadTrack'), 'the branch never loads a track');
    assert.ok(!branch.includes('state.current = null'), 'the branch never clears the stage');
    assert.ok(branch.includes("sendHistoryEvent('track-changed'"), 'the history follow is kept');
    assert.ok(branch.includes('rewarmChangedFile(item)'), 'a non-playing change rewarms like the player picker');
    assert.ok(branch.includes('syncNow()'), 'the change syncs at once, like the player picker');

    // The sync path: at command time the server applies the
    // same swap to the shared queue file (players/<venue>/
    // player-state.json) both sides read, and settles the
    // history entry there, so the dashboard shows the pick
    // with no player connected and the player's own event
    // later lands as a no-op on the same entry.
    const mirrorAt = SERVER_JS.lastIndexOf("type === 'queue-change-file'");
    assert.notStrictEqual(mirrorAt, -1, 'the server mirror branch exists');
    const mirror = SERVER_JS.slice(mirrorAt, SERVER_JS.indexOf('state.pendingCommands.push(command);', mirrorAt));
    assert.ok(mirror.includes('item.trackId = command.trackId;'), 'the shared file item takes the new trackId');
    assert.ok(mirror.includes('item.artist = command.artist;'), 'the shared file item takes the new artist');
    assert.ok(mirror.includes('item.title = command.title;'), 'the shared file item takes the new title');
    assert.ok(mirror.includes('recordAttachedHistory'), 'the shared-file swap settles history at command time');
    assert.ok(mirror.includes("type: 'track-changed'"), 'the shared-file history settle is the track-changed upsert');
});
