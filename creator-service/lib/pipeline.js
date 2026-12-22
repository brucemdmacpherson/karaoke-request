// Mode 1 pipeline: source -> separation -> alignment, as job
// stages on the standalone service. Every stage is a spawned
// tool boundary (yt-dlp, ffmpeg, audio-separator / Demucs, the
// alignment runner); the stage state and a log tail live on the
// job record so the page can poll honestly. Separations are
// serialized across jobs (one at a time: the box's CPU is the
// show machine's sibling, not a render farm).
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const Creator = require('./creator.js');
const Tools = require('./tools.js');
const Align = require('./align.js');
const Extract = require('./extract.js');
const Offset = require('./offset.js');

function spawnCapture(bin, argv, { env, timeoutMs = 30 * 60 * 1000, maxBytes = 4000, onLine } = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(bin, argv, { env: Object.assign({}, process.env, env || {}), windowsHide: true });
        let tail = '';
        const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(bin + ' timed out')); }, timeoutMs);
        const push = (d) => {
            const text = String(d);
            tail = (tail + text).slice(-maxBytes);
            if (onLine) for (const line of text.split(/\r?\n/)) if (line.trim()) onLine(line.trim());
        };
        child.stdout.on('data', push);
        child.stderr.on('data', push);
        child.on('error', (e) => { clearTimeout(timer); reject(e); });
        child.on('close', (code) => {
            clearTimeout(timer);
            if (code === 0) resolve(tail);
            else reject(new Error(bin + ' exited with code ' + code + ': ' + tail.slice(-300)));
        });
    });
}

// The yt-dlp argument lists for the two user-URL fetches
// (the metadata probe and the download itself), built in
// one place so the tests can pin them: both carry
// --no-playlist, the belt to canonicalWatchUrl's braces —
// even a URL that somehow still names a playlist fetches
// only the single video in front of it, never the list.
function ytdlpProbeArgs(url) {
    return ['--js-runtimes', 'node:' + process.execPath, '--dump-json', '--no-warnings', '--no-playlist', url];
}

function ytdlpDownloadArgs(outTemplate, url) {
    return [
        '--js-runtimes', 'node:' + process.execPath,
        '-f', 'bv*+ba/b', '--no-warnings', '--no-playlist', '--force-overwrites',
        '-o', outTemplate, url
    ];
}

class Pipeline {
    constructor({ store, bins, venvDir, modelDir, alignRunnerPath, ocrBoundary, decodePcm }) {
        this.store = store;
        this.bins = bins; // { ytdlp, ffmpeg, ffprobe, audioSeparator, demucs, venvPython, tesseract? }
        this.venvDir = venvDir;
        this.modelDir = modelDir;
        this.alignRunnerPath = alignRunnerPath || Align.RUNNER_PATH;
        // Mode 2 boundaries, injectable for tests: the OCR
        // boundary (frames + tesseract) and the PCM decoder
        // the offset measurement runs on.
        this.ocrBoundary = ocrBoundary || null;
        this.decodePcm = decodePcm || null;
        this.registryCache = null;
        this.separationChain = Promise.resolve();
        // Per-job snapshot of the stored record as the stage
        // machinery last saw it (set by runStage, keyed by job
        // id). commitJob diffs against it so a running stage
        // only ever writes the fields IT changed.
        this.stageBase = new Map();
    }

    dir(job) { return this.store.dir(job.id); }

    // Save a job a stage is working on WITHOUT clobbering
    // concurrent edits (v0.8.12, review 2.4). Stage bodies and
    // stage logging used to store.save the snapshot captured
    // when the stage started, so lyrics, timings or title-card
    // edits saved through the API while a stage ran were
    // silently overwritten by the next log line. commitJob
    // reloads the stored record and applies only the top-level
    // fields that differ from the stage's base snapshot (the
    // fields this stage actually changed), then syncs the
    // caller's object with the merged record. Outside a stage
    // (no base snapshot) it is a plain save.
    commitJob(job) {
        const base = this.stageBase.get(job.id);
        const fresh = this.store.get(job.id);
        if (!base || !fresh) { this.store.save(job); return job; }
        const keys = new Set([...Object.keys(base), ...Object.keys(job)]);
        for (const k of keys) {
            if (k === 'updatedAt') continue;
            if (JSON.stringify(job[k]) !== JSON.stringify(base[k])) {
                if (k in job) fresh[k] = job[k]; else delete fresh[k];
            }
        }
        this.store.save(fresh);
        for (const k of Object.keys(job)) delete job[k];
        Object.assign(job, fresh);
        this.stageBase.set(job.id, JSON.parse(JSON.stringify(fresh)));
        return job;
    }

    setStage(job, patch) {
        job.stage = Object.assign({}, job.stage || {}, patch);
        this.commitJob(job);
    }

    stageLog(job) {
        return (line) => {
            job.stage = job.stage || { log: [] };
            job.stage.log = (job.stage.log || []).concat(line).slice(-60);
            this.commitJob(job);
        };
    }

    async runStage(job, name, fn, opts = {}) {
        if (!opts.claimed && job.stage && job.stage.running) throw new Error('A stage is already running on this job (' + job.stage.name + ').');
        // Start from the stored record, not the caller's
        // possibly stale copy, and snapshot it as the base
        // commitJob diffs against for this run.
        const fresh = this.store.get(job.id);
        if (fresh) { for (const k of Object.keys(job)) delete job[k]; Object.assign(job, fresh); }
        this.stageBase.set(job.id, JSON.parse(JSON.stringify(job)));
        this.setStage(job, { name, running: true, queued: false, error: null, log: [], progress: null, startedAt: new Date().toISOString() });
        try {
            const out = await fn();
            this.setStage(job, { running: false, finishedAt: new Date().toISOString() });
            this.stageBase.delete(job.id);
            return out;
        } catch (e) {
            // The failure reason belongs in the stage log as
            // well as the error field: the log is what the job
            // page shows, and a stage that died (an OOM-killed
            // aligner, say) must say why it ended, never just
            // stop. (A stage whose PROCESS died with the service
            // cannot do even this; the boot reconciliation in
            // jobs.js covers that case.)
            const log = ((job.stage && job.stage.log) || []).concat('stage failed: ' + e.message).slice(-60);
            this.setStage(job, { running: false, error: e.message, log, finishedAt: new Date().toISOString() });
            this.stageBase.delete(job.id);
            throw e;
        }
    }

    // --- source ------------------------------------------------
    // Download one YouTube link into a file prefix inside the
    // job dir ('source' for Mode 1, 'audiosrc' / 'timingsrc'
    // for Mode 2's two sources) and extract its audio to
    // <prefix>.mp3. Returns { videoFile, meta }.
    async downloadToPrefix(job, url, prefix) {
        const dir = this.dir(job);
        const log = this.stageLog(job);
        // A pasted link is reduced to the ONE video it names
        // before yt-dlp ever sees it: a watch link can carry
        // a playlist along (a radio mix: list=RD...&
        // start_radio=1), and on Dec 21, 2026 such a paste
        // made the download stage fetch a 557-item mix one
        // song at a time, each overwriting the last, while
        // the wizard sat on "Getting the Audio". A playlist
        // link with no video in it has no one song to fetch:
        // fail here, with that said plainly, instead of
        // handing the list to yt-dlp.
        if (!Creator.isYouTubeUrl(url)) {
            if (Creator.isPlaylistOnlyUrl(url)) throw new Error('That link is a playlist, not a single video. Paste the link to the one video you want.');
            throw new Error('That does not look like a YouTube link.');
        }
        const fetchUrl = Creator.canonicalWatchUrl(url);
        if (fetchUrl !== String(url).trim()) log('that link also carried a playlist; fetching just the one video it names');
        let meta = null;
        try {
            const jsonOut = await spawnCapture(this.bins.ytdlp, ytdlpProbeArgs(fetchUrl), { timeoutMs: 120000, maxBytes: 2 * 1024 * 1024 });
            meta = JSON.parse(jsonOut.split('\n').filter(Boolean).pop());
        } catch (e) { log('metadata probe failed (continuing): ' + e.message); }
        // A download run ALWAYS fetches fresh. The output
        // name is fixed (<prefix>.<ext>), so a re-download
        // over an existing file made yt-dlp report "has
        // already been downloaded" and skip the fetch
        // entirely — prep then re-converted the OLD file and
        // the job silently kept the previous song (Bruce,
        // Dec 10, 2026: he synced against one recording,
        // pasted the karaoke version's link, and the editor
        // kept playing the original). The previous raw file
        // goes first, and --force-overwrites makes the skip
        // impossible even if a file reappears.
        const removed = this.removePreviousRaw(dir, prefix);
        if (removed.length) {
            log('replaced previous ' + (prefix === 'source' ? '' : prefix + ' ') + 'source (' + removed.join(', ') + ')');
        }
        await spawnCapture(this.bins.ytdlp,
            ytdlpDownloadArgs(path.join(dir, prefix + '.%(ext)s'), fetchUrl),
            { timeoutMs: 20 * 60 * 1000, onLine: log });
        const video = this.pickVideoFile(dir, prefix);
        if (!video) throw new Error('The download produced no media file.');
        await this.extractAudio(job, video, prefix + '.mp3');
        this.invalidateDerived(job, prefix);
        return { videoFile: video, meta };
    }

    // Remove a prefix's previous raw download(s) — whatever
    // extension the last fetch landed on — plus any partial
    // or sidecar files, so the fetch that follows starts
    // clean. The extracted <prefix>.mp3 is NOT removed: the
    // download itself regenerates it, and until it does the
    // job keeps its previous audio rather than none.
    // Returns the removed file names.
    removePreviousRaw(dir, prefix) {
        const removed = [];
        for (const f of fs.readdirSync(dir)) {
            if (!f.startsWith(prefix + '.')) continue;
            if (f === prefix + '.mp3') continue;
            fs.rmSync(path.join(dir, f), { force: true });
            removed.push(f);
        }
        return removed;
    }

    // Delete the artifacts derived from a prefix's previous
    // audio after a successful re-source, so nothing stale
    // survives into the editor or the package: the waveform
    // cache, the alignment inputs and outputs, and the
    // separated stems (with their bookkeeping — a stem flag
    // pointing at a deleted file would lie). The job's
    // creative work — lyrics, timings, draft, title card —
    // is NOT touched: re-sourcing is exactly how Bruce swaps
    // the recording under work already done. (Extraction's
    // frame dir needs no entry here: sampling removes and
    // recreates it at the start of every run.)
    invalidateDerived(job, prefix) {
        const dir = this.dir(job);
        const drop = (name) => fs.rmSync(path.join(dir, name), { force: true });
        if (prefix === 'source' || prefix === 'audiosrc') drop('waveform.json');
        if (prefix === 'source') {
            ['align.wav', 'align.txt', 'aligned.json', 'instrumental.mp3', 'vocals.mp3'].forEach(drop);
            if (job.files) { job.files.instrumental = false; job.files.vocals = false; }
            job.separation = null;
        }
    }

    async download(job, url) {
        return this.runStage(job, 'download', async () => {
            const { videoFile, meta } = await this.downloadToPrefix(job, url, 'source');
            if (meta) {
                const guess = Creator.guessFromVideoInfo(meta);
                if (!job.artist && guess.artist) job.artist = guess.artist;
                if (!job.title && guess.title) job.title = guess.title;
                job.sourceMeta = { id: meta.id || null, durationSec: meta.duration || null, uploader: meta.uploader || null };
            }
            job.videoFile = videoFile;
            job.files = Object.assign({}, job.files, { source: true });
            job.status = 'sourced';
            this.commitJob(job);
            return job;
        });
    }

    // The kept-video pick (PR #229's rule, ported): probe each
    // <prefix>.* candidate with ffprobe; the first with a
    // confirmed video stream wins; an unprobable candidate
    // keeps the first-match fallback; all-audio-only means no
    // video.
    pickVideoFile(dir, prefix = 'source') {
        const files = fs.readdirSync(dir)
            .filter(f => f.startsWith(prefix + '.') && !/\.(mp3|json|part|ytdl|webp|jpg|png)$/i.test(f))
            .sort();
        if (!files.length) return null;
        let fallback = null;
        for (const f of files) {
            const full = path.join(dir, f);
            const probe = this.probeHasVideo(full);
            if (probe === true) return f;
            if (probe === null && !fallback) fallback = f;
        }
        return fallback;
    }

    probeHasVideo(file) {
        try {
            const r = spawnSync(this.bins.ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', file], { timeout: 15000, windowsHide: true });
            if (r.error || r.status !== 0) return null;
            return String(r.stdout).includes('video') ? true : false;
        } catch (e) {
            return null;
        }
    }

    async extractAudio(job, videoFile, outName = 'source.mp3') {
        const dir = this.dir(job);
        const video = videoFile || job.videoFile;
        if (!video) throw new Error('No source media to extract audio from.');
        await spawnCapture(this.bins.ffmpeg, ['-y', '-v', 'error', '-i', path.join(dir, video), '-vn', '-codec:a', 'libmp3lame', '-b:a', '192k', path.join(dir, outName)], { timeoutMs: 10 * 60 * 1000 });
    }

    // Receive one uploaded file under a prefix and extract its
    // audio to <prefix>.mp3. Returns { file, hasVideo }.
    async uploadToPrefix(job, file, prefix) {
        const dir = this.dir(job);
        const log = this.stageLog(job);
        const removed = this.removePreviousRaw(dir, prefix);
        if (removed.length) {
            log('replaced previous ' + (prefix === 'source' ? '' : prefix + ' ') + 'source (' + removed.join(', ') + ')');
        }
        const ext = path.extname(file.filename || '').toLowerCase() || '.bin';
        const destName = prefix + ext;
        const dest = path.join(dir, destName);
        // Stage .mp3 uploads under a distinct temp name so ffmpeg
        // never reads and truncates the same file in-place.
        const stagePath = ext === '.mp3' ? path.join(dir, prefix + '.upload.mp3') : dest;
        fs.renameSync(file.path, stagePath);
        const hasVideo = this.probeHasVideo(stagePath);
        const outMp3 = path.join(dir, prefix + '.mp3');
        try {
            if (hasVideo) {
                await this.extractAudio(job, path.basename(stagePath), prefix + '.mp3');
            } else {
                await spawnCapture(this.bins.ffmpeg, ['-y', '-v', 'error', '-i', stagePath, '-codec:a', 'libmp3lame', '-b:a', '192k', outMp3], { timeoutMs: 10 * 60 * 1000 });
            }
        } finally {
            if (stagePath !== dest) fs.rmSync(stagePath, { force: true });
        }
        this.invalidateDerived(job, prefix);
        return { file: ext === '.mp3' ? prefix + '.mp3' : destName, hasVideo: !!hasVideo };
    }

    async acceptUpload(job, file) {
        return this.runStage(job, 'upload', async () => {
            const dir = this.dir(job);
            const { file: destName } = await this.uploadToPrefix(job, file, 'source');
            job.videoFile = destName;
            const dest = path.join(dir, destName);
            // Best-effort metadata prefill from the file's tags.
            try {
                const r = spawnSync(this.bins.ffprobe, ['-v', 'error', '-show_entries', 'format_tags=artist,title', '-of', 'json', dest], { timeout: 15000, windowsHide: true });
                const tags = (JSON.parse(String(r.stdout)).format || {}).tags || {};
                if (!job.artist && tags.artist) job.artist = tags.artist;
                if (!job.title && tags.title) job.title = tags.title;
            } catch (e) { /* tags are a nicety, never a blocker */ }
            job.files = Object.assign({}, job.files, { source: true });
            job.status = 'sourced';
            this.commitJob(job);
            return job;
        });
    }

    // --- separation ---------------------------------------------
    modelRegistry() {
        if (this.registryCache) return this.registryCache;
        this.registryCache = Tools.listModels(path.join(Tools.venvBinDir(this.venvDir), 'audio-separator'));
        return this.registryCache;
    }

    async separate(job, { mode = 'full', engine = 'mdx' } = {}) {
        if (job.stage && job.stage.running) throw new Error('A stage is already running on this job (' + job.stage.name + ').');
        // Claim the stage lock NOW, before queueing
        // (v0.8.12, review 2.4): separations serialise on a
        // chain across jobs, so runStage may not start until
        // another job's separation finishes. Without the
        // claim, the route's 202 response showed
        // stage.running === false and a second stage (align,
        // download) could start on this job and run
        // concurrently with the queued separation.
        const fresh = this.store.get(job.id);
        if (fresh) { for (const k of Object.keys(job)) delete job[k]; Object.assign(job, fresh); }
        this.stageBase.set(job.id, JSON.parse(JSON.stringify(job)));
        this.setStage(job, { name: 'separate', running: true, queued: true, error: null, log: [], progress: null, startedAt: new Date().toISOString() });
        // Serialized: one separation at a time across all jobs.
        const run = this.separationChain.then(() => this.separateNow(job, { mode, engine }));
        this.separationChain = run.catch(() => {});
        return run;
    }

    async separateNow(job, { mode, engine }) {
        // claimed: separate() already holds this job's stage
        // lock (queued on the separation chain).
        return this.runStage(job, 'separate', async () => {
            const dir = this.dir(job);
            const log = this.stageLog(job);
            if (!fs.existsSync(path.join(dir, 'source.mp3'))) throw new Error('The job has no source audio yet.');
            if (mode === 'skip') {
                fs.copyFileSync(path.join(dir, 'source.mp3'), path.join(dir, 'instrumental.mp3'));
                job.separation = { mode: 'skip', engine: null, model: null };
                job.files = Object.assign({}, job.files, { instrumental: true, vocals: false });
                job.status = 'separated';
                this.commitJob(job);
                return job;
            }
            const outDir = path.join(dir, 'separation');
            fs.rmSync(outDir, { recursive: true, force: true });
            fs.mkdirSync(outDir, { recursive: true });
            try {
                if (engine === 'demucs') {
                    const cmd = Tools.buildDemucsCommand({ bin: this.bins.demucs, input: path.join(dir, 'source.mp3'), outDir });
                    await spawnCapture(cmd.bin, cmd.argv, { env: cmd.env, timeoutMs: 45 * 60 * 1000, onLine: log });
                    const base = path.join(outDir, 'htdemucs_ft', 'source');
                    if (!fs.existsSync(path.join(base, 'no_vocals.mp3')) && !fs.existsSync(path.join(base, 'no_vocals.wav'))) {
                        throw new Error('Demucs finished but its stems were not found.');
                    }
                    const pick = (name) => ['mp3', 'wav'].map(e => path.join(base, name + '.' + e)).find(p => fs.existsSync(p));
                    await this.toMp3(pick('no_vocals'), path.join(dir, 'instrumental.mp3'));
                    await this.toMp3(pick('vocals'), path.join(dir, 'vocals.mp3'));
                    job.files = Object.assign({}, job.files, { instrumental: true, vocals: true });
                    job.separation = { mode, engine: 'demucs', model: 'htdemucs_ft' };
                } else {
                    const stem = mode === 'karaoke' ? Tools.MODELS.karaokeMdx : Tools.MODELS.fullInstrumental;
                    const modelFilename = Tools.resolveModelFilename(this.modelRegistry(), stem);
                    if (!modelFilename) throw new Error('The installed audio-separator registry has no model named ' + stem + '.');
                    const bin = path.join(Tools.venvBinDir(this.venvDir), 'audio-separator');
                    const cmd = Tools.buildSeparationCommand({
                        bin, modelFilename,
                        input: path.join(dir, 'source.mp3'),
                        outDir, modelDir: this.modelDir
                    });
                    await spawnCapture(cmd.bin, cmd.argv, { env: cmd.env, timeoutMs: 45 * 60 * 1000, onLine: log });
                    const files = fs.readdirSync(outDir);
                    const inst = files.find(f => /\(Instrumental\)/i.test(f));
                    const voc = files.find(f => /\(Vocals\)/i.test(f));
                    if (!inst) throw new Error('audio-separator finished but no instrumental stem was found.');
                    fs.copyFileSync(path.join(outDir, inst), path.join(dir, 'instrumental.mp3'));
                    if (voc) fs.copyFileSync(path.join(outDir, voc), path.join(dir, 'vocals.mp3'));
                    job.files = Object.assign({}, job.files, { instrumental: true, vocals: !!voc });
                    job.separation = { mode, engine: 'mdx', model: modelFilename };
                }
                job.status = 'separated';
                this.commitJob(job);
                return job;
            } finally {
                // The stems are copied out above; the raw
                // separation tree (large .wav stems
                // included) is a temp artifact, removed on
                // success and failure alike (review 2.6).
                fs.rmSync(outDir, { recursive: true, force: true });
            }
        }, { claimed: true });
    }

    async toMp3(input, output) {
        if (input.toLowerCase().endsWith('.mp3')) { fs.copyFileSync(input, output); return; }
        await spawnCapture(this.bins.ffmpeg, ['-y', '-v', 'error', '-i', input, '-codec:a', 'libmp3lame', '-b:a', '192k', output], { timeoutMs: 10 * 60 * 1000 });
    }

    // --- alignment ------------------------------------------------
    async align(job) {
        return this.runStage(job, 'align', async () => {
            const dir = this.dir(job);
            const log = this.stageLog(job);
            const lyrics = String(job.lyrics || '').trim();
            if (!lyrics) throw new Error('Lyrics are required before alignment: every timing path times known lines.');
            const vocalPath = fs.existsSync(path.join(dir, 'vocals.mp3')) ? path.join(dir, 'vocals.mp3')
                : fs.existsSync(path.join(dir, 'source.mp3')) ? path.join(dir, 'source.mp3') : null;
            if (!vocalPath) throw new Error('The job has no audio to align against yet.');
            // Progress: the aligner runs as a child process in
            // ~40-second chunks (the chunking is the OOM fix —
            // see align_runner.py) and announces each finished
            // chunk; runAlign forwards those as { done, total }
            // in the same shape extraction uses, and they land
            // on the stage for the job page's bar. Chunks are
            // few, so every one is persisted (extraction throttles
            // because its frames number in the hundreds).
            log('align: preparing the audio');
            const wav = path.join(dir, 'align.wav');
            await spawnCapture(this.bins.ffmpeg, ['-y', '-v', 'error', '-i', vocalPath, '-ar', '16000', '-ac', '1', wav], { timeoutMs: 10 * 60 * 1000 });
            // The aligner sees only sung lines; count-in ("-")
            // lines are excluded from alignment by design.
            const sungLines = Creator.splitLyricLines(lyrics).filter(l => !Align.isCountInLine(l));
            const textFile = path.join(dir, 'align.txt');
            fs.writeFileSync(textFile, sungLines.join('\n') + '\n');
            const outJson = path.join(dir, 'aligned.json');
            const python = path.join(Tools.venvBinDir(this.venvDir), process.platform === 'win32' ? 'python.exe' : 'python');
            const cmd = Align.buildAlignCommand({
                python, runnerPath: this.alignRunnerPath,
                audioWav: wav, textFile, outJson,
                modelFile: path.join(this.modelDir, 'aligner.onnx')
            });
            let words;
            try {
                ({ words } = await Align.runAlign(cmd, {
                    onProgress: (done, total) => this.setStage(job, { progress: { done, total } })
                }));
            } finally {
                // The 16 kHz mono WAV is a temp input for
                // the aligner (review 2.6); the words JSON
                // is the artifact that matters.
                fs.rmSync(wav, { force: true });
            }
            log('aligner placed ' + words.length + ' words');
            log('align: placing the words');
            const session = Creator.createWordSession(lyrics);
            const result = Align.applyAlignment(session, words);
            job.draft = session;
            job.draftSource = 'ai';
            job.timings = session;
            job.alignInfo = { engine: 'ctc-forced-aligner', stamped: result.stamped, approximate: result.approximate, alignedAgainst: path.basename(vocalPath), at: new Date().toISOString() };
            job.status = 'aligned';
            this.commitJob(job);
            return job;
        });
    }

    // --- Mode 2: two sources + timing extraction -----------------
    // A Mode 2 job carries mode2: { sameSource, audio, timing },
    // each slot { kind: 'url'|'upload', url?, videoFile, mp3 }.
    // The AUDIO slot's MP3 is the package audio: it is also
    // copied to source.mp3, the name the editor, waveform and
    // (later) packaging already read. The TIMING slot keeps its
    // video (extraction samples its frames) and its own MP3
    // (the offset measurement correlates against it). Pure
    // rebrand = same source for both, via linkSameSource.
    mode2Slot(job, slot) {
        job.mode2 = job.mode2 || { sameSource: false, audio: null, timing: null };
        return job.mode2[slot];
    }

    setSlot(job, slot, desc) {
        job.mode2 = job.mode2 || { sameSource: false, audio: null, timing: null };
        job.mode2[slot] = desc;
        job.files = Object.assign({}, job.files, { [slot + 'Source']: true });
        if (slot === 'audio') {
            const dir = this.dir(job);
            fs.copyFileSync(path.join(dir, desc.mp3), path.join(dir, 'source.mp3'));
            job.files = Object.assign({}, job.files, { source: true });
            job.videoFile = desc.videoFile;
            job.status = 'sourced';
            // Re-sourcing the audio under sameSource must
            // refresh the linked timing descriptor too
            // (v0.8.12, review 2.5): it pointed at the old
            // audio's files and metadata.
            if (job.mode2.sameSource) this.linkSameSource(job);
        }
        this.commitJob(job);
    }

    async downloadSource(job, slot, url) {
        if (slot !== 'audio' && slot !== 'timing') throw new Error('Unknown Mode 2 source slot: ' + slot);
        return this.runStage(job, 'download-' + slot, async () => {
            if (slot === 'timing' && job.mode2 && job.mode2.sameSource) {
                this.linkSameSource(job);
                return job;
            }
            const prefix = slot === 'audio' ? 'audiosrc' : 'timingsrc';
            const { videoFile, meta } = await this.downloadToPrefix(job, url, prefix);
            if (slot === 'audio' && meta) {
                const guess = Creator.guessFromVideoInfo(meta);
                if (!job.artist && guess.artist) job.artist = guess.artist;
                if (!job.title && guess.title) job.title = guess.title;
                job.sourceMeta = { id: meta.id || null, durationSec: meta.duration || null, uploader: meta.uploader || null, title: meta.title || null };
            }
            this.setSlot(job, slot, {
                kind: 'url', url, videoFile, mp3: prefix + '.mp3',
                // The title rides along so the Mode 2 wizard
                // can name what was downloaded ("Downloaded:
                // <title> (3:42)") instead of showing the
                // server file name (v0.8.13).
                meta: meta ? { id: meta.id || null, durationSec: meta.duration || null, title: meta.title || null } : null
            });
            return job;
        });
    }

    async acceptUploadSource(job, slot, file) {
        if (slot !== 'audio' && slot !== 'timing') throw new Error('Unknown Mode 2 source slot: ' + slot);
        return this.runStage(job, 'upload-' + slot, async () => {
            const prefix = slot === 'audio' ? 'audiosrc' : 'timingsrc';
            const { file: destName } = await this.uploadToPrefix(job, file, prefix);
            this.setSlot(job, slot, { kind: 'upload', videoFile: destName, mp3: prefix + '.mp3', meta: null });
            return job;
        });
    }

    // Pure rebrand: the timing source IS the audio source.
    linkSameSource(job) {
        const audio = this.mode2Slot(job, 'audio');
        if (!audio || !audio.mp3) throw new Error('Set the audio source first: the timing source links to it.');
        job.mode2.sameSource = true;
        job.mode2.timing = Object.assign({}, audio, { linkedFromAudio: true });
        job.files = Object.assign({}, job.files, { timingSource: true });
        this.commitJob(job);
        return job;
    }

    setSameSource(job, same) {
        job.mode2 = job.mode2 || { sameSource: false, audio: null, timing: null };
        job.mode2.sameSource = !!same;
        if (same) return this.linkSameSource(job);
        job.mode2.timing = null;
        // The files flag must follow the descriptor
        // (v0.8.12, review 2.5): unlinking left
        // files.timingSource true with no timing source.
        job.files = Object.assign({}, job.files, { timingSource: false });
        this.commitJob(job);
        return job;
    }

    getOcrBoundary() {
        if (this.ocrBoundary) return this.ocrBoundary;
        this.ocrBoundary = Extract.createOcrBoundary({
            ffmpeg: this.bins.ffmpeg,
            ffprobe: this.bins.ffprobe,
            tesseract: this.bins.tesseract || 'tesseract'
        });
        return this.ocrBoundary;
    }

    pcmDecoder() {
        if (this.decodePcm) return this.decodePcm;
        return (file) => Offset.decodeMonoPcm(this.bins.ffmpeg, file);
    }

    // Timing extraction: OCR the timing source's on-screen
    // lyrics (with per-word sweep marks), match them to the
    // known lyrics, measure the offset/drift against the audio
    // source, and store the shifted result as the job's draft
    // with draftSource 'extraction' so the Sync Editor opens
    // it with Restore Extracted Sync. No separation exists in
    // this mode. A failed offset measurement never blocks the
    // draft: it lands unshifted and the job says so.
    async extract(job) {
        return this.runStage(job, 'extract', async () => {
            const dir = this.dir(job);
            const log = this.stageLog(job);
            const lyrics = String(job.lyrics || '').trim();
            if (!lyrics) throw new Error('Lyrics are required before extraction: every timing path times known lines.');
            if (job.mode2 && job.mode2.sameSource && !this.mode2Slot(job, 'timing')) this.linkSameSource(job);
            const timing = this.mode2Slot(job, 'timing');
            const audio = this.mode2Slot(job, 'audio');
            if (!audio || !audio.mp3) throw new Error('The job has no audio source yet.');
            if (!timing || !timing.videoFile) throw new Error('The job has no timing source yet.');
            const timingVideo = path.join(dir, timing.videoFile);
            if (!fs.existsSync(timingVideo)) throw new Error('The timing source video file is missing.');
            // The PR #229 lesson: the file sampled must be
            // verified to carry a video stream before ffmpeg
            // frame sampling is attempted on it.
            if (this.probeHasVideo(timingVideo) === false) {
                throw new Error('The timing source has no video stream to read on-screen lyrics from (it probed as audio-only).');
            }
            const observations = await this.getOcrBoundary().sampleObservations(timingVideo, {
                workDir: dir,
                // Extraction OCR runs to hundreds of frames;
                // the stage progress rides along for the UI's
                // progress bar. Persist at most every 5 frames
                // (plus the first and the last) so the job
                // file is not rewritten per frame.
                onProgress: (done, total) => {
                    if (done === 0 || done === total || done % 5 === 0) this.setStage(job, { progress: { done, total } });
                }
            });
            log('sampled ' + observations.length + ' frames from the timing source');
            const { session, report } = Extract.buildExtractionDraft(lyrics, observations);
            log('matched ' + report.matched.length + ' lines (' + report.sweptLines.length + ' with per-word sweep, ' + report.degradedLines.length + ' degraded, ' + (report.interpolatedLines || []).length + ' of them interpolated between matched lines)'
                + ((report.mismatches || []).length ? ', ' + report.mismatches.length + (report.mismatches.length === 1 ? ' line' : ' lines') + ' with words that read differently from the lyrics' : ''));

            let offsetInfo = { measured: false, note: 'Offset was not measured.' };
            if (report.matched.length) {
                try {
                    const decode = this.pcmDecoder();
                    const hopSec = 0.05;
                    // Envelope each decode before starting
                    // the next (review 4.2): the envelope is
                    // tiny next to the PCM, so only one
                    // song-length PCM buffer is ever held.
                    const timingEnv = Offset.envelopeFromSamples(await decode(path.join(dir, timing.mp3)), 8000, hopSec);
                    const audioEnv = Offset.envelopeFromSamples(await decode(path.join(dir, audio.mp3)), 8000, hopSec);
                    const measured = Offset.measureOffset({
                        timingEnv,
                        audioEnv,
                        hopSec,
                        firstLineT: report.matched[0].t,
                        lastLineT: report.matched[report.matched.length - 1].t
                    });
                    if (measured) {
                        Offset.applyTimeMap(session, measured);
                        offsetInfo = Object.assign({ measured: true }, measured);
                        log('offset measured: ' + measured.offsetFirst + ' s at the first line, ' + measured.offsetLast + ' s at the last' + (measured.stretchApplied ? ' (drift ' + measured.drift + ' s: linear stretch applied)' : ''));
                    } else {
                        offsetInfo = { measured: false, note: 'The two audios did not correlate well enough to measure an offset; timings are unshifted.' };
                        log(offsetInfo.note);
                    }
                } catch (e) {
                    offsetInfo = { measured: false, note: 'Offset measurement failed (' + e.message + '); timings are unshifted.' };
                    log(offsetInfo.note);
                }
            }
            job.draft = session;
            job.draftSource = 'extraction';
            job.timings = session;
            job.extractInfo = {
                at: new Date().toISOString(),
                matched: report.matched.length,
                sweptLines: report.sweptLines,
                degradedLines: report.degradedLines,
                interpolatedLines: report.interpolatedLines || [],
                unmatchedLines: report.unmatchedLines,
                unmatchedOcr: report.unmatchedOcr,
                mismatches: report.mismatches || [],
                offset: offsetInfo
            };
            job.status = 'extracted';
            this.commitJob(job);
            return job;
        });
    }

    // --- lyrics lookup (optional; fills the edit box only) --------
    async fetchLyrics(artist, title) {
        const tried = [];
        const ua = { 'User-Agent': 'karaoke-creator/1.0', 'Accept': 'application/json' };
        try {
            tried.push('lrclib');
            const q = new URLSearchParams({ artist_name: artist || '', track_name: title || '' });
            const res = await fetch('https://lrclib.net/api/search?' + q.toString(), { headers: ua });
            if (res.ok) {
                const text = Creator.parseLrclibLyrics(await res.json());
                if (text) return { lyrics: Creator.uppercaseLyrics(text), source: 'lrclib' };
            }
        } catch (e) { /* fall through */ }
        try {
            tried.push('lyrics.ovh');
            const res = await fetch('https://api.lyrics.ovh/v1/' + encodeURIComponent(artist) + '/' + encodeURIComponent(title), { headers: ua });
            if (res.ok) {
                const data = await res.json();
                if (data && data.lyrics && Creator.lyricsUsable(data.lyrics)) return { lyrics: Creator.uppercaseLyrics(String(data.lyrics).trim()), source: 'lyrics.ovh' };
            }
        } catch (e) { /* fall through */ }
        return { lyrics: null, source: null, tried };
    }
}

module.exports = { Pipeline, spawnCapture, ytdlpProbeArgs, ytdlpDownloadArgs };
