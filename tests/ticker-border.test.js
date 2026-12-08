// Tests for the singer-display ticker bar having no top border
// (v3.9.45): Bruce's screenshot showed a gold horizontal line
// above the ticker text, which was the 2 px gold top border on
// #tickerBar in public/player/singer.html. The border is removed;
// the ticker text, position, and scrolling from v3.9.40 are
// unchanged. The dashboard preview embeds the same page
// (singer.html?embed=1), so one rule covers both.
// Dec 6, 2026 (Bruce): the v3.9.40 fully transparent background
// is superseded; the bar now sits on a 50% black background
// (rgba(0,0,0,0.5)). The no-gold-top-border rule stands.
// Dec 6, 2026: the ticker SIZE moved from fixed pixels to the
// shared --ticker-bar-height / --ticker-font-size definition
// (see tests/ticker-size.test.js); the old pixel values survive
// as the floors of that definition, so the size assertions
// below read the variables instead of the raw pixels.
// Dec 7, 2026: the bar height is now the rendered line
// (font size x line-height 1.2) plus 6 px (3 px of background
// above and below the line; see tests/ticker-bar-padding
// .test.js and tests/ticker-hug.test.js). The font keeps its
// 24 px floor; the old 48 px bar value is gone.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const singerHtml = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'player', 'singer.html'), 'utf8');

function tickerBarRule() {
    const m = singerHtml.match(/#tickerBar \{[^}]*\}/);
    assert.ok(m, 'expected a #tickerBar style rule in singer.html');
    return m[0];
}

test('the ticker bar has no top border', () => {
    const rule = tickerBarRule();
    assert.ok(!rule.includes('border-top: 2px solid #ffd23f'),
        'gold top border is still on #tickerBar: ' + rule);
    assert.ok(!/#ffd23f/.test(rule),
        'no gold colour should remain on the ticker bar rule: ' + rule);
    assert.ok(rule.includes('border-top: none'),
        'expected an explicit border-top: none on #tickerBar: ' + rule);
});

test('only the border changed: text, size source, position, and the half-black background are intact', () => {
    const rule = tickerBarRule();
    assert.ok(rule.includes('height: var(--ticker-bar-height)'),
        'ticker bar height comes from the shared --ticker-bar-height definition');
    assert.ok(rule.includes('position: fixed'), 'ticker bar is still fixed');
    assert.ok(rule.includes('bottom: var(--ticker-bottom-inset)'), 'ticker bar is anchored by the shared bottom-inset variable');
    assert.ok(rule.includes('background: rgba(0,0,0,0.5)'),
        'ticker background is 50% black (Dec 6, 2026, supersedes v3.9.40 transparency)');
    assert.ok(!rule.includes('background: transparent'),
        'the old fully transparent ticker background is gone');
    assert.ok(singerHtml.includes('#tickerText {') &&
        singerHtml.includes('font-size: var(--ticker-font-size)') &&
        singerHtml.includes('color: #fff'),
        'ticker text is still white, sized by the shared --ticker-font-size definition');
    assert.ok(singerHtml.includes('--ticker-bar-height: calc(var(--ticker-font-size) * var(--ticker-line-height) + 6px)') &&
        singerHtml.includes('--ticker-font-size: max(24px, 3.4vw)'),
        'the bar is the rendered line (font size x line-height) plus 6 px, and the old 24 px text size survives as the font floor');
    assert.ok(singerHtml.includes('@keyframes ticker-scroll') &&
        singerHtml.includes('transform: translateX(-50%)'),
        'ticker scroll animation is still the v3.9.40 seamless loop');
    assert.ok(!singerHtml.includes('background: #111'),
        'no solid #111 ticker background crept back in');
});
