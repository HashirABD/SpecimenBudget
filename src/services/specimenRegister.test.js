// FAKE-STORAGE UNIT TESTS for src/services/specimenRegister.js.
//
// The service runs on the real repository over the in-memory test fake
// (src/storage/inMemoryStateStore.js). Hosted Forge storage is NOT exercised,
// so nothing here proves hosted atomicity.
//
// Run with: npm test

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createSpecimenRegister } = require('./specimenRegister');
const {
    createProjectRepository,
    storageKeyFor,
    InvalidProjectIdError,
    MalformedStateError,
    NO_PLAN
} = require('../storage/projectRepository');
const { createInMemoryStateStore } = require('../storage/inMemoryStateStore');
const demoData = require('../domain/demoData');

const PROJECT = '10202';
const KEY = storageKeyFor(PROJECT);

function setup() {
    const store = createInMemoryStateStore();
    const repository = createProjectRepository(store);
    return { store, repository, register: createSpecimenRegister(repository) };
}

function demoDataset() {
    const { specimens, capabilities, groups, requirements } = demoData;
    return JSON.parse(JSON.stringify({ specimens, capabilities, groups, requirements }));
}

async function setupWithGeneratedPlan() {
    const context = setup();
    await context.register.initializeDemoProject(PROJECT);
    const generated = await context.register.generateAllocation(PROJECT);
    return { ...context, generated };
}

/** A save proposal built from a generated plan, optionally tampered with. */
function proposalFrom(generated, tamper) {
    const plan = JSON.parse(JSON.stringify(generated.plan));
    if (tamper) {
        tamper(plan);
    }
    return { basedOnVersion: generated.basedOnVersion, plan };
}

function deepFreeze(value) {
    if (value && typeof value === 'object') {
        Object.values(value).forEach(deepFreeze);
        Object.freeze(value);
    }
    return value;
}

describe('specimenRegister: fake-storage unit tests (hosted Forge storage is not exercised)', () => {
    it('initializeDemoProject stores a fresh copy of the demo dataset at version 1 with no plan', async () => {
        const { store, register } = setup();

        assert.deepEqual(await register.initializeDemoProject(PROJECT), { status: 'initialized', version: 1 });
        const raw = store.peekRaw(KEY);
        assert.deepEqual(raw.dataset, demoDataset());
        assert.deepEqual(raw.allocationPlan, { kind: 'none' });

        assert.deepEqual(await register.getSpecimenRegister(PROJECT),
            { status: 'ok', version: 1, specimens: demoDataset().specimens });
        assert.deepEqual(await register.getRequirementsAndGroups(PROJECT),
            { status: 'ok', version: 1, requirements: demoDataset().requirements, groups: demoDataset().groups });
    });

    it('reports not-initialized for a project without state and writes nothing', async () => {
        const { store, register } = setup();
        const notInitialized = { status: 'not-initialized' };

        assert.deepEqual(await register.getSpecimenRegister(PROJECT), notInitialized);
        assert.deepEqual(await register.getRequirementsAndGroups(PROJECT), notInitialized);
        assert.deepEqual(await register.generateAllocation(PROJECT), notInitialized);
        assert.deepEqual(await register.saveAllocation(PROJECT,
            { basedOnVersion: 1, plan: { status: 'feasible', assignments: [], reserveUsedCount: 0 } }), notInitialized);
        assert.equal(store.peekRaw(KEY), undefined);
    });

    it('repeated initialization leaves existing data unchanged, including a saved plan', async () => {
        const { store, register, generated } = await setupWithGeneratedPlan();
        assert.deepEqual(await register.initializeDemoProject(PROJECT), { status: 'already-initialized' });

        assert.deepEqual(await register.saveAllocation(PROJECT, proposalFrom(generated)), { status: 'saved', version: 2 });
        const before = store.peekRaw(KEY);
        assert.equal(before.allocationPlan.kind, 'validated');

        assert.deepEqual(await register.initializeDemoProject(PROJECT), { status: 'already-initialized' });
        assert.deepEqual(store.peekRaw(KEY), before);
    });

    it('generateAllocation solves and independently validates the demo dataset without writing', async () => {
        const { store, generated } = await setupWithGeneratedPlan();

        assert.equal(generated.status, 'feasible');
        assert.equal(generated.basedOnVersion, 1);
        assert.deepEqual(generated.validation, { valid: true, errors: [] });
        assert.deepEqual(generated.plan.assignments.find((a) => a.groupId === 'GROUP-B'),
            { groupId: 'GROUP-B', specimenId: 'SP-001', specimenRevision: 1 });
        assert.equal(generated.plan.assignments.some((a) => a.specimenId === 'SP-004'), false);
        assert.equal(generated.plan.reserveUsedCount, 0);

        const raw = store.peekRaw(KEY);
        assert.equal(raw.version, 1);
        assert.deepEqual(raw.allocationPlan, { kind: 'none' });
    });

    it('generateAllocation reports infeasible and invalid-input datasets without writing', async () => {
        const { store, repository, register } = setup();

        // Quarantining SP-001 leaves GROUP-B with only the unauthorized reserve SP-004.
        const quarantined = demoDataset();
        Object.assign(quarantined.specimens[0], { isAvailable: false, isQuarantined: true });
        await repository.createState(PROJECT, { dataset: quarantined, allocationPlan: NO_PLAN });
        const infeasible = await register.generateAllocation(PROJECT);
        assert.equal(infeasible.status, 'infeasible');
        assert.deepEqual(infeasible.diagnostics.groupsWithNoEligibleSpecimen, ['GROUP-B']);

        const noSpecimens = demoDataset();
        noSpecimens.specimens = [];
        await repository.createState('10203', { dataset: noSpecimens, allocationPlan: NO_PLAN });
        const invalid = await register.generateAllocation('10203');
        assert.equal(invalid.status, 'invalid-input');
        assert.ok(invalid.errors.length > 0);

        assert.equal(store.peekRaw(KEY).version, 1);
        assert.equal(store.peekRaw(storageKeyFor('10203')).version, 1);
    });

    it('saveAllocation re-validates the plan, bumps the version by exactly 1 and stores only plan fields', async () => {
        const { store, register, generated } = await setupWithGeneratedPlan();
        const proposal = proposalFrom(generated, (plan) => {
            plan.diagnostics = { note: 'not stored' };
            plan.assignments[0].operator = 'someone@example.com';
        });

        assert.deepEqual(await register.saveAllocation(PROJECT, proposal), { status: 'saved', version: 2 });
        const raw = store.peekRaw(KEY);
        assert.equal(raw.version, 2);
        assert.deepEqual(raw.dataset, demoDataset());
        assert.deepEqual(raw.allocationPlan, {
            kind: 'validated',
            basedOnVersion: 1,
            assignments: JSON.parse(JSON.stringify(generated.plan.assignments)),
            reserveUsedCount: 0
        });
    });

    it('saveAllocation rejects tampered, infeasible and malformed proposals without writing', async () => {
        const { store, register, generated } = await setupWithGeneratedPlan();
        // Any write attempt would now throw instead of returning 'rejected'.
        store.injectFailure('setIfVersion', new Error('a rejected proposal must not reach storage'));
        const before = store.peekRaw(KEY);
        const assign = (plan, groupId, specimenId) => {
            plan.assignments.find((a) => a.groupId === groupId).specimenId = specimenId;
        };

        const tampered = [
            ['unauthorized reserve', (plan) => { assign(plan, 'GROUP-B', 'SP-004'); plan.reserveUsedCount = 1; },
                'unauthorizedProtectedReserve'],
            ['forged revision', (plan) => { plan.assignments[0].specimenRevision = 2; }, 'forgedSpecimenRevision'],
            ['missing group', (plan) => { plan.assignments.shift(); }, 'missingGroupAssignment'],
            ['wrong reserve count', (plan) => { plan.reserveUsedCount = 1; }, 'reserveCountMismatch'],
            ['infeasible plan', (plan) => { plan.status = 'infeasible'; plan.assignments = []; }, 'planNotFeasible']
        ];
        for (const [label, tamper, expectedCode] of tampered) {
            const result = await register.saveAllocation(PROJECT, proposalFrom(generated, tamper));
            assert.equal(result.status, 'rejected', label);
            assert.ok(result.errors.some((error) => error.code === expectedCode), label);
        }

        const malformed = [null, 'proposal', {}, { basedOnVersion: '1', plan: generated.plan },
            { basedOnVersion: 0, plan: generated.plan }, { basedOnVersion: 1 }, { basedOnVersion: 1, plan: [] }];
        for (const proposal of malformed) {
            const result = await register.saveAllocation(PROJECT, proposal);
            assert.equal(result.status, 'rejected');
            assert.equal(result.errors[0].code, 'invalidProposal');
        }

        assert.deepEqual(store.peekRaw(KEY), before);
    });

    it('saveAllocation returns conflict when the state changed after generateAllocation', async () => {
        const { store, register, generated } = await setupWithGeneratedPlan();
        // Another caller saves first and moves the project to version 2.
        assert.equal((await register.saveAllocation(PROJECT, proposalFrom(generated))).status, 'saved');
        const before = store.peekRaw(KEY);

        assert.deepEqual(await register.saveAllocation(PROJECT, proposalFrom(generated)),
            { status: 'conflict', expectedVersion: 1, currentVersion: 2 });
        assert.deepEqual(store.peekRaw(KEY), before);
    });

    it('saveAllocation returns conflict when the state changes between its read and its conditional write', async () => {
        const { store, repository, register, generated } = await setupWithGeneratedPlan();
        const concurrent = demoDataset();
        concurrent.specimens[2].name = 'Changed by a concurrent writer';
        store.onBeforeSetIfVersion(async () => {
            const result = await repository.replaceState(PROJECT, 1, { dataset: concurrent, allocationPlan: NO_PLAN });
            assert.equal(result.updated, true);
        });

        assert.deepEqual(await register.saveAllocation(PROJECT, proposalFrom(generated)),
            { status: 'conflict', expectedVersion: 1 });
        const raw = store.peekRaw(KEY);
        assert.equal(raw.version, 2);
        assert.equal(raw.dataset.specimens[2].name, 'Changed by a concurrent writer');
        assert.deepEqual(raw.allocationPlan, { kind: 'none' });
    });

    it('propagates faults as errors and never falls back to demo data', async () => {
        const failure = new Error('storage unavailable');

        const reading = setup();
        reading.store.injectFailure('get', failure);
        const calls = [
            () => reading.register.initializeDemoProject(PROJECT),
            () => reading.register.getSpecimenRegister(PROJECT),
            () => reading.register.getRequirementsAndGroups(PROJECT),
            () => reading.register.generateAllocation(PROJECT),
            () => reading.register.saveAllocation(PROJECT, { basedOnVersion: 1, plan: {} })
        ];
        for (const call of calls) {
            await assert.rejects(call(), (error) => error === failure);
        }

        const creating = setup();
        creating.store.injectFailure('createIfAbsent', failure);
        await assert.rejects(creating.register.initializeDemoProject(PROJECT), (error) => error === failure);
        assert.equal(creating.store.peekRaw(KEY), undefined);

        const saving = await setupWithGeneratedPlan();
        saving.store.injectFailure('setIfVersion', failure);
        await assert.rejects(saving.register.saveAllocation(PROJECT, proposalFrom(saving.generated)),
            (error) => error === failure);
        assert.equal(saving.store.peekRaw(KEY).version, 1);

        const malformed = setup();
        const brokenRecord = { schemaVersion: 1, version: 1, projectId: PROJECT, dataset: {}, allocationPlan: { kind: 'none' } };
        malformed.store.putRaw(KEY, brokenRecord);
        await assert.rejects(malformed.register.getSpecimenRegister(PROJECT), MalformedStateError);
        await assert.rejects(malformed.register.initializeDemoProject(PROJECT), MalformedStateError);
        assert.deepEqual(malformed.store.peekRaw(KEY), brokenRecord);

        await assert.rejects(malformed.register.getSpecimenRegister('SPEC'), InvalidProjectIdError);
        await assert.rejects(malformed.register.initializeDemoProject(10202), InvalidProjectIdError);
    });

    it('never mutates the demo dataset module or proposal objects', async () => {
        const moduleSnapshot = JSON.stringify(demoData);
        const { register, generated } = await setupWithGeneratedPlan();
        assert.ok(Object.isFrozen(generated.plan));

        const proposal = deepFreeze(proposalFrom(generated));
        const proposalSnapshot = JSON.stringify(proposal);
        assert.equal((await register.saveAllocation(PROJECT, proposal)).status, 'saved');
        assert.equal(JSON.stringify(proposal), proposalSnapshot);

        assert.equal(JSON.stringify(demoData), moduleSnapshot);
        assert.ok(Object.isFrozen(demoData.specimens) && Object.isFrozen(demoData.specimens[0]));
        assert.ok(Object.isFrozen(demoData.groups[1].steps));
        const { specimens } = await register.getSpecimenRegister(PROJECT);
        assert.notEqual(specimens[0], demoData.specimens[0]);
    });
});
