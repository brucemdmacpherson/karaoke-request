// Tests for the change-file dialog styling pass (Bruce,
// Dec 5 2026): Bruce installed v3.9.60 and compared the two
// change-file dialogs side by side. PR #111 had matched the
// dashboard picker's structure and search results (identical
// rows in identical order), but the PLAYER's dialog still did
// not LOOK like the dashboard's: it rendered essentially
// unstyled (plain text table, no row dividers, no hover
// highlight, Key/Time headers colliding, oversized plain
// title, white background instead of the player's dark
// theme), and the mouse cursor stayed the text cursor over
// result rows instead of the click pointer.
//
// Root cause, found by reading the stylesheet: the
// #editSingerDialog input rule in public/player/index.html
// never closed (a missing "}"), so the browser swallowed
// every rule after it in the inline <style> block as one
// long bad declaration, including all the change-file
// dialog rules PRs #105/#111 wrote, the Corrupted badge,
// the Add to Karaoke Track DB dialogs and the overlays
// editor tail. The text pins in the older test files passed
// because the rules were present as text; they were just
// dead. These tests therefore pin LIVENESS, not presence:
// a brace tracker over the stylesheet proves each rule
// opens at depth 0, where a browser will apply it.
//
// The same pass gives both dialogs Bruce's layout ask: the
// footer actions stuck to the bottom of the dialog with
// the results list scrolling in the middle (fixed head:
// title, subtitle, search; scrolling results; stuck foot:
// status, actions, hint), in the player's dialog and in
// the admin dashboard's track picker alike.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const INDEX_HTML = fs.readFileSync(path.join(ROOT, 'public', 'player', 'index.html'), 'utf8');
const ADMIN_HTML = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');

function playerStyleBlock() {
    const m = INDEX_HTML.match(/<style>([\s\S]*?)<\/style>/);
    assert.ok(m, 'the player page has its inline style block');
    return m[1];
}

// The selectors of the rules that open at brace depth 0 in
// the stylesheet, with comments stripped: the rules a
// browser actually applies. A rule that opens while an
// earlier block is still open is swallowed by the
// browser's error recovery and never applies.
function liveSelectors(css) {
    const noComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
    const live = [];
    let depth = 0;
    let pending = '';
    for (const ch of noComments) {
        if (ch === '{') {
            if (depth === 0) live.push(pending.replace(/\s+/g, ' ').trim());
            depth++;
            pending = '';
        } else if (ch === '}') {
            depth--;
            pending = '';
        } else if (depth === 0) {
            pending += ch;
        }
    }
    assert.strictEqual(depth, 0, 'the stylesheet balances: every rule closes');
    return live;
}

// The declaration block of one exact selector, from the
// raw page (comments included), for property pins.
function ruleBlock(css, selector) {
    const at = css.indexOf(selector + ' {');
    assert.ok(at >= 0, 'rule present: ' + selector);
    const open = css.indexOf('{', at);
    const close = css.indexOf('}', open);
    return css.slice(open + 1, close);
}

test('the player stylesheet balances, so no rule is swallowed', () => {
    liveSelectors(playerStyleBlock());
});

test('the rules the missing brace killed are live rules again', () => {
    const live = liveSelectors(playerStyleBlock());
    const mustBeLive = [
        '#changeFileDialog',
        '#changeFileDialog main',
        '.change-file-row',
        '.change-file-row:hover',
        '.change-file-table',
        '.corrupt-badge',
        '#addTracksDialog, #addAudioDialog',
        '#overlaysDialog #editorStatus'
    ];
    for (const sel of mustBeLive) {
        assert.ok(live.includes(sel), 'live rule (opens at depth 0): ' + sel);
    }
});

test('the edit-singer input rule closes before the change-file block', () => {
    const css = playerStyleBlock();
    const inputRule = ruleBlock(css, '#editSingerDialog input');
    assert.ok(inputRule.includes('margin-top: 4px;'), 'the input rule keeps its declarations');
    assert.ok(!inputRule.includes('#changeFileDialog'), 'the change-file dialog is not inside the input rule');
});

test('result rows promise the pointer and a hover wash', () => {
    const css = playerStyleBlock();
    assert.ok(ruleBlock(css, '.change-file-row').includes('cursor: pointer;'),
        'rows show the click pointer, not the text cursor');
    assert.ok(/background:\s*#[0-9a-f]{6};/.test(ruleBlock(css, '.change-file-row:hover')),
        'rows highlight on hover, like the dashboard rows do');
    assert.ok(liveSelectors(css).includes('.change-file-row'),
        'the pointer rule is a live rule, not swallowed text');
});

test('the player dialog is a fixed head, a scrolling middle and a stuck foot', () => {
    const at = INDEX_HTML.indexOf('id="changeFileDialog"');
    const dialog = INDEX_HTML.slice(at, at + 2200);
    const regions = ['change-file-head', 'change-file-scroll', 'change-file-foot'];
    let last = -1;
    for (const region of regions) {
        const i = dialog.indexOf('class="' + region + '"');
        assert.ok(i > last, 'region present, in order: ' + region);
        last = i;
    }
    const head = dialog.slice(dialog.indexOf('change-file-head'), dialog.indexOf('change-file-scroll'));
    for (const id of ['changeFileTitle', 'changeFileSub', 'changeFileSearch']) {
        assert.ok(head.includes('id="' + id + '"'), 'the head holds ' + id);
    }
    const foot = dialog.slice(dialog.indexOf('change-file-foot'));
    for (const marker of ['changeFileStatus', 'changeFileCloseBtn', 'change-file-hint']) {
        assert.ok(foot.includes(marker), 'the foot holds ' + marker);
    }
    const css = playerStyleBlock();
    const main = ruleBlock(css, '#changeFileDialog main');
    assert.ok(main.includes('display: flex;') && main.includes('flex-direction: column;'),
        'the card stacks its three regions');
    assert.ok(ruleBlock(css, '.change-file-head').includes('flex: none;'), 'the head does not scroll away');
    const scroll = ruleBlock(css, '.change-file-scroll');
    assert.ok(scroll.includes('overflow-y: auto;'), 'the results region scrolls vertically');
    assert.ok(scroll.includes('flex: 1 1 auto;'), 'the results region takes the middle space');
    assert.ok(ruleBlock(css, '.change-file-foot').includes('flex: none;'),
        'the foot is stuck to the bottom, always visible');
});

test('the player table keeps the five columns apart, headers stuck while scrolling', () => {
    const css = playerStyleBlock();
    for (let n = 1; n <= 5; n++) {
        assert.ok(css.includes('.change-file-table th:nth-child(' + n + ')'),
            'column ' + n + ' has an explicit width');
    }
    const keyCol = ruleBlock(css, '.change-file-table th:nth-child(4), .change-file-table td:nth-child(4)');
    const timeCol = ruleBlock(css, '.change-file-table th:nth-child(5), .change-file-table td:nth-child(5)');
    assert.ok(keyCol.includes('white-space: nowrap;'), 'the Key column never wraps into Time');
    assert.ok(timeCol.includes('white-space: nowrap;'), 'the Time column never wraps');
    assert.ok(ruleBlock(css, '.change-file-table th').includes('position: sticky;'),
        'the column headers stick to the top of the scrolling results');
});

test('the dashboard picker card is a fixed head, a scrolling middle and a stuck foot', () => {
    const at = ADMIN_HTML.indexOf('id="trackPickerModal"');
    assert.ok(at >= 0, 'the dashboard track picker modal exists');
    const modal = ADMIN_HTML.slice(at, at + 3600);
    assert.ok(modal.includes('max-h-[90vh] flex flex-col overflow-hidden'),
        'the card is a capped flex column');
    assert.ok(modal.includes('class="px-6 pt-6 shrink-0"'), 'the head is fixed at the top');
    assert.ok(modal.includes('class="px-6 flex-1 min-h-0 overflow-y-auto overflow-x-auto"'),
        'the results region scrolls in the middle');
    assert.ok(modal.includes('class="px-6 pb-6 shrink-0"'), 'the foot is stuck to the bottom');
    // Search sits in the head, the list in the scrolling
    // middle, and the status and actions in the foot.
    const positions = ['id="trackPickerSearch"', 'id="trackPickerList"', 'id="trackPickerStatus"', 'id="trackPickerDismissBtn"']
        .map(marker => modal.indexOf(marker));
    assert.ok(positions.every(i => i >= 0), 'all picker sections present');
    assert.ok(positions[0] < positions[1] && positions[1] < positions[2] && positions[2] < positions[3],
        'head, results, status and actions stack in that order');
    assert.ok(modal.indexOf('id="trackPickerList"') > modal.indexOf('overflow-y-auto'),
        'the results list lives inside the scrolling region');
    assert.ok(modal.indexOf('id="trackPickerDismissBtn"') > modal.indexOf('class="px-6 pb-6 shrink-0"'),
        'the footer actions live inside the stuck foot');
    assert.ok(modal.includes('sticky top-0'), 'the column headers stick while the list scrolls');
});
