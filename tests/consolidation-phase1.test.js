// Phase 1 of the Dec 14, 2026 consolidation (shared front-end
// primitives): one promise-based confirm/prompt module for the
// dashboard, the player and the overlay editor (one instance
// per page); the Creator's job Delete asking through the
// Creator-side equivalent (Bruce's explicit yes, Dec 14, 2026);
// one notice/toast component with an error variant on every
// surface; and the singer/queue pages sharing one shell script
// (banners, marquee CSS, config loader, toast, comment and
// suggestion modals) instead of ~287 hand-copied lines each.
// These tests behaviour-test the shared modules against a fake
// DOM and pin, by source, that the copies are gone.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// --- A minimal fake DOM, just the surface the shared modules
// use: createElement, appendChild with reparenting, classList,
// style, textContent/value, click listeners, querySelector for
// the open-dialog check. ---
class FakeEl {
    constructor(tag) {
        this.tagName = String(tag).toUpperCase();
        this.children = [];
        this.parentNode = null;
        this.style = {};
        this.textContent = '';
        this.value = '';
        this.type = '';
        this.id = '';
        this._classes = new Set();
        this._listeners = {};
        const self = this;
        this.classList = {
            add: (...cs) => cs.forEach((c) => self._classes.add(c)),
            remove: (...cs) => cs.forEach((c) => self._classes.delete(c)),
            toggle: (c, force) => {
                const want = force === undefined ? !self._classes.has(c) : !!force;
                if (want) self._classes.add(c); else self._classes.delete(c);
                return want;
            },
            contains: (c) => self._classes.has(c)
        };
    }
    set className(v) { this._classes = new Set(String(v).split(/\s+/).filter(Boolean)); }
    get className() { return [...this._classes].join(' '); }
    appendChild(child) {
        if (child.parentNode) {
            const i = child.parentNode.children.indexOf(child);
            if (i >= 0) child.parentNode.children.splice(i, 1);
        }
        child.parentNode = this;
        this.children.push(child);
        return child;
    }
    addEventListener(name, fn) { (this._listeners[name] = this._listeners[name] || []).push(fn); }
    click() { (this._listeners.click || []).forEach((fn) => fn({})); }
    setAttribute() {}
    focus() {}
}

function installFakeDocument() {
    const body = new FakeEl('body');
    const doc = {
        body,
        openDialog: null,
        createElement: (tag) => new FakeEl(tag),
        querySelector: (sel) => (sel === 'dialog[open]' ? doc.openDialog : null)
    };
    global.document = doc;
    return doc;
}

function loadModule(rel) {
    const full = path.join(ROOT, rel);
    delete require.cache[require.resolve(full)];
    return require(full);
}

// --- The shared confirm module (karaoke app) ---

test('shared confirm: one element, promise resolves true on OK and false on Cancel', async () => {
    const doc = installFakeDocument();
    const Confirm = loadModule('public/player/lib/confirm.js');
    const dlg = Confirm.create({ theme: 'plain', zIndex: 230 });

    const p1 = dlg.askConfirm('Clear the whole queue?');
    const parts = dlg.element();
    assert.equal(parts.text.textContent, 'Clear the whole queue?');
    assert.equal(parts.root.style.display, 'flex', 'the dialog shows');
    assert.equal(doc.body.children.filter((c) => c === parts.root).length, 1, 'exactly one dialog element on the page');
    parts.okBtn.click();
    assert.equal(await p1, true);
    assert.equal(parts.root.style.display, 'none', 'the dialog hides after settling');

    const p2 = dlg.askConfirm('Again?');
    dlg.element().cancelBtn.click();
    assert.equal(await p2, false);
});

test('shared confirm: input mode resolves the typed value, or null on Cancel', async () => {
    installFakeDocument();
    const Confirm = loadModule('public/player/lib/confirm.js');
    const dlg = Confirm.create({ theme: 'plain' });

    const p1 = dlg.askInput('Save the current overlays as preset:', { okLabel: 'Save' });
    const parts = dlg.element();
    assert.equal(parts.okBtn.textContent, 'Save', 'the OK label is per-call');
    assert.equal(parts.inputWrap.style.display, 'block', 'the input shows in input mode');
    parts.input.value = 'My Preset';
    parts.okBtn.click();
    assert.equal(await p1, 'My Preset');

    const p2 = dlg.askInput('New password:', { inputType: 'password', okLabel: 'Set password' });
    const parts2 = dlg.element();
    assert.equal(parts2.input.type, 'password', 'password mode masks the input');
    assert.equal(parts2.input.value, '', 'the input starts empty');
    parts2.cancelBtn.click();
    assert.equal(await p2, null, 'cancel resolves null, as askPassword/askEditorName did');
});

test('shared confirm: a new question settles the open one as cancelled', async () => {
    installFakeDocument();
    const Confirm = loadModule('public/player/lib/confirm.js');
    const dlg = Confirm.create({ theme: 'tailwind', zIndex: 95 });
    const p1 = dlg.askConfirm('First?');
    const p2 = dlg.askConfirm('Second?');
    assert.equal(await p1, false, 'the superseded question resolves as cancelled');
    assert.equal(dlg.element().text.textContent, 'Second?');
    dlg.element().okBtn.click();
    assert.equal(await p2, true);
});

test('shared confirm: shared() memoises one instance per page and options', () => {
    installFakeDocument();
    const Confirm = loadModule('public/player/lib/confirm.js');
    const a = Confirm.shared({ theme: 'plain', zIndex: 230 });
    const b = Confirm.shared({ theme: 'plain', zIndex: 230 });
    assert.equal(a, b, 'app.js and overlays.js get the SAME instance');
    const c = Confirm.shared({ theme: 'tailwind', zIndex: 95 });
    assert.notEqual(a, c, 'different options, different instance');
});

test('shared confirm: the element moves inside an open modal dialog so it paints on top', async () => {
    const doc = installFakeDocument();
    const Confirm = loadModule('public/player/lib/confirm.js');
    const dlg = Confirm.create({ theme: 'plain' });

    const p1 = dlg.askConfirm('Player-level?');
    assert.equal(dlg.element().root.parentNode, doc.body, 'no dialog open: the element lives on the body');
    dlg.element().okBtn.click();
    await p1;

    doc.openDialog = new FakeEl('dialog');
    doc.body.appendChild(doc.openDialog);
    const p2 = dlg.askConfirm('Editor-level?');
    assert.equal(dlg.element().root.parentNode, doc.openDialog, 'editor open: the one element moves inside the dialog (top layer)');
    dlg.element().cancelBtn.click();
    await p2;

    doc.openDialog = null;
    const p3 = dlg.askConfirm('Player again?');
    assert.equal(dlg.element().root.parentNode, doc.body, 'dialog closed: the element moves back to the body');
    dlg.element().okBtn.click();
    await p3;
});

test('the three confirm copies are gone; every surface wraps the shared module', () => {
    const app = read('public/player/app.js');
    assert.ok(!app.includes('playerConfirmResolve'), 'player state-machine copy is gone');
    assert.ok(!app.includes('settlePlayerConfirm'), 'player settle copy is gone');
    assert.ok(app.includes('KaraokeConfirm.shared'), 'player wraps the shared module');
    const editor = read('public/player/overlays.js');
    assert.ok(!editor.includes('editorConfirmResolve'), 'editor state-machine copy is gone');
    assert.ok(!editor.includes('settleEditorConfirm'), 'editor settle copy is gone');
    assert.ok(editor.includes('KaraokeConfirm.shared'), 'editor wraps the same shared module');
    const admin = read('public/admin.html');
    assert.ok(!admin.includes('adminConfirmResolve'), 'dashboard state-machine copy is gone');
    assert.ok(!admin.includes('settleAdminConfirm'), 'dashboard settle copy is gone');
    assert.ok(admin.includes('KaraokeConfirm.shared'), 'dashboard wraps the shared module');
    assert.ok(admin.includes("inputType: 'password'"), 'the password entry keeps its masked input');
    assert.ok(admin.includes("okLabel: 'Set password'"), 'the password entry keeps its OK label');
    const playerHtml = read('public/player/index.html');
    assert.ok(!playerHtml.includes('playerConfirmModal'), 'the z-210 modal markup is gone');
    assert.ok(!playerHtml.includes('editorConfirmModal'), 'the z-220 modal markup is gone');
});

// --- The shared notice component ---

test('shared notice: dashboard banner semantics, with the error variant', () => {
    installFakeDocument();
    const Notice = loadModule('public/player/lib/notice.js');
    const notice = Notice.create({ theme: 'tailwind', position: 'top', id: 'adminNotice', duration: 5000 });
    notice.show('Saved.');
    const el = notice.element();
    assert.equal(el.id, 'adminNotice');
    assert.equal(el.textContent, 'Saved.');
    assert.ok(el.className.includes('bg-gray-800'), 'plain messages are gray-800, as before');
    assert.ok(!el.classList.contains('hidden'), 'the banner is visible');
    notice.show('Failed.', true);
    assert.ok(el.className.includes('bg-red-600'), 'errors are red-600, as before');
    notice.hide();
    assert.ok(el.classList.contains('hidden'), 'hide dismisses the banner');
});

test('shared notice: the toast settles the drifted copies on the singer variant', () => {
    installFakeDocument();
    const Notice = loadModule('public/player/lib/notice.js');
    const toast = Notice.create({ theme: 'tailwind', position: 'bottom', id: 'customToast', duration: 3500 });
    const el = toast.element();
    assert.ok(el.classList.contains('translate-y-32'), 'the toast starts slid away');
    toast.show('Suggestion sent! The host will take a look.');
    assert.ok(!el.classList.contains('translate-y-32'), 'showing slides it in');
    assert.ok(el.className.includes('bg-green-600'), 'success is green-600');
    assert.ok(el.className.includes('font-semibold'), 'the singer page weight wins over the queue drift');
    toast.show('Failed to send suggestion.', true);
    assert.ok(el.className.includes('bg-red-600'), 'the error colour settles on red-600, not the queue copy\'s red-500');
    toast.hide();
    assert.ok(el.classList.contains('translate-y-32'), 'hide slides it away again');
});

test('shared notice: the player banner gains the error variant it never had', () => {
    installFakeDocument();
    const Notice = loadModule('public/player/lib/notice.js');
    const notice = Notice.create({ theme: 'plain', position: 'top', id: 'playerNotice', duration: 5000 });
    notice.show('Heads up.');
    const el = notice.element();
    assert.equal(el.style.display, 'block');
    assert.equal(el.style.background, '#1f2937', 'plain messages keep the player\'s gray');
    notice.show('Something failed.', true);
    assert.equal(el.style.background, '#dc2626', 'errors can now show red on the player too');
});

test('the four notice copies are gone; every surface wraps the shared component', () => {
    const admin = read('public/admin.html');
    assert.ok(!admin.includes('adminNoticeTimer'), 'dashboard timer copy is gone');
    assert.ok(admin.includes('KaraokeNotice.create'), 'dashboard wraps the shared component');
    const app = read('public/player/app.js');
    assert.ok(!app.includes('playerNoticeTimer'), 'player timer copy is gone');
    assert.ok(app.includes('KaraokeNotice.create'), 'player wraps the shared component');
    for (const page of ['public/venueid.html', 'public/queue.html']) {
        const src = read(page);
        assert.ok(!src.includes('function showToast('), page + ' toast copy is gone');
        assert.ok(src.includes('/player/lib/notice.js'), page + ' loads the shared notice component');
    }
});

// --- The singer/queue shared shell ---

test('singer shell: both pages load it and keep no shell copies', () => {
    for (const page of ['public/venueid.html', 'public/queue.html']) {
        const src = read(page);
        assert.ok(src.includes('/player/lib/singershell.js'), page + ' loads the shared shell');
        assert.ok(src.includes('id="singerBanners"'), page + ' has the banner placeholder');
        assert.ok(!src.includes('id="joinModal"'), page + ' join modal markup is the shell\'s now');
        assert.ok(!src.includes('id="suggestModal"'), page + ' suggestion modal markup is the shell\'s now');
        assert.ok(!src.includes('id="commentModal"'), page + ' comment modal markup is the shell\'s now');
        assert.ok(!src.includes('id="customToast"'), page + ' toast element is the shell\'s now');
        assert.ok(!src.includes('@keyframes marquee'), page + ' marquee CSS copy is gone');
        assert.ok(!src.includes('function resolveVenueCode('), page + ' code-resolution copy is gone');
        assert.ok(!src.includes('function loadThemeAndConfig('), page + ' config-loader copy is gone');
        assert.ok(!src.includes('function loadHostSettings('), page + ' settings-loader copy is gone');
        assert.ok(!src.includes('suggestForm'), page + ' suggestion form markup and wiring are the shell\'s now');
    }
    const singer = read('public/venueid.html');
    assert.ok(singer.includes("KaraokeSingerShell.init({"), 'the singer page initialises the shell');
    assert.ok(singer.includes("page: 'singer'"), 'the singer page parameterises the shell as singer');
    const queue = read('public/queue.html');
    assert.ok(queue.includes("KaraokeSingerShell.init({ page: 'queue' })"), 'the queue page parameterises the shell as queue');
});

test('singer shell: the shell owns the shared pieces, parameterised by page', () => {
    const shell = read('public/player/lib/singershell.js');
    for (const id of ['joinModal', 'suggestModal', 'commentModal', 'venueLogoContainer', 'tickerBanner']) {
        assert.ok(shell.includes(id), 'the shell provides ' + id);
    }
    assert.ok(shell.includes('@keyframes marquee'), 'the shell injects the marquee CSS');
    assert.ok(shell.includes('KaraokeNotice.create'), 'the shell toast is the shared notice component');
    assert.ok(shell.includes("page === 'queue' ? '/queue' : '/'"), 'the join redirect is parameterised by page');
    assert.ok(shell.includes("KaraokeApi.publicApi('/api/suggestions'"), 'the shell submits suggestions as before (through the shared publicApi since Phase 2)');
    assert.ok(shell.includes("KaraokeApi.publicApi('/api/comments'"), 'the shell submits comments as before (through the shared publicApi since Phase 2)');
    assert.ok(shell.includes("KaraokeApi.publicApi('/api/venue-by-code?code='"), 'the shell resolves venue codes as before (through the shared publicApi since Phase 2)');
    assert.ok(shell.includes('opts.onConfig') && shell.includes('opts.onSettings'), 'page extras hook the shared loaders');
});

// --- The Creator: Delete asks through the Creator-side module ---

test('Creator confirm: the Creator-side module resolves like the app one', async () => {
    installFakeDocument();
    const Confirm = loadModule('creator-service/public/confirm.js');
    const dlg = Confirm.shared({ zIndex: 300 });
    assert.equal(dlg, Confirm.shared({ zIndex: 300 }), 'shared() memoises on the Creator side too');
    const p1 = dlg.askConfirm('Delete "Song"? This cannot be undone.');
    const parts = dlg.element();
    assert.equal(parts.text.textContent, 'Delete "Song"? This cannot be undone.');
    assert.equal(parts.root.style.display, 'flex');
    parts.cancelBtn.click();
    assert.equal(await p1, false, 'cancel resolves false, so the delete does not run');
    const p2 = dlg.askConfirm('Delete "Song"? This cannot be undone.');
    dlg.element().okBtn.click();
    assert.equal(await p2, true);
});

test('Creator: job Delete is gated on the confirm, served and loaded', () => {
    const app = read('creator-service/public/app.js');
    const delAt = app.indexOf("del.textContent = 'Delete'");
    assert.ok(delAt !== -1, 'the Delete button still exists');
    const handler = app.slice(delAt, app.indexOf('actions.appendChild(del)', delAt));
    assert.ok(handler.includes('creatorDialog.askConfirm'), 'Delete asks through the shared dialog first');
    assert.ok(handler.indexOf('creatorDialog.askConfirm') < handler.indexOf("api('DELETE'"), 'the ask comes before the DELETE call');
    assert.ok(app.includes('window.KaraokeConfirm.shared'), 'the page takes the shared Creator instance');
    const server = read('creator-service/server.js');
    assert.ok(server.includes("p === '/confirm.js'"), 'the Creator server serves /confirm.js');
    const html = read('creator-service/public/index.html');
    assert.ok(html.includes('<script src="confirm.js"></script>'), 'the landing page loads confirm.js');
    assert.ok(html.indexOf('<script src="confirm.js"></script>') < html.indexOf('<script src="app.js"></script>'),
        'confirm.js loads before app.js');
});
