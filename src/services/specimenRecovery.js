'use strict';

const { solveAllocation } = require('../domain/assignmentEngine');
const { validateAllocation } = require('../domain/allocationValidator');
const { NO_PLAN } = require('../storage/projectRepository');

function rejected(code, message) {
    return { status: 'rejected', errors: [{ code, message }] };
}

// The repository validates and freezes the new record on its conditional write.
function replaceSpecimen(dataset, specimen, changes) {
    return {
        ...dataset,
        specimens: dataset.specimens.map(item => item === specimen ? { ...item, ...changes } : item)
    };
}

function canRelease(specimen) {
    return specimen.isProtectedReserve && specimen.isAvailable &&
        !specimen.isQuarantined && !specimen.isReserveAuthorized;
}

// Only a validated hypothetical assignment can produce a recovery suggestion.
// Never return a preview as a proposal that could be submitted to saveAllocation.
function checkAllocation(dataset) {
    const result = solveAllocation(dataset);
    if (result.status !== 'feasible') return result;

    const { status, assignments, reserveUsedCount } = result;
    const validation = validateAllocation(dataset, { status, assignments, reserveUsedCount });
    return validation.valid ? result : { status: 'validation-failed', errors: validation.errors };
}

/**
 * Backend only. Supply projectId from trusted Jira context. Bind canAccess to
 * the authenticated caller on the server. It must explicitly grant each action.
 * Reserve approval must come from an operator action, never a Rovo suggestion.
 * No operation here authorizes destructive testing or creates Jira evidence.
 *
 * @param {object} repository from createProjectRepository
 * @param {Function} canAccess async ({ projectId, action, specimenId? }) => boolean
 */
function createSpecimenRecovery(repository, canAccess) {
    async function allowed(request) {
        return typeof canAccess === 'function' && (await canAccess(request)) === true;
    }

    // Each option simulates releasing one reserve against the same stored version.
    // The group must execute all listed steps on its replacement specimen.
    async function previewRecovery(projectId) {
        if (!await allowed({ projectId, action: 'previewRecovery' })) return { status: 'forbidden' };
        const state = await repository.getState(projectId);
        if (!state) return { status: 'not-initialized' };

        const { dataset, version: basedOnVersion } = state;
        const current = checkAllocation(dataset);
        if (current.status === 'feasible') {
            return { status: 'already-feasible', basedOnVersion, options: [] };
        }
        if (current.status !== 'infeasible') {
            return { status: current.status, basedOnVersion, errors: current.errors };
        }

        const options = [];
        for (const reserve of dataset.specimens.filter(canRelease)) {
            const trial = replaceSpecimen(dataset, reserve, { isReserveAuthorized: true });
            const candidate = checkAllocation(trial);
            if (candidate.status === 'infeasible') continue;
            if (candidate.status !== 'feasible') {
                return { status: candidate.status, basedOnVersion, errors: candidate.errors };
            }
            const assignment = candidate.assignments.find(a => a.specimenId === reserve.specimenId);
            if (!assignment) throw new Error('Recovery plan omitted the proposed reserve');
            const group = dataset.groups.find(g => g.groupId === assignment.groupId);
            options.push({
                specimenId: reserve.specimenId,
                groupId: group.groupId,
                requiredStepIds: [...group.steps].sort((a, b) => a.order - b.order).map(s => s.stepId)
            });
        }
        return {
            status: options.length ? 'approval-required' : 'no-single-reserve-solution',
            basedOnVersion,
            options,
            diagnostics: current.diagnostics
        };
    }

    // Snapshot scalar inputs before awaiting any checks. Only the public
    // methods below select the operation. No caller-provided flags are merged.
    async function change(projectId, command, action) {
        if (!command || typeof command !== 'object' || Array.isArray(command)) {
            return rejected('invalidCommand', 'Provide a specimenId and basedOnVersion.');
        }
        const { specimenId, basedOnVersion, confirmed } = command;
        if (typeof specimenId !== 'string' || !specimenId.trim() || specimenId !== specimenId.trim() ||
            !Number.isSafeInteger(basedOnVersion) || basedOnVersion < 1) {
            return rejected('invalidCommand', 'Provide an exact specimenId and a positive integer basedOnVersion.');
        }
        if (action === 'authorizeReserve' && (!Object.hasOwn(command, 'confirmed') || confirmed !== true)) {
            return rejected('confirmationRequired', 'Confirm use of this reserve explicitly.');
        }
        if (!await allowed({ projectId, action, specimenId })) return { status: 'forbidden' };
        const state = await repository.getState(projectId);
        if (!state) return { status: 'not-initialized' };
        if (state.version !== basedOnVersion) {
            return { status: 'conflict', expectedVersion: basedOnVersion, currentVersion: state.version };
        }

        const specimen = state.dataset.specimens.find(s => s.specimenId === specimenId);
        if (!specimen) return rejected('unknownSpecimen', 'Specimen is not in this project.');

        let changes;
        let status;
        if (action === 'quarantineSpecimen') {
            if (specimen.isQuarantined && !specimen.isReserveAuthorized) {
                return { status: 'already-quarantined', version: state.version };
            }
            changes = { isQuarantined: true, isAvailable: false, isReserveAuthorized: false };
            status = 'quarantined';
        } else if (action === 'authorizeReserve') {
            if (!specimen.isProtectedReserve) return rejected('notReserve', 'Select a protected reserve.');
            if (specimen.isQuarantined || !specimen.isAvailable) {
                return rejected('reserveUnavailable', 'This reserve is unavailable or quarantined.');
            }
            if (specimen.isReserveAuthorized) {
                return { status: 'already-authorized', version: state.version };
            }
            changes = { isReserveAuthorized: true };
            status = 'authorized';
        } else {
            throw new Error('Unsupported specimen action');
        }

        // Invalidate any plan in the same write. A concurrent change requires
        // a fresh decision. Never replay an approval on a different version.
        const result = await repository.replaceState(projectId, basedOnVersion, {
            dataset: replaceSpecimen(state.dataset, specimen, changes),
            allocationPlan: NO_PLAN
        });
        if (!result.updated) return { status: 'conflict', expectedVersion: basedOnVersion };
        return { status, specimenId, version: result.state.version };
    }

    return Object.freeze({
        previewRecovery,
        quarantineSpecimen: (projectId, command) => change(projectId, command, 'quarantineSpecimen'),
        authorizeReserve: (projectId, command) => change(projectId, command, 'authorizeReserve')
    });
}

module.exports = { createSpecimenRecovery };
