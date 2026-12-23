// Shared package build for the Creator pages (v0.8.13).
// The Title Card page builds with its live editor state; the
// job card's Step 6 and the Sync Editor build from the SAVED
// card and the SAVED timings, through the same CdgRender code
// and the same POST /package endpoint, so every placement
// compiles the same package. The canvas word rasterizer and
// the logo sampler are the title card page's own code, shared
// verbatim so the rendered bytes come from one implementation.
'use strict';

(function () {
    // --- Canvas word rasterizer (real lettering) ---------------
    const rasterCache = new Map();
    function rasterizeWordCanvas(word) {
        if (rasterCache.has(word)) return rasterCache.get(word);
        const font = 'bold 16px Arial, Helvetica, sans-serif';
        const meas = document.createElement('canvas').getContext('2d');
        meas.font = font;
        const width = Math.max(1, Math.ceil(meas.measureText(String(word || '')).width));
        const c = document.createElement('canvas');
        c.width = width; c.height = 24;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.font = font;
        ctx.textBaseline = 'middle';
        ctx.fillStyle = '#fff';
        ctx.fillText(String(word || ''), 0, 13);
        const data = ctx.getImageData(0, 0, width, 24).data;
        const rows = [];
        for (let y = 0; y < 24; y++) {
            const row = new Uint8Array(width);
            for (let x = 0; x < width; x++) if (data[(y * width + x) * 4 + 3] > 100) row[x] = 1;
            rows.push(row);
        }
        const out = { width, rows };
        rasterCache.set(word, out);
        return out;
    }

    // --- Logo sampling ------------------------------------------
    // The title card page's sampler: bucket the logo's opaque
    // pixels by 4-bit colour; the eight heaviest buckets become
    // its palette colours and every pixel maps to its bucket's
    // slot (or the nearest chosen bucket).
    function sampleLogoImage(img, card) {
        const w = Math.max(8, Math.round(card.logoWidth || 96));
        const h = Math.max(1, Math.round(w * img.naturalHeight / Math.max(1, img.naturalWidth)));
        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, w, h);
        const data = ctx.getImageData(0, 0, w, h).data;
        const buckets = new Map();
        for (let i = 0; i < w * h; i++) {
            if (data[i * 4 + 3] <= 128) continue;
            const key = ((data[i * 4] >> 4) << 8) | ((data[i * 4 + 1] >> 4) << 4) | (data[i * 4 + 2] >> 4);
            const b = buckets.get(key) || { n: 0, r: 0, g: 0, bl: 0 };
            b.n++; b.r += data[i * 4]; b.g += data[i * 4 + 1]; b.bl += data[i * 4 + 2];
            buckets.set(key, b);
        }
        if (!buckets.size) return null;
        const top = [...buckets.entries()].sort((a, b) => b[1].n - a[1].n).slice(0, CdgRender.LOGO_SLOTS.length);
        const colours = top.map(([, b]) => [Math.round(b.r / b.n), Math.round(b.g / b.n), Math.round(b.bl / b.n)]);
        const slotByKey = new Map(top.map(([key], i) => [key, CdgRender.LOGO_SLOTS[i]]));
        const indices = new Uint8Array(w * h);
        for (let i = 0; i < w * h; i++) {
            if (data[i * 4 + 3] <= 128) continue;
            const key = ((data[i * 4] >> 4) << 8) | ((data[i * 4 + 1] >> 4) << 4) | (data[i * 4 + 2] >> 4);
            let slot = slotByKey.get(key);
            if (!slot) {
                let best = 1e9;
                top.forEach(([k2], i2) => {
                    const dr = ((key >> 8) & 15) - ((k2 >> 8) & 15);
                    const dg = ((key >> 4) & 15) - ((k2 >> 4) & 15);
                    const db = (key & 15) - (k2 & 15);
                    const d = dr * dr + dg * dg + db * db;
                    if (d < best) { best = d; slot = CdgRender.LOGO_SLOTS[i2]; }
                });
            }
            indices[i] = slot || 0;
        }
        return { width: w, height: h, indices, colours };
    }

    async function loadLogoImage() {
        try {
            const res = await fetch('api/settings/title-card/logo');
            if (!res.ok) return null;
            const blob = await res.blob();
            const img = new Image();
            await new Promise((resolve, reject) => {
                img.onload = resolve;
                img.onerror = reject;
                img.src = URL.createObjectURL(blob);
            });
            return img;
        } catch (e) {
            return null;
        }
    }

    // Assemble the render inputs a compile needs from the
    // job's saved title card: the palette and the composed
    // title tiles (the logo sampled when the card uses it).
    // Shared by buildPackage and the Sync Editor's CDG-true
    // preview (v0.8.30), so the package and the preview
    // render the same card the same way.
    async function loadCardRender(jobId, api) {
        const tc = await api('GET', 'api/jobs/' + encodeURIComponent(jobId) + '/titlecard');
        const card = tc.card;
        let logoSample = null;
        if (card.useLogo) {
            const img = await loadLogoImage();
            if (img) logoSample = sampleLogoImage(img, card);
        }
        const palette = CdgRender.buildPalette({
            bgHex: card.bgColour, titleHex: card.textColour,
            logoColours: logoSample ? logoSample.colours : []
        });
        const titleTiles = CdgRender.composeTitleTiles({
            card,
            logo: logoSample ? { width: logoSample.width, height: logoSample.height, indices: logoSample.indices } : null,
            rasterizeWord: rasterizeWordCanvas,
            spacePx: 6
        });
        return { card, palette, titleTiles };
    }

    // Compile render lines to .cdg bytes with the package's
    // own rasterizer and word spacing: the one call the
    // package build and the Sync Editor preview share, so
    // for the same lines the preview's bytes are the
    // package's bytes.
    function compileLines(input) {
        return CdgRender.buildCdg({
            lines: input.lines, durationSec: input.durationSec,
            palette: input.palette, titleTiles: input.titleTiles,
            rasterizeWord: rasterizeWordCanvas, spacePx: 6
        });
    }

    // Build the package for a job from its saved title card and
    // saved timings, exactly as the Title Card page's build does
    // after saving: compose the card, render the CDG here in the
    // page, post the bytes to the same /package endpoint (the
    // service re-encodes the audio, zips and registers).
    // Resolves with the package record; throws with the reason.
    async function buildPackage(jobId, api) {
        const { palette, titleTiles } = await loadCardRender(jobId, api);
        const ed = await api('GET', 'api/jobs/' + encodeURIComponent(jobId) + '/editor');
        let duration = null;
        try {
            const wave = await api('GET', 'api/jobs/' + encodeURIComponent(jobId) + '/waveform');
            duration = wave.duration || null;
        } catch (e) { /* duration falls back to the last line end */ }
        // Prefer the session that actually has lines, matching
        // the Title Card page's build (and package.js's own
        // fallback to the saved draft).
        const session = (ed.timings && Array.isArray(ed.timings.lines) && ed.timings.lines.length)
            ? ed.timings : (ed.draft || ed.timings);
        const lines = CdgRender.sessionToRenderLines(session, duration);
        if (!lines.length) throw new Error('This job has no timed lyrics yet.');
        const cdg = compileLines({ lines, durationSec: duration, palette, titleTiles });
        let bin = '';
        const bytes = new Uint8Array(cdg);
        for (let i = 0; i < bytes.length; i += 0x8000) {
            bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        }
        const out = await api('POST', 'api/jobs/' + encodeURIComponent(jobId) + '/package', { cdgBase64: btoa(bin) });
        return out.package;
    }

    // The package status sentence, worded the same as the Title
    // Card page's.
    function describe(pkg) {
        let msg = 'Packaged ' + new Date(pkg.createdAt).toLocaleString() + ' (' + pkg.base + '.zip, rendered by the ' + pkg.renderedBy + ').';
        if (pkg.registration) {
            msg += pkg.registration.ok
                ? ' Registered into venue ' + pkg.registration.venueId + '.'
                : ' Registration FAILED: ' + pkg.registration.error;
        } else {
            msg += ' Bridge not configured, so it was not registered.';
        }
        return msg;
    }

    window.PkgBuild = { buildPackage, describe, rasterizeWordCanvas, sampleLogoImage, loadCardRender, compileLines };
})();
