// Ticker size on the singer screen (Bruce, Dec 6, 2026, from his
// screen recordings): the ticker in the player's preview looked
// bigger than the ticker on the singer screen, and even after
// PR #140 it stayed significantly smaller than the stage it
// sits under.
//
// Root cause, in two steps. The preview and the singer screen
// are the SAME page (the preview is singer.html embedded as
// singer.html?embed=1 in the operator tab; the Singer display
// button opens the same singer.html in its own window). The
// ticker was originally fixed pixels (bar 48 px, text 24 px),
// which never scale, so on the big singer display the same
// 24 px was a much smaller fraction of the screen than in the
// small preview. PR #140 scaled it with the viewport HEIGHT
// (max(48px, 6vh) / max(24px, 3vh)), but the stage scales with
// its WIDTH (the CDG canvas is width: 100%), and the vh terms
// fall below the pixel floors in the short preview iframe and
// even at 720p full screen (3vh = 21.6 px < the 24 px floor),
// so the ticker sat pinned at its fixed minimums while the
// stage grew around it.
//
// Fix: one shared size definition on :root in singer.html,
// --ticker-font-size: max(24px, 3.4vw), with the bar height
// derived from it. The growth term is the stage width: inside
// singer.html, vw is the surface's own width on both surfaces
// (the preview iframe's viewport width IS the preview width),
// so the one definition is the size source for both and they
// cannot drift apart. The max() floor keeps the old pixel size
// as the minimum text size, so the ticker text never renders
// smaller than the original fixed size, while wider stages
// grow it in proportion: 43.5 px text at 1280 px wide,
// 65.3 px at 1920 px wide.
//
// Dec 7, 2026 (Bruce): the bar no longer doubles the text.
// The original bar definition (max(48px, 6.8vw)) was exactly
// twice the font size and left a wide band of empty background
// above and below the line; the bar now hugs the text. Later
// that day the hug was rebased from the font size to the
// rendered line (font size x line-height 1.2) plus 6 px,
// because a 1 em line box clips the fonts' glyph box (see
// tests/ticker-hug.test.js), so the same widths give a
// 58.2 px bar at 1280 px and an 84.3 px bar at 1920 px. The
// padding itself is pinned in
// tests/ticker-bar-padding.test.js.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const PLAYER = path.join(__dirname, '..', 'public', 'player');
const singerHtml = fs.readFileSync(path.join(PLAYER, 'singer.html'), 'utf8');
const singerJs = fs.readFileSync(path.join(PLAYER, 'singer.js'), 'utf8');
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
    assert.ok(singerHtml.includes(':root { --ticker-bar-height: calc(var(--ticker-font-size) * var(--ticker-line-height) + 6px); --ticker-font-size: max(24px, 3.4vw); --ticker-line-height: 1.2; --ticker-bottom-inset: 5px; }'),
        'the shared definition: the bar is the rendered line (font size x line-height) plus 6 px; the font keeps its 24 px floor and 3.4vw growth');
});

test('the width-based definition resolves to the stage-proportioned sizes, floored at the old pixels', () => {
    // Resolve the definition the way the browser does at a
    // given surface width: the font is max(px, vw) straight
    // from the :root definition, and the bar is the rendered
    // line (that font x the line-height) plus the constant 6 px.
    assert.ok(singerHtml.includes('--ticker-bar-height: calc(var(--ticker-font-size) * var(--ticker-line-height) + 6px)'),
        'the bar height is the rendered line plus 6 px');
    const m = singerHtml.match(/--ticker-font-size: max\((\d+)px, ([\d.]+)vw\)/);
    assert.ok(m, 'the :root font definition parses as max(px floor, vw growth)');
    const lh = Number(singerHtml.match(/--ticker-line-height: ([\d.]+)/)[1]);
    const fontPx = Number(m[1]), fontVw = Number(m[2]);
    const at = (width) => {
        const font = Math.max(fontPx, fontVw * width / 100);
        return { bar: font * lh + 6, font };
    };
    const round2 = (n) => Math.round(n * 100) / 100;
    // Narrow surfaces (the embedded preview included) keep the
    // old fixed text size exactly: the text never shrinks below
    // it, it just stops being pinned there on wider stages, and
    // the bar hugs its line (24 px of text, a 28.8 px line, in
    // a 34.8 px bar).
    assert.deepStrictEqual(at(590), { bar: 34.8, font: 24 },
        'at preview width the font floor holds and the bar is the line plus 6 px');
    assert.deepStrictEqual(
        { bar: round2(at(720).bar), font: round2(at(720).font) },
        { bar: 35.38, font: 24.48 },
        'even a 720 px-wide surface is already off the floor');
    // The singer display at the sizes Bruce runs.
    assert.strictEqual(round2(at(1280).font), 43.52, '1280 px wide: 43.5 px text (was pinned at 24 px)');
    assert.strictEqual(round2(at(1280).bar), 58.22, '1280 px wide: the bar is the 52.2 px line plus 6 px (was 87 px, exactly double the text)');
    assert.strictEqual(round2(at(1920).font), 65.28, '1920 px wide: 65.3 px text (was 32.4 px under the vh term)');
    assert.strictEqual(round2(at(1920).bar), 84.34, '1920 px wide: the bar is the 78.3 px line plus 6 px (was 130.6 px, exactly double the text)');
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
    assert.ok(!text.includes('font-size: 24px') && !text.includes('line-height: 48px'),
        'no fixed pixel sizes left on the ticker text: ' + text);
});

test('the ticker content is vertically centered within the bar at any bar height', () => {
    // Dec 6, 2026 (Bruce): the scrolling line sits in the middle
    // of the bar, not hung off the top or drifting with the
    // baseline. The centering is structural, not size-derived:
    // the bar is a flex container with align-items: center
    // (singer.js shows it as display: flex), and the text span
    // carries the shared font-relative line-height variable
    // (1.2, the value the bar height is also derived from), so
    // the centering holds at every bar height the slider
    // (50-200%) and the width-based sizing produce. This
    // replaces the old line-height-equals-bar-height trick.
    const bar = rule('#tickerBar');
    assert.ok(bar.includes('align-items: center'),
        'the bar centers its content vertically: ' + bar);
    const text = rule('#tickerText');
    assert.ok(text.includes('line-height: var(--ticker-line-height);'),
        'the ticker text line-height is the shared variable the bar is derived from, not the bar height: ' + text);
    assert.ok(!text.includes('line-height: var(--ticker-bar-height)'),
        'the line-height-equals-bar-height trick is gone: ' + text);
    assert.ok(text.includes('flex: none'),
        'the ticker span never shrinks below its content width as a flex item: ' + text);
    assert.ok(singerJs.includes("bar.style.display = 'flex';"),
        'singer.js shows the ticker bar as flex so the centering applies');
});

test('the layout pieces that depend on the bar height read the same definition', () => {
    assert.ok(rule('#content').includes('height: calc(100vh - var(--ticker-bar-height) - var(--ticker-bottom-inset))'),
        'the content area reserves the shared bar height plus its bottom inset (Dec 7, 2026)');
    assert.ok(rule('#fsStatus').includes('bottom: calc(var(--ticker-bar-height) + var(--ticker-bottom-inset) + 16px)'),
        'the full-screen status floats the same 16 px above the floated bar (bar height plus bottom inset)');
});

test('settled ticker behaviour: half-black background, borderless, seamless loop', () => {
    const bar = rule('#tickerBar');
    assert.ok(bar.includes('background: rgba(0,0,0,0.5)') && bar.includes('border-top: none'),
        'the 50% black background (Dec 6, 2026) and no top border stay');
    assert.ok(!bar.includes('background: transparent'),
        'the fully transparent background from v3.9.40 is superseded');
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
