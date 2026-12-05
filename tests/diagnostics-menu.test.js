// Diagnostics menu (Bruce, Dec 5, 2026): the player's three
// diagnostic tools - the CDG Tester, the Spotify Tester, and
// the Log (the Load Diagnostics page) - used to sit as three
// separate links in the player header. They now nest under one
// "Diagnostics" menu button in the same header; each entry
// still opens its page in a new tab exactly as before, one
// extra click away. These are static checks on the markup, the
// stylesheet, and the toggle wiring, in the style of the other
// source-pin suites.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const PLAYER = path.join(__dirname, '..', 'public', 'player');
const INDEX_HTML = fs.readFileSync(path.join(PLAYER, 'index.html'), 'utf8');
const APP_JS = fs.readFileSync(path.join(PLAYER, 'app.js'), 'utf8');
const STYLE_CSS = fs.readFileSync(path.join(PLAYER, 'style.css'), 'utf8');

const HEADER = INDEX_HTML.slice(INDEX_HTML.indexOf('<header>'), INDEX_HTML.indexOf('</header>'));
const MENU_START = HEADER.indexOf('class="diag-menu"');
const MENU = MENU_START === -1 ? '' : HEADER.slice(MENU_START);

test('the header has one Diagnostics menu button', () => {
    assert.ok(HEADER.includes('id="diagnosticsBtn"'), 'the Diagnostics button is in the header');
    assert.ok(/id="diagnosticsBtn"[^>]*>Diagnostics/.test(HEADER), 'the button is labelled Diagnostics');
    assert.ok(HEADER.includes('id="diagnosticsMenu"'), 'the menu list is in the header');
});

test('the menu nests exactly the three diagnostic tools, in the old order', () => {
    assert.ok(MENU, 'the menu container exists');
    const hrefs = [...MENU.matchAll(/<a href="([^"]+)"/g)].map(m => m[1]);
    assert.deepStrictEqual(hrefs, ['cdg-tester.html', 'spotify-tester.html', 'load-diagnostics.html'],
        'CDG Tester, Spotify Tester, and the Log (Load Diagnostics), in that order');
    for (const label of ['CDG Tester', 'Spotify Tester', 'Load Diagnostics']) {
        assert.ok(MENU.includes('>' + label + '</a>'), 'the menu entry is labelled ' + label);
    }
    const targets = [...MENU.matchAll(/<a [^>]*target="([^"]+)"/g)].map(m => m[1]);
    assert.deepStrictEqual(targets, ['_blank', '_blank', '_blank'],
        'each entry still opens in its own tab, as the standalone links did');
});

test('the old standalone header links are gone', () => {
    for (const href of ['cdg-tester.html', 'spotify-tester.html', 'load-diagnostics.html']) {
        const occurrences = INDEX_HTML.split('href="' + href + '"').length - 1;
        assert.strictEqual(occurrences, 1, href + ' is linked exactly once (inside the menu)');
    }
    const beforeMenu = MENU_START === -1 ? HEADER : HEADER.slice(0, MENU_START);
    assert.ok(!beforeMenu.includes('-tester.html') && !beforeMenu.includes('load-diagnostics.html'),
        'no diagnostic link sits outside the menu in the header');
});

test('the menu is styled as a dropdown in the player stylesheet', () => {
    assert.ok(STYLE_CSS.includes('.diag-menu {'), 'the menu wrapper is positioned');
    assert.ok(STYLE_CSS.includes('.diag-menu-list {'), 'the dropdown list is styled');
    assert.ok(STYLE_CSS.includes('.diag-menu-list[hidden] { display: none; }'),
        'the hidden state wins over the flex layout');
});

test('app.js wires the menu toggle (open, pick, outside click, Escape)', () => {
    assert.ok(APP_JS.includes("const diagBtn = $('diagnosticsBtn');"), 'the wiring finds the button');
    assert.ok(APP_JS.includes("const diagMenu = $('diagnosticsMenu');"), 'the wiring finds the menu');
    assert.ok(APP_JS.includes("diagMenu.hidden = !open;"), 'the button toggles the menu');
    assert.ok(APP_JS.includes("diagBtn.setAttribute('aria-expanded'"), 'aria-expanded follows the toggle');
    assert.ok(APP_JS.includes("diagMenu.addEventListener('click', closeDiagMenu);"),
        'picking an entry closes the menu');
    assert.ok(APP_JS.includes("e.key === 'Escape'"), 'Escape closes the menu');
});
