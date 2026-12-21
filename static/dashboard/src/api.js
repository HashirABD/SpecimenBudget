// The dashboard's only connection to its Forge resolver (frontend).
//
// HOW A CALL WORKS
//   invoke(functionKey, payload) from @forge/bridge asks Jira to run the
//   resolver function registered under functionKey (src/dashboard/resolver.js)
//   and resolves with whatever that function returned. The browser never talks
//   to Jira's REST API or to app storage directly: the resolver does that on
//   the server, after checking the user's permissions.
//
// WHAT THE BROWSER MAY SEND
//   Only the payload keys the resolver allows for that function (see the
//   "Resolver contract" in .kiro/specs/project-dashboard/tasks.md). The
//   project is NEVER sent: the resolver reads it from the trusted Forge
//   context. For the same reason the dashboard never asks the bridge's
//   view.getContext() for the project or the user's access; the resolver
//   returns both in its getDashboard response.
//
// WHAT THIS WRAPPER GUARANTEES
//   callResolver() never throws and always resolves with a plain object that
//   has a `status` string:
//     - the resolver's own response, when it has that shape;
//     - { status: 'error' } when the response has any other shape;
//     - { status: 'unreachable' } when invoke() itself fails. That includes
//       network failures, the rate limit, and the user dismissing Jira's
//       "Allow access" prompt (the resolver re-throws Forge's
//       NEEDS_AUTHENTICATION_ERR so that Jira can show that prompt).

import { invoke } from '@forge/bridge';
import { toResolverResponse } from './presentation.mjs';

/**
 * Calls one resolver function.
 *
 * @param {string} functionKey a key from the resolver contract, for example 'getDashboard'
 * @param {object} [payload]   only the keys that function accepts; leave it out when there are none
 * @returns {Promise<object>}  never rejects; see the guarantees above
 */
export async function callResolver(functionKey, payload) {
    let raw;
    try {
        raw = payload === undefined ? await invoke(functionKey) : await invoke(functionKey, payload);
    } catch (error) {
        // Only the error's name is logged, to the user's own browser console.
        // The message can quote response details and is not needed to recover.
        console.warn('SpecimenBudget: the ' + functionKey + ' request failed (' +
            (error && typeof error.name === 'string' ? error.name : typeof error) + ').');
        return { status: 'unreachable' };
    }
    return toResolverResponse(raw);
}
