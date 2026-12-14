// A karaoke track NEVER starts without the host pressing
// Play (v3.9.101, Bruce live on turnitupent.us, Dec 10,
// 2026): he caught the player autoplaying the next singer
// with Auto start OFF. The song-end advance in onTrackEnded
// skipped the filler branch (Auto start off) and fell through
// to loadTrack(next, true): autoplay. The same advance served
// the Auto-start-on + no-filler fallback, and two more
// automatic paths did the same (the filler-track-end advance
// and the Spotify watcher handing the stage to a waiting
// singer). All automatic flows now load the next singer CUED
// AND PAUSED (autoplay false): stage set, state.current set,
// not playing, nothing sounding until Play. Host gestures
// keep autoplay: the Play button, a queue row's Play,
// dashboard next/resume (pinned by their own tests and by the
// resumePlayback case below).
//
// The real onTrackEnded / finishLoad / resumePlayback are
// extracted from app.js and run in a vm with stubbed
// transport (the tests/filler-no-advance.test.js pattern);
// the load spies record the autoplay flag, so "cued, not
// started" is directly observable.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP_JS = fs.readFileSync(path.join(__dirname, '..', 'public', 'player', 'app.js'), 'utf8');

function extractFunction(src, name, isAsync, args) {
    const re = new RegExp((isAsync ? 'async function ' : 'function ') + name + '\\(' + (args || '') + '\\) \\{[\\s\\S]*?\\n\\}');
    const m = src.match(re);
    assert.ok(m, 'expected to find ' + name + ' in app.js');
    return m[0];
}

// --- onTrackEnded engine ---------------------------------------------------

function makeEndEngine(opts) {
    const o = Object.assign({
        fillerResults: [true],
        spotifyTokens: { accessToken: 'x' },
        fillerHandle: null,
        autoMusic: true,
        fillerMode: true,
        finishedQueueId: 'q1',
        waitingSinger: true
    }, opts || {});
    const calls = { fillerStarts: 0, loadTrack: [], loadNowPlaying: [] };
    const els = {};
    const el = (id) => els[id] || (els[id] = { textContent: '', style: {} });
    const nextItem = { queueId: 'q2', singer: 'Next Singer', artist: 'A', title: 'T', paused: false };
    const sandbox = {
        console,
        CROSSFADE_MS: 6000,
        trackEnding: false,
        fillerHandle: o.fillerHandle,
        state: {
            filler: o.fillerMode,
            fillerStatus: 'Filler could not start: test reason',
            spotifyTokens: o.spotifyTokens,
            settings: { autoMusic: o.autoMusic, fillerSource: 'spotify' },
            current: { item: { queueId: o.finishedQueueId }, kind: 'cdg', singer: 'Singer One' },
            queue: {
                state: {
                    queue: o.waitingSinger ? [nextItem] : [],
                    nowPlaying: 'q2',
                    currentRotation: 1
                },
                markSung: () => ({ sung: { queueId: o.finishedQueueId }, nowPlaying: 'q2', currentRotation: 1 })
            }
        },
        $: el,
        fillerLog: () => {},
        setNowSubLine: () => {},
        prepareWaveform: () => {},
        updateProgress: () => {},
        updateSyncUI: () => {},
        fillerKindForLog: () => 'spotify',
        fillerSourceForLog: () => 'test',
        stopPlayback: () => {},
        saveSetting: async () => {},
        saveQueueSession: () => {},
        refreshQueue: () => {},
        broadcastState: () => {},
        broadcastQueue: () => {},
        startFillerTrack: async () => {
            calls.fillerStarts++;
            return o.fillerResults[Math.min(calls.fillerStarts - 1, o.fillerResults.length - 1)];
        },
        loadTrack: async (item, autoplay) => { calls.loadTrack.push({ queueId: item.queueId, autoplay }); return true; },
        loadNowPlaying: async (autoplay) => { calls.loadNowPlaying.push({ autoplay }); return true; }
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    const src = [
        'let fillerStopping = false;',
        extractFunction(APP_JS, 'autoMusicOn', false),
        extractFunction(APP_JS, 'fillerConfigured', false),
        extractFunction(APP_JS, 'updateFillerToggleBtn', false),
        extractFunction(APP_JS, 'armFillerMode', true),
        extractFunction(APP_JS, 'onTrackEnded', true),
        'this.__end = onTrackEnded;'
    ].join('\n');
    vm.runInContext(src, sandbox);
    return { end: () => vm.runInContext('__end()', sandbox), calls, els, sandbox };
}

test('song ends with Auto start OFF: the next singer is cued PAUSED, never started', async () => {
    const e = makeEndEngine({ autoMusic: false });
    await e.end();
    assert.strictEqual(e.calls.fillerStarts, 0, 'no filler attempt with Auto start off');
    assert.deepStrictEqual(e.calls.loadTrack, [{ queueId: 'q2', autoplay: false }],
        'the advance loads the next singer with autoplay false (cued, stage set, silent)');
    assert.deepStrictEqual(e.calls.loadNowPlaying, [], 'loadNowPlaying must not run on this path');
});

test('song ends with Auto start ON and no filler configured: the next singer is cued PAUSED', async () => {
    const e = makeEndEngine({ autoMusic: true, fillerMode: false, spotifyTokens: null, fillerHandle: null });
    await e.end();
    assert.deepStrictEqual(e.calls.loadTrack, [{ queueId: 'q2', autoplay: false }],
        'the no-filler fallback cues the next singer instead of playing it');
});

test('song ends with Auto start ON and filler configured: the filler takes the gap, no singer loads at all', async () => {
    const e = makeEndEngine({ autoMusic: true, fillerResults: [true] });
    await e.end();
    assert.strictEqual(e.calls.fillerStarts, 1, 'the filler started (the Auto start feature, unchanged)');
    assert.deepStrictEqual(e.calls.loadTrack, [], 'no karaoke track loads while the filler fills the gap');
    assert.deepStrictEqual(e.calls.loadNowPlaying, [], 'no karaoke track loads while the filler fills the gap');
});

test('a filler track ends with Auto start OFF: the waiting singer is cued PAUSED, not started', async () => {
    const e = makeEndEngine({ autoMusic: false, finishedQueueId: 'filler-abc' });
    await e.end();
    assert.deepStrictEqual(e.calls.loadNowPlaying, [{ autoplay: false }],
        'the filler-end advance cues the waiting singer with autoplay false');
    assert.deepStrictEqual(e.calls.loadTrack, [], 'loadNowPlaying owns this advance');
});

// --- finishLoad + resumePlayback: the cued state and the Play press --------

function makeStageEngine() {
    const calls = { startAt: [], loadNowPlaying: 0 };
    const sandbox = {
        console,
        PLAY_FADE_MS: 1000,
        trackEnding: false,
        stageStopped: false,
        silenceSinceMs: 0,
        silenceAudioHeard: false,
        silenceCurrentTrack: null,
        fillerStopReason: '',
        fillerStartGen: 0,
        state: {
            loadingQueueId: 'q2',
            current: null,
            playing: false,
            position: 0,
            duration: 0,
            pitch: 0,
            spotifyFillerPlaying: false,
            queue: { state: { queue: [], nowPlaying: 'q2', currentRotation: 1 } }
        },
        videoEl: { style: {}, pause: () => {}, removeAttribute: () => {}, load: () => {}, play: async () => {} },
        cdgCanvas: { style: {} },
        stopNode: () => {},
        revokeBlobUrlsKeepCurrent: () => {},
        updateTrackVolumeUI: () => {},
        applyGain: () => {},
        updateLyricsDisplay: () => {},
        updatePlayButton: () => {},
        broadcastSong: () => {},
        broadcastState: () => {},
        broadcastQueue: () => {},
        loadLog: () => {},
        recordKnownDuration: () => {},
        noteAudioEnd: () => {},
        noteAudioStart: () => {},
        checkAudioStartLyrics: () => {},
        // Dec 14, 2026: finishLoad stands the cued track at
        // its playback start point (onset - 2 s) and logs it;
        // this harness's tracks carry no onset, so the point
        // is 0 exactly as the stub returns.
        trackStartPosition: () => 0,
        logPlaybackStartPoint: () => {},
        setNowSubLine: () => {},
        prepareWaveform: () => {},
        updateProgress: () => {},
        updateSyncUI: () => {},
        decoder: { reset: () => {}, render: () => {} },
        cdgCtx: null,
        $: () => ({
            style: {}, textContent: '', className: '',
            classList: { toggle: () => {}, add: () => {}, remove: () => {} },
            appendChild: () => {}, setAttribute: () => {}
        }),
        document: {
            createElement: () => ({
                style: {}, textContent: '', className: '',
                classList: { toggle: () => {}, add: () => {}, remove: () => {} },
                appendChild: () => {}, setAttribute: () => {}
            }),
            createTextNode: (t) => ({ textContent: t })
        },
        maybePrefetchNext: () => {},
        maybeAnalyseTrack: () => {},
        isFillerCurrent: () => false,
        fadeOutFiller: async () => {},
        fillerLog: () => {},
        fillerPlayingKindForLog: () => 'none',
        preparePlayBuffer: async () => {},
        startAt: (pos) => { calls.startAt.push(pos); sandbox.state.playing = true; },
        loadNowPlaying: async () => { calls.loadNowPlaying++; return true; }
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    const src = [
        extractFunction(APP_JS, 'finishLoad', false, 'current, autoplay'),
        extractFunction(APP_JS, 'resumePlayback', true),
        'this.__finish = finishLoad; this.__resume = resumePlayback;'
    ].join('\n');
    vm.runInContext(src, sandbox);
    return { sandbox, calls };
}

test('a cued load sets the stage without sounding, and the host Play press starts that same track', async () => {
    const e = makeStageEngine();
    const cued = {
        kind: 'cdg', queueId: 'q2', singer: 'Next Singer', artist: 'A', title: 'T',
        item: { queueId: 'q2' }, audioBuffer: { duration: 187 }
    };
    const ok = e.sandbox.__finish(cued, false);
    assert.strictEqual(ok, true, 'the cued load lands');
    assert.strictEqual(e.sandbox.state.current, cued, 'state.current is the cued track (stage set)');
    assert.strictEqual(e.sandbox.state.playing, false, 'the cued track is NOT playing');
    assert.deepStrictEqual(e.calls.startAt, [], 'nothing sounded on the cued load');

    await e.sandbox.__resume();
    assert.deepStrictEqual(e.calls.startAt, [0], 'Play starts the cued track from its position');
    assert.strictEqual(e.sandbox.state.current, cued, 'Play started the SAME track that was cued');
    assert.strictEqual(e.sandbox.state.playing, true, 'the track is playing after Play');
    assert.strictEqual(e.calls.loadNowPlaying, 0, 'Play on a cued track must not load a different one');
});
