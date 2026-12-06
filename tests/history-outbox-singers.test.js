// Outbox coalescing is scoped to the queue item's singer, and
// 'performed' events are never coalesced (Bruce's history
// reports, Dec 5, 2026). QueueIds are reused once an item
// leaves the queue, so the v3.9.57 outbox rules keyed by
// queueId alone could cross two singers: one singer's pending
// manual delete swallowed a different singer's attach for a
// reused id, and a retried attach replaced a different
// singer's pending event in place. The server now keys its
// history upserts by queueId + singer + song (see
// tests/history-attribution.test.js); the outbox matches.
//
// Performed events (a re-sing of the same queue item counts)
// are append-only in the outbox: each carries its own
// performanceId, a later attach must not replace one in
// place, and only a pending manual delete for the SAME item
// swallows one.
//
// Same extraction pattern as tests/history-outbox.test.js.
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

const becky = () => ({
    queueId: 'q1', singer: 'Becky', initials: 'BK',
    artist: 'O Town', title: 'All Or Nothing',
    pitch: 0, singers: 1, trackId: 'lyrx:town'
});
const jordan = () => ({
    queueId: 'q1', singer: 'Jordan', initials: 'JV',
    artist: 'High School Musical', title: 'Bop To The Top',
    pitch: 0, singers: 1, trackId: 'lyrx:bop'
});
const track = () => ({ lyrxPath: 'SC/track.zip' });
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const queued = (env) => env.sandbox.state.historyOutbox.map(e => e.type + ':' + (e.body.name || ''));

test('a pending delete for one singer does not swallow another singer\'s attach for a reused queueId', async () => {
    let up = false;
    const env = makeOutboxEnv(() => (up ? { status: 200 } : { status: 500 }));
    env.sandbox.__send('attach', becky(), track());
    await settle();
    env.sandbox.__send('manual-delete', becky());
    await settle();
    assert.deepEqual(queued(env), ['manual-delete:Becky'], 'Becky\'s delete replaced her own queued attach');
    // Jordan's item reuses q1 while Becky's delete is still
    // waiting: his attach must survive.
    env.sandbox.__send('attach', jordan(), track());
    await settle();
    assert.deepEqual(queued(env), ['manual-delete:Becky', 'attach:Jordan'], 'Jordan\'s attach is not swallowed by Becky\'s delete');
    up = true;
    await env.sandbox.__flush();
    await settle();
    const types = env.posts.map(p => p.type + ':' + p.name);
    assert.deepEqual(types.slice(-2), ['manual-delete:Becky', 'attach:Jordan'], 'both events land, in order');
    // posts[0] is Becky's original attach attempt (it failed
    // with a 500 before the delete superseded it); no attach
    // for Becky is posted after that.
    assert.ok(!types.slice(1).some(t => t === 'attach:Becky'), 'Becky\'s superseded attach is never re-posted');
    assert.equal(env.sandbox.state.historyOutbox.length, 0, 'the outbox drains');
});

test('an attach for a reused queueId does not replace a different singer\'s pending attach', async () => {
    const env = makeOutboxEnv(() => ({ status: 500 }));
    env.sandbox.__send('attach', becky(), track());
    await settle();
    env.sandbox.__send('attach', jordan(), track());
    await settle();
    assert.deepEqual(queued(env), ['attach:Becky', 'attach:Jordan'], 'both singers\' attaches stay queued');
    // But a newer attach for the SAME item still replaces its
    // own pending one.
    const becky2 = becky();
    becky2.trackId = 'lyrx:town-alt';
    env.sandbox.__send('track-changed', becky2, track());
    await settle();
    assert.deepEqual(queued(env), ['track-changed:Becky', 'attach:Jordan'], 'Becky\'s track change replaces only Becky\'s event');
    assert.equal(env.sandbox.state.historyOutbox[0].body.trackId, 'lyrx:town-alt');
});

test('performed events are never coalesced, and a later attach cannot replace one', async () => {
    const env = makeOutboxEnv(() => ({ status: 500 }));
    env.sandbox.__send('performed', jordan(), null);
    await settle();
    // The host re-picks the item's track while the performance
    // report is still waiting: the attach queues behind it,
    // the report is not replaced.
    env.sandbox.__send('attach', jordan(), track());
    await settle();
    env.sandbox.__send('performed', jordan(), null);
    await settle();
    assert.deepEqual(queued(env), ['performed:Jordan', 'attach:Jordan', 'performed:Jordan'], 'both performances and the attach are queued');
    const pids = env.sandbox.state.historyOutbox.filter(e => e.type === 'performed').map(e => e.body.performanceId);
    assert.ok(pids[0] && pids[1] && pids[0] !== pids[1], 'each performance carries its own performanceId');
    assert.ok(pids[0].startsWith('q1@'), 'the performanceId is keyed to the queue item');
});

test('a pending manual delete swallows a performed report for the same item, not for another singer\'s', async () => {
    const env = makeOutboxEnv(() => ({ status: 500 }));
    env.sandbox.__send('manual-delete', jordan());
    await settle();
    env.sandbox.__send('performed', jordan(), null);
    await settle();
    assert.deepEqual(queued(env), ['manual-delete:Jordan'], 'Jordan\'s performed report is swallowed by his item\'s delete');
    env.sandbox.__send('performed', becky(), null);
    await settle();
    assert.deepEqual(queued(env), ['manual-delete:Jordan', 'performed:Becky'], 'Becky\'s performance of her own q1 item is not swallowed');
    // And a delete drops a performed report that is already
    // queued for the same item.
    const env2 = makeOutboxEnv(() => ({ status: 500 }));
    env2.sandbox.__send('performed', jordan(), null);
    await settle();
    env2.sandbox.__send('manual-delete', jordan());
    await settle();
    assert.deepEqual(queued(env2), ['manual-delete:Jordan'], 'the delete replaces the queued performance report for its item');
});
