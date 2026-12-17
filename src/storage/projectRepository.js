// Per-project persistent state for SpecimenBudget.
//
// Two layers, kept apart so unit tests never need the Forge runtime:
//   - createForgeStateStore(client): a thin adapter over the Forge Custom Entity
//     Store exposing three primitives: get, createIfAbsent and setIfVersion.
//   - createProjectRepository(store): project ID checks, key derivation and the
//     record schema. It works with any object exposing those three primitives.
//
// Records are validated on every read and before every write. Callers only ever
// receive frozen state rebuilt through the domain factories.

'use strict';

const { MAX_SPECIMENS, MAX_GROUPS } = require('../domain/assignmentEngine');
const { validateDataset } = require('../domain/validation');
const { validateAllocation } = require('../domain/allocationValidator');
const {
    createSpecimen,
    createTestCapability,
    createTestStep,
    createTestGroup,
    createTestRequirement
} = require('../domain/model');

// ---------------------------------------------------------------------------
// Schema constants
// ---------------------------------------------------------------------------

// Must match the custom entity declared under app.storage.entities in manifest.yml.
const STATE_ENTITY_NAME = 'specimenbudget-state';
const SCHEMA_VERSION = 1;
const SUPPORTED_SCHEMA_VERSIONS = Object.freeze([SCHEMA_VERSION]);

// Canonical decimal Jira project ID: no sign, whitespace or leading zeros.
// Eighteen digits keeps every accepted ID below 2^63.
const PROJECT_ID_PATTERN = /^[1-9][0-9]{0,17}$/;

const PLAN_KIND_NONE = 'none';
const PLAN_KIND_VALIDATED = 'validated';
// "No plan" is an explicit object because null/undefined attribute values are
// not guaranteed to survive a storage round trip.
const NO_PLAN = Object.freeze({ kind: PLAN_KIND_NONE });

// Storage error codes the adapter may translate into an expected outcome.
// Neither @forge/kvs 2.1.4 nor the official Custom Entity Store docs name the
// code for "FAIL_IF_EXISTS key already exists" or "transaction condition
// failed", so both lists are deliberately empty and every storage error
// propagates. Add a code only after confirming it against hosted Forge storage.
const KEY_EXISTS_ERROR_CODES = Object.freeze(['KEY_CONFLICT']);
const CONDITION_FAILED_ERROR_CODES = Object.freeze(['CONDITIONAL_CHECK_FAILED']);

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

class InvalidProjectIdError extends Error {
    constructor(projectId) {
        super(
            'projectId must be a canonical decimal Jira project ID such as "10202" (got ' +
            (typeof projectId === 'string' ? JSON.stringify(projectId.slice(0, 32)) : typeof projectId) + ')'
        );
        this.name = 'InvalidProjectIdError';
        this.code = 'INVALID_PROJECT_ID';
    }
}

class MalformedStateError extends Error {
    constructor(projectId, problems) {
        super(
            'State record for project ' + projectId + ' is malformed:\n' +
            problems.map((problem) => '  - ' + problem).join('\n')
        );
        this.name = 'MalformedStateError';
        this.code = 'MALFORMED_STATE';
        this.problems = Object.freeze([...problems]);
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value) {
    return typeof value === 'string' && value.trim() !== '';
}

function isIntegerAtLeast(value, min) {
    return Number.isInteger(value) && value >= min;
}

function jsonCopy(value) {
    return JSON.parse(JSON.stringify(value));
}

/** The storage key, derived only from a validated project ID. */
function storageKeyFor(projectId) {
    if (typeof projectId !== 'string' || !PROJECT_ID_PATTERN.test(projectId)) {
        throw new InvalidProjectIdError(projectId);
    }
    return 'project:' + projectId;
}

// ---------------------------------------------------------------------------
// Record validation
// ---------------------------------------------------------------------------

// createTestGroup does not inspect its steps, so each step is rebuilt first.
function rebuildGroup(group) {
    const steps = Array.isArray(group.steps)
        ? group.steps.map((step, index) => {
            if (!isPlainObject(step)) {
                throw new TypeError('steps[' + index + '] must be an object');
            }
            return createTestStep(step.stepId, step.capabilityId, step.order, step.isDestructive, step.prerequisiteStepId);
        })
        : group.steps;
    return createTestGroup(group.groupId, group.name, group.requiredRevision, steps);
}

// Each dataset collection with the factory call that rebuilds one entity.
const COLLECTIONS = Object.freeze([
    ['specimens', (s) => createSpecimen(
        s.specimenId, s.name, s.revision, s.isAvailable, s.isQuarantined,
        s.isProtectedReserve, s.isReserveAuthorized, s.capabilityIds
    )],
    ['capabilities', (c) => createTestCapability(c.capabilityId, c.name, c.isDestructive)],
    ['groups', rebuildGroup],
    ['requirements', (r) => createTestRequirement(r.requirementId, r.groupId, r.status)]
]);

function parseDataset(dataset, problems) {
    if (!isPlainObject(dataset)) {
        problems.push('dataset must be an object');
        return null;
    }
    const notArrays = COLLECTIONS.filter(([name]) => !Array.isArray(dataset[name]));
    if (notArrays.length > 0) {
        notArrays.forEach(([name]) => problems.push('dataset.' + name + ' must be an array'));
        return null;
    }
    if (dataset.specimens.length > MAX_SPECIMENS || dataset.groups.length > MAX_GROUPS) {
        problems.push(
            'dataset exceeds the supported size of ' + MAX_SPECIMENS + ' specimens and ' + MAX_GROUPS +
            ' groups (got ' + dataset.specimens.length + ' specimens and ' + dataset.groups.length + ' groups)'
        );
        return null;
    }

    const problemCountBefore = problems.length;
    const rebuilt = {};
    COLLECTIONS.forEach(([name, rebuild]) => {
        const entities = [];
        dataset[name].forEach((entity, index) => {
            try {
                if (!isPlainObject(entity)) {
                    throw new TypeError('must be an object');
                }
                entities.push(rebuild(entity));
            } catch (error) {
                problems.push('dataset.' + name + '[' + index + ']: ' + error.message);
            }
        });
        rebuilt[name] = Object.freeze(entities);
    });
    if (problems.length > problemCountBefore) {
        return null;
    }

    const { valid, errors } = validateDataset(rebuilt);
    if (!valid) {
        errors.forEach((message) => problems.push('dataset: ' + message));
        return null;
    }
    return Object.freeze(rebuilt);
}

function parsePlan(plan, version, problems) {
    if (!isPlainObject(plan)) {
        problems.push('allocationPlan must be an object (use the no-plan marker when there is no plan)');
        return null;
    }
    if (plan.kind === PLAN_KIND_NONE) {
        return NO_PLAN;
    }
    if (plan.kind !== PLAN_KIND_VALIDATED) {
        problems.push('allocationPlan.kind must be "none" or "validated" (got ' + JSON.stringify(plan.kind) + ')');
        return null;
    }

    const problemCountBefore = problems.length;
    if (!isIntegerAtLeast(plan.basedOnVersion, 1)) {
        problems.push('allocationPlan.basedOnVersion must be an integer >= 1');
    } else if (isIntegerAtLeast(version, 1) && plan.basedOnVersion >= version) {
        problems.push('allocationPlan.basedOnVersion must be lower than the record version');
    }
    if (!isIntegerAtLeast(plan.reserveUsedCount, 0)) {
        problems.push('allocationPlan.reserveUsedCount must be an integer >= 0');
    }
    if (!Array.isArray(plan.assignments) || plan.assignments.length > MAX_GROUPS) {
        problems.push('allocationPlan.assignments must be an array of at most ' + MAX_GROUPS + ' assignments');
    } else {
        plan.assignments.forEach((assignment, index) => {
            if (!isPlainObject(assignment) ||
                !isNonEmptyString(assignment.groupId) ||
                !isNonEmptyString(assignment.specimenId) ||
                !isIntegerAtLeast(assignment.specimenRevision, 1)) {
                problems.push('allocationPlan.assignments[' + index + '] must be { groupId, specimenId, specimenRevision }');
            }
        });
    }
    if (problems.length > problemCountBefore) {
        return null;
    }

    // Only these fields are kept, so diagnostics or other extras never reach storage.
    return Object.freeze({
        kind: PLAN_KIND_VALIDATED,
        basedOnVersion: plan.basedOnVersion,
        assignments: Object.freeze(plan.assignments.map(({ groupId, specimenId, specimenRevision }) =>
            Object.freeze({ groupId, specimenId, specimenRevision }))),
        reserveUsedCount: plan.reserveUsedCount
    });
}

/** Validates a stored or about-to-be-stored record and returns frozen state. */
function parseRecord(record, projectId) {
    if (!isPlainObject(record)) {
        throw new MalformedStateError(projectId, ['record must be an object']);
    }
    const problems = [];
    if (!SUPPORTED_SCHEMA_VERSIONS.includes(record.schemaVersion)) {
        problems.push('unsupported schemaVersion ' + JSON.stringify(record.schemaVersion));
    }
    if (!isIntegerAtLeast(record.version, 1)) {
        problems.push('version must be an integer >= 1 (got ' + JSON.stringify(record.version) + ')');
    }
    if (record.projectId !== projectId) {
        problems.push('record belongs to project ' + JSON.stringify(record.projectId) + ', not ' + JSON.stringify(projectId));
    }
    const dataset = parseDataset(record.dataset, problems);
    const allocationPlan = parsePlan(record.allocationPlan, record.version, problems);

    // Never trust a stored plan merely because it is marked validated.
    if (dataset && allocationPlan &&
        allocationPlan.kind === PLAN_KIND_VALIDATED &&
        problems.length === 0) {

        const result = validateAllocation(dataset, {
            status: 'feasible',
            assignments: allocationPlan.assignments,
            reserveUsedCount: allocationPlan.reserveUsedCount
        });

        if (!result.valid) {
            result.errors.forEach(error => {
                problems.push(
                    'allocationPlan: [' + error.code + '] ' + error.message
                );
            });
        }
    }
    if (problems.length > 0) {
        throw new MalformedStateError(projectId, problems);
    }
    return Object.freeze({ schemaVersion: record.schemaVersion, version: record.version, projectId, dataset, allocationPlan });
}

// The input is JSON-copied before validation, so what is validated is exactly
// what storage will hold and the caller's objects are never touched.
function prepareRecord(projectId, version, contents) {
    if (!isPlainObject(contents)) {
        throw new MalformedStateError(projectId, ['contents must be an object with dataset and allocationPlan']);
    }
    let record;
    try {
        record = jsonCopy({
            schemaVersion: SCHEMA_VERSION,
            version,
            projectId,
            dataset: contents.dataset,
            allocationPlan: contents.allocationPlan
        });
    } catch (error) {
        throw new MalformedStateError(projectId, ['contents are not JSON-serializable: ' + error.message]);
    }
    return parseRecord(record, projectId);
}

// ---------------------------------------------------------------------------
// Repository
// ---------------------------------------------------------------------------

/**
 * @param {{ get: Function, createIfAbsent: Function, setIfVersion: Function }} store
 */
function createProjectRepository(store) {
    if (!store || ['get', 'createIfAbsent', 'setIfVersion'].some((name) => typeof store[name] !== 'function')) {
        throw new TypeError('store must implement get, createIfAbsent and setIfVersion');
    }

    /** @returns {Promise<Object|null>} frozen state, or null when absent */
    async function getState(projectId) {
        const key = storageKeyFor(projectId);
        const record = await store.get(key);
        return record === undefined ? null : parseRecord(record, projectId);
    }

    /** @returns {Promise<{ created: true, state: Object } | { created: false }>} */
    async function createState(projectId, contents) {
        const key = storageKeyFor(projectId);
        const state = prepareRecord(projectId, 1, contents);
        const result = await store.createIfAbsent(key, jsonCopy(state));
        return result.created === true ? { created: true, state } : { created: false };
    }

    /** @returns {Promise<{ updated: true, state: Object } | { updated: false, reason: 'version-conflict' }>} */
    async function replaceState(projectId, expectedVersion, contents) {
        const key = storageKeyFor(projectId);
        if (!isIntegerAtLeast(expectedVersion, 1)) {
            throw new TypeError('expectedVersion must be an integer >= 1 (got ' + JSON.stringify(expectedVersion) + ')');
        }
        const state = prepareRecord(projectId, expectedVersion + 1, contents);
        // The version only ever advances through this conditional write.
        const result = await store.setIfVersion(key, jsonCopy(state), expectedVersion);
        return result.updated === true ? { updated: true, state } : { updated: false, reason: 'version-conflict' };
    }

    return Object.freeze({ getState, createState, replaceState });
}

// ---------------------------------------------------------------------------
// Forge adapter
// ---------------------------------------------------------------------------

/**
 * Thin adapter over the Forge Custom Entity Store. `client` defaults to the
 * real `kvs` export; tests pass a mock. The SDK is required here rather than at
 * the top of the module so the repository loads without it.
 */
function createForgeStateStore(client) {
    const { kvs, Filter, FilterConditions, ForgeKvsAPIError } = require('@forge/kvs');
    const storage = client || kvs;

    const isKeyExistsError = (error) =>
        error instanceof ForgeKvsAPIError && error.responseDetails?.status === 409 && KEY_EXISTS_ERROR_CODES.includes(error.code);
    const isConditionFailedError = (error) =>
        error instanceof ForgeKvsAPIError && error.responseDetails?.status === 400 && CONDITION_FAILED_ERROR_CODES.includes(error.code);

    return Object.freeze({
        // The SDK resolves to undefined when the key does not exist.
        async get(key) {
            return storage.entity(STATE_ENTITY_NAME).get(key);
        },

        async createIfAbsent(key, record) {
            try {
                await storage.entity(STATE_ENTITY_NAME).set(key, record, { keyPolicy: 'FAIL_IF_EXISTS' });
                return { created: true };
            } catch (error) {
                if (isKeyExistsError(error)) {
                    return { created: false };
                }
                throw error;
            }
        },

        // One transaction whose single set applies only while the stored
        // `version` attribute still equals expectedVersion.
        async setIfVersion(key, record, expectedVersion) {
            try {
                await storage.transact()
                    .set(key, record, {
                        entityName: STATE_ENTITY_NAME,
                        conditions: new Filter().and('version', FilterConditions.equalTo(expectedVersion))
                    })
                    .execute();
                return { updated: true };
            } catch (error) {
                if (isConditionFailedError(error)) {
                    return { updated: false };
                }
                throw error;
            }
        }
    });
}

module.exports = {
    createForgeStateStore,
    createProjectRepository,
    storageKeyFor,
    InvalidProjectIdError,
    MalformedStateError,
    STATE_ENTITY_NAME,
    SCHEMA_VERSION,
    PROJECT_ID_PATTERN,
    PLAN_KIND_NONE,
    PLAN_KIND_VALIDATED,
    NO_PLAN
};
