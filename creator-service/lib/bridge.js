// Registration bridge to the karaoke install on the same box.
//
// The standalone Creator never writes the karaoke server's data
// files directly. A finished package registers the way the old
// dashboard studio did, through the karaoke server's own HTTP
// endpoints over localhost:
//   POST /api/auth                                   -> Bearer token
//   GET  /api/venues                                 -> the owner's venues
//   POST /api/admin/venues/:id/player-backup-track   -> upsert ONE
//        library record (the endpoint stamps provenance and queues
//        delivery to a linked player)
//   POST /api/admin/venues/:id/songbook/append       -> songbook entry
// Credentials come from the Creator's .env (KARAOKE_OWNER_USERNAME
// / KARAOKE_OWNER_PASSWORD); nothing is hardcoded.
'use strict';

class KaraokeBridge {
    constructor({ base, username, password, fetchImpl }) {
        this.base = String(base || '').replace(/\/+$/, '');
        this.username = username || '';
        this.password = password || '';
        this.fetch = fetchImpl || globalThis.fetch;
        this.token = null;
    }

    configured() {
        return !!(this.base && this.username && this.password);
    }

    async request(method, urlPath, body, retry = true) {
        if (!this.token) await this.login();
        const res = await this.fetch(this.base + urlPath, {
            method,
            headers: {
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + this.token
            },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        if (res.status === 401 && retry) {
            // Token died with a karaoke server restart (tokens are
            // in-memory there); log in once more and retry.
            this.token = null;
            await this.login();
            return this.request(method, urlPath, body, false);
        }
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch (e) { /* non-JSON error page */ }
        if (!res.ok) {
            const msg = (json && json.error) || ('HTTP ' + res.status);
            throw new Error('Karaoke bridge ' + method + ' ' + urlPath + ' failed: ' + msg);
        }
        return json;
    }

    async login() {
        if (!this.configured()) throw new Error('Karaoke bridge is not configured (KARAOKE_OWNER_USERNAME / KARAOKE_OWNER_PASSWORD in the Creator .env).');
        const res = await this.fetch(this.base + '/api/auth', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: this.username, password: this.password })
        });
        const json = await res.json().catch(() => null);
        if (!res.ok || !json || !json.token) {
            throw new Error('Karaoke bridge login failed: ' + ((json && json.error) || ('HTTP ' + res.status)));
        }
        this.token = json.token;
        return json.account || null;
    }

    // Sign-in validation for the Creator's own login
    // (Dec 14, 2026 consolidation, Phase 4; decision 7: the
    // Creator adopts the main system's sign-in model). The
    // Creator login validates the SUBMITTED credentials
    // against the main server, over this same bridge channel:
    //   { status: 'ok', account }  the credentials belong to
    //     an OWNER account there (the Creator is owner-only);
    //   { status: 'rejected' }     the main server answered
    //     and the credentials do not sign in as an owner
    //     (wrong password, unknown user, non-owner account,
    //     or the main server's own login rate limit);
    //   { status: 'unreachable', detail }  the main server
    //     could not be asked (no base configured, network
    //     error, timeout, 5xx) — the caller decides the
    //     fallback policy; this method never guesses.
    async validateCredentials(username, password) {
        if (!this.base) return { status: 'unreachable', detail: 'no main-server base configured' };
        let res;
        try {
            res = await this.fetch(this.base + '/api/auth', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username, password }),
                signal: AbortSignal.timeout(5000)
            });
        } catch (e) {
            return { status: 'unreachable', detail: (e && e.message) || String(e) };
        }
        if (res.status === 400 || res.status === 401 || res.status === 429) return { status: 'rejected' };
        if (!res.ok) return { status: 'unreachable', detail: 'HTTP ' + res.status };
        const json = await res.json().catch(() => null);
        const account = json && json.account;
        if (account && account.role === 'owner' && account.username) return { status: 'ok', account };
        return { status: 'rejected' };
    }

    async listVenues() {
        const venues = await this.request('GET', '/api/venues');
        return Array.isArray(venues) ? venues : [];
    }

    // Resolve the venue a package registers into: the configured
    // venue id when given, else the account's only venue, else an
    // honest error (never a guess).
    async resolveVenueId(preferredId) {
        const venues = await this.listVenues();
        if (preferredId) {
            const found = venues.find(v => String(v.id) === String(preferredId));
            if (!found) throw new Error('Karaoke bridge: venue ' + preferredId + ' is not one of this account\'s venues.');
            return found.id;
        }
        if (venues.length === 1) return venues[0].id;
        if (venues.length === 0) throw new Error('Karaoke bridge: the bridge account has no venues.');
        throw new Error('Karaoke bridge: the bridge account has ' + venues.length + ' venues; set KARAOKE_VENUE_ID in the Creator .env to pick one.');
    }

    async upsertTrack(venueId, track) {
        return this.request('POST', '/api/admin/venues/' + encodeURIComponent(venueId) + '/player-backup-track', { track });
    }

    async appendSongbook(venueId, artist, title) {
        return this.request('POST', '/api/admin/venues/' + encodeURIComponent(venueId) + '/songbook/append', { artist, title });
    }

    // Register one finished package: upsert the library record,
    // then append the songbook entry. Returns both results.
    async registerPackage({ venueId, track, artist, title }) {
        const id = await this.resolveVenueId(venueId);
        const upsert = await this.upsertTrack(id, track);
        const songbook = await this.appendSongbook(id, artist, title);
        return { venueId: id, upsert, songbook };
    }

    async status() {
        if (!this.configured()) return { configured: false, ok: false, error: 'Bridge credentials are not set in the Creator .env.' };
        try {
            const venues = await this.listVenues();
            return { configured: true, ok: true, venues: venues.map(v => ({ id: v.id, name: v.name })) };
        } catch (e) {
            return { configured: true, ok: false, error: e.message };
        }
    }
}

module.exports = { KaraokeBridge };
