// Browser permissions the player uses, as one list (Dec 9,
// 2026). Pure logic, no DOM: works in the browser
// (window.KaraokePermissions) and in Node (require), like
// lib/audiodevice.js.
//
// Bruce's directive (Dec 9, 2026): "we need to code all the
// permissions we're using to ask for permission." The audit
// behind this module, over the shipped player and dashboard
// code: the player leans on exactly four permission-gated
// capabilities.
//
//   1. Microphone (getUserMedia). The player never records;
//      the grant exists only because Chrome will not list
//      the machine's audio OUTPUT devices (enumerateDevices)
//      for a page that has not been allowed the microphone.
//      Live-verified Dec 9, 2026: without it the Output
//      device dropdown showed only "System default" on a
//      machine with eight outputs, Bruce's Realtek USB2.0
//      Audio among them. The mic is stopped the moment the
//      device list has been read.
//   2. Audio output selection (AudioContext.setSinkId).
//      Routes the karaoke track path to the chosen device;
//      see lib/audiodevice.js. No prompt of its own once a
//      device id exists; the gate is the enumeration above.
//   3. The karaoke folder (File System Access). The drive
//      folder handle the library and track reads run
//      through; picked once, retained, re-allowed through
//      the folder section's Reconnect flow.
//   4. The filler folder (File System Access). The same
//      shape for the local filler music folder.
//
// (The dashboard and setup pages also write to the clipboard
// on a button click; that is a one-shot, gesture-carried
// write with no grant state to show or manage, so it is not
// a row here.)
//
// This module holds the testable pieces: the panel's row
// model (what each permission is for, how a raw browser
// state reads to the host, and whether the page can still
// ask for it) and the exact unlock explanation the player
// shows before the browser's own microphone prompt.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokePermissions = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    // The in-page explanation shown BEFORE the browser's
    // microphone prompt when the host goes to pick an output
    // device. It has to say the two things that make the ask
    // make sense: the player never records, and the mic is
    // switched straight back off.
    var MIC_UNLOCK_EXPLANATION = 'Chrome only lists this machine\'s audio output devices for a page that is allowed to use the microphone. The player never records anything: it asks for the microphone, reads the device list, and switches the microphone straight back off. Without the permission, only System default can be shown.';

    // A raw browser permission state ('granted', 'prompt',
    // 'denied' from the Permissions API or a folder handle)
    // normalized to the panel's vocabulary. Anything the
    // browser answers that is not one of the three reads as
    // 'unknown' rather than being guessed at.
    function normalizeState(s) {
        return (s === 'granted' || s === 'prompt' || s === 'denied') ? s : 'unknown';
    }

    // How a state reads to the host, per permission kind:
    // a folder that was never picked is its own state
    // ('not-set'), not a denial.
    function stateLabel(state) {
        switch (state) {
            case 'granted': return 'Allowed';
            case 'prompt': return 'Not asked yet';
            case 'denied': return 'Blocked';
            case 'not-set': return 'Not picked yet';
            case 'unsupported': return 'Not available in this browser';
            default: return 'Not known yet';
        }
    }

    // The panel's rows, from the raw states the app
    // collected:
    //   input.microphone    Permissions API state, or
    //                       'unsupported' (no getUserMedia)
    //   input.output        'unsupported' when the browser
    //                       cannot route audio at all;
    //                       anything else means the routing
    //                       itself is available (it carries
    //                       no prompt of its own)
    //   input.karaokeFolder folder handle state, or
    //                       'not-set' (no folder picked)
    //   input.fillerFolder  same, for the filler folder
    // canAsk says whether pressing the row's button can
    // still change anything from the page: a blocked
    // microphone cannot be re-asked (the browser will not
    // show its prompt again; the host has to allow it in
    // the browser's site settings), and an allowed
    // permission needs no ask.
    function buildRows(input) {
        var inp = input || {};
        var mic = inp.microphone === 'unsupported' ? 'unsupported' : normalizeState(inp.microphone);
        var output = inp.output === 'unsupported' ? 'unsupported' : 'granted';
        var karaoke = inp.karaokeFolder === 'not-set' ? 'not-set' : normalizeState(inp.karaokeFolder);
        var filler = inp.fillerFolder === 'not-set' ? 'not-set' : normalizeState(inp.fillerFolder);
        return [
            {
                id: 'microphone',
                title: 'Microphone',
                purpose: 'Lets Chrome show the full list of audio output devices, with their names, in the Output device dropdown. The player never records: the microphone is switched off again as soon as the list is read.',
                state: mic,
                stateLabel: mic === 'granted' ? 'Allowed' : stateLabel(mic),
                canAsk: mic === 'prompt' || mic === 'unknown',
                askLabel: 'Allow'
            },
            {
                id: 'output',
                title: 'Audio output choice',
                purpose: 'Lets the player send karaoke tracks to the output device you pick, instead of following the system default. The filler music keeps its own output.',
                state: output,
                stateLabel: output === 'granted' ? 'Available in this browser' : stateLabel(output),
                canAsk: false,
                askLabel: ''
            },
            {
                id: 'karaoke-folder',
                title: 'Karaoke folder',
                purpose: 'Lets the player read your karaoke tracks and the LYRX database from the karaoke folder you picked.',
                state: karaoke,
                stateLabel: stateLabel(karaoke),
                canAsk: karaoke === 'prompt' || karaoke === 'not-set' || karaoke === 'unknown',
                askLabel: karaoke === 'not-set' ? 'Pick folder' : 'Reconnect'
            },
            {
                id: 'filler-folder',
                title: 'Filler folder',
                purpose: 'Lets the player read filler music from the filler folder you picked.',
                state: filler,
                stateLabel: stateLabel(filler),
                canAsk: filler === 'prompt' || filler === 'not-set' || filler === 'unknown',
                askLabel: filler === 'not-set' ? 'Pick folder' : 'Reconnect'
            }
        ];
    }

    return {
        MIC_UNLOCK_EXPLANATION: MIC_UNLOCK_EXPLANATION,
        normalizeState: normalizeState,
        stateLabel: stateLabel,
        buildRows: buildRows
    };
});
