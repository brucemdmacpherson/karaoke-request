// File path and kind helpers for the LYRX library. Pure JS, no
// dependencies. Works in the browser (window.KaraokeFiles) and in
// Node (require). Ports the Node player's kind rules (server.js):
// .zip is always CDG, LYRX video extensions are video, audio
// extensions are plain audio except an .mp3 with a sibling .cdg,
// which is CDG. mediatype (1 = video, 0 = plain audio) is only a
// fallback for files with no usable extension (e.g. KCP streaming
// tracks, which have no local file at all).
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeFiles = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    var VIDEO_EXTS = ['.mp4', '.mov', '.webm'];
    var LYRX_VIDEO_EXTS = ['.mp4', '.mov', '.webm', '.mpg', '.avi', '.wmv', '.mpeg'];
    var AUDIO_EXTS = ['.mp3', '.m4a', '.wav', '.flac', '.ogg'];
    // Extensions a browser can actually play natively. The LYRX
    // video list is wider (.mpg/.avi/.wmv/.mpeg import as video but
    // will not play in Chrome -- same limitation as the Node player.
    var BROWSER_VIDEO_EXTS = ['.mp4', '.mov', '.webm'];

    function extOf(name) {
        var n = String(name || '');
        var i = n.lastIndexOf('.');
        return i >= 0 ? n.slice(i).toLowerCase() : '';
    }

    function isVideoExt(ext) { return LYRX_VIDEO_EXTS.indexOf(ext) !== -1; }
    function isAudioExt(ext) { return AUDIO_EXTS.indexOf(ext) !== -1; }
    function isBrowserPlayableVideo(ext) { return BROWSER_VIDEO_EXTS.indexOf(ext) !== -1; }

    // Kind for a file name, with the sibling-.cdg check done by the
    // caller for .mp3 files (hasSiblingCdg). mediatype is only the
    // fallback when the extension says nothing useful.
    function kindFor(fileName, mediatype, hasSiblingCdg) {
        var ext = extOf(fileName);
        if (ext === '.zip') return 'cdg';
        if (isVideoExt(ext)) return 'video';
        if (isAudioExt(ext)) {
            if (ext === '.mp3' && hasSiblingCdg) return 'cdg';
            return 'audio';
        }
        if (mediatype === '1') return 'video';
        if (mediatype === '0') return 'audio';
        return 'cdg';
    }

    // Split an XML fnam (an absolute machine path like
    // "/Volumes/TOSHIBA EXT/Updates/October 2026/DCK1204-08 - ...zip")
    // into path segments, dropping empty parts.
    function splitFnam(fnam) {
        return String(fnam || '').split('/').filter(function (s) { return s.length > 0; });
    }

    // Candidate relative paths (segment arrays) to try against the
    // picked folder, longest first. The normal case is the suffix
    // after the picked folder's own name, which is how a LYRX path
    // maps onto the drive root Bruce picked. Further candidates
    // drop leading segments one at a time (a drive mounted under a
    // different root than the XML was written with), ending with
    // the bare filename. Duplicates are removed; every candidate
    // is returned so the resolver can try them in order.
    function candidatePaths(fnam, rootName) {
        var segs = splitFnam(fnam);
        if (!segs.length) return [];
        var out = [];
        var seen = {};
        function push(cand) {
            if (!cand.length) return;
            var key = cand.join('/').toLowerCase();
            if (seen[key]) return;
            seen[key] = true;
            out.push(cand);
        }
        var rootIdx = -1;
        if (rootName) {
            var lower = String(rootName).toLowerCase();
            for (var i = 0; i < segs.length; i++) {
                if (segs[i].toLowerCase() === lower) { rootIdx = i; break; }
            }
        }
        if (rootIdx >= 0) push(segs.slice(rootIdx + 1));
        for (var s = 0; s < segs.length; s++) push(segs.slice(s));
        return out;
    }

    return {
        VIDEO_EXTS: VIDEO_EXTS,
        LYRX_VIDEO_EXTS: LYRX_VIDEO_EXTS,
        AUDIO_EXTS: AUDIO_EXTS,
        BROWSER_VIDEO_EXTS: BROWSER_VIDEO_EXTS,
        extOf: extOf,
        isVideoExt: isVideoExt,
        isAudioExt: isAudioExt,
        isBrowserPlayableVideo: isBrowserPlayableVideo,
        kindFor: kindFor,
        splitFnam: splitFnam,
        candidatePaths: candidatePaths
    };
});
