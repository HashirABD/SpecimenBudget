// UNIT TESTS for src/dashboard/jiraPermissions.js.
//
// Every checker here gets a fake requestJira that records the request and
// answers with an object shaped like the fetch Response that
// asUser().requestJira resolves to: { status, json() }. Jira is never called
// and asUser() is never invoked.
//
// Run with: npm test

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { inspect } = require('node:util');

// route builds the same kind of Route object the checker builds, and
// NeedsAuthenticationError is the error @forge/api throws until the user has
// allowed the app access. Neither sends a request.
const { route, NeedsAuthenticationError } = require('@forge/api');

const { createJiraPermissionChecker, PermissionCheckError, PERMISSION_CHECK_FAILED } = require('./jiraPermissions');

const PROJECT = '10202';
const EXPECTED_PATH = '/rest/api/3/mypermissions?projectId=10202&permissions=BROWSE_PROJECTS,ADMINISTER_PROJECTS';

// Stands for response body text that must never end up in an error.
const SECRET = 'secret-body-text-7f3a';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** One entry of Jira's mypermissions answer, with the fields Jira sends. */
function permission(key, havePermission) {
    return { id: '1', key, name: key, type: 'PROJECT', description: 'Permission under test', havePermission };
}

/** A mypermissions body that describes both requested permissions. */
function permissionsBody(browse, administer) {
    return {
        permissions: {
            BROWSE_PROJECTS: permission('BROWSE_PROJECTS', browse),
            ADMINISTER_PROJECTS: permission('ADMINISTER_PROJECTS', administer)
        }
    };
}

/** A fetch-like Response. It counts how often its body is read. */
function response(status, body) {
    const result = {
        status,
        bodyReads: 0,
        async json() {
            result.bodyReads += 1;
            return body;
        }
    };
    return result;
}

/** A Response whose body is not JSON. Like fetch, json() rejects with a SyntaxError that quotes the body. */
function invalidJsonResponse(status, text) {
    return {
        status,
        async json() {
            throw new SyntaxError('Unexpected token \'<\', "' + text + '" is not valid JSON');
        }
    };
}

/** A checker over a fake requestJira that records every request and always gives the same answer. */
function checkerAnswering(answer) {
    const requests = [];
    const checker = createJiraPermissionChecker(async (path, options) => {
        requests.push({ path, options });
        return answer;
    });
    return { checker, requests };
}

/** The projectId query parameter of a recorded request. */
function projectIdOf(request) {
    return new URL(request.path.value, 'https://example.atlassian.net').searchParams.get('projectId');
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('jiraPermissions: the request to Jira', () => {
    it('sends one GET, built with route, for both permissions in the given project', async () => {
        const { checker, requests } = checkerAnswering(response(200, permissionsBody(true, true)));
        await checker.checkProjectPermissions(PROJECT);

        assert.equal(requests.length, 1);
        const { path, options } = requests[0];
        // A Route from @forge/api, not a plain string: Forge refuses product
        // requests whose URL was not built with route. A Route exposes the
        // URL path and query through its read-only `value` getter.
        assert.equal(typeof path, 'object');
        assert.equal(Object.getPrototypeOf(path), Object.getPrototypeOf(route`/`));
        assert.equal(path.value, EXPECTED_PATH);
        const url = new URL(path.value, 'https://example.atlassian.net');
        assert.equal(url.pathname, '/rest/api/3/mypermissions');
        assert.deepEqual([...url.searchParams],
            [['projectId', PROJECT], ['permissions', 'BROWSE_PROJECTS,ADMINISTER_PROJECTS']]);
        assert.deepEqual(options, { method: 'GET', headers: { Accept: 'application/json' } });
    });

    it('asks Jira again on every check, so no answer is ever cached', async () => {
        const { checker, requests } = checkerAnswering(response(200, permissionsBody(true, false)));
        await checker.checkProjectPermissions(PROJECT);
        await checker.checkProjectPermissions('10203');
        await checker.checkProjectPermissions(PROJECT);
        assert.deepEqual(requests.map(projectIdOf), [PROJECT, '10203', PROJECT]);
    });

    it('refuses a project ID that is not canonical without sending any request', async () => {
        const invalidIds = ['0123', 'abc', '', ' 10202', '1234567890123456789', '10202/../myself',
            '10202&permissions=ADMINISTER_PROJECTS', 10202, undefined, null];
        for (const projectId of invalidIds) {
            const { checker, requests } = checkerAnswering(response(200, permissionsBody(true, true)));
            await assert.rejects(checker.checkProjectPermissions(projectId),
                (error) => error instanceof PermissionCheckError && error.httpStatus === null, inspect(projectId));
            assert.equal(requests.length, 0, inspect(projectId));
        }
    });

    it('lets errors thrown by requestJira, including NEEDS_AUTHENTICATION_ERR, through as the same object', async () => {
        const thrown = [
            new NeedsAuthenticationError('Authentication required', 'atlassian-token-service-key', { isExpectedError: true }),
            { name: 'NEEDS_AUTHENTICATION_ERR' },
            new Error('socket hang up')
        ];
        for (const error of thrown) {
            const checker = createJiraPermissionChecker(async () => {
                throw error;
            });
            await assert.rejects(checker.checkProjectPermissions(PROJECT), (actual) => actual === error, inspect(error));
        }
    });

    it('requires requestJira to be a function', () => {
        assert.throws(() => createJiraPermissionChecker('requestJira'), TypeError);
        assert.throws(() => createJiraPermissionChecker(null), TypeError);
    });
});

describe('jiraPermissions: reading the answer', () => {
    it('grants a permission only when havePermission is exactly true, and Administer only with Browse', async () => {
        const withoutHavePermission = {
            permissions: { BROWSE_PROJECTS: { key: 'BROWSE_PROJECTS' }, ADMINISTER_PROJECTS: { key: 'ADMINISTER_PROJECTS' } }
        };
        const cases = [
            [permissionsBody(true, true), { canBrowse: true, canAdminister: true }],
            [permissionsBody(true, false), { canBrowse: true, canAdminister: false }],
            [permissionsBody(false, true), { canBrowse: false, canAdminister: false }],
            [permissionsBody('true', 'true'), { canBrowse: false, canAdminister: false }],
            [permissionsBody(true, 'true'), { canBrowse: true, canAdminister: false }],
            [permissionsBody(1, 1), { canBrowse: false, canAdminister: false }],
            [withoutHavePermission, { canBrowse: false, canAdminister: false }]
        ];
        for (const [body, expected] of cases) {
            const { checker } = checkerAnswering(response(200, body));
            const result = await checker.checkProjectPermissions(PROJECT);
            assert.deepEqual(result, expected, inspect(body, { depth: 4 }));
            assert.ok(Object.isFrozen(result));
        }
    });

    it('throws PermissionCheckError with the HTTP status, and never the body text, for any unusable answer', async () => {
        const granted = permissionsBody(true, true).permissions;
        // [what is wrong, the answer requestJira resolves to, the expected httpStatus]
        const failures = [
            ['ADMINISTER_PROJECTS is missing',
                response(200, { permissions: { BROWSE_PROJECTS: granted.BROWSE_PROJECTS }, note: SECRET }), 200],
            ['BROWSE_PROJECTS is missing',
                response(200, { permissions: { ADMINISTER_PROJECTS: granted.ADMINISTER_PROJECTS }, note: SECRET }), 200],
            ['permissions is empty', response(200, { permissions: {}, note: SECRET }), 200],
            ['permissions is missing', response(200, { errorMessages: [SECRET] }), 200],
            ['permissions is an array', response(200, { permissions: [SECRET] }), 200],
            ['an entry is not an object',
                response(200, { permissions: { BROWSE_PROJECTS: true, ADMINISTER_PROJECTS: SECRET } }), 200],
            ['the entries are inherited, not own', response(200, { permissions: Object.create(granted) }), 200],
            ['the body is null', response(200, null), 200],
            ['the body is an array', response(200, [SECRET]), 200],
            ['the body is a string', response(200, SECRET), 200],
            ['the body is a number', response(200, 42), 200],
            ['the body is not valid JSON', invalidJsonResponse(200, '<html>' + SECRET), 200],
            ...[204, 401, 403, 404, 429, 500].map((status) =>
                ['Jira answered HTTP ' + status, response(status, { errorMessages: [SECRET] }), status]),
            ['there is no response', undefined, null],
            ['the response is null', null, null],
            ['the status is a string', { status: '200', json: async () => permissionsBody(true, true) }, null]
        ];
        for (const [label, answer, httpStatus] of failures) {
            const { checker } = checkerAnswering(answer);
            await assert.rejects(checker.checkProjectPermissions(PROJECT), (error) => {
                assert.ok(error instanceof PermissionCheckError, label);
                assert.equal(error.name, 'PermissionCheckError', label);
                assert.equal(error.code, PERMISSION_CHECK_FAILED, label);
                assert.equal(error.httpStatus, httpStatus, label);
                // inspect() shows the message, the stack, any cause and every property.
                assert.equal(inspect(error).includes(SECRET), false, label);
                return true;
            }, label);
            if (answer && Number.isInteger(answer.bodyReads) && answer.status !== 200) {
                // The body of a failed request is never even read.
                assert.equal(answer.bodyReads, 0, label);
            }
        }
    });
});
