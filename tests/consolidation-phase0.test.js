// Phase 0 of the Dec 14, 2026 consolidation (quick wins, code
// only): one shared escapeHTML for the four karaoke pages, one
// QR print builder for dashboard + setup, the dashboard loading
// lib/keyname.js instead of copied tables, one Creator api()
// for its three pages, one Creator progress-bar helper, the
// Title Card page consuming pkgbuild's rasterizer/sampler, and
// lib/editor.js taking roundCentis from lib/creator.js. These
// tests pin the shared implementations' behaviour and, by
// source, that the copies are gone.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('shared escapeHTML: the dashboard semantics, null-safe', () => {
    const { escapeHTML } = require(path.join(ROOT, 'public', 'player', 'lib', 'escapehtml.js'));
    assert.equal(escapeHTML('<a href="x">&\''), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;');
    assert.equal(escapeHTML('plain'), 'plain');
    assert.equal(escapeHTML(null), 'null', 'String() coercion: never throws (the singer/queue copies did)');
    assert.equal(escapeHTML(42), '42');
});

test('the four karaoke pages load the shared escapeHTML and keep no copy', () => {
    for (const page of ['public/admin.html', 'public/venueid.html', 'public/queue.html', 'public/setup.html']) {
        const src = read(page);
        assert.ok(src.includes('/player/lib/escapehtml.js'), page + ' loads the shared lib');
        assert.ok(!src.includes('function escapeHTML('), page + ' has no local escapeHTML copy');
        assert.ok(!src.includes('function escapeHtml('), page + ' has no local escapeHtml copy');
    }
});

test('shared QR print page: byte-identical to the template both pages used to copy', () => {
    const QrPrint = require(path.join(ROOT, 'public', 'player', 'lib', 'qrprint.js'));
    const { escapeHTML } = require(path.join(ROOT, 'public', 'player', 'lib', 'escapehtml.js'));
    const html = QrPrint.printPageHtml(
        { name: 'Village <Idiot>', code: 'H45Q', siteRoot: 'https://example.test', dataUrl: 'data:image/png;base64,AA' },
        escapeHTML);
    assert.equal(html,
        '<!DOCTYPE html><html><head><title>Village &lt;Idiot&gt; - Karaoke QR</title>' +
        '<style>body{font-family:sans-serif;text-align:center;padding:40px}h1{font-size:28px;margin-bottom:4px}.code{font-size:56px;font-weight:bold;letter-spacing:10px;margin:20px 0}p{color:#555}</style></head><body>' +
        '<h1>Village &lt;Idiot&gt;</h1><p>Scan to request songs</p>' +
        '<img src="data:image/png;base64,AA" style="width:280px;height:280px">' +
        '<div class="code">H45Q</div>' +
        '<p>Or enter the code at https://example.test</p>' +
        '<script>window.onload=function(){window.print()}</script></body></html>');
    const noImg = QrPrint.printPageHtml({ name: 'V', code: '', siteRoot: 'http://x', dataUrl: '' }, escapeHTML);
    assert.ok(!noImg.includes('<img'), 'no data URL, no img tag (as before)');
    assert.equal(QrPrint.BORDER_PX, 5, 'the baked-in quiet-zone border is unchanged');
});

test('dashboard + setup use the shared QR builder and keep no copy', () => {
    for (const page of ['public/admin.html', 'public/setup.html']) {
        const src = read(page);
        assert.ok(src.includes('/player/lib/qrprint.js'), page + ' loads the shared lib');
        assert.ok(src.includes('KaraokeQrPrint.borderedQrCanvas'), page + ' renders through the shared builder');
        assert.ok(src.includes('KaraokeQrPrint.printQr'), page + ' prints through the shared builder');
        assert.ok(!src.includes('function borderedQrCanvas'), page + ' has no borderedQrCanvas copy');
        assert.ok(!src.includes('QR_BORDER_PX'), page + ' has no border constant copy');
    }
});

test('dashboard loads lib/keyname.js; the copied key tables are gone', () => {
    const src = read('public/admin.html');
    assert.ok(src.includes('/player/lib/keyname.js'), 'admin loads the shared key-name lib');
    assert.ok(!src.includes('PICKER_KEY_NAMES'), 'the copied major table is gone');
    assert.ok(!src.includes('PICKER_KEY_MINOR_NAMES'), 'the copied minor table is gone');
    assert.ok(src.includes('window.KaraokeKeyName.keyName(value, mode)'), 'pickerKeyName delegates to the lib');
    assert.ok(src.includes('window.KaraokeKeyName.keyList()'), 'pickerKeyList delegates to the lib');
});

test('Creator: one api() for the three pages, served by a new route', () => {
    for (const page of ['creator-service/public/app.js', 'creator-service/public/editor.js', 'creator-service/public/titlecard.js']) {
        assert.ok(!read(page).includes('async function api('), page + ' has no api() copy');
    }
    const apiSrc = read('creator-service/public/api.js');
    assert.ok(apiSrc.includes('body === undefined'), 'the shared api() keys the body off undefined, not truthiness');
    const server = read('creator-service/server.js');
    assert.ok(server.includes("p === '/api.js'"), 'the Creator server serves /api.js');
    for (const html of ['creator-service/public/index.html', 'creator-service/public/editor.html', 'creator-service/public/titlecard.html']) {
        assert.ok(read(html).includes('<script src="api.js"></script>'), html + ' loads api.js');
    }
});

test('Creator: one progress-bar helper renders both bars on the landing page', () => {
    const src = read('creator-service/public/app.js');
    assert.ok(src.includes('function renderProgress('), 'the shared helper exists');
    assert.ok(src.includes("renderProgress('job'"), 'the shared stage bar renders through it');
    assert.ok(src.includes("renderProgress('m2'"), 'the Mode 2 Step 5 bar renders through it');
    assert.ok(!src.includes("$('jobProgressFill')"), 'no hand-rolled job bar left');
    assert.ok(!src.includes("$('m2ProgressFill')"), 'no hand-rolled m2 bar left');
});

test('Creator: the Title Card page consumes pkgbuild\'s rasterizer and sampler', () => {
    const src = read('creator-service/public/titlecard.js');
    assert.ok(!src.includes('function rasterizeWordCanvas'), 'the rasterizer copy is gone');
    assert.ok(!src.includes('rasterCache'), 'the rasterizer cache copy is gone');
    assert.ok(src.includes('window.PkgBuild.rasterizeWordCanvas'), 'the rasterizer is pkgbuild\'s');
    assert.ok(src.includes('window.PkgBuild.sampleLogoImage(logoImage, card)'), 'logo sampling is pkgbuild\'s');
    assert.ok(read('creator-service/public/titlecard.html').includes('<script src="pkgbuild.js"></script>'),
        'the title card page loads pkgbuild.js');
});

test('Creator: lib/editor.js takes roundCentis from lib/creator.js', () => {
    const src = read('creator-service/lib/editor.js');
    assert.ok(!src.includes('function roundCentis'), 'the roundCentis copy is gone');
    assert.ok(src.includes("require('./creator.js')"), 'the module takes Creator as its dependency');
    const Editor = require(path.join(ROOT, 'creator-service', 'lib', 'editor.js'));
    const Creator = require(path.join(ROOT, 'creator-service', 'lib', 'creator.js'));
    assert.equal(typeof Editor.normalizeSession, 'function', 'the module still loads and works');
    assert.equal(Creator.roundCentis(1.0051), 1.01, 'the surviving roundCentis is creator.js\'s');
    const session = Editor.normalizeSession({ lines: [{ text: 'HI', words: [{ text: 'HI', start: 1.23456, end: 2.34567 }] }] });
    assert.equal(session.lines[0].words[0].start, Creator.roundCentis(1.23456), 'editor output is rounded by the shared helper');
});
