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


// Regression: ambiguous specimen identity
for (const [scenario, labels] of [
    ['matching label first', ['specimen-SP-001', 'specimen-SP-004']],
    ['matching label last', ['specimen-SP-004', 'specimen-SP-001']]
]) {
    test('rejects ambiguous work item: ' + scenario, () => {
        const label = findSpecimenLabel(labels);
        const result = evaluateRequirements(label, [
            requirement('REQ-1', ['specimen-SP-001'])
        ]);

        assert.equal(result.allowed, false);
        assert.equal(label, null);
    });

    test('rejects ambiguous requirement: ' + scenario, () => {
        const result = evaluateRequirements('specimen-SP-001', [
            requirement('REQ-1', labels)
        ]);

        assert.equal(result.allowed, false);
    });
}

test('rejects empty specimen identity', () => {
    assert.equal(findSpecimenLabel(['specimen-']), null);
});

test('allows unrelated labels alongside one valid specimen label', () => {
    assert.equal(
        findSpecimenLabel(['urgent', 'specimen-SP-001', 'audit']),
        'specimen-SP-001'
    );
});

// ===========================================================================
// Phase 19A: live specimen state and transition-time label and link changes
// ===========================================================================
//
// The tests below run createDestructionCheck(...) end to end.
//
// WHAT RUNS FOR REAL
//   The Destruction Check itself, the project repository and the domain model.
//   Realistic states are seeded with the real Specimen Register (demo data,
//   saved allocations) and Specimen Recovery (quarantine, reserve
//   authorization) services.
//
// WHAT IS FAKED
//   - Jira. A fake requestJira answers GET /rest/api/3/issue/{key}?fields=...
//     from a small table of work items and requirements, with only the
//     requested fields, as Jira does.
//   - Storage. The in-memory test store (src/storage/inMemoryStateStore.js),
//     wrapped in a spy that counts get, createIfAbsent and setIfVersion, under
//     a repository wrapper that records every getState call.
//   - The logger. A captured logFailure, except where a test checks the
//     default console line.
//   - In the loading and production wiring tests only, api.asUser() and the
//     Forge entity store client are replaced with t.mock.method.
//   Nothing here proves hosted behavior: the real validator payload, asUser()
//   inside a workflow validator and hosted storage still have to be checked
//   after a deployment.
//
// Every validation runs through h.run(), which also asserts for EVERY case that
// nothing was written to storage, and that every log entry has exactly the keys
// stage, errorName, code and httpStatus and holds no secret, issue key, label,
// specimen ID or account ID.

const fs = require('node:fs');
const path = require('node:path');

// The Forge SDK objects the production wiring uses. Only the loading and
// production wiring tests mock their methods. Nothing sends a request.
const forgeApi = require('@forge/api').default;
const { route, NeedsAuthenticationError } = require('@forge/api');
const { kvs } = require('@forge/kvs');

const { createDestructionCheck, evaluateSpecimen, validate } = require('./destructionCheck');
const { createProjectRepository, storageKeyFor, NO_PLAN } = require('./storage/projectRepository');
const { createInMemoryStateStore } = require('./storage/inMemoryStateStore');
const { createSpecimenRegister } = require('./services/specimenRegister');
const { createSpecimenRecovery } = require('./services/specimenRecovery');
const demoData = require('./domain/demoData');

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// Projects A and B hold the demo data in ONE shared store, and in B the
// specimen SP-001 is quarantined. C exists in Jira but has no SpecimenBudget
// data. D is used for custom datasets and corrupt records.
const PROJECT_A = '10202';
const PROJECT_B = '10203';
const PROJECT_C = '10204';
const PROJECT_D = '10205';

// Strings that must never appear in a log line.
const ACCOUNT_ID = '5b10ac8d82e05b22cc7d4ef5-secret-account';
const SECRET = 'api_token=ATATT3xFfGF0-secret-7f3a';

const LOG_TAG = 'SB_DESTRUCTION_CHECK ';
const LOG_KEYS = Object.freeze(['stage', 'errorName', 'code', 'httpStatus']);
const LOG_STAGES = Object.freeze(['work-item', 'project-state', 'requirements', 'unexpected']);

// Every Jira request path must be built with route.
const ROUTE_PROTOTYPE = Object.getPrototypeOf(route`/`);
const workItemPath = (key) => '/rest/api/3/issue/' + key + '?fields=labels%2Cissuelinks%2Cproject';
const requirementPath = (key) => '/rest/api/3/issue/' + key + '?fields=labels%2Cstatus%2Cproject';

// The answers the validator gives Jira, and the decisions of evaluateSpecimen.
const ALLOWED = Object.freeze({ result: true, errorMessage: '' });
const blockedWith = (errorMessage) => ({ result: false, errorMessage });
const denied = (errorMessage) => ({ allowed: false, errorMessage });

const MESSAGE = Object.freeze({
    missingKey: 'Transition blocked: the work item key is missing.',
    transitionData: 'Transition blocked: the transition data could not be checked.',
    lockedFields: 'Transition blocked: labels and issue links cannot be changed during this transition. ' +
        'Save those changes first, then run the transition again.',
    workItem: 'Transition blocked: the destruction check could not read this work item.',
    project: 'Transition blocked: the destruction check could not identify this work item\'s project.',
    label: 'Transition blocked: exactly one specimen label with a non-empty ID is required.',
    stateUnreadable: 'Transition blocked: the SpecimenBudget data for this project could not be read.',
    noState: 'Transition blocked: this project has no SpecimenBudget data, so the specimen cannot be checked.',
    requirements: 'Transition blocked: the destruction check could not read the linked requirements.',
    noEvidence: 'Transition blocked: no blocking requirements are linked, so the destruction evidence is missing.',
    unexpected: 'Transition blocked: the destruction check could not be completed.'
});
const notInRegister = (specimenId) =>
    'Transition blocked: specimen ' + specimenId + ' is not in this project\'s SpecimenBudget register.';
const cannotBeDestroyed = (specimenId, reasons) =>
    'Transition blocked: specimen ' + specimenId + ' cannot be used for destructive testing (' + reasons + ').';
const blockedByRequirements = (problems) => 'Transition blocked by blocking requirements (' + problems + ').';

// A description change as Jira reports it in modifiedFields (REST API v3 format).
const ADF_DESCRIPTION = Object.freeze({
    type: 'doc',
    version: 1,
    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Completely new description' }] }]
});

// ---------------------------------------------------------------------------
// Fake Jira
// ---------------------------------------------------------------------------

/** A fetch-like response, as requestJira resolves it. */
function jiraResponse(status, body) {
    return {
        ok: status >= 200 && status < 300,
        status,
        async json() {
            return body;
        }
    };
}

/** A 200 response whose body is not JSON. Like fetch, json() rejects with a message that quotes the body. */
function invalidJsonResponse() {
    return {
        ok: true,
        status: 200,
        async json() {
            throw new SyntaxError('Unexpected token \'<\', "<html>' + SECRET + '" is not valid JSON');
        }
    };
}

/** An issue link meaning "this work item is blocked by `key`". */
function blocksLink(key) {
    return { type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' }, inwardIssue: { key } };
}

function statusIn(categoryKey) {
    return { name: 'Status ' + categoryKey, statusCategory: { key: categoryKey, name: categoryKey } };
}

function projectField(projectId) {
    return { id: projectId, key: 'P' + projectId, name: 'Project ' + projectId };
}

/**
 * A fake for asUser().requestJira. It records every request and answers
 * GET /rest/api/3/issue/{key}?fields=... from `issues`, returning only the
 * requested fields, and 404 for an unknown key. A test can set answer(key) to
 * return its own response or to throw. Anything unexpected is recorded in
 * `problems`, because the validator would swallow a thrown assertion.
 */
function createFakeJira() {
    const jira = {
        issues: new Map(),
        requests: [],
        problems: [],
        answer: null,
        setIssue(key, fields) {
            jira.issues.set(key, fields);
        },
        async requestJira(requestPath, options) {
            jira.requests.push({ path: requestPath, options });
            if (Object.getPrototypeOf(requestPath) !== ROUTE_PROTOTYPE) {
                jira.problems.push('a request path was not built with route');
                return jiraResponse(500, {});
            }
            const url = new URL(requestPath.value, 'https://example.atlassian.net');
            const match = /^\/rest\/api\/3\/issue\/([^/]+)$/.exec(url.pathname);
            if (!match) {
                jira.problems.push('unexpected request ' + requestPath.value);
                return jiraResponse(500, {});
            }
            const key = decodeURIComponent(match[1]);
            if (jira.answer) {
                const custom = await jira.answer(key);
                if (custom !== undefined) {
                    return custom;
                }
            }
            const stored = jira.issues.get(key);
            if (!stored) {
                return jiraResponse(404, { errorMessages: ['Issue does not exist or you do not have permission to see it.'] });
            }
            const fields = {};
            (url.searchParams.get('fields') || '').split(',').forEach((name) => {
                if (Object.hasOwn(stored, name)) {
                    fields[name] = stored[name];
                }
            });
            return jiraResponse(200, { id: String(20000 + jira.requests.length), key, fields });
        },
        paths: () => jira.requests.map((request) => request.path.value)
    };
    return jira;
}

// ---------------------------------------------------------------------------
// Storage spies
// ---------------------------------------------------------------------------

/** Wraps the in-memory store and counts the calls to its three primitives. */
function createSpyStore() {
    const memory = createInMemoryStateStore();
    const calls = { get: 0, createIfAbsent: 0, setIfVersion: 0 };
    const readKeys = [];
    return {
        memory,
        calls,
        readKeys,
        store: {
            async get(key) {
                calls.get += 1;
                readKeys.push(key);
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
        },
        reset() {
            calls.get = 0;
            calls.createIfAbsent = 0;
            calls.setIfVersion = 0;
            readKeys.length = 0;
        }
    };
}

/** Wraps a real repository and records every getState call and every write. */
function createRecordingRepository(repository) {
    const recording = {
        getStateCalls: [],
        writes: 0,
        repository: Object.freeze({
            async getState(projectId) {
                recording.getStateCalls.push(projectId);
                return repository.getState(projectId);
            },
            async createState(...args) {
                recording.writes += 1;
                return repository.createState(...args);
            },
            async replaceState(...args) {
                recording.writes += 1;
                return repository.replaceState(...args);
            }
        }),
        reset() {
            recording.getStateCalls.length = 0;
            recording.writes = 0;
        }
    };
    return recording;
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

function demoDataset() {
    const { specimens, capabilities, groups, requirements } = demoData;
    return JSON.parse(JSON.stringify({ specimens, capabilities, groups, requirements }));
}

/** The demo dataset with one specimen changed. */
function datasetWith(specimenId, changes) {
    const dataset = demoDataset();
    Object.assign(dataset.specimens.find((specimen) => specimen.specimenId === specimenId), changes);
    return dataset;
}

/** A jira:workflowValidator event, shaped like the Forge documentation's example. */
function eventFor(key, extra = {}) {
    return {
        issue: { id: '30001', key },
        context: { cloudId: 'cloud-1' },
        user: { accountId: ACCOUNT_ID },
        transition: { from: { id: '1' }, to: { id: '31' } },
        ...extra
    };
}

// Everything that must never reach a log line in this harness.
function forbiddenInLogs(h, event) {
    const values = new Set([SECRET, ACCOUNT_ID, 'SP-999', 'sp-001', 'SP-0010', 'SP-01']);
    demoData.specimens.forEach((specimen) => values.add(specimen.specimenId));
    const eventKey = event && event.issue && event.issue.key;
    if (typeof eventKey === 'string') {
        values.add(eventKey);
    }
    for (const [issueKey, fields] of h.jira.issues) {
        values.add(issueKey);
        (Array.isArray(fields.labels) ? fields.labels : []).forEach((label) => values.add(label));
        (Array.isArray(fields.issuelinks) ? fields.issuelinks : []).forEach((link) => {
            [link.inwardIssue, link.outwardIssue].forEach((linked) => {
                if (linked && typeof linked.key === 'string') {
                    values.add(linked.key);
                }
            });
        });
    }
    // An empty string is part of every string, so it is left out.
    return [...values].filter((value) => typeof value === 'string' && value.trim() !== '');
}

// Checks every entry of the captured logger and every console.error line.
function assertSafeLogging(h, event) {
    const entries = h.logs.map((entry) => ({ entry, text: JSON.stringify(entry) }));
    for (const call of h.consoleError.mock.calls) {
        assert.equal(call.arguments.length, 1);
        const [line] = call.arguments;
        assert.equal(typeof line, 'string');
        assert.ok(line.startsWith(LOG_TAG), 'a console line without the SB_DESTRUCTION_CHECK tag');
        entries.push({ entry: JSON.parse(line.slice(LOG_TAG.length)), text: line });
    }
    const forbidden = forbiddenInLogs(h, event);
    for (const { entry, text } of entries) {
        assert.deepEqual(Object.keys(entry), LOG_KEYS);
        assert.ok(LOG_STAGES.includes(entry.stage), 'unknown stage ' + entry.stage);
        for (const value of forbidden) {
            assert.ok(!text.includes(value), 'a log line contains ' + value);
        }
    }
}

// Storage is read-only for the Destruction Check, in every case.
function assertReadOnly(h) {
    assert.equal(h.spy.calls.createIfAbsent, 0, 'createIfAbsent must never be called');
    assert.equal(h.spy.calls.setIfVersion, 0, 'setIfVersion must never be called');
    assert.equal(h.recording.writes, 0, 'createState and replaceState must never be called');
}

/**
 * The test harness, called `h` in the tests: one spy store holding projects A
 * and B (demo data, SP-001 quarantined in B), the real repository over it, a
 * fake Jira and the check under test with a captured logger.
 */
async function setup(t) {
    const consoleError = t.mock.method(console, 'error', () => {});
    const spy = createSpyStore();
    const repository = createProjectRepository(spy.store);
    const register = createSpecimenRegister(repository);
    const recovery = createSpecimenRecovery(repository, async () => true);
    for (const projectId of [PROJECT_A, PROJECT_B]) {
        assert.deepEqual(await register.initializeDemoProject(projectId), { status: 'initialized', version: 1 });
    }
    assert.deepEqual(await recovery.quarantineSpecimen(PROJECT_B, { specimenId: 'SP-001', basedOnVersion: 1 }),
        { status: 'quarantined', specimenId: 'SP-001', version: 2 });

    const recording = createRecordingRepository(repository);
    const jira = createFakeJira();
    const logs = [];
    const h = {
        spy,
        repository,
        register,
        recovery,
        recording,
        jira,
        logs,
        consoleError,
        getStateCalls: recording.getStateCalls,
        check: createDestructionCheck({
            requestJira: jira.requestJira,
            repository: recording.repository,
            logFailure: (entry) => logs.push(entry)
        }),
        /** A work item in `projectId`, blocked by the requirements `blockingKeys`. */
        workItem(key, projectId, labels, blockingKeys = [], otherLinks = []) {
            jira.setIssue(key, {
                labels,
                issuelinks: [...blockingKeys.map(blocksLink), ...otherLinks],
                project: projectField(projectId),
                status: statusIn('indeterminate')
            });
        },
        /**
         * A requirement in `projectId`, project A unless another project is given,
         * complete ('done') unless another status category is given.
         */
        requirement(key, labels, categoryKey = 'done', projectId = PROJECT_A) {
            jira.setIssue(key, { labels, issuelinks: [], project: projectField(projectId), status: statusIn(categoryKey) });
        },
        /** Runs one validation with fresh counters and checks the rules that hold in every case. */
        async run(event, check = h.check) {
            spy.reset();
            recording.reset();
            jira.requests.length = 0;
            jira.problems.length = 0;
            logs.length = 0;
            consoleError.mock.resetCalls();
            const result = await check(event);
            assertReadOnly(h);
            assertSafeLogging(h, event);
            assert.deepEqual(jira.problems, []);
            return result;
        },
        validate(key, extra) {
            return h.run(eventFor(key, extra));
        }
    };
    return h;
}

/** The recovery scenario in project A: SP-001 is quarantined, then the reserve SP-004 is authorized. */
async function recoverWithReserve(h) {
    assert.deepEqual(await h.recovery.quarantineSpecimen(PROJECT_A, { specimenId: 'SP-001', basedOnVersion: 1 }),
        { status: 'quarantined', specimenId: 'SP-001', version: 2 });
    assert.deepEqual(await h.recovery.authorizeReserve(PROJECT_A, { specimenId: 'SP-004', basedOnVersion: 2, confirmed: true }),
        { status: 'authorized', specimenId: 'SP-004', version: 3 });
}

// ---------------------------------------------------------------------------
// Live specimen state
// ---------------------------------------------------------------------------

test('destruction check: blocks a quarantined SP-001 even with matching completed evidence', async (t) => {
    const h = await setup(t);
    h.workItem('SB-1', PROJECT_A, ['specimen-SP-001'], ['REQ-1', 'REQ-2']);
    h.requirement('REQ-1', ['specimen-SP-001']);
    h.requirement('REQ-2', ['audit', 'specimen-SP-001']);

    // The evidence is complete and matches, so the transition passes while SP-001 is eligible.
    assert.deepEqual(await h.validate('SB-1'), ALLOWED);

    // An operator quarantines SP-001 through the real recovery service.
    assert.deepEqual(await h.recovery.quarantineSpecimen(PROJECT_A, { specimenId: 'SP-001', basedOnVersion: 1 }),
        { status: 'quarantined', specimenId: 'SP-001', version: 2 });

    // The same work item with the same completed evidence is now blocked, and the message names the quarantine.
    assert.deepEqual(await h.validate('SB-1'), blockedWith(cannotBeDestroyed('SP-001', 'quarantined; not available')));
    // Blocked before any requirement was read, after exactly one read of project A.
    assert.deepEqual(h.jira.paths(), [workItemPath('SB-1')]);
    assert.deepEqual(h.getStateCalls, [PROJECT_A]);
    assert.equal(h.spy.calls.get, 1);
    assert.deepEqual(h.logs, []);
});

test('destruction check: allows an authorized SP-004 with its own completed evidence', async (t) => {
    const h = await setup(t);
    await recoverWithReserve(h);
    h.workItem('SB-4', PROJECT_A, ['specimen-SP-004'], ['REQ-41', 'REQ-42']);
    h.requirement('REQ-41', ['specimen-SP-004']);
    h.requirement('REQ-42', ['specimen-SP-004']);

    assert.deepEqual(await h.validate('SB-4'), ALLOWED);
    assert.deepEqual(h.jira.paths(), [workItemPath('SB-4'), requirementPath('REQ-41'), requirementPath('REQ-42')]);
    assert.deepEqual(h.getStateCalls, [PROJECT_A]);
    assert.deepEqual(h.logs, []);
});

test('destruction check: blocks an unauthorized protected reserve SP-004 even with valid evidence', async (t) => {
    const h = await setup(t);
    h.workItem('SB-4', PROJECT_A, ['specimen-SP-004'], ['REQ-41']);
    h.requirement('REQ-41', ['specimen-SP-004']);

    assert.deepEqual(await h.validate('SB-4'), blockedWith(cannotBeDestroyed('SP-004', 'protected reserve not authorized')));
    assert.deepEqual(h.jira.paths(), [workItemPath('SB-4')]);
});

test('destruction check: never transfers evidence, so an authorized SP-004 linked to SP-001 evidence is blocked', async (t) => {
    const h = await setup(t);
    await recoverWithReserve(h);
    // SP-001's completed evidence, linked to the SP-004 work item.
    h.workItem('SB-4', PROJECT_A, ['specimen-SP-004'], ['REQ-1', 'REQ-2']);
    h.requirement('REQ-1', ['specimen-SP-001']);
    h.requirement('REQ-2', ['specimen-SP-001']);

    assert.deepEqual(await h.validate('SB-4'),
        blockedWith(blockedByRequirements('specimen does not match specimen-SP-004: REQ-1, REQ-2')));
});

test('destruction check: a reserve authorization is not evidence', async (t) => {
    const h = await setup(t);
    await recoverWithReserve(h);
    // Only links that do not make a blocking requirement: a related, completed
    // SP-004 requirement and an issue that this work item blocks.
    h.requirement('REQ-41', ['specimen-SP-004']);
    h.workItem('SB-4', PROJECT_A, ['specimen-SP-004'], [], [
        { type: { name: 'Relates', inward: 'relates to', outward: 'relates to' }, inwardIssue: { key: 'REQ-41' } },
        { type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' }, outwardIssue: { key: 'SB-99' } }
    ]);

    assert.deepEqual(await h.validate('SB-4'), blockedWith(MESSAGE.noEvidence));
    assert.deepEqual(h.jira.paths(), [workItemPath('SB-4')]);
});

test('destruction check: a saved allocation is not evidence', async (t) => {
    const h = await setup(t);
    const proposal = await h.register.generateAllocation(PROJECT_A);
    assert.deepEqual(await h.register.saveAllocation(PROJECT_A, proposal), { status: 'saved', version: 2 });
    const { allocationPlan } = await h.repository.getState(PROJECT_A);
    assert.equal(allocationPlan.kind, 'validated');
    assert.deepEqual(allocationPlan.assignments.find((assignment) => assignment.groupId === 'GROUP-B'),
        { groupId: 'GROUP-B', specimenId: 'SP-001', specimenRevision: 1 });

    // SP-001 is allocated to the destructive group, but nothing blocks the work item.
    h.workItem('SB-1', PROJECT_A, ['specimen-SP-001']);
    assert.deepEqual(await h.validate('SB-1'), blockedWith(MESSAGE.noEvidence));
    assert.deepEqual(h.jira.paths(), [workItemPath('SB-1')]);
});

test('destruction check: resolves the specimen label to exactly one specimen ID, without fuzzy matching', async (t) => {
    const h = await setup(t);
    for (const specimenId of ['SP-999', 'sp-001', 'SP-0010', 'SP-01']) {
        const label = 'specimen-' + specimenId;
        // Evidence that would be valid for this very label.
        h.workItem('SB-7', PROJECT_A, [label], ['REQ-71']);
        h.requirement('REQ-71', [label]);
        assert.deepEqual(await h.validate('SB-7'), blockedWith(notInRegister(specimenId)), label);
        assert.deepEqual(h.jira.paths(), [workItemPath('SB-7')], label);
    }

    h.workItem('SB-7', PROJECT_A, ['specimen-SP-001'], ['REQ-71']);
    h.requirement('REQ-71', ['specimen-SP-001']);
    assert.deepEqual(await h.validate('SB-7'), ALLOWED);
});

test('destruction check: blocks a specimen that is unavailable but not quarantined', async (t) => {
    const h = await setup(t);
    const dataset = datasetWith('SP-001', { isAvailable: false, isQuarantined: false });
    assert.equal((await h.repository.createState(PROJECT_D, { dataset, allocationPlan: NO_PLAN })).created, true);
    h.workItem('SB-8', PROJECT_D, ['specimen-SP-001'], ['REQ-81']);
    h.requirement('REQ-81', ['specimen-SP-001']);

    assert.deepEqual(await h.validate('SB-8'), blockedWith(cannotBeDestroyed('SP-001', 'not available')));
    assert.deepEqual(h.getStateCalls, [PROJECT_D]);
});

test('destruction check: blocks a specimen without a destructive testing capability', async (t) => {
    const h = await setup(t);
    h.workItem('SB-9', PROJECT_A, ['specimen-SP-002'], ['REQ-91']);
    h.requirement('REQ-91', ['specimen-SP-002']);

    assert.deepEqual(await h.validate('SB-9'), blockedWith(cannotBeDestroyed('SP-002', 'no destructive testing capability')));
});

test('evaluateSpecimen: lists every failed condition in a fixed order', () => {
    const dataset = demoDataset();
    assert.deepEqual(evaluateSpecimen('SP-001', dataset), { allowed: true, errorMessage: '' });

    // Quarantined while still marked available: the repository never returns
    // such data, and the specimen is still blocked.
    assert.deepEqual(evaluateSpecimen('SP-001', datasetWith('SP-001', { isQuarantined: true })),
        denied(cannotBeDestroyed('SP-001', 'quarantined')));
    assert.deepEqual(evaluateSpecimen('SP-001', datasetWith('SP-001', { isAvailable: false })),
        denied(cannotBeDestroyed('SP-001', 'not available')));
    // Only an explicit true counts as available or authorized.
    assert.deepEqual(evaluateSpecimen('SP-001', datasetWith('SP-001', { isAvailable: 'true' })),
        denied(cannotBeDestroyed('SP-001', 'not available')));
    assert.deepEqual(evaluateSpecimen('SP-004', dataset),
        denied(cannotBeDestroyed('SP-004', 'protected reserve not authorized')));
    assert.deepEqual(evaluateSpecimen('SP-004', datasetWith('SP-004', { isReserveAuthorized: 'yes' })),
        denied(cannotBeDestroyed('SP-004', 'protected reserve not authorized')));
    assert.deepEqual(evaluateSpecimen('SP-004', datasetWith('SP-004', { isReserveAuthorized: true })),
        { allowed: true, errorMessage: '' });
    assert.deepEqual(evaluateSpecimen('SP-002', dataset),
        denied(cannotBeDestroyed('SP-002', 'no destructive testing capability')));

    // The capability's isDestructive flag decides, not its ID.
    const notDestructive = demoDataset();
    notDestructive.capabilities.find((capability) => capability.capabilityId === 'CAP-P5').isDestructive = false;
    assert.deepEqual(evaluateSpecimen('SP-001', notDestructive),
        denied(cannotBeDestroyed('SP-001', 'no destructive testing capability')));

    // Every condition at once, in order.
    assert.deepEqual(
        evaluateSpecimen('SP-003', datasetWith('SP-003', { isQuarantined: true, isAvailable: false, isProtectedReserve: true })),
        denied(cannotBeDestroyed('SP-003',
            'quarantined; not available; protected reserve not authorized; no destructive testing capability')));
});

test('evaluateSpecimen: matches the exact specimen ID only and fails closed on unusable data', () => {
    const dataset = demoDataset();
    for (const specimenId of ['SP-999', 'sp-001', 'SP-0010', 'SP-01', 'SP-00', ' SP-001', 'SP-001 ', 'SP-001\u200b']) {
        assert.deepEqual(evaluateSpecimen(specimenId, dataset), denied(notInRegister(specimenId)), JSON.stringify(specimenId));
    }
    for (const specimenId of [undefined, null, '', '   ', 1, ['SP-001']]) {
        assert.deepEqual(evaluateSpecimen(specimenId, dataset), denied(MESSAGE.label), String(JSON.stringify(specimenId)));
    }
    for (const unusable of [undefined, null, 'dataset', [], {}, { specimens: dataset.specimens },
        { specimens: 'SP-001', capabilities: dataset.capabilities }]) {
        assert.deepEqual(evaluateSpecimen('SP-001', unusable), denied(MESSAGE.stateUnreadable), String(JSON.stringify(unusable)));
    }
    // Two specimens with the same ID: the data cannot say which one is meant.
    const duplicated = demoDataset();
    duplicated.specimens.push({ ...duplicated.specimens[0] });
    assert.deepEqual(evaluateSpecimen('SP-001', duplicated), denied(MESSAGE.stateUnreadable));
});

// ---------------------------------------------------------------------------
// Project data and storage
// ---------------------------------------------------------------------------

test('destruction check: blocks when the project has no SpecimenBudget data', async (t) => {
    const h = await setup(t);
    h.workItem('EMPTY-1', PROJECT_C, ['specimen-SP-001'], ['REQ-1']);
    h.requirement('REQ-1', ['specimen-SP-001']);

    assert.deepEqual(await h.validate('EMPTY-1'), blockedWith(MESSAGE.noState));
    assert.deepEqual(h.getStateCalls, [PROJECT_C]);
    assert.deepEqual(h.spy.readKeys, [storageKeyFor(PROJECT_C)]);
    assert.deepEqual(h.logs, []);
    // Nothing was created for the project.
    assert.equal(h.spy.memory.peekRaw(storageKeyFor(PROJECT_C)), undefined);
});

test('destruction check: blocks on malformed stored state without writing or repairing it', async (t) => {
    const h = await setup(t);
    h.workItem('SB-11', PROJECT_D, ['specimen-SP-001'], ['REQ-111']);
    h.requirement('REQ-111', ['specimen-SP-001']);
    const key = storageKeyFor(PROJECT_D);
    const corrupt = {
        schemaVersion: 1,
        version: 3,
        projectId: PROJECT_D,
        dataset: { specimens: 'not a list' },
        allocationPlan: { kind: 'none' }
    };
    // Project A's valid record, in which SP-001 is eligible, stored under project D's key.
    const borrowed = h.spy.memory.peekRaw(storageKeyFor(PROJECT_A));

    for (const record of [corrupt, borrowed]) {
        h.spy.memory.putRaw(key, record);
        assert.deepEqual(await h.validate('SB-11'), blockedWith(MESSAGE.stateUnreadable));
        assert.deepEqual(h.logs, [{ stage: 'project-state', errorName: 'MalformedStateError', code: 'MALFORMED_STATE', httpStatus: null }]);
        assert.deepEqual(h.spy.memory.peekRaw(key), record);
        assert.deepEqual(h.jira.paths(), [workItemPath('SB-11')]);
    }
});

test('destruction check: blocks on a storage failure and never logs its message', async (t) => {
    const h = await setup(t);
    h.workItem('SB-12', PROJECT_A, ['specimen-SP-001'], ['REQ-121']);
    h.requirement('REQ-121', ['specimen-SP-001']);
    h.spy.memory.injectFailure('get', new Error('storage unavailable: ' + SECRET));
    // Without an injected logFailure, the default console line is written.
    const check = createDestructionCheck({ requestJira: h.jira.requestJira, repository: h.repository });

    assert.deepEqual(await h.run(eventFor('SB-12'), check), blockedWith(MESSAGE.stateUnreadable));
    assert.deepEqual(h.consoleError.mock.calls.map((call) => call.arguments), [[
        'SB_DESTRUCTION_CHECK {"stage":"project-state","errorName":"Error","code":null,"httpStatus":null}'
    ]]);
    assert.equal(h.spy.calls.get, 1);
    assert.deepEqual(h.jira.paths(), [workItemPath('SB-12')]);
});

// ---------------------------------------------------------------------------
// Jira failures
// ---------------------------------------------------------------------------

test('destruction check: blocks every failed or unusable work item read before any storage read', async (t) => {
    const h = await setup(t);
    h.workItem('SB-13', PROJECT_A, ['specimen-SP-001'], ['REQ-131']);
    h.requirement('REQ-131', ['specimen-SP-001']);
    const unusableBody = { errorName: 'JiraRequestError', code: 'UNEXPECTED_RESPONSE_BODY', httpStatus: 200 };
    const failures = [
        ['a thrown error', () => {
            throw new Error(SECRET);
        }, { errorName: 'Error', code: null, httpStatus: null }],
        ['NEEDS_AUTHENTICATION_ERR', () => {
            throw new NeedsAuthenticationError(SECRET, 'atlassian-token-service-key', { isExpectedError: true });
        }, { errorName: 'NEEDS_AUTHENTICATION_ERR', code: null, httpStatus: 401 }],
        ['HTTP 404', () => jiraResponse(404, { errorMessages: [SECRET] }),
            { errorName: 'JiraRequestError', code: 'UNEXPECTED_HTTP_STATUS', httpStatus: 404 }],
        ['HTTP 500', () => jiraResponse(500, { message: SECRET }),
            { errorName: 'JiraRequestError', code: 'UNEXPECTED_HTTP_STATUS', httpStatus: 500 }],
        ['invalid JSON', invalidJsonResponse, { errorName: 'JiraRequestError', code: 'INVALID_JSON', httpStatus: 200 }],
        ['a body without fields', () => jiraResponse(200, { key: 'SB-13', errorMessages: [SECRET] }), unusableBody],
        ['fields that are not an object', () => jiraResponse(200, { key: 'SB-13', fields: [SECRET] }), unusableBody]
    ];

    for (const [name, answer, logged] of failures) {
        h.jira.answer = (key) => (key === 'SB-13' ? answer() : undefined);
        assert.deepEqual(await h.validate('SB-13'), blockedWith(MESSAGE.workItem), name);
        assert.deepEqual(h.logs, [{ stage: 'work-item', ...logged }], name);
        assert.deepEqual(h.jira.paths(), [workItemPath('SB-13')], name);
        assert.equal(h.spy.calls.get, 0, name);
        assert.deepEqual(h.getStateCalls, [], name);
    }
});

test('destruction check: blocks a missing or non-canonical project ID before any storage read', async (t) => {
    const h = await setup(t);
    h.requirement('REQ-131', ['specimen-SP-001']);
    const projects = [undefined, null, 'P10202', {}, { key: 'P10202' }, { id: 10202 }, { id: '' }, { id: '010202' },
        { id: '10202 ' }, { id: '-10202' }, { id: '10202/../10203' }, { id: '1'.repeat(19) }];

    for (const project of projects) {
        const fields = { labels: ['specimen-SP-001'], issuelinks: [blocksLink('REQ-131')] };
        if (project !== undefined) {
            fields.project = project;
        }
        h.jira.setIssue('SB-13', fields);
        const name = String(JSON.stringify(project));
        assert.deepEqual(await h.validate('SB-13'), blockedWith(MESSAGE.project), name);
        assert.deepEqual(h.logs, [{ stage: 'work-item', errorName: null, code: 'UNEXPECTED_PROJECT_ID', httpStatus: null }], name);
        assert.equal(h.spy.calls.get, 0, name);
        assert.deepEqual(h.getStateCalls, [], name);
    }
});

test('destruction check: blocks with the existing message when a blocking requirement cannot be read', async (t) => {
    const h = await setup(t);
    h.workItem('SB-14', PROJECT_A, ['specimen-SP-001'], ['REQ-141', 'REQ-142']);
    h.requirement('REQ-141', ['specimen-SP-001']);
    h.requirement('REQ-142', ['specimen-SP-001']);
    const failures = [
        ['HTTP 500', () => jiraResponse(500, { message: SECRET }),
            { errorName: 'JiraRequestError', code: 'UNEXPECTED_HTTP_STATUS', httpStatus: 500 }],
        ['a thrown error', () => {
            throw new Error(SECRET);
        }, { errorName: 'Error', code: null, httpStatus: null }],
        ['no status', () => jiraResponse(200, { key: 'REQ-142', fields: { labels: ['specimen-SP-001'] } }),
            { errorName: 'JiraRequestError', code: 'UNEXPECTED_RESPONSE_BODY', httpStatus: null }]
    ];

    for (const [name, answer, logged] of failures) {
        h.jira.answer = (key) => (key === 'REQ-142' ? answer() : undefined);
        assert.deepEqual(await h.validate('SB-14'), blockedWith(MESSAGE.requirements), name);
        assert.deepEqual(h.logs, [{ stage: 'requirements', ...logged }], name);
        assert.deepEqual(h.jira.paths(), [workItemPath('SB-14'), requirementPath('REQ-141'), requirementPath('REQ-142')], name);
    }

    // A linked requirement that the user cannot see, or that no longer exists: Jira answers 404.
    h.jira.answer = null;
    h.jira.issues.delete('REQ-142');
    assert.deepEqual(await h.validate('SB-14'), blockedWith(MESSAGE.requirements));
    assert.deepEqual(h.logs, [{ stage: 'requirements', errorName: 'JiraRequestError', code: 'UNEXPECTED_HTTP_STATUS', httpStatus: 404 }]);
});

// ---------------------------------------------------------------------------
// Transition-time changes (modifiedFields)
// ---------------------------------------------------------------------------

test('destruction check: blocks label and issue link changes during the transition before any call', async (t) => {
    const h = await setup(t);
    h.workItem('SB-15', PROJECT_A, ['specimen-SP-001'], ['REQ-151']);
    h.requirement('REQ-151', ['specimen-SP-001']);
    const changes = [
        // A cleared array field appears as null, so the key alone must block.
        { labels: null },
        { labels: ['specimen-SP-001'] },
        { issuelinks: [blocksLink('REQ-151')] },
        { issuelinks: null },
        { description: ADF_DESCRIPTION, labels: null }
    ];

    for (const modifiedFields of changes) {
        const name = JSON.stringify(modifiedFields);
        assert.deepEqual(await h.validate('SB-15', { modifiedFields }), blockedWith(MESSAGE.lockedFields), name);
        assert.equal(h.jira.requests.length, 0, name);
        assert.equal(h.spy.calls.get, 0, name);
        assert.deepEqual(h.getStateCalls, [], name);
        assert.deepEqual(h.logs, [], name);
    }
});

test('destruction check: blocks transition data that cannot be checked', async (t) => {
    const h = await setup(t);
    h.workItem('SB-15', PROJECT_A, ['specimen-SP-001'], ['REQ-151']);
    h.requirement('REQ-151', ['specimen-SP-001']);

    for (const modifiedFields of [[], ['labels'], 'labels', null, 42, true]) {
        const name = JSON.stringify(modifiedFields);
        assert.deepEqual(await h.validate('SB-15', { modifiedFields }), blockedWith(MESSAGE.transitionData), name);
        assert.equal(h.jira.requests.length, 0, name);
        assert.equal(h.spy.calls.get, 0, name);
    }
});

test('destruction check: allows changes to other fields, and a transition without modifiedFields', async (t) => {
    const h = await setup(t);
    h.workItem('SB-15', PROJECT_A, ['specimen-SP-001'], ['REQ-151']);
    h.requirement('REQ-151', ['specimen-SP-001']);
    const transitions = [
        {},
        { modifiedFields: {} },
        { modifiedFields: { description: ADF_DESCRIPTION } },
        { modifiedFields: { customfield_10020: 'Text input', assignee: { accountId: ACCOUNT_ID } } }
    ];

    for (const extra of transitions) {
        const name = JSON.stringify(extra);
        assert.deepEqual(await h.validate('SB-15', extra), ALLOWED, name);
        assert.deepEqual(h.jira.paths(), [workItemPath('SB-15'), requirementPath('REQ-151')], name);
    }
});

// ---------------------------------------------------------------------------
// Existing evidence checks, end to end
// ---------------------------------------------------------------------------

test('destruction check: keeps the existing evidence rules and messages end to end', async (t) => {
    const h = await setup(t);
    h.workItem('SB-16', PROJECT_A, ['specimen-SP-001'], ['REQ-161', 'REQ-162']);
    h.requirement('REQ-161', ['specimen-SP-001']);

    // An incomplete requirement.
    h.requirement('REQ-162', ['specimen-SP-001'], 'indeterminate');
    assert.deepEqual(await h.validate('SB-16'), blockedWith(blockedByRequirements('incomplete: REQ-162')));
    // A requirement for another specimen.
    h.requirement('REQ-162', ['specimen-SP-005']);
    assert.deepEqual(await h.validate('SB-16'),
        blockedWith(blockedByRequirements('specimen does not match specimen-SP-001: REQ-162')));
    // A requirement with an ambiguous specimen label pair, in either order.
    for (const labels of [['specimen-SP-001', 'specimen-SP-004'], ['specimen-SP-004', 'specimen-SP-001']]) {
        h.requirement('REQ-162', labels);
        assert.deepEqual(await h.validate('SB-16'),
            blockedWith(blockedByRequirements('specimen does not match specimen-SP-001: REQ-162')), JSON.stringify(labels));
    }
    // Both problems in one message.
    h.requirement('REQ-162', [], 'new');
    assert.deepEqual(await h.validate('SB-16'),
        blockedWith(blockedByRequirements('incomplete: REQ-162; specimen does not match specimen-SP-001: REQ-162')));
    // No blocking links at all.
    h.workItem('SB-16', PROJECT_A, ['specimen-SP-001']);
    assert.deepEqual(await h.validate('SB-16'), blockedWith(MESSAGE.noEvidence));

    // A work item without exactly one specimen label, including an ambiguous
    // pair in either order, is blocked before any storage read.
    for (const labels of [['specimen-SP-001', 'specimen-SP-004'], ['specimen-SP-004', 'specimen-SP-001'],
        ['urgent'], [], ['specimen-']]) {
        h.workItem('SB-16', PROJECT_A, labels, ['REQ-161']);
        const name = JSON.stringify(labels);
        assert.deepEqual(await h.validate('SB-16'), blockedWith(MESSAGE.label), name);
        assert.equal(h.spy.calls.get, 0, name);
        assert.deepEqual(h.jira.paths(), [workItemPath('SB-16')], name);
    }
    // It is the sentence evaluateRequirements returns for a missing label.
    assert.equal(evaluateRequirements(null, []).errorMessage, MESSAGE.label);
});

test('destruction check: blocks an event without a work item key before any call', async (t) => {
    const h = await setup(t);
    const events = [undefined, null, 'SB-1', [], {}, { issue: null }, { issue: {} }, { issue: { key: '' } },
        { issue: { key: '   ' } }, { issue: { key: 12 } }, { key: 'SB-1' }];

    for (const event of events) {
        const name = String(JSON.stringify(event));
        assert.deepEqual(await h.run(event), blockedWith(MESSAGE.missingKey), name);
        assert.equal(h.jira.requests.length, 0, name);
        assert.equal(h.spy.calls.get, 0, name);
    }
});

// ---------------------------------------------------------------------------
// Project isolation
// ---------------------------------------------------------------------------

test('destruction check: checks each work item against the project Jira reports for it, and no other', async (t) => {
    const h = await setup(t);
    // The same specimen label and the same completed evidence in three projects.
    h.requirement('REQ-171', ['specimen-SP-001']);
    h.workItem('SB-17', PROJECT_A, ['specimen-SP-001'], ['REQ-171']);
    h.workItem('OTHER-17', PROJECT_B, ['specimen-SP-001'], ['REQ-171']);
    h.workItem('EMPTY-17', PROJECT_C, ['specimen-SP-001'], ['REQ-171']);

    // Project A: SP-001 is eligible.
    assert.deepEqual(await h.validate('SB-17'), ALLOWED);
    assert.deepEqual(h.getStateCalls, [PROJECT_A]);
    assert.deepEqual(h.spy.readKeys, [storageKeyFor(PROJECT_A)]);

    // Project B: SP-001 is quarantined. The event names project A wherever it
    // can, and all of it is ignored.
    const pointsAtA = {
        issue: { id: '30017', key: 'OTHER-17', projectId: PROJECT_A, project: { id: PROJECT_A } },
        project: { id: PROJECT_A },
        projectId: PROJECT_A,
        context: { cloudId: 'cloud-1', projectId: PROJECT_A, extension: { project: { id: PROJECT_A } } },
        configuration: { projectId: PROJECT_A },
        user: { accountId: ACCOUNT_ID },
        transition: { from: { id: '1' }, to: { id: '31' } }
    };
    assert.deepEqual(await h.run(pointsAtA), blockedWith(cannotBeDestroyed('SP-001', 'quarantined; not available')));
    assert.deepEqual(h.getStateCalls, [PROJECT_B]);
    assert.deepEqual(h.spy.readKeys, [storageKeyFor(PROJECT_B)]);

    // Project C has no SpecimenBudget data, although project A holds an eligible SP-001.
    assert.deepEqual(await h.validate('EMPTY-17', { project: { id: PROJECT_A }, issue: { id: '30018', key: 'EMPTY-17', projectId: PROJECT_A } }),
        blockedWith(MESSAGE.noState));
    assert.deepEqual(h.getStateCalls, [PROJECT_C]);
    assert.deepEqual(h.spy.readKeys, [storageKeyFor(PROJECT_C)]);
});

// ---------------------------------------------------------------------------
// Project of the destruction evidence (Phase 19A.1)
// ---------------------------------------------------------------------------
//
// Destruction evidence counts only when it comes from the work item's own
// project. Each blocking requirement is read once, as the user, and the
// project ID its answer reports must be exactly the work item's:
//   - a missing or non-canonical project ID makes the requirements unreadable,
//     with one UNEXPECTED_PROJECT_ID entry at the 'requirements' stage;
//   - another project's ID blocks the transition with a message that names
//     every requirement from another project, in link order, and logs nothing.
// Only the project ID counts, never the project key or name. The SpecimenBudget
// data that is read is always that of the work item's project.

test('destruction check: blocks matching evidence from another project, whatever its project key and name', async (t) => {
    const h = await setup(t);
    // SP-001 is eligible in project A. The shared store also holds project B,
    // whose own SP-001 is quarantined.
    h.workItem('SB-30', PROJECT_A, ['specimen-SP-001'], ['OTHER-31']);
    // OTHER-31 is completed evidence for SP-001, from project B.
    const arrangements = [
        ['OTHER-31 in project B', () => h.requirement('OTHER-31', ['specimen-SP-001'], 'done', PROJECT_B)],
        // Only the ID counts, so the key and name of project A change nothing.
        ['OTHER-31 in project B, with the key and name of project A', () => h.jira.setIssue('OTHER-31', {
            labels: ['specimen-SP-001'],
            issuelinks: [],
            project: { id: PROJECT_B, key: 'P' + PROJECT_A, name: 'Project ' + PROJECT_A },
            status: statusIn('done')
        })]
    ];

    for (const [name, arrange] of arrangements) {
        arrange();
        assert.deepEqual(await h.validate('SB-30'),
            blockedWith(blockedByRequirements('from another project: OTHER-31')), name);
        assert.deepEqual(h.logs, [], name);
        assert.deepEqual(h.jira.paths(), [workItemPath('SB-30'), requirementPath('OTHER-31')], name);
        // Only project A's data is read, never that of the requirement's project.
        assert.deepEqual(h.getStateCalls, [PROJECT_A], name);
        assert.deepEqual(h.spy.readKeys, [storageKeyFor(PROJECT_A)], name);
    }
});

test('destruction check: blocks mixed-project evidence and names every requirement from another project', async (t) => {
    const h = await setup(t);
    // Completed evidence for SP-001 from projects A, B, A and C, in this link order.
    const blockingKeys = ['REQ-34', 'OTHER-35', 'REQ-36', 'EMPTY-37'];
    h.workItem('SB-33', PROJECT_A, ['specimen-SP-001'], blockingKeys);
    h.requirement('OTHER-35', ['specimen-SP-001'], 'done', PROJECT_B);
    h.requirement('REQ-36', ['specimen-SP-001']);
    h.requirement('EMPTY-37', ['specimen-SP-001'], 'done', PROJECT_C);

    // The requirements from other projects are named, never left out, so the
    // same-project evidence does not decide, whether REQ-34 is complete or not.
    for (const [name, categoryKey] of [['all four matching', 'done'], ['REQ-34 incomplete', 'indeterminate']]) {
        h.requirement('REQ-34', ['specimen-SP-001'], categoryKey);
        assert.deepEqual(await h.validate('SB-33'),
            blockedWith(blockedByRequirements('from another project: OTHER-35, EMPTY-37')), name);
        assert.deepEqual(h.logs, [], name);
        assert.deepEqual(h.jira.paths(), [workItemPath('SB-33'), ...blockingKeys.map(requirementPath)], name);
        assert.deepEqual(h.getStateCalls, [PROJECT_A], name);
    }

    // Without the links to OTHER-35 and EMPTY-37, the same-project evidence decides as before.
    h.workItem('SB-33', PROJECT_A, ['specimen-SP-001'], ['REQ-34', 'REQ-36']);
    assert.deepEqual(await h.validate('SB-33'), blockedWith(blockedByRequirements('incomplete: REQ-34')),
        'same-project links only, REQ-34 incomplete');
    h.requirement('REQ-34', ['specimen-SP-001']);
    assert.deepEqual(await h.validate('SB-33'), ALLOWED, 'same-project links only, REQ-34 done');
    assert.deepEqual(h.jira.paths(), [workItemPath('SB-33'), requirementPath('REQ-34'), requirementPath('REQ-36')],
        'same-project links only, REQ-34 done');
});

test('destruction check: blocks as unreadable a blocking requirement whose project ID is missing or not canonical', async (t) => {
    const h = await setup(t);
    h.workItem('SB-38', PROJECT_A, ['specimen-SP-001'], ['REQ-39', 'REQ-40']);
    // REQ-40 is completed evidence for SP-001, except for its project.
    const projects = [
        ['no project field', undefined],
        ['project null', null],
        ['project "P10202"', 'P10202'],
        ['project ["10202"]', ['10202']],
        ['project {}', {}],
        ['a project without an id', { key: 'P10202', name: 'Project 10202' }],
        // Jira answers are JSON, which has no prototypes. This case only proves
        // that an inherited id is never read.
        ['a project with an inherited id', Object.create({ id: PROJECT_A })],
        // The key and name of project A with an ID that is not canonical, also
        // where the ID names the same number as the work item's project ID.
        ...[10202, '', '010202', '10202 ', ' 10202', '-10202', '+10202', '10202/../10203', '1'.repeat(19), null, true,
            ['10202']].map((id) => ['project.id ' + JSON.stringify(id), { ...projectField(PROJECT_A), id }])
    ];

    // REQ-39 is matching evidence, from the work item's project or from another one.
    for (const [requirementName, projectId] of [['REQ-39 in project A', PROJECT_A], ['REQ-39 in project B', PROJECT_B]]) {
        h.requirement('REQ-39', ['specimen-SP-001'], 'done', projectId);
        for (const [projectName, project] of projects) {
            const fields = { labels: ['specimen-SP-001'], issuelinks: [], status: statusIn('done') };
            if (project !== undefined) {
                fields.project = project;
            }
            h.jira.setIssue('REQ-40', fields);
            const name = requirementName + ', REQ-40 with ' + projectName;
            assert.deepEqual(await h.validate('SB-38'), blockedWith(MESSAGE.requirements), name);
            assert.deepEqual(h.logs,
                [{ stage: 'requirements', errorName: null, code: 'UNEXPECTED_PROJECT_ID', httpStatus: null }], name);
            assert.deepEqual(h.jira.paths(), [workItemPath('SB-38'), requirementPath('REQ-39'), requirementPath('REQ-40')],
                name);
            assert.deepEqual(h.getStateCalls, [PROJECT_A], name);
        }
    }
});

// ---------------------------------------------------------------------------
// Enumeration shared by the Property 1 and Property 2 tests
// ---------------------------------------------------------------------------
//
// The app has no property-based testing library, so the two properties of the
// design are checked by exhaustive enumeration over a small finite domain.
// Work item SB-60 in project A, labelled specimen-SP-001 (eligible there), is
// blocked by every sequence of one to three requirements, REQ-61 to REQ-63 in
// link order, and each requirement is one of the eight variants below. That
// gives 8 + 64 + 512 = 584 validations.
//
// expectedOutcome() is the model. It works out the expected answer and log
// entries from the variant descriptions alone, and never calls the check.

const ENUMERATED_REQUIREMENT_KEYS = Object.freeze(['REQ-61', 'REQ-62', 'REQ-63']);

// The eight requirement variants. `project` is the project that the
// requirement's answer reports: 'A' or 'B' for that project's canonical ID,
// 'invalid' for a missing or non-canonical ID, and null when there is no answer
// to use at all, because the requirement has no fixture and the fake Jira
// answers 404. `done` and `matchesSpecimen` say whether the requirement is
// complete and whether it carries exactly the label specimen-SP-001.
const REQUIREMENT_VARIANTS = Object.freeze([
    {
        name: 'A matching', project: 'A', done: true, matchesSpecimen: true,
        arrange: (h, key) => h.requirement(key, ['specimen-SP-001'])
    },
    {
        name: 'A incomplete', project: 'A', done: false, matchesSpecimen: true,
        arrange: (h, key) => h.requirement(key, ['specimen-SP-001'], 'indeterminate')
    },
    {
        name: 'A with specimen-SP-005', project: 'A', done: true, matchesSpecimen: false,
        arrange: (h, key) => h.requirement(key, ['specimen-SP-005'])
    },
    {
        name: 'B matching', project: 'B', done: true, matchesSpecimen: true,
        arrange: (h, key) => h.requirement(key, ['specimen-SP-001'], 'done', PROJECT_B)
    },
    {
        name: 'B incomplete', project: 'B', done: false, matchesSpecimen: true,
        arrange: (h, key) => h.requirement(key, ['specimen-SP-001'], 'indeterminate', PROJECT_B)
    },
    {
        name: 'no project field', project: 'invalid', done: true, matchesSpecimen: true,
        arrange: (h, key) => h.jira.setIssue(key, { labels: ['specimen-SP-001'], issuelinks: [], status: statusIn('done') })
    },
    {
        name: 'project.id as the number 10202', project: 'invalid', done: true, matchesSpecimen: true,
        arrange: (h, key) => h.jira.setIssue(key, {
            labels: ['specimen-SP-001'],
            issuelinks: [],
            project: { ...projectField(PROJECT_A), id: Number(PROJECT_A) },
            status: statusIn('done')
        })
    },
    {
        name: 'no fixture (404)', project: null, done: null, matchesSpecimen: null,
        arrange: (h, key) => h.jira.issues.delete(key)
    }
].map((variant) => Object.freeze(variant)));

/** Every sequence of one to three variants, shortest first and in variant order. */
function requirementSequences() {
    const sequences = [];
    let ofLength = [[]];
    for (let length = 1; length <= ENUMERATED_REQUIREMENT_KEYS.length; length += 1) {
        ofLength = ofLength.flatMap((sequence) => REQUIREMENT_VARIANTS.map((variant) => [...sequence, variant]));
        sequences.push(...ofLength);
    }
    return sequences;
}

/** The keys of the requirements of `sequence`, in link order. */
function sequenceKeys(sequence) {
    return ENUMERATED_REQUIREMENT_KEYS.slice(0, sequence.length);
}

/** A case name for assertion messages, for example "REQ-61 A matching, REQ-62 B incomplete". */
function describeSequence(sequence) {
    return sequenceKeys(sequence).map((key, index) => key + ' ' + sequence[index].name).join(', ');
}

/**
 * isBugCondition of the design, over this domain: every requirement's answer
 * is usable, and at least one does not report project A's ID.
 */
function isBugCondition(sequence) {
    return sequence.every((variant) => variant.project !== null) &&
        sequence.some((variant) => variant.project !== 'A');
}

/** Valid destruction evidence: complete, matching and from the work item's project. */
function isValidEvidence(variant) {
    return variant.project === 'A' && variant.done === true && variant.matchesSpecimen === true;
}

/** Links SB-60 to the requirements of `sequence`, gives each the fixture of its variant and returns their keys. */
function arrangeSequence(h, sequence) {
    const keys = sequenceKeys(sequence);
    ENUMERATED_REQUIREMENT_KEYS.forEach((key) => h.jira.issues.delete(key));
    h.workItem('SB-60', PROJECT_A, ['specimen-SP-001'], keys);
    sequence.forEach((variant, index) => variant.arrange(h, keys[index]));
    return keys;
}

/** The model: the answer and log entries expected for SB-60 blocked by `sequence`. */
function expectedOutcome(sequence) {
    const keys = sequenceKeys(sequence);
    const keysWhere = (predicate) => keys.filter((key, index) => predicate(sequence[index]));

    // A failed read is logged as before, whatever the other answers show.
    if (sequence.some((variant) => variant.project === null)) {
        return {
            answer: blockedWith(MESSAGE.requirements),
            logs: [{ stage: 'requirements', errorName: 'JiraRequestError', code: 'UNEXPECTED_HTTP_STATUS', httpStatus: 404 }]
        };
    }
    // Then a missing or non-canonical project ID makes the requirements unreadable.
    if (sequence.some((variant) => variant.project === 'invalid')) {
        return {
            answer: blockedWith(MESSAGE.requirements),
            logs: [{ stage: 'requirements', errorName: null, code: 'UNEXPECTED_PROJECT_ID', httpStatus: null }]
        };
    }
    // Then every requirement from another project is named, in link order.
    const otherProjectKeys = keysWhere((variant) => variant.project === 'B');
    if (otherProjectKeys.length > 0) {
        return {
            answer: blockedWith(blockedByRequirements('from another project: ' + otherProjectKeys.join(', '))),
            logs: []
        };
    }
    // Only same-project evidence is left, and it is judged as before.
    const problems = [];
    const incompleteKeys = keysWhere((variant) => !variant.done);
    const mismatchedKeys = keysWhere((variant) => !variant.matchesSpecimen);
    if (incompleteKeys.length > 0) {
        problems.push('incomplete: ' + incompleteKeys.join(', '));
    }
    if (mismatchedKeys.length > 0) {
        problems.push('specimen does not match specimen-SP-001: ' + mismatchedKeys.join(', '));
    }
    return {
        answer: problems.length === 0 ? ALLOWED : blockedWith(blockedByRequirements(problems.join('; '))),
        logs: []
    };
}

// Property 1: Bug Condition - Destruction evidence only from the work item's project
// **Validates: Requirements 2.1, 2.2, 2.3, 2.4, 2.5**
test('destruction check: Property 1, accepts evidence only from the work item\'s project (360 enumerated validations)', async (t) => {
    const h = await setup(t);
    const sequences = requirementSequences();
    assert.equal(sequences.length, 584, 'enumerated validations');
    const bugConditionSequences = sequences.filter(isBugCondition);
    assert.equal(bugConditionSequences.length, 360, 'enumerated validations in the bug condition');

    for (const sequence of bugConditionSequences) {
        const keys = arrangeSequence(h, sequence);
        const name = describeSequence(sequence);
        const expected = expectedOutcome(sequence);
        const answer = await h.validate('SB-60');
        assert.deepEqual(answer, expected.answer, name);
        assert.deepEqual(h.logs, expected.logs, name);
        assert.deepEqual(h.jira.paths(), [workItemPath('SB-60'), ...keys.map(requirementPath)], name);
        assert.deepEqual(h.getStateCalls, [PROJECT_A], name);
        // Allowed only when every requirement is valid evidence, which no sequence here is.
        assert.equal(answer.result, sequence.every(isValidEvidence), name);
    }
});

/**
 * The issue keys of the Jira requests of the last validation, in order. The
 * field lists are left out on purpose: requirement 2.1 adds project to the
 * field list of every requirement read, and Property 2 compares only which
 * issues are requested. The fake Jira records any request other than
 * GET /rest/api/3/issue/{key} as a problem, and h.run fails on it.
 */
function requestedIssueKeys(h) {
    return h.jira.paths().map((requestPath) => decodeURIComponent(
        new URL(requestPath, 'https://example.atlassian.net').pathname.replace(/^\/rest\/api\/3\/issue\//, '')));
}

// Property 2: Preservation - All other validations unchanged
// **Validates: Requirements 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.7, 3.8, 3.9, 3.10, 3.11**
test('destruction check: Property 2, keeps every other validation unchanged (224 enumerated validations)', async (t) => {
    const h = await setup(t);
    const sequences = requirementSequences();
    assert.equal(sequences.length, 584, 'enumerated validations');
    // Outside the bug condition: a requirement that answers 404, whatever the
    // other requirements' projects are, or every requirement in project A.
    const preservedSequences = sequences.filter((sequence) => !isBugCondition(sequence));
    assert.equal(preservedSequences.length, 224, 'enumerated validations outside the bug condition');

    for (const sequence of preservedSequences) {
        const keys = arrangeSequence(h, sequence);
        const name = describeSequence(sequence);
        const expected = expectedOutcome(sequence);
        const answer = await h.validate('SB-60');
        assert.deepEqual(answer, expected.answer, name);
        assert.deepEqual(h.logs, expected.logs, name);
        // The same issues in the same order: the work item, then each requirement once, in link order.
        assert.deepEqual(requestedIssueKeys(h), ['SB-60', ...keys], name);
        assert.deepEqual(h.getStateCalls, [PROJECT_A], name);
        // Allowed only when every requirement is valid evidence.
        assert.equal(answer.result, sequence.every(isValidEvidence), name);
    }
});

// Requirement 3.1 as a concrete case: evidence whose answers report the work
// item's project ID is judged as before, even where other details look like
// another project's.
test('destruction check: allows matching evidence that reports the work item\'s project ID, whatever its project key, name or issue key', async (t) => {
    const h = await setup(t);
    h.workItem('SB-41', PROJECT_A, ['specimen-SP-001'], ['REQ-42', 'OLD-43']);
    // REQ-42 reports project A's ID with the key and name of project B. Only the ID counts.
    h.jira.setIssue('REQ-42', {
        labels: ['specimen-SP-001'],
        issuelinks: [],
        project: { id: PROJECT_A, key: 'P' + PROJECT_B, name: 'Project ' + PROJECT_B },
        status: statusIn('done')
    });
    // OLD-43's key prefix looks like another project's, but its answer reports project A's ID.
    h.requirement('OLD-43', ['specimen-SP-001']);
    const name = 'SB-41 blocked by REQ-42 and OLD-43, both in project A and matching';

    assert.deepEqual(await h.validate('SB-41'), ALLOWED, name);
    assert.deepEqual(h.jira.paths(), [workItemPath('SB-41'), requirementPath('REQ-42'), requirementPath('OLD-43')], name);
    assert.deepEqual(h.getStateCalls, [PROJECT_A], name);
    assert.deepEqual(h.logs, [], name);
});

// ---------------------------------------------------------------------------
// Logging and unexpected faults
// ---------------------------------------------------------------------------

test('destruction check: logs only stage, errorName, code and httpStatus, and nothing for expected blocks', async (t) => {
    const h = await setup(t);
    // The default logger, so the exact console lines are checked.
    const check = createDestructionCheck({ requestJira: h.jira.requestJira, repository: h.repository });
    const lines = () => h.consoleError.mock.calls.map((call) => call.arguments[0]);
    h.workItem('SB-19', PROJECT_A, ['specimen-SP-001'], ['REQ-191']);
    h.requirement('REQ-191', ['specimen-SP-001']);

    // What a thrown value can add: a name and a code cut to 100 characters, and an integer HTTP status.
    const thrown = [
        [Object.assign(new Error(SECRET), { name: 'FetchError', code: 'ECONNRESET' }),
            '{"stage":"work-item","errorName":"FetchError","code":"ECONNRESET","httpStatus":null}'],
        [Object.assign(new Error(SECRET), { name: 'N'.repeat(150), code: 'C'.repeat(150), status: 502 }),
            '{"stage":"work-item","errorName":"' + 'N'.repeat(100) + '","code":"' + 'C'.repeat(100) + '","httpStatus":502}'],
        [Object.assign(new Error(SECRET), { code: { detail: SECRET }, status: '502' }),
            '{"stage":"work-item","errorName":"Error","code":null,"httpStatus":null}'],
        [SECRET, '{"stage":"work-item","errorName":null,"code":null,"httpStatus":null}']
    ];
    for (const [value, json] of thrown) {
        h.jira.answer = () => {
            throw value;
        };
        assert.deepEqual(await h.run(eventFor('SB-19'), check), blockedWith(MESSAGE.workItem));
        assert.deepEqual(lines(), [LOG_TAG + json]);
    }
    h.jira.answer = null;

    // Expected blocks write nothing at all.
    h.workItem('SB-191', PROJECT_A, ['urgent'], ['REQ-191']);
    h.workItem('OTHER-19', PROJECT_B, ['specimen-SP-001'], ['REQ-191']);
    h.workItem('SB-192', PROJECT_A, ['specimen-SP-001'], ['REQ-192']);
    h.requirement('REQ-192', ['specimen-SP-001'], 'indeterminate');
    h.workItem('SB-193', PROJECT_A, ['specimen-SP-001']);
    h.workItem('EMPTY-19', PROJECT_C, ['specimen-SP-001'], ['REQ-191']);
    const expectedBlocks = [
        [eventFor('SB-19', { modifiedFields: { issuelinks: null } }), MESSAGE.lockedFields],
        [eventFor('SB-19', { modifiedFields: 'labels' }), MESSAGE.transitionData],
        [{ issue: {} }, MESSAGE.missingKey],
        [eventFor('SB-191'), MESSAGE.label],
        [eventFor('OTHER-19'), cannotBeDestroyed('SP-001', 'quarantined; not available')],
        [eventFor('SB-192'), blockedByRequirements('incomplete: REQ-192')],
        [eventFor('SB-193'), MESSAGE.noEvidence],
        [eventFor('EMPTY-19'), MESSAGE.noState]
    ];
    for (const [event, message] of expectedBlocks) {
        assert.deepEqual(await h.run(event, check), blockedWith(message), message);
        assert.deepEqual(lines(), [], message);
    }
});

test('destruction check: blocks unexpected faults and unusable repository answers, whatever the logger does', async (t) => {
    const h = await setup(t);
    h.workItem('SB-20', PROJECT_A, ['specimen-SP-001'], ['REQ-201']);
    h.requirement('REQ-201', ['specimen-SP-001']);
    const logFailure = (entry) => h.logs.push(entry);

    // A state that passes the shape checks, but whose specimen cannot be read.
    const unreadableSpecimen = {};
    Object.defineProperty(unreadableSpecimen, 'specimenId', {
        enumerable: true,
        get() {
            throw new Error(SECRET);
        }
    });
    const faulty = createDestructionCheck({
        requestJira: h.jira.requestJira,
        repository: { async getState(projectId) {
            return { projectId, dataset: { specimens: [unreadableSpecimen], capabilities: [] } };
        } },
        logFailure
    });
    assert.deepEqual(await h.run(eventFor('SB-20'), faulty), blockedWith(MESSAGE.unexpected));
    assert.deepEqual(h.logs, [{ stage: 'unexpected', errorName: 'Error', code: null, httpStatus: null }]);

    // Repository answers that are not the state of this project.
    for (const answer of [undefined, {}, { projectId: PROJECT_B, dataset: demoDataset() },
        { projectId: PROJECT_A, dataset: { specimens: [] } }]) {
        const odd = createDestructionCheck({ requestJira: h.jira.requestJira, repository: { getState: async () => answer }, logFailure });
        const name = String(JSON.stringify(answer));
        assert.deepEqual(await h.run(eventFor('SB-20'), odd), blockedWith(MESSAGE.stateUnreadable), name);
        assert.deepEqual(h.logs, [{ stage: 'project-state', errorName: null, code: 'UNEXPECTED_STATE', httpStatus: null }], name);
    }

    // A logger that throws changes no answer.
    const throwingLogger = createDestructionCheck({
        requestJira: h.jira.requestJira,
        repository: h.repository,
        logFailure: () => {
            throw new Error('logger unavailable');
        }
    });
    h.jira.answer = () => jiraResponse(500, {});
    assert.deepEqual(await h.run(eventFor('SB-20'), throwingLogger), blockedWith(MESSAGE.workItem));
    h.jira.answer = null;
    assert.deepEqual(await h.run(eventFor('SB-20'), throwingLogger), ALLOWED);
});

// ---------------------------------------------------------------------------
// Dependencies, scope, loading and production wiring
// ---------------------------------------------------------------------------

test('createDestructionCheck: type-checks its dependencies and touches neither Jira nor storage', (t) => {
    const asUser = t.mock.method(forgeApi, 'asUser', () => {
        throw new Error('asUser() must not be called');
    });
    const entity = t.mock.method(kvs, 'entity', () => {
        throw new Error('storage must not be used');
    });

    assert.throws(() => createDestructionCheck(null), TypeError);
    assert.throws(() => createDestructionCheck('dependencies'), TypeError);
    assert.throws(() => createDestructionCheck({ requestJira: 'requestJira' }), TypeError);
    assert.throws(() => createDestructionCheck({ logFailure: 1 }), TypeError);
    assert.throws(() => createDestructionCheck({ repository: {} }), TypeError);
    assert.throws(() => createDestructionCheck({ repository: { getState: 'getState' } }), TypeError);
    assert.equal(typeof createDestructionCheck(), 'function');
    assert.equal(typeof createDestructionCheck({}), 'function');
    assert.equal(asUser.mock.callCount(), 0);
    assert.equal(entity.mock.callCount(), 0);
});

test('manifest.yml still grants read:jira-work, which modifiedFields depends on', () => {
    // Read as text, so no YAML parser is needed. Line endings are normalized
    // because a Windows checkout may turn LF into CRLF.
    const manifest = fs.readFileSync(path.join(__dirname, '..', 'manifest.yml'), 'utf8').replace(/\r\n/g, '\n');
    const block = /^permissions:\n {2}scopes:\n((?: {4}.*\n)+)/m.exec(manifest);
    assert.ok(block, 'manifest.yml must have a permissions.scopes list');
    const scopes = block[1].split('\n')
        .map((line) => line.trim())
        .filter((line) => line.startsWith('- '))
        .map((line) => line.slice(2).trim());
    assert.ok(scopes.includes('read:jira-work'), 'read:jira-work must be listed under permissions.scopes');
    assert.ok(scopes.includes('storage:app'), 'storage:app must be listed under permissions.scopes');
    // The validator module still runs this module's validate.
    assert.match(manifest, /\n {4}- key: destruction-check-fn\n {6}handler: destructionCheck\.validate\n/);
    assert.match(manifest, /\n {4}- key: specimen-destruction-check\n(?: {6}.*\n)* {6}function: destruction-check-fn\n/);
});

test('loading: requiring the module touches neither Jira nor storage, and validate stays a function', (t) => {
    const asUser = t.mock.method(forgeApi, 'asUser', () => {
        throw new Error('asUser() must not be called');
    });
    const entity = t.mock.method(kvs, 'entity', () => {
        throw new Error('storage must not be used');
    });
    const transact = t.mock.method(kvs, 'transact', () => {
        throw new Error('storage must not be used');
    });

    // Load a fresh copy of the module, then put the cached one back.
    const modulePath = require.resolve('./destructionCheck');
    const cached = require.cache[modulePath];
    delete require.cache[modulePath];
    let fresh;
    try {
        fresh = require('./destructionCheck');
    } finally {
        require.cache[modulePath] = cached;
    }

    assert.notEqual(fresh, cached.exports);
    assert.equal(typeof fresh.validate, 'function');
    assert.equal(typeof fresh.createDestructionCheck, 'function');
    assert.equal(typeof validate, 'function');
    assert.equal(asUser.mock.callCount(), 0);
    assert.equal(entity.mock.callCount(), 0);
    assert.equal(transact.mock.callCount(), 0);
});

test('production wiring: validate calls api.asUser() for every Jira request and only reads the Forge entity store', async (t) => {
    const consoleError = t.mock.method(console, 'error', () => {});
    // The entity store client is replaced by one over an in-memory store that
    // the real register loaded with the demo data.
    const memory = createInMemoryStateStore();
    assert.deepEqual(await createSpecimenRegister(createProjectRepository(memory)).initializeDemoProject(PROJECT_A),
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
                throw new Error('the validator must not write');
            },
            async delete() {
                throw new Error('the validator must not write');
            }
        };
    });
    const transact = t.mock.method(kvs, 'transact', () => {
        throw new Error('the validator must not write');
    });
    const jira = createFakeJira();
    jira.setIssue('SB-21', {
        labels: ['specimen-SP-001'],
        issuelinks: [blocksLink('REQ-211'), blocksLink('REQ-212')],
        project: projectField(PROJECT_A)
    });
    jira.setIssue('REQ-211', { labels: ['specimen-SP-001'], project: projectField(PROJECT_A), status: statusIn('done') });
    jira.setIssue('REQ-212', { labels: ['specimen-SP-001'], project: projectField(PROJECT_A), status: statusIn('done') });
    const asUser = t.mock.method(forgeApi, 'asUser', () => ({ requestJira: jira.requestJira }));

    assert.deepEqual(await validate(eventFor('SB-21')), ALLOWED);
    assert.deepEqual(jira.paths(), [workItemPath('SB-21'), requirementPath('REQ-211'), requirementPath('REQ-212')]);
    assert.deepEqual(jira.problems, []);
    // One api.asUser() per Jira request, and exactly one storage read.
    assert.equal(asUser.mock.callCount(), 3);
    assert.deepEqual(entityNames, ['specimenbudget-state']);
    assert.deepEqual(readKeys, [storageKeyFor(PROJECT_A)]);
    assert.equal(transact.mock.callCount(), 0);
    assert.equal(consoleError.mock.callCount(), 0);
});
