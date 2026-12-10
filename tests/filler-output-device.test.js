// The selected output device also carries the LOCAL filler
// (v3.9.101, Bruce reversing the Dec 8, 2026 karaoke-only
// split: "I do want the filler songs linked to the selected
// audio device"). The filler deck has its own AudioContext;
// it is now constructed for the saved device like the karaoke
// context, and applyFillerOutputDevice moves it on a settings
// change / device change / boot apply (it is called from
// applyKaraokeOutputDevice, the one funnel), with the same
// fallback as the karaoke path: a saved device that is not
// connected routes to the system default and the saved
// choice is kept. Spotify filler is deliberately NOT routed:
// the Web Playback SDK plays inside its own iframe and
// exposes no media element or output API (the settings note
// says so; nothing in this file pretends otherwise).
//
// The real device functions are extracted from app.js and
// run in a vm against a fake AudioContext that records its
// construction options and setSinkId calls.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP_JS = fs.readFileSync(path.join(__dirname, '..', 'public', 'player', 'app.js'), 'utf8');

function extractFunction(src, name, isAsync) {
    const re = new RegExp((isAsync ? 'async function ' : 'function ') + name + '\\([\\s\\S]*?\\) \\{[\\s\\S]*?\\n\\}');
    const m = src.match(re);
    assert.ok(m, 'expected to find ' + name + ' in app.js');
    return m[0];
}

function makeEngine(opts) {
    const o = Object.assign({
        savedDevice: 'dev-1',
        deviceList: [{ deviceId: 'dev-1', label: 'USB Audio' }],
        listKnown: true,
        sinkThrows: false,       // the sinkId construction option is rejected
        setSinkFails: false      // setSinkId on the live context rejects
    }, opts || {});
    const calls = { constructed: [], setSink: [], logs: [] };
    class FakeGain { constructor() { this.gain = { value: 0 }; } connect() {} }
    class FakeCtx {
        constructor(options) {
            calls.constructed.push(options || null);
            if (options && options.sinkId && o.sinkThrows) throw new Error('sink rejected');
            this.sinkId = options && options.sinkId ? options.sinkId : '';
            this.state = 'running';
            this.destination = {};
        }
        createGain() { return new FakeGain(); }
        resume() { return Promise.resolve(); }
        async setSinkId(id) {
            calls.setSink.push(id);
            if (o.setSinkFails && id !== '') throw new Error('no such device');
            this.sinkId = id;
        }
    }
    const sandbox = {
        console,
        window: { AudioContext: FakeCtx },
        state: {
            volume: 0.8,
            settings: { karaokeOutputDeviceId: o.savedDevice },
            fillerDeck: null
        },
        loadLog: (kind, detail) => { calls.logs.push(kind + ': ' + detail); },
        fillerVolumeLevel: () => 0.5
    };
    sandbox.window.window = sandbox.window;
    vm.createContext(sandbox);
    const src = [
        'let fillerCtx = null, fillerGainNode = null;',
        'let localFillerFadeLevel = 1;',
        'const localFillerFadeGen = { n: 0 };',
        'let karaokeDeviceList = ' + JSON.stringify(o.deviceList) + ';',
        'let karaokeDeviceListKnown = ' + JSON.stringify(o.listKnown) + ';',
        extractFunction(APP_JS, 'savedKaraokeOutputDeviceId', false),
        extractFunction(APP_JS, 'createFillerAudioContext', false),
        extractFunction(APP_JS, 'applyFillerOutputDevice', true),
        extractFunction(APP_JS, 'ensureFillerAudio', false),
        'this.__ensure = ensureFillerAudio; this.__apply = applyFillerOutputDevice;',
        'this.__ctx = () => fillerCtx;'
    ].join('\n');
    vm.runInContext(src, sandbox);
    return { sandbox, calls };
}

test('the filler deck context is constructed for the saved device', () => {
    const e = makeEngine({});
    e.sandbox.__ensure();
    assert.deepStrictEqual(JSON.parse(JSON.stringify(e.calls.constructed)), [{ sinkId: 'dev-1' }], 'construction carries the sinkId option, like the karaoke context');
    assert.strictEqual(e.sandbox.__ctx().sinkId, 'dev-1');
});

test('no saved device: the deck context is constructed plain (system default)', () => {
    const e = makeEngine({ savedDevice: '' });
    e.sandbox.__ensure();
    assert.deepStrictEqual(JSON.parse(JSON.stringify(e.calls.constructed)), [null], 'no sinkId option without a saved device');
    assert.strictEqual(e.sandbox.__ctx().sinkId, '');
});

test('a rejected sinkId construction falls back to a plain context, then aligns by setSinkId', async () => {
    const e = makeEngine({ sinkThrows: true });
    e.sandbox.__ensure();
    assert.deepStrictEqual(JSON.parse(JSON.stringify(e.calls.constructed)), [{ sinkId: 'dev-1' }, null], 'plain construction after the rejected sink construction');
    await new Promise(r => setTimeout(r, 10));
    assert.deepStrictEqual(e.calls.setSink, ['dev-1'], 'ensureFillerAudio applies the device to the built context');
});

test('apply moves a live deck context to the saved device', async () => {
    const e = makeEngine({});
    e.sandbox.__ensure();
    e.sandbox.__ctx().sinkId = '';
    await e.sandbox.__apply();
    assert.deepStrictEqual(e.calls.setSink, ['dev-1']);
    assert.strictEqual(e.sandbox.__ctx().sinkId, 'dev-1');
});

test('a vanished saved device falls the deck back to the default, with the log line', async () => {
    const e = makeEngine({ deviceList: [{ deviceId: 'other', label: 'Other' }] });
    e.sandbox.__ensure();
    // ensureFillerAudio fires the apply at build: with the
    // saved device absent from the known list, the freshly
    // built deck is aligned straight onto the default.
    await new Promise(r => setTimeout(r, 10));
    assert.strictEqual(e.sandbox.__ctx().sinkId, '', 'the deck fell back to the system default');
    assert.deepStrictEqual(e.calls.setSink, [''], 'one fallback setSinkId');
    assert.ok(e.calls.logs.some(l => l.startsWith('filler output device fallback')), 'the fallback is logged: ' + JSON.stringify(e.calls.logs));
    await e.sandbox.__apply();
    assert.deepStrictEqual(e.calls.setSink, [''], 'a later apply stays on the default without churn');
});

test('a failing setSinkId falls back to the default output', async () => {
    const e = makeEngine({ setSinkFails: true });
    e.sandbox.__ensure();
    e.sandbox.__ctx().sinkId = '';
    await e.sandbox.__apply();
    assert.deepStrictEqual(e.calls.setSink, ['dev-1', ''], 'the failed route is followed by the default fallback');
    assert.ok(e.calls.logs.some(l => l.startsWith('filler output device fallback')), 'the failure is logged');
});

test('already on the target device: apply is a no-op', async () => {
    const e = makeEngine({});
    e.sandbox.__ensure();
    await e.sandbox.__apply();
    assert.deepStrictEqual(e.calls.setSink, [], 'no redundant setSinkId');
});

test('the karaoke apply funnels the deck apply (settings change, device change, boot)', () => {
    const m = APP_JS.match(/async function applyKaraokeOutputDevice\(reason\) \{[\s\S]*?\n\}/);
    assert.ok(m, 'expected to find applyKaraokeOutputDevice in app.js');
    assert.ok(m[0].includes('await applyFillerOutputDevice();'),
        'applyKaraokeOutputDevice must apply the filler device too, so every re-apply path moves the deck');
});

test('the settings note tells the truth about Spotify filler', () => {
    assert.ok(APP_JS.includes('Spotify filler always uses the system default'),
        'the device note must state plainly that Spotify filler cannot be routed');
    const sdk = fs.readFileSync(path.join(__dirname, '..', 'public', 'player', 'vendor', 'spotify-player.js'), 'utf8');
    assert.ok(!sdk.includes('setSinkId'), 'evidence: the vendored Spotify SDK has no setSinkId surface at all');
});
