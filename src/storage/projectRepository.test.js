// FAKE-STORAGE UNIT TESTS for src/storage/projectRepository.js.
//
// The repository suite runs against the in-memory test fake
// (src/storage/inMemoryStateStore.js) and does NOT exercise hosted Forge
// storage. The createForgeStateStore suite uses a MOCKED @forge/kvs client: it
// checks which SDK calls the adapter makes, not hosted atomicity.
//
// Run with: npm test

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
    createForgeStateStore,
    createProjectRepository,
    storageKeyFor,
    InvalidProjectIdError,
    MalformedStateError,
    STATE_ENTITY_NAME,
    NO_PLAN
} = require('./projectRepository');
const { createInMemoryStateStore } = require('./inMemoryStateStore');
const { MAX_SPECIMENS } = require('../domain/assignmentEngine');
const demoData = require('../domain/demoData');

const PROJECT = '10202';
const OTHER_PROJECT = '10203';
const KEY = storageKeyFor(PROJECT);

// Complete feasible allocation, independently checked by the repository.
const SAVED_PLAN = Object.freeze({
    kind: 'validated',
    basedOnVersion: 1,
    assignments: [
        { groupId: 'GROUP-A', specimenId: 'SP-002', specimenRevision: 1 },
        { groupId: 'GROUP-B', specimenId: 'SP-001', specimenRevision: 1 },
        { groupId: 'GROUP-C', specimenId: 'SP-003', specimenRevision: 1 },
        { groupId: 'GROUP-D', specimenId: 'SP-005', specimenRevision: 1 }
    ],
    reserveUsedCount: 0
});

function demoDataset() {
    const { specimens, capabilities, groups, requirements } = demoData;
    return JSON.parse(JSON.stringify({ specimens, capabilities, groups, requirements }));
}

function validRecord(projectId = PROJECT) {
    return { schemaVersion: 1, version: 1, projectId, dataset: demoDataset(), allocationPlan: { kind: 'none' } };
}

function setup() {
    const store = createInMemoryStateStore();
    return { store, repository: createProjectRepository(store) };
}

function deepFreeze(value) {
    if (value && typeof value === 'object') {
        Object.values(value).forEach(deepFreeze);
        Object.freeze(value);
    }
    return value;
}

const isInvalidProjectId = (error) =>
    error instanceof InvalidProjectIdError && error.code === 'INVALID_PROJECT_ID';
const isMalformed = (error) =>
    error instanceof MalformedStateError && error.code === 'MALFORMED_STATE' && error.problems.length > 0;

describe('projectRepository: fake-storage unit tests (hosted Forge storage is not exercised)', () => {
    it('createState stores a version 1 record that getState returns as validated, frozen state', async () => {
        const { store, repository } = setup();

        const result = await repository.createState(PROJECT, { dataset: demoDataset(), allocationPlan: NO_PLAN });
        assert.equal(result.created, true);
        assert.equal(result.state.version, 1);
        assert.deepEqual(store.peekRaw(KEY), validRecord());

        const state = await repository.getState(PROJECT);
        assert.deepEqual(state, result.state);
        assert.ok(Object.isFrozen(state));
        assert.ok(Object.isFrozen(state.dataset.specimens[0]));
        assert.ok(Object.isFrozen(state.dataset.groups[1].steps[1]));
    });

    it('getState returns null when the project has no state', async () => {
        const { repository } = setup();
        assert.equal(await repository.getState(PROJECT), null);
    });

    it('createState never overwrites an existing record', async () => {
        const { store, repository } = setup();
        await repository.createState(PROJECT, { dataset: demoDataset(), allocationPlan: NO_PLAN });
        const before = store.peekRaw(KEY);

        const changed = demoDataset();
        changed.specimens[0].name = 'Overwritten';
        assert.deepEqual(await repository.createState(PROJECT, { dataset: changed, allocationPlan: NO_PLAN }), { created: false });
        assert.deepEqual(store.peekRaw(KEY), before);
    });

    it('keeps project IDs isolated and rejects a record whose projectId differs from its key', async () => {
        const { store, repository } = setup();
        const other = demoDataset();
        other.specimens[0].name = 'Other project specimen';
        await repository.createState(PROJECT, { dataset: demoDataset(), allocationPlan: NO_PLAN });
        await repository.createState(OTHER_PROJECT, { dataset: other, allocationPlan: NO_PLAN });

        assert.equal((await repository.getState(PROJECT)).dataset.specimens[0].name, 'Specimen 001');
        assert.equal((await repository.getState(OTHER_PROJECT)).dataset.specimens[0].name, 'Other project specimen');

        store.putRaw(storageKeyFor('10204'), validRecord(PROJECT));
        await assert.rejects(
            repository.getState('10204'),
            (error) => isMalformed(error) && /belongs to project "10202"/.test(error.problems.join('\n'))
        );
    });

    it('rejects invalid project IDs before touching storage', async () => {
        const { store, repository } = setup();
        ['get', 'createIfAbsent', 'setIfVersion'].forEach((primitive) =>
            store.injectFailure(primitive, new Error('storage must not be reached')));
        const contents = { dataset: demoDataset(), allocationPlan: NO_PLAN };

        const invalidIds = ['SPEC', 10202, '', ' 10202', '10202 ', '10202\n', '010202', '0', '-1', '+1', '1e5',
            '1'.repeat(19), null, undefined];
        for (const projectId of invalidIds) {
            await assert.rejects(repository.getState(projectId), isInvalidProjectId);
            await assert.rejects(repository.createState(projectId, contents), isInvalidProjectId);
            await assert.rejects(repository.replaceState(projectId, 1, contents), isInvalidProjectId);
        }
        assert.equal(storageKeyFor('1'), 'project:1');
        assert.equal(storageKeyFor('9'.repeat(18)), 'project:' + '9'.repeat(18));
    });

    it('throws MalformedStateError listing the problems for malformed stored records', async () => {
        const variants = [
            ['a non-object record', () => 'garbage', /record must be an object/],
            ['a null record', () => null, /record must be an object/],
            ['an unsupported schemaVersion', (r) => { r.schemaVersion = 2; }, /schemaVersion/],
            ['a string version', (r) => { r.version = '1'; }, /version must be an integer/],
            ['a zero version', (r) => { r.version = 0; }, /version must be an integer/],
            ['a missing dataset array', (r) => { delete r.dataset.groups; }, /dataset\.groups must be an array/],
            ['too many specimens', (r) => {
                r.dataset.specimens = Array.from({ length: MAX_SPECIMENS + 1 },
                    (_, i) => ({ ...r.dataset.specimens[0], specimenId: 'SP-X' + i }));
            }, /supported size/],
            ['an entity its factory rejects', (r) => { r.dataset.specimens[0].revision = 0; }, /dataset\.specimens\[0\]/],
            ['a step without prerequisiteStepId', (r) => {
                delete r.dataset.groups[0].steps[0].prerequisiteStepId;
            }, /dataset\.groups\[0\]/],
            ['a dataset validateDataset rejects', (r) => { r.dataset.requirements[0].groupId = 'GROUP-X'; }, /unknown groupId/],
            ['a null allocationPlan', (r) => { r.allocationPlan = null; }, /allocationPlan must be an object/],
            ['an unknown plan kind', (r) => { r.allocationPlan = { kind: 'draft' }; }, /allocationPlan\.kind/],
            ['a plan not based on an earlier version', (r) => { r.allocationPlan = SAVED_PLAN; }, /lower than the record version/],
            ['a malformed saved assignment', (r) => {
                r.version = 2;
                r.allocationPlan = { ...SAVED_PLAN, assignments: [{ groupId: 'GROUP-B' }] };
            }, /assignments\[0\]/]
        ];

        for (const [label, mutate, expectedProblem] of variants) {
            const { store, repository } = setup();
            const record = validRecord();
            const replacement = mutate(record);
            store.putRaw(KEY, replacement === undefined ? record : replacement);
            await assert.rejects(
                repository.getState(PROJECT),
                (error) => isMalformed(error) && expectedProblem.test(error.problems.join('\n')),
                label
            );
        }
    });

    it('replaceState writes expectedVersion + 1 through the conditional write', async () => {
        const { store, repository } = setup();
        await repository.createState(PROJECT, { dataset: demoDataset(), allocationPlan: NO_PLAN });

        const result = await repository.replaceState(PROJECT, 1, { dataset: demoDataset(), allocationPlan: SAVED_PLAN });
        assert.equal(result.updated, true);
        assert.equal(result.state.version, 2);
        const raw = store.peekRaw(KEY);
        assert.equal(raw.version, 2);
        assert.deepEqual(raw.allocationPlan, SAVED_PLAN);
    });

    it('replaceState with a stale version reports version-conflict and changes nothing', async () => {
        const { store, repository } = setup();
        await repository.createState(PROJECT, { dataset: demoDataset(), allocationPlan: NO_PLAN });
        await repository.replaceState(PROJECT, 1, { dataset: demoDataset(), allocationPlan: SAVED_PLAN });
        const before = store.peekRaw(KEY);

        const stale = await repository.replaceState(PROJECT, 1, { dataset: demoDataset(), allocationPlan: NO_PLAN });
        assert.deepEqual(stale, { updated: false, reason: 'version-conflict' });
        assert.deepEqual(store.peekRaw(KEY), before);
        assert.equal(before.version, 2);
    });

    it('propagates storage failures from get, createIfAbsent and setIfVersion unchanged', async () => {
        const contents = { dataset: demoDataset(), allocationPlan: NO_PLAN };

        const reading = setup();
        const getFailure = new Error('get failed');
        reading.store.injectFailure('get', getFailure);
        await assert.rejects(reading.repository.getState(PROJECT), (error) => error === getFailure);

        const creating = setup();
        const createFailure = new Error('create failed');
        creating.store.injectFailure('createIfAbsent', createFailure);
        await assert.rejects(creating.repository.createState(PROJECT, contents), (error) => error === createFailure);
        assert.equal(creating.store.peekRaw(KEY), undefined);

        const updating = setup();
        const setFailure = new Error('conditional set failed');
        await updating.repository.createState(PROJECT, contents);
        updating.store.injectFailure('setIfVersion', setFailure);
        await assert.rejects(updating.repository.replaceState(PROJECT, 1, contents), (error) => error === setFailure);
        assert.equal(updating.store.peekRaw(KEY).version, 1);
    });

    it('writes canonical JSON copies, rejects invalid contents before writing and never mutates inputs', async () => {
        const { store, repository } = setup();
        const dataset = demoDataset();
        dataset.specimens[0].operatorEmail = 'someone@example.com';
        const contents = deepFreeze({ dataset, allocationPlan: { kind: 'none', note: 'not stored' } });
        const snapshot = JSON.stringify(contents);

        await repository.createState(PROJECT, contents);
        assert.equal(JSON.stringify(contents), snapshot);
        const raw = store.peekRaw(KEY);
        assert.equal('operatorEmail' in raw.dataset.specimens[0], false);
        assert.deepEqual(raw.allocationPlan, { kind: 'none' });

        const invalid = demoDataset();
        invalid.specimens[0].revision = 0;
        await assert.rejects(repository.createState(OTHER_PROJECT, { dataset: invalid, allocationPlan: NO_PLAN }), isMalformed);
        assert.equal(store.peekRaw(storageKeyFor(OTHER_PROJECT)), undefined);
    });
});

describe('createForgeStateStore: MOCKED @forge/kvs client (does not prove hosted atomicity)', () => {
    function createMockClient(failure) {
        const calls = [];
        const client = {
            entity(entityName) {
                return {
                    async get(key) {
                        calls.push({ op: 'get', entityName, key });
                        if (failure) throw failure;
                        return { version: 1 };
                    },
                    async set(key, value, options) {
                        calls.push({ op: 'set', entityName, key, options });
                        if (failure) throw failure;
                    }
                };
            },
            transact() {
                const sets = [];
                return {
                    set(key, value, entity) {
                        sets.push({ key, entity });
                        return this;
                    },
                    async execute() {
                        calls.push({ op: 'transact', sets });
                        if (failure) throw failure;
                    }
                };
            }
        };
        return { client, calls };
    }

    it('uses FAIL_IF_EXISTS on create, a version-conditioned transaction on update, and propagates errors unchanged', async () => {
        const mock = createMockClient(null);
        const store = createForgeStateStore(mock.client);

        assert.deepEqual(await store.get('project:1'), { version: 1 });
        assert.deepEqual(await store.createIfAbsent('project:1', { version: 1 }), { created: true });
        assert.deepEqual(await store.setIfVersion('project:1', { version: 5 }, 4), { updated: true });

        const [get, set, transaction] = mock.calls;
        assert.deepEqual(get, { op: 'get', entityName: STATE_ENTITY_NAME, key: 'project:1' });
        assert.deepEqual(set, { op: 'set', entityName: STATE_ENTITY_NAME, key: 'project:1', options: { keyPolicy: 'FAIL_IF_EXISTS' } });
        assert.equal(transaction.sets.length, 1);
        const { entity } = transaction.sets[0];
        assert.equal(entity.entityName, STATE_ENTITY_NAME);
        assert.equal(entity.conditions.operator(), 'and');
        assert.deepEqual(entity.conditions.filters(), [{ property: 'version', condition: 'EQUAL_TO', values: [4] }]);

        // Error codes and statuses verified against hosted Forge storage.
        const { ForgeKvsAPIError } = require('@forge/kvs');

        const duplicate = new ForgeKvsAPIError(
            { status: 409, statusText: 'Conflict' },
            { code: 'KEY_CONFLICT', message: 'exists' }
        );
        const stale = new ForgeKvsAPIError(
            { status: 400, statusText: 'Bad Request' },
            { code: 'CONDITIONAL_CHECK_FAILED', message: 'failed' }
        );

        const duplicateStore = createForgeStateStore(createMockClient(duplicate).client);
        const staleStore = createForgeStateStore(createMockClient(stale).client);

        assert.deepEqual(await duplicateStore.createIfAbsent('project:1', {}), { created: false });
        assert.deepEqual(await staleStore.setIfVersion('project:1', {}, 1), { updated: false });

        await assert.rejects(duplicateStore.get('project:1'), e => e === duplicate);
        await assert.rejects(staleStore.get('project:1'), e => e === stale);
        await assert.rejects(duplicateStore.setIfVersion('project:1', {}, 1), e => e === duplicate);
        await assert.rejects(staleStore.createIfAbsent('project:1', {}), e => e === stale);

        const failures = [
            new ForgeKvsAPIError({ status: 400 }, { code: 'KEY_CONFLICT', message: 'wrong status' }),
            new ForgeKvsAPIError({ status: 409 }, { code: 'CONDITIONAL_CHECK_FAILED', message: 'wrong status' }),
            new ForgeKvsAPIError({ status: 409 }, { code: 'UNKNOWN_ERROR', message: 'unknown' }),
            new ForgeKvsAPIError({ status: 429 }, { code: 'RATE_LIMITED', message: 'limited' }),
            new Error('network failure')
        ];

        for (const failure of failures) {
            const failing = createForgeStateStore(createMockClient(failure).client);
            await assert.rejects(failing.get('project:1'), (error) => error === failure);
            await assert.rejects(failing.createIfAbsent('project:1', {}), (error) => error === failure);
            await assert.rejects(failing.setIfVersion('project:1', {}, 1), (error) => error === failure);
        }
    });
});


describe('Repository allocation integrity regressions', () => {
    const incompletePlan = {
        ...SAVED_PLAN,
        assignments: []
    };

    const unauthorizedPlan = {
        ...SAVED_PLAN,
        assignments: SAVED_PLAN.assignments.map(a =>
            a.groupId === 'GROUP-B'
                ? {...a, specimenId: 'SP-004'}
                : a
        ),
        reserveUsedCount: 1
    };

    for (const [label, plan, code] of [
        ['incomplete allocation', incompletePlan, 'missingGroupAssignment'],
        ['unauthorized reserve', unauthorizedPlan, 'unauthorizedProtectedReserve']
    ]) {
        const rejectsPlan = error =>
            isMalformed(error) &&
            error.problems.some(p => p.includes(code));

        it('Regression: rejects stored ' + label, async () => {
            const { store, repository } = setup();

            store.putRaw(KEY, {
                ...validRecord(),
                version: 2,
                allocationPlan: plan
            });

            await assert.rejects(
                repository.getState(PROJECT),
                rejectsPlan
            );
        });

        it('Regression: refuses to persist ' + label, async () => {
            const { store, repository } = setup();

            await repository.createState(PROJECT, {
                dataset: demoDataset(),
                allocationPlan: NO_PLAN
            });

            const before = store.peekRaw(KEY);

            await assert.rejects(
                repository.replaceState(PROJECT, 1, {
                    dataset: demoDataset(),
                    allocationPlan: plan
                }),
                rejectsPlan
            );

            assert.deepEqual(store.peekRaw(KEY), before);
        });
    }
});
