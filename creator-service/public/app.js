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

function closeJob() {
    currentJobId = null;
    if (jobPoll) { clearInterval(jobPoll); jobPoll = null; }
    $('jobCard').classList.add('hidden');
}

async function openJob(id) {
    currentJobId = id;
    $('jobCard').classList.remove('hidden');
    await refreshJob();
    if (jobPoll) clearInterval(jobPoll);
    jobPoll = setInterval(refreshJob, 2000);
}

async function refreshJob() {
    if (!currentJobId) return;
    const { job } = await api('GET', 'api/jobs/' + encodeURIComponent(currentJobId));
    $('jobHeading').textContent = 'Job · Mode ' + job.mode + ' · ' + job.status;
    if (document.activeElement !== $('jobArtist')) $('jobArtist').value = job.artist || '';
    if (document.activeElement !== $('jobTitle')) $('jobTitle').value = job.title || '';
    if (document.activeElement !== $('jobLyrics')) $('jobLyrics').value = job.lyrics || '';
    const stage = job.stage || {};
    $('jobStage').textContent = stage.name
        ? 'Stage: ' + stage.name + (stage.running ? ' — running…' : stage.error ? ' — failed: ' + stage.error : ' — done')
        : '';
    const log = $('jobLog');
    if (stage.log && stage.log.length) {
        log.classList.remove('hidden');
        log.textContent = stage.log.join('\n');
    } else {
        log.classList.add('hidden');
    }
    const audio = $('jobAudio');
    audio.innerHTML = '';
    for (const kind of ['source', 'instrumental', 'vocals']) {
        if (job.files && job.files[kind]) {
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
}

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
    if (!res.ok) { const j = await res.json().catch(() => ({})); alert(j.error || ('HTTP ' + res.status)); return; }
    refreshJob();
};
$('jobSaveLyricsBtn').onclick = async () => {
    await api('PUT', 'api/jobs/' + encodeURIComponent(currentJobId) + '/lyrics', {
        artist: $('jobArtist').value, title: $('jobTitle').value, lyrics: $('jobLyrics').value
    });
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
$('newJobBtn').onclick = async () => { await api('POST', 'api/jobs', { mode: 1 }); loadJobs(); };

(async () => {
    try {
        await api('GET', 'api/me');
        showApp();
    } catch (e) {
        showLogin();
    }
})();
