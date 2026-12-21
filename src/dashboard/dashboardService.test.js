// FAKE-STORAGE UNIT TESTS for src/dashboard/dashboardService.js.
//
// WHAT RUNS FOR REAL
//   The dashboard service, the project repository, the Specimen Register and
//   the Specimen Recovery services, all on top of the in-memory test store
//   (src/storage/inMemoryStateStore.js).
//
// WHAT IS FAKED
//   The Jira permission check. Each test gives the service a small fake checker
//   that answers the way createJiraPermissionChecker() would. Neither the Forge
//   runtime nor Jira is ever called, so nothing here proves hosted storage
//   atomicity or real Jira permissions.
//
// Run with: npm test

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { inspect } = require('node:util');

// ProxyRequestError is the error @forge/api throws when the Forge platform
// cannot complete a product request. Only the class is used; nothing is sent.
const { ProxyRequestError } = require('@forge/api');

const { createDashboardService, DASHBOARD_FUNCTION_KEYS, NEEDS_AUTHENTICATION_ERR } = require('./dashboardService');
const { PermissionCheckError } = require('./jiraPermissions');
const { createSpecimenRecovery } = require('../services/specimenRecovery');
const { createProjectRepository, storageKeyFor, NO_PLAN } = require('../storage/projectRepository');
const { createInMemoryStateStore } = require('../storage/inMemoryStateStore');
const demoData = require('../domain/demoData');

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// Two projects that share one store in the isolation tests.
const PROJECT_A = '10202';
const PROJECT_B = '10203';

// The contract's function keys, grouped by the access level they need.
const READ_KEYS = Object.freeze(['getDashboard', 'previewAllocation', 'previewRecovery']);
const MUTATION_KEYS = Object.freeze(['initializeDemo', 'saveAllocation', 'quarantineSpecimen', 'authorizeReserve']);
const ALL_KEYS = Object.freeze([...READ_KEYS, ...MUTATION_KEYS]);

// What the fake permission checkers answer.
const GRANT_ALL = Object.freeze({ canBrowse: true, canAdminister: true });
const BROWSE_ONLY = Object.freeze({ canBrowse: true, canAdminister: false });
const NO_ACCESS = Object.freeze({ canBrowse: false, canAdminister: false });

// The storage call counts of a request that never reached storage.
const NO_STORAGE_CALLS = Object.freeze({ get: 0, createIfAbsent: 0, setIfVersion: 0 });

// Stands for an error message or Jira response text that must never be logged.
const SECRET = 'secret-response-body-7f3a';

// The name of one specimen in project B, so project B's data can never be
// mistaken for project A's.
const PROJECT_B_MARKER = 'Specimen 003 of project B';

// ---------------------------------------------------------------------------
// Request helpers
// ---------------------------------------------------------------------------

/**
 * A trusted resolver context shaped like the one Forge builds for a
 * jira:projectPage. `overrides` replaces top-level fields. An override of
 * undefined removes the field, as if Forge had not sent it.
 */
function ctx(projectId = PROJECT_A, overrides = {}) {
    const context = {
        accountId: 'acc-1',
        accountType: 'licensed',
        extension: { type: 'jira:projectPage', project: { id: projectId, key: 'SB', type: 'software' } },
        ...overrides
    };
    for (const key of Object.keys(context)) {
        if (context[key] === undefined) {
            delete context[key];
        }
    }
    return context;
}

// Confirmed specimen commands, as the dashboard page sends them.
const quarantine = (basedOnVersion, specimenId = 'SP-001') => ({ specimenId, basedOnVersion, confirmed: true });
const authorize = (basedOnVersion, specimenId = 'SP-004') => ({ specimenId, basedOnVersion, confirmed: true });

/**
 * A well-formed payload for each function key, so that a refusal can only
 * come from the check under test. The functions without payload keys get
 * undefined, like an invoke() call without a payload.
 */
function payloadFor(functionKey, version = 1) {
    if (functionKey === 'saveAllocation') {
        return { basedOnVersion: version };
    }
    if (functionKey === 'quarantineSpecimen') {
        return quarantine(version);
    }
    if (functionKey === 'authorizeReserve') {
        return authorize(version);
    }
    return undefined;
}

// ---------------------------------------------------------------------------
// Fake permission checkers
// ---------------------------------------------------------------------------

/**
 * A fake for createJiraPermissionChecker(). `answer(projectId)` returns or
 * throws whatever the test needs. Every call records the project ID it was
 * asked about in `projectIds`.
 */
function fakeChecker(answer) {
    const projectIds = [];
    return {
        projectIds,
        async checkProjectPermissions(projectId) {
            projectIds.push(projectId);
            return answer(projectId);
        }
    };
}

const grantAll = () => fakeChecker(() => GRANT_ALL);
const browseOnly = () => fakeChecker(() => BROWSE_ONLY);
const none = () => fakeChecker(() => NO_ACCESS);
const returning = (result) => fakeChecker(() => result);
const throwing = (error) => fakeChecker(() => {
    throw error;
});

// ---------------------------------------------------------------------------
// Storage and service harness
// ---------------------------------------------------------------------------

/**
 * Wraps the in-memory store and counts the calls to its three primitives, so a
 * test can prove that a request was refused before any storage access. The
 * in-memory store's test controls (peekRaw, onBeforeSetIfVersion, ...) stay
 * reachable through `memory`.
 */
function createSpyStore() {
    const memory = createInMemoryStateStore();
    const calls = { get: 0, createIfAbsent: 0, setIfVersion: 0 };
    const store = {
        async get(key) {
            calls.get += 1;
            return memory.get(key);
        },
        async createIfAbsent(key, record) {
            calls.createIfAbsent += 1;
            return memory.createIfAbsent(key, record);
        },
        async setIfVersion(key, record, expectedVersion) {
            calls.setIfVersion += 1;
            return memory.setIfVersion(key, record, expectedVersion);
        }
    };
    return { memory, store, calls };
}

/**
 * The test harness, called `h` in the tests: one shared store, the real
 * repository over it, and serviceFor(checker), which builds a dashboard
 * service for a user whose permissions the checker decides. All services share
 * the store, so a test can act as different users on the same data. Failed
 * permission checks are collected in `logged` instead of the console.
 */
function setup() {
    const { memory, store, calls } = createSpyStore();
    const repository = createProjectRepository(store);
    const logged = [];
    const serviceFor = (permissionChecker) => createDashboardService({
        repository,
        permissionChecker,
        logFailure: (entry) => logged.push(entry)
    });
    return {
        memory,
        repository,
        logged,
        serviceFor,
        // A project administrator: Browse and Administer.
        admin: serviceFor(grantAll()),
        // The stored record exactly as the store holds it (a fresh JSON copy).
        raw: (projectId = PROJECT_A) => memory.peekRaw(storageKeyFor(projectId)),
        storageCalls: () => ({ ...calls }),
        resetStorageCalls: () => {
            calls.get = 0;
            calls.createIfAbsent = 0;
            calls.setIfVersion = 0;
        }
    };
}

/** setup(), with the demo dataset loaded into each project through the admin service. */
async function setupWithDemo(projectIds = [PROJECT_A]) {
    const h = setup();
    for (const projectId of projectIds) {
        assert.deepEqual(await h.admin.initializeDemo(ctx(projectId)), { status: 'initialized', version: 1 });
    }
    h.resetStorageCalls();
    return h;
}

/** Project A at version 2, with SP-001 quarantined: no complete allocation exists. */
async function setupQuarantined() {
    const h = await setupWithDemo([PROJECT_A]);
    assert.deepEqual(await h.admin.quarantineSpecimen(ctx(), quarantine(1)),
        { status: 'quarantined', specimenId: 'SP-001', version: 2 });
    h.resetStorageCalls();
    return h;
}

/** Project A with the demo dataset, and project B with a recognizably different copy of it. */
async function setupTwoProjects() {
    const h = await setupWithDemo([PROJECT_A]);
    const datasetB = demoDataset();
    find(datasetB, 'SP-003').name = PROJECT_B_MARKER;
    const created = await h.repository.createState(PROJECT_B, { dataset: datasetB, allocationPlan: NO_PLAN });
    assert.equal(created.created, true);
    h.resetStorageCalls();
    return h;
}

// ---------------------------------------------------------------------------
// Data helpers
// ---------------------------------------------------------------------------

/** A JSON copy of the demo dataset, as it is stored by initializeDemo. */
function demoDataset() {
    const { specimens, capabilities, groups, requirements } = demoData;
    return JSON.parse(JSON.stringify({ specimens, capabilities, groups, requirements }));
}

const find = (dataset, specimenId) => dataset.specimens.find((specimen) => specimen.specimenId === specimenId);

/** The error codes of a refused result, for example ['confirmationRequired']. */
const codes = (result) => result.errors.map((error) => error.code);

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('dashboardService: permissions are checked as the user on every call', () => {
    it('without Browse, every function is forbidden and storage is never touched', async () => {
        // The loops in this file must cover every function the resolver exposes.
        assert.deepEqual([...DASHBOARD_FUNCTION_KEYS], ALL_KEYS);

        // Project A has data. Project B has none, so initializeDemo would create it if it were allowed.
        const h = await setupWithDemo([PROJECT_A]);
        const outsider = h.serviceFor(none());
        const before = h.raw(PROJECT_A);

        for (const projectId of [PROJECT_A, PROJECT_B]) {
            for (const key of ALL_KEYS) {
                assert.deepEqual(await outsider[key](ctx(projectId), payloadFor(key)), { status: 'forbidden' },
                    key + ' in ' + projectId);
            }
        }
        assert.deepEqual(h.storageCalls(), NO_STORAGE_CALLS);
        assert.deepEqual(h.raw(PROJECT_A), before);
        assert.equal(h.raw(PROJECT_B), undefined);
    });

    it('with Browse but not Administer, reads succeed and every mutation is forbidden with state unchanged', async () => {
        const h = await setupWithDemo([PROJECT_A]);
        const reader = h.serviceFor(browseOnly());
        const before = h.raw(PROJECT_A);

        const dashboard = await reader.getDashboard(ctx());
        assert.equal(dashboard.status, 'ok');
        assert.deepEqual(dashboard.permissions, { canAdminister: false });
        assert.equal((await reader.previewAllocation(ctx())).status, 'feasible');
        assert.equal((await reader.previewRecovery(ctx())).status, 'already-feasible');
        // On a project without data, a reader learns that it is not initialized
        // and that they cannot initialize it themselves.
        assert.deepEqual(await reader.getDashboard(ctx(PROJECT_B)), {
            status: 'not-initialized',
            project: { id: PROJECT_B, key: 'SB' },
            permissions: { canAdminister: false }
        });

        h.resetStorageCalls();
        for (const projectId of [PROJECT_A, PROJECT_B]) {
            for (const key of MUTATION_KEYS) {
                assert.deepEqual(await reader[key](ctx(projectId), payloadFor(key)), { status: 'forbidden' },
                    key + ' in ' + projectId);
            }
        }
        assert.deepEqual(h.storageCalls(), NO_STORAGE_CALLS);
        assert.deepEqual(h.raw(PROJECT_A), before);
        assert.equal(h.raw(PROJECT_B), undefined);
    });

    it('Administer without Browse, and truthy values other than true, grant nothing', async () => {
        const h = await setupWithDemo([PROJECT_A]);
        const before = h.raw(PROJECT_A);
        // Each checker answer, with the function keys it must still allow.
        const answers = [
            [{ canBrowse: false, canAdminister: true }, []],
            [{ canAdminister: true }, []],
            [{ canBrowse: 'true', canAdminister: true }, []],
            [{ canBrowse: 1, canAdminister: 1 }, []],
            [{ canBrowse: true, canAdminister: 'true' }, READ_KEYS],
            [{ canBrowse: true, canAdminister: 1 }, READ_KEYS],
            [{ canBrowse: true }, READ_KEYS]
        ];
        for (const [answer, allowedKeys] of answers) {
            const service = h.serviceFor(returning(answer));
            for (const key of ALL_KEYS) {
                const label = key + ' with ' + inspect(answer);
                const result = await service[key](ctx(), payloadFor(key));
                if (allowedKeys.includes(key)) {
                    assert.notEqual(result.status, 'forbidden', label);
                } else {
                    assert.deepEqual(result, { status: 'forbidden' }, label);
                }
            }
            if (allowedKeys.includes('getDashboard')) {
                // The page must not offer admin actions either.
                assert.deepEqual((await service.getDashboard(ctx())).permissions, { canAdminister: false });
            }
        }
        assert.deepEqual(h.raw(PROJECT_A), before);
    });

    it('a failed check fails closed and logs one entry with only the function key, error name, code and HTTP status', async () => {
        const h = await setupWithDemo([PROJECT_A]);
        const before = h.raw(PROJECT_A);
        // [what the checker does, the checker, the expected log entry without functionKey]
        const failures = [
            ['throws a generic Error', throwing(new Error('socket hang up: ' + SECRET)),
                { errorName: 'Error', code: null, httpStatus: null }],
            ['throws a PermissionCheckError for HTTP 403', throwing(new PermissionCheckError(SECRET, 403)),
                { errorName: 'PermissionCheckError', code: 'PERMISSION_CHECK_FAILED', httpStatus: 403 }],
            ['throws a Forge proxy error for HTTP 502', throwing(new ProxyRequestError(502, SECRET)),
                { errorName: 'PROXY_ERR', code: null, httpStatus: 502 }],
            ['throws a string', throwing(SECRET),
                { errorName: null, code: null, httpStatus: null }],
            ['returns a non-object', returning('granted: ' + SECRET),
                { errorName: null, code: null, httpStatus: null }]
        ];
        for (const [label, checker, expected] of failures) {
            const service = h.serviceFor(checker);
            for (const key of ALL_KEYS) {
                h.logged.length = 0;
                assert.deepEqual(await service[key](ctx(), payloadFor(key)), { status: 'permission-check-failed' },
                    label + ' / ' + key);
                assert.deepEqual(h.logged, [{ functionKey: key, ...expected }], label + ' / ' + key);
                assert.equal(JSON.stringify(h.logged).includes(SECRET), false, label + ' / ' + key);
            }
        }

        // Other results that are not plain objects fail closed too, even an array holding a grant.
        for (const result of [undefined, null, true, 0, [], [GRANT_ALL]]) {
            h.logged.length = 0;
            assert.deepEqual(await h.serviceFor(returning(result)).saveAllocation(ctx(), payloadFor('saveAllocation')),
                { status: 'permission-check-failed' }, inspect(result));
            assert.deepEqual(h.logged, [{ functionKey: 'saveAllocation', errorName: null, code: null, httpStatus: null }]);
        }
        assert.deepEqual(h.storageCalls(), NO_STORAGE_CALLS);
        assert.deepEqual(h.raw(PROJECT_A), before);
    });

    it('by default writes a failed check to console.error as one line in the resolver log format', async (t) => {
        const consoleError = t.mock.method(console, 'error', () => {});
        const service = createDashboardService({
            repository: createProjectRepository(createInMemoryStateStore()),
            permissionChecker: throwing(new PermissionCheckError(SECRET, 401))
        });

        assert.deepEqual(await service.getDashboard(ctx()), { status: 'permission-check-failed' });
        assert.deepEqual(consoleError.mock.calls.map((call) => call.arguments), [[
            'SB_DASHBOARD {"functionKey":"getDashboard","errorName":"PermissionCheckError",' +
            '"code":"PERMISSION_CHECK_FAILED","httpStatus":401}'
        ]]);
    });

    it('never lets logging change the response, and cuts logged strings to 100 characters', async () => {
        const repository = createProjectRepository(createInMemoryStateStore());
        const brokenLogger = createDashboardService({
            repository,
            permissionChecker: throwing(new Error(SECRET)),
            logFailure: () => {
                throw new Error('log sink unavailable');
            }
        });
        assert.deepEqual(await brokenLogger.getDashboard(ctx()), { status: 'permission-check-failed' });

        const logged = [];
        const longError = Object.assign(new Error(SECRET), { name: 'N'.repeat(300), code: 'C'.repeat(300) });
        const service = createDashboardService({
            repository,
            permissionChecker: throwing(longError),
            logFailure: (entry) => logged.push(entry)
        });
        assert.deepEqual(await service.getDashboard(ctx()), { status: 'permission-check-failed' });
        assert.deepEqual(logged,
            [{ functionKey: 'getDashboard', errorName: 'N'.repeat(100), code: 'C'.repeat(100), httpStatus: null }]);

        assert.throws(() => createDashboardService({ repository, permissionChecker: grantAll(), logFailure: 'console' }),
            TypeError);
    });

    it('re-throws NEEDS_AUTHENTICATION_ERR from the checker as the same object, without logging', async () => {
        const h = await setupWithDemo([PROJECT_A]);
        const authError = { name: NEEDS_AUTHENTICATION_ERR };
        const service = h.serviceFor(throwing(authError));
        for (const key of ALL_KEYS) {
            await assert.rejects(service[key](ctx(), payloadFor(key)), (error) => error === authError, key);
        }
        assert.deepEqual(h.logged, []);
        assert.deepEqual(h.storageCalls(), NO_STORAGE_CALLS);
    });

    it('runs the checker exactly once per call, always with the context project ID', async () => {
        const h = await setupWithDemo([PROJECT_A, PROJECT_B]);
        const checker = grantAll();
        const service = h.serviceFor(checker);
        let expectedChecks = 0;
        const call = async (key, payload) => {
            const result = await service[key](ctx(PROJECT_A), payload);
            expectedChecks += 1;
            // One new check per call: nothing is cached, and the recovery
            // service's access callback never asks Jira a second time.
            assert.equal(checker.projectIds.length, expectedChecks, key);
            return result;
        };

        for (const key of ALL_KEYS) {
            await call(key, payloadFor(key));
            // A payload projectId is refused. The one check still used the context project.
            const refused = await call(key, { ...payloadFor(key), projectId: PROJECT_B });
            assert.equal(refused.status, 'invalid-request', key);
        }
        assert.deepEqual(checker.projectIds, Array(ALL_KEYS.length * 2).fill(PROJECT_A));
    });

    it('refuses a missing or untrusted identity before any Jira or storage call', async () => {
        const h = await setupWithDemo([PROJECT_A]);
        const checker = grantAll();
        const service = h.serviceFor(checker);
        // [what is wrong, the context, the expected status]
        const refusals = [
            ['no context', undefined, 'forbidden'],
            ['an empty context', {}, 'forbidden'],
            ['a missing accountId', ctx(PROJECT_A, { accountId: undefined }), 'forbidden'],
            ['a blank accountId', ctx(PROJECT_A, { accountId: '  ' }), 'forbidden'],
            ['a customer account', ctx(PROJECT_A, { accountType: 'customer' }), 'forbidden'],
            ['an anonymous account', ctx(PROJECT_A, { accountType: 'anonymous' }), 'forbidden'],
            ['an unlicensed account', ctx(PROJECT_A, { accountType: 'unlicensed' }), 'forbidden'],
            ['a missing extension', ctx(PROJECT_A, { extension: undefined }), 'invalid-context'],
            ['a missing project', ctx(PROJECT_A, { extension: { type: 'jira:projectPage' } }), 'invalid-context'],
            // Values that are not canonical decimal Jira project IDs.
            ...['0123', 'abc', '', ' 10202', '10202\n', '1234567890123456789', 10202, null].map((id) =>
                ['the project ID ' + inspect(id), ctx(id), 'invalid-context'])
        ];
        for (const [label, context, status] of refusals) {
            for (const key of ALL_KEYS) {
                assert.deepEqual(await service[key](context, payloadFor(key)), { status }, label + ' / ' + key);
            }
        }
        assert.deepEqual(checker.projectIds, []);
        assert.deepEqual(h.storageCalls(), NO_STORAGE_CALLS);
    });

    it('accepts a context without accountType, and uses the project key for display only', async () => {
        const h = await setupWithDemo([PROJECT_A]);
        const context = ctx(PROJECT_A, {
            accountType: undefined,
            extension: { type: 'jira:projectPage', project: { id: PROJECT_A } }
        });
        const dashboard = await h.admin.getDashboard(context);
        assert.equal(dashboard.status, 'ok');
        assert.deepEqual(dashboard.project, { id: PROJECT_A, key: null });
    });
});

describe('dashboardService: payload allowlist and project isolation', () => {
    it('refuses unexpected keys and non-object payloads for every function, before any storage access', async () => {
        const h = await setupWithDemo([PROJECT_A]);
        const before = h.raw();
        for (const key of ALL_KEYS) {
            assert.deepEqual(await h.admin[key](ctx(), { ...payloadFor(key), extra: 1 }),
                { status: 'invalid-request', errors: [{ code: 'unexpectedField', field: 'extra' }] }, key);
            for (const payload of ['basedOnVersion', 42, true, []]) {
                assert.deepEqual(await h.admin[key](ctx(), payload),
                    { status: 'invalid-request', errors: [{ code: 'invalidPayload' }] }, key + ' ' + inspect(payload));
            }
        }
        assert.deepEqual(h.storageCalls(), NO_STORAGE_CALLS);
        assert.deepEqual(h.raw(), before);
    });

    it('refuses a payload projectId for every function, even one naming the context project', async () => {
        const h = await setupTwoProjects();
        const beforeA = h.raw(PROJECT_A);
        const beforeB = h.raw(PROJECT_B);
        for (const key of ALL_KEYS) {
            for (const projectId of [PROJECT_B, PROJECT_A]) {
                assert.deepEqual(await h.admin[key](ctx(PROJECT_A), { ...payloadFor(key), projectId }),
                    { status: 'invalid-request', errors: [{ code: 'unexpectedField', field: 'projectId' }] },
                    key + ' with projectId ' + projectId);
            }
        }
        assert.deepEqual(h.storageCalls(), NO_STORAGE_CALLS);
        assert.deepEqual(h.raw(PROJECT_A), beforeA);
        assert.deepEqual(h.raw(PROJECT_B), beforeB);
    });

    it('getDashboard through project A returns only project A', async () => {
        const h = await setupTwoProjects();
        const dashboardA = await h.admin.getDashboard(ctx(PROJECT_A));
        assert.deepEqual(dashboardA.project, { id: PROJECT_A, key: 'SB' });
        assert.deepEqual(dashboardA.dataset, h.raw(PROJECT_A).dataset);
        assert.equal(JSON.stringify(dashboardA).includes(PROJECT_B_MARKER), false);

        // Project B's own context does see project B's data.
        const dashboardB = await h.admin.getDashboard(ctx(PROJECT_B));
        assert.deepEqual(dashboardB.project, { id: PROJECT_B, key: 'SB' });
        assert.equal(find(dashboardB.dataset, 'SP-003').name, PROJECT_B_MARKER);
    });

    it('a quarantine through project A changes and affects only project A', async () => {
        const h = await setupTwoProjects();
        const beforeB = h.raw(PROJECT_B);

        assert.equal((await h.admin.quarantineSpecimen(ctx(PROJECT_A), quarantine(1))).status, 'quarantined');
        assert.equal(find(h.raw(PROJECT_A).dataset, 'SP-001').isQuarantined, true);

        assert.deepEqual(h.raw(PROJECT_B), beforeB);
        const dashboardB = await h.admin.getDashboard(ctx(PROJECT_B));
        assert.equal(dashboardB.version, 1);
        assert.equal(find(dashboardB.dataset, 'SP-001').isAvailable, true);
        assert.equal(find(dashboardB.dataset, 'SP-001').isQuarantined, false);
        // Each project's previews follow that project's own data.
        assert.equal((await h.admin.previewAllocation(ctx(PROJECT_A))).status, 'infeasible');
        assert.equal((await h.admin.previewAllocation(ctx(PROJECT_B))).status, 'feasible');
        assert.equal((await h.admin.previewRecovery(ctx(PROJECT_A))).status, 'approval-required');
        assert.equal((await h.admin.previewRecovery(ctx(PROJECT_B))).status, 'already-feasible');
    });

    it('a save and a reserve authorization through project A never change project B', async () => {
        const h = await setupTwoProjects();
        const beforeB = h.raw(PROJECT_B);

        assert.equal((await h.admin.saveAllocation(ctx(PROJECT_A), { basedOnVersion: 1 })).status, 'saved');
        assert.equal((await h.admin.authorizeReserve(ctx(PROJECT_A), authorize(2))).status, 'authorized');
        assert.equal(h.raw(PROJECT_A).version, 3);

        assert.deepEqual(h.raw(PROJECT_B), beforeB);
        const dashboardB = await h.admin.getDashboard(ctx(PROJECT_B));
        assert.deepEqual(dashboardB.allocationPlan, { kind: 'none' });
        assert.equal(find(dashboardB.dataset, 'SP-004').isReserveAuthorized, false);
    });
});

describe('dashboardService: stale versions', () => {
    it('a stale or too-high basedOnVersion is a conflict for every change, with stored state unchanged', async () => {
        const h = await setupWithDemo([PROJECT_A]);
        assert.equal((await h.admin.saveAllocation(ctx(), { basedOnVersion: 1 })).status, 'saved');
        const before = h.raw();
        assert.equal(before.version, 2);
        h.resetStorageCalls();

        for (const version of [1, 3]) {
            const conflict = { status: 'conflict', expectedVersion: version, currentVersion: 2 };
            assert.deepEqual(await h.admin.saveAllocation(ctx(), { basedOnVersion: version }), conflict);
            assert.deepEqual(await h.admin.quarantineSpecimen(ctx(), quarantine(version)), conflict);
            assert.deepEqual(await h.admin.authorizeReserve(ctx(), authorize(version)), conflict);
        }
        assert.equal(h.storageCalls().setIfVersion, 0);
        assert.deepEqual(h.raw(), before);
    });

    it('a save based on an older version is a conflict even when the current state is infeasible', async () => {
        const h = await setupQuarantined();
        const before = h.raw();
        assert.equal((await h.admin.previewAllocation(ctx())).status, 'infeasible');

        assert.deepEqual(await h.admin.saveAllocation(ctx(), { basedOnVersion: 1 }),
            { status: 'conflict', expectedVersion: 1, currentVersion: 2 });
        assert.deepEqual(h.raw(), before);
    });

    it('a write by someone else between the server-side preview and the conditional write wins', async () => {
        const h = await setupWithDemo([PROJECT_A]);
        const concurrent = demoDataset();
        find(concurrent, 'SP-003').name = 'Renamed by a concurrent writer';
        // Runs once, inside the store, just before the save's conditional write applies.
        h.memory.onBeforeSetIfVersion(async () => {
            const result = await h.repository.replaceState(PROJECT_A, 1, { dataset: concurrent, allocationPlan: NO_PLAN });
            assert.equal(result.updated, true);
        });

        assert.deepEqual(await h.admin.saveAllocation(ctx(), { basedOnVersion: 1 }),
            { status: 'conflict', expectedVersion: 1 });

        // Only the concurrent write is stored.
        const raw = h.raw();
        assert.equal(raw.version, 2);
        assert.deepEqual(raw.dataset, concurrent);
        assert.deepEqual(raw.allocationPlan, { kind: 'none' });
        // The dashboard moves on to the concurrent writer's version.
        const dashboard = await h.admin.getDashboard(ctx());
        assert.equal(dashboard.version, 2);
        assert.equal(find(dashboard.dataset, 'SP-003').name, 'Renamed by a concurrent writer');
        assert.deepEqual(dashboard.allocationPlan, { kind: 'none' });
        // A save based on that version succeeds.
        assert.equal((await h.admin.saveAllocation(ctx(), { basedOnVersion: 2 })).status, 'saved');
    });

    it('saveAllocation refuses a basedOnVersion that is not a positive safe integer, before any storage access', async () => {
        const h = await setupWithDemo([PROJECT_A]);
        const before = h.raw();
        const invalid = { status: 'invalid-request', errors: [{ code: 'invalidField', field: 'basedOnVersion' }] };
        const payloads = [
            { basedOnVersion: '1' }, { basedOnVersion: 0 }, { basedOnVersion: -1 }, { basedOnVersion: 1.5 },
            { basedOnVersion: null }, {}, undefined, { basedOnVersion: Number.NaN }, { basedOnVersion: 2 ** 53 }
        ];
        for (const payload of payloads) {
            assert.deepEqual(await h.admin.saveAllocation(ctx(), payload), invalid, inspect(payload));
        }
        assert.deepEqual(h.storageCalls(), NO_STORAGE_CALLS);
        assert.deepEqual(h.raw(), before);
    });

    it('quarantine and authorization pass on the recovery service refusal of an invalid basedOnVersion', async () => {
        const h = await setupWithDemo([PROJECT_A]);
        const before = h.raw();
        for (const basedOnVersion of ['1', 0, -1, 1.5, null, undefined]) {
            for (const [key, specimenId] of [['quarantineSpecimen', 'SP-001'], ['authorizeReserve', 'SP-004']]) {
                const label = key + ' with ' + inspect(basedOnVersion);
                const result = await h.admin[key](ctx(), { specimenId, basedOnVersion, confirmed: true });
                assert.equal(result.status, 'rejected', label);
                assert.deepEqual(codes(result), ['invalidCommand'], label);
            }
        }
        assert.deepEqual(h.storageCalls(), NO_STORAGE_CALLS);
        assert.deepEqual(h.raw(), before);
    });
});

describe('dashboardService: getDashboard, allocation preview and save', () => {
    it('getDashboard returns the contract shape from a single storage read', async () => {
        const h = await setupWithDemo([PROJECT_A]);
        assert.deepEqual(await h.admin.getDashboard(ctx()), {
            status: 'ok',
            project: { id: PROJECT_A, key: 'SB' },
            permissions: { canAdminister: true },
            version: 1,
            dataset: demoDataset(),
            allocationPlan: { kind: 'none' }
        });
        assert.deepEqual(h.storageCalls(), { get: 1, createIfAbsent: 0, setIfVersion: 0 });

        assert.deepEqual(await h.admin.getDashboard(ctx(PROJECT_B)), {
            status: 'not-initialized',
            project: { id: PROJECT_B, key: 'SB' },
            permissions: { canAdminister: true }
        });
    });

    it('saves only the plan the server regenerates, and getDashboard then shows it', async () => {
        const h = await setupWithDemo([PROJECT_A]);
        const preview = await h.admin.previewAllocation(ctx());
        assert.equal(preview.status, 'feasible');
        assert.equal(preview.basedOnVersion, 1);
        assert.deepEqual(preview.validation, { valid: true, errors: [] });
        assert.deepEqual(preview.plan.assignments.find((a) => a.groupId === 'GROUP-B'),
            { groupId: 'GROUP-B', specimenId: 'SP-001', specimenRevision: 1 });
        // Previewing only reads.
        assert.deepEqual(h.storageCalls(), { get: 1, createIfAbsent: 0, setIfVersion: 0 });

        assert.deepEqual(await h.admin.saveAllocation(ctx(), { basedOnVersion: preview.basedOnVersion }), {
            status: 'saved',
            version: 2,
            assignments: preview.plan.assignments,
            reserveUsedCount: 0
        });
        const dashboard = await h.admin.getDashboard(ctx());
        assert.equal(dashboard.version, 2);
        assert.deepEqual(dashboard.allocationPlan, {
            kind: 'validated',
            basedOnVersion: 1,
            assignments: preview.plan.assignments,
            reserveUsedCount: 0
        });
    });

    it('refuses a client-supplied plan, assignments or status, and stores nothing', async () => {
        const h = await setupWithDemo([PROJECT_A]);
        const before = h.raw();
        // A forged plan that would put the unauthorized reserve SP-004 on GROUP-B.
        const forged = {
            status: 'feasible',
            assignments: [{ groupId: 'GROUP-B', specimenId: 'SP-004', specimenRevision: 1 }],
            reserveUsedCount: 1
        };
        for (const [field, value] of [['plan', forged], ['assignments', forged.assignments], ['status', 'feasible']]) {
            assert.deepEqual(await h.admin.saveAllocation(ctx(), { basedOnVersion: 1, [field]: value }),
                { status: 'invalid-request', errors: [{ code: 'unexpectedField', field }] }, field);
        }
        assert.deepEqual(h.storageCalls(), NO_STORAGE_CALLS);
        assert.deepEqual(h.raw(), before);
    });

    it('returns not-initialized for a save on a project without data, and creates nothing', async () => {
        const h = setup();
        assert.deepEqual(await h.admin.saveAllocation(ctx(), { basedOnVersion: 1 }), { status: 'not-initialized' });
        assert.equal(h.raw(), undefined);
        assert.deepEqual(h.storageCalls(), { get: 1, createIfAbsent: 0, setIfVersion: 0 });
    });

    it('returns the infeasible preview unchanged for a save at the current version, without writing', async () => {
        const h = await setupQuarantined();
        const preview = await h.admin.previewAllocation(ctx());
        assert.equal(preview.status, 'infeasible');
        assert.equal(preview.basedOnVersion, 2);
        assert.deepEqual(preview.diagnostics.groupsWithNoEligibleSpecimen, ['GROUP-B']);
        const before = h.raw();
        h.resetStorageCalls();

        assert.deepEqual(await h.admin.saveAllocation(ctx(), { basedOnVersion: 2 }), preview);
        assert.deepEqual(h.storageCalls(), { get: 1, createIfAbsent: 0, setIfVersion: 0 });
        assert.deepEqual(h.raw(), before);
    });
});

describe('dashboardService: demo initialization', () => {
    it('an admin initializes the demo dataset once, and later calls never overwrite stored data', async () => {
        const h = setup();
        assert.deepEqual(await h.admin.initializeDemo(ctx()), { status: 'initialized', version: 1 });
        const initialized = h.raw();
        assert.deepEqual(initialized.dataset, demoDataset());
        assert.deepEqual(initialized.allocationPlan, { kind: 'none' });

        assert.deepEqual(await h.admin.initializeDemo(ctx()), { status: 'already-initialized' });
        assert.deepEqual(h.raw(), initialized);

        // After a real change, initializing again must not bring the demo data back.
        assert.equal((await h.admin.quarantineSpecimen(ctx(), quarantine(1))).status, 'quarantined');
        const changed = h.raw();
        assert.equal(changed.version, 2);
        assert.deepEqual(await h.admin.initializeDemo(ctx()), { status: 'already-initialized' });
        assert.deepEqual(h.raw(), changed);
    });
});

describe('dashboardService: quarantine', () => {
    it('refuses a quarantine without confirmed: true, before any storage access', async () => {
        const h = await setupWithDemo([PROJECT_A]);
        const before = h.raw();
        const unconfirmed = [
            { specimenId: 'SP-001', basedOnVersion: 1 },
            ...[false, 'true', 1, null, undefined].map((confirmed) => ({ specimenId: 'SP-001', basedOnVersion: 1, confirmed }))
        ];
        for (const payload of unconfirmed) {
            const result = await h.admin.quarantineSpecimen(ctx(), payload);
            assert.equal(result.status, 'rejected', inspect(payload));
            assert.deepEqual(codes(result), ['confirmationRequired'], inspect(payload));
        }
        assert.deepEqual(h.storageCalls(), NO_STORAGE_CALLS);
        assert.deepEqual(h.raw(), before);
    });

    it('a confirmed quarantine marks the specimen unavailable and clears the saved plan', async () => {
        const h = await setupWithDemo([PROJECT_A]);
        assert.equal((await h.admin.saveAllocation(ctx(), { basedOnVersion: 1 })).status, 'saved');
        const before = h.raw();
        assert.equal(before.allocationPlan.kind, 'validated');

        assert.deepEqual(await h.admin.quarantineSpecimen(ctx(), quarantine(2)),
            { status: 'quarantined', specimenId: 'SP-001', version: 3 });

        const dashboard = await h.admin.getDashboard(ctx());
        assert.equal(dashboard.version, 3);
        assert.deepEqual(dashboard.allocationPlan, { kind: 'none' });
        assert.deepEqual(find(dashboard.dataset, 'SP-001'),
            { ...find(before.dataset, 'SP-001'), isQuarantined: true, isAvailable: false });
        // No other specimen changed.
        const others = (dataset) => dataset.specimens.filter((specimen) => specimen.specimenId !== 'SP-001');
        assert.deepEqual(others(dashboard.dataset), others(before.dataset));
    });

    it('refuses an unknown specimen with stored state unchanged', async () => {
        const h = await setupWithDemo([PROJECT_A]);
        const before = h.raw();
        const result = await h.admin.quarantineSpecimen(ctx(), quarantine(1, 'SP-999'));
        assert.equal(result.status, 'rejected');
        assert.deepEqual(codes(result), ['unknownSpecimen']);
        assert.equal(h.storageCalls().setIfVersion, 0);
        assert.deepEqual(h.raw(), before);
    });
});

describe('dashboardService: recovery preview', () => {
    it('after SP-001 is quarantined, offers SP-004 for GROUP-B with steps B1 and P5, and writes or authorizes nothing', async () => {
        const h = await setupQuarantined();
        const before = h.raw();

        const preview = await h.admin.previewRecovery(ctx());
        assert.equal(preview.status, 'approval-required');
        assert.equal(preview.basedOnVersion, 2);
        assert.deepEqual(preview.options, [{ specimenId: 'SP-004', groupId: 'GROUP-B', requiredStepIds: ['B1', 'P5'] }]);
        // A recovery preview is never a plan that could be saved.
        assert.equal(preview.plan, undefined);

        assert.deepEqual(h.storageCalls(), { get: 1, createIfAbsent: 0, setIfVersion: 0 });
        assert.deepEqual(h.raw(), before);
        assert.equal(find(h.raw().dataset, 'SP-004').isReserveAuthorized, false);
        assert.equal((await h.admin.previewAllocation(ctx())).status, 'infeasible');
    });

    it('a feasible project needs no reserve', async () => {
        const h = await setupWithDemo([PROJECT_A]);
        assert.deepEqual(await h.admin.previewRecovery(ctx()), { status: 'already-feasible', basedOnVersion: 1, options: [] });
    });

    it('a Browse-only user can preview recovery', async () => {
        const h = await setupQuarantined();
        const preview = await h.serviceFor(browseOnly()).previewRecovery(ctx());
        assert.equal(preview.status, 'approval-required');
        assert.deepEqual(preview.options, [{ specimenId: 'SP-004', groupId: 'GROUP-B', requiredStepIds: ['B1', 'P5'] }]);
    });
});

describe('dashboardService: reserve authorization', () => {
    it('refuses an unconfirmed or non-admin authorization with stored state unchanged', async () => {
        const h = await setupQuarantined();
        const before = h.raw();
        // Records each command that reaches the real recovery service, to show
        // that the service itself refuses the missing confirmation.
        const commands = [];
        const admin = createDashboardService({
            repository: h.repository,
            permissionChecker: grantAll(),
            logFailure: () => {},
            createRecovery: (repository, canAccess) => {
                const recovery = createSpecimenRecovery(repository, canAccess);
                return {
                    ...recovery,
                    authorizeReserve(projectId, command) {
                        commands.push(command);
                        return recovery.authorizeReserve(projectId, command);
                    }
                };
            }
        });

        const unconfirmed = [
            { specimenId: 'SP-004', basedOnVersion: 2 },
            ...[false, 'true', 1, null].map((confirmed) => ({ specimenId: 'SP-004', basedOnVersion: 2, confirmed }))
        ];
        for (const payload of unconfirmed) {
            const result = await admin.authorizeReserve(ctx(), payload);
            assert.equal(result.status, 'rejected', inspect(payload));
            assert.deepEqual(codes(result), ['confirmationRequired'], inspect(payload));
        }
        // Each payload reached the service exactly as sent.
        assert.deepEqual(commands, unconfirmed);

        assert.deepEqual(await h.serviceFor(browseOnly()).authorizeReserve(ctx(), authorize(2)), { status: 'forbidden' });
        assert.deepEqual(h.storageCalls(), NO_STORAGE_CALLS);
        assert.deepEqual(h.raw(), before);
    });

    it('refuses specimen flags or a plan in the payload', async () => {
        const h = await setupQuarantined();
        const before = h.raw();
        const extras = [['isReserveAuthorized', true], ['isProtectedReserve', true], ['isQuarantined', false], ['plan', { assignments: [] }]];
        for (const [field, value] of extras) {
            assert.deepEqual(await h.admin.authorizeReserve(ctx(), { ...authorize(2), [field]: value }),
                { status: 'invalid-request', errors: [{ code: 'unexpectedField', field }] }, field);
        }
        assert.deepEqual(h.storageCalls(), NO_STORAGE_CALLS);
        assert.deepEqual(h.raw(), before);
    });

    it('authorizes only an available protected reserve', async () => {
        const h = await setupQuarantined();
        const before = h.raw();
        const notReserve = await h.admin.authorizeReserve(ctx(), authorize(2, 'SP-002'));
        assert.equal(notReserve.status, 'rejected');
        assert.deepEqual(codes(notReserve), ['notReserve']);
        assert.deepEqual(h.raw(), before);

        // A quarantined reserve is unavailable.
        assert.equal((await h.admin.quarantineSpecimen(ctx(), quarantine(2, 'SP-004'))).status, 'quarantined');
        const quarantined = h.raw();
        const unavailable = await h.admin.authorizeReserve(ctx(), authorize(3));
        assert.equal(unavailable.status, 'rejected');
        assert.deepEqual(codes(unavailable), ['reserveUnavailable']);
        assert.deepEqual(h.raw(), quarantined);
    });

    it('a confirmed admin authorization saves no plan, and a fresh preview and save then succeed', async () => {
        const h = await setupQuarantined();
        const before = h.raw();
        assert.deepEqual(await h.admin.authorizeReserve(ctx(), authorize(2)),
            { status: 'authorized', specimenId: 'SP-004', version: 3 });

        const authorized = await h.admin.getDashboard(ctx());
        assert.equal(authorized.version, 3);
        assert.deepEqual(find(authorized.dataset, 'SP-004'), { ...find(before.dataset, 'SP-004'), isReserveAuthorized: true });
        // Nothing was saved automatically.
        assert.deepEqual(authorized.allocationPlan, { kind: 'none' });

        const preview = await h.admin.previewAllocation(ctx());
        assert.equal(preview.status, 'feasible');
        assert.equal(preview.basedOnVersion, 3);
        assert.equal(preview.plan.reserveUsedCount, 1);
        assert.deepEqual(preview.plan.assignments.find((a) => a.groupId === 'GROUP-B'),
            { groupId: 'GROUP-B', specimenId: 'SP-004', specimenRevision: 1 });

        assert.deepEqual(await h.admin.saveAllocation(ctx(), { basedOnVersion: preview.basedOnVersion }), {
            status: 'saved',
            version: 4,
            assignments: preview.plan.assignments,
            reserveUsedCount: 1
        });
        const saved = await h.admin.getDashboard(ctx());
        assert.deepEqual(saved.allocationPlan, {
            kind: 'validated',
            basedOnVersion: 3,
            assignments: preview.plan.assignments,
            reserveUsedCount: 1
        });
    });
});
