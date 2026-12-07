// PR 3 of the queue redesign (player side): unattached rows
// (trackId null) in the browser player.
//
//   1. Continuous reconciliation: a link poll adopts the
//      server's direct-insert rows mid-session, in the order
//      the server placed them (no placement re-run), and the
//      sync body the player builds afterwards carries the
//      adopted rows (with their singers count), so the sync
//      confirms a server-added row instead of clobbering it.
//   2. The dead old flow is gone from the player sources: no
//      accept-request command handler, no fire-and-forget
//      player-request-reason call, no "Needs Attention"
//      wording in public/player/app.js or index.html.
//   3. Unattached rows render dark orange (the .unattached
//      class + style.css rule); attached rows do not get it.
//   4. Play on an unattached row opens the track picker for
//      that row instead of the loader; picking a track in
//      that picker attaches it, clears the unattached state,
//      and fires the history 'attach' event.
//   5. An unattached row at the front holds the show: the
//      load paths return the 'No track attached' hold, the
//      row is never marked sung, onTrackEnded holds before
//      its filler/auto-advance logic, and the prefetch never
//      aims past an unattached next row.
//
// The function-level tests extract the real functions from
// app.js into a vm sandbox (the player-adopt-server-queue
// test's pattern) with a real lib/queue.js queue.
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
const INDEX_HTML = fs.readFileSync(path.join(PLAYER, 'index.html'), 'utf8');
const STYLE_CSS = fs.readFileSync(path.join(PLAYER, 'style.css'), 'utf8');
const QueueLib = require(path.join(PLAYER, 'lib', 'queue.js'));

function extractFn(src, name, isAsync) {
    const re = new RegExp((isAsync ? 'async function ' : 'function ') + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\}');
    const m = src.match(re);
    assert.ok(m, 'expected to find ' + name + ' in app.js');
    return m[0];
}

const attached = (queueId, singer, title) => ({
    queueId, trackId: 'lyrx:' + queueId, artist: 'Artist ' + queueId, title,
    singer, initials: '', kind: 'cdg', rotation: 1, paused: false, pitch: 0, singers: 1
});
const unattachedRow = (queueId, singer, title, extra) => Object.assign({
    queueId, trackId: null, artist: 'Artist ' + queueId, title,
    singer, initials: '', kind: '', rotation: 1, paused: false, pitch: 0, singers: 2,
    directInsert: true
}, extra || {});

function queueSandbox(queueData) {
    const queue = QueueLib.createQueue({ placement: 'bottom' });
    if (queueData) queue.restore(queueData);
    const calls = { logs: [], statuses: [] };
    const sandbox = {
        console,
        state: { venueId: 'venue-1', queue },
        setStatus: (t) => { calls.statuses.push(String(t)); },
        loadLog: (ev, detail) => { calls.logs.push(ev + ': ' + detail); },
        $: () => ({ textContent: '' }),
        saveQueueSession: () => {},
        refreshQueue: () => {}
    };
    vm.createContext(sandbox);
    vm.runInContext(extractFn(APP_JS, 'isUnattachedItem', false), sandbox);
    vm.runInContext(extractFn(APP_JS, 'holdUnattached', false), sandbox);
    vm.runInContext(extractFn(APP_JS, 'mergeDirectInsertRows', false), sandbox);
    return { sandbox, queue, calls };
}

test('mid-session merge adopts a direct-inserted row in its placed position', () => {
    const mine = attached('q1', 'Will', 'First Song');
    const later = attached('q2', 'Jordan', 'Later Song');
    const { sandbox, queue } = queueSandbox({ queue: [mine, later], sung: [], currentRotation: 1, counter: 3 });
    // The server's file after a mid-session direct insert: the
    // new row was placed BETWEEN the two local rows by the
    // server's own queue module.
    const inserted = unattachedRow('q7', 'New Singer', 'Inserted Song');
    const serverQueue = [
        Object.assign({}, mine),
        inserted,
        Object.assign({}, later),
        unattachedRow('q8', 'Tail Singer', 'Tail Song')
    ];
    const adopted = sandbox.mergeDirectInsertRows(serverQueue);
    assert.deepEqual(adopted.map(q => q.queueId), ['q7', 'q8'], 'both new direct-insert rows were adopted');
    assert.deepEqual(queue.state.queue.map(q => q.queueId), ['q1', 'q7', 'q2', 'q8'],
        'the inserted row sits at the index the server placed it, not re-placed at the bottom or by rotation rules');
    assert.equal(queue.state.queue[1].trackId, null, 'the adopted row stays unattached');
    assert.equal(queue.state.queue[1].singers, 2, 'the adopted row keeps its singers count');
    const added = queue.add({ id: 'lyrx:new', artist: 'A', title: 'T', kind: 'cdg' }, 'Fresh');
    assert.ok(!['q7', 'q8'].includes(added.queueId), 'the id counter moved past the adopted ids: ' + added.queueId);
});

test('merge is idempotent and never resurrects a sung row, so a sync cannot clobber or undo it', () => {
    const mine = attached('q1', 'Will', 'First Song');
    const sungRow = Object.assign(attached('q5', 'Gone', 'Sung Song'), { sungAt: '2026-12-06T00:00:00.000Z' });
    const { sandbox, queue } = queueSandbox({ queue: [mine], sung: [sungRow], currentRotation: 1, counter: 6 });
    const serverQueue = [Object.assign({}, mine), unattachedRow('q5', 'Gone', 'Sung Song'), unattachedRow('q6', 'New', 'New Song')];
    const first = sandbox.mergeDirectInsertRows(serverQueue);
    assert.deepEqual(first.map(q => q.queueId), ['q6'], 'only the genuinely new row is adopted; the sung row is not resurrected');
    const second = sandbox.mergeDirectInsertRows(serverQueue);
    assert.deepEqual(second, [], 'a second poll adopting the same file changes nothing');
    assert.deepEqual(queue.state.queue.map(q => q.queueId), ['q1', 'q6'], 'the local queue is stable across polls');
});

test('adoptDirectInsertRows fetches the shared file on a poll and refreshes once', async () => {
    const mine = attached('q1', 'Will', 'First Song');
    const { sandbox, queue, calls } = queueSandbox({ queue: [mine], sung: [], currentRotation: 1, counter: 2 });
    let saves = 0, refreshes = 0;
    sandbox.saveQueueSession = () => { saves++; };
    sandbox.refreshQueue = () => { refreshes++; };
    vm.runInContext(extractFn(APP_JS, 'adoptDirectInsertRows', true), sandbox);
    const link = {
        adminFetch: async (p, init) => {
            assert.ok(p.endsWith('/player'), 'adoption reads the shared state endpoint: ' + p);
            assert.equal((init && init.method) || 'GET', 'GET');
            return { status: 200, data: { queue: [Object.assign({}, mine), unattachedRow('q9', 'Mid', 'Mid Song')] } };
        }
    };
    const adopted = await sandbox.adoptDirectInsertRows(link);
    assert.deepEqual(adopted.map(q => q.queueId), ['q9']);
    assert.deepEqual(queue.state.queue.map(q => q.queueId), ['q1', 'q9']);
    assert.equal(saves, 1, 'the adopted queue is saved to the session');
    assert.equal(refreshes, 1, 'the queue UI refreshes');
    assert.ok(calls.logs.some(l => l.startsWith('direct-insert rows adopted')), 'the adoption is in Load Diagnostics');
});

test('wiring: the inbox step adopts before commands and sync, and the sync body carries singers', () => {
    const init = extractFn(APP_JS, 'initServerLink', true);
    const adoptAt = init.indexOf('await adoptDirectInsertRows(link)');
    const commandsAt = init.indexOf('await applyServerCommands');
    assert.ok(adoptAt !== -1, 'the link poll adopts direct-insert rows');
    assert.ok(commandsAt !== -1 && adoptAt < commandsAt, 'adoption runs before the commands apply, and the sync body is built by the link after the inbox step');
    const body = extractFn(APP_JS, 'syncBody', false);
    assert.ok(/singers: item\.singers/.test(body), 'syncBody sends the singers count for every queue row (adopted rows included)');
});

test('sync body carries an adopted row with its singers count (the sync confirms, never clobbers)', () => {
    const mine = attached('q1', 'Will', 'First Song');
    const { sandbox, queue } = queueSandbox({ queue: [mine], sung: [], currentRotation: 1, counter: 2 });
    sandbox.mergeDirectInsertRows([Object.assign({}, mine), unattachedRow('q9', 'Mid', 'Mid Song')]);
    // syncBody's filler/settings dependencies, stubbed at the
    // values an idle player reports.
    sandbox.state.pitch = 0;
    sandbox.state.filler = false;
    sandbox.state.fillerStatus = '';
    sandbox.state.settings = {};
    sandbox.state.spotifyTokens = null;
    sandbox.state.spotifyPlaylists = [];
    sandbox.state.libraryById = new Map();
    sandbox.state.spotifyFillerPlaying = false;
    sandbox.autoMusicOn = () => false;
    sandbox.fillerVolumeLevel = () => 0.9;
    sandbox.isFillerCurrent = () => false;
    vm.runInContext(extractFn(APP_JS, 'syncBody', false), sandbox);
    const body = sandbox.syncBody();
    assert.equal(body.fillerPlaying, false, 'an idle player reports the filler as not playing (the dashboard button state source)');
    const row = body.queue.find(q => q.queueId === 'q9');
    assert.ok(row, 'the adopted row rides the same round\'s sync body');
    assert.equal(row.trackId, null, 'it syncs as unattached until a track is picked');
    assert.equal(row.singers, 2, 'its singers count rides the sync (the server cleaner preserves it)');
    assert.equal(queue.state.queue.length, 2, 'building the sync did not drop the row');
});

test('dark orange rendering: unattached rows get the class and the CSS rule, attached rows do not', () => {
    const render = extractFn(APP_JS, 'renderQueue', false);
    assert.ok(render.includes("isUnattachedItem(item)) li.className += ' unattached';"),
        'renderQueue marks unattached rows with the unattached class');
    assert.ok(/\.list li\.unattached\s*\{[^}]*background:\s*#542a00/.test(STYLE_CSS),
        'style.css paints .unattached rows dark orange (#542a00)');
    const { sandbox } = queueSandbox(null);
    assert.equal(sandbox.isUnattachedItem(unattachedRow('q1', 'A', 'T')), true, 'trackId null is unattached');
    assert.equal(sandbox.isUnattachedItem(attached('q1', 'A', 'T')), false, 'an attached row is not unattached');
    assert.equal(sandbox.isUnattachedItem({ queueId: 'filler-1', trackId: null }), false, 'a filler pseudo-item is never unattached');
    assert.equal(sandbox.isUnattachedItem(null), false, 'no item is not unattached');
});

test('Play on an unattached row routes to the picker, not the loader; Play on an attached row loads', async () => {
    const mine = attached('q1', 'Will', 'First Song');
    const row = unattachedRow('q2', 'New Singer', 'Unattached Song');
    const { sandbox, queue } = queueSandbox({ queue: [mine, row], sung: [], currentRotation: 1, counter: 3 });
    const calls = { picked: [], loaded: [] };
    sandbox.openChangeFileDialog = (item) => { calls.picked.push(item.queueId); };
    sandbox.loadTrack = async (item) => { calls.loaded.push(item.queueId); return true; };
    sandbox.PLAY_FADE_MS = 250;
    vm.runInContext(extractFn(APP_JS, 'playQueueItem', true), sandbox);
    const held = await sandbox.playQueueItem(queue.state.queue.find(q => q.queueId === 'q2'));
    assert.equal(held, false, 'Play on the unattached row does not report a load');
    assert.deepEqual(calls.picked, ['q2'], 'the track picker opened for that row');
    assert.deepEqual(calls.loaded, [], 'the loader was never called');
    const played = await sandbox.playQueueItem(queue.state.queue.find(q => q.queueId === 'q1'));
    assert.equal(played, true);
    assert.deepEqual(calls.loaded, ['q1'], 'an attached row still loads exactly as before');
});

test('attaching from the picker clears the unattached state and fires the history attach', () => {
    const row = unattachedRow('q2', 'New Singer', 'Unattached Song');
    const { sandbox, queue } = queueSandbox({ queue: [row], sung: [], currentRotation: 1, counter: 3 });
    const events = [];
    let saves = 0;
    sandbox.$ = (id) => ({ close: () => {}, textContent: '' });
    sandbox.sendHistoryEvent = (type, item, track) => { events.push({ type, queueId: item.queueId, trackId: track && track.id }); };
    sandbox.saveQueueSession = () => { saves++; };
    sandbox.renderQueue = () => {};
    sandbox.syncNow = () => {};
    sandbox.rewarmChangedFile = () => {};
    sandbox.setStatus = () => {};
    sandbox.state.current = null;
    vm.runInContext('let changeFileItem = null;', sandbox);
    vm.runInContext(extractFn(APP_JS, 'applyChangeFile', false), sandbox);
    vm.runInContext('changeFileItem = state.queue.state.queue[0];', sandbox);
    const track = { id: 'lyrx:77', artist: 'Artist q2', title: 'Unattached Song', kind: 'cdg' };
    sandbox.applyChangeFile(track);
    const item = queue.state.queue[0];
    assert.equal(item.trackId, 'lyrx:77', 'the pick attached the track to the queue item');
    assert.equal(sandbox.isUnattachedItem(item), false, 'the unattached (dark orange) state is cleared');
    assert.deepEqual(events, [{ type: 'attach', queueId: 'q2', trackId: 'lyrx:77' }],
        'a first attach fires the history attach event, the same shape the other attach paths send');
    assert.ok(saves >= 1, 'the attach is saved with the queue session, so it survives a restore');
});

test('an unattached front row holds: loadNowPlaying returns the hold, never loads, never marks sung', async () => {
    const row = unattachedRow('q1', 'New Singer', 'Unattached Song');
    const { sandbox, queue, calls } = queueSandbox({ queue: [row], sung: [], currentRotation: 1, counter: 2 });
    queue.state.nowPlaying = 'q1';
    let loaded = 0;
    sandbox.loadTrack = async () => { loaded++; return true; };
    vm.runInContext(extractFn(APP_JS, 'loadNowPlaying', true), sandbox);
    const ok = await sandbox.loadNowPlaying(true);
    assert.equal(ok, false, 'nothing was loaded');
    assert.equal(loaded, 0, 'the loader was never called');
    assert.deepEqual(queue.state.queue.map(q => q.queueId), ['q1'], 'the row stays at the front of the queue');
    assert.deepEqual(queue.state.sung, [], 'the row was NOT marked sung');
    assert.ok(calls.statuses.some(t => t.includes('No track attached')), 'the hold status says why: ' + calls.statuses.join(' | '));
});

test('onTrackEnded holds on an unattached front row before any filler or advance logic', () => {
    const end = extractFn(APP_JS, 'onTrackEnded', true);
    const holdAt = end.indexOf('isUnattachedItem(frontItem)');
    const fillerAt = end.indexOf('fillerBlocksAdvance');
    assert.ok(holdAt !== -1, 'onTrackEnded checks the front row for an unattached hold');
    assert.ok(fillerAt !== -1 && holdAt < fillerAt, 'the hold runs before the filler/auto-advance block, so neither fires over an unattached front row');
    const load = extractFn(APP_JS, 'loadTrack', true);
    assert.ok(load.includes('isUnattachedItem(item)) return holdUnattached(item);'),
        'the central loader guard holds any other path that tries to load an unattached row');
});

test('prefetch guards skip unattached items', () => {
    const pre = extractFn(APP_JS, 'maybePrefetchNext', false);
    assert.ok(pre.includes('isUnattachedItem(item)'), 'maybePrefetchNext checks the next row');
    assert.ok(!pre.includes('.find(i => i.trackId)'), 'the prefetch no longer skips past an unattached row to warm a later one');
    const warm = extractFn(APP_JS, 'prefetchFirstTrack', true);
    assert.ok(warm.includes('isUnattachedItem(head)'), 'the warm-up prefetch holds on an unattached head row');
});

test('the dead old flow is absent from the player sources', () => {
    for (const dead of ['handleAcceptRequest', 'setPendingReason', 'ackPendingRequest', 'singerCapError', 'player-request-reason', "'accept-request'", 'Needs Attention']) {
        assert.ok(!APP_JS.includes(dead), 'app.js must not contain ' + dead);
    }
    assert.ok(!INDEX_HTML.includes('Needs Attention'), 'index.html must not contain Needs Attention wording');
    assert.ok(APP_JS.includes('async function applyServerRequests'), 'the inbox request stub stays (it acks nothing)');
});
