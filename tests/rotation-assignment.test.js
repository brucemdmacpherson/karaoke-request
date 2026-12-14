// Rotation assignment is name + initials, owned by ONE
// implementation (Dec 14, 2026 consolidation): the player's
// queue module (public/player/lib/queue.js) used to match on
// singer name only while the server's hand copy matched name
// + initials, so the two engines could place the same singer's
// next song in different rotations — and the server's direct
// insert patched the initials onto the row AFTER the module
// had placed it by name. The module now carries initials, the
// server's copies are deleted, and both sides run this code.
// These tests pin the shared behaviour directly, the queue's
// add path, and (by source) that the server delegates.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const KaraokeQueue = require(path.join(ROOT, 'public', 'player', 'lib', 'queue.js'));

test('singerKey is the canonical identity: trimmed, case-folded name + initials', () => {
    assert.equal(KaraokeQueue.singerKey('  Jo Singer ', ' JX '), 'jo singer|jx');
    assert.equal(KaraokeQueue.singerKey('Jo Singer', 'jx'), 'jo singer|jx');
    assert.equal(KaraokeQueue.singerKey(null, undefined), '|');
    assert.equal(KaraokeQueue.singerKey('Jo', ''), 'jo|');
});

test('shared assignRotation: same name + same initials in the current rotation goes to the next', () => {
    // Player shape (singer) and server shape (name) alike.
    const playerState = { currentRotation: 1, queue: [{ singer: 'Jo', initials: 'JX', rotation: 1 }] };
    assert.equal(KaraokeQueue.assignRotation(playerState, 'Jo', 'JX'), 2);
    const serverState = { currentRotation: 1, queue: [{ name: 'Jo', initials: 'JX', rotation: 1 }] };
    assert.equal(KaraokeQueue.assignRotation(serverState, 'Jo', 'JX'), 2);
    // A row with no rotation counts as rotation 1.
    const noRot = { currentRotation: 1, queue: [{ singer: 'Jo', initials: 'JX' }] };
    assert.equal(KaraokeQueue.assignRotation(noRot, 'Jo', 'JX'), 2);
});

test('shared assignRotation: same name with DIFFERENT initials is a different singer', () => {
    const st = { currentRotation: 2, queue: [{ name: 'Jo', initials: 'JX', rotation: 2 }] };
    assert.equal(KaraokeQueue.assignRotation(st, 'Jo', 'ZZ'), 2, 'different initials stay in the current rotation');
    assert.equal(KaraokeQueue.assignRotation(st, 'Jo', ''), 2, 'no initials is not the same identity as JX');
    assert.equal(KaraokeQueue.assignRotation(st, 'Al', 'JX'), 2, 'different name, same initials: different singer');
    // But case and stray whitespace do not make a new singer.
    assert.equal(KaraokeQueue.assignRotation(st, ' jo ', ' jx '), 3);
    assert.equal(KaraokeQueue.assignRotation(st, 'JO', 'JX'), 3);
    // A match in a LATER rotation does not count.
    const later = { currentRotation: 1, queue: [{ singer: 'Jo', initials: 'JX', rotation: 2 }] };
    assert.equal(KaraokeQueue.assignRotation(later, 'Jo', 'JX'), 1);
    // An unnamed singer has no rotation identity.
    assert.equal(KaraokeQueue.assignRotation(st, '', ''), 2);
    assert.equal(KaraokeQueue.assignRotation(st, '   ', 'JX'), 2);
});

test('shared sort + advance: the state forms the server now calls', () => {
    const st = { currentRotation: 1, queue: [{ singer: 'A', rotation: 2 }, { singer: 'B', rotation: 1 }] };
    KaraokeQueue.sortQueueByRotation(st);
    assert.deepEqual(st.queue.map(q => q.singer), ['B', 'A']);
    assert.equal(KaraokeQueue.maybeAdvanceRotation(st), false, 'B is still in the current rotation');
    st.queue.splice(0, 1);
    assert.equal(KaraokeQueue.maybeAdvanceRotation(st), true, 'current rotation sung out, a later one waits');
    assert.equal(st.currentRotation, 2);
    // Paused singers do not block the advance.
    const paused = { currentRotation: 1, queue: [{ singer: 'A', rotation: 1, paused: true }, { singer: 'B', rotation: 2 }] };
    assert.equal(KaraokeQueue.maybeAdvanceRotation(paused), true);
    assert.equal(paused.currentRotation, 2);
});

test('queue add: placement matches on name + initials', () => {
    const kq = KaraokeQueue.createQueue({});
    const track = (title) => ({ id: 'lib:' + title, artist: 'A', title, kind: 'cdg' });
    const first = kq.add(track('One'), 'Sam', 'SM');
    assert.equal(first.rotation, 1);
    assert.equal(first.initials, 'SM', 'the initials ride the item');
    const second = kq.add(track('Two'), 'Sam', 'SM');
    assert.equal(second.rotation, 2, 'the same singer again goes to the next rotation');
    const stranger = kq.add(track('Three'), 'Sam', 'ZZ');
    assert.equal(stranger.rotation, 1, 'same name, different initials: a different singer, current rotation');
    const anon = kq.add(track('Four'), 'Sam');
    assert.equal(anon.rotation, 1, 'no initials is its own identity, not SM or ZZ');
    assert.equal(anon.initials, undefined, 'no initials passed: the item carries none (never derived)');
    // The queue instance's own assignRotation agrees.
    assert.equal(kq.assignRotation('Sam', 'SM'), 2);
    assert.equal(kq.assignRotation('Sam', 'ZZ'), 2, 'ZZ is in rotation 1 (the stranger song), so a second ZZ song goes to 2');
    assert.equal(kq.assignRotation('Sam', 'QQ'), 1);
});

test('the server delegates: no hand copies of the rotation rules remain', () => {
    const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    assert.ok(!server.includes('function assignRotation('), 'server assignRotation copy deleted');
    assert.ok(!server.includes('function sortQueueByRotation('), 'server sortQueueByRotation copy deleted');
    assert.ok(!server.includes('function maybeAdvanceRotation('), 'server maybeAdvanceRotation copy deleted');
    assert.ok(!server.includes('function singerKey('), 'server singerKey copy deleted');
    assert.ok(server.includes('const singerKey = KaraokeQueue.singerKey;'), 'singerKey is the shared module\'s');
    assert.ok(server.includes('KaraokeQueue.assignRotation(h.state'), 'local queue assigns through the shared module');
    assert.ok(server.includes('KaraokeQueue.sortQueueByRotation(h.state)'), 'local queue sorts through the shared module');
    assert.ok(server.includes('KaraokeQueue.maybeAdvanceRotation(h.state)'), 'local queue advances through the shared module');
    // The direct insert passes initials INTO the add, so the
    // placement itself matched on the full identity.
    assert.ok(server.includes("String(item.initials || '').slice(0, 20))"), 'direct insert hands the initials to the queue add');
    assert.ok(!server.includes('added.initials = '), 'no post-hoc initials patch on the inserted row');
});
