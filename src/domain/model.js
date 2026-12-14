// Domain model for SpecimenBudget.
//
// This module defines plain-JS factory functions for every core entity in the
// SpecimenBudget domain. Factory functions validate their arguments eagerly and
// return plain, immutable-looking objects — no classes, no frameworks.
//
// Design principle: fail fast with descriptive errors. This is not production
// API code that must stay up — it is domain logic that must be correct and
// testable.

'use strict';

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Throws a TypeError listing every bad argument found in `violations`.
 * @param {string} entityName - The name of the entity being constructed.
 * @param {string[]} violations - Human-readable descriptions of each violation.
 */
function throwValidationError(entityName, violations) {
    throw new TypeError(
        entityName + ' validation failed:\n' +
        violations.map((v) => '  - ' + v).join('\n')
    );
}

/**
 * Checks that `value` is a non-empty string.
 * Returns an error message string when invalid, or null when valid.
 * @param {*} value
 * @param {string} fieldName
 * @returns {string|null}
 */
function checkNonEmptyString(value, fieldName) {
    if (typeof value !== 'string' || value.trim() === '') {
        return fieldName + ' must be a non-empty string (got ' + JSON.stringify(value) + ')';
    }
    return null;
}

/**
 * Checks that `value` is a boolean.
 * @param {*} value
 * @param {string} fieldName
 * @returns {string|null}
 */
function checkBoolean(value, fieldName) {
    if (typeof value !== 'boolean') {
        return fieldName + ' must be a boolean (got ' + JSON.stringify(value) + ')';
    }
    return null;
}

/**
 * Checks that `value` is an integer >= `min`.
 * @param {*} value
 * @param {string} fieldName
 * @param {number} min
 * @returns {string|null}
 */
function checkIntegerMin(value, fieldName, min) {
    if (!Number.isInteger(value) || value < min) {
        return fieldName + ' must be an integer >= ' + min + ' (got ' + JSON.stringify(value) + ')';
    }
    return null;
}

// ---------------------------------------------------------------------------
// Valid status values for TestRequirement
// ---------------------------------------------------------------------------

/**
 * The set of valid status strings for a TestRequirement.
 * - 'pending'   : created but not yet assigned to a specimen for execution.
 * - 'assigned'  : a specimen has been assigned and testing is in progress.
 * - 'completed' : all steps in the group have been executed successfully.
 * - 'blocked'   : execution is blocked (e.g., specimen quarantined).
 */
const REQUIREMENT_STATUSES = Object.freeze(['pending', 'assigned', 'completed', 'blocked']);

// ---------------------------------------------------------------------------
// Factory functions
// ---------------------------------------------------------------------------

/**
 * Creates a Specimen entity.
 *
 * A Specimen is a physical sample that may be consumed during destructive testing.
 * The `isProtectedReserve` flag marks specimens held in reserve for contingency use.
 * Those specimens may only be assigned once `isReserveAuthorized` is explicitly set
 * to true by an authorised operator.
 *
 * The `capabilityIds` array declares which test capabilities this specimen can support.
 * The allocation engine uses this to determine which specimens are eligible for a given
 * test group. The array must be non-empty, contain no duplicates, and each element must
 * be a non-empty string.
 *
 * @param {string}   specimenId          - Unique identifier (e.g. 'SP-001').
 * @param {string}   name                - Human-readable name.
 * @param {number}   revision            - Version/revision integer >= 1.
 * @param {boolean}  isAvailable         - Whether the specimen is available for assignment.
 * @param {boolean}  isQuarantined       - Whether the specimen is currently quarantined.
 * @param {boolean}  isProtectedReserve  - Whether the specimen is a protected reserve.
 * @param {boolean}  isReserveAuthorized - Whether use of this reserve has been authorised.
 * @param {string[]} capabilityIds       - Non-empty array of capability IDs this specimen supports (no duplicates).
 * @returns {{ specimenId, name, revision, isAvailable, isQuarantined, isProtectedReserve, isReserveAuthorized, capabilityIds }}
 */
function createSpecimen(specimenId, name, revision, isAvailable, isQuarantined, isProtectedReserve, isReserveAuthorized, capabilityIds) {
    const violations = [
        checkNonEmptyString(specimenId, 'specimenId'),
        checkNonEmptyString(name, 'name'),
        checkIntegerMin(revision, 'revision', 1),
        checkBoolean(isAvailable, 'isAvailable'),
        checkBoolean(isQuarantined, 'isQuarantined'),
        checkBoolean(isProtectedReserve, 'isProtectedReserve'),
        checkBoolean(isReserveAuthorized, 'isReserveAuthorized')
    ].filter(Boolean);

    // capabilityIds must be a non-empty array of non-empty strings with no duplicates.
    if (!Array.isArray(capabilityIds) || capabilityIds.length === 0) {
        violations.push('capabilityIds must be a non-empty array of non-empty strings');
    } else {
        // Check each element is a non-empty string.
        capabilityIds.forEach((id, index) => {
            if (typeof id !== 'string' || id.trim() === '') {
                violations.push('capabilityIds[' + index + '] must be a non-empty string (got ' + JSON.stringify(id) + ')');
            }
        });
        // Check for duplicate capability IDs.
        const seen = new Set();
        capabilityIds.forEach((id) => {
            if (seen.has(id)) {
                violations.push('capabilityIds contains duplicate value ' + JSON.stringify(id));
            }
            seen.add(id);
        });
    }

    if (violations.length > 0) {
        throwValidationError('Specimen', violations);
    }

    return Object.freeze({
        specimenId,
        name,
        revision,
        isAvailable,
        isQuarantined,
        isProtectedReserve,
        isReserveAuthorized,
        // Freeze a shallow copy so callers cannot mutate the array.
        capabilityIds: Object.freeze([...capabilityIds])
    });
}

/**
 * Creates a TestCapability entity.
 *
 * A TestCapability describes a type of test that can be performed. The
 * `isDestructive` flag indicates that performing this test will consume or
 * damage the specimen.
 *
 * @param {string}  capabilityId  - Unique identifier (e.g. 'CAP-ND').
 * @param {string}  name          - Human-readable name of the capability.
 * @param {boolean} isDestructive - Whether this test destroys the specimen.
 * @returns {{ capabilityId, name, isDestructive }}
 */
function createTestCapability(capabilityId, name, isDestructive) {
    const violations = [
        checkNonEmptyString(capabilityId, 'capabilityId'),
        checkNonEmptyString(name, 'name'),
        checkBoolean(isDestructive, 'isDestructive')
    ].filter(Boolean);

    if (violations.length > 0) {
        throwValidationError('TestCapability', violations);
    }

    return Object.freeze({ capabilityId, name, isDestructive });
}

/**
 * Creates a TestStep entity.
 *
 * A TestStep is one discrete step within a TestGroup. Steps are executed in
 * ascending `order`. A step may declare a `prerequisiteStepId` — the step that
 * must be completed before this one can begin (null means no prerequisite).
 *
 * @param {string}      stepId             - Unique identifier (e.g. 'B1').
 * @param {string}      capabilityId       - ID of the TestCapability required for this step.
 * @param {number}      order              - Execution order integer >= 1.
 * @param {boolean}     isDestructive      - Whether this step is destructive.
 * @param {string|null} prerequisiteStepId - stepId of the required predecessor, or null.
 * @returns {{ stepId, capabilityId, order, isDestructive, prerequisiteStepId }}
 */
function createTestStep(stepId, capabilityId, order, isDestructive, prerequisiteStepId) {
    const violations = [
        checkNonEmptyString(stepId, 'stepId'),
        checkNonEmptyString(capabilityId, 'capabilityId'),
        checkIntegerMin(order, 'order', 1),
        checkBoolean(isDestructive, 'isDestructive')
    ].filter(Boolean);

    // prerequisiteStepId must be either null or a non-empty string
    if (prerequisiteStepId !== null) {
        const prereqError = checkNonEmptyString(prerequisiteStepId, 'prerequisiteStepId');
        if (prereqError) {
            violations.push(prereqError + ' (or null for no prerequisite)');
        }
    }

    if (violations.length > 0) {
        throwValidationError('TestStep', violations);
    }

    return Object.freeze({ stepId, capabilityId, order, isDestructive, prerequisiteStepId });
}

/**
 * Creates a TestGroup entity.
 *
 * A TestGroup is an ordered collection of TestSteps that together constitute a
 * test programme for a specimen. Groups are assigned to specimens via
 * TestRequirements.
 *
 * The `requiredRevision` field declares the exact specimen revision that must be
 * used when executing this group. The allocation engine requires an EXACT match:
 * it will only assign specimens whose revision === requiredRevision. A different
 * revision is a different physical configuration, so a higher revision is not an
 * acceptable substitute for a lower one.
 *
 * @param {string}   groupId         - Unique identifier (e.g. 'GROUP-A').
 * @param {string}   name            - Human-readable name.
 * @param {number}   requiredRevision - Exact specimen revision required, integer >= 1.
 * @param {Object[]} steps           - Ordered array of TestStep objects (non-empty).
 * @returns {{ groupId, name, requiredRevision, steps }}
 */
function createTestGroup(groupId, name, requiredRevision, steps) {
    const violations = [
        checkNonEmptyString(groupId, 'groupId'),
        checkNonEmptyString(name, 'name'),
        checkIntegerMin(requiredRevision, 'requiredRevision', 1)
    ].filter(Boolean);

    // steps must be a non-empty array
    if (!Array.isArray(steps) || steps.length === 0) {
        violations.push('steps must be a non-empty array of TestStep objects');
    }

    if (violations.length > 0) {
        throwValidationError('TestGroup', violations);
    }

    // Freeze a shallow copy of the steps array so callers cannot mutate it.
    return Object.freeze({ groupId, name, requiredRevision, steps: Object.freeze([...steps]) });
}

/**
 * Creates a TestRequirement entity.
 *
 * A TestRequirement represents a demand for a particular TestGroup to be executed.
 * It does NOT carry a specimenId — specimen assignments are determined separately
 * by the allocation engine, which matches available specimens against each group's
 * capability and revision requirements.
 *
 * Status tracks where this requirement is in the test lifecycle:
 * - 'pending'   : created but no specimen has been allocated yet.
 * - 'assigned'  : an allocation has been made and testing is in progress.
 * - 'completed' : all steps in the group have been executed successfully.
 * - 'blocked'   : execution is blocked (e.g., no eligible specimen available).
 *
 * @param {string} requirementId - Unique identifier (e.g. 'REQ-1').
 * @param {string} groupId       - ID of the TestGroup to execute.
 * @param {string} status        - One of: 'pending', 'assigned', 'completed', 'blocked'.
 * @returns {{ requirementId, groupId, status }}
 */
function createTestRequirement(requirementId, groupId, status) {
    const violations = [
        checkNonEmptyString(requirementId, 'requirementId'),
        checkNonEmptyString(groupId, 'groupId')
    ].filter(Boolean);

    if (!REQUIREMENT_STATUSES.includes(status)) {
        violations.push(
            'status must be one of ' + JSON.stringify(REQUIREMENT_STATUSES) +
            ' (got ' + JSON.stringify(status) + ')'
        );
    }

    if (violations.length > 0) {
        throwValidationError('TestRequirement', violations);
    }

    return Object.freeze({ requirementId, groupId, status });
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

module.exports = {
    REQUIREMENT_STATUSES,
    createSpecimen,
    createTestCapability,
    createTestStep,
    createTestGroup,
    createTestRequirement
};
