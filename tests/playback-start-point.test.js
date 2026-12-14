// Playback start point (Bruce, Dec 14, 2026): "detect the
// beginning of the audio and set the start point to 2
// seconds before audio starts", "save the start point in
// the database", and the manual correction by dragging the
// START readout (his words: "click and drag the point in
// the field"), for tracks where the singing starts before
// the detected onset (a quiet vocal pickup under the
// detector's -50 dBFS threshold).
//
// The design reuses the existing start marker rather than
// building a parallel one:
//   - The stored value is the record's audioStartMs, the
//     TRUE audio start, exactly as noteAudioStart already
//     resolved and persisted it (stored detection reused,
//     fresh detection saved through persistDetectedAudioStart:
//     IndexedDB via sanitiseTrack, the per-track write-through
//     to the server library file, the backup dirty mark).
//   - The 2 s lead is applied at playback time only, in
//     AudioEndLib.playbackStartSec (max(0, onset - 2.0)),
//     never baked into the stored value.
//   - The manual correction mirrors the audio END point
//     end to end: audioStartManual beside audioEndManual,
//     a START readout in the wave-meta row the host drags
//     left/right (Waveform.dragAudioStartSec: 10 ms per
//     pixel, 1 ms per pixel with Shift, m:ss.mmm shown
//     during the drag, double-click resets to detection),
//     a start marker bar on the waveform for display, and a
//     manual value that detection never overwrites.
//
// Coverage: the pure lead rule (onset - 2 s, the clamp
// inside the lead, the no-onset fallback to 0), the drag
// math mirror, the record shape on both serialize paths
// (the player's sanitiseTrack and the server's cleaner,
// extracted and run), the load resolution (manual wins
// without a scan, stored detection reused, fresh detection
// persisted unmarked), the manual setter (set, zero, past-
// duration refusal, clear back to detection), the cued
// track re-standing at a moved start point, and the LYRX
// re-import carry of value + manual mark (the real merge
// lines, extracted and run).
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const PLAYER = path.join(ROOT, 'public', 'player');
const AudioEnd = require(path.join(PLAYER, 'lib', 'audioend.js'));
const Waveform = require(path.join(PLAYER, 'lib', 'waveform.js'));
const Sync = require(path.join(PLAYER, 'lib', 'sync.js'));
const APP_JS = fs.readFileSync(path.join(PLAYER, 'app.js'), 'utf8');
const SERVER_JS = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const SR = 44100;

function extractFrom(src, re, label) {
    const m = src.match(re);
    assert.ok(m, 'expected to find ' + label);
    return m[0];
}
function extractApp(re, label) { return extractFrom(APP_JS, re, label); }

// ------------------------------------------------------------ the lead rule

test('playbackStartSec: 2 s before the onset, clamped at 0, 0 when undetermined', () => {
    assert.equal(AudioEnd.START_LEAD_S, 2, 'the lead is 2 seconds');
    assert.equal(AudioEnd.playbackStartSec(7.5), 5.5, 'onset 7.5 starts at 5.5');
    assert.equal(AudioEnd.playbackStartSec(2), 0, 'an onset exactly at the lead starts at 0');
    assert.equal(AudioEnd.playbackStartSec(1.2), 0, 'an onset inside the lead clamps to 0');
    assert.equal(AudioEnd.playbackStartSec(0), 0, 'music at the file head starts at 0');
    assert.equal(AudioEnd.playbackStartSec(null), 0, 'no onset (all-quiet buffer) starts at 0, as before');
    assert.equal(AudioEnd.playbackStartSec(undefined), 0, 'a missing onset starts at 0');
    assert.equal(AudioEnd.playbackStartSec(NaN), 0, 'a junk onset starts at 0');
    assert.equal(AudioEnd.playbackStartSec(-3), 0, 'a negative onset starts at 0');
});

function fakeBuffer(channels) {
    return {
        numberOfChannels: channels.length,
        length: channels[0].length,
        sampleRate: SR,
        duration: channels[0].length / SR,
        getChannelData: (ch) => channels[ch]
    };
}
function fill(data, fromSec, toSec, amp) {
    const from = Math.floor(fromSec * SR), to = Math.floor(toSec * SR);
    for (let i = from; i < to && i < data.length; i++) data[i] = amp || 0.5;
    return data;
}

test('the lead applies to the real detector: music at 5 s starts playback at 3 s', () => {
    const buf = fakeBuffer([fill(new Float32Array(30 * SR), 5, 30)]);
    const info = AudioEnd.computeAudioStart(buf);
    assert.ok(info, 'the detector finds the onset');
    assert.ok(Math.abs(info.audioStartSec - 5) < 0.001, 'onset at 5 s, got ' + info.audioStartSec);
    assert.equal(AudioEnd.playbackStartSec(info.audioStartSec), 3, 'playback starts 2 s before it');
});

test('an all-quiet buffer has no onset and the start falls back to 0', () => {
    const buf = fakeBuffer([new Float32Array(6 * SR)]);
    const info = AudioEnd.computeAudioStart(buf);
    assert.equal(info, null, 'undetermined, never a guess');
    assert.equal(AudioEnd.playbackStartSec(info && info.audioStartSec), 0);
});

// ------------------------------------------------------------ the drag mirror

test('dragAudioStartSec is the END drag math: same rates, same clamps', () => {
    assert.equal(Waveform.DRAG_MS_PER_PX, 10);
    assert.equal(Waveform.DRAG_FINE_MS_PER_PX, 1);
    assert.equal(Waveform.dragAudioStartSec(5, 100, 30, false), 6, '100 px right moves +1 s at 10 ms/px');
    assert.equal(Waveform.dragAudioStartSec(5, 100, 30, true), 5.1, 'Shift drags at 1 ms/px');
    assert.equal(Waveform.dragAudioStartSec(5, -10000, 30, false), 0, 'clamped at the head');
    assert.equal(Waveform.dragAudioStartSec(5, 10000, 30, false), 30, 'clamped at the duration');
    for (const [s, dx, dur, fine] of [[3.25, 37, 12, false], [0, -5, 12, true], [11.9, 400, 12, false]]) {
        assert.equal(Waveform.dragAudioStartSec(s, dx, dur, fine),
            Waveform.dragAudioEndSec(s, dx, dur, fine), 'identical to the end drag');
    }
    assert.equal(Waveform.audioStartMarkerX(5, 20, 800), Waveform.audioEndMarkerX(5, 20, 800),
        'the start marker bar uses the end marker geometry');
    assert.equal(Waveform.audioStartMarkerX(0, 20, 800), -1, 'a start at 0 draws no marker');
});

// ------------------------------------------------------------ record shapes

function loadSanitiseTrack() {
    const src = extractApp(/function sanitiseTrack\(rec\) \{[\s\S]*?\n\}/, 'sanitiseTrack');
    const sandbox = { clampSyncMs: (v) => Sync.clampOffsetMs(v) };
    vm.createContext(sandbox);
    vm.runInContext(src + '\nthis.__sanitiseTrack = sanitiseTrack;', sandbox);
    return sandbox.__sanitiseTrack;
}

test('sanitiseTrack: the start value and its manual mark survive the player serialize path', () => {
    const sanitiseTrack = loadSanitiseTrack();
    const manual = sanitiseTrack({ id: 'a', audioStartMs: 1200, audioStartManual: true });
    assert.equal(manual.audioStartMs, 1200, 'a manual start persists');
    assert.equal(manual.audioStartManual, true, 'the manual mark persists with it');
    const detected = sanitiseTrack({ id: 'a', audioStartMs: 3400 });
    assert.equal(detected.audioStartMs, 3400, 'a detected start persists');
    assert.equal(detected.audioStartManual, false, 'an unmarked value serializes as detected');
    const zero = sanitiseTrack({ id: 'a', audioStartMs: 0, audioStartManual: true });
    assert.equal(zero.audioStartMs, 0, 'zero is a real start value and persists');
    assert.equal(zero.audioStartManual, true);
    const stray = sanitiseTrack({ id: 'a', audioStartManual: true });
    assert.ok(!('audioStartMs' in stray) && !('audioStartManual' in stray),
        'a mark with no value is dropped, so it can never block a fresh detection');
    assert.ok(!('audioStartMs' in sanitiseTrack({ id: 'a', audioStartMs: -5 })),
        'a corrupt value is dropped rather than persisted');
    const stored = JSON.parse(JSON.stringify(sanitiseTrack({ id: 'a', audioStartMs: 1200, audioStartManual: true })));
    assert.equal(stored.audioStartMs, 1200, 'the pair survives a store/reload round trip');
    assert.equal(stored.audioStartManual, true);
});

function loadServerCleaner() {
    const start = SERVER_JS.indexOf('function cleanLibraryBackupRecord(t) {');
    assert.ok(start >= 0, 'cleanLibraryBackupRecord exists in server.js');
    const end = SERVER_JS.indexOf('\n}\n', start);
    assert.ok(end > start, 'the cleaner function ends');
    const src = SERVER_JS.slice(start, end + 3);
    const sandbox = {};
    vm.createContext(sandbox);
    vm.runInContext(src + '\nthis.__clean = cleanLibraryBackupRecord;', sandbox);
    return sandbox.__clean;
}

test('server cleaner: the start value and manual mark survive the server library file', () => {
    const clean = loadServerCleaner();
    const manual = clean({ id: 'a', audioStartMs: 1200, audioStartManual: true });
    assert.equal(manual.audioStartMs, 1200, 'a pushed manual start lands in the server file');
    assert.equal(manual.audioStartManual, true, 'the mark lands with it (the write-through keeps it)');
    assert.equal(clean({ id: 'a', audioStartMs: 0, audioStartManual: true }).audioStartMs, 0,
        'a zero start lands too');
    const stray = clean({ id: 'a', audioStartManual: true });
    assert.ok(!('audioStartMs' in stray) && !('audioStartManual' in stray),
        'a mark with no value is dropped server-side too');
    assert.ok(!('audioStartMs' in clean({ id: 'a' })), 'an unset track stays unset server-side');
});

// ------------------------------------------------------------ load resolution

function loadStartMachinery() {
    const pieces = [
        extractApp(/function trackStoredAudioStartSec\(track\) \{[\s\S]*?\n\}/, 'trackStoredAudioStartSec'),
        extractApp(/function persistDetectedAudioStart\(track, audioStartSec\) \{[\s\S]*?\n\}/, 'persistDetectedAudioStart'),
        extractApp(/function noteAudioStart\(holder, label\) \{[\s\S]*?\n\}/, 'noteAudioStart'),
        extractApp(/function trackStartPosition\(holder\) \{[\s\S]*?\n\}/, 'trackStartPosition')
    ];
    const track = { id: 't1', artist: 'A', title: 'One' };
    const calls = { db: [], push: [], dirty: 0, logs: [] };
    const sandbox = {
        console,
        AudioEndLib: AudioEnd,
        state: { libraryById: new Map([['t1', track]]), current: null, playing: false, position: 0 },
        DB: { putTrack: (rec) => { calls.db.push(rec); return Promise.resolve(); } },
        sanitiseTrack: (t) => Object.assign({}, t),
        pushTrackToServer: (t) => { calls.push.push(t); },
        markBackupDirty: () => { calls.dirty++; },
        loadLog: (a, b) => { calls.logs.push(a + ': ' + b); },
        fmtTime: (s) => '0:' + String(Math.floor(s)).padStart(2, '0')
    };
    vm.createContext(sandbox);
    vm.runInContext(pieces.join('\n') + '\nthis.__note = noteAudioStart; this.__pos = trackStartPosition;', sandbox);
    return { sandbox, track, calls };
}

test('load: a manual start is used as-is, with no detection and no overwrite', () => {
    const s = loadStartMachinery();
    s.track.audioStartMs = 1200;
    s.track.audioStartManual = true;
    // The buffer's detectable onset is 5 s: if a scan ran and
    // won, the holder would say 5, not the host's 1.2.
    const holder = { trackId: 't1', audioBuffer: fakeBuffer([fill(new Float32Array(30 * SR), 5, 30)]) };
    s.sandbox.__note(holder, 'A - One');
    assert.equal(holder.audioStartSec, 1.2, 'the manual value resolves onto the holder');
    assert.ok(s.calls.logs.some(l => l.includes('source=manual')), 'the log names the manual source');
    assert.equal(s.track.audioStartMs, 1200, 'the record is untouched');
    assert.equal(s.calls.db.length, 0, 'nothing is persisted over the manual value');
    assert.equal(s.sandbox.__pos(holder), 0, 'playback start is max(0, manual - 2 s): the lead applies to manual values too');
});

test('load: a stored detection is reused, and a fresh detection is saved unmarked', () => {
    const s = loadStartMachinery();
    s.track.audioStartMs = 2500;
    const holder = { trackId: 't1', audioBuffer: fakeBuffer([fill(new Float32Array(30 * SR), 5, 30)]) };
    s.sandbox.__note(holder, 'A - One');
    assert.equal(holder.audioStartSec, 2.5, 'the stored value resolves without a scan');
    assert.ok(s.calls.logs.some(l => l.includes('source=stored detection')));
    assert.equal(s.calls.db.length, 0, 'no re-save for a stored value');
    assert.equal(s.sandbox.__pos(holder), 0.5, 'playback starts 2 s before the stored onset');

    const fresh = loadStartMachinery();
    const holder2 = { trackId: 't1', audioBuffer: fakeBuffer([fill(new Float32Array(30 * SR), 5, 30)]) };
    fresh.sandbox.__note(holder2, 'A - One');
    assert.ok(Math.abs(holder2.audioStartSec - 5) < 0.001, 'a fresh load detects the onset');
    assert.equal(fresh.track.audioStartMs, 5000, 'the detection is saved onto the record');
    assert.equal(fresh.track.audioStartManual, false, 'a detection is saved unmarked');
    assert.equal(fresh.calls.db.length, 1, 'saved through IndexedDB');
    assert.equal(fresh.calls.push.length, 1, 'written through to the server library file');
    assert.equal(fresh.sandbox.__pos(holder2), 3, 'playback starts at onset - 2 s');
});

test('trackStartPosition: the lead over the resolved marker, 0 without one', () => {
    const s = loadStartMachinery();
    assert.equal(s.sandbox.__pos({ audioStartSec: 7.5 }), 5.5);
    assert.equal(s.sandbox.__pos({ audioStartSec: 1 }), 0, 'inside the lead clamps to 0');
    assert.equal(s.sandbox.__pos({ audioStartSec: 0 }), 0);
    assert.equal(s.sandbox.__pos({}), 0, 'no marker (undetermined onset) starts at 0, as before');
    assert.equal(s.sandbox.__pos(null), 0);
});

// ------------------------------------------------------------ the manual setter

function loadSetterMachinery() {
    const pieces = [
        extractApp(/function trackStoredAudioStartSec\(track\) \{[\s\S]*?\n\}/, 'trackStoredAudioStartSec'),
        extractApp(/function persistDetectedAudioStart\(track, audioStartSec\) \{[\s\S]*?\n\}/, 'persistDetectedAudioStart'),
        extractApp(/function noteAudioStart\(holder, label\) \{[\s\S]*?\n\}/, 'noteAudioStart'),
        extractApp(/function trackStartPosition\(holder\) \{[\s\S]*?\n\}/, 'trackStartPosition'),
        extractApp(/function applyAudioStartToCurrent\(track\) \{[\s\S]*?\n\}/, 'applyAudioStartToCurrent'),
        extractApp(/async function setManualAudioStart\(trackId, input\) \{[\s\S]*?\n\}/, 'setManualAudioStart'),
        extractApp(/async function clearManualAudioStart\(trackId\) \{[\s\S]*?\n\}/, 'clearManualAudioStart')
    ];
    const track = { id: 't1', artist: 'A', title: 'One', durationMs: 30000 };
    const holder = { trackId: 't1', artist: 'A', title: 'One',
        audioBuffer: fakeBuffer([fill(new Float32Array(30 * SR), 5, 30)]) };
    const calls = { db: [], push: [], dirty: 0, logs: [] };
    const sandbox = {
        console,
        AudioEndLib: AudioEnd,
        Waveform,
        state: { libraryById: new Map([['t1', track]]), current: holder, playing: false, position: 0 },
        DB: { putTrack: (rec) => { calls.db.push(rec); return Promise.resolve(); } },
        sanitiseTrack: (t) => Object.assign({}, t),
        pushTrackToServer: (t) => { calls.push.push(t); },
        markBackupDirty: () => { calls.dirty++; },
        loadLog: (a, b) => { calls.logs.push(a + ': ' + b); },
        fmtTime: (s) => '0:' + String(Math.floor(s)).padStart(2, '0'),
        knownTrackDuration: () => 30,
        drawWaveform: () => {}
    };
    vm.createContext(sandbox);
    vm.runInContext('var waveformDrawnSig = "";' + pieces.join('\n') +
        '\nthis.__set = setManualAudioStart; this.__clear = clearManualAudioStart; this.__note = noteAudioStart;',
        sandbox);
    return { sandbox, track, holder, calls };
}

test('the START drag commit: a manual value saves, is used on load, and detection never replaces it', async () => {
    const s = loadSetterMachinery();
    // The track loads once and detects 5 s.
    s.sandbox.__note(s.holder, 'A - One');
    assert.equal(s.track.audioStartMs, 5000);
    assert.equal(s.track.audioStartManual, false);
    s.sandbox.state.position = 3; // finishLoad stands the cued track at onset - 2 s
    // The host drags START back to 1.25 s (the quiet pickup
    // the detector missed) and releases: one commit.
    const ok = await s.sandbox.__set('t1', 1.25);
    assert.equal(ok, true);
    assert.equal(s.track.audioStartMs, 1250, 'the dragged value is saved on the record');
    assert.equal(s.track.audioStartManual, true, 'saved as a manual value');
    assert.equal(s.holder.audioStartSec, 1.25, 'the live holder re-resolves to the manual value');
    assert.equal(s.sandbox.state.position, 0, 'the cued track re-stands at max(0, 1.25 - 2 s)');
    // A later load (a fresh holder over the same record)
    // uses the manual value even though the buffer still
    // detects 5 s, and writes nothing over it.
    const writes = s.calls.db.length;
    const holder2 = { trackId: 't1', audioBuffer: fakeBuffer([fill(new Float32Array(30 * SR), 5, 30)]) };
    s.sandbox.__note(holder2, 'A - One');
    assert.equal(holder2.audioStartSec, 1.25, 'the manual value is used on load without re-detection');
    assert.equal(s.calls.db.length, writes, 'detection does not overwrite a manual value');
    // Zero is a real manual start (the music begins with
    // the file); past the duration is refused.
    assert.equal(await s.sandbox.__set('t1', 0), true);
    assert.equal(s.track.audioStartMs, 0);
    assert.equal(s.track.audioStartManual, true);
    assert.equal(await s.sandbox.__set('t1', 31), false, 'past the known duration is refused');
    assert.equal(s.track.audioStartMs, 0, 'a refused value changes nothing');
    // Double-click reset: the value and the mark come off,
    // and detection decides again. The track is still
    // loaded here, so the live holder re-detects on the
    // spot (the audio end's clear behaves the same way) and
    // the record immediately holds a fresh DETECTED value.
    assert.equal(await s.sandbox.__clear('t1'), true);
    assert.equal(s.track.audioStartManual, false, 'the manual mark is gone');
    assert.equal(s.track.audioStartMs, 5000, 'the loaded track re-detects on the spot, unmarked');
    const holder3 = { trackId: 't1', audioBuffer: fakeBuffer([fill(new Float32Array(30 * SR), 5, 30)]) };
    s.sandbox.__note(holder3, 'A - One');
    assert.ok(Math.abs(holder3.audioStartSec - 5) < 0.001, 'after a clear, detection decides again');
});

test('the START clear with the track not loaded removes value and mark outright', async () => {
    const s = loadSetterMachinery();
    assert.equal(await s.sandbox.__set('t1', 1.25), true);
    assert.equal(s.track.audioStartMs, 1250);
    s.sandbox.state.current = null; // the track leaves the stage
    assert.equal(await s.sandbox.__clear('t1'), true);
    assert.ok(!('audioStartMs' in s.track) && !('audioStartManual' in s.track),
        'clear removes value and mark, and nothing re-detects until the next load');
});

// ------------------------------------------------------------ re-import carry

test('re-import: the manual start and its mark carry onto the rebuilt record', () => {
    // The real merge lines from the LYRX import, run against
    // a previous record: the XML carries no audio-start
    // field, so without this carry a re-import would wipe
    // the value (and, worse, drop the manual mark while a
    // later full push erased it from the server file too).
    const src = extractApp(/const prevStartMs = Number\(prevAny\.audioStartMs\);[\s\S]*?\n            \}/,
        'the audio-start re-import carry');
    const sandbox = { prevAny: { audioStartMs: 1250, audioStartManual: true }, rec: {} };
    vm.createContext(sandbox);
    vm.runInContext(src, sandbox);
    assert.equal(sandbox.rec.audioStartMs, 1250, 'the value carries');
    assert.equal(sandbox.rec.audioStartManual, true, 'the manual mark carries with it');
    const sandbox2 = { prevAny: { audioStartMs: 5000 }, rec: {} };
    vm.createContext(sandbox2);
    vm.runInContext(src, sandbox2);
    assert.equal(sandbox2.rec.audioStartMs, 5000, 'a detected value carries');
    assert.equal(sandbox2.rec.audioStartManual, false, 'a detected value carries unmarked');
    const sandbox3 = { prevAny: {}, rec: {} };
    vm.createContext(sandbox3);
    vm.runInContext(src, sandbox3);
    assert.ok(!('audioStartMs' in sandbox3.rec), 'a track with no start stays without one');
});
