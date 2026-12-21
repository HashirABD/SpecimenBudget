// SpecimenBudget dashboard service (backend only).
//
// This is the security gate between the dashboard's Forge resolver and the
// existing Specimen Register and Specimen Recovery services. resolver.js calls
// one method per resolver function, passing the resolver's `context` and the
// client's `payload`. This module has no Forge imports: the repository and the
// permission checker are injected, so unit tests can run it over the in-memory
// store with fake permission checkers.
//
// TRUST BOUNDARY
//   Trusted: the resolver `context`. Forge builds it on the server and
//   guarantees it cannot be altered by the browser, so it is safe to use for
//   authorization. Only these fields are used:
//     context.accountId                 the calling user (must be present)
//     context.accountType               must be 'licensed' when present
//     context.extension.project.id      the project the dashboard is open in
//     context.extension.project.key     shown in the UI, never used for access
//   Untrusted: the `payload`. The browser builds it, so anyone can send any
//   value. A payload can never choose the project, a plan or a specimen flag:
//   every function accepts only the keys listed in DASHBOARD_FUNCTIONS below,
//   and any other key (for example `projectId`) is refused.
//
// ORDER OF CHECKS (the same for every function)
//   1. Trusted identity: refuse a missing account ('forbidden') or a missing or
//      invalid project ID ('invalid-context'). No Jira or storage call happens
//      before this step passes.
//   2. Permission check: exactly one fresh call to the permission checker, as
//      the user, for the context project. Nothing is cached between calls.
//      A failed check is logged (see LOGGING below) and refused with
//      'permission-check-failed'.
//   3. Access level: reads need Browse; changes need Browse and Administer.
//      Otherwise 'forbidden'.
//   4. Payload allowlist: 'invalid-request' for anything unexpected.
//   5. Delegation. getDashboard returns one repository snapshot. The other
//      functions return the service results unchanged, except that
//      saveAllocation adds its own version checks and success result (see the
//      saveAllocation delegate below).
//
// WHAT THIS MODULE DOES NOT DO
//   It contains no allocation, validation or recovery rules. Feasibility,
//   eligibility and the steps a replacement specimen must repeat all come from
//   the services. It never authorizes a reserve or saves an allocation on its
//   own initiative, and it never accepts a plan from the client.
//
// ERRORS
//   Expected outcomes are returned as { status, ... }. Faults (malformed stored
//   state, storage errors) are thrown and turned into safe responses by the
//   error wrapper in resolver.js. A permission check error named
//   NEEDS_AUTHENTICATION_ERR is re-thrown so that Jira can show its
//   "Allow access" prompt.
//
// LOGGING
//   A failed permission check never reaches the resolver's logger, because it
//   is answered here with 'permission-check-failed'. So this module logs it
//   itself: one call to logFailure(entry) per failed check, where entry is
//   exactly { functionKey, errorName, code, httpStatus } and a missing field is
//   null. The default logFailure writes the same one-line format as resolver.js:
//     SB_DASHBOARD {"functionKey":"getDashboard","errorName":"PermissionCheckError",
//                   "code":"PERMISSION_CHECK_FAILED","httpStatus":403}
//   The error message, the response body, the payload and the context are
//   never logged, because they can contain project data. NEEDS_AUTHENTICATION_ERR
//   is not logged: it is the normal first step for a new user, not a fault.

'use strict';

const { createSpecimenRegister } = require('../services/specimenRegister');
const { createSpecimenRecovery } = require('../services/specimenRecovery');
const { PROJECT_ID_PATTERN } = require('../storage/projectRepository');

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// The `name` of the error Forge throws when the user has not yet allowed the
// app to act on their behalf. @forge/api 8.6.0 sets this name on its
// NeedsAuthenticationError but does not export the constant from its main
// entry point, so it is declared here. Platform errors are identified by name.
const NEEDS_AUTHENTICATION_ERR = 'NEEDS_AUTHENTICATION_ERR';

// The only account type allowed to use the dashboard, when Forge reports one.
// Other values are 'unlicensed', 'customer' (Jira Service Management portal
// users) and 'anonymous'.
const LICENSED_ACCOUNT_TYPE = 'licensed';

// The two access levels a function can require.
const ACCESS_BROWSE = 'browse';
const ACCESS_ADMINISTER = 'administer';

// Every resolver function the dashboard exposes: the access level it needs and
// the only payload keys it accepts. This table is the payload allowlist.
const DASHBOARD_FUNCTIONS = Object.freeze({
    getDashboard: Object.freeze({ access: ACCESS_BROWSE, payloadKeys: Object.freeze([]) }),
    previewAllocation: Object.freeze({ access: ACCESS_BROWSE, payloadKeys: Object.freeze([]) }),
    previewRecovery: Object.freeze({ access: ACCESS_BROWSE, payloadKeys: Object.freeze([]) }),
    initializeDemo: Object.freeze({ access: ACCESS_ADMINISTER, payloadKeys: Object.freeze([]) }),
    saveAllocation: Object.freeze({ access: ACCESS_ADMINISTER, payloadKeys: Object.freeze(['basedOnVersion']) }),
    quarantineSpecimen: Object.freeze({
        access: ACCESS_ADMINISTER,
        payloadKeys: Object.freeze(['specimenId', 'basedOnVersion', 'confirmed'])
    }),
    authorizeReserve: Object.freeze({
        access: ACCESS_ADMINISTER,
        payloadKeys: Object.freeze(['specimenId', 'basedOnVersion', 'confirmed'])
    })
});

// The resolver function keys, in the order resolver.js registers them.
const DASHBOARD_FUNCTION_KEYS = Object.freeze(Object.keys(DASHBOARD_FUNCTIONS));

// Recovery service actions and the access level each one needs. Used by the
// per-request canAccess callback. Unknown actions are always refused.
const RECOVERY_ACTION_ACCESS = Object.freeze({
    previewRecovery: ACCESS_BROWSE,
    quarantineSpecimen: ACCESS_ADMINISTER,
    authorizeReserve: ACCESS_ADMINISTER
});

// The same log tag and string length limit that resolver.js uses, so every
// dashboard log line can be found with one search in `forge logs`.
const LOG_TAG = 'SB_DASHBOARD ';
const MAX_LOGGED_STRING_LENGTH = 100;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value) {
    return typeof value === 'string' && value.trim() !== '';
}

// The default logFailure: one console.error line in the resolver.js format.
function logToConsole(entry) {
    console.error(LOG_TAG + JSON.stringify(entry));
}

function loggableString(value) {
    return typeof value === 'string' ? value.slice(0, MAX_LOGGED_STRING_LENGTH) : null;
}

/**
 * The only facts about a failed permission check that are ever logged. The
 * error message is left out on purpose, because it can quote the Jira
 * response. A field that is missing, or has an unexpected type, is null.
 *
 * @param {string} functionKey the resolver function that was called
 * @param {*}      error       what the checker threw, or null when it returned a non-object
 */
function describePermissionFailure(functionKey, error) {
    const details = typeof error === 'object' && error !== null ? error : {};
    // PermissionCheckError keeps the HTTP status in httpStatus. Forge's own
    // HTTP errors from requestJira, such as PROXY_ERR, keep it in status.
    const httpStatus = [details.httpStatus, details.status].find((value) => Number.isInteger(value));
    return {
        functionKey,
        errorName: loggableString(details.name),
        code: Number.isInteger(details.code) ? details.code : loggableString(details.code),
        httpStatus: httpStatus === undefined ? null : httpStatus
    };
}

// Unknown levels are refused, so a typo can never open a function up.
function hasAccess(level, permissions) {
    if (level === ACCESS_ADMINISTER) {
        return permissions.canAdminister === true;
    }
    if (level === ACCESS_BROWSE) {
        return permissions.canBrowse === true;
    }
    return false;
}

/**
 * Step 1. Reads the caller and the project from the trusted resolver context.
 * Returns { projectId, project } or { refusal } with the response to send.
 */
function readTrustedIdentity(context) {
    const trusted = isPlainObject(context) ? context : {};

    // Forge sets accountId for a logged-in user. Without it there is nobody
    // whose Jira permissions could be checked.
    if (!isNonEmptyString(trusted.accountId)) {
        return { refusal: { status: 'forbidden' } };
    }
    // accountType is optional in the context. When it is there, it must say
    // 'licensed': portal customers, anonymous and unlicensed users are refused.
    if (trusted.accountType !== undefined && trusted.accountType !== LICENSED_ACCOUNT_TYPE) {
        return { refusal: { status: 'forbidden' } };
    }

    // For a jira:projectPage module the extension context names the project.
    const extension = isPlainObject(trusted.extension) ? trusted.extension : {};
    const project = isPlainObject(extension.project) ? extension.project : {};
    if (typeof project.id !== 'string' || !PROJECT_ID_PATTERN.test(project.id)) {
        return { refusal: { status: 'invalid-context' } };
    }

    return {
        projectId: project.id,
        // The key is for display only. Access is always decided by the ID.
        project: Object.freeze({ id: project.id, key: typeof project.key === 'string' ? project.key : null })
    };
}

/**
 * Step 4. Checks the untrusted payload against a function's allowed keys.
 * undefined and null count as an empty payload. Values are not checked here:
 * the services validate them, except where a function below says otherwise.
 * Returns { payload } (always a plain object) or { refusal }.
 */
function readPayload(payload, allowedKeys) {
    if (payload === undefined || payload === null) {
        return { payload: {} };
    }
    if (!isPlainObject(payload)) {
        return { refusal: { status: 'invalid-request', errors: [{ code: 'invalidPayload' }] } };
    }
    const unexpected = Object.keys(payload).filter((key) => !allowedKeys.includes(key));
    if (unexpected.length > 0) {
        return {
            refusal: {
                status: 'invalid-request',
                errors: unexpected.map((field) => ({ code: 'unexpectedField', field }))
            }
        };
    }
    return { payload };
}

/**
 * Builds the recovery service's canAccess callback for ONE request. It only
 * ever grants an action on this request's trusted project, using this
 * request's permission result, so it never triggers a second Jira call.
 */
function bindRecoveryAccess(trustedProjectId, permissions) {
    return async (request) => {
        if (!isPlainObject(request) || request.projectId !== trustedProjectId) {
            return false;
        }
        const level = Object.hasOwn(RECOVERY_ACTION_ACCESS, request.action)
            ? RECOVERY_ACTION_ACCESS[request.action]
            : null;
        return level !== null && hasAccess(level, permissions);
    };
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/**
 * @param {object}   dependencies
 * @param {object}   dependencies.repository        from createProjectRepository()
 * @param {object}   dependencies.permissionChecker { checkProjectPermissions(projectId) }, for
 *                                                  example from createJiraPermissionChecker()
 * @param {object}   [dependencies.register]        defaults to createSpecimenRegister(repository)
 * @param {Function} [dependencies.createRecovery]  defaults to createSpecimenRecovery; it is called
 *                                                  as createRecovery(repository, canAccess) per request
 * @param {Function} [dependencies.logFailure]      (entry) => void, called once per failed permission
 *                                                  check (see LOGGING above). Defaults to console.error
 *                                                  in the resolver.js format. Its return value is ignored.
 * The register and the recovery factory must work over the same repository.
 */
function createDashboardService(dependencies) {
    const { repository, permissionChecker } = isPlainObject(dependencies) ? dependencies : {};
    if (!repository || typeof repository.getState !== 'function') {
        throw new TypeError('repository must come from createProjectRepository()');
    }
    if (!permissionChecker || typeof permissionChecker.checkProjectPermissions !== 'function') {
        throw new TypeError('permissionChecker must implement checkProjectPermissions(projectId)');
    }

    // Production uses the real services. Tests may inject their own.
    const register = dependencies.register === undefined
        ? createSpecimenRegister(repository)
        : dependencies.register;
    const createRecovery = dependencies.createRecovery === undefined
        ? createSpecimenRecovery
        : dependencies.createRecovery;
    if (!register || ['generateAllocation', 'saveAllocation', 'initializeDemoProject']
        .some((name) => typeof register[name] !== 'function')) {
        throw new TypeError('register must come from createSpecimenRegister()');
    }
    if (typeof createRecovery !== 'function') {
        throw new TypeError('createRecovery must be a function such as createSpecimenRecovery');
    }
    const logFailure = dependencies.logFailure === undefined ? logToConsole : dependencies.logFailure;
    if (typeof logFailure !== 'function') {
        throw new TypeError('logFailure must be a function');
    }

    // Logs one failed permission check. Logging must never change the
    // response, so an error thrown while logging is ignored.
    function recordPermissionFailure(functionKey, error) {
        try {
            logFailure(describePermissionFailure(functionKey, error));
        } catch (ignored) {
            // The request is refused with 'permission-check-failed' either way.
        }
    }

    /**
     * Step 2. Exactly one permission check per call. Returns
     * { permissions: { canBrowse, canAdminister } } or { refusal }.
     */
    async function checkPermissions(functionKey, projectId) {
        let result;
        try {
            result = await permissionChecker.checkProjectPermissions(projectId);
        } catch (error) {
            // Let the "Allow access" prompt through, unlogged. Every other
            // failure is logged once and fails closed.
            if (error && error.name === NEEDS_AUTHENTICATION_ERR) {
                throw error;
            }
            recordPermissionFailure(functionKey, error);
            return { refusal: { status: 'permission-check-failed' } };
        }
        if (!isPlainObject(result)) {
            // Nothing was thrown, so there is no error to describe: only the
            // function key is filled in.
            recordPermissionFailure(functionKey, null);
            return { refusal: { status: 'permission-check-failed' } };
        }
        // Administer always requires Browse, whatever the checker reported.
        const canBrowse = result.canBrowse === true;
        const canAdminister = canBrowse && result.canAdminister === true;
        return { permissions: Object.freeze({ canBrowse, canAdminister }) };
    }

    // One recovery service per request, bound to that request's access.
    function recoveryFor(request) {
        return createRecovery(repository, bindRecoveryAccess(request.projectId, request.permissions));
    }

    // Step 5. What each function does once every check has passed. Each one
    // receives { projectId, project, permissions, payload }, where payload is
    // a plain object holding only allowed keys.
    const delegates = Object.freeze({
        // One storage read, so the whole response describes a single version.
        async getDashboard({ projectId, project, permissions }) {
            const access = { canAdminister: permissions.canAdminister };
            const state = await repository.getState(projectId);
            if (!state) {
                return { status: 'not-initialized', project, permissions: access };
            }
            const { specimens, capabilities, groups, requirements } = state.dataset;
            return {
                status: 'ok',
                project,
                permissions: access,
                version: state.version,
                dataset: { specimens, capabilities, groups, requirements },
                allocationPlan: state.allocationPlan
            };
        },

        // Read-only: solves and independently validates, writes nothing.
        async previewAllocation({ projectId }) {
            return register.generateAllocation(projectId);
        },

        // Read-only: simulates releasing each eligible reserve, writes nothing.
        async previewRecovery(request) {
            return recoveryFor(request).previewRecovery(request.projectId);
        },

        // The register's atomic create refuses to overwrite an existing project.
        async initializeDemo({ projectId }) {
            return register.initializeDemoProject(projectId);
        },

        // The client only says which version it looked at. The plan is
        // regenerated here on the server, so a client-supplied plan can never
        // be stored.
        async saveAllocation({ projectId, payload }) {
            const { basedOnVersion } = payload;
            if (!Number.isSafeInteger(basedOnVersion) || basedOnVersion < 1) {
                return { status: 'invalid-request', errors: [{ code: 'invalidField', field: 'basedOnVersion' }] };
            }
            const preview = await register.generateAllocation(projectId);
            if (preview.status === 'not-initialized') {
                return preview;
            }
            // The version is compared before feasibility: a request based on an
            // older version is a conflict even when the current state is infeasible.
            if (preview.basedOnVersion !== basedOnVersion) {
                return { status: 'conflict', expectedVersion: basedOnVersion, currentVersion: preview.basedOnVersion };
            }
            if (preview.status !== 'feasible') {
                return preview;
            }
            // The register re-reads, re-validates and writes conditionally, so a
            // change between the preview and the write still ends in 'conflict'.
            const saved = await register.saveAllocation(projectId, { basedOnVersion, plan: preview.plan });
            if (saved.status !== 'saved') {
                return saved;
            }
            return {
                status: 'saved',
                version: saved.version,
                assignments: preview.plan.assignments,
                reserveUsedCount: preview.plan.reserveUsedCount
            };
        },

        // The recovery service does not ask for confirmation before a
        // quarantine, so the dashboard requires an explicit `confirmed: true`.
        // Only specimenId and basedOnVersion are passed on.
        async quarantineSpecimen(request) {
            const { payload } = request;
            if (!Object.hasOwn(payload, 'confirmed') || payload.confirmed !== true) {
                return {
                    status: 'rejected',
                    errors: [{ code: 'confirmationRequired', message: 'Confirm the quarantine of this specimen explicitly.' }]
                };
            }
            const command = { specimenId: payload.specimenId, basedOnVersion: payload.basedOnVersion };
            return recoveryFor(request).quarantineSpecimen(request.projectId, command);
        },

        // The recovery service checks `confirmed` itself, so it is forwarded
        // exactly as sent: only when the payload has it as its own key.
        async authorizeReserve(request) {
            const { payload } = request;
            const command = { specimenId: payload.specimenId, basedOnVersion: payload.basedOnVersion };
            if (Object.hasOwn(payload, 'confirmed')) {
                command.confirmed = payload.confirmed;
            }
            return recoveryFor(request).authorizeReserve(request.projectId, command);
        }
    });

    // Runs steps 1 to 5 for one resolver function.
    async function run(functionKey, context, payload) {
        const { access, payloadKeys } = DASHBOARD_FUNCTIONS[functionKey];

        const identity = readTrustedIdentity(context);
        if (identity.refusal) {
            return identity.refusal;
        }

        const checked = await checkPermissions(functionKey, identity.projectId);
        if (checked.refusal) {
            return checked.refusal;
        }
        if (!hasAccess(access, checked.permissions)) {
            return { status: 'forbidden' };
        }

        const parsed = readPayload(payload, payloadKeys);
        if (parsed.refusal) {
            return parsed.refusal;
        }

        return delegates[functionKey]({
            projectId: identity.projectId,
            project: identity.project,
            permissions: checked.permissions,
            payload: parsed.payload
        });
    }

    // One method per resolver function, each called as method(context, payload).
    const service = {};
    DASHBOARD_FUNCTION_KEYS.forEach((functionKey) => {
        service[functionKey] = (context, payload) => run(functionKey, context, payload);
    });
    return Object.freeze(service);
}

module.exports = {
    createDashboardService,
    DASHBOARD_FUNCTION_KEYS,
    NEEDS_AUTHENTICATION_ERR
};
