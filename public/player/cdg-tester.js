// CDG tester page (v3.9.32, diagnostic only). Loads a .cdg
// three ways and renders it with the same decoder the singer
// display uses (window.CdgDecoder), with full stats so a
// black canvas can be narrowed down instead of guessed at:
//   1. a .cdg file picked directly,
//   2. a library track, resolved through the picked karaoke
//      folder exactly the way app.js loads it (zip mp3+cdg pair
//      via JSZip, or a loose mp3 with a sibling .cdg),
//   3. the BroadcastChannel, like the singer display: the
//      operator's 'song' message, cdgData bytes first
//      (source 'bc-bytes'), blob-URL fetch fallback
//      (source 'bc-fetch', same 3-attempt retry singer.js uses).
// No audio plays here and nothing here touches the singer
// display's rendering path; this page only observes it.
// Exposes window.__cdgTester() with the live stats, like the
// operator's window.__engine and the singer's window.__singer.
(function () {
    'use strict';
    var $ = function (id) { return document.getElementById(id); };
    var canvas = $('cdgCanvas');
    var ctx = canvas.getContext('2d');
    var decoder = window.CdgDecoder.createDecoder();
    var PPS = decoder.packetsPerSecond; // 300

    var cdgData = null;       // Uint8Array of the loaded .cdg
    var cdgSource = 'none';   // 'file' | 'library-zip' | 'library-file' | 'bc-bytes' | 'bc-fetch' | 'none'
    var trackLabel = 'none loaded';
    var packetStats = null;   // computed on load: counts, histograms
    var playing = false;
    var startedAt = 0;        // wall clock ms the playhead started at
    var pausedTotal = 0;      // ms paused so far
    var pausedAt = null;      // wall clock ms the current pause began
    var lastPacket = 0;
    var renders = 0;
    var errors = 0;
    var lastPixelSample = { nonBlack: 0, colors: 0 };
    var lastPixelAt = 0;

    var bc = ('BroadcastChannel' in window) ? new BroadcastChannel('karaoke-browser-player') : null;
    var bcSongCount = 0, bcStateCount = 0;

    // --- log ---------------------------------------------------------
    function timeStr() {
        var d = new Date();
        function p(n) { return (n < 10 ? '0' : '') + n; }
        return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
    }
    function log(msg, cls) {
        var list = $('logList');
        var li = document.createElement('li');
        if (cls) li.className = cls;
        var t = document.createElement('span');
        t.className = 't';
        t.textContent = timeStr();
        li.appendChild(t);
        li.appendChild(document.createTextNode(msg));
        list.insertBefore(li, list.firstChild);
        while (list.children.length > 60) list.removeChild(list.lastChild);
    }
    function logError(msg) {
        errors++;
        var list = $('errorList');
        if (list.children.length === 1 && list.firstChild.textContent === 'No errors yet.') {
            list.innerHTML = '';
        }
        var li = document.createElement('li');
        var t = document.createElement('span');
        t.className = 't';
        t.textContent = timeStr();
        li.appendChild(t);
        li.appendChild(document.createTextNode(msg));
        list.insertBefore(li, list.firstChild);
        log('ERROR: ' + msg);
        updateStats();
    }

    // --- packet stats --------------------------------------------------
    // Instruction names per the CDG spec (low 6 bits of byte 1).
    // Real values: 1 memory preset, 2 border preset, 6 tile
    // block, 20 scroll preset, 24 scroll copy, 28 transparent
    // color, 30 CLUT low, 31 CLUT high, 38 tile block XOR
    // (v3.9.32: the old 0-8 list mislabelled every instruction,
    // so the stats called tile blocks "CLUT low" and real CLUT
    // loads "unknown").
    var INST_NAMES = { 1: 'memory preset', 2: 'border preset', 6: 'tile block', 20: 'scroll preset', 24: 'scroll copy', 28: 'transparent color', 30: 'CLUT low', 31: 'CLUT high', 38: 'tile block XOR' };
    function computePacketStats(data) {
        var total = Math.floor(data.length / 24);
        var graphics = 0;
        var firstBytes = {};
        var inst = {};
        var unknownInst = 0;
        var firstGfx = -1, lastGfx = -1;
        for (var i = 0; i < total; i++) {
            var b0 = data[i * 24];
            var key = '0x' + (b0 < 16 ? '0' : '') + b0.toString(16);
            firstBytes[key] = (firstBytes[key] || 0) + 1;
            if (b0 !== 0x09) continue;
            graphics++;
            if (firstGfx < 0) firstGfx = i;
            lastGfx = i;
            var n = data[i * 24 + 1] & 0x3F;
            if (INST_NAMES[n]) inst[n] = (inst[n] || 0) + 1;
            else unknownInst++;
        }
        return {
            total: total, graphics: graphics, nonGraphics: total - graphics,
            firstBytes: firstBytes, inst: inst, unknownInst: unknownInst,
            firstGfx: firstGfx, lastGfx: lastGfx
        };
    }
    function fmtCounts(map, names) {
        var keys = Object.keys(map).sort(function (a, b) { return map[b] - map[a]; });
        if (!keys.length) return '-';
        return keys.map(function (k) {
            var label = names ? (names[Number(k)] || ('inst ' + k)) : k;
            return label + ': ' + map[k];
        }).join(', ');
    }

    // --- canvas pixel check -------------------------------------------
    // Count non-black pixels and distinct colors actually on the
    // canvas. A decoder that processed packets but painted nothing
    // (all-black palette, transparent color everywhere) shows up
    // here as 0 non-black pixels even though the packet counts
    // look healthy: that is the difference between "no graphics
    // in the file" and "graphics decoded but not visible".
    function samplePixels() {
        try {
            var img = ctx.getImageData(0, 0, canvas.width, canvas.height);
            var d = img.data;
            var nonBlack = 0;
            var colors = {};
            var nColors = 0;
            for (var i = 0; i < d.length; i += 4) {
                var r = d[i], g = d[i + 1], b = d[i + 2];
                if (r || g || b) {
                    nonBlack++;
                    var key = (r << 16) | (g << 8) | b;
                    if (!colors[key]) { colors[key] = true; nColors++; }
                }
            }
            lastPixelSample = { nonBlack: nonBlack, colors: nColors };
        } catch (e) {
            logError('Could not read canvas pixels: ' + (e && e.message ? e.message : e));
        }
        lastPixelAt = Date.now();
    }

    // --- stats panel ---------------------------------------------------
    function setText(id, text, cls) {
        var el = $(id);
        el.textContent = text;
        el.className = cls || '';
    }
    function updateStats() {
        setText('statTrack', trackLabel);
        setText('statSource', cdgSource);
        setText('statBytes', cdgData ? String(cdgData.length) : '0');
        setText('statPackets', packetStats ? String(packetStats.total) : '0');
        if (packetStats) {
            setText('statGraphics', String(packetStats.graphics),
                packetStats.graphics === 0 ? 'bad' : 'good');
            setText('statNonGraphics', String(packetStats.nonGraphics));
            setText('statFirstBytes', fmtCounts(packetStats.firstBytes));
            var instText = fmtCounts(packetStats.inst, INST_NAMES);
            if (packetStats.unknownInst) instText += (instText === '-' ? '' : ', ') + 'unknown: ' + packetStats.unknownInst;
            setText('statInstructions', instText);
            setText('statFirstGfx', packetStats.firstGfx < 0 ? 'none' : (packetStats.firstGfx + ' / ' + packetStats.lastGfx));
            setText('statDuration', (packetStats.total / PPS).toFixed(2) + 's');
        }
        setText('statPosition', position().toFixed(2) + 's');
        setText('statLastPacket', String(lastPacket));
        setText('statPlaying', playing ? 'yes' : 'no');
        setText('statCanvasDisplay', canvas.style.display || 'block');
        setText('statNonBlackPixels', String(lastPixelSample.nonBlack),
            cdgData && packetStats && packetStats.graphics > 0 && lastPacket > 0
                ? (lastPixelSample.nonBlack === 0 ? 'bad' : 'good') : '');
        setText('statDistinctColors', String(lastPixelSample.colors));
        var nonBlackPal = 0;
        for (var i = 0; i < decoder.palette.length; i++) {
            var c = decoder.palette[i];
            if (c[0] || c[1] || c[2]) nonBlackPal++;
        }
        setText('statPalette', String(nonBlackPal) + ' / 16',
            cdgData && packetStats && packetStats.graphics > 0 && lastPacket > 0
                ? (nonBlackPal === 0 ? 'bad' : '') : '');
        setText('statRenders', String(renders));
        setText('statErrors', String(errors), errors ? 'bad' : '');
    }

    // --- playback clock (same shape as singer.js) ----------------------
    function position() {
        if (!startedAt) return 0;
        var paused = pausedAt ? Date.now() - pausedAt : 0;
        return Math.max(0, (Date.now() - startedAt - pausedTotal - paused) / 1000);
    }
    function render() {
        if (decoder.render(ctx)) renders++;
    }
    function advanceTo(target) {
        if (!cdgData) return;
        if (target < lastPacket) {
            decoder.reset();
            lastPacket = 0;
        }
        if (target > lastPacket) {
            decoder.processRange(cdgData, lastPacket, target);
            lastPacket = target;
            render();
        }
    }
    function tick() {
        if (playing && cdgData) {
            var target = Math.floor(position() * PPS);
            if (target > lastPacket) {
                advanceTo(target);
                if (Date.now() - lastPixelAt > 500) { samplePixels(); updateStats(); }
            }
        }
        requestAnimationFrame(tick);
    }
    function play() {
        if (!cdgData) { log('Play pressed with no CDG loaded.'); return; }
        if (playing) return;
        if (pausedAt) { pausedTotal += Date.now() - pausedAt; pausedAt = null; }
        if (!startedAt) startedAt = Date.now();
        playing = true;
        log('Play at ' + position().toFixed(2) + 's.');
        updateStats();
    }
    function pause() {
        if (!playing) return;
        playing = false;
        pausedAt = Date.now();
        log('Pause at ' + position().toFixed(2) + 's, packet ' + lastPacket + '.');
        updateStats();
    }
    function restart() {
        startedAt = Date.now();
        pausedTotal = 0;
        pausedAt = playing ? null : Date.now();
        decoder.reset();
        lastPacket = 0;
        render();
        samplePixels();
        log('Restarted from packet 0.');
        updateStats();
    }
    function stepOneSecond() {
        if (!cdgData) return;
        var wasPlaying = playing;
        if (wasPlaying) pause();
        var target = Math.min(packetStats ? packetStats.total : 0, lastPacket + PPS);
        advanceTo(target);
        samplePixels();
        log('Stepped to packet ' + lastPacket + ' (' + (lastPacket / PPS).toFixed(2) + 's).');
        updateStats();
    }
    function renderFull() {
        if (!cdgData) { log('Render full file pressed with no CDG loaded.'); return; }
        var wasPlaying = playing;
        if (wasPlaying) pause();
        decoder.reset();
        lastPacket = 0;
        advanceTo(packetStats.total);
        samplePixels();
        log('Full file rendered: ' + lastPacket + ' packets, ' + lastPixelSample.nonBlack + ' non-black pixels, ' + lastPixelSample.colors + ' colors.');
        updateStats();
    }

    // --- load a CDG ------------------------------------------------------
    function loadCdgData(data, source, label) {
        cdgData = (data instanceof Uint8Array) ? data : new Uint8Array(data);
        cdgSource = source;
        trackLabel = label;
        packetStats = computePacketStats(cdgData);
        // Cross-check against the decoder's own counter: the two
        // must agree, and if they ever do not, that disagreement
        // is itself a diagnostic (the singer display uses the
        // decoder's counter to decide cdgEmpty).
        var decoderCount = window.CdgDecoder.countGraphicsPackets(cdgData);
        if (decoderCount !== packetStats.graphics) {
            logError('Graphics-packet count mismatch: tester counted ' + packetStats.graphics +
                ', decoder counted ' + decoderCount + ' for ' + label + '.');
        }
        decoder.reset();
        lastPacket = 0;
        startedAt = 0;
        pausedTotal = 0;
        pausedAt = null;
        playing = false;
        render();
        samplePixels();
        log('Loaded ' + label + ' via ' + source + ': ' + cdgData.length + ' bytes, ' +
            packetStats.total + ' packets, ' + packetStats.graphics + ' graphics packets.',
            packetStats.graphics === 0 ? 'load-bad' : 'load-ok');
        if (packetStats.graphics === 0) {
            logError('No graphics packets (first byte 0x09) in ' + label + ': the file has no CDG graphics to paint.');
        }
        updateStats();
    }

    // --- source 1: direct .cdg file --------------------------------------
    $('cdgFileInput').addEventListener('change', function (ev) {
        var file = ev.target.files && ev.target.files[0];
        if (!file) return;
        var reader = new FileReader();
        reader.onload = function () {
            loadCdgData(new Uint8Array(reader.result), 'file', file.name);
            $('fileStatus').textContent = 'Loaded ' + file.name + ' (' + file.size + ' bytes). Press Play.';
        };
        reader.onerror = function () { logError('Could not read ' + file.name + ': ' + (reader.error && reader.error.message ? reader.error.message : reader.error)); };
        reader.readAsArrayBuffer(file);
    });

    // --- source 2: library track (same load path as app.js) --------------
    var resolver = null;
    var allTracks = null;
    async function ensureResolver() {
        if (resolver) return resolver;
        var stored = null;
        try { stored = await window.KaraokeDB.getHandle(); } catch (e) { stored = null; }
        if (!stored || !stored.handle) {
            $('folderStatus').textContent = 'Folder: no karaoke folder stored. Pick it in the player tab first, or use the direct .cdg file picker.';
            return null;
        }
        var perm = 'prompt';
        try { perm = await stored.handle.queryPermission({ mode: 'read' }); } catch (e) { perm = 'prompt'; }
        if (perm !== 'granted') {
            $('folderStatus').textContent = 'Folder: ' + (stored.name || stored.handle.name || '') + ' (permission needed - click Reconnect)';
            $('reconnectFolderBtn').style.display = '';
            $('reconnectFolderBtn').onclick = async function () {
                try {
                    var p = await stored.handle.requestPermission({ mode: 'read' });
                    if (p === 'granted') { resolver = new window.KaraokeResolve.FileResolver(stored.handle); $('folderStatus').textContent = 'Folder: ' + (stored.name || stored.handle.name || '') + ' (connected)'; $('reconnectFolderBtn').style.display = 'none'; log('Folder reconnected.'); }
                    else logError('Folder permission still not granted.');
                } catch (e) { logError('Folder reconnect failed: ' + (e && e.message ? e.message : e)); }
            };
            return null;
        }
        resolver = new window.KaraokeResolve.FileResolver(stored.handle);
        $('folderStatus').textContent = 'Folder: ' + (stored.name || stored.handle.name || '') + ' (connected)';
        return resolver;
    }
    async function fileForTrack(track) {
        if (!resolver || !track._rel) return null;
        var hit = await resolver.resolveSegments(track._rel);
        if (!hit) return null;
        return hit.handle.getFile();
    }
    async function siblingFile(track, fileName) {
        if (!resolver || !track._rel) return null;
        var parent = await resolver.listDir(track._rel.slice(0, -1));
        if (!parent) return null;
        // Same resolution as the player's siblingFile: the
        // stored name first, then the sibling derived from the
        // track's own mp3 (same folder, same stem, wanted
        // extension, case-insensitive), so a record whose stored
        // graphicsPath was lost still finds its .cdg here too.
        var mp3Name = String(track._rel[track._rel.length - 1] || '');
        var want = String(fileName || '').trim()
            ? String(fileName)
            : mp3Name.replace(/\.[^.]+$/, '.cdg');
        var entry = parent.get(want.toLowerCase());
        if (!entry || entry.kind !== 'file') {
            var dot = want.lastIndexOf('.');
            var ext = dot > 0 ? want.slice(dot).toLowerCase() : '.cdg';
            var stem = mp3Name.replace(/\.[^.]+$/, '').toLowerCase();
            entry = null;
            if (stem) {
                for (var candidate of parent.values()) {
                    if (!candidate || candidate.kind !== 'file') continue;
                    var cName = String(candidate.name || '');
                    if (!cName.toLowerCase().endsWith(ext)) continue;
                    if (cName.replace(/\.[^.]+$/, '').toLowerCase() === stem) { entry = candidate; break; }
                }
            }
        }
        if (!entry || entry.kind !== 'file') return null;
        return entry.handle.getFile();
    }
    async function loadLibraryTrack(track) {
        var label = (track.artist ? track.artist + ' - ' : '') + track.title;
        log('Loading library track: ' + label + ' (kind ' + track.kind + ', ' + (track.source || 'unknown source') + ', path ' + (track.lyrxPath || track.path || '?') + ').');
        var res = await ensureResolver();
        if (!res) { logError('No folder resolver: cannot load a library track. Use the direct .cdg picker instead.'); return; }
        try {
            if (!track._rel) {
                await res.resolveTrackFiles(track);
                log('Resolved via ' + (track.pathResolved || '?') + ': ' + (track._rel ? track._rel.join('/') : '(unresolved)'));
            }
            if (track.missing || !track._rel) {
                logError('Track file is missing from the drive: ' + label);
                return;
            }
            var cdgBuf = null;
            var source = 'library-file';
            if (window.KaraokeFiles.extOf(track.path || '') === '.zip' || track.source === 'zip') {
                source = 'library-zip';
                var file = await fileForTrack(track);
                if (!file) { logError('Zip file not found on the drive: ' + label); return; }
                var zip = await JSZip.loadAsync(file);
                var names = Object.keys(zip.files);
                log('Zip has ' + names.length + ' entries.');
                var pair = window.KaraokeResolve.findZipPairForTrack(names, track);
                if (!pair) { logError('Zip has no mp3+cdg pair: ' + label); return; }
                log('Zip pair: audio ' + pair.audioEntry + ', graphics ' + pair.graphicsEntry + '.');
                cdgBuf = await zip.file(pair.graphicsEntry).async('arraybuffer');
            } else {
                var mp3File = await fileForTrack(track);
                if (!mp3File) { logError('Audio file not found on the drive: ' + label); return; }
                var cdgFile = await siblingFile(track, track.graphicsPath);
                if (!cdgFile) { logError('Sibling .cdg not found next to ' + (track.path || 'the mp3') + ': ' + label); return; }
                log('Sibling .cdg found: ' + track.graphicsPath + '.');
                cdgBuf = await cdgFile.arrayBuffer();
            }
            loadCdgData(new Uint8Array(cdgBuf), source, label);
        } catch (e) {
            logError('Library load failed for ' + label + ': ' + (e && e.message ? e.message : e));
        }
    }
    async function searchTracks() {
        var q = $('trackSearch').value || '';
        var list = $('trackResults');
        list.innerHTML = '';
        if (!allTracks) {
            list.innerHTML = '<li>Loading the library from IndexedDB (one-time, may take a few seconds for a large library)...</li>';
            try {
                allTracks = await window.KaraokeDB.getAllTracks();
            } catch (e) {
                logError('Could not read the library from IndexedDB: ' + (e && e.message ? e.message : e));
                list.innerHTML = '';
                return;
            }
            log('Library loaded: ' + allTracks.length + ' tracks in IndexedDB.');
        }
        var results = window.KaraokeSearch.searchTracks(allTracks, q, 20);
        if (!results.length) {
            list.innerHTML = '<li>No matches for "' + q + '".</li>';
            return;
        }
        results.forEach(function (t) {
            var li = document.createElement('li');
            li.textContent = (t.artist ? t.artist + ' - ' : '') + t.title;
            var kind = document.createElement('span');
            kind.className = 'kind';
            kind.textContent = '  [' + (t.kind || '?') + (t.missing ? ', missing' : '') + ']';
            li.appendChild(kind);
            li.addEventListener('click', function () { loadLibraryTrack(t); });
            list.appendChild(li);
        });
        log('Search "' + q + '": ' + results.length + ' shown.');
    }
    $('trackSearchBtn').addEventListener('click', searchTracks);
    $('trackSearch').addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter') searchTracks();
    });

    // --- source 3: BroadcastChannel, like the singer display -------------
    // The tester mirrors singer.js showSong: bytes first, blob-URL
    // fetch fallback with the same 3-attempt retry, and the same
    // state handling (playing/position re-anchors the clock).
    // Every message is logged, so a song the operator plays but
    // the tester never hears is visible instead of silent.
    function bcLoadSong(msg) {
        var label = (msg.artist ? msg.artist + ' - ' : '') + (msg.title || '(no title)');
        bcSongCount++;
        log('BC song #' + bcSongCount + ': ' + label + ' (kind ' + msg.kind + ', trackId ' + (msg.trackId || '?') +
            ', cdgData ' + (msg.cdgData ? msg.cdgData.length + ' bytes' : 'absent') +
            ', cdgUrl ' + (msg.cdgUrl ? 'present' : 'absent') + ', cdgEmpty ' + !!msg.cdgEmpty + ').', 'bc-song');
        if (msg.kind !== 'cdg') {
            log('BC song is kind ' + msg.kind + ', not CDG: nothing to paint.');
            return;
        }
        if (msg.cdgData && msg.cdgData.length) {
            loadCdgData(msg.cdgData, 'bc-bytes', label + ' (via BroadcastChannel)');
            play();
        } else if (msg.cdgUrl && !msg.cdgEmpty) {
            var cdgUrl = msg.cdgUrl;
            var attempts = 0;
            (function fetchCdg() {
                fetch(cdgUrl).then(function (r) { return r.arrayBuffer(); }).then(function (buf) {
                    loadCdgData(new Uint8Array(buf), 'bc-fetch', label + ' (via BroadcastChannel)');
                    play();
                }).catch(function (e) {
                    attempts++;
                    log('BC fetch attempt ' + attempts + ' failed for ' + label + ': ' + (e && e.message ? e.message : e));
                    if (attempts < 3) setTimeout(fetchCdg, 500);
                    else logError('BC blob-URL fetch failed 3 times for ' + label + ': the singer display would show no lyrics for this song.');
                });
            })();
        } else {
            logError('BC song has no cdgData and no cdgUrl (cdgEmpty=' + !!msg.cdgEmpty + '): nothing to paint for ' + label + '.');
        }
    }
    function bcApplyState(msg) {
        bcStateCount++;
        var pos = msg.position || 0;
        log('BC state #' + bcStateCount + ': playing=' + !!msg.playing + ', position=' + pos + 's, trackId ' + (msg.trackId || '?') + '.', 'bc-state');
        if (!cdgData) return;
        // Re-anchor the local clock to the operator's position,
        // like singer.js applyState does.
        startedAt = Date.now() - pos * 1000 - pausedTotal;
        pausedAt = msg.playing ? null : Date.now();
        if (msg.playing && !playing) playing = true;
        if (!msg.playing && playing) playing = false;
        var target = Math.floor(pos * PPS);
        if (target < lastPacket) { decoder.reset(); lastPacket = 0; }
        if (target > lastPacket) { advanceTo(target); samplePixels(); }
        updateStats();
    }
    if (bc) {
        bc.onmessage = function (ev) {
            var msg = ev.data || {};
            if (msg.type === 'song') bcLoadSong(msg);
            else if (msg.type === 'state') bcApplyState(msg);
            else if (msg.type === 'queue') log('BC queue: ' + (msg.nextSingers ? msg.nextSingers.length : 0) + ' next singers.');
            else if (msg.type === 'settings') log('BC settings received.');
            else if (msg.type === 'hello') log('BC hello (another display asking for the song).');
            else log('BC message: type ' + (msg.type || '(none)') + '.');
        };
        log('Listening on BroadcastChannel karaoke-browser-player (same channel as the singer display).');
    } else {
        $('bcStatus').textContent = 'BroadcastChannel: NOT supported in this browser.';
        logError('BroadcastChannel is not supported in this browser: the BC listen mode cannot work.');
    }

    // --- controls ---------------------------------------------------------
    $('playBtn').addEventListener('click', play);
    $('pauseBtn').addEventListener('click', pause);
    $('restartBtn').addEventListener('click', restart);
    $('stepBtn').addEventListener('click', stepOneSecond);
    $('renderFullBtn').addEventListener('click', renderFull);

    // --- debug hook --------------------------------------------------------
    window.__cdgTester = function () {
        return {
            track: trackLabel,
            cdgSource: cdgSource,
            hasCdgData: !!cdgData,
            cdgBytes: cdgData ? cdgData.length : 0,
            totalPackets: packetStats ? packetStats.total : 0,
            cdgGraphicsPackets: packetStats ? packetStats.graphics : 0,
            nonGraphicsPackets: packetStats ? packetStats.nonGraphics : 0,
            firstBytes: packetStats ? packetStats.firstBytes : {},
            instructions: packetStats ? packetStats.inst : {},
            unknownInstructions: packetStats ? packetStats.unknownInst : 0,
            firstGraphicsPacket: packetStats ? packetStats.firstGfx : -1,
            lastGraphicsPacket: packetStats ? packetStats.lastGfx : -1,
            playing: playing,
            position: position(),
            lastPacket: lastPacket,
            renders: renders,
            nonBlackPixels: lastPixelSample.nonBlack,
            distinctColors: lastPixelSample.colors,
            canvasDisplay: canvas.style.display || 'block',
            bcSongCount: bcSongCount,
            bcStateCount: bcStateCount,
            errors: errors
        };
    };

    ensureResolver();
    updateStats();
    requestAnimationFrame(tick);
})();
