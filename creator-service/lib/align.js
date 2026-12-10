// The alignment boundary: known lyrics in, draft word timings
// out. The editor and the job never know which engine produced
// the draft.
//
// Engine history (Dec 9, 2026): the spec's first choice was
// aeneas, with an explicit gate — prove it runs on the
// PlexServer's Python 3.14 before building on it. It could not:
// aeneas 1.7.3's build needs numpy.distutils (removed in
// numpy 2; numpy <2 has no Python 3.14 wheels), and the
// aeneas-ng fork's build fails linking its Festival wrapper
// without Festival system libraries. The substitute behind this
// boundary is ctc-forced-aligner (ONNX CTC forced alignment of
// known text — the same job class, no transcription), proven
// to install and import on the box's Python 3.14 the same day;
// it runs via lib/align_runner.py in the toolchain venv.
// The runner aligns in ~40-second chunks (a whole-song pass
// OOM-killed the service on Dec 9, 2026 — see the runner's
// header) and announces chunk progress on stdout, which
// runAlign forwards to its onProgress callback.
//
// The mapping back to the job's words is positional with a
// normalization-aware check: the aligner emits a flat word
// stream for the whole text, so the stream is distributed over
// the lyric lines by each line's token count. Words whose token
// counts disagree get interpolated times and are counted in
// the result's `approximate` tally — the draft is a draft, and
// the sync editor is where it is corrected.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const Creator = require('./creator.js');
const Editor = require('./editor.js');

// The count-in test lives in editor.js (v0.8.12, review
// 5.5); this module used to carry an identical private copy.
const isCountInLine = Editor.isCountInLine;

// Approximate the aligner's tokenization (it lowercases and
// strips punctuation during normalization): split on whitespace
// and drop tokens that carry no letters or digits.
function tokenizeLine(text) {
    return String(text || '')
        .toLowerCase()
        .split(/[\s-]+/)
        .map(w => w.replace(/[^\p{L}\p{N}']/gu, ''))
        .filter(w => /[\p{L}\p{N}]/u.test(w));
}



// Distribute the flat aligned stream over the session's lines.
// Mutates the session (a Creator.createWordSession result) and
// returns { stamped, approximate }.
function applyAlignment(session, alignedWords) {
    let cursor = 0;
    let stamped = 0;
    let approximate = 0;
    const total = alignedWords.length;
    session.lines.forEach((line, li) => {
        if (isCountInLine(line.text)) {
            // Count-in lines are never aligned (spec: excluded);
            // their window is set in the editor / Start Sync.
            return;
        }
        const tokens = tokenizeLine(line.text);
        const slice = alignedWords.slice(cursor, cursor + tokens.length);
        cursor += tokens.length;
        if (slice.length === tokens.length && tokens.length === line.words.length) {
            line.words.forEach((word, wi) => {
                word.start = Math.round(slice[wi].start * 100) / 100;
                word.end = Math.round(slice[wi].end * 100) / 100;
                stamped++;
            });
        } else {
            // Token counts disagree (the aligner merged or split
            // something): stamp what lines up positionally and
            // interpolate the rest across the slice's span.
            const spanStart = slice.length ? slice[0].start : null;
            const spanEnd = slice.length ? slice[slice.length - 1].end : null;
            line.words.forEach((word, wi) => {
                const a = slice[wi];
                if (a) {
                    word.start = Math.round(a.start * 100) / 100;
                    word.end = Math.round(a.end * 100) / 100;
                    stamped++;
                } else if (spanStart !== null && spanEnd !== null && line.words.length > 1) {
                    const t = spanStart + (spanEnd - spanStart) * (wi / line.words.length);
                    word.start = Math.round(t * 100) / 100;
                    word.end = Math.round((t + 0.2) * 100) / 100;
                    approximate++;
                }
            });
        }
    });
    return { stamped, approximate, consumed: cursor, provided: total };
}

// Build the runner invocation. The runner is a Python script
// executed by the toolchain venv's python; tests substitute a
// fake runner via the runnerPath option.
function buildAlignCommand({ python, runnerPath, audioWav, textFile, outJson, modelFile }) {
    return {
        bin: python,
        argv: [runnerPath, audioWav, textFile, outJson, modelFile],
        env: { CUDA_VISIBLE_DEVICES: '' }
    };
}

function runAlign(command, { timeoutMs = 30 * 60 * 1000, onProgress } = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(command.bin, command.argv, {
            env: Object.assign({}, process.env, command.env || {}),
            windowsHide: true
        });
        let out = '';
        let err = '';
        // The runner aligns in chunks and announces them on
        // stdout (CHUNKS <n> once, CHUNK <k> per finished chunk);
        // parse complete lines as they stream in and forward
        // them as { done, total } progress. Runners that print
        // nothing simply never report progress — nothing is
        // fabricated for them.
        let pending = '';
        let chunkTotal = 0;
        const onLine = (line) => {
            const m = /^(CHUNKS|CHUNK) (\d+)$/.exec(line.trim());
            if (!m || !onProgress) return;
            if (m[1] === 'CHUNKS') { chunkTotal = Number(m[2]); if (chunkTotal > 0) onProgress(0, chunkTotal); }
            else if (chunkTotal > 0) onProgress(Math.min(Number(m[2]), chunkTotal), chunkTotal);
        };
        const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Alignment timed out')); }, timeoutMs);
        child.stdout.on('data', (d) => {
            const s = String(d);
            out += s;
            pending += s;
            let nl;
            while ((nl = pending.indexOf('\n')) >= 0) { onLine(pending.slice(0, nl)); pending = pending.slice(nl + 1); }
        });
        child.stderr.on('data', (d) => { err += d; });
        child.on('error', (e) => { clearTimeout(timer); reject(e); });
        child.on('close', (code, signal) => {
            clearTimeout(timer);
            if (pending) { onLine(pending); pending = ''; }
            // A killed child closes with a null code and the
            // signal set; name it, so the stage log says what
            // actually happened (on the show box a SIGKILL here
            // is the kernel out-of-memory killer — see the
            // runner's chunking note).
            if (signal) return reject(new Error('Alignment failed: the aligner process was killed by ' + signal + (err ? ': ' + err.slice(-400) : '')));
            if (code !== 0) return reject(new Error('Alignment failed (exit ' + code + '): ' + err.slice(-400)));
            try {
                const words = JSON.parse(fs.readFileSync(command.argv[3], 'utf8'));
                resolve({ words, log: out.trim() });
            } catch (e) {
                reject(new Error('Alignment produced no readable result: ' + e.message));
            }
        });
    });
}

const RUNNER_PATH = path.join(__dirname, 'align_runner.py');

module.exports = { tokenizeLine, isCountInLine, applyAlignment, buildAlignCommand, runAlign, RUNNER_PATH };
