// Singer display window (browser engine, Phase 1). Shows ONLY
// the lyrics/video, the current singer, and the next singers.
// It follows the operator window over a BroadcastChannel and
// decodes the same CDG packets from the same audio clock, so it
// stays in sync without playing any audio. There is NO server
// here: no /api polling, no background fetch. The operator tab
// must stay open; the singer window is a second window of the
// same browser session. CDG graphics and video arrive as blob
// URLs broadcast by the operator (same origin, so they load).
// v3.9.3 adds the two things Phase 1 left out: a Full screen
// button (the Fullscreen API hides the browser chrome; the
// window.open call alone cannot) and the background image/video
// and logo overlay, read from the same IndexedDB the operator
// tab stores them in, so they show even with no operator tab
// open. The message bar and ticker work from settings broadcast
// by the operator.
(function () {
    'use strict';
    var $ = function (id) { return document.getElementById(id); };
    var canvas = $('cdgCanvas');
    var ctx = canvas.getContext('2d');
    var videoEl = $('videoEl');
    var decoder = window.CdgDecoder.createDecoder();
    var cdgData = null;
    var lastPacket = 0;
    var kind = null;
    var playing = false;
    var settings = null;
    var nextSingers = [];
    // The singer on stage now (v3.9.40): the ticker's "Singing Now
    // is ..." segment reads this, set from the song/state messages
    // next to the #singerName text and cleared when idle.
    var currentSinger = '';
    var lyrics = null;
    // Per-venue display settings (v3.9.8): the ticker, background,
    // logo, and overlays follow the venue. The operator opens this
    // window as singer.html?venue=<id>; without a venue it falls
    // back to the old global keys (and to sessionStorage, which the
    // operator's tab copies into this window at open time).
    var venueId = null;
    try {
        venueId = new URLSearchParams(location.search).get('venue');
        if (!venueId) venueId = sessionStorage.getItem('playerVenueId') || null;
        // Last resort (Dec 7, 2026): localStorage, which the
        // operator tab also writes. sessionStorage does not
        // survive every open path (a display opened from the
        // dashboard in a fresh tab inherits the DASHBOARD's
        // session, which never held the player's venue), and a
        // display with no venue renders a black idle/filler
        // screen: no logo, no QR codes, no filler info.
        if (!venueId) venueId = localStorage.getItem('playerVenueId') || null;
    } catch (e) { venueId = null; }
    function settingKey(name) { return window.KaraokeDB.venueSettingKey(venueId, name); }
    function mediaKey(kind) { return window.KaraokeDB.venueMediaKey(venueId, kind); }
    var bc = ('BroadcastChannel' in window) ? new BroadcastChannel('karaoke-browser-player') : null;
    // The track id of the song this display is showing (v3.9.17).
    // The operator's state heartbeat carries the current track id,
    // so the display can tell when it is stale (or has no song)
    // and re-ask for the full song.
    var currentTrackId = null;
    // Re-ask timer (v3.9.17): keep sending 'hello' until a song
    // arrives, so a display that missed the song broadcast at
    // start (timing, a slow load, a reloaded iframe) recovers
    // within seconds instead of waiting for the next song.
    var helloTimer = null;
    function sendHello() { if (bc) bc.postMessage({ type: 'hello' }); }
    function startHelloTimer() {
        if (helloTimer || !bc) return;
        helloTimer = setInterval(sendHello, 2000);
    }
    function stopHelloTimer() {
        if (helloTimer) { clearInterval(helloTimer); helloTimer = null; }
    }
    // Embedded preview (v3.9.14): the operator tab embeds this
    // page as a live mirror of the singer display
    // (singer.html?embed=1). The mirror has no Full screen button
    // of its own; the separate singer window keeps it.
    var embed = false;
    try { embed = new URLSearchParams(location.search).get('embed') === '1'; } catch (e) { embed = false; }
    // Whether the current song has a visual to show (v3.9.14).
    // A CDG with no graphics (cdgEmpty, from the operator, or an
    // empty/failed fetch) has none, so the song title stays visible
    // instead of a black canvas.
    var cdgEmpty = false;
    // v3.9.23: how the CDG bytes arrived ('bytes' = in the song
    // message, 'fetch' = blob URL fetch, 'none' = not loaded).
    // Exposed in window.__singer so a no-lyrics song can be
    // diagnosed without guessing.
    var cdgSource = 'none';
    // Audio/lyrics sync: effective offset (the operator's
    // baked-in +200 ms base + track + system) in ms, broadcast
    // by the operator in song/state messages.
    // Positive = graphics later, so the graphics position is
    // the audio position minus the offset (lib/sync.js).
    var syncOffsetMs = 0;
    function graphicsPosition(pos) {
        if (window.KaraokeSync) return window.KaraokeSync.graphicsPositionSeconds(pos, syncOffsetMs);
        var shifted = (Number(pos) || 0) - syncOffsetMs / 1000;
        return shifted > 0 ? shifted : 0;
    }
    function hasVisual() {
        if (kind === 'video') return true;
        if (kind === 'audio') return !!(lyrics && lyrics.length);
        if (kind === 'cdg') return !cdgEmpty && !!cdgData && window.CdgDecoder.countGraphicsPackets(cdgData) > 0;
        return false;
    }
    // While a song is playing and there is a visual, the lyrics
    // fill the screen and the background and info text hide (the
    // body.playing-visual rules in singer.html). Idle, paused, or
    // no-visual songs show the background and info as before.
    function updatePlayingClass() {
        document.body.classList.toggle('playing-visual', !!(playing && hasVisual()));
    }
    // --- title card fit -------------------------------------------------
    // The title card is #singerName + #songTitle (see singer.html).
    // Their base sizes are viewport-relative, so a long
    // artist/title, custom title card, or singer name wraps to
    // more lines than the content area (above all the short
    // embedded preview frame) has room for and overflows it
    // (Dec 6-7, 2026: "Bop To The Top" in the dashboard preview).
    // Measure-and-shrink: reset to the base sizes, measure the
    // rendered card against the content area, and shrink both
    // lines by the pure ratio from lib/titlecard.js, re-measuring
    // until it fits (wrapping is not linear in font size, so one
    // computed step is not trusted on its own). The loop is
    // bounded (8 passes, TitleCard's pixel floor) and a card that
    // already fits keeps scale 1: no inline size is set and it
    // renders exactly as before. Runs on this page only, which is
    // both surfaces (singer window and embedded preview mirror).
    function computedFontPx(el) {
        try {
            if (!window.getComputedStyle) return 0;
            var v = parseFloat(window.getComputedStyle(el).fontSize);
            return (isFinite(v) && v > 0) ? v : 0;
        } catch (e) { return 0; }
    }
    function fitTitleCard() {
        var TC = window.TitleCard;
        var nameEl = $('singerName');
        var titleEl = $('songTitle');
        var content = $('content');
        if (!nameEl || !titleEl) return;
        // Always reset first, even without the lib: a previous
        // song's shrink must never carry into the next card.
        nameEl.style.fontSize = '';
        titleEl.style.fontSize = '';
        if (!TC || !content) return;
        if (!nameEl.textContent && !titleEl.textContent) return;
        for (var iter = 0; iter < 8; iter++) {
            var availW = content.clientWidth || 0;
            var availH = content.clientHeight || 0;
            if (!(availW > 0) || !(availH > 0)) return;
            // Audio tracks share the content area with the lyrics
            // box below the card; reserve its rendered height.
            var lyricsBox = $('lyricsBox');
            if (lyricsBox && lyricsBox.style.display !== 'none' && lyricsBox.clientHeight > 0) {
                availH -= lyricsBox.clientHeight;
            }
            if (availH <= 0) return;
            var lineW = Math.min(
                nameEl.clientWidth || availW,
                titleEl.clientWidth || availW);
            var neededW = Math.max(nameEl.scrollWidth || 0, titleEl.scrollWidth || 0);
            var neededH = (nameEl.clientHeight || 0) + (titleEl.clientHeight || 0);
            var scale = TC.fitScale(neededW, lineW, neededH, availH);
            if (scale >= 1) return;
            var namePx = computedFontPx(nameEl);
            var titlePx = computedFontPx(titleEl);
            if (!namePx && !titlePx) return;
            var changed = false;
            if (namePx) {
                var nextName = TC.scaledSize(namePx, scale);
                if (nextName > 0 && nextName < namePx) { nameEl.style.fontSize = nextName + 'px'; changed = true; }
            }
            if (titlePx) {
                var nextTitle = TC.scaledSize(titlePx, scale);
                if (nextTitle > 0 && nextTitle < titlePx) { titleEl.style.fontSize = nextTitle + 'px'; changed = true; }
            }
            if (!changed) return; // at the floor: as small as it gets
        }
    }
    // --- local clock -----------------------------------------------------
    // BC state messages arrive on operator actions, not continuously,
    // so the singer window keeps its own clock: wall time since the
    // current song started, minus paused time. It drives the CDG
    // packet advance and the synced-lyrics line between messages.
    var currentQueueId = null;
    var songStartedAt = 0;
    var songPausedTotal = 0;
    var songPausedAt = null;
    var lastBcPosition = 0;
    var lastBcAt = 0;

    function songPosition() {
        if (!songStartedAt) return lastBcPosition;
        var paused = songPausedAt ? Date.now() - songPausedAt : 0;
        return Math.max(0, (Date.now() - songStartedAt - songPausedTotal - paused) / 1000);
    }

    // --- overlays -----------------------------------------------------
    // The ticker size slider (player settings, per venue): the
    // setting is a percentage of the shared base definition in
    // singer.html, and lib/ticker.js turns it into the two CSS
    // variable values. Setting them as inline properties on the
    // root element overrides the static :root defaults while
    // keeping every consumer (bar height, text size and
    // line-height, the content reserve, the status offset) on
    // the same two variables, so the whole page tracks the size.
    // Runs wherever settings land: the settings broadcast and
    // the queue broadcast (which also carries settings).
    var lastTickerSizeKey = null;
    function applyTickerSize() {
        if (!window.Ticker || !window.Ticker.sizeVars) return;
        var rootStyle = document.documentElement.style;
        if (!rootStyle || typeof rootStyle.setProperty !== 'function') return;
        var vars = window.Ticker.sizeVars(settings ? settings.tickerSize : undefined);
        rootStyle.setProperty('--ticker-bar-height', vars.barHeight);
        rootStyle.setProperty('--ticker-font-size', vars.fontSize);
        // PR F rider 1: a size change changes the rendered unit
        // width, so the repeat count computed at the old size is
        // stale (200% -> 50% left a blank stretch). Invalidate
        // the built strip so the next updateTicker rebuilds it
        // at the new size; an unchanged size invalidates nothing.
        var sizeKey = vars.barHeight + '|' + vars.fontSize;
        if (lastTickerSizeKey !== null && sizeKey !== lastTickerSizeKey) invalidateTickerLayout();
        lastTickerSizeKey = sizeKey;
    }

    // The ticker speed setting (player settings, per venue; Bruce,
    // Dec 8, 2026: the scroll was too fast): a percentage of the
    // base pace, cleaned and turned into a duration by lib/ticker.js
    // (clampSpeed / scrollSeconds) when updateTicker builds the
    // strip. The duration is only computed at build time, and
    // updateTicker keeps the built strip while the text is
    // unchanged, so a speed change on its own has to invalidate
    // the strip (keeping the elapsed offset, the same handoff
    // applyTickerSize uses) or it would not take effect until the
    // ticker text happened to change. Runs wherever settings land,
    // next to applyTickerSize.
    var lastTickerSpeedKey = null;
    function applyTickerSpeed() {
        if (!window.Ticker || !window.Ticker.clampSpeed) return;
        var key = String(window.Ticker.clampSpeed(settings ? settings.tickerSpeed : undefined));
        if (lastTickerSpeedKey !== null && key !== lastTickerSpeedKey) invalidateTickerLayout();
        lastTickerSpeedKey = key;
    }

    function applySettings(s) {
        if (!s) return;
        settings = s;
        applyTickerSize();
        applyTickerSpeed();
        updateTicker();
        // The operator just saved or cleared a media file; re-read
        // IndexedDB so the background/logo update live.
        applyMedia();
    }

    // --- full screen ----------------------------------------------------
    // The Fullscreen API is the only way to hide the browser chrome
    // (address bar included); a maximised window still shows it.
    // The click (or the F key) is the user gesture the API needs.
    // While fullscreen the button is fully hidden (display none):
    // Bruce exits with Escape or by closing the window, so there
    // is no need for an exit button on screen, and mouse movement
    // must not bring it back.
    var fsBtn = $('fsBtn');
    var fsStatusEl = $('fsStatus');
    var fsStatusTimer = null;
    function showFsStatus(text) {
        if (!fsStatusEl) return;
        fsStatusEl.textContent = text;
        fsStatusEl.style.display = 'block';
        clearTimeout(fsStatusTimer);
        fsStatusTimer = setTimeout(function () { fsStatusEl.style.display = 'none'; }, 4000);
    }
    function updateFsButton() {
        if (!fsBtn) return;
        // Embedded preview (v3.9.14): no Full screen button at all.
        if (embed) { fsBtn.style.display = 'none'; return; }
        if (document.fullscreenElement) {
            fsBtn.style.display = 'none';
        } else {
            fsBtn.style.display = '';
            fsBtn.textContent = 'Full screen';
        }
    }
    async function toggleFullscreen() {
        try {
            if (document.fullscreenElement) {
                await document.exitFullscreen();
            } else if (document.documentElement.requestFullscreen) {
                await document.documentElement.requestFullscreen();
            } else {
                showFsStatus('Full screen is not supported in this browser.');
            }
        } catch (e) {
            showFsStatus('Could not go full screen: ' + (e && e.message ? e.message : e));
        }
    }
    if (fsBtn) fsBtn.addEventListener('click', toggleFullscreen);
    document.addEventListener('fullscreenchange', updateFsButton);
    updateFsButton(); // hides the button in the embedded preview
    document.addEventListener('keydown', function (ev) {
        if ((ev.key === 'f' || ev.key === 'F') && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
            toggleFullscreen();
        }
    });

    // --- singer-display background + logo -------------------------------
    // Media lives in IndexedDB ('media' store, same database the
    // operator tab uses), so a fresh singer window shows the stored
    // background/logo even with no operator tab open. The operator
    // broadcasts a settings message whenever media changes, which
    // re-reads the store. Object URLs are revoked when replaced or
    // cleared. Video wins over the image when both are set.
    var appliedMedia = { backgroundImage: null, backgroundVideo: null, logo: null };
    var mediaSeq = 0;
    function setMediaEl(kind, url) {
        if (kind === 'backgroundVideo') {
            var v = $('bgVideo');
            v.src = url;
            v.play().catch(function () {});
        } else if (kind === 'backgroundImage') {
            $('bgImage').style.backgroundImage = 'url("' + url + '")';
        } else if (kind === 'logo') {
            var img = $('logoImg');
            img.src = url;
            img.style.display = 'block';
        }
    }
    function clearMediaEl(kind) {
        if (kind === 'backgroundVideo') {
            var v = $('bgVideo');
            v.removeAttribute('src');
            v.load();
        } else if (kind === 'backgroundImage') {
            $('bgImage').style.backgroundImage = '';
        } else if (kind === 'logo') {
            var img = $('logoImg');
            img.removeAttribute('src');
            img.style.display = 'none';
        }
    }
    function applyMediaRow(kind, row) {
        var cur = appliedMedia[kind];
        var name = row ? row.name : null;
        if (cur && cur.name === name) return; // unchanged, keep the URL
        if (cur && cur.url) URL.revokeObjectURL(cur.url);
        if (!row || !row.blob) {
            appliedMedia[kind] = null;
            clearMediaEl(kind);
            return;
        }
        var url = URL.createObjectURL(row.blob);
        appliedMedia[kind] = { name: name, url: url };
        setMediaEl(kind, url);
    }
    async function applyMedia() {
        var DB = window.KaraokeDB;
        if (!DB) return;
        var seq = ++mediaSeq;
        var rows = {};
        try {
            rows.backgroundImage = await DB.getMedia(mediaKey('backgroundImage'));
            rows.backgroundVideo = await DB.getMedia(mediaKey('backgroundVideo'));
            rows.logo = await DB.getMedia(mediaKey('logo'));
        } catch (e) { return; }
        if (seq !== mediaSeq) return; // a newer read started; let it win
        applyMediaRow('backgroundVideo', rows.backgroundVideo);
        applyMediaRow('backgroundImage', rows.backgroundImage);
        applyMediaRow('logo', rows.logo);
        var bgVideoEl = $('bgVideo');
        var bgImageEl = $('bgImage');
        if (appliedMedia.backgroundVideo) {
            bgVideoEl.style.display = 'block';
            bgImageEl.style.display = 'none';
        } else if (appliedMedia.backgroundImage) {
            bgVideoEl.style.display = 'none';
            bgImageEl.style.display = 'block';
        } else {
            bgVideoEl.style.display = 'none';
            bgImageEl.style.display = 'none';
        }
    }

    // --- video overlays (v3.9.5, LYRX-style) ---------------------------
    // The overlay list lives in IndexedDB ('settings:overlays');
    // image/video blobs live in the 'media' store under each
    // overlay's mediaKey. Enabled overlays render as absolutely
    // positioned elements in #overlayLayer, in list order (later
    // overlays paint above earlier ones). Object URLs are cached
    // per overlay and revoked when the blob changes or the overlay
    // goes away. The editor broadcasts an 'overlays' message on
    // every change; this window re-reads from IndexedDB so it
    // always shows what is stored, even with no operator tab open.
    var overlayEls = {}; // id -> { el, mediaKey, url }
    var overlaySeq = 0;
    function applyOverlayStyle(el, ov) {
        var styles = window.KaraokeOverlays.styleFor(ov);
        Object.keys(styles).forEach(function (k) { el.style[k] = styles[k]; });
    }
    async function applyOverlays(list) {
        var DB = window.KaraokeDB;
        var Over = window.KaraokeOverlays;
        if (!DB || !Over) return;
        var seq = ++overlaySeq;
        list = Over.normalizeList(list || []);
        var layer = $('overlayLayer');
        // Resolve every overlay blob first, then touch the DOM once.
        var rows = {};
        try {
            var keys = [];
            list.forEach(function (ov) {
                if (ov.enabled && ov.mediaKey && (ov.type === 'image' || ov.type === 'video')) {
                    keys.push(ov.mediaKey);
                }
            });
            var got = await Promise.all(keys.map(function (k) { return DB.getMedia(k); }));
            keys.forEach(function (k, i) { rows[k] = got[i] || null; });
        } catch (e) { return; }
        if (seq !== overlaySeq) return; // a newer apply started; let it win
        var seen = {};
        list.forEach(function (ov) {
            if (!ov.enabled) return;
            seen[ov.id] = true;
            var entry = overlayEls[ov.id];
            var wantTag = ov.type === 'video' ? 'VIDEO' : (ov.type === 'text' ? 'DIV' : 'IMG');
            if (entry && entry.el.tagName !== wantTag) {
                if (entry.url) URL.revokeObjectURL(entry.url);
                layer.removeChild(entry.el);
                entry = null;
            }
            if (!entry) {
                var el;
                if (wantTag === 'VIDEO') {
                    el = document.createElement('video');
                    el.muted = true;
                    el.loop = true;
                    el.playsInline = true;
                    el.autoplay = true;
                } else if (wantTag === 'DIV') {
                    el = document.createElement('div');
                } else {
                    el = document.createElement('img');
                    el.draggable = false;
                    el.alt = '';
                }
                el.className = 'overlay-el';
                el.dataset.overlayId = ov.id;
                entry = { el: el, mediaKey: '', url: null };
                overlayEls[ov.id] = entry;
            }
            // Media: (re)create the object URL only when the blob changed.
            if (ov.type === 'text') {
                if (entry.url) { URL.revokeObjectURL(entry.url); entry.url = null; }
                entry.mediaKey = '';
                entry.el.textContent = ov.text || ov.name;
            } else {
                var row = ov.mediaKey ? rows[ov.mediaKey] : null;
                if (!row || !row.blob) {
                    if (entry.url) { URL.revokeObjectURL(entry.url); entry.url = null; }
                    entry.mediaKey = ov.mediaKey || '';
                    entry.el.removeAttribute('src');
                    if (entry.el.tagName === 'VIDEO') entry.el.load();
                } else if (entry.mediaKey !== ov.mediaKey || !entry.url) {
                    if (entry.url) URL.revokeObjectURL(entry.url);
                    entry.url = URL.createObjectURL(row.blob);
                    entry.mediaKey = ov.mediaKey;
                    entry.el.src = entry.url;
                    if (entry.el.tagName === 'VIDEO') entry.el.play().catch(function () {});
                }
            }
            applyOverlayStyle(entry.el, ov);
            layer.appendChild(entry.el); // appends in list order
        });
        Object.keys(overlayEls).forEach(function (id) {
            if (!seen[id]) {
                var gone = overlayEls[id];
                if (gone.url) URL.revokeObjectURL(gone.url);
                if (gone.el.parentNode) gone.el.parentNode.removeChild(gone.el);
                delete overlayEls[id];
            }
        });
    }
    async function applyOverlaysFromDb() {
        var DB = window.KaraokeDB;
        if (!DB) return;
        var list = [];
        try { list = await DB.getSetting(settingKey('overlays'), []); } catch (e) { return; }
        applyOverlays(list);
    }

    // --- next singers + ticker --------------------------------------------
    function showIdle() {
        kind = null;
        currentTrackId = null;
        playing = false;
        songStartedAt = 0;
        cdgEmpty = false;
        currentSinger = '';
        // v3.9.39: wipe the CDG decoder as well as hiding the
        // canvas. The canvas keeps its last painted frame (the
        // Sound Choice logo at the end of a song) until it is
        // repainted, so a hidden-then-reshown canvas would flash
        // the stale lyrics; reset + render leaves it blank.
        decoder.reset();
        decoder.render(ctx);
        updatePlayingClass();
        canvas.style.display = 'none';
        videoEl.style.display = 'none';
        videoEl.pause();
        $('lyricsBox').style.display = 'none';
        $('singerName').textContent = '';
        $('songTitle').textContent = '';
        fitTitleCard(); // clears any shrink the last card needed
        // v3.9.52: idle shows NOTHING but the ticker. The old
        // idle screen listed the next singers separately and,
        // with an empty queue, showed a "Waiting for the next
        // song..." placeholder; Bruce's rule is that queued
        // singers appear nowhere on this screen except in the
        // ticker, and there is never a waiting placeholder.
        updateTicker();
    }

    // The last ticker loop unit shown (v3.9.40): the animation is
    // only restarted when the unit actually changes, so a queue or
    // settings broadcast that leaves the ticker text alone does not
    // snap the scroll back to the start mid-song. That restart on
    // every broadcast is what made the old ticker jump back to the
    // beginning instead of flowing through.
    var lastTickerUnit = null;
    // PR F rider 1: animation-position preservation across a
    // layout-only rebuild (same text, new size or bar width).
    // invalidateTickerLayout stashes how far into the loop we
    // were; the rebuild re-enters at that offset via a negative
    // animation delay instead of snapping back to the start.
    var tickerAnimStartedAt = 0;
    var tickerAnimSeconds = 0;
    var pendingTickerElapsed = null;
    var lastTickerBarWidth = 0;
    function invalidateTickerLayout() {
        if (tickerAnimSeconds > 0 && tickerAnimStartedAt) {
            pendingTickerElapsed = ((Date.now() - tickerAnimStartedAt) / 1000) % tickerAnimSeconds;
        }
        lastTickerUnit = null;
    }
    function updateTicker() {
        var bar = $('tickerBar');
        var span = $('tickerText');
        // One full loop: custom text, spaces, the "Singing Now is
        // X. The next singers are: 1) A, 2) B, 3) C" segment, big
        // gap, then it repeats (see lib/ticker.js buildText).
        var unit = window.Ticker ? window.Ticker.buildText(settings || {}, nextSingers, currentSinger) : '';
        if (!unit) {
            bar.style.display = 'none';
            span.textContent = '';
            lastTickerUnit = null;
            tickerAnimStartedAt = 0;
            tickerAnimSeconds = 0;
            pendingTickerElapsed = null;
            return;
        }
        // Dec 6, 2026: flex, not block, so the bar's
        // align-items: center vertically centers the ticker
        // line within the bar (see singer.html #tickerBar).
        bar.style.display = 'flex';
        if (unit === lastTickerUnit) return;
        lastTickerUnit = unit;
        var elapsed = pendingTickerElapsed || 0;
        pendingTickerElapsed = null;
        // Seamless loop: fill the span with an even number of
        // identical copies of the unit, wide enough that two copies
        // cover the bar. The ticker-scroll keyframes move the span
        // -50% (exactly half its width, a whole number of units),
        // so at the loop point the next copy sits exactly where the
        // last one was and the scroll flows on with no jump. A
        // short unit on a wide screen would otherwise leave a
        // blank stretch of bar in every loop. The count comes
        // from the MEASURED unit width at the CURRENT size (lib
        // copiesForWidth), so a rebuild after a size change spans
        // the bar again.
        var copies = 2;
        span.textContent = unit + unit;
        var barWidth = bar.clientWidth || window.innerWidth || 0;
        lastTickerBarWidth = barWidth;
        if (window.Ticker && window.Ticker.copiesForWidth && span.scrollWidth) {
            copies = window.Ticker.copiesForWidth(span.scrollWidth / 2, barWidth);
            if (copies !== 2) {
                var full = '';
                for (var ci = 0; ci < copies; ci++) full += unit;
                span.textContent = full;
            }
        } else {
            while (span.scrollWidth < barWidth * 2 && copies < 12) {
                copies += 2;
                span.textContent += unit + unit;
            }
        }
        // Speed scales with length: about 40 characters per
        // second at 100%, scaled by the ticker speed setting
        // (lib/ticker.js scrollSeconds: the 70% default stretches
        // the duration, 150% compresses it). The inline fallback
        // is the old unscaled pace if the lib is somehow absent.
        var seconds = (window.Ticker && window.Ticker.scrollSeconds)
            ? window.Ticker.scrollSeconds(span.textContent.length, settings ? settings.tickerSpeed : undefined)
            : Math.max(15, Math.round(span.textContent.length / 40));
        // Restart the animation so the new content takes effect.
        // The shorthand reset wipes every animation longhand,
        // including the duration, so set the duration AFTER the
        // reset: doing it before leaves the animation at 0s and
        // the ticker never moves.
        span.style.animation = 'none';
        void span.offsetWidth;
        span.style.animation = '';
        span.style.animationDuration = seconds + 's';
        if (elapsed > 0) {
            span.style.animationDelay = (-elapsed) + 's';
            tickerAnimStartedAt = Date.now() - elapsed * 1000;
        } else {
            span.style.animationDelay = '0s';
            tickerAnimStartedAt = Date.now();
        }
        tickerAnimSeconds = seconds;
    }
    // Viewport changes change the bar width (and, through the
    // vh terms in the size variables, the rendered unit width),
    // so a resize that actually moved the bar invalidates the
    // strip and rebuilds it for the SAME text.
    if (typeof window !== 'undefined' && window.addEventListener) {
        window.addEventListener('resize', function () {
            // A resize changes the content area the title card
            // must fit (and the vh-based base sizes), so refit it
            // even when the ticker bar itself did not move.
            fitTitleCard();
            var bar = $('tickerBar');
            var w = (bar && bar.clientWidth) || window.innerWidth || 0;
            if (w && lastTickerBarWidth && w !== lastTickerBarWidth) {
                invalidateTickerLayout();
                updateTicker();
            }
        });
    }

    function applyQueue(msg) {
        nextSingers = msg.nextSingers || [];
        // v3.9.52: the queue broadcast has always carried the
        // ticker settings; this handler used to ignore them, so
        // the ticker only picked settings up when a state
        // message happened to follow. Apply them here, where the
        // next-singers list itself arrives.
        if (msg.settings) settings = msg.settings;
        applyTickerSize();
        applyTickerSpeed();
        // v3.9.39: the operator's queue message carries idle:true
        // when nothing is playing (it always did; nobody read it).
        // Going idle here covers every path that clears the track
        // and broadcasts the queue, including a song removed or
        // marked sung mid-show, not just a natural track end.
        if (msg.idle || !kind) showIdle();
        else updateTicker();
    }

    // --- lyrics ------------------------------------------------------------
    function loadLyrics(lyricsText) {
        lyrics = null;
        if (lyricsText) {
            lyrics = window.Lrc.parseLrc(lyricsText);
            updateLyricsBox(0);
        }
    }

    function updateLyricsBox(position) {
        var box = $('lyricsBox');
        if (kind !== 'audio' || !lyrics || !lyrics.length) {
            box.style.display = 'none';
            return;
        }
        box.style.display = 'block';
        var at = window.Lrc.lineAt(lyrics, position);
        box.innerHTML = '';
        var mk = function (text, cls) {
            var div = document.createElement('div');
            div.className = cls;
            div.textContent = text;
            return div;
        };
        if (at.index > 0) box.appendChild(mk(lyrics[at.index - 1].text, 'lrc-prev'));
        if (at.line) box.appendChild(mk(at.line.text, 'lrc-now'));
        else box.appendChild(mk('...', 'lrc-now'));
        if (at.next) box.appendChild(mk(at.next.text, 'lrc-next'));
    }

    // --- song + state ---------------------------------------------------------
    function showSong(msg) {
        if (typeof msg.syncOffsetMs === 'number') syncOffsetMs = msg.syncOffsetMs;
        kind = msg.kind;
        currentQueueId = msg.queueId || currentQueueId;
        currentTrackId = msg.trackId || null;
        // A song arrived: stop re-asking for one (v3.9.17).
        stopHelloTimer();
        songStartedAt = Date.now();
        songPausedTotal = 0;
        songPausedAt = null;
        lastBcPosition = 0;
        lastBcAt = Date.now();
        // v3.9.14: the operator says when the .cdg has no graphics;
        // the fetch below confirms it once the bytes arrive.
        cdgEmpty = !!msg.cdgEmpty;
        currentSinger = msg.singer ? msg.singer : '';
        $('singerName').textContent = currentSinger;
        $('songTitle').textContent = msg.titleCard ? msg.titleCard : ((msg.artist ? msg.artist + ' - ' : '') + msg.title);
        decoder.reset();
        lastPacket = 0;
        cdgData = null;
        cdgSource = 'none';
        lyrics = null;
        videoEl.pause();
        $('lyricsBox').style.display = 'none';
        if (kind === 'cdg') {
            videoEl.style.display = 'none';
            // The operator broadcasts a blob URL for the .cdg file;
            // same origin, so it fetches directly. When the
            // operator already knows the file has no graphics
            // (cdgEmpty), the canvas stays hidden and the song
            // title stays up instead of a black screen.
            canvas.style.display = cdgEmpty ? 'none' : 'block';
            // v3.9.23: the operator now sends the CDG bytes
            // themselves in the song message (msg.cdgData). Use
            // them directly: a blob URL is not reliably fetchable
            // from this window, and the fetch was failing so the
            // lyrics never painted. Fall back to fetching the blob
            // URL when the bytes did not arrive (old operator).
            if (msg.cdgData && msg.cdgData.length) {
                cdgData = (msg.cdgData instanceof Uint8Array) ? msg.cdgData : new Uint8Array(msg.cdgData);
                cdgSource = 'bytes';
                lastPacket = 0;
                if (window.CdgDecoder.countGraphicsPackets(cdgData) === 0) {
                    cdgEmpty = true;
                    canvas.style.display = 'none';
                }
                updatePlayingClass();
            } else if (msg.cdgUrl && !cdgEmpty) {
                // v3.9.17: retry the fetch a few times before giving
                // up. A blob URL the operator just created can fail
                // transiently (the iframe asked before the operator
                // finished writing it, or the first fetch raced a
                // reload); a retry a moment later usually succeeds,
                // and the title fallback stays for a genuinely bad
                // file. Each attempt re-reads the same URL the
                // operator broadcast for this song.
                var cdgUrl = msg.cdgUrl;
                var cdgAttempts = 0;
                (function fetchCdg() {
                    fetch(cdgUrl).then(function (r) { return r.arrayBuffer(); }).then(function (buf) {
                        cdgData = new Uint8Array(buf);
                        cdgSource = 'fetch';
                        lastPacket = 0;
                        // No graphics in the file: no visual to show,
                        // so the song title stays up instead of a black
                        // canvas (the operator shows the same status).
                        if (window.CdgDecoder.countGraphicsPackets(cdgData) === 0) {
                            cdgEmpty = true;
                            canvas.style.display = 'none';
                        }
                        updatePlayingClass();
                    }).catch(function () {
                        cdgAttempts++;
                        if (cdgAttempts < 3) {
                            setTimeout(fetchCdg, 500);
                        } else {
                            cdgData = null; cdgEmpty = true; canvas.style.display = 'none'; updatePlayingClass();
                        }
                    });
                })();
            } else if (!msg.cdgUrl) {
                cdgEmpty = true;
                canvas.style.display = 'none';
            }
            decoder.render(ctx);
        } else if (kind === 'video') {
            canvas.style.display = 'none';
            videoEl.style.display = 'block';
            if (msg.videoUrl && videoEl.getAttribute('src') !== msg.videoUrl) videoEl.src = msg.videoUrl;
        } else if (kind === 'audio') {
            videoEl.style.display = 'none';
            canvas.style.display = 'none';
            loadLyrics(msg.lyricsText);
        }
        fitTitleCard();
        updateTicker();
        updatePlayingClass();
    }

    function applyState(msg) {
        // v3.9.39: the operator broadcasts an explicit idle state
        // when the track ends (state.current cleared). Go back to
        // the background graphic: hide the CDG canvas, clear the
        // singer/song, show the next singers. This must come
        // before the re-ask below: an idle display has no song,
        // and asking for one would restart the hello timer for a
        // song that does not exist.
        if (msg.idle) {
            showIdle();
            return;
        }
        // v3.9.17: the operator's heartbeat carries the current
        // track id. If this display has no song, or is showing a
        // different track than the operator is playing, it missed
        // the song broadcast: ask for the full song. This is what
        // recovers the preview mirror when it loads mid-song or
        // misses the start.
        if (!kind || (msg.trackId && currentTrackId && msg.trackId !== currentTrackId)) {
            sendHello();
            startHelloTimer();
            return;
        }
        // v3.9.52: Stop is not Pause. A pause keeps the lyrics up
        // (the generic handling below just freezes the clock); a
        // Stop ends the song and resets it to 0, so the stage
        // clears: wipe the decoder, blank the canvas, and hide
        // the stage surfaces, back to the background and the song
        // title. The song itself stays loaded (kind and track id
        // are kept), so when the operator presses Play the state
        // below repaints it from the top. Not showIdle: the song
        // has not left the stage, it has only been stopped.
        if (msg.stopped) {
            playing = false;
            lastBcPosition = 0;
            songPausedAt = Date.now();
            decoder.reset();
            lastPacket = 0;
            decoder.render(ctx);
            canvas.style.display = 'none';
            videoEl.style.display = 'none';
            videoEl.pause();
            $('lyricsBox').style.display = 'none';
            updatePlayingClass();
            return;
        }
        if (typeof msg.syncOffsetMs === 'number') syncOffsetMs = msg.syncOffsetMs;
        playing = !!msg.playing;
        lastBcPosition = msg.position || 0;
        lastBcAt = Date.now();
        // Re-anchor the local clock to the operator's position.
        songStartedAt = Date.now() - lastBcPosition * 1000 - songPausedTotal;
        songPausedAt = playing ? null : Date.now();
        updatePlayingClass();
        if (msg.singer !== undefined) {
            currentSinger = msg.singer ? msg.singer : '';
            $('singerName').textContent = currentSinger;
            fitTitleCard();
        }
        if (kind === 'cdg' && cdgData) {
            // v3.9.52: a Play after a Stop repaints the stage the
            // stop cleared (a CDG with no graphics keeps the title
            // up instead, as in showSong).
            if (playing) canvas.style.display = cdgEmpty ? 'none' : 'block';
            var target = Math.floor(graphicsPosition(lastBcPosition) * decoder.packetsPerSecond);
            if (target < lastPacket) {
                decoder.reset();
                lastPacket = 0;
            }
            if (target > lastPacket) {
                decoder.processRange(cdgData, lastPacket, target);
                lastPacket = target;
                decoder.render(ctx);
            }
        } else if (kind === 'video') {
            // The singer's video element is muted (the operator
            // owns the audio), so its clock is a graphics clock
            // and takes the sync offset like the CDG clock.
            var gPos = graphicsPosition(lastBcPosition);
            if (playing) {
                videoEl.style.display = 'block'; // v3.9.52: undo a Stop's hide
                if (Math.abs(videoEl.currentTime - gPos) > 0.4) {
                    videoEl.currentTime = gPos;
                }
                if (videoEl.paused) videoEl.play().catch(function () {});
            } else {
                videoEl.pause();
                if (Math.abs(videoEl.currentTime - gPos) > 0.4) {
                    videoEl.currentTime = gPos;
                }
            }
        } else if (kind === 'audio') {
            updateLyricsBox(graphicsPosition(lastBcPosition));
        }
    }

    // Local animation loop: between BC messages the clock above
    // keeps CDG packets and lyrics advancing in step with the
    // operator's audio.
    function tick() {
        if (kind === 'cdg' && cdgData && playing) {
            var target = Math.floor(graphicsPosition(songPosition()) * decoder.packetsPerSecond);
            if (target < lastPacket) {
                decoder.reset();
                lastPacket = 0;
            }
            if (target > lastPacket) {
                decoder.processRange(cdgData, lastPacket, target);
                lastPacket = target;
                decoder.render(ctx);
            }
        } else if (kind === 'audio' && lyrics && playing) {
            updateLyricsBox(graphicsPosition(songPosition()));
        }
        requestAnimationFrame(tick);
    }

    if (bc) {
        bc.onmessage = function (ev) {
            var msg = ev.data || {};
            if (msg.type === 'song') showSong(msg);
            else if (msg.type === 'state') applyState(msg);
            else if (msg.type === 'queue') applyQueue(msg);
            else if (msg.type === 'settings') applySettings(msg.settings);
            else if (msg.type === 'overlays') applyOverlaysFromDb();
        };
        // Ask the operator window for the current song and state.
        // v3.9.17: keep asking every 2 s until a song arrives, so
        // a display that loads while a song is already playing (or
        // misses the start broadcast) recovers on its own. The
        // timer stops as soon as showSong runs.
        sendHello();
        startHelloTimer();
    }

    // Load the stored background/logo and overlays on start, so a
    // fresh singer window shows them even with no operator tab open.
    applyMedia();
    applyOverlaysFromDb();

    // v3.9.17: test/debug hook (like the operator's window.__engine).
    // Exposes the singer display's internal state so a test can tell
    // whether the preview received the song, fetched the CDG, and is
    // playing, without reaching into the closure.
    window.__singer = function () {
        return {
            kind: kind,
            idle: !kind,
            playing: playing,
            cdgEmpty: cdgEmpty,
            cdgSource: cdgSource,
            currentTrackId: currentTrackId,
            hasCdgData: !!cdgData,
            cdgBytes: cdgData ? cdgData.length : 0,
            cdgGraphicsPackets: cdgData ? window.CdgDecoder.countGraphicsPackets(cdgData) : 0,
            lastPacket: lastPacket,
            syncOffsetMs: syncOffsetMs,
            graphicsPosition: graphicsPosition(songPosition()),
            position: songPosition(),
            canvasDisplay: canvas.style.display,
            bodyPlayingVisual: document.body.classList.contains('playing-visual')
        };
    };

    requestAnimationFrame(tick);
})();
