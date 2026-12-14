// HTML escaping for the karaoke pages. Pure JS, no dependencies.
// Works in the browser (window.escapeHTML, also window.KaraokeEscapeHTML)
// and in Node (require).
//
// One shared copy (Dec 14, 2026 consolidation): the dashboard,
// singer, queue and setup pages each carried their own — the
// dashboard's was null-safe (String() coercion) while the singer
// and queue copies threw on null, and setup's was the same shape
// under a different name (escapeHtml). The dashboard's version
// is the one that survives; the pages load this file and call
// the bare escapeHTML() as they always did.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else {
        var api = factory();
        root.KaraokeEscapeHTML = api;
        root.escapeHTML = api.escapeHTML;
    }
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    function escapeHTML(str) {
        return String(str).replace(/[&<>'"]/g, function (tag) {
            return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[tag] || tag);
        });
    }

    return { escapeHTML: escapeHTML };
});
