'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createProjectRepository, NO_PLAN } = require('../storage/projectRepository');
const { createInMemoryStateStore } = require('../storage/inMemoryStateStore');
const { createSpecimenRegister } = require('./specimenRegister');
const { createSpecimenRecovery } = require('./specimenRecovery');

const PROJECT = '10202';
const OTHER = '10203';
const allow = async () => true;
const quarantine = (basedOnVersion, specimenId = 'SP-001') => ({ specimenId, basedOnVersion });
const approval = (basedOnVersion, specimenId = 'SP-004') => ({ specimenId, basedOnVersion, confirmed: true });
const find = (state, id) => state.dataset.specimens.find(s => s.specimenId === id);

async function setup() {
    const repository = createProjectRepository(createInMemoryStateStore());
    const register = createSpecimenRegister(repository);
    const recovery = createSpecimenRecovery(repository, allow);
    await register.initializeDemoProject(PROJECT);
    return { repository, register, recovery, read: () => repository.getState(PROJECT) };
}

test('recovery clears a saved plan, previews the full sequence, and requires a fresh validated allocation', async () => {
    const { recovery, register, read } = await setup();
    const initial = await register.generateAllocation(PROJECT);
    assert.equal(initial.plan.assignments.find(a => a.groupId === 'GROUP-B').specimenId, 'SP-001');
    assert.equal((await register.saveAllocation(PROJECT, initial)).version, 2);
    const oldProposal = await register.generateAllocation(PROJECT);
    const before = await read();
    assert.equal(before.allocationPlan.kind, 'validated');

    const result = await recovery.quarantineSpecimen(PROJECT, quarantine(2));
    assert.deepEqual(result, { status: 'quarantined', specimenId: 'SP-001', version: 3 });
    const blocked = await read();
    assert.deepEqual(blocked.allocationPlan, NO_PLAN);
    assert.deepEqual(find(blocked, 'SP-001'), { ...find(before, 'SP-001'), isQuarantined: true, isAvailable: false });
    assert.deepEqual(find(blocked, 'SP-004'), find(before, 'SP-004'));
    assert.equal((await register.generateAllocation(PROJECT)).status, 'infeasible');
    assert.equal((await register.saveAllocation(PROJECT, oldProposal)).status, 'conflict');
    assert.equal((await register.saveAllocation(PROJECT, { ...oldProposal, basedOnVersion: 3 })).status, 'rejected');

    const preview = await recovery.previewRecovery(PROJECT);
    assert.equal(preview.status, 'approval-required');
    assert.equal(preview.basedOnVersion, 3);
    assert.deepEqual(preview.options, [
        { specimenId: 'SP-004', groupId: 'GROUP-B', requiredStepIds: ['B1', 'P5'] }
    ]);
    assert.equal(preview.plan, undefined);
    assert.deepEqual(await read(), blocked);
    assert.equal((await register.generateAllocation(PROJECT)).status, 'infeasible');

    const approved = await recovery.authorizeReserve(PROJECT, approval(preview.basedOnVersion));
    assert.deepEqual(approved, { status: 'authorized', specimenId: 'SP-004', version: 4 });
    const next = await read();
    assert.deepEqual(next.allocationPlan, NO_PLAN);
    assert.deepEqual(find(next, 'SP-004'), { ...find(blocked, 'SP-004'), isReserveAuthorized: true });
    assert.deepEqual(find(next, 'SP-001'), find(blocked, 'SP-001'));
    assert.deepEqual(next.dataset.requirements, before.dataset.requirements);

    const proposal = await register.generateAllocation(PROJECT);
    assert.equal(proposal.basedOnVersion, 4);
    assert.equal(proposal.validation.valid, true);
    assert.equal(proposal.plan.reserveUsedCount, 1);
    assert.deepEqual(proposal.plan.assignments.find(a => a.groupId === 'GROUP-B'), {
        groupId: 'GROUP-B', specimenId: 'SP-004', specimenRevision: 1
    });
    assert.deepEqual(await register.saveAllocation(PROJECT, proposal), { status: 'saved', version: 5 });
    assert.deepEqual((await read()).allocationPlan.assignments, proposal.plan.assignments);
});

test('an already feasible project needs no reserve and preview changes nothing', async () => {
    const { recovery, read } = await setup();
    const before = await read();
    assert.deepEqual(await recovery.previewRecovery(PROJECT), { status: 'already-feasible', basedOnVersion: 1, options: [] });
    assert.deepEqual(await read(), before);
});

test('no reserve is promised if no single release can restore the plan', async () => {
    const { recovery, read } = await setup();
    await recovery.quarantineSpecimen(PROJECT, quarantine(1));
    await recovery.quarantineSpecimen(PROJECT, quarantine(2, 'SP-002'));
    const before = await read();
    const preview = await recovery.previewRecovery(PROJECT);
    assert.equal(preview.status, 'no-single-reserve-solution');
    assert.deepEqual(preview.options, []);
    assert.deepEqual(await read(), before);
});

test('missing or non-boolean permission denies access before reading any project data', async () => {
    for (const permission of [undefined, () => false, async () => 'true', () => ({ allowed: true })]) {
        const service = createSpecimenRecovery({}, permission);
        assert.equal((await service.previewRecovery(PROJECT)).status, 'forbidden');
        assert.equal((await service.quarantineSpecimen(PROJECT, quarantine(1))).status, 'forbidden');
        assert.equal((await service.authorizeReserve(PROJECT, approval(1))).status, 'forbidden');
    }
});

test('permission is checked for the exact operation, specimen and trusted project', async () => {
    const { repository, read } = await setup();
    const requests = [];
    const service = createSpecimenRecovery(repository, async request => {
        requests.push(request);
        return request.action === 'previewRecovery';
    });
    await service.previewRecovery(PROJECT);
    const result = await service.authorizeReserve(PROJECT, { ...approval(1), projectId: OTHER, canManage: true });
    assert.equal(result.status, 'forbidden');
    assert.deepEqual(requests, [
        { projectId: PROJECT, action: 'previewRecovery' },
        { projectId: PROJECT, action: 'authorizeReserve', specimenId: 'SP-004' }
    ]);
    assert.equal((await read()).version, 1);
});

test('approval requires an explicit boolean confirmation and an eligible reserve', async () => {
    const { recovery, read } = await setup();
    const before = await read();
    for (const confirmed of [false, 'true', 1, undefined, null]) {
        const result = await recovery.authorizeReserve(PROJECT, { ...approval(1), confirmed });
        assert.equal(result.errors[0].code, 'confirmationRequired');
    }
    const ordinary = await recovery.authorizeReserve(PROJECT, approval(1, 'SP-001'));
    assert.equal(ordinary.errors[0].code, 'notReserve');
    assert.deepEqual(await read(), before);
});

test('quarantine of an approved reserve revokes approval and prevents reauthorization', async () => {
    const { recovery, read } = await setup();
    await recovery.authorizeReserve(PROJECT, approval(1));
    await recovery.quarantineSpecimen(PROJECT, quarantine(2, 'SP-004'));
    const frozen = await read();
    const reserve = find(frozen, 'SP-004');
    assert.equal(reserve.isProtectedReserve, true);
    assert.equal(reserve.isReserveAuthorized, false);
    assert.equal(reserve.isQuarantined, true);
    assert.equal(reserve.isAvailable, false);
    assert.equal((await recovery.authorizeReserve(PROJECT, approval(3))).errors[0].code, 'reserveUnavailable');
    assert.deepEqual(await read(), frozen);
});

test('a physically unavailable reserve cannot be authorized', async () => {
    const { recovery, repository, read } = await setup();
    const dataset = structuredClone((await read()).dataset);
    dataset.specimens.find(s => s.specimenId === 'SP-004').isAvailable = false;
    await repository.replaceState(PROJECT, 1, { dataset, allocationPlan: NO_PLAN });
    const result = await recovery.authorizeReserve(PROJECT, approval(2));
    assert.equal(result.errors[0].code, 'reserveUnavailable');
    assert.equal((await read()).version, 2);
});

test('a real approval clears a saved plan and repeated commands preserve the new plan and version', async () => {
    const { recovery, register, read } = await setup();
    await register.saveAllocation(PROJECT, await register.generateAllocation(PROJECT));
    await recovery.authorizeReserve(PROJECT, approval(2));
    assert.deepEqual((await read()).allocationPlan, NO_PLAN);
    await register.saveAllocation(PROJECT, await register.generateAllocation(PROJECT));
    const saved = await read();
    assert.equal(saved.allocationPlan.kind, 'validated');
    assert.equal((await recovery.authorizeReserve(PROJECT, approval(4))).status, 'already-authorized');
    assert.deepEqual(await read(), saved);
    await recovery.quarantineSpecimen(PROJECT, quarantine(4));
    assert.equal((await recovery.quarantineSpecimen(PROJECT, quarantine(5))).status, 'already-quarantined');
    assert.equal((await read()).version, 5);
});

test('malformed commands, unknown IDs and stale versions leave storage untouched', async () => {
    const { recovery, read } = await setup();
    const before = await read();
    for (const cmd of [null, [], {}, 'SP-001', quarantine(0), quarantine('1'), quarantine(1.5),
        quarantine(1, ''), quarantine(1, ' SP-001'), quarantine(1, 'sp-001'), quarantine(1, 'SP-999')]) {
        assert.equal((await recovery.quarantineSpecimen(PROJECT, cmd)).status, 'rejected');
    }
    assert.equal((await recovery.authorizeReserve(PROJECT, approval(2))).status, 'conflict');
    assert.equal((await recovery.quarantineSpecimen(PROJECT, quarantine(2))).status, 'conflict');
    assert.deepEqual(await read(), before);
});

test('unknown projects stay uninitialized and existing projects are isolated', async () => {
    const { recovery, register, repository } = await setup();
    assert.equal((await recovery.previewRecovery(OTHER)).status, 'not-initialized');
    assert.equal((await recovery.quarantineSpecimen(OTHER, quarantine(1))).status, 'not-initialized');
    assert.equal((await recovery.authorizeReserve(OTHER, approval(1))).status, 'not-initialized');
    assert.equal(await repository.getState(OTHER), null);
    await register.initializeDemoProject(OTHER);
    const otherBefore = await repository.getState(OTHER);
    await recovery.quarantineSpecimen(PROJECT, { ...quarantine(1), projectId: OTHER });
    assert.deepEqual(await repository.getState(OTHER), otherBefore);
});

test('a concurrent change between read and write wins over a stale approval', async () => {
    const { repository, recovery, read } = await setup();
    await recovery.quarantineSpecimen(PROJECT, quarantine(1));
    const preview = await recovery.previewRecovery(PROJECT);
    let writes = 0;
    const racing = createSpecimenRecovery({
        getState: repository.getState,
        async replaceState(...args) {
            writes++;
            await recovery.quarantineSpecimen(PROJECT, quarantine(2, 'SP-004'));
            return repository.replaceState(...args);
        }
    }, allow);
    const result = await racing.authorizeReserve(PROJECT, approval(preview.basedOnVersion));
    assert.equal(result.status, 'conflict');
    assert.equal(writes, 1);
    const state = await read();
    assert.equal(state.version, 3);
    assert.equal(find(state, 'SP-004').isQuarantined, true);
    assert.equal(find(state, 'SP-004').isReserveAuthorized, false);
});

test('extra fields and changes to caller input during authorization cannot redirect a command', async () => {
    const { repository, read } = await setup();
    const input = { ...quarantine(1), isReserveAuthorized: true, revision: 7, isProtectedReserve: true };
    const service = createSpecimenRecovery(repository, async () => {
        input.specimenId = 'SP-004';
        input.basedOnVersion = 12;
        return true;
    });
    const before = await read();
    await service.quarantineSpecimen(PROJECT, input);
    const after = await read();
    assert.deepEqual(find(after, 'SP-004'), find(before, 'SP-004'));
    assert.deepEqual(find(after, 'SP-001'), { ...find(before, 'SP-001'), isAvailable: false, isQuarantined: true });
});

test('permission and repository faults propagate without falling back to demo state', async () => {
    const { repository, read } = await setup();
    const fault = new Error('unavailable');
    const fail = async () => { throw fault; };
    await assert.rejects(createSpecimenRecovery(repository, fail).authorizeReserve(PROJECT, approval(1)), e => e === fault);
    await assert.rejects(createSpecimenRecovery({ getState: fail }, allow).previewRecovery(PROJECT), e => e === fault);
    const broken = createSpecimenRecovery({ getState: repository.getState, replaceState: fail }, allow);
    await assert.rejects(broken.quarantineSpecimen(PROJECT, quarantine(1)), e => e === fault);
    assert.equal((await read()).version, 1);
});
