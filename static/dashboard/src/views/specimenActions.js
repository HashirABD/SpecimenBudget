// The "Actions" cell of the specimen register (frontend, project admins only).
//
// main.js passes renderQuarantineAction() to renderSpecimenRegister() as its
// renderRowActions callback, but only for project admins, so viewers get no
// Actions column at all. The resolver checks Administer Projects again on
// every request, so hiding the column is a convenience, not the security check.
//
// The button only opens the confirmation dialog. Nothing is sent until the
// admin confirms there.

import { el, visuallyHidden } from '../dom.js';
import { actionButton } from './common.js';

/**
 * @param {object}   options
 * @param {object}   options.specimen     the dataset.specimens entry of this row
 * @param {boolean}  options.busy         true while any request runs; disables the button
 * @param {Function} options.onQuarantine (specimen, triggerButton) => void; opens the dialog
 */
export function renderQuarantineAction({ specimen, busy, onQuarantine }) {
    // A quarantined specimen has nothing left to do here: the services offer
    // no action that lifts a quarantine.
    if (specimen.isQuarantined === true) {
        return el('span', { class: 'sb-plain-status' }, 'No action available');
    }
    const specimenId = String(specimen.specimenId);
    return actionButton({
        // Screen readers hear "Quarantine SP-001…"; the row already shows the ID.
        // One span keeps the label a single item in the button's flex layout,
        // so no gap appears before the ellipsis.
        label: el('span', {}, 'Quarantine', visuallyHidden(' ' + specimenId), '\u2026'),
        busy,
        focusKey: 'quarantine:' + specimenId,
        variant: 'danger-outline',
        // The button that opened the dialog gets focus back when it closes.
        onClick: (event) => onQuarantine(specimen, event.currentTarget)
    });
}
