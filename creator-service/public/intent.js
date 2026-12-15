// What is the user trying to do? The Creator's one job-kind
// vocabulary (v0.8.18, Bruce, Dec 15, 2026). The New job flow
// used to open with a Mode 1 / Mode 2 dropdown, but the mode
// names describe the plumbing, not the job: rebranding an
// existing karaoke track from ONE YouTube video is a single
// source in plain English, yet it needed "Mode 2" for its
// lyric sync, while "Mode 1: single source" was the vocal
// separation pipeline. The chooser now asks the intent first
// and the internal mode follows from it:
//
//   rebrand  an already existing karaoke track with karaoke
//            lyrics: one source gives both the audio and the
//            synced on-screen lyrics (internally Mode 2 with
//            the same source for timing).
//   swap     karaoke lyrics from one source, audio from
//            another (internally Mode 2, two sources).
//   vocals   creating a karaoke track from a song with
//            vocals (internally Mode 1: separation, then
//            alignment of the user's own lyrics).
//
// A job stores its intent at creation; jobs created before
// v0.8.18 carry none, and intentOf derives theirs from the
// stored mode (and, for two-source jobs, the stored
// same-source flag), so no job record is migrated. This
// module is the one copy of the mapping: the landing page
// and the sync editor load it as window.KaraokeIntent, and
// the job store requires it to validate and file new jobs.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeIntent = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    var INTENTS = [
        {
            id: 'rebrand', mode: 2, timingChoice: 'same',
            label: 'Rebrand',
            heading: 'Rebrand an existing karaoke track',
            blurb: 'The track already exists as a karaoke video, with the lyrics on screen. One video gives you both the audio and the synced lyrics.'
        },
        {
            id: 'swap', mode: 2, timingChoice: 'diff',
            label: 'Audio swap',
            heading: 'Lyrics from one source, audio from another',
            blurb: 'One karaoke video\'s on-screen lyrics set the timing; the singing comes from a different source.'
        },
        {
            id: 'vocals', mode: 1, timingChoice: null,
            label: 'From a song with vocals',
            heading: 'Create a karaoke track from a song with vocals',
            blurb: 'Start from a regular song: the vocals are taken out, then your lyrics are lined up against what is left.'
        }
    ];

    function byId(id) {
        for (var i = 0; i < INTENTS.length; i++) {
            if (INTENTS[i].id === id) return INTENTS[i];
        }
        return null;
    }

    function isIntent(id) {
        return !!byId(id);
    }

    // The mode the pipelines run for an intent id (1 for an
    // unknown id, the historical default).
    function modeFor(id) {
        var intent = byId(id);
        return intent ? intent.mode : 1;
    }

    // The wizard Step 3 choice an intent opens with: 'same'
    // or 'diff' for the two-source intents, null for the
    // vocals pipeline (it has no timing source).
    function timingChoiceFor(id) {
        var intent = byId(id);
        return intent ? intent.timingChoice : null;
    }

    // A job's intent: the stored one wins. A job stored
    // before intents existed derives from its mode, and a
    // two-source job whose timing is linked to its audio is
    // a rebrand; one that has not linked (yet) reads as a
    // swap, the two-source default.
    function intentOf(job) {
        if (!job) return 'vocals';
        if (isIntent(job.intent)) return job.intent;
        if (job.mode === 2) {
            return (job.mode2 && job.mode2.sameSource) ? 'rebrand' : 'swap';
        }
        return 'vocals';
    }

    function labelOf(job) {
        return byId(intentOf(job)).label;
    }

    function headingOf(job) {
        return byId(intentOf(job)).heading;
    }

    return {
        INTENTS: INTENTS,
        byId: byId,
        isIntent: isIntent,
        modeFor: modeFor,
        timingChoiceFor: timingChoiceFor,
        intentOf: intentOf,
        labelOf: labelOf,
        headingOf: headingOf
    };
});
