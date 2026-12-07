// Tests for the ticker bar's bottom inset (Bruce, Dec 7, 2026):
// the bar sat flush at bottom: 0 while the graphic overlays keep
// a 5 px minimum inset from every screen edge (EDGE_MIN_INSET_PX
// in lib/overlays.js, set because the graphic touched the sides).
// Bruce asked for the same bottom padding on the ticker as the
// overlay gets, so the bar now floats by --ticker-bottom-inset,
// and the two offsets that key off the bar's position (the
// content height above it, the full-screen status pill's gap
// above it) read the same variable so they cannot drift apart.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const PLAYER = path.join(__dirname, '..', 'public', 'player');
const singerHtml = fs.readFileSync(path.join(PLAYER, 'singer.html'), 'utf8');
const overlaysJs = fs.readFileSync(path.join(PLAYER, 'lib', 'overlays.js'), 'utf8');

function rule(selector) {
    const m = singerHtml.match(new RegExp(selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ' \\{[^}]*\\}'));
    assert.ok(m, selector + ' rule exists');
    return m[0];
}

test('the bottom inset is a named variable set to the overlays edge inset', () => {
    const root = rule(':root');
    const css = root.match(/--ticker-bottom-inset: (\d+)px/);
    assert.ok(css, ':root defines --ticker-bottom-inset in px: ' + root);
    const overlay = overlaysJs.match(/EDGE_MIN_INSET_PX = (\d+)/);
    assert.ok(overlay, 'overlays.js defines EDGE_MIN_INSET_PX');
    assert.strictEqual(css[1], overlay[1],
        'the ticker bottom inset equals the overlay edge inset (' + overlay[1] + 'px)');
    assert.strictEqual(css[1], '5', 'the shared inset is 5px');
});

test('the bar floats by the variable and keeps its side insets', () => {
    const bar = rule('#tickerBar');
    assert.ok(bar.includes('bottom: var(--ticker-bottom-inset)'),
        'ticker bottom comes from the variable: ' + bar);
    assert.ok(!/bottom: 0[;}]/.test(bar), 'the flush bottom: 0 is gone: ' + bar);
    assert.ok(bar.includes('left: 10px') && bar.includes('right: 10px'),
        'the 10px side insets are unchanged: ' + bar);
    assert.ok(bar.includes('height: var(--ticker-bar-height)'),
        'the bar height still comes from the shared height variable: ' + bar);
});

test('the content area and the status pill stay in step with the floated bar', () => {
    const content = rule('#content');
    assert.ok(content.includes('height: calc(100vh - var(--ticker-bar-height) - var(--ticker-bottom-inset))'),
        'content height reserves the bar height plus its bottom inset: ' + content);
    const status = rule('#fsStatus');
    assert.ok(status.includes('bottom: calc(var(--ticker-bar-height) + var(--ticker-bottom-inset) + 16px)'),
        'the status pill keeps its 16px gap above the bar\u2019s new top edge: ' + status);
});
