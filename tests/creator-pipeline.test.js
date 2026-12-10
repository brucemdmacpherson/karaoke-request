// Step 4 end-to-end with fake tool binaries: the pipeline's
// stage flow (upload -> separation -> alignment) against the
// real job store, plus the multipart parser the upload route
// uses. The fake ffmpeg "converts" by copying, the fake
// audio-separator writes (Instrumental)/(Vocals) stems, and the
// fake align runner emits word stamps for the known lyrics —
// the real tools' behavior is Bruce's live verdict, these tests
// pin the plumbing.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { JobStore } = require('../creator-service/lib/jobs.js');
const { Pipeline } = require('../creator-service/lib/pipeline.js');
const { parseMultipart } = require('../creator-service/lib/multipart.js');
const Creator = require('../creator-service/lib/creator.js');

function writeBin(dir, name, body) {
    const p = path.join(dir, name);
    fs.writeFileSync(p, '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
    return p;
}

function fakeBins(root) {
    const binDir = path.join(root, 'fakebin');
    fs.mkdirSync(binDir, { recursive: true });
    // ffmpeg: copy the -i input to the last argument.
    const ffmpeg = writeBin(binDir, 'ffmpeg', 'for last; do :; done; prev=""; for a in "$@"; do if [ "$prev" = "-i" ]; then cp "$a" "$last"; fi; prev="$a"; done; exit 0');
    // ffprobe: report a video stream only for .mp4 inputs.
    const ffprobe = writeBin(binDir, 'ffprobe', 'for last; do :; done; case "$last" in *.mp4) echo video;; *) echo audio;; esac; exit 0');
    const venvBin = path.join(root, 'venv', 'bin');
    fs.mkdirSync(venvBin, { recursive: true });
    // audio-separator: parse --output_dir and write the two stems.
    writeBin(venvBin, 'audio-separator', 'out=""; prev=""; for a in "$@"; do if [ "$prev" = "--output_dir" ]; then out="$a"; fi; prev="$a"; done; printf x > "$out/source_(Instrumental)_UVR-MDX-NET-Inst_HQ_3.mp3"; printf y > "$out/source_(Vocals)_UVR-MDX-NET-Inst_HQ_3.mp3"; exit 0');
    writeBin(venvBin, 'python', 'exit 0');
    return {
        ffmpeg, ffprobe,
        ytdlp: path.join(binDir, 'yt-dlp'),
        audioSeparator: path.join(venvBin, 'audio-separator'),
        demucs: path.join(venvBin, 'demucs'),
        venvPython: path.join(venvBin, 'python')
    };
}

function fakeAlignRunner(root) {
    // argv: AUDIO TEXT OUT MODEL -> stamps every token 0.25s apart.
    const p = path.join(root, 'fake-align-runner.py');
    fs.writeFileSync(p, [
        'import json, sys',
        'words = []',
        't = 1.0',
        'for line in open(sys.argv[2]):',
        '    for tok in line.split():',
        '        words.append({"text": tok, "start": t, "end": t + 0.2})',
        '        t += 0.25',
        'json.dump(words, open(sys.argv[3], "w"))'
    ].join('\n'));
    return p;
}

async function waitFor(store, id, pred, ms = 8000) {
    const start = Date.now();
    while (Date.now() - start < ms) {
        const job = store.get(id);
        if (pred(job)) return job;
        await new Promise(r => setTimeout(r, 50));
    }
    throw new Error('Timed out waiting for the job stage');
}

test('upload -> separate (MDX) -> align produces a draft session', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-pipe-'));
    const store = new JobStore(path.join(root, 'jobs'));
    const job = store.create({ mode: 1, artist: 'Test Artist', title: 'Test Song' });
    const pipeline = new Pipeline({
        store,
        bins: fakeBins(root),
        venvDir: path.join(root, 'venv'),
        modelDir: path.join(root, 'models'),
        alignRunnerPath: fakeAlignRunner(root)
    });
    // The fake runner is Python; the pipeline runs it with the
    // venv python, so point that at a shell wrapper that execs
    // the system python3.
    const venvBin = path.join(root, 'venv', 'bin');
    fs.writeFileSync(path.join(venvBin, 'python'), '#!/bin/sh\nexec python3 "$@"\n', { mode: 0o755 });
    pipeline.modelRegistry = () => [{ filename: 'UVR-MDX-NET-Inst_HQ_3.onnx' }, { filename: 'UVR_MDXNET_KARA_2.onnx' }];

    const uploadPath = path.join(root, 'song.mp3');
    fs.writeFileSync(uploadPath, 'fake mp3 bytes');
    await pipeline.acceptUpload(job, { filename: 'song.mp3', path: uploadPath });
    let fresh = store.get(job.id);
    assert.equal(fresh.status, 'sourced');
    assert.equal(fresh.files.source, true);
    assert.ok(fs.existsSync(path.join(store.dir(job.id), 'source.mp3')));

    await pipeline.separate(fresh, { mode: 'full', engine: 'mdx' });
    fresh = store.get(job.id);
    assert.equal(fresh.status, 'separated');
    assert.equal(fresh.separation.model, 'UVR-MDX-NET-Inst_HQ_3.onnx');
    assert.equal(fresh.files.vocals, true);
    assert.ok(fs.existsSync(path.join(store.dir(job.id), 'instrumental.mp3')));

    fresh.lyrics = '- - -\nHello brave world\nSecond line here';
    store.save(fresh);
    await pipeline.align(fresh);
    fresh = store.get(job.id);
    assert.equal(fresh.status, 'aligned');
    assert.ok(fresh.draft, 'a draft word session exists');
    assert.equal(fresh.draft.lines.length, 3);
    assert.equal(fresh.draft.lines[0].words.every(w => w.start === null), true, 'count-in line unstamped');
    assert.equal(fresh.draft.lines[1].words[0].start, 1.0);
    assert.equal(fresh.alignInfo.engine, 'ctc-forced-aligner');
    const lrc = Creator.buildEnhancedLrc(fresh.timings).lrc;
    assert.ok(lrc.includes('Hello'), lrc);
});

test('skip separation aligns against the source audio', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-pipe-skip-'));
    const store = new JobStore(path.join(root, 'jobs'));
    const job = store.create({ mode: 1 });
    const pipeline = new Pipeline({
        store, bins: fakeBins(root), venvDir: path.join(root, 'venv'),
        modelDir: path.join(root, 'models'), alignRunnerPath: fakeAlignRunner(root)
    });
    const venvBin = path.join(root, 'venv', 'bin');
    fs.writeFileSync(path.join(venvBin, 'python'), '#!/bin/sh\nexec python3 "$@"\n', { mode: 0o755 });
    const uploadPath = path.join(root, 'karaoke.mp3');
    fs.writeFileSync(uploadPath, 'bytes');
    await pipeline.acceptUpload(job, { filename: 'karaoke.mp3', path: uploadPath });
    await pipeline.separate(store.get(job.id), { mode: 'skip', engine: 'mdx' });
    const fresh = store.get(job.id);
    assert.equal(fresh.separation.mode, 'skip');
    assert.equal(fresh.files.vocals, false);
    fresh.lyrics = 'One two';
    store.save(fresh);
    await pipeline.align(fresh);
    assert.equal(store.get(job.id).alignInfo.alignedAgainst, 'source.mp3');
});

function fakeChunkAlignRunner(root) {
    // Like fakeAlignRunner, but speaks the real runner's chunk
    // progress protocol on stdout: CHUNKS <n> once, then
    // CHUNK <k> per finished chunk.
    const p = path.join(root, 'fake-chunk-align-runner.py');
    fs.writeFileSync(p, [
        'import json, sys',
        'print("CHUNKS 2", flush=True)',
        'words = []',
        't = 1.0',
        'lines = open(sys.argv[2]).read().splitlines()',
        'half = (len(lines) + 1) // 2',
        'for ci, part in enumerate([lines[:half], lines[half:]]):',
        '    for line in part:',
        '        for tok in line.split():',
        '            words.append({"text": tok, "start": t, "end": t + 0.2})',
        '            t += 0.25',
        '    print("CHUNK %d" % (ci + 1), flush=True)',
        'json.dump(words, open(sys.argv[3], "w"))'
    ].join('\n'));
    return p;
}

test('align reports the aligner chunk progress on the stage', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-pipe-alignprog-'));
    const store = new JobStore(path.join(root, 'jobs'));
    const job = store.create({ mode: 1 });
    const pipeline = new Pipeline({
        store, bins: fakeBins(root), venvDir: path.join(root, 'venv'),
        modelDir: path.join(root, 'models'), alignRunnerPath: fakeChunkAlignRunner(root)
    });
    const venvBin = path.join(root, 'venv', 'bin');
    fs.writeFileSync(path.join(venvBin, 'python'), '#!/bin/sh\nexec python3 "$@"\n', { mode: 0o755 });
    const uploadPath = path.join(root, 'karaoke.mp3');
    fs.writeFileSync(uploadPath, 'bytes');
    await pipeline.acceptUpload(job, { filename: 'karaoke.mp3', path: uploadPath });
    await pipeline.separate(store.get(job.id), { mode: 'skip', engine: 'mdx' });
    const fresh = store.get(job.id);
    fresh.lyrics = 'One two\nThree four';
    store.save(fresh);
    // Record every progress patch the stage persists, in order:
    // the runner announces 2 chunks, so the stage must walk
    // 0/2 -> 1/2 -> 2/2 as they complete.
    const seen = [];
    const origSetStage = pipeline.setStage.bind(pipeline);
    pipeline.setStage = (j, patch) => { if (patch.progress) seen.push(patch.progress); return origSetStage(j, patch); };
    await pipeline.align(fresh);
    assert.deepEqual(seen, [
        { done: 0, total: 2 },
        { done: 1, total: 2 },
        { done: 2, total: 2 }
    ], 'progress walks the announced chunks in order');
    assert.deepEqual(store.get(job.id).stage.progress, { done: 2, total: 2 }, 'the finished stage keeps the completed progress');
    assert.equal(store.get(job.id).status, 'aligned');
});

test('multipart parser streams the file part and collects fields', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-mp-'));
    const boundary = '----test-boundary-42';
    const fileBytes = Buffer.from('x'.repeat(5000));
    const body = Buffer.concat([
        Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="note"\r\n\r\nhello\r\n'),
        Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="my song.mp3"\r\nContent-Type: audio/mpeg\r\n\r\n'),
        fileBytes,
        Buffer.from('\r\n--' + boundary + '--\r\n')
    ]);
    const server = http.createServer(async (req, res) => {
        try {
            const out = await parseMultipart(req, root);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ note: out.fields.note, size: out.file.size, name: out.file.filename, saved: fs.readFileSync(out.file.path).length }));
        } catch (e) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: e.message }));
        }
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const result = await new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: '/up', method: 'POST', headers: { 'Content-Type': 'multipart/form-data; boundary=' + boundary, 'Content-Length': body.length } }, (res) => {
            let data = '';
            res.on('data', c => data += c);
            res.on('end', () => resolve(JSON.parse(data)));
        });
        req.on('error', reject);
        // Send in small chunks so boundaries split across reads.
        let off = 0;
        const step = () => {
            if (off >= body.length) return req.end();
            req.write(body.slice(off, off + 997));
            off += 997;
            setImmediate(step);
        };
        step();
    });
    server.close();
    assert.equal(result.note, 'hello');
    assert.equal(result.name, 'my song.mp3');
    assert.equal(result.size, 5000);
    assert.equal(result.saved, 5000);
});
