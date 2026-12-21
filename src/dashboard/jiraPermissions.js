// Jira project permission checker for the SpecimenBudget dashboard (backend only).
//
// TRUST BOUNDARY
//   This module runs on the server, inside the dashboard's Forge resolver. It
//   asks Jira which project permissions the CALLING USER holds, by calling the
//   Jira REST API "as the user" (asUser()). Jira decides the answer, so the
//   browser can never claim a permission it does not have.
//   The project ID passed in must come from the resolver's trusted invocation
//   context (context.extension.project.id), never from the client payload. The
//   dashboard service (dashboardService.js) guarantees that before calling here.
//
// WHAT IT ASKS JIRA
//   One request per call:
//     GET /rest/api/3/mypermissions?projectId=<id>&permissions=BROWSE_PROJECTS,ADMINISTER_PROJECTS
//   This endpoint needs the classic `read:jira-work` scope, which manifest.yml
//   already declares. Jira answers with, for example:
//     { "permissions": {
//         "BROWSE_PROJECTS":     { "key": "BROWSE_PROJECTS",     "havePermission": true,  ... },
//         "ADMINISTER_PROJECTS": { "key": "ADMINISTER_PROJECTS", "havePermission": false, ... } } }
//
// FAIL CLOSED
//   checkProjectPermissions() resolves ONLY when Jira answers HTTP 200 with a
//   JSON body in which both requested permissions are objects. Any other answer
//   throws a PermissionCheckError, and the dashboard service then refuses the
//   request with the status 'permission-check-failed'.
//   A permission counts as granted only when Jira reports `havePermission`
//   exactly equal to true. A missing or non-boolean value means "not granted".
//   Administering the dashboard also requires Browse, so canAdminister is never
//   true when canBrowse is false.
//
// THE "ALLOW ACCESS" PROMPT
//   Until a user has granted the app permission to act on their behalf, every
//   asUser() request fails with an error whose `name` is
//   'NEEDS_AUTHENTICATION_ERR'. This module never catches errors thrown by the
//   request itself, so that error travels up and out of the resolver unchanged.
//   That is what makes Jira show the user its "Allow access" prompt.
//
// WHAT THIS MODULE NEVER DOES
//   - It never caches a result. Every call makes a fresh request to Jira.
//   - It never logs the response body or copies it into an error message.

'use strict';

// asUser() makes product REST calls with the current user's identity, so Jira
// applies that user's permissions. route is a tagged template that builds a
// "safe" URL: it URL-encodes every interpolated value and refuses values that
// try to change the path. Forge refuses product requests whose URL was not
// built with route.
const { asUser, route } = require('@forge/api');

// The same canonical project ID check the storage layer uses.
const { PROJECT_ID_PATTERN } = require('../storage/projectRepository');

// The only HTTP status this checker accepts.
const HTTP_OK = 200;

// Error code carried by every PermissionCheckError.
const PERMISSION_CHECK_FAILED = 'PERMISSION_CHECK_FAILED';

/**
 * Thrown when Jira's answer cannot be trusted as a permission decision.
 * The message describes the kind of failure only. It never contains the
 * response body. httpStatus is the HTTP status Jira returned, or null.
 */
class PermissionCheckError extends Error {
    constructor(reason, httpStatus) {
        super('Jira project permission check failed: ' + reason);
        this.name = 'PermissionCheckError';
        this.code = PERMISSION_CHECK_FAILED;
        this.httpStatus = Number.isInteger(httpStatus) ? httpStatus : null;
    }
}

// Parsed JSON objects are plain objects. Arrays and null are not accepted.
function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Reads a property only when the object itself defines it, so nothing can be
// picked up from the prototype chain.
function ownValue(object, key) {
    return isPlainObject(object) && Object.hasOwn(object, key) ? object[key] : undefined;
}

// The production transport. asUser() is called on every request, not once at
// load time, because it must pick up the user of the CURRENT invocation.
// Outside the Forge runtime this function fails, which is why the unit tests
// always inject their own requestJira.
function defaultRequestJira(path, options) {
    return asUser().requestJira(path, options);
}

/**
 * Creates a permission checker.
 *
 * @param {Function} [requestJira] (route, options) => Promise<Response>.
 *        Defaults to asUser().requestJira. Tests pass a fake that returns
 *        objects shaped like a fetch Response ({ status, json() }).
 * @returns {{ checkProjectPermissions: (projectId: string) => Promise<{ canBrowse: boolean, canAdminister: boolean }> }}
 */
function createJiraPermissionChecker(requestJira = defaultRequestJira) {
    if (typeof requestJira !== 'function') {
        throw new TypeError('requestJira must be a function');
    }

    /**
     * Asks Jira which dashboard permissions the calling user has in one project.
     * Throws PermissionCheckError when the answer is unusable. Errors thrown by
     * requestJira itself, including NEEDS_AUTHENTICATION_ERR, propagate unchanged.
     */
    async function checkProjectPermissions(projectId) {
        // The dashboard service has already validated the ID. Checking again
        // keeps this module safe on its own: a malformed ID never reaches Jira.
        if (typeof projectId !== 'string' || !PROJECT_ID_PATTERN.test(projectId)) {
            throw new PermissionCheckError('the project ID is not a canonical Jira project ID', null);
        }

        // route switches to query-string encoding after the "?", so the
        // interpolated projectId is URL-encoded. The permission list is part of
        // the fixed template text and is sent exactly as written.
        const response = await requestJira(
            route`/rest/api/3/mypermissions?projectId=${projectId}&permissions=BROWSE_PROJECTS,ADMINISTER_PROJECTS`,
            { method: 'GET', headers: { Accept: 'application/json' } }
        );

        // Any status other than 200 (including other 2xx codes) is a failure.
        const status = isPlainObject(response) ? response.status : undefined;
        if (status !== HTTP_OK) {
            throw new PermissionCheckError('Jira returned an unexpected HTTP status', status);
        }

        let body;
        try {
            body = await response.json();
        } catch (ignored) {
            // The parse error is dropped on purpose: its message can quote
            // fragments of the response body.
            throw new PermissionCheckError('the response body is not valid JSON', status);
        }

        const permissions = ownValue(body, 'permissions');
        const browse = ownValue(permissions, 'BROWSE_PROJECTS');
        const administer = ownValue(permissions, 'ADMINISTER_PROJECTS');
        if (!isPlainObject(browse) || !isPlainObject(administer)) {
            throw new PermissionCheckError('the response does not describe both requested permissions', status);
        }

        // Only an explicit true grants a permission.
        const canBrowse = ownValue(browse, 'havePermission') === true;
        const canAdminister = canBrowse && ownValue(administer, 'havePermission') === true;
        return Object.freeze({ canBrowse, canAdminister });
    }

    return Object.freeze({ checkProjectPermissions });
}

module.exports = {
    createJiraPermissionChecker,
    PermissionCheckError,
    PERMISSION_CHECK_FAILED
};
