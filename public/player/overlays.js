// Edit Video Overlays editor window (browser player, v3.9.5).
// Mirrors LYRX's Edit Video Overlays dialog: a list of overlays
// with enable checkboxes, Add/Remove/Up/Down/Clear, Load and
// Save as for named presets, and a Details panel (type Text or
// Image or Video, name, font/color for text, file picker for
// image/video, 3x3 position grid, size/rotation/opacity sliders).
// The overlay list lives in IndexedDB ('settings:overlays');
// image/video blobs live in the 'media' store under the overlay's
// mediaKey ('overlay:<id>'). Every change is saved and broadcast
// on the player BroadcastChannel, so the singer display updates
// live. Nothing is uploaded to the server.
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

    function setStatus(text) { $('editorStatus').textContent = text || ''; }

    function selected() {
        for (var i = 0; i < overlays.length; i++) {
            if (overlays[i].id === selectedId) return overlays[i];
        }
        return null;
    }

    async function persist() {
        overlays = Overlays.normalizeList(overlays);
        try { await DB.setSetting('settings:overlays', overlays); } catch (e) {}
        if (bc) bc.postMessage({ type: 'overlays', overlays: overlays });
    }

    async function persistPresets() {
        try { await DB.setSetting('settings:overlayPresets', presets); } catch (e) {}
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
        $('opacityRange').value = ov.opacity;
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
        if (!window.confirm('Remove all overlays?')) return;
        // Blobs stay in the media store (see removeSelected):
        // saved presets still restore after a Clear.
        overlays = [];
        selectedId = null;
        await persist();
        renderAll();
        setStatus('All overlays removed.');
    }

    async function savePreset() {
        var name = window.prompt('Save the current overlays as preset:');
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
        if (!window.confirm('Replace the current overlays with preset "' + name + '"?')) return;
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
            if (!ov.mediaKey) ov.mediaKey = 'overlay:' + ov.id;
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
    }

    // --- load ---------------------------------------------------------------
    async function load() {
        try {
            var list = await DB.getSetting('settings:overlays', undefined);
            overlays = Overlays.normalizeList(Array.isArray(list) ? list : []);
        } catch (e) { overlays = []; }
        try {
            var p = await DB.getSetting('settings:overlayPresets', undefined);
            presets = (p && typeof p === 'object') ? p : {};
        } catch (e) { presets = {}; }
        selectedId = overlays.length ? overlays[0].id : null;
        buildPosGrid();
        wireDetails();
        renderAll();
        // Another window (the operator's logo migration, or a second
        // editor) changed the list: reload and re-render. This
        // window's own posts are not delivered back to it.
        if (bc) {
            bc.onmessage = function (ev) {
                var msg = ev.data || {};
                if (msg.type === 'overlays' && Array.isArray(msg.overlays)) {
                    overlays = Overlays.normalizeList(msg.overlays);
                    if (selectedId && !selected()) selectedId = overlays.length ? overlays[0].id : null;
                    renderAll();
                }
            };
        }
    }

    // Test hook (used by the automated tests only).
    window.__overlays = {
        get overlays() { return overlays; },
        get presets() { return presets; },
        get selectedId() { return selectedId; },
        load: load,
        persist: persist
    };

    load().catch(function (e) {
        setStatus('Overlays editor failed to start: ' + (e && e.message ? e.message : e));
    });
})();
