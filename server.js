// ============================================================
// KARAOKE REQUEST SYSTEM - server.js v3.0 (2026-12-01)
// v3.0: MULTI-TENANT. Built to resell to other karaoke companies.
//  - ACCOUNTS: username + password login (scrypt-hashed). One
//    OWNER account per company, plus HOST accounts the owner
//    creates. Each host gets their own venues, queue, inbox,
//    sung list, singer history, polls, and settings (tip link,
//    request fields, privacy). Hosts cannot see each other.
//  - The owner is also a host: they run their own shows and
//    manage host accounts from the admin dashboard.
//  - SONG LIBRARY stays shared company-wide (songs.json): every
//    host draws from the same songbook.
//  - SINGER PAGES are venue-scoped: /?venue=<id> and
//    /queue?venue=<id>. No venue param falls back to the
//    owner's active venue, so existing links keep working.
//  - MIGRATION: first v3 boot creates the owner account from
//    OWNER_USERNAME / OWNER_PASSWORD (or ADMIN_PASSWORD) and
//    moves the v2 files. There is no fallback owner password:
//    with no password in the environment, no owner is created
//    from the environment and owner login fails closed.
//    (state.json, venues.json, polls.json, history.json) into
//    the owner's folder. Legacy files are left in place.
// v2.4 features carried over unchanged in behavior:
//  singer history + privacy (hide singer, public kill-switch),
//  rotation system, undo sung, pause singer, drag/drop queue,
//  song database management, export CSVs, host settings panel.
// ============================================================
const express = require('express');
const multer = require('multer');
const csv = require('csv-parser');
const stream = require('stream');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const nodemailer = require('nodemailer');
// v3.9.17: the songbook CSV parser lives in the player lib
// (UMD, so the server can require it too). The dashboard
// uploads the songbook now (owner-only); the server parses it
// and stores it as the singer catalog.
const Songbook = require('./public/player/lib/songbook.js');
// The player's own queue module (also UMD): the player-command
// handler runs the order/rotation transformations through it
// against the mirrored queue, so the shared queue file lands
// exactly where the player's queue lands when it applies the
// same command (see withMirrorQueue below).
const KaraokeQueue = require('./public/player/lib/queue.js');
// The version update check's pure logic (version comparison,
// GitHub contents decoding, CHANGES.md top-entry parsing, status
// payload) lives in the player lib, UMD like the others.
const UpdateCheck = require('./public/player/lib/updatecheck.js');
// Idle-gated auto-update: the pure logic for the
// update-status.json file the host-side scripts/auto-update.sh
// reads (session activity counting, payload shape, atomic write).
const UpdateStatus = require('./public/player/lib/updatestatus.js');
// Karaoke Creator shared logic (UMD, same pattern): YouTube
// link parsing, metadata guesses, Genius response parsing and
// lyrics extraction. The process boundaries (yt-dlp, Demucs)
// and the Genius HTTP calls live further down, next to the
// Creator endpoints that use them.
const Creator = require('./public/player/lib/creator.js');

const app = express();
const port = Number(process.env.KARAOKE_PORT || 12345);
// The version is single-sourced in package.json (the only
// hand-maintained stamp); the server reads it from there so a
// release never has to sync copies across files.
const VERSION = require('./package.json').version;

// === CONFIGURATION (.ENV LOADER) ===
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
    fs.readFileSync(envPath, 'utf8').split('\n').forEach(line => {
        const parts = line.split('=');
        if (parts.length >= 2) {
            const key = parts[0].trim();
            const value = parts.slice(1).join('=').trim();
            process.env[key] = value;
        }
    });
}

// === PASSWORD HASHING (scrypt, Node built-in, no new deps) ===
// Stored format: "scrypt:<saltHex>:<hashHex>"
function hashPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(password, salt, 64).toString('hex');
    return `scrypt:${salt}:${hash}`;
}
function verifyPassword(password, stored) {
    if (!stored || typeof stored !== 'string') return false;
    // Back-compat: a plain-text stored value (should not happen in v3,
    // but lets a hand-edited accounts.json still work).
    if (!stored.startsWith('scrypt:')) return password === stored;
    const [, salt, hash] = stored.split(':');
    if (!salt || !hash) return false;
    const test = crypto.scryptSync(password, salt, 64).toString('hex');
    // timingSafeEqual throws when the buffers differ in length (a
    // hand-edited or truncated hash). Treat that as "no match",
    // never as a crash.
    try {
        return crypto.timingSafeEqual(Buffer.from(test, 'hex'), Buffer.from(hash, 'hex'));
    } catch (e) { return false; }
}
// A real scrypt hash used for the dummy check in /api/auth, so an
// unknown username costs the same time as a real one (no timing
// oracle for username enumeration).
const DUMMY_HASH = hashPassword('no-such-password-' + crypto.randomBytes(8).toString('hex'));

// v3.8 (M5): new or changed passwords need at least 8 characters.
// Existing passwords stay valid; nothing re-checks a stored hash.
const MIN_PASSWORD_LENGTH = 8;

// v3.8 (M5): failed-login tracking PER ACCOUNT, in addition to the
// per-IP authLimiter. An attacker rotating IPs still gets throttled
// after too many failures against one username. Unknown usernames
// are tracked the same way so the throttle itself can't be used to
// tell whether a username exists.
const LOGIN_FAILURE_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_FAILURE_MAX = 10;
const loginFailures = new Map(); // username -> { count, resetAt }
function recordLoginFailure(username) {
    const now = Date.now();
    let rec = loginFailures.get(username);
    if (!rec || now > rec.resetAt) rec = { count: 0, resetAt: now + LOGIN_FAILURE_WINDOW_MS };
    rec.count++;
    loginFailures.set(username, rec);
    if (loginFailures.size > 5000) {
        for (const [k, v] of loginFailures) if (now > v.resetAt) loginFailures.delete(k);
    }
}
function loginFailuresExceeded(username) {
    const rec = loginFailures.get(username);
    if (!rec) return false;
    if (Date.now() > rec.resetAt) { loginFailures.delete(username); return false; }
    return rec.count >= LOGIN_FAILURE_MAX;
}

// === JSON HELPERS ===
// === DATA BACKUPS (v3.8, M3) ===
// Every data write first copies the current file into backups/.
// At most one backup per file per hour (writes are frequent; the
// copy is throttled), the newest 10 per file are kept, and
// destructive operations force a backup first. Restore is manual:
// stop the server, copy the backup over the live file, restart.
// See README "Backups" and backups/README.txt.
const backupsDir = path.join(__dirname, 'backups');
const BACKUP_KEEP_PER_FILE = 10;
const BACKUP_MIN_INTERVAL_MS = 60 * 60 * 1000;
const backupLastAt = new Map(); // file -> timestamp ms of last backup
function backupDataFile(file, force) {
    if (!fs.existsSync(file)) return null;
    const now = Date.now();
    const last = backupLastAt.get(file) || 0;
    if (!force && now - last < BACKUP_MIN_INTERVAL_MS) return null;
    try {
        fs.mkdirSync(backupsDir, { recursive: true });
        const readme = path.join(backupsDir, 'README.txt');
        if (!fs.existsSync(readme)) {
            fs.writeFileSync(readme, [
                'Karaoke Request System - automatic data backups',
                '',
                'Each file here is a copy of a data file (songs.json, accounts.json,',
                'a host\'s state/history/suggestions/comments, server-email.json,',
                'server-settings.json, setup.json) taken before it was overwritten.',
                'At most one backup per file per hour; the newest 10 per file are kept.',
                '',
                'TO RESTORE A FILE:',
                '  1. Stop the server (sudo systemctl stop karaoke).',
                '  2. Copy the backup over the live file, e.g.:',
                '       cp backups/accounts.2026-12-03T00-00-00.json accounts.json',
                '  3. Start the server again (sudo systemctl start karaoke).',
                '',
                'The corrupt file, if any, is preserved next to the live file',
                'with a .corrupt-<timestamp> suffix, not in here.',
                ''
            ].join('\n'));
        }
        const rel = path.relative(__dirname, file).split(path.sep).join('-').replace(/\.json$/, '');
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const dest = path.join(backupsDir, `${rel}.${stamp}.json`);
        fs.copyFileSync(file, dest);
        backupLastAt.set(file, now);
        // Rotation: keep the newest 10 backups per file.
        const files = fs.readdirSync(backupsDir)
            .filter(f => f.startsWith(rel + '.') && f.endsWith('.json'))
            .map(f => ({ f, t: fs.statSync(path.join(backupsDir, f)).mtimeMs }))
            .sort((a, b) => b.t - a.t);
        for (const extra of files.slice(BACKUP_KEEP_PER_FILE)) {
            try { fs.unlinkSync(path.join(backupsDir, extra.f)); } catch (e) { /* already gone */ }
        }
        return dest;
    } catch (e) {
        console.error(`Backup failed for ${file}:`, e.message);
        return null;
    }
}

function saveJson(file, data) {
    // v3.8 (M3): back up the current file before overwriting it.
    backupDataFile(file, false);
    const tmp = file + '.tmp';
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, file);
    // Secrets at rest: account hashes and the SMTP password live in
    // accounts.json and server-email.json. Keep them readable only
    // by the service user (root can still read them, as needed).
    if (file.endsWith('accounts.json') || file.endsWith('server-email.json')) {
        try { fs.chmodSync(file, 0o600); } catch (e) { /* best effort */ }
    }
}
function loadJson(file, fallback) {
    if (!fs.existsSync(file)) return fallback;
    try {
        return JSON.parse(fs.readFileSync(file));
    } catch (e) {
        // The file exists but is not valid JSON. NEVER return the
        // fallback here: that silently reset the data, and for
        // accounts.json it re-opened owner registration (M1). Preserve
        // the corrupt file for recovery and fail loud instead.
        const aside = preserveCorruptFile(file);
        const err = new Error(`Corrupt data file: ${file}${aside ? ` (preserved as ${aside})` : ''}: ${e.message}`);
        err.corruptFile = file;
        err.preservedAs = aside;
        throw err;
    }
}
// Lenient read for legacy migration sources only (v2 state.json,
// venues.json, polls.json, history.json). A corrupt legacy file is
// skipped, not fatal: the originals are left in place anyway, and
// the migration is best-effort.
function loadJsonLenient(file, fallback) {
    try {
        if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file));
    } catch (e) { console.error(`Could not read legacy file ${file} (skipped):`, e.message); }
    return fallback;
}
// Move a corrupt file aside so it can be recovered by hand, and
// return the path it was moved to (null when the move failed).
function preserveCorruptFile(file) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const aside = file + '.corrupt-' + stamp;
    try { fs.renameSync(file, aside); return aside; }
    catch (e) { return null; }
}
// === BOOT DATA VALIDATION (v3.8, M1) ===
// Runs before any data file is loaded. Every data file on disk must
// parse and have the expected shape; a finished setup must still
// have an owner, and host data without an accounts file is not a
// fresh install. Any problem refuses to start with a loud message
// instead of silently resetting data or re-opening registration.
function validateDataFiles() {
    const problems = [];
    const checkFile = (file, shape) => {
        if (!fs.existsSync(file)) return;
        let parsed;
        try { parsed = JSON.parse(fs.readFileSync(file)); }
        catch (e) {
            const aside = preserveCorruptFile(file);
            problems.push(`Corrupt data file: ${file}${aside ? ` (preserved as ${aside})` : ''}: ${e.message}`);
            return;
        }
        if (shape === 'array' && !Array.isArray(parsed)) problems.push(`Bad data file (expected a list): ${file}`);
        if (shape === 'object' && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))) problems.push(`Bad data file (expected an object): ${file}`);
    };
    checkFile(path.join(__dirname, 'accounts.json'), 'array');
    checkFile(path.join(__dirname, 'setup.json'), 'object');
    checkFile(path.join(__dirname, 'songs.json'), 'array');
    checkFile(path.join(__dirname, 'server-email.json'), 'object');
    checkFile(path.join(__dirname, 'server-settings.json'), 'object');
    const hostsDir = path.join(__dirname, 'hosts');
    if (fs.existsSync(hostsDir)) {
        for (const dir of fs.readdirSync(hostsDir)) {
            const d = path.join(hostsDir, dir);
            try { if (!fs.statSync(d).isDirectory()) continue; } catch (e) { continue; }
            for (const f of fs.readdirSync(d)) {
                if (!f.endsWith('.json')) continue;
                const shape = (f === 'state.json' || f.startsWith('player-')) ? 'object'
                    : (f === 'history.json' || f === 'suggestions.json' || f === 'comments.json') ? 'array' : null;
                checkFile(path.join(d, f), shape);
            }
        }
    }
    // Consistency: a finished setup must still have an owner, and
    // host data without an accounts file is not a fresh install.
    if (problems.length === 0) {
        const readOk = (file) => { try { return JSON.parse(fs.readFileSync(file)); } catch (e) { return null; } };
        const setup = fs.existsSync(path.join(__dirname, 'setup.json')) ? readOk(path.join(__dirname, 'setup.json')) : null;
        const accts = fs.existsSync(path.join(__dirname, 'accounts.json')) ? readOk(path.join(__dirname, 'accounts.json')) : null;
        const hasOwner = Array.isArray(accts) && accts.some(a => a.role === 'owner');
        const hasHostDirs = fs.existsSync(hostsDir) && fs.readdirSync(hostsDir).some(d => {
            try { return fs.statSync(path.join(hostsDir, d)).isDirectory(); } catch (e) { return false; }
        });
        if (setup && setup.complete && !hasOwner) {
            problems.push('Setup is marked complete but no owner account exists (accounts.json is missing or has no owner). Restore accounts.json from a backup in backups/ and restart.');
        }
        if (!fs.existsSync(path.join(__dirname, 'accounts.json')) && hasHostDirs) {
            problems.push('Host data exists but accounts.json is missing. This is not a fresh install; restore accounts.json from a backup in backups/ and restart.');
        }
    }
    if (problems.length) {
        console.error('');
        console.error('⛔  DATA PROBLEM - the server will not start:');
        for (const p of problems) console.error('   • ' + p);
        console.error('   Restore the file from a backup in backups/ (see README) and restart.');
        console.error('');
        process.exit(1);
    }
}
validateDataFiles();

// === ACCOUNTS ===
// accounts.json: [{id, username, passwordHash, role, displayName, createdAt}]
// role is 'owner', 'manager', or 'host'. Exactly one owner per install.
// Managers are hosts with extra powers: they can create host accounts
// and reset host passwords. They cannot touch server-wide settings
// (SMTP, footer options), the song library, or other managers.
const accountsFile = path.join(__dirname, 'accounts.json');
let accounts = loadJson(accountsFile, null);
if (!Array.isArray(accounts)) accounts = null;

const hostsRoot = path.join(__dirname, 'hosts');
const DEFAULT_SETTINGS = {
    tipEnabled: true,
    tipUrl: '',
    tipLabel: 'Tip the Host',
    historyButtonEnabled: true,
    showInitialsOnQueue: false,
    requestShowSingers: true,
    requestShowPitch: true
};
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'];
const monthYearLabel = (month, year) => `${MONTHS[month - 1]} ${year}`;

function defaultVenue(displayName) {
    return {
        id: 'v' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex'),
        // Venue code: short, typable, unique across the whole server.
        // Assigned by ensureVenueCodes() at boot / host creation; a
        // blank code here just means "not assigned yet".
        code: '',
        name: displayName ? `${displayName}'s Venue` : 'Default Venue',
        color: '#4f46e5',
        logo: '',
        tickerText: 'Welcome to Karaoke! Ask your bartender for drink specials.',
        subHeader: 'Tonight: Open Mic Karaoke',
        // v3.3: tip button is per-venue now. Enabled with no link set
        // means the button stays hidden until a link is entered.
        tipEnabled: true,
        tipUrl: '',
        tipLabel: 'Tip the Host',
        deleted: false
    };
}

// --- VENUE CODES (v3.0) ---
// A venue code is the singer-facing way into a venue: short enough
// to announce from the stage and type on a phone, e.g. K7X2. The
// alphabet skips lookalikes (0/O, 1/I/L) so a code read off a TV
// or a printout is unambiguous. Codes are unique across ALL venues
// on the server, all hosts included.
const VENUE_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function randomVenueCode() {
    let code = '';
    for (let i = 0; i < 4; i++) code += VENUE_CODE_ALPHABET[crypto.randomInt(VENUE_CODE_ALPHABET.length)];
    return code;
}
function allVenueCodes(exceptVenueId) {
    const codes = new Set();
    accounts.forEach(a => {
        const h = loadHost(a.id);
        h.state.venues.forEach(v => {
            if (v.code && String(v.id) !== String(exceptVenueId)) codes.add(String(v.code).toUpperCase());
        });
    });
    return codes;
}
function uniqueVenueCode(exceptVenueId) {
    const taken = allVenueCodes(exceptVenueId);
    for (let i = 0; i < 100; i++) {
        const code = randomVenueCode();
        if (!taken.has(code)) return code;
    }
    return randomVenueCode() + randomVenueCode(); // vanishingly unlikely
}
// Give every venue a code if it lacks one, and fix duplicates.
// Runs at boot (covers v2-migrated venues) and after host creation.
function ensureVenueCodes() {
    const seen = new Map(); // UPPER code -> venue id
    accounts.forEach(a => {
        const h = loadHost(a.id);
        let dirty = false;
        h.state.venues.forEach(v => {
            const c = String(v.code || '').trim().toUpperCase();
            if (!c || seen.has(c)) {
                v.code = uniqueVenueCode(v.id);
                dirty = true;
            }
            seen.set(String(v.code).toUpperCase(), v.id);
        });
        if (dirty) saveHost(a.id);
    });
}
function findVenueByCode(code) {
    const upper = String(code || '').trim().toUpperCase();
    if (!upper) return null;
    for (const a of accounts) {
        const host = loadHost(a.id);
        const venue = host.state.venues.find(v => String(v.code || '').toUpperCase() === upper && !v.deleted);
        if (venue) return { accountId: a.id, host, venue };
    }
    return null;
}
function defaultPoll(venueId) {
    const now = new Date();
    return {
        venueId,
        month: now.getMonth() + 1,
        year: now.getFullYear(),
        targetMonthYear: monthYearLabel(now.getMonth() + 1, now.getFullYear()),
        active: true,
        options: [
            { id: 1, text: '80s Pop & Rock', votes: 0 },
            { id: 2, text: '90s Country Night', votes: 0 },
            { id: 3, text: 'Movie Soundtracks', votes: 0 }
        ]
    };
}
function defaultHostState(displayName) {
    const venue = defaultVenue(displayName);
    return {
        venues: [venue],
        activeVenueId: venue.id,
        polls: [defaultPoll(venue.id)],
        queue: [],
        inbox: [],
        sung: [],
        queueIdCounter: 1,
        requestsEnabled: true,
        currentRotation: 1,
        hiddenSingers: [],
        publicHistoryEnabled: true,
        settings: { ...DEFAULT_SETTINGS }
    };
}

function hostDir(accountId) { return path.join(hostsRoot, accountId); }
function hostStateFile(accountId) { return path.join(hostDir(accountId), 'state.json'); }
function hostHistoryFile(accountId) { return path.join(hostDir(accountId), 'history.json'); }
function hostSuggestionsFile(accountId) { return path.join(hostDir(accountId), 'suggestions.json'); }
function hostCommentsFile(accountId) { return path.join(hostDir(accountId), 'comments.json'); }

// --- SERVER EMAIL (SMTP), v3.1 ---
// The mail setup lives at SERVER level, not per host: whoever
// deploys the site enters the SMTP details once, and every host's
// message notifications go out through it. SMTP is the protocol
// that SENDS mail; POP3/IMAP only READ mail, so they can't send
// these. Plain server + username + password, no APIs or OAuth
// tokens. Gmail: smtp.gmail.com, port 587, app password.
// Source, in order: server-email.json (saved from the setup wizard
// or the owner's dashboard) wins; otherwise SMTP_* variables from
// .env. Nothing configured = notifications off (submissions still work).
const serverEmailFile = path.join(__dirname, 'server-email.json');
const DEFAULT_SERVER_EMAIL = {
    enabled: false,
    smtpHost: '',
    smtpPort: 587,
    smtpSecure: false, // true = port 465 SSL; false = port 587 STARTTLS
    smtpUser: '',
    smtpPass: '',
    fromAddress: '',
    siteUrl: '' // optional, e.g. https://karaoke.example.com (admin link in emails)
};
function getServerEmail() {
    const saved = loadJson(serverEmailFile, null);
    if (saved && typeof saved === 'object') return { ...DEFAULT_SERVER_EMAIL, ...saved };
    // Deploy-time config via .env: SMTP_HOST, SMTP_PORT, SMTP_SECURE,
    // SMTP_USER, SMTP_PASS, SMTP_FROM, SITE_URL.
    const env = process.env;
    if (!env.SMTP_HOST) return { ...DEFAULT_SERVER_EMAIL };
    return {
        enabled: true,
        smtpHost: env.SMTP_HOST || '',
        smtpPort: parseInt(env.SMTP_PORT) || 587,
        smtpSecure: String(env.SMTP_SECURE || '').toLowerCase() === 'true',
        smtpUser: env.SMTP_USER || '',
        smtpPass: env.SMTP_PASS || '',
        fromAddress: env.SMTP_FROM || '',
        siteUrl: env.SITE_URL || ''
    };
}
function saveServerEmail(cfg) {
    saveJson(serverEmailFile, cfg);
}

// --- SERVER SETTINGS (v3.2) ---
// Owner-controlled, company-wide display policy: which footer
// options show on the singer pages (tip button, song suggestions,
// comments, singer history). Stored in server-settings.json. The
// host's own per-host settings still apply underneath: a footer
// item shows only if the owner allows it here AND the host has it
// on (tip link set + tipEnabled, historyButtonEnabled). Defaults:
// everything on, so upgrading changes nothing until the owner
// touches it.
const serverSettingsFile = path.join(__dirname, 'server-settings.json');
const DEFAULT_FOOTER = { showTip: true, showSuggestions: true, showComments: true, showHistory: true };
function getFooterSettings() {
    const saved = loadJson(serverSettingsFile, null);
    const raw = (saved && typeof saved === 'object' && saved.footer && typeof saved.footer === 'object') ? saved.footer : {};
    return { ...DEFAULT_FOOTER, ...raw };
}
function saveFooterSettings(footer) {
    saveJson(serverSettingsFile, { footer });
}

// === VERSION UPDATE CHECK (v3.9.65) ===
// Periodically compares the running VERSION against the version
// on the repo's main branch (package.json via the GitHub API,
// plus the top CHANGES.md entry as the "what changed" summary)
// and exposes the result at GET /api/update-check, where the
// admin dashboard turns it into a dismissible "Update available"
// notice with a link to the retained Docker artifact. Built for
// Docker installs (Ken's) and for flagging any install that has
// fallen behind. Notification ONLY: nothing here downloads or
// installs anything.
//
// The repo went PUBLIC on Dec 6, 2026, so the check needs no
// token: it reads package.json and CHANGES.md through the
// unauthenticated GitHub API. A read-only token
// (UPDATE_CHECK_TOKEN or GITHUB_TOKEN in the server env / .env)
// is still honored for private forks, and is sent as a Bearer
// header when one is set; with none set, no Authorization header
// goes out at all (an empty Bearer is a 401 even on a public
// repo). Until this change the check silently never ran without
// a token, which is why the fresh turnitupent.us install,
// two releases behind, showed no update notice at all (Bruce,
// Dec 7, 2026). When a check fails, the feature stays SILENT:
// no banner, no error surfaced to hosts, at most a debug log
// line. Checks run at most once every 6 hours; the last attempt
// and its result persist in update-check.json next to the other
// data files.
const updateCheckFile = path.join(__dirname, 'update-check.json');
const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const UPDATE_CHECK_POLL_MS = 30 * 60 * 1000;
const updateCheckRepo = process.env.UPDATE_CHECK_REPO || UpdateCheck.REPO;
const updateCheckApiBase = (process.env.UPDATE_CHECK_API_BASE || 'https://api.github.com').replace(/\/+$/, '');
function updateCheckToken() {
    return process.env.UPDATE_CHECK_TOKEN || process.env.GITHUB_TOKEN || '';
}
function loadUpdateCheckCache() {
    try {
        if (fs.existsSync(updateCheckFile)) {
            const parsed = JSON.parse(fs.readFileSync(updateCheckFile, 'utf8'));
            if (parsed && typeof parsed === 'object') return parsed;
        }
    } catch (e) { /* a corrupt cache is disposable: start over */ }
    return { checkedAt: 0, latestVersion: null, summary: null, lastLoggedVersion: null, lastError: null };
}
let updateCheckCache = loadUpdateCheckCache();
let updateCheckInFlight = false;
async function fetchRepoFile(pathInRepo) {
    const url = `${updateCheckApiBase}/repos/${updateCheckRepo}/contents/${pathInRepo}?ref=main`;
    const headers = {
        'Accept': 'application/vnd.github+json',
        'User-Agent': 'karaoke-request-update-check'
    };
    const token = updateCheckToken();
    if (token) headers['Authorization'] = 'Bearer ' + token;
    const res = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) throw new Error(`GitHub API ${res.status} for ${pathInRepo}`);
    const text = UpdateCheck.decodeGithubContent(await res.json());
    if (text === null) throw new Error(`Undecodable GitHub response for ${pathInRepo}`);
    return text;
}
async function runUpdateCheck() {
    if (updateCheckInFlight) return;
    // No token gate: the repo is public, so the check runs on
    // every install (see the section header). A token only adds
    // the Authorization header for private forks.
    updateCheckInFlight = true;
    try {
        const latestVersion = UpdateCheck.parsePackageJsonVersion(await fetchRepoFile('package.json'));
        if (!latestVersion) throw new Error('No version found in main package.json');
        let summary = null;
        try {
            summary = UpdateCheck.parseChangelogTopEntry(await fetchRepoFile('CHANGES.md')).summary;
        } catch (e) { /* the version alone is enough; the summary is a bonus */ }
        updateCheckCache.checkedAt = Date.now();
        updateCheckCache.latestVersion = latestVersion;
        updateCheckCache.summary = summary;
        updateCheckCache.lastError = null;
        // One clear log line when an update is first detected
        // (Docker operators read container logs), once per version.
        if (UpdateCheck.isNewerVersion(latestVersion, VERSION) && updateCheckCache.lastLoggedVersion !== latestVersion) {
            updateCheckCache.lastLoggedVersion = latestVersion;
            console.log(`⬆️  Update available: v${latestVersion} is ready (this server runs v${VERSION}). Download the Docker image artifact (${UpdateCheck.artifactNameFor(latestVersion)}): ${UpdateCheck.downloadUrlFor()}`);
        }
        saveJson(updateCheckFile, updateCheckCache);
    } catch (e) {
        // Silent: record the failure for the cooldown and move on.
        updateCheckCache.checkedAt = Date.now();
        updateCheckCache.lastError = String((e && e.message) || e);
        try { saveJson(updateCheckFile, updateCheckCache); } catch (e2) { /* cache is best-effort */ }
        if (process.env.UPDATE_CHECK_DEBUG) console.log('Update check failed (will retry after the cooldown):', updateCheckCache.lastError);
    } finally {
        updateCheckInFlight = false;
        // The auto-update status file derives its version facts
        // from this cache; republish after every check so a
        // freshly detected update reaches the host script at once.
        refreshUpdateStatusFile();
    }
}
function maybeRunUpdateCheck() {
    if (Date.now() - (updateCheckCache.checkedAt || 0) >= UPDATE_CHECK_INTERVAL_MS) runUpdateCheck();
}
// First check shortly after boot, then a periodic staleness poll;
// the 6-hour cooldown above is what actually limits the fetches.
const updateCheckBootDelayMs = Number(process.env.UPDATE_CHECK_BOOT_DELAY_MS || 30000);
setTimeout(maybeRunUpdateCheck, updateCheckBootDelayMs).unref();
setInterval(maybeRunUpdateCheck, UPDATE_CHECK_POLL_MS).unref();
// One-time upgrade: v3.0 kept SMTP settings on each host. If the
// server has no mail config yet, adopt the OWNER's old SMTP setup
// so nothing has to be re-entered after the upgrade. Reads the raw
// state file (loadHost's backfill drops the old keys in memory).
function migrateServerEmail() {
    if (loadJson(serverEmailFile, null) || process.env.SMTP_HOST) return;
    const owner = accounts && accounts.find(a => a.role === 'owner');
    if (!owner) return;
    // The old per-host SMTP block lives in the owner's state, or in
    // the legacy root state.json left behind by the v2 migration
    // (migrateLegacyInto only copies known fields, so check both).
    const candidates = [
        loadJson(hostStateFile(owner.id), null),
        loadJsonLenient(path.join(__dirname, 'state.json'), null)
    ];
    let old = null;
    for (const raw of candidates) {
        if (raw && raw.email && raw.email.smtpHost) { old = raw.email; break; }
    }
    if (!old) return;
    saveServerEmail({
        // v3.0 had no enabled toggle: a configured host meant mail was on.
        enabled: old.enabled !== undefined ? !!old.enabled : true,
        smtpHost: old.smtpHost || '',
        smtpPort: parseInt(old.smtpPort) || 587,
        smtpSecure: !!old.smtpSecure,
        smtpUser: old.smtpUser || '',
        smtpPass: old.smtpPass || '',
        fromAddress: old.fromAddress || old.smtpFrom || '',
        siteUrl: old.siteUrl || ''
    });
    console.log('📧 Adopted the owner\'s previous SMTP settings as the server mail setup (v3.1 upgrade).');
}

// In-memory cache of host state + history + suggestions + comments.
// Single Node process, so this is the live copy; every mutation
// saves to disk immediately.
const hostCache = new Map(); // accountId -> { accountId, state, history, suggestions, comments }
function loadHost(accountId) {
    if (hostCache.has(accountId)) return hostCache.get(accountId);
    const state = loadJson(hostStateFile(accountId), null) || defaultHostState('');
    // Backfill any fields missing from older state files.
    if (!Array.isArray(state.venues)) state.venues = [defaultVenue('')];
    if (!Array.isArray(state.polls)) state.polls = [defaultPoll(state.venues[0].id)];
    if (!Array.isArray(state.queue)) state.queue = [];
    if (!Array.isArray(state.inbox)) state.inbox = [];
    if (!Array.isArray(state.sung)) state.sung = [];
    if (!state.queueIdCounter) state.queueIdCounter = 1;
    if (state.requestsEnabled === undefined) state.requestsEnabled = true;
    if (!state.currentRotation) state.currentRotation = 1;
    if (!Array.isArray(state.hiddenSingers)) state.hiddenSingers = [];
    if (state.publicHistoryEnabled === undefined) state.publicHistoryEnabled = true;
    if (!state.settings || typeof state.settings !== 'object') state.settings = { ...DEFAULT_SETTINGS };
    else state.settings = { ...DEFAULT_SETTINGS, ...state.settings };
    // v3.3: tip settings moved from host settings to per-venue.
    // Venues created before v3.3 inherit the host's old tip settings
    // so existing tip buttons keep working.
    for (const v of state.venues) {
        if (v.tipEnabled === undefined) v.tipEnabled = !!state.settings.tipEnabled;
        if (typeof v.tipUrl !== 'string') v.tipUrl = String(state.settings.tipUrl || '');
        if (typeof v.tipLabel !== 'string') v.tipLabel = String(state.settings.tipLabel || 'Tip the Host');
    }
    // v3.1: a host keeps ONLY their notification email address here.
    // The SMTP server itself is server-level (server-email.json or
    // SMTP_* in .env). Old per-host SMTP fields are ignored; the boot
    // migration adopts the owner's old setup for the server.
    const oldNotify = (state.email && typeof state.email === 'object' && typeof state.email.notifyEmail === 'string') ? state.email.notifyEmail : '';
    state.email = { notifyEmail: oldNotify };
    if (!state.activeVenueId || !state.venues.find(v => String(v.id) === String(state.activeVenueId) && !v.deleted)) {
        const first = state.venues.find(v => !v.deleted) || state.venues[0];
        state.activeVenueId = first.id;
    }
    let history = loadJson(hostHistoryFile(accountId), []);
    if (!Array.isArray(history)) history = [];
    let suggestions = loadJson(hostSuggestionsFile(accountId), []);
    if (!Array.isArray(suggestions)) suggestions = [];
    let comments = loadJson(hostCommentsFile(accountId), []);
    if (!Array.isArray(comments)) comments = [];
    const entry = { accountId, state, history, suggestions, comments };
    hostCache.set(accountId, entry);
    return entry;
}
function saveHost(accountId) {
    const entry = hostCache.get(accountId);
    if (!entry) return;
    saveJson(hostStateFile(accountId), entry.state);
    saveJson(hostHistoryFile(accountId), entry.history || []);
    saveJson(hostSuggestionsFile(accountId), entry.suggestions || []);
    saveJson(hostCommentsFile(accountId), entry.comments || []);
}

// Venue -> account index, rebuilt whenever venues change.
let venueOwner = new Map(); // String(venueId) -> accountId
function rebuildVenueIndex() {
    venueOwner = new Map();
    accounts.forEach(a => {
        const h = loadHost(a.id);
        h.state.venues.forEach(v => {
            if (!v.deleted) venueOwner.set(String(v.id), a.id);
        });
    });
}

// Migrate v2 single-tenant files into an owner's folder, if present.
// Legacy files are left in place as backup. Safe to call twice: the
// second call is a no-op because the owner's host entry already exists.
function migrateLegacyInto(ownerId) {
    const legacyState = loadJsonLenient(path.join(__dirname, 'state.json'), null);
    const legacyVenues = loadJsonLenient(path.join(__dirname, 'venues.json'), null);
    const legacyPolls = loadJsonLenient(path.join(__dirname, 'polls.json'), null);
    const legacyHistory = loadJsonLenient(path.join(__dirname, 'history.json'), null);
    if (!legacyState && !legacyVenues && !legacyHistory) return false;
    if (hostCache.has(ownerId)) return false;
    const h = defaultHostState('Owner');
    if (Array.isArray(legacyVenues) && legacyVenues.length) {
        h.venues = legacyVenues.map(v => ({
            ...v,
            id: String(v.id),
            tickerText: v.tickerText === undefined ? '' : v.tickerText,
            subHeader: v.subHeader === undefined ? '' : v.subHeader,
            deleted: !!v.deleted
        }));
    }
    if (legacyState) {
        h.queue = Array.isArray(legacyState.queue) ? legacyState.queue : [];
        h.inbox = Array.isArray(legacyState.inbox) ? legacyState.inbox : [];
        h.sung = Array.isArray(legacyState.sung) ? legacyState.sung : [];
        h.queueIdCounter = legacyState.queueIdCounter || 1;
        h.requestsEnabled = legacyState.requestsEnabled !== undefined ? legacyState.requestsEnabled : true;
        h.currentRotation = legacyState.currentRotation || 1;
        h.hiddenSingers = Array.isArray(legacyState.hiddenSingers) ? legacyState.hiddenSingers : [];
        h.publicHistoryEnabled = legacyState.publicHistoryEnabled !== undefined ? legacyState.publicHistoryEnabled : true;
        if (legacyState.settings) h.settings = { ...DEFAULT_SETTINGS, ...legacyState.settings };
        if (legacyState.activeVenueId !== undefined) h.activeVenueId = String(legacyState.activeVenueId);
        // v3.0 kept the SMTP setup on the host state. Carry the raw
        // block over so migrateServerEmail (which runs right after
        // this) can adopt it into the server-level config.
        if (legacyState.email && typeof legacyState.email === 'object') h.email = { ...legacyState.email };
    }
    if (Array.isArray(legacyPolls) && legacyPolls.length) {
        h.polls = legacyPolls.map(p => ({ ...p, venueId: String(p.venueId) }));
    }
    const entry = { accountId: ownerId, state: h, history: Array.isArray(legacyHistory) ? legacyHistory : [], suggestions: [], comments: [] };
    hostCache.set(ownerId, entry);
    saveHost(ownerId);
    console.log('✅ Migrated v2 data (venues, queue, history, settings) into the owner account. Legacy files left in place as backup.');
    return true;
}

// --- FIRST BOOT: create owner from .env, migrate v2 files ---
// If no owner password is supplied (no OWNER_PASSWORD or
// ADMIN_PASSWORD in the environment / server .env), no owner is
// created here and owner login fails closed: there is deliberately
// no hardcoded fallback password. The server keeps serving; only
// owner login is disabled until a password is set. If no owner
// credentials are supplied at all, the first-run setup wizard can
// still create the owner in the browser instead.
// Placeholder tokens that must never become a real owner password.
// The shipped .env.example once carried one of these as its example
// value; a deploy that copied the example verbatim (turnitupent.us,
// Dec 7, 2026) silently created the owner with the placeholder as
// its password on a public site. A placeholder is treated exactly
// like an unset password: no owner is created, the wizard can.
const PLACEHOLDER_OWNER_PASSWORDS = new Set(['<redacted>', 'changeme']);
function ensureOwnerAndMigrate() {
    if (accounts) return; // already set up
    const envUser = process.env.OWNER_USERNAME;
    const envPassRaw = process.env.OWNER_PASSWORD || process.env.ADMIN_PASSWORD;
    const placeholderSupplied = !!envPassRaw
        && PLACEHOLDER_OWNER_PASSWORDS.has(String(envPassRaw).trim().toLowerCase());
    const envPass = placeholderSupplied ? '' : envPassRaw;
    if (!envPass) {
        accounts = [];
        if (placeholderSupplied) {
            console.warn('⚠️  Owner password is a placeholder, not a real password: no owner account was created and owner login is disabled. Set a real OWNER_PASSWORD in the server .env file (or set ADMIN_PASSWORD) and restart the server to create the owner account, or open the setup page in a browser to create one.');
        } else {
            console.warn('⚠️  Owner password is not set: no owner account was created and owner login is disabled. Set OWNER_PASSWORD in the server .env file (or set ADMIN_PASSWORD) and restart the server to create the owner account.');
        }
        if (!envUser) {
            console.log('ℹ️  No owner account yet. Open the setup page in a browser to create one.');
        }
        return;
    }
    // The username default below is a username only, never a
    // password: envPass is guaranteed set at this point.
    const ownerUsername = (envUser || 'admin').trim().toLowerCase();
    const ownerId = 'owner-' + crypto.randomBytes(6).toString('hex');
    accounts = [{
        id: ownerId,
        username: ownerUsername,
        passwordHash: hashPassword(envPass),
        role: 'owner',
        displayName: 'Owner',
        createdAt: new Date().toISOString()
    }];
    saveJson(accountsFile, accounts);
    console.log(`✅ Owner account "${ownerUsername}" created.`);
    migrateLegacyInto(ownerId);
    rebuildVenueIndex();
}
ensureOwnerAndMigrate();
migrateServerEmail(); // v3.1: adopt the owner's old per-host SMTP setup, if any
rebuildVenueIndex();
ensureVenueCodes();

function ownerAccount() { return accounts.find(a => a.role === 'owner') || accounts[0]; }
function publicAccount(a) {
    return { id: a.id, username: a.username, role: a.role, displayName: a.displayName };
}
// v3.7 (legacy): venue records from the Node-player era may
// still carry playerTokenHash (the SHA-256 of a player link
// token). The token flow was removed in v3.9; the hash must never
// reach a browser, so it is stripped from every venue object the
// server sends out. The browser-player sync and the disable
// endpoint delete it from the stored record when they run.
function publicVenue(v) {
    if (!v || typeof v !== 'object') return v;
    const { playerTokenHash, ...rest } = v;
    return rest;
}

// === ADMIN AUTH ===
// Tokens map to accounts. A token is issued at login and lives until
// the server restarts. Admin routes resolve the caller's own host
// state from the token, so hosts can never touch each other's data.
const adminTokens = new Map(); // token -> accountId
// Session activity for the idle-gated auto-update status
// file. Every authenticated request stamps its token here, so the
// status file can report how many dashboard sessions were active
// in the last 15 minutes (a count only; see updatestatus.js).
const sessionActivity = UpdateStatus.createActivityTracker(UpdateStatus.SESSION_WINDOW_MS);
function requireAdmin(req, res, next) {
    const header = req.headers['authorization'] || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : req.headers['x-admin-token'];
    const accountId = token && adminTokens.get(token);
    const account = accountId && accounts.find(a => a.id === accountId);
    if (!account) return res.status(401).json({ error: 'Admin login required' });
    req.account = account;
    if (token) sessionActivity.touch(token, Date.now());
    // v3.8 (M1): a corrupt host file must never silently reset the
    // host's data. loadJson throws on corrupt files; answer 503
    // instead of crashing or serving a fresh empty state.
    try {
        req.hostEntry = loadHost(account.id);
    } catch (e) {
        console.error('Refusing admin request: host data unreadable:', e.message);
        return res.status(503).json({ error: 'Host data is unreadable (the corrupt file was preserved). Restore from a backup and restart the server.' });
    }
    next();
}
function requireOwner(req, res, next) {
    if (req.account.role !== 'owner') return res.status(403).json({ error: 'Owner only' });
    next();
}
// v3.3: managers can create hosts and reset host passwords. Server-wide
// settings, the song library, and role changes stay owner-only.
function requireManager(req, res, next) {
    if (req.account.role !== 'owner' && req.account.role !== 'manager') return res.status(403).json({ error: 'Manager or owner only' });
    next();
}

// Resolve the host + venue for a PUBLIC request, from a venueId
// OR a venue code. No venueId/code (or an unknown one) falls back
// to the owner's active venue, so existing singer links keep working.
function resolvePublicHost(req) {
    const raw = req.query.venueId || (req.body && req.body.venueId) || null;
    if (raw !== null && raw !== undefined && String(raw) !== '') {
        const accountId = venueOwner.get(String(raw));
        if (accountId) {
            const host = loadHost(accountId);
            const venue = host.state.venues.find(v => String(v.id) === String(raw) && !v.deleted);
            if (venue) return { accountId, host, venue };
        }
    }
    const code = req.query.code || (req.body && req.body.code) || null;
    if (code !== null && code !== undefined && String(code) !== '') {
        const found = findVenueByCode(code);
        if (found) return found;
    }
    const owner = ownerAccount();
    const host = loadHost(owner.id);
    const venue = host.state.venues.find(v => String(v.id) === String(host.state.activeVenueId) && !v.deleted)
        || host.state.venues.find(v => !v.deleted)
        || host.state.venues[0];
    return { accountId: owner.id, host, venue };
}

// === SECURITY HARDENING (v3.1 audit) ===
app.disable('x-powered-by');
// 'simple' query parser: values stay plain strings, no qs-style
// nested objects (the CVE-2024-51999 prototype-pollution class)
// and no surprise object-typed query params anywhere.
app.set('query parser', 'simple');
// Trust X-Forwarded-For only from a loopback proxy (our nginx on
// the same host), so req.ip is the real client for rate limiting.
app.set('trust proxy', 'loopback');
// Security headers. v3.8 (M4): Content-Security-Policy added now
// that Tailwind and qrcodejs are vendored locally, so no page loads
// anything from an outside host. 'unsafe-inline' is still needed:
// the pages use inline scripts, and the Tailwind Play build injects
// <style> elements at runtime. The policy still blocks all external
// loads (scripts, styles, images, fonts, connections), which is the
// point: a compromised or unreachable CDN can no longer affect the
// pages. v3.9: media-src 'self' blob: added for the browser player
// (public/player/), which plays CDG/video/audio from blob: URLs
// created from files on the local drive. Uploaded files get a
// stricter sandbox CSP of their own (see the /uploads mount below).
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // v3.9.6: the browser player links Spotify (PKCE auth + Web API
    // + the Web Playback SDK, whose vendored loader builds an iframe
    // at https://sdk.scdn.co). Only /player/ gets those hosts; the
    // rest of the site keeps the strict policy.
    // v3.9.14: the operator tab mirrors the singer display in an
    // iframe (same origin). The singer page allows same-origin
    // framing (SAMEORIGIN + frame-ancestors 'self') so the mirror
    // works; every other page keeps DENY / 'none'.
    let xfo = 'DENY';
    let frameAncestors = "'none'";
    let connectSrc = "'self'";
    let frameSrc = '';
    if (req.path && req.path.indexOf('/player') === 0) {
        // v3.9.14: blob: is needed here because the singer display
        // fetches the CDG from a blob URL the operator tab created
        // (singer.js fetch(msg.cdgUrl)). The CSP was blocking that
        // fetch, so the singer display could never show CDG lyrics
        // in production: music played, the canvas stayed black.
        // media-src already allowed blob:.
        connectSrc = "'self' blob: https://api.spotify.com https://accounts.spotify.com";
        frameSrc = " frame-src 'self' https://sdk.scdn.co;";
    }
    if (req.path === '/player/singer.html') {
        xfo = 'SAMEORIGIN';
        frameAncestors = "'self'";
    }
    res.setHeader('X-Frame-Options', xfo);
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy',
        "default-src 'self'; " +
        "script-src 'self' 'unsafe-inline'; " +
        "style-src 'self' 'unsafe-inline'; " +
        "img-src 'self' data: blob:; " +
        "media-src 'self' blob:; " +
        "connect-src " + connectSrc + "; " +
        "font-src 'self'; " +
        "object-src 'none'; " +
        "base-uri 'self'; " +
        "frame-ancestors " + frameAncestors + ";" + frameSrc);
    next();
});
// Small in-memory rate limiter (no new deps). Per IP, per window;
// old entries are swept when the table grows.
function rateLimit({ windowMs, max, message }) {
    const hits = new Map(); // ip -> { count, resetAt }
    return (req, res, next) => {
        const now = Date.now();
        const key = req.ip || 'unknown';
        let rec = hits.get(key);
        if (!rec || now > rec.resetAt) {
            rec = { count: 0, resetAt: now + windowMs };
            hits.set(key, rec);
        }
        rec.count++;
        if (hits.size > 5000) {
            for (const [k, v] of hits) if (now > v.resetAt) hits.delete(k);
        }
        if (rec.count > max) {
            return res.status(429).json({ error: message || 'Too many requests. Slow down and try again in a bit.' });
        }
        next();
    };
}
// Login/owner-creation: slow enough to make brute force useless.
const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 20, message: 'Too many login attempts. Try again in 15 minutes.' });
// Public writes: a bar full of singers still fits comfortably.
const publicLimiter = rateLimit({ windowMs: 60 * 1000, max: 60, message: 'Too many requests. Slow down and try again in a bit.' });

// 2 MB body cap: the default 100 KB rejects a big import-confirm
// payload (~10k decisions is ~800 KB), and 2 MB still bounds abuse.
// v3.9.24: 25 MB, not 2 MB. The songbook CSV upload sends the
// whole file as JSON ({ csv: "..." }); the v6 file is 3.3 MB,
// which the old 2 MB limit rejected with 413 "entity too large"
// before the endpoint's own 20 MB check ever ran. The chunked
// catalog/backup uploads stay ~1.5 MB per chunk, so they are
// unaffected; the songbook endpoint still enforces its own 20 MB.
app.use(express.json({ limit: '25mb' }));

// --- FIRST-RUN SETUP: send browsers to the wizard until setup is done ---
// Only HTML pages redirect; API calls never do. The wizard itself,
// its status/owner endpoints, and the login endpoint are exempt.
const SETUP_PAGES = new Set(['/', '/index.html', '/admin', '/admin.html', '/queue', '/queue.html', '/player', '/player/', '/player/index.html', '/player/singer.html']);
app.use((req, res, next) => {
    if (isSetupComplete()) return next();
    if (req.method === 'GET' && SETUP_PAGES.has(req.path)) {
        return res.redirect('/setup.html');
    }
    next();
});
// Before any owner exists (fresh install, wizard not done yet), only
// the setup endpoints may be used. Everything else gets a clear 503
// instead of crashing on a missing owner.
app.use('/api', (req, res, next) => {
    if (ownerExists()) return next();
    if (req.path === '/setup-status' || req.path === '/setup/owner') return next();
    return res.status(503).json({ error: 'Setup is not finished yet. Open the setup page in a browser to create the owner account.' });
});

// Uploaded venue logos are user-supplied files. Serve them with
// nosniff + a sandbox CSP so a smuggled HTML/SVG file can never
// execute as a page in this origin (stored-XSS hardening).
// This mount MUST come before the general static mount below: the
// general mount would serve /uploads/* itself and these headers
// would never run.
app.use('/uploads', (req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    next();
}, express.static(path.join(__dirname, 'public', 'uploads')));
app.use(express.static(path.join(__dirname, 'public'), {
    setHeaders: (res, filePath) => {
        // Dec 8, 2026: the app's code files (HTML/JS/CSS) must
        // revalidate on every load. serve-static's default
        // header (public, max-age=0) was stretched to a 4-hour
        // browser cache for the player bundle by the time it
        // reached the browser (turnitupent.us served
        // /player/app.js with Cache-Control: public,
        // max-age=14400), so after the Dec 8, 2026 install a
        // browser kept running the previous release's player
        // for a whole session and the drive-read timeout fix
        // appeared not to work. no-cache keeps the ETag check
        // (an unchanged file still answers 304) while making
        // every load verify it has the current release first.
        if (/\.(?:html?|js|css)$/i.test(filePath)) {
            res.setHeader('Cache-Control', 'no-cache');
        }
    }
}));

// --- SHARED HELPERS ---
const normalizeText = (text) => {
    if (!text) return "";
    // Dec 7, 2026: accents fold away (NFD + strip combining
    // marks), the way foldText already did for history. Singer
    // search over the songbook used to run through the player
    // catalog's accent-insensitive text; with the songbook
    // unified into this store, the same queries ("celine" for
    // "Céline") must keep matching here.
    return text.normalize('NFD').replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[.,/#!$%^&*;:{}=\-_`~()'"\\]/g, "").trim();
};
function singerKey(name, initials) {
    return `${(name || '').trim().toLowerCase()}|${(initials || '').trim().toLowerCase()}`;
}
function assignRotation(h, name, initials) {
    const inCurrent = h.state.queue.some(q =>
        (q.rotation || 1) === h.state.currentRotation &&
        q.name.toLowerCase() === name.toLowerCase() &&
        q.initials.toLowerCase() === initials.toLowerCase()
    );
    return inCurrent ? h.state.currentRotation + 1 : h.state.currentRotation;
}
function sortQueueByRotation(h) {
    h.state.queue.sort((a, b) => (a.rotation || 1) - (b.rotation || 1));
}

// v3.5: auto-advance the rotation. When every non-paused singer in
// the current rotation has sung and a later rotation is waiting,
// move to the next rotation. Paused singers do not block the show:
// they keep their old rotation number and are skipped by this
// check. Returns true when the rotation advanced.
function maybeAdvanceRotation(h) {
    const st = h.state;
    const currentLeft = st.queue.some(q => (q.rotation || 1) === st.currentRotation && !q.paused);
    const hasNext = st.queue.some(q => (q.rotation || 1) > st.currentRotation && !q.paused);
    if (!currentLeft && hasNext) {
        st.currentRotation++;
        return true;
    }
    return false;
}
function recordSungHistory(h, item, venue) {
    // v3.9.11: the picked karaoke file travels with the history
    // entry (trackId + file path), so when the same singer
    // requests the same song again the player can re-add that
    // exact version with one click and no version dialog. Both
    // fields are optional: the local queue path has no file.
    const entry = {
        name: item.name,
        initials: item.initials,
        artist: item.artist,
        title: item.title,
        pitch: item.pitch || '0',
        singers: item.singers || 1,
        venueId: venue.id,
        venueName: venue.name,
        sungAt: new Date().toISOString()
    };
    if (item.trackId) entry.trackId = String(item.trackId).slice(0, 100);
    if (item.filePath) entry.filePath = String(item.filePath).slice(0, 500);
    h.history.push(entry);
    saveHost(h.accountId);
}
// Attach-based history (browser player): the history entry is
// written when a track is ATTACHED to a queue item (the host
// accepts a request and picks the track, or adds a track from
// the library for a singer), not when the song is sung. The
// entry is keyed to the queue item, so a later track change
// updates the SAME entry and a manual queue delete removes
// exactly that entry; an item that leaves the queue any other
// way (sung, rotation rollover, whole-queue clear) keeps its
// entry. Initials are stored exactly as they ride the queue
// item (entered by the singer or the host); they are never
// derived from the name here. The upsert makes a repeated
// attach event for the same queue item harmless: it can never
// create a duplicate entry.
//
// Identity rule (Dec 5, 2026): a queue item is identified by
// venueId + queueId + singer + song, NOT by the queueId alone.
// QueueIds are minted by a per-queue counter and ARE reused:
// once an item has left the queue and the sung list, a later
// item (another singer, another night) can mint the same id.
// Keying the upsert on the id alone let a reused id find the
// previous item's entry and rewrite its song in place while
// keeping the previous singer's name on it: Jordan's Bop To
// The Top landed in Becky's history that way, and Jordan got
// no entry at all (Bruce's live tests, Dec 5, 2026). So an
// attach that finds an entry under its queueId only updates it
// when the singer AND the song also match (a track change
// keeps both: the new version's title is the same song modulo
// version tags, see sameSongTitle). Otherwise the id was
// reused: the old entry is detached (its queueId is dropped,
// so it stands as that singer's own plain history record and
// can never be rewritten or removed by the new item's events)
// and a fresh entry is created for the item the event actually
// describes. A detached entry remembers the id it lost
// (formerQueueId): a late retry of the ORIGINAL item's attach
// (the outbox re-sending after a reload) re-keys its own entry
// instead of creating a second one, so two items that held
// the same id in overlapping windows still leave exactly one
// entry each. Every write stamps updatedAt, which is what the
// remembered pick reads as "the pick the host last settled
// on" (see rememberedPickFor).
function recordAttachedHistory(h, ev, venue) {
    const queueId = String(ev.queueId || '').slice(0, 100);
    if (!queueId) return null;
    const key = singerKey(ev.name, ev.initials);
    const held = h.history.find(e => e && e.queueId === queueId && String(e.venueId) === String(venue.id));
    // The detach below guards a queueId CLAIM. What
    // "belongs to this item" means depends on the event:
    //   - attach: singer AND song must match. Anything else
    //     means the id was reused and the held entry is a
    //     previous item's, not this item's to rewrite.
    //   - track-changed: the item's own instruction to
    //     re-point its entry (the dashboard change-file
    //     mirror op lands here too). A change-file never
    //     changes the singer, so a SINGER match is enough
    //     and the rewrite further down follows the entry in
    //     place, even across a song change; a singer
    //     mismatch means the id has moved on to another
    //     singer's item and the entry is not this item's.
    if (held) {
        const singerMatch = singerKey(held.name, held.initials) === key;
        const follows = ev.type === 'track-changed'
            ? singerMatch
            : singerMatch && sameSongTitle(held.title, ev.title);
        if (!follows) {
            held.formerQueueId = queueId;
            delete held.queueId;
        }
    }
    let existing = h.history.find(e => e && e.queueId === queueId && String(e.venueId) === String(venue.id));
    if (!existing) {
        const detached = h.history
            .filter(e => e && !e.queueId && e.formerQueueId === queueId && String(e.venueId) === String(venue.id) && singerKey(e.name, e.initials) === key && sameSongTitle(e.title, ev.title))
            .sort((a, b) => String(b.updatedAt || b.sungAt || '').localeCompare(String(a.updatedAt || a.sungAt || '')))[0];
        if (detached) {
            detached.queueId = queueId;
            delete detached.formerQueueId;
            existing = detached;
        }
    }
    if (existing) {
        // Track change (or a repeated attach) for the SAME
        // item: follow the item's current track and singer
        // spelling. sungAt stays the attach time. A new
        // trackId drops the old file path unless the event
        // carries the new one, so the pair never disagrees.
        existing.name = String(ev.name || '').slice(0, 60);
        existing.initials = String(ev.initials || '').slice(0, 20);
        existing.artist = String(ev.artist || '').slice(0, 200);
        existing.title = String(ev.title || '').slice(0, 200);
        if (ev.trackId) {
            existing.trackId = String(ev.trackId).slice(0, 100);
            if (ev.filePath) existing.filePath = String(ev.filePath).slice(0, 500);
            else delete existing.filePath;
        }
        existing.updatedAt = new Date().toISOString();
        saveHost(h.accountId);
        return existing;
    }
    const entry = {
        name: String(ev.name || '').slice(0, 60),
        initials: String(ev.initials || '').slice(0, 20),
        artist: String(ev.artist || '').slice(0, 200),
        title: String(ev.title || '').slice(0, 200),
        pitch: ev.pitch || '0',
        singers: Math.max(1, Math.min(4, parseInt(ev.singers, 10) || 1)),
        venueId: venue.id,
        venueName: venue.name,
        sungAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        queueId
    };
    if (ev.trackId) entry.trackId = String(ev.trackId).slice(0, 100);
    if (ev.filePath) entry.filePath = String(ev.filePath).slice(0, 500);
    h.history.push(entry);
    saveHost(h.accountId);
    return entry;
}
// Performance counting (Bruce's decision, Dec 5, 2026): a
// re-sing counts. The attach writes the entry, and its base
// count of 1 stands for the performance the item was queued
// for; each LATER performance of the same queue item (a replay
// from the sung list, an encore, the same item played again in
// a later session) arrives as a 'performed' event from the
// player and adds one to the entry's plays (the history views
// sum plays per entry; see /api/history). The player sends a
// performed event only when the item actually reached the
// stage and finished by the player's own sung rule (the track
// end, or the 90% auto-mark), never for a load that failed or
// a play that was stopped and restarted, and each performance
// carries a unique performanceId so a re-send of the same
// event (the outbox retrying after a reload) can never count
// it twice. The first performed event for an entry only claims
// the base count (the attach already counted that
// performance); later ones increment. The track the
// performance actually used is the truth, so it follows onto
// the entry (and onto the remembered pick) like a track
// change. An entry the attach never created (its event was
// lost outright, and the item is no longer in the queue for
// the sync backfill) is created from the performed event
// itself, so the performance is not lost; the endpoint
// refuses that creation for a tombstoned queueId, where a
// manual delete already landed.
function recordPerformance(h, ev, venue) {
    const queueId = String(ev.queueId || '').slice(0, 100);
    if (!queueId) return null;
    const key = singerKey(ev.name, ev.initials);
    const entry = h.history.find(e => e && e.queueId === queueId && String(e.venueId) === String(venue.id) && singerKey(e.name, e.initials) === key);
    if (!entry) {
        const created = recordAttachedHistory(h, ev, venue);
        if (!created) return null;
        const pid = String(ev.performanceId || '').slice(0, 120);
        created.performanceIds = pid ? [pid] : [];
        created.sungAt = new Date().toISOString();
        created.updatedAt = created.sungAt;
        saveHost(h.accountId);
        return created;
    }
    const pid = String(ev.performanceId || '').slice(0, 120);
    if (!Array.isArray(entry.performanceIds)) entry.performanceIds = [];
    if (pid && entry.performanceIds.includes(pid)) return entry;
    if (entry.performanceIds.length === 0) {
        if (pid) entry.performanceIds.push(pid);
    } else {
        entry.plays = Math.max(1, parseInt(entry.plays, 10) || 1) + 1;
        if (pid) entry.performanceIds.push(pid);
    }
    if (entry.performanceIds.length > 25) entry.performanceIds = entry.performanceIds.slice(-25);
    if (ev.trackId) {
        entry.trackId = String(ev.trackId).slice(0, 100);
        if (ev.filePath) entry.filePath = String(ev.filePath).slice(0, 500);
    }
    entry.sungAt = new Date().toISOString();
    entry.updatedAt = entry.sungAt;
    saveHost(h.accountId);
    return entry;
}
// Manual-delete tombstones: when the host manually deletes a
// queue item, the player-history endpoint notes its queueId in
// the venue's player state. A player-sync that was already in
// flight when the delete landed still carries the item in its
// queue, and the sync's attach backfill (see the player-sync
// handler) must not resurrect the entry the delete just
// removed. Tombstones are short-lived on purpose: the race they
// cover is one poll round, and queueIds restart at q1 in a new
// player session, so a day-old tombstone must never block a
// future item that reuses the id. An explicit attach event for
// the id clears its tombstone at once (see player-history).
const HISTORY_DELETE_TOMBSTONE_MS = 24 * 60 * 60 * 1000;
function manualDeleteTombstones(state) {
    const now = Date.now();
    const list = state && Array.isArray(state.deletedQueueIds) ? state.deletedQueueIds : [];
    return list.filter(d => d && d.queueId && (now - (Number(d.at) || 0)) < HISTORY_DELETE_TOMBSTONE_MS);
}
// Note one manual delete in a player state's tombstone list
// (pruned to fresh entries, deduplicated, capped; the caller
// saves the state). Shared by the player-history endpoint (the
// player reporting a delete) and the player-command endpoint
// (the dashboard deleting with no player connected), so both
// writers leave the list in exactly the same shape.
function noteManualDeleteTombstone(state, queueId) {
    const list = manualDeleteTombstones(state);
    if (!list.some(d => String(d.queueId) === String(queueId))) list.push({ queueId, at: Date.now() });
    state.deletedQueueIds = list.slice(-200);
    return state.deletedQueueIds;
}
// The manual-delete counterpart: drop the history entry keyed
// to one queue item (this venue only). Entries recorded any
// other way carry no queueId and are never touched by this.
// When the caller knows the deleted item's singer (the
// player-history event body, the dashboard remove's mirror
// item), the removal is scoped to that singer, so deleting an
// item whose queueId was reused can never remove the previous
// item's entry (see the identity rule in
// recordAttachedHistory); it also reaches the item's entry
// when a reuse race already detached it (formerQueueId).
// Without a singer, the queueId alone decides, as it always
// has.
function removeAttachedHistory(h, queueId, venue, singer) {
    const qid = String(queueId || '').slice(0, 100);
    if (!qid) return 0;
    const key = singer && String(singer.name || '').trim() ? singerKey(singer.name, singer.initials) : null;
    const before = h.history.length;
    h.history = h.history.filter(e => {
        if (!e || String(e.venueId) !== String(venue.id)) return true;
        if (e.queueId === qid && (!key || singerKey(e.name, e.initials) === key)) return false;
        if (key && e.formerQueueId === qid && singerKey(e.name, e.initials) === key) return false;
        return true;
    });
    const removed = before - h.history.length;
    if (removed) saveHost(h.accountId);
    return removed;
}
function activeVenueOf(h) {
    return h.state.venues.find(v => String(v.id) === String(h.state.activeVenueId) && !v.deleted)
        || h.state.venues.find(v => !v.deleted)
        || h.state.venues[0];
}

// --- MESSAGE NOTIFICATIONS (v3.1) ---
// v3.8 (M2): suggestions and comments are capped per host (newest
// kept, oldest dropped) so a flood can't grow the files without
// bound, and notification emails are throttled: at most one per
// host per kind every 15 minutes. The details live in the dashboard
// Messages section; the email is only a nudge, so skipping repeats
// loses nothing. Length caps per field already existed (name 60,
// artist/title 120, comment text 2000); the count cap is new.
const MAX_STORED_MESSAGES = 500;
const NOTIFY_THROTTLE_MS = 15 * 60 * 1000;
const notifyLastSent = new Map(); // `${accountId}:${kind}` -> timestamp ms
// One short email to the host who owns the venue, saying they have
// new messages to check in the admin dashboard. The email carries
// NO details (no song, no comment text): the details live in the
// dashboard's Messages section. Sent through the SERVER's SMTP
// setup (server-email.json, or SMTP_* in .env); the host only
// supplies their own email address (Settings > Messages).
// Returns {ok: true} or {ok: false, error}. Never throws, so a mail
// failure can never break a singer's form submission.
async function sendNotificationEmail(h, kind, venueName) {
    const to = (h.state.email && h.state.email.notifyEmail) || '';
    if (!to) return { ok: false, error: 'No notification email address set (Settings > Messages).' };
    // v3.8 (M2): one SMTP attempt per flood is enough. If this host
    // already got a notification of this kind in the last 15 minutes,
    // skip the attempt entirely (the new items are still stored and
    // visible in the dashboard). The slot is claimed (timestamp set)
    // BEFORE the send starts, so a burst of near-simultaneous calls
    // can't all slip past the check while the first send is still in
    // flight; a failed send releases the slot so a down SMTP server
    // doesn't suppress later tries.
    const throttleKey = `${h.accountId}:${kind}`;
    const lastSent = notifyLastSent.get(throttleKey) || 0;
    if (Date.now() - lastSent < NOTIFY_THROTTLE_MS) {
        return { ok: false, error: 'Notification throttled (one was already sent recently).' };
    }
    const cfg = getServerEmail();
    if (!cfg.enabled || !cfg.smtpHost) {
        return { ok: false, error: 'Server email (SMTP) is not set up yet. The owner sets it in the setup wizard or Settings > Server Email.' };
    }
    notifyLastSent.set(throttleKey, Date.now());
    try {
        const transporter = nodemailer.createTransport({
            host: cfg.smtpHost,
            port: parseInt(cfg.smtpPort) || 587,
            secure: !!cfg.smtpSecure,
            // Only authenticate when BOTH a username and a password are
            // set. Some servers (local relays, open relays) need no
            // auth at all, and nodemailer rejects an empty password.
            auth: (cfg.smtpUser && cfg.smtpPass) ? { user: cfg.smtpUser, pass: cfg.smtpPass } : undefined,
            connectionTimeout: 10000,
            greetingTimeout: 10000,
            socketTimeout: 15000
        });
        const adminLink = cfg.siteUrl ? `${String(cfg.siteUrl).replace(/\/$/, '')}/admin` : '';
        const text = `You have a new ${kind} for ${venueName}.\n\nCheck your messages in the admin dashboard${adminLink ? `: ${adminLink}` : ''}.\n\n(Details are in the dashboard, not in this email.)`;
        await transporter.sendMail({
            from: cfg.fromAddress || cfg.smtpUser,
            to,
            subject: `🎤 New ${kind} at ${venueName}`,
            text
        });
        return { ok: true };
    } catch (err) {
        // Failed send releases the slot, so the next message retries
        // instead of being suppressed for 15 minutes by a dead server.
        notifyLastSent.delete(throttleKey);
        console.error('Notification email failed:', err.message);
        return { ok: false, error: err.message };
    }
}
const activePollFor = (h, venueId) => h.state.polls.find(p => String(p.venueId) === String(venueId) && p.active) || null;
const pollFor = (h, venueId, month, year) =>
    h.state.polls.find(p => String(p.venueId) === String(venueId) && p.month === month && p.year === year) || null;

// --- SONGS (the ONE shared songbook, persisted in songs.json) ---
// Dec 7, 2026 (Bruce): the singer songbook and the dashboard
// Songs button are the same database. This store is it: the
// Songs dialog edits it, the songbook CSV upload replaces it,
// and singer search reads it for every venue. (Before this, an
// uploaded CSV went to a separate per-venue player catalog that
// shadowed this store for singer search, so Songs-dialog edits
// never reached singers.) The player-pushed karaoke track
// catalog stays a separate thing on the track side.
const songsFile = path.join(__dirname, 'songs.json');
let songs = [];
let songsUpdatedAt = null;
function indexSongs(list) {
    return list.map(s => ({ artist: s.artist, title: s.title, na: normalizeText(s.artist), nt: normalizeText(s.title) }));
}
function persistSongs() {
    saveJson(songsFile, songs.map(s => ({ artist: s.artist, title: s.title })));
    songsUpdatedAt = new Date().toISOString();
}
const savedSongs = loadJson(songsFile, null);
if (Array.isArray(savedSongs)) songs = indexSongs(savedSongs);
try {
    const st = fs.statSync(songsFile, { throwIfNoEntry: false });
    if (st) songsUpdatedAt = new Date(st.mtimeMs).toISOString();
} catch (e) { /* no book yet: the timestamp stays null */ }

// ONE shared library search, used by the singers' songbook
// (GET /api/songs) and the admin Songs modal (GET /api/songs/manage).
// The modal used to match the whole query as one phrase, so
// multi-word searches missed songs the singers' search found; both
// now split the query into terms and require every term to appear
// in the artist or the title, in any order. Bounded exactly like
// /api/songs: 100-char query cap, 5-term cap. Returns { terms,
// matches } where matches are the indexed songs in library order.
// An empty query (or one with no terms) returns terms [] and every
// song as matches, so the modal can still list the whole library.
function searchLibrary(rawQuery) {
    const q = (rawQuery || '').trim().slice(0, 100);
    const terms = normalizeText(q).split(/\s+/).filter(Boolean).slice(0, 5);
    if (terms.length === 0) return { terms, matches: songs };
    const matches = songs.filter(s => terms.every(term => s.nt.includes(term) || s.na.includes(term)));
    return { terms, matches };
}

// --- UPLOAD CONFIGURATIONS ---
const uploadCSV = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 50 * 1024 * 1024 } // 50 MB is plenty for a song CSV
});
const diskStorage = multer.diskStorage({
    destination: function (req, file, cb) { cb(null, path.join(__dirname, 'public', 'uploads')) },
    filename: function (req, file, cb) { cb(null, Date.now() + path.extname(file.originalname).toLowerCase()) }
});
// Logo uploads: the client-supplied mimetype is NOT trusted (an
// .html file can claim to be image/png). The fileFilter checks the
// extension, and saveLogoFile below checks the magic bytes of the
// actual content before the file ever reaches the disk.
const LOGO_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const LOGO_MAGIC = [
    { ext: '.png', bytes: [0x89, 0x50, 0x4E, 0x47] },
    { ext: '.jpg', bytes: [0xFF, 0xD8, 0xFF] },
    { ext: '.jpeg', bytes: [0xFF, 0xD8, 0xFF] },
    { ext: '.gif', bytes: [0x47, 0x49, 0x46, 0x38] },
    { ext: '.webp', bytes: [0x52, 0x49, 0x46, 0x46] } // 'RIFF', plus 'WEBP' at offset 8
];
function logoMagicOk(buffer, ext) {
    const sig = LOGO_MAGIC.find(m => m.ext === ext);
    if (!sig || buffer.length < 12) return false;
    if (!sig.bytes.every((b, i) => buffer[i] === b)) return false;
    if (ext === '.webp') return buffer.toString('ascii', 8, 12) === 'WEBP';
    return true;
}
// Validate the bytes, then write under a server-generated name.
// Returns the public URL, or null when the file is not a real image.
function saveLogoFile(file) {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!LOGO_EXTS.has(ext) || !logoMagicOk(file.buffer, ext)) return null;
    fs.mkdirSync(path.join(__dirname, 'public', 'uploads'), { recursive: true });
    const name = Date.now() + '-' + crypto.randomBytes(4).toString('hex') + ext;
    fs.writeFileSync(path.join(__dirname, 'public', 'uploads', name), file.buffer);
    return `/uploads/${name}`;
}
// Best-effort removal of an orphaned logo (venue update/delete).
function deleteLogoFile(logoUrl) {
    if (!logoUrl || !logoUrl.startsWith('/uploads/')) return;
    try { fs.unlinkSync(path.join(__dirname, 'public', logoUrl.slice(1))); } catch (e) { /* already gone */ }
}
const uploadLogo = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        const ok = LOGO_EXTS.has(ext) && /image\/(png|jpeg|gif|webp)/.test(file.mimetype);
        cb(ok ? null : new Error('Logo must be a PNG, JPG, GIF, or WebP image'), ok);
    }
});
const validColor = (c) => /^#[0-9a-fA-F]{6}$/.test(c || '') ? c : '#4f46e5';

// ============================================================
// ROUTES: AUTH & ACCOUNT MANAGEMENT
// ============================================================

// Login with username + password. Returns a token and the account
// (role included so the dashboard can show owner-only sections).
app.post('/api/auth', authLimiter, (req, res) => {
    const username = String(req.body.username || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    // v3.8 (M5): per-account throttle, checked before the password
    // so rotating IPs doesn't help a brute force against one account.
    if (loginFailuresExceeded(username)) {
        return res.status(429).json({ error: 'Too many failed logins for this account. Try again in 15 minutes.' });
    }
    const account = accounts.find(a => a.username === username);
    // Always run the (slow) scrypt check, even for unknown users,
    // so the response time doesn't reveal whether the username exists.
    const ok = account ? verifyPassword(password, account.passwordHash) : verifyPassword(password, DUMMY_HASH);
    if (!account || !ok) {
        recordLoginFailure(username);
        return res.status(401).json({ error: 'Invalid username or password' });
    }
    loginFailures.delete(username);
    const token = crypto.randomBytes(32).toString('hex');
    adminTokens.set(token, account.id);
    // A fresh login is material activity for the
    // auto-update status file; publish it at once rather than
    // waiting for the periodic rewrite.
    sessionActivity.touch(token, Date.now());
    refreshUpdateStatusFile();
    res.json({ success: true, token, account: publicAccount(account) });
});

// Log out: invalidate this token server-side (a token that only
// expires on restart is a token that survives a stolen laptop).
app.post('/api/logout', requireAdmin, (req, res) => {
    const header = req.headers['authorization'] || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : req.headers['x-admin-token'];
    if (token) {
        adminTokens.delete(token);
        // The session stops counting as active at once.
        sessionActivity.remove(token);
        refreshUpdateStatusFile();
    }
    res.json({ success: true });
});

// Who am I (for the dashboard header + owner-only UI), plus the
// host's own requests toggle state for the dashboard button.
app.get('/api/me', requireAdmin, (req, res) => {
    res.json({ account: publicAccount(req.account), requestsEnabled: req.hostEntry.state.requestsEnabled });
});

// Change your own password.
app.post('/api/admin/change-password', requireAdmin, (req, res) => {
    const currentPassword = String(req.body.currentPassword || '');
    const newPassword = String(req.body.newPassword || '');
    if (!verifyPassword(currentPassword, req.account.passwordHash)) {
        return res.status(400).json({ error: 'Current password is incorrect.' });
    }
    if (newPassword.length < MIN_PASSWORD_LENGTH) {
        return res.status(400).json({ error: `New password must be at least ${MIN_PASSWORD_LENGTH} characters.` });
    }
    req.account.passwordHash = hashPassword(newPassword);
    saveJson(accountsFile, accounts);
    // Invalidate every OTHER session for this account, so a stolen
    // token doesn't survive a password change. This session's token
    // stays valid.
    const authHeader = req.headers['authorization'] || '';
    const currentToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : req.headers['x-admin-token'];
    for (const [token, accountId] of adminTokens) {
        if (accountId === req.account.id && token !== currentToken) adminTokens.delete(token);
    }
    res.json({ success: true });
});

// === FIRST-RUN SETUP WIZARD ===
// Until setup is finished, the setup page (public/setup.html) walks
// the owner through: owner account, first venue, songs, singer
// access (venue code + QR), and optional email notifications.
// setup.json records the one-time completion flag.
const setupFile = path.join(__dirname, 'setup.json');
function isSetupComplete() {
    const s = loadJson(setupFile, null);
    return !!(s && s.complete);
}
function markSetupComplete() {
    saveJson(setupFile, { complete: true, completedAt: new Date().toISOString() });
}
function ownerExists() {
    return Array.isArray(accounts) && accounts.some(a => a.role === 'owner');
}

// What the wizard needs to adapt its steps: is setup done, is there
// an owner, which venues exist, how many songs are loaded.
app.get('/api/setup-status', (req, res) => {
    const owner = ownerAccount();
    let venues = [];
    if (owner) {
        const host = loadHost(owner.id);
        venues = host.state.venues.filter(v => !v.deleted)
            .map(v => ({ id: v.id, name: v.name, code: v.code || '', color: v.color }));
    }
    res.json({
        setupComplete: isSetupComplete(),
        ownerExists: ownerExists(),
        venueCount: venues.length,
        songCount: songs.length,
        venues
    });
});

// Create the owner account. Only works while no owner exists; after
// that, the owner logs in instead. Also runs the v2 migration, so a
// wizard install on top of v2 files still picks up the old data.
app.post('/api/setup/owner', authLimiter, (req, res) => {
    if (ownerExists()) return res.status(400).json({ error: 'An owner account already exists. Please log in.' });
    const username = String(req.body.username || '').trim().toLowerCase();
    const displayName = String(req.body.displayName || '').trim() || 'Owner';
    const password = String(req.body.password || '');
    if (!/^[a-z0-9_.-]{3,20}$/.test(username)) {
        return res.status(400).json({ error: 'Username must be 3-20 characters: lowercase letters, numbers, _ . -' });
    }
    if (password.length < MIN_PASSWORD_LENGTH) return res.status(400).json({ error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.` });
    if (!Array.isArray(accounts)) accounts = [];
    const ownerId = 'owner-' + crypto.randomBytes(6).toString('hex');
    const account = {
        id: ownerId,
        username,
        passwordHash: hashPassword(password),
        role: 'owner',
        displayName: displayName.slice(0, 60),
        createdAt: new Date().toISOString()
    };
    accounts.push(account);
    saveJson(accountsFile, accounts);
    migrateLegacyInto(ownerId);
    rebuildVenueIndex();
    ensureVenueCodes();
    const token = crypto.randomBytes(32).toString('hex');
    adminTokens.set(token, ownerId);
    res.json({ success: true, token, account: publicAccount(account) });
});

// Wizard: create a venue (same shape as the dashboard's venue
// creation, without the logo upload).
app.post('/api/setup/venue', requireAdmin, (req, res) => {
    const h = req.hostEntry;
    const name = String(req.body.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Venue name is required.' });
    // v3.6: the wizard used to ADD a second venue here, leaving the
    // placeholder from account creation ("Default Venue", or
    // "<Owner>'s Venue" for a legacy migration) behind. A fresh
    // install therefore started with two venues. If the host still
    // has only that placeholder, rename it instead of adding one.
    // The placeholder already has a default poll, so no second poll
    // is created either.
    const account = (Array.isArray(accounts) ? accounts : []).find(a => a.id === h.accountId);
    const displayName = account && account.displayName ? String(account.displayName) : '';
    const placeholderNames = new Set(['Default Venue', "Owner's Venue"]);
    if (displayName) placeholderNames.add(`${displayName}'s Venue`);
    const liveVenues = h.state.venues.filter(v => !v.deleted);
    const placeholder = liveVenues.length === 1 && placeholderNames.has(liveVenues[0].name) ? liveVenues[0] : null;
    if (placeholder) {
        placeholder.name = name.slice(0, 80);
        placeholder.color = validColor(req.body.color);
        if (!placeholder.code) placeholder.code = uniqueVenueCode();
        if (!h.state.activeVenueId) h.state.activeVenueId = placeholder.id;
        saveHost(h.accountId);
        rebuildVenueIndex();
        return res.json({ success: true, venue: publicVenue(placeholder), renamed: true });
    }
    const venue = {
        id: 'v' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex'),
        code: uniqueVenueCode(),
        name: name.slice(0, 80),
        color: validColor(req.body.color),
        logo: '',
        tickerText: '',
        subHeader: '',
        deleted: false
    };
    h.state.venues.push(venue);
    h.state.polls.push(defaultPoll(venue.id));
    if (!h.state.activeVenueId) h.state.activeVenueId = venue.id;
    saveHost(h.accountId);
    rebuildVenueIndex();
    res.json({ success: true, venue: publicVenue(venue) });
});

// Wizard: bulk-add songs (fresh installs start empty, so this is a
// simple deduped add; big files belong in the dashboard import).
// v3.7 (H1): this endpoint is owner-only AND only while setup is
// still incomplete. Before the fix it was requireAdmin with no
// owner check and no setup gate, so any host could add songs at
// any time after setup, bypassing the owner-only library rule.
app.post('/api/setup/songs', requireAdmin, requireOwner, (req, res) => {
    if (isSetupComplete()) {
        return res.status(400).json({ error: 'Setup is already complete. Add songs from the dashboard (Songs menu) instead.' });
    }
    const list = Array.isArray(req.body.songs) ? req.body.songs : [];
    if (!list.length) return res.status(400).json({ error: 'No songs provided.' });
    if (list.length > 500) return res.status(400).json({ error: 'At most 500 songs here. Use the dashboard import for bigger files.' });
    const existing = new Set(songs.map(s => foldText(s.artist) + '|' + foldText(s.title)));
    let added = 0, skipped = 0;
    list.forEach(s => {
        const artist = String(s.artist || '').trim().slice(0, 200);
        const title = String(s.title || '').trim().slice(0, 200);
        if (!artist || !title) { skipped++; return; }
        const key = foldText(artist) + '|' + foldText(title);
        if (existing.has(key)) { skipped++; return; }
        songs.push({ artist, title, na: normalizeText(artist), nt: normalizeText(title) });
        existing.add(key);
        added++;
    });
    // v3.8 (M3): back up the library before a bulk song add changes it.
    backupDataFile(songsFile, true);
    persistSongs();
    res.json({ success: true, added, skipped, total: songs.length });
});

// ============================================================
// ROUTES: SONG SUGGESTIONS & COMMENTS (per host)

// Wizard: mark setup finished (owner only). The wizard never shows again.
app.post('/api/setup/complete', requireAdmin, requireOwner, (req, res) => {
    markSetupComplete();
    res.json({ success: true });
});

// --- HOST MANAGEMENT (v3.3: owner + managers) ---
// Managers need the list to reset passwords; only the owner deletes
// hosts or changes roles.
app.get('/api/admin/hosts', requireAdmin, requireManager, (req, res) => {
    res.json(accounts.map(publicAccount).map(a => ({
        ...a,
        createdAt: accounts.find(x => x.id === a.id).createdAt
    })));
});

app.post('/api/admin/hosts', requireAdmin, requireManager, (req, res) => {
    const username = String(req.body.username || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    const displayName = String(req.body.displayName || '').trim().slice(0, 60) || username;
    // Role: only the owner can create a manager. A manager asking for a
    // manager (or an owner) silently gets a regular host instead.
    let role = 'host';
    if (req.account.role === 'owner' && (req.body.role === 'host' || req.body.role === 'manager')) {
        role = req.body.role;
    }
    if (!/^[a-z0-9_.-]{3,20}$/.test(username)) {
        return res.status(400).json({ error: 'Username must be 3-20 characters: letters, numbers, _ . -' });
    }
    if (accounts.some(a => a.username === username)) {
        return res.status(400).json({ error: 'That username is already taken.' });
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
        return res.status(400).json({ error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.` });
    }
    const id = 'host-' + crypto.randomBytes(6).toString('hex');
    const account = {
        id,
        username,
        passwordHash: hashPassword(password),
        role,
        displayName,
        createdAt: new Date().toISOString()
    };
    accounts.push(account);
    saveJson(accountsFile, accounts);
    // Create their state folder with a default venue so their singer
    // page works immediately.
    loadHost(id);
    saveHost(id);
    rebuildVenueIndex();
    ensureVenueCodes();
    res.json({ success: true, account: publicAccount(account) });
});

app.post('/api/admin/hosts/:id/reset-password', requireAdmin, requireManager, (req, res) => {
    const account = accounts.find(a => a.id === req.params.id);
    if (!account) return res.status(404).json({ error: 'Host not found' });
    // A manager resets regular hosts only: not the owner, not another
    // manager, not themselves in a manager role. The owner can reset anyone.
    if (req.account.role === 'manager' && account.role !== 'host') {
        return res.status(403).json({ error: 'Managers can only reset regular host passwords' });
    }
    const password = String(req.body.password || '');
    if (password.length < MIN_PASSWORD_LENGTH) {
        return res.status(400).json({ error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.` });
    }
    account.passwordHash = hashPassword(password);
    saveJson(accountsFile, accounts);
    // Invalidate all of this host's tokens so the old password's
    // sessions stop working.
    for (const [token, accountId] of adminTokens) {
        if (accountId === account.id) adminTokens.delete(token);
    }
    res.json({ success: true });
});

// Change a host's role between 'host' and 'manager' (owner only).
// The owner's role can never change, and nobody can change their own
// role through this endpoint (that would lock the server out of owner
// functions or let someone promote themselves).
app.post('/api/admin/hosts/:id/role', requireAdmin, requireOwner, (req, res) => {
    const account = accounts.find(a => a.id === req.params.id);
    if (!account) return res.status(404).json({ error: 'Host not found' });
    if (account.role === 'owner') return res.status(400).json({ error: 'Cannot change the owner account.' });
    if (account.id === req.account.id) return res.status(400).json({ error: 'Cannot change your own role.' });
    const role = String(req.body.role || '');
    if (role !== 'host' && role !== 'manager') {
        return res.status(400).json({ error: 'Role must be host or manager.' });
    }
    account.role = role;
    saveJson(accountsFile, accounts);
    res.json({ success: true, account: publicAccount(account) });
});

app.delete('/api/admin/hosts/:id', requireAdmin, requireOwner, (req, res) => {
    const idx = accounts.findIndex(a => a.id === req.params.id);
    if (idx === -1) return res.status(404).json({ error: 'Host not found' });
    const account = accounts[idx];
    if (account.role === 'owner') return res.status(400).json({ error: 'Cannot delete the owner account.' });
    if (account.id === req.account.id) return res.status(400).json({ error: 'Cannot delete yourself.' });
    // v3.8 (M3): back up the account list and the host's files before deleting them.
    backupDataFile(accountsFile, true);
    for (const f of ['state.json', 'history.json', 'suggestions.json', 'comments.json']) {
        backupDataFile(path.join(hostDir(account.id), f), true);
    }
    accounts.splice(idx, 1);
    saveJson(accountsFile, accounts);
    for (const [token, accountId] of adminTokens) {
        if (accountId === account.id) adminTokens.delete(token);
    }
    hostCache.delete(account.id);
    try { fs.rmSync(hostDir(account.id), { recursive: true, force: true }); } catch (e) { /* already gone */ }
    rebuildVenueIndex();
    res.json({ success: true });
});

// ============================================================
// ROUTES: VENUES (per host)
// ============================================================

// The caller's own venues (admin). The singer page uses /api/config,
// not this endpoint.
app.get('/api/venues', requireAdmin, (req, res) => {
    res.json(req.hostEntry.state.venues.filter(v => !v.deleted).map(publicVenue));
});

app.post('/api/venues', requireAdmin, uploadLogo.single('logo'), (req, res) => {
    const h = req.hostEntry;
    const { name, color, tickerText, subHeader } = req.body;
    // v3.3: tip is per-venue. FormData sends strings; 'true' means on.
    const tipEnabled = req.body.tipEnabled === undefined ? true : String(req.body.tipEnabled) === 'true';
    let tipUrl = String(req.body.tipUrl || '').trim().slice(0, 500);
    if (tipUrl && !/^https?:\/\//i.test(tipUrl)) tipUrl = '';
    const tipLabel = String(req.body.tipLabel || 'Tip the Host').trim().slice(0, 60) || 'Tip the Host';
    let logo = '';
    if (req.file) {
        logo = saveLogoFile(req.file);
        if (!logo) return res.status(400).json({ error: 'Logo file is not a valid PNG, JPG, GIF, or WebP image.' });
    }
    const newVenue = {
        id: 'v' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex'),
        code: uniqueVenueCode(),
        name: String(name || 'Unnamed Venue').trim().slice(0, 80),
        color: validColor(color),
        logo,
        tickerText: String(tickerText || '').trim().slice(0, 200),
        subHeader: String(subHeader || '').trim().slice(0, 200),
        tipEnabled,
        tipUrl,
        tipLabel,
        deleted: false
    };
    h.state.venues.push(newVenue);
    // New venues start with a default poll for the current month.
    h.state.polls.push(defaultPoll(newVenue.id));
    saveHost(h.accountId);
    rebuildVenueIndex();
    res.json({ success: true, venue: publicVenue(newVenue) });
});

app.post('/api/venues/update', requireAdmin, uploadLogo.single('logo'), (req, res) => {
    const h = req.hostEntry;
    const { id, name, color, tickerText, subHeader } = req.body;
    const venue = h.state.venues.find(v => String(v.id) === String(id));
    if (!venue) return res.status(404).json({ error: 'Venue not found' });
    if (name !== undefined) venue.name = String(name).trim().slice(0, 80) || venue.name;
    if (color !== undefined) venue.color = validColor(color);
    if (tickerText !== undefined) venue.tickerText = String(tickerText).trim().slice(0, 200);
    if (subHeader !== undefined) venue.subHeader = String(subHeader).trim().slice(0, 200);
    // v3.3: tip is per-venue (FormData sends strings).
    if (req.body.tipEnabled !== undefined) venue.tipEnabled = String(req.body.tipEnabled) === 'true';
    if (req.body.tipUrl !== undefined) {
        const url = String(req.body.tipUrl).trim().slice(0, 500);
        if (url === '' || /^https?:\/\//i.test(url)) venue.tipUrl = url;
    }
    if (req.body.tipLabel !== undefined) venue.tipLabel = String(req.body.tipLabel).trim().slice(0, 60) || 'Tip the Host';
    if (req.file) {
        const logo = saveLogoFile(req.file);
        if (!logo) return res.status(400).json({ error: 'Logo file is not a valid PNG, JPG, GIF, or WebP image.' });
        deleteLogoFile(venue.logo);
        venue.logo = logo;
    }
    saveHost(h.accountId);
    res.json({ success: true, venue: publicVenue(venue) });
});

app.post('/api/venues/delete', requireAdmin, (req, res) => {
    const h = req.hostEntry;
    const venue = h.state.venues.find(v => String(v.id) === String(req.body.id));
    if (!venue) return res.status(404).json({ error: 'Venue not found' });
    venue.deleted = true;
    deleteLogoFile(venue.logo);
    // If the deleted venue was active, switch to the first live one.
    if (String(h.state.activeVenueId) === String(venue.id)) {
        const first = h.state.venues.find(v => !v.deleted);
        if (first) h.state.activeVenueId = first.id;
    }
    saveHost(h.accountId);
    rebuildVenueIndex();
    res.json({ success: true });
});

app.post('/api/active-venue', requireAdmin, (req, res) => {
    const h = req.hostEntry;
    const venue = h.state.venues.find(v => String(v.id) === String(req.body.id) && !v.deleted);
    if (venue) {
        h.state.activeVenueId = venue.id;
        saveHost(h.accountId);
        res.json({ success: true });
    } else res.status(404).json({ error: 'Venue not found' });
});

// ============================================================
// ROUTES: BROWSER PLAYER (v3.9), karaoke player + request sync
// ============================================================
// The browser player (public/player/, served by this server)
// runs in a Chrome tab on the machine and talks to the server with
// the host's own admin token (the same token the dashboard uses),
// so there is no separate player token any more. The old Node
// player link/token sync (v3.7, POST /api/player/link and the
// /api/player/:venueCode/* routes) was removed in v3.9: the
// browser player is the only player, and the dashboard tab talks
// to the server API directly.
// The player syncs its queue, now-playing state, and song catalog
// to the server, and picks up singer requests + host commands in
// return. The server NEVER holds song files: it only mirrors
// catalog metadata (artist/title/key/genre/trackId), never audio,
// video, or CDG. A venue whose browser player has never synced
// keeps working exactly as before (local inbox + queue); the
// player paths only run once the player has synced for it, which
// sets venue.browserPlayer.
// The catalog and the library backup are too big for one JSON
// body (the global cap is 2 MB; the real library is 373k tracks),
// so they upload in chunks through player-catalog and
// player-backup below; the small sync/inbox/ack calls stay
// single-POST.
const playersRoot = path.join(__dirname, 'players');
function playerStateFile(venueId) { return path.join(playersRoot, String(venueId), 'player-state.json'); }
function playerCatalogFile(venueId) { return path.join(playersRoot, String(venueId), 'player-catalog.json'); }
function playerBackupFile(venueId) { return path.join(playersRoot, String(venueId), 'library-backup.json'); }
function defaultPlayerState(venue) {
    return {
        venueId: venue.id,
        venueCode: venue.code || '',
        updatedAt: new Date().toISOString(),
        lastSeen: null,
        // PR 2 of the queue redesign: fresh player presence is
        // a heartbeat, not the sticky browserPlayer flag. The
        // player's existing polls (player-inbox, player-sync)
        // stamp playerHeartbeatAt server-side; presence is
        // "a heartbeat within PLAYER_PRESENCE_MS".
        playerHeartbeatAt: null,
        // Per-venue show mode: '' (unset), 'player' (built-in
        // player), or 'dashboard' (dashboard only, no built-in
        // player). Stored here, in the venue's player state,
        // so it is server-side and per-venue.
        showMode: '',
        // The one-time no-player prompt latches here: it fires
        // once per prompt period, and explicitly setting the
        // show mode (via the show-mode endpoint, any value)
        // starts a fresh period and re-arms it. Without the
        // re-arm on 'player', a latch set by an earlier prompt
        // (whose No answer sets built-in player mode) stayed
        // latched forever and suppressed every later prompt
        // in built-in player mode (Dec 7, 2026 live failure).
        showPromptLatched: false,
        queue: [],
        // Library convergence (Ken v3.9.67 P1 #2): records
        // upserted server-side through player-backup-track
        // (the Creator publish path above all) that a linked
        // player has not adopted yet. The inbox poll delivers
        // them and player-ack removes them by id, exactly like
        // pendingCommands; a player that is offline during a
        // Creator save finds them waiting when it reconnects.
        pendingLibraryUpserts: [],
        nowPlaying: null,
        pitch: 0,
        currentRotation: 1,
        // Direct-insert queue ids (see directInsertPlayerQueue):
        // the server mints queueIds into the shared file, so it
        // keeps its own counter here, seeded past any id the
        // player already used (the player's boot adoption
        // recomputes its counter from the file the same way).
        queueCounter: 1,
        lastAddedQueueId: null,
        sung: [],
        // The New Requests holding pen: singer submissions
        // waiting for a dashboard Accept (with a track) or
        // Reject. Persisted in this shared file, so requests
        // accumulate with no client open.
        pendingRequests: [],
        pendingCommands: [],
        // v3.9.17: a Change file tap in the player asks the
        // dashboard to open the track picker for one queued
        // song (the picker lives in the dashboard now). The
        // player sets this via player-change-file-request; the
        // dashboard opens the picker and clears it.
        pendingChangeFile: null,
        // v3.7 dashboard hub: fillerOn mirrors the player's
        // filler-music state back to the dashboard; the player
        // reports it in its sync body. (The v3.7 playerBaseUrl
        // field is gone in v3.9: the player is served by this
        // server at /player/, so the dashboard knows its URL.)
        // v3.9.12: the rest of the filler state the dashboard
        // filler controls show (source, auto toggle, status,
        // folder, Spotify link and playlists).
        fillerOn: false,
        // Whether filler audio is actually sounding, as the
        // player reports it (both sources). The dashboard's
        // filler button shows this, not the mode above: the
        // mode persists across sessions and can be left on.
        fillerPlaying: false,
        // The stage truth the player reports in its sync body
        // (Dec 7, 2026): 'playing' / 'paused' (a karaoke track
        // on stage), 'filler', or 'idle', plus the on-stage
        // track's title/artist/singer. The dashboard's Now
        // playing line reads THIS, not the queue's nowPlaying
        // pointer, which outlives the playback it pointed at.
        playbackState: 'idle',
        playbackTitle: '',
        playbackArtist: '',
        playbackSinger: '',
        // QueueIds the host manually deleted, tombstoned by the
        // player-history endpoint so an in-flight sync cannot
        // resurrect their history entries via the attach
        // backfill (see manualDeleteTombstones).
        deletedQueueIds: [],
        fillerSource: 'local',
        autoMusic: true,
        // v3.9.28: filler volume (0..1) the player reports in
        // its sync body; the dashboard slider reads it back.
        // Restored in v3.9.31: lost in the v3.9.29 rebase, which
        // took the branch copy of server.js and dropped the
        // main-side filler-volume lines. The seed matches the
        // player's own default (0.5 since Dec 8, 2026); a live
        // player's first sync overwrites it with its level.
        fillerVolume: 0.5,
        fillerStatus: '',
        fillerFolderName: '',
        spotifyLinked: false,
        spotifyPlaylistId: '',
        spotifyPlaylists: []
    };
}
// Seed the player's own queue module from a player state
// (the shared queue file), the same seeding withMirrorQueue
// uses for order/rotation transformations, plus the server's
// queueId counter so a server-minted id can never collide
// with one already in the file.
function seedMirrorQueue(state) {
    const kq = KaraokeQueue.createQueue({});
    let counter = parseInt(state.queueCounter, 10) || 1;
    for (const q of [...(Array.isArray(state.queue) ? state.queue : []), ...(Array.isArray(state.sung) ? state.sung : [])]) {
        const m = /^q(\d+)$/.exec(String((q && q.queueId) || ''));
        if (m) counter = Math.max(counter, parseInt(m[1], 10) + 1);
    }
    kq.restore({
        queue: (Array.isArray(state.queue) ? state.queue : []).map(q => ({ ...q })),
        nowPlaying: state.nowPlaying || null,
        pitch: typeof state.pitch === 'number' ? state.pitch : 0,
        currentRotation: state.currentRotation || 1,
        lastAddedQueueId: state.lastAddedQueueId || null,
        sung: [],
        counter
    });
    return kq;
}
function writeBackMirrorQueue(state, kq) {
    state.queue = kq.state.queue;
    state.currentRotation = kq.state.currentRotation;
    state.nowPlaying = kq.state.nowPlaying;
    state.queueCounter = kq.state.counter;
    state.lastAddedQueueId = kq.state.lastAddedQueueId;
}
// New Requests holding pen (restored Dec 6, 2026, reversing
// the v3.9.64 direct-insert redesign after live use): singer
// requests park in the venue's pendingRequests, in this same
// shared player-state file, and stay there until the host
// accepts one from the dashboard (which inserts it into the
// queue with a host-confirmed track) or rejects it. Nothing
// migrates the pen into the queue on load any more: the
// v3.9.64 first-touch migration that flushed pendingRequests
// into unattached queue rows is gone, so a waiting request
// survives untouched, with no dashboard or player open, until
// the host acts on it. The accept-request command type stays
// retired: acceptance is a server-side queue write by the
// dashboard, never a command the player applies.
function loadPlayerState(venue) {
    const saved = loadJson(playerStateFile(venue.id), null);
    if (saved && typeof saved === 'object') {
        const state = {
            ...defaultPlayerState(venue),
            ...saved,
            queue: Array.isArray(saved.queue) ? saved.queue : [],
            sung: Array.isArray(saved.sung) ? saved.sung : [],
            pendingRequests: Array.isArray(saved.pendingRequests) ? saved.pendingRequests : [],
            pendingCommands: Array.isArray(saved.pendingCommands) ? saved.pendingCommands : [],
            pendingLibraryUpserts: Array.isArray(saved.pendingLibraryUpserts) ? saved.pendingLibraryUpserts : []
        };
        return state;
    }
    return defaultPlayerState(venue);
}
// The newest player lastSeen across all venues, kept in
// memory for the auto-update status file (playerLastSeenAt). Every
// player sync / inbox poll / ack stamps state.lastSeen and saves
// through savePlayerState, so the max is tracked there; a boot
// scan below seeds it from the saved states so a server restart
// does not forget a player that synced moments earlier.
let latestPlayerSeenMs = 0;
function notePlayerSeen(state) {
    if (!state || !state.lastSeen) return;
    const t = Date.parse(state.lastSeen);
    if (!isNaN(t) && t > latestPlayerSeenMs) latestPlayerSeenMs = t;
}
function savePlayerState(state) { notePlayerSeen(state); saveJson(playerStateFile(state.venueId), state); }
try {
    if (fs.existsSync(playersRoot)) {
        for (const entry of fs.readdirSync(playersRoot, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            try {
                const raw = JSON.parse(fs.readFileSync(playerStateFile(entry.name), 'utf8'));
                if (raw) notePlayerSeen(raw);
            } catch (e) { /* one unreadable state file must not stop the scan */ }
        }
    }
} catch (e) { /* best effort: the status file just starts at "never seen" */ }
// Whether the browser player is on for a venue. The persisted
// venue.browserPlayer flag is only a cache of this answer: a
// player sync sets it, but the canonical record is the venue's
// player-state.json, which the shared-queue work made the
// single source of truth. If the flag was never set (or was
// lost) while that file exists, the read paths derive "on"
// from the file and heal the persisted flag so it sticks;
// without that, the dashboard rendered the empty local queue
// until a player happened to load and sync (Bruce's report,
// Dec 5, 2026). An explicit player-disable wins over the
// file: it records venue.browserPlayerDisabled, and only the
// next player sync clears that (the state files intentionally
// stay on disk while disabled). The file stays canonical;
// this adds no second source of truth.
function browserPlayerOn(venue, accountId) {
    if (!venue) return false;
    if (venue.browserPlayer) return true;
    if (venue.browserPlayerDisabled) return false;
    if (!fs.existsSync(playerStateFile(venue.id))) return false;
    venue.browserPlayer = true;
    if (accountId) saveHost(accountId);
    return true;
}
// PR 2 of the queue redesign: show mode + fresh heartbeat.
// Presence window matches the dashboard's long-standing
// offline window for the player panel.
const PLAYER_PRESENCE_MS = 60000;
function normalizeShowMode(v) {
    return (v === 'player' || v === 'dashboard') ? v : '';
}
function playerPresent(state, nowMs) {
    if (!state || !state.playerHeartbeatAt) return false;
    const t = Date.parse(state.playerHeartbeatAt);
    if (isNaN(t)) return false;
    const now = (typeof nowMs === 'number') ? nowMs : Date.now();
    return (now - t) <= PLAYER_PRESENCE_MS && (now - t) >= -5000;
}
function stampPlayerHeartbeat(state) {
    state.playerHeartbeatAt = new Date().toISOString();
    return state.playerHeartbeatAt;
}
function showModeView(state) {
    return {
        showMode: normalizeShowMode(state && state.showMode),
        playerHeartbeatAt: (state && state.playerHeartbeatAt) || null,
        playerPresent: playerPresent(state),
        showPromptLatched: !!(state && state.showPromptLatched)
    };
}
function loadPlayerCatalog(venue) {
    const saved = loadJson(playerCatalogFile(venue.id), null);
    if (saved && typeof saved === 'object' && Array.isArray(saved.catalog)) {
        return {
            venueId: venue.id,
            venueCode: venue.code || '',
            updatedAt: saved.updatedAt || null,
            catalogVersion: saved.catalogVersion || 0,
            catalog: saved.catalog,
            // v3.9.17: 'songbook' marked a catalog that held the
            // curated songbook. Dec 7, 2026: the songbook moved
            // into the shared songs.json store, so nothing writes
            // a 'songbook' catalog anymore; the value is read
            // only so a pre-unification file is recognized (and
            // replaced by the player's next library push).
            source: saved.source === 'songbook' ? 'songbook' : 'library',
            songbookCount: saved.songbookCount || 0
        };
    }
    return { venueId: venue.id, venueCode: venue.code || '', updatedAt: null, catalogVersion: 0, catalog: [], source: 'library', songbookCount: 0 };
}
function playerCatalogMetadata(venue) {
    // Dec 7, 2026: the songbook status describes the ONE shared
    // songbook (songs.json), not the venue's player catalog: the
    // book is company-wide now, so every venue reports the same
    // set/count/updatedAt. (The venue argument stays because the
    // callers are per-venue; a pre-unification 'songbook' catalog
    // file no longer means anything here.)
    return { songbookSet: songs.length > 0, songbookCount: songs.length, songbookUpdatedAt: songs.length > 0 ? songsUpdatedAt : null };
}
function playerBackupMetadata(venue) {
    // The effective library (base + journal), through the
    // picker search cache: a journaled edit moves the saved
    // count and timestamp without the base file being touched.
    const cached = cachedLibraryBackup(venue);
    return cached
        ? { backupUpdatedAt: cached.updatedAt || null, backupCount: cached.library.length }
        : { backupUpdatedAt: null, backupCount: 0 };
}
function savePlayerCatalog(venue, catalogVersion, catalog, source, songbookCount) {
    saveJson(playerCatalogFile(venue.id), {
        venueId: venue.id,
        venueCode: venue.code || '',
        updatedAt: new Date().toISOString(),
        catalogVersion,
        catalog,
        source: source === 'songbook' ? 'songbook' : 'library',
        songbookCount: songbookCount || 0
    });
}
// Bound + clean what a library backup may store. Backup
// records are library metadata only (no file contents, no live
// handles); the _hay search text is derived on restore, so it
// is dropped here. Same field caps as the catalog cleaner.
// v3.9.17: NO record cap. The dashboard track picker searches
// the server backup, and the full library is 373k tracks, so
// capping at 200k would leave a third of the library
// unsearchable. durationMs is the XML duration_ms (ms, -1 when
// unknown); the picker shows it as the Time column when known.
//
// Dec 5, 2026 (one server library file): this file
// (players/<venueId>/library-backup.json) is the ONE library
// both track pickers read: the dashboard picker has searched
// it since v3.9.17, and the player's change-track picker
// queries the same library-search endpoint now instead of the
// player's local IndexedDB copy (Bruce: two independent
// databases do not make sense; a track changed on one side
// must show that change when picked on the other). For the
// file to serve as the canonical library it must carry every
// field the player writes onto a record, so the cleaner now
// also preserves the corrupted-zip mark (the library-search
// row has read t.corrupted since v3.9.57, but the cleaner
// dropped it, so a full backup upload silently erased the
// mark from the server file), the detected/manual BPM, the
// per-track sync offset, the per-track volume trim, the
// analysis stamps, and the stored audio end. The
// per-track upsert endpoint (player-backup-track) cleans
// through the same single-record function.
function cleanLibraryBackupRecord(t) {
    t = (t && typeof t === 'object') ? t : {};
    const out = {
        id: String(t.id ?? '').slice(0, 100),
        lyrxId: (t.lyrxId === undefined || t.lyrxId === null) ? '' : String(t.lyrxId).slice(0, 100),
        artist: String(t.artist || '').slice(0, 200),
        title: String(t.title || '').slice(0, 200),
        genre: (t.genre === undefined || t.genre === null) ? '' : String(t.genre).slice(0, 100),
        notes: (t.notes === undefined || t.notes === null) ? '' : String(t.notes).slice(0, 500),
        kind: String(t.kind || '').slice(0, 40),
        origin: String(t.origin || '').slice(0, 40),
        lyrxAlbum: (t.lyrxAlbum === undefined || t.lyrxAlbum === null) ? '' : String(t.lyrxAlbum).slice(0, 200),
        lyrxTrack: (t.lyrxTrack === undefined || t.lyrxTrack === null) ? '' : String(t.lyrxTrack).slice(0, 20),
        lyrxPath: (t.lyrxPath === undefined || t.lyrxPath === null) ? '' : String(t.lyrxPath).slice(0, 500),
        lyrxPitchKey: (t.lyrxPitchKey === undefined || t.lyrxPitchKey === null) ? '' : String(t.lyrxPitchKey).slice(0, 20),
        durationMs: (t.durationMs === undefined || t.durationMs === null) ? -1 : (isNaN(parseInt(t.durationMs)) ? -1 : parseInt(t.durationMs)),
        explicit: !!t.explicit,
        ostatus: (t.ostatus === undefined || t.ostatus === null) ? '' : String(t.ostatus).slice(0, 20),
        mediatype: (t.mediatype === undefined || t.mediatype === null) ? '' : String(t.mediatype).slice(0, 20),
        missing: !!t.missing,
        pathResolved: (t.pathResolved === undefined || t.pathResolved === null) ? '' : String(t.pathResolved).slice(0, 40),
        edited: !!t.edited,
        _rel: Array.isArray(t._rel) ? t._rel.slice(0, 20).map(s => String(s).slice(0, 200)) : null,
        // The playback fields (Dec 7, 2026): source says whether
        // the track plays from a zip or a loose file, and
        // audioPath/graphicsPath (loose pairs) and
        // audioEntry/graphicsEntry (zips) say which files. This
        // cleaner used to drop them all while keeping _rel and
        // kind, so every record that round-tripped through this
        // file (an upsert adoption, a backup restore) came back
        // unable to find its own .cdg: the player looked the
        // missing graphicsPath up, found nothing, and reported
        // "The .cdg file next to the mp3 is missing" for a file
        // that was there. The player now also derives the
        // sibling from the mp3 as a fallback, but the canonical
        // file must not degrade the records it stores.
        source: (t.source === undefined || t.source === null) ? '' : String(t.source).slice(0, 40),
        dir: (t.dir === undefined || t.dir === null) ? '' : String(t.dir).slice(0, 500),
        path: (t.path === undefined || t.path === null) ? '' : String(t.path).slice(0, 300),
        audioPath: (t.audioPath === undefined || t.audioPath === null) ? '' : String(t.audioPath).slice(0, 300),
        graphicsPath: (t.graphicsPath === undefined || t.graphicsPath === null) ? '' : String(t.graphicsPath).slice(0, 300),
        audioEntry: (t.audioEntry === undefined || t.audioEntry === null) ? '' : String(t.audioEntry).slice(0, 300),
        graphicsEntry: (t.graphicsEntry === undefined || t.graphicsEntry === null) ? '' : String(t.graphicsEntry).slice(0, 300),
        zipUnverified: !!t.zipUnverified
    };
    // Round two (Dec 7, 2026): re-derive the playback routing
    // from the record's own file name, the same rule the
    // player applies on its side (healTrackSource). Records
    // this cleaner degraded before it preserved the playback
    // fields — `source` above all — are still what the live
    // file holds, and a zip record that lost its source routes
    // as a loose pair in the player, so it can never play and
    // its corrupt-mark recheck never reaches the zip reader.
    // A .zip file name is a zip track (never a loose pair, so
    // the extension also corrects a wrong stored source); an
    // audio file name with no stored source is a loose/audio
    // file. Deriving it here means the stored file stops
    // carrying the degraded shape from each record's next
    // write onward.
    if (out.kind === 'cdg') {
        const routeName = out.path
            || (Array.isArray(out._rel) && out._rel.length ? String(out._rel[out._rel.length - 1] || '') : '')
            || (String(out.lyrxPath || '').split('/').filter(Boolean).pop() || '');
        const dotAt = routeName.lastIndexOf('.');
        const routeExt = dotAt >= 0 ? routeName.slice(dotAt).toLowerCase() : '';
        if (routeExt === '.zip') out.source = 'zip';
        else if (!out.source && ['.mp3', '.m4a', '.wav', '.flac', '.ogg'].includes(routeExt)) out.source = 'file';
    }
    // The corrupted-zip mark (v3.9.57): an object with when it
    // was marked and why; anything else is not a mark.
    if (t.corrupted && typeof t.corrupted === 'object') {
        out.corrupted = {
            at: String(t.corrupted.at || '').slice(0, 40),
            reason: String(t.corrupted.reason || '').slice(0, 200)
        };
        // The unsupported-compression verdict: the zip may be
        // valid but the player's reader cannot inflate its
        // compression method (e.g. Deflate64), so the pickers
        // must not call the file corrupt. Carried only when it
        // is that verdict; an absent kind means corrupt.
        if (t.corrupted.kind === 'unsupported-compression') out.corrupted.kind = 'unsupported-compression';
        // The last Recheck attempt (the player's Recheck
        // refreshes the reason and stamps when it ran); without
        // this the server file would drop the stamp on every
        // upsert and full upload.
        if (t.corrupted.lastCheckedAt) out.corrupted.lastCheckedAt = String(t.corrupted.lastCheckedAt).slice(0, 40);
    }
    // Detected / manual BPM (the player's sanitiseTrack shape:
    // a finite value above zero, two decimals; bpmManual marks
    // a host-typed value detection must never replace).
    const bpmVal = Number(t.bpm);
    if (isFinite(bpmVal) && bpmVal > 0) {
        out.bpm = Math.round(bpmVal * 100) / 100;
        out.bpmManual = !!t.bpmManual;
    }
    // A host-typed key (keyManual, the key's mirror of
    // bpmManual): the mark must survive the server file, or a
    // player that restores its library from this file loses
    // the one fact that makes the re-import merge protect
    // the typed key against the XML pitch_key.
    if (t.keyManual) out.keyManual = true;
    // The key's mode (keyMode: 'major' | 'minor'), riding
    // alongside the tonic exactly as the player's
    // sanitiseTrack carries it: the tonic number alone cannot
    // say major from minor, so without this the server file
    // (and every journal upsert cleaned through here) would
    // drop the mode on every write and a restored library
    // would show a minor key as its major again. Like the
    // player's rule, the mode only rides a record that
    // actually carries a key.
    const pitchKeyVal = Number(out.lyrxPitchKey);
    if ((t.keyMode === 'minor' || t.keyMode === 'major') &&
        isFinite(pitchKeyVal) && pitchKeyVal >= 1 && pitchKeyVal <= 12) {
        out.keyMode = t.keyMode;
    }
    // The stored audio end (the player's sanitiseTrack shape:
    // integer milliseconds, like durationMs; audioEndManual
    // marks a host-typed value the detector must never
    // replace). Without this the server file would drop the
    // persisted end on every upsert and full upload, and a
    // much-used song would be re-detected on every load.
    const audioEndVal = Number(t.audioEndMs);
    if (isFinite(audioEndVal) && audioEndVal > 0) {
        out.audioEndMs = Math.round(audioEndVal);
        out.audioEndManual = !!t.audioEndManual;
    }
    // The stored audio start (the player's head detection,
    // the mirror field): integer milliseconds like
    // audioEndMs, except ZERO is a real value (the music
    // starts with the file), so the keep test is >= 0.
    // Without this the server file would drop the persisted
    // start on every upsert and full upload, and a much-used
    // song would be re-detected on every load.
    const audioStartVal = Number(t.audioStartMs);
    if (isFinite(audioStartVal) && audioStartVal >= 0) {
        out.audioStartMs = Math.round(audioStartVal);
    }
    // Per-track sync offset, clamped to the slider range the
    // player's lib/sync.js enforces (-3000..+3000 ms).
    const syncVal = Number(t.syncOffsetMs);
    out.syncOffsetMs = isFinite(syncVal) ? Math.max(-3000, Math.min(3000, Math.round(syncVal))) : 0;
    // Per-track volume trim (the player's sanitiseTrack shape:
    // a gain multiplier 0..2, two decimals, with unity carried
    // as the field's absence). Without this the server file
    // would drop the host's saved trim on every upsert and
    // full upload, and a trimmed track would revert to its
    // recorded level whenever the player restored from this
    // file.
    const trackVolVal = Number(t.trackVolume);
    if (isFinite(trackVolVal)) {
        const trackVolRounded = Math.round(Math.max(0, Math.min(2, trackVolVal)) * 100) / 100;
        if (trackVolRounded !== 1) out.trackVolume = trackVolRounded;
    }
    // Analysis stamps (lib/analysis.js): the pass has run, and
    // which detector version ran it.
    if (t.autoAnalysed) out.autoAnalysed = true;
    const analysisVer = Number(t.analysisVersion);
    if (isFinite(analysisVer) && analysisVer > 0) out.analysisVersion = Math.floor(analysisVer);
    // Custom title card (Karaoke Creator): the host's own text
    // for the singer display's song-title line, set in the
    // Creator studio when the track was built. A plain string
    // on the record, like the album; without this the server
    // file would drop it on every upsert and the player would
    // lose the card whenever it restored from this file.
    if (t.titleCard) out.titleCard = String(t.titleCard).slice(0, 200);
    // Library convergence provenance (Ken v3.9.67 P1 #2): the
    // stamp the per-track upsert endpoint puts on a record it
    // publishes server-side. A full player snapshot that does
    // not carry a stamped record must preserve it (the player
    // snapshot is stale for that record, not a deletion), so
    // the stamp has to survive this cleaner in both directions:
    // in the server file, and in a snapshot from a player that
    // adopted the record and carries the stamp back.
    if (t.serverUpsertedAt) out.serverUpsertedAt = String(t.serverUpsertedAt).slice(0, 40);
    return out;
}
// Queue one server-upserted record for delivery to the linked
// player through the inbox poll (see pendingLibraryUpserts in
// defaultPlayerState). One entry per track id: a repeat upsert
// replaces the queued copy, so the player always adopts the
// newest published version.
function queueLibraryUpsert(venue, record) {
    queueLibraryUpserts(venue, [record]);
}
// Batch form: a delta sync can publish many records at once,
// and the player state file must be loaded and saved once for
// the whole batch, not once per record.
function queueLibraryUpserts(venue, records) {
    if (!Array.isArray(records) || !records.length) return;
    const state = loadPlayerState(venue);
    const list = Array.isArray(state.pendingLibraryUpserts) ? state.pendingLibraryUpserts : [];
    for (const record of records) {
        if (!record) continue;
        const at = list.findIndex(r => r && String(r.id || '') === String(record.id || ''));
        if (at >= 0) list[at] = record; else list.push(record);
    }
    state.pendingLibraryUpserts = list;
    savePlayerState(state);
}
function cleanLibraryBackup(list) {
    if (!Array.isArray(list)) return [];
    return list.map(cleanLibraryBackupRecord);
}

// Chunked upload for the big player payloads (mirrored catalog,
// library backup). The global JSON body cap is 2 MB, so the
// browser player sends at most 5000 records per chunk, and cuts
// a chunk early when its JSON approaches ~1.5 MB (v3.9.11: real
// library rows are bigger than the design assumed, so a full
// 5000-record chunk can exceed 2 MB and the server rejects it
// with a 413). Smaller chunks mean more of them: a full 373k
// library can need several hundred, so the chunk cap is 1000.
// Chunk indexes are capped so a bad client cannot create an
// unbounded number of chunk files.
const UPLOAD_CHUNK_RECORDS = 5000;
const UPLOAD_MAX_CHUNKS = 1000;
function uploadDir(venueId, kind, version) {
    return path.join(playersRoot, String(venueId), `.upload-${kind}-${version}`);
}
function loadPlayerBackup(venue) {
    const saved = loadJson(playerBackupFile(venue.id), null);
    if (saved && typeof saved === 'object' && Array.isArray(saved.library)) return saved;
    return null;
}

// === Library backup journal (delta sync) =====================
// The base backup file above is the whole library (373k
// records, ~262 MB). Rewriting it costs a full parse, a full
// stringify and a full write, and doing that for EVERY change
// is what OOM-killed the live server mid-show on Dec 7, 2026
// (3.3 GB peak in this unit): a full snapshot push holds
// several whole-library copies at once, and the per-track
// endpoints (player-backup-track, player-backup-duration)
// used to load and re-save the entire file for one record.
// Routine changes now land in a small per-venue journal next
// to the base file instead:
//   upserts:   { "<id>": <cleaned record> }  full records,
//              cleaned + provenance-stamped exactly like
//              player-backup-track publishes them;
//   durations: { "<id>": <ms> }              duration fills
//              (applied only while the effective record's
//              duration is still unknown, the duration
//              endpoint's standing rule);
//   deletes:   [ "<id>", ... ]               tombstones.
// The effective library is base + journal, applied by
// applyPlayerJournal: deletes remove, upserts replace in
// place (library order is search order) or append in journal
// order, duration fills land last on records still missing a
// duration. Every read that must see the current library (the
// restore GET, the picker search cache, the full-snapshot
// convergence merge) goes through the effective view; the
// per-record write paths touch ONLY the journal. When the
// journal grows past LIBRARY_JOURNAL_MAX_ENTRIES it is folded
// back into the base file (compaction), triggered after a
// write response completes or at server start, never inside a
// show-critical request. A full snapshot push supersedes the
// journal and clears it.
function playerJournalFile(venueId) { return path.join(playersRoot, String(venueId), 'library-journal.json'); }
const LIBRARY_JOURNAL_MAX_ENTRIES = 2000;
function emptyPlayerJournal(venue) {
    return {
        venueId: venue.id,
        venueCode: venue.code || '',
        updatedAt: null,
        upserts: {},
        durations: {},
        deletes: []
    };
}
function loadPlayerJournal(venue) {
    const saved = loadJson(playerJournalFile(venue.id), null);
    const journal = emptyPlayerJournal(venue);
    if (!saved || typeof saved !== 'object') return journal;
    if (saved.updatedAt) journal.updatedAt = String(saved.updatedAt);
    if (saved.upserts && typeof saved.upserts === 'object' && !Array.isArray(saved.upserts)) journal.upserts = saved.upserts;
    if (saved.durations && typeof saved.durations === 'object' && !Array.isArray(saved.durations)) {
        for (const id of Object.keys(saved.durations)) {
            const ms = parseInt(saved.durations[id], 10);
            if (!isNaN(ms) && ms > 0) journal.durations[id] = ms;
        }
    }
    if (Array.isArray(saved.deletes)) {
        journal.deletes = [...new Set(saved.deletes.map(id => String(id || '')).filter(Boolean))];
    }
    return journal;
}
function savePlayerJournal(venue, journal) {
    journal.updatedAt = new Date().toISOString();
    saveJson(playerJournalFile(venue.id), journal);
}
function playerJournalEntryCount(journal) {
    if (!journal) return 0;
    return Object.keys(journal.upserts || {}).length +
        Object.keys(journal.durations || {}).length +
        (Array.isArray(journal.deletes) ? journal.deletes.length : 0);
}
// One record published into the journal: it replaces any
// pending tombstone for its id (a re-added track is back).
function journalUpsertRecord(journal, record) {
    const id = String(record.id || '');
    if (!id) return;
    journal.upserts[id] = record;
    const at = journal.deletes.indexOf(id);
    if (at >= 0) journal.deletes.splice(at, 1);
}
// One tombstone: the record and any pending duration fill for
// it leave the journal's upserts, and the id is remembered so
// the merge (and compaction) drops it from the base.
function journalDeleteRecord(journal, id) {
    id = String(id || '');
    if (!id) return;
    delete journal.upserts[id];
    delete journal.durations[id];
    if (!journal.deletes.includes(id)) journal.deletes.push(id);
}
// One duration fill: when a full upsert for the track is
// already journaled, the fill lands on that record (the
// caller has verified the effective duration is unknown);
// otherwise it waits in durations, where the merge applies it
// only while the record's duration is still unknown, so a
// later full record carrying a known duration always wins.
function journalFillDuration(journal, id, durationMs) {
    id = String(id || '');
    if (!id) return;
    const up = journal.upserts[id];
    if (up) { up.durationMs = durationMs; return; }
    journal.durations[id] = durationMs;
}
// The effective library: a base library array with the
// journal applied. Base records are never mutated (a duration
// fill copies the record it lands on), so a caller may pass a
// cached base array and reuse it for the next journal state.
function applyPlayerJournal(library, journal) {
    const lib = Array.isArray(library) ? library : [];
    if (!playerJournalEntryCount(journal)) return lib.slice();
    const deleted = new Set((journal.deletes || []).map(id => String(id || '')));
    const upserts = journal.upserts || {};
    const durations = journal.durations || {};
    const indexById = new Map();
    const out = [];
    for (const rec of lib) {
        const id = String((rec && rec.id) || '');
        if (id && deleted.has(id)) continue;
        if (id && !indexById.has(id)) indexById.set(id, out.length);
        out.push(rec);
    }
    for (const id of Object.keys(upserts)) {
        const rec = upserts[id];
        if (!rec) continue;
        if (indexById.has(id)) out[indexById.get(id)] = rec;
        else { indexById.set(id, out.length); out.push(rec); }
    }
    for (const id of Object.keys(durations)) {
        if (!indexById.has(id)) continue;
        const at = indexById.get(id);
        const rec = out[at];
        const known = parseInt(rec && rec.durationMs, 10);
        if (isNaN(known) || known <= 0) {
            out[at] = Object.assign({}, rec, { durationMs: durations[id] });
        }
    }
    return out;
}
// The stored library as every reader must see it: the base
// file with the journal applied, same shape as the base file.
function loadEffectivePlayerBackup(venue) {
    const base = loadPlayerBackup(venue);
    if (!base) return null;
    const journal = loadPlayerJournal(venue);
    if (!playerJournalEntryCount(journal)) return base;
    const library = applyPlayerJournal(base.library, journal);
    return {
        venueId: base.venueId,
        venueCode: base.venueCode,
        updatedAt: (journal.updatedAt && String(journal.updatedAt) > String(base.updatedAt || '')) ? journal.updatedAt : base.updatedAt,
        libraryVersion: base.libraryVersion,
        count: library.length,
        library
    };
}
// Fold the journal into the base file and start the journal
// over empty. All file work here is synchronous, like every
// other handler in this file, so a compaction can never
// interleave with a delta write halfway through either one.
function compactPlayerJournal(venue) {
    const journal = loadPlayerJournal(venue);
    if (!playerJournalEntryCount(journal)) return false;
    const base = loadPlayerBackup(venue);
    if (!base) return false;
    base.library = applyPlayerJournal(base.library, journal);
    base.count = base.library.length;
    base.updatedAt = new Date().toISOString();
    saveJson(playerBackupFile(venue.id), base);
    try { fs.rmSync(playerJournalFile(venue.id), { force: true }); } catch (e) {}
    return true;
}
// Compaction is maintenance, not show work: it is scheduled
// after a write response has completed (and once at server
// start), and only runs when the journal is over the cap.
function schedulePlayerJournalCompaction(venue) {
    setImmediate(() => {
        try {
            if (playerJournalEntryCount(loadPlayerJournal(venue)) > LIBRARY_JOURNAL_MAX_ENTRIES) {
                compactPlayerJournal(venue);
            }
        } catch (e) {
            console.error('Library journal compaction failed for venue ' + venue.id + ':', e.message);
        }
    });
}
// Bound + clean what a player sync may store. Queue and catalog
// entries are metadata only; anything else in the payload is
// dropped, so a sync can never smuggle a file or an unbounded
// string onto the server.
function cleanPlayerQueue(list) {
    if (!Array.isArray(list)) return [];
    return list.slice(0, 500).map(q => ({
        queueId: String(q.queueId ?? '').slice(0, 100),
        trackId: (q.trackId === undefined || q.trackId === null) ? null : String(q.trackId).slice(0, 100),
        artist: String(q.artist || '').slice(0, 200),
        title: String(q.title || '').slice(0, 200),
        singer: String(q.singer || '').slice(0, 60),
        // Attach-based history: the singer's initials ride the
        // queue item exactly as entered (on the request or by the
        // host); the server never derives them from the name.
        initials: String(q.initials || '').slice(0, 20),
        kind: String(q.kind || '').slice(0, 40),
        rotation: Math.max(1, parseInt(q.rotation) || 1),
        paused: !!q.paused,
        // Direct-insert rows (PR 1 of the queue redesign) carry
        // the singer count, the internal note (a migrated
        // pending entry's failure reason), and the directInsert
        // flag (a player sync that does not carry the row yet
        // must not drop it; see the player-sync handler). A
        // sync that DOES carry the row is the player having
        // adopted it, so the flag clears there.
        singers: Math.max(1, Math.min(4, parseInt(q.singers, 10) || 1)),
        ...(q.note ? { note: String(q.note).slice(0, 200) } : {}),
        ...(q.attachError ? { attachError: String(q.attachError).slice(0, 600) } : {}),
        ...(q.directInsert ? { directInsert: true } : {}),
        ...(q.addedAt ? { addedAt: String(q.addedAt).slice(0, 100) } : {}),
        // v3.9.17: the per-song pitch, so the dashboard mirror
        // shows it (the player sets it when a request is added).
        pitch: (q.pitch === undefined || q.pitch === null) ? 0 : (isNaN(parseInt(q.pitch, 10)) ? 0 : Math.max(-5, Math.min(5, parseInt(q.pitch, 10))))
    }));
}
function cleanPlayerSung(list) {
    if (!Array.isArray(list)) return [];
    return list.slice(0, 500).map(x => {
        if (typeof x === 'string' || typeof x === 'number') return String(x).slice(0, 100);
        if (x && typeof x === 'object') {
            // v3.9.11: the file the song was sung from (filePath)
            // and the singer's pitch travel with the sung entry,
            // so the sync can record them into singer history.
            const pitchNum = (typeof x.pitch === 'number' && !isNaN(x.pitch)) ? x.pitch : parseInt(x.pitch, 10);
            return {
                queueId: String(x.queueId ?? '').slice(0, 100),
                trackId: (x.trackId === undefined || x.trackId === null) ? null : String(x.trackId).slice(0, 100),
                artist: String(x.artist || '').slice(0, 200),
                title: String(x.title || '').slice(0, 200),
                singer: String(x.singer || '').slice(0, 60),
                // The sung entry carries the queue item's initials
                // as entered, so the Sung Tonight merge does not
                // derive them from the name either.
                initials: String(x.initials || '').slice(0, 20),
                filePath: (x.filePath === undefined || x.filePath === null) ? '' : String(x.filePath).slice(0, 500),
                pitch: !isNaN(pitchNum) ? Math.max(-5, Math.min(5, pitchNum)) : null,
                // v3.9.38: the time the player marked it sung,
                // so the dashboard's Sung Tonight list can show
                // it (and the merge in /api/sung below can sort
                // it). Without this the stored entry had no time.
                sungAt: (x.sungAt === undefined || x.sungAt === null) ? null : String(x.sungAt).slice(0, 100)
            };
        }
        return null;
    }).filter(x => x !== null);
}
function cleanPlayerCatalog(list) {
    if (!Array.isArray(list)) return [];
    // v3.9.22: no cap. The old 200,000 slice truncated the
    // library catalog (373,368 tracks) so singers saw exactly
    // 200,000 even when the full library was the catalog, and it
    // hid the real count. The backup was uncapped in v3.9.17;
    // the catalog matches it now. A songbook (96k) is unaffected.
    return list.map(c => ({
        trackId: String(c.trackId ?? '').slice(0, 100),
        artist: String(c.artist || '').slice(0, 200),
        title: String(c.title || '').slice(0, 200),
        key: (c.key === undefined || c.key === null) ? '' : String(c.key).slice(0, 20),
        genre: (c.genre === undefined || c.genre === null) ? '' : String(c.genre).slice(0, 100)
    }));
}

// The browser player pushes its state (admin token, own venue
// only). The first sync for a venue turns the browser player on
// for it (venue.browserPlayer = true): that is what routes singer
// requests to the player's pending list and lets the dashboard
// queue commands for it. A stale Node-player token hash, if the
// venue still carries one, is deleted here: the token flow is
// gone in v3.9. The catalog is NOT sent here any more (it is too
// big for one body); it goes through player-catalog below.
app.post('/api/admin/venues/:id/player-sync', requireAdmin, (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    const { venue } = found;
    const body = req.body || {};
    const state = loadPlayerState(venue);
    const now = new Date().toISOString();
    state.venueCode = venue.code || '';
    // Reconcile against dashboard edits the player has not
    // acked yet (see the player-command handler): every
    // dashboard queue mutation is already applied to the
    // mirror, so a sync built from a queue that predates the
    // edit (an in-flight sync that crossed the dashboard's
    // command POST, or a restored session queue) must not
    // write the pre-edit state back. The pending command is
    // the reconciliation record: the player's poll applies the
    // inbox before it syncs and acks what it applied, so by
    // the time a command leaves this list the player's own
    // queue agrees with the mirror, and every guard below is
    // a no-op for it. The guards, per command class:
    //   - remove / mark-sung: the item cannot re-enter the
    //     queue (and a dashboard-written sung entry survives,
    //     see the sung block below).
    //   - edit / change-file / pause (per-item field edits):
    //     the fields those commands set keep the mirror's
    //     values for the targeted item.
    //   - move / move-to / boundary moves / rotation-next /
    //     rotation-add (order and rotation structure): the
    //     mirror's order and per-item rotations stand for the
    //     items both sides carry; items only the sync carries
    //     (the player added them itself) keep their incoming
    //     order and rotation after them.
    //   - rotation-next / queue-clear: the mirror's
    //     currentRotation stands (see the rotation write
    //     below). A clear deliberately gets NO queue guard:
    //     filtering the whole queue on its account was too
    //     broad (see the command handler's note); it converges
    //     through boot adoption instead.
    // Membership otherwise stays the sync's own: an item the
    // player removed locally while a dashboard move was
    // pending still leaves, because the order guard only
    // reorders what the sync carries.
    const mirrorQueue = Array.isArray(state.queue) ? state.queue : [];
    const pendingRemoveIds = new Set();
    const pendingSungIds = new Set();
    const pendingFieldIds = new Set();
    let pendingOrder = false;
    let pendingRotation = false;
    for (const c of (Array.isArray(state.pendingCommands) ? state.pendingCommands : [])) {
        if (!c) continue;
        if (c.type === 'queue-remove' && c.queueId) pendingRemoveIds.add(String(c.queueId));
        else if (c.type === 'queue-mark-sung' && c.queueId) pendingSungIds.add(String(c.queueId));
        else if ((c.type === 'queue-edit' || c.type === 'queue-change-file' || c.type === 'pause-singer') && c.queueId) pendingFieldIds.add(String(c.queueId));
        else if (c.type === 'queue-move' || c.type === 'queue-move-to' ||
            c.type === 'queue-move-boundary' || c.type === 'queue-move-boundary-to' ||
            c.type === 'rotation-next' || c.type === 'rotation-add') pendingOrder = true;
        if (c.type === 'rotation-next' || c.type === 'queue-clear') pendingRotation = true;
    }
    state.queue = cleanPlayerQueue(body.queue);
    if (pendingRemoveIds.size || pendingSungIds.size) {
        state.queue = state.queue.filter(q => !pendingRemoveIds.has(String(q.queueId)) && !pendingSungIds.has(String(q.queueId)));
    }
    // Direct-insert rows (PR 1 of the queue redesign): the
    // server writes host-confirmed songs straight into this
    // file (dashboard adds, and New Requests accepts since the
    // holding pen was restored), and a live player whose queue
    // does not carry such a row yet has simply not adopted it
    // (adoption is the player PR's side); its sync must not
    // erase the row before then.
    // Once a sync DOES carry the row, the player owns it and
    // the flag clears (cleanPlayerQueue only keeps the flag
    // when the incoming row carries it, and the player's own
    // rows never do). A row the dashboard removed or marked
    // sung is already filtered out above / out of the mirror,
    // so this only preserves rows nothing has acted on.
    {
        const incomingIds = new Set(state.queue.map(q => String(q.queueId)));
        // A row the sync itself reports as sung has left the
        // queue for real; it is not an unadopted row.
        const sungIds = new Set((Array.isArray(body.sung) ? body.sung : [])
            .map(x => (x && typeof x === 'object') ? String(x.queueId) : ''));
        for (const m of mirrorQueue) {
            if (m && m.directInsert && m.queueId && !incomingIds.has(String(m.queueId)) && !sungIds.has(String(m.queueId))) {
                state.queue.push({ ...m });
                incomingIds.add(String(m.queueId));
            }
        }
        state.queue.sort((a, b) => (a.rotation || 1) - (b.rotation || 1));
    }
    if (pendingFieldIds.size) {
        // The union of fields the three field-edit commands
        // set (singer/artist/title/pitch, trackId/kind,
        // paused) keeps the mirror's values, which are the
        // command-time results. Fields no pending command
        // touches (initials, rotation) ride in with the sync.
        const mirrorById = new Map(mirrorQueue.map(q => [String(q.queueId), q]));
        for (const q of state.queue) {
            if (!pendingFieldIds.has(String(q.queueId))) continue;
            const m = mirrorById.get(String(q.queueId));
            if (!m) continue;
            q.singer = m.singer;
            q.artist = m.artist;
            q.title = m.title;
            q.pitch = m.pitch;
            q.trackId = m.trackId;
            q.kind = m.kind;
            q.paused = m.paused;
        }
    }
    if (pendingOrder) {
        const byId = new Map(state.queue.map(q => [String(q.queueId), q]));
        const ordered = [];
        const placed = new Set();
        for (const m of mirrorQueue) {
            const q = byId.get(String(m.queueId));
            if (q) {
                q.rotation = m.rotation;
                ordered.push(q);
                placed.add(String(q.queueId));
            }
        }
        for (const q of state.queue) {
            if (!placed.has(String(q.queueId))) ordered.push(q);
        }
        state.queue = ordered;
    }
    // Attach backfill (the missing-entry case Bruce hit on
    // Dec 5, 2026: Will's song finished and never appeared in
    // his history, while Jordan's did). The attach event is a
    // single fire-and-forget POST from the player; if it never
    // fired (the item was queued before the attach-based build
    // shipped and came back through the player's session
    // restore, which emits no history events) or never landed
    // (the POST raced a server restart for an update and the
    // player swallows the failure), the entry was lost for
    // good: the item then leaves the queue as an organic clear,
    // which by design sends nothing. The queue in every sync IS
    // the set of items with a track attached, so an item still
    // in the queue with a trackId and no history entry is
    // provably a lost attach, and the upsert key (venueId +
    // queueId) makes backfilling it idempotent. Only items
    // still IN the queue are backfilled: the sung list below
    // still records nothing, and a queueId the host manually
    // deleted is tombstoned (see manualDeleteTombstones) so a
    // sync already in flight at delete time cannot resurrect
    // its entry. The "already has an entry" test is scoped to
    // the item's singer as well as its queueId: queueIds are
    // reused, and an entry another singer holds under the same
    // id is not this item's entry (recordAttachedHistory
    // detaches it and creates this item's own when the backfill
    // lands).
    {
        const tombstones = manualDeleteTombstones(state);
        state.deletedQueueIds = tombstones;
        const tombstoned = new Set(tombstones.map(d => String(d.queueId)));
        for (const q of state.queue) {
            if (!q.queueId || !q.trackId || tombstoned.has(q.queueId)) continue;
            const exists = found.h.history.some(e => e && e.queueId === q.queueId && String(e.venueId) === String(venue.id) && singerKey(e.name, e.initials) === singerKey(q.singer, q.initials));
            if (exists) continue;
            recordAttachedHistory(found.h, {
                queueId: q.queueId,
                name: q.singer,
                initials: q.initials,
                artist: q.artist,
                title: q.title,
                pitch: q.pitch > 0 ? '+' + q.pitch : String(q.pitch || 0),
                singers: 1,
                trackId: q.trackId,
                filePath: null
            }, venue);
        }
    }
    state.nowPlaying = (body.nowPlaying === null || body.nowPlaying === undefined) ? null : String(body.nowPlaying).slice(0, 100);
    const pitch = parseInt(body.pitch);
    if (!isNaN(pitch)) state.pitch = Math.max(-5, Math.min(5, pitch));
    const rot = parseInt(body.currentRotation);
    // While a rotation-next (which advanced it) or a
    // queue-clear (which reset it to 1) is still un-acked, the
    // mirror's currentRotation is the dashboard's result and a
    // stale sync must not write the pre-edit value back; once
    // the player acks, its own value includes the command and
    // flows again (see the reconciliation note above).
    if (!isNaN(rot) && !pendingRotation) state.currentRotation = Math.max(1, rot);
    // The player's sung list is stored for the dashboard's Sung
    // Tonight list only. The sung list records no singer
    // history: history is attach-based (the player-history
    // endpoint, plus the backfill above for items still in the
    // queue), written when a track is attached to a queue item,
    // so a state diff here could not tell a manual queue delete
    // from an organic clear anyway, and its queueId diff skipped a
    // fresh session's q1..qn as already recorded.
    if (Array.isArray(body.sung)) {
        const storedSung = state.sung;
        state.sung = cleanPlayerSung(body.sung);
        if (pendingSungIds.size) {
            // Same reconciliation for the sung list: the
            // dashboard marked an item sung offline and the
            // shared file's sung entry (written at command
            // time) must survive a stale sync whose own sung
            // list does not carry the item yet. Once the
            // player's list catches up, the entry rides in
            // with it and this keep is a no-op.
            const incomingIds = new Set(state.sung.map(x => (x && typeof x === 'object') ? String(x.queueId) : ''));
            for (const kept of storedSung) {
                if (kept && typeof kept === 'object' && kept.queueId && pendingSungIds.has(String(kept.queueId)) && !incomingIds.has(String(kept.queueId))) {
                    state.sung.push(kept);
                }
            }
        }
        // An UNATTACHED row that the player marked sung (PR 1
        // of the queue redesign): it was in the mirror queue
        // with no track, it rides in on this sung list, and it
        // has no attach entry (nothing was ever attached), so
        // the sing is recorded now with no track rather than
        // dropped. A sung entry for an item that was never in
        // the mirror queue records nothing (the attach-based
        // rule stands), and an item that had a track keeps its
        // attach entry untouched, exactly as before.
        for (const s of state.sung) {
            if (!s || typeof s !== 'object' || !s.queueId) continue;
            const prev = mirrorQueue.find(q => String(q.queueId) === String(s.queueId));
            if (!prev || prev.trackId) continue;
            const exists = found.h.history.some(e => e && e.queueId === String(s.queueId) && String(e.venueId) === String(venue.id) && singerKey(e.name, e.initials) === singerKey(prev.singer, prev.initials));
            if (exists) continue;
            recordAttachedHistory(found.h, {
                queueId: prev.queueId,
                name: prev.singer,
                initials: prev.initials,
                artist: prev.artist,
                title: prev.title,
                pitch: prev.pitch > 0 ? '+' + prev.pitch : String(prev.pitch || 0),
                singers: prev.singers || 1,
                trackId: null,
                filePath: null
            }, venue);
        }
    }
    if (typeof body.fillerOn === 'boolean') state.fillerOn = body.fillerOn;
    // An older player build does not report fillerPlaying;
    // fall back to the mode it does report, so its dashboard
    // button behaves as it always has.
    if (typeof body.fillerPlaying === 'boolean') state.fillerPlaying = body.fillerPlaying;
    else if (typeof body.fillerOn === 'boolean') state.fillerPlaying = body.fillerOn;
    // The stage truth (Dec 7, 2026): validated against the
    // known states; an absent field (an older player build)
    // leaves the stored value alone, and the dashboard falls
    // back to the queue pointer for those builds.
    if (['playing', 'paused', 'filler', 'idle'].includes(body.playbackState)) state.playbackState = body.playbackState;
    if (typeof body.playbackTitle === 'string') state.playbackTitle = body.playbackTitle.slice(0, 200);
    if (typeof body.playbackArtist === 'string') state.playbackArtist = body.playbackArtist.slice(0, 200);
    if (typeof body.playbackSinger === 'string') state.playbackSinger = body.playbackSinger.slice(0, 100);
    // v3.9.12: the dashboard filler controls read these on every
    // poll. Every field is validated and capped here, and an
    // absent field leaves the stored value alone, so an older
    // player build does not wipe them.
    if (body.fillerSource === 'local' || body.fillerSource === 'spotify') state.fillerSource = body.fillerSource;
    if (typeof body.autoMusic === 'boolean') state.autoMusic = body.autoMusic;
    // v3.9.28: filler volume the dashboard slider reads back.
    // Restored in v3.9.31 (lost in the v3.9.29 rebase).
    if (typeof body.fillerVolume === 'number' && isFinite(body.fillerVolume)) state.fillerVolume = Math.max(0, Math.min(1, body.fillerVolume));
    if (typeof body.fillerStatus === 'string') state.fillerStatus = body.fillerStatus.slice(0, 300);
    if (typeof body.fillerFolderName === 'string') state.fillerFolderName = body.fillerFolderName.slice(0, 200);
    if (typeof body.spotifyLinked === 'boolean') state.spotifyLinked = body.spotifyLinked;
    if (typeof body.spotifyPlaylistId === 'string') state.spotifyPlaylistId = body.spotifyPlaylistId.slice(0, 100);
    if (Array.isArray(body.spotifyPlaylists)) {
        state.spotifyPlaylists = body.spotifyPlaylists
            .filter(p => p && typeof p === 'object')
            .slice(0, 100)
            .map(p => ({ id: String(p.id || '').slice(0, 100), name: String(p.name || '').slice(0, 200) }))
            .filter(p => p.id);
    }
    state.updatedAt = now;
    state.lastSeen = now;
    state.playerHeartbeatAt = now;
    savePlayerState(state);
    if (!venue.browserPlayer || venue.playerTokenHash || venue.browserPlayerDisabled) {
        venue.browserPlayer = true;
        delete venue.playerTokenHash;
        delete venue.browserPlayerDisabled;
        saveHost(found.h.accountId);
    }
    // v3.9.17: tell the player whether a songbook catalog is set
    // on the server, so it does not overwrite it with the
    // library-derived catalog (and re-pushes the library one when
    // the songbook is cleared).
    const { songbookSet, songbookCount } = playerCatalogMetadata(venue);
    res.json({ success: true, browserPlayer: true, songbookSet, songbookCount });
});

// The browser player picks up pending singer requests + host
// commands.
app.get('/api/admin/venues/:id/player-inbox', requireAdmin, (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    const state = loadPlayerState(found.venue);
    state.lastSeen = new Date().toISOString();
    // PR 2: this poll is the player's link poll, so it is the
    // fresh heartbeat the dashboard's presence check reads.
    stampPlayerHeartbeat(state);
    savePlayerState(state);
    // v3.9.17: songbookSet rides along so the player learns it on
    // every poll (the sync response is not surfaced to the app).
    const { songbookSet, songbookCount } = playerCatalogMetadata(found.venue);
    res.json({
        requests: state.pendingRequests, commands: state.pendingCommands, songbookSet, songbookCount,
        // Library convergence: server-published records this
        // player has not adopted yet (see queueLibraryUpsert).
        // They ride every poll until acked, so a player that
        // was offline during a Creator save receives them on
        // reconnect with no reload and no restore.
        libraryUpserts: Array.isArray(state.pendingLibraryUpserts) ? state.pendingLibraryUpserts : []
    });
});

// v3.9.11: remembered pick. When the host Accepts a pending
// request, the player asks whether this singer sang this song
// before and, if so, which exact karaoke file the host picked
// for them. The history entry with the most recent activity
// wins (see rememberedPickFor); the player then adds that
// track with one click and no version dialog. An entry without
// a trackId (sung before the file was recorded, or from the
// local queue) is skipped, and a singer with no matching entry
// gets { found: false }.
app.get('/api/admin/venues/:id/remembered-pick', requireAdmin, (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    const name = String(req.query.name || '').trim().toLowerCase();
    const initials = String(req.query.initials || '').trim().toUpperCase();
    const artist = String(req.query.artist || '').trim();
    const title = String(req.query.title || '').trim();
    if (!name || !artist || !title) return res.json({ found: false });
    // v3.9.42: the lookup lives in rememberedPickFor (shared with
    // the add-from-history / send-to-player routes).
    const pick = rememberedPickFor(found.h, name, initials, artist, title);
    if (!pick) return res.json({ found: false });
    return res.json({
        found: true,
        trackId: String(pick.trackId),
        filePath: pick.filePath || '',
        pitch: pick.pitch || '0',
        singers: pick.singers || 1,
        sungAt: pick.sungAt || null
    });
});

// The browser player confirms it received requests/commands;
// acked ids leave the pending lists.
app.post('/api/admin/venues/:id/player-ack', requireAdmin, (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    const body = req.body || {};
    const state = loadPlayerState(found.venue);
    const reqIds = new Set((Array.isArray(body.requestIds) ? body.requestIds : []).map(String));
    const cmdIds = new Set((Array.isArray(body.commandIds) ? body.commandIds : []).map(String));
    const libIds = new Set((Array.isArray(body.libraryUpsertIds) ? body.libraryUpsertIds : []).map(String));
    state.pendingRequests = state.pendingRequests.filter(r => !reqIds.has(String(r.id)));
    state.pendingCommands = state.pendingCommands.filter(c => !cmdIds.has(String(c.id)));
    if (libIds.size && Array.isArray(state.pendingLibraryUpserts)) {
        state.pendingLibraryUpserts = state.pendingLibraryUpserts.filter(r => !libIds.has(String(r && r.id)));
    }
    state.lastSeen = new Date().toISOString();
    stampPlayerHeartbeat(state);
    savePlayerState(state);
    res.json({ success: true });
});

// Chunked catalog upload (see the chunked-upload note above).
// Body: { chunk, totalChunks, catalog: [...], catalogVersion }.
// The last chunk assembles, cleans, and replaces the mirrored
// catalog; earlier chunks just store their file and reply.
app.post('/api/admin/venues/:id/player-catalog', requireAdmin, (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    const body = req.body || {};
    const chunk = parseInt(body.chunk);
    const totalChunks = parseInt(body.totalChunks);
    const version = parseInt(body.catalogVersion) || 0;
    if (isNaN(chunk) || chunk < 0 || chunk >= UPLOAD_MAX_CHUNKS ||
        isNaN(totalChunks) || totalChunks < 1 || totalChunks > UPLOAD_MAX_CHUNKS ||
        chunk >= totalChunks || !Array.isArray(body.catalog) || body.catalog.length > UPLOAD_CHUNK_RECORDS) {
        return res.status(400).json({ error: 'Bad catalog chunk: chunk/totalChunks out of range or too many records.' });
    }
    const dir = uploadDir(found.venue.id, 'catalog', version);
    try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, `chunk-${chunk}.json`), JSON.stringify(body.catalog));
    } catch (e) {
        return res.status(500).json({ error: 'Could not store the catalog chunk.' });
    }
    if (chunk !== totalChunks - 1) return res.json({ success: true, received: chunk + 1, totalChunks });
    const all = [];
    for (let i = 0; i < totalChunks; i++) {
        const f = path.join(dir, `chunk-${i}.json`);
        if (!fs.existsSync(f)) {
            return res.status(400).json({ error: `Catalog chunk ${i} is missing. Re-send the upload.` });
        }
        try {
            const part = JSON.parse(fs.readFileSync(f, 'utf8'));
            if (!Array.isArray(part)) throw new Error('chunk is not an array');
            all.push(...part);
        } catch (e) {
            return res.status(400).json({ error: `Catalog chunk ${i} is unreadable. Re-send the upload.` });
        }
    }
    // v3.9.21 kept a library push from overwriting a 'songbook'
    // catalog. Dec 7, 2026: the songbook lives in the shared
    // songs.json store now, so a catalog push can never touch it;
    // the push always lands as the venue's library mirror,
    // replacing any pre-unification 'songbook' catalog file.
    savePlayerCatalog(found.venue, version, cleanPlayerCatalog(all), 'library', 0);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
    res.json({ success: true, count: all.length });
});

// v3.9.17: the singer songbook lives in the dashboard now
// (owner-only), not in the player. The owner uploads the
// curated songbook CSV (Artist,Title); the server parses it
// with the same RFC 4180 parser the player used and dedupes
// it. Dec 7, 2026: the parsed book REPLACES the one shared
// songbook (songs.json) instead of becoming a per-venue
// catalog, so the upload, the Songs dialog, and singer search
// all work on the same database (Bruce's unification). The
// 'sb:' ids the parser mints are no longer stored anywhere;
// singer picks from the book carry no trackId, like picks from
// the Songs database always did.
app.post('/api/admin/venues/:id/songbook', requireAdmin, requireOwner, async (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    const csvText = (req.body && typeof req.body.csv === 'string') ? req.body.csv : '';
    if (!csvText.trim()) return res.status(400).json({ error: 'No CSV text sent.' });
    if (csvText.length > 20 * 1024 * 1024) return res.status(400).json({ error: 'Songbook CSV is too large (max 20 MB).' });
    let parsed;
    try {
        parsed = await Songbook.parseSongbookCsv(csvText);
    } catch (e) {
        return res.status(400).json({ error: 'Could not parse the songbook CSV: ' + (e && e.message ? e.message : e) });
    }
    // Dec 7, 2026: the upload replaces the ONE shared songbook
    // (songs.json), the same database the Songs dialog edits and
    // singer search reads for every venue. Before this it wrote
    // a per-venue 'songbook' catalog that shadowed songs.json,
    // which is why an upload never showed in the Songs dialog.
    // The parser still dedupes, so the shared book takes the
    // deduped rows, exactly what singers used to search.
    songs = indexSongs(parsed.songs.map(s => ({ artist: s.artist, title: s.title })));
    persistSongs();
    // A pre-unification 'songbook' catalog for this venue is
    // inert now; drop it so the venue's catalog file is the
    // player's library mirror again from the next push on.
    const existing = loadPlayerCatalog(found.venue);
    if (existing.source === 'songbook') {
        try { fs.rmSync(playerCatalogFile(found.venue.id), { force: true }); } catch (e) {}
    }
    // v3.9.21: keep the uploaded CSV itself on the server (next
    // to the venue's catalog) so the songbook source is retained
    // across installs like the karaoke database, and the owner
    // does not have to re-upload the file after an update.
    try { fs.writeFileSync(path.join(playersRoot, String(found.venue.id), 'songbook.csv'), csvText); } catch (e) {}
    res.json({ success: true, count: songs.length, rows: parsed.rows, skipped: parsed.skipped, catalogVersion: Date.now() });
});
app.get('/api/admin/venues/:id/songbook', requireAdmin, (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    const { songbookSet, songbookCount, songbookUpdatedAt } = playerCatalogMetadata(found.venue);
    res.json({ songbookSet, count: songbookCount, updatedAt: songbookUpdatedAt });
});
app.post('/api/admin/venues/:id/songbook/clear', requireAdmin, requireOwner, (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    // Dec 7, 2026: clearing empties the ONE shared songbook
    // (songs.json) for every venue, since there is only the one
    // book now. Singer search then falls back to each venue's
    // player catalog until a new book is uploaded or songs are
    // added from the Songs dialog.
    songs = indexSongs([]);
    persistSongs();
    // v3.9.21: drop the retained CSV too, so a cleared songbook
    // does not leave a stale source file behind.
    try { fs.rmSync(path.join(playersRoot, String(found.venue.id), 'songbook.csv'), { force: true }); } catch (e) {}
    res.json({ success: true });
});

// Append ONE song to the shared singer songbook (Karaoke
// Creator + player Add to Karaoke Track DB): a track that was
// just added to the library should be requestable by singers
// right away, without the owner re-uploading the whole
// curated CSV. Dec 7, 2026: the append lands in the ONE shared
// songbook (songs.json), with the same folded duplicate guard
// as the Songs dialog's add. Before the unification it only
// worked when the venue had an uploaded songbook catalog, and
// answered 'library-catalog' otherwise; now it always appends,
// which is also what the Creator spec wants (a created track
// registers in the songbook automatically). The id returned
// is the songbook's stable id, kept for the callers that
// report it. The retained CSV gets the row too (RFC 4180
// quoting), so a later re-parse of the file keeps the song.
function csvQuoteField(s) {
    const v = String(s ?? '');
    return /[",\r\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
}
function appendSongbookEntry(venue, artist, title) {
    artist = String(artist || '').trim().slice(0, 200);
    title = String(title || '').trim().slice(0, 200);
    if (!artist || !title) return { ok: false, error: 'Artist and title are both required.' };
    const id = Songbook.songbookId(artist, title);
    const key = foldText(artist) + '|' + foldText(title);
    if (songs.some(s => foldText(s.artist) + '|' + foldText(s.title) === key)) {
        return { ok: true, added: false, songbookSet: songs.length > 0, reason: 'duplicate', id };
    }
    songs.push({ artist, title, na: normalizeText(artist), nt: normalizeText(title) });
    persistSongs();
    try {
        const csvFile = path.join(playersRoot, String(venue.id), 'songbook.csv');
        let prefix = '';
        if (fs.existsSync(csvFile)) {
            const existing = fs.readFileSync(csvFile, 'utf8');
            if (existing && !/\r?\n$/.test(existing)) prefix = '\n';
        } else {
            prefix = 'Artist,Title\n';
        }
        fs.appendFileSync(csvFile, prefix + csvQuoteField(artist) + ',' + csvQuoteField(title) + '\n');
    } catch (e) {}
    return { ok: true, added: true, songbookSet: true, id, count: songs.length };
}
app.post('/api/admin/venues/:id/songbook/append', requireAdmin, (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    const body = req.body || {};
    const out = appendSongbookEntry(found.venue, body.artist, body.title);
    if (!out.ok) return res.status(400).json({ error: out.error });
    res.json(Object.assign({ success: true }, out));
});

// === KARAOKE CREATOR (Dec 6, 2026) ===
// The Creator studio (dashboard, any admin role) builds a
// karaoke track from a YouTube link: the server extracts the
// audio, a button press runs stem separation (quality over
// speed), lyrics come from a Genius search as PLAIN text
// (there is no pre-synced lyrics step), and the studio
// tap-syncs them into an LRC. All heavy work is a job: the
// studio polls the job while the tools run.
//
// Process boundaries, all configurable so deployments and
// tests can point them elsewhere:
//   KARAOKE_CREATOR_YTDLP     extractor binary (default yt-dlp)
//   KARAOKE_CREATOR_ENGINE    separation engine: 'mdx'
//                             (default) or 'demucs'
//   KARAOKE_CREATOR_MDX_BIN   MDX separator binary (default
//                             audio-separator)
//   KARAOKE_CREATOR_MDX_MODEL MDX model (default
//                             UVR-MDX-NET-Inst_HQ_3)
//   KARAOKE_CREATOR_SEPARATOR Demucs binary (default demucs)
//   KARAOKE_CREATOR_SEPARATOR_MODEL (default htdemucs_ft)
//   KARAOKE_CREATOR_FFMPEG    package encoder + frame sampler
//                             (default ffmpeg)
//   KARAOKE_CREATOR_TESSERACT OCR binary (default tesseract)
//   KARAOKE_CREATOR_TOOLS_URL base URL of the optional Creator
//                             tools container (docker compose
//                             profile 'creator-tools'); when
//                             set, tool probes and tool runs go
//                             to that service instead of local
//                             binaries. The app never holds
//                             Docker daemon access.
//   KARAOKE_CREATOR_INSTALL_MODE 'native' | 'docker' override
//                             for install-mode detection
//                             (default: docker when /.dockerenv
//                             exists, else native)
//   GENIUS_ACCESS_TOKEN       Genius API token (lyrics search
//                             answers configured:false without)
//   KARAOKE_GENIUS_API_BASE   Genius API base (tests)
//   KARAOKE_LRCLIB_BASE       LRCLIB API base (tests)
// A missing binary is a clear job error naming the tool,
// never a silent failure.
const { spawn, spawnSync } = require('child_process');
const os = require('os');
const CREATOR_YTDLP = process.env.KARAOKE_CREATOR_YTDLP || 'yt-dlp';
const CREATOR_SEPARATOR = process.env.KARAOKE_CREATOR_SEPARATOR || 'demucs';
const CREATOR_SEPARATOR_MODEL = process.env.KARAOKE_CREATOR_SEPARATOR_MODEL || 'htdemucs_ft';
const CREATOR_MDX_BIN = process.env.KARAOKE_CREATOR_MDX_BIN || 'audio-separator';
const CREATOR_MDX_MODEL = process.env.KARAOKE_CREATOR_MDX_MODEL || 'UVR-MDX-NET-Inst_HQ_3';
const CREATOR_FFMPEG = process.env.KARAOKE_CREATOR_FFMPEG || 'ffmpeg';
const CREATOR_FFPROBE = process.env.KARAOKE_CREATOR_FFPROBE || 'ffprobe';
const CREATOR_TESSERACT = process.env.KARAOKE_CREATOR_TESSERACT || 'tesseract';
const CREATOR_TOOLS_URL = String(process.env.KARAOKE_CREATOR_TOOLS_URL || '').replace(/\/+$/, '');
// The app-owned Python virtual environment for the Creator's
// pip tools (Dec 8, 2026): they install HERE, never with
// pip --user, which fails outright on externally-managed
// systems (PEP 668: the Dec 8 native install of
// audio-separator died on exactly that) and stomps the
// system Python where it does not. The venv lives under the
// server data root next to players/, so it survives app
// updates; it is never inside the repo clone and never in
// the Docker image (Docker installs use the creator-tools
// container instead).
const CREATOR_VENV_DIR = process.env.KARAOKE_CREATOR_VENV || path.join(__dirname, 'creator-venv');
function creatorVenvBinDir() {
    return path.join(CREATOR_VENV_DIR, process.platform === 'win32' ? 'Scripts' : 'bin');
}
// The ONE place Creator binary resolution happens (the
// capability probe and every tool run both come through
// here): for a bare binary name, the venv's copy wins when
// it exists; then the configured value (the KARAOKE_CREATOR_*
// env override or the default name) is used as given, which
// for a bare name means PATH, and for a path means that
// path. Tools that already work from PATH keep working
// untouched until they are (re)installed into the venv.
function resolveCreatorBin(configured) {
    const name = String(configured || '');
    if (name && !name.includes('/') && !name.includes('\\')) {
        const venvBin = path.join(creatorVenvBinDir(), name);
        try { if (fs.existsSync(venvBin)) return venvBin; } catch (e) {}
    }
    return name;
}
// Probe one downloaded file for a video stream with ffprobe
// (the extraction kept-video pick below): true when a video
// stream is present, false when ffprobe read the file and
// found none, null when the probe itself could not run
// (ffprobe missing or errored), so the caller can fall back
// instead of guessing.
function creatorProbeHasVideoStream(filePath) {
    try {
        const r = spawnSync(resolveCreatorBin(CREATOR_FFPROBE), [
            '-v', 'error', '-select_streams', 'v:0',
            '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', filePath
        ], { timeout: 10000, windowsHide: true, encoding: 'utf8' });
        if (!r || r.error || r.status !== 0) return null;
        return String(r.stdout || '').split('\n').some(l => l.trim() === 'video');
    } catch (e) { return null; }
}
function creatorDefaultEngine() {
    return String(process.env.KARAOKE_CREATOR_ENGINE || '').toLowerCase() === 'demucs' ? 'demucs' : 'mdx';
}
const CREATOR_STEP_TIMEOUT_MS = 30 * 60 * 1000;
// Jobs live in memory; their files live under the venue's
// player data (players/<venueId>/creator-jobs/<jobId>/),
// the same never-committed runtime area as the rest of the
// per-venue state.
const creatorJobs = new Map(); // jobId -> job
// PR F rider 4: abandoned jobs expire. A job untouched for
// this long is removed (files included); directories with no
// live job entry at all (orphans left by a server restart,
// when the in-memory map started empty) are swept on startup
// and on the same periodic pass. Tests can shrink the TTL
// through the environment.
const CREATOR_JOB_TTL_MS = Number(process.env.KARAOKE_CREATOR_JOB_TTL_MS) > 0
    ? Number(process.env.KARAOKE_CREATOR_JOB_TTL_MS) : 2 * 60 * 60 * 1000;
function creatorJobDir(venueId, jobId) {
    return path.join(playersRoot, String(venueId), 'creator-jobs', jobId);
}
function removeCreatorJobDir(venueId, jobId) {
    try { fs.rmSync(creatorJobDir(venueId, jobId), { recursive: true, force: true }); } catch (e) {}
}
// Cancel a job's running tool, if any. The child registers
// itself on the job in runCreatorTool; killing it makes the
// step reject as cancelled instead of writing into a folder
// that is about to disappear.
function cancelCreatorJob(job) {
    if (!job) return;
    job.cancelled = true;
    const child = job.child;
    job.child = null;
    if (child) {
        try { child.kill('SIGTERM'); } catch (e) {}
        const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) {} }, 250);
        if (t && typeof t.unref === 'function') t.unref();
    }
}
function destroyCreatorJob(job) {
    if (!job) return;
    cancelCreatorJob(job);
    creatorJobs.delete(job.id);
    removeCreatorJobDir(job.venueId, job.id);
}
// Sweep job directories that have no live job entry. At
// startup every directory on disk is such an orphan (the map
// starts empty), so all of them go; on the periodic pass only
// orphans older than the TTL go, so a directory a just-started
// process is writing is not raced.
function sweepOrphanCreatorJobDirs(all) {
    let venues;
    try { venues = fs.readdirSync(playersRoot, { withFileTypes: true }); } catch (e) { return; }
    for (const v of venues) {
        if (!v.isDirectory()) continue;
        const jobsDir = path.join(playersRoot, v.name, 'creator-jobs');
        let entries;
        try { entries = fs.readdirSync(jobsDir, { withFileTypes: true }); } catch (e) { continue; }
        for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            if (creatorJobs.has(entry.name)) continue;
            if (!all) {
                let st;
                try { st = fs.statSync(path.join(jobsDir, entry.name)); } catch (e) { continue; }
                if (Date.now() - st.mtimeMs < CREATOR_JOB_TTL_MS) continue;
            }
            try { fs.rmSync(path.join(jobsDir, entry.name), { recursive: true, force: true }); } catch (e) {}
        }
    }
}
function expireCreatorJobs() {
    const now = Date.now();
    for (const job of Array.from(creatorJobs.values())) {
        const touched = job.updatedAt || Date.parse(job.createdAt) || now;
        if (now - touched > CREATOR_JOB_TTL_MS) destroyCreatorJob(job);
    }
    sweepOrphanCreatorJobDirs(false);
}
sweepOrphanCreatorJobDirs(true);
const creatorExpiryTimer = setInterval(expireCreatorJobs,
    Math.min(60 * 1000, Math.max(100, Math.floor(CREATOR_JOB_TTL_MS / 2))));
if (creatorExpiryTimer && typeof creatorExpiryTimer.unref === 'function') creatorExpiryTimer.unref();
function creatorJobView(job) {
    return {
        id: job.id,
        venueId: job.venueId,
        url: job.url,
        videoId: job.videoId,
        status: job.status,
        step: job.step || '',
        error: job.error || null,
        artist: job.artist || '',
        title: job.title || '',
        hasSource: !!job.sourceFile,
        hasVideo: !!job.videoFile,
        hasInstrumental: !!job.instrumentalFile,
        hasPackage: !!job.packageFile,
        engine: job.engine || '',
        packageNote: job.packageNote || null,
        vocalSkipped: !!job.vocalSkipped,
        autoSync: job.autoSync || null,
        createdAt: job.createdAt
    };
}
function findCreatorJob(req, res, found) {
    const job = creatorJobs.get(String(req.params.jobId));
    if (!job || String(job.venueId) !== String(found.venue.id)) {
        res.status(404).json({ error: 'Creator job not found' });
        return null;
    }
    return job;
}
// --- Creator capability report (PR F rider 5) ---------------
// The stock Docker image ships NONE of the Creator tools, yet
// the studio used to accept work and fail at the first step.
// This lightweight probe (spawn each configured binary with
// --version; only a spawn failure such as ENOENT counts as
// missing, a non-zero exit still proves the binary exists)
// lets the studio show what is available BEFORE work starts.
// Cached briefly: demucs --version imports Python modules and
// is not free, and the answer does not change minute to minute.
const CREATOR_TOOL_DEFS = [
    { key: 'ytdlp', label: 'yt-dlp', bin: () => resolveCreatorBin(CREATOR_YTDLP), neededFor: 'audio extraction' },
    { key: 'audioseparator', label: 'audio-separator', bin: () => resolveCreatorBin(CREATOR_MDX_BIN), neededFor: 'vocal removal (MDX engine, the default)' },
    { key: 'demucs', label: 'Demucs', bin: () => resolveCreatorBin(CREATOR_SEPARATOR), neededFor: 'vocal removal (Demucs engine, best quality, slow)' },
    { key: 'ffmpeg', label: 'ffmpeg', bin: () => resolveCreatorBin(CREATOR_FFMPEG), neededFor: 'Creator package encoding + video auto-sync frame sampling' },
    { key: 'tesseract', label: 'Tesseract', bin: () => resolveCreatorBin(CREATOR_TESSERACT), neededFor: 'video auto-sync OCR' }
];
let creatorCapCache = null;
function creatorCapabilities() {
    if (creatorCapCache && Date.now() - creatorCapCache.at < 30 * 1000) return creatorCapCache.report;
    const tools = CREATOR_TOOL_DEFS.map(d => {
        const bin = d.bin();
        let available = true, error = null;
        try {
            const r = spawnSync(bin, ['--version'], { timeout: 5000, windowsHide: true, stdio: 'ignore' });
            if (r && r.error) { available = false; error = String(r.error.code || r.error.message || 'not found'); }
        } catch (e) { available = false; error = String((e && e.code) || (e && e.message) || 'not found'); }
        return { key: d.key, label: d.label, bin, available, neededFor: d.neededFor, error };
    });
    const missing = tools.filter(t => !t.available).map(t => t.label);
    const report = { tools, ok: missing.length === 0, missing, checkedAt: new Date().toISOString() };
    creatorCapCache = { at: Date.now(), report };
    return report;
}
// --- Tool Dependencies (Creator spec, Dec 7 2026) -----------
// The toolchain is NEVER installed automatically and never
// folded into the app image. The capabilities report the
// studio renders adds: the machine's measured system info,
// the minimum-requirements check (floor: 4 GB RAM, 2 CPU
// cores, 5 GB free disk), the install mode (native vs
// docker), the tools-service state, and the Creator's
// placement ('nav' or 'owner-settings' when the machine is
// below the floor).
function creatorSystemInfo() {
    let diskFreeBytes = null, diskTotalBytes = null;
    try {
        const st = fs.statfsSync(playersRoot);
        diskFreeBytes = Number(st.bavail) * Number(st.bsize);
        diskTotalBytes = Number(st.blocks) * Number(st.bsize);
    } catch (e) {}
    const info = {
        totalMemBytes: os.totalmem(),
        freeMemBytes: os.freemem(),
        cpuCount: os.cpus().length,
        diskFreeBytes, diskTotalBytes
    };
    // Test hooks: a test machine cannot change its own RAM,
    // so the requirements gate's below-minimum path is only
    // exercisable with the measured values overridden.
    const num = (v) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : null; };
    const ram = num(process.env.KARAOKE_CREATOR_SYSTEM_RAM_BYTES);
    if (ram !== null) info.totalMemBytes = ram;
    const cpus = num(process.env.KARAOKE_CREATOR_SYSTEM_CPUS);
    if (cpus !== null) info.cpuCount = cpus;
    const disk = num(process.env.KARAOKE_CREATOR_SYSTEM_DISK_FREE_BYTES);
    if (disk !== null) info.diskFreeBytes = disk;
    return info;
}
function creatorInstallMode() {
    const forced = String(process.env.KARAOKE_CREATOR_INSTALL_MODE || '').toLowerCase();
    if (forced === 'docker' || forced === 'native') return forced;
    try { if (fs.existsSync('/.dockerenv')) return 'docker'; } catch (e) {}
    return 'native';
}
// The tools service (the optional creator-tools compose
// container) answers the same capability shape; cached
// briefly like the local probe, with a short timeout so a
// down service never stalls the studio.
let creatorToolsSvcCache = null;
async function fetchToolsServiceCapabilities() {
    if (!CREATOR_TOOLS_URL) return null;
    if (creatorToolsSvcCache && Date.now() - creatorToolsSvcCache.at < 15 * 1000) return creatorToolsSvcCache.report;
    let report = null;
    try {
        const opts = { headers: {} };
        try { opts.signal = AbortSignal.timeout(1500); } catch (e) {}
        const r = await fetch(CREATOR_TOOLS_URL + '/capabilities', opts);
        if (r.ok) {
            const j = await r.json();
            if (j && Array.isArray(j.tools)) report = j;
        }
    } catch (e) {}
    creatorToolsSvcCache = { at: Date.now(), report };
    return report;
}
async function creatorCapabilitiesReport() {
    const local = creatorCapabilities();
    const system = creatorSystemInfo();
    const requirements = Creator.checkRequirements(system);
    let tools = local.tools, source = 'local';
    const toolsService = { configured: !!CREATOR_TOOLS_URL, reachable: false };
    if (CREATOR_TOOLS_URL) {
        const remote = await fetchToolsServiceCapabilities();
        if (remote) {
            toolsService.reachable = true;
            tools = CREATOR_TOOL_DEFS.map(d => {
                const rt = remote.tools.find(t => t && t.key === d.key);
                const lt = local.tools.find(t => t.key === d.key);
                return rt
                    ? { key: d.key, label: d.label, bin: lt ? lt.bin : d.bin(), available: !!rt.available, neededFor: d.neededFor, error: rt.error || null }
                    : lt;
            });
            source = 'tools-service';
        }
    }
    const missing = tools.filter(t => !t.available).map(t => t.label);
    const byKey = {};
    tools.forEach(t => { byKey[t.key] = t.available; });
    return {
        tools, ok: missing.length === 0, missing, checkedAt: new Date().toISOString(),
        source, system, requirements,
        placement: Creator.creatorPlacement(requirements),
        installMode: creatorInstallMode(),
        toolsService,
        engines: {
            default: creatorDefaultEngine(),
            list: [
                { key: 'mdx', label: 'MDX (audio-separator)', model: CREATOR_MDX_MODEL, available: !!byKey.audioseparator },
                { key: 'demucs', label: 'Demucs (best quality, slow)', model: CREATOR_SEPARATOR_MODEL, available: !!byKey.demucs }
            ]
        }
    };
}
// Native-install machinery: which pip is available decides the
// plan (lib planToolInstall). Only a POSITIVE probe result is
// cached (Dec 9, 2026): the Dec 9 live session installed
// python3-venv via apt, pressed Install again, and got the
// identical manual-step note, because the first probe's false
// had been cached for the life of the process and only a
// service restart cleared it. A negative result is re-probed
// on the next call, so installing the named package and
// pressing Install again works with no restart, matching what
// the panel tells the user to do. The probes are cheap
// spawnSync calls made only on capabilities/install requests,
// never in a hot path.
let creatorPipCache;
let creatorVenvCache;
// Whether this machine can create the app venv at all
// (Dec 8, 2026): on externally-managed Debian/Ubuntu, the
// venv machinery (ensurepip) lives in the python3-venv
// package, and without it `python3 -m venv` fails mid-plan.
// Probed by importing the two modules the create step needs;
// when unavailable, the install plan surfaces the named
// manual apt step instead of a raw venv failure.
function creatorVenvAvailable() {
    if (creatorVenvCache === true) return true;
    let ok = false;
    try {
        const r = spawnSync('python3', ['-c', 'import ensurepip, venv'], { timeout: 5000, windowsHide: true, stdio: 'ignore' });
        if (r && !r.error && r.status === 0) ok = true;
    } catch (e) {}
    if (ok) creatorVenvCache = true;
    return ok;
}
function creatorPipKind() {
    if (creatorPipCache) return creatorPipCache;
    let kind = null;
    try {
        const r = spawnSync('python3', ['-m', 'pip', '--version'], { timeout: 5000, windowsHide: true, stdio: 'ignore' });
        if (r && !r.error && r.status === 0) kind = 'python3';
    } catch (e) {}
    if (!kind) {
        try {
            const r = spawnSync('pip3', ['--version'], { timeout: 5000, windowsHide: true, stdio: 'ignore' });
            if (r && !r.error && r.status === 0) kind = 'pip3';
        } catch (e) {}
    }
    if (kind) creatorPipCache = kind;
    return kind;
}
// The one install run's state. Progress lines land in `log`
// and the studio polls them into its diagnostic log. Nothing
// here runs until the owner presses Install AND the machine
// has cleared the minimums (checked again server-side).
let creatorInstall = null;
function creatorInstallView() {
    if (!creatorInstall) return null;
    return {
        running: creatorInstall.running,
        ok: creatorInstall.ok,
        error: creatorInstall.error || null,
        manual: creatorInstall.manual || [],
        log: creatorInstall.log.slice(-200),
        startedAt: creatorInstall.startedAt,
        finishedAt: creatorInstall.finishedAt || null
    };
}
async function runCreatorInstall(steps) {
    const state = creatorInstall;
    const append = (line) => { state.log.push(String(line)); if (state.log.length > 500) state.log.splice(0, state.log.length - 500); };
    for (const step of steps) {
        if (step.kind === 'manual') {
            append(step.label + ': manual step: ' + step.note);
            state.manual.push(step.key);
            continue;
        }
        append('Installing ' + step.label + ': ' + step.argv.join(' '));
        const code = await new Promise((resolve) => {
            let child;
            try { child = spawn(step.argv[0], step.argv.slice(1), { windowsHide: true }); }
            catch (e) { append(step.label + ' could not be started: ' + e.message); resolve(-1); return; }
            state.child = child;
            const cap = (buf) => String(buf).split(/\r?\n/).forEach(l => { if (l.trim()) append(l.trim().slice(0, 300)); });
            child.stdout.on('data', cap);
            child.stderr.on('data', cap);
            child.on('error', (e) => { append(step.label + ' could not be started: ' + e.message); resolve(-1); });
            child.on('close', (c) => resolve(c === null ? -1 : c));
        });
        state.child = null;
        if (code !== 0) {
            state.ok = false;
            state.error = step.label + ' install failed (exit ' + code + '). See the log lines above.';
            append(state.error);
            state.running = false;
            state.finishedAt = new Date().toISOString();
            creatorCapCache = null;
            return;
        }
        append(step.label + ' installed.');
    }
    state.ok = state.manual.length === 0;
    if (state.manual.length) append('Some tools need a manual step (listed above); install those, then check again.');
    state.running = false;
    state.finishedAt = new Date().toISOString();
    creatorCapCache = null;
}
// Tools-service execution: when KARAOKE_CREATOR_TOOLS_URL is
// set, the five Creator tool binaries run inside the optional
// creator-tools container (which shares this server's data
// folder, so job paths resolve identically) instead of
// locally. The app holds no Docker daemon access: it only
// speaks HTTP to the service. Poll-based, honouring the job
// cancellation flag like the local runner.
const CREATOR_TOOL_BINS = () => [CREATOR_YTDLP, CREATOR_MDX_BIN, CREATOR_SEPARATOR, CREATOR_FFMPEG, CREATOR_TESSERACT];
function toolsServiceOwns(bin) {
    return !!CREATOR_TOOLS_URL && CREATOR_TOOL_BINS().includes(bin);
}
async function runCreatorToolRemote(job, label, bin, args, timeoutMs) {
    const limit = timeoutMs || CREATOR_STEP_TIMEOUT_MS;
    const started = Date.now();
    let runId = null;
    try {
        const r = await fetch(CREATOR_TOOLS_URL + '/run', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ argv: [bin].concat(args) })
        });
        if (!r.ok) throw new Error('the tools service refused the run (' + r.status + ')');
        const j = await r.json();
        runId = j && j.id;
        if (!runId) throw new Error('the tools service did not accept the run');
    } catch (e) {
        throw new Error(label + ' could not run: the Creator tools service at ' + CREATOR_TOOLS_URL + ' is not reachable (' + (e && e.message ? e.message : e) + '). Start the creator-tools container, or unset KARAOKE_CREATOR_TOOLS_URL to use local tools.');
    }
    for (;;) {
        if (job && job.cancelled) {
            try { await fetch(CREATOR_TOOLS_URL + '/run/' + encodeURIComponent(runId) + '/cancel', { method: 'POST' }); } catch (e) {}
            throw new Error(label + ' was cancelled.');
        }
        if (Date.now() - started > limit) {
            try { await fetch(CREATOR_TOOLS_URL + '/run/' + encodeURIComponent(runId) + '/cancel', { method: 'POST' }); } catch (e) {}
            throw new Error(label + ' timed out after ' + Math.round(limit / 60000) + ' minutes.');
        }
        await new Promise(r => setTimeout(r, 400));
        let st;
        try {
            const r = await fetch(CREATOR_TOOLS_URL + '/run/' + encodeURIComponent(runId));
            if (!r.ok) continue;
            st = await r.json();
        } catch (e) { continue; }
        if (job) job.updatedAt = Date.now();
        if (st && st.state === 'done') {
            if (st.exitCode === 0) return { stdout: st.stdout || '', stderr: st.stderr || '' };
            const tail = String(st.stderr || '').trim().split('\n').slice(-3).join(' ').slice(0, 400);
            throw new Error(label + ' failed (exit ' + st.exitCode + ')' + (tail ? ': ' + tail : ''));
        }
    }
}
// Run one external tool for a job step. Resolves with
// { stdout, stderr } on exit 0; rejects with an Error whose
// message names the tool when it is missing (ENOENT), times
// out, or exits non-zero (with the tail of its stderr, which
// is where these tools explain themselves).
function runCreatorTool(job, label, bin, args, timeoutMs) {
    if (toolsServiceOwns(bin)) return runCreatorToolRemote(job, label, bin, args, timeoutMs);
    // Local run: resolve through the one resolver (venv
    // first), so a tool installed into the app venv is the
    // copy that runs. The tools-service path above keeps the
    // configured name: the container has its own binaries.
    bin = resolveCreatorBin(bin);
    return new Promise((resolve, reject) => {
        let child;
        try {
            child = spawn(bin, args, { windowsHide: true });
        } catch (e) {
            reject(new Error(label + ' could not be started: ' + e.message));
            return;
        }
        if (job) { job.child = child; job.updatedAt = Date.now(); }
        let stdout = '', stderr = '', settled = false;
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            try { child.kill('SIGKILL'); } catch (e) {}
            reject(new Error(label + ' timed out after ' + Math.round((timeoutMs || CREATOR_STEP_TIMEOUT_MS) / 60000) + ' minutes.'));
        }, timeoutMs || CREATOR_STEP_TIMEOUT_MS);
        child.stdout.on('data', d => { stdout += d; if (stdout.length > 4 * 1024 * 1024) stdout = stdout.slice(-4 * 1024 * 1024); });
        child.stderr.on('data', d => { stderr += d; if (stderr.length > 64 * 1024) stderr = stderr.slice(-64 * 1024); });
        child.on('error', err => {
            if (settled) return;
            settled = true;
            if (job && job.child === child) job.child = null;
            clearTimeout(timer);
            if (job && job.cancelled) { reject(new Error(label + ' was cancelled.')); return; }
            if (err && err.code === 'ENOENT') {
                reject(new Error(label + ' is not installed on the server (' + bin + ' not found). Install it or point the Creator configuration at the right binary.'));
            } else {
                reject(new Error(label + ' could not be started: ' + (err && err.message ? err.message : err)));
            }
        });
        child.on('close', code => {
            if (settled) return;
            settled = true;
            if (job && job.child === child) job.child = null;
            clearTimeout(timer);
            if (job && job.cancelled) { reject(new Error(label + ' was cancelled.')); return; }
            if (code === 0) { resolve({ stdout, stderr }); return; }
            const tail = stderr.trim().split('\n').slice(-3).join(' ').slice(0, 400);
            reject(new Error(label + ' failed (exit ' + code + ')' + (tail ? ': ' + tail : '')));
        });
    });
}
// Extraction: yt-dlp downloads the video and extracts an
// MP3. --keep-video stays on: the video auto-sync step
// samples frames from the same download later, and a
// karaoke source's audio may be used as-is. The JSON line
// yt-dlp prints carries the video title and uploader the
// studio prefills from. --js-runtimes points yt-dlp at
// this process's own Node binary (Dec 9, 2026): current
// yt-dlp needs a JavaScript runtime for YouTube extraction
// and enables only deno by default, which neither install
// has; Node is guaranteed present because the app itself
// runs on it, and process.execPath sidesteps PATH
// differences between the service, the container, and a
// shell.
async function runCreatorExtraction(job) {
    const dir = creatorJobDir(job.venueId, job.id);
    const out = await runCreatorTool(job, 'yt-dlp', CREATOR_YTDLP, [
        '-x', '--audio-format', 'mp3', '--keep-video', '--no-playlist',
        '--js-runtimes', 'node:' + process.execPath,
        '--print-json', '-o', path.join(dir, 'source.%(ext)s'), job.url
    ]);
    // yt-dlp can print more than one JSON object (one per
    // format/playlist stage): merge them, first non-empty
    // value per field wins, so the structured artist/track
    // fields survive whichever line carried them. The first
    // Creator use prefilled NOTHING because only the last
    // line was kept and the guesser never saw the structured
    // fields; guessFromVideoInfo prefers them now.
    const meta = {};
    for (const line of out.stdout.split('\n')) {
        const t = line.trim();
        if (!t.startsWith('{')) continue;
        try {
            const parsed = JSON.parse(t);
            for (const key of ['title', 'uploader', 'channel', 'artist', 'track']) {
                if ((meta[key] === undefined || meta[key] === '') && parsed[key]) meta[key] = parsed[key];
            }
        } catch (e) {}
    }
    const files = fs.readdirSync(dir);
    const mp3 = files.find(f => /^source\..+\.mp3$/i.test(f)) || files.find(f => f.toLowerCase() === 'source.mp3');
    if (!mp3) throw new Error('yt-dlp finished but produced no audio file.');
    job.sourceFile = mp3;
    // The kept-video pick must land on a file that actually
    // carries a video stream (Dec 9, 2026): --keep-video also
    // keeps the audio-only format the MP3 was extracted from
    // (source.f251.webm in the live job), and the old
    // first-match pick chose it, so auto-sync fed ffmpeg an
    // audio-only file and died with "Output file does not
    // contain any stream". Candidates are probed with ffprobe:
    // the first confirmed video stream wins; a candidate the
    // probe cannot read (ffprobe missing or errored) keeps the
    // old first-match behaviour as a fallback; and when every
    // candidate probes as audio-only, videoFile stays unset,
    // so auto-sync reports that the job has no video instead
    // of ffmpeg's cryptic failure.
    const videoCandidates = files.filter(f => /^source\./i.test(f) && !/\.mp3$/i.test(f) && !/\.(json|part|ytdl|webp|jpg|png)$/i.test(f));
    let video = null, unprobable = null;
    for (const f of videoCandidates) {
        const has = creatorProbeHasVideoStream(path.join(dir, f));
        if (has === true) { video = f; break; }
        if (has === null && !unprobable) unprobable = f;
    }
    if (!video) video = unprobable;
    if (video) job.videoFile = video;
    if (meta.title || meta.artist || meta.track) {
        const guess = Creator.guessFromVideoInfo(meta);
        job.artist = guess.artist;
        job.title = guess.title;
        job.videoTitle = String(meta.title || '').slice(0, 300);
    }
}
// Separation engines (Creator spec, Dec 7 2026): MDX
// (UVR-MDX-NET-Inst_HQ_3 via audio-separator) is the DEFAULT:
// minutes per song and a fraction of Demucs' memory, which
// matters on small servers. Demucs htdemucs_ft stays
// selectable as the slow best-quality option. ONE separation
// runs at a time across all jobs (creatorSeparationJobId):
// these tools eat every core and most of the RAM they can
// see, so two at once would starve the show server.
let creatorSeparationJobId = null;
async function runCreatorSeparation(job) {
    const dir = creatorJobDir(job.venueId, job.id);
    const src = path.join(dir, job.sourceFile);
    const engine = job.engine === 'demucs' ? 'demucs' : 'mdx';
    if (engine === 'demucs') {
        await runCreatorTool(job, 'Demucs', CREATOR_SEPARATOR, [
            '--two-stems=vocals', '-n', CREATOR_SEPARATOR_MODEL, '--mp3',
            '-o', path.join(dir, 'stems'), src
        ]);
        const base = job.sourceFile.replace(/\.[^.]+$/, '');
        const candidate = path.join(dir, 'stems', CREATOR_SEPARATOR_MODEL, base, 'no_vocals.mp3');
        if (!fs.existsSync(candidate)) throw new Error('Demucs finished but produced no instrumental file.');
        job.instrumentalFile = path.relative(dir, candidate);
    } else {
        const outDir = path.join(dir, 'mdx');
        fs.mkdirSync(outDir, { recursive: true });
        const modelFile = CREATOR_MDX_MODEL.endsWith('.ckpt') ? CREATOR_MDX_MODEL : CREATOR_MDX_MODEL + '.ckpt';
        await runCreatorTool(job, 'audio-separator', CREATOR_MDX_BIN, [
            src, '--model_filename', modelFile,
            '--output_format', 'MP3', '--output_dir', outDir
        ]);
        // audio-separator writes "<base>_(Instrumental)_<model>.mp3"
        // next to (in) the output dir; find the instrumental
        // by name, never by guessing a fixed path.
        const files = fs.readdirSync(outDir).filter(f => /\.mp3$/i.test(f));
        const inst = files.find(f => /instrumental/i.test(f))
            || files.find(f => !/vocal/i.test(f))
            || files[0];
        if (!inst) throw new Error('audio-separator finished but produced no instrumental file.');
        job.instrumentalFile = path.relative(dir, path.join(outDir, inst));
    }
    await packageInstrumental(job);
}
// The package audio: the instrumental re-encoded to a
// 128 kbps MP3 (the .cdg package's audio half, Creator
// spec). A missing or failing ffmpeg never fails the job:
// the package falls back to the instrumental as-is and the
// job view carries the note, so the studio can say so.
async function packageInstrumental(job) {
    const dir = creatorJobDir(job.venueId, job.id);
    if (!job.instrumentalFile) return;
    const src = path.join(dir, job.instrumentalFile);
    const dest = path.join(dir, 'package.mp3');
    try {
        await runCreatorTool(job, 'ffmpeg', CREATOR_FFMPEG, [
            '-y', '-i', src, '-codec:a', 'libmp3lame', '-b:a', '128k', dest
        ]);
        job.packageFile = 'package.mp3';
        job.packageNote = null;
    } catch (e) {
        job.packageFile = job.instrumentalFile;
        job.packageNote = 'ffmpeg could not encode the 128 kbps package audio (' + (e && e.message ? e.message : e) + '); the package will carry the instrumental as-is.';
    }
}
// Skip-vocals jobs package in the background: the response
// contract stays the synchronous instrumental-ready the
// studio already handles, and the package catches up.
function runCreatorPackageStep(job) {
    if (job.step) return;
    job.step = 'package';
    packageInstrumental(job).then(() => {
        job.step = '';
        job.updatedAt = Date.now();
    }).catch(() => {
        job.step = '';
        job.packageFile = job.instrumentalFile || '';
        job.updatedAt = Date.now();
    });
}
// Run a job step in the background, landing the job in
// 'error' with the tool's own message when it fails. The
// studio polls GET job to watch the status move.
function runCreatorStep(job, step, status, fn) {
    job.step = step;
    job.status = status;
    job.error = null;
    job.updatedAt = Date.now();
    fn(job).then(() => {
        job.updatedAt = Date.now();
        if (job.cancelled) { job.step = ''; job.status = 'cancelled'; return; }
        job.step = '';
        job.status = job.instrumentalFile ? 'instrumental-ready' : 'ready';
    }).catch(e => {
        job.updatedAt = Date.now();
        if (job.cancelled) { job.step = ''; job.status = 'cancelled'; job.error = null; return; }
        job.step = '';
        job.status = 'error';
        job.error = e && e.message ? e.message : String(e);
    });
}
app.get('/api/admin/venues/:id/creator/capabilities', requireAdmin, async (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    res.json({ success: true, capabilities: await creatorCapabilitiesReport() });
});
// Tool install (owner only): NEVER automatic. The studio
// shows the requirements check first; this endpoint checks
// AGAIN server-side, refuses on a Docker install (the tools
// live in the separate creator-tools container there, which
// the operator starts once), and runs the plan in the
// background with the log the studio polls.
app.post('/api/admin/venues/:id/creator/tools/install', requireAdmin, requireOwner, (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    if (creatorInstallMode() === 'docker') {
        return res.status(400).json({ error: 'This is a Docker install: the Creator tools live in the separate creator-tools container. Start it once with: docker compose --profile creator-tools up -d, then check again. The app never installs tools inside its own container.' });
    }
    const requirements = Creator.checkRequirements(creatorSystemInfo());
    if (!requirements.meetsMinimums) {
        return res.status(400).json({ error: 'This machine does not meet the Creator minimum requirements, so the tools were not installed. ' + Creator.requirementsSummary(requirements), requirements });
    }
    if (creatorInstall && creatorInstall.running) {
        return res.status(409).json({ error: 'A Creator tool install is already running.' });
    }
    const missing = creatorCapabilities().tools.filter(t => !t.available).map(t => t.key);
    if (!missing.length) return res.json({ success: true, install: null, message: 'All Creator tools are already installed.' });
    const steps = Creator.planToolInstall(missing, {
        isRoot: typeof process.getuid === 'function' ? process.getuid() === 0 : false,
        pip: creatorPipKind(),
        venvDir: CREATOR_VENV_DIR,
        venvAvailable: creatorVenvAvailable()
    });
    creatorInstall = {
        running: true, ok: null, error: null, manual: [], log: [],
        startedAt: new Date().toISOString(), finishedAt: null, child: null
    };
    runCreatorInstall(steps);
    res.json({ success: true, install: creatorInstallView() });
});
app.get('/api/admin/venues/:id/creator/tools/install', requireAdmin, requireOwner, (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    res.json({ success: true, install: creatorInstallView() });
});
app.post('/api/admin/venues/:id/creator/jobs', requireAdmin, (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    const url = String((req.body && req.body.url) || '').trim();
    const videoId = Creator.parseYouTubeId(url);
    if (!videoId) return res.status(400).json({ error: 'That does not look like a YouTube link.' });
    const job = {
        id: 'cj-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex'),
        venueId: found.venue.id,
        url, videoId,
        status: 'extracting', step: 'extract', error: null,
        artist: '', title: '', videoTitle: '',
        sourceFile: '', videoFile: '', instrumentalFile: '',
        packageFile: '', packageNote: null, engine: '',
        vocalSkipped: false,
        child: null, cancelled: false, updatedAt: Date.now(),
        createdAt: new Date().toISOString()
    };
    try {
        fs.mkdirSync(creatorJobDir(job.venueId, job.id), { recursive: true });
    } catch (e) {
        return res.status(500).json({ error: 'Could not create the Creator job folder.' });
    }
    creatorJobs.set(job.id, job);
    runCreatorStep(job, 'extract', 'extracting', runCreatorExtraction);
    res.json({ success: true, job: creatorJobView(job) });
});
app.get('/api/admin/venues/:id/creator/jobs/:jobId', requireAdmin, (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    const job = findCreatorJob(req, res, found);
    if (!job) return;
    res.json({ success: true, job: creatorJobView(job) });
});
app.post('/api/admin/venues/:id/creator/jobs/:jobId/remove-vocals', requireAdmin, (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    const job = findCreatorJob(req, res, found);
    if (!job) return;
    if (!job.sourceFile) return res.status(400).json({ error: 'The audio has not been extracted yet.' });
    if (job.step) return res.status(409).json({ error: 'A Creator step is already running for this job.' });
    if (creatorSeparationJobId && creatorSeparationJobId !== job.id) {
        return res.status(409).json({ error: 'Another Creator job is already separating. Vocal removal runs one job at a time.' });
    }
    const engine = String((req.body && req.body.engine) || '').toLowerCase();
    job.engine = engine === 'demucs' || engine === 'mdx' ? engine : creatorDefaultEngine();
    job.vocalSkipped = false;
    runCreatorStep(job, 'separate', 'separating', async (j) => {
        creatorSeparationJobId = j.id;
        try { await runCreatorSeparation(j); }
        finally { if (creatorSeparationJobId === j.id) creatorSeparationJobId = null; }
    });
    res.json({ success: true, job: creatorJobView(job) });
});
// Skip vocal removal: the source is already a karaoke track,
// so the extracted audio IS the instrumental. The studio's
// "Source is already a karaoke track" toggle lands here.
app.post('/api/admin/venues/:id/creator/jobs/:jobId/skip-vocals', requireAdmin, (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    const job = findCreatorJob(req, res, found);
    if (!job) return;
    if (!job.sourceFile) return res.status(400).json({ error: 'The audio has not been extracted yet.' });
    if (job.step) return res.status(409).json({ error: 'A Creator step is already running for this job.' });
    job.instrumentalFile = job.sourceFile;
    job.vocalSkipped = true;
    job.status = 'instrumental-ready';
    job.error = null;
    res.json({ success: true, job: creatorJobView(job) });
    runCreatorPackageStep(job);
});
// Video auto-sync (PR 3 of the Creator stack): for a source
// that is already a karaoke track, sample frames from the
// downloaded video, OCR the on-screen lyrics, and draft the
// timing. The OCR never supplies the words: the server's
// observations are matched against the studio's known lines
// by lib/creator.js (video supplies timing, text supplies
// words). The frame/OCR work is this one boundary: ffmpeg
// samples the lyric region, Tesseract reads each frame; a
// missing binary is the same clear job error as the other
// tools. The shipped boundary reports appearance timing
// only (highlighted is always false): the matcher's
// sweep-preference activates when a boundary supplies
// highlight marks, which needs a colour-analysis pass the
// stock tools here do not provide.
async function sampleOcrObservations(job) {
    const dir = creatorJobDir(job.venueId, job.id);
    if (!job.videoFile) throw new Error('No downloaded video is available for auto-sync (the extraction did not keep one).');
    const framesDir = path.join(dir, 'autosync-frames');
    fs.mkdirSync(framesDir, { recursive: true });
    const fps = 2;
    await runCreatorTool(job, 'ffmpeg', CREATOR_FFMPEG, [
        '-y', '-i', path.join(dir, job.videoFile),
        '-vf', 'fps=' + fps + ',crop=iw:ih*0.6:0:ih*0.4',
        path.join(framesDir, 'frame-%05d.png')
    ]);
    const frames = fs.readdirSync(framesDir).filter(f => /^frame-\d+\.png$/i.test(f)).sort();
    if (!frames.length) throw new Error('ffmpeg sampled no frames from the video.');
    const observations = [];
    for (let i = 0; i < frames.length; i++) {
        const out = await runCreatorTool(job, 'Tesseract', CREATOR_TESSERACT, [
            path.join(framesDir, frames[i]), 'stdout', '--psm', '6'
        ], 60000);
        const lines = out.stdout.split('\n').map(s => s.trim()).filter(Boolean)
            .map(text => ({ text, highlighted: false }));
        observations.push({ t: i / fps, lines });
    }
    return observations;
}
async function runCreatorAutoSync(job, knownText) {
    const observations = await sampleOcrObservations(job);
    job.autoSync = Creator.buildAutoSyncSession(knownText, observations);
}
app.post('/api/admin/venues/:id/creator/jobs/:jobId/auto-sync', requireAdmin, (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    const job = findCreatorJob(req, res, found);
    if (!job) return;
    if (!job.videoFile) return res.status(400).json({ error: 'Auto-sync needs the downloaded video, and this job has none.' });
    if (job.step) return res.status(409).json({ error: 'A Creator step is already running for this job.' });
    const lyrics = String((req.body && req.body.lyrics) || '');
    if (!lyrics.trim()) return res.status(400).json({ error: 'Import or paste the lyrics first: auto-sync times the known lines, it does not read them off the screen.' });
    runCreatorStep(job, 'autosync', 'autosyncing', j => runCreatorAutoSync(j, lyrics));
    res.json({ success: true, job: creatorJobView(job) });
});
app.get('/api/admin/venues/:id/creator/jobs/:jobId/file/:kind', requireAdmin, (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    const job = findCreatorJob(req, res, found);
    if (!job) return;
    const kind = String(req.params.kind || '');
    const rel = kind === 'source' ? job.sourceFile
        : kind === 'instrumental' ? job.instrumentalFile
        : kind === 'package' ? (job.packageFile || job.instrumentalFile) : '';
    if (!rel) return res.status(404).json({ error: 'That file is not ready yet.' });
    const file = path.join(creatorJobDir(job.venueId, job.id), rel);
    if (!fs.existsSync(file)) return res.status(404).json({ error: 'That file is not ready yet.' });
    res.type('audio/mpeg');
    res.sendFile(file);
});
app.delete('/api/admin/venues/:id/creator/jobs/:jobId', requireAdmin, (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    const job = findCreatorJob(req, res, found);
    if (!job) return;
    // PR F rider 4: deleting a job (including the studio
    // closing mid-job) cancels its running tool first, so no
    // orphaned yt-dlp/Demucs process keeps writing into a
    // removed folder.
    destroyCreatorJob(job);
    res.json({ success: true });
});
// Genius lyrics: search answers candidates from the Genius
// API; the lyrics endpoint fetches the picked song page and
// extracts the plain lyrics (lib/creator.js). No token, no
// search: the studio says so and falls back to pasting.
function geniusConfigured() {
    return !!process.env.GENIUS_ACCESS_TOKEN;
}
app.get('/api/admin/venues/:id/creator/genius/search', requireAdmin, async (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    if (!geniusConfigured()) return res.json({ success: true, configured: false, results: [] });
    const q = String(req.query.q || '').trim();
    if (!q) return res.status(400).json({ error: 'A search query is required.' });
    const base = process.env.KARAOKE_GENIUS_API_BASE || 'https://api.genius.com';
    try {
        const r = await fetch(base + '/search?q=' + encodeURIComponent(q), {
            headers: { 'Authorization': 'Bearer ' + process.env.GENIUS_ACCESS_TOKEN }
        });
        if (!r.ok) return res.status(502).json({ error: 'Genius search failed (' + r.status + '). Paste the lyrics instead.' });
        const json = await r.json();
        res.json({ success: true, configured: true, results: Creator.parseGeniusSearch(json) });
    } catch (e) {
        res.status(502).json({ error: 'Genius search could not be reached. Paste the lyrics instead.' });
    }
});
app.post('/api/admin/venues/:id/creator/genius/lyrics', requireAdmin, async (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    const url = String((req.body && req.body.url) || '').trim();
    // The allowlist is Genius itself, plus the configured API
    // base's origin when one is set (deployments fronting the
    // API, and the test suite's fake Genius, serve the song
    // pages from that same origin).
    const apiBase = process.env.KARAOKE_GENIUS_API_BASE || '';
    const baseAllowed = !!apiBase && url.startsWith(apiBase.replace(/\/+$/, '') + '/');
    if (!Creator.isGeniusSongUrl(url) && !baseAllowed) return res.status(400).json({ error: 'That is not a Genius song page link.' });
    try {
        const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (karaoke-request Creator)' } });
        if (!r.ok) return res.status(502).json({ error: 'The Genius page could not be loaded (' + r.status + '). Paste the lyrics instead.' });
        const html = await r.text();
        const lyrics = Creator.extractGeniusLyrics(html);
        if (!lyrics) return res.status(502).json({ error: 'No lyrics were found on that Genius page (the song may be instrumental or not transcribed yet). Paste the lyrics instead.' });
        res.json({ success: true, lyrics });
    } catch (e) {
        res.status(502).json({ error: 'The Genius page could not be reached. Paste the lyrics instead.' });
    }
});
// The lyrics import chain (Bruce amendment, Dec 6 2026;
// LRCLIB first since Dec 7 2026): the import must NOT depend
// on a Genius token existing, and the Genius API never
// returns lyrics TEXT (metadata only), so the first build's
// chain returned nothing for a very popular song. Sources
// run in order and the first usable lyrics win:
//   1. LRCLIB (keyless): /api/get by artist/track, then
//      /api/search. It returns the plain lyrics directly.
//   2. Genius API (only when GENIUS_ACCESS_TOKEN is set):
//      search, then extract from the top hit's song page.
//   3. Token-free web search: DuckDuckGo's HTML endpoint
//      for "<artist> <title> lyrics", known lyrics pages
//      preferred, up to three candidates fetched and
//      extracted before giving up. Genius pages are
//      directly fetchable once the URL is known, token or
//      not, so this often lands on Genius anyway.
//   4. lyrics.ovh, the no-key API, by artist/title.
// Every source failing answers 502 with what was tried; the
// studio then falls back to pasting, so the flow never
// dead-ends on a missing token and no setup is required.
// KARAOKE_LRCLIB_BASE / KARAOKE_LYRICS_SEARCH_BASE /
// KARAOKE_LYRICS_OVH_BASE override the endpoints
// (deployments and tests).
function lyricsFetchOpts(headers) {
    const opts = { headers: headers || {} };
    try { opts.signal = AbortSignal.timeout(15000); } catch (e) {}
    return opts;
}
async function fetchLyricsText(url, headers) {
    try {
        const r = await fetch(url, lyricsFetchOpts(headers));
        if (!r.ok) return '';
        return await r.text();
    } catch (e) {
        return '';
    }
}
async function fetchLyricsChain(artist, title) {
    const tried = [];
    const q = (artist + ' ' + title).trim();
    const ua = { 'User-Agent': 'Mozilla/5.0 (karaoke-request Creator)' };
    tried.push('lrclib');
    try {
        const lrclibBase = String(process.env.KARAOKE_LRCLIB_BASE || 'https://lrclib.net').replace(/\/+$/, '');
        const getUrl = lrclibBase + '/api/get?artist_name=' + encodeURIComponent(artist) + '&track_name=' + encodeURIComponent(title);
        const r = await fetch(getUrl, lyricsFetchOpts(ua));
        if (r.ok) {
            const lyrics = Creator.parseLrclibLyrics(await r.json().catch(() => null));
            if (Creator.lyricsUsable(lyrics)) {
                return { lyrics, source: 'lrclib', sourceUrl: '', tried };
            }
        }
        const searchUrl = lrclibBase + '/api/search?track_name=' + encodeURIComponent(title)
            + (artist ? '&artist_name=' + encodeURIComponent(artist) : '');
        const r2 = await fetch(searchUrl, lyricsFetchOpts(ua));
        if (r2.ok) {
            const lyrics = Creator.parseLrclibLyrics(await r2.json().catch(() => null));
            if (Creator.lyricsUsable(lyrics)) {
                return { lyrics, source: 'lrclib', sourceUrl: '', tried };
            }
        }
    } catch (e) {}
    if (geniusConfigured()) {
        tried.push('genius-api');
        try {
            const base = process.env.KARAOKE_GENIUS_API_BASE || 'https://api.genius.com';
            const r = await fetch(base + '/search?q=' + encodeURIComponent(q),
                lyricsFetchOpts({ 'Authorization': 'Bearer ' + process.env.GENIUS_ACCESS_TOKEN }));
            if (r.ok) {
                const results = Creator.parseGeniusSearch(await r.json());
                if (results.length) {
                    const html = await fetchLyricsText(results[0].url, ua);
                    const lyrics = html ? Creator.extractLyricsFromPage(html) : '';
                    if (Creator.lyricsUsable(lyrics)) {
                        return { lyrics, source: 'genius-api', sourceUrl: results[0].url, tried };
                    }
                }
            }
        } catch (e) {}
    }
    tried.push('web-search');
    try {
        const searchBase = process.env.KARAOKE_LYRICS_SEARCH_BASE || 'https://html.duckduckgo.com/html/';
        const html = await fetchLyricsText(searchBase + '?q=' + encodeURIComponent(q + ' lyrics'), ua);
        if (html) {
            let searchOrigin = '';
            try { searchOrigin = new URL(searchBase).origin; } catch (e) {}
            const ranked = Creator.rankLyricsCandidates(Creator.parseSearchResults(html));
            // Only known lyrics hosts are fetched, plus (when
            // a custom search base is configured) pages on
            // that base's own origin: the server must not
            // become a general fetcher for arbitrary results.
            const allowed = ranked.filter(u => Creator.isLyricsHostUrl(u) || (searchOrigin && u.startsWith(searchOrigin + '/')));
            let fetched = 0;
            for (const u of allowed) {
                if (fetched >= 3) break;
                fetched++;
                const page = await fetchLyricsText(u, ua);
                if (!page) continue;
                const lyrics = Creator.extractLyricsFromPage(page);
                if (Creator.lyricsUsable(lyrics)) {
                    let host = u;
                    try { host = new URL(u).hostname; } catch (e) {}
                    return { lyrics, source: 'web:' + host, sourceUrl: u, tried };
                }
            }
        }
    } catch (e) {}
    tried.push('lyrics.ovh');
    try {
        const ovhBase = process.env.KARAOKE_LYRICS_OVH_BASE || 'https://api.lyrics.ovh';
        const r = await fetch(ovhBase + '/v1/' + encodeURIComponent(artist) + '/' + encodeURIComponent(title), lyricsFetchOpts(ua));
        if (r.ok) {
            const j = await r.json();
            const lyrics = String((j && j.lyrics) || '').trim();
            if (Creator.lyricsUsable(lyrics)) {
                return { lyrics, source: 'lyrics.ovh', sourceUrl: '', tried };
            }
        }
    } catch (e) {}
    return { lyrics: '', source: '', sourceUrl: '', tried };
}
app.post('/api/admin/venues/:id/creator/lyrics/fetch', requireAdmin, async (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    const artist = String((req.body && req.body.artist) || '').trim().slice(0, 200);
    const title = String((req.body && req.body.title) || '').trim().slice(0, 200);
    if (!artist && !title) return res.status(400).json({ error: 'Artist and title are needed to search for lyrics.' });
    const out = await fetchLyricsChain(artist, title);
    if (!out.lyrics) {
        return res.status(502).json({
            error: 'The lyrics could not be fetched from any source. Paste them in instead.',
            tried: out.tried
        });
    }
    res.json({ success: true, lyrics: out.lyrics, source: out.source, sourceUrl: out.sourceUrl, tried: out.tried });
});

// Chunked library-backup upload, same pattern as the catalog.
// The backup is the engine's full library (metadata only, no
// files); restoring it is the recovery path when the browser's
// IndexedDB library is lost. Body: { chunk, totalChunks,
// library: [...], libraryVersion }.
app.post('/api/admin/venues/:id/player-backup', requireAdmin, (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    const body = req.body || {};
    const chunk = parseInt(body.chunk);
    const totalChunks = parseInt(body.totalChunks);
    const version = parseInt(body.libraryVersion) || 0;
    if (isNaN(chunk) || chunk < 0 || chunk >= UPLOAD_MAX_CHUNKS ||
        isNaN(totalChunks) || totalChunks < 1 || totalChunks > UPLOAD_MAX_CHUNKS ||
        chunk >= totalChunks || !Array.isArray(body.library) || body.library.length > UPLOAD_CHUNK_RECORDS) {
        return res.status(400).json({ error: 'Bad backup chunk: chunk/totalChunks out of range or too many records.' });
    }
    const dir = uploadDir(found.venue.id, 'backup', version);
    try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, `chunk-${chunk}.json`), JSON.stringify(body.library));
    } catch (e) {
        return res.status(500).json({ error: 'Could not store the backup chunk.' });
    }
    if (chunk !== totalChunks - 1) return res.json({ success: true, received: chunk + 1, totalChunks });
    const all = [];
    for (let i = 0; i < totalChunks; i++) {
        const f = path.join(dir, `chunk-${i}.json`);
        if (!fs.existsSync(f)) {
            return res.status(400).json({ error: `Backup chunk ${i} is missing. Re-send the upload.` });
        }
        try {
            const part = JSON.parse(fs.readFileSync(f, 'utf8'));
            if (!Array.isArray(part)) throw new Error('chunk is not an array');
            all.push(...part);
        } catch (e) {
            return res.status(400).json({ error: `Backup chunk ${i} is unreadable. Re-send the upload.` });
        }
    }
    const cleaned = cleanLibraryBackup(all);
    // Library convergence (Ken v3.9.67 P1 #2): a full snapshot
    // is the player's local library, which cannot contain a
    // record published server-side after that player last
    // adopted one (a Creator save while the player was already
    // open, or while it was offline). Blindly replacing the
    // server file with the snapshot erased such a record even
    // though every write reported success, while its files and
    // its songbook entry survived. So: a record in the current
    // server file that carries the serverUpsertedAt provenance
    // stamp and is ABSENT from the snapshot is preserved
    // (appended, in server-file order). A record the snapshot
    // does carry wins as-is, except that a stamped id keeps
    // its stamp when the snapshot's copy has lost it (the
    // player adopted the record before the stamp existed
    // locally), so provenance is never lost going forward.
    // Records that only ever lived in snapshots carry no
    // stamp, so a snapshot that drops one still removes it:
    // the snapshot stays authoritative for its own records.
    // The merge reads the EFFECTIVE library (base + journal):
    // a record published into the journal since the base file
    // was written carries the same provenance and is preserved
    // (or stamp-matched) exactly as if it were in the file.
    const existing = loadEffectivePlayerBackup(found.venue);
    const preserved = [];
    if (existing && Array.isArray(existing.library)) {
        const snapshotById = new Map(cleaned.map(t => [String(t.id || ''), t]));
        for (const old of existing.library) {
            if (!old || !old.serverUpsertedAt || !old.id) continue;
            const inSnapshot = snapshotById.get(String(old.id));
            if (inSnapshot) {
                if (!inSnapshot.serverUpsertedAt) inSnapshot.serverUpsertedAt = old.serverUpsertedAt;
            } else {
                preserved.push(old);
                cleaned.push(old);
            }
        }
    }
    saveJson(playerBackupFile(found.venue.id), {
        venueId: found.venue.id,
        venueCode: found.venue.code || '',
        updatedAt: new Date().toISOString(),
        libraryVersion: version,
        count: cleaned.length,
        library: cleaned
    });
    // The snapshot supersedes the delta journal: every
    // journaled change is either in the snapshot or was
    // preserved into it by the merge above, so the journal
    // starts over empty.
    try { fs.rmSync(playerJournalFile(found.venue.id), { force: true }); } catch (e) {}
    // A snapshot that already carries a queued upsert's id has
    // adopted that record (or a newer copy of it), so its
    // pending delivery is done; preserved records stay queued
    // until the player acks them through the inbox.
    if (preserved.length || (existing && Array.isArray(existing.library))) {
        const state = loadPlayerState(found.venue);
        if (Array.isArray(state.pendingLibraryUpserts) && state.pendingLibraryUpserts.length) {
            const preservedIds = new Set(preserved.map(t => String(t.id)));
            const kept = state.pendingLibraryUpserts.filter(r => r && preservedIds.has(String(r.id || '')));
            if (kept.length !== state.pendingLibraryUpserts.length) {
                state.pendingLibraryUpserts = kept;
                savePlayerState(state);
            }
        }
    }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
    res.json({ success: true, count: cleaned.length, preserved: preserved.length, preservedTracks: preserved });
});

// v3.9.44: fill in one track's duration in the stored library
// backup, from the length the player measured when it loaded
// the track. The XML only carries duration_ms for ~11,500 of
// 373,368 tracks, so most records sit at -1 and the dashboard
// Time column is blank for them; the player fills them in one
// at a time as tracks are played, instead of a full re-import
// (an ~8 hour job) or a full backup re-upload. Only a record
// whose stored duration is unknown is touched, and only with
// a measured duration, so a later fill can never clobber a
// known value and a bogus value can never land. The fill is
// journaled (see the library journal above): the journal's
// mtime changes on save, so the picker's search cache (keyed
// by the base and journal mtimes) picks the new value up on
// the next search. Body: { trackId, durationMs }.
app.post('/api/admin/venues/:id/player-backup-duration', requireAdmin, (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    const body = req.body || {};
    const trackId = String(body.trackId || '');
    const durationMs = parseInt(body.durationMs, 10);
    if (!trackId || trackId.length > 100 || isNaN(durationMs) || durationMs <= 0 || durationMs > 86400000) {
        return res.status(400).json({ error: 'Bad duration update: trackId and a durationMs of 1..86400000 are required.' });
    }
    // Delta sync: the fill lands in the library journal, not
    // the base file. The lookup reads the effective library
    // through the search cache (base + journal, kept current
    // by both files' mtimes), so the fill-only-when-unknown
    // rule is checked against the same values the pickers
    // see, and the base file is never loaded or rewritten
    // for one track's duration.
    const cached = cachedLibraryBackup(found.venue);
    if (!cached) return res.status(404).json({ error: 'No library backup yet for this venue.' });
    const track = cached.library.find(t => String(t.id || '') === trackId);
    if (!track) return res.status(404).json({ error: 'Track not in the library backup.' });
    const existing = parseInt(track.durationMs, 10);
    if (!isNaN(existing) && existing > 0) return res.json({ success: true, updated: false, durationMs: existing });
    const journal = loadPlayerJournal(found.venue);
    journalFillDuration(journal, trackId, durationMs);
    savePlayerJournal(found.venue, journal);
    schedulePlayerJournalCompaction(found.venue);
    res.json({ success: true, updated: true, durationMs });
});

// Dec 5, 2026 (one server library file): upsert ONE track
// record into the stored library file, the write-through
// companion to player-backup-duration. The full backup upload
// is a 373k-record chunked transfer that the player defers
// while a song is playing, so a library edit made mid-show
// (Edit Track, a manual or detected BPM/Key save, a
// corrupted-zip mark, an Add to Karaoke Track DB commit)
// used to reach the server file, and therefore the other
// side's picker, only whenever the next full push ran.
// Bruce's ruling is that both pickers read this one file, so
// the player now writes each changed record through at once
// with this endpoint: the record is cleaned with the same
// cleaner the full upload uses, replaced in place when its
// id is already in the library (library order is search
// order, so an edit must not move the row), and appended when
// it is new. Delta sync: the record lands in the library
// JOURNAL, not the base file (this endpoint used to load and
// re-save the whole 262 MB file for one record). The
// journal's mtime changes on save, so the picker's search
// cache (keyed by the base and journal mtimes) picks the
// change up on the very next search from either side, and
// the merge preserves the in-place/append order above. Like
// the duration endpoint, a venue with no library file yet
// gets a 404: the first full backup upload creates the file,
// and the player's dirty flag keeps the change for that
// upload. Body: { track: {...} }.
app.post('/api/admin/venues/:id/player-backup-track', requireAdmin, (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    const body = req.body || {};
    const raw = (body.track && typeof body.track === 'object') ? body.track : null;
    const trackId = raw ? String(raw.id || '') : '';
    if (!raw || !trackId || trackId.length > 100) {
        return res.status(400).json({ error: 'Bad track update: a track object with an id is required.' });
    }
    if (!fs.existsSync(playerBackupFile(found.venue.id))) {
        return res.status(404).json({ error: 'No library backup yet for this venue.' });
    }
    const record = cleanLibraryBackupRecord(raw);
    // Library convergence provenance: every record published
    // through this endpoint is stamped server-side, so a later
    // full snapshot from a player that never saw it preserves
    // it instead of erasing it (see the player-backup merge),
    // and the record is queued for delivery to the linked
    // player through its inbox poll, so an already-open player
    // can find, attach, and play it without a reload.
    record.serverUpsertedAt = new Date().toISOString();
    // created is judged against the effective library (base +
    // journal) through the search cache, so it stays exact
    // (an existing id replaces in place, a new id appends)
    // without loading the base file for one record.
    const cached = cachedLibraryBackup(found.venue);
    const created = !(cached && cached.idSet && cached.idSet.has(trackId));
    const journal = loadPlayerJournal(found.venue);
    journalUpsertRecord(journal, record);
    savePlayerJournal(found.venue, journal);
    queueLibraryUpsert(found.venue, record);
    schedulePlayerJournalCompaction(found.venue);
    res.json({ success: true, created, count: cached ? cached.library.length + (created ? 1 : 0) : undefined });
});

// Delta library sync: the player's routine backup traffic.
// The player tracks the records it changed since its last
// acknowledged sync (its dirty set) and pushes ONLY those:
// { upserts: [records], deletes: [ids], libraryVersion }.
// Each upsert is cleaned and provenance-stamped exactly like
// a player-backup-track publish and queued for delivery to
// linked players; deletes become journal tombstones. All of
// it lands in the venue's library journal (see the journal
// block above): the 262 MB base file is neither loaded nor
// rewritten, so a sync of a handful of records costs a small
// file write instead of a whole-library parse and rewrite.
// Batches are idempotent (upserts replace by id, tombstones
// repeat harmlessly), so a partially delivered batch is safe
// to re-send whole. A venue with no base backup yet gets a
// 404 with needsFullBackup, so the player falls back to the
// chunked full snapshot push, which stays the first-sync,
// recovery and manual path.
app.post('/api/admin/venues/:id/player-backup-delta', requireAdmin, (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    const body = req.body || {};
    const upserts = body.upserts === undefined ? [] : body.upserts;
    const deletes = body.deletes === undefined ? [] : body.deletes;
    if (!Array.isArray(upserts) || upserts.length > UPLOAD_CHUNK_RECORDS ||
        !Array.isArray(deletes) || deletes.length > UPLOAD_CHUNK_RECORDS) {
        return res.status(400).json({ error: 'Bad backup delta: upserts and deletes must be arrays of at most ' + UPLOAD_CHUNK_RECORDS + ' entries.' });
    }
    if (!fs.existsSync(playerBackupFile(found.venue.id))) {
        return res.status(404).json({ error: 'No library backup yet for this venue.', needsFullBackup: true });
    }
    const journal = loadPlayerJournal(found.venue);
    const published = [];
    let skipped = 0;
    for (const raw of upserts) {
        const record = cleanLibraryBackupRecord(raw);
        if (!record.id) { skipped++; continue; }
        record.serverUpsertedAt = new Date().toISOString();
        journalUpsertRecord(journal, record);
        published.push(record);
    }
    let deleted = 0;
    for (const rawId of deletes) {
        const id = String(rawId || '').slice(0, 100);
        if (!id) { skipped++; continue; }
        journalDeleteRecord(journal, id);
        deleted++;
    }
    if (published.length || deleted) savePlayerJournal(found.venue, journal);
    if (published.length) queueLibraryUpserts(found.venue, published);
    res.json({
        success: true,
        applied: published.length,
        deleted,
        skipped,
        journalEntries: playerJournalEntryCount(journal)
    });
    if (playerJournalEntryCount(journal) > LIBRARY_JOURNAL_MAX_ENTRIES) {
        schedulePlayerJournalCompaction(found.venue);
    }
});

// Fetch the stored library backup (null when none exists yet).
// The browser player restores from this when its local library
// is lost. The response is the EFFECTIVE library: the base
// file with the delta journal applied (upserts replace by id,
// tombstones remove), in the base file's shape, so a restore
// loses nothing that only ever reached the journal.
app.get('/api/admin/venues/:id/player-backup', requireAdmin, (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    res.json(loadEffectivePlayerBackup(found.venue) || { library: null });
});

// --- ADMIN: player link management (the venue must belong to
// the caller's own host state, else 404, like every other venue
// endpoint) ---
function ownPlayerVenue(req, res) {
    const h = req.hostEntry;
    const venue = h.state.venues.find(v => String(v.id) === String(req.params.id));
    if (!venue) { res.status(404).json({ error: 'Venue not found' }); return null; }
    return { h, venue };
}

// Turn the browser player off for a venue (v3.9). Singer
// requests go back to the local inbox and the dashboard stops
// queueing player commands for it. The mirrored catalog and the
// player state files stay on disk (the singer search falls back
// to the shared library while no catalog is mirrored); opening
// the player again and syncing turns it back on. The disable is
// recorded as its own marker (browserPlayerDisabled) because
// the read paths derive "on" from the state file's existence
// (see browserPlayerOn): without the marker, a disabled venue
// whose file is still on disk would read as on. The next sync
// clears the marker.
app.post('/api/admin/venues/:id/player-disable', requireAdmin, (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    found.venue.browserPlayer = false;
    found.venue.browserPlayerDisabled = true;
    delete found.venue.playerTokenHash;
    saveHost(found.h.accountId);
    res.json({ success: true, browserPlayer: false });
});

// The synced player state for one venue (empty defaults when the
// player has never synced). `browserPlayer` is whether the browser
// player is on for this venue (derived from the shared queue file
// when the persisted flag is missing; see browserPlayerOn); the
// player is "online" when it has synced within the dashboard's
// offline window.
app.get('/api/admin/venues/:id/player', requireAdmin, (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    const state = loadPlayerState(found.venue);
    res.json({
        browserPlayer: browserPlayerOn(found.venue, found.h.accountId),
        lastSeen: state.lastSeen,
        // PR 2: fresh-heartbeat presence + per-venue show mode
        // for the dashboard (presence never reads the sticky
        // browserPlayer flag).
        ...showModeView(state),
        queue: state.queue,
        nowPlaying: state.nowPlaying,
        pitch: state.pitch,
        currentRotation: state.currentRotation,
        sung: state.sung,
        pendingRequests: state.pendingRequests,
        pendingCommands: state.pendingCommands,
        // v3.9.17: a Change file tap in the player (and the
        // songbook state) for the dashboard to act on.
        pendingChangeFile: state.pendingChangeFile || null,
        ...playerCatalogMetadata(found.venue),
        fillerOn: !!state.fillerOn,
        fillerPlaying: !!state.fillerPlaying,
        playbackState: state.playbackState || 'idle',
        playbackTitle: state.playbackTitle || '',
        playbackArtist: state.playbackArtist || '',
        playbackSinger: state.playbackSinger || '',
        fillerSource: state.fillerSource || 'local',
        autoMusic: state.autoMusic !== undefined ? !!state.autoMusic : true,
        fillerVolume: state.fillerVolume !== undefined ? state.fillerVolume : 0.5,
        fillerStatus: state.fillerStatus || '',
        fillerFolderName: state.fillerFolderName || '',
        spotifyLinked: !!state.spotifyLinked,
        spotifyPlaylistId: state.spotifyPlaylistId || '',
        spotifyPlaylists: Array.isArray(state.spotifyPlaylists) ? state.spotifyPlaylists : [],
        ...playerBackupMetadata(found.venue)
    });
});

// PR 2 of the queue redesign: per-venue show mode, stored
// server-side in the venue's player state. GET reports the
// mode plus fresh-heartbeat presence; POST sets the mode
// ('player', 'dashboard', or ''/'unset' to unset it).
// Explicitly setting the mode (any value) re-arms the
// one-time no-player prompt: choosing a mode is the host
// setting up a show, so a latch left over from an earlier
// show must not suppress the new show's prompt. The prompt's
// own answer goes through the show-prompt endpoint, not
// this one, so answering never re-arms what it just set.
app.get('/api/admin/venues/:id/show-mode', requireAdmin, (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    const state = loadPlayerState(found.venue);
    res.json({ success: true, ...showModeView(state) });
});
app.post('/api/admin/venues/:id/show-mode', requireAdmin, (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    const raw = (req.body && typeof req.body.showMode === 'string') ? req.body.showMode : (req.body ? req.body.mode : undefined);
    if (raw !== '' && raw !== 'unset' && raw !== 'player' && raw !== 'dashboard') {
        return res.status(400).json({ error: 'showMode must be "player", "dashboard", or "" (unset).' });
    }
    const state = loadPlayerState(found.venue);
    state.showMode = normalizeShowMode(raw);
    state.showPromptLatched = false;
    savePlayerState(state);
    res.json({ success: true, ...showModeView(state) });
});
// PR 2: the one-time no-player prompt's latch + answer.
// POST { choice: 'shown' } only latches (the dashboard showed
// the prompt, so it never fires again this unset period);
// 'yes' latches and sets dashboard-only mode; 'no' latches
// and sets built-in player mode.
app.post('/api/admin/venues/:id/show-prompt', requireAdmin, (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    const choice = (req.body && typeof req.body.choice === 'string') ? req.body.choice : '';
    if (choice !== 'shown' && choice !== 'yes' && choice !== 'no') {
        return res.status(400).json({ error: 'choice must be "shown", "yes", or "no".' });
    }
    const state = loadPlayerState(found.venue);
    state.showPromptLatched = true;
    if (choice === 'yes') state.showMode = 'dashboard';
    else if (choice === 'no') state.showMode = 'player';
    savePlayerState(state);
    res.json({ success: true, ...showModeView(state) });
});

// v3.9.17: cached parsed library backup per venue, keyed by
// file mtime, so the dashboard track picker can search the full
// library without re-reading and re-parsing a large JSON file on
// every keystroke. The folded artist/title are precomputed once
// per backup, so each search is plain string comparisons.
// Dec 5, 2026: the player's change-track picker queries this
// same endpoint now (one server library file for both
// pickers), and the per-track write-through endpoint
// (player-backup-track) bumps the file's mtime on every edit,
// so the cache invalidation below covers both sides.
// Delta sync: the cache is now keyed by the base file's mtime
// AND the journal's mtime, and the cached library is the
// EFFECTIVE library (base + journal). A journal write (a
// per-track edit, a duration fill, a delta sync) invalidates
// the entry, but the rebuild re-applies the small journal onto
// the already-parsed base array the entry keeps, so an edit
// shows in the next search from either side without re-reading
// or re-parsing the 262 MB base file.
const librarySearchCache = {};
function cachedLibraryBackup(venue) {
    const file = playerBackupFile(venue.id);
    let mtime = 0;
    try { mtime = fs.statSync(file).mtimeMs; } catch (e) { delete librarySearchCache[venue.id]; return null; }
    let journalMtime = 0;
    try { journalMtime = fs.statSync(playerJournalFile(venue.id)).mtimeMs; } catch (e) {}
    const hit = librarySearchCache[venue.id];
    if (hit && hit.mtime === mtime && hit.journalMtime === journalMtime) return hit;
    const journal = loadPlayerJournal(venue);
    let baseLibrary = null;
    let baseUpdatedAt = null;
    if (hit && hit.mtime === mtime && Array.isArray(hit.baseLibrary)) {
        baseLibrary = hit.baseLibrary;
        baseUpdatedAt = hit.baseUpdatedAt;
    } else {
        const saved = loadPlayerBackup(venue);
        if (!saved) { delete librarySearchCache[venue.id]; return null; }
        baseLibrary = Array.isArray(saved.library) ? saved.library : [];
        baseUpdatedAt = saved.updatedAt || null;
    }
    const lib = applyPlayerJournal(baseLibrary, journal);
    const folds = lib.map(t => ({
        foldArtist: foldText(t.artist),
        foldTitle: foldText(t.title),
        lowerTitle: String(t.title || '').trim().toLowerCase()
    }));
    const entry = {
        mtime,
        journalMtime,
        baseLibrary,
        baseUpdatedAt,
        library: lib,
        folds,
        idSet: new Set(lib.map(t => String(t.id || ''))),
        updatedAt: (journal.updatedAt && String(journal.updatedAt) > String(baseUpdatedAt || '')) ? journal.updatedAt : baseUpdatedAt
    };
    librarySearchCache[venue.id] = entry;
    return entry;
}

// v3.9.17: dashboard track picker search. Searches the server's
// library backup (the full library; the 200k cap is gone, so no
// track is unsearchable) and the host picks a karaoke track in
// the dashboard. Two modes:
//   mode=versions&artist=&title=  exact versions (same artist,
//     same title or title + parenthetical tag), mirroring the
//     player's findVersions, with the singer's trackId first.
//   q=  free-text manual search: every folded term in the folded
//     artist + title, mirroring the player's searchVersions.
// Both exclude missing files, KCP streaming (ostatus 1) and
// audio-only tracks, and cap at 50 rows. Each row carries the
// picker columns: artist, title, album (lyrxAlbum), key
// (lyrxPitchKey), timeMs (durationMs, -1 when unknown), plus
// trackId, kind, and the file name.
app.get('/api/admin/venues/:id/library-search', requireAdmin, (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    const cached = cachedLibraryBackup(found.venue);
    if (!cached) return res.json({ total: 0, items: [], backup: false });
    const lib = cached.library;
    const folds = cached.folds;
    const limit = 50;
    const playable = t => !t.missing && String(t.ostatus || '') !== '1' && String(t.kind || '') !== 'audio';
    const row = t => ({
        trackId: String(t.id || ''),
        artist: String(t.artist || ''),
        title: String(t.title || ''),
        album: String(t.lyrxAlbum || ''),
        key: String(t.lyrxPitchKey || ''),
        // The key's mode rides the row too, so both pickers
        // can render a minor key ('Bm') instead of the bare
        // tonic ('B'); '' when the record carries no mode.
        keyMode: (t.keyMode === 'minor' || t.keyMode === 'major') ? t.keyMode : '',
        timeMs: (t.durationMs === undefined || t.durationMs === null) ? -1 : (isNaN(parseInt(t.durationMs)) ? -1 : parseInt(t.durationMs)),
        kind: String(t.kind || ''),
        fileName: String(t.lyrxPath || '').split('/').filter(Boolean).pop() || '',
        // v3.9.57: the corrupted-zip mark from the library
        // record (set by the player when a load or prefetch
        // found the zip unopenable/unreadable); the picker
        // shows it as a badge. Marking only: the row stays
        // pickable.
        corrupted: !!t.corrupted,
        corruptedReason: t.corrupted ? String(t.corrupted.reason || '') : '',
        // The verdict kind ('unsupported-compression', or ''
        // for a genuine corruption): the pickers badge the two
        // differently, because an unsupported file may be fine.
        corruptedKind: t.corrupted ? String(t.corrupted.kind || '') : '',
        // The mark's timestamps ride the row too, so a picker
        // Recheck that has to seed its local record from the
        // row preserves when the track was first marked and
        // when it was last rechecked, instead of restamping
        // the mark as new.
        corruptedAt: t.corrupted ? String(t.corrupted.at || '') : '',
        corruptedLastCheckedAt: t.corrupted ? String(t.corrupted.lastCheckedAt || '') : ''
    });
    if (String(req.query.mode || 'search') === 'versions') {
        const artist = String(req.query.artist || '');
        const title = String(req.query.title || '');
        const preferredTrackId = String(req.query.trackId || '');
        const a = foldText(artist);
        const t = foldText(title);
        if (!a || !t) return res.json({ total: lib.length, items: [], backup: true });
        const rawT = title.trim().toLowerCase();
        const base = rawT.replace(/\s*\([^)]*\)$/, '');
        const roots = base === rawT ? [rawT] : [rawT, base];
        const baseFold = foldText(base);
        const foldRoots = baseFold === t ? [t] : [t, baseFold];
        const out = [];
        for (let i = 0; i < lib.length; i++) {
            const track = lib[i];
            if (folds[i].foldArtist !== a) continue;
            const tt = folds[i].lowerTitle;
            const tf = folds[i].foldTitle;
            const hit = foldRoots.some(r => tf === r) ||
                roots.some(r => tt === r || (tt.startsWith(r + ' (') && tt.endsWith(')')));
            if (!hit) continue;
            if (!playable(track)) continue;
            out.push(track);
        }
        out.sort((x, y) => {
            if (preferredTrackId) {
                const xp = String(x.id) === preferredTrackId;
                const yp = String(y.id) === preferredTrackId;
                if (xp && !yp) return -1;
                if (yp && !xp) return 1;
            }
            const byTitle = String(x.title || '').localeCompare(String(y.title || ''));
            if (byTitle) return byTitle;
            return String(x.id || '').localeCompare(String(y.id || ''));
        });
        return res.json({ total: lib.length, items: out.slice(0, limit).map(row), backup: true });
    }
    const terms = foldText(String(req.query.q || '')).split(/\s+/).filter(Boolean);
    if (!terms.length) return res.json({ total: lib.length, items: [], backup: true });
    const out = [];
    for (let i = 0; i < lib.length; i++) {
        const track = lib[i];
        if (!playable(track)) continue;
        const hay = folds[i].foldArtist + ' ' + folds[i].foldTitle;
        if (terms.every(term => hay.indexOf(term) !== -1)) {
            out.push(track);
            if (out.length >= limit) break;
        }
    }
    return res.json({ total: lib.length, items: out.map(row), backup: true });
});

// --- Legacy history references --------------------------------
// History entries written before the attach-based history
// (v3.9.56) recorded a performance, not an attach: the sung
// item's trackId and file path travelled onto the entry when
// the build had them, but some entries carry the file path
// ONLY (the reference is the path, no trackId), and an older
// entry's trackId can be in a form the current library no
// longer mints (the LYRX id used to come from the file name
// when the XML carried no id attribute, and the reverse).
// The remembered-pick lookup reads trackId alone, so those
// entries silently stopped resolving even though they name
// the exact file the singer sang from (Bruce's live report,
// Dec 6, 2026: Becky's Shiny arrived unattached while
// Jordan's Bop, recorded by the current build, attached).
// The helpers below resolve a stored file path back to the
// venue library's current track record, so the load-time
// normalizer can upgrade old entries in place and the
// insert-time resolution can use the path directly.
function isPlayableLibraryTrack(t) {
    return !!t && !t.missing && String(t.ostatus || '') !== '1' && String(t.kind || '') !== 'audio';
}
// Path indexes over the venue's server library file, built
// once per library version (the cachedLibraryBackup cache
// entry is keyed by the file's mtime, so the index rides it).
function libraryPathIndex(venue) {
    const cached = cachedLibraryBackup(venue);
    if (!cached) return null;
    if (cached.pathIndex) return cached.pathIndex;
    const byPath = new Map();
    const byBase = new Map();
    for (const t of cached.library) {
        const p = String((t && t.lyrxPath) || '');
        if (!p) continue;
        if (!byPath.has(p)) byPath.set(p, t);
        const base = p.split(/[\\/]/).pop().toLowerCase();
        if (!byBase.has(base)) byBase.set(base, []);
        byBase.get(base).push(t);
    }
    cached.pathIndex = { byPath, byBase };
    return cached.pathIndex;
}
// Resolve a stored file path to a library track: an exact
// lyrxPath match, else a UNIQUE basename match (karaoke
// files move between folders when a drive is reorganized;
// two tracks sharing a basename is not a resolution, it is
// a guess, so it returns null). Null when nothing matches.
function libraryTrackByPath(venue, filePath) {
    if (!venue || !filePath) return null;
    const idx = libraryPathIndex(venue);
    if (!idx) return null;
    const p = String(filePath);
    if (idx.byPath.has(p)) return idx.byPath.get(p);
    const base = p.split(/[\\/]/).pop().toLowerCase();
    const hits = idx.byBase.get(base) || [];
    return hits.length === 1 ? hits[0] : null;
}
// Read-time upgrade of legacy history entries: for every
// entry that carries a file path, when its trackId is
// missing or names no track in the entry's venue library,
// resolve the path and stamp the current trackId onto the
// entry. Entries whose path resolves to nothing keep their
// stored reference untouched (the insert-time path reports
// those, see resolveAutoAttach). Returns true when any
// entry changed (the caller saves).
function normalizeHistoryEntries(state, history) {
    if (!Array.isArray(history) || !history.length) return false;
    const venues = (state && Array.isArray(state.venues)) ? state.venues : [];
    let changed = false;
    for (const e of history) {
        if (!e || !e.filePath) continue;
        const venue = venues.find(v => String(v.id) === String(e.venueId));
        if (!venue) continue;
        const cached = cachedLibraryBackup(venue);
        if (!cached) continue;
        if (e.trackId && cached.library.some(t => String(t.id || '') === String(e.trackId))) continue;
        const track = libraryTrackByPath(venue, e.filePath);
        if (track && track.id && String(track.id) !== String(e.trackId || '')) {
            e.trackId = String(track.id).slice(0, 100);
            changed = true;
        }
    }
    return changed;
}
// Run the legacy upgrade once per host per server run, the
// first time the history is read for an attach decision
// (rememberedPickFor / rememberedFileRefFor are the choke
// point every attach path passes through). It cannot run at
// loadHost time: hosts are loaded during the startup venue
// index rebuild, before the players/ paths and library
// caches this reads exist. If no venue library is on disk
// yet the pass stays unspent, so a later read (after the
// player first uploads its library) still gets its chance;
// the insert-time resolution covers the gap either way.
function ensureHistoryNormalized(h) {
    if (!h || h.historyNormalized) return;
    const venues = (h.state && Array.isArray(h.state.venues)) ? h.state.venues : [];
    const anyLibrary = venues.some(v => !!cachedLibraryBackup(v));
    if (!anyLibrary) return;
    if (normalizeHistoryEntries(h.state, h.history)) saveHost(h.accountId);
    h.historyNormalized = true;
}
// The most recent history entry for one singer+song that
// carries a FILE PATH reference (with or without a trackId),
// for the insert-time resolution in resolveAutoAttach: the
// path is the reference the older builds stored, and it can
// still name the exact file when the entry's trackId is
// absent or stale. Credit-tolerant in the same two tiers as
// rememberedPickFor (exact artist credit first, then the
// singer's own entry for the same title under any credit).
function rememberedFileRefFor(h, name, initials, artist, title) {
    ensureHistoryNormalized(h);
    const nameLower = String(name || '').trim().toLowerCase();
    const initialsUpper = String(initials || '').trim().toUpperCase();
    const hist = h.history || [];
    let best = null;
    let bestStamp = '';
    let bestTier = 2;
    for (let i = hist.length - 1; i >= 0; i--) {
        const x = hist[i];
        if (!x || !x.filePath) continue;
        if (String(x.name || '').trim().toLowerCase() !== nameLower) continue;
        if (initialsUpper && x.initials && String(x.initials).toUpperCase() !== initialsUpper) continue;
        if (!sameSongTitle(x.title, title)) continue;
        const tier = foldText(x.artist) === foldText(artist) ? 1 : 2;
        const stamp = String(x.updatedAt || x.sungAt || '');
        if (!best || tier < bestTier || (tier === bestTier && stamp >= bestStamp)) {
            best = x; bestStamp = stamp; bestTier = tier;
        }
    }
    return best;
}

// v3.9.42: the most recent history entry with a trackId for one
// singer+song (the v3.9.11 remembered pick). The /remembered-pick
// endpoint and the add-from-history / send-to-player routes share
// it, so a history add the dashboard did not attach a track to
// still reuses the exact file the singer sang last time.
// Returns the history entry, or null when no entry carries a track.
//
// "Most recent" is by last ACTIVITY on the entry (updatedAt,
// which every attach / track change / performance stamps; the
// attach time for an entry never touched again), not by where
// the entry sits in the history array. Entries are per queue
// item and are updated in place, so array order is creation
// order: when Bruce changed DJ Bruce's Walking In Memphis to
// SC8397-02, the change updated the entry of the item he
// changed, but a later-created entry for the same song still
// carried the older pick and won an array-order scan, so the
// next add offered the wrong disc again and he had to re-link
// it by hand (Dec 5, 2026). The pick the host last settled on
// is the remembered one.
function rememberedPickFor(h, name, initials, artist, title) {
    ensureHistoryNormalized(h);
    const nameLower = String(name || '').trim().toLowerCase();
    const initialsUpper = String(initials || '').trim().toUpperCase();
    const hist = h.history || [];
    let best = null;
    let bestStamp = '';
    let bestTier = 2;
    for (let i = hist.length - 1; i >= 0; i--) {
        const x = hist[i];
        if (!x || !x.trackId) continue;
        if (String(x.name || '').trim().toLowerCase() !== nameLower) continue;
        if (initialsUpper && x.initials && String(x.initials).toUpperCase() !== initialsUpper) continue;
        if (!sameSongTitle(x.title, title)) continue;
        // Tier 1 is the exact credit (folded artist equality),
        // as always. Tier 2 is the Dec 6, 2026 fallback: an
        // entry recorded from a PICKED track carries the
        // TRACK's artist credit (the attach rewrites the queue
        // item to the track's own artist/title), which can
        // differ from the credit the song was requested under
        // (the songbook's, or an older entry's), so the same
        // singer's entry for the same title can sit under a
        // different artist and the exact-credit scan walked
        // straight past it (Becky's Shiny). The singer's own
        // entry for the same title is still the file that
        // singer sang this song from, so it is consulted when
        // no exact-credit entry carries a track.
        const tier = foldText(x.artist) === foldText(artist) ? 1 : 2;
        const stamp = String(x.updatedAt || x.sungAt || '');
        if (!best || tier < bestTier || (tier === bestTier && stamp >= bestStamp)) {
            best = x; bestStamp = stamp; bestTier = tier;
        }
    }
    return best;
}

// Unique exact library match for the silent auto-attach
// (PR 1 of the queue redesign): the server library file's
// versions logic (the same matching the library-search
// endpoint's mode=versions applies: folded artist equality,
// then a folded/raw title hit with or without a trailing
// parenthetical), counting PLAYABLE versions only (not
// missing, not KCP streaming, not audio-only). Exactly one
// playable version returns its library record; zero or
// several return null, so the row stays unattached for a
// host pick instead of guessing between versions.
function uniqueLibraryMatch(venue, artist, title) {
    if (!venue) return null;
    const cached = cachedLibraryBackup(venue);
    if (!cached) return null;
    const lib = cached.library;
    const folds = cached.folds;
    const playable = t => !t.missing && String(t.ostatus || '') !== '1' && String(t.kind || '') !== 'audio';
    const a = foldText(artist);
    const t = foldText(title);
    if (!a || !t) return null;
    const rawT = String(title || '').trim().toLowerCase();
    const base = rawT.replace(/\s*\([^)]*\)$/, '');
    const roots = base === rawT ? [rawT] : [rawT, base];
    const baseFold = foldText(base);
    const foldRoots = baseFold === t ? [t] : [t, baseFold];
    let found = null;
    let count = 0;
    for (let i = 0; i < lib.length; i++) {
        const track = lib[i];
        if (folds[i].foldArtist !== a) continue;
        const tt = folds[i].lowerTitle;
        const tf = folds[i].foldTitle;
        const hit = foldRoots.some(r => tf === r) ||
            roots.some(r => tt === r || (tt.startsWith(r + ' (') && tt.endsWith(')')));
        if (!hit) continue;
        if (!playable(track)) continue;
        count++;
        found = track;
        if (count > 1) return null;
    }
    return count === 1 ? found : null;
}
// The silent auto-attach order, shared by every direct
// insert (dashboard manual adds, add-from-history,
// send-to-player, accepts) and by the New Requests pen,
// which runs it at submission time for a suggestion only:
// (a) the request's own
// catalog trackId (or a host's explicit pick, passed as
// explicitTrackId), (b) the remembered pick (the exact file
// this singer sang this song from last time), (b2) the
// remembered FILE PATH (a legacy entry whose only track
// reference is the path, resolved against the library),
// (c) a unique exact library match. Returns
// { trackId, track, filePath, attachFailure }: track is the
// server library record when the winner lives there (its
// artist/title/kind/file path ride the queue row), null for
// a catalog/remembered id the library file does not carry;
// trackId null means insert unattached. attachFailure is set
// when the singer's history DID intend a track (an entry
// references a file) but that reference could not be
// resolved to a playable library track, so the caller can
// say why the row landed unattached instead of the failure
// staying silent (Dec 6, 2026). A remembered id is also
// validated against the venue library when the venue has
// one: a STALE id (in no current library record) no longer
// short-circuits the order above; resolution continues
// through the entry's file path and the unique exact match,
// and only a total failure lands the row unattached with
// the stale reference named in attachFailure.
function resolveAutoAttach(h, venue, item, explicitTrackId) {
    const libTrack = (trackId) => {
        if (!venue || !trackId) return null;
        const cached = cachedLibraryBackup(venue);
        if (!cached) return null;
        return cached.library.find(t => String(t.id || '') === String(trackId)) || null;
    };
    const explicit = String(explicitTrackId || item.trackId || '').trim().slice(0, 100);
    if (explicit) {
        const track = libTrack(explicit);
        return { trackId: explicit, track, filePath: track ? (track.lyrxPath || '') : '', attachFailure: null };
    }
    let attachFailure = null;
    const pick = rememberedPickFor(h, item.name, item.initials, item.artist, item.title);
    if (pick && pick.trackId) {
        const trackId = String(pick.trackId).slice(0, 100);
        const track = libTrack(trackId);
        if (track) {
            return { trackId, track, filePath: track.lyrxPath || '', attachFailure: null };
        }
        const hasLibrary = !!(venue && cachedLibraryBackup(venue));
        if (!hasLibrary) {
            // No venue library to validate the remembered id
            // against: keep the pre-validation behaviour and
            // trust the id, the way venues with no library
            // backup on the server have always worked.
            return { trackId, track: null, filePath: pick.filePath || '', attachFailure: null };
        }
        // The venue HAS a library and the pick's trackId
        // names nothing in it: the id is STALE (the id form
        // drifted, see the legacy note above). Do not return
        // it as if attached: the row would look attached
        // until Play failed on an id nothing can load. Keep
        // resolving instead. First the SAME entry's file
        // path: when it still resolves, the path is the
        // reference that survived, so the resolved track
        // wins over the stale id.
        if (pick.filePath) {
            const byPath = libraryTrackByPath(venue, pick.filePath);
            if (byPath && byPath.id && isPlayableLibraryTrack(byPath)) {
                return { trackId: String(byPath.id).slice(0, 100), track: byPath, filePath: byPath.lyrxPath || pick.filePath, attachFailure: null };
            }
            attachFailure = {
                ref: trackId + ' / ' + String(pick.filePath).slice(0, 400),
                reason: byPath
                    ? 'that file is in the library but is missing or not a playable karaoke track, and the remembered track is not in the venue library'
                    : 'the remembered track is not in the venue library and that file is not in the venue library either'
            };
        } else {
            attachFailure = {
                ref: trackId,
                reason: 'that track is not in the venue library'
            };
        }
        // Fall through with attachFailure held: another
        // entry's file path (below) or a unique exact match
        // can still rescue the attach, and only when every
        // step fails does the row land unattached, carrying
        // this failure as its attachError diagnostic.
    }
    const fileRef = rememberedFileRefFor(h, item.name, item.initials, item.artist, item.title);
    if (fileRef && fileRef.filePath) {
        const track = libraryTrackByPath(venue, fileRef.filePath);
        if (track && track.id && isPlayableLibraryTrack(track)) {
            return { trackId: String(track.id).slice(0, 100), track, filePath: track.lyrxPath || fileRef.filePath, attachFailure: null };
        }
        if (!attachFailure) {
            attachFailure = {
                ref: String(fileRef.filePath).slice(0, 500),
                reason: track
                    ? 'that file is in the library but is missing or not a playable karaoke track'
                    : 'that file is not in the venue library'
            };
        }
    }
    const unique = uniqueLibraryMatch(venue, item.artist, item.title);
    if (unique && unique.id) {
        return { trackId: String(unique.id).slice(0, 100), track: unique, filePath: unique.lyrxPath || '', attachFailure: null };
    }
    return { trackId: null, track: null, filePath: '', attachFailure };
}
// The diagnostics line for an intended attach that could
// not resolve (Dec 6, 2026): it names the song, the singer,
// the track reference the history entry carries, and why it
// failed, so the failure is visible in the server log and in
// the player's Load Diagnostics (the row carries it as
// attachError, and the player logs it when the row is
// adopted) instead of the row just arriving unattached with
// no trace anywhere.
function attachFailureMessage(item, failure) {
    const msg = 'No track attached for ' + (item.title || '') + ' (' + (item.name || '') + '): ' +
        'the history entry references ' + failure.ref + ', but ' + failure.reason +
        '. The row was queued unattached; pick a track to play it.';
    console.log('[history-attach] ' + msg);
    return msg;
}
// Direct insert into the shared player queue file (PR 1 of
// the queue redesign): the ONLY way a song reaches a player
// venue's queue. Since the New Requests holding pen was
// restored (Dec 6, 2026), its callers are all host-confirmed:
// dashboard adds (manual, add-from-history, send-to-player),
// inbox accepts, and pending-request accepts, the last with
// the track the host picked in the dashboard picker. A fresh
// singer submission never calls this at submission time any
// more; it waits in pendingRequests for the host. The one
// exception is a verified history re-request (see
// /api/request), which Bruce exempted from the pen. The insert
// runs through the player's own queue module seeded from the
// file (the PR #117 pattern), so rotation placement is the
// player's placement, not a port of it; the 5-song cap and
// the duplicate rule are the player's singerCapError rules
// (singer name only, exact artist+title) checked against the
// shared queue before the add. The track is silently
// auto-attached first (see resolveAutoAttach), with an
// explicit pick winning that order; with no winner the row
// inserts with trackId null (unattached). An attached insert
// records the history entry at once, exactly as a player
// attach event does. item:
// { name, initials, artist, title, pitch (string), singers,
// trackId?, note? }. Returns { queueItem, trackId } or
// { error }.
function directInsertPlayerQueue(h, venue, item) {
    const ps = loadPlayerState(venue);
    const nameLower = String(item.name || '').trim().toLowerCase();
    const mine = ps.queue.filter(q => String(q.singer || '').trim().toLowerCase() === nameLower);
    if (mine.length >= 5) return { error: (item.name || 'A singer') + ' already has 5 songs in the queue.' };
    if (mine.some(q => String(q.artist || '').toLowerCase() === String(item.artist || '').toLowerCase() &&
        String(q.title || '').toLowerCase() === String(item.title || '').toLowerCase())) {
        return { error: (item.name || 'A singer') + ' already has ' + (item.title || '') + ' in the queue.', duplicate: true };
    }
    const attach = resolveAutoAttach(h, venue, item, item.trackId);
    const track = attach.track;
    const kq = seedMirrorQueue(ps);
    const added = kq.add({
        id: attach.trackId,
        artist: track ? String(track.artist || item.artist) : item.artist,
        title: track ? String(track.title || item.title) : item.title,
        kind: track ? String(track.kind || '') : ''
    }, String(item.name || ''));
    added.initials = String(item.initials || '').slice(0, 20);
    const pitchNum = parseInt(item.pitch, 10);
    added.pitch = isNaN(pitchNum) ? 0 : Math.max(-5, Math.min(5, pitchNum));
    added.singers = Math.max(1, Math.min(4, parseInt(item.singers, 10) || 1));
    added.directInsert = true;
    if (item.note) added.note = String(item.note).slice(0, 200);
    if (!attach.trackId && attach.attachFailure) {
        added.attachError = attachFailureMessage(item, attach.attachFailure);
    }
    writeBackMirrorQueue(ps, kq);
    ps.updatedAt = new Date().toISOString();
    savePlayerState(ps);
    if (attach.trackId) {
        recordAttachedHistory(h, {
            queueId: added.queueId,
            type: 'attach',
            name: added.singer,
            initials: added.initials,
            artist: added.artist,
            title: added.title,
            pitch: String(item.pitch || '0'),
            singers: added.singers,
            trackId: attach.trackId,
            filePath: attach.filePath || null
        }, venue);
    }
    return { queueItem: added, trackId: attach.trackId };
}
// Direct insert into the host's LOCAL queue (player-off
// venues): the same direct-insert meaning in the local
// model, for host-confirmed adds and verified history
// re-requests (fresh singer submissions park in the local
// inbox since the holding pen was restored). The row lands
// in st.queue at once, rotation
// from the local assignRotation rule, the track silently
// auto-attached in the same order, and an attached insert
// records its history entry at once (keyed by the local row
// id, so a later manual remove can drop exactly it and a
// later sung does not double-record). Caller saves the host.
// Returns the queue row.
function insertLocalQueue(h, venue, item) {
    const st = h.state;
    const attach = resolveAutoAttach(h, venue, item, item.trackId);
    const track = attach.track;
    const row = {
        id: st.queueIdCounter++,
        name: item.name,
        initials: item.initials,
        singers: Math.max(1, Math.min(4, parseInt(item.singers, 10) || 1)),
        pitch: String(item.pitch || '0'),
        artist: track ? String(track.artist || item.artist) : item.artist,
        title: track ? String(track.title || item.title) : item.title,
        rotation: assignRotation(h, item.name, item.initials),
        timestamp: new Date(),
        trackId: attach.trackId
    };
    if (!attach.trackId && attach.attachFailure) {
        row.attachError = attachFailureMessage(item, attach.attachFailure);
    }
    st.queue.push(row);
    sortQueueByRotation(h);
    if (attach.trackId && venue) {
        recordAttachedHistory(h, {
            queueId: String(row.id),
            type: 'attach',
            name: row.name,
            initials: row.initials,
            artist: row.artist,
            title: row.title,
            pitch: row.pitch,
            singers: row.singers,
            trackId: attach.trackId,
            filePath: attach.filePath || null
        }, venue);
    }
    return row;
}
// Whether a queue row already has an attach-based history
// entry (so a sung handler records the sing only when no
// entry exists: an attached entry already counts the
// performance it was queued for, and an unattached row's
// sing is recorded by the caller with no track).
function hasAttachHistory(h, venue, queueId, name, initials) {
    if (!venue) return false;
    return h.history.some(e => e && e.queueId === String(queueId) && String(e.venueId) === String(venue.id) &&
        singerKey(e.name, e.initials) === singerKey(name, initials));
}

// Run one order/rotation transformation through the player's
// own queue logic (lib/queue.js) seeded from the mirror, and
// write the resulting queue + currentRotation back. The
// transformations with real semantics of their own (move,
// moveTo, moveBoundary, moveBoundaryTo, rotationNext,
// rotationAdd) go through here so the mirror cannot drift
// from what the player's queue does with the same command:
// same rotation-block rules for moves, same landing-neighbour
// rotation adoption for moveTo, same divider rules, same
// split rules for rotationAdd. The scratch queue is seeded
// with copies, so nothing mutates until the write-back.
function withMirrorQueue(state, fn) {
    const kq = KaraokeQueue.createQueue({});
    kq.restore({
        queue: (Array.isArray(state.queue) ? state.queue : []).map(q => ({ ...q })),
        nowPlaying: state.nowPlaying || null,
        pitch: typeof state.pitch === 'number' ? state.pitch : 0,
        currentRotation: state.currentRotation || 1,
        lastAddedQueueId: null,
        sung: [],
        counter: 1
    });
    const out = fn(kq);
    state.queue = kq.state.queue;
    state.currentRotation = kq.state.currentRotation;
    return out;
}

// Queue a command for the player to pick up on its next inbox poll.
// Contract types (the player implements handlers for each):
//   next, pause, resume (Play = resume; there is no 'play' type),
//   set-pitch {semitones},
//   rotation-next, rotation-add, pause-singer {queueId, paused},
//   filler {on}.
//   filler-source {source: 'local' | 'spotify'},
//   filler-auto {on}, spotify-playlist {playlistId} (v3.9.12).
//   filler-volume {volume: 0..1} (v3.9.28; restored in v3.9.31).
// Extra, dashboard-only type (server-side only for now; the player
// handler lands in integration, see README "Dashboard hub"):
//   ticker {enabled?, text?, includeNext?, count?, format?}.
// v3.9.11: 'queue-add' is gone (the dashboard's Add a song is
// removed; the host picks versions in the player instead).
// Every payload field is validated and capped here; a bad payload
// is a 400 and nothing is queued.
// Queue mirror (v3.9.17): the dashboard's Tonight's Rotation
// and the player's Queue are mirror images, so the dashboard
// sends queue mutations to the player as commands. queue-move /
// queue-move-to reorder (drag-and-drop), queue-remove drops a
// singer, queue-mark-sung marks one sung, queue-change-file swaps
// the karaoke track of a queued song, queue-move-boundary /
// queue-move-boundary-to move the rotation divider.
const PLAYER_COMMAND_TYPES = ['next', 'pause', 'resume', 'set-pitch', 'rotation-next', 'rotation-add', 'pause-singer', 'filler', 'filler-source', 'filler-auto', 'filler-volume', 'spotify-playlist', 'ticker', 'queue-move', 'queue-move-to', 'queue-remove', 'queue-mark-sung', 'queue-change-file', 'queue-move-boundary', 'queue-move-boundary-to', 'queue-edit', 'queue-clear'];
app.post('/api/admin/venues/:id/player-command', requireAdmin, (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    if (!browserPlayerOn(found.venue, found.h.accountId)) {
        return res.status(400).json({ error: 'The browser player is not on for this venue yet. Open the player from the Player panel and let it sync first.' });
    }
    const body = req.body || {};
    const type = String(body.type || '');
    if (!PLAYER_COMMAND_TYPES.includes(type)) {
        return res.status(400).json({ error: 'Command type must be next, pause, resume, set-pitch, rotation-next, rotation-add, pause-singer, filler, filler-source, filler-auto, filler-volume, spotify-playlist, or ticker.' });
    }
    const command = { id: 'cmd-' + Date.now().toString(36) + crypto.randomBytes(4).toString('hex'), type };
    if (type === 'set-pitch') {
        command.semitones = Math.max(-5, Math.min(5, parseInt(body.semitones) || 0));
    } else if (type === 'pause-singer') {
        const queueId = String(body.queueId || '').trim().slice(0, 100);
        if (!queueId || typeof body.paused !== 'boolean') {
            return res.status(400).json({ error: 'pause-singer needs a queueId and a paused boolean.' });
        }
        command.queueId = queueId;
        command.paused = body.paused;
    } else if (type === 'filler') {
        if (typeof body.on !== 'boolean') {
            return res.status(400).json({ error: 'filler needs an on boolean.' });
        }
        command.on = body.on;
    } else if (type === 'filler-source') {
        // Dashboard filler source selector (v3.9.12).
        const source = String(body.source || '').trim();
        if (source !== 'local' && source !== 'spotify') {
            return res.status(400).json({ error: 'filler-source needs a source of local or spotify.' });
        }
        command.source = source;
    } else if (type === 'filler-auto') {
        // Dashboard auto music toggle (v3.9.12).
        if (typeof body.on !== 'boolean') {
            return res.status(400).json({ error: 'filler-auto needs an on boolean.' });
        }
        command.on = body.on;
    } else if (type === 'filler-volume') {
        // Dashboard filler volume slider (v3.9.28; restored in
        // v3.9.31). Volume is 0..1; anything outside is clamped,
        // a non-number is a 400. The player saves it as a global
        // setting.
        const vol = Number(body.volume);
        if (!isFinite(vol)) {
            return res.status(400).json({ error: 'filler-volume needs a volume number from 0 to 1.' });
        }
        command.volume = Math.max(0, Math.min(1, vol));
    } else if (type === 'spotify-playlist') {
        // Dashboard Spotify playlist picker (v3.9.12). An empty
        // playlistId means Liked Songs.
        const playlistId = String(body.playlistId || '').trim().slice(0, 100);
        command.playlistId = playlistId;
    } else if (type === 'ticker') {
        // All fields optional, but at least one must be present;
        // each present field is type-checked and capped.
        const hasField = body.enabled !== undefined || body.text !== undefined ||
            body.includeNext !== undefined || body.count !== undefined || body.format !== undefined;
        if (!hasField) {
            return res.status(400).json({ error: 'ticker needs at least one of enabled, text, includeNext, count, or format.' });
        }
        if (body.enabled !== undefined) {
            if (typeof body.enabled !== 'boolean') return res.status(400).json({ error: 'ticker enabled must be a boolean.' });
            command.enabled = body.enabled;
        }
        if (body.text !== undefined) {
            if (typeof body.text !== 'string') return res.status(400).json({ error: 'ticker text must be a string.' });
            command.text = body.text.slice(0, 500);
        }
        if (body.includeNext !== undefined) {
            if (typeof body.includeNext !== 'boolean') return res.status(400).json({ error: 'ticker includeNext must be a boolean.' });
            command.includeNext = body.includeNext;
        }
        if (body.count !== undefined) {
            const count = parseInt(body.count);
            if (isNaN(count)) return res.status(400).json({ error: 'ticker count must be a number.' });
            command.count = Math.max(1, Math.min(10, count));
        }
        if (body.format !== undefined) {
            if (!['name', 'song', 'name-song'].includes(body.format)) {
                return res.status(400).json({ error: 'ticker format must be name, song, or name-song.' });
            }
            command.format = body.format;
        }
    } else if (type === 'queue-move') {
        // Reorder one queue item up/down (the dashboard's arrow
        // buttons). The player keeps moves inside one rotation.
        const queueId = String(body.queueId || '').trim().slice(0, 100);
        const direction = String(body.direction || '').trim();
        if (!queueId || (direction !== 'up' && direction !== 'down')) {
            return res.status(400).json({ error: 'queue-move needs a queueId and a direction of up or down.' });
        }
        command.queueId = queueId;
        command.direction = direction;
    } else if (type === 'queue-move-to') {
        // Drag-and-drop reorder: move one queue item to a target
        // index in the player's queue. The player adopts the
        // rotation of the landing spot (crossing the divider is a
        // rotation change), mirroring /api/queue/:id/move-to.
        const queueId = String(body.queueId || '').trim().slice(0, 100);
        const index = parseInt(body.index);
        if (!queueId || isNaN(index) || index < 0) {
            return res.status(400).json({ error: 'queue-move-to needs a queueId and an index.' });
        }
        command.queueId = queueId;
        command.index = index;
    } else if (type === 'queue-remove') {
        const queueId = String(body.queueId || '').trim().slice(0, 100);
        if (!queueId) return res.status(400).json({ error: 'queue-remove needs a queueId.' });
        command.queueId = queueId;
    } else if (type === 'queue-mark-sung') {
        const queueId = String(body.queueId || '').trim().slice(0, 100);
        if (!queueId) return res.status(400).json({ error: 'queue-mark-sung needs a queueId.' });
        command.queueId = queueId;
    } else if (type === 'queue-change-file') {
        // Change file (v3.9.17): swap the karaoke track attached
        // to a queued song. The dashboard picked the track in the
        // track picker; the player applies it to the queue item.
        const queueId = String(body.queueId || '').trim().slice(0, 100);
        const trackId = String(body.trackId || '').trim().slice(0, 100);
        const artist = String(body.artist || '').trim().slice(0, 200);
        const title = String(body.title || '').trim().slice(0, 200);
        const kind = String(body.kind || '').trim().slice(0, 40);
        if (!queueId || !trackId || !artist || !title) {
            return res.status(400).json({ error: 'queue-change-file needs a queueId, a trackId, an artist, and a title.' });
        }
        command.queueId = queueId;
        command.trackId = trackId;
        command.artist = artist;
        command.title = title;
        command.kind = kind || 'cdg';
    } else if (type === 'queue-move-boundary') {
        // Move the rotation divider up/down (the dashboard's
        // boundary arrows): up pulls the first next-rotation song
        // into the current rotation, down pushes the last current
        // song into the next rotation.
        const direction = String(body.direction || '').trim();
        if (direction !== 'up' && direction !== 'down') {
            return res.status(400).json({ error: 'queue-move-boundary needs a direction of up or down.' });
        }
        command.direction = direction;
    } else if (type === 'queue-move-boundary-to') {
        // Drag the rotation divider onto a queue position: songs
        // above the position stay in the current rotation, songs
        // at and below it move to the next rotation.
        const index = parseInt(body.index);
        if (isNaN(index) || index < 0) {
            return res.status(400).json({ error: 'queue-move-boundary-to needs an index.' });
        }
        command.index = index;
    } else if (type === 'queue-edit') {
        // Edit a queued song's details (the dashboard's edit
        // modal, v3.9.17 queue mirror). The track itself does not
        // change; Change file does that.
        const queueId = String(body.queueId || '').trim().slice(0, 100);
        const singer = String(body.singer || '').trim().slice(0, 60);
        const artist = String(body.artist || '').trim().slice(0, 200);
        const title = String(body.title || '').trim().slice(0, 200);
        const pitchNum = parseInt(body.pitch, 10);
        if (!queueId || !singer || !artist || !title) {
            return res.status(400).json({ error: 'queue-edit needs a queueId, a singer, an artist, and a title.' });
        }
        command.queueId = queueId;
        command.singer = singer;
        command.artist = artist;
        command.title = title;
        command.pitch = !isNaN(pitchNum) ? Math.max(-5, Math.min(5, pitchNum)) : 0;
    } else if (type === 'queue-clear') {
        // Clear the whole player queue (the dashboard's Clear
        // Rotation button, v3.9.17 queue mirror). The inbox is
        // untouched, and the rotation counter resets to 1.
    }
    const state = loadPlayerState(found.venue);
    if (state.pendingCommands.length >= 500) {
        return res.status(400).json({ error: 'Too many un-acked player commands are queued. Wait for the player to pick them up.' });
    }
    // Offline edits (Bruce's live report, Dec 5, 2026): he
    // closed the player with two singers queued, deleted one
    // and marked the other Sung from the dashboard, confirmed
    // both dialogs, and both singers persisted until he loaded
    // the player again. The commands only ever waited in
    // pendingCommands, and the dashboard renders the mirror
    // (state.queue / state.sung), which nothing but a player
    // sync ever changed. EVERY dashboard queue mutation
    // therefore applies to the mirror HERE, at command time,
    // so the dashboard reflects it at once with no player
    // connected: queue-remove, queue-mark-sung, queue-clear,
    // queue-move, queue-move-to, queue-move-boundary,
    // queue-move-boundary-to, queue-change-file, queue-edit,
    // pause-singer, rotation-next, and rotation-add. (Bruce
    // asked the same day whether moves land in the file too,
    // not just the remove/sung/clear this handler started
    // with; they do now.) Playback commands (next, pause,
    // resume, set-pitch, the filler family, ticker,
    // spotify-playlist) are NOT queue edits and stay
    // command-only. (New songs are not commands at all:
    // singer submissions wait in the New Requests pen, and a
    // dashboard accept writes the queue row into this file
    // directly, see directInsertPlayerQueue.)
    // The command still queues, and when a player returns it
    // applies the same edit to its own queue: a convergence,
    // not a second effect. The absolute edits (remove,
    // mark-sung, clear, move-to, move-boundary-to, edit,
    // change-file, pause) re-apply as no-ops or land on the
    // same values; the relative ones (move, move-boundary,
    // rotation-next) would double-apply against a queue that
    // already reflects them, so the player's boot adoption
    // notes the pending queue-mutating command ids in the
    // file it adopts and acks those without re-applying them
    // (see adoptedCommandIds in the player). The player-sync
    // handler reconciles in the other direction: while a
    // mutation is un-acked, a sync from a player that has not
    // applied it yet cannot write the pre-edit state back
    // into the mirror (per-item guards for removes, sung
    // entries, and field edits; order/rotation guards for the
    // reorder and rotation commands; currentRotation held
    // for rotation-next and clear). A clear gets no queue
    // guard there: it converges through boot adoption, the
    // returning player adopting the emptied file and then
    // applying the queued clear to its own queue, so its
    // syncs agree with the file.
    if (type === 'queue-remove') {
        const removedItem = state.queue.find(q => String(q.queueId) === command.queueId);
        state.queue = state.queue.filter(q => String(q.queueId) !== command.queueId);
        // A dashboard delete is a manual delete, exactly as if
        // the player had reported it: the item's attach-based
        // history entry is removed, and the queueId is
        // tombstoned so an in-flight sync cannot backfill the
        // entry back (see manualDeleteTombstones). Both happen
        // even if the item is already out of the mirror queue,
        // so the history outcome never depends on a player
        // window being open to relay the event (in a fresh tab
        // session the returning player's restored queue does
        // not even contain the item, and its remove handler
        // sends no event at all).
        removeAttachedHistory(found.h, command.queueId, found.venue, removedItem ? { name: removedItem.singer, initials: removedItem.initials } : null);
        noteManualDeleteTombstone(state, command.queueId);
    } else if (type === 'queue-mark-sung') {
        const idx = state.queue.findIndex(q => String(q.queueId) === command.queueId);
        if (idx !== -1) {
            const item = state.queue[idx];
            // An UNATTACHED row marked sung (PR 1 of the queue
            // redesign): no track was ever attached, so it has
            // no attach entry, and the sing is recorded now
            // with no track rather than dropped. An attached
            // row's entry already exists and this upsert lands
            // on the same entry, so the sing is never counted
            // twice.
            if (!hasAttachHistory(found.h, found.venue, item.queueId, item.singer, item.initials)) {
                recordAttachedHistory(found.h, {
                    queueId: item.queueId,
                    type: 'attach',
                    name: item.singer,
                    initials: item.initials,
                    artist: item.artist,
                    title: item.title,
                    pitch: item.pitch > 0 ? '+' + item.pitch : String(item.pitch || 0),
                    singers: item.singers || 1,
                    trackId: item.trackId || null,
                    filePath: null
                }, found.venue);
            }
            state.queue.splice(idx, 1);
            // Marking sung is an organic clear: the history
            // entry stays untouched. The item joins the
            // mirrored sung list, so the dashboard's Sung
            // Tonight shows it at once; the player appends its
            // own sung entry when it applies the command, and
            // its next sync replaces this list with its own
            // (the sync handler keeps this entry until then if
            // the id is still missing there).
            const alreadySung = state.sung.some(s => s && typeof s === 'object' && String(s.queueId) === command.queueId);
            if (!alreadySung) {
                state.sung.push({
                    queueId: item.queueId,
                    trackId: item.trackId ?? null,
                    artist: item.artist,
                    title: item.title,
                    singer: item.singer,
                    initials: item.initials,
                    filePath: '',
                    pitch: typeof item.pitch === 'number' ? item.pitch : null,
                    sungAt: new Date().toISOString()
                });
            }
        }
    } else if (type === 'queue-clear') {
        // Clear Rotation is the same class of edit (a
        // whole-queue removal), so the shared file empties at
        // command time too, with the player's own clear()
        // effects: queue empty, nothing on stage, rotation
        // back to 1. An organic clear: the sung list and every
        // history entry stay exactly as they are.
        state.queue = [];
        state.nowPlaying = null;
        state.currentRotation = 1;
    } else if (type === 'queue-move') {
        // Reorder within one rotation, exactly the player's
        // move(): the transformation runs through the player's
        // own queue module (withMirrorQueue).
        withMirrorQueue(state, kq => kq.move(command.queueId, command.direction));
    } else if (type === 'queue-move-to') {
        // Drag-and-drop reorder, the player's moveTo(): the
        // item lands at the target index and adopts the
        // landing neighbour's rotation.
        withMirrorQueue(state, kq => kq.moveTo(command.queueId, command.index));
    } else if (type === 'queue-move-boundary') {
        // Divider arrows, the player's moveBoundary().
        withMirrorQueue(state, kq => kq.moveBoundary(command.direction));
    } else if (type === 'queue-move-boundary-to') {
        // Divider drag, the player's moveBoundaryTo().
        withMirrorQueue(state, kq => kq.moveBoundaryTo(command.index));
    } else if (type === 'rotation-next') {
        // Start Next Rotation, the player's rotationNext():
        // the current rotation's singers move up a rotation
        // and currentRotation advances.
        withMirrorQueue(state, kq => kq.rotationNext());
    } else if (type === 'rotation-add') {
        // Add Rotation, the player's rotationAdd(): the last
        // singer of the current rotation splits into a new
        // next rotation (a no-op in the mirror, as in the
        // player, when one already exists or the rotation has
        // fewer than 2 singers).
        withMirrorQueue(state, kq => kq.rotationAdd());
    } else if (type === 'pause-singer') {
        // The player's setPaused with the command's absolute
        // value (its dashboard handler passes !!cmd.paused).
        const item = state.queue.find(q => String(q.queueId) === command.queueId);
        if (item) item.paused = !!command.paused;
    } else if (type === 'queue-edit') {
        // The player's edit handler, field for field: singer,
        // artist, title, pitch. The track does not change,
        // and (as in the player, which sends no history event
        // for an edit) the history entry is NOT rewritten: it
        // keeps the artist/title from attach time.
        const item = state.queue.find(q => String(q.queueId) === command.queueId);
        if (item) {
            item.singer = command.singer;
            item.artist = command.artist;
            item.title = command.title;
            item.pitch = command.pitch || 0;
        }
    } else if (type === 'queue-change-file') {
        // The player's change-file handler, field for field:
        // trackId, artist, title, kind swap on the queued
        // item; singer, pitch, rotation, and position stay.
        const item = state.queue.find(q => String(q.queueId) === command.queueId);
        if (item) {
            item.trackId = command.trackId;
            item.artist = command.artist;
            item.title = command.title;
            item.kind = command.kind || 'cdg';
            // The history entry follows the new track at
            // command time too, through the same upsert the
            // player's track-changed event lands on
            // (recordAttachedHistory with type 'track-changed'
            // rewrites the item's own entry in place), so
            // History shows the dashboard's pick
            // with no player connected. When the returning
            // player applies the command and sends its own
            // track-changed event, the upsert rewrites the
            // same values onto the same entry: a no-op,
            // exactly like removeAttachedHistory for a
            // remove, so the update lands exactly once. The
            // event built here carries no filePath (the
            // command does not carry one), so the upsert
            // drops the old path rather than pair the new
            // trackId with the old file; the player's event
            // restores the new track's path when it lands.
            recordAttachedHistory(found.h, {
                queueId: item.queueId,
                type: 'track-changed',
                name: item.singer,
                initials: item.initials,
                artist: item.artist,
                title: item.title,
                pitch: item.pitch > 0 ? '+' + item.pitch : String(item.pitch || 0),
                singers: 1,
                trackId: item.trackId,
                filePath: null
            }, found.venue);
        }
    }
    state.pendingCommands.push(command);
    state.updatedAt = new Date().toISOString();
    savePlayerState(state);
    res.json({ success: true, command });
});

// Accept one inbox request for a venue. The inbox is the
// holding pen for player-off venues (and any legacy items):
// the host's Accept is the only way an item leaves it for a
// queue. The dashboard picks the track first (the track
// picker) and sends its trackId in the body; that pick is the
// host's explicit choice and wins the auto-attach order. With
// the browser player on, the insert writes the shared queue
// file at once. With the player off, the request joins the
// local rotation exactly as the inbox Accept always did, with
// the picked track applied, and an attached track records its
// history entry.
app.post('/api/admin/venues/:id/inbox/:requestId/accept', requireAdmin, (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    const h = found.h;
    const st = h.state;
    const id = parseInt(req.params.requestId);
    const index = st.inbox.findIndex(q => q.id === id);
    if (index === -1) return res.status(404).json({ error: 'Not found' });
    const item = st.inbox[index];
    const pickedTrackId = (req.body && typeof req.body.trackId === 'string') ? req.body.trackId.trim().slice(0, 100) : '';
    if (browserPlayerOn(found.venue, h.accountId)) {
        const result = directInsertPlayerQueue(h, found.venue, {
            name: item.name, initials: item.initials,
            singers: item.singers, pitch: String(item.pitch || '0'),
            artist: item.artist, title: item.title,
            trackId: pickedTrackId || item.trackId || null
        });
        if (result.error) return res.status(400).json({ error: result.error });
        st.inbox.splice(index, 1);
        saveHost(h.accountId);
        return res.json({ success: true, via: 'player', queueId: result.queueItem.queueId, trackId: result.trackId });
    }
    st.inbox.splice(index, 1);
    if (pickedTrackId) item.trackId = pickedTrackId;
    item.rotation = assignRotation(h, item.name, item.initials);
    st.queue.push(item);
    sortQueueByRotation(h);
    if (item.trackId) {
        recordAttachedHistory(h, {
            queueId: String(item.id), type: 'attach',
            name: item.name, initials: item.initials,
            artist: item.artist, title: item.title,
            pitch: String(item.pitch || '0'), singers: item.singers,
            trackId: item.trackId, filePath: null
        }, found.venue);
    }
    saveHost(h.accountId);
    res.json({ success: true, position: st.queue.length });
});

// Accept one New Requests entry for a player venue (the
// holding pen restored Dec 6, 2026). This is the ONLY way a
// singer submission reaches Tonight's Queue: the dashboard
// track picker sends the host's confirmed trackId in the
// body; with no body pick, the entry's stored suggestion (the
// silent auto-attach winner from submission time, or the
// singer's own catalog pick) is used, so the insert always
// carries a track the host has seen. The insert itself is
// the shared-queue write (rotation placement, cap and
// duplicate re-checked against the live queue, history
// recorded at attach, exactly as for a host add). The entry
// leaves the pen only after the insert succeeds: when the
// insert refuses (the singer filled their cap from the queue
// side meanwhile), the request stays in New Requests where
// the host can still act on it.
app.post('/api/admin/venues/:id/pending/:requestId/accept', requireAdmin, (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    const requestId = String(req.params.requestId || '');
    const before = loadPlayerState(found.venue);
    const entry = (before.pendingRequests || []).find(r => String(r.id) === requestId);
    if (!entry) return res.status(404).json({ error: 'Not found' });
    const pickedTrackId = (req.body && typeof req.body.trackId === 'string') ? req.body.trackId.trim().slice(0, 100) : '';
    const result = directInsertPlayerQueue(found.h, found.venue, {
        name: entry.name, initials: entry.initials,
        singers: entry.singers, pitch: String(entry.pitch || '0'),
        artist: entry.artist, title: entry.title,
        trackId: pickedTrackId || entry.suggestedTrackId || entry.trackId || null
    });
    if (result.error) return res.status(400).json({ error: result.error });
    // The insert reloaded and saved the player state; reload
    // before removing the entry so the removal cannot clobber
    // the queue row the insert just wrote.
    const state = loadPlayerState(found.venue);
    state.pendingRequests = state.pendingRequests.filter(r => String(r.id) !== requestId);
    state.updatedAt = new Date().toISOString();
    savePlayerState(state);
    res.json({ success: true, via: 'player', queueId: result.queueItem.queueId, trackId: result.trackId });
});

// Reject one New Requests entry: it leaves the pen and never
// reaches the queue. No history is touched (the request was
// never a queued item, so it never earned an entry).
app.post('/api/admin/venues/:id/pending/:requestId/dismiss', requireAdmin, (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    const requestId = String(req.params.requestId || '');
    const state = loadPlayerState(found.venue);
    const beforeCount = state.pendingRequests.length;
    state.pendingRequests = state.pendingRequests.filter(r => String(r.id) !== requestId);
    if (state.pendingRequests.length === beforeCount) return res.status(404).json({ error: 'Not found' });
    state.updatedAt = new Date().toISOString();
    savePlayerState(state);
    res.json({ success: true });
});

// Attach-based singer history events from the browser player.
// The player sends one event when a track is attached to a
// queue item (accept + picker pick, or a library add), one when
// the item's track changes, one when the item is manually
// deleted from the queue, and one when the item is performed
// (a re-sing of the same item counts; see recordPerformance).
// Events are imperative and keyed by queueId + singer
// (recordAttachedHistory upserts), so a re-sent attach cannot
// duplicate an entry, and an organic clear (sung, rotation
// rollover, whole-queue clear) sends nothing and the entry
// stays. Initials arrive exactly as entered and are stored
// unchanged; nothing here derives them from the name.
app.post('/api/admin/venues/:id/player-history', requireAdmin, (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    const { venue, h } = found;
    const body = req.body || {};
    const type = String(body.type || '');
    const queueId = String(body.queueId || '').slice(0, 100);
    if (!queueId) return res.status(400).json({ error: 'queueId is required' });
    if (type === 'manual-delete') {
        const removed = removeAttachedHistory(h, queueId, venue, { name: body.name, initials: body.initials });
        // Tombstone the queueId in the player state, so a
        // player-sync that was already in flight when this
        // delete landed (and still carries the item in its
        // queue) cannot resurrect the entry through the sync's
        // attach backfill. The list is pruned to fresh entries
        // when the sync reads it; the cap is a backstop.
        const ps = loadPlayerState(venue);
        noteManualDeleteTombstone(ps, queueId);
        savePlayerState(ps);
        return res.json({ success: true, removed });
    }
    if (type === 'attach' || type === 'track-changed') {
        // An explicit attach beats an old tombstone for the
        // same queueId (queueIds restart at q1 in a new player
        // session, so a reused id is a different item): clear
        // it, so the sync backfill can maintain this item.
        const ps = loadPlayerState(venue);
        if (Array.isArray(ps.deletedQueueIds) && ps.deletedQueueIds.some(d => d && String(d.queueId) === queueId)) {
            ps.deletedQueueIds = ps.deletedQueueIds.filter(d => !(d && String(d.queueId) === queueId));
            savePlayerState(ps);
        }
        const pitchNum = (typeof body.pitch === 'number' && !isNaN(body.pitch)) ? body.pitch : parseInt(body.pitch, 10);
        const clamped = !isNaN(pitchNum) ? Math.max(-5, Math.min(5, pitchNum)) : 0;
        const entry = recordAttachedHistory(h, {
            queueId,
            type,
            name: body.name,
            initials: body.initials,
            artist: body.artist,
            title: body.title,
            pitch: clamped > 0 ? '+' + clamped : String(clamped),
            singers: body.singers,
            trackId: body.trackId || null,
            filePath: body.filePath || null
        }, venue);
        return res.json({ success: true, recorded: !!entry });
    }
    if (type === 'performed') {
        // A performance of the item (see recordPerformance). A
        // queueId a manual delete already tombstoned must not
        // be resurrected by a late performance report: the
        // delete removed the entry on purpose, and the outbox
        // drops a still-queued performed event when the delete
        // is queued, so one landing here raced the delete from
        // an already-sent flush.
        const ps = loadPlayerState(venue);
        if (manualDeleteTombstones(ps).some(d => String(d.queueId) === queueId)) {
            return res.json({ success: true, recorded: false });
        }
        const pitchNum = (typeof body.pitch === 'number' && !isNaN(body.pitch)) ? body.pitch : parseInt(body.pitch, 10);
        const clamped = !isNaN(pitchNum) ? Math.max(-5, Math.min(5, pitchNum)) : 0;
        const entry = recordPerformance(h, {
            queueId,
            name: body.name,
            initials: body.initials,
            artist: body.artist,
            title: body.title,
            pitch: clamped > 0 ? '+' + clamped : String(clamped),
            singers: body.singers,
            trackId: body.trackId || null,
            filePath: body.filePath || null,
            performanceId: body.performanceId || ''
        }, venue);
        return res.json({ success: true, recorded: !!entry, plays: entry ? Math.max(1, parseInt(entry.plays, 10) || 1) : 0 });
    }
    return res.status(400).json({ error: 'Unknown history event type' });
});

// v3.9.17: Change file, player side. The host taps "Change
// file" on a queue item in the player, but the track picker
// lives in the dashboard, so the player asks the dashboard to
// open it for that queued song. The dashboard sees
// pendingChangeFile on its next player-state poll (and the
// player also posts it over the link BroadcastChannel for a
// dashboard open in the same browser), opens the picker, and
// clears the request. The pick comes back as a
// queue-change-file command.
app.post('/api/admin/venues/:id/player-change-file-request', requireAdmin, (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    const body = req.body || {};
    const queueId = String(body.queueId || '').trim().slice(0, 100);
    const singer = String(body.singer || '').trim().slice(0, 60);
    const artist = String(body.artist || '').trim().slice(0, 200);
    const title = String(body.title || '').trim().slice(0, 200);
    const currentTrackId = String(body.currentTrackId || '').trim().slice(0, 100);
    if (!queueId || !artist || !title) {
        return res.status(400).json({ error: 'player-change-file-request needs a queueId, an artist, and a title.' });
    }
    const state = loadPlayerState(found.venue);
    state.pendingChangeFile = {
        queueId, singer, artist, title, currentTrackId,
        requestedAt: new Date().toISOString()
    };
    savePlayerState(state);
    res.json({ success: true });
});
app.post('/api/admin/venues/:id/player-change-file-clear', requireAdmin, (req, res) => {
    const found = ownPlayerVenue(req, res);
    if (!found) return;
    const state = loadPlayerState(found.venue);
    state.pendingChangeFile = null;
    savePlayerState(state);
    res.json({ success: true });
});

// --- CONFIG & STATUS ROUTES ---
// Look up a venue by its short code (for the singer join screen and
// for singer pages opened with ?code=XXXX). Returns found:false
// instead of falling back, so the join screen can say "not found".
// The landing entry box also accepts a full venue ID: when the
// value matches no code, it is tried as a venue ID, and the
// response says which one matched (matchedBy) so the page can
// land on the canonical URL for that venue.
app.get('/api/venue-by-code', publicLimiter, (req, res) => {
    const found = findVenueByCode(req.query.code);
    if (found) return res.json({ found: true, matchedBy: 'code', venueId: found.venue.id, name: found.venue.name, color: found.venue.color, code: found.venue.code });
    const rawId = String(req.query.code || '').trim();
    const accountId = rawId ? venueOwner.get(rawId) : undefined;
    if (accountId) {
        const host = loadHost(accountId);
        const venue = host.state.venues.find(v => String(v.id) === rawId && !v.deleted);
        if (venue) return res.json({ found: true, matchedBy: 'id', venueId: venue.id, name: venue.name, color: venue.color, code: venue.code });
    }
    return res.json({ found: false });
});

// Change a venue's code (admin, own venues only). Codes are 3-10
// letters/numbers, case-insensitive, unique across the whole server.
app.post('/api/venues/code', requireAdmin, (req, res) => {
    const h = req.hostEntry;
    const venue = h.state.venues.find(v => String(v.id) === String((req.body || {}).id));
    if (!venue) return res.status(404).json({ error: 'Venue not found' });
    const code = String((req.body || {}).code || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{3,10}$/.test(code)) {
        return res.status(400).json({ error: 'Code must be 3-10 letters or numbers.' });
    }
    if (allVenueCodes(venue.id).has(code)) {
        return res.status(400).json({ error: 'That code is already in use by another venue.' });
    }
    venue.code = code;
    saveHost(h.accountId);
    res.json({ success: true, venue: publicVenue(venue) });
});

// Version update status (v3.9.65): the dashboard reads this on
// load and shows a dismissible notice when a newer version is
// known. This is a pure read of the last check's cached result;
// it never forces a re-check (the 6-hour server-side cadence
// governs fetches), and with no token configured it simply
// reports that no update is known. Any logged-in dashboard role
// may read it; the notice is informational only.
app.get('/api/update-check', requireAdmin, (req, res) => {
    // configured: the check needs no configuration since the
    // repo went public, so it always reports true; the field
    // stays in the payload for compatibility.
    res.json(UpdateCheck.buildUpdateStatus(updateCheckCache, VERSION, true));
});

// The effective Spotify redirect URI for this instance, and where
// it came from. An explicit SPOTIFY_REDIRECT_URI in the server .env
// wins. Otherwise the URI is derived from SITE_URL, because it is
// always the player page on the instance's own public address
// (SITE_URL + /player/): a deploy that sets SITE_URL, the normal
// case, needs no second setting. The Dec 7, 2026 turnitupent.us
// install proved the need: SITE_URL was set but the Spotify URI
// was not, and the player panel could only say "not configured"
// without naming the URI the install actually required. Both
// unset: '' here, and the player derives the candidate from its
// own address and names it in the hint instead.
function spotifyRedirectConfig() {
    const explicit = (process.env.SPOTIFY_REDIRECT_URI || '').trim();
    if (explicit) return { uri: explicit, source: 'env' };
    const site = (process.env.SITE_URL || '').trim().replace(/\/+$/, '');
    if (site) return { uri: site + '/player/', source: 'siteUrl' };
    return { uri: '', source: '' };
}

// Public config for one venue: theme, requests on/off, live poll.
// venueId or code query param selects the venue; without either,
// the owner's active venue is used. spotifyRedirectUri is instance
// config (see spotifyRedirectConfig): the player needs it for the
// Spotify link flow, and it is not a secret (it must match the URI
// registered in the operator's Spotify app).
app.get('/api/config', (req, res) => {
    const { host, venue } = resolvePublicHost(req);
    const redirect = spotifyRedirectConfig();
    res.json({
        ...publicVenue(venue),
        requestsEnabled: host.state.requestsEnabled,
        activePoll: publicPoll(activePollFor(host, venue.id)),
        version: VERSION,
        spotifyRedirectUri: redirect.uri,
        spotifyRedirectUriSource: redirect.source
    });
});

app.post('/api/admin/toggle-requests', requireAdmin, (req, res) => {
    const h = req.hostEntry;
    h.state.requestsEnabled = !h.state.requestsEnabled;
    saveHost(h.accountId);
    res.json({ success: true, requestsEnabled: h.state.requestsEnabled });
});

// --- HOST SETTINGS ---
// Public read: the singer pages need these to render (tip button,
// history button, request fields, initials on queue). Venue-scoped.
app.get('/api/settings', (req, res) => {
    const { host, venue } = resolvePublicHost(req);
    // v3.3: tip lives on the venue now, not the host. The singer pages
    // read tipEnabled/tipUrl/tipLabel from here, so they need no change.
    // Host-level tip settings are kept only as a fallback for very old data.
    res.json({
        ...host.state.settings,
        tipEnabled: venue && venue.tipEnabled !== undefined ? !!venue.tipEnabled : host.state.settings.tipEnabled,
        tipUrl: venue && typeof venue.tipUrl === 'string' ? venue.tipUrl : (host.state.settings.tipUrl || ''),
        tipLabel: venue && typeof venue.tipLabel === 'string' && venue.tipLabel ? venue.tipLabel : (host.state.settings.tipLabel || 'Tip the Host'),
        footer: getFooterSettings()
    });
});

// Admin read: settings plus the public-history kill-switch.
app.get('/api/admin/settings', requireAdmin, (req, res) => {
    res.json({ ...req.hostEntry.state.settings, publicHistoryEnabled: req.hostEntry.state.publicHistoryEnabled, footer: getFooterSettings() });
});

// Admin write: partial update, only known keys, validated types.
// Accepts publicHistoryEnabled too (it lives outside settings).
app.post('/api/admin/settings', requireAdmin, (req, res) => {
    const h = req.hostEntry;
    const body = req.body || {};
    // requestShowInitials is gone from the writable keys (Dec 7,
    // 2026): the initials field always shows on the request dialog
    // and is always required, so there is no venue option left to
    // write. A legacy requestShowInitials value in a stored
    // settings object is simply never read any more.
    const boolKeys = ['tipEnabled', 'historyButtonEnabled', 'showInitialsOnQueue', 'requestShowSingers', 'requestShowPitch'];
    boolKeys.forEach(k => {
        if (typeof body[k] === 'boolean') h.state.settings[k] = body[k];
    });
    if (typeof body.tipUrl === 'string') {
        const url = body.tipUrl.trim().slice(0, 500);
        if (url === '' || /^https?:\/\//i.test(url)) h.state.settings.tipUrl = url;
    }
    if (typeof body.tipLabel === 'string') {
        h.state.settings.tipLabel = body.tipLabel.trim().slice(0, 60) || DEFAULT_SETTINGS.tipLabel;
    }
    if (typeof body.publicHistoryEnabled === 'boolean') {
        h.state.publicHistoryEnabled = body.publicHistoryEnabled;
    }
    saveHost(h.accountId);
    res.json({ success: true, settings: { ...h.state.settings, publicHistoryEnabled: h.state.publicHistoryEnabled } });
});

// --- FOOTER OPTIONS (v3.2, owner only) ---
// Which footer items show on every host's singer pages. The
// singer pages read these through /api/settings (public) and
// combine them with the host's own settings.
app.get('/api/admin/footer-settings', requireAdmin, requireOwner, (req, res) => {
    res.json({ footer: getFooterSettings() });
});
app.post('/api/admin/footer-settings', requireAdmin, requireOwner, (req, res) => {
    const body = req.body || {};
    const footer = { ...getFooterSettings() };
    ['showTip', 'showSuggestions', 'showComments', 'showHistory'].forEach(k => {
        if (typeof body[k] === 'boolean') footer[k] = body[k];
    });
    saveFooterSettings(footer);
    res.json({ success: true, footer });
});

// ============================================================
// ROUTES: POLLS (per host, keyed by venue + month/year)
// ============================================================
app.get('/api/polls', (req, res) => {
    const { host, venue } = resolvePublicHost(req);
    const venueId = req.query.venueId ? String(req.query.venueId) : String(venue.id);
    const month = req.query.month ? parseInt(req.query.month) : null;
    const year = req.query.year ? parseInt(req.query.year) : null;

    if (month && year) {
        const poll = pollFor(host, venueId, month, year);
        if (poll) return res.json({ ...publicPoll(poll), exists: true });
        const latest = [...host.state.polls].reverse().find(p => String(p.venueId) === venueId);
        return res.json({
            venueId, month, year,
            targetMonthYear: monthYearLabel(month, year),
            active: false,
            exists: false,
            options: latest ? latest.options.map(o => ({ id: o.id, text: o.text, votes: 0 })) : []
        });
    }

    const poll = activePollFor(host, venueId);
    if (poll) return res.json({ ...publicPoll(poll), exists: true });
    const now = new Date();
    return res.json({
        venueId, month: now.getMonth() + 1, year: now.getFullYear(),
        targetMonthYear: monthYearLabel(now.getMonth() + 1, now.getFullYear()),
        active: false, exists: false, options: []
    });
});

app.get('/api/polls/history', requireAdmin, (req, res) => {
    const h = req.hostEntry;
    // v3.4: newest first, oldest last.
    const history = h.state.polls.map(p => {
        const venue = h.state.venues.find(v => String(v.id) === String(p.venueId)) || { name: 'Unknown Venue' };
        return { ...p, venueName: venue.name };
    }).sort((a, b) => (b.year - a.year) || (b.month - a.month));
    res.json(history);
});

// Delete one month's poll for one venue (v3.4). The poll is found by
// its natural key (venue + month + year); polls have no id of their
// own. Deleting the current month's live poll leaves singers with
// no poll until the host saves a new one in Poll Manager.
app.delete('/api/polls/:venueId/:month/:year', requireAdmin, (req, res) => {
    const h = req.hostEntry;
    const venueId = String(req.params.venueId);
    const month = parseInt(req.params.month);
    const year = parseInt(req.params.year);
    if (!h.state.venues.some(v => String(v.id) === venueId)) {
        return res.status(404).json({ error: 'Venue not found' });
    }
    if (!(month >= 1 && month <= 12) || !(year >= 2000 && year <= 2100)) {
        return res.status(400).json({ error: 'Invalid month/year' });
    }
    const before = h.state.polls.length;
    h.state.polls = h.state.polls.filter(p => !(String(p.venueId) === venueId && p.month === month && p.year === year));
    if (h.state.polls.length === before) return res.status(404).json({ error: 'Poll not found' });
    saveHost(h.accountId);
    res.json({ success: true });
});

// Clear ALL poll history for the calling host (v3.4): every venue,
// every month, including the current month's live poll. The host
// recreates a poll by saving one in Poll Manager.
app.post('/api/polls/clear', requireAdmin, (req, res) => {
    const h = req.hostEntry;
    const count = h.state.polls.length;
    h.state.polls = [];
    saveHost(h.accountId);
    res.json({ success: true, cleared: count });
});

// Save a poll for one venue + month/year. Saving a month that has no
// record yet CREATES it with all votes at zero (that is the monthly
// rollover). Saving an existing month keeps its votes, matched by
// option id. The saved poll becomes the venue's live poll.
app.post('/api/polls/save', requireAdmin, (req, res) => {
    const h = req.hostEntry;
    const venueId = String(req.body.venueId);
    const month = parseInt(req.body.month);
    const year = parseInt(req.body.year);
    const options = Array.isArray(req.body.options) ? req.body.options : null;
    if (!venueId || !(month >= 1 && month <= 12) || !(year >= 2000 && year <= 2100) || !options) {
        return res.status(400).json({ error: 'venueId, a valid month/year, and options are required' });
    }
    if (!h.state.venues.some(v => String(v.id) === venueId)) {
        return res.status(404).json({ error: 'Venue not found' });
    }

    let poll = pollFor(h, venueId, month, year);
    const isNew = !poll;
    if (isNew) {
        poll = { venueId, month, year, targetMonthYear: monthYearLabel(month, year), active: false, options: [] };
        h.state.polls.push(poll);
    }
    const oldVotes = new Map((poll.options || []).map(o => [o.id, o.votes || 0]));
    poll.options = options
        .filter(o => o && String(o.text || '').trim())
        .map((o, i) => {
            const id = parseInt(o.id) || (Date.now() + i);
            return { id, text: String(o.text).trim().slice(0, 120), votes: isNew ? 0 : (oldVotes.get(id) || 0) };
        });
    poll.targetMonthYear = monthYearLabel(month, year);

    h.state.polls.forEach(p => { if (String(p.venueId) === venueId) p.active = (p === poll); });
    saveHost(h.accountId);
    res.json({ success: true, poll });
});

// One vote per browser per poll: the server sets a random voter id
// cookie (the singer's browser keeps it); the poll stores only its
// SHA-256 hash, never the id itself. Clearing cookies lets someone
// vote again, but a single click can no longer stuff the ballot.
// (Per-IP limiting would be wrong here: a whole bar shares one
// Wi-Fi address.)
function voterIdFrom(req) {
    const cookie = req.headers.cookie || '';
    const m = cookie.match(/(?:^|;\s*)karaoke_voter=([A-Za-z0-9_-]{16,64})/);
    return m ? m[1] : null;
}
function voterHash(id) { return crypto.createHash('sha256').update(id).digest('hex'); }
// Public view of a poll: the voter-hash list is server-side only.
function publicPoll(p) {
    if (!p) return null;
    const { voters, ...rest } = p;
    return rest;
}
app.post('/api/polls/vote', publicLimiter, (req, res) => {
    const { host } = resolvePublicHost(req);
    const venueId = String(req.body.venueId);
    const poll = activePollFor(host, venueId);
    if (!poll) return res.status(404).json({ error: 'Poll not found' });

    const option = poll.options.find(o => o.id === parseInt(req.body.optionId));
    if (!option) return res.status(404).json({ error: 'Option not found' });

    let voter = voterIdFrom(req);
    let isNewVoter = false;
    if (!voter) {
        voter = crypto.randomBytes(16).toString('hex');
        isNewVoter = true;
    }
    if (!Array.isArray(poll.voters)) poll.voters = [];
    const hash = voterHash(voter);
    if (poll.voters.includes(hash)) {
        return res.status(400).json({ error: 'You already voted in this poll.' });
    }
    poll.voters.push(hash);
    option.votes = (option.votes || 0) + 1;
    saveHost(host.accountId);
    if (isNewVoter) {
        res.setHeader('Set-Cookie', `karaoke_voter=${voter}; Path=/; Max-Age=${365 * 24 * 3600}; HttpOnly; SameSite=Lax`);
    }
    res.json({ success: true, poll: publicPoll(poll) });
});

// ============================================================
// ROUTES: KARAOKE SYSTEM
// ============================================================

// Song search (public). Dec 7, 2026: the ONE shared songbook
// (songs.json) answers first, for every venue, whenever it has
// songs: it is the book the owner curates in the Songs dialog
// and by CSV upload (Bruce: the Songs button is how he updates
// the public songbook, so the two are the same database). Only
// when no songbook is set does a venue's mirrored player
// catalog answer instead (same bounded-term rules), so singers
// at a bookless venue still see what the player there can
// play, with the trackId the player needs. `source` tells the
// singer page which one answered.
app.get('/api/songs', publicLimiter, (req, res) => {
    // Bounded: a 100-char query with at most 5 terms keeps the
    // 96k-song scan short no matter what a client sends.
    const rawQuery = (req.query.q || '').trim().slice(0, 100);
    const { venue } = resolvePublicHost(req);
    if (songs.length > 0) {
        const { terms, matches } = searchLibrary(rawQuery);
        if (terms.length === 0) {
            return res.json({ total: songs.length, items: [], source: 'songbook' });
        }
        return res.json({
            total: songs.length,
            items: matches.slice(0, 100).map(s => ({ artist: s.artist, title: s.title })),
            source: 'songbook'
        });
    }
    const catalog = venue ? loadPlayerCatalog(venue) : null;
    if (catalog && Array.isArray(catalog.catalog) && catalog.catalog.length > 0) {
        if (!rawQuery) {
            return res.json({ total: catalog.catalog.length, items: [], source: 'player' });
        }
        const terms = foldText(rawQuery).split(/\s+/).filter(Boolean).slice(0, 5);
        if (terms.length === 0) {
            return res.json({ total: catalog.catalog.length, items: [], source: 'player' });
        }
        const items = [];
        for (const c of catalog.catalog) {
            const title = foldText(c.title);
            const artist = foldText(c.artist);
            if (!terms.every(term => title.includes(term) || artist.includes(term))) continue;
            items.push({ artist: c.artist, title: c.title, key: c.key || '', genre: c.genre || '', trackId: c.trackId || '' });
            if (items.length === 100) break;
        }
        return res.json({ total: catalog.catalog.length, items, source: 'player' });
    }
    const { terms, matches } = searchLibrary(rawQuery);
    if (terms.length === 0) {
        return res.json({ total: songs.length, items: [], source: 'library' });
    }
    res.json({
        total: songs.length,
        items: matches.slice(0, 100).map(s => ({ artist: s.artist, title: s.title })),
        source: 'library'
    });
});

// A singer's request goes to the INBOX of the host who owns the
// venue (venueId in the body). The host accepts it into the rotation.
app.post('/api/request', publicLimiter, (req, res) => {
    const { host, venue } = resolvePublicHost(req);
    const st = host.state;
    if (!st.requestsEnabled) {
        return res.status(400).json({ error: "Song requests are currently paused by the host." });
    }
    const { name, singers, pitch, artist, title, trackId, fromHistory } = req.body || {};
    let { initials } = req.body || {};
    if (!name || !artist || !title ||
        typeof name !== 'string' || typeof initials !== 'string' ||
        typeof artist !== 'string' || typeof title !== 'string') {
        return res.status(400).json({ error: "Name, initials, artist, and title are all required." });
    }
    // Clean + bound every field BEFORE the cap/duplicate checks, so
    // the checks and the stored row agree (no case/whitespace
    // bypass of the duplicate guard, no unbounded strings stored).
    const cleanName = name.trim().slice(0, 60);
    const cleanArtist = artist.trim().slice(0, 120);
    const cleanTitle = title.trim().slice(0, 120);
    if (!cleanName || !cleanArtist || !cleanTitle) {
        return res.status(400).json({ error: "Name, initials, artist, and title are all required." });
    }
    // Name AND initials are both required (Bruce, Dec 7, 2026):
    // a singer cannot submit a song without the pair. The pair is
    // the singer's history lookup key; there is no venue option
    // to hide or soften the initials field any more, and no
    // deriving initials from the name. Requests that arrived
    // without the pair are how history entries with blank keys
    // were created: nobody could look them up, and the dashboard
    // could not even delete them.
    const cleanInitials = initials.trim().slice(0, 3).toUpperCase();
    if (!cleanInitials) {
        return res.status(400).json({ error: "Name, initials, artist, and title are all required." });
    }
    initials = cleanInitials;

    // The 5-song cap and the duplicate guard count the inbox
    // (not yet accepted), the rotation (already accepted), and,
    // for a venue with the browser player on, the player's
    // synced queue. A request in any of those counts
    // toward the singer's 5, so the counts are added together.
    const mine = [...st.inbox, ...st.queue].filter(q =>
        q.name.toLowerCase() === cleanName.toLowerCase() &&
        q.initials.toLowerCase() === initials.toLowerCase()
    );
    // v3.9.13: the player's queue and pending list count too.
    // The player queue carries a singer name, not initials, so
    // it matches on name only; the pending list carries both.
    let playerMine = [];
    if (venue && browserPlayerOn(venue, host.accountId)) {
        const ps = loadPlayerState(venue);
        playerMine = [
            ...ps.pendingRequests.map(r => ({ name: r.name || '', initials: r.initials || '', artist: r.artist, title: r.title, fromQueue: false })),
            ...ps.queue.map(q => ({ name: q.singer || '', initials: '', artist: q.artist, title: q.title, fromQueue: true }))
        ].filter(q => q.name.toLowerCase() === cleanName.toLowerCase() &&
            (q.fromQueue || q.initials.toLowerCase() === initials.toLowerCase()));
    }

    if (mine.length + playerMine.length >= 5) {
        return res.status(400).json({ error: "Song cap reached! You can only have 5 songs in the queue at a time." });
    }
    const isDup = q => foldText(q.artist) === foldText(cleanArtist) && foldText(q.title) === foldText(cleanTitle);
    if (mine.some(isDup) || playerMine.some(isDup)) {
        return res.status(400).json({ error: "You already have that song in the queue." });
    }
    const singerCount = Math.min(4, Math.max(1, parseInt(singers) || 1));
    const pitchVal = Math.min(5, Math.max(-5, parseInt(pitch) || 0));
    const pitchStr = pitchVal > 0 ? `+${pitchVal}` : `${pitchVal}`;
    // v3.7: the singer page sends trackId when the song came from
    // a player catalog result; it is the first candidate in the
    // silent auto-attach order (see resolveAutoAttach).
    const cleanTrackId = (trackId === undefined || trackId === null || String(trackId) === '')
        ? null : String(trackId).slice(0, 100);

    // New Requests holding pen (restored Dec 6, 2026, reversing
    // the v3.9.64 direct insert after live use: Bruce found
    // submissions landing straight in Tonight's Queue, with no
    // host say, "a problem"). A fresh request NEVER enters a
    // queue at submission; the one exception is the verified
    // history re-request directly below, which Bruce exempted
    // the same day. For a player venue it parks in the venue's
    // pendingRequests, in the shared player-state file, where
    // it survives with no dashboard or player open until the
    // host accepts it (with a track, from the dashboard track
    // picker) or rejects it. For a player-off venue it parks in
    // the local inbox, the same pen the dashboard shows there.
    // The silent auto-attach order still runs for a player
    // venue, but only to compute a SUGGESTION the dashboard
    // picker badges for the host: nothing is attached, queued,
    // or written to singer history at submission (an unaccepted
    // request is not a queued item, so it earns no history
    // entry; the entry is written when the host's accept
    // attaches a track to the queued row).
    const item = {
        name: cleanName, initials,
        singers: singerCount, pitch: pitchStr,
        artist: cleanArtist, title: cleanTitle,
        trackId: cleanTrackId
    };
    // History re-request exemption (Bruce, Dec 6, 2026: "I'm
    // okay with songs from the history going straight to
    // tonight's rotation"). A Sing Again from the singer's own
    // history carries the remembered track and bypasses the
    // pen, inserting directly into Tonight's Queue exactly as
    // a host add does. The exemption is verified, not trusted:
    // the submitted trackId must BE the remembered pick for
    // this singer+song (the same lookup the insert's
    // auto-attach uses), so a fresh catalog pick or a forged
    // flag still parks below. The cap and duplicate guards
    // above have already run against the pen and both queues,
    // and the insert re-checks them against the live queue;
    // either refusal is returned to the singer as an error,
    // never parked silently.
    if (fromHistory && cleanTrackId) {
        const pick = rememberedPickFor(host, cleanName, initials, cleanArtist, cleanTitle);
        if (pick && String(pick.trackId).slice(0, 100) === cleanTrackId) {
            if (venue && browserPlayerOn(venue, host.accountId)) {
                const result = directInsertPlayerQueue(host, venue, item);
                if (result.error) return res.status(400).json({ error: result.error });
                return res.json({ success: true, status: 'queued', via: 'player', queueId: result.queueItem.queueId, trackId: result.trackId });
            }
            const row = insertLocalQueue(host, venue, item);
            saveHost(host.accountId);
            return res.json({ success: true, status: 'queued', via: 'local', queueId: String(row.id), trackId: row.trackId });
        }
    }
    if (venue && browserPlayerOn(venue, host.accountId)) {
        const ps = loadPlayerState(venue);
        // Safety valve: an unmoderated pen can't grow without
        // bound (every request costs file writes on save).
        if (ps.pendingRequests.length >= 500) {
            return res.status(400).json({ error: "The request list is full right now. Please try again in a bit." });
        }
        const attach = resolveAutoAttach(host, venue, item, cleanTrackId);
        const requestId = 'pr-' + Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
        ps.pendingRequests.push({
            id: requestId,
            name: cleanName, initials,
            singers: singerCount, pitch: pitchStr,
            artist: cleanArtist, title: cleanTitle,
            timestamp: new Date().toISOString(),
            ...(cleanTrackId ? { trackId: cleanTrackId } : {}),
            ...(attach.trackId ? { suggestedTrackId: attach.trackId } : {})
        });
        ps.updatedAt = new Date().toISOString();
        savePlayerState(ps);
        return res.json({ success: true, status: 'pending', via: 'player', requestId });
    }
    // Safety valve: an unmoderated inbox can't grow without
    // bound (every request costs file writes on save).
    if (st.inbox.length >= 500) {
        return res.status(400).json({ error: "The request inbox is full right now. Please try again in a bit." });
    }
    st.inbox.push({
        id: st.queueIdCounter++,
        name: cleanName,
        initials,
        singers: singerCount,
        pitch: pitchStr,
        artist: cleanArtist, title: cleanTitle,
        timestamp: new Date(),
        ...(cleanTrackId ? { trackId: cleanTrackId } : {})
    });
    saveHost(host.accountId);
    res.json({ success: true, status: 'pending', via: 'local' });
});

// --- ROTATION ---
// Public view for singers: position + name only. Song titles and
// artists are deliberately NOT exposed here. Initials are included
// only when the host enabled them in Settings (default off: they
// are the key to the public history lookup, so they stay
// admin-only unless the host chooses otherwise). The admin view
// uses /api/rotation/status. Only the current rotation's singers
// are shown; an "End of Rotation" marker is appended when more
// rotations are waiting.
app.get('/api/rotation', (req, res) => {
    const { accountId, host, venue } = resolvePublicHost(req);
    const st = host.state;
    // Dec 8, 2026: for a browser-player venue the live queue
    // lives in the shared player-state file (the single source
    // of truth the player and dashboard both work from), NOT
    // in the host's local queue, which stays empty once the
    // player runs the show. This endpoint kept reading the
    // local queue, so the public queue page showed an empty
    // rotation all night while the shared file held the real
    // queue (Bruce, Dec 8, 2026). Read the same file the
    // dashboard reads, with the same current-rotation slice;
    // the local queue remains the source for venues whose
    // browser player has never run.
    let queue = st.queue;
    let currentRotation = st.currentRotation;
    if (venue && browserPlayerOn(venue, accountId)) {
        const ps = loadPlayerState(venue);
        queue = (ps.queue || []).map(q => ({
            name: q.singer || '', initials: q.initials || '',
            rotation: q.rotation, paused: q.paused
        }));
        currentRotation = ps.currentRotation || 1;
    }
    // Paused singers are hidden from the public view (they stepped away).
    const current = queue.filter(q => (q.rotation || 1) === currentRotation && !q.paused);
    const hasNext = queue.some(q => (q.rotation || 1) > currentRotation && !q.paused);
    const result = current.map((q, i) => st.settings.showInitialsOnQueue
        ? { position: i + 1, name: q.name, initials: q.initials }
        : { position: i + 1, name: q.name });
    if (hasNext) {
        result.push({ position: null, name: '--- End of Rotation ---', isMarker: true });
    }
    res.json(result);
});

// Advance to the next rotation. v3.5: stragglers from the old
// rotation are NOT removed anymore. They move to the next rotation
// number with the rest of the queue, so a mistaken tap can be
// undone by moving the boundary back instead of losing singers.
app.post('/api/rotation/next', requireAdmin, (req, res) => {
    const h = req.hostEntry;
    const st = h.state;
    // Move any leftover items from the old rotation (and older) into
    // the next rotation instead of deleting them.
    st.queue.forEach(q => { if ((q.rotation || 1) <= st.currentRotation) q.rotation = st.currentRotation + 1; });
    st.currentRotation++;
    sortQueueByRotation(h);
    saveHost(h.accountId);
    res.json({ success: true, currentRotation: st.currentRotation, queue: st.queue });
});

// Move the rotation boundary up or down.
// - 'up': the first song in the next rotation joins the current rotation.
// - 'down': the last song in the current rotation moves to the next rotation.
app.post('/api/rotation/move-boundary', requireAdmin, (req, res) => {
    const h = req.hostEntry;
    const st = h.state;
    const { direction } = req.body || {};
    if (direction === 'up') {
        // Find the first item in the next rotation (lowest index with rotation > current)
        const idx = st.queue.findIndex(q => (q.rotation || 1) > st.currentRotation);
        if (idx === -1) return res.status(400).json({ error: 'No songs in the next rotation to move up.' });
        st.queue[idx].rotation = st.currentRotation;
    } else if (direction === 'down') {
        // Find the last item in the current rotation (highest index with rotation === current)
        let idx = -1;
        for (let i = st.queue.length - 1; i >= 0; i--) {
            if ((st.queue[i].rotation || 1) === st.currentRotation) { idx = i; break; }
        }
        if (idx === -1) return res.status(400).json({ error: 'No songs in the current rotation to move down.' });
        st.queue[idx].rotation = st.currentRotation + 1;
    } else {
        return res.status(400).json({ error: 'Direction must be "up" or "down".' });
    }
    sortQueueByRotation(h);
    saveHost(h.accountId);
    res.json({ success: true, queue: st.queue });
});

// Move the rotation boundary to a specific position (drag and drop).
// `index` is the queue position where the boundary should go: songs at
// positions 0..index-1 stay in the current rotation, songs at index and
// beyond move to the next rotation (if they were in current or next).
// Songs in higher rotations (3+) are untouched.
app.post('/api/rotation/move-boundary-to', requireAdmin, (req, res) => {
    const h = req.hostEntry;
    const st = h.state;
    const { index } = req.body || {};
    const targetIndex = parseInt(index);
    if (isNaN(targetIndex) || targetIndex < 0 || targetIndex > st.queue.length) {
        return res.status(400).json({ error: 'Invalid index.' });
    }
    st.queue.forEach((item, i) => {
        const rot = item.rotation || 1;
        if (rot !== st.currentRotation && rot !== st.currentRotation + 1) return; // leave higher rotations alone
        if (i < targetIndex) {
            item.rotation = st.currentRotation;
        } else {
            item.rotation = st.currentRotation + 1;
        }
    });
    sortQueueByRotation(h);
    saveHost(h.accountId);
    res.json({ success: true, queue: st.queue });
});

// Get rotation status for admin: current rotation number,
// counts per rotation, and the full queue grouped by rotation.
app.get('/api/rotation/status', requireAdmin, (req, res) => {
    const st = req.hostEntry.state;
    const byRotation = {};
    st.queue.forEach(q => {
        const r = q.rotation || 1;
        if (!byRotation[r]) byRotation[r] = [];
        byRotation[r].push(q);
    });
    res.json({
        currentRotation: st.currentRotation,
        rotations: byRotation,
        totalInQueue: st.queue.length
    });
});

// ============================================================
// ROUTES: INBOX & QUEUE (admin, per host)
// ============================================================
app.get('/api/inbox', requireAdmin, (req, res) => res.json(req.hostEntry.state.inbox));

app.post('/api/inbox/:id/accept', requireAdmin, (req, res) => {
    const h = req.hostEntry;
    const st = h.state;
    const id = parseInt(req.params.id);
    const index = st.inbox.findIndex(q => q.id === id);
    if (index === -1) return res.status(404).json({ error: 'Not found' });
    const [item] = st.inbox.splice(index, 1);
    // Assign rotation. If singer already has a song in the current
    // rotation, the new song goes to the next rotation.
    item.rotation = assignRotation(h, item.name, item.initials);
    st.queue.push(item);
    sortQueueByRotation(h);
    if (item.trackId) {
        const venue = activeVenueOf(h);
        if (venue) {
            recordAttachedHistory(h, {
                queueId: String(item.id), type: 'attach',
                name: item.name, initials: item.initials,
                artist: item.artist, title: item.title,
                pitch: String(item.pitch || '0'), singers: item.singers,
                trackId: item.trackId, filePath: null
            }, venue);
        }
    }
    saveHost(h.accountId);
    res.json({ success: true, position: st.queue.length });
});

app.post('/api/inbox/:id/dismiss', requireAdmin, (req, res) => {
    const h = req.hostEntry;
    h.state.inbox = h.state.inbox.filter(q => q.id !== parseInt(req.params.id));
    saveHost(h.accountId);
    res.json({ success: true });
});

app.get('/api/queue', requireAdmin, (req, res) => res.json(req.hostEntry.state.queue));

// Add a song from singer history directly to the rotation queue.
// The host picks a song from a singer's history; it goes straight to
// the queue (not the inbox). Uses the singer's name/initials and the
// pitch they used last time for this song. Assigns rotation so a singer
// doesn't sing twice in one rotation. Also used by Singer Mode for
// host-assisted requests.
app.post('/api/queue/add-from-history', requireAdmin, (req, res) => {
    const h = req.hostEntry;
    const st = h.state;
    const { name, initials, artist, title, pitch, singers, trackId } = req.body || {};
    if (!name || !initials || !artist || !title) {
        return res.status(400).json({ error: 'Name, initials, artist, and title are all required.' });
    }
    // Clean + bound before the checks, same as /api/request.
    const cleanName = String(name).trim().slice(0, 60);
    const cleanInitials = String(initials).trim().slice(0, 3).toUpperCase();
    const cleanArtist = String(artist).trim().slice(0, 120);
    const cleanTitle = String(title).trim().slice(0, 120);
    const cleanPitch = Math.max(-5, Math.min(5, parseInt(pitch) || 0));
    const cleanSingers = Math.max(1, Math.min(4, parseInt(singers) || 1));
    const cleanTrackId = (trackId === undefined || trackId === null || String(trackId) === '')
        ? null : String(trackId).slice(0, 100);

    // Same 5-song cap and duplicate guard as web requests, and
    // counting the same lists: the inbox, the local queue, and,
    // for a venue with the browser player on, the player's queue
    // and pending list. The singer duplicate check in /api/request
    // reads exactly these lists, so the two can no longer
    // disagree about what "in the queue" means.
    const mine = [...st.inbox, ...st.queue].filter(q =>
        q.name.toLowerCase() === cleanName.toLowerCase() &&
        q.initials.toLowerCase() === cleanInitials.toLowerCase()
    );
    // v3.9.13: the player's queue and pending list count too.
    // The player queue carries a singer name, not initials, so
    // it matches on name only; the pending list carries both.
    let playerMine = [];
    const venue = activeVenueOf(h);
    if (venue && browserPlayerOn(venue, h.accountId)) {
        const ps = loadPlayerState(venue);
        playerMine = [
            ...ps.pendingRequests.map(r => ({ name: r.name || '', initials: r.initials || '', artist: r.artist, title: r.title, fromQueue: false })),
            ...ps.queue.map(q => ({ name: q.singer || '', initials: '', artist: q.artist, title: q.title, fromQueue: true }))
        ].filter(q => q.name.toLowerCase() === cleanName.toLowerCase() &&
            (q.fromQueue || q.initials.toLowerCase() === cleanInitials.toLowerCase()));
    }
    if (mine.length + playerMine.length >= 5) {
        return res.status(400).json({ error: 'Song cap reached! This singer already has 5 songs in the queue.' });
    }
    const isDup = q => foldText(q.artist) === foldText(cleanArtist) && foldText(q.title) === foldText(cleanTitle);
    if (mine.some(isDup) || playerMine.some(isDup)) {
        // The duplicate marker lets the dashboard phrase the
        // refusal as what it is (already in Tonight's Rotation)
        // instead of a generic failure (Dec 7, 2026 live: a
        // history Add to Queue for a song already in the
        // rotation appeared to do nothing at all).
        return res.status(400).json({ error: 'This singer already has that song in the queue.', duplicate: true });
    }

    const pitchStr = cleanPitch > 0 ? `+${cleanPitch}` : `${cleanPitch}`;
    const item = {
        name: cleanName, initials: cleanInitials,
        singers: cleanSingers, pitch: pitchStr,
        artist: cleanArtist, title: cleanTitle,
        trackId: cleanTrackId
    };
    if (venue && browserPlayerOn(venue, h.accountId)) {
        // Direct insert (PR 1 of the queue redesign): with the
        // browser player on, the song writes straight into the
        // shared player queue file, exactly where the dashboard
        // and the player both read it. Pushing into st.queue
        // here made a phantom entry (the v3.9.42 report):
        // counted by the duplicate guard, visible nowhere,
        // removable nowhere. The silent auto-attach order
        // applies: the dashboard's picked trackId, then the
        // remembered pick, then a unique exact library match;
        // needsPick says no version resolved, so the row is
        // queued unattached for a host pick.
        const result = directInsertPlayerQueue(h, venue, item);
        if (result.error) return res.status(400).json({ error: result.error, ...(result.duplicate ? { duplicate: true } : {}) });
        return res.json({ success: true, via: 'player', queueId: result.queueItem.queueId, trackId: result.trackId, needsPick: !result.trackId });
    }

    const row = insertLocalQueue(h, venue, item);
    saveHost(h.accountId);
    res.json({ success: true, via: 'local', position: st.queue.length, queueId: row.id, trackId: row.trackId || null });
});

// Rescue a song stuck in the local queue while the browser
// player is on (a phantom entry from before the direct-insert
// redesign, or an Undo Sung restore). Direct-inserts it into
// the shared player queue file the same way add-from-history
// does, and drops it from the local queue, so the dashboard's
// "not in the player" section can send it on instead of only
// deleting it. The silent auto-attach order applies: a body
// trackId (the host's pick) first, then the remembered pick,
// then a unique exact library match.
app.post('/api/queue/:id/send-to-player', requireAdmin, (req, res) => {
    const h = req.hostEntry;
    const st = h.state;
    const id = parseInt(req.params.id);
    const idx = st.queue.findIndex(q => q.id === id);
    if (idx === -1) return res.status(404).json({ error: 'Not found' });
    const venue = activeVenueOf(h);
    if (!venue || !browserPlayerOn(venue, h.accountId)) {
        return res.status(400).json({ error: 'The browser player is not on for this venue.' });
    }
    const item = st.queue[idx];
    // Duplicate guard against the player queue, so a song
    // already there is not sent twice.
    const ps = loadPlayerState(venue);
    const isDup = q => foldText(q.artist) === foldText(item.artist) && foldText(q.title) === foldText(item.title);
    const inPlayerQueue = ps.queue.some(q =>
        String(q.singer || '').toLowerCase() === String(item.name || '').toLowerCase() && isDup(q));
    if (inPlayerQueue) {
        return res.status(400).json({ error: 'This song is already in the player queue.' });
    }
    const body = req.body || {};
    const explicitTrackId = (body.trackId === undefined || body.trackId === null || String(body.trackId) === '')
        ? null : String(body.trackId).slice(0, 100);
    const result = directInsertPlayerQueue(h, venue, {
        name: item.name, initials: item.initials,
        singers: Math.max(1, Math.min(4, parseInt(item.singers) || 1)),
        pitch: String(item.pitch || '0'),
        artist: item.artist, title: item.title,
        trackId: explicitTrackId || item.trackId || null
    });
    if (result.error) return res.status(400).json({ error: result.error });
    st.queue.splice(idx, 1);
    saveHost(h.accountId);
    res.json({ success: true, queueId: result.queueItem.queueId, trackId: result.trackId, needsPick: !result.trackId });
});

app.post('/api/queue/:id/done', requireAdmin, (req, res) => {
    // "done" means SUNG (logged, see /api/queue/:id/sung)
    const h = req.hostEntry;
    const st = h.state;
    const item = st.queue.find(q => q.id === parseInt(req.params.id));
    st.queue = st.queue.filter(q => q.id !== parseInt(req.params.id));
    if (item) {
        st.sung.push({ ...item, sungAt: new Date() });
        // An attached insert already recorded its history
        // entry; an unattached row's sing is recorded here
        // with no track (recordSungHistory stores no trackId
        // when the row has none).
        if (!hasAttachHistory(h, activeVenueOf(h), item.id, item.name, item.initials)) {
            recordSungHistory(h, item, activeVenueOf(h));
        }
    }
    const advanced = maybeAdvanceRotation(h);
    saveHost(h.accountId);
    res.json({ success: true, currentRotation: st.currentRotation, advanced });
});

app.post('/api/queue/:id/sung', requireAdmin, (req, res) => {
    const h = req.hostEntry;
    const st = h.state;
    const item = st.queue.find(q => q.id === parseInt(req.params.id));
    if (!item) return res.status(404).json({ error: 'Not found' });
    st.queue = st.queue.filter(q => q.id !== item.id);
    st.sung.push({ ...item, sungAt: new Date() });
    if (!hasAttachHistory(h, activeVenueOf(h), item.id, item.name, item.initials)) {
        recordSungHistory(h, item, activeVenueOf(h));
    }
    const advanced = maybeAdvanceRotation(h);
    saveHost(h.accountId);
    res.json({ success: true, currentRotation: st.currentRotation, advanced });
});

// Undo the last "mark sung". Restores the most recently sung
// item to the front of the queue with its original rotation, removes
// it from tonight's sung list, and removes the history entry that
// was just recorded for it (so a mistaken check doesn't pollute
// the singer's history).
app.post('/api/sung/undo', requireAdmin, (req, res) => {
    const h = req.hostEntry;
    const st = h.state;
    const last = st.sung.pop();
    if (!last) return res.status(400).json({ error: 'Nothing to undo.' });
    // Remove the matching history entry (most recent one for this singer+song)
    for (let i = h.history.length - 1; i >= 0; i--) {
        const x = h.history[i];
        if (x.name === last.name && x.initials === last.initials &&
            x.artist === last.artist && x.title === last.title) {
            h.history.splice(i, 1);
            break;
        }
    }
    const { sungAt, ...item } = last;
    st.queue.unshift(item);
    sortQueueByRotation(h);
    saveHost(h.accountId);
    res.json({ success: true, restored: { name: item.name, title: item.title } });
});

// Pause / resume a singer in the queue. A paused singer keeps
// their spot but is hidden from the public rotation view and shown
// greyed out in admin until resumed. For smoke breaks, bathroom
// runs, or singers who stepped away.
app.post('/api/queue/:id/pause', requireAdmin, (req, res) => {
    const h = req.hostEntry;
    const item = h.state.queue.find(q => q.id === parseInt(req.params.id));
    if (!item) return res.status(404).json({ error: 'Not found' });
    item.paused = !item.paused;
    saveHost(h.accountId);
    res.json({ success: true, paused: item.paused });
});

app.post('/api/queue/:id/remove', requireAdmin, (req, res) => {
    // The X button: singer left early or changed their mind. No log entry.
    // A manual delete: an attached insert's history entry goes
    // with the row (the attach-based rule, same as the player
    // queue's manual delete).
    const h = req.hostEntry;
    const id = parseInt(req.params.id);
    const item = h.state.queue.find(q => q.id === id);
    h.state.queue = h.state.queue.filter(q => q.id !== id);
    if (item) {
        const venue = activeVenueOf(h);
        if (venue) removeAttachedHistory(h, String(id), venue, { name: item.name, initials: item.initials });
    }
    saveHost(h.accountId);
    res.json({ success: true });
});

// Edit a queue entry's details (singer name, initials, song,
// singers count, pitch). Used by the admin edit modal.
app.post('/api/queue/:id/edit', requireAdmin, (req, res) => {
    const h = req.hostEntry;
    const id = parseInt(req.params.id);
    const item = h.state.queue.find(q => q.id === id);
    if (!item) return res.status(404).json({ error: 'Not found' });
    const { name, initials, artist, title, singers, pitch } = req.body || {};
    if (name !== undefined) item.name = String(name).trim().slice(0, 60);
    if (initials !== undefined) item.initials = String(initials).trim().slice(0, 3).toUpperCase();
    if (artist !== undefined) item.artist = String(artist).trim().slice(0, 120);
    if (title !== undefined) item.title = String(title).trim().slice(0, 120);
    if (singers !== undefined) item.singers = Math.max(1, Math.min(10, parseInt(singers) || 1));
    if (pitch !== undefined) {
        // Same -5..+5 range and "+2"/"0" format as /api/request.
        const p = Math.max(-5, Math.min(5, parseInt(pitch) || 0));
        item.pitch = p > 0 ? `+${p}` : `${p}`;
    }
    saveHost(h.accountId);
    res.json({ success: true, item });
});

// v3.9.38: Sung Tonight covers songs the browser player
// marked sung, not just ones the host marked in the dashboard.
// The player sync keeps its own sung list in the venue's
// player state (and the singer history), but the host's local
// state.sung never learned about them, so a song the player
// finished stayed out of Sung Tonight even though the queue
// mirror had already dropped it. When the browser player is on
// for the active venue, append its sung entries (normalised to
// the local shape, flagged fromPlayer) after the local ones.
// Read-only: Undo still only restores locally-marked songs
// (see /api/sung/undo), and the dashboard only shows the Undo
// button when a local entry exists. Clearing is not read-only
// and covers both halves (see /api/sung/clear below): the
// local list empties, the shared file's sung list empties at
// the same moment, and a queued sung-clear command makes the
// player empty its own copy, without which its next sync
// would write the old entries straight back.
app.get('/api/sung', requireAdmin, (req, res) => {
    const h = req.hostEntry;
    const local = Array.isArray(h.state.sung) ? h.state.sung : [];
    const venue = activeVenueOf(h);
    if (!browserPlayerOn(venue, h.accountId)) return res.json(local);
    const pstate = loadPlayerState(venue);
    const fromPlayer = (Array.isArray(pstate.sung) ? pstate.sung : [])
        .filter(x => x && typeof x === 'object' && x.queueId)
        .map(x => ({
            name: x.singer || '',
            initials: x.initials || '',
            artist: x.artist || '',
            title: x.title || '',
            pitch: (x.pitch === null || x.pitch === undefined) ? '0' : String(x.pitch),
            singers: 1,
            sungAt: x.sungAt || null,
            queueId: x.queueId,
            fromPlayer: true
        }));
    res.json(local.concat(fromPlayer));
});

app.post('/api/sung/clear', requireAdmin, (req, res) => {
    const h = req.hostEntry;
    h.state.sung = [];
    saveHost(h.accountId);
    // The merged Sung Tonight list (see GET /api/sung) has a
    // second half: the browser player's sung list in the
    // shared player-state file. Clearing only the local half
    // left every player-marked entry in place, so for a
    // player-run show Clear looked like it did nothing
    // (Bruce's live report, Dec 7, 2026: the Village Idiot
    // file held 34 sung entries and the list never emptied;
    // an earlier comment here claimed the player's list "is
    // cleared from the player tab", but no such control
    // exists in the player). Clear both halves the way the
    // other dashboard queue mutations work (see the
    // player-command handler): the file empties HERE, at
    // command time, and a sung-clear command queues through
    // the same pendingCommands mechanism (same id shape) so
    // the player empties its own list when it picks the
    // command up. Until it does, a sync from that player can
    // write its old list back into the file for one poll
    // cycle; its first sync after applying the command
    // settles the file empty for good.
    const venue = activeVenueOf(h);
    if (browserPlayerOn(venue, h.accountId)) {
        const state = loadPlayerState(venue);
        state.sung = [];
        state.pendingCommands.push({ id: 'cmd-' + Date.now().toString(36) + crypto.randomBytes(4).toString('hex'), type: 'sung-clear' });
        state.updatedAt = new Date().toISOString();
        savePlayerState(state);
    }
    res.json({ success: true });
});

app.post('/api/queue/:id/move', requireAdmin, (req, res) => {
    const h = req.hostEntry;
    const st = h.state;
    const id = parseInt(req.params.id);
    const { direction } = req.body;
    const index = st.queue.findIndex(q => q.id === id);
    if (index === -1) return res.status(404).json({ error: 'Not found' });
    if (direction === 'up' && index > 0) {
        // Swap positions. If crossing a rotation boundary, the moved song
        // adopts the rotation of the song it swapped with, so it moves
        // into that rotation.
        const neighbor = st.queue[index - 1];
        const moved = st.queue[index];
        [st.queue[index - 1], st.queue[index]] = [moved, neighbor];
        if ((moved.rotation || 1) !== (neighbor.rotation || 1)) {
            moved.rotation = neighbor.rotation || 1;
        }
    } else if (direction === 'down' && index < st.queue.length - 1) {
        const neighbor = st.queue[index + 1];
        const moved = st.queue[index];
        [st.queue[index + 1], st.queue[index]] = [moved, neighbor];
        if ((moved.rotation || 1) !== (neighbor.rotation || 1)) {
            moved.rotation = neighbor.rotation || 1;
        }
    }
    sortQueueByRotation(h);
    saveHost(h.accountId);
    res.json({ success: true });
});

// Move a queue item to a specific position (drag and drop).
// The moved song adopts the rotation of the song it lands next to,
// so dragging across the rotation line moves it into that rotation.
app.post('/api/queue/:id/move-to', requireAdmin, (req, res) => {
    const h = req.hostEntry;
    const st = h.state;
    const id = parseInt(req.params.id);
    const { index: targetIndex } = req.body || {};
    const target = parseInt(targetIndex);
    const fromIndex = st.queue.findIndex(q => q.id === id);
    if (fromIndex === -1) return res.status(404).json({ error: 'Not found' });
    if (isNaN(target) || target < 0 || target >= st.queue.length) {
        return res.status(400).json({ error: 'Invalid target position.' });
    }
    if (fromIndex === target) return res.json({ success: true, queue: st.queue });
    const [moved] = st.queue.splice(fromIndex, 1);
    st.queue.splice(target, 0, moved);
    // Adopt the rotation of the neighbor at the landing spot so the
    // song joins the rotation it was dropped into.
    const neighbor = st.queue[target + (target > fromIndex ? -1 : 1)] || st.queue[target - 1] || st.queue[target + 1];
    if (neighbor && (moved.rotation || 1) !== (neighbor.rotation || 1)) {
        moved.rotation = neighbor.rotation || 1;
    }
    sortQueueByRotation(h);
    saveHost(h.accountId);
    res.json({ success: true, queue: st.queue });
});

app.post('/api/queue/clear', requireAdmin, (req, res) => {
    const h = req.hostEntry;
    h.state.queue = [];
    // Reset the rotation counter too, so the next night starts fresh
    // at rotation 1 instead of continuing from wherever the last
    // night ended. Without this, new songs would land in rotation
    // 2+ and the public queue (which filters to the current rotation)
    // would show nothing.
    h.state.currentRotation = 1;
    saveHost(h.accountId);
    res.json({ success: true });
});

// ============================================================
// ROUTES: SINGER HISTORY (per host)
// ============================================================
// GET /api/history returns aggregated singer history: each singer's
// songs with total count, per-venue breakdown, and first/last dates.
// Grouped by singer (name + initials), then by song (artist + title).
app.get('/api/history', requireAdmin, (req, res) => {
    const history = req.hostEntry.history;
    const bySinger = {};
    history.forEach(h => {
        const key = `${h.name.toLowerCase()}|${h.initials.toLowerCase()}`;
        if (!bySinger[key]) {
            bySinger[key] = {
                name: h.name,
                initials: h.initials,
                songs: {}
            };
        }
        const songKey = `${h.artist}|||${h.title}`;
        if (!bySinger[key].songs[songKey]) {
            bySinger[key].songs[songKey] = {
                artist: h.artist,
                title: h.title,
                totalCount: 0,
                venues: {},
                pitches: {},
                lastPitch: h.pitch || '0',
                lastSingers: h.singers || 1,
                firstSung: h.sungAt,
                lastSung: h.sungAt
            };
        }
        const song = bySinger[key].songs[songKey];
        // An attach-based entry counts its performances: the
        // base performance plus every re-sing of the same queue
        // item (entry.plays, see recordPerformance). Entries
        // recorded any other way carry no plays and count once.
        const plays = Math.max(1, parseInt(h.plays, 10) || 1);
        song.totalCount += plays;
        if (!song.venues[h.venueName]) song.venues[h.venueName] = 0;
        song.venues[h.venueName] += plays;
        const pitchKey = h.pitch || '0';
        if (!song.pitches[pitchKey]) song.pitches[pitchKey] = 0;
        song.pitches[pitchKey] += plays;
        if (h.sungAt < song.firstSung) song.firstSung = h.sungAt;
        if (h.sungAt > song.lastSung) {
            song.lastSung = h.sungAt;
            song.lastPitch = h.pitch || '0';
            song.lastSingers = h.singers || 1;
        }
    });

    // Convert to array format, sorted by singer name, then by count desc
    const result = Object.values(bySinger).map(singer => ({
        name: singer.name,
        initials: singer.initials,
        totalSongs: Object.keys(singer.songs).length,
        totalSings: Object.values(singer.songs).reduce((sum, s) => sum + s.totalCount, 0),
        songs: Object.values(singer.songs).sort((a, b) => b.totalCount - a.totalCount)
    })).sort((a, b) => a.name.localeCompare(b.name));

    res.json(result);
});

// Public singer history lookup. A singer enters their name and
// initials (pre-filled from their last request on this phone) and sees
// the songs they've sung, with counts and the pitch they used last time.
// Venue-scoped: only the history of the host who owns the venue.
// PRIVACY: if public history is switched off, or the host hid this
// singer, the endpoint returns the exact same empty result as a singer
// with no history. Indistinguishable on purpose, so nobody can probe
// for whether a singer (e.g. the host) exists or is hidden.
app.get('/api/my-history', (req, res) => {
    const { host } = resolvePublicHost(req);
    const st = host.state;
    const name = (req.query.name || '').trim().toLowerCase();
    const initials = (req.query.initials || '').trim().toLowerCase();
    if (!name || !initials) return res.json({ found: false, songs: [] });
    if (!st.publicHistoryEnabled || st.hiddenSingers.includes(singerKey(name, initials))) {
        return res.json({ found: false, songs: [] });
    }
    const songs = {};
    host.history.forEach(h => {
        if (h.name.toLowerCase() !== name || h.initials.toLowerCase() !== initials) return;
        const key = `${h.artist}|||${h.title}`;
        if (!songs[key]) {
            songs[key] = {
                artist: h.artist,
                title: h.title,
                totalCount: 0,
                lastPitch: h.pitch || '0',
                lastSingers: h.singers || 1,
                lastSung: h.sungAt
            };
        }
        const s = songs[key];
        s.totalCount += Math.max(1, parseInt(h.plays, 10) || 1);
        if (h.sungAt > s.lastSung) {
            s.lastSung = h.sungAt;
            s.lastPitch = h.pitch || '0';
            s.lastSingers = h.singers || 1;
        }
    });
    // Carry the remembered track for each song (the same
    // remembered-pick lookup the insert's auto-attach uses):
    // the singer page's Sing Again sends it back, and
    // /api/request verifies it against this very lookup
    // before letting the re-request bypass the New Requests
    // pen. Songs whose entries carry no track get none and
    // their re-requests park like fresh submissions.
    Object.values(songs).forEach(s => {
        const pick = rememberedPickFor(host, name, initials, s.artist, s.title);
        if (pick && pick.trackId) s.trackId = String(pick.trackId).slice(0, 100);
    });
    const list = Object.values(songs).sort((a, b) => b.totalCount - a.totalCount);
    res.json({ found: list.length > 0, songs: list });
});

// History privacy controls (admin only).
// Hide or unhide one singer from the public /api/my-history lookup.
// The admin history view still shows them; only the public lookup
// is blocked.
app.post('/api/history/hide', requireAdmin, (req, res) => {
    const h = req.hostEntry;
    const { name, initials, hidden } = req.body || {};
    if (!name || !initials) return res.status(400).json({ error: 'Name and initials are required.' });
    const key = singerKey(name, initials);
    if (hidden) {
        if (!h.state.hiddenSingers.includes(key)) h.state.hiddenSingers.push(key);
    } else {
        h.state.hiddenSingers = h.state.hiddenSingers.filter(k => k !== key);
    }
    saveHost(h.accountId);
    res.json({ success: true, hidden: !!hidden });
});

// Delete ALL history entries for one singer (admin only, v3.9.55).
// Scoped strictly to that singer (name + initials, the same key the
// history views group by): only their entries leave the host's
// history store (history.json, via saveHost), so the deletion
// persists across reloads and devices. Other singers' history, the
// queue, Tonight's Rotation, and tonight's sung list are untouched.
// The singer's hidden-from-public flag goes too, so if they sing
// again later they start from a clean slate. The singer may be the
// blank-key group (empty name and initials, from songs queued
// with no singer attached): the key still identifies exactly those
// records, so they are deletable like any other row.
app.post('/api/history/delete-singer', requireAdmin, (req, res) => {
    const h = req.hostEntry;
    const body = req.body || {};
    // The dashboard deletes the record it displays (Bruce, Dec 7,
    // 2026): name + initials are the SINGER-side lookup key, not
    // an admin credential, so a stored blank name or initials
    // must not make a row undeletable. The fields must be PRESENT
    // as strings (a malformed body is still refused), but empty
    // strings are legitimate stored values: they match the
    // blank-key records exactly, through the same singerKey every
    // history view groups by, and non-empty keys match as
    // precisely as before.
    if (typeof body.name !== 'string' || typeof body.initials !== 'string') {
        return res.status(400).json({ error: 'Name and initials fields are required (either may be empty when the record was stored without them).' });
    }
    const { name, initials } = body;
    const key = singerKey(name, initials);
    const before = h.history.length;
    h.history = h.history.filter(x => singerKey(x.name, x.initials) !== key);
    const removed = before - h.history.length;
    const hiddenBefore = h.state.hiddenSingers.length;
    h.state.hiddenSingers = h.state.hiddenSingers.filter(k => k !== key);
    if (removed > 0 || h.state.hiddenSingers.length !== hiddenBefore) saveHost(h.accountId);
    res.json({ success: true, removed });
});

// Delete ONE song from one singer's history (admin only). A song
// row in the history views aggregates every entry for that singer
// (name + initials, the singerKey the views group by) with the
// same artist + title (the song grouping GET /api/history uses),
// so deleting the song removes all of its entries at once: a song
// sung 3x is one row with a count of 3, and the whole row goes.
// Scoped strictly to that singer and that song in the host's own
// history store (history.json, via saveHost), so the deletion
// persists across reloads and devices. The singer's other songs,
// other singers, the queue, and tonight's sung list are untouched,
// and the singer's hidden-from-public flag stays as it is. A song
// that is not in the singer's history removes nothing and still
// succeeds, so a stale panel can safely re-send the delete.
app.post('/api/history/delete-song', requireAdmin, (req, res) => {
    const h = req.hostEntry;
    const body = req.body || {};
    // Same rule as delete-singer (Bruce, Dec 7, 2026): the
    // dashboard deletes the row it displays, so name and
    // initials must be present as strings but may be EMPTY when
    // the stored record has them empty; artist and title name
    // the song itself and are still required non-empty.
    if (typeof body.name !== 'string' || typeof body.initials !== 'string' ||
        typeof body.artist !== 'string' || !body.artist ||
        typeof body.title !== 'string' || !body.title) {
        return res.status(400).json({ error: 'Name and initials fields are required (either may be empty when the record was stored without them); artist and title are required.' });
    }
    const { name, initials, artist, title } = body;
    const key = singerKey(name, initials);
    const before = h.history.length;
    h.history = h.history.filter(x => !(singerKey(x.name, x.initials) === key
        && String(x.artist ?? '') === String(artist)
        && String(x.title ?? '') === String(title)));
    const removed = before - h.history.length;
    if (removed > 0) saveHost(h.accountId);
    res.json({ success: true, removed });
});

// Current privacy settings, for the admin History modal.
app.get('/api/history/settings', requireAdmin, (req, res) => {
    res.json({ publicHistoryEnabled: req.hostEntry.state.publicHistoryEnabled, hiddenSingers: req.hostEntry.state.hiddenSingers });
});

// Global kill-switch for the public singer history lookup.
app.post('/api/admin/toggle-public-history', requireAdmin, (req, res) => {
    const h = req.hostEntry;
    h.state.publicHistoryEnabled = !h.state.publicHistoryEnabled;
    saveHost(h.accountId);
    res.json({ success: true, publicHistoryEnabled: h.state.publicHistoryEnabled });
});

// CSV injection: a cell starting with =, +, -, @, | or % can run as
// a formula when the export is opened in Excel. Prefix it with a
// single quote so the cell is treated as plain text.
function csvCell(v) {
    let str = String(v ?? '');
    if (/^[=+\-@|%]/.test(str)) str = "'" + str;
    if (/[",\n\r]/.test(str)) return '"' + str.replace(/"/g, '""') + '"';
    return str;
}

// Export the singer history as a CSV file download, for records
// and as a backup of the history data.
app.get('/api/history/export', requireAdmin, (req, res) => {
    const csv = 'Singer,Initials,Artist,Title,Pitch,Singers,Venue,Sung At\n' +
        req.hostEntry.history.map(h => [
            csvCell(h.name), csvCell(h.initials), csvCell(h.artist), csvCell(h.title),
            csvCell(h.pitch || '0'), csvCell(h.singers || 1), csvCell(h.venueName || ''),
            csvCell(h.sungAt || '')
        ].join(',')).join('\n');
    const date = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="karaoke-history-${date}.csv"`);
    res.send(csv);
});

// ============================================================
// ROUTES: SONG DATABASE MANAGEMENT (shared library, admin only)
// ============================================================
// Search the song database (admin only). Query params: q (search text),
// limit (default 100), offset (default 0). Returns { total, songs: [{ index, artist, title }] }.
app.get('/api/songs/manage', requireAdmin, requireOwner, (req, res) => {
    const limit = Math.min(500, parseInt(req.query.limit) || 100);
    const offset = parseInt(req.query.offset) || 0;
    // Same search as the singers' songbook (GET /api/songs): the
    // query is split into terms and every term must appear in the
    // artist or the title, in any order. The modal used to match the
    // whole query as one phrase, so multi-word searches missed songs
    // the singers' search found.
    const { terms, matches } = searchLibrary(req.query.q || '');
    const matched = terms.length === 0 ? null : new Set(matches);
    const results = [];
    songs.forEach((s, index) => {
        if (matched === null || matched.has(s)) results.push({ index, artist: s.artist, title: s.title });
    });
    const total = results.length;
    res.json({ total, songs: results.slice(offset, offset + limit) });
});

// Edit a song in the database by its index.
app.post('/api/songs/:index/edit', requireAdmin, requireOwner, (req, res) => {
    const index = parseInt(req.params.index);
    if (isNaN(index) || index < 0 || index >= songs.length) {
        return res.status(404).json({ error: 'Song not found' });
    }
    const { artist, title } = req.body || {};
    if (artist !== undefined) songs[index].artist = String(artist).trim().slice(0, 200);
    if (title !== undefined) songs[index].title = String(title).trim().slice(0, 200);
    songs[index].na = normalizeText(songs[index].artist);
    songs[index].nt = normalizeText(songs[index].title);
    // Persist the raw artist/title pairs (without normalized fields)
    persistSongs();
    res.json({ success: true, song: { artist: songs[index].artist, title: songs[index].title } });
});

// Delete a song from the database by its index.
app.post('/api/songs/:index/delete', requireAdmin, requireOwner, (req, res) => {
    const index = parseInt(req.params.index);
    if (isNaN(index) || index < 0 || index >= songs.length) {
        return res.status(404).json({ error: 'Song not found' });
    }
    const removed = songs.splice(index, 1)[0];
    persistSongs();
    res.json({ success: true, removed: { artist: removed.artist, title: removed.title } });
});

// Add a single song to the database (no need to re-upload the whole CSV).
app.post('/api/songs/add', requireAdmin, requireOwner, (req, res) => {
    const { artist, title } = req.body || {};
    if (!artist || !title || !String(artist).trim() || !String(title).trim()) {
        return res.status(400).json({ error: 'Artist and title are both required.' });
    }
    const newArtist = String(artist).trim().slice(0, 200);
    const newTitle = String(title).trim().slice(0, 200);
    // Duplicate guard: accent- and punctuation-insensitive, so
    // "Céline Dion" and "Celine Dion" count as the same artist.
    const newKey = foldText(newArtist) + '|' + foldText(newTitle);
    const exists = songs.some(s => foldText(s.artist) + '|' + foldText(s.title) === newKey);
    if (exists) return res.status(400).json({ error: 'That song is already in the database.' });
    songs.push({
        artist: newArtist,
        title: newTitle,
        na: normalizeText(newArtist),
        nt: normalizeText(newTitle)
    });
    persistSongs();
    res.json({ success: true, song: { artist: newArtist, title: newTitle }, total: songs.length });
});

// Export the song database as a CSV file download, in the same
// Artist,Title format as the original upload, so it can be
// re-uploaded as a cover file or kept as a backup.
app.get('/api/songs/export', requireAdmin, requireOwner, (req, res) => {
    // csvCell also guards against formula injection (see above).
    const csv = 'Artist,Title\n' + songs.map(s => `${csvCell(s.artist)},${csvCell(s.title)}`).join('\n');
    const date = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="karaoke-songs-${date}.csv"`);
    res.send(csv);
});

// Parse a song CSV buffer into [{artist, title}]. Caps rows and
// field lengths so a hostile file can't exhaust memory or CPU, and
// never leaves the request hanging: every stream error and the
// over-limit case both reach the callback exactly once.
function parseSongsCsv(buffer, maxRows, cb) {
    const rows = [];
    let done = false;
    const finish = (err, result) => {
        if (done) return;
        done = true;
        cb(err, result);
    };
    const src = new stream.PassThrough();
    src.end(buffer);
    const parser = csv(['artist', 'title']);
    src.on('error', (err) => finish(err));
    parser.on('error', (err) => finish(err));
    parser.on('data', (data) => {
        if (done) return;
        if (data.artist && data.title && String(data.artist).toLowerCase() !== 'artist') {
            rows.push({
                artist: String(data.artist).trim().slice(0, 200),
                title: String(data.title).trim().slice(0, 200)
            });
        }
        if (rows.length > maxRows) {
            src.destroy();
            finish(new Error(`File has more than ${maxRows.toLocaleString()} songs. Split it into smaller files.`));
        }
    });
    parser.on('end', () => finish(null, rows));
    src.pipe(parser);
}

app.post('/api/upload', requireAdmin, requireOwner, uploadCSV.single('file'), (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    // 200,000-row cap: the library is ~96k, so this leaves headroom
    // for growth while bounding memory on a hostile upload.
    parseSongsCsv(req.file.buffer, 200000, (err, results) => {
        if (err) return res.status(400).json({ error: err.message || 'Failed to parse CSV' });
        songs = indexSongs(results);
        persistSongs();
        res.json({ success: true, count: songs.length });
    });
});

// ============================================================
// ROUTES: ADDITIVE SONG IMPORT (monthly updates)
// ============================================================
// Unlike /api/upload (which REPLACES the whole library), this flow
// ADDS to it. Step 1 parses the cover file and classifies every row
// against the existing library; step 2 adds only the rows the admin
// approved, with the server re-checking duplicates at confirm time.
//
// Matching is accent- and punctuation-insensitive, so "Céline Dion"
// and "Celine Dion" count as the same artist. Possible matches cover
// the three cases that actually show up in monthly updates:
// same title by a different artist, same artist with a near-identical
// title (typo or version), and swapped artist/title.
function foldText(t) {
    return (t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
        .replace(/[.,/#!$%^&*;:{}=\-_`~()'"\\]/g, '').trim();
}

// Two titles are the same song when they match after folding,
// ignoring trailing parenthetical version tags ("Title (Remix)"
// is the same song as "Title"). The history entry for a sung song
// carries the picked version's title, while a new request carries
// the title the singer tapped, so the remembered-pick lookup
// compares on this basis, not on exact titles. The tags are
// stripped from the raw title first: foldText removes the
// parentheses, so comparing folded text alone would also match
// a different song whose title starts the same way ("Dancing
// Queen Bee" is not "Dancing Queen").
function sameSongTitle(a, b) {
    const strip = t => {
        let s = String(t || '').trim();
        let prev;
        do { prev = s; s = s.replace(/\s*\([^)]*\)$/, '').trim(); } while (s !== prev);
        return s;
    };
    const fa = foldText(strip(a));
    const fb = foldText(strip(b));
    return fa !== '' && fa === fb;
}
function levenshtein(a, b, max) {
    if (Math.abs(a.length - b.length) > max) return max + 1;
    const dp = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        let prev = dp[0];
        dp[0] = i;
        for (let j = 1; j <= b.length; j++) {
            const tmp = dp[j];
            dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
            prev = tmp;
        }
    }
    return dp[b.length];
}
function titlesClose(a, b) {
    if (a === b) return true;
    if (levenshtein(a, b, 2) <= 2) return true;
    // One title contains the other, e.g. a remaster or version suffix.
    if (a.length >= 6 && b.length >= 6 && (a.includes(b) || b.includes(a))) return true;
    return false;
}

// Step 1: parse the file, classify every row. Nothing is added yet.
app.post('/api/songs/import-preview', requireAdmin, requireOwner, uploadCSV.single('file'), (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    parseSongsCsv(req.file.buffer, 10000, (err, results) => {
        if (err) return res.status(400).json({ error: err.message || 'Failed to parse CSV' });
        {
            const byKey = new Map();    // fold(artist)|fold(title) -> song
            const byTitle = new Map();  // fold(title) -> [song]
            const byArtist = new Map(); // fold(artist) -> [song]
            songs.forEach(s => {
                const fa = foldText(s.artist), ft = foldText(s.title);
                byKey.set(fa + '|' + ft, s);
                if (!byTitle.has(ft)) byTitle.set(ft, []);
                byTitle.get(ft).push(s);
                if (!byArtist.has(fa)) byArtist.set(fa, []);
                byArtist.get(fa).push(s);
            });
            const seenInFile = new Set();
            const rows = results.map((r, i) => {
                const fa = foldText(r.artist), ft = foldText(r.title);
                const key = fa + '|' + ft;
                const item = { id: i, artist: r.artist, title: r.title, status: 'new', matches: [] };
                if (byKey.has(key)) {
                    item.status = 'duplicate';
                    const m = byKey.get(key);
                    item.matches = [{ artist: m.artist, title: m.title }];
                } else if (seenInFile.has(key)) {
                    item.status = 'duplicate';
                    item.inFileDuplicate = true;
                    item.matches = [{ artist: r.artist, title: r.title }];
                } else {
                    const cands = new Map();
                    (byTitle.get(ft) || []).forEach(s => cands.set(s.artist + '|' + s.title, s));
                    (byArtist.get(fa) || []).forEach(s => {
                        if (titlesClose(ft, foldText(s.title))) cands.set(s.artist + '|' + s.title, s);
                    });
                    // Swapped artist/title: this row's title is an existing
                    // artist and its artist is an existing title.
                    if (byArtist.has(ft) && byTitle.has(fa)) {
                        (byTitle.get(fa) || []).forEach(s => cands.set(s.artist + '|' + s.title, s));
                    }
                    if (cands.size) {
                        item.status = 'possible';
                        item.matches = [...cands.values()].slice(0, 3).map(s => ({ artist: s.artist, title: s.title }));
                    }
                }
                seenInFile.add(key);
                return item;
            });
            res.json({
                total: rows.length,
                newCount: rows.filter(r => r.status === 'new').length,
                duplicateCount: rows.filter(r => r.status === 'duplicate').length,
                possibleCount: rows.filter(r => r.status === 'possible').length,
                rows
            });
        }
    });
});

// Step 2: add the approved rows. The server re-checks every row
// against the library (and against rows already added in this batch),
// so a row only gets in twice if the admin explicitly forced it.
app.post('/api/songs/import-confirm', requireAdmin, requireOwner, (req, res) => {
    const decisions = Array.isArray(req.body.decisions) ? req.body.decisions : [];
    if (!decisions.length) return res.status(400).json({ error: 'Nothing to import.' });
    if (decisions.length > 10000) return res.status(400).json({ error: 'Too many rows in one import (max 10,000).' });
    const existing = new Set(songs.map(s => foldText(s.artist) + '|' + foldText(s.title)));
    let added = 0, skipped = 0;
    decisions.forEach(d => {
        if (d.action !== 'add') { skipped++; return; }
        const artist = String(d.artist || '').trim().slice(0, 200);
        const title = String(d.title || '').trim().slice(0, 200);
        if (!artist || !title) { skipped++; return; }
        const key = foldText(artist) + '|' + foldText(title);
        if (existing.has(key) && !d.force) { skipped++; return; }
        songs.push({ artist, title, na: normalizeText(artist), nt: normalizeText(title) });
        existing.add(key);
        added++;
    });
    // v3.8 (M3): back up the library before a bulk import changes it.
    backupDataFile(songsFile, true);
    persistSongs();
    res.json({ success: true, added, skipped, total: songs.length });
});

// ============================================================
// ROUTES: SONG SUGGESTIONS & COMMENTS (per host)
// ============================================================
// A singer suggests a song the library doesn't have. Stored in the
// host's suggestions.json, and the host gets an email if SMTP is
// set up. The form lives in the singer page footer.
app.post('/api/suggestions', publicLimiter, (req, res) => {
    const { host, venue } = resolvePublicHost(req);
    const { name, email, phone, artist, title, url } = req.body || {};
    if (!name || typeof name !== 'string' || !name.trim()) {
        return res.status(400).json({ error: 'Your name is required.' });
    }
    if (!artist || typeof artist !== 'string' || !artist.trim()) {
        return res.status(400).json({ error: 'Artist is required.' });
    }
    if (!title || typeof title !== 'string' || !title.trim()) {
        return res.status(400).json({ error: 'Song title is required.' });
    }
    const cleanUrl = (url || '').trim().slice(0, 500);
    if (cleanUrl && !/^https?:\/\//i.test(cleanUrl)) {
        return res.status(400).json({ error: 'Song link must start with http:// or https://' });
    }
    const suggestion = {
        id: 's' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex'),
        name: name.trim().slice(0, 60),
        email: (email || '').trim().slice(0, 120),
        phone: (phone || '').trim().slice(0, 30),
        artist: artist.trim().slice(0, 120),
        title: title.trim().slice(0, 120),
        url: cleanUrl,
        venueId: venue.id,
        venueName: venue.name,
        status: 'new',
        createdAt: new Date().toISOString()
    };
    host.suggestions.unshift(suggestion);
    // v3.8 (M2): keep only the newest 500 per host; older ones are
    // dropped instead of growing the file without bound.
    if (host.suggestions.length > MAX_STORED_MESSAGES) host.suggestions.length = MAX_STORED_MESSAGES;
    saveHost(host.accountId);
    // Notify the host (one short "you have messages" email; the
    // details live in the dashboard). Don't make the singer wait on it.
    sendNotificationEmail(host, 'song suggestion', venue.name)
        .then(r => { if (!r.ok) console.error('Suggestion notification not sent:', r.error); });
    res.json({ success: true });
});

// A singer leaves a comment for the host (feedback, thanks, a
// complaint, whatever). Same pattern as suggestions.
app.post('/api/comments', publicLimiter, (req, res) => {
    const { host, venue } = resolvePublicHost(req);
    const { name, email, phone, text } = req.body || {};
    if (!name || typeof name !== 'string' || !name.trim()) {
        return res.status(400).json({ error: 'Your name is required.' });
    }
    if (!text || typeof text !== 'string' || !text.trim()) {
        return res.status(400).json({ error: 'Please write something in the comment.' });
    }
    const comment = {
        id: 'c' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex'),
        name: name.trim().slice(0, 60),
        email: (email || '').trim().slice(0, 120),
        phone: (phone || '').trim().slice(0, 30),
        text: text.trim().slice(0, 2000),
        venueId: venue.id,
        venueName: venue.name,
        read: false,
        createdAt: new Date().toISOString()
    };
    host.comments.unshift(comment);
    // v3.8 (M2): keep only the newest 500 per host; older ones are
    // dropped instead of growing the file without bound.
    if (host.comments.length > MAX_STORED_MESSAGES) host.comments.length = MAX_STORED_MESSAGES;
    saveHost(host.accountId);
    // Notify the host (one short "you have messages" email; the
    // details live in the dashboard). Don't make the singer wait on it.
    sendNotificationEmail(host, 'comment', venue.name)
        .then(r => { if (!r.ok) console.error('Comment notification not sent:', r.error); });
    res.json({ success: true });
});

// --- Admin: read / manage suggestions & comments (own host only) ---
// All suggestions + comments across every host (v3.3, owner only).
// The owner reads what singers asked for at any host's venues, so
// they can add wanted songs to the library themselves. Each item is
// tagged with the host it came from. Newest first, capped at 500.
app.get('/api/admin/all-messages', requireAdmin, requireOwner, (req, res) => {
    const suggestions = [];
    const comments = [];
    for (const a of accounts) {
        const h = loadHost(a.id);
        for (const s of h.suggestions) {
            suggestions.push({ ...s, hostId: a.id, hostUsername: a.username, hostDisplayName: a.displayName });
        }
        for (const c of h.comments) {
            comments.push({ ...c, hostId: a.id, hostUsername: a.username, hostDisplayName: a.displayName });
        }
    }
    suggestions.sort((x, y) => new Date(y.createdAt) - new Date(x.createdAt));
    comments.sort((x, y) => new Date(y.createdAt) - new Date(x.createdAt));
    res.json({ suggestions: suggestions.slice(0, 500), comments: comments.slice(0, 500) });
});

app.get('/api/admin/suggestions', requireAdmin, (req, res) => {
    res.json(req.hostEntry.suggestions);
});

app.get('/api/admin/comments', requireAdmin, (req, res) => {
    res.json(req.hostEntry.comments);
});

// v3.3: the owner may act on another host's message by passing hostId
// (the All Hosts view in Messages). Anyone else always acts on their
// own inbox, even if they pass a hostId.
function messageHostEntry(req) {
    const hostId = (req.body && req.body.hostId) || req.query.hostId;
    if (hostId && req.account.role === 'owner' && String(hostId) !== req.account.id) {
        if (!accounts.some(a => a.id === String(hostId))) return null;
        return loadHost(String(hostId));
    }
    return req.hostEntry;
}

app.post('/api/admin/suggestions/:id/status', requireAdmin, (req, res) => {
    const h = messageHostEntry(req);
    if (!h) return res.status(404).json({ error: 'Host not found' });
    const item = h.suggestions.find(s => s.id === req.params.id);
    if (!item) return res.status(404).json({ error: 'Suggestion not found' });
    const status = String((req.body || {}).status || '');
    if (!['new', 'reviewed', 'added', 'declined'].includes(status)) {
        return res.status(400).json({ error: 'Status must be new, reviewed, added, or declined.' });
    }
    item.status = status;
    saveHost(h.accountId);
    res.json({ success: true, suggestion: item });
});

// Add a suggested song straight into the shared song library, and
// mark the suggestion as added. Duplicate guard like /api/songs/add.
// Add a suggested song to the shared library (v3.3: owner only).
// The owner can act on any host's suggestion by passing that host's
// account id as hostId; without it, the owner's own suggestion list
// is used. Hosts cannot add songs at all: they tell the owner, and
// the owner adds it from the All Hosts view in Messages.
app.post('/api/admin/suggestions/:id/add-to-library', requireAdmin, requireOwner, (req, res) => {
    const hostId = (req.body && req.body.hostId) ? String(req.body.hostId) : req.account.id;
    if (!accounts.some(a => a.id === hostId)) return res.status(404).json({ error: 'Host not found' });
    const h = loadHost(hostId);
    const item = h.suggestions.find(s => s.id === req.params.id);
    if (!item) return res.status(404).json({ error: 'Suggestion not found' });
    const exists = songs.some(s =>
        foldText(s.artist) === foldText(item.artist) &&
        foldText(s.title) === foldText(item.title)
    );
    if (exists) {
        item.status = 'added';
        saveHost(h.accountId);
        return res.json({ success: true, alreadyThere: true });
    }
    songs.push({
        artist: item.artist,
        title: item.title,
        na: normalizeText(item.artist),
        nt: normalizeText(item.title)
    });
    persistSongs();
    item.status = 'added';
    saveHost(h.accountId);
    res.json({ success: true, total: songs.length });
});

app.delete('/api/admin/suggestions/:id', requireAdmin, (req, res) => {
    const h = messageHostEntry(req);
    if (!h) return res.status(404).json({ error: 'Host not found' });
    const before = h.suggestions.length;
    h.suggestions = h.suggestions.filter(s => s.id !== req.params.id);
    if (h.suggestions.length === before) return res.status(404).json({ error: 'Suggestion not found' });
    saveHost(h.accountId);
    res.json({ success: true });
});

app.post('/api/admin/comments/:id/read', requireAdmin, (req, res) => {
    const h = messageHostEntry(req);
    if (!h) return res.status(404).json({ error: 'Host not found' });
    const item = h.comments.find(c => c.id === req.params.id);
    if (!item) return res.status(404).json({ error: 'Comment not found' });
    item.read = !item.read;
    saveHost(h.accountId);
    res.json({ success: true, read: item.read });
});

app.delete('/api/admin/comments/:id', requireAdmin, (req, res) => {
    const h = messageHostEntry(req);
    if (!h) return res.status(404).json({ error: 'Host not found' });
    const before = h.comments.length;
    h.comments = h.comments.filter(c => c.id !== req.params.id);
    if (h.comments.length === before) return res.status(404).json({ error: 'Comment not found' });
    saveHost(h.accountId);
    res.json({ success: true });
});

// --- Host notification email + server email (SMTP) (v3.1) ---
// Each host only enters THEIR OWN email address here; the server's
// SMTP setup is owner-only (below) or SMTP_* in .env.
// GET: the host's notification address + whether the server can send.
app.get('/api/admin/email-settings', requireAdmin, (req, res) => {
    const e = req.hostEntry.state.email || {};
    const cfg = getServerEmail();
    res.json({
        notifyEmail: e.notifyEmail || '',
        serverEmailConfigured: !!(cfg.enabled && cfg.smtpHost)
    });
});

app.post('/api/admin/email-settings', requireAdmin, (req, res) => {
    const h = req.hostEntry;
    const body = req.body || {};
    if (typeof body.notifyEmail === 'string') {
        h.state.email = { notifyEmail: body.notifyEmail.trim().slice(0, 200) };
    }
    saveHost(h.accountId);
    res.json({ success: true });
});

// Send a test notification to the host's own address, through the
// server's SMTP setup.
app.post('/api/admin/email-settings/test', requireAdmin, async (req, res) => {
    const result = await sendNotificationEmail(req.hostEntry, 'test message', activeVenueOf(req.hostEntry).name);
    if (result.ok) return res.json({ success: true });
    res.status(400).json({ error: result.error });
});

// --- Server email (SMTP) setup (owner only) ---
// Whoever deploys the site enters the SMTP details once, here or
// in .env (SMTP_*). All hosts' notifications go out through it.
// The password is never sent back to the browser.
app.get('/api/admin/server-email', requireAdmin, requireOwner, (req, res) => {
    const cfg = getServerEmail();
    res.json({
        enabled: !!cfg.enabled,
        smtpHost: cfg.smtpHost || '',
        smtpPort: cfg.smtpPort || 587,
        smtpSecure: !!cfg.smtpSecure,
        smtpUser: cfg.smtpUser || '',
        hasPassword: !!(cfg.smtpPass || ''),
        fromAddress: cfg.fromAddress || '',
        siteUrl: cfg.siteUrl || '',
        fromEnv: !loadJson(serverEmailFile, null) && !!process.env.SMTP_HOST
    });
});

app.post('/api/admin/server-email', requireAdmin, requireOwner, (req, res) => {
    const body = req.body || {};
    const cfg = getServerEmail();
    if (typeof body.enabled === 'boolean') cfg.enabled = body.enabled;
    if (typeof body.smtpHost === 'string') cfg.smtpHost = body.smtpHost.trim().slice(0, 200);
    if (body.smtpPort !== undefined) {
        const p = parseInt(body.smtpPort);
        if (p >= 1 && p <= 65535) cfg.smtpPort = p;
    }
    if (typeof body.smtpSecure === 'boolean') cfg.smtpSecure = body.smtpSecure;
    if (typeof body.smtpUser === 'string') cfg.smtpUser = body.smtpUser.trim().slice(0, 200);
    // Empty password field = keep the saved one.
    if (typeof body.smtpPass === 'string' && body.smtpPass !== '') cfg.smtpPass = body.smtpPass.slice(0, 500);
    if (typeof body.fromAddress === 'string') cfg.fromAddress = body.fromAddress.trim().slice(0, 200);
    if (typeof body.siteUrl === 'string') cfg.siteUrl = body.siteUrl.trim().replace(/\/$/, '').slice(0, 200);
    saveServerEmail(cfg);
    res.json({ success: true });
});

// Send a test email through the server SMTP setup to the OWNER's
// notification address.
app.post('/api/admin/server-email/test', requireAdmin, requireOwner, async (req, res) => {
    const result = await sendNotificationEmail(req.hostEntry, 'test message', activeVenueOf(req.hostEntry).name);
    if (result.ok) return res.json({ success: true });
    res.status(400).json({ error: result.error });
});

app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));

// Dedicated singer queue view. The main page links here with a
// "View Queue" button; this page polls /api/rotation every 15 seconds.
app.get('/queue', (req, res) => res.sendFile(path.join(__dirname, 'public', 'queue.html')));

// Upload errors (file too big, wrong type) land here as clean JSON.
app.use((err, req, res, next) => {
    if (err) return res.status(400).json({ error: err.message || 'Upload failed' });
    next();
});

// === AUTO-UPDATE STATUS FILE ===
// scripts/auto-update.sh runs on the host (hourly, from cron or a
// systemd timer) and updates the install only when the platform
// is idle. It cannot see logins or player syncs from outside, so
// the server publishes them here: update-status.json, next to
// update-check.json, rewritten every 30 seconds and at once when
// a session starts/ends or an update check lands. Counts only:
// no account names, no tokens, nothing about who is logged in,
// just how many sessions were active in the last 15 minutes and
// when a player last synced. The version facts derive from the
// same update-check cache the dashboard banner reads
// (UpdateCheck.buildUpdateStatus), so the file can never disagree
// with the banner and there is no second GitHub poller.
const updateStatusFile = path.join(__dirname, 'update-status.json');
function refreshUpdateStatusFile() {
    try {
        sessionActivity.retainOnly(adminTokens);
        UpdateStatus.writeStatusFile(fs, updateStatusFile, UpdateStatus.buildStatus({
            update: UpdateCheck.buildUpdateStatus(updateCheckCache, VERSION, true),
            activeSessions: sessionActivity.countActive(Date.now()),
            playerLastSeenAt: latestPlayerSeenMs > 0 ? new Date(latestPlayerSeenMs).toISOString() : null,
            nowMs: Date.now()
        }));
    } catch (e) { /* best effort: a missing status file reads as "server down" to the script, which then refuses to update */ }
}
setInterval(refreshUpdateStatusFile, UpdateStatus.WRITE_INTERVAL_MS).unref();

// BIND_HOST: 127.0.0.1 = localhost only (default since v3.7, so a
// bare install never listens on the network by accident; nginx is
// the public front door). Set BIND_HOST=0.0.0.0 in .env only if
// you deliberately want direct :12345 access on the LAN.
const bindHost = process.env.BIND_HOST || '127.0.0.1';
const server = app.listen(port, bindHost, () => {
    refreshUpdateStatusFile();
    console.log(`🎤 Karaoke server v${VERSION} running on ${bindHost}:${server.address().port} (${songs.length} songs loaded)`);
    console.log(`   Accounts: ${accounts.length} (${accounts.filter(a => a.role === 'owner').length} owner, ${accounts.filter(a => a.role === 'host').length} hosts)`);
    if (!isSetupComplete()) console.log('   Setup wizard: open http://<this-server>:12345/ to finish first-run setup.');
    // Library journals left over the compaction cap by the
    // previous run (a crash or kill mid-show can strand one)
    // are folded into their base files once, off the request
    // path, shortly after startup.
    setImmediate(() => {
        try {
            if (!fs.existsSync(playersRoot)) return;
            for (const dir of fs.readdirSync(playersRoot)) {
                if (fs.existsSync(playerJournalFile(dir))) {
                    schedulePlayerJournalCompaction({ id: dir, code: '' });
                }
            }
        } catch (e) { /* best effort: the post-write checks keep journals bounded */ }
    });
});
