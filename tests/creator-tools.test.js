// Standalone Creator tool dependencies (Creator rebuild step 3).
// Pins the Dec 9, 2026 live lessons inside the standalone
// service: the pip plan carries audio-separator[cpu] + audioread
// + a final beartype>=0.23 (the Roformer fix), model names are
// resolved from the tool's own registry (the .onnx spelling, not
// the rejected .ckpt), separations are CPU-forced with the MDX
// quality defaults Bruce A/B-verified (512 / 0.5), venv probes
// cache only positives, and the install gate refuses a machine
// below the minimums.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Tools = require('../creator-service/lib/tools.js');

function fakeReport({ systemAvailable = true, venvToolsAvailable = false, venvExists = true, pythonVenv = true } = {}) {
    const tools = [];
    for (const d of Tools.SYSTEM_TOOLS) tools.push({ key: d.key, label: d.label, where: 'system', available: systemAvailable });
    for (const d of Tools.VENV_TOOLS) tools.push({ key: d.key, label: d.label, where: 'venv', available: venvToolsAvailable });
    return { tools, venv: { dir: '/x/venv', exists: venvExists, pythonVenvAvailable: pythonVenv, pip: 'pip' } };
}

test('install plan: audio-separator[cpu], then audioread, beartype>=0.23 last', () => {
    const plan = Tools.buildInstallPlan(fakeReport());
    const pkgs = plan.steps.filter(s => s.kind === 'pip').map(s => s.pkg);
    assert.ok(pkgs.includes('audio-separator[cpu]'), 'the [cpu] extra rides along: ' + pkgs.join(','));
    assert.ok(pkgs.includes('audioread'), 'audioread is installed explicitly');
    assert.ok(pkgs.includes('ctc-forced-aligner'), 'the aligner is in the plan (aeneas cannot build on Python 3.14)');
    assert.ok(pkgs.includes('unidecode'), 'unidecode rides along: the aligner imports it without declaring it');
    assert.equal(pkgs[pkgs.length - 1], 'beartype>=0.23', 'beartype upgrade is the final step so it wins the pin fight');
    assert.equal(plan.blocked, false);
    assert.deepEqual(plan.manual, []);
});

test('install plan: missing system tools become manual apt notes, never steps', () => {
    const plan = Tools.buildInstallPlan(fakeReport({ systemAvailable: false, venvToolsAvailable: true }));
    assert.equal(plan.steps.length, 0);
    assert.equal(plan.manual.length, Tools.SYSTEM_TOOLS.length);
    assert.ok(plan.manual.every(m => m.includes('sudo apt-get install -y')));
    assert.ok(plan.manual.some(m => m.includes('tesseract-ocr')));
});

test('install plan: no venv and no python3-venv blocks with the apt note (and no steps)', () => {
    const plan = Tools.buildInstallPlan(fakeReport({ venvExists: false, pythonVenv: false }));
    assert.equal(plan.blocked, true);
    assert.equal(plan.steps.length, 0);
    assert.ok(plan.manual.some(m => m.includes('python3-venv')));
});

test('install plan: everything present means no steps', () => {
    const plan = Tools.buildInstallPlan(fakeReport({ venvToolsAvailable: true }));
    assert.deepEqual(plan.steps, []);
});

test('model resolution: the registry spelling wins over the hardcoded one', () => {
    const registry = {
        MDX: { 'UVR-MDX-NET-Inst_HQ_3': { filename: 'UVR-MDX-NET-Inst_HQ_3.onnx' } },
        'Mel Band Roformer': { Karaoke: { filename: 'mel_band_roformer_karaoke_becruily.ckpt' } }
    };
    assert.equal(Tools.resolveModelFilename(registry, 'UVR-MDX-NET-Inst_HQ_3'), 'UVR-MDX-NET-Inst_HQ_3.onnx');
    assert.equal(Tools.resolveModelFilename(registry, 'mel_band_roformer_karaoke_becruily'), 'mel_band_roformer_karaoke_becruily.ckpt');
    assert.equal(Tools.resolveModelFilename(registry, 'no-such-model'), null);
});

test('separation command: CPU-forced env and the A/B-verified MDX quality defaults', () => {
    const cmd = Tools.buildSeparationCommand({
        bin: '/venv/bin/audio-separator', modelFilename: 'UVR-MDX-NET-Inst_HQ_3.onnx',
        input: '/job/source.mp3', outDir: '/job/sep', modelDir: '/data/models'
    });
    assert.equal(cmd.env.CUDA_VISIBLE_DEVICES, '');
    const joined = cmd.argv.join(' ');
    assert.ok(joined.includes('--mdx_segment_size 512'), joined);
    assert.ok(joined.includes('--mdx_overlap 0.5'), joined);
    assert.ok(joined.includes('--model_filename UVR-MDX-NET-Inst_HQ_3.onnx'), joined);
    const roformer = Tools.buildSeparationCommand({
        bin: '/venv/bin/audio-separator', modelFilename: 'mel_band_roformer_karaoke_becruily.ckpt',
        input: '/job/source.mp3', outDir: '/job/sep', modelDir: '/data/models'
    });
    assert.ok(!roformer.argv.join(' ').includes('--mdx_'), 'Roformer runs carry no MDX flags');
    assert.equal(roformer.env.CUDA_VISIBLE_DEVICES, '');
});

test('requirements gate: below-minimum machines are named honestly', () => {
    const bad = Tools.checkRequirements({ ramGb: 3.8, cores: 2, diskFreeGb: 73 });
    assert.equal(bad.ok, false);
    assert.ok(bad.unmet.some(u => u.includes('RAM')));
    const good = Tools.checkRequirements({ ramGb: 7.2, cores: 12, diskFreeGb: 689 });
    assert.equal(good.ok, true);
});

test('venv probes cache only positive results (the PR #228 lesson)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-probe-'));
    const marker = path.join(dir, 'venv-ok');
    const fakePython = path.join(dir, 'python3');
    fs.writeFileSync(fakePython, '#!/bin/sh\nif [ -f "' + marker + '" ]; then exit 0; fi\nexit 1\n', { mode: 0o755 });
    const probes = Tools.makeProbes(fakePython);
    assert.equal(probes.venvAvailable(), false);
    fs.writeFileSync(marker, 'x');
    // A cached-false probe would keep answering false here (the
    // Dec 9 live symptom); the positive-only cache re-probes.
    assert.equal(probes.venvAvailable(), true);
    fs.rmSync(dir, { recursive: true, force: true });
});
