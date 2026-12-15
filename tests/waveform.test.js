// Waveform progress display (feature/waveform-progress):
// peaks from the decoded AudioBuffer, the LYRX-style progress
// overlay mapping (time <-> x fraction), click/drag seek
// mapping, the TIME / BPM / KEY row data.
//
// BPM finding (investigated Dec 5, 2026): no library track
// record carries a BPM. The LYRX XML import reads id, arti,
// titl, genr, fnam, albm, trck, mediatype, pitch_key,
// explicit, ostatus and duration_ms; there is no bpm / tempo
// attribute anywhere in the import, the write-back fixture
// field set, or the server's sanitised track record. So the
// BPM readout is blank for every real track today and only
// shows a value if a record ever carries one; nothing here
// detects or estimates a tempo.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Waveform = require('../public/player/lib/waveform.js');
const KeyName = require('../public/player/lib/keyname.js');

// A synthetic decoded-audio double: the same shape the peaks
// code reads off a real AudioBuffer.
function fakeBuffer(channels) {
    return {
        numberOfChannels: channels.length,
        length: channels[0].length,
        getChannelData: (ch) => channels[ch]
    };
}

test('peaks: one max-absolute bucket per bucket, normalised to 1', () => {
    const data = new Float32Array([0, 0.5, -0.25, 0, 1, -1, 0.125, 0]);
    const peaks = Waveform.computePeaks(fakeBuffer([data]), 4);
    assert.equal(peaks.length, 4);
    // bucket maxima 0.5, 0.25, 1, 0.125, loudest is 1 so unchanged
    assert.deepEqual(Array.from(peaks), [0.5, 0.25, 1, 0.125]);
});

test('peaks: the loudest bucket across every channel sets the scale', () => {
    const left = new Float32Array([0.2, 0, 0, 0]);
    const right = new Float32Array([0, 0, -0.4, 0]);
    const peaks = Waveform.computePeaks(fakeBuffer([left, right]), 2);
    // raw bucket maxima 0.2 and 0.4, normalised by 0.4
    assert.deepEqual(Array.from(peaks), [0.5, 1]);
});

test('peaks: silence and missing buffers give zeros, never NaN', () => {
    const silent = Waveform.computePeaks(fakeBuffer([new Float32Array(16)]), 4);
    assert.deepEqual(Array.from(silent), [0, 0, 0, 0]);
    assert.equal(Waveform.computePeaks(null, 4).length, 4);
    assert.equal(Waveform.computePeaks(undefined).length, Waveform.DEFAULT_BUCKETS);
});

test('peaks: plain channelData doubles work too', () => {
    const peaks = Waveform.computePeaks({ channelData: [new Float32Array([0, -2, 0, 1])] }, 2);
    assert.deepEqual(Array.from(peaks), [1, 0.5]);
});

test('envelope: per-bucket RMS energy, normalised to the loudest bucket', () => {
    // Bucket 0: steady 0.5 amplitude (RMS 0.5). Bucket 1:
    // steady 1.0 (RMS 1). Normalised: [0.5, 1].
    const data = new Float32Array([0.5, -0.5, 0.5, -0.5, 1, -1, 1, -1]);
    const env = Waveform.computeEnvelope(fakeBuffer([data]), 2);
    assert.equal(env.length, 2);
    assert.ok(Math.abs(env[0] - 0.5) < 1e-6, 'steady bucket RMS is its amplitude, got ' + env[0]);
    assert.ok(Math.abs(env[1] - 1) < 1e-6, 'loudest bucket normalises to 1, got ' + env[1]);
});

test('envelope: a lone transient barely moves its bucket, where the peak reads full', () => {
    // Bucket 0: one full-scale sample among 99 silent ones
    // (peak 1, RMS sqrt(1/100) = 0.1). Bucket 1: steady
    // full-scale (peak 1, RMS 1). Normalised by bucket 1, the
    // envelope keeps the transient's column at 0.1 while the
    // peaks draw both columns at full height. This is the
    // kick-drum case Bruce pointed at.
    const data = new Float32Array(200);
    data[0] = 1;
    for (let i = 100; i < 200; i++) data[i] = (i % 2 === 0) ? 1 : -1;
    const env = Waveform.computeEnvelope(fakeBuffer([data]), 2);
    const peaks = Waveform.computePeaks(fakeBuffer([data]), 2);
    assert.ok(Math.abs(peaks[0] - 1) < 1e-6 && Math.abs(peaks[1] - 1) < 1e-6,
        'peaks read both buckets at full scale');
    assert.ok(Math.abs(env[0] - 0.1) < 1e-6, 'envelope reads the transient bucket energy, got ' + env[0]);
    assert.ok(Math.abs(env[1] - 1) < 1e-6, 'envelope reads the steady bucket at full, got ' + env[1]);
});

test('envelope: silence and missing buffers give zeros, never NaN', () => {
    const silent = Waveform.computeEnvelope(fakeBuffer([new Float32Array(16)]), 4);
    assert.deepEqual(Array.from(silent), [0, 0, 0, 0]);
    assert.equal(Waveform.computeEnvelope(null, 4).length, 4);
    assert.equal(Waveform.computeEnvelope(undefined).length, Waveform.DEFAULT_BUCKETS);
});

test('progress overlay: time maps to an x fraction, clamped', () => {
    assert.equal(Waveform.fractionForTime(0, 200), 0);
    assert.equal(Waveform.fractionForTime(50, 200), 0.25);
    assert.equal(Waveform.fractionForTime(200, 200), 1);
    assert.equal(Waveform.fractionForTime(999, 200), 1);
    assert.equal(Waveform.fractionForTime(-5, 200), 0);
    assert.equal(Waveform.fractionForTime(50, 0), 0);
    assert.equal(Waveform.fractionForTime(50, NaN), 0);
});

test('seek: an x fraction maps back to a time, clamped', () => {
    assert.equal(Waveform.timeForFraction(0, 200), 0);
    assert.equal(Waveform.timeForFraction(0.25, 200), 50);
    assert.equal(Waveform.timeForFraction(1, 200), 200);
    assert.equal(Waveform.timeForFraction(1.5, 200), 200);
    assert.equal(Waveform.timeForFraction(-0.5, 200), 0);
    assert.equal(Waveform.timeForFraction(0.5, 0), 0);
    // round trip: the overlay position and the seek agree
    assert.equal(Waveform.timeForFraction(Waveform.fractionForTime(83.4, 217), 217), 83.4);
});

test('seek: pointer offset within the element maps to a fraction', () => {
    assert.equal(Waveform.fractionForOffset(0, 400), 0);
    assert.equal(Waveform.fractionForOffset(100, 400), 0.25);
    assert.equal(Waveform.fractionForOffset(400, 400), 1);
    assert.equal(Waveform.fractionForOffset(900, 400), 1);
    assert.equal(Waveform.fractionForOffset(100, 0), 0);
});

test('TIME readout: whole seconds, m:ss, no tenths (Bruce, Dec 5, 2026)', () => {
    assert.equal(Waveform.formatTime(0), '0:00');
    assert.equal(Waveform.formatTime(101.7), '1:41');
    assert.equal(Waveform.formatTime(65.25), '1:05');
    assert.equal(Waveform.formatTime(240.31), '4:00');
    assert.equal(Waveform.formatTime(59.9), '0:59');
    assert.equal(Waveform.formatTime(-3), '0:00');
    assert.equal(Waveform.formatTime(NaN), '0:00');
    assert.equal(typeof Waveform.formatTimeTenths, 'undefined', 'the tenths formatter is gone');
});

test('KEY row: the settled flat pitch_key mapping, 0 and >12 blank', () => {
    assert.equal(KeyName.keyName(1), 'A');
    assert.equal(KeyName.keyName(2), 'Bb');
    assert.equal(KeyName.keyName(6), 'D');
    assert.equal(KeyName.keyName(12), 'Ab');
    assert.equal(KeyName.keyName(0), '');
    assert.equal(KeyName.keyName(13), '');
    assert.equal(KeyName.keyName(''), '');
});

test('BPM row: blank when the record carries no BPM (every real track today)', () => {
    // A real library record, shaped exactly like the XML import
    // builds it: no bpm / lyrxBpm / tempo field exists on it.
    const realShape = {
        id: 'lyrx:1', artist: 'A', title: 'T', genre: '',
        lyrxAlbum: '', lyrxTrack: '', lyrxPitchKey: '6',
        durationMs: 217000, explicit: false, ostatus: ''
    };
    assert.equal(Waveform.bpmLabel(realShape), '');
    assert.equal(Waveform.bpmLabel({}), '');
    assert.equal(Waveform.bpmLabel(null), '');
    assert.equal(Waveform.bpmLabel({ bpm: '' }), '');
    assert.equal(Waveform.bpmLabel({ bpm: 'abc' }), '');
    assert.equal(Waveform.bpmLabel({ bpm: 0 }), '');
    assert.equal(Waveform.bpmLabel({ bpm: -12 }), '');
});

test('BPM row: a carried value is shown as a whole number (Bruce, Dec 5, 2026)', () => {
    assert.equal(Waveform.bpmLabel({ bpm: 79 }), '79');
    assert.equal(Waveform.bpmLabel({ bpm: '120.5' }), '121');
    // Phase 3 (Decision 6): bpm is the only BPM field. Nothing
    // writes lyrxBpm or tempo, so the label no longer reads
    // them; a record carrying only those shows blank.
    assert.equal(Waveform.bpmLabel({ lyrxBpm: 92.25 }), '');
    assert.equal(Waveform.bpmLabel({ tempo: 100 }), '');
    assert.equal(Waveform.bpmLabel({ bpm: 104.65 }), '105');
});

test('BPM row: the label only formats; the stored value keeps its precision', () => {
    const track = { bpm: 104.65 };
    assert.equal(Waveform.bpmLabel(track), '105');
    assert.equal(track.bpm, 104.65, 'bpmLabel must not round the record');
});

test('player wiring: the waveform replaces the range progress bar in the transport', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'player', 'index.html'), 'utf8');
    const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'player', 'app.js'), 'utf8');
    assert.ok(html.includes('id="waveform"'), 'transport carries the waveform canvas');
    assert.ok(html.includes('id="bpmLabel"') && html.includes('id="keyLabel"'), 'BPM / KEY row present');
    assert.ok(html.includes('lib/waveform.js'), 'waveform lib is loaded');
    assert.ok(!html.includes('id="progress"'), 'the old range progress bar is gone (no competing bars)');
    assert.ok(!app.includes("$('progress')"), 'app.js no longer drives the old range bar');
    assert.ok(app.includes('Waveform.computeEnvelope'), 'the drawn waveform is the RMS envelope from the decoded buffer at load (Dec 8, 2026)');
    assert.ok(app.includes('Waveform.bpmLabel'), 'BPM readout goes through the no-invention helper');
    assert.ok(app.includes('Waveform.formatTime(pos)'), 'TIME readout uses the whole-seconds formatter');
    assert.ok(!app.includes('formatTimeTenths'), 'no tenths formatting left in the transport');
    assert.ok(app.includes("value.trim() !== (openedWith || '').trim()"),
        'meta edit commits only on an actual edit, so a no-change blur cannot rewrite the stored BPM');
});
