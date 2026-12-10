// Creator service configuration: a small .env reader plus the
// config shape the service runs on. The .env lives beside the
// installed service (/opt/karaoke-creator/.env, mode 600) and is
// NEVER committed: it holds the Creator's own owner password and
// the karaoke bridge credentials (the instance-values convention:
// placeholders in git, real values in local config).
'use strict';
const fs = require('node:fs');
const path = require('node:path');

function parseEnvText(text) {
    const out = {};
    for (const rawLine of String(text || '').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const eq = line.indexOf('=');
        if (eq <= 0) continue;
        const key = line.slice(0, eq).trim();
        let value = line.slice(eq + 1).trim();
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
            value = value.slice(1, -1);
        }
        out[key] = value;
    }
    return out;
}

function loadEnvFile(file) {
    try {
        return parseEnvText(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        return {};
    }
}

// Values that mean "not really set": an unset variable, an empty
// string, or the placeholder shipped in .env.example. The owner
// login fails closed on all of them (same convention as the
// karaoke server's placeholder handling).
const PLACEHOLDERS = new Set(['', 'change-me', 'changeme', 'placeholder', 'owner-password']);
function isSet(value) {
    return typeof value === 'string' && !PLACEHOLDERS.has(value.trim().toLowerCase());
}

function loadConfig(serviceDir) {
    const envFile = process.env.CREATOR_ENV_FILE || path.join(serviceDir, '.env');
    const fileEnv = loadEnvFile(envFile);
    const get = (key) => {
        if (process.env[key] !== undefined) return process.env[key];
        return fileEnv[key];
    };
    const dataDir = get('CREATOR_DATA_DIR') || path.join(serviceDir, 'data');
    return {
        envFile,
        port: Number(get('CREATOR_PORT')) > 0 ? Number(get('CREATOR_PORT')) : 12346,
        bind: get('CREATOR_BIND') || '127.0.0.1',
        dataDir,
        jobsDir: path.join(dataDir, 'jobs'),
        assetsDir: path.join(dataDir, 'assets'),
        venvDir: get('CREATOR_VENV') || path.join(serviceDir, 'creator-venv'),
        modelDir: path.join(dataDir, 'models'),
        ownerUsername: (get('CREATOR_OWNER_USERNAME') || 'owner').trim().toLowerCase(),
        ownerPassword: get('CREATOR_OWNER_PASSWORD') || '',
        ownerConfigured: isSet(get('CREATOR_OWNER_PASSWORD')),
        karaokeBase: (get('KARAOKE_BASE_URL') || 'http://127.0.0.1:12345').replace(/\/+$/, ''),
        karaokeUsername: (get('KARAOKE_OWNER_USERNAME') || '').trim(),
        karaokePassword: get('KARAOKE_OWNER_PASSWORD') || '',
        karaokeVenueId: (get('KARAOKE_VENUE_ID') || '').trim(),
        bridgeConfigured: isSet(get('KARAOKE_OWNER_PASSWORD')) && !!(get('KARAOKE_OWNER_USERNAME') || '').trim()
    };
}

module.exports = { parseEnvText, loadEnvFile, isSet, loadConfig };
