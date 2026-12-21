// The allocation section: the saved allocation and the allocation preview (frontend).
//
// WHAT IT SHOWS
//   - "Saved allocation": the plan stored for this project, as a table of
//     test group -> specimen, with the data version it was based on and a
//     badge on protected reserves. Without a saved plan it explains how to
//     get one, and that any specimen change clears it.
//   - Two read-only buttons for everyone with Browse Projects: "Preview
//     allocation" and "Check recovery options".
//   - "Allocation preview": the latest previewAllocation answer. A feasible
//     answer lists the assignments, the number of protected reserves used and
//     the independent validator's verdict, and offers "Save allocation" to
//     project admins. An infeasible answer gives its reason in one line; the
//     recovery section below then explains it in detail.
//
// WHAT IT DOES NOT DO
//   It never decides whether an allocation is feasible or valid. The words
//   come from allocationPreviewModel() and savedPlanModel() in
//   presentation.mjs, which only explain the resolver's answers. Saving sends
//   only the preview's data version; the server works the plan out again and
//   re-validates it before anything is stored.

import { el } from '../dom.js';
import { workingLabel } from '../presentation.mjs';
import { actionButton, badge, problemsList, section, tableCell } from './common.js';

const ASSIGNMENT_COLUMNS = Object.freeze(['Test group', 'Specimen', 'Revision']);

// An ID in bold with its name on the next line, for table cells.
function idAndName(id, name) {
    return [
        el('span', { class: 'sb-entity-id' }, id),
        ' ',
        el('span', { class: 'sb-entity-name' }, name)
    ];
}

/**
 * The group -> specimen table, used for both the saved plan and a preview.
 * Like the specimen register, it turns into one card per row on narrow
 * screens, and its explicit roles keep the table semantics in that layout.
 *
 * @param {string}   caption describes the table to screen readers and on screen
 * @param {object[]} rows    from savedPlanModel() or allocationPreviewModel()
 */
function assignmentTable(caption, rows) {
    return el('table', { class: ['sb-table', 'sb-assignments'], role: 'table' },
        el('caption', { class: 'sb-table-caption' }, caption),
        el('thead', { role: 'rowgroup' },
            el('tr', { role: 'row' },
                ASSIGNMENT_COLUMNS.map((name) => el('th', { scope: 'col', role: 'columnheader' }, name))
            )
        ),
        el('tbody', { role: 'rowgroup' },
            rows.map((row) => el('tr', { role: 'row' },
                el('th', { scope: 'row', role: 'rowheader' }, idAndName(row.groupId, row.groupName)),
                tableCell('Specimen', [
                    idAndName(row.specimenId, row.specimenName),
                    row.isProtectedReserve ? [' ', badge({ label: 'Protected reserve', tone: 'info' })] : null
                ]),
                tableCell('Revision', row.revision)
            ))
        )
    );
}

function savedPlanContent(saved) {
    if (!saved.isSaved) {
        return saved.paragraphs.map((text) => el('p', { class: 'sb-text' }, text));
    }
    return [
        el('p', { class: 'sb-version' }, saved.basedOn),
        assignmentTable('The saved allocation: one specimen for each test group.', saved.rows),
        el('p', { class: 'sb-text' }, saved.reserveUsed)
    ];
}

// What follows a feasible preview: the save button for admins, a note for viewers.
function saveControls(model, { isAdmin, busy, busyAction, onSave }) {
    if (!model.canSave) {
        return el('p', { class: 'sb-note' }, 'This allocation cannot be saved.');
    }
    if (!isAdmin) {
        return el('p', { class: 'sb-note' }, 'Only a project administrator can save an allocation.');
    }
    return el('div', { class: 'sb-actions' },
        actionButton({
            label: 'Save allocation',
            workingLabel: workingLabel('saveAllocation'),
            working: busyAction === 'saveAllocation',
            busy,
            focusKey: 'save-allocation',
            onClick: onSave
        })
    );
}

function previewContent(model, options) {
    const feasible = model.status === 'feasible';
    const content = [
        el('h3', { class: 'sb-subsection-title' }, 'Allocation preview'),
        model.basedOn ? el('p', { class: 'sb-version' }, model.basedOn) : null,
        el('p', { class: ['sb-result', feasible ? 'sb-result-positive' : 'sb-result-negative'] }, model.headline)
    ];

    if (feasible) {
        content.push(
            assignmentTable('Proposed allocation: one specimen for each test group.', model.rows),
            el('p', { class: 'sb-text' }, model.reserveUsed),
            el('p', { class: 'sb-validator' },
                'Independent validator: ', badge(model.validator.badge), ' ', model.validator.detail),
            model.matchesSavedPlan ? el('p', { class: 'sb-note' }, 'This preview matches the saved allocation.') : null,
            saveControls(model, options)
        );
    } else if (model.status === 'infeasible') {
        content.push(el('p', { class: 'sb-note' }, options.hasRecovery
            ? 'The recovery options below list the conditions each specimen fails.'
            : 'Check the recovery options to see the conditions each specimen fails.'));
    } else {
        content.push(problemsList(model.problems), el('p', { class: 'sb-note' }, 'No allocation can be saved.'));
    }
    return el('div', { class: ['sb-preview', 'sb-flow'] }, content);
}

/**
 * @param {object}   options
 * @param {object}   options.saved        from savedPlanModel()
 * @param {object|null} options.preview   from allocationPreviewModel(), or null before any preview
 * @param {boolean}  options.hasRecovery  true when the recovery section is shown below
 * @param {boolean}  options.isAdmin      shows "Save allocation"; the resolver checks again
 * @param {boolean}  options.busy         true while any request runs; disables every button
 * @param {string|null} options.busyAction the running request's function key, for working labels
 * @param {Function} options.onPreview    runs previewAllocation (read-only)
 * @param {Function} options.onCheckRecovery runs previewRecovery (read-only)
 * @param {Function} options.onSave       runs saveAllocation (admins only)
 */
export function renderAllocation({ saved, preview, hasRecovery, isAdmin, busy, busyAction, onPreview, onCheckRecovery, onSave }) {
    return section(
        {
            id: 'sb-allocation',
            title: 'Allocation',
            intro: 'An allocation assigns one specimen to each test group. It says which specimen may be used; ' +
                'it does not authorize destructive testing.'
        },
        el('div', { class: 'sb-flow' },
            el('h3', { class: 'sb-subsection-title' }, 'Saved allocation'),
            savedPlanContent(saved),
            el('div', { class: ['sb-actions', 'sb-actions-spaced'] },
                actionButton({
                    label: 'Preview allocation',
                    workingLabel: workingLabel('previewAllocation'),
                    working: busyAction === 'previewAllocation',
                    busy,
                    focusKey: 'preview-allocation',
                    onClick: onPreview
                }),
                actionButton({
                    label: 'Check recovery options',
                    workingLabel: workingLabel('previewRecovery'),
                    working: busyAction === 'previewRecovery',
                    busy,
                    focusKey: 'check-recovery',
                    variant: 'secondary',
                    onClick: onCheckRecovery
                })
            )
        ),
        preview ? previewContent(preview, { hasRecovery, isAdmin, busy, busyAction, onSave }) : null
    );
}
