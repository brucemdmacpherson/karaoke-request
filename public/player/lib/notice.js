// Transient in-page notices for the karaoke pages. Pure JS, no
// dependencies. Works in the browser (window.KaraokeNotice) and
// in Node (require) with a DOM present.
//
// One shared copy (Dec 14, 2026 consolidation, Phase 1): the
// dashboard (showAdminNotice), the player (showPlayerNotice) and
// the two singer pages (showToast) each carried their own copy
// of the same idea — a non-blocking banner that shows a message
// and auto-dismisses — with drifted details: the player copy had
// no error variant at all, and the queue page's toast had
// drifted from the singer page's (red-500 vs red-600, different
// timeout). One component now, parameterised per surface:
//
//   KaraokeNotice.create({
//       theme: 'tailwind' | 'plain',  // the surface's styling system
//       position: 'top' | 'bottom',   // banner vs toast placement
//       id: 'adminNotice',            // element id to build with
//       duration: 5000                // auto-dismiss ms (default 5000)
//   }) -> { show(message, isError), hide() }
//
// The component builds its element once, on first use, and
// reuses it. show() restarts the dismiss timer, as every copy
// did. The error variant is the settled red-600 everywhere;
// success is gray-800 on the top banners (dashboard/player, as
// before) and green-600 on the bottom toast (singer pages, as
// before).
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeNotice = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    var TAILWIND_BASE = {
        top: 'fixed top-4 left-1/2 -translate-x-1/2 z-[90] max-w-lg px-4 py-3 rounded-lg shadow-lg text-sm font-semibold text-white ',
        bottom: 'fixed bottom-6 left-1/2 transform -translate-x-1/2 z-50 w-11/12 max-w-md px-5 py-4 rounded-xl shadow-2xl font-semibold text-center text-white text-base sm:text-lg transition-all duration-300 '
    };
    var TAILWIND_OK = { top: 'bg-gray-800', bottom: 'bg-green-600' };
    var TAILWIND_ERR = 'bg-red-600';
    var BOTTOM_HIDDEN = ['translate-y-32', 'opacity-0'];

    function create(opts) {
        opts = opts || {};
        var theme = opts.theme === 'plain' ? 'plain' : 'tailwind';
        var position = opts.position === 'bottom' ? 'bottom' : 'top';
        var duration = typeof opts.duration === 'number' ? opts.duration : 5000;
        var el = null;
        var timer = null;

        function build() {
            el = document.createElement('div');
            if (opts.id) el.id = opts.id;
            if (theme === 'plain') {
                el.style.cssText = 'display:none; position:fixed; top:14px; left:50%; transform:translateX(-50%); ' +
                    'z-index:' + (opts.zIndex || 200) + '; max-width:520px; padding:10px 16px; border-radius:8px; ' +
                    'background:#1f2937; color:#fff; font:600 14px system-ui, sans-serif; box-shadow:0 8px 24px rgba(0,0,0,0.4);';
            } else if (position === 'bottom') {
                el.className = TAILWIND_BASE.bottom + TAILWIND_OK.bottom;
                el.classList.add(BOTTOM_HIDDEN[0], BOTTOM_HIDDEN[1]);
            } else {
                el.className = TAILWIND_BASE.top + TAILWIND_OK.top;
                el.classList.add('hidden');
            }
            document.body.appendChild(el);
            return el;
        }

        function ensure() { return el || build(); }

        function hide() {
            if (!el) return;
            if (theme === 'plain') el.style.display = 'none';
            else if (position === 'bottom') el.classList.add(BOTTOM_HIDDEN[0], BOTTOM_HIDDEN[1]);
            else el.classList.add('hidden');
        }

        function show(message, isError) {
            var node = ensure();
            node.textContent = message;
            if (theme === 'plain') {
                node.style.background = isError ? '#dc2626' : '#1f2937';
                node.style.display = 'block';
            } else if (position === 'bottom') {
                node.className = TAILWIND_BASE.bottom + (isError ? TAILWIND_ERR : TAILWIND_OK.bottom);
            } else {
                node.className = TAILWIND_BASE.top + (isError ? TAILWIND_ERR : TAILWIND_OK.top);
            }
            if (timer) clearTimeout(timer);
            timer = setTimeout(hide, duration);
        }

        return { show: show, hide: hide, element: ensure };
    }

    return { create: create };
});
