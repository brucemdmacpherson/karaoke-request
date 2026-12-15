// Tests for the corrupt-mark Recheck discoverability fix
// (live test of v3.9.78, Dec 7 2026): PR #164 shipped the
// Recheck, but a tester hunting for it on the one corrupt-marked
// record in the library (Weezer "Say It Ain't So", SC8562-02,
// a Deflate64 zip that plays fine through the fallback) found
// no Recheck control and no corrupt badge on ANY surface they
// opened: the player main page, the library Edit form (Artist /
// Title / Album only), the change-track picker, the dashboard
// Songs dialog, the dashboard Database menu, the CDG Tester.
//
// Diagnosis pinned here:
//  1. The controls that existed lived only on the player's
//     LOCAL library copy (the Library panel's list row, its
//     Edit form, the Recheck All row under that list). The
//     change-track picker, the surface a host opens mid-show
//     for a problem track, showed the badge but had NO Recheck:
//     its row click attaches the track, full stop.
//  2. The mark itself could vanish from that local copy: a
//     LYRX re-import rebuilds every record from the XML (which
//     has no corrupted field) and its carry-over block preserved
//     the player's other own values (BPM, key, audio end, title
//     card) but NOT the corrupt mark, so after a re-import no
//     local surface had a mark to render, and the next backup
//     push erased the mark from the server file too.
//  3. A picker row is a stripped shape (no _rel, no source, and
//     it dropped the mark's timestamps), so a Recheck wired
//     straight to the row could only produce a false "file is
//     no longer on the drive" verdict. The picker Recheck runs
//     on the local library record (recheckPickerRowTrack),
//     seeding the mark from the row when the copies diverged,
//     and produces NO verdict when there is no local record.
//  4. openEdit trusted the object it was handed; it now reads
//     the verdict off the canonical library record and shows
//     the pickers' Corrupted / Unsupported badge in the Edit
//     form, not only prose.
//
// The dashboard intentionally keeps NO Recheck button (it has
// no drive access; the verdict badge there is display only):
// pinned at the end so this fix does not grow one.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const RealJSZip = require(path.join(ROOT, 'public', 'player', 'vendor', 'jszip.min.js'));
const RealCdg = require(path.join(ROOT, 'public', 'player', 'lib', 'cdg.js'));
const APP_JS = fs.readFileSync(path.join(ROOT, 'public', 'player', 'app.js'), 'utf8');
const INDEX_HTML = fs.readFileSync(path.join(ROOT, 'public', 'player', 'index.html'), 'utf8');
const SERVER_JS = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const ADMIN_HTML = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
const Picker = require(path.join(ROOT, 'public', 'player', 'lib', 'picker.js'));
const KeyName = require(path.join(ROOT, 'public', 'player', 'lib', 'keyname.js'));

function extractFn(src, name, isAsync) {
    const re = new RegExp((isAsync ? 'async function ' : 'function ') + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\}');
    const m = src.match(re);
    assert.ok(m, 'expected to find ' + name + ' in app.js');
    return m[0];
}

// --- Part 1: recheckPickerRowTrack, the picker Recheck engine -------------

function makeEngine(opts) {
    const o = Object.assign({ files: {} }, opts || {});
    const putTracks = [];
    const pushed = [];
    const logs = [];
    const sandbox = {
        console,
        setTimeout, clearTimeout,
        JSZip: RealJSZip,
        Files: require(path.join(ROOT, 'public', 'player', 'lib', 'files.js')),
        ResolveLib: {
            findZipPairForTrack: () => ({ audioEntry: 'a.mp3', graphicsEntry: 'a.cdg' }),
            zipPairMatchesTrack: () => true
        },
        DB: { putTrack: async (t) => { putTracks.push(t); } },
        pushTrackToServer: (t) => { pushed.push(t); },
        bumpCatalogVersion: () => {},
        markBackupDirty: () => {},
        fileForTrack: async (track) => (track.id in o.files ? o.files[track.id] : null),
        siblingFile: async () => null,
        karaokeBusy: () => false,
        state: { library: [], libraryById: new Map() },
        loadLog: (ev, detail) => { logs.push(ev + '|' + (detail || '')); }
    };
    sandbox.window = sandbox;
    sandbox.window.CdgDecoder = RealCdg;
    vm.createContext(sandbox);
    const src = [
        'const SyncLib = window.KaraokeSync || null;',
        extractFn(APP_JS, 'clampSyncMs', false),
        extractFn(APP_JS, 'trackFileName', false),
        extractFn(APP_JS, 'healTrackSource', false),
        extractFn(APP_JS, 'sanitiseTrack', false),
        extractFn(APP_JS, 'zipErrorKind', false),
        // v3.9.82: openZipArchive bounds its drive reads
        // through raceReadTimeout; extract the helper too.
        extractFn(APP_JS, 'raceReadTimeout', false),
        extractFn(APP_JS, 'loadZipJsFallback', false),
        extractFn(APP_JS, 'openZipArchive', true),
        extractFn(APP_JS, 'mp3HeaderParses', false),
        extractFn(APP_JS, 'cdgParses', false),
        extractFn(APP_JS, 'recheckCorruptedTrack', true),
        extractFn(APP_JS, 'recheckPickerRowTrack', true),
        'this.__x = { recheckCorruptedTrack, recheckPickerRowTrack };'
    ].join('\n');
    vm.runInContext(src, sandbox);
    return { x: sandbox.__x, sandbox, putTracks, pushed, logs };
}

function mp3Bytes() {
    const b = Buffer.alloc(2048, 0);
    b.write('ID3', 0, 'ascii');
    return b;
}
function cdgBytes() {
    const b = Buffer.alloc(24 * 100, 0);
    for (let i = 0; i < 100; i++) b[i * 24] = 0x09;
    return b;
}
async function healthyZip() {
    const z = new RealJSZip();
    z.file('a.mp3', mp3Bytes());
    z.file('a.cdg', cdgBytes());
    return z.generateAsync({ type: 'nodebuffer' });
}
function localTrack(extra) {
    return Object.assign({
        id: 't1', kind: 'cdg', source: 'zip', artist: 'Weezer', title: "Say It Ain't So",
        audioEntry: 'a.mp3', graphicsEntry: 'a.cdg', missing: false, _rel: ['weezer.zip'],
        corrupted: { at: '2026-12-05T00:00:00.000Z', reason: 'earlier failure', kind: 'unsupported-compression' }
    }, extra || {});
}
function pickerRow(extra) {
    // The stripped shape pickerRowToTrack builds from a
    // library-search row: no _rel, no source, no entries.
    return Object.assign({
        id: 't1', artist: 'Weezer', title: "Say It Ain't So", lyrxAlbum: 'SC8562-02',
        lyrxPitchKey: '', durationMs: -1, kind: 'cdg',
        corrupted: { at: '2026-12-05T00:00:00.000Z', reason: 'earlier failure', kind: 'unsupported-compression' }
    }, extra || {});
}

test('picker recheck runs on the local record and clears both marks when the file reads clean', async () => {
    const e = makeEngine({ files: { t1: await healthyZip() } });
    const local = localTrack();
    e.sandbox.state.libraryById.set('t1', local);
    const row = pickerRow();
    const ok = await e.x.recheckPickerRowTrack(row);
    assert.strictEqual(ok, true, 'the recheck passes on the local record (the row alone could never resolve the file)');
    assert.ok(!local.corrupted, 'the local mark is cleared');
    assert.ok(!row.corrupted, 'the row mark is cleared too, so the repaint drops the badge and button');
    assert.strictEqual(e.pushed.length, 1, 'the clear was written through to the server library file');
});

test('picker recheck seeds the mark from the row when the local copy diverged, preserving its age', async () => {
    const e = makeEngine({ files: { t1: crypto.randomBytes(2048) } });
    const local = localTrack({ corrupted: undefined });
    e.sandbox.state.libraryById.set('t1', local);
    const row = pickerRow();
    const ok = await e.x.recheckPickerRowTrack(row);
    assert.strictEqual(ok, false, 'the seeded recheck still runs and this file is genuinely bad');
    assert.ok(local.corrupted, 'the local record now carries the mark the server file had');
    assert.strictEqual(local.corrupted.at, '2026-12-05T00:00:00.000Z',
        'the seeded mark keeps the original mark time from the row, not a fresh stamp');
    assert.ok(local.corrupted.lastCheckedAt, 'the recheck attempt is stamped');
    assert.ok(row.corrupted && row.corrupted.lastCheckedAt, 'the refreshed verdict is reflected back onto the row');
});

test('picker recheck produces no verdict when this player holds no local record for the row', async () => {
    const e = makeEngine({ files: {} });
    const row = pickerRow();
    const ok = await e.x.recheckPickerRowTrack(row);
    assert.strictEqual(ok, false, 'no local record: not rechecked');
    assert.deepStrictEqual(row.corrupted,
        { at: '2026-12-05T00:00:00.000Z', reason: 'earlier failure', kind: 'unsupported-compression' },
        'the row mark is untouched: no false "file is no longer on the drive" verdict was stamped over it');
    assert.strictEqual(e.putTracks.length, 0, 'nothing was persisted');
});

// --- Part 2: the change-track picker row renders the Recheck ---------------
// Phase 4 (Dec 14, 2026): the rows are the shared picker
// component's markup (lib/pickerui.js) rendered into the
// list, so the harness captures innerHTML and hands back
// clickable stand-ins for the rows and buttons the markup
// declares — the structure and the click behaviour stay
// pinned, through the component instead of DOM calls.

const PickerUi = require(path.join(ROOT, 'public', 'player', 'lib', 'pickerui.js'));

function fakeElement(tag) {
    const el = {
        tagName: String(tag || '').toUpperCase(),
        children: [],
        listeners: {},
        className: '',
        textContent: '',
        title: '',
        type: '',
        disabled: false,
        style: {},
        appendChild(child) { this.children.push(child); return child; },
        addEventListener(type, fn) { this.listeners[type] = fn; }
    };
    Object.defineProperty(el, 'innerHTML', {
        get() { return ''; },
        set() { el.children = []; }
    });
    return el;
}

function fakeClickable(attrs) {
    return {
        attrs,
        listeners: {},
        disabled: false,
        textContent: 'Recheck',
        getAttribute(name) { return this.attrs[name] || null; },
        addEventListener(type, fn) { this.listeners[type] = fn; }
    };
}

function fakePickerList() {
    const cache = new Map();
    return {
        innerHTML: '',
        querySelectorAll(selector) {
            const attr = selector.includes('data-recheck') ? 'data-recheck' : 'data-trackid';
            const out = [];
            const re = new RegExp(attr + '="([^"]+)"', 'g');
            let m;
            while ((m = re.exec(this.innerHTML)) !== null) {
                const key = attr + '=' + m[1];
                if (!cache.has(key)) cache.set(key, fakeClickable({ [attr]: m[1] }));
                out.push(cache.get(key));
            }
            return out;
        }
    };
}

test('a corrupted picker row carries a Recheck button that rechecks without attaching the track', async () => {
    const els = {
        changeFileSearch: Object.assign(fakeElement('input'), { value: 'weezer' }),
        changeFileList: fakePickerList(),
        changeFileStatus: fakeElement('p')
    };
    const applied = [];
    const rechecked = [];
    const statuses = [];
    const track = pickerRow({ lyrxAlbum: 'SC8562-02', durationMs: 200000 });
    const sandbox = {
        console,
        state: { library: [track], libraryById: new Map([['t1', track]]) },
        Picker,
        PickerUi,
        KeyName,
        karaokeBusy: () => false,
        changeFileVisibleTracks: () => [track],
        changeFileSearchGen: 0,
        changeFileItem: { singer: 'Sam', artist: 'Weezer', title: "Say It Ain't So", trackId: '' },
        $: (id) => els[id],
        applyChangeFile: (t) => { applied.push(t); },
        recheckPickerRowTrack: async (t) => { rechecked.push(t); delete t.corrupted; return true; },
        setStatus: (m) => { statuses.push(m); }
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    const src = APP_JS.match(/function renderChangeFileList\(precomputed\) \{[\s\S]*?\n\}/)[0];
    const clickSrc = extractFn(APP_JS, 'onPickerRecheckClick', true);
    vm.runInContext(src + '\n' + clickSrc + '\nthis.__render = renderChangeFileList;', sandbox);
    // Render with the row in hand (the server-search callback shape).
    sandbox.__render([track]);
    const html = els.changeFileList.innerHTML;
    assert.ok(html.includes('<span class="corrupt-badge" title="Unsupported compression: earlier failure">Unsupported</span>'),
        'the badge is on the row, with the unsupported verdict word');
    assert.ok(html.includes('data-recheck="t1"'), 'the Recheck button is on the corrupted row, next to the badge');
    const btn = els.changeFileList.querySelectorAll('button[data-recheck]')[0];
    assert.ok(btn, 'the Recheck button stand-in is retrievable');
    let stopped = false;
    await btn.listeners.click({ stopPropagation: () => { stopped = true; } });
    assert.ok(stopped, 'the button click stops before the row handler, so Recheck does not attach the track');
    assert.strictEqual(applied.length, 0, 'the track was not attached by the Recheck click');
    assert.deepStrictEqual(rechecked.map(t => t.id), ['t1'], 'the recheck ran for the row track');
    assert.ok(els.changeFileStatus.textContent.startsWith('Recheck passed'),
        'the verdict lands in the dialog status line the host is looking at');
    const repainted = els.changeFileList.innerHTML;
    assert.ok(!repainted.includes('corrupt-badge'), 'the cleared mark loses its badge on the repaint');
    assert.ok(!repainted.includes('data-recheck'), 'the cleared mark loses its Recheck button on the repaint');
});

// --- Part 3: the Edit form --------------------------------------------------

test('openEdit reads the verdict off the canonical library record and badges it', () => {
    const els = {};
    for (const id of ['editArtist', 'editTitle', 'editAlbum', 'editCorruptInfo', 'editCorruptBadge']) {
        els[id] = Object.assign(fakeElement('input'), { value: '' });
    }
    els.editCorruptRow = fakeElement('div');
    els.editPanel = fakeElement('div');
    els.editPanel.scrollIntoView = () => {};
    const canonical = localTrack();
    const sandbox = {
        console,
        state: { library: [canonical], libraryById: new Map([['t1', canonical]]) },
        $: (id) => els[id],
        document: { createElement: (tag) => fakeElement(tag) }
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    const src = [
        extractFn(APP_JS, 'corruptMarkSummary', false),
        extractFn(APP_JS, 'openEdit', false),
        'this.__openEdit = openEdit;'
    ].join('\n');
    vm.runInContext(src, sandbox);
    // The caller hands in a stripped shape with no mark at all:
    // the form must still show the verdict the library record
    // carries (the v3.9.78 live-test Edit form did not).
    sandbox.__openEdit({ id: 't1', artist: 'Weezer', title: "Say It Ain't So", lyrxAlbum: 'SC8562-02' });
    assert.strictEqual(els.editCorruptRow.style.display, '', 'the corrupt row shows for a marked track');
    assert.strictEqual(els.editCorruptBadge.textContent, 'Unsupported',
        'the Edit form badges the unsupported-compression verdict, like the pickers');
    assert.ok(els.editCorruptInfo.textContent.includes('Unsupported compression'),
        'the verdict prose is there too');
    assert.strictEqual(els.editPanel.style.display, 'block', 'the panel opened');
});

test('the Edit form markup carries the badge inside the corrupt row, next to the Recheck button', () => {
    const at = INDEX_HTML.indexOf('id="editCorruptRow"');
    assert.ok(at >= 0, 'the Edit corrupt row exists');
    const row = INDEX_HTML.slice(at, at + 400);
    assert.ok(row.includes('id="editCorruptBadge"') && row.includes('corrupt-badge'),
        'the badge element is inside the corrupt row (so it hides with the row)');
    assert.ok(row.includes('id="editRecheckBtn"'), 'the Recheck button stays in the same row');
    assert.ok(INDEX_HTML.includes('.corrupt-recheck-btn'), 'the picker Recheck button has player styling');
});

// --- Part 4: the mark survives, and the row shape carries it whole ---------

test('a LYRX re-import carries the corrupt mark over from the previous record', () => {
    assert.ok(APP_JS.includes('if (prevAny.corrupted) rec.corrupted = prevAny.corrupted;'),
        'importXml preserves the mark like the other player-owned values (BPM, key, audio end, title card): ' +
        'the XML has no corrupted field, so without the carry a re-import un-marks every marked track ' +
        'and the next backup push erases the mark from the server file too');
});

test('the library-search row and the picker row mapping carry the mark timestamps', () => {
    assert.ok(SERVER_JS.includes('corruptedAt:') && SERVER_JS.includes('corruptedLastCheckedAt:'),
        'the server row carries when the track was marked and last rechecked');
    assert.ok(APP_JS.includes('at: row.corruptedAt || undefined') &&
        APP_JS.includes('lastCheckedAt: row.corruptedLastCheckedAt || undefined'),
        'pickerRowToTrack keeps those timestamps on the row shape, so a seeded recheck preserves the mark age');
});

test('the dashboard gains no Recheck button (by design: verdict display only there)', () => {
    assert.ok(!ADMIN_HTML.includes('Recheck'),
        'admin.html has no Recheck control: the dashboard has no drive access, the player owns the recheck');
});
