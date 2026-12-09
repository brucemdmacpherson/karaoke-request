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

function spawnCapture(bin, argv, { env, timeoutMs = 30 * 60 * 1000, onLine } = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(bin, argv, { env: Object.assign({}, process.env, env || {}), windowsHide: true });
        let tail = '';
        const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(bin + ' timed out')); }, timeoutMs);
        const push = (d) => {
            const text = String(d);
            tail = (tail + text).slice(-4000);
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

class Pipeline {
    constructor({ store, bins, venvDir, modelDir, alignRunnerPath }) {
        this.store = store;
        this.bins = bins; // { ytdlp, ffmpeg, ffprobe, audioSeparator, demucs, venvPython }
        this.venvDir = venvDir;
        this.modelDir = modelDir;
        this.alignRunnerPath = alignRunnerPath || Align.RUNNER_PATH;
        this.registryCache = null;
        this.separationChain = Promise.resolve();
    }

    dir(job) { return this.store.dir(job.id); }

    setStage(job, patch) {
        job.stage = Object.assign({}, job.stage || {}, patch);
        this.store.save(job);
    }

    stageLog(job) {
        return (line) => {
            job.stage = job.stage || { log: [] };
            job.stage.log = (job.stage.log || []).concat(line).slice(-60);
            this.store.save(job);
        };
    }

    async runStage(job, name, fn) {
        if (job.stage && job.stage.running) throw new Error('A stage is already running on this job (' + job.stage.name + ').');
        this.setStage(job, { name, running: true, error: null, log: [], startedAt: new Date().toISOString() });
        try {
            const out = await fn();
            this.setStage(job, { running: false, finishedAt: new Date().toISOString() });
            return out;
        } catch (e) {
            this.setStage(job, { running: false, error: e.message, finishedAt: new Date().toISOString() });
            throw e;
        }
    }

    // --- source ------------------------------------------------
    async download(job, url) {
        return this.runStage(job, 'download', async () => {
            const dir = this.dir(job);
            const log = this.stageLog(job);
            if (!Creator.isYouTubeUrl(url)) throw new Error('That does not look like a YouTube link.');
            let meta = null;
            try {
                const jsonOut = await spawnCapture(this.bins.ytdlp, ['--js-runtimes', 'node:' + process.execPath, '--dump-json', '--no-warnings', url], { timeoutMs: 120000 });
                meta = JSON.parse(jsonOut.split('\n').filter(Boolean).pop());
            } catch (e) { log('metadata probe failed (continuing): ' + e.message); }
            if (meta) {
                const guess = Creator.guessFromVideoInfo(meta);
                if (!job.artist && guess.artist) job.artist = guess.artist;
                if (!job.title && guess.title) job.title = guess.title;
                job.sourceMeta = { id: meta.id || null, durationSec: meta.duration || null, uploader: meta.uploader || null };
            }
            await spawnCapture(this.bins.ytdlp, [
                '--js-runtimes', 'node:' + process.execPath,
                '-f', 'bv*+ba/b', '--no-warnings',
                '-o', path.join(dir, 'source.%(ext)s'), url
            ], { timeoutMs: 20 * 60 * 1000, onLine: log });
            const video = this.pickVideoFile(dir);
            if (!video) throw new Error('The download produced no media file.');
            job.videoFile = video;
            await this.extractAudio(job);
            job.files = Object.assign({}, job.files, { source: true });
            job.status = 'sourced';
            this.store.save(job);
            return job;
        });
    }

    // The kept-video pick (PR #229's rule, ported): probe each
    // source.* candidate with ffprobe; the first with a confirmed
    // video stream wins; an unprobable candidate keeps the
    // first-match fallback; all-audio-only means no video.
    pickVideoFile(dir) {
        const files = fs.readdirSync(dir)
            .filter(f => f.startsWith('source.') && !/\.(mp3|json|part|ytdl|webp|jpg|png)$/i.test(f))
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

    async extractAudio(job) {
        const dir = this.dir(job);
        const video = job.videoFile;
        if (!video) throw new Error('No source media to extract audio from.');
        await spawnCapture(this.bins.ffmpeg, ['-y', '-v', 'error', '-i', path.join(dir, video), '-vn', '-codec:a', 'libmp3lame', '-b:a', '192k', path.join(dir, 'source.mp3')], { timeoutMs: 10 * 60 * 1000 });
    }

    async acceptUpload(job, file) {
        return this.runStage(job, 'upload', async () => {
            const dir = this.dir(job);
            const ext = path.extname(file.filename || '').toLowerCase() || '.bin';
            const dest = path.join(dir, 'source' + ext);
            fs.renameSync(file.path, dest);
            job.videoFile = 'source' + ext;
            const hasVideo = this.probeHasVideo(dest);
            if (hasVideo) {
                await this.extractAudio(job);
            } else {
                await spawnCapture(this.bins.ffmpeg, ['-y', '-v', 'error', '-i', dest, '-codec:a', 'libmp3lame', '-b:a', '192k', path.join(dir, 'source.mp3')], { timeoutMs: 10 * 60 * 1000 });
            }
            // Best-effort metadata prefill from the file's tags.
            try {
                const r = spawnSync(this.bins.ffprobe, ['-v', 'error', '-show_entries', 'format_tags=artist,title', '-of', 'json', dest], { timeout: 15000, windowsHide: true });
                const tags = (JSON.parse(String(r.stdout)).format || {}).tags || {};
                if (!job.artist && tags.artist) job.artist = tags.artist;
                if (!job.title && tags.title) job.title = tags.title;
            } catch (e) { /* tags are a nicety, never a blocker */ }
            job.files = Object.assign({}, job.files, { source: true });
            job.status = 'sourced';
            this.store.save(job);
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
        // Serialized: one separation at a time across all jobs.
        const run = this.separationChain.then(() => this.separateNow(job, { mode, engine }));
        this.separationChain = run.catch(() => {});
        return run;
    }

    async separateNow(job, { mode, engine }) {
        return this.runStage(job, 'separate', async () => {
            const dir = this.dir(job);
            const log = this.stageLog(job);
            if (!fs.existsSync(path.join(dir, 'source.mp3'))) throw new Error('The job has no source audio yet.');
            if (mode === 'skip') {
                fs.copyFileSync(path.join(dir, 'source.mp3'), path.join(dir, 'instrumental.mp3'));
                job.separation = { mode: 'skip', engine: null, model: null };
                job.files = Object.assign({}, job.files, { instrumental: true, vocals: false });
                job.status = 'separated';
                this.store.save(job);
                return job;
            }
            const outDir = path.join(dir, 'separation');
            fs.rmSync(outDir, { recursive: true, force: true });
            fs.mkdirSync(outDir, { recursive: true });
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
            this.store.save(job);
            return job;
        });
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
            const { words } = await Align.runAlign(cmd, {});
            log('aligner placed ' + words.length + ' words');
            const session = Creator.createWordSession(lyrics);
            const result = Align.applyAlignment(session, words);
            job.draft = session;
            job.draftSource = 'ai';
            job.timings = session;
            job.alignInfo = { engine: 'ctc-forced-aligner', stamped: result.stamped, approximate: result.approximate, alignedAgainst: path.basename(vocalPath), at: new Date().toISOString() };
            job.status = 'aligned';
            this.store.save(job);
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
                const out = Creator.parseLrclibLyrics(await res.json());
                if (out && out.lyrics) return { lyrics: out.lyrics, source: 'lrclib' };
            }
        } catch (e) { /* fall through */ }
        try {
            tried.push('lyrics.ovh');
            const res = await fetch('https://api.lyrics.ovh/v1/' + encodeURIComponent(artist) + '/' + encodeURIComponent(title), { headers: ua });
            if (res.ok) {
                const data = await res.json();
                if (data && data.lyrics && Creator.lyricsUsable(data.lyrics)) return { lyrics: String(data.lyrics).trim(), source: 'lyrics.ovh' };
            }
        } catch (e) { /* fall through */ }
        return { lyrics: null, source: null, tried };
    }
}

module.exports = { Pipeline, spawnCapture };
