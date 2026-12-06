// Tests for the history outbox ack race (v3.9.67 Buddy review
// P1 #4, handoff item 3 second half). Ken reproduced this with
// held responses: while an attach POST is in flight, a NEWER
// mutation for the same singer + item (a track change replacing
// the outbox head in place, or a manual delete filtering the
// head out and pushing itself) replaces the head. The flush
// loop captured the OLD event, but on HTTP 200 it shifted the
// CURRENT head unconditionally, so the newer change / delete
// was dropped without ever being sent and vanished from the
// persisted outbox too.
//
// The fix: a 200 acknowledges the SPECIFIC event that was sent
// (matched by the event's outbox id / object identity), never
// whatever happens to sit at the head when the response lands.
// A superseded event acks nothing; the newer event stays queued
// and is sent next, and stays persisted for a retry after a
// reload.
//
// These tests extract the outbox functions from app.js into a
// vm (the tests/history-outbox.test.js pattern) and hold every
// POST response open until the test releases it.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const APP_JS = fs.readFileSync(path.join(ROOT, 'public', 'player', 'app.js'), 'utf8');

function extractFn(src, name, isAsync) {
    const re = new RegExp((isAsync ? 'async function ' : 'function ') + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\}');
    const m = src.match(re);
    assert.ok(m, 'expected to find ' + name + ' in app.js');
    return m[0];
}

// Every POST is held: adminFetch records the body and returns a
// promise the test resolves by hand via releaseNext().
function makeHeldEnv() {
    const posts = [];
    const timers = [];
    const meta = new Map();
    const held = [];
    const sandbox = {
        console,
        setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
        clearTimeout: () => {},
        DB: {
            setMeta: async (k, v) => { meta.set(k, v); },
            getMeta: async (k) => (meta.has(k) ? meta.get(k) : null)
        },
        state: {
            venueId: 'venue-1',
            link: {
                adminFetch: (url, opts) => {
                    posts.push(JSON.parse(opts.body));
                    return new Promise((resolve) => held.push(resolve));
                }
            },
            historyOutbox: []
        }
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    const src = [
        'let historyFlushTimer = null;',
        'let historyFlushRunning = false;',
        'let historyRetryMs = 0;',
        extractFn(APP_JS, 'persistHistoryOutbox', false),
        extractFn(APP_JS, 'enqueueHistoryEvent', false),
        extractFn(APP_JS, 'scheduleHistoryRetry', false),
        extractFn(APP_JS, 'flushHistoryOutbox', true),
        extractFn(APP_JS, 'restoreHistoryOutbox', true),
        extractFn(APP_JS, 'sendHistoryEvent', false),
        'this.__send = sendHistoryEvent; this.__flush = flushHistoryOutbox; this.__restore = restoreHistoryOutbox;'
    ].join('\n');
    vm.runInContext(src, sandbox);
    return {
        sandbox, posts, timers, meta,
        heldCount: () => held.length,
        releaseNext: (status) => { const r = held.shift(); assert.ok(r, 'a POST is held'); r({ status: status || 200 }); }
    };
}

const item = (trackId) => ({
    queueId: 'q-will', singer: 'Will', initials: 'W',
    artist: 'Lightfoot, Gordon', title: 'Wreck Of The Edmund Fitzgerald, The',
    pitch: 0, singers: 1, trackId: trackId || 'trk-1'
});
const track = () => ({ lyrxPath: 'SC/SC10046-27.zip' });
// Let queued microtasks (the async flush loop) settle.
const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

test('change during flight: a track change queued while the attach POST is held is still sent after the 200', async () => {
    const env = makeHeldEnv();
    env.sandbox.__send('attach', item('trk-1'), track());
    await settle();
    assert.equal(env.posts.length, 1, 'the attach POST is in flight');
    assert.equal(env.heldCount(), 1, 'its response is held');

    // The host changes the track while the attach is in flight:
    // the newer event replaces the outbox head in place.
    env.sandbox.__send('track-changed', item('trk-2'), track());
    await settle();
    assert.equal(env.posts.length, 1, 'no second POST while the first is held');
    assert.equal(env.sandbox.state.historyOutbox.length, 1, 'one event queued');
    assert.equal(env.sandbox.state.historyOutbox[0].type, 'track-changed', 'the head is now the newer change');

    env.releaseNext(200);
    await settle();
    assert.equal(env.posts.length, 2, 'the newer change is sent after the first 200, not dropped by its ack');
    assert.equal(env.posts[1].type, 'track-changed');
    assert.equal(env.posts[1].trackId, 'trk-2', 'the change that lands carries the new track');

    env.releaseNext(200);
    await settle();
    assert.equal(env.sandbox.state.historyOutbox.length, 0, 'the outbox drains once the change is acked');
    assert.deepEqual(JSON.parse(env.meta.get('historyOutbox')), [], 'the persisted mirror drains too');
});

test('delete during flight: a manual delete queued while the attach POST is held is still sent after the 200', async () => {
    const env = makeHeldEnv();
    env.sandbox.__send('attach', item('trk-1'), track());
    await settle();
    assert.equal(env.posts.length, 1, 'the attach POST is in flight');

    // The host deletes the item by hand while the attach is in
    // flight: the delete filters the in-flight head out of the
    // queue and pushes itself.
    env.sandbox.__send('manual-delete', item());
    await settle();
    assert.equal(env.posts.length, 1, 'no second POST while the first is held');
    assert.equal(env.sandbox.state.historyOutbox.length, 1, 'one event queued');
    assert.equal(env.sandbox.state.historyOutbox[0].type, 'manual-delete', 'the head is now the delete');

    env.releaseNext(200);
    await settle();
    assert.equal(env.posts.length, 2, 'the delete is sent after the first 200, not dropped by its ack');
    assert.equal(env.posts[1].type, 'manual-delete');

    env.releaseNext(200);
    await settle();
    assert.equal(env.sandbox.state.historyOutbox.length, 0, 'the outbox drains once the delete is acked');
    assert.deepEqual(JSON.parse(env.meta.get('historyOutbox')), [], 'the persisted mirror drains too');
});

test('persisted outbox after the first ack retains the unsent newer event, and a reload sends it', async () => {
    const env = makeHeldEnv();
    env.sandbox.__send('attach', item('trk-1'), track());
    await settle();
    env.sandbox.__send('track-changed', item('trk-2'), track());
    await settle();

    env.releaseNext(200);
    await settle();
    assert.equal(env.posts.length, 2, 'the newer change was posted next');
    assert.equal(env.heldCount(), 1, 'its response is still held, so it is unsent');

    // The persisted mirror must still hold the unsent change:
    // the first ack must not have shifted it away.
    const persisted = env.meta.get('historyOutbox');
    assert.ok(persisted, 'the outbox is mirrored to the DB');
    const persistedEvents = JSON.parse(persisted);
    assert.equal(persistedEvents.length, 1, 'the persisted outbox retains the unsent event');
    assert.equal(persistedEvents[0].type, 'track-changed');
    assert.equal(persistedEvents[0].body.trackId, 'trk-2');

    // Simulate the reload before that second response lands: a
    // fresh environment whose DB holds the persisted outbox.
    const env2 = makeHeldEnv();
    env2.meta.set('historyOutbox', persisted);
    const restoreDone = env2.sandbox.__restore();
    await settle();
    assert.equal(env2.posts.length, 1, 'the restored event is flushed after the reload');
    assert.equal(env2.posts[0].type, 'track-changed');
    assert.equal(env2.posts[0].trackId, 'trk-2');
    env2.releaseNext(200);
    await restoreDone;
    await settle();
    assert.equal(env2.sandbox.state.historyOutbox.length, 0, 'the restored outbox drains on its ack');
});
