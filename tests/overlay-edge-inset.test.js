// Tests for the graphic-overlay minimum edge inset (Bruce
// live on v3.9.58, Dec 5 2026): the overlay graphic on the
// singer display touched the screen edges. The fix applies
// a 5 px MINIMUM inset from the display edges in the render
// path (lib/overlays.js styleFor, the one function the
// singer display and the player preview mirror both use):
// every edge offset styleFor emits is floored at
// EDGE_MIN_INSET_PX. Stored positions are untouched; today
// only the bottom-anchored positions move (they sat at 0 px
// since v3.9.54, flush on the ticker); top/left/right
// already sit at 12 px, above the floor.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const Overlays = require(path.join(__dirname, '..', 'public', 'player', 'lib', 'overlays.js'));

const POSITIONS = [
    'top-left', 'top-center', 'top-right',
    'middle-left', 'center', 'middle-right',
    'bottom-left', 'bottom-center', 'bottom-right'
];

function styleFor(position) {
    return Overlays.styleFor({ type: 'image', position, size: 20, rotation: 0, opacity: 100 });
}

test('the minimum inset is 5 px', () => {
    assert.equal(Overlays.EDGE_MIN_INSET_PX, 5);
});

test('every grid position keeps at least 5 px from every edge it anchors to', () => {
    for (const pos of POSITIONS) {
        const s = styleFor(pos);
        for (const edge of ['top', 'bottom', 'left', 'right']) {
            if (s[edge] !== undefined && String(s[edge]).endsWith('px')) {
                const px = parseFloat(s[edge]);
                assert.ok(Number.isFinite(px) && px >= 5,
                    pos + ' ' + edge + ' must be >= 5px, got ' + s[edge]);
            }
        }
    }
});

test('bottom-anchored overlays now sit 5 px up instead of flush on the edge', () => {
    for (const pos of ['bottom-left', 'bottom-center', 'bottom-right']) {
        assert.equal(styleFor(pos).bottom, '5px', pos + ' bottom inset');
    }
});

test('positions already beyond the floor are unchanged', () => {
    const tl = styleFor('top-left');
    assert.equal(tl.top, '12px');
    assert.equal(tl.left, '12px');
    assert.equal(styleFor('bottom-right').right, '12px');
    const mid = styleFor('middle-left');
    assert.equal(mid.top, '50%', 'middle positions keep their transform centering');
    const c = styleFor('center');
    assert.equal(c.left, '50%', 'center keeps its horizontal centering');
    assert.equal(c.bottom, '5px', 'center anchors through the bottom branch, so the floor applies there too');
});

test('text overlays get the same floor', () => {
    const s = Overlays.styleFor({ type: 'text', text: 'Hi', position: 'bottom-left', size: 48, rotation: 0, opacity: 100 });
    assert.equal(s.bottom, '5px');
    assert.equal(s.left, '12px');
});
