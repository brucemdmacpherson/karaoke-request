// Tests for the graphic-overlay minimum edge inset (Bruce
// live on v3.9.58, Dec 5 2026): the overlay graphic on the
// singer display touched the screen edges. The fix applies
// a 5 px MINIMUM inset from the display edges in the render
// path (lib/overlays.js styleFor, the one function the
// singer display and the player preview mirror both use):
// every edge offset styleFor emits is floored at
// EDGE_MIN_INSET_PX. Stored positions are untouched;
// top/left/right already sit at 12 px, above the floor.
// Dec 7, 2026 supersedes the bottom placement: bottom
// anchors sat at 0 px since v3.9.54 (flush on the ticker),
// then at the 5 px floor, but the QR codes there still
// shared the ticker band and the scrolling text covered
// them, so bottom anchors now clear the whole ticker zone
// (bar height + bottom inset + the 5 px floor as the gap),
// expressed as a calc() over singer.html's ticker variables
// (Overlays.BOTTOM_ANCHOR_CLEARANCE).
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

test('bottom-anchored overlays clear the ticker zone instead of sitting in its band', () => {
    assert.equal(Overlays.BOTTOM_ANCHOR_CLEARANCE,
        'calc(var(--ticker-bar-height) + var(--ticker-bottom-inset) + 5px)',
        'the clearance is the bar height plus its bottom inset plus the 5 px floor');
    for (const pos of ['bottom-left', 'bottom-center', 'bottom-right']) {
        assert.equal(styleFor(pos).bottom, Overlays.BOTTOM_ANCHOR_CLEARANCE, pos + ' bottom clearance');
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
    assert.equal(c.bottom, Overlays.BOTTOM_ANCHOR_CLEARANCE, 'center anchors through the bottom branch, so the ticker clearance applies there too');
});

test('text overlays get the same floor', () => {
    const s = Overlays.styleFor({ type: 'text', text: 'Hi', position: 'bottom-left', size: 48, rotation: 0, opacity: 100 });
    assert.equal(s.bottom, Overlays.BOTTOM_ANCHOR_CLEARANCE);
    assert.equal(s.left, '12px');
});
