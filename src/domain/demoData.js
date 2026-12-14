// Synthetic demo dataset for SpecimenBudget.
//
// This module contains a small but realistic set of fixtures that illustrate
// the core domain concepts and, specifically, the recovery scenario:
//
//   GROUP-B contains the destructive P5 step and can only be run by a specimen
//   that carries CAP-P5. SP-001 and SP-004 both carry CAP-P5.
//
//   An initial feasible allocation would be:
//     GROUP-A → SP-002   (carries CAP-ND, CAP-ND2)
//     GROUP-B → SP-001   (carries CAP-ND, CAP-P5)
//     GROUP-C → SP-003   (carries CAP-ND)
//     GROUP-D → SP-005   (carries CAP-ND, CAP-ND2)
//     SP-004 unused — a protected reserve held back for contingencies.
//
//   If SP-001 is quarantined, no complete allocation is possible, because SP-004
//   (the only other specimen with CAP-P5) is a protected reserve and its
//   isReserveAuthorized flag is false. SP-004 is physically available
//   (isAvailable=true) but must NOT be assigned until an authorised operator
//   explicitly sets isReserveAuthorized=true.
//
//   After the operator authorises SP-004, GROUP-B → SP-004 becomes valid and a
//   complete allocation is possible again. SP-004 must run all GROUP-B steps from
//   scratch; evidence from SP-001 is not transferred.
//
//   These assignments are illustrative only — the solver will determine them
//   independently based on the dataset's capability and revision constraints.
//
// All data is deterministic and stable — no randomness, no I/O.

'use strict';

const {
    createSpecimen,
    createTestCapability,
    createTestStep,
    createTestGroup,
    createTestRequirement
} = require('./model');

// ---------------------------------------------------------------------------
// Specimens
// ---------------------------------------------------------------------------
// Five specimens, all revision=1.
//
// SP-001 and SP-004 both carry CAP-P5 (destructive), making them candidates
// for GROUP-B. SP-004 is a protected reserve (isProtectedReserve=true) that is
// physically available but must not be assigned until authorised.

const specimens = Object.freeze([
    createSpecimen('SP-001', 'Specimen 001', 1, true,  false, false, false, ['CAP-ND', 'CAP-P5']),
    createSpecimen('SP-002', 'Specimen 002', 1, true,  false, false, false, ['CAP-ND', 'CAP-ND2']),
    createSpecimen('SP-003', 'Specimen 003', 1, true,  false, false, false, ['CAP-ND']),
    // SP-004: designated protected reserve — isProtectedReserve=true, isReserveAuthorized=false.
    // It is physically available (isAvailable=true) but must not be assigned to any requirement
    // until an authorised operator explicitly sets isReserveAuthorized=true.
    createSpecimen('SP-004', 'Specimen 004 (Protected Reserve)', 1, true, false, true, false, ['CAP-ND', 'CAP-P5']),
    createSpecimen('SP-005', 'Specimen 005', 1, true,  false, false, false, ['CAP-ND', 'CAP-ND2'])
]);

// ---------------------------------------------------------------------------
// Test Capabilities
// ---------------------------------------------------------------------------
// Three capabilities. CAP-P5 is the only destructive one.

const capabilities = Object.freeze([
    createTestCapability('CAP-ND',  'Visual inspection',   false),
    createTestCapability('CAP-ND2', 'Electrical testing',  false),
    createTestCapability('CAP-P5',  'Destructive testing', true)
]);

// ---------------------------------------------------------------------------
// Test Groups
// ---------------------------------------------------------------------------
// Four groups, all requiredRevision=1.
//
// GROUP-B contains the destructive P5 step (stepId='P5') and is at the centre
// of the recovery scenario. The destructive step declares 'B1' as its
// prerequisite — the non-destructive check must pass first.

// GROUP-A: two non-destructive steps.
const groupA = createTestGroup('GROUP-A', 'Group A', 1, [
    createTestStep('A1', 'CAP-ND',  1, false, null),
    createTestStep('A2', 'CAP-ND2', 2, false, null)
]);

// GROUP-B: non-destructive step first, then the destructive P5 step.
// Step 'P5' declares 'B1' as its prerequisite.
const groupB = createTestGroup('GROUP-B', 'Group B (P5)', 1, [
    createTestStep('B1', 'CAP-ND', 1, false, null),
    createTestStep('P5', 'CAP-P5', 2, true,  'B1')
]);

// GROUP-C: a single non-destructive step.
const groupC = createTestGroup('GROUP-C', 'Group C', 1, [
    createTestStep('C1', 'CAP-ND', 1, false, null)
]);

// GROUP-D: two non-destructive steps.
const groupD = createTestGroup('GROUP-D', 'Group D', 1, [
    createTestStep('D1', 'CAP-ND',  1, false, null),
    createTestStep('D2', 'CAP-ND2', 2, false, null)
]);

const groups = Object.freeze([groupA, groupB, groupC, groupD]);

// ---------------------------------------------------------------------------
// Test Requirements
// ---------------------------------------------------------------------------
// Four requirements, one per group, all status='pending'.
//
// Requirements represent testing demand only. No specimen is assigned here —
// specimen assignments are determined separately by the allocation engine.

const requirements = Object.freeze([
    createTestRequirement('REQ-1', 'GROUP-A', 'pending'),
    createTestRequirement('REQ-2', 'GROUP-B', 'pending'),
    createTestRequirement('REQ-3', 'GROUP-C', 'pending'),
    createTestRequirement('REQ-4', 'GROUP-D', 'pending')
]);

// ---------------------------------------------------------------------------
// Recovery Scenario Notes
// ---------------------------------------------------------------------------

/**
 * A human-readable summary of the recovery scenario demonstrated by this dataset.
 *
 * The scenario is:
 *   1. An initial feasible allocation places SP-001 on GROUP-B (the only non-reserve
 *      specimen carrying CAP-P5).
 *   2. If SP-001 is quarantined, no complete allocation is possible — SP-004 is the
 *      only other specimen with CAP-P5, but it is a protected reserve whose
 *      isReserveAuthorized flag is false.
 *   3. Recovery requires an authorised operator to explicitly set
 *      SP-004.isReserveAuthorized=true, after which GROUP-B → SP-004 becomes
 *      a valid allocation and a complete solution exists again.
 *   4. SP-004 must run all GROUP-B steps from scratch; evidence from SP-001 is
 *      NOT transferred.
 *   5. These assignments are illustrative only — the solver determines them
 *      independently based on capability and revision constraints.
 */
const RECOVERY_SCENARIO_NOTES =
    'Recovery scenario: an initial feasible allocation places SP-001 on GROUP-B ' +
    '(the only non-reserve specimen carrying CAP-P5). ' +
    'Quarantining SP-001 makes no complete allocation possible, because SP-004 — the only ' +
    'other specimen with CAP-P5 — is a protected reserve with isReserveAuthorized=false. ' +
    'Recovery requires an authorised operator to set SP-004.isReserveAuthorized=true, ' +
    'after which GROUP-B→SP-004 is valid again. ' +
    'SP-004 runs all GROUP-B steps from scratch; evidence from SP-001 is not transferred. ' +
    'These assignments are illustrative only — the solver determines them independently.';

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

module.exports = {
    specimens,
    capabilities,
    groups,
    requirements,
    RECOVERY_SCENARIO_NOTES
};
