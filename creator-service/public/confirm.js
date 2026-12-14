// In-page confirmation and short-input dialogs for the Creator
// pages. The Creator-side equivalent of the karaoke app's
// shared lib/confirm.js (Dec 14, 2026 consolidation, Phase 1):
// same module pattern, same promise semantics, same one
// instance per page — the two services deploy separately (the
// Creator installs standalone), so each carries its own copy,
// styled for its surface. This one wears the Creator's studio
// theme (dark panel, purple primary).
//
//   const dlg = KaraokeConfirm.shared();
//   if (await dlg.askConfirm('Delete this job?')) { ... }
//   const name = await dlg.askInput('Preset name:', { okLabel: 'Save' });
//
// Semantics: promise-based; a new question settles the one
// still open as cancelled (false / null); the OK button label
// defaults to 'OK' and is per-call; input questions focus the
// input shortly after opening; buttons only, no keyboard
// handling. In-page only — no native browser dialogs, per
// Bruce's standing rule (Dec 8, 2026).
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.KaraokeConfirm = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    function create(opts) {
        opts = opts || {};
        var zIndex = typeof opts.zIndex === 'number' ? opts.zIndex : 300;
        var els = null;
        var pending = null; // { resolve, inputMode }

        function build() {
            var doc = document;
            var rootEl = doc.createElement('div');
            var card = doc.createElement('div');
            var text = doc.createElement('p');
            var inputWrap = doc.createElement('div');
            var input = doc.createElement('input');
            var btnRow = doc.createElement('div');
            var cancelBtn = doc.createElement('button');
            var okBtn = doc.createElement('button');
            cancelBtn.textContent = 'Cancel';
            okBtn.textContent = 'OK';
            rootEl.style.cssText = 'display:none; position:fixed; inset:0; z-index:' + zIndex + '; ' +
                'background:rgba(0,0,0,0.6); align-items:center; justify-content:center;';
            card.style.cssText = 'background:#17171f; border:1px solid #2a2a35; border-radius:12px; ' +
                'max-width:440px; width:calc(100% - 32px); padding:20px; font-family:system-ui, sans-serif;';
            text.style.cssText = 'margin:0; color:#f4f4f5; font-weight:600; white-space:pre-line;';
            inputWrap.style.cssText = 'display:none; margin-top:12px;';
            input.style.cssText = 'width:100%; box-sizing:border-box; padding:9px 10px; border-radius:8px; ' +
                'border:1px solid #2e2e3a; background:#101016; color:#f4f4f5; font-size:14px;';
            btnRow.style.cssText = 'display:flex; justify-content:flex-end; gap:8px; margin-top:18px;';
            cancelBtn.style.cssText = 'padding:9px 16px; border:1px solid #3f3f46; border-radius:8px; ' +
                'background:#26262e; color:#f4f4f5; font-weight:600; cursor:pointer;';
            okBtn.style.cssText = 'padding:9px 16px; border:0; border-radius:8px; background:#7c3aed; ' +
                'color:#fff; font-weight:600; cursor:pointer;';
            inputWrap.appendChild(input);
            btnRow.appendChild(cancelBtn);
            btnRow.appendChild(okBtn);
            card.appendChild(text);
            card.appendChild(inputWrap);
            card.appendChild(btnRow);
            rootEl.appendChild(card);
            doc.body.appendChild(rootEl);
            okBtn.addEventListener('click', function () { settle(true); });
            cancelBtn.addEventListener('click', function () { settle(false); });
            els = { root: rootEl, text: text, inputWrap: inputWrap, input: input, okBtn: okBtn, cancelBtn: cancelBtn };
            return els;
        }

        function ensure() { return els || build(); }

        function settle(ok) {
            var p = pending;
            pending = null;
            if (els) els.root.style.display = 'none';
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
                    node.inputWrap.style.display = 'block';
                } else {
                    node.inputWrap.style.display = 'none';
                }
                node.okBtn.textContent = options.okLabel || 'OK';
                node.root.style.display = 'flex';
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
