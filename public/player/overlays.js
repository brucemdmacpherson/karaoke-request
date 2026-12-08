// Edit Video Overlays dialog controller (browser player, v3.9.5
// editor, v3.9.8 in-page dialog). Mirrors LYRX's Edit Video
// Overlays dialog: a list of overlays with enable checkboxes,
// Add/Remove/Up/Down/Clear, Load and Save as for named presets,
// and a Details panel (type Text or Image or Video, name, font
// and color for text, file picker for image/video, 3x3 position
// grid, size/rotation/opacity sliders).
//
// v3.9.8: the editor is a <dialog> in the operator tab, not a
// separate window. This script is loaded by index.html; the
// operator opens it with KaraokeOverlaysEditor.open(venueId).
// The overlay list, presets, and blobs are per-venue (v3.9.8):
// the keys are namespaced by the venue passed to open(), and
// without a venue they fall back to the old global keys.
//
// Every change is saved and the operator is told through the
// onChanged callback, so the operator can keep its in-memory copy
// fresh and broadcast to the singer display, which updates live.
// With no callback set, the change is broadcast directly on the
// player BroadcastChannel instead. Nothing is uploaded to the
// server.
(function () {
    'use strict';
    var $ = function (id) { return document.getElementById(id); };
    var DB = window.KaraokeDB;
    var Overlays = window.KaraokeOverlays;
    var BC_NAME = 'karaoke-browser-player';
    var bc = ('BroadcastChannel' in window) ? new BroadcastChannel(BC_NAME) : null;

    var overlays = [];
    var presets = {};
    var selectedId = null;
    var venueId = null;
    var onChanged = null;

    function settingKey(name) { return DB.venueSettingKey(venueId, name); }
    function overlayKey(id) { return DB.venueOverlayKey(venueId, id); }

    function setStatus(text) { $('editorStatus').textContent = text || ''; }

    // In-page confirmation and name entry (Dec 8, 2026):
    // Bruce's standing rule is no native browser dialogs
    // anywhere in the app (they block the renderer thread the
    // karaoke audio path shares). The editor's three questions
    // (remove all overlays, replace overlays with a preset,
    // name a new preset) go through this small modal in
    // index.html instead.
    var editorConfirmResolve = null;
    var editorConfirmWired = false;
    function settleEditorConfirm(value) {
        var modal = $('editorConfirmModal');
        if (modal) modal.style.display = 'none';
        var resolve = editorConfirmResolve;
        editorConfirmResolve = null;
        if (resolve) resolve(value);
    }
    function askEditorConfirm(message) {
        return new Promise(function (resolve) {
            if (!editorConfirmWired) {
                editorConfirmWired = true;
                $('editorConfirmOk').addEventListener('click', function () { settleEditorConfirm(true); });
                $('editorConfirmCancel').addEventListener('click', function () { settleEditorConfirm(false); });
            }
            if (editorConfirmResolve) settleEditorConfirm(false);
            editorConfirmResolve = resolve;
            $('editorConfirmText').textContent = message;
            $('editorConfirmInputWrap').style.display = 'none';
            $('editorConfirmOk').textContent = 'OK';
            $('editorConfirmModal').style.display = 'flex';
        });
    }
    function askEditorName(message) {
        return new Promise(function (resolve) {
            if (!editorConfirmWired) {
                editorConfirmWired = true;
                $('editorConfirmOk').addEventListener('click', function () { settleEditorConfirm(true); });
                $('editorConfirmCancel').addEventListener('click', function () { settleEditorConfirm(false); });
            }
            if (editorConfirmResolve) settleEditorConfirm(false);
            editorConfirmResolve = function (ok) {
                resolve(ok ? $('editorConfirmInput').value : null);
            };
            $('editorConfirmText').textContent = message;
            $('editorConfirmInput').value = '';
            $('editorConfirmInputWrap').style.display = 'block';
            $('editorConfirmOk').textContent = 'Save';
            $('editorConfirmModal').style.display = 'flex';
            setTimeout(function () { try { $('editorConfirmInput').focus(); } catch (e) {} }, 50);
        });
    }

    function selected() {
        for (var i = 0; i < overlays.length; i++) {
            if (overlays[i].id === selectedId) return overlays[i];
        }
        return null;
    }

    async function persist() {
        overlays = Overlays.normalizeList(overlays);
        try { await DB.setSetting(settingKey('overlays'), overlays); } catch (e) {}
        // Tell the operator (same tab) so it can keep its copy
        // fresh and broadcast to the singer display; without a
        // callback, broadcast to the singer directly.
        if (onChanged) { try { onChanged(overlays); } catch (e) {} }
        else if (bc) bc.postMessage({ type: 'overlays', overlays: overlays });
    }

    async function persistPresets() {
        try { await DB.setSetting(settingKey('overlayPresets'), presets); } catch (e) {}
    }

    // --- list rendering ---------------------------------------------------
    function renderList() {
        var ul = $('overlayList');
        ul.innerHTML = '';
        if (!overlays.length) {
            var empty = document.createElement('li');
            empty.className = 'empty';
            empty.textContent = 'No overlays yet. Click + to add one.';
            ul.appendChild(empty);
        }
        overlays.forEach(function (ov) {
            var li = document.createElement('li');
            if (ov.id === selectedId) li.className = 'selected';
            var chk = document.createElement('input');
            chk.type = 'checkbox';
            chk.checked = !!ov.enabled;
            chk.setAttribute('aria-label', 'Enable ' + ov.name);
            // The row's click handler re-renders the list. If that
            // runs while the checkbox is mid-click, the checkbox is
            // destroyed before its toggle completes and the click
            // silently does nothing, so stop the click here.
            chk.addEventListener('click', function (ev) { ev.stopPropagation(); });
            // 'change' fires after the toggle, so chk.checked is the
            // new value; reading it in a 'click' handler gives the
            // old value and the toggle silently does nothing.
            chk.addEventListener('change', function () {
                ov.enabled = chk.checked;
                persist();
            });
            var name = document.createElement('span');
            name.className = 'ov-name';
            name.textContent = ov.name;
            var kind = document.createElement('span');
            kind.className = 'ov-kind';
            kind.textContent = '(' + (ov.type === 'text' ? 'text' : 'image/video') + ')';
            li.appendChild(chk);
            li.appendChild(name);
            li.appendChild(kind);
            li.addEventListener('click', function () {
                selectedId = ov.id;
                renderList();
                renderDetails();
            });
            ul.appendChild(li);
        });
        var hasSelection = !!selected();
        $('removeOverlayBtn').disabled = !hasSelection;
        $('upOverlayBtn').disabled = !hasSelection;
        $('downOverlayBtn').disabled = !hasSelection;
    }

    // --- details rendering -------------------------------------------------
    function renderDetails() {
        var ov = selected();
        var panel = $('detailsPanel');
        if (!ov) {
            panel.style.opacity = '0.4';
            return;
        }
        panel.style.opacity = '';
        $('typeTextRadio').checked = ov.type === 'text';
        $('typeImageRadio').checked = ov.type !== 'text';
        $('overlayNameInput').value = ov.name;
        $('fontFamilySel').value = ov.fontFamily;
        $('fontSizeRange').value = ov.fontSize;
        $('fontSizeValue').textContent = ov.fontSize + 'px';
        $('textColorInput').value = ov.color;
        $('textFields').style.display = ov.type === 'text' ? '' : 'none';
        $('mediaFields').style.display = ov.type === 'text' ? 'none' : '';
        $('mediaFileName').textContent = ov.mediaName || 'none';
        var grid = $('posGrid');
        var buttons = grid.querySelectorAll('button');
        buttons.forEach(function (b) {
            b.classList.toggle('active', b.getAttribute('data-position') === ov.position);
        });
        var sizeRange = $('sizeRange');
        if (ov.type === 'text') {
            sizeRange.min = '12'; sizeRange.max = '120';
            $('sizeValue').textContent = ov.size + 'px';
        } else {
            sizeRange.min = '5'; sizeRange.max = '50';
            $('sizeValue').textContent = ov.size + '% of screen width';
        }
        sizeRange.value = ov.size;
        $('rotationRange').value = ov.rotation;
        $('rotationValue').textContent = ov.rotation + ' deg';
        $('opacityRange').value = ov.rotation + ' deg';
        $('opacityValue').textContent = ov.opacity + '%';
    }

    function renderPresets() {
        var sel = $('presetSelect');
        var current = sel.value;
        sel.innerHTML = '';
        var names = Object.keys(presets).sort();
        if (!names.length) {
            var opt = document.createElement('option');
            opt.value = '';
            opt.textContent = '(no saved presets)';
            sel.appendChild(opt);
        }
        names.forEach(function (name) {
            var o = document.createElement('option');
            o.value = name;
            o.textContent = name;
            sel.appendChild(o);
        });
        if (names.indexOf(current) >= 0) sel.value = current;
    }

    function renderAll() {
        renderList();
        renderDetails();
        renderPresets();
    }

    // --- mutations ----------------------------------------------------------
    async function addOverlay() {
        var count = overlays.length + 1;
        var ov = Overlays.defaultOverlay('Overlay ' + count);
        overlays.push(ov);
        selectedId = ov.id;
        await persist();
        renderAll();
        setStatus('Added ' + ov.name + '. Pick a file or set it as text, then choose a position.');
    }

    async function removeSelected() {
        var ov = selected();
        if (!ov) return;
        overlays = overlays.filter(function (o) { return o.id !== ov.id; });
        // The blob stays in the media store: a saved preset that
        // references this overlay still restores it (like LYRX
        // presets, which reference files by path). Orphaned blobs
        // are small and harmless.
        selectedId = overlays.length ? overlays[0].id : null;
        await persist();
        renderAll();
        setStatus('Removed ' + ov.name + '.');
    }

    function moveSelected(dir) {
        var idx = -1;
        for (var i = 0; i < overlays.length; i++) {
            if (overlays[i].id === selectedId) { idx = i; break; }
        }
        if (idx < 0) return;
        var swap = idx + dir;
        if (swap < 0 || swap >= overlays.length) return;
        var tmp = overlays[idx];
        overlays[idx] = overlays[swap];
        overlays[swap] = tmp;
        persist();
        renderAll();
    }

    async function clearAll() {
        if (!overlays.length) return;
        if (!(await askEditorConfirm('Remove all overlays?'))) return;
        // Blobs stay in the media store (see removeSelected):
        // saved presets still restore after a Clear.
        overlays = [];
        selectedId = null;
        await persist();
        renderAll();
        setStatus('All overlays removed.');
    }

    async function savePreset() {
        var name = await askEditorName('Save the current overlays as preset:');
        if (name === null) return;
        name = String(name).trim();
        if (!name) { setStatus('Preset name is empty; nothing saved.'); return; }
        presets[name] = JSON.parse(JSON.stringify(overlays));
        await persistPresets();
        renderPresets();
        $('presetSelect').value = name;
        setStatus('Saved preset "' + name + '".');
    }

    async function loadPreset() {
        var name = $('presetSelect').value;
        if (!name || !presets[name]) { setStatus('Pick a saved preset first.'); return; }
        if (!(await askEditorConfirm('Replace the current overlays with preset "' + name + '"?'))) return;
        overlays = Overlays.normalizeList(JSON.parse(JSON.stringify(presets[name])));
        selectedId = overlays.length ? overlays[0].id : null;
        await persist();
        renderAll();
        setStatus('Loaded preset "' + name + '".');
    }

    // --- details wiring ------------------------------------------------------
    function updateSelected(fn) {
        var ov = selected();
        if (!ov) return;
        fn(ov);
        persist();
        renderDetails();
    }

    function buildPosGrid() {
        var grid = $('posGrid');
        Overlays.POSITIONS.forEach(function (pos) {
            var b = document.createElement('button');
            b.type = 'button';
            b.setAttribute('data-position', pos);
            b.setAttribute('aria-label', pos);
            b.addEventListener('click', function () {
                updateSelected(function (ov) { ov.position = pos; });
                renderList();
            });
            grid.appendChild(b);
        });
    }

    function wireDetails() {
        $('typeTextRadio').addEventListener('change', function () {
            if (!$('typeTextRadio').checked) return;
            updateSelected(function (ov) {
                ov.type = 'text';
                ov.text = ov.name;
                ov.size = ov.fontSize;
            });
        });
        $('typeImageRadio').addEventListener('change', function () {
            if (!$('typeImageRadio').checked) return;
            updateSelected(function (ov) {
                // Image or Video: the picked file decides. A video
                // file name keeps the video type, anything else is
                // an image.
                ov.type = /\.(mp4|mov|webm|m4v)$/i.test(ov.mediaName || '') ? 'video' : 'image';
                ov.size = 15;
            });
        });
        $('overlayNameInput').addEventListener('change', function () {
            var v = $('overlayNameInput').value.trim();
            if (!v) { renderDetails(); return; }
            updateSelected(function (ov) {
                ov.name = v;
                if (ov.type === 'text') ov.text = v;
            });
            renderList();
        });
        var fontSel = $('fontFamilySel');
        Overlays.FONTS.forEach(function (f) {
            var o = document.createElement('option');
            o.value = f;
            o.textContent = f;
            fontSel.appendChild(o);
        });
        fontSel.addEventListener('change', function () {
            updateSelected(function (ov) { ov.fontFamily = fontSel.value; });
        });
        $('fontSizeRange').addEventListener('input', function () {
            var v = Number($('fontSizeRange').value);
            $('fontSizeValue').textContent = v + 'px';
            updateSelected(function (ov) { ov.fontSize = v; if (ov.type === 'text') ov.size = v; });
        });
        $('textColorInput').addEventListener('change', function () {
            updateSelected(function (ov) { ov.color = $('textColorInput').value; });
        });
        $('chooseMediaBtn').addEventListener('click', function () {
            $('mediaFileInput').click();
        });
        $('mediaFileInput').addEventListener('change', async function (ev) {
            var f = ev.target.files && ev.target.files[0];
            ev.target.value = '';
            var ov = selected();
            if (!f || !ov) return;
            var isVideo = /^video\//.test(f.type || '') || /\.(mp4|mov|webm|m4v)$/i.test(f.name);
            var hadMedia = !!ov.mediaKey;
            if (!ov.mediaKey) ov.mediaKey = overlayKey(ov.id);
            try {
                await DB.setMedia(ov.mediaKey, { name: f.name, type: f.type, blob: f });
            } catch (e) {
                setStatus('Could not save ' + f.name + ': ' + (e && e.message ? e.message : e));
                return;
            }
            ov.type = isVideo ? 'video' : 'image';
            ov.mediaName = f.name;
            if (!hadMedia) ov.size = 15;
            await persist();
            renderAll();
            setStatus('Overlay file set: ' + f.name);
        });
        $('sizeRange').addEventListener('input', function () {
            var v = Number($('sizeRange').value);
            updateSelected(function (ov) {
                ov.size = v;
                if (ov.type === 'text') ov.fontSize = v;
            });
            renderDetails();
        });
        $('rotationRange').addEventListener('input', function () {
            var v = Number($('rotationRange').value);
            $('rotationValue').textContent = v + ' deg';
            updateSelected(function (ov) { ov.rotation = v; });
        });
        $('opacityRange').addEventListener('input', function () {
            var v = Number($('opacityRange').value);
            $('opacityValue').textContent = v + '%';
            updateSelected(function (ov) { ov.opacity = v; });
        });
        $('addOverlayBtn').addEventListener('click', addOverlay);
        $('removeOverlayBtn').addEventListener('click', removeSelected);
        $('upOverlayBtn').addEventListener('click', function () { moveSelected(-1); });
        $('downOverlayBtn').addEventListener('click', function () { moveSelected(1); });
        $('clearOverlaysBtn').addEventListener('click', clearAll);
        $('savePresetBtn').addEventListener('click', savePreset);
        $('loadPresetBtn').addEventListener('click', loadPreset);
        $('closeOverlaysBtn').addEventListener('click', closeDialog);
    }

    // --- load / open / close --------------------------------------------------
    // The dialog loads its venue's list and presets fresh on every
    // open, so it always shows the venue the operator is running.
    async function load(id) {
        venueId = id || null;
        try {
            var list = await DB.getSetting(settingKey('overlays'), undefined);
            overlays = Overlays.normalizeList(Array.isArray(list) ? list : []);
        } catch (e) { overlays = []; }
        try {
            var p = await DB.getSetting(settingKey('overlayPresets'), undefined);
            presets = (p && typeof p === 'object') ? p : {};
        } catch (e) { presets = {}; }
        selectedId = overlays.length ? overlays[0].id : null;
        renderAll();
    }

    async function openDialog(id) {
        await load(id);
        var dlg = $('overlaysDialog');
        if (dlg && !dlg.open) {
            try { dlg.showModal(); } catch (e) { dlg.setAttribute('open', ''); }
        }
        return true;
    }

    function closeDialog() {
        var dlg = $('overlaysDialog');
        if (dlg && dlg.open) dlg.close();
    }

    // Wire the static controls once: the dialog markup lives in
    // this document, so the elements exist at script load.
    buildPosGrid();
    wireDetails();

    window.KaraokeOverlaysEditor = {
        open: openDialog,
        close: closeDialog,
        load: load,
        get venueId() { return venueId; },
        get onChanged() { return onChanged; },
        set onChanged(fn) { onChanged = (typeof fn === 'function') ? fn : null; }
    };

    // Test hook (used by the automated tests only).
    window.__overlays = {
        get overlays() { return overlays; },
        get presets() { return presets; },
        get selectedId() { return selectedId; },
        get venueId() { return venueId; },
        load: load,
        persist: persist,
        open: openDialog,
        close: closeDialog
    };
})();
