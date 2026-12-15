// Karaoke Creator landing page logic: owner login, job list,
// bridge status. The creation flow grows into this page step by
// step (AI sync, sync editor, Mode 2, title card).
'use strict';

const $ = (id) => document.getElementById(id);

// api() is the shared helper (public/api.js, loaded before
// this script): one copy for all three Creator pages since
// the Dec 14, 2026 consolidation.

// The one in-page dialog for this page (public/confirm.js,
// loaded before this script): the Creator-side equivalent of
// the karaoke app's shared confirm module. Job Delete asks
// through it (Bruce's explicit yes, Dec 14, 2026).
const creatorDialog = window.KaraokeConfirm ? window.KaraokeConfirm.shared({ zIndex: 300 }) : null;

// One progress-bar renderer for this page's two bars (the
// shared stage bar, element prefix 'job', and the Mode 2
// Step 5 bar, prefix 'm2'): show or hide the wrap, set the
// fill width and the label. The callers compute the label,
// because the stages speak differently — alignment counts
// the aligner's chunks, extraction reports a percentage
// (plus elapsed time in Step 5). The two bars used to be
// rendered by two hand copies of this logic.
function progressPct(progress) {
    if (!progress || !progress.total) return 0;
    return Math.min(100, Math.round(100 * progress.done / progress.total));
}
function renderProgress(prefix, show, pct, text) {
    $(prefix + 'Progress').classList.toggle('hidden', !show);
    if (!show) return;
    $(prefix + 'ProgressFill').style.width = pct + '%';
    $(prefix + 'ProgressText').textContent = text;
}

function showLogin() {
    $('loginCard').classList.remove('hidden');
    $('appCard').classList.add('hidden');
}

function showApp() {
    $('loginCard').classList.add('hidden');
    $('appCard').classList.remove('hidden');
    loadJobs();
    loadBridge();
    loadTools();
}

let toolsPoll = null;
async function loadTools() {
    const report = await api('GET', 'api/tools');
    const list = $('toolsList');
    list.innerHTML = '';
    for (const tool of report.tools) {
        const row = document.createElement('div');
        row.className = 'job';
        const left = document.createElement('div');
        left.textContent = tool.label;
        const right = document.createElement('div');
        right.className = 'muted';
        right.textContent = tool.available ? '✓ available' : '✗ missing';
        row.appendChild(left);
        row.appendChild(right);
        list.appendChild(row);
    }
    $('toolsReqs').textContent = report.requirements.ok
        ? '· machine meets the minimums (' + report.system.ramGb.toFixed(1) + ' GB RAM, ' + report.system.cores + ' cores, ' + report.system.diskFreeGb.toFixed(0) + ' GB free)'
        : '· BELOW the minimum requirements: ' + report.requirements.unmet.join('; ');
    const manual = (report.plan.manual || []).concat(report.plan.blocked ? [] : []);
    $('toolsManual').innerHTML = '';
    for (const note of manual) {
        const div = document.createElement('div');
        div.textContent = note;
        $('toolsManual').appendChild(div);
    }
    const btn = $('toolsInstallBtn');
    if (report.plan.steps.length && report.requirements.ok && !report.plan.blocked) {
        btn.classList.remove('hidden');
        btn.textContent = 'Install missing tools (' + report.plan.steps.length + ' steps)';
    } else {
        btn.classList.add('hidden');
    }
}

async function pollInstall() {
    const { install } = await api('GET', 'api/tools/install');
    if (!install) { clearInterval(toolsPoll); toolsPoll = null; return; }
    const log = $('toolsLog');
    log.classList.remove('hidden');
    log.textContent = (install.log || []).join('\n') + (install.running ? '\n… running' : install.ok ? '\n✓ install finished' : '\n✗ ' + (install.error || 'install failed'));
    if (!install.running) {
        clearInterval(toolsPoll);
        toolsPoll = null;
        loadTools();
    }
}

$('toolsInstallBtn').onclick = async () => {
    try {
        const out = await api('POST', 'api/tools/install');
        if (out.manual && (!out.install)) {
            $('toolsManual').innerHTML = '';
            for (const note of out.manual) {
                const div = document.createElement('div');
                div.textContent = note;
                $('toolsManual').appendChild(div);
            }
            return;
        }
        if (!toolsPoll) toolsPoll = setInterval(pollInstall, 1500);
        pollInstall();
    } catch (e) {
        $('toolsManual').textContent = e.message;
    }
};

async function loadJobs() {
    const { jobs } = await api('GET', 'api/jobs');
    const list = $('jobList');
    if (!jobs.length) {
        list.innerHTML = '<div class="muted">No jobs yet. Start one with New job.</div>';
        return;
    }
    list.innerHTML = '';
    for (const job of jobs) {
        const row = document.createElement('div');
        row.className = 'job';
        const name = [job.artist, job.title].filter(Boolean).join(' - ') || '(untitled)';
        row.innerHTML = '<div><div></div><div class="muted"></div></div>';
        row.firstElementChild.firstElementChild.textContent = name;
        row.firstElementChild.lastElementChild.textContent =
            window.KaraokeIntent.labelOf(job) + ' · ' + (job.mode === 2 ? mode2ListStatus(job) : job.status) + ' · ' + new Date(job.createdAt).toLocaleString();
        const actions = document.createElement('div');
        actions.className = 'row';
        const open = document.createElement('button');
        open.textContent = 'Open';
        open.onclick = () => openJob(job.id);
        const edit = document.createElement('button');
        edit.className = 'secondary';
        edit.textContent = 'Sync editor';
        edit.onclick = () => { location.href = 'editor.html?job=' + encodeURIComponent(job.id); };
        actions.appendChild(edit);
        const card = document.createElement('button');
        card.className = 'secondary';
        card.textContent = 'Title card';
        card.onclick = () => { location.href = 'titlecard.html?job=' + encodeURIComponent(job.id); };
        actions.appendChild(card);
        const del = document.createElement('button');
        del.className = 'secondary';
        del.textContent = 'Delete';
        del.onclick = async () => {
            // Deleting a job asks first (Bruce's explicit yes,
            // Dec 14, 2026): the shared in-page dialog
            // (public/confirm.js), never a native popup.
            if (!creatorDialog) return;
            if (!(await creatorDialog.askConfirm('Delete "' + name + '"? This cannot be undone.'))) return;
            await api('DELETE', 'api/jobs/' + encodeURIComponent(job.id));
            if (currentJobId === job.id) closeJob();
            loadJobs();
        };
        actions.appendChild(open);
        actions.appendChild(del);
        row.appendChild(actions);
        list.appendChild(row);
    }
}

// --- Job detail (Mode 1 flow) --------------------------------
let currentJobId = null;
let jobPoll = null;

// Fields the 2s poll must never overwrite while they hold
// unsaved edits: they are only sent to the server by an
// explicit save action, so the fetched copy is stale until then.
const dirtyFields = new Set();
for (const id of ['jobArtist', 'jobTitle', 'jobLyrics', 'm2AudioUrl', 'm2TimingUrl']) {
    $(id).addEventListener('input', () => dirtyFields.add(id));
}
function writeBack(id, value) {
    const el = $(id);
    const v = value || '';
    if (document.activeElement === el) return;
    if (dirtyFields.has(id)) {
        if (el.value === v) dirtyFields.delete(id);
        return;
    }
    el.value = v;
}

function closeJob() {
    currentJobId = null;
    dirtyFields.clear();
    if (jobPoll) { clearInterval(jobPoll); jobPoll = null; }
    $('jobCard').classList.add('hidden');
}

async function openJob(id) {
    currentJobId = id;
    currentJob = null;
    m2TimingChoice = null;
    m2RedoSteps.clear();
    for (const k of Object.keys(m2StepErrors)) delete m2StepErrors[k];
    dirtyFields.clear();
    $('jobCard').classList.remove('hidden');
    await refreshJob();
    if (jobPoll) clearInterval(jobPoll);
    jobPoll = setInterval(refreshJob, 2000);
}

async function refreshJob() {
    if (!currentJobId) return;
    const { job } = await api('GET', 'api/jobs/' + encodeURIComponent(currentJobId));
    currentJob = job;
    $('jobHeading').textContent = 'Job · ' + window.KaraokeIntent.labelOf(job) + ' · ' + (job.mode === 2 ? mode2ListStatus(job) : job.status);
    writeBack('jobArtist', job.artist);
    writeBack('jobTitle', job.title);
    writeBack('jobLyrics', job.lyrics);
    const stage = job.stage || {};
    $('jobStage').textContent = stage.name
        ? 'Stage: ' + stage.name + (stage.running ? ' — running…' : stage.error ? ' — failed: ' + stage.error : ' — done')
        : '';
    const prog = (stage.running && stage.progress && stage.progress.total && (stage.name === 'extract' || stage.name === 'align')) ? stage.progress : null;
    const pct = progressPct(prog);
    // The label names the stage's own unit: alignment
    // counts the aligner's chunks (the runner aligns the
    // song chunk by chunk and reports each finished chunk —
    // see align_runner.py); extraction speaks in percent
    // (v0.8.13 — the frame count is an OCR sampling unit,
    // it stays in the stage log).
    renderProgress('job', !!prog, pct, prog
        ? (stage.name === 'align'
            ? 'Aligning: chunk ' + prog.done + ' of ' + prog.total + ' (' + pct + '%)'
            : 'Reading the words on screen… ' + pct + '%')
        : '');
    const log = $('jobLog');
    if (stage.log && stage.log.length) {
        log.classList.remove('hidden');
        log.textContent = stage.log.join('\n');
    } else {
        log.classList.add('hidden');
    }
    const audio = $('jobAudio');
    const kinds = ['source', 'instrumental', 'vocals'].filter(k => job.files && job.files[k]);
    const audioSig = job.id + ':' + kinds.join(',');
    if (audio.dataset.sig !== audioSig) {
        audio.dataset.sig = audioSig;
        audio.innerHTML = '';
        for (const kind of kinds) {
            const wrap = document.createElement('div');
            const label = document.createElement('div');
            label.className = 'muted';
            label.textContent = kind;
            const el = document.createElement('audio');
            el.controls = true;
            el.preload = 'none';
            el.src = 'api/jobs/' + encodeURIComponent(job.id) + '/file/' + kind;
            wrap.appendChild(label);
            wrap.appendChild(el);
            audio.appendChild(wrap);
        }
    }
    $('jobAlignNote').textContent = job.alignInfo
        ? 'Draft ready: ' + job.alignInfo.stamped + ' words stamped (' + job.alignInfo.approximate + ' approximate), aligned against ' + job.alignInfo.alignedAgainst + '. Correct it in the sync editor.'
        : '';
    $('jobEditorBtn').onclick = () => { location.href = 'editor.html?job=' + encodeURIComponent(job.id); };
    renderMode2(job);
}

// --- Job detail (Mode 2 wizard, v0.8.13) ---------------------
// The Mode 2 panel is six numbered steps (proposal:
// creator-mode2-ui-redesign-proposal.md; mockup approved by
// Bruce Dec 14, 2026). Every back-end call is the one the old
// panel made — mode2/source-url, mode2/upload,
// mode2/same-source, extract, the lyrics PUT — only the
// presentation changed. Step state is derived fresh from the
// job record on every poll: a step is done when its input
// exists on the job, working while its stage runs, and needs
// attention when its stage failed or (Step 5) when a source
// changed after the timing was read.
let currentJob = null;
let m2TimingChoice = null;   // 'same' | 'diff' once Bruce picks; null follows the job
const m2RedoSteps = new Set();
const m2StepErrors = {};     // step key -> { headline, raw }
const m2SummarySigs = {};    // step key -> last summary text rendered
let m2BuildBusy = false;

// The shared formatter (public/timefmt.js, the Creator-side
// equivalent of the player's lib/timefmt.js; Dec 14, 2026
// consolidation). This copy used to round where every other
// surface floors, so the same duration could read a second
// higher here; it now floors like the rest. The '' for a
// missing duration stays (callers render it as no duration).
function fmtDuration(sec) {
    if (!sec || !isFinite(sec)) return '';
    return window.KaraokeTimefmt.formatTime(sec);
}

function lyricLineCount(text) {
    return String(text || '').split('\n').filter(l => l.trim()).length;
}

// The jobs list and the job heading speak the steps, not the
// internal status string.
function mode2ListStatus(job) {
    if (job.package) return 'packaged';
    if (job.extractInfo) return 'timing read, ready to check';
    const m2 = job.mode2 || {};
    if (m2.audio && m2.timing) {
        return lyricLineCount(job.lyrics) > 0
            ? 'audio and video in, ready to read the timing'
            : 'audio and video in, waiting for lyrics';
    }
    if (m2.audio) return 'audio in, waiting for the timing video';
    return job.status === 'new' ? 'just started' : job.status;
}

// What a finished slot shows in its step summary: the video's
// own title and duration (stored in the slot's meta at
// download time), never the server file name.
function slotSummary(slot) {
    if (!slot) return '';
    const meta = slot.meta || {};
    if (slot.kind === 'url') {
        const dur = fmtDuration(meta.durationSec);
        return (meta.title ? '“' + meta.title + '”' : 'YouTube link') + (dur ? ' — ' + dur : '') + ' from YouTube';
    }
    return 'Uploaded file: ' + (slot.videoFile || slot.mp3 || '');
}

// A finished source stage that postdates the extraction means
// the timing on file was read from the previous source: flag
// Step 5 instead of letting it go stale silently.
function extractionStale(job) {
    const ex = job.extractInfo;
    if (!ex || !ex.at) return false;
    const st = job.stage || {};
    if (st.running || st.error || !st.finishedAt) return false;
    if (!['download-audio', 'upload-audio', 'download-timing', 'upload-timing'].includes(st.name)) return false;
    return st.finishedAt > ex.at;
}

function stageErrorFor(job, names) {
    const st = job.stage || {};
    if (st.running || !st.error || !names.includes(st.name)) return null;
    return st.error;
}

function renderStepError(el, err) {
    if (!err) { el.classList.add('hidden'); el.innerHTML = ''; return; }
    el.innerHTML = '';
    el.appendChild(document.createTextNode(err.headline));
    if (err.raw) {
        const span = document.createElement('span');
        span.className = 'raw';
        span.textContent = err.raw;
        el.appendChild(span);
    }
    el.classList.remove('hidden');
}

function setStepError(key, headline, raw) {
    m2StepErrors[key] = { headline, raw };
    if (currentJob) renderMode2(currentJob);
}

function fillSummary(el, key, text) {
    const sig = text;
    if (m2SummarySigs[key] !== sig) {
        m2SummarySigs[key] = sig;
        // The step's data changed under it: any open Redo
        // closes, the new summary is the current truth.
        m2RedoSteps.delete(key);
        el.innerHTML = '';
        const check = document.createElement('span');
        check.className = 'ok';
        check.textContent = '✓';
        el.appendChild(check);
        el.appendChild(document.createTextNode(text));
        el.appendChild(document.createTextNode(' '));
        const redo = document.createElement('button');
        redo.type = 'button';
        redo.className = 'linkbtn';
        redo.textContent = 'Redo';
        redo.onclick = () => { m2RedoSteps.add(key); if (currentJob) renderMode2(currentJob); };
        el.appendChild(redo);
    }
    el.classList.remove('hidden');
}

function renderExtractInfo(job, stale) {
    const info = $('m2ExtractInfo');
    info.innerHTML = '';
    const ex = job.extractInfo;
    if (!ex) return;
    const add = (text, cls) => {
        const d = document.createElement('div');
        if (cls) d.className = cls;
        d.textContent = text;
        info.appendChild(d);
    };
    if (stale) {
        const d = document.createElement('div');
        d.className = 'steperror';
        d.textContent = 'The audio or the timing video changed after this timing was read. Read the timing again so it matches the new source.';
        info.appendChild(d);
    }
    const unmatched = ex.unmatchedLines || [];
    const total = (ex.matched || 0) + unmatched.length;
    add(total ? ex.matched + ' of ' + total + ' lines timed from the screen.' : 'No lines were timed from the screen.');
    const swept = (ex.sweptLines || []).length;
    if (swept) add(swept + (swept === 1 ? ' line has' : ' lines have') + ' word-by-word highlighting.');
    if (ex.degradedLines && ex.degradedLines.length) {
        const head = document.createElement('div');
        head.style.marginTop = '6px';
        head.textContent = '⚠ Lines that could not be read clearly (check these first in the editor):';
        info.appendChild(head);
        for (const d of ex.degradedLines) {
            add('Line ' + (d.lineIndex + 1) + ': “' + d.text + '” — ' + d.reason, 'muted');
        }
    }
    if (ex.mismatches && ex.mismatches.length) {
        const head = document.createElement('div');
        head.style.marginTop = '6px';
        head.textContent = '⚠ Words that read differently from your lyrics (your lyrics were not changed — check whether the video sings different words):';
        info.appendChild(head);
        for (const mm of ex.mismatches) {
            const parts = [];
            for (const s of mm.substitutions || []) parts.push('the screen read “' + s.read + '” where your lyrics say “' + s.typed + '”');
            if (mm.missing && mm.missing.length) parts.push('never seen on screen: ' + mm.missing.map(w => '“' + w + '”').join(', '));
            if (mm.extra && mm.extra.length) parts.push('extra on screen: ' + mm.extra.map(w => '“' + w + '”').join(', '));
            add('Line ' + (mm.lineIndex + 1) + ': “' + mm.text + '” — ' + parts.join('; '), 'muted');
        }
    }
    if (unmatched.length) {
        add('Lines that never appeared on screen and have no timing yet: ' + unmatched.map(i => i + 1).join(', '), 'muted');
    }
    const off = ex.offset || {};
    if (off.measured) {
        const dir = (v) => v >= 0 ? 'behind' : 'ahead of';
        let text = 'The video\'s sound ran about ' + Math.abs(off.offsetFirst).toFixed(1) + ' seconds ' + dir(off.offsetFirst) + ' the new audio at the start and ' +
            Math.abs(off.offsetLast).toFixed(1) + ' seconds ' + dir(off.offsetLast) + ' it at the end, so the timings were shifted to match the new audio.';
        if (off.stretchApplied) text += ' The gap changed across the song, so the timings were stretched as well.';
        add(text, 'muted');
    } else if (off.note) {
        add(off.note + ' Check the start of the song in the editor.', 'muted');
    }
}

function showStep6Package(pkg) {
    $('m2PkgStatus').textContent = PkgBuild.describe(pkg);
    $('m2PkgStatus').dataset.sig = pkg.createdAt || '';
    const dl = $('m2PkgDownload');
    dl.classList.remove('hidden');
    dl.href = 'api/jobs/' + encodeURIComponent(currentJobId) + '/package.zip';
}

function renderMode2(job) {
    const isMode2 = job.mode === 2;
    $('jobCard').classList.toggle('mode2', isMode2);
    $('mode1PanelA').classList.toggle('hidden', isMode2);
    $('mode1PanelB').classList.toggle('hidden', isMode2);
    $('mode2PanelA').classList.toggle('hidden', !isMode2);
    $('mode2PanelB').classList.toggle('hidden', !isMode2);
    $('sharedFeedback').classList.toggle('hidden', isMode2);
    if (!isMode2) {
        // The step wrappers also wrap Mode 1's shared fields;
        // leave them plain and fully visible there.
        for (const id of ['m2Step1Body', 'm2Step4Body']) $(id).classList.remove('hidden');
        for (const id of ['m2Step1Summary', 'm2Step4Summary']) $(id).classList.add('hidden');
        return;
    }
    const m2 = job.mode2 || {};
    const stage = job.stage || {};
    if (m2.audio && m2.audio.url) writeBack('m2AudioUrl', m2.audio.url);
    if (m2.timing && m2.timing.url) writeBack('m2TimingUrl', m2.timing.url);
    const stale = extractionStale(job);
    const states = [];   // per step: { cls, label } — '' cls means "next step" candidate

    // --- Step 1: name the song
    const s1Done = !!(job.artist && job.title) && !dirtyFields.has('jobArtist') && !dirtyFields.has('jobTitle');
    if (s1Done) {
        fillSummary($('m2Step1Summary'), 1, job.artist + ' — ' + job.title);
        states[1] = { cls: 'done', label: 'Done' };
    } else {
        $('m2Step1Summary').classList.add('hidden');
        states[1] = { cls: '', label: 'Your turn' };
    }
    $('m2Step1Body').classList.toggle('hidden', s1Done && !m2RedoSteps.has(1));

    // --- Step 2: get the new audio
    const audioRunning = !!stage.running && (stage.name === 'download-audio' || stage.name === 'upload-audio');
    const audioStageErr = stageErrorFor(job, ['download-audio', 'upload-audio']);
    const s2Done = !!m2.audio;
    if (audioRunning) states[2] = { cls: 'current', label: 'Working…' };
    else if (m2StepErrors.audio || audioStageErr) states[2] = { cls: 'attention', label: 'Needs attention' };
    else if (s2Done) states[2] = { cls: 'done', label: 'Done' };
    else states[2] = { cls: '', label: 'Your turn' };
    if (s2Done) fillSummary($('m2Step2Summary'), 2, slotSummary(m2.audio));
    else $('m2Step2Summary').classList.add('hidden');
    $('m2Step2Body').classList.toggle('hidden', s2Done && !audioRunning && !m2RedoSteps.has(2));
    $('m2AudioWork').classList.toggle('hidden', !audioRunning);
    renderStepError($('m2AudioError'),
        m2StepErrors.audio || (audioStageErr ? { headline: 'Something went wrong getting the audio.', raw: audioStageErr } : null));
    const player = $('m2AudioPlayer');
    const playerSig = job.id + ':m2audio:' + (m2.audio ? (m2.audio.videoFile || m2.audio.mp3 || '') : '');
    if (player.dataset.sig !== playerSig) {
        player.dataset.sig = playerSig;
        player.innerHTML = '';
        if (m2.audio && job.files && job.files.source) {
            const el = document.createElement('audio');
            el.controls = true;
            el.preload = 'none';
            el.src = 'api/jobs/' + encodeURIComponent(job.id) + '/file/source';
            player.appendChild(el);
        }
    }

    // --- Step 3: where should the timing come from?
    const timingRunning = !!stage.running && (stage.name === 'download-timing' || stage.name === 'upload-timing');
    const timingStageErr = stageErrorFor(job, ['download-timing', 'upload-timing']);
    const s3Done = !!m2.timing;
    if (timingRunning) states[3] = { cls: 'current', label: 'Working…' };
    else if (m2StepErrors.timing || timingStageErr) states[3] = { cls: 'attention', label: 'Needs attention' };
    else if (s3Done) states[3] = { cls: 'done', label: 'Done' };
    else states[3] = { cls: '', label: 'Your turn' };
    if (s3Done) {
        fillSummary($('m2Step3Summary'), 3, m2.timing.linkedFromAudio || m2.sameSource
            ? 'Timing video: same as the new audio.'
            : 'Timing video: ' + slotSummary(m2.timing));
    } else {
        $('m2Step3Summary').classList.add('hidden');
    }
    $('m2Step3Body').classList.toggle('hidden', s3Done && !timingRunning && !m2RedoSteps.has(3));
    // The choice Bruce made in this session wins; until then a
    // job whose timing is already linked to its audio reads
    // 'same', and a fresh job opens on the choice its intent
    // preselected in the "What are you trying to do?" chooser
    // (rebrand: same video; audio swap: a different one).
    const choice = m2TimingChoice || (m2.sameSource ? 'same' : window.KaraokeIntent.timingChoiceFor(window.KaraokeIntent.intentOf(job)) || 'diff');
    $('m2ChoiceSame').classList.toggle('sel', choice === 'same');
    $('m2ChoiceDiff').classList.toggle('sel', choice === 'diff');
    $('m2SameActions').classList.toggle('hidden', choice !== 'same');
    $('m2TimingFields').classList.toggle('hidden', choice !== 'diff');
    $('m2TimingNote').classList.toggle('hidden', !(choice === 'diff' && m2.sameSource));
    $('m2TimingWork').classList.toggle('hidden', !timingRunning);
    renderStepError($('m2TimingError'),
        m2StepErrors.timing || (timingStageErr ? { headline: 'Something went wrong getting the video.', raw: timingStageErr } : null));

    // --- Step 4: add the lyrics
    const savedLines = lyricLineCount(job.lyrics);
    const s4Done = savedLines > 0 && !dirtyFields.has('jobLyrics');
    if (s4Done) {
        fillSummary($('m2Step4Summary'), 4, 'Lyrics saved: ' + savedLines + (savedLines === 1 ? ' line.' : ' lines.'));
        states[4] = { cls: 'done', label: 'Done' };
    } else {
        $('m2Step4Summary').classList.add('hidden');
        states[4] = { cls: '', label: 'Your turn' };
    }
    $('m2Step4Body').classList.toggle('hidden', s4Done && !m2RedoSteps.has(4));
    $('m2LyricsCount').textContent = lyricLineCount($('jobLyrics').value) + ' lines in the box';

    // --- Step 5: read the timing
    const ex = job.extractInfo;
    const extractRunning = !!stage.running && stage.name === 'extract';
    const extractStageErr = stageErrorFor(job, ['extract']);
    if (extractRunning) states[5] = { cls: 'current', label: 'Working…' };
    else if (m2StepErrors.extract || extractStageErr) states[5] = { cls: 'attention', label: 'Needs attention' };
    else if (stale) states[5] = { cls: 'attention', label: 'Needs a re-run' };
    else if (ex) states[5] = { cls: 'done', label: 'Done' };
    else states[5] = { cls: '', label: 'Your turn' };
    const missing = [];
    if (!m2.audio) missing.push(['New audio', 'm2Step2']);
    if (!m2.timing) missing.push(['Timing video', 'm2Step3']);
    if (!savedLines) missing.push(['Lyrics', 'm2Step4']);
    const checklist = $('m2Checklist');
    checklist.innerHTML = '';
    checklist.appendChild(document.createTextNode('Before it starts it checks: '));
    const have = [['New audio', !!m2.audio], ['Timing video', !!m2.timing], ['Lyrics', savedLines > 0]];
    have.forEach(([name, ok], i) => {
        if (i) checklist.appendChild(document.createTextNode(' · '));
        const span = document.createElement('span');
        span.className = ok ? 'ok' : 'miss';
        span.textContent = name + (ok ? ' ✓' : ' ✗');
        checklist.appendChild(span);
    });
    if (missing.length) {
        const note = document.createElement('div');
        note.className = 'miss';
        note.textContent = 'Missing: ' + missing.map(([name]) => name.toLowerCase()).join(', ') + '. The button stays off until all three are in.';
        checklist.appendChild(note);
    }
    $('m2ExtractBtn').disabled = missing.length > 0 || extractRunning;
    $('m2Step5Actions').classList.toggle('hidden', !!ex && !extractRunning && !extractStageErr && !stale && !m2RedoSteps.has(5));
    $('m2RerunRow').classList.toggle('hidden', !ex || extractRunning);
    const prog = (extractRunning && stage.progress && stage.progress.total) ? stage.progress : null;
    const pct = progressPct(prog);
    let progressText = '';
    if (extractRunning) {
        progressText = 'Reading the words on screen… ' + (prog ? pct + '%' : '');
        if (stage.startedAt) {
            const elapsed = Math.max(0, Math.floor((Date.now() - new Date(stage.startedAt).getTime()) / 1000));
            progressText += (prog ? ' · ' : '') + window.KaraokeTimefmt.formatTime(elapsed) + ' so far';
        }
    }
    renderProgress('m2', extractRunning, pct, progressText);
    renderStepError($('m2ExtractError'),
        m2StepErrors.extract || (extractStageErr ? { headline: 'Reading the timing failed.', raw: extractStageErr } : null));
    renderExtractInfo(job, stale);
    const logDetails = $('m2LogDetails');
    if (stage.log && stage.log.length) {
        logDetails.classList.remove('hidden');
        $('m2Log').textContent = stage.log.join('\n');
    } else {
        logDetails.classList.add('hidden');
    }

    // --- Step 6: check it and finish
    if (job.package) states[6] = { cls: 'done', label: 'Done' };
    else if (ex && !stale) states[6] = { cls: '', label: 'Your turn' };
    else states[6] = { cls: '', label: 'Not started' };
    $('m2EditorBtn').disabled = !ex;
    $('m2EditorBtn').onclick = () => { location.href = 'editor.html?job=' + encodeURIComponent(job.id); };
    $('m2TitleCardBtn').classList.toggle('hidden', !ex);
    $('m2TitleCardBtn').onclick = () => { location.href = 'titlecard.html?job=' + encodeURIComponent(job.id); };
    $('m2BuildPkgBtn').disabled = !ex || m2BuildBusy;
    if (job.package && !m2BuildBusy && $('m2PkgStatus').dataset.sig !== (job.package.createdAt || '')) {
        showStep6Package(job.package);
    }

    // The first step without a state of its own is the current
    // one; the rest are simply not started.
    let currentTaken = false;
    for (let n = 1; n <= 6; n++) {
        const st = states[n];
        if (!st.cls) {
            if (!currentTaken && st.label === 'Your turn') { st.cls = 'current'; currentTaken = true; }
            else if (st.label === 'Your turn') st.label = 'Not started';
        }
        setStepState($('m2Step' + n), $('m2Step' + n + 'State'), st.cls, st.label);
    }
}

function setStepState(stepEl, stateEl, cls, label) {
    stepEl.classList.remove('done', 'current', 'attention');
    if (cls) stepEl.classList.add(cls);
    stateEl.textContent = label;
}

// Switching the timing to a different video first unlinks the
// same-source choice: the server's timing download would
// otherwise just re-link to the audio source.
async function ensureDifferentTiming() {
    if (currentJob && currentJob.mode2 && currentJob.mode2.sameSource) {
        await api('POST', 'api/jobs/' + encodeURIComponent(currentJobId) + '/mode2/same-source', { same: false });
        m2TimingChoice = 'diff';
    }
}

async function mode2Upload(slot, fileInput) {
    const file = fileInput.files[0];
    if (!file) return;
    const key = slot === 'audio' ? 'audio' : 'timing';
    delete m2StepErrors[key];
    try {
        if (slot === 'timing') await ensureDifferentTiming();
        const form = new FormData();
        form.append('slot', slot);
        form.append('file', file);
        const res = await fetch('api/jobs/' + encodeURIComponent(currentJobId) + '/mode2/upload', { method: 'POST', body: form });
        if (!res.ok) { const j = await res.json().catch(() => ({})); throw new Error(j.error || ('HTTP ' + res.status)); }
    } catch (e) {
        setStepError(key, 'That file did not upload.', e.message);
        return;
    }
    refreshJob();
}

$('m2AudioDownloadBtn').onclick = async () => {
    delete m2StepErrors.audio;
    try {
        await api('POST', 'api/jobs/' + encodeURIComponent(currentJobId) + '/mode2/source-url', { slot: 'audio', url: $('m2AudioUrl').value });
    } catch (e) {
        setStepError('audio', 'That link did not download. Check the link and try again.', e.message);
        return;
    }
    refreshJob();
};
$('m2TimingDownloadBtn').onclick = async () => {
    delete m2StepErrors.timing;
    try {
        await ensureDifferentTiming();
        await api('POST', 'api/jobs/' + encodeURIComponent(currentJobId) + '/mode2/source-url', { slot: 'timing', url: $('m2TimingUrl').value });
    } catch (e) {
        setStepError('timing', 'That link did not download. Check the link and try again.', e.message);
        return;
    }
    refreshJob();
};
$('m2AudioUploadBtn').onclick = () => mode2Upload('audio', $('m2AudioFile'));
$('m2TimingUploadBtn').onclick = () => mode2Upload('timing', $('m2TimingFile'));
$('m2ChoiceSame').onclick = () => {
    m2TimingChoice = 'same';
    m2RedoSteps.add(3);
    if (currentJob) renderMode2(currentJob);
};
$('m2ChoiceDiff').onclick = () => {
    m2TimingChoice = 'diff';
    m2RedoSteps.add(3);
    if (currentJob) renderMode2(currentJob);
};
$('m2SameBtn').onclick = async () => {
    delete m2StepErrors.timing;
    try {
        await api('POST', 'api/jobs/' + encodeURIComponent(currentJobId) + '/mode2/same-source', { same: true });
    } catch (e) {
        setStepError('timing', 'Add the new audio in Step 2 first, then use it for timing.', e.message);
        return;
    }
    refreshJob();
};
$('m2ExtractBtn').onclick = async () => {
    delete m2StepErrors.extract;
    try {
        await api('POST', 'api/jobs/' + encodeURIComponent(currentJobId) + '/extract', {});
    } catch (e) {
        setStepError('extract', 'Reading the timing did not start.', e.message);
        return;
    }
    refreshJob();
};
$('m2RerunBtn').onclick = () => {
    m2RedoSteps.add(5);
    if (currentJob) renderMode2(currentJob);
};
$('m2BuildPkgBtn').onclick = async () => {
    m2BuildBusy = true;
    $('m2BuildPkgBtn').disabled = true;
    $('m2PkgStatus').textContent = 'Rendering and packaging…';
    try {
        const pkg = await PkgBuild.buildPackage(currentJobId, api);
        showStep6Package(pkg);
        loadJobs();
    } catch (e) {
        $('m2PkgStatus').textContent = 'Package failed: ' + e.message;
    } finally {
        m2BuildBusy = false;
        if (currentJob) renderMode2(currentJob);
    }
};
$('jobLyrics').addEventListener('input', () => {
    $('m2LyricsCount').textContent = lyricLineCount($('jobLyrics').value) + ' lines in the box';
});

$('jobCloseBtn').onclick = closeJob;
$('jobDownloadBtn').onclick = async () => {
    await api('POST', 'api/jobs/' + encodeURIComponent(currentJobId) + '/source-url', { url: $('jobUrl').value });
    refreshJob();
};
$('jobUploadBtn').onclick = async () => {
    const file = $('jobFile').files[0];
    if (!file) return;
    const form = new FormData();
    form.append('file', file);
    const res = await fetch('api/jobs/' + encodeURIComponent(currentJobId) + '/upload', { method: 'POST', body: form });
    if (!res.ok) { const j = await res.json().catch(() => ({})); $('jobNote').textContent = 'Upload failed: ' + (j.error || ('HTTP ' + res.status)); return; }
    refreshJob();
};
// One save for artist / title / lyrics (the single lyrics PUT
// the page has always made). Mode 1 keeps its bundled button;
// the Mode 2 wizard splits it into Step 1's "Save and
// continue" and Step 4's "Save lyrics", same call.
async function saveJobFields() {
    await api('PUT', 'api/jobs/' + encodeURIComponent(currentJobId) + '/lyrics', {
        artist: $('jobArtist').value, title: $('jobTitle').value, lyrics: $('jobLyrics').value
    });
    dirtyFields.delete('jobArtist');
    dirtyFields.delete('jobTitle');
    dirtyFields.delete('jobLyrics');
}

$('jobSaveLyricsBtn').onclick = async () => {
    try {
        await saveJobFields();
        $('jobLyricsNote').textContent = 'Saved.';
        loadJobs();
    } catch (e) {
        $('jobLyricsNote').textContent = e.message;
    }
};
$('m2Step1SaveBtn').onclick = async () => {
    try {
        await saveJobFields();
        $('m2Step1Note').textContent = 'Saved.';
        m2RedoSteps.delete(1);
        loadJobs();
        refreshJob();
    } catch (e) {
        $('m2Step1Note').textContent = e.message;
    }
};
$('m2SaveLyricsBtn').onclick = async () => {
    try {
        await saveJobFields();
        $('jobLyricsNote').textContent = 'Saved.';
        m2RedoSteps.delete(4);
        loadJobs();
        refreshJob();
    } catch (e) {
        $('jobLyricsNote').textContent = e.message;
    }
};
$('jobFetchLyricsBtn').onclick = async () => {
    $('jobLyricsNote').textContent = 'Looking up…';
    try {
        const out = await api('POST', 'api/jobs/' + encodeURIComponent(currentJobId) + '/lyrics/fetch', {
            artist: $('jobArtist').value, title: $('jobTitle').value
        });
        $('jobLyrics').value = out.lyrics;
        dirtyFields.add('jobLyrics');
        $('jobLyricsNote').textContent = 'Filled from ' + out.source + ' — check it over, it is never trusted as final.';
    } catch (e) {
        $('jobLyricsNote').textContent = e.message;
    }
};
$('jobSeparateBtn').onclick = async () => {
    await api('POST', 'api/jobs/' + encodeURIComponent(currentJobId) + '/separate', {
        mode: $('jobSepMode').value, engine: $('jobSepEngine').value
    });
    refreshJob();
};
$('jobAlignBtn').onclick = async () => {
    await api('POST', 'api/jobs/' + encodeURIComponent(currentJobId) + '/align', {});
    refreshJob();
};

async function loadBridge() {
    try {
        const s = await api('GET', 'api/bridge/status');
        $('bridgeStatus').textContent = s.ok
            ? '· karaoke bridge OK (' + s.venues.map(v => v.name).join(', ') + ')'
            : '· karaoke bridge: ' + (s.error || 'not reachable');
    } catch (e) {
        $('bridgeStatus').textContent = '· karaoke bridge: ' + e.message;
    }
}

$('loginBtn').onclick = async () => {
    $('loginError').textContent = '';
    try {
        await api('POST', 'api/login', { username: $('loginUser').value, password: $('loginPass').value });
        showApp();
    } catch (e) {
        $('loginError').textContent = e.message;
    }
};
$('loginPass').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('loginBtn').click(); });
$('logoutBtn').onclick = async () => { await api('POST', 'api/logout'); showLogin(); };
// New job starts with the intent chooser (v0.8.18): "What
// are you trying to do?" Picking one creates the job with the
// intent (the server files it under the intent's internal
// mode) and opens it straight into the matching flow — the
// two-source wizard with its Step 3 choice preselected, or
// the from-a-song-with-vocals flow.
$('newJobBtn').onclick = () => {
    $('intentError').textContent = '';
    $('intentChooser').classList.toggle('hidden');
};
$('intentCancelBtn').onclick = () => { $('intentChooser').classList.add('hidden'); };
async function startJob(intent) {
    try {
        const { job } = await api('POST', 'api/jobs', { mode: window.KaraokeIntent.modeFor(intent), intent });
        $('intentChooser').classList.add('hidden');
        loadJobs();
        openJob(job.id);
    } catch (e) {
        $('intentError').textContent = e.message;
    }
}
$('intentRebrand').onclick = () => startJob('rebrand');
$('intentSwap').onclick = () => startJob('swap');
$('intentVocals').onclick = () => startJob('vocals');

(async () => {
    try {
        await api('GET', 'api/me');
        showApp();
    } catch (e) {
        showLogin();
    }
})();
