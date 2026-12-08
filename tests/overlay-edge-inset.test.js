// Tests for the graphic-overlay minimum edge inset (Bruce
// live on v3.9.58, Dec 5 2026): the overlay graphic on the
// singer display touched the screen edges. The fix applies
// a 5 px MINIMUM inset from the display edges in the render
// path (lib/overlays.js styleFor, the one function the
// singer display and the player preview mirror both use):
// every edge offset styleFor emits is floored at
// EDGE_MIN_INSET_PX. Stored positions are untouched;
// top/left/right already sit at 12 px, above the floor.
// Dec 7, 2026 lifted bottom anchors clear of the ticker
// zone (bar height + bottom inset + the 5 px floor), but
// Dec 8, 2026 Bruce corrected the record: he never asked
// for the overlay layer to stop above the ticker. Bottom
// anchors are the standard 12 px edge padding again
// (Overlays.BOTTOM_ANCHOR_CLEARANCE), so the QR codes sit
// at the bottom of the full-screen layer, over the ticker.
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

test('bottom-anchored overlays sit at the bottom of the screen, over the ticker, with padding below', () => {
    // Dec 8, 2026 supersedes the Dec 7 placement (bar height +
    // bottom inset + 5 px, above the ticker zone): Bruce never
    // asked for the overlay layer to stop above the ticker.
    // Bottom anchors are the standard 12 px edge padding, so
    // the QR codes sit at the bottom of the full-screen layer,
    // over the ticker band.
    assert.equal(Overlays.BOTTOM_ANCHOR_CLEARANCE, '12px',
        'the bottom anchor is the standard edge padding, not a ticker-zone clearance');
    for (const pos of ['bottom-left', 'bottom-center', 'bottom-right']) {
        assert.equal(styleFor(pos).bottom, '12px', pos + ' bottom padding');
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
    assert.equal(c.bottom, Overlays.BOTTOM_ANCHOR_CLEARANCE, 'center anchors through the bottom branch, so the bottom padding applies there too');
});

test('text overlays get the same floor', () => {
    const s = Overlays.styleFor({ type: 'text', text: 'Hi', position: 'bottom-left', size: 48, rotation: 0, opacity: 100 });
    assert.equal(s.bottom, Overlays.BOTTOM_ANCHOR_CLEARANCE);
    assert.equal(s.left, '12px');
});
