// Shared overlay model for the browser player (window.KaraokeOverlays).
// Plain browser script, no dependencies; also loads in Node for tests
// (module.exports when available). Mirrors LYRX's Edit Video Overlays:
// each overlay is an image, a video, or a text, with a 3x3 position
// grid, a size, a rotation, and an opacity. The overlay list itself
// is stored as a setting ('settings:overlays'); image/video blobs
// live in the 'media' store under the overlay's mediaKey
// ('overlay:<id>'). Nothing is ever uploaded to the server.
// One overlay object:
//   { id, name, enabled, type: 'text'|'image'|'video',
//     text, fontFamily, fontSize, color,
//     mediaKey, mediaName,
//     position: 'top-left'|...|'bottom-right',
//     size, rotation, opacity }
// Size means width in viewport-width percent for image/video
// overlays and font size in px for text overlays.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeOverlays = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    var POSITIONS = [
        'top-left', 'top-center', 'top-right',
        'middle-left', 'center', 'middle-right',
        'bottom-left', 'bottom-center', 'bottom-right'
    ];

    var FONTS = [
        'Arial', 'Helvetica', 'Verdana', 'Georgia',
        'Times New Roman', 'Courier New', 'Trebuchet MS', 'Impact'
    ];

    var uidCounter = 0;
    function newId() {
        uidCounter += 1;
        return 'ov-' + Date.now().toString(36) + '-' + uidCounter + '-' +
            Math.random().toString(36).slice(2, 8);
    }

    function clamp(n, lo, hi) {
        n = Number(n);
        if (!isFinite(n)) return lo;
        return Math.max(lo, Math.min(hi, n));
    }

    function defaultOverlay(name) {
        return {
            id: newId(),
            name: name || 'Overlay',
            enabled: true,
            type: 'image',
            text: '',
            fontFamily: 'Arial',
            fontSize: 48,
            color: '#ffffff',
            mediaKey: '',
            mediaName: '',
            position: 'bottom-right',
            size: 15,
            rotation: 0,
            opacity: 100
        };
    }

    // Fill in defaults and clamp ranges on a loaded overlay (or a
    // preset entry). Unknown positions fall back to bottom-right;
    // unknown types fall back to image. Normalizes IN PLACE and
    // returns the same object: the editor's list rows close over
    // their overlay objects, so replacing them (as a fresh-object
    // normalize would) would leave later edits writing to a stale
    // object the list no longer holds.
    function normalizeOverlay(ov) {
        var o = (ov && typeof ov === 'object') ? ov : {};
        if (typeof o.id !== 'string' || !o.id) o.id = newId();
        if (typeof o.name !== 'string' || !o.name.trim()) o.name = 'Overlay';
        o.enabled = o.enabled !== false;
        o.type = (o.type === 'text' || o.type === 'video') ? o.type : 'image';
        if (typeof o.text !== 'string') o.text = '';
        if (typeof o.fontFamily !== 'string' || !o.fontFamily) o.fontFamily = 'Arial';
        var rawFontSize = Number(o.fontSize);
        o.fontSize = clamp(o.fontSize, 12, 120);
        if (!isFinite(rawFontSize)) o.fontSize = 48;
        if (typeof o.color !== 'string' || !o.color) o.color = '#ffffff';
        if (typeof o.mediaKey !== 'string') o.mediaKey = '';
        if (typeof o.mediaName !== 'string') o.mediaName = '';
        if (POSITIONS.indexOf(o.position) < 0) o.position = 'bottom-right';
        var rawSize = Number(o.size);
        if (o.type === 'text') {
            o.size = clamp(o.size, 12, 120);
            if (!isFinite(rawSize)) o.size = 48;
        } else {
            o.size = clamp(o.size, 5, 50);
            if (!isFinite(rawSize)) o.size = 15;
        }
        var rawRotation = Number(o.rotation);
        o.rotation = clamp(o.rotation, -180, 180);
        if (!isFinite(rawRotation)) o.rotation = 0;
        var rawOpacity = Number(o.opacity);
        o.opacity = clamp(o.opacity, 0, 100);
        if (!isFinite(rawOpacity)) o.opacity = 100;
        return o;
    }

    function normalizeList(list) {
        if (!Array.isArray(list)) return [];
        return list.map(normalizeOverlay);
    }

    // Minimum inset from the display edges, in px (Bruce live
    // on v3.9.58, Dec 5 2026): the overlay graphic touched the
    // sides of the singer display, so every edge offset the
    // render path emits is floored at 5 px. This is a MINIMUM,
    // applied here in styleFor (the one function the singer
    // display and the player preview mirror both render
    // through), not a change to stored positions: the editor
    // still stores the same 3x3 grid choice, and anchors that
    // already sit further in (top/left/right at 12 px) are
    // unchanged.
    var EDGE_MIN_INSET_PX = 5;

    function edgeInset(px) {
        return Math.max(EDGE_MIN_INSET_PX, px) + 'px';
    }

    // Bottom anchors and the ticker zone (Dec 7, 2026, live
    // failure on v3.9.78): bottom-anchored overlays are the QR
    // codes, and they used to anchor at the 5 px edge inset,
    // INSIDE the ticker band at the bottom of the screen, so
    // the scrolling ticker ran at the same height as the QR
    // codes and periodically covered them (on CDG frames,
    // title cards, and the idle screen alike). That supersedes
    // the Dec 5, 2026 "5 px up, still over the ticker area"
    // placement. Bottom anchors now sit ABOVE the ticker zone:
    // the bar's height plus its bottom inset plus the 5 px
    // edge inset as the gap above the bar. The value is a CSS
    // calc() over singer.html's shared ticker variables (this
    // render path only ever paints inside singer.html, where
    // those variables are defined), so the clearance tracks
    // the ticker size slider and the surface width on its own,
    // with no second copy of the sizing math here.
    var BOTTOM_ANCHOR_CLEARANCE =
        'calc(var(--ticker-bar-height) + var(--ticker-bottom-inset) + ' + EDGE_MIN_INSET_PX + 'px)';

    // CSS for one overlay element. The layer is a fixed full-window
    // box; the anchor picks the corner/edge and the centering
    // translate (where the anchor is centered) is combined with the
    // rotation into one transform. Bottom anchors clear the
    // ticker zone (see BOTTOM_ANCHOR_CLEARANCE above). Size is
    // width in vw for image/video and font size in px for text.
    function styleFor(ov) {
        var o = normalizeOverlay(ov);
        var s = { opacity: String(o.opacity / 100) };
        var tx = '', ty = '';
        var pos = o.position;
        if (pos.indexOf('top') === 0) s.top = edgeInset(12);
        else if (pos.indexOf('middle') === 0) { s.top = '50%'; ty = 'translateY(-50%)'; }
        else { s.bottom = BOTTOM_ANCHOR_CLEARANCE; }
        if (pos.indexOf('left') >= 0) s.left = edgeInset(12);
        else if (pos.indexOf('center') >= 0) { s.left = '50%'; tx = 'translateX(-50%)'; }
        else s.right = edgeInset(12);
        var transform = [tx, ty, 'rotate(' + o.rotation + 'deg)'].filter(function (x) { return x; }).join(' ');
        if (transform) s.transform = transform;
        if (o.type === 'text') {
            s.fontSize = o.fontSize + 'px';
            s.fontFamily = o.fontFamily;
            s.color = o.color;
        } else {
            s.width = o.size + 'vw';
        }
        return s;
    }

    return {
        POSITIONS: POSITIONS,
        FONTS: FONTS,
        EDGE_MIN_INSET_PX: EDGE_MIN_INSET_PX,
        BOTTOM_ANCHOR_CLEARANCE: BOTTOM_ANCHOR_CLEARANCE,
        newId: newId,
        defaultOverlay: defaultOverlay,
        normalizeOverlay: normalizeOverlay,
        normalizeList: normalizeList,
        styleFor: styleFor
    };
});
