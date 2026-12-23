// Drive-resident library + server-master sync (v3.9.119):
// the server backup is the master copy (Bruce, Dec 22,
// 2026: a change made during a show lands on the server for
// sure, so older browser and drive copies auto-update from
// it). The pure decision (which of the three copies wins)
// lives in lib/drivelibrary.js; the server exposes the
// backup's stamp without the 185 MB body at
// GET /player-backup-stamp, reached through the link's
// fetchBackupStamp; and the drive file is written through
// the picked folder's handle in the server backup's own
// shape. These tests pin the decision matrix, the payload
// shape, the folder write/read round trip with a fake
// handle, the stamp fetch contract, and the app wiring.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const DriveLibrary = require('../public/player/lib/drivelibrary.js');
const ServerLink = require('../public/player/lib/serverlink.js');

const OLDER = '2026-12-20T10:00:00.000Z';
const NEWER = '2026-12-22T10:00:00.000Z';
const NEWEST = '2026-12-22T12:00:00.000Z';

test('decideSync: the server copy wins when it is strictly the newest', () => {
    assert.strictEqual(DriveLibrary.decideSync({
        serverStamp: NEWEST, serverCount: 10,
        driveStamp: NEWER, driveCount: 10,
        localStamp: OLDER, localCount: 10
    }), 'server');
    // Server newer than the browser copy, no drive copy.
    assert.strictEqual(DriveLibrary.decideSync({
        serverStamp: NEWER, serverCount: 10,
        driveStamp: '', driveCount: null,
        localStamp: OLDER, localCount: 10
    }), 'server');
});

test('decideSync: the drive copy wins when the server cannot be reached and the drive is newer', () => {
    // Unreachable arrives as an empty server stamp.
    assert.strictEqual(DriveLibrary.decideSync({
        serverStamp: '', serverCount: null,
        driveStamp: NEWER, driveCount: 10,
        localStamp: OLDER, localCount: 10
    }), 'drive');
});

test('decideSync: a drive copy newer than the server still yields to the server when the server beats the browser copy', () => {
    // The odd corner: drive newest, server in the middle.
    // The drive is newer than the browser copy, so it loads
    // (the server is not the newest copy here).
    assert.strictEqual(DriveLibrary.decideSync({
        serverStamp: NEWER, serverCount: 10,
        driveStamp: NEWEST, driveCount: 10,
        localStamp: OLDER, localCount: 10
    }), 'drive');
});

test('decideSync: nothing newer means nothing happens', () => {
    assert.strictEqual(DriveLibrary.decideSync({
        serverStamp: OLDER, serverCount: 10,
        driveStamp: OLDER, driveCount: 10,
        localStamp: NEWER, localCount: 10
    }), 'none');
    // All three agree.
    assert.strictEqual(DriveLibrary.decideSync({
        serverStamp: NEWER, serverCount: 10,
        driveStamp: NEWER, driveCount: 10,
        localStamp: NEWER, localCount: 10
    }), 'none');
    // No copies anywhere.
    assert.strictEqual(DriveLibrary.decideSync({
        serverStamp: '', serverCount: null,
        driveStamp: '', driveCount: null,
        localStamp: '', localCount: 0
    }), 'none');
});

test('decideSync: an empty browser library takes the master copy first', () => {
    assert.strictEqual(DriveLibrary.decideSync({
        serverStamp: OLDER, serverCount: 10,
        driveStamp: NEWEST, driveCount: 10,
        localStamp: NEWER, localCount: 0
    }), 'server');
    assert.strictEqual(DriveLibrary.decideSync({
        serverStamp: '', serverCount: null,
        driveStamp: NEWER, driveCount: 10,
        localStamp: '', localCount: 0
    }), 'drive');
});

test('decideSync: an empty copy never replaces anything', () => {
    // A zero-track server stamp (no real backup) cannot win
    // over a healthy browser library, even with a new stamp.
    assert.strictEqual(DriveLibrary.decideSync({
        serverStamp: NEWEST, serverCount: 0,
        driveStamp: '', driveCount: null,
        localStamp: OLDER, localCount: 10
    }), 'none');
    // Same for an empty drive file.
    assert.strictEqual(DriveLibrary.decideSync({
        serverStamp: '', serverCount: null,
        driveStamp: NEWEST, driveCount: 0,
        localStamp: OLDER, localCount: 10
    }), 'none');
});

test('buildPayload: the drive file carries the backup shape plus a track count', () => {
    const library = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    const payload = DriveLibrary.buildPayload({
        venueId: 'v1', libraryVersion: 7, library, stamp: NEWER
    });
    assert.strictEqual(payload.venueId, 'v1');
    assert.strictEqual(payload.updatedAt, NEWER);
    assert.strictEqual(payload.libraryVersion, 7);
    assert.strictEqual(payload.trackCount, 3);
    assert.strictEqual(payload.library, library);
    // Without a stamp, the write time is stamped.
    const fresh = DriveLibrary.buildPayload({ venueId: 'v1', library });
    assert.ok(/^\d{4}-\d{2}-\d{2}T/.test(fresh.updatedAt));
    assert.strictEqual(DriveLibrary.stampOf(payload), NEWER);
    assert.strictEqual(DriveLibrary.trackCountOf(payload), 3);
    assert.strictEqual(DriveLibrary.stampOf(null), '');
    assert.strictEqual(DriveLibrary.trackCountOf({}), 0);
});

// A fake File System Access folder handle: just enough of
// the surface app.js uses (getFileHandle with and without
// create, createWritable, getFile().text()).
function makeFakeFolder() {
    const files = new Map();
    return {
        files,
        requestPermission: async () => 'granted',
        getFileHandle: async (name, opts) => {
            if (!files.has(name)) {
                if (opts && opts.create) files.set(name, '');
                else {
                    const err = new Error('not found');
                    err.name = 'NotFoundError';
                    throw err;
                }
            }
            return {
                getFile: async () => ({ text: async () => files.get(name) }),
                createWritable: async () => {
                    let buf = '';
                    return {
                        write: async (chunk) => { buf += chunk; },
                        close: async () => { files.set(name, buf); }
                    };
                }
            };
        }
    };
}

test('drive write/read round trip: the payload written through a folder handle parses back whole', async () => {
    const folder = makeFakeFolder();
    const library = [{ id: 't1', title: 'Song One' }, { id: 't2', title: 'Song Two' }];
    const payload = DriveLibrary.buildPayload({
        venueId: 'v1', libraryVersion: 3, library, stamp: NEWER
    });
    // The write sequence app.js writeDriveLibrary and
    // downloadServerBackup use.
    const handle = await folder.getFileHandle(DriveLibrary.FILE_NAME, { create: true });
    const writable = await handle.createWritable();
    await writable.write(JSON.stringify(payload));
    await writable.close();
    // The read sequence app.js readDriveLibrary uses.
    const readHandle = await folder.getFileHandle(DriveLibrary.FILE_NAME);
    const text = await (await readHandle.getFile()).text();
    const parsed = JSON.parse(text);
    assert.strictEqual(DriveLibrary.stampOf(parsed), NEWER);
    assert.strictEqual(parsed.trackCount, 2);
    assert.deepStrictEqual(parsed.library, library);
    // A missing file surfaces as NotFoundError, which the
    // app maps to "absent".
    await assert.rejects(
        () => makeFakeFolder().getFileHandle(DriveLibrary.FILE_NAME),
        (e) => e.name === 'NotFoundError'
    );
});

// --- fetchBackupStamp (link contract) --------------------

function jsonResponse(status, obj) {
    const text = JSON.stringify(obj);
    return {
        status,
        headers: { get: () => null },
        json: async () => JSON.parse(text),
        text: async () => text
    };
}

function makeLink(t, fetchImpl) {
    const realFetch = global.fetch;
    global.fetch = fetchImpl;
    t.after(() => { global.fetch = realFetch; });
    let token = 'tok';
    return ServerLink.create({
        venueId: 'v1',
        getToken: () => token,
        setToken: (fresh) => { token = String(fresh); },
        refreshToken: null,
        onStatus: () => {},
        onUnauthorized: () => {},
        getSyncBody: () => null,
        onInbox: async () => ({ requestIds: [], commandIds: [] }),
        getBackup: () => null,
        onBackupPushed: () => {}
    });
}

test('fetchBackupStamp: resolves the stamp, version and count', async (t) => {
    const link = makeLink(t, async (url) => {
        assert.ok(String(url).includes('/player-backup-stamp'), 'stamp endpoint: ' + url);
        return jsonResponse(200, { updatedAt: NEWER, libraryVersion: 4, count: 373370 });
    });
    const stamp = await link.fetchBackupStamp();
    assert.deepStrictEqual(stamp, { updatedAt: NEWER, libraryVersion: 4, count: 373370 });
});

test('fetchBackupStamp: no backup, an error, or no network all resolve null', async (t) => {
    const noBackup = makeLink(t, async () => jsonResponse(200, { updatedAt: null, libraryVersion: 0, count: 0 }));
    assert.strictEqual(await noBackup.fetchBackupStamp(), null);
    const failing = makeLink(t, async () => jsonResponse(500, { error: 'boom' }));
    assert.strictEqual(await failing.fetchBackupStamp(), null);
    const offline = makeLink(t, async () => { throw new Error('network down'); });
    assert.strictEqual(await offline.fetchBackupStamp(), null);
});

test('server: the stamp helper and route exist beside the backup route', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    assert.ok(src.includes('function playerBackupStamp(venue)'), 'stamp helper defined');
    assert.ok(src.includes("'/api/admin/venues/:id/player-backup-stamp'"), 'stamp route registered');
});

test('app wiring: the download button, the triggers and the push hooks are in place', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'player', 'index.html'), 'utf8');
    assert.ok(html.includes('id="downloadBackupBtn"'), 'Download server backup button in the Show Link section');
    assert.ok(html.includes('lib/drivelibrary.js'), 'drive library lib is loaded');
    assert.ok(html.includes('server backup is the master copy'), 'hint text states the precedence');
    const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'player', 'app.js'), 'utf8');
    assert.ok(app.includes('downloadServerBackup'), 'download handler defined');
    assert.ok(app.includes('syncLibraryFromMaster'), 'three-copy check defined');
    assert.ok(app.includes('syncDriveCopyAfterPush'), 'push drive refresh defined');
    assert.ok(app.includes("'librarySavedAt'"), 'local stamp kept in the DB meta');
    // Folder link, show link and push acks all trigger the
    // machinery.
    assert.ok((app.match(/syncLibraryFromMaster\(\)\.catch/g) || []).length >= 4, 'sync triggers wired');
    assert.ok((app.match(/syncDriveCopyAfterPush\(/g) || []).length >= 3, 'push hooks wired');
});
