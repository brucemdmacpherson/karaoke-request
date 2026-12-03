// LYRX XML write-back for the browser player. When the library
// gains edits (or new tracks), the changes are written back into
// the local database.xml so LYRX and the player stay in sync.
// Two layers:
//   updateXmlText (pure, Node-testable): transform an XML string
//     in memory -- edited tracks get their arti/titl/genr values
//     replaced in place (every other attribute on the line is
//     left byte-identical, so LYRX fields the player never reads
//     survive), new tracks are inserted before </tracks>.
//   writeBack (browser only, File System Access): streams the
//     real file line by line (the file is ~165 MB / 373k tracks,
//     so it is never loaded whole), writes a timestamped backup
//     (database.xml.bak-<ts>) and a verified database.xml.new
//     first, then replaces database.xml -- by an atomic rename
//     when the XML lives in the picked folder, otherwise by
//     stream-copying the verified file over it. A failed write
//     leaves the original untouched and the backup in place.
// UMD like the other libs.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeXmlWrite = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    function escapeXmlAttr(s) {
        return String(s === undefined || s === null ? '' : s)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    // Build one <track ... /> line for a new library track. The
    // attribute set mirrors what LYRX writes (see the fixture
    // database.xml): id, arti, titl, fnam, albm, trck, genr,
    // mediatype, pitch_key, explicit, ostatus. Notes are local-only
    // (LYRX has no notes field) and are never written.
    function trackElement(track, newId) {
        var attrs = [
            ['id', String(newId)],
            ['arti', track.artist || ''],
            ['titl', track.title || ''],
            ['fnam', track.lyrxPath || ''],
            ['albm', track.lyrxAlbum || ''],
            ['trck', track.lyrxTrack || ''],
            ['genr', track.genre || ''],
            ['mediatype', track.mediatype || '2'],
            ['pitch_key', track.lyrxPitchKey || '0'],
            ['explicit', track.explicit ? 'true' : 'false'],
            ['ostatus', track.ostatus || '0']
        ];
        var out = '<track';
        for (var i = 0; i < attrs.length; i++) {
            out += ' ' + attrs[i][0] + '="' + escapeXmlAttr(attrs[i][1]) + '"';
        }
        return out + ' />';
    }

    // Replace one attribute's value in a <track ... /> line, or add
    // the attribute just before the closing '/>' when it is absent.
    // The replacement is passed as a function, not a string: a string
    // replacement treats "$$", "$&", "$'" and "$`" in a song title as
    // special patterns and corrupts the line. \b keeps "titl" from
    // matching inside a longer attribute name.
    function setAttr(line, name, value) {
        var attr = name + '="' + escapeXmlAttr(value) + '"';
        var re = new RegExp('\\b' + name + '="[^"]*"');
        if (re.test(line)) return line.replace(re, function () { return attr; });
        return line.replace(/\/>\s*$/, function () { return ' ' + attr + ' />'; });
    }

    // Transform one complete <track ... /> element (possibly
    // accumulated over several lines). editedById maps the numeric
    // XML id to the edited library record. Returns {line, updated}
    // -- the line is unchanged when its id is not edited.
    function transformTrackLine(line, editedById) {
        var m = /<track\s[^>]*?\bid="([^"]*)"/.exec(line);
        if (!m) return { line: line, updated: false };
        var rec = editedById.get(String(m[1]));
        if (!rec) return { line: line, updated: false };
        var out = line;
        out = setAttr(out, 'arti', rec.artist || '');
        out = setAttr(out, 'titl', rec.title || '');
        out = setAttr(out, 'genr', rec.genre || '');
        return { line: out, updated: true };
    }

    // Read the numeric id off a <track ... /> line (null when the
    // line has no id).
    function trackIdOf(line) {
        var m = /<track\s[^>]*?\bid="([^"]*)"/.exec(line);
        return m ? m[1] : null;
    }

    // Pure in-memory transform (used by the Node tests and as the
    // reference for the streaming flow). editedTracks are library
    // records with a lyrxId; newTracks are records with no lyrxId
    // (they get fresh ids after the highest id in the file).
    // Returns {text, updated, added, missing, updatedIds, addedIds}.
    function updateXmlText(text, editedTracks, newTracks) {
        var editedById = new Map();
        (editedTracks || []).forEach(function (t) {
            if (t.lyrxId) editedById.set(String(t.lyrxId), t);
        });
        var lines = String(text || '').split('\n');
        var out = [];
        var updated = 0, added = 0;
        var updatedIds = [];
        var seenIds = new Set();
        var maxId = 0;
        var inserted = false;
        function insertNew() {
            if (inserted) return;
            inserted = true;
            (newTracks || []).forEach(function (t) {
                maxId += 1;
                out.push(trackElement(t, maxId));
                added += 1;
            });
        }
        var elemBuf = '';
        function flushElem() {
            if (!elemBuf) return;
            var line = elemBuf;
            elemBuf = '';
            var id = trackIdOf(line);
            if (id !== null) {
                seenIds.add(String(id));
                var n = parseInt(id, 10);
                if (!isNaN(n) && n > maxId) maxId = n;
            }
            var r = transformTrackLine(line, editedById);
            if (r.updated) { updated += 1; updatedIds.push(id); }
            out.push(r.line);
        }
        for (var i = 0; i < lines.length; i++) {
            var line = lines[i];
            if (line.indexOf('<track ') !== -1) {
                elemBuf += line;
                if (/\/>\s*$/.test(elemBuf)) flushElem();
                continue;
            }
            if (elemBuf) { elemBuf += line; if (/\/>\s*$/.test(elemBuf)) flushElem(); continue; }
            if (line.indexOf('</tracks>') !== -1 || line.indexOf('</database>') !== -1) insertNew();
            out.push(line);
        }
        flushElem();
        insertNew();
        var missing = [];
        editedById.forEach(function (t, id) {
            if (!seenIds.has(String(id))) missing.push(String(id));
        });
        return {
            text: out.join('\n'),
            updated: updated,
            added: added,
            missing: missing,
            updatedIds: updatedIds,
            addedIds: []
        };
    }

    // Streaming write-back for the real file. opts:
    //   xmlHandle  - FileSystemFileHandle for database.xml
    //   rootHandle - FileSystemDirectoryHandle for the karaoke
    //                folder (where the .bak and .new files go)
    //   isXmlInFolder - async () => boolean, true when the XML
    //                file is the folder's own database.xml (then
    //                the replace is an atomic rename)
    //   editedTracks, newTracks - library records as above
    //   onProgress - (text) => void
    // Returns {updated, added, missing, backupName}.
    async function writeBack(opts) {
        var xmlHandle = opts.xmlHandle;
        var rootHandle = opts.rootHandle;
        var editedTracks = opts.editedTracks || [];
        var newTracks = opts.newTracks || [];
        var onProgress = opts.onProgress || function () {};
        if (!xmlHandle || !rootHandle) throw new Error('No database.xml or karaoke folder to write to.');
        var editedById = new Map();
        editedTracks.forEach(function (t) { if (t.lyrxId) editedById.set(String(t.lyrxId), t); });

        // Write permission is requested here, on the button's user
        // gesture, because the folder was picked read-only.
        var perm = null;
        try { perm = await rootHandle.requestPermission({ mode: 'readwrite' }); } catch (e) {}
        if (perm !== 'granted') throw new Error('Write permission for the karaoke folder was not granted.');

        var origFile = await xmlHandle.getFile();
        var ts = new Date().toISOString().replace(/[:.]/g, '-');
        var backupName = 'database.xml.bak-' + ts;
        var newName = 'database.xml.new';

        // 1. Backup: stream-copy the original into the folder.
        onProgress('Backing up database.xml...');
        var backupHandle = await rootHandle.getFileHandle(backupName, { create: true });
        await streamCopy(origFile, backupHandle);

        // 2. Transform into database.xml.new, streaming line by
        // line so the whole file is never in memory.
        onProgress('Writing changes to a new copy...');
        var newHandle = await rootHandle.getFileHandle(newName, { create: true });
        var writer = await newHandle.createWritable();
        var updated = 0, added = 0;
        var updatedIds = [];
        var seenIds = new Set();
        var maxId = 0;
        var inserted = false;
        var outBuf = [];
        async function flushOut(force) {
            if (!outBuf.length && !force) return;
            if (outBuf.length) await writer.write(outBuf.join('\n') + '\n');
            outBuf = [];
        }
        function insertNew() {
            if (inserted) return;
            inserted = true;
            newTracks.forEach(function (t) {
                maxId += 1;
                outBuf.push(trackElement(t, maxId));
                added += 1;
            });
        }
        var reader = origFile.stream().getReader();
        var decoder = new TextDecoder();
        var lineBuf = '';
        var elemBuf = '';
        var linesDone = 0;
        async function handleLine(line) {
            if (line.indexOf('<track ') !== -1) {
                elemBuf += line;
                if (/\/>\s*$/.test(elemBuf)) {
                    var el = elemBuf; elemBuf = '';
                    var id = trackIdOf(el);
                    if (id !== null) {
                        seenIds.add(String(id));
                        var n = parseInt(id, 10);
                        if (!isNaN(n) && n > maxId) maxId = n;
                    }
                    var r = transformTrackLine(el, editedById);
                    if (r.updated) { updated += 1; updatedIds.push(id); }
                    outBuf.push(r.line);
                }
                return;
            }
            if (elemBuf) {
                elemBuf += line;
                if (/\/>\s*$/.test(elemBuf)) {
                    var el2 = elemBuf; elemBuf = '';
                    var id2 = trackIdOf(el2);
                    if (id2 !== null) {
                        seenIds.add(String(id2));
                        var n2 = parseInt(id2, 10);
                        if (!isNaN(n2) && n2 > maxId) maxId = n2;
                    }
                    var r2 = transformTrackLine(el2, editedById);
                    if (r2.updated) { updated += 1; updatedIds.push(id2); }
                    outBuf.push(r2.line);
                }
                return;
            }
            if (line.indexOf('</tracks>') !== -1 || line.indexOf('</database>') !== -1) insertNew();
            outBuf.push(line);
        }
        try {
            for (;;) {
                var res = await reader.read();
                if (res.done) break;
                var text = lineBuf + decoder.decode(res.value, { stream: true });
                var start = 0, nl;
                while ((nl = text.indexOf('\n', start)) !== -1) {
                    await handleLine(text.slice(start, nl));
                    linesDone += 1;
                    if (linesDone % 5000 === 0) {
                        await flushOut();
                        if (linesDone % 50000 === 0) onProgress('Writing changes... ' + linesDone + ' lines.');
                    }
                    start = nl + 1;
                }
                lineBuf = text.slice(start);
            }
            var tail = decoder.decode();
            if (lineBuf || tail) await handleLine(lineBuf + tail);
            if (elemBuf) {
                var el3 = elemBuf; elemBuf = '';
                var r3 = transformTrackLine(el3, editedById);
                if (r3.updated) { updated += 1; updatedIds.push(trackIdOf(el3)); }
                outBuf.push(r3.line);
            }
            insertNew();
            await flushOut(true);
        } finally {
            try { reader.releaseLock(); } catch (e) {}
        }
        await writer.close();

        // 3. Verify the new file before it replaces anything:
        // non-empty, sane size, starts like an XML database and
        // ends with </database>.
        var newFile = await newHandle.getFile();
        var head = await newFile.slice(0, 512).text();
        var tailText = newFile.size > 512
            ? await newFile.slice(newFile.size - 512).text()
            : head;
        var headOk = head.indexOf('<database') !== -1 || head.indexOf('<?xml') !== -1;
        var tailOk = tailText.indexOf('</database>') !== -1;
        var sizeOk = newFile.size && newFile.size >= origFile.size * 0.5 && newFile.size <= origFile.size * 2;
        if (!headOk || !tailOk || !sizeOk) {
            throw new Error('The new database file failed verification (kept as ' + newName + ' for inspection). The original was not touched.');
        }

        // 4. Replace. Atomic rename when the XML lives in the
        // folder; otherwise stream-copy the verified file over
        // the XML handle.
        var inFolder = false;
        try { inFolder = opts.isXmlInFolder ? await opts.isXmlInFolder() : false; } catch (e) {}
        if (inFolder && typeof newHandle.move === 'function') {
            try {
                await newHandle.move('database.xml');
            } catch (e) {
                inFolder = false;
            }
        }
        if (!inFolder) {
            await streamCopy(newFile, xmlHandle);
            try { await rootHandle.removeEntry(newName); } catch (e) {}
        }
        var missing = [];
        editedById.forEach(function (t, id) {
            if (!seenIds.has(String(id))) missing.push(String(id));
        });
        return { updated: updated, added: added, missing: missing, backupName: backupName, updatedIds: updatedIds };
    }

    // Stream-copy one File (or FileSystemFileHandle's file) into a
    // file handle, in chunks. Used for the backup and the replace
    // fallback.
    async function streamCopy(sourceFile, destHandle) {
        var writer = await destHandle.createWritable();
        var reader = sourceFile.stream().getReader();
        try {
            for (;;) {
                var res = await reader.read();
                if (res.done) break;
                await writer.write(res.value);
            }
        } finally {
            try { reader.releaseLock(); } catch (e) {}
        }
        await writer.close();
    }

    return {
        escapeXmlAttr: escapeXmlAttr,
        trackElement: trackElement,
        transformTrackLine: transformTrackLine,
        trackIdOf: trackIdOf,
        updateXmlText: updateXmlText,
        writeBack: writeBack
    };
});
