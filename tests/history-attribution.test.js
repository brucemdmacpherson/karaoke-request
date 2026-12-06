// Singer history correctness (Bruce's live reports, Dec 5,
// 2026, on v3.9.61):
//
// 1. Wrong-singer attribution. Jordan sang Bop To The Top in
//    three test sessions, but the song landed in BECKY's
//    history and Jordan's own entry was missing or short.
//    Root cause: the attach upsert (and the sync backfill's
//    exists check, and the player outbox's coalescing) keyed
//    history entries by queueId alone, but queueIds are minted
//    by a per-queue counter and are reused once an item leaves
//    the queue and the sung list. A reused id found the
//    previous item's entry and rewrote its song in place while
//    keeping the previous singer's name. Entries are now keyed
//    by queueId + singer + song; a mismatched holder is
//    detached (it keeps its own singer and song as a plain
//    record) and the new item gets its own entry.
//
// 2. Re-sings count. A replay of the same queue item recorded
//    nothing, because entries were idempotent per queueId.
//    The player now reports each finished performance
//    ('performed' events, deduped by performanceId), the first
//    claiming the attach's base count and later ones adding to
//    the entry's plays, which the history views sum.
//
// 3. The remembered track follows the host's last settled
//    pick. DJ Bruce's Walking In Memphis kept offering the
//    wrong disc: entries are per queue item and updated in
//    place, so the remembered-pick scan by array order picked
//    a later-created entry over the entry Bruce had actually
//    changed to SC8397-02. The pick now goes by the entry's
//    last activity (updatedAt).
//
// These tests boot a throwaway copy of the server (same
// pattern as history-attach.test.js) and drive the real HTTP
// endpoints. Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let LIVE = null;
let serverProc = null;
let base = null;
let ownerToken = null;
let venueId = null;

async function api(method, p, opts = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (opts.token) headers.Authorization = 'Bearer ' + opts.token;
    let res;
    try {
        res = await fetch(base + p, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
    } catch (e) { return { status: 0, data: null, error: e.message }; }
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { /* non-JSON body */ }
    return { status: res.status, data, text };
}

async function startLive() {
    serverProc = spawn(process.execPath, ['server.js'], {
        cwd: LIVE,
        env: { KARAOKE_PORT: '0', BIND_HOST: '127.0.0.1' },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    serverProc.stdout.on('data', (d) => { out += d.toString(); });
    serverProc.stderr.on('data', (d) => { out += d.toString(); });
    for (let i = 0; i < 50; i++) {
        const listening = out.match(/running on 127\.0\.0\.1:(\d+)/);
        if (listening) {
            base = 'http://127.0.0.1:' + listening[1];
            return;
        }
        if (serverProc.exitCode !== null || i === 49) assert.fail('live server did not start:\n' + out.slice(-2000));
        await sleep(200);
    }
}

async function stopLive() {
    if (serverProc && serverProc.exitCode === null) {
        serverProc.kill('SIGTERM');
        await new Promise((r) => { serverProc.on('exit', r); setTimeout(r, 3000); });
        if (serverProc.exitCode === null) serverProc.kill('SIGKILL');
    }
    serverProc = null;
}

const venuePath = (suffix) => `/api/admin/venues/${encodeURIComponent(venueId)}/${suffix}`;
const historyEvent = (body) => api('POST', venuePath('player-history'), { token: ownerToken, body });
const sync = (body) => api('POST', venuePath('player-sync'), { token: ownerToken, body });

// The aggregated History view for one singer+song, or undefined.
async function historySong(name, artist, title) {
    const r = await api('GET', '/api/history', { token: ownerToken });
    assert.equal(r.status, 200, 'history list: ' + JSON.stringify(r.data));
    const singer = (r.data || []).find(s => s.name === name);
    if (!singer) return undefined;
    return (singer.songs || []).find(s => s.artist === artist && s.title === title);
}

async function rememberedPick(name, initials, artist, title) {
    const q = `?name=${encodeURIComponent(name)}&initials=${encodeURIComponent(initials)}&artist=${encodeURIComponent(artist)}&title=${encodeURIComponent(title)}`;
    const r = await api('GET', venuePath('remembered-pick') + q, { token: ownerToken });
    assert.equal(r.status, 200, 'remembered pick: ' + JSON.stringify(r.data));
    return r.data;
}

test.before(async () => {
    LIVE = await fsp.mkdtemp(path.join(os.tmpdir(), 'history-attribution-live-'));
    await Promise.all(['server.js', 'package.json', 'public'].map((name) =>
        fsp.cp(path.join(ROOT, name), path.join(LIVE, name), { recursive: true })
    ));
    await fsp.symlink(fs.realpathSync(path.join(ROOT, 'node_modules')), path.join(LIVE, 'node_modules'));
    await startLive();
    let r = await api('POST', '/api/setup/owner', { body: { username: 'owner', displayName: 'Owner', password: 'eight888' } });
    assert.equal(r.status, 200, 'owner setup: ' + JSON.stringify(r.data));
    ownerToken = r.data.token;
    r = await api('POST', '/api/setup/venue', { token: ownerToken, body: { name: 'Village Idiot' } });
    assert.equal(r.status, 200, 'venue setup: ' + JSON.stringify(r.data));
    venueId = r.data.venue.id;
    r = await api('POST', '/api/setup/complete', { token: ownerToken, body: {} });
    assert.equal(r.status, 200, 'setup complete: ' + JSON.stringify(r.data));
    r = await api('POST', venuePath('player-sync'), { token: ownerToken, body: { queue: [] } });
    assert.equal(r.status, 200, 'player sync: ' + JSON.stringify(r.data));
});

test.after(async () => {
    await stopLive();
    if (LIVE) await fsp.rm(LIVE, { recursive: true, force: true }).catch(() => {});
});

test('a reused queueId never writes one singer\'s song into another singer\'s history (the Jordan/Becky case)', async () => {
    // Session 1: Becky's O Town is q1, Jordan's Bop is q2.
    let r = await historyEvent({ type: 'attach', queueId: 'q1', name: 'Becky', initials: 'BK', artist: 'O Town', title: 'All Or Nothing', pitch: 0, trackId: 'lyrx:town' });
    assert.equal(r.data.recorded, true);
    r = await historyEvent({ type: 'attach', queueId: 'q2', name: 'Jordan', initials: 'JV', artist: 'High School Musical', title: 'Bop To The Top', pitch: 0, trackId: 'lyrx:bop' });
    assert.equal(r.data.recorded, true);
    // Session 2: the queue counter restarted and Jordan's item
    // is q1 now. Before the fix this attach found Becky's q1
    // entry and rewrote its song to Bop To The Top under
    // Becky's name, and Jordan never got an entry for it.
    r = await historyEvent({ type: 'attach', queueId: 'q1', name: 'Jordan', initials: 'JV', artist: 'High School Musical', title: 'Bop To The Top', pitch: 0, trackId: 'lyrx:bop' });
    assert.equal(r.data.recorded, true, 'the reused-id attach is still recorded');
    const beckySong = await historySong('Becky', 'O Town', 'All Or Nothing');
    assert.ok(beckySong, 'Becky keeps her own song');
    assert.equal(beckySong.totalCount, 1, 'Becky\'s entry was not rewritten or duplicated');
    const beckyBop = await historySong('Becky', 'High School Musical', 'Bop To The Top');
    assert.equal(beckyBop, undefined, 'Jordan\'s song is NOT in Becky\'s history');
    const jordanBop = await historySong('Jordan', 'High School Musical', 'Bop To The Top');
    assert.ok(jordanBop, 'Jordan has his own Bop entry');
    assert.equal(jordanBop.totalCount, 2, 'two queue items for Jordan\'s Bop, two entries');
    // Becky's detached entry kept its track: her remembered
    // pick still finds the file she sang.
    const pick = await rememberedPick('Becky', 'BK', 'O Town', 'All Or Nothing');
    assert.equal(pick.found, true, 'Becky\'s remembered pick survives the detach');
    assert.equal(pick.trackId, 'lyrx:town');
});

test('a track change arriving under a reused queueId cannot rewrite the previous singer\'s entry', async () => {
    let r = await historyEvent({ type: 'attach', queueId: 'q7', name: 'Wanda', initials: 'W', artist: 'Wanda Artist', title: 'Wanda Song', pitch: 0, trackId: 'lyrx:wanda' });
    assert.equal(r.data.recorded, true);
    // Pete's item reuses q7; its first event to land is a
    // track-changed (the outbox can coalesce his attach into
    // it). Wanda's entry must not become Pete's song.
    r = await historyEvent({ type: 'track-changed', queueId: 'q7', name: 'Pete', initials: 'P', artist: 'Pete Artist', title: 'Pete Song', pitch: 0, trackId: 'lyrx:pete' });
    assert.equal(r.data.recorded, true);
    const wanda = await historySong('Wanda', 'Wanda Artist', 'Wanda Song');
    assert.ok(wanda, 'Wanda keeps her entry');
    assert.equal(wanda.totalCount, 1);
    const pete = await historySong('Pete', 'Pete Artist', 'Pete Song');
    assert.ok(pete, 'Pete gets his own entry');
    assert.equal(pete.totalCount, 1);
});

test('the sync backfill creates the entry for the item\'s own singer under a reused queueId', async () => {
    let r = await historyEvent({ type: 'attach', queueId: 'q9', name: 'Sofia', initials: 'S', artist: 'First Artist', title: 'First Song', pitch: 0, trackId: 'lyrx:first' });
    assert.equal(r.data.recorded, true);
    // Marco's queued item reuses q9. The old exists check saw
    // Sofia's entry under q9 and skipped him entirely.
    r = await sync({
        queue: [
            { queueId: 'q9', trackId: 'lyrx:second', artist: 'Second Artist', title: 'Second Song', singer: 'Marco', initials: 'M', kind: 'cdg', rotation: 1, paused: false, pitch: 0 }
        ]
    });
    assert.equal(r.status, 200, 'sync: ' + JSON.stringify(r.data));
    const marco = await historySong('Marco', 'Second Artist', 'Second Song');
    assert.ok(marco, 'the backfill recorded Marco\'s item under Marco');
    assert.equal(marco.totalCount, 1);
    const sofia = await historySong('Sofia', 'First Artist', 'First Song');
    assert.ok(sofia, 'Sofia\'s entry is untouched');
    assert.equal(sofia.totalCount, 1);
    const pick = await rememberedPick('Marco', 'M', 'Second Artist', 'Second Song');
    assert.equal(pick.found, true);
    assert.equal(pick.trackId, 'lyrx:second');
});

test('interleaved attach, retry, and sync sequences never cross two singers sharing a queueId', async () => {
    const hankAttach = { type: 'attach', queueId: 'q61', name: 'Hank', initials: 'H', artist: 'Hank Artist', title: 'Hank Song', pitch: 0, trackId: 'lyrx:hank' };
    let r = await historyEvent(hankAttach);
    assert.equal(r.data.recorded, true);
    // Ivy's item reuses q61 and reaches the server only through
    // the sync backfill.
    r = await sync({
        queue: [
            { queueId: 'q61', trackId: 'lyrx:ivy', artist: 'Ivy Artist', title: 'Ivy Song', singer: 'Ivy', initials: 'I', kind: 'cdg', rotation: 1, paused: false, pitch: 0 }
        ]
    });
    assert.equal(r.status, 200);
    // A retry of Hank's original attach (the outbox re-sending
    // after a reload) must still find Hank's own entry.
    r = await historyEvent(hankAttach);
    assert.equal(r.data.recorded, true);
    // A sync now carrying Hank's item must not duplicate either.
    r = await sync({
        queue: [
            { queueId: 'q61', trackId: 'lyrx:hank', artist: 'Hank Artist', title: 'Hank Song', singer: 'Hank', initials: 'H', kind: 'cdg', rotation: 1, paused: false, pitch: 0 }
        ]
    });
    assert.equal(r.status, 200);
    const hank = await historySong('Hank', 'Hank Artist', 'Hank Song');
    assert.ok(hank);
    assert.equal(hank.totalCount, 1, 'Hank has exactly his one entry');
    const ivy = await historySong('Ivy', 'Ivy Artist', 'Ivy Song');
    assert.ok(ivy);
    assert.equal(ivy.totalCount, 1, 'Ivy has exactly her one entry');
    assert.equal(await historySong('Hank', 'Ivy Artist', 'Ivy Song'), undefined, 'Ivy\'s song is not in Hank\'s history');
    assert.equal(await historySong('Ivy', 'Hank Artist', 'Hank Song'), undefined, 'Hank\'s song is not in Ivy\'s history');
});

test('manual delete is scoped to the deleted item\'s singer', async () => {
    let r = await historyEvent({ type: 'attach', queueId: 'q11', name: 'Nina', initials: 'N', artist: 'Nina Artist', title: 'Nina Song', pitch: 0, trackId: 'lyrx:nina' });
    assert.equal(r.data.recorded, true);
    // A delete naming a different singer (a reused id's new
    // item being deleted before its attach landed) must not
    // remove Nina's entry.
    r = await historyEvent({ type: 'manual-delete', queueId: 'q11', name: 'Other Person', initials: 'OP' });
    assert.equal(r.data.removed, 0, 'another singer\'s delete removes nothing of Nina\'s');
    assert.ok(await historySong('Nina', 'Nina Artist', 'Nina Song'), 'Nina\'s entry survives');
    r = await historyEvent({ type: 'manual-delete', queueId: 'q11', name: 'Nina', initials: 'N' });
    assert.equal(r.data.removed, 1, 'Nina\'s own delete removes her entry');
    assert.equal(await historySong('Nina', 'Nina Artist', 'Nina Song'), undefined);
});

test('performed events: the first claims the attach count, replays add, retries never double', async () => {
    const ev = (pid) => ({ type: 'performed', queueId: 'q21', name: 'Jordan', initials: 'JV', artist: 'Encore Artist', title: 'Encore Song', pitch: 0, trackId: 'lyrx:encore', performanceId: pid });
    let r = await historyEvent({ type: 'attach', queueId: 'q21', name: 'Jordan', initials: 'JV', artist: 'Encore Artist', title: 'Encore Song', pitch: 0, trackId: 'lyrx:encore' });
    assert.equal(r.data.recorded, true);
    // The performance the item was queued for: the attach
    // already counts it, so the first performed event changes
    // nothing but records its id.
    r = await historyEvent(ev('perf-1'));
    assert.equal(r.data.recorded, true);
    assert.equal(r.data.plays, 1, 'the first performance is the attach\'s base count');
    // The outbox retrying that same event (e.g. after a player
    // reload, the persisted outbox re-sends it) must not count
    // the performance again.
    r = await historyEvent(ev('perf-1'));
    assert.equal(r.data.plays, 1, 'a re-sent performance event is deduped by its performanceId');
    // A replay of the same queue item in a later session: a
    // new performance, a new id, one more sing.
    r = await historyEvent(ev('perf-2'));
    assert.equal(r.data.plays, 2, 'the re-sing adds one');
    r = await historyEvent(ev('perf-2'));
    assert.equal(r.data.plays, 2, 'and its retry does not');
    const song = await historySong('Jordan', 'Encore Artist', 'Encore Song');
    assert.ok(song);
    assert.equal(song.totalCount, 2, 'the history view sums the entry\'s plays');
    const mine = await api('GET', '/api/my-history?name=Jordan&initials=JV');
    assert.equal(mine.status, 200);
    const mySong = (mine.data.songs || []).find(s => s.title === 'Encore Song');
    assert.ok(mySong, 'the public history shows the song');
    assert.equal(mySong.totalCount, 2, 'the public history sums plays the same way');
});

test('a performed event whose attach was lost still records the performance, once per performance', async () => {
    const ev = (pid) => ({ type: 'performed', queueId: 'q31', name: 'Lena', initials: 'L', artist: 'Lost Artist', title: 'Lost Song', pitch: 0, trackId: 'lyrx:lost', performanceId: pid });
    let r = await historyEvent(ev('lost-1'));
    assert.equal(r.data.recorded, true, 'the performance creates the entry the lost attach never did');
    assert.equal(r.data.plays, 1);
    r = await historyEvent(ev('lost-1'));
    assert.equal(r.data.plays, 1, 'its retry does not double');
    r = await historyEvent(ev('lost-2'));
    assert.equal(r.data.plays, 2, 'the next performance adds one');
    const song = await historySong('Lena', 'Lost Artist', 'Lost Song');
    assert.ok(song);
    assert.equal(song.totalCount, 2);
    const pick = await rememberedPick('Lena', 'L', 'Lost Artist', 'Lost Song');
    assert.equal(pick.found, true, 'the performed track is remembered');
    assert.equal(pick.trackId, 'lyrx:lost');
});

test('a performed event cannot resurrect a manually deleted entry', async () => {
    let r = await historyEvent({ type: 'attach', queueId: 'q41', name: 'Omar', initials: 'O', artist: 'Gone Artist', title: 'Gone Song', pitch: 0, trackId: 'lyrx:gone' });
    assert.equal(r.data.recorded, true);
    r = await historyEvent({ type: 'manual-delete', queueId: 'q41', name: 'Omar', initials: 'O' });
    assert.equal(r.data.removed, 1);
    r = await historyEvent({ type: 'performed', queueId: 'q41', name: 'Omar', initials: 'O', artist: 'Gone Artist', title: 'Gone Song', pitch: 0, trackId: 'lyrx:gone', performanceId: 'gone-1' });
    assert.equal(r.data.recorded, false, 'the tombstoned queueId refuses the performance');
    assert.equal(await historySong('Omar', 'Gone Artist', 'Gone Song'), undefined, 'the deleted entry stays deleted');
});

test('the remembered pick follows the track the host last settled on (the Walking In Memphis case)', async () => {
    // DJ Bruce sang Walking In Memphis from the disc he does
    // not want; a later add created a NEWER entry still
    // carrying that disc, and his change of the older item to
    // SC8397-02 updated that older entry in place. Array order
    // kept offering the newer entry's disc, so he had to
    // re-link the track by hand every time.
    const song = { name: 'DJ Bruce', initials: 'BM', artist: 'Cohn, Marc', title: 'Walking In Memphis', pitch: 0 };
    let r = await historyEvent({ type: 'attach', queueId: 'q51', ...song, trackId: 'lyrx:other-disc' });
    assert.equal(r.data.recorded, true);
    await sleep(10);
    r = await historyEvent({ type: 'attach', queueId: 'q52', ...song, trackId: 'lyrx:other-disc' });
    assert.equal(r.data.recorded, true);
    let pick = await rememberedPick('DJ Bruce', 'BM', 'Cohn, Marc', 'Walking In Memphis');
    assert.equal(pick.found, true);
    assert.equal(pick.trackId, 'lyrx:other-disc', 'before any change, the latest entry\'s disc is the pick');
    // Bruce changes the file on the older item to the disc he
    // wants. That activity is now the most recent, so the pick
    // follows it even though the other entry was created later.
    await sleep(10);
    r = await historyEvent({ type: 'track-changed', queueId: 'q51', ...song, trackId: 'lyrx:SC8397-02' });
    assert.equal(r.data.recorded, true);
    pick = await rememberedPick('DJ Bruce', 'BM', 'Cohn, Marc', 'Walking In Memphis');
    assert.equal(pick.found, true);
    assert.equal(pick.trackId, 'lyrx:SC8397-02', 'the pick is the track Bruce last settled on, not the last-created entry\'s');
    // And the re-add flow the dashboard drives reads the same
    // pick, so the song comes back pre-linked to that disc.
    const hist = await api('GET', '/api/history', { token: ownerToken });
    const dj = (hist.data || []).find(s => s.name === 'DJ Bruce');
    assert.ok(dj, 'DJ Bruce has a history');
    assert.equal(dj.totalSings, 2, 'both queue items count in his history');
});
