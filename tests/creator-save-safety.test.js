// Creator save safety (v3.9.67 review P1 #1): collision is
// detected BEFORE any write, existing files are never
// overwritten without explicit host confirmation, retries of
// one save keep ONE library ID, concurrent saves are blocked,
// and a failed LRC write publishes nothing.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const Creator = require('../public/player/lib/creator.js');
const admin = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin.html'), 'utf8');

// A fake File System Access directory, in the shape Ken's
// review used: getFileHandle(name) throws NotFoundError for a
// missing file unless {create:true}, createWritable commits
// on write. failOn names a file whose write must throw.
function fakeDir(initial, failOn) {
    const files = new Map(Object.entries(initial || {}));
    return {
        files,
        async getFileHandle(name, opts) {
            const create = !!(opts && opts.create);
            if (!files.has(name)) {
                if (!create) { const e = new Error('file not found: ' + name); e.name = 'NotFoundError'; throw e; }
                files.set(name, '');
            }
            return {
                async createWritable() {
                    return {
                        async write(data) {
                            if (name === failOn) throw new Error('simulated write failure for ' + name);
                            files.set(name, String(data));
                        },
                        async close() {}
                    };
                }
            };
        }
    };
}

test('pre-existing MP3+LRC pair: save without confirmation writes nothing', async () => {
    const dir = fakeDir({ 'A - T.mp3': 'OLD MP3', 'A - T.lrc': 'OLD LRC' });
    const result = await Creator.writeCreatorTrackFiles(dir, 'A - T', 'NEW MP3', 'NEW LRC', { confirmReplace: false });
    assert.equal(result.ok, false);
    assert.equal(result.blocked, true);
    assert.equal(result.needsConfirmation, true);
    assert.equal(result.publish, false);
    assert.equal(Creator.shouldPublishCreatorSave(result), false);
    assert.equal(dir.files.get('A - T.mp3'), 'OLD MP3', 'MP3 not clobbered');
    assert.equal(dir.files.get('A - T.lrc'), 'OLD LRC', 'LRC not clobbered');
});

test('pre-existing pair: explicit confirmation replaces, decline (async) does not', async () => {
    const dir = fakeDir({ 'A - T.mp3': 'OLD MP3', 'A - T.lrc': 'OLD LRC' });
    let asked = null;
    const declined = await Creator.writeCreatorTrackFiles(dir, 'A - T', 'NEW MP3', 'NEW LRC', {
        confirmReplace: async (details) => { asked = details; return false; }
    });
    assert.equal(declined.blocked, true);
    assert.ok(asked && asked.existingMp3 && asked.existingLrc, 'host was asked with the collision details');
    assert.equal(dir.files.get('A - T.mp3'), 'OLD MP3');
    const confirmed = await Creator.writeCreatorTrackFiles(dir, 'A - T', 'NEW MP3', 'NEW LRC', {
        confirmReplace: async () => true
    });
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.publish, true);
    assert.equal(dir.files.get('A - T.mp3'), 'NEW MP3');
    assert.equal(dir.files.get('A - T.lrc'), 'NEW LRC');
});

test('no collision: a fresh save writes both files and may publish', async () => {
    const dir = fakeDir({});
    const result = await Creator.writeCreatorTrackFiles(dir, 'New - Song', 'MP3DATA', 'LRCDATA', {});
    assert.equal(result.ok, true);
    assert.equal(result.collision, false);
    assert.equal(Creator.shouldPublishCreatorSave(result), true);
    assert.equal(dir.files.get('New - Song.mp3'), 'MP3DATA');
    assert.equal(dir.files.get('New - Song.lrc'), 'LRCDATA');
});

test('double-save / retry keeps ONE library ID for the same job+name', () => {
    let minted = 0;
    const makeId = () => 'local:test' + (++minted);
    const state = {};
    const first = Creator.resolveCreatorSaveId(state, 'job1|A - T', makeId);
    const retry = Creator.resolveCreatorSaveId(state, 'job1|A - T', makeId);
    assert.equal(first, retry, 'retry reuses the first ID');
    assert.equal(minted, 1, 'only one ID was minted');
    const other = Creator.resolveCreatorSaveId(state, 'job1|Other - Song', makeId);
    assert.notEqual(other, first, 'a different track gets a fresh ID');
    assert.equal(minted, 2);
});

test('failed LRC write after MP3 success publishes nothing and reports incomplete', async () => {
    const dir = fakeDir({}, 'A - T.lrc');
    const result = await Creator.writeCreatorTrackFiles(dir, 'A - T', 'NEW MP3', 'NEW LRC', {});
    assert.equal(result.ok, false);
    assert.equal(result.incomplete, true);
    assert.equal(result.publish, false);
    assert.equal(Creator.shouldPublishCreatorSave(result), false);
    assert.equal(dir.files.get('A - T.mp3'), 'NEW MP3', 'the MP3 did land (that is the incomplete state)');
    assert.match(result.message, /Incomplete save/);
    assert.match(result.message, /NOT added to the library/);
});

test('failed MP3 write publishes nothing and is not marked incomplete', async () => {
    const dir = fakeDir({}, 'A - T.mp3');
    const result = await Creator.writeCreatorTrackFiles(dir, 'A - T', 'NEW MP3', 'NEW LRC', {});
    assert.equal(result.ok, false);
    assert.equal(result.incomplete, false);
    assert.equal(result.publish, false);
    assert.equal(dir.files.has('A - T.lrc'), false, 'LRC never attempted after the MP3 failed');
});

test('concurrent save attempt is blocked by the guard', () => {
    const state = {};
    assert.equal(Creator.tryBeginCreatorSave(state), true, 'first save begins');
    assert.equal(Creator.tryBeginCreatorSave(state), false, 'second save while in flight is blocked');
    Creator.endCreatorSave(state);
    assert.equal(Creator.tryBeginCreatorSave(state), true, 'a save after completion may begin');
    Creator.endCreatorSave(state);
});

test('planCreatorSave: collision needs confirmation, no collision writes freely', () => {
    assert.deepEqual(Creator.planCreatorSave({ mp3: false, lrc: false }, false), { action: 'write', collision: false, needsConfirmation: false });
    assert.equal(Creator.planCreatorSave({ mp3: true, lrc: false }, false).action, 'blocked');
    assert.equal(Creator.planCreatorSave({ mp3: false, lrc: true }, true).action, 'replace');
});

test('studio wiring: guard, confirmation, idempotent ID and publish gate are in admin.html', () => {
    assert.ok(admin.includes('KaraokeCreator.tryBeginCreatorSave(creatorState)'), 'concurrent-save guard');
    assert.ok(admin.includes('KaraokeCreator.endCreatorSave(creatorState)'), 'guard released in finally');
    assert.ok(admin.includes('creatorSaveBtn'), 'save button is disabled while saving');
    assert.ok(admin.includes('KaraokeCreator.writeCreatorTrackFiles'), 'collision-checked write path');
    assert.ok(admin.includes('window.confirm'), 'explicit host confirmation for replacement');
    assert.ok(admin.includes('KaraokeCreator.resolveCreatorSaveId'), 'one ID across retries');
    assert.ok(admin.includes('KaraokeCreator.shouldPublishCreatorSave'), 'publish only after both writes');
    assert.ok(admin.includes('were NOT overwritten'), 'blocked save is surfaced plainly');
    assert.ok(admin.includes("base + '.mp3'") && admin.includes("base + '.lrc'"), 'MP3 + LRC names still derived from Artist - Title');
    // The old unconditional overwrite path is gone from the save flow.
    assert.ok(!admin.includes('const mp3Handle = await dir.getFileHandle'), 'no direct create:true MP3 handle in the studio');
    assert.ok(!admin.includes('const lrcHandle = await dir.getFileHandle'), 'no direct create:true LRC handle in the studio');
});
