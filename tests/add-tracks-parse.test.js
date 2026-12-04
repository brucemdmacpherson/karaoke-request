// "Add to Karaoke Track DB" filename parsing (v3.9.52, Bruce
// item 10). The disc name in a karaoke file name becomes the
// Album (the LYRX albm field), so the host can tell versions
// apart; a name with no disc parses to a blank album. The parse
// only seeds the review dialog, where every field stays
// editable, but it has to be right for the common shapes.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const AddTracks = require('../public/player/lib/addtracks.js');

test('a leading disc name becomes the album', () => {
    assert.deepStrictEqual(
        AddTracks.parseFileName("SC10039 - Journey - Don't Stop Believin'.zip"),
        { artist: 'Journey', title: "Don't Stop Believin'", album: 'SC10039' });
    assert.deepStrictEqual(
        AddTracks.parseFileName("DCK1204-08 - Four Seasons - December '63.zip"),
        { artist: 'Four Seasons', title: "December '63", album: 'DCK1204-08' });
});

test('a trailing disc name becomes the album', () => {
    assert.deepStrictEqual(
        AddTracks.parseFileName("Journey - Don't Stop Believin' - SC10039.zip"),
        { artist: 'Journey', title: "Don't Stop Believin'", album: 'SC10039' });
});

test('no disc name means a blank album', () => {
    assert.deepStrictEqual(
        AddTracks.parseFileName('Journey - Faithfully.mp4'),
        { artist: 'Journey', title: 'Faithfully', album: '' });
    assert.deepStrictEqual(
        AddTracks.parseFileName('Faithfully.zip'),
        { artist: '', title: 'Faithfully', album: '' });
});

test('a title containing " - " keeps its tail', () => {
    assert.deepStrictEqual(
        AddTracks.parseFileName('SC8001 - Artist - Part One - Part Two.zip'),
        { artist: 'Artist', title: 'Part One - Part Two', album: 'SC8001' });
    assert.deepStrictEqual(
        AddTracks.parseFileName('Artist - Part One - Part Two.zip'),
        { artist: 'Artist', title: 'Part One - Part Two', album: '' });
});

test('a disc name with no artist leaves the artist blank for the dialog', () => {
    assert.deepStrictEqual(
        AddTracks.parseFileName('SC10039 - Faithfully.zip'),
        { artist: '', title: 'Faithfully', album: 'SC10039' });
});

test('isDiscId accepts disc shapes and rejects plain words and years', () => {
    for (const ok of ['SC10039', 'DCK1204-08', 'SF391', 'KCP1234', 'SC 10039']) {
        assert.strictEqual(AddTracks.isDiscId(ok), true, ok);
    }
    for (const no of ['Journey', '1981', 'Greatest Hits', 'Disc 2', '']) {
        assert.strictEqual(AddTracks.isDiscId(no), false, JSON.stringify(no));
    }
});
