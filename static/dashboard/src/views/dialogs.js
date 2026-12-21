// Modal confirmation dialogs for quarantine and reserve authorization (frontend).
//
// WHY A NATIVE <dialog>
//   dialog.showModal() gives the behaviour a confirmation needs without extra
//   code: the rest of the page becomes inert (it cannot be clicked, focused or
//   reached with Tab), Escape asks the dialog to close (the `cancel` event),
//   and screen readers announce it as a dialog with the title named by
//   aria-labelledby and the explanation named by aria-describedby.
//
// HOW ONE DIALOG LIVES
//   1. openConfirmDialog() builds the dialog with el() (text only, never
//      HTML), puts it in the #sb-dialogs host, opens it and moves focus to
//      Cancel. Cancel comes first, so a stray Enter never confirms.
//   2. Cancel or Escape closes it without sending anything.
//   3. Confirm can run only once per dialog. It disables both buttons, shows
//      the working label and calls onConfirm(), which sends the one request.
//      While that request runs, Escape is refused, because the request cannot
//      be called back; if the browser closes the dialog anyway, the request
//      still finishes and its outcome is still shown.
//   4. close() (called by main.js once the request has finished, or by the
//      dialog itself when onConfirm settles) closes and removes the dialog
//      and calls onClosed, which puts focus back on the button that opened it.
//
// SCREEN READERS
//   Everything outside a modal dialog is hidden from assistive technology
//   while it is open, including the page's aria-live region. So the dialog has
//   its own status line (role="status") that announces the working label.

import { el } from '../dom.js';
import { spinner, stepList } from './common.js';

// Only one dialog is open at a time, so fixed IDs are unique on the page.
const TITLE_ID = 'sb-dialog-title';
const DESCRIPTION_ID = 'sb-dialog-description';

/**
 * Opens a modal confirmation dialog.
 *
 * @param {HTMLElement} host            #sb-dialogs from index.html
 * @param {object}      options
 * @param {object}      options.model   from quarantineDialogModel() or authorizeDialogModel():
 *                                      { title, paragraphs, steps?, closing?, confirmLabel, workingLabel }
 * @param {Function}    options.onConfirm () => Promise; sends the request. Called at most once.
 * @param {Function}    options.onClosed  ({ confirmed: boolean }) => void; called once, after the
 *                                      dialog has been closed and removed
 * @returns {{ close: Function }}
 */
export function openConfirmDialog(host, { model, onConfirm, onClosed }) {
    // 'open' -> 'working' (confirmed, request running) -> 'closed'
    let phase = 'open';
    let confirmed = false;

    const status = el('p', { class: 'sb-visually-hidden', role: 'status' });
    const cancelButton = el('button', {
        type: 'button',
        class: ['sb-button', 'sb-button-secondary'],
        on: { click: () => close() }
    }, 'Cancel');
    const confirmButton = el('button', {
        type: 'button',
        class: ['sb-button', 'sb-button-danger'],
        on: { click: confirm }
    }, model.confirmLabel);

    const dialog = el('dialog', {
        class: 'sb-dialog',
        'aria-labelledby': TITLE_ID,
        'aria-describedby': DESCRIPTION_ID,
        on: { cancel: refuseCancelWhileWorking, close: () => close() }
    },
    el('h2', { id: TITLE_ID, class: 'sb-dialog-title' }, model.title),
    el('div', { id: DESCRIPTION_ID, class: 'sb-dialog-body' },
        model.paragraphs.map((text) => el('p', {}, text)),
        Array.isArray(model.steps) ? stepList(model.steps) : null,
        model.closing ? el('p', { class: 'sb-evidence' }, model.closing) : null
    ),
    status,
    el('div', { class: 'sb-dialog-actions' }, cancelButton, confirmButton)
    );

    // Escape fires `cancel` first; preventing it keeps the dialog open.
    function refuseCancelWhileWorking(event) {
        if (phase === 'working') {
            event.preventDefault();
        }
    }

    function confirm() {
        if (phase !== 'open') {
            return;
        }
        phase = 'working';
        confirmed = true;
        cancelButton.disabled = true;
        confirmButton.disabled = true;
        confirmButton.replaceChildren(spinner(), model.workingLabel);
        status.textContent = model.workingLabel;
        // The dialog closes itself once the request has settled, in case the
        // caller has not closed it already. An unexpected error is logged,
        // never left as an unhandled rejection.
        Promise.resolve()
            .then(onConfirm)
            .catch((error) => console.error('SpecimenBudget: the confirmed action failed.', error))
            .finally(close);
    }

    // Safe to call more than once: only the first call does anything. The
    // browser's own `close` event (after Escape) also ends up here.
    function close() {
        if (phase === 'closed') {
            return;
        }
        phase = 'closed';
        if (dialog.open) {
            dialog.close();
        }
        dialog.remove();
        onClosed({ confirmed });
    }

    host.replaceChildren(dialog);
    dialog.showModal();
    cancelButton.focus();
    return Object.freeze({ close });
}
