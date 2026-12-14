// Unit tests for the SpecimenBudget dataset validation logic (validation.js).
// Run with: npm test (uses Node's built-in test runner, no extra packages).

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { validateDataset } = require('./validation');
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
// Helper — build a fresh copy of the demo dataset so mutations in one test
// do not bleed into another.
// ---------------------------------------------------------------------------
function demoDataset() {
    return { specimens: [...specimens], capabilities: [...capabilities], groups: [...groups], requirements: [...requirements] };
}

// ---------------------------------------------------------------------------
// Happy path — the full valid demo dataset
// ---------------------------------------------------------------------------

test('validateDataset returns valid=true with no errors for the demo dataset', () => {
    const result = validateDataset(demoDataset());
    assert.deepEqual(result, { valid: true, errors: [] });
});

// ---------------------------------------------------------------------------
// Check 1 — Duplicate specimenId
// ---------------------------------------------------------------------------

test('duplicate specimenId produces an error about duplicate specimenId', () => {
    const ds = demoDataset();
    // Add a second specimen with the same ID as SP-001.
    const dup = createSpecimen('SP-001', 'Duplicate', 1, true, false, false, false, ['CAP-ND']);
    ds.specimens = [...ds.specimens, dup];
    const result = validateDataset(ds);
    assert.equal(result.valid, false);
    assert.ok(
        result.errors.some((e) => e.includes('Duplicate specimenId') && e.includes('SP-001')),
        'Expected a duplicate specimenId error; got: ' + JSON.stringify(result.errors)
    );
});

// ---------------------------------------------------------------------------
// Check 5 — Specimen references unknown capabilityId
// ---------------------------------------------------------------------------

test('specimen with unknown capabilityId produces a capability reference error', () => {
    const ds = demoDataset();
    // Replace SP-005 with one that references a non-existent capability.
    ds.specimens = ds.specimens.filter((s) => s.specimenId !== 'SP-005');
    const badSpecimen = createSpecimen('SP-005', 'Specimen 005', 1, true, false, false, false, ['CAP-UNKNOWN']);
    ds.specimens = [...ds.specimens, badSpecimen];
    const result = validateDataset(ds);
    assert.equal(result.valid, false);
    assert.ok(
        result.errors.some((e) => e.includes('SP-005') && e.includes('CAP-UNKNOWN')),
        'Expected a capability reference error; got: ' + JSON.stringify(result.errors)
    );
});

// ---------------------------------------------------------------------------
// Check 6 — Requirement references unknown groupId
// ---------------------------------------------------------------------------

test('requirement with unknown groupId produces a group reference error', () => {
    const ds = demoDataset();
    // Replace REQ-4 with one pointing at a non-existent group.
    ds.requirements = ds.requirements.filter((r) => r.requirementId !== 'REQ-4');
    const badReq = createTestRequirement('REQ-4', 'GROUP-NONEXISTENT', 'pending');
    ds.requirements = [...ds.requirements, badReq];
    const result = validateDataset(ds);
    assert.equal(result.valid, false);
    assert.ok(
        result.errors.some((e) => e.includes('REQ-4') && e.includes('GROUP-NONEXISTENT')),
        'Expected a group reference error; got: ' + JSON.stringify(result.errors)
    );
});

// ---------------------------------------------------------------------------
// Check 7 — Two requirements for the same group
// ---------------------------------------------------------------------------

test('two requirements for the same group produces an error', () => {
    const ds = demoDataset();
    // Add a second requirement for GROUP-A (REQ-1 already covers it).
    const extraReq = createTestRequirement('REQ-X', 'GROUP-A', 'pending');
    ds.requirements = [...ds.requirements, extraReq];
    const result = validateDataset(ds);
    assert.equal(result.valid, false);
    assert.ok(
        result.errors.some((e) => e.includes('GROUP-A') && /2 requirement/.test(e)),
        'Expected a "two requirements" error; got: ' + JSON.stringify(result.errors)
    );
});

// ---------------------------------------------------------------------------
// Check 7 — One group with no requirement
// ---------------------------------------------------------------------------

test('a group with no requirement produces an error', () => {
    const ds = demoDataset();
    // Remove the requirement that covers GROUP-D so GROUP-D has zero.
    ds.requirements = ds.requirements.filter((r) => r.groupId !== 'GROUP-D');
    const result = validateDataset(ds);
    assert.equal(result.valid, false);
    assert.ok(
        result.errors.some((e) => e.includes('GROUP-D') && /no requirement/.test(e)),
        'Expected a "no requirement" error for GROUP-D; got: ' + JSON.stringify(result.errors)
    );
});

// ---------------------------------------------------------------------------
// Check 8 — Duplicate stepId across two groups
// ---------------------------------------------------------------------------

test('duplicate stepId across two groups produces an error', () => {
    const ds = demoDataset();
    // Replace GROUP-D with a group that reuses stepId 'A1' from GROUP-A.
    ds.groups = ds.groups.filter((g) => g.groupId !== 'GROUP-D');
    const groupDWithDup = createTestGroup('GROUP-D', 'Group D', 1, [
        createTestStep('A1', 'CAP-ND',  1, false, null),  // 'A1' already exists in GROUP-A
        createTestStep('D2', 'CAP-ND2', 2, false, null)
    ]);
    ds.groups = [...ds.groups, groupDWithDup];
    const result = validateDataset(ds);
    assert.equal(result.valid, false);
    assert.ok(
        result.errors.some((e) => e.includes('A1') && /[Dd]uplicate/.test(e)),
        'Expected a duplicate stepId error; got: ' + JSON.stringify(result.errors)
    );
});

// ---------------------------------------------------------------------------
// Check 9 — Steps with order gap (1, 3)
// ---------------------------------------------------------------------------

test('steps with order gap (1,3) produces an error', () => {
    const ds = demoDataset();
    // Replace GROUP-C with one whose steps have orders 1 and 3.
    ds.groups = ds.groups.filter((g) => g.groupId !== 'GROUP-C');
    // We need to construct the gap group without going through createTestGroup
    // validation (it doesn't validate order gaps itself — that is validation.js's job).
    // createTestStep accepts any integer >= 1, so order=3 is a valid factory call.
    const groupCGap = createTestGroup('GROUP-C', 'Group C', 1, [
        createTestStep('C1', 'CAP-ND', 1, false, null),
        createTestStep('C2', 'CAP-ND', 3, false, null)  // gap: order jumps 1 → 3
    ]);
    ds.groups = [...ds.groups, groupCGap];
    const result = validateDataset(ds);
    assert.equal(result.valid, false);
    assert.ok(
        result.errors.some((e) => e.includes('GROUP-C') && /gap|order/.test(e)),
        'Expected an order-gap error; got: ' + JSON.stringify(result.errors)
    );
});

// ---------------------------------------------------------------------------
// Check 10 — prerequisiteStepId pointing to a stepId in a different group
// ---------------------------------------------------------------------------

test('prerequisiteStepId pointing to a stepId in a different group produces an error', () => {
    const ds = demoDataset();
    // Replace GROUP-C so its only step references 'A1' (which lives in GROUP-A).
    ds.groups = ds.groups.filter((g) => g.groupId !== 'GROUP-C');
    const groupCCrossGroup = createTestGroup('GROUP-C', 'Group C', 1, [
        createTestStep('C1', 'CAP-ND', 1, false, 'A1')  // 'A1' is in GROUP-A, not GROUP-C
    ]);
    ds.groups = [...ds.groups, groupCCrossGroup];
    const result = validateDataset(ds);
    assert.equal(result.valid, false);
    assert.ok(
        result.errors.some((e) => e.includes('C1') && e.includes('A1')),
        'Expected a cross-group prerequisite error; got: ' + JSON.stringify(result.errors)
    );
});

// ---------------------------------------------------------------------------
// Check 10 — prerequisiteStepId pointing to a later step within same group
// ---------------------------------------------------------------------------

test('prerequisiteStepId pointing to a later step within same group produces an error', () => {
    const ds = demoDataset();
    // Replace GROUP-C with two steps where step 1 declares step 2 as its prerequisite.
    ds.groups = ds.groups.filter((g) => g.groupId !== 'GROUP-C');
    const groupCBackward = createTestGroup('GROUP-C', 'Group C', 1, [
        createTestStep('C1', 'CAP-ND', 1, false, 'C2'),  // C1 (order 1) requires C2 (order 2) — wrong
        createTestStep('C2', 'CAP-ND', 2, false, null)
    ]);
    ds.groups = [...ds.groups, groupCBackward];
    const result = validateDataset(ds);
    assert.equal(result.valid, false);
    assert.ok(
        result.errors.some((e) => e.includes('C1') && e.includes('C2')),
        'Expected a backward-prerequisite error; got: ' + JSON.stringify(result.errors)
    );
});

// ---------------------------------------------------------------------------
// Check 11 — Step with isDestructive=true using a non-destructive capabilityId
// ---------------------------------------------------------------------------

test('step with isDestructive=true using a non-destructive capability produces an error', () => {
    const ds = demoDataset();
    // Replace GROUP-C: one step marked destructive but using CAP-ND (non-destructive).
    ds.groups = ds.groups.filter((g) => g.groupId !== 'GROUP-C');
    const groupCMismatch = createTestGroup('GROUP-C', 'Group C', 1, [
        createTestStep('C1', 'CAP-ND', 1, true, null)  // isDestructive=true but CAP-ND.isDestructive=false
    ]);
    ds.groups = [...ds.groups, groupCMismatch];
    const result = validateDataset(ds);
    assert.equal(result.valid, false);
    assert.ok(
        result.errors.some((e) => e.includes('C1') && e.includes('isDestructive')),
        'Expected an isDestructive mismatch error; got: ' + JSON.stringify(result.errors)
    );
});

// ---------------------------------------------------------------------------
// Check 12 — Step after a destructive step in the same group
// ---------------------------------------------------------------------------

test('step appearing after a destructive step in the same group produces an error', () => {
    const ds = demoDataset();
    // Replace GROUP-C: destructive step first (order 1), non-destructive second (order 2).
    ds.groups = ds.groups.filter((g) => g.groupId !== 'GROUP-C');
    const groupCDestructiveFirst = createTestGroup('GROUP-C', 'Group C', 1, [
        createTestStep('C1', 'CAP-P5', 1, true,  null),  // destructive at order 1
        createTestStep('C2', 'CAP-ND', 2, false, null)   // non-destructive at order 2 — invalid
    ]);
    ds.groups = [...ds.groups, groupCDestructiveFirst];
    const result = validateDataset(ds);
    assert.equal(result.valid, false);
    assert.ok(
        result.errors.some((e) => e.includes('C2') && /after.*destructive|destructive.*last/i.test(e)),
        'Expected a "step after destructive" error; got: ' + JSON.stringify(result.errors)
    );
});

// ---------------------------------------------------------------------------
// Check 13 — isReserveAuthorized=true with isProtectedReserve=false
// ---------------------------------------------------------------------------

test('isReserveAuthorized=true with isProtectedReserve=false produces an error', () => {
    const ds = demoDataset();
    // Replace SP-005 with one that is authorized but not a protected reserve.
    ds.specimens = ds.specimens.filter((s) => s.specimenId !== 'SP-005');
    const badSpecimen = createSpecimen('SP-005', 'Specimen 005', 1, true, false, false, true, ['CAP-ND']);
    ds.specimens = [...ds.specimens, badSpecimen];
    const result = validateDataset(ds);
    assert.equal(result.valid, false);
    assert.ok(
        result.errors.some((e) => e.includes('SP-005') && e.includes('isReserveAuthorized')),
        'Expected an isReserveAuthorized error; got: ' + JSON.stringify(result.errors)
    );
});

// ---------------------------------------------------------------------------
// Check 14 — isAvailable=true with isQuarantined=true
// ---------------------------------------------------------------------------

test('isAvailable=true with isQuarantined=true produces an error', () => {
    const ds = demoDataset();
    // Replace SP-005 with one that is both available and quarantined.
    ds.specimens = ds.specimens.filter((s) => s.specimenId !== 'SP-005');
    const badSpecimen = createSpecimen('SP-005', 'Specimen 005', 1, true, true, false, false, ['CAP-ND']);
    ds.specimens = [...ds.specimens, badSpecimen];
    const result = validateDataset(ds);
    assert.equal(result.valid, false);
    assert.ok(
        result.errors.some((e) => e.includes('SP-005') && e.includes('isAvailable') && e.includes('isQuarantined')),
        'Expected an isAvailable+isQuarantined error; got: ' + JSON.stringify(result.errors)
    );
});


require('node:test').test('Regression: unknown step capability', () => {
    const assert = require('node:assert/strict');
    const demo = require('./demoData');
    const { validateDataset } = require('./validation');

    const groups = demo.groups.map(g => ({
        ...g,
        steps: g.steps.map(s => s.stepId === 'A1'
            ? { ...s, capabilityId: 'CAP-UNKNOWN' }
            : s)
    }));

    const result = validateDataset({ ...demo, groups });
    assert.equal(result.valid, false);
    assert.ok(result.errors.some(e => e.includes('unknown capabilityId')));
});

require('node:test').test('Regression: multiple destructive steps', () => {
    const assert = require('node:assert/strict');
    const demo = require('./demoData');
    const { validateDataset } = require('./validation');

    const groups = demo.groups.map(g => g.groupId === 'GROUP-B'
        ? {
            ...g,
            steps: [...g.steps, {
                stepId: 'P6',
                capabilityId: 'CAP-P5',
                order: 3,
                isDestructive: true,
                prerequisiteStepId: 'P5'
            }]
        }
        : g);

    const result = validateDataset({ ...demo, groups });
    assert.equal(result.valid, false);
    assert.ok(result.errors.some(e => e.includes('appears after destructive step')));
});
