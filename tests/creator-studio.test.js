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
    // Exactly one nav button carries the id (the placement
    // code references it by getElementById to hide it on
    // below-minimum machines; the Owner Portal entry is a
    // different element with its own id).
    assert.equal(admin.split('id="creatorNavBtn"').length - 1, 1);
    assert.ok(admin.includes('id="ownerCreatorBtn"'), 'the Owner Portal carries its own Creator entry for demoted machines');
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

test('tap sync is wired through the shared lib word-timing model', () => {
    // Word-level timing (Dec 7, 2026 spec): one model drives
    // the tap performance, the drag editor, the preview and
    // the .cdg render.
    assert.ok(admin.includes('KaraokeCreator.createWordSession'));
    assert.ok(admin.includes('KaraokeCreator.wordTapDown'), 'keydown stamps the word start');
    assert.ok(admin.includes('KaraokeCreator.wordTapUp'), 'keyup ends the hold');
    assert.ok(admin.includes('KaraokeCreator.undoWordTap'));
    assert.ok(admin.includes('KaraokeCreator.buildEnhancedLrc'), 'the review box carries enhanced LRC word tags');
    assert.ok(admin.includes('KaraokeCreator.moveWordEdge'), 'post-pass drag editing of word boundaries');
    assert.ok(admin.includes('KaraokeCreator.wordSessionFromLineStamps'), 'auto-sync drafts land in the word model');
    assert.ok(admin.includes("e.code !== 'Space'"), 'spacebar is the tap');
    assert.ok(admin.includes('if (e.repeat) return;'), 'auto-repeat is ignored');
    assert.ok(admin.includes('id="creatorTapBox"'), 'the dedicated TAP box exists');
    assert.ok(admin.includes('creatorTapBox'), 'the tap registers on the TAP box (focus-scoped), not globally');
    assert.ok(admin.includes('creatorTapBtn'));
    assert.ok(admin.includes('id="creatorScrub"'), 'the playback scrub bar exists');
    assert.ok(admin.includes('id="creatorPreview"'), 'the studio preview screen exists');
    assert.ok(admin.includes('id="creatorWordStrip"'), 'the word timing strip exists');
    assert.ok(admin.includes('id="creatorLog"'), 'the real-time diagnostic log exists');
    assert.ok(admin.includes('function creatorLogLine('), 'steps are logged as they happen');
});

test('save writes the CDG package and lands library + songbook through the shared endpoints', () => {
    assert.ok(admin.includes('window.showDirectoryPicker'));
    assert.ok(admin.includes('<script src="/player/lib/cdgwrite.js"></script>'), 'the CDG encoder is loaded');
    assert.ok(admin.includes('CdgWriter.buildCdg'), 'the .cdg is rendered at save time');
    assert.ok(admin.includes('KaraokeCreator.buildZipStore'), 'the package is one zip');
    assert.ok(admin.includes("base + '.mp3'") && admin.includes("base + '.cdg'") && admin.includes("base + '.zip'"),
        'the zip holds the MP3 + CDG of the package base name');
    assert.ok(!admin.includes("base + '.mp4'"));
    assert.ok(admin.includes('KaraokeCreator.cdgPackageBase'), 'package base is "Custom - Artist - Title"');
    assert.ok(admin.includes('KaraokeCreator.writeCreatorPackageFile'), 'the package write keeps the safe-save contract');
    assert.ok(admin.includes("/file/package'"), 'the package audio (128 kbps) comes from the server job');
    assert.ok(admin.includes("creatorVenuePath('player-backup-track')"), 'library record via the per-track upsert');
    assert.ok(admin.includes("creatorVenuePath('songbook/append')"), 'songbook entry via the shared append');
    assert.ok(admin.includes('record.titleCard'), 'the custom title card rides the library record');
    assert.ok(admin.includes("origin: 'added'"), 'the record follows the added-track shape');
    assert.ok(admin.includes("kind: 'cdg'") && admin.includes("source: 'zip'"), 'the record follows the shipped CDG zip shape');
    assert.ok(admin.includes('audioEntry: base'), 'zip entry names ride the record');
});

test('the Tool Dependencies panel and engine choice are wired', () => {
    assert.ok(admin.includes('id="creatorDepsPanel"'), 'the Tool Dependencies panel exists');
    assert.ok(admin.includes('function creatorInstallTools('), 'the install flow exists');
    assert.ok(admin.includes("creator/tools/install"), 'install goes through the owner-gated endpoint');
    assert.ok(admin.includes('KaraokeCreator.requirementsSummary'), 'the requirements check is shown before installing');
    assert.ok(admin.includes('id="creatorEngineSel"'), 'the separation engine is selectable in the studio');
    assert.ok(admin.includes('function creatorApplyPlacement('), 'the nav demotion is wired');
    assert.ok(admin.includes("cap.placement === 'owner-settings'"), 'demotion follows the server placement answer');
});
