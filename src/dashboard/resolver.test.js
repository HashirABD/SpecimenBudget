// UNIT TESTS for src/dashboard/resolver.js.
//
// The tests call the exported function map (createResolverFunctions) and the
// error wrapper (withErrorHandling) directly with { payload, context }. They
// never call `handler`, so they do not depend on how the @forge/resolver
// Resolver class unpacks a Forge invocation. Requiring resolver.js is safe
// outside Forge: the production service, which would use hosted storage and
// Jira, is only built on the first call through `handler`.
//
// Every test that expects a log line replaces console.error with a silent
// mock (t.mock.method), so the lines can be checked and passing runs print
// nothing. Jira is never called: permission checks use fakes.
//
// Run with: npm test

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

// The error @forge/api throws until the user has allowed the app access.
// Only the class is used here; nothing is sent.
const { NeedsAuthenticationError } = require('@forge/api');

const { handler, createResolverFunctions, withErrorHandling, DASHBOARD_FUNCTION_KEYS } = require('./resolver');
const { createDashboardService, NEEDS_AUTHENTICATION_ERR } = require('./dashboardService');
const { createJiraPermissionChecker } = require('./jiraPermissions');
const {
    createProjectRepository,
    storageKeyFor,
    InvalidProjectIdError,
    MalformedStateError
} = require('../storage/projectRepository');
const { createInMemoryStateStore } = require('../storage/inMemoryStateStore');

// ---------------------------------------------------------------------------
// Constants and helpers
// ---------------------------------------------------------------------------

// The function keys of the spec's resolver contract table, in table order.
const CONTRACT_KEYS = Object.freeze([
    'getDashboard',
    'previewAllocation',
    'previewRecovery',
    'initializeDemo',
    'saveAllocation',
    'quarantineSpecimen',
    'authorizeReserve'
]);

const PROJECT = '10202';
const LOG_TAG = 'SB_DASHBOARD ';

// Looks like a credential. It must never appear in a response or a log line.
const SECRET = 'api_token=ATATT3xFfGF0Secret';

/** A trusted resolver context shaped like the one Forge builds for a jira:projectPage. */
function ctx(projectId = PROJECT) {
    return {
        accountId: 'acc-1',
        accountType: 'licensed',
        extension: { type: 'jira:projectPage', project: { id: projectId, key: 'SB', type: 'software' } }
    };
}

/** Replaces console.error for one test with a silent mock that records every call. */
function silenceConsoleError(t) {
    return t.mock.method(console, 'error', () => {});
}

/** The arguments of every captured console.error call. */
function loggedArguments(consoleError) {
    return consoleError.mock.calls.map((call) => call.arguments);
}

/** Checks the format of every captured log line and returns the JSON entry of each. */
function loggedEntries(consoleError) {
    return loggedArguments(consoleError).map((args) => {
        assert.equal(args.length, 1);
        assert.equal(typeof args[0], 'string');
        assert.ok(args[0].startsWith(LOG_TAG), args[0]);
        return JSON.parse(args[0].slice(LOG_TAG.length));
    });
}

/** Wraps a function that always throws `fault` and calls it once, the way the resolver would. */
function callFailing(functionKey, fault) {
    const wrapped = withErrorHandling(functionKey, async () => {
        throw fault;
    });
    return wrapped({ payload: undefined, context: ctx() });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('resolver: withErrorHandling', () => {
    it('re-throws NEEDS_AUTHENTICATION_ERR as the same object, without logging', async (t) => {
        const consoleError = silenceConsoleError(t);
        // The real error class from @forge/api, and a bare object with the same name.
        const forgeError = new NeedsAuthenticationError(
            'Authentication required', 'atlassian-token-service-key', { isExpectedError: true });
        assert.equal(forgeError.name, NEEDS_AUTHENTICATION_ERR);

        for (const authError of [forgeError, { name: NEEDS_AUTHENTICATION_ERR }]) {
            await assert.rejects(callFailing('getDashboard', authError), (error) => error === authError);
        }
        assert.equal(consoleError.mock.callCount(), 0);
    });

    it('maps MalformedStateError to malformed-state with a generic message', async (t) => {
        const consoleError = silenceConsoleError(t);
        const fault = new MalformedStateError(PROJECT, ['dataset.specimens[0].name holds ' + SECRET]);

        const result = await callFailing('getDashboard', fault);
        assert.deepEqual(Object.keys(result), ['status', 'message']);
        assert.equal(result.status, 'malformed-state');
        assert.equal(typeof result.message, 'string');
        assert.ok(result.message.length > 0);
        assert.equal(result.message.includes(SECRET), false);

        assert.deepEqual(loggedEntries(consoleError), [
            { functionKey: 'getDashboard', errorName: 'MalformedStateError', code: 'MALFORMED_STATE', httpStatus: null }
        ]);
        assert.equal(JSON.stringify(loggedArguments(consoleError)).includes(SECRET), false);
    });

    it('maps InvalidProjectIdError to invalid-context', async (t) => {
        const consoleError = silenceConsoleError(t);
        assert.deepEqual(await callFailing('previewAllocation', new InvalidProjectIdError('0123')),
            { status: 'invalid-context' });
        assert.deepEqual(loggedEntries(consoleError), [
            { functionKey: 'previewAllocation', errorName: 'InvalidProjectIdError', code: 'INVALID_PROJECT_ID', httpStatus: null }
        ]);
    });

    it('answers any other error with one generic message and logs only its name, code and HTTP status', async (t) => {
        const consoleError = silenceConsoleError(t);
        // [the fault, the log entry it must produce, without functionKey]
        const faults = [
            [Object.assign(new Error('Request failed with ' + SECRET), { code: 'ECONNRESET', status: 503 }),
                { errorName: 'Error', code: 'ECONNRESET', httpStatus: 503 }],
            // Shaped like a ForgeKvsAPIError, which keeps its HTTP status in responseDetails.
            [Object.assign(new Error(SECRET), {
                name: 'ForgeKvsAPIError',
                code: 'INTERNAL_SERVER_ERROR',
                responseDetails: { status: 500, message: SECRET }
            }), { errorName: 'ForgeKvsAPIError', code: 'INTERNAL_SERVER_ERROR', httpStatus: 500 }],
            // A thrown string is nothing but a message.
            [SECRET, { errorName: 'string', code: null, httpStatus: null }]
        ];
        const messages = new Set();
        for (const [fault, expected] of faults) {
            consoleError.mock.resetCalls();
            const result = await callFailing('saveAllocation', fault);
            assert.deepEqual(Object.keys(result), ['status', 'message']);
            assert.equal(result.status, 'error');
            assert.equal(result.message.includes(SECRET), false);
            messages.add(result.message);

            const entries = loggedEntries(consoleError);
            assert.equal(entries.length, 1);
            assert.deepEqual(Object.keys(entries[0]), ['functionKey', 'errorName', 'code', 'httpStatus']);
            assert.deepEqual(entries[0], { functionKey: 'saveAllocation', ...expected });
            assert.equal(JSON.stringify(loggedArguments(consoleError)).includes(SECRET), false);
        }
        // The message does not depend on the error.
        assert.equal(messages.size, 1);
    });

    it('requires a function to wrap', () => {
        assert.throws(() => withErrorHandling('getDashboard', 'not a function'), TypeError);
    });
});

describe('resolver: createResolverFunctions', () => {
    it('defines exactly the seven contract functions, and exports the handler the manifest names', () => {
        assert.deepEqual([...DASHBOARD_FUNCTION_KEYS], CONTRACT_KEYS);
        const functions = createResolverFunctions(() => ({}));
        assert.deepEqual(Object.keys(functions), CONTRACT_KEYS);
        assert.ok(Object.isFrozen(functions));
        // `handler` is never called here: see the comment at the top of this file.
        assert.equal(typeof handler, 'function');
        assert.throws(() => createResolverFunctions({}), TypeError);
    });

    it('passes the context and then the payload to the service method of the same name', async () => {
        const calls = [];
        const service = {};
        for (const key of CONTRACT_KEYS) {
            service[key] = async (...args) => {
                calls.push({ key, args });
                return { status: 'ok', answeredBy: key };
            };
        }
        let lookups = 0;
        const functions = createResolverFunctions(() => {
            lookups += 1;
            return service;
        });

        for (const key of CONTRACT_KEYS) {
            const context = ctx();
            const payload = { sentTo: key };
            assert.deepEqual(await functions[key]({ payload, context }), { status: 'ok', answeredBy: key });
            const call = calls[calls.length - 1];
            assert.equal(call.key, key);
            assert.equal(call.args.length, 2);
            assert.equal(call.args[0], context);
            assert.equal(call.args[1], payload);
        }
        assert.equal(calls.length, CONTRACT_KEYS.length);
        // The service is looked up on every call, inside the error wrapper.
        assert.equal(lookups, CONTRACT_KEYS.length);
    });

    it('answers a failure to build the service like any other fault', async (t) => {
        const consoleError = silenceConsoleError(t);
        const functions = createResolverFunctions(() => {
            throw new Error('cannot build the service: ' + SECRET);
        });
        const result = await functions.getDashboard({ payload: undefined, context: ctx() });
        assert.equal(result.status, 'error');
        assert.deepEqual(loggedEntries(consoleError),
            [{ functionKey: 'getDashboard', errorName: 'Error', code: null, httpStatus: null }]);
        assert.equal(JSON.stringify(loggedArguments(consoleError)).includes(SECRET), false);
    });
});

describe('resolver: end to end over the real dashboard service and the in-memory store', () => {
    const adminChecker = () => ({
        async checkProjectPermissions() {
            return { canBrowse: true, canAdminister: true };
        }
    });

    // The real dashboard service with its default logger, as in production,
    // but over the in-memory store and the given permission checker.
    function setupRealService(permissionChecker = adminChecker()) {
        const store = createInMemoryStateStore();
        const service = createDashboardService({ repository: createProjectRepository(store), permissionChecker });
        return { store, functions: createResolverFunctions(() => service) };
    }

    it('reports malformed stored state from every function, and never repairs or overwrites it', async (t) => {
        const consoleError = silenceConsoleError(t);
        const { store, functions } = setupRealService();
        const key = storageKeyFor(PROJECT);
        // getState refuses this record: the dataset is not valid, and the error
        // it raises quotes the unknown plan kind, which stands for project data.
        const corrupt = {
            schemaVersion: 1,
            version: 3,
            projectId: PROJECT,
            dataset: { specimens: 'not a list' },
            allocationPlan: { kind: SECRET }
        };
        store.putRaw(key, corrupt);
        const payloads = {
            saveAllocation: { basedOnVersion: 3 },
            quarantineSpecimen: { specimenId: 'SP-001', basedOnVersion: 3, confirmed: true },
            authorizeReserve: { specimenId: 'SP-004', basedOnVersion: 3, confirmed: true }
        };

        for (const functionKey of CONTRACT_KEYS) {
            const result = await functions[functionKey]({ payload: payloads[functionKey], context: ctx() });
            assert.equal(result.status, 'malformed-state', functionKey);
            assert.equal(result.message.includes(SECRET), false, functionKey);
        }
        // Nothing repaired the record, and initializeDemo did not replace it with demo data.
        assert.deepEqual(store.peekRaw(key), corrupt);
        assert.deepEqual(loggedEntries(consoleError), CONTRACT_KEYS.map((functionKey) =>
            ({ functionKey, errorName: 'MalformedStateError', code: 'MALFORMED_STATE', httpStatus: null })));
        assert.equal(JSON.stringify(loggedArguments(consoleError)).includes(SECRET), false);
    });

    it('lets NEEDS_AUTHENTICATION_ERR from the Jira request through the service and the wrapper unchanged', async (t) => {
        const consoleError = silenceConsoleError(t);
        const authError = new NeedsAuthenticationError(
            'Authentication required', 'atlassian-token-service-key', { isExpectedError: true });
        const { functions } = setupRealService(createJiraPermissionChecker(async () => {
            throw authError;
        }));
        await assert.rejects(functions.getDashboard({ payload: undefined, context: ctx() }), (error) => error === authError);
        assert.equal(consoleError.mock.callCount(), 0);
    });

    it('answers an HTTP 403 from mypermissions with permission-check-failed and logs it exactly once', async (t) => {
        const consoleError = silenceConsoleError(t);
        const requestJira = async () => ({ status: 403, json: async () => ({ errorMessages: [SECRET] }) });
        const { functions } = setupRealService(createJiraPermissionChecker(requestJira));

        assert.deepEqual(await functions.getDashboard({ payload: undefined, context: ctx() }),
            { status: 'permission-check-failed' });
        assert.deepEqual(loggedArguments(consoleError), [[
            'SB_DASHBOARD {"functionKey":"getDashboard","errorName":"PermissionCheckError",' +
            '"code":"PERMISSION_CHECK_FAILED","httpStatus":403}'
        ]]);
    });

    it('answers a storage fault with a generic error and logs its HTTP status', async (t) => {
        const consoleError = silenceConsoleError(t);
        const { store, functions } = setupRealService();
        store.injectFailure('get', Object.assign(new Error('storage unavailable: ' + SECRET), {
            name: 'ForgeKvsAPIError',
            code: 'INTERNAL_SERVER_ERROR',
            responseDetails: { status: 500 }
        }));

        const result = await functions.getDashboard({ payload: undefined, context: ctx() });
        assert.equal(result.status, 'error');
        assert.equal(result.message.includes(SECRET), false);
        assert.deepEqual(loggedEntries(consoleError),
            [{ functionKey: 'getDashboard', errorName: 'ForgeKvsAPIError', code: 'INTERNAL_SERVER_ERROR', httpStatus: 500 }]);
        assert.equal(JSON.stringify(loggedArguments(consoleError)).includes(SECRET), false);
    });
});
