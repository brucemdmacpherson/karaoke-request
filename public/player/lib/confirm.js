// In-page confirmation and short-input dialogs for the karaoke
// pages. Pure JS, no dependencies. Works in the browser
// (window.KaraokeConfirm) and in Node (require) with a DOM
// present.
//
// One shared copy (Dec 14, 2026 consolidation, Phase 1): the
// dashboard (askConfirm / askPassword), the player
// (askPlayerConfirm) and the overlay editor (askEditorConfirm /
// askEditorName) each carried a complete copy of this state
// machine — the player page stacked two of them in one document
// (z-210 and z-220) because the editor script could not call the
// player script's version. One module now:
//
//   const dlg = KaraokeConfirm.shared({ theme: 'plain' });
//   if (await dlg.askConfirm('Clear the whole queue?')) { ... }
//   const pw = await dlg.askInput('New password:', {
//       okLabel: 'Set password', inputType: 'password' });
//
// shared() memoises, so every script on a page gets the SAME
// instance and the page never has more than one dialog element.
// create() makes a fresh instance (tests, unusual pages).
//
// Semantics, identical to the copies it replaces: promise-based;
// a new question settles the one still open as cancelled
// (false / null); the OK button label defaults to 'OK' and is
// per-call; input questions focus the input shortly after
// opening; no keyboard handling (buttons only), as before.
//
// Styling is per surface: theme 'plain' reproduces the player
// modals' inline styles; theme 'tailwind' reproduces the
// dashboard modal's classes. zIndex is the surface's own choice.
//
// Top-layer note: when a modal <dialog> is open on the page
// (the overlay editor), a body-level fixed element paints UNDER
// the dialog's top layer no matter its z-index. On show, this
// module moves its one element inside the open dialog so the
// question is always visible; when no dialog is open it moves
// back to the body. One instance, always on top.
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeConfirm = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    function create(opts) {
        opts = opts || {};
        var theme = opts.theme === 'tailwind' ? 'tailwind' : 'plain';
        var zIndex = typeof opts.zIndex === 'number' ? opts.zIndex : 230;
        var els = null;
        var pending = null; // { resolve, inputMode }

        function build() {
            var doc = document;
            var root = doc.createElement('div');
            var card = doc.createElement('div');
            var text = doc.createElement('p');
            var inputWrap = doc.createElement('div');
            var input = doc.createElement('input');
            var btnRow = doc.createElement('div');
            var cancelBtn = doc.createElement('button');
            var okBtn = doc.createElement('button');
            cancelBtn.textContent = 'Cancel';
            okBtn.textContent = 'OK';
            if (theme === 'tailwind') {
                root.className = 'fixed inset-0 bg-black bg-opacity-50 hidden flex items-center justify-center p-4';
                root.style.zIndex = String(zIndex);
                card.className = 'bg-white rounded-xl shadow-xl w-full max-w-md p-6';
                text.className = 'text-gray-800 font-medium whitespace-pre-line';
                inputWrap.className = 'hidden mt-3';
                input.className = 'w-full border rounded-lg px-3 py-2';
                input.setAttribute('autocomplete', 'new-password');
                btnRow.className = 'flex justify-end gap-2 mt-6';
                cancelBtn.className = 'px-4 py-2 rounded-lg bg-gray-200 text-gray-800 font-semibold';
                okBtn.className = 'px-4 py-2 rounded-lg bg-indigo-600 text-white font-semibold';
            } else {
                root.style.cssText = 'display:none; position:fixed; inset:0; z-index:' + zIndex + '; ' +
                    'background:rgba(0,0,0,0.55); align-items:center; justify-content:center;';
                card.style.cssText = 'background:#fff; border-radius:12px; max-width:440px; ' +
                    'width:calc(100% - 32px); padding:20px; font-family:system-ui, sans-serif;';
                text.style.cssText = 'margin:0; color:#1f2937; font-weight:600; white-space:pre-line;';
                inputWrap.style.cssText = 'display:none; margin-top:12px;';
                input.style.cssText = 'width:100%; box-sizing:border-box; border:1px solid #d1d5db; ' +
                    'border-radius:8px; padding:8px 12px;';
                btnRow.style.cssText = 'display:flex; justify-content:flex-end; gap:8px; margin-top:18px;';
                cancelBtn.style.cssText = 'padding:8px 16px; border:none; border-radius:8px; background:#e5e7eb; color:#1f2937; font-weight:600; cursor:pointer;';
                okBtn.style.cssText = 'padding:8px 16px; border:none; border-radius:8px; background:#4f46e5; color:#fff; font-weight:600; cursor:pointer;';
            }
            inputWrap.appendChild(input);
            btnRow.appendChild(cancelBtn);
            btnRow.appendChild(okBtn);
            card.appendChild(text);
            card.appendChild(inputWrap);
            card.appendChild(btnRow);
            root.appendChild(card);
            doc.body.appendChild(root);
            okBtn.addEventListener('click', function () { settle(true); });
            cancelBtn.addEventListener('click', function () { settle(false); });
            els = { root: root, text: text, inputWrap: inputWrap, input: input, okBtn: okBtn, cancelBtn: cancelBtn };
            return els;
        }

        function ensure() { return els || build(); }

        // Keep the one element where it can paint on top: inside
        // an open modal dialog when there is one, else the body.
        function place() {
            var node = ensure().root;
            var open = null;
            try { open = document.querySelector('dialog[open]'); } catch (e) { /* no dialog support: body */ }
            if (open) {
                if (node.parentNode !== open) open.appendChild(node);
            } else if (node.parentNode !== document.body) {
                document.body.appendChild(node);
            }
        }

        function show() {
            place();
            if (theme === 'tailwind') els.root.classList.remove('hidden');
            else els.root.style.display = 'flex';
        }

        function hide() {
            if (!els) return;
            if (theme === 'tailwind') els.root.classList.add('hidden');
            else els.root.style.display = 'none';
        }

        function settle(ok) {
            var p = pending;
            pending = null;
            hide();
            if (p) p.resolve(ok ? (p.inputMode ? els.input.value : true) : (p.inputMode ? null : false));
        }

        function ask(message, options, inputMode) {
            options = options || {};
            return new Promise(function (resolve) {
                var node = ensure();
                if (pending) settle(false);
                pending = { resolve: resolve, inputMode: inputMode };
                node.text.textContent = message;
                if (inputMode) {
                    node.input.type = options.inputType === 'password' ? 'password' : 'text';
                    node.input.value = options.inputValue || '';
                    if (theme === 'tailwind') node.inputWrap.classList.remove('hidden');
                    else node.inputWrap.style.display = 'block';
                } else {
                    if (theme === 'tailwind') node.inputWrap.classList.add('hidden');
                    else node.inputWrap.style.display = 'none';
                }
                node.okBtn.textContent = options.okLabel || 'OK';
                show();
                if (inputMode) {
                    setTimeout(function () { try { node.input.focus(); } catch (e) {} }, 50);
                }
            });
        }

        return {
            askConfirm: function (message, options) { return ask(message, options, false); },
            askInput: function (message, options) { return ask(message, options, true); },
            element: ensure
        };
    }

    var sharedInstance = null;
    var sharedKey = '';
    function shared(opts) {
        var key = JSON.stringify(opts || {});
        if (!sharedInstance || sharedKey !== key) {
            sharedInstance = create(opts);
            sharedKey = key;
        }
        return sharedInstance;
    }

    return { create: create, shared: shared };
});
