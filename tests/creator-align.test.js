// The step-4 alignment boundary: ctc-forced-aligner sits behind
// lib/align.js (aeneas cannot build on Python 3.14 — proven Dec
// 9, 2026 — so the spec's own "nearest similar known-text
// aligner" rule applies). These tests pin the distribution of a
// flat aligned word stream onto the word-session lines: exact
// count match distributes by alignment, count mismatch falls
// back to even interpolation marked approximate, and count-in
// ("-") lines never consume aligned words.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const Align = require('../creator-service/lib/align.js');
const Creator = require('../creator-service/lib/creator.js');

test('tokenizeLine folds case and strips punctuation, keeping apostrophes', () => {
    assert.deepEqual(Align.tokenizeLine("Don't Stop, BELIEVIN'!"), ["don't", 'stop', "believin'"]);
    assert.deepEqual(Align.tokenizeLine('- - -'), []);
    assert.deepEqual(Align.tokenizeLine('well-known fact'), ['well', 'known', 'fact']);
});

test('applyAlignment distributes exact-count lines by the aligned times', () => {
    const session = Creator.createWordSession('First line here\nSecond line');
    const result = Align.applyAlignment(session, [
        { text: 'first', start: 1.0, end: 1.3 }, { text: 'line', start: 1.35, end: 1.6 }, { text: 'here', start: 1.65, end: 2.0 },
        { text: 'second', start: 3.0, end: 3.4 }, { text: 'line', start: 3.45, end: 3.8 }
    ]);
    assert.equal(result.stamped, 5);
    assert.equal(result.approximate, 0);
    assert.deepEqual(session.lines[0].words.map(w => w.start), [1.0, 1.35, 1.65]);
    assert.equal(session.lines[0].words[2].end, 2.0);
    assert.equal(session.lines[1].words[0].start, 3.0);
});

test('applyAlignment interpolates the words a token-count mismatch leaves over', () => {
    // "..." is a session word but not an aligner token, so line 1
    // has 4 words and 3 tokens: the first three words stamp
    // positionally and the leftover word is interpolated across
    // the slice's span, counted approximate.
    const session = Creator.createWordSession('One two ... three\nFive six');
    const result = Align.applyAlignment(session, [
        { text: 'one', start: 2.0, end: 2.5 }, { text: 'two', start: 2.6, end: 3.0 }, { text: 'three', start: 3.1, end: 3.6 },
        { text: 'five', start: 6.0, end: 6.4 }, { text: 'six', start: 6.5, end: 7.0 }
    ]);
    assert.equal(result.stamped, 5);
    assert.equal(result.approximate, 1);
    const line = session.lines[0];
    assert.equal(line.words[0].start, 2.0);
    assert.ok(Math.abs(line.words[3].start - 3.2) < 0.01, JSON.stringify(line.words));
    assert.equal(session.lines[1].words[0].start, 6.0);
});

test('count-in lines never consume aligned words', () => {
    const session = Creator.createWordSession('- - -\nReal words here');
    const result = Align.applyAlignment(session, [
        { text: 'real', start: 5.0, end: 5.3 }, { text: 'words', start: 5.4, end: 5.8 }, { text: 'here', start: 5.9, end: 6.3 }
    ]);
    assert.equal(result.stamped, 3);
    assert.equal(session.lines[0].words.every(w => w.start === null), true, 'count-in line stays unstamped');
    assert.equal(session.lines[1].words[0].start, 5.0);
});

test('buildAlignCommand carries the runner contract and model path', () => {
    const cmd = Align.buildAlignCommand({ python: '/venv/bin/python', runnerPath: '/svc/lib/align_runner.py', audioWav: 'a.wav', textFile: 't.txt', outJson: 'o.json', modelFile: '/m/aligner.onnx' });
    assert.equal(cmd.bin, '/venv/bin/python');
    assert.deepEqual(cmd.argv.slice(1), ['a.wav', 't.txt', 'o.json', '/m/aligner.onnx']);
    assert.ok(cmd.argv[0].endsWith('align_runner.py'));
});

test('runAlign reads the runner JSON output and rejects a failed run', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-align-'));
    const outJson = path.join(dir, 'aligned.json');
    // A stand-in runner: node -e writing the words JSON to the
    // OUT path (argv[3] of the command, per the runner contract).
    const writer = 'require("fs").writeFileSync(process.argv[2], JSON.stringify([{text:"hi",start:0.1,end:0.3}]))';
    const ok = await Align.runAlign({ bin: process.execPath, argv: ['-e', writer, 'pad', outJson] });
    assert.equal(ok.words.length, 1);
    assert.equal(ok.words[0].text, 'hi');
    await assert.rejects(Align.runAlign({ bin: 'false', argv: [] }), /Alignment failed/);
});

test('runAlign forwards the runner chunk announcements as progress', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-align-prog-'));
    const outJson = path.join(dir, 'aligned.json');
    // A stand-in runner speaking the chunk protocol: CHUNKS
    // once, CHUNK per finished chunk, then the words JSON.
    const talker = 'console.log("CHUNKS 3"); console.log("CHUNK 1"); console.log("noise line"); console.log("CHUNK 2"); console.log("CHUNK 3"); require("fs").writeFileSync(process.argv[2], "[]")';
    const seen = [];
    const ok = await Align.runAlign(
        { bin: process.execPath, argv: ['-e', talker, 'pad', outJson] },
        { onProgress: (done, total) => seen.push({ done, total }) }
    );
    assert.equal(ok.words.length, 0);
    assert.deepEqual(seen, [
        { done: 0, total: 3 },
        { done: 1, total: 3 },
        { done: 2, total: 3 },
        { done: 3, total: 3 }
    ], 'progress opens at 0 of the announced total and walks each chunk');
});

test('runAlign names the signal when the aligner is killed', async () => {
    // The Dec 9, 2026 OOM: the kernel killed the aligner child
    // and the old message read "exit null". The rejection must
    // say the process was killed, and by what.
    const suicide = 'process.kill(process.pid, "SIGKILL")';
    await assert.rejects(
        Align.runAlign({ bin: process.execPath, argv: ['-e', suicide] }),
        /killed by SIGKILL/
    );
});

test('the restored creator model round-trips an aligned session as enhanced LRC', () => {
    const session = Creator.createWordSession('Hello brave world');
    Align.applyAlignment(session, [
        { text: 'hello', start: 0.5, end: 0.8 }, { text: 'brave', start: 0.9, end: 1.2 }, { text: 'world', start: 1.3, end: 1.8 }
    ]);
    const lrc = Creator.buildEnhancedLrc(session).lrc;
    assert.ok(lrc.includes('<00:00.50>Hello'), lrc);
    const back = Creator.parseEnhancedLrc(lrc);
    assert.equal(back.lines[0].words[1].text, 'brave');
});

test('align_runner.py: plan_chunks caps multi-line chunk windows and write_slice clamps (review 4.1)', (t) => {
    const { spawnSync } = require('node:child_process');
    const probe = spawnSync('python3', ['-c', 'import wave'], { encoding: 'utf8' });
    if (probe.status !== 0) { t.skip('python3 not available'); return; }
    const script = `
import importlib.util, json, sys, wave, os
spec = importlib.util.spec_from_file_location('align_runner', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
lines = [' '.join(['word'] * 10) for _ in range(20)]
chunks = m.plan_chunks(lines, 240.0)
assert chunks[0][1] == 0.0 and abs(chunks[-1][2] - 240.0) < 1e-9
assert sum(len(c[0]) for c in chunks) == 20
m.MAX_CHUNK_SECONDS = 30.0
chunks = m.plan_chunks(lines, 240.0)
assert all((c[2] - c[1]) <= 30.0 + 1e-9 or len(c[0]) == 1 for c in chunks), [(len(c[0]), c[2] - c[1]) for c in chunks]
assert sum(len(c[0]) for c in chunks) == 20
os.makedirs(sys.argv[2], exist_ok=True)
with wave.open(os.path.join(sys.argv[2], 'a.wav'), 'wb') as w:
    w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000)
    w.writeframes(b'\\x00\\x00' * 16000)
m.write_slice(os.path.join(sys.argv[2], 'a.wav'), 2.0, 3.0, os.path.join(sys.argv[2], 'c.wav'))
with wave.open(os.path.join(sys.argv[2], 'c.wav'), 'rb') as w:
    assert w.getnframes() == 0, 'a slice starting past EOF clamps instead of raising'
print('ok')
`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-alignpy-'));
    const out = spawnSync('python3', ['-c', script, path.join(__dirname, '..', 'creator-service', 'lib', 'align_runner.py'), tmp], { encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr || out.stdout);
    assert.ok(out.stdout.includes('ok'));
});
