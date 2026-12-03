// File resolution through a picked folder (File System Access
// API). Pure JS apart from the handle API; works in the browser
// (window.KaraokeResolve) and in Node (require) against any object
// with the File System Access shape: a directory handle exposes
// values() (async iterator of {kind, name} entries) and a file
// handle exposes getFile(). The Node test harness uses an
// in-memory mock with exactly that shape, so the same code paths
// are tested without a real picker.
// Resolution mirrors the Node player (server.js): a LYRX fnam is
// tried as a path under the picked folder (suffix after the picked
// folder's own name, then progressively shorter suffixes); if
// nothing resolves, a lazily built basename index is the fallback
// (first match wins); nothing found means the track is missing,
// never silently dropped. Directory listings are cached, so each
// directory on the drive is listed at most once per session.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeResolve = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    // NOTE: the factory runs outside the IIFE's scope, so it
    // cannot see the wrapper's `root` parameter; use globalThis
    // to find a previously loaded KaraokeFiles instead.
    var Files = null;
    try { Files = (typeof globalThis !== 'undefined' ? globalThis : self).KaraokeFiles || null; } catch (e) { Files = null; }
    if (!Files && typeof require === 'function') {
        try { Files = require('./files.js'); } catch (e) { Files = null; }
    }
    if (!Files) throw new Error('KaraokeFiles (lib/files.js) must load before lib/resolve.js');

    // Yield to the event loop so a long walk does not freeze the
    // page. Called every N entries.
    function tick() {
        return new Promise(function (resolve) { setTimeout(resolve, 0); });
    }

    function FileResolver(rootHandle) {
        if (!rootHandle || rootHandle.kind !== 'directory') {
            throw new Error('FileResolver needs a directory handle');
        }
        this.root = rootHandle;
        this.rootName = rootHandle.name || '';
        // relKey ('a/b/c', '' for the root) -> Map<lowerName, {name, kind}>
        this.dirListings = new Map();
        // lower basename -> relative segment array (first match wins)
        this.basenameIndex = null;
        this.basenameIndexBuilt = false;
        this.basenameIndexBuilding = false;
    }

    FileResolver.prototype.relKey = function (segments) {
        return segments.join('/');
    };

    // List one directory (relative segments from the root), cached.
    // Returns a Map of lower-cased entry name -> {name, kind}, or
    // null when the directory does not exist.
    FileResolver.prototype.listDir = async function (segments) {
        var key = this.relKey(segments);
        if (this.dirListings.has(key)) return this.dirListings.get(key);
        var handle = this.root;
        for (var i = 0; i < segments.length; i++) {
            var parent = await this.listDir(segments.slice(0, i));
            if (!parent) { this.dirListings.set(key, null); return null; }
            var entry = parent.get(segments[i].toLowerCase());
            if (!entry || entry.kind !== 'directory') {
                this.dirListings.set(key, null);
                return null;
            }
            handle = entry.handle;
        }
        var listing = new Map();
        try {
            // values() yields {kind, name}; the handle itself is
            // kept on the entry so a later getFileHandle is not
            // needed for files we already listed.
            var iter = handle.values();
            for await (var item of iter) {
                listing.set(String(item.name).toLowerCase(), {
                    name: item.name,
                    kind: item.kind,
                    handle: item
                });
            }
        } catch (e) {
            this.dirListings.set(key, null);
            return null;
        }
        this.dirListings.set(key, listing);
        return listing;
    };

    // Resolve a relative segment path to a file handle. Returns
    // {handle, rel} (rel = the segment array as given) or null.
    // The returned handle is the FileSystemFileHandle itself.
    FileResolver.prototype.resolveSegments = async function (segments) {
        if (!segments || !segments.length) return null;
        var parent = await this.listDir(segments.slice(0, -1));
        if (!parent) return null;
        var entry = parent.get(segments[segments.length - 1].toLowerCase());
        if (!entry || entry.kind !== 'file') return null;
        return { handle: entry.handle, rel: segments.slice() };
    };

    // Resolve an XML fnam against the picked folder. Tries the
    // candidate suffixes in order; returns {handle, rel,
    // resolved} with resolved 'as-is' when the suffix started
    // right after the picked folder's name and 'suffix' otherwise,
    // or null when nothing resolves.
    FileResolver.prototype.resolveFnam = async function (fnam) {
        var candidates = Files.candidatePaths(fnam, this.rootName);
        for (var i = 0; i < candidates.length; i++) {
            var hit = await this.resolveSegments(candidates[i]);
            if (hit) {
                hit.resolved = (i === 0) ? 'as-is' : 'suffix';
                return hit;
            }
        }
        return null;
    };

    // Full recursive walk from the root, building the basename
    // index (first match wins). Chunked: yields every 500 entries
    // and reports progress {dirs, files} so the UI stays live.
    // Skips hidden entries (names starting with '.').
    FileResolver.prototype.buildBasenameIndex = async function (onProgress) {
        if (this.basenameIndexBuilt) return this.basenameIndex;
        if (this.basenameIndexBuilding) {
            // Another caller started it; wait for it.
            while (this.basenameIndexBuilding) await tick();
            return this.basenameIndex;
        }
        this.basenameIndexBuilding = true;
        var index = new Map();
        var counts = { dirs: 0, files: 0 };
        var self = this;
        async function walk(segments) {
            var listing = await self.listDir(segments);
            if (!listing) return;
            counts.dirs++;
            var entries = Array.from(listing.values());
            for (var i = 0; i < entries.length; i++) {
                var e = entries[i];
                if (e.name.charAt(0) === '.') continue;
                if (e.kind === 'file') {
                    counts.files++;
                    var lower = e.name.toLowerCase();
                    if (!index.has(lower)) {
                        index.set(lower, segments.concat([e.name]));
                    }
                } else if (e.kind === 'directory') {
                    await walk(segments.concat([e.name]));
                }
                if ((counts.dirs + counts.files) % 500 === 0) {
                    if (onProgress) onProgress({ dirs: counts.dirs, files: counts.files });
                    await tick();
                }
            }
        }
        try {
            await walk([]);
        } finally {
            this.basenameIndex = index;
            this.basenameIndexBuilt = true;
            this.basenameIndexBuilding = false;
        }
        if (onProgress) onProgress({ dirs: counts.dirs, files: counts.files, done: true });
        return index;
    };

    // Resolve a bare filename through the basename index (only
    // valid after buildBasenameIndex has run). Returns
    // {handle, rel, resolved: 'fallback'} or null.
    FileResolver.prototype.resolveViaBasename = async function (basename) {
        if (!this.basenameIndexBuilt || !this.basenameIndex) return null;
        var rel = this.basenameIndex.get(String(basename || '').toLowerCase());
        if (!rel) return null;
        var hit = await this.resolveSegments(rel);
        if (!hit) return null;
        hit.resolved = 'fallback';
        return hit;
    };

    // Find the first mp3+cdg pair in a zip's entry-name list (the
    // same pairing rule the import used to apply): the first .mp3
    // whose stem has a matching .cdg. Returns {audioEntry,
    // graphicsEntry} (the names as listed) or null. Pure: no file
    // reads, so the player can call it on a zip it already loaded
    // at playback time.
    function findZipPair(names) {
        var lower = (names || []).map(function (n) { return String(n).toLowerCase(); });
        for (var i = 0; i < names.length; i++) {
            if (!lower[i].endsWith('.mp3')) continue;
            var stem = names[i].replace(/\.mp3$/i, '');
            var cdgIdx = lower.indexOf(stem.toLowerCase() + '.cdg');
            if (cdgIdx < 0) continue;
            return { audioEntry: names[i], graphicsEntry: names[cdgIdx] };
        }
        return null;
    }

    // Fold a name for comparison: lowercase, accents stripped,
    // punctuation collapsed to single spaces.
    function foldName(s) {
        return String(s || '').toLowerCase().normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
    }

    // Score how well a zip entry name belongs to a track: 3 when
    // the mp3 stem matches the artist + title, 2 for the title
    // alone, 1 for the zip's own file stem (which usually names the
    // song), 0 for no match. Both the spaced and the spaceless
    // forms are compared, because a file stem is often one word
    // ("songB") where the title has a space ("Song B").
    function scoreZipPair(audioEntryName, track) {
        track = track || {};
        var stem = foldName(String(audioEntryName || '').replace(/\.mp3$/i, '').split('/').pop());
        if (!stem) return 0;
        var want = foldName((track.artist ? track.artist + ' ' : '') + (track.title || ''));
        var wantTitle = foldName(track.title || '');
        var zipStem = foldName(String(track.lyrxPath || '').split('/').pop().replace(/\.zip$/i, ''));
        // True when the two names are the same, or one contains the
        // other (at least 4 characters, so a short stem like "song"
        // does not match everything).
        function matches(a, b) {
            if (!a || !b) return false;
            if (a === b) return true;
            var flatA = a.replace(/ /g, ''), flatB = b.replace(/ /g, '');
            if (flatA === flatB) return true;
            var short = Math.min(a.length, b.length, flatA.length, flatB.length);
            if (short < 4) return false;
            return a.indexOf(b) >= 0 || b.indexOf(a) >= 0 || flatA.indexOf(flatB) >= 0 || flatB.indexOf(flatA) >= 0;
        }
        if (matches(stem, want)) return 3;
        if (matches(stem, wantTitle)) return 2;
        if (matches(stem, zipStem)) return 1;
        return 0;
    }

    // Does this pair belong to this track (score above zero)?
    function zipPairMatchesTrack(pair, track) {
        if (!pair) return false;
        return scoreZipPair(pair.audioEntry, track) > 0;
    }

    // Find the mp3+cdg pair in a zip that belongs to THIS track
    // (v3.9.14). findZipPair takes the first pair in the zip, which
    // is wrong when a zip holds several songs: the player would
    // play the first song in the zip instead of the one the library
    // entry refers to (right artist/title on screen, wrong music
    // and wrong lyrics). With one pair it returns that pair. With
    // several, it takes the best-scoring pair; with no match it
    // falls back to the first pair, as before.
    function findZipPairForTrack(names, track) {
        var lower = (names || []).map(function (n) { return String(n).toLowerCase(); });
        var pairs = [];
        for (var i = 0; i < names.length; i++) {
            if (!lower[i].endsWith('.mp3')) continue;
            var stem = names[i].replace(/\.mp3$/i, '');
            var cdgIdx = lower.indexOf(stem.toLowerCase() + '.cdg');
            if (cdgIdx < 0) continue;
            pairs.push({ audioEntry: names[i], graphicsEntry: names[cdgIdx] });
        }
        if (!pairs.length) return null;
        if (pairs.length === 1) return pairs[0];
        var best = null, bestScore = 0;
        pairs.forEach(function (p) {
            var score = scoreZipPair(p.audioEntry, track);
            if (score > bestScore) { bestScore = score; best = p; }
        });
        return best || pairs[0];
    }

    // Resolve one library track's file and fill in the source
    // fields, mirroring the Node player's buildLyrixTrack. The
    // track record is mutated and returned. Fields set: dir
    // (relative dir, '' for the root), path (file name), missing,
    // pathResolved ('as-is' | 'suffix' | 'fallback' | 'missing'),
    // source ('zip' | 'file'), audioEntry/graphicsEntry for zips
    // (left empty at import: the pair is verified at playback,
    // see findZipPair), audioPath/graphicsPath for loose CDG
    // pairs, audioPath for plain audio. A file that does not
    // resolve is marked missing (kind stays cdg for zips).
    FileResolver.prototype.resolveTrackFiles = async function (track) {
        var fnam = track.lyrxPath || '';
        var base = fnam.split('/').filter(Boolean).pop() || '';
        var hit = await this.resolveFnam(fnam);
        if (!hit) {
            track.missing = true;
            track.pathResolved = 'missing';
            track.dir = fnam.split('/').filter(Boolean).slice(0, -1).join('/');
            track.path = base;
            return track;
        }
        var fileName = hit.rel[hit.rel.length - 1];
        var dir = hit.rel.slice(0, -1).join('/');
        var mediatype = String(track.mediatype || '');
        var ext = Files.extOf(fileName);
        var hasSiblingCdg = false;
        if (ext === '.mp3') {
            var parent = await this.listDir(hit.rel.slice(0, -1));
            if (parent) {
                var cdgName = fileName.replace(/\.mp3$/i, '.cdg').toLowerCase();
                hasSiblingCdg = parent.has(cdgName);
            }
        }
        var kind = Files.kindFor(fileName, mediatype, hasSiblingCdg);
        track.kind = kind;
        track.dir = dir;
        track.path = fileName;
        track.missing = false;
        track.pathResolved = hit.resolved;
        // The resolved relative path (serializable, safe to store
        // in IndexedDB). The app re-resolves it to a live file
        // handle at playback time via resolveSegments(); a live
        // handle must never be stored on the record, because
        // IndexedDB cannot clone it.
        track._rel = hit.rel.slice();
        if (ext === '.zip') {
            // Lazy zip check (v3.9.10): do NOT open or parse the
            // zip during import. Reading every zip was the whole
            // cost of the import (one file read + JSZip parse per
            // zip track, ~750 tracks/min on the real library).
            // The file's presence is verified by path only; the
            // mp3+cdg pair inside is checked at playback time,
            // when the zip has to be read anyway, and a track
            // whose contents turn out bad is marked missing then.
            track.source = 'zip';
            track.kind = 'cdg';
            track.zipUnverified = true;
            return track;
        }
        if (kind === 'cdg') {
            track.source = 'file';
            track.audioPath = fileName;
            track.graphicsPath = fileName.replace(/\.mp3$/i, '.cdg');
            return track;
        }
        if (kind === 'audio') {
            track.source = 'file';
            track.audioPath = fileName;
            return track;
        }
        track.source = 'file';
        return track;
    };

    return { FileResolver: FileResolver, findZipPair: findZipPair, findZipPairForTrack: findZipPairForTrack, zipPairMatchesTrack: zipPairMatchesTrack };
});
