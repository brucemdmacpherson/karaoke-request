// Tests for the load diagnostics log's stall-share eviction
// protection (Dec 7, 2026): the ring buffer in
// lib/loadlog.js used to be a plain newest-300 slice, so the
// v3.9.78 stall flood (hundreds of "playback stall" lines in
// a minute) evicted the genuine load/prefetch history before
// the log was opened. Stall-class entries now have a
// reserved-share cap (STALL_MAX) and are evicted before any
// other entry when the ring overflows. The stall watcher is
// also retuned to confirm and coalesce its reports
// (tests/playback-stall.test.js); this cap is the backstop
// that bounds the damage even if a future event class turns
// chatty in the same way.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

// The load log lib resolves localStorage at call time, so a
// stub on this realm's global is enough.
const storageData = new Map();
global.localStorage = {
    getItem: (k) => (storageData.has(k) ? storageData.get(k) : null),
    setItem: (k, v) => { storageData.set(k, String(v)); },
    removeItem: (k) => { storageData.delete(k); }
};
const LoadLog = require(path.join(ROOT, 'public', 'player', 'lib', 'loadlog.js'));

const named = (name) => LoadLog.entries().filter(e => e.event === name);

test('load log: a stall flood cannot evict the load history', () => {
    LoadLog.clear();
    // A song's worth of genuine history: loads, prefetches,
    // decodes.
    for (let i = 0; i < 250; i++) LoadLog.log('load stage ' + i, 'detail');
    // Then the flood: 200 stall lines in a burst.
    for (let i = 0; i < 200; i++) LoadLog.log('playback stall', 'stallMs=115');
    const all = LoadLog.entries();
    assert.strictEqual(all.length, LoadLog.MAX, 'the ring stays at its cap');
    // Every genuine entry survives: the overflow was shed
    // entirely from the stall class (capped at STALL_MAX,
    // then trimmed further to make room).
    for (let i = 0; i < 250; i++) {
        assert.strictEqual(named('load stage ' + i).length, 1, 'load stage ' + i + ' survived the flood');
    }
    assert.strictEqual(named('playback stall').length, LoadLog.MAX - 250,
        'stall entries hold only the room the history did not need');
});

test('load log: stall entries alone are capped at their reserved share', () => {
    LoadLog.clear();
    for (let i = 0; i < 400; i++) LoadLog.log('playback header stall', 'stallMs=115');
    assert.strictEqual(LoadLog.entries().length, LoadLog.STALL_MAX,
        'a pure stall ring holds at most STALL_MAX entries');
    // The newest stall entries are the ones kept.
    LoadLog.log('load requested', 'a real load after the flood');
    assert.strictEqual(named('load requested').length, 1);
    assert.strictEqual(LoadLog.entries().length, LoadLog.STALL_MAX + 1);
});

test('load log: non-stall overflow keeps the plain newest-first behaviour', () => {
    LoadLog.clear();
    for (let i = 0; i < 350; i++) LoadLog.log('stage ' + i, '');
    const all = LoadLog.entries();
    assert.strictEqual(all.length, LoadLog.MAX);
    assert.strictEqual(all[0].event, 'stage 50', 'the oldest 50 were shed');
    assert.strictEqual(all[all.length - 1].event, 'stage 349', 'the newest is kept');
});

test('load log: stall classification covers exactly the two stall events', () => {
    assert.strictEqual(LoadLog.isStallEvent('playback stall'), true);
    assert.strictEqual(LoadLog.isStallEvent('playback header stall'), true);
    assert.strictEqual(LoadLog.isStallEvent('playback memory resident'), false);
    assert.strictEqual(LoadLog.isStallEvent('filler started'), false);
});
