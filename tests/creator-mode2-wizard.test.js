// The Creator's Mode 2 panel became a six-step wizard at
// Bruce's direction (Dec 14, 2026: the YouTube link / audio
// extraction / lyric OCR portion was "a bit confusing"; he
// approved the redesign proposal and its mockup, then added
// that Build package must be a real action in Step 6 and
// inside the Sync Editor too). There is no DOM harness for
// these pages, so this test pins the wizard's structure,
// labels and wiring in the shipped sources, in the static
// style of tests/creator-poll-writeback.test.js.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const PUB = path.join(__dirname, '..', 'creator-service', 'public');
const INDEX = fs.readFileSync(path.join(PUB, 'index.html'), 'utf8');
const APP = fs.readFileSync(path.join(PUB, 'app.js'), 'utf8');
const EDITOR_HTML = fs.readFileSync(path.join(PUB, 'editor.html'), 'utf8');
const EDITOR_JS = fs.readFileSync(path.join(PUB, 'editor.js'), 'utf8');
const PKGBUILD = fs.readFileSync(path.join(PUB, 'pkgbuild.js'), 'utf8');
const SERVER = fs.readFileSync(path.join(__dirname, '..', 'creator-service', 'server.js'), 'utf8');

test('the Mode 2 wizard is six numbered steps with the approved headings', () => {
    for (const n of [1, 2, 3, 4, 5, 6]) {
        assert.ok(INDEX.includes('id="m2Step' + n + '"'), 'step ' + n + ' card exists');
        assert.ok(INDEX.includes('id="m2Step' + n + 'State"'), 'step ' + n + ' carries a state label');
    }
    for (const heading of ['Name the song', 'Get the new audio', 'Where should the timing come from?', 'Add the lyrics', 'Read the timing', 'Check it and finish']) {
        assert.ok(INDEX.includes(heading), 'heading present: ' + heading);
    }
    assert.ok(!INDEX.includes('id="newJobMode"'), 'the mode dropdown is gone (the intent chooser replaced it, v0.8.18)');
    assert.ok(!INDEX.includes('id="mode2Panel"'), 'the old single Mode 2 panel is gone');
    assert.ok(!INDEX.includes('title cards land in a later step'), 'the stale footer line is gone');
});

test('the four identical buttons became four distinct ones', () => {
    for (const label of ['Get the audio', 'Use this file', 'Get the video', 'Save and continue', 'Save lyrics', 'Read the timing', 'Open the sync editor', 'Build package']) {
        assert.ok(INDEX.includes('>' + label + '<'), 'button present: ' + label);
    }
    assert.ok(INDEX.includes('id="m2AudioDownloadBtn">Get the audio</button>'), 'the Mode 2 audio button is not a bare Download any more');
    assert.ok(INDEX.includes('id="m2TimingDownloadBtn">Get the video</button>'), 'the Mode 2 timing button is not a bare Download any more');
    assert.ok(INDEX.includes('id="m2AudioUploadBtn">Use this file</button>'), 'the Mode 2 audio upload is not a bare Upload any more');
    assert.ok(INDEX.includes('id="m2TimingUploadBtn">Use this file</button>'), 'the Mode 2 timing upload is not a bare Upload any more');
    assert.ok(!INDEX.includes('Extract timing'), 'the extraction button speaks plainly now');
    assert.ok(!INDEX.includes('Same as the audio source (pure rebrand)'), 'the same-source checkbox is gone');
    assert.ok(INDEX.includes('id="m2ChoiceSame"') && INDEX.includes('id="m2ChoiceDiff"'), 'Step 3 is a two-card choice');
    assert.ok(INDEX.includes('Same video as the audio') && INDEX.includes('A different karaoke video'), 'the choice cards carry the plain labels');
    assert.ok(INDEX.includes('MOST COMMON'), 'the same-video choice is marked as the common path');
});

test('Mode 2 actions surface their errors in their step (they used to fail silently)', () => {
    assert.ok(APP.includes("setStepError('audio', 'That link did not download. Check the link and try again.', e.message)"), 'audio download errors surface');
    assert.ok(APP.includes("setStepError('timing', 'That link did not download. Check the link and try again.', e.message)"), 'timing download errors surface');
    assert.ok(APP.includes("setStepError('extract', 'Reading the timing did not start.', e.message)"), 'extract errors surface');
    assert.ok(APP.includes("setStepError(key, 'That file did not upload.', e.message)"), 'upload errors surface in the step');
    assert.ok(INDEX.includes('id="m2AudioError"') && INDEX.includes('id="m2TimingError"') && INDEX.includes('id="m2ExtractError"'), 'each fallible step has an error line');
});

test('step state is derived from the job: done summaries, staleness, checklist gating', () => {
    assert.ok(APP.includes('function slotSummary(slot)'), 'slot summaries come from the stored meta');
    assert.ok(APP.includes('meta.title'), 'the downloaded video title is what a finished slot shows');
    assert.ok(!APP.includes("slot.kind === 'url' ? 'YouTube link' : 'uploaded file'"), 'the server file name no longer headlines a slot');
    assert.ok(APP.includes('function extractionStale(job)'), 'a re-sourced job flags its read as stale');
    assert.ok(APP.includes("'Needs a re-run'"), 'the stale state is named on Step 5');
    assert.ok(APP.includes("$('m2ExtractBtn').disabled = missing.length > 0 || extractRunning"), 'Step 5 gates on its checklist');
    assert.ok(APP.includes("'audio and video in, waiting for lyrics'"), 'the jobs list speaks the steps');
    assert.ok(APP.includes("'timing read, ready to check'"), 'the jobs list names the extracted state plainly');
    assert.ok(APP.includes('lines timed from the screen.'), 'extraction results speak plainly');
    assert.ok(APP.includes('Lines that could not be read clearly'), 'the lines to check are named first-class');
    assert.ok(APP.includes('have no timing yet'), 'unmatched lines are stated plainly');
});

test('Build package is a real compile in Step 6 and in the Sync Editor, via the shared build', () => {
    assert.ok(INDEX.includes('id="m2BuildPkgBtn"'), 'Step 6 carries the Build package button');
    assert.ok(APP.includes('PkgBuild.buildPackage(currentJobId, api)'), 'Step 6 runs the shared build');
    assert.ok(EDITOR_HTML.includes('id="buildPkgBtn" class="green">Build package</button>'), 'the editor toolbar carries Build package');
    assert.ok(EDITOR_JS.includes('PkgBuild.buildPackage(jobId, api)'), 'the editor runs the shared build');
    assert.ok(EDITOR_JS.includes("await api('PUT', 'api/jobs/' + encodeURIComponent(jobId) + '/timings', { session });\n        // A changed package font saves before the build, so\n        // the build (which reads the saved card) bakes the\n        // font the preview is showing.\n        await saveFontIfDirty();\n        const pkg = await PkgBuild.buildPackage(jobId, api);"), 'the editor saves its session (and a changed package font, v0.8.31) before building');
    assert.ok(PKGBUILD.includes("'/package', { cdgBase64: btoa(bin) }"), 'the shared build posts the rendered CDG to the same package endpoint');
    assert.ok(PKGBUILD.includes("'/titlecard'") && PKGBUILD.includes("'/editor'"), 'the shared build renders from the saved card and saved timings');
    assert.ok(SERVER.includes("p === '/pkgbuild.js'"), 'the service serves the shared build script');
    assert.ok(INDEX.includes('<script src="pkgbuild.js"></script>') && EDITOR_HTML.includes('<script src="pkgbuild.js"></script>'), 'both pages load the shared build');
});
