// The Creator landing page polls the open job every 2 s and
// writes the server's stored values back into the form fields.
// Artist/title/lyrics and the Mode 2 source URLs only reach the
// server through explicit save actions, so a poll that writes
// back unconditionally (or guarded only by focus) wipes the
// owner's unsaved typing on the first poll after blur — Bruce
// hit exactly that live on Dec 9, 2026 ("artist and title fields
// blank out after leaving the field"). The fix tracks unsaved
// edits in a dirty set and routes every poll write-back through
// writeBack(), which skips focused and dirty fields. There is
// no DOM harness for this page, so this test pins the guard's
// presence in the shipped source, in the static style of
// tests/no-native-dialogs.test.js. Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const APP = fs.readFileSync(path.join(__dirname, '..', 'creator-service', 'public', 'app.js'), 'utf8');

test('the dirty-field guard exists and covers all five poll-written fields', () => {
    assert.ok(APP.includes('const dirtyFields = new Set();'), 'dirty set is declared');
    assert.ok(APP.includes('function writeBack(id, value)'), 'writeBack guard exists');
    for (const id of ['jobArtist', 'jobTitle', 'jobLyrics', 'm2AudioUrl', 'm2TimingUrl']) {
        assert.ok(APP.includes("'" + id + "'"), id + ' is named in the page source');
    }
    assert.ok(APP.includes("addEventListener('input'"), 'fields mark themselves dirty on input');
    assert.ok(APP.includes('if (dirtyFields.has(id))'), 'writeBack consults the dirty set');
    assert.ok(APP.includes('document.activeElement === el'), 'writeBack still skips the focused field');
});

test('refreshJob and renderMode2 write back only through the guard', () => {
    assert.ok(APP.includes("writeBack('jobArtist', job.artist);"), 'artist goes through writeBack');
    assert.ok(APP.includes("writeBack('jobTitle', job.title);"), 'title goes through writeBack');
    assert.ok(APP.includes("writeBack('jobLyrics', job.lyrics);"), 'lyrics go through writeBack');
    assert.ok(APP.includes("writeBack('m2AudioUrl', m2.audio.url);"), 'Mode 2 audio URL goes through writeBack');
    assert.ok(APP.includes("writeBack('m2TimingUrl', m2.timing.url);"), 'Mode 2 timing URL goes through writeBack');
    assert.ok(!APP.includes("$('jobArtist').value = job.artist"), 'no unguarded artist assignment remains');
    assert.ok(!APP.includes("$('jobTitle').value = job.title"), 'no unguarded title assignment remains');
    assert.ok(!APP.includes("$('jobLyrics').value = job.lyrics"), 'no unguarded lyrics assignment remains');
    assert.ok(!APP.includes("$('m2AudioUrl').value = m2.audio.url"), 'no unguarded Mode 2 audio URL assignment remains');
    assert.ok(!APP.includes("$('m2TimingUrl').value = m2.timing.url"), 'no unguarded Mode 2 timing URL assignment remains');
});

test('the extraction progress bar is wired to the stage progress', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'creator-service', 'public', 'index.html'), 'utf8');
    assert.ok(html.includes('id="jobProgress"'), 'progress container exists in the page');
    assert.ok(html.includes('id="jobProgressFill"'), 'progress fill exists in the page');
    assert.ok(html.includes('id="jobProgressText"'), 'progress label exists in the page');
    assert.ok(APP.includes("stage.running && stage.progress && stage.progress.total && (stage.name === 'extract' || stage.name === 'align')"), 'the bar shows for a running stage with progress (extract or align)');
    // Dec 14, 2026 consolidation: both bars on the page render
    // through the one renderProgress helper; the fill/label
    // writes live there, keyed by element prefix.
    assert.ok(APP.includes("renderProgress('job', !!prog, pct,"), 'the stage bar renders through the shared helper');
    assert.ok(APP.includes("$(prefix + 'ProgressFill').style.width = pct + '%'"), 'the helper sets the fill width from the percent');
    assert.ok(APP.includes("$(prefix + 'ProgressText').textContent = text"), 'the helper sets the label');
    assert.ok(APP.includes("'Reading the words on screen… ' + pct + '%'"), 'the extraction label speaks in percent (v0.8.13 wizard wording)');
    assert.ok(!APP.includes("'Extracting: frame '"), 'the frame-count wording is gone from the progress label');
    assert.ok(APP.includes("'Aligning: chunk ' + prog.done + ' of ' + prog.total"), 'the alignment label names its chunk unit');
});

test('save and fetch keep the dirty flags honest', () => {
    assert.ok(APP.includes("dirtyFields.delete('jobArtist');"), 'lyrics Save clears the artist flag');
    assert.ok(APP.includes("dirtyFields.delete('jobTitle');"), 'lyrics Save clears the title flag');
    assert.ok(APP.includes("dirtyFields.delete('jobLyrics');"), 'lyrics Save clears the lyrics flag');
    assert.ok(APP.includes("dirtyFields.add('jobLyrics');"), 'lyrics fetch marks its own fill dirty so the poll keeps it');
    assert.ok(APP.includes('dirtyFields.clear();'), 'opening/closing a job clears stale flags');
});
