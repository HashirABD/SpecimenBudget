// UNIT TESTS for the Task 2.2 part of static/dashboard/src/presentation.mjs:
// the allocation, quarantine, recovery and reserve flows (dashboard frontend).
//
// WHAT RUNS FOR REAL
//   The pure presentation helpers, fed with answers from the real backend:
//   the dashboard service (src/dashboard/dashboardService.js) with the real
//   Specimen Register, Specimen Recovery, project repository, assignment
//   engine and allocation validator, over the in-memory test store. Every
//   payload and answer is JSON round-tripped, as Forge's invoke() does.
//
// WHAT IS FAKED
//   The Jira permission check: a fake checker answers "admin" or "viewer",
//   as in src/dashboard/dashboardService.test.js. Neither Jira nor the Forge
//   runtime is called.
//
// WHAT IS NOT COVERED HERE
//   The DOM views, dialogs and main.js; the backend rules themselves, which
//   the tests in src/ cover.
//
// Run with: npm test

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

// CommonJS modules: Node hands their module.exports over as the default export.
import dashboardServiceModule from '../../../src/dashboard/dashboardService.js';
import repositoryModule from '../../../src/storage/projectRepository.js';
import storeModule from '../../../src/storage/inMemoryStateStore.js';
import engineModule from '../../../src/domain/assignmentEngine.js';
import validatorModule from '../../../src/domain/allocationValidator.js';
import demoData from '../../../src/domain/demoData.js';

import {
    allocationAnnouncement,
    allocationPreviewModel,
    authorizeDialogModel,
    authorizeOutcome,
    classifyPreview,
    conditionText,
    capabilityIndex,
    conflictMessage,
    dashboardView,
    evidenceSentence,
    failureExplanation,
    infeasibleReason,
    keepsPreviews,
    labelWithName,
    listText,
    plansMatch,
    previewFailureOutcome,
    problemList,
    quarantineDialogModel,
    quarantineOutcome,
    recoveryAnnouncement,
    recoveryModel,
    rejectedMessage,
    saveAllocationOutcome,
    savedPlanModel,
    stalePreviewOutcome,
    validatorResult,
    workingLabel
} from './presentation.mjs';

const { createDashboardService } = dashboardServiceModule;
const { createProjectRepository } = repositoryModule;
const { createInMemoryStateStore } = storeModule;
const { solveAllocation } = engineModule;
const { validateAllocation } = validatorModule;

// ---------------------------------------------------------------------------
// A project on the real backend
// ---------------------------------------------------------------------------

const PROJECT_ID = '10202';
const DASH = '\u2013';

// What the fake permission checkers answer.
const ROLES = Object.freeze({
    admin: Object.freeze({ canBrowse: true, canAdminister: true }),
    viewer: Object.freeze({ canBrowse: true, canAdminister: false })
});

// A trusted resolver context, shaped like the one Forge builds for a project page.
function context() {
    return { accountId: 'acc-1', accountType: 'licensed', extension: { project: { id: PROJECT_ID, key: 'SBDEMO' } } };
}

const jsonCopy = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

/**
 * One Jira project used by an admin and a viewer, over one store. `admin()`
 * and `viewer()` call a dashboard function the way the page's invoke() does.
 */
function demoProject() {
    const store = createInMemoryStateStore();
    const repository = createProjectRepository(store);
    const services = Object.fromEntries(Object.entries(ROLES).map(([role, permissions]) => [role,
        createDashboardService({ repository, permissionChecker: { checkProjectPermissions: async () => permissions } })]));
    const call = async (role, functionKey, payload) =>
        jsonCopy(await services[role][functionKey](context(), jsonCopy(payload)));
    return {
        store,
        repository,
        admin: (functionKey, payload) => call('admin', functionKey, payload),
        viewer: (functionKey, payload) => call('viewer', functionKey, payload)
    };
}

const quarantine = (specimenId, basedOnVersion) => ({ specimenId, basedOnVersion, confirmed: true });
const authorize = (specimenId, basedOnVersion) => ({ specimenId, basedOnVersion, confirmed: true });

// The demo project right after "Load demo dataset" (version 1).
async function freshProject() {
    const project = demoProject();
    await project.admin('initializeDemo');
    return project;
}

// The demo project after SP-001 was quarantined (version 2).
async function quarantinedProject() {
    const project = await freshProject();
    await project.admin('quarantineSpecimen', quarantine('SP-001', 1));
    return project;
}

// The recovery option for SP-004, as recoveryModel() shows it, plus what it came from.
async function recoveryOptionOf(project) {
    const dashboard = await project.admin('getDashboard');
    const recovery = await project.admin('previewRecovery');
    return { dashboard, recovery, option: recoveryModel(recovery, dashboard).options[0] };
}

// A demo dataset copy changed by `mutate`, for running the real engine directly.
function demoDataset(mutate) {
    const { specimens, capabilities, groups, requirements } = demoData;
    const dataset = JSON.parse(JSON.stringify({ specimens, capabilities, groups, requirements }));
    if (mutate) {
        mutate(dataset);
    }
    return dataset;
}

function specimenIn(dataset, specimenId) {
    return dataset.specimens.find((specimen) => specimen.specimenId === specimenId);
}

const rowSummary = (rows) => rows.map((row) => row.groupId + ':' + row.specimenId);

// ---------------------------------------------------------------------------
// Version discipline
// ---------------------------------------------------------------------------

describe('flows: version discipline', () => {
    it('shows a preview only for the loaded version, and reports refusals and unreadable answers as failures', async () => {
        const project = await freshProject();
        const preview = await project.admin('previewAllocation');
        assert.equal(preview.status, 'feasible');

        assert.deepEqual(classifyPreview('previewAllocation', preview, 1), { kind: 'current' });
        assert.deepEqual(classifyPreview('previewAllocation', preview, 2), { kind: 'stale', previewVersion: 1, loadedVersion: 2 });

        const recovery = await project.admin('previewRecovery');
        assert.equal(recovery.status, 'already-feasible');
        assert.deepEqual(classifyPreview('previewRecovery', recovery, 1), { kind: 'current' });

        // Refusals and errors carry no result.
        ['forbidden', 'not-initialized', 'permission-check-failed', 'malformed-state', 'unreachable', 'error'].forEach((status) => {
            assert.deepEqual(classifyPreview('previewAllocation', { status }, 1), { kind: 'failure', status });
        });
        // An answer the views cannot read is an error, never shown.
        [null, {}, { ...preview, plan: null }, { ...preview, basedOnVersion: '1' }, { ...preview, validation: undefined }]
            .forEach((response) => assert.deepEqual(classifyPreview('previewAllocation', response, 1), { kind: 'failure', status: 'error' }));
        assert.deepEqual(classifyPreview('previewRecovery', { status: 'approval-required', basedOnVersion: 1, options: [], diagnostics: {} }, 1),
            { kind: 'failure', status: 'error' });
        // A recovery status is not an allocation result, and the other way round.
        assert.equal(classifyPreview('previewAllocation', recovery, 1).kind, 'failure');
        assert.equal(classifyPreview('previewRecovery', preview, 1).kind, 'failure');
    });

    it('keeps previews across a reload only when both dashboards are loaded at the same version', async () => {
        const project = await freshProject();
        const first = await project.admin('getDashboard');
        // A reload that shows the same version, even for another user, keeps them.
        assert.equal(keepsPreviews(first, await project.viewer('getDashboard')), true);

        await project.admin('quarantineSpecimen', quarantine('SP-002', 1));
        const changed = await project.admin('getDashboard');
        assert.equal(changed.version, 2);
        assert.equal(keepsPreviews(first, changed), false);
        assert.equal(keepsPreviews(null, changed), false);
        assert.equal(keepsPreviews(changed, { status: 'error' }), false);
        assert.equal(keepsPreviews(changed, { status: 'not-initialized', project: changed.project, permissions: {} }), false);
    });

    it('explains a stale preview with both versions and asks for a new one', () => {
        const allocation = stalePreviewOutcome('previewAllocation', 4, 3);
        assert.equal(allocation.tone, 'warning');
        assert.equal(allocation.message, 'This project changed after you loaded it (you saw version 3; the allocation preview ' +
            'used version 4). The result was discarded and the latest data has been loaded. Preview the allocation again.');
        const recovery = stalePreviewOutcome('previewRecovery', 4, 3);
        assert.match(recovery.message, /the recovery check used version 4/);
        assert.match(recovery.message, /Check the recovery options again\.$/);
    });

    it('shows the error view for a saved plan whose assignments cannot be read', async () => {
        const project = await freshProject();
        const dashboard = await project.admin('getDashboard');
        const savedPlan = (assignments) => ({ ...dashboard, allocationPlan: { kind: 'validated', basedOnVersion: 1, assignments, reserveUsedCount: 0 } });
        assert.equal(dashboardView(savedPlan('GROUP-A')), 'error');
        assert.equal(dashboardView(savedPlan([null])), 'error');
        assert.equal(dashboardView(savedPlan([])), 'ok');
    });
});

// ---------------------------------------------------------------------------
// Saved allocation and allocation preview
// ---------------------------------------------------------------------------

describe('flows: saved allocation and allocation preview', () => {
    it('explains that no allocation is saved and that any specimen change clears it', async () => {
        const project = await freshProject();
        const saved = savedPlanModel(await project.admin('getDashboard'));
        assert.equal(saved.isSaved, false);
        assert.match(saved.paragraphs.join(' '), /No allocation is saved for this project\./);
        assert.match(saved.paragraphs.join(' '), /Any change to a specimen, such as a quarantine or a reserve authorization, clears the saved allocation\./);
    });

    it('shows a feasible preview with names, reserve use and the validator result, and offers saving', async () => {
        const project = await freshProject();
        const dashboard = await project.admin('getDashboard');
        const model = allocationPreviewModel(await project.admin('previewAllocation'), dashboard);

        assert.equal(model.status, 'feasible');
        assert.equal(model.basedOn, 'Based on data version 1');
        assert.deepEqual(rowSummary(model.rows), ['GROUP-A:SP-002', 'GROUP-B:SP-001', 'GROUP-C:SP-003', 'GROUP-D:SP-005']);
        assert.deepEqual(model.rows[1], {
            groupId: 'GROUP-B', groupName: 'Group B (P5)', specimenId: 'SP-001', specimenName: 'Specimen 001',
            revision: '1', isProtectedReserve: false
        });
        assert.equal(model.reserveUsed, 'Protected reserves used: 0');
        assert.deepEqual(model.validator, { passed: true, badge: { label: 'Passed', tone: 'positive' }, detail: 'no errors' });
        assert.equal(model.canSave, true);
        assert.equal(model.matchesSavedPlan, false);
        assert.equal(allocationAnnouncement(model), 'Allocation preview ready: a complete allocation is possible.');
    });

    it('shows the saved plan after a real save, and says when a later preview matches it', async () => {
        const project = await freshProject();
        const preview = await project.admin('previewAllocation');
        assert.equal((await project.admin('saveAllocation', { basedOnVersion: preview.basedOnVersion })).status, 'saved');

        const dashboard = await project.admin('getDashboard');
        const saved = savedPlanModel(dashboard);
        assert.equal(saved.isSaved, true);
        assert.equal(saved.basedOn, 'Based on data version 1');
        assert.deepEqual(rowSummary(saved.rows), ['GROUP-A:SP-002', 'GROUP-B:SP-001', 'GROUP-C:SP-003', 'GROUP-D:SP-005']);
        assert.equal(saved.reserveUsed, 'Protected reserves used: 0');

        const again = allocationPreviewModel(await project.admin('previewAllocation'), dashboard);
        assert.equal(again.basedOn, 'Based on data version 2');
        assert.equal(again.matchesSavedPlan, true);
        assert.equal(allocationAnnouncement(again), 'Allocation preview ready: a complete allocation is possible, and it matches the saved allocation.');

        // Any difference in a specimen, a revision or the reserve count is not a match.
        const plan = (await project.admin('previewAllocation')).plan;
        const swapped = { ...plan, assignments: plan.assignments.map((a) => (a.groupId === 'GROUP-C' ? { ...a, specimenId: 'SP-004' } : a)) };
        assert.equal(plansMatch(swapped, dashboard.allocationPlan), false);
        assert.equal(plansMatch({ ...plan, reserveUsedCount: 1 }, dashboard.allocationPlan), false);
        assert.equal(plansMatch({ ...plan, assignments: plan.assignments.slice(1) }, dashboard.allocationPlan), false);
        assert.equal(plansMatch({ ...plan, assignments: [...plan.assignments].reverse() }, dashboard.allocationPlan), true);
        assert.equal(plansMatch(plan, { kind: 'none' }), false);
    });

    it('reports the validator error codes and offers no save for a plan that failed', async () => {
        const project = await freshProject();
        const dashboard = await project.admin('getDashboard');
        // Real validator errors for a plan that leaves GROUP-D out and claims a reserve.
        const { plan } = await project.admin('previewAllocation');
        const broken = { status: 'feasible', assignments: plan.assignments.slice(0, 3), reserveUsedCount: 1 };
        const validation = jsonCopy(validateAllocation(dashboard.dataset, broken));
        assert.equal(validation.valid, false);

        const verdict = validatorResult(validation);
        assert.equal(verdict.passed, false);
        assert.deepEqual(verdict.badge, { label: 'Failed', tone: 'danger' });
        assert.equal(verdict.detail, 'error codes: missingGroupAssignment, reserveCountMismatch');
        assert.equal(allocationPreviewModel({ status: 'feasible', basedOnVersion: 1, plan, validation }, dashboard).canSave, false);

        const failed = allocationPreviewModel({ status: 'validation-failed', basedOnVersion: 1, errors: validation.errors }, dashboard);
        assert.match(failed.headline, /independent validator rejected the allocation/);
        assert.deepEqual(failed.problems.items.map((item) => item.code), ['missingGroupAssignment', 'reserveCountMismatch']);
        assert.match(failed.problems.items[0].text, /GROUP-D/);
        assert.equal(failed.canSave, undefined);
    });

    it('lists the engine\'s invalid-input messages, capped and shortened', async () => {
        const project = await freshProject();
        const dashboard = await project.admin('getDashboard');
        // The engine reports invalid input as plain strings, without codes.
        const result = solveAllocation(demoDataset((dataset) => {
            dataset.groups = [];
        }));
        assert.equal(result.status, 'invalid-input');
        const model = allocationPreviewModel({ status: 'invalid-input', basedOnVersion: 1, errors: jsonCopy(result.errors) }, dashboard);
        assert.match(model.headline, /cannot work with the stored data/);
        assert.deepEqual(model.problems, {
            items: [{ code: null, text: 'dataset is empty: groups must contain at least one test group' }],
            moreCount: 0
        });

        const many = problemList(Array.from({ length: 12 }, (_, index) => 'problem ' + index));
        assert.equal(many.items.length, 10);
        assert.equal(many.moreCount, 2);
        const long = problemList(['x'.repeat(500)]).items[0].text;
        assert.equal(long.length, 300);
        assert.ok(long.endsWith('\u2026'));
        assert.deepEqual(problemList(undefined), { items: [], moreCount: 0 });
        assert.deepEqual(problemList([42]).items, [{ code: null, text: 'A problem the dashboard cannot describe.' }]);
    });
});

// ---------------------------------------------------------------------------
// Recovery
// ---------------------------------------------------------------------------

describe('flows: recovery after SP-001 is quarantined', () => {
    it('gives the infeasible preview a one-line reason that names GROUP-B', async () => {
        const project = await quarantinedProject();
        const dashboard = await project.admin('getDashboard');
        const preview = await project.admin('previewAllocation');
        assert.equal(preview.status, 'infeasible');
        assert.deepEqual(classifyPreview('previewAllocation', preview, dashboard.version), { kind: 'current' });

        const model = allocationPreviewModel(preview, dashboard);
        assert.equal(model.headline, 'No complete allocation is possible: no specimen can currently run GROUP-B ' + DASH + ' Group B (P5).');
        assert.equal(allocationAnnouncement(model), model.headline);
    });

    it('explains each specimen\'s failed conditions for GROUP-B in plain language', async () => {
        const { recovery, option, dashboard } = await recoveryOptionOf(await quarantinedProject());
        assert.equal(recovery.status, 'approval-required');
        assert.ok(option);

        const { explanation } = recoveryModel(recovery, dashboard);
        assert.equal(explanation.mode, 'no-eligible-specimen');
        assert.equal(explanation.headline, 'No specimen can currently run GROUP-B ' + DASH + ' Group B (P5).');
        assert.deepEqual(explanation.groups.map((group) => group.label), ['GROUP-B ' + DASH + ' Group B (P5)']);
        assert.deepEqual(Object.fromEntries(explanation.groups[0].specimens.map((s) => [s.label, s.conditions])), {
            ['SP-001 ' + DASH + ' Specimen 001']: ['Not available', 'Quarantined'],
            ['SP-002 ' + DASH + ' Specimen 002']: ['Missing capability: Destructive testing'],
            ['SP-003 ' + DASH + ' Specimen 003']: ['Missing capability: Destructive testing'],
            ['SP-004 ' + DASH + ' Specimen 004 (Protected Reserve)']: ['Protected reserve that has not been authorized'],
            ['SP-005 ' + DASH + ' Specimen 005']: ['Missing capability: Destructive testing']
        });
    });

    it('offers SP-004 for GROUP-B with steps B1 then P5, the evidence sentence and no automatic authorization', async () => {
        const { recovery, option, dashboard } = await recoveryOptionOf(await quarantinedProject());
        const model = recoveryModel(recovery, dashboard);
        assert.equal(model.basedOn, 'Based on data version 2');
        assert.equal(model.options.length, 1);
        assert.equal(option.specimenId, 'SP-004');
        assert.equal(option.specimenLabel, 'SP-004 ' + DASH + ' Specimen 004 (Protected Reserve)');
        assert.equal(option.groupLabel, 'GROUP-B ' + DASH + ' Group B (P5)');
        assert.deepEqual(option.steps, [
            { stepId: 'B1', order: 1, capability: 'Visual inspection', isDestructive: false, prerequisite: null },
            { stepId: 'P5', order: 2, capability: 'Destructive testing', isDestructive: true, prerequisite: 'Prerequisite: B1' }
        ]);
        assert.equal(option.evidenceNote, 'Evidence from other specimens is not transferred: SP-004 must run these steps from scratch.');
        assert.equal(option.authorizeLabel, 'Authorize SP-004\u2026');
        assert.match(model.note, /^Nothing is authorized automatically/);
        assert.doesNotMatch(model.note, /Only a project administrator/);
        assert.match(recoveryModel(recovery, { ...dashboard, permissions: { canAdminister: false } }).note,
            /Only a project administrator can authorize a reserve\.$/);
        assert.equal(recoveryAnnouncement(model), 'Recovery options ready: 1 protected reserve would restore a complete allocation.');
    });

    it('lists the required steps exactly in the order the service gives, and keeps unknown steps visible', async () => {
        const { recovery, dashboard } = await recoveryOptionOf(await quarantinedProject());
        const reordered = { ...recovery, options: [{ ...recovery.options[0], requiredStepIds: ['P5', 'Z9', 'B1'] }] };
        const steps = recoveryModel(reordered, dashboard).options[0].steps;
        assert.deepEqual(steps.map((step) => step.stepId), ['P5', 'Z9', 'B1']);
        assert.equal(steps[1].capability, 'Step details are not in the loaded data');
        assert.equal(evidenceSentence('SP-777'), 'Evidence from other specimens is not transferred: SP-777 must run these steps from scratch.');
    });

    it('explains a global conflict with the competing groups and the specimens they share', () => {
        // With SP-005 unavailable, GROUP-A and GROUP-D both need SP-002.
        const dataset = demoDataset((data) => {
            specimenIn(data, 'SP-005').isAvailable = false;
        });
        const result = jsonCopy(solveAllocation(dataset));
        assert.equal(result.status, 'infeasible');
        assert.equal(result.diagnostics.failureMode, 'global-conflict');

        const explanation = failureExplanation(result.diagnostics, dataset);
        assert.equal(explanation.mode, 'global-conflict');
        assert.equal(explanation.headline, '2 test groups can only use 1 specimen between them, so they cannot all be served at once.');
        assert.deepEqual(explanation.conflict, {
            groups: [
                { label: 'GROUP-A ' + DASH + ' Group A', canUse: 'Can use SP-002' },
                { label: 'GROUP-D ' + DASH + ' Group D', canUse: 'Can use SP-002' }
            ],
            shared: 'Specimens they compete for: SP-002 ' + DASH + ' Specimen 002'
        });
        assert.equal(infeasibleReason(result.diagnostics, dataset),
            'No complete allocation is possible: 2 test groups can only use 1 specimen between them.');
        assert.equal(failureExplanation({ failureMode: null }, dataset).mode, 'unknown');
    });

    it('describes every failed condition, including a real revision mismatch and unknown codes', () => {
        const dataset = demoDataset((data) => {
            specimenIn(data, 'SP-003').revision = 2;
        });
        const capabilities = capabilityIndex(dataset.capabilities);
        const reasons = solveAllocation(dataset).diagnostics.ineligibilityReasons;
        const mismatch = reasons.find((reason) => reason.groupId === 'GROUP-C' && reason.specimenId === 'SP-003');
        assert.deepEqual(mismatch.failedConditions.map((condition) => conditionText(condition, capabilities)),
            ['Revision 2, but the group needs revision 1']);

        assert.equal(conditionText({ code: 'unavailable' }, capabilities), 'Not available');
        assert.equal(conditionText({ code: 'quarantined' }, capabilities), 'Quarantined');
        assert.equal(conditionText({ code: 'missingCapabilities', missingCapabilityIds: ['CAP-ND', 'CAP-ND2'] }, capabilities),
            'Missing capabilities: Visual inspection, Electrical testing');
        assert.equal(conditionText({ code: 'missingCapabilities', missingCapabilityIds: ['CAP-X'] }, capabilities),
            'Missing capability: CAP-X (unknown capability)');
        assert.equal(conditionText({ code: 'unauthorizedProtectedReserve' }, capabilities), 'Protected reserve that has not been authorized');
        assert.equal(conditionText({ code: 'revisionMismatch' }, capabilities), 'Wrong revision for this group');
        assert.equal(conditionText({ code: 'somethingNew' }, capabilities), 'Another condition failed (somethingNew)');
        assert.equal(conditionText(null, capabilities), 'A condition the dashboard cannot describe failed');
    });

    it('explains the already-feasible, no-single-reserve-solution and invalid answers', async () => {
        const fresh = await freshProject();
        const freshModel = recoveryModel(await fresh.admin('previewRecovery'), await fresh.admin('getDashboard'));
        assert.equal(freshModel.status, 'already-feasible');
        assert.deepEqual(freshModel.paragraphs, [
            'A complete allocation is already possible without releasing a protected reserve.',
            'Preview the allocation and save it.'
        ]);
        assert.equal(recoveryAnnouncement(freshModel), 'Recovery options ready: no reserve is needed.');

        // With SP-004 quarantined as well, no reserve is left to release.
        const project = await quarantinedProject();
        await project.admin('quarantineSpecimen', quarantine('SP-004', 2));
        const recovery = await project.admin('previewRecovery');
        assert.equal(recovery.status, 'no-single-reserve-solution');
        const model = recoveryModel(recovery, await project.admin('getDashboard'));
        assert.match(model.paragraphs[0], /^No single protected reserve restores a complete allocation\./);
        assert.equal(model.explanation.mode, 'no-eligible-specimen');
        assert.deepEqual(model.options, []);
        assert.equal(recoveryAnnouncement(model), 'Recovery options ready: no single protected reserve restores a complete allocation.');

        const invalid = recoveryModel({ status: 'invalid-input', basedOnVersion: 2, errors: ['dataset is empty'] }, await project.admin('getDashboard'));
        assert.deepEqual(invalid.problems.items, [{ code: null, text: 'dataset is empty' }]);
        assert.equal(recoveryAnnouncement(invalid), 'Recovery options could not be worked out.');
    });
});

// ---------------------------------------------------------------------------
// Confirmation dialogs
// ---------------------------------------------------------------------------

describe('flows: confirmation dialogs', () => {
    it('names the specimen in the quarantine dialog and explains what the quarantine changes', async () => {
        const project = await freshProject();
        await project.admin('saveAllocation', { basedOnVersion: 1 });
        const dashboard = await project.admin('getDashboard');
        const sp001 = specimenIn(dashboard.dataset, 'SP-001');

        const model = quarantineDialogModel(sp001, dashboard);
        assert.equal(model.title, 'Quarantine SP-001 ' + DASH + ' Specimen 001?');
        assert.match(model.paragraphs[0], /^SP-001 will be marked as quarantined and unavailable/);
        assert.equal(model.paragraphs[1], 'The saved allocation (based on data version 1) will be cleared. ' +
            'Afterwards, preview and save a new allocation.');
        assert.match(model.paragraphs[2], /^No test evidence moves from SP-001 to another specimen\./);
        assert.equal(model.confirmLabel, 'Quarantine SP-001');
        assert.equal(model.workingLabel, 'Quarantining SP-001\u2026');

        const withoutPlan = quarantineDialogModel(sp001, { ...dashboard, allocationPlan: { kind: 'none' } });
        assert.match(withoutPlan.paragraphs[1], /^This project has no saved allocation now\./);
    });

    it('names the reserve, the group and the ordered steps in the authorization dialog', async () => {
        const { option, dashboard } = await recoveryOptionOf(await quarantinedProject());
        const model = authorizeDialogModel(option, dashboard);
        assert.equal(model.title, 'Authorize protected reserve SP-004 ' + DASH + ' Specimen 004 (Protected Reserve)?');
        assert.equal(model.paragraphs[0], 'Authorizing makes SP-004 usable in allocations. The recovery preview uses it for ' +
            'GROUP-B ' + DASH + ' Group B (P5).');
        assert.equal(model.paragraphs[1], 'Authorizing saves no allocation. Afterwards, preview and save a new allocation.');
        assert.equal(model.paragraphs[2], 'SP-004 must run these steps of GROUP-B, in this order:');
        assert.deepEqual(model.steps.map((step) => step.stepId), ['B1', 'P5']);
        assert.equal(model.closing, option.evidenceNote);
        assert.equal(model.confirmLabel, 'Authorize SP-004');
        assert.equal(model.workingLabel, 'Authorizing SP-004\u2026');
    });
});

// ---------------------------------------------------------------------------
// Change outcomes
// ---------------------------------------------------------------------------

describe('flows: change outcomes', () => {
    it('confirms a save, a quarantine and an authorization with the new version, and lists the steps to repeat', async () => {
        const project = await freshProject();
        const saved = await project.admin('saveAllocation', { basedOnVersion: 1 });
        assert.deepEqual(saveAllocationOutcome(saved), { tone: 'success', message: 'Allocation saved. The project data is now version 2.' });

        const quarantined = await project.admin('quarantineSpecimen', quarantine('SP-001', 2));
        assert.deepEqual(quarantineOutcome(quarantined, 'SP-001'), {
            tone: 'success',
            message: 'SP-001 is now quarantined and unavailable. The project data is now version 3. ' +
                'Any saved allocation was cleared: preview and save a new allocation.'
        });

        const { option, recovery } = await recoveryOptionOf(project);
        const authorized = await project.admin('authorizeReserve', authorize(option.specimenId, recovery.basedOnVersion));
        assert.deepEqual(authorizeOutcome(authorized, option), {
            tone: 'success',
            message: 'SP-004 is now authorized. The project data is now version 4. For GROUP-B ' + DASH + ' Group B (P5), SP-004 must ' +
                'run these steps from scratch, in order: B1 (Visual inspection), P5 (Destructive testing, destructive). ' +
                'No allocation was saved: preview and save a new allocation.'
        });
    });

    it('shows an info banner when the specimen was already quarantined or the reserve already authorized', async () => {
        const project = await quarantinedProject();
        const { option, recovery } = await recoveryOptionOf(project);
        await project.admin('authorizeReserve', authorize('SP-004', recovery.basedOnVersion));

        const again = await project.admin('quarantineSpecimen', quarantine('SP-001', 3));
        assert.equal(again.status, 'already-quarantined');
        assert.deepEqual(quarantineOutcome(again, 'SP-001'),
            { tone: 'info', message: 'SP-001 was already quarantined, so nothing was changed. The latest data has been loaded.' });

        const authorizedAgain = await project.admin('authorizeReserve', authorize('SP-004', 3));
        assert.equal(authorizedAgain.status, 'already-authorized');
        assert.deepEqual(authorizeOutcome(authorizedAgain, option),
            { tone: 'info', message: 'SP-004 was already authorized, so nothing was changed. The latest data has been loaded.' });
    });

    it('explains a conflict with both versions, or only the version the user saw', async () => {
        const project = await quarantinedProject();
        const stale = await project.admin('quarantineSpecimen', quarantine('SP-002', 1));
        assert.deepEqual(stale, { status: 'conflict', expectedVersion: 1, currentVersion: 2 });
        assert.deepEqual(quarantineOutcome(stale, 'SP-002'), {
            tone: 'warning',
            message: 'This project changed after you loaded it (you saw version 1; it is now 2). Nothing was changed. ' +
                'The latest data has been loaded; review it and try again.'
        });

        // A concurrent writer between the read and the conditional write: the
        // storage write fails, and the answer has no currentVersion.
        project.store.onBeforeSetIfVersion(async () => {
            const current = await project.repository.getState(PROJECT_ID);
            await project.repository.replaceState(PROJECT_ID, current.version, {
                dataset: current.dataset,
                allocationPlan: current.allocationPlan
            });
        });
        const raced = await project.admin('quarantineSpecimen', quarantine('SP-002', 2));
        assert.deepEqual(raced, { status: 'conflict', expectedVersion: 2 });
        assert.equal(conflictMessage(raced), 'This project changed after you loaded it (you saw version 2). Nothing was changed. ' +
            'The latest data has been loaded; review it and try again.');
        assert.equal(conflictMessage({ status: 'conflict' }), 'This project changed after you loaded it. Nothing was changed. ' +
            'The latest data has been loaded; review it and try again.');

        const savedStale = await project.admin('saveAllocation', { basedOnVersion: 1 });
        assert.equal(savedStale.status, 'conflict');
        assert.equal(saveAllocationOutcome(savedStale).tone, 'warning');
    });

    it('gives each rejection code its own message, and a safe fallback for unknown codes', async () => {
        const project = await freshProject();
        const message = (response, specimenId) => quarantineOutcome(response, specimenId).message;

        const notReserve = await project.admin('authorizeReserve', authorize('SP-001', 1));
        assert.equal(authorizeOutcome(notReserve, { specimenId: 'SP-001' }).message,
            'That specimen is not a protected reserve, so it cannot be authorized. Nothing was changed.');
        assert.equal(message(await project.admin('quarantineSpecimen', quarantine('SP-999', 1)), 'SP-999'),
            'That specimen is not in this project, so nothing was changed.');
        assert.equal(message(await project.admin('quarantineSpecimen', { specimenId: 'SP-001', basedOnVersion: 1 }), 'SP-001'),
            'The change was not confirmed, so nothing was changed.');
        assert.equal(message(await project.admin('quarantineSpecimen', quarantine('SP-001', 0)), 'SP-001'),
            'The request was incomplete, so nothing was changed. Reload the page and try again.');

        await project.admin('quarantineSpecimen', quarantine('SP-004', 1));
        const unavailable = await project.admin('authorizeReserve', authorize('SP-004', 2));
        assert.equal(authorizeOutcome(unavailable, { specimenId: 'SP-004' }).message,
            'That reserve is unavailable or quarantined, so it cannot be authorized. Nothing was changed.');

        // The Specimen Register's own codes on save.
        assert.equal(rejectedMessage('saveAllocation', [{ code: 'invalidProposal' }]), 'The allocation request was not accepted, so nothing was saved.');
        assert.equal(rejectedMessage('saveAllocation', [{ code: 'missingGroupAssignment' }, { code: 'reserveCountMismatch' }]),
            'The independent validator rejected the allocation (missingGroupAssignment, reserveCountMismatch), so nothing was saved. ' +
            'Preview the allocation again.');
        // Unknown codes are named, never hidden; no codes at all still give a message.
        assert.equal(message({ status: 'rejected', errors: [{ code: 'brandNew' }] }, 'SP-001'),
            'SpecimenBudget refused the change (brandNew), so nothing was changed.');
        assert.equal(message({ status: 'rejected' }, 'SP-001'), 'SpecimenBudget refused the change, so nothing was changed.');
    });

    it('says the permissions may have changed on a refused change, and that an unreachable outcome is unknown', async () => {
        const project = await freshProject();
        const refused = await project.viewer('quarantineSpecimen', quarantine('SP-001', 1));
        assert.deepEqual(refused, { status: 'forbidden' });
        const forbidden = quarantineOutcome(refused, 'SP-001');
        assert.equal(forbidden.tone, 'error');
        assert.equal(forbidden.message, 'Your Jira permissions may have changed: only project administrators can make this change. ' +
            'Nothing was changed, and the dashboard was reloaded.');
        assert.equal(saveAllocationOutcome(await project.viewer('saveAllocation', { basedOnVersion: 1 })).message, forbidden.message);

        ['unreachable', 'error', 'something-new'].forEach((status) => {
            const outcome = saveAllocationOutcome({ status });
            assert.equal(outcome.tone, 'error');
            assert.match(outcome.message, /^The outcome is unknown/, status);
            assert.doesNotMatch(outcome.message, /[Nn]othing was changed/, status);
        });
        ['permission-check-failed', 'malformed-state', 'invalid-context', 'invalid-request', 'not-initialized'].forEach((status) => {
            assert.match(authorizeOutcome({ status }, { specimenId: 'SP-004' }).message, /[Nn]othing was changed/, status);
        });
    });

    it('gives every possible answer of every change a banner with a known tone and real text', () => {
        const statuses = ['saved', 'quarantined', 'authorized', 'already-quarantined', 'already-authorized', 'conflict', 'rejected',
            'forbidden', 'not-initialized', 'permission-check-failed', 'malformed-state', 'invalid-context', 'invalid-request',
            'infeasible', 'validation-failed', 'invalid-input', 'unreachable', 'error', 'surprise'];
        const option = { specimenId: 'SP-004', groupLabel: 'GROUP-B', steps: [] };
        const outcomes = [
            (response) => saveAllocationOutcome(response),
            (response) => quarantineOutcome(response, 'SP-001'),
            (response) => authorizeOutcome(response, option)
        ];
        // The tones banners.js knows how to show.
        const bannerTones = ['success', 'info', 'warning', 'error'];
        statuses.forEach((status) => outcomes.forEach((outcomeOf) => {
            const { tone, message } = outcomeOf({ status, version: 7, errors: [] });
            assert.ok(bannerTones.includes(tone), status + ' tone ' + tone);
            assert.ok(typeof message === 'string' && message.length > 20, status);
            assert.doesNotMatch(message, /undefined|null|\[object|: \./, status);
        }));
    });
});

// ---------------------------------------------------------------------------
// Preview failures, labels and small helpers
// ---------------------------------------------------------------------------

describe('flows: preview failures, busy labels and helpers', () => {
    it('reloads after a preview refusal that may have changed the page, and only asks for a retry otherwise', () => {
        ['forbidden', 'not-initialized', 'malformed-state', 'invalid-context'].forEach((status) => {
            const outcome = previewFailureOutcome('previewAllocation', status);
            assert.equal(outcome.reload, true, status);
            assert.match(outcome.message, /^The allocation preview could not be shown\. .* The dashboard was reloaded\.$/, status);
        });
        ['permission-check-failed', 'invalid-request', 'unreachable', 'error', 'surprise'].forEach((status) => {
            const outcome = previewFailureOutcome('previewRecovery', status);
            assert.equal(outcome.reload, false, status);
            assert.equal(outcome.tone, 'error', status);
            assert.match(outcome.message, /^The recovery options could not be shown\. /, status);
        });
        assert.equal(previewFailureOutcome('previewAllocation', 'surprise').message, previewFailureOutcome('previewAllocation', 'error').message);
    });

    it('labels the preview and save buttons while their request runs', () => {
        assert.equal(workingLabel('previewAllocation'), 'Previewing allocation\u2026');
        assert.equal(workingLabel('previewRecovery'), 'Checking recovery options\u2026');
        assert.equal(workingLabel('saveAllocation'), 'Saving allocation\u2026');
        assert.equal(workingLabel('something'), 'Working\u2026');
    });

    it('joins lists and labels IDs with their names', () => {
        assert.equal(listText([]), '');
        assert.equal(listText(['A']), 'A');
        assert.equal(listText(['A', 'B'], 'or'), 'A or B');
        assert.equal(listText(['A', 'B', 'C']), 'A, B and C');
        assert.equal(labelWithName('SP-001', 'Specimen 001'), 'SP-001 ' + DASH + ' Specimen 001');
        assert.equal(labelWithName('SP-001', 'SP-001'), 'SP-001');
        assert.equal(labelWithName('SP-001', '  '), 'SP-001');
        assert.equal(labelWithName('SP-001', undefined), 'SP-001');
    });
});
