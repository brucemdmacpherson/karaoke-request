// Karaoke Creator PR 4 of 4: player Add to Karaoke Track DB
// songbook mirroring + title-card consumption. Static pins in
// the style of the other player suites, over the exact seams
// the flows run through (serverlink method, the add-flow call
// site, sanitiseTrack, the load path, the broadcast, and the
// singer display).
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const app = read('public/player/app.js');
const singer = read('public/player/singer.js');
const serverlink = read('public/player/lib/serverlink.js');

test('serverlink grows an appendSongbook method on the shared endpoint', () => {
    assert.ok(serverlink.includes('async function appendSongbook(artist, title)'));
    assert.ok(serverlink.includes("venuePath('/songbook/append')"));
    assert.ok(serverlink.includes('appendSongbook: appendSongbook'), 'the method is exported on the link');
});

test('the Add to Karaoke Track DB flow mirrors each added track into the songbook', () => {
    assert.ok(app.includes('async function appendSongbookForTrack(track)'));
    assert.ok(app.includes('state.link.appendSongbook(track.artist'), 'the mirror goes through the link');
    const commit = app.slice(app.indexOf('async function commitAddTracks()'), app.indexOf('async function commitAddTracks()') + 3000);
    assert.ok(commit.includes('pushTrackToServer(track);'), 'the library write-through still runs');
    assert.ok(commit.includes('appendSongbookForTrack(track);'), 'and the songbook mirror runs beside it');
    assert.ok(commit.indexOf('pushTrackToServer(track);') < commit.indexOf('appendSongbookForTrack(track);'),
        'library first, songbook second');
});

test('titleCard is normalised on the record and survives a LYRX re-import', () => {
    assert.ok(app.includes('out.titleCard = String(rec.titleCard).slice(0, 200)'), 'sanitiseTrack keeps the card');
    assert.ok(app.includes('if (prevAny.titleCard) rec.titleCard = String(prevAny.titleCard);'),
        'the re-import merge carries the card (the XML has no field for it)');
});

test('the title card reaches the singer display and wins over artist - title', () => {
    assert.ok(app.includes('titleCard: track.titleCard || \'\''), 'the load path carries the card into current');
    assert.ok(app.includes('titleCard: c.titleCard || null'), 'the broadcast sends it');
    assert.ok(singer.includes("msg.titleCard ? msg.titleCard : ((msg.artist ? msg.artist + ' - ' : '') + msg.title)"),
        'the singer display prefers the custom card, falling back to artist - title');
});
