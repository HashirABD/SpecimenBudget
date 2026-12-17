// Specimen Register service (backend only).
//
// SECURITY
//   - projectId must come from authenticated server-side Jira context (for
//     example a resolver's invocation context), never from a client payload.
//   - Callers must check the user's Jira project permissions before exposing
//     any of these functions through a resolver or other entry point.
//   - A saved allocation plan only records which specimen may serve which test
//     group. It does NOT authorize destructive testing; that stays with the
//     Destruction Check workflow validator.
//
// Expected outcomes are returned as { status, ... }. Faults (invalid project
// ID, malformed state, storage errors) are thrown, never swallowed and never
// replaced by demo data.

'use strict';

const demoData = require('../domain/demoData');
const { solveAllocation } = require('../domain/assignmentEngine');
const { validateAllocation } = require('../domain/allocationValidator');
const { NO_PLAN, PLAN_KIND_VALIDATED } = require('../storage/projectRepository');

function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rejected(message) {
    return { status: 'rejected', errors: [{ code: 'invalidProposal', message }] };
}

/**
 * @param {{ getState: Function, createState: Function, replaceState: Function }} repository
 *        from createProjectRepository()
 */
function createSpecimenRegister(repository) {
    async function initializeDemoProject(projectId) {
        // createState's FAIL_IF_EXISTS write is the guard against overwriting.
        // The early read avoids unnecessary writes.
        // Atomic creation also protects against concurrent initialization.
        if (await repository.getState(projectId)) {
            return { status: 'already-initialized' };
        }
        const { specimens, capabilities, groups, requirements } = demoData;
        const dataset = JSON.parse(JSON.stringify({ specimens, capabilities, groups, requirements }));
        const result = await repository.createState(projectId, { dataset, allocationPlan: NO_PLAN });
        return result.created
            ? { status: 'initialized', version: result.state.version }
            : { status: 'already-initialized' };
    }

    async function getSpecimenRegister(projectId) {
        const state = await repository.getState(projectId);
        if (!state) {
            return { status: 'not-initialized' };
        }
        return { status: 'ok', version: state.version, specimens: state.dataset.specimens };
    }

    async function getRequirementsAndGroups(projectId) {
        const state = await repository.getState(projectId);
        if (!state) {
            return { status: 'not-initialized' };
        }
        return {
            status: 'ok',
            version: state.version,
            requirements: state.dataset.requirements,
            groups: state.dataset.groups
        };
    }

    /** Read-only: solves, then independently validates, without writing anything. */
    async function generateAllocation(projectId) {
        const state = await repository.getState(projectId);
        if (!state) {
            return { status: 'not-initialized' };
        }
        const basedOnVersion = state.version;
        const result = solveAllocation(state.dataset);

        if (result.status === 'feasible') {
            const plan = Object.freeze({
                status: result.status,
                assignments: result.assignments,
                reserveUsedCount: result.reserveUsedCount
            });
            const validation = validateAllocation(state.dataset, plan);
            if (!validation.valid) {
                return { status: 'validation-failed', basedOnVersion, errors: validation.errors };
            }
            return { status: 'feasible', basedOnVersion, plan, validation };
        }
        if (result.status === 'infeasible') {
            return { status: 'infeasible', basedOnVersion, diagnostics: result.diagnostics };
        }
        return { status: 'invalid-input', basedOnVersion, errors: result.errors };
    }

    /**
     * @param {string} projectId
     * @param {{ basedOnVersion: number, plan: { status, assignments, reserveUsedCount } }} proposal
     */
    async function saveAllocation(projectId, proposal) {
        // Work on a JSON copy so the plan that is validated is exactly the plan
        // that is stored, whatever getters or extra fields the caller supplied.
        if (!isPlainObject(proposal)) {
            return rejected('proposal must be an object');
        }
        let copy;
        try {
            copy = JSON.parse(JSON.stringify(proposal));
        } catch (error) {
            return rejected('proposal is not JSON-serializable: ' + error.message);
        }
        if (!Number.isInteger(copy.basedOnVersion) || copy.basedOnVersion < 1 || !isPlainObject(copy.plan)) {
            return rejected('proposal must be { basedOnVersion: integer >= 1, plan: object }');
        }
        const { basedOnVersion, plan } = copy;

        const state = await repository.getState(projectId);
        if (!state) {
            return { status: 'not-initialized' };
        }
        if (state.version !== basedOnVersion) {
            return { status: 'conflict', expectedVersion: basedOnVersion, currentVersion: state.version };
        }

        // The caller's plan is untrusted, so it is re-validated against the stored dataset.
        const validation = validateAllocation(state.dataset, plan);
        if (!validation.valid) {
            return { status: 'rejected', errors: validation.errors };
        }

        const result = await repository.replaceState(projectId, basedOnVersion, {
            dataset: state.dataset,
            allocationPlan: {
                kind: PLAN_KIND_VALIDATED,
                basedOnVersion,
                assignments: plan.assignments,
                reserveUsedCount: plan.reserveUsedCount
            }
        });
        if (!result.updated) {
            return { status: 'conflict', expectedVersion: basedOnVersion };
        }
        return { status: 'saved', version: result.state.version };
    }

    return Object.freeze({
        initializeDemoProject,
        getSpecimenRegister,
        getRequirementsAndGroups,
        generateAllocation,
        saveAllocation
    });
}

module.exports = { createSpecimenRegister };
