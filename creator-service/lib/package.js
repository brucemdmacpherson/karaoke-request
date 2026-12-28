// Packaging for the standalone Creator (Creator rebuild
// step 7): the title card step's storage (per-job card plus
// the service-wide house preset and logo asset) and the
// package build itself — the job's saved timings rendered to
// a .cdg (on the package timeline: buildCdg applies the
// v0.8.37 timing transform), the package audio re-encoded
// to 128 kbps MP3 with the title card buffer of silence at
// its head, the two zipped as "Custom - Artist - Title"
// (disc ID "Custom"),
// and the finished package registered into the karaoke
// install through the bridge.
//
// The .cdg is normally rendered by the title card PAGE (its
// canvas rasterizer draws real lettering and the placed
// logo); the page posts the bytes here. Without posted bytes
// this module renders server-side with the renderer's block
// fallback rasterizer: structurally identical packets, block
// glyphs instead of letters, and no logo (Node has no image
// decoder in this zero-dependency service) — the honest
// headless path, and the one the tests pin.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const Creator = require('./creator.js');
const Editor = require('./editor.js');
const CdgRender = require('./cdgrender.js');
// Process spawning is the pipeline's spawnCapture (Dec 14,
// 2026 consolidation, Phase 2): this module used to carry a
// stripped copy with NO timeout, so a hung ffmpeg in a
// package build was never killed; the pipeline version
// times out (30 min by default), caps the captured output
// and reports the tail on failure.
const { spawnCapture } = require('./pipeline.js');
const { atomicWriteJson } = require('./atomic.js');

// The package font (v0.8.31): one family and size for the
// whole package, lyrics and the baked-in title card alike,
// saved on the job's card. The browser side keeps the twin
// of this list in public/pkgbuild.js (FONT_FAMILIES), which
// drives the shared canvas rasterizer; the two are pinned
// to agreement by tests/creator-package-font.test.js, the
// cdgpackets twin rule. Every family is standard on both
// macOS and Windows, since the rasterizer renders in the
// browser on Bruce's machine. The default is Tahoma 20
// (v0.8.32), chosen by measuring the reference disc Bruce
// supplied (SC10098-05): its lyric cap height and average
// advance land closest to Tahoma 20 among these families
// (see CHANGES.md). In v0.8.31 the default was Arial 16,
// the font the rasterizer hard-coded before the setting
// existed; a job with an explicit font saved keeps that
// font untouched, and only a job with nothing saved takes
// the new default.
const PACKAGE_FONT_FAMILIES = ['Arial', 'Arial Black', 'Verdana', 'Tahoma', 'Trebuchet MS', 'Impact', 'Courier New'];
const PACKAGE_FONT_DEFAULT = { family: 'Tahoma', sizePx: 20 };
const PACKAGE_FONT_SIZE_MIN = 10;
const PACKAGE_FONT_SIZE_MAX = 28;

const DEFAULT_CARD = {
    title: '', artist: '', extraLine: '',
    bgColour: '#111111', textColour: '#ffffff',
    logoX: 96, logoY: 8, logoWidth: 96, useLogo: true,
    fontFamily: PACKAGE_FONT_DEFAULT.family, fontSizePx: PACKAGE_FONT_DEFAULT.sizePx
};

function isHexColour(v) {
    return /^#[0-9a-f]{6}$/i.test(String(v || ''));
}

function clamp(n, lo, hi, fallback) {
    n = Number(n);
    if (!isFinite(n)) return fallback;
    return Math.min(hi, Math.max(lo, Math.round(n)));
}

// Validate and bound a card coming from the page (or a
// preset): colours must be #rrggbb, placement stays on the
// 288x192 canvas.
function validateCard(input, base) {
    const out = Object.assign({}, DEFAULT_CARD, base || {});
    const src = input || {};
    if (src.title !== undefined) out.title = String(src.title).slice(0, 120);
    if (src.artist !== undefined) out.artist = String(src.artist).slice(0, 120);
    if (src.extraLine !== undefined) out.extraLine = String(src.extraLine).slice(0, 120);
    if (isHexColour(src.bgColour)) out.bgColour = String(src.bgColour).toLowerCase();
    if (isHexColour(src.textColour)) out.textColour = String(src.textColour).toLowerCase();
    if (src.logoX !== undefined) out.logoX = clamp(src.logoX, 0, 287, out.logoX);
    if (src.logoY !== undefined) out.logoY = clamp(src.logoY, 0, 191, out.logoY);
    if (src.logoWidth !== undefined) out.logoWidth = clamp(src.logoWidth, 8, 288, out.logoWidth);
    if (src.useLogo !== undefined) out.useLogo = !!src.useLogo;
    if (src.fontFamily !== undefined && PACKAGE_FONT_FAMILIES.includes(src.fontFamily)) out.fontFamily = src.fontFamily;
    if (src.fontSizePx !== undefined) out.fontSizePx = clamp(src.fontSizePx, PACKAGE_FONT_SIZE_MIN, PACKAGE_FONT_SIZE_MAX, out.fontSizePx);
    return out;
}

function firstTimedStart(session) {
    let first = null;
    ((session && session.lines) || []).forEach((line) => {
        (line.words || []).forEach((w) => {
            if (typeof w.start === 'number' && (first === null || w.start < first)) first = w.start;
        });
    });
    return first;
}


class Packager {
    constructor({ store, dataDir, bridge, venueId, ffmpegBin, ffmpegRunner }) {
        this.store = store;
        this.dataDir = dataDir;
        this.bridge = bridge || null;
        this.venueId = venueId || null;
        this.ffmpegBin = ffmpegBin || 'ffmpeg';
        this.ffmpegRunner = ffmpegRunner || null;
        this.settingsPath = path.join(dataDir, 'creator-settings.json');
        this.logoPath = path.join(dataDir, 'assets', 'titlecard-logo.bin');
        this.settings = { titleCardPreset: null, logo: null };
        try {
            const parsed = JSON.parse(fs.readFileSync(this.settingsPath, 'utf8'));
            if (parsed && typeof parsed === 'object') this.settings = Object.assign(this.settings, parsed);
        } catch (e) { /* no settings yet */ }
    }

    saveSettings() {
        // The service's one atomic publish (lib/atomic.js):
        // a unique temp name, not the fixed '.tmp' this used
        // to race on.
        atomicWriteJson(this.settingsPath, this.settings, true);
    }

    getPreset() {
        return this.settings.titleCardPreset ? validateCard(this.settings.titleCardPreset) : null;
    }

    savePreset(card) {
        this.settings.titleCardPreset = validateCard(card);
        this.saveSettings();
        return this.settings.titleCardPreset;
    }

    getLogoMeta() {
        return this.settings.logo || null;
    }

    saveLogo(buffer, contentType, natural) {
        fs.mkdirSync(path.dirname(this.logoPath), { recursive: true });
        fs.writeFileSync(this.logoPath, buffer);
        this.settings.logo = {
            contentType: String(contentType || 'image/png'),
            bytes: buffer.length,
            naturalWidth: clamp(natural && natural.width, 1, 8192, 0) || null,
            naturalHeight: clamp(natural && natural.height, 1, 8192, 0) || null,
            savedAt: new Date().toISOString()
        };
        this.saveSettings();
        return this.settings.logo;
    }

    logoBuffer() {
        try { return fs.readFileSync(this.logoPath); } catch (e) { return null; }
    }

    // The card a job starts from: the house preset underneath,
    // the job's own saved card on top, and the job's
    // artist/title filling any empty text field.
    cardFor(job) {
        const base = Object.assign({}, this.getPreset() || undefined);
        const card = validateCard(job.titleCard || {}, base);
        if (!card.title) card.title = job.title || '';
        if (!card.artist) card.artist = job.artist || '';
        return card;
    }

    saveCard(job, card) {
        job.titleCard = validateCard(card, this.cardFor(job));
        this.store.save(job);
        return job.titleCard;
    }

    introInfo(job) {
        const session = Editor.normalizeSession(job.timings || job.draft || { lines: [] });
        const first = firstTimedStart(session);
        return {
            firstLineStart: first,
            // The card holds until the first lyric page; under
            // ~2 s of intro it cannot be read (spec).
            warn: first !== null && first < 2,
            hasTimings: first !== null
        };
    }

    async encodePackageMp3(jobDir, inPath, outPath) {
        if (this.ffmpegRunner) return this.ffmpegRunner(inPath, outPath);
        // Title card buffer (v0.8.37): TITLE_CARD_BUFFER_S
        // seconds of silence go at the head of the package
        // audio, so the baked-in title card plays over
        // silence and the song starts after it. The delay
        // is read from the renderer's own constant — the
        // same one buildCdg shifts the lyric timings by —
        // so the audio and the .cdg cannot drift apart.
        // adelay pads every channel (all=1) with silence;
        // the encode's own duration grows by the buffer.
        const delayMs = Math.round(CdgRender.TITLE_CARD_BUFFER_S * 1000);
        await spawnCapture(this.ffmpegBin, ['-y', '-v', 'error', '-i', inPath, '-codec:a', 'libmp3lame', '-b:a', '128k', '-af', 'adelay=' + delayMs + ':all=1', outPath]);
    }

    async packageJob(job, opts = {}) {
        const dir = this.store.dir(job.id);
        const card = this.cardFor(job);
        const session = Editor.normalizeSession(job.timings || job.draft || { lines: [] });
        const durationSec = (job.sourceMeta && job.sourceMeta.durationSec) || null;
        const renderLines = CdgRender.sessionToRenderLines(session, durationSec);
        if (!renderLines.length) {
            throw new Error('This job has no timed lyrics yet. Run the sync step and save timings in the editor first.');
        }
        const audioName = fs.existsSync(path.join(dir, 'instrumental.mp3')) ? 'instrumental.mp3'
            : fs.existsSync(path.join(dir, 'source.mp3')) ? 'source.mp3' : null;
        if (!audioName) throw new Error('This job has no package audio yet (no instrumental or source MP3).');

        const mp3Path = path.join(dir, 'package.mp3');
        await this.encodePackageMp3(dir, path.join(dir, audioName), mp3Path);

        let cdg, renderedBy, renderReport = null;
        if (opts.cdgBytes && opts.cdgBytes.length) {
            if (opts.cdgBytes.length % 24 !== 0) throw new Error('The posted .cdg is not a whole number of CDG packets.');
            cdg = Buffer.from(opts.cdgBytes);
            renderedBy = 'page';
        } else {
            const palette = CdgRender.buildPalette({ bgHex: card.bgColour, titleHex: card.textColour, logoColours: [] });
            const titleTiles = CdgRender.composeTitleTiles({ card });
            renderReport = {};
            cdg = Buffer.from(CdgRender.buildCdg({
                lines: renderLines, durationSec, palette, titleTiles, report: renderReport
            }));
            renderedBy = 'server';
        }

        const base = Creator.cdgPackageBase(job.artist, job.title);
        const zip = Creator.buildZipStore([
            { name: base + '.mp3', data: fs.readFileSync(mp3Path) },
            { name: base + '.cdg', data: cdg }
        ]);
        fs.writeFileSync(path.join(dir, 'package.zip'), Buffer.from(zip));

        job.package = {
            base,
            zipFile: 'package.zip',
            cdgBytes: cdg.length,
            zipBytes: zip.length,
            renderedBy,
            render: renderReport,
            card,
            createdAt: new Date().toISOString(),
            registration: null
        };
        job.status = 'packaged';
        this.store.save(job);

        // Registration is attempted when the bridge is
        // configured; a failure is recorded on the job, never
        // hidden, and never undoes the package itself.
        if (this.bridge && this.bridge.configured()) {
            try {
                const out = await this.bridge.registerPackage({
                    venueId: this.venueId || undefined,
                    track: {
                        id: 'creator:' + job.id,
                        artist: job.artist || '', title: job.title || '',
                        fileName: base + '.zip', discId: 'Custom', source: 'creator'
                    },
                    artist: job.artist || '', title: job.title || ''
                });
                job.package.registration = { ok: true, venueId: out.venueId };
            } catch (e) {
                job.package.registration = { ok: false, error: e.message };
            }
            this.store.save(job);
        }
        return job;
    }
}

module.exports = { Packager, validateCard, firstTimedStart, DEFAULT_CARD, PACKAGE_FONT_FAMILIES, PACKAGE_FONT_DEFAULT };
