// Karaoke Player (browser-only engine), operator window.
// No server, no install: this page IS the player. It runs in a
// Chrome tab, reads the LYRX database.xml and the song files
// straight from the karaoke folder Bruce picks (File System Access
// API), plays CDG (mp3+g) and video from File handles via blob
// URLs, pitch shifts with SoundTouch, and drives the singer
// display window over a BroadcastChannel. The library lives in
// IndexedDB; the folder handle is retained there too, so the
// folder re-attaches night to night without a new picker. Closing
// the tab ends the session; nothing runs in the background.
// Reuses the Node player's browser code: cdg.js (CDG decoder),
// vendor/soundtouch.js (pitch), vendor/jszip.min.js (zip CDG),
// lrc.js (synced lyrics), ticker.js (singer ticker), and the
// queue/rotation rules (lib/queue.js). Server-only features are
// not here: no request-server sync, no Spotify, no stems, no key
// detection, no filler. Those are future phases.
import { SoundTouch, SimpleFilter, WebAudioBufferSource, getWebAudioNode } from './vendor/soundtouch.js';

const $ = id => document.getElementById(id);
const BC_NAME = 'karaoke-browser-player';
const bc = ('BroadcastChannel' in window) ? new BroadcastChannel(BC_NAME) : null;
const DB = window.KaraokeDB;
const LyrixXml = window.LyrixXml;
const Search = window.KaraokeSearch;
const QueueLib = window.KaraokeQueue;
const Files = window.KaraokeFiles;
const ResolveLib = window.KaraokeResolve;
const ServerLink = window.KaraokeServerLink;
const XmlWrite = window.KaraokeXmlWrite;

// --- state -------------------------------------------------------------
const state = {
    library: [],            // track records from IndexedDB (with _hay)
    libraryById: new Map(),
    queue: null,            // KaraokeQueue instance (its state.nowPlaying is the source of truth)
    pitch: 0,
    volume: 0.9,
    playing: false,
    position: 0,
    duration: 0,
    current: null,          // {item, kind, artist, title, singer, trackId, audioBuffer, cdgData, videoUrl, audioUrl, cdgUrl, lyrics, lyricsText}
    seeking: false,
    settings: null,
    currentRotation: 1,
    loadingQueueId: null,
    blobUrls: [],           // blob URLs to revoke on track change
    // --- show link (v3.9, request server) -------------------------
    venueId: null,          // venue this tab is running the show for
    link: null,             // KaraokeServerLink instance (null until linked)
    linkAuthed: false,      // an admin token is available
    catalogVersion: 0,      // bumped on import/edit; pushed when ahead of catalogSyncedVersion
    catalogSyncedVersion: 0,
    songbook: [],           // singer songbook rows (v3.9.15): { id, artist, title } from the curated CSV
    songbookMeta: null,     // { count, fileName, uploadedAt, skipped } or null when no songbook is set
    backupVersion: 0,       // bumped on each backup push
    backupDirty: false,     // library changed since the last backup push
    lastBackupPushAt: 0,
    filler: false,          // filler-music mode (random audio tracks when nothing is queued)
    fillerStatus: '',       // what the filler is doing, or why it did not start; pushed to the dashboard
    overlays: [],            // video overlays for the singer display (v3.9.5, LYRX-style)
    // --- Spotify filler (v3.9.6, PKCE, no secret) ------------------
    spotifyTokens: null,     // {accessToken, refreshToken, expiresAt} from IndexedDB ('meta' store)
    spotifyProfile: null,    // {displayName, email, product} from the Web API
    spotifyPlayer: null,     // KaraokeSpotify SDK wrapper (null until connected)
    spotifyDeviceId: null,
    spotifyFillerPlaying: false,  // a Spotify track is the current filler
    spotifyPauseIntentional: false, // the pause came from us (yield/stop), not the user/app
    spotifyLastTrackUri: ''  // current Spotify track, to spot track changes
};

let audioCtx = null, gainNode = null;
let soundTouch = null, filter = null, webNode = null;
let decoder = window.CdgDecoder.createDecoder();
let lastCdgPacket = 0;
let singerWindow = null;
let editingTrackId = null;

// Stage elements (module scripts run after the DOM is parsed, so
// these exist at load time).
const cdgCanvas = $('cdgCanvas');
const cdgCtx = cdgCanvas.getContext('2d');
const videoEl = $('videoEl');

let rootHandle = null;      // FileSystemDirectoryHandle (retained)
let rootName = '';
let resolver = null;        // FileResolver for the picked folder
let xmlFileHandle = null;   // FileSystemFileHandle for database.xml (when picked separately)
let folderAttached = false;

// Filler music folder (v3.9.12): a separate retained folder of
// background-music audio files, distinct from the karaoke folder.
// Same retention as the karaoke folder (IndexedDB handle, one-click
// Reconnect when permission lapses).
let fillerHandle = null;    // FileSystemDirectoryHandle (retained)
let fillerFolderName = '';
let fillerFolderAttached = false;
let fillerFiles = [];       // [{handle, name, path}] audio files found in the folder
let lastFillerFileName = ''; // avoid playing the same filler file twice in a row

const SESSION_QUEUE_KEY = 'karaoke-browser-player-queue-v1';

function fmtTime(s) {
    if (!isFinite(s) || s < 0) s = 0;
    const m = Math.floor(s / 60), sec = Math.floor(s % 60);
    return m + ':' + String(sec).padStart(2, '0');
}

function setStatus(text) { $('statusLine').textContent = text; }
function setFolderStatus(text) { $('folderLine').textContent = text; }

// --- audio ---------------------------------------------------------------
function ensureAudio() {
    if (!audioCtx) {
        audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        gainNode = audioCtx.createGain();
        gainNode.gain.value = state.volume * fadeLevel;
        gainNode.connect(audioCtx.destination);
    }
    if (audioCtx.state === 'suspended') audioCtx.resume();
    return audioCtx;
}

// --- fades (v3.9.12) ---------------------------------------------------------
// Filler music fades in when it starts and fades out when it
// stops, instead of cutting in and out abruptly. The fade is a
// ~2 second ramp. Local audio ramps the Web Audio gain (the
// player's volume slider is the full level; the fade is a
// multiplier on it). Spotify ramps the Web Playback SDK volume
// in small steps. One generation counter cancels a fade when a
// newer one starts, so a quick Stop then Play never leaves the
// volume stuck halfway.
const FADE_MS = 2000;
const FADE_STEP_MS = 50;
let fadeLevel = 1;          // local gain multiplier, 0..1
let spotifyFadeLevel = 1;   // Spotify volume multiplier, 0..1
let fadeGen = 0;

function applyGain() {
    if (gainNode) gainNode.gain.value = state.volume * fadeLevel;
}

function applySpotifyVolume() {
    if (state.spotifyPlayer) state.spotifyPlayer.setVolume(state.volume * spotifyFadeLevel).catch(() => {});
}

// Stop any fade in progress and restore full volume. Used when a
// singer's song starts, so a stray fade can never duck it.
function cancelFade() {
    fadeGen++;
    fadeLevel = 1;
    spotifyFadeLevel = 1;
    applyGain();
    applySpotifyVolume();
}

// Ramp a level toward target over ms, in FADE_STEP_MS steps.
// Resolves true when done, false when a newer fade superseded
// this one (the generation counter moved on).
async function rampTo(get, set, target, ms) {
    const gen = ++fadeGen;
    const from = get();
    const steps = Math.max(1, Math.round(ms / FADE_STEP_MS));
    for (let i = 1; i <= steps; i++) {
        if (gen !== fadeGen) return false;
        set(from + (target - from) * (i / steps));
        await new Promise(r => setTimeout(r, FADE_STEP_MS));
    }
    if (gen !== fadeGen) return false;
    set(target);
    return true;
}

async function fadeLocalTo(target, ms) {
    return rampTo(() => fadeLevel, v => { fadeLevel = v; applyGain(); }, target, ms);
}

async function fadeSpotifyTo(target, ms) {
    return rampTo(() => spotifyFadeLevel, v => { spotifyFadeLevel = v; applySpotifyVolume(); }, target, ms);
}

function currentPosition() {
    if (state.playing && filter && state.current && state.current.audioBuffer) {
        return filter.sourcePosition / state.current.audioBuffer.sampleRate;
    }
    return state.position;
}

// --- broadcast to the singer window --------------------------------------
function nextSingers(count) {
    const q = state.queue.state.queue;
    const idx = q.findIndex(item => item.queueId === state.queue.state.nowPlaying);
    const out = [];
    for (let i = idx + 1; i < q.length && out.length < (count || 3); i++) {
        if (!q[i].paused) out.push(q[i]);
    }
    return out;
}

function nextSingerName() {
    const next = nextSingers(1);
    return next.length ? (next[0].singer || 'Next singer') : '';
}

function broadcastSong() {
    if (!bc || !state.current) return;
    const c = state.current;
    bc.postMessage({
        type: 'song',
        kind: c.kind,
        artist: c.artist,
        title: c.title,
        singer: c.singer,
        nextSinger: nextSingerName(),
        trackId: c.trackId || (c.item && c.item.trackId ? c.item.trackId : null),
        audioUrl: c.audioUrl || null,
        cdgUrl: c.cdgUrl || null,
        videoUrl: c.videoUrl || null,
        duration: state.duration,
        lyricsText: c.lyricsText || null,
        // v3.9.14: the singer shows the song title instead of a
        // black canvas when the .cdg has no graphics.
        cdgEmpty: !!c.cdgEmpty
    });
}

function broadcastState() {
    if (!bc || !state.current) return;
    const c = state.current;
    bc.postMessage({
        type: 'state',
        position: currentPosition(),
        duration: state.duration,
        playing: state.playing,
        pitch: state.pitch,
        singer: c.singer,
        nextSinger: nextSingerName(),
        kind: c.kind
    });
}

function broadcastQueue() {
    if (!bc) return;
    bc.postMessage({
        type: 'queue',
        nextSingers: nextSingers(10).map(q => ({ singer: q.singer, artist: q.artist, title: q.title })),
        idle: !state.current,
        currentRotation: state.currentRotation,
        settings: state.settings
    });
}

function broadcastSettings() {
    if (!bc) return;
    bc.postMessage({ type: 'settings', settings: state.settings });
}

function broadcastOverlays() {
    if (!bc) return;
    bc.postMessage({ type: 'overlays', overlays: state.overlays });
}

if (bc) {
    bc.onmessage = ev => {
        if (ev.data && ev.data.type === 'hello') {
            broadcastSong();
            broadcastState();
            broadcastQueue();
            broadcastSettings();
            broadcastOverlays();
        }
    };
}

// --- settings --------------------------------------------------------------
const DEFAULT_SETTINGS = {
    placement: 'bottom',
    showName: '',
    announcement: '',
    tickerEnabled: false,
    tickerText: '',
    tickerIncludeNext: true,
    tickerCount: 3,
    tickerFormat: 'name-song',
    // Singer-display media file names (v3.9.3). The blobs live in
    // IndexedDB ('media' store); only the names travel in settings
    // so the singer window knows something changed.
    backgroundImageName: '',
    backgroundVideoName: '',
    logoName: '',
    // Filler music (v3.9.6). 'local' plays random audio tracks
    // from the library; 'spotify' plays from the linked Spotify
    // account (Premium required). spotifyPlaylistId '' means
    // Liked Songs.
    fillerSource: 'local',
    spotifyClientId: '',
    spotifyPlaylistId: '',
    // Auto music (v3.9.12): the master switch for automatic
    // filler. When on, the filler starts on its own after a
    // karaoke song ends, even when singers are waiting in the
    // queue, and fills the gap until the host starts the next
    // singer. When off, the filler only plays when the host
    // starts it by hand.
    autoMusic: true,
    // Filler folder name (v3.9.12): the display name of the
    // background-music folder picked in the filler settings.
    // The folder handle itself lives in the 'handles' store
    // (key 'fillerFolder'); only the name travels in settings.
    fillerFolderName: ''
};

// Per-venue display settings (v3.9.8): the ticker, background
// image/video, overlays, and logo follow the venue the player is
// running for, so each venue keeps its own look. The keys are
// namespaced by venueId (see lib/db.js for the scheme). Two
// settings stay global: the Spotify client ID, because the
// Spotify account (tokens in the 'meta' store) is shared across
// venues, exactly like the library and the folder handle; and
// the filler folder name, because the filler folder is one Mac
// folder, not a per-venue choice.
const GLOBAL_SETTING_KEYS = { spotifyClientId: true, fillerFolderName: true };

function venueSettingKey(name) {
    if (GLOBAL_SETTING_KEYS[name]) return 'settings:' + name;
    return DB.venueSettingKey(state.venueId, name);
}

function venueMediaKey(kind) {
    return DB.venueMediaKey(state.venueId, kind);
}

function venueOverlayKey(id) {
    return DB.venueOverlayKey(state.venueId, id);
}

// The venue this tab runs the show for. Resolved once at startup,
// BEFORE settings load: display settings are namespaced by venue,
// so the venue must be known before loadSettings runs. URL
// ?venue= wins; sessionStorage keeps it across reloads.
function resolveVenueId() {
    try {
        const params = new URLSearchParams(location.search);
        const urlVenue = params.get('venue');
        if (urlVenue) {
            state.venueId = String(urlVenue);
            try { sessionStorage.setItem('playerVenueId', state.venueId); } catch (e) {}
            return state.venueId;
        }
    } catch (e) {}
    try { state.venueId = sessionStorage.getItem('playerVenueId') || null; } catch (e) { state.venueId = null; }
    return state.venueId;
}

// Point the preview mirror (the embedded singer display, v3.9.14)
// at this venue, so it reads the same per-venue settings,
// background, and overlays as the separate singer window. The
// embed flag hides the mirror's own Full screen button. Only
// reloads the frame when the URL actually changes.
function updateSingerMirror() {
    const frame = $('singerMirror');
    if (!frame) return;
    const url = 'singer.html?venue=' + encodeURIComponent(state.venueId || '') + '&embed=1';
    if (frame.getAttribute('data-src') !== url) {
        frame.setAttribute('data-src', url);
        frame.src = url;
    }
}

async function loadSettings() {
    state.settings = Object.assign({}, DEFAULT_SETTINGS);
    try {
        for (const key of Object.keys(DEFAULT_SETTINGS)) {
            const v = await DB.getSetting(venueSettingKey(key), undefined);
            if (v !== undefined) state.settings[key] = v;
        }
    } catch (e) { /* settings stay default */ }
    applySettingsToUI();
}

async function saveSetting(key, value) {
    state.settings[key] = value;
    try { await DB.setSetting(venueSettingKey(key), value); } catch (e) {}
    broadcastSettings();
    broadcastQueue();
}

function applySettingsToUI() {
    const s = state.settings;
    if (!s) return;
    const set = (id, v) => { const el = $(id); if (el) el.value = v; };
    const setChecked = (id, v) => { const el = $(id); if (el) el.checked = !!v; };
    set('placementSel', s.placement);
    set('showNameInput', s.showName);
    set('announcementInput', s.announcement);
    setChecked('tickerEnabledChk', s.tickerEnabled);
    set('tickerTextInput', s.tickerText);
    setChecked('tickerIncludeNextChk', s.tickerIncludeNext);
    set('tickerCountInput', s.tickerCount);
    set('tickerFormatSel', s.tickerFormat);
    const setName = (id, v) => { const el = $(id); if (el) el.textContent = v ? v : 'none'; };
    setName('bgImageName', s.backgroundImageName);
    setName('bgVideoName', s.backgroundVideoName);
    set('fillerSourceSel', s.fillerSource);
    set('spotifyClientIdInput', s.spotifyClientId);
    set('spotifyPlaylistSel', s.spotifyPlaylistId);
    setChecked('autoMusicChk', s.autoMusic);
    updateFillerFolderUI();
}

// --- singer-display media (v3.9.3) ----------------------------------------
// Background image/video and logo for the singer display. The file
// blob is stored in IndexedDB ('media' store) and the file name in
// settings; saveSetting broadcasts the settings, so the singer
// window re-reads the store and updates live. Nothing is uploaded
// to the server.
const SINGER_MEDIA_KINDS = {
    backgroundImage: 'backgroundImageName',
    backgroundVideo: 'backgroundVideoName',
    logo: 'logoName'
};

async function setSingerMedia(kind, file) {
    try {
        await DB.setMedia(venueMediaKey(kind), { name: file.name, type: file.type, blob: file });
    } catch (e) {
        setStatus('Could not save ' + file.name + ': ' + (e && e.message ? e.message : e));
        return;
    }
    await saveSetting(SINGER_MEDIA_KINDS[kind], file.name);
    updateMediaNameSpans();
    setStatus('Singer display media set: ' + file.name);
}

async function clearSingerMedia(kind) {
    try { await DB.clearMedia(venueMediaKey(kind)); } catch (e) {}
    await saveSetting(SINGER_MEDIA_KINDS[kind], '');
    updateMediaNameSpans();
    setStatus('Singer display media cleared.');
}

// The name spans are not refreshed by saveSetting (it only
// broadcasts), so update them directly after a media change.
function updateMediaNameSpans() {
    const s = state.settings || {};
    const setName = (id, v) => { const el = $(id); if (el) el.textContent = v ? v : 'none'; };
    setName('bgImageName', s.backgroundImageName);
    setName('bgVideoName', s.backgroundVideoName);
}

// --- video overlays (v3.9.5, LYRX-style) -----------------------------------
// The overlay list lives in IndexedDB (venue-scoped setting, see
// venueSettingKey) and the image/video blobs in the 'media' store
// under each overlay's mediaKey. The editor is an in-page dialog
// (overlays.js, v3.9.8); it writes the list and tells the operator
// through the onChanged callback, and the operator broadcasts it
// to a singer window that asks.
async function loadOverlays() {
    try {
        const list = await DB.getSetting(venueSettingKey('overlays'), undefined);
        state.overlays = window.KaraokeOverlays.normalizeList(Array.isArray(list) ? list : []);
    } catch (e) { state.overlays = []; }
}

async function saveOverlays(list) {
    state.overlays = window.KaraokeOverlays.normalizeList(list || []);
    try { await DB.setSetting(venueSettingKey('overlays'), state.overlays); } catch (e) {}
    broadcastOverlays();
}

// One-time migration from the v3.9.3 single logo: if a logo blob is
// set and the overlays list is empty, import it as one enabled
// overlay named "Logo" positioned top-left, then clear the old logo
// so it is never imported twice. The background image/video are
// separate and are left exactly as they are.
async function migrateLogoOverlay() {
    try {
        const existing = await DB.getSetting(venueSettingKey('overlays'), undefined);
        if (existing && existing.length) return;
        const logo = await DB.getMedia(venueMediaKey('logo'));
        if (!logo || !logo.blob) return;
        const ov = window.KaraokeOverlays.defaultOverlay('Logo');
        ov.type = 'image';
        ov.position = 'top-left';
        ov.mediaKey = venueOverlayKey(ov.id);
        ov.mediaName = logo.name || 'Logo';
        await DB.setMedia(ov.mediaKey, { name: logo.name, type: logo.type, blob: logo.blob });
        await DB.clearMedia(venueMediaKey('logo'));
        await saveOverlays([ov]);
        await saveSetting('logoName', '');
    } catch (e) {}
}

// One-time migration to per-venue display settings (v3.9.8). If
// this venue has no stored settings yet but the old GLOBAL keys
// exist (a v3.9.7 or earlier player), copy the globals into this
// venue's namespace once, so the current show keeps its ticker,
// background, and overlays. Only then clear the old globals. The
// copy is per-key and skips anything the venue already has, so a
// half-finished run is safe to repeat; the 'venueSettingsMigrated'
// meta flag stops it running again at all. Only display settings
// move: the library, the Spotify account, the folder handle, and
// the XML handle stay global and are never touched here.
async function migrateVenueSettings() {
    if (!state.venueId) return;
    try {
        if (await DB.getMeta('venueSettingsMigrated')) return;
        // Settings rows (everything in DEFAULT_SETTINGS except the
        // global Spotify client ID).
        for (const key of Object.keys(DEFAULT_SETTINGS)) {
            if (GLOBAL_SETTING_KEYS[key]) continue;
            const vk = venueSettingKey(key);
            if ((await DB.getSetting(vk, undefined)) !== undefined) continue;
            const old = await DB.getSetting('settings:' + key, undefined);
            if (old !== undefined) await DB.setSetting(vk, old);
        }
        // Background / logo media rows.
        for (const kind of ['backgroundImage', 'backgroundVideo', 'logo']) {
            const vk = venueMediaKey(kind);
            if (await DB.getMedia(vk)) continue;
            const old = await DB.getMedia(kind);
            if (old && old.blob) await DB.setMedia(vk, old);
        }
        // Overlay lists and presets: copy the records, rewriting
        // each mediaKey to the venue-scoped blob key, and copy the
        // blobs they reference. A blob is copied once even when
        // several presets reference it.
        const oldBlobKeys = [];
        async function migrateOverlayList(list) {
            if (!Array.isArray(list)) return list;
            const out = [];
            for (const ov of list) {
                const copy = JSON.parse(JSON.stringify(ov));
                if (copy.mediaKey && copy.mediaKey.indexOf('overlay:') === 0) {
                    const id = copy.mediaKey.slice('overlay:'.length);
                    const vk = venueOverlayKey(id);
                    if (oldBlobKeys.indexOf(copy.mediaKey) < 0) {
                        oldBlobKeys.push(copy.mediaKey);
                        const oldBlob = await DB.getMedia(copy.mediaKey);
                        if (oldBlob && oldBlob.blob) await DB.setMedia(vk, oldBlob);
                    }
                    copy.mediaKey = vk;
                }
                out.push(copy);
            }
            return out;
        }
        if ((await DB.getSetting(venueSettingKey('overlays'), undefined)) === undefined) {
            const oldList = await DB.getSetting('settings:overlays', undefined);
            if (Array.isArray(oldList) && oldList.length) {
                await DB.setSetting(venueSettingKey('overlays'), await migrateOverlayList(oldList));
            }
        }
        if ((await DB.getSetting(venueSettingKey('overlayPresets'), undefined)) === undefined) {
            const oldPresets = await DB.getSetting('settings:overlayPresets', undefined);
            if (oldPresets && typeof oldPresets === 'object') {
                const out = {};
                for (const name of Object.keys(oldPresets)) {
                    out[name] = await migrateOverlayList(oldPresets[name]);
                }
                await DB.setSetting(venueSettingKey('overlayPresets'), out);
            }
        }
        // Clear the old globals now that the copy is done.
        for (const key of Object.keys(DEFAULT_SETTINGS)) {
            if (GLOBAL_SETTING_KEYS[key]) continue;
            try { await DB.deleteSetting('settings:' + key); } catch (e) {}
        }
        try { await DB.deleteSetting('settings:overlays'); } catch (e) {}
        try { await DB.deleteSetting('settings:overlayPresets'); } catch (e) {}
        for (const kind of ['backgroundImage', 'backgroundVideo', 'logo']) {
            try { await DB.clearMedia(kind); } catch (e) {}
        }
        for (const k of oldBlobKeys) {
            try { await DB.clearMedia(k); } catch (e) {}
        }
        await DB.setMeta('venueSettingsMigrated', new Date().toISOString());
    } catch (e) {}
}

// --- folder pick + retention ----------------------------------------------
// The picked folder handle is stored in IndexedDB. On load, the
// handle is restored and queryPermission() is checked: 'granted'
// re-attaches with no prompt at all; 'prompt' shows a one-click
// "Reconnect folder" button (requestPermission needs a user
// gesture); 'denied' or a missing handle falls back to the picker.
// The folder does not change night to night, so once it is stored
// Bruce never picks it again unless permission was revoked.
function folderSupported() {
    return typeof window.showDirectoryPicker === 'function' &&
        typeof window.indexedDB !== 'undefined';
}

function updateFolderUI() {
    const nameEl = $('folderName');
    const pickBtn = $('pickFolderBtn');
    const changeBtn = $('changeFolderBtn');
    const reconnectBtn = $('reconnectFolderBtn');
    const folderNo = $('folderNo');
    const folderYes = $('folderYes');
    if (!folderSupported()) {
        // Show the reason where it can be seen: #folderNo stays
        // visible, while #folderName lives in the hidden #folderYes.
        // The picker is missing either because this is not Chrome
        // or because the page is not on a secure connection: the
        // File System Access API needs HTTPS, so a plain http or
        // LAN-IP address will not work even in Chrome.
        const reasonEl = $('folderReason');
        if (reasonEl) {
            if (!window.isSecureContext) {
                reasonEl.textContent = 'This page is not on a secure connection (HTTPS), and the folder picker needs HTTPS. Open the player at https://karaokesinger.bmacpherson.ddns.net/player/ instead of a plain http or LAN-IP address.';
            } else {
                reasonEl.textContent = 'This browser cannot pick a folder. Use Chrome.';
            }
            reasonEl.style.display = 'block';
        }
        if (pickBtn) pickBtn.disabled = true;
        if (changeBtn) changeBtn.disabled = true;
        if (reconnectBtn) reconnectBtn.style.display = 'none';
        const xmlBtn = $('pickXmlBtn');
        const importBtn = $('importXmlBtn');
        if (xmlBtn) xmlBtn.disabled = true;
        if (importBtn) importBtn.disabled = true;
        if (folderNo) folderNo.style.display = '';
        if (folderYes) folderYes.style.display = 'none';
        return;
    }
    const reasonEl = $('folderReason');
    if (reasonEl) reasonEl.style.display = 'none';
    if (folderAttached && rootName) {
        if (nameEl) nameEl.textContent = 'Folder: ' + rootName + ' (retained)';
        if (pickBtn) pickBtn.style.display = 'none';
        if (changeBtn) changeBtn.style.display = '';
        if (reconnectBtn) reconnectBtn.style.display = 'none';
        if (folderNo) folderNo.style.display = 'none';
        if (folderYes) folderYes.style.display = '';
    } else if (rootHandle && !folderAttached) {
        // Stored handle exists but permission is only 'prompt'.
        if (nameEl) nameEl.textContent = 'Folder: ' + rootName + ' (permission needed - click Reconnect)';
        if (pickBtn) pickBtn.style.display = 'none';
        if (changeBtn) changeBtn.style.display = '';
        if (reconnectBtn) reconnectBtn.style.display = '';
        if (folderNo) folderNo.style.display = 'none';
        if (folderYes) folderYes.style.display = '';
    } else {
        if (nameEl) nameEl.textContent = 'No folder picked yet.';
        if (pickBtn) pickBtn.style.display = '';
        if (changeBtn) changeBtn.style.display = 'none';
        if (reconnectBtn) reconnectBtn.style.display = 'none';
        if (folderNo) folderNo.style.display = '';
        if (folderYes) folderYes.style.display = 'none';
    }
}

function attachFolder(handle, name) {
    rootHandle = handle;
    rootName = name || handle.name || '';
    resolver = new ResolveLib.FileResolver(handle);
    folderAttached = true;
    updateFolderUI();
}

async function restoreFolder() {
    updateFolderUI();
    if (!folderSupported()) {
        setFolderStatus('Folder picking needs Chrome (File System Access API).');
        return false;
    }
    let stored = null;
    try { stored = await DB.getHandle(); } catch (e) { stored = null; }
    if (!stored || !stored.handle) {
        setFolderStatus('Pick your karaoke folder to begin. It will be remembered.');
        return false;
    }
    rootHandle = stored.handle;
    rootName = stored.name || stored.handle.name || '';
    let perm = 'prompt';
    try {
        perm = await rootHandle.queryPermission({ mode: 'read' });
    } catch (e) { perm = 'prompt'; }
    if (perm === 'granted') {
        attachFolder(rootHandle, rootName);
        setFolderStatus('Folder re-attached: ' + rootName + '. No picker needed.');
        return true;
    }
    if (perm === 'denied') {
        rootHandle = null;
        rootName = '';
        try { await DB.clearHandle(); } catch (e) {}
        updateFolderUI();
        setFolderStatus('Folder permission was revoked. Pick the folder again.');
        return false;
    }
    // 'prompt': show the one-click reconnect button.
    folderAttached = false;
    updateFolderUI();
    setFolderStatus('Folder found (' + rootName + '). Click Reconnect to allow access.');
    return false;
}

async function reconnectFolder() {
    if (!rootHandle) return false;
    let perm = 'denied';
    try { perm = await rootHandle.requestPermission({ mode: 'read' }); } catch (e) { perm = 'denied'; }
    if (perm === 'granted') {
        attachFolder(rootHandle, rootName);
        setFolderStatus('Folder re-attached: ' + rootName + '.');
        return true;
    }
    setFolderStatus('Permission was not granted. Pick the folder again, or click Reconnect to try again.');
    return false;
}

async function pickFolder() {
    if (!folderSupported()) {
        setFolderStatus('This browser cannot pick a folder. Use Chrome.');
        return false;
    }
    let handle;
    try {
        handle = await window.showDirectoryPicker({ mode: 'read' });
    } catch (e) {
        if (e && e.name === 'AbortError') return false;
        setFolderStatus('Could not pick a folder: ' + (e && e.message ? e.message : e));
        return false;
    }
    try { await DB.saveHandle(handle, handle.name); } catch (e) {
        setFolderStatus('Picked ' + handle.name + ', but the handle could not be saved (retention needs IndexedDB).');
    }
    attachFolder(handle, handle.name);
    setFolderStatus('Folder picked: ' + handle.name + '. Now import the LYRX database.');
    return true;
}

async function forgetFolder() {
    rootHandle = null;
    rootName = '';
    resolver = null;
    folderAttached = false;
    try { await DB.clearHandle(); } catch (e) {}
    updateFolderUI();
    setFolderStatus('Folder forgotten. Pick a folder to begin again.');
}

// --- filler music folder (v3.9.12) -------------------------------------------
// A dedicated folder of background-music audio files. The local
// filler plays from it first and falls back to audio tracks from
// the karaoke library when no folder is picked (or the folder is
// empty). Retention mirrors the karaoke folder: the handle lives
// in IndexedDB ('handles' store, key 'fillerFolder'); on load it
// is restored and queryPermission() decides whether it re-attaches
// silently, needs a one-click Reconnect, or is gone.
function updateFillerFolderUI() {
    const nameEl = $('fillerFolderName');
    const pickBtn = $('pickFillerFolderBtn');
    const changeBtn = $('changeFillerFolderBtn');
    const reconnectBtn = $('reconnectFillerFolderBtn');
    const forgetBtn = $('forgetFillerFolderBtn');
    if (!nameEl && !pickBtn) return;
    if (!folderSupported()) {
        if (nameEl) nameEl.textContent = 'Filler folder picking needs Chrome (File System Access API).';
        if (pickBtn) pickBtn.disabled = true;
        if (changeBtn) changeBtn.style.display = 'none';
        if (reconnectBtn) reconnectBtn.style.display = 'none';
        if (forgetBtn) forgetBtn.style.display = 'none';
        return;
    }
    if (pickBtn) pickBtn.disabled = false;
    if (fillerFolderAttached && fillerFolderName) {
        if (nameEl) nameEl.textContent = 'Filler folder: ' + fillerFolderName + ' (' + fillerFiles.length + ' audio files)';
        if (pickBtn) pickBtn.style.display = 'none';
        if (changeBtn) changeBtn.style.display = '';
        if (reconnectBtn) reconnectBtn.style.display = 'none';
        if (forgetBtn) forgetBtn.style.display = '';
    } else if (fillerHandle && !fillerFolderAttached) {
        if (nameEl) nameEl.textContent = 'Filler folder: ' + fillerFolderName + ' (permission needed - click Reconnect)';
        if (pickBtn) pickBtn.style.display = 'none';
        if (changeBtn) changeBtn.style.display = '';
        if (reconnectBtn) reconnectBtn.style.display = '';
        if (forgetBtn) forgetBtn.style.display = '';
    } else {
        if (nameEl) nameEl.textContent = 'No filler folder picked. Pick one to use local filler music.';
        if (pickBtn) pickBtn.style.display = '';
        if (changeBtn) changeBtn.style.display = 'none';
        if (reconnectBtn) reconnectBtn.style.display = 'none';
        if (forgetBtn) forgetBtn.style.display = 'none';
    }
}

function setFillerStatus(text) {
    state.fillerStatus = text || '';
    const el = $('fillerStatusLine');
    if (el) el.textContent = state.fillerStatus;
}

// Walk a folder recursively and collect its audio files. The
// FileSystemFileHandle is kept so the file can be read at play
// time; the relative path is for display and for the no-repeat
// check.
async function enumerateFillerFiles(handle, prefix) {
    const out = [];
    try {
        for await (const entry of handle.values()) {
            if (entry.kind === 'file') {
                if (Files.isAudioExt(Files.extOf(entry.name))) {
                    out.push({ handle: entry, name: entry.name, path: prefix ? prefix + '/' + entry.name : entry.name });
                }
            } else if (entry.kind === 'directory') {
                const sub = await enumerateFillerFiles(entry, prefix ? prefix + '/' + entry.name : entry.name);
                out.push.apply(out, sub);
            }
        }
    } catch (e) { /* an unreadable subfolder just contributes nothing */ }
    return out;
}

function attachFillerFolder(handle, name) {
    fillerHandle = handle;
    fillerFolderName = name || handle.name || '';
    fillerFolderAttached = true;
    saveSetting('fillerFolderName', fillerFolderName);
    enumerateFillerFiles(handle, '').then(files => {
        fillerFiles = files;
        updateFillerFolderUI();
    });
    updateFillerFolderUI();
}

async function restoreFillerFolder() {
    updateFillerFolderUI();
    if (!folderSupported()) return false;
    let stored = null;
    try { stored = await DB.getFillerHandle(); } catch (e) { stored = null; }
    if (!stored || !stored.handle) return false;
    fillerHandle = stored.handle;
    fillerFolderName = stored.name || stored.handle.name || '';
    let perm = 'prompt';
    try { perm = await fillerHandle.queryPermission({ mode: 'read' }); } catch (e) { perm = 'prompt'; }
    if (perm === 'granted') {
        attachFillerFolder(fillerHandle, fillerFolderName);
        return true;
    }
    if (perm === 'denied') {
        fillerHandle = null;
        fillerFolderName = '';
        fillerFiles = [];
        try { await DB.clearFillerHandle(); } catch (e) {}
        await saveSetting('fillerFolderName', '');
        updateFillerFolderUI();
        return false;
    }
    fillerFolderAttached = false;
    updateFillerFolderUI();
    return false;
}

async function reconnectFillerFolder() {
    if (!fillerHandle) return false;
    let perm = 'denied';
    try { perm = await fillerHandle.requestPermission({ mode: 'read' }); } catch (e) { perm = 'denied'; }
    if (perm === 'granted') {
        attachFillerFolder(fillerHandle, fillerFolderName);
        return true;
    }
    return false;
}

async function pickFillerFolder() {
    if (!folderSupported()) {
        setFillerStatus('This browser cannot pick a folder. Use Chrome.');
        return false;
    }
    let handle;
    try {
        handle = await window.showDirectoryPicker({ mode: 'read' });
    } catch (e) {
        if (e && e.name === 'AbortError') return false;
        setFillerStatus('Could not pick a filler folder: ' + (e && e.message ? e.message : e));
        return false;
    }
    try { await DB.saveFillerHandle(handle, handle.name); } catch (e) {
        setFillerStatus('Picked ' + handle.name + ', but the handle could not be saved (retention needs IndexedDB).');
    }
    attachFillerFolder(handle, handle.name);
    setFillerStatus('Filler folder picked: ' + handle.name + '.');
    return true;
}

async function forgetFillerFolder() {
    fillerHandle = null;
    fillerFolderName = '';
    fillerFolderAttached = false;
    fillerFiles = [];
    lastFillerFileName = '';
    try { await DB.clearFillerHandle(); } catch (e) {}
    await saveSetting('fillerFolderName', '');
    updateFillerFolderUI();
}

// Pick one audio file from the filler folder at random, not the
// same one twice in a row. Returns a File, or null when no folder
// is attached or the folder holds no audio files. The file list
// is enumerated lazily on first use, so a folder attached at
// startup is ready even if the background enumeration has not
// finished yet.
async function pickFillerFolderFile() {
    if (!fillerFolderAttached || !fillerHandle) return null;
    if (!fillerFiles.length) {
        fillerFiles = await enumerateFillerFiles(fillerHandle, '');
        updateFillerFolderUI();
    }
    if (!fillerFiles.length) return null;
    let pool = fillerFiles;
    if (pool.length > 1 && lastFillerFileName) {
        const rest = pool.filter(f => f.path !== lastFillerFileName);
        if (rest.length) pool = rest;
    }
    const pick = pool[Math.floor(Math.random() * pool.length)];
    try {
        const file = await pick.handle.getFile();
        lastFillerFileName = pick.path;
        return file;
    } catch (e) {
        return null;
    }
}

// Play one audio File from the filler folder through the same
// pipeline as a library audio track (decode, then finishLoad),
// fading in from silence. The track is a filler pseudo item, so
// it is never in the queue and never marked sung.
async function playFillerFile(file) {
    let audioBuf;
    try {
        ensureAudio();
        audioBuf = await audioCtx.decodeAudioData(await file.arrayBuffer());
    } catch (e) {
        setFillerStatus('Could not play filler file ' + file.name + ': ' + (e && e.message ? e.message : e));
        return false;
    }
    const label = file.name.replace(/\.[^.]+$/, '');
    const current = {
        item: { queueId: 'filler-' + Date.now().toString(36), trackId: '', artist: '', title: label, singer: '', kind: 'audio', rotation: 0, paused: false },
        kind: 'audio', trackId: '', artist: '', title: label, singer: '',
        audioBuffer: audioBuf, cdgData: null,
        videoUrl: null, audioUrl: trackBlobUrl(file), cdgUrl: null,
        useVideoAudio: true, lyrics: null, lyricsText: null
    };
    fadeLevel = 0;
    applyGain();
    const ok = finishLoad(current, true);
    if (ok) {
        setFillerStatus('Playing filler: ' + label);
        await fadeLocalTo(1, FADE_MS);
    } else {
        fadeLevel = 1;
        applyGain();
    }
    return !!ok;
}

// --- library: XML import + IndexedDB ----------------------------------------
// The library comes from the LYRX database.xml in (or picked next
// to) the karaoke folder. The file is streamed, never loaded whole:
// TextDecoder feeds the line parser chunk by chunk. XML metadata
// is authoritative and never re-derived from filenames. Files the
// XML lists that are not on disk are kept and marked missing.
// After the fast-path resolution, a background basename-index walk
// revives tracks whose files moved (the same fallback the Node
// player uses), updating the stored records.
let importRunning = false;

function trackRecordFromXml(attrs) {
    const fnam = String(attrs.fnam || '').trim();
    const id = 'lyrx:' + String(attrs.id || fnam);
    const mediatype = String(attrs.mediatype || '');
    return {
        id: id,
        lyrxId: String(attrs.id || ''),
        artist: String(attrs.arti || ''),
        title: String(attrs.titl || ''),
        genre: String(attrs.genr || ''),
        notes: '',
        kind: Files.kindFor(fnam, mediatype, false),
        origin: 'lyrx',
        lyrxAlbum: String(attrs.albm || ''),
        lyrxTrack: String(attrs.trck || ''),
        lyrxPath: fnam,
        lyrxPitchKey: String(attrs.pitch_key || ''),
        explicit: attrs.explicit === 'true',
        ostatus: String(attrs.ostatus || ''),
        mediatype: mediatype,
        dir: '',
        path: '',
        missing: false,
        pathResolved: '',
        source: 'file',
        audioEntry: '',
        graphicsEntry: '',
        audioPath: '',
        graphicsPath: '',
        zipUnverified: false,
        key: null,
        edited: false,
        _rel: null
    };
}

function indexLibrary() {
    state.libraryById = new Map();
    for (const t of state.library) {
        t._hay = window.KaraokeSearch.haystack(t);
        state.libraryById.set(t.id, t);
    }
}

async function loadLibraryFromDb() {
    let tracks = [];
    try { tracks = await DB.getAllTracks(); } catch (e) { tracks = []; }
    tracks.sort(function (a, b) {
        const ka = (a.artist || '') + ' ' + (a.title || '');
        const kb = (b.artist || '') + ' ' + (b.title || '');
        return ka.localeCompare(kb);
    });
    state.library = tracks;
    indexLibrary();
    return tracks.length;
}

async function findXmlFileHandle() {
    if (!resolver) return null;
    if (xmlFileHandle) return xmlFileHandle;
    // database.xml at the root of the picked folder is the usual
    // spot; otherwise the user picks the file directly.
    try {
        const hit = await resolver.resolveSegments(['database.xml']);
        if (hit) {
            xmlFileHandle = hit.handle;
            return xmlFileHandle;
        }
    } catch (e) {}
    return null;
}

async function pickXmlFile() {
    if (typeof window.showOpenFilePicker !== 'function') {
        setStatus('This browser cannot pick a file. Use Chrome.');
        return null;
    }
    try {
        const handles = await window.showOpenFilePicker({
            types: [{ description: 'LYRX database', accept: { 'text/xml': ['.xml'] } }],
            multiple: false
        });
        if (handles && handles.length) {
            xmlFileHandle = handles[0];
            try { await DB.setMeta('lyrxXmlName', xmlFileHandle.name); } catch (e) {}
            return xmlFileHandle;
        }
    } catch (e) {
        if (e && e.name !== 'AbortError') setStatus('Could not pick the XML file: ' + e.message);
    }
    return null;
}

async function restoreXmlHandle() {
    // If the XML was picked separately last time, its handle was
    // stored under 'lyrxXmlFile'; re-attach it the same way as the
    // folder. Only used when database.xml is not at the folder root.
    try {
        const row = await DB.getMeta('lyrxXmlHandle');
        if (row && row.handle) {
            const perm = await row.handle.queryPermission({ mode: 'read' });
            if (perm === 'granted') { xmlFileHandle = row.handle; return true; }
        }
    } catch (e) {}
    return false;
}

function setImportStatus(text) {
    const el = $('importStatus');
    if (el) el.textContent = text;
}

async function importXml() {
    if (importRunning) return;
    if (!folderAttached || !resolver) {
        setStatus('Pick your karaoke folder first.');
        return;
    }
    importRunning = true;
    setImportStatus('Looking for database.xml...');
    let handle = await findXmlFileHandle();
    if (!handle) {
        // Do NOT open the file picker here: the folder lookup above
        // is async, so by now the click's user gesture has expired
        // and Chrome refuses to open a picker (SecurityError) with
        // nothing visibly happening. The user picks the file with
        // the "Pick database.xml file..." button instead, which
        // calls the picker straight from the click.
        importRunning = false;
        setImportStatus('database.xml is not at the folder root. Click "Pick database.xml file..." to choose it, then click "Import LYRX database" again.');
        return;
    }
    let file;
    try {
        file = await handle.getFile();
    } catch (e) {
        importRunning = false;
        setImportStatus('Could not read database.xml: ' + e.message);
        return;
    }
    setImportStatus('Reading database.xml (' + (file.size / 1048576).toFixed(1) + ' MB)...');
    const parser = LyrixXml.createParser();
    const reader = file.stream().getReader();
    const decoder = new TextDecoder();
    let bytesRead = 0;
    let chunks = 0;
    try {
        for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            bytesRead += value.byteLength;
            parser.write(decoder.decode(value, { stream: true }));
            chunks++;
            if (chunks % 25 === 0) {
                setImportStatus('Parsing XML... ' + Math.round(bytesRead / file.size * 100) +
                    '% (' + parser.entryCount + ' tracks so far)');
                await new Promise(r => setTimeout(r, 0));
            }
        }
        parser.write(decoder.decode());
    } catch (e) {
        importRunning = false;
        setImportStatus('Could not read database.xml: ' + e.message);
        return;
    }
    const result = parser.finish();
    if (!result.sawTrack) {
        importRunning = false;
        setImportStatus('That file does not look like a LYRX database (no <track> elements found).');
        return;
    }
    setImportStatus('Parsed ' + result.entries.length + ' tracks (' + result.skipped +
        ' skipped). Resolving files...');
    // Build track records, then resolve files in chunks so the UI
    // stays live. Hand-edited tracks keep their edits: an edit
    // wins over the XML on re-import.
    const edited = new Map();
    for (const t of state.library) {
        if (t.edited) edited.set(t.id, t);
    }
    const tracks = [];
    for (const attrs of result.entries) {
        const rec = trackRecordFromXml(attrs);
        const prev = edited.get(rec.id);
        if (prev) {
            rec.artist = prev.artist;
            rec.title = prev.title;
            rec.genre = prev.genre;
            rec.notes = prev.notes;
            rec.edited = true;
        }
        if (rec.ostatus === '1') {
            // KCP streaming track: no local file by definition.
            rec.missing = true;
            rec.pathResolved = 'streaming';
        }
        tracks.push(rec);
    }
    let resolved = 0, missing = 0, streaming = 0;
    const CHUNK = 250;
    for (let i = 0; i < tracks.length; i += CHUNK) {
        const chunk = tracks.slice(i, i + CHUNK);
        for (const rec of chunk) {
            if (rec.ostatus === '1') { streaming++; continue; }
            try {
                await resolver.resolveTrackFiles(rec);
            } catch (e) {
                rec.missing = true;
                rec.pathResolved = 'missing';
            }
            if (rec.missing) missing++; else resolved++;
        }
        setImportStatus('Resolving files... ' + Math.min(i + CHUNK, tracks.length) +
            ' / ' + tracks.length + ' (' + resolved + ' found, ' + missing + ' missing)');
        await new Promise(r => setTimeout(r, 0));
    }
    setImportStatus('Saving ' + tracks.length + ' tracks to the library...');
    try {
        await DB.clearTracks();
        await DB.putTracks(tracks, function (p) {
            setImportStatus('Saving... ' + p.done + ' / ' + p.total);
        });
    } catch (e) {
        importRunning = false;
        setImportStatus('Could not save the library: ' + e.message);
        return;
    }
    state.library = tracks;
    indexLibrary();
    try {
        await DB.setMeta('import', {
            at: new Date().toISOString(),
            total: tracks.length,
            resolved: resolved,
            missing: missing,
            streaming: streaming,
            skipped: result.skipped,
            xmlName: file.name
        });
    } catch (e) {}
    setImportStatus('Imported ' + tracks.length + ' tracks: ' + resolved +
        ' found, ' + missing + ' missing, ' + streaming + ' streaming.' +
        (missing ? ' Missing tracks stay in the library and can be revived by a re-import.' : ''));
    setStatus(tracks.length + ' tracks in the library (' + missing + ' missing).');
    // The library changed: the singer catalog and the server
    // backup are due for a push.
    bumpCatalogVersion();
    state.backupDirty = true;
    await searchLibrary('');
    // Background fallback pass: walk the whole folder once and
    // revive tracks whose files moved (basename match). Runs after
    // the import so the show is usable immediately.
    reviveViaBasenameIndex(tracks.filter(t => t.missing && t.ostatus !== '1'));
    importRunning = false;
}

async function reviveViaBasenameIndex(missingTracks) {
    if (!missingTracks.length || !resolver) return;
    // Keep the import summary: the background pass reports
    // progress while it runs, then restores the summary (with
    // any revival noted) instead of overwriting it.
    const summary = $('importStatus').textContent;
    setImportStatus('Background pass: checking ' + missingTracks.length +
        ' missing tracks against the whole folder (files that moved)...');
    try {
        await resolver.buildBasenameIndex(function (p) {
            if (!p.done) {
                setImportStatus('Background pass: scanned ' + p.files + ' files in ' +
                    p.dirs + ' folders...');
            }
        });
    } catch (e) {
        setImportStatus(summary + ' Background pass could not finish: ' + e.message);
        return;
    }
    let revived = 0;
    for (const rec of missingTracks) {
        const base = (rec.lyrxPath || '').split('/').filter(Boolean).pop() || '';
        if (!base) continue;
        const hit = await resolver.resolveViaBasename(base);
        if (!hit) continue;
        // Re-run the full file resolution now that the file is found.
        try {
            await resolver.resolveTrackFiles(rec);
            if (!rec.missing) {
                revived++;
                try { await DB.putTrack(sanitiseTrack(rec)); } catch (e) {}
            }
        } catch (e) {}
    }
    indexLibrary();
    if (revived) {
        setImportStatus(summary + ' Background pass revived ' + revived + ' moved file' +
            (revived === 1 ? '' : 's') + '.');
        setStatus(state.library.length + ' tracks in the library (' +
            state.library.filter(t => t.missing).length + ' missing).');
        await searchLibrary($('librarySearch').value.trim());
    } else {
        setImportStatus(summary);
    }
}

// Strip in-memory-only fields before IndexedDB writes.
function sanitiseTrack(rec) {
    const out = Object.assign({}, rec);
    delete out._hay;
    return out;
}

// --- playback ---------------------------------------------------------------
// Tracks load from File handles, never from a server. CDG zips are
// unzipped in the browser (JSZip); loose mp3+g pairs resolve the
// sibling .cdg from the same folder; video plays from a blob URL.
// Blob URLs are shared with the singer window (same origin), so
// the second window shows the same graphics/video.
function revokeBlobUrls() {
    for (const url of state.blobUrls) {
        try { URL.revokeObjectURL(url); } catch (e) {}
    }
    state.blobUrls = [];
}

function trackBlobUrl(blob) {
    const url = URL.createObjectURL(blob);
    state.blobUrls.push(url);
    return url;
}

async function fileForTrack(track) {
    if (!resolver || !track._rel) return null;
    const hit = await resolver.resolveSegments(track._rel);
    if (!hit) return null;
    return hit.handle.getFile();
}

async function siblingFile(track, fileName) {
    if (!resolver || !track._rel) return null;
    const parent = await resolver.listDir(track._rel.slice(0, -1));
    if (!parent) return null;
    const entry = parent.get(String(fileName).toLowerCase());
    if (!entry || entry.kind !== 'file') return null;
    return entry.handle.getFile();
}

function stopNode() {
    if (webNode) {
        try { webNode.disconnect(); } catch (e) {}
        webNode = null;
    }
    filter = null;
    soundTouch = null;
}

function startAt(offset) {
    ensureAudio();
    const c = state.current;
    if (!c || !c.audioBuffer) return;
    stopNode();
    soundTouch = new SoundTouch();
    soundTouch.pitchSemitones = state.pitch;
    const source = new WebAudioBufferSource(c.audioBuffer);
    filter = new SimpleFilter(source, soundTouch);
    filter.sourcePosition = Math.floor(offset * c.audioBuffer.sampleRate);
    webNode = getWebAudioNode(audioCtx, filter);
    webNode.connect(gainNode);
    state.position = offset;
    state.playing = true;
    if (c.kind === 'video') {
        if (videoEl.readyState >= 1) videoEl.currentTime = offset;
        videoEl.play().catch(() => {});
    }
    updatePlayButton();
    broadcastState();
}

function pausePlayback() {
    if (!state.playing) return;
    state.position = currentPosition();
    stopNode();
    state.playing = false;
    videoEl.pause();
    updatePlayButton();
    broadcastState();
}

function seekTo(t) {
    const c = state.current;
    if (!c) return;
    t = Math.max(0, Math.min(state.duration || 0, t));
    state.position = t;
    decoder.reset();
    lastCdgPacket = 0;
    if (c.kind === 'cdg' && c.cdgData) {
        const target = Math.floor(t * decoder.packetsPerSecond);
        decoder.processRange(c.cdgData, 0, target);
        lastCdgPacket = target;
        decoder.render(cdgCtx);
    }
    if (state.playing) {
        startAt(t);
    } else if (c.kind === 'video') {
        videoEl.currentTime = t;
    }
    updateProgress();
    updateLyricsDisplay();
    broadcastState();
}

function stopPlayback() {
    pausePlayback();
    state.position = 0;
    decoder.reset();
    lastCdgPacket = 0;
    decoder.render(cdgCtx);
    if (state.current && state.current.kind === 'video') videoEl.currentTime = 0;
    updateProgress();
    updateLyricsDisplay();
    broadcastState();
}

// A zip track whose contents fail the lazy check at playback
// time (no mp3+cdg pair inside, or the zip cannot be opened):
// mark it missing in the library (persisted, so singer requests
// and the catalog stop offering it), tell the host which track
// failed, and move on to the next queue item the way the Next
// button does (queue.next() + load the next item). Returns the
// result of loading the next item, or false when the queue is
// exhausted. `depth` bounds the chain when several bad zips sit
// in a row.
async function skipBadZipTrack(item, track, reason, depth) {
    track.missing = true;
    track.zipUnverified = false;
    try { await DB.putTrack(sanitiseTrack(track)); } catch (e) {}
    bumpCatalogVersion();
    state.backupDirty = true;
    setStatus(reason + ' Marked missing.');
    const nextId = state.queue.nextPlayableId(item.queueId);
    if (!nextId || (depth || 0) >= 50) {
        state.loadingQueueId = null;
        return false;
    }
    const next = state.queue.state.queue.find(q => q.queueId === nextId);
    if (!next) {
        state.loadingQueueId = null;
        return false;
    }
    state.queue.play(nextId);
    saveQueueSession();
    refreshQueue();
    return loadTrack(next, true, (depth || 0) + 1);
}

// Validate a loaded .cdg file (v3.9.14): count its graphics
// packets. A file with none (empty, or not a CDG at all) has no
// lyrics to show; the track still plays its music, but the host
// gets a clear status instead of a silent black screen, and the
// singer display is told (cdgEmpty) so it shows the song title
// instead of a black canvas. Returns true when the file has
// graphics to show.
function checkCdgData(current) {
    const n = window.CdgDecoder.countGraphicsPackets(current.cdgData);
    current.cdgGraphics = n;
    current.cdgEmpty = n === 0;
    if (n === 0) {
        const label = (current.artist ? current.artist + ' - ' : '') + current.title;
        setStatus('No CDG graphics in ' + label + ': the .cdg file is empty or not a CDG file. The music plays without lyrics.');
    }
    return n > 0;
}

async function loadTrack(item, autoplay, depth) {
    // A singer track always wins over filler, but it fades the
    // filler out instead of cutting it off (v3.9.12). A filler
    // track itself never fades another filler out. After a fade
    // the gain is back to full, so cancel any fade that is still
    // running before the new track loads.
    const isFillerItem = String(item.queueId || '').indexOf('filler-') === 0;
    if (!isFillerItem && (state.spotifyFillerPlaying || isFillerCurrent())) {
        await fadeOutFiller();
    }
    if (!isFillerItem) cancelFade();
    state.loadingQueueId = item.queueId;
    const track = state.libraryById.get(item.trackId);
    if (!track || track.missing) {
        state.loadingQueueId = null;
        setStatus(track ? 'That file is missing from the drive. Re-import the folder or pick another song.'
            : 'Track not found in the library.');
        return false;
    }
    const current = {
        item, kind: track.kind, trackId: track.id,
        artist: track.artist, title: track.title,
        singer: item.singer || '',
        audioBuffer: null, cdgData: null,
        videoUrl: null, audioUrl: null, cdgUrl: null,
        useVideoAudio: true, lyrics: null, lyricsText: null
    };
    try {
        if (track.kind === 'cdg') {
            let audioBuf, cdgBuf;
            if (track.source === 'zip') {
                const file = await fileForTrack(track);
                if (!file) throw new Error('File is no longer on the drive.');
                const label = (track.artist ? track.artist + ' - ' : '') + track.title;
                let zip;
                try {
                    zip = await JSZip.loadAsync(file);
                } catch (e) {
                    // Unreadable/corrupt zip: the lazy check fails
                    // here, before any entry is read.
                    state.loadingQueueId = null;
                    return await skipBadZipTrack(item, track,
                        'Could not open the zip for ' + label + ': ' +
                        (e && e.message ? e.message : String(e)), depth);
                }
                let audioEntry = track.audioEntry ? zip.file(track.audioEntry) : null;
                let cdgEntry = track.graphicsEntry ? zip.file(track.graphicsEntry) : null;
                // v3.9.14: the pair must belong to THIS track. The
                // old code took the first mp3+cdg pair in the zip,
                // which plays the wrong song when a zip holds
                // several (the screen shows the right title, the
                // speakers and the lyrics are another song). The
                // zip is already loaded, so matching costs nothing.
                // A pair that matches the track wins, even over
                // stored entries (which the old first-pair rule may
                // have resolved to the wrong song); with no title
                // match, stored entries stand, and an unverified
                // track takes the discovered pair as before.
                const matched = ResolveLib.findZipPairForTrack(Object.keys(zip.files), track);
                if (matched && ResolveLib.zipPairMatchesTrack(matched, track)) {
                    const mAudio = zip.file(matched.audioEntry);
                    const mCdg = zip.file(matched.graphicsEntry);
                    if (mAudio && mCdg) {
                        if (track.audioEntry !== matched.audioEntry || track.graphicsEntry !== matched.graphicsEntry) {
                            track.audioEntry = matched.audioEntry;
                            track.graphicsEntry = matched.graphicsEntry;
                            track.zipUnverified = false;
                            try { await DB.putTrack(sanitiseTrack(track)); } catch (e) {}
                        }
                        audioEntry = mAudio;
                        cdgEntry = mCdg;
                    }
                } else if ((!audioEntry || !cdgEntry) && matched) {
                    // Unverified at import (v3.9.10): discover the
                    // pair from the zip listing now.
                    track.audioEntry = matched.audioEntry;
                    track.graphicsEntry = matched.graphicsEntry;
                    track.zipUnverified = false;
                    try { await DB.putTrack(sanitiseTrack(track)); } catch (e) {}
                    audioEntry = zip.file(matched.audioEntry);
                    cdgEntry = zip.file(matched.graphicsEntry);
                }
                if (!audioEntry || !cdgEntry) {
                    // No mp3+cdg pair in this zip (or the stored
                    // entries are gone): the track cannot play.
                    state.loadingQueueId = null;
                    return await skipBadZipTrack(item, track,
                        'That zip has no mp3+cdg pair inside: ' + label + '.', depth);
                }
                current.audioUrl = trackBlobUrl(await audioEntry.async('blob'));
                current.cdgUrl = trackBlobUrl(await cdgEntry.async('blob'));
                audioBuf = await audioEntry.async('arraybuffer');
                cdgBuf = await cdgEntry.async('arraybuffer');
            } else {
                const file = await fileForTrack(track);
                if (!file) throw new Error('File is no longer on the drive.');
                const cdgFile = await siblingFile(track, track.graphicsPath);
                if (!cdgFile) throw new Error('The .cdg file next to the mp3 is missing.');
                current.audioUrl = trackBlobUrl(file);
                current.cdgUrl = trackBlobUrl(cdgFile);
                audioBuf = await file.arrayBuffer();
                cdgBuf = await cdgFile.arrayBuffer();
            }
            ensureAudio();
            current.audioBuffer = await audioCtx.decodeAudioData(audioBuf);
            current.cdgData = new Uint8Array(cdgBuf);
        } else if (track.kind === 'audio') {
            const file = await fileForTrack(track);
            if (!file) throw new Error('File is no longer on the drive.');
            current.audioUrl = trackBlobUrl(file);
            const audioBuf = await file.arrayBuffer();
            ensureAudio();
            current.audioBuffer = await audioCtx.decodeAudioData(audioBuf);
            // Synced lyrics: a sidecar .lrc with the same name.
            try {
                const lrcName = track.path.replace(/\.[^.]+$/, '.lrc');
                const lrcFile = await siblingFile(track, lrcName);
                if (lrcFile) {
                    current.lyricsText = await lrcFile.text();
                    current.lyrics = window.Lrc.parseLrc(current.lyricsText);
                }
            } catch (e) {}
        } else {
            // Video: blob URL for the element. Try to decode the
            // audio too, so pitch still works; when the audio
            // cannot be decoded, the video plays on its own.
            const file = await fileForTrack(track);
            if (!file) throw new Error('File is no longer on the drive.');
            current.videoUrl = trackBlobUrl(file);
            videoEl.src = current.videoUrl;
            const videoBuf = await file.arrayBuffer();
            ensureAudio();
            try {
                current.audioBuffer = await audioCtx.decodeAudioData(videoBuf);
            } catch (e) {
                current.audioBuffer = null;
                current.useVideoAudio = false;
            }
        }
    } catch (e) {
        state.loadingQueueId = null;
        setStatus('Could not load track: ' + e.message);
        return false;
    }
    // A singer request can carry its own pitch: apply it for this
    // song. A song without one keeps the current global pitch.
    if (typeof item.pitch === 'number') applyPitch(item.pitch);
    // v3.9.14: a .cdg file with no graphics packets has no lyrics
    // to show. Say so (and tell the singer display via cdgEmpty)
    // instead of playing the music against a silent black screen.
    if (current.kind === 'cdg' && current.cdgData) checkCdgData(current);
    return finishLoad(current, autoplay);
}

// Load loose files dropped or picked directly (no library entry).
async function loadManualFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return false;
    const byLower = new Map(files.map(f => [f.name.toLowerCase(), f]));
    const findByExt = ext => files.find(f => f.name.toLowerCase().endsWith(ext));
    let local = null;
    const zip = findByExt('.zip');
    const mp3 = findByExt('.mp3');
    const video = files.find(f => Files.isVideoExt(Files.extOf(f.name)));
    const audio = files.find(f => Files.isAudioExt(Files.extOf(f.name)));
    const lrc = findByExt('.lrc');
    if (zip) {
        const z = await JSZip.loadAsync(zip);
        const names = Object.keys(z.files);
        const lower = names.map(n => n.toLowerCase());
        for (let i = 0; i < names.length; i++) {
            if (!lower[i].endsWith('.mp3')) continue;
            const stem = names[i].replace(/\.mp3$/i, '');
            const cdgIdx = lower.indexOf(stem.toLowerCase() + '.cdg');
            if (cdgIdx < 0) continue;
            local = {
                kind: 'cdg', artist: '', title: zip.name.replace(/\.zip$/i, ''),
                singer: $('singerInput').value.trim(),
                audioUrl: null, cdgUrl: null, videoUrl: null, lyricsText: null,
                _zip: z, _audioEntry: names[i], _graphicsEntry: names[cdgIdx]
            };
            break;
        }
        if (!local) { setStatus('That zip has no mp3+cdg pair inside.'); return false; }
    } else if (mp3) {
        const stem = mp3.name.replace(/\.mp3$/i, '').toLowerCase() + '.cdg';
        const cdg = byLower.get(stem);
        if (!cdg) { setStatus('That mp3 has no matching .cdg file. Pick both together.'); return false; }
        local = {
            kind: 'cdg', artist: '', title: mp3.name.replace(/\.mp3$/i, ''),
            singer: $('singerInput').value.trim(),
            audioUrl: trackBlobUrl(mp3), cdgUrl: trackBlobUrl(cdg), videoUrl: null, lyricsText: null,
            _audioFile: mp3, _cdgFile: cdg
        };
    } else if (video) {
        local = {
            kind: 'video', artist: '', title: video.name,
            singer: $('singerInput').value.trim(),
            audioUrl: null, cdgUrl: null, videoUrl: trackBlobUrl(video), lyricsText: null,
            _videoFile: video
        };
    } else if (audio) {
        local = {
            kind: 'audio', artist: '', title: audio.name,
            singer: $('singerInput').value.trim(),
            audioUrl: trackBlobUrl(audio), cdgUrl: null, videoUrl: null, lyricsText: null,
            _audioFile: audio
        };
    } else {
        setStatus('Pick an mp3 plus its cdg, a zip with both, a video file, or a plain audio file.');
        return false;
    }
    if (lrc) {
        try { local.lyricsText = await lrc.text(); } catch (e) {}
    }
    const current = {
        item: null, kind: local.kind, trackId: null,
        artist: local.artist, title: local.title,
        singer: local.singer || '',
        audioBuffer: null, cdgData: null,
        videoUrl: local.videoUrl || null,
        audioUrl: local.audioUrl || null,
        cdgUrl: local.cdgUrl || null,
        useVideoAudio: true, lyrics: null, lyricsText: local.lyricsText || null
    };
    try {
        if (local.kind === 'cdg') {
            let audioBuf, cdgBuf;
            if (local._zip) {
                audioBuf = await local._zip.file(local._audioEntry).async('arraybuffer');
                cdgBuf = await local._zip.file(local._graphicsEntry).async('arraybuffer');
                current.audioUrl = trackBlobUrl(await local._zip.file(local._audioEntry).async('blob'));
                current.cdgUrl = trackBlobUrl(await local._zip.file(local._graphicsEntry).async('blob'));
            } else {
                audioBuf = await local._audioFile.arrayBuffer();
                cdgBuf = await local._cdgFile.arrayBuffer();
            }
            ensureAudio();
            current.audioBuffer = await audioCtx.decodeAudioData(audioBuf);
            current.cdgData = new Uint8Array(cdgBuf);
        } else if (local.kind === 'audio') {
            const audioBuf = await local._audioFile.arrayBuffer();
            ensureAudio();
            current.audioBuffer = await audioCtx.decodeAudioData(audioBuf);
            if (local.lyricsText) current.lyrics = window.Lrc.parseLrc(local.lyricsText);
        } else {
            videoEl.src = local.videoUrl;
            const videoBuf = await local._videoFile.arrayBuffer();
            ensureAudio();
            try {
                current.audioBuffer = await audioCtx.decodeAudioData(videoBuf);
            } catch (e) {
                current.audioBuffer = null;
                current.useVideoAudio = false;
            }
        }
    } catch (e) {
        setStatus('Could not load file: ' + e.message);
        return false;
    }
    if (current.kind === 'cdg' && current.cdgData) checkCdgData(current);
    return finishLoad(current, true);
}

function finishLoad(current, autoplay) {
    state.loadingQueueId = null;
    stopNode();
    videoEl.pause();
    revokeBlobUrlsKeepCurrent(current);
    if (current.kind !== 'video') {
        videoEl.removeAttribute('src');
        videoEl.load();
    }
    state.current = current;
    state.position = 0;
    state.playing = false;
    state.duration = current.audioBuffer
        ? current.audioBuffer.duration
        : (current.kind === 'video' ? (videoEl.duration || 0) : 0);
    decoder.reset();
    lastCdgPacket = 0;
    decoder.render(cdgCtx);
    if (current.kind === 'video') {
        cdgCanvas.style.display = 'none';
        videoEl.style.display = 'block';
        $('lyricsBox').style.display = 'none';
        videoEl.muted = !!current.audioBuffer;
    } else if (current.kind === 'audio') {
        videoEl.style.display = 'none';
        cdgCanvas.style.display = 'none';
        updateLyricsDisplay();
    } else {
        videoEl.style.display = 'none';
        cdgCanvas.style.display = 'block';
        $('lyricsBox').style.display = 'none';
    }
    $('nowLine').innerHTML = '';
    const singerSpan = document.createElement('span');
    singerSpan.className = 'singer';
    singerSpan.textContent = current.singer ? current.singer + ' - ' : '';
    $('nowLine').appendChild(singerSpan);
    $('nowLine').appendChild(document.createTextNode(
        (current.artist ? current.artist + ' - ' : '') + current.title));
    $('nextLine').textContent = nextSingerName() ? 'Next up: ' + nextSingerName() : '';
    $('nextSingersLine').textContent = nextSingers(3).map(q =>
        (q.singer || 'Next singer') + ' - ' + (q.artist ? q.artist + ' - ' : '') + q.title
    ).join('  |  ');
    $('progress').max = state.duration || 0;
    $('progress').value = 0;
    updateProgress();
    updateLyricsDisplay();
    updatePlayButton();
    broadcastSong();
    broadcastState();
    broadcastQueue();
    if (autoplay) {
        if (current.audioBuffer) {
            startAt(0);
        } else if (current.kind === 'video') {
            videoEl.muted = false;
            videoEl.currentTime = 0;
            videoEl.play().catch(() => {});
            state.playing = true;
            state.duration = videoEl.duration || 0;
            updatePlayButton();
        }
    }
    return true;
}

// Revoke every blob URL except the ones the new current track
// uses (they are still needed by the singer window).
function revokeBlobUrlsKeepCurrent(current) {
    const keep = new Set([current.audioUrl, current.cdgUrl, current.videoUrl].filter(Boolean));
    for (const url of state.blobUrls) {
        if (!keep.has(url)) {
            try { URL.revokeObjectURL(url); } catch (e) {}
        }
    }
    state.blobUrls = Array.from(keep);
}

function updateLyricsDisplay() {
    const box = $('lyricsBox');
    const c = state.current;
    if (!c || c.kind !== 'audio' || !c.lyrics || !c.lyrics.length) {
        box.style.display = 'none';
        return;
    }
    box.style.display = 'block';
    const at = window.Lrc.lineAt(c.lyrics, currentPosition());
    box.innerHTML = '';
    const mk = (text, cls) => {
        const div = document.createElement('div');
        div.className = cls;
        div.textContent = text;
        return div;
    };
    if (at.index > 0) box.appendChild(mk(c.lyrics[at.index - 1].text, 'lrc-prev'));
    if (at.line) box.appendChild(mk(at.line.text, 'lrc-now'));
    else box.appendChild(mk('...', 'lrc-now'));
    if (at.next) box.appendChild(mk(at.next.text, 'lrc-next'));
}

function tick() {
    const c = state.current;
    if (c) {
        const pos = currentPosition();
        if (state.playing) {
            if (c.kind === 'cdg' && c.cdgData) {
                const target = Math.floor(pos * decoder.packetsPerSecond);
                if (target > lastCdgPacket) {
                    decoder.processRange(c.cdgData, lastCdgPacket, target);
                    lastCdgPacket = target;
                    decoder.render(cdgCtx);
                }
            }
            if (c.kind === 'video' && c.audioBuffer) {
                if (videoEl.paused) videoEl.play().catch(() => {});
                if (Math.abs(videoEl.currentTime - pos) > 0.3) videoEl.currentTime = pos;
            }
            if (c.kind === 'audio' && c.lyrics) updateLyricsDisplay();
            if (c.audioBuffer && pos >= c.audioBuffer.duration - 0.15) {
                onTrackEnded();
            } else if (!c.audioBuffer && c.kind === 'video' && videoEl.duration && videoEl.currentTime >= videoEl.duration - 0.15) {
                onTrackEnded();
            }
        }
        if (!state.seeking) {
            $('progress').value = pos;
            $('timeLabel').textContent = fmtTime(pos) + ' / ' + fmtTime(state.duration);
        }
    }
    requestAnimationFrame(tick);
}

async function onTrackEnded() {
    if (!state.current) return;
    const finished = state.current;
    stopPlayback();
    // A filler track ended: it was never in the queue, so it must
    // not reach markSung.
    if (finished.item && String(finished.item.queueId || '').indexOf('filler-') === 0) {
        state.current = null;
        $('nowLine').textContent = 'Nothing playing';
        $('nextLine').textContent = '';
        $('nextSingersLine').textContent = '';
        $('lyricsBox').style.display = 'none';
        broadcastQueue();
        // Auto music (v3.9.12): the filler keeps filling the gap
        // until the host starts the next singer, even when singers
        // are waiting. Without auto music, a waiting singer takes
        // the stage when the filler track ends, as before; the
        // filler does not start another track on its own.
        if (state.filler && autoMusicOn()) {
            await startFillerTrack();
            return;
        }
        const waiting = state.queue.state.queue.some(x => !x.paused);
        if (waiting) {
            await loadNowPlaying(true);
            return;
        }
        return;
    }
    if (finished.item && finished.item.queueId) {
        const res = state.queue.markSung(finished.item.queueId);
        saveQueueSession();
        refreshQueue();
        // Auto music (v3.9.12): when it is on and filler mode is
        // on, the filler fills the gap after every song, even when
        // singers are waiting. The next singer starts when the
        // host starts it. When auto music is off, or filler mode
        // is off, the next singer takes the stage at once, as
        // before. If the filler cannot start (no folder picked,
        // Spotify not linked), the next singer takes the stage
        // instead of dead air.
        if (state.filler && autoMusicOn()) {
            state.current = null;
            const started = await startFillerTrack();
            if (started) {
                broadcastQueue();
                return;
            }
        }
        if (res && res.nowPlaying) {
            const next = state.queue.state.queue.find(q => q.queueId === res.nowPlaying);
            if (next) {
                // loadTrack returns false when the next item cannot
                // be loaded (file missing, corrupt zip): fall through
                // to the idle state instead of leaving the finished
                // track as the stale current track.
                const ok = await loadTrack(next, true);
                if (ok) return;
            }
        }
        state.current = null;
        $('nowLine').textContent = 'Nothing playing';
        $('nextLine').textContent = '';
        $('nextSingersLine').textContent = '';
        $('lyricsBox').style.display = 'none';
        broadcastState();
        broadcastQueue();
        // No automatic filler when auto music is off: the host
        // starts it by hand.
    } else {
        state.current = null;
        $('nowLine').textContent = 'Nothing playing';
        $('nextLine').textContent = '';
        $('nextSingersLine').textContent = '';
        $('lyricsBox').style.display = 'none';
        broadcastQueue();
    }
}

// --- queue UI ---------------------------------------------------------------
function saveQueueSession() {
    try {
        sessionStorage.setItem(SESSION_QUEUE_KEY, JSON.stringify(state.queue.serialize()));
    } catch (e) {}
}

function restoreQueueSession() {
    try {
        const raw = sessionStorage.getItem(SESSION_QUEUE_KEY);
        if (!raw) return false;
        return state.queue.restore(JSON.parse(raw));
    } catch (e) {
        return false;
    }
}

function refreshQueue() {
    renderQueue();
    broadcastQueue();
}

function renderQueue() {
    const list = $('queueList');
    const q = state.queue.state;
    list.innerHTML = '';
    let lastRotation = null;
    q.queue.forEach((item, idx) => {
        const rot = item.rotation || 1;
        if (rot !== lastRotation) {
            const div = document.createElement('li');
            div.className = 'divider';
            if (rot === q.currentRotation) div.textContent = 'Rotation ' + rot + ' (current)';
            else if (rot === q.currentRotation + 1) div.textContent = 'Next Rotation';
            else div.textContent = 'Rotation ' + rot;
            list.appendChild(div);
            lastRotation = rot;
        }
        const li = document.createElement('li');
        if (item.queueId === q.nowPlaying) li.className = 'playing';
        if (item.paused) li.className += ' paused';
        const num = document.createElement('span');
        num.textContent = (idx + 1) + '.';
        const singer = document.createElement('span');
        singer.className = 'singer';
        singer.textContent = item.singer ? item.singer : '';
        const title = document.createElement('span');
        title.className = 'title';
        title.textContent = (item.artist ? item.artist + ' - ' : '') + item.title;
        const badge = document.createElement('span');
        badge.className = 'badge' + (item.kind === 'video' ? ' video' : (item.kind === 'audio' ? ' audio' : ''));
        badge.textContent = item.kind === 'video' ? 'VIDEO' : (item.kind === 'audio' ? 'AUDIO' : 'CDG');
        li.appendChild(num);
        if (item.singer) li.appendChild(singer);
        li.appendChild(title);
        li.appendChild(badge);
        const mkBtn = (label, fn) => {
            const b = document.createElement('button');
            b.type = 'button';
            b.textContent = label;
            b.addEventListener('click', fn);
            return b;
        };
        li.appendChild(mkBtn('Play', async () => {
            state.queue.play(item.queueId);
            saveQueueSession();
            refreshQueue();
            await loadTrack(item, true);
        }));
        li.appendChild(mkBtn(item.paused ? 'Resume' : 'Pause', () => {
            state.queue.setPaused(item.queueId);
            saveQueueSession();
            refreshQueue();
        }));
        // v3.9.11: swap the karaoke file of a queued song (the
        // wrong version was picked). The dialog lists the other
        // versions of the same song; the singer, pitch, rotation
        // and position are kept.
        li.appendChild(mkBtn('Change file', () => {
            openVersionDialog({ mode: 'change-file', queueId: item.queueId, singer: item.singer, artist: item.artist, title: item.title, currentTrackId: item.trackId });
        }));
        li.appendChild(mkBtn('Up', () => {
            state.queue.move(item.queueId, 'up');
            saveQueueSession();
            refreshQueue();
        }));
        li.appendChild(mkBtn('Down', () => {
            state.queue.move(item.queueId, 'down');
            saveQueueSession();
            refreshQueue();
        }));
        li.appendChild(mkBtn('Remove', () => {
            const wasPlaying = state.queue.state.nowPlaying === item.queueId;
            state.queue.remove(item.queueId);
            saveQueueSession();
            refreshQueue();
            if (wasPlaying) {
                stopPlayback();
                state.current = null;
                $('nowLine').textContent = 'Nothing playing';
            }
        }));
        list.appendChild(li);
    });
    if (!q.queue.length) {
        const li = document.createElement('li');
        li.textContent = 'Queue is empty. Add songs from the library.';
        list.appendChild(li);
    }
    const hasNext = q.queue.some(item => (item.rotation || 1) > q.currentRotation);
    const inCurrent = q.queue.filter(item => (item.rotation || 1) === q.currentRotation).length;
    $('startNextBtn').style.display = q.queue.length ? '' : 'none';
    $('addRotationBtn').style.display = (!hasNext && inCurrent >= 2) ? '' : 'none';
}

// --- library UI ---------------------------------------------------------------
let searchTimer = null;
async function searchLibrary(q) {
    const query = (q === undefined) ? $('librarySearch').value.trim() : q;
    // v3.9.12: audio-only files are not karaoke tracks, so they
    // never appear in the library browser or search. The filter
    // is here (not at import), so it applies to the existing
    // library at once with no re-import. Playback of an audio
    // track that is already queued is unchanged.
    const visible = state.library.filter(t => t.kind !== 'audio');
    const results = Search.searchTracks(visible, query, 100);
    const total = Search.searchTracks(visible, query, Infinity).length;
    const list = $('libraryList');
    list.innerHTML = '';
    for (const track of results) {
        const li = document.createElement('li');
        if (track.missing) li.className = 'missing';
        const title = document.createElement('span');
        title.className = 'title';
        title.textContent = (track.artist ? track.artist + ' - ' : '') + track.title +
            (track.missing ? ' (missing from disk)' : '');
        const badge = document.createElement('span');
        badge.className = 'badge' + (track.kind === 'video' ? ' video' : (track.kind === 'audio' ? ' audio' : ''));
        badge.textContent = track.kind === 'video' ? 'VIDEO' : (track.kind === 'audio' ? 'AUDIO' : 'CDG');
        const edit = document.createElement('button');
        edit.type = 'button';
        edit.textContent = 'Edit';
        edit.addEventListener('click', () => openEdit(track));
        const add = document.createElement('button');
        add.type = 'button';
        add.textContent = 'Add';
        add.disabled = !!track.missing;
        add.addEventListener('click', () => {
            state.queue.add(track, $('singerInput').value.trim());
            saveQueueSession();
            refreshQueue();
        });
        li.appendChild(title);
        li.appendChild(badge);
        li.appendChild(edit);
        li.appendChild(add);
        list.appendChild(li);
    }
    $('libraryCount').textContent = total + ' tracks match' +
        (total > 100 ? ' (showing first 100)' : '');
}

function openEdit(track) {
    editingTrackId = track.id;
    $('editArtist').value = track.artist || '';
    $('editTitle').value = track.title || '';
    $('editGenre').value = track.genre || '';
    $('editNotes').value = track.notes || '';
    $('editPanel').style.display = 'block';
    $('editPanel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

async function saveEdit() {
    if (!editingTrackId) return;
    const track = state.libraryById.get(editingTrackId);
    if (!track) return;
    track.artist = $('editArtist').value;
    track.title = $('editTitle').value;
    track.genre = $('editGenre').value;
    track.notes = $('editNotes').value;
    track.edited = true;
    track._hay = Search.haystack(track);
    try { await DB.putTrack(sanitiseTrack(track)); } catch (e) {
        setStatus('Could not save the edit.');
        return;
    }
    setStatus('Saved. Edits survive re-imports; use "Sync changes to LYRX XML" below to write them back to the database.');
    $('editPanel').style.display = 'none';
    editingTrackId = null;
    await searchLibrary($('librarySearch').value.trim());
    // The edit changes the catalog singers see, so it is pushed
    // to the server on the next sync round, and the library backup
    // is marked dirty.
    bumpCatalogVersion();
    state.backupDirty = true;
}

// --- show link (v3.9): the request server ---------------------------------
// The player talks to the request server with the host's admin
// token, so singer requests reach this tab and the dashboard can
// drive it. The token comes from the admin dashboard when the
// player is opened from there (BroadcastChannel handoff), or
// from the login form below when it is opened on its own. The
// first sync for a venue turns the browser player on for it.

function setLinkStatus(text) {
    const el = $('linkStatus');
    if (el) el.textContent = text || '';
}

function showServerLogin(show) {
    const panel = $('serverLogin');
    if (panel) panel.style.display = show ? '' : 'none';
    const btn = $('serverLoginBtn');
    if (btn) btn.style.display = show ? '' : 'none';
}

function bumpCatalogVersion() {
    state.catalogVersion += 1;
    state.catalogCache = null;
    DB.setMeta('catalogVersion', state.catalogVersion).catch(() => {});
}

// --- Singer songbook (v3.9.15) ---------------------------------------------
// Bruce's curated songbook CSV is what singers search, instead of
// the full library. The songbook lives in IndexedDB ('songbook'
// store, lib/db.js) and is global like the library, not per venue.
// Uploading or clearing it bumps the catalog version, so the next
// poll pushes the songbook (or the library-derived catalog again)
// to the server as this venue's catalog. The songbook is never a
// backup: it is Bruce's file, re-uploaded when it changes.
function updateSongbookStatus() {
    const el = $('songbookStatus');
    const clearBtn = $('clearSongbookBtn');
    if (!el) return;
    if (state.songbook && state.songbook.length) {
        const meta = state.songbookMeta || {};
        const when = meta.uploadedAt ? new Date(meta.uploadedAt).toLocaleString() : '';
        el.textContent = 'Singers search the songbook: ' + state.songbook.length.toLocaleString() + ' songs' +
            (meta.fileName ? ' from ' + meta.fileName : '') + (when ? ' (uploaded ' + when + ')' : '') + '.';
        if (clearBtn) clearBtn.style.display = '';
    } else {
        el.textContent = 'No songbook uploaded. Singers search the full library.';
        if (clearBtn) clearBtn.style.display = 'none';
    }
}
function setSongbookStatus(text) {
    const el = $('songbookStatus');
    if (el) el.textContent = text;
}
async function loadSongbookFromDb() {
    try {
        const rows = await DB.getAllSongbook();
        state.songbook = Array.isArray(rows) ? rows : [];
        state.songbookMeta = await DB.getMeta('songbookMeta');
    } catch (e) {
        state.songbook = [];
        state.songbookMeta = null;
    }
    updateSongbookStatus();
}
async function pickSongbookFile() {
    if (typeof window.showOpenFilePicker !== 'function') {
        setSongbookStatus('This browser cannot pick a file. Use Chrome.');
        return null;
    }
    try {
        const handles = await window.showOpenFilePicker({
            types: [{ description: 'Songbook CSV', accept: { 'text/csv': ['.csv'] } }],
            multiple: false
        });
        if (handles && handles.length) return await handles[0].getFile();
    } catch (e) {
        if (e && e.name !== 'AbortError') setSongbookStatus('Could not pick the songbook file: ' + e.message);
    }
    return null;
}
async function uploadSongbookFile(file) {
    if (!file) return false;
    setSongbookStatus('Reading ' + (file.name || 'songbook.csv') + '...');
    let text;
    try {
        text = await file.text();
    } catch (e) {
        setSongbookStatus('Could not read ' + (file.name || 'the songbook file') + '.');
        return false;
    }
    setSongbookStatus('Parsing the songbook...');
    let parsed;
    try {
        parsed = await KaraokeSongbook.parseSongbookCsv(text, (p) => {
            setSongbookStatus('Parsing the songbook... ' + p.songs.toLocaleString() + ' songs so far.');
        });
    } catch (e) {
        setSongbookStatus('Could not parse the songbook: ' + (e && e.message ? e.message : String(e)));
        return false;
    }
    if (!parsed.songs.length) {
        setSongbookStatus('No songs found in ' + (file.name || 'the file') + '. It should be a CSV with an Artist,Title header.');
        return false;
    }
    setSongbookStatus('Saving ' + parsed.songs.length.toLocaleString() + ' songs...');
    try {
        await DB.clearSongbook();
        await DB.putSongbook(parsed.songs, (p) => {
            setSongbookStatus('Saving the songbook... ' + p.done.toLocaleString() + ' of ' + p.total.toLocaleString() + '.');
        });
        const meta = { count: parsed.songs.length, fileName: file.name || '', uploadedAt: new Date().toISOString(), skipped: parsed.skipped || 0 };
        await DB.setMeta('songbookMeta', meta);
        state.songbook = parsed.songs;
        state.songbookMeta = meta;
        bumpCatalogVersion();
        catalogForcePush = true;
        updateSongbookStatus();
        setStatus('Singer songbook ready: ' + parsed.songs.length.toLocaleString() + ' songs. Singers search the songbook now.');
        return true;
    } catch (e) {
        setSongbookStatus('Could not save the songbook: ' + (e && e.message ? e.message : String(e)));
        return false;
    }
}
async function clearSongbook() {
    if (!state.songbook.length && !state.songbookMeta) return false;
    if (!confirm('Clear the singer songbook? Singers will search the full library again.')) return false;
    try {
        await DB.clearSongbook();
        await DB.setMeta('songbookMeta', null);
    } catch (e) {}
    state.songbook = [];
    state.songbookMeta = null;
    bumpCatalogVersion();
    catalogForcePush = true;
    updateSongbookStatus();
    setStatus('Singer songbook cleared. Singers search the full library again.');
    return true;
}

function syncBody() {
    const q = state.queue.state;
    return {
        queue: q.queue.map(item => ({
            queueId: item.queueId, trackId: item.trackId, artist: item.artist,
            title: item.title, singer: item.singer, kind: item.kind,
            rotation: item.rotation, paused: !!item.paused
        })),
        nowPlaying: q.nowPlaying,
        pitch: state.pitch,
        currentRotation: q.currentRotation,
        // v3.9.11: the sung entries carry the file they were sung
        // from (the library track's LYRX path), so the server can
        // record it in singer history for the remembered pick.
        sung: q.sung.slice(0, 100).map(item => {
            const track = item.trackId ? state.libraryById.get(String(item.trackId)) : null;
            return Object.assign({}, item, { filePath: track ? (track.lyrxPath || '') : '' });
        }),
        fillerOn: state.filler,
        // v3.9.12: the dashboard filler controls read these on
        // every poll, so they always show the player's current
        // filler state (source, auto toggle, status, folder,
        // Spotify link and playlists).
        fillerSource: (state.settings && state.settings.fillerSource) || 'local',
        autoMusic: autoMusicOn(),
        fillerStatus: state.fillerStatus || '',
        fillerFolderName: (state.settings && state.settings.fillerFolderName) || '',
        spotifyLinked: !!state.spotifyTokens,
        spotifyPlaylistId: (state.settings && state.settings.spotifyPlaylistId) || '',
        spotifyPlaylists: state.spotifyPlaylists || []
    };
}

// The catalog singers search is the library minus the tracks
// that cannot play (missing from disk, KCP streaming). Built
// once per catalog version and cached.
let catalogCache = null;
let catalogCacheVersion = -1;
let lastCatalogAttemptAt = 0;
let catalogForcePush = false; // a songbook upload/clear pushes at once, not after the 60 s throttle
function catalogForPush() {
    if (state.catalogVersion <= state.catalogSyncedVersion) return null;
    if (!catalogForcePush && Date.now() - lastCatalogAttemptAt < 60000) return null;
    catalogForcePush = false;
    if (!catalogCache || catalogCacheVersion !== state.catalogVersion) {
        // v3.9.15: a songbook is set, so singers search the curated
        // songbook, not the full library. Songbook entries carry no
        // library trackId and no genre/key; their synthetic 'sb:'
        // id rides along so the request can be matched back here by
        // artist+title (see findVersions).
        if (state.songbook && state.songbook.length) {
            catalogCache = state.songbook.map(s => ({ trackId: s.id, artist: s.artist, title: s.title, key: '', genre: '' }));
        } else {
            // v3.9.12: audio-only files are not karaoke tracks, so
            // they are left out of the singer catalog/songbook and
            // singers cannot request them. The filter is here, so it
            // applies to the existing library at once (the catalog
            // version is bumped once on upgrade, see init, so the
            // filtered catalog is re-pushed with no re-import).
            catalogCache = state.library
                .filter(t => !t.missing && t.ostatus !== '1' && t.kind !== 'audio')
                .map(t => ({ trackId: t.id, artist: t.artist, title: t.title, key: t.lyrxPitchKey || '', genre: t.genre || '' }));
        }
        catalogCacheVersion = state.catalogVersion;
    }
    lastCatalogAttemptAt = Date.now();
    return { catalog: catalogCache, version: state.catalogVersion };
}

// The library backup is the full library (metadata only, no
// files). Built once per backup version and cached; pushed at
// most once a minute, or immediately from the "Back up now"
// button.
let backupCache = null;
let backupCacheVersion = -1;
let backupForce = false;
function backupForPush() {
    if (!state.backupDirty) return null;
    if (!backupForce && Date.now() - state.lastBackupPushAt < 60000) return null;
    backupForce = false;
    if (!backupCache || backupCacheVersion !== state.backupVersion) {
        backupCache = state.library.map(t => {
            const rec = Object.assign({}, t);
            delete rec._hay;
            return rec;
        });
        backupCacheVersion = state.backupVersion;
    }
    state.lastBackupPushAt = Date.now();
    return { library: backupCache, version: state.backupVersion };
}

async function backupNow() {
    if (!state.link) { setStatus('Link the player to the show first.'); return; }
    backupForce = true;
    state.backupDirty = true;
    setBackupStatus('Backing up the library to the server...');
    const res = await state.link.pushBackupNow();
    if (res.ok && !res.skipped) setBackupStatus('Library backup saved to the server.');
    else if (res.ok && res.skipped && res.inFlight) setBackupStatus('A backup is already running.');
    else if (!res.ok) setBackupStatus('Backup failed: ' + (res.error || 'server error'));
}

function setBackupStatus(text) {
    const el = $('backupStatus');
    if (el) el.textContent = text || '';
}

// v3.9.16: the library backup is a big chunked upload, so the
// backup status area shows a progress bar and "chunk X of Y"
// while a push is running. The bar is hidden until the first
// push (total 0) and reaches full when the last chunk lands;
// onBackupPushed then flips the text to "saved".
function setBackupProgress(done, total) {
    const bar = $('backupProgress');
    if (bar) {
        if (total > 0) {
            bar.max = total;
            bar.value = done;
            bar.style.display = '';
        } else {
            bar.value = 0;
            bar.style.display = 'none';
        }
    }
    if (total > 0 && done < total) setBackupStatus('Backing up... chunk ' + done + ' of ' + total + '.');
}

// Apply one host command from the server queue. Every command id
// is acked, even when applying it was a no-op, so commands never
// pile up in the pending list.
async function applyServerCommand(cmd) {
    try {
        if (cmd.type === 'next') {
            state.queue.next();
            saveQueueSession();
            refreshQueue();
            const item = state.queue.state.queue.find(q => q.queueId === state.queue.state.nowPlaying);
            if (item) await loadTrack(item, true);
        } else if (cmd.type === 'pause') {
            pausePlayback();
        } else if (cmd.type === 'resume') {
            await resumePlayback();
        } else if (cmd.type === 'set-pitch') {
            setPitch(cmd.semitones || 0);
        } else if (cmd.type === 'accept-request') {
            await handleAcceptRequest(cmd);
        } else if (cmd.type === 'rotation-next') {
            state.queue.rotationNext();
            saveQueueSession();
            refreshQueue();
        } else if (cmd.type === 'rotation-add') {
            state.queue.rotationAdd();
            saveQueueSession();
            refreshQueue();
        } else if (cmd.type === 'pause-singer') {
            state.queue.setPaused(cmd.queueId, !!cmd.paused);
            saveQueueSession();
            refreshQueue();
        } else if (cmd.type === 'ticker') {
            if (cmd.enabled !== undefined) await saveSetting('tickerEnabled', !!cmd.enabled);
            if (cmd.text !== undefined) await saveSetting('tickerText', cmd.text);
            if (cmd.includeNext !== undefined) await saveSetting('tickerIncludeNext', !!cmd.includeNext);
            if (cmd.count !== undefined) await saveSetting('tickerCount', cmd.count);
            if (cmd.format !== undefined) await saveSetting('tickerFormat', cmd.format);
            applySettingsToUI();
        } else if (cmd.type === 'filler') {
            await setFiller(!!cmd.on);
        } else if (cmd.type === 'filler-source') {
            // Dashboard filler source selector (v3.9.12). The
            // value is validated server-side; if the filler is
            // playing, it fades out and restarts on the new
            // source. Otherwise the setting just takes effect
            // the next time the filler starts.
            if (cmd.source === 'local' || cmd.source === 'spotify') {
                await saveSetting('fillerSource', cmd.source);
                applySettingsToUI();
                if (state.filler) {
                    await fadeOutFiller();
                    await startFillerTrack();
                }
            }
        } else if (cmd.type === 'filler-auto') {
            // Dashboard auto music toggle (v3.9.12). Turning it
            // on while the filler is on and no singer is singing
            // fills the gap at once.
            await saveSetting('autoMusic', !!cmd.on);
            applySettingsToUI();
            if (cmd.on && state.filler && !state.current && !state.spotifyFillerPlaying) {
                await startFillerTrack();
            }
        } else if (cmd.type === 'spotify-playlist') {
            // Dashboard Spotify playlist picker (v3.9.12). If the
            // filler is playing from Spotify, it fades out and
            // restarts on the new playlist.
            await saveSetting('spotifyPlaylistId', cmd.playlistId || '');
            applySettingsToUI();
            if (state.filler && state.settings && state.settings.fillerSource === 'spotify') {
                await fadeOutFiller();
                await startFillerTrack();
            }
        }
    } catch (e) {
        setStatus('Could not apply a dashboard command: ' + (e && e.message ? e.message : e));
    }
}

async function applyServerCommands(commands) {
    const acked = [];
    for (const cmd of commands || []) {
        await applyServerCommand(cmd);
        if (cmd.id) acked.push(String(cmd.id));
    }
    return acked;
}

// v3.9.11: pending singer requests are NO LONGER auto-added.
// They wait in the server's pending list until the host Accepts
// one (the accept-request command, which opens the version dialog
// in this tab, or adds the remembered pick with one click) or
// Dismisses it in the dashboard. This function stays so the poll
// loop's shape and the test hook are unchanged; it acks nothing.
async function applyServerRequests(requests) {
    return [];
}

// --- Host-picked song versions (v3.9.11) -------------------------------------
// The host Accepts a pending request in the dashboard; the
// accept-request command carries the request here, and this tab
// owns the version choice. First the remembered pick: if this
// singer sang this song before, the server says which exact file
// the host picked then, and it is added with one click and no
// dialog. Otherwise the version dialog opens here and the host
// picks the file. The 5-song cap and duplicate guard are enforced
// at pick time (the queue may have changed since the request
// arrived); a blocked pick stays pending so the host can dismiss
// it in the dashboard.
function singerCapError(name, artist, title) {
    const nameLower = String(name || '').trim().toLowerCase();
    const mine = state.queue.state.queue.filter(q => String(q.singer || '').trim().toLowerCase() === nameLower);
    if (mine.length >= 5) return (name || 'A singer') + ' already has 5 songs in the queue.';
    if (mine.some(q => (q.artist || '').toLowerCase() === String(artist || '').toLowerCase() &&
        (q.title || '').toLowerCase() === String(title || '').toLowerCase())) {
        return (name || 'A singer') + ' already has ' + (title || '') + ' in the queue.';
    }
    return null;
}

// Ask the server for the most recent file this singer sang this
// song from. Returns the pick ({ trackId, filePath, ... }) or null.
async function lookupRememberedPick(req) {
    if (!state.link || !state.venueId) return null;
    try {
        const q = new URLSearchParams({ name: req.name || '', initials: req.initials || '', artist: req.artist || '', title: req.title || '' });
        const res = await state.link.adminFetch('/api/admin/venues/' + encodeURIComponent(state.venueId) + '/remembered-pick?' + q.toString(), { method: 'GET' });
        if (res.status !== 200 || !res.data || !res.data.found) return null;
        return res.data;
    } catch (e) { return null; }
}

// Tell the server a pending request was added (it leaves the
// pending list) or dismissed (it never reaches the queue).
async function ackPendingRequest(requestId) {
    if (!state.link || !state.venueId || !requestId) return false;
    try {
        const res = await state.link.adminFetch('/api/admin/venues/' + encodeURIComponent(state.venueId) + '/player-ack', {
            method: 'POST', body: JSON.stringify({ requestIds: [String(requestId)], commandIds: [] })
        });
        return res.status === 200;
    } catch (e) { return false; }
}
async function dismissPendingRequest(requestId) {
    if (!state.link || !state.venueId || !requestId) return false;
    try {
        const res = await state.link.adminFetch('/api/admin/venues/' + encodeURIComponent(state.venueId) + '/player-dismiss-request', {
            method: 'POST', body: JSON.stringify({ requestId: String(requestId) })
        });
        return res.status === 200;
    } catch (e) { return false; }
}

// Tell the server why an accepted request could not be added
// (v3.9.13): no version in the library, the singer hit the cap,
// a duplicate, a missing file. The reason shows on that request
// in Needs Attention, so the host knows what is wrong with it.
// Fire-and-forget: a failed report must never block the dialog.
function setPendingReason(requestId, reason) {
    if (!state.link || !state.venueId || !requestId) return;
    state.link.adminFetch('/api/admin/venues/' + encodeURIComponent(state.venueId) + '/player-request-reason', {
        method: 'POST', body: JSON.stringify({ requestId: String(requestId), reason: String(reason || '') })
    }).catch(() => {});
}

async function handleAcceptRequest(cmd) {
    const req = {
        requestId: String(cmd.requestId || ''),
        name: String(cmd.name || ''),
        initials: String(cmd.initials || ''),
        artist: String(cmd.artist || ''),
        title: String(cmd.title || ''),
        pitch: cmd.pitch !== undefined ? cmd.pitch : '0',
        singers: cmd.singers || 1,
        trackId: cmd.trackId || null
    };
    if (!req.requestId || !req.name || !req.artist || !req.title) {
        setStatus('Accept: the request was missing its singer or song.');
        return;
    }
    // Remembered pick first: same singer, same song, same file as
    // last time, with one click and no dialog.
    const remembered = await lookupRememberedPick(req);
    if (remembered && remembered.trackId) {
        const track = state.libraryById.get(String(remembered.trackId));
        if (track && !track.missing && track.ostatus !== '1') {
            const blocked = singerCapError(req.name, track.artist, track.title);
            if (!blocked) {
                const item = state.queue.add(track, req.name);
                const pitch = parseInt(req.pitch, 10);
                if (!isNaN(pitch)) item.pitch = Math.max(-5, Math.min(5, pitch));
                saveQueueSession();
                refreshQueue();
                await ackPendingRequest(req.requestId);
                setStatus('Added ' + track.title + ' for ' + req.name + ' (same version as last time).');
                return;
            }
            // The singer hit the cap or already has the song: the
            // request stays pending for the host to dismiss.
            // Report the reason so it shows in Needs Attention.
            setPendingReason(req.requestId, blocked);
            setStatus(blocked);
            return;
        }
        // The remembered file is gone or unplayable now: fall
        // through to the dialog so the host can pick another
        // version instead.
    }
    openVersionDialog({ mode: 'request', request: req });
}

// Every playable version of a song in this library: the same
// artist (accent-insensitive) and the same title, or the same title
// with a parenthetical version tag ("Title (Remix)"). The version
// tag is part of the title in LYRX, so the base title and its
// tagged variants are different rows for the same song; the
// requested title may itself carry a tag, in which case the base
// title is searched too, so the host can switch between them.
// Missing files and KCP streaming tracks (ostatus "1") are not
// playable and are left out. The request's own trackId (the
// version the singer tapped) sorts first when it is in the list.
function findVersions(artist, title, preferredTrackId) {
    // v3.9.15: accent-insensitive. The singer songbook is ASCII
    // (accents stripped when Bruce cleaned it) while library
    // tracks may carry them, so the artist and title are folded
    // before comparing (the same fold as the manual search). The
    // parenthetical version tag is still matched on the raw title,
    // so "Dancing Queen Bee" is not a version of "Dancing Queen".
    const a = foldPlayerText(artist);
    const t = foldPlayerText(title);
    if (!a || !t) return [];
    const rawT = String(title || '').trim().toLowerCase();
    const base = rawT.replace(/\s*\([^)]*\)$/, '');
    const roots = base === rawT ? [rawT] : [rawT, base];
    const baseFold = foldPlayerText(base);
    const foldRoots = baseFold === t ? [t] : [t, baseFold];
    const out = [];
    for (const track of state.library) {
        if (foldPlayerText(track.artist) !== a) continue;
        const tt = (track.title || '').trim().toLowerCase();
        const tf = foldPlayerText(track.title);
        const hit = foldRoots.some(r => tf === r) ||
            roots.some(r => tt === r || (tt.startsWith(r + ' (') && tt.endsWith(')')));
        if (!hit) continue;
        if (track.missing || track.ostatus === '1') continue;
        out.push(track);
    }
    out.sort((x, y) => {
        if (preferredTrackId) {
            const xp = String(x.id) === String(preferredTrackId);
            const yp = String(y.id) === String(preferredTrackId);
            if (xp && !yp) return -1;
            if (yp && !xp) return 1;
        }
        const byTitle = String(x.title || '').localeCompare(String(y.title || ''));
        if (byTitle) return byTitle;
        return String(x.id || '').localeCompare(String(y.id || ''));
    });
    return out;
}

// Accent-insensitive fold, the same rule as the server's
// foldText (NFD, strip combining diacritics, lowercase, strip
// punctuation). The singer catalog search on the server folds
// this way, so a request spelled without accents still matches
// a library track spelled with them.
function foldPlayerText(t) {
    return String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
        .replace(/[.,/#!$%^&*;:{}=\-_`~()'"\\]/g, '').trim();
}

// Manual search for the version dialog (v3.9.13). The host edits
// the pre-filled title/artist to find a track the exact match
// missed (a typo, an alternate title, a different artist
// spelling). Every folded term must appear in the folded
// artist + title, in any order. Missing files, KCP streaming
// tracks, and audio-only files are not playable and are left
// out. Capped at 50 rows, in library order.
function searchVersions(query) {
    const terms = foldPlayerText(query).split(/\s+/).filter(Boolean);
    if (!terms.length) return [];
    const out = [];
    for (const track of state.library) {
        if (track.missing || track.ostatus === '1' || track.kind === 'audio') continue;
        const hay = foldPlayerText((track.artist || '') + ' ' + (track.title || ''));
        if (terms.every(term => hay.indexOf(term) !== -1)) {
            out.push(track);
            if (out.length >= 50) break;
        }
    }
    return out;
}

// The version dialog: one dialog for both jobs. In 'request' mode
// the host picks the file for a pending singer request; in
// 'change-file' mode the host swaps the file of a queue item that
// is already queued. Each version row is one click: no separate
// confirm. Dismiss (request mode only) drops the pending request
// on the server; Close / Not now leaves it pending.
let versionDialogCtx = null;
// v3.9.13: the manual search. The field is pre-filled with the
// requested title and artist; the host edits it to find a track
// the exact match missed. Editing the search re-searches the
// library and lists the matches; clearing it goes back to the
// exact versions. The search box is a tool, not the filter: the
// list on open is always the exact versions.
let versionSearchTimer = null;
function updateVersionListFromSearch() {
    const ctx = versionDialogCtx;
    if (!ctx) return;
    const q = ($('versionSearch').value || '').trim();
    if (!q) {
        const isRequest = ctx.mode === 'request';
        const artist = isRequest ? ctx.request.artist : ctx.artist;
        const title = isRequest ? ctx.request.title : ctx.title;
        renderVersionList(findVersions(artist, title, isRequest ? ctx.request.trackId : ctx.currentTrackId));
        return;
    }
    renderVersionList(searchVersions(q), 'No tracks match that search. Try different words, or dismiss the request.');
}
function openVersionDialog(ctx) {
    versionDialogCtx = ctx;
    const isRequest = ctx.mode === 'request';
    const artist = isRequest ? ctx.request.artist : ctx.artist;
    const title = isRequest ? ctx.request.title : ctx.title;
    const singer = isRequest ? ctx.request.name : ctx.singer;
    $('versionDialogTitle').textContent = isRequest ? 'Pick a version for ' + singer : 'Change file for ' + singer;
    $('versionDialogSub').textContent = (artist ? artist + ' - ' : '') + title +
        (isRequest ? '  ·  Pitch ' + (ctx.request.pitch || '0') + '  ·  ' + (ctx.request.singers || 1) + ' singer' + ((ctx.request.singers || 1) > 1 ? 's' : '') : '');
    const versions = findVersions(artist, title, isRequest ? ctx.request.trackId : ctx.currentTrackId);
    // v3.9.13: pre-fill the manual search with the requested
    // title and artist. The list on open is the exact versions;
    // the search only takes over once the host edits it.
    $('versionSearch').value = ((artist ? artist + ' ' : '') + title).trim();
    renderVersionList(versions);
    if (!versions.length) {
        // No exact version: run the pre-filled search at once,
        // so the host sees close matches (a typo, an accent, a
        // different spelling) without having to type first. If
        // the search finds nothing either, the empty state stays.
        updateVersionListFromSearch();
    }
    if (isRequest && !versions.length) {
        // No version in this library: report it so the request
        // shows the reason in Needs Attention. The host can
        // still find one with the manual search below.
        setPendingReason(ctx.request.requestId, 'No version in the library');
    }
    $('dismissVersionBtn').style.display = isRequest ? '' : 'none';
    $('versionDialogStatus').textContent = '';
    const dlg = $('versionDialog');
    if (dlg && !dlg.open) dlg.showModal();
}
function renderVersionList(versions, emptyText) {
    const list = $('versionList');
    list.innerHTML = '';
    if (!versions.length) {
        const li = document.createElement('li');
        li.className = 'empty';
        li.textContent = emptyText || 'No version of this song is in this library, or every copy is missing from the drive. Dismiss the request, or close this and add the file first.';
        list.appendChild(li);
        return;
    }
    for (const track of versions) {
        const li = document.createElement('li');
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'version-pick';
        const fileName = (track.lyrxPath || '').split('/').filter(Boolean).pop() || String(track.id || '');
        const kind = track.kind === 'video' ? 'VIDEO' : (track.kind === 'audio' ? 'AUDIO' : 'CDG');
        b.textContent = (track.artist ? track.artist + ' - ' : '') + track.title + '  [' + kind + ']  ' + fileName;
        b.addEventListener('click', () => pickVersion(track));
        li.appendChild(b);
        list.appendChild(li);
    }
}
async function pickVersion(track) {
    const ctx = versionDialogCtx;
    if (!ctx || !track) return;
    if (ctx.mode === 'request') {
        const req = ctx.request;
        const blocked = singerCapError(req.name, track.artist, track.title);
        if (blocked) {
            // Report the reason so it shows in Needs Attention.
            setPendingReason(req.requestId, blocked);
            $('versionDialogStatus').textContent = blocked + ' The request stays pending.';
            return;
        }
        const item = state.queue.add(track, req.name);
        const pitch = parseInt(req.pitch, 10);
        if (!isNaN(pitch)) item.pitch = Math.max(-5, Math.min(5, pitch));
        saveQueueSession();
        refreshQueue();
        await ackPendingRequest(req.requestId);
        closeVersionDialog();
        setStatus('Added ' + track.title + ' for ' + req.name + '.');
    } else {
        const item = state.queue.state.queue.find(q => q.queueId === ctx.queueId);
        if (!item) { closeVersionDialog(); return; }
        const wasPlaying = state.queue.state.nowPlaying === ctx.queueId;
        item.trackId = track.id;
        item.artist = track.artist;
        item.title = track.title;
        item.kind = track.kind;
        saveQueueSession();
        refreshQueue();
        closeVersionDialog();
        setStatus('Changed the file for ' + (item.singer || '') + ' to ' + track.title + '.');
        if (wasPlaying) {
            // The song on stage just changed file: restart it
            // from the new file instead of finishing the old one.
            stopPlayback();
            state.current = null;
            await loadTrack(item, true);
        }
    }
}
async function dismissVersionRequest() {
    const ctx = versionDialogCtx;
    if (!ctx || ctx.mode !== 'request') { closeVersionDialog(); return; }
    await dismissPendingRequest(ctx.request.requestId);
    closeVersionDialog();
    setStatus('Request dismissed.');
}
function closeVersionDialog() {
    versionDialogCtx = null;
    const dlg = $('versionDialog');
    if (dlg && dlg.open) dlg.close();
}

// Filler music: when filler mode is on, play background music
// in the gaps between songs. A filler track is a pseudo queue
// item (queueId 'filler-...'); it is never in the queue and
// never marked sung. Local filler plays audio files from the
// filler folder (v3.9.12); it does NOT fall back to audio tracks
// from the karaoke library, because audio-only files are not
// karaoke tracks.
function isFillerCurrent() {
    return !!(state.current && state.current.item &&
        String(state.current.item.queueId || '').indexOf('filler-') === 0);
}

// Auto music (v3.9.12): the master switch for automatic filler.
// Defaults on; the setting is per venue, like the filler source.
function autoMusicOn() {
    return state.settings ? !!state.settings.autoMusic : true;
}

// Fade out whichever filler is playing (local track or Spotify)
// and stop it. Returns true when something was playing and was
// faded out. A newer fade supersedes this one: the fade returns
// false and the caller must not stop anything, because the newer
// action owns the state now. Concurrent callers share one
// in-flight fade-out, so two of them never both stop the filler,
// and so setFiller(true) can wait for a fade-out to finish
// before starting again (otherwise the mode is on but nothing
// plays when the host toggles off and straight back on).
let fillerFadeOutPromise = null;
async function fadeOutFiller() {
    if (fillerFadeOutPromise) return fillerFadeOutPromise;
    fillerFadeOutPromise = fadeOutFillerInner();
    try {
        return await fillerFadeOutPromise;
    } finally {
        fillerFadeOutPromise = null;
    }
}

async function fadeOutFillerInner() {
    if (state.spotifyFillerPlaying) {
        const done = await fadeSpotifyTo(0, FADE_MS);
        if (!done) return false;
        pauseSpotifyFiller();
        spotifyFadeLevel = 1;
        applySpotifyVolume();
        setFillerStatus('Filler music stopped.');
        return true;
    }
    if (isFillerCurrent()) {
        const done = await fadeLocalTo(0, FADE_MS);
        if (!done) return false;
        stopPlayback();
        state.current = null;
        $('nowLine').textContent = 'Nothing playing';
        $('lyricsBox').style.display = 'none';
        broadcastQueue();
        fadeLevel = 1;
        applyGain();
        setFillerStatus('Filler music stopped.');
        return true;
    }
    return false;
}

async function startFillerTrack() {
    if (!state.filler || state.current) return false;
    if (state.spotifyFillerPlaying) return false;
    if ((state.settings && state.settings.fillerSource) === 'spotify') {
        return startSpotifyFiller();
    }
    // Local filler: the filler folder only. When no folder is
    // picked (or it holds no audio files), say so instead of
    // playing anything: audio tracks from the library are not
    // filler music any more.
    const file = await pickFillerFolderFile();
    if (!file) {
        setFillerStatus('Pick a filler folder in the player settings to use local filler music.');
        return false;
    }
    return playFillerFile(file);
}

// v3.9.12: setFiller is async now, because stopping fades out
// (about 2 s) instead of cutting off. Starting is a manual host
// action: it starts the filler even when singers are waiting,
// filling the gap until the host starts the next singer.
async function setFiller(on) {
    state.filler = !!on;
    if (state.filler) {
        // If a filler track is fading out (a recent Stop), wait
        // for it to finish, then start; otherwise the mode is on
        // but nothing plays.
        if (fillerFadeOutPromise) await fillerFadeOutPromise;
        if (!state.current && !state.spotifyFillerPlaying) {
            await startFillerTrack();
        }
    } else {
        await fadeOutFiller();
        setFillerStatus('Filler music is off.');
    }
}

// --- Spotify filler (v3.9.6) -------------------------------------------------
// Authorization Code flow with PKCE (client ID only, no secret).
// Tokens live in IndexedDB ('meta' store, keys 'spotifyTokens'
// and 'spotifyProfile'); they never leave this browser except to
// Spotify itself. The redirect URI is fixed (the player page on
// the public domain) and must be registered in the Spotify
// developer app. Playback needs a Premium account.
let spotifyPlaylists = [];

function spotifySetStatus(text) {
    const el = $('spotifyStatusLine');
    if (el) el.textContent = text || '';
}

function spotifyClient() {
    return window.KaraokeSpotify.createClient({
        clientId: (state.settings.spotifyClientId || '').trim(),
        getTokens: async () => state.spotifyTokens,
        saveTokens: spotifySaveTokens,
        fetchFn: fetch
    });
}

async function spotifySaveTokens(tokens) {
    state.spotifyTokens = tokens;
    try { await DB.setMeta('spotifyTokens', tokens || null); } catch (e) {}
}

function spotifyPremiumOk() {
    return !!(state.spotifyProfile && state.spotifyProfile.product === 'premium');
}

function updateSpotifyUI() {
    const linked = !!state.spotifyTokens;
    const profile = state.spotifyProfile;
    const line = $('spotifyAccountLine');
    const linkBtn = $('spotifyLinkBtn');
    const unlinkBtn = $('spotifyUnlinkBtn');
    const sel = $('spotifyPlaylistSel');
    if (line) {
        if (linked && profile) {
            line.textContent = 'Linked as ' + (profile.displayName || profile.email || 'Spotify user') +
                (profile.email && profile.displayName ? ' (' + profile.email + ')' : '') +
                ' - ' + (profile.product === 'premium' ? 'Premium' : 'free account (playback needs Premium)');
        } else if (linked) {
            line.textContent = 'Spotify is linked.';
        } else {
            line.textContent = 'Spotify is not linked.';
        }
    }
    if (linkBtn) linkBtn.style.display = linked ? 'none' : '';
    if (unlinkBtn) unlinkBtn.style.display = linked ? '' : 'none';
    if (sel) sel.disabled = !linked;
}

async function refreshSpotifyProfile() {
    try {
        const client = spotifyClient();
        const me = await client.getProfile();
        state.spotifyProfile = { displayName: me.display_name || '', email: me.email || '', product: me.product || '' };
        await DB.setMeta('spotifyProfile', state.spotifyProfile);
    } catch (e) {
        state.spotifyProfile = null;
    }
    updateSpotifyUI();
}

async function linkSpotify() {
    const clientId = (state.settings.spotifyClientId || '').trim();
    if (!clientId) {
        spotifySetStatus('Enter your Spotify Client ID first (from your Spotify developer app).');
        return;
    }
    const verifier = window.KaraokeSpotify.generateVerifier();
    const stateParam = window.KaraokeSpotify.generateState();
    let challenge;
    try {
        challenge = await window.KaraokeSpotify.challengeFor(verifier);
    } catch (e) {
        spotifySetStatus('Spotify login needs a secure (HTTPS) page: ' + (e && e.message ? e.message : e));
        return;
    }
    try {
        sessionStorage.setItem('spotify-pkce-verifier', verifier);
        sessionStorage.setItem('spotify-oauth-state', stateParam);
    } catch (e) {}
    location.href = window.KaraokeSpotify.buildAuthUrl({ clientId, state: stateParam, challenge });
}

async function handleSpotifyCallback() {
    const params = new URLSearchParams(location.search);
    const code = params.get('code');
    const returnedState = params.get('state');
    const error = params.get('error');
    if (!code && !error) return false;
    const cleanUrl = () => {
        try { history.replaceState(null, '', location.pathname + location.hash); } catch (e) {}
    };
    if (error) {
        cleanUrl();
        spotifySetStatus('Spotify login failed: ' + error + '.');
        updateSpotifyUI();
        return true;
    }
    let verifier = null, expectedState = null;
    try {
        verifier = sessionStorage.getItem('spotify-pkce-verifier');
        expectedState = sessionStorage.getItem('spotify-oauth-state');
    } catch (e) {}
    try {
        sessionStorage.removeItem('spotify-pkce-verifier');
        sessionStorage.removeItem('spotify-oauth-state');
    } catch (e) {}
    if (!verifier || returnedState !== expectedState) {
        cleanUrl();
        spotifySetStatus('Spotify login did not complete (the login session expired). Try linking again.');
        updateSpotifyUI();
        return true;
    }
    const clientId = (state.settings.spotifyClientId || '').trim();
    if (!clientId) {
        cleanUrl();
        spotifySetStatus('Spotify login returned, but no Client ID is saved. Enter the Client ID and link again.');
        updateSpotifyUI();
        return true;
    }
    try {
        const ex = await window.KaraokeSpotify.exchangeCode({
            clientId, code, verifier,
            redirectUri: window.KaraokeSpotify.REDIRECT_URI
        });
        await spotifySaveTokens(window.KaraokeSpotify.tokensFromExchange(ex, ''));
        await refreshSpotifyProfile();
        cleanUrl();
        spotifySetStatus('Spotify account linked.');
        await refreshSpotifyPlaylists();
    } catch (e) {
        cleanUrl();
        spotifySetStatus('Spotify login failed: ' + (e && e.message ? e.message : e));
    }
    updateSpotifyUI();
    return true;
}

async function unlinkSpotify() {
    if (state.spotifyFillerPlaying) pauseSpotifyFiller();
    if (state.spotifyPlayer) {
        try { await state.spotifyPlayer.disconnect(); } catch (e) {}
        state.spotifyPlayer = null;
        state.spotifyDeviceId = null;
    }
    state.spotifyTokens = null;
    state.spotifyProfile = null;
    try { await DB.setMeta('spotifyTokens', null); } catch (e) {}
    try { await DB.setMeta('spotifyProfile', null); } catch (e) {}
    spotifyPlaylists = [];
    updateSpotifyUI();
    spotifySetStatus('Spotify account unlinked.');
}

async function refreshSpotifyPlaylists() {
    const sel = $('spotifyPlaylistSel');
    if (!state.spotifyTokens) { if (sel) sel.disabled = true; return; }
    try {
        const client = spotifyClient();
        const data = await client.getPlaylists(50);
        spotifyPlaylists = (data && data.items) || [];
        if (sel) {
            const current = state.settings.spotifyPlaylistId || '';
            sel.innerHTML = '';
            const liked = document.createElement('option');
            liked.value = '';
            liked.textContent = 'Liked Songs';
            sel.appendChild(liked);
            for (const p of spotifyPlaylists) {
                const opt = document.createElement('option');
                opt.value = p.id;
                opt.textContent = p.name || 'Untitled playlist';
                sel.appendChild(opt);
            }
            sel.value = current;
            sel.disabled = false;
        }
    } catch (e) {
        spotifySetStatus('Could not load Spotify playlists: ' + (e && e.message ? e.message : e));
    }
}

function spotifyPlaylistName(id) {
    const p = spotifyPlaylists.find(x => x.id === id);
    return p ? (p.name || '') : '';
}

function shuffleArray(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        const tmp = arr[i]; arr[i] = arr[j]; arr[j] = tmp;
    }
    return arr;
}

function spotifyTrackLabel(track) {
    if (!track) return '';
    const artists = (track.artists || []).map(a => a.name).filter(Boolean).join(', ');
    return artists ? artists + ' - ' + (track.name || '') : (track.name || '');
}

async function ensureSpotifyPlayer() {
    if (state.spotifyPlayer && state.spotifyDeviceId) return state.spotifyDeviceId;
    const client = spotifyClient();
    const sdk = window.KaraokeSpotify.createSdkPlayer({
        getOAuthToken: async () => {
            const token = await client.ensureToken();
            return token || '';
        },
        volume: state.volume,
        onReady: (deviceId) => { state.spotifyDeviceId = deviceId; },
        onStateChange: onSpotifyPlayerState,
        onError: (msg) => { spotifySetStatus('Spotify player: ' + msg); }
    });
    const deviceId = await sdk.connect();
    state.spotifyPlayer = sdk;
    return deviceId;
}

// The Spotify status line in the player settings and the
// filler status line show the same message, so a Spotify
// filler failure is visible in the dashboard too (v3.9.12).
function spotifyFillerStatus(text) {
    spotifySetStatus(text);
    setFillerStatus(text);
}

async function startSpotifyFiller() {
    if (!state.spotifyTokens) {
        spotifyFillerStatus('Link your Spotify account to use Spotify filler.');
        return false;
    }
    if (!spotifyPremiumOk()) {
        spotifyFillerStatus('Spotify playback needs a Premium account.');
        return false;
    }
    // A local filler track gives way to the Spotify filler.
    if (isFillerCurrent()) await fadeOutFiller();
    const client = spotifyClient();
    try {
        const deviceId = await ensureSpotifyPlayer();
        if (!deviceId) {
            spotifyFillerStatus('Spotify player is not ready yet.');
            return false;
        }
        await client.transferPlayback(deviceId, false);
        await client.setShuffle(deviceId, true);
        await client.setRepeat(deviceId, 'context');
        const playlistId = state.settings.spotifyPlaylistId || '';
        let label;
        // Fade in from silence once playback starts (v3.9.12).
        spotifyFadeLevel = 0;
        applySpotifyVolume();
        if (playlistId) {
            await client.playOn(deviceId, { context_uri: 'spotify:playlist:' + playlistId });
            label = spotifyPlaylistName(playlistId) || 'Spotify playlist';
        } else {
            const uris = await client.getLikedTrackUris(50);
            if (!uris.length) {
                spotifyFadeLevel = 1;
                applySpotifyVolume();
                spotifyFillerStatus('No Liked Songs found on this Spotify account.');
                return false;
            }
            shuffleArray(uris);
            await client.playOn(deviceId, { uris });
            label = 'Liked Songs';
        }
        state.spotifyFillerPlaying = true;
        state.spotifyPauseIntentional = false;
        state.spotifyLastTrackUri = '';
        $('nowLine').textContent = 'Filler music (Spotify): ' + label;
        setFillerStatus('Playing filler (Spotify): ' + label);
        broadcastState();
        await fadeSpotifyTo(1, FADE_MS);
        return true;
    } catch (e) {
        spotifyFadeLevel = 1;
        applySpotifyVolume();
        spotifyFillerStatus('Spotify filler could not start: ' + (e && e.message ? e.message : e));
        return false;
    }
}

function pauseSpotifyFiller() {
    if (!state.spotifyFillerPlaying && !state.spotifyPlayer) return;
    state.spotifyPauseIntentional = true;
    state.spotifyFillerPlaying = false;
    state.spotifyLastTrackUri = '';
    if (state.spotifyPlayer) state.spotifyPlayer.pause().catch(() => {});
    if ($('nowLine').textContent.indexOf('Filler music (Spotify)') === 0) {
        $('nowLine').textContent = 'Nothing playing';
    }
}

// The SDK reports every playback state change. A track change is
// the filler boundary: if a singer is waiting they go next,
// exactly like a local filler track ending. A pause that we did
// not ask for (playlist ended, or the account paused it) resumes
// the filler unless a singer is waiting.
function onSpotifyPlayerState(s) {
    if (!s || !state.spotifyFillerPlaying) return;
    const track = s.track_window && s.track_window.current_track;
    const uri = track ? track.uri : '';
    if (uri && state.spotifyLastTrackUri && uri !== state.spotifyLastTrackUri) {
        state.spotifyLastTrackUri = uri;
        if (track) $('nowLine').textContent = 'Filler music (Spotify): ' + spotifyTrackLabel(track);
        // Auto music (v3.9.12): a new filler track is just the
        // next song in the gap; the waiting singer starts when
        // the host starts it. Without auto music, a waiting
        // singer takes the stage at the track boundary, and the
        // filler fades out first instead of cutting off.
        if (!autoMusicOn()) {
            const waiting = state.queue.state.queue.some(x => !x.paused);
            if (waiting) {
                fadeOutFiller().then(() => loadNowPlaying(true));
            }
        }
        return;
    }
    if (uri) state.spotifyLastTrackUri = uri;
    if (s.paused && !state.spotifyPauseIntentional) {
        // Auto music on: an unexpected pause is just the filler
        // stopping, so resume it and keep filling the gap. Auto
        // music off: a waiting singer takes the stage instead.
        if (!autoMusicOn()) {
            const waiting = state.queue.state.queue.some(x => !x.paused);
            if (waiting) {
                fadeOutFiller().then(() => loadNowPlaying(true));
                return;
            }
        }
        if (state.spotifyPlayer) state.spotifyPlayer.resume().catch(() => {});
    }
}

async function initSpotify() {
    try { state.spotifyTokens = await DB.getMeta('spotifyTokens'); } catch (e) { state.spotifyTokens = null; }
    try { state.spotifyProfile = await DB.getMeta('spotifyProfile'); } catch (e) { state.spotifyProfile = null; }
    updateSpotifyUI();
    await handleSpotifyCallback();
    if (state.spotifyTokens && !state.spotifyProfile) await refreshSpotifyProfile();
    if (state.spotifyTokens && spotifyPremiumOk()) await refreshSpotifyPlaylists();
    updateSpotifyUI();
}

// Resume the current track (the Play button and the dashboard's
// resume command share this). A filler track playing means "no
// singer is singing": stop it and start the next singer instead.
async function resumePlayback() {
    // A singer takes the stage: fade the filler out first, then
    // load the next singer (v3.9.12).
    if (state.spotifyFillerPlaying || isFillerCurrent()) {
        await fadeOutFiller();
        await loadNowPlaying(true);
        return;
    }
    if (!state.current) {
        await loadNowPlaying(true);
        return;
    }
    if (state.playing) return;
    if (state.current.audioBuffer) {
        startAt(state.position);
    } else if (state.current.kind === 'video') {
        videoEl.play().catch(() => {});
        state.playing = true;
        updatePlayButton();
        broadcastState();
    }
}

// Write library edits (and any new tracks) back into the local
// database.xml. See lib/xmlwrite.js for the safety flow: a
// timestamped backup first, a verified new copy, then the
// replace.
async function writeBackXml() {
    if (!folderAttached || !rootHandle) { setStatus('Pick your karaoke folder first.'); return; }
    const xmlHandle = await findXmlFileHandle();
    if (!xmlHandle) { setStatus('No database.xml found. Import the LYRX database first.'); return; }
    const edited = state.library.filter(t => t.edited);
    const added = state.library.filter(t => !t.lyrxId);
    if (!edited.length && !added.length) { setStatus('No changes to write back to the XML.'); return; }
    setStatus('Writing ' + edited.length + ' edited and ' + added.length + ' new tracks back to database.xml...');
    try {
        const res = await XmlWrite.writeBack({
            xmlHandle: xmlHandle,
            rootHandle: rootHandle,
            isXmlInFolder: async () => {
                try {
                    const hit = await resolver.resolveSegments(['database.xml']);
                    return !!hit && hit.handle && typeof xmlHandle.isSameEntry === 'function'
                        ? await xmlHandle.isSameEntry(hit.handle) : false;
                } catch (e) { return false; }
            },
            editedTracks: edited,
            newTracks: added,
            onProgress: (t) => setStatus(t)
        });
        const updatedIds = new Set((res.updatedIds || []).map(id => 'lyrx:' + id));
        for (const t of state.library) {
            if (updatedIds.has(t.id) && t.edited) {
                t.edited = false;
                await DB.putTrack(sanitiseTrack(t));
            }
        }
        bumpCatalogVersion();
        state.backupDirty = true;
        setStatus('Wrote ' + res.updated + ' edits and ' + res.added + ' new tracks to database.xml (backup: ' + res.backupName + ').' +
            (res.missing.length ? ' ' + res.missing.length + ' edited track(s) were not found in the XML.' : '') +
            (res.added ? ' Re-import to pick up the new track ids.' : ''));
    } catch (e) {
        setStatus('XML write-back failed: ' + (e && e.message ? e.message : e));
    }
}

// Replace the local library with the server backup (the recovery
// path when this browser's IndexedDB library is lost).
async function restoreBackup() {
    if (!state.link) { setStatus('Link the player to the show first.'); return; }
    if (!confirm('Replace the local library with the server backup? The library in this browser will be replaced.')) return;
    setStatus('Fetching the server backup...');
    let backup = null;
    try { backup = await state.link.fetchBackup(); } catch (e) {}
    if (!backup || !Array.isArray(backup.library) || !backup.library.length) {
        setStatus('No library backup on the server yet.');
        return;
    }
    const tracks = backup.library.map(t => Object.assign({}, t));
    try {
        await DB.clearTracks();
        await DB.putTracks(tracks);
    } catch (e) {
        setStatus('Could not restore the backup: ' + e.message);
        return;
    }
    state.library = tracks;
    indexLibrary();
    bumpCatalogVersion();
    state.backupDirty = false;
    await searchLibrary('');
    setStatus('Restored ' + tracks.length + ' tracks from the server backup. Re-import to re-check the files against the folder.');
}

// Start the show link: figure out the venue, get an admin token
// (dashboard handoff first, login form second), then start the
// 5-second sync/inbox loop.
async function initServerLink() {
    if (!ServerLink) { setLinkStatus('Show link unavailable (server link module missing).'); return; }
    // The venue was already resolved at startup (resolveVenueId in
    // init); resolve again here so a direct call still works.
    if (!state.venueId) resolveVenueId();
    if (!state.venueId) {
        setLinkStatus('No venue selected. Open the player from the admin dashboard Player panel.');
        showServerLogin(false);
        return;
    }
    const venueEl = $('serverVenueLine');
    if (venueEl) venueEl.textContent = 'Venue: ' + state.venueId;
    const link = ServerLink.create({
        venueId: state.venueId,
        getToken: () => { try { return sessionStorage.getItem('adminToken'); } catch (e) { return null; } },
        setToken: (t) => { try { sessionStorage.setItem('adminToken', t); } catch (e) {} },
        onStatus: (text) => setLinkStatus(text),
        onUnauthorized: () => {
            state.linkAuthed = false;
            if (state.link) state.link.stop();
            showServerLogin(true);
            setLinkStatus('Logged out. Log in to link this player to the show.');
        },
        getSyncBody: syncBody,
        onInbox: async (inbox) => {
            const commandIds = await applyServerCommands(inbox.commands || []);
            const requestIds = await applyServerRequests(inbox.requests || []);
            return { requestIds: requestIds, commandIds: commandIds };
        },
        getCatalog: catalogForPush,
        onCatalogPushed: (version) => { state.catalogSyncedVersion = version; DB.setMeta('catalogSyncedVersion', version).catch(() => {}); },
        onCatalogProgress: (done, total) => {
            if (done < total) setLinkStatus('Uploading catalog... chunk ' + done + ' of ' + total + '.');
        },
        getBackup: backupForPush,
        onBackupProgress: (done, total) => { setBackupProgress(done, total); },
        onBackupPushed: (version) => {
            state.backupDirty = false;
            state.backupVersion = version;
            DB.setMeta('backupPushedAt', new Date().toISOString()).catch(() => {});
            setBackupStatus('Library backup saved to the server.');
        }
    });
    state.link = link;
    let token = null;
    try { token = sessionStorage.getItem('adminToken'); } catch (e) {}
    if (!token) {
        setLinkStatus('Waiting for the admin dashboard to hand over the login...');
        try { token = await link.requestTokenHandoff(3000); } catch (e) { token = null; }
        if (token) {
            try { sessionStorage.setItem('adminToken', token); } catch (e) {}
        }
    }
    if (token) {
        state.linkAuthed = true;
        showServerLogin(false);
        setLinkStatus('Linked to the show. Syncing...');
        link.start();
    } else {
        showServerLogin(true);
        setLinkStatus('Log in to link this player to the show.');
    }
}

// --- transport + pitch ---------------------------------------------------------
function updatePlayButton() {
    $('playBtn').innerHTML = state.playing ? '&#10074;&#10074; Pause' : '&#9654; Play';
}

function updateProgress() {
    const pos = currentPosition();
    if (!state.seeking) $('progress').value = pos;
    $('timeLabel').textContent = fmtTime(pos) + ' / ' + fmtTime(state.duration);
}

async function loadNowPlaying(autoplay) {
    const q = state.queue.state;
    const item = q.queue.find(x => x.queueId === q.nowPlaying && !x.paused)
        || q.queue.find(x => !x.paused);
    if (!item) { setStatus('Queue is empty.'); return false; }
    if (q.nowPlaying !== item.queueId) {
        state.queue.play(item.queueId);
        saveQueueSession();
    }
    return loadTrack(item, autoplay);
}

function setPitchDisplay(n) {
    state.pitch = n;
    $('pitchValue').textContent = (n > 0 ? '+' : '') + n + ' semitone' + (Math.abs(n) === 1 ? '' : 's');
}

function applyPitch(n) {
    n = Math.max(-5, Math.min(5, Math.round(n)));
    setPitchDisplay(n);
    if (soundTouch) soundTouch.pitchSemitones = n;
}

function setPitch(n) {
    applyPitch(n);
    broadcastState();
}

videoEl.addEventListener('loadedmetadata', () => {
    if (state.current && state.current.kind === 'video' && !state.current.audioBuffer) {
        state.duration = videoEl.duration || 0;
        $('progress').max = state.duration;
        updateProgress();
    }
});

// --- UI wiring ------------------------------------------------------------------
function bindSetting(id, key, parse) {
    const el = $(id);
    if (!el) return;
    el.addEventListener('change', () => {
        saveSetting(key, parse ? parse(el) : el.value);
    });
}

function wireUI() {
    $('pickFolderBtn').addEventListener('click', async () => {
        if (await pickFolder()) {
            await restoreXmlHandle();
            setStatus('Folder ready. Click "Import LYRX database" to build the library.');
        }
    });
    $('changeFolderBtn').addEventListener('click', async () => {
        if (await pickFolder()) {
            xmlFileHandle = null;
            setStatus('Folder changed. Re-import the LYRX database for the new folder.');
        }
    });
    $('reconnectFolderBtn').addEventListener('click', async () => {
        if (await reconnectFolder()) {
            await restoreXmlHandle();
            setStatus('Folder re-attached.');
        }
    });
    $('forgetFolderBtn').addEventListener('click', forgetFolder);
    $('importXmlBtn').addEventListener('click', importXml);
    $('pickXmlBtn').addEventListener('click', async () => {
        if (!folderAttached) { setStatus('Pick your karaoke folder first.'); return; }
        const h = await pickXmlFile();
        if (h) {
            try { await DB.setMeta('lyrxXmlHandle', { handle: h, name: h.name }); } catch (e) {}
            setImportStatus('LYRX database file picked: ' + h.name + '. Click "Import LYRX database".');
        }
    });
    // Singer songbook (v3.9.15): the curated CSV singers search.
    $('uploadSongbookBtn').addEventListener('click', async () => {
        const f = await pickSongbookFile();
        if (f) await uploadSongbookFile(f);
    });
    $('clearSongbookBtn').addEventListener('click', async () => {
        await clearSongbook();
    });
    $('librarySearch').addEventListener('input', () => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => searchLibrary($('librarySearch').value.trim()), 200);
    });
    $('singerBtn').addEventListener('click', () => {
        // The singer window reads the venue's background, logo, and
        // overlays from IndexedDB itself (v3.9.8: venue-scoped keys),
        // so it needs the venue in its URL; without one it falls
        // back to the old global keys.
        const url = state.venueId ? ('singer.html?venue=' + encodeURIComponent(state.venueId)) : 'singer.html';
        singerWindow = window.open(url, 'karaoke-singer', 'width=1280,height=720');
    });
    $('editSaveBtn').addEventListener('click', saveEdit);
    $('editCancelBtn').addEventListener('click', () => {
        $('editPanel').style.display = 'none';
        editingTrackId = null;
    });
    $('clearQueueBtn').addEventListener('click', () => {
        if (!confirm('Clear the whole queue?')) return;
        state.queue.clear();
        saveQueueSession();
        refreshQueue();
    });
    $('startNextBtn').addEventListener('click', () => {
        const rot = state.queue.rotationNext();
        saveQueueSession();
        refreshQueue();
        setStatus('Now on rotation ' + rot + '. Leftovers moved with it.');
    });
    $('addRotationBtn').addEventListener('click', () => {
        const res = state.queue.rotationAdd();
        saveQueueSession();
        refreshQueue();
        setStatus(res.ok ? 'Last singer moved to the next rotation.' : res.error);
    });
    $('playBtn').addEventListener('click', async () => {
        if (!state.current) {
            await loadNowPlaying(true);
            return;
        }
        if (state.playing) {
            pausePlayback();
        } else {
            await resumePlayback();
        }
    });
    $('stopBtn').addEventListener('click', stopPlayback);
    $('prevBtn').addEventListener('click', async () => {
        state.queue.prev();
        saveQueueSession();
        refreshQueue();
        const item = state.queue.state.queue.find(q => q.queueId === state.queue.state.nowPlaying);
        if (item) await loadTrack(item, true);
    });
    $('nextBtn').addEventListener('click', async () => {
        state.queue.next();
        saveQueueSession();
        refreshQueue();
        const item = state.queue.state.queue.find(q => q.queueId === state.queue.state.nowPlaying);
        if (item) await loadTrack(item, true);
    });
    $('progress').addEventListener('pointerdown', () => { state.seeking = true; });
    $('progress').addEventListener('input', () => {
        $('timeLabel').textContent = fmtTime(Number($('progress').value)) + ' / ' + fmtTime(state.duration);
    });
    $('progress').addEventListener('change', () => {
        state.seeking = false;
        seekTo(Number($('progress').value));
    });
    $('volumeSlider').addEventListener('input', () => {
        state.volume = Number($('volumeSlider').value) / 100;
        // applyGain / applySpotifyVolume multiply by the current
        // fade level, so moving the slider mid-fade does not
        // cancel the fade or jump the volume.
        applyGain();
        applySpotifyVolume();
    });
    $('pitchDownBtn').addEventListener('click', () => setPitch(state.pitch - 1));
    $('pitchUpBtn').addEventListener('click', () => setPitch(state.pitch + 1));
    $('pitchResetBtn').addEventListener('click', () => setPitch(0));
    $('fileInput').addEventListener('change', async ev => {
        await loadManualFiles(ev.target.files);
        ev.target.value = '';
    });
    const dropZone = $('dropZone');
    dropZone.addEventListener('dragover', ev => { ev.preventDefault(); dropZone.classList.add('over'); });
    dropZone.addEventListener('dragleave', () => dropZone.classList.remove('over'));
    dropZone.addEventListener('drop', async ev => {
        ev.preventDefault();
        dropZone.classList.remove('over');
        await loadManualFiles(ev.dataTransfer.files);
    });
    bindSetting('placementSel', 'placement');
    bindSetting('showNameInput', 'showName');
    bindSetting('announcementInput', 'announcement');
    bindSetting('tickerEnabledChk', 'tickerEnabled', el => el.checked);
    bindSetting('tickerTextInput', 'tickerText');
    bindSetting('tickerIncludeNextChk', 'tickerIncludeNext', el => el.checked);
    bindSetting('tickerCountInput', 'tickerCount', el => Number(el.value));
    bindSetting('tickerFormatSel', 'tickerFormat');
    bindSetting('fillerSourceSel', 'fillerSource');
    bindSetting('autoMusicChk', 'autoMusic', el => el.checked);
    bindSetting('spotifyClientIdInput', 'spotifyClientId');
    bindSetting('spotifyPlaylistSel', 'spotifyPlaylistId');
    // Filler folder (v3.9.12): a separate folder for background
    // music, picked on this Mac like the karaoke folder.
    const pickFillerFolderBtn = $('pickFillerFolderBtn');
    if (pickFillerFolderBtn) pickFillerFolderBtn.addEventListener('click', () => { pickFillerFolder(); });
    const changeFillerFolderBtn = $('changeFillerFolderBtn');
    if (changeFillerFolderBtn) changeFillerFolderBtn.addEventListener('click', () => { pickFillerFolder(); });
    const reconnectFillerFolderBtn = $('reconnectFillerFolderBtn');
    if (reconnectFillerFolderBtn) reconnectFillerFolderBtn.addEventListener('click', () => { reconnectFillerFolder(); });
    const forgetFillerFolderBtn = $('forgetFillerFolderBtn');
    if (forgetFillerFolderBtn) forgetFillerFolderBtn.addEventListener('click', forgetFillerFolder);
    $('spotifyLinkBtn').addEventListener('click', linkSpotify);
    $('spotifyUnlinkBtn').addEventListener('click', unlinkSpotify);
    $('spotifyRefreshPlaylistsBtn').addEventListener('click', refreshSpotifyPlaylists);
    // Switching the filler source while filler is on swaps the
    // music over: the old filler fades out, then the new source
    // starts (v3.9.12).
    const fillerSourceSel = $('fillerSourceSel');
    if (fillerSourceSel) fillerSourceSel.addEventListener('change', () => {
        if (state.filler) {
            fadeOutFiller().then(() => startFillerTrack());
        }
    });
    // Singer-display media (v3.9.3): file inputs store the blob in
    // IndexedDB; the input is cleared after each pick so picking
    // the same file again still fires a change.
    const bindMediaInput = (id, kind) => {
        const el = $(id);
        if (!el) return;
        el.addEventListener('change', async ev => {
            const f = ev.target.files && ev.target.files[0];
            ev.target.value = '';
            if (f) await setSingerMedia(kind, f);
        });
    };
    bindMediaInput('bgImageInput', 'backgroundImage');
    bindMediaInput('bgVideoInput', 'backgroundVideo');
    const bindMediaClear = (id, kind) => {
        const el = $(id);
        if (!el) return;
        el.addEventListener('click', () => clearSingerMedia(kind));
    };
    bindMediaClear('bgImageClearBtn', 'backgroundImage');
    bindMediaClear('bgVideoClearBtn', 'backgroundVideo');
    // Video overlays editor (v3.9.5, LYRX-style; v3.9.8 in-page
    // dialog): the editor lives in this tab, so opening it just
    // shows the dialog with this venue's overlays. The old single
    // logo input is gone; a v3.9.3 logo migrates into the editor
    // as a "Logo" overlay on load.
    $('editOverlaysBtn').addEventListener('click', () => {
        if (window.KaraokeOverlaysEditor) window.KaraokeOverlaysEditor.open(state.venueId);
    });
    // Version dialog (v3.9.11): Close / Not now leave a pending
    // request pending; Dismiss drops it on the server.
    $('closeVersionBtn').addEventListener('click', closeVersionDialog);
    $('notNowVersionBtn').addEventListener('click', closeVersionDialog);
    $('dismissVersionBtn').addEventListener('click', dismissVersionRequest);
    // v3.9.13: the manual search in the version dialog. The host
    // edits the pre-filled title/artist; the list re-searches
    // the library as they type (debounced, like the library
    // search). Clearing the search goes back to the exact
    // versions.
    $('versionSearch').addEventListener('input', () => {
        if (versionSearchTimer) clearTimeout(versionSearchTimer);
        versionSearchTimer = setTimeout(updateVersionListFromSearch, 200);
    });
    // --- show link (v3.9) -------------------------------------------------
    const loginForm = $('serverLogin');
    if (loginForm) loginForm.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const errEl = $('serverLoginError');
        if (errEl) errEl.style.display = 'none';
        if (!state.link) return;
        try {
            await state.link.login($('serverLoginUser').value.trim(), $('serverLoginPass').value);
            state.linkAuthed = true;
            showServerLogin(false);
            setLinkStatus('Linked to the show. Syncing...');
            state.link.start();
        } catch (e) {
            if (errEl) {
                errEl.textContent = e && e.message ? e.message : 'Login failed.';
                errEl.style.display = '';
            }
        }
    });
    const backupBtn = $('backupNowBtn');
    if (backupBtn) backupBtn.addEventListener('click', backupNow);
    const restoreBtn = $('restoreBackupBtn');
    if (restoreBtn) restoreBtn.addEventListener('click', restoreBackup);
    const xmlBtn = $('writeBackBtn');
    if (xmlBtn) xmlBtn.addEventListener('click', writeBackXml);
}

// --- init ------------------------------------------------------------------------
async function init() {
    state.queue = QueueLib.createQueue({ placement: 'bottom' });
    wireUI();
    // The venue must be known before settings load (v3.9.8):
    // display settings are namespaced by venue, and the old
    // globals migrate into this venue once, before anything reads
    // them.
    // The overlays dialog (same tab) tells the operator when the
    // list changes: keep the in-memory copy fresh and broadcast
    // to the singer display, which updates live.
    if (window.KaraokeOverlaysEditor) {
        window.KaraokeOverlaysEditor.onChanged = function (list) {
            state.overlays = window.KaraokeOverlays.normalizeList(list || []);
            broadcastOverlays();
        };
    }
    resolveVenueId();
    updateSingerMirror();
    await migrateVenueSettings();
    await loadSettings();
    await loadOverlays();
    await migrateLogoOverlay();
    await initSpotify();
    state.queue.state.placement = state.settings.placement || 'bottom';
    // Keep the placement rule in the queue in sync with settings.
    const placementSel = $('placementSel');
    if (placementSel) {
        placementSel.addEventListener('change', () => {
            state.queue.state.placement = placementSel.value;
        });
    }
    restoreQueueSession();
    const count = await loadLibraryFromDb();
    // Singer songbook (v3.9.15): load it before the first poll,
    // so the catalog pushed to the server is the songbook when
    // one is set, not the library-derived catalog.
    await loadSongbookFromDb();
    // Catalog/backup versions: a library imported before v3.9 has
    // no stored version, so it pushes its catalog once (version 1)
    // and marks a backup due.
    try {
        const storedCat = await DB.getMeta('catalogVersion');
        const storedSynced = await DB.getMeta('catalogSyncedVersion');
        state.catalogVersion = (storedCat === null || storedCat === undefined) ? (count ? 1 : 0) : storedCat;
        state.catalogSyncedVersion = (storedSynced === null || storedSynced === undefined) ? 0 : storedSynced;
        if (storedCat === null || storedCat === undefined) await DB.setMeta('catalogVersion', state.catalogVersion);
        // v3.9.12: audio-only files left the catalog, so a library
        // whose catalog was already synced must push it once more
        // with the filter applied. One-time: the flag is set here,
        // so later loads do not bump the version again. A fresh
        // library (no stored version) pushes the filtered catalog
        // anyway, so it needs no bump.
        const audioFiltered = await DB.getMeta('catalogAudioFiltered');
        if (count && storedCat !== null && storedCat !== undefined && !audioFiltered) {
            state.catalogVersion += 1;
            await DB.setMeta('catalogVersion', state.catalogVersion);
            await DB.setMeta('catalogAudioFiltered', true);
        }
        const backedUp = await DB.getMeta('backupPushedAt');
        if (count && !backedUp) { state.backupDirty = true; state.backupVersion = 1; }
    } catch (e) {}
    const attached = await restoreFolder();
    // Filler folder (v3.9.12): re-attach it the same way, so the
    // local filler is ready without re-picking after a reload.
    await restoreFillerFolder();
    if (attached) await restoreXmlHandle();
    if (count) {
        setStatus(count + ' tracks in the library' +
            (attached ? ' - folder ' + rootName + ' attached.' : ' - pick the karaoke folder to play them.'));
    } else if (attached) {
        setStatus('Library is empty. Click "Import LYRX database" to build it from the folder.');
    } else {
        setStatus('Pick your karaoke folder to begin.');
    }
    await searchLibrary('');
    refreshQueue();
    updatePlayButton();
    decoder.render(cdgCtx);
    requestAnimationFrame(tick);
    // The show link starts in the background (it waits up to 3 s
    // for the dashboard handoff); the player is usable meanwhile.
    initServerLink().catch(() => {});
    // Expose a small test hook (used by the automated tests only):
    // window.__engine lets a test inject a mock folder handle and
    // drive the import without a real picker gesture.
    window.__engine = {
        state,
        pickFolder, restoreFolder, importXml,
        setRootHandleForTest: function (handle, name) {
            attachFolder(handle, name || handle.name || 'test');
            return true;
        },
        setXmlHandleForTest: function (handle) {
            xmlFileHandle = handle;
            return true;
        },
        loadLibraryFromDb, searchLibrary, loadTrack,
        resolver: function () { return resolver; },
        initServerLink, applyServerCommands, applyServerRequests,
        handleAcceptRequest, findVersions, openVersionDialog, closeVersionDialog,
        pickVersion, lookupRememberedPick, ackPendingRequest, dismissPendingRequest,
        setPendingReason, searchVersions, foldPlayerText, updateVersionListFromSearch,
        singerCapError,
        syncBody, catalogForPush, backupForPush,
        loadSongbookFromDb, uploadSongbookFile, clearSongbook, updateSongbookStatus,
        setFiller, startFillerTrack, writeBackXml, restoreBackup,
        backupNow, resumePlayback, bumpCatalogVersion,
        loadOverlays, saveOverlays, migrateLogoOverlay, broadcastOverlays,
        resolveVenueId, migrateVenueSettings, updateSingerMirror,
        saveSetting, setFillerStatus, fadeOutFiller, autoMusicOn,
        isFillerCurrent, onTrackEnded,
        setFillerFolderHandleForTest: function (handle, name) {
            attachFillerFolder(handle, name || handle.name || 'test');
            return true;
        },
        getFillerFiles: () => fillerFiles,
        pickFillerFolderFile,
        getFadeLevel: () => fadeLevel,
        getSpotifyFadeLevel: () => spotifyFadeLevel,
        spotify: {
            buildAuthUrl: (opts) => window.KaraokeSpotify.buildAuthUrl(opts),
            exchangeCode: (opts) => window.KaraokeSpotify.exchangeCode(opts),
            challengeFor: (v) => window.KaraokeSpotify.challengeFor(v),
            link: linkSpotify, unlink: unlinkSpotify,
            startFiller: startSpotifyFiller, pauseFiller: pauseSpotifyFiller,
            refreshPlaylists: refreshSpotifyPlaylists,
            getTokens: () => state.spotifyTokens,
            getProfile: () => state.spotifyProfile,
            isPremium: spotifyPremiumOk,
            isPlaying: () => state.spotifyFillerPlaying,
            setTokensForTest: (tokens) => { state.spotifyTokens = tokens; updateSpotifyUI(); return true; },
            setProfileForTest: (profile) => { state.spotifyProfile = profile; updateSpotifyUI(); return true; }
        }
    };
}

init().catch(e => {
    setStatus('Player failed to start: ' + (e && e.message ? e.message : e));
});
