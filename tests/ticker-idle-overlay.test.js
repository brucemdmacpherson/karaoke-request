// Ticker order, idle lines, and overlay stacking (v3.9.54,
// Bruce live on v3.9.52):
//
// 1. The ticker dropped the head of the queue: with Will first
//    and DJ Bruce second and nothing playing, it read "1) DJ
//    Bruce". Cause: nextSingers() started after the queue's
//    nowPlaying pointer, and queue.add() points nowPlaying at
//    the first item the moment it is added, before anything
//    plays. The list must start after the singer whose song has
//    actually STARTED (state.current); a singer leaves the list
//    when their song starts, not before.
// 2. The idle screen still showed "Next up: ..." and the
//    queued-songs strip under the preview: several paths that
//    set "Nothing playing" never cleared those lines. While
//    idle (or on filler), queued singers appear ONLY in the
//    ticker; tick() now enforces the clearing every frame and
//    finishLoad no longer fills the lines for a filler track.
//    v3.9.56: Bruce then removed the two lines entirely (the
//    queue panel sits right beside the preview), so the last
//    test below now pins their absence instead of the clearing.
// 3. A bottom-anchored graphic overlay floated 60px above the
//    bottom of the singer display so it would clear the ticker.
//    Bruce wanted it at the very bottom, ON TOP OF the ticker:
//    styleFor anchored bottom positions at 0px and the
//    overlay layer paints above the ticker bar. Dec 5, 2026
//    supersedes the flush edge: overlays now keep a 5px
//    minimum inset from every screen edge (Bruce: the graphic
//    touched the sides), so bottom anchors sat at 5px. Dec 7,
//    2026 lifted them clear of the ticker zone, but Dec 8,
//    2026 Bruce corrected that: he never asked for the
//    overlay layer to stop above the ticker, so bottom
//    anchors are the standard 12px padding at the bottom of
//    the screen, over the ticker; see
//    tests/overlay-edge-inset.test.js and
//    tests/ticker-hug.test.js.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PLAYER = path.join(__dirname, '..', 'public', 'player');
const APP_JS = fs.readFileSync(path.join(PLAYER, 'app.js'), 'utf8');
const Overlays = require(path.join(PLAYER, 'lib', 'overlays.js'));

function makeNextSingers(current) {
    const m = APP_JS.match(/function nextSingers\(count\) \{[\s\S]*?\n\}/);
    assert.ok(m, 'expected to find nextSingers in app.js');
    const will = { queueId: 'q1', singer: 'Will', artist: 'Lightfoot, Gordon', title: 'Sundown', paused: false };
    const bruce = { queueId: 'q2', singer: 'DJ Bruce', artist: 'Four Seasons', title: 'December 1963', paused: false };
    const sandbox = {
        console,
        state: {
            current,
            queue: { state: { queue: [will, bruce], nowPlaying: 'q1', currentRotation: 1 } }
        }
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(m[0] + '\nthis.__next = nextSingers;', sandbox);
    return (count) => Array.from(
        vm.runInContext('__next(' + (count || 10) + ')', sandbox),
        q => q.singer);
}

test('nothing playing: the ticker list starts at the head of the queue', () => {
    const next = makeNextSingers(null);
    assert.deepStrictEqual(next(), ['Will', 'DJ Bruce'],
        'Will stays 1) until his song actually starts');
});

test('filler on stage: the ticker list still starts at the head of the queue', () => {
    const next = makeNextSingers({ item: { queueId: 'filler-1' }, kind: 'audio' });
    assert.deepStrictEqual(next(), ['Will', 'DJ Bruce']);
});

test('a singer leaves the ticker list when their song starts, not before', () => {
    const next = makeNextSingers({ item: { queueId: 'q1' }, kind: 'cdg' });
    assert.deepStrictEqual(next(), ['DJ Bruce'],
        'once Will is on stage, DJ Bruce is next');
});

test('bottom-anchored overlays sit at the bottom of the screen, over the ticker band', () => {
    // Dec 8, 2026 supersedes the Dec 7 placement pinned here
    // before (clearing the bar plus its inset plus the 5px
    // edge inset): Bruce never asked for the overlay layer
    // to stop above the ticker. Bottom anchors are the
    // shared bottom padding at the screen's bottom edge.
    for (const position of ['bottom-left', 'bottom-center', 'bottom-right']) {
        const s = Overlays.styleFor({ type: 'image', position, size: 20, rotation: 0, opacity: 100 });
        assert.strictEqual(s.bottom, Overlays.BOTTOM_ANCHOR_CLEARANCE,
            position + ' uses the shared bottom padding, got ' + s.bottom);
        assert.strictEqual(s.bottom, '12px', position + ' sits at the bottom with 12px padding');
    }
    const top = Overlays.styleFor({ type: 'image', position: 'top-right', size: 20, rotation: 0, opacity: 100 });
    assert.strictEqual(top.top, '12px', 'top anchors are unchanged');
});

test('the overlay layer paints above the ticker, and the ticker keeps its v3.9.52 geometry', () => {
    const html = fs.readFileSync(path.join(PLAYER, 'singer.html'), 'utf8');
    const layer = html.match(/#overlayLayer \{[^}]*z-index: (\d+)/);
    const ticker = html.match(/#tickerBar \{[^}]*z-index: (\d+)/);
    assert.ok(layer && ticker, 'both layers declare a z-index');
    assert.ok(Number(layer[1]) > Number(ticker[1]),
        'overlay layer (' + layer[1] + ') must paint above the ticker bar (' + ticker[1] + ')');
    const tickerRule = html.match(/#tickerBar \{[^}]*\}/)[0];
    assert.ok(tickerRule.includes('left: 10px') && tickerRule.includes('right: 10px'),
        'the ticker keeps its 10px side insets');
    assert.ok(tickerRule.includes('bottom: var(--ticker-bottom-inset)') && tickerRule.includes('margin-top: 0'),
        'the ticker keeps its bottom inset (Dec 7, 2026: the overlays\u2019 5px edge inset, superseding flush bottom: 0) and zero top margin');
});

test('no Next up lines under the preview at all (v3.9.56: removed, the queue panel is beside it)', () => {
    const html = fs.readFileSync(path.join(PLAYER, 'index.html'), 'utf8');
    assert.ok(!html.includes('id="nextLine"'), 'the Next up element is gone from the player page');
    assert.ok(!html.includes('id="nextSingersLine"'), 'the queued-songs strip element is gone from the player page');
    assert.ok(!APP_JS.includes('nextLine'), 'app.js never touches a Next up line');
    assert.ok(!APP_JS.includes('nextSingersLine'), 'app.js never touches the queued-songs strip');
    assert.ok(html.includes('id="nowLine"'), 'the current-singer line stays');
    const finish = APP_JS.match(/function finishLoad\(current, autoplay\) \{[\s\S]*?\n\}/);
    assert.ok(finish, 'expected to find finishLoad in app.js');
    assert.ok(finish[0].includes("(current.album ? ' (' + current.album + ')' : '')"),
        'finishLoad still builds the current-singer line with the album');
    assert.ok(APP_JS.includes('function nextSingers(count)'),
        'the next-singers list behind the singer display ticker is untouched');
});
