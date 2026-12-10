// Standalone Karaoke Creator service, v0.8.1 piece 1: HTTP Range
// support on the job file endpoint. Bruce, Dec 9, 2026: "Seeking
// restarts from the beginning every time" — every editor seek
// control sets currentTime correctly, but the endpoint streamed
// the whole file with a plain 200 and no Range handling, so the
// browser re-read the stream from byte zero. These tests pin the
// serving behaviour against the real server handler: 200 full
// stream without a Range header, 206 with the exact slice and
// headers for bounded / open-ended / suffix ranges (end clamped
// to the file), 416 for unsatisfiable ranges, and all four file
// kinds riding the same path.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createCreatorServer } = require('../creator-service/server.js');

function listen(server) {
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

async function startCreator(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-range-'));
    const config = {
        envFile: path.join(dir, '.env'),
        port: 0,
        bind: '127.0.0.1',
        dataDir: path.join(dir, 'data'),
        jobsDir: path.join(dir, 'data', 'jobs'),
        assetsDir: path.join(dir, 'data', 'assets'),
        ownerUsername: 'owner',
        ownerPassword: 'creator-pw',
        ownerConfigured: true,
        karaokeBase: 'http://127.0.0.1:1',
        karaokeUsername: '',
        karaokePassword: '',
        bridgeConfigured: false
    };
    const { server } = createCreatorServer(config);
    const port = await listen(server);
    t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    return { base: 'http://127.0.0.1:' + port, config };
}

async function login(base) {
    const res = await fetch(base + '/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'owner', password: 'creator-pw' })
    });
    assert.equal(res.status, 200);
    return res.headers.get('set-cookie').split(';')[0];
}

// A job whose four file kinds hold distinct, position-checkable
// bytes: byte i of each file is (offset + i) % 256, so a returned
// slice can be verified byte for byte.
async function jobWithFiles(t, base, config, cookie) {
    const res = await fetch(base + '/api/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ mode: 2, artist: 'A', title: 'T' })
    });
    assert.equal(res.status, 201);
    const { job } = await res.json();
    const kinds = { source: 'source.mp3', instrumental: 'instrumental.mp3', vocals: 'vocals.mp3', timing: 'timingsrc.mp3' };
    const data = {};
    let offset = 0;
    for (const [kind, name] of Object.entries(kinds)) {
        const buf = Buffer.alloc(1000);
        for (let i = 0; i < buf.length; i++) buf[i] = (offset + i) % 256;
        fs.writeFileSync(path.join(config.jobsDir, job.id, name), buf);
        data[kind] = buf;
        offset += 37;
    }
    return { id: job.id, data };
}

async function getFile(base, cookie, id, kind, range) {
    const res = await fetch(base + '/api/jobs/' + id + '/file/' + kind, {
        headers: Object.assign({ Cookie: cookie }, range ? { Range: range } : {})
    });
    const body = Buffer.from(await res.arrayBuffer());
    return { status: res.status, headers: res.headers, body };
}

test('creator range: no Range header streams the whole file as 200 with Accept-Ranges', async (t) => {
    const { base, config } = await startCreator(t);
    const cookie = await login(base);
    const { id, data } = await jobWithFiles(t, base, config, cookie);
    const r = await getFile(base, cookie, id, 'source', null);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('accept-ranges'), 'bytes');
    assert.equal(r.headers.get('content-length'), '1000');
    assert.equal(r.headers.get('content-range'), null);
    assert.deepEqual(r.body, data.source);
});

test('creator range: bounded range returns 206 with exactly that slice', async (t) => {
    const { base, config } = await startCreator(t);
    const cookie = await login(base);
    const { id, data } = await jobWithFiles(t, base, config, cookie);
    const r = await getFile(base, cookie, id, 'source', 'bytes=100-199');
    assert.equal(r.status, 206);
    assert.equal(r.headers.get('accept-ranges'), 'bytes');
    assert.equal(r.headers.get('content-range'), 'bytes 100-199/1000');
    assert.equal(r.headers.get('content-length'), '100');
    assert.deepEqual(r.body, data.source.subarray(100, 200));
});

test('creator range: open-ended range runs to EOF', async (t) => {
    const { base, config } = await startCreator(t);
    const cookie = await login(base);
    const { id, data } = await jobWithFiles(t, base, config, cookie);
    const r = await getFile(base, cookie, id, 'source', 'bytes=900-');
    assert.equal(r.status, 206);
    assert.equal(r.headers.get('content-range'), 'bytes 900-999/1000');
    assert.equal(r.headers.get('content-length'), '100');
    assert.deepEqual(r.body, data.source.subarray(900));
});

test('creator range: suffix range returns the tail of the file', async (t) => {
    const { base, config } = await startCreator(t);
    const cookie = await login(base);
    const { id, data } = await jobWithFiles(t, base, config, cookie);
    const r = await getFile(base, cookie, id, 'source', 'bytes=-50');
    assert.equal(r.status, 206);
    assert.equal(r.headers.get('content-range'), 'bytes 950-999/1000');
    assert.equal(r.headers.get('content-length'), '50');
    assert.deepEqual(r.body, data.source.subarray(950));
});

test('creator range: an end past EOF is clamped to the file', async (t) => {
    const { base, config } = await startCreator(t);
    const cookie = await login(base);
    const { id, data } = await jobWithFiles(t, base, config, cookie);
    const r = await getFile(base, cookie, id, 'source', 'bytes=0-99999');
    assert.equal(r.status, 206);
    assert.equal(r.headers.get('content-range'), 'bytes 0-999/1000');
    assert.deepEqual(r.body, data.source);
});

test('creator range: unsatisfiable ranges get a 416 with the size in Content-Range', async (t) => {
    const { base, config } = await startCreator(t);
    const cookie = await login(base);
    const { id } = await jobWithFiles(t, base, config, cookie);
    for (const range of ['bytes=1000-', 'bytes=5000-6000', 'bytes=300-200', 'bytes=-0']) {
        const r = await getFile(base, cookie, id, 'source', range);
        assert.equal(r.status, 416, range);
        assert.equal(r.headers.get('content-range'), 'bytes */1000', range);
        assert.equal(r.headers.get('accept-ranges'), 'bytes', range);
        assert.equal(r.body.length, 0, range);
    }
});

test('creator range: a malformed or multi-range header is ignored and the file streams as 200', async (t) => {
    const { base, config } = await startCreator(t);
    const cookie = await login(base);
    const { id, data } = await jobWithFiles(t, base, config, cookie);
    for (const range of ['bytes=0-99,200-299', 'items=0-99', 'bytes=-']) {
        const r = await getFile(base, cookie, id, 'source', range);
        assert.equal(r.status, 200, range);
        assert.deepEqual(r.body, data.source, range);
    }
});

test('creator range: every file kind rides the same range path', async (t) => {
    const { base, config } = await startCreator(t);
    const cookie = await login(base);
    const { id, data } = await jobWithFiles(t, base, config, cookie);
    for (const kind of ['source', 'instrumental', 'vocals', 'timing']) {
        const r = await getFile(base, cookie, id, kind, 'bytes=10-19');
        assert.equal(r.status, 206, kind);
        assert.equal(r.headers.get('content-range'), 'bytes 10-19/1000', kind);
        assert.deepEqual(r.body, data[kind].subarray(10, 20), kind);
    }
});

test('creator range: a missing file is still a 404, range or not', async (t) => {
    const { base } = await startCreator(t);
    const cookie = await login(base);
    const res = await fetch(base + '/api/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ mode: 2, artist: 'A', title: 'T' })
    });
    const { job } = await res.json();
    const r = await getFile(base, cookie, job.id, 'source', 'bytes=0-99');
    assert.equal(r.status, 404);
});
