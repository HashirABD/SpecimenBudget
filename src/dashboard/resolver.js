// Forge resolver for the SpecimenBudget project dashboard (backend only).
//
// HOW A CALL ARRIVES
//   The dashboard page runs in the browser and calls, for example,
//   invoke('getDashboard') from @forge/bridge. Forge routes that call to this
//   module's `handler` export, which the manifest's function entry names as
//   `dashboard/resolver.handler`. The Resolver class from @forge/resolver then
//   passes the function registered under that key one object:
//   { payload, context }.
//     payload  whatever the browser sent. UNTRUSTED.
//     context  built by Forge on the server: the calling user's accountId,
//              accountType and the extension context with the current
//              project. Forge guarantees it cannot be altered by the browser.
//   Every call is handed to the dashboard service (dashboardService.js), which
//   checks the context, the user's Jira permissions and the payload before it
//   delegates to the Specimen Register and Specimen Recovery services.
//
// ERRORS
//   Every function is wrapped by withErrorHandling():
//     - An error named NEEDS_AUTHENTICATION_ERR is re-thrown untouched. Jira only
//       shows its "Allow access" prompt when the resolver call itself fails with
//       that error, so it must never be caught and turned into a response.
//     - MalformedStateError becomes { status: 'malformed-state' }.
//     - InvalidProjectIdError becomes { status: 'invalid-context' }.
//     - Anything else becomes { status: 'error' }.
//   These responses carry at most a generic message. Each caught error is logged once,
//   as one line with the function key, error name, code and HTTP status. The
//   payload, the context, stored data and error messages are never logged,
//   because they can contain project data.
//
// LOADING
//   Requiring this module touches neither storage nor Jira. The real service
//   is built on the first call, inside the error wrapper.

'use strict';

// @forge/resolver is compiled from TypeScript: its Resolver class is the
// module's `default` export, so CommonJS code must read `.default`.
const Resolver = require('@forge/resolver').default;

const {
    createForgeStateStore,
    createProjectRepository,
    InvalidProjectIdError,
    MalformedStateError
} = require('../storage/projectRepository');
const { createJiraPermissionChecker } = require('./jiraPermissions');
const {
    createDashboardService,
    DASHBOARD_FUNCTION_KEYS,
    NEEDS_AUTHENTICATION_ERR
} = require('./dashboardService');

// Every log line starts with this tag, so the lines are easy to find with
// `forge logs`.
const LOG_TAG = 'SB_DASHBOARD ';

// Logged strings are cut to this length.
const MAX_LOGGED_STRING_LENGTH = 100;

// Messages shown to the user. They are deliberately generic: details stay in
// the logs, and even there only as names and codes.
const MALFORMED_STATE_MESSAGE =
    'The SpecimenBudget data stored for this project is not valid, so it cannot be shown or changed. ' +
    'Ask your Jira administrator to check the app logs.';
const GENERIC_ERROR_MESSAGE =
    'Something went wrong. Try again, and contact your Jira administrator if the problem continues.';

// ---------------------------------------------------------------------------
// Error handling
// ---------------------------------------------------------------------------

function loggableString(value) {
    return typeof value === 'string' ? value.slice(0, MAX_LOGGED_STRING_LENGTH) : null;
}

// Storage errors (ForgeKvsAPIError) keep the status in responseDetails.status,
// Forge HTTP errors in status, and PermissionCheckError in httpStatus.
function httpStatusOf(error) {
    const candidates = [error.httpStatus, error.status, error.responseDetails && error.responseDetails.status];
    const status = candidates.find((value) => Number.isInteger(value));
    return status === undefined ? null : status;
}

/** The only facts about an error that are ever logged: its name, code and HTTP status. */
function describeError(error) {
    if (typeof error !== 'object' || error === null) {
        return { errorName: typeof error, code: null, httpStatus: null };
    }
    return {
        errorName: loggableString(error.name),
        code: Number.isInteger(error.code) ? error.code : loggableString(error.code),
        httpStatus: httpStatusOf(error)
    };
}

function logError(functionKey, error) {
    try {
        console.error(LOG_TAG + JSON.stringify({ functionKey, ...describeError(error) }));
    } catch (ignored) {
        // Describing an unusual error must never replace the original failure.
        console.error(LOG_TAG + JSON.stringify({ functionKey, errorName: 'undescribable' }));
    }
}

/**
 * Wraps one resolver function so that a fault becomes a safe response, except
 * for the error Jira needs to show its "Allow access" prompt.
 *
 * @param {string}   functionKey used in log lines
 * @param {Function} fn          async ({ payload, context }) => response
 */
function withErrorHandling(functionKey, fn) {
    if (typeof fn !== 'function') {
        throw new TypeError('fn must be a function');
    }
    return async (request) => {
        try {
            return await fn(request);
        } catch (error) {
            if (typeof error === 'object' && error !== null && error.name === NEEDS_AUTHENTICATION_ERR) {
                throw error;
            }
            logError(functionKey, error);
            if (error instanceof MalformedStateError) {
                return { status: 'malformed-state', message: MALFORMED_STATE_MESSAGE };
            }
            if (error instanceof InvalidProjectIdError) {
                return { status: 'invalid-context' };
            }
            return { status: 'error', message: GENERIC_ERROR_MESSAGE };
        }
    };
}

// ---------------------------------------------------------------------------
// Function map
// ---------------------------------------------------------------------------

/**
 * Builds the map of resolver functions, one per dashboard function key. Each
 * one passes the trusted context and the untrusted payload to the service
 * method with the same name. Tests call these functions directly with
 * { payload, context }, so they never depend on how the Resolver class
 * unpacks a Forge invocation.
 *
 * @param {Function} getService () => service from createDashboardService(). It
 *        is called inside the error wrapper on every call, so a failure to
 *        build the service is handled like any other fault.
 */
function createResolverFunctions(getService) {
    if (typeof getService !== 'function') {
        throw new TypeError('getService must be a function');
    }
    const functions = {};
    DASHBOARD_FUNCTION_KEYS.forEach((functionKey) => {
        functions[functionKey] = withErrorHandling(functionKey, ({ payload, context }) =>
            getService()[functionKey](context, payload));
    });
    return Object.freeze(functions);
}

// ---------------------------------------------------------------------------
// Production wiring
// ---------------------------------------------------------------------------

// Built on first use and then reused while Forge keeps this module loaded.
// It holds no per-user or per-request data: every call checks the caller's
// permissions afresh, and createJiraPermissionChecker() calls asUser() on each
// request, so it always acts as the current caller.
let productionService = null;

function getProductionService() {
    if (productionService === null) {
        productionService = createDashboardService({
            repository: createProjectRepository(createForgeStateStore()),
            permissionChecker: createJiraPermissionChecker()
        });
    }
    return productionService;
}

const resolver = new Resolver();
const productionFunctions = createResolverFunctions(getProductionService);
DASHBOARD_FUNCTION_KEYS.forEach((functionKey) => {
    resolver.define(functionKey, productionFunctions[functionKey]);
});

// The entry point named in manifest.yml.
const handler = resolver.getDefinitions();

module.exports = {
    handler,
    createResolverFunctions,
    withErrorHandling,
    DASHBOARD_FUNCTION_KEYS
};
