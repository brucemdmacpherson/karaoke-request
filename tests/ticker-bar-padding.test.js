// Ticker bar padding (Bruce, Dec 7, 2026, from a screenshot of
// the singer display during a live test): Bruce loves the
// ticker font size, but the bar carried a wide band of empty
// black above and below the scrolling line and should hug the
// text instead, with only about 3 px of background above the
// line and 3 px below.
//
// Root cause: the bar height was its own width-scaled value,
// max(48px, 6.8vw), exactly TWICE the font size
// (max(24px, 3.4vw)) at every width, so half the bar was
// always empty background: at 1920 px wide, 65.3 px of text
// sat in a 130.6 px bar, roughly 32 px of black on each side
// of the line.
//
// Fix: the bar height is DERIVED from the rendered line, in
// both places the sizing lives:
//   - singer.html :root: --ticker-bar-height is
//     calc(var(--ticker-font-size) * var(--ticker-line-height)
//     + 6px).
//   - lib/ticker.js sizeVars (the size slider path singer.js
//     applies over the static default): the bar value is
//     calc(<the scaled font value> * LINE_HEIGHT + 6px), with
//     the constants exported as Ticker.LINE_HEIGHT and
//     Ticker.BAR_PAD_PX.
// The first version of this fix (earlier Dec 7, 2026) derived
// the bar from the font size alone with line-height: 1, and
// failed live: a font's glyph box is 1.12-1.19 em, not 1 em,
// so the line box the bar was sized for was not the line the
// browser rendered, and descenders clipped at larger sizes
// (the full diagnosis is in tests/ticker-hug.test.js). The
// text span's line-height is now the shared 1.2 variable, so
// the line is font size x 1.2 tall with the glyph box inside
// it, and the bar is a flex container with align-items:
// center, so the 6 px splits evenly: exactly 3 px above and
// 3 px below the line, at every surface width and every
// slider size. The font size itself, the rgba(0,0,0,0.5)
// background, the missing top border, and the scroll logic
// are all unchanged (pinned in ticker-size.test.js,
// ticker-size-slider.test.js, and ticker-border.test.js).
// singer.html is both surfaces (the standalone singer window
// and the dashboard preview, which embeds the same page as
// singer.html?embed=1), and the player stage page carries no
// ticker of its own, so this one sizing covers every surface.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const PLAYER = path.join(__dirname, '..', 'public', 'player');
const Ticker = require(path.join(PLAYER, 'lib', 'ticker.js'));
const singerHtml = fs.readFileSync(path.join(PLAYER, 'singer.html'), 'utf8');

function rule(selector) {
    const m = singerHtml.match(new RegExp(selector.replace('#', '#') + ' \\{[^}]*\\}'));
    assert.ok(m, 'expected a ' + selector + ' style rule in singer.html');
    return m[0];
}

test('the static bar definition hugs the text: the rendered line plus 6 px', () => {
    assert.ok(singerHtml.includes(':root { --ticker-bar-height: calc(var(--ticker-font-size) * var(--ticker-line-height) + 6px); --ticker-font-size: max(24px, 3.4vw); --ticker-line-height: 1.2; --ticker-bottom-inset: 5px; }'),
        'the :root bar height is the rendered line (font size x line-height) plus 6 px');
    assert.ok(!singerHtml.includes('--ticker-bar-height: max(48px, 6.8vw)'),
        'the old twice-the-text bar definition is gone');
    assert.strictEqual(Ticker.BAR_PAD_PX, 6, 'the lib padding constant matches the static definition');
    assert.strictEqual(Ticker.LINE_HEIGHT, 1.2, 'the lib line-height constant matches the static definition');
});

test('the resolved padding is exactly 3 px a side at every surface width', () => {
    // Resolve the static definition the way the browser does:
    // font = max(24px, 3.4vw), line = font x line-height,
    // bar = line + 6, and the padding on each side of the
    // centered line is (bar - line) / 2.
    const m = singerHtml.match(/--ticker-font-size: max\((\d+)px, ([\d.]+)vw\)/);
    assert.ok(m, 'the font definition parses as max(px floor, vw growth)');
    const fontPx = Number(m[1]), fontVw = Number(m[2]);
    for (const width of [590, 720, 1280, 1920, 2560]) {
        const font = Math.max(fontPx, fontVw * width / 100);
        const line = font * Ticker.LINE_HEIGHT;
        const bar = line + Ticker.BAR_PAD_PX;
        assert.strictEqual((bar - line) / 2, 3,
            width + ' px wide: 3 px of background above and below the ' +
            Math.round(line * 100) / 100 + ' px line');
    }
});

test('the slider path keeps the same 3 px a side at every size', () => {
    for (const pct of [50, 100, 150, 200]) {
        const vars = Ticker.sizeVars(pct);
        // The bar is the font expression wrapped in calc, scaled
        // by the line-height constant with the pad constant
        // added, nothing else.
        assert.strictEqual(vars.barHeight,
            'calc(' + vars.fontSize + ' * ' + Ticker.LINE_HEIGHT + ' + ' + Ticker.BAR_PAD_PX + 'px)',
            pct + '%: bar derives from the scaled line plus the constant');
        // Resolve both at a show width: the font from its own
        // max() terms, the bar as that font's line plus the
        // constant.
        const fm = vars.fontSize.match(/max\(([\d.]+)px, ([\d.]+)vw\)/);
        assert.ok(fm, pct + '%: font value parses');
        const font = Math.max(Number(fm[1]), Number(fm[2]) * 1920 / 100);
        const bar = font * Ticker.LINE_HEIGHT + Ticker.BAR_PAD_PX;
        assert.strictEqual((bar - font * Ticker.LINE_HEIGHT) / 2, 3,
            pct + '% at 1920 px wide: still exactly 3 px a side');
    }
});

test('the structure that splits the padding evenly is intact', () => {
    // The shared line-height variable makes the line the bar
    // was sized for, and flex centering puts the leftover 6 px
    // half above and half below; without either, line + 6
    // would not read as 3 px a side.
    const text = rule('#tickerText');
    assert.ok(text.includes('line-height: var(--ticker-line-height);'),
        'the ticker line-height is the shared variable the bar is derived from: ' + text);
    const bar = rule('#tickerBar');
    assert.ok(bar.includes('align-items: center'),
        'the bar centers the line vertically: ' + bar);
    assert.ok(bar.includes('height: var(--ticker-bar-height)'),
        'the bar height still reads the shared variable: ' + bar);
});
