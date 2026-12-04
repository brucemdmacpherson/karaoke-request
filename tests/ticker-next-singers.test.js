// Ticker next-singers (v3.9.52, Bruce item 18). Bruce's rules
// for the singer screen: the ticker stays up with its Ticker
// Text always; the next-singers segment appears only when
// singers are actually in the queue; there is never a "Waiting
// for songs" placeholder; and queued singers appear nowhere on
// the singer screen except in the ticker.
//
// The singer window is simulated in a vm: the real ticker.js
// and singer.js run against a stub DOM, and the test drives the
// same BroadcastChannel messages the operator sends.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PLAYER = path.join(__dirname, '..', 'public', 'player');

function makeEl(id) {
    const el = {
        id, children: [], style: {}, dataset: {},
        classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
        textContent: '', innerHTML: '', className: '',
        width: 300, height: 216, currentTime: 0, paused: true,
        appendChild(c) { this.children.push(c); return c; },
        addEventListener() {}, removeEventListener() {},
        getContext() { return { createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }), putImageData() {}, drawImage() {}, clearRect() {}, fillRect() {} }; },
        play() { return Promise.resolve(); }, pause() {},
        requestFullscreen() { return Promise.resolve(); }
    };
    return el;
}

function loadSinger() {
    const els = new Map();
    const documentStub = {
        getElementById(id) { if (!els.has(id)) els.set(id, makeEl(id)); return els.get(id); },
        createElement(tag) { return makeEl(tag); },
        addEventListener() {},
        body: makeEl('body'),
        documentElement: makeEl('html'),
        fullscreenElement: null
    };
    const bcInstances = [];
    class FakeBC {
        constructor(name) { this.name = name; this.onmessage = null; bcInstances.push(this); }
        addEventListener(type, fn) { if (type === 'message') this.onmessage = fn; }
        postMessage() {}
        close() {}
    }
    const sandbox = {
        console, setInterval: () => 0, clearInterval: () => {}, setTimeout, clearTimeout,
        requestAnimationFrame: () => 0,
        document: documentStub,
        location: { search: '', href: 'http://localhost/player/singer.html' },
        BroadcastChannel: FakeBC,
        URL: { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} },
        fetch: async () => { throw new Error('no network in test'); }
    };
    sandbox.window = sandbox;
    sandbox.self = sandbox;
    vm.createContext(sandbox);
    for (const f of ['lib/cdg.js', 'lib/ticker.js', 'lib/lrc.js', 'singer.js']) {
        vm.runInContext(fs.readFileSync(path.join(PLAYER, f), 'utf8'), sandbox, { filename: f });
    }
    return {
        els,
        send(msg) { bcInstances[0].onmessage({ data: msg }); },
        tickerText() { const el = els.get('tickerText'); return el ? el.textContent : ''; }
    };
}

const SETTINGS = {
    tickerEnabled: true, tickerText: 'KARAOKE NIGHT',
    tickerIncludeNext: true, tickerCount: 4, tickerFormat: 'name'
};

test('the ticker carries the next singers from a queue message, settings included', () => {
    const s = loadSinger();
    // A queue message on its own (no state message first) must
    // be enough: the settings ride the queue broadcast.
    s.send({
        type: 'queue', idle: true, settings: SETTINGS,
        nextSingers: [
            { singer: 'Alice', artist: 'Journey', title: 'Faithfully' },
            { singer: 'Bob', artist: 'Queen', title: 'Bohemian Rhapsody' }
        ]
    });
    const text = s.tickerText();
    assert.ok(text.includes('KARAOKE NIGHT'), 'ticker text present: ' + text);
    assert.ok(text.includes('Alice'), 'first singer in the ticker: ' + text);
    assert.ok(text.includes('Bob'), 'second singer in the ticker: ' + text);
    assert.ok(!text.includes('Waiting'), 'no waiting placeholder: ' + text);
});

test('an empty queue leaves the ticker text only, no placeholder, no segment', () => {
    const s = loadSinger();
    s.send({ type: 'queue', idle: true, settings: SETTINGS, nextSingers: [] });
    const text = s.tickerText();
    assert.ok(text.includes('KARAOKE NIGHT'), 'ticker text still up: ' + text);
    assert.ok(!text.includes('next singers'), 'no next-singers segment: ' + text);
    assert.ok(!text.includes('Waiting'), 'no waiting placeholder: ' + text);
});

test('the singer page has no waiting placeholder and no separate coming-up list', () => {
    const html = fs.readFileSync(path.join(PLAYER, 'singer.html'), 'utf8');
    assert.ok(!html.includes('Waiting for the next song'), 'placeholder text is gone');
    assert.ok(!html.includes('nextSingersWrap'), 'no separate next-singers list element');
    assert.ok(!html.includes('id="nextLine"'), 'no Next up line element');
    const js = fs.readFileSync(path.join(PLAYER, 'singer.js'), 'utf8');
    assert.ok(!js.includes('Next up: '), 'singer.js never writes a Next up line');
});
