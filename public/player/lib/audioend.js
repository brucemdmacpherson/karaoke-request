// Trailing-silence (audio end) detection for the player.
// Pure JS, no dependencies. Works in the browser
// (window.KaraokeAudioEnd) and in Node (require), like the
// other player libs (waveform.js, sync.js, ...).
//
// Bruce (Dec 5, 2026): "My goal is to have the filler music
// start as soon as the track quiets, not before it ends."
// Karaoke files commonly carry seconds of digital silence
// after the music stops. The live analyser cutover (v3.9.29)
// only notices that silence after it has been sustained for
// 2.5 s and only inside the final 20 s of the file. This lib
// instead PRECOMPUTES the moment the audible audio ends, from
// the AudioBuffer the player already decoded at load time, so
// playback can hand over to the filler at the onset of the
// trailing silence itself, however long the tail is.
//
// Method: the buffer is scanned in 50 ms windows from the
// END backwards. A window counts as audible when its peak
// (max absolute sample across every channel) exceeds
// -50 dBFS (a linear peak of about 0.00316). The audio end is
// the last sample above that threshold inside the last
// audible window. Only a silence that runs unbroken from that
// point to the end of the buffer counts: a quiet passage in
// the middle of a track is followed by audible windows again,
// so it can never produce an early end. A slowly fading track
// crosses the threshold at its fade, and that crossing IS the
// quiet point by design (below -50 dBFS is not audible in a
// room). A track with sound right up to the end reports
// audioEnd == duration and a zero tail (a no-op downstream).
// A buffer with no audible window at all (pure silence), or
// one whose samples cannot be read (a test double without
// channel data), reports null: undetermined, never a guess.
//
// The HEAD mirror (Dec 7, 2026, the stall-log enrichment):
// computeAudioStart scans the same buffer from the START,
// with the same -50 dBFS threshold and the same 50 ms
// windows, for the first SUSTAINED sound: the moment the
// music actually begins after the track's intentional
// silent header (the title-card stretch, where the lyrics
// display is already up but nothing sounds yet). "Sustained"
// is what separates the music from a lone click or pop in
// the header: a candidate window only counts when another
// audible window starts within SUSTAIN_MS of it, or when it
// sits inside the buffer's final SUSTAIN_MS (a track that
// is all header until one last hit). The marker is refined
// to the first sample above the threshold inside the
// candidate window, exactly as the end refines to the last.
//
// The marker's second job (Dec 14, 2026): playbackStartSec
// turns it into the position a loaded track starts from,
// START_LEAD_S before the onset, so a track's silent header
// is skipped over rather than played out in the room. Bruce:
// "detect the beginning of the audio and set the start point
// to 2 seconds before audio starts."
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeAudioEnd = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    var THRESHOLD_DB = -50;
    var THRESHOLD = Math.pow(10, THRESHOLD_DB / 20); // ~0.003162 peak
    var WINDOW_MS = 50;
    // The onset transition only replaces the natural ending
    // when the silent tail is at least this long; a shorter
    // tail is just the track's last breath and plays out.
    var MIN_TAIL_S = 1.0;
    // The onset fires this long BEFORE the audio end (Bruce,
    // Dec 5 2026, correcting the first live run): the filler
    // fade-up takes time to become audible (a Spotify start
    // measured ~5.7 s cold), so the transition starts ahead
    // of the silence point and the fade lands on the quiet
    // instead of trailing it. It started at one second in
    // v3.9.59; Bruce's live test of that build was "a lot
    // better", and he fine-tuned the lead to two seconds the
    // same day. The minimum-tail rule above still applies to
    // the tail itself.
    var FIRE_LEAD_S = 2.0;
    // The filler PRE-LOAD lead (Bruce's addition, same day):
    // this long before the audio end, the next filler is
    // staged silently (local file decoded; Spotify connected,
    // transferred, and its track list resolved) so the fire
    // at the onset is just the play call. A track whose whole
    // audible length is under this has no room to stage and
    // skips the pre-load.
    var PRELOAD_LEAD_S = 10.0;
    // The playback start lead (Bruce, Dec 14, 2026): a loaded
    // track starts this long BEFORE its detected audio start,
    // so the file's silent header does not play out in full
    // before the music, while the music itself still begins
    // on its own moment of the track timeline (the start is
    // an ordinary offset into that timeline, exactly a seek,
    // so lyric and CDG sync do not shift). A start that would
    // land before 0 clamps to 0.
    var START_LEAD_S = 2.0;
    // Head detection only (computeAudioStart): a candidate
    // first window is the music start only when the sound is
    // sustained, meaning another audible window starts within
    // this span of it. A shorter blip alone in the header (a
    // click, a pop) is not the music starting.
    var SUSTAIN_MS = 250;

    // Channel data from a real AudioBuffer (getChannelData) or
    // from a plain test double ({ channelData: [...] } or
    // { channels: [...] }). Mirrors lib/waveform.js.
    function channelData(buffer, ch) {
        if (!buffer) return null;
        if (typeof buffer.getChannelData === 'function') {
            try { return buffer.getChannelData(ch); } catch (e) { return null; }
        }
        var sets = buffer.channelData || buffer.channels || null;
        return sets ? (sets[ch] || null) : null;
    }

    function channelCount(buffer) {
        if (!buffer) return 0;
        if (typeof buffer.numberOfChannels === 'number') return buffer.numberOfChannels;
        var sets = buffer.channelData || buffer.channels || null;
        return sets ? sets.length : 0;
    }

    function sampleLength(buffer) {
        if (!buffer) return 0;
        if (typeof buffer.length === 'number') return buffer.length;
        var d = channelData(buffer, 0);
        return d ? d.length : 0;
    }

    function sampleRate(buffer) {
        var sr = buffer ? Number(buffer.sampleRate) : NaN;
        return isFinite(sr) && sr > 0 ? sr : 0;
    }

    // Peak (max absolute sample, every channel) over the
    // sample range [start, end).
    function peakInRange(buffer, chans, start, end) {
        var peak = 0;
        for (var ch = 0; ch < chans; ch++) {
            var data = channelData(buffer, ch);
            if (!data) continue;
            var stop = Math.min(end, data.length);
            for (var i = start; i < stop; i++) {
                var v = data[i];
                if (v < 0) v = -v;
                if (v > peak) peak = v;
            }
        }
        return peak;
    }

    // The audio end of a decoded buffer:
    //   { audioEndSec, durationSec, tailSec }
    // or null when it cannot be determined (no readable
    // samples, no sample rate, or no audible audio at all).
    function computeAudioEnd(buffer) {
        var sr = sampleRate(buffer);
        var len = sampleLength(buffer);
        var chans = channelCount(buffer);
        if (!sr || !len || !chans) return null;
        var durationSec = len / sr;
        if (typeof buffer.duration === 'number' && isFinite(buffer.duration) && buffer.duration > 0) {
            durationSec = buffer.duration;
        }
        var winSamples = Math.max(1, Math.round(sr * WINDOW_MS / 1000));
        var winCount = Math.ceil(len / winSamples);
        // Walk windows from the end until one is audible.
        for (var w = winCount - 1; w >= 0; w--) {
            var start = w * winSamples;
            var end = Math.min(len, start + winSamples);
            if (peakInRange(buffer, chans, start, end) <= THRESHOLD) continue;
            // The last audible window: refine to its last
            // sample above the threshold.
            var last = -1;
            for (var ch = 0; ch < chans; ch++) {
                var data = channelData(buffer, ch);
                if (!data) continue;
                for (var i = Math.min(end, data.length) - 1; i >= start; i--) {
                    var v = data[i];
                    if (v < 0) v = -v;
                    if (v > THRESHOLD) { if (i > last) last = i; break; }
                }
            }
            if (last < 0) last = end - 1; // unreachable in practice; stay safe
            var audioEndSec = (last + 1) / sr;
            return {
                audioEndSec: audioEndSec,
                durationSec: durationSec,
                tailSec: Math.max(0, durationSec - audioEndSec)
            };
        }
        return null; // no audible audio anywhere in the buffer
    }

    // The audio start of a decoded buffer:
    //   { audioStartSec, durationSec, headSec }
    // or null when it cannot be determined (no readable
    // samples, no sample rate, or no audible audio at all).
    // headSec is the length of the intentional silent header
    // before the music, the head's mirror of tailSec; it is
    // the same number as audioStartSec, named for its use.
    function computeAudioStart(buffer) {
        var sr = sampleRate(buffer);
        var len = sampleLength(buffer);
        var chans = channelCount(buffer);
        if (!sr || !len || !chans) return null;
        var durationSec = len / sr;
        if (typeof buffer.duration === 'number' && isFinite(buffer.duration) && buffer.duration > 0) {
            durationSec = buffer.duration;
        }
        var winSamples = Math.max(1, Math.round(sr * WINDOW_MS / 1000));
        var winCount = Math.ceil(len / winSamples);
        var sustainWins = Math.max(1, Math.round(SUSTAIN_MS / WINDOW_MS));
        // Window peaks are computed LAZILY, memoised in
        // `peaks`, and the walk below stops at the first
        // sustained audible window: the sustain test only ever
        // looks sustainWins windows ahead of a candidate, so
        // the samples past that point are never read. The
        // first version peaked EVERY window up front, a full
        // pass over every sample of every channel (~18M
        // samples for a stereo 3.5-minute track) even when
        // the music starts seconds in; measured at 115-200 ms
        // in Node for such a buffer, and it runs on the main
        // thread inside the prefetch warm build while another
        // song is playing (buildWarmCache calls noteAudioStart
        // right after its last pacing yield), which is the
        // ~300 ms long task the v3.9.71 stall log kept
        // pairing with Pokemon Theme's stutters. The lazy
        // walk returns exactly the same marker: peaks are the
        // same deterministic values, only computed on demand.
        // A buffer with no sustained sound still scans to the
        // end (every window is a candidate's lookahead at
        // most once, memoised), exactly as before.
        var peaks = new Array(winCount);
        function windowPeak(w) {
            if (peaks[w] === undefined) {
                peaks[w] = peakInRange(buffer, chans, w * winSamples, Math.min(len, (w + 1) * winSamples));
            }
            return peaks[w];
        }
        // Walk windows from the start until one is audible
        // AND sustained.
        for (var c = 0; c < winCount; c++) {
            if (windowPeak(c) <= THRESHOLD) continue;
            var sustained = (winCount - 1 - c) < sustainWins;
            for (var k = c + 1; !sustained && k < winCount && k - c <= sustainWins; k++) {
                if (windowPeak(k) > THRESHOLD) sustained = true;
            }
            if (!sustained) continue; // a lone blip in the header, not the music
            // The first sustained audible window: refine to
            // its first sample above the threshold.
            var start = c * winSamples;
            var end = Math.min(len, start + winSamples);
            var first = -1;
            for (var ch = 0; ch < chans; ch++) {
                var data = channelData(buffer, ch);
                if (!data) continue;
                for (var i = start; i < Math.min(end, data.length); i++) {
                    var v = data[i];
                    if (v < 0) v = -v;
                    if (v > THRESHOLD) { if (first < 0 || i < first) first = i; break; }
                }
            }
            if (first < 0) first = start; // unreachable in practice; stay safe
            var audioStartSec = first / sr;
            return {
                audioStartSec: audioStartSec,
                durationSec: durationSec,
                headSec: audioStartSec
            };
        }
        return null; // no audible audio anywhere in the buffer
    }

    // The position playback of a track starts from, given
    // its detected audio start (computeAudioStart's
    // audioStartSec): START_LEAD_S before the onset, clamped
    // to 0 when the onset sits inside the lead. An
    // undetermined onset (null, undefined, non-finite, or
    // negative input: an all-quiet buffer, unreadable
    // samples, a detection error) returns 0, which is the
    // start the player has always used.
    function playbackStartSec(audioStartSec) {
        var s = Number(audioStartSec);
        if (!isFinite(s) || s < 0) return 0;
        return Math.max(0, s - START_LEAD_S);
    }

    // Has playback reached the onset FIRE point (the audio
    // end minus FIRE_LEAD_S), and is the tail long enough for
    // the onset transition to replace the natural ending?
    // Pure predicate over the computeAudioEnd result; the
    // caller adds the live gates (playing, filler startable,
    // ...).
    function onsetReached(positionSec, info, minTailSec) {
        if (!info) return false;
        var min = (typeof minTailSec === 'number' && isFinite(minTailSec)) ? minTailSec : MIN_TAIL_S;
        if (!(info.tailSec >= min)) return false;
        var pos = Number(positionSec);
        if (!isFinite(pos)) return false;
        return pos >= info.audioEndSec - FIRE_LEAD_S;
    }

    return {
        THRESHOLD_DB: THRESHOLD_DB,
        THRESHOLD: THRESHOLD,
        WINDOW_MS: WINDOW_MS,
        MIN_TAIL_S: MIN_TAIL_S,
        FIRE_LEAD_S: FIRE_LEAD_S,
        PRELOAD_LEAD_S: PRELOAD_LEAD_S,
        START_LEAD_S: START_LEAD_S,
        SUSTAIN_MS: SUSTAIN_MS,
        computeAudioEnd: computeAudioEnd,
        computeAudioStart: computeAudioStart,
        playbackStartSec: playbackStartSec,
        onsetReached: onsetReached
    };
});
