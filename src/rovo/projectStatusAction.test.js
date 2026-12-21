// UNIT TESTS for src/rovo/projectStatusAction.js.
//
// WHAT RUNS FOR REAL
//   The action itself, the dashboard's Jira permission checker
//   (createJiraPermissionChecker), the project repository, the Specimen Register
//   and Specimen Recovery services, the assignment engine and the independent
//   allocation validator.
//
// WHAT IS FAKED
//   - Jira. A fake requestJira answers GET /rest/api/3/project/{idOrKey} from a
//     small project table and GET /rest/api/3/mypermissions per project. Every
//     project body carries a `lead` with an account ID, as Jira's does, so the
//     tests can prove that it is never passed on.
//   - Storage. The in-memory test store (src/storage/inMemoryStateStore.js),
//     wrapped in a spy that counts reads and writes. The demo data is loaded
//     with the real Specimen Register.
//   - In the handler tests only, api.asUser() and the Forge entity store client
//     are replaced with t.mock.method, so the production wiring runs outside
//     Forge without any network or storage access.
//   - In the safe error reporting tests only, the Specimen Register or the
//     Specimen Recovery service is replaced through the action's createRegister
//     or createRecovery dependency. The repository validates stored data on
//     every read, so 'invalid-input' and 'validation-failed' results, and
//     statuses the action does not know, cannot be produced with real data.
//   Nothing here proves hosted behavior: real Rovo payloads, the consent prompt
//   and hosted storage still have to be checked after a deployment.
//
// Every test silences console.error with t.mock.method and checks the lines it
// captured.
//
// Run with: npm test

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { inspect } = require('node:util');

// The Forge SDK objects the production wiring uses. The handler tests mock
// their methods. Nothing here sends a request or touches hosted storage.
const forgeApi = require('@forge/api').default;
const { route, NeedsAuthenticationError, ProxyRequestError } = require('@forge/api');
const { kvs } = require('@forge/kvs');

const { createProjectStatusAction, createSnapshotRepository, handler } = require('./projectStatusAction');
const { withErrorHandling } = require('../dashboard/resolver');
const { createProjectRepository, storageKeyFor, NO_PLAN } = require('../storage/projectRepository');
const { createInMemoryStateStore } = require('../storage/inMemoryStateStore');
const { createSpecimenRegister } = require('../services/specimenRegister');
const { createSpecimenRecovery } = require('../services/specimenRecovery');
const demoData = require('../domain/demoData');

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// Strings that must never appear in a result or a log line.
const PRINCIPAL_ACCOUNT_ID = 'user-secret-acc';
const LEAD_ACCOUNT_ID = 'lead-secret-acc-5b10ac8d82e05b22';
const SECRET_MESSAGE = 'api_token=ATATT3xFfGF0-secret-7f3a';

// The trusted Forge context of a signed-in user.
const CONTEXT = Object.freeze({ principal: Object.freeze({ accountId: PRINCIPAL_ACCOUNT_ID }) });

// The fake Jira's projects. OLDSB is a former key of project A that Jira still
// resolves to A. Project C exists in Jira but has no SpecimenBudget data.
const PROJECT_A = Object.freeze({ id: '10202', key: 'SB', name: 'Specimen Budget', oldKeys: Object.freeze(['OLDSB']) });
const PROJECT_B = Object.freeze({ id: '10203', key: 'OTHER', name: 'Other lab', oldKeys: Object.freeze([]) });
const PROJECT_C = Object.freeze({ id: '10204', key: 'EMPTY', name: 'Empty project', oldKeys: Object.freeze([]) });
const PROJECTS = Object.freeze([PROJECT_A, PROJECT_B, PROJECT_C]);

// Never part of a result: the account IDs, a thrown message and the Jira project IDs.
const NEVER_RETURNED = Object.freeze([
    PRINCIPAL_ACCOUNT_ID, LEAD_ACCOUNT_ID, SECRET_MESSAGE, PROJECT_A.id, PROJECT_B.id, PROJECT_C.id
]);

// The name of one specimen in project B, so B's data is never mistaken for A's.
const PROJECT_B_MARKER = 'Specimen 003 of project B';

const LOG_TAG = 'SB_ROVO ';

// Every Jira request must be a GET for JSON whose path was built with route.
const REQUEST_OPTIONS = Object.freeze({ method: 'GET', headers: Object.freeze({ Accept: 'application/json' }) });
const ROUTE_PROTOTYPE = Object.getPrototypeOf(route`/`);

const lookupPath = (idOrKey) => '/rest/api/3/project/' + idOrKey;
const permissionsPath = (projectId) =>
    '/rest/api/3/mypermissions?projectId=' + projectId + '&permissions=BROWSE_PROJECTS,ADMINISTER_PROJECTS';

// GROUP-B's steps as the action describes them.
const STEP_B1 = Object.freeze({
    order: 1, stepId: 'B1', capabilityId: 'CAP-ND', capabilityName: 'Visual inspection',
    destructive: false, prerequisiteStepId: null
});
const STEP_P5 = Object.freeze({
    order: 2, stepId: 'P5', capabilityId: 'CAP-P5', capabilityName: 'Destructive testing',
    destructive: true, prerequisiteStepId: 'B1'
});

// The failed condition of a specimen that lacks the destructive P5 capability.
const MISSING_P5 = Object.freeze({
    code: 'missingCapabilities',
    missingCapabilityIds: ['CAP-P5'],
    missingCapabilities: [{ capabilityId: 'CAP-P5', name: 'Destructive testing' }]
});

// ---------------------------------------------------------------------------
// Payloads
// ---------------------------------------------------------------------------

/** A payload with the part Rovo adds in a Jira view: payload.context.jira. */
function inJira(jira, extra = {}) {
    return { ...extra, context: { cloudId: 'cloud-1', moduleKey: 'get-specimenbudget-project-status', jira } };
}

/** A payload from a work item view in project A, shaped like the Forge docs example (numeric projectId). */
function viewingA(extra = {}) {
    return inJira({
        url: 'https://example.atlassian.net/browse/SB-1',
        resourceType: 'issue',
        issueKey: 'SB-1',
        issueId: '10001',
        issueType: 'Task',
        issueTypeId: '10002',
        projectKey: 'SB',
        projectId: 10202
    }, extra);
}

// ---------------------------------------------------------------------------
// Fake Jira
// ---------------------------------------------------------------------------

/** A fetch-like Response that counts how often its body is read. */
function jsonResponse(status, body) {
    const response = {
        status,
        bodyReads: 0,
        async json() {
            response.bodyReads += 1;
            return body;
        }
    };
    return response;
}

/** A 200 Response whose body is not JSON. Like fetch, json() rejects with a message that quotes the body. */
function invalidJsonResponse() {
    return {
        status: 200,
        async json() {
            throw new SyntaxError('Unexpected token \'<\', "<html>' + SECRET_MESSAGE + '" is not valid JSON');
        }
    };
}

/** GET /rest/api/3/project/{idOrKey} as Jira answers it, including the project lead's account ID. */
function projectBody(project) {
    return {
        expand: 'description,lead,issueTypes,url,projectKeys,permissions,insight',
        self: 'https://example.atlassian.net/rest/api/3/project/' + project.id,
        id: project.id,
        key: project.key,
        name: project.name,
        description: 'Hardware test lab',
        lead: { accountId: LEAD_ACCOUNT_ID, accountType: 'atlassian', displayName: 'Project Lead', active: true },
        projectTypeKey: 'software',
        simplified: false,
        style: 'classic',
        isPrivate: false
    };
}

/** GET /rest/api/3/mypermissions as Jira answers it for the two permissions the checker asks about. */
function permissionsBody(canBrowse) {
    return {
        permissions: {
            BROWSE_PROJECTS: {
                id: '10', key: 'BROWSE_PROJECTS', name: 'Browse Projects', type: 'PROJECT', description: '',
                havePermission: canBrowse
            },
            ADMINISTER_PROJECTS: {
                id: '23', key: 'ADMINISTER_PROJECTS', name: 'Administer Projects', type: 'PROJECT', description: '',
                havePermission: false
            }
        }
    };
}

function findProject(idOrKey) {
    return PROJECTS.find((project) =>
        project.id === idOrKey || project.key === idOrKey || project.oldKeys.includes(idOrKey));
}

/**
 * A fake for asUser().requestJira. It records every request and answers from
 * the project table. A test can set:
 *   answer(url)  returns a response, throws, or returns undefined for the default answer;
 *   browse(id)   whether the user has Browse in the project with that ID.
 */
function createFakeJira() {
    const jira = {
        requests: [],
        answer: null,
        browse: () => true,
        async requestJira(requestPath, options) {
            jira.requests.push({ path: requestPath, options });
            const url = new URL(requestPath.value, 'https://example.atlassian.net');
            if (jira.answer) {
                const custom = await jira.answer(url);
                if (custom !== undefined) {
                    return custom;
                }
            }
            if (url.pathname === '/rest/api/3/mypermissions') {
                return jsonResponse(200, permissionsBody(jira.browse(url.searchParams.get('projectId'))));
            }
            const match = /^\/rest\/api\/3\/project\/([^/]+)$/.exec(url.pathname);
            if (match) {
                const project = findProject(match[1]);
                return project
                    ? jsonResponse(200, projectBody(project))
                    : jsonResponse(404, { errorMessages: ['No project could be found. ' + SECRET_MESSAGE] });
            }
            throw new Error('unexpected Jira request');
        },
        paths: () => jira.requests.map((request) => request.path.value)
    };
    return jira;
}

// ---------------------------------------------------------------------------
// Storage and harness
// ---------------------------------------------------------------------------

/**
 * Wraps the in-memory store and counts the calls to its three primitives.
 * afterNextGet(hook) runs a one-shot hook right after the next read, to
 * simulate a concurrent writer.
 */
function createSpyStore() {
    const memory = createInMemoryStateStore();
    const calls = { get: 0, createIfAbsent: 0, setIfVersion: 0 };
    const readKeys = [];
    let hookAfterNextGet = null;
    const store = {
        async get(key) {
            calls.get += 1;
            readKeys.push(key);
            const record = await memory.get(key);
            const hook = hookAfterNextGet;
            hookAfterNextGet = null;
            if (hook) {
                await hook();
            }
            return record;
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
    return {
        memory,
        store,
        calls,
        readKeys,
        afterNextGet(hook) {
            hookAfterNextGet = hook;
        },
        reset() {
            calls.get = 0;
            calls.createIfAbsent = 0;
            calls.setIfVersion = 0;
            readKeys.length = 0;
        }
    };
}

/** Project B: the demo dataset with one renamed specimen, and GROUP-B's steps stored as [P5, B1]. */
function datasetForB() {
    const { specimens, capabilities, groups, requirements } = demoData;
    const dataset = JSON.parse(JSON.stringify({ specimens, capabilities, groups, requirements }));
    dataset.specimens.find((specimen) => specimen.specimenId === 'SP-003').name = PROJECT_B_MARKER;
    dataset.groups.find((group) => group.groupId === 'GROUP-B').steps.reverse();
    return dataset;
}

/**
 * The test harness, called `h` in the tests: one spy store holding project A
 * (the demo data, through the real register) and project B, the real
 * repository over it, a fake Jira and the action under test. Only requestJira
 * and the repository are injected, so the real permission checker and the
 * default SB_ROVO logger run. console.error is silenced and captured.
 */
async function setup(t) {
    const consoleError = t.mock.method(console, 'error', () => {});
    const spy = createSpyStore();
    const repository = createProjectRepository(spy.store);
    const register = createSpecimenRegister(repository);
    assert.deepEqual(await register.initializeDemoProject(PROJECT_A.id), { status: 'initialized', version: 1 });
    assert.equal((await repository.createState(PROJECT_B.id, { dataset: datasetForB(), allocationPlan: NO_PLAN })).created, true);
    const jira = createFakeJira();
    const actionWith = (dependencies = {}) =>
        createProjectStatusAction({ requestJira: jira.requestJira, repository, ...dependencies });

    const h = {
        spy,
        repository,
        register,
        jira,
        consoleError,
        actionWith,
        action: actionWith(),
        // An operator's recovery service on the same store, for setting up scenarios.
        recovery: createSpecimenRecovery(repository, async () => true),
        // Every project's stored record exactly as the store holds it (a fresh JSON copy).
        raw: () => PROJECTS.map((project) => spy.memory.peekRaw(storageKeyFor(project.id))),
        logs: () => logEntries(consoleError),
        reset() {
            spy.reset();
            jira.requests.length = 0;
            consoleError.mock.resetCalls();
        },

        /** Calls the action once as the signed-in user of CONTEXT. See runWithContext. */
        run(payload, action = h.action) {
            return h.runWithContext(payload, CONTEXT, action);
        },

        /**
         * Calls the action once with exactly this context (undefined included)
         * and checks what must hold in EVERY scenario: no writes, at most one
         * storage read, every stored record unchanged, route-built GET requests,
         * one data version, and no account ID, thrown message or Jira project ID
         * in the result or the log lines.
         */
        async runWithContext(payload, context, action = h.action) {
            h.reset();
            const before = h.raw();
            const result = await action(payload, context);
            assertReadOnly(h, before);
            assertRequestsBuiltWithRoute(jira);
            assertOneVersion(result);
            assertNoSecrets(result, 'result');
            consoleError.mock.calls.forEach((call) => assertNoSecrets(call.arguments, 'log line'));
            return result;
        },

        /** Calls the action once and checks that it rejects with `expected` itself, unlogged, before storage. */
        async runRejecting(payload, expected, action = h.action) {
            h.reset();
            const before = h.raw();
            await assert.rejects(action(payload, CONTEXT), (error) => error === expected);
            assertReadOnly(h, before);
            assert.equal(spy.calls.get, 0);
            assert.equal(consoleError.mock.callCount(), 0);
        }
    };
    spy.reset();
    return h;
}

/** Project A at version 2 with SP-001 quarantined: no complete allocation exists. */
async function quarantineSp001(h) {
    assert.deepEqual(await h.recovery.quarantineSpecimen(PROJECT_A.id, { specimenId: 'SP-001', basedOnVersion: 1 }),
        { status: 'quarantined', specimenId: 'SP-001', version: 2 });
}

// ---------------------------------------------------------------------------
// Assertions and lookups
// ---------------------------------------------------------------------------

function assertReadOnly(h, before) {
    assert.equal(h.spy.calls.createIfAbsent, 0, 'createIfAbsent was called');
    assert.equal(h.spy.calls.setIfVersion, 0, 'setIfVersion was called');
    assert.ok(h.spy.calls.get <= 1, 'storage was read ' + h.spy.calls.get + ' times');
    assert.deepEqual(h.raw(), before);
}

function assertRequestsBuiltWithRoute(jira) {
    jira.requests.forEach(({ path: requestPath, options }) => {
        assert.equal(Object.getPrototypeOf(requestPath), ROUTE_PROTOTYPE);
        assert.deepEqual(options, REQUEST_OPTIONS);
    });
}

function assertOneVersion(result) {
    if (result.status !== 'ok') {
        return;
    }
    assert.equal(result.allocationPreview.basedOnVersion, result.dataVersion);
    if (result.recovery !== null) {
        assert.equal(result.recovery.basedOnVersion, result.dataVersion);
    }
}

function assertNoSecrets(value, label) {
    const text = JSON.stringify(value);
    NEVER_RETURNED.forEach((secret) => assert.equal(text.includes(secret), false, label + ' contains ' + secret));
}

/** A refusal has exactly a status, a short message and, for some statuses, the project's key and name. */
function assertRefusal(result, status, project = null, label = status) {
    assert.deepEqual(Object.keys(result), project ? ['status', 'message', 'project'] : ['status', 'message'], label);
    assert.equal(result.status, status, label);
    assert.equal(typeof result.message, 'string', label);
    assert.ok(result.message.length > 0 && result.message.length <= 200, label);
    if (project) {
        assert.deepEqual(result.project, { key: project.key, name: project.name }, label);
    }
}

/** Checks the format of every captured log line and returns the JSON entry of each. */
function logEntries(consoleError) {
    return consoleError.mock.calls.map((call) => {
        assert.equal(call.arguments.length, 1);
        const [line] = call.arguments;
        assert.equal(typeof line, 'string');
        assert.ok(line.startsWith(LOG_TAG), line);
        const entry = JSON.parse(line.slice(LOG_TAG.length));
        assert.deepEqual(Object.keys(entry), ['stage', 'errorName', 'code', 'httpStatus']);
        return entry;
    });
}

const specimen = (result, specimenId) => result.specimens.find((item) => item.specimenId === specimenId);
const testGroup = (result, groupId) => result.testGroups.find((group) => group.groupId === groupId);

/** A step as a recovery option lists it: without the capability ID. */
function recoveryStep({ order, stepId, capabilityName, destructive, prerequisiteStepId }) {
    return { order, stepId, capabilityName, destructive, prerequisiteStepId };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('projectStatusAction: successful retrieval', () => {
    it('resolves the project from the Jira context, the action input or both, and reads it by its canonical ID', async (t) => {
        const h = await setup(t);
        const docsShaped = viewingA({ contextToken: 'opaque-platform-token' });
        docsShaped.context.userAccess = { enabled: true, hasAccess: true };

        // [label, payload, the identifiers Jira is asked about, in order]
        const cases = [
            ['the Jira context only, with a string project ID', inJira({ projectId: '10202' }), ['10202']],
            ['the Jira context as in the Forge docs, with extra platform keys', docsShaped, ['10202', 'SB']],
            ['the action input only', { projectKey: 'SB' }, ['SB']],
            ['an input and a context that name the same project',
                inJira({ projectId: '10202', projectKey: 'SB' }, { projectKey: 'SB' }), ['10202', 'SB']],
            ['a lowercase input with spaces', { projectKey: '  sb ' }, ['SB']],
            ['a numeric context project ID', inJira({ projectId: 10202 }), ['10202']],
            ['an old project key that Jira resolves to the same project',
                inJira({ projectId: '10202' }, { projectKey: 'oldsb' }), ['10202', 'OLDSB']]
        ];
        for (const [label, payload, identifiers] of cases) {
            const result = await h.run(payload);
            assert.equal(result.status, 'ok', label);
            // The key and name come from Jira, even when an old key was given.
            assert.deepEqual(result.project, { key: 'SB', name: 'Specimen Budget' }, label);
            assert.equal(result.dataVersion, 1, label);
            // Each distinct identifier is looked up once. The permission check and
            // the storage read then use the canonical ID that Jira returned.
            assert.deepEqual(h.jira.paths(), [...identifiers.map(lookupPath), permissionsPath(PROJECT_A.id)], label);
            assert.deepEqual(h.spy.readKeys, [storageKeyFor(PROJECT_A.id)], label);
            assert.deepEqual(h.logs(), [], label);
        }
    });

    it('returns the stored specimens, ordered steps, pending requirements and a validated feasible preview', async (t) => {
        const h = await setup(t);
        const result = await h.run(viewingA());

        assert.deepEqual(Object.keys(result), ['status', 'project', 'dataVersion', 'specimens', 'testGroups',
            'pendingRequirements', 'savedAllocation', 'allocationPreview', 'recovery', 'notes']);
        assert.equal(result.status, 'ok');
        assert.deepEqual(result.project, { key: 'SB', name: 'Specimen Budget' });
        assert.equal(result.dataVersion, 1);

        // Specimens, with their flags exactly as stored.
        assert.deepEqual(result.specimens.map((item) => item.specimenId), ['SP-001', 'SP-002', 'SP-003', 'SP-004', 'SP-005']);
        assert.deepEqual(specimen(result, 'SP-001'), {
            specimenId: 'SP-001', name: 'Specimen 001', revision: 1,
            available: true, quarantined: false, protectedReserve: false, reserveAuthorized: false,
            capabilities: [
                { capabilityId: 'CAP-ND', name: 'Visual inspection', destructive: false },
                { capabilityId: 'CAP-P5', name: 'Destructive testing', destructive: true }
            ]
        });
        assert.deepEqual(specimen(result, 'SP-004'), {
            specimenId: 'SP-004', name: 'Specimen 004 (Protected Reserve)', revision: 1,
            available: true, quarantined: false, protectedReserve: true, reserveAuthorized: false,
            capabilities: [
                { capabilityId: 'CAP-ND', name: 'Visual inspection', destructive: false },
                { capabilityId: 'CAP-P5', name: 'Destructive testing', destructive: true }
            ]
        });

        // Test groups with their ordered steps, prerequisites and requirements.
        assert.deepEqual(result.testGroups.map((group) => group.groupId), ['GROUP-A', 'GROUP-B', 'GROUP-C', 'GROUP-D']);
        assert.deepEqual(testGroup(result, 'GROUP-B'), {
            groupId: 'GROUP-B',
            name: 'Group B (P5)',
            requiredRevision: 1,
            steps: [STEP_B1, STEP_P5],
            requirements: [{ requirementId: 'REQ-2', status: 'pending' }]
        });
        assert.deepEqual(result.pendingRequirements, [
            { requirementId: 'REQ-1', groupId: 'GROUP-A' },
            { requirementId: 'REQ-2', groupId: 'GROUP-B' },
            { requirementId: 'REQ-3', groupId: 'GROUP-C' },
            { requirementId: 'REQ-4', groupId: 'GROUP-D' }
        ]);

        // Nothing is saved yet. The preview is exactly what the real register computes.
        assert.deepEqual(result.savedAllocation, { saved: false });
        const expected = await h.register.generateAllocation(PROJECT_A.id);
        assert.equal(expected.status, 'feasible');
        assert.deepEqual(result.allocationPreview, {
            saved: false,
            status: 'feasible',
            basedOnVersion: 1,
            assignments: expected.plan.assignments.map((assignment) => ({ ...assignment })),
            reserveUsedCount: 0,
            independentValidation: { valid: true, errorCodes: [] }
        });
        assert.deepEqual(result.allocationPreview.assignments.find((assignment) => assignment.groupId === 'GROUP-B'),
            { groupId: 'GROUP-B', specimenId: 'SP-001', specimenRevision: 1 });
        assert.equal(result.recovery, null);

        // The fixed notes the agent relies on.
        assert.equal(result.notes.length, 4);
        assert.match(result.notes[0], /saved earlier by a project administrator/);
        assert.match(result.notes[0], /data version 1 and is not saved/);
        assert.match(result.notes[1], /does not authorize destructive testing/);
        assert.match(result.notes[2], /from scratch, and evidence is never transferred between specimens/);
        assert.match(result.notes[3], /read-only/);
    });

    it('returns the named project\'s own data, with each group\'s steps sorted by order', async (t) => {
        const h = await setup(t);
        const result = await h.run({ projectKey: 'OTHER' });

        assert.equal(result.status, 'ok');
        assert.deepEqual(result.project, { key: 'OTHER', name: 'Other lab' });
        assert.equal(specimen(result, 'SP-003').name, PROJECT_B_MARKER);
        // Project B stores GROUP-B's steps as [P5, B1]. The answer lists them in order.
        const storedGroupB = h.spy.memory.peekRaw(storageKeyFor(PROJECT_B.id)).dataset.groups
            .find((group) => group.groupId === 'GROUP-B');
        assert.deepEqual(storedGroupB.steps.map((step) => step.stepId), ['P5', 'B1']);
        assert.deepEqual(testGroup(result, 'GROUP-B').steps, [STEP_B1, STEP_P5]);
        assert.deepEqual(h.jira.paths(), [lookupPath('OTHER'), permissionsPath(PROJECT_B.id)]);
        assert.deepEqual(h.spy.readKeys, [storageKeyFor(PROJECT_B.id)]);
    });

    it('reports a saved allocation separately from the fresh, unsaved preview', async (t) => {
        const h = await setup(t);
        const proposal = await h.register.generateAllocation(PROJECT_A.id);
        assert.deepEqual(await h.register.saveAllocation(PROJECT_A.id, proposal), { status: 'saved', version: 2 });

        const result = await h.run({ projectKey: 'SB' });
        assert.equal(result.dataVersion, 2);
        assert.deepEqual(result.savedAllocation, {
            saved: true,
            basedOnVersion: 1,
            reserveUsedCount: 0,
            assignments: proposal.plan.assignments.map((assignment) => ({ ...assignment }))
        });
        assert.equal(result.allocationPreview.saved, false);
        assert.equal(result.allocationPreview.status, 'feasible');
        assert.equal(result.allocationPreview.basedOnVersion, 2);
        assert.match(result.notes[0], /data version 2 and is not saved/);
    });
});

describe('projectStatusAction: missing identity', () => {
    it('refuses a call without an authenticated principal before any Jira or storage call', async (t) => {
        const h = await setup(t);
        // Identity claims in the payload, including a principal, must not help.
        const spoofed = inJira({ projectId: '10202', projectKey: 'SB', accountId: PRINCIPAL_ACCOUNT_ID }, {
            projectKey: 'SB',
            accountId: PRINCIPAL_ACCOUNT_ID,
            principal: { accountId: PRINCIPAL_ACCOUNT_ID }
        });
        spoofed.context.accountId = PRINCIPAL_ACCOUNT_ID;
        spoofed.context.principal = { accountId: PRINCIPAL_ACCOUNT_ID };

        const contexts = [
            undefined, null, PRINCIPAL_ACCOUNT_ID, {},
            { principal: null }, { principal: PRINCIPAL_ACCOUNT_ID }, { principal: {} },
            { principal: { accountId: '' } }, { principal: { accountId: '   ' } }, { principal: { accountId: 42 } },
            // The resolver-style top-level accountId is not the action's principal.
            { accountId: PRINCIPAL_ACCOUNT_ID }
        ];
        for (const context of contexts) {
            const label = inspect(context);
            assertRefusal(await h.runWithContext(spoofed, context), 'authentication-required', null, label);
            assert.equal(h.jira.requests.length, 0, label);
            assert.equal(h.spy.calls.get, 0, label);
        }
    });
});

describe('projectStatusAction: project identifiers', () => {
    it('asks for a project key when the payload names no project, without any call', async (t) => {
        const h = await setup(t);
        const payloads = [
            undefined, null, {}, 'SB', ['SB'], 10202,
            // A payload-level project ID or another field name is not an identifier.
            { projectId: '10202' },
            { project: 'SB', key: 'SB', projectIdOrKey: 'SB' },
            // Inherited, not own.
            Object.create({ projectKey: 'SB' }),
            { context: null }, { context: 'SB' }, { context: {} },
            // Not under context.jira.
            { context: { projectId: '10202', projectKey: 'SB' } },
            { context: { jira: null } }, { context: { jira: ['SB'] } }, { context: { jira: {} } },
            { context: { jira: { projectId: null, projectKey: null } } },
            // An empty or blank input counts as absent.
            { projectKey: null }, { projectKey: '' }, { projectKey: ' \t\n ' }
        ];
        for (const payload of payloads) {
            const label = inspect(payload);
            assertRefusal(await h.run(payload), 'project-key-required', null, label);
            assert.equal(h.jira.requests.length, 0, label);
            assert.equal(h.spy.calls.get, 0, label);
        }
    });

    it('treats an empty or blank action input as absent when the Jira context names the project', async (t) => {
        const h = await setup(t);
        for (const projectKey of ['', '   ', '\t\n', null, undefined]) {
            const label = inspect(projectKey);
            const result = await h.run(inJira({ projectId: '10202' }, { projectKey }));
            assert.equal(result.status, 'ok', label);
            assert.deepEqual(h.jira.paths(), [lookupPath('10202'), permissionsPath('10202')], label);
        }
    });

    it('refuses malformed identifiers before any Jira or storage call', async (t) => {
        const h = await setup(t);
        // '\u017Fb' is "ſb": uppercased first, it would become the valid key "SB".
        const invalidInputKeys = ['SB DEMO', 'SB-DEMO', '../10203', 'a?b', '10203', 'S\u00C4B', '\u017Fb',
            'A' + 'B'.repeat(299), 'S', 123, {}, ['SB'], true];
        for (const projectKey of invalidInputKeys) {
            const label = inspect(projectKey);
            // A valid Jira context does not rescue a malformed input.
            assertRefusal(await h.run(inJira({ projectId: '10202' }, { projectKey })), 'invalid-project-key', null, label);
            assert.equal(h.jira.requests.length, 0, label);
            assert.equal(h.spy.calls.get, 0, label);
        }

        const invalidContextIds = ['0123', 'abc', '', ' 10202', '10202/../10203', -1, 0, 1.5, 1e21, NaN, {}, true];
        for (const projectId of invalidContextIds) {
            const label = inspect(projectId);
            assertRefusal(await h.run(inJira({ projectId }, { projectKey: 'SB' })), 'invalid-context', null, label);
            assert.equal(h.jira.requests.length, 0, label);
            assert.equal(h.spy.calls.get, 0, label);
        }

        for (const projectKey of ['bad key', '', 'SB-1', 10202]) {
            const label = inspect(projectKey);
            assertRefusal(await h.run(inJira({ projectId: '10202', projectKey })), 'invalid-context', null, label);
            assert.equal(h.jira.requests.length, 0, label);
            assert.equal(h.spy.calls.get, 0, label);
        }
    });
});

describe('projectStatusAction: Jira lookups and permissions', () => {
    it('answers project-not-found for a 404, without logging, reading the body or checking permissions', async (t) => {
        const h = await setup(t);
        let notFound = null;
        h.jira.answer = (url) => {
            if (url.pathname === lookupPath('NOPE')) {
                notFound = jsonResponse(404, { errorMessages: [SECRET_MESSAGE] });
                return notFound;
            }
            return undefined;
        };

        assertRefusal(await h.run({ projectKey: 'nope' }), 'project-not-found');
        assert.deepEqual(h.jira.paths(), [lookupPath('NOPE')]);
        assert.equal(notFound.bodyReads, 0);
        assert.equal(h.spy.calls.get, 0);
        assert.deepEqual(h.logs(), []);

        // An unknown input is not dropped in favour of the project being viewed.
        assertRefusal(await h.run(inJira({ projectId: '10202' }, { projectKey: 'NOPE' })), 'project-not-found');
        assert.deepEqual(h.jira.paths(), [lookupPath('10202'), lookupPath('NOPE')]);
        assert.equal(h.spy.calls.get, 0);
        assert.deepEqual(h.logs(), []);
    });

    it('fails closed, with one sanitized SB_ROVO line, when a project lookup answer cannot be used', async (t) => {
        const h = await setup(t);
        const badBody = { errorName: null, code: 'UNEXPECTED_RESPONSE_BODY', httpStatus: 200 };
        const withoutId = projectBody(PROJECT_A);
        delete withoutId.id;

        // [what is wrong, the lookup answer (or a throw), the log entry without its stage]
        const cases = [
            ['HTTP 401', () => jsonResponse(401, { errorMessages: [SECRET_MESSAGE] }),
                { errorName: null, code: 'UNEXPECTED_HTTP_STATUS', httpStatus: 401 }],
            ['HTTP 500', () => jsonResponse(500, { errorMessages: [SECRET_MESSAGE] }),
                { errorName: null, code: 'UNEXPECTED_HTTP_STATUS', httpStatus: 500 }],
            ['no response', () => null, { errorName: null, code: 'UNEXPECTED_HTTP_STATUS', httpStatus: null }],
            ['invalid JSON', () => invalidJsonResponse(), { errorName: null, code: 'INVALID_JSON', httpStatus: 200 }],
            ['a missing id', () => jsonResponse(200, withoutId), badBody],
            ['a numeric id', () => jsonResponse(200, { ...projectBody(PROJECT_A), id: 10202 }), badBody],
            ['a non-canonical id', () => jsonResponse(200, { ...projectBody(PROJECT_A), id: '010202' }), badBody],
            ['a lowercase key', () => jsonResponse(200, { ...projectBody(PROJECT_A), key: 'sb' }), badBody],
            ['a key with a space', () => jsonResponse(200, { ...projectBody(PROJECT_A), key: 'S B' }), badBody],
            ['an inherited id and key', () => jsonResponse(200, Object.create({ id: '10202', key: 'SB' })), badBody],
            ['a null body', () => jsonResponse(200, null), badBody],
            ['an array body', () => jsonResponse(200, [projectBody(PROJECT_A)]), badBody],
            ['a thrown error', () => {
                throw Object.assign(new Error('socket hang up ' + SECRET_MESSAGE), { code: 'ECONNRESET' });
            }, { errorName: 'Error', code: 'ECONNRESET', httpStatus: null }],
            ['a Forge proxy error', () => {
                throw new ProxyRequestError(502, 'PROXY_ERR');
            }, { errorName: 'PROXY_ERR', code: null, httpStatus: 502 }]
        ];
        for (const [label, answer, expected] of cases) {
            let lastResponse = null;
            h.jira.answer = (url) => {
                if (url.pathname.startsWith('/rest/api/3/project/')) {
                    lastResponse = answer();
                    return lastResponse;
                }
                return undefined;
            };
            assertRefusal(await h.run({ projectKey: 'SB' }), 'project-lookup-failed', null, label);
            // No permission check and no storage read.
            assert.deepEqual(h.jira.paths(), [lookupPath('SB')], label);
            assert.equal(h.spy.calls.get, 0, label);
            assert.deepEqual(h.logs(), [{ stage: 'project-lookup', ...expected }], label);
            if (lastResponse && Number.isInteger(lastResponse.bodyReads) && lastResponse.status !== 200) {
                // The body of a failed request is never read.
                assert.equal(lastResponse.bodyReads, 0, label);
            }
        }
    });

    it('refuses a user without Browse, through the real permission checker, before any storage read', async (t) => {
        const h = await setup(t);
        h.jira.browse = (projectId) => projectId !== PROJECT_A.id;
        // Permission claims in the payload change nothing.
        const payload = viewingA({ canBrowse: true, permissions: { BROWSE_PROJECTS: { havePermission: true } } });
        payload.context.jira.canBrowse = true;

        assertRefusal(await h.run(payload), 'forbidden', PROJECT_A);
        assert.deepEqual(h.jira.paths(), [lookupPath('10202'), lookupPath('SB'), permissionsPath('10202')]);
        assert.equal(h.spy.calls.get, 0);
        assert.deepEqual(h.logs(), []);

        // Only an explicit true grants Browse.
        const truthy = h.actionWith({
            permissionChecker: { async checkProjectPermissions() {
                return { canBrowse: 'true', canAdminister: true };
            } }
        });
        assertRefusal(await h.run({ projectKey: 'SB' }, truthy), 'forbidden', PROJECT_A);
        assert.equal(h.spy.calls.get, 0);
    });

    it('fails closed, with one sanitized SB_ROVO line, when the permission check fails', async (t) => {
        const h = await setup(t);

        // Jira answers mypermissions with HTTP 403, so the real checker throws PermissionCheckError.
        h.jira.answer = (url) => (url.pathname === '/rest/api/3/mypermissions'
            ? jsonResponse(403, { errorMessages: [SECRET_MESSAGE] })
            : undefined);
        assertRefusal(await h.run({ projectKey: 'SB' }), 'permission-check-failed');
        assert.deepEqual(h.consoleError.mock.calls.map((call) => call.arguments), [[
            'SB_ROVO {"stage":"permission-check","errorName":"PermissionCheckError",' +
            '"code":"PERMISSION_CHECK_FAILED","httpStatus":403}'
        ]]);
        assert.deepEqual(h.jira.paths(), [lookupPath('SB'), permissionsPath('10202')]);
        assert.equal(h.spy.calls.get, 0);

        // Other failures, through the real checker and through injected checkers.
        const checkedProjectIds = [];
        const checkerAnswering = (answer) => h.actionWith({
            permissionChecker: {
                async checkProjectPermissions(projectId) {
                    checkedProjectIds.push(projectId);
                    return answer();
                }
            }
        });
        const cases = [
            ['the mypermissions request throws', h.action, (url) => {
                if (url.pathname === '/rest/api/3/mypermissions') {
                    throw new Error('socket hang up ' + SECRET_MESSAGE);
                }
                return undefined;
            }, { errorName: 'Error', code: null, httpStatus: null }],
            ['the checker throws an error', checkerAnswering(() => {
                throw Object.assign(new Error(SECRET_MESSAGE), { code: 'ECONNRESET' });
            }), null, { errorName: 'Error', code: 'ECONNRESET', httpStatus: null }],
            ['the checker throws a string', checkerAnswering(() => {
                throw SECRET_MESSAGE;
            }), null, { errorName: null, code: null, httpStatus: null }],
            ['the checker returns null', checkerAnswering(() => null), null,
                { errorName: null, code: 'INVALID_PERMISSION_RESULT', httpStatus: null }],
            ['the checker returns true', checkerAnswering(() => true), null,
                { errorName: null, code: 'INVALID_PERMISSION_RESULT', httpStatus: null }]
        ];
        for (const [label, action, answer, expected] of cases) {
            h.jira.answer = answer;
            assertRefusal(await h.run({ projectKey: 'SB' }, action), 'permission-check-failed', null, label);
            assert.deepEqual(h.logs(), [{ stage: 'permission-check', ...expected }], label);
            assert.equal(h.spy.calls.get, 0, label);
        }
        // Each injected checker was asked exactly once, about the canonical project ID.
        assert.deepEqual(checkedProjectIds, [PROJECT_A.id, PROJECT_A.id, PROJECT_A.id, PROJECT_A.id]);
    });

    it('lets NEEDS_AUTHENTICATION_ERR from the lookup or the permission check through unchanged and unlogged', async (t) => {
        const h = await setup(t);
        const forgeError = new NeedsAuthenticationError(
            'Authentication required', 'atlassian-token-service-key', { isExpectedError: true });
        for (const authError of [forgeError, { name: 'NEEDS_AUTHENTICATION_ERR' }]) {
            // The project lookup needs the user's consent.
            h.jira.answer = () => {
                throw authError;
            };
            await h.runRejecting({ projectKey: 'SB' }, authError);
            assert.deepEqual(h.jira.paths(), [lookupPath('SB')]);

            // The real checker lets the error of its own request through.
            h.jira.answer = (url) => {
                if (url.pathname === '/rest/api/3/mypermissions') {
                    throw authError;
                }
                return undefined;
            };
            await h.runRejecting({ projectKey: 'SB' }, authError);
            assert.deepEqual(h.jira.paths(), [lookupPath('SB'), permissionsPath('10202')]);

            // An injected checker throws it itself.
            h.jira.answer = null;
            await h.runRejecting({ projectKey: 'SB' }, authError, h.actionWith({
                permissionChecker: { async checkProjectPermissions() {
                    throw authError;
                } }
            }));
        }
    });
});

describe('projectStatusAction: spoofed inputs', () => {
    it('refuses identifiers that name different projects, before the permission check and storage', async (t) => {
        const h = await setup(t);
        // [label, payload, the identifiers Jira is asked about before the conflict is found]
        const cases = [
            ['the input names project B while the user views project A',
                inJira({ projectId: 10202, projectKey: 'SB' }, { projectKey: 'other' }), ['10202', 'SB', 'OTHER']],
            ['the context project ID and key name different projects',
                inJira({ projectId: '10202', projectKey: 'OTHER' }), ['10202', 'OTHER']],
            ['the input names project A while the user views project B',
                inJira({ projectId: '10203' }, { projectKey: 'SB' }), ['10203', 'SB']]
        ];
        for (const [label, payload, identifiers] of cases) {
            const result = await h.run(payload);
            assertRefusal(result, 'conflicting-project', null, label);
            // No mypermissions request and no storage read.
            assert.deepEqual(h.jira.paths(), identifiers.map(lookupPath), label);
            assert.equal(h.spy.calls.get, 0, label);
            assert.deepEqual(h.logs(), [], label);
            // The message names neither project.
            ['SB', 'OTHER', PROJECT_A.name, PROJECT_B.name].forEach((name) =>
                assert.equal(result.message.includes(name), false, label));
        }
    });

    it('ignores every payload field other than the three identifiers', async (t) => {
        const h = await setup(t);
        const plain = await h.run(viewingA());
        assert.equal(plain.status, 'ok');

        const spoofed = viewingA({
            projectId: PROJECT_B.id,
            projectIdOrKey: 'OTHER',
            accountId: 'someone-else',
            isReserveAuthorized: true,
            canBrowse: true,
            canAdminister: true,
            confirmed: true,
            specimenId: 'SP-004',
            basedOnVersion: 1,
            plan: { status: 'feasible', assignments: [], reserveUsedCount: 0 },
            dataset: { specimens: [] }
        });
        spoofed.context.projectId = PROJECT_B.id;
        spoofed.context.accountId = 'someone-else';
        spoofed.context.userAccess = { enabled: true, hasAccess: true };
        spoofed.context.jira.canBrowse = true;
        spoofed.context.jira.isReserveAuthorized = true;

        const result = await h.run(spoofed);
        assert.deepEqual(result, plain);
        assert.deepEqual(h.jira.paths(), [lookupPath('10202'), lookupPath('SB'), permissionsPath('10202')]);
        assert.deepEqual(h.spy.readKeys, [storageKeyFor(PROJECT_A.id)]);
        assert.equal(specimen(result, 'SP-004').reserveAuthorized, false);
    });

    it('has no code path that calls Jira with the app\'s own credentials', () => {
        const source = fs.readFileSync(path.join(__dirname, 'projectStatusAction.js'), 'utf8');
        assert.equal(/asapp/i.test(source), false);
        // The one Jira transport, used for the lookup and the permission check.
        assert.match(source, /return api\.asUser\(\)\.requestJira\(path, options\);/);
    });
});

describe('projectStatusAction: uninitialized project', () => {
    it('answers not-initialized with the project key and name, and creates nothing', async (t) => {
        const h = await setup(t);
        const result = await h.run({ projectKey: 'EMPTY' });
        assertRefusal(result, 'not-initialized', PROJECT_C);
        assert.deepEqual(h.jira.paths(), [lookupPath('EMPTY'), permissionsPath(PROJECT_C.id)]);
        assert.deepEqual(h.spy.readKeys, [storageKeyFor(PROJECT_C.id)]);
        assert.equal(h.spy.memory.peekRaw(storageKeyFor(PROJECT_C.id)), undefined);
    });
});

describe('projectStatusAction: allocation feasibility and recovery', () => {
    it('explains an infeasible allocation with the engine\'s reasons and the recovery options, authorizing nothing', async (t) => {
        const h = await setup(t);
        await quarantineSp001(h);

        const result = await h.run(viewingA());
        assert.equal(result.status, 'ok');
        assert.equal(result.dataVersion, 2);
        assert.equal(specimen(result, 'SP-001').quarantined, true);
        assert.equal(specimen(result, 'SP-001').available, false);

        // The preview: no specimen can run GROUP-B, and only GROUP-B's reasons are listed.
        const preview = result.allocationPreview;
        assert.equal(preview.saved, false);
        assert.equal(preview.status, 'infeasible');
        assert.equal(preview.basedOnVersion, 2);
        assert.equal(preview.failureMode, 'no-eligible-specimen');
        assert.deepEqual(preview.groupsWithNoEligibleSpecimen, ['GROUP-B']);
        assert.equal(Object.hasOwn(preview, 'conflictingGroups'), false);
        assert.deepEqual(preview.ineligibleSpecimens, [
            { groupId: 'GROUP-B', specimenId: 'SP-001', failedConditions: [{ code: 'unavailable' }, { code: 'quarantined' }] },
            { groupId: 'GROUP-B', specimenId: 'SP-002', failedConditions: [MISSING_P5] },
            { groupId: 'GROUP-B', specimenId: 'SP-003', failedConditions: [MISSING_P5] },
            { groupId: 'GROUP-B', specimenId: 'SP-004', failedConditions: [{ code: 'unauthorizedProtectedReserve' }] },
            { groupId: 'GROUP-B', specimenId: 'SP-005', failedConditions: [MISSING_P5] }
        ]);

        // The recovery option: SP-004 for GROUP-B, which must run B1 and then the destructive P5.
        assert.deepEqual(result.recovery, {
            status: 'approval-required',
            basedOnVersion: 2,
            options: [{
                specimenId: 'SP-004',
                groupId: 'GROUP-B',
                requiredSteps: [recoveryStep(STEP_B1), recoveryStep(STEP_P5)]
            }]
        });
        // The same option the real recovery service offers.
        const offered = await h.recovery.previewRecovery(PROJECT_A.id);
        assert.deepEqual(result.recovery.options.map((option) => ({
            specimenId: option.specimenId,
            groupId: option.groupId,
            requiredStepIds: option.requiredSteps.map((step) => step.stepId)
        })), offered.options);

        // Nothing was authorized.
        assert.equal(specimen(result, 'SP-004').reserveAuthorized, false);
        const stored = h.spy.memory.peekRaw(storageKeyFor(PROJECT_A.id));
        assert.equal(stored.dataset.specimens.find((item) => item.specimenId === 'SP-004').isReserveAuthorized, false);
    });
});

describe('projectStatusAction: read-only, one data version', () => {
    it('describes the one version it read, even when another writer changes the project during the call', async (t) => {
        const h = await setup(t);
        await quarantineSp001(h);
        // The other writer works on the store directly, so the spy does not count it.
        const otherWriter = createSpecimenRecovery(createProjectRepository(h.spy.memory), async () => true);
        h.spy.afterNextGet(async () => {
            assert.deepEqual(await otherWriter.authorizeReserve(PROJECT_A.id,
                { specimenId: 'SP-004', basedOnVersion: 2, confirmed: true }),
            { status: 'authorized', specimenId: 'SP-004', version: 3 });
        });

        h.reset();
        const result = await h.action(inJira({ projectId: '10202' }), CONTEXT);
        assert.deepEqual(h.spy.calls, { get: 1, createIfAbsent: 0, setIfVersion: 0 });
        assert.equal(h.spy.memory.peekRaw(storageKeyFor(PROJECT_A.id)).version, 3);
        // Everything in the answer describes version 2.
        assert.equal(result.status, 'ok');
        assert.equal(result.dataVersion, 2);
        assert.equal(result.allocationPreview.status, 'infeasible');
        assert.equal(result.allocationPreview.basedOnVersion, 2);
        assert.equal(result.recovery.status, 'approval-required');
        assert.equal(result.recovery.basedOnVersion, 2);
        assert.equal(specimen(result, 'SP-004').reserveAuthorized, false);
        assert.match(result.notes[0], /data version 2 and is not saved/);

        // The next call reads afresh: nothing is cached between calls.
        const next = await h.run(inJira({ projectId: '10202' }));
        assert.equal(next.dataVersion, 3);
        assert.equal(specimen(next, 'SP-004').reserveAuthorized, true);
        assert.equal(next.allocationPreview.status, 'feasible');
        assert.deepEqual(next.allocationPreview.assignments.find((assignment) => assignment.groupId === 'GROUP-B'),
            { groupId: 'GROUP-B', specimenId: 'SP-004', specimenRevision: 1 });
        assert.equal(next.allocationPreview.reserveUsedCount, 1);
        assert.equal(next.recovery, null);
    });

    it('createSnapshotRepository serves one snapshot of one project and refuses every write', async (t) => {
        const h = await setup(t);
        const before = h.raw();
        const snapshot = await h.repository.getState(PROJECT_A.id);
        const readOnly = createSnapshotRepository(snapshot, PROJECT_A.id);
        const fault = (code) => (error) => error.name === 'ProjectStatusError' && error.code === code;

        assert.ok(Object.isFrozen(readOnly));
        assert.equal(await readOnly.getState(PROJECT_A.id), snapshot);
        await assert.rejects(readOnly.getState(PROJECT_B.id), fault('SNAPSHOT_PROJECT_MISMATCH'));
        await assert.rejects(readOnly.getState(10202), fault('SNAPSHOT_PROJECT_MISMATCH'));
        const contents = { dataset: snapshot.dataset, allocationPlan: NO_PLAN };
        await assert.rejects(readOnly.createState(PROJECT_A.id, contents), fault('READ_ONLY_SNAPSHOT'));
        await assert.rejects(readOnly.replaceState(PROJECT_A.id, 1, contents), fault('READ_ONLY_SNAPSHOT'));

        // The real services cannot write through it either.
        const register = createSpecimenRegister(readOnly);
        await assert.rejects(register.saveAllocation(PROJECT_A.id, await register.generateAllocation(PROJECT_A.id)),
            fault('READ_ONLY_SNAPSHOT'));
        const recovery = createSpecimenRecovery(readOnly, async () => true);
        await assert.rejects(recovery.quarantineSpecimen(PROJECT_A.id, { specimenId: 'SP-001', basedOnVersion: 1 }),
            fault('READ_ONLY_SNAPSHOT'));
        await assert.rejects(recovery.authorizeReserve(PROJECT_A.id,
            { specimenId: 'SP-004', basedOnVersion: 1, confirmed: true }), fault('READ_ONLY_SNAPSHOT'));

        // It only wraps a snapshot of the project it names.
        assert.throws(() => createSnapshotRepository(snapshot, PROJECT_B.id), TypeError);
        assert.throws(() => createSnapshotRepository(snapshot, '0123'), TypeError);
        assert.throws(() => createSnapshotRepository(null, PROJECT_A.id), TypeError);
        assert.throws(() => createSnapshotRepository({ ...snapshot, version: 0 }, PROJECT_A.id), TypeError);

        assert.equal(h.spy.calls.createIfAbsent, 0);
        assert.equal(h.spy.calls.setIfVersion, 0);
        assert.deepEqual(h.raw(), before);
    });

    it('refuses injected dependencies of the wrong type, and builds no production default up front', () => {
        assert.throws(() => createProjectStatusAction('dependencies'), TypeError);
        assert.throws(() => createProjectStatusAction({ requestJira: 'requestJira' }), TypeError);
        assert.throws(() => createProjectStatusAction({ permissionChecker: {} }), TypeError);
        assert.throws(() => createProjectStatusAction({ repository: {} }), TypeError);
        assert.throws(() => createProjectStatusAction({ logFailure: 1 }), TypeError);
        // Outside Forge, creating the production action touches neither Jira nor storage.
        assert.equal(typeof createProjectStatusAction(), 'function');
    });
});

describe('projectStatusAction: handler', () => {
    it('answers without a principal outside Forge, before any Forge runtime, Jira or storage access', async (t) => {
        const consoleError = t.mock.method(console, 'error', () => {});
        const asUser = t.mock.method(forgeApi, 'asUser', () => {
            throw new Error('asUser() must not be called');
        });
        const entity = t.mock.method(kvs, 'entity', () => {
            throw new Error('storage must not be used');
        });
        const transact = t.mock.method(kvs, 'transact', () => {
            throw new Error('storage must not be used');
        });
        const payload = {
            projectKey: 'SB',
            accountId: PRINCIPAL_ACCOUNT_ID,
            context: { principal: { accountId: PRINCIPAL_ACCOUNT_ID }, jira: { projectId: 10202, projectKey: 'SB' } }
        };

        for (const context of [undefined, {}, { principal: {} }, { principal: { accountId: '' } }]) {
            const result = await handler(payload, context);
            assertRefusal(result, 'authentication-required', null, inspect(context));
            assertNoSecrets(result, 'result');
        }
        // With a principal but no identifier, the agent is told to ask for a key.
        assertRefusal(await handler({}, CONTEXT), 'project-key-required');

        assert.equal(asUser.mock.callCount(), 0);
        assert.equal(entity.mock.callCount(), 0);
        assert.equal(transact.mock.callCount(), 0);
        assert.equal(consoleError.mock.callCount(), 0);
    });

    it('passes NEEDS_AUTHENTICATION_ERR from api.asUser().requestJira through the error wrapper unchanged', async (t) => {
        const consoleError = t.mock.method(console, 'error', () => {});
        const entity = t.mock.method(kvs, 'entity', () => {
            throw new Error('storage must not be used');
        });
        const authError = new NeedsAuthenticationError(
            'Authentication required', 'atlassian-token-service-key', { isExpectedError: true });
        const jira = createFakeJira();
        const asUser = t.mock.method(forgeApi, 'asUser', () => ({ requestJira: jira.requestJira }));

        // The project lookup needs the user's consent.
        jira.answer = () => {
            throw authError;
        };
        await assert.rejects(handler({ projectKey: 'SB' }, CONTEXT), (error) => error === authError);
        assert.deepEqual(jira.paths(), [lookupPath('SB')]);

        // The lookup works, and the permission check needs consent.
        jira.requests.length = 0;
        jira.answer = (url) => {
            if (url.pathname === '/rest/api/3/mypermissions') {
                throw authError;
            }
            return undefined;
        };
        await assert.rejects(handler({ projectKey: 'SB' }, CONTEXT), (error) => error === authError);
        assert.deepEqual(jira.paths(), [lookupPath('SB'), permissionsPath('10202')]);

        // api.asUser() was called once per request. Nothing was logged or read.
        assert.equal(asUser.mock.callCount(), 3);
        assert.equal(entity.mock.callCount(), 0);
        assert.equal(consoleError.mock.callCount(), 0);
    });

    it('runs the production wiring: api.asUser() for both Jira calls and one read of the Forge entity store', async (t) => {
        const consoleError = t.mock.method(console, 'error', () => {});
        // The entity store client is replaced by one over an in-memory store that
        // the real register loaded with the demo data.
        const memory = createInMemoryStateStore();
        assert.deepEqual(await createSpecimenRegister(createProjectRepository(memory)).initializeDemoProject(PROJECT_A.id),
            { status: 'initialized', version: 1 });
        const entityNames = [];
        const readKeys = [];
        t.mock.method(kvs, 'entity', (name) => {
            entityNames.push(name);
            return {
                async get(key) {
                    readKeys.push(key);
                    return memory.get(key);
                },
                async set() {
                    throw new Error('the action must not write');
                }
            };
        });
        const transact = t.mock.method(kvs, 'transact', () => {
            throw new Error('the action must not write');
        });
        const jira = createFakeJira();
        const asUser = t.mock.method(forgeApi, 'asUser', () => ({ requestJira: jira.requestJira }));

        const result = await handler({ projectKey: 'sb' }, CONTEXT);
        assert.equal(result.status, 'ok');
        assert.deepEqual(result.project, { key: 'SB', name: 'Specimen Budget' });
        assert.equal(result.dataVersion, 1);
        assert.equal(result.allocationPreview.status, 'feasible');
        assertNoSecrets(result, 'result');
        assert.deepEqual(jira.paths(), [lookupPath('SB'), permissionsPath('10202')]);
        assert.equal(asUser.mock.callCount(), 2);
        assert.deepEqual(entityNames, ['specimenbudget-state']);
        assert.deepEqual(readKeys, [storageKeyFor(PROJECT_A.id)]);
        assert.equal(transact.mock.callCount(), 0);
        assert.equal(consoleError.mock.callCount(), 0);

        // A malformed stored record is answered by the error wrapper, never repaired.
        const corrupt = {
            schemaVersion: 1,
            version: 3,
            projectId: PROJECT_A.id,
            dataset: { specimens: 'not a list' },
            allocationPlan: { kind: 'none' }
        };
        memory.putRaw(storageKeyFor(PROJECT_A.id), corrupt);
        const malformed = await handler({ projectKey: 'SB' }, CONTEXT);
        assert.deepEqual(Object.keys(malformed), ['status', 'message']);
        assert.equal(malformed.status, 'malformed-state');
        assert.deepEqual(consoleError.mock.calls.map((call) => call.arguments), [[
            'SB_DASHBOARD {"functionKey":"rovo:getProjectStatus","errorName":"MalformedStateError",' +
            '"code":"MALFORMED_STATE","httpStatus":null}'
        ]]);
        assert.deepEqual(memory.peekRaw(storageKeyFor(PROJECT_A.id)), corrupt);
        assert.equal(transact.mock.callCount(), 0);
    });
});

// ---------------------------------------------------------------------------
// Safe error reporting: constants, fakes and assertions
// ---------------------------------------------------------------------------

// Distinctive fake sensitive strings. Each one stands for text that must never
// reach the agent: an exception message caught by the engine, a validator
// message, a token in nested details, an error cause, a code outside the
// validator's code table, a recovery error, a status the action does not know
// and a stack frame with a file path.
const LEAK_ENGINE = 'SB-LEAK-ENGINE-7d41c9';
const LEAK_VALIDATOR = 'SB-LEAK-VALIDATOR-2be8f0';
const LEAK_NESTED_TOKEN = 'SB-LEAK-NESTED-TOKEN-xoxp-5521';
const LEAK_CAUSE = 'SB-LEAK-CAUSE-91aa3e';
const LEAK_UNKNOWN_CODE = 'SB-LEAK-UNKNOWN-CODE-04fd';
const LEAK_RECOVERY = 'SB-LEAK-RECOVERY-6c2d77';
const LEAK_UNKNOWN_STATUS = 'SB-LEAK-UNKNOWN-STATUS-a81f';
const LEAK_STACK_FRAME = 'at leakFn (C:\\SB-LEAK-PATH\\secret.js:13:37)';
const LEAKS = Object.freeze([LEAK_ENGINE, LEAK_VALIDATOR, LEAK_NESTED_TOKEN, LEAK_CAUSE, LEAK_UNKNOWN_CODE,
    LEAK_RECOVERY, LEAK_UNKNOWN_STATUS, LEAK_STACK_FRAME]);

// The fixed messages of the two error statuses, exactly as the agent receives them.
const INVALID_INPUT_MESSAGE =
    'SpecimenBudget could not check the stored project data, so no allocation result is available. ' +
    'A project administrator should review the data on the SpecimenBudget project page.';
const VALIDATION_FAILED_MESSAGE =
    'The independent validator rejected the computed allocation, so no allocation result is available. ' +
    'The error codes name the checks that failed.';
const FIXED_MESSAGES = Object.freeze({
    'invalid-input': INVALID_INPUT_MESSAGE,
    'validation-failed': VALIDATION_FAILED_MESSAGE
});

/** A stack as V8 writes it: the message, then one indented "at ..." line per frame. */
function leakyStack(message) {
    return 'Error: ' + message + '\n    ' + LEAK_STACK_FRAME;
}

/** The text of the engine's last-resort branch for an exception with this message and a stack frame. */
function engineInternalError(leak) {
    return 'Unexpected internal error while solving the allocation: ' + leak + '\n    ' + LEAK_STACK_FRAME;
}

/** The error of the validator's last-resort branch for an exception with this message, plus a stack. */
function validatorInternalError(leak) {
    return {
        code: 'validatorInternalError',
        message: 'Unexpected internal error while validating the allocation: ' + leak + '\n    ' + LEAK_STACK_FRAME,
        stack: leakyStack(leak)
    };
}

/**
 * Asserts that `value`, serialized to JSON like the answer the agent receives,
 * holds none of the fake sensitive strings, no "SB-LEAK" marker at all, no
 * stack or cause field and no stack frame line.
 */
function assertNoLeaks(value, label = 'result') {
    const text = JSON.stringify(value);
    LEAKS.forEach((leak) => {
        assert.equal(text.includes(leak), false, label + ' contains ' + leak);
        // JSON doubles every backslash, so the stack frame is also looked for in its escaped form.
        assert.equal(text.includes(JSON.stringify(leak).slice(1, -1)), false, label + ' contains ' + leak);
    });
    assert.equal(text.includes('SB-LEAK'), false, label + ' contains SB-LEAK');
    assert.equal(text.includes('"stack"'), false, label + ' contains a stack field');
    assert.equal(text.includes('"cause"'), false, label + ' contains a cause field');
    // A newline, spaces and "at " start a stack frame line. JSON writes the newline as \n.
    assert.doesNotMatch(text, /(\n|\\n) +at /, label + ' contains a stack frame line');
}

/** Matches a ProjectStatusError with this code. */
function projectStatusFault(code) {
    return (error) => error.name === 'ProjectStatusError' && error.code === code;
}

/**
 * A createRegister for the action. Its generateAllocation() reads the snapshot
 * through the repository the action gave it and returns answer(snapshot), so
 * the result uses the snapshot's version. The repositories it was given are
 * kept in factory.repositories.
 */
function registerAnswering(answer) {
    const factory = (repository) => {
        factory.repositories.push(repository);
        return {
            async generateAllocation(projectId) {
                return answer(await repository.getState(projectId));
            }
        };
    };
    factory.repositories = [];
    return factory;
}

/** The same for createRecovery and previewRecovery(). Each call's arguments are kept in factory.calls. */
function recoveryAnswering(answer) {
    const factory = (repository, canAccess) => {
        factory.calls.push({ repository, canAccess });
        return {
            async previewRecovery(projectId) {
                return answer(await repository.getState(projectId));
            }
        };
    };
    factory.calls = [];
    return factory;
}

/** Checks that a service factory got the read-only snapshot repository of project A, not the real one. */
async function assertSnapshotRepository(h, repository) {
    assert.notEqual(repository, h.repository);
    await assert.rejects(repository.replaceState(PROJECT_A.id, 1, {}), projectStatusFault('READ_ONLY_SNAPSHOT'));
    await assert.rejects(repository.getState(PROJECT_B.id), projectStatusFault('SNAPSHOT_PROJECT_MISMATCH'));
}

describe('projectStatusAction: safe error reporting', () => {
    it('answers an invalid-input preview with the fixed message and allowlisted codes only', async (t) => {
        const h = await setup(t);
        const errors = [
            // The engine's last-resort branch and its dataset checks quote exception messages.
            engineInternalError(LEAK_ENGINE),
            'specimens[0] ("SP-001"): ' + LEAK_ENGINE,
            {
                code: 'invalidDatasetShape',
                message: LEAK_VALIDATOR,
                stack: leakyStack(LEAK_VALIDATOR),
                details: { token: LEAK_NESTED_TOKEN },
                cause: new Error(LEAK_CAUSE)
            },
            { code: LEAK_UNKNOWN_CODE, message: LEAK_UNKNOWN_CODE },
            null,
            42,
            // A nested list is not a plain object, so even an allowlisted code in it is ignored.
            [{ code: 'unknownSpecimen', message: LEAK_NESTED_TOKEN }],
            // A code behind a throwing getter is skipped, and the call still succeeds.
            {
                get code() {
                    throw new Error(LEAK_CAUSE);
                }
            }
        ];
        const createRegister = registerAnswering((snapshot) =>
            ({ status: 'invalid-input', basedOnVersion: snapshot.version, errors }));

        const result = await h.run(viewingA(), h.actionWith({ createRegister }));
        assertNoLeaks(result);
        assert.equal(result.status, 'ok');
        assert.deepEqual(result.allocationPreview, {
            saved: false,
            status: 'invalid-input',
            basedOnVersion: 1,
            message: INVALID_INPUT_MESSAGE,
            errorCodes: ['invalidDatasetShape']
        });
        assert.equal(result.recovery, null);
        // The factory was called once, with the read-only snapshot repository.
        assert.equal(createRegister.repositories.length, 1);
        await assertSnapshotRepository(h, createRegister.repositories[0]);
    });

    it('answers a validation-failed preview with the fixed message and the distinct allowlisted codes', async (t) => {
        const h = await setup(t);
        const createRegister = registerAnswering((snapshot) => ({
            status: 'validation-failed',
            basedOnVersion: snapshot.version,
            errors: [
                validatorInternalError(LEAK_VALIDATOR),
                { code: 'unknownSpecimen', message: 'specimen ' + LEAK_NESTED_TOKEN + ' is unknown', specimenId: LEAK_NESTED_TOKEN },
                { code: LEAK_UNKNOWN_CODE, message: LEAK_VALIDATOR },
                { code: 'unknownSpecimen', message: LEAK_CAUSE, cause: new Error(LEAK_CAUSE) }
            ]
        }));

        const result = await h.run(viewingA(), h.actionWith({ createRegister }));
        assertNoLeaks(result);
        assert.equal(result.status, 'ok');
        assert.deepEqual(result.allocationPreview, {
            saved: false,
            status: 'validation-failed',
            basedOnVersion: 1,
            message: VALIDATION_FAILED_MESSAGE,
            errorCodes: ['validatorInternalError', 'unknownSpecimen']
        });
        assert.equal(result.recovery, null);
    });

    it('passes on only allowlisted codes from the validation of a feasible preview', async (t) => {
        const h = await setup(t);
        const plain = await h.run(viewingA());
        // The real register's feasible preview, with a validation error whose
        // code is not in the validator's code table.
        const createRegister = (repository) => {
            const real = createSpecimenRegister(repository);
            return {
                async generateAllocation(projectId) {
                    const preview = await real.generateAllocation(projectId);
                    assert.equal(preview.status, 'feasible');
                    return {
                        ...preview,
                        validation: {
                            valid: true,
                            errors: [{ code: LEAK_UNKNOWN_CODE, message: LEAK_VALIDATOR, stack: leakyStack(LEAK_VALIDATOR) }]
                        }
                    };
                }
            };
        };

        const result = await h.run(viewingA(), h.actionWith({ createRegister }));
        assertNoLeaks(result);
        assert.deepEqual(result.allocationPreview.independentValidation, { valid: true, errorCodes: [] });
        // Everything else is the real feasible answer, unchanged.
        assert.deepEqual(result, plain);
    });

    it('answers a failed recovery preview with the fixed message and allowlisted codes, keeping the infeasible explanation', async (t) => {
        const h = await setup(t);
        await quarantineSp001(h);
        // With the real services: an infeasible preview and SP-004 as the recovery option.
        const plain = await h.run(viewingA());
        assert.equal(plain.allocationPreview.status, 'infeasible');
        assert.equal(plain.recovery.status, 'approval-required');

        for (const status of ['invalid-input', 'validation-failed']) {
            // The real register, and a recovery service whose preview fails with leaky errors and options.
            const createRecovery = recoveryAnswering((snapshot) => ({
                status,
                basedOnVersion: snapshot.version,
                errors: [
                    engineInternalError(LEAK_RECOVERY),
                    validatorInternalError(LEAK_RECOVERY),
                    { code: LEAK_UNKNOWN_CODE, details: { token: LEAK_NESTED_TOKEN }, cause: new Error(LEAK_CAUSE) }
                ],
                options: [{ specimenId: LEAK_RECOVERY, groupId: 'GROUP-B', requiredStepIds: ['B1', 'P5'] }],
                diagnostics: { note: LEAK_RECOVERY }
            }));

            const result = await h.run(viewingA(), h.actionWith({ createRecovery }));
            assertNoLeaks(result, status);
            assert.deepEqual(result.recovery, {
                status,
                basedOnVersion: 2,
                message: FIXED_MESSAGES[status],
                errorCodes: ['validatorInternalError'],
                options: []
            }, status);
            // The real register's explanation of the infeasible allocation is intact,
            // and so is everything else in the answer.
            assert.deepEqual(result.allocationPreview, plain.allocationPreview, status);
            assert.deepEqual({ ...result, recovery: plain.recovery }, plain, status);

            // The factory got the read-only snapshot repository and the canAccess
            // that grants only a recovery preview of this project.
            assert.equal(createRecovery.calls.length, 1, status);
            const [{ repository, canAccess }] = createRecovery.calls;
            await assertSnapshotRepository(h, repository);
            assert.equal(await canAccess({ projectId: PROJECT_A.id, action: 'previewRecovery' }), true, status);
            assert.equal(await canAccess({ projectId: PROJECT_B.id, action: 'previewRecovery' }), false, status);
            assert.equal(await canAccess({ projectId: PROJECT_A.id, action: 'authorizeReserve', specimenId: 'SP-004' }),
                false, status);
        }
    });

    it('treats an unknown preview or recovery status as a fault, which the error wrapper answers generically', async (t) => {
        const h = await setup(t);
        // SP-001 is quarantined, so the real register's preview is infeasible and recovery is asked for.
        await quarantineSp001(h);
        const cases = [
            ['UNEXPECTED_PREVIEW_STATUS', h.actionWith({
                createRegister: registerAnswering((snapshot) => ({
                    status: LEAK_UNKNOWN_STATUS,
                    basedOnVersion: snapshot.version,
                    errors: [engineInternalError(LEAK_ENGINE), validatorInternalError(LEAK_VALIDATOR)]
                }))
            })],
            ['UNEXPECTED_RECOVERY_STATUS', h.actionWith({
                createRecovery: recoveryAnswering((snapshot) => ({
                    status: LEAK_UNKNOWN_STATUS,
                    basedOnVersion: snapshot.version,
                    errors: [validatorInternalError(LEAK_RECOVERY)],
                    options: [{ specimenId: LEAK_RECOVERY, groupId: 'GROUP-B', requiredStepIds: ['B1', 'P5'] }]
                }))
            })]
        ];
        // The wrapper's generic answer, taken from the wrapper itself.
        const generic = await withErrorHandling('reference', async () => {
            throw new Error('reference fault');
        })({});
        assert.deepEqual(Object.keys(generic), ['status', 'message']);
        assert.equal(generic.status, 'error');

        for (const [code, action] of cases) {
            // The action rejects with a ProjectStatusError whose message is fixed.
            await assert.rejects(action(viewingA(), CONTEXT), (error) => {
                assert.equal(projectStatusFault(code)(error), true, code);
                assertNoLeaks(error.message, code + ' message');
                return true;
            });

            // Wrapped as the handler wraps it: the generic error and one sanitized log line.
            h.reset();
            const wrapped = withErrorHandling('rovo:getProjectStatus', ({ payload, context }) => action(payload, context));
            const result = await wrapped({ payload: viewingA(), context: CONTEXT });
            assert.deepEqual(result, { status: 'error', message: generic.message }, code);
            assertNoLeaks(result, code + ' result');
            const lines = h.consoleError.mock.calls.map((call) => call.arguments);
            assert.deepEqual(lines, [[
                'SB_DASHBOARD {"functionKey":"rovo:getProjectStatus","errorName":"ProjectStatusError",' +
                '"code":"' + code + '","httpStatus":null}'
            ]], code);
            lines.forEach((line) => assertNoLeaks(line, code + ' log line'));
        }
    });

    it('keeps the real engine\'s last-resort error text out of the answer', async (t) => {
        const h = await setup(t);
        const stored = await h.repository.getState(PROJECT_A.id);
        // A snapshot whose specimen list throws on its first read only. The engine
        // reads it first, so its last-resort branch quotes the exception message.
        // The later read that describes the specimens gets the real list.
        let specimenReads = 0;
        const dataset = { ...stored.dataset };
        Object.defineProperty(dataset, 'specimens', {
            enumerable: true,
            get() {
                specimenReads += 1;
                if (specimenReads === 1) {
                    throw new Error(LEAK_ENGINE + '\n    ' + LEAK_STACK_FRAME);
                }
                return stored.dataset.specimens;
            }
        });
        const snapshot = { ...stored, dataset };
        const repository = {
            async getState(projectId) {
                return projectId === PROJECT_A.id ? snapshot : null;
            }
        };
        // The real register, which keeps what it returned.
        const previews = [];
        const createRegister = (readOnly) => {
            const real = createSpecimenRegister(readOnly);
            return {
                async generateAllocation(projectId) {
                    const preview = await real.generateAllocation(projectId);
                    previews.push(preview);
                    return preview;
                }
            };
        };

        const result = await h.run(viewingA(), h.actionWith({ repository, createRegister }));
        // The real engine did quote the exception message...
        assert.equal(previews.length, 1);
        assert.equal(previews[0].status, 'invalid-input');
        assert.ok(previews[0].errors.some((error) => error.includes(LEAK_ENGINE)));
        // ...and the answer does not.
        assertNoLeaks(result);
        assert.deepEqual(result.allocationPreview, {
            saved: false,
            status: 'invalid-input',
            basedOnVersion: 1,
            message: INVALID_INPUT_MESSAGE,
            errorCodes: []
        });
        assert.equal(result.recovery, null);
    });

    it('refuses service factories that are not functions', () => {
        assert.throws(() => createProjectStatusAction({ createRegister: {} }), TypeError);
        assert.throws(() => createProjectStatusAction({ createRegister: null }), TypeError);
        assert.throws(() => createProjectStatusAction({ createRecovery: 'createSpecimenRecovery' }), TypeError);
        assert.throws(() => createProjectStatusAction({ createRecovery: null }), TypeError);
    });
});

describe('projectStatusAction: agent instructions in manifest.yml', () => {
    it('tells the agent to pass an explicitly given project key and never to retry a conflict without it', () => {
        // Read as text, so no YAML parser is needed. Line endings are normalized
        // because a Windows checkout may turn LF into CRLF.
        const manifest = fs.readFileSync(path.join(__dirname, '..', '..', 'manifest.yml'), 'utf8').replace(/\r\n/g, '\n');
        const keyBullet = '        - If the user explicitly gives a Jira project key, always pass it as projectKey, even when ' +
            'another Jira project is open. Leave projectKey empty only when the user gave no key. Never guess or invent a key.\n';
        const keyRequiredBullet =
            '        - If the result status is project-key-required, ask the user for the Jira project key.\n';
        const conflictBullet = '        - If the result status is conflicting-project, explain that the key the user gave names ' +
            'a different Jira project from the one that is open. Never retry without that key, and never answer about the ' +
            'open project instead.\n';
        const inputDescription = '          description: Jira project key the user explicitly gave, such as ABC. Always pass ' +
            'it when given, even if another Jira project is open. Leave empty only when the user gave no key. Never guess a key.\n';

        // The three bullets follow each other in the prompt, at the prompt's indentation.
        assert.ok(manifest.includes(keyBullet + keyRequiredBullet + conflictBullet), 'the prompt bullets');
        assert.ok(manifest.includes(inputDescription), 'the projectKey input description');
        // The old instructions to drop a key while a project is open are gone.
        assert.equal(manifest.includes('When the user is viewing a Jira project, leave projectKey empty.'), false);
        assert.equal(manifest.includes('Leave empty when the user is viewing a Jira project.'), false);
    });
});
