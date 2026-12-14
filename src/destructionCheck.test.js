// Unit tests for the SpecimenBudget Destruction Check decision logic.
// Run with: npm test (uses Node's built-in test runner, no extra packages).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
    evaluateRequirements,
    findSpecimenLabel,
    findBlockingRequirementKeys
} = require('./destructionCheck');

// Builds a requirement record in the shape that evaluateRequirements expects.
function requirement(key, labels, statusCategoryKey = 'done') {
    return { key, labels, statusCategoryKey };
}

test('findSpecimenLabel returns the specimen label when one is present', () => {
    assert.equal(findSpecimenLabel(['urgent', 'specimen-SP-001']), 'specimen-SP-001');
});

test('findSpecimenLabel returns null when no label has the specimen prefix or labels are missing', () => {
    assert.equal(findSpecimenLabel(['urgent']), null);
    assert.equal(findSpecimenLabel([]), null);
    assert.equal(findSpecimenLabel(undefined), null);
});

test('findBlockingRequirementKeys returns only inward "Blocks" links', () => {
    const issuelinks = [
        { type: { name: 'Blocks' }, inwardIssue: { key: 'REQ-1' } },
        { type: { name: 'Blocks' }, outwardIssue: { key: 'REQ-2' } },
        { type: { name: 'Relates' }, inwardIssue: { key: 'REQ-3' } }
    ];
    assert.deepEqual(findBlockingRequirementKeys(issuelinks), ['REQ-1']);
});

test('findBlockingRequirementKeys returns an empty array when links are missing', () => {
    assert.deepEqual(findBlockingRequirementKeys(undefined), []);
    assert.deepEqual(findBlockingRequirementKeys([]), []);
});

test('allows the transition when all blocking requirements are done and match the specimen', () => {
    const decision = evaluateRequirements('specimen-SP-001', [
        requirement('REQ-1', ['specimen-SP-001']),
        requirement('REQ-2', ['specimen-SP-001', 'audit'])
    ]);
    assert.equal(decision.allowed, true);
});

test('blocks when a blocking requirement is not complete', () => {
    const decision = evaluateRequirements('specimen-SP-001', [
        requirement('REQ-1', ['specimen-SP-001'], 'indeterminate')
    ]);
    assert.equal(decision.allowed, false);
    assert.match(decision.errorMessage, /incomplete: REQ-1/);
});

test('blocks when a requirement specimen does not match the work item specimen', () => {
    const decision = evaluateRequirements('specimen-SP-001', [
        requirement('REQ-1', ['specimen-SP-999'])
    ]);
    assert.equal(decision.allowed, false);
    assert.match(decision.errorMessage, /specimen does not match specimen-SP-001: REQ-1/);
});

test('blocks when the requirement has no specimen label', () => {
    const decision = evaluateRequirements('specimen-SP-001', [requirement('REQ-1', [])]);
    assert.equal(decision.allowed, false);
});

test('fails closed when the work item has no specimen label', () => {
    const decision = evaluateRequirements(null, [requirement('REQ-1', ['specimen-SP-001'])]);
    assert.equal(decision.allowed, false);
});

test('fails closed when no blocking requirements are linked', () => {
    const decision = evaluateRequirements('specimen-SP-001', []);
    assert.equal(decision.allowed, false);
    assert.match(decision.errorMessage, /evidence is missing/);
});
