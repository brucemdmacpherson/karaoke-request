// Venue QR rendering and the QR print page, shared by the
// dashboard (admin.html) and the setup page (setup.html).
// Works in the browser (window.KaraokeQrPrint) and in Node
// (require) for the pure print-page builder. The canvas half
// needs the vendored QRCode library and a DOM.
//
// One shared copy (Dec 14, 2026 consolidation): both pages
// carried an identical borderedQrCanvas and a hand-copied
// print-page template, kept in sync by hand.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeQrPrint = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    // QR with a 5px white quiet-zone border, baked into the
    // image itself (v3.8). The border is part of the canvas, so
    // it survives download and print. Returns the bordered
    // canvas, or null when the QR library produced nothing.
    var BORDER_PX = 5;
    function borderedQrCanvas(url, size) {
        var tmp = document.createElement('div');
        new QRCode(tmp, { text: url, width: size, height: size, correctLevel: QRCode.CorrectLevel.M });
        var src = tmp.querySelector('canvas') || tmp.querySelector('img');
        if (!src) return null;
        var c = document.createElement('canvas');
        c.width = size + BORDER_PX * 2;
        c.height = size + BORDER_PX * 2;
        var ctx = c.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, c.width, c.height);
        ctx.drawImage(src, BORDER_PX, BORDER_PX, size, size);
        return c;
    }

    // The print page's HTML: one builder for both pages. The
    // caller passes the values plus its escape function (the
    // shared escapeHTML) and its own siteRoot — the address the
    // page tells singers to enter the code at (the dashboard
    // passes its QR base URL, setup passes the origin; each
    // page's own choice, as before).
    function printPageHtml(opts, escapeHTML) {
        var esc = escapeHTML;
        return '<!DOCTYPE html><html><head><title>' + esc(opts.name) + ' - Karaoke QR</title>' +
            '<style>body{font-family:sans-serif;text-align:center;padding:40px}h1{font-size:28px;margin-bottom:4px}.code{font-size:56px;font-weight:bold;letter-spacing:10px;margin:20px 0}p{color:#555}</style></head><body>' +
            '<h1>' + esc(opts.name) + '</h1><p>Scan to request songs</p>' +
            (opts.dataUrl ? '<img src="' + opts.dataUrl + '" style="width:280px;height:280px">' : '') +
            '<div class="code">' + esc(opts.code || '') + '</div>' +
            '<p>Or enter the code at ' + esc(opts.siteRoot) + '</p>' +
            '<script>window.onload=function(){window.print()}<\/script></body></html>';
    }

    // Open the print window and write the page into it. Returns
    // false when the popup was blocked; the caller shows its
    // own message, as each page did before.
    function printQr(opts, escapeHTML) {
        var w = window.open('', '_blank', 'width=520,height=680');
        if (!w) return false;
        w.document.write(printPageHtml(opts, escapeHTML));
        w.document.close();
        return true;
    }

    return {
        BORDER_PX: BORDER_PX,
        borderedQrCanvas: borderedQrCanvas,
        printPageHtml: printPageHtml,
        printQr: printQr
    };
});
