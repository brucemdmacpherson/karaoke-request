// Shared API helper for the Creator pages (v0.8.14): the
// landing page, the Sync Editor and the Title Card page each
// carried a copy of this function, and the Title Card page's
// copy had drifted — it keyed the request body off truthiness,
// so a falsy body was silently dropped. One copy now, loaded
// by all three pages: a body is sent whenever one is given
// (body !== undefined), and a JSON error body becomes the
// thrown error's message.
'use strict';

async function api(method, path, body) {
    const res = await fetch(path, {
        method,
        headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || ('HTTP ' + res.status));
    return json;
}
