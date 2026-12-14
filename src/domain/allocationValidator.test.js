// Unit tests for the independent allocation validator (allocationValidator.js).
// Run with: npm test (Node's built-in test runner, no extra packages).
//
// The validator is imported on its own; the assignment engine is imported only
// to prove that a genuine engine plan passes the independent check.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { validateAllocation, ERROR_CODES } = require('./allocationValidator');
const { solveAllocation } = require('./assignmentEngine');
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
// Fixtures and helpers
// ---------------------------------------------------------------------------

/** A fresh shallow copy of the demo dataset, so no test can affect another. */
function demoDataset() {
    return {
        specimens: [...specimens],
        capabilities: [...capabilities],
        groups: [...groups],
        requirements: [...requirements]
    };
}

/**
 * Rebuilds a specimen through the factory with some fields overridden. The demo
 * entities are frozen, so a modified variant has to be constructed, not edited.
 */
function specimenWith(specimenId, overrides) {
    const base = specimens.find((s) => s.specimenId === specimenId);
    const merged = Object.assign({}, base, overrides);
    return createSpecimen(
        merged.specimenId,
        merged.name,
        merged.revision,
        merged.isAvailable,
        merged.isQuarantined,
        merged.isProtectedReserve,
        merged.isReserveAuthorized,
        merged.capabilityIds
    );
}

/** Returns a dataset copy with `replacement` swapped in by specimenId. */
function datasetWithSpecimen(dataset, replacement) {
    return Object.assign({}, dataset, {
        specimens: dataset.specimens.map(
            (s) => (s.specimenId === replacement.specimenId ? replacement : s)
        )
    });
}

function assign(groupId, specimenId, specimenRevision = 1) {
    return { groupId, specimenId, specimenRevision };
}

function makePlan(assignments, reserveUsedCount = 0, extra = {}) {
    return Object.assign({ status: 'feasible', assignments, reserveUsedCount }, extra);
}

/** The solver's own answer for the demo dataset, spelled out by hand. */
function baselinePlan() {
    return makePlan([
        assign('GROUP-A', 'SP-002'),
        assign('GROUP-B', 'SP-001'),
        assign('GROUP-C', 'SP-003'),
        assign('GROUP-D', 'SP-005')
    ], 0);
}

const KNOWN_CODES = new Set(Object.values(ERROR_CODES));

function assertValid(result) {
    assert.equal(result.valid, true, 'expected a valid result; errors: ' + JSON.stringify(result.errors));
    assert.deepEqual(result.errors, []);
}

/** Asserts rejection with `code` present, and that every code is a known one. */
function assertRejectedWith(result, code) {
    assert.equal(result.valid, false, 'expected the plan to be rejected');
    const codes = result.errors.map((e) => e.code);
    codes.forEach((c) => assert.ok(KNOWN_CODES.has(c), 'unknown error code: ' + c));
    assert.ok(codes.includes(code), 'expected error code ' + code + '; got ' + JSON.stringify(codes));
}

// ---------------------------------------------------------------------------
// Valid allocations
// ---------------------------------------------------------------------------

test('accepts the engine’s own plan for the demo dataset', () => {
    const dataset = demoDataset();
    const plan = solveAllocation(dataset);
    assert.equal(plan.status, 'feasible');
    assertValid(validateAllocation(dataset, plan));
});

test('accepts the authorized recovery allocation (SP-001 quarantined, SP-004 authorized)', () => {
    let dataset = demoDataset();
    dataset = datasetWithSpecimen(dataset, specimenWith('SP-001', { isAvailable: false, isQuarantined: true }));
    dataset = datasetWithSpecimen(dataset, specimenWith('SP-004', { isReserveAuthorized: true }));

    const plan = makePlan([
        assign('GROUP-A', 'SP-002'),
        assign('GROUP-B', 'SP-004'),
        assign('GROUP-C', 'SP-003'),
        assign('GROUP-D', 'SP-005')
    ], 1);

    assertValid(validateAllocation(dataset, plan));
});

test('accepts a feasible plan that differs from the solver’s preferred answer', () => {
    const dataset = demoDataset();
    const solved = solveAllocation(dataset);
    const alternative = makePlan([
        assign('GROUP-A', 'SP-005'),
        assign('GROUP-B', 'SP-001'),
        assign('GROUP-C', 'SP-003'),
        assign('GROUP-D', 'SP-002')
    ], 0);

    // Guard the premise: this really is a different allocation to the solver's.
    assert.notDeepEqual(
        alternative.assignments.map((a) => a.specimenId),
        solved.assignments.map((a) => a.specimenId)
    );
    assertValid(validateAllocation(dataset, alternative));
});

test('accepts an authorized reserve even when an ordinary specimen would have served', () => {
    // SP-001 is available and carries CAP-P5, so GROUP-B did not need the
    // reserve. Feasibility is the bar here, not thrift.
    const dataset = datasetWithSpecimen(demoDataset(), specimenWith('SP-004', { isReserveAuthorized: true }));
    const plan = makePlan([
        assign('GROUP-A', 'SP-002'),
        assign('GROUP-B', 'SP-004'),
        assign('GROUP-C', 'SP-003'),
        assign('GROUP-D', 'SP-005')
    ], 1);

    assertValid(validateAllocation(dataset, plan));
});

// ---------------------------------------------------------------------------
// Coverage and referential integrity
// ---------------------------------------------------------------------------

test('rejects a plan that assigns one specimen to two groups', () => {
    const plan = makePlan([
        assign('GROUP-A', 'SP-002'),
        assign('GROUP-B', 'SP-001'),
        assign('GROUP-C', 'SP-003'),
        assign('GROUP-D', 'SP-002')
    ], 0);
    assertRejectedWith(validateAllocation(demoDataset(), plan), ERROR_CODES.duplicateSpecimenAssignment);
});

test('rejects a plan that assigns the same group twice', () => {
    const plan = makePlan([
        assign('GROUP-A', 'SP-002'),
        assign('GROUP-A', 'SP-005'),
        assign('GROUP-B', 'SP-001'),
        assign('GROUP-C', 'SP-003')
    ], 0);
    assertRejectedWith(validateAllocation(demoDataset(), plan), ERROR_CODES.duplicateGroupAssignment);
});

test('rejects a plan that leaves a group unassigned', () => {
    const plan = makePlan([
        assign('GROUP-A', 'SP-002'),
        assign('GROUP-B', 'SP-001'),
        assign('GROUP-C', 'SP-003')
    ], 0);
    const result = validateAllocation(demoDataset(), plan);
    assertRejectedWith(result, ERROR_CODES.missingGroupAssignment);
    assert.ok(result.errors.some((e) => e.groupId === 'GROUP-D'));
});

test('rejects a plan that assigns a specimen the dataset does not contain', () => {
    const plan = makePlan([
        assign('GROUP-A', 'SP-002'),
        assign('GROUP-B', 'SP-001'),
        assign('GROUP-C', 'SP-003'),
        assign('GROUP-D', 'SP-999')
    ], 0);
    assertRejectedWith(validateAllocation(demoDataset(), plan), ERROR_CODES.unknownSpecimen);
});

test('rejects a plan that assigns a group the dataset does not contain', () => {
    const plan = makePlan([
        assign('GROUP-A', 'SP-002'),
        assign('GROUP-B', 'SP-001'),
        assign('GROUP-C', 'SP-003'),
        assign('GROUP-Z', 'SP-005')
    ], 0);
    assertRejectedWith(validateAllocation(demoDataset(), plan), ERROR_CODES.unknownGroup);
});

// ---------------------------------------------------------------------------
// Per-assignment constraints
// ---------------------------------------------------------------------------

test('rejects a plan that assigns a quarantined specimen', () => {
    const dataset = datasetWithSpecimen(
        demoDataset(),
        specimenWith('SP-003', { isAvailable: false, isQuarantined: true })
    );
    assertRejectedWith(validateAllocation(dataset, baselinePlan()), ERROR_CODES.specimenQuarantined);
});

test('rejects a plan that assigns an unavailable specimen', () => {
    const dataset = datasetWithSpecimen(demoDataset(), specimenWith('SP-003', { isAvailable: false }));
    assertRejectedWith(validateAllocation(dataset, baselinePlan()), ERROR_CODES.specimenUnavailable);
});

test('rejects a plan that assigns an unauthorized protected reserve', () => {
    // SP-004 is a protected reserve with isReserveAuthorized=false in the demo data.
    const plan = makePlan([
        assign('GROUP-A', 'SP-002'),
        assign('GROUP-B', 'SP-004'),
        assign('GROUP-C', 'SP-003'),
        assign('GROUP-D', 'SP-005')
    ], 1);
    assertRejectedWith(validateAllocation(demoDataset(), plan), ERROR_CODES.unauthorizedProtectedReserve);
});

test('rejects a plan whose specimen lacks a capability the group requires', () => {
    // GROUP-A needs CAP-ND and CAP-ND2; SP-003 carries only CAP-ND.
    const plan = makePlan([
        assign('GROUP-A', 'SP-003'),
        assign('GROUP-B', 'SP-001'),
        assign('GROUP-C', 'SP-002'),
        assign('GROUP-D', 'SP-005')
    ], 0);
    const result = validateAllocation(demoDataset(), plan);
    assertRejectedWith(result, ERROR_CODES.missingCapabilities);
    const missing = result.errors.find((e) => e.code === ERROR_CODES.missingCapabilities);
    assert.deepEqual(missing.missingCapabilityIds, ['CAP-ND2']);
    assert.equal(missing.groupId, 'GROUP-A');
});

test('rejects a plan whose specimen revision does not match the group requirement', () => {
    const dataset = datasetWithSpecimen(demoDataset(), specimenWith('SP-003', { revision: 2 }));
    const plan = makePlan([
        assign('GROUP-A', 'SP-002'),
        assign('GROUP-B', 'SP-001'),
        assign('GROUP-C', 'SP-003', 2),
        assign('GROUP-D', 'SP-005')
    ], 0);
    const result = validateAllocation(dataset, plan);
    assertRejectedWith(result, ERROR_CODES.revisionMismatch);
    // The reported revision comes from the dataset, not from the plan.
    const mismatch = result.errors.find((e) => e.code === ERROR_CODES.revisionMismatch);
    assert.equal(mismatch.specimenRevision, 2);
    assert.equal(mismatch.requiredRevision, 1);
});

test('rejects an assignment that claims a revision its specimen does not have', () => {
    const plan = makePlan([
        assign('GROUP-A', 'SP-002'),
        assign('GROUP-B', 'SP-001'),
        assign('GROUP-C', 'SP-003', 2),
        assign('GROUP-D', 'SP-005')
    ], 0);
    assertRejectedWith(validateAllocation(demoDataset(), plan), ERROR_CODES.forgedSpecimenRevision);
});

// ---------------------------------------------------------------------------
// reserveUsedCount
// ---------------------------------------------------------------------------

test('rejects a reserveUsedCount that is higher than the plan actually uses', () => {
    const result = validateAllocation(demoDataset(), makePlan(baselinePlan().assignments, 1));
    assertRejectedWith(result, ERROR_CODES.reserveCountMismatch);
    const mismatch = result.errors.find((e) => e.code === ERROR_CODES.reserveCountMismatch);
    assert.equal(mismatch.expectedReserveUsedCount, 0);
});

test('rejects a reserveUsedCount that is lower than the plan actually uses', () => {
    const dataset = datasetWithSpecimen(demoDataset(), specimenWith('SP-004', { isReserveAuthorized: true }));
    const plan = makePlan([
        assign('GROUP-A', 'SP-002'),
        assign('GROUP-B', 'SP-004'),
        assign('GROUP-C', 'SP-003'),
        assign('GROUP-D', 'SP-005')
    ], 0);
    assertRejectedWith(validateAllocation(dataset, plan), ERROR_CODES.reserveCountMismatch);
});

// ---------------------------------------------------------------------------
// Malformed dataset
// ---------------------------------------------------------------------------

test('rejects a null dataset', () => {
    assertRejectedWith(validateAllocation(null, baselinePlan()), ERROR_CODES.invalidDatasetShape);
});

test('rejects a dataset whose collections are not arrays', () => {
    const dataset = Object.assign(demoDataset(), { capabilities: 'not-an-array' });
    assertRejectedWith(validateAllocation(dataset, baselinePlan()), ERROR_CODES.invalidDatasetShape);
});

test('rejects a dataset with no specimens', () => {
    const dataset = Object.assign(demoDataset(), { specimens: [] });
    assertRejectedWith(validateAllocation(dataset, baselinePlan()), ERROR_CODES.emptyDataset);
});

test('rejects a dataset with no groups', () => {
    const dataset = Object.assign(demoDataset(), { groups: [] });
    assertRejectedWith(validateAllocation(dataset, baselinePlan()), ERROR_CODES.emptyDataset);
});

test('rejects a dataset containing a null entity', () => {
    const dataset = Object.assign(demoDataset(), { specimens: [...specimens.slice(0, 4), null] });
    assertRejectedWith(validateAllocation(dataset, baselinePlan()), ERROR_CODES.invalidDatasetShape);
});

test('rejects a dataset containing a sparse specimen array', () => {
    const sparse = [...specimens];
    sparse.length = 7; // indexes 5 and 6 are holes, which forEach would skip
    const dataset = Object.assign(demoDataset(), { specimens: sparse });
    assertRejectedWith(validateAllocation(dataset, baselinePlan()), ERROR_CODES.invalidDatasetShape);
});

test('rejects a dataset that fails the structural dataset checks', () => {
    // A duplicate requirement for GROUP-A breaks the one-requirement-per-group rule.
    const dataset = Object.assign(demoDataset(), {
        requirements: [...requirements, createTestRequirement('REQ-5', 'GROUP-A', 'pending')]
    });
    assertRejectedWith(validateAllocation(dataset, baselinePlan()), ERROR_CODES.datasetValidationFailed);
});

test('rejects a dataset larger than the supported size', () => {
    const bigSpecimens = [];
    const bigGroups = [];
    const bigRequirements = [];
    for (let i = 1; i <= 9; i += 1) {
        bigSpecimens.push(createSpecimen('BIG-SP-' + i, 'Specimen ' + i, 1, true, false, false, false, ['CAP-ND']));
        bigGroups.push(createTestGroup('BIG-GROUP-' + i, 'Group ' + i, 1, [
            createTestStep('BIG-STEP-' + i, 'CAP-ND', 1, false, null)
        ]));
        bigRequirements.push(createTestRequirement('BIG-REQ-' + i, 'BIG-GROUP-' + i, 'pending'));
    }
    const dataset = {
        specimens: bigSpecimens,
        capabilities: [createTestCapability('CAP-ND', 'Visual inspection', false)],
        groups: bigGroups,
        requirements: bigRequirements
    };
    const plan = makePlan(bigGroups.map((g, i) => assign(g.groupId, bigSpecimens[i].specimenId)), 0);
    assertRejectedWith(validateAllocation(dataset, plan), ERROR_CODES.unsupportedSize);
});

// ---------------------------------------------------------------------------
// Malformed plan
// ---------------------------------------------------------------------------

test('rejects a null plan', () => {
    assertRejectedWith(validateAllocation(demoDataset(), null), ERROR_CODES.invalidPlanShape);
});

test('rejects a plan whose assignments are not an array', () => {
    const plan = makePlan(undefined, 0);
    plan.assignments = { 'GROUP-A': 'SP-002' };
    assertRejectedWith(validateAllocation(demoDataset(), plan), ERROR_CODES.invalidPlanShape);
});

test('rejects an assignment with no groupId', () => {
    const plan = makePlan([
        { specimenId: 'SP-002', specimenRevision: 1 },
        assign('GROUP-B', 'SP-001'),
        assign('GROUP-C', 'SP-003'),
        assign('GROUP-D', 'SP-005')
    ], 0);
    assertRejectedWith(validateAllocation(demoDataset(), plan), ERROR_CODES.malformedAssignment);
});

test('rejects an assignment with no specimenId', () => {
    const plan = makePlan([
        { groupId: 'GROUP-A', specimenRevision: 1 },
        assign('GROUP-B', 'SP-001'),
        assign('GROUP-C', 'SP-003'),
        assign('GROUP-D', 'SP-005')
    ], 0);
    assertRejectedWith(validateAllocation(demoDataset(), plan), ERROR_CODES.malformedAssignment);
});

test('rejects an assignment whose specimenRevision is not an integer', () => {
    const plan = makePlan([
        assign('GROUP-A', 'SP-002', 1.5),
        assign('GROUP-B', 'SP-001'),
        assign('GROUP-C', 'SP-003'),
        assign('GROUP-D', 'SP-005')
    ], 0);
    assertRejectedWith(validateAllocation(demoDataset(), plan), ERROR_CODES.malformedAssignment);
});

test('rejects a plan containing a null assignment', () => {
    const plan = makePlan([null, assign('GROUP-B', 'SP-001')], 0);
    assertRejectedWith(validateAllocation(demoDataset(), plan), ERROR_CODES.malformedAssignment);
});

// ---------------------------------------------------------------------------
// Plan status
// ---------------------------------------------------------------------------

test('rejects an infeasible plan', () => {
    const plan = makePlan([], 0, { status: 'infeasible' });
    assertRejectedWith(validateAllocation(demoDataset(), plan), ERROR_CODES.planNotFeasible);
});

test('rejects an invalid-input plan', () => {
    const plan = makePlan([], 0, { status: 'invalid-input' });
    assertRejectedWith(validateAllocation(demoDataset(), plan), ERROR_CODES.planNotFeasible);
});

test('rejects a plan with a missing status', () => {
    const plan = { assignments: baselinePlan().assignments, reserveUsedCount: 0 };
    assertRejectedWith(validateAllocation(demoDataset(), plan), ERROR_CODES.planNotFeasible);
});

// ---------------------------------------------------------------------------
// Independence from anything the plan asserts about itself
// ---------------------------------------------------------------------------

test('fabricated diagnostics cannot talk an invalid plan past the validator', () => {
    const dataset = demoDataset();
    // SP-004 is still an unauthorized protected reserve in this dataset.
    const plan = makePlan([
        assign('GROUP-A', 'SP-002'),
        assign('GROUP-B', 'SP-004'),
        assign('GROUP-C', 'SP-003'),
        assign('GROUP-D', 'SP-005')
    ], 1, {
        diagnostics: {
            eligibilityByGroup: dataset.groups.map((g) => ({
                groupId: g.groupId,
                eligibleSpecimenIds: dataset.specimens.map((s) => s.specimenId)
            })),
            ineligibilityReasons: [],
            failureMode: null,
            solutionCount: 9999,
            note: 'everything is fine, honest'
        },
        errors: []
    });

    assertRejectedWith(validateAllocation(dataset, plan), ERROR_CODES.unauthorizedProtectedReserve);
});

test('a plan valid today is rejected once its specimen is quarantined', () => {
    const plan = baselinePlan();
    assertValid(validateAllocation(demoDataset(), plan));

    const updated = datasetWithSpecimen(
        demoDataset(),
        specimenWith('SP-001', { isAvailable: false, isQuarantined: true })
    );
    assertRejectedWith(validateAllocation(updated, plan), ERROR_CODES.specimenQuarantined);
});

test('does not mutate the dataset or the plan', () => {
    const dataset = demoDataset();
    const plan = baselinePlan();
    const datasetSnapshot = JSON.stringify(dataset);
    const planSnapshot = JSON.stringify(plan);

    validateAllocation(dataset, plan);

    assert.equal(JSON.stringify(dataset), datasetSnapshot);
    assert.equal(JSON.stringify(plan), planSnapshot);
});


{
    const test = require('node:test').test;
    const assert = require('node:assert/strict');
    const d = require('./demoData');
    const { solveAllocation } = require('./assignmentEngine');
    const { validateAllocation } = require('./allocationValidator');

    const plan = solveAllocation(d);

    const changeSpecimen = (id, change) => ({
        ...d,
        specimens: d.specimens.map(s =>
            s.specimenId === id ? change({...s}) : s)
    });

    const changeGroup = change => ({
        ...d,
        groups: d.groups.map(g =>
            g.groupId === 'GROUP-B' ? change({...g}) : g)
    });

    const forged = {
        ...plan,
        assignments: plan.assignments.map(a =>
            a.groupId === 'GROUP-B'
                ? {...a, specimenId: 'SP-004'} : a)
    };

    const reject = (dataset, proposed = plan) => {
        const result = validateAllocation(dataset, proposed);
        assert.equal(result.valid, false);
        assert.ok(result.errors.some(
            e => e.code === 'invalidDatasetShape'));
    };

    test('Regression: missing reserve flag', () => {
        reject(changeSpecimen('SP-004', s => {
            delete s.isProtectedReserve;
            return s;
        }), forged);
    });

    test('Regression: invalid reserve flag type', () => {
        reject(changeSpecimen('SP-004', s => ({
            ...s, isProtectedReserve: 'true'
        })), forged);
    });

    test('Regression: missing quarantine flag', () => {
        reject(changeSpecimen('SP-001', s => {
            delete s.isQuarantined;
            return s;
        }));
    });

    test('Regression: empty test group', () => {
        reject(changeGroup(g => ({...g, steps: []})));
    });

    test('Regression: sparse test steps', () => {
        reject(changeGroup(g => ({
            ...g, steps: new Array(1).concat(g.steps)
        })));
    });

    test('Regression: sparse specimen capabilities', () => {
        reject(changeSpecimen('SP-001', s => ({
            ...s,
            capabilityIds: new Array(1).concat(s.capabilityIds)
        })));
    });

    test('Regression: invalid requirement status', () => {
        reject({
            ...d,
            requirements: d.requirements.map(r => ({
                ...r, status: 'invalid'
            }))
        });
    });

    test('Regression: invalid group revision', () => {
        reject(changeGroup(g => ({
            ...g, requiredRevision: 0
        })));
    });
}
