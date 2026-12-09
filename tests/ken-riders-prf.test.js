// PR F small riders (Ken's v3.9.67 review, approved by Bruce
// Dec 6, 2026):
//  (1) ticker repeat recalculation when size / viewport changes
//  (2) Spotify SDK self-heal harness keeps mocked timers referenced
//  (3) .gitignore / .dockerignore runtime exclusions
//  (4)+(5) were the Creator studio riders; the Creator left
//      the dashboard for its standalone service (Dec 9, 2026)
//      and those tests went with it.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startServer } = require('./helpers/server.js');

const ROOT = path.join(__dirname, '..');
const PLAYER = path.join(ROOT, 'public', 'player');
const Ticker = require(path.join(PLAYER, 'lib', 'ticker.js'));
const singerJs = fs.readFileSync(path.join(PLAYER, 'singer.js'), 'utf8');
const admin = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
const serverJs = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// --- (1) ticker repeat math -----------------------------------
test('ticker copiesForWidth: even copies spanning at least twice the bar', () => {
    assert.strictEqual(Ticker.copiesForWidth(2666, 1580), 2, 'wide unit at 200%: 2 copies already span 2x the bar');
    assert.strictEqual(Ticker.copiesForWidth(666.5, 1580), 6, 'same text at 50% (quarter width) needs 6 copies, not the stale 2');
    assert.strictEqual(Ticker.copiesForWidth(100, 1580), 12, 'tiny unit caps at COPIES_MAX');
    assert.strictEqual(Ticker.COPIES_MAX, 12);
    assert.strictEqual(Ticker.copiesForWidth(0, 1580), 2, 'unmeasured unit falls back to 2');
    assert.strictEqual(Ticker.copiesForWidth(500, 0), 2, 'unmeasured bar falls back to 2');
    for (const [u, b] of [[300, 1000], [450, 800], [1200, 1580], [700, 1920]]) {
        const c = Ticker.copiesForWidth(u, b);
        assert.strictEqual(c % 2, 0, 'copies stay even so the -50% loop is seamless');
        assert.ok(c * u >= b * 2 || c === 12, 'strip spans twice the bar (or is capped)');
    }
});

test('ticker: singer.js recalculates repeats on size/viewport change, preserving position', () => {
    assert.ok(singerJs.includes('function invalidateTickerLayout()'), 'layout invalidation helper exists');
    assert.ok(singerJs.includes('sizeKey !== lastTickerSizeKey'), 'a ticker SIZE change invalidates the built strip');
    assert.ok(singerJs.includes('window.Ticker.copiesForWidth'), 'repeat count uses the shared math');
    assert.ok(singerJs.includes("window.addEventListener('resize'"), 'viewport resize re-runs updateTicker');
    assert.ok(singerJs.includes('w !== lastTickerBarWidth'), 'resize invalidates only when the bar width actually moved');
    assert.ok(singerJs.includes('animationDelay'), 'animation position is preserved on a layout-only rebuild');
    assert.ok(singerJs.includes('if (unit === lastTickerUnit) return;'),
        'unchanged text with no layout change still skips the rebuild (no scroll snap on broadcasts)');
});

// --- (2) spotify harness timers --------------------------------
test('spotify self-heal harness: mocked timers stay referenced', () => {
    const src = fs.readFileSync(path.join(__dirname, 'spotify-sdk-self-heal.test.js'), 'utf8');
    const harness = src.slice(src.indexOf('function accelerateTimers'), src.indexOf('function stubDom'));
    assert.ok(!harness.includes('.unref()'), 'accelerateTimers must not unref the mocked watchdog timers');
    assert.ok(harness.includes('return realSetTimeout(fn, d, ...args);'), 'the referenced real timer handle is returned');
});

// --- (3) runtime exclusions -------------------------------------
test('runtime exclusions: players/ and update-check.json in .gitignore and .dockerignore', () => {
    const gi = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
    assert.ok(/^\/players\/$/m.test(gi), '.gitignore has root-level /players/');
    assert.ok(/^\/update-check\.json$/m.test(gi), '.gitignore has root-level /update-check.json');
    const di = fs.readFileSync(path.join(ROOT, '.dockerignore'), 'utf8');
    assert.ok(/^players$/m.test(di), '.dockerignore excludes players (build context)');
    assert.ok(/^update-check\.json$/m.test(di), '.dockerignore excludes update-check.json (build context)');
});

