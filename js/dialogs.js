'use strict';

// ── Modal dialogs ─────────────────────────────────────────────────────────────
// showDialog({...}) → Promise that resolves when the dialog closes:
//   – with whatever onOk returned (or the field values without an onOk)
//   – with null when cancelled
//   – with the value returned by an extra button's onClick
//
// Options:
//   title        heading text
//   bodyHtml     trusted HTML (escape any user text with esc() before passing)
//   fields       [{ id, label, type = 'text', value = '', placeholder, hint,
//                   autocomplete }]
//                type 'select' takes options: [{ value, label }]; onChange
//                (inputs) is called when the field changes, with all the
//                dialog's inputs by id
//   okLabel      text of the primary button (default: OK)
//   danger       style the primary button as destructive
//   requireText  the primary button stays disabled until the first field
//                holds exactly this text (GitHub-style "type the name")
//   cancelLabel  text of the cancel button; null = no cancel button and the
//                dialog cannot be dismissed with Escape or a backdrop click
//   extras       [{ label, cls, onClick }] additional buttons; if onClick
//                resolves to anything but undefined the dialog closes with it
//   onOk         async (values) => result. Return { error: 'text' } to show
//                the text and keep the dialog open.
let _dialogCount = 0;

function dialogOpen() {
    return _dialogCount > 0;
}

function showDialog({
    title,
    bodyHtml = '',
    fields = [],
    okLabel,
    danger = false,
    requireText = null,
    cancelLabel = t('dlg_cancel'),
    extras = [],
    onOk = null,
}) {
    return new Promise((resolve) => {
        const overlay = document.createElement('div');
        overlay.className = 'dlg-overlay';
        overlay.innerHTML = `
            <form class="dlg" role="dialog" aria-modal="true" novalidate>
                <div class="dlg-title"></div>
                <div class="dlg-body">${bodyHtml}</div>
                <div class="dlg-fields"></div>
                <div class="dlg-error" role="alert"></div>
                <div class="dlg-buttons"></div>
                <div class="dlg-extras"></div>
            </form>`;
        const form = overlay.querySelector('form');
        form.querySelector('.dlg-title').textContent = title;
        const errorEl = form.querySelector('.dlg-error');

        // ── Fields ──
        const inputs = {};
        const fieldsEl = form.querySelector('.dlg-fields');
        for (const f of fields) {
            const wrap = document.createElement('label');
            wrap.className = 'dlg-field';
            if (f.label) {
                const lbl = document.createElement('span');
                lbl.className = 'dlg-label';
                lbl.innerHTML = f.label; // trusted, may contain <b>
                wrap.appendChild(lbl);
            }
            let input;
            if (f.type === 'select') {
                input = document.createElement('select');
                for (const option of f.options ?? []) {
                    const el = document.createElement('option');
                    el.value = option.value;
                    el.textContent = option.label;
                    input.appendChild(el);
                }
                if (f.value !== undefined) input.value = f.value;
            } else {
                input = document.createElement('input');
                input.type = f.type ?? 'text';
                input.value = f.value ?? '';
                if (f.placeholder) input.placeholder = f.placeholder;
                input.autocomplete = f.autocomplete ?? 'off';
                input.autocapitalize = 'off';
                input.spellcheck = false;
            }
            input.className = 'dlg-input';
            input.name = f.id;
            if (f.onChange) input.addEventListener('change', () => f.onChange(inputs));
            wrap.appendChild(input);
            if (f.hint) {
                const hint = document.createElement('span');
                hint.className = 'dlg-hint';
                hint.textContent = f.hint;
                wrap.appendChild(hint);
            }
            fieldsEl.appendChild(wrap);
            inputs[f.id] = input;
        }
        const firstInput = fields.length ? inputs[fields[0].id] : null;

        // ── Buttons ──
        const buttonsEl = form.querySelector('.dlg-buttons');
        const okBtn = document.createElement('button');
        okBtn.type = 'submit';
        okBtn.className = danger ? 'dlg-ok dlg-danger' : 'dlg-ok';
        okBtn.textContent = okLabel ?? t('dlg_ok');

        let cancelBtn = null;
        if (cancelLabel !== null) {
            cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.className = 'ghost';
            cancelBtn.textContent = cancelLabel;
            buttonsEl.appendChild(cancelBtn);
        }
        buttonsEl.appendChild(okBtn);

        let busy = false;
        const setBusy = (on) => {
            busy = on;
            form.classList.toggle('dlg-busy', on);
            form.querySelectorAll('button').forEach((b) => (b.disabled = on));
            if (!on) syncOk();
        };
        const syncOk = () => {
            if (requireText !== null && firstInput) {
                okBtn.disabled = busy || firstInput.value !== requireText;
            }
        };
        if (requireText !== null && firstInput) firstInput.addEventListener('input', syncOk);
        syncOk();

        const close = (result) => {
            document.removeEventListener('keydown', onKey, true);
            overlay.remove();
            _dialogCount--;
            resolve(result);
        };

        const extrasEl = form.querySelector('.dlg-extras');
        for (const ex of extras) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = ex.cls ?? 'ghost';
            btn.textContent = ex.label;
            btn.addEventListener('click', async () => {
                if (busy) return;
                const result = await ex.onClick();
                if (result !== undefined) close(result);
            });
            extrasEl.appendChild(btn);
        }

        // ── Events ──
        const isTop = () => {
            const all = document.querySelectorAll('.dlg-overlay');
            return all[all.length - 1] === overlay;
        };
        function onKey(e) {
            if (e.key === 'Escape' && cancelBtn && !busy && isTop()) {
                e.stopPropagation();
                close(null);
            }
        }
        document.addEventListener('keydown', onKey, true);
        cancelBtn?.addEventListener('click', () => !busy && close(null));
        overlay.addEventListener('mousedown', (e) => {
            if (e.target === overlay && cancelBtn && !busy) close(null);
        });

        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            if (busy || okBtn.disabled) return;
            const values = {};
            for (const [id, input] of Object.entries(inputs)) values[id] = input.value;
            if (!onOk) return close(values);

            errorEl.textContent = '';
            setBusy(true);
            let result;
            try {
                result = await onOk(values);
            } catch (err) {
                result = { error: tf('err_network', err.message) };
            }
            if (result && typeof result === 'object' && 'error' in result) {
                setBusy(false);
                errorEl.textContent = result.error;
                (firstInput ?? okBtn).focus();
                return;
            }
            close(result ?? true);
        });

        _dialogCount++;
        document.body.appendChild(overlay);
        (firstInput ?? okBtn).focus();
        firstInput?.select?.();
    });
}

// Simple yes/no question. Resolves true or false.
function confirmDialog({ title, bodyHtml, okLabel, danger = false }) {
    return showDialog({ title, bodyHtml, okLabel, danger }).then((r) => r !== null);
}

// Message with a single OK button.
function infoDialog(title, bodyHtml) {
    return showDialog({ title, bodyHtml, cancelLabel: null });
}
