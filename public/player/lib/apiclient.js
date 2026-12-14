// API clients: the one set of contracts (Dec 14, 2026
// consolidation, Phase 2). Pure JS, no dependencies. Works in
// the browser (window.KaraokeApi) and in Node (require).
//
// The audit found two different functions both named
// adminFetch with different contracts, plus a third session
// fetch on the setup page. They are one family now, built
// here:
//
// - createAdminFetch({ getToken, setToken, refreshToken,
//   onUnauthorized }) -> adminFetch(path, init) resolving to
//   { status, data, error }: the SUPERSET contract. It adds
//   the Bearer token (and a JSON Content-Type), parses the
//   body as JSON (data is null when the body is not JSON),
//   NEVER throws (a network failure resolves to status 0
//   with the error message), and on a 401 it first tries ONE
//   refresh through the optional refreshToken hook (a
//   genuinely different token earns exactly one retry) before
//   calling onUnauthorized. lib/serverlink.js builds its
//   adminFetch from this.
//
// - createSessionFetch({ getToken, onUnauthorized }) ->
//   sessionFetch(url, opts) resolving to the raw fetch
//   Response: the DASHBOARD/SETUP contract. Their hundred-plus
//   call sites read res.ok / res.json() / res.status
//   themselves, so this keeps the Response and only shares
//   what was duplicated: adding the Bearer header and running
//   the page's own 401 side effect (each page passes its own
//   onUnauthorized: the dashboard drops to its login screen
//   and stops its polls; setup returns to step 1 and then
//   throws its 'Please log in first.' itself). A page function
//   still NAMED adminFetch on those pages is this contract;
//   the name collision the audit flagged is over because the
//   two contracts are now defined once, here, with different
//   names for the different shapes.
//
// - publicApi(path, opts) -> { status, data, error } for the
//   UNAUTHENTICATED singer/queue pages, which used to hand-roll
//   fetch + res.json() at every call site. Same never-throws
//   shape as the admin contract, minus the token.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeApi = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    async function settle(res) {
        var data = null;
        try { data = await res.json(); } catch (e) { /* non-JSON body */ }
        return { status: res.status, data: data };
    }

    function createAdminFetch(opts) {
        var o = opts || {};
        var getToken = o.getToken || function () { return ''; };
        var setToken = o.setToken || function () {};
        var refreshToken = o.refreshToken || null;
        var onUnauthorized = o.onUnauthorized || function () {};

        async function adminFetch(path, init, retried) {
            var token = getToken();
            var headers = { 'Content-Type': 'application/json' };
            if (token) headers['Authorization'] = 'Bearer ' + token;
            var res;
            try {
                res = await fetch(path, Object.assign({}, init || {}, { headers: headers }));
            } catch (e) {
                return { status: 0, data: null, error: e && e.message ? e.message : String(e) };
            }
            var out = await settle(res);
            if (res.status === 401) {
                if (!retried && refreshToken) {
                    var fresh = null;
                    try { fresh = await refreshToken(token); } catch (e) { fresh = null; }
                    if (fresh && String(fresh) !== String(token || '')) {
                        setToken(String(fresh));
                        return adminFetch(path, init, true);
                    }
                }
                onUnauthorized();
            }
            return out;
        }
        return adminFetch;
    }

    function createSessionFetch(opts) {
        var o = opts || {};
        var getToken = o.getToken || function () { return ''; };
        var onUnauthorized = o.onUnauthorized || function () {};
        return async function sessionFetch(url, fetchOpts) {
            var init = Object.assign({}, fetchOpts || {});
            init.headers = Object.assign({}, init.headers || {}, {
                'Authorization': 'Bearer ' + (getToken() || '')
            });
            var res = await fetch(url, init);
            if (res.status === 401) onUnauthorized(res);
            return res;
        };
    }

    async function publicApi(path, opts) {
        var res;
        try {
            res = await fetch(path, opts || {});
        } catch (e) {
            return { status: 0, data: null, error: e && e.message ? e.message : String(e) };
        }
        var out = await settle(res);
        return out;
    }

    return {
        createAdminFetch: createAdminFetch,
        createSessionFetch: createSessionFetch,
        publicApi: publicApi
    };
});
