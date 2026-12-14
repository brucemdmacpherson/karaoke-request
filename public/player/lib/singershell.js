// The shared shell of the two singer-facing pages (the song
// book, public/index.html, and the queue, public/queue.html):
// the marquee CSS, the venue banners, the venue-code join
// flow, the song-suggestion and comment modals, the toast, and
// the config/settings loaders. Browser-only (it owns DOM); the
// pages load it before their own script and call
// KaraokeSingerShell.init({ page: 'singer' | 'queue', ... }).
//
// One shared copy (Dec 14, 2026 consolidation, Phase 1): the
// two pages carried ~287 identical lines of this shell, kept in
// sync by hand, and their toasts had already drifted apart
// (red-500 vs red-600, different timeouts). The shell is
// parameterised by page where the pages genuinely differ: the
// join redirect lands on the page itself ('/' vs '/queue'),
// the singer page's theme style also carries the focus-ring
// rule, and each page may hook onConfig / onSettings for its
// own extras (the singer page's poll and paused banner, its
// history button and request-dialog fields).
//
// init() also publishes the page's venue state as the globals
// the pages have always used (venueParam, codeParam,
// venueQuery, currentConfig) and the modal/toast functions the
// pages' inline handlers call (openSuggestModal and friends,
// showToast). What each form submits is unchanged.
(function () {
    'use strict';
    var $ = function (id) { return document.getElementById(id); };

    var MARQUEE_CSS =
        '@keyframes marquee { 0% { transform: translateX(100%); } 100% { transform: translateX(-100%); } }' +
        '.animate-marquee { display: inline-block; animation: marquee 25s linear infinite; }' +
        '.animate-marquee:hover { animation-play-state: paused; }';

    var BANNERS_HTML =
        '<div id="venueLogoContainer" class="w-full sm:w-1/2 mx-auto p-[5px] mb-3 hidden">' +
            '<img id="venueLogoImg" class="w-full h-auto rounded-2xl shadow-md object-contain" alt="Venue Logo">' +
        '</div>' +
        '<div id="subHeaderBanner" class="hidden text-center mb-3 text-lg sm:text-xl font-bold tracking-tight text-gray-700"></div>' +
        '<div id="tickerBanner" class="hidden bg-gray-900 text-white overflow-hidden whitespace-nowrap py-1 px-3 rounded-xl shadow-sm mb-5 border border-gray-800">' +
            '<div class="animate-marquee"><span id="tickerTextContent" class="text-sm sm:text-base font-semibold tracking-wide"></span></div>' +
        '</div>';

    // The modal shell for this styling system (Phase 1, B14):
    // one backdrop + card wrapper for the singer pages' modals,
    // generated here instead of hand-copied per modal.
    function modalShellHtml(id, inner, scrollable) {
        return '<div id="' + id + '" class="fixed inset-0 bg-black bg-opacity-60 hidden flex items-center justify-center p-4 z-40">' +
            '<div class="bg-white rounded-2xl shadow-2xl p-6 sm:p-8 w-full max-w-md' + (scrollable ? ' max-h-[85vh] overflow-y-auto' : '') + '">' +
            inner +
            '</div></div>';
    }

    function joinModalHtml() {
        return modalShellHtml('joinModal',
            '<h2 class="text-xl font-bold mb-1 text-gray-800">🔑 Enter Venue Code</h2>' +
            '<p class="text-sm text-gray-500 mb-4">The host announces the code at the show, or it\'s on the QR code poster. 4 letters, like K7X2.</p>' +
            '<div class="flex gap-2 mb-3">' +
                '<input id="joinCodeInput" type="text" class="flex-1 px-4 py-3 border border-gray-300 rounded-lg text-center text-xl font-bold tracking-[0.3em] uppercase" placeholder="K7X2" maxlength="10" autocomplete="off" onkeypress="if(event.key === \'Enter\') submitJoinCode()">' +
                '<button onclick="submitJoinCode()" class="px-5 py-3 bg-blue-600 hover:bg-blue-700 text-white rounded-lg font-semibold">Join</button>' +
            '</div>' +
            '<p id="joinCodeError" class="text-red-600 text-sm font-semibold text-center hidden">That code wasn\'t found. Check it and try again.</p>' +
            '<button onclick="closeJoinModal()" class="w-full py-2.5 mt-3 bg-gray-200 text-gray-800 rounded-lg font-semibold">Cancel</button>');
    }

    function fieldHtml(label, id, type, placeholder, required) {
        return '<div><label class="block text-sm font-semibold text-gray-600 mb-1">' + label + (required ? ' *' : '') + '</label>' +
            '<input id="' + id + '" type="' + type + '" class="w-full px-3 py-2 border border-gray-300 rounded-lg" placeholder="' + placeholder + '"' + (required ? ' required' : '') + '></div>';
    }
    function contactPairHtml(emailId, phoneId) {
        return '<div class="grid grid-cols-2 gap-3">' +
            fieldHtml('Email', emailId, 'email', 'you@example.com', false) +
            fieldHtml('Phone', phoneId, 'tel', '(555) 123-4567', false) +
        '</div>';
    }

    function suggestModalHtml() {
        return modalShellHtml('suggestModal',
            '<h2 class="text-xl font-bold mb-1 text-gray-800">💡 Suggest a Song</h2>' +
            '<p class="text-sm text-gray-500 mb-4">Can\'t find a song in the book? Tell the host and they can add it.</p>' +
            '<form id="suggestForm" class="space-y-4">' +
                fieldHtml('Your Name', 'suggName', 'text', 'First name', true) +
                contactPairHtml('suggEmail', 'suggPhone') +
                fieldHtml('Artist', 'suggArtist', 'text', 'Who sings it?', true) +
                fieldHtml('Song Title', 'suggTitle', 'text', 'Song name', true) +
                fieldHtml('Link to the Song (optional)', 'suggUrl', 'url', 'https://youtube.com/... or Spotify link', false) +
                '<button type="submit" class="w-full py-2.5 bg-amber-600 hover:bg-amber-700 text-white rounded-lg font-semibold">Send Suggestion</button>' +
            '</form>' +
            '<button onclick="closeSuggestModal()" class="w-full py-2.5 mt-3 bg-gray-200 text-gray-800 rounded-lg font-semibold">Cancel</button>', true);
    }

    function commentModalHtml() {
        return modalShellHtml('commentModal',
            '<h2 class="text-xl font-bold mb-1 text-gray-800">💬 Leave a Comment</h2>' +
            '<p class="text-sm text-gray-500 mb-4">Feedback, a thank you, a request, whatever\'s on your mind.</p>' +
            '<form id="commentForm" class="space-y-4">' +
                fieldHtml('Your Name', 'commentName', 'text', 'First name', true) +
                contactPairHtml('commentEmail', 'commentPhone') +
                '<div><label class="block text-sm font-semibold text-gray-600 mb-1">Comment *</label>' +
                '<textarea id="commentText" rows="4" class="w-full px-3 py-2 border border-gray-300 rounded-lg" placeholder="Write your comment here..." required></textarea></div>' +
                '<button type="submit" class="w-full py-2.5 bg-pink-600 hover:bg-pink-700 text-white rounded-lg font-semibold">Send Comment</button>' +
            '</form>' +
            '<button onclick="closeCommentModal()" class="w-full py-2.5 mt-3 bg-gray-200 text-gray-800 rounded-lg font-semibold">Cancel</button>', true);
    }

    function init(opts) {
        opts = opts || {};
        var pagePath = opts.page === 'queue' ? '/queue' : '/';
        var state = {
            venueParam: new URLSearchParams(location.search).get('venue') || '',
            codeParam: new URLSearchParams(location.search).get('code') || '',
            venueQuery: '',
            config: null
        };
        state.venueQuery = state.venueParam ? '?venueId=' + encodeURIComponent(state.venueParam) : '';

        // Marquee CSS (was a hand-copied <style> block per page).
        var style = document.createElement('style');
        style.id = 'singerShellStyle';
        style.textContent = MARQUEE_CSS;
        document.head.appendChild(style);

        // Banners into the page's placeholder, modals + toast at
        // the end of the body.
        var banners = $('singerBanners');
        if (banners) banners.innerHTML = BANNERS_HTML;
        var holder = document.createElement('div');
        holder.innerHTML = joinModalHtml() + suggestModalHtml() + commentModalHtml();
        while (holder.firstChild) document.body.appendChild(holder.firstChild);

        // The one toast for both pages (shared lib/notice.js):
        // the singer page's settled variant (red-600 error,
        // font-semibold, 3.5 s).
        var toast = window.KaraokeNotice
            ? window.KaraokeNotice.create({ theme: 'tailwind', position: 'bottom', id: 'customToast', duration: 3500 })
            : null;
        function showToast(message, isError) {
            if (toast) toast.show(message, isError);
        }

        // --- Venue code / join (v3.0) ---
        async function resolveVenueCode() {
            if (!state.codeParam) return true;
            try {
                const out = await KaraokeApi.publicApi('/api/venue-by-code?code=' + encodeURIComponent(state.codeParam));
                const data = out.data;
                if (data && data.found) {
                    state.venueParam = data.venueId;
                    state.venueQuery = '?venueId=' + encodeURIComponent(state.venueParam);
                    window.venueParam = state.venueParam;
                    window.venueQuery = state.venueQuery;
                    return true;
                }
            } catch (e) { /* lookup failed: fall through to the error */ }
            return false;
        }
        function openJoinModal() {
            $('joinCodeError').classList.add('hidden');
            $('joinModal').classList.remove('hidden');
            setTimeout(() => $('joinCodeInput').focus(), 50);
        }
        function closeJoinModal() { $('joinModal').classList.add('hidden'); }
        async function submitJoinCode() {
            const code = $('joinCodeInput').value.trim().toUpperCase();
            if (!code) return;
            const out = await KaraokeApi.publicApi('/api/venue-by-code?code=' + encodeURIComponent(code));
            const data = out.data || { found: false };
            if (data.found) {
                // Keep the code in the URL so a refresh stays on
                // this venue (and on this page).
                location.href = pagePath + '?code=' + encodeURIComponent(code);
            } else {
                $('joinCodeError').classList.remove('hidden');
            }
        }

        // --- Suggestion & comment forms (v3.0) ---
        function openSuggestModal() {
            $('suggName').value = localStorage.getItem('k_name') || '';
            $('suggestModal').classList.remove('hidden');
        }
        function closeSuggestModal() { $('suggestModal').classList.add('hidden'); }
        function openCommentModal() {
            $('commentName').value = localStorage.getItem('k_name') || '';
            $('commentModal').classList.remove('hidden');
        }
        function closeCommentModal() { $('commentModal').classList.add('hidden'); }

        $('suggestForm').addEventListener('submit', async (e) => {
            e.preventDefault();
            const payload = {
                name: $('suggName').value.trim(),
                email: $('suggEmail').value.trim(),
                phone: $('suggPhone').value.trim(),
                artist: $('suggArtist').value.trim(),
                title: $('suggTitle').value.trim(),
                url: $('suggUrl').value.trim(),
                venueId: state.venueParam || undefined
            };
            const out = await KaraokeApi.publicApi('/api/suggestions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
            const data = out.data || {};
            if (out.status >= 200 && out.status < 300) {
                closeSuggestModal();
                $('suggestForm').reset();
                showToast('Suggestion sent! The host will take a look.');
            } else {
                showToast(data.error || 'Failed to send suggestion.', true);
            }
        });

        $('commentForm').addEventListener('submit', async (e) => {
            e.preventDefault();
            const payload = {
                name: $('commentName').value.trim(),
                email: $('commentEmail').value.trim(),
                phone: $('commentPhone').value.trim(),
                text: $('commentText').value.trim(),
                venueId: state.venueParam || undefined
            };
            const out = await KaraokeApi.publicApi('/api/comments', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
            const data = out.data || {};
            if (out.status >= 200 && out.status < 300) {
                closeCommentModal();
                $('commentForm').reset();
                showToast('Comment sent! Thanks for the feedback.');
            } else {
                showToast(data.error || 'Failed to send comment.', true);
            }
        });

        // --- Config loader: theme, logo, sub-header, ticker ---
        async function loadThemeAndConfig() {
            try {
                const out = await KaraokeApi.publicApi('/api/config' + state.venueQuery);
                if (!(out.status >= 200 && out.status < 300) || !out.data) return;
                const prev = state.config;
                state.config = out.data;
                window.currentConfig = state.config;
                const cfg = state.config;

                let themeStyle = $('themeStyle');
                if (!themeStyle) {
                    themeStyle = document.createElement('style');
                    themeStyle.id = 'themeStyle';
                    document.head.appendChild(themeStyle);
                }
                themeStyle.innerHTML =
                    '.theme-bg { background-color: ' + cfg.color + ' !important; }' +
                    '.theme-text { color: ' + cfg.color + ' !important; }' +
                    (opts.ring ? '.theme-ring:focus { --tw-ring-color: ' + cfg.color + ' !important; }' : '');

                const logoContainer = $('venueLogoContainer');
                const logoImg = $('venueLogoImg');
                if (cfg.logo) {
                    logoImg.src = cfg.logo;
                    logoContainer.classList.remove('hidden');
                } else {
                    logoContainer.classList.add('hidden');
                }

                const subHeaderBanner = $('subHeaderBanner');
                if (cfg.subHeader && cfg.subHeader.trim() !== '') {
                    subHeaderBanner.innerText = cfg.subHeader;
                    subHeaderBanner.classList.remove('hidden');
                } else {
                    subHeaderBanner.classList.add('hidden');
                }

                const tickerBanner = $('tickerBanner');
                const tickerTextContent = $('tickerTextContent');
                if (cfg.tickerText && cfg.tickerText.trim() !== '') {
                    tickerTextContent.innerText = cfg.tickerText;
                    tickerBanner.classList.remove('hidden');
                } else {
                    tickerBanner.classList.add('hidden');
                }

                if (opts.onConfig) opts.onConfig(cfg, prev);
            } catch (e) { /* theme is a bonus; never break the page for it */ }
        }

        // --- Settings loader: tip button + footer toggles ---
        async function loadHostSettings() {
            try {
                const out = await KaraokeApi.publicApi('/api/settings' + state.venueQuery);
                if (!(out.status >= 200 && out.status < 300) || !out.data) return;
                const s = out.data;
                // v3.2: owner footer toggles are a master switch.
                // The host's own settings still apply underneath.
                const footer = s.footer || {};
                const tipWrap = $('tipButtonWrap');
                if (tipWrap) {
                    if (footer.showTip !== false && s.tipEnabled && s.tipUrl) {
                        $('tipLink').href = s.tipUrl;
                        $('tipLabel').innerText = s.tipLabel || 'Tip the Host';
                        tipWrap.classList.remove('hidden');
                    } else {
                        tipWrap.classList.add('hidden');
                    }
                }
                // Suggest a Song / Leave a Comment footer links: owner only.
                const showSuggest = footer.showSuggestions !== false;
                const showComment = footer.showComments !== false;
                $('suggestFooterWrap').classList.toggle('hidden', !showSuggest);
                $('suggestFooterSep').classList.toggle('hidden', !showSuggest);
                $('commentFooterWrap').classList.toggle('hidden', !showComment);
                $('commentFooterSep').classList.toggle('hidden', !showComment);
                if (opts.onSettings) opts.onSettings(s);
            } catch (e) { /* settings fail = defaults stay in place */ }
        }

        // Publish the globals the pages' markup and scripts use.
        window.venueParam = state.venueParam;
        window.codeParam = state.codeParam;
        window.venueQuery = state.venueQuery;
        window.currentConfig = state.config;
        window.resolveVenueCode = resolveVenueCode;
        window.openJoinModal = openJoinModal;
        window.closeJoinModal = closeJoinModal;
        window.submitJoinCode = submitJoinCode;
        window.openSuggestModal = openSuggestModal;
        window.closeSuggestModal = closeSuggestModal;
        window.openCommentModal = openCommentModal;
        window.closeCommentModal = closeCommentModal;
        window.showToast = showToast;
        window.loadThemeAndConfig = loadThemeAndConfig;
        window.loadHostSettings = loadHostSettings;

        return { state: state, loadThemeAndConfig: loadThemeAndConfig, loadHostSettings: loadHostSettings };
    }

    window.KaraokeSingerShell = { init: init };
})();
