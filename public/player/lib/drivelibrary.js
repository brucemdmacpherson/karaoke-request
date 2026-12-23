// Drive-resident library copy (v3.9.119). Pure JS, no
// dependencies. Works in the browser
// (window.KaraokeDriveLibrary) and in Node (require).
//
// Bruce's rule (Dec 22, 2026): the SERVER backup is the
// master copy of the library, because a change made on any
// machine lands there for sure. The full library also lives
// as one file, karaoke-library.json, in the root of the
// picked karaoke folder (the drive is its home), and Chrome
// keeps the working copy in IndexedDB for speed. At player
// start and whenever a folder or the show link becomes
// ready, the three copies are compared by their saved-at
// stamps (the backup format's updatedAt field):
//
// - the server backup is newest: it is downloaded, loaded
//   into IndexedDB, and written through to the drive, so
//   all three copies agree;
// - the server cannot be reached (or holds no backup) and
//   the drive copy is newer than the browser copy: the
//   drive copy loads (this is also what covers the player
//   with no internet);
// - neither is newer: nothing happens.
//
// This module holds only the pure pieces: the file name,
// the stamp reading, the payload shape a drive file is
// written in (the server backup's own shape, plus a track
// count), and the decision above. All file, network and
// IndexedDB work lives in app.js.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeDriveLibrary = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    var FILE_NAME = 'karaoke-library.json';

    // The saved-at stamp a copy carries ('' when it carries
    // none). Stamps are ISO strings, so they order as text.
    function stampOf(copy) {
        return copy && copy.updatedAt ? String(copy.updatedAt) : '';
    }

    function trackCountOf(copy) {
        return copy && Array.isArray(copy.library) ? copy.library.length : 0;
    }

    // The object written to the drive: the server backup's
    // shape, so a drive file and a server backup are
    // interchangeable (the Download server backup button
    // writes exactly this, and the restore path reads it).
    // stamp is the saved-at the copy should carry; callers
    // pass the source copy's stamp when the file mirrors
    // another copy (a server download keeps the server's
    // stamp, so the three copies compare equal afterwards),
    // or omit it to stamp the write time.
    function buildPayload(fields) {
        var library = fields && Array.isArray(fields.library) ? fields.library : [];
        return {
            venueId: fields && fields.venueId ? String(fields.venueId) : '',
            updatedAt: fields && fields.stamp ? String(fields.stamp) : new Date().toISOString(),
            libraryVersion: fields && fields.libraryVersion ? fields.libraryVersion : 0,
            trackCount: library.length,
            library: library
        };
    }

    // Which copy, if any, should replace the browser's
    // working library. input: { serverStamp, serverCount,
    // driveStamp, driveCount, localStamp, localCount }.
    // A copy only counts when it carries a stamp AND holds
    // tracks (an empty copy never replaces anything). An
    // empty browser library takes the master copy when the
    // server has one, else the drive copy. Otherwise the
    // server wins when it is strictly the newest; the drive
    // wins when it is newer than the browser copy and the
    // server is not newer still (the server being
    // unreachable arrives here as an empty server stamp,
    // which is exactly the no-internet case the drive copy
    // covers). Equal stamps mean the copies already agree.
    function decideSync(input) {
        var s = input && input.serverStamp ? String(input.serverStamp) : '';
        var d = input && input.driveStamp ? String(input.driveStamp) : '';
        var l = input && input.localStamp ? String(input.localStamp) : '';
        if (s && input.serverCount != null && !(input.serverCount > 0)) s = '';
        if (d && input.driveCount != null && !(input.driveCount > 0)) d = '';
        if (!input || (input.localCount != null && !(input.localCount > 0))) {
            if (s) return 'server';
            if (d) return 'drive';
            return 'none';
        }
        if (s && s > l && s > d) return 'server';
        if (d && d > l) return 'drive';
        return 'none';
    }

    return {
        FILE_NAME: FILE_NAME,
        stampOf: stampOf,
        trackCountOf: trackCountOf,
        buildPayload: buildPayload,
        decideSync: decideSync
    };
});
