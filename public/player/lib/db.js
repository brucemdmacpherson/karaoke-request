// IndexedDB storage for the browser player. Plain browser script
// (window.KaraokeDB); not usable from Node (no IndexedDB there).
// Stores:
//   handles  - the retained karaoke folder handle, key 'karaokeRoot'.
//              FileSystemDirectoryHandle objects are structured
//              cloneable, so Chrome can store one and hand it back
//              on a later visit -- that is how the folder is
//              retained night to night without a new picker.
//              The filler music folder (v3.9.12) is stored the same
//              way, key 'fillerFolder'.
//   tracks   - the song library, keyed by track id
//              ('lyrx:<xml id>'). Keying on the XML id is what a
//              later XML write-back phase will match tracks on.
//              Records hold only serializable data: no live file
//              handles (see lib/resolve.js, track._rel).
//   settings - small key/value settings (placement, ticker, show
//              name, ...), keyed by setting name. Display settings
//              are namespaced per venue (v3.9.8): the key is
//              'settings:<venueId>:<name>' when a venue is known,
//              'settings:<name>' for the old global keys and for an
//              unlinked player. See venueSettingKey() below.
//   media    - singer-display media blobs (background image,
//              background video, logo), keyed by kind
//              ('backgroundImage', 'backgroundVideo', 'logo').
//              Per venue (v3.9.8) the key is '<kind>:<venueId>;
//              overlay blobs are 'overlay:<venueId>:<id>'.
//              Each row is { key, name, type, blob }. Blobs are
//              structured-cloneable, so IndexedDB stores them as
//              is; the singer window reads them back from the
//              same database. Media never leaves this browser.
//   meta     - import stats and bookkeeping, keyed by name.
//   songbook - the singer songbook (v3.9.15): Bruce's curated
//              CSV, keyed by its synthetic id ('sb:<hash>'). One
//              songbook, global like the library, not per venue.
//              Records are { id, artist, title } only.
// The library lives in IndexedDB: that is the retention. The
// player itself is just the page; closing the tab ends the
// session, and nothing runs in the background.
(function (root) {
    'use strict';

    var DB_NAME = 'karaoke-browser-player';
    var DB_VERSION = 3;
    var dbPromise = null;

    function open() {
        if (dbPromise) return dbPromise;
        dbPromise = new Promise(function (resolve, reject) {
            var req = indexedDB.open(DB_NAME, DB_VERSION);
            req.onupgradeneeded = function () {
                var db = req.result;
                if (!db.objectStoreNames.contains('handles')) {
                    db.createObjectStore('handles', { keyPath: 'key' });
                }
                if (!db.objectStoreNames.contains('tracks')) {
                    var tracks = db.createObjectStore('tracks', { keyPath: 'id' });
                    tracks.createIndex('lyrxId', 'lyrxId', { unique: false });
                    tracks.createIndex('missing', 'missing', { unique: false });
                }
                if (!db.objectStoreNames.contains('settings')) {
                    db.createObjectStore('settings', { keyPath: 'key' });
                }
                if (!db.objectStoreNames.contains('media')) {
                    db.createObjectStore('media', { keyPath: 'key' });
                }
                if (!db.objectStoreNames.contains('meta')) {
                    db.createObjectStore('meta', { keyPath: 'key' });
                }
                if (!db.objectStoreNames.contains('songbook')) {
                    db.createObjectStore('songbook', { keyPath: 'id' });
                }
            };
            req.onsuccess = function () { resolve(req.result); };
            req.onerror = function () { reject(req.error); };
        });
        return dbPromise;
    }

    function tx(storeNames, mode) {
        return open().then(function (db) {
            return db.transaction(storeNames, mode);
        });
    }

    function request(req) {
        return new Promise(function (resolve, reject) {
            req.onsuccess = function () { resolve(req.result); };
            req.onerror = function () { reject(req.error); };
        });
    }

    function put(store, value) {
        return tx(store, 'readwrite').then(function (t) {
            return request(t.objectStore(store).put(value));
        });
    }

    function get(store, key) {
        return tx(store, 'readonly').then(function (t) {
            return request(t.objectStore(store).get(key));
        });
    }

    function getAll(store) {
        return tx(store, 'readonly').then(function (t) {
            return request(t.objectStore(store).getAll());
        });
    }

    function del(store, key) {
        return tx(store, 'readwrite').then(function (t) {
            return request(t.objectStore(store).delete(key));
        });
    }

    function clear(store) {
        return tx(store, 'readwrite').then(function (t) {
            return request(t.objectStore(store).clear());
        });
    }

    // Put many tracks in one transaction, in chunks so a 373k-track
    // import does not hold a single transaction open forever.
    async function putTracks(tracks, onProgress) {
        var CHUNK = 1000;
        var done = 0;
        var db = await open();
        for (var i = 0; i < tracks.length; i += CHUNK) {
            var chunk = tracks.slice(i, i + CHUNK);
            await new Promise(function (resolve, reject) {
                var t = db.transaction('tracks', 'readwrite');
                var store = t.objectStore('tracks');
                chunk.forEach(function (rec) { store.put(rec); });
                t.oncomplete = resolve;
                t.onerror = function () { reject(t.error); };
            });
            done += chunk.length;
            if (onProgress) onProgress({ done: done, total: tracks.length });
        }
        return done;
    }

    root.KaraokeDB = {
        open: open,
        // Per-venue key scheme (v3.9.8). Display settings follow
        // the venue; the library, the Spotify account, the folder
        // handle, and the XML handle stay global. A falsy venueId
        // returns the old global key, so an unlinked player (or a
        // window opened without ?venue=) keeps working exactly as
        // before. These are pure key builders: no IndexedDB here,
        // so the Node harness can unit-test them.
        venueSettingKey: function (venueId, name) {
            return venueId ? 'settings:' + venueId + ':' + name : 'settings:' + name;
        },
        venueMediaKey: function (venueId, kind) {
            return venueId ? kind + ':' + venueId : kind;
        },
        venueOverlayKey: function (venueId, id) {
            return venueId ? 'overlay:' + venueId + ':' + id : 'overlay:' + id;
        },
        saveHandle: function (handle, name) {
            return put('handles', {
                key: 'karaokeRoot',
                handle: handle,
                name: name || handle.name || '',
                savedAt: new Date().toISOString()
            });
        },
        getHandle: function () {
            return get('handles', 'karaokeRoot');
        },
        clearHandle: function () {
            return del('handles', 'karaokeRoot');
        },
        // Filler music folder (v3.9.12): a separate retained folder
        // handle for background music, key 'fillerFolder'. Same
        // retention as the karaoke folder handle above, so it
        // re-attaches across reloads and only needs a one-click
        // Reconnect when permission lapses. The folder is global
        // (one machine, one filler folder), not per venue.
        saveFillerHandle: function (handle, name) {
            return put('handles', {
                key: 'fillerFolder',
                handle: handle,
                name: name || handle.name || '',
                savedAt: new Date().toISOString()
            });
        },
        getFillerHandle: function () {
            return get('handles', 'fillerFolder');
        },
        clearFillerHandle: function () {
            return del('handles', 'fillerFolder');
        },
        putTrack: function (track) { return put('tracks', track); },
        putTracks: putTracks,
        getAllTracks: function () { return getAll('tracks'); },
        deleteTrack: function (id) { return del('tracks', id); },
        clearTracks: function () { return clear('tracks'); },
        // Singer songbook (v3.9.15): the curated CSV, stored as
        // { id, artist, title } rows. Written in chunks like the
        // library, so a 96k-row songbook does not hold one
        // transaction open forever.
        putSongbook: function (songs, onProgress) {
            return (async function () {
                var CHUNK = 1000;
                var done = 0;
                var db = await open();
                for (var i = 0; i < songs.length; i += CHUNK) {
                    var chunk = songs.slice(i, i + CHUNK);
                    await new Promise(function (resolve, reject) {
                        var t = db.transaction('songbook', 'readwrite');
                        var store = t.objectStore('songbook');
                        chunk.forEach(function (rec) { store.put(rec); });
                        t.oncomplete = resolve;
                        t.onerror = function () { reject(t.error); };
                    });
                    done += chunk.length;
                    if (onProgress) onProgress({ done: done, total: songs.length });
                }
                return done;
            })();
        },
        getAllSongbook: function () { return getAll('songbook'); },
        clearSongbook: function () { return clear('songbook'); },
        getSetting: function (key, fallback) {
            return get('settings', key).then(function (row) {
                return row ? row.value : fallback;
            });
        },
        setSetting: function (key, value) {
            return put('settings', { key: key, value: value });
        },
        deleteSetting: function (key) {
            return del('settings', key);
        },
        getMedia: function (key) {
            return get('media', key);
        },
        setMedia: function (key, row) {
            return put('media', { key: key, name: row.name, type: row.type || '', blob: row.blob });
        },
        clearMedia: function (key) {
            return del('media', key);
        },
        getMeta: function (key) {
            return get('meta', key).then(function (row) {
                return row ? row.value : null;
            });
        },
        setMeta: function (key, value) {
            return put('meta', { key: key, value: value });
        }
    };
})(typeof self !== 'undefined' ? self : this);
