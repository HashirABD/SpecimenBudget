// The specimen register table (frontend).
//
// LAYOUT
//   A real <table> with a caption, column headers (th scope="col") and one row
//   header per specimen (th scope="row"). On screens narrower than 720 px,
//   styles.css shows every row as a card instead, so the page never scrolls
//   sideways on a phone. Each cell therefore carries its own column label
//   (.sb-cell-label): hidden on wide screens, shown on narrow ones, and always
//   hidden from screen readers, which announce the real column header.
//
// WHY THE EXPLICIT ROLES
//   Some browsers stop exposing a table as a table to screen readers once CSS
//   changes the display value of its elements, as the narrow layout does.
//   Setting role="table", "row", "cell" and so on keeps the table semantics in
//   every layout. On wide screens the roles simply repeat what the elements
//   already mean.
//
// EXTENSION POINT (Task 2.2)
//   Pass renderRowActions(specimen) to add an "Actions" column, for example a
//   quarantine button for project admins. Without it there is no such column.

import { el } from '../dom.js';
import { capabilityIndex, capabilityName, plural, specimenStatus } from '../presentation.mjs';
import { badge, section } from './common.js';

const COLUMNS = Object.freeze(['ID', 'Name', 'Revision', 'Capabilities', 'Availability', 'Quarantine', 'Protected reserve']);

// One data cell. The label is the visible column name for the narrow layout.
function cell(label, content) {
    return el('td', { role: 'cell' },
        el('span', { class: 'sb-cell-label', 'aria-hidden': 'true' }, label),
        el('span', { class: 'sb-cell-value' }, content)
    );
}

function capabilityList(capabilityIds, index) {
    return el('ul', { class: 'sb-plain-list' },
        capabilityIds.map((capabilityId) => el('li', {}, capabilityName(index, capabilityId)))
    );
}

/**
 * @param {object}   options
 * @param {object[]} options.specimens        dataset.specimens
 * @param {object[]} options.capabilities     dataset.capabilities, for capability names
 * @param {Function} [options.renderRowActions] (specimen) => Node, adds an "Actions" column
 */
export function renderSpecimenRegister({ specimens, capabilities, renderRowActions }) {
    if (specimens.length === 0) {
        return section({ id: 'sb-specimens', title: 'Specimen register' },
            el('p', { class: 'sb-empty' }, 'This project has no specimens.'));
    }

    const index = capabilityIndex(capabilities);
    const hasActions = typeof renderRowActions === 'function';
    const columns = hasActions ? [...COLUMNS, 'Actions'] : COLUMNS;

    const rows = specimens.map((specimen) => {
        const status = specimenStatus(specimen);
        return el('tr', { role: 'row' },
            el('th', { scope: 'row', role: 'rowheader', class: 'sb-register-id' }, String(specimen.specimenId)),
            cell('Name', String(specimen.name)),
            cell('Revision', String(specimen.revision)),
            cell('Capabilities', capabilityList(specimen.capabilityIds, index)),
            cell('Availability', badge(status.availability)),
            cell('Quarantine', badge(status.quarantine)),
            cell('Protected reserve', badge(status.reserve)),
            hasActions ? cell('Actions', renderRowActions(specimen)) : null
        );
    });

    return section({ id: 'sb-specimens', title: 'Specimen register' },
        el('table', { class: ['sb-table', 'sb-register'], role: 'table' },
            el('caption', { class: 'sb-table-caption' },
                plural(specimens.length, 'specimen', 'specimens') +
                ' in this project, with their revision, test capabilities and current status.'
            ),
            el('thead', { role: 'rowgroup' },
                el('tr', { role: 'row' },
                    columns.map((name) => el('th', { scope: 'col', role: 'columnheader' }, name))
                )
            ),
            el('tbody', { role: 'rowgroup' }, rows)
        )
    );
}
