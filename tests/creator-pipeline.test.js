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

// A fake yt-dlp with the REAL tool's skip behaviour: asked
// to download onto an existing file without
// --force-overwrites, it reports "has already been
// downloaded" and writes nothing — the exact behaviour
// that silently kept Bruce's old song on Dec 10, 2026.
// The bytes it "downloads" come from ytdlp-content.txt
// beside the binary, so a test can change the video
// between runs; every argv is logged to ytdlp-argv.log.
function fakeYtdlp(root, bins) {
    const binDir = path.dirname(bins.ytdlp);
    fs.writeFileSync(path.join(binDir, 'ytdlp-content.txt'), 'OLD AUDIO');
    writeBin(binDir, 'yt-dlp', [
        'dir=$(dirname "$0")',
        'printf "%s\\n" "$@" >> "$dir/ytdlp-argv.log"',
        'dump=""; out=""; prev=""; force=""',
        'for a in "$@"; do',
        '  if [ "$prev" = "-o" ]; then out="$a"; fi',
        '  case "$a" in --dump-json) dump=1 ;; --force-overwrites) force=1 ;; esac',
        '  prev="$a"',
        'done',
        'if [ -n "$dump" ]; then echo \'{"id":"vid1","duration":200,"uploader":"Some Uploader","title":"Some Artist - Some Title"}\'; exit 0; fi',
        'target=$(printf "%s" "$out" | sed \'s/%(ext)s/mp4/\')',
        'if [ -f "$target" ] && [ -z "$force" ]; then echo "[download] $target has already been downloaded"; exit 0; fi',
        'cat "$dir/ytdlp-content.txt" > "$target"',
        'exit 0'
    ].join('\n'));
    return {
        setContent: (text) => fs.writeFileSync(path.join(binDir, 'ytdlp-content.txt'), text),
        argvLog: () => fs.readFileSync(path.join(binDir, 'ytdlp-argv.log'), 'utf8')
    };
}

test('re-download replaces the source and invalidates derived artifacts, keeping lyrics/timings/card', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-pipe-redl-'));
    const store = new JobStore(path.join(root, 'jobs'));
    const job = store.create({ mode: 1, artist: 'Test Artist', title: 'Test Song' });
    const bins = fakeBins(root);
    const yt = fakeYtdlp(root, bins);
    const pipeline = new Pipeline({
        store, bins, venvDir: path.join(root, 'venv'),
        modelDir: path.join(root, 'models'), alignRunnerPath: fakeAlignRunner(root)
    });
    const dir = store.dir(job.id);

    await pipeline.download(store.get(job.id), 'https://www.youtube.com/watch?v=first111111');
    assert.equal(fs.readFileSync(path.join(dir, 'source.mp4'), 'utf8'), 'OLD AUDIO');
    assert.equal(fs.readFileSync(path.join(dir, 'source.mp3'), 'utf8'), 'OLD AUDIO', 'the mp3 is extracted from the first raw');

    // Creative work lands, and derived artifacts pile up.
    const fresh0 = store.get(job.id);
    fresh0.lyrics = 'Hello brave world\nSecond line here';
    fresh0.timings = { lines: [{ text: 'Hello brave world', singer: 'both', words: [{ text: 'Hello', start: 1, end: 1.4 }] }] };
    fresh0.draft = fresh0.timings;
    fresh0.titleCard = { title: 'Test Song', artist: 'Test Artist', extraLine: '', bgColour: '#000000', textColour: '#ffffff', logoX: 0, logoY: 0, logoWidth: 72, useLogo: false };
    fresh0.separation = { mode: 'full', engine: 'mdx', model: 'X.onnx' };
    fresh0.files = Object.assign({}, fresh0.files, { instrumental: true, vocals: true });
    store.save(fresh0);
    for (const name of ['waveform.json', 'align.wav', 'align.txt', 'aligned.json', 'instrumental.mp3', 'vocals.mp3']) {
        fs.writeFileSync(path.join(dir, name), 'stale ' + name);
    }
    const timingsBefore = JSON.parse(JSON.stringify(fresh0.timings));
    const cardBefore = JSON.parse(JSON.stringify(fresh0.titleCard));

    yt.setContent('NEW AUDIO');
    await pipeline.download(store.get(job.id), 'https://www.youtube.com/watch?v=second22222');
    const fresh = store.get(job.id);
    assert.equal(fs.readFileSync(path.join(dir, 'source.mp4'), 'utf8'), 'NEW AUDIO', 'the raw source was replaced, not skipped');
    assert.equal(fs.readFileSync(path.join(dir, 'source.mp3'), 'utf8'), 'NEW AUDIO', 'the editor audio is the new song');
    assert.ok(fresh.stage.log.some(l => l.includes('replaced previous source')),
        'the stage log says the source was replaced: ' + fresh.stage.log.join(' | '));
    for (const name of ['waveform.json', 'align.wav', 'align.txt', 'aligned.json', 'instrumental.mp3', 'vocals.mp3']) {
        assert.equal(fs.existsSync(path.join(dir, name)), false, name + ' was invalidated');
    }
    assert.equal(fresh.files.instrumental, false, 'the stem flag went with the deleted stem');
    assert.equal(fresh.files.vocals, false);
    assert.equal(fresh.separation, null, 'the separation record described the old audio');
    assert.equal(fresh.lyrics, 'Hello brave world\nSecond line here', 'lyrics survive the swap');
    assert.deepEqual(fresh.timings, timingsBefore, 'timings survive the swap');
    assert.deepEqual(fresh.draft, timingsBefore, 'the draft survives the swap');
    assert.deepEqual(fresh.titleCard, cardBefore, 'the title card survives the swap');
    assert.ok(yt.argvLog().includes('--force-overwrites'), 'yt-dlp is told to force overwrites');
    assert.equal(fresh.videoFile, 'source.mp4');
    assert.equal(fresh.status, 'sourced');
});

test('mode 2 audio re-download replaces the slot source and the editor copy', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-pipe-redl2-'));
    const store = new JobStore(path.join(root, 'jobs'));
    const job = store.create({ mode: 2 });
    const bins = fakeBins(root);
    const yt = fakeYtdlp(root, bins);
    const pipeline = new Pipeline({
        store, bins, venvDir: path.join(root, 'venv'),
        modelDir: path.join(root, 'models'), alignRunnerPath: fakeAlignRunner(root)
    });
    const dir = store.dir(job.id);

    await pipeline.downloadSource(store.get(job.id), 'audio', 'https://www.youtube.com/watch?v=first111111');
    assert.equal(fs.readFileSync(path.join(dir, 'audiosrc.mp4'), 'utf8'), 'OLD AUDIO');
    assert.equal(fs.readFileSync(path.join(dir, 'source.mp3'), 'utf8'), 'OLD AUDIO', 'the editor copy is the first audio');
    fs.writeFileSync(path.join(dir, 'waveform.json'), 'stale waveform');

    yt.setContent('NEW AUDIO');
    await pipeline.downloadSource(store.get(job.id), 'audio', 'https://www.youtube.com/watch?v=second22222');
    const fresh = store.get(job.id);
    assert.equal(fs.readFileSync(path.join(dir, 'audiosrc.mp4'), 'utf8'), 'NEW AUDIO', 'the slot raw was replaced');
    assert.equal(fs.readFileSync(path.join(dir, 'audiosrc.mp3'), 'utf8'), 'NEW AUDIO');
    assert.equal(fs.readFileSync(path.join(dir, 'source.mp3'), 'utf8'), 'NEW AUDIO', 'the editor serves the new audio');
    assert.equal(fs.existsSync(path.join(dir, 'waveform.json')), false, 'the waveform cache was invalidated');
    assert.ok(fresh.stage.log.some(l => l.includes('replaced previous audiosrc source')),
        'the stage log names the replaced slot source: ' + fresh.stage.log.join(' | '));
});

test('mp3 upload does not collide in-place and re-upload invalidates derived artifacts', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-pipe-reup-'));
    const store = new JobStore(path.join(root, 'jobs'));
    const job = store.create({ mode: 1, artist: 'A', title: 'B' });
    const bins = fakeBins(root);
    // Guard ffmpeg against reading and writing the same path (which truncates the input in real ffmpeg).
    bins.ffmpeg = writeBin(path.join(root, 'fakebin'), 'ffmpeg',
        'for last; do :; done; prev=""; for a in "$@"; do if [ "$prev" = "-i" ]; then [ "$a" != "$last" ] || { echo "in-place collision: $a" >&2; exit 2; }; cp "$a" "$last"; fi; prev="$a"; done; exit 0');
    const pipeline = new Pipeline({
        store, bins, venvDir: path.join(root, 'venv'),
        modelDir: path.join(root, 'models'), alignRunnerPath: fakeAlignRunner(root)
    });
    const dir = store.dir(job.id);

    const first = path.join(root, 'first.mp4');
    fs.writeFileSync(first, 'OLD MP4');
    await pipeline.acceptUpload(store.get(job.id), { filename: 'first.mp4', path: first });
    let fresh = store.get(job.id);
    assert.ok(fs.existsSync(path.join(dir, 'source.mp4')));

    for (const name of ['waveform.json', 'align.wav', 'instrumental.mp3', 'vocals.mp3']) {
        fs.writeFileSync(path.join(dir, name), 'stale ' + name);
    }
    fresh.files.instrumental = true;
    fresh.files.vocals = true;
    fresh.separation = { mode: 'full', engine: 'mdx', model: 'x' };
    fresh.lyrics = 'Keep these lyrics';
    store.save(fresh);

    const second = path.join(root, 'second.mp3');
    fs.writeFileSync(second, 'NEW MP3');
    await pipeline.acceptUpload(store.get(job.id), { filename: 'second.mp3', path: second });
    fresh = store.get(job.id);

    assert.equal(fs.readFileSync(path.join(dir, 'source.mp3'), 'utf8'), 'NEW MP3');
    assert.equal(fs.existsSync(path.join(dir, 'source.mp4')), false, 'previous raw source removed');
    assert.equal(fs.existsSync(path.join(dir, 'source.upload.mp3')), false, 'staging temp removed');
    for (const name of ['waveform.json', 'align.wav', 'instrumental.mp3', 'vocals.mp3']) {
        assert.equal(fs.existsSync(path.join(dir, name)), false, name + ' was invalidated');
    }
    assert.equal(fresh.files.instrumental, false);
    assert.equal(fresh.files.vocals, false);
    assert.equal(fresh.separation, null);
    assert.equal(fresh.lyrics, 'Keep these lyrics');
});

test('download parses yt-dlp --dump-json metadata larger than 4000 bytes', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-pipe-bigjson-'));
    const store = new JobStore(path.join(root, 'jobs'));
    const job = store.create({ mode: 1 });
    const bins = fakeBins(root);
    const pad = 'x'.repeat(6000);
    bins.ytdlp = writeBin(path.join(root, 'fakebin'), 'yt-dlp', [
        'for a in "$@"; do',
        '  if [ "$a" = "--dump-json" ]; then',
        '    printf \'{"id":"big1","title":"Big Artist - Big Song","duration":210,"uploader":"Test","pad":"' + pad + '"}\\n\'',
        '    exit 0',
        '  fi',
        'done',
        'out=""; prev=""',
        'for a in "$@"; do if [ "$prev" = "-o" ]; then out="$a"; fi; prev="$a"; done',
        'printf "media" > "$(printf "%s" "$out" | sed "s/%(ext)s/mp4/")"',
        'exit 0'
    ].join('\n'));
    const pipeline = new Pipeline({
        store, bins, venvDir: path.join(root, 'venv'),
        modelDir: path.join(root, 'models'), alignRunnerPath: fakeAlignRunner(root)
    });
    await pipeline.download(store.get(job.id), 'https://www.youtube.com/watch?v=big12345678');
    const fresh = store.get(job.id);
    assert.equal(fresh.artist, 'Big Artist');
    assert.equal(fresh.title, 'Big Song');
    assert.equal(fresh.sourceMeta.durationSec, 210);
});

test('a running stage no longer clobbers concurrent user edits (review 2.4)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-pipe-'));
    const store = new JobStore(path.join(root, 'jobs'));
    const job = store.create({ mode: 1, artist: 'A', title: 'T' });
    const pipeline = new Pipeline({ store, bins: fakeBins(root), venvDir: path.join(root, 'venv'), alignRunnerPath: fakeAlignRunner(root) });
    const running = store.get(job.id);
    await pipeline.runStage(running, 'test-stage', async () => {
        running.status = 'working';
        // The user saves lyrics through the API mid-stage,
        // on their own freshly loaded copy.
        const userCopy = store.get(job.id);
        userCopy.lyrics = 'USER EDIT LYRICS';
        store.save(userCopy);
        // Stage logging and the stage's own field writes
        // must not overwrite that edit.
        pipeline.stageLog(running)('half-way there');
        running.status = 'stage-done';
    });
    const after = store.get(job.id);
    assert.equal(after.lyrics, 'USER EDIT LYRICS', 'the user edit survives the stage');
    assert.equal(after.status, 'stage-done', 'the stage its own writes still land');
    assert.equal(after.stage.running, false);
    assert.ok(after.stage.log.some((l) => l.includes('half-way there')), 'stage log lines persist');
});

test('separate claims the job stage lock synchronously, before queueing (review 2.4)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-pipe-'));
    const store = new JobStore(path.join(root, 'jobs'));
    const job = store.create({ mode: 1, artist: 'A', title: 'T' });
    fs.writeFileSync(path.join(store.dir(job.id), 'source.mp3'), 'audio');
    const pipeline = new Pipeline({ store, bins: fakeBins(root), venvDir: path.join(root, 'venv'), alignRunnerPath: fakeAlignRunner(root) });
    const pending = pipeline.separate(store.get(job.id), { mode: 'skip' });
    // No await yet: the claim must already be visible, or a
    // second stage could slip in behind the 202 response.
    const claimed = store.get(job.id);
    assert.equal(claimed.stage.running, true, 'stage is claimed synchronously');
    assert.equal(claimed.stage.name, 'separate');
    await assert.rejects(
        () => pipeline.runStage(store.get(job.id), 'align', async () => {}),
        /already running/,
        'a second stage is refused while the separation is queued'
    );
    await pending;
    const done = store.get(job.id);
    assert.equal(done.status, 'separated');
    assert.equal(done.stage.running, false, 'the claim is released when the separation lands');
});

test('separation and alignment clean up their temp artifacts (review 2.6)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-pipe-clean-'));
    const store = new JobStore(path.join(root, 'jobs'));
    const job = store.create({ mode: 1, artist: 'Test Artist', title: 'Test Song' });
    const pipeline = new Pipeline({
        store, bins: fakeBins(root), venvDir: path.join(root, 'venv'),
        modelDir: path.join(root, 'models'), alignRunnerPath: fakeAlignRunner(root)
    });
    const venvBin = path.join(root, 'venv', 'bin');
    fs.writeFileSync(path.join(venvBin, 'python'), '#!/bin/sh\nexec python3 "$@"\n', { mode: 0o755 });
    pipeline.modelRegistry = () => [{ filename: 'UVR-MDX-NET-Inst_HQ_3.onnx' }, { filename: 'UVR_MDXNET_KARA_2.onnx' }];
    const uploadPath = path.join(root, 'song.mp3');
    fs.writeFileSync(uploadPath, 'fake mp3 bytes');
    await pipeline.acceptUpload(job, { filename: 'song.mp3', path: uploadPath });
    await pipeline.separate(store.get(job.id), { mode: 'full', engine: 'mdx' });
    const dir = store.dir(job.id);
    assert.ok(fs.existsSync(path.join(dir, 'instrumental.mp3')), 'the stems were copied out');
    assert.equal(fs.existsSync(path.join(dir, 'separation')), false, 'the raw separation tree is removed');
    const fresh = store.get(job.id);
    fresh.lyrics = 'Hello brave world';
    store.save(fresh);
    await pipeline.align(fresh);
    assert.equal(store.get(job.id).status, 'aligned');
    assert.equal(fs.existsSync(path.join(dir, 'align.wav')), false, 'the aligner WAV is removed');
});

test('mode 2 sameSource: audio re-source refreshes the link, unlink clears the flag (review 2.5)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-pipe-m2-'));
    const store = new JobStore(path.join(root, 'jobs'));
    const job = store.create({ mode: 2 });
    const pipeline = new Pipeline({
        store, bins: fakeBins(root), venvDir: path.join(root, 'venv'),
        modelDir: path.join(root, 'models'), alignRunnerPath: fakeAlignRunner(root)
    });
    const dir = store.dir(job.id);
    fs.writeFileSync(path.join(dir, 'audiosrc.mp3'), 'audio v1');
    pipeline.setSlot(store.get(job.id), 'audio', { kind: 'upload', videoFile: 'v1.mp4', mp3: 'audiosrc.mp3' });
    pipeline.setSameSource(store.get(job.id), true);
    let fresh = store.get(job.id);
    assert.equal(fresh.mode2.timing.videoFile, 'v1.mp4');
    assert.equal(fresh.files.timingSource, true);
    // Re-source the audio: the linked timing descriptor must
    // follow the new audio, not the old one.
    fs.writeFileSync(path.join(dir, 'audiosrc.mp3'), 'audio v2');
    pipeline.setSlot(store.get(job.id), 'audio', { kind: 'upload', videoFile: 'v2.mp4', mp3: 'audiosrc.mp3' });
    fresh = store.get(job.id);
    assert.equal(fresh.mode2.timing.videoFile, 'v2.mp4', 'the linked timing descriptor refreshed on audio re-source');
    assert.equal(fresh.mode2.timing.linkedFromAudio, true);
    pipeline.setSameSource(store.get(job.id), false);
    fresh = store.get(job.id);
    assert.equal(fresh.mode2.timing, null);
    assert.equal(fresh.files.timingSource, false, 'unlinking clears files.timingSource');
});

test('multipart: a truncated body is rejected and its partial file removed (review 3.5)', async () => {
    const { Readable } = require('node:stream');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-mp-'));
    const boundary = 'TESTBOUNDARY';
    // No closing boundary: the stream just stops mid-file.
    const body = Buffer.from(
        '--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="a.mp3"\r\n\r\n' +
        'x'.repeat(500));
    const req = Readable.from([body]);
    req.headers = { 'content-type': 'multipart/form-data; boundary=' + boundary };
    await assert.rejects(() => parseMultipart(req, root), /Truncated multipart body/);
    await new Promise(r => setTimeout(r, 50));
    assert.deepEqual(fs.readdirSync(root).filter(f => f.startsWith('upload-')), [], 'the partial upload file is cleaned up');
});

// Dec 21, 2026: Bruce pasted a watch link that carried a
// YouTube radio mix (list=RD...&start_radio=1) as a job's
// audio source. The download stage handed the link to
// yt-dlp exactly as pasted, yt-dlp expanded the mix into a
// 557-item playlist, and the stage downloaded song after
// song, each overwriting the last, while the wizard sat on
// "Getting the Audio". The fix has two layers, both pinned
// here: the pasted link is reduced to the canonical watch
// URL of the one video it names before yt-dlp sees it, and
// every yt-dlp fetch carries --no-playlist.
test('watch and youtu.be links resolve to the same canonical single-video URL', () => {
    const { ytdlpProbeArgs, ytdlpDownloadArgs } = require('../creator-service/lib/pipeline.js');
    const canonical = 'https://www.youtube.com/watch?v=nf6-410RAys';
    assert.equal(Creator.canonicalWatchUrl('https://www.youtube.com/watch?v=nf6-410RAys&list=RDnf6-410RAys&start_radio=1'), canonical,
        'the offending mix-carrying paste reduces to the one video it names');
    assert.equal(Creator.canonicalWatchUrl('https://www.youtube.com/watch?v=nf6-410RAys'), canonical, 'a clean watch link is unchanged');
    assert.equal(Creator.canonicalWatchUrl('https://youtu.be/nf6-410RAys'), canonical, 'a youtu.be short link resolves to the same URL');
    assert.equal(Creator.canonicalWatchUrl('https://youtu.be/nf6-410RAys?list=RDnf6-410RAys'), canonical, 'a short link carrying a list drops it too');
    assert.equal(Creator.canonicalWatchUrl('https://www.youtube.com/playlist?list=RDnf6-410RAys'), '', 'a bare playlist names no video');
    assert.equal(Creator.isPlaylistOnlyUrl('https://www.youtube.com/playlist?list=RDnf6-410RAys'), true);
    assert.equal(Creator.isPlaylistOnlyUrl('https://www.youtube.com/watch?list=RDnf6-410RAys'), true, 'a watch link whose only payload is a list is playlist-only');
    assert.equal(Creator.isPlaylistOnlyUrl('https://www.youtube.com/watch?v=nf6-410RAys&list=RDnf6-410RAys&start_radio=1'), false, 'a video plus a list is the video');
    assert.equal(Creator.isPlaylistOnlyUrl('https://www.youtube.com/watch?v=nf6-410RAys'), false);
    assert.equal(Creator.isPlaylistOnlyUrl('https://example.com/playlist?list=RDnf6-410RAys'), false, 'not a YouTube link at all');
    assert.ok(ytdlpProbeArgs('URL').includes('--no-playlist'), 'the metadata probe carries --no-playlist');
    assert.ok(ytdlpDownloadArgs('OUT', 'URL').includes('--no-playlist'), 'the download carries --no-playlist');
    assert.equal(ytdlpProbeArgs('URL').at(-1), 'URL', 'the URL stays the last probe argument');
    assert.equal(ytdlpDownloadArgs('OUT', 'URL').at(-1), 'URL', 'the URL stays the last download argument');
});

test('a mix-carrying paste downloads only the one video it names (mode 1 and mode 2)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-pipe-mix-'));
    const store = new JobStore(path.join(root, 'jobs'));
    const bins = fakeBins(root);
    const yt = fakeYtdlp(root, bins);
    const pipeline = new Pipeline({
        store, bins, venvDir: path.join(root, 'venv'),
        modelDir: path.join(root, 'models'), alignRunnerPath: fakeAlignRunner(root)
    });
    const mixUrl = 'https://www.youtube.com/watch?v=nf6-410RAys&list=RDnf6-410RAys&start_radio=1';
    const canonical = 'https://www.youtube.com/watch?v=nf6-410RAys';

    const job1 = store.create({ mode: 1 });
    await pipeline.download(store.get(job1.id), mixUrl);
    assert.equal(store.get(job1.id).status, 'sourced');

    const job2 = store.create({ mode: 2 });
    await pipeline.downloadSource(store.get(job2.id), 'audio', mixUrl);
    assert.equal(store.get(job2.id).status, 'sourced');

    const log = yt.argvLog();
    const urlArgs = log.split('\n').filter(l => l.startsWith('http'));
    assert.equal(urlArgs.length, 4, 'probe + download for each of the two fetches:\n' + log);
    assert.ok(urlArgs.every(l => l === canonical), 'every yt-dlp call got the canonical single-video URL:\n' + log);
    assert.equal(log.split('\n').filter(l => l === '--no-playlist').length, 4, 'every yt-dlp call carried --no-playlist:\n' + log);
    assert.ok(!log.includes('list='), 'the playlist parameters never reached yt-dlp:\n' + log);
    assert.ok(store.get(job1.id).stage.log.some(l => l.includes('fetching just the one video')),
        'the stage log says the playlist was ignored: ' + store.get(job1.id).stage.log.join(' | '));
});

test('a bare playlist link fails fast with the single-video error and never reaches yt-dlp', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-pipe-playlist-'));
    const store = new JobStore(path.join(root, 'jobs'));
    const job = store.create({ mode: 1 });
    const bins = fakeBins(root);
    fakeYtdlp(root, bins);
    const pipeline = new Pipeline({
        store, bins, venvDir: path.join(root, 'venv'),
        modelDir: path.join(root, 'models'), alignRunnerPath: fakeAlignRunner(root)
    });
    await assert.rejects(
        pipeline.download(store.get(job.id), 'https://www.youtube.com/playlist?list=RDnf6-410RAys'),
        /That link is a playlist, not a single video\. Paste the link to the one video you want\./);
    const fresh = store.get(job.id);
    assert.match(fresh.stage.error, /playlist, not a single video/, 'the stage error carries the message');
    assert.equal(fs.existsSync(path.join(path.dirname(bins.ytdlp), 'ytdlp-argv.log')), false, 'yt-dlp never ran');
    assert.notEqual(fresh.status, 'sourced');
});

test('multipart: an oversize header block is rejected (review 3.5)', async () => {
    const { Readable } = require('node:stream');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-mp-'));
    const boundary = 'TESTBOUNDARY';
    const body = Buffer.from('--' + boundary + '\r\nX-Pad: ' + 'y'.repeat(20 * 1024));
    const req = Readable.from([body]);
    req.headers = { 'content-type': 'multipart/form-data; boundary=' + boundary };
    await assert.rejects(() => parseMultipart(req, root), /headers are too large/);
});
