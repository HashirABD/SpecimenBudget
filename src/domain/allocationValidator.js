// Independent allocation validator for SpecimenBudget.
//
// validateAllocation(dataset, plan) re-derives every hard allocation constraint
// from the dataset and checks the proposed plan against it. It is deliberately
// independent of the assignment engine: it does not require, call or trust
// ./assignmentEngine, it does not re-solve the problem, and it reads only
// plan.status, plan.assignments and plan.reserveUsedCount. Anything a plan
// claims about itself (diagnostics, eligibility lists, solutionCount) is
// ignored, so a forged or hand-edited plan cannot talk its way past this check.
//
// This is a checker, not a solver. It verifies FEASIBILITY, not optimality: any
// plan that satisfies the hard constraints is accepted, including one that
// differs from the engine's preferred answer and one that burns an authorized
// protected reserve where an ordinary specimen would also have served.
//
// SCOPE BOUNDARY: a valid allocation says only which specimen MAY be used for
// which test group. It does NOT authorize destructive test execution, and it
// does not prove that prerequisite step evidence exists. Verifying evidence and
// gating the destructive step remains the Destruction Check's responsibility.

'use strict';

const { validateDataset } = require('./validation');
const {
    createSpecimen,
    createTestCapability,
    createTestStep,
    createTestGroup,
    createTestRequirement
} = require('./model');

// ---------------------------------------------------------------------------
// Local limits
// ---------------------------------------------------------------------------
// The supported dataset bounds are declared here rather than imported from the
// engine. An independent checker that borrowed the engine's constants would
// inherit the engine's mistakes along with them.

const MAX_SPECIMENS = 8;
const MAX_GROUPS = 8;

// The only plan status this validator will accept.
const STATUS_FEASIBLE = 'feasible';

// ---------------------------------------------------------------------------
// Error codes
// ---------------------------------------------------------------------------
// Machine-readable codes. Callers (tests, UI, Rovo actions) should branch on
// error.code; the human-readable message is for display only and may change.

const ERROR_CODES = Object.freeze({
    // Input shape / preconditions
    invalidDatasetShape: 'invalidDatasetShape',
    invalidPlanShape: 'invalidPlanShape',
    emptyDataset: 'emptyDataset',
    unsupportedSize: 'unsupportedSize',
    datasetValidationFailed: 'datasetValidationFailed',

    // Plan-level
    planNotFeasible: 'planNotFeasible',
    malformedAssignment: 'malformedAssignment',

    // Coverage and referential integrity
    missingGroupAssignment: 'missingGroupAssignment',
    duplicateGroupAssignment: 'duplicateGroupAssignment',
    unknownGroup: 'unknownGroup',
    unknownSpecimen: 'unknownSpecimen',
    duplicateSpecimenAssignment: 'duplicateSpecimenAssignment',

    // Per-assignment constraints
    specimenUnavailable: 'specimenUnavailable',
    specimenQuarantined: 'specimenQuarantined',
    revisionMismatch: 'revisionMismatch',
    forgedSpecimenRevision: 'forgedSpecimenRevision',
    missingCapabilities: 'missingCapabilities',
    unauthorizedProtectedReserve: 'unauthorizedProtectedReserve',

    // Aggregate
    reserveCountMismatch: 'reserveCountMismatch',

    // Last-resort safety net; see the try/catch in validateAllocation.
    validatorInternalError: 'validatorInternalError'
});

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value) {
    return typeof value === 'string' && value.trim() !== '';
}

function isIntegerAtLeast(value, min) {
    return Number.isInteger(value) && value >= min;
}

/**
 * Builds a frozen error. Context fields (groupId, specimenId, ...) are spread
 * first so that `code` and `message` always win — a context key can never
 * overwrite the code callers branch on.
 */
function makeError(code, message, context) {
    return Object.freeze(Object.assign({}, context || {}, { code, message }));
}

/**
 * Returns a description for every hole or non-object element in `collection`.
 *
 * Sparse arrays matter here: forEach/map silently skip holes, so a plan checked
 * with those methods could appear complete while entities are missing. Index
 * membership (`i in collection`) is the only reliable way to spot a hole.
 */
function findElementViolations(collection, collectionName) {
    const violations = [];
    for (let index = 0; index < collection.length; index += 1) {
        if (!(index in collection)) {
            violations.push(collectionName + '[' + index + '] is a hole (sparse arrays are not accepted)');
        } else if (!isPlainObject(collection[index])) {
            violations.push(
                collectionName + '[' + index + '] must be a non-null object (got ' +
                JSON.stringify(collection[index]) + ')'
            );
        }
    }
    return violations;
}

/** Distinct capabilityIds required by a group's steps, in first-seen order. */
function requiredCapabilityIds(group) {
    const seen = [];
    (group.steps || []).forEach((step) => {
        if (step && isNonEmptyString(step.capabilityId) && !seen.includes(step.capabilityId)) {
            seen.push(step.capabilityId);
        }
    });
    return seen;
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/**
 * Validates a proposed allocation plan against the dataset it claims to solve.
 *
 * Neither argument is mutated. The plan is never repaired, and no specimen flag
 * (least of all isReserveAuthorized) is ever set as a side effect.
 *
 * @param {Object}   dataset
 * @param {Object[]} dataset.specimens
 * @param {Object[]} dataset.capabilities
 * @param {Object[]} dataset.groups
 * @param {Object[]} dataset.requirements
 * @param {Object}   plan                     - Only status, assignments and reserveUsedCount are read.
 * @param {string}   plan.status
 * @param {Object[]} plan.assignments         - [{ groupId, specimenId, specimenRevision }]
 * @param {number}   plan.reserveUsedCount
 * @returns {{ valid: boolean, errors: Array<{ code: string, message: string }> }}
 */
function validateAllocation(dataset, plan) {
    try {
        return validateAllocationUnsafe(dataset, plan);
    } catch (unexpectedError) {
        // Malformed input must never escape as an exception: report it instead.
        const message = unexpectedError && unexpectedError.message
            ? unexpectedError.message
            : String(unexpectedError);
        return {
            valid: false,
            errors: [makeError(
                ERROR_CODES.validatorInternalError,
                'Unexpected internal error while validating the allocation: ' + message
            )]
        };
    }
}

/**
 * The real implementation. Checks run in the documented order and short-circuit
 * only where continuing would produce meaningless follow-on errors.
 *
 * @param {Object} dataset
 * @param {Object} plan
 * @returns {{ valid: boolean, errors: Object[] }}
 */
function validateAllocationUnsafe(dataset, plan) {
    const errors = [];
    const done = () => ({ valid: errors.length === 0, errors });

    // -----------------------------------------------------------------------
    // 1. Input shape
    // -----------------------------------------------------------------------
    if (!isPlainObject(dataset)) {
        errors.push(makeError(
            ERROR_CODES.invalidDatasetShape,
            'dataset must be a non-null object (got ' + JSON.stringify(dataset) + ')'
        ));
    }
    if (!isPlainObject(plan)) {
        errors.push(makeError(
            ERROR_CODES.invalidPlanShape,
            'plan must be a non-null object (got ' + JSON.stringify(plan) + ')'
        ));
    }
    if (errors.length > 0) {
        return done();
    }

    const { specimens, capabilities, groups, requirements } = dataset;
    const collections = [
        ['specimens', specimens],
        ['capabilities', capabilities],
        ['groups', groups],
        ['requirements', requirements]
    ];

    collections.forEach(([name, collection]) => {
        if (!Array.isArray(collection)) {
            errors.push(makeError(
                ERROR_CODES.invalidDatasetShape,
                'dataset.' + name + ' must be an array (got ' + JSON.stringify(collection) + ')'
            ));
        }
    });
    if (errors.length > 0) {
        // Without arrays there is nothing left to inspect.
        return done();
    }

    if (specimens.length === 0) {
        errors.push(makeError(ERROR_CODES.emptyDataset, 'dataset.specimens must not be empty'));
    }
    if (groups.length === 0) {
        errors.push(makeError(ERROR_CODES.emptyDataset, 'dataset.groups must not be empty'));
    }

    collections.forEach(([name, collection]) => {
        findElementViolations(collection, 'dataset.' + name).forEach((violation) => {
            errors.push(makeError(ERROR_CODES.invalidDatasetShape, violation));
        });
    });
    if (errors.length > 0) {
        return done();
    }

    // -----------------------------------------------------------------------
    // 2. Size limit
    // -----------------------------------------------------------------------
    if (specimens.length > MAX_SPECIMENS || groups.length > MAX_GROUPS) {
        errors.push(makeError(
            ERROR_CODES.unsupportedSize,
            'dataset size is unsupported: at most ' + MAX_SPECIMENS + ' specimens and ' +
            MAX_GROUPS + ' groups are supported (got ' + specimens.length + ' specimens and ' +
            groups.length + ' groups)',
            { specimenCount: specimens.length, groupCount: groups.length }
        ));
        return done();
    }

    // -----------------------------------------------------------------------
    // 3. Dataset structural validity
    // -----------------------------------------------------------------------
    // Reusing validateDataset is safe for independence: it checks the dataset's
    // own internal consistency and knows nothing about plans or allocation.
    // Validate required entity fields before checking relationships.
    const shapeChecks = [
        ['specimens', specimens, s => {
            if (!Array.isArray(s.capabilityIds) ||
                [...s.capabilityIds].some(id => !isNonEmptyString(id))) {
                throw new TypeError('Invalid specimen capabilityIds');
            }

            createSpecimen(
                s.specimenId, s.name, s.revision,
                s.isAvailable, s.isQuarantined,
                s.isProtectedReserve, s.isReserveAuthorized,
                s.capabilityIds
            );
        }],

        ['capabilities', capabilities, c => {
            createTestCapability(
                c.capabilityId, c.name, c.isDestructive
            );
        }],

        ['groups', groups, g => {
            createTestGroup(
                g.groupId, g.name, g.requiredRevision, g.steps
            );

            for (const step of g.steps) {
                if (!isPlainObject(step)) {
                    throw new TypeError('Invalid or missing test step');
                }

                createTestStep(
                    step.stepId, step.capabilityId,
                    step.order, step.isDestructive,
                    step.prerequisiteStepId
                );
            }
        }],

        ['requirements', requirements, r => {
            createTestRequirement(
                r.requirementId, r.groupId, r.status
            );
        }]
    ];

    for (const [name, entities, check] of shapeChecks) {
        entities.forEach((entity, index) => {
            try {
                check(entity);
            } catch (error) {
                errors.push(makeError(
                    ERROR_CODES.invalidDatasetShape,
                    name + '[' + index + ']: ' + error.message
                ));
            }
        });
    }

    if (errors.length > 0) {
        return done();
    }

    const datasetResult = validateDataset({ specimens, capabilities, groups, requirements });
    if (!datasetResult.valid) {
        datasetResult.errors.forEach((message) => {
            errors.push(makeError(ERROR_CODES.datasetValidationFailed, 'dataset is invalid: ' + message));
        });
        // Allocation checks derived from a broken dataset would be meaningless.
        return done();
    }

    // -----------------------------------------------------------------------
    // 4. Plan status
    // -----------------------------------------------------------------------
    if (plan.status !== STATUS_FEASIBLE) {
        errors.push(makeError(
            ERROR_CODES.planNotFeasible,
            'plan.status must be ' + JSON.stringify(STATUS_FEASIBLE) +
            ' (got ' + JSON.stringify(plan.status) + ')',
            { status: plan.status }
        ));
        return done();
    }

    // -----------------------------------------------------------------------
    // 5. Assignments shape
    // -----------------------------------------------------------------------
    const assignments = plan.assignments;
    if (!Array.isArray(assignments)) {
        errors.push(makeError(
            ERROR_CODES.invalidPlanShape,
            'plan.assignments must be an array (got ' + JSON.stringify(assignments) + ')'
        ));
        return done();
    }

    findElementViolations(assignments, 'plan.assignments').forEach((violation) => {
        errors.push(makeError(ERROR_CODES.malformedAssignment, violation));
    });
    if (errors.length === 0) {
        assignments.forEach((assignment, index) => {
            const label = 'plan.assignments[' + index + ']';
            if (!isNonEmptyString(assignment.groupId)) {
                errors.push(makeError(
                    ERROR_CODES.malformedAssignment,
                    label + '.groupId must be a non-empty string (got ' +
                    JSON.stringify(assignment.groupId) + ')'
                ));
            }
            if (!isNonEmptyString(assignment.specimenId)) {
                errors.push(makeError(
                    ERROR_CODES.malformedAssignment,
                    label + '.specimenId must be a non-empty string (got ' +
                    JSON.stringify(assignment.specimenId) + ')'
                ));
            }
            if (!isIntegerAtLeast(assignment.specimenRevision, 1)) {
                errors.push(makeError(
                    ERROR_CODES.malformedAssignment,
                    label + '.specimenRevision must be an integer >= 1 (got ' +
                    JSON.stringify(assignment.specimenRevision) + ')'
                ));
            }
        });
    }
    if (errors.length > 0) {
        // Coverage and constraint checks key off these fields, so stop here.
        return done();
    }

    // Lookups rebuilt from the dataset — never from anything the plan asserts.
    const groupById = new Map(groups.map((group) => [group.groupId, group]));
    const specimenById = new Map(specimens.map((specimen) => [specimen.specimenId, specimen]));

    // -----------------------------------------------------------------------
    // 6. Group coverage — every dataset group assigned exactly once
    // -----------------------------------------------------------------------
    const assignmentCountByGroupId = new Map();
    assignments.forEach((assignment) => {
        const count = assignmentCountByGroupId.get(assignment.groupId) || 0;
        assignmentCountByGroupId.set(assignment.groupId, count + 1);
    });

    assignmentCountByGroupId.forEach((count, groupId) => {
        if (!groupById.has(groupId)) {
            errors.push(makeError(
                ERROR_CODES.unknownGroup,
                'plan assigns unknown groupId ' + JSON.stringify(groupId),
                { groupId }
            ));
        }
        if (count > 1) {
            errors.push(makeError(
                ERROR_CODES.duplicateGroupAssignment,
                'group ' + JSON.stringify(groupId) + ' is assigned ' + count +
                ' times (each group must be assigned exactly once)',
                { groupId, assignmentCount: count }
            ));
        }
    });

    groups.forEach((group) => {
        if (!assignmentCountByGroupId.has(group.groupId)) {
            errors.push(makeError(
                ERROR_CODES.missingGroupAssignment,
                'group ' + JSON.stringify(group.groupId) + ' has no assignment',
                { groupId: group.groupId }
            ));
        }
    });

    // -----------------------------------------------------------------------
    // 7 & 8. Specimen existence and single use
    // -----------------------------------------------------------------------
    const assignmentCountBySpecimenId = new Map();
    assignments.forEach((assignment) => {
        const count = assignmentCountBySpecimenId.get(assignment.specimenId) || 0;
        assignmentCountBySpecimenId.set(assignment.specimenId, count + 1);
    });

    assignmentCountBySpecimenId.forEach((count, specimenId) => {
        if (!specimenById.has(specimenId)) {
            errors.push(makeError(
                ERROR_CODES.unknownSpecimen,
                'plan assigns unknown specimenId ' + JSON.stringify(specimenId),
                { specimenId }
            ));
        }
        if (count > 1) {
            errors.push(makeError(
                ERROR_CODES.duplicateSpecimenAssignment,
                'specimen ' + JSON.stringify(specimenId) + ' is assigned to ' + count +
                ' groups (a specimen may serve at most one group)',
                { specimenId, assignmentCount: count }
            ));
        }
    });

    // -----------------------------------------------------------------------
    // 9. Per-assignment constraints, each recomputed from the dataset
    // -----------------------------------------------------------------------
    assignments.forEach((assignment) => {
        const group = groupById.get(assignment.groupId);
        const specimen = specimenById.get(assignment.specimenId);
        // Unknown ids are already reported; there is nothing to recompute here.
        if (!group || !specimen) {
            return;
        }

        const context = { groupId: group.groupId, specimenId: specimen.specimenId };

        if (specimen.isAvailable !== true) {
            errors.push(makeError(
                ERROR_CODES.specimenUnavailable,
                'specimen ' + JSON.stringify(specimen.specimenId) + ' is not available but is assigned to group ' +
                JSON.stringify(group.groupId),
                context
            ));
        }

        if (specimen.isQuarantined === true) {
            errors.push(makeError(
                ERROR_CODES.specimenQuarantined,
                'specimen ' + JSON.stringify(specimen.specimenId) + ' is quarantined but is assigned to group ' +
                JSON.stringify(group.groupId),
                context
            ));
        }

        // Exact revision match: a different revision is a different physical
        // configuration, so a higher revision is not an acceptable substitute.
        if (specimen.revision !== group.requiredRevision) {
            errors.push(makeError(
                ERROR_CODES.revisionMismatch,
                'specimen ' + JSON.stringify(specimen.specimenId) + ' is revision ' + specimen.revision +
                ' but group ' + JSON.stringify(group.groupId) + ' requires revision ' + group.requiredRevision,
                Object.assign({}, context, {
                    specimenRevision: specimen.revision,
                    requiredRevision: group.requiredRevision
                })
            ));
        }

        // The revision the plan reports must match the dataset's own record,
        // otherwise a plan could claim a revision its specimen does not have.
        if (assignment.specimenRevision !== specimen.revision) {
            errors.push(makeError(
                ERROR_CODES.forgedSpecimenRevision,
                'assignment for group ' + JSON.stringify(group.groupId) + ' claims specimen ' +
                JSON.stringify(specimen.specimenId) + ' is revision ' + assignment.specimenRevision +
                ' but the dataset records revision ' + specimen.revision,
                Object.assign({}, context, {
                    claimedRevision: assignment.specimenRevision,
                    actualRevision: specimen.revision
                })
            ));
        }

        const specimenCapabilityIds = Array.isArray(specimen.capabilityIds) ? specimen.capabilityIds : [];
        const missingCapabilityIds = requiredCapabilityIds(group)
            .filter((capabilityId) => !specimenCapabilityIds.includes(capabilityId));
        if (missingCapabilityIds.length > 0) {
            errors.push(makeError(
                ERROR_CODES.missingCapabilities,
                'specimen ' + JSON.stringify(specimen.specimenId) + ' is missing capabilities ' +
                JSON.stringify(missingCapabilityIds) + ' required by group ' + JSON.stringify(group.groupId),
                Object.assign({}, context, { missingCapabilityIds })
            ));
        }

        if (specimen.isProtectedReserve === true && specimen.isReserveAuthorized !== true) {
            errors.push(makeError(
                ERROR_CODES.unauthorizedProtectedReserve,
                'specimen ' + JSON.stringify(specimen.specimenId) +
                ' is a protected reserve that has not been authorized for use, but is assigned to group ' +
                JSON.stringify(group.groupId),
                context
            ));
        }
    });

    // -----------------------------------------------------------------------
    // 10. reserveUsedCount
    // -----------------------------------------------------------------------
    // Recounted from the dataset's isProtectedReserve flags over the distinct
    // specimens the plan assigns; the plan's own figure is only ever compared.
    let expectedReserveUsedCount = 0;
    assignmentCountBySpecimenId.forEach((count, specimenId) => {
        const specimen = specimenById.get(specimenId);
        if (specimen && specimen.isProtectedReserve === true) {
            expectedReserveUsedCount += 1;
        }
    });

    if (plan.reserveUsedCount !== expectedReserveUsedCount) {
        errors.push(makeError(
            ERROR_CODES.reserveCountMismatch,
            'plan.reserveUsedCount is ' + JSON.stringify(plan.reserveUsedCount) +
            ' but ' + expectedReserveUsedCount + ' protected reserve specimen(s) are assigned',
            { reportedReserveUsedCount: plan.reserveUsedCount, expectedReserveUsedCount }
        ));
    }

    return done();
}

module.exports = {
    validateAllocation,
    ERROR_CODES,
    MAX_SPECIMENS,
    MAX_GROUPS
};
