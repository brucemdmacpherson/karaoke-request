// Creator v0.8.18 (Bruce, Dec 15, 2026): the Mode 1 / Mode 2
// dropdown is replaced by one intent chooser, "What are you
// trying to do?", because the mode names describe the
// plumbing, not the job (a one-video rebrand is a single
// source in plain English but needed "Mode 2" for its lyric
// sync). These tests pin: the shared intent vocabulary and
// its derivations (public/intent.js, the one copy), the job
// store filing a job under its intent's internal mode, the
// live create surface for all three intents, and the page
// wiring (chooser first, labels in the list / heading /
// editor, the wizard's Step 3 preselection). Existing jobs
// carry no intent and must derive theirs from what they
// already store — no migration.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const KaraokeIntent = require('../creator-service/public/intent.js');
const { JobStore } = require('../creator-service/lib/jobs.js');
const { createCreatorServer } = require('../creator-service/server.js');

const PUB = path.join(__dirname, '..', 'creator-service', 'public');
const INDEX = fs.readFileSync(path.join(PUB, 'index.html'), 'utf8');
const APP = fs.readFileSync(path.join(PUB, 'app.js'), 'utf8');
const EDITOR_HTML = fs.readFileSync(path.join(PUB, 'editor.html'), 'utf8');
const EDITOR_JS = fs.readFileSync(path.join(PUB, 'editor.js'), 'utf8');
const SERVER = fs.readFileSync(path.join(__dirname, '..', 'creator-service', 'server.js'), 'utf8');

test('the vocabulary is Bruce\'s three intents, each with its internal mode and Step 3 preselection', () => {
    assert.deepEqual(KaraokeIntent.INTENTS.map(i => i.id), ['rebrand', 'swap', 'vocals']);
    assert.equal(KaraokeIntent.modeFor('rebrand'), 2, 'a rebrand runs the two-source pipeline');
    assert.equal(KaraokeIntent.modeFor('swap'), 2, 'an audio swap runs the two-source pipeline');
    assert.equal(KaraokeIntent.modeFor('vocals'), 1, 'a song with vocals runs the separation pipeline');
    assert.equal(KaraokeIntent.timingChoiceFor('rebrand'), 'same', 'a rebrand preselects the same video for timing');
    assert.equal(KaraokeIntent.timingChoiceFor('swap'), 'diff', 'an audio swap preselects a different video for timing');
    assert.equal(KaraokeIntent.timingChoiceFor('vocals'), null, 'the vocals flow has no timing source to preselect');
    assert.equal(KaraokeIntent.modeFor('bogus'), 1, 'an unknown intent falls back to the historical default mode');
    assert.ok(!KaraokeIntent.isIntent('bogus'));
    assert.ok(!KaraokeIntent.isIntent(undefined));
});

test('a stored intent wins; a job stored without one derives from its mode and same-source flag', () => {
    assert.equal(KaraokeIntent.intentOf({ mode: 1, intent: 'vocals' }), 'vocals');
    assert.equal(KaraokeIntent.intentOf({ mode: 2, intent: 'rebrand' }), 'rebrand');
    assert.equal(KaraokeIntent.intentOf({ mode: 2, intent: 'swap', mode2: { sameSource: true } }), 'swap',
        'the stored intent wins even after the job links its timing to its audio');
    // Jobs created before v0.8.18 carry no intent field.
    assert.equal(KaraokeIntent.intentOf({ mode: 1 }), 'vocals', 'a stored single-source job opens the vocals flow');
    assert.equal(KaraokeIntent.intentOf({ mode: 2, mode2: { sameSource: true } }), 'rebrand',
        'a stored two-source job linked to its audio is a rebrand');
    assert.equal(KaraokeIntent.intentOf({ mode: 2, mode2: { sameSource: false } }), 'swap');
    assert.equal(KaraokeIntent.intentOf({ mode: 2 }), 'swap', 'a stored two-source job with nothing linked yet reads as a swap');
    assert.equal(KaraokeIntent.intentOf({ mode: 2, intent: 'bogus' }), 'swap', 'a bogus stored intent is ignored, not trusted');
});

test('the labels are plain words, never the mode names', () => {
    assert.equal(KaraokeIntent.labelOf({ mode: 2, intent: 'rebrand' }), 'Rebrand');
    assert.equal(KaraokeIntent.labelOf({ mode: 2, intent: 'swap' }), 'Audio swap');
    assert.equal(KaraokeIntent.labelOf({ mode: 1, intent: 'vocals' }), 'From a song with vocals');
    assert.equal(KaraokeIntent.labelOf({ mode: 2, mode2: { sameSource: true } }), 'Rebrand');
    assert.equal(KaraokeIntent.labelOf({ mode: 1 }), 'From a song with vocals');
    for (const intent of KaraokeIntent.INTENTS) {
        assert.ok(!/mode/i.test(intent.label + ' ' + intent.heading), 'no mode wording in the ' + intent.id + ' label or heading');
    }
});

test('the job store files a job under its intent\'s internal mode and keeps the intent', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-intent-store-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = new JobStore(dir);
    const rebrand = store.create({ intent: 'rebrand' });
    assert.equal(rebrand.mode, 2);
    assert.equal(rebrand.intent, 'rebrand');
    const swap = store.create({ mode: 1, intent: 'swap' });
    assert.equal(swap.mode, 2, 'the intent decides the mode when the two disagree');
    assert.equal(swap.intent, 'swap');
    const vocals = store.create({ intent: 'vocals' });
    assert.equal(vocals.mode, 1);
    assert.equal(vocals.intent, 'vocals');
    const legacy = store.create({ mode: 2 });
    assert.equal(legacy.mode, 2, 'a mode-only create (the pre-v0.8.18 callers) is untouched');
    assert.equal(legacy.intent, null, 'a job created without an intent stores none; it is derived at read time');
    const bogus = store.create({ intent: 'bogus', mode: 2 });
    assert.equal(bogus.intent, null, 'a bogus intent is not stored');
    assert.equal(bogus.mode, 2);
    assert.equal(store.get(rebrand.id).intent, 'rebrand', 'the intent survives the job.json round trip');
});

function listen(server) {
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

async function call(base, method, p, body, cookie) {
    const res = await fetch(base + p, {
        method,
        headers: Object.assign(body === undefined ? {} : { 'Content-Type': 'application/json' }, cookie ? { Cookie: cookie } : {}),
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json, cookie: res.headers.get('set-cookie') };
}

test('the live create surface files all three intents and serves the shared vocabulary', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-intent-svc-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const { server } = createCreatorServer({
        envFile: path.join(dir, '.env'),
        port: 0,
        bind: '127.0.0.1',
        dataDir: path.join(dir, 'data'),
        jobsDir: path.join(dir, 'data', 'jobs'),
        assetsDir: path.join(dir, 'data', 'assets'),
        ownerUsername: 'owner',
        ownerPassword: 'creator-pw',
        ownerConfigured: true,
        karaokeBase: 'http://127.0.0.1:1', // dead: the break-glass standalone login applies
        karaokeUsername: '',
        karaokePassword: '',
        bridgeConfigured: false
    });
    t.after(() => server.close());
    const base = 'http://127.0.0.1:' + await listen(server);

    const login = await call(base, 'POST', '/api/login', { username: 'owner', password: 'creator-pw' });
    assert.equal(login.status, 200, 'the standalone owner login works');
    assert.ok(login.cookie, 'login sets a session cookie');
    const cookie = login.cookie.split(';')[0];

    for (const [intent, mode] of [['rebrand', 2], ['swap', 2], ['vocals', 1]]) {
        const created = await call(base, 'POST', '/api/jobs', { mode: KaraokeIntent.modeFor(intent), intent }, cookie);
        assert.equal(created.status, 201, intent + ' creates');
        assert.equal(created.json.job.intent, intent, intent + ' is stored on the job');
        assert.equal(created.json.job.mode, mode, intent + ' files under mode ' + mode);
        const got = await call(base, 'GET', '/api/jobs/' + created.json.job.id, undefined, cookie);
        assert.equal(got.json.job.intent, intent, intent + ' reads back');
    }
    const legacy = await call(base, 'POST', '/api/jobs', { mode: 2 }, cookie);
    assert.equal(legacy.json.job.intent, null, 'a create without an intent stays intent-less (derived at read time)');

    const vocab = await fetch(base + '/intent.js');
    assert.equal(vocab.status, 200, 'the shared vocabulary is served');
    assert.ok((await vocab.text()).includes('KaraokeIntent'), 'the served file is the shared module');
});

test('New job opens the chooser first; the three choices carry Bruce\'s framing and the module\'s words', () => {
    assert.ok(!INDEX.includes('id="newJobMode"'), 'the mode dropdown is gone');
    assert.ok(!INDEX.includes('Mode 1:'), 'no Mode 1 wording on the page');
    assert.ok(!INDEX.includes('Mode 2:'), 'no Mode 2 wording on the page');
    assert.ok(INDEX.includes('id="intentChooser"'), 'the chooser card exists');
    assert.ok(INDEX.includes('What are you trying to do?'), 'the chooser asks the intent');
    for (const intent of KaraokeIntent.INTENTS) {
        assert.ok(INDEX.includes(intent.heading), 'the chooser offers: ' + intent.heading);
        assert.ok(INDEX.includes(intent.blurb), 'the chooser explains: ' + intent.heading);
    }
    assert.ok(INDEX.includes('id="intentRebrand"') && INDEX.includes('id="intentSwap"') && INDEX.includes('id="intentVocals"'),
        'one choice button per intent');
    assert.ok(INDEX.includes('id="intentCancelBtn"'), 'the chooser can be dismissed without creating anything');
    assert.ok(INDEX.includes('<script src="intent.js"></script>'), 'the landing page loads the shared vocabulary');
});

test('picking a choice creates the job with the intent and opens it; the list and heading speak the intent', () => {
    assert.ok(APP.includes("$('intentChooser').classList.toggle('hidden')"), 'New job presents the chooser, it does not create on click');
    assert.ok(APP.includes("await api('POST', 'api/jobs', { mode: window.KaraokeIntent.modeFor(intent), intent })"),
        'a pick creates the job with the intent and the intent\'s internal mode');
    assert.ok(APP.includes('openJob(job.id)'), 'the new job opens straight into its flow');
    for (const id of ['rebrand', 'swap', 'vocals']) {
        assert.ok(APP.includes("startJob('" + id + "')"), 'the ' + id + ' choice is wired');
    }
    assert.ok(APP.includes("window.KaraokeIntent.labelOf(job) + ' · ' + (job.mode === 2 ? mode2ListStatus(job) : job.status)"),
        'the jobs list leads with the intent label');
    assert.ok(APP.includes("'Job · ' + window.KaraokeIntent.labelOf(job) + ' · '"), 'the job heading leads with the intent label');
    assert.ok(!APP.includes("'Mode ' + job.mode"), 'no Mode wording is rendered anywhere on the landing page');
    assert.ok(!APP.includes('newJobMode'), 'nothing reads the removed dropdown');
});

test('the wizard Step 3 opens on the intent\'s preselected choice, and the vocals flow is framed by its intent', () => {
    assert.ok(APP.includes("window.KaraokeIntent.timingChoiceFor(window.KaraokeIntent.intentOf(job))"),
        'Step 3 derives its opening choice from the job\'s intent');
    assert.ok(APP.includes("m2.sameSource ? 'same' : window.KaraokeIntent.timingChoiceFor"),
        'a stored same-source link still wins over the preselection, as before');
    assert.ok(INDEX.includes('id="m1Intro"'), 'the vocals flow carries a framing line');
    assert.ok(INDEX.includes('Making a new karaoke track from a song with vocals'), 'the framing names the job in plain words');
    assert.ok(INDEX.includes('id="mode1PanelA"') && INDEX.includes('id="mode1PanelB"'), 'the vocals flow keeps its panels and controls');
});

test('the sync editor header speaks the intent too', () => {
    assert.ok(EDITOR_HTML.includes('<script src="intent.js"></script>'), 'the editor page loads the shared vocabulary');
    assert.ok(EDITOR_JS.includes('window.KaraokeIntent.labelOf(job)'), 'the editor header leads with the intent label');
    assert.ok(!EDITOR_JS.includes("' · Mode ' + job.mode"), 'no Mode wording is rendered on the editor page');
    assert.ok(SERVER.includes("p === '/intent.js'"), 'the server serves the shared vocabulary');
});
