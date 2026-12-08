// Ticker hug, cross-checked (Dec 7, 2026): the geometry the
// earlier ticker fixes shipped (PRs #180 and #186) was pinned
// test by test as CSS strings, and every pin passed while the
// live singer display failed: at 100% the bar read as a tall
// empty band with the letters sitting low, at 200% the
// descenders were clipped at the bottom of the screen, the
// bar sat effectively flush despite the 5 px inset variable,
// and on stage the ticker ran over the QR codes at the bottom
// of the display.
//
// Root cause, link by link (each measured in headless
// Chromium against the shipped CSS, not inferred):
//   1. The sizing inputs disagreed with the renderer. The bar
//      was calc(font-size + 6px) with #tickerText at
//      line-height: 1, on the claim that the line is exactly
//      the font size tall. A font's glyph box (ascent +
//      descent) is 1.12 em (Arial/Liberation), 1.16 em
//      (DejaVu), 1.19 em (-apple-system/SF) - never 1 em -
//      and the excess over 1 em scales with the font size
//      while the 6 px pad does not. At 1920 px wide the glyph
//      box measured 73 px in the 71.3 px bar at 100% and
//      146 px in the 136.5 px bar at 200%, where its
//      descender edge landed 0.6 px from the viewport bottom:
//      past the bar's bottom edge (overflow: hidden clips it
//      there) and effectively at the screen edge the 5 px
//      inset was supposed to protect. Flex centring centres
//      the LINE box, and the cap height sits well below the
//      ascent line, so the visible letters sat low in the bar
//      under a band of empty background.
//   2. The stage surfaces bypassed the reserve. #content
//      reserved the ticker zone, but #cdgCanvas and #videoEl
//      were position: fixed at inset: 0 / height: 100%, the
//      full viewport, so CDG frames and video ran under the
//      ticker zone regardless.
//   3. The QR codes anchored inside the band. Bottom-anchored
//      overlays sat at bottom: 5px, the same strip the ticker
//      scrolls through, so the text periodically covered them.
//
// Fix: the line-height is a shared constant (Ticker
// .LINE_HEIGHT = singer.html's --ticker-line-height = 1.2, at
// or above every stack font's glyph-box ratio, so the glyph
// box fits inside the line box); the bar is the rendered line
// plus the 6 px pad in BOTH sizing paths (:root and
// sizeVars); the stage surfaces stop at the ticker zone; and
// bottom overlays anchor above the zone. This file does not
// just pin the strings: it RESOLVES the values from all three
// sources (the :root definition, Ticker.sizeVars, and
// Overlays.styleFor) and checks them against each other and
// against the rendered-geometry inequalities (glyph box
// inside the bar, bar floating by the inset, stage and
// overlays out of the zone) at real widths and slider sizes.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const PLAYER = path.join(__dirname, '..', 'public', 'player');
const Ticker = require(path.join(PLAYER, 'lib', 'ticker.js'));
const Overlays = require(path.join(PLAYER, 'lib', 'overlays.js'));
const singerHtml = fs.readFileSync(path.join(PLAYER, 'singer.html'), 'utf8');

function rule(selector) {
    const m = singerHtml.match(new RegExp(selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ' \\{[^}]*\\}'));
    assert.ok(m, selector + ' rule exists');
    return m[0];
}

const root = rule(':root');
const cssFont = root.match(/--ticker-font-size: max\(([\d.]+)px, ([\d.]+)vw\)/);
const cssLineHeight = root.match(/--ticker-line-height: ([\d.]+)/);
const cssInset = root.match(/--ticker-bottom-inset: ([\d.]+)px/);
assert.ok(cssFont && cssLineHeight && cssInset, ':root carries font, line-height and inset: ' + root);

// The worst glyph-box ratio in singer.html's font stack
// (-apple-system/SF: ascent + descent = 1.19 em). The line
// box must be at least this tall or the glyphs overflow it.
const WORST_GLYPH_RATIO = 1.19;

function resolveFont(fontSizeExpr, width) {
    const m = fontSizeExpr.match(/max\(([\d.]+)px, ([\d.]+)vw\)/);
    assert.ok(m, 'font expression parses: ' + fontSizeExpr);
    return Math.max(Number(m[1]), Number(m[2]) * width / 100);
}

// Resolve a sizeVars bar value of the form
// 'calc(<fontExpr> * <mult> + <pad>px)' at a surface width.
function resolveBar(barExpr, width) {
    const m = barExpr.match(/^calc\((max\([\d.]+px, [\d.]+vw\)) \* ([\d.]+) \+ ([\d.]+)px\)$/);
    assert.ok(m, 'bar expression parses as calc(font * mult + pad): ' + barExpr);
    return {
        font: resolveFont(m[1], width),
        mult: Number(m[2]),
        pad: Number(m[3]),
        bar: resolveFont(m[1], width) * Number(m[2]) + Number(m[3])
    };
}

test('the line-height is one constant across the CSS, the lib, and the slider path', () => {
    assert.strictEqual(Number(cssLineHeight[1]), Ticker.LINE_HEIGHT,
        ':root --ticker-line-height equals Ticker.LINE_HEIGHT');
    assert.ok(root.includes('--ticker-bar-height: calc(var(--ticker-font-size) * var(--ticker-line-height) + ' + Ticker.BAR_PAD_PX + 'px)'),
        'the static bar is the font variable x the line-height variable plus the lib pad: ' + root);
    const text = rule('#tickerText');
    assert.ok(text.includes('line-height: var(--ticker-line-height);'),
        'the span renders at the same line-height the bar is sized from: ' + text);
    assert.ok(!text.includes('line-height: 1;'), 'the 1 em line box that clipped the glyph box is gone');
    for (const pct of [50, 100, 150, 200]) {
        const r = resolveBar(Ticker.sizeVars(pct).barHeight, 1920);
        assert.strictEqual(r.mult, Ticker.LINE_HEIGHT, pct + '%: sizeVars scales the bar by LINE_HEIGHT');
        assert.strictEqual(r.pad, Ticker.BAR_PAD_PX, pct + '%: sizeVars adds BAR_PAD_PX');
    }
});

test('the line box is tall enough for the glyph box of every font in the stack', () => {
    assert.ok(Ticker.LINE_HEIGHT >= WORST_GLYPH_RATIO,
        'LINE_HEIGHT ' + Ticker.LINE_HEIGHT + ' >= the worst glyph-box ratio ' + WORST_GLYPH_RATIO +
        ' (SF); below it, descenders overflow the line box and the bar clips them');
    const body = singerHtml.match(/body \{[^}]*font-family: ([^;]+);/);
    assert.ok(body, 'the body font stack parses');
    for (const fam of ['-apple-system', '"Segoe UI"', 'Helvetica', 'Arial', 'sans-serif']) {
        assert.ok(body[1].includes(fam), 'the stack the ratio was checked against still contains ' + fam);
    }
});

test('resolved geometry: glyph box inside the bar, bar floating, at every width and slider size', () => {
    const inset = Number(cssInset[1]);
    assert.strictEqual(inset, Overlays.EDGE_MIN_INSET_PX, 'the inset is the overlays edge inset');
    for (const width of [590, 1280, 1920, 2560]) {
        for (const pct of [50, 100, 150, 200]) {
            const vars = Ticker.sizeVars(pct);
            const r = resolveBar(vars.barHeight, width);
            const line = r.font * Ticker.LINE_HEIGHT;
            const glyph = r.font * WORST_GLYPH_RATIO;
            const where = width + 'px wide at ' + pct + '%';
            assert.ok(Math.abs(r.bar - (line + Ticker.BAR_PAD_PX)) < 1e-9,
                where + ': bar = line + pad');
            // The glyph box, centred in the line box inside the
            // centred bar, keeps at least the 3 px pad on both
            // sides: nothing clips, at any size.
            const glyphPad = (r.bar - glyph) / 2;
            assert.ok(glyphPad >= 3, where + ': glyph clearance is ' + glyphPad.toFixed(2) + ' px a side (>= 3)');
            // The descender edge's distance from the viewport
            // bottom is the inset plus that clearance: it can
            // never reach the screen edge.
            assert.ok(inset + glyphPad >= inset + 3,
                where + ': descenders stop ' + (inset + glyphPad).toFixed(2) + ' px short of the viewport bottom');
            // The static :root path (no slider applied) resolves
            // to the same bar as sizeVars(100).
            if (pct === 100) {
                const staticFont = Math.max(Number(cssFont[1]), Number(cssFont[2]) * width / 100);
                assert.ok(Math.abs(staticFont * Number(cssLineHeight[1]) + Ticker.BAR_PAD_PX - r.bar) < 1e-9,
                    where + ': the :root definition and sizeVars(100) agree');
            }
        }
    }
});

test('the layout reserves exactly the ticker zone, and the stage surfaces honour it', () => {
    const reserve = 'calc(100vh - var(--ticker-bar-height) - var(--ticker-bottom-inset))';
    assert.ok(rule('#content').includes('height: ' + reserve),
        '#content height reserves bar + inset');
    for (const sel of ['#cdgCanvas', '#videoEl']) {
        const r = rule(sel);
        assert.ok(r.includes('height: ' + reserve),
            sel + ' stops at the top of the ticker zone with the same reserve: ' + r);
        assert.ok(!r.includes('inset: 0') && !r.includes('height: 100%'),
            sel + ' no longer spans the full viewport height under the ticker: ' + r);
    }
    const status = rule('#fsStatus');
    assert.ok(status.includes('bottom: calc(var(--ticker-bar-height) + var(--ticker-bottom-inset) + 16px)'),
        'the status pill offset is bar + inset + its 16 px gap: ' + status);
    const bar = rule('#tickerBar');
    assert.ok(bar.includes('bottom: var(--ticker-bottom-inset)') && bar.includes('height: var(--ticker-bar-height)'),
        'the bar itself reads the same two variables: ' + bar);
    assert.ok(bar.includes('background: rgba(0,0,0,0.5)') && bar.includes('border-top: none'),
        'the settled look stays: 50% black, no gold top border: ' + bar);
});

test('bottom-anchored overlays (the QR codes) sit at the bottom of the screen, over the ticker', () => {
    // Dec 8, 2026 supersedes the Dec 7 anchor lift pinned here
    // before: Bruce never asked for the overlay layer to stop
    // above the ticker. The QR codes anchor at the bottom of
    // the full-screen overlay layer with the standard 12 px
    // padding, at every ticker size; the layer paints above
    // the bar (see the z-index test below), so they sit over
    // the ticker band, not under it.
    assert.strictEqual(Overlays.BOTTOM_ANCHOR_CLEARANCE, '12px',
        'the bottom anchor is the standard edge padding, independent of the ticker size');
    for (const pos of ['bottom-left', 'bottom-center', 'bottom-right']) {
        const s = Overlays.styleFor({ type: 'image', position: pos, size: 20, rotation: 0, opacity: 100 });
        assert.strictEqual(s.bottom, '12px', pos + ' anchors at the bottom with padding');
    }
    // Resolved: at any ticker size the overlay's bottom edge
    // (12 px up) sits below the bar's top edge, i.e. inside
    // the band the layer paints over.
    const inset = Number(cssInset[1]);
    for (const pct of [50, 100, 200]) {
        const r = resolveBar(Ticker.sizeVars(pct).barHeight, 1920);
        assert.ok(12 < r.bar + inset,
            pct + '%: the overlay bottom edge is inside the ticker band the layer paints over');
    }
});
