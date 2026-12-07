// Sung-clear fix, player half (Dec 7, 2026): the dashboard's
// Clear sung list reaches the player as a queued sung-clear
// command (POST /api/sung/clear empties the shared file's
// sung list at command time and queues the command; the
// server half is pinned by tests/sung-clear-server.test.js).
// This half pins what the player does with it:
//
//   1. The queue module's clearSung() empties ONLY the sung
//      list: queue, rotation and now-playing are untouched,
//      and serialize() (the session copy) agrees.
//   2. The real applyServerCommand sung-clear branch, run
//      against the REAL queue module, empties the player's
//      sung list, saves the queue session, and pushes a sync
//      at once; the next syncBody() (the payload the link
//      sends on that push) carries an empty sung array, so
//      the player's own sync cannot resurrect the cleared
//      entries into the shared file, while its queue rides
//      along unchanged.
//   3. Wiring: sung-clear is in QUEUE_MUTATING_COMMAND_TYPES
//      (the server applies its effect to the shared file at
//      command time, like every other member, so boot
//      adoption must count a pending one as the file having
//      moved and ack it without re-applying), the branch
//      calls clearSung + saveQueueSession + syncNow and
//      nothing heavier, and the server's /api/sung/clear is
//      the producer (file clear + queued command under the
//      browserPlayerOn gate).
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
const KaraokeQueue = require(path.join(ROOT, 'public', 'player', 'lib', 'queue.js'));

// Brace-matching extractor: pulls one whole function out of
// app.js even when its body nests blocks (applyServerCommand
// is one long if/else chain). Same helper as
// dashboard-change-file-preserve-playback.test.js.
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

const QUEUED = { queueId: 'q-wait', singer: 'Waiting Wendy', initials: 'WW', trackId: 'lyrx:wait', artist: 'Wait Artist', title: 'Waiting Song', kind: 'cdg', rotation: 1, paused: false, pitch: 0, singers: 1 };
const SUNG_A = { queueId: 'q-sung-a', singer: 'Sung Ana', initials: 'SA', trackId: 'lyrx:a', artist: 'Sung Artist', title: 'Sung Song A', kind: 'cdg', rotation: 1, paused: false, pitch: 0, singers: 1, sungAt: '2026-12-07T20:00:00.000Z' };
const SUNG_B = { queueId: 'q-sung-b', singer: 'Sung Ben', initials: 'SB', trackId: 'lyrx:b', artist: 'Sung Artist', title: 'Sung Song B', kind: 'cdg', rotation: 1, paused: false, pitch: 0, singers: 1, sungAt: '2026-12-07T20:05:00.000Z' };

function seededQueue() {
    const q = KaraokeQueue.createQueue({});
    q.restore({
        queue: [Object.assign({}, QUEUED)],
        nowPlaying: QUEUED.queueId,
        pitch: 0,
        currentRotation: 1,
        lastAddedQueueId: null,
        sung: [Object.assign({}, SUNG_A), Object.assign({}, SUNG_B)],
        counter: 9
    });
    return q;
}

test('queue module: clearSung empties only the sung list', () => {
    const q = seededQueue();
    assert.equal(q.state.sung.length, 2, 'seeded with two sung entries');
    q.clearSung();
    assert.deepEqual(q.state.sung, [], 'the sung list is empty');
    assert.deepEqual(q.serialize().sung, [], 'and the serialized session copy agrees');
    assert.deepEqual(q.state.queue.map(x => x.queueId), ['q-wait'], 'the queue is untouched');
    assert.equal(q.state.nowPlaying, 'q-wait', 'what is on stage is untouched');
    assert.equal(q.state.currentRotation, 1, 'the rotation is untouched');
    // Idempotent: clearing an already-empty list is a no-op,
    // which is what makes a boot-adopted sung-clear safe to
    // apply a second time.
    q.clearSung();
    assert.deepEqual(q.state.sung, []);
});

function makeEngine() {
    const calls = { pollNow: 0, saveQueueSession: 0, refreshQueue: 0, status: [] };
    const queue = seededQueue();
    const sandbox = {
        console,
        state: {
            queue,
            pitch: 0,
            filler: false,
            spotifyFillerPlaying: false,
            fillerStatus: '',
            settings: {},
            spotifyTokens: null,
            spotifyPlaylists: [],
            libraryById: new Map(),
            link: { pollNow: () => { calls.pollNow++; } }
        },
        $: () => ({ textContent: '' }),
        saveQueueSession: () => { calls.saveQueueSession++; },
        refreshQueue: () => { calls.refreshQueue++; },
        setStatus: (t) => { calls.status.push(String(t)); },
        isFillerCurrent: () => false,
        autoMusicOn: () => false,
        fillerVolumeLevel: () => 0.8
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    const src = [
        extractFn(APP_JS, 'syncNow', false),
        extractFn(APP_JS, 'syncBody', false),
        extractBlock(APP_JS, 'async function applyServerCommand(cmd) {'),
        'this.__apply = applyServerCommand;',
        'this.__syncBody = syncBody;'
    ].join('\n');
    vm.runInContext(src, sandbox);
    return { sandbox, calls, queue };
}

test('applyServerCommand sung-clear: empties the player list, saves, and the next sync payload carries no sung entries', async () => {
    const eng = makeEngine();
    assert.equal(eng.queue.state.sung.length, 2, 'the player starts with its two sung entries');
    const before = eng.sandbox.__syncBody();
    assert.equal(before.sung.length, 2, 'and a sync right now would carry both (the resurrection path)');

    await eng.sandbox.__apply({ id: 'cmd-test-1', type: 'sung-clear' });

    assert.deepEqual(eng.queue.state.sung, [], 'the command emptied the player\'s own sung list');
    assert.equal(eng.calls.saveQueueSession, 1, 'the emptied list was saved with the queue session');
    assert.equal(eng.calls.pollNow, 1, 'syncNow pushed at once instead of waiting for the poll');
    assert.deepEqual(eng.calls.status, [], 'no error surfaced while applying the command');

    const after = eng.sandbox.__syncBody();
    assert.deepEqual(after.sung, [], 'the next sync payload carries an empty sung array: no resurrection');
    assert.deepEqual(after.queue.map(x => x.queueId), ['q-wait'], 'the queue rides the same sync unchanged');
    assert.equal(after.nowPlaying, 'q-wait', 'the stage is untouched');
});

test('wiring: sung-clear is a queue-mutating command type, its branch is light, and the server produces it from /api/sung/clear', () => {
    const typesLine = APP_JS.slice(APP_JS.indexOf('const QUEUE_MUTATING_COMMAND_TYPES'), APP_JS.indexOf('];', APP_JS.indexOf('const QUEUE_MUTATING_COMMAND_TYPES')));
    assert.ok(typesLine.includes("'sung-clear'"),
        'sung-clear is in QUEUE_MUTATING_COMMAND_TYPES: its effect is in the shared file at command time, so boot adoption acks it without re-applying');

    const cmdSection = APP_JS.slice(APP_JS.indexOf('async function applyServerCommand(cmd) {'),
        APP_JS.indexOf('async function applyServerCommands'));
    const branchAt = cmdSection.indexOf("cmd.type === 'sung-clear'");
    assert.notStrictEqual(branchAt, -1, 'the sung-clear branch exists');
    const branch = cmdSection.slice(branchAt, cmdSection.indexOf("cmd.type === 'ticker'", branchAt));
    assert.ok(branch.includes('state.queue.clearSung()'), 'the branch empties the queue state\'s sung list');
    assert.ok(branch.includes('saveQueueSession()'), 'the branch persists the session');
    assert.ok(branch.includes('syncNow()'), 'the branch pushes the emptied list at once');
    assert.ok(!branch.includes('stopPlayback'), 'the branch never touches playback');
    assert.ok(!branch.includes('state.queue.clear()'), 'the branch never clears the queue itself');

    const clearAt = SERVER_JS.indexOf("app.post('/api/sung/clear'");
    assert.notStrictEqual(clearAt, -1, 'the clear endpoint exists');
    const clearBody = SERVER_JS.slice(clearAt, SERVER_JS.indexOf("app.post('/api/queue/:id/move'", clearAt));
    assert.ok(clearBody.includes('h.state.sung = [];'), 'the local list still empties');
    assert.ok(clearBody.includes('browserPlayerOn'), 'the player half is gated on the browser player being on');
    assert.ok(clearBody.includes('state.sung = [];'), 'the shared file\'s sung list empties at command time');
    assert.ok(clearBody.includes("type: 'sung-clear'"), 'a sung-clear command is queued');
    assert.ok(clearBody.includes('pendingCommands.push'), 'through the shared pendingCommands mechanism');
});
