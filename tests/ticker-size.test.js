// Ticker size on the singer screen (Bruce, Dec 6, 2026, from his
// screen recording): the ticker in the player's preview looked
// bigger than the ticker on the singer screen, and the preview
// size is the one he likes.
//
// Root cause: the preview and the singer screen are the SAME
// page (the preview is singer.html embedded as singer.html?
// embed=1 in the operator tab; the Singer display button opens
// the same singer.html in its own window). Every other text
// element on that page is sized in vh units, so it scales with
// the viewport height and keeps its proportions between the
// small preview frame and the full-screen singer display. The
// ticker alone was fixed pixels (bar 48 px, text 24 px), which
// never scale: on the tall singer display the same 24 px is a
// much smaller fraction of the screen than in the short
// preview, so the ticker looked shrunk on the singer screen.
//
// Fix: one shared size definition on :root in singer.html,
// --ticker-bar-height: max(48px, 6vh) and --ticker-font-size:
// max(24px, 3vh). 3vh / 6vh are the vh rates of the old pixel
// values at the 800 px viewport height where this page's other
// vh/px pairs meet (72 px = 9vh, 48 px = 6vh, 32 px = 4vh,
// 28 px = 3.5vh), and the max() floor keeps the old pixel size
// as the minimum, so at or below 800 px tall (the preview
// included) the ticker renders exactly as before, while taller
// screens grow it with the viewport like everything else on
// the page. Both surfaces load this page, so the one definition
// is the size source for both and they cannot drift apart.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const PLAYER = path.join(__dirname, '..', 'public', 'player');
const singerHtml = fs.readFileSync(path.join(PLAYER, 'singer.html'), 'utf8');
const indexHtml = fs.readFileSync(path.join(PLAYER, 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(PLAYER, 'app.js'), 'utf8');

function rule(selector) {
    const m = singerHtml.match(new RegExp(selector.replace('#', '#') + ' \\{[^}]*\\}'));
    assert.ok(m, 'expected a ' + selector + ' style rule in singer.html');
    return m[0];
}

test('the ticker size is defined once, as shared :root variables', () => {
    const barDefs = singerHtml.match(/--ticker-bar-height:/g) || [];
    const fontDefs = singerHtml.match(/--ticker-font-size:/g) || [];
    assert.strictEqual(barDefs.length, 1, 'exactly one --ticker-bar-height definition');
    assert.strictEqual(fontDefs.length, 1, 'exactly one --ticker-font-size definition');
    assert.ok(singerHtml.includes(':root { --ticker-bar-height: max(48px, 6vh); --ticker-font-size: max(24px, 3vh); }'),
        'the shared definition: old pixel sizes as floors, 6vh / 3vh growth above them');
});

test('the ticker bar and text consume the shared definition, not fixed pixels', () => {
    const bar = rule('#tickerBar');
    assert.ok(bar.includes('height: var(--ticker-bar-height)'),
        'ticker bar height reads the shared definition: ' + bar);
    assert.ok(!bar.includes('height: 48px'),
        'no fixed pixel height left on the ticker bar: ' + bar);
    const text = rule('#tickerText');
    assert.ok(text.includes('font-size: var(--ticker-font-size)'),
        'ticker text size reads the shared definition: ' + text);
    assert.ok(text.includes('line-height: var(--ticker-bar-height)'),
        'ticker line-height tracks the bar height: ' + text);
    assert.ok(!text.includes('font-size: 24px') && !text.includes('line-height: 48px'),
        'no fixed pixel sizes left on the ticker text: ' + text);
});

test('the layout pieces that depend on the bar height read the same definition', () => {
    assert.ok(rule('#content').includes('height: calc(100vh - var(--ticker-bar-height))'),
        'the content area reserves exactly the shared bar height');
    assert.ok(rule('#fsStatus').includes('bottom: calc(var(--ticker-bar-height) + 16px)'),
        'the full-screen status floats the same 16 px above the shared bar height');
});

test('settled ticker behaviour is unchanged: transparent, borderless, seamless loop', () => {
    const bar = rule('#tickerBar');
    assert.ok(bar.includes('background: transparent') && bar.includes('border-top: none'),
        'transparent background and no top border stay');
    const text = rule('#tickerText');
    assert.ok(text.includes('animation: ticker-scroll 30s linear infinite'),
        'the seamless scroll animation stays');
    assert.ok(singerHtml.includes('@keyframes ticker-scroll') &&
        singerHtml.includes('transform: translateX(-50%)'),
        'the -50% loop keyframes stay');
});

test('both surfaces are this same page, so the one definition covers both', () => {
    assert.ok(indexHtml.includes('id="singerMirror"') && indexHtml.includes('singer.html?embed=1'),
        'the operator preview embeds singer.html (embed=1)');
    assert.ok(appJs.includes("window.open(url, 'karaoke-singer'") && appJs.includes("'singer.html?venue='"),
        'the Singer display button opens the same singer.html in its own window');
});
