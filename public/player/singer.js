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
    var lyrics = null;
    var bc = ('BroadcastChannel' in window) ? new BroadcastChannel('karaoke-browser-player') : null;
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
    function applySettings(s) {
        if (!s) return;
        settings = s;
        var bar = $('messageBar');
        var msg = [];
        if (s.showName) msg.push(s.showName);
        if (s.announcement) msg.push(s.announcement);
        if (msg.length) {
            bar.textContent = msg.join(' - ');
            bar.style.display = 'block';
        } else {
            bar.style.display = 'none';
        }
        updateTicker();
        // The operator just saved or cleared a media file; re-read
        // IndexedDB so the background/logo update live.
        applyMedia();
    }

    // --- full screen ----------------------------------------------------
    // The Fullscreen API is the only way to hide the browser chrome
    // (address bar included); a maximised window still shows it.
    // The click (or the F key) is the user gesture the API needs.
    var fsBtn = $('fsBtn');
    var fsStatusEl = $('fsStatus');
    var fsHideTimer = null;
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
        fsBtn.textContent = document.fullscreenElement ? 'Exit full screen' : 'Full screen';
    }
    function scheduleFsHide() {
        clearTimeout(fsHideTimer);
        if (!document.fullscreenElement) return;
        fsHideTimer = setTimeout(function () {
            if (fsBtn) fsBtn.classList.add('fs-hidden');
        }, 3000);
    }
    function fsShowButton() {
        if (!fsBtn) return;
        fsBtn.classList.remove('fs-hidden');
        scheduleFsHide();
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
    document.addEventListener('fullscreenchange', function () {
        updateFsButton();
        if (document.fullscreenElement) {
            scheduleFsHide();
        } else {
            clearTimeout(fsHideTimer);
            if (fsBtn) fsBtn.classList.remove('fs-hidden');
        }
    });
    document.addEventListener('mousemove', function () {
        if (document.fullscreenElement) fsShowButton();
    });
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
            rows.backgroundImage = await DB.getMedia('backgroundImage');
            rows.backgroundVideo = await DB.getMedia('backgroundVideo');
            rows.logo = await DB.getMedia('logo');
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

    // --- next singers + ticker --------------------------------------------
    function showIdle() {
        kind = null;
        playing = false;
        songStartedAt = 0;
        $('waiting').style.display = 'none';
        $('nextSingersWrap').style.display = 'block';
        canvas.style.display = 'none';
        videoEl.style.display = 'none';
        videoEl.pause();
        $('lyricsBox').style.display = 'none';
        $('singerName').textContent = '';
        $('songTitle').textContent = '';
        $('nextLine').textContent = '';
        var list = $('nextSingersList');
        list.innerHTML = '';
        var shown = nextSingers.slice(0, 3);
        if (!shown.length) {
            $('waiting').style.display = 'block';
            $('nextSingersWrap').style.display = 'none';
            $('waiting').textContent = 'Waiting for the next song...';
        } else {
            shown.forEach(function (q, i) {
                var li = document.createElement('li');
                var num = document.createElement('span');
                num.className = 'num';
                num.textContent = (i + 1) + '.';
                var name = document.createElement('span');
                name.textContent = (q.singer || 'Next singer') + ' ';
                var song = document.createElement('span');
                song.className = 'song';
                song.textContent = (q.artist ? q.artist + ' - ' : '') + q.title;
                li.appendChild(num);
                li.appendChild(name);
                li.appendChild(song);
                list.appendChild(li);
            });
        }
        updateTicker();
    }

    function updateTicker() {
        var bar = $('tickerBar');
        var span = $('tickerText');
        var text = window.Ticker ? window.Ticker.buildText(settings || {}, nextSingers) : '';
        if (!text) {
            bar.style.display = 'none';
            span.textContent = '';
            return;
        }
        bar.style.display = 'block';
        // Duplicate the text so the scroll loops seamlessly.
        span.textContent = text + '   \u2022   ' + text + '   \u2022   ';
        // Speed scales with length: about 40 characters per second.
        var seconds = Math.max(15, Math.round(span.textContent.length / 40));
        span.style.animationDuration = seconds + 's';
        // Restart the animation so a content change takes effect.
        span.style.animation = 'none';
        void span.offsetWidth;
        span.style.animation = '';
    }

    function applyQueue(msg) {
        nextSingers = msg.nextSingers || [];
        if (!kind) showIdle();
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
        kind = msg.kind;
        currentQueueId = msg.queueId || currentQueueId;
        songStartedAt = Date.now();
        songPausedTotal = 0;
        songPausedAt = null;
        lastBcPosition = 0;
        lastBcAt = Date.now();
        $('waiting').style.display = 'none';
        $('nextSingersWrap').style.display = 'none';
        $('singerName').textContent = msg.singer ? msg.singer : '';
        $('songTitle').textContent = (msg.artist ? msg.artist + ' - ' : '') + msg.title;
        $('nextLine').textContent = msg.nextSinger ? 'Next up: ' + msg.nextSinger : '';
        decoder.reset();
        lastPacket = 0;
        cdgData = null;
        lyrics = null;
        videoEl.pause();
        $('lyricsBox').style.display = 'none';
        if (kind === 'cdg') {
            videoEl.style.display = 'none';
            canvas.style.display = 'block';
            // The operator broadcasts a blob URL for the .cdg file;
            // same origin, so it fetches directly.
            if (msg.cdgUrl) {
                fetch(msg.cdgUrl).then(function (r) { return r.arrayBuffer(); }).then(function (buf) {
                    cdgData = new Uint8Array(buf);
                    lastPacket = 0;
                }).catch(function () { cdgData = null; });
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
        updateTicker();
    }

    function applyState(msg) {
        if (!kind) return;
        playing = !!msg.playing;
        lastBcPosition = msg.position || 0;
        lastBcAt = Date.now();
        // Re-anchor the local clock to the operator's position.
        songStartedAt = Date.now() - lastBcPosition * 1000 - songPausedTotal;
        songPausedAt = playing ? null : Date.now();
        if (msg.singer !== undefined) {
            $('singerName').textContent = msg.singer ? msg.singer : '';
        }
        if (msg.nextSinger !== undefined) {
            $('nextLine').textContent = msg.nextSinger ? 'Next up: ' + msg.nextSinger : '';
        }
        if (kind === 'cdg' && cdgData) {
            var target = Math.floor(lastBcPosition * decoder.packetsPerSecond);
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
            if (playing) {
                if (Math.abs(videoEl.currentTime - lastBcPosition) > 0.4) {
                    videoEl.currentTime = lastBcPosition;
                }
                if (videoEl.paused) videoEl.play().catch(function () {});
            } else {
                videoEl.pause();
                if (Math.abs(videoEl.currentTime - lastBcPosition) > 0.4) {
                    videoEl.currentTime = lastBcPosition;
                }
            }
        } else if (kind === 'audio') {
            updateLyricsBox(lastBcPosition);
        }
    }

    // Local animation loop: between BC messages the clock above
    // keeps CDG packets and lyrics advancing in step with the
    // operator's audio.
    function tick() {
        if (kind === 'cdg' && cdgData && playing) {
            var target = Math.floor(songPosition() * decoder.packetsPerSecond);
            if (target > lastPacket) {
                decoder.processRange(cdgData, lastPacket, target);
                lastPacket = target;
                decoder.render(ctx);
            }
        } else if (kind === 'audio' && lyrics && playing) {
            updateLyricsBox(songPosition());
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
        };
        // Ask the operator window for the current song and state.
        bc.postMessage({ type: 'hello' });
        // Ask again shortly after load, in case the operator window
        // was busy when the first hello arrived.
        setTimeout(function () { bc.postMessage({ type: 'hello' }); }, 1000);
    }

    // Load the stored background/logo on start, so a fresh singer
    // window shows them even with no operator tab open.
    applyMedia();

    requestAnimationFrame(tick);
})();
