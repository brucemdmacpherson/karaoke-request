// Karaoke Player (browser-only engine), operator window.
// No server, no install: this page IS the player. It runs in a
// Chrome tab, reads the LYRX database.xml and the song files
// straight from the karaoke folder Bruce picks (File System Access
// API), plays CDG (mp3+g) and video from File handles via blob
// URLs, pitch shifts with SoundTouch (rendered ahead into a
// buffer at load, never in real time; see renderPitchBuffer),
// and drives the singer display window over a BroadcastChannel.
// The library lives in IndexedDB; the folder handle is retained
// there too, so the folder re-attaches night to night without a
// new picker. Closing the tab ends the session; nothing runs in
// the background.
// Reuses the Node player's browser code: cdg.js (CDG decoder),
// vendor/soundtouch.js (pitch render), vendor/jszip.min.js (zip CDG),
// lrc.js (synced lyrics), ticker.js (singer ticker), and the
// queue/rotation rules (lib/queue.js). vendor/zip-native.min.js
// (zip.js) is the Deflate64 fallback zip reader, lazy-loaded by
// openZipArchive only when JSZip refuses an archive. Server-only
// features are not here: no request-server sync, no Spotify, no
// stems, no key detection, no filler. Those are future phases.
import { SoundTouch, SimpleFilter, WebAudioBufferSource } from './vendor/soundtouch.js';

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
const KeyName = window.KaraokeKeyName;
const Picker = window.KaraokePicker;
const PickerUi = window.KaraokePickerUi;
const FallbackSync = window.KaraokeFallbackSync;
const Waveform = window.KaraokeWaveform;
const AudioEndLib = window.KaraokeAudioEnd || null;
const AddTracks = window.KaraokeAddTracks;
const AnalysisLib = window.KaraokeAnalysis || null;
const StallWatchLib = window.KaraokeStallWatch || null;
const DriveLibrary = window.KaraokeDriveLibrary;

// --- state -------------------------------------------------------------
const state = {
    library: [],            // track records from IndexedDB (with _hay)
    libraryById: new Map(),
    queue: null,            // KaraokeQueue instance (its state.nowPlaying is the source of truth)
    pitch: 0,
    volume: 0.5,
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
    historyOutbox: [],      // v3.9.57: attach-based history events waiting for the server to ack (mirrored in the library DB)
    linkAuthed: false,      // an admin token is available
    backupVersion: 0,       // revision of the backup snapshot
    backupDirty: false,     // library changed since the last backup push
    lastBackupPushAt: 0,
    filler: false,          // filler-music mode (random audio tracks when nothing is queued)
    fillerStatus: '',       // what the filler is doing, or why it did not start; pushed to the dashboard
    fillerStopLatch: false, // v3.9.57: a manual Stop filler sets this; auto-start stays off until a karaoke track ends (or the tab reloads)
    fillerDeck: null,       // the local filler playing on its own audio path (its own context/gain/source; see the filler deck above playFillerFile). Null whenever local filler is not sounding; the karaoke slot (state.current) never holds a filler track any more.
    overlays: [],            // video overlays for the singer display (v3.9.5, LYRX-style)
    // --- Spotify filler (v3.9.6, PKCE, no secret) ------------------
    spotifyTokens: null,     // {accessToken, refreshToken, expiresAt} from IndexedDB ('meta' store)
    spotifyProfile: null,    // {displayName, email, product} from the Web API
    spotifyProfileError: '', // why the last profile read failed (v3.9.120), for the log and the filler gate's reason
    spotifyPlayer: null,     // KaraokeSpotify SDK wrapper (null until connected)
    spotifyDeviceId: null,
    spotifyFillerPlaying: false,  // a Spotify track is the current filler
    spotifyPauseIntentional: false, // the pause came from us (yield/stop), not the user/app
    spotifyLastTrackUri: '',  // current Spotify track, to spot track changes
    spotifyPlayConfirmAt: 0,  // ms stamp of a filler fire awaiting its first playing state report (0 = none)
    spotifyFillerLabel: ''   // playlist/source name of the running Spotify filler; shown small under the now line while it plays
};

let audioCtx = null, gainNode = null, analyserNode = null;
let analyserBuf = null; // reused time-domain scratch buffer for the silence check (v3.9.29)
// Buffered playback (Dec 9, 2026): the karaoke track plays
// through a plain AudioBufferSourceNode, never through a
// real-time processing chain. playNode is the live source node;
// the position clock is playStartOffset (the track position the
// node started at) plus the audio context clock's advance since
// playStartCtxTime. A pitch shift is rendered into a buffer
// ahead of playback (renderPitchBuffer / preparePlayBuffer), so
// no SoundTouch instance and no ScriptProcessor ever sits in
// the play path, at pitch 0 or shifted.
let playNode = null;
let playStartCtxTime = 0;
let playStartOffset = 0;
let pitchSwapPromise = null; // a mid-track pitch re-render in flight (applyPitch)
let startRenderGen = 0;      // supersedes a deferred startAtAfterRender
let decoder = window.CdgDecoder.createDecoder();
let lastCdgPacket = 0;
let singerWindow = null;
let editingTrackId = null;

// Stage elements (module scripts run after the DOM is parsed, so
// these exist at load time).
const cdgCanvas = $('cdgCanvas');
const cdgCtx = cdgCanvas.getContext('2d');
const videoEl = $('videoEl');

// v3.9.26: a video track whose audio could not be decoded has no
// audio pipeline, so its end was only seen by tick()'s video
// branch, which never runs while the tab is hidden
// (requestAnimationFrame is paused). The element's own 'ended'
// event fires regardless of tab visibility. It only advances such
// a track; audio-driven tracks are handled by the pipeline
// callback, and the onTrackEnded guard dedupes any overlap.
videoEl.addEventListener('ended', () => {
    if (state.current && state.current.kind === 'video' && !state.current.audioBuffer) onTrackEnded();
});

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
// v3.9.41: URI of the Spotify filler track last heard. A plain
// play of the same playlist context starts it from the top
// again, so a manual restart replayed the track that was playing
// when the filler stopped. Remembering the URI across Stop/Start
// (pauseSpotifyFiller deliberately does NOT clear it) lets the
// restart skip past it. Updated whenever the SDK reports a track
// while the filler is playing; local filler has its own
// last-file guard above and needs no equivalent.
let lastSpotifyFillerTrackUri = '';

const SESSION_QUEUE_KEY = 'karaoke-browser-player-queue-v1';

// The shared formatter (lib/timefmt.js, Dec 14, 2026
// consolidation); the inline body stays as the fallback for
// the Node test harnesses that extract this page's functions
// without the lib loaded.
function fmtTime(s) {
    if (window.KaraokeTimefmt) return window.KaraokeTimefmt.formatTime(s);
    if (!isFinite(s) || s < 0) s = 0;
    const m = Math.floor(s / 60), sec = Math.floor(s % 60);
    return m + ':' + String(sec).padStart(2, '0');
}

function setStatus(text) { $('statusLine').textContent = text; }

// --- In-page notices and confirmations (Dec 8, 2026) ---
// Bruce's standing rule: no native browser dialogs anywhere
// in the app. A native dialog blocks the renderer main
// thread the karaoke audio path shares, which is exactly
// the stutter Bruce isolated to dialog moments on Dec 8.
// The player's two yes/no questions (restore the library
// from the server backup, clear the whole queue) go through
// askPlayerConfirm, an in-page modal; informational messages
// use the status line as before, or showPlayerNotice for a
// transient banner. Since the Dec 14, 2026 consolidation the
// banner and the modal are the shared lib/notice.js and
// lib/confirm.js components — one instance per page, shared
// with the overlay editor (overlays.js asks through the same
// KaraokeConfirm.shared instance) instead of the two stacked
// copies this page used to carry.
const playerNotice = window.KaraokeNotice
    ? window.KaraokeNotice.create({ theme: 'plain', position: 'top', id: 'playerNotice', duration: 5000 })
    : null;
function showPlayerNotice(message, isError) {
    if (!playerNotice) { setStatus(message); return; }
    playerNotice.show(message, isError);
}
const playerDialog = window.KaraokeConfirm
    ? window.KaraokeConfirm.shared({ theme: 'plain', zIndex: 230 })
    : null;
function askPlayerConfirm(message) {
    if (!playerDialog) return Promise.resolve(false);
    return playerDialog.askConfirm(message);
}
function setFolderStatus(text) { $('folderLine').textContent = text; }

// --- audio ---------------------------------------------------------------
const AudioDeviceLib = window.KaraokeAudioDevice || null;
const PermissionsLib = window.KaraokePermissions || null;

// The saved karaoke output device ('' = the system default).
// A global setting: one machine's hardware, persisted with
// the other machine-level settings (see DEFAULT_SETTINGS).
function savedKaraokeOutputDeviceId() {
    const v = state.settings && state.settings.karaokeOutputDeviceId;
    return typeof v === 'string' ? v : '';
}

// The karaoke context, created FOR the saved output device
// (Dec 8, 2026): when a device is chosen, the context is
// constructed with that sink (the AudioContext sinkId
// option), so the context's sample rate is the device's own
// rate and decoded buffers are resampled once, by the
// decoder, to that rate; nothing downstream re-resamples,
// which is what colored the audio on the USB path. The plain
// construction is the fallback when the browser does not know
// the option or rejects it; applyKaraokeOutputDevice then
// aligns the sink on the built context where it can.
function createKaraokeAudioContext() {
    const AC = window.AudioContext || window.webkitAudioContext;
    const id = savedKaraokeOutputDeviceId();
    if (id) {
        try { return new AC({ sinkId: id }); } catch (e) { /* plain construction below */ }
    }
    return new AC();
}

function ensureAudio() {
    if (!audioCtx) {
        audioCtx = createKaraokeAudioContext();
        gainNode = audioCtx.createGain();
        // The same guarded gain computation applyGain
        // maintains (see there for the guard's reason).
        gainNode.gain.value = (typeof karaokeGainValue === 'function')
            ? karaokeGainValue() : state.volume * fadeLevel;
        gainNode.connect(audioCtx.destination);
        // v3.9.29: silence / dead-air cutover. The analyser sits
        // between the playback node and the gain stage, so it
        // measures the decoded track audio itself: the volume
        // slider and the fades (which act on the gain stage
        // after it) cannot fool the measurement, and it is a
        // pass-through, so nothing audible changes.
        analyserNode = audioCtx.createAnalyser();
        analyserNode.fftSize = 2048;
        analyserBuf = new Uint8Array(analyserNode.fftSize);
        analyserNode.connect(gainNode);
    }
    if (audioCtx.state === 'suspended') audioCtx.resume();
    // v3.9.121 (Dec 27, 2026): sample the output-device latency
    // term from the live context here too, not only when the
    // device is applied. The browser reports outputLatency
    // asynchronously as the output path settles, so a value
    // frozen at warm-up can be the not-yet-settled sample for
    // the whole session (see startAt for the full story).
    refreshKaraokeDeviceLatency();
    return audioCtx;
}

// --- karaoke output device (Dec 8, 2026) --------------------------------
// Bruce runs show audio through a USB device because the
// machine's headphone jack risks line noise in a venue; all
// earlier testing used the built-in output, so the USB path
// was first exercised live on Dec 8, 2026, and it showed two
// gaps: the device added output latency the fixed sync base
// did not cover (he hand-set the system sync slider to
// +500 ms against the +200 ms base), and a sample-rate fight
// gave the audio subtle wrong inflections. The fix, per
// Bruce: a default audio device dropdown in the player
// settings, tied to the karaoke track only (the Spotify
// filler and the local filler deck keep their own paths and
// are never routed by it). The choice persists per machine;
// the context is built on the device (createKaraokeAudio-
// Context above); the device's reported latency folds into
// the lyric sync automatically (effectiveSyncOffsetMs); a
// device that disappears falls back to the default output
// with a log line, never into a dead sink; and where the
// browser cannot route audio at all, the control disables
// with an in-page note. No native dialogs anywhere here.

let karaokeDeviceList = []; // [{deviceId, label}] from the last enumeration
// Whether any enumeration has succeeded yet. The fallback
// for a vanished saved device may only fire on a KNOWN list:
// before the first enumeration (or after one that failed),
// an empty list means "unknown", not "the device is gone".
let karaokeDeviceListKnown = false;
// The chosen device's reported output latency, folded into
// the lyric sync by effectiveSyncOffsetMs. Refreshed when
// the context is built and whenever the device is applied,
// and (v3.9.121) re-sampled at every playback start and
// periodically while a track plays, because the browser's
// reported latency settles asynchronously after the context
// is built and can change with the output path.
let karaokeDeviceLatencyMs = 0;
// v3.9.121: context-clock time of the last in-play latency
// re-sample (see tick), so the refresh stays throttled.
let lastLatencyRefreshCtxTime = 0;

function refreshKaraokeDeviceLatency() {
    // The fold-in exists to compensate for the chosen routed
    // device; where the browser cannot route audio at all, no
    // device latency is folded in and the sync stays the base
    // alone (the pre-device-surface behaviour, pinned by
    // tests/output-device.test.js).
    const ms = (AudioDeviceLib && karaokeOutputSupported()) ? AudioDeviceLib.deviceLatencyMs(audioCtx) : 0;
    if (ms !== karaokeDeviceLatencyMs) {
        karaokeDeviceLatencyMs = ms;
        loadLog('output device latency', ms > 0
            ? 'the karaoke output reports ' + ms + ' ms of latency; the lyric sync compensates for it automatically, underneath the base and the two sync sliders'
            : 'the karaoke output reports no extra latency; the lyric sync device compensation is 0 ms');
    }
    return karaokeDeviceLatencyMs;
}

function karaokeOutputSupported() {
    if (!AudioDeviceLib) return false;
    if (!AudioDeviceLib.enumerationSupported(typeof navigator !== 'undefined' ? navigator : null)) return false;
    // Probe the live context when one exists; before the
    // first ensureAudio, the constructor's prototype carries
    // the same setSinkId the instances get.
    const probe = audioCtx || (window.AudioContext ? window.AudioContext.prototype : null);
    return AudioDeviceLib.sinkSelectionSupported(probe);
}

async function refreshOutputDeviceList() {
    if (!AudioDeviceLib || !AudioDeviceLib.enumerationSupported(typeof navigator !== 'undefined' ? navigator : null)) {
        karaokeDeviceList = [];
        paintOutputDeviceUI();
        return;
    }
    let devices = null;
    try { devices = await navigator.mediaDevices.enumerateDevices(); } catch (e) { devices = null; }
    if (devices) {
        karaokeDeviceList = AudioDeviceLib.outputDevices(devices);
        karaokeDeviceListKnown = true;
    }
    paintOutputDeviceUI();
}

function paintOutputDeviceUI() {
    const sel = $('karaokeOutputDeviceSel');
    if (!sel) return;
    const note = $('karaokeOutputDeviceNote');
    const supported = karaokeOutputSupported();
    const saved = savedKaraokeOutputDeviceId();
    // Options: the system default first, then the enumerated
    // outputs. A saved device the machine no longer has stays
    // listed, marked as not connected, so the saved choice is
    // visible instead of silently reading as the default; the
    // audible fallback happens in applyKaraokeOutputDevice,
    // with its log line.
    sel.innerHTML = '';
    const def = document.createElement('option');
    def.value = '';
    def.textContent = 'System default';
    sel.appendChild(def);
    let savedListed = !saved;
    for (const d of karaokeDeviceList) {
        const opt = document.createElement('option');
        opt.value = d.deviceId;
        opt.textContent = d.label;
        sel.appendChild(opt);
        if (d.deviceId === saved) savedListed = true;
    }
    if (saved && !savedListed) {
        const opt = document.createElement('option');
        opt.value = saved;
        opt.textContent = 'Saved device (not connected)';
        sel.appendChild(opt);
    }
    sel.value = saved;
    sel.disabled = !supported;
    if (note) {
        note.textContent = supported
            ? 'Karaoke tracks and local (folder) filler play through this device; the karaoke device\'s latency is folded into the lyric sync automatically. Spotify filler always uses the system default: the Spotify player runs in its own frame and cannot be routed.'
            : 'This browser cannot choose an output device, so karaoke tracks and filler use the system default output.';
    }
    updateDeviceUnlockUI();
    // The Device trim slider belongs to the selected device:
    // repaint it whenever the dropdown is (re)painted, so a
    // device switch or a refreshed list shows that device's
    // saved trim (updateSyncUI reads the selection fresh).
    updateSyncUI();
}

// Route the karaoke context to the saved device (or back to
// the default), and refresh the latency the sync folds in.
// On a clear stage the context is REBUILT on the chosen sink
// when it is not already there, so its sample rate is the
// device's own rate; with a track on stage the live context
// is rerouted in place and the rate-matched rebuild waits
// for the next clear stage. A saved device that is not
// connected falls back to the default output with a log
// line; the saved choice itself is kept, so replugging the
// device restores it (see handleOutputDeviceChange).
async function applyKaraokeOutputDevice(reason) {
    if (!karaokeOutputSupported()) {
        if (reason) loadLog('output device not applied', 'this browser cannot route the karaoke audio to a chosen device; the system default output is used');
        return false;
    }
    // v3.9.101: the local filler deck follows the same
    // device (applyFillerOutputDevice, by the deck code);
    // every re-apply path funnels through here.
    await applyFillerOutputDevice();
    const id = savedKaraokeOutputDeviceId();
    let target = id;
    if (id && karaokeDeviceListKnown && !karaokeDeviceList.some(d => d.deviceId === id)) {
        target = '';
        loadLog('output device fallback', 'the saved output device is not connected; the karaoke output fell back to the system default (the saved choice is kept and returns when the device does)');
    }
    if (!audioCtx) return true; // nothing built yet: createKaraokeAudioContext applies the choice at construction
    const stageClear = !state.current && !state.playing && !state.loadingQueueId;
    try {
        if (stageClear && (audioCtx.sinkId || '') !== target) {
            const old = audioCtx;
            audioCtx = null; gainNode = null; analyserNode = null; analyserBuf = null;
            try { await old.close(); } catch (e) {}
            ensureAudio();
            // The rebuilt context was constructed for the
            // SAVED device; when the target is the fallback
            // (a saved device that is gone), align it to the
            // default explicitly.
            if ((audioCtx.sinkId || '') !== target) await audioCtx.setSinkId(target);
        } else if ((audioCtx.sinkId || '') !== target) {
            await audioCtx.setSinkId(target);
            loadLog('output device rerouted', 'the karaoke output moved to ' + (target ? 'the chosen device' : 'the system default') + ' on the live context; the sample-rate-matched rebuild happens at the next clear stage');
        }
    } catch (e) {
        loadLog('output device fallback', 'routing the karaoke output failed (' + (e && e.message ? e.message : e) + '); the system default output is used');
        try { if (audioCtx && typeof audioCtx.setSinkId === 'function') await audioCtx.setSinkId(''); } catch (e2) {}
    }
    refreshKaraokeDeviceLatency();
    return true;
}

async function setKaraokeOutputDevice(deviceId) {
    const id = typeof deviceId === 'string' ? deviceId : '';
    await saveSetting('karaokeOutputDeviceId', id);
    await applyKaraokeOutputDevice('settings change');
    paintOutputDeviceUI();
    const found = karaokeDeviceList.find(d => d.deviceId === id);
    loadLog('output device set', 'karaoke tracks now play through ' +
        (id === '' ? 'the system default' : (found ? found.label : 'the chosen device')) +
        (audioCtx ? '; sampleRate=' + audioCtx.sampleRate + ' Hz' : ''));
}

// The machine's device set changed (a USB device plugged or
// unplugged): re-list, then re-apply. A replugged saved
// device takes the output back; a vanished one falls back
// inside applyKaraokeOutputDevice, with its log line.
async function handleOutputDeviceChange() {
    await refreshOutputDeviceList();
    await applyKaraokeOutputDevice('device change');
    paintOutputDeviceUI();
    paintPermissionsPanel();
}

// --- permissions (Dec 9, 2026) -------------------------------------------
// Bruce's directive: "we need to code all the permissions
// we're using to ask for permission." The audit (see
// lib/permissions.js) found four permission-gated
// capabilities in the player: the microphone (never
// recorded; Chrome unlocks the audio OUTPUT device list
// only for a page allowed to use it), audio output
// selection itself, and the two File System Access folder
// handles (karaoke drive, filler folder). The Settings
// panel lists all four with their state and their ask.
//
// The live bug this fixes first (Dec 9, 2026): the Output
// device dropdown showed only "System default" on Bruce's
// machine, which has eight outputs, because the page had
// never held microphone permission and Chrome therefore
// handed enumerateDevices nothing but the default entry.
// The unlock below asks, with the explanation shown in the
// page first, stops the mic the moment the list is read,
// and re-lists: the devices then arrive WITH their names
// ("Realtek USB2.0 Audio"), which also retires the "Output
// N" placeholder naming from the Dec 8 build.

let micPermissionState = 'unknown'; // granted | prompt | denied | unsupported | unknown
let micPermissionWatchAttached = false;
let permissionRowsCache = [];
let deviceUnlockBoxOpen = false;

async function refreshMicPermissionState() {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices ||
        typeof navigator.mediaDevices.getUserMedia !== 'function') {
        micPermissionState = 'unsupported';
        return micPermissionState;
    }
    try {
        if (navigator.permissions && typeof navigator.permissions.query === 'function') {
            const st = await navigator.permissions.query({ name: 'microphone' });
            if (st && typeof st.state === 'string') {
                micPermissionState = st.state;
                if (!micPermissionWatchAttached && typeof st.addEventListener === 'function') {
                    micPermissionWatchAttached = true;
                    st.addEventListener('change', () => {
                        micPermissionState = st.state;
                        updateDeviceUnlockUI();
                        paintPermissionsPanel();
                    });
                }
            }
        }
    } catch (e) { /* no queryable state: stays unknown until an ask answers it */ }
    return micPermissionState;
}

// The device list is locked when the browser can route
// audio and enumerate, the last enumeration still holds
// nothing beyond the default, and the microphone has not
// been allowed: exactly the state where the dropdown can
// only offer "System default" and the unlock can help.
function deviceListLocked() {
    return karaokeOutputSupported() && karaokeDeviceList.length === 0 && micPermissionState !== 'granted';
}

function updateDeviceUnlockUI() {
    const btn = $('showAudioDevicesBtn');
    if (!btn) return;
    btn.style.display = (deviceListLocked() && !deviceUnlockBoxOpen) ? '' : 'none';
}

function beginDeviceUnlock() {
    const box = $('deviceUnlockBox');
    if (!box) return;
    const text = $('deviceUnlockText');
    if (text && PermissionsLib) text.textContent = PermissionsLib.MIC_UNLOCK_EXPLANATION;
    const status = $('deviceUnlockStatus');
    if (status) status.textContent = '';
    deviceUnlockBoxOpen = true;
    box.style.display = '';
    updateDeviceUnlockUI();
}

function cancelDeviceUnlock() {
    deviceUnlockBoxOpen = false;
    const box = $('deviceUnlockBox');
    if (box) box.style.display = 'none';
    updateDeviceUnlockUI();
}

// The ask itself: getUserMedia purely to unlock the
// device list, every track stopped the moment the call
// returns, then a fresh enumeration. Denial is a state,
// not an error: the in-page status says the list stays
// limited and the Permissions panel is the retry path
// (and a blocked grant can only be lifted in the
// browser's site settings).
async function requestMicForDeviceList() {
    cancelDeviceUnlock();
    if (typeof navigator === 'undefined' || !navigator.mediaDevices ||
        typeof navigator.mediaDevices.getUserMedia !== 'function') {
        micPermissionState = 'unsupported';
        loadLog('audio device list unlock unavailable', 'this browser cannot ask for the microphone, so the audio output list stays limited to System default');
        paintPermissionsPanel();
        return false;
    }
    let stream = null;
    try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
        micPermissionState = 'denied';
        loadLog('audio device list unlock denied', 'microphone access was not allowed, so the audio output list stays limited to System default; allow the microphone for this site to see every output device');
        deviceUnlockBoxOpen = true;
        const box = $('deviceUnlockBox');
        if (box) box.style.display = '';
        const status = $('deviceUnlockStatus');
        if (status) status.textContent = 'The microphone was not allowed, so the device list is still limited to System default. You can try again here, or allow it later from the Permissions list in Settings.';
        updateDeviceUnlockUI();
        paintPermissionsPanel();
        return false;
    }
    if (stream && typeof stream.getTracks === 'function') {
        for (const t of stream.getTracks()) { try { t.stop(); } catch (e) {} }
    }
    micPermissionState = 'granted';
    await refreshOutputDeviceList();
    loadLog('audio device list unlocked', 'the microphone was allowed and switched straight back off; Chrome now lists ' + karaokeDeviceList.length + ' audio output device(s) for the dropdown');
    updateDeviceUnlockUI();
    paintPermissionsPanel();
    return true;
}

// The panel's states, collected fresh at every paint:
// the microphone from the Permissions API, the output
// routing from support (plus the speaker-selection query
// where the browser answers it), and each folder from its
// retained handle (no handle: not picked yet).
async function collectPermissionStates() {
    await refreshMicPermissionState();
    let outputState = 'unsupported';
    if (karaokeOutputSupported()) {
        outputState = 'granted';
        try {
            if (typeof navigator !== 'undefined' && navigator.permissions &&
                typeof navigator.permissions.query === 'function') {
                const st = await navigator.permissions.query({ name: 'speaker-selection' });
                if (st && typeof st.state === 'string') outputState = st.state;
            }
        } catch (e) { /* browsers without the name: support is the state */ }
    }
    let karaokeState = 'not-set';
    if (rootHandle) {
        try { karaokeState = await rootHandle.queryPermission({ mode: 'read' }); }
        catch (e) { karaokeState = 'unknown'; }
    }
    let fillerState = 'not-set';
    if (fillerHandle) {
        try { fillerState = await fillerHandle.queryPermission({ mode: 'read' }); }
        catch (e) { fillerState = 'unknown'; }
    }
    return { microphone: micPermissionState, output: outputState, karaokeFolder: karaokeState, fillerFolder: fillerState };
}

async function paintPermissionsPanel() {
    try {
        const host = $('permissionsList');
        if (!host || !PermissionsLib) return permissionRowsCache;
        const rows = PermissionsLib.buildRows(await collectPermissionStates());
        permissionRowsCache = rows;
        host.innerHTML = '';
        for (const row of rows) {
            const div = document.createElement('div');
            div.className = 'field';
            const label = document.createElement('label');
            label.textContent = row.title + ' — ' + row.stateLabel;
            div.appendChild(label);
            const p = document.createElement('p');
            p.className = 'hint';
            p.textContent = row.purpose;
            div.appendChild(p);
            if (row.canAsk) {
                const b = document.createElement('button');
                b.type = 'button';
                b.textContent = row.askLabel;
                b.setAttribute('data-perm-ask', row.id);
                div.appendChild(b);
            }
            host.appendChild(div);
        }
        return rows;
    } catch (e) {
        return permissionRowsCache;
    }
}

// One entry point for the panel's Allow buttons: each ask
// runs the flow that already exists for that permission
// (the unlock above, the folders' pick/reconnect flows),
// then the panel repaints with the new state.
async function askPermission(id) {
    if (id === 'microphone') {
        await requestMicForDeviceList();
    } else if (id === 'karaoke-folder') {
        if (rootHandle) await reconnectFolder(); else await pickFolder();
    } else if (id === 'filler-folder') {
        if (fillerHandle) await reconnectFillerFolder(); else await pickFillerFolder();
    }
    return paintPermissionsPanel();
}

// --- fades (v3.9.12) ---------------------------------------------------------
// Filler music fades in when it starts and fades out when it
// stops, instead of cutting in and out abruptly. Local audio
// ramps the Web Audio gain (the player's volume slider is the
// full level; the fade is a multiplier on it). Spotify ramps
// the Web Playback SDK volume in small steps. One generation
// counter cancels a fade when a newer one starts, so a quick
// Stop then Play never leaves the volume stuck halfway.
// Two durations (v3.9.27): FADE_MS is the plain fade for
// starting filler from silence and stopping it to silence.
// CROSSFADE_MS is the longer crossfade between consecutive
// songs: when a track ends and the next song or filler starts,
// or when filler gives way to the next singer, the transition
// runs over CROSSFADE_MS. Local audio used to share one
// gain stage and one generation counter, so the crossfade
// was sequential, not a sample-level overlap: the side that
// still had audio faded over CROSSFADE_MS, and when the
// outgoing track had already ended the incoming one faded in
// over CROSSFADE_MS. The filler now runs on its own audio
// path (the filler deck: its own context, gain and fade
// counter), so at a silence-onset transition the filler fade
// and the karaoke track's last audible seconds genuinely
// overlap; the sequential shape remains only where a singer
// takes the stage from the filler or vice versa.
// PLAY_FADE_MS (v3.9.43) is the filler fade-out when the host
// EXPLICITLY starts a singer's song (dashboard Play, Next, the
// player Play button). The 6 s crossfade is the automatic
// song-to-song transition; making an explicit Play wait it out
// before the song even started loading put ~6 s of dead air
// between the click and the music. A 1 s fade is still a smooth
// handover, and the song starts about a second after the click.
// Automatic transitions (a song ending, filler ending) keep
// CROSSFADE_MS.
const FADE_MS = 3000;
const CROSSFADE_MS = 6000;
const PLAY_FADE_MS = 1000;
const FADE_STEP_MS = 50;
let fadeLevel = 1;          // local gain multiplier, 0..1
let spotifyFadeLevel = 1;   // Spotify volume multiplier, 0..1
// One generation counter per ramp family (Dec 5, 2026): the
// two used to share fadeGen, so a karaoke-side (local) fade
// starting during a Spotify fade-in silently superseded the
// Spotify ramp (rampTo returns false, the fire-and-forget
// caller swallows it) and stranded the SDK volume at ~0 with
// no log and no recovery: the filler had "started" and never
// became audible. Separate counters keep each family's fades
// its own; cancelFade still bumps both, because it restores
// both levels to 1 outright.
const fadeGen = { n: 0 };        // karaoke audio ramps
const spotifyFadeGen = { n: 0 }; // Spotify volume ramps
// The local filler deck has a third counter of its own
// (localFillerFadeGen, with the deck below): its fades are
// independent of both families above.

// --- per-track volume trim (lib/trackvolume.js) ---------------------------
// Bruce (Dec 8, 2026): a third volume bar for the loaded track
// itself, saved on the track's record, because not all tracks
// are gained the same. The record carries `trackVolume`, a
// gain multiplier 0..2 (absent = 1, the track's own recorded
// level); the slider presents it as a plain 0..100 bar whose
// middle (50) is unity and whose right end is 200% (the lib
// holds the mapping). The trim multiplies ONLY the karaoke
// gain stage: the filler paths (the Spotify SDK volume, the
// local filler deck's own gain) never read it, and the
// overall volume's behavior is unchanged.
const TrackVolumeLib = window.KaraokeTrackVolume || null;
function clampTrackVolumeGain(v) {
    return TrackVolumeLib ? TrackVolumeLib.clampGain(v)
        : (isFinite(Number(v)) ? Math.max(0, Math.min(2, Number(v))) : 1);
}
function clampTrackVolumePosition(pos) {
    return TrackVolumeLib ? TrackVolumeLib.clampPosition(pos)
        : (isFinite(Number(pos)) ? Math.max(0, Math.min(100, Math.round(Number(pos)))) : 50);
}
function trackVolumeGainOf(track) {
    return TrackVolumeLib ? TrackVolumeLib.gainOf(track)
        : clampTrackVolumeGain(track ? track.trackVolume : undefined);
}
function trackVolumeGainForPosition(pos) {
    return TrackVolumeLib ? TrackVolumeLib.gainForPosition(pos)
        : clampTrackVolumePosition(pos) * 2 / 100;
}
function trackVolumePositionForGain(gain) {
    return TrackVolumeLib ? TrackVolumeLib.positionForGain(gain)
        : Math.round(clampTrackVolumeGain(gain) * 50);
}
// The loaded track's trim, mirroring trackSyncOffsetMs: the
// current holder's seeded (or freshly dragged) value first,
// the library record behind it, unity when there is no
// library track on stage (nothing loaded, filler, or a
// manually picked file).
function currentTrackVolumeGain() {
    const c = state.current;
    if (!c) return 1;
    if (typeof c.trackVolumeGain === 'number') return clampTrackVolumeGain(c.trackVolumeGain);
    const track = (c.trackId && state.libraryById) ? state.libraryById.get(c.trackId) : null;
    return trackVolumeGainOf(track);
}
// The one karaoke gain computation: overall volume x the
// loaded track's trim x the karaoke fade. ensureAudio seeds
// a fresh context with it and applyGain maintains it.
function karaokeGainValue() {
    return state.volume * currentTrackVolumeGain() * fadeLevel;
}

function applyGain() {
    // The karaoke path's gain: the karaoke volume, the loaded
    // track's trim, and the karaoke fade, nothing else. Local
    // filler used to play through this gain too (v3.9.28
    // multiplied the filler volume in when the current track
    // was a filler pseudo item); it now has its own context
    // and gain (the filler deck, see applyFillerGain), so a
    // karaoke fade can never duck the filler and the filler
    // volume never touches a singer's track.
    // Guarded: several test harnesses extract applyGain on
    // its own, without the trim helpers in scope; there the
    // gain is the pre-trim product, which is also the truth
    // whenever no track is loaded.
    if (gainNode) gainNode.gain.value = (typeof karaokeGainValue === 'function')
        ? karaokeGainValue() : state.volume * fadeLevel;
}

// v3.9.52: every volume slider gets a percentage readout next
// to it (the karaoke volume, and both copies of the filler
// volume), so the host can see the level without guessing from
// the slider position. Called wherever a slider is (re)applied:
// applySettingsToUI paints all three, and the karaoke slider's
// own input handler refreshes its readout as it moves.
function updateVolumeLabels() {
    const setPct = (id, level) => {
        const el = $(id);
        if (el) el.textContent = Math.round(Math.max(0, Math.min(1, level)) * 100) + '%';
    };
    setPct('volumeValue', state.volume);
    setPct('fillerVolumeValue', fillerVolumeLevel());
    setPct('fillerVolumeValuePlayback', fillerVolumeLevel());
}

// Filler volume drags (Dec 8, 2026): the two filler volume
// sliders used to run the full apply on every input tick:
// saveSetting (an IndexedDB write plus a settings broadcast
// plus a queue broadcast), applySettingsToUI (a repaint of
// the whole settings panel), and the three gain applies.
// Dragging the filler volume while a karaoke track played
// stuttered the karaoke track (Bruce live, Dec 8): a burst
// of main-thread work per tick, on the thread the karaoke
// audio path shares; Spotify's own playback never stuttered
// because it plays through its own element. A drag now
// updates the in-memory value, the other slider copy, and
// the percentage readouts immediately (all cheap), throttles
// the gain applies to about five a second during the drag,
// and persists exactly once, on release (the change event),
// together with a final apply at the released value.
let fillerVolumeApplyTimer = null;

function applyFillerVolumeNow() {
    applyGain();
    applySpotifyVolume();
    applyFillerGain();
}

function onFillerVolumeInput(sourceEl) {
    if (!sourceEl) return;
    const v = Number(sourceEl.value) / 100;
    if (!state.settings) state.settings = {};
    state.settings.fillerVolume = v;
    for (const id of ['fillerVolumeSlider', 'fillerVolumeSliderPlayback']) {
        const el = $(id);
        if (el && el !== sourceEl) el.value = sourceEl.value;
    }
    updateVolumeLabels();
    if (fillerVolumeApplyTimer) return;
    fillerVolumeApplyTimer = setTimeout(() => {
        fillerVolumeApplyTimer = null;
        applyFillerVolumeNow();
    }, 200);
    if (fillerVolumeApplyTimer && typeof fillerVolumeApplyTimer.unref === 'function') fillerVolumeApplyTimer.unref();
}

function onFillerVolumeChange(sourceEl) {
    if (!sourceEl) return;
    if (fillerVolumeApplyTimer) { clearTimeout(fillerVolumeApplyTimer); fillerVolumeApplyTimer = null; }
    if (!state.settings) state.settings = {};
    state.settings.fillerVolume = Number(sourceEl.value) / 100;
    applyFillerVolumeNow();
    saveSetting('fillerVolume', state.settings.fillerVolume);
}

// The ticker size setting as a clean percentage (lib/ticker.js
// owns the range and the default: 50..200, 100 = the size the
// singer display has today). Read through here so the slider,
// its readout, and applySettingsToUI all agree on the value
// even when storage held something out of range.
function tickerSizeLevel() {
    const s = state.settings ? state.settings.tickerSize : undefined;
    return (window.Ticker && Ticker.clampSize) ? Ticker.clampSize(s) : 100;
}

// The percentage readout next to the ticker size slider, kept
// in step wherever the slider is (re)applied, like the volume
// readouts above.
function updateTickerSizeLabel() {
    const el = $('tickerSizeValue');
    if (el) el.textContent = tickerSizeLevel() + '%';
}

// The ticker speed setting as a clean percentage (lib/ticker.js
// owns the range and the default: 50..150, 70 = the deliberately
// slower default pace, because Bruce found the base pace too
// fast). Read through here so the slider, its readout, and
// applySettingsToUI all agree on the value even when storage
// held something out of range, exactly like tickerSizeLevel.
function tickerSpeedLevel() {
    const s = state.settings ? state.settings.tickerSpeed : undefined;
    return (window.Ticker && Ticker.clampSpeed) ? Ticker.clampSpeed(s) : 70;
}

// The percentage readout next to the ticker speed slider, kept
// in step wherever the slider is (re)applied.
function updateTickerSpeedLabel() {
    const el = $('tickerSpeedValue');
    if (el) el.textContent = tickerSpeedLevel() + '%';
}

function applySpotifyVolume() {
    // v3.9.28: Spotify is filler-only, but the filler volume
    // multiplies in only while a Spotify filler track is playing,
    // so a stray call never ducks anything else.
    if (state.spotifyPlayer) state.spotifyPlayer.setVolume(state.volume * (state.spotifyFillerPlaying ? fillerVolumeLevel() : 1) * spotifyFadeLevel).catch(() => {});
}

// Stop any fade in progress and restore full volume. Used when a
// singer's song starts, so a stray fade can never duck it.
function cancelFade() {
    fadeGen.n++;
    spotifyFadeGen.n++;
    fadeLevel = 1;
    spotifyFadeLevel = 1;
    applyGain();
    applySpotifyVolume();
}

// Ramp a level toward target over ms, in FADE_STEP_MS steps.
// Resolves true when done, false when a newer fade superseded
// this one (the generation counter moved on). v3.9.34: the
// progress is measured from the wall clock (elapsed time), not
// from the step count. The player tab usually sits in the
// background behind the dashboard, and Chrome throttles a
// background tab's timers (a 50 ms step can take a second or
// more), so a step-counted ramp crawled: a 3 s fade took a
// minute, the filler sat at ~0 volume while Spotify reported
// playing, and every caller awaiting the fade (the poll round
// included) waited the whole stretched minute. A throttled
// tick now jumps straight to the level its elapsed time calls
// for, so the fade lands within one throttle interval of its
// nominal length instead of stretching step by step.
async function rampTo(get, set, target, ms, gen) {
    const my = ++gen.n;
    const from = get();
    const dur = Math.max(1, ms || 0);
    const startedAt = Date.now();
    for (;;) {
        if (my !== gen.n) return false;
        const p = Math.min(1, (Date.now() - startedAt) / dur);
        set(from + (target - from) * p);
        if (p >= 1) break;
        await new Promise(r => setTimeout(r, FADE_STEP_MS));
    }
    if (my !== gen.n) return false;
    set(target);
    return true;
}

async function fadeLocalTo(target, ms) {
    return rampTo(() => fadeLevel, v => { fadeLevel = v; applyGain(); }, target, ms, fadeGen);
}

async function fadeSpotifyTo(target, ms) {
    return rampTo(() => spotifyFadeLevel, v => { spotifyFadeLevel = v; applySpotifyVolume(); }, target, ms, spotifyFadeGen);
}

// --- silence / dead-air cutover (v3.9.29) ---------------------------------
// The Auto start checkbox (auto music) has exactly one job: start
// the filler when a karaoke track's audio has ended before its
// file has. It never starts a karaoke track.
// v3.9.53: the cutover is an END-OF-TRACK detector only. Karaoke
// tracks commonly begin with silence, and that opening silence
// must never end the song. A silent run counts only when all of
// these are true: the current track has already produced real,
// non-silent audio; its duration is known and finite; and the
// playback position is inside the final
// SILENCE_MIN_REMAINING_S. Sustained silence anywhere earlier in
// the track (including a silent intro, however long) is ignored.
// When those gates pass, the filler starts over the silent tail
// instead of the room sitting in dead air until the duration runs
// out and the host having to press a button. A normal ending
// (sound until the track truly ends) is untouched: no sustained
// end silence, no cutover. Filler must also look startable
// (auto music on and a configured source looking startable), so
// the cutover can never fire with nothing to take over, and it
// never advances the queue by itself: onTrackEnded starts the
// filler first when auto music is on.
// The level is the real output of the SoundTouch pipeline: the
// AnalyserNode (created in ensureAudio) sits between the playback
// node and the gain stage, so it sees the decoded track audio
// before the volume slider and the fades. Silence is an RMS level
// below SILENCE_RMS_THRESHOLD sustained for SILENCE_CUTOVER_MS
// (a single quiet sample, or a brief gap between phrases, does
// not trigger it). The check runs from tick() while the tab is
// visible and from a 500 ms interval (started in init) while it
// is hidden: Chrome pauses requestAnimationFrame for a hidden
// tab, so a tick()-only check would never fire in the background.
// The interval is the honest limit here: a tab playing audio is
// exempt from Chrome's intensive timer throttling, so it stays
// near 500 ms, but if the browser throttles it to ~1 Hz the
// cutover fires up to ~1 s after the sustained silence elapses.
// Only tracks that play through the Web Audio pipeline are
// covered (audioBuffer tracks: CDG, audio, and video tracks
// whose audio was decoded). A video track with no decoded audio
// plays through the video element, past the analyser, so its
// silent tail is not cut over.
const SILENCE_MIN_REMAINING_S = 20; // only silence inside this final window can cut over
const SILENCE_CUTOVER_MS = 2500;    // end-window silence must be sustained this long
const SILENCE_RMS_THRESHOLD = 0.01; // RMS level (0..1, about -40 dBFS) below which audio counts as silent
const SILENCE_CHECK_MS = 500;       // how often the hidden-tab interval re-checks
let silenceSinceMs = 0;             // performance.now() when the current eligible silent run began, 0 when not silent
let silenceAudioHeard = false;      // the current track has produced non-silent audio
let silenceCurrentTrack = null;     // the track object the two silence state values belong to
let silenceCheckTimer = null;       // the hidden-tab interval, started once in init()

// RMS level of the audio currently passing through the analyser
// (0 for digital silence, ~1 for full scale). Null when the
// analyser does not exist yet (no audio has been set up).
function analyserRms() {
    if (!analyserNode || !analyserBuf) return null;
    analyserNode.getByteTimeDomainData(analyserBuf);
    let sum = 0;
    for (let i = 0; i < analyserBuf.length; i++) {
        const v = (analyserBuf[i] - 128) / 128;
        sum += v * v;
    }
    return Math.sqrt(sum / analyserBuf.length);
}

// Seconds remaining on the current track, or null unless the
// duration AND the playback position are both known, finite
// numbers and the duration is positive. An unknown duration can
// never prove the track is in its end window, so it can never
// cut over.
function silenceRemainingSeconds(c) {
    if (!c || !c.audioBuffer) return null;
    const duration = Number(c.audioBuffer.duration);
    const position = Number(currentPosition());
    if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(position)) return null;
    return duration - Math.max(0, position);
}

// Does the filler look startable right now, so a cutover has
// something to take over? Auto music must be on. For Spotify the
// account must be linked and Premium; for local filler a folder
// must be attached. Whether an attached folder actually holds
// playable files is only known when startFillerTrack tries (the
// file list is enumerated lazily in the background), so this is
// a looks-startable check, not a guarantee: startFillerTrack's
// own result is the final arbiter inside onTrackEnded, which
// falls back to the next singer when the filler cannot start.
// v3.9.56: the filler mode no longer gates this either; the
// cutover ends the track through onTrackEnded, which arms the
// mode when Auto start is on and a source is configured.
// Dec 8, 2026: WHY the filler does not look startable, named
// as the one specific condition that failed, instead of the
// bundled list the log lines used to print ("auto music off,
// the configured source is not ready, or a load is in flight").
// On Dec 8 the filler refused at 9:38 and 9:43 PM and the log
// could not say which of the three it was, so the failure was
// undiagnosable from the log alone. Returns '' when the filler
// looks startable. The atTrackEnd variant skips the stop
// latch, exactly like fillerStartableAtTrackEnd below: the
// onset replaces the track end, where the latch clears. The
// two boolean checks are this function read as a yes/no, so
// the gates and the log lines can never disagree about why.
function fillerStartBlocker(atTrackEnd) {
    if (!autoMusicOn()) return 'auto music is off';
    if (state.loadingQueueId) return 'a load is in flight';
    if (!atTrackEnd && state.fillerStopLatch) return 'the host stopped the filler in this gap (stop latch)';
    if ((state.settings && state.settings.fillerSource) === 'spotify') {
        if (!state.spotifyTokens) return 'Spotify is not linked';
        // v3.9.120: the two blocking plan states name
        // themselves separately (the old single phrase
        // lumped them, the same lumping that hid the
        // unreported-plan misread). An unreported plan is
        // not a blocker at all: the SDK judges it.
        const plan = spotifyPlanState();
        if (plan === 'free') return 'Spotify reports the linked account as free (playback needs Premium)';
        if (plan === 'unknown') return 'the Spotify profile could not be read';
        return '';
    }
    if (!(fillerFolderAttached && fillerHandle)) return 'no filler folder is attached';
    return '';
}

function fillerLooksStartable() {
    return fillerStartBlocker(false) === '';
}

// The track-end variant of the startable check, used by the
// silence onset and the filler pre-load below: fillerLooks-
// Startable WITHOUT the stop latch. The onset REPLACES the
// natural track end, and the natural end clears the latch
// (onTrackEnded's karaoke branch), so a stop the host pressed
// during THIS track (Bruce live, Dec 5 2026: he stopped the
// filler during Bop To The Top's load, and the latch then
// blocked that song's onset, so the filler only started after
// the track fully unloaded) must not block the onset either.
// Every other gate is unchanged: Auto start on, the
// configured source ready, no load in flight.
function fillerStartableAtTrackEnd() {
    return fillerStartBlocker(true) === '';
}

// One silence sample. Called from tick() (visible tab) and from
// the SILENCE_CHECK_MS interval (hidden tab). The heard-audio
// state is sampled before the filler gate, so audio played while
// filler was not yet startable still proves this track made
// sound. A silent run starts only after that proof AND only
// inside the known end window; every disqualifying sample resets
// the run, so the clock measures one unbroken run of eligible
// end-of-track silence.
function checkSilenceCutover() {
    const c = state.current;
    // Karaoke tracks only, while playing, through the pipeline.
    // A filler track never cuts over: it is the thing the
    // cutover starts.
    if (!c || !c.audioBuffer || !state.playing || isFillerCurrent()) { silenceSinceMs = 0; return; }
    if (c !== silenceCurrentTrack) {
        silenceCurrentTrack = c;
        silenceSinceMs = 0;
        silenceAudioHeard = false;
    }
    const rms = analyserRms();
    if (rms === null) { silenceSinceMs = 0; return; }
    if (rms >= SILENCE_RMS_THRESHOLD) {
        silenceAudioHeard = true;
        silenceSinceMs = 0;
        return;
    }
    // Silence before this track has made any sound is an intro,
    // not an ending, no matter how long it lasts.
    if (!silenceAudioHeard) { silenceSinceMs = 0; return; }
    // Never end a track into silence when there is no filler to
    // take over. fillerLooksStartable already requires auto
    // music (the Auto start checkbox) to be on, so the cutover
    // can never start anything while it is off.
    if (!fillerLooksStartable()) { silenceSinceMs = 0; return; }
    const remaining = silenceRemainingSeconds(c);
    if (remaining === null || remaining > SILENCE_MIN_REMAINING_S) { silenceSinceMs = 0; return; }
    const now = performance.now();
    if (!silenceSinceMs) { silenceSinceMs = now; return; }
    if (now - silenceSinceMs >= SILENCE_CUTOVER_MS) {
        silenceSinceMs = 0;
        onSilenceCutover(true);
    }
}

// The cutover itself: re-check every guard at the moment of
// firing, then end the track exactly as if it had finished.
// onTrackEnded marks it sung, then starts the filler (fading in
// over CROSSFADE_MS) and falls back to the next singer when the
// filler cannot start, so the room never gets dead air from a
// cutover that had nothing to take over. The trackEnding guard
// dedupes this against tick()'s end check and the pipeline end
// callback. v3.9.53: only an end-window call can fire, and only
// when this track has been heard making sound and its known,
// finite duration proves it is inside the final
// SILENCE_MIN_REMAINING_S. A non-end-window call, an unheard
// track, and an unknown duration all return without effect.
function onSilenceCutover(endWindow) {
    const c = state.current;
    if (!endWindow) return;
    if (!c || !c.audioBuffer || !state.playing || isFillerCurrent()) return;
    if (c !== silenceCurrentTrack || !silenceAudioHeard) return;
    const remaining = silenceRemainingSeconds(c);
    if (remaining === null || remaining > SILENCE_MIN_REMAINING_S) return;
    if (!fillerLooksStartable()) {
        fillerLog('start skipped', 'reason=silence cutover gate: filler does not look startable: ' + fillerStartBlocker(false) + '; source=auto-start (silence cutover); filler=' + fillerKindForLog());
        return;
    }
    setStatus('Silent ending: starting filler music over the quiet tail.');
    onTrackEnded();
}

// --- trailing-silence onset transition (lib/audioend.js) ------
// Bruce (Dec 5, 2026): "My goal is to have the filler music
// start as soon as the track quiets, not before it ends." The
// analyser cutover above only notices end silence after 2.5 s
// of it, and only inside the final 20 s of the file. This
// transition instead uses the audio end PRECOMPUTED from the
// decoded buffer (lib/audioend.js: the last sample above
// -50 dBFS): when playback reaches that point, everything
// left in the file is the silent tail, so the track ends
// there through the ordinary onTrackEnded flow (sung, then
// the filler with its usual fade-in) instead of playing the
// tail out.
// Dec 5, 2026, second live round: the transition now fires
// FIRE_LEAD_S (2 s) BEFORE the audio end, so the filler's
// fade-up lands on the quiet instead of trailing it (the
// first version fired at the point and the filler was heard
// starting after the track unloaded: "we moved backwards").
// Dec 5, 2026, third live round (the second audio path): the
// fire no longer ends the track. The filler starts on its
// own path at the fire point and overlaps the track's last
// audible seconds; the track is ended at its audio end (see
// fireOnsetFiller and the deferred end in checkAudioEndOnset
// below). Before this, the fire ran onTrackEnded first
// (track stopped and unloaded, then the filler started), so
// the overlap the log described never actually happened.
// The gate is the track-end variant of the startable check
// (fillerStartableAtTrackEnd): the onset replaces the
// natural track end, so the manual-stop latch is evaluated
// and cleared here exactly as the natural end clears it,
// instead of blocking the onset; Auto start off, no filler
// configured, or a load in flight still block it, and then
// the track simply plays to its real end, exactly as before.
// A tail shorter than AUDIO_END_MIN_TAIL_S is not worth a
// transition and also plays out; that case is decided and
// logged when the audio end is computed, not here. The check
// runs from tick() and from a 500 ms interval (started in
// init) for a hidden tab, the same cadence as the silence
// check. Only decoded-audio tracks are covered (the same set
// as the cutover); a track whose buffer could not be scanned
// has no audioEndSec and never transitions early.
const AUDIO_END_MIN_TAIL_S = AudioEndLib ? AudioEndLib.MIN_TAIL_S : 1.0;
let audioEndCheckTimer = null; // the hidden-tab interval, started once in init()

// The audio end stored on a track's library record, in
// seconds, or null when the record carries none. The record
// field is audioEndMs (integer milliseconds, the durationMs
// convention); audioEndManual marks a value the host set
// in the END readout, which detection must never replace.
function trackStoredAudioEndSec(track) {
    if (!track) return null;
    const ms = Number(track.audioEndMs);
    if (!isFinite(ms) || ms <= 0) return null;
    return ms / 1000;
}

// Save a freshly DETECTED audio end onto the track record
// (Bruce, Dec 6, 2026: a song that gets used a lot should
// not need its end detected again; it should already be
// saved in the track's metadata). Same persistence shape as
// the analysis pass: IndexedDB through sanitiseTrack, the
// per-track write-through to the one server library file,
// and the backup marked dirty so the next full upload
// carries it too. Fire-and-forget and never throws: the
// value is a cache of a computation, and a failed save only
// means the next load detects again.
function persistDetectedAudioEnd(track, audioEndSec) {
    if (!track) return;
    track.audioEndMs = Math.round(audioEndSec * 1000);
    track.audioEndManual = false;
    try {
        const p = DB.putTrack(sanitiseTrack(track));
        if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (e) {}
    pushTrackToServer(track);
    markBackupDirty();
}

// Resolve a load's (or a warm cache entry's) audio end onto
// the holder object as audioEndSec / audioTailSec, from the
// first of these that answers:
//   1. a MANUAL value on the track record (the host's END
//      edit): it wins over everything, including a value
//      this session already computed, so an edit made while
//      the track sat in the warm cache is the number the
//      onset machinery uses;
//   2. the value already on the holder (computed by the
//      prefetch that decoded this same buffer);
//   3. a STORED detection on the record: applied as-is, no
//      new scan of the buffer, logged as 'audio end from
//      library' so the log shows the detection was skipped;
//   4. a fresh detection from the decoded buffer, logged as
//      'audio end detected' and then saved onto the record
//      (persistDetectedAudioEnd) for every later load.
// Undetermined (unreadable samples, or no audible audio in
// the buffer) leaves the fields unset. A stored value that
// overruns this buffer's duration is stale (the file under
// the record changed) and falls through to detection.
function noteAudioEnd(holder, label) {
    if (!holder || !holder.audioBuffer || !AudioEndLib) return;
    const holderIsFiller = !!(holder.item &&
        String(holder.item.queueId || '').indexOf('filler-') === 0);
    const track = (!holderIsFiller && holder.trackId && state.libraryById)
        ? state.libraryById.get(holder.trackId) : null;
    const durationSec = holder.audioBuffer.duration;
    if (track && track.audioEndManual) {
        const manualSec = trackStoredAudioEndSec(track);
        if (manualSec !== null) {
            if (holder.audioEndSec !== manualSec) {
                holder.audioEndSec = manualSec;
                holder.audioTailSec = Math.max(0, durationSec - manualSec);
                loadLog('audio end from library',
                    'audioEnd=' + manualSec.toFixed(2) + 's; duration=' + durationSec.toFixed(2) +
                    's; tail=' + holder.audioTailSec.toFixed(2) + 's; source=manual (host-set in the END field); detection does not run' +
                    (label ? '; track=' + label : ''));
            }
            return;
        }
    }
    if (typeof holder.audioEndSec === 'number') return;
    if (track) {
        const storedSec = trackStoredAudioEndSec(track);
        if (storedSec !== null && storedSec <= durationSec + 0.05) {
            holder.audioEndSec = storedSec;
            holder.audioTailSec = Math.max(0, durationSec - storedSec);
            loadLog('audio end from library',
                'audioEnd=' + storedSec.toFixed(2) + 's; duration=' + durationSec.toFixed(2) +
                's; tail=' + holder.audioTailSec.toFixed(2) + 's; source=stored detection; detection does not run again' +
                (label ? '; track=' + label : ''));
            return;
        }
    }
    let info = null;
    try { info = AudioEndLib.computeAudioEnd(holder.audioBuffer); } catch (e) { info = null; }
    if (!info) return;
    holder.audioEndSec = info.audioEndSec;
    holder.audioTailSec = info.tailSec;
    loadLog('audio end detected',
        'audioEnd=' + info.audioEndSec.toFixed(2) + 's; duration=' + info.durationSec.toFixed(2) +
        's; tail=' + info.tailSec.toFixed(2) + 's' +
        (info.tailSec >= AUDIO_END_MIN_TAIL_S ? '' :
            '; tail is below the ' + AUDIO_END_MIN_TAIL_S.toFixed(2) + 's minimum, the onset transition stays off for this track') +
        (label ? '; track=' + label : ''));
    if (track) persistDetectedAudioEnd(track, info.audioEndSec);
}

// The audio start stored on a track's library record, in
// seconds, or null when the record carries none. The record
// field is audioStartMs (integer milliseconds, the
// durationMs convention). Unlike the audio END, zero is a
// real stored value here: a track whose music starts with
// the file was detected, and the stored 0 is what keeps the
// next load from scanning the buffer again.
function trackStoredAudioStartSec(track) {
    if (!track) return null;
    const ms = Number(track.audioStartMs);
    if (!isFinite(ms) || ms < 0) return null;
    return ms / 1000;
}

// Save a freshly DETECTED audio start onto the track record
// (persistDetectedAudioEnd mirrored): IndexedDB through
// sanitiseTrack, the per-track write-through to the one
// server library file, and the backup marked dirty.
// Fire-and-forget and never throws: the value is a cache of
// a computation, and a failed save only means the next load
// detects again.
function persistDetectedAudioStart(track, audioStartSec) {
    if (!track) return;
    track.audioStartMs = Math.round(audioStartSec * 1000);
    track.audioStartManual = false;
    try {
        const p = DB.putTrack(sanitiseTrack(track));
        if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (e) {}
    pushTrackToServer(track);
    markBackupDirty();
}

// Resolve a load's (or a warm cache entry's) audio start
// onto the holder object as audioStartSec / audioHeadSec,
// the head's mirror of noteAudioEnd, from the first of
// these that answers:
//   1. a MANUAL value on the track record (the host's START
//      readout drag): it wins over everything, including a
//      value this session already computed, so an edit made
//      while the track sat in the warm cache is the number
//      playback uses;
//   2. the value already on the holder (computed by the
//      prefetch that decoded this same buffer);
//   3. a STORED detection on the record: applied as-is, no
//      new scan of the buffer, logged as 'audio start from
//      library' so the log shows the detection was skipped;
//   4. a fresh detection from the decoded buffer, logged
//      as 'audio start detected' and then saved onto the
//      record (persistDetectedAudioStart) for every later
//      load.
// Undetermined (unreadable samples, or no audible audio in
// the buffer) leaves the fields unset, and stall
// classification then treats every stall as a stutter
// candidate, exactly as before this marker existed. A
// stored value that overruns this buffer's duration is
// stale (the file under the record changed) and falls
// through to detection; a manual value is applied as-is,
// like the manual audio end.
function noteAudioStart(holder, label) {
    if (!holder || !holder.audioBuffer || !AudioEndLib || !AudioEndLib.computeAudioStart) return;
    const holderIsFiller = !!(holder.item &&
        String(holder.item.queueId || '').indexOf('filler-') === 0);
    const track = (!holderIsFiller && holder.trackId && state.libraryById)
        ? state.libraryById.get(holder.trackId) : null;
    const durationSec = holder.audioBuffer.duration;
    if (track && track.audioStartManual) {
        const manualSec = trackStoredAudioStartSec(track);
        if (manualSec !== null) {
            if (holder.audioStartSec !== manualSec) {
                holder.audioStartSec = manualSec;
                holder.audioHeadSec = manualSec;
                loadLog('audio start from library',
                    'audioStart=' + fmtTime(manualSec) + ' (' + manualSec.toFixed(2) + 's); duration=' + durationSec.toFixed(2) +
                    's; source=manual (host-set in the START field); detection does not run' +
                    (label ? '; track=' + label : ''));
            }
            return;
        }
    }
    if (typeof holder.audioStartSec === 'number') return;
    if (track) {
        const storedSec = trackStoredAudioStartSec(track);
        if (storedSec !== null && storedSec <= durationSec + 0.05) {
            holder.audioStartSec = storedSec;
            holder.audioHeadSec = storedSec;
            loadLog('audio start from library',
                'audioStart=' + fmtTime(storedSec) + ' (' + storedSec.toFixed(2) + 's); duration=' + durationSec.toFixed(2) +
                's; source=stored detection; detection does not run again' +
                (label ? '; track=' + label : ''));
            return;
        }
    }
    let info = null;
    try { info = AudioEndLib.computeAudioStart(holder.audioBuffer); } catch (e) { info = null; }
    if (!info) return;
    holder.audioStartSec = info.audioStartSec;
    holder.audioHeadSec = info.headSec;
    loadLog('audio start detected',
        'audioStart=' + fmtTime(info.audioStartSec) + ' (' + info.audioStartSec.toFixed(2) + 's); duration=' + info.durationSec.toFixed(2) +
        's; head=' + info.headSec.toFixed(2) + 's of silence before the music starts' +
        (label ? '; track=' + label : ''));
    if (track) persistDetectedAudioStart(track, info.audioStartSec);
}

// The position a loaded track starts from (Bruce, Dec 14,
// 2026: "detect the beginning of the audio and set the
// start point to 2 seconds before audio starts"). The
// onset is the load's own audio start marker (noteAudioStart
// above: the record's manual value, its stored detection,
// or a fresh detection from the decoded buffer at the
// detector's -50 dBFS threshold, persisted back to the
// record as audioStartMs). The 2 s lead and the clamp to 0
// live in AudioEndLib.playbackStartSec beside that detector
// and are applied HERE, at playback time only: the stored
// marker always stays the true audio start, never the
// lead-adjusted point. An undetermined onset (all-quiet
// buffer, unreadable samples, a detection error) yields 0,
// the start the player has always used. The value is a
// property of the track's audio timeline, so it holds at
// every pitch: the pitch-0 path plays the decoded buffer
// and a shifted track plays its full pre-render, both from
// base 0, and startAt(offset) maps the offset onto the
// timeline exactly as a seek to that position would (the
// CDG, lyric and video clocks all read the same position),
// so lyric sync does not shift. finishLoad stands a fresh
// track at this position, which is what every first start
// uses (an autoplay start and the host's Play alike;
// resumePlayback starts at state.position), and
// stopPlayback resets to it, so a restart after Stop begins
// at the same point. The filler paths never read it: this
// is the karaoke track only.
function trackStartPosition(holder) {
    if (!holder || !AudioEndLib || !AudioEndLib.playbackStartSec) return 0;
    return AudioEndLib.playbackStartSec(holder.audioStartSec);
}

// The load log's evidence for the start point (finishLoad
// calls this once the position stands): the detected (or
// manual, or stored) onset and the position playback will
// actually start from, so a live test can verify the lead
// against the track it played. Silent when no onset was
// determined: there is no point to report, and the track
// starts at 0 as it always has.
function logPlaybackStartPoint(current) {
    if (!current || typeof current.audioStartSec !== 'number' || !isFinite(current.audioStartSec)) return;
    const startSec = trackStartPosition(current);
    loadLog('playback start point',
        'audioStart=' + fmtTime(current.audioStartSec) + ' (' + current.audioStartSec.toFixed(2) + 's)' +
        '; start=' + fmtTime(startSec) + ' (' + startSec.toFixed(2) + 's)' +
        '; the track starts ' + (AudioEndLib ? AudioEndLib.START_LEAD_S : 2).toFixed(2) +
        's before the audio start' +
        (startSec === 0 && current.audioStartSec > 0
            ? ' (clamped to 0: the audio starts inside the lead)' : '') +
        '; track=' + ((current.artist ? current.artist + ' - ' : '') + current.title));
}

// The first timed lyric of a loaded track, in seconds: the
// earliest parsed LRC entry that carries text. Line timing
// is what the player has (lib/lrc.js); the first line's tag
// is the first word's moment for this check's purpose.
// Null when the track has no timed lyric file, or none of
// its entries carry text.
function firstTimedLyricSec(current) {
    if (!current) return null;
    let lines = current.lyrics;
    if ((!lines || !lines.length) && current.lyricsText && window.Lrc) {
        try { lines = window.Lrc.parseLrc(current.lyricsText); } catch (e) { lines = null; }
    }
    if (!lines) return null;
    for (const line of lines) {
        if (line && isFinite(line.time) && String(line.text || '').trim()) return line.time;
    }
    return null;
}

// The lyric cross-check on the audio start marker (Dec 7,
// 2026): the first timed lyric should fall at or after the
// marker, an instrumental intro aside. A first lyric well
// BEFORE the marker means the scan missed real sound (a
// quiet opening under the -50 dBFS threshold scans as
// silence), so the marker is flagged suspect in the log.
// Runs once per load (finishLoad), only when both a marker
// and a timed lyric file exist; a clean check logs nothing.
function checkAudioStartLyrics(current) {
    if (!current || current.audioStartLyricChecked) return;
    current.audioStartLyricChecked = true;
    if (typeof current.audioStartSec !== 'number' || !isFinite(current.audioStartSec)) return;
    if (!StallWatchLib || !StallWatchLib.lyricPrecedesMarker) return;
    const firstLyric = firstTimedLyricSec(current);
    if (firstLyric === null) return;
    if (!StallWatchLib.lyricPrecedesMarker(current.audioStartSec, firstLyric)) return;
    loadLog('audio start suspect',
        'the first timed lyric at ' + fmtTime(firstLyric) + ' (' + firstLyric.toFixed(2) + 's) is ' +
        (current.audioStartSec - firstLyric).toFixed(1) + 's before the detected audio start ' +
        fmtTime(current.audioStartSec) + ' (' + current.audioStartSec.toFixed(2) + 's); the marker may be wrong ' +
        '(a quiet opening under the detection threshold would scan as silence)' +
        '; track=' + (current.artist ? current.artist + ' - ' : '') + current.title);
}

// One onset sample. Called from tick() (visible tab) and
// from the AUDIO_END interval (hidden tab).
function checkAudioEndOnset() {
    const c = state.current;
    // Karaoke tracks only, while playing, with a computed
    // audio end. A filler track never transitions: it is the
    // thing the transition starts. A paused track cannot
    // reach the point (state.playing is false), and a seek
    // into the tail lands past it, so the next sample fires.
    // The filler test is the pseudo-item shape, not
    // isFillerCurrent(): while the onset overlap runs, the
    // local deck is sounding (isFillerCurrent() true) AND
    // this karaoke track is still the current one, and the
    // deferred end below must stay reachable.
    const currentIsFillerItem = !!(c && c.item && String(c.item.queueId || '').indexOf('filler-') === 0);
    if (!c || !c.audioBuffer || !state.playing || currentIsFillerItem) return;
    if (typeof c.audioEndSec !== 'number') return;
    const pos = currentPosition();
    if (c.audioEndFired) {
        // The onset already fired the filler onto its own
        // path (see fireOnsetFiller): this track is still here
        // only to play out its last audible seconds under the
        // filler's fade-up. When the position reaches the
        // audio end itself, end the track for real;
        // onTrackEnded finds the filler already live and
        // leaves it alone.
        if (c.onsetFillerLive && Number.isFinite(pos) && pos >= c.audioEndSec) {
            loadLog('silence onset track end',
                'the karaoke track reached its audio end at ' + c.audioEndSec.toFixed(2) + 's with the filler already sounding on its own path; ending the track now (sung, queue advance) without touching the filler');
            onTrackEnded();
        }
        return;
    }
    // The fire point is FIRE_LEAD_S ahead of the audio end
    // (lib/audioend.js onsetReached carries the same rule):
    // the filler fade-up begins two seconds before the silence
    // point, not at it.
    if (!Number.isFinite(pos) || !AudioEndLib || !AudioEndLib.onsetReached(pos, { audioEndSec: c.audioEndSec, tailSec: c.audioTailSec })) return;
    // A short tail was already ruled out (and logged) when
    // the audio end was computed; onsetReached re-checks it.
    if (!fillerStartableAtTrackEnd()) {
        if (!c.audioEndSkipLogged) {
            c.audioEndSkipLogged = true;
            loadLog('silence onset skipped',
                'reason=filler does not look startable at the track end: ' + fillerStartBlocker(true) + '; audioEnd=' +
                c.audioEndSec.toFixed(2) + 's; tail=' + c.audioTailSec.toFixed(2) + 's');
        }
        return;
    }
    // The onset replaces the natural track end, and the
    // natural end clears the manual-stop latch (onTrackEnded,
    // karaoke branch): do the same here, so a stop the host
    // pressed during this track does not hold the filler off
    // for the gap that follows it (the Bop To The Top case in
    // Bruce's Dec 5 log).
    if (state.fillerStopLatch) {
        state.fillerStopLatch = false;
        loadLog('silence onset stop latch cleared',
            'the host stopped the filler during this track; the onset replaces the track end, where the latch clears, so the filler may start');
    }
    c.audioEndFired = true;
    loadLog('silence onset transition',
        'firing ' + AudioEndLib.FIRE_LEAD_S.toFixed(2) + 's ahead of the audio end at ' + c.audioEndSec.toFixed(2) + 's of ' + c.audioBuffer.duration.toFixed(2) +
        's; the filler starts on its own audio path now, so its fade-up overlaps the track\'s last audible seconds and lands on the ' + c.audioTailSec.toFixed(2) + 's silent tail; the track itself ends when its audio end is reached, not here');
    setStatus('Track audio ended: starting filler music over the quiet tail.');
    fireOnsetFiller(c).catch(() => {});
}

// Fire the filler for a silence onset WITHOUT ending the
// karaoke track first (Dec 5, 2026, the second-path change).
// Until now the onset ran onTrackEnded at the fire point:
// the track was stopped and unloaded, and only then did the
// filler start, so the two never sounded together and any
// delay or failure in the fire chain landed as dead air
// while the log claimed the filler was playing (Bruce's OBS
// recording, Dec 5 2026: two of three filler windows were
// digital silence end to end despite 'filler playing
// confirmed'). With the filler on its own path (the local
// deck; the Spotify SDK device), the fire lands while the
// track plays out its last FIRE_LEAD_S of audible audio: a
// real overlap. The track is ended later, at its audio end,
// by the deferred end in checkAudioEndOnset (or by its
// natural end, whichever comes first); onTrackEnded finds
// onsetFillerLive set and leaves the filler alone.
// The ending track carries onsetFire for the length of the
// start, which is what lets the start gates (startFillerTrack,
// stageSpotifyFiller, fireSpotifyFiller, playFillerFile)
// land beside a loaded track exactly this once; a load in
// flight for the next singer still blocks, as always.
// If the filler cannot start, fall back to ending the track
// at the fire point through onTrackEnded, exactly the
// pre-second-path behavior: its own start attempt, retry and
// dead-air rules all live there.
async function fireOnsetFiller(c) {
    fillerStartSource = 'auto-start (song ended)';
    try {
        await armFillerMode();
        c.onsetFire = true;
        let started = false;
        try {
            started = await startFillerTrack(CROSSFADE_MS);
        } finally {
            c.onsetFire = false;
        }
        if (started) {
            c.onsetFillerLive = true;
            fillerStartSource = '';
            loadLog('silence onset filler live',
                'the filler is sounding on its own path while the karaoke track still has ' + AudioEndLib.FIRE_LEAD_S.toFixed(2) +
                's of audible audio to play; under the old sequencing the track was stopped and unloaded before the filler could start, so the two could never overlap');
            return;
        }
    } catch (e) { /* fall through to the track-end fallback */ }
    fillerStartSource = '';
    if (state.current === c && !trackEnding) onTrackEnded();
}

// --- filler pre-load (Dec 5, 2026) ----------------------------
// Bruce's addition to the onset fix: a cold Spotify start
// measured ~5.7 s from the play call to audible music, so
// even firing 2 s early lands the filler late. When a playing
// track's precomputed audio end is PRELOAD_LEAD_S (10 s)
// away, the next filler is STAGED, silently: for local filler
// the file is picked and decoded; for Spotify everything in
// stageSpotifyFiller runs (SDK connect, playback transfer,
// shuffle/repeat, the playlist or Liked Songs URI list
// fetched and shuffled) EXCEPT the play call. The Spotify Web
// Playback SDK cannot cue a track paused on the device, so
// the play call itself is the one thing that cannot be
// pre-staged; the transfer is silent (it does not start
// playback), but it does move the Spotify session to this
// tab's device up to 10 s early, the same move a filler start
// makes. At the fire point, startFillerTrack consumes the
// staged filler and firing is just the play call (Spotify)
// or finishLoad on the decoded buffer (local).
// One slot, tied to the playing track's queue item. The
// pre-load is cancelled (and logged) when the host seeks,
// pauses, stops, loads another track, or stops the filler
// before the fire point; a stale slot whose track no longer
// matches is dropped at take time. Tracks whose audible
// length is under the lead skip the stage entirely (there is
// no room to stage ahead of the fire point).
let fillerPreload = null; // { queueId, kind, ready, spotify, local }

function cancelFillerPreload(reason) {
    if (!fillerPreload) return;
    const p = fillerPreload;
    fillerPreload = null;
    fillerLog('preload cancelled', 'reason=' + reason + '; filler=' + p.kind);
}

// One sample of the pre-load window, on the same cadence as
// the onset check (tick + the hidden-tab interval).
function checkFillerPreload() {
    if (fillerPreload || !AudioEndLib) return;
    const c = state.current;
    if (!c || !c.audioBuffer || !state.playing || isFillerCurrent()) return;
    if (typeof c.audioEndSec !== 'number' || c.audioEndFired) return;
    if (!(c.audioTailSec >= AUDIO_END_MIN_TAIL_S)) return;
    if (!(c.audioEndSec > AudioEndLib.PRELOAD_LEAD_S)) return;
    const pos = currentPosition();
    if (!Number.isFinite(pos)) return;
    if (pos < c.audioEndSec - AudioEndLib.PRELOAD_LEAD_S) return;
    if (pos >= c.audioEndSec - AudioEndLib.FIRE_LEAD_S) return;
    // Same track-end gates as the onset (the stop latch does
    // not block staging either; a stop pressed AFTER staging
    // cancels through setFiller, below).
    if (!fillerStartableAtTrackEnd()) return;
    const slot = {
        queueId: c.item ? c.item.queueId : '',
        kind: (state.settings && state.settings.fillerSource) === 'spotify' ? 'spotify' : 'local file',
        ready: false, spotify: null, local: null
    };
    fillerPreload = slot;
    stageFillerPreload(slot, c.audioEndSec).catch(() => {});
}

async function stageFillerPreload(slot, audioEndSec) {
    const started = performance.now();
    fillerLog('preload requested', 'source=auto-start (silence onset pre-load); filler=' + slot.kind +
        '; audioEnd=' + audioEndSec.toFixed(2) + 's; lead=' + AudioEndLib.PRELOAD_LEAD_S.toFixed(0) + 's');
    try {
        if (slot.kind === 'spotify') {
            const staged = await stageSpotifyFiller(true);
            if (!staged) {
                if (fillerPreload === slot) fillerPreload = null;
                fillerLog('preload cancelled', 'reason=spotify staging failed (see the filler status); filler=spotify');
                return;
            }
            if (fillerPreload !== slot) return; // cancelled while staging
            slot.spotify = staged;
        } else {
            const staged = await stageLocalFiller();
            if (!staged) {
                if (fillerPreload === slot) fillerPreload = null;
                fillerLog('preload cancelled', 'reason=no playable filler file could be decoded; filler=local file');
                return;
            }
            if (fillerPreload !== slot) return; // cancelled while staging
            slot.local = staged;
        }
        slot.ready = true;
        fillerLog('preload ready', 'filler=' + slot.kind + '; stagingMs=' + Math.round(performance.now() - started));
    } catch (e) {
        if (fillerPreload === slot) fillerPreload = null;
        fillerLog('preload cancelled', 'reason=staging error: ' + (e && e.message ? e.message : e) + '; filler=' + slot.kind);
    }
}

// Local staging: pick the file (the usual random pick, with
// the no-repeat rule) and decode it now, so the fire is only
// finishLoad. The drive read and the decode are the slow
// parts of a cold local start (a cold external drive measured
// 6-27 s at library import); both happen here, silently.
async function stageLocalFiller() {
    if (!fillerFolderAttached && fillerHandle) {
        await restoreFillerFolder();
    }
    const file = await pickFillerFolderFile();
    if (!file) return null;
    // Decoded on the filler deck's own context: that is the
    // path the buffer will play on (see the filler deck).
    ensureFillerAudio();
    const buffer = await fillerCtx.decodeAudioData(await file.arrayBuffer());
    return { file, buffer };
}

// Take the staged filler for the fire, or null. The slot is
// always cleared: a slot that is not ready yet, or whose
// source no longer matches the setting, is dropped and the
// caller falls back to the ordinary cold start.
function takeFillerPreload() {
    const p = fillerPreload;
    if (!p) return null;
    fillerPreload = null;
    const kind = (state.settings && state.settings.fillerSource) === 'spotify' ? 'spotify' : 'local file';
    if (!p.ready || p.kind !== kind) return null;
    return p;
}

async function firePreloadedFiller(p, fadeMs, forLoadWindow, startGen) {
    if (p.kind === 'spotify') return fireSpotifyFiller(p.spotify, fadeMs, forLoadWindow, startGen);
    return playFillerFile(p.local.file, fadeMs, p.local.buffer, forLoadWindow, startGen);
}

function currentPosition() {
    // Buffered playback (Dec 9, 2026): while a source node is
    // live, the position is the audio context clock, which the
    // rendering thread advances whether or not the main thread
    // (and tick()) is running: playStartOffset plus the clock's
    // advance since the node started, clamped to the track.
    // Before this, the position was the SoundTouch pipeline's
    // ingestion position, which ran ahead of the audible output
    // by whatever the pipeline held in its buffers.
    if (state.playing && playNode && audioCtx && state.current && state.current.audioBuffer) {
        const pos = playStartOffset + (audioCtx.currentTime - playStartCtxTime);
        return Math.max(0, Math.min(pos, state.current.audioBuffer.duration));
    }
    return state.position;
}

// --- audio/lyrics sync (lib/sync.js) ---------------------------------------
// The graphics clock is shifted, never the audio. Effective
// offset = a baked-in +200 ms base (LYRICS_BASE_OFFSET_MS: a
// measured global correction from Bruce's live test, Dec 5
// 2026; the lyrics ran 200 ms ahead of the audio on every
// track with both sliders at 0) + the loaded track's saved
// syncOffsetMs + the player systemSyncOffsetMs setting + the
// selected output device's saved trim (deviceSyncTrimsMs,
// Dec 20, 2026) + the chosen output device's reported latency
// (Dec 8, 2026; see effectiveSyncOffsetMs). The
// base is not a slider and never shows on one: the System sync
// slider still starts at / displays 0 with the base underneath
// it. Positive = graphics later, so the graphics position is
// the audio position minus the offset (see lib/sync.js for the
// sign note).
const SyncLib = window.KaraokeSync || null;
const LYRICS_BASE_OFFSET_MS = SyncLib && typeof SyncLib.BASE_OFFSET_MS === 'number' ? SyncLib.BASE_OFFSET_MS : 200;
function clampSyncMs(v) { return SyncLib ? SyncLib.clampOffsetMs(v) : (isFinite(Number(v)) ? Math.max(-3000, Math.min(3000, Math.round(Number(v)))) : 0); }
function trackSyncOffsetMs() {
    const c = state.current;
    if (!c) return 0;
    if (typeof c.syncOffsetMs === 'number') return clampSyncMs(c.syncOffsetMs);
    const track = c.trackId ? state.libraryById.get(c.trackId) : null;
    return track ? clampSyncMs(track.syncOffsetMs) : 0;
}
function systemSyncOffsetMs() {
    return clampSyncMs(state.settings ? state.settings.systemSyncOffsetMs : 0);
}
// Per-output-device sync trims (Dec 20, 2026): a device can
// add delay the sync base does not cover AND that the device's
// own reported latency understates: Bruce's CDG sync test that
// day measured the graphics running ~90 ms behind the audio in
// the room through the Realtek USB output, with both sliders
// at 0. The trim is saved per device, keyed by the device
// label Chrome shows, in the deviceSyncTrimsMs setting (with
// the other player settings, exactly like the system offset),
// and applies only while that device is the selected output,
// so switching devices re-aims the correction instead of the
// host re-trimming the system slider per device.
// The label the trim map keys the system default choice by:
// the dropdown's own words for it.
const SYSTEM_DEFAULT_DEVICE_LABEL = 'System default';
// The label of the output device the karaoke path is set to
// play through, or null when the saved device is not in the
// enumerated list (not connected, or the list has not been
// read yet): its label is then unknown, so no trim can be
// read or written for it and the trim slider disables.
function currentOutputDeviceLabel() {
    const id = savedKaraokeOutputDeviceId();
    if (!id) return SYSTEM_DEFAULT_DEVICE_LABEL;
    const found = karaokeDeviceList.find(d => d.deviceId === id);
    return found ? found.label : null;
}
function deviceSyncTrims() {
    const raw = state.settings ? state.settings.deviceSyncTrimsMs : null;
    return SyncLib ? SyncLib.sanitiseDeviceSyncTrims(raw)
        : (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {});
}
function deviceSyncTrimMs() {
    const label = currentOutputDeviceLabel();
    if (!label) return 0;
    return SyncLib ? SyncLib.deviceTrimMs(deviceSyncTrims(), label)
        : clampSyncMs(deviceSyncTrims()[label]);
}
function effectiveSyncOffsetMs() {
    // The baked-in base rides underneath both sliders (see the
    // section header): with track and system at 0 the graphics
    // still shift by LYRICS_BASE_OFFSET_MS.
    // Dec 8, 2026: the chosen output device's reported latency
    // rides underneath too (karaokeDeviceLatencyMs, refreshed
    // by the output device section): a USB device's extra
    // output delay made the heard audio trail the graphics
    // until the host hand-corrected the system slider (+500 ms
    // that night against the +200 ms base). The compensation
    // now follows the device, so the sliders stay fine trim on
    // top and keep their ranges; switching devices re-aims the
    // base instead of the host's slider.
    // Dec 20, 2026: the selected device's saved trim rides in
    // the same sum (deviceSyncTrimMs): the reported-latency
    // fold-in above covers only what the device REPORTS, and
    // Bruce's measured Realtek delay was larger than that, so
    // the difference is a per-device hand trim that follows
    // the device like the latency term does.
    const sliderPart = SyncLib ? SyncLib.effectiveTotalMs(trackSyncOffsetMs(), systemSyncOffsetMs(), deviceSyncTrimMs())
        : LYRICS_BASE_OFFSET_MS + trackSyncOffsetMs() + systemSyncOffsetMs() + deviceSyncTrimMs();
    return sliderPart + karaokeDeviceLatencyMs;
}
function graphicsPositionSeconds(audioPos) {
    const eff = effectiveSyncOffsetMs();
    return SyncLib ? SyncLib.graphicsPositionSeconds(audioPos, eff)
        : Math.max(0, (Number(audioPos) || 0) - eff / 1000);
}
function fmtSyncMs(v) { const n = clampSyncMs(v); return (n > 0 ? '+' : '') + n + ' ms'; }
function updateSyncUI() {
    const trackVal = trackSyncOffsetMs();
    const sysVal = systemSyncOffsetMs();
    const tSlider = $('trackSyncSlider'); if (tSlider) tSlider.value = String(trackVal);
    const tVal = $('trackSyncValue'); if (tVal) tVal.textContent = fmtSyncMs(trackVal);
    const sSlider = $('systemSyncSlider'); if (sSlider) sSlider.value = String(sysVal);
    const sVal = $('systemSyncValue'); if (sVal) sVal.textContent = fmtSyncMs(sysVal);
    // The Device trim slider shows the SELECTED output
    // device's saved trim and names that device; when the
    // selected device's label is unknown (a saved device that
    // is not connected) there is no key to read or write, so
    // the slider and its reset disable rather than guess.
    const devVal = deviceSyncTrimMs();
    const dSlider = $('deviceSyncSlider'); if (dSlider) dSlider.value = String(devVal);
    const dVal = $('deviceSyncValue'); if (dVal) dVal.textContent = fmtSyncMs(devVal);
    const devLabel = currentOutputDeviceLabel();
    const dName = $('deviceSyncDeviceName'); if (dName) dName.textContent = devLabel || 'the selected device (not connected)';
    if (dSlider) dSlider.disabled = !devLabel;
    const dReset = $('deviceSyncResetBtn'); if (dReset) dReset.disabled = !devLabel;
    // No library track on stage (nothing loaded, filler, or a
    // manually picked file): there is no record to save to.
    const hasTrack = !!(state.current && state.current.trackId && state.libraryById.get(state.current.trackId));
    if (tSlider) tSlider.disabled = !hasTrack;
    const tReset = $('trackSyncResetBtn'); if (tReset) tReset.disabled = !hasTrack;
}
async function setTrackSyncOffsetMs(ms) {
    const c = state.current;
    if (!c || !c.trackId) return;
    const track = state.libraryById.get(c.trackId);
    if (!track) return;
    const v = clampSyncMs(ms);
    track.syncOffsetMs = v;
    c.syncOffsetMs = v;
    try { await DB.putTrack(sanitiseTrack(track)); } catch (e) {}
    pushTrackToServer(track);
    markBackupDirty();
    updateSyncUI();
    broadcastState();
    // Re-paint at the new offset when paused/stopped: seek
    // rendering uses the same graphics position.
    if (!state.playing && c.kind === 'cdg' && c.cdgData) {
        decoder.reset(); lastCdgPacket = 0;
        const target = Math.floor(graphicsPositionSeconds(currentPosition()) * decoder.packetsPerSecond);
        decoder.processRange(c.cdgData, 0, target); lastCdgPacket = target; decoder.render(cdgCtx);
    }
    if (!state.playing) updateLyricsDisplay();
}
// Paint the Track volume bar from the loaded track: the
// slider stands at the position the track's saved trim maps
// to (50, the middle, for an untouched track), the readout
// shows that position like the other bars show theirs, and
// the bar is disabled when no library track is on stage
// (nothing loaded, filler, or a manually picked file), so a
// stray drag can never write a trim onto nothing, or onto
// the wrong record.
function updateTrackVolumeUI() {
    const slider = $('trackVolumeSlider');
    if (!slider) return;
    const pos = trackVolumePositionForGain(currentTrackVolumeGain());
    slider.value = String(pos);
    const val = $('trackVolumeValue'); if (val) val.textContent = pos + '%';
    const hasTrack = !!(state.current && state.current.trackId && state.libraryById &&
        state.libraryById.get(state.current.trackId));
    slider.disabled = !hasTrack;
}
// The bar's drag: live gain only, on the loaded track's
// holder, the drag discipline the overall volume set in
// v3.9.89 (the record is never written per tick). The
// release persists (persistTrackVolume below). The drag
// remembers which track it started on: a load landing
// mid-drag retargets the stage, and the released value
// belongs to the track it was set for.
let trackVolumeDragTrackId = null;
function onTrackVolumeInput() {
    const slider = $('trackVolumeSlider');
    const c = state.current;
    if (!slider || !c || !c.trackId) return;
    trackVolumeDragTrackId = c.trackId;
    c.trackVolumeGain = trackVolumeGainForPosition(slider.value);
    applyGain();
    const val = $('trackVolumeValue');
    if (val) val.textContent = clampTrackVolumePosition(slider.value) + '%';
}
// The bar's release: the trim lands on the loaded track's
// record (the middle of the bar REMOVES the field: unity is
// its absence), persists to IndexedDB, writes through to the
// server library file, and joins the backup dirty set, the
// same three steps every per-track edit takes (BPM, key,
// audio end). A release whose drag started on a different
// track writes nothing.
async function persistTrackVolume() {
    const slider = $('trackVolumeSlider');
    const c = state.current;
    if (!slider || !c || !c.trackId) return;
    if (trackVolumeDragTrackId && trackVolumeDragTrackId !== c.trackId) {
        trackVolumeDragTrackId = null;
        updateTrackVolumeUI();
        return;
    }
    trackVolumeDragTrackId = null;
    const track = state.libraryById ? state.libraryById.get(c.trackId) : null;
    if (!track) { updateTrackVolumeUI(); return; }
    const gain = trackVolumeGainForPosition(slider.value);
    c.trackVolumeGain = gain;
    const recVal = TrackVolumeLib ? TrackVolumeLib.recordValueForGain(gain)
        : (Math.round(clampTrackVolumeGain(gain) * 100) / 100 === 1 ? null
            : Math.round(clampTrackVolumeGain(gain) * 100) / 100);
    if (recVal === null) delete track.trackVolume;
    else track.trackVolume = recVal;
    try { await DB.putTrack(sanitiseTrack(track)); } catch (e) {}
    pushTrackToServer(track);
    markBackupDirty();
    loadLog('track volume set', 'trim=' + Math.round(gain * 100) + '%; track=' +
        (track.artist ? track.artist + ' - ' : '') + track.title);
    applyGain();
    updateTrackVolumeUI();
}
async function setSystemSyncOffsetMs(ms) {
    await saveSetting('systemSyncOffsetMs', clampSyncMs(ms));
    updateSyncUI();
    broadcastState();
    if (!state.playing) updateLyricsDisplay();
}
async function setDeviceSyncTrimMs(ms) {
    const label = currentOutputDeviceLabel();
    if (!label) return;
    const map = Object.assign({}, deviceSyncTrims());
    map[label] = clampSyncMs(ms);
    await saveSetting('deviceSyncTrimsMs', map);
    updateSyncUI();
    broadcastState();
    if (!state.playing) updateLyricsDisplay();
}

// --- broadcast to the singer window --------------------------------------
function nextSingers(count) {
    const q = state.queue.state.queue;
    // v3.9.54: the list starts after the singer whose song has
    // actually STARTED (state.current), not after the queue's
    // nowPlaying pointer. queue.add() points nowPlaying at the
    // first queued item the moment it is added, long before it
    // plays, so the old start-after-nowPlaying dropped the head
    // of the queue from the ticker while nothing was playing
    // (Will first, DJ Bruce second read as "1) DJ Bruce"). With
    // nothing started, or filler on stage, the list starts at
    // the head of the queue; a singer leaves the list when
    // their song starts, not before.
    const currentId = state.current && state.current.item
        ? state.current.item.queueId : null;
    const idx = currentId ? q.findIndex(item => item.queueId === currentId) : -1;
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
        titleCard: c.titleCard || null,
        singer: c.singer,
        nextSinger: nextSingerName(),
        trackId: c.trackId || (c.item && c.item.trackId ? c.item.trackId : null),
        audioUrl: c.audioUrl || null,
        cdgUrl: c.cdgUrl || null,
        videoUrl: c.videoUrl || null,
        duration: state.duration,
        lyricsText: c.lyricsText || null,
        // v3.9.23: send the CDG bytes themselves, not just a blob
        // URL. A blob URL created in the operator tab is not
        // reliably fetchable from the singer display (a separate
        // window), so the singer display's fetch failed and the
        // lyrics never painted even though the file has graphics.
        // The bytes travel over the channel (structured clone) and
        // work in any window. The blob URL stays as a fallback.
        cdgData: (c.kind === 'cdg' && c.cdgData && !c.cdgEmpty) ? c.cdgData : null,
        // v3.9.14: the singer shows the song title instead of a
        // black canvas when the .cdg has no graphics.
        cdgEmpty: !!c.cdgEmpty,
        syncOffsetMs: effectiveSyncOffsetMs(),
        trackSyncOffsetMs: trackSyncOffsetMs(),
        systemSyncOffsetMs: systemSyncOffsetMs(),
        deviceSyncTrimMs: deviceSyncTrimMs()
    });
}

function broadcastState() {
    if (!bc) return;
    // v3.9.39: when nothing is playing, say so explicitly instead
    // of returning silently. The singer display (and the preview
    // mirror) otherwise never learns the song ended: it keeps the
    // finished track's kind, so its CDG canvas stays up with the
    // last frame painted on it (the Sound Choice logo) over the
    // background graphic. The idle state makes it go back to the
    // background, with the singer/song cleared. Every path that
    // clears state.current already calls broadcastState (or is
    // given one in onTrackEnded below), so this reaches the
    // display on every track end.
    if (!state.current) {
        bc.postMessage({
            type: 'state',
            idle: true,
            playing: false,
            position: 0,
            trackId: null
        });
        return;
    }
    const c = state.current;
    bc.postMessage({
        type: 'state',
        position: currentPosition(),
        duration: state.duration,
        playing: state.playing,
        // v3.9.52: Stop (not Pause) ends the song: the singer
        // display clears its lyrics on a stopped state.
        stopped: stageStopped,
        pitch: state.pitch,
        singer: c.singer,
        nextSinger: nextSingerName(),
        kind: c.kind,
        // v3.9.17: the track id, so the singer display can tell
        // whether it is showing the current song or a stale one
        // (and re-ask for the full song when it is stale).
        trackId: c.trackId || (c.item && c.item.trackId ? c.item.trackId : null),
        syncOffsetMs: effectiveSyncOffsetMs(),
        trackSyncOffsetMs: trackSyncOffsetMs(),
        systemSyncOffsetMs: systemSyncOffsetMs(),
        deviceSyncTrimMs: deviceSyncTrimMs()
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

// v3.9.17: heartbeat. The singer display (and the preview mirror
// in particular) can miss the one song/state broadcast at song
// start (timing, a slow load, a reloaded iframe), and then it
// shows nothing until the next song. While a song is playing,
// re-broadcast the state every 3 s so a display that missed the
// start picks the song up within seconds. The state carries the
// trackId, so the display can tell whether it is showing the
// current song or a stale one and re-ask for the full song.
setInterval(() => {
    if (state.current && state.playing) broadcastState();
}, 3000);

// --- settings --------------------------------------------------------------
const DEFAULT_SETTINGS = {
    placement: 'bottom',
    tickerEnabled: false,
    tickerText: '',
    tickerIncludeNext: true,
    tickerCount: 3,
    // Ticker size (Bruce, Dec 6, 2026): a percentage of the
    // shared base definition in singer.html (text max(24px,
    // 3.4vw), bar the text size plus 6 px; PR #140's vh growth
    // term was rebased to the stage width, which is what the
    // stage itself scales with), driven by the size slider in
    // the Ticker settings. 100 reproduces the base definition
    // exactly; lib/ticker.js clamps to 50..200 and scales the
    // text with it, deriving the bar from the scaled text, so
    // the width growth and the 3 px padding above and below
    // the line hold at every size. Per venue like the other
    // ticker settings.
    tickerSize: 100,
    // Ticker speed (Bruce, Dec 8, 2026): a percentage of the
    // ticker's base scroll pace (about 40 characters per second
    // at 100%), driven by the speed slider in the Ticker
    // settings. Bruce found the base pace too fast, so the
    // default is 70, deliberately slower than the pace the
    // singer display has today; a venue with nothing saved runs
    // at 70, not at the old 100. lib/ticker.js clamps to
    // 50..150 and owns the duration math (the duration scales
    // inversely with the percentage). Per venue like the other
    // ticker settings.
    tickerSpeed: 70,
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
    // The default is OFF and loadSettings forces it off on
    // every load (see there): Bruce (Dec 5, 2026) wants Auto
    // start to LOAD UNCHECKED, because a tab that booted with
    // it on armed the filler at boot and the room got filler
    // before anyone touched anything. Checking the box turns
    // it on for the session; a reload starts unchecked again.
    autoMusic: false,
    // Filler mode (v3.9.37): whether filler music is on at all.
    // It used to live only in memory (state.filler, default
    // false), so a tab reload silently turned the filler off
    // while autoMusic still read ON: a song then ended into
    // dead air, and the silence cutover never fired, because
    // every automatic-filler gate (onTrackEnded, and
    // fillerLooksStartable for the cutover) requires the mode.
    // Persisted per venue like autoMusic, so a reload restores
    // the mode exactly as the host left it.
    filler: false,
    // Filler folder name (v3.9.12): the display name of the
    // background-music folder picked in the filler settings.
    // The folder handle itself lives in the 'handles' store
    // (key 'fillerFolder'); only the name travels in settings.
    fillerFolderName: '',
    // Overall (karaoke) volume: 0..1, the Player volume
    // slider's level, mirrored live in state.volume. It used
    // to live ONLY in state, re-initialized on every load, so
    // the slider reset between shows. Bruce (Dec 8, 2026):
    // both volumes are retained show to show, and both start
    // at 50% when nothing was ever saved. Persisted as a
    // global setting (one machine, one output level, like the
    // filler volume below); loadSettings restores it into
    // state.volume, and the slider persists it on release.
    volume: 0.5,
    // Filler volume (v3.9.28): 0..1, multiplies ONLY the filler
    // paths (local filler through applyGain, Spotify filler
    // through applySpotifyVolume). Karaoke tracks keep using
    // state.volume (the Player volume slider) unchanged.
    // Default 0.5 since Dec 8, 2026 (Bruce, above); it was
    // 0.9 before.
    fillerVolume: 0.5,
    // System sync (audio/lyrics sync): one player-level offset
    // in milliseconds, -300..+300, added to the loaded track's
    // own syncOffsetMs to form the effective graphics offset
    // (lib/sync.js). Positive = graphics rendered later.
    systemSyncOffsetMs: 0,
    // Per-output-device sync trims (Dec 20, 2026): a map from
    // output device label (the name Chrome shows) to a trim in
    // milliseconds, added to the effective graphics offset
    // while that device is the selected karaoke output
    // (lib/sync.js). A global setting like the output device
    // choice itself: the delay belongs to the machine's
    // hardware, not to a venue. Devices with no entry trim 0.
    deviceSyncTrimsMs: {},
    // Karaoke output device (Dec 8, 2026): the deviceId of the
    // audio output the KARAOKE track path is routed to, chosen
    // in the player settings; '' is the system default. A
    // global setting (one machine's hardware, like the volume
    // levels), persisted per machine and applied on load
    // before the first track plays (the context is built on
    // it). The filler paths are never routed by it: the
    // dropdown is tied to the karaoke track only (Bruce).
    karaokeOutputDeviceId: ''
};

// Per-venue display settings (v3.9.8): the ticker, background
// image/video, overlays, and logo follow the venue the player is
// running for, so each venue keeps its own look. The keys are
// namespaced by venueId (see lib/db.js for the scheme). A few
// settings stay global: the Spotify client ID, because the
// Spotify account (tokens in the 'meta' store) is shared across
// venues, exactly like the library and the folder handle; and
// the filler folder name, because the filler folder is one machine
// folder, not a per-venue choice; and the volume levels (the
// filler volume, v3.9.28, and the overall karaoke volume),
// because they are one machine's output levels, like the
// folder, so the dashboard and the player always share them.
const GLOBAL_SETTING_KEYS = { spotifyClientId: true, fillerFolderName: true, fillerVolume: true, volume: true, systemSyncOffsetMs: true, karaokeOutputDeviceId: true, deviceSyncTrimsMs: true };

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
            // localStorage too (Dec 7, 2026): the singer display
            // falls back to it when it is opened from the
            // dashboard in a fresh tab, whose sessionStorage is
            // the dashboard's session and never held this venue.
            try { localStorage.setItem('playerVenueId', state.venueId); } catch (e) {}
            return state.venueId;
        }
    } catch (e) {}
    try { state.venueId = sessionStorage.getItem('playerVenueId') || null; } catch (e) { state.venueId = null; }
    if (!state.venueId) {
        try { state.venueId = localStorage.getItem('playerVenueId') || null; } catch (e) { state.venueId = null; }
    }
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
    // Auto start loads UNCHECKED (Bruce, Dec 5 2026): whatever
    // a previous session stored, a fresh player load starts
    // with auto music off, so the boot resume below can never
    // arm or start the filler before the host touches anything
    // (his live log showed the filler starting at every boot
    // because the setting had persisted on). The stored value
    // is deliberately NOT honored here and NOT written back:
    // checking the box (or the dashboard toggle) turns it on
    // for this session through saveSetting as usual, and the
    // next reload starts unchecked again.
    state.settings.autoMusic = false;
    // v3.9.37: restore the filler mode with the settings, so a
    // tab reload keeps it exactly as the host left it. It must
    // land before applySettingsToUI, which paints the filler
    // toggle button from state.filler.
    state.filler = !!state.settings.filler;
    // The overall volume restores with the settings (Bruce,
    // Dec 8, 2026: retained show to show). state.volume is the
    // live level every gain path reads, so the stored setting
    // lands there before the UI paints and before anything can
    // sound. The settings object already carries the default
    // (0.5) when nothing was ever stored; the clamp only guards
    // a corrupt stored value. Kept inline (no helper) so the
    // extracted-harness tests that run loadSettings alone keep
    // working.
    const storedVolume = Number(state.settings.volume);
    state.volume = isFinite(storedVolume) ? Math.max(0, Math.min(1, storedVolume)) : 0.5;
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
    setChecked('tickerEnabledChk', s.tickerEnabled);
    set('tickerTextInput', s.tickerText);
    setChecked('tickerIncludeNextChk', s.tickerIncludeNext);
    set('tickerCountInput', s.tickerCount);
    set('tickerSizeSlider', tickerSizeLevel());
    updateTickerSizeLabel();
    set('tickerSpeedSlider', tickerSpeedLevel());
    updateTickerSpeedLabel();
    set('tickerFormatSel', s.tickerFormat);
    const setName = (id, v) => { const el = $(id); if (el) el.textContent = v ? v : 'none'; };
    setName('bgImageName', s.backgroundImageName);
    setName('bgVideoName', s.backgroundVideoName);
    set('fillerSourceSel', s.fillerSource);
    set('spotifyClientIdInput', s.spotifyClientId);
    set('spotifyPlaylistSel', s.spotifyPlaylistId);
    setChecked('autoMusicChk', s.autoMusic);
    // v3.9.28: filler volume slider (0..100 in the UI, 0..1 in
    // settings). Set from the setting, like the other filler
    // controls, so a dashboard change shows up here on the
    // next settings broadcast.
    set('fillerVolumeSlider', Math.round(fillerVolumeLevel() * 100));
    // v3.9.36: the playback-controls copies of the filler volume
    // slider and the auto music checkbox drive the same settings,
    // so they are written here too; either copy follows a change
    // made in the other copy, in Settings, or on the dashboard.
    set('fillerVolumeSliderPlayback', Math.round(fillerVolumeLevel() * 100));
    // The karaoke volume slider paints from state.volume,
    // which loadSettings restored from the persisted setting,
    // so a reopened player shows the level the last show left
    // (and the first sound matches the slider, because the gain
    // paths read the same state.volume).
    set('volumeSlider', Math.round(Math.max(0, Math.min(1, Number(state.volume) || 0)) * 100));
    // v3.9.52: the percentage readouts next to the sliders.
    updateVolumeLabels();
    setChecked('autoMusicPlaybackChk', s.autoMusic);
    // Dec 8, 2026: the output device dropdown paints from the
    // saved choice and the last enumeration (refreshed at boot
    // and on devicechange).
    paintOutputDeviceUI();
    // Dec 9, 2026: the Permissions panel paints with the
    // rest of the settings (its states are collected fresh
    // on every paint).
    paintPermissionsPanel();
    updateSyncUI();
    updateTrackVolumeUI();
    updateFillerToggleBtn();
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
                reasonEl.textContent = 'This page is not on a secure connection (HTTPS), and the folder picker needs HTTPS. Open the player at this server\'s public HTTPS address (the player page address you use for shows) instead of a plain http or LAN-IP address.';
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
    clearHandleCaches();
    folderAttached = true;
    updateFolderUI();
    // Dec 9, 2026: an attached drive gets the keep-alive
    // touch, so its idle spin-down timer never accumulates
    // during the show (see driveKeepAliveTick below).
    startDriveKeepAlive();
    // v3.9.119: a folder just became linked (pick, reconnect
    // or the boot restore all funnel through here), so its
    // drive copy joins the three-copy library check. The
    // check is guarded and async; at boot the show link is
    // usually not up yet, so that run weighs the drive and
    // browser copies, and the link-ready run re-checks with
    // the server in the picture.
    syncLibraryFromMaster().catch(() => {});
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
    stopDriveKeepAlive();
    rootHandle = null;
    rootName = '';
    resolver = null;
    clearHandleCaches();
    folderAttached = false;
    try { await DB.clearHandle(); } catch (e) {}
    updateFolderUI();
    setFolderStatus('Folder forgotten. Pick a folder to begin again.');
}

// Dec 9, 2026: drive resilience around the karaoke folder
// (Bruce's TOSHIBA EXT USB drive). Two small reads, both
// through the same bounded race as every other drive read:
// - a boot check (checkDriveAtBoot, called from init once
//   the folder is restored), so a drive that is not
//   answering is known at setup instead of at the first
//   song;
// - a keep-alive touch every few minutes while a folder is
//   attached, so the drive's own idle spin-down timer never
//   accumulates the idle minutes it needs during a show.
//   The Dec 9 test session's first load timed out after the
//   drive sat untouched for ~19 minutes; the touch is one
//   directory-entry resolution, cheap and yielded, and it
//   never blocks or delays a load or playback.
// The probe both share is one directory-entry resolution,
// the cheapest read the handle offers. A probe failure is a
// warning, never a state change: nothing is marked
// corrupted and the folder stays attached.
const DRIVE_KEEPALIVE_MS = 180000;
let driveKeepAliveTimer = null;
let driveProbeBusy = false;

async function probeDrive() {
    if (!rootHandle) return false;
    try {
        await raceReadTimeout((async () => {
            await rootHandle.values().next();
            return true;
        })(), 'a test read of the karaoke drive');
        return true;
    } catch (e) {
        return false;
    }
}

async function checkDriveAtBoot() {
    if (!rootHandle) return false;
    const ok = await probeDrive();
    if (ok) {
        loadLog('drive check', 'the karaoke drive (' + (rootName || 'folder') + ') answered a test read at startup');
    } else {
        loadLog('drive check', 'the karaoke drive (' + (rootName || 'folder') + ') did NOT answer a test read at startup; check it is connected and awake before the first song');
    }
    return ok;
}

async function driveKeepAliveTick() {
    if (!rootHandle || driveProbeBusy) return;
    driveProbeBusy = true;
    try {
        const ok = await probeDrive();
        if (!ok) loadLog('drive keep-alive failed', 'the keep-alive test read did not answer; the drive may be going away');
    } catch (e) {
        // probeDrive already swallows read errors; this guard
        // exists so a tick can never throw into the interval.
    } finally {
        driveProbeBusy = false;
    }
}

function startDriveKeepAlive() {
    stopDriveKeepAlive();
    if (!rootHandle) return;
    driveKeepAliveTimer = setInterval(() => { driveKeepAliveTick().catch(() => {}); }, DRIVE_KEEPALIVE_MS);
}

function stopDriveKeepAlive() {
    if (driveKeepAliveTimer) { clearInterval(driveKeepAliveTimer); driveKeepAliveTimer = null; }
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
    // v3.9.46: try every candidate until one opens. A stale entry
    // (a file deleted, moved, or locked since the folder was
    // enumerated) used to end the pick with null on the first
    // getFile() failure, so one bad entry killed the auto-start
    // whenever the random pick landed on it (measured 8 nulls in
    // 12 picks with 4 stale entries among 6 files), and the other
    // files in the folder never got a chance. The order is
    // shuffled, so the pick stays random; the no-repeat rule above
    // still keeps the file that just played out of the pool.
    const order = pool.slice();
    for (let i = order.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        const tmp = order[i]; order[i] = order[j]; order[j] = tmp;
    }
    for (const pick of order) {
        try {
            const file = await pick.handle.getFile();
            lastFillerFileName = pick.path;
            return file;
        } catch (e) { /* try the next file in the folder */ }
    }
    return null;
}

// --- the filler deck: the local filler's own audio path -------------------
// Bruce (Dec 5, 2026, after the third live test): the filler
// needs "a second audio path that can play at the same time
// as the karaoke track." Until now local filler was not a
// second path at all: playFillerFile loaded the file through
// finishLoad as a pseudo queue item, so it played through the
// karaoke track's exact chain (SoundTouch pipeline, analyser,
// the one shared gainNode, the one fadeLevel) in the karaoke
// track's one slot (state.current). The two could never sound
// together, every karaoke fade, stop and seek acted on the
// filler directly, and a filler start had to wait until the
// karaoke track was fully stopped and unloaded.
// The deck is the genuinely separate path: its own
// AudioContext (fillerCtx), its own gain (fillerGainNode)
// wired straight to that context's destination, its own
// buffer sources, and its own fade level and generation
// counter. Nothing in the karaoke lifecycle holds a reference
// to any of it, so karaoke load/play/pause/stop/seek/fades
// cannot disconnect, suspend, mute or strand the deck, and
// the deck can sound while a karaoke track is loaded and
// playing (the silence-onset overlap does exactly that). The
// deck's level is the same product the shared gain used to
// compute for a filler track: the player volume (the master)
// x the filler volume x the deck fade.
// state.fillerDeck is the live deck entry ({ file, label,
// buffer, source, playing, stopped }) or null.
// isFillerCurrent() reads it, so every existing "filler on
// stage" gate keeps its meaning while state.current goes back
// to meaning the karaoke track only.
let fillerCtx = null, fillerGainNode = null;
let localFillerFadeLevel = 1;        // deck gain multiplier, 0..1
const localFillerFadeGen = { n: 0 }; // deck volume ramps

// The deck context, created FOR the saved output device
// (v3.9.101, Bruce reversing the Dec 8 karaoke-only split:
// "I do want the filler songs linked to the selected audio
// device"). Same construction as createKaraokeAudioContext:
// the sinkId option at construction, plain construction as
// the fallback; applyFillerOutputDevice aligns the sink on
// the built context (the vanished-device fallback, a
// mid-show device change).
function createFillerAudioContext() {
    const AC = window.AudioContext || window.webkitAudioContext;
    const id = savedKaraokeOutputDeviceId();
    if (id) {
        try { return new AC({ sinkId: id }); } catch (e) { /* plain construction below */ }
    }
    return new AC();
}

// Route the LOCAL filler deck to the same device the karaoke
// track uses, with the same fallback: a saved device that is
// not connected (on a known device list) routes to the
// system default and the saved choice is kept for its
// return. Called from applyKaraokeOutputDevice, so the
// settings change, a device plug/unplug, and the boot apply
// all move the deck with the karaoke output. Spotify filler
// is NOT routable this way: the Web Playback SDK plays
// inside its own iframe and exposes no media element or
// output API (see the settings note in paintOutputDeviceUI).
async function applyFillerOutputDevice() {
    if (!fillerCtx || typeof fillerCtx.setSinkId !== 'function') return;
    const id = savedKaraokeOutputDeviceId();
    let target = id;
    if (id && karaokeDeviceListKnown && !karaokeDeviceList.some(d => d.deviceId === id)) {
        target = '';
        loadLog('filler output device fallback', 'the saved output device is not connected; the local filler fell back to the system default (the saved choice is kept and returns when the device does)');
    }
    if ((fillerCtx.sinkId || '') === target) return;
    try {
        await fillerCtx.setSinkId(target);
        loadLog('filler output device routed', 'the local filler now plays through ' + (target ? 'the chosen device' : 'the system default'));
    } catch (e) {
        loadLog('filler output device fallback', 'routing the local filler output failed (' + (e && e.message ? e.message : e) + '); the system default output is used');
        try { await fillerCtx.setSinkId(''); } catch (e2) {}
    }
}

function ensureFillerAudio() {
    if (!fillerCtx) {
        fillerCtx = createFillerAudioContext();
        fillerGainNode = fillerCtx.createGain();
        fillerGainNode.gain.value = state.volume * fillerVolumeLevel() * localFillerFadeLevel;
        fillerGainNode.connect(fillerCtx.destination);
        // Align the fallback case (the saved device is gone
        // and construction landed on the default, or the
        // sinkId construction was refused): fire and forget,
        // the deck's first start must not wait on it.
        applyFillerOutputDevice().catch(() => {});
    }
    if (fillerCtx.state === 'suspended') fillerCtx.resume();
    return fillerCtx;
}

function applyFillerGain() {
    if (fillerGainNode) fillerGainNode.gain.value = state.volume * fillerVolumeLevel() * localFillerFadeLevel;
}

async function fadeFillerDeckTo(target, ms) {
    return rampTo(() => localFillerFadeLevel, v => { localFillerFadeLevel = v; applyFillerGain(); }, target, ms, localFillerFadeGen);
}

// Stop a deck entry's source without running the track-ended
// flow (a deliberate stop: fade-out, pause, replacement).
function stopFillerDeckSource(deck) {
    if (!deck || !deck.source) return;
    deck.stopped = true;
    try { deck.source.onended = null; } catch (e) {}
    try { deck.source.stop(); } catch (e) {}
    deck.source = null;
}

// Start a decoded filler file on the deck. The fade-in runs
// in the background (v3.9.34's rule, as playFillerFile has
// always done): the start must not hold the poll round.
function startFillerDeck(file, buffer, fadeMs) {
    ensureFillerAudio();
    if (state.fillerDeck) stopFillerDeckSource(state.fillerDeck);
    const deck = {
        file, label: file.name.replace(/\.[^.]+$/, ''), buffer,
        source: null, playing: false, stopped: false
    };
    const source = fillerCtx.createBufferSource();
    source.buffer = buffer;
    source.connect(fillerGainNode);
    source.onended = () => { onFillerDeckEnded(deck); };
    deck.source = source;
    state.fillerDeck = deck;
    // A deck start is the filler's load: re-arm the track-end
    // guard the way finishLoad does for every load (v3.9.26),
    // or the guard a previous track end left set would
    // swallow this deck entry's own end.
    trackEnding = false;
    localFillerFadeLevel = 0;
    applyFillerGain();
    source.start(0);
    deck.playing = true;
    state.playing = true;
    updatePlayButton();
    if (typeof updateFillerToggleBtn === 'function') updateFillerToggleBtn();
    fadeFillerDeckTo(1, fadeMs || FADE_MS).catch(() => {});
    return deck;
}

// Stop the deck outright and clear it (the end state of a
// filler fade-out, and of any full filler stop).
function stopFillerDeck() {
    const deck = state.fillerDeck;
    if (!deck) return;
    state.fillerDeck = null;
    stopFillerDeckSource(deck);
    deck.playing = false;
    if (!state.current) state.playing = false;
    localFillerFadeGen.n++;
    localFillerFadeLevel = 1;
    applyFillerGain();
    updatePlayButton();
    if (typeof updateFillerToggleBtn === 'function') updateFillerToggleBtn();
}

// Pause the deck in place (the dashboard pause command while
// filler is sounding and no karaoke track is loaded): the
// source stops, the deck entry stays, so the filler gates
// keep seeing the filler as on stage, exactly as a paused
// filler pseudo item used to read. Nothing resumes the deck
// in place: Play hands the stage to the next singer (the
// contract in resumePlayback), and Stop filler clears the
// deck through fadeOutFiller.
function pauseFillerDeck() {
    const deck = state.fillerDeck;
    if (!deck || !deck.playing) return;
    stopFillerDeckSource(deck);
    deck.playing = false;
    if (!state.current) state.playing = false;
    updatePlayButton();
    broadcastState();
}

// The deck's source reached the end of its file on its own:
// the filler track ended. The decisions that follow (restart
// the filler, hold on the stop latch, hand the stage to a
// waiting singer) are onTrackEnded's filler branch, unchanged
// since v3.9.12, so the finished deck entry is presented to
// it as the filler pseudo item it has always handled. The
// pseudo item exists only for the length of that call; it is
// never loaded and never plays.
async function onFillerDeckEnded(deck) {
    if (deck.stopped || state.fillerDeck !== deck) return; // a deliberate stop, or already replaced
    state.fillerDeck = null;
    deck.playing = false;
    deck.source = null;
    if (!state.current) state.playing = false;
    localFillerFadeLevel = 1;
    applyFillerGain();
    if (state.current) {
        // A karaoke track is on stage (the deck started at
        // the silence onset and its file was shorter than the
        // overlap): the deck ending underneath the track
        // changes nothing. The track's own end flow starts a
        // fresh filler when it finishes.
        return;
    }
    state.current = {
        item: { queueId: 'filler-deck', trackId: '', artist: '', title: deck.label, singer: '', kind: 'audio', rotation: 0, paused: false },
        kind: 'audio', trackId: '', artist: '', title: deck.label, singer: '',
        audioBuffer: deck.buffer, cdgData: null, videoUrl: null, audioUrl: null, cdgUrl: null,
        useVideoAudio: true, lyrics: null, lyricsText: null
    };
    // The deck's end is a fresh end event: re-arm the
    // track-end guard before presenting it. The end that set
    // the guard may have started no new load (the deferred
    // karaoke end during the overlap leaves it set), and
    // onTrackEnded would swallow this end whole.
    trackEnding = false;
    await onTrackEnded();
}

// Play one audio File from the filler folder on the filler
// deck (its own audio path, above), fading in from silence.
// The deck entry is never in the queue and never marked sung.
// preDecoded (the filler pre-load) supplies the
// already-decoded buffer and skips the read + decode here.
async function playFillerFile(file, fadeMs, preDecoded, forLoadWindow, startGen) {
    let audioBuf;
    try {
        ensureFillerAudio();
        audioBuf = preDecoded || await fillerCtx.decodeAudioData(await file.arrayBuffer());
    } catch (e) {
        fillerLog('error', 'filler=local file; file=' + file.name + '; error=' + (e && e.message ? e.message : e));
        setFillerStatus('Could not play filler file ' + file.name + ': ' + (e && e.message ? e.message : e));
        return false;
    }
    // Dec 6, 2026: the decode above is exactly the window Ken's
    // review flagged: a Stop pressed during it found no deck
    // yet and did nothing, so the deck started after the stop.
    // A stop or takeover bumps fillerStartGen; a stale
    // generation here means this start was cancelled while it
    // decoded, so drop the file instead of starting the deck.
    if (startGen !== fillerStartGen) {
        fillerLog('start cancelled', 'reason=a filler stop or stage takeover landed while the filler file was decoding; filler=local file; file=' + file.name);
        return false;
    }
    // v3.9.57: the decode above can take seconds on a big file;
    // if a karaoke track was loaded or started loading meanwhile,
    // drop this filler file instead of stomping the stage. The
    // one exception is the track the silence onset is ending
    // (onsetFire): the deck start is supposed to land while
    // that track is still on stage, on the filler's own path.
    // Dec 6, 2026: the load-window start (forLoadWindow) is the
    // second exception, as at startFillerTrack's gates.
    if ((state.current && !state.current.onsetFire) || (state.loadingQueueId && !forLoadWindow)) return false;
    const label = file.name.replace(/\.[^.]+$/, '');
    startFillerDeck(file, audioBuf, fadeMs);
    $('nowLine').textContent = label;
    setNowSubLine('Filler music');
    $('lyricsBox').style.display = 'none';
    broadcastState();
    broadcastQueue();
    fillerLog('started', 'source=' + fillerSourceForLog() + '; filler=local file; identity=' + label + '; file=' + file.name);
    fillerLog('audio path', 'filler=local file; path=independent filler deck (its own audio context and gain, straight to the output); the karaoke path shares nothing with it, so no karaoke load, play, stop, seek or fade can cut it, and it can sound while a karaoke track plays');
    setFillerStatus('Playing filler: ' + label);
    return true;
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
        kind: Files.kindFor(fnam, mediatype, false),
        origin: 'lyrx',
        lyrxAlbum: String(attrs.albm || ''),
        lyrxTrack: String(attrs.trck || ''),
        lyrxPath: fnam,
        lyrxPitchKey: String(attrs.pitch_key || ''),
        // v3.9.17: the XML duration_ms (ms; -1 when unknown).
        // The dashboard track picker shows it as the Time column.
        durationMs: (attrs.duration_ms === undefined || attrs.duration_ms === null) ? -1 : (isNaN(parseInt(attrs.duration_ms, 10)) ? -1 : parseInt(attrs.duration_ms, 10)),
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
        edited: false,
        syncOffsetMs: 0,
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
    // Round two (see healTrackSource): records already in
    // IndexedDB in the degraded shape heal as they load, and
    // the healed routing is written back so it stays healed.
    for (const t of tracks) {
        const before = t ? t.source : undefined;
        healTrackSource(t);
        if (t && t.source !== before) {
            try { await DB.putTrack(sanitiseTrack(t)); } catch (e) {}
        }
    }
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
        // Per-track sync offsets survive a re-import for every
        // track, edited or not (they are not XML data).
        const prevAny = state.libraryById ? state.libraryById.get(rec.id) : null;
        if (prevAny && prevAny.syncOffsetMs) rec.syncOffsetMs = clampSyncMs(prevAny.syncOffsetMs);
        // The player's own values survive a re-import too.
        // The import rebuilds every record from the XML and
        // replaces the whole library with the result, so
        // anything the XML does not carry would be silently
        // wiped: a host-typed key (keyManual) must win over
        // the XML pitch_key (Bop To The Top's XML key is
        // blank: the host's typed key was the only one it
        // would ever have, and a re-import erased it), a
        // host-typed BPM likewise, and detected BPM/key
        // values plus the analysis stamps carry so a
        // re-import neither loses the detector's work nor
        // re-runs it over the whole library. The stored audio
        // end (detected or host-typed) carries too: the XML
        // has no field for it at all. An imported
        // pitch_key still wins over a merely detected key:
        // when LYRX itself gains a key, the import is the
        // authority for that field.
        if (prevAny) {
            if (prevAny.keyManual && trackHasKey(prevAny)) {
                rec.lyrxPitchKey = prevAny.lyrxPitchKey;
                rec.keyManual = true;
                if (prevAny.keyMode) rec.keyMode = prevAny.keyMode;
            } else if (!trackHasKey(rec) && trackHasKey(prevAny)) {
                rec.lyrxPitchKey = prevAny.lyrxPitchKey;
                if (prevAny.keyManual) rec.keyManual = true;
                // The mode describes the carried tonic, so it
                // carries with it (the XML has no mode field:
                // without this a re-import would keep a minor
                // key's tonic and silently drop its minor).
                if (prevAny.keyMode) rec.keyMode = prevAny.keyMode;
            }
            if (trackHasBpm(prevAny)) {
                rec.bpm = prevAny.bpm;
                rec.bpmManual = !!prevAny.bpmManual;
            }
            // The stored audio end carries the same way: the
            // XML carries no audio-end field at all, so the
            // player's detected (or host-typed) value is the
            // only one there is, and losing it on a re-import
            // would send every much-used song back through
            // detection. The manual mark carries with it.
            const prevEndMs = Number(prevAny.audioEndMs);
            if (isFinite(prevEndMs) && prevEndMs > 0) {
                rec.audioEndMs = Math.round(prevEndMs);
                rec.audioEndManual = !!prevAny.audioEndManual;
            }
            // The stored audio start carries the same way
            // (the XML has no audio-start field either); zero
            // is a real detected value here, so >= 0. The
            // manual mark carries with it, like the audio
            // end's: a host-dragged start the import dropped
            // the mark from would be silently re-detected
            // over on the next load.
            const prevStartMs = Number(prevAny.audioStartMs);
            if (isFinite(prevStartMs) && prevStartMs >= 0) {
                rec.audioStartMs = Math.round(prevStartMs);
                rec.audioStartManual = !!prevAny.audioStartManual;
            }
            // The per-track volume trim carries the same way:
            // the XML has no volume field, so the host's saved
            // trim is the only one there is, and losing it on a
            // re-import would silently reset every trimmed
            // track to its recorded level. Unity is the field's
            // absence, so only a real trim carries.
            const prevVol = Number(prevAny.trackVolume);
            if (isFinite(prevVol) && prevVol > 0 && prevVol <= 2) {
                const prevVolRounded = Math.round(prevVol * 100) / 100;
                if (prevVolRounded !== 1) rec.trackVolume = prevVolRounded;
            }
            if (prevAny.autoAnalysed) rec.autoAnalysed = true;
            const prevVer = Number(prevAny.analysisVersion);
            if (isFinite(prevVer) && prevVer > 0) rec.analysisVersion = Math.floor(prevVer);
            // The custom title card carries the same way: the
            // XML has no title-card field, so a Creator-built
            // track's card would vanish on the first re-import
            // without this.
            if (prevAny.titleCard) rec.titleCard = String(prevAny.titleCard);
            // The corrupt mark carries the same way: the XML
            // has no corrupted field at all, so without this a
            // re-import silently un-marks every track the load
            // or prefetch path had marked, and the next backup
            // push then erases the mark from the server library
            // file too. After such an import no surface (the
            // library row, the Edit panel, either picker) holds
            // a mark to badge or a Recheck to offer, even though
            // the file itself is still unreadable or uses an
            // unsupported compression: that is how the Weezer
            // SC8562-02 mark vanished from every UI in the
            // v3.9.78 live test while the file stayed Deflate64.
            if (prevAny.corrupted) rec.corrupted = prevAny.corrupted;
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
    // The library changed: the server backup is due for a
    // push (the catalog singer search sees derives from it).
    // An import replaces the whole library, so the backup
    // push is a full snapshot, not a delta.
    noteBackupFullDue();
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
                pushTrackToServer(rec);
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

// The file name a record's playback routing can be
// re-derived from: the resolved path field, else the last
// segment of the resolved relative path, else the LYRX
// path's last segment. All three name the same file at
// different points in a record's life; the first one the
// record still carries wins.
function trackFileName(rec) {
    if (!rec) return '';
    if (rec.path) return String(rec.path);
    if (Array.isArray(rec._rel) && rec._rel.length) return String(rec._rel[rec._rel.length - 1] || '');
    if (rec.lyrxPath) return String(rec.lyrxPath).split('/').filter(Boolean).pop() || '';
    return '';
}

// Round two on the degraded-record failures (Dec 7, 2026):
// PR #168 stopped the server library file's cleaner from
// dropping the playback fields, but the records it had
// ALREADY degraded are still what the live file (and this
// player's IndexedDB, via adoption) holds, and for a CDG
// track whose file is a ZIP the dropped field that matters
// is `source`. Load, the prefetch warm build, and the
// corrupt-mark recheck all route zip-vs-loose on
// `track.source === 'zip'` alone, so a zip record that lost
// its source takes the loose-pair branch and reports "The
// .cdg file next to the mp3 is missing" for a pair that
// lives inside the archive (the Weezer SC8562-02 mark, set
// by a prefetch when the record still routed as a zip, has
// routed loose ever since its own write-through came back
// cleaned, so its recheck could never reach the zip reader).
// The routing is therefore re-derived from the record's own
// file name wherever a record enters or is rewritten: a
// .zip file is a zip track (never a loose pair, so the
// extension also corrects a wrong stored source), and an
// audio file with no stored source is a loose/audio file.
// Records heal on first contact, no re-import, no manual
// repair of the server file.
function healTrackSource(rec) {
    if (!rec || rec.kind !== 'cdg') return rec;
    const ext = Files.extOf(trackFileName(rec));
    if (ext === '.zip') {
        if (rec.source !== 'zip') rec.source = 'zip';
    } else if (!rec.source && Files.isAudioExt(ext)) {
        rec.source = 'file';
    }
    return rec;
}

// Strip in-memory-only fields before IndexedDB writes.
function sanitiseTrack(rec) {
    const out = Object.assign({}, rec);
    delete out._hay;
    // Phase 3 (Dec 14, 2026, Decisions 5 and 3): the track
    // notes field is dropped (nothing outside the system ever
    // used it, Bruce confirmed), and the phantom `key` field
    // the factories used to stamp is deleted on sight; the
    // real key field is lyrxPitchKey. Old records that still
    // carry either lose them at the next write.
    delete out.notes;
    delete out.key;
    // Guarded: several test harnesses extract sanitiseTrack
    // on its own, without the heal helpers in scope.
    if (typeof healTrackSource === 'function') healTrackSource(out);
    // Phase 3 zip-verification inversion (Decision 3): the
    // server library backup stores zipVerified:true ONLY on
    // records whose zip was actually opened and checked, and
    // omits it otherwise; the player's in-memory convention is
    // the inverse (zipUnverified true = not yet checked). A
    // record arriving WITH a zipVerified field is in the
    // server shape: translate it, and never let the server
    // field itself ride into IndexedDB.
    if (rec && 'zipVerified' in rec) {
        if (rec.zipVerified === true) out.zipUnverified = false;
        else if (out.source === 'zip') out.zipUnverified = true;
        else delete out.zipUnverified;
        delete out.zipVerified;
    } else if (out.source === 'zip' && !('zipUnverified' in out)) {
        // A zip record carrying NEITHER flag is in the stored
        // shape with the verified mark absent, which means
        // not checked (working-shape records always carry
        // zipUnverified explicitly: the factories and the
        // import stamp it). Mark it unverified so a restore
        // keeps the distinction the old stored flag carried.
        out.zipUnverified = true;
    }
    // Per-track sync offset: normalised on every serialize, so
    // it persists through IndexedDB and (via backupForPush, which
    // also goes through this shape) the server library backup.
    // Phase 3: zero is the default and is OMITTED (readers all
    // treat absence as 0), so untouched records stay clean.
    const syncVal = clampSyncMs(rec ? rec.syncOffsetMs : 0);
    if (syncVal !== 0) out.syncOffsetMs = syncVal;
    else delete out.syncOffsetMs;
    // Per-track volume trim (lib/trackvolume.js): a gain
    // multiplier 0..2, normalised on every serialize the same
    // way, so it persists through IndexedDB and the server
    // library file. Unity is the field's ABSENCE: a no-op trim
    // is dropped here, so untouched records stay clean and a
    // slider returned to the middle clears the saved trim
    // everywhere the record travels. Zero is a real trim (the
    // host muted the track), so the keep test is not a
    // truthiness one.
    const trackVolVal = Number(rec ? rec.trackVolume : NaN);
    const trackVolRounded = isFinite(trackVolVal)
        ? Math.round(Math.max(0, Math.min(2, trackVolVal)) * 100) / 100 : NaN;
    if (isFinite(trackVolRounded) && trackVolRounded !== 1) out.trackVolume = trackVolRounded;
    else delete out.trackVolume;
    // Detected / manual BPM (lib/analysis.js): normalised the
    // same way. bpmManual marks a value the host typed in, so
    // detection never replaces it; autoAnalysed marks that the
    // one-time detection pass has run for this track.
    const bpmVal = Number(rec ? rec.bpm : NaN);
    if (isFinite(bpmVal) && bpmVal > 0) {
        out.bpm = Math.round(bpmVal * 100) / 100;
        out.bpmManual = !!(rec && rec.bpmManual);
    } else {
        delete out.bpm;
        delete out.bpmManual;
    }
    if (rec && rec.autoAnalysed) out.autoAnalysed = true;
    else delete out.autoAnalysed;
    // The detector version that ran the pass (lib/analysis.js
    // ANALYSIS_VERSION). A track stamped by an older detector
    // gets one re-check under a newer one for any field still
    // blank; records from the first detector (v3.9.58) carry
    // autoAnalysed with no stamp and are read as version 1.
    const analysisVer = Number(rec ? rec.analysisVersion : NaN);
    if (isFinite(analysisVer) && analysisVer > 0) out.analysisVersion = Math.floor(analysisVer);
    else delete out.analysisVersion;
    // A host-typed key (the KEY row edit) is marked keyManual,
    // the key's mirror of bpmManual: the mark is what tells
    // the LYRX re-import merge that this pitch_key is the
    // host's own value and must win over the XML's, and what
    // tells detection to leave the field alone even if the
    // value itself is ever lost. The mark only rides a record
    // that actually carries a key; a mark with no key is
    // dropped here so it can never strand a blank field
    // against the detector.
    const keyVal = Number(rec ? rec.lyrxPitchKey : NaN);
    if (rec && rec.keyManual && isFinite(keyVal) && keyVal >= 1 && keyVal <= 12) out.keyManual = true;
    else delete out.keyManual;
    // The key's mode (keyMode: 'major' | 'minor'), the mode
    // field that rides alongside the tonic (lib/keyname.js):
    // the detector's winning profile since v3, or the mode
    // the host typed with the key ('Bm'). The tonic number
    // alone cannot say major from minor, so without this the
    // record loses the distinction at every save. Like the
    // manual mark, the mode only rides a record that actually
    // carries a key; a mode with no key is dropped here.
    const keyModeVal = (rec && typeof rec.keyMode === 'string')
        ? rec.keyMode.trim().toLowerCase() : '';
    if (isFinite(keyVal) && keyVal >= 1 && keyVal <= 12 &&
        (keyModeVal === 'minor' || keyModeVal === 'major')) out.keyMode = keyModeVal;
    else delete out.keyMode;
    // The stored audio end (lib/audioend.js detection, or
    // the host's END readout edit): integer milliseconds,
    // the durationMs convention. audioEndManual marks a
    // host-typed value, the audio end's mirror of bpmManual:
    // detection never replaces it, and the re-import merge
    // carries it because the XML has no audio-end field at
    // all. Like the key mark, the mark only rides a record
    // that actually carries a value; a mark with no value is
    // dropped here so it can never block a fresh detection.
    const audioEndVal = Number(rec ? rec.audioEndMs : NaN);
    if (isFinite(audioEndVal) && audioEndVal > 0) {
        out.audioEndMs = Math.round(audioEndVal);
        out.audioEndManual = !!(rec && rec.audioEndManual);
    } else {
        delete out.audioEndMs;
        delete out.audioEndManual;
    }
    // The stored audio start (lib/audioend.js head
    // detection): integer milliseconds, the same convention.
    // Unlike the end, ZERO is a real value here (the music
    // starts with the file), so the keep test is >= 0; an
    // absent field means never detected, and dropping it
    // here would send the track back through detection on
    // every restore. audioStartManual marks a value the host
    // set with the START readout, the audio start's mirror
    // of audioEndManual: detection never replaces it, and
    // the re-import merge carries it because the XML has no
    // audio-start field at all. Like the end's mark, the
    // mark only rides a record that actually carries a
    // value; a mark with no value is dropped here so it can
    // never block a fresh detection.
    const audioStartVal = Number(rec ? rec.audioStartMs : NaN);
    if (isFinite(audioStartVal) && audioStartVal >= 0) {
        out.audioStartMs = Math.round(audioStartVal);
        out.audioStartManual = !!(rec && rec.audioStartManual);
    } else {
        delete out.audioStartMs;
        delete out.audioStartManual;
    }
    // Custom title card (Karaoke Creator): the host's own
    // text for the singer display's song-title line, set when
    // the track was built in the Creator studio. A plain
    // string, normalised like the other text fields; an empty
    // or absent card is dropped so the display falls back to
    // artist - title.
    if (rec && rec.titleCard) out.titleCard = String(rec.titleCard).slice(0, 200);
    else delete out.titleCard;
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

// v3.9.56: resolved file handles, cached in memory by track
// identity for the session. The expensive half of a drive
// read is resolving the track's path through the folder tree
// (worst on a cold or sleeping drive); a repeat play of the
// same track goes straight to the cached handle's getFile().
// A handle that no longer opens (file moved or deleted) is
// dropped and resolved fresh once. Both caches are cleared
// whenever the drive root changes (attachFolder/forgetFolder),
// because the handles belong to the old root.
const trackHandleCache = new Map();
const siblingHandleCache = new Map();
function clearHandleCaches() {
    trackHandleCache.clear();
    siblingHandleCache.clear();
}

// v3.9.82: bounded drive reads (Bruce's Dec 7 2026 show machine
// failure). A File System Access read on the external drive
// can stop answering WITHOUT ever resolving or rejecting:
// the Dec 7 load log showed a next-track prefetch whose read
// never came back (no end, no error, for minutes), a Play
// that waited on that prefetch forever, and a retry whose own
// resolve hung the same way, while IndexedDB and the server
// stayed healthy. Nothing in the read chain had a bound, so
// one dead read wedged the whole show: the load never
// finished, the loading marker never released, and every
// filler stop deferred to a load that was never coming.
// raceReadTimeout bounds one platform read (or one wait on a
// read): on timeout it logs the abandonment to the load log
// and rejects with a driveReadTimeout error, so the caller
// fails loudly (load failed + a status the host can act on)
// instead of hanging. The underlying read is not cancelled
// (the platform offers no cancellation); its late settlement
// is ignored. The 15 s bound sits just above the worst
// observed healthy cold read on this drive (12.6 s, Dec 5
// 2026 log: a sleeping drive waking up): Bruce's call
// (Dec 7, 2026) is that a read reaching the bound has
// already woken the drive, so the load fails fast and the
// next Play fires against a warm drive. The helper is
// self-contained (the bound falls back to the literal when
// the constant is out of scope) because the test harnesses
// extract some of its callers on their own.
const DRIVE_READ_TIMEOUT_MS = 15000;
function raceReadTimeout(promise, what, ms) {
    const bound = (typeof ms === 'number' && ms > 0) ? ms
        : (typeof DRIVE_READ_TIMEOUT_MS === 'number' ? DRIVE_READ_TIMEOUT_MS : 15000);
    return new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            if (typeof loadLog === 'function') {
                loadLog('drive read timeout', what + ' did not answer within ' +
                    Math.round(bound / 1000) + ' s; the read is abandoned');
            }
            const err = new Error('The drive stopped answering while ' + what +
                ' (no answer within ' + Math.round(bound / 1000) +
                ' seconds). Check the drive is connected and awake, then try again.');
            err.driveReadTimeout = true;
            reject(err);
        }, bound);
        Promise.resolve(promise).then(
            (value) => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } },
            (err) => { if (!settled) { settled = true; clearTimeout(timer); reject(err); } }
        );
    });
}

async function fileForTrack(track) {
    if (!resolver || !track._rel) return null;
    const cached = trackHandleCache.get(track.id);
    if (cached) {
        try {
            return await raceReadTimeout(cached.getFile(), 'opening the file for ' + trackFileName(track));
        } catch (e) {
            trackHandleCache.delete(track.id);
            // A timeout means the drive itself stopped
            // answering; resolving the same path again would
            // hang on the same wall, so the failure surfaces
            // instead of falling through to a second bound.
            if (e && e.driveReadTimeout) throw e;
        }
    }
    const resolved = await raceReadTimeout((async () => {
        const hit = await resolver.resolveSegments(track._rel);
        if (!hit) return null;
        const file = await hit.handle.getFile();
        return { handle: hit.handle, file };
    })(), 'resolving ' + trackFileName(track) + ' on the drive');
    if (!resolved) return null;
    trackHandleCache.set(track.id, resolved.handle);
    return resolved.file;
}

async function siblingFile(track, fileName) {
    if (!resolver || !track._rel) return null;
    // The name to look for: the caller's stored name when there
    // is one (a track's graphicsPath, an .lrc sidecar name). A
    // record that came back through the server library file may
    // have lost its stored name entirely (the backup cleaner
    // dropped graphicsPath, and the server file still holds
    // records cleaned that way), so a missing name is derived
    // from the track's own mp3 instead of giving up: the sibling
    // of "X.mp3" is "X.cdg", in the same folder.
    const mp3Name = String(track._rel[track._rel.length - 1] || '');
    const want = String(fileName || '').trim()
        ? String(fileName)
        : mp3Name.replace(/\.[^.]+$/, '.cdg');
    const key = track.id + '|' + want.toLowerCase();
    const cached = siblingHandleCache.get(key);
    if (cached) {
        try {
            return await raceReadTimeout(cached.getFile(), 'opening the file for ' + want);
        } catch (e) {
            siblingHandleCache.delete(key);
            // As in fileForTrack: a timeout is the drive not
            // answering, not a stale handle; surface it.
            if (e && e.driveReadTimeout) throw e;
        }
    }
    const parent = await raceReadTimeout(
        resolver.listDir(track._rel.slice(0, -1)),
        'listing the folder for ' + mp3Name);
    if (!parent) return null;
    let entry = parent.get(want.toLowerCase());
    if (!entry || entry.kind !== 'file') {
        // Stem scan: the stored name can be stale as well as
        // missing (the .cdg was renamed on the drive after the
        // record was written). A pair is defined by the mp3
        // itself: a file in the same folder with the mp3's stem
        // and the wanted extension is the sibling, whatever case
        // either name uses. This is the same derivation the
        // import scan applies when it first classifies the pair
        // (resolveTrackFiles checks the mp3's stem in this same
        // listing), so a pair the scan found is a pair the load
        // finds. The listing is already cached by the resolver,
        // so the scan costs no extra drive reads.
        const dot = want.lastIndexOf('.');
        const ext = dot > 0 ? want.slice(dot).toLowerCase() : '.cdg';
        const stem = mp3Name.replace(/\.[^.]+$/, '').toLowerCase();
        entry = null;
        if (stem) {
            for (const candidate of parent.values()) {
                if (!candidate || candidate.kind !== 'file') continue;
                const cName = String(candidate.name || '');
                if (!cName.toLowerCase().endsWith(ext)) continue;
                if (cName.replace(/\.[^.]+$/, '').toLowerCase() === stem) { entry = candidate; break; }
            }
        }
    }
    if (!entry || entry.kind !== 'file') return null;
    siblingHandleCache.set(key, entry.handle);
    return raceReadTimeout(entry.handle.getFile(), 'opening the file for ' + entry.name);
}

function stopNode() {
    if (playNode) {
        const node = playNode;
        playNode = null;
        // Clear the end callback before stopping: a host stop is
        // not a track end, and the handler must not fire for it.
        node.onended = null;
        try { node.stop(); } catch (e) {}
        try { node.disconnect(); } catch (e) {}
    }
}

// v3.9.26: re-entrancy guard for onTrackEnded. The end of a track
// can now be reported twice for the same track: tick() sees the
// position cross the threshold, and the audio pipeline reports
// its output running dry. Both must not run the advance (a double
// markSung, a double filler start, or a filler racing the next
// singer). The flag is set synchronously on entry to
// onTrackEnded and cleared when a new track loads (finishLoad),
// so the next track's end is processed normally.
let trackEnding = false;

// v3.9.52: Stop is not Pause. Pause keeps the lyrics on the
// singer display (the song is mid-performance, just held); Stop
// ends the song and resets it to its start point, so the lyrics come down.
// state.playing cannot tell the two apart (both are "not
// playing, position kept / reset"), so stopPlayback raises this
// flag and broadcastState carries it: the singer display wipes
// its stage on a stopped state and paints again when Play
// restarts the same song from the top. Cleared by startAt and
// by finishLoad (a fresh track is cued, never stopped).
let stageStopped = false;

// The play path's buffer for the current holder at the pitch
// in force (Dec 9, 2026). A full-track render wins over a
// from-position segment (it serves every offset); a segment
// serves seeks at or after its base. Anything else is the
// decoded buffer itself: at pitch 0 that IS the design (the
// whole song, held in memory, played plain), and at a nonzero
// pitch it is the logged fallback for a render that should
// have been prepared by the load path, a Play press, or a
// pitch change, so a missing render degrades to unshifted
// playback instead of silence.
function playBufferFor(c) {
    if (state.pitch && c.playBuffer && c.playPitch === state.pitch) {
        return { buffer: c.playBuffer, base: 0 };
    }
    if (state.pitch && c.playSegment && c.playSegment.pitch === state.pitch) {
        return { buffer: c.playSegment.buffer, base: c.playSegment.base };
    }
    if (state.pitch) {
        loadLog('pitch render missing at start',
            'no rendered buffer for semitones=' + state.pitch + '; playing the track unshifted');
    }
    return { buffer: c.audioBuffer, base: 0 };
}

// Buffered playback (Dec 9, 2026): render a pitch shift over a
// whole decoded buffer into a NEW AudioBuffer, ahead of
// playback, by driving the vendored SoundTouch through the
// same SimpleFilter extract loop primePitchEngine warms up
// with. This replaces the real-time pipeline Bruce's Dec 9
// test convicted: every track used to play live through
// SoundTouch via a ScriptProcessorNode (4096-frame blocks,
// ~85 ms at 48 kHz, filled just in time by a JS callback), and
// SoundTouch's overlap-add is not transparent even at pitch 0,
// so vocals came out colored ("wrong inflections") on the
// track path only, on every output. Now the shift, when one is
// asked for, is baked into a buffer at load/stage time and
// playback is a plain source node at every pitch. The loop
// yields in small slices on a time budget (the standing
// change-track rule: a playing track has absolute priority),
// and the render is logged with its cost so a live test can
// see what a key change costs on the show machine. The
// rendered tail runs a fraction of a second short of the
// source (the Stretch strands its last input window, exactly
// as the real-time pipeline never output it), so the duration
// is approximately the source's, never exact.
const PITCH_RENDER_CHUNK_FRAMES = 8192;
const PITCH_RENDER_YIELD_MS = 12;
async function renderPitchBuffer(buffer, semitones) {
    if (!buffer || !semitones) return null;
    ensureAudio();
    const t0 = performance.now();
    const st = new SoundTouch();
    st.pitchSemitones = semitones;
    const filter = new SimpleFilter(new WebAudioBufferSource(buffer), st);
    const target = new Float32Array(PITCH_RENDER_CHUNK_FRAMES * 2);
    const leftChunks = [], rightChunks = [];
    let total = 0;
    let lastYield = performance.now();
    for (;;) {
        const got = filter.extract(target, PITCH_RENDER_CHUNK_FRAMES);
        if (got > 0) {
            const l = new Float32Array(got), r = new Float32Array(got);
            for (let i = 0; i < got; i++) { l[i] = target[i * 2]; r[i] = target[i * 2 + 1]; }
            leftChunks.push(l); rightChunks.push(r); total += got;
        }
        if (got === 0) break; // source consumed and the pipe drained (or it cannot produce)
        if (performance.now() - lastYield >= PITCH_RENDER_YIELD_MS) {
            await new Promise(r => setTimeout(r, 0));
            lastYield = performance.now();
        }
    }
    if (!total) return null;
    const out = audioCtx.createBuffer(2, total, buffer.sampleRate);
    const lOut = out.getChannelData(0), rOut = out.getChannelData(1);
    let at = 0;
    for (let i = 0; i < leftChunks.length; i++) {
        lOut.set(leftChunks[i], at); rOut.set(rightChunks[i], at); at += leftChunks[i].length;
    }
    loadLog('pitch render',
        'semitones=' + semitones + '; source=' + buffer.duration.toFixed(2) + 's' +
        '; rendered=' + (total / buffer.sampleRate).toFixed(2) + 's' +
        '; renderMs=' + Math.round(performance.now() - t0));
    return out;
}

// Copy of a decoded buffer from a position to its end (the
// input for a mid-track pitch change's render, which only
// needs the part of the song still to play).
function sliceAudioBuffer(buffer, fromSec) {
    const sr = buffer.sampleRate;
    const start = Math.min(buffer.length, Math.max(0, Math.floor(fromSec * sr)));
    const len = Math.max(0, buffer.length - start);
    const out = audioCtx.createBuffer(buffer.numberOfChannels, len, sr);
    for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
        out.copyToChannel(buffer.getChannelData(ch).subarray(start), ch, 0);
    }
    return out;
}

// Make sure the holder carries the playback buffer for the
// pitch in force, rendering it first if needed. Pitch 0 needs
// nothing (the decoded buffer is the playback buffer, and any
// stale render or segment drops). A matching full render or a
// matching from-position segment counts as prepared, unless
// forceFull asks for the whole track (a seek before a
// segment's base). Concurrent callers share one render per
// pitch via the holder's promise. Rendered buffers live on the
// holder only: nothing is cached across tracks, and a full
// render supersedes (drops) any segment on the same holder.
function preparePlayBuffer(holder, opts) {
    if (!holder || !holder.audioBuffer) return Promise.resolve(false);
    if (!state.pitch) {
        holder.playBuffer = null; holder.playPitch = null; holder.playSegment = null;
        return Promise.resolve(true);
    }
    if (holder.playBuffer && holder.playPitch === state.pitch) return Promise.resolve(true);
    if (!(opts && opts.forceFull) && holder.playSegment && holder.playSegment.pitch === state.pitch) {
        return Promise.resolve(true);
    }
    if (holder.playRenderPromise && holder.playRenderForPitch === state.pitch) {
        return holder.playRenderPromise;
    }
    const pitch = state.pitch;
    holder.playRenderForPitch = pitch;
    holder.playRenderPromise = (async () => {
        try {
            const rendered = await renderPitchBuffer(holder.audioBuffer, pitch);
            if (!rendered) return false;
            holder.playBuffer = rendered;
            holder.playPitch = pitch;
            holder.playSegment = null;
            return true;
        } finally {
            if (holder.playRenderForPitch === pitch) holder.playRenderPromise = null;
        }
    })();
    return holder.playRenderPromise;
}

// startAt could not serve this offset at the pitch in force
// with what the holder already carries (a seek before a
// from-position segment's base, or no render yet): the caller
// stops the node and defers the start until the full-track
// render lands (startAtAfterRender).
function playRouteNeedsRender(offset) {
    const c = state.current;
    if (!c || !c.audioBuffer || !state.pitch) return false;
    if (c.playBuffer && c.playPitch === state.pitch) return false;
    if (c.playSegment && c.playSegment.pitch === state.pitch) return offset < c.playSegment.base;
    return true;
}

async function startAtAfterRender(offset) {
    const c = state.current;
    if (!c) return;
    const gen = ++startRenderGen;
    await preparePlayBuffer(c, { forceFull: true });
    if (gen !== startRenderGen || state.current !== c || !state.playing || trackEnding || pitchSwapPromise) return;
    startAt(offset);
}

// v3.9.26's end signal, re-homed: the source node's own ended
// event. It is dispatched from the audio rendering thread's
// completion, not from requestAnimationFrame, so a track still
// ends on time while the tab is hidden, the property the
// pipeline callback was added for. Only the live node's end
// counts: stopNode clears the handler before a host stop, and
// a node a seek or a pitch swap replaced is no longer
// playNode, so its late end cannot end the song twice (the
// trackEnding guard in onTrackEnded dedupes the rest).
function onPlayNodeEnded(node) {
    if (node !== playNode) return;
    playNode = null;
    const c = state.current;
    if (!c || !c.audioBuffer || !state.playing) return;
    onTrackEnded();
}

function startAt(offset) {
    ensureAudio();
    // v3.9.121 (Dec 27, 2026): re-sample the output-device
    // latency term at every playback start. The beep-test
    // investigation (~/workspace/beep-sync-analysis) proved the
    // sync stack itself is invariant to a package's leading
    // silence: decode, the detected audio start and the
    // standing start all cancel exactly. The one term that can
    // sit at one value for a whole session and a different
    // value the next is this one: it used to be sampled only
    // at warm-up and on a device change, while the browser
    // settles the context's reported outputLatency
    // asynchronously after the context is built, so an early
    // sample froze a wrong compensation into every track of
    // the session (the two beep recordings, same song and
    // device, measured player chains ~87 ms apart). Sampling
    // the live context at the moment the position clock starts
    // makes the effective offset a function of the current
    // output path only.
    refreshKaraokeDeviceLatency();
    const c = state.current;
    if (!c || !c.audioBuffer) return;
    stopNode();
    const pb = playBufferFor(c);
    const node = audioCtx.createBufferSource();
    node.buffer = pb.buffer;
    // v3.9.29: through the analyser (silence measurement) into
    // the gain stage. The analyser is a pass-through; when it
    // does not exist (it is created in ensureAudio above) the
    // gain stage is the fallback, as before.
    node.connect(analyserNode || gainNode);
    node.onended = () => onPlayNodeEnded(node);
    playNode = node;
    playStartOffset = offset;
    playStartCtxTime = audioCtx.currentTime;
    stageStopped = false; // v3.9.52: playing again: no longer stopped
    node.start(0, Math.max(0, offset - pb.base));
    state.position = offset;
    state.playing = true;
    silenceSinceMs = 0; // a (re)start or seek restarts the silence clock
    if (c.kind === 'video') {
        // Video with decoded audio: the element is muted and
        // only carries the picture, so its clock is a graphics
        // clock and takes the sync offset like the CDG clock.
        if (videoEl.readyState >= 1) videoEl.currentTime = graphicsPositionSeconds(offset);
        videoEl.play().catch(() => {});
    }
    updatePlayButton();
    broadcastState();
}

function pausePlayback() {
    // The filler deck sounding with no karaoke track loaded
    // is a stage of its own (a dashboard pause in a filler
    // gap): pause the deck. This check sits above the
    // state.playing return because state.playing tracks the
    // karaoke path, and after an onset overlap the track-end
    // flow has already set it false while the deck plays on.
    // The deck's pause is its own: nothing here touches the
    // karaoke path, and nothing in the karaoke path above or
    // below touches the deck.
    if (!state.current && state.fillerDeck && state.fillerDeck.playing) { pauseFillerDeck(); return; }
    if (!state.playing) return;
    // A host pause cancels a staged filler pre-load (the fire
    // point math assumed uninterrupted playback). The track-
    // end flow's own stop is not a host pause: trackEnding
    // guards it, so the onset's pre-load survives to be fired.
    if (!trackEnding) cancelFillerPreload('paused');
    state.position = currentPosition();
    stopNode();
    state.playing = false;
    videoEl.pause();
    updatePlayButton();
    broadcastState();
    // Playback deferral (Dec 6, 2026): the stage just went
    // quiet (pause, and stop / track end both route through
    // here), so any library upserts held during the song can
    // land now. Fire-and-forget: the flush re-checks that no
    // song is playing before it starts.
    flushDeferredLibraryUpserts().catch(() => {});
    // Same moment for BPM/key analysis passes held during
    // the song: each held run re-checks the stage itself, so
    // this is a no-op if a new song has already started.
    flushDeferredAnalysis();
}

function seekTo(t) {
    // A seek aimed at a track that is fading out for a host
    // Stop must not resurrect it: the fade's teardown owns
    // the stage until it lands.
    if (stopFadeInProgress) return;
    const c = state.current;
    if (!c) return;
    // A seek cancels a staged filler pre-load: the position
    // the staging was timed against no longer applies.
    cancelFillerPreload('seek');
    t = Math.max(0, Math.min(state.duration || 0, t));
    state.position = t;
    decoder.reset();
    lastCdgPacket = 0;
    if (c.kind === 'cdg' && c.cdgData) {
        const target = Math.floor(graphicsPositionSeconds(t) * decoder.packetsPerSecond);
        decoder.processRange(c.cdgData, 0, target);
        lastCdgPacket = target;
        decoder.render(cdgCtx);
    }
    if (state.playing) {
        if (playRouteNeedsRender(t)) {
            // The offset is not servable yet (a seek back past
            // a pitch segment's base, or the render is still
            // outstanding): stop the node now so the old audio
            // does not play on under the new position, and let
            // the start land when the full render does.
            stopNode();
            state.position = t;
            startAtAfterRender(t);
        } else {
            startAt(t);
        }
    } else if (c.kind === 'video') {
        videoEl.currentTime = t;
    }
    updateProgress();
    updateLyricsDisplay();
    broadcastState();
}

// Host Stop fade (Bruce, Dec 6, 2026): pressing Stop on a
// karaoke track cut it dead on the spot, which sounds abrupt
// in the room, especially on the long repetitive outros he
// stops early. A host Stop now ramps the track's gain to zero
// over STOP_FADE_MS first, and only then runs the ordinary
// stop teardown, unchanged. The fade lives in these wrappers,
// NOT in stopPlayback itself: stopPlayback is also the
// track-end flow's internal stop, and a natural end, the
// silence-onset transition, and the filler paths must keep
// their exact current behavior. Only host Stop entry points
// come through here: the player's Stop button (both its
// branches) and the dashboard commands that stop the song on
// stage (queue-remove, queue-mark-sung, queue-clear, and the
// player's own queue-row Remove).
const STOP_FADE_MS = 2000;
let stopFadeInProgress = false;
let stopFadePromise = null;

// Ramp the playing karaoke track to silence over
// STOP_FADE_MS on the karaoke gain (fadeLocalTo: the karaoke
// fade family, so the filler deck and the Spotify filler,
// which have their own gains and fade counters, are never
// ducked by a karaoke stop). Logs the fade to Load
// Diagnostics. Resolves true when the ramp completed with
// the same track still on stage and no track end in flight;
// false when it never ran (nothing playing, or a filler on
// stage) or was superseded (a newer load cancels every fade)
// or the stage changed hands during the fade. While the
// fade runs,
// stopFadeInProgress makes the other transport entry points
// (Play/Pause, seek, a dashboard Pause) leave the dying
// track alone: nothing resurrects it, and its teardown runs
// exactly once, from whichever flow owns it at the end.
function runStopFade(c) {
    if (stopFadePromise) return stopFadePromise;
    if (!c || !state.playing || isFillerCurrent()) return Promise.resolve(false);
    stopFadePromise = (async () => {
        const label = (c.artist ? c.artist + ' - ' : '') + (c.title || '');
        loadLog('stop fade start', label + '; fadeMs=' + STOP_FADE_MS);
        stopFadeInProgress = true;
        let done = false;
        try {
            done = await fadeLocalTo(0, STOP_FADE_MS);
        } finally {
            stopFadeInProgress = false;
            stopFadePromise = null;
        }
        const completed = !!(done && state.current === c && !trackEnding);
        loadLog('stop fade end', label + '; completed=' + (completed ? 'yes' : 'no'));
        return completed;
    })();
    return stopFadePromise;
}

// The plain host Stop: fade, then stopPlayback exactly as
// it ran before (the track stays loaded, reset to its start point, stage
// cleared), with the karaoke gain handed back at full for
// the next Play. A second Stop during the fade joins the
// in-flight one (stopFadeTeardownPromise) instead of
// starting another: the teardown runs exactly once. When a
// track end or a newer load took the stage during the fade,
// that flow owns the teardown and this runs nothing more.
// With nothing playing this is stopPlayback as-is: no fade,
// no error.
let stopFadeTeardownPromise = null;
async function stopPlaybackWithFade() {
    if (stopFadeTeardownPromise) return stopFadeTeardownPromise;
    const c = state.current;
    if (!c || trackEnding) { stopPlayback(); return; }
    stopFadeTeardownPromise = (async () => {
        await runStopFade(c);
        if (state.current === c && !trackEnding) {
            stopPlayback();
            fadeLevel = 1;
            applyGain();
        }
    })();
    try {
        await stopFadeTeardownPromise;
    } finally {
        stopFadeTeardownPromise = null;
    }
}

function stopPlayback() {
    // A host Stop cancels a staged filler pre-load (same
    // track-ending guard as pausePlayback: the track-end
    // flow's internal stop must not eat the pre-load it is
    // about to fire).
    if (!trackEnding) cancelFillerPreload('stopped');
    pausePlayback();
    // Reset to the track's start point (Dec 14, 2026: 2 s
    // before the detected audio start, or 0 when none was
    // determined), not unconditionally to 0: Play after a
    // Stop restarts the song from its beginning, and the
    // beginning is the start point.
    state.position = trackStartPosition(state.current);
    // v3.9.52: Stop ends the song (Pause does not): tell the
    // singer display to clear the lyrics, via the stopped flag
    // on the state broadcast below. The track stays loaded, so
    // Play restarts the same singer's song from the beginning.
    stageStopped = true;
    decoder.reset();
    lastCdgPacket = 0;
    decoder.render(cdgCtx);
    if (state.current && state.current.kind === 'video') videoEl.currentTime = state.position;
    updateProgress();
    updateLyricsDisplay();
    broadcastState();
}

// Deflate64 fallback reader (Bruce, Dec 6 2026): JSZip
// rejects an archive at load time when ANY entry uses a
// compression method it does not implement (Deflate64 is
// method 9), with "Corrupted zip : compression ... unknown
// (inner file : ...)" — the whole archive, even when only
// one entry uses the method and the file is perfectly valid
// (see zipErrorKind). zip.js (@zip.js/zip.js v2.25.1,
// vendored as vendor/zip-native.min.js) inflates Deflate64,
// so openZipArchive below reopens such an archive with
// zip.js behind a thin facade exposing what the zip call
// sites use: zip.file(name), entry.async('arraybuffer'),
// entry.name, and the files map for pair matching. The
// vendored zip.js is NOT loaded with the page: its script
// tag is injected on first fallback use, so the store/deflate
// archives that make up effectively every track pay nothing.
// The native build is pure JavaScript (no WASM) and is
// configured to run its codecs on the main thread
// (useWebWorkers: false), like JSZip already does. Entry
// reads pass checkCrc32 so the fallback verifies CRCs the
// way JSZip's async() does (zip.js skips the check unless
// asked). When the fallback also refuses the file, the
// ORIGINAL JSZip error propagates, so every caller's verdict
// logic is unchanged: a mark (if any) keeps the
// unsupported-compression kind, and "unsupported" now means
// both readers refused the archive.
function loadZipJsFallback() {
    if (typeof window !== 'undefined' && window.zip && window.zip.ZipReader) {
        if (!loadZipJsFallback._configured) {
            loadZipJsFallback._configured = true;
            try { window.zip.configure({ useWebWorkers: false }); } catch (e) {}
        }
        return Promise.resolve(window.zip);
    }
    if (loadZipJsFallback._pending) return loadZipJsFallback._pending;
    loadZipJsFallback._pending = new Promise((resolve, reject) => {
        if (typeof document === 'undefined' || !document.createElement) {
            reject(new Error('the zip.js fallback is unavailable in this context'));
            return;
        }
        const s = document.createElement('script');
        s.src = 'vendor/zip-native.min.js';
        s.onload = () => {
            if (typeof window !== 'undefined' && window.zip && window.zip.ZipReader) {
                loadZipJsFallback._configured = true;
                try { window.zip.configure({ useWebWorkers: false }); } catch (e) {}
                resolve(window.zip);
            } else {
                reject(new Error('vendor/zip-native.min.js loaded but did not provide the zip global'));
            }
        };
        s.onerror = () => reject(new Error('vendor/zip-native.min.js failed to load'));
        (document.head || document.body || document.documentElement).appendChild(s);
    });
    return loadZipJsFallback._pending;
}

async function openZipArchive(file) {
    try {
        // v3.9.82: JSZip.loadAsync reads the whole archive off
        // the drive; that read gets the same bound as every
        // other drive read (see raceReadTimeout), so a drive
        // that stops answering mid-archive fails the load
        // instead of hanging it. A timeout is not the
        // unsupported-compression case, so it rethrows below
        // like any other non-fallback error.
        return await raceReadTimeout(JSZip.loadAsync(file), 'reading the zip archive');
    } catch (e) {
        if (zipErrorKind(e) !== 'unsupported-compression') throw e;
        try {
            const zipLib = await loadZipJsFallback();
            const blob = (typeof Blob !== 'undefined' && file instanceof Blob) ? file : new Blob([file]);
            const reader = new zipLib.ZipReader(new zipLib.BlobReader(blob));
            const entries = await raceReadTimeout(reader.getEntries(), 'listing the zip entries');
            const files = {};
            const byName = new Map();
            for (const entry of entries) {
                const facadeEntry = {
                    name: entry.filename,
                    dir: !!entry.directory,
                    async: async (type) => {
                        if (type !== 'arraybuffer') throw new Error('the zip.js fallback reads entries as arraybuffer only');
                        const data = await raceReadTimeout(
                            entry.getData(new zipLib.Uint8ArrayWriter(), { checkCrc32: true }),
                            'reading the zip entry ' + entry.filename);
                        return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
                    }
                };
                files[entry.filename] = facadeEntry;
                byName.set(entry.filename, facadeEntry);
            }
            loadLog('unzip fallback', 'JSZip cannot read this archive (' + (e && e.message ? e.message : String(e)) + '); zip.js opened it instead');
            return { files, file: (name) => byName.get(name) || null };
        } catch (fallbackErr) {
            // A fallback read that timed out is the truthful
            // failure (the drive stopped answering); surface it
            // instead of the compression error that sent us here.
            if (fallbackErr && fallbackErr.driveReadTimeout) throw fallbackErr;
            throw e;
        }
    }
}

// The one zip failure that is NOT corruption: JSZip reports
// an entry whose compression method it does not implement
// (Deflate64 is method 9; bzip2 and others exist too) as
// "Corrupted zip : compression <magic> unknown (inner file :
// ...)". The vendored JSZip inflates store and deflate only,
// so such an archive may be perfectly valid; this reader just
// cannot read it. Returns the distinct verdict for that
// error, or null for a genuine corruption error, so marks and
// rechecks can say "unsupported compression" instead of
// parroting the reader's error as "corrupt" (Bruce, Dec 6
// 2026: the Weezer SC8562-02 mark from his session-3 log was
// exactly this case, branded during prefetch on a file that
// was never tried in playback).
function zipErrorKind(err) {
    const msg = (err && err.message) ? String(err.message) : String(err || '');
    return /compression .* unknown \(inner file/.test(msg) ? 'unsupported-compression' : null;
}

// v3.9.57: mark a track whose zip is corrupt (Bruce, Dec 5
// 2026: "if during load, a file is found to have a corrupted
// zip, it gets marked as corrupted in the track picker"). Only
// zip-parse and inflate failures count: JSZip.loadAsync
// rejecting the file, or an entry's async() read failing (bad
// structure, CRC-style errors, truncated data). A file that is
// merely missing from the drive, a zip with no mp3+cdg pair
// inside, and audio the decoder rejects are NOT corruption and
// never land here. The flag persists on the library record
// (IndexedDB, and from there into the library backup,
// because sanitiseTrack carries the whole
// record), so it survives reloads and the dashboard track
// picker can show it. Marking only: the track is not deleted,
// not hidden, and not blocked; the host can still pick it.
// The mark carries a `kind` when the failure was the
// unsupported-compression case above (absent kind means a
// genuine corruption verdict), and a host Recheck
// (recheckCorruptedTrack) can clear it: before the recheck
// existed a mark was effectively permanent, because prefetch
// skips marked tracks and nothing ever re-read the file.
async function markTrackCorrupted(track, err) {
    const reason = (err && err.message) ? err.message : String(err || 'unknown error');
    track.corrupted = { at: new Date().toISOString(), reason: String(reason).slice(0, 200) };
    const kind = zipErrorKind(err);
    if (kind) track.corrupted.kind = kind;
    track.zipUnverified = false;
    try { await DB.putTrack(sanitiseTrack(track)); } catch (e) {}
    pushTrackToServer(track);
    markBackupDirty();
    loadLog('track marked corrupted', (track.artist ? track.artist + ' - ' : '') + track.title + ': ' + track.corrupted.reason);
}

// Content checks for the recheck below: the archive opening
// and its entries inflating (with JSZip's CRC verification)
// prove the zip is intact; these prove the entries are what
// they claim to be. An mp3 parses when it opens with an ID3
// tag or an MPEG audio frame sync (a valid version and layer)
// inside its first bytes; a cdg parses when the packet stream
// yields at least one graphics packet.
function mp3HeaderParses(buf) {
    if (!buf || buf.byteLength < 4) return false;
    const head = new Uint8Array(buf, 0, Math.min(buf.byteLength, 4096));
    if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) return true;
    for (let i = 0; i + 1 < head.length; i++) {
        if (head[i] === 0xFF && (head[i + 1] & 0xE0) === 0xE0) {
            const version = (head[i + 1] >> 3) & 0x03;
            const layer = (head[i + 1] >> 1) & 0x03;
            if (version !== 1 && layer !== 0) return true;
        }
    }
    return false;
}

function cdgParses(buf) {
    if (!buf || buf.byteLength < 24) return false;
    try { return window.CdgDecoder.countGraphicsPackets(new Uint8Array(buf)) > 0; } catch (e) { return false; }
}

// Recheck a corrupt-marked track (Bruce, Dec 6 2026): a mark
// just parrots whatever the zip reader threw, possibly during
// a background prefetch, and until now nothing ever re-read
// the file, so a transient read error or a reader limitation
// branded a working file forever. The recheck performs a
// FRESH FULL read from the drive (never the throttled
// prefetch path that may have produced the mark): the archive
// opens, both entries inflate in full, the mp3 header parses
// and the cdg packets parse. While a karaoke track is on
// stage the read paces itself in yielded slices between
// phases, per the settled change-track rule (the playing
// track has absolute priority); idle, it runs at full speed.
// On success the mark is cleared entirely and written through
// to the server library file like every other library write;
// on failure the mark stays, with the reason refreshed, the
// verdict reclassified, and lastCheckedAt stamped. Returns
// true when the track reads clean.
async function recheckCorruptedTrack(track) {
    if (!track || !track.corrupted) return true;
    const label = (track.artist ? track.artist + ' - ' : '') + track.title;
    loadLog('track recheck start', label);
    const pace = async () => { if (karaokeBusy()) await new Promise(r => setTimeout(r, 0)); };
    let failure = null;
    let resolved = null;
    try {
        await pace();
        const file = await fileForTrack(track);
        if (!file) {
            failure = new Error('File is no longer on the drive.');
        } else if (track.kind === 'cdg' && track.source === 'zip') {
            let zip = null;
            try { zip = await openZipArchive(file); } catch (e) { failure = e; }
            if (zip) {
                let aE = track.audioEntry ? zip.file(track.audioEntry) : null;
                let cE = track.graphicsEntry ? zip.file(track.graphicsEntry) : null;
                const matched = ResolveLib.findZipPairForTrack(Object.keys(zip.files), track);
                if (matched && ResolveLib.zipPairMatchesTrack(matched, track)) {
                    aE = zip.file(matched.audioEntry); cE = zip.file(matched.graphicsEntry);
                    resolved = matched;
                } else if ((!aE || !cE) && matched) {
                    aE = zip.file(matched.audioEntry); cE = zip.file(matched.graphicsEntry);
                    resolved = matched;
                }
                if (!aE || !cE) {
                    failure = new Error('That zip has no mp3+cdg pair inside.');
                } else {
                    await pace();
                    let audioBuf = null, cdgBuf = null;
                    try {
                        audioBuf = await aE.async('arraybuffer');
                        await pace();
                        cdgBuf = await cE.async('arraybuffer');
                    } catch (e) { failure = e; }
                    if (!failure && !mp3HeaderParses(audioBuf)) failure = new Error('The mp3 entry does not start with a readable audio header.');
                    if (!failure && !cdgParses(cdgBuf)) failure = new Error('The cdg entry has no readable graphics packets.');
                }
            }
        } else if (track.kind === 'cdg') {
            const cdgFile = await siblingFile(track, track.graphicsPath);
            if (!cdgFile) {
                failure = new Error('The .cdg file next to the mp3 is missing.');
            } else {
                const audioBuf = await file.arrayBuffer();
                await pace();
                const cdgBuf = await cdgFile.arrayBuffer();
                if (!mp3HeaderParses(audioBuf)) failure = new Error('The mp3 file does not start with a readable audio header.');
                else if (!cdgParses(cdgBuf)) failure = new Error('The cdg file has no readable graphics packets.');
            }
        } else {
            // No mark is ever set on a non-cdg track today; a
            // full read of the file is the whole check if one
            // ever appears.
            await file.arrayBuffer();
        }
    } catch (e) {
        failure = e;
    }
    if (!failure) {
        if (resolved && (track.audioEntry !== resolved.audioEntry || track.graphicsEntry !== resolved.graphicsEntry)) {
            track.audioEntry = resolved.audioEntry;
            track.graphicsEntry = resolved.graphicsEntry;
        }
        delete track.corrupted;
        track.zipUnverified = false;
        try { await DB.putTrack(sanitiseTrack(track)); } catch (e) {}
        pushTrackToServer(track);
        markBackupDirty();
        loadLog('track recheck passed', label + ': the file reads clean, the mark is cleared');
        return true;
    }
    const reason = (failure && failure.message) ? failure.message : String(failure || 'unknown error');
    const prev = track.corrupted || {};
    // v3.9.82: a drive read timeout means the recheck could
    // not verify anything (the drive stopped answering); the
    // mark stands on its original evidence, so keep the
    // original reason instead of overwriting it with the
    // transient drive failure. lastCheckedAt still updates.
    const keptReason = (failure && failure.driveReadTimeout && prev.reason) ? prev.reason : reason;
    track.corrupted = { at: prev.at || new Date().toISOString(), reason: String(keptReason).slice(0, 200), lastCheckedAt: new Date().toISOString() };
    const kind = zipErrorKind(failure) || prev.kind;
    if (kind) track.corrupted.kind = kind;
    try { await DB.putTrack(sanitiseTrack(track)); } catch (e) {}
    pushTrackToServer(track);
    markBackupDirty();
    loadLog('track recheck failed', label + ': ' + track.corrupted.reason);
    return false;
}

// Recheck every marked track in the library, in order. The
// per-track pacing keeps the whole sweep polite while a song
// is on stage; it still finishes, just in yielded slices.
async function recheckAllCorruptedTracks() {
    const marked = state.library.filter(t => t.corrupted);
    let cleared = 0;
    for (const track of marked) {
        if (await recheckCorruptedTrack(track)) cleared++;
    }
    if (marked.length) loadLog('track recheck all', cleared + ' of ' + marked.length + ' marks cleared');
    return { total: marked.length, cleared };
}

// Recheck on behalf of a picker row (the player's change-track
// picker, whose rows come from the server library-search). A
// picker row is a STRIPPED shape (pickerRowToTrack): it carries
// the mark's reason and kind but no file resolution (_rel), no
// source routing and, before this build, not even the mark's
// timestamps, so running recheckCorruptedTrack on the row
// itself could only produce a false "file is no longer on the
// drive" verdict and stamp it over the real one. The recheck
// therefore runs on the player's LOCAL library record for the
// row's id, the record that can actually resolve the file: the
// row's mark is seeded onto the local record first when the two
// have diverged (the shared server file says marked, this
// player's copy does not), and the outcome is reflected back
// onto the row so the caller can repaint. Returns false without
// touching anything when this player holds no local record for
// the row: there is nothing here that can read the file, so no
// verdict is produced at all rather than a wrong one.
async function recheckPickerRowTrack(rowTrack) {
    if (!rowTrack || !rowTrack.corrupted) return true;
    const local = (state.libraryById && rowTrack.id)
        ? (state.libraryById.get(rowTrack.id) || state.libraryById.get(String(rowTrack.id)))
        : null;
    if (!local) return false;
    if (!local.corrupted) {
        local.corrupted = {
            at: rowTrack.corrupted.at || new Date().toISOString(),
            reason: String(rowTrack.corrupted.reason || '')
        };
        if (rowTrack.corrupted.kind) local.corrupted.kind = rowTrack.corrupted.kind;
        if (rowTrack.corrupted.lastCheckedAt) local.corrupted.lastCheckedAt = rowTrack.corrupted.lastCheckedAt;
    }
    const ok = await recheckCorruptedTrack(local);
    if (ok) delete rowTrack.corrupted;
    else if (local.corrupted) rowTrack.corrupted = local.corrupted;
    return ok;
}

// A zip track whose contents fail the lazy check at playback
// time (no mp3+cdg pair inside, or the zip cannot be opened):
// mark it missing in the library (persisted, so singer requests
// stop offering it), tell the host which track
// failed, and move on to the next queue item the way the Next
// button does (queue.next() + load the next item). Returns the
// result of loading the next item, or false when the queue is
// exhausted. `depth` bounds the chain when several bad zips sit
// in a row. v3.9.57: when corruptErr is passed, the failure was
// a corrupt zip (see markTrackCorrupted): the track is marked
// corrupted instead of missing, so it stays pickable and the
// picker shows why it failed.
async function skipBadZipTrack(item, track, reason, depth, fadeInMs, fadeOutMs, corruptErr, gen, autoplay) {
    if (corruptErr) {
        await markTrackCorrupted(track, corruptErr);
        setStatus(reason + ' Marked corrupted in the library.');
    } else {
        track.missing = true;
        track.zipUnverified = false;
        try { await DB.putTrack(sanitiseTrack(track)); } catch (e) {}
        pushTrackToServer(track);
        markBackupDirty();
        setStatus(reason + ' Marked missing.');
    }
    // Load ownership (Ken v3.9.67 review P1 #5, reproduced in
    // tests/load-ownership.test.js): the library write above is
    // an await, and a different load may have started during it.
    // That load owns the stage and the queue now, so a superseded
    // skip must not advance the queue past it. The mark itself
    // (corrupted / missing) still stands: it is a fact about the
    // track, not about the queue.
    if (typeof gen === 'number' && gen !== loadGeneration) {
        loadLog('load superseded', 'a newer load replaced this one before the queue could advance past the bad zip');
        return false;
    }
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
    // v3.9.101: the skip inherits the originating load's
    // autoplay intent. A host Play on a bad track still lands
    // on the next singer playing (the host pressed Play); an
    // automatic or cued load skips to the next singer CUED,
    // never sounding on its own.
    return loadTrack(next, !!autoplay, (depth || 0) + 1, fadeInMs, fadeOutMs);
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
    loadLog('cdg parse', n + ' graphics packets' + (n === 0 ? ' (no graphics)' : ''));
    if (n === 0) {
        const label = (current.artist ? current.artist + ' - ' : '') + current.title;
        setStatus('No CDG graphics in ' + label + ': the .cdg file is empty or not a CDG file. The music plays without lyrics.');
    }
    return n > 0;
}

// Load diagnostics (v3.9.54): one timestamped entry per load
// stage, kept in a localStorage ring buffer (lib/loadlog.js)
// and shown by load-diagnostics.html, linked next to the other
// testers. Bruce's first load on v3.9.52 was still slow and
// there was no way to see which step ate the time; this is the
// instrumentation that shows it. Never throws.
function loadLog(event, detail) {
    // The stall watch (below) attributes a freeze to whatever
    // the player logged most recently, so every entry but the
    // stall lines themselves (stutter and header alike)
    // refreshes the activity marker.
    if (event !== 'playback stall' && event !== 'playback header stall') {
        lastPlayerActivity = { event: event, at: Date.now() };
    }
    try {
        if (window.KaraokeLoadLog) window.KaraokeLoadLog.log(event, detail || '');
    } catch (e) {}
}

// --- playback stall watch (Dec 6, 2026) -----------------------
// Retired failure mode (Dec 9, 2026): this watch was built for
// the ScriptProcessorNode pitch pipe, whose audio callback
// lived on the main thread, so any main-thread block longer
// than one processor buffer (~93 ms) starved the output and
// the room heard a digital-zero gap (Bruce's session-3
// recording held two, 0.17 s and 0.14 s). Buffered playback
// deleted that path: a plain source node renders on the audio
// thread, and the position it is sampled against now comes
// from the audio context clock, which the main thread cannot
// starve. The watch is kept, deliberately, for the failure
// that remains possible: the audio clock itself freezing (a
// hung output device, an interrupted context), which shows up
// as the sampled position falling behind the wall clock with
// an analyser digital-zero gap as corroboration. A main-thread
// freeze alone no longer stalls the audio and no longer reads
// as drift, because the position clock kept perfect time
// through it. This watch samples the position (currentPosition)
// against the wall clock from tick() and from the hidden-tab
// interval, and logs a "playback stall" line with the stall
// size, the song position, and the most recent logged activity
// whenever the lib confirms a stall episode (sustained drift
// growth, or softer growth corroborated by a recent long
// task; lib/stallwatch.js has the full retune note). Sampling
// is two clock reads and a compare; the watch never touches
// the audio path itself.
//
// Enrichment (Dec 7, 2026): Bruce's capture analysis showed
// the head of a track is intentional silence (the title
// card plays before the music starts), so a stall inside
// that header is not a stutter: stalls are now classified
// against the track's music-start marker (noteAudioStart)
// and pre-marker stalls log as "playback header stall", a
// separate event that never counts toward a stutter tally.
// Post-start stall lines also carry the browser-side
// context that can point at a cause (JS heap, the long-task
// roll-up since the last stall, tab visibility/focus, and
// the AudioContext state and clock; see stallContextText).
let lastPlayerActivity = null;
// Retuned Dec 7, 2026 (the v3.9.78 flood): the lib's
// defaults govern (250 ms of drift growth, reported only
// when a long task or an analyser digital-zero gap confirms
// the episode; drift alone never logs, at any size); see
// lib/stallwatch.js for why a bare 100 ms per-sample rule
// fired on the SoundTouch ingestion pattern itself, and why
// the session recording ruled even the 483 ms spike an
// artifact (no audio dip at its moment).
const stallWatch = StallWatchLib ? StallWatchLib.create({}) : null;
let stallWatchArmedFor = null; // the current-track object the watch is baselined on

// --- long-task roll-up (stall-log enrichment, Dec 7, 2026) --
// What the stall line can say about WHY the main thread
// froze, from inside the page. A PerformanceObserver on
// 'longtask' entries accumulates every main-thread task
// over 50 ms; each stall line takes the roll-up SINCE THE
// LAST STALL (count, total ms, longest single task) and
// resets it, so the numbers belong to the window that
// produced this stall. A stall whose window holds heap
// growth or a fat long task points inside the player
// (decode, analysis, garbage collection); a stall with a
// quiet roll-up points outside it. Where the browser has
// no longtask entries (not Chrome), the observer never
// starts and the line reports n/a instead of inventing
// numbers. System CPU and overall RAM are NOT visible to
// a web page and are deliberately not approximated here.
const longTaskRollup = { count: 0, totalMs: 0, maxMs: 0 };
let longTaskWatchLive = false;
// The stall watch's long-task corroboration hint: the
// longest long task observed since the watch last reported
// (takeLongTaskRollup resets it with the roll-up) or was
// re-armed on a new track. A task from an earlier track, or
// from before the last stall line, cannot corroborate a new
// episode; a task at any point in the current track's watch
// lifetime can, because the episode it confirms is on this
// track's watch too.
let longTaskHintMaxMs = 0;

// The stall watch's audio-gap corroboration: the current
// unbroken run of SAMPLE-EXACT digital zero at the analyser
// (RMS exactly 0: every byte at the centre value), measured
// in samplePlaybackStall, and only after this track has been
// heard making sound. A starved ScriptProcessor outputs
// exact zeros; a quiet musical passage does not (Walking In
// Memphis's -67 dB breaks in the Dec 7 recording are smooth
// decays, never sample-exact zero across a whole buffer),
// and the silent header does not count because nothing has
// been heard yet. This is the one in-page signal that is
// independent of the position/drift math.
let stallGapTrack = null;
let stallGapHeard = false;
let stallZeroSinceMs = 0;

function initLongTaskWatch() {
    if (longTaskWatchLive) return;
    try {
        if (typeof PerformanceObserver === 'undefined') return;
        const obs = new PerformanceObserver((list) => {
            try {
                for (const entry of list.getEntries()) {
                    const d = Number(entry && entry.duration) || 0;
                    longTaskRollup.count++;
                    longTaskRollup.totalMs += d;
                    if (d > longTaskRollup.maxMs) longTaskRollup.maxMs = d;
                    if (d > longTaskHintMaxMs) longTaskHintMaxMs = d;
                }
            } catch (e) {}
        });
        obs.observe({ entryTypes: ['longtask'] });
        longTaskWatchLive = true;
    } catch (e) { /* longtask unsupported here: the roll-up stays dark */ }
}

// Snapshot the roll-up and reset it: the next stall line
// reports only what happens after this one. The
// corroboration hint resets with it, so a task that
// confirmed one line cannot also confirm the next.
function takeLongTaskRollup() {
    const snap = {
        live: longTaskWatchLive,
        count: longTaskRollup.count,
        totalMs: longTaskRollup.totalMs,
        maxMs: longTaskRollup.maxMs
    };
    longTaskRollup.count = 0;
    longTaskRollup.totalMs = 0;
    longTaskRollup.maxMs = 0;
    longTaskHintMaxMs = 0;
    return snap;
}

// The browser-side context a post-start stall line carries
// (the stall-log enrichment): JS heap where Chrome exposes
// it, the long-task roll-up since the last stall, the tab's
// visibility and focus, and the AudioContext's state and
// clock. Every source degrades to n/a or 'unknown' where
// the browser does not expose it; nothing here can throw
// into the sampling path.
function stallContextText(lt) {
    let heapText = 'n/a';
    try {
        if (typeof performance !== 'undefined' && performance.memory &&
            isFinite(performance.memory.usedJSHeapSize)) {
            heapText = (performance.memory.usedJSHeapSize / 1048576).toFixed(1) + 'MB';
        }
    } catch (e) {}
    const ltText = lt.live
        ? lt.count + ' tasks, ' + Math.round(lt.totalMs) + 'ms total, longest ' + Math.round(lt.maxMs) + 'ms'
        : 'n/a';
    let visText = 'unknown';
    let focusText = 'focus unknown';
    try {
        if (typeof document !== 'undefined' && document) {
            if (document.visibilityState) visText = String(document.visibilityState);
            if (typeof document.hasFocus === 'function') {
                focusText = document.hasFocus() ? 'focused' : 'not focused';
            }
        }
    } catch (e) {}
    const ctxText = audioCtx
        ? String(audioCtx.state) + '@' + Number(audioCtx.currentTime || 0).toFixed(1)
        : 'n/a';
    return '; heap=' + heapText +
        '; longTasks=' + ltText +
        '; tab=' + visText + ', ' + focusText +
        '; audioCtx=' + ctxText;
}

function samplePlaybackStall() {
    if (!stallWatch) return;
    const c = state.current;
    if (!state.playing || !c || !c.audioBuffer || isFillerCurrent()) {
        stallWatch.reset();
        stallWatchArmedFor = null;
        longTaskHintMaxMs = 0;
        return;
    }
    if (stallWatchArmedFor !== c) {
        stallWatch.reset();
        stallWatchArmedFor = c;
        longTaskHintMaxMs = 0;
    }
    // Audio-gap corroboration (see stallGapTrack above):
    // the current unbroken run of sample-exact digital zero
    // at the analyser, counted only once this track has been
    // heard sounding. No analyser (or a non-zero reading)
    // means no gap evidence, never invented evidence.
    let audioGapMs = 0;
    if (stallGapTrack !== c) {
        stallGapTrack = c;
        stallGapHeard = false;
        stallZeroSinceMs = 0;
    }
    const rms = analyserRms();
    if (rms !== null) {
        if (rms > 0) {
            stallGapHeard = true;
            stallZeroSinceMs = 0;
        } else if (stallGapHeard) {
            const nowMs = performance.now();
            if (!stallZeroSinceMs) stallZeroSinceMs = nowMs;
            audioGapMs = nowMs - stallZeroSinceMs;
        }
    }
    const hit = stallWatch.sample(performance.now(), currentPosition() * 1000,
        { longTaskMaxMs: longTaskHintMaxMs, audioGapMs });
    if (!hit) return;
    const posSec = currentPosition();
    const act = lastPlayerActivity;
    const actText = act
        ? act.event + ' (' + Math.max(0, Date.now() - act.at) + 'ms before the sample)'
        : 'none logged';
    // The roll-up belongs to whichever stall line comes
    // first, header or stutter: taking it here keeps "since
    // the last stall" literal for both.
    const lt = takeLongTaskRollup();
    // Classification (Dec 7, 2026): a stall before the
    // track's music-start marker happened inside the
    // intentional silent header, where nothing was sounding
    // and nothing could be heard to break. It is logged as
    // its own event and never counts as a stutter.
    const markerSec = (typeof c.audioStartSec === 'number' && isFinite(c.audioStartSec))
        ? c.audioStartSec : null;
    const kind = (StallWatchLib && StallWatchLib.classifyStall)
        ? StallWatchLib.classifyStall(posSec, markerSec) : 'stutter';
    if (kind === 'header') {
        loadLog('playback header stall',
            'stallMs=' + Math.round(hit.stallMs) +
            '; position=' + posSec.toFixed(1) + 's' +
            '; audioStart=' + fmtTime(markerSec) + ' (' + markerSec.toFixed(2) + 's)' +
            '; track=' + (c.artist ? c.artist + ' - ' : '') + c.title +
            '; last activity: ' + actText +
            (state.loadingQueueId ? '; a track load is in flight' : ''));
        return;
    }
    loadLog('playback stall',
        'stallMs=' + Math.round(hit.stallMs) +
        '; confirmedBy=' + (hit.confirmedBy || 'long task') +
        '; position=' + posSec.toFixed(1) + 's' +
        '; track=' + (c.artist ? c.artist + ' - ' : '') + c.title +
        '; last activity: ' + actText +
        (state.loadingQueueId ? '; a track load is in flight' : '') +
        stallContextText(lt));
}

// Filler diagnostics (2026-12-05): Bruce asked for the load log
// to capture what the filler music is doing, so a silent gap can
// be diagnosed from the same copied log as a slow load. Every
// filler entry is an ordinary loadLog entry whose event starts
// with "filler ", so load-diagnostics.html shows them with no
// page changes. LOGGING ONLY: nothing here changes any filler
// decision, gate, or timing.
//
// Event shapes (detail is "; "-joined key=value pairs):
//   filler start requested  source=<who asked>; filler=<kind>;
//                           mode=<on|off>; configured=<yes|no>
//   filler started          source=<who asked>; filler=spotify,
//                           identity=<playlist label or Liked
//                           Songs> [; playlist=<id>], or
//                           filler=local file, identity=<label>
//                           [; file=<file name>]
//   filler start skipped    reason=<why>; source=<who asked>;
//                           filler=<kind>
//   filler start retry      reason=<why>; source=...; filler=...
//   filler start cancelled  reason=<where the start died>;
//                           filler=<kind> (a stop or a stage
//                           takeover landed while the start
//                           was in flight; see fillerStartGen)
//   filler mode armed       source=<who asked>; filler=<kind>
//   filler stop requested   reason=<why>; filler=<kind playing>
//   filler stopped          reason=<why>; filler=<kind stopped>
//   filler stop deferred    (a loadLog line, not a filler line: a
//                           singer track is loading over a playing
//                           filler; the stop runs when the track
//                           takes the stage, not at load start)
//   filler stop skipped     reason=fade-out superseded by a
//                           newer action; filler=<kind>
//   filler queued start     a dashboard Start filler command
//                           that was already queued when this
//                           player opened (the first command
//                           batch the link delivers): it is
//                           starting now the player is open,
//                           not when the host pressed it
//   filler track changed    filler=spotify; track=<label>;
//                           uri=<spotify uri> (a local start is
//                           itself a new track, so local filler
//                           logs each file as "filler started")
//   filler error            filler=<kind>; error=<what went wrong>
//   filler sdk heal start   reason=<typed SDK failure code>;
//                           source=<who asked>
//   filler sdk heal ok      stagingMs=<ms the rebuild took>
//   filler sdk heal failed  error=<what the rebuild hit>
//   filler sdk not ready    device dropped, will reconnect on
//                           next start; device=<spotify device id>
//
// Sources: auto-start (song ended / filler track ended / boot
// resume / silence cutover), manual (the player's Start/Stop
// filler button and the player settings), dashboard command
// (commands from the admin dashboard), direct call (anything
// else, e.g. the test API).
//
// Gate note (v3.9.57 merge): the automatic-start gates are
// PR #85's karaokeBusy() predicate (a track loaded OR a load in
// flight) plus the manual-stop latch (state.fillerStopLatch).
// A start blocked by the busy gate logs reason=karaoke track
// loaded / loading; one blocked by the latch logs reason=stop
// latch. A manual stop is logged as "filler stop requested" /
// "filler stopped" with reason=manual stop.
let fillerStartSource = '';
let fillerStopReason = '';
// Filler start generation (Dec 6, 2026, Ken's v3.9.67
// review): bumped by every filler stop and stage takeover
// (setFiller(false), the track-load filler stop, the
// Play-press filler stop). A start chain captures the
// generation when it begins and re-checks it at every
// land-time point (staging, decode, the play call); a
// mismatch means a stop landed while the start was in
// flight, and the start cancels instead of producing audio
// after the stop. The shipped checks could not do this:
// the local path only re-checked karaoke-busy after decode
// and the Spotify path only before the play call, so a Stop
// pressed during either async gap lost, and a late Spotify
// play could even resume the SDK after a singer had taken
// the stage. fadeOutFiller deliberately does NOT bump: the
// source switch calls it and then starts the new source
// itself, which would cancel its own start.
let fillerStartGen = 0;
// Filler stop landing (Dec 7, 2026): fillerStopping is set
// the moment a host stop (setFiller(false)) begins and clears
// when the stop lands, which for a faded stop is when the
// fade completes and the pause lands. While it is set, the
// toggle button shows the stop landing, and a start pressed
// in the window is dropped by setFiller, never queued behind
// the stop: the shipped shape waited out the fade-out inside
// setFiller(true) and then started, so a press during the
// ~3 s Spotify fade restarted the filler the host had just
// stopped (Bruce live, Dec 7 2026: the start fired the same
// millisecond the stop completed, and the track resumed).
// The fade-out itself is deliberate and stays (Bruce's
// ruling, Dec 7 2026): a host stop ramps the volume over the
// fade and pauses when the ramp completes, exactly as
// before; only the restart race and the button's premature
// flip to Start are fixed.
let fillerStopping = false;
// Dashboard command batches (Dec 7, 2026): the first batch
// applyServerCommands applies after this player opened was
// queued while the player was closed (commands are acked as
// they apply, so whatever is waiting at link time waited for
// the player). applyingBootBatch is true while that batch
// runs, so a dashboard filler start inside it can be logged
// as a queued start instead of looking like a live press.
let serverCommandBatchSeen = false;
let applyingBootBatch = false;
function fillerKindForLog() {
    return (state.settings && state.settings.fillerSource) === 'spotify' ? 'spotify' : 'local file';
}
function fillerPlayingKindForLog() {
    if (state.spotifyFillerPlaying) return 'spotify';
    if (isFillerCurrent()) return 'local file';
    return fillerKindForLog();
}
function fillerSourceForLog() {
    return (typeof fillerStartSource !== 'undefined' && fillerStartSource) || 'direct call';
}
function fillerLog(event, detail) {
    loadLog('filler ' + event, detail || '');
}

// v3.9.57: one load per queue item at a time. A second Play
// press for the item already loading used to start a second
// load from the top: a fresh drive read from byte zero that
// discarded the in-flight one, so on a slow drive the track
// could never finish loading at all (the host's Load
// Diagnostics showed ten load attempts for one track, none
// completing). A repeat press for the same item and version
// now waits on the in-flight load instead. A press for a
// DIFFERENT version of the same queue item (change file) is a
// new load and supersedes: the generation counter makes the
// older load drop its result at the end instead of stomping
// the track the newer load is putting on stage. The load is
// also marked in flight (state.loadingQueueId) BEFORE the
// filler fade-out inside the load, so the whole load window
// reads as karaoke-busy to the filler auto-start gates.
const inflightLoads = new Map();
let loadGeneration = 0;
// Load ownership (Ken v3.9.67 review P1 #5, reproduced in
// tests/load-ownership.test.js): the generation that currently
// owns the busy marker (state.loadingQueueId). A load may only
// clear the marker while it is still the owner. On the same
// queue row a superseded load and the current load share the
// queue id, so comparing queue ids alone let the old load's
// late cleanup clear the new load's marker.
let loadingOwnerGen = 0;
function ownLoadingQueue(gen, queueId) {
    state.loadingQueueId = queueId;
    loadingOwnerGen = gen;
}
function releaseLoadingQueue(gen, queueId) {
    if (loadingOwnerGen === gen && state.loadingQueueId === queueId) {
        state.loadingQueueId = null;
        loadingOwnerGen = 0;
    }
}
// The warm cache a zip load may consume INSTEAD of reading
// the archive again (Dec 7 2026, zip load slowness): a
// prefetch (buildWarmCache) has already read the whole zip
// file end-to-end once, inflated the mp3+cdg pair and
// decoded the audio. loadTrack's zip branch used to call
// openZipArchive(file) unconditionally BEFORE consulting
// the cache, and JSZip.loadAsync reads the entire file
// (File.arrayBuffer / readAsArrayBuffer in the vendored
// JSZip) just to enumerate the entries and resolve the
// pair, so every prefetched zip track paid a SECOND full
// drive read of a multi-MB archive on a slow external
// drive, for information the cache already carries (the
// entry names it inflated). The cache is only trusted when
// it holds both inflated byte buffers for THIS track and
// its entry names do not contradict the record's stored
// entries (a record corrected or swapped since the
// prefetch falls back to the full open, which re-derives
// the pair from the archive itself). Returns the cache or
// null; a null result is exactly the old cold path.
function warmZipCacheFor(track) {
    if (!track || typeof warmCache === 'undefined' || !warmCache) return null;
    if (warmCache.trackId !== track.id) return null;
    if (!warmCache.audioBuf || !warmCache.cdgBuf) return null;
    if (!warmCache.audioEntry || !warmCache.cdgEntry) return null;
    if (track.audioEntry && track.audioEntry !== warmCache.audioEntry) return null;
    if (track.graphicsEntry && track.graphicsEntry !== warmCache.cdgEntry) return null;
    return warmCache;
}

// Dec 8, 2026 (the Flowers wedge): a failed load frees the
// stage. Stop leaves the track loaded ("Play restarts the same
// singer's song"), so when the host re-cued a stopped track and
// the load failed (that night the karaoke drive had stopped
// answering), the stopped track stayed on stage forever:
// karaokeBusy() kept reading true, so even a manual filler
// start was skipped with "karaoke track loaded" and the room
// had neither the song nor the filler. A load failure for the
// track that is ON stage (the same queue row, or the same
// library track cued again) now clears the stage, so the
// filler can start and cover while the drive is sorted. The
// guards keep every other case exactly as it was: a track that
// is PLAYING is never cleared by another load's failure, a
// different track's failure leaves the staged track alone, and
// a load a newer Play superseded (its generation moved on)
// clears nothing.
function clearStageAfterFailedLoad(item, gen) {
    if (gen !== loadGeneration) return false;
    const cur = state.current;
    if (!cur || !item || state.playing) return false;
    const sameRow = !!(cur.item && cur.item.queueId && item.queueId &&
        cur.item.queueId === item.queueId);
    const sameTrack = !!(cur.trackId && item.trackId && cur.trackId === item.trackId);
    if (!sameRow && !sameTrack) return false;
    stopNode();
    releaseTrackBlobUrls(cur);
    state.current = null;
    stageStopped = false;
    silenceCurrentTrack = null;
    state.position = 0;
    $('nowLine').textContent = 'Nothing playing';
    setNowSubLine('');
    loadLog('stage cleared after failed load',
        'the load that failed was for the track on stage (' +
        (cur.artist ? cur.artist + ' - ' : '') + cur.title +
        '); the stage is clear, so the filler can start and cover');
    broadcastState();
    broadcastQueue();
    return true;
}

// Dec 9, 2026: bounded drive retry for a foreground load
// (Bruce's Dec 9 test session). The first song of the test
// timed out at the 15 s read bound while the drive sat
// untouched for ~19 minutes, and the SAME load succeeded on
// a manual retry moments later: a transient stall, not a
// dead drive. Bruce asked for a retry every 5 seconds; the
// bounded shape is what he approved: retry a load whose
// failure was a drive read timeout, 5 s between attempts,
// for about a 90 s window, then let the load fail through
// the normal path (whose failure handling frees the stage
// so the filler can cover, the Dec 8 fix). An unbounded
// retry would wedge a truly gone drive (Dec 8: it never
// came back) behind a load that never fails and a stage
// that never frees, so the window and the Cancel control
// are part of the design, not extras. Only foreground loads
// come through here: the prefetch paths build the warm
// cache directly and never call this wrapper, and a
// prefetch timeout already just skips. A timeout is never
// a corruption mark (the v3.9.82 rule), retried or not.
// The filler keeps playing through a load (the commit-point
// stop), so it covers the retry window too.
const DRIVE_RETRY_DELAY_MS = 5000;
const DRIVE_RETRY_WINDOW_MS = 90000;
// The failure loadTrackLoad's catch last recorded, so this
// wrapper can tell a drive read timeout (retryable) from
// every other failure (not): { gen, error } or null.
let lastLoadFailure = null;
// The retry episode in progress, if any: { gen, cancelled }.
// The header's Cancel button (cancelDriveRetry) acts on it.
let driveRetryEpisode = null;
// A pending retry wait, if any: { gen, fire }; fire resolves
// the wait at once (the Cancel button).
let driveRetryWait = null;

function showDriveRetryCancel(show) {
    const btn = $('driveRetryCancelBtn');
    if (btn) btn.style.display = show ? '' : 'none';
}

function cancelDriveRetry() {
    const episode = driveRetryEpisode;
    if (!episode) return;
    episode.cancelled = true;
    // Orphan the in-flight attempt the same way a newer Play
    // does: its result drops at the generation guard instead
    // of taking the stage after the host has bailed out.
    if (episode.gen === loadGeneration) loadGeneration++;
    loadLog('drive read retry', 'the host cancelled the load while the drive was not answering');
    const wait = driveRetryWait;
    if (wait) wait.fire();
}

function waitForDriveRetry(gen) {
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            if (driveRetryWait && driveRetryWait.gen === gen) driveRetryWait = null;
            resolve(false);
        }, DRIVE_RETRY_DELAY_MS);
        driveRetryWait = {
            gen,
            fire: () => { clearTimeout(timer); driveRetryWait = null; resolve(true); }
        };
    });
}

async function loadWithDriveRetry(item, autoplay, depth, fadeInMs, fadeOutMs, gen) {
    const startedAt = Date.now();
    let attempt = 0;
    try {
        for (;;) {
            attempt += 1;
            lastLoadFailure = null;
            const ok = await loadTrackLoad(item, autoplay, depth, fadeInMs, fadeOutMs, gen);
            if (ok) return true;
            const failure = lastLoadFailure;
            if (!failure || failure.gen !== gen || !failure.error || !failure.error.driveReadTimeout) return false;
            if (gen !== loadGeneration) return false;
            if (!driveRetryEpisode || driveRetryEpisode.gen !== gen) {
                driveRetryEpisode = { gen, cancelled: false };
            }
            if (driveRetryEpisode.cancelled) return false;
            const elapsed = Date.now() - startedAt;
            if (elapsed + DRIVE_RETRY_DELAY_MS >= DRIVE_RETRY_WINDOW_MS) {
                loadLog('drive read retry', 'the drive still has not answered after ' + attempt +
                    ' attempt(s) over ' + Math.round(elapsed / 1000) +
                    ' s; giving up, and the load fails so the filler can cover');
                return false;
            }
            loadLog('drive read retry', 'attempt ' + attempt +
                ' ended on a drive read timeout; retrying the load in ' +
                Math.round(DRIVE_RETRY_DELAY_MS / 1000) + ' s');
            setStatus('The drive is not answering. Retrying the load in ' +
                Math.round(DRIVE_RETRY_DELAY_MS / 1000) + ' s (attempt ' + (attempt + 1) + ')...');
            showDriveRetryCancel(true);
            await waitForDriveRetry(gen);
            showDriveRetryCancel(false);
            if (driveRetryEpisode && driveRetryEpisode.gen === gen && driveRetryEpisode.cancelled) {
                setStatus('Load cancelled. The drive was not answering.');
                return false;
            }
            if (gen !== loadGeneration) return false;
        }
    } finally {
        if (driveRetryEpisode && driveRetryEpisode.gen === gen) driveRetryEpisode = null;
        showDriveRetryCancel(false);
    }
}

async function loadTrack(item, autoplay, depth, fadeInMs, fadeOutMs) {
    // PR 3: an unattached row is not loadable. Every load path
    // (row Play, Next, auto-advance, loadNowPlaying) funnels
    // through here, so this one guard holds the show with the
    // 'No track attached' status instead of trying to resolve
    // a missing track, and the row is never marked sung by a
    // failed load.
    if (typeof isUnattachedItem === 'function' && isUnattachedItem(item)) return holdUnattached(item);
    // Loading a track (Play for another singer, a change of
    // file, the next-singer advance) cancels a staged filler
    // pre-load: the ending it was timed for is not happening.
    // Dec 6, 2026: one exception. A pre-load staged for the
    // track still on stage is kept: that track's ending IS
    // still happening, and if it ends during this load, the
    // track-end path fires the staged filler for the load
    // window (see onTrackEnded), so the gap the load creates
    // is filled instead of silent. A slot staged for any other
    // track is stale for this load and drops as before; a kept
    // slot the ending never consumes is dropped at this
    // load's commit point instead (see loadTrackLoad).
    if (!fillerPreload || !state.current || !state.current.item ||
        fillerPreload.queueId !== state.current.item.queueId) {
        cancelFillerPreload('new track load');
    }
    const key = item && item.queueId ? item.queueId + '|' + (item.trackId || '') : null;
    if (key) {
        const inFlight = inflightLoads.get(key);
        // Dedupe only against the CURRENT attempt (Ken v3.9.67
        // review P1 #5, reproduced): an in-flight load that a
        // newer load has already superseded will drop its result
        // at the generation guard, so reusing its promise for a
        // fresh press (A -> B -> A on one row) would lose the
        // press entirely. A stale entry falls through and the
        // press starts a load of its own, replacing the entry.
        if (inFlight && inFlight.gen === loadGeneration) return inFlight.promise;
    }
    const gen = ++loadGeneration;
    if (key && String(item.queueId).indexOf('filler-') !== 0) ownLoadingQueue(gen, item.queueId);
    const p = loadWithDriveRetry(item, autoplay, depth, fadeInMs, fadeOutMs, gen);
    if (key) inflightLoads.set(key, { promise: p, gen });
    try { return await p; }
    finally {
        if (key) {
            const entry = inflightLoads.get(key);
            if (entry && entry.promise === p) inflightLoads.delete(key);
        }
        if (key && !state.current) releaseLoadingQueue(gen, item.queueId);
    }
}

async function loadTrackLoad(item, autoplay, depth, fadeInMs, fadeOutMs, gen) {
    // A singer track always wins over filler, but it fades the
    // filler out instead of cutting it off (v3.9.12, v3.9.27).
    // fadeOutMs is the fade length: CROSSFADE_MS for an
    // automatic song-to-song transition, PLAY_FADE_MS (v3.9.43)
    // when the host explicitly starts the song, so Play does not
    // wait out the 6 s crossfade before the song even starts
    // loading. A filler track itself never fades another filler
    // out. After a fade the gain is back to full, so cancel any
    // fade that is still running before the new track loads.
    // fadeInMs (v3.9.27) fades the incoming track in over that
    // long when it follows another song; a host-started load
    // passes none and starts at full volume.
    // Dec 6, 2026: the fade-out and the cancelFade no longer run
    // here at load start; both moved to the commit point below,
    // just before finishLoad. At load start they silenced the
    // filler for the whole load window (a cold drive read runs
    // 6-40 s) even though the cued track only takes the stage
    // at finishLoad, and a cue whose load then failed had
    // killed the music for nothing (Bruce's v3.9.63 live test:
    // the filler died when the next track was cued, ahead of
    // the load's own stop, and a cue at the transition left the
    // gap silent). Now the filler plays through the load, the
    // stop lands exactly when the cued track takes the stage,
    // and a load that fails or is superseded never touches the
    // filler. cancelFade moved with the stop: at load start it
    // would supersede the filler's own background fade-in ramp
    // and leave the filler ducked at a partial level for the
    // whole window. A load that starts over a playing filler
    // logs the deferral, so the diagnostics show the filler was
    // deliberately left playing.
    const isFillerItem = String(item.queueId || '').indexOf('filler-') === 0;
    if (!isFillerItem && (state.spotifyFillerPlaying || isFillerCurrent())) {
        loadLog('filler stop deferred', 'a singer track is loading; the playing filler keeps playing until the track takes the stage; filler=' + fillerPlayingKindForLog());
    }
    // v3.9.56: a load of any other karaoke track abandons the
    // next-track prefetch: it was keyed to the previously
    // playing track's successor, and the track being cued now
    // takes priority over the background read.
    if (!isFillerItem && nextPrefetch && nextPrefetch.queueId !== item.queueId) {
        invalidateNextPrefetch('a different track was cued');
    }
    // Only the current attempt asserts the busy marker here: a
    // load superseded during the filler fade-out above must not
    // steal the marker from the load that replaced it.
    if (gen === loadGeneration) ownLoadingQueue(gen, item.queueId);
    const track = state.libraryById.get(item.trackId);
    if (!track || track.missing) {
        releaseLoadingQueue(gen, item.queueId);
        setStatus(track ? 'That file is missing from the drive. Re-import the folder or pick another song.'
            : 'Track not found in the library.');
        return false;
    }
    const current = {
        item, kind: track.kind, trackId: track.id,
        artist: track.artist, title: track.title,
        titleCard: track.titleCard || '',
        // Waveform row: the stored pitch_key for the KEY readout.
        // No BPM field exists on any track record (see
        // lib/waveform.js), so there is nothing to carry here.
        lyrxPitchKey: track.lyrxPitchKey || '',
        keyMode: track.keyMode || '',
        album: track.lyrxAlbum || '', // v3.9.52: for the preview line
        singer: item.singer || '',
        syncOffsetMs: clampSyncMs(track.syncOffsetMs),
        // The track's saved volume trim, seeded like the sync
        // offset: the gain path reads the holder, so the trim
        // is in force from the track's first frame.
        trackVolumeGain: trackVolumeGainOf(track),
        audioBuffer: null, cdgData: null,
        videoUrl: null, audioUrl: null, cdgUrl: null,
        useVideoAudio: true, lyrics: null, lyricsText: null
    };
    loadLog('load requested', (item.singer ? item.singer + ' - ' : '') +
        (track.artist ? track.artist + ' - ' : '') + track.title +
        ' [' + track.kind + (track.source ? '/' + track.source : '') + ']');
    // Dec 8, 2026: the warm entry this load consumes, if any.
    // The decode skips below hand it here instead of dropping
    // it, and the commit point moves it to stagedCache (the
    // staged track's retained copy; see there).
    let consumedWarmCache = null;
    // v3.9.54: the warm-up prefetch of THIS track may still be
    // in flight when Play is pressed (the overlay blocks local
    // clicks, but a dashboard Play command is not a click). The
    // old code checked warmCache once, found it empty, and paid
    // the full cold read + unzip + decode alongside the
    // prefetch doing the same work. Wait for the prefetch, then
    // fall through: the cache checks below pick its results up.
    if (!warmCache && warmPrefetchPromise && warmPrefetchTrackId === track.id) {
        loadLog('waiting for warm-up prefetch', 'the pre-read of this track is still running');
        // v3.9.82: the wait is bounded (see raceReadTimeout).
        // The Dec 7 2026 wedge was exactly this line: the
        // pre-read's drive read never settled, so the load
        // waited forever and the show hung. On timeout the
        // load falls through to its own (bounded) read: the
        // cache checks below find no cache and the cold path
        // either loads the track or fails loudly.
        try { await raceReadTimeout(warmPrefetchPromise, 'the warm-up pre-read of this track'); }
        catch (e) {
            if (e && e.driveReadTimeout) loadLog('prefetch wait timed out', 'the warm-up pre-read did not finish; loading the track directly');
        }
    }
    // v3.9.56: the same wait for the next-track prefetch (the
    // background pre-read that ran while the previous song
    // played), and the hit report when the cache it built is
    // this queue entry's: the cache checks below then skip the
    // drive read, the inflate and the decode entirely.
    if (nextPrefetch && nextPrefetch.trackId === track.id) {
        if (!warmCache || warmCache.trackId !== track.id) {
            loadLog('waiting for next-track prefetch', 'the pre-read of this track is still running');
            // v3.9.82: bounded like the warm-up wait above:
            // a pre-read whose drive read never settles must
            // not hold the load hostage; on timeout the load
            // proceeds to its own bounded read below.
            try { await raceReadTimeout(nextPrefetch.promise, 'the next-track pre-read of this track'); }
            catch (e) {
                if (e && e.driveReadTimeout) loadLog('prefetch wait timed out', 'the next-track pre-read did not finish; loading the track directly');
            }
        }
        if (warmCache && warmCache.trackId === track.id && warmCache.queueId === item.queueId) {
            loadLog('prefetch hit', (item.singer ? item.singer + ' - ' : '') +
                (track.artist ? track.artist + ' - ' : '') + track.title +
                ' was read and decoded before Play');
        }
        // Consumed as a target: the payload lives on in
        // warmCache until the decode step below takes it.
        nextPrefetch = null;
    }
    // Dec 8, 2026: a re-cue of the track ON stage re-enters
    // through its retained copy (stagedCache), so it plays
    // from memory and the drive is not read at all. That is
    // the Flowers case exactly: stopped, re-cued, drive dead.
    // Whatever the prefetch slot currently holds is for a
    // different track and is superseded by this load anyway
    // (a manual load abandons the next-track prefetch; see the
    // invalidation at the top of this function).
    if (stagedCache && stagedCache.trackId === track.id &&
        stagedCache.queueId === item.queueId) {
        warmCache = stagedCache;
        loadLog('staged warm cache hit', (item.singer ? item.singer + ' - ' : '') +
            (track.artist ? track.artist + ' - ' : '') + track.title +
            ' is the track on stage; its retained decoded copy is reused and the drive is not read');
    }
    try {
        if (track.kind === 'cdg') {
            let audioBuf, cdgBuf;
            if (track.source === 'zip') {
                const label = (track.artist ? track.artist + ' - ' : '') + track.title;
                // Warm-cache zip hit: the prefetch already read
                // this archive end-to-end, inflated the pair and
                // decoded the audio, so the load must not open
                // the zip again just to resolve the entries
                // (see warmZipCacheFor). The blob URLs and the
                // decode step below consume the cached bytes
                // and the cached decoded buffer exactly as the
                // old inflate-skip / decode-skip checks did.
                const warmZip = warmZipCacheFor(track);
                if (warmZip) {
                    audioBuf = warmZip.audioBuf;
                    cdgBuf = warmZip.cdgBuf;
                    loadLog('unzip skipped', 'warm cache holds the inflated bytes for ' + label + '; the zip file is not read again');
                    loadLog('inflate skipped', 'warm cache holds the inflated bytes');
                } else {
                loadLog('drive file read start', 'resolving the zip file on the drive');
                const file = await fileForTrack(track);
                if (!file) throw new Error('File is no longer on the drive.');
                loadLog('drive file read end', file.name + ' (' + file.size + ' bytes)');
                let zip;
                loadLog('unzip start', label);
                try {
                    zip = await openZipArchive(file);
                } catch (e) {
                    // Unreadable/corrupt zip: the lazy check fails
                    // here, before any entry is read.
                    // v3.9.57: a superseded load drops its result
                    // instead of skipping the queue past the track
                    // a newer load is putting on stage.
                    if (gen !== loadGeneration) {
                        releaseLoadingQueue(gen, item.queueId);
                        return false;
                    }
                    // v3.9.82: a drive read timeout is not
                    // corruption: the archive never got read.
                    // Rethrow to the load's failure path (load
                    // failed in the log, the drive status on
                    // screen): no corrupted mark, no queue skip.
                    // The outer catch releases the loading marker.
                    if (e && e.driveReadTimeout) throw e;
                    // v3.9.57: this is the corruption case, so
                    // the skip below marks the track corrupted,
                    // not missing (skipBadZipTrack marks it
                    // from the error passed at the tail).
                    releaseLoadingQueue(gen, item.queueId);
                    return await skipBadZipTrack(item, track,
                        'Could not open the zip for ' + label + ': ' +
                        (e && e.message ? e.message : String(e)), depth, fadeInMs, fadeOutMs, e, gen, autoplay);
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
                    // v3.9.57: same superseded-load guard as the
                    // unreadable-zip path above.
                    if (gen !== loadGeneration) {
                        releaseLoadingQueue(gen, item.queueId);
                        return false;
                    }
                    releaseLoadingQueue(gen, item.queueId);
                    return await skipBadZipTrack(item, track,
                        'That zip has no mp3+cdg pair inside: ' + label + '.', depth, fadeInMs, fadeOutMs, undefined, gen, autoplay);
                }
                // v3.9.43: inflate each entry ONCE. JSZip's async()
                // re-inflates on every call, so the old code inflated
                // the mp3 and the cdg twice (once for the blob URL,
                // once for the bytes to decode), doubling the unzip
                // work on every zipped track. The blob URLs are built
                // from the same bytes instead; a Blob built from an
                // ArrayBuffer holds exactly the entry bytes.
                loadLog('unzip end', 'zip opened, entries resolved');
                // v3.9.52: the warm-up prefetch may already hold
                // this track's inflated bytes.
                if (warmCache && warmCache.trackId === track.id &&
                    warmCache.audioEntry === audioEntry.name && warmCache.cdgEntry === cdgEntry.name) {
                    audioBuf = warmCache.audioBuf;
                    cdgBuf = warmCache.cdgBuf;
                    loadLog('inflate skipped', 'warm cache holds the inflated bytes');
                } else {
                    loadLog('inflate start', audioEntry.name + ' + ' + cdgEntry.name);
                    try {
                        audioBuf = await audioEntry.async('arraybuffer');
                        cdgBuf = await cdgEntry.async('arraybuffer');
                    } catch (e) {
                        // v3.9.57: an entry that cannot be
                        // inflated (CRC mismatch, truncated or
                        // garbled data) is a corrupt zip, the
                        // same determination as the unopenable
                        // zip above: mark the track corrupted
                        // and move on to the next singer. A
                        // superseded load still leaves the
                        // corrupted mark but must not skip the
                        // queue past the newer load, so the
                        // generation guard runs first here.
                        // v3.9.82: except a drive read timeout
                        // (only the zip.js fallback's entry
                        // reads are drive reads): that is the
                        // drive stopping, not corruption, so no
                        // mark and no skip; the current load
                        // rethrows to its failure path.
                        if (e && e.driveReadTimeout) {
                            if (gen !== loadGeneration) {
                                releaseLoadingQueue(gen, item.queueId);
                                return false;
                            }
                            throw e;
                        }
                        if (gen !== loadGeneration) {
                            await markTrackCorrupted(track, e);
                            releaseLoadingQueue(gen, item.queueId);
                            return false;
                        }
                        releaseLoadingQueue(gen, item.queueId);
                        return await skipBadZipTrack(item, track,
                            'Could not read the zip entries for ' + label + ': ' +
                            (e && e.message ? e.message : String(e)), depth, fadeInMs, fadeOutMs, e, gen, autoplay);
                    }
                    loadLog('inflate end', 'audio ' + audioBuf.byteLength + ' bytes, cdg ' + cdgBuf.byteLength + ' bytes');
                }
                } // end of the cold zip path (no warm cache to consume)
                current.audioUrl = trackBlobUrl(new Blob([audioBuf]));
                current.cdgUrl = trackBlobUrl(new Blob([cdgBuf]));
            } else {
                loadLog('drive file read start', 'resolving the mp3 and cdg files on the drive');
                const file = await fileForTrack(track);
                if (!file) throw new Error('File is no longer on the drive.');
                const cdgFile = await siblingFile(track, track.graphicsPath);
                if (!cdgFile) throw new Error('The .cdg file next to the mp3 is missing.');
                current.audioUrl = trackBlobUrl(file);
                current.cdgUrl = trackBlobUrl(cdgFile);
                if (warmCache && warmCache.trackId === track.id && warmCache.audioBuf && warmCache.cdgBuf) {
                    audioBuf = warmCache.audioBuf;
                    cdgBuf = warmCache.cdgBuf;
                    loadLog('drive file read end', 'warm cache holds the file bytes');
                } else {
                    audioBuf = await raceReadTimeout(file.arrayBuffer(), 'reading ' + (file.name || 'the audio file'));
                    cdgBuf = await raceReadTimeout(cdgFile.arrayBuffer(), 'reading ' + (cdgFile.name || 'the cdg file'));
                    loadLog('drive file read end', 'audio ' + audioBuf.byteLength + ' bytes, cdg ' + cdgBuf.byteLength + ' bytes');
                }
            }
            ensureAudio();
            // v3.9.52: a warm-up-decoded buffer skips the decode.
            if (warmCache && warmCache.trackId === track.id && warmCache.audioBuffer) {
                current.audioBuffer = warmCache.audioBuffer;
                // The prefetch already computed the audio end
                // from this same buffer; carry it onto the load.
                if (typeof warmCache.audioEndSec === 'number') {
                    current.audioEndSec = warmCache.audioEndSec;
                    current.audioTailSec = warmCache.audioTailSec;
                }
                // The music-start marker the prefetch computed
                // from this same buffer rides along with it.
                if (typeof warmCache.audioStartSec === 'number') {
                    current.audioStartSec = warmCache.audioStartSec;
                    current.audioHeadSec = warmCache.audioHeadSec;
                }
                consumedWarmCache = warmCache;
                warmCache = null;
                loadLog('decode skipped', 'warm cache holds the decoded audio');
            } else {
                loadLog('decode start', 'decoding the audio');
                current.audioBuffer = await audioCtx.decodeAudioData(audioBuf);
                loadLog('decode end', 'duration ' + current.audioBuffer.duration.toFixed(2) + 's');
            }
            current.cdgData = new Uint8Array(cdgBuf);
        } else if (track.kind === 'audio') {
            loadLog('drive file read start', 'resolving the audio file on the drive');
            const file = await fileForTrack(track);
            if (!file) throw new Error('File is no longer on the drive.');
            current.audioUrl = trackBlobUrl(file);
            const warmBytes = !!(warmCache && warmCache.trackId === track.id && warmCache.audioBuf);
            const audioBuf = warmBytes ? warmCache.audioBuf : await raceReadTimeout(file.arrayBuffer(), 'reading ' + (file.name || 'the audio file'));
            loadLog('drive file read end', warmBytes ? 'warm cache holds the file bytes' : audioBuf.byteLength + ' bytes read');
            ensureAudio();
            if (warmCache && warmCache.trackId === track.id && warmCache.audioBuffer) {
                current.audioBuffer = warmCache.audioBuffer;
                if (typeof warmCache.audioEndSec === 'number') {
                    current.audioEndSec = warmCache.audioEndSec;
                    current.audioTailSec = warmCache.audioTailSec;
                }
                if (typeof warmCache.audioStartSec === 'number') {
                    current.audioStartSec = warmCache.audioStartSec;
                    current.audioHeadSec = warmCache.audioHeadSec;
                }
                consumedWarmCache = warmCache;
                warmCache = null;
                loadLog('decode skipped', 'warm cache holds the decoded audio');
            } else {
                loadLog('decode start', 'decoding the audio');
                current.audioBuffer = await audioCtx.decodeAudioData(audioBuf);
                loadLog('decode end', 'duration ' + current.audioBuffer.duration.toFixed(2) + 's');
            }
            // Synced lyrics: a sidecar .lrc with the same name.
            try {
                const lrcName = track.path.replace(/\.[^.]+$/, '.lrc');
                const lrcFile = await siblingFile(track, lrcName);
                if (lrcFile) {
                    current.lyricsText = await raceReadTimeout(lrcFile.text(), 'reading the lyrics file ' + lrcName);
                    current.lyrics = window.Lrc.parseLrc(current.lyricsText);
                }
            } catch (e) {}
        } else {
            // Video: blob URL for the element. Try to decode the
            // audio too, so pitch still works; when the audio
            // cannot be decoded, the video plays on its own.
            loadLog('drive file read start', 'resolving the video file on the drive');
            const file = await fileForTrack(track);
            if (!file) throw new Error('File is no longer on the drive.');
            current.videoUrl = trackBlobUrl(file);
            videoEl.src = current.videoUrl;
            const videoBuf = await raceReadTimeout(file.arrayBuffer(), 'reading ' + (file.name || 'the video file'));
            loadLog('drive file read end', videoBuf.byteLength + ' bytes read');
            ensureAudio();
            loadLog('decode start', 'decoding the video audio');
            try {
                current.audioBuffer = await audioCtx.decodeAudioData(videoBuf);
                loadLog('decode end', 'duration ' + current.audioBuffer.duration.toFixed(2) + 's');
            } catch (e) {
                current.audioBuffer = null;
                current.useVideoAudio = false;
                loadLog('decode end', 'audio not decodable, the video plays on its own');
            }
        }
    } catch (e) {
        // Dec 9, 2026: record the failure so the load's retry
        // wrapper (loadWithDriveRetry) can tell a drive read
        // timeout (retryable) from every other failure. The
        // typeof guard keeps the harnesses that extract this
        // function without the declaration from breaking.
        if (typeof lastLoadFailure !== 'undefined') lastLoadFailure = { gen, error: e };
        releaseLoadingQueue(gen, item.queueId);
        releaseTrackBlobUrls(current);
        loadLog('load failed', e && e.message ? e.message : String(e));
        // Dec 8, 2026: when the failed load was for the track
        // sitting on stage (the Flowers re-cue), free the stage
        // so the filler can cover; see clearStageAfterFailedLoad.
        clearStageAfterFailedLoad(item, gen);
        setStatus('Could not load track: ' + e.message);
        return false;
    }
    // v3.9.57: a newer Play superseded this load while it was
    // reading (change file to another version, or the host cued
    // a different singer): drop the result instead of stomping
    // the track that load is putting on stage.
    if (gen !== loadGeneration) {
        releaseLoadingQueue(gen, item.queueId);
        releaseTrackBlobUrls(current);
        loadLog('load superseded', 'a newer load replaced this one before it finished');
        return false;
    }
    // A singer request can carry its own pitch: apply it for this
    // song. A song without one keeps the current global pitch.
    if (typeof item.pitch === 'number') applyPitch(item.pitch);
    // v3.9.14: a .cdg file with no graphics packets has no lyrics
    // to show. Say so (and tell the singer display via cdgEmpty)
    // instead of playing the music against a silent black screen.
    if (current.kind === 'cdg' && current.cdgData) checkCdgData(current);
    // Buffered playback (Dec 9, 2026): a pitch shift is
    // rendered into the track's playback buffer here, at load
    // time, while the filler still covers; playback itself is
    // then a plain source node. Pitch 0 renders nothing. The
    // render yields in slices, so a track playing on stage
    // keeps its priority throughout.
    await preparePlayBuffer(current);
    if (gen !== loadGeneration) {
        releaseLoadingQueue(gen, item.queueId);
        releaseTrackBlobUrls(current);
        loadLog('load superseded', 'a newer load replaced this one during its pitch render');
        return false;
    }
    // Dec 6, 2026: the commit point. The load is known-good
    // and this track is about to take the stage, so the filler
    // stop that used to run at load start runs here (see the
    // note at the top of this function): fade the playing
    // filler out over fadeOutMs, then cancel any fade still
    // running so the incoming track starts at full gain. A
    // pre-load slot the ending track never consumed is stale
    // now (the stage is being taken) and drops here. A load
    // that failed above, or was superseded at the generation
    // check, returned before this point and never touched the
    // filler.
    if (!isFillerItem) {
        cancelFillerPreload('new track load');
        // A stage takeover also invalidates any filler start
        // still in flight: it must not land after the cued
        // track takes the stage. The bump sits with the stop
        // it belongs to: at load start in the old shape, here
        // at the commit point since the stop moved here.
        fillerStartGen++;
        if (state.spotifyFillerPlaying || isFillerCurrent()) {
            fillerStopReason = 'track load (a singer track is loading)';
            fillerLog('stop requested', 'reason=track load (a singer track is loading); filler=' + fillerPlayingKindForLog());
            await fadeOutFiller(fadeOutMs || CROSSFADE_MS);
        }
        cancelFade();
    }
    // v3.9.27: a song that follows another song fades in over
    // CROSSFADE_MS instead of cutting in at full volume. The
    // level drops to 0 before playback starts so the ramp is the
    // fade-in; audio only, because a video track with no decoded
    // buffer plays through the video element, not the gain stage
    // the fade drives. Only when autoplay starts the track: a
    // paused load stays at full level for the host to start.
    const crossfadeIn = autoplay && fadeInMs && current.audioBuffer;
    if (crossfadeIn) { fadeLevel = 0; applyGain(); }
    // Dec 8, 2026: the warm entry this load consumed becomes
    // the staged track's retained copy (stagedCache), so a
    // re-cue of this queue item plays from memory. A cold load
    // stages no copy and drops the previous track's, because
    // the stage now belongs to a different track.
    stagedCache = consumedWarmCache || null;
    if (stagedCache) stagedCache.queueId = item.queueId;
    const ok = finishLoad(current, autoplay);
    if (ok && crossfadeIn) await fadeLocalTo(1, fadeInMs);
    return ok;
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
                // v3.9.43: inflate each entry once (see loadTrack):
                // async() re-inflates on every call, so the blob
                // URLs are built from the decoded bytes instead of
                // inflating the entries a second time.
                audioBuf = await local._zip.file(local._audioEntry).async('arraybuffer');
                cdgBuf = await local._zip.file(local._graphicsEntry).async('arraybuffer');
                current.audioUrl = trackBlobUrl(new Blob([audioBuf]));
                current.cdgUrl = trackBlobUrl(new Blob([cdgBuf]));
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
        releaseTrackBlobUrls(current);
        releaseTrackBlobUrls(local);
        setStatus('Could not load file: ' + e.message);
        return false;
    }
    if (current.kind === 'cdg' && current.cdgData) checkCdgData(current);
    // Dec 7, 2026: the commit point, same as loadTrackLoad.
    // loadManualFiles is the one load entry point that bypassed
    // loadTrack (the file picker and drag-and-drop play files
    // with no library entry), and it never stopped the filler:
    // the local deck kept sounding on its own audio path under
    // the dropped track, and Spotify filler kept playing under
    // it too (Bruce's released filler cue fix: cueing or loading
    // a karaoke track stops the filler, whichever entry point
    // loads it). The stop runs here, once the files are decoded
    // and this track is about to take the stage, so a pick that
    // fails to decode above leaves the filler playing. A manual
    // pick is an explicit host start, so the fade is
    // PLAY_FADE_MS, the same track-load fade an explicit Play
    // uses. The preload cancel and the start-generation bump
    // come with the stop, as at the loadTrack commit point, so
    // no filler start already in flight can land after it.
    cancelFillerPreload('new track load');
    fillerStartGen++;
    if (state.spotifyFillerPlaying || isFillerCurrent()) {
        fillerStopReason = 'track load (a singer track is loading)';
        fillerLog('stop requested', 'reason=track load (a singer track is loading); filler=' + fillerPlayingKindForLog());
        await fadeOutFiller(PLAY_FADE_MS);
    }
    cancelFade();
    // Dec 8, 2026: a manual file takes the stage, so the
    // previous track's retained warm copy (stagedCache) no
    // longer belongs to the track on stage and drops.
    stagedCache = null;
    // Buffered playback (Dec 9, 2026): the same load-time pitch
    // render as the library path, at the pitch in force.
    await preparePlayBuffer(current);
    return finishLoad(current, true);
}

// v3.9.44: fill in a track's duration from the length the
// player just measured. The LYRX XML only carries duration_ms
// for ~11,500 of 373,368 tracks, so most library records sit
// at -1 and the dashboard Time column is blank for them. The
// decoded audio (or the video element) knows the real length,
// so the first time a track loads, record it: the server
// backup first, then the local record, so the two never
// disagree about whether a duration is known. A failed server
// report leaves the record unknown, so the next load retries
// it; a track whose duration is already known is never
// re-measured. Never throws, and never blocks playback.
const durationsPushing = new Set();
async function recordKnownDuration(trackId, seconds) {
    try {
        if (!trackId) return;
        const ms = Math.round(Number(seconds) * 1000);
        if (!isFinite(ms) || ms <= 0 || ms > 86400000) return;
        const track = state.libraryById && state.libraryById.get(trackId);
        if (!track) return;
        const known = parseInt(track.durationMs, 10);
        if (!isNaN(known) && known > 0) return;
        if (durationsPushing.has(trackId)) return;
        if (!state.link || typeof state.link.pushDuration !== 'function') return;
        durationsPushing.add(trackId);
        try {
            const res = await state.link.pushDuration(trackId, ms);
            if (!res || !res.ok) return;
            const savedMs = parseInt(res.durationMs, 10);
            track.durationMs = (!isNaN(savedMs) && savedMs > 0) ? savedMs : ms;
            try { await DB.putTrack(sanitiseTrack(track)); } catch (e) {}
        } finally {
            durationsPushing.delete(trackId);
        }
    } catch (e) {}
}

// --- one server library file: write-through -------------------
// Dec 5, 2026 (Bruce): the dashboard picker and the player's
// change-track picker both read ONE library file on the server
// (players/<venueId>/library-backup.json, searched through the
// server's library-search endpoint). Two independent databases
// do not make sense to him: a track changed on one side must
// show that change when it is picked on the other. The full
// backup upload is a 373k-record chunked transfer that is
// deferred while a song plays, so an edit made here mid-show
// used to reach the server file only whenever that push next
// ran. Instead, every library change that affects what the
// pickers show (Edit Track, manual or detected BPM/Key, the
// corrupted mark, an added track, a revived file) now writes
// the one changed record through immediately with this
// helper, the same fire-and-forget shape as the duration
// report above. A failed write-through is logged, never
// thrown: the record is already saved in IndexedDB and marked
// for the backup push, so the next full upload reconciles
// the server file. IndexedDB keeps its playback role (loading
// records and resolving files from the drive); it is no
// longer a picker data source except as the logged fallback
// when the server search cannot be reached.
// --- library convergence: adopt server-published records ------
// Ken v3.9.67 P1 #2: a Creator save publishes its record to the
// server library file only, so an already-open player (whose
// local library is what playback lookups and the full backup
// snapshot are built from) never saw it, and its next snapshot
// erased it server-side. The server now stamps and queues such
// records (pendingLibraryUpserts); they arrive here through
// the inbox poll (and as preservedTracks on a backup push),
// and adopting one means: the record lands in state.library /
// libraryById and in IndexedDB, so it can be found, attached,
// and played with no reload, and the backup is marked dirty
// so the player's next snapshot carries the record itself.
// Returns the ids to ack: every record handed in is acked,
// adopted or already-current, so delivery never repeats.
// A record whose stamp already matches the local copy is
// current; anything else (new id, newer stamp) replaces it.
async function adoptLibraryUpserts(records) {
    const ids = [];
    if (!Array.isArray(records) || !records.length) return ids;
    let changed = 0;
    for (const raw of records) {
        if (!raw || !raw.id) continue;
        ids.push(String(raw.id));
        const rec = sanitiseTrack(Object.assign({}, raw));
        const existing = state.libraryById ? state.libraryById.get(rec.id) : null;
        if (existing && existing.serverUpsertedAt && rec.serverUpsertedAt &&
            String(existing.serverUpsertedAt) === String(rec.serverUpsertedAt)) continue;
        if (existing) {
            const at = state.library.indexOf(existing);
            if (at >= 0) state.library[at] = rec; else state.library.push(rec);
        } else {
            state.library.push(rec);
        }
        changed++;
        try { await DB.putTrack(rec); } catch (e) {}
        loadLog('library upsert adopted', (rec.artist ? rec.artist + ' - ' : '') + (rec.title || String(rec.id)));
    }
    if (changed) {
        indexLibrary();
        markBackupDirty();
    }
    return ids;
}

// --- playback deferral of library upserts (Dec 6, 2026) -------
// Adopting a batch is not free: a changed record means an
// IndexedDB write per record and, on any change, an
// indexLibrary() pass that rebuilds the search haystack for
// every one of the ~373k library records, on the main thread
// the ScriptProcessor audio callback also lives on. Mid-song
// adoptions are therefore held while a karaoke song plays
// (Bruce's standing rule: the playing track has absolute
// priority) and flushed when the stage clears. Held records
// are NOT acked: the server keeps them in its pending queue
// and redelivers them on the next poll, where the stamp check
// in adoptLibraryUpserts finds them already current and the
// normal path acks them, so deferral can delay a record by at
// most the rest of the current song and can never lose one
// (a closed tab simply never adopted them, and they arrive
// again next boot). Commands and singer requests are NOT
// deferred: they are the show running, not background work.
let deferredLibraryUpserts = [];
let deferredUpsertFlushRunning = false;

async function adoptOrDeferLibraryUpserts(records, source) {
    if (!Array.isArray(records) || !records.length) return [];
    if (!karaokeSongPlaying()) return adoptLibraryUpserts(records);
    const byId = new Map();
    for (const held of deferredLibraryUpserts) byId.set(String(held.id), held);
    for (const raw of records) {
        if (raw && raw.id) byId.set(String(raw.id), raw);
    }
    deferredLibraryUpserts = Array.from(byId.values());
    loadLog('library upsert deferred',
        records.length + ' record(s) held until the song ends (' + deferredLibraryUpserts.length +
        ' now held); source=' + (source || 'inbox'));
    return [];
}

async function flushDeferredLibraryUpserts() {
    if (deferredUpsertFlushRunning) return;
    if (!deferredLibraryUpserts.length) return;
    if (karaokeSongPlaying()) return;
    deferredUpsertFlushRunning = true;
    const batch = deferredLibraryUpserts;
    deferredLibraryUpserts = [];
    try {
        await adoptLibraryUpserts(batch);
        loadLog('library upsert flush', batch.length + ' deferred record(s) adopted now the stage is clear');
    } catch (e) {
        // Adoption is best-effort per record and does not
        // throw in practice; if it ever does, put the batch
        // back rather than dropping records on the floor (the
        // server redelivery would still recover them, but the
        // local library should not have to wait for it).
        deferredLibraryUpserts = batch.concat(deferredLibraryUpserts);
    } finally {
        deferredUpsertFlushRunning = false;
    }
}

async function pushTrackToServer(track) {
    try {
        if (!track || !track.id) return;
        // Delta sync: every per-record change funnels through
        // here, so this is where the record joins the backup
        // dirty set. Noted BEFORE the link check and the
        // write-through attempt: a change made while the link
        // is down or logged out is still owed to the server,
        // and the persisted dirty set carries it to the next
        // delta sync instead of waiting for a full snapshot.
        noteBackupRecordChanged(track);
        if (!state.link || typeof state.link.pushTrack !== 'function') return;
        const res = await state.link.pushTrack(sanitiseTrack(track));
        if (!res || !res.ok) {
            loadLog('library write-through failed', (track.artist ? track.artist + ' - ' : '') +
                (track.title || String(track.id)) + ': ' + ((res && res.error) || 'no answer') +
                '; the backup push will reconcile');
        }
    } catch (e) {}
}

// Mirror an added track into the venue's singer songbook
// (Karaoke Creator stack): a track added to the DB should be
// singer-requestable right away, through the server's shared
// append (same helper the Creator studio's save uses;
// deduped server-side). Best-effort by design: the track is
// already in the library when this runs, so a failed append
// logs and moves on rather than failing the add.
async function appendSongbookForTrack(track) {
    try {
        if (!track || !track.title) return;
        if (!state.link || typeof state.link.appendSongbook !== 'function') return;
        const res = await state.link.appendSongbook(track.artist || '', track.title);
        if (!res || !res.ok) {
            loadLog('songbook append failed', (track.artist ? track.artist + ' - ' : '') +
                (track.title || '') + ': ' + ((res && res.error) || 'no answer'));
        }
    } catch (e) {}
}

// --- tempo + key auto-detection (lib/analysis.js) -------------
// Bruce (Dec 5, 2026): "Are we able to build our own BPM
// detector and then save it to the database?" No library
// record carries a BPM (the LYRX XML has no bpm field) and
// most have no pitch_key, so the waveform's TIME / BPM / KEY
// row showed dashes. The player already decodes each track's
// full audio, so a one-time background pass estimates the
// tempo (onset-flux autocorrelation) and the key (chroma
// profile correlation) from that buffer and saves them onto
// the track record: bpm (with bpmManual for host-typed
// values) and lyrxPitchKey in the library's own 1-12, A=1
// representation, both through sanitiseTrack, so they persist
// to IndexedDB and the server backup and the row just reads
// them back.
//
// WHEN it runs matters: never on the playback critical path.
// The pass is scheduled (requestIdleCallback, setTimeout
// fallback) from buildWarmCache (prefetch: background by
// nature) and from finishLoad (after the load, alongside the
// playback start), and it runs at most ONCE PER DETECTOR
// VERSION per track: the record's autoAnalysed flag and
// analysisVersion stamp are set and persisted when the pass
// completes, whatever it found, and the current detector
// never spends the pass on that track again. A track stamped
// by an OLDER detector (or carrying autoAnalysed with no
// stamp, which is how the first detector's records look)
// gets exactly one re-check under the newer detector, for
// any field still blank: detector v2's minor-key profile
// fills keys v1 structurally could not (Bruce's "Bop To The
// Top": BPM 115 saved, key blank, and v1's flag would have
// locked that blank in forever). It only FILLS blanks: a
// track with a BPM or a pitch key already (imported, detected
// earlier, or typed in by the host) is never re-analyzed for
// that field, and a manual value is never overwritten. The
// one exception is detector v3's mode capture: v2 computed
// each key's mode and the save discarded it, so a v2-stamped
// record can hold a tonic with no mode; that record's
// re-check adopts the mode when the fresh pass hears the
// same tonic (the stored tonic itself is never replaced),
// which is how Hotel California's discarded B minor comes
// back. Dominant confusion is a known error mode, which is
// why the KEY readout is editable.
const analysisInFlight = new Set();
const ANALYSIS_DETECTOR_VERSION = AnalysisLib && AnalysisLib.ANALYSIS_VERSION ? AnalysisLib.ANALYSIS_VERSION : 0;

// The detector version that has passed over this track.
// Records from detector v1 carry autoAnalysed and no stamp.
function trackAnalysisVersion(track) {
    const v = Number(track ? track.analysisVersion : NaN);
    if (isFinite(v) && v > 0) return Math.floor(v);
    return track && track.autoAnalysed ? 1 : 0;
}

function trackHasBpm(track) {
    if (!track) return false;
    const n = Number(track.bpm);
    return isFinite(n) && n > 0;
}

function trackHasKey(track) {
    if (!track) return false;
    const n = Number(track.lyrxPitchKey);
    return isFinite(n) && n >= 1 && n <= 12;
}

// Detector v2 computed each key's mode and the save discarded
// it, so a v2-stamped record can carry a tonic with no mode.
// That record earns exactly one re-check under v3 whose only
// key job is capturing the mode; the capture adopts the mode
// only when the detector's tonic agrees with the stored one
// (the stored tonic is never re-analyzed). Manual keys are
// excluded: the host's typed entry is complete as typed, and
// detection never fills over it.
function trackNeedsKeyModeCapture(track) {
    return !!track && trackHasKey(track) && !track.keyMode && !track.keyManual &&
        trackAnalysisVersion(track) === 2;
}

// Analysis passes held by the playback deferral in
// maybeAnalyseTrack, flushed when the stage clears (the
// pause/stop funnel in pausePlayback, the same point that
// flushes deferred library upserts). Each held run re-checks
// the stage itself, so flushing is always safe: if a new song
// has already started, the run simply holds again.
const deferredAnalysisRuns = new Set();

function flushDeferredAnalysis() {
    if (!deferredAnalysisRuns.size) return;
    const pending = Array.from(deferredAnalysisRuns);
    deferredAnalysisRuns.clear();
    for (const run of pending) run();
}

// Held-pass cap (Dec 8, 2026): a held run pins its track's
// whole decoded buffer (80-97 MB each, measured on the show
// machine) for as long as it waits out the song on stage, and a
// busy stretch can stack several of them up, hundreds of MB
// held by passes that are pure display metadata. At most
// MAX_HELD_ANALYSIS_RUNS passes stay held; a new hold beyond
// the cap drops the OLDEST held pass and releases its
// buffer. The dropped track simply earns a fresh pass the
// next time it loads (its id leaves analysisInFlight here),
// and its already-scheduled re-check fires once, sees the
// dropped flag, and does nothing. The playing track and the
// prefetched next track are never touched: they are not
// analysis runs. Evictions are logged with the track and the
// approximate size released, in the load diagnostics style.
const MAX_HELD_ANALYSIS_RUNS = 2;
function capDeferredAnalysisRuns(justAdded) {
    while (deferredAnalysisRuns.size > MAX_HELD_ANALYSIS_RUNS) {
        let oldest = null;
        for (const r of deferredAnalysisRuns) { if (r !== justAdded) { oldest = r; break; } }
        if (!oldest) break;
        deferredAnalysisRuns.delete(oldest);
        oldest.__analysisDropped = true;
        if (oldest.__analysisTrackId) analysisInFlight.delete(oldest.__analysisTrackId);
        loadLog('track analysis evicted', 'held passes over the cap of ' + MAX_HELD_ANALYSIS_RUNS +
            '; dropped the oldest held pass and released its decoded buffer; track=' +
            (oldest.__analysisLabel || '?') + '; approxMB=' + (oldest.__analysisApproxMB || 0));
    }
}

function maybeAnalyseTrack(track, audioBuffer) {
    if (!AnalysisLib || !track || !audioBuffer) return;
    if (trackHasBpm(track) && trackHasKey(track) && !trackNeedsKeyModeCapture(track)) return;
    // Once per detector version: the current detector's pass
    // is final for this track, even for a field it left
    // blank. An older stamp (or none) earns one re-check.
    if (track.autoAnalysed && trackAnalysisVersion(track) >= ANALYSIS_DETECTOR_VERSION) return;
    if (analysisInFlight.has(track.id)) return;
    analysisInFlight.add(track.id);
    let analysisDeferLogged = false;
    let analysisStarted = false;
    const run = async () => {
        // Dec 8, 2026: a pass dropped by the held-pass cap
        // (capDeferredAnalysisRuns) never runs: its re-check
        // timer may still fire, and this is where it stops.
        if (run.__analysisDropped) return;
        // Playback deferral (Dec 6, 2026): analyse() is one
        // synchronous pass over the whole decoded buffer, and
        // the requestIdleCallback timeout used to force it to
        // run mid-song on a busy machine, on the same main
        // thread as the ScriptProcessor audio callback. While
        // a karaoke song plays, hold the pass: it is flushed
        // the moment the stage clears (pausePlayback), with a
        // one-second re-check as backstop for any clear path
        // that bypasses that funnel; BPM and key are display
        // metadata, never worth a stutter. The id stays in
        // analysisInFlight across the hold, so no duplicate
        // pass is ever scheduled. The backstop timer is
        // unref'd where the platform supports it (Node test
        // harnesses): a held pass is background work and must
        // never keep a process alive on its own.
        if (karaokeSongPlaying()) {
            if (!analysisDeferLogged) {
                analysisDeferLogged = true;
                loadLog('track analysis deferred', 'a song is on stage; track=' +
                    (track.artist ? track.artist + ' - ' : '') + track.title);
            }
            deferredAnalysisRuns.add(run);
            capDeferredAnalysisRuns(run);
            const recheck = setTimeout(() => { run(); }, 1000);
            if (recheck && typeof recheck.unref === 'function') recheck.unref();
            return;
        }
        deferredAnalysisRuns.delete(run);
        // The stage-clear flush and a backstop re-check can
        // both reach this point for the same held pass; the
        // pass itself must still run only once.
        if (analysisStarted) return;
        analysisStarted = true;
        try {
            let result = null;
            try { result = AnalysisLib.analyse(audioBuffer); } catch (e) { result = null; }
            const label = (track.artist ? track.artist + ' - ' : '') + track.title;
            let changed = false;
            if (result && result.bpm && !trackHasBpm(track)) {
                track.bpm = result.bpm.bpm;
                track.bpmManual = false;
                changed = true;
                loadLog('bpm detected', 'bpm=' + result.bpm.bpm.toFixed(2) +
                    '; confidence=' + result.bpm.confidence.toFixed(2) + '; track=' + label);
            }
            let keyMissLogged = false;
            if (result && result.key && !trackHasKey(track) && !track.keyManual) {
                track.lyrxPitchKey = result.key.key;
                track.keyMode = result.key.mode === 'minor' ? 'minor' : 'major';
                track.keyManual = false;
                changed = true;
                loadLog('key detected', 'key=' + (KeyName ? KeyName.keyName(result.key.key, track.keyMode) : result.key.key) +
                    '; confidence=' + result.key.confidence.toFixed(2) + '; track=' + label);
            } else if (!trackHasKey(track)) {
                // A key miss is logged in its own right, with
                // the best correlation the detector saw, even
                // when the BPM landed: v1 left Bop To The Top's
                // blank key unexplained because this line only
                // existed inside the both-missed case below.
                const best = result && typeof result.keyBest === 'number' && isFinite(result.keyBest)
                    ? result.keyBest.toFixed(2) : 'n/a';
                loadLog('key not detected', 'best=' + best + '; track=' + label);
                keyMissLogged = true;
            }
            if (result && result.key && trackNeedsKeyModeCapture(track) &&
                result.key.key === Number(track.lyrxPitchKey)) {
                // The v3 mode capture: the stored tonic stands
                // (detection only ever fills blanks, and this
                // key is not blank), but the mode v2 computed
                // and discarded is adopted when the fresh pass
                // hears the same tonic. When the pass hears a
                // different tonic, or nothing confident, the
                // record keeps its tonic with no mode rather
                // than borrowing a mode that belongs to another
                // key; the v3 stamp below ends the re-check
                // either way.
                track.keyMode = result.key.mode === 'minor' ? 'minor' : 'major';
                changed = true;
                loadLog('key mode detected', 'key=' + (KeyName ? KeyName.keyName(result.key.key, track.keyMode) : result.key.key) +
                    '; confidence=' + result.key.confidence.toFixed(2) + '; track=' + label);
            }
            if (!changed && !keyMissLogged) {
                loadLog('track analysis', 'no confident bpm or key found; track=' + label);
            }
            // The pass has run for this track, whatever it
            // found: stamp it with this detector's version and
            // never spend the analysis on it again (a future
            // detector version earns it one re-check).
            track.autoAnalysed = true;
            track.analysisVersion = ANALYSIS_DETECTOR_VERSION;
            try { await DB.putTrack(sanitiseTrack(track)); } catch (e) {}
            pushTrackToServer(track);
            if (changed) {
                markBackupDirty();
                // If this track is on stage, its row values
                // just changed under the waveform.
                if (state.current && state.current.trackId === track.id) {
                    waveformDrawnSig = '';
                    drawWaveform();
                }
            }
        } catch (e) {
            // Detection is best-effort: a failure must never
            // disturb playback or the library.
        } finally {
            analysisInFlight.delete(track.id);
        }
    };
    // Dec 8, 2026: the held-pass cap's bookkeeping (see
    // capDeferredAnalysisRuns): which track this pass belongs
    // to, its log label, and the decoded size it pins while
    // held (samples x channels x 4 bytes per float).
    run.__analysisTrackId = track.id;
    run.__analysisLabel = (track.artist ? track.artist + ' - ' : '') + track.title;
    run.__analysisApproxMB = Math.round(((audioBuffer.length || 0) * (audioBuffer.numberOfChannels || 1) * 4) / 1048576);
    if (typeof requestIdleCallback === 'function') {
        try { requestIdleCallback(() => { run(); }, { timeout: 5000 }); return; } catch (e) {}
    }
    setTimeout(() => { run(); }, 0);
}

// The host's own BPM for a track (the TIME / BPM / KEY row
// edit): saved as a manual value, which detection never
// replaces. Returns false for an unusable value.
async function setManualBpm(trackId, value) {
    const track = state.libraryById ? state.libraryById.get(trackId) : null;
    const n = Number(value);
    if (!track || !isFinite(n) || n < 20 || n > 400) return false;
    track.bpm = Math.round(n * 100) / 100;
    track.bpmManual = true;
    try { await DB.putTrack(sanitiseTrack(track)); } catch (e) {}
    pushTrackToServer(track);
    markBackupDirty();
    loadLog('bpm set manually', 'bpm=' + track.bpm.toFixed(2) + '; track=' +
        (track.artist ? track.artist + ' - ' : '') + track.title);
    if (state.current && state.current.trackId === track.id) {
        waveformDrawnSig = '';
        drawWaveform();
    }
    return true;
}

// The host's own key for a track (same row edit): a note
// name ('Bb', 'F#', 'Bm') or a number 1-12, saved into the
// same lyrxPitchKey field the import uses, with the mode the
// host typed riding alongside it in keyMode: 'Bm' stores
// tonic 3 + minor and the row renders 'Bm' again (before the
// mode field existed, the save kept only the tonic and the
// row reverted to 'B'). A bare name or number states no
// mode, so any stored mode is cleared: the typed name is
// the whole entry. The value is marked keyManual: detection
// only fills blanks, and the re-import merge treats a marked
// key as the host's own, so neither ever replaces it.
async function setManualKey(trackId, input) {
    const track = state.libraryById ? state.libraryById.get(trackId) : null;
    const parsed = (KeyName && KeyName.parseKeyInputWithMode) ? KeyName.parseKeyInputWithMode(input) : null;
    if (!track || !parsed) return false;
    track.lyrxPitchKey = parsed.value;
    if (parsed.mode) track.keyMode = parsed.mode;
    else delete track.keyMode;
    track.keyManual = true;
    try { await DB.putTrack(sanitiseTrack(track)); } catch (e) {}
    pushTrackToServer(track);
    markBackupDirty();
    loadLog('key set manually', 'key=' + (KeyName ? KeyName.keyName(parsed.value, parsed.mode) : parsed.value) + '; track=' +
        (track.artist ? track.artist + ' - ' : '') + track.title);
    if (state.current && state.current.trackId === track.id) {
        waveformDrawnSig = '';
        drawWaveform();
    }
    return true;
}

// Re-resolve the loaded track's audio end from its record
// after an END edit (set or clear): the onset machinery reads
// the current holder's audioEndSec / audioTailSec, so the
// edit must land there too, not just on the record, or the
// playing track would keep transitioning at the old point.
// noteAudioEnd re-applies the record's value (manual, stored,
// or a fresh detection of the buffer already decoded), and a
// skip logged against the old point does not hold the new
// one off.
function applyAudioEndToCurrent(track) {
    const c = state.current;
    if (!c || !track || c.trackId !== track.id) return;
    delete c.audioEndSec;
    delete c.audioTailSec;
    if (c.audioBuffer) noteAudioEnd(c, (c.artist ? c.artist + ' - ' : '') + c.title);
    c.audioEndSkipLogged = false;
    waveformDrawnSig = '';
    drawWaveform();
}

// Re-resolve the loaded track's audio start from its record
// after a START edit (set or clear): playback and the
// waveform marker read the current holder's audioStartSec,
// so the edit must land there too, not just on the record,
// or the staged track would keep starting from the old
// point. noteAudioStart re-applies the record's value
// (manual, stored, or a fresh detection of the buffer
// already decoded). A track still cued at its old start
// point (not playing, position standing on it) is re-stood
// at the new one; a track paused or playing mid-song keeps
// its position, and the new point governs its next start.
function applyAudioStartToCurrent(track) {
    const c = state.current;
    if (!c || !track || c.trackId !== track.id) return;
    const cuedAtStart = !state.playing &&
        Math.abs(state.position - trackStartPosition(c)) < 0.0015;
    delete c.audioStartSec;
    delete c.audioHeadSec;
    if (c.audioBuffer) noteAudioStart(c, (c.artist ? c.artist + ' - ' : '') + c.title);
    if (cuedAtStart) state.position = trackStartPosition(c);
    waveformDrawnSig = '';
    drawWaveform();
}

// The host's own audio end for a track (the END readout):
// where the detector got it wrong, saved as audioEndMs and
// marked audioEndManual so detection (and the stored value)
// never replaces it. The input is either a typed 'm:ss' /
// plain-seconds string (the programmatic path) or a NUMBER
// of seconds from the END readout's click-and-drag control
// (wireEndDrag), already clamped to the track by the drag
// math. An EMPTY input clears instead: the stored value and
// the mark come off the record, and the track returns to
// stored / detected behavior (the live holder re-detects from
// its decoded buffer on the spot). A value past the track's
// known duration is refused, as is text the time parser
// cannot read; both return false, which the caller surfaces
// on the status line and in Load Diagnostics.
async function setManualAudioEnd(trackId, input) {
    const track = state.libraryById ? state.libraryById.get(trackId) : null;
    if (!track) return false;
    const label = (track.artist ? track.artist + ' - ' : '') + track.title;
    const raw = (input === null || input === undefined) ? '' : String(input).trim();
    if (raw === '' && typeof input !== 'number') {
        if (track.audioEndMs === undefined && !track.audioEndManual) return true;
        delete track.audioEndMs;
        delete track.audioEndManual;
        try { await DB.putTrack(sanitiseTrack(track)); } catch (e) {}
        pushTrackToServer(track);
        markBackupDirty();
        loadLog('audio end cleared', 'the stored audio end was removed; detection decides again; track=' + label);
        applyAudioEndToCurrent(track);
        return true;
    }
    const sec = (typeof input === 'number')
        ? ((isFinite(input) && input > 0) ? input : null)
        : ((Waveform && Waveform.parseTimeInput) ? Waveform.parseTimeInput(raw) : null);
    if (sec === null) return false;
    let duration = 0;
    if (state.current && state.current.trackId === trackId) duration = knownTrackDuration();
    if (!(duration > 0)) {
        const dms = Number(track.durationMs);
        if (isFinite(dms) && dms > 0) duration = dms / 1000;
    }
    if (duration > 0 && sec > duration) return false;
    track.audioEndMs = Math.round(sec * 1000);
    track.audioEndManual = true;
    try { await DB.putTrack(sanitiseTrack(track)); } catch (e) {}
    pushTrackToServer(track);
    markBackupDirty();
    loadLog('audio end set manually', 'audioEnd=' + sec.toFixed(2) + 's; track=' + label);
    applyAudioEndToCurrent(track);
    return true;
}

// Clear the host's manual audio end (the END drag's
// double-click reset): the stored value and the manual mark
// come off the record and detection decides again. The clear
// branch of setManualAudioEnd does the work and logs
// 'audio end cleared'.
async function clearManualAudioEnd(trackId) {
    return setManualAudioEnd(trackId, '');
}

// The host's own audio start for a track (the START
// readout): where the detector got it wrong (a quiet vocal
// pickup under the -50 dBFS threshold scans as silence, so
// the singing can begin before the detected start), saved
// as audioStartMs and marked audioStartManual so detection
// (and the stored detection) never replaces it: the head's
// mirror of setManualAudioEnd. The input is either a typed
// 'm:ss' / plain-seconds string (the programmatic path) or
// a NUMBER of seconds from the START readout's
// click-and-drag control (wireStartDrag), already clamped
// to the track by the drag math. An EMPTY input clears
// instead: the stored value and the mark come off the
// record, and the track returns to stored / detected
// behavior (the live holder re-detects from its decoded
// buffer on the spot). Unlike the end, ZERO is a real start
// here (the music begins with the file), so a numeric 0 and
// a typed zero both set, where the end's parser refuses 0.
// A value past the track's known duration is refused, as
// is text the time parser cannot read; both return false,
// which the caller surfaces.
async function setManualAudioStart(trackId, input) {
    const track = state.libraryById ? state.libraryById.get(trackId) : null;
    if (!track) return false;
    const label = (track.artist ? track.artist + ' - ' : '') + track.title;
    const raw = (input === null || input === undefined) ? '' : String(input).trim();
    if (raw === '' && typeof input !== 'number') {
        if (track.audioStartMs === undefined && !track.audioStartManual) return true;
        delete track.audioStartMs;
        delete track.audioStartManual;
        try { await DB.putTrack(sanitiseTrack(track)); } catch (e) {}
        pushTrackToServer(track);
        markBackupDirty();
        loadLog('audio start cleared', 'the stored audio start was removed; detection decides again; track=' + label);
        applyAudioStartToCurrent(track);
        return true;
    }
    const sec = (typeof input === 'number')
        ? ((isFinite(input) && input >= 0) ? input : null)
        : (/^0+(?:\.0+)?$/.test(raw) || /^0:00(?:\.0+)?$/.test(raw) ? 0
            : ((Waveform && Waveform.parseTimeInput) ? Waveform.parseTimeInput(raw) : null));
    if (sec === null) return false;
    let duration = 0;
    if (state.current && state.current.trackId === trackId) duration = knownTrackDuration();
    if (!(duration > 0)) {
        const dms = Number(track.durationMs);
        if (isFinite(dms) && dms > 0) duration = dms / 1000;
    }
    if (duration > 0 && sec > duration) return false;
    track.audioStartMs = Math.round(sec * 1000);
    track.audioStartManual = true;
    try { await DB.putTrack(sanitiseTrack(track)); } catch (e) {}
    pushTrackToServer(track);
    markBackupDirty();
    loadLog('audio start set manually', 'audioStart=' + sec.toFixed(2) + 's; track=' + label);
    applyAudioStartToCurrent(track);
    return true;
}

// Clear the host's manual audio start (the START drag's
// double-click reset): the stored value and the manual mark
// come off the record and detection decides again. The clear
// branch of setManualAudioStart does the work and logs
// 'audio start cleared'.
async function clearManualAudioStart(trackId) {
    return setManualAudioStart(trackId, '');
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
    trackEnding = false; // v3.9.26: a new track re-arms the end guard
    stageStopped = false; // v3.9.52: a fresh track is cued, never stopped
    silenceSinceMs = 0; // v3.9.53: a new track resets all silence state
    silenceAudioHeard = false;
    silenceCurrentTrack = current;
    state.position = 0;
    state.playing = false;
    state.duration = current.audioBuffer
        ? current.audioBuffer.duration
        : (current.kind === 'video' ? (videoEl.duration || 0) : 0);
    // v3.9.44: a decoded track knows its own length even when
    // the XML did not. Record it (server backup + IndexedDB)
    // so the dashboard Time column fills in.
    if (current.audioBuffer) recordKnownDuration(current.trackId, current.audioBuffer.duration);
    // Trailing-silence onset: a prefetched track arrives with
    // its audio end already computed by buildWarmCache (copied
    // onto current in loadTrack); this computes it for a track
    // that was decoded on the load path itself. No-op when the
    // fields are already set or the buffer cannot be scanned.
    if (current.audioBuffer) noteAudioEnd(current,
        (current.artist ? current.artist + ' - ' : '') + current.title);
    // Music-start marker: the same treatment at the head
    // (prefetch-computed, stored, or freshly detected), then
    // the lyric cross-check on it. The marker is what stall
    // classification reads: a stall before it is a header
    // stall, not a stutter candidate.
    if (current.audioBuffer) noteAudioStart(current,
        (current.artist ? current.artist + ' - ' : '') + current.title);
    checkAudioStartLyrics(current);
    // The playback start point (Dec 14, 2026): the track
    // stands 2 s before the marker above, so every first
    // start begins there (see trackStartPosition).
    state.position = trackStartPosition(current);
    logPlaybackStartPoint(current);
    decoder.reset();
    lastCdgPacket = 0;
    decoder.render(cdgCtx);
    // Playback memory residency (Dec 6, 2026): the load fully
    // decoded this track's audio into an in-memory AudioBuffer
    // before this point, and that buffer is what every start,
    // seek and resume plays from for the life of the track:
    // nothing is streamed, re-read or re-decoded while a song
    // plays. The line states the residency (and its size) in
    // the log so a future stutter report can rule the file
    // path in or out at a glance.
    if (current.audioBuffer) {
        const approxMB = (current.audioBuffer.length || 0) * (current.audioBuffer.numberOfChannels || 0) * 4 / 1048576;
        loadLog('playback memory resident',
            'decoded buffer held in memory for the life of the track; duration=' +
            current.audioBuffer.duration.toFixed(2) + 's; channels=' + (current.audioBuffer.numberOfChannels || 0) +
            '; sampleRate=' + current.audioBuffer.sampleRate + '; approxMB=' + approxMB.toFixed(1));
    }
    loadLog('first frame rendered', 'the stage painted its first frame for this track');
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
    // v3.9.52: the preview's current-singer line also names the
    // Album, so the host can see which version is playing. This
    // line lives in the PLAYER window (under the preview); the
    // singer screen itself does not show it.
    $('nowLine').appendChild(document.createTextNode(
        (current.artist ? current.artist + ' - ' : '') + current.title +
        (current.album ? ' (' + current.album + ')' : '')));
    // Dec 5, 2026: the small line under the now line belongs to
    // the filler display. A karaoke track clears it; a local
    // filler file labels it (its file name is the now line
    // above, rendered by this same block, so the pair reads
    // song-over-source like the Spotify filler's does).
    setNowSubLine(String(current.item && current.item.queueId || '').indexOf('filler-') === 0
        ? 'Filler music' : '');
    // v3.9.56: there are no Next up lines under the preview any
    // more (Bruce, Dec 5 2026: the queue panel is right beside
    // the preview, so the "Next up:" line and the queued-songs
    // strip that used to render here are gone entirely). The
    // current-singer line above is the only line under the
    // preview; who is next lives in the queue panel and in the
    // singer display's ticker, both untouched.
    prepareWaveform(current);
    updateProgress();
    updateSyncUI();
    // The Track volume bar follows the loaded track, and the
    // gain re-applies so a trim difference between the last
    // track and this one is in force before the first frame
    // sounds (the holder was seeded at load; this lands it on
    // an already-running context).
    updateTrackVolumeUI();
    applyGain();
    updateLyricsDisplay();
    updatePlayButton();
    broadcastSong();
    broadcastState();
    broadcastQueue();
    if (autoplay) {
        if (current.audioBuffer) {
            startAt(state.position);
        } else if (current.kind === 'video') {
            videoEl.muted = false;
            videoEl.currentTime = 0;
            videoEl.play().catch(() => {});
            state.playing = true;
            state.duration = videoEl.duration || 0;
            updatePlayButton();
        }
    }
    loadLog(autoplay ? 'playback start' : 'track loaded',
        (current.singer ? current.singer + ' - ' : '') +
        (current.artist ? current.artist + ' - ' : '') + current.title);
    // v3.9.56: with this track on stage, start pre-reading the
    // next one in the background (see maybePrefetchNext).
    maybePrefetchNext();
    // Tempo + key detection for this track, scheduled off the
    // playback path (see maybeAnalyseTrack): a no-op for a
    // track that already carries both values or was analysed
    // before, and for a prefetched track the prefetch already
    // scheduled it.
    if (current.audioBuffer && current.trackId) {
        const libTrack = state.libraryById ? state.libraryById.get(current.trackId) : null;
        if (libTrack) maybeAnalyseTrack(libTrack, current.audioBuffer);
    }
    return true;
}

// Release one track object's blob URLs (revoke + untrack).
// The heap audit behind the stall retune (Dec 7, 2026) found
// the player's one clear per-load retention: a load that
// FAILED after building its blob URLs (a decode error), or
// was SUPERSEDED at the generation check, never reached
// finishLoad, so its URLs, and the Blob byte copies behind
// them (the inflated mp3 + cdg bytes, several MB per zip
// track), stayed registered in state.blobUrls until the next
// successful load happened to revoke them. A run of failed
// or superseded loads accumulated them. The failed and
// superseded exits now release the load's own URLs at once.
// (The audit's other findings: state.current is replaced
// wholesale at finishLoad and its pipeline node is
// disconnected in stopNode; warmCache is a single slot,
// consumed or replaced, never a list; the filler deck and
// its pre-load are single slots the same way; inflightLoads
// deletes in its finally; the handle caches hold handles,
// not bytes; the CDG decoder is one fixed-size buffer set
// reused for every track. No per-track accumulation was
// found in those paths.)
function releaseTrackBlobUrls(holder) {
    if (!holder) return;
    const urls = [holder.audioUrl, holder.cdgUrl, holder.videoUrl].filter(Boolean);
    if (!urls.length) return;
    for (const url of urls) {
        try { URL.revokeObjectURL(url); } catch (e) {}
    }
    state.blobUrls = state.blobUrls.filter(u => urls.indexOf(u) === -1);
    holder.audioUrl = null;
    holder.cdgUrl = null;
    holder.videoUrl = null;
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
    const at = window.Lrc.lineAt(c.lyrics, graphicsPositionSeconds(currentPosition()));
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

// --- auto-mark sung at 90% (v3.9.38; basis changed Dec 6, 2026) -----------
// A song that plays 90% through counts as sung, even when the
// host stops or skips it before the natural end, so the
// dashboard stops offering its Sung button and the singer's
// history records it. The 90% is measured against the
// track's effective AUDIO END (the audible length), not the
// full file duration: some songs have long repetitive
// outros (the "na na na" repeats) and the singer is done
// well before the file ends, so the host stops those tracks
// early, and a mark measured against the file length (which
// also counts any silent tail) could sit past the point
// where the singing actually finished (Bruce, Dec 6, 2026).
// The audio end is the same value the silence-onset
// machinery consumes for the loaded track (holder
// .audioEndSec, resolved by noteAudioEnd: a manual END
// value on the record first, then a stored detection, then
// the value computed for this buffer). When no audio end
// has been resolved (never detected, detection not run yet,
// or a kind with no audio end concept, like video played
// through its own audio), the rule falls back to the track's
// known duration exactly as before: decoded audio
// (CDG/audio/video-with-audio) uses the audio buffer, video
// played through its own audio uses the video element, and
// a track whose length is unknown either way (live audio,
// metadata not loaded yet) is never marked on a guess. Runs
// once per track (autoSung on the current track object,
// which finishLoad replaces per track). The song keeps
// playing to the end: markSung only moves it from the queue
// to the sung list and advances nowPlaying, and onTrackEnded
// then finds it already sung and loads the next singer (see
// the res===null fallback there). The mark reaches the server
// on the next 2 s poll, and at once via pollNow, so the
// dashboard reflects it without a manual click; the session
// save keeps it across a player reload.
const AUTO_SUNG_FRACTION = 0.9;

// The track's known duration in seconds, 0 when unknown.
function knownTrackDuration() {
    const c = state.current;
    if (!c) return 0;
    if (c.audioBuffer && isFinite(c.audioBuffer.duration) && c.audioBuffer.duration > 0) return c.audioBuffer.duration;
    if (c.kind === 'video' && isFinite(videoEl.duration) && videoEl.duration > 0) return videoEl.duration;
    if (isFinite(state.duration) && state.duration > 0) return state.duration;
    return 0;
}

// The length the 90% auto-mark measures against, in
// seconds: the loaded track's effective audio end when one
// has been resolved onto the holder (see the note above),
// otherwise the known duration it is given. A resolved end
// that overruns the duration is stale (the file under the
// record changed; noteAudioEnd treats an overrunning
// stored value the same way for the onset), so clamp it
// to the duration: the mark must never land past the end
// of the file. The caller has already established the
// duration is known (an end only ever resolves for a
// track whose buffer gave a duration too), so the result
// is always a real length, never a guess.
function autoMarkBasisSeconds(duration) {
    const c = state.current;
    const end = (c && typeof c.audioEndSec === 'number' && isFinite(c.audioEndSec) && c.audioEndSec > 0)
        ? c.audioEndSec : 0;
    if (end > 0) return Math.min(end, duration);
    return duration;
}

// The live playback position in seconds, from the clock that
// actually advances for this track kind. Video played through
// its own audio has no pipeline position (state.position only
// moves on seek/pause), so read the element's own clock.
function trackPositionSeconds() {
    const c = state.current;
    if (!c) return 0;
    if (!c.audioBuffer && c.kind === 'video' && isFinite(videoEl.currentTime)) return videoEl.currentTime || 0;
    return currentPosition();
}

function autoMarkSungAt90() {
    const c = state.current;
    if (!c || !state.playing || isFillerCurrent()) return;
    if (!c.item || !c.item.queueId || c.autoSung) return;
    const duration = knownTrackDuration();
    if (!duration) return;
    const basis = autoMarkBasisSeconds(duration);
    if (trackPositionSeconds() < basis * AUTO_SUNG_FRACTION) return;
    c.autoSung = true;
    const res = state.queue.markSung(c.item.queueId);
    if (!res) return; // already sung (the dashboard beat us to it)
    // The performance counts (Bruce, Dec 5, 2026): report it,
    // so a later replay of this same queue item adds to the
    // singer's history count instead of only ever counting the
    // attach. Once per stage occupancy: perfCounted lives on
    // the track object, which a fresh load replaces, and the
    // track-end path below defers to this emit (its markSung
    // finds the item already sung). A play that is stopped and
    // restarted before 90% emits nothing here or anywhere: it
    // is the same performance, and only its finish counts.
    if (!c.perfCounted) {
        c.perfCounted = true;
        // Guarded: the diagnostics/test harnesses that drive
        // this function in isolation do not all provide the
        // history sender; in the player it is always defined.
        if (typeof sendHistoryEvent === 'function') sendHistoryEvent('performed', c.item, null);
    }
    saveQueueSession();
    refreshQueue();
    // Push the mark to the server at once instead of waiting
    // for the next 2 s poll, so the dashboard drops the Sung
    // button within a round-trip.
    if (state.link && typeof state.link.pollNow === 'function') {
        try { state.link.pollNow(); } catch (e) {}
    }
}

function tick() {
    const c = state.current;
    if (c) {
        const pos = currentPosition();
        // Playback stall watch: sample the consumed position
        // against the wall clock (see samplePlaybackStall).
        // Called on every tick, playing or not, so a pause
        // disarms the watch instead of reading as a stall when
        // playback resumes.
        samplePlaybackStall();
        // v3.9.121: while a track plays, re-sample the output
        // latency term about twice a second (see startAt), so
        // a latency that settles after the start, or an output
        // path that changes mid-session, is folded into the
        // sync within a second instead of staying frozen. If
        // the term moves, the graphics clock moves with it and
        // the CDG branch below repaints through the same path
        // a mid-song slider change already uses.
        if (state.playing && audioCtx && audioCtx.currentTime - lastLatencyRefreshCtxTime >= 0.5) {
            lastLatencyRefreshCtxTime = audioCtx.currentTime;
            refreshKaraokeDeviceLatency();
        }
        if (state.playing) {
            if (c.kind === 'cdg' && c.cdgData) {
                const target = Math.floor(graphicsPositionSeconds(pos) * decoder.packetsPerSecond);
                if (target < lastCdgPacket) {
                    // The sync offset increased mid-song: the
                    // graphics clock moved backwards, so repaint
                    // from the start up to the new target.
                    decoder.reset();
                    decoder.processRange(c.cdgData, 0, target);
                    lastCdgPacket = target;
                    decoder.render(cdgCtx);
                } else if (target > lastCdgPacket) {
                    decoder.processRange(c.cdgData, lastCdgPacket, target);
                    lastCdgPacket = target;
                    decoder.render(cdgCtx);
                }
            }
            if (c.kind === 'video' && c.audioBuffer) {
                if (videoEl.paused) videoEl.play().catch(() => {});
                const gPos = graphicsPositionSeconds(pos);
                if (Math.abs(videoEl.currentTime - gPos) > 0.3) videoEl.currentTime = gPos;
            }
            if (c.kind === 'audio' && c.lyrics) updateLyricsDisplay();
            // v3.9.38: auto-mark sung at 90% (see
            // autoMarkSungAt90): a song that played 90% through
            // counts as sung even when it is stopped or skipped
            // before the natural end.
            autoMarkSungAt90();
            if (c.audioBuffer && pos >= c.audioBuffer.duration - 0.15) {
                onTrackEnded();
            } else if (!c.audioBuffer && c.kind === 'video' && videoEl.duration && videoEl.currentTime >= videoEl.duration - 0.15) {
                onTrackEnded();
            }
        }
        // v3.9.29: silence / dead-air cutover, while the tab is
        // visible. The interval started in init() covers a hidden
        // tab, where this loop is paused; see checkSilenceCutover.
        checkSilenceCutover();
        // Trailing-silence onset transition (lib/audioend.js):
        // the precomputed audio end, same visible/hidden split.
        checkAudioEndOnset();
        // Filler pre-load staging window (Dec 5, 2026), same
        // cadence.
        checkFillerPreload();
        if (!state.seeking) drawWaveform();
    } else {
        // Nothing loaded (idle, or between tracks): the
        // waveform shows its neutral empty state, never the
        // previous track's peaks.
        drawWaveform();
    }
    requestAnimationFrame(tick);
}

async function onTrackEnded() {
    if (!state.current || trackEnding) return;
    trackEnding = true;
    const finished = state.current;
    stopPlayback();
    // A filler track ended: it was never in the queue, so it must
    // not reach markSung.
    if (finished.item && String(finished.item.queueId || '').indexOf('filler-') === 0) {
        state.current = null;
        $('nowLine').textContent = 'Nothing playing';
        setNowSubLine('');
        $('lyricsBox').style.display = 'none';
        // v3.9.39: tell the singer display the track is over. The
        // queue message below already carries idle:true, but the
        // state message is what clears the CDG canvas; without it
        // the preview keeps the last lyrics frame up.
        broadcastState();
        broadcastQueue();
        // Auto music (v3.9.12): the filler keeps filling the gap
        // until the host starts the next singer, even when singers
        // are waiting. Without auto music, a waiting singer takes
        // the stage when the filler track ends, as before; the
        // filler does not start another track on its own.
        // v3.9.56: the gate is Auto start plus (mode on OR filler
        // configured): with the mode off but a source configured,
        // the mode is armed and the filler restarts anyway, so
        // Auto start alone keeps the gap filled.
        if (autoMusicOn() && (state.filler || fillerConfigured())) {
            fillerStartSource = 'auto-start (filler track ended)';
            // v3.9.57: a manual Stop filler earlier in this same
            // gap holds. A filler track ending is the same idle
            // moment continuing, not a new one, so auto-start
            // does not restart what the host just stopped. The
            // latch clears when a karaoke track ends (the karaoke
            // branch below) or when the tab reloads.
            if (!state.fillerStopLatch) {
                await armFillerMode();
                // v3.9.27: the filler that follows a finished song
                // fades in over CROSSFADE_MS, the song-to-song
                // crossfade, not the plain start fade.
                if (await startFillerTrack(CROSSFADE_MS)) { fillerStartSource = ''; return; }
                // v3.9.53: filler is configured, so a failed restart
                // gets one retry and then dead air with the reason in
                // the filler status; Auto start must never hand the
                // stage to a waiting singer. The fall-through to the
                // waiting singer below survives only when no filler
                // is configured at all (v3.9.26).
                if (fillerConfigured()) {
                    fillerLog('start retry', 'reason=the restart failed once; source=auto-start (filler track ended); filler=' + fillerKindForLog());
                    if (await startFillerTrack(CROSSFADE_MS)) { fillerStartSource = ''; return; }
                    fillerLog('start skipped', 'reason=retry failed, leaving dead air rather than starting the waiting singer; source=auto-start (filler track ended); filler=' + fillerKindForLog());
                    fillerStartSource = '';
                    return;
                }
            } else {
                fillerLog('start skipped', 'reason=stop latch (the host stopped the filler in this gap); source=auto-start (filler track ended); filler=' + fillerKindForLog());
            }
            fillerStartSource = '';
        } else {
            fillerLog('start skipped', 'reason=' + (!autoMusicOn() ? 'auto music (Auto start) is off' : 'filler is not configured and the mode is off') + '; source=auto-start (filler track ended); filler=' + fillerKindForLog());
        }
        const waiting = state.queue.state.queue.some(x => !x.paused);
        if (waiting) {
            // v3.9.101 (Bruce, Dec 10, 2026, live): a karaoke
            // track NEVER starts without the host pressing
            // Play, anywhere. The filler ending cues the
            // waiting singer PAUSED; the stage is set and
            // nothing sounds until Play.
            await loadNowPlaying(false, CROSSFADE_MS);
            return;
        }
        return;
    }
    if (finished.item && finished.item.queueId) {
        const res = state.queue.markSung(finished.item.queueId);
        // The performance counts (Bruce, Dec 5, 2026): the
        // track reached its end on stage, so report it, once
        // for this stage occupancy. When markSung finds the
        // item already sung (res === null), the 90% auto-mark
        // got there first during this same play and already
        // reported the performance (perfCounted is on the track
        // object both paths share), or the host marked it sung
        // from the dashboard before it ever reached the
        // player's sung bar, which reports nothing. A load that
        // fails, a seek, and a stopped-and-restarted play never
        // reach this line for the unfinished attempt, so none
        // of them can inflate the count.
        if (res && !finished.perfCounted) {
            finished.perfCounted = true;
            // Guarded for the same reason as the 90% auto-mark:
            // isolated harnesses may not provide the sender.
            if (typeof sendHistoryEvent === 'function') sendHistoryEvent('performed', finished.item, null);
        }
        saveQueueSession();
        refreshQueue();
        // PR 3: when the next row in line is unattached, the
        // show holds on it: no filler starts over it, the queue
        // does not auto-advance past it, and it is not marked
        // sung. The host attaches a track (Play on the row
        // opens the picker) or removes the row.
        {
            const frontItem = state.queue.state.queue.find(q => q.queueId === ((res && res.nowPlaying) || state.queue.state.nowPlaying))
                || state.queue.state.queue.find(q => !q.paused);
            if (typeof isUnattachedItem === 'function' && isUnattachedItem(frontItem)) {
                state.current = null;
                trackEnding = false;
                holdUnattached(frontItem);
                broadcastState();
                broadcastQueue();
                updatePlayBtn();
                return;
            }
        }
        // v3.9.57: a karaoke track ending is the genuine new idle
        // moment, so a manual Stop filler from an earlier gap no
        // longer holds: clear the stop latch before the filler
        // gates below run.
        state.fillerStopLatch = false;
        // v3.9.57: a load the host already started (Play pressed
        // on the next singer during this song's final seconds)
        // owns the stage: do not start the filler over it and do
        // not cue a second load here. The in-flight load
        // finishes and plays on its own.
        if (state.loadingQueueId) {
            // Dec 6, 2026: the load owns the stage when it LANDS,
            // but the gap until then is this track's gap, and a
            // cold drive read can run 6-40 s. When the filler
            // would have started at this track end absent the
            // load (Auto start on, the mode on or a source
            // configured; the latch was just cleared above, as at
            // any karaoke track end), start it for the load
            // window under startFillerTrack's load-window
            // exception, which lifts only the load-in-flight
            // gates for this one start: the load's commit point
            // fades the filler as the cued track takes the stage
            // (see loadTrackLoad). Before this, a cue landing in
            // a song's final seconds blocked the silence onset
            // (a load in flight) and this branch alike, so no
            // filler ever started for that transition and the
            // whole load window was silent (Bruce's v3.9.63 live
            // test, transition 2). state.current clears first,
            // exactly as in the ordinary song-end start below, so
            // every stage gate still sees a free stage. A failed
            // start gets the ordinary branch's one retry; a
            // second failure leaves the window silent, as before,
            // rather than advancing the queue over a configured
            // filler.
            if (autoMusicOn() && (state.filler || fillerConfigured())) {
                fillerStartSource = 'auto-start (song ended, cue load in flight)';
                await armFillerMode();
                state.current = null;
                let started = await startFillerTrack(CROSSFADE_MS, true);
                if (!started && fillerConfigured()) {
                    fillerLog('start retry', 'reason=the load-window start failed once; source=auto-start (song ended, cue load in flight); filler=' + fillerKindForLog());
                    started = await startFillerTrack(CROSSFADE_MS, true);
                    if (!started) {
                        fillerLog('start skipped', 'reason=retry failed, leaving the load window silent rather than advancing the queue while filler is configured; source=auto-start (song ended, cue load in flight); filler=' + fillerKindForLog());
                    }
                }
                fillerStartSource = '';
                trackEnding = false;
                broadcastQueue();
                updatePlayButton();
                return;
            }
            state.current = null;
            trackEnding = false;
            broadcastQueue();
            updatePlayButton();
            return;
        }
        // Auto music (v3.9.12): when it is on and filler mode is
        // on, the filler fills the gap after every song, even when
        // singers are waiting. The next singer starts when the
        // host starts it. When auto music is off, or filler mode
        // is off, the next singer is CUED at once (v3.9.101:
        // loaded paused, never auto-started). v3.9.53: when filler is CONFIGURED (Spotify
        // linked, or a filler folder stored) a failed start no
        // longer hands the stage to the next singer; only when no
        // filler is configured at all does the next singer take
        // the stage instead of dead air.
        // v3.9.46: remember that the filler was wanted but could
        // not start, so the idle state below can say why instead
        // of a bare "Nothing playing" when no singer follows.
        // startFillerTrack already put the reason in the filler
        // status (and the dashboard shows it); the main line is
        // what the host is looking at when the room goes quiet.
        let fillerFailedAtSongEnd = false;
        // v3.9.53: when filler is configured, a failed start
        // blocks the queue advance below entirely (see
        // fillerConfigured): Auto start's only job is the filler,
        // so the next karaoke track never autoplays. The advance
        // survives only when no filler is configured at all.
        let fillerBlocksAdvance = false;
        // v3.9.56: the gate is Auto start plus (mode on OR filler
        // configured). Mode on alone keeps the old attempt (it
        // fails harmlessly when nothing is configured); mode off
        // with a configured source arms the mode and starts the
        // filler, so Auto start no longer needs a first manual
        // Start Filler push before it does anything.
        if (autoMusicOn() && (state.filler || fillerConfigured())) {
            fillerStartSource = 'auto-start (song ended)';
            await armFillerMode();
            state.current = null;
            // The second audio path (Dec 5, 2026): when the
            // silence onset already fired the filler and it is
            // still sounding (this is its deferred end at the
            // audio end, or the natural end arriving during the
            // overlap), the gap is already filled: do not start
            // the filler again, do not advance the queue, and
            // do not touch the filler's path. If the host
            // stopped the filler during the overlap it is no
            // longer live, and the ordinary start below runs
            // instead (the latch was already cleared above, as
            // at any karaoke track end).
            if (finished.onsetFillerLive && (state.spotifyFillerPlaying || state.fillerDeck)) {
                fillerLog('start skipped', 'reason=the filler started at the silence onset is already playing on its own path; source=' + fillerSourceForLog() + '; filler=' + fillerPlayingKindForLog());
                broadcastQueue();
                return;
            }
            // v3.9.27: the filler that follows a finished song
            // fades in over CROSSFADE_MS, the song-to-song
            // crossfade, not the plain start fade.
            let started = await startFillerTrack(CROSSFADE_MS);
            if (!started && fillerConfigured()) {
                // One retry: a transient start failure (a Spotify
                // device not ready yet, a folder restore racing
                // the song end) must not cost the gap its filler.
                fillerLog('start retry', 'reason=the first start attempt failed at song end; source=auto-start (song ended); filler=' + fillerKindForLog());
                started = await startFillerTrack(CROSSFADE_MS);
                if (!started) {
                    fillerLog('start skipped', 'reason=retry failed, leaving dead air rather than advancing the queue while filler is configured; source=auto-start (song ended); filler=' + fillerKindForLog());
                }
            }
            fillerStartSource = '';
            if (started) {
                broadcastQueue();
                return;
            }
            fillerFailedAtSongEnd = true;
            fillerBlocksAdvance = fillerConfigured();
        } else {
            fillerLog('start skipped', 'reason=' + (!autoMusicOn() ? 'auto music (Auto start) is off' : 'filler is not configured and the mode is off') + '; source=auto-start (song ended); filler=' + fillerKindForLog());
        }
        // v3.9.38: res is null when the song was already marked
        // sung at 90% (or by the dashboard while it played):
        // markSung already advanced nowPlaying to the next
        // singer then, so load that one instead of idling. A
        // next singer paused since the 90% mark is skipped, the
        // same way markSung picks a playable song.
        const nextId = (res && res.nowPlaying) || state.queue.state.nowPlaying;
        if (nextId && !fillerBlocksAdvance) {
            const next = state.queue.state.queue.find(q => q.queueId === nextId && !q.paused)
                || state.queue.state.queue.find(q => !q.paused);
            if (next) {
                // loadTrack returns false when the next item cannot
                // be loaded (file missing, corrupt zip): fall through
                // to the idle state instead of leaving the finished
                // track as the stale current track. v3.9.27: the
                // next song fades in over CROSSFADE_MS.
                // v3.9.101 (Bruce, Dec 10, 2026, live on
                // turnitupent.us): this advance used to autoplay
                // the next singer whenever the filler branch did
                // not take the gap, including with Auto start OFF.
                // A karaoke track never starts without the host
                // pressing Play: the advance now loads the next
                // singer CUED AND PAUSED (autoplay false), stage
                // set, nothing sounding until Play.
                const ok = await loadTrack(next, false, 0, CROSSFADE_MS);
                if (ok) return;
            }
        }
        state.current = null;
        // v3.9.46: when the filler was wanted at song end but
        // could not start and no singer follows, the room is in
        // dead air: say why on the main line (the filler status
        // holds the reason) instead of a bare "Nothing playing",
        // so the host can fix it (reconnect the folder, link
        // Spotify) instead of wondering why the filler is silent.
        // A following singer replaces this line when it loads.
        $('nowLine').textContent = (fillerFailedAtSongEnd && state.fillerStatus)
            ? state.fillerStatus : 'Nothing playing';
        $('lyricsBox').style.display = 'none';
        broadcastState();
        broadcastQueue();
        // No automatic filler when auto music is off: the host
        // starts it by hand.
    } else {
        state.current = null;
        $('nowLine').textContent = 'Nothing playing';
        $('lyricsBox').style.display = 'none';
        // v3.9.39: tell the singer display the track is over, so
        // the preview clears the CDG canvas back to the background
        // instead of keeping the last lyrics frame up.
        broadcastState();
        broadcastQueue();
    }
}

// --- queue UI ---------------------------------------------------------------
// When this tab last wrote its session copy of the queue
// (stamped by saveQueueSession, read back by
// restoreQueueSession). adoptServerQueueState compares it
// against the shared server queue file's last-seen time to
// tell whether the file moved after this copy was written.
let queueSessionSavedAt = 0;
function saveQueueSession() {
    try {
        const data = state.queue.serialize();
        data.savedAt = Date.now();
        sessionStorage.setItem(SESSION_QUEUE_KEY, JSON.stringify(data));
    } catch (e) {}
}

function restoreQueueSession() {
    try {
        const raw = sessionStorage.getItem(SESSION_QUEUE_KEY);
        if (!raw) return false;
        const data = JSON.parse(raw);
        queueSessionSavedAt = (data && typeof data.savedAt === 'number') ? data.savedAt : 0;
        return state.queue.restore(data);
    } catch (e) {
        return false;
    }
}

// The dashboard queue mutations the server applies to the
// shared queue file at command time (see the player-command
// handler in server.js; sung-clear joins from /api/sung/clear,
// which applies the same command-time file clear to the sung
// list). When boot adoption takes the file's
// queue, the file already reflects every one of these that is
// still pending, so their ids are remembered here and the
// first poll acks them WITHOUT applying them again: the
// absolute ones (remove, edit, pause, ...) would only land on
// the same values, but the relative ones (queue-move,
// queue-move-boundary, rotation-next) would double-apply.
// Playback commands are never in this set: they are not
// reflected in the file's queue and must apply.
const QUEUE_MUTATING_COMMAND_TYPES = ['queue-remove', 'queue-mark-sung', 'queue-clear', 'queue-move', 'queue-move-to', 'queue-change-file', 'queue-move-boundary', 'queue-move-boundary-to', 'queue-edit', 'pause-singer', 'rotation-next', 'rotation-add', 'sung-clear'];
const adoptedCommandIds = new Set();

// Shared queue file (Bruce's architecture, Dec 5, 2026): the
// queue lives in ONE server-side file (the venue's
// player-state.json) that the dashboard and this player both
// reference. The dashboard edits that file directly and
// renders from it; this player writes its own queue changes
// through to it on every sync. On boot, then, the file wins
// over this tab's sessionStorage copy whenever the file has
// moved since that copy was written: the dashboard may have
// removed or sung singers while no player was open, or
// another player may have run the show in between (in
// principle any player can run a show from the same file).
// Adoption is wholesale (queue, sung list, rotation) because
// the file is the single source of truth. The dashboard
// queue-mutating commands still waiting in the file are
// delivered on the first poll after this and are acked
// without being applied again (their effects are already in
// the adopted queue; see adoptedCommandIds), so every effect
// lands exactly once. When
// the local copy is the freshest state there is (a reload
// within one poll cycle of the operator's own last change,
// before any sync carried it), it stands instead: the file
// has not moved since it was written.
async function adoptServerQueueState(link) {
    if (!link || !state.venueId) return false;
    let res;
    try {
        res = await link.adminFetch('/api/admin/venues/' + encodeURIComponent(state.venueId) + '/player', { method: 'GET' });
    } catch (e) { return false; }
    if (!res || res.status !== 200 || !res.data) return false;
    const srv = res.data;
    // The file becomes the shared truth once a player has
    // established it (browserPlayer). Before that there is
    // nothing to adopt: this player's first sync creates the
    // file from its local queue.
    if (!srv.browserPlayer) return false;
    const serverQueue = Array.isArray(srv.queue) ? srv.queue : [];
    const serverSung = (Array.isArray(srv.sung) ? srv.sung : []).filter(x => x && typeof x === 'object');
    const local = state.queue.state;
    const serverIds = new Set(serverQueue.map(q => String(q && q.queueId)));
    const localIds = new Set(local.queue.map(q => String(q.queueId)));
    const queueDiffers = serverIds.size !== localIds.size || [...serverIds].some(id => !localIds.has(id));
    if (!queueDiffers && local.queue.length) return false;
    if (!serverQueue.length && !local.queue.length && !serverSung.length) return false;
    // Did the file move after this tab's copy was written?
    // Either a dashboard queue edit is still waiting un-acked
    // in it (those pending commands ARE the file moving), or a
    // player was seen polling after the local save (a later
    // life of this player, or another player entirely). If
    // neither, the local copy is newer than the file and
    // stands.
    const pendingEdit = (Array.isArray(srv.pendingCommands) ? srv.pendingCommands : [])
        .some(c => c && QUEUE_MUTATING_COMMAND_TYPES.includes(c.type));
    const lastSeenMs = Date.parse(srv.lastSeen || '') || 0;
    if (!pendingEdit && lastSeenMs < queueSessionSavedAt) return false;
    // New ids minted after adoption must not collide with the
    // adopted ones (ids are 'q' + counter).
    let counter = local.counter || 1;
    for (const q of serverQueue.concat(serverSung)) {
        const m = /^q(\d+)$/.exec(String(q.queueId || ''));
        if (m) counter = Math.max(counter, parseInt(m[1], 10) + 1);
    }
    const adopted = state.queue.restore({
        queue: serverQueue.map(q => Object.assign({}, q)),
        nowPlaying: null,
        pitch: typeof srv.pitch === 'number' ? srv.pitch : 0,
        currentRotation: srv.currentRotation || 1,
        lastAddedQueueId: null,
        sung: serverSung.map(x => Object.assign({}, x)),
        counter
    });
    if (!adopted) return false;
    // The adopted queue already reflects every queue-mutating
    // command still pending in the file (the server applied
    // them to the file at command time, atomically with
    // queueing them, so a snapshot that lists a command also
    // carries its effect). Remember their ids so the first
    // poll acks them without re-applying (see
    // applyServerCommands): a second application of a relative
    // move or a rotation-next would move the show twice.
    for (const c of (Array.isArray(srv.pendingCommands) ? srv.pendingCommands : [])) {
        if (c && c.id && QUEUE_MUTATING_COMMAND_TYPES.includes(c.type)) adoptedCommandIds.add(String(c.id));
    }
    saveQueueSession();
    refreshQueue();
    loadLog('server queue adopted', serverQueue.length + ' queued, ' + serverSung.length + ' sung; the shared queue file wins over the local session copy');
    // Attach failures the server recorded on rows this
    // adoption just brought in (see mergeDirectInsertRows).
    for (const q of serverQueue) {
        if (q && q.attachError) loadLog('attach unresolved', String(q.attachError));
    }
    return true;
}

// --- Unattached rows (PR 3 of the queue redesign) ---------------------------
// A queue row may carry trackId null: the server inserted it
// directly (a singer request, a dashboard add) and no track
// was silently auto-attached. Such a row is in the queue for
// real (it counts, it holds its rotation place), but it is
// NOT loadable: nothing can play until the host attaches a
// track from the player's track picker. Filler pseudo-items
// (queueId 'filler-...') are not queue rows and never count
// as unattached.
function isUnattachedItem(item) {
    return !!(item && !item.trackId && String(item.queueId || '').indexOf('filler-') !== 0);
}

// Hold the show on an unattached row that reached the front:
// say so plainly on the status line and the now-playing line,
// and load nothing. The row is never marked sung and never
// skipped past by this hold; the host attaches a track (Play
// on the row opens the picker) or removes the row.
function holdUnattached(item) {
    const label = 'No track attached' + (item && item.title ? ' for ' + item.title : '') +
        (item && item.singer ? ' (' + item.singer + ')' : '') + '. Pick a track to play it.';
    setStatus(label);
    try { $('nowLine').textContent = 'No track attached'; } catch (e) {}
    loadLog('unattached hold', label);
    return false;
}

// Merge the server's direct-insert rows into the live queue,
// in the order the server placed them. Mid-session twin of
// adoptServerQueueState: the server writes new requests
// straight into the shared queue file while this player is
// running, and the server-side sync preserves a directInsert
// row this player has not adopted yet, but preservation alone
// leaves the row invisible here until a reload. This merge
// runs on every link poll (see adoptDirectInsertRows), so a
// row inserted mid-session appears in this queue in the same
// poll round, at the index the server's own queue module
// placed it (no placement is re-run here, so nothing is
// reordered). Rows already queued or already sung are left
// exactly as they are. Returns the adopted rows.
function mergeDirectInsertRows(serverQueue) {
    const adopted = [];
    if (!Array.isArray(serverQueue) || !state.queue) return adopted;
    const local = state.queue.state;
    const have = new Set(local.queue.map(q => String(q.queueId)));
    const sung = new Set((local.sung || []).map(q => String(q && q.queueId)));
    serverQueue.forEach((row, idx) => {
        if (!row || !row.directInsert || !row.queueId) return;
        const id = String(row.queueId);
        if (have.has(id) || sung.has(id)) return;
        const copy = Object.assign({}, row);
        local.queue.splice(Math.min(idx, local.queue.length), 0, copy);
        have.add(id);
        adopted.push(copy);
    });
    if (adopted.length) {
        let counter = local.counter || 1;
        for (const q of adopted) {
            const m = /^q(\d+)$/.exec(String(q.queueId || ''));
            if (m) counter = Math.max(counter, parseInt(m[1], 10) + 1);
        }
        local.counter = counter;
        if (!local.nowPlaying && local.queue.length) local.nowPlaying = local.queue[0].queueId;
        loadLog('direct-insert rows adopted', adopted.length + ' row(s) the server added directly joined the live queue in placed order');
        // Dec 6, 2026: a row the server inserted unattached
        // DESPITE the singer's history carrying a track
        // reference carries the reason as attachError (the
        // reference it could not resolve, and why). Log it
        // here, where the row joins the show, so the failure
        // is in Load Diagnostics instead of silent (Becky's
        // Shiny arrived unattached with no trace anywhere).
        for (const q of adopted) {
            if (q.attachError) loadLog('attach unresolved', String(q.attachError));
        }
    }
    return adopted;
}

// Fetch the shared queue file and adopt its direct-insert
// rows into the live queue. Runs inside the link poll's inbox
// step, BEFORE the commands are applied and before the sync
// body is built, so the same round's sync already carries the
// adopted rows (with their singers count) back to the server:
// the sync therefore never clobbers a server-added row, it
// confirms it, and the server clears the row's directInsert
// flag once a sync carries it.
async function adoptDirectInsertRows(link) {
    if (!link || !state.venueId) return [];
    let res;
    try {
        res = await link.adminFetch('/api/admin/venues/' + encodeURIComponent(state.venueId) + '/player', { method: 'GET' });
    } catch (e) { return []; }
    if (!res || res.status !== 200 || !res.data) return [];
    const adopted = mergeDirectInsertRows(Array.isArray(res.data.queue) ? res.data.queue : []);
    if (adopted.length) {
        saveQueueSession();
        refreshQueue();
    }
    return adopted;
}

function refreshQueue() {
    renderQueue();
    broadcastQueue();
    // v3.9.56: the queue changed, so re-aim (or discard) the
    // next-track prefetch.
    maybePrefetchNext();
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
            else if (rot === q.currentRotation + 1) {
                div.textContent = 'Next Rotation';
                // v3.9.17 queue mirror: the Next Rotation divider
                // drags like the dashboard's. Drag it onto a song
                // row to move the rotation line to just above that
                // song.
                div.draggable = true;
                div.title = 'Drag to move the rotation line, or use the arrows';
                div.addEventListener('dragstart', (ev) => {
                    ev.dataTransfer.setData('text/plain', 'rotation-boundary');
                    ev.dataTransfer.effectAllowed = 'move';
                    ev.stopPropagation();
                });
            }
            else div.textContent = 'Rotation ' + rot;
            list.appendChild(div);
            lastRotation = rot;
        }
        const li = document.createElement('li');
        if (item.queueId === q.nowPlaying) li.className = 'playing';
        if (item.paused) li.className += ' paused';
        // PR 3: an unattached row (trackId null) renders dark
        // orange (the .unattached rule in style.css), so the
        // host can see at a glance which queued songs still
        // need a track picked. Attached rows are unchanged.
        if (typeof isUnattachedItem === 'function' && isUnattachedItem(item)) li.className += ' unattached';
        // v3.9.17 queue mirror: drag-and-drop reorder, like the
        // dashboard's Tonight's Rotation. Drag a row onto another
        // row to move it there (crossing the divider changes its
        // rotation); drag the Next Rotation divider onto a row to
        // move the rotation line to just above that row.
        li.draggable = true;
        li.addEventListener('dragstart', (ev) => {
            ev.dataTransfer.setData('text/plain', 'queue-song:' + item.queueId);
            ev.dataTransfer.effectAllowed = 'move';
            li.style.opacity = '0.5';
        });
        li.addEventListener('dragend', () => { li.style.opacity = ''; });
        li.addEventListener('dragover', (ev) => {
            const types = ev.dataTransfer.types || [];
            if (!types.includes('text/plain')) return;
            ev.preventDefault();
            ev.dataTransfer.dropEffect = 'move';
            li.style.outline = '3px dashed #ffd23f';
            li.style.outlineOffset = '-3px';
        });
        li.addEventListener('dragleave', () => { li.style.outline = ''; });
        li.addEventListener('drop', (ev) => {
            ev.preventDefault();
            li.style.outline = '';
            const data = ev.dataTransfer.getData('text/plain');
            if (data === 'rotation-boundary') {
                state.queue.moveBoundaryTo(idx);
            } else if (data && data.indexOf('queue-song:') === 0) {
                state.queue.moveTo(data.slice('queue-song:'.length), idx);
            }
            saveQueueSession();
            refreshQueue();
        });
        const num = document.createElement('span');
        num.textContent = (idx + 1) + '.';
        const singer = document.createElement('span');
        singer.className = 'singer';
        // v3.9.52: initials (edited with the pencil button) ride
        // along in parens when the host set them.
        singer.textContent = item.singer ? item.singer + (item.initials ? ' (' + item.initials + ')' : '') : '';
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
        // v3.9.52: the queue row buttons are symbols, not words
        // (Bruce item 12); the word lives in the title tooltip.
        const mkBtn = (label, titleText, fn) => {
            const b = document.createElement('button');
            b.type = 'button';
            b.textContent = label;
            b.title = titleText;
            b.setAttribute('aria-label', titleText);
            b.addEventListener('click', fn);
            return b;
        };
        li.appendChild(mkBtn('▶', 'Play', async () => {
            await playQueueItem(item);
        }));
        li.appendChild(mkBtn(item.paused ? '▶' : '⏸', item.paused ? 'Resume singer' : 'Pause singer', () => {
            state.queue.setPaused(item.queueId);
            saveQueueSession();
            refreshQueue();
        }));
        // Swap the karaoke file of a queued song (the wrong
        // version was picked). v3.9.52: the picker opens in THIS
        // window (openChangeFileDialog); the singer, pitch,
        // rotation and position are kept.
        li.appendChild(mkBtn('🎵', 'Change file', () => {
            openChangeFileDialog(item);
        }));
        // v3.9.52: edit the singer's name and initials.
        li.appendChild(mkBtn('✎', 'Edit singer name and initials', () => {
            openEditSingerDialog(item);
        }));
        li.appendChild(mkBtn('↑', 'Move up', () => {
            state.queue.move(item.queueId, 'up');
            saveQueueSession();
            refreshQueue();
        }));
        li.appendChild(mkBtn('↓', 'Move down', () => {
            state.queue.move(item.queueId, 'down');
            saveQueueSession();
            refreshQueue();
        }));
        li.appendChild(mkBtn('✕', 'Remove', async () => {
            const wasPlaying = state.queue.state.nowPlaying === item.queueId;
            state.queue.remove(item.queueId);
            // A manual delete takes the item's history entry
            // with it (organic clears send no such event).
            sendHistoryEvent('manual-delete', item);
            saveQueueSession();
            refreshQueue();
            if (wasPlaying) {
                // Dec 6, 2026: removing the song on stage
                // fades it out first, like the Stop button.
                await stopPlaybackWithFade();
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

// Play on a queue row. An unattached row has nothing to
// load: Play opens the player's track picker for that row
// instead, and picking a track there attaches it (see
// applyChangeFile). An attached row plays as always
// (v3.9.43: an explicit host Play uses PLAY_FADE_MS, not the
// 6 s automatic crossfade).
async function playQueueItem(item) {
    if (!item) return false;
    if (isUnattachedItem(item)) {
        openChangeFileDialog(item);
        return false;
    }
    state.queue.play(item.queueId);
    saveQueueSession();
    refreshQueue();
    await loadTrack(item, true, 0, undefined, PLAY_FADE_MS);
    return true;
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
            (track.missing ? ' (missing from disk)' : '') +
            // v3.9.57: same corrupted marker as the change-file
            // dialog; the Add button stays enabled (it is only
            // disabled for missing tracks). The unsupported-
            // compression verdict says so instead of calling
            // the file corrupt (see zipErrorKind).
            (track.corrupted ? (track.corrupted.kind === 'unsupported-compression' ? ' (unsupported compression)' : ' (corrupted zip)') : '');
        // v3.9.52: the Album (the LYRX albm field: the disc, e.g.
        // SC10039) replaces the file-type badge in the library
        // list. The host tells karaoke creators apart by the
        // disc, not by whether the file is a zip or a video; the
        // kind still shows on the queue rows. Blank when the XML
        // has no album for the track.
        const badge = document.createElement('span');
        badge.className = 'badge album';
        badge.textContent = track.lyrxAlbum || '';
        const edit = document.createElement('button');
        edit.type = 'button';
        edit.textContent = 'Edit';
        edit.addEventListener('click', () => openEdit(track));
        // A marked track gets a Recheck button: one fresh full
        // read of the file (recheckCorruptedTrack) either
        // clears the mark or refreshes it with today's reason.
        let recheck = null;
        if (track.corrupted) {
            recheck = document.createElement('button');
            recheck.type = 'button';
            recheck.textContent = 'Recheck';
            recheck.title = (track.corrupted.reason || 'This zip failed to open or read') +
                ' Recheck re-reads the file from the drive and clears the mark if it reads clean.';
            recheck.addEventListener('click', async () => {
                recheck.disabled = true;
                recheck.textContent = 'Checking...';
                const ok = await recheckCorruptedTrack(track);
                setStatus(ok
                    ? 'Recheck passed: ' + (track.artist ? track.artist + ' - ' : '') + track.title + ' reads clean, the mark is cleared.'
                    : 'Recheck failed: ' + (track.artist ? track.artist + ' - ' : '') + track.title + ' is still marked. ' + (track.corrupted ? track.corrupted.reason : ''));
                await searchLibrary();
            });
        }
        const add = document.createElement('button');
        add.type = 'button';
        add.textContent = 'Add';
        add.disabled = !!track.missing;
        add.addEventListener('click', () => {
            const item = state.queue.add(track, $('singerInput').value.trim());
            saveQueueSession();
            refreshQueue();
            // A track added straight from the library is an
            // attach too: the history entry is written now. The
            // add flow has no initials field, so the item carries
            // none (empty, never derived from the name).
            if (item) sendHistoryEvent('attach', item, track);
        });
        li.appendChild(title);
        li.appendChild(badge);
        li.appendChild(edit);
        if (recheck) li.appendChild(recheck);
        li.appendChild(add);
        list.appendChild(li);
    }
    $('libraryCount').textContent = total + ' tracks match' +
        (total > 100 ? ' (showing first 100)' : '');
    // The Recheck All row shows only while the library holds
    // at least one marked track, and counts them.
    const markedCount = state.library.filter(t => t.corrupted).length;
    const recheckRow = $('recheckAllRow');
    if (recheckRow) {
        recheckRow.style.display = markedCount ? '' : 'none';
        $('recheckAllBtn').textContent = 'Recheck all marked tracks (' + markedCount + ')';
    }
}

function openEdit(track) {
    // The verdict is read off the player's canonical library
    // record for this id, not just the object the caller handed
    // in: a caller holding a stripped or stale shape for the
    // same track must not hide a mark the library record
    // carries (the Edit form showing only Artist/Title/Album
    // for a marked track is the v3.9.78 live-test failure).
    const libTrack = (track && track.id && state.libraryById)
        ? (state.libraryById.get(track.id) || state.libraryById.get(String(track.id)))
        : null;
    if (libTrack) track = libTrack;
    editingTrackId = track.id;
    $('editArtist').value = track.artist || '';
    $('editTitle').value = track.title || '';
    $('editAlbum').value = track.lyrxAlbum || '';
    // A marked track shows its verdict and reason here, with
    // the same Recheck the library row offers. The verdict is
    // a badge (the same Corrupted / Unsupported badge the
    // pickers use), not only prose, so it reads at a glance.
    const corruptRow = $('editCorruptRow');
    if (corruptRow) {
        if (track.corrupted) {
            corruptRow.style.display = '';
            const badge = $('editCorruptBadge');
            if (badge) {
                badge.textContent = track.corrupted.kind === 'unsupported-compression' ? 'Unsupported' : 'Corrupted';
                badge.title = (track.corrupted.reason || 'This zip failed to open or read');
                if (track.corrupted.kind === 'unsupported-compression') badge.title = 'Unsupported compression: ' + badge.title;
            }
            $('editCorruptInfo').textContent = corruptMarkSummary(track.corrupted);
        } else {
            corruptRow.style.display = 'none';
        }
    }
    $('editPanel').style.display = 'block';
    $('editPanel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

// One-line human summary of a corrupted mark for the Edit
// panel: the verdict (a genuine corruption, or the distinct
// unsupported-compression case), when it was marked, the
// reader's reason, and when a recheck last re-ran.
function corruptMarkSummary(corrupted) {
    if (!corrupted) return '';
    const head = corrupted.kind === 'unsupported-compression'
        ? 'Unsupported compression: this zip uses a compression method the player cannot read, so the file itself may be fine.'
        : 'Marked corrupted.';
    let out = head + (corrupted.at ? ' Marked ' + String(corrupted.at).slice(0, 10) + '.' : '');
    if (corrupted.reason) out += ' Reader said: ' + corrupted.reason;
    if (corrupted.lastCheckedAt) out += ' Last rechecked ' + String(corrupted.lastCheckedAt).slice(0, 10) + '.';
    return out;
}

async function saveEdit() {
    if (!editingTrackId) return;
    const track = state.libraryById.get(editingTrackId);
    if (!track) return;
    track.artist = $('editArtist').value;
    track.title = $('editTitle').value;
    track.lyrxAlbum = $('editAlbum').value;
    track.edited = true;
    track._hay = Search.haystack(track);
    try { await DB.putTrack(sanitiseTrack(track)); } catch (e) {
        setStatus('Could not save the edit.');
        return;
    }
    pushTrackToServer(track);
    // v3.9.52: mid-song, the heavy push (library backup
    // upload) waits until the song finishes so playback
    // does not stutter; the edit itself is already saved above.
    setStatus(karaokeSongPlaying()
        ? 'Saved. A song is playing, so the backup syncs after it finishes; use "Sync changes to LYRX XML" below to write edits back to the database.'
        : 'Saved. Edits survive re-imports; use "Sync changes to LYRX XML" below to write them back to the database.');
    $('editPanel').style.display = 'none';
    editingTrackId = null;
    await searchLibrary($('librarySearch').value.trim());
    // The edit changes what singers can find (the server
    // derives its catalog from the library backup), so the
    // backup is marked dirty for the next sync round.
    markBackupDirty();
}

// --- Add to Karaoke Track DB (v3.9.52) --------------------------------------
// The host picks files, or a whole folder, on the karaoke drive;
// the file names are parsed (lib/addtracks.js: the disc name in
// the name becomes the Album) and ONE dialog lists every parsed
// song at once (file name on one row, editable Artist / Title /
// Album below it) for checking before anything is committed.
// Committing writes the same store as a library edit: an
// IndexedDB track record (pushed to state.library and the
// server backup like any edit), and because the new
// records have no lyrxId, "Sync changes to LYRX XML" writes them
// into database.xml as new tracks, the same write-back path
// edits use. Audio-only files are NOT karaoke tracks and never
// enter the DB: a separate dialog offers to copy them into the
// filler music folder instead.
let addTrackCounter = 0;
let pendingAddTracks = []; // [{name, rel, artist, title, album, kind}]
let pendingAddAudio = [];  // [{handle, name}]

async function walkAddFolder(dirHandle, segs, out) {
    try {
        for await (const entry of dirHandle.values()) {
            if (entry.kind === 'file') {
                out.push({ handle: entry, name: entry.name, rel: segs.concat(entry.name) });
            } else if (entry.kind === 'directory') {
                await walkAddFolder(entry, segs.concat(entry.name), out);
            }
        }
    } catch (e) { /* an unreadable subfolder just contributes nothing */ }
}

// Split picked files into karaoke candidates and audio-only
// files. A .cdg is never a candidate on its own (it is the
// graphics half of an mp3+g pair); an .mp3 with a sibling .cdg
// among the picked files is a karaoke track, an .mp3 without
// one (and every other audio extension) is audio-only.
function classifyAddFiles(files) {
    const cdgStems = new Set();
    for (const f of files) {
        if (Files.extOf(f.name) === '.cdg') {
            const dir = f.rel ? f.rel.slice(0, -1).join('/') : '';
            cdgStems.add(dir + '/' + f.name.replace(/\.cdg$/i, '').toLowerCase());
        }
    }
    const karaoke = [];
    const audio = [];
    for (const f of files) {
        const ext = Files.extOf(f.name);
        if (ext === '.cdg') continue;
        const dir = f.rel ? f.rel.slice(0, -1).join('/') : '';
        const hasSiblingCdg = ext === '.mp3' && cdgStems.has(dir + '/' + f.name.replace(/\.mp3$/i, '').toLowerCase());
        const kind = Files.kindFor(f.name, '', hasSiblingCdg);
        if (kind === 'audio') audio.push(f);
        else if (ext === '.zip' || Files.isVideoExt(ext) || ext === '.mp3') karaoke.push(Object.assign({}, f, { kind }));
    }
    return { karaoke, audio };
}

async function resolveRelToRoot(handle) {
    if (!rootHandle || typeof rootHandle.resolve !== 'function') return null;
    try {
        const segs = await rootHandle.resolve(handle);
        return Array.isArray(segs) && segs.length ? segs : null;
    } catch (e) { return null; }
}

async function pickAddFiles() {
    if (typeof window.showOpenFilePicker !== 'function') {
        setStatus('This browser cannot pick files. Use Chrome.');
        return;
    }
    let handles;
    try { handles = await window.showOpenFilePicker({ multiple: true }); }
    catch (e) { return; } // the host cancelled the picker
    const files = [];
    for (const h of handles) {
        files.push({ handle: h, name: h.name, rel: await resolveRelToRoot(h) });
    }
    await beginAddTracks(files);
}

async function pickAddFolder() {
    if (!folderSupported()) {
        setStatus('This browser cannot pick folders. Use Chrome.');
        return;
    }
    let handle;
    try { handle = await window.showDirectoryPicker({ mode: 'read' }); }
    catch (e) { return; } // the host cancelled the picker
    const files = [];
    await walkAddFolder(handle, [], files);
    // The walk paths are relative to the picked folder; the DB
    // wants paths the karaoke-folder resolver can find, so
    // re-resolve each file against the karaoke root when it
    // lives there.
    for (const f of files) {
        const rel = await resolveRelToRoot(f.handle);
        if (rel) f.rel = rel;
    }
    await beginAddTracks(files);
}

async function beginAddTracks(files) {
    const { karaoke, audio } = classifyAddFiles(files);
    pendingAddAudio = audio;
    if (!karaoke.length) {
        if (audio.length) { openAddAudioDialog(); return; }
        setStatus('No karaoke files in that pick. Nothing was added.');
        return;
    }
    const existingPaths = new Set(state.library.map(t => String(t.lyrxPath || '').toLowerCase()));
    pendingAddTracks = [];
    let skipped = 0;
    for (const f of karaoke) {
        const parsed = AddTracks.parseFileName(f.name);
        const lyrxPath = f.rel ? '/' + [rootName].concat(f.rel).join('/') : '/' + f.name;
        if (existingPaths.has(lyrxPath.toLowerCase())) { skipped++; continue; }
        pendingAddTracks.push({
            name: f.name, rel: f.rel, kind: f.kind, lyrxPath,
            artist: parsed.artist, title: parsed.title, album: parsed.album
        });
    }
    if (!pendingAddTracks.length) {
        setStatus('All ' + skipped + ' picked track(s) are already in the database. Nothing was added.');
        if (pendingAddAudio.length) openAddAudioDialog();
        return;
    }
    renderAddTracksDialog(skipped);
    $('addTracksDialog').showModal();
}

function renderAddTracksDialog(skipped) {
    const list = $('addTracksList');
    list.innerHTML = '';
    pendingAddTracks.forEach((p, i) => {
        const wrap = document.createElement('div');
        wrap.className = 'add-track-row';
        const name = document.createElement('div');
        name.className = 'add-track-name';
        name.textContent = p.name;
        wrap.appendChild(name);
        const fields = document.createElement('div');
        fields.className = 'add-track-fields';
        const mkField = (label, key) => {
            const lab = document.createElement('label');
            lab.textContent = label + ' ';
            const input = document.createElement('input');
            input.type = 'text';
            input.value = p[key] || '';
            input.dataset.addIdx = String(i);
            input.dataset.addKey = key;
            lab.appendChild(input);
            return lab;
        };
        fields.appendChild(mkField('Artist', 'artist'));
        fields.appendChild(mkField('Title', 'title'));
        fields.appendChild(mkField('Album', 'album'));
        wrap.appendChild(fields);
        list.appendChild(wrap);
    });
    $('addTracksStatus').textContent = pendingAddTracks.length + ' song(s) parsed from the file names. Check the fields, then Add all.' +
        (skipped ? ' ' + skipped + ' picked track(s) are already in the database and were skipped.' : '');
}

async function commitAddTracks() {
    const inputs = $('addTracksList').querySelectorAll('input[data-add-idx]');
    inputs.forEach(input => {
        const p = pendingAddTracks[Number(input.dataset.addIdx)];
        if (p) p[input.dataset.addKey] = input.value.trim();
    });
    let added = 0;
    for (const p of pendingAddTracks) {
        if (!p.title) continue; // a row with no title cannot be a track
        const track = {
            id: 'local:' + Date.now().toString(36) + '-' + (addTrackCounter++),
            lyrxId: '',
            artist: p.artist, title: p.title, genre: '',
            kind: p.kind, origin: 'added',
            lyrxAlbum: p.album, lyrxTrack: '',
            lyrxPath: p.lyrxPath,
            lyrxPitchKey: '', durationMs: -1,
            explicit: false, ostatus: '', mediatype: '',
            dir: '', path: '', missing: false, pathResolved: '',
            source: 'file',
            audioEntry: '', graphicsEntry: '', audioPath: '', graphicsPath: '',
            zipUnverified: false, edited: false, syncOffsetMs: 0, _rel: null
        };
        // Resolve against the karaoke folder right away (sets
        // _rel, the real kind/source, and the missing flag), so
        // the track can play tonight; a file outside the picked
        // folder simply lands marked missing until it is in the
        // folder and the library is re-imported or re-resolved.
        if (resolver && folderAttached) {
            try { await resolver.resolveTrackFiles(track); } catch (e) {}
        } else {
            track.missing = true;
        }
        try { await DB.putTrack(sanitiseTrack(track)); } catch (e) { continue; }
        pushTrackToServer(track);
        appendSongbookForTrack(track);
        state.library.push(track);
        added++;
    }
    pendingAddTracks = [];
    indexLibrary();
    markBackupDirty();
    await searchLibrary($('librarySearch').value.trim());
    setStatus(added
        ? 'Added ' + added + ' track(s) to the karaoke track DB. Use "Sync changes to LYRX XML" below to write them into database.xml.'
        : 'Nothing was added (every row needs a title).');
}

function openAddAudioDialog() {
    const list = $('addAudioList');
    list.innerHTML = '';
    for (const f of pendingAddAudio) {
        const row = document.createElement('div');
        row.className = 'add-track-name';
        row.textContent = f.name;
        list.appendChild(row);
    }
    $('addAudioStatus').textContent = pendingAddAudio.length + ' audio-only file(s): not karaoke tracks, so they are not added to the track DB.' +
        (fillerHandle ? ' Add them to the filler music folder ("' + fillerFolderName + '") instead?' : ' No filler folder is picked yet: pick one in Settings first, then run this again.');
    $('addAudioCommitBtn').disabled = !fillerHandle;
    $('addAudioDialog').showModal();
}

async function commitAddAudio() {
    if (!fillerHandle) return;
    try { await fillerHandle.requestPermission({ mode: 'readwrite' }); } catch (e) {}
    let copied = 0;
    for (const f of pendingAddAudio) {
        try {
            const dest = await fillerHandle.getFileHandle(f.name, { create: true });
            const writable = await dest.createWritable();
            await writable.write(await f.handle.getFile());
            await writable.close();
            copied++;
        } catch (e) { /* one bad file does not stop the rest */ }
    }
    pendingAddAudio = [];
    fillerFiles = await enumerateFillerFiles(fillerHandle, '');
    updateFillerFolderUI();
    setStatus(copied
        ? 'Added ' + copied + ' audio file(s) to the filler music folder.'
        : 'Could not copy the audio files into the filler folder.');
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

// --- Singer songbook (v3.9.17) --------------------------------------------
// The songbook moved to the admin dashboard (owner-only) in v3.9.17:
// the owner uploads the curated CSV there. Dec 7, 2026: the upload
// replaces the ONE shared songbook (the server's songs.json, the
// same database the Songs button edits), so the player has nothing
// songbook-shaped to protect. Dec 14, 2026 (Phase 3): the player
// no longer pushes a singer catalog at all; the server derives
// the catalog singer search falls back to from the library
// backup this player already pushes, so there is no catalog
// version to track and no songbookSet flag to watch. The
// IndexedDB 'songbook' store in lib/db.js is left in place, unused.

// Push the queue state to the server at once instead of
// waiting for the link's 5 s poll (the poll stays the source
// of truth; this only makes it happen sooner, the same trick
// as the dashboard's 'player-poll-now' wake). v3.9.60:
// applyChangeFile and saveEditSinger have called syncNow()
// since v3.9.52, but the helper was never defined, so both
// threw a ReferenceError right after doing their work (in
// applyChangeFile the throw also sat between the attach and
// its status line). Defined now, guarded like every other
// link call.
function syncNow() {
    if (state.link && typeof state.link.pollNow === 'function') {
        try { state.link.pollNow(); } catch (e) {}
    }
}

// What is actually on stage right now, for the dashboard's
// Now playing line (Dec 7, 2026 live fix): the queue's
// nowPlaying POINTER is not playback truth (it keeps pointing
// at the last queued item after the track ends, after filler
// takes the gap, and after the host stops playback), so the
// dashboard reading the pointer showed a finished song as
// "Now playing" for minutes into filler and idle. The stage
// truth lives here: a karaoke track loaded on the stage (and
// whether it is sounding), else filler sounding, else idle.
function stagePlaybackForSync() {
    const fillerSounding = !!(state.spotifyFillerPlaying || isFillerCurrent());
    const c = state.current;
    // The current item itself being filler is the legacy
    // pseudo-item shape; a filler DECK sounding under a
    // karaoke track (the silence-onset overlap) does not make
    // the stage filler while that track is still on it.
    const currentIsFiller = !!(c && c.item && String(c.item.queueId || '').indexOf('filler-') === 0);
    if (c && !currentIsFiller) {
        const item = c.item || {};
        return {
            playbackState: state.playing ? 'playing' : 'paused',
            playbackTitle: item.title || c.title || '',
            playbackArtist: item.artist || c.artist || '',
            playbackSinger: item.singer || c.singer || ''
        };
    }
    return {
        playbackState: fillerSounding ? 'filler' : 'idle',
        playbackTitle: '', playbackArtist: '', playbackSinger: ''
    };
}

function syncBody() {
    const q = state.queue.state;
    return {
        queue: q.queue.map(item => ({
            queueId: item.queueId, trackId: item.trackId, artist: item.artist,
            title: item.title, singer: item.singer, initials: item.initials || '', kind: item.kind,
            singers: item.singers || 1,
            rotation: item.rotation, paused: !!item.paused,
            pitch: (typeof item.pitch === 'number' && !isNaN(item.pitch)) ? item.pitch : 0
        })),
        nowPlaying: q.nowPlaying,
        pitch: state.pitch,
        currentRotation: q.currentRotation,
        // The sung entries ride the sync for the dashboard's
        // Sung Tonight list. Singer history is attach-based now
        // (sendHistoryEvent), so the sync records no history.
        sung: q.sung.slice(0, 100).map(item => {
            const track = item.trackId ? state.libraryById.get(String(item.trackId)) : null;
            return Object.assign({}, item, { filePath: track ? (track.lyrxPath || '') : '' });
        }),
        fillerOn: state.filler,
        // Whether filler audio is actually sounding right now
        // (the local deck, or a Spotify track playing: both
        // sources). The dashboard's filler button keys off
        // this, not the mode above: the mode persists across
        // sessions, so a mode left on by a previous show made
        // the dashboard offer "Stop filler" on first open
        // while the room was silent (Bruce, Dec 6 2026).
        fillerPlaying: !!(state.spotifyFillerPlaying || isFillerCurrent()),
        // The stage truth for the dashboard's Now playing line
        // (see stagePlaybackForSync): what is actually playing,
        // paused, filling, or nothing, never the queue pointer.
        // The typeof guard keeps extracted-function test
        // harnesses that load syncBody alone working.
        ...(typeof stagePlaybackForSync === 'function' ? stagePlaybackForSync() : {}),
        // v3.9.12: the dashboard filler controls read these on
        // every poll, so they always show the player's current
        // filler state (source, auto toggle, status, folder,
        // Spotify link and playlists).
        fillerSource: (state.settings && state.settings.fillerSource) || 'local',
        autoMusic: autoMusicOn(),
        // v3.9.28: the dashboard filler volume slider reads this
        // on every poll, so it always shows the player's current
        // filler level.
        fillerVolume: fillerVolumeLevel(),
        fillerStatus: state.fillerStatus || '',
        fillerFolderName: (state.settings && state.settings.fillerFolderName) || '',
        spotifyLinked: !!state.spotifyTokens,
        spotifyPlaylistId: (state.settings && state.settings.spotifyPlaylistId) || '',
        spotifyPlaylists: state.spotifyPlaylists || []
    };
}

// Dec 14, 2026 (Phase 3): the player-side singer catalog is
// gone. The player used to build the catalog (the library
// minus the tracks that cannot play: missing from disk, KCP
// streaming, audio-only) and push it to the server per venue;
// the server now derives exactly that view from the library
// backup, so the only bulk upload left is the backup itself.
// v3.9.52: is a karaoke song playing right now (as opposed to
// filler, or nothing)? The heavy library writes below (building
// and uploading the full-library backup) are deferred while one is: saving a track edit
// mid-song used to kick off a full-library rebuild + chunked
// upload on the next sync round and the playing song stuttered.
// The edit itself is NOT deferred: it lands in memory and in
// IndexedDB at once (saveEdit), only the heavy push waits for
// the song to finish. Filler does not block: it is the gap
// between songs, and its audio does not run through the local
// decode pipeline the push would starve.
function karaokeSongPlaying() {
    return !!(state.current && state.playing && !isFillerCurrent());
}

// The library backup is the full library (metadata only, no
// files). Built once per backup version and cached; pushed at
// most once a minute, or immediately from the "Back up now"
// button.
let backupCache = null;
let backupCacheVersion = -1;
let backupForce = false;
let backupFullPushSeq = 0;
function markBackupDirty() {
    state.backupVersion = Math.max(Date.now(), state.backupVersion + 1);
    state.backupDirty = true;
}

// --- delta library sync --------------------------------------
// Routine backup sync is changes-only. Every record change
// that goes through the write-through funnel
// (pushTrackToServer) is also noted here, in a dirty set that
// persists in IndexedDB meta, so it survives a page reload: a
// record changed while the server was unreachable, logged
// out, or missing its base backup is still owed to the server
// and rides the next delta sync instead of waiting for a full
// snapshot. Entries carry a sequence number from a counter
// that only ever grows; a successful push (delta or full)
// clears exactly the entries its payload covered (seq <= the
// captured counter), so a change made WHILE a push was in
// flight is never cleared by it. backupFullDue means the next
// sync must be a full snapshot: first sync (the server has no
// base backup yet, which the delta endpoint answers with
// needsFullBackup), a whole-library replace (import), or a
// dirty set grown past the point where a delta is cheaper
// than a snapshot. The manual "Back up now" stays a full
// snapshot too (it sets backupForce, which suppresses the
// delta job). Server-adopted records are NOT noted here: they
// came from the server, and markBackupDirty alone keeps the
// standing full-snapshot reconciliation for them.
const BACKUP_DELTA_MAX_RECORDS = 5000;
let backupDirtyMap = new Map();
let backupDirtySeq = 0;
let backupFullDue = false;
let backupDirtySaveTimer = null;
function saveBackupDirtyNow() {
    if (backupDirtySaveTimer) { clearTimeout(backupDirtySaveTimer); backupDirtySaveTimer = null; }
    const entries = [];
    backupDirtyMap.forEach((entry, id) => entries.push([id, entry.rec, entry.seq]));
    try {
        const p = DB.setMeta('backupDirty', { seq: backupDirtySeq, fullDue: backupFullDue, entries });
        if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (e) {}
}
function persistBackupDirtySoon() {
    if (backupDirtySaveTimer) return;
    backupDirtySaveTimer = setTimeout(() => { backupDirtySaveTimer = null; saveBackupDirtyNow(); }, 250);
}
async function loadBackupDirty() {
    try {
        const saved = await DB.getMeta('backupDirty');
        if (!saved || !Array.isArray(saved.entries)) return;
        backupDirtySeq = parseInt(saved.seq, 10) || 0;
        backupFullDue = !!saved.fullDue;
        backupDirtyMap = new Map();
        for (const item of saved.entries) {
            if (!Array.isArray(item) || !item[0]) continue;
            backupDirtyMap.set(String(item[0]), { rec: item[1] || null, seq: parseInt(item[2], 10) || 0 });
        }
        if (backupDirtyMap.size || backupFullDue) markBackupDirty();
    } catch (e) {}
}
function noteBackupRecordChanged(track) {
    if (!track || !track.id) return;
    backupDirtySeq += 1;
    backupDirtyMap.set(String(track.id), { rec: sanitiseTrack(track), seq: backupDirtySeq });
    markBackupDirty();
    persistBackupDirtySoon();
}
function noteBackupRecordDeleted(id) {
    if (!id) return;
    backupDirtySeq += 1;
    backupDirtyMap.set(String(id), { rec: null, seq: backupDirtySeq });
    markBackupDirty();
    persistBackupDirtySoon();
}
// The whole local library was replaced (import) or the
// server has no base to delta against: the next sync is a
// full snapshot, and per-record entries are meaningless.
function noteBackupFullDue() {
    backupFullDue = true;
    backupDirtyMap.clear();
    markBackupDirty();
    saveBackupDirtyNow();
}
function clearBackupDirtyThrough(seq) {
    let changed = false;
    backupDirtyMap.forEach((entry, id) => {
        if (entry.seq <= seq) { backupDirtyMap.delete(id); changed = true; }
    });
    if (changed) saveBackupDirtyNow();
}
// The link's routine backup job: the dirty set, under the
// same gates as the full push (deferred while a karaoke song
// plays, at most once a minute). Null when a full snapshot is
// the sync that is due (manual, first sync, import, oversized
// dirty set) or when nothing is owed.
function backupDeltaForPush() {
    if (backupForce || backupFullDue) return null;
    if (!backupDirtyMap.size) return null;
    if (karaokeSongPlaying()) return null;
    if (Date.now() - state.lastBackupPushAt < 60000) return null;
    if (backupDirtyMap.size > BACKUP_DELTA_MAX_RECORDS) { noteBackupFullDue(); return null; }
    const upserts = [];
    const deletes = [];
    backupDirtyMap.forEach((entry, id) => {
        if (entry.rec) upserts.push(entry.rec); else deletes.push(id);
    });
    state.lastBackupPushAt = Date.now();
    return { upserts, deletes, seq: backupDirtySeq, version: state.backupVersion };
}
function handleBackupDeltaPushed(job) {
    clearBackupDirtyThrough(job.seq);
    if (!backupDirtyMap.size && !backupFullDue) state.backupDirty = false;
    DB.setMeta('backupPushedAt', new Date().toISOString()).catch(() => {});
    setBackupStatus(state.backupDirty
        ? 'Backup saved. Newer library changes are waiting to back up.'
        : 'Library backup saved to the server.');
    // The drive copy refreshes off the same ack (v3.9.119).
    syncDriveCopyAfterPush(false).catch(() => {});
}
function handleBackupDeltaNeedsFull() {
    backupFullDue = true;
    state.lastBackupPushAt = 0;
    saveBackupDirtyNow();
}
function backupForPush() {
    if (!state.backupDirty) return null;
    // v3.9.52: defer the automatic push while a karaoke song
    // plays (see karaokeSongPlaying): building the full-library
    // copy plus the chunked upload is the heavy file work that
    // stuttered playback after a mid-song edit. The dirty flag
    // stays set, so the first poll after the song ends pushes
    // it. A manual "Back up now" (backupForce) is the host's
    // explicit click and still goes at once.
    if (!backupForce && karaokeSongPlaying()) return null;
    // A full snapshot that is due (first sync, import, an
    // oversized dirty set) is not throttled: it is the sync
    // the library is waiting on, and deferring it behind the
    // minute that a delta just consumed would leave the
    // server without its base backup for another cycle.
    if (!backupForce && !backupFullDue && Date.now() - state.lastBackupPushAt < 60000) return null;
    backupForce = false;
    if (!backupCache || backupCacheVersion !== state.backupVersion) {
        backupCache = state.library.map(t => sanitiseTrack(t));
        backupCacheVersion = state.backupVersion;
    }
    state.lastBackupPushAt = Date.now();
    backupFullPushSeq = backupDirtySeq;
    return { library: backupCache, version: state.backupVersion };
}

async function backupNow() {
    if (!state.link) { setStatus('Link the player to the show first.'); return; }
    backupForce = true;
    markBackupDirty();
    setBackupStatus('Backing up the library to the server...');
    const res = await state.link.pushBackupNow();
    if (res.ok && res.skipped && res.inFlight) setBackupStatus('A backup is already running. Another will follow.');
    else if (!res.ok) setBackupStatus('Backup failed: ' + (res.error || 'server error'));
    // The manual backup also refreshes the drive copy right
    // away, so the file on the drive matches the master the
    // button just wrote (v3.9.119). A backup already in
    // flight refreshes it through its own push ack instead.
    if (res.ok && !res.inFlight) syncDriveCopyAfterPush(true).catch(() => {});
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
            // v3.9.43: an explicit host Next, like Play: the
            // filler fades out over PLAY_FADE_MS, not the 6 s
            // crossfade an automatic transition uses.
            if (item) await loadTrack(item, true, 0, undefined, PLAY_FADE_MS);
        } else if (cmd.type === 'pause') {
            // A dashboard Pause during a host Stop fade must
            // not cut the dying track: the fade's teardown
            // owns the stage until it lands.
            if (!stopFadeInProgress) pausePlayback();
        } else if (cmd.type === 'resume') {
            await resumePlayback();
        } else if (cmd.type === 'set-pitch') {
            setPitch(cmd.semitones || 0);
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
        } else if (cmd.type === 'queue-move') {
            // Dashboard Tonight's Rotation arrow buttons (v3.9.17
            // queue mirror): move one queue item up/down, staying
            // inside its rotation.
            state.queue.move(cmd.queueId, cmd.direction);
            saveQueueSession();
            refreshQueue();
        } else if (cmd.type === 'queue-move-to') {
            // Dashboard drag-and-drop reorder (v3.9.17 queue
            // mirror): move one queue item to a target index.
            // Crossing the divider is a rotation change.
            state.queue.moveTo(cmd.queueId, cmd.index);
            saveQueueSession();
            refreshQueue();
        } else if (cmd.type === 'queue-remove') {
            // Dashboard Tonight's Rotation remove (v3.9.17 queue
            // mirror). If the song on stage is removed, stop it.
            const wasPlaying = state.queue.state.nowPlaying === cmd.queueId;
            const removedItem = state.queue.state.queue.find(q => q.queueId === cmd.queueId);
            state.queue.remove(cmd.queueId);
            // A manual delete takes the item's history entry
            // with it (organic clears send no such event).
            if (removedItem) sendHistoryEvent('manual-delete', removedItem);
            saveQueueSession();
            refreshQueue();
            if (wasPlaying) {
                // Dec 6, 2026: stopping the song on stage from
                // the dashboard fades it out first, like the
                // player's own Stop.
                await stopPlaybackWithFade();
                state.current = null;
                $('nowLine').textContent = 'Nothing playing';
            }
        } else if (cmd.type === 'queue-mark-sung') {
            // Dashboard Tonight's Rotation Sung checkbox (v3.9.17
            // queue mirror): mark one queued song sung. Marking
            // sung is an organic clear: the item's history entry
            // (written at attach time) stays untouched.
            const wasPlaying = state.queue.state.nowPlaying === cmd.queueId;
            const res = state.queue.markSung(cmd.queueId);
            saveQueueSession();
            refreshQueue();
            if (res && wasPlaying) {
                // The song on stage was marked sung: stop it and
                // let the host start the next one. Dec 6, 2026:
                // the stop fades out first, like the player's
                // own Stop.
                await stopPlaybackWithFade();
                state.current = null;
                $('nowLine').textContent = 'Nothing playing';
            }
        } else if (cmd.type === 'queue-change-file') {
            // Dashboard track picker pick (v3.9.17 Change file):
            // swap the karaoke track attached to a queued song.
            // The singer, pitch, rotation, and position are kept.
            // Dec 7, 2026 (Bruce): this path now matches the
            // player's own change-track picker (applyChangeFile)
            // exactly. The swap is metadata-only, even when the
            // edited item is the one ON STAGE: the performance
            // keeps the file it started with and plays to its
            // end, undisturbed (the old code stopped it and
            // restarted it from the new file mid-song), while
            // the queue item and its history entry carry the new
            // track from now on. The swap itself is light (four
            // fields, one history event, one sync), so nothing
            // here can jank playback; the one heavier consequence
            // for a NON-playing item is the rewarm, which paces
            // itself in yielding slices while a song is on stage
            // (see rewarmChangedFile), per the settled
            // change-track rule that the playing track has
            // absolute priority.
            const item = state.queue.state.queue.find(q => q.queueId === cmd.queueId);
            if (item) {
                item.trackId = cmd.trackId;
                item.artist = cmd.artist;
                item.title = cmd.title;
                item.kind = cmd.kind || 'cdg';
                // The history entry follows the new track (same
                // entry, keyed by queueId).
                sendHistoryEvent('track-changed', item, state.libraryById.get(String(cmd.trackId)));
                saveQueueSession();
                refreshQueue();
                syncNow();
                // If the edited item is the one on stage, the
                // swap is record-only: no reload, and no warm
                // work aimed at the item being performed (the
                // same on-stage test applyChangeFile uses).
                // Otherwise re-aim any stale prefetch / warm
                // cache at the new track, exactly as the
                // player's picker does.
                const onStage = !!((state.current && state.current.item === item) ||
                    (state.queue && state.queue.state && state.queue.state.nowPlaying === item.queueId));
                if (!onStage) rewarmChangedFile(item);
                setStatus('Changed the file for ' + (item.singer || 'the singer') + ' to ' + cmd.title + '.');
            }
        } else if (cmd.type === 'queue-move-boundary') {
            // Dashboard rotation divider arrows (v3.9.17 queue
            // mirror): move the Next Rotation line up or down.
            state.queue.moveBoundary(cmd.direction);
            saveQueueSession();
            refreshQueue();
        } else if (cmd.type === 'queue-move-boundary-to') {
            // Dashboard rotation divider drag-and-drop (v3.9.17
            // queue mirror): move the Next Rotation line to just
            // above the queue item at the given index.
            state.queue.moveBoundaryTo(cmd.index);
            saveQueueSession();
            refreshQueue();
        } else if (cmd.type === 'queue-edit') {
            // Dashboard edit modal (v3.9.17 queue mirror): edit a
            // queued song's singer/artist/title/pitch. The track
            // itself does not change; Change file does that.
            const item = state.queue.state.queue.find(q => q.queueId === cmd.queueId);
            if (item) {
                item.singer = cmd.singer;
                item.artist = cmd.artist;
                item.title = cmd.title;
                item.pitch = cmd.pitch || 0;
                saveQueueSession();
                refreshQueue();
            }
        } else if (cmd.type === 'queue-clear') {
            // Dashboard Clear Rotation (v3.9.17 queue mirror).
            // If a song is on stage, stop it (Dec 6, 2026: with
            // the host Stop fade, like the player's own Stop).
            const wasPlaying = !!state.queue.state.nowPlaying;
            state.queue.clear();
            saveQueueSession();
            refreshQueue();
            if (wasPlaying) {
                await stopPlaybackWithFade();
                state.current = null;
                $('nowLine').textContent = 'Nothing playing';
            }
        } else if (cmd.type === 'sung-clear') {
            // Dashboard Clear sung list (POST /api/sung/clear):
            // the server emptied the shared file's sung list at
            // command time; empty this player's own list and
            // push at once, so the next sync carries the empty
            // list instead of writing the old entries back into
            // the file (and the dashboard's Sung Tonight). The
            // queue itself, the rotation and the stage are
            // untouched, and nothing in the player renders the
            // sung list, so there is nothing to re-render.
            state.queue.clearSung();
            saveQueueSession();
            syncNow();
        } else if (cmd.type === 'ticker') {
            if (cmd.enabled !== undefined) await saveSetting('tickerEnabled', !!cmd.enabled);
            if (cmd.text !== undefined) await saveSetting('tickerText', cmd.text);
            if (cmd.includeNext !== undefined) await saveSetting('tickerIncludeNext', !!cmd.includeNext);
            if (cmd.count !== undefined) await saveSetting('tickerCount', cmd.count);
            if (cmd.size !== undefined) await saveSetting('tickerSize', cmd.size);
            if (cmd.speed !== undefined) await saveSetting('tickerSpeed', cmd.speed);
            if (cmd.format !== undefined) await saveSetting('tickerFormat', cmd.format);
            applySettingsToUI();
        } else if (cmd.type === 'filler') {
            fillerStartSource = 'dashboard command';
            if (cmd.on && applyingBootBatch) {
                fillerLog('queued start', 'reason=a dashboard Start filler command was queued while the player was closed; it is starting now the player is open; filler=' + fillerKindForLog());
            }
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
                    fillerStopReason = 'dashboard command (filler source change)';
                    await fadeOutFiller();
                    fillerStartSource = 'dashboard command (filler source change)';
                    await startFillerTrack();
                    fillerStartSource = '';
                }
            }
        } else if (cmd.type === 'filler-volume') {
            // Dashboard filler volume slider (v3.9.28). The
            // volume is 0..1, validated server-side. It is a
            // global setting, so the player's own slider shows
            // the same value. Re-apply at once so filler that
            // is already playing changes volume live; karaoke
            // volume is untouched.
            const v = Number(cmd.volume);
            if (isFinite(v)) {
                await saveSetting('fillerVolume', Math.max(0, Math.min(1, v)));
                applySettingsToUI();
                applyGain();
                applySpotifyVolume();
                applyFillerGain();
            }
        } else if (cmd.type === 'filler-auto') {
            // Dashboard auto music toggle (v3.9.12). Turning it
            // on while the filler is on and no singer is singing
            // fills the gap at once. v3.9.56: a configured source
            // is enough too, the mode is armed on the way, so
            // flipping Auto start on from the dashboard fills an
            // idle gap without a Start Filler push first.
            await saveSetting('autoMusic', !!cmd.on);
            applySettingsToUI();
            // v3.9.57: karaokeBusy (not just state.current) gates
            // the immediate start, and a manual Stop filler latch
            // holds for the rest of the gap: flipping Auto start
            // on does not resurrect a filler the host just
            // stopped, and never starts one over a loading track.
            if (cmd.on && fillerConfigured() && !karaokeBusy() && !state.spotifyFillerPlaying && !state.fillerStopLatch) {
                fillerStartSource = 'dashboard command (filler-auto on)';
                await armFillerMode();
                await startFillerTrack();
                fillerStartSource = '';
            } else if (cmd.on) {
                fillerLog('start skipped', 'reason=' + (!fillerConfigured() ? 'filler is not configured' : (state.fillerStopLatch ? 'stop latch (the host stopped the filler in this gap)' : (karaokeBusy() ? 'karaoke track loaded or loading' : 'Spotify filler already playing'))) + '; source=dashboard command (filler-auto on); filler=' + fillerKindForLog());
            }
        } else if (cmd.type === 'spotify-playlist') {
            // Dashboard Spotify playlist picker (v3.9.12). If the
            // filler is playing from Spotify, it fades out and
            // restarts on the new playlist.
            await saveSetting('spotifyPlaylistId', cmd.playlistId || '');
            applySettingsToUI();
            if (state.filler && state.settings && state.settings.fillerSource === 'spotify') {
                fillerStopReason = 'dashboard command (Spotify playlist change)';
                await fadeOutFiller();
                fillerStartSource = 'dashboard command (Spotify playlist change)';
                await startFillerTrack();
                fillerStartSource = '';
            }
        }
    } catch (e) {
        setStatus('Could not apply a dashboard command: ' + (e && e.message ? e.message : e));
    }
}

async function applyServerCommands(commands) {
    const acked = [];
    // The first batch this player applies was queued while
    // the player was closed: commands are acked as they
    // apply, so whatever is waiting when the link starts
    // waited for the player. The flag lets a dashboard
    // filler start in that batch log itself as a queued
    // start (see applyingBootBatch).
    applyingBootBatch = !serverCommandBatchSeen;
    serverCommandBatchSeen = true;
    try {
        for (const cmd of commands || []) {
            // A command the boot adoption already reflected in
            // the queue this tab adopted (see adoptServerQueueState)
            // is acked without being applied again, so its effect
            // lands exactly once.
            if (cmd.id && adoptedCommandIds.has(String(cmd.id))) {
                adoptedCommandIds.delete(String(cmd.id));
                acked.push(String(cmd.id));
                continue;
            }
            await applyServerCommand(cmd);
            if (cmd.id) acked.push(String(cmd.id));
        }
    } finally {
        applyingBootBatch = false;
    }
    return acked;
}

// Singer requests arrive in the inbox poll as the venue's
// New Requests holding pen (restored Dec 6, 2026): they wait
// in the shared player state for the host, who accepts one
// from the dashboard (picking its track there) or rejects it.
// The player itself never adds a waiting request and never
// acks one away: an entry leaves the pen only through the
// dashboard's accept/dismiss, server-side. A song the host
// accepts is written into the shared queue file by the
// server, and this player adopts that row on the same poll
// (see adoptDirectInsertRows). This stub stays so the poll
// loop's shape and the test hook are unchanged, and it acks
// nothing.
async function applyServerRequests(requests) {
    return [];
}

// New-request indicator (Bruce, Dec 8, 2026): the header
// flashes "You have a new song request!" while the venue's New
// Requests pen is non-empty, and clears when the pen empties
// (the host accepted or dismissed the last one on the
// dashboard). The sync inbox already carries the pending list
// on every poll, so the count here is the pen's size; nothing
// is acked or consumed, the pen is only read. Before the first
// inbox arrives the element keeps its initial hidden state.
// The element keeps its header space while hidden (see
// style.css), so the bar never shifts mid-show.
function updateNewRequestIndicator(requests) {
    const el = $('newRequestAlert');
    if (!el) return;
    el.hidden = !(Array.isArray(requests) && requests.length > 0);
}

// --- Attach-based singer history --------------------------------------
// A queued song's history entry is written when a track is
// ATTACHED to its queue item (an accepted request's picker pick,
// or a track added straight from the library), updated when the
// item's track changes, and removed only when the item is
// manually deleted from the queue. Organic clears (sung to
// completion, marked sung, rotation rollover, whole-queue Clear)
// send nothing, so their entries stay. The event carries the
// item's initials exactly as entered by the singer or the host;
// the player never derives them from the name.
//
// Dec 5, 2026: performances count too. The attach counts the
// performance the item was queued for; when the SAME queue
// item is performed again (a replay, an encore, a later
// session), the player sends a 'performed' event at the moment
// the performance finishes by the player's own sung rule (the
// track end in onTrackEnded, or the 90% auto-mark), and the
// server adds it to the entry's count. See recordPerformance
// in server.js for the counting and dedupe rules.
//
// v3.9.57: the send is NOT fire-and-forget any more. Up to
// v3.9.56 sendHistoryEvent made one POST and swallowed every
// failure, and it silently dropped the event when the link or
// the venue id was not up yet; one lost POST (a network blip,
// the server mid-restart during an install, the first accept
// of a session landing before the link settled) lost the entry
// for good, which is how a fresh accept (Will, Dec 5) reached
// the stage with no history entry while the next accept saved.
// Events now go into a durable outbox: queued in memory,
// mirrored into the library DB so a tab reload cannot lose
// them, and flushed in order with backoff retries until the
// server answers 200. The queue action itself never waits on
// the flush. The server's player-sync backfill remains the
// second net for anything that still slips through.
let historyFlushTimer = null;
let historyFlushRunning = false;
let historyRetryMs = 0;

function persistHistoryOutbox() {
    try {
        const p = DB.setMeta('historyOutbox', JSON.stringify(state.historyOutbox || []));
        if (p && p.catch) p.catch(() => {});
    } catch (e) {}
}

function enqueueHistoryEvent(evt) {
    if (!evt || !evt.queueId || !evt.body) return;
    if (!Array.isArray(state.historyOutbox)) state.historyOutbox = [];
    // Every queued event carries its own identity, minted here
    // and persisted with it, so the flush loop can acknowledge
    // the SPECIFIC event a 200 answers (see flushHistoryOutbox).
    // A newer mutation that replaces this event in the queue
    // gets a fresh id, so the older event's ack can never be
    // mistaken for the newer event's.
    if (!evt.outboxId) {
        evt.outboxId = 'h' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
    }
    // Events belong to one queue item, and a queue item is the
    // queueId AND its singer: queueIds are reused once an item
    // leaves the queue, so coalescing by the id alone could let
    // one singer's pending delete swallow a different singer's
    // attach for a reused id, or a retried attach replace a
    // different singer's event. The server scopes its history
    // upserts the same way (see recordAttachedHistory in
    // server.js).
    const keyOf = (e) => String((e.body && e.body.name) || '').trim().toLowerCase() + '|' + String((e.body && e.body.initials) || '').trim().toLowerCase();
    const sameItem = (e) => e.queueId === evt.queueId && keyOf(e) === keyOf(evt);
    if (evt.type === 'manual-delete') {
        // A manual delete is terminal for the item: an attach, a
        // track change, or a performance report still waiting
        // for it must never land after the delete (the server
        // tombstones the queueId too), so the delete replaces
        // everything queued for the same item.
        state.historyOutbox = state.historyOutbox.filter(e => !sameItem(e));
        state.historyOutbox.push(evt);
    } else if (evt.type === 'performed') {
        // A performance report is never coalesced: each one is
        // a distinct performance carrying its own
        // performanceId (the server dedupes a re-send of the
        // same event), and a later attach must not replace it
        // in place. A pending manual delete for the item
        // swallows it, as for an attach.
        if (state.historyOutbox.some(e => e.type === 'manual-delete' && sameItem(e))) return;
        state.historyOutbox.push(evt);
    } else {
        // A pending manual delete for the item swallows a later
        // attach outright. Otherwise the newest attach /
        // track-changed replaces a pending one for the same
        // item in place (the server upserts, so only the latest
        // state of the item matters).
        if (state.historyOutbox.some(e => e.type === 'manual-delete' && sameItem(e))) return;
        const idx = state.historyOutbox.findIndex(e => (e.type === 'attach' || e.type === 'track-changed') && sameItem(e));
        if (idx >= 0) state.historyOutbox[idx] = evt;
        else state.historyOutbox.push(evt);
    }
    persistHistoryOutbox();
    flushHistoryOutbox();
}

function scheduleHistoryRetry() {
    if (historyFlushTimer) return;
    historyRetryMs = historyRetryMs ? Math.min(historyRetryMs * 2, 30000) : 2000;
    historyFlushTimer = setTimeout(() => {
        historyFlushTimer = null;
        flushHistoryOutbox();
    }, historyRetryMs);
    // A background retry must never be the thing keeping a
    // host process alive on its own. In the browser setTimeout
    // returns a number and this is a no-op; under Node (the
    // test harnesses run this file in a vm) the timer object
    // gets unref'd so a drained test can exit while a retry
    // is still pending.
    if (historyFlushTimer && typeof historyFlushTimer.unref === 'function') historyFlushTimer.unref();
}

async function flushHistoryOutbox() {
    if (historyFlushRunning) return;
    // Not linked yet (early boot): the events stay queued and
    // the flush is retried when the link comes up and on the
    // next event; nothing is dropped for being early.
    if (!state.link || !state.venueId) return;
    if (!Array.isArray(state.historyOutbox) || !state.historyOutbox.length) return;
    historyFlushRunning = true;
    try {
        while (state.historyOutbox.length) {
            const evt = state.historyOutbox[0];
            let res = null;
            try {
                res = await state.link.adminFetch('/api/admin/venues/' + encodeURIComponent(state.venueId) + '/player-history', {
                    method: 'POST',
                    body: JSON.stringify(evt.body)
                });
            } catch (e) { res = null; }
            if (!res || res.status !== 200) {
                scheduleHistoryRetry();
                return;
            }
            // Acknowledge the SPECIFIC event that was sent, not
            // whatever sits at the head now (v3.9.67 Buddy review
            // P1 #4). While this POST was in flight, a newer
            // mutation for the same item could replace the head
            // in place (attach / track-changed) or filter it out
            // and push itself (manual delete); an unconditional
            // shift() here dropped that newer event without ever
            // sending it. If the sent event is no longer queued,
            // it was superseded: ack nothing, and the loop goes
            // on to send the newer event still at the head.
            const ackIdx = state.historyOutbox.findIndex(e => e === evt || (evt.outboxId && e && e.outboxId === evt.outboxId));
            if (ackIdx >= 0) {
                state.historyOutbox.splice(ackIdx, 1);
                historyRetryMs = 0;
                persistHistoryOutbox();
            }
        }
    } finally {
        historyFlushRunning = false;
    }
}

async function restoreHistoryOutbox() {
    try {
        const raw = await DB.getMeta('historyOutbox');
        if (!raw) return;
        const arr = JSON.parse(raw);
        if (!Array.isArray(arr)) return;
        const pending = arr.filter(e => e && e.queueId && e.body);
        if (pending.length) {
            state.historyOutbox = pending;
            flushHistoryOutbox();
        }
    } catch (e) {}
}

function sendHistoryEvent(type, item, track) {
    if (!item || !item.queueId) return;
    const p = window.KaraokePitch ? window.KaraokePitch.clampPitch(item.pitch) : ((typeof item.pitch === 'number' && !isNaN(item.pitch)) ? Math.max(-5, Math.min(5, item.pitch)) : 0);
    const body = {
        type,
        queueId: item.queueId,
        name: item.singer || '',
        initials: item.initials || '',
        artist: item.artist || '',
        title: item.title || '',
        pitch: p,
        singers: item.singers || 1,
        trackId: item.trackId || null,
        filePath: track ? (track.lyrxPath || '') : ''
    };
    if (type === 'performed') {
        // One id per performance, minted at this single emit
        // and carried in the outbox body, so every retry of
        // this event (including after a tab reload) reports
        // the SAME performance and the server counts it once;
        // the next performance of the item mints a fresh id.
        body.performanceId = item.queueId + '@' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    }
    enqueueHistoryEvent({
        type,
        queueId: item.queueId,
        body
    });
}

// --- Change file -------------------------------------------------------------
// v3.9.52: the picker lives HERE now. Up to v3.9.51, "Change
// file" on a queued song asked the DASHBOARD to open its track
// picker (the requestChangeFile round trip through the server
// and the link channel); Bruce works in the player, so the
// dialog opens in this window instead, and the pick applies
// at once. (Dec 5, 2026: the dialog's data source is the
// server's one library file now, not the player's own copy;
// see the searching note above startChangeFileServerSearch.)
// The dashboard can
// still send a queue-change-file command (its own picker, e.g.
// when the host is working in the dashboard), and
// applyServerCommand still handles it. The search prefill is
// the song TITLE ONLY (Bruce had to delete the artist from the
// old artist + title prefill to see the full list), and the Key
// column shows note names via lib/keyname.js.
let changeFileItem = null;
let changeFileSearchTimer = null;

// Weekly sync of the picker's local fallback data (Dec 14,
// 2026 consolidation, Phase 4; Bruce's decision 10: the
// offline fallback stays, with a weekly sync to minimise
// drift). The fallback (lib/picker.js over this player's
// local library copy) serves a search only when the server
// cannot be reached; the copy is stamped whenever it is
// refreshed from the server source, and opening this dialog
// with a stamp older than a week refreshes it in the
// background from the server backup (lib/fallbacksync.js
// merge: the server record wins unless the local copy has
// an edit or an unpushed change on it; nothing is deleted).
// The dialog never waits for the refresh, and the refresh
// never runs while a track is on stage.
const PICKER_FALLBACK_SYNC_KEY = 'karaokePickerFallbackSyncAt';
let pickerFallbackRefreshInFlight = false;

function pickerFallbackSyncStamp() {
    try { return Number(localStorage.getItem(PICKER_FALLBACK_SYNC_KEY)) || 0; } catch (e) { return 0; }
}

function stampPickerFallbackSync() {
    try { localStorage.setItem(PICKER_FALLBACK_SYNC_KEY, String(Date.now())); } catch (e) {}
}

async function maybeRefreshPickerFallback() {
    if (pickerFallbackRefreshInFlight) return;
    if (!FallbackSync || !state.link || typeof state.link.fetchBackup !== 'function') return;
    if (!FallbackSync.isStale(pickerFallbackSyncStamp(), Date.now())) return;
    if (karaokeBusy()) return; // the stage comes first; the next open tries again
    pickerFallbackRefreshInFlight = true;
    try {
        const backup = await state.link.fetchBackup();
        if (!backup || !Array.isArray(backup.library) || !backup.library.length) return;
        const serverTracks = backup.library.map(t => sanitiseTrack(healTrackSource(Object.assign({}, t))));
        const protectedIds = new Set();
        for (const t of state.library) if (t && t.edited) protectedIds.add(String(t.id));
        backupDirtyMap.forEach((entry, id) => protectedIds.add(String(id)));
        const merged = FallbackSync.mergeServerTracks(state.library, serverTracks, protectedIds);
        if (merged.replaced || merged.added) {
            const before = new Map(state.library.map(t => [String(t.id), t]));
            const changed = merged.tracks.filter(t => before.get(String(t.id)) !== t);
            if (changed.length) { try { await DB.putTracks(changed); } catch (e) {} }
            state.library = merged.tracks;
            indexLibrary();
            loadLog('picker fallback library refreshed from the server',
                merged.replaced + ' record(s) updated, ' + merged.added + ' adopted; the local fallback copy is current with the server file');
        }
        stampPickerFallbackSync();
    } catch (e) {
        loadLog('picker fallback library refresh failed', (e && e.message) || String(e));
    } finally {
        pickerFallbackRefreshInFlight = false;
    }
}

function openChangeFileDialog(item) {
    if (!item) return;
    changeFileItem = item;
    maybeRefreshPickerFallback();
    $('changeFileTitle').textContent = 'Change file for ' + (item.singer || 'singer');
    // The dashboard picker's subtitle line, in its change-file
    // form: the song this dialog is about ("artist - title").
    // (The request-mode subtitle also carries pitch and singer
    // count; a queued song's file swap has neither to show.)
    $('changeFileSub').textContent = (item.artist ? item.artist + ' - ' : '') + (item.title || '');
    $('changeFileSearch').value = item.title || '';
    renderChangeFileList();
    $('changeFileDialog').showModal();
}

// Playback-safe searching (v3.9.60, Bruce live Dec 5 2026):
// opening this dialog while a singer was performing made the
// song skip. The search was the load: every open and every
// keystroke ran a fresh filter copy of the whole library
// (373k records) plus a linear scan, all in one synchronous
// block on the main thread the CDG render loop (tick) shares,
// and a query with few matches scans to the very end. Bruce's
// ruling: the playing track is the priority and the picker
// does not need to be instantaneous, so while a karaoke track
// is on stage (karaokeBusy) the scan runs through the
// chunked twins in lib/picker.js (Picker.searchChunked /
// Picker.versionsChunked: the dashboard's own matching rules,
// identical results) in small yielding slices and the
// results paint when the scan completes; the status line
// shows a plain "Searching..." meanwhile. When nothing is
// playing, the search runs synchronously at full speed,
// exactly as before. A generation counter supersedes an
// in-flight throttled scan whenever a newer search starts, so
// stale results never paint over fresher ones.
//
// Dec 5, 2026 (one server library file): the local scan is no
// longer this dialog's data source at all. Bruce's ruling is
// that both pickers read ONE library file on the server, so
// the dialog now asks the server's library-search endpoint,
// the exact request the dashboard picker makes, and paints
// the rows it returns: a track changed on either side is in
// that file (player edits write through per record, see
// pushTrackToServer) and shows in both pickers at once. The
// search is a server round-trip, so there is no 373k-record
// scan on this thread in any state, playing or idle, and the
// v3.9.60 throttling requirement is satisfied by there being
// no local scan to throttle; the status line shows
// "Searching..." while the request is out. The local library
// survives as the fallback for that search only when the
// server cannot be reached (or has no library file for the
// venue yet): the fallback is logged to Load Diagnostics so
// the divergence is visible, and when it runs during
// playback it still runs through the yielding chunked twins,
// exactly as v3.9.60 built them.
const CHANGE_FILE_SEARCH_CHUNK = 2000;
let changeFileSearchGen = 0;
let changeFileVisibleCache = null; // {library, tracks}
let changeFileFallbackReason = '';

// The dialog's searchable set (everything but audio-only
// tracks), rebuilt only when the library array itself is
// replaced, not on every keystroke. Fallback searches only:
// the server search filters on the server.
function changeFileVisibleTracks() {
    if (changeFileVisibleCache && changeFileVisibleCache.library === state.library) {
        return changeFileVisibleCache.tracks;
    }
    const tracks = state.library.filter(t => t.kind !== 'audio');
    changeFileVisibleCache = { library: state.library, tracks };
    return tracks;
}

// One library-search row from the server, in the track shape
// the results table and applyChangeFile read. The row's field
// names are the endpoint's (trackId, album, key, timeMs);
// everything else lines up with a library record. A row whose
// track is not in the local library (added on another machine,
// not yet restored here) still picks fine: applyChangeFile
// only needs the id, artist, title and kind, and the load
// path resolves the rest when the song is played.
function pickerRowToTrack(row) {
    return {
        id: row.trackId,
        artist: row.artist || '',
        title: row.title || '',
        lyrxAlbum: row.album || '',
        lyrxPitchKey: (row.key === undefined || row.key === null) ? '' : row.key,
        keyMode: row.keyMode || '',
        durationMs: (typeof row.timeMs === 'number') ? row.timeMs : -1,
        kind: row.kind || '',
        corrupted: row.corrupted ? {
            at: row.corruptedAt || undefined,
            reason: row.corruptedReason || '',
            kind: row.corruptedKind || undefined,
            lastCheckedAt: row.corruptedLastCheckedAt || undefined
        } : undefined
    };
}

// The primary search: the server's library-search, the same
// request the dashboard picker makes (free text in q, or the
// exact versions of the queued song when the field is empty,
// current track pinned first). The generation counter
// supersedes a slow answer whenever a newer search starts, so
// stale rows never paint over fresher ones.
function startChangeFileServerSearch(query) {
    const gen = ++changeFileSearchGen;
    const item = changeFileItem;
    $('changeFileStatus').textContent = 'Searching...';
    let qs;
    if (query) {
        qs = 'q=' + encodeURIComponent(query);
    } else {
        qs = 'mode=versions&artist=' + encodeURIComponent(item ? item.artist || '' : '') +
            '&title=' + encodeURIComponent(item ? item.title || '' : '');
        if (item && item.trackId) qs += '&trackId=' + encodeURIComponent(item.trackId);
    }
    const url = '/api/admin/venues/' + encodeURIComponent(state.venueId) + '/library-search?' + qs;
    state.link.adminFetch(url).then(res => {
        if (gen !== changeFileSearchGen) return;
        const data = res && res.data;
        if (res && res.status === 200 && data && data.backup) {
            changeFileFallbackReason = '';
            renderChangeFileList((data.items || []).map(pickerRowToTrack));
            return;
        }
        const reason = (!res || res.status === 0 || !data) ? 'the server did not answer'
            : (data.backup === false ? 'the server has no library file for this venue yet'
            : 'the server search failed (HTTP ' + res.status + ')');
        changeFileLocalFallback(query, gen, reason);
    }).catch(() => {
        if (gen !== changeFileSearchGen) return;
        changeFileLocalFallback(query, gen, 'the server did not answer');
    });
}

// The server search could not serve this query, so this one
// search runs against the player's local library copy. The
// fallback is logged once per distinct reason (Load
// Diagnostics is the record that the rows on screen may be
// stale), then the local search itself follows the playback
// rule: yielded slices while a track is on stage, synchronous
// when idle.
function changeFileLocalFallback(query, gen, reason) {
    if (reason !== changeFileFallbackReason) {
        changeFileFallbackReason = reason;
        loadLog('picker search fell back to local library', reason +
            '; showing the player copy for this search, which may be stale');
    }
    changeFileLocalSearch(query, gen);
}

// A search of the local library copy under an existing
// generation: the fallback path, and (when the player has no
// server link at all) the only path. While a karaoke track
// is on stage the scan runs through the chunked twins in
// lib/picker.js in small yielding slices; when nothing is
// playing it runs synchronously at full speed.
function changeFileLocalSearch(query, gen) {
    const item = changeFileItem;
    if (!karaokeBusy()) {
        const results = query
            ? Picker.search(state.library, query)
            : (item ? Picker.versions(state.library, item.artist || '', item.title || '', item.trackId || '') : []);
        if (gen === changeFileSearchGen) renderChangeFileList(results);
        return;
    }
    $('changeFileStatus').textContent = 'Searching...';
    const opts = {
        chunkSize: CHANGE_FILE_SEARCH_CHUNK,
        isCancelled: () => gen !== changeFileSearchGen
    };
    const scan = query
        ? Picker.searchChunked(changeFileVisibleTracks(), query, opts)
        : Picker.versionsChunked(changeFileVisibleTracks(),
            item ? item.artist || '' : '', item ? item.title || '' : '',
            item ? item.trackId || '' : '', opts);
    scan.then(results => {
        if (results === null || gen !== changeFileSearchGen) return;
        renderChangeFileList(results);
    }).catch(() => {
        // Never leave the dialog stuck on "Searching...".
        if (gen === changeFileSearchGen) {
            $('changeFileStatus').textContent = 'Search failed. Try different words.';
        }
    });
}

function startChangeFileThrottledSearch(query) {
    const gen = ++changeFileSearchGen;
    changeFileLocalSearch(query, gen);
}

// Dec 5, 2026: the results render as a TABLE in the admin
// dashboard track picker's layout (Bruce prefers it): one row
// per track, columns Artist, Title, Album, Key, Time, one
// click on a row picks it. The styling is the player's dark
// theme (index.html), not the dashboard's colors. A corrupt
// zip carries the dashboard's red Corrupted badge (in the
// dark palette) instead of the old "(corrupted zip)" suffix,
// and stays clickable (v3.9.57: marked, not blocked).
//
// Dec 5, 2026 (parity pass): Bruce live-checked the dialog
// against the dashboard picker and it still was not the same,
// so the SEARCH now runs the dashboard's own rules too, via
// lib/picker.js (the server library-search semantics): folded
// terms matched against the folded artist + title only, the
// exact versions of the song (current track pinned first)
// when the field is cleared, only playable tracks (no
// missing files, no KCP streaming, no audio-only), capped at
// 50 rows, and the time cell rounds like the dashboard's
// fmtPickerTime. The empty state is the dashboard's in-table
// row, and there is no result-count line, as in the
// dashboard. (Dec 5, 2026, later the same day: Bruce closed
// the data-source split this paragraph used to defend. The
// dialog searched the player's own live library then; it now
// searches the server's one library file through the same
// library-search endpoint as the dashboard, so both pickers
// return the same rows from the same data at the same
// moment. The local library is the logged fallback only, see
// the searching note above startChangeFileServerSearch.)
//
// The optional `precomputed` argument carries the results of
// an asynchronous search (the server round-trip, or a
// throttled chunked scan of the local fallback): a call
// without results starts the search and returns, and the
// search calls back in with the array when it lands.
function renderChangeFileList(precomputed) {
    const item = changeFileItem;
    const query = $('changeFileSearch').value.trim();
    const versionsView = !query;
    if (!Array.isArray(precomputed)) {
        // No results in hand: ask the server's library file
        // first, the one file both pickers read. With no
        // server link at all, the local copy is the only
        // source: while a karaoke track is on stage the scan
        // goes to the throttled scanner, which calls back in
        // with the results; otherwise supersede any in-flight
        // scan and search synchronously. (The debounced input
        // listener passes no argument, so it takes this path
        // too.)
        if (state.link && typeof state.link.adminFetch === 'function' && state.venueId) {
            startChangeFileServerSearch(query);
            return;
        }
        if (karaokeBusy()) { startChangeFileThrottledSearch(query); return; }
        changeFileSearchGen++;
    }
    const results = Array.isArray(precomputed) ? precomputed
        : versionsView
            ? (item ? Picker.versions(state.library, item.artist || '', item.title || '', item.trackId || '') : [])
            : Picker.search(state.library, query);
    const list = $('changeFileList');
    if (!results.length) {
        list.innerHTML = PickerUi.emptyHtml('player',
            'No tracks match. Try different words, or dismiss the request.');
        // The dashboard's versions-empty status, in this
        // dialog's own form: this dialog works on a song
        // already in the queue, so there is nothing to send
        // anywhere. The search view leaves the status blank,
        // as the dashboard's search does.
        $('changeFileStatus').textContent = versionsView
            ? 'No version of this song is in the library. Try the search.'
            : '';
        return;
    }
    $('changeFileStatus').textContent = '';
    // The rows are the shared picker component's
    // (lib/pickerui.js, Dec 14, 2026 consolidation, Phase 4):
    // the dashboard picker renders its light theme and this
    // dialog the dark theme from the one component, so the
    // two surfaces cannot drift apart again. Row clicks bind
    // by data-trackid after the render (the dashboard's own
    // pattern); the Recheck control on a corrupted row binds
    // by data-recheck (see onPickerRecheckClick).
    list.innerHTML = PickerUi.rowsHtml(results, 'player', { recheck: true });
    list.querySelectorAll('tr[data-trackid]').forEach(row => {
        const track = results.find(t => String(t.id) === row.getAttribute('data-trackid'));
        if (track) row.addEventListener('click', () => applyChangeFile(track));
    });
    list.querySelectorAll('button[data-recheck]').forEach(btn => {
        const track = results.find(t => String(t.id) === btn.getAttribute('data-recheck'));
        if (track) btn.addEventListener('click', (ev) => onPickerRecheckClick(ev, btn, track, results));
    });
}

// The Recheck control on a corrupted row in this dialog: a
// marked row carries the control next to its badge, because
// until it existed this dialog (the surface a host actually
// opens for a problem track, mid-show, from the queue) could
// only SHOW the verdict, and the one Recheck in the player
// hid in the Library panel's list row and Edit form. The
// button does not attach the track: its click stops before
// the row's own click handler. The recheck runs on the local
// library record, never on the stripped picker row (see
// recheckPickerRowTrack); with no local record it reports
// that instead of inventing a verdict.
async function onPickerRecheckClick(ev, recheckBtn, track, results) {
    if (ev && ev.stopPropagation) ev.stopPropagation();
    recheckBtn.disabled = true;
    recheckBtn.textContent = 'Checking...';
    let ok = false;
    let noLocal = false;
    try {
        if (typeof recheckPickerRowTrack === 'function') {
            const local = (state.libraryById && track.id)
                ? (state.libraryById.get(track.id) || state.libraryById.get(String(track.id)))
                : null;
            noLocal = !local;
            if (local) ok = await recheckPickerRowTrack(track);
        }
    } catch (e) {}
    const label = (track.artist ? track.artist + ' - ' : '') + track.title;
    const msg = noLocal
        ? 'Recheck needs ' + label + ' in this player\'s local library: it is only in the server file here, and only the local record can read the file from the drive.'
        : (ok
            ? 'Recheck passed: ' + label + ' reads clean, the mark is cleared.'
            : 'Recheck failed: ' + label + ' is still marked. ' + (track.corrupted ? (track.corrupted.reason || '') : ''));
    // Repaint the rows in hand (a cleared mark loses its
    // badge and button at once), then put the verdict in the
    // dialog's own status line, the one the host is looking
    // at.
    renderChangeFileList(results);
    $('changeFileStatus').textContent = msg;
    if (typeof setStatus === 'function') setStatus(msg);
}

function applyChangeFile(track) {
    const item = changeFileItem;
    changeFileItem = null;
    $('changeFileDialog').close();
    if (!item || !track) return;
    // The attach itself is instant and metadata-only, even
    // while a singer is on stage (v3.9.60): the queue item
    // points at the new track and the history entry follows
    // it. Nothing is read, inflated, or decoded here.
    // PR 3: a row with no track yet is being ATTACHED (its
    // dark-orange unattached state clears below); a row that
    // already had a track is a track change. The history
    // event matches: 'attach' creates the entry for a first
    // attach, 'track-changed' follows an existing one (both
    // upsert server-side, keyed by queueId, the same shape
    // the dashboard's queue-change-file path produces).
    const wasUnattached = (typeof isUnattachedItem === 'function') ? isUnattachedItem(item) : !item.trackId;
    item.trackId = track.id;
    item.artist = track.artist;
    item.title = track.title;
    item.kind = track.kind;
    if (wasUnattached) sendHistoryEvent('attach', item, track);
    else sendHistoryEvent('track-changed', item, track);
    if (typeof saveQueueSession === 'function') saveQueueSession();
    renderQueue();
    syncNow();
    // If the edited item is the one on stage, the attach is
    // record-only: the performance keeps the file it started
    // with and nothing reloads under the singer. (The old code
    // restarted the singer on the new file here. That block
    // never actually ran: its wasPlaying test compared the
    // item OBJECT against the queue's nowPlaying, which is a
    // queueId STRING, so it was always false, and the syncNow()
    // call above it threw because syncNow was never defined.
    // The restart is now removed on purpose, per the attach
    // spec, not by accident.)
    const onStage = !!((state.current && state.current.item === item) ||
        (state.queue && state.queue.state && state.queue.state.nowPlaying === item.queueId));
    if (!onStage) rewarmChangedFile(item);
    setStatus('Changed the file for ' + (item.singer || 'the singer') + ' to ' + (track.artist ? track.artist + ' - ' : '') + track.title + '.');
}

// The one expensive consequence of a change-track (v3.9.60):
// if the edited item is what plays next, the warm cache and
// the in-flight prefetch still hold the OLD track for it (both
// are keyed by queueId), so the singer's Play would discard
// them and pay a cold drive read and decode. Discard the stale
// warm work and re-aim the prefetch at the new track. The
// re-warm itself runs through buildWarmCache, which paces its
// phases in yielding slices while a song is on stage, so it
// makes steady progress alongside the performance and
// completes when it completes; it does NOT wait for the song
// to end. When nothing is playing, the re-aim and the warm
// run at full speed, exactly as any queue change does today.
function rewarmChangedFile(item) {
    if (nextPrefetch && nextPrefetch.queueId === item.queueId &&
        nextPrefetch.trackId !== item.trackId) {
        invalidateNextPrefetch('the file for the next singer changed');
    }
    if (warmCache && warmCache.queueId === item.queueId &&
        warmCache.trackId !== item.trackId) {
        loadLog('next-track prefetch discarded', 'the file for the next singer changed');
        warmCache = null;
    }
    maybePrefetchNext();
}

// --- Edit singer (v3.9.52) ---------------------------------------------------
// The pencil button on a queue row: fix a singer's name, or set
// the initials the rotation uses for them, without removing and
// re-adding the song. Initials ride along in the server sync
// (syncBody) so the dashboard mirror shows the same ones;
// blank initials clear back to the dashboard's name-derived
// default.
let editSingerItem = null;

function openEditSingerDialog(item) {
    if (!item) return;
    editSingerItem = item;
    $('editSingerName').value = item.singer || '';
    $('editSingerInitials').value = item.initials || '';
    $('editSingerDialog').showModal();
    $('editSingerName').focus();
    $('editSingerName').select();
}

function saveEditSinger() {
    const item = editSingerItem;
    editSingerItem = null;
    $('editSingerDialog').close();
    if (!item) return;
    item.singer = $('editSingerName').value.trim();
    item.initials = $('editSingerInitials').value.trim().toUpperCase();
    saveQueueSession();
    refreshQueue();
    syncNow();
}

// Filler music: when filler mode is on, play background music
// in the gaps between songs. Local filler plays audio files
// from the filler folder (v3.9.12) on its own audio path (the
// filler deck); it is never in the queue and never marked
// sung, and it does NOT fall back to audio tracks from the
// karaoke library, because audio-only files are not karaoke
// tracks. "Filler current" is the local test: the deck is
// sounding (or, for the length of onTrackEnded's filler
// branch, the pseudo item the deck's end-of-file flow
// presents to it; see onFillerDeckEnded). The Spotify filler
// has its own flag (state.spotifyFillerPlaying); callers
// check both, as they always have.
function isFillerCurrent() {
    if (state.fillerDeck) return true;
    return !!(state.current && state.current.item &&
        String(state.current.item.queueId || '').indexOf('filler-') === 0);
}

// v3.9.57: is a karaoke track occupying the stage in ANY part of
// its cycle: loading (an in-flight load counts from the moment
// Play is pressed), loaded/cued, playing, or paused? The filler
// auto-start gates used to test only state.current, which is
// assigned at the END of a load (finishLoad), so the whole load
// window (fade-out, drive read, unzip, decode: 6-27 s on the
// host's external drive) looked exactly like an idle gap and an
// automatic start could fire into it, fight the load, and leave
// filler playing that Stop could not kill (Bruce live, Dec 5
// 2026). Every automatic filler start now gates on this.
function karaokeBusy() {
    if (state.loadingQueueId) return true;
    if (!state.current) return false;
    // Busy means the current track is a karaoke track. The
    // test is the pseudo-item shape, not isFillerCurrent():
    // during the silence-onset overlap the local deck is
    // sounding (isFillerCurrent() true) while a karaoke track
    // is still loaded and playing, and that is busy.
    const cur = state.current;
    const isFillerItem = !!(cur.item && String(cur.item.queueId || '').indexOf('filler-') === 0);
    return !isFillerItem;
}

// Auto music (v3.9.12): the master switch for automatic filler.
// The setting is per venue, like the filler source, but it is
// session-scoped in effect: loadSettings forces it off on
// every load (Auto start loads unchecked), so this only reads
// true after the host checks the box in this session.
function autoMusicOn() {
    return state.settings ? !!state.settings.autoMusic : true;
}

// Filler configured (v3.9.53): the selected filler source can
// actually be attempted. Spotify counts as configured when the
// account is linked (tokens stored); local counts as configured
// when a filler folder handle is stored (attached or not: the
// start retries the restore). Bruce's rule for Auto start: its
// only job is to auto-start filler. When filler is configured, a
// track end must NEVER hand the stage to the next queued karaoke
// track, even when a filler start fails; the queue-advance
// fallback survives only for the no-filler-configured case.
// v3.9.56: configured no longer asks the filler MODE. The mode
// used to gate every automatic start, so a host who had never
// pushed Start Filler got no filler at all with Auto start on
// (Bruce live, Dec 5 2026). The automatic paths now arm the
// mode themselves (armFillerMode) whenever Auto start is on
// and filler is configured, so this test is purely "is there a
// source to start": tokens for Spotify, a stored handle for
// local.
function fillerConfigured() {
    if ((state.settings && state.settings.fillerSource) === 'spotify') {
        return !!state.spotifyTokens;
    }
    return !!fillerHandle;
}

// Filler volume (v3.9.28): the filler level, 0..1, clamped.
// Defaults to 0.5, the same as the karaoke volume. The setting
// is global (one machine, one output), so the dashboard slider and
// the player slider always read the same value.
function fillerVolumeLevel() {
    const v = state.settings ? Number(state.settings.fillerVolume) : NaN;
    return isFinite(v) ? Math.max(0, Math.min(1, v)) : 0.5;
}

// Fade out whichever filler is playing (local track or Spotify)
// and stop it. The ms argument is the fade length: FADE_MS for
// a plain stop, CROSSFADE_MS (v3.9.27) when the next song follows
// the filler. Returns true when something was playing and was
// faded out. A newer fade supersedes this one: the fade returns
// false and the caller must not stop anything, because the newer
// action owns the state now. Concurrent callers share one
// in-flight fade-out, so two of them never both stop the filler.
// (setFiller(true) used to wait this promise out before
// starting; since Dec 7, 2026 it does not, because the wait
// replayed a press made during a stop as a restart when the
// fade landed. Starts during a stop are dropped instead; see
// fillerStopping.)
let fillerFadeOutPromise = null;
async function fadeOutFiller(ms) {
    if (fillerFadeOutPromise) return fillerFadeOutPromise;
    fillerFadeOutPromise = fadeOutFillerInner(ms);
    try {
        return await fillerFadeOutPromise;
    } finally {
        fillerFadeOutPromise = null;
        // Every filler stop runs through here (host stop,
        // track load, Play press, manual file load), including
        // the stops that never touch the mode: refresh the
        // toggle label from the sounding state that just ended.
        if (typeof updateFillerToggleBtn === 'function') updateFillerToggleBtn();
    }
}

async function fadeOutFillerInner(ms) {
    ms = ms || FADE_MS;
    const stopReason = fillerStopReason || 'filler stop requested';
    fillerStopReason = '';
    const playingKind = fillerPlayingKindForLog();
    if (state.spotifyFillerPlaying) {
        const done = await fadeSpotifyTo(0, ms);
        if (!done) {
            fillerLog('stop skipped', 'reason=fade-out superseded by a newer action; filler=' + playingKind);
            return false;
        }
        pauseSpotifyFiller();
        spotifyFadeLevel = 1;
        applySpotifyVolume();
        setFillerStatus('Filler music stopped.');
        fillerLog('stopped', 'reason=' + stopReason + '; filler=spotify');
        return true;
    }
    if (isFillerCurrent()) {
        // The local filler stops on whichever path it is
        // playing on: the deck (its own gain and fade counter)
        // in the player today, or the legacy pseudo item in
        // state.current (the shape onTrackEnded's filler branch
        // is handed for the length of one call, and the shape
        // the extracted-function tests drive). The display
        // clearing below is shared.
        let done;
        const onDeck = !!state.fillerDeck;
        if (onDeck) {
            done = await fadeFillerDeckTo(0, ms);
            if (done) stopFillerDeck();
        } else {
            done = await fadeLocalTo(0, ms);
            if (done) stopPlayback();
        }
        if (!done) {
            fillerLog('stop skipped', 'reason=fade-out superseded by a newer action; filler=' + playingKind);
            return false;
        }
        state.current = null;
        $('nowLine').textContent = 'Nothing playing';
        setNowSubLine('');
        $('lyricsBox').style.display = 'none';
        // v3.9.39: the filler track is over too; tell the singer
        // display so the preview goes back to the background.
        broadcastState();
        broadcastQueue();
        if (!onDeck) {
            // The legacy path faded on the karaoke gain; hand
            // it back at full. (The deck arm already reset its
            // own fade inside stopFillerDeck.)
            fadeLevel = 1;
            applyGain();
        }
        setFillerStatus('Filler music stopped.');
        fillerLog('stopped', 'reason=' + stopReason + '; filler=local file');
        return true;
    }
    return false;
}

// fadeMs (v3.9.27) is the fade-in length: FADE_MS for a plain
// start from silence, CROSSFADE_MS when this filler follows a
// song that just ended.
// forLoadWindow (Dec 6, 2026) is the load-window exception:
// the one start onTrackEnded makes when a song ends while the
// host's cue load for the next singer is still in flight. That
// start fills the gap the load creates, and the load's commit
// point stops it when the cued track takes the stage, so the
// load-in-flight gates below (and their twins in the Spotify
// stage/fire and the local deck start) do not block it. Every
// other caller leaves it off, and a load in flight blocks
// those starts exactly as before.
async function startFillerTrack(fadeMs, forLoadWindow) {
    fillerLog('start requested', 'source=' + fillerSourceForLog() +
        '; filler=' + fillerKindForLog() +
        '; mode=' + (state.filler ? 'on' : 'off') +
        '; configured=' + (fillerConfigured() ? 'yes' : 'no'));
    if (!state.filler) {
        fillerLog('start skipped', 'reason=filler mode is off; source=' + fillerSourceForLog() + '; filler=' + fillerKindForLog());
        return false;
    }
    // v3.9.57: a karaoke load in flight blocks the start too,
    // not just a loaded track: state.current stays null for the
    // whole load, so without the loading test an automatic start
    // fired into the load window (Bruce live, Dec 5 2026). The
    // one exception is the track the silence onset is ending
    // (onsetFire): the onset fires the filler on its own path
    // while that track plays out its last audible seconds, so
    // its still being loaded is the point, not a block. A load
    // in flight for the NEXT track still blocks, onset or not.
    // Dec 6, 2026: the load-window start (forLoadWindow, from
    // onTrackEnded's cue-load branch) is the second exception,
    // for the load that is cueing the NEXT singer after this
    // song's end: that load is the reason the gap exists.
    if ((state.current && !state.current.onsetFire) || (state.loadingQueueId && !forLoadWindow)) {
        fillerLog('start skipped', 'reason=karaoke track ' + (state.current ? 'loaded (' + ((state.current.item && state.current.item.title) || state.current.title || 'unknown title') + ')' : 'loading') + '; source=' + fillerSourceForLog() + '; filler=' + fillerKindForLog());
        return false;
    }
    if (state.spotifyFillerPlaying) {
        fillerLog('start skipped', 'reason=Spotify filler already playing; source=' + fillerSourceForLog() + '; filler=' + fillerKindForLog());
        return false;
    }
    if (state.fillerDeck) {
        fillerLog('start skipped', 'reason=local filler already playing; source=' + fillerSourceForLog() + '; filler=local file');
        return false;
    }
    // Filler start generation (Dec 6, 2026): capture the
    // generation this start belongs to. Every filler stop and
    // stage takeover bumps it (see fillerStartGen); the chain
    // below re-checks the capture at each land-time point, so
    // a stop issued while this start is in flight (restore,
    // pick, decode, staging, the Spotify play call) cancels
    // it instead of the filler starting after the stop.
    const startGen = fillerStartGen;
    // Filler pre-load (Dec 5, 2026): a filler staged during
    // the ending track fires immediately (the play call only);
    // a fire that fails falls through to the cold start below.
    const preloaded = takeFillerPreload();
    if (preloaded) {
        if (await firePreloadedFiller(preloaded, fadeMs, forLoadWindow, startGen)) return true;
        fillerLog('start retry', 'reason=the pre-loaded filler failed to fire; falling back to a cold start; source=' + fillerSourceForLog() + '; filler=' + fillerKindForLog());
    }
    if ((state.settings && state.settings.fillerSource) === 'spotify') {
        return startSpotifyFiller(fadeMs, forLoadWindow, startGen);
    }
    // v3.9.46: the folder handle may be stored but not attached
    // (its permission lapsed at load, or the attach failed
    // transiently at startup while the mode survived the reload).
    // Retry the restore once before giving up, so a song end is
    // not lost to a restore that failed at startup. When there is
    // no stored handle at all (fillerHandle null) there is nothing
    // to restore, and the pick below reports that as before.
    if (!fillerFolderAttached && fillerHandle) {
        await restoreFillerFolder();
    }
    // Local filler: the filler folder only. When no folder is
    // picked (or it holds no audio files), say so instead of
    // playing anything: audio tracks from the library are not
    // filler music any more.
    const file = await pickFillerFolderFile();
    if (!file) {
        fillerLog('start skipped', 'reason=' + (!fillerHandle
            ? 'not configured (no filler folder picked)'
            : (!fillerFolderAttached
                ? 'filler folder not attached (permission needed, use Reconnect)'
                : 'no playable audio files in the filler folder')) +
            '; source=' + fillerSourceForLog() + '; filler=local file');
        setFillerStatus('Pick a filler folder in the player settings to use local filler music.');
        return false;
    }
    // v3.9.57: re-check at land time. The awaits above (folder
    // restore, file pick) can span the moment the host presses
    // Play on a singer; a start that was legitimate when it
    // began must not land on top of the load that began
    // meanwhile. (The onset's ending track is excepted, as at
    // the first gate: the deck landing beside it is the
    // overlap working as intended. The load-window start is
    // excepted the same way: the load it fills is the one in
    // flight, and that load's commit point stops the filler
    // when the cued track takes the stage.)
    // Dec 6, 2026: the generation is re-checked here too: a
    // stop or takeover that landed during the restore/pick
    // cancels the start before it reaches the decode.
    if (startGen !== fillerStartGen) {
        fillerLog('start cancelled', 'reason=a filler stop or stage takeover landed while this start was in flight; source=' + fillerSourceForLog() + '; filler=' + fillerKindForLog());
        return false;
    }
    if ((state.current && !state.current.onsetFire) || (state.loadingQueueId && !forLoadWindow)) return false;
    return playFillerFile(file, fadeMs, undefined, forLoadWindow, startGen);
}

// Whether filler audio is actually sounding right now (the
// local deck or a Spotify track), the same truth the dashboard
// keys its filler button off (its fillerPlaying). Guarded so
// extracted-function test harnesses without isFillerCurrent
// still run this file's button code.
function fillerActuallyPlaying() {
    if (state.spotifyFillerPlaying) return true;
    return typeof isFillerCurrent === 'function' ? isFillerCurrent() : false;
}

// v3.9.36: the playback-controls Start/Stop filler button shows
// the same state as the dashboard button. The label follows the
// filler ACTUALLY SOUNDING (fillerActuallyPlaying), not the
// persisted mode: a stage takeover (Play on a karaoke track, a
// track load) stops the filler through fadeOutFiller without
// turning the mode off, so a mode-keyed label stayed on
// "Stop filler" after the filler had stopped (Dec 7, 2026
// live: the log said the filler stopped, the dashboard button
// correctly read "Start filler", and this button still read
// "Stop filler"). Every path that changes the sounding state
// calls this: setFiller, fadeOutFiller (which every stop path
// runs), the deck start/stop, and the Spotify start/pause.
function updateFillerToggleBtn() {
    const btn = $('fillerToggleBtn');
    if (!btn) return;
    // While a stop is landing the button says so and cannot
    // be pressed back into a start (Dec 7, 2026): the shipped
    // label flipped to Start the moment the mode flipped, a
    // full fade before the music actually stopped, so a
    // second press inside the window read as a fresh start.
    if (fillerStopping) {
        btn.textContent = '■ Stopping filler…';
        btn.disabled = true;
        return;
    }
    btn.disabled = false;
    // The typeof guard keeps extracted-function test harnesses
    // that load this button without the helper working: they
    // fall back to the mode, the pre-fix source.
    const sounding = typeof fillerActuallyPlaying === 'function' ? fillerActuallyPlaying() : !!state.filler;
    btn.textContent = sounding ? '■ Stop filler' : '▶ Start filler';
}

// v3.9.56: arm the filler mode for an automatic start. Bruce's
// rule: the Auto start checkbox alone is enough, the filler
// must start at an idle moment even when the host never pushed
// Start Filler. The automatic paths (track end, Stop, boot,
// the dashboard auto-music toggle) call this when Auto start
// is on and filler is configured, so the mode ends up exactly
// as if the host had pushed the button: persisted, button
// flipped, and every mode-following path (the Spotify helpers,
// the dashboard's filler state) sees it on. Arming is the mode
// only and starts nothing: the caller does the start, so the
// v3.9.53 start / retry shape in onTrackEnded is unchanged.
// setFiller below stays the manual path.
async function armFillerMode() {
    if (state.filler) return;
    state.filler = true;
    await saveSetting('filler', true);
    updateFillerToggleBtn();
    fillerLog('mode armed', 'source=' + fillerSourceForLog() + '; filler=' + fillerKindForLog());
}

// v3.9.12: setFiller is async now, because stopping fades out
// (about 3 s) instead of cutting off. Starting is a manual host
// action: it starts the filler even when singers are waiting,
// filling the gap until the host starts the next singer.
async function setFiller(on) {
    const requestSource = fillerStartSource || 'manual';
    fillerStartSource = requestSource;
    // Dec 7, 2026: a start pressed while a stop is still
    // landing is dropped, never queued behind the stop. The
    // shipped toggle read the already-flipped mode and waited
    // out the fade in the on branch below, so the press fired
    // as a restart the moment the stop completed (Bruce live:
    // the start and the stopped line landed in the same
    // millisecond, and the track resumed). The mode stays
    // off; the host presses Start again once the stop has
    // landed, which for Spotify is when the fade completes.
    if (on && fillerStopping) {
        fillerLog('start skipped', 'reason=a filler stop is still landing; a start pressed during a stop is dropped, not queued; source=' + requestSource + '; filler=' + fillerKindForLog());
        fillerStartSource = '';
        return;
    }
    // The stop's landing window opens now, before the persist
    // below, so a press that lands during it is already gated.
    if (!on) fillerStopping = true;
    state.filler = !!on;
    // v3.9.37: persist the mode, so a tab reload restores it
    // (see the filler setting). Every path that changes the
    // mode goes through here, so the stored value always
    // matches the button.
    await saveSetting('filler', state.filler);
    updateFillerToggleBtn();
    if (state.filler) {
        // Dec 8, 2026: every filler start attempts audio
        // activation (see attemptSpotifyActivation): a start
        // commanded from the dashboard into a tab nobody has
        // clicked in yet can otherwise report playing while
        // the room hears nothing.
        attemptSpotifyActivation('filler start');
        // v3.9.57: turning the filler on by hand is a fresh
        // instruction: it clears the manual-stop latch.
        state.fillerStopLatch = false;
        // Dec 5, 2026: a fresh manual start (this button or
        // the dashboard command, which routes through here)
        // also re-arms the one automatic SDK heal, so a host
        // who asks again after a failed heal gets the heal
        // with the new start.
        spotifyHealAttempted = false;
        // Dec 7, 2026: a start no longer waits out a fade-out
        // in flight. The shipped wait replayed the press when
        // the fade landed, which is exactly how a press during
        // a stop restarted the filler; a start pressed while a
        // stop is landing is dropped at the gate above instead,
        // and once the stop has landed nothing is fading (the
        // faded stop handed the level back at full), so a
        // fresh start proceeds directly.
        // v3.9.57: a karaoke load in flight blocks the immediate
        // start too (the mode still turns on, and the filler
        // takes the gap when that song ends).
        if (!state.current && !state.loadingQueueId && !state.spotifyFillerPlaying) {
            await startFillerTrack();
        } else if (state.spotifyFillerPlaying) {
            fillerLog('start skipped', 'reason=Spotify filler already playing; source=' + requestSource + '; filler=spotify');
        } else if (isFillerCurrent()) {
            fillerLog('start skipped', 'reason=local filler already playing; source=' + requestSource + '; filler=local file');
        } else if ((state.current || state.loadingQueueId) && !isFillerCurrent()) {
            // v3.9.34: a song is loaded (playing or paused), so
            // the filler cannot start over it. The mode is on
            // and the button flips, but nothing audible used to
            // follow and nothing said why: say so, in the status
            // the dashboard shows, so the host knows to finish
            // or clear the song first.
            setFillerStatus('Filler is on, but a song is loaded. Finish or clear the song to hear filler music.');
            fillerLog('start skipped', 'reason=karaoke track loaded; source=' + requestSource + '; filler=' + fillerKindForLog());
        }
    } else {
        // A filler stop cancels a staged pre-load: the host
        // has said no filler, so the staged start is dropped
        // (the latch below is set as usual; the onset, if it
        // still comes, evaluates it as a track end).
        cancelFillerPreload('filler stopped');
        fillerStopReason = requestSource === 'manual' ? 'manual stop' : requestSource + ' (filler off)';
        fillerLog('stop requested', 'reason=' + fillerStopReason + '; filler=' + fillerPlayingKindForLog());
        // v3.9.34: the fade-out runs in the background, it is
        // not awaited here. setFiller is awaited by the poll
        // round (a dashboard filler command), so awaiting a 3 s
        // fade held the whole round, and the sync that tells
        // the dashboard the filler is off, behind the fade; in
        // a background tab the throttled fade stretched that to
        // a minute. The mode is off now; the fade-out finishes
        // the stop on its own.
        // v3.9.57: a manual stop latches. Auto start must not
        // undo it on the same idle moment (the PR #80 arming
        // paths treated mode-off + configured + nothing playing
        // as a fresh gap and restarted the filler the host had
        // just stopped, which is why Stop seemed not to work).
        // The latch clears when a karaoke track ends, when the
        // filler is turned back on by hand, or on reload (boot
        // is a genuine idle moment).
        state.fillerStopLatch = true;
        // The stop also invalidates any filler start still in
        // flight (decoding, staging, waiting on Spotify): it
        // must not produce audio after this stop.
        fillerStartGen++;
        // The fade-out below is the stop (Bruce's ruling,
        // Dec 7 2026: the fade-out stays): it ramps the volume
        // over the fade and pauses when the ramp completes.
        // The landing window closes when the fade-out settles,
        // which is that same moment.
        const stopFade = fadeOutFiller().catch(() => {});
        stopFade.finally(() => {
            fillerStopping = false;
            updateFillerToggleBtn();
        });
        setFillerStatus('Filler music is off.');
    }
    fillerStartSource = '';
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

// The linked account's plan, in the four shapes the
// profile can actually take (v3.9.120). Spotify's February
// 2026 API changes removed product, email and country from
// GET /me for Development Mode apps created after the
// change, and Bruce's developer app was created Dec 3,
// 2026, so his profile will never carry a product field:
// the old gate read that absence as "free" and blocked a
// genuinely Premium account forever (his account line read
// "free account (playback needs Premium)" with no email,
// the /me read having succeeded with display_name only).
// So: 'premium' when Spotify reports Premium; 'free' only
// when Spotify reports a plan that is present and not
// Premium (an explicit report is believed); 'unreported'
// when the profile read fine but carries no plan (do not
// call it free, do not block: the Web Playback SDK refuses
// genuinely free accounts itself, so it is the judge);
// 'unknown' when the profile could not be read at all
// (state.spotifyProfile null), which keeps blocking, with
// its own reason.
function spotifyPlanState() {
    const profile = state.spotifyProfile;
    if (!profile) return 'unknown';
    const product = String(profile.product || '').trim().toLowerCase();
    if (product === 'premium') return 'premium';
    if (product) return 'free';
    return 'unreported';
}

// May the Spotify filler attempt playback? Premium yes;
// unreported yes (the SDK judges); explicitly free and
// unread-profile no.
function spotifyPremiumOk() {
    const plan = spotifyPlanState();
    return plan === 'premium' || plan === 'unreported';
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
            // v3.9.120: the plan suffix names what Spotify
            // actually reported. A blank product is NOT a
            // free account (see spotifyPlanState): it is
            // Spotify not reporting a plan at all.
            const plan = spotifyPlanState();
            line.textContent = 'Linked as ' + (profile.displayName || profile.email || 'Spotify user') +
                (profile.email && profile.displayName ? ' (' + profile.email + ')' : '') +
                ' - ' + (plan === 'premium' ? 'Premium'
                    : plan === 'free' ? 'free account (playback needs Premium)'
                    : 'Spotify did not report a plan');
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
        state.spotifyProfileError = '';
        await DB.setMeta('spotifyProfile', state.spotifyProfile);
        // v3.9.120: the outcome goes in the player log, so a
        // plan problem is diagnosable from the log alone:
        // the product Spotify reported, or that it reported
        // none (the February 2026 Development Mode shape),
        // or, below, that the read failed and why.
        if (state.spotifyProfile.product) {
            loadLog('spotify profile', 'read ok; product=' + state.spotifyProfile.product);
        } else {
            loadLog('spotify profile', 'read ok; product not reported by Spotify, so the plan is unconfirmed and the playback SDK will judge');
        }
    } catch (e) {
        state.spotifyProfile = null;
        state.spotifyProfileError = e && e.message ? e.message : String(e);
        loadLog('spotify profile', 'read failed: ' + state.spotifyProfileError);
    }
    updateSpotifyUI();
}

async function linkSpotify() {
    const clientId = (state.settings.spotifyClientId || '').trim();
    if (!clientId) {
        spotifySetStatus('Enter your Spotify Client ID first (from your Spotify developer app).');
        return;
    }
    // The flow itself is the shared one (KaraokeSpotify.beginLinkFlow,
    // Dec 14, 2026 consolidation): validate, mint the PKCE pair,
    // stash it, navigate. This page keeps its status wording and
    // its config pre-fetch: the redirect URI is server instance
    // config (SPOTIFY_REDIRECT_URI in the server .env), fetched
    // with /api/config, and without it the login cannot work.
    const res = await window.KaraokeSpotify.beginLinkFlow({
        clientId,
        ensureConfig: async () => {
            if (window.KaraokeSpotify && !window.KaraokeSpotify.getRedirectUri() && !serverConfig) {
                await fetchServerVersion();
            }
        }
    });
    if (res.ok) return;
    if (res.reason === 'no-redirect-uri') {
        spotifySetStatus('Spotify is not configured on this server. This installation\u2019s redirect URI should be ' + window.location.origin + '/player/' + ': register it in your Spotify developer app and set SPOTIFY_REDIRECT_URI in the server .env (or set SITE_URL to this address) to match, then reload this page.');
    } else if (res.reason === 'no-crypto') {
        spotifySetStatus('Spotify login needs a secure (HTTPS) page: ' + (res.error && res.error.message ? res.error.message : res.error));
    }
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
    // The token exchange must send the same redirect URI the auth
    // step used: the server-configured one (see linkSpotify). The
    // callback can land before the boot-time config fetch finished,
    // so fetch it now if it is not in yet.
    if (window.KaraokeSpotify && !window.KaraokeSpotify.getRedirectUri() && !serverConfig) {
        await fetchServerVersion();
    }
    try {
        const ex = await window.KaraokeSpotify.exchangeCode({
            clientId, code, verifier,
            redirectUri: window.KaraokeSpotify.getRedirectUri()
        });
        await spotifySaveTokens(window.KaraokeSpotify.tokensFromExchange(ex, ''));
        await refreshSpotifyProfile();
        cleanUrl();
        spotifySetStatus('Spotify account linked.');
        await refreshSpotifyPlaylists();
        // v3.9.33: the link started from the Spotify tester page
        // (the redirect URI is fixed to this page, so Spotify
        // always lands back here). Send the tab back to the
        // tester so Bruce sees the linked account there.
        try {
            if (sessionStorage.getItem('spotify-tester-return')) {
                sessionStorage.removeItem('spotify-tester-return');
                location.href = 'spotify-tester.html';
                return true;
            }
        } catch (e) {}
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
    state.spotifyPlaylists = [];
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
        // v3.9.20: the dashboard reads the playlists from the
        // player sync payload (state.spotifyPlaylists), but the
        // fetch only wrote the module-level list, so the sync
        // always sent an empty list and the dashboard picker
        // showed nothing. Keep both in sync.
        state.spotifyPlaylists = spotifyPlaylists;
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

// The small line under the now line (Dec 5, 2026). While
// filler plays, the now line names the song itself and this
// line, smaller and muted (see #nowSubLine in style.css),
// names where it came from: the Spotify playlist for Spotify
// filler (rendered by onSpotifyPlayerState), 'Filler music'
// for a local filler file (set by finishLoad, which already
// puts the file's name on the now line). Anything that takes
// or clears the stage empties it again.
function setNowSubLine(text) {
    const sub = $('nowSubLine');
    if (!sub) return;
    sub.textContent = text || '';
    sub.hidden = !text;
}

// The Spotify SDK device can only make sound once its
// element has been activated (Spotify's activateElement(),
// meant to be called from a user gesture; see lib/spotify.js).
// The host runs the show from the dashboard, so this tab can
// go a whole night without a gesture of its own, and an
// unactivated filler element sits silent while Spotify's
// servers report it playing (Bruce, Dec 5, 2026: the filler
// "started" at the silence onset but the room heard nothing
// until the karaoke track had fully ended). Arm activation
// on every pointer/key press in this tab instead: the first
// real interaction with the player activates the filler
// element for the rest of the session, independent of the
// karaoke track's lifecycle. Registered once; the handler
// reads state.spotifyPlayer at press time, so presses before
// the SDK connects are simply no-ops.
// Whether this tab has had a real user gesture yet (Dec 8,
// 2026). Before the first gesture, a filler start commanded
// from the dashboard can report playing while the room hears
// nothing: the browser's autoplay rules keep the Spotify
// element (and a suspended local filler context) silent
// until the tab itself is interacted with. Dec 8 live: the
// session's first dashboard-commanded start reported
// "playing confirmed" but was silent for its whole first
// song; after one click in the player tab, later dashboard
// starts sounded at once. This flag flips on the first
// gesture and is what the load log reports, so a silent
// start leaves a diagnosable line instead of a mystery.
let spotifyAudioArmed = false;
let spotifyUnarmedNoteLogged = false;

// Attempt audio activation for a filler start (Dec 8,
// 2026): call the SDK player's activateElement() and resume
// the local filler context, whether or not a gesture is in
// flight, and when the tab has never been interacted with,
// say so in the load log (once per unarmed stretch): the
// start may report playing but stay silent until someone
// clicks or presses a key in this tab. Best-effort
// throughout; a start never fails because activation did.
function attemptSpotifyActivation(context) {
    try {
        if (state.spotifyPlayer && state.spotifyPlayer.activateElement) state.spotifyPlayer.activateElement();
    } catch (e) { /* activation is best-effort */ }
    try { if (fillerCtx && fillerCtx.state === 'suspended') fillerCtx.resume(); } catch (e) {}
    if (!spotifyAudioArmed && !spotifyUnarmedNoteLogged) {
        spotifyUnarmedNoteLogged = true;
        loadLog('filler audio not armed', 'context=' + context + '; no click or keypress in this tab yet, so this start can be silent until the tab is interacted with');
    }
}

let spotifyGestureArmed = false;
function armSpotifyGestureActivation() {
    if (spotifyGestureArmed) return;
    if (typeof document === 'undefined' || !document.addEventListener) return;
    spotifyGestureArmed = true;
    const activate = () => {
        if (!spotifyAudioArmed) {
            spotifyAudioArmed = true;
            loadLog('filler audio armed', 'first click or keypress in this tab; filler audio activation attempted and stays armed for the session');
        }
        if (state.spotifyPlayer && state.spotifyPlayer.activateElement) state.spotifyPlayer.activateElement();
        // The filler deck's context resumes on the same
        // gesture: a click or keypress is what lets a context
        // created earlier actually run.
        try { if (fillerCtx && fillerCtx.state === 'suspended') fillerCtx.resume(); } catch (e) {}
    };
    document.addEventListener('pointerdown', activate);
    document.addEventListener('keydown', activate);
}

// Dec 5, 2026: the SDK self-heal guard. A filler start
// whose staging fails with the SDK load/connect class gets
// ONE automatic heal (see healSpotifySdk) per start chain;
// this flag is what makes it one. It resets when a connect
// succeeds (a later, separate wedge may heal again) and on
// a fresh manual start (setFiller(true): the host asking
// again is a new instruction). The song-end handler's own
// single retry re-enters the start with the flag still set
// after a failed heal, so it can never stack a second heal
// on top of the first.
let spotifyHealAttempted = false;

// The healable failure class: the typed errors the wrapper
// (lib/spotify.js) puts on SDK script-load and connect
// failures. Everything else (not linked, not Premium, an
// empty playlist, a Web API error, a token rejection) keeps
// today's behaviour and never heals; authentication errors
// reach the app as SDK events through onError, not as
// connect() rejections, so they never classify as healable
// either.
function isSdkHealableError(e) {
    return !!(e && typeof e.code === 'string' && e.code.indexOf('SDK_') === 0);
}

// Dec 5, 2026: rebuild the Spotify SDK from scratch after
// a load/connect failure: disconnect the failed wrapper
// (so its half-built Player cannot leak another "Karaoke
// Player Filler" Connect device), drop the app-side player
// and device id, and connect again through the normal
// path. The wrapper's fresh script load is a genuinely
// new fetch now (the failed script element was removed),
// which is the one condition a plain retry never changed
// in Bruce's Dec 5 test: three identical timeouts, dead
// air, only a tab reload recovered. Tokens are untouched:
// the rebuild rides the client's ensureToken() exactly
// like any connect, and a heal failure never clears them.
// Returns true when the rebuilt player is ready.
async function healSpotifySdk(err) {
    const startedAt = Date.now();
    fillerLog('sdk heal start', 'reason=' + (err && err.code ? err.code : 'SDK_ERROR') + '; source=' + fillerSourceForLog());
    const stale = state.spotifyPlayer;
    state.spotifyPlayer = null;
    state.spotifyDeviceId = null;
    if (stale) {
        try { await stale.disconnect(); } catch (e) {}
    }
    try {
        const deviceId = await ensureSpotifyPlayer();
        if (!deviceId) {
            fillerLog('sdk heal failed', 'error=Spotify player is not ready yet');
            return false;
        }
        fillerLog('sdk heal ok', 'stagingMs=' + (Date.now() - startedAt));
        return true;
    } catch (e) {
        fillerLog('sdk heal failed', 'error=' + (e && e.message ? e.message : e));
        return false;
    }
}

async function ensureSpotifyPlayer() {
    armSpotifyGestureActivation();
    if (state.spotifyPlayer && state.spotifyDeviceId) return state.spotifyDeviceId;
    const client = spotifyClient();
    const sdk = window.KaraokeSpotify.createSdkPlayer({
        getOAuthToken: async () => {
            const token = await client.ensureToken();
            return token || '';
        },
        volume: state.volume,
        onReady: (deviceId) => { state.spotifyDeviceId = deviceId; },
        onNotReady: (droppedId) => {
            // Dec 5, 2026: the SDK dropped the device. The
            // wrapper nulled only its own internal id, so
            // without this the fast path above kept handing
            // out the dead state.spotifyDeviceId forever and
            // no start ever reconnected. Clear the app-side
            // pair (only when the dropped id is the one the
            // state holds; a stale wrapper's late event must
            // not clear a newer connection) and log it, so
            // the next start reconnects through the normal
            // path.
            if (!droppedId || (state.spotifyDeviceId && state.spotifyDeviceId !== droppedId)) return;
            const stale = state.spotifyPlayer;
            state.spotifyPlayer = null;
            state.spotifyDeviceId = null;
            if (stale) {
                try { stale.disconnect(); } catch (e) {}
            }
            fillerLog('sdk not ready', 'device dropped, will reconnect on next start; device=' + droppedId);
        },
        onStateChange: onSpotifyPlayerState,
        onError: (msg) => {
            spotifySetStatus('Spotify player: ' + msg);
            // v3.9.120: an account_error is Spotify refusing
            // playback on account grounds. Since an
            // unreported plan now reaches the SDK as the
            // judge (see spotifyPlanState), that refusal is
            // a real verdict and is logged plainly as one,
            // with the plan state that let the start proceed.
            if (String(msg).indexOf('account_error') === 0) {
                fillerLog('playback refused', 'reason=Spotify refused playback on account grounds (' + msg + '); plan=' + spotifyPlanState() + '; filler=spotify');
            }
        }
    });
    const deviceId = await sdk.connect();
    state.spotifyPlayer = sdk;
    // A successful connect re-arms the one automatic heal
    // for the next separate failure (see spotifyHealAttempted).
    spotifyHealAttempted = false;
    return deviceId;
}

// The Spotify status line in the player settings and the
// filler status line show the same message, so a Spotify
// filler failure is visible in the dashboard too (v3.9.12).
function spotifyFillerStatus(text) {
    spotifySetStatus(text);
    setFillerStatus(text);
}

// Stage everything a Spotify filler start needs EXCEPT the
// play call (Dec 5, 2026, split out of startSpotifyFiller for
// the filler pre-load): the token/Premium gates, the SDK
// connect, the playback transfer (silent: it does not start
// playback), shuffle/repeat, and resolving the play spec (the
// playlist's or Liked Songs' URIs, fetched and shuffled).
// Returns { client, deviceId, prevUri, playSpec, label,
// playlistId } or null when the start cannot happen. With
// forPreload set, the land-time re-checks are skipped (a
// karaoke track is SUPPOSED to be playing while the pre-load
// stages; fireSpotifyFiller re-checks at the play call) and
// the skip logs/statuses are suppressed (nothing was asked to
// start yet; the pre-load logs its own cancellation).
async function stageSpotifyFiller(forPreload, forLoadWindow, startGen) {
    if (!state.spotifyTokens) {
        if (!forPreload) {
            fillerLog('start skipped', 'reason=not configured (Spotify account not linked); source=' + fillerSourceForLog() + '; filler=spotify');
            spotifyFillerStatus('Link your Spotify account to use Spotify filler.');
        }
        return null;
    }
    // v3.9.49: the Premium gate reads the cached profile, and a
    // profile fetch that failed transiently at load (or never ran)
    // leaves it null for the session, which used to refuse the
    // filler even though the account is Premium and the tokens
    // are fine. Retry the profile once here before refusing, so
    // a reload after an update does not block the filler on a
    // stale load-time failure.
    if (!state.spotifyProfile) await refreshSpotifyProfile();
    // v3.9.120: the gate splits by plan state, and the log
    // never lumps the reasons again (the old line read "not
    // Premium (or the profile could not be read)"). An
    // explicitly free account blocks as before; a profile
    // that could not be read blocks with the read error
    // named; an unreported plan proceeds and lets the Web
    // Playback SDK judge (it refuses genuinely free
    // accounts itself), with the attempt logged as such.
    const plan = spotifyPlanState();
    if (plan === 'free' || plan === 'unknown') {
        if (!forPreload) {
            if (plan === 'free') {
                fillerLog('start skipped', 'reason=Spotify reports a free account (playback needs Premium); source=' + fillerSourceForLog() + '; filler=spotify');
                spotifyFillerStatus('Spotify playback needs a Premium account.');
            } else {
                fillerLog('start skipped', 'reason=Spotify profile could not be read' + (state.spotifyProfileError ? ': ' + state.spotifyProfileError : '') + '; source=' + fillerSourceForLog() + '; filler=spotify');
                spotifyFillerStatus('The Spotify profile could not be read, so the filler cannot start yet.');
            }
        }
        return null;
    }
    if (plan === 'unreported' && !forPreload) {
        fillerLog('start proceeding', 'note=Spotify did not report a plan for the linked account; the playback SDK will judge; source=' + fillerSourceForLog() + '; filler=spotify');
    }
    // v3.9.41: remember which track the filler stopped on before
    // this start plays anything. A plain play of the same playlist
    // context starts it from the top again, so the restart can
    // replay that track from 0:00 instead of playing a new song;
    // advanceSpotifyFillerIfStale (below) skips past it once the
    // start has taken effect.
    const prevUri = lastSpotifyFillerTrackUri;
    const client = spotifyClient();
    // Dec 5, 2026: the staging body runs through this inner
    // function so a failed attempt can be re-run once after
    // an SDK heal (see the catch below), with every gate and
    // land-time re-check applying to the healed attempt
    // exactly as to the first.
    const attemptStage = async () => {
        const deviceId = await ensureSpotifyPlayer();
        if (!deviceId) {
            if (!forPreload) {
                fillerLog('start skipped', 'reason=Spotify player is not ready yet; source=' + fillerSourceForLog() + '; filler=spotify');
                spotifyFillerStatus('Spotify player is not ready yet.');
            }
            return null;
        }
        await client.transferPlayback(deviceId, false);
        await client.setShuffle(deviceId, true);
        await client.setRepeat(deviceId, 'context');
        // v3.9.57: re-check at land time. Getting here can take
        // seconds (the SDK connect alone can), and this start may
        // have been fired fire-and-forget at boot or from a
        // dashboard toggle; if the host pressed Play on a singer
        // meanwhile, abandon the start instead of landing filler
        // on top of the load. Nothing audible has started yet:
        // the transfer above does not play. (Skipped when
        // staging for the pre-load: a track is playing on
        // purpose then, and the fire re-checks.) The onset's
        // ending track (onsetFire) is excepted at every one of
        // these re-checks, as in startFillerTrack: the fire is
        // supposed to land beside it, on the filler's own path.
        if (!forPreload && startGen !== fillerStartGen) { fillerLog('start cancelled', 'reason=a filler stop or stage takeover landed while the start was staging; filler=spotify'); return null; }
        if (!forPreload && ((state.current && !state.current.onsetFire) || (state.loadingQueueId && !forLoadWindow))) return null;
        const playlistId = state.settings.spotifyPlaylistId || '';
        let label;
        let playSpec = null;
        if (playlistId) {
            // v3.9.47: the filler used to play a playlist by its
            // context_uri, and Spotify replayed the same fixed
            // shuffled order from the top on every restart. The
            // v3.9.41 skip-past-the-stopped-track guard then
            // bounced the filler between the first two tracks of
            // that order: a restart lands on track 1, skips to
            // track 2 only when track 1 is the one it stopped on,
            // and otherwise stays on track 1, so over successive
            // singer gaps the filler heard A, B, A, B, ... and
            // never reached track 3 (measured in a simulation of
            // the v3.9.41 rule: 12 gaps, 2 of 6 tracks heard).
            // The playlist path now works like the Liked Songs
            // path below: fetch the playlist's track URIs and
            // shuffle them client-side on every start, so each
            // restart plays a fresh order and the filler cycles
            // through the whole playlist instead of alternating
            // two songs. The v3.9.41 stale-track guard still runs
            // below and still covers the reshuffle landing on the
            // same track again. When the track list cannot be
            // fetched at all, fall back to the old context play
            // so the filler still starts; when the playlist is
            // empty there is nothing to play, so say so instead
            // of starting a context that cannot play.
            let playlistUris = null;
            try { playlistUris = await client.getPlaylistTrackUris(playlistId); } catch (e) { playlistUris = null; }
            // v3.9.57: the paginated fetch above is the other
            // slow window; same land-time re-check before the
            // play call (skipped while staging a pre-load; the
            // fire re-checks).
            if (!forPreload && startGen !== fillerStartGen) { fillerLog('start cancelled', 'reason=a filler stop or stage takeover landed while the start was staging; filler=spotify'); return null; }
            if (!forPreload && ((state.current && !state.current.onsetFire) || (state.loadingQueueId && !forLoadWindow))) return null;
            if (playlistUris && playlistUris.length) {
                playSpec = { uris: window.KaraokeSpotify.shuffleUris(playlistUris) };
            } else if (playlistUris) {
                if (!forPreload) {
                    fillerLog('start skipped', 'reason=the selected Spotify playlist has no tracks; source=' + fillerSourceForLog() + '; filler=spotify; playlist=' + playlistId);
                    spotifyFillerStatus('No tracks found in that Spotify playlist.');
                }
                return null;
            } else {
                playSpec = { context_uri: 'spotify:playlist:' + playlistId };
            }
            label = spotifyPlaylistName(playlistId) || 'Spotify playlist';
        } else {
            const uris = await client.getLikedTrackUris(50);
            // v3.9.57: same land-time re-check as the playlist
            // path above, before the play call (skipped while
            // staging a pre-load; the fire re-checks).
            if (!forPreload && startGen !== fillerStartGen) { fillerLog('start cancelled', 'reason=a filler stop or stage takeover landed while the start was staging; filler=spotify'); return null; }
            if (!forPreload && ((state.current && !state.current.onsetFire) || (state.loadingQueueId && !forLoadWindow))) return null;
            if (!uris.length) {
                if (!forPreload) {
                    fillerLog('start skipped', 'reason=no Liked Songs found on this Spotify account; source=' + fillerSourceForLog() + '; filler=spotify');
                    spotifyFillerStatus('No Liked Songs found on this Spotify account.');
                }
                return null;
            }
            shuffleArray(uris);
            playSpec = { uris };
            label = 'Liked Songs';
        }
        return { client, deviceId, prevUri, playSpec, label, playlistId };
    };
    try {
        return await attemptStage();
    } catch (e) {
        // Dec 5, 2026: ONE automatic heal for the SDK
        // load/connect failure class, then a hard stop. The
        // heal rebuilds the SDK from scratch (the one thing
        // a plain retry never changed in Bruce's Dec 5 test)
        // and the healed attempt re-runs the whole staging
        // body, so the land-time re-checks above remain the
        // last word before any play call: a karaoke load
        // that began during the heal still abandons the
        // start at the re-check, and a pre-load whose slot
        // was cancelled meanwhile is dropped by the caller's
        // slot checks as usual. A second failure of any kind
        // falls through to the ordinary error path below,
        // exactly as today: the start returns null and the
        // callers produce their usual skipped / dead-air
        // lines. The heal never touches the stop latch.
        if (isSdkHealableError(e) && !spotifyHealAttempted) {
            spotifyHealAttempted = true;
            if (await healSpotifySdk(e)) {
                try { return await attemptStage(); } catch (e2) { e = e2; }
            }
        }
        if (!forPreload) {
            fillerLog('error', 'filler=spotify; error=' + (e && e.message ? e.message : e));
            spotifyFillerStatus('Spotify filler could not start: ' + (e && e.message ? e.message : e));
        }
        return null;
    }
}

// Fire a staged Spotify start: the play call and everything
// that follows it. This is the ONLY step of a Spotify start
// that makes sound, which is why the pre-load stages
// everything else ahead of time. The v3.9.57 land-time
// re-check lives here now, at the play call itself.
async function fireSpotifyFiller(staged, fadeMs, forLoadWindow, startGen) {
    if (!staged) return false;
    const client = staged.client;
    const deviceId = staged.deviceId;
    // Dec 6, 2026: a stop or stage takeover that landed while
    // this start was staging cancels it before the play call
    // (see fillerStartGen).
    if (startGen !== fillerStartGen) {
        fillerLog('start cancelled', 'reason=a filler stop or stage takeover landed before the play call; filler=spotify');
        return false;
    }
    // The onset's ending track (onsetFire) does not block the
    // fire: the SDK device is the filler's own path, and the
    // fire landing while that track plays out its last audible
    // seconds is the overlap working as intended. Any other
    // loaded track, and any load in flight, still block it.
    // Dec 6, 2026: the load-window start (forLoadWindow) is the
    // one exception for a load in flight, as at the stage
    // re-checks: the load it fills is the one in flight.
    if ((state.current && !state.current.onsetFire) || (state.loadingQueueId && !forLoadWindow)) return false;
    // Fade in from silence once playback starts (v3.9.12).
    spotifyFadeLevel = 0;
    applySpotifyVolume();
    try {
        await client.playOn(deviceId, staged.playSpec);
    } catch (e) {
        spotifyFadeLevel = 1;
        applySpotifyVolume();
        fillerLog('error', 'filler=spotify; error=' + (e && e.message ? e.message : e));
        spotifyFillerStatus('Spotify filler could not start: ' + (e && e.message ? e.message : e));
        return false;
    }
    // Dec 6, 2026: the play call is the other window Ken's
    // review flagged: a Stop pressed while it was in flight
    // found spotifyFillerPlaying still false and did nothing,
    // so without this check the filler started after the stop,
    // and the resume below could even kick the SDK after a
    // singer took the stage. The play has already landed on
    // the device, so pause it at once and stand down: no
    // playing flag, no resume, no fade-in, no verify.
    if (startGen !== fillerStartGen) {
        spotifyFadeLevel = 1;
        applySpotifyVolume();
        pauseSpotifyFiller();
        fillerLog('start cancelled', 'reason=a filler stop or stage takeover landed while the play call was in flight; the play had already landed, so the device was paused at once; filler=spotify');
        return false;
    }
    state.spotifyFillerPlaying = true;
    if (typeof updateFillerToggleBtn === 'function') updateFillerToggleBtn();
    state.spotifyPauseIntentional = false;
    state.spotifyLastTrackUri = '';
    // Dec 5, 2026: the play call above is a cloud command, and
    // the 'started' line below proves only that Spotify's API
    // accepted it, not that this tab is making sound. Two
    // things make the filler an independent audio path that
    // does not wait on the karaoke track's lifecycle: kick
    // this tab's device directly with the SDK's own resume()
    // (its local start for the element in this tab), and arm
    // the playing confirmation, so the first SDK state report
    // that shows a track actually playing logs 'filler
    // playing confirmed' (see onSpotifyPlayerState) and the
    // diagnostics can tell command-accepted from really
    // playing. The element activation that resume() needs is
    // armed separately, on user gestures in this tab (see
    // armSpotifyGestureActivation).
    if (state.spotifyPlayer && state.spotifyPlayer.resume) state.spotifyPlayer.resume().catch(() => {});
    state.spotifyPlayConfirmAt = Date.now();
    // Dec 5, 2026: remember the playlist/source name for the
    // small line under the now line; onSpotifyPlayerState puts
    // it there once the SDK reports the song actually playing.
    // Until that first report, the now line below is the
    // fallback (the filler identity, as it has always shown).
    state.spotifyFillerLabel = staged.label;
    fillerLog('started', 'source=' + fillerSourceForLog() + '; filler=spotify; identity=' + staged.label + (staged.playlistId ? '; playlist=' + staged.playlistId : ''));
    fillerLog('audio path', 'filler=spotify; path=Spotify SDK device (its own element in the SDK frame, outside the karaoke Web Audio graph); the karaoke path shares nothing with it, so no karaoke load, play, stop, seek or fade can cut it, and it can sound while a karaoke track plays');
    $('nowLine').textContent = 'Filler music (Spotify): ' + staged.label;
    setFillerStatus('Playing filler (Spotify): ' + staged.label);
    broadcastState();
    // v3.9.34: the fade-in runs in the background, it is not
    // awaited here. startSpotifyFiller is awaited by the poll
    // round (a dashboard filler command), so awaiting a 3 s
    // fade held the whole round, and the sync that tells the
    // dashboard the filler is on, behind the fade; in a
    // background tab the throttled fade stretched that to a
    // minute, the SDK sat at ~0 volume while Spotify reported
    // playing, and the filler looked silent and delayed.
    // Playback is already going; the fade raises it from 0.
    fadeSpotifyTo(1, fadeMs || FADE_MS).catch(() => {});
    // v3.9.34: check in the background that Spotify really is
    // playing on this tab's SDK device (see below); a mismatch
    // is reported in the filler status instead of silence.
    verifySpotifyFillerPlaying(deviceId);
    // v3.9.41: a restart that replayed the track the filler
    // stopped on moves on to the next song instead (below).
    // Fire-and-forget, like the verify above: the filler is
    // already playing, and a slow check must not hold the
    // poll round the way the v3.9.34 fades used to.
    advanceSpotifyFillerIfStale(deviceId, staged.prevUri);
    return true;
}

async function startSpotifyFiller(fadeMs, forLoadWindow, startGen) {
    // Direct callers (the test API, the dashboard poll) may
    // not carry a generation: they belong to the current one.
    if (typeof startGen !== 'number') startGen = fillerStartGen;
    // Dec 8, 2026: automatic starts (the silence onset) reach
    // here without passing setFiller, so the activation
    // attempt lives here too.
    attemptSpotifyActivation('spotify filler start');
    // A local filler track gives way to the Spotify filler.
    if (isFillerCurrent()) {
        fillerStopReason = 'source switch (local filler gives way to Spotify filler)';
        await fadeOutFiller();
    }
    const staged = await stageSpotifyFiller(false, forLoadWindow, startGen);
    if (!staged) return false;
    return fireSpotifyFiller(staged, fadeMs, forLoadWindow, startGen);
}

// v3.9.41: a manual Start Filler after a Stop replayed the track
// that was playing when the filler stopped, from the top, instead
// of playing a new song. Why: startSpotifyFiller played the same
// playlist context again with no offset, and Spotify starts a
// context from the top of its current (shuffled) order, which
// does not reshuffle on a plain play; a paused context likewise
// resumes its current track from 0:00. (Local filler never had
// this: pickFillerFolderFile already excludes the last file
// played.) v3.9.47: the playlist path now reshuffles its own URI
// list on every start, like the Liked Songs path always did, so
// the guard below is now the backstop for a reshuffle landing on
// the same track again, and for the context-play fallback when
// the track list cannot be fetched. After a start, check what
// Spotify is actually playing and, when it is still the track the
// filler stopped on, skip once to the next track in the shuffled
// context. The skip only fires while Spotify reports is_playing
// on that track: just after a start its state can lag a couple of
// seconds, and skipping on a stale paused report could move the
// queue under a play that had not taken effect yet, so a
// not-yet-playing state is retried, not acted on. When a
// different track is already playing, or the state cannot be
// read, playback is left alone. One skip only; a one-track
// playlist wraps to the same track under repeat, and there is
// nothing else to play.
async function advanceSpotifyFillerIfStale(deviceId, prevUri) {
    if (!prevUri) return; // fresh start: no track to move past
    for (let attempt = 0; attempt < 3; attempt++) {
        await new Promise(r => setTimeout(r, attempt === 0 ? 1200 : 1500));
        if (!state.filler || !state.spotifyFillerPlaying) return;
        let playback = null;
        try { playback = await spotifyClient().getPlaybackState(); } catch (e) { return; }
        if (!playback || !playback.item || !playback.item.uri) continue; // state lagging: try again
        if (!playback.is_playing) continue; // play has not taken effect yet: try again
        if (playback.item.uri !== prevUri) return; // already a new song: nothing to skip
        try {
            await spotifyClient().next(deviceId);
            fillerLog('track changed', 'filler=spotify; reason=skipped past the track the filler stopped on; uri=' + prevUri);
        } catch (e) { /* leave playback alone */ }
        return;
    }
}

// v3.9.34: after a Spotify filler start, ask Spotify (in the
// background, never blocking the poll round) what it is actually
// playing on. Spotify can report playing while the sound goes
// nowhere the room hears: the wrong device, or a paused queue.
// When the check finds that, the filler status says so plainly
// (and the dashboard shows it) instead of the filler sitting
// silent with the mode on. When the check itself fails (network,
// token), it stays quiet: the filler is already playing and a
// failed check must not report a problem that is not there.
async function verifySpotifyFillerPlaying(deviceId) {
    await new Promise(r => setTimeout(r, 2000));
    if (!state.filler || !state.spotifyFillerPlaying) return;
    let playback = null;
    try { playback = await spotifyClient().getPlaybackState(); } catch (e) { return; }
    if (!playback) return; // 204: Spotify reports no active playback at all; the SDK state change is still coming
    if (!state.filler || !state.spotifyFillerPlaying) return;
    if (!playback.is_playing) {
        // Spotify's state can lag the SDK by a couple of seconds
        // just after a start: check once more before reporting a
        // pause that is not there.
        await new Promise(r => setTimeout(r, 3000));
        if (!state.filler || !state.spotifyFillerPlaying) return;
        try { playback = await spotifyClient().getPlaybackState(); } catch (e) { return; }
        if (!playback || !playback.is_playing) {
            if (playback) {
                fillerLog('error', 'filler=spotify; error=Spotify filler is paused on Spotify after starting (not playing on this player)');
                spotifyFillerStatus('Spotify filler is paused on Spotify. Press play in Spotify or restart the filler.');
            }
            return;
        }
    }
    const activeId = playback.device && playback.device.id;
    if (activeId && deviceId && activeId !== deviceId) {
        fillerLog('error', 'filler=spotify; error=Spotify is playing on ' + (playback.device.name || 'another device') + ', not on this player tab');
        spotifyFillerStatus('Spotify is playing on ' + (playback.device.name || 'another device') + ', not on this player tab. Transfer playback to Karaoke Player Filler in Spotify.');
    }
}

function pauseSpotifyFiller() {
    if (!state.spotifyFillerPlaying && !state.spotifyPlayer) return;
    const wasPlaying = state.spotifyFillerPlaying;
    state.spotifyPauseIntentional = true;
    state.spotifyFillerPlaying = false;
    // A stopped filler never confirms: drop any armed playing
    // confirmation so a later report cannot log a stale one.
    state.spotifyPlayConfirmAt = 0;
    state.spotifyLastTrackUri = '';
    if (state.spotifyPlayer) state.spotifyPlayer.pause().catch(() => {});
    // Dec 5, 2026: while a song shows, the now line no longer
    // starts with 'Filler music (Spotify)' (the song itself is
    // the line now), so the old prefix test cannot spot the
    // filler display; clear on the playing flag instead, and
    // take the small playlist line with it.
    if (wasPlaying) {
        state.spotifyFillerLabel = '';
        $('nowLine').textContent = 'Nothing playing';
        setNowSubLine('');
    }
    if (typeof updateFillerToggleBtn === 'function') updateFillerToggleBtn();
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
    // v3.9.41: remember every filler track the SDK reports, so a
    // later restart knows which track it stopped on (see
    // lastSpotifyFillerTrackUri). Recorded on every state change,
    // not only on a track change, so the paused track is remembered
    // too: pausing reports the same URI, not a change.
    if (uri) lastSpotifyFillerTrackUri = uri;
    // Dec 5, 2026: the now line names the song Spotify is
    // playing (artist - title, the normal size) and the small
    // line under it names the playlist it came from (Bruce:
    // "display the song being played by spotify and then in
    // smaller text the playlist underneath"). Every report
    // with a named track refreshes both lines, so the first
    // song of a filler run shows too, not only track changes,
    // and the song swaps as the playlist advances. A report
    // with no named track (an ad, or the state not settled
    // yet) leaves the lines alone: before the first named
    // track, the start's fallback line still stands.
    const nowTrackLabel = track ? spotifyTrackLabel(track) : '';
    if (nowTrackLabel) {
        $('nowLine').textContent = nowTrackLabel;
        setNowSubLine(state.spotifyFillerLabel);
    }
    // Filler playing confirmation (Dec 5, 2026): a fire arms
    // state.spotifyPlayConfirmAt; the first report after it
    // that shows a track playing (not paused) is the proof
    // the filler is actually sounding, as opposed to the
    // 'filler started' line at fire time, which only proves
    // Spotify accepted the play command. Logged once per
    // start, with the report's own playback position, so a
    // log can be read as: started at the fire, confirmed
    // playing sinceFireMs later (or never, which is its own
    // diagnosis). A paused report does not confirm and does
    // not disarm: the start may still take effect.
    if (state.spotifyPlayConfirmAt && !s.paused && track && uri) {
        fillerLog('playing confirmed', 'filler=spotify; track=' + (nowTrackLabel || uri) +
            '; position=' + (typeof s.position === 'number' ? (s.position / 1000).toFixed(1) : '?') + 's' +
            '; sinceFireMs=' + (Date.now() - state.spotifyPlayConfirmAt));
        state.spotifyPlayConfirmAt = 0;
    }
    if (uri && state.spotifyLastTrackUri && uri !== state.spotifyLastTrackUri) {
        state.spotifyLastTrackUri = uri;
        fillerLog('track changed', 'filler=spotify; track=' + (track ? spotifyTrackLabel(track) : '') + '; uri=' + uri);
        // Auto music (v3.9.12): a new filler track is just the
        // next song in the gap; the waiting singer starts when
        // the host starts it. Without auto music, a waiting
        // singer is CUED at the track boundary (v3.9.101: cued
        // and paused, never auto-started; the host presses
        // Play), and the filler fades out first instead of
        // cutting off.
        if (!autoMusicOn()) {
            const waiting = state.queue.state.queue.some(x => !x.paused);
            if (waiting) {
                // v3.9.27: filler giving way to the next singer
                // is a song-to-song transition (CROSSFADE_MS).
                fadeOutFiller(CROSSFADE_MS).then(() => loadNowPlaying(false));
            }
        }
        return;
    }
    if (uri) state.spotifyLastTrackUri = uri;
    if (s.paused && !state.spotifyPauseIntentional) {
        // Auto music on: an unexpected pause is just the filler
        // stopping, so resume it and keep filling the gap. Auto
        // music off: a waiting singer is cued instead (v3.9.101:
        // paused, never auto-started).
        if (!autoMusicOn()) {
            const waiting = state.queue.state.queue.some(x => !x.paused);
            if (waiting) {
                // v3.9.27: filler giving way to the next singer
                // is a song-to-song transition (CROSSFADE_MS).
                fadeOutFiller(CROSSFADE_MS).then(() => loadNowPlaying(false));
                return;
            }
        }
        // v3.9.48: do not resume at once. A pause report that
        // arrives at a track boundary (the SDK stalls while the
        // next track buffers, or its state lags a start by a
        // couple of seconds, as the v3.9.41 skip already assumes)
        // is not a stop: resuming there restarts the track that
        // just ended, so the room hears its last second again
        // before the next song starts. Wait, then re-read the
        // live state before resuming anything (see
        // scheduleSpotifyResumeCheck below).
        scheduleSpotifyResumeCheck();
    }
}

// v3.9.48: the delayed resume check for an unexpected Spotify
// pause (see onSpotifyPlayerState). One check in flight at most:
// a repeat pause report while one is pending just waits for it.
// The check re-reads the SDK's own live state instead of trusting
// the report that scheduled it. At a track boundary the SDK
// advances to the next song inside the wait, so the live state
// shows a new track (or playing again) and nothing resumes: the
// old track's tail is never replayed. A genuine pause is still on
// the same track and still paused when the check runs, so it
// resumes, about SPOTIFY_RESUME_CHECK_MS after the report. The
// filler must still be on and the pause still unintended when the
// check runs, or the filler was stopped meanwhile and stays
// stopped. A live state that cannot be read resumes nothing; the
// next pause report schedules a fresh check.
const SPOTIFY_RESUME_CHECK_MS = 1500;
let spotifyResumeCheckTimer = null;
function scheduleSpotifyResumeCheck() {
    if (spotifyResumeCheckTimer) return;
    const uri = state.spotifyLastTrackUri;
    spotifyResumeCheckTimer = setTimeout(async () => {
        spotifyResumeCheckTimer = null;
        if (!state.filler || !state.spotifyFillerPlaying || state.spotifyPauseIntentional) return;
        let cur = null;
        try { cur = state.spotifyPlayer ? await state.spotifyPlayer.getCurrentState() : null; } catch (e) { return; }
        if (!cur || !cur.paused) return;
        const curTrack = cur.track_window && cur.track_window.current_track;
        const curUri = curTrack ? curTrack.uri : '';
        if (uri && curUri && curUri !== uri) return;
        if (state.spotifyPlayer) state.spotifyPlayer.resume().catch(() => {});
    }, SPOTIFY_RESUME_CHECK_MS);
}

async function initSpotify() {
    try { state.spotifyTokens = await DB.getMeta('spotifyTokens'); } catch (e) { state.spotifyTokens = null; }
    try { state.spotifyProfile = await DB.getMeta('spotifyProfile'); } catch (e) { state.spotifyProfile = null; }
    updateSpotifyUI();
    await handleSpotifyCallback();
    // v3.9.49: restore the link on load, don't just display it.
    // The stored access token is an hour old by the time the tab
    // reloads after a server update, so it is expired on every
    // reload that matters; the first API call used to be the one
    // that refreshed it, and a failed refresh there wiped the
    // stored tokens and left the player unlinked until Bruce
    // re-linked (see ensureToken in lib/spotify.js). Refresh it
    // here, up front, so the link is actually usable after the
    // reload. A refresh that fails transiently now keeps the
    // stored tokens, so the link stays linked and the next use
    // retries it instead of showing "not linked".
    if (state.spotifyTokens) {
        const token = await spotifyClient().ensureToken();
        if (!token && state.spotifyTokens) {
            spotifySetStatus('Spotify is linked, but the saved login could not be refreshed just now. It will be retried when the filler starts.');
        }
    }
    if (state.spotifyTokens && !state.spotifyProfile) await refreshSpotifyProfile();
    if (state.spotifyTokens && spotifyPremiumOk()) await refreshSpotifyPlaylists();
    updateSpotifyUI();
}

// Resume the current track (the Play button and the dashboard's
// resume command share this). A filler track playing means "no
// singer is singing": stop it and start the next singer instead.
// Contract (Bruce, Dec 5 2026): Play ONLY plays the karaoke
// track. This path, loadNowPlaying, and loadTrack must never
// arm or start the filler; the only filler interaction allowed
// here is stopping a filler that is already playing so the
// singer takes the stage. tests/auto-start-loads-unchecked
// .test.js pins this.
async function resumePlayback() {
    // A singer takes the stage: fade the filler out first, then
    // load the next singer (v3.9.12). v3.9.43: this is an
    // explicit host Play, not an automatic transition, so the
    // fade-out runs over PLAY_FADE_MS (1 s) instead of
    // CROSSFADE_MS: the 6 s crossfade waited out before the song
    // even started loading, so Play took ~6 s to produce music.
    if (state.spotifyFillerPlaying || isFillerCurrent()) {
        fillerStopReason = 'Play pressed (a singer takes the stage)';
        fillerLog('stop requested', 'reason=Play pressed (a singer takes the stage); filler=' + fillerPlayingKindForLog());
        // A stage takeover also invalidates any filler start
        // still in flight (see fillerStartGen).
        fillerStartGen++;
        await fadeOutFiller(PLAY_FADE_MS);
        await loadNowPlaying(true, undefined, PLAY_FADE_MS);
        return;
    }
    if (!state.current) {
        await loadNowPlaying(true, undefined, PLAY_FADE_MS);
        return;
    }
    if (state.playing) return;
    if (state.current.audioBuffer) {
        // Buffered playback (Dec 9, 2026): a pitch change made
        // while the track sat staged pre-renders in the
        // background; a Play that beats it awaits the render
        // here instead of starting unshifted.
        await preparePlayBuffer(state.current);
        startAt(state.position);
    } else if (state.current.kind === 'video') {
        videoEl.play().catch(() => {});
        state.playing = true;
        stageStopped = false; // v3.9.52: playing again after a Stop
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
                // The write-back is the one edit path that
                // does not go through pushTrackToServer, so
                // note the record for the delta backup here.
                noteBackupRecordChanged(t);
            }
        }
        markBackupDirty();
        setStatus('Wrote ' + res.updated + ' edits and ' + res.added + ' new tracks to database.xml (backup: ' + res.backupName + ').' +
            (res.missing.length ? ' ' + res.missing.length + ' edited track(s) were not found in the XML.' : '') +
            (res.added ? ' Re-import to pick up the new track ids.' : ''));
    } catch (e) {
        setStatus('XML write-back failed: ' + (e && e.message ? e.message : e));
    }
}

// Progress readouts for a library restore (v3.9.118): a
// full-library backup is ~185 MB down and then 373k records
// into IndexedDB, and with only the old "Fetching..." line
// the restore looked dead for minutes (Bruce, Dec 22, 2026,
// restoring on a fresh Windows Chrome). Both phases report
// into the status line through this reporter, throttled to
// about four updates a second so the line does not repaint
// per chunk.
function makeRestoreProgress() {
    let lastAt = 0;
    const say = (msg) => {
        const now = Date.now();
        if (now - lastAt < 250) return;
        lastAt = now;
        setStatus(msg);
    };
    const mb = (bytes) => (bytes / 1048576).toFixed(1) + ' MB';
    return {
        download: (p) => {
            if (p.total > 0) {
                say('Downloading the server backup: ' + mb(p.received) + ' of ' + mb(p.total) +
                    ' (' + Math.floor(p.received / p.total * 100) + '%).');
            } else {
                say('Downloading the server backup: ' + mb(p.received) + ' so far.');
            }
        },
        write: (p) => {
            say('Writing the library: ' + p.done + ' of ' + p.total + ' tracks.');
        }
    };
}

// Replace the whole local library with a backup-shaped
// object ({ library: [...] }), reporting the write phase
// through the restore progress reporter. Shared by the
// manual restore, the drive load and the server-master
// sync (v3.9.119): whichever copy wins, the local library
// becomes that copy, and the copy's saved-at stamp is
// recorded in the DB meta as the stamp of what the browser
// now holds, which is what the three-copy comparison reads
// next time. Restored records go through sanitiseTrack
// like every other IndexedDB write, so a server-shaped
// record (zipVerified instead of zipUnverified, notes/key
// fields on old backups) is normalised on the way in
// instead of riding raw into the local library.
// Throws when the write fails; callers report it.
async function applyLibraryBackup(backup, progress) {
    const tracks = backup.library.map(t => sanitiseTrack(healTrackSource(Object.assign({}, t))));
    await DB.clearTracks();
    setStatus('Writing the library: 0 of ' + tracks.length + ' tracks.');
    await DB.putTracks(tracks, progress ? progress.write : undefined);
    state.library = tracks;
    indexLibrary();
    await stampLibrarySavedAt(DriveLibrary.stampOf(backup));
    state.backupDirty = false;
    // The local library IS the loaded copy now: any delta
    // entries owed from before the swap describe a library
    // that no longer exists here, so the dirty set starts
    // over empty.
    backupDirtyMap.clear();
    backupFullDue = false;
    saveBackupDirtyNow();
    try { await searchLibrary(''); } catch (e) {}
    return tracks.length;
}

// Replace the local library with the server backup (the recovery
// path when this browser's IndexedDB library is lost).
async function restoreBackup() {
    if (!state.link) { setStatus('Link the player to the show first.'); return; }
    if (!(await askPlayerConfirm('Replace the local library with the server backup? The library in this browser will be replaced.'))) return;
    const progress = makeRestoreProgress();
    setStatus('Fetching the server backup...');
    let backup = null;
    try {
        backup = await state.link.fetchBackup(progress.download);
    } catch (e) {
        // v3.9.118: a failed download is reported as a failed
        // download. The old code swallowed the error and fell
        // through to "No library backup on the server yet.",
        // which sent Bruce looking for a backup that was
        // there all along.
        setStatus('Could not download the server backup: ' + (e && e.message ? e.message : e) +
            '. The local library was not changed.');
        return;
    }
    if (!backup || !Array.isArray(backup.library) || !backup.library.length) {
        setStatus('No library backup on the server yet.');
        return;
    }
    let count = 0;
    try {
        count = await applyLibraryBackup(backup, progress);
    } catch (e) {
        setStatus('Could not restore the backup: ' + e.message);
        return;
    }
    // A restore IS a refresh from the server source: stamp
    // the picker's weekly fallback sync (Phase 4).
    stampPickerFallbackSync();
    setStatus('Restored ' + count + ' tracks from the server backup. Re-import to re-check the files against the folder.');
    // The restore just made this browser match the master
    // copy; write it through to the drive too, so the drive
    // copy agrees (v3.9.119).
    if (folderAttached && rootHandle) await writeDriveLibrary(DriveLibrary.stampOf(backup) || undefined);
}

// --- drive copy + server-master sync (v3.9.119) ---------
// Bruce's rule (Dec 22, 2026): the SERVER backup is the
// master copy of the library, because a change made during
// a show on any machine lands there for sure. The drive
// copy (karaoke-library.json in the picked folder's root)
// is the library's home on the drive, and IndexedDB holds
// the browser's working copy. At player start and whenever
// a folder or the show link becomes ready, the three
// copies' saved-at stamps are compared (the pure decision
// lives in lib/drivelibrary.js): the server newest means
// download it, load it, and rewrite the drive copy to
// match; the server unreachable and the drive newer than
// the browser copy means load from the drive; neither newer
// means do nothing. A swap never lands while a track is on
// stage (the same guard as the weekly fallback sync): it
// waits, says so on the status line, and applies when the
// stage goes idle. Every server backup push also refreshes
// the drive copy when a folder is linked, which is what
// keeps the server the master in practice.

// The saved-at stamp of the copy this browser currently
// holds ('' before anything records one). Recorded by
// applyLibraryBackup for every swap and by the push sync
// when the server acks a push of what is already local.
async function librarySavedAt() {
    try { return String(await DB.getMeta('librarySavedAt') || ''); } catch (e) { return ''; }
}
async function stampLibrarySavedAt(stamp) {
    try { await DB.setMeta('librarySavedAt', String(stamp || '')); } catch (e) {}
}

// Read the drive copy. Never throws: the result says
// whether there is a usable file, so a missing, unreadable
// or corrupt file falls back to whatever the browser has
// and never blocks the player.
async function readDriveLibrary() {
    if (!folderAttached || !rootHandle) return { status: 'absent' };
    let handle = null;
    try { handle = await rootHandle.getFileHandle(DriveLibrary.FILE_NAME); }
    catch (e) { return { status: (e && e.name === 'NotFoundError') ? 'absent' : 'unreadable', error: e }; }
    let text = '';
    try { text = await (await handle.getFile()).text(); }
    catch (e) { return { status: 'unreadable', error: e }; }
    let data = null;
    try { data = JSON.parse(text); } catch (e) { return { status: 'corrupt', error: e }; }
    if (!data || !Array.isArray(data.library)) return { status: 'corrupt' };
    return { status: 'ok', backup: data };
}

let driveWriteInFlight = false;
let driveWriteQueued = false;
// Write the current library to the drive copy. The stamp
// defaults to the write time; callers mirroring another
// copy (a server download, a restore) pass that copy's
// stamp so the drive file compares equal to its source
// instead of looking newer than the master it mirrors.
// A failure shows on the Show Link status line but never
// fails whatever triggered the write (least of all the
// server backup). Resolves true when the file landed.
async function writeDriveLibrary(stamp) {
    if (!folderAttached || !rootHandle) return false;
    if (driveWriteInFlight) { driveWriteQueued = true; return false; }
    driveWriteInFlight = true;
    try {
        try { await rootHandle.requestPermission({ mode: 'readwrite' }); } catch (e) {}
        const payload = DriveLibrary.buildPayload({
            venueId: state.venueId || '',
            libraryVersion: state.backupVersion,
            library: state.library.map(t => sanitiseTrack(t)),
            stamp: stamp || ''
        });
        const handle = await rootHandle.getFileHandle(DriveLibrary.FILE_NAME, { create: true });
        const writable = await handle.createWritable();
        await writable.write(JSON.stringify(payload));
        await writable.close();
        await stampLibrarySavedAt(payload.updatedAt);
        return true;
    } catch (e) {
        setBackupStatus('The drive copy (' + DriveLibrary.FILE_NAME + ') could not be written: ' + (e && e.message ? e.message : e));
        return false;
    } finally {
        driveWriteInFlight = false;
        if (driveWriteQueued) {
            driveWriteQueued = false;
            writeDriveLibrary().catch(() => {});
        }
    }
}

// After a library backup lands on the server (any push
// path), refresh the drive copy to match and record the
// server's stamp as the local copy's stamp. The server is
// asked for its stamp first, so the drive file carries the
// master's stamp rather than this machine's clock. Throttled
// like the full push (at most once a minute) with a trailing
// retry, so a burst of edits writes the drive once, a little
// later, with the final state; the manual backup forces it.
let lastDriveSyncAt = 0;
let driveSyncTimer = null;
async function syncDriveCopyAfterPush(force) {
    const now = Date.now();
    if (!force && now - lastDriveSyncAt < 60000) {
        if (!driveSyncTimer) {
            driveSyncTimer = setTimeout(() => {
                driveSyncTimer = null;
                syncDriveCopyAfterPush(true).catch(() => {});
            }, 65000);
        }
        return;
    }
    lastDriveSyncAt = now;
    let stamp = '';
    if (state.link && typeof state.link.fetchBackupStamp === 'function') {
        try {
            const s = await state.link.fetchBackupStamp();
            if (s && s.updatedAt) stamp = String(s.updatedAt);
        } catch (e) {}
    }
    if (folderAttached && rootHandle) {
        await writeDriveLibrary(stamp || undefined);
    } else if (stamp) {
        await stampLibrarySavedAt(stamp);
    }
}

// The three-copy check. Runs at player start (once the
// show link is up), whenever a folder becomes linked, and
// again from the poll while a deferred swap is waiting for
// the stage to go idle. Fully guarded: a check must never
// break the player, so the worst outcome is a status line.
let librarySyncInFlight = false;
let librarySyncWaiting = false;
async function syncLibraryFromMaster() {
    if (librarySyncInFlight) return;
    librarySyncInFlight = true;
    try {
        const localStamp = await librarySavedAt();
        let serverStamp = '';
        let serverCount = null;
        if (state.link && state.linkAuthed && typeof state.link.fetchBackupStamp === 'function') {
            try {
                const s = await state.link.fetchBackupStamp();
                if (s && s.updatedAt) { serverStamp = String(s.updatedAt); serverCount = s.count; }
            } catch (e) { /* unreachable reads as no server copy */ }
        }
        let drive = { status: 'absent' };
        if (folderAttached && rootHandle) {
            drive = await readDriveLibrary();
            if (drive.status === 'corrupt' || drive.status === 'unreadable') {
                setStatus('The drive copy (' + DriveLibrary.FILE_NAME + ') could not be read, so the library already in this browser stays in charge.');
                drive = { status: 'absent' };
            }
        }
        const decision = DriveLibrary.decideSync({
            serverStamp: serverStamp,
            serverCount: serverCount,
            driveStamp: drive.status === 'ok' ? DriveLibrary.stampOf(drive.backup) : '',
            driveCount: drive.status === 'ok' ? drive.backup.library.length : null,
            localStamp: localStamp,
            localCount: state.library.length
        });
        if (decision === 'none') { librarySyncWaiting = false; return; }
        if (karaokeBusy()) {
            if (!librarySyncWaiting) setStatus('A newer library is waiting and will load when the stage is idle.');
            librarySyncWaiting = true;
            return;
        }
        librarySyncWaiting = false;
        const progress = makeRestoreProgress();
        if (decision === 'server') {
            setStatus('Updating the library from the server, the master copy...');
            let backup = null;
            try { backup = await state.link.fetchBackup(progress.download); }
            catch (e) { setStatus('Could not download the server backup: ' + (e && e.message ? e.message : e) + '. The local library was not changed.'); return; }
            if (!backup || !Array.isArray(backup.library) || !backup.library.length) { setStatus('No library backup on the server yet.'); return; }
            try { await applyLibraryBackup(backup, progress); }
            catch (e) { setStatus('Could not load the server backup: ' + e.message); return; }
            stampPickerFallbackSync();
            setStatus('Library updated from the server: ' + backup.library.length + ' tracks, saved ' + (DriveLibrary.stampOf(backup) || 'undated') + '.');
            // Write it through to the drive, so all three
            // copies agree.
            if (folderAttached && rootHandle) await writeDriveLibrary(DriveLibrary.stampOf(backup) || undefined);
        } else {
            try { await applyLibraryBackup(drive.backup, progress); }
            catch (e) { setStatus('Could not load the library from the drive: ' + (e && e.message ? e.message : e)); return; }
            setStatus('Loaded the library from the drive: ' + drive.backup.library.length + ' tracks, saved ' + (DriveLibrary.stampOf(drive.backup) || 'undated') + '.');
        }
    } catch (e) {
        // A sync check must never break the player.
    } finally {
        librarySyncInFlight = false;
    }
}

// "Download server backup" (Show Link section): fetch the
// master copy and store it as the drive file. With a folder
// picked it lands in the folder root; without one (or if
// the folder write fails) it falls back to a plain browser
// download of the same file.
async function downloadServerBackup() {
    if (!state.link) { setStatus('Link the player to the show first.'); return; }
    const progress = makeRestoreProgress();
    setStatus('Fetching the server backup...');
    let backup = null;
    try { backup = await state.link.fetchBackup(progress.download); }
    catch (e) { setStatus('Could not download the server backup: ' + (e && e.message ? e.message : e) + '.'); return; }
    if (!backup || !Array.isArray(backup.library) || !backup.library.length) { setStatus('No library backup on the server yet.'); return; }
    const payload = DriveLibrary.buildPayload({
        venueId: backup.venueId || state.venueId || '',
        libraryVersion: backup.libraryVersion || 0,
        library: backup.library,
        stamp: DriveLibrary.stampOf(backup)
    });
    const text = JSON.stringify(payload);
    if (folderAttached && rootHandle) {
        try {
            try { await rootHandle.requestPermission({ mode: 'readwrite' }); } catch (e) {}
            const handle = await rootHandle.getFileHandle(DriveLibrary.FILE_NAME, { create: true });
            const writable = await handle.createWritable();
            await writable.write(text);
            await writable.close();
            setStatus('Saved the server backup to the drive as ' + DriveLibrary.FILE_NAME + ' (' + backup.library.length + ' tracks). The player loads it from the drive on this machine.');
            return;
        } catch (e) {
            setStatus('Could not write ' + DriveLibrary.FILE_NAME + ' to the folder (' + (e && e.message ? e.message : e) + '), so it is downloading as a file instead.');
        }
    }
    const blob = new Blob([text], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = DriveLibrary.FILE_NAME;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch (e) {} }, 5000);
    setStatus('Downloaded the server backup as ' + DriveLibrary.FILE_NAME + ' (' + backup.library.length + ' tracks). Put it in the root of your karaoke folder and the player will load it from there.');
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
        refreshToken: () => refreshLinkToken(),
        getSyncBody: syncBody,
        onInbox: async (inbox) => {
            // PR 3: adopt the rows the server direct-inserted
            // into the shared queue file since the last poll,
            // BEFORE the commands apply and before this round's
            // sync body is built, so the sync carries the
            // adopted rows back instead of clobbering them.
            await adoptDirectInsertRows(link);
            // Library convergence: adopt server-published
            // records (Creator saves above all) BEFORE the
            // commands apply and before this round's sync /
            // backup snapshot is built, so a record published
            // while this player was open (or while it was
            // offline) is in the local library in this round.
            const libraryUpsertIds = await adoptOrDeferLibraryUpserts(inbox.libraryUpserts || [], 'inbox');
            const commandIds = await applyServerCommands(inbox.commands || []);
            // New-request indicator: refresh the flashing header
            // alert from this poll's pending list before the
            // (no-op) request pass, so it tracks the pen within
            // one poll of a dashboard accept or dismiss.
            updateNewRequestIndicator(inbox.requests || []);
            const requestIds = await applyServerRequests(inbox.requests || []);
            // A library swap deferred for a busy stage
            // applies on a later poll, once the stage is
            // idle (v3.9.119).
            if (librarySyncWaiting && !karaokeBusy()) syncLibraryFromMaster().catch(() => {});
            return { requestIds: requestIds, commandIds: commandIds, libraryUpsertIds: libraryUpsertIds };
        },
        getBackup: backupForPush,
        onBackupProgress: (done, total) => { setBackupProgress(done, total); },
        onBackupPushed: (version, preservedTracks) => {
            // Library convergence: records the server
            // preserved against this snapshot are adopted
            // locally at once, so the next snapshot carries
            // them from this player too.
            if (Array.isArray(preservedTracks) && preservedTracks.length) {
                adoptOrDeferLibraryUpserts(preservedTracks, 'backup push').catch(() => {});
            }
            // The snapshot carried the whole library, so
            // every delta entry it was built from is
            // delivered: clear the dirty set through the
            // sequence the snapshot captured (entries noted
            // while the push was in flight survive) and drop
            // the full-due flag the snapshot just satisfied.
            clearBackupDirtyThrough(backupFullPushSeq);
            if (backupFullDue) { backupFullDue = false; saveBackupDirtyNow(); }
            state.backupDirty = (version !== state.backupVersion) || backupDirtyMap.size > 0 || backupFullDue;
            DB.setMeta('backupPushedAt', new Date().toISOString()).catch(() => {});
            setBackupStatus(state.backupDirty ? 'Backup saved. Newer library changes are waiting to back up.' : 'Library backup saved to the server.');
            // The drive copy refreshes off the same ack
            // (v3.9.119): the push just made the server copy
            // the newest, and the drive copy is written to
            // match it.
            syncDriveCopyAfterPush(false).catch(() => {});
        },
        getBackupDelta: backupDeltaForPush,
        onBackupDeltaPushed: handleBackupDeltaPushed,
        onBackupDeltaNeedsFull: handleBackupDeltaNeedsFull
    });
    state.link = link;
    // v3.9.20: the dashboard posts a 'player-poll-now' message
    // on the link channel right after it queues a player command
    // (an accepted request, a filler change, ...), so the player
    // polls at once instead of waiting for the next 5 s tick.
    // The server poll stays the single source of truth; this
    // only makes it happen sooner.
    if (typeof BroadcastChannel !== 'undefined') {
        try {
            const wakeCh = new BroadcastChannel('karaoke-player-link');
            wakeCh.onmessage = function (ev) {
                const msg = ev.data || {};
                if (msg.type === 'player-poll-now' && String(msg.venueId || '') === String(state.venueId || '') && link && typeof link.pollNow === 'function') {
                    link.pollNow();
                }
            };
        } catch (e) { /* same-browser fast path is best-effort */ }
    }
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
        // Adopt the shared server queue file BEFORE the first
        // poll syncs this tab's restored session queue up over
        // it (see adoptServerQueueState).
        await adoptServerQueueState(link);
        link.start();
        flushHistoryOutbox();
        // The show is linked: run the three-copy library
        // check (server master, drive, browser) (v3.9.119).
        syncLibraryFromMaster().catch(() => {});
    } else {
        showServerLogin(true);
        setLinkStatus('Log in to link this player to the show.');
    }
    // Token refresh for the link's 401 recovery (Dec 7, 2026),
    // wired into the link above as its refreshToken hook (the
    // hook only runs on a 401, long after this function has
    // finished, so defining it here is safe): a 401 means the
    // stored token is dead, most often because installing a
    // release restarted the server and wiped its token table
    // while this tab (and the dashboard tab) were open. The
    // dashboard re-logs in and holds a fresh token; this asks
    // it for that token over the same handoff the startup path
    // uses, instead of stranding the player on its login form
    // with every library search and write-through failing 401
    // (the Dec 7 live session). Concurrent 401s share one
    // handoff. When the link was never authed (the startup
    // handoff found no dashboard ready), a successful refresh
    // also activates the link, so a dashboard that comes up
    // later heals the player on its next server call.
    let linkTokenRefresh = null;
    const refreshLinkToken = () => {
        if (linkTokenRefresh) return linkTokenRefresh;
        linkTokenRefresh = (async () => {
            try {
                try { sessionStorage.removeItem('adminToken'); } catch (e) {}
                let fresh = null;
                try { fresh = state.link ? await state.link.requestTokenHandoff(3000) : null; } catch (e) { fresh = null; }
                if (!fresh) return null;
                try { sessionStorage.setItem('adminToken', fresh); } catch (e) {}
                if (!state.linkAuthed && state.link) {
                    state.linkAuthed = true;
                    showServerLogin(false);
                    setLinkStatus('Linked to the show. Syncing...');
                    await adoptServerQueueState(state.link);
                    state.link.start();
                    flushHistoryOutbox();
                    syncLibraryFromMaster().catch(() => {});
                }
                return fresh;
            } catch (e) {
                return null;
            } finally {
                linkTokenRefresh = null;
            }
        })();
        return linkTokenRefresh;
    };
}

// --- waveform progress (feature/waveform-progress) -----------------------------
// The transport progress display is the loaded karaoke track's
// waveform with the playback progress overlaid on it, LYRX
// style: the played portion is highlighted over the waveform,
// the unplayed portion stays plain grey. It replaces the old
// range progress bar (there is one progress display, not two).
// The envelope comes from the AudioBuffer the load already
// decoded (lib/waveform.js computeEnvelope: per-column RMS
// energy, Dec 8, 2026, so kick-drum transients no longer
// dominate the shape the way per-column peaks did), cached
// per track id for the
// session so a repeat play does not recompute them; the
// prefetch / warm-cache path hands finishLoad the same decoded
// buffer, so a prefetched track costs one computation, at its
// first load. Filler (a pseudo item) and idle get a neutral
// flat waveform, never a stale track's peaks. A vertical
// marker on the waveform shows the track's audio end (where
// the audible audio stops and the silent tail begins).
// Under the
// waveform, the TIME / BPM / KEY / END row: TIME is the position
// (tenths) and duration, KEY is the stored pitch_key through
// the settled flat mapping (lib/keyname.js), and BPM shows
// the value the track record carries. No record carries one
// from the import (the LYRX XML has no bpm field); the value
// appears once the player's own detector (lib/analysis.js)
// has estimated it from the decoded audio and saved it to the
// record, or the host has typed one in. END is the effective
// audio end in the same whole-second style as TIME: the
// value the silence-onset machinery will use, from the
// record's stored detection or the host's own correction.
// This display never
// estimates anything itself: it formats what the record
// holds, and a record with nothing shows a dash. Clicking
// the BPM or KEY value edits it (wireMetaEdit); the END
// value is a click-and-drag control (wireEndDrag). START
// is the head's mirror of END: the effective audio start in
// the same style, from the record's stored detection or the
// host's own correction, and its value is a click-and-drag
// control too (wireStartDrag); playback begins 2 s before
// the point it shows.
const waveformPeaksCache = new Map(); // trackId -> Float32Array envelope values (RMS per column)
// Dec 8, 2026: the envelope cache is LRU-bounded at 100
// entries (was: clear the whole cache past 500, which threw
// away every warm envelope at once and still let 500 pile
// up). Each entry is ~800 floats, so the memory at stake is
// small; the point is the same hygiene as the held-analysis
// cap: session caches evict gradually, oldest first, and a
// cache hit refreshes the entry's place in the order.
const WAVEFORM_CACHE_MAX = 100;
let waveformDrawnSig = '';             // last drawn signature (skip no-change redraws)
let waveformScrubFraction = null;      // seek drag position, while state.seeking
let endDrag = null;                    // END readout drag state (wireEndDrag), while dragging
let startDrag = null;                  // START readout drag state (wireStartDrag), while dragging

function prepareWaveform(current) {
    waveformDrawnSig = '';
    waveformScrubFraction = null;
    if (!current) return;
    current.peaks = null;
    const isFiller = !!(current.item &&
        String(current.item.queueId || '').indexOf('filler-') === 0);
    if (isFiller || !current.audioBuffer || !Waveform) return;
    if (current.trackId && waveformPeaksCache.has(current.trackId)) {
        current.peaks = waveformPeaksCache.get(current.trackId);
        // Refresh the entry's place in the LRU order.
        waveformPeaksCache.delete(current.trackId);
        waveformPeaksCache.set(current.trackId, current.peaks);
        return;
    }
    try {
        current.peaks = Waveform.computeEnvelope(current.audioBuffer, Waveform.DEFAULT_BUCKETS);
    } catch (e) {
        current.peaks = null;
        return;
    }
    if (current.trackId && current.peaks) {
        // LRU bound (Dec 8, 2026): evict the oldest entries
        // past the cap instead of clearing the whole cache.
        while (waveformPeaksCache.size >= WAVEFORM_CACHE_MAX) {
            const oldestKey = waveformPeaksCache.keys().next().value;
            if (oldestKey === undefined) break;
            waveformPeaksCache.delete(oldestKey);
        }
        waveformPeaksCache.set(current.trackId, current.peaks);
    }
}

function drawWaveform() {
    const canvas = $('waveform');
    if (!canvas || !Waveform) return;
    const c = state.current;
    const karaoke = !!(c && !isFillerCurrent());
    const peaks = karaoke ? c.peaks : null;
    const duration = karaoke ? knownTrackDuration() : 0;
    let pos = karaoke ? trackPositionSeconds() : 0;
    let fraction = Waveform.fractionForTime(pos, duration);
    if (state.seeking && waveformScrubFraction !== null) {
        fraction = waveformScrubFraction;
        pos = Waveform.timeForFraction(fraction, duration);
    }
    // Size the canvas to its live box (device pixels), so a
    // window resize redraws the waveform at the new width.
    const cssWidth = canvas.clientWidth || 0;
    if (!cssWidth) return;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(cssWidth * dpr));
    const h = Math.max(1, Math.round((canvas.clientHeight || 72) * dpr));
    const sig = (peaks ? (c.trackId || 'local') + ':' + peaks.length : 'none') +
        '|' + Math.round(fraction * 2000) + '|' + Math.round(duration * 10) +
        '|' + w + 'x' + h + '|' + Math.round(pos * 10) +
        '|' + (karaoke && c && typeof c.audioEndSec === 'number' ? Math.round(c.audioEndSec * 1000) : 'noend') +
        '|' + (karaoke && c && typeof c.audioStartSec === 'number' ? Math.round(c.audioStartSec * 1000) : 'nostart');
    if (sig === waveformDrawnSig && canvas.width === w && canvas.height === h) return;
    waveformDrawnSig = sig;
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, w, h);
    const mid = h / 2;
    // One vertical bar per horizontal pixel, from the peak
    // bucket under that pixel. Unplayed first (plain grey),
    // then the played portion clipped to the progress x and
    // drawn over it in the accent colour.
    const drawBars = (color, uptoX) => {
        ctx.fillStyle = color;
        for (let x = 0; x < uptoX; x++) {
            let peak = 0;
            if (peaks && peaks.length) {
                peak = peaks[Math.min(peaks.length - 1, Math.floor(x / w * peaks.length))] || 0;
            }
            // Display headroom: the peak is scaled by the
            // waveform lib's -5 dB display gain (see
            // lib/waveform.js) so mastered tracks do not draw
            // as a solid block; the peaks data is untouched.
            const half = Math.max(dpr * 0.75, Waveform.scalePeakForDisplay(peak) * (mid - dpr));
            ctx.fillRect(x, mid - half, 1, half * 2);
        }
    };
    drawBars('#7d7d7d', w);
    const playedX = Math.round(fraction * w);
    if (playedX > 0) drawBars('#ffd23f', playedX);
    // The audio-end marker (Bruce, Dec 6, 2026): a vertical
    // bar where the audible audio stops and the silent tail
    // begins, so the end of the song and the tail the onset
    // transition skips are visible at a glance. It tracks the
    // effective audio end (manual, stored, or freshly
    // detected: the current holder's audioEndSec, the same
    // number the onset machinery consumes), drawn over the
    // peaks in its own colour, distinct from the playhead
    // highlight.
    if (karaoke && c && typeof c.audioEndSec === 'number') {
        const markerX = Waveform.audioEndMarkerX(c.audioEndSec, duration, w);
        if (markerX >= 0) {
            const markerW = Math.max(dpr, Math.round(2 * dpr));
            const markerLeft = Math.max(0, Math.min(w - markerW, markerX - Math.floor(markerW / 2)));
            ctx.fillStyle = '#ff5252';
            ctx.fillRect(markerLeft, 0, markerW, h);
        }
    }
    // The audio-start marker: the end marker's mirror at the
    // head, a vertical bar where the silent header ends and
    // the audible audio begins, in its own colour. Display
    // only, like the end's: it tracks the effective audio
    // start (manual, stored, or freshly detected: the
    // current holder's audioStartSec), and the drag that
    // moves it lives on the START readout below.
    if (karaoke && c && typeof c.audioStartSec === 'number') {
        const markerX = Waveform.audioStartMarkerX(c.audioStartSec, duration, w);
        if (markerX >= 0) {
            const markerW = Math.max(dpr, Math.round(2 * dpr));
            const markerLeft = Math.max(0, Math.min(w - markerW, markerX - Math.floor(markerW / 2)));
            ctx.fillStyle = '#4ade80';
            ctx.fillRect(markerLeft, 0, markerW, h);
        }
    }
    // TIME / BPM / KEY / START / END row under the waveform.
    const timeText = Waveform.formatTime(pos) + ' / ' + Waveform.formatTime(duration);
    if ($('timeLabel').textContent !== timeText) $('timeLabel').textContent = timeText;
    let bpmText = '-', keyText = '-', endText = '-', startText = '-';
    if (karaoke) {
        const track = c.trackId && state.libraryById ? state.libraryById.get(c.trackId) : null;
        const bpm = Waveform.bpmLabel(track || c);
        if (bpm) bpmText = bpm;
        const key = KeyName.keyName(track ? track.lyrxPitchKey : c.lyrxPitchKey,
            track ? track.keyMode : c.keyMode);
        if (key) keyText = key;
        // While the END readout is being dragged the value
        // moves in milliseconds, so the readout shows the
        // precise m:ss.mmm form and the marker above tracks
        // the drag live; idle it is the whole-second m:ss.
        if (typeof c.audioEndSec === 'number') {
            endText = endDrag ? Waveform.formatTimeMs(c.audioEndSec) : Waveform.formatTime(c.audioEndSec);
        }
        // The START readout reads the same way: the precise
        // form while its own drag runs, whole seconds idle.
        if (typeof c.audioStartSec === 'number') {
            startText = startDrag ? Waveform.formatTimeMs(c.audioStartSec) : Waveform.formatTime(c.audioStartSec);
        }
    }
    if ($('bpmLabel').textContent !== bpmText) $('bpmLabel').textContent = bpmText;
    if ($('keyLabel').textContent !== keyText) $('keyLabel').textContent = keyText;
    if ($('startLabel').textContent !== startText) $('startLabel').textContent = startText;
    if ($('endLabel').textContent !== endText) $('endLabel').textContent = endText;
}

// The pointer position on the waveform as a fraction along it.
function waveformFractionFromEvent(e) {
    const canvas = $('waveform');
    const rect = canvas.getBoundingClientRect();
    return Waveform.fractionForOffset(e.clientX - rect.left, rect.width);
}

// --- transport + pitch ---------------------------------------------------------
function updatePlayButton() {
    $('playBtn').innerHTML = state.playing ? '&#10074;&#10074; Pause' : '&#9654; Play';
}

function updateProgress() {
    // The waveform IS the progress display now (see
    // drawWaveform): position, overlay and the TIME readout
    // all move together.
    drawWaveform();
}

async function loadNowPlaying(autoplay, fadeInMs, fadeOutMs) {
    const q = state.queue.state;
    const item = q.queue.find(x => x.queueId === q.nowPlaying && !x.paused)
        || q.queue.find(x => !x.paused);
    if (!item) { setStatus('Queue is empty.'); return false; }
    if (typeof isUnattachedItem === 'function' && isUnattachedItem(item)) return holdUnattached(item);
    if (q.nowPlaying !== item.queueId) {
        state.queue.play(item.queueId);
        saveQueueSession();
    }
    return loadTrack(item, autoplay, 0, fadeInMs, fadeOutMs);
}

function setPitchDisplay(n) {
    state.pitch = n;
    $('pitchValue').textContent = (n > 0 ? '+' : '') + n + ' semitone' + (Math.abs(n) === 1 ? '' : 's');
}

function applyPitch(n) {
    n = window.KaraokePitch ? window.KaraokePitch.clampPitch(Math.round(n)) : Math.max(-5, Math.min(5, Math.round(n)));
    const changed = n !== state.pitch;
    setPitchDisplay(n);
    if (!changed) return;
    const c = state.current;
    if (!c || !c.audioBuffer) return;
    // A load is staging a track: the load path renders for the
    // incoming track at the pitch in force (preparePlayBuffer),
    // so a request pitch applied mid-load (loadTrackLoad) must
    // not touch what is on stage.
    if (state.loadingQueueId) return;
    if (state.playing && !isFillerCurrent()) {
        // Mid-track: the shift is rendered from the current
        // position onward, then playback swaps to it (a short
        // gap, logged there). The promise is tracked so a
        // deferred seek start does not race the swap's restart.
        const p = applyPitchWhilePlaying(n);
        pitchSwapPromise = p;
        p.catch(() => {}).then(() => { if (pitchSwapPromise === p) pitchSwapPromise = null; });
    } else if (!state.playing) {
        // Staged but silent: the holder's render and segment
        // are for the old pitch. Drop both and pre-render the
        // new pitch in the background, so Play starts at once;
        // a Play that beats the render awaits it instead
        // (resumePlayback's preparePlayBuffer call).
        c.playBuffer = null; c.playPitch = null; c.playSegment = null;
        preparePlayBuffer(c).catch(() => {});
    }
}

// A pitch change while a track is playing (Dec 9, 2026). The
// old pipeline took the new semitones live; the buffered path
// renders the rest of the song at the new pitch from the
// current position, then restarts playback on the rendered
// segment. The gap is the render time (logged), and any
// superseding action in the meantime (a pause, a stop, a new
// track, a seek's own deferred start, another pitch change)
// abandons the restart instead of stomping it.
async function applyPitchWhilePlaying(n) {
    const c = state.current;
    if (!c || !c.audioBuffer) return;
    const pos = currentPosition();
    const gen = startRenderGen;
    stopNode();
    state.position = pos;
    if (n === 0) {
        c.playSegment = null;
        loadLog('pitch change', 'semitones=0; the rest of the track plays unshifted from ' + pos.toFixed(1) + 's');
    } else {
        const t0 = performance.now();
        const rendered = await renderPitchBuffer(sliceAudioBuffer(c.audioBuffer, pos), n);
        if (rendered) {
            c.playSegment = { buffer: rendered, base: pos, pitch: n };
            loadLog('pitch change rendered',
                'semitones=' + n + '; from position ' + pos.toFixed(1) + 's' +
                '; gapMs=' + Math.round(performance.now() - t0) + ' while the rest of the track rendered');
        } else {
            loadLog('pitch change failed',
                'the render for semitones=' + n + ' produced no audio; restarting unshifted at ' + pos.toFixed(1) + 's');
        }
    }
    if (state.current !== c || state.pitch !== n || !state.playing || trackEnding || gen !== startRenderGen) return;
    startAt(pos);
}

function setPitch(n) {
    applyPitch(n);
    broadcastState();
}

videoEl.addEventListener('loadedmetadata', () => {
    if (state.current && state.current.kind === 'video' && !state.current.audioBuffer) {
        state.duration = videoEl.duration || 0;
        waveformDrawnSig = ''; // the duration changed under the same peaks
        updateProgress();
        // v3.9.44: the video element knows the length the XML
        // did not. Record it like the decoded-audio path above.
        recordKnownDuration(state.current.trackId, videoEl.duration);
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

// Click-to-edit for the BPM and KEY values in the
// TIME /
// BPM / KEY / END row: clicking the value swaps it for a small
// input; Enter or blur saves (through setManualBpm /
// setManualKey, so the value lands on the track record as a
// manual value detection never replaces), Escape cancels.
// (END is not click-to-edit: it is a click-and-drag control,
// wireEndDrag below.)
// Only a loaded karaoke track can be edited. A save the
// setter rejects (text that is not a usable value) is NOT
// silent: it is logged and the status line says so, because
// a refusal the host cannot see reads as "it refused to
// save" with nothing to go on (Bruce, Dec 5, 2026: a typed
// key for Bop To The Top vanished with no trace in the log).
function wireMetaEdit(labelId, editId, commit, noun) {
    const label = $(labelId);
    const input = $(editId);
    if (!label || !input) return;
    // The text the editor opened with. The BPM label shows a
    // rounded whole number while the record keeps two decimals,
    // so a blur that commits the untouched text would silently
    // rewrite the stored value (104.65 -> 105) and mark it
    // manual. Only an actual edit commits.
    let openedWith = null;
    label.addEventListener('click', () => {
        const c = state.current;
        if (!c || !c.trackId || isFillerCurrent()) {
            loadLog(noun + ' edit unavailable', !c || !c.trackId
                ? 'no karaoke track is loaded'
                : 'the filler is on stage, not a karaoke track');
            return;
        }
        input.value = (label.textContent && label.textContent !== '-') ? label.textContent : '';
        openedWith = input.value;
        label.style.display = 'none';
        input.style.display = '';
        input.focus();
        if (input.select) input.select();
    });
    const done = async (save) => {
        if (input.style.display === 'none') return; // already closed (Enter, then blur)
        const c = state.current;
        const value = input.value;
        input.style.display = 'none';
        label.style.display = '';
        if (save && c && c.trackId && value.trim() !== (openedWith || '').trim()) {
            const savedOk = await commit(c.trackId, value);
            if (!savedOk) {
                loadLog(noun + ' edit rejected', 'input=' + JSON.stringify(value) +
                    '; track=' + ((c.artist ? c.artist + ' - ' : '') + (c.title || c.trackId)));
                setStatus(noun === 'KEY'
                    ? '"' + value + '" is not a key I can save. Use a note name (Eb, F#) or a number 1-12.'
                    : noun === 'END'
                        ? '"' + value + '" is not an end time I can save. Use m:ss (like 4:17) or plain seconds, no later than the end of the track.'
                        : '"' + value + '" is not a BPM I can save. Use a number between 20 and 400.');
            }
        }
        waveformDrawnSig = '';
        drawWaveform();
    };
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); done(true); }
        else if (e.key === 'Escape') { e.preventDefault(); done(false); }
    });
    input.addEventListener('blur', () => { done(true); });
}

// The END readout is a click-and-drag control (Bruce,
// Dec 6, 2026, replacing the typed edit): press on the value
// and drag left/right; the audio end moves in milliseconds
// behind the scenes (10 ms per pixel, 1 ms per pixel with
// Shift) while the readout shows the precise m:ss.mmm and
// the waveform's end marker tracks the drag live, so the
// host places the end by watching the marker. On release the
// value commits ONCE through setManualAudioEnd (the manual
// mark, IndexedDB, the server write-through); a drag that
// ends where it started writes nothing. Double-click resets
// to detection (clearManualAudioEnd). The waveform itself is
// untouched by this: waveform clicks and drags are seek only,
// and the marker on it is a visual representation only,
// never draggable. Only a loaded karaoke track can be
// dragged; with nothing (or the filler) loaded the press is
// refused in the log, never silently (the PR #124 lesson).
function wireEndDrag() {
    const label = $('endLabel');
    if (!label || !Waveform || !Waveform.dragAudioEndSec) return;
    label.addEventListener('pointerdown', (e) => {
        const c = state.current;
        if (!c || !c.trackId || isFillerCurrent()) {
            loadLog('END edit unavailable', !c || !c.trackId
                ? 'no karaoke track is loaded'
                : 'the filler is on stage, not a karaoke track');
            return;
        }
        const duration = knownTrackDuration();
        if (!(duration > 0)) {
            loadLog('END edit unavailable', 'the loaded track has no known duration to drag against');
            return;
        }
        // Start from the current effective end: the holder's
        // resolved value when there is one (manual, stored or
        // freshly detected), else the track duration itself.
        const startSec = (typeof c.audioEndSec === 'number' && isFinite(c.audioEndSec))
            ? c.audioEndSec : duration;
        endDrag = {
            trackId: c.trackId, startX: (e && isFinite(e.clientX)) ? e.clientX : 0,
            startSec: startSec, valueSec: startSec, duration: duration
        };
        try { label.setPointerCapture(e.pointerId); } catch (err) {}
        if (e && e.preventDefault) e.preventDefault();
        waveformDrawnSig = '';
        drawWaveform(); // the readout switches to m:ss.mmm for the drag
    });
    label.addEventListener('pointermove', (e) => {
        if (!endDrag) return;
        const c = state.current;
        if (!c || c.trackId !== endDrag.trackId) return;
        const x = (e && isFinite(e.clientX)) ? e.clientX : endDrag.startX;
        const sec = Waveform.dragAudioEndSec(endDrag.startSec, x - endDrag.startX,
            endDrag.duration, !!(e && e.shiftKey));
        endDrag.valueSec = sec;
        // Live only: the holder (which the onset machinery
        // reads) and the marker move with the drag; nothing
        // persists until release.
        c.audioEndSec = sec;
        c.audioTailSec = Math.max(0, endDrag.duration - sec);
        drawWaveform();
    });
    const finishEndDrag = async (commitIt) => {
        if (!endDrag) return;
        const drag = endDrag;
        endDrag = null;
        const track = state.libraryById ? state.libraryById.get(drag.trackId) : null;
        if (commitIt && Math.round(drag.valueSec * 1000) !== Math.round(drag.startSec * 1000)) {
            const savedOk = await setManualAudioEnd(drag.trackId, drag.valueSec);
            if (!savedOk) {
                loadLog('END drag rejected', 'audioEnd=' + drag.valueSec.toFixed(3) +
                    's; track=' + (track ? ((track.artist ? track.artist + ' - ' : '') + track.title) : drag.trackId));
                setStatus('That end position cannot be saved. The end has to be after the start of the track and no later than its end.');
                if (track) applyAudioEndToCurrent(track); // the holder returns to the saved value
            }
        } else if (track) {
            applyAudioEndToCurrent(track); // no net move (or a cancel): the holder returns to the record's value
        }
        waveformDrawnSig = '';
        drawWaveform(); // the readout settles back to m:ss
    };
    label.addEventListener('pointerup', () => { finishEndDrag(true); });
    label.addEventListener('pointercancel', () => { finishEndDrag(false); });
    label.addEventListener('dblclick', async () => {
        const c = state.current;
        if (!c || !c.trackId || isFillerCurrent()) return;
        await clearManualAudioEnd(c.trackId);
        waveformDrawnSig = '';
        drawWaveform();
    });
}

// The START readout drag (Bruce, Dec 14, 2026): the END
// drag's mirror at the head of the track, for the tracks
// where the detector puts the start after the singing has
// already begun (a quiet vocal pickup under the -50 dBFS
// threshold scans as silence). Press on the START value and
// drag left/right; the audio start moves in milliseconds
// behind the scenes (10 ms per pixel, 1 ms per pixel with
// Shift) while the readout shows the precise m:ss.mmm and
// the waveform's start marker tracks the drag live, so the
// host places the start by watching the marker. On release
// the value commits ONCE through setManualAudioStart (the
// manual mark, IndexedDB, the server write-through), and
// detection never overwrites it; a drag that ends where it
// started writes nothing. Double-click resets to detection
// (clearManualAudioStart). The waveform itself is untouched
// by this, exactly as with END: waveform clicks and drags
// are seek only, and the marker on it is a visual
// representation only, never draggable. Only a loaded
// karaoke track can be dragged; with nothing (or the
// filler) loaded the press is refused in the log, never
// silently.
function wireStartDrag() {
    const label = $('startLabel');
    if (!label || !Waveform || !Waveform.dragAudioStartSec) return;
    label.addEventListener('pointerdown', (e) => {
        const c = state.current;
        if (!c || !c.trackId || isFillerCurrent()) {
            loadLog('START edit unavailable', !c || !c.trackId
                ? 'no karaoke track is loaded'
                : 'the filler is on stage, not a karaoke track');
            return;
        }
        const duration = knownTrackDuration();
        if (!(duration > 0)) {
            loadLog('START edit unavailable', 'the loaded track has no known duration to drag against');
            return;
        }
        // Start from the current effective start: the
        // holder's resolved value when there is one (manual,
        // stored or freshly detected), else the head of the
        // track itself.
        const startSec = (typeof c.audioStartSec === 'number' && isFinite(c.audioStartSec))
            ? c.audioStartSec : 0;
        startDrag = {
            trackId: c.trackId, startX: (e && isFinite(e.clientX)) ? e.clientX : 0,
            startSec: startSec, valueSec: startSec, duration: duration
        };
        try { label.setPointerCapture(e.pointerId); } catch (err) {}
        if (e && e.preventDefault) e.preventDefault();
        waveformDrawnSig = '';
        drawWaveform(); // the readout switches to m:ss.mmm for the drag
    });
    label.addEventListener('pointermove', (e) => {
        if (!startDrag) return;
        const c = state.current;
        if (!c || c.trackId !== startDrag.trackId) return;
        const x = (e && isFinite(e.clientX)) ? e.clientX : startDrag.startX;
        const sec = Waveform.dragAudioStartSec(startDrag.startSec, x - startDrag.startX,
            startDrag.duration, !!(e && e.shiftKey));
        startDrag.valueSec = sec;
        // Live only: the holder (which playback's start
        // point reads) and the marker move with the drag;
        // nothing persists until release.
        c.audioStartSec = sec;
        c.audioHeadSec = sec;
        drawWaveform();
    });
    const finishStartDrag = async (commitIt) => {
        if (!startDrag) return;
        const drag = startDrag;
        startDrag = null;
        const track = state.libraryById ? state.libraryById.get(drag.trackId) : null;
        if (commitIt && Math.round(drag.valueSec * 1000) !== Math.round(drag.startSec * 1000)) {
            const savedOk = await setManualAudioStart(drag.trackId, drag.valueSec);
            if (!savedOk) {
                loadLog('START drag rejected', 'audioStart=' + drag.valueSec.toFixed(3) +
                    's; track=' + (track ? ((track.artist ? track.artist + ' - ' : '') + track.title) : drag.trackId));
                setStatus('That start position cannot be saved. The start has to be no earlier than the beginning of the track and no later than its end.');
                if (track) applyAudioStartToCurrent(track); // the holder returns to the saved value
            }
        } else if (track) {
            applyAudioStartToCurrent(track); // no net move (or a cancel): the holder returns to the record's value
        }
        waveformDrawnSig = '';
        drawWaveform(); // the readout settles back to m:ss
    };
    label.addEventListener('pointerup', () => { finishStartDrag(true); });
    label.addEventListener('pointercancel', () => { finishStartDrag(false); });
    label.addEventListener('dblclick', async () => {
        const c = state.current;
        if (!c || !c.trackId || isFillerCurrent()) return;
        await clearManualAudioStart(c.trackId);
        waveformDrawnSig = '';
        drawWaveform();
    });
}

function wireUI() {
    wireMetaEdit('bpmLabel', 'bpmEdit', (trackId, v) => setManualBpm(trackId, v), 'BPM');
    wireMetaEdit('keyLabel', 'keyEdit', (trackId, v) => setManualKey(trackId, v), 'KEY');
    wireEndDrag();
    wireStartDrag();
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
    // Dec 9, 2026: the header's Cancel load button abandons a
    // load sitting in its drive-retry window.
    $('driveRetryCancelBtn').addEventListener('click', cancelDriveRetry);
    $('importXmlBtn').addEventListener('click', importXml);
    // v3.9.52: Add to Karaoke Track DB (files or a whole folder),
    // its review dialog, and the audio-only dialog.
    $('addTracksFilesBtn').addEventListener('click', pickAddFiles);
    $('addTracksFolderBtn').addEventListener('click', pickAddFolder);
    $('addTracksCancelBtn').addEventListener('click', () => {
        $('addTracksDialog').close();
        pendingAddTracks = [];
        if (pendingAddAudio.length) openAddAudioDialog();
    });
    $('addTracksCommitBtn').addEventListener('click', async () => {
        $('addTracksCommitBtn').disabled = true;
        try { await commitAddTracks(); }
        finally {
            $('addTracksCommitBtn').disabled = false;
            $('addTracksDialog').close();
            if (pendingAddAudio.length) openAddAudioDialog();
        }
    });
    $('addAudioSkipBtn').addEventListener('click', () => {
        pendingAddAudio = [];
        $('addAudioDialog').close();
    });
    $('addAudioCommitBtn').addEventListener('click', async () => {
        $('addAudioCommitBtn').disabled = true;
        try { await commitAddAudio(); }
        finally {
            $('addAudioCommitBtn').disabled = false;
            $('addAudioDialog').close();
        }
    });
    $('pickXmlBtn').addEventListener('click', async () => {
        if (!folderAttached) { setStatus('Pick your karaoke folder first.'); return; }
        const h = await pickXmlFile();
        if (h) {
            try { await DB.setMeta('lyrxXmlHandle', { handle: h, name: h.name }); } catch (e) {}
            setImportStatus('LYRX database file picked: ' + h.name + '. Click "Import LYRX database".');
        }
    });
    $('librarySearch').addEventListener('input', () => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => searchLibrary($('librarySearch').value.trim()), 200);
    });
    // v3.9.52: the player-local change-file picker.
    $('changeFileCloseBtn').addEventListener('click', () => {
        changeFileItem = null;
        $('changeFileDialog').close();
    });
    // The dashboard picker debounces its manual search by
    // 200 ms; the player dialog does the same (and matches the
    // player's own library search debounce above).
    $('changeFileSearch').addEventListener('input', () => {
        clearTimeout(changeFileSearchTimer);
        changeFileSearchTimer = setTimeout(renderChangeFileList, 200);
    });
    $('singerBtn').addEventListener('click', () => {
        // The singer window reads the venue's background, logo, and
        // overlays from IndexedDB itself (v3.9.8: venue-scoped keys),
        // so it needs the venue in its URL; without one it falls
        // back to the old global keys.
        const url = state.venueId ? ('singer.html?venue=' + encodeURIComponent(state.venueId)) : 'singer.html';
        singerWindow = window.open(url, 'karaoke-singer', 'width=1280,height=720');
    });
    // Diagnostics menu: the header button toggles the list of
    // diagnostic pages (CDG Tester, Spotify Tester, Load
    // Diagnostics). Picking one opens it in its own tab as
    // before and closes the menu; a click anywhere else, or
    // Escape, closes it too. Pure show/hide: nothing here touches
    // playback, so it is safe to use mid-show.
    const diagBtn = $('diagnosticsBtn');
    const diagMenu = $('diagnosticsMenu');
    if (diagBtn && diagMenu) {
        const closeDiagMenu = () => {
            diagMenu.hidden = true;
            diagBtn.setAttribute('aria-expanded', 'false');
        };
        diagBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const open = diagMenu.hidden;
            diagMenu.hidden = !open;
            diagBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
        });
        diagMenu.addEventListener('click', closeDiagMenu);
        document.addEventListener('click', (e) => {
            if (!diagMenu.hidden && !e.target.closest('.diag-menu')) closeDiagMenu();
        });
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') closeDiagMenu();
        });
    }
    $('editSaveBtn').addEventListener('click', saveEdit);
    // Recheck (corrupt-mark recheck): the Edit panel's button
    // re-reads the edited track's file; the library's Recheck
    // All sweeps every marked track. Both repaint the library
    // list afterwards so cleared badges disappear at once.
    $('editRecheckBtn').addEventListener('click', async () => {
        if (!editingTrackId) return;
        const track = state.libraryById.get(editingTrackId);
        if (!track || !track.corrupted) return;
        const btn = $('editRecheckBtn');
        btn.disabled = true;
        const ok = await recheckCorruptedTrack(track);
        btn.disabled = false;
        if (ok) {
            $('editCorruptRow').style.display = 'none';
            setStatus('Recheck passed: ' + (track.artist ? track.artist + ' - ' : '') + track.title + ' reads clean, the mark is cleared.');
        } else {
            $('editCorruptInfo').textContent = corruptMarkSummary(track.corrupted);
            setStatus('Recheck failed: ' + (track.artist ? track.artist + ' - ' : '') + track.title + ' is still marked. ' + (track.corrupted ? track.corrupted.reason : ''));
        }
        await searchLibrary();
    });
    $('recheckAllBtn').addEventListener('click', async () => {
        const btn = $('recheckAllBtn');
        btn.disabled = true;
        const res = await recheckAllCorruptedTracks();
        btn.disabled = false;
        setStatus('Rechecked ' + res.total + ' marked track' + (res.total === 1 ? '' : 's') + ': ' +
            res.cleared + ' cleared, ' + (res.total - res.cleared) + ' still marked.');
        await searchLibrary();
    });
    // v3.9.52: the queue row's pencil button (edit singer).
    $('editSingerSaveBtn').addEventListener('click', saveEditSinger);
    $('editSingerCancelBtn').addEventListener('click', () => {
        editSingerItem = null;
        $('editSingerDialog').close();
    });
    $('editCancelBtn').addEventListener('click', () => {
        $('editPanel').style.display = 'none';
        editingTrackId = null;
    });
    $('clearQueueBtn').addEventListener('click', async () => {
        if (!(await askPlayerConfirm('Clear the whole queue?'))) return;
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
        // Play/Pause while a host Stop fade is running: leave
        // the dying track alone; its teardown owns the stage.
        if (stopFadeInProgress) return;
        if (!state.current) {
            // v3.9.43: an explicit host Play: PLAY_FADE_MS.
            await loadNowPlaying(true, undefined, PLAY_FADE_MS);
            return;
        }
        if (state.playing) {
            pausePlayback();
        } else {
            await resumePlayback();
        }
    });
    $('stopBtn').addEventListener('click', async () => {
        // v3.9.53: Stop is a track ending too. With Auto start
        // on and filler configured, the song ends (marked sung,
        // like a natural end) and the filler takes the gap; the
        // queue never autoplays the next karaoke track. In every
        // other case Stop keeps its plain v3.9.52 meaning: halt
        // the loaded track so Play can restart it.
        // v3.9.56: the filler mode no longer gates this either:
        // Auto start plus a configured source is enough, and
        // onTrackEnded arms the mode on the way through.
        // Dec 6, 2026: either way the track first fades out
        // over STOP_FADE_MS (runStopFade): in the Auto start
        // case the fade runs before onTrackEnded takes over,
        // so the end flow itself is unchanged, and in the
        // plain case stopPlaybackWithFade fades and then runs
        // the ordinary stop teardown.
        if (state.current && !isFillerCurrent() &&
            autoMusicOn() && fillerConfigured()) {
            await runStopFade(state.current);
            await onTrackEnded();
            return;
        }
        await stopPlaybackWithFade();
    });
    // v3.9.52: the Prev/Next transport buttons are gone (they do
    // not fit the host's workflow). Play covers the job: with
    // nothing playing it starts the next queued song (the
    // playBtn handler above), and each queue row keeps its own
    // Play button. The queue.prev()/next() model methods and the
    // dashboard 'next' command handler stay for compatibility;
    // nothing in the UI calls them now.
    // Waveform seek: click or drag on the waveform. This is
    // the old range bar's contract, kept and completed: the
    // range bar only committed the seek on release ('change')
    // after showing the dragged position in the TIME readout;
    // the waveform shows the dragged position as the overlay
    // itself while dragging (state.seeking keeps tick from
    // fighting it) and commits on release. A plain click is a
    // press + release at one spot, so it seeks at once.
    const waveformEl = $('waveform');
    waveformEl.addEventListener('pointerdown', (e) => {
        if (!state.current || isFillerCurrent()) return;
        state.seeking = true;
        waveformScrubFraction = waveformFractionFromEvent(e);
        try { waveformEl.setPointerCapture(e.pointerId); } catch (err) {}
        drawWaveform();
        e.preventDefault();
    });
    waveformEl.addEventListener('pointermove', (e) => {
        if (!state.seeking) return;
        waveformScrubFraction = waveformFractionFromEvent(e);
        drawWaveform();
    });
    const endWaveformSeek = (e) => {
        if (!state.seeking) return;
        state.seeking = false;
        const fraction = waveformScrubFraction;
        waveformScrubFraction = null;
        if (fraction !== null) seekTo(Waveform.timeForFraction(fraction, knownTrackDuration()));
        waveformDrawnSig = '';
        drawWaveform();
    };
    waveformEl.addEventListener('pointerup', endWaveformSeek);
    waveformEl.addEventListener('pointercancel', endWaveformSeek);
    // Redraw at the new width when the window resizes (the
    // draw signature includes the canvas size, so this is a
    // straight redraw, not a re-layout hack).
    if (typeof window.addEventListener === 'function') {
        window.addEventListener('resize', () => { drawWaveform(); });
    }
    $('volumeSlider').addEventListener('input', () => {
        state.volume = Number($('volumeSlider').value) / 100;
        // Mirror into the settings object in memory (the
        // persist happens once on release, below), so a settings
        // repaint mid-drag cannot paint a stale level and the
        // sync payload never reports one either.
        if (state.settings) state.settings.volume = state.volume;
        // applyGain / applySpotifyVolume / applyFillerGain
        // multiply by the current fade level, so moving the
        // slider mid-fade does not cancel the fade or jump the
        // volume.
        applyGain();
        applySpotifyVolume();
        applyFillerGain();
        updateVolumeLabels(); // v3.9.52: the percentage readout
    });
    // The overall volume persists once, on release (Bruce,
    // Dec 8, 2026: retained show to show), the same
    // release-persist the filler volume uses. The drag itself
    // stays gain-only per tick, like it has always been.
    $('volumeSlider').addEventListener('change', () => {
        state.volume = Number($('volumeSlider').value) / 100;
        saveSetting('volume', state.volume);
    });
    // v3.9.28: filler volume slider (Settings, Filler music).
    // A separate setting from the karaoke volume above: it
    // multiplies only the filler paths, and it persists as a
    // global setting, so the dashboard slider shares it.
    // v3.9.36: the re-apply also writes the playback-controls
    // copy of the slider, so the two stay in sync while either
    // is dragged. Dec 8, 2026: the per-tick work is throttled
    // (see onFillerVolumeInput above): the value, the sibling
    // slider, and the readouts update at once, the gain
    // applies run about five times a second, and the persist
    // happens once on release.
    $('fillerVolumeSlider').addEventListener('input', () => onFillerVolumeInput($('fillerVolumeSlider')));
    $('fillerVolumeSlider').addEventListener('change', () => onFillerVolumeChange($('fillerVolumeSlider')));
    // Ticker size slider (Settings, Ticker): a percentage of
    // the singer display's base ticker size, saved per venue
    // like the other ticker settings. saveSetting broadcasts
    // the settings, so the singer window (and the preview,
    // which is the same page) resizes its ticker live while
    // the slider moves; the re-apply keeps the slider and its
    // percentage readout in step with the stored value.
    const tickerSizeSlider = $('tickerSizeSlider');
    if (tickerSizeSlider) tickerSizeSlider.addEventListener('input', () => {
        saveSetting('tickerSize', Number(tickerSizeSlider.value));
        applySettingsToUI();
    });
    // Ticker speed slider (Settings, Ticker): a percentage of
    // the ticker's base scroll pace, saved per venue like the
    // other ticker settings. saveSetting broadcasts the
    // settings, so the singer window (and the preview, which is
    // the same page) re-paces its ticker live while the slider
    // moves; the re-apply keeps the slider and its percentage
    // readout in step with the stored value.
    const tickerSpeedSlider = $('tickerSpeedSlider');
    if (tickerSpeedSlider) tickerSpeedSlider.addEventListener('input', () => {
        saveSetting('tickerSpeed', Number(tickerSpeedSlider.value));
        applySettingsToUI();
    });
    // v3.9.36: filler volume slider in the playback controls,
    // under the karaoke volume slider. Same setting as the
    // Settings slider above (and the dashboard slider): one
    // shared fillerVolume, re-applied to both copies on input.
    $('fillerVolumeSliderPlayback').addEventListener('input', () => onFillerVolumeInput($('fillerVolumeSliderPlayback')));
    $('fillerVolumeSliderPlayback').addEventListener('change', () => onFillerVolumeChange($('fillerVolumeSliderPlayback')));
    // v3.9.36: Start/Stop filler in the playback controls. Same
    // action as the dashboard Start filler button: setFiller is
    // the one function both paths use, and the next sync poll
    // reports fillerOn to the server, so the dashboard button
    // follows this one (and vice versa).
    $('fillerToggleBtn').addEventListener('click', async () => {
        // Toggle the SOUNDING state the label shows, not the
        // persisted mode: after a stage takeover the mode is
        // still on but nothing is sounding, and this press is a
        // Start, exactly as the label offers.
        await setFiller(!fillerActuallyPlaying());
    });
    updateFillerToggleBtn();
    $('pitchDownBtn').addEventListener('click', () => setPitch(state.pitch - 1));
    $('pitchUpBtn').addEventListener('click', () => setPitch(state.pitch + 1));
    $('pitchResetBtn').addEventListener('click', () => setPitch(0));
    // Per-track volume trim (Dec 8, 2026): the third volume
    // bar, in the playback controls under the filler volume.
    // The drag applies the loaded track's trim live and writes
    // nothing; the release saves the trim onto the track's
    // record (onTrackVolumeInput / persistTrackVolume, beside
    // the sync controls' functions). Wired here with the other
    // per-track control, not beside the volume sliders: the
    // volume-persistence tests extract the volume/filler
    // wiring region verbatim, and this bar is not part of it.
    $('trackVolumeSlider').addEventListener('input', onTrackVolumeInput);
    $('trackVolumeSlider').addEventListener('change', () => { persistTrackVolume(); });
    const trackSyncSlider = $('trackSyncSlider');
    if (trackSyncSlider) trackSyncSlider.addEventListener('input', () => { setTrackSyncOffsetMs(Number(trackSyncSlider.value)); });
    const trackSyncResetBtn = $('trackSyncResetBtn');
    if (trackSyncResetBtn) trackSyncResetBtn.addEventListener('click', () => { setTrackSyncOffsetMs(0); });
    const outputDeviceSel = $('karaokeOutputDeviceSel');
    if (outputDeviceSel) outputDeviceSel.addEventListener('change', () => { setKaraokeOutputDevice(outputDeviceSel.value); });
    // Dec 9, 2026: the device-list unlock. Going to pick a
    // device while the list is still locked surfaces the
    // in-page explanation; the buttons run or dismiss the
    // ask, and the Permissions panel's Allow buttons route
    // through askPermission.
    if (outputDeviceSel) outputDeviceSel.addEventListener('focus', () => { if (deviceListLocked()) beginDeviceUnlock(); });
    const showAudioDevicesBtn = $('showAudioDevicesBtn');
    if (showAudioDevicesBtn) showAudioDevicesBtn.addEventListener('click', () => { beginDeviceUnlock(); });
    const deviceUnlockContinueBtn = $('deviceUnlockContinueBtn');
    if (deviceUnlockContinueBtn) deviceUnlockContinueBtn.addEventListener('click', () => { requestMicForDeviceList(); });
    const deviceUnlockCancelBtn = $('deviceUnlockCancelBtn');
    if (deviceUnlockCancelBtn) deviceUnlockCancelBtn.addEventListener('click', () => { cancelDeviceUnlock(); });
    const permissionsList = $('permissionsList');
    if (permissionsList) permissionsList.addEventListener('click', (ev) => {
        const t = ev && ev.target;
        const b = t && typeof t.closest === 'function' ? t.closest('[data-perm-ask]') : null;
        if (b) askPermission(b.getAttribute('data-perm-ask'));
    });
    const systemSyncSlider = $('systemSyncSlider');
    if (systemSyncSlider) systemSyncSlider.addEventListener('input', () => { setSystemSyncOffsetMs(Number(systemSyncSlider.value)); });
    const systemSyncResetBtn = $('systemSyncResetBtn');
    if (systemSyncResetBtn) systemSyncResetBtn.addEventListener('click', () => { setSystemSyncOffsetMs(0); });
    const deviceSyncSlider = $('deviceSyncSlider');
    if (deviceSyncSlider) deviceSyncSlider.addEventListener('input', () => { setDeviceSyncTrimMs(Number(deviceSyncSlider.value)); });
    const deviceSyncResetBtn = $('deviceSyncResetBtn');
    if (deviceSyncResetBtn) deviceSyncResetBtn.addEventListener('click', () => { setDeviceSyncTrimMs(0); });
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
    bindSetting('tickerEnabledChk', 'tickerEnabled', el => el.checked);
    bindSetting('tickerTextInput', 'tickerText');
    bindSetting('tickerIncludeNextChk', 'tickerIncludeNext', el => el.checked);
    bindSetting('tickerCountInput', 'tickerCount', el => Number(el.value));
    bindSetting('tickerFormatSel', 'tickerFormat');
    bindSetting('fillerSourceSel', 'fillerSource');
    bindSetting('autoMusicChk', 'autoMusic', el => el.checked);
    // v3.9.36: auto start checkbox in the playback controls.
    // Same autoMusic setting as the Settings checkbox above
    // (and the dashboard toggle). A change in either checkbox
    // re-applies the settings UI so the other one follows at
    // once; a dashboard toggle arrives via the filler-auto
    // command, which already re-applies.
    bindSetting('autoMusicPlaybackChk', 'autoMusic', el => el.checked);
    $('autoMusicChk').addEventListener('change', () => applySettingsToUI());
    $('autoMusicPlaybackChk').addEventListener('change', () => applySettingsToUI());
    bindSetting('spotifyClientIdInput', 'spotifyClientId');
    bindSetting('spotifyPlaylistSel', 'spotifyPlaylistId');
    // Filler folder (v3.9.12): a separate folder for background
    // music, picked on this machine like the karaoke folder.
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
            fillerStopReason = 'manual (filler source change in player settings)';
            fadeOutFiller().then(() => {
                fillerStartSource = 'manual (filler source change in player settings)';
                return startFillerTrack();
            }).then(() => { fillerStartSource = ''; });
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
            syncLibraryFromMaster().catch(() => {});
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
    const downloadBtn = $('downloadBackupBtn');
    if (downloadBtn) downloadBtn.addEventListener('click', downloadServerBackup);
    const xmlBtn = $('writeBackBtn');
    if (xmlBtn) xmlBtn.addEventListener('click', writeBackXml);
}

// --- init ------------------------------------------------------------------------
// v3.9.17: show the running server version in the footer (from
// GET /api/config, which returns the server's VERSION constant),
// so the host can tell which version is running. The endpoint is
// public and needs no auth; same origin, so a relative URL works.
// The same response carries the server's Spotify redirect URI
// (SPOTIFY_REDIRECT_URI in the server .env, instance config that
// is never hardcoded in the player); it is stored on the Spotify
// lib for the link flow and shown in the Spotify settings hint.
let serverConfig = null;
async function fetchServerVersion() {
    try {
        const res = await fetch('/api/config');
        if (!res.ok) return;
        const data = await res.json();
        serverConfig = data;
        const el = $('serverVersionLabel');
        if (el && data.version) el.textContent = 'v' + data.version;
        if (window.KaraokeSpotify && window.KaraokeSpotify.setRedirectUri) {
            window.KaraokeSpotify.setRedirectUri(data.spotifyRedirectUri || '');
        }
        const uriEl = $('spotifyRedirectUriText');
        if (uriEl) uriEl.textContent = data.spotifyRedirectUri || 'not configured on this server';
        // Name the URI this installation needs, derived from the
        // address in use, so a fresh install is never left guessing
        // what to register (Bruce, Dec 7, 2026: the URI changes
        // with every install's URL, and the panel only echoed the
        // configured value or "not configured").
        const derivedEl = $('spotifyRedirectDerived');
        if (derivedEl) {
            const own = window.location.origin + '/player/';
            const configured = data.spotifyRedirectUri || '';
            if (!configured) {
                derivedEl.textContent = 'This installation\u2019s redirect URI should be ' + own + ': register that exact URI in your Spotify app, and set SPOTIFY_REDIRECT_URI in the server .env (or set SITE_URL to this address) to match.';
            } else if (data.spotifyRedirectUriSource === 'siteUrl') {
                derivedEl.textContent = 'Derived from SITE_URL in the server .env; set SPOTIFY_REDIRECT_URI only if this instance needs a different one.';
            } else if (configured !== own) {
                derivedEl.textContent = 'Note: this page is open at ' + window.location.origin + ', whose player URI would be ' + own + '. Spotify will send you to the configured URI above.';
            } else {
                derivedEl.textContent = '';
            }
        }
    } catch (e) { /* offline or unreachable: leave the placeholder */ }
}
// --- Warm-up (v3.9.52) -------------------------------------------------------
// Bruce item 17: the FIRST karaoke Play of a session was very
// slow and later plays fast. The cold costs are the audio
// context and codec priming, the pitch engine's first run, the
// zip reader's first load, and the first read + decode of a
// song off the external drive. On load, the player warms all of
// them behind a full-page overlay (black at 50% opacity, a
// loading bar, clicks blocked) so the first real Play is as
// fast as the rest. Warm-up is best-effort: any step may fail
// (no folder, empty queue) and the overlay still lifts, and a
// hard timeout guarantees the overlay can never trap the page.
let warmCache = null; // {trackId, audioBuf, cdgBuf, audioBuffer, audioEntry, cdgEntry, queueId}
// Dec 8, 2026 (the Flowers re-cue): the staged track's
// retained warm copy. A load that consumes the warm cache used
// to drop the entry outright (warmCache = null at the decode
// skip), so the decoded copy of the track that had JUST taken
// the stage existed only as the playing buffer, and a re-cue
// of that same track (host stops it, presses Play again) had
// to go back to the drive. That is the whole Flowers failure:
// the copy was gone before the next-track prefetch for "Crazy"
// even finished (its own drive read timed out), and the re-cue
// died on the dead drive. The consumed entry now moves here at
// the load's commit point, keyed to the staged queue item, and
// a re-cue of that item re-enters through it with no drive
// read. The prefetch slot (warmCache) stays single and cycles
// exactly as before, so the next track's instant start is
// untouched; this is the spec's second slot, used because the
// skip-only shape cannot help: consumption, not eviction, is
// what dropped the copy.
let stagedCache = null; // same shape as warmCache, for the track on stage
let warmupInfo = { done: false, steps: [] };
// v3.9.54: the in-flight warm-up prefetch, so a Play that
// arrives while it is still running waits for it instead of
// paying the full cold load alongside it (see loadTrack).
let warmPrefetchPromise = null;
let warmPrefetchTrackId = null;

function setWarmupProgress(pct, note) {
    const fill = $('warmupBarFill');
    if (fill) fill.style.width = pct + '%';
    const el = $('warmupNote');
    if (el && note) el.textContent = note;
}

function hideWarmupOverlay() {
    const overlay = $('warmupOverlay');
    if (overlay) overlay.style.display = 'none';
}

// A tiny valid WAV (a few samples of silence) for priming
// decodeAudioData without any real file.
function tinyWavBytes() {
    const sampleRate = 44100;
    const frames = 64;
    const buf = new ArrayBuffer(44 + frames * 2);
    const v = new DataView(buf);
    const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
    writeStr(0, 'RIFF'); v.setUint32(4, 36 + frames * 2, true); writeStr(8, 'WAVE');
    writeStr(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
    v.setUint16(22, 1, true); v.setUint32(24, sampleRate, true);
    v.setUint32(28, sampleRate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    writeStr(36, 'data'); v.setUint32(40, frames * 2, true);
    return buf;
}

function primePitchEngine() {
    // Construct the SoundTouch chain once and pull samples
    // through it, so the first real song does not pay the
    // engine's startup cost. Output is never connected.
    const len = Math.floor(audioCtx.sampleRate * 0.05);
    const buf = audioCtx.createBuffer(2, len, audioCtx.sampleRate);
    const src = new WebAudioBufferSource(buf);
    const st = new SoundTouch();
    const filter = new SimpleFilter(src, st);
    const target = new Float32Array(2048);
    for (let i = 0; i < 4; i++) filter.extract(target, 1024);
}

async function primeZip() {
    if (typeof JSZip === 'undefined') return;
    const zip = new JSZip();
    zip.file('warmup.txt', 'warmup');
    const buf = await zip.generateAsync({ type: 'arraybuffer' });
    const back = await JSZip.loadAsync(buf);
    await back.file('warmup.txt').async('string');
}

// Read + inflate + decode the first playable queued track into
// warmCache, so its Play skips the cold drive read and decode.
// Read-only on the track record (entry matching mirrors
// loadTrack's rules without writing back).
async function prefetchFirstTrack() {
    if (!state.queue) return;
    // v3.9.54: warm the track Play will actually load. The old
    // pick took the first queue item with a trackId, paused or
    // not, wherever nowPlaying pointed; loadNowPlaying plays
    // the nowPlaying item (or the first unpaused one), so a
    // paused head or an advanced pointer meant the pre-read
    // warmed a track nobody was about to play and the real
    // first Play still loaded cold.
    const q = state.queue.state;
    const head = q.queue.find(i => i.queueId === q.nowPlaying && !i.paused)
        || q.queue.find(i => !i.paused);
    if (typeof isUnattachedItem === 'function' && isUnattachedItem(head)) { loadLog('warm-up prefetch skipped', 'the first queued song has no track attached'); return; }
    const item = q.queue.find(i => i.queueId === q.nowPlaying && !i.paused && i.trackId)
        || q.queue.find(i => !i.paused && i.trackId);
    if (!item) { loadLog('warm-up prefetch skipped', 'no playable track in the queue'); return; }
    const track = state.libraryById.get(item.trackId);
    if (!track || track.missing || (track.kind !== 'cdg' && track.kind !== 'audio')) {
        loadLog('warm-up prefetch skipped', 'the first track is missing or not a cdg/audio track');
        return;
    }
    warmPrefetchTrackId = track.id;
    loadLog('warm-up prefetch start', (track.artist ? track.artist + ' - ' : '') + track.title);
    const cache = await buildWarmCache(track);
    if (!cache) { loadLog('warm-up prefetch skipped', 'the track file is not on the drive'); return; }
    cache.queueId = item.queueId;
    warmCache = cache;
    loadLog('warm-up prefetch end', 'bytes and decoded audio cached for ' +
        (track.artist ? track.artist + ' - ' : '') + track.title);
}

// Read a track all the way into a warm-cache object: resolve
// it on the drive, read the bytes, unzip, inflate, decode the
// audio, WITHOUT storing the result: the caller decides
// whether the read is still wanted when it finishes. Shared by
// the warm-up prefetch above (the first track, at boot) and
// the next-track prefetch below (v3.9.56). Read-only on the
// track record (entry matching mirrors loadTrack's rules
// without writing back). Returns null when the track cannot
// be pre-read (file gone, no mp3+cdg pair, missing sibling).
async function buildWarmCache(track) {
    // v3.9.57: a track already marked corrupted is not read
    // again by a prefetch: the read would fail the same way and
    // the diagnostics would fill with the same failure on every
    // queue change. The host can still Play it by hand (loadTrack
    // does not skip corrupted tracks); a prefetch never needs to.
    if (track.corrupted) {
        loadLog('prefetch skipped', (track.artist ? track.artist + ' - ' : '') + track.title + ' is marked corrupted');
        return null;
    }
    // Playback pacing (v3.9.60): while a karaoke track is on
    // stage, yield to the main thread between the warm build's
    // phases (drive read, inflate, decode, audio-end scan), so
    // the build never runs as one unbroken chain of work
    // against the performance; it still runs concurrently and
    // completes when it completes, well before the song ends
    // in the normal case. The condition is re-checked at every
    // phase, so a build that starts during a song runs its
    // remaining phases at full speed once the stage is clear,
    // and a build with nothing playing never yields at all
    // (exactly the old behavior). Bruce's ruling, Dec 5 2026:
    // the playing track is the priority; warm work does not
    // need to be instantaneous. The first paced phase of a
    // build logs once, so a throttled run is diagnosable
    // without a line per phase.
    let warmPaced = false;
    const paceWarmPhase = async () => {
        if (!karaokeBusy()) return;
        if (!warmPaced) {
            warmPaced = true;
            loadLog('warm build throttled', 'a song is on stage: building the warm cache for ' +
                (track.artist ? track.artist + ' - ' : '') + track.title + ' in yielding slices');
        }
        await new Promise(r => setTimeout(r, 0));
    };
    await paceWarmPhase();
    const file = await fileForTrack(track);
    if (!file) return null;
    let audioBuf = null, cdgBuf = null, audioEntry = '', cdgEntry = '';
    if (track.kind === 'cdg' && track.source === 'zip') {
        // v3.9.57: the prefetch reads the same zip the load path
        // does, so the same corruption determination applies
        // here: a zip that cannot be opened or inflated marks
        // the track corrupted (and the prefetch just yields no
        // cache, as before). A missing file (null above) and a
        // zip with no pair inside (null below) are not
        // corruption and stay unmarked.
        let zip;
        try {
            zip = await openZipArchive(file);
        } catch (e) {
            // v3.9.82: a drive read timeout is not corruption:
            // the archive was never read. The timeout is
            // already logged; the prefetch just yields no
            // cache and the track stays unmarked.
            if (e && e.driveReadTimeout) return null;
            await markTrackCorrupted(track, e);
            return null;
        }
        let aE = track.audioEntry ? zip.file(track.audioEntry) : null;
        let cE = track.graphicsEntry ? zip.file(track.graphicsEntry) : null;
        const matched = ResolveLib.findZipPairForTrack(Object.keys(zip.files), track);
        if (matched && ResolveLib.zipPairMatchesTrack(matched, track)) {
            aE = zip.file(matched.audioEntry); cE = zip.file(matched.graphicsEntry);
        } else if ((!aE || !cE) && matched) {
            aE = zip.file(matched.audioEntry); cE = zip.file(matched.graphicsEntry);
        }
        if (!aE || !cE) return null;
        audioEntry = aE.name; cdgEntry = cE.name;
        try {
            audioBuf = await aE.async('arraybuffer');
            cdgBuf = await cE.async('arraybuffer');
        } catch (e) {
            // v3.9.82: same guard as the open above: only the
            // zip.js fallback's entry reads are drive reads,
            // and a timeout there is the drive, not corruption.
            if (e && e.driveReadTimeout) return null;
            await markTrackCorrupted(track, e);
            return null;
        }
    } else if (track.kind === 'cdg') {
        const cdgFile = await siblingFile(track, track.graphicsPath);
        if (!cdgFile) return null;
        // v3.9.82: the byte reads get the drive-read bound
        // too (see raceReadTimeout): a read that never
        // settles must fail this prefetch, not hang it.
        audioBuf = await raceReadTimeout(file.arrayBuffer(), 'reading ' + (file.name || 'the audio file'));
        cdgBuf = await raceReadTimeout(cdgFile.arrayBuffer(), 'reading ' + (cdgFile.name || 'the cdg file'));
    } else {
        audioBuf = await raceReadTimeout(file.arrayBuffer(), 'reading ' + (file.name || 'the audio file'));
    }
    await paceWarmPhase();
    ensureAudio();
    // Decode a copy: decodeAudioData detaches its input, and the
    // cached bytes are still needed for the blob URL at Play.
    const audioBuffer = await audioCtx.decodeAudioData(audioBuf.slice(0));
    await paceWarmPhase();
    const cache = { trackId: track.id, audioBuf, cdgBuf, audioBuffer, audioEntry, cdgEntry, queueId: null };
    // Trailing-silence onset: the prefetch computes the audio
    // end from the decoded buffer now, so a prefetched track
    // already knows where its audio stops when Play takes the
    // cache (loadTrack copies the fields onto the load).
    noteAudioEnd(cache, (track.artist ? track.artist + ' - ' : '') + track.title);
    // The music-start marker rides the prefetch the same
    // way, so a prefetched track already knows where its
    // music begins when Play takes the cache.
    noteAudioStart(cache, (track.artist ? track.artist + ' - ' : '') + track.title);
    // Tempo + key detection rides the prefetch (see
    // maybeAnalyseTrack): it is scheduled, not run inline, so
    // the cache above is not delayed by it, and a Play waiting
    // on this prefetch never waits on the analysis.
    maybeAnalyseTrack(track, audioBuffer);
    return cache;
}

// --- next-track prefetch (v3.9.56) -----------------------------------
// Bruce's Dec 5 2026 load log settled where the first-load
// delay lives: the drive file read took 6.2 s and 12.6 s on
// the first two loads after boot (0.94 s and 0.005 s once the
// drive was awake), while unzip, inflate and decode were each
// under a second. So while a song plays, the next track Play
// would load is run through the whole pipeline in the
// background (buildWarmCache, the warm-up prefetch's reader)
// and held in the warm cache, keyed to its queue entry, so
// starting it is instant and loadTrack can report a prefetch
// hit. Only one track is ever held: a queue change that
// changes what is next discards the old prefetch, and a manual
// load of a different track abandons it (see loadTrack).
let nextPrefetch = null; // {queueId, trackId, promise}
let nextPrefetchGen = 0;

function invalidateNextPrefetch(reason) {
    if (!nextPrefetch) return;
    loadLog('next-track prefetch discarded', reason);
    if (warmCache && warmCache.queueId === nextPrefetch.queueId) warmCache = null;
    nextPrefetch = null;
    nextPrefetchGen++;
}

function startNextPrefetch(item, track) {
    const gen = ++nextPrefetchGen;
    const label = (track.artist ? track.artist + ' - ' : '') + track.title;
    loadLog('next-track prefetch start', (item.singer ? item.singer + ' - ' : '') + label);
    const promise = (async () => {
        let cache = null;
        try { cache = await buildWarmCache(track); } catch (e) { cache = null; }
        if (gen !== nextPrefetchGen) return; // superseded: the discard was already logged
        if (cache) {
            cache.queueId = item.queueId;
            warmCache = cache;
            loadLog('next-track prefetch end', 'bytes and decoded audio cached for ' + label);
        } else {
            loadLog('next-track prefetch skipped', 'the next track could not be pre-read: ' + label);
        }
    })();
    nextPrefetch = { queueId: item.queueId, trackId: track.id, promise };
}

// Keep the next-track prefetch aimed at the track Play would
// load after the one on stage. Called when a track finishes
// loading (finishLoad) and after every queue change
// (refreshQueue): a reorder, a removal, or a pause that
// changes what is next re-aims or discards the prefetch.
function maybePrefetchNext() {
    if (!state.queue) return;
    const cur = state.current;
    if (!cur || !cur.item || isFillerCurrent()) {
        // Nothing (or only filler) on stage: start nothing
        // here, the boot warm-up covers the first track. An
        // existing prefetch survives only while its entry is
        // still queued and unpaused.
        if (nextPrefetch) {
            const still = state.queue.state.queue.some(i => i.queueId === nextPrefetch.queueId && !i.paused);
            if (!still) invalidateNextPrefetch('the prefetched entry left the queue');
        }
        return;
    }
    // PR 3: the prefetch aims at the NEXT row only. When that
    // row is unattached it is not loadable, and the show will
    // hold on it, so nothing behind it is prefetched either.
    const item = nextSingers(10)[0] || null;
    if (item && typeof isUnattachedItem === 'function' && isUnattachedItem(item)) {
        if (nextPrefetch) invalidateNextPrefetch('the next row has no track attached');
        return;
    }
    if (!item) {
        if (nextPrefetch) invalidateNextPrefetch('nothing follows the playing track');
        return;
    }
    if (nextPrefetch && nextPrefetch.queueId === item.queueId) return;
    if (nextPrefetch) invalidateNextPrefetch('what plays next changed');
    const track = state.libraryById.get(item.trackId);
    if (!track || track.missing || (track.kind !== 'cdg' && track.kind !== 'audio')) return;
    startNextPrefetch(item, track);
}

async function warmUpPlayer() {
    const steps = [];
    // v3.9.54: yield to the browser after each progress update
    // so the bar actually paints the new width before the next
    // (possibly long) stage starts; without the yield the whole
    // warm-up ran in one task burst and the bar appeared to jump
    // from 0 to gone. Every stage is also written to the load
    // log, so a slow stage is visible in Load Diagnostics.
    const stage = async (pct, note, name) => {
        setWarmupProgress(pct, note);
        loadLog('warm-up stage start', name);
        await new Promise(r => setTimeout(r, 0));
    };
    const run = (async () => {
        try {
            await stage(62, 'Starting the audio engine...', 'audio engine');
            await ensureAudio();
            // Dec 8, 2026: the context now exists, so the
            // saved output device can be verified against it
            // (construction already aimed at it) and the
            // device latency the lyric sync folds in can be
            // read, before the first track plays.
            await applyKaraokeOutputDevice();
            steps.push('audio');
            loadLog('warm-up stage end', 'audio engine');
            await stage(70, 'Priming the pitch engine...', 'pitch engine');
            try { primePitchEngine(); steps.push('pitch'); } catch (e) {}
            loadLog('warm-up stage end', 'pitch engine');
            await stage(78, 'Priming the decoder...', 'decoder');
            try { await audioCtx.decodeAudioData(tinyWavBytes()); steps.push('decode'); } catch (e) {}
            loadLog('warm-up stage end', 'decoder');
            await stage(86, 'Priming the zip reader...', 'zip reader');
            try { await primeZip(); steps.push('zip'); } catch (e) {}
            loadLog('warm-up stage end', 'zip reader');
            await stage(93, 'Preparing the first song...', 'first-track prefetch');
            try {
                warmPrefetchPromise = prefetchFirstTrack();
                await warmPrefetchPromise;
                steps.push('prefetch');
            } catch (e) {}
            warmPrefetchPromise = null;
            warmPrefetchTrackId = null;
            loadLog('warm-up stage end', 'first-track prefetch');
            setWarmupProgress(100, 'Ready.');
        } catch (e) { /* best-effort: the overlay lifts regardless */ }
    })();
    // The overlay can never trap the page: 25 s at the outside.
    await Promise.race([run, new Promise(res => setTimeout(res, 25000))]);
    warmupInfo = { done: true, steps };
    hideWarmupOverlay();
}

async function init() {
    // v3.9.54: the warm-up bar reports from the very start of
    // boot. On v3.9.52 the only code that moved the bar was
    // warmUpPlayer, which init calls LAST, after the library
    // load and every restore below; the bar sat at 0% for that
    // whole (slow) stretch and then flashed through the fast
    // warm-up stages, which is why Bruce saw it go "from 0 to
    // no bar". Each boot stage now reports its own progress.
    setWarmupProgress(5, 'Starting the player...');
    loadLog('warm-up stage start', 'player boot');
    initLongTaskWatch();
    state.queue = QueueLib.createQueue({ placement: 'bottom' });
    wireUI();
    fetchServerVersion();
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
    // Dec 8, 2026: the output device dropdown paints from the
    // saved choice at boot, and a device plugging or
    // unplugging re-lists and re-applies (a vanished saved
    // device falls back to the default output; a replugged
    // one takes the output back). The saved device itself is
    // applied when the context is built (warm-up) and at
    // construction, before the first track can play.
    refreshOutputDeviceList();
    // Dec 9, 2026: learn the microphone permission state at
    // boot (it decides whether the device list starts locked)
    // and paint the Permissions panel with it.
    refreshMicPermissionState().then(() => { updateDeviceUnlockUI(); paintPermissionsPanel(); }).catch(() => {});
    if (typeof navigator !== 'undefined' && navigator.mediaDevices && typeof navigator.mediaDevices.addEventListener === 'function') {
        navigator.mediaDevices.addEventListener('devicechange', () => { handleOutputDeviceChange().catch(() => {}); });
    }
    await loadOverlays();
    await migrateLogoOverlay();
    await initSpotify();
    state.queue.state.placement = state.settings.placement || 'bottom';
    restoreQueueSession();
    restoreHistoryOutbox();
    setWarmupProgress(25, 'Loading the library...');
    loadLog('warm-up stage start', 'library load');
    const count = await loadLibraryFromDb();
    loadLog('warm-up stage end', 'library load (' + count + ' tracks)');
    setWarmupProgress(45, 'Library loaded: ' + count + ' tracks. Attaching the drive...');
    // Backup bookkeeping. (Phase 3 removed the catalog version
    // pair that used to be restored here; the stored meta keys
    // are simply never read again.)
    try {
        // The backup dirty set (delta sync) is restored before
        // the never-backed-up check: pending record changes
        // from the last session are owed to the server again.
        await loadBackupDirty();
        const backedUp = await DB.getMeta('backupPushedAt');
        if (count && !backedUp) noteBackupFullDue();
    } catch (e) {}
    const attached = await restoreFolder();
    // Dec 9, 2026: one test read at boot, so a drive that is
    // not answering is known at setup, not at the first song
    // (see checkDriveAtBoot).
    if (attached) await checkDriveAtBoot();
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
    setWarmupProgress(58, 'Drive ready. Preparing the stage...');
    await searchLibrary('');
    refreshQueue();
    updatePlayButton();
    setWarmupProgress(60, 'Warming up the player...');
    loadLog('warm-up stage end', 'player boot');
    // v3.9.52: warm up the cold first-Play paths behind the
    // overlay (audio engine, pitch, decoder, zip reader, and
    // the first queued track read + decoded). Not awaited: the
    // overlay blocks clicks until warmUpPlayer lifts it, and
    // the rest of startup (show link, filler resume) proceeds.
    warmUpPlayer().catch(() => { hideWarmupOverlay(); });
    // v3.9.37: a reloaded tab whose filler mode was on resumes
    // filling the gap at once, instead of sitting silent until
    // the next song ends. Same rule as turning auto music on
    // while the filler is on and nothing is singing (the
    // filler-auto command): mode on, auto music on, nothing
    // playing. When the filler folder has not re-attached yet
    // (permission lapsed), startFillerTrack just reports that
    // and nothing plays; the host Reconnects the folder.
    // v3.9.56: the mode is no longer required here either. Auto
    // start on plus a configured source is enough for a fresh
    // tab to start filling the gap at boot, arming the mode on
    // the way; a tab that never had Start Filler pushed no
    // longer boots into silence.
    // v3.9.57: the start this fires is fire-and-forget and can
    // land seconds later (the Spotify SDK connect); the
    // land-time re-checks inside startFillerTrack /
    // startSpotifyFiller / playFillerFile are what keep a late
    // landing off a karaoke load the host started meanwhile.
    // The latch cannot be set this early in a fresh tab, but
    // the test is here so every automatic path reads the same.
    if (autoMusicOn() && fillerConfigured() && !karaokeBusy() && !state.spotifyFillerPlaying && !state.fillerStopLatch) {
        fillerStartSource = 'auto-start (boot resume)';
        armFillerMode().then(() => startFillerTrack()).then(() => { fillerStartSource = ''; }).catch(() => { fillerStartSource = ''; });
    } else if (autoMusicOn() && fillerConfigured()) {
        fillerLog('start skipped', 'reason=' + (state.fillerStopLatch ? 'stop latch (the host stopped the filler in this gap)' : 'karaoke track loaded or loading, or filler already playing at boot') + '; source=auto-start (boot resume); filler=' + fillerKindForLog());
    } else if (autoMusicOn() && state.filler) {
        fillerLog('start skipped', 'reason=not configured (no Spotify link, no filler folder stored); source=auto-start (boot resume); filler=' + fillerKindForLog());
    }
    decoder.render(cdgCtx);
    requestAnimationFrame(tick);
    // v3.9.29: silence / dead-air cutover while the tab is hidden.
    // Chrome pauses requestAnimationFrame for a hidden tab, so
    // tick() stops; this 500 ms interval keeps the check running.
    // A tab playing audio is exempt from Chrome's intensive timer
    // throttling, so it stays near 500 ms; worst case it is
    // throttled to ~1 Hz and the cutover fires up to ~1 s after
    // the sustained silence elapses.
    // v3.9.38: the 90% auto-sung check rides the same interval,
    // so a song that crosses 90% in a hidden tab is still
    // marked sung on time instead of waiting for the tab to
    // become visible again.
    if (!silenceCheckTimer) silenceCheckTimer = setInterval(() => { checkSilenceCutover(); autoMarkSungAt90(); samplePlaybackStall(); }, SILENCE_CHECK_MS);
    // The trailing-silence onset check rides the same 500 ms
    // cadence for a hidden tab (tick covers the visible one),
    // and the filler pre-load window check rides with it.
    if (!audioEndCheckTimer) audioEndCheckTimer = setInterval(() => { checkAudioEndOnset(); checkFillerPreload(); }, SILENCE_CHECK_MS);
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
        loadLibraryFromDb, searchLibrary, loadTrack, loadManualFiles,
        // Dec 8, 2026: the failed-load stage clear, so a test
        // can drive the guards directly.
        clearStageAfterFailedLoad,
        // Dec 9, 2026: the drive resilience surface: the load
        // retry's cancel, and the probe / boot check /
        // keep-alive the folder attach runs.
        cancelDriveRetry, probeDrive, checkDriveAtBoot, driveKeepAliveTick,
        getDriveKeepAliveOn: () => !!driveKeepAliveTimer, forgetFolder,
        // Corrupt-mark recheck: a fresh full read that clears
        // or refreshes a mark (see recheckCorruptedTrack).
        recheckCorruptedTrack, recheckAllCorruptedTracks, recheckPickerRowTrack, zipErrorKind,
        // Deflate64 fallback reader (zip.js behind openZipArchive).
        openZipArchive,
        // v3.9.52: warm-up state for tests.
        warmUpPlayer, getWarmupInfo: () => warmupInfo, getWarmCache: () => warmCache,
        // Dec 8, 2026: the staged track's retained warm copy.
        getStagedCache: () => stagedCache,
        resolver: function () { return resolver; },
        initServerLink, applyServerCommands, applyServerRequests, updateNewRequestIndicator,
        openChangeFileDialog, applyChangeFile, openEditSingerDialog, saveEditSinger,
        isUnattachedItem, holdUnattached, mergeDirectInsertRows, adoptDirectInsertRows, playQueueItem,
        syncBody, backupForPush,
        // Delta library sync: the dirty-set API, so tests can
        // drive a change and read the job the link would send.
        backupDeltaForPush, noteBackupRecordChanged, noteBackupRecordDeleted,
        handleBackupDeltaPushed, handleBackupDeltaNeedsFull,
        getBackupDirtyState: () => ({
            size: backupDirtyMap.size, seq: backupDirtySeq, fullDue: backupFullDue,
            entries: [...backupDirtyMap.entries()].map(([id, e]) => ({ id, rec: e.rec, seq: e.seq }))
        }),
        setFiller, startFillerTrack, karaokeBusy, writeBackXml, restoreBackup,
        backupNow, resumePlayback,
        loadOverlays, saveOverlays, migrateLogoOverlay, broadcastOverlays,
        resolveVenueId, migrateVenueSettings, updateSingerMirror,
        saveSetting, setFillerStatus, fadeOutFiller, autoMusicOn,
        sync: { clampSyncMs, trackSyncOffsetMs, systemSyncOffsetMs, deviceSyncTrimMs, currentOutputDeviceLabel, effectiveSyncOffsetMs, graphicsPositionSeconds, updateSyncUI, setTrackSyncOffsetMs, setSystemSyncOffsetMs, setDeviceSyncTrimMs, sanitiseTrack, baseOffsetMs: LYRICS_BASE_OFFSET_MS },
        // Dec 8, 2026: the karaoke output device surface.
        outputDevice: {
            supported: karaokeOutputSupported, setDevice: setKaraokeOutputDevice,
            applyDevice: applyKaraokeOutputDevice, refreshList: refreshOutputDeviceList,
            handleChange: handleOutputDeviceChange, refreshLatency: refreshKaraokeDeviceLatency,
            getLatencyMs: () => karaokeDeviceLatencyMs, getSavedId: savedKaraokeOutputDeviceId,
            getList: () => karaokeDeviceList.slice(), getContext: () => audioCtx
        },
        // Dec 9, 2026: the permissions surface (the device
        // list unlock and the Settings panel).
        permissions: {
            collectStates: collectPermissionStates, paintPanel: paintPermissionsPanel,
            ask: askPermission, unlock: requestMicForDeviceList,
            beginUnlock: beginDeviceUnlock, cancelUnlock: cancelDeviceUnlock,
            refreshMicState: refreshMicPermissionState,
            getMicState: () => micPermissionState, getRows: () => permissionRowsCache,
            deviceListLocked
        },
        // Tempo + key auto-detection (lib/analysis.js).
        analysis: { analyse: (buf) => AnalysisLib ? AnalysisLib.analyse(buf) : null, maybeAnalyseTrack, setManualBpm, setManualKey, setManualAudioEnd, clearManualAudioEnd, setManualAudioStart, clearManualAudioStart, trackHasBpm, trackHasKey },
        isFillerCurrent, onTrackEnded, karaokeSongPlaying,
        // Playback stutter hardening (Dec 6, 2026): the upsert
        // deferral and the stall watch, so tests can drive a
        // mid-song inbox delivery and a frozen pipeline.
        adoptOrDeferLibraryUpserts, flushDeferredLibraryUpserts,
        getDeferredLibraryUpserts: () => deferredLibraryUpserts.slice(),
        samplePlaybackStall, getStallWatch: () => stallWatch,
        // Buffered playback (Dec 9, 2026): the plain-source play
        // path and the pitch render, so tests can pin the
        // architecture (no SoundTouch, no ScriptProcessor in the
        // play path), drive the position clock, and re-base it
        // the way the old filter-position hook did.
        playback: {
            currentPosition, renderPitchBuffer, preparePlayBuffer, playBufferFor, setPitch, applyPitch,
            getPlayNode: () => playNode, getSwapPromise: () => pitchSwapPromise,
            setPositionForTest: (seconds) => {
                playStartOffset = seconds;
                if (audioCtx) playStartCtxTime = audioCtx.currentTime;
                state.position = seconds;
            }
        },
        releaseTrackBlobUrls,
        // v3.9.29: silence / dead-air cutover.
        checkSilenceCutover, onSilenceCutover, fillerLooksStartable,
        // Dec 8, 2026: the named startable blocker, and the
        // track-end variant of the check, for the reason tests.
        fillerStartBlocker, fillerStartableAtTrackEnd,
        // Trailing-silence onset transition (lib/audioend.js).
        checkAudioEndOnset, noteAudioEnd,
        noteAudioStart, checkAudioStartLyrics, takeLongTaskRollup,
        // Auto-mark sung at 90% of the effective audio end
        // (v3.9.38; audio-end basis Dec 6, 2026).
        autoMarkSungAt90,
        // Filler pre-load (Dec 5, 2026).
        checkFillerPreload, cancelFillerPreload,
        getFillerPreload: () => fillerPreload,
        seekTo,
        getAudioEndConstants: () => ({ minTailS: AUDIO_END_MIN_TAIL_S, thresholdDb: AudioEndLib ? AudioEndLib.THRESHOLD_DB : null, windowMs: AudioEndLib ? AudioEndLib.WINDOW_MS : null, fireLeadS: AudioEndLib ? AudioEndLib.FIRE_LEAD_S : null, preloadLeadS: AudioEndLib ? AudioEndLib.PRELOAD_LEAD_S : null }),
        // v3.9.52: Stop vs Pause on the singer display.
        stopPlayback, pausePlayback, isStageStopped: () => stageStopped,
        // Dec 6, 2026: the host Stop fade wrapper.
        stopPlaybackWithFade, runStopFade, isStopFading: () => stopFadeInProgress,
        getSilenceConstants: () => ({ minRemainingS: SILENCE_MIN_REMAINING_S, cutoverMs: SILENCE_CUTOVER_MS, rmsThreshold: SILENCE_RMS_THRESHOLD, checkMs: SILENCE_CHECK_MS }),
        // v3.9.43: the fade lengths, so a test can assert an
        // explicit Play uses the short fade while an automatic
        // transition keeps the crossfade.
        getFadeConstants: () => ({ fadeMs: FADE_MS, crossfadeMs: CROSSFADE_MS, playFadeMs: PLAY_FADE_MS, stopFadeMs: STOP_FADE_MS }),
        // v3.9.52: Add to Karaoke Track DB.
        addTracks: { classifyAddFiles, beginAddTracks, commitAddTracks, commitAddAudio, getPending: () => ({ tracks: pendingAddTracks, audio: pendingAddAudio }) },
        setFillerFolderHandleForTest: function (handle, name) {
            attachFillerFolder(handle, name || handle.name || 'test');
            return true;
        },
        getFillerFiles: () => fillerFiles,
        pickFillerFolderFile,
        getFadeLevel: () => fadeLevel,
        getSpotifyFadeLevel: () => spotifyFadeLevel,
        // The filler deck (the second audio path): its own
        // context/gain, so a test can prove the two paths share
        // nothing and that karaoke events leave the deck alone.
        getFillerDeck: () => state.fillerDeck,
        getLocalFillerFadeLevel: () => localFillerFadeLevel,
        getFillerAudioInfo: () => ({
            context: fillerCtx, gain: fillerGainNode,
            separateContext: !!(fillerCtx && audioCtx && fillerCtx !== audioCtx),
            gainIsKaraokeGain: !!(fillerGainNode && gainNode && fillerGainNode === gainNode)
        }),
        spotify: {
            buildAuthUrl: (opts) => window.KaraokeSpotify.buildAuthUrl(opts),
            exchangeCode: (opts) => window.KaraokeSpotify.exchangeCode(opts),
            challengeFor: (v) => window.KaraokeSpotify.challengeFor(v),
            link: linkSpotify, unlink: unlinkSpotify,
            startFiller: startSpotifyFiller, pauseFiller: pauseSpotifyFiller,
            refreshPlaylists: refreshSpotifyPlaylists,
            refreshProfile: refreshSpotifyProfile,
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
