// Sync Editor page (Creator rebuild step 5).
//
// Opens on a job's draft word timings (Mode 1's AI draft today,
// Mode 2's extraction draft later; the page consumes the job's
// stored draft generically) and corrects them: line list with
// per-line tools and duet singer tags, a waveform timeline with
// word/line blocks + minimap, shift-all, undo/redo, restore,
// stem/speed playback, and the Start Sync hold-space pass. All
// session logic lives in lib/editor.js (loaded as editor-lib.js)
// and lib/creator.js (creator-lib.js): this file is DOM, audio
// and canvas only.
'use strict';

const E = window.CreatorEditor;
const C = window.KaraokeCreator;
const $ = (id) => document.getElementById(id);

const jobId = new URLSearchParams(location.search).get('job');
let job = null;
let draft = null;
let session = null;
let restoreLabel = 'Restore AI Sync';
let hasStems = false;
const history = new E.EditHistory(100);
let sel = { line: -1, word: -1 };
let peaks = null;
let waveDuration = 0;
let viewStart = 0;
let pxPerSec = 40;
// The zoom slider speaks percent of the opening fit zoom:
// basePxPerSec is that fit pxPerSec, captured at load, and
// 100% on the slider is exactly it. The slider's right end
// is the Max zoom setting (the field beside the slider):
// 800% by default, Bruce's to change between 200% and
// 2000%, persisted per machine in localStorage — four
// releases in one night (200/300/500/800) just to move
// this number was enough (Dec 10, 2026).
const ZOOM_MAX_STORAGE_KEY = 'creatorEditorZoomMaxPercent';
let zoomMaxPercent = E.ZOOM_MAX_PERCENT;
try {
    const storedZoomMax = parseFloat(localStorage.getItem(ZOOM_MAX_STORAGE_KEY));
    if (isFinite(storedZoomMax)) zoomMaxPercent = E.clampZoomMaxPercent(storedZoomMax);
} catch (e) { /* storage unavailable: the 800% default stands */ }
let basePxPerSec = 40;
let mode = 'lines';
let syncOn = false;
let lastBackspaceAt = 0;

const instAudio = $('instAudio');
const vocAudio = $('vocAudio');
let master = instAudio;

// api() is the shared helper (public/api.js, loaded before
// this script): one copy for all three Creator pages since
// the Dec 14, 2026 consolidation.

function fmt(t) {
    // Plain seconds everywhere in this editor (Bruce, Dec 9,
    // 2026): the Set Start field takes seconds, so every
    // readout speaks seconds too and nothing needs converting
    // from m:ss in his head. One decimal — the precision he
    // types there (12.5). Every editor readout (transport,
    // line badges) routes through this one function.
    if (t === null || t === undefined || !isFinite(t)) return '--.-';
    return t.toFixed(1);
}

function duration() {
    return waveDuration || master.duration || 0;
}

function currentLineAt(t) {
    let current = -1;
    session.lines.forEach((line, li) => {
        const timing = E.lineTiming(session, li);
        if (timing && timing.start <= t) current = li;
    });
    return current;
}

// --- Preview ---------------------------------------------------
// CDG-true preview (v0.8.30, Bruce's ask): the pane is a
// 300x216 canvas painting the frame the compiled .cdg shows
// at the playhead — the whole screen the file puts up at
// that moment (every line on the page, wrapped exactly as
// the compiler wraps it, at its real row), in the real
// singer colour pairs, with the sweep where the file has it
// at that instant, count-in markers included. So lines are
// spaced and split against the real output, not against a
// one-line approximation.
//
// The path is the package's own, end to end: the LIVE
// session converts through CdgRender.sessionToRenderLines
// and compiles through PkgBuild.compileLines — the assembly
// factored out of PkgBuild.buildPackage, over the job's
// saved card (PkgBuild.loadCardRender) — and CdgRender's
// frame player decodes those exact bytes to the frame at
// the playhead. There is no second layout implementation
// for the preview to drift from.
//
// A compile is a package build's worth of work, so it runs
// debounced off the edit stream: every mutation marks the
// preview stale, and the compile lands once the edits have
// been quiet for PREVIEW_RECOMPILE_MS. Between compiles the
// frame player advances packet by packet with the playhead
// (and replays from the top on a seek back, as a CDG player
// does), so playback and scrubbing stay cheap.
let previewCard = null;      // { palette, titleTiles } from the job's saved card
let previewPlayer = null;    // CdgRender frame player over the latest compile
let previewCtx = null;
let previewStale = true;
let previewStaleAt = 0;
const PREVIEW_RECOMPILE_MS = 250;

function markPreviewStale() {
    previewStale = true;
    previewStaleAt = Date.now();
}

function compilePreview() {
    previewStale = false;
    const lines = CdgRender.sessionToRenderLines(session, duration());
    const bytes = PkgBuild.compileLines({
        lines, durationSec: duration(),
        palette: previewCard ? previewCard.palette : undefined,
        titleTiles: previewCard ? previewCard.titleTiles : null
    });
    previewPlayer = CdgRender.createFramePlayer(bytes);
}

function renderPreview() {
    if (!session) return;
    if (previewStale && Date.now() - previewStaleAt >= PREVIEW_RECOMPILE_MS) compilePreview();
    if (!previewPlayer) return;
    if (!previewCtx) previewCtx = $('preview').getContext('2d');
    // The compiled stream runs on PACKAGE time (v0.8.37:
    // buildCdg shifts every timing by TIMING_SHIFT_S — the
    // title card buffer minus the sync baseline), while the
    // editor's audio is the unpadded source on authored
    // time. Paint the package frame for the authored
    // instant under the playhead: playhead + the same net
    // shift, so the preview shows exactly the frame the
    // audience sees when the padded package reaches the
    // word being heard.
    previewPlayer.renderTo(previewCtx, (master.currentTime || 0) + CdgRender.TIMING_SHIFT_S);
}

// --- Package font (v0.8.31) --------------------------------------
// One font for the whole package (lyrics and the baked-in
// title card), saved on the job's title card. The dropdown
// and size box beside the preview drive PkgBuild's shared
// rasterizer, so the preview recompiles in the new font the
// moment it changes — what shows is what bakes in. A change
// marks the font dirty; the editor's Save (and Build
// package, which saves first) writes it to the card, the
// same save the timings take.
let fontDirty = false;

function syncFontControls() {
    const sel = $('fontFamilySel');
    if (!sel.options.length) {
        for (const f of PkgBuild.FONT_FAMILIES) {
            const opt = document.createElement('option');
            opt.value = f;
            opt.textContent = f;
            sel.appendChild(opt);
        }
    }
    const font = PkgBuild.getPackageFont();
    sel.value = font.family;
    $('fontSizeInput').value = String(font.sizePx);
}

function applyFontControls() {
    const applied = PkgBuild.setPackageFont({
        family: $('fontFamilySel').value,
        sizePx: parseFloat($('fontSizeInput').value)
    });
    $('fontFamilySel').value = applied.family;
    $('fontSizeInput').value = String(applied.sizePx);
    fontDirty = true;
    $('fontNote').textContent = 'Whole package. Saves with Save.';
    // The preview's title card was composed in the old font:
    // recompose it from the loaded card so the card on screen
    // letters in the new font too.
    if (previewCard) {
        previewCard.titleTiles = CdgRender.composeTitleTiles({
            card: previewCard.card,
            logo: previewCard.logoSample ? { width: previewCard.logoSample.width, height: previewCard.logoSample.height, indices: previewCard.logoSample.indices } : null,
            rasterizeWord: PkgBuild.rasterizeWordCanvas,
            spacePx: 6
        });
    }
    markPreviewStale();
    renderLineList();
    renderPreview();
}
$('fontFamilySel').addEventListener('change', applyFontControls);
$('fontSizeInput').addEventListener('change', applyFontControls);

// Write a changed package font to the job's title card (a
// read-modify-write of the card, the font fields only).
// Clears the dirty flag on success; throws with the reason.
async function saveFontIfDirty() {
    if (!fontDirty) return;
    const font = PkgBuild.getPackageFont();
    const tc = await api('GET', 'api/jobs/' + encodeURIComponent(jobId) + '/titlecard');
    const card = Object.assign({}, tc.card, { fontFamily: font.family, fontSizePx: font.sizePx });
    await api('PUT', 'api/jobs/' + encodeURIComponent(jobId) + '/titlecard', { card });
    fontDirty = false;
    $('fontNote').textContent = '';
}

// --- Line list ---------------------------------------------------
function renderLineList() {
    const list = $('lineList');
    list.innerHTML = '';
    const t = master.currentTime || 0;
    const playing = currentLineAt(t);
    // CDG line-length guide (v0.8.8): the renderer's shared
    // limit (safe width / measured character width). Since
    // v0.8.25 the measurement runs through the package
    // builder's own canvas rasterizer, so the guide reflects
    // the shipped lyric font (bold 16px Arial: 27 characters
    // fit the safe width); with no builder loaded it falls
    // back to the renderer's built-in figure. Only a line
    // OVER it is flagged, with its overage; the flag is a
    // guide for splitting, never a block on editing or
    // saving — the compiled CDG wraps long lines regardless.
    const lineLimit = (typeof CdgRender !== 'undefined' && CdgRender.lineCharLimit)
        ? CdgRender.lineCharLimit(typeof PkgBuild !== 'undefined' ? PkgBuild.rasterizeWordCanvas : null)
        : 0;
    // Page break divider (v0.8.35): a visible marker row
    // in the gap above line li wherever a break sits
    // (either side of the gap can carry it), with its own
    // remove button. li may be one past the last line for
    // a trailing break-after.
    const breakDivider = (li) => {
        const d = document.createElement('div');
        d.className = 'pageBreakRow';
        const label = document.createElement('span');
        label.textContent = '— Page break —';
        const rm = document.createElement('button');
        rm.textContent = 'Remove break';
        rm.title = 'Remove this page break';
        rm.onclick = () => { E.setPageBreak(session, li, false); if (li > 0) E.setPageBreakAfter(session, li - 1, false); commitEdit(); };
        d.appendChild(label);
        d.appendChild(rm);
        return d;
    };
    session.lines.forEach((line, li) => {
        const timing = E.lineTiming(session, li);
        if (E.pageBreakBefore(session.lines, li)) list.appendChild(breakDivider(li));
        const row = document.createElement('div');
        row.className = 'lineRow' + (sel.line === li ? ' selected' : '') + (playing === li ? ' playing' : '');
        const head = document.createElement('div');
        head.className = 'row';
        head.style.flexWrap = 'nowrap';
        const time = document.createElement('button');
        time.className = 'ltime';
        time.textContent = timing ? fmt(timing.start) : '--.-';
        time.title = 'Seek to this line and select it';
        time.onclick = () => { selectLine(li, -1); if (timing) seek(timing.start); };
        const text = document.createElement('span');
        text.className = 'ltext';
        text.textContent = line.text || '(blank)';
        if (E.isCountInLine(line.text)) text.title = 'Count-in line: markers light in sequence across its window';
        text.onclick = () => selectLine(li, -1);
        const tag = document.createElement('select');
        tag.className = 'tagSel';
        tag.title = 'Duet singer tag for this line';
        for (const [value, label] of [['singer1', 'Singer 1'], ['singer2', 'Singer 2'], ['both', 'Both']]) {
            const opt = document.createElement('option');
            opt.value = value; opt.textContent = label;
            tag.appendChild(opt);
        }
        tag.value = E.singerTagOf(line);
        tag.onchange = () => { E.setSingerTag(session, li, tag.value); commitEdit(); };
        head.appendChild(time);
        head.appendChild(text);
        const over = lineLimit ? (line.text || '').length - lineLimit : 0;
        if (over > 0) {
            const chars = document.createElement('span');
            chars.className = 'lchars';
            chars.textContent = over + ' over';
            chars.title = 'This line is ' + over + ' characters over the CDG line guide (' + lineLimit + '): the compiled track will wrap it onto a second row. Split the line to choose the break yourself.';
            head.appendChild(chars);
        }
        head.appendChild(tag);
        row.appendChild(head);

        const tools = document.createElement('div');
        tools.className = 'lineTools';
        const mkBtn = (label, title, fn) => {
            const b = document.createElement('button');
            b.textContent = label; b.title = title;
            b.onclick = () => fn();
            tools.appendChild(b);
            return b;
        };
        const startEdit = document.createElement('div');
        startEdit.className = 'lineEdit';
        const startInput = document.createElement('input');
        startInput.type = 'number'; startInput.step = '0.01'; startInput.min = '0';
        startInput.style.width = '90px';
        startInput.value = timing ? timing.start : '';
        const startGo = document.createElement('button');
        startGo.textContent = 'Set';
        startGo.onclick = () => { E.setLineStart(session, li, parseFloat(startInput.value)); commitEdit(); };
        startEdit.appendChild(startInput); startEdit.appendChild(startGo);
        mkBtn('Set start…', 'Set this line\'s exact start time (seconds)', () => startEdit.classList.toggle('open'));

        const textEdit = document.createElement('div');
        textEdit.className = 'lineEdit';
        const textInput = document.createElement('input');
        textInput.type = 'text'; textInput.value = line.text; textInput.style.flex = '1';
        const textGo = document.createElement('button');
        textGo.textContent = 'Save text';
        textGo.onclick = () => { E.editLineText(session, li, textInput.value, duration()); commitEdit(); };
        textEdit.appendChild(textInput); textEdit.appendChild(textGo);
        mkBtn('Edit text…', 'Edit this line\'s text (timings keep their positions)', () => textEdit.classList.toggle('open'));

        mkBtn('Split', 'Split this line at the selected word, or in the middle', () => {
            const at = sel.line === li && sel.word > 0 ? sel.word : undefined;
            if (E.splitLine(session, li, at) >= 0) commitEdit();
        });
        mkBtn('Reset line', 'Clear this line\'s timings (the words stay; nothing comes back from the draft)', () => { E.clearLineTimings(session, li); commitEdit(); });
        mkBtn('Delete', 'Delete this line', () => { E.deleteLine(session, li); sel = { line: -1, word: -1 }; commitEdit(); });
        mkBtn('Add above', 'Add a new line above this one', () => { const ni = E.addLineAbove(session, li, '', duration()); sel = { line: ni, word: -1 }; commitEdit(); });
        mkBtn('Add below', 'Add a new line below this one', () => { const ni = E.addLineBelow(session, li, '', duration()); sel = { line: ni, word: -1 }; commitEdit(); });
        const aboveBtn = mkBtn('Break above', 'Start a new CDG page at this line, however much room the page has left (click again to remove the break)', () => { E.setPageBreak(session, li, !line.pageBreak); commitEdit(); });
        if (line.pageBreak) aboveBtn.classList.add('on');
        const belowOn = li + 1 < session.lines.length ? !!session.lines[li + 1].pageBreak : !!line.pageBreakAfter;
        const belowBtn = mkBtn('Break below', 'Start a new CDG page after this line, however much room the page has left (click again to remove the break)', () => {
            if (li + 1 < session.lines.length) E.setPageBreak(session, li + 1, !session.lines[li + 1].pageBreak);
            else E.setPageBreakAfter(session, li, !line.pageBreakAfter);
            commitEdit();
        });
        if (belowOn) belowBtn.classList.add('on');
        mkBtn('Move up', 'Move this line up one', () => { if (E.moveLine(session, li, -1)) { sel = { line: li - 1, word: -1 }; commitEdit(); } });
        mkBtn('Move down', 'Move this line down one', () => { if (E.moveLine(session, li, 1)) { sel = { line: li + 1, word: -1 }; commitEdit(); } });
        if (E.isCountInLine(line.text)) {
            mkBtn('Space pips evenly', 'Re-space this count-in line\'s pips evenly across the gap it sits in', () => { if (E.spaceCountInEvenly(session, li, duration())) commitEdit(); });
        }
        row.appendChild(tools);
        row.appendChild(startEdit);
        row.appendChild(textEdit);
        list.appendChild(row);
    });
    if (session.lines.length && session.lines[session.lines.length - 1].pageBreakAfter) {
        list.appendChild(breakDivider(session.lines.length));
    }
}

function selectLine(li, wi) {
    sel = { line: li, word: wi === undefined ? -1 : wi };
    const timing = E.lineTiming(session, li);
    if (timing) ensureVisible(timing.start);
    renderLineList();
    renderPreview();
    drawWave();
}

function ensureVisible(t) {
    const visible = $('wave').clientWidth / pxPerSec;
    if (t < viewStart || t > viewStart + visible) viewStart = Math.max(0, t - visible * 0.25);
}

// --- History / edits ---------------------------------------------
function commitEdit() {
    history.commit(session);
    refreshEditButtons();
    markPreviewStale();
    renderLineList();
    renderPreview();
    drawWave();
}

function refreshEditButtons() {
    $('undoBtn').disabled = !history.canUndo();
    $('redoBtn').disabled = !history.canRedo();
}

$('undoBtn').onclick = () => { const s = history.undo(); if (s) { session = s; refreshEditButtons(); markPreviewStale(); renderLineList(); renderPreview(); drawWave(); } };
$('redoBtn').onclick = () => { const s = history.redo(); if (s) { session = s; refreshEditButtons(); markPreviewStale(); renderLineList(); renderPreview(); drawWave(); } };
$('resetAllBtn').onclick = () => { E.clearTimings(session, 0); commitEdit(); };
$('resetFromBtn').onclick = () => {
    const from = sel.line >= 0 ? sel.line : Math.max(0, currentLineAt(master.currentTime || 0));
    E.clearTimings(session, from);
    commitEdit();
};
$('restoreBtn').onclick = () => { if (draft) { E.restoreFromDraft(session, draft, 0); commitEdit(); } };
$('shiftDownBtn').onclick = () => { E.shiftAllTimings(session, -0.1); commitEdit(); };
$('shiftUpBtn').onclick = () => { E.shiftAllTimings(session, 0.1); commitEdit(); };
$('shiftApplyBtn').onclick = () => {
    const ms = parseFloat($('shiftMs').value);
    if (isFinite(ms) && ms !== 0) { E.shiftAllTimings(session, ms / 1000); commitEdit(); }
};

$('saveBtn').onclick = async () => {
    $('saveNote').textContent = 'Saving…';
    try {
        const out = await api('PUT', 'api/jobs/' + encodeURIComponent(jobId) + '/timings', { session });
        let note = 'Saved ' + new Date().toLocaleTimeString() +
            (out.dropped ? ' (' + out.dropped + ' untimed line(s) left out of the LRC)' : '');
        if (fontDirty) {
            try {
                await saveFontIfDirty();
                note += ' Package font saved.';
            } catch (e) {
                note += ' The package font did NOT save: ' + e.message;
            }
        }
        $('saveNote').textContent = note;
    } catch (e) {
        $('saveNote').textContent = e.message;
    }
};

// Build package straight from the editor (v0.8.13, Bruce's
// ask): save the session first so the package carries what is
// on screen, then run the shared build — the same saved-card
// render and POST /package the Title Card page's build ends
// with.
$('buildPkgBtn').onclick = async () => {
    const btn = $('buildPkgBtn');
    btn.disabled = true;
    $('pkgStatus').textContent = 'Saving, then rendering and packaging…';
    try {
        await api('PUT', 'api/jobs/' + encodeURIComponent(jobId) + '/timings', { session });
        // A changed package font saves before the build, so
        // the build (which reads the saved card) bakes the
        // font the preview is showing.
        await saveFontIfDirty();
        const pkg = await PkgBuild.buildPackage(jobId, api);
        $('pkgStatus').textContent = PkgBuild.describe(pkg);
        const dl = $('pkgDownload');
        dl.classList.remove('hidden');
        dl.href = 'api/jobs/' + encodeURIComponent(jobId) + '/package.zip';
    } catch (e) {
        $('pkgStatus').textContent = 'Package failed: ' + e.message;
    } finally {
        btn.disabled = false;
    }
};

// --- Playback ------------------------------------------------------
function seek(t) {
    const target = Math.max(0, Math.min(t, duration() || t));
    instAudio.currentTime = target;
    if (hasStems) vocAudio.currentTime = target;
}

function setPlaying(play) {
    if (play) {
        if (hasStems) { vocAudio.currentTime = instAudio.currentTime; vocAudio.play().catch(() => {}); }
        instAudio.play().catch(() => {});
    } else {
        instAudio.pause();
        if (hasStems) vocAudio.pause();
    }
    $('playBtn').textContent = play ? '⏸ Pause' : '▶ Play';
}

$('playBtn').onclick = () => setPlaying(master.paused);

// The transport scrub bar (Bruce, Dec 9, 2026): a dedicated
// playback scrubber up by Play, independent of the timeline
// and minimap mover bars. It shows whole-song progress;
// clicking or dragging it seeks the audio (and the playhead
// follows in the tick loop). While the user is dragging it,
// the tick loop must not fight the thumb, so a scrubbing
// flag gates the per-frame value write.
let scrubbing = false;
$('scrubBar').addEventListener('pointerdown', () => { scrubbing = true; });
window.addEventListener('pointerup', () => { scrubbing = false; });
$('scrubBar').addEventListener('input', () => {
    const dur = duration();
    if (dur > 0) seek((parseFloat($('scrubBar').value) / 1000) * dur);
});

function setRate(rate) {
    instAudio.playbackRate = rate;
    vocAudio.playbackRate = rate;
    $('rateSel').value = String(rate);
}
$('rateSel').onchange = () => setRate(parseFloat($('rateSel').value));

function applyStems() {
    const modeSel = $('stemSel').value;
    instAudio.volume = modeSel === 'vocals' ? 0 : 1;
    vocAudio.volume = modeSel === 'instrumental' ? 0 : 1;
}
$('stemSel').onchange = applyStems;

document.addEventListener('keydown', (ev) => {
    const tagName = (ev.target && ev.target.tagName) || '';
    if (/INPUT|TEXTAREA|SELECT/.test(tagName)) return;
    if (ev.key === 'ArrowLeft') { seek(master.currentTime - (ev.shiftKey ? 1 : 5)); ev.preventDefault(); return; }
    if (ev.key === 'ArrowRight') { seek(master.currentTime + (ev.shiftKey ? 1 : 5)); ev.preventDefault(); return; }
    if (!syncOn) {
        if (ev.code === 'Space') { setPlaying(master.paused); ev.preventDefault(); }
        return;
    }
    // Start Sync pass: HOLD space per word, release between words.
    if (ev.code === 'Space') {
        ev.preventDefault();
        if (!ev.repeat) {
            const pos = C.wordTapDown(session, master.currentTime);
            if (pos) { sel = { line: pos.line, word: pos.word }; markPreviewStale(); renderPreview(); }
        }
        return;
    }
    if (ev.key === 'Backspace') {
        ev.preventDefault();
        const now = Date.now();
        const pos = C.nextWordPos(session);
        const current = pos ? pos.line : session.lines.length - 1;
        E.clearLineTimings(session, current);
        if (now - lastBackspaceAt < 900 && current > 0) E.clearLineTimings(session, current - 1);
        lastBackspaceAt = now;
        markPreviewStale();
        renderLineList(); renderPreview(); drawWave();
        return;
    }
    if (ev.key === 's' || ev.key === 'S') {
        setRate(master.playbackRate === 1 ? 0.5 : 1);
    }
});
document.addEventListener('keyup', (ev) => {
    if (!syncOn || ev.code !== 'Space') return;
    ev.preventDefault();
    C.wordTapUp(session, master.currentTime);
    markPreviewStale();
    renderPreview();
    drawWave();
});

$('startSyncBtn').onclick = () => {
    syncOn = !syncOn;
    $('startSyncBtn').textContent = syncOn ? 'Stop Sync' : 'Start Sync';
    $('startSyncBtn').classList.toggle('on', syncOn);
    $('syncHint').classList.toggle('hidden', !syncOn);
    if (!syncOn) commitEdit();
    else if (master.paused) setPlaying(true);
};

// --- Waveform + minimap ---------------------------------------------
function visibleSec() { return $('wave').clientWidth / pxPerSec; }

function setupCanvas(canvas) {
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, w, h };
}

// Timeline colours follow the reference editor: lyric blocks
// are green (brighter while sounding, brightest when
// selected), the waveform is purple, the playhead white, and
// the selected block takes an amber outline.
function blockColour(block, t) {
    if (sel.line === block.line && (mode === 'lines' || sel.word === block.word)) return '#22c55e';
    if (t >= block.start && t <= block.end) return '#4ade80';
    return '#16a34a';
}

// Count-in pips draw as HANDLES, not spans (Bruce, Dec 15,
// 2026): a pip is a moment, not a duration, and its word's
// span — seconds wide, uneven, sometimes zero width — made
// the neighbouring pips impossible to grab. In Words mode a
// count-in word block draws (and hit-tests) as a slim
// fixed-width handle at its start time; dragging the handle
// moves that pip's start (E.moveCountInPip). Sung-word
// blocks keep their span geometry exactly as before.
const PIP_HANDLE_PX = 6;
function blockGeom(block) {
    const x1 = (block.start - viewStart) * pxPerSec;
    if (mode === 'words' && block.kind === 'word' && block.countIn) return { x1, x2: x1 + PIP_HANDLE_PX };
    return { x1, x2: Math.max(x1 + 6, (Math.max(block.end, block.start + 0.05) - viewStart) * pxPerSec) };
}

function drawWave() {
    const canvas = $('wave');
    if (!canvas.clientWidth) return;
    const { ctx, w, h } = setupCanvas(canvas);
    const dur = duration();
    const t = master.currentTime || 0;
    ctx.clearRect(0, 0, w, h);
    const xFor = (sec) => (sec - viewStart) * pxPerSec;
    const blocks = E.displayBlocksForSession(session, mode, dur);
    const bandY = 6, bandH = h - 12;
    for (const block of blocks) {
        const { x1, x2 } = blockGeom(block);
        if (x2 < 0 || x1 > w) continue;
        ctx.fillStyle = blockColour(block, t);
        // Placeholder blocks (untimed words spread across
        // their line's estimated window) draw faintest: they
        // are estimates to correct, not timings.
        ctx.globalAlpha = block.placeholder ? 0.3 : block.countIn ? 0.4 : 0.75;
        ctx.fillRect(x1, bandY, x2 - x1, bandH);
        ctx.globalAlpha = 1;
        const selected = sel.line === block.line && (mode === 'lines' || sel.word === block.word);
        const playing = t >= block.start && t <= block.end;
        if (selected || playing) {
            ctx.strokeStyle = selected ? '#f59e0b' : '#facc15';
            ctx.lineWidth = 2;
            ctx.strokeRect(x1 + 1, bandY + 1, x2 - x1 - 2, bandH - 2);
            ctx.lineWidth = 1;
        }
    }
    if (peaks && peaks.length && dur > 0) {
        ctx.fillStyle = 'rgba(167,139,250,0.85)';
        const mid = h * 0.5, amp = h * 0.44;
        for (let x = 0; x < w; x++) {
            const sec = viewStart + x / pxPerSec;
            const idx = Math.floor((sec / dur) * peaks.length);
            const pk = peaks[Math.max(0, Math.min(peaks.length - 1, idx))];
            if (!pk) continue;
            ctx.fillRect(x, mid - pk.max * amp, 1, Math.max(1, (pk.max - pk.min) * amp));
        }
    }
    // Block labels last, so the waveform never paints over them.
    ctx.fillStyle = '#f8fafc';
    ctx.font = '11px system-ui';
    for (const block of blocks) {
        const { x1, x2 } = blockGeom(block);
        if (x2 < 0 || x1 > w || x2 - x1 <= 30) continue;
        ctx.fillText(block.text, x1 + 4, bandY + bandH / 2 + 4, x2 - x1 - 6);
    }
    const px = xFor(t);
    if (px >= 0 && px <= w) {
        ctx.strokeStyle = '#f8fafc';
        ctx.lineWidth = 2;
        ctx.beginPath(); ctx.moveTo(px, 0); ctx.lineTo(px, h); ctx.stroke();
        ctx.lineWidth = 1;
    }
    drawMinimap();
}

function drawMinimap() {
    const canvas = $('minimap');
    if (!canvas.clientWidth) return;
    const { ctx, w, h } = setupCanvas(canvas);
    const dur = duration();
    ctx.clearRect(0, 0, w, h);
    if (!dur) return;
    const xFor = (sec) => (sec / dur) * w;
    const t = master.currentTime || 0;
    // The reference minimap is a purple strip: purple bed,
    // green blocks over it, white window outline and playhead.
    ctx.fillStyle = 'rgba(124,58,237,0.35)';
    ctx.fillRect(0, 0, w, h);
    for (const block of E.displayBlocksForSession(session, mode, dur)) {
        ctx.fillStyle = blockColour(block, t);
        ctx.fillRect(xFor(block.start), h * 0.25, Math.max(2, xFor(block.end) - xFor(block.start)), h * 0.5);
    }
    ctx.strokeStyle = '#e5e7eb';
    ctx.strokeRect(xFor(viewStart), 1, Math.max(6, xFor(viewStart + visibleSec()) - xFor(viewStart)), h - 2);
    const px = xFor(t);
    ctx.strokeStyle = '#f8fafc';
    ctx.beginPath(); ctx.moveTo(px, 0); ctx.lineTo(px, h); ctx.stroke();
}

// The minimap click seeks the AUDIO to the clicked song
// position and centres the window on it; dragging scrubs.
// It used to move only the view window: the audio never
// moved, and the tick loop then snapped the window back to
// the playhead, so every click into the bar appeared to
// restart the song from wherever the audio sat — usually
// the top (Bruce, Dec 9, 2026: "every time I click into
// the word/line mover bar, the song restarts").
let minimapScrub = false;
function minimapSeek(ev) {
    const rect = $('minimap').getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
    const dur = duration();
    if (!dur) return;
    const t = frac * dur;
    seek(t);
    viewStart = Math.max(0, Math.min(Math.max(0, dur - visibleSec()), t - visibleSec() / 2));
    drawWave();
}
$('minimap').addEventListener('pointerdown', (ev) => {
    minimapScrub = true;
    $('minimap').setPointerCapture(ev.pointerId);
    minimapSeek(ev);
});
$('minimap').addEventListener('pointermove', (ev) => { if (minimapScrub) minimapSeek(ev); });
$('minimap').addEventListener('pointerup', () => { minimapScrub = false; });

$('zoomSlider').addEventListener('input', () => {
    // Zoom around the selected line's start when there is a
    // selection, else the playhead, else the view centre —
    // the anchor keeps its on-screen pixel so the thing being
    // worked on never slides away while zooming.
    const w = $('wave').clientWidth || 1;
    let anchor = viewStart + visibleSec() / 2;
    const selTiming = sel.line >= 0 ? E.lineTiming(session, sel.line) : null;
    if (selTiming) anchor = selTiming.start;
    else if (master.currentTime > 0) anchor = master.currentTime;
    const anchorPx = (anchor - viewStart) * pxPerSec;
    if (anchorPx < 0 || anchorPx > w) anchor = viewStart + visibleSec() / 2;
    const keepPx = Math.min(w, Math.max(0, (anchor - viewStart) * pxPerSec));
    pxPerSec = E.zoomPxPerSec(basePxPerSec, parseFloat($('zoomSlider').value), zoomMaxPercent);
    viewStart = Math.max(0, anchor - keepPx / pxPerSec);
    drawWave();
});
// The Max zoom field rescales the slider in place, in this
// session: the slider's max becomes the new value, a zoom
// sitting past the new max clamps down to it, and the
// setting persists on this machine.
$('zoomSlider').max = String(zoomMaxPercent);
$('zoomMaxInput').value = String(zoomMaxPercent);
$('zoomMaxInput').addEventListener('change', () => {
    zoomMaxPercent = E.clampZoomMaxPercent(parseFloat($('zoomMaxInput').value));
    $('zoomMaxInput').value = String(zoomMaxPercent);
    try { localStorage.setItem(ZOOM_MAX_STORAGE_KEY, String(zoomMaxPercent)); } catch (e) { /* the session keeps the new max even if storage refuses */ }
    $('zoomSlider').max = String(zoomMaxPercent);
    if (parseFloat($('zoomSlider').value) > zoomMaxPercent) {
        $('zoomSlider').value = String(zoomMaxPercent);
        $('zoomSlider').dispatchEvent(new Event('input'));
    }
});
$('modeSel').onchange = () => { mode = $('modeSel').value; drawWave(); };

// Drag a block's edges to trim it; drag its BODY to move the
// whole block (Bruce, Dec 9, 2026: "I think it should be the
// center of the block" — moving a word or line meant moving
// the front edge, then the back edge). A press inside a block
// that never travels is still a plain click: select + seek.
// In Lines mode either edge RESIZES the line: the words
// re-fit the new span in equal shares, down to a per-word
// floor (Bruce, Dec 21, 2026); the body drag is what moves
// a whole line in that mode.
let drag = null;
let pendingMove = null;
const MOVE_THRESHOLD_PX = 4;
function waveTime(ev) {
    const rect = $('wave').getBoundingClientRect();
    return viewStart + (ev.clientX - rect.left) / pxPerSec;
}
// Hit-test in PIXEL space with a minimum grab width: an edge
// handle is always at least GRAB_PX wide on screen, however
// far out the zoom sits, and the nearest edge wins — so even
// a sliver block (both handles overlapping) can be grabbed by
// its closer edge and extended. Returns { block, edge } with
// edge 'start' | 'end' near an edge, edge null inside a block,
// or null over empty timeline.
function hitTestWave(ev) {
    const GRAB_PX = 8;
    const rect = $('wave').getBoundingClientRect();
    const clickX = ev.clientX - rect.left;
    const blocks = E.displayBlocksForSession(session, mode, duration());
    let hit = null, hitDist = Infinity, insideHit = null;
    for (const block of blocks) {
        const { x1, x2 } = blockGeom(block);
        if (x2 < -GRAB_PX || x1 > rect.width + GRAB_PX) continue;
        if (mode === 'words' && block.kind === 'word' && block.countIn) {
            // A pip handle: the whole handle is the grab
            // zone, and a hit is a pip drag (edge 'pip') —
            // never an edge trim or a body move.
            const dPip = Math.abs(clickX - (x1 + PIP_HANDLE_PX / 2));
            if (dPip <= GRAB_PX + PIP_HANDLE_PX / 2 && dPip < hitDist) { hit = { block, edge: 'pip' }; hitDist = dPip; }
            continue;
        }
        const dStart = Math.abs(clickX - x1), dEnd = Math.abs(clickX - x2);
        if (dStart <= GRAB_PX && dStart < hitDist) { hit = { block, edge: 'start' }; hitDist = dStart; }
        if (dEnd <= GRAB_PX && dEnd < hitDist) { hit = { block, edge: 'end' }; hitDist = dEnd; }
        if (clickX >= x1 && clickX <= x2) insideHit = { block, edge: null };
    }
    return hit || insideHit;
}
$('wave').addEventListener('pointerdown', (ev) => {
    const t = waveTime(ev);
    const hit = hitTestWave(ev);
    if (hit) {
        sel = { line: hit.block.line, word: hit.block.word };
        if (hit.edge) {
            // A line with at most one timed word is re-tiled
            // whole on the grab (v0.8.29): every word takes a
            // chained equal share of the line's drawn window
            // first, so the drag below runs on real borders.
            // In Lines mode too — an untimed line's edge drag
            // otherwise had no timing for the fit to fit, and
            // a one-timed-word line fit only that word. Lines
            // with two or more timed words are never re-tiled
            // (their hand timings stand), and pip drags are
            // count-in business: both skip this.
            if (hit.edge !== 'pip') {
                E.retileLineWords(session, hit.block.line, duration());
            }
            // Grabbing a word in an equal-share tiling group
            // stamps the whole group's drawn spans real first
            // (v0.8.27): v0.8.26 draws the group tiled, but
            // the timed word's stored span can be far wider
            // than its drawn share, and the edge move below
            // works on the stored span against the followers'
            // drawn borders — the first move clamped the
            // stored end down to the first share and
            // collapsed the line. Lines mode and pip drags
            // carry no tiling groups and skip this.
            if (mode === 'words' && hit.edge !== 'pip') {
                E.stampTilingGroup(session, hit.block.line, hit.block.word, duration());
                const gw = session.lines[hit.block.line].words[hit.block.word];
                if (hit.block.placeholder && gw && gw.start !== null) hit.block.placeholder = false;
            }
            // Grabbing a PLACEHOLDER block's edge makes it
            // real: stamp the word with the placeholder's
            // span first, so the edge move below has a timing
            // to move (moveWordEdge refuses untimed words).
            if (hit.block.placeholder) {
                const w = session.lines[hit.block.line].words[hit.block.word];
                if (w && w.start === null) { w.start = hit.block.start; w.end = hit.block.end; }
                hit.block.placeholder = false;
            }
            drag = hit;
            // The word-drag border rule (Bruce, Dec 15,
            // 2026) judges neighbours by their drawn
            // positions: snapshot the untimed words'
            // placeholder spans now (after any stamp above),
            // so the drag's borders are the blocks on screen
            // for the whole drag. Lines mode and pip drags
            // carry no border rule and get no snapshot.
            drag.positions = (mode === 'words' && hit.edge !== 'pip')
                ? E.placeholderPositions(session, duration()) : null;
            $('wave').style.cursor = 'ew-resize';
            $('wave').setPointerCapture(ev.pointerId);
            return;
        }
        // Inside a block: possibly a click, possibly a move.
        // Selection renders now (as a click always did); the
        // seek waits for the release, and never fires at all
        // if the press turns into a move drag.
        renderLineList(); renderPreview(); drawWave();
        pendingMove = { block: hit.block, downX: ev.clientX, downT: t, applied: 0, active: false };
        $('wave').setPointerCapture(ev.pointerId);
        return;
    }
    seek(t);
});
$('wave').addEventListener('pointermove', (ev) => {
    if (pendingMove) {
        const pm = pendingMove;
        const t = waveTime(ev);
        if (!pm.active) {
            if (Math.abs(ev.clientX - pm.downX) < MOVE_THRESHOLD_PX) return;
            // The move takes over. A line with at most one
            // timed word is re-tiled whole first (v0.8.29),
            // exactly like an edge grab, in Lines mode too:
            // the body move below shifts timed words only,
            // so an untimed line could not move at all and a
            // one-timed-word line moved just its anchor word,
            // leaving the rest blank.
            E.retileLineWords(session, pm.block.line, duration());
            // A word in an equal-share tiling group stamps
            // its whole group real first (v0.8.27), exactly
            // like an edge grab: the body move below clamps
            // against the same borders, and the group's
            // timed word could otherwise only move backward,
            // dragging its stored span with it.
            if (mode === 'words' && pm.block.word >= 0) {
                E.stampTilingGroup(session, pm.block.line, pm.block.word, duration());
                const gw = session.lines[pm.block.line].words[pm.block.word];
                if (pm.block.placeholder && gw && gw.start !== null) pm.block.placeholder = false;
            }
            // A PLACEHOLDER block is stamped real first,
            // exactly like an edge grab, so there is a timing
            // to move.
            if (pm.block.placeholder && pm.block.word >= 0) {
                const w = session.lines[pm.block.line].words[pm.block.word];
                if (w && w.start === null) { w.start = pm.block.start; w.end = pm.block.end; }
                pm.block.placeholder = false;
            }
            // Border-rule snapshot, as on an edge grab:
            // taken at activation, after the stamp, so the
            // borders match the session this drag moves in.
            if (mode === 'words' && pm.positions === undefined) {
                pm.positions = E.placeholderPositions(session, duration());
            }
            pm.active = true;
            $('wave').style.cursor = 'grabbing';
        }
        // Shift measured from the press point and applied
        // through the clamped helpers, tracking how much has
        // actually applied: the block follows the pointer
        // exactly, rides a boundary without sticking, and
        // keeps its duration and internal spacing.
        const step = (t - pm.downT) - pm.applied;
        if (step !== 0) {
            const appliedNow = mode === 'lines'
                ? C.moveLineBy(session, pm.block.line, step, duration())
                : C.moveWordBlock(session, pm.block.line, pm.block.word, step, duration(), pm.positions);
            if (appliedNow !== null) pm.applied += appliedNow;
        }
        renderPreview();
        drawWave();
        return;
    }
    if (!drag) {
        // Hover feedback: ew-resize over an edge handle, grab
        // over a block body, default over empty timeline.
        const hit = hitTestWave(ev);
        $('wave').style.cursor = hit ? (hit.edge ? 'ew-resize' : 'grab') : '';
        return;
    }
    const t = waveTime(ev);
    const { block, edge } = drag;
    if (mode === 'lines') {
        if (edge === 'start') E.fitLineStart(session, block.line, t);
        else E.fitLineEnd(session, block.line, t);
    } else if (edge === 'pip') {
        E.moveCountInPip(session, block.line, block.word, t, duration());
    } else {
        C.moveWordEdge(session, block.line, block.word, edge, t, drag.positions);
    }
    renderPreview();
    drawWave();
});
function endWavePointer(seekOnClick) {
    if (pendingMove) {
        const pm = pendingMove;
        pendingMove = null;
        $('wave').style.cursor = '';
        if (pm.active) commitEdit();
        else if (seekOnClick) seek(pm.block.start);
        return;
    }
    if (drag) { drag = null; $('wave').style.cursor = ''; commitEdit(); }
}
$('wave').addEventListener('pointerup', () => endWavePointer(true));
$('wave').addEventListener('pointercancel', () => endWavePointer(false));

// --- Load --------------------------------------------------------------
async function load() {
    if (!jobId) { $('loadError').textContent = 'No job id in the URL.'; return; }
    try {
        const data = await api('GET', 'api/jobs/' + encodeURIComponent(jobId) + '/editor');
        job = data.job;
        draft = data.draft;
        session = data.timings;
        restoreLabel = data.restoreLabel;
        hasStems = data.hasStems;
        $('restoreBtn').textContent = restoreLabel;
        $('restoreBtn').disabled = !draft;
        $('jobName').textContent = ([job.artist, job.title].filter(Boolean).join(' - ') || '(untitled)') +
            ' · ' + window.KaraokeIntent.labelOf(job) + ' · draft source: ' + data.draftSource;
        $('downloadBtn').href = 'api/jobs/' + encodeURIComponent(jobId) + '/lyrics.lrc';
        const files = job.files || {};
        if (files.instrumental) instAudio.src = 'api/jobs/' + encodeURIComponent(jobId) + '/file/instrumental';
        else if (files.source) instAudio.src = 'api/jobs/' + encodeURIComponent(jobId) + '/file/source';
        if (hasStems) {
            vocAudio.src = 'api/jobs/' + encodeURIComponent(jobId) + '/file/vocals';
            $('stemWrap').classList.remove('hidden');
            applyStems();
        }
        history.reset(session);
        refreshEditButtons();
        renderLineList();
        syncFontControls();
        // The CDG preview renders the job's saved card, the
        // way the package build does. A card that will not
        // load leaves the preview on the renderer's default
        // palette with no title card; the lyrics stay exact.
        try {
            previewCard = await PkgBuild.loadCardRender(jobId, api);
            markPreviewStale();
            // loadCardRender applied the card's package font
            // to the shared rasterizer; the controls show it.
            syncFontControls();
        } catch (e) { /* the fallback above stands */ }
        try {
            const wave = await api('GET', 'api/jobs/' + encodeURIComponent(jobId) + '/waveform');
            peaks = wave.peaks;
            waveDuration = wave.duration || 0;
            if (waveDuration) {
                basePxPerSec = Math.max(4, $('wave').clientWidth / Math.min(waveDuration, 60));
                pxPerSec = basePxPerSec;
                $('zoomSlider').value = '100';
            }
        } catch (e) { /* blocks still draw without a waveform */ }
        // Auto-seeded page breaks (v0.8.36): the page
        // starts pagination chooses on its own are
        // materialised as break markers in the session, so
        // they are on screen — visible, movable, removable
        // — from the first open, not invisible pagination
        // Bruce has to guess at. The planner wired in is
        // this page's own compile path (cdgrender plus the
        // package rasterizer, at the font the card load
        // above just applied), so the seeded starts are the
        // compiled package's starts. Once per job:
        // breaksSeeded rides the session through Save, and
        // a job whose breaks were deleted by hand never
        // grows them back. The seeded session becomes the
        // history baseline, so an undo cannot un-seed it.
        try {
            if (E.seedPageBreaks(session, {
                sessionToRenderLines: CdgRender.sessionToRenderLines,
                planPages: CdgRender.planPages,
                rasterizeWord: PkgBuild.rasterizeWordCanvas,
                spacePx: 6,
                durationSec: duration()
            })) {
                history.reset(session);
                refreshEditButtons();
                renderLineList();
            }
        } catch (e) { /* an unseeded open beats no open: the hand Break controls still work */ }
        drawWave();
    } catch (e) {
        $('loadError').textContent = e.message;
    }
}

function tick() {
    const t = master.currentTime || 0;
    $('timeLabel').textContent = fmt(t) + ' / ' + fmt(duration());
    const dur = duration();
    if (!scrubbing && dur > 0) $('scrubBar').value = String(Math.max(0, Math.min(1000, Math.round(1000 * t / dur))));
    if (hasStems && !master.paused && Math.abs(vocAudio.currentTime - t) > 0.2) vocAudio.currentTime = t;
    if (t < viewStart || t > viewStart + visibleSec()) {
        if (!master.paused) viewStart = Math.max(0, t - 1);
    }
    renderPreview();
    drawWave();
    requestAnimationFrame(tick);
}

window.addEventListener('resize', drawWave);
load().then(() => requestAnimationFrame(tick));
