// Per-track volume trim (Bruce, Dec 8, 2026): a third
// volume bar in the player, for the loaded track itself,
// saved on the track's record, because not all tracks are
// gained the same.
//
// Pre-fix behavior, traced before changing anything: there
// was NO per-track gain anywhere. Library records carry
// per-track BPM, key, sync offset, and audio end, but
// nothing volume-related (no trackVolume / trim field in
// the player, the server, or the record cleaners), and the
// karaoke gain stage was the overall volume times the fade,
// full stop. A quiet track could only be fixed by riding
// the overall volume for its whole performance, which then
// had to be put back for the next singer.
//
// The design (Bruce, 8:42 PM and 8:51 PM): the bar LOOKS
// like the other two (0..100, right end reads 100), but
// the mapping is doubled on the backend: the MIDDLE of the
// bar (position 50) is 100% gain (the track's normal
// level), the right end is 200%, the left end is silence.
// The trim is stored on the record as `trackVolume` (a gain
// multiplier 0..2; unity is the field's absence), persists
// through the player's sanitiseTrack and the server's
// cleanLibraryBackupRecord, writes through to the server
// library file like every per-track edit, carries across a
// LYRX re-import like the other manual per-track fields,
// and multiplies only the karaoke gain stage: effective
// gain = overall volume x track trim x fade. The filler
// paths never read it.
//
// Coverage: the pure mapping (lib/trackvolume.js, by
// require), the record normalisation on both serialize
// paths (the player's sanitiseTrack and the server's
// cleaner, extracted and run), the real slider wiring and
// save path in a sandbox (drag is live-only, release writes
// the record once through the real persist chain), the
// load-side restore (the bar paints the loaded track's trim
// and the gain stage applies it), and the filler isolation
// (the filler gain applies run with a trim live and must
// not see it).
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const PLAYER = path.join(ROOT, 'public', 'player');
const TrackVolume = require(path.join(PLAYER, 'lib', 'trackvolume.js'));
const Sync = require(path.join(PLAYER, 'lib', 'sync.js'));
const APP_JS = fs.readFileSync(path.join(PLAYER, 'app.js'), 'utf8');
const PLAYER_HTML = fs.readFileSync(path.join(PLAYER, 'index.html'), 'utf8');
const PLAYER_CSS = fs.readFileSync(path.join(PLAYER, 'style.css'), 'utf8');
const SERVER_JS = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');

function extractFrom(src, re, label) {
    const m = src.match(re);
    assert.ok(m, 'expected to find ' + label);
    return m[0];
}
const extractApp = (re, label) => extractFrom(APP_JS, re, label + ' in app.js');

// --- the pure mapping ---------------------------------------------------------

test('mapping: position 0/25/50/75/100 -> gain 0/50/100/150/200 percent', () => {
    assert.equal(TrackVolume.gainForPosition(0), 0, 'the left end is silence');
    assert.equal(TrackVolume.gainForPosition(25), 0.5);
    assert.equal(TrackVolume.gainForPosition(50), 1, 'the middle of the bar is unity (100% gain)');
    assert.equal(TrackVolume.gainForPosition(75), 1.5);
    assert.equal(TrackVolume.gainForPosition(100), 2, 'the right end is 200% gain');
    assert.equal(TrackVolume.UNITY_POSITION, 50);
    assert.equal(TrackVolume.UNITY_GAIN, 1);
});

test('mapping: positions and gains clamp, junk reads as unity', () => {
    assert.equal(TrackVolume.gainForPosition(-10), 0, 'a position below the bar clamps to silence');
    assert.equal(TrackVolume.gainForPosition(140), 2, 'a position past the bar clamps to 200%');
    assert.equal(TrackVolume.gainForPosition('abc'), 1, 'a junk position reads as the middle, not silence');
    assert.equal(TrackVolume.gainForPosition(undefined), 1);
    assert.equal(TrackVolume.positionForGain(0), 0);
    assert.equal(TrackVolume.positionForGain(0.5), 25);
    assert.equal(TrackVolume.positionForGain(1), 50, 'unity gain stands at the middle of the bar');
    assert.equal(TrackVolume.positionForGain(1.5), 75);
    assert.equal(TrackVolume.positionForGain(2), 100);
    assert.equal(TrackVolume.positionForGain(3), 100, 'an over-range stored gain clamps to the right end');
    assert.equal(TrackVolume.positionForGain(-1), 0);
    assert.equal(TrackVolume.positionForGain('x'), 50, 'a junk gain stands at unity');
});

test('gainOf: an unset track resolves to unity, a set one to its trim', () => {
    assert.equal(TrackVolume.gainOf(null), 1);
    assert.equal(TrackVolume.gainOf({}), 1, 'no field on the record is unity');
    assert.equal(TrackVolume.gainOf({ trackVolume: 1.4 }), 1.4);
    assert.equal(TrackVolume.gainOf({ trackVolume: 0 }), 0, 'a stored zero is a real trim (muted), not unset');
    assert.equal(TrackVolume.gainOf({ trackVolume: 9 }), 2, 'an out-of-range stored value clamps');
    assert.equal(TrackVolume.gainOf({ trackVolume: 'loud' }), 1, 'a corrupt stored value falls back to unity');
});

test('recordValueForGain: unity writes no field, everything else writes the gain', () => {
    assert.equal(TrackVolume.recordValueForGain(1), null, 'unity is carried as the field\'s absence');
    assert.equal(TrackVolume.recordValueForGain(1.004), null, 'a gain that rounds to unity writes no field');
    assert.equal(TrackVolume.recordValueForGain(1.4), 1.4);
    assert.equal(TrackVolume.recordValueForGain(0), 0, 'zero writes: the host muted this track on purpose');
    assert.equal(TrackVolume.recordValueForGain(2), 2);
    assert.equal(TrackVolume.recordValueForGain(2.7), 2, 'the written value clamps to the bar\'s range');
});

// --- the record shape on both serialize paths ---------------------------------

function loadSanitiseTrack() {
    const src = extractApp(/function sanitiseTrack\(rec\) \{[\s\S]*?\n\}/, 'sanitiseTrack');
    const sandbox = { clampSyncMs: (v) => Sync.clampOffsetMs(v) };
    vm.createContext(sandbox);
    vm.runInContext(src + '\nthis.__sanitiseTrack = sanitiseTrack;', sandbox);
    return sandbox.__sanitiseTrack;
}

test('sanitiseTrack: the trim survives the player serialize path, unity and junk do not', () => {
    const sanitiseTrack = loadSanitiseTrack();
    assert.equal(sanitiseTrack({ id: 'a', trackVolume: 1.4 }).trackVolume, 1.4, 'a saved trim persists');
    assert.equal(sanitiseTrack({ id: 'a', trackVolume: 0 }).trackVolume, 0, 'a mute trim persists');
    assert.equal(sanitiseTrack({ id: 'a', trackVolume: 2.5 }).trackVolume, 2, 'an out-of-range trim clamps on serialize');
    assert.equal(sanitiseTrack({ id: 'a', trackVolume: 1.237 }).trackVolume, 1.24, 'the stored shape is two decimals');
    assert.ok(!('trackVolume' in sanitiseTrack({ id: 'a', trackVolume: 1 })),
        'unity is dropped: the field\'s absence IS unity');
    assert.ok(!('trackVolume' in sanitiseTrack({ id: 'a' })), 'an unset track stays unset');
    assert.ok(!('trackVolume' in sanitiseTrack({ id: 'a', trackVolume: 'loud' })),
        'a corrupt value is dropped rather than persisted');
    // The JSON round trip the IndexedDB / backup stores make.
    const stored = JSON.parse(JSON.stringify(sanitiseTrack({ id: 'a', trackVolume: 0.6 })));
    assert.equal(stored.trackVolume, 0.6, 'the trim survives a store/reload round trip');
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

test('server cleaner: the trim survives the server library file, unity and junk do not', () => {
    const clean = loadServerCleaner();
    assert.equal(clean({ id: 'a', trackVolume: 1.4 }).trackVolume, 1.4,
        'a pushed trim lands in the server file (the write-through keeps it)');
    assert.equal(clean({ id: 'a', trackVolume: 0 }).trackVolume, 0, 'a mute trim lands too');
    assert.equal(clean({ id: 'a', trackVolume: 2.5 }).trackVolume, 2, 'the server clamps the same way');
    assert.ok(!('trackVolume' in clean({ id: 'a', trackVolume: 1 })),
        'a record pushed without a trim (unity) stays without one: a reset to the middle clears the server copy');
    assert.ok(!('trackVolume' in clean({ id: 'a' })), 'an unset track stays unset server-side');
    assert.ok(!('trackVolume' in clean({ id: 'a', trackVolume: 'loud' })), 'a corrupt value is dropped server-side');
});

// --- the save path: the real handlers and wiring ------------------------------
// Runs the real gain helpers, the real UI paint, the real
// input/persist handlers, and the real slider wiring against
// a stub stage: the drag must move the live gain only, and
// the release must write the trim onto the loaded track's
// record exactly once, through the real persist chain
// (IndexedDB write of the sanitised record, the server
// write-through, the backup dirty mark).

function makeStage() {
    const pieces = [
        extractApp(/const TrackVolumeLib = [^\n]*/, 'TrackVolumeLib'),
        extractApp(/function clampTrackVolumeGain\(v\) \{[\s\S]*?\n\}/, 'clampTrackVolumeGain'),
        extractApp(/function clampTrackVolumePosition\(pos\) \{[\s\S]*?\n\}/, 'clampTrackVolumePosition'),
        extractApp(/function trackVolumeGainOf\(track\) \{[\s\S]*?\n\}/, 'trackVolumeGainOf'),
        extractApp(/function trackVolumeGainForPosition\(pos\) \{[\s\S]*?\n\}/, 'trackVolumeGainForPosition'),
        extractApp(/function trackVolumePositionForGain\(gain\) \{[\s\S]*?\n\}/, 'trackVolumePositionForGain'),
        extractApp(/function currentTrackVolumeGain\(\) \{[\s\S]*?\n\}/, 'currentTrackVolumeGain'),
        extractApp(/function karaokeGainValue\(\) \{[\s\S]*?\n\}/, 'karaokeGainValue'),
        extractApp(/function applyGain\(\) \{[\s\S]*?\n\}/, 'applyGain'),
        extractApp(/function updateTrackVolumeUI\(\) \{[\s\S]*?\n\}/, 'updateTrackVolumeUI'),
        extractApp(/function onTrackVolumeInput\(\) \{[\s\S]*?\n\}/, 'onTrackVolumeInput'),
        extractApp(/async function persistTrackVolume\(\) \{[\s\S]*?\n\}/, 'persistTrackVolume'),
        extractApp(/function sanitiseTrack\(rec\) \{[\s\S]*?\n\}/, 'sanitiseTrack')
    ];
    const wStart = APP_JS.indexOf("$('trackVolumeSlider').addEventListener('input'");
    assert.ok(wStart >= 0, 'the track volume slider input wiring is registered');
    const wEnd = APP_JS.indexOf("\n", APP_JS.indexOf("$('trackVolumeSlider').addEventListener('change'", wStart));
    assert.ok(wEnd > wStart, 'the track volume slider change wiring is registered');
    pieces.push(APP_JS.slice(wStart, wEnd));

    const track = { id: 't1', artist: 'A', title: 'One' };
    const slider = { value: '50', disabled: false, handlers: {},
        addEventListener: function (type, fn) { this.handlers[type] = fn; } };
    const readout = { textContent: '' };
    const calls = { db: [], push: [], dirty: 0, logs: [] };
    const sandbox = {
        console,
        window: { KaraokeTrackVolume: TrackVolume },
        state: { volume: 0.5, current: null, libraryById: new Map([['t1', track]]) },
        fadeLevel: 1,
        gainNode: { gain: { value: 0 } },
        clampSyncMs: (v) => Sync.clampOffsetMs(v),
        $: (id) => (id === 'trackVolumeSlider' ? slider : (id === 'trackVolumeValue' ? readout : null)),
        DB: { putTrack: async (rec) => { calls.db.push(rec); } },
        pushTrackToServer: (t) => { calls.push.push(t); },
        markBackupDirty: () => { calls.dirty++; },
        loadLog: (a, b) => { calls.logs.push(a + ': ' + b); }
    };
    vm.createContext(sandbox);
    vm.runInContext(pieces.join('\n'), sandbox);
    // The wired change handler fires persistTrackVolume
    // without returning its promise; a release in the tests
    // fires it and then lets its async persist chain settle.
    const release = async () => {
        slider.handlers.change();
        await new Promise(r => setImmediate(r));
    };
    return { sandbox, track, slider, readout, calls, release };
}

test('load: the bar paints the loaded track\'s trim and the gain stage applies it', () => {
    const s = makeStage();
    s.track.trackVolume = 1.4;
    // The load path seeds the holder from the record (pinned
    // below); here the seeded holder is the stage.
    s.sandbox.state.current = { trackId: 't1', trackVolumeGain: s.sandbox.trackVolumeGainOf(s.track) };
    s.sandbox.updateTrackVolumeUI();
    assert.equal(s.slider.value, '70', 'a 140% trim stands at position 70 on the bar');
    assert.equal(s.readout.textContent, '70%', 'the readout shows the bar position');
    assert.equal(s.slider.disabled, false, 'the bar is live with a library track on stage');
    s.sandbox.applyGain();
    assert.equal(s.sandbox.gainNode.gain.value, 0.7,
        'effective gain = overall 50% x trim 140% x fade 1');
});

test('load: an untouched track stands at the middle and sounds exactly as before', () => {
    const s = makeStage();
    s.sandbox.state.current = { trackId: 't1', trackVolumeGain: s.sandbox.trackVolumeGainOf(s.track) };
    s.sandbox.updateTrackVolumeUI();
    assert.equal(s.slider.value, '50', 'no saved trim: the bar parks at the middle');
    assert.equal(s.sandbox.currentTrackVolumeGain(), 1, 'no saved trim resolves to unity');
    s.sandbox.applyGain();
    assert.equal(s.sandbox.gainNode.gain.value, 0.5,
        'the gain is the overall volume alone, as it was before the feature');
});

test('no track on stage: the bar parks disabled at the middle and a release writes nothing', async () => {
    const s = makeStage();
    s.sandbox.state.current = null;
    s.sandbox.updateTrackVolumeUI();
    assert.equal(s.slider.value, '50', 'nothing loaded: parked at the middle');
    assert.equal(s.slider.disabled, true, 'nothing loaded: the bar is disabled');
    s.slider.value = '80';
    await s.release();
    assert.equal(s.calls.db.length, 0, 'no IndexedDB write with nothing loaded');
    assert.equal(s.calls.push.length, 0, 'no server write-through with nothing loaded');
    assert.equal(s.calls.dirty, 0, 'no backup dirty mark with nothing loaded');
    assert.ok(!('trackVolume' in s.track), 'no record gained a trim');
});

test('drag is live-only; the release writes the trim onto the track\'s record once', async () => {
    const s = makeStage();
    s.sandbox.state.current = { trackId: 't1', trackVolumeGain: 1 };
    s.slider.value = '70';
    s.slider.handlers.input();
    assert.equal(s.sandbox.currentTrackVolumeGain(), 1.4, 'the drag moves the live trim');
    assert.equal(s.sandbox.gainNode.gain.value, 0.7, 'the playing track hears the drag at once');
    assert.equal(s.calls.db.length, 0, 'nothing persists during the drag');
    assert.equal(s.calls.push.length, 0, 'nothing writes through during the drag');
    assert.ok(!('trackVolume' in s.track), 'the record is untouched during the drag');
    await s.release();
    assert.equal(s.track.trackVolume, 1.4, 'the release lands the trim on the record');
    assert.equal(s.calls.db.length, 1, 'one IndexedDB write, of the sanitised record');
    assert.equal(s.calls.db[0].trackVolume, 1.4, 'the stored record carries the trim');
    assert.equal(s.calls.push.length, 1, 'one server write-through');
    assert.equal(s.calls.push[0], s.track, 'the write-through carries the track record');
    assert.equal(s.calls.dirty, 1, 'the record joins the backup dirty set');
});

test('release back at the middle clears the saved trim everywhere', async () => {
    const s = makeStage();
    s.track.trackVolume = 1.4;
    s.sandbox.state.current = { trackId: 't1', trackVolumeGain: 1.4 };
    s.slider.value = '50';
    s.slider.handlers.input();
    await s.release();
    assert.ok(!('trackVolume' in s.track), 'the middle removes the field from the record');
    assert.equal(s.calls.db.length, 1, 'the cleared shape is what persists');
    assert.ok(!('trackVolume' in s.calls.db[0]), 'the stored record carries no trim');
    assert.equal(s.calls.push.length, 1, 'the cleared shape writes through (the server replaces the record)');
    assert.equal(s.sandbox.currentTrackVolumeGain(), 1, 'the stage is back at unity');
});

test('a release whose drag started on another track writes nothing', async () => {
    const s = makeStage();
    const other = { id: 't2', artist: 'B', title: 'Two' };
    s.sandbox.state.libraryById.set('t2', other);
    s.sandbox.state.current = { trackId: 't1', trackVolumeGain: 1 };
    s.slider.value = '80';
    s.slider.handlers.input();
    // A load lands mid-drag: the stage now holds t2.
    s.sandbox.state.current = { trackId: 't2', trackVolumeGain: 1 };
    await s.release();
    assert.ok(!('trackVolume' in other), 'the released value did not land on the new track');
    assert.ok(!('trackVolume' in s.track), 'nor was the old track written after it left the stage');
    assert.equal(s.calls.db.length, 0, 'no write at all');
    assert.equal(s.calls.push.length, 0, 'no write-through at all');
});

// --- filler isolation -----------------------------------------------------------

test('filler paths never read the track trim', () => {
    const spotify = extractApp(/function applySpotifyVolume\(\) \{[\s\S]*?\n\}/, 'applySpotifyVolume');
    assert.ok(!spotify.includes('trackVolume'), 'the Spotify filler volume ignores the trim');
    const fillerGain = extractApp(/function applyFillerGain\(\) \{[\s\S]*?\n\}/, 'applyFillerGain');
    assert.ok(!fillerGain.includes('trackVolume'), 'the local filler deck gain ignores the trim');
    const karaoke = extractApp(/function karaokeGainValue\(\) \{[\s\S]*?\n\}/, 'karaokeGainValue');
    assert.ok(karaoke.includes('currentTrackVolumeGain()'),
        'the trim multiplies the karaoke gain stage, the one place it belongs');
});

test('the filler deck gain is unchanged while a trim is live', () => {
    const pieces = [
        extractApp(/function fillerVolumeLevel\(\) \{[\s\S]*?\n\}/, 'fillerVolumeLevel'),
        extractApp(/function applyFillerGain\(\) \{[\s\S]*?\n\}/, 'applyFillerGain')
    ];
    const sandbox = {
        console,
        state: { volume: 0.5, settings: { fillerVolume: 0.5 },
            current: { trackId: 't1', trackVolumeGain: 2 } },
        fillerGainNode: { gain: { value: 0 } },
        localFillerFadeLevel: 1
    };
    vm.createContext(sandbox);
    vm.runInContext(pieces.join('\n') + '\nthis.__apply = applyFillerGain;', sandbox);
    sandbox.__apply();
    assert.equal(sandbox.fillerGainNode.gain.value, 0.25,
        'filler gain = overall 50% x filler 50% x fade 1, with a 200% karaoke trim live and ignored');
});

// --- source pins ------------------------------------------------------------------

test('page: the third bar sits with the other volume bars, centered tick and all', () => {
    const tag = PLAYER_HTML.match(/<input type="range" id="trackVolumeSlider"[^>]*>/)[0];
    assert.ok(tag.includes('min="0"') && tag.includes('max="100"') && tag.includes('value="50"'),
        'the bar is a plain 0..100 slider starting at the middle: ' + tag);
    assert.ok(PLAYER_HTML.includes('class="center-tick"'), 'the center tick marks the no-change spot');
    assert.ok(PLAYER_HTML.includes('Saved on this track.'), 'the bar says where the value lives');
    assert.ok(PLAYER_HTML.indexOf('id="trackVolumeSlider"') > PLAYER_HTML.indexOf('id="fillerVolumeSliderPlayback"'),
        'the track bar sits beside (below) the filler bar in the playback controls');
    assert.ok(PLAYER_HTML.includes('<script src="lib/trackvolume.js"></script>'),
        'the mapping lib loads with the other player libs');
    assert.ok(PLAYER_CSS.includes('.center-tick'), 'the tick is styled');
    assert.ok(/left: 50%/.test(PLAYER_CSS), 'the tick sits at the bar\'s midpoint');
});

test('wiring: load seeds the holder, finish paints the bar and lands the gain', () => {
    assert.ok(APP_JS.includes('trackVolumeGain: trackVolumeGainOf(track),'),
        'the load path seeds the holder\'s trim from the record, beside the sync offset seed');
    const finish = APP_JS.slice(APP_JS.indexOf('function finishLoad'), APP_JS.indexOf('function finishLoad') + 6000);
    assert.ok(finish.includes('updateTrackVolumeUI();'), 'finishLoad paints the bar for the loaded track');
    assert.ok(finish.includes('applyGain();'), 'finishLoad lands the trim on the gain stage');
    assert.ok(APP_JS.includes("if (recVal === null) delete track.trackVolume;"),
        'the persist path removes the field at unity');
});

test('re-import: the saved trim carries across a LYRX re-import', () => {
    const carry = APP_JS.indexOf('const prevVol = Number(prevAny.trackVolume);');
    assert.ok(carry > 0, 'the import merge reads the previous record\'s trim');
    assert.ok(APP_JS.indexOf('rec.trackVolume = prevVolRounded;') > carry,
        'a real trim is carried onto the rebuilt record');
    const importBlock = APP_JS.slice(APP_JS.indexOf('const prev = edited.get(rec.id);'), APP_JS.indexOf('tracks.push(rec);', carry));
    assert.ok(importBlock.includes('rec.trackVolume = prevVolRounded;'),
        'the carry is inside the per-record import merge, before the record joins the new library');
});
