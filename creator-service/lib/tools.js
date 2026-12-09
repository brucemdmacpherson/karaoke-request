// Creator tool dependencies: probing, the requirements gate,
// the install plan, and the separation command builders.
//
// Rules carried from the dashboard Creator (and its Dec 9, 2026
// live lessons), now housed in the standalone service:
//   - Nothing installs automatically. The owner presses Install;
//     the plan is shown first and its log is kept.
//   - System packages (ffmpeg, ffprobe, tesseract, espeak-ng) are
//     never installed by the plan: they become manual apt notes.
//   - Python tools live in the service's own venv. The pip plan
//     installs audio-separator[cpu] PLUS audioread (the bare
//     package is provably broken: onnxruntime rides the [cpu]
//     extra, and audio-separator 0.49.1 imports audioread without
//     declaring it), and finishes with beartype>=0.23: the
//     beartype <0.19 that audio-separator pins cannot load the
//     Roformer models under Python 3.14 (0.23.1 proven Dec 9).
//   - Model names come from the installed tool's own registry
//     (audio-separator --list_models), never a hardcoded
//     extension: the .ckpt spelling of the MDX model is rejected
//     by 0.49.1, the registry's .onnx spelling is the real name.
//   - Separations run CPU-forced (CUDA_VISIBLE_DEVICES empty):
//     the box's torch build has no kernel image for its GPU.
//   - MDX separations default to segment size 512 / overlap 0.5
//     (Bruce's Dec 9 A/B verdict: better than the 256/0.25
//     defaults, which sounded warbly).
//   - venv/pip probes cache only positive results (PR #228): a
//     failed probe is re-run next time, so fixing the machine
//     (apt install python3-venv) works without a restart.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const REQUIREMENTS = { ramGb: 4, cores: 2, diskGb: 5 };

// The two MDX jobs and their model stems (the registry supplies
// the exact filename for each stem at run time).
const MODELS = {
    fullInstrumental: 'UVR-MDX-NET-Inst_HQ_3',
    karaokeMdx: 'UVR_MDXNET_KARA_2'
    // No Roformer stem: the Mel Band Roformer Karaoke challenger
    // died at 18% after ~19 min on the current PlexServer
    // hardware (Dec 9, 2026), so Karaoke mode is KARA_2 only for
    // v1; Roformer is parked until the server upgrade.
};
const MDX_QUALITY = { segmentSize: 512, overlap: 0.5 };

const SYSTEM_TOOLS = [
    { key: 'ffmpeg', bin: 'ffmpeg', label: 'ffmpeg (audio extraction, package encode, frame sampling)', apt: 'ffmpeg' },
    { key: 'ffprobe', bin: 'ffprobe', label: 'ffprobe (video stream checks)', apt: 'ffmpeg' },
    { key: 'tesseract', bin: 'tesseract', label: 'tesseract (Mode 2 on-screen lyric OCR)', apt: 'tesseract-ocr' }
];
const VENV_TOOLS = [
    { key: 'ytdlp', bin: 'yt-dlp', label: 'yt-dlp (YouTube downloads)', pip: 'yt-dlp' },
    { key: 'audioseparator', bin: 'audio-separator', label: 'audio-separator (MDX separation)', pip: 'audio-separator[cpu]' },
    { key: 'demucs', bin: 'demucs', label: 'Demucs (alternative separation engine)', pip: 'demucs' },
    // The aligner is a library, not a binary: probed by its
    // site-packages module. It is ctc-forced-aligner, NOT the
    // spec's first choice aeneas: aeneas cannot build on Python
    // 3.14 (proven Dec 9, 2026; see lib/align.js).
    { key: 'aligner', module: 'ctc_forced_aligner', label: 'ctc-forced-aligner (known-lyrics alignment)', pip: 'ctc-forced-aligner' }
];

function venvBinDir(venvDir) {
    return path.join(venvDir, process.platform === 'win32' ? 'Scripts' : 'bin');
}

// A library-style venv tool is present when its module sits in
// the venv's site-packages (any python version dir).
function probeModule(venvDir, moduleName) {
    try {
        const libDir = path.join(venvDir, 'lib');
        for (const entry of fs.readdirSync(libDir)) {
            if (fs.existsSync(path.join(libDir, entry, 'site-packages', moduleName))) return true;
        }
    } catch (e) { /* no lib dir: not installed */ }
    return false;
}

function probeBin(file) {
    try {
        const r = spawnSync(file, ['--version'], { timeout: 8000, windowsHide: true, stdio: 'ignore' });
        return !(r && r.error);
    } catch (e) {
        return false;
    }
}

function systemInfo(dataDir) {
    let diskFreeGb = 0;
    try {
        const s = fs.statfsSync(dataDir || os.tmpdir());
        diskFreeGb = (s.bavail * s.bsize) / (1024 * 1024 * 1024);
    } catch (e) { /* unknown reads as 0 and fails the gate honestly */ }
    return {
        ramGb: os.totalmem() / (1024 * 1024 * 1024),
        cores: os.cpus().length,
        diskFreeGb
    };
}

function checkRequirements(info) {
    const unmet = [];
    if (!(info.ramGb >= REQUIREMENTS.ramGb)) unmet.push('RAM ' + info.ramGb.toFixed(1) + ' GB < ' + REQUIREMENTS.ramGb + ' GB');
    if (!(info.cores >= REQUIREMENTS.cores)) unmet.push('cores ' + info.cores + ' < ' + REQUIREMENTS.cores);
    if (!(info.diskFreeGb >= REQUIREMENTS.diskGb)) unmet.push('free disk ' + info.diskFreeGb.toFixed(1) + ' GB < ' + REQUIREMENTS.diskGb + ' GB');
    return { ok: unmet.length === 0, unmet, requirements: REQUIREMENTS };
}

// Positive-only probe caches (PR #228 semantics): a false/null
// result is re-probed on the next call.
function makeProbes(pythonBin = 'python3') {
    let venvOk = false;
    let pipKind = null;
    return {
        venvAvailable() {
            if (venvOk) return true;
            try {
                const r = spawnSync(pythonBin, ['-c', 'import ensurepip, venv'], { timeout: 8000, windowsHide: true, stdio: 'ignore' });
                venvOk = !r.error && r.status === 0;
            } catch (e) { venvOk = false; }
            return venvOk;
        },
        pipKind() {
            if (pipKind) return pipKind;
            try {
                const r = spawnSync(pythonBin, ['-m', 'pip', '--version'], { timeout: 8000, windowsHide: true, stdio: 'ignore' });
                if (!r.error && r.status === 0) pipKind = 'pip';
            } catch (e) { /* stays null */ }
            return pipKind;
        },
        reset() { venvOk = false; pipKind = null; }
    };
}

function probeTools({ venvDir, probes }) {
    const binDir = venvBinDir(venvDir);
    const tools = [];
    for (const def of SYSTEM_TOOLS) {
        tools.push({ key: def.key, label: def.label, where: 'system', available: probeBin(def.bin) });
    }
    for (const def of VENV_TOOLS) {
        const available = def.module ? probeModule(venvDir, def.module) : probeBin(path.join(binDir, def.bin));
        tools.push({ key: def.key, label: def.label, where: 'venv', available });
    }
    return {
        tools,
        venv: {
            dir: venvDir,
            exists: fs.existsSync(path.join(binDir, 'python')) || fs.existsSync(path.join(binDir, 'python.exe')),
            pythonVenvAvailable: probes.venvAvailable(),
            pip: probes.pipKind()
        }
    };
}

// The install plan, as data, so the panel can show it before
// anything runs and tests can pin its shape. Steps run in order;
// a step with kind 'manual' is never executed, it is advice.
function buildInstallPlan(report) {
    const steps = [];
    const manual = [];
    const missingSystem = report.tools.filter(t => t.where === 'system' && !t.available);
    for (const t of missingSystem) {
        const def = SYSTEM_TOOLS.find(d => d.key === t.key);
        manual.push('Install the ' + def.label + ' system package: sudo apt-get install -y ' + def.apt);
    }
    const missingVenv = report.tools.filter(t => t.where === 'venv' && !t.available);
    if (missingVenv.length) {
        if (!report.venv.exists && !report.venv.pythonVenvAvailable) {
            manual.push('Install Python venv support, then press Install again: sudo apt-get install -y python3 python3-venv');
            return { steps, manual, blocked: true };
        }
        if (!report.venv.exists) steps.push({ kind: 'venv', label: 'Create the Creator tools venv' });
        // One pip invocation per package keeps a single failure
        // from masking the rest; beartype goes LAST so its newer
        // version wins over audio-separator's <0.19 pin.
        const pkgs = [];
        for (const t of missingVenv) {
            const def = VENV_TOOLS.find(d => d.key === t.key);
            if (def && !pkgs.includes(def.pip)) pkgs.push(def.pip);
        }
        if (missingVenv.some(t => t.key === 'audioseparator')) pkgs.push('audioread');
        // Same undeclared-dependency pattern: ctc-forced-aligner
        // imports unidecode without declaring it (proven live on
        // PlexServer Dec 9, 2026: the first alignment run died on
        // ModuleNotFoundError until unidecode was installed).
        if (missingVenv.some(t => t.key === 'aligner')) pkgs.push('unidecode');
        pkgs.push('beartype>=0.23');
        for (const p of pkgs) steps.push({ kind: 'pip', label: 'pip install ' + p, pkg: p });
    }
    return { steps, manual, blocked: false };
}

function flattenRegistry(json) {
    const names = [];
    const walk = (node) => {
        if (!node || typeof node !== 'object') return;
        if (typeof node.filename === 'string') names.push(node.filename);
        for (const v of Object.values(node)) walk(v);
    };
    walk(json);
    return names;
}

// Resolve a model stem (name without extension) to the exact
// filename the installed registry carries. Null when absent.
function resolveModelFilename(registryJson, stem) {
    const want = String(stem).toLowerCase();
    for (const name of flattenRegistry(registryJson)) {
        const base = name.replace(/\.[^.]+$/, '').toLowerCase();
        if (base === want) return name;
    }
    return null;
}

function listModels(binPath, spawnSyncImpl = spawnSync) {
    const r = spawnSyncImpl(binPath, ['--list_models', '--list_format', 'json'], { timeout: 60000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    if (r.error || r.status !== 0) throw new Error('audio-separator --list_models failed: ' + (r.error ? r.error.message : 'exit ' + r.status));
    return JSON.parse(String(r.stdout));
}

// The separation invocation. env always hides the GPU
// (CUDA_VISIBLE_DEVICES empty): CPU-forced by proven necessity.
function buildSeparationCommand({ bin, modelFilename, input, outDir, modelDir, segmentSize, overlap }) {
    const argv = [input, '--model_filename', modelFilename, '--output_format', 'MP3', '--output_dir', outDir, '--model_file_dir', modelDir];
    if (/mdx/i.test(modelFilename)) {
        argv.push('--mdx_segment_size', String(segmentSize || MDX_QUALITY.segmentSize), '--mdx_overlap', String(overlap === undefined ? MDX_QUALITY.overlap : overlap));
    }
    return { bin, argv, env: { CUDA_VISIBLE_DEVICES: '' } };
}

function buildDemucsCommand({ bin, input, outDir, model = 'htdemucs_ft' }) {
    return {
        bin,
        argv: ['-n', model, '--two-stems=vocals', '-o', outDir, input],
        env: { CUDA_VISIBLE_DEVICES: '' }
    };
}

// Sequential install runner with a captured log; one install at
// a time. Mirrors the old panel's state shape.
class InstallRunner {
    constructor({ venvDir, pythonBin = 'python3' }) {
        this.venvDir = venvDir;
        this.pythonBin = pythonBin;
        this.state = null;
    }

    view() {
        if (!this.state) return null;
        const s = this.state;
        return { running: s.running, ok: s.ok, error: s.error || null, manual: s.manual || [], log: s.log.slice(-200), startedAt: s.startedAt, finishedAt: s.finishedAt || null };
    }

    start(plan) {
        if (this.state && this.state.running) return false;
        const state = this.state = {
            running: true, ok: false, error: null,
            manual: plan.manual || [], log: [],
            startedAt: new Date().toISOString(), finishedAt: null
        };
        const binDir = venvBinDir(this.venvDir);
        const venvPython = path.join(binDir, process.platform === 'win32' ? 'python.exe' : 'python');
        const runStep = (step) => new Promise((resolve) => {
            let cmd, args;
            if (step.kind === 'venv') { cmd = this.pythonBin; args = ['-m', 'venv', this.venvDir]; }
            else { cmd = venvPython; args = ['-m', 'pip', 'install', step.pkg]; }
            state.log.push('$ ' + cmd + ' ' + args.join(' '));
            const child = spawn(cmd, args, { windowsHide: true });
            const push = (d) => { for (const line of String(d).split(/\r?\n/)) if (line.trim()) state.log.push(line); };
            child.stdout.on('data', push);
            child.stderr.on('data', push);
            child.on('error', (e) => resolve(new Error(step.label + ': ' + e.message)));
            child.on('close', (code) => resolve(code === 0 ? null : new Error(step.label + ' exited with code ' + code)));
        });
        (async () => {
            for (const step of plan.steps) {
                const err = await runStep(step);
                if (err) { state.error = err.message; break; }
            }
            state.ok = !state.error;
            state.running = false;
            state.finishedAt = new Date().toISOString();
        })();
        return true;
    }
}

module.exports = {
    REQUIREMENTS, MODELS, MDX_QUALITY, SYSTEM_TOOLS, VENV_TOOLS,
    venvBinDir, systemInfo, checkRequirements, makeProbes, probeTools,
    buildInstallPlan, flattenRegistry, resolveModelFilename, listModels,
    buildSeparationCommand, buildDemucsCommand, InstallRunner
};
