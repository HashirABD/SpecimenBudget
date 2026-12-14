// Dataset validation for SpecimenBudget.
//
// This module provides a single pure function, validateDataset, that accepts the
// four core entity collections and returns a list of all integrity errors found.
//
// Design principles:
//   - Collect ALL errors in a single pass — do not stop at the first violation.
//   - Return a plain { valid: boolean, errors: string[] } object.
//   - No I/O, no side effects, no imports from @forge/api.
//   - Checks are numbered and documented in the order they appear below so they
//     can be cross-referenced against the specification.

'use strict';

/**
 * Validates the internal consistency of a SpecimenBudget dataset.
 *
 * @param {Object}   dataset
 * @param {Object[]} dataset.specimens     - Array of Specimen objects.
 * @param {Object[]} dataset.capabilities  - Array of TestCapability objects.
 * @param {Object[]} dataset.groups        - Array of TestGroup objects.
 * @param {Object[]} dataset.requirements  - Array of TestRequirement objects.
 * @returns {{ valid: boolean, errors: string[] }}
 */
function validateDataset({ specimens, capabilities, groups, requirements }) {
    // Accumulate every error message found during validation.
    const errors = [];

    // -----------------------------------------------------------------------
    // Check 1 — Unique specimenIds
    // -----------------------------------------------------------------------
    const specimenIdsSeen = new Set();
    (specimens || []).forEach((s) => {
        if (specimenIdsSeen.has(s.specimenId)) {
            errors.push('Duplicate specimenId: ' + JSON.stringify(s.specimenId));
        }
        specimenIdsSeen.add(s.specimenId);
    });

    // -----------------------------------------------------------------------
    // Check 2 — Unique capabilityIds among capabilities
    // -----------------------------------------------------------------------
    const capabilityIdsSeen = new Set();
    (capabilities || []).forEach((c) => {
        if (capabilityIdsSeen.has(c.capabilityId)) {
            errors.push('Duplicate capabilityId: ' + JSON.stringify(c.capabilityId));
        }
        capabilityIdsSeen.add(c.capabilityId);
    });

    // Build a lookup map for capabilities so later checks can resolve by ID.
    // We use the capabilities array directly (capabilityIdsSeen may contain dupes
    // which are already flagged; use the first occurrence for subsequent checks).
    const capabilityById = new Map();
    (capabilities || []).forEach((c) => {
        if (!capabilityById.has(c.capabilityId)) {
            capabilityById.set(c.capabilityId, c);
        }
    });

    // -----------------------------------------------------------------------
    // Check 3 — Unique groupIds among groups
    // -----------------------------------------------------------------------
    const groupIdsSeen = new Set();
    (groups || []).forEach((g) => {
        if (groupIdsSeen.has(g.groupId)) {
            errors.push('Duplicate groupId: ' + JSON.stringify(g.groupId));
        }
        groupIdsSeen.add(g.groupId);
    });

    // -----------------------------------------------------------------------
    // Check 4 — Unique requirementIds among requirements
    // -----------------------------------------------------------------------
    const requirementIdsSeen = new Set();
    (requirements || []).forEach((r) => {
        if (requirementIdsSeen.has(r.requirementId)) {
            errors.push('Duplicate requirementId: ' + JSON.stringify(r.requirementId));
        }
        requirementIdsSeen.add(r.requirementId);
    });

    // -----------------------------------------------------------------------
    // Check 5 — Each specimen's capabilityIds references a known capabilityId
    // -----------------------------------------------------------------------
    (specimens || []).forEach((s) => {
        (s.capabilityIds || []).forEach((capId) => {
            if (!capabilityById.has(capId)) {
                errors.push(
                    'Specimen ' + JSON.stringify(s.specimenId) +
                    ' references unknown capabilityId ' + JSON.stringify(capId)
                );
            }
        });
    });

    // -----------------------------------------------------------------------
    // Check 6 — Each requirement's groupId references a known groupId
    // -----------------------------------------------------------------------
    (requirements || []).forEach((r) => {
        if (!groupIdsSeen.has(r.groupId)) {
            errors.push(
                'Requirement ' + JSON.stringify(r.requirementId) +
                ' references unknown groupId ' + JSON.stringify(r.groupId)
            );
        }
    });

    // -----------------------------------------------------------------------
    // Check 7 — Each group must have exactly one requirement
    // (MVP constraint: no group gets zero or two or more requirements)
    // -----------------------------------------------------------------------
    // Count requirements per groupId.
    const requirementsPerGroup = new Map();
    (requirements || []).forEach((r) => {
        requirementsPerGroup.set(r.groupId, (requirementsPerGroup.get(r.groupId) || 0) + 1);
    });
    // Every known group must appear exactly once.
    (groups || []).forEach((g) => {
        const count = requirementsPerGroup.get(g.groupId) || 0;
        if (count === 0) {
            errors.push(
                'Group ' + JSON.stringify(g.groupId) +
                ' has no requirement (each group must have exactly one)'
            );
        } else if (count > 1) {
            errors.push(
                'Group ' + JSON.stringify(g.groupId) +
                ' has ' + count + ' requirements (each group must have exactly one)'
            );
        }
    });

    // -----------------------------------------------------------------------
    // Check 8 — Globally unique stepIds across all steps in all groups
    // -----------------------------------------------------------------------
    const stepIdsSeen = new Set();
    (groups || []).forEach((g) => {
        (g.steps || []).forEach((step) => {
            if (stepIdsSeen.has(step.stepId)) {
                errors.push(
                    'Duplicate stepId ' + JSON.stringify(step.stepId) +
                    ' found in group ' + JSON.stringify(g.groupId)
                );
            }
            stepIdsSeen.add(step.stepId);
        });
    });

    // -----------------------------------------------------------------------
    // Per-group checks (9–12) — iterate once over groups and their steps
    // -----------------------------------------------------------------------
    (groups || []).forEach((g) => {
        const steps = g.steps || [];

        // Sort a local copy by order so we can check for gaps and ordering rules.
        const sortedSteps = [...steps].sort((a, b) => a.order - b.order);

        // Build a map of stepId → step for prerequisite lookups within this group.
        const stepByIdInGroup = new Map(steps.map((s) => [s.stepId, s]));

        // Check 9 — Steps must be ordered 1, 2, 3, ... with no gaps.
        sortedSteps.forEach((step, index) => {
            const expectedOrder = index + 1;
            if (step.order !== expectedOrder) {
                errors.push(
                    'Group ' + JSON.stringify(g.groupId) +
                    ': step ' + JSON.stringify(step.stepId) +
                    ' has order=' + step.order +
                    ' but expected order=' + expectedOrder +
                    ' (steps must be 1-indexed with no gaps)'
                );
            }
        });

        // Check 10 — prerequisiteStepId (when non-null) must reference a stepId
        //            that (a) exists in this group and (b) has a lower order value.
        sortedSteps.forEach((step) => {
            if (step.prerequisiteStepId !== null) {
                const prereq = stepByIdInGroup.get(step.prerequisiteStepId);
                if (!prereq) {
                    // The prerequisite stepId does not exist in this group at all.
                    errors.push(
                        'Group ' + JSON.stringify(g.groupId) +
                        ': step ' + JSON.stringify(step.stepId) +
                        ' prerequisiteStepId ' + JSON.stringify(step.prerequisiteStepId) +
                        ' does not exist within this group'
                    );
                } else if (prereq.order >= step.order) {
                    // The prerequisite must have a strictly lower order value.
                    errors.push(
                        'Group ' + JSON.stringify(g.groupId) +
                        ': step ' + JSON.stringify(step.stepId) +
                        ' (order=' + step.order + ')' +
                        ' prerequisiteStepId ' + JSON.stringify(step.prerequisiteStepId) +
                        ' has order=' + prereq.order +
                        ' which is not lower (prerequisite must precede its dependent step)'
                    );
                }
            }
        });

        // Check 11: Validate step capability references and destructive flags.
        sortedSteps.forEach((step) => {
            const cap = capabilityById.get(step.capabilityId);
            if (!cap) {
                errors.push('Group ' + JSON.stringify(g.groupId) +
                    ': step ' + JSON.stringify(step.stepId) +
                    ' references unknown capabilityId ' + JSON.stringify(step.capabilityId));
            } else if (step.isDestructive !== cap.isDestructive) {
                errors.push(
                    'Group ' + JSON.stringify(g.groupId) +
                    ': step ' + JSON.stringify(step.stepId) +
                    ' isDestructive=' + step.isDestructive +
                    ' does not match capability ' + JSON.stringify(step.capabilityId) +
                    ' isDestructive=' + cap.isDestructive
                );
            }
        });

        // Check 12 — No step may appear after a destructive step (the destructive
        //            step must be last). Identify the first destructive step by order
        //            and report any step with a higher order value.
        const firstDestructiveStep = sortedSteps.find((s) => s.isDestructive);
        if (firstDestructiveStep) {
            sortedSteps.forEach((step) => {
                if (step.order > firstDestructiveStep.order) {
                    errors.push(
                        'Group ' + JSON.stringify(g.groupId) +
                        ': step ' + JSON.stringify(step.stepId) +
                        ' (order=' + step.order + ')' +
                        ' appears after destructive step ' +
                        JSON.stringify(firstDestructiveStep.stepId) +
                        ' (order=' + firstDestructiveStep.order + ');' +
                        ' the destructive step must be last'
                    );
                }
            });
        }
    });

    // -----------------------------------------------------------------------
    // Check 13 — isReserveAuthorized=true is only allowed when isProtectedReserve=true
    // -----------------------------------------------------------------------
    (specimens || []).forEach((s) => {
        if (s.isReserveAuthorized === true && s.isProtectedReserve !== true) {
            errors.push(
                'Specimen ' + JSON.stringify(s.specimenId) +
                ' has isReserveAuthorized=true but isProtectedReserve=false' +
                ' (authorization is only valid for protected reserves)'
            );
        }
    });

    // -----------------------------------------------------------------------
    // Check 14 — isAvailable=true with isQuarantined=true is logically inconsistent
    // -----------------------------------------------------------------------
    (specimens || []).forEach((s) => {
        if (s.isAvailable === true && s.isQuarantined === true) {
            errors.push(
                'Specimen ' + JSON.stringify(s.specimenId) +
                ' has isAvailable=true and isQuarantined=true simultaneously' +
                ' (a quarantined specimen cannot be available)'
            );
        }
    });

    return { valid: errors.length === 0, errors };
}

module.exports = { validateDataset };
