// Deterministic assignment engine for SpecimenBudget.
//
// This module exposes a single pure function, solveAllocation(dataset), which
// allocates exactly one specimen to each test group under a fixed set of hard
// constraints.
//
// WHAT THIS MODULE IS
// -------------------
//   - A plain, exhaustive depth-first search with backtracking over the groups.
//   - Completely deterministic: the same dataset always produces the same result,
//     regardless of the order the entities appear in the input arrays.
//   - Pure: no I/O, no network, no Forge APIs, no randomness, no clock, no
//     mutation of the caller's data. It takes data in and gives data back.
//   - Dependency free: no optimisation library, no solver, no AI model. The
//     supported dataset size is deliberately capped (see MAX_SPECIMENS /
//     MAX_GROUPS) so brute force stays tractable.
//
// WHAT THIS MODULE IS NOT
// -----------------------
//   A feasible allocation says "this specimen may be used for this group". It
//   does NOT authorise destructive test execution. Checking that each step has
//   the required evidence and that prerequisites have passed is the separate
//   responsibility of the Destruction Check workflow validator
//   (see src/destructionCheck.js). Nothing in this module should be read as
//   granting execution permission.
//
// ERROR PHILOSOPHY
// ----------------
//   solveAllocation never throws. Anything wrong with the input is reported as
//   a result object with status 'invalid-input' and a list of human-readable
//   error strings. The whole body is additionally wrapped in a try/catch as a
//   final safety net, so even an unforeseen bug cannot escape as an unhandled
//   exception into a Forge function.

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
// Tunable limits
// ---------------------------------------------------------------------------

// The search is exhaustive, so the worst case grows factorially. Eight groups
// and eight specimens bound the search at 8! = 40,320 leaf assignments, which
// runs in milliseconds. Anything larger is rejected as unsupported input rather
// than silently taking a long time.
const MAX_SPECIMENS = 8;
const MAX_GROUPS = 8;

// ---------------------------------------------------------------------------
// Diagnostic reason codes
// ---------------------------------------------------------------------------
// These are the machine-readable codes placed in diagnostics.ineligibilityReasons.
// Callers (tests, UI, Rovo actions) should branch on the code, not on prose.

const REASON_UNAVAILABLE = 'unavailable';
const REASON_QUARANTINED = 'quarantined';
const REASON_REVISION_MISMATCH = 'revisionMismatch';
const REASON_MISSING_CAPABILITIES = 'missingCapabilities';
const REASON_UNAUTHORIZED_PROTECTED_RESERVE = 'unauthorizedProtectedReserve';

// The two mutually exclusive ways an otherwise well-formed dataset can fail.
const FAILURE_NO_ELIGIBLE_SPECIMEN = 'no-eligible-specimen';
const FAILURE_GLOBAL_CONFLICT = 'global-conflict';

// Repeated verbatim in every result so the boundary of this module's authority
// travels with its output.
const DIAGNOSTICS_NOTE =
    'A feasible allocation only states which specimen may be used for which test group. ' +
    'It does NOT authorize destructive test execution. Verifying step evidence and ' +
    'prerequisite completion is the separate responsibility of the Destruction Check ' +
    'workflow validator.';

// ---------------------------------------------------------------------------
// Small generic helpers
// ---------------------------------------------------------------------------

/**
 * True when `value` is a string with at least one non-whitespace character.
 * @param {*} value
 * @returns {boolean}
 */
function isNonEmptyString(value) {
    return typeof value === 'string' && value.trim() !== '';
}

/**
 * True when `value` is an integer greater than or equal to `min`.
 * @param {*} value
 * @param {number} min
 * @returns {boolean}
 */
function isIntegerAtLeast(value, min) {
    return Number.isInteger(value) && value >= min;
}

/**
 * True when `value` is a non-null, non-array object.
 * @param {*} value
 * @returns {boolean}
 */
function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Locale-independent string comparison, suitable for Array.prototype.sort.
 *
 * We deliberately avoid String.prototype.localeCompare here: its ordering depends
 * on the host's locale data, which would make the engine's output differ between
 * a developer machine and the Forge runtime. Plain `<` / `>` compares UTF-16 code
 * units and is identical everywhere.
 *
 * @param {string} a
 * @param {string} b
 * @returns {number} -1, 0 or 1
 */
function compareStrings(a, b) {
    if (a < b) {
        return -1;
    }
    if (a > b) {
        return 1;
    }
    return 0;
}

/**
 * Compares two equal-length sequences of strings element by element.
 * Used to pick the lexicographically smallest assignment among equally good ones.
 *
 * @param {string[]} a
 * @param {string[]} b
 * @returns {number} -1 if a sorts first, 1 if b sorts first, 0 if identical
 */
function compareStringSequences(a, b) {
    const length = Math.min(a.length, b.length);
    for (let i = 0; i < length; i += 1) {
        const comparison = compareStrings(a[i], b[i]);
        if (comparison !== 0) {
            return comparison;
        }
    }
    // Shorter sequences sort first when one is a prefix of the other. In practice
    // every complete assignment has the same length, so this is defensive only.
    return compareStrings(String(a.length), String(b.length));
}

/**
 * Returns a sorted copy of `values` with duplicates removed.
 * Always returns a fresh array — the input is never touched.
 *
 * @param {string[]} values
 * @returns {string[]}
 */
function sortedUnique(values) {
    return [...new Set(values)].sort(compareStrings);
}

/**
 * Recursively freezes an object graph, children first, and returns it.
 *
 * Only ever called on structures this module built itself, so there is no risk
 * of freezing the caller's data.
 *
 * @param {*} value
 * @returns {*} the same value, now frozen
 */
function deepFreeze(value) {
    if (value === null || typeof value !== 'object') {
        return value;
    }
    Object.keys(value).forEach((key) => {
        deepFreeze(value[key]);
    });
    return Object.freeze(value);
}

/**
 * Builds a short human-readable label for an entity in an error message,
 * e.g. `specimens[2] ('SP-003')`.
 *
 * @param {string} collectionName
 * @param {number} index
 * @param {*} id
 * @returns {string}
 */
function describeEntity(collectionName, index, id) {
    const suffix = isNonEmptyString(id) ? ' (' + JSON.stringify(id) + ')' : '';
    return collectionName + '[' + index + ']' + suffix;
}

// ---------------------------------------------------------------------------
// Result construction
// ---------------------------------------------------------------------------

/**
 * Returns the diagnostics shape used before eligibility has been computed
 * (i.e. for every invalid-input result). Keeping the key set stable across all
 * statuses means callers never have to feature-detect.
 *
 * @returns {Object}
 */
function emptyDiagnostics() {
    return {
        eligibilityByGroup: [],
        ineligibilityReasons: [],
        failureMode: null,
        solutionCount: 0,
        note: DIAGNOSTICS_NOTE
    };
}

/**
 * Assembles and deep-freezes the single result object shape this module returns.
 *
 * @param {Object}   parts
 * @param {string}   parts.status           - 'feasible' | 'infeasible' | 'invalid-input'
 * @param {Object[]} [parts.assignments]    - [{ groupId, specimenId, specimenRevision }]
 * @param {number}   [parts.reserveUsedCount]
 * @param {Object}   parts.diagnostics
 * @param {string[]} [parts.errors]
 * @returns {Object} frozen result
 */
function buildResult({ status, assignments = [], reserveUsedCount = 0, diagnostics, errors = [] }) {
    return deepFreeze({
        status,
        assignments,
        reserveUsedCount,
        diagnostics,
        errors
    });
}

// ---------------------------------------------------------------------------
// Input shape validation
// ---------------------------------------------------------------------------

/**
 * Validates the structural shape of every specimen and pushes any problems onto
 * `errors`. Each specimen is first checked field by field (so the message names
 * the offending field precisely) and then, if those checks passed, passed through
 * the createSpecimen factory as a secondary safety net. Factory exceptions are
 * caught and converted to error strings — they never propagate.
 *
 * @param {Array} specimens
 * @param {string[]} errors - accumulator, mutated in place
 */
function checkSpecimenShapes(specimens, errors) {
    specimens.forEach((specimen, index) => {
        const label = describeEntity('specimens', index, specimen && specimen.specimenId);

        if (!isPlainObject(specimen)) {
            errors.push(label + ' must be an object (got ' + JSON.stringify(specimen) + ')');
            return;
        }

        // Field-by-field checks produce the clearest messages.
        const fieldErrors = [];
        if (!isNonEmptyString(specimen.specimenId)) {
            fieldErrors.push('specimenId must be a non-empty string (got ' + JSON.stringify(specimen.specimenId) + ')');
        }
        if (!isIntegerAtLeast(specimen.revision, 1)) {
            fieldErrors.push('revision must be an integer >= 1 (got ' + JSON.stringify(specimen.revision) + ')');
        }
        ['isAvailable', 'isQuarantined', 'isProtectedReserve', 'isReserveAuthorized'].forEach((flag) => {
            if (typeof specimen[flag] !== 'boolean') {
                fieldErrors.push(flag + ' must be a boolean (got ' + JSON.stringify(specimen[flag]) + ')');
            }
        });
        if (!Array.isArray(specimen.capabilityIds) || specimen.capabilityIds.length === 0) {
            fieldErrors.push('capabilityIds must be a non-empty array of non-empty strings (got ' +
                JSON.stringify(specimen.capabilityIds) + ')');
        } else {
            specimen.capabilityIds.forEach((capabilityId, capabilityIndex) => {
                if (!isNonEmptyString(capabilityId)) {
                    fieldErrors.push('capabilityIds[' + capabilityIndex + '] must be a non-empty string (got ' +
                        JSON.stringify(capabilityId) + ')');
                }
            });
        }

        if (fieldErrors.length > 0) {
            fieldErrors.forEach((message) => errors.push(label + ': ' + message));
            return;
        }

        // Secondary net: the domain factory enforces everything above plus any
        // additional invariants it knows about (e.g. a required `name`).
        try {
            createSpecimen(
                specimen.specimenId,
                specimen.name,
                specimen.revision,
                specimen.isAvailable,
                specimen.isQuarantined,
                specimen.isProtectedReserve,
                specimen.isReserveAuthorized,
                specimen.capabilityIds
            );
        } catch (factoryError) {
            errors.push(label + ': ' + factoryError.message);
        }
    });
}

/**
 * Validates the structural shape of every capability.
 *
 * @param {Array} capabilities
 * @param {string[]} errors - accumulator, mutated in place
 */
function checkCapabilityShapes(capabilities, errors) {
    capabilities.forEach((capability, index) => {
        const label = describeEntity('capabilities', index, capability && capability.capabilityId);

        if (!isPlainObject(capability)) {
            errors.push(label + ' must be an object (got ' + JSON.stringify(capability) + ')');
            return;
        }

        const fieldErrors = [];
        if (!isNonEmptyString(capability.capabilityId)) {
            fieldErrors.push('capabilityId must be a non-empty string (got ' + JSON.stringify(capability.capabilityId) + ')');
        }
        if (typeof capability.isDestructive !== 'boolean') {
            fieldErrors.push('isDestructive must be a boolean (got ' + JSON.stringify(capability.isDestructive) + ')');
        }

        if (fieldErrors.length > 0) {
            fieldErrors.forEach((message) => errors.push(label + ': ' + message));
            return;
        }

        try {
            createTestCapability(capability.capabilityId, capability.name, capability.isDestructive);
        } catch (factoryError) {
            errors.push(label + ': ' + factoryError.message);
        }
    });
}

/**
 * Validates the structural shape of every group and of the steps inside it.
 *
 * @param {Array} groups
 * @param {string[]} errors - accumulator, mutated in place
 */
function checkGroupShapes(groups, errors) {
    groups.forEach((group, index) => {
        const label = describeEntity('groups', index, group && group.groupId);

        if (!isPlainObject(group)) {
            errors.push(label + ' must be an object (got ' + JSON.stringify(group) + ')');
            return;
        }

        const fieldErrors = [];
        if (!isNonEmptyString(group.groupId)) {
            fieldErrors.push('groupId must be a non-empty string (got ' + JSON.stringify(group.groupId) + ')');
        }
        if (!isIntegerAtLeast(group.requiredRevision, 1)) {
            fieldErrors.push('requiredRevision must be an integer >= 1 (got ' + JSON.stringify(group.requiredRevision) + ')');
        }
        if (!Array.isArray(group.steps) || group.steps.length === 0) {
            fieldErrors.push('steps must be a non-empty array (got ' + JSON.stringify(group.steps) + ')');
        } else {
            group.steps.forEach((step, stepIndex) => {
                if (!isPlainObject(step)) {
                    fieldErrors.push('steps[' + stepIndex + '] must be an object (got ' + JSON.stringify(step) + ')');
                    return;
                }
                if (!isNonEmptyString(step.stepId)) {
                    fieldErrors.push('steps[' + stepIndex + '].stepId must be a non-empty string (got ' +
                        JSON.stringify(step.stepId) + ')');
                }
                if (!isNonEmptyString(step.capabilityId)) {
                    fieldErrors.push('steps[' + stepIndex + '].capabilityId must be a non-empty string (got ' +
                        JSON.stringify(step.capabilityId) + ')');
                }
            });
        }

        if (fieldErrors.length > 0) {
            fieldErrors.forEach((message) => errors.push(label + ': ' + message));
            return;
        }

        // Secondary net: run the group and each of its steps through the factories.
        try {
            group.steps.forEach((step) => {
                createTestStep(step.stepId, step.capabilityId, step.order, step.isDestructive, step.prerequisiteStepId);
            });
            createTestGroup(group.groupId, group.name, group.requiredRevision, group.steps);
        } catch (factoryError) {
            errors.push(label + ': ' + factoryError.message);
        }
    });
}

/**
 * Validates the structural shape of every requirement.
 *
 * @param {Array} requirements
 * @param {string[]} errors - accumulator, mutated in place
 */
function checkRequirementShapes(requirements, errors) {
    requirements.forEach((requirement, index) => {
        const label = describeEntity('requirements', index, requirement && requirement.requirementId);

        if (!isPlainObject(requirement)) {
            errors.push(label + ' must be an object (got ' + JSON.stringify(requirement) + ')');
            return;
        }

        const fieldErrors = [];
        if (!isNonEmptyString(requirement.requirementId)) {
            fieldErrors.push('requirementId must be a non-empty string (got ' +
                JSON.stringify(requirement.requirementId) + ')');
        }
        if (!isNonEmptyString(requirement.groupId)) {
            fieldErrors.push('groupId must be a non-empty string (got ' + JSON.stringify(requirement.groupId) + ')');
        }

        if (fieldErrors.length > 0) {
            fieldErrors.forEach((message) => errors.push(label + ': ' + message));
            return;
        }

        try {
            createTestRequirement(requirement.requirementId, requirement.groupId, requirement.status);
        } catch (factoryError) {
            errors.push(label + ': ' + factoryError.message);
        }
    });
}

// ---------------------------------------------------------------------------
// Eligibility
// ---------------------------------------------------------------------------

/**
 * Determines whether one specimen may be assigned to one group, and if not, why.
 *
 * These are the HARD constraints. They are never relaxed to obtain a solution:
 *   1. isAvailable === true
 *   2. isQuarantined === false
 *   3. revision === group.requiredRevision  (EXACT match — not ">=")
 *   4. the specimen's capabilityIds cover every capability the group's steps need
 *   5. a protected reserve may only be used when isReserveAuthorized === true
 *
 * Note constraint 5: the engine only ever READS isReserveAuthorized. It never
 * sets or infers it. Authorising a reserve is a deliberate human act performed
 * elsewhere.
 *
 * @param {Object}   specimen
 * @param {Object}   group
 * @param {string[]} requiredCapabilityIds - sorted unique capability IDs for the group
 * @returns {Object[]} array of structured failure reasons; empty means eligible
 */
function findIneligibilityReasons(specimen, group, requiredCapabilityIds) {
    const reasons = [];

    // 1. Physically available for assignment.
    if (specimen.isAvailable !== true) {
        reasons.push({ code: REASON_UNAVAILABLE });
    }

    // 2. Not quarantined.
    if (specimen.isQuarantined === true) {
        reasons.push({ code: REASON_QUARANTINED });
    }

    // 3. Revision must match EXACTLY. A later revision is a different physical
    //    configuration, not a newer-and-therefore-better one, so revision 2 is
    //    not a substitute for revision 1 (nor the other way round).
    if (specimen.revision !== group.requiredRevision) {
        reasons.push({
            code: REASON_REVISION_MISMATCH,
            expectedRevision: group.requiredRevision,
            actualRevision: specimen.revision
        });
    }

    // 4. The specimen must carry every capability the group's steps call for.
    const carried = new Set(specimen.capabilityIds);
    const missingCapabilityIds = requiredCapabilityIds.filter((capabilityId) => !carried.has(capabilityId));
    if (missingCapabilityIds.length > 0) {
        reasons.push({
            code: REASON_MISSING_CAPABILITIES,
            missingCapabilityIds
        });
    }

    // 5. Protected reserves stay untouched until explicitly authorised. This is
    //    the condition the quarantine-recovery scenario turns on, so it gets its
    //    own distinct, explicitly identifiable code.
    if (specimen.isProtectedReserve === true && specimen.isReserveAuthorized !== true) {
        reasons.push({ code: REASON_UNAUTHORIZED_PROTECTED_RESERVE });
    }

    return reasons;
}

// ---------------------------------------------------------------------------
// Conflict analysis
// ---------------------------------------------------------------------------

/**
 * Finds the smallest set of groups that collectively have fewer eligible
 * specimens than there are groups in the set.
 *
 * Why this works: assigning one distinct specimen to every group is exactly a
 * perfect matching problem. Hall's marriage theorem says such a matching exists
 * if and only if every set of groups has at least as many distinct eligible
 * specimens as it has groups. So whenever the search finds no complete
 * assignment, some set of groups must violate that condition — and that set is
 * precisely the group of competitors worth reporting to the operator.
 *
 * With at most MAX_GROUPS groups there are fewer than 256 subsets to inspect, so
 * a straight bitmask enumeration is entirely adequate.
 *
 * @param {Object[]} sortedGroups        - groups sorted ascending by groupId
 * @param {Map<string, string[]>} eligibleByGroupId
 * @returns {string[]|null} the offending groupIds (sorted), or null if none found
 */
function findSmallestCompetingGroupSet(sortedGroups, eligibleByGroupId) {
    const groupCount = sortedGroups.length;
    let bestSubset = null;

    // Masks are enumerated in ascending numeric order, which is deterministic;
    // we keep the first subset of the smallest size that violates the condition.
    for (let mask = 1; mask < (1 << groupCount); mask += 1) {
        const subsetGroupIds = [];
        const unionOfEligible = new Set();

        for (let i = 0; i < groupCount; i += 1) {
            if ((mask & (1 << i)) !== 0) {
                const group = sortedGroups[i];
                subsetGroupIds.push(group.groupId);
                (eligibleByGroupId.get(group.groupId) || []).forEach((specimenId) => unionOfEligible.add(specimenId));
            }
        }

        if (unionOfEligible.size < subsetGroupIds.length) {
            if (bestSubset === null || subsetGroupIds.length < bestSubset.length) {
                bestSubset = subsetGroupIds;
            }
        }
    }

    return bestSubset;
}

// ---------------------------------------------------------------------------
// The public entry point
// ---------------------------------------------------------------------------

/**
 * Allocates exactly one specimen to each test group.
 *
 * @param {Object}   dataset
 * @param {Object[]} dataset.specimens
 * @param {Object[]} dataset.capabilities
 * @param {Object[]} dataset.groups
 * @param {Object[]} dataset.requirements
 * @returns {{
 *   status: 'feasible'|'infeasible'|'invalid-input',
 *   assignments: Array<{ groupId: string, specimenId: string, specimenRevision: number }>,
 *   reserveUsedCount: number,
 *   diagnostics: Object,
 *   errors: string[]
 * }} a frozen result object
 */
function solveAllocation(dataset) {
    try {
        return solveAllocationUnsafe(dataset);
    } catch (unexpectedError) {
        // Final safety net. Reaching here means this module has a bug, but a bug
        // must still surface as data rather than as a thrown exception.
        const message = unexpectedError && unexpectedError.message
            ? unexpectedError.message
            : String(unexpectedError);
        return buildResult({
            status: 'invalid-input',
            diagnostics: emptyDiagnostics(),
            errors: ['Unexpected internal error while solving the allocation: ' + message]
        });
    }
}

/**
 * The real implementation. Named "unsafe" only because it is allowed to throw —
 * solveAllocation wraps it so callers never see an exception.
 *
 * @param {Object} dataset
 * @returns {Object} frozen result
 */
function solveAllocationUnsafe(dataset) {
    const errors = [];

    // -----------------------------------------------------------------------
    // Step 1 — the dataset itself must be an object.
    // -----------------------------------------------------------------------
    if (!isPlainObject(dataset)) {
        errors.push('dataset must be a non-null object (got ' + JSON.stringify(dataset) + ')');
        return buildResult({ status: 'invalid-input', diagnostics: emptyDiagnostics(), errors });
    }

    // -----------------------------------------------------------------------
    // Step 2 — each of the four collections must be an array.
    // -----------------------------------------------------------------------
    const collectionNames = ['specimens', 'capabilities', 'groups', 'requirements'];
    collectionNames.forEach((name) => {
        if (!Array.isArray(dataset[name])) {
            errors.push('dataset.' + name + ' must be an array (got ' + JSON.stringify(dataset[name]) + ')');
        }
    });
    if (errors.length > 0) {
        // Without arrays there is nothing further to inspect.
        return buildResult({ status: 'invalid-input', diagnostics: emptyDiagnostics(), errors });
    }

    const { specimens, capabilities, groups, requirements } = dataset;

    // -----------------------------------------------------------------------
    // Step 3 — an empty dataset is invalid input, not an infeasible problem.
    //          "There is nothing to solve" is a different answer from
    //          "I tried and no allocation exists".
    // -----------------------------------------------------------------------
    if (specimens.length === 0) {
        errors.push('dataset is empty: specimens must contain at least one specimen');
    }
    if (groups.length === 0) {
        errors.push('dataset is empty: groups must contain at least one test group');
    }
    if (errors.length > 0) {
        return buildResult({ status: 'invalid-input', diagnostics: emptyDiagnostics(), errors });
    }

    // -----------------------------------------------------------------------
    // Step 4 — shape-check every entity BEFORE any search. Malformed external
    //          input must never be able to produce a 'feasible' answer.
    // -----------------------------------------------------------------------
    checkSpecimenShapes(specimens, errors);
    checkCapabilityShapes(capabilities, errors);
    checkGroupShapes(groups, errors);
    checkRequirementShapes(requirements, errors);
    if (errors.length > 0) {
        return buildResult({ status: 'invalid-input', diagnostics: emptyDiagnostics(), errors });
    }

    // -----------------------------------------------------------------------
    // Step 5 — size bound. Checked before searching, because the whole point is
    //          to avoid running a factorial search on an oversized dataset.
    // -----------------------------------------------------------------------
    if (specimens.length > MAX_SPECIMENS || groups.length > MAX_GROUPS) {
        errors.push(
            'dataset size is unsupported: this engine performs an exhaustive search and supports ' +
            'at most ' + MAX_SPECIMENS + ' specimens and at most ' + MAX_GROUPS + ' groups ' +
            '(got ' + specimens.length + ' specimens and ' + groups.length + ' groups)'
        );
        const diagnostics = emptyDiagnostics();
        diagnostics.unsupportedSize = {
            specimenCount: specimens.length,
            groupCount: groups.length,
            maxSpecimens: MAX_SPECIMENS,
            maxGroups: MAX_GROUPS
        };
        return buildResult({ status: 'invalid-input', diagnostics, errors });
    }

    // -----------------------------------------------------------------------
    // Step 6 — reuse the existing dataset integrity validator. It covers
    //          referential integrity, uniqueness, step ordering and the
    //          destructive-step rules that this engine takes for granted.
    // -----------------------------------------------------------------------
    const datasetValidation = validateDataset({ specimens, capabilities, groups, requirements });
    if (!datasetValidation.valid) {
        datasetValidation.errors.forEach((message) => errors.push(message));
    }
    if (errors.length > 0) {
        return buildResult({ status: 'invalid-input', diagnostics: emptyDiagnostics(), errors });
    }

    // =======================================================================
    // The input is sound from here on. Everything below is pure search.
    // =======================================================================

    // -----------------------------------------------------------------------
    // Normalisation — work on sorted copies so the answer depends only on the
    // dataset's content, never on the order the caller happened to use.
    // `[...array]` copies first, so the caller's arrays are never sorted in place.
    // -----------------------------------------------------------------------
    const sortedGroups = [...groups].sort((a, b) => compareStrings(a.groupId, b.groupId));
    const sortedSpecimens = [...specimens].sort((a, b) => compareStrings(a.specimenId, b.specimenId));

    // Look-ups used while scoring and reporting.
    const specimenById = new Map(sortedSpecimens.map((specimen) => [specimen.specimenId, specimen]));

    // -----------------------------------------------------------------------
    // Eligibility pass — for every (group, specimen) pair decide eligible or not,
    // and record the structured reason when not.
    // -----------------------------------------------------------------------
    const eligibilityByGroup = [];
    const ineligibilityReasons = [];
    const eligibleByGroupId = new Map();

    sortedGroups.forEach((group) => {
        // The capabilities a group needs are the union of its steps' capabilities.
        // Sorted and de-duplicated so the diagnostics are order-independent.
        const requiredCapabilityIds = sortedUnique(group.steps.map((step) => step.capabilityId));
        const eligibleSpecimenIds = [];

        sortedSpecimens.forEach((specimen) => {
            const reasons = findIneligibilityReasons(specimen, group, requiredCapabilityIds);
            if (reasons.length === 0) {
                eligibleSpecimenIds.push(specimen.specimenId);
            } else {
                ineligibilityReasons.push({
                    groupId: group.groupId,
                    specimenId: specimen.specimenId,
                    failedConditions: reasons
                });
            }
        });

        eligibleByGroupId.set(group.groupId, eligibleSpecimenIds);
        eligibilityByGroup.push({
            groupId: group.groupId,
            requiredRevision: group.requiredRevision,
            requiredCapabilityIds,
            eligibleSpecimenIds
        });
    });

    const diagnostics = {
        eligibilityByGroup,
        ineligibilityReasons,
        failureMode: null,
        solutionCount: 0,
        note: DIAGNOSTICS_NOTE
    };

    // -----------------------------------------------------------------------
    // Exhaustive depth-first search with backtracking.
    //
    // Groups are visited in sorted order; for each group the eligible specimens
    // are tried in sorted order, skipping any specimen already taken by an
    // earlier group. That "already taken" check is what enforces "each specimen
    // serves at most one group"; reaching the last group enforces "every group
    // receives exactly one specimen". Because a group is assigned a single
    // specimen, all of that group's ordered steps are implicitly executed by
    // that same specimen.
    //
    // Every complete assignment is collected — the 8x8 bound keeps the total
    // below 8! = 40,320, so we can afford to look at all of them and then apply
    // the selection rules to the full set instead of guessing greedily.
    // -----------------------------------------------------------------------
    const solutions = [];
    const currentAssignment = [];
    const usedSpecimenIds = new Set();

    function search(groupIndex) {
        if (groupIndex === sortedGroups.length) {
            // Every group has a specimen — record a copy of this complete solution.
            solutions.push([...currentAssignment]);
            return;
        }

        const group = sortedGroups[groupIndex];
        const candidates = eligibleByGroupId.get(group.groupId) || [];

        candidates.forEach((specimenId) => {
            if (usedSpecimenIds.has(specimenId)) {
                return;
            }
            usedSpecimenIds.add(specimenId);
            currentAssignment.push(specimenId);

            search(groupIndex + 1);

            // Backtrack: undo this choice before trying the next candidate.
            currentAssignment.pop();
            usedSpecimenIds.delete(specimenId);
        });
    }

    search(0);
    diagnostics.solutionCount = solutions.length;

    // -----------------------------------------------------------------------
    // No complete assignment — classify the failure so the operator knows
    // whether to fix a specimen or to rethink the plan.
    // -----------------------------------------------------------------------
    if (solutions.length === 0) {
        const groupsWithNoEligibleSpecimen = eligibilityByGroup
            .filter((entry) => entry.eligibleSpecimenIds.length === 0)
            .map((entry) => entry.groupId);

        if (groupsWithNoEligibleSpecimen.length > 0) {
            // At least one group simply has nobody who can run it.
            diagnostics.failureMode = FAILURE_NO_ELIGIBLE_SPECIMEN;
            diagnostics.groupsWithNoEligibleSpecimen = groupsWithNoEligibleSpecimen;
        } else {
            // Every group has candidates, but they are fighting over the same
            // specimens. Report the smallest competing set.
            diagnostics.failureMode = FAILURE_GLOBAL_CONFLICT;

            const competingGroupIds = findSmallestCompetingGroupSet(sortedGroups, eligibleByGroupId) ||
                sortedGroups.map((group) => group.groupId);
            const competingSet = new Set(competingGroupIds);

            diagnostics.conflictingGroups = eligibilityByGroup
                .filter((entry) => competingSet.has(entry.groupId))
                .map((entry) => ({
                    groupId: entry.groupId,
                    eligibleSpecimenIds: [...entry.eligibleSpecimenIds]
                }));

            // The union of everything those groups could use — smaller than the
            // number of groups, which is exactly why no allocation exists.
            diagnostics.conflictingSpecimenIds = sortedUnique(
                diagnostics.conflictingGroups.reduce(
                    (accumulator, entry) => accumulator.concat(entry.eligibleSpecimenIds),
                    []
                )
            );
        }

        return buildResult({
            status: 'infeasible',
            assignments: [],
            reserveUsedCount: 0,
            diagnostics,
            errors: []
        });
    }

    // -----------------------------------------------------------------------
    // Selection among complete solutions.
    //
    // Rule 1 (primary): use as few protected reserve specimens as possible.
    //   Applied even when a reserve is already authorised — authorisation makes
    //   a reserve usable, it does not make it preferable. Reserves exist to
    //   absorb future surprises, so spending one when an ordinary specimen would
    //   do is a real cost.
    // Rule 2 (tie-break): the lexicographically smallest sequence of specimenIds,
    //   read in sorted-groupId order. Arbitrary but total, which is what makes
    //   the engine reproducible.
    // -----------------------------------------------------------------------
    function countReserves(solution) {
        return solution.filter((specimenId) => specimenById.get(specimenId).isProtectedReserve === true).length;
    }

    let bestSolution = null;
    let bestReserveCount = 0;

    solutions.forEach((solution) => {
        const reserveCount = countReserves(solution);
        if (bestSolution === null) {
            bestSolution = solution;
            bestReserveCount = reserveCount;
            return;
        }
        if (reserveCount < bestReserveCount) {
            bestSolution = solution;
            bestReserveCount = reserveCount;
            return;
        }
        if (reserveCount === bestReserveCount && compareStringSequences(solution, bestSolution) < 0) {
            bestSolution = solution;
        }
    });

    // Build fresh output objects — nothing from the input dataset is reused by
    // reference, and nothing in the input is modified.
    const assignments = bestSolution.map((specimenId, index) => ({
        groupId: sortedGroups[index].groupId,
        specimenId,
        specimenRevision: specimenById.get(specimenId).revision
    }));

    return buildResult({
        status: 'feasible',
        assignments,
        reserveUsedCount: bestReserveCount,
        diagnostics,
        errors: []
    });
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

module.exports = {
    solveAllocation,
    // Exported so tests and callers can refer to the limits and reason codes by
    // name instead of repeating literals.
    MAX_SPECIMENS,
    MAX_GROUPS,
    REASON_UNAVAILABLE,
    REASON_QUARANTINED,
    REASON_REVISION_MISMATCH,
    REASON_MISSING_CAPABILITIES,
    REASON_UNAUTHORIZED_PROTECTED_RESERVE,
    FAILURE_NO_ELIGIBLE_SPECIMEN,
    FAILURE_GLOBAL_CONFLICT
};
