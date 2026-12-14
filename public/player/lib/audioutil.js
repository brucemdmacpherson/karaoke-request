// Audio-buffer access: the one definition of how the player
// libs read a decoded buffer (Dec 14, 2026 consolidation,
// Phase 2). Pure JS, no dependencies. Works in the browser
// (window.KaraokeAudioUtil) and in Node (require).
//
// waveform.js, analysis.js and audioend.js each carried a
// verbatim copy of these four functions (the AudioBuffer-or-
// test-double contract), so a buffer-handling change had to
// be made three times. They now all read through here:
//
//   channelData(buffer, ch)  the channel's samples, from a
//                            real AudioBuffer (getChannelData)
//                            or a plain test double
//                            ({ channelData: [...] } or
//                            { channels: [...] }); null when
//                            unavailable.
//   channelCount(buffer)     numberOfChannels, or the test
//                            double's channel array length.
//   sampleLength(buffer)     buffer.length, or the first
//                            channel's length for a double.
//   sampleRate(buffer)       a positive finite sampleRate,
//                            else 0.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeAudioUtil = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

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

    return {
        channelData: channelData,
        channelCount: channelCount,
        sampleLength: sampleLength,
        sampleRate: sampleRate
    };
});
