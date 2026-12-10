// Karaoke Creator landing page logic: owner login, job list,
// bridge status. The creation flow grows into this page step by
// step (AI sync, sync editor, Mode 2, title card).
'use strict';

const $ = (id) => document.getElementById(id);

async function api(method, path, body) {
    const res = await fetch(path, {
        method,
        headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || ('HTTP ' + res.status));
    return json;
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
            'Mode ' + job.mode + ' · ' + job.status + ' · ' + new Date(job.createdAt).toLocaleString();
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
        del.onclick = async () => { await api('DELETE', 'api/jobs/' + encodeURIComponent(job.id)); if (currentJobId === job.id) closeJob(); loadJobs(); };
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
    dirtyFields.clear();
    $('jobCard').classList.remove('hidden');
    await refreshJob();
    if (jobPoll) clearInterval(jobPoll);
    jobPoll = setInterval(refreshJob, 2000);
}

async function refreshJob() {
    if (!currentJobId) return;
    const { job } = await api('GET', 'api/jobs/' + encodeURIComponent(currentJobId));
    $('jobHeading').textContent = 'Job · Mode ' + job.mode + ' · ' + job.status;
    writeBack('jobArtist', job.artist);
    writeBack('jobTitle', job.title);
    writeBack('jobLyrics', job.lyrics);
    const stage = job.stage || {};
    $('jobStage').textContent = stage.name
        ? 'Stage: ' + stage.name + (stage.running ? ' — running…' : stage.error ? ' — failed: ' + stage.error : ' — done')
        : '';
    const prog = (stage.running && stage.progress && stage.progress.total && (stage.name === 'extract' || stage.name === 'align')) ? stage.progress : null;
    $('jobProgress').classList.toggle('hidden', !prog);
    if (prog) {
        const pct = Math.min(100, Math.round(100 * prog.done / prog.total));
        $('jobProgressFill').style.width = pct + '%';
        // The label names the stage's own unit: extraction counts
        // OCR frames; alignment counts the aligner's chunks (the
        // runner aligns the song chunk by chunk and reports each
        // finished chunk — see align_runner.py).
        $('jobProgressText').textContent = stage.name === 'align'
            ? 'Aligning: chunk ' + prog.done + ' of ' + prog.total + ' (' + pct + '%)'
            : 'Extracting: frame ' + prog.done + ' of ' + prog.total + ' (' + pct + '%)';
    }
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

// --- Job detail (Mode 2 flow) --------------------------------
function slotText(slot) {
    if (!slot) return 'not set yet';
    return (slot.kind === 'url' ? 'YouTube link' : 'uploaded file') + ': ' + (slot.videoFile || slot.mp3 || '') + (slot.linkedFromAudio ? ' (same as the audio source)' : '');
}

function renderMode2(job) {
    const isMode2 = job.mode === 2;
    $('mode1PanelA').classList.toggle('hidden', isMode2);
    $('mode1PanelB').classList.toggle('hidden', isMode2);
    $('mode2Panel').classList.toggle('hidden', !isMode2);
    if (!isMode2) return;
    const m2 = job.mode2 || {};
    $('m2AudioStatus').textContent = 'Audio source: ' + slotText(m2.audio);
    $('m2TimingStatus').textContent = 'Timing source: ' + slotText(m2.timing);
    if (document.activeElement !== $('m2SameSource')) $('m2SameSource').checked = !!m2.sameSource;
    $('m2TimingFields').classList.toggle('hidden', !!m2.sameSource);
    if (m2.audio && m2.audio.url) writeBack('m2AudioUrl', m2.audio.url);
    if (m2.timing && m2.timing.url) writeBack('m2TimingUrl', m2.timing.url);
    $('m2EditorBtn').onclick = () => { location.href = 'editor.html?job=' + encodeURIComponent(job.id); };
    const info = $('m2ExtractInfo');
    info.innerHTML = '';
    const ex = job.extractInfo;
    if (!ex) return;
    const lines = [];
    lines.push('Extraction: ' + ex.matched + ' lines matched, ' + (ex.sweptLines || []).length + ' with per-word sweep timing.');
    const off = ex.offset || {};
    if (off.measured) {
        lines.push('Offset: the timing source runs ' + Math.abs(off.offsetFirst).toFixed(1) + ' s ' + (off.offsetFirst >= 0 ? 'later' : 'earlier') +
            ' at the first line, ' + Math.abs(off.offsetLast).toFixed(1) + ' s ' + (off.offsetLast >= 0 ? 'later' : 'earlier') + ' at the last' +
            (off.stretchApplied ? ' (drift ' + off.drift.toFixed(1) + ' s: a linear stretch was applied)' : ' (no drift)') + '. The shift has been applied to the draft.');
    } else if (off.note) {
        lines.push('Offset: ' + off.note);
    }
    for (const text of lines) {
        const div = document.createElement('div');
        div.className = 'muted';
        div.textContent = text;
        info.appendChild(div);
    }
    if (ex.degradedLines && ex.degradedLines.length) {
        const head = document.createElement('div');
        head.style.marginTop = '6px';
        head.textContent = '⚠ Lines whose sweep could not be read (appearance timing only — check these first in the editor):';
        info.appendChild(head);
        for (const d of ex.degradedLines) {
            const div = document.createElement('div');
            div.className = 'muted';
            div.textContent = 'Line ' + (d.lineIndex + 1) + ': “' + d.text + '” — ' + d.reason;
            info.appendChild(div);
        }
    }
    if (ex.unmatchedLines && ex.unmatchedLines.length) {
        const div = document.createElement('div');
        div.className = 'muted';
        div.textContent = 'Lines never seen on screen (left untimed): ' + ex.unmatchedLines.map(i => i + 1).join(', ');
        info.appendChild(div);
    }
}

async function mode2Upload(slot, fileInput) {
    const file = fileInput.files[0];
    if (!file) return;
    const form = new FormData();
    form.append('slot', slot);
    form.append('file', file);
    const res = await fetch('api/jobs/' + encodeURIComponent(currentJobId) + '/mode2/upload', { method: 'POST', body: form });
    if (!res.ok) { const j = await res.json().catch(() => ({})); $('jobStage').textContent = 'Upload failed: ' + (j.error || ('HTTP ' + res.status)); return; }
    refreshJob();
}

$('m2AudioDownloadBtn').onclick = async () => {
    await api('POST', 'api/jobs/' + encodeURIComponent(currentJobId) + '/mode2/source-url', { slot: 'audio', url: $('m2AudioUrl').value });
    refreshJob();
};
$('m2TimingDownloadBtn').onclick = async () => {
    await api('POST', 'api/jobs/' + encodeURIComponent(currentJobId) + '/mode2/source-url', { slot: 'timing', url: $('m2TimingUrl').value });
    refreshJob();
};
$('m2AudioUploadBtn').onclick = () => mode2Upload('audio', $('m2AudioFile'));
$('m2TimingUploadBtn').onclick = () => mode2Upload('timing', $('m2TimingFile'));
$('m2SameSource').onchange = async () => {
    try {
        await api('POST', 'api/jobs/' + encodeURIComponent(currentJobId) + '/mode2/same-source', { same: $('m2SameSource').checked });
    } catch (e) {
        $('jobStage').textContent = 'Error: ' + e.message;
        return;
    }
    refreshJob();
};
$('m2ExtractBtn').onclick = async () => {
    await api('POST', 'api/jobs/' + encodeURIComponent(currentJobId) + '/extract', {});
    refreshJob();
};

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
    if (!res.ok) { const j = await res.json().catch(() => ({})); $('jobStage').textContent = 'Upload failed: ' + (j.error || ('HTTP ' + res.status)); return; }
    refreshJob();
};
$('jobSaveLyricsBtn').onclick = async () => {
    await api('PUT', 'api/jobs/' + encodeURIComponent(currentJobId) + '/lyrics', {
        artist: $('jobArtist').value, title: $('jobTitle').value, lyrics: $('jobLyrics').value
    });
    dirtyFields.delete('jobArtist'); dirtyFields.delete('jobTitle'); dirtyFields.delete('jobLyrics');
    $('jobLyricsNote').textContent = 'Saved.';
    loadJobs();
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
$('newJobBtn').onclick = async () => { await api('POST', 'api/jobs', { mode: Number($('newJobMode').value) || 1 }); loadJobs(); };

(async () => {
    try {
        await api('GET', 'api/me');
        showApp();
    } catch (e) {
        showLogin();
    }
})();
