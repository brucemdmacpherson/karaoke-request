// Karaoke Creator studio (PR 2 of the Creator stack): the
// dashboard surface. Static pins, in the style of the other
// admin-surface suites: the entry button exists for every
// role, the studio modal and its wiring are present, and the
// save flow goes through the shared endpoints (library
// write-through + songbook append), never a private path.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const admin = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin.html'), 'utf8');

test('the Create Karaoke Track button is in the nav, visible to every role', () => {
    const btn = admin.match(/<button id="creatorNavBtn"[^>]*>/);
    assert.ok(btn, 'creatorNavBtn button exists');
    assert.ok(!/hidden/.test(btn[0]), 'the button is not hidden');
    assert.match(btn[0], /openCreatorStudio\(\)/);
    // It must NOT live inside the owner-only Database
    // dropdown: that block runs from id="dbDropdown" to the
    // polls dropdown comment.
    const dbStart = admin.indexOf('id="dbDropdown"');
    const dbEnd = admin.indexOf('POLLS DROP-DOWN MENU');
    assert.ok(dbStart > 0 && dbEnd > dbStart);
    assert.ok(!admin.slice(dbStart, dbEnd).includes('creatorNavBtn'),
        'the button is outside the Database dropdown');
    // And nothing in the file role-gates it away (the only
    // occurrence is the button itself).
    assert.equal(admin.split('creatorNavBtn').length - 1, 1);
});

test('the studio loads the shared Creator lib and the modal is present', () => {
    assert.ok(admin.includes('<script src="/player/lib/creator.js"></script>'));
    assert.ok(admin.includes('id="creatorModal"'));
    assert.ok(admin.includes('id="creatorAudio"'));
    assert.ok(admin.includes('id="creatorLyrics"'));
    assert.ok(admin.includes('id="creatorLrc"'));
    assert.ok(admin.includes('id="creatorTitleCard"'));
});

test('the studio drives the server job pipeline and the lyrics chain', () => {
    assert.ok(admin.includes('function openCreatorStudio()'));
    assert.ok(admin.includes('function creatorExtract()'));
    assert.ok(admin.includes("creator/jobs'"), 'job creation endpoint');
    assert.ok(admin.includes('/remove-vocals'), 'vocal removal step');
    assert.ok(admin.includes('/file/'), 'job file download for preview and save');
    assert.ok(admin.includes('creator/lyrics/fetch'), 'token-free lyrics chain is the import path');
    assert.ok(admin.includes('creator/genius/search'), 'genius pick-list kept for the token path');
    assert.ok(admin.includes('creator/genius/lyrics'), 'genius page import');
});

test('tap sync is wired through the shared lib session', () => {
    assert.ok(admin.includes('KaraokeCreator.createTapSession'));
    assert.ok(admin.includes('KaraokeCreator.tap'));
    assert.ok(admin.includes('KaraokeCreator.undoTap'));
    assert.ok(admin.includes('KaraokeCreator.buildLrc'));
    assert.ok(admin.includes("e.code !== 'Space'"), 'spacebar taps, guarded away from text fields');
    assert.ok(admin.includes('creatorTapBtn'));
});

test('save writes drive files and lands library + songbook through the shared endpoints', () => {
    assert.ok(admin.includes('window.showDirectoryPicker'));
    assert.ok(admin.includes("base + '.mp3'") && admin.includes("base + '.lrc'"), 'instrumental MP3 + LRC sidecar, never an MP4');
    assert.ok(!admin.includes("base + '.mp4'"));
    assert.ok(admin.includes('KaraokeCreator.trackFileBase'));
    assert.ok(admin.includes("creatorVenuePath('player-backup-track')"), 'library record via the per-track upsert');
    assert.ok(admin.includes("creatorVenuePath('songbook/append')"), 'songbook entry via the shared append');
    assert.ok(admin.includes('record.titleCard'), 'the custom title card rides the library record');
    assert.ok(admin.includes("origin: 'added'"), 'the record follows the added-track shape');
});
