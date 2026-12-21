// Test groups with their requirements and ordered steps (frontend).
//
// Each group is an <article> card showing:
//   - the group ID and name, and the exact specimen revision it needs;
//   - the requirements that ask for the group, with their status;
//   - its steps as a numbered list in execution order, with the capability
//     each step needs, a "Destructive" badge on destructive steps and the
//     prerequisite step, when there is one.
// The step order and the destructive flags are shown exactly as stored. This
// view never works out which steps a replacement specimen has to repeat; in
// Task 2.2 that list comes from the resolver's recovery preview.

import { el } from '../dom.js';
import {
    capabilityIndex,
    orderedSteps,
    requirementStatus,
    requirementsForGroup,
    stepDetails
} from '../presentation.mjs';
import { badge, section } from './common.js';

function renderStep(step) {
    return el('li', {
        class: 'sb-step',
        // The list number shows the stored order, even if the orders have gaps.
        value: Number.isSafeInteger(step.order) ? step.order : null
    },
    el('span', { class: 'sb-step-body' },
        el('span', { class: 'sb-step-id' }, step.stepId),
        el('span', { class: 'sb-step-capability' }, step.capability),
        step.isDestructive ? badge({ label: 'Destructive', tone: 'danger' }) : null,
        step.prerequisite ? el('span', { class: 'sb-step-prerequisite' }, step.prerequisite) : null
    ));
}

function renderRequirements(groupRequirements) {
    if (groupRequirements.length === 0) {
        return el('p', { class: 'sb-empty' }, 'No requirement asks for this group.');
    }
    return el('ul', { class: 'sb-requirements' },
        groupRequirements.map((requirement) => el('li', { class: 'sb-requirement' },
            el('span', { class: 'sb-requirement-id' }, String(requirement.requirementId)),
            ' ',
            badge(requirementStatus(requirement.status))
        ))
    );
}

// `position` is the group's index in the dataset. Element IDs are built from
// it rather than from the stored group ID, so they are always valid IDs.
function renderGroup(group, position, requirements, index) {
    const titleId = 'sb-group-' + position + '-title';
    const steps = orderedSteps(group.steps).map((step) => stepDetails(step, index));

    return el('article', { class: 'sb-group', 'aria-labelledby': titleId },
        el('h3', { id: titleId, class: 'sb-group-title' },
            el('span', { class: 'sb-group-id' }, String(group.groupId)),
            ' ',
            el('span', { class: 'sb-group-name' }, String(group.name))
        ),
        el('p', { class: 'sb-group-meta' },
            'Required specimen revision: ',
            el('strong', {}, String(group.requiredRevision))
        ),
        el('h4', { class: 'sb-subheading' }, 'Requirements'),
        renderRequirements(requirementsForGroup(requirements, group.groupId)),
        el('h4', { class: 'sb-subheading' }, 'Steps in order'),
        el('ol', { class: 'sb-steps' }, steps.map(renderStep))
    );
}

/**
 * @param {object}   options
 * @param {object[]} options.groups       dataset.groups
 * @param {object[]} options.requirements dataset.requirements
 * @param {object[]} options.capabilities dataset.capabilities, for capability names
 */
export function renderGroups({ groups, requirements, capabilities }) {
    const index = capabilityIndex(capabilities);
    return section(
        {
            id: 'sb-groups',
            title: 'Test groups and requirements',
            intro: 'Each test group needs a specimen of exactly the required revision. Steps are listed in execution order.'
        },
        groups.length === 0
            ? el('p', { class: 'sb-empty' }, 'This project has no test groups.')
            : el('div', { class: 'sb-groups' },
                groups.map((group, position) => renderGroup(group, position, requirements, index)))
    );
}
