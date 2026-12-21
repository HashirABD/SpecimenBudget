// SpecimenBudget Destruction Check workflow validator.
//
// WHAT IT DOES
//   Jira runs `validate` before it lets a work item through a workflow
//   transition that has this validator attached (the jira:workflowValidator
//   module in manifest.yml, function destruction-check-fn). The transition is
//   allowed only when BOTH of these hold:
//     - the specimen named on the work item may be used for destructive testing
//       according to the project's LIVE SpecimenBudget data: it is in the
//       project's register, available, not quarantined, not a protected reserve
//       that is still unauthorized, and it has a destructive testing capability;
//     - destruction evidence for that very specimen exists in Jira: every
//       requirement that blocks the work item is complete and carries the same
//       specimen label as the work item.
//
// ORDER OF CHECKS
//   Each step returns a block before any later Jira call or storage read:
//     1. Work item. The event must name the work item (event.issue.key).
//     2. Transition-time changes, with no calls at all. The transition must not
//        change labels or issue links (see MODIFIED FIELDS below).
//     3. ONE read of the work item, as the user, for its labels, its issue links
//        and its project.
//     4. Specimen label. Exactly one label "specimen-<ID>" with a non-empty ID.
//        The ID is the text after "specimen-", exactly: no trimming, no case
//        folding and no partial matching, so "specimen-SP-001" names SP-001 and
//        nothing else.
//     5. ONE read of the project's SpecimenBudget state.
//     6. Live specimen state (evaluateSpecimen).
//     7. Destruction evidence: each blocking requirement is read as the user,
//        must report the work item's project ID (fields.project.id), and is
//        then checked by evaluateRequirements.
//
// TRUST BOUNDARY
//   The project whose SpecimenBudget data is checked is the one Jira reports for
//   the work item (fields.project.id), read in step 3 as the transitioning user.
//   Project or issue data anywhere else in the event, and anything written in a
//   label, is never used to choose the project. One project's data can never
//   satisfy the check of a work item in another project.
//
// MODIFIED FIELDS
//   Steps 3 and 7 read the work item and its requirements through the Jira REST
//   API. Changes made on a transition screen are described separately, in the
//   top-level event.modifiedFields: an object holding the new values of the
//   fields the transition changes, including the initial (create) transition.
//   Its keys are the field IDs of the REST API v3 "Get issue" format, so the
//   labels field is `labels` and linked issues are `issuelinks`. Fields that are
//   not changed are left out, and an array field set to empty or null appears
//   with the value null, so this check looks only at WHICH KEYS ARE PRESENT,
//   never at their values. When either key is present, the REST read could be
//   showing a specimen label or links that the transition is about to replace,
//   so the transition is blocked and the user is asked to save those changes
//   first. Changes to any other field are allowed.
//   Jira only attaches modifiedFields when the app has been granted the
//   read:jira-work scope, which manifest.yml declares. A missing modifiedFields
//   property is read as "no field changed", so this check relies on that scope
//   staying granted.
//
// WHAT IS NEVER DESTRUCTION EVIDENCE
//   An allocation plan, saved or not, and a reserve authorization. The
//   allocation plan is never read here. A reserve authorization only clears the
//   protected reserve condition of step 6; the evidence of step 7 is always
//   required, and it must carry the specimen's own label.
//
// STORAGE IS READ-ONLY HERE
//   Only repository.getState(projectId) is ever called. Nothing is created,
//   repaired or written back, whatever the stored state looks like.
//
// FAIL CLOSED
//   A missing work item key, transition data that cannot be checked, a failed or
//   unusable Jira answer, a missing or malformed project ID, missing project
//   data, malformed state, a storage failure and any unexpected fault all block
//   the transition. validate never throws.
//
// LOGGING
//   Each failure that comes from a throw or from an unusable answer writes one
//   line with exactly four fields, for example
//     SB_DESTRUCTION_CHECK {"stage":"work-item","errorName":"JiraRequestError",
//                           "code":"UNEXPECTED_HTTP_STATUS","httpStatus":404}
//   The stages are 'work-item', 'project-state', 'requirements' and
//   'unexpected'. Error messages, issue keys, labels, specimen IDs, account IDs,
//   payloads and response bodies are never logged. Expected blocks (a missing
//   label, a specimen that cannot be used, missing or failed evidence, a changed
//   label or link) are not logged at all.
//
// LOADING AND TESTING
//   Requiring this module touches neither Jira nor storage. The production
//   check, and with it the storage adapter, is only built on the first call.
//   createDestructionCheck() takes the Jira transport, the repository and the
//   logger as optional dependencies, so the unit tests run the real checks
//   outside Forge.

'use strict';

// @forge/api provides the Forge REST client (`api`) and the URL-safe template tag (`route`).
//   api.asUser() returns a client that calls Jira with the identity of the user
//   who is performing the transition, so Jira applies that user's permissions.
//   route builds the request path. Forge refuses product requests whose path was
//   not built with route. It URL-encodes each interpolated value and refuses
//   values that contain "?" or "../".
// @forge/api is compiled from TypeScript, so CommonJS code finds the `api`
// object on the module's `default` export.
const forgeApi = require('@forge/api');
const api = forgeApi.default;
const route = forgeApi.route;

// The project repository validates every stored record when it reads it and
// returns frozen state rebuilt through the domain factories (src/domain/model.js).
// createForgeStateStore() loads the Forge storage SDK only when it is called,
// so requiring the repository module touches no storage.
const {
    createForgeStateStore,
    createProjectRepository,
    PROJECT_ID_PATTERN
} = require('./storage/projectRepository');

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// Jira issue link type whose inward side marks the requirement as blocking this work item.
// In Jira, a "Blocks" link shows as "is blocked by" on the blocked issue. That side appears
// as `inwardIssue` in the issue's `issuelinks` field.
const BLOCKING_LINK_TYPE_NAME = 'Blocks';

// Prefix that identifies a specimen label, for example "specimen-SP-001".
// Assumption: the specimen ID is stored as a label that uses this prefix.
const SPECIMEN_LABEL_PREFIX = 'specimen-';

// Jira status category key for a finished status. A requirement is complete when its status is in this category.
const DONE_STATUS_CATEGORY_KEY = 'done';

// The fields read from Jira. The work item is read once, for its specimen
// label, its blocking links and its project. Each blocking requirement is read
// for its specimen label, its status and its project.
const WORK_ITEM_FIELDS = 'labels,issuelinks,project';
const REQUIREMENT_FIELDS = 'labels,status,project';

// The REST API v3 IDs of the system fields that must not change during the
// transition (see MODIFIED FIELDS in the header comment).
const FIELDS_LOCKED_DURING_TRANSITION = Object.freeze(['labels', 'issuelinks']);

// Every log line starts with this tag, so the lines are easy to find with
// `forge logs`. Logged strings are cut to MAX_LOGGED_STRING_LENGTH characters.
const LOG_TAG = 'SB_DESTRUCTION_CHECK ';
const MAX_LOGGED_STRING_LENGTH = 100;

// The stage of the check that failed, as written to the log.
const STAGE_WORK_ITEM = 'work-item';
const STAGE_PROJECT_STATE = 'project-state';
const STAGE_REQUIREMENTS = 'requirements';
const STAGE_UNEXPECTED = 'unexpected';

// Codes for answers that could not be used. JiraRequestError carries the first
// three. The last two are logged directly, because nothing was thrown.
const UNEXPECTED_HTTP_STATUS = 'UNEXPECTED_HTTP_STATUS';
const INVALID_JSON = 'INVALID_JSON';
const UNEXPECTED_RESPONSE_BODY = 'UNEXPECTED_RESPONSE_BODY';
const UNEXPECTED_PROJECT_ID = 'UNEXPECTED_PROJECT_ID';
const UNEXPECTED_STATE = 'UNEXPECTED_STATE';

// The messages Jira shows the user when the transition is blocked. None of them
// quotes a Jira response, stored data or an error. The messages built in
// evaluateSpecimen, evaluateRequirements and step 7 of runChecks name only the
// specimen label or ID and the requirement keys that the user can already see
// on the work item.
const MESSAGES = Object.freeze({
    missingIssueKey: 'Transition blocked: the work item key is missing.',
    unreadableTransitionData: 'Transition blocked: the transition data could not be checked.',
    lockedFieldsChanged:
        'Transition blocked: labels and issue links cannot be changed during this transition. ' +
        'Save those changes first, then run the transition again.',
    unreadableWorkItem: 'Transition blocked: the destruction check could not read this work item.',
    unknownProject: 'Transition blocked: the destruction check could not identify this work item\'s project.',
    // The same sentence evaluateRequirements returns when the specimen label is missing.
    missingSpecimenLabel: 'Transition blocked: exactly one specimen label with a non-empty ID is required.',
    unreadableProjectState: 'Transition blocked: the SpecimenBudget data for this project could not be read.',
    noProjectState: 'Transition blocked: this project has no SpecimenBudget data, so the specimen cannot be checked.',
    unreadableRequirements: 'Transition blocked: the destruction check could not read the linked requirements.',
    unexpected: 'Transition blocked: the destruction check could not be completed.'
});

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * Thrown when a Jira answer cannot be used: a response that is not "ok", a
 * body that is not JSON, or a body without the expected fields. Its message is
 * a fixed sentence that never contains an issue key or any part of the
 * response. `code` says what was wrong, and `httpStatus` is the HTTP status
 * Jira returned, or null.
 */
class JiraRequestError extends Error {
    constructor(code, httpStatus) {
        super('The Jira response could not be used (' + code + ').');
        this.name = 'JiraRequestError';
        this.code = code;
        this.httpStatus = Number.isInteger(httpStatus) ? httpStatus : null;
    }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

// A non-null object that is not an array. Parsed JSON objects pass.
function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value) {
    return typeof value === 'string' && value.trim() !== '';
}

// Reads a property only when the object itself defines it, so nothing can be
// picked up from the prototype chain.
function ownValue(object, key) {
    return isPlainObject(object) && Object.hasOwn(object, key) ? object[key] : undefined;
}

// The answer Jira expects from a validator that blocks the transition.
function blocked(errorMessage) {
    return { result: false, errorMessage };
}

// The dataset collections evaluateSpecimen reads must be arrays.
function isDataset(dataset) {
    return isPlainObject(dataset) && Array.isArray(dataset.specimens) && Array.isArray(dataset.capabilities);
}

// True when `state` is a state object of the project with this ID. The real
// repository already guarantees this. Checking it again keeps one project's
// data from ever answering for another, whatever repository is injected.
function isStateOfProject(state, projectId) {
    return isPlainObject(state) && state.projectId === projectId && isDataset(state.dataset);
}

function loggableString(value) {
    return typeof value === 'string' ? value.slice(0, MAX_LOGGED_STRING_LENGTH) : null;
}

// ---------------------------------------------------------------------------
// Log entries
// ---------------------------------------------------------------------------

/**
 * The only facts ever logged about a thrown error: its name, its code and an
 * HTTP status. The message is left out on purpose, because it can quote a Jira
 * response, stored data or an issue key. A missing value, or one of an
 * unexpected type, is logged as null.
 */
function describeThrownFailure(stage, error) {
    const details = typeof error === 'object' && error !== null ? error : {};
    // JiraRequestError keeps the HTTP status in httpStatus. Forge's own HTTP
    // errors from requestJira keep it in status.
    const httpStatus = [details.httpStatus, details.status].find((value) => Number.isInteger(value));
    return {
        stage,
        errorName: loggableString(details.name),
        code: Number.isInteger(details.code) ? details.code : loggableString(details.code),
        httpStatus: httpStatus === undefined ? null : httpStatus
    };
}

/** A log entry for an answer that could not be used although nothing was thrown. */
function describeUnusableAnswer(stage, code) {
    return { stage, errorName: null, code, httpStatus: null };
}

// ---------------------------------------------------------------------------
// Pure decision functions
// ---------------------------------------------------------------------------

// Accept exactly one specimen label with a non-empty ID.
// Reject ambiguous identities regardless of label ordering.
function findSpecimenLabel(labels) {
    if (!Array.isArray(labels)) {
        return null;
    }

    const matches = labels.filter(
        label => typeof label === 'string' &&
            label.startsWith(SPECIMEN_LABEL_PREFIX)
    );

    if (matches.length !== 1) {
        return null;
    }

    const id = matches[0].slice(SPECIMEN_LABEL_PREFIX.length);

    if (!id.trim() || id !== id.trim()) {
        return null;
    }

    return matches[0];
}

// Reads the `issuelinks` array and returns the keys of the issues that block this work item.
// Links of other types are ignored.
function findBlockingRequirementKeys(issuelinks) {
    if (!Array.isArray(issuelinks)) {
        return [];
    }
    const keys = [];
    for (const link of issuelinks) {
        const isBlockingLink =
            link &&
            link.type &&
            link.type.name === BLOCKING_LINK_TYPE_NAME &&
            link.inwardIssue &&
            typeof link.inwardIssue.key === 'string';

        if (isBlockingLink) {
            keys.push(link.inwardIssue.key);
        }
    }
    return keys;
}

// Decides whether the transition may continue.
//
// Arguments:
//   specimenLabel: the specimen label on the work item being transitioned, or null.
//   requirements: an array of { key, labels, statusCategoryKey } for each blocking requirement.
//
// Returns { allowed: boolean, errorMessage: string }.
function evaluateRequirements(specimenLabel, requirements) {
    // Fail closed: without a specimen label there is nothing to match against.
    if (!specimenLabel) {
        return {
            allowed: false,
            errorMessage: 'Transition blocked: exactly one specimen label with a non-empty ID is required.'
        };
    }

    // Fail closed: no blocking requirements means the evidence is missing.
    if (!Array.isArray(requirements) || requirements.length === 0) {
        return {
            allowed: false,
            errorMessage: 'Transition blocked: no blocking requirements are linked, so the destruction evidence is missing.'
        };
    }

    const incompleteKeys = [];
    const mismatchedKeys = [];

    for (const requirement of requirements) {
        if (requirement.statusCategoryKey !== DONE_STATUS_CATEGORY_KEY) {
            incompleteKeys.push(requirement.key);
        }

        const requirementSpecimenLabel = findSpecimenLabel(requirement.labels);
        if (requirementSpecimenLabel !== specimenLabel) {
            mismatchedKeys.push(requirement.key);
        }
    }

    if (incompleteKeys.length === 0 && mismatchedKeys.length === 0) {
        return { allowed: true, errorMessage: '' };
    }

    const problems = [];
    if (incompleteKeys.length > 0) {
        problems.push('incomplete: ' + incompleteKeys.join(', '));
    }
    if (mismatchedKeys.length > 0) {
        problems.push('specimen does not match ' + specimenLabel + ': ' + mismatchedKeys.join(', '));
    }

    return {
        allowed: false,
        errorMessage: 'Transition blocked by blocking requirements (' + problems.join('; ') + ').'
    };
}

// True when at least one of the specimen's capabilities is a destructive
// capability of the dataset (TestCapability.isDestructive in the domain model).
function hasDestructiveCapability(specimen, capabilities) {
    const capabilityIds = Array.isArray(specimen.capabilityIds) ? specimen.capabilityIds : [];
    return capabilityIds.some((capabilityId) => capabilities.some((capability) =>
        isPlainObject(capability) &&
        capability.capabilityId === capabilityId &&
        capability.isDestructive === true));
}

/**
 * Decides whether one specimen of a project's live SpecimenBudget register may
 * be used for destructive testing. It is pure: no I/O and no logging.
 *
 * Arguments:
 *   specimenId: the exact specimen ID from the work item's specimen label, for
 *               example "SP-001" for the label "specimen-SP-001".
 *   dataset:    state.dataset as repository.getState(projectId) returns it.
 *
 * The specimen is found by strict equality of its specimenId, so "SP-01",
 * "sp-001" and "SP-0010" never name SP-001. Then every condition below that
 * fails is listed in the message, in this order:
 *   'quarantined'                       isQuarantined is true;
 *   'not available'                     isAvailable is not true;
 *   'protected reserve not authorized'  isProtectedReserve is true and
 *                                       isReserveAuthorized is not true;
 *   'no destructive testing capability' none of the specimen's capabilityIds
 *                                       names a dataset capability whose
 *                                       isDestructive is true.
 * Only an explicit true counts as "available" or "authorized".
 *
 * The allocation plan is deliberately not an argument: an allocation never
 * makes a specimen eligible. A reserve authorization only clears its own
 * condition; it is never evidence that destruction may go ahead.
 *
 * Returns { allowed: boolean, errorMessage: string }, like evaluateRequirements.
 */
function evaluateSpecimen(specimenId, dataset) {
    // Fail closed: without a specimen ID there is nothing to look up.
    if (!isNonEmptyString(specimenId)) {
        return { allowed: false, errorMessage: MESSAGES.missingSpecimenLabel };
    }
    // Fail closed: data that is not a dataset cannot say anything about the specimen.
    if (!isDataset(dataset)) {
        return { allowed: false, errorMessage: MESSAGES.unreadableProjectState };
    }

    const matches = dataset.specimens.filter(
        (specimen) => isPlainObject(specimen) && specimen.specimenId === specimenId
    );
    if (matches.length === 0) {
        return {
            allowed: false,
            errorMessage: 'Transition blocked: specimen ' + specimenId +
                ' is not in this project\'s SpecimenBudget register.'
        };
    }
    if (matches.length > 1) {
        // The repository never returns two specimens with the same ID. If it
        // happens anyway, the data cannot say which specimen is meant.
        return { allowed: false, errorMessage: MESSAGES.unreadableProjectState };
    }

    const specimen = matches[0];
    const reasons = [];
    if (specimen.isQuarantined === true) {
        reasons.push('quarantined');
    }
    if (specimen.isAvailable !== true) {
        reasons.push('not available');
    }
    if (specimen.isProtectedReserve === true && specimen.isReserveAuthorized !== true) {
        reasons.push('protected reserve not authorized');
    }
    if (!hasDestructiveCapability(specimen, dataset.capabilities)) {
        reasons.push('no destructive testing capability');
    }

    if (reasons.length > 0) {
        return {
            allowed: false,
            errorMessage: 'Transition blocked: specimen ' + specimenId +
                ' cannot be used for destructive testing (' + reasons.join('; ') + ').'
        };
    }
    return { allowed: true, errorMessage: '' };
}

/**
 * Step 2. Checks event.modifiedFields without any call (see MODIFIED FIELDS in
 * the header comment). Returns a block, or null when the transition may go on.
 */
function checkModifiedFields(event) {
    // No modifiedFields means that no field changed. This relies on the
    // read:jira-work scope being granted: without it, Jira leaves the property
    // out even when fields do change.
    if (!Object.hasOwn(event, 'modifiedFields')) {
        return null;
    }
    const modifiedFields = event.modifiedFields;
    if (!isPlainObject(modifiedFields)) {
        return blocked(MESSAGES.unreadableTransitionData);
    }
    // A cleared field is present with the value null, so only the key counts.
    if (FIELDS_LOCKED_DURING_TRANSITION.some((fieldId) => Object.hasOwn(modifiedFields, fieldId))) {
        return blocked(MESSAGES.lockedFieldsChanged);
    }
    return null;
}

// ---------------------------------------------------------------------------
// Production defaults
// ---------------------------------------------------------------------------

// The production transport for every Jira call. api.asUser() is called on
// every request, not once at load time, because it must pick up the user of the
// CURRENT invocation. Outside the Forge runtime this fails, which is why the
// unit tests inject their own requestJira.
function defaultRequestJira(path, options) {
    return api.asUser().requestJira(path, options);
}

// The production logger: one line per failure, in the format described in the
// header comment.
function logToConsole(entry) {
    console.error(LOG_TAG + JSON.stringify(entry));
}

// ---------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------

/**
 * Creates a Destruction Check. Every dependency is optional. A missing one gets
 * its production default, and the default repository is only built when it is
 * first needed, so creating a check touches neither Jira nor storage.
 *
 * @param {object}   [dependencies]
 * @param {Function} [dependencies.requestJira] (route, options) => Promise<Response> for every Jira call.
 *                                              Defaults to api.asUser().requestJira. Tests pass a fake
 *                                              that returns { ok, status, json() } objects.
 * @param {object}   [dependencies.repository]  { getState(projectId) }. Defaults to
 *                                              createProjectRepository(createForgeStateStore()).
 *                                              Only getState is ever called.
 * @param {Function} [dependencies.logFailure]  (entry) => void, called once per failure with
 *                                              { stage, errorName, code, httpStatus }. Defaults to
 *                                              console.error with the SB_DESTRUCTION_CHECK tag.
 * @returns {Function} async validate(event) => { result: boolean, errorMessage: string }
 */
function createDestructionCheck(dependencies) {
    const provided = dependencies === undefined ? {} : dependencies;
    if (!isPlainObject(provided)) {
        throw new TypeError('dependencies must be an object');
    }
    const { requestJira = defaultRequestJira, logFailure = logToConsole } = provided;
    if (typeof requestJira !== 'function') {
        throw new TypeError('requestJira must be a function');
    }
    if (typeof logFailure !== 'function') {
        throw new TypeError('logFailure must be a function');
    }
    if (provided.repository !== undefined &&
        !(isPlainObject(provided.repository) && typeof provided.repository.getState === 'function')) {
        throw new TypeError('repository must implement getState(projectId)');
    }

    // Built on first use. It holds no per-user data.
    let repository = provided.repository === undefined ? null : provided.repository;

    function getRepository() {
        if (repository === null) {
            repository = createProjectRepository(createForgeStateStore());
        }
        return repository;
    }

    // Logs one failure. Logging must never change the answer, so anything
    // thrown while describing or writing the entry is ignored.
    function recordFailure(describeEntry) {
        try {
            logFailure(describeEntry());
        } catch (ignored) {
            // The transition is blocked either way.
        }
    }

    /**
     * Reads one Jira issue as the user and returns its `fields` object.
     * Throws when the request fails or the answer cannot be used, so the caller
     * can fail closed. Errors thrown by requestJira itself propagate unchanged.
     */
    async function readIssueFields(issueKey, fields) {
        // route`` encodes the interpolated key and field list so they are safe inside the URL.
        const response = await requestJira(
            route`/rest/api/3/issue/${issueKey}?fields=${fields}`,
            { method: 'GET', headers: { Accept: 'application/json' } }
        );

        const httpStatus = isPlainObject(response) ? response.status : null;
        if (!isPlainObject(response) || response.ok !== true) {
            throw new JiraRequestError(UNEXPECTED_HTTP_STATUS, httpStatus);
        }

        let body;
        try {
            body = await response.json();
        } catch (ignored) {
            // The parse error is dropped on purpose: its message can quote the body.
            throw new JiraRequestError(INVALID_JSON, httpStatus);
        }

        const issueFields = ownValue(body, 'fields');
        if (!isPlainObject(issueFields)) {
            throw new JiraRequestError(UNEXPECTED_RESPONSE_BODY, httpStatus);
        }
        return issueFields;
    }

    /**
     * Step 7. Reads one blocking requirement as the user, in the shape
     * evaluateRequirements expects. A requirement without a status category
     * cannot be judged, so it counts as unreadable.
     */
    async function readRequirement(requirementKey) {
        const fields = await readIssueFields(requirementKey, REQUIREMENT_FIELDS);
        const statusCategory = ownValue(ownValue(fields, 'status'), 'statusCategory');
        if (!isPlainObject(statusCategory)) {
            throw new JiraRequestError(UNEXPECTED_RESPONSE_BODY, null);
        }
        return {
            key: requirementKey,
            labels: ownValue(fields, 'labels'),
            statusCategoryKey: ownValue(statusCategory, 'key'),
            projectId: ownValue(ownValue(fields, 'project'), 'id')
        };
    }

    /** Steps 1 to 7 of the header comment, in order. Throws only on an unexpected fault. */
    async function runChecks(event) {
        // Step 1: the work item being transitioned.
        const issueKey = ownValue(ownValue(event, 'issue'), 'key');
        if (!isNonEmptyString(issueKey)) {
            return blocked(MESSAGES.missingIssueKey);
        }

        // Step 2: labels and issue links must not change during the transition.
        // `event` is a plain object here, because step 1 found its issue key.
        const modifiedFieldsBlock = checkModifiedFields(event);
        if (modifiedFieldsBlock !== null) {
            return modifiedFieldsBlock;
        }

        // Step 3: ONE read of the work item, as the user.
        let workItem;
        try {
            workItem = await readIssueFields(issueKey, WORK_ITEM_FIELDS);
        } catch (error) {
            recordFailure(() => describeThrownFailure(STAGE_WORK_ITEM, error));
            return blocked(MESSAGES.unreadableWorkItem);
        }

        // The project is the one Jira reports for this work item, and nothing else.
        const projectId = ownValue(ownValue(workItem, 'project'), 'id');
        if (typeof projectId !== 'string' || !PROJECT_ID_PATTERN.test(projectId)) {
            recordFailure(() => describeUnusableAnswer(STAGE_WORK_ITEM, UNEXPECTED_PROJECT_ID));
            return blocked(MESSAGES.unknownProject);
        }

        // Step 4: exactly one specimen label. Its ID is used exactly as written.
        const specimenLabel = findSpecimenLabel(ownValue(workItem, 'labels'));
        if (specimenLabel === null) {
            return blocked(MESSAGES.missingSpecimenLabel);
        }
        const specimenId = specimenLabel.slice(SPECIMEN_LABEL_PREFIX.length);

        // Step 5: ONE read of the project's state. Never a write.
        let state;
        try {
            state = await getRepository().getState(projectId);
        } catch (error) {
            // Malformed state, an invalid project ID and storage failures all end here.
            recordFailure(() => describeThrownFailure(STAGE_PROJECT_STATE, error));
            return blocked(MESSAGES.unreadableProjectState);
        }
        if (state === null) {
            return blocked(MESSAGES.noProjectState);
        }
        if (!isStateOfProject(state, projectId)) {
            recordFailure(() => describeUnusableAnswer(STAGE_PROJECT_STATE, UNEXPECTED_STATE));
            return blocked(MESSAGES.unreadableProjectState);
        }

        // Step 6: the specimen's live state. The allocation plan is never read.
        const specimenDecision = evaluateSpecimen(specimenId, state.dataset);
        if (!specimenDecision.allowed) {
            return blocked(specimenDecision.errorMessage);
        }

        // Step 7: the destruction evidence, read as the user.
        const requirementKeys = findBlockingRequirementKeys(ownValue(workItem, 'issuelinks'));
        let requirements;
        try {
            requirements = await Promise.all(requirementKeys.map(readRequirement));
        } catch (error) {
            recordFailure(() => describeThrownFailure(STAGE_REQUIREMENTS, error));
            return blocked(MESSAGES.unreadableRequirements);
        }
        // Evidence counts only from this work item's project. The IDs are checked once
        // every read has succeeded, so a failed read is still logged as before.
        if (requirements.some((requirement) => typeof requirement.projectId !== 'string' ||
                !PROJECT_ID_PATTERN.test(requirement.projectId))) {
            recordFailure(() => describeUnusableAnswer(STAGE_REQUIREMENTS, UNEXPECTED_PROJECT_ID));
            return blocked(MESSAGES.unreadableRequirements);
        }
        // A requirement from another project is named in the message, never left out.
        const otherProjectKeys = requirements
            .filter((requirement) => requirement.projectId !== projectId)
            .map((requirement) => requirement.key);
        if (otherProjectKeys.length > 0) {
            return blocked('Transition blocked by blocking requirements (from another project: ' +
                otherProjectKeys.join(', ') + ').');
        }
        const decision = evaluateRequirements(specimenLabel, requirements);
        return { result: decision.allowed, errorMessage: decision.errorMessage };
    }

    /**
     * The validator. Never throws: any unexpected fault blocks the transition.
     *
     * @param {*} event the jira:workflowValidator payload:
     *        { issue: { id, key }, configuration?, context, user, transition, modifiedFields? }
     */
    return async function validate(event) {
        try {
            return await runChecks(event);
        } catch (error) {
            recordFailure(() => describeThrownFailure(STAGE_UNEXPECTED, error));
            return blocked(MESSAGES.unexpected);
        }
    };
}

// ---------------------------------------------------------------------------
// Production wiring
// ---------------------------------------------------------------------------

// Built on the first call and reused while Forge keeps this module loaded. It
// holds no per-user or per-request data.
let productionCheck = null;

function getProductionCheck() {
    if (productionCheck === null) {
        productionCheck = createDestructionCheck();
    }
    return productionCheck;
}

// Forge calls this function for the workflow validator (destructionCheck.validate
// in manifest.yml). `event` has the shape documented for jira:workflowValidator.
// Creating the production check cannot throw, and the check itself never throws.
async function validate(event) {
    return getProductionCheck()(event);
}

module.exports = {
    validate,
    evaluateRequirements,
    findSpecimenLabel,
    findBlockingRequirementKeys,
    createDestructionCheck,
    evaluateSpecimen
};
