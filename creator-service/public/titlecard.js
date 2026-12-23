// Title card step (Creator rebuild step 7): the card editor
// and the package build. The preview paints the actual CDG
// tile composition through the built palette, so what is on
// screen is the quantized card the packaged .cdg will show —
// never the pristine logo upload. Packaging renders the .cdg
// HERE (canvas lettering) and posts the bytes; the service
// re-encodes the audio, zips and registers.
'use strict';

const jobId = new URLSearchParams(location.search).get('job');
const $ = (id) => document.getElementById(id);

// api() is the shared helper (public/api.js, loaded before
// this script): one copy for all three Creator pages since
// the Dec 14, 2026 consolidation. This page's old copy keyed
// the request body off truthiness and silently dropped a
// falsy body; the shared one sends any given body.

let card = null;
let logoImage = null;      // HTMLImageElement of the shared asset
let logoSample = null;     // { width, height, indices, colours }
let palette = null;
let currentTiles = [];

// --- Canvas word rasterizer (real lettering) ---------------
// The rasterizer and the logo sampler below are the shared
// pkgbuild.js implementations (loaded before this script):
// this page carried its own copies, and the logo width
// default had already drifted between them (Dec 14, 2026
// consolidation).
const rasterizeWordCanvas = window.PkgBuild.rasterizeWordCanvas;

// --- Logo sampling ------------------------------------------
function sampleLogo() {
    logoSample = null;
    if (!logoImage || !card || !card.useLogo) { rebuild(); return; }
    logoSample = window.PkgBuild.sampleLogoImage(logoImage, card);
    rebuild();
}

// --- Compose + preview ---------------------------------------
function readCard() {
    return {
        artist: $('tcArtist').value, title: $('tcTitle').value, extraLine: $('tcExtra').value,
        bgColour: $('tcBg').value, textColour: $('tcText').value,
        logoWidth: Number($('tcLogoWidth').value),
        useLogo: $('tcUseLogo').checked,
        fontFamily: $('tcFontFamily').value, fontSizePx: Number($('tcFontSize').value),
        logoX: card ? card.logoX : 96, logoY: card ? card.logoY : 8
    };
}

function rebuild() {
    if (!card) return;
    card = Object.assign({}, card, readCard());
    // The package font (v0.8.31) lives on the card and
    // drives PkgBuild's shared rasterizer: applying it here,
    // before the tiles compose, keeps this page's preview
    // and build (and every build of this job) lettering in
    // the card's font. The applied (sanitized) values are
    // what the card carries from here.
    const appliedFont = window.PkgBuild.setPackageFont({ family: card.fontFamily, sizePx: card.fontSizePx });
    card.fontFamily = appliedFont.family;
    card.fontSizePx = appliedFont.sizePx;
    $('tcLogoWidthVal').textContent = card.logoWidth + ' px';
    palette = CdgRender.buildPalette({
        bgHex: card.bgColour, titleHex: card.textColour,
        logoColours: logoSample ? logoSample.colours : []
    });
    currentTiles = CdgRender.composeTitleTiles({
        card,
        logo: logoSample ? { width: logoSample.width, height: logoSample.height, indices: logoSample.indices } : null,
        rasterizeWord: rasterizeWordCanvas,
        spacePx: 6
    });
    paintPreview();
}

function paintPreview() {
    const cv = $('tcCanvas');
    const ctx = cv.getContext('2d');
    const px = new Uint8Array(288 * 192);
    for (const t of currentTiles) {
        for (let y = 0; y < 12; y++) for (let x = 0; x < 6; x++) {
            if (!t.block[y][x]) continue;
            const cx = (t.col - 1) * 6 + x, cy = (t.row - 1) * 12 + y;
            if (cx >= 0 && cx < 288 && cy >= 0 && cy < 192) px[cy * 288 + cx] = t.colour;
        }
    }
    const img = ctx.createImageData(576, 384);
    for (let y = 0; y < 192; y++) for (let x = 0; x < 288; x++) {
        const c = palette[px[y * 288 + x]] || [0, 0, 0];
        for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) {
            const o = (((y * 2 + dy) * 576) + (x * 2 + dx)) * 4;
            img.data[o] = c[0] * 17; img.data[o + 1] = c[1] * 17; img.data[o + 2] = c[2] * 17; img.data[o + 3] = 255;
        }
    }
    ctx.putImageData(img, 0, 0);
}

// Drag the logo on the preview canvas.
(function () {
    let dragging = false;
    const cv = $('tcCanvas');
    function pos(e) {
        const r = cv.getBoundingClientRect();
        return {
            x: Math.round((e.clientX - r.left) * 288 / r.width),
            y: Math.round((e.clientY - r.top) * 192 / r.height)
        };
    }
    cv.addEventListener('pointerdown', (e) => {
        if (!logoSample || !card) return;
        const p = pos(e);
        if (p.x >= card.logoX && p.x < card.logoX + logoSample.width && p.y >= card.logoY && p.y < card.logoY + logoSample.height) {
            dragging = true;
            cv.setPointerCapture(e.pointerId);
        }
    });
    cv.addEventListener('pointermove', (e) => {
        if (!dragging || !logoSample) return;
        const p = pos(e);
        card.logoX = Math.min(287, Math.max(0, p.x - Math.round(logoSample.width / 2)));
        card.logoY = Math.min(191, Math.max(0, p.y - Math.round(logoSample.height / 2)));
        rebuild();
    });
    cv.addEventListener('pointerup', () => { dragging = false; });
})();

// --- Load / save ----------------------------------------------
async function loadLogoAsset() {
    try {
        const res = await fetch('api/settings/title-card/logo');
        if (!res.ok) return;
        const blob = await res.blob();
        const img = new Image();
        img.onload = () => { logoImage = img; sampleLogo(); };
        img.src = URL.createObjectURL(blob);
    } catch (e) { /* no asset yet */ }
}

async function init() {
    if (!jobId) { $('jobName').textContent = 'No job selected.'; return; }
    const out = await api('GET', 'api/jobs/' + encodeURIComponent(jobId) + '/titlecard');
    card = out.card;
    $('jobName').textContent = 'Job ' + jobId;
    $('tcArtist').value = card.artist || '';
    $('tcTitle').value = card.title || '';
    $('tcExtra').value = card.extraLine || '';
    $('tcBg').value = card.bgColour || '#000000';
    $('tcText').value = card.textColour || '#ffffff';
    $('tcLogoWidth').value = card.logoWidth || 96;
    $('tcUseLogo').checked = card.useLogo !== false;
    const fontSel = $('tcFontFamily');
    for (const f of window.PkgBuild.FONT_FAMILIES) {
        const opt = document.createElement('option');
        opt.value = f;
        opt.textContent = f;
        fontSel.appendChild(opt);
    }
    fontSel.value = card.fontFamily || window.PkgBuild.DEFAULT_FONT.family;
    $('tcFontSize').value = String(card.fontSizePx || window.PkgBuild.DEFAULT_FONT.sizePx);
    $('pkgBase').textContent = 'Custom - ' + (card.artist || 'Artist') + ' - ' + (card.title || 'Title');
    if (out.intro && out.intro.warn) {
        const w = $('introWarn');
        w.style.display = '';
        w.textContent = 'Short intro: the first lyric line starts at ' + out.intro.firstLineStart.toFixed(1) +
            's, so this card gets under two seconds on screen and may not be readable. It will still be baked in.';
    }
    if (out.package) showPackage(out.package);
    ['tcArtist', 'tcTitle', 'tcExtra', 'tcBg', 'tcText', 'tcUseLogo', 'tcFontFamily', 'tcFontSize'].forEach((id) =>
        $(id).addEventListener('input', rebuild));
    $('tcLogoWidth').addEventListener('input', () => { if (card) { card.logoWidth = Number($('tcLogoWidth').value); sampleLogo(); } });
    rebuild();
    loadLogoAsset();
}

function showPackage(pkg) {
    const dl = $('pkgDownload');
    dl.style.display = '';
    dl.href = 'api/jobs/' + encodeURIComponent(jobId) + '/package.zip';
    let msg = 'Packaged ' + new Date(pkg.createdAt).toLocaleString() + ' (' + pkg.base + '.zip, rendered by the ' + pkg.renderedBy + ').';
    if (pkg.registration) {
        msg += pkg.registration.ok
            ? ' Registered into venue ' + pkg.registration.venueId + '.'
            : ' Registration FAILED: ' + pkg.registration.error;
    } else {
        msg += ' Bridge not configured, so it was not registered.';
    }
    $('pkgStatus').textContent = msg;
}

$('tcLogoFile').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const dataUrl = await new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(r.result);
        r.onerror = reject;
        r.readAsDataURL(file);
    });
    const img = new Image();
    await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = dataUrl; });
    await api('POST', 'api/settings/title-card/logo', {
        dataBase64: String(dataUrl).split(',')[1],
        contentType: file.type || 'image/png',
        width: img.naturalWidth, height: img.naturalHeight
    });
    logoImage = img;
    if (card) card.useLogo = true;
    $('tcUseLogo').checked = true;
    sampleLogo();
});

$('tcSave').addEventListener('click', async () => {
    card = Object.assign({}, card, readCard());
    const out = await api('PUT', 'api/jobs/' + encodeURIComponent(jobId) + '/titlecard', { card });
    card = out.card;
    $('tcSaved').textContent = 'Saved.';
    setTimeout(() => { $('tcSaved').textContent = ''; }, 2500);
});

$('tcPreset').addEventListener('click', async () => {
    card = Object.assign({}, card, readCard());
    await api('PUT', 'api/settings/title-card/preset', { card });
    $('tcSaved').textContent = 'House preset saved. New jobs start from this card.';
    setTimeout(() => { $('tcSaved').textContent = ''; }, 3000);
});

$('pkgBuild').addEventListener('click', async () => {
    const btn = $('pkgBuild');
    btn.disabled = true;
    $('pkgStatus').textContent = 'Rendering and packaging…';
    try {
        card = Object.assign({}, card, readCard());
        await api('PUT', 'api/jobs/' + encodeURIComponent(jobId) + '/titlecard', { card });
        const ed = await api('GET', 'api/jobs/' + encodeURIComponent(jobId) + '/editor');
        let duration = null;
        try {
            const wave = await api('GET', 'api/jobs/' + encodeURIComponent(jobId) + '/waveform');
            duration = wave.duration || null;
        } catch (e) { /* duration falls back to the last line end */ }
        // Prefer the session that actually has lines
        // (v0.8.12, review 5.3): GET /editor already merges
        // job.timings || job.draft server-side, but if the
        // timings ever come back empty the saved draft is
        // the right source, matching package.js's fallback.
        const session = (ed.timings && Array.isArray(ed.timings.lines) && ed.timings.lines.length)
            ? ed.timings : (ed.draft || ed.timings);
        const lines = CdgRender.sessionToRenderLines(session, duration);
        if (!lines.length) throw new Error('This job has no timed lyrics yet.');
        const cdg = CdgRender.buildCdg({
            lines, durationSec: duration, palette,
            titleTiles: currentTiles, rasterizeWord: rasterizeWordCanvas, spacePx: 6
        });
        let bin = '';
        const bytes = new Uint8Array(cdg);
        for (let i = 0; i < bytes.length; i += 0x8000) {
            bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        }
        const out = await api('POST', 'api/jobs/' + encodeURIComponent(jobId) + '/package', { cdgBase64: btoa(bin) });
        showPackage(out.package);
    } catch (e) {
        $('pkgStatus').textContent = 'Package failed: ' + e.message;
    } finally {
        btn.disabled = false;
    }
});

init().catch((e) => { $('jobName').textContent = 'Failed to load: ' + e.message; });
