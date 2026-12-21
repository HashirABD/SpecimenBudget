// The recovery section: why no allocation is possible, and which protected
// reserve would fix it (frontend).
//
// WHERE THE CONTENT COMES FROM
//   The resolver's previewRecovery answer, explained by recoveryModel() in
//   presentation.mjs. That answer is read-only: the Specimen Recovery service
//   simulates releasing each available protected reserve on the stored data
//   and reports which one would make a complete allocation possible. This
//   view never works out eligibility, feasibility or the steps to repeat;
//   it lays out what the service returned:
//     - the failure mode, and each specimen's failed conditions in plain words;
//     - each option: the reserve, the test group it would serve, and the steps
//       from requiredStepIds in the given order, which the reserve must run
//       from scratch, because evidence never moves between specimens;
//     - that nothing is authorized automatically.
//   Project admins get an "Authorize <id>…" button per option. It only opens
//   the confirmation dialog (main.js); nothing is sent before the admin
//   confirms there.

import { el } from '../dom.js';
import { actionButton, problemsList, section, stepList } from './common.js';

function noEligibleSpecimenContent(groups) {
    return groups.map((group) => el('div', { class: 'sb-why-group' },
        el('h4', { class: 'sb-subheading' }, 'Why no specimen can run ' + group.label),
        group.specimens.length === 0
            ? el('p', { class: 'sb-empty' }, 'No specimen details were reported.')
            : el('ul', { class: 'sb-conditions' },
                group.specimens.map((specimen) => el('li', { class: 'sb-condition' },
                    el('span', { class: 'sb-condition-specimen' }, specimen.label),
                    el('ul', { class: 'sb-condition-list' },
                        specimen.conditions.map((text) => el('li', {}, text)))
                ))
            )
    ));
}

function globalConflictContent(conflict) {
    return [
        el('ul', { class: 'sb-conditions' },
            conflict.groups.map((group) => el('li', { class: 'sb-condition' },
                el('span', { class: 'sb-condition-specimen' }, group.label),
                el('span', {}, group.canUse)
            ))
        ),
        el('p', { class: 'sb-text' }, conflict.shared)
    ];
}

function explanationContent(explanation) {
    return [
        el('h3', { class: 'sb-subsection-title' }, 'Why no complete allocation is possible'),
        el('p', { class: 'sb-text' }, explanation.headline),
        noEligibleSpecimenContent(explanation.groups),
        explanation.conflict ? globalConflictContent(explanation.conflict) : null
    ];
}

// `position` is the option's index. Element IDs are built from it rather
// than from the stored specimen ID, so they are always valid IDs.
function optionCard(option, position, { isAdmin, busy, onAuthorize }) {
    const titleId = 'sb-option-' + position + '-title';
    return el('article', { class: 'sb-option', 'aria-labelledby': titleId },
        el('h4', { id: titleId, class: 'sb-option-title' }, option.specimenLabel),
        el('p', { class: 'sb-text' }, 'Would serve ', el('strong', {}, option.groupLabel), '.'),
        el('p', { class: 'sb-subheading' }, 'Steps ' + option.specimenId + ' must run, in this order'),
        stepList(option.steps),
        el('p', { class: 'sb-evidence' }, option.evidenceNote),
        isAdmin
            ? el('div', { class: 'sb-actions' },
                actionButton({
                    label: option.authorizeLabel,
                    busy,
                    focusKey: 'authorize:' + option.specimenId,
                    // The button that opened the dialog gets focus back when it closes.
                    onClick: (event) => onAuthorize(option, event.currentTarget)
                }))
            : null
    );
}

function optionsContent(options, handlers) {
    return [
        el('h3', { class: 'sb-subsection-title' }, options.length === 1
            ? 'Protected reserve that would restore a complete allocation'
            : 'Protected reserves that would restore a complete allocation'),
        el('div', { class: 'sb-options' },
            options.map((option, position) => optionCard(option, position, handlers)))
    ];
}

/**
 * @param {object}   options
 * @param {object}   options.model       from recoveryModel()
 * @param {boolean}  options.isAdmin     shows the "Authorize <id>…" buttons; the resolver checks again
 * @param {boolean}  options.busy        true while any request runs; disables the buttons
 * @param {Function} options.onAuthorize (option, triggerButton) => void; opens the confirmation dialog
 */
export function renderRecovery({ model, isAdmin, busy, onAuthorize }) {
    return section(
        {
            id: 'sb-recovery',
            title: 'Recovery options',
            aside: model.basedOn ? el('p', { class: 'sb-version' }, model.basedOn) : null,
            intro: 'A read-only check: SpecimenBudget simulates releasing each available protected reserve on the current data.'
        },
        el('div', { class: 'sb-flow' },
            model.paragraphs.map((text) => el('p', { class: 'sb-text' }, text)),
            model.explanation ? explanationContent(model.explanation) : null,
            model.options.length > 0 ? optionsContent(model.options, { isAdmin, busy, onAuthorize }) : null,
            model.problems ? problemsList(model.problems) : null,
            el('p', { class: ['sb-note', 'sb-note-important'] }, model.note)
        )
    );
}
