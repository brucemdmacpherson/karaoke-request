// Output device selection for the karaoke track audio path.
// Pure logic, no DOM: works in the browser
// (window.KaraokeAudioDevice) and in Node (require), like
// lib/sync.js and lib/cdg.js.
//
// Bruce (Dec 8, 2026) runs show audio through a USB device
// because the machine's headphone jack risks line noise in a
// venue; every earlier test used the built-in output, so the
// USB path was first exercised live that night and showed two
// gaps: the device added output latency the fixed lyric-sync
// base did not cover, and a sample-rate fight colored the
// audio. The player settings therefore route the KARAOKE
// track path to a chosen output device (the filler keeps its
// own paths; the routing is the karaoke track's alone), build
// the context on that device so its sample rate is the
// device's own, and fold the device's reported latency into
// the lyric sync. This module holds the testable pieces:
// support detection, the latency read, and the device-list
// normalization the dropdown paints from.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeAudioDevice = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    // Can this context (or context prototype) be routed to a
    // chosen output device? Chrome exposes setSinkId on
    // AudioContext; browsers without it keep the system
    // default and the settings control disables.
    function sinkSelectionSupported(ctx) {
        return !!(ctx && typeof ctx.setSinkId === 'function');
    }

    // Can the page list output devices at all?
    function enumerationSupported(nav) {
        return !!(nav && nav.mediaDevices &&
            typeof nav.mediaDevices.enumerateDevices === 'function');
    }

    // The output latency the context reports for its current
    // device, in milliseconds. outputLatency is preferred: it
    // covers the whole output path including the sink's own
    // delay, which is exactly a USB box's extra lag. baseLatency
    // (the context's internal rendering latency) is the
    // fallback where outputLatency is not provided. Anything
    // missing, non-finite, or non-positive reads as 0, so the
    // lyric sync simply gets no device term.
    function deviceLatencyMs(ctx) {
        if (!ctx) return 0;
        var seconds = 0;
        if (typeof ctx.outputLatency === 'number' && isFinite(ctx.outputLatency) && ctx.outputLatency > 0) {
            seconds = ctx.outputLatency;
        } else if (typeof ctx.baseLatency === 'number' && isFinite(ctx.baseLatency) && ctx.baseLatency > 0) {
            seconds = ctx.baseLatency;
        }
        return Math.round(seconds * 1000);
    }

    // The dropdown's device list, from an enumerateDevices
    // result: audio outputs only, in the browser's order. The
    // browser's own default entry (deviceId 'default' or '')
    // is folded away: the dropdown carries its own "System
    // default" option with value ''. Labels are empty strings
    // until the page holds a media permission, so an unlabeled
    // device gets a positional name instead of a blank row.
    function outputDevices(list) {
        var out = [];
        var items = Array.isArray(list) ? list : [];
        var unnamed = 0;
        for (var i = 0; i < items.length; i++) {
            var d = items[i];
            if (!d || d.kind !== 'audiooutput') continue;
            var id = typeof d.deviceId === 'string' ? d.deviceId : '';
            if (id === '' || id === 'default') continue;
            var label = typeof d.label === 'string' ? d.label.trim() : '';
            if (!label) { unnamed++; label = 'Output ' + unnamed; }
            out.push({ deviceId: id, label: label });
        }
        return out;
    }

    return {
        sinkSelectionSupported: sinkSelectionSupported,
        enumerationSupported: enumerationSupported,
        deviceLatencyMs: deviceLatencyMs,
        outputDevices: outputDevices
    };
});
