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
}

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
        const del = document.createElement('button');
        del.className = 'secondary';
        del.textContent = 'Delete';
        del.onclick = async () => { await api('DELETE', 'api/jobs/' + encodeURIComponent(job.id)); loadJobs(); };
        row.appendChild(del);
        list.appendChild(row);
    }
}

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
