// Karaoke Creator Tool Dependencies (Dec 7, 2026 spec):
// the toolchain is NEVER installed automatically and never
// folded into the app image. Pinned here:
//   - the minimum-requirements gate (floor: 4 GB RAM,
//     2 CPU cores, 5 GB free disk) and the placement rule
//     (below the floor, the Creator leaves the dashboard
//     nav for Owner Settings);
//   - the server refuses installs below the floor and on
//     Docker installs (the tools live in the separate
//     creator-tools container there);
//   - a native install runs the planned commands with a
//     pollable log, owner only;
//   - with KARAOKE_CREATOR_TOOLS_URL set, capabilities and
//     tool runs go through the tools service.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { startServer, ROOT } = require('./helpers/server.js');
const Creator = require('../public/player/lib/creator.js');

const GB = 1024 * 1024 * 1024;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

test('requirements: the floor passes exactly at the minimums', () => {
    const r = Creator.checkRequirements({ totalMemBytes: 4 * GB, cpuCount: 2, diskFreeBytes: 5 * GB });
    assert.equal(r.meetsMinimums, true);
    assert.equal(r.known, true);
    assert.equal(Creator.creatorPlacement(r), 'nav');
});

test('requirements: Ken\'s box (3.8 GB RAM) falls below the RAM floor', () => {
    const r = Creator.checkRequirements({ totalMemBytes: Math.floor(3.8 * GB), cpuCount: 2, diskFreeBytes: 73 * GB });
    assert.equal(r.meetsMinimums, false);
    assert.equal(r.checks.find(c => c.key === 'ram').ok, false);
    assert.equal(r.checks.find(c => c.key === 'cpus').ok, true);
    assert.equal(Creator.creatorPlacement(r), 'owner-settings',
        'below the floor, the Creator leaves the nav for Owner Settings');
    assert.match(Creator.requirementsSummary(r), /BELOW the Creator minimums/);
});

test('requirements: one core or a small disk also fails; unknown never demotes', () => {
    assert.equal(Creator.checkRequirements({ totalMemBytes: 8 * GB, cpuCount: 1, diskFreeBytes: 9 * GB }).meetsMinimums, false);
    assert.equal(Creator.checkRequirements({ totalMemBytes: 8 * GB, cpuCount: 4, diskFreeBytes: 4 * GB }).meetsMinimums, false);
    const unknown = Creator.checkRequirements({});
    assert.equal(unknown.known, false);
    assert.equal(Creator.creatorPlacement(unknown), 'nav', 'an unmeasured machine keeps the nav button');
    assert.equal(Creator.creatorPlacement(null), 'nav');
});

test('install plan: pip tools install into the app venv, system tools through apt or manual', () => {
    // Dec 8, 2026: pip --user died on PEP 668
    // (externally-managed-environment) on the real box. The
    // plan now creates the app-owned venv first, then
    // installs with the venv's own python.
    const venvDir = '/srv/karaoke/creator-venv';
    const asRoot = Creator.planToolInstall(['ytdlp', 'audioseparator', 'demucs', 'ffmpeg', 'tesseract'], { isRoot: true, pip: 'python3', venvDir, venvAvailable: true });
    assert.deepEqual(asRoot[0], { key: 'venv', label: 'Creator virtual environment', kind: 'command', argv: ['python3', '-m', 'venv', venvDir] },
        'the venv create step leads the plan');
    const byKey = Object.fromEntries(asRoot.map(s => [s.key, s]));
    assert.deepEqual(byKey.ytdlp.argv, [venvDir + '/bin/python', '-m', 'pip', 'install', 'yt-dlp']);
    assert.deepEqual(byKey.audioseparator.argv, [venvDir + '/bin/python', '-m', 'pip', 'install', 'audio-separator']);
    assert.deepEqual(byKey.demucs.argv, [venvDir + '/bin/python', '-m', 'pip', 'install', 'demucs']);
    assert.deepEqual(byKey.ffmpeg.argv, ['apt-get', 'install', '-y', 'ffmpeg']);
    assert.deepEqual(byKey.tesseract.argv, ['apt-get', 'install', '-y', 'tesseract-ocr']);
    assert.ok(!JSON.stringify(asRoot).includes('--user'), 'pip --user is never planned (PEP 668)');
    assert.ok(!JSON.stringify(asRoot).includes('--break-system-packages'), 'the system Python is never stomped');
    const asUser = Creator.planToolInstall(['ffmpeg', 'ytdlp'], { isRoot: false, pip: null, venvDir, venvAvailable: true });
    assert.equal(asUser.find(s => s.key === 'ffmpeg').kind, 'manual', 'a non-root server cannot apt-install: the step is manual, never silent');
    assert.deepEqual(asUser.find(s => s.key === 'ytdlp').argv, [venvDir + '/bin/python', '-m', 'pip', 'install', 'yt-dlp'],
        'the venv flow needs neither root nor a pip on PATH');
});

test('install plan: when the machine cannot create a venv, pip tools become the named python3-venv manual step', () => {
    const plan = Creator.planToolInstall(['ytdlp', 'audioseparator'], { isRoot: false, pip: 'python3', venvDir: '/srv/karaoke/creator-venv', venvAvailable: false });
    assert.ok(plan.length === 2 && plan.every(s => s.kind === 'manual'),
        'no command runs when the venv cannot be created: ' + JSON.stringify(plan));
    assert.match(plan[0].note, /sudo apt-get install -y python3 python3-venv/,
        'the manual step names the package to install');
    assert.ok(!plan.some(s => s.key === 'venv'), 'no venv create step is planned');
});

async function makeVenue(srv, token) {
    const r = await srv.request('POST', '/api/setup/venue', { name: 'Deps Venue' }, { token });
    assert.equal(r.status, 200);
    return r.json.venue.id;
}
const vp = (venueId, s) => `/api/admin/venues/${encodeURIComponent(venueId)}/${s}`;
const PASSING_MACHINE = {
    KARAOKE_CREATOR_SYSTEM_RAM_BYTES: String(8 * GB),
    KARAOKE_CREATOR_SYSTEM_CPUS: '4',
    KARAOKE_CREATOR_SYSTEM_DISK_FREE_BYTES: String(50 * GB)
};
const NO_TOOLS = {
    KARAOKE_CREATOR_YTDLP: '/nonexistent/yt-dlp',
    KARAOKE_CREATOR_MDX_BIN: '/nonexistent/audio-separator',
    KARAOKE_CREATOR_SEPARATOR: '/nonexistent/demucs',
    KARAOKE_CREATOR_FFMPEG: '/nonexistent/ffmpeg',
    KARAOKE_CREATOR_TESSERACT: '/nonexistent/tesseract'
};

test('capabilities report carries system, requirements, placement and engines', async (t) => {
    const srv = await startServer({ env: Object.assign({}, PASSING_MACHINE, NO_TOOLS) });
    t.after(async () => { await srv.stop(); });
    const owner = await srv.login();
    const venueId = await makeVenue(srv, owner);
    const r = await srv.request('GET', vp(venueId, 'creator/capabilities'), undefined, { token: owner });
    assert.equal(r.status, 200);
    const cap = r.json.capabilities;
    assert.equal(cap.tools.length, 5);
    assert.equal(cap.ok, false);
    assert.equal(cap.source, 'local');
    assert.equal(cap.system.cpuCount, 4);
    assert.equal(cap.requirements.meetsMinimums, true);
    assert.equal(cap.placement, 'nav');
    assert.equal(cap.engines.default, 'mdx');
    assert.deepEqual(cap.engines.list.map(e => e.key), ['mdx', 'demucs']);
});

test('bin resolution: a tool installed in the app venv is found before PATH', async (t) => {
    // Dec 8, 2026, the probe-wiring catch: installing into
    // the venv is useless unless the capability probe and the
    // tool runs resolve the venv copy. Here yt-dlp exists
    // ONLY in the venv (not on PATH, no env override), and
    // the probe must report it available, at the venv path.
    const venvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-venv-'));
    fs.mkdirSync(path.join(venvDir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(venvDir, 'bin', 'yt-dlp'), '#!/usr/bin/env node\nprocess.exit(0);\n', { mode: 0o755 });
    t.after(() => { fs.rmSync(venvDir, { recursive: true, force: true }); });
    const env = Object.assign({}, PASSING_MACHINE, NO_TOOLS, {
        KARAOKE_CREATOR_VENV: venvDir,
        PATH: path.dirname(process.execPath)
    });
    delete env.KARAOKE_CREATOR_YTDLP; // bare default name: resolution decides
    const srv = await startServer({ env });
    t.after(async () => { await srv.stop(); });
    const owner = await srv.login();
    const venueId = await makeVenue(srv, owner);
    const r = await srv.request('GET', vp(venueId, 'creator/capabilities'), undefined, { token: owner });
    assert.equal(r.status, 200);
    const ytdlp = r.json.capabilities.tools.find(x => x.key === 'ytdlp');
    assert.equal(ytdlp.available, true, 'the venv copy makes the tool available');
    assert.equal(ytdlp.bin, path.join(venvDir, 'bin', 'yt-dlp'), 'the reported bin is the venv path');
    const sep = r.json.capabilities.tools.find(x => x.key === 'audioseparator');
    assert.equal(sep.available, false, 'a tool in neither the venv nor PATH still reports missing');
});

test('below the floor: placement demotes and the install endpoint refuses', async (t) => {
    const srv = await startServer({ env: Object.assign({}, NO_TOOLS, {
        KARAOKE_CREATOR_SYSTEM_RAM_BYTES: String(Math.floor(3.8 * GB)),
        KARAOKE_CREATOR_SYSTEM_CPUS: '2',
        KARAOKE_CREATOR_SYSTEM_DISK_FREE_BYTES: String(73 * GB)
    }) });
    t.after(async () => { await srv.stop(); });
    const owner = await srv.login();
    const venueId = await makeVenue(srv, owner);
    const r = await srv.request('GET', vp(venueId, 'creator/capabilities'), undefined, { token: owner });
    assert.equal(r.json.capabilities.placement, 'owner-settings');
    assert.equal(r.json.capabilities.requirements.meetsMinimums, false);
    const inst = await srv.request('POST', vp(venueId, 'creator/tools/install'), {}, { token: owner });
    assert.equal(inst.status, 400);
    assert.match(inst.json.error, /does not meet the Creator minimum requirements/);
});

test('docker installs refuse the in-app install and point at the tools container', async (t) => {
    const srv = await startServer({ env: Object.assign({}, PASSING_MACHINE, NO_TOOLS, {
        KARAOKE_CREATOR_INSTALL_MODE: 'docker'
    }) });
    t.after(async () => { await srv.stop(); });
    const owner = await srv.login();
    const venueId = await makeVenue(srv, owner);
    const r = await srv.request('GET', vp(venueId, 'creator/capabilities'), undefined, { token: owner });
    assert.equal(r.json.capabilities.installMode, 'docker');
    const inst = await srv.request('POST', vp(venueId, 'creator/tools/install'), {}, { token: owner });
    assert.equal(inst.status, 400);
    assert.match(inst.json.error, /creator-tools container/);
    assert.match(inst.json.error, /docker compose --profile creator-tools up -d/);
});

test('native install: owner only, runs the plan, progress is pollable', async (t) => {
    // A PATH with a fake python3 + apt-get that succeed, so
    // the plan's commands all "install" instantly.
    const toolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-deps-bin-'));
    const fakePy = `#!/usr/bin/env node
process.exit(0);
`;
    // The fake python3 also emulates the venv layout on
    // `-m venv <dir>` (the Dec 8, 2026 plan): it lays down
    // bin/python so the plan's venv-pip steps have a binary
    // to spawn.
    const fakePython3 = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
if (args[0] === '-m' && args[1] === 'venv' && args[2]) {
    const binDir = path.join(args[2], 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'python'), '#!/usr/bin/env node\\nprocess.exit(0);\\n', { mode: 0o755 });
}
process.exit(0);
`;
    fs.writeFileSync(path.join(toolDir, 'python3'), fakePython3, { mode: 0o755 });
    fs.writeFileSync(path.join(toolDir, 'apt-get'), fakePy, { mode: 0o755 });
    const pathEnv = toolDir + ':' + path.dirname(process.execPath);
    const srv = await startServer({ env: Object.assign({}, PASSING_MACHINE, NO_TOOLS, { PATH: pathEnv }) });
    t.after(async () => { await srv.stop(); fs.rmSync(toolDir, { recursive: true, force: true }); });
    const owner = await srv.login();
    const venueId = await makeVenue(srv, owner);

    // A host (not the owner) is refused.
    let r = await srv.request('POST', '/api/admin/hosts', { username: 'depshost', password: 'host-pass-9' }, { token: owner });
    assert.equal(r.status, 200);
    const host = await srv.login('depshost', 'host-pass-9');
    r = await srv.request('POST', vp(venueId, 'creator/tools/install'), {}, { token: host });
    assert.equal(r.status, 403, 'tool installs are owner-only');

    r = await srv.request('POST', vp(venueId, 'creator/tools/install'), {}, { token: owner });
    assert.equal(r.status, 200, 'install starts: ' + JSON.stringify(r.json));
    assert.equal(r.json.install.running, true);
    let inst = null;
    for (let i = 0; i < 40; i++) {
        const g = await srv.request('GET', vp(venueId, 'creator/tools/install'), undefined, { token: owner });
        inst = g.json.install;
        if (inst && !inst.running) break;
        await sleep(150);
    }
    assert.ok(inst && !inst.running, 'the install finished');
    assert.equal(inst.ok, true, 'every step was a command and all succeeded: ' + JSON.stringify(inst));
    const log = (inst.log || []).join('\n');
    assert.match(log, /python3 -m venv /, 'the plan creates the app venv first');
    assert.match(log, /bin\/python -m pip install yt-dlp/, 'yt-dlp installs with the venv python');
    assert.match(log, /bin\/python -m pip install audio-separator/, 'audio-separator installs with the venv python');
    assert.match(log, /bin\/python -m pip install demucs/, 'demucs installs with the venv python');
    assert.ok(!log.includes('--user'), 'no pip --user anywhere in the run (PEP 668)');
    assert.match(log, /apt-get install -y ffmpeg/);
    assert.match(log, /apt-get install -y tesseract-ocr/);
});

test('venv probe: a failed probe is re-probed, so the apt fix works without a restart', async (t) => {
    // Dec 9, 2026, live on PlexServer: python3-venv was
    // installed via apt and Install pressed again, but the
    // first probe's false had been cached for the life of the
    // process, so the plan stayed the manual note until the
    // service was restarted. The fake python3 fails the
    // ensurepip probe while a marker file exists (the machine
    // before the apt install) and passes once the test removes
    // it (the machine after), inside ONE server process.
    const toolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-probe-bin-'));
    const marker = path.join(toolDir, 'venv-missing');
    fs.writeFileSync(marker, 'x');
    const fakePython3 = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
if (args[0] === '-c' && /ensurepip/.test(args[1] || '')) {
    process.exit(fs.existsSync(${JSON.stringify(marker)}) ? 1 : 0);
}
if (args[0] === '-m' && args[1] === 'venv' && args[2]) {
    const binDir = path.join(args[2], 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'python'), '#!/usr/bin/env node\\nprocess.exit(0);\\n', { mode: 0o755 });
}
process.exit(0);
`;
    fs.writeFileSync(path.join(toolDir, 'python3'), fakePython3, { mode: 0o755 });
    fs.writeFileSync(path.join(toolDir, 'apt-get'), '#!/usr/bin/env node\nprocess.exit(0);\n', { mode: 0o755 });
    const pathEnv = toolDir + ':' + path.dirname(process.execPath);
    const srv = await startServer({ env: Object.assign({}, PASSING_MACHINE, NO_TOOLS, { PATH: pathEnv }) });
    t.after(async () => { await srv.stop(); fs.rmSync(toolDir, { recursive: true, force: true }); });
    const owner = await srv.login();
    const venueId = await makeVenue(srv, owner);
    const runInstall = async () => {
        const r = await srv.request('POST', vp(venueId, 'creator/tools/install'), {}, { token: owner });
        assert.equal(r.status, 200, 'install starts: ' + JSON.stringify(r.json));
        let inst = null;
        for (let i = 0; i < 40; i++) {
            const g = await srv.request('GET', vp(venueId, 'creator/tools/install'), undefined, { token: owner });
            inst = g.json.install;
            if (inst && !inst.running) break;
            await sleep(150);
        }
        assert.ok(inst && !inst.running, 'the install finished');
        return inst;
    };
    // Before the apt fix: the plan degrades to the manual step.
    const first = await runInstall();
    const firstLog = (first.log || []).join('\n');
    assert.match(firstLog, /manual step/, 'with no venv machinery the plan is the manual note: ' + firstLog);
    assert.match(firstLog, /python3-venv/, 'the manual step names the package');
    assert.ok(!firstLog.includes('python3 -m venv'), 'no venv create is attempted');
    assert.ok((first.manual || []).length > 0, 'the run reports manual steps outstanding');
    // The apt fix lands (marker removed); the SAME process must
    // now plan the real venv install, no restart.
    fs.rmSync(marker);
    const second = await runInstall();
    const secondLog = (second.log || []).join('\n');
    assert.match(secondLog, /python3 -m venv /, 'after the fix the re-probe plans the venv create: ' + secondLog);
    assert.match(secondLog, /bin\/python -m pip install yt-dlp/, 'pip tools install with the venv python');
    assert.equal(second.ok, true, 'the second run completes clean: ' + JSON.stringify(second));
});

// --- The tools service --------------------------------------

function freePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.unref();
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
    });
}

test('tools service: capabilities and job runs go through the service', async (t) => {
    const toolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-tools-svc-'));
    const ytdlp = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
const tpl = args[args.indexOf('-o') + 1];
fs.writeFileSync(tpl.replace('%(ext)s', 'mp3'), 'SVCAUDIO');
fs.writeFileSync(tpl.replace('%(ext)s', 'mp4'), 'SVCVIDEO');
console.log(JSON.stringify({ title: "Svc Artist - Svc Song", uploader: "Svc Artist - Topic" }));
`;
    const sep = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const outDir = args[args.indexOf('--output_dir') + 1];
const base = path.basename(args[0]).replace(/\\.[^.]+$/, '');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, base + '_(Instrumental)_model.mp3'), 'SVCINST');
`;
    const ffmpeg = `#!/usr/bin/env node
const fs = require('fs');
fs.writeFileSync(process.argv[process.argv.length - 1], 'SVC128K');
`;
    fs.writeFileSync(path.join(toolDir, 'yt-dlp'), ytdlp, { mode: 0o755 });
    fs.writeFileSync(path.join(toolDir, 'audio-separator'), sep, { mode: 0o755 });
    fs.writeFileSync(path.join(toolDir, 'ffmpeg'), ffmpeg, { mode: 0o755 });
    const port = await freePort();
    const svc = spawn(process.execPath, [path.join(ROOT, 'tools', 'server.js')], {
        env: { PATH: toolDir + ':' + path.dirname(process.execPath), TOOLS_PORT: String(port) },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    t.after(async () => { svc.kill('SIGKILL'); fs.rmSync(toolDir, { recursive: true, force: true }); });
    // Wait for the service to answer.
    const svcBase = 'http://127.0.0.1:' + port;
    for (let i = 0; i < 50; i++) {
        try { const r = await fetch(svcBase + '/capabilities'); if (r.ok) break; } catch (e) {}
        if (i === 49) assert.fail('tools service did not start');
        await sleep(100);
    }
    const srv = await startServer({ env: Object.assign({}, NO_TOOLS, {
        // Locally the tools do not exist; only the service has them.
        KARAOKE_CREATOR_YTDLP: 'yt-dlp',
        KARAOKE_CREATOR_MDX_BIN: 'audio-separator',
        KARAOKE_CREATOR_FFMPEG: 'ffmpeg',
        KARAOKE_CREATOR_TOOLS_URL: svcBase
    }) });
    t.after(async () => { await srv.stop(); });
    const owner = await srv.login();
    const venueId = await makeVenue(srv, owner);
    const cap = await srv.request('GET', vp(venueId, 'creator/capabilities'), undefined, { token: owner });
    assert.equal(cap.json.capabilities.source, 'tools-service');
    assert.equal(cap.json.capabilities.toolsService.reachable, true);
    const byKey = Object.fromEntries(cap.json.capabilities.tools.map(x => [x.key, x.available]));
    assert.equal(byKey.ytdlp, true, 'yt-dlp is available through the service');
    assert.equal(byKey.audioseparator, true);
    assert.equal(byKey.demucs, false, 'demucs is not in the service PATH here');

    let r = await srv.request('POST', vp(venueId, 'creator/jobs'), { url: 'https://youtu.be/dQw4w9WgXcQ' }, { token: owner });
    const jobId = r.json.job.id;
    let job = null;
    for (let i = 0; i < 60; i++) {
        const g = await srv.request('GET', vp(venueId, 'creator/jobs/' + jobId), undefined, { token: owner });
        job = g.json.job;
        if (job.status === 'ready' || job.status === 'error') break;
        await sleep(150);
    }
    assert.equal(job.status, 'ready', 'extraction ran through the tools service: ' + JSON.stringify(job));
    assert.equal(job.artist, 'Svc Artist');
    r = await srv.request('POST', vp(venueId, `creator/jobs/${jobId}/remove-vocals`), {}, { token: owner });
    assert.equal(r.status, 200);
    for (let i = 0; i < 60; i++) {
        const g = await srv.request('GET', vp(venueId, 'creator/jobs/' + jobId), undefined, { token: owner });
        job = g.json.job;
        if (job.status === 'instrumental-ready' || job.status === 'error') break;
        await sleep(150);
    }
    assert.equal(job.status, 'instrumental-ready', 'separation ran through the tools service: ' + JSON.stringify(job));
    assert.equal(job.hasPackage, true);
});
