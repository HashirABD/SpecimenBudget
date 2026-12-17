// =============================================================================
// TEMPORARY HOSTED STORAGE PROBE: DEVELOPMENT ONLY, REMOVE AFTER REVIEW
// =============================================================================
//
// WHY THIS EXISTS
//   The unit tests for src/storage/projectRepository.js and
//   src/services/specimenRegister.js run against an in-memory fake. They show
//   that the code is wired correctly, but they cannot show how HOSTED Forge
//   storage behaves. This probe runs the real Forge adapter, the real
//   repository and the real Specimen Register service against hosted Forge
//   storage, once per installation, and logs what actually happened:
//     - whether a FAIL_IF_EXISTS create is refused when the key already exists,
//     - whether a version-conditioned transaction is refused when the stored
//       version has moved on, or when the record does not exist at all,
//     - which error code and HTTP status hosted storage returns for a refusal,
//     - whether a record (including nested null values) round-trips exactly,
//     - whether two concurrent writers against one version give one winner.
//   The logged codes are the evidence needed before anyone adds entries to
//   KEY_EXISTS_ERROR_CODES or CONDITION_FAILED_ERROR_CODES in
//   src/storage/projectRepository.js. This probe does not change those lists
//   or any other production code.
//
// HOW IT IS INVOKED
//   manifest.yml declares a temporary function (hosted-storage-probe-fn) and a
//   scheduled trigger (hosted-storage-probe-trigger) that calls run() every
//   five minutes. Forge ignores the return value of a scheduled function and
//   does not retry one that throws, so run() never throws. Everything it finds
//   is reported through log lines.
//
// SAFETY GATES (checked in this order; no storage call happens before gate 4)
//   1. getAppContext() from @forge/api must succeed. It throws outside the
//      Forge runtime, so running this file with plain `node` stops here.
//   2. getAppContext().environmentType must be 'DEVELOPMENT'. Staging and
//      production installations never run the scenarios.
//   3. process.env.FORGE_LOCAL_STORAGE must not be '1'. When it is, @forge/kvs
//      sends every call to a local emulator, which proves nothing about hosted
//      storage.
//   4. The marker key (MARKER_KEY, a plain Key-Value Store key) must not exist.
//      If it cannot be read, the probe skips (it fails closed).
//   5. This invocation must create the marker with keyPolicy 'FAIL_IF_EXISTS'.
//      Scheduled triggers can deliver duplicate invocations, so two copies may
//      both pass gate 4. Only one of them can create the marker.
//   A failed gate logs one SB_STORAGE_PROBE line with result SKIPPED and
//   returns. The marker has no TTL and the probe never deletes or modifies it,
//   so the scenarios run at most once per installation.
//
// WHAT IT WRITES
//   - The marker, { claimedAt, runId, appVersion }, under MARKER_KEY.
//   - Custom Entity Store records (entity 'specimenbudget-state') for three
//     synthetic project IDs, under a per-run key prefix:
//       sb-storage-probe:run:<runId>:project:<synthetic project ID>
//     Real project records use 'project:<id>' with no prefix, so the probe can
//     neither read nor overwrite them.
//   Every key the probe writes, or tries to write, is recorded before the write
//   is sent. The finally block deletes each recorded key that starts with this
//   run's prefix and reads it back to confirm it is gone. If an invocation is
//   ever cut off before cleanup, the leftover keys can be found from the runId
//   stored in the marker.
//
// WHAT IT LOGS (read with `forge logs -e development`)
//   - One line per accepted refusal:
//       SB_STORAGE_PROBE {"event":"refusal","scenario":"S4",...}
//   - One summary line with every scenario's PASS, FAIL or NOT_RUN, the
//     accepted refusals and the cleanup result:
//       SB_STORAGE_PROBE {"result":"PASS",...}    written with console.log
//       SB_STORAGE_PROBE {"result":"FAIL",...}    written with console.error
//   - Or a single SB_STORAGE_PROBE {"result":"SKIPPED","reason":...} line.
//   Logs never contain the invocation event or context, tokens, datasets or
//   error.context (for unrecognised responses the SDK puts the raw response
//   text there).
//
// HOW TO REMOVE IT (after the hosted run has been reviewed)
//   1. In manifest.yml, delete the hosted-storage-probe-fn entry under
//      modules.function and the hosted-storage-probe-trigger entry under
//      modules.scheduledTrigger (and the scheduledTrigger key itself if it is
//      then empty).
//   2. Delete this file and the src/testing directory.
//   3. Run `forge lint`, then deploy as usual.
//   The marker stays in the installation's Key-Value Store until someone
//   removes it deliberately. It is a small JSON value and does nothing by
//   itself.
//
// TO RUN THE SCENARIOS AGAIN in the same installation, bump the version suffix
// of MARKER_KEY (for example ':v1' to ':v2') and redeploy.

'use strict';

// Node built-ins: randomUUID() for the run ID, isDeepStrictEqual() for every
// comparison the scenarios make.
const crypto = require('crypto');
const util = require('util');

// getAppContext() describes the current Forge invocation (environment type,
// app version and so on). It throws when there is no Forge runtime.
const { getAppContext } = require('@forge/api');

// `kvs` is the Forge storage client. The probe calls it directly only for the
// marker (plain Key-Value Store) and for cleanup. Every scenario goes through
// the production adapter, repository and service instead. ForgeKvsAPIError is
// what the SDK throws for any non-2xx storage response.
const { kvs, ForgeKvsAPIError } = require('@forge/kvs');

// Production code under test. The probe only calls it; it changes none of it.
const {
    createForgeStateStore,
    createProjectRepository,
    storageKeyFor,
    STATE_ENTITY_NAME,
    SCHEMA_VERSION,
    PLAN_KIND_NONE,
    PLAN_KIND_VALIDATED,
    NO_PLAN
} = require('../storage/projectRepository');
const { createSpecimenRegister } = require('../services/specimenRegister');
const { validateAllocation } = require('../domain/allocationValidator');
const demoData = require('../domain/demoData');

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// Every log line starts with this tag, so the probe's output is easy to find.
const LOG_TAG = 'SB_STORAGE_PROBE ';

// Plain Key-Value Store key (NOT a Custom Entity Store key) recording that the
// probe has claimed its single run in this installation. It is written once,
// with no TTL, and the probe never deletes or changes it. To run the scenarios
// again, bump the version suffix and redeploy.
const MARKER_KEY = 'sb-storage-probe:marker:v2';

// Every Custom Entity Store key the probe touches starts with
// RUN_PREFIX_ROOT + runId + ':'. That prefix never starts with 'project:' (the
// production key format) and can never equal MARKER_KEY.
const RUN_PREFIX_ROOT = 'sb-storage-probe:run:';

// Synthetic Jira project IDs. Each is a canonical decimal ID that
// storageKeyFor() accepts, but 18 digits starting with 9 is far beyond any
// real Jira project ID. The run prefix keeps them apart from real records too.
const PROJECT_A = '900000000000000001'; // main project, scenarios S1 to S8
const PROJECT_B = '900000000000000002'; // second project, isolation scenario S10
const PROJECT_C = '900000000000000003'; // never created, target of scenario S9

// Error and check messages are cut to this many characters before logging.
const MAX_MESSAGE_LENGTH = 200;

// Longest fragment of a stored string that a failed check may quote.
const MAX_PREVIEW_LENGTH = 40;

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------
// Each call writes exactly one line: the tag followed by compact JSON. Only
// objects built by this file are logged.

function logInfo(payload) {
    console.log(LOG_TAG + JSON.stringify(payload));
}

function logFailure(payload) {
    console.error(LOG_TAG + JSON.stringify(payload));
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function jsonCopy(value) {
    return JSON.parse(JSON.stringify(value));
}

function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(object, key) {
    return Object.prototype.hasOwnProperty.call(object, key);
}

function truncate(text, maxLength) {
    return text.length > maxLength ? text.slice(0, maxLength) : text;
}

// ---------------------------------------------------------------------------
// Describing errors safely
// ---------------------------------------------------------------------------
// These helpers read only an error's class, name, message, code and HTTP
// status. They never read error.context, which can hold raw response text.

/** ForgeKvsAPIError inherits the name 'ForgeKvsError', so it is named explicitly. */
function errorNameOf(error) {
    if (error instanceof ForgeKvsAPIError) {
        return 'ForgeKvsAPIError';
    }
    return error instanceof Error ? error.name : typeof error;
}

function messageOf(error) {
    try {
        const message = error instanceof Error ? error.message : String(error);
        return truncate(String(message), MAX_MESSAGE_LENGTH);
    } catch (ignored) {
        return '(message unavailable)';
    }
}

function httpStatusOf(error) {
    return error.responseDetails ? error.responseDetails.status : undefined;
}

/** { errorName, code, httpStatus, message }; code and httpStatus only for ForgeKvsAPIError. */
function describeError(error) {
    if (error instanceof ForgeKvsAPIError) {
        return { errorName: errorNameOf(error), code: error.code, httpStatus: httpStatusOf(error), message: messageOf(error) };
    }
    return { errorName: errorNameOf(error), message: messageOf(error) };
}

/** Code and status only. Used for cleanup errors. */
function describeStorageError(error) {
    if (error instanceof ForgeKvsAPIError) {
        return { errorName: errorNameOf(error), code: error.code, httpStatus: httpStatusOf(error) };
    }
    return { errorName: errorNameOf(error) };
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------
// A scenario fails by throwing. ProbeCheckFailure means "storage or the code
// under test did not behave as the scenario expects". Anything else thrown in
// a scenario is an unexpected error. Either one stops the run there.
// Check messages mention statuses, versions and paths, never whole datasets.

class ProbeCheckFailure extends Error {
    constructor(message) {
        super(message);
        this.name = 'ProbeCheckFailure';
    }
}

function check(condition, message) {
    if (!condition) {
        throw new ProbeCheckFailure(message);
    }
}

/** A short rendering of one value that is safe to put in a log line. */
function preview(value) {
    if (typeof value === 'string') {
        return JSON.stringify(value.length > MAX_PREVIEW_LENGTH ? value.slice(0, MAX_PREVIEW_LENGTH) + '...' : value);
    }
    if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean') {
        return String(value);
    }
    if (Array.isArray(value)) {
        return 'an array of ' + value.length;
    }
    return typeof value === 'object' ? 'an object' : typeof value;
}

/**
 * Describes the first difference between two JSON-like values as
 * "<path>: <what differs>", or returns null when it finds none. It only
 * explains a failed util.isDeepStrictEqual() check; the comparison itself is
 * always isDeepStrictEqual. Like isDeepStrictEqual, it ignores object key
 * order and respects array order.
 */
function firstDifference(expected, actual, path) {
    if (Array.isArray(expected) && Array.isArray(actual)) {
        if (expected.length !== actual.length) {
            return path + ': expected ' + expected.length + ' items, got ' + actual.length;
        }
        for (let index = 0; index < expected.length; index += 1) {
            const difference = firstDifference(expected[index], actual[index], path + '[' + index + ']');
            if (difference !== null) {
                return difference;
            }
        }
        return null;
    }
    if (isPlainObject(expected) && isPlainObject(actual)) {
        // Expected keys first, in their declared order, then any extra keys.
        const keys = Object.keys(expected).concat(Object.keys(actual).filter((key) => !hasOwn(expected, key)));
        for (const key of keys) {
            if (!hasOwn(actual, key)) {
                return path + '.' + key + ': missing';
            }
            if (!hasOwn(expected, key)) {
                return path + '.' + key + ': unexpected field';
            }
            const difference = firstDifference(expected[key], actual[key], path + '.' + key);
            if (difference !== null) {
                return difference;
            }
        }
        return null;
    }
    return Object.is(expected, actual) ? null : path + ': expected ' + preview(expected) + ', got ' + preview(actual);
}

/** null when the values are deep-strict-equal, otherwise where they first differ. */
function differenceBetween(expected, actual) {
    if (util.isDeepStrictEqual(actual, expected)) {
        return null;
    }
    return firstDifference(expected, actual, '$') || 'values differ, but no field-level difference was found';
}

function checkEqual(actual, expected, label) {
    const difference = differenceBetween(expected, actual);
    check(difference === null, label + ' differs (' + difference + ')');
}

// Scalar fields of service and repository results that are safe to quote in a
// failure message. Datasets, plans and diagnostics are always left out.
const RESULT_SUMMARY_FIELDS = Object.freeze([
    'status', 'version', 'basedOnVersion', 'expectedVersion', 'currentVersion', 'created', 'updated', 'reason'
]);

function summarizeResult(value) {
    if (!isPlainObject(value)) {
        return preview(value);
    }
    const summary = {};
    RESULT_SUMMARY_FIELDS.forEach((field) => {
        if (hasOwn(value, field)) {
            summary[field] = value[field];
        }
    });
    return JSON.stringify(summary);
}

// ---------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------
// Only explicit repository outcomes count as refusals.
// Scenarios verify stored state after each refused write.

const REFUSAL_BY_RETURN_VALUE = Object.freeze({ code: null, httpStatus: null, httpStatusText: null, message: null });

/** Runs one write and reports how it settled, in the shape Promise.allSettled() uses. */
async function settle(attemptWrite) {
    try {
        return { status: 'fulfilled', value: await attemptWrite() };
    } catch (reason) {
        return { status: 'rejected', reason };
    }
}

/**
 * Sorts a settled repository write into one of four kinds:
 *   'success'  the call returned { [successFlag]: true }
 *   'refusal'  duplicate creation or version conflict
 *   'error'    any thrown error, including unexpected storage failures
 *   'odd'      the call returned something else entirely
 * successFlag is 'created' for createState and 'updated' for replaceState.
 */
function classifyWrite(settled, successFlag) {
    if (settled.status === 'rejected') {
        return { kind: 'error', error: settled.reason };
    }
    const value = settled.value;
    if (isPlainObject(value) && value[successFlag] === true) {
        return { kind: 'success', value };
    }
    if (isPlainObject(value) && value[successFlag] === false && (successFlag === 'created' || value.reason === 'version-conflict')) {
        return { kind: 'refusal', refusal: REFUSAL_BY_RETURN_VALUE };
    }
    return { kind: 'odd', value };
}

/** One short phrase per classified write, used in failure messages. */
function describeWrite(classified) {
    if (classified.kind === 'success') {
        return 'succeeded';
    }
    if (classified.kind === 'refusal') {
        const { code, httpStatus } = classified.refusal;
        return httpStatus === null ? 'refused by return value' : 'refused with ' + code + ' (HTTP ' + httpStatus + ')';
    }
    if (classified.kind === 'error') {
        const { errorName, code, httpStatus } = describeError(classified.error);
        return 'failed with ' + errorName +
            (classified.error instanceof ForgeKvsAPIError ? ' ' + code + ' (HTTP ' + httpStatus + ')' : '');
    }
    return 'returned ' + summarizeResult(classified.value);
}

/** Counts one accepted refusal: adds it to the summary and logs it. */
function recordRefusal(probe, scenarioId, operation, refusal) {
    probe.refusals.push({ scenario: scenarioId, operation, code: refusal.code, httpStatus: refusal.httpStatus });
    logInfo({
        event: 'refusal',
        scenario: scenarioId,
        operation,
        code: refusal.code,
        httpStatus: refusal.httpStatus,
        httpStatusText: refusal.httpStatusText,
        message: refusal.message
    });
}

/**
 * Runs one write that storage must refuse.
 *   - If it succeeds, or returns something odd, the scenario fails.
 *   - If it throws anything other than an accepted refusal, that error is
 *     rethrown, so the scenario fails with its name, code and status.
 *   - A refusal is counted only when findStateChange() reports no change.
 *
 * @param {Object}   probe
 * @param {string}   scenarioId
 * @param {string}   operation        short label used in logs
 * @param {string}   successFlag      'created' or 'updated'
 * @param {Function} attemptWrite     () => Promise, the repository write
 * @param {Function} findStateChange  async () => null if the stored state is untouched, else a description
 */
async function expectRefusal(probe, scenarioId, operation, successFlag, attemptWrite, findStateChange) {
    const classified = classifyWrite(await settle(attemptWrite), successFlag);
    if (classified.kind === 'error') {
        throw classified.error;
    }
    check(classified.kind === 'refusal', operation + ' was not refused: it ' + describeWrite(classified));
    const change = await findStateChange();
    check(change === null, operation + ' was ' + describeWrite(classified) + ', but the stored state changed (' + change + ')');
    recordRefusal(probe, scenarioId, operation, classified.refusal);
}

// ---------------------------------------------------------------------------
// Probe-only namespaced store
// ---------------------------------------------------------------------------

/**
 * Wraps the real Forge adapter from createForgeStateStore() and exposes the
 * same three primitives the repository needs (get, createIfAbsent and
 * setIfVersion). Each primitive puts runPrefix in front of the key before
 * passing the call on, so the repository and service run unmodified while
 * every record they touch lands in this run's private key space.
 *
 * Every key is recorded BEFORE its write is sent. A write that throws, or one
 * that storage applies even though it was expected to refuse it, is therefore
 * still cleaned up. A JSON copy of the last record passed to each key's write
 * is kept so scenario S3 can compare what was sent with what was stored.
 */
function createNamespacedStore(innerStore, runPrefix) {
    const recordedKeys = new Set();
    const lastWrittenRecords = new Map();

    function toProbeKey(key) {
        return runPrefix + key;
    }

    function recordWriteAttempt(probeKey, record) {
        recordedKeys.add(probeKey);
        lastWrittenRecords.set(probeKey, jsonCopy(record));
    }

    const store = Object.freeze({
        async get(key) {
            return innerStore.get(toProbeKey(key));
        },

        async createIfAbsent(key, record) {
            const probeKey = toProbeKey(key);
            recordWriteAttempt(probeKey, record);
            return innerStore.createIfAbsent(probeKey, record);
        },

        async setIfVersion(key, record, expectedVersion) {
            const probeKey = toProbeKey(key);
            recordWriteAttempt(probeKey, record);
            return innerStore.setIfVersion(probeKey, record, expectedVersion);
        }
    });

    return Object.freeze({
        store,
        toProbeKey,
        /** Every prefixed key written or attempted so far, in first-use order. */
        recordedKeys: () => [...recordedKeys],
        /** JSON copy of the last record sent for an unprefixed key, or undefined. */
        lastWrittenRecord(key) {
            const probeKey = toProbeKey(key);
            return lastWrittenRecords.has(probeKey) ? jsonCopy(lastWrittenRecords.get(probeKey)) : undefined;
        }
    });
}

// ---------------------------------------------------------------------------
// Scenario helpers
// ---------------------------------------------------------------------------

/** The four demo collections, JSON-copied exactly as initializeDemoProject() stores them. */
function demoDatasetCopy() {
    const { specimens, capabilities, groups, requirements } = demoData;
    return jsonCopy({ specimens, capabilities, groups, requirements });
}

/** A valid dataset that differs from the demo only in its specimen names. */
function renamedDemoDataset(suffix) {
    const dataset = demoDatasetCopy();
    dataset.specimens.forEach((specimen) => {
        specimen.name += suffix;
    });
    return dataset;
}

/** The stored record exactly as hosted storage returns it, bypassing the repository. */
function readRaw(probe, projectId) {
    return probe.namespaced.store.get(storageKeyFor(projectId));
}

/**
 * GROUP-B step P5 must keep prerequisiteStepId 'B1', and every other step must
 * keep an own prerequisiteStepId of null. Nested nulls are the values a storage
 * round trip is most likely to drop, so they are checked explicitly.
 */
function checkPrerequisites(dataset, label) {
    check(isPlainObject(dataset) && Array.isArray(dataset.groups), label + ': dataset.groups is not an array');
    let p5Count = 0;
    dataset.groups.forEach((group, groupIndex) => {
        check(isPlainObject(group) && Array.isArray(group.steps), label + ': groups[' + groupIndex + '].steps is not an array');
        group.steps.forEach((step, stepIndex) => {
            const where = label + ': groups[' + groupIndex + '].steps[' + stepIndex + ']';
            check(isPlainObject(step), where + ' is not an object');
            if (group.groupId === 'GROUP-B' && step.stepId === 'P5') {
                p5Count += 1;
                check(step.prerequisiteStepId === 'B1',
                    where + ' (P5) prerequisiteStepId is ' + preview(step.prerequisiteStepId) + ', expected "B1"');
            } else {
                check(hasOwn(step, 'prerequisiteStepId'), where + ' has no own prerequisiteStepId');
                check(step.prerequisiteStepId === null,
                    where + ' prerequisiteStepId is ' + preview(step.prerequisiteStepId) + ', expected null');
            }
        });
    });
    check(p5Count === 1, label + ': expected exactly one GROUP-B step P5, found ' + p5Count);
}

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------
// They run in order against shared state and stop at the first failure.
// Project A's version timeline: absent (S1), 1 (S2), 2 (S5), 3 (S8).
// A scenario may return a small detail object, which the summary includes.

// S1: before anything is written, every read reports "not initialized".
async function scenarioMissingRecord(probe) {
    check((await readRaw(probe, PROJECT_A)) === undefined, 'a raw record for A already exists');
    check((await probe.repository.getState(PROJECT_A)) === null, 'repository.getState(A) did not return null');
    const notInitialized = { status: 'not-initialized' };
    checkEqual(await probe.register.getSpecimenRegister(PROJECT_A), notInitialized, 'getSpecimenRegister(A)');
    checkEqual(await probe.register.getRequirementsAndGroups(PROJECT_A), notInitialized, 'getRequirementsAndGroups(A)');
    checkEqual(await probe.register.generateAllocation(PROJECT_A), notInitialized, 'generateAllocation(A)');
}

// S2: demo initialization creates version 1, and fresh reads return the demo data.
async function scenarioDemoInitReadback(probe) {
    const expected = demoDatasetCopy();
    checkEqual(await probe.register.initializeDemoProject(PROJECT_A),
        { status: 'initialized', version: 1 }, 'initializeDemoProject(A)');
    checkEqual(await probe.register.getSpecimenRegister(PROJECT_A),
        { status: 'ok', version: 1, specimens: expected.specimens }, 'getSpecimenRegister(A)');
    checkEqual(await probe.register.getRequirementsAndGroups(PROJECT_A),
        { status: 'ok', version: 1, requirements: expected.requirements, groups: expected.groups },
        'getRequirementsAndGroups(A)');
}

// S3: the stored record is exactly the record that was sent, nulls included.
async function scenarioExactRoundTrip(probe) {
    const raw = await readRaw(probe, PROJECT_A);
    check(isPlainObject(raw), 'the raw record for A is missing');
    const written = probe.namespaced.lastWrittenRecord(storageKeyFor(PROJECT_A));
    check(written !== undefined, 'no written record was captured for A');

    checkPrerequisites(raw.dataset, 'raw record for A');
    checkEqual(raw, written, 'raw record for A vs the record written');
    checkEqual(raw.dataset, demoDatasetCopy(), 'raw dataset for A vs demoData');
    checkEqual(raw.allocationPlan, { kind: PLAN_KIND_NONE }, 'raw allocationPlan for A');

    const state = await probe.repository.getState(PROJECT_A);
    check(state !== null, 'repository.getState(A) returned null');
    checkPrerequisites(state.dataset, 'repository.getState(A)');

    // Later scenarios write this dataset back unchanged.
    probe.storedDataset = jsonCopy(raw.dataset);
}

// S4: creating an existing record is refused and the original stays intact.
async function scenarioDuplicateCreateRefused(probe) {
    const before = await readRaw(probe, PROJECT_A);
    check(isPlainObject(before), 'the raw record for A is missing');

    // Valid contents that differ from the stored ones, so an overwrite would show.
    const duplicate = { dataset: renamedDemoDataset(' (duplicate create attempt)'), allocationPlan: NO_PLAN };
    await expectRefusal(probe, 'S4', 'createState over an existing record', 'created',
        () => probe.repository.createState(PROJECT_A, duplicate),
        async () => differenceBetween(before, await readRaw(probe, PROJECT_A)));

    checkEqual(await probe.register.initializeDemoProject(PROJECT_A),
        { status: 'already-initialized' }, 'second initializeDemoProject(A)');
    checkEqual(await readRaw(probe, PROJECT_A), before, 'raw record for A after the second initializeDemoProject');
}

// S5: generate a plan, validate it independently, save it as version 2.
async function scenarioGenerateValidateSave(probe) {
    const generated = await probe.register.generateAllocation(PROJECT_A);
    check(isPlainObject(generated) && generated.status === 'feasible',
        'generateAllocation(A) returned ' + summarizeResult(generated) + ', expected status "feasible"');
    check(generated.basedOnVersion === 1,
        'generateAllocation(A) basedOnVersion is ' + preview(generated.basedOnVersion) + ', expected 1');
    check(isPlainObject(generated.validation) && generated.validation.valid === true,
        'generateAllocation(A) did not report a valid plan');

    // The probe's own check, made directly against the dataset as stored.
    const raw = await readRaw(probe, PROJECT_A);
    check(isPlainObject(raw), 'the raw record for A is missing');
    const independent = validateAllocation(raw.dataset, generated.plan);
    check(independent.valid === true,
        'validateAllocation rejected the generated plan: ' + independent.errors.map((error) => error.code).join(', '));

    const plan = jsonCopy(generated.plan);
    checkEqual(await probe.register.saveAllocation(PROJECT_A, { basedOnVersion: 1, plan }),
        { status: 'saved', version: 2 }, 'saveAllocation(A, basedOnVersion 1)');

    // getState() re-validates the stored plan against the stored dataset on read.
    const state = await probe.repository.getState(PROJECT_A);
    check(state !== null, 'repository.getState(A) returned null after the save');
    const triples = plan.assignments.map(({ groupId, specimenId, specimenRevision }) => ({ groupId, specimenId, specimenRevision }));
    checkEqual(state.allocationPlan,
        { kind: PLAN_KIND_VALIDATED, basedOnVersion: 1, assignments: triples, reserveUsedCount: plan.reserveUsedCount },
        'stored allocationPlan for A');

    // S7 replays this exact proposal; S8 reuses its assignments.
    probe.plan = plan;
}

// S6: the save advanced the stored version by exactly one and kept the dataset.
async function scenarioVersionIncrement(probe) {
    const raw = await readRaw(probe, PROJECT_A);
    check(isPlainObject(raw), 'the raw record for A is missing');
    check(raw.version === 2, 'raw version for A is ' + preview(raw.version) + ', expected 2');
    check(raw.schemaVersion === SCHEMA_VERSION,
        'raw schemaVersion for A is ' + preview(raw.schemaVersion) + ', expected ' + SCHEMA_VERSION);
    check(raw.projectId === PROJECT_A, 'raw projectId for A is ' + preview(raw.projectId));
    checkEqual(raw.dataset, probe.storedDataset, 'raw dataset for A vs the dataset stored in S3');
}

// S7: a conditional write based on an old version is refused, and the service
// reports a conflict without writing.
async function scenarioStaleTransactionRefused(probe) {
    const before = await readRaw(probe, PROJECT_A);
    check(isPlainObject(before) && before.version === 2, 'the raw record for A is not at version 2');

    // NO_PLAN differs from the stored validated plan, so an applied write would show.
    await expectRefusal(probe, 'S7', 'replaceState with stale expectedVersion 1', 'updated',
        () => probe.repository.replaceState(PROJECT_A, 1, { dataset: probe.storedDataset, allocationPlan: NO_PLAN }),
        async () => differenceBetween(before, await readRaw(probe, PROJECT_A)));

    checkEqual(await probe.register.saveAllocation(PROJECT_A, { basedOnVersion: 1, plan: probe.plan }),
        { status: 'conflict', expectedVersion: 1, currentVersion: 2 }, 'stale saveAllocation(A, basedOnVersion 1)');
    checkEqual(await readRaw(probe, PROJECT_A), before, 'raw record for A after the stale saveAllocation');
}

// S8: two writers race against version 2. Exactly one may win.
async function scenarioConcurrentSingleWinner(probe) {
    const contentsX = { dataset: probe.storedDataset, allocationPlan: NO_PLAN };
    const contentsY = {
        dataset: probe.storedDataset,
        allocationPlan: {
            kind: PLAN_KIND_VALIDATED,
            basedOnVersion: 2,
            assignments: probe.plan.assignments,
            reserveUsedCount: probe.plan.reserveUsedCount
        }
    };

    // Both writes start before either is awaited, so both conditional
    // transactions are in flight at once. Promise.allSettled() waits for both
    // and never throws, whichever way each one ends.
    const pendingX = probe.repository.replaceState(PROJECT_A, 2, contentsX);
    const pendingY = probe.repository.replaceState(PROJECT_A, 2, contentsY);
    const [settledX, settledY] = await Promise.allSettled([pendingX, pendingY]);

    const writers = [
        { label: 'X', operation: 'concurrent replaceState X (no plan)', classified: classifyWrite(settledX, 'updated') },
        { label: 'Y', operation: 'concurrent replaceState Y (validated plan)', classified: classifyWrite(settledY, 'updated') }
    ];
    const winners = writers.filter((writer) => writer.classified.kind === 'success');
    const losers = writers.filter((writer) => writer.classified.kind === 'refusal');
    check(winners.length === 1 && losers.length === 1,
        'expected one success and one refusal, but X ' + describeWrite(writers[0].classified) +
        ' and Y ' + describeWrite(writers[1].classified));

    // The read-back for the loser's refusal: storage must hold the winner's record.
    const raw = await readRaw(probe, PROJECT_A);
    check(isPlainObject(raw) && raw.version === 3,
        'raw version for A after the concurrent writes is ' + preview(isPlainObject(raw) ? raw.version : raw) + ', expected 3');
    checkEqual(raw, jsonCopy(winners[0].classified.value.state), 'raw record for A vs the state returned to winner ' + winners[0].label);

    recordRefusal(probe, 'S8', losers[0].operation, losers[0].classified.refusal);
    probe.snapshotAfterConcurrentWrites = raw;
    return { winner: winners[0].label };
}

// S9: a conditional write to a record that does not exist is refused and
// creates nothing.
async function scenarioNonexistentConditionalRefused(probe) {
    check((await readRaw(probe, PROJECT_C)) === undefined, 'a raw record for C already exists');
    await expectRefusal(probe, 'S9', 'replaceState on a nonexistent record', 'updated',
        () => probe.repository.replaceState(PROJECT_C, 1, { dataset: probe.storedDataset, allocationPlan: NO_PLAN }),
        async () => {
            const raw = await readRaw(probe, PROJECT_C);
            return raw === undefined
                ? null
                : 'a record for C now exists with version ' + preview(isPlainObject(raw) ? raw.version : raw);
        });
}

// S10: writes to project B never affect project A.
async function scenarioIsolation(probe) {
    const datasetB = renamedDemoDataset(' (isolation B)');
    const created = await probe.repository.createState(PROJECT_B, { dataset: datasetB, allocationPlan: NO_PLAN });
    check(isPlainObject(created) && created.created === true, 'createState(B) returned ' + summarizeResult(created));

    const rawB = await readRaw(probe, PROJECT_B);
    check(isPlainObject(rawB), 'the raw record for B is missing');
    check(rawB.version === 1 && rawB.projectId === PROJECT_B,
        'raw record for B has version ' + preview(rawB.version) + ' and projectId ' + preview(rawB.projectId) +
        ', expected version 1 and projectId B');
    checkEqual(rawB.dataset, datasetB, 'raw dataset for B');
    checkEqual(await readRaw(probe, PROJECT_A), probe.snapshotAfterConcurrentWrites, 'raw record for A after creating B');

    const updatedDatasetB = renamedDemoDataset(' (isolation B, updated)');
    const updated = await probe.repository.replaceState(PROJECT_B, 1, { dataset: updatedDatasetB, allocationPlan: NO_PLAN });
    check(isPlainObject(updated) && updated.updated === true, 'replaceState(B, 1) returned ' + summarizeResult(updated));

    const rawB2 = await readRaw(probe, PROJECT_B);
    check(isPlainObject(rawB2) && rawB2.version === 2,
        'raw version for B after the update is ' + preview(isPlainObject(rawB2) ? rawB2.version : rawB2) + ', expected 2');
    checkEqual(rawB2.dataset, updatedDatasetB, 'raw dataset for B after the update');
    checkEqual(await readRaw(probe, PROJECT_A), probe.snapshotAfterConcurrentWrites, 'raw record for A after updating B');

    checkEqual(await probe.register.getSpecimenRegister(PROJECT_B),
        { status: 'ok', version: 2, specimens: updatedDatasetB.specimens }, 'getSpecimenRegister(B)');

    const keyA = probe.namespaced.toProbeKey(storageKeyFor(PROJECT_A));
    const keyB = probe.namespaced.toProbeKey(storageKeyFor(PROJECT_B));
    check(keyA !== keyB, 'projects A and B map to the same storage key');
    check(keyA.startsWith(probe.runPrefix) && keyB.startsWith(probe.runPrefix), 'a project key is outside the run prefix');
}

const SCENARIOS = Object.freeze([
    { id: 'S1', name: 'missing-record', run: scenarioMissingRecord },
    { id: 'S2', name: 'demo-init-readback', run: scenarioDemoInitReadback },
    { id: 'S3', name: 'exact-round-trip', run: scenarioExactRoundTrip },
    { id: 'S4', name: 'duplicate-create-refused', run: scenarioDuplicateCreateRefused },
    { id: 'S5', name: 'generate-validate-save', run: scenarioGenerateValidateSave },
    { id: 'S6', name: 'version-increment', run: scenarioVersionIncrement },
    { id: 'S7', name: 'stale-transaction-refused', run: scenarioStaleTransactionRefused },
    { id: 'S8', name: 'concurrent-single-winner', run: scenarioConcurrentSingleWinner },
    { id: 'S9', name: 'nonexistent-conditional-refused', run: scenarioNonexistentConditionalRefused },
    { id: 'S10', name: 'isolation', run: scenarioIsolation }
]);

/** Runs every scenario in order. After the first FAIL the rest are NOT_RUN. */
async function runScenarios(probe) {
    const results = [];
    let stopped = false;
    for (const scenario of SCENARIOS) {
        if (stopped) {
            results.push({ id: scenario.id, name: scenario.name, result: 'NOT_RUN' });
            continue;
        }
        try {
            const detail = await scenario.run(probe);
            results.push(detail === undefined
                ? { id: scenario.id, name: scenario.name, result: 'PASS' }
                : { id: scenario.id, name: scenario.name, result: 'PASS', detail });
        } catch (error) {
            stopped = true;
            results.push({ id: scenario.id, name: scenario.name, result: 'FAIL', detail: describeError(error) });
        }
    }
    return results;
}

// ---------------------------------------------------------------------------
// Cleanup
// ---------------------------------------------------------------------------

/**
 * Deletes every recorded key and reads it back to confirm it is gone. Keys come
 * only from the namespaced store's record of its own writes; storage is never
 * queried, listed or batch-read to find them. A key outside this run's prefix
 * is never deleted, and it marks cleanup as failed. Deleting a key that was
 * attempted but never stored (such as project C's) is harmless: the SDK treats
 * a missing key as already deleted.
 *
 * @returns {{ attempted: number, deleted: number, remaining: number, errors: Object[] }}
 *   attempted: keys inside the prefix that cleanup tried to delete
 *   deleted:   keys confirmed absent afterwards
 *   remaining: keys that may still exist
 *   errors:    one entry per problem, with only the key, code and HTTP status
 */
async function cleanUpRecordedKeys(recordedKeys, runPrefix) {
    const entityStore = kvs.entity(STATE_ENTITY_NAME);
    const cleanup = { attempted: 0, deleted: 0, remaining: 0, errors: [] };

    for (const key of recordedKeys) {
        if (!key.startsWith(runPrefix)) {
            cleanup.remaining += 1;
            cleanup.errors.push({ key, operation: 'delete', reason: 'outside-run-prefix' });
            continue;
        }
        cleanup.attempted += 1;
        try {
            await entityStore.delete(key);
        } catch (error) {
            cleanup.errors.push({ key, operation: 'delete', ...describeStorageError(error) });
        }
        // Confirm even after a failed delete, so `remaining` reflects storage.
        try {
            if ((await entityStore.get(key)) === undefined) {
                cleanup.deleted += 1;
            } else {
                cleanup.remaining += 1;
                cleanup.errors.push({ key, operation: 'confirm', reason: 'still-present' });
            }
        } catch (error) {
            cleanup.remaining += 1;
            cleanup.errors.push({ key, operation: 'confirm', ...describeStorageError(error) });
        }
    }
    return cleanup;
}

// ---------------------------------------------------------------------------
// Safety gates
// ---------------------------------------------------------------------------

function skip(reason, fields) {
    return { cleared: false, skipped: { result: 'SKIPPED', reason, ...fields } };
}

/**
 * Applies the five gates described in the file header. Returns
 * { cleared: true, environmentType, appVersion } once this invocation owns the
 * marker, or { cleared: false, skipped } with the SKIPPED summary to log.
 */
async function passSafetyGates(runId) {
    // Gate 1: a Forge runtime must be present. No storage call before gate 4.
    let environmentType;
    let appVersion;
    try {
        ({ environmentType, appVersion } = getAppContext());
    } catch (error) {
        return skip('app-context-unavailable', { error: describeError(error) });
    }

    // Gate 2: DEVELOPMENT only.
    if (environmentType !== 'DEVELOPMENT') {
        return skip('not-development', { environmentType, appVersion });
    }

    // Gate 3: hosted storage only, never the local emulator.
    if (process.env.FORGE_LOCAL_STORAGE === '1') {
        return skip('local-storage-emulation', { environmentType, appVersion });
    }

    // Gate 4: the marker must not exist yet. A failed read skips (fail closed).
    let marker;
    try {
        marker = await kvs.get(MARKER_KEY);
    } catch (error) {
        return skip('marker-read-failed', { environmentType, appVersion, error: describeError(error) });
    }
    if (marker !== undefined) {
        return skip('already-ran', { environmentType, appVersion });
    }

    // Gate 5: claim the marker. FAIL_IF_EXISTS makes a duplicate invocation that
    // also passed gate 4 lose here. No TTL, so the claim is permanent.
    try {
        await kvs.set(MARKER_KEY, { claimedAt: new Date().toISOString(), runId, appVersion }, { keyPolicy: 'FAIL_IF_EXISTS' });
    } catch (error) {
        return skip('marker-claim-failed', { environmentType, appVersion, error: describeError(error) });
    }
    return { cleared: true, environmentType, appVersion };
}

// ---------------------------------------------------------------------------
// Probe run (only after the marker has been claimed)
// ---------------------------------------------------------------------------

async function runClaimedProbe({ runId, startedAt, environmentType, appVersion }) {
    const runPrefix = RUN_PREFIX_ROOT + runId + ':';

    // createForgeStateStore() with no argument uses the real @forge/kvs client.
    const namespaced = createNamespacedStore(createForgeStateStore(), runPrefix);
    const repository = createProjectRepository(namespaced.store);
    const probe = {
        runPrefix,
        namespaced,
        repository,
        register: createSpecimenRegister(repository),
        refusals: [],
        // Filled in by earlier scenarios for later ones.
        storedDataset: null,
        plan: null,
        snapshotAfterConcurrentWrites: null
    };

    let scenarios = [];
    let internalError = null;
    let cleanup = null;
    try {
        scenarios = await runScenarios(probe);
    } catch (error) {
        // runScenarios() catches scenario errors itself; this is a last resort.
        internalError = describeError(error);
    } finally {
        // Runs however the scenarios ended, so recorded keys are always removed.
        cleanup = await cleanUpRecordedKeys(namespaced.recordedKeys(), runPrefix);
    }

    const allScenariosPassed = scenarios.length === SCENARIOS.length &&
        scenarios.every((scenario) => scenario.result === 'PASS');
    const nothingLeftBehind = cleanup.remaining === 0 && cleanup.errors.length === 0;

    const summary = {
        result: allScenariosPassed && nothingLeftBehind && internalError === null ? 'PASS' : 'FAIL',
        runId,
        environmentType,
        appVersion,
        scenarios,
        refusals: probe.refusals,
        cleanup
    };
    if (internalError !== null) {
        summary.internalError = internalError;
    }
    summary.durationMs = Date.now() - startedAt;

    if (summary.result === 'PASS') {
        logInfo(summary);
    } else {
        logFailure(summary);
    }
    return summary;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Scheduled trigger handler (manifest: testing/hostedStorageProbe.run).
 *
 * Forge passes an event and an invocation context. The probe reads neither
 * and logs neither. It never throws; it returns the same summary it logs.
 */
async function run(event, context) {
    const startedAt = Date.now();
    let runId = null;
    try {
        runId = crypto.randomUUID();
        const gate = await passSafetyGates(runId);
        if (!gate.cleared) {
            logInfo(gate.skipped);
            return gate.skipped;
        }
        return await runClaimedProbe({
            runId,
            startedAt,
            environmentType: gate.environmentType,
            appVersion: gate.appVersion
        });
    } catch (error) {
        const summary = {
            result: 'FAIL',
            reason: 'probe-internal-error',
            runId,
            error: describeError(error),
            durationMs: Date.now() - startedAt
        };
        logFailure(summary);
        return summary;
    }
}

module.exports = { run };
