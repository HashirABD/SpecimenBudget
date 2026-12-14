// Unit tests for the deterministic assignment engine (assignmentEngine.js).
// Run with: npm test (uses Node's built-in test runner, no extra packages).
//
// The demo dataset entities are frozen, so every test that needs a variation
// builds NEW entities through the domain factories rather than mutating the
// originals. The helpers at the top of this file exist for exactly that purpose.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
    solveAllocation,
    REASON_UNAVAILABLE,
    REASON_QUARANTINED,
    REASON_REVISION_MISMATCH,
    REASON_MISSING_CAPABILITIES,
    REASON_UNAUTHORIZED_PROTECTED_RESERVE,
    FAILURE_NO_ELIGIBLE_SPECIMEN,
    FAILURE_GLOBAL_CONFLICT
} = require('./assignmentEngine');

const {
    specimens,
    capabilities,
    groups,
    requirements
} = require('./demoData');

const {
    createSpecimen,
    createTestCapability,
    createTestStep,
    createTestGroup,
    createTestRequirement
} = require('./model');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * A fresh shallow copy of the demo dataset. The entities inside are the shared
 * frozen demo objects; only the arrays are new, so no test can disturb another.
 */
function demoDataset() {
    return {
        specimens: [...specimens],
        capabilities: [...capabilities],
        groups: [...groups],
        requirements: [...requirements]
    };
}

/**
 * Builds a NEW specimen from an existing one with some fields overridden.
 * Goes through createSpecimen so the copy is validated the same way the original was.
 */
function specimenWith(original, overrides) {
    const merged = { ...original, ...overrides };
    return createSpecimen(
        merged.specimenId,
        merged.name,
        merged.revision,
        merged.isAvailable,
        merged.isQuarantined,
        merged.isProtectedReserve,
        merged.isReserveAuthorized,
        [...merged.capabilityIds]
    );
}

/**
 * Returns a copy of `dataset` in which the named specimen has been replaced by a
 * new specimen carrying `overrides`. The input dataset is left untouched.
 */
function withSpecimenOverrides(dataset, specimenId, overrides) {
    return {
        ...dataset,
        specimens: dataset.specimens.map(
            (candidate) => (candidate.specimenId === specimenId ? specimenWith(candidate, overrides) : candidate)
        )
    };
}

/**
 * Finds the assignment for a group, or undefined when the group has none.
 */
function assignmentFor(result, groupId) {
    return result.assignments.find((assignment) => assignment.groupId === groupId);
}

/**
 * Finds the structured ineligibility entry for one (group, specimen) pair.
 */
function ineligibilityFor(result, groupId, specimenId) {
    return result.diagnostics.ineligibilityReasons.find(
        (entry) => entry.groupId === groupId && entry.specimenId === specimenId
    );
}

/**
 * The list of failure codes recorded for one (group, specimen) pair.
 */
function failureCodesFor(result, groupId, specimenId) {
    const entry = ineligibilityFor(result, groupId, specimenId);
    return entry ? entry.failedConditions.map((condition) => condition.code) : [];
}

/**
 * The eligibility diagnostics entry for a group.
 */
function eligibilityFor(result, groupId) {
    return result.diagnostics.eligibilityByGroup.find((entry) => entry.groupId === groupId);
}

// Two ordinary non-destructive capabilities reused by the small hand-built
// datasets below. CAP-X exists so a group can require a capability that only
// some specimens carry.
const CAP_ND = createTestCapability('CAP-ND', 'Visual inspection', false);
const CAP_X = createTestCapability('CAP-X', 'Extended inspection', false);
const CAP_DESTRUCTIVE = createTestCapability('CAP-P5', 'Destructive testing', true);

/**
 * Builds a single-step, non-destructive group requiring CAP-ND.
 */
function simpleGroup(groupId, stepId, requiredRevision) {
    return createTestGroup(groupId, 'Group ' + groupId, requiredRevision, [
        createTestStep(stepId, 'CAP-ND', 1, false, null)
    ]);
}

/**
 * Builds a two-step non-destructive group requiring CAP-ND then CAP-X.
 */
function extendedGroup(groupId, firstStepId, secondStepId, requiredRevision) {
    return createTestGroup(groupId, 'Group ' + groupId, requiredRevision, [
        createTestStep(firstStepId, 'CAP-ND', 1, false, null),
        createTestStep(secondStepId, 'CAP-X', 2, false, null)
    ]);
}

/**
 * Builds one 'pending' requirement per group, which is what validateDataset expects.
 */
function requirementsForGroups(groupList) {
    return groupList.map((group, index) => createTestRequirement('REQ-' + (index + 1), group.groupId, 'pending'));
}

// ===========================================================================
// Scenario A — Normal allocation on the untouched demo dataset
// ===========================================================================

test('Scenario A: the demo dataset yields a feasible allocation', () => {
    const result = solveAllocation(demoDataset());

    assert.equal(result.status, 'feasible');
    assert.deepEqual(result.errors, []);
});

test('Scenario A: every group receives exactly one specimen', () => {
    const result = solveAllocation(demoDataset());

    assert.equal(result.assignments.length, 4);
    assert.deepEqual(
        result.assignments.map((assignment) => assignment.groupId),
        ['GROUP-A', 'GROUP-B', 'GROUP-C', 'GROUP-D']
    );
});

test('Scenario A: GROUP-B is assigned SP-001, the only eligible P5 carrier', () => {
    const result = solveAllocation(demoDataset());

    assert.equal(assignmentFor(result, 'GROUP-B').specimenId, 'SP-001');
});

test('Scenario A: the unauthorized protected reserve SP-004 is not used', () => {
    const result = solveAllocation(demoDataset());

    const assignedIds = result.assignments.map((assignment) => assignment.specimenId);
    assert.equal(assignedIds.includes('SP-004'), false);
    assert.equal(result.reserveUsedCount, 0);
});

test('Scenario A: each assignment reports the assigned specimen revision', () => {
    const result = solveAllocation(demoDataset());

    const revisionBySpecimenId = new Map(specimens.map((specimen) => [specimen.specimenId, specimen.revision]));
    result.assignments.forEach((assignment) => {
        assert.equal(assignment.specimenRevision, revisionBySpecimenId.get(assignment.specimenId));
    });
});

// ===========================================================================
// Scenario B — SP-001 quarantined, recovery not yet authorised
// ===========================================================================

/**
 * SP-001 is marked quarantined AND unavailable. Both flags are set so the
 * dataset still satisfies validateDataset's rule that a quarantined specimen
 * cannot simultaneously be available.
 */
function quarantinedDataset() {
    return withSpecimenOverrides(demoDataset(), 'SP-001', { isQuarantined: true, isAvailable: false });
}

test('Scenario B: quarantining SP-001 makes the allocation infeasible', () => {
    const result = solveAllocation(quarantinedDataset());

    assert.equal(result.status, 'infeasible');
    assert.deepEqual(result.assignments, []);
    assert.equal(result.reserveUsedCount, 0);
    assert.deepEqual(result.errors, []);
});

test('Scenario B: GROUP-B has no eligible specimen', () => {
    const result = solveAllocation(quarantinedDataset());

    assert.deepEqual(eligibilityFor(result, 'GROUP-B').eligibleSpecimenIds, []);
    assert.equal(result.diagnostics.failureMode, FAILURE_NO_ELIGIBLE_SPECIMEN);
    assert.deepEqual(result.diagnostics.groupsWithNoEligibleSpecimen, ['GROUP-B']);
});

test('Scenario B: SP-004 is explicitly excluded as an unauthorized protected reserve', () => {
    const result = solveAllocation(quarantinedDataset());

    const codes = failureCodesFor(result, 'GROUP-B', 'SP-004');
    assert.ok(
        codes.includes(REASON_UNAUTHORIZED_PROTECTED_RESERVE),
        'Expected SP-004 to be excluded from GROUP-B as an unauthorized protected reserve; got: ' +
        JSON.stringify(codes)
    );
    // The reserve is otherwise a perfect fit — that is the whole point of the scenario.
    assert.deepEqual(codes, [REASON_UNAUTHORIZED_PROTECTED_RESERVE]);
});

test('Scenario B: the quarantined SP-001 is reported as quarantined and unavailable', () => {
    const result = solveAllocation(quarantinedDataset());

    const codes = failureCodesFor(result, 'GROUP-B', 'SP-001');
    assert.ok(codes.includes(REASON_QUARANTINED), 'Expected a quarantined reason; got: ' + JSON.stringify(codes));
    assert.ok(codes.includes(REASON_UNAVAILABLE), 'Expected an unavailable reason; got: ' + JSON.stringify(codes));
});

// ===========================================================================
// Scenario C — the reserve is authorised and recovery becomes possible
// ===========================================================================

function authorizedRecoveryDataset() {
    return withSpecimenOverrides(quarantinedDataset(), 'SP-004', { isReserveAuthorized: true });
}

test('Scenario C: authorizing SP-004 restores a feasible allocation', () => {
    const result = solveAllocation(authorizedRecoveryDataset());

    assert.equal(result.status, 'feasible');
    assert.equal(result.assignments.length, 4);
    assert.equal(assignmentFor(result, 'GROUP-B').specimenId, 'SP-004');
    assert.equal(result.reserveUsedCount, 1);
});

test('Scenario C: the authorized reserve stays a protected reserve', () => {
    const dataset = authorizedRecoveryDataset();
    const reserve = dataset.specimens.find((specimen) => specimen.specimenId === 'SP-004');

    assert.equal(reserve.isProtectedReserve, true);
    assert.equal(reserve.isReserveAuthorized, true);
});

test('Scenario C: assignments carry no evidence or prerequisite fields', () => {
    const result = solveAllocation(authorizedRecoveryDataset());

    // The engine allocates specimens. Evidence and prerequisite verification
    // belong to the Destruction Check workflow validator, so nothing of that
    // kind may leak into an assignment.
    result.assignments.forEach((assignment) => {
        assert.deepEqual(Object.keys(assignment).sort(), ['groupId', 'specimenId', 'specimenRevision']);
    });
    assert.ok(
        /does NOT authorize destructive test execution/.test(result.diagnostics.note),
        'Expected the diagnostics note to disclaim execution authority'
    );
});

// ===========================================================================
// Hard constraint tests
// ===========================================================================

test('an unauthorized protected reserve is never assigned, even as the only candidate', () => {
    const reserve = createSpecimen('SP-A', 'Reserve A', 1, true, false, true, false, ['CAP-ND']);
    const groupList = [simpleGroup('GROUP-1', 'S1', 1)];

    const result = solveAllocation({
        specimens: [reserve],
        capabilities: [CAP_ND],
        groups: groupList,
        requirements: requirementsForGroups(groupList)
    });

    assert.equal(result.status, 'infeasible');
    assert.deepEqual(result.assignments, []);
    assert.deepEqual(
        failureCodesFor(result, 'GROUP-1', 'SP-A'),
        [REASON_UNAUTHORIZED_PROTECTED_RESERVE]
    );
});

test('an authorized reserve is still avoided when an ordinary specimen can serve the group', () => {
    // SP-A sorts first and is an AUTHORIZED reserve; SP-B is ordinary. A purely
    // lexicographic choice would pick SP-A, so picking SP-B proves that
    // minimising reserve usage outranks the tie-break.
    const authorizedReserve = createSpecimen('SP-A', 'Reserve A', 1, true, false, true, true, ['CAP-ND']);
    const ordinary = createSpecimen('SP-B', 'Specimen B', 1, true, false, false, false, ['CAP-ND']);
    const groupList = [simpleGroup('GROUP-1', 'S1', 1)];

    const result = solveAllocation({
        specimens: [authorizedReserve, ordinary],
        capabilities: [CAP_ND],
        groups: groupList,
        requirements: requirementsForGroups(groupList)
    });

    assert.equal(result.status, 'feasible');
    assert.equal(assignmentFor(result, 'GROUP-1').specimenId, 'SP-B');
    assert.equal(result.reserveUsedCount, 0);
});

test('a group whose required capability nobody carries is infeasible', () => {
    const specimen = createSpecimen('SP-A', 'Specimen A', 1, true, false, false, false, ['CAP-ND']);
    const destructiveGroup = createTestGroup('GROUP-1', 'Group 1', 1, [
        createTestStep('S1', 'CAP-ND', 1, false, null),
        createTestStep('S2', 'CAP-P5', 2, true, 'S1')
    ]);
    const groupList = [destructiveGroup];

    const result = solveAllocation({
        specimens: [specimen],
        capabilities: [CAP_ND, CAP_DESTRUCTIVE],
        groups: groupList,
        requirements: requirementsForGroups(groupList)
    });

    assert.equal(result.status, 'infeasible');
    assert.deepEqual(result.assignments, []);
    assert.equal(result.diagnostics.failureMode, FAILURE_NO_ELIGIBLE_SPECIMEN);

    const missing = ineligibilityFor(result, 'GROUP-1', 'SP-A')
        .failedConditions.find((condition) => condition.code === REASON_MISSING_CAPABILITIES);
    assert.deepEqual(missing.missingCapabilityIds, ['CAP-P5']);
});

test('revision must match exactly: revision 2 cannot serve requiredRevision 1', () => {
    const newer = createSpecimen('SP-A', 'Specimen A', 2, true, false, false, false, ['CAP-ND']);
    const groupList = [simpleGroup('GROUP-1', 'S1', 1)];

    const result = solveAllocation({
        specimens: [newer],
        capabilities: [CAP_ND],
        groups: groupList,
        requirements: requirementsForGroups(groupList)
    });

    assert.equal(result.status, 'infeasible');
    assert.deepEqual(result.assignments, []);

    const mismatch = ineligibilityFor(result, 'GROUP-1', 'SP-A')
        .failedConditions.find((condition) => condition.code === REASON_REVISION_MISMATCH);
    assert.deepEqual(mismatch, { code: REASON_REVISION_MISMATCH, expectedRevision: 1, actualRevision: 2 });
});

test('revision must match exactly: revision 1 cannot serve requiredRevision 2', () => {
    const older = createSpecimen('SP-A', 'Specimen A', 1, true, false, false, false, ['CAP-ND']);
    const groupList = [simpleGroup('GROUP-1', 'S1', 2)];

    const result = solveAllocation({
        specimens: [older],
        capabilities: [CAP_ND],
        groups: groupList,
        requirements: requirementsForGroups(groupList)
    });

    assert.equal(result.status, 'infeasible');
    assert.deepEqual(result.assignments, []);

    const mismatch = ineligibilityFor(result, 'GROUP-1', 'SP-A')
        .failedConditions.find((condition) => condition.code === REASON_REVISION_MISMATCH);
    assert.deepEqual(mismatch, { code: REASON_REVISION_MISMATCH, expectedRevision: 2, actualRevision: 1 });
});

test('an unavailable specimen is excluded', () => {
    const unavailable = createSpecimen('SP-A', 'Specimen A', 1, false, false, false, false, ['CAP-ND']);
    const groupList = [simpleGroup('GROUP-1', 'S1', 1)];

    const result = solveAllocation({
        specimens: [unavailable],
        capabilities: [CAP_ND],
        groups: groupList,
        requirements: requirementsForGroups(groupList)
    });

    assert.equal(result.status, 'infeasible');
    assert.deepEqual(result.assignments, []);
    assert.deepEqual(failureCodesFor(result, 'GROUP-1', 'SP-A'), [REASON_UNAVAILABLE]);
});

test('a quarantined specimen is excluded', () => {
    // isAvailable is false as well, because validateDataset forbids a specimen
    // that is quarantined and available at the same time.
    const quarantined = createSpecimen('SP-A', 'Specimen A', 1, false, true, false, false, ['CAP-ND']);
    const groupList = [simpleGroup('GROUP-1', 'S1', 1)];

    const result = solveAllocation({
        specimens: [quarantined],
        capabilities: [CAP_ND],
        groups: groupList,
        requirements: requirementsForGroups(groupList)
    });

    assert.equal(result.status, 'infeasible');
    assert.deepEqual(result.assignments, []);
    assert.deepEqual(failureCodesFor(result, 'GROUP-1', 'SP-A'), [REASON_UNAVAILABLE, REASON_QUARANTINED]);
});

test('no specimen is assigned to more than one group', () => {
    const result = solveAllocation(demoDataset());

    const assignedIds = result.assignments.map((assignment) => assignment.specimenId);
    assert.equal(new Set(assignedIds).size, result.assignments.length);
});

test('groups competing for the same single specimen produce a global conflict', () => {
    // Both groups require CAP-ND + CAP-X, and only SP-A carries CAP-X. Each group
    // therefore has an eligible specimen, yet no complete allocation exists.
    const specimenA = createSpecimen('SP-A', 'Specimen A', 1, true, false, false, false, ['CAP-ND', 'CAP-X']);
    const specimenB = createSpecimen('SP-B', 'Specimen B', 1, true, false, false, false, ['CAP-ND']);
    const groupList = [
        extendedGroup('GROUP-1', 'G1S1', 'G1S2', 1),
        extendedGroup('GROUP-2', 'G2S1', 'G2S2', 1)
    ];

    const result = solveAllocation({
        specimens: [specimenA, specimenB],
        capabilities: [CAP_ND, CAP_X],
        groups: groupList,
        requirements: requirementsForGroups(groupList)
    });

    assert.equal(result.status, 'infeasible');
    assert.deepEqual(result.assignments, []);
    assert.equal(result.reserveUsedCount, 0);
    assert.equal(result.diagnostics.failureMode, FAILURE_GLOBAL_CONFLICT);

    // Every group does have a candidate — this is not a "nobody can run it" failure.
    result.diagnostics.eligibilityByGroup.forEach((entry) => {
        assert.ok(entry.eligibleSpecimenIds.length > 0, 'Expected ' + entry.groupId + ' to have a candidate');
    });

    assert.deepEqual(
        result.diagnostics.conflictingGroups.map((entry) => entry.groupId),
        ['GROUP-1', 'GROUP-2']
    );
    assert.deepEqual(result.diagnostics.conflictingSpecimenIds, ['SP-A']);
});

test('the search backtracks when the first greedy choice strands a later group', () => {
    // GROUP-1 (CAP-ND only) could take either specimen; GROUP-2 (CAP-ND + CAP-X)
    // can only take SP-A. Trying candidates in sorted order gives GROUP-1 = SP-A
    // first, which strands GROUP-2 — the engine must undo that choice.
    const specimenA = createSpecimen('SP-A', 'Specimen A', 1, true, false, false, false, ['CAP-ND', 'CAP-X']);
    const specimenB = createSpecimen('SP-B', 'Specimen B', 1, true, false, false, false, ['CAP-ND']);
    const groupList = [
        simpleGroup('GROUP-1', 'G1S1', 1),
        extendedGroup('GROUP-2', 'G2S1', 'G2S2', 1)
    ];

    const result = solveAllocation({
        specimens: [specimenA, specimenB],
        capabilities: [CAP_ND, CAP_X],
        groups: groupList,
        requirements: requirementsForGroups(groupList)
    });

    assert.equal(result.status, 'feasible');
    assert.deepEqual(
        result.assignments.map((assignment) => assignment.specimenId),
        ['SP-B', 'SP-A']
    );
});

// ===========================================================================
// Determinism tests
// ===========================================================================

test('ties are broken by the lexicographically smallest specimenId sequence', () => {
    // Three interchangeable specimens and two identical groups give six equally
    // good solutions; exactly one of them is the lexicographically smallest.
    const specimenList = [
        createSpecimen('SP-A', 'Specimen A', 1, true, false, false, false, ['CAP-ND']),
        createSpecimen('SP-B', 'Specimen B', 1, true, false, false, false, ['CAP-ND']),
        createSpecimen('SP-C', 'Specimen C', 1, true, false, false, false, ['CAP-ND'])
    ];
    const groupList = [simpleGroup('GROUP-1', 'G1S1', 1), simpleGroup('GROUP-2', 'G2S1', 1)];

    const result = solveAllocation({
        specimens: specimenList,
        capabilities: [CAP_ND],
        groups: groupList,
        requirements: requirementsForGroups(groupList)
    });

    assert.equal(result.status, 'feasible');
    assert.equal(result.diagnostics.solutionCount, 6);
    assert.deepEqual(
        result.assignments.map((assignment) => assignment.specimenId),
        ['SP-A', 'SP-B']
    );
});

test('the result does not depend on the order of the input arrays', () => {
    const original = solveAllocation(demoDataset());

    const reversed = solveAllocation({
        specimens: [...specimens].reverse(),
        capabilities: [...capabilities].reverse(),
        groups: [...groups].reverse(),
        requirements: [...requirements].reverse()
    });

    assert.deepEqual(reversed, original);
});

// ===========================================================================
// Input validation tests — these must return, never throw
// ===========================================================================

test('a null or undefined dataset returns invalid-input instead of throwing', () => {
    [null, undefined].forEach((badInput) => {
        const result = solveAllocation(badInput);
        assert.equal(result.status, 'invalid-input');
        assert.deepEqual(result.assignments, []);
        assert.equal(result.reserveUsedCount, 0);
        assert.ok(result.errors.length > 0, 'Expected at least one error message');
    });
});

test('a non-array collection returns invalid-input', () => {
    const dataset = demoDataset();
    dataset.groups = 'not-an-array';

    const result = solveAllocation(dataset);

    assert.equal(result.status, 'invalid-input');
    assert.deepEqual(result.assignments, []);
    assert.ok(
        result.errors.some((message) => message.includes('dataset.groups must be an array')),
        'Expected an error naming dataset.groups; got: ' + JSON.stringify(result.errors)
    );
});

test('a malformed specimen returns invalid-input rather than feasible', () => {
    // Three independent shapes of corruption, each applied on its own.
    const corruptions = [
        { revision: 'one' },
        { isQuarantined: undefined },
        { capabilityIds: 'CAP-ND' }
    ];

    corruptions.forEach((corruption) => {
        const dataset = demoDataset();
        // Built by hand, bypassing createSpecimen, to simulate untrusted external data.
        dataset.specimens = dataset.specimens.map((specimen) => (
            specimen.specimenId === 'SP-002' ? { ...specimen, ...corruption } : specimen
        ));

        const result = solveAllocation(dataset);

        assert.equal(result.status, 'invalid-input', 'Corruption ' + JSON.stringify(corruption) + ' was not rejected');
        assert.deepEqual(result.assignments, []);
        assert.equal(result.reserveUsedCount, 0);
        assert.ok(result.errors.length > 0, 'Expected at least one error message');
    });
});

test('a dataset that fails validateDataset returns invalid-input with the validator errors', () => {
    const dataset = demoDataset();
    // A second SP-001 is well-shaped but breaks dataset-level uniqueness.
    dataset.specimens = [
        ...dataset.specimens,
        createSpecimen('SP-001', 'Duplicate of 001', 1, true, false, false, false, ['CAP-ND'])
    ];

    const result = solveAllocation(dataset);

    assert.equal(result.status, 'invalid-input');
    assert.deepEqual(result.assignments, []);
    assert.ok(
        result.errors.some((message) => message.includes('Duplicate specimenId') && message.includes('SP-001')),
        'Expected the validator duplicate error to be surfaced; got: ' + JSON.stringify(result.errors)
    );
});

test('an empty specimens array returns invalid-input', () => {
    const dataset = demoDataset();
    dataset.specimens = [];

    const result = solveAllocation(dataset);

    assert.equal(result.status, 'invalid-input');
    assert.deepEqual(result.assignments, []);
    assert.ok(
        result.errors.some((message) => message.includes('dataset is empty') && message.includes('specimens')),
        'Expected an empty-dataset error; got: ' + JSON.stringify(result.errors)
    );
});

test('an empty groups array returns invalid-input', () => {
    const dataset = demoDataset();
    dataset.groups = [];

    const result = solveAllocation(dataset);

    assert.equal(result.status, 'invalid-input');
    assert.deepEqual(result.assignments, []);
    assert.ok(
        result.errors.some((message) => message.includes('dataset is empty') && message.includes('groups')),
        'Expected an empty-dataset error; got: ' + JSON.stringify(result.errors)
    );
});

test('more than eight specimens returns invalid-input with the unsupported-size marker', () => {
    const dataset = demoDataset();
    // Nine distinct, individually valid specimens.
    dataset.specimens = Array.from({ length: 9 }, (unused, index) => createSpecimen(
        'SP-10' + index,
        'Specimen 10' + index,
        1,
        true,
        false,
        false,
        false,
        ['CAP-ND']
    ));

    const result = solveAllocation(dataset);

    assert.equal(result.status, 'invalid-input');
    assert.deepEqual(result.assignments, []);
    assert.deepEqual(result.diagnostics.unsupportedSize, {
        specimenCount: 9,
        groupCount: 4,
        maxSpecimens: 8,
        maxGroups: 8
    });
    assert.ok(
        result.errors.some((message) => message.includes('unsupported') && message.includes('9 specimens')),
        'Expected an unsupported-size error; got: ' + JSON.stringify(result.errors)
    );
});

test('more than eight groups returns invalid-input with the unsupported-size marker', () => {
    const groupList = Array.from({ length: 9 }, (unused, index) => simpleGroup('GROUP-' + index, 'S' + index, 1));
    const specimen = createSpecimen('SP-A', 'Specimen A', 1, true, false, false, false, ['CAP-ND']);

    const result = solveAllocation({
        specimens: [specimen],
        capabilities: [CAP_ND],
        groups: groupList,
        requirements: requirementsForGroups(groupList)
    });

    assert.equal(result.status, 'invalid-input');
    assert.deepEqual(result.assignments, []);
    assert.deepEqual(result.diagnostics.unsupportedSize, {
        specimenCount: 1,
        groupCount: 9,
        maxSpecimens: 8,
        maxGroups: 8
    });
});

// ===========================================================================
// Immutability
// ===========================================================================

test('solveAllocation does not mutate the dataset it is given', () => {
    const snapshot = JSON.stringify({ specimens, capabilities, groups, requirements });

    solveAllocation(demoDataset());
    solveAllocation(quarantinedDataset());
    solveAllocation(authorizedRecoveryDataset());

    assert.equal(JSON.stringify({ specimens, capabilities, groups, requirements }), snapshot);
});

test('the returned result is frozen so callers cannot tamper with it', () => {
    const result = solveAllocation(demoDataset());

    assert.equal(Object.isFrozen(result), true);
    assert.equal(Object.isFrozen(result.assignments), true);
    assert.equal(Object.isFrozen(result.assignments[0]), true);
    assert.equal(Object.isFrozen(result.diagnostics), true);
    assert.equal(Object.isFrozen(result.errors), true);
});
