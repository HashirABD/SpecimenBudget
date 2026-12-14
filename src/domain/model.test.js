// Unit tests for the SpecimenBudget domain model (model.js) and demo dataset (demoData.js).
// Run with: npm test (uses Node's built-in test runner, no extra packages).

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
    REQUIREMENT_STATUSES,
    createSpecimen,
    createTestCapability,
    createTestStep,
    createTestGroup,
    createTestRequirement
} = require('./model');

const {
    specimens,
    capabilities,
    groups,
    requirements,
    RECOVERY_SCENARIO_NOTES
} = require('./demoData');

// ---------------------------------------------------------------------------
// createSpecimen
// ---------------------------------------------------------------------------

test('createSpecimen returns correct shape on valid inputs', () => {
    const s = createSpecimen('SP-TEST', 'Test Specimen', 2, true, false, false, false, ['CAP-ND']);
    assert.equal(s.specimenId, 'SP-TEST');
    assert.equal(s.name, 'Test Specimen');
    assert.equal(s.revision, 2);
    assert.equal(s.isAvailable, true);
    assert.equal(s.isQuarantined, false);
    assert.equal(s.isProtectedReserve, false);
    assert.equal(s.isReserveAuthorized, false);
    assert.deepEqual([...s.capabilityIds], ['CAP-ND']);
});

test('createSpecimen throws when specimenId is missing', () => {
    assert.throws(
        () => createSpecimen('', 'Name', 1, true, false, false, false, ['CAP-ND']),
        TypeError
    );
});

test('createSpecimen throws when revision is not an integer >= 1', () => {
    assert.throws(
        () => createSpecimen('SP-X', 'Name', 0, true, false, false, false, ['CAP-ND']),
        TypeError
    );
    assert.throws(
        () => createSpecimen('SP-X', 'Name', 1.5, true, false, false, false, ['CAP-ND']),
        TypeError
    );
});

test('createSpecimen throws when a boolean field is not a boolean', () => {
    assert.throws(
        () => createSpecimen('SP-X', 'Name', 1, 'yes', false, false, false, ['CAP-ND']),
        TypeError
    );
});

test('createSpecimen throws when name is not a string', () => {
    assert.throws(
        () => createSpecimen('SP-X', null, 1, true, false, false, false, ['CAP-ND']),
        TypeError
    );
});

test('createSpecimen throws when capabilityIds is an empty array', () => {
    assert.throws(
        () => createSpecimen('SP-X', 'Name', 1, true, false, false, false, []),
        TypeError
    );
});

test('createSpecimen throws when capabilityIds contains a duplicate', () => {
    assert.throws(
        () => createSpecimen('SP-X', 'Name', 1, true, false, false, false, ['CAP-ND', 'CAP-ND']),
        TypeError
    );
});

test('createSpecimen throws when capabilityIds contains a non-string element', () => {
    assert.throws(
        () => createSpecimen('SP-X', 'Name', 1, true, false, false, false, [42]),
        TypeError
    );
});

test('createSpecimen throws when capabilityIds is not an array', () => {
    assert.throws(
        () => createSpecimen('SP-X', 'Name', 1, true, false, false, false, 'CAP-ND'),
        TypeError
    );
});

// ---------------------------------------------------------------------------
// createTestCapability
// ---------------------------------------------------------------------------

test('createTestCapability returns correct shape on valid inputs', () => {
    const c = createTestCapability('CAP-X', 'Example Capability', true);
    assert.equal(c.capabilityId, 'CAP-X');
    assert.equal(c.name, 'Example Capability');
    assert.equal(c.isDestructive, true);
});

test('createTestCapability throws when capabilityId is missing', () => {
    assert.throws(
        () => createTestCapability('', 'Name', false),
        TypeError
    );
});

test('createTestCapability throws when isDestructive is not a boolean', () => {
    assert.throws(
        () => createTestCapability('CAP-X', 'Name', 1),
        TypeError
    );
});

// ---------------------------------------------------------------------------
// createTestStep
// ---------------------------------------------------------------------------

test('createTestStep returns correct shape with null prerequisiteStepId', () => {
    const step = createTestStep('S1', 'CAP-ND', 1, false, null);
    assert.equal(step.stepId, 'S1');
    assert.equal(step.capabilityId, 'CAP-ND');
    assert.equal(step.order, 1);
    assert.equal(step.isDestructive, false);
    assert.equal(step.prerequisiteStepId, null);
});

test('createTestStep returns correct shape with a non-null prerequisiteStepId', () => {
    const step = createTestStep('S2', 'CAP-P5', 2, true, 'S1');
    assert.equal(step.prerequisiteStepId, 'S1');
    assert.equal(step.isDestructive, true);
});

test('createTestStep throws when stepId is missing', () => {
    assert.throws(
        () => createTestStep('', 'CAP-ND', 1, false, null),
        TypeError
    );
});

test('createTestStep throws when order is < 1', () => {
    assert.throws(
        () => createTestStep('S1', 'CAP-ND', 0, false, null),
        TypeError
    );
});

test('createTestStep throws when prerequisiteStepId is an empty string (must be null or non-empty)', () => {
    assert.throws(
        () => createTestStep('S2', 'CAP-ND', 2, false, ''),
        TypeError
    );
});

test('createTestStep throws when isDestructive is not a boolean', () => {
    assert.throws(
        () => createTestStep('S1', 'CAP-ND', 1, 'false', null),
        TypeError
    );
});

// ---------------------------------------------------------------------------
// createTestGroup
// ---------------------------------------------------------------------------

test('createTestGroup returns correct shape on valid inputs', () => {
    const steps = [createTestStep('G1', 'CAP-ND', 1, false, null)];
    const group = createTestGroup('GRP-X', 'Group X', 1, steps);
    assert.equal(group.groupId, 'GRP-X');
    assert.equal(group.name, 'Group X');
    assert.equal(group.requiredRevision, 1);
    assert.equal(group.steps.length, 1);
});

test('createTestGroup throws when steps array is empty', () => {
    assert.throws(
        () => createTestGroup('GRP-X', 'Group X', 1, []),
        TypeError
    );
});

test('createTestGroup throws when steps is not an array', () => {
    assert.throws(
        () => createTestGroup('GRP-X', 'Group X', 1, null),
        TypeError
    );
});

test('createTestGroup throws when groupId is missing', () => {
    const steps = [createTestStep('G1', 'CAP-ND', 1, false, null)];
    assert.throws(
        () => createTestGroup('', 'Group X', 1, steps),
        TypeError
    );
});

test('createTestGroup throws when requiredRevision < 1', () => {
    const steps = [createTestStep('G1', 'CAP-ND', 1, false, null)];
    assert.throws(
        () => createTestGroup('GRP-X', 'Group X', 0, steps),
        TypeError
    );
});

test('createTestGroup throws when requiredRevision is not an integer', () => {
    const steps = [createTestStep('G1', 'CAP-ND', 1, false, null)];
    assert.throws(
        () => createTestGroup('GRP-X', 'Group X', 1.5, steps),
        TypeError
    );
});

// ---------------------------------------------------------------------------
// createTestRequirement
// ---------------------------------------------------------------------------

test('createTestRequirement returns correct shape on valid inputs', () => {
    const req = createTestRequirement('REQ-T', 'GROUP-A', 'pending');
    assert.equal(req.requirementId, 'REQ-T');
    assert.equal(req.groupId, 'GROUP-A');
    assert.equal(req.status, 'pending');
});

test('createTestRequirement accepts all valid statuses', () => {
    for (const status of REQUIREMENT_STATUSES) {
        const req = createTestRequirement('REQ-T', 'GROUP-A', status);
        assert.equal(req.status, status);
    }
});

test('createTestRequirement throws on an invalid status', () => {
    assert.throws(
        () => createTestRequirement('REQ-T', 'GROUP-A', 'unknown'),
        TypeError
    );
});

test('createTestRequirement throws when requirementId is missing', () => {
    assert.throws(
        () => createTestRequirement('', 'GROUP-A', 'pending'),
        TypeError
    );
});

test('createTestRequirement throws when groupId is missing', () => {
    assert.throws(
        () => createTestRequirement('REQ-T', '', 'pending'),
        TypeError
    );
});

// ---------------------------------------------------------------------------
// Demo dataset — structural invariants
// ---------------------------------------------------------------------------

test('demo dataset has exactly 5 specimens', () => {
    assert.equal(specimens.length, 5);
});

test('demo dataset has exactly 4 groups', () => {
    assert.equal(groups.length, 4);
});

test('demo dataset has exactly 3 capabilities', () => {
    assert.equal(capabilities.length, 3);
});

test('demo dataset has exactly 4 requirements', () => {
    assert.equal(requirements.length, 4);
});

test('all specimenIds in the demo dataset are unique', () => {
    const ids = specimens.map((s) => s.specimenId);
    const unique = new Set(ids);
    assert.equal(unique.size, ids.length);
});

test('all 4 requirements have status=pending', () => {
    for (const req of requirements) {
        assert.equal(req.status, 'pending', 'Expected ' + req.requirementId + ' to have status pending');
    }
});

test('REQ-1 has groupId=GROUP-A', () => {
    const req1 = requirements.find((r) => r.requirementId === 'REQ-1');
    assert.ok(req1, 'REQ-1 must exist');
    assert.equal(req1.groupId, 'GROUP-A');
});

test('REQ-2 has groupId=GROUP-B', () => {
    const req2 = requirements.find((r) => r.requirementId === 'REQ-2');
    assert.ok(req2, 'REQ-2 must exist');
    assert.equal(req2.groupId, 'GROUP-B');
});

test('REQ-3 has groupId=GROUP-C', () => {
    const req3 = requirements.find((r) => r.requirementId === 'REQ-3');
    assert.ok(req3, 'REQ-3 must exist');
    assert.equal(req3.groupId, 'GROUP-C');
});

test('REQ-4 has groupId=GROUP-D', () => {
    const req4 = requirements.find((r) => r.requirementId === 'REQ-4');
    assert.ok(req4, 'REQ-4 must exist');
    assert.equal(req4.groupId, 'GROUP-D');
});

test('requirements do not have a specimenId field', () => {
    for (const req of requirements) {
        assert.equal(req.specimenId, undefined, req.requirementId + ' should not have specimenId');
    }
});

test('GROUP-B contains exactly one destructive step', () => {
    const groupB = groups.find((g) => g.groupId === 'GROUP-B');
    assert.ok(groupB, 'GROUP-B must exist in the demo dataset');
    const destructiveSteps = groupB.steps.filter((s) => s.isDestructive);
    assert.equal(destructiveSteps.length, 1);
});

test('the destructive step in GROUP-B has stepId=P5', () => {
    const groupB = groups.find((g) => g.groupId === 'GROUP-B');
    const destructiveStep = groupB.steps.find((s) => s.isDestructive);
    assert.equal(destructiveStep.stepId, 'P5');
});

test('the destructive step in GROUP-B has a non-null prerequisiteStepId', () => {
    const groupB = groups.find((g) => g.groupId === 'GROUP-B');
    const destructiveStep = groupB.steps.find((s) => s.isDestructive);
    assert.notEqual(destructiveStep.prerequisiteStepId, null);
    assert.equal(typeof destructiveStep.prerequisiteStepId, 'string');
});

test('GROUP-B requiredRevision=1', () => {
    const groupB = groups.find((g) => g.groupId === 'GROUP-B');
    assert.ok(groupB, 'GROUP-B must exist');
    assert.equal(groupB.requiredRevision, 1);
});

test('SP-004 is a protected reserve with isReserveAuthorized=false and isAvailable=true', () => {
    const sp004 = specimens.find((s) => s.specimenId === 'SP-004');
    assert.ok(sp004, 'SP-004 must exist in the demo dataset');
    assert.equal(sp004.isProtectedReserve, true);
    assert.equal(sp004.isReserveAuthorized, false);
    assert.equal(sp004.isAvailable, true);
});

test('SP-001 capabilityIds includes CAP-P5', () => {
    const sp001 = specimens.find((s) => s.specimenId === 'SP-001');
    assert.ok(sp001, 'SP-001 must exist');
    assert.ok(sp001.capabilityIds.includes('CAP-P5'), 'SP-001 should carry CAP-P5');
});

test('SP-004 capabilityIds includes CAP-P5', () => {
    const sp004 = specimens.find((s) => s.specimenId === 'SP-004');
    assert.ok(sp004, 'SP-004 must exist');
    assert.ok(sp004.capabilityIds.includes('CAP-P5'), 'SP-004 should carry CAP-P5');
});

test('SP-003 capabilityIds deep equals [CAP-ND]', () => {
    const sp003 = specimens.find((s) => s.specimenId === 'SP-003');
    assert.ok(sp003, 'SP-003 must exist');
    assert.deepEqual([...sp003.capabilityIds], ['CAP-ND']);
});

test('RECOVERY_SCENARIO_NOTES is a non-empty string', () => {
    assert.equal(typeof RECOVERY_SCENARIO_NOTES, 'string');
    assert.ok(RECOVERY_SCENARIO_NOTES.length > 0);
});
