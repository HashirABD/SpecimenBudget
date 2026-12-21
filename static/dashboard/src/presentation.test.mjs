// UNIT TESTS for static/dashboard/src/presentation.mjs (dashboard frontend).
//
// WHAT RUNS FOR REAL
//   The pure presentation helpers, fed with the real demo dataset from
//   src/domain/demoData.js (the same data initializeDemo stores).
//
// WHAT IS NOT COVERED HERE
//   The DOM views, the bridge and the resolver. presentation.mjs has no DOM or
//   bridge code, which is why it can be tested with Node alone; the backend
//   contract is covered by the tests in src/dashboard/.
//
// Run with: npm test
// This file is an ES module (.mjs) because presentation.mjs is one.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

// demoData.js is a CommonJS module. Node lets an ES module import it; its
// module.exports object arrives as the default export.
import demoData from '../../../src/domain/demoData.js';

import {
    DASHBOARD_VIEWS,
    TONES,
    accessLabel,
    actionFailureMessage,
    capabilityIndex,
    capabilityName,
    dashboardView,
    dataVersionLabel,
    initializeDemoOutcome,
    isProjectAdmin,
    loadAnnouncement,
    notInitializedMessage,
    orderedSteps,
    plural,
    requirementStatus,
    requirementsForGroup,
    specimenStatus,
    stateMessage,
    stepDetails,
    summaryCards,
    toResolverResponse
} from './presentation.mjs';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

// A deep, mutable copy of the demo dataset, shaped like getDashboard's dataset.
function demoDataset() {
    const { specimens, capabilities, groups, requirements } = demoData;
    return JSON.parse(JSON.stringify({ specimens, capabilities, groups, requirements }));
}

// An 'ok' getDashboard response, as dashboardService.js returns it.
function okDashboard(overrides = {}) {
    return {
        status: 'ok',
        project: { id: '10000', key: 'SB' },
        permissions: { canAdminister: true },
        version: 1,
        dataset: demoDataset(),
        allocationPlan: { kind: 'none' },
        ...overrides
    };
}

function cardValues(cards) {
    return Object.fromEntries(cards.map((card) => [card.key, card.value]));
}

const ERROR_VIEWS = Object.freeze(['forbidden', 'invalid-context', 'permission-check-failed', 'malformed-state', 'unreachable', 'error']);

// ---------------------------------------------------------------------------
// Resolver responses and page states
// ---------------------------------------------------------------------------

describe('presentation: resolver responses', () => {
    it('passes through an object with a status and turns anything else into an error', () => {
        const response = { status: 'ok', version: 2 };
        assert.equal(toResolverResponse(response), response);
        [undefined, null, 'ok', 42, [], {}, { status: '' }, { status: 7 }, [{ status: 'ok' }]].forEach((value) => {
            assert.deepEqual(toResolverResponse(value), { status: 'error' }, 'for ' + JSON.stringify(value));
        });
    });

    it('maps every getDashboard status to its view, and anything unexpected to the error view', () => {
        assert.equal(dashboardView(okDashboard()), 'ok');
        assert.equal(dashboardView({ status: 'not-initialized', project: { id: '10000', key: 'SB' }, permissions: {} }), 'not-initialized');
        ERROR_VIEWS.forEach((status) => assert.equal(dashboardView({ status }), status));
        assert.equal(dashboardView({ status: 'invalid-request' }), 'error');
        assert.equal(dashboardView({ status: 'something-new' }), 'error');
        assert.equal(dashboardView(null), 'error');
        assert.deepEqual([...DASHBOARD_VIEWS].sort(), ['not-initialized', 'ok', ...ERROR_VIEWS].sort());
    });

    it('shows the error view for an ok response whose shape the views cannot read', () => {
        const broken = [
            okDashboard({ dataset: undefined }),
            okDashboard({ allocationPlan: null }),
            okDashboard({ dataset: { ...demoDataset(), specimens: 'SP-001' } }),
            okDashboard({ dataset: { ...demoDataset(), groups: [{ groupId: 'GROUP-A', steps: null }] } }),
            okDashboard({ dataset: { ...demoDataset(), specimens: [{ specimenId: 'SP-001' }] } })
        ];
        broken.forEach((response) => assert.equal(dashboardView(response), 'error'));
    });

    it('gives every refusal and error view a message, with retry only where the contract offers it', () => {
        const retryable = new Set(['permission-check-failed', 'malformed-state', 'unreachable', 'error']);
        ERROR_VIEWS.forEach((view) => {
            const message = stateMessage(view);
            assert.ok(message.title.length > 0, view + ' has a title');
            assert.ok(message.paragraphs.length > 0, view + ' has text');
            assert.equal(message.canRetry, retryable.has(view), view + ' retry');
        });
        assert.match(stateMessage('forbidden').paragraphs.join(' '), /Browse Projects/);
        assert.match(stateMessage('invalid-context').title, /Jira project/);
        assert.match(stateMessage('malformed-state').paragraphs.join(' '), /No data was changed/);
        assert.equal(stateMessage('not-a-view'), stateMessage('error'));
    });

    it('announces the headline of each view to screen readers', () => {
        assert.equal(loadAnnouncement('ok', okDashboard()), 'SpecimenBudget dashboard loaded.');
        assert.equal(loadAnnouncement('not-initialized', { status: 'not-initialized', permissions: { canAdminister: false } }),
            notInitializedMessage(false).title + '.');
        ERROR_VIEWS.forEach((view) => assert.equal(loadAnnouncement(view, { status: view }), stateMessage(view).title + '.'));
    });

    it('offers the demo dataset to project admins only, and promises never to overwrite data', () => {
        const admin = notInitializedMessage(true);
        assert.equal(admin.canLoadDemo, true);
        assert.match(admin.paragraphs.join(' '), /never overwrites/);

        [false, undefined, 'true', 1].forEach((value) => {
            const other = notInitializedMessage(value);
            assert.equal(other.canLoadDemo, false, 'for ' + JSON.stringify(value));
            assert.match(other.paragraphs.join(' '), /Ask a project administrator/);
        });
    });
});

// ---------------------------------------------------------------------------
// Header
// ---------------------------------------------------------------------------

describe('presentation: header', () => {
    it('labels the access level from the resolver permissions, defaulting to Viewer', () => {
        assert.equal(accessLabel({ canAdminister: true }), 'Project admin');
        assert.equal(isProjectAdmin({ canAdminister: true }), true);
        [{ canAdminister: false }, { canAdminister: 'true' }, {}, null, undefined, [true]].forEach((permissions) => {
            assert.equal(accessLabel(permissions), 'Viewer', 'for ' + JSON.stringify(permissions));
            assert.equal(isProjectAdmin(permissions), false);
        });
    });

    it('shows the data version only when it is a positive integer', () => {
        assert.equal(dataVersionLabel(3), 'Data version 3');
        [0, -1, 1.5, '3', null, undefined].forEach((value) => assert.equal(dataVersionLabel(value), null));
    });
});

// ---------------------------------------------------------------------------
// Specimens and capabilities
// ---------------------------------------------------------------------------

describe('presentation: specimens and capabilities', () => {
    it('names capabilities and keeps an unknown capability ID visible', () => {
        const index = capabilityIndex(demoDataset().capabilities);
        assert.equal(capabilityName(index, 'CAP-P5'), 'Destructive testing');
        assert.equal(capabilityName(index, 'CAP-ND'), 'Visual inspection');
        assert.equal(capabilityName(index, 'CAP-X'), 'CAP-X (unknown capability)');
        assert.equal(capabilityIndex(undefined).size, 0);
    });

    it('labels the demo specimens from their stored flags', () => {
        const byId = Object.fromEntries(demoDataset().specimens.map((specimen) => [specimen.specimenId, specimen]));

        assert.deepEqual(specimenStatus(byId['SP-001']), {
            availability: { label: 'Available', tone: 'positive' },
            quarantine: { label: 'Not quarantined', tone: 'none' },
            reserve: { label: 'Not a reserve', tone: 'none' }
        });
        assert.deepEqual(specimenStatus(byId['SP-004']).reserve, { label: 'Protected reserve \u2013 not authorized', tone: 'warning' });

        // What quarantineSpecimen and authorizeReserve store.
        const quarantined = { ...byId['SP-001'], isQuarantined: true, isAvailable: false };
        assert.equal(specimenStatus(quarantined).availability.label, 'Unavailable');
        assert.deepEqual(specimenStatus(quarantined).quarantine, { label: 'Quarantined', tone: 'danger' });
        const authorized = { ...byId['SP-004'], isReserveAuthorized: true };
        assert.deepEqual(specimenStatus(authorized).reserve, { label: 'Protected reserve \u2013 authorized', tone: 'info' });
    });

    it('gives every combination of the four flags exactly one matching label per status', () => {
        const flags = ['isAvailable', 'isQuarantined', 'isProtectedReserve', 'isReserveAuthorized'];
        for (let bits = 0; bits < 16; bits += 1) {
            const specimen = { specimenId: 'SP-X', capabilityIds: [] };
            flags.forEach((flag, position) => {
                specimen[flag] = Boolean(bits & (1 << position));
            });
            const status = specimenStatus(specimen);
            const context = JSON.stringify(specimen);

            assert.equal(status.availability.label, specimen.isAvailable ? 'Available' : 'Unavailable', context);
            assert.equal(status.quarantine.label, specimen.isQuarantined ? 'Quarantined' : 'Not quarantined', context);
            if (!specimen.isProtectedReserve) {
                assert.equal(status.reserve.label, 'Not a reserve', context);
            } else {
                assert.equal(status.reserve.label.endsWith(specimen.isReserveAuthorized ? '\u2013 authorized' : 'not authorized'), true, context);
            }
            Object.values(status).forEach(({ label, tone }) => {
                assert.ok(label.length > 0, context);
                assert.ok(TONES.includes(tone), context);
            });
        }
        // Flags are compared strictly: a string "true" is not true.
        assert.equal(specimenStatus({ isAvailable: 'true', isQuarantined: 'true' }).availability.label, 'Unavailable');
        assert.equal(specimenStatus({ isAvailable: 'true', isQuarantined: 'true' }).quarantine.label, 'Not quarantined');
    });
});

// ---------------------------------------------------------------------------
// Requirements and test groups
// ---------------------------------------------------------------------------

describe('presentation: requirements and test groups', () => {
    it('orders steps by their stored order without reordering the stored array', () => {
        const steps = [{ stepId: 'S3', order: 3 }, { stepId: 'S1', order: 1 }, { stepId: 'S2', order: 2 }];
        assert.deepEqual(orderedSteps(steps).map((step) => step.stepId), ['S1', 'S2', 'S3']);
        assert.deepEqual(steps.map((step) => step.stepId), ['S3', 'S1', 'S2']);
    });

    it('marks the destructive P5 step and names its prerequisite', () => {
        const dataset = demoDataset();
        const index = capabilityIndex(dataset.capabilities);
        const groupB = dataset.groups.find((group) => group.groupId === 'GROUP-B');
        const [b1, p5] = orderedSteps(groupB.steps).map((step) => stepDetails(step, index));

        assert.deepEqual(b1, { stepId: 'B1', order: 1, capability: 'Visual inspection', isDestructive: false, prerequisite: null });
        assert.deepEqual(p5, { stepId: 'P5', order: 2, capability: 'Destructive testing', isDestructive: true, prerequisite: 'Prerequisite: B1' });
    });

    it('lists the requirements of a group and labels their status', () => {
        const { requirements } = demoDataset();
        assert.deepEqual(requirementsForGroup(requirements, 'GROUP-B').map((r) => r.requirementId), ['REQ-2']);
        assert.deepEqual(requirementsForGroup(requirements, 'GROUP-Z'), []);
        assert.deepEqual(requirementStatus('pending'), { label: 'Pending', tone: 'neutral' });
        assert.deepEqual(requirementStatus('completed'), { label: 'Completed', tone: 'positive' });
        assert.deepEqual(requirementStatus('blocked'), { label: 'Blocked', tone: 'warning' });
        assert.deepEqual(requirementStatus('paused'), { label: 'paused', tone: 'neutral' });
    });
});

// ---------------------------------------------------------------------------
// Summary cards
// ---------------------------------------------------------------------------

describe('presentation: summary cards', () => {
    it('summarizes the freshly loaded demo dataset', () => {
        const cards = summaryCards(okDashboard());
        assert.deepEqual(cards.map((card) => card.key),
            ['specimens', 'available', 'quarantined', 'reserves', 'groups', 'pending', 'allocation']);
        assert.deepEqual(cardValues(cards), {
            specimens: '5', available: '5', quarantined: '0', reserves: '1', groups: '4', pending: '4', allocation: 'None'
        });
        const details = Object.fromEntries(cards.map((card) => [card.key, card.detail]));
        assert.equal(details.available, 'of 5 specimens');
        assert.equal(details.reserves, '0 authorized');
        assert.equal(details.pending, 'of 4 requirements');
        assert.equal(details.allocation, 'No allocation saved yet');
        cards.forEach((card) => assert.equal(typeof card.value, 'string'));
    });

    it('reflects quarantine, reserve authorization and a saved plan', () => {
        const dashboard = okDashboard({
            version: 3,
            allocationPlan: { kind: 'validated', basedOnVersion: 2, assignments: [], reserveUsedCount: 1 }
        });
        dashboard.dataset.specimens.forEach((specimen) => {
            if (specimen.specimenId === 'SP-001') {
                Object.assign(specimen, { isQuarantined: true, isAvailable: false });
            }
            if (specimen.specimenId === 'SP-004') {
                specimen.isReserveAuthorized = true;
            }
        });
        const cards = summaryCards(dashboard);
        assert.deepEqual(cardValues(cards), {
            specimens: '5', available: '4', quarantined: '1', reserves: '1', groups: '4', pending: '4', allocation: 'Saved'
        });
        assert.equal(cards.find((card) => card.key === 'reserves').detail, '1 authorized');
        assert.equal(cards.find((card) => card.key === 'allocation').detail, 'Based on version 2');
    });

    it('uses the singular for one item', () => {
        assert.equal(plural(1, 'specimen', 'specimens'), '1 specimen');
        assert.equal(plural(0, 'specimen', 'specimens'), '0 specimens');
        const dashboard = okDashboard();
        dashboard.dataset.specimens = dashboard.dataset.specimens.slice(0, 1);
        dashboard.dataset.requirements = dashboard.dataset.requirements.slice(0, 1);
        const details = Object.fromEntries(summaryCards(dashboard).map((card) => [card.key, card.detail]));
        assert.equal(details.available, 'of 1 specimen');
        assert.equal(details.pending, 'of 1 requirement');
    });
});

// ---------------------------------------------------------------------------
// Action outcomes
// ---------------------------------------------------------------------------

describe('presentation: "Load demo dataset" outcomes', () => {
    it('reports both successes', () => {
        assert.deepEqual(initializeDemoOutcome({ status: 'initialized', version: 1 }),
            { tone: 'success', message: 'Demo dataset loaded (data version 1).' });
        assert.deepEqual(initializeDemoOutcome({ status: 'initialized' }),
            { tone: 'success', message: 'Demo dataset loaded.' });
        const existing = initializeDemoOutcome({ status: 'already-initialized' });
        assert.equal(existing.tone, 'success');
        assert.match(existing.message, /nothing was overwritten/);
    });

    it('says nothing changed only when the resolver refused before any write', () => {
        assert.match(initializeDemoOutcome({ status: 'forbidden' }).message, /Only project administrators/);
        ['forbidden', 'permission-check-failed', 'malformed-state', 'invalid-context', 'invalid-request'].forEach((status) => {
            const outcome = initializeDemoOutcome({ status });
            assert.equal(outcome.tone, 'error', status);
            assert.match(outcome.message, /[Nn]othing was changed/, status);
        });
        [{ status: 'unreachable' }, { status: 'error' }, { status: 'surprise' }, null].forEach((response) => {
            const outcome = initializeDemoOutcome(response);
            assert.equal(outcome.tone, 'error');
            assert.doesNotMatch(outcome.message, /[Nn]othing was changed/, JSON.stringify(response));
        });
        assert.equal(actionFailureMessage('surprise'), actionFailureMessage('error'));
    });
});
