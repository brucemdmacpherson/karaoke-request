// Player boot adoption of the shared server queue file
// (Bruce's architecture, Dec 5, 2026): the queue lives in one
// server-side file (the venue's player-state.json) that the
// dashboard and the player both reference. The dashboard edits
// it directly; the player writes its changes through on every
// sync AND reads it on boot, adopting it over a stale local
// session copy, so a player that was closed while the host
// removed or sang singers from the dashboard opens to the
// file's queue, not to its own outdated restore (which its
// first sync would otherwise push back over the file).
//
// These tests extract adoptServerQueueState (and the
// save/restore session stamping) from the real app.js into a
// vm sandbox with a real lib/queue.js queue, a stub link, and
// a stub sessionStorage, and pin:
//   1. Bruce's incident: local restore holds two singers; the
//      file's queue is empty (one deleted, one sung from the
//      dashboard), the sung list holds the sung one, and the
//      two dashboard commands are still pending. Boot adopts:
//      local queue empties, the sung list is the file's.
//   2. Another player ran the show: the file holds singers
//      this tab never had; boot adopts them wholesale, and
//      the id counter moves past the adopted ids.
//   3. The local copy is the freshest (saved after the file
//      last moved, no dashboard edits waiting): boot does NOT
//      adopt; the operator's own unsynced change survives.
//   4. No shared file yet (browserPlayer off): no adoption;
//      the first sync will establish the file.
//   5. Wiring: initServerLink awaits the adoption BEFORE
//      link.start(), and saveQueueSession stamps savedAt.
//   6. Extension (all dashboard queue mutations apply to the
//      file at command time): adoption records the pending
//      queue-mutating command ids it already reflects, and
//      applyServerCommands acks those WITHOUT applying them
//      again (a relative move or rotation-next applied twice
//      would move the show twice), while a command that was
//      not in the adopted snapshot applies normally.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const PLAYER = path.join(ROOT, 'public', 'player');
const APP_JS = fs.readFileSync(path.join(PLAYER, 'app.js'), 'utf8');
const QueueLib = require(path.join(PLAYER, 'lib', 'queue.js'));

function extractFn(src, name, isAsync) {
    const re = new RegExp((isAsync ? 'async function ' : 'function ') + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\}');
    const m = src.match(re);
    assert.ok(m, 'expected to find ' + name + ' in app.js');
    return m[0];
}

const item = (queueId, singer, title) => ({
    queueId, trackId: 'lyrx:' + queueId.slice(1), artist: 'Artist ' + queueId, title,
    singer, initials: '', kind: 'cdg', rotation: 1, paused: false, pitch: 0
});

// Build a sandbox whose state.queue is a real queue restored
// from `localData`, with a stub link answering the GET /player
// call with `serverData`.
function extractConst(src, name) {
    const re = new RegExp('const ' + name + ' = [^;]*;');
    const m = src.match(re);
    assert.ok(m, 'expected to find const ' + name + ' in app.js');
    return m[0];
}

function bootSandbox({ localData, localSavedAt, serverData }) {
    const queue = QueueLib.createQueue({ placement: 'bottom' });
    if (localData) queue.restore(localData);
    const calls = { saves: 0, refreshes: 0, logs: [] };
    const sandbox = {
        console,
        state: { venueId: 'venue-1', queue },
        queueSessionSavedAt: localSavedAt || 0,
        saveQueueSession: () => { calls.saves++; },
        refreshQueue: () => { calls.refreshes++; },
        loadLog: (ev, detail) => { calls.logs.push(ev + ': ' + detail); }
    };
    vm.createContext(sandbox);
    // adoptServerQueueState references the mutating-type list
    // and the adopted-id set; declare the real ones.
    vm.runInContext(extractConst(APP_JS, 'QUEUE_MUTATING_COMMAND_TYPES'), sandbox);
    vm.runInContext(extractConst(APP_JS, 'adoptedCommandIds'), sandbox);
    // applyServerCommands (extracted by a test below) reads
    // and writes the boot-batch state (Dec 7, 2026); declare
    // it at its initial values.
    vm.runInContext('let serverCommandBatchSeen = false;', sandbox);
    vm.runInContext('let applyingBootBatch = false;', sandbox);
    vm.runInContext(extractFn(APP_JS, 'adoptServerQueueState', true), sandbox);
    const link = {
        adminFetch: async (p, init) => {
            assert.ok(p.endsWith('/player'), 'adoption reads the shared state endpoint: ' + p);
            assert.equal((init && init.method) || 'GET', 'GET');
            return { status: 200, data: serverData };
        }
    };
    return { sandbox, queue, calls, link };
}

test('adopts the file after offline dashboard edits (the incident)', async () => {
    const will = item('q1', 'Will', 'Wreck Of The Edmund Fitzgerald');
    const jordan = item('q2', 'Jordan', 'Bop To The Top');
    const { sandbox, queue, calls, link } = bootSandbox({
        localData: { queue: [will, jordan], sung: [], currentRotation: 1, counter: 3 },
        localSavedAt: Date.parse('2026-12-05T20:00:00Z'),
        serverData: {
            browserPlayer: true,
            queue: [],
            sung: [Object.assign({}, jordan, { sungAt: '2026-12-05T21:10:00.000Z' })],
            currentRotation: 1,
            pitch: 0,
            lastSeen: '2026-12-05T20:05:00.000Z',
            pendingCommands: [
                { id: 'cmd-a', type: 'queue-remove', queueId: 'q1' },
                { id: 'cmd-b', type: 'queue-mark-sung', queueId: 'q2' }
            ]
        }
    });
    const adopted = await sandbox.adoptServerQueueState(link);
    assert.equal(adopted, true, 'the file wins over the stale session copy');
    assert.deepEqual(queue.state.queue, [], 'the deleted and the sung singer are both out of the local queue');
    assert.equal(queue.state.sung.length, 1, 'the sung list came from the file');
    assert.equal(queue.state.sung[0].queueId, 'q2');
    assert.equal(calls.saves, 1, 'the adopted queue replaced the session copy');
    assert.equal(calls.refreshes, 1, 'the queue UI refreshed');
    assert.ok(calls.logs.some(l => l.startsWith('server queue adopted')), 'the adoption is in Load Diagnostics');
});

test('adopts a queue another player built, and new ids cannot collide', async () => {
    const theirs1 = item('q7', 'Other Singer', 'Their Song One');
    const theirs2 = item('q9', 'Other Duet', 'Their Song Two');
    const { sandbox, queue, link } = bootSandbox({
        localData: { queue: [item('q1', 'Stale Singer', 'Old Song')], sung: [], currentRotation: 1, counter: 2 },
        localSavedAt: Date.parse('2026-12-05T18:00:00Z'),
        serverData: {
            browserPlayer: true,
            queue: [theirs1, theirs2],
            sung: [],
            currentRotation: 2,
            pitch: 0,
            lastSeen: '2026-12-05T21:00:00.000Z',
            pendingCommands: []
        }
    });
    const adopted = await sandbox.adoptServerQueueState(link);
    assert.equal(adopted, true, 'a player seen polling after the local save means the file is newer');
    assert.deepEqual(queue.state.queue.map(q => q.queueId), ['q7', 'q9'], 'the file queue replaced the local one wholesale');
    assert.equal(queue.state.currentRotation, 2, 'the rotation came from the file');
    const added = queue.add({ id: 'lyrx:new', artist: 'New Artist', title: 'New Song', kind: 'cdg' }, 'Fresh Singer');
    assert.ok(!['q7', 'q9'].includes(added.queueId), 'the next minted id does not collide with an adopted id: ' + added.queueId);
});

test('keeps the local copy when it is the freshest state there is', async () => {
    const mine = item('q3', 'Operator Singer', 'Just Added');
    const { sandbox, queue, calls, link } = bootSandbox({
        localData: { queue: [mine], sung: [], currentRotation: 1, counter: 4 },
        // Saved a moment ago; the file last moved (lastSeen)
        // before that, and no dashboard edit is waiting: this
        // is a reload inside one poll cycle of the operator's
        // own change, which no sync has carried yet.
        localSavedAt: Date.parse('2026-12-05T21:00:10Z'),
        serverData: {
            browserPlayer: true,
            queue: [],
            sung: [],
            currentRotation: 1,
            pitch: 0,
            lastSeen: '2026-12-05T21:00:00.000Z',
            pendingCommands: []
        }
    });
    const adopted = await sandbox.adoptServerQueueState(link);
    assert.equal(adopted, false, 'the unsynced local change is not wiped by the older file');
    assert.deepEqual(queue.state.queue.map(q => q.queueId), ['q3'], 'the local queue stands');
    assert.equal(calls.saves, 0, 'nothing was overwritten');
});

test('does not adopt before the shared file exists', async () => {
    const mine = item('q1', 'First Night', 'First Song');
    const { sandbox, queue, link } = bootSandbox({
        localData: { queue: [mine], sung: [], currentRotation: 1, counter: 2 },
        localSavedAt: 0,
        serverData: { browserPlayer: false, queue: [], sung: [], pendingCommands: [], lastSeen: null }
    });
    const adopted = await sandbox.adoptServerQueueState(link);
    assert.equal(adopted, false, 'browserPlayer off means no shared file yet');
    assert.deepEqual(queue.state.queue.map(q => q.queueId), ['q1'], 'the local queue stands and will establish the file');
});

test('adoption records the pending mutations it already reflects, and the first poll acks them without re-applying', async () => {
    const stale1 = item('q1', 'Will', 'Wreck Of The Edmund Fitzgerald');
    const stale2 = item('q2', 'Jordan', 'Bop To The Top');
    const stale3 = item('q3', 'Marc', 'Walking In Memphis');
    // The file after the dashboard removed q1 and moved q3 up
    // over q2 (both applied to the file at command time).
    const moved3 = item('q3', 'Marc', 'Walking In Memphis');
    const kept2 = item('q2', 'Jordan', 'Bop To The Top');
    const { sandbox, queue, link } = bootSandbox({
        localData: { queue: [stale1, stale2, stale3], sung: [], currentRotation: 1, counter: 4 },
        localSavedAt: Date.parse('2026-12-05T20:00:00Z'),
        serverData: {
            browserPlayer: true,
            queue: [moved3, kept2],
            sung: [],
            currentRotation: 1,
            pitch: 0,
            lastSeen: '2026-12-05T20:05:00.000Z',
            pendingCommands: [
                { id: 'cmd-a', type: 'queue-remove', queueId: 'q1' },
                { id: 'cmd-b', type: 'queue-move', queueId: 'q3', direction: 'up' },
                { id: 'cmd-c', type: 'next' }
            ]
        }
    });
    const adopted = await sandbox.adoptServerQueueState(link);
    assert.equal(adopted, true, 'the file wins over the stale session copy');
    assert.deepEqual(queue.state.queue.map(q => q.queueId), ['q3', 'q2'], 'the adopted queue already carries the remove and the move');
    const noted = vm.runInContext('[...adoptedCommandIds].sort()', sandbox);
    assert.deepEqual(noted, ['cmd-a', 'cmd-b'], 'both queue-mutating commands are noted as already reflected');
    assert.ok(!noted.includes('cmd-c'), 'a playback command is never noted: it is not reflected in the queue and must still apply');

    // The first poll delivers all three commands. A stub
    // applyServerCommand records what actually gets applied.
    const applied = [];
    sandbox.applyServerCommand = async (cmd) => { applied.push(cmd.id); };
    vm.runInContext(extractFn(APP_JS, 'applyServerCommands', true), sandbox);
    const acked = await sandbox.applyServerCommands([
        { id: 'cmd-a', type: 'queue-remove', queueId: 'q1' },
        { id: 'cmd-b', type: 'queue-move', queueId: 'q3', direction: 'up' },
        { id: 'cmd-c', type: 'next' },
        { id: 'cmd-d', type: 'queue-move', queueId: 'q2', direction: 'down' }
    ]);
    assert.deepEqual(acked, ['cmd-a', 'cmd-b', 'cmd-c', 'cmd-d'], 'every command is acked, reflected or not');
    assert.deepEqual(applied, ['cmd-c', 'cmd-d'], 'the reflected remove and move are NOT applied a second time; the playback command and a post-adoption move apply normally');
    assert.deepEqual(queue.state.queue.map(q => q.queueId), ['q3', 'q2'], 'the queue order is untouched by the skipped move');
    assert.deepEqual(vm.runInContext('[...adoptedCommandIds]', sandbox), [], 'noted ids are consumed as they are acked');
});

test('wiring: adoption runs before the link starts, and sessions are time-stamped', () => {
    const init = extractFn(APP_JS, 'initServerLink', true);
    const adoptAt = init.indexOf('await adoptServerQueueState(link)');
    const startAt = init.indexOf('link.start()');
    assert.ok(adoptAt !== -1, 'initServerLink awaits adoptServerQueueState');
    assert.ok(startAt !== -1 && adoptAt < startAt, 'the adoption completes before the first poll can sync the stale restore up');
    const save = extractFn(APP_JS, 'saveQueueSession', false);
    assert.ok(/savedAt/.test(save), 'saveQueueSession stamps the save time the adoption compares against');
    const restore = extractFn(APP_JS, 'restoreQueueSession', false);
    assert.ok(/queueSessionSavedAt/.test(restore), 'restoreQueueSession reads the stamp back');
});
