// Tests for the v3.9.57 history-event outbox (PR #88
// hardening, Bruce Dec 5 2026). The Will case turned out NOT to
// be a restored queue item: his song was a fresh accept after
// the v3.9.56 install, accepted minutes after the player
// booted, and its history entry never appeared while the next
// fresh accept (Jordan) saved. The v3.9.56 send was a single
// fire-and-forget POST (sendHistoryEvent swallowed every
// failure and silently dropped the event when the link or the
// venue id was not up yet), so one lost POST lost the entry
// for good.
//
// The send is now a durable outbox: events queue in memory,
// are mirrored into the library DB, and flush in order with
// backoff retries until the server answers 200. A manual
// delete replaces anything still queued for its item, so a
// retried attach can never resurrect a deleted entry (the
// server tombstones the queueId on its side too).
//
// These tests extract the outbox functions from app.js into a
// vm (the tests/corrupt-zip.test.js pattern) and drive them
// with a scripted adminFetch and hand-run timers. The
// end-to-end "exactly one entry" property of a retried attach
// rests on the server upserting by queueId, covered by
// tests/history-attach.test.js.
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

// A scripted player environment. plan(callIndex) decides each
// adminFetch result: return {status} or throw. Timers are
// captured, never run on their own; the test fires them.
function makeOutboxEnv(plan) {
    const posts = [];
    const timers = [];
    const meta = new Map();
    let call = 0;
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
                adminFetch: async (url, opts) => {
                    call++;
                    posts.push(JSON.parse(opts.body));
                    return plan(call, url, opts);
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
    return { sandbox, posts, timers, meta, fireTimer: () => { const t = timers.shift(); if (t) t.fn(); } };
}

const item = () => ({
    queueId: 'q-will', singer: 'Will', initials: 'W',
    artist: 'Lightfoot, Gordon', title: 'Wreck Of The Edmund Fitzgerald, The',
    pitch: 0, singers: 1, trackId: 'trk-1'
});
const track = () => ({ lyrxPath: 'SC/SC10046-27.zip' });
// Let queued microtasks (the async flush loop) settle.
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

test('fresh accept: a failed first attach POST is retried until it lands', async () => {
    // First POST throws (network blip / server mid-restart),
    // the retry succeeds. Before the outbox this one failure
    // lost Will's entry permanently.
    const env = makeOutboxEnv((n) => {
        if (n === 1) throw new Error('network down');
        return { status: 200 };
    });
    env.sandbox.__send('attach', item(), track());
    await settle();
    assert.equal(env.posts.length, 1, 'one POST attempted');
    assert.equal(env.sandbox.state.historyOutbox.length, 1, 'the event stays queued after the failure');
    assert.equal(env.timers.length, 1, 'a retry is scheduled');
    assert.ok(env.timers[0].ms >= 1000, 'the retry backs off instead of hammering');
    env.fireTimer();
    await settle();
    assert.equal(env.posts.length, 2, 'the retry re-posts the attach');
    assert.deepEqual(env.posts[1], env.posts[0], 'the retry carries the identical event');
    assert.equal(env.posts[1].type, 'attach');
    assert.equal(env.posts[1].queueId, 'q-will');
    assert.equal(env.sandbox.state.historyOutbox.length, 0, 'the outbox drains once the server acks');
    assert.deepEqual(JSON.parse(env.meta.get('historyOutbox')), [], 'the persisted mirror drains too');
});

test('an event queued before the link is up is delivered once it is (boot race)', async () => {
    const env = makeOutboxEnv(() => ({ status: 200 }));
    env.sandbox.state.link = null; // player still booting
    env.sandbox.__send('attach', item(), track());
    await settle();
    assert.equal(env.posts.length, 0, 'nothing is posted without a link');
    assert.equal(env.sandbox.state.historyOutbox.length, 1, 'and the event is NOT dropped');
    env.sandbox.state.link = {
        adminFetch: async (url, opts) => { env.posts.push(JSON.parse(opts.body)); return { status: 200 }; }
    };
    await env.sandbox.__flush();
    assert.equal(env.posts.length, 1, 'the queued attach goes out when the link comes up');
    assert.equal(env.sandbox.state.historyOutbox.length, 0);
});

test('a manual delete supersedes a still-queued attach for the same item', async () => {
    // The attach POST keeps failing; before it ever lands the
    // host deletes the item by hand. The delete must be the
    // only event that reaches the server for this queueId.
    let up = false;
    const env = makeOutboxEnv(() => (up ? { status: 200 } : { status: 500 }));
    env.sandbox.__send('attach', item(), track());
    await settle();
    assert.equal(env.sandbox.state.historyOutbox.length, 1, 'attach is stuck queued');
    env.sandbox.__send('manual-delete', item());
    await settle();
    assert.equal(env.sandbox.state.historyOutbox.length, 1, 'the delete replaces the queued attach');
    assert.equal(env.sandbox.state.historyOutbox[0].type, 'manual-delete');
    up = true;
    env.fireTimer();
    await settle();
    await env.sandbox.__flush();
    const types = env.posts.map(p => p.type);
    assert.equal(types[types.length - 1], 'manual-delete', 'the delete lands');
    assert.ok(!types.slice(1).includes('attach'), 'no attach is posted after the delete replaced it');
    assert.equal(env.sandbox.state.historyOutbox.length, 0);
});

test('the outbox survives a reload: restore re-queues persisted events', async () => {
    const env = makeOutboxEnv(() => ({ status: 200 }));
    env.sandbox.state.link = null;
    env.sandbox.__send('attach', item(), track());
    await settle();
    const persisted = env.meta.get('historyOutbox');
    assert.ok(persisted && JSON.parse(persisted).length === 1, 'the event is mirrored to the DB');
    // Simulate the reload: a fresh environment whose DB holds
    // the persisted outbox and whose link is up.
    const env2 = makeOutboxEnv(() => ({ status: 200 }));
    env2.meta.set('historyOutbox', persisted);
    await env2.sandbox.__restore();
    await settle();
    assert.equal(env2.posts.length, 1, 'the restored event is flushed after the reload');
    assert.equal(env2.posts[0].queueId, 'q-will');
    assert.equal(env2.sandbox.state.historyOutbox.length, 0);
});
