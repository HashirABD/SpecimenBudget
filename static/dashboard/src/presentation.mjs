// Presentation helpers for the SpecimenBudget dashboard (frontend).
//
// WHAT THIS FILE IS
//   Pure functions that turn resolver responses and stored records into the
//   words, labels and numbers the dashboard shows. There is no DOM access, no
//   @forge/bridge import, no network call and no clock in here, so every
//   function returns the same output for the same input.
//
// WHO USES IT
//   - The browser bundle: main.js and the files in views/ import it, and
//     esbuild (scripts/build-dashboard.js) bundles it into build/main.js.
//   - Node's built-in test runner: presentation.test.mjs imports it directly.
//     The .mjs extension tells Node that this file is an ES module (it uses
//     `export`), so no extra package.json "type" setting is needed.
//
// THE RULE THIS FILE FOLLOWS
//   It maps codes to messages. It never decides whether an allocation is
//   feasible, which specimen is eligible, or which steps a replacement
//   specimen must repeat: those answers always come from the resolver, which
//   gets them from the Specimen Register and Specimen Recovery services.
//   Counting a stored flag for a summary card is fine; re-deriving a rule is not.

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPositiveInteger(value) {
    return Number.isSafeInteger(value) && value >= 1;
}

function countWhere(items, predicate) {
    return items.reduce((total, item) => (predicate(item) ? total + 1 : total), 0);
}

/**
 * "1 specimen", "2 specimens". Only the English plural rule is needed.
 *
 * @param {number} count
 * @param {string} singular
 * @param {string} pluralForm
 */
export function plural(count, singular, pluralForm) {
    return count + ' ' + (count === 1 ? singular : pluralForm);
}

// ---------------------------------------------------------------------------
// Resolver responses
// ---------------------------------------------------------------------------

/**
 * Every resolver function answers with a plain object that has a `status`
 * string (see src/dashboard/dashboardService.js). api.js passes every answer
 * through this guard, so the rest of the dashboard can always read
 * `response.status`. Anything else is treated as a generic error.
 *
 * @param {*} value whatever invoke() resolved with
 * @returns {object} the value itself, or { status: 'error' }
 */
export function toResolverResponse(value) {
    if (isPlainObject(value) && typeof value.status === 'string' && value.status !== '') {
        return value;
    }
    return { status: 'error' };
}

// Checks the parts of an 'ok' getDashboard response that the views read, so
// a surprising response shows the error state instead of breaking the page.
function hasDashboardShape(response) {
    const dataset = response.dataset;
    const plan = response.allocationPlan;
    if (!isPlainObject(dataset) || !isPlainObject(plan)) {
        return false;
    }
    // The saved-allocation table (Task 2.2) reads the assignments of a saved plan.
    if (plan.kind === 'validated' && !(Array.isArray(plan.assignments) && plan.assignments.every(isPlainObject))) {
        return false;
    }
    const { specimens, capabilities, groups, requirements } = dataset;
    if (![specimens, capabilities, groups, requirements].every(Array.isArray)) {
        return false;
    }
    return specimens.every((specimen) => isPlainObject(specimen) && Array.isArray(specimen.capabilityIds)) &&
        capabilities.every(isPlainObject) &&
        groups.every((group) => isPlainObject(group) && Array.isArray(group.steps) && group.steps.every(isPlainObject)) &&
        requirements.every(isPlainObject);
}

// What the dashboard shows for each getDashboard status other than 'ok' and
// 'not-initialized'. `tone` picks the colour accent (the title always says
// what happened, so colour is never the only signal). `canRetry` adds a
// "Try again" button.
const STATE_MESSAGES = Object.freeze({
    forbidden: Object.freeze({
        tone: 'warning',
        title: 'You do not have access to SpecimenBudget in this project',
        paragraphs: Object.freeze([
            'Viewing this dashboard needs the Browse Projects permission for this project. ' +
            'Ask a project administrator for access.'
        ]),
        canRetry: false
    }),
    'invalid-context': Object.freeze({
        tone: 'warning',
        title: 'Open SpecimenBudget from a Jira project',
        paragraphs: Object.freeze([
            'This page did not receive a Jira project. Open SpecimenBudget from the sidebar of the project you want to work with.'
        ]),
        canRetry: false
    }),
    'permission-check-failed': Object.freeze({
        tone: 'error',
        title: 'Your Jira permissions could not be checked',
        paragraphs: Object.freeze([
            'SpecimenBudget asks Jira for your project permissions on every request, and this time Jira did not answer. ' +
            'Nothing is shown until that check succeeds.',
            'Try again in a moment.'
        ]),
        canRetry: true
    }),
    'malformed-state': Object.freeze({
        tone: 'error',
        title: 'The stored SpecimenBudget data cannot be read',
        paragraphs: Object.freeze([
            'The data stored for this project is not valid, so SpecimenBudget will not show or change it. No data was changed.',
            'Ask a Jira administrator to check the app logs, then try again.'
        ]),
        canRetry: true
    }),
    unreachable: Object.freeze({
        tone: 'error',
        title: 'SpecimenBudget could not be reached',
        paragraphs: Object.freeze([
            'The request did not reach the app. If Jira asked you to allow access, allow it first; otherwise check your connection.',
            'Then try again.'
        ]),
        canRetry: true
    }),
    error: Object.freeze({
        tone: 'error',
        title: 'Something went wrong',
        paragraphs: Object.freeze([
            'The dashboard could not be loaded. Try again, and contact your Jira administrator if the problem continues.'
        ]),
        canRetry: true
    })
});

/** The views the dashboard can show for a getDashboard response. */
export const DASHBOARD_VIEWS = Object.freeze(['ok', 'not-initialized', ...Object.keys(STATE_MESSAGES)]);

/**
 * Picks the view for a getDashboard response. Unknown statuses and 'ok'
 * responses with a surprising shape both show the generic error view.
 *
 * @param {object} response from callResolver('getDashboard')
 * @returns {string} one of DASHBOARD_VIEWS
 */
export function dashboardView(response) {
    if (!isPlainObject(response)) {
        return 'error';
    }
    if (response.status === 'ok') {
        return hasDashboardShape(response) ? 'ok' : 'error';
    }
    if (response.status === 'not-initialized') {
        return 'not-initialized';
    }
    return Object.prototype.hasOwnProperty.call(STATE_MESSAGES, response.status) ? response.status : 'error';
}

/**
 * The message for a view that is not 'ok' or 'not-initialized'.
 *
 * @param {string} view from dashboardView()
 * @returns {{ tone: string, title: string, paragraphs: string[], canRetry: boolean }}
 */
export function stateMessage(view) {
    return Object.prototype.hasOwnProperty.call(STATE_MESSAGES, view) ? STATE_MESSAGES[view] : STATE_MESSAGES.error;
}

/**
 * The message for a project without SpecimenBudget data. Only admins get the
 * "Load demo dataset" action; everyone else is told who can help. The
 * resolver enforces the same rule, so hiding the button is a convenience,
 * not the security check.
 *
 * @param {boolean} canAdminister from the resolver's permissions
 */
export function notInitializedMessage(canAdminister) {
    if (canAdminister === true) {
        return {
            tone: 'info',
            title: 'This project has no SpecimenBudget data yet',
            paragraphs: [
                'Load the demo dataset to try SpecimenBudget with sample specimens, test capabilities, test groups and requirements.',
                'Loading never overwrites data: if this project already has SpecimenBudget data, nothing is changed.'
            ],
            canLoadDemo: true
        };
    }
    return {
        tone: 'info',
        title: 'This project has no SpecimenBudget data yet',
        paragraphs: ['Ask a project administrator to open this page and load the demo dataset.'],
        canLoadDemo: false
    };
}

/** The text shown while the dashboard loads. */
export const LOADING_MESSAGE = 'Loading the SpecimenBudget dashboard\u2026';

/** The working label of the "Load demo dataset" button, also announced to screen readers. */
export const LOADING_DEMO_MESSAGE = 'Loading demo dataset\u2026';

/**
 * What screen readers hear when a getDashboard response has been shown: the
 * headline of the new view. Sighted users see the same words as the heading.
 *
 * @param {string} view      from dashboardView()
 * @param {object} dashboard the getDashboard response
 */
export function loadAnnouncement(view, dashboard) {
    if (view === 'ok') {
        return 'SpecimenBudget dashboard loaded.';
    }
    if (view === 'not-initialized') {
        return notInitializedMessage(isPlainObject(dashboard) && isProjectAdmin(dashboard.permissions)).title + '.';
    }
    return stateMessage(view).title + '.';
}

// ---------------------------------------------------------------------------
// Header
// ---------------------------------------------------------------------------

/**
 * True only when the resolver reported Administer Projects for this user.
 * It decides which buttons are shown; the resolver checks the permission
 * again on every call, so this is never the security check.
 *
 * @param {{ canAdminister?: boolean } | undefined} permissions from a getDashboard response
 */
export function isProjectAdmin(permissions) {
    return isPlainObject(permissions) && permissions.canAdminister === true;
}

/**
 * The access chip in the header: "Project admin" or "Viewer".
 *
 * @param {{ canAdminister?: boolean } | undefined} permissions from a getDashboard response
 */
export function accessLabel(permissions) {
    return isProjectAdmin(permissions) ? 'Project admin' : 'Viewer';
}

/**
 * "Data version 3", shown so that conflict and success messages can refer to
 * versions. Returns null when the version is missing.
 */
export function dataVersionLabel(version) {
    return isPositiveInteger(version) ? 'Data version ' + version : null;
}

// ---------------------------------------------------------------------------
// Capabilities
// ---------------------------------------------------------------------------

/**
 * Builds a lookup from capability ID to capability record.
 *
 * @param {object[]} capabilities dataset.capabilities
 * @returns {Map<string, object>}
 */
export function capabilityIndex(capabilities) {
    const index = new Map();
    (Array.isArray(capabilities) ? capabilities : []).forEach((capability) => {
        if (isPlainObject(capability) && typeof capability.capabilityId === 'string') {
            index.set(capability.capabilityId, capability);
        }
    });
    return index;
}

/**
 * The display name of a capability. The backend validates every reference,
 * so the fallback only guards against a surprising response: it still shows
 * the ID instead of hiding it.
 *
 * @param {Map<string, object>} index from capabilityIndex()
 * @param {string} capabilityId
 */
export function capabilityName(index, capabilityId) {
    const capability = index.get(capabilityId);
    if (capability && typeof capability.name === 'string' && capability.name.trim() !== '') {
        return capability.name;
    }
    return String(capabilityId) + ' (unknown capability)';
}

// ---------------------------------------------------------------------------
// Specimens
// ---------------------------------------------------------------------------

// Badge tones. Each tone has its own colours in styles.css, and every badge
// also carries text, so colour is never the only signal. 'none' means
// "plain text, no badge".
export const TONES = Object.freeze(['positive', 'neutral', 'info', 'warning', 'danger', 'none']);

/**
 * The three status labels of one specimen, straight from its stored flags.
 *
 * @param {object} specimen a dataset.specimens entry
 * @returns {{ availability: { label, tone }, quarantine: { label, tone }, reserve: { label, tone } }}
 */
export function specimenStatus(specimen) {
    const availability = specimen.isAvailable === true
        ? { label: 'Available', tone: 'positive' }
        : { label: 'Unavailable', tone: 'neutral' };

    const quarantine = specimen.isQuarantined === true
        ? { label: 'Quarantined', tone: 'danger' }
        : { label: 'Not quarantined', tone: 'none' };

    let reserve;
    if (specimen.isProtectedReserve !== true) {
        reserve = { label: 'Not a reserve', tone: 'none' };
    } else if (specimen.isReserveAuthorized === true) {
        reserve = { label: 'Protected reserve \u2013 authorized', tone: 'info' };
    } else {
        reserve = { label: 'Protected reserve \u2013 not authorized', tone: 'warning' };
    }

    return { availability, quarantine, reserve };
}

// ---------------------------------------------------------------------------
// Requirements and test groups
// ---------------------------------------------------------------------------

// The statuses defined in src/domain/model.js (REQUIREMENT_STATUSES).
const REQUIREMENT_STATUS_LABELS = Object.freeze({
    pending: Object.freeze({ label: 'Pending', tone: 'neutral' }),
    assigned: Object.freeze({ label: 'Assigned', tone: 'info' }),
    completed: Object.freeze({ label: 'Completed', tone: 'positive' }),
    blocked: Object.freeze({ label: 'Blocked', tone: 'warning' })
});

/**
 * The badge for a requirement status. An unknown status is shown as it is.
 *
 * @param {string} status a dataset.requirements entry's status
 */
export function requirementStatus(status) {
    if (Object.prototype.hasOwnProperty.call(REQUIREMENT_STATUS_LABELS, status)) {
        return REQUIREMENT_STATUS_LABELS[status];
    }
    return { label: String(status), tone: 'neutral' };
}

/**
 * The requirements that ask for one test group, in dataset order.
 *
 * @param {object[]} requirements dataset.requirements
 * @param {string} groupId
 */
export function requirementsForGroup(requirements, groupId) {
    return requirements.filter((requirement) => requirement.groupId === groupId);
}

/**
 * A group's steps in execution order (ascending `order`). Returns a new
 * array, so the stored data is never reordered in place.
 *
 * @param {object[]} steps a group's steps
 */
export function orderedSteps(steps) {
    return [...steps].sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
}

/**
 * What the dashboard shows for one step.
 *
 * @param {object} step a group step
 * @param {Map<string, object>} index from capabilityIndex()
 * @returns {{ stepId: string, order: number, capability: string, isDestructive: boolean, prerequisite: string|null }}
 */
export function stepDetails(step, index) {
    const hasPrerequisite = typeof step.prerequisiteStepId === 'string' && step.prerequisiteStepId !== '';
    return {
        stepId: String(step.stepId),
        order: step.order,
        capability: capabilityName(index, step.capabilityId),
        isDestructive: step.isDestructive === true,
        prerequisite: hasPrerequisite ? 'Prerequisite: ' + step.prerequisiteStepId : null
    };
}

// ---------------------------------------------------------------------------
// Summary cards
// ---------------------------------------------------------------------------

/**
 * The summary cards for an 'ok' getDashboard response, in display order.
 * Every value is a string, ready to be shown as text.
 *
 * @param {object} dashboard an 'ok' getDashboard response
 * @returns {{ key: string, label: string, value: string, detail: string|null }[]}
 */
export function summaryCards(dashboard) {
    const { specimens, groups, requirements } = dashboard.dataset;
    const plan = dashboard.allocationPlan;

    const reserves = specimens.filter((specimen) => specimen.isProtectedReserve === true);
    const authorizedReserves = countWhere(reserves, (specimen) => specimen.isReserveAuthorized === true);
    const total = specimens.length;
    const ofSpecimens = 'of ' + plural(total, 'specimen', 'specimens');
    const isSaved = isPlainObject(plan) && plan.kind === 'validated' && isPositiveInteger(plan.basedOnVersion);

    return [
        { key: 'specimens', label: 'Specimens', value: String(total), detail: null },
        {
            key: 'available',
            label: 'Available',
            value: String(countWhere(specimens, (specimen) => specimen.isAvailable === true)),
            detail: ofSpecimens
        },
        {
            key: 'quarantined',
            label: 'Quarantined',
            value: String(countWhere(specimens, (specimen) => specimen.isQuarantined === true)),
            detail: ofSpecimens
        },
        {
            key: 'reserves',
            label: 'Protected reserves',
            value: String(reserves.length),
            detail: authorizedReserves + ' authorized'
        },
        { key: 'groups', label: 'Test groups', value: String(groups.length), detail: null },
        {
            key: 'pending',
            label: 'Pending requirements',
            value: String(countWhere(requirements, (requirement) => requirement.status === 'pending')),
            detail: 'of ' + plural(requirements.length, 'requirement', 'requirements')
        },
        {
            key: 'allocation',
            label: 'Saved allocation',
            value: isSaved ? 'Saved' : 'None',
            detail: isSaved ? 'Based on version ' + plan.basedOnVersion : 'No allocation saved yet'
        }
    ];
}

// ---------------------------------------------------------------------------
// Action outcomes (banners)
// ---------------------------------------------------------------------------

// Banner text for the failure statuses every change can return. Statuses
// that prove the request was refused before any write say so. 'unreachable'
// and 'error' do not, because the change may or may not have been made.
const ACTION_FAILURE_MESSAGES = Object.freeze({
    forbidden: 'Only project administrators can make this change. Nothing was changed.',
    'permission-check-failed': 'Jira could not confirm your permissions, so nothing was changed. Try again in a moment.',
    'malformed-state': 'The stored data for this project is not valid, so nothing was changed. ' +
        'Ask a Jira administrator to check the app logs.',
    'invalid-context': 'SpecimenBudget did not receive a Jira project, so nothing was changed. Open this page from a Jira project.',
    'invalid-request': 'The app did not accept this request, so nothing was changed. Reload the page and try again.',
    unreachable: 'SpecimenBudget could not be reached. The dashboard was reloaded to show the current data.',
    error: 'Something went wrong. The dashboard was reloaded to show the current data.'
});

/**
 * The banner after "Load demo dataset". main.js always reloads the dashboard
 * after this request, whatever the outcome, so the page shows the stored data.
 *
 * @param {object} response from callResolver('initializeDemo')
 * @returns {{ tone: 'success'|'error', message: string }}
 */
export function initializeDemoOutcome(response) {
    const status = isPlainObject(response) ? response.status : undefined;
    if (status === 'initialized') {
        const version = isPositiveInteger(response.version) ? ' (data version ' + response.version + ')' : '';
        return { tone: 'success', message: 'Demo dataset loaded' + version + '.' };
    }
    if (status === 'already-initialized') {
        // Also a success: the project has data, and the existing data was kept.
        return { tone: 'success', message: 'This project already had SpecimenBudget data, so nothing was overwritten.' };
    }
    if (status === 'forbidden') {
        return { tone: 'error', message: 'Only project administrators can load the demo dataset. Nothing was changed.' };
    }
    return { tone: 'error', message: actionFailureMessage(status) };
}

/**
 * Banner text for a failed change. Task 2.2 reuses this for the allocation,
 * quarantine and reserve actions.
 *
 * @param {string} status the response status
 */
export function actionFailureMessage(status) {
    return Object.prototype.hasOwnProperty.call(ACTION_FAILURE_MESSAGES, status)
        ? ACTION_FAILURE_MESSAGES[status]
        : ACTION_FAILURE_MESSAGES.error;
}

// ===========================================================================
// ALLOCATION, QUARANTINE, RECOVERY AND RESERVE FLOWS (Task 2.2)
// ===========================================================================
//
// Everything below turns the answers of previewAllocation, saveAllocation,
// quarantineSpecimen, previewRecovery and authorizeReserve into words and
// table rows. The rule at the top of this file matters most here:
//   - Whether an allocation is feasible, and why not, comes from the
//     preview's status and diagnostics. This file only explains them.
//   - Which steps a replacement specimen must repeat comes from the recovery
//     preview's requiredStepIds, in the order given. This file only looks up
//     each step's details (capability, destructive flag, prerequisite) by ID.
//   - Nothing here decides to save, quarantine or authorize anything. main.js
//     sends those requests only after an explicit click by a project admin.
//
// VERSION DISCIPLINE
//   Every preview answer carries the data version it was computed from
//   (basedOnVersion). The dashboard only shows a preview whose version is the
//   version it has loaded, so the page never mixes two states of the project.
//   classifyPreview() and keepsPreviews() below implement that rule.

// ---------------------------------------------------------------------------
// Small helpers for this part
// ---------------------------------------------------------------------------

function isNonEmptyString(value) {
    return typeof value === 'string' && value !== '';
}

function isCount(value) {
    return Number.isSafeInteger(value) && value >= 0;
}

function hasOwn(object, key) {
    return Object.prototype.hasOwnProperty.call(object, key);
}

// A defensive read: anything that is not an array counts as an empty list.
function arrayOf(value) {
    return Array.isArray(value) ? value : [];
}

// The status string of a response, or undefined.
function statusOf(response) {
    return isPlainObject(response) ? response.status : undefined;
}

/**
 * Builds a lookup from an ID field to the record, for example specimens by
 * specimenId. Records without a string ID are left out.
 *
 * @param {object[]} records
 * @param {string}   idField
 * @returns {Map<string, object>}
 */
function indexById(records, idField) {
    const index = new Map();
    arrayOf(records).forEach((record) => {
        if (isPlainObject(record) && typeof record[idField] === 'string') {
            index.set(record[idField], record);
        }
    });
    return index;
}

/**
 * "SP-004 – Specimen 004 (Protected Reserve)": an ID followed by its name.
 * Only the ID is returned when the name is missing or repeats the ID.
 *
 * @param {string} id
 * @param {*}      name
 */
export function labelWithName(id, name) {
    const idText = String(id);
    if (typeof name !== 'string' || name.trim() === '' || name === idText) {
        return idText;
    }
    return idText + ' \u2013 ' + name;
}

function nameOf(record) {
    return record ? record.name : undefined;
}

/**
 * Joins items into an English list: "A", "A and B", "A, B and C".
 *
 * @param {string[]} items
 * @param {string}   [conjunction] 'and' (the default) or 'or'
 */
export function listText(items, conjunction = 'and') {
    if (items.length <= 1) {
        return items.join('');
    }
    return items.slice(0, -1).join(', ') + ' ' + conjunction + ' ' + items[items.length - 1];
}

// The distinct, non-empty `code` strings of a list of { code, message } errors.
function errorCodes(errors) {
    const codes = [];
    arrayOf(errors).forEach((error) => {
        if (isPlainObject(error) && isNonEmptyString(error.code) && !codes.includes(error.code)) {
            codes.push(error.code);
        }
    });
    return codes;
}

/**
 * True when an allocationPlan from getDashboard is a saved plan. The
 * repository validates a saved plan against the dataset on every read, so a
 * saved plan always fits the loaded data.
 *
 * @param {object} plan dashboard.allocationPlan
 */
export function isSavedPlan(plan) {
    return isPlainObject(plan) && plan.kind === 'validated' &&
        isPositiveInteger(plan.basedOnVersion) && Array.isArray(plan.assignments);
}

/**
 * "Based on data version 3", or null when the version is missing.
 *
 * @param {number} version
 */
export function basedOnLabel(version) {
    return isPositiveInteger(version) ? 'Based on data version ' + version : null;
}

// ---------------------------------------------------------------------------
// Version discipline
// ---------------------------------------------------------------------------

// The result statuses each preview can answer with. Anything else (forbidden,
// not-initialized, error, unreachable, ...) means there is no result to show.
const PREVIEW_RESULT_STATUSES = Object.freeze({
    previewAllocation: Object.freeze(['feasible', 'infeasible', 'validation-failed', 'invalid-input']),
    previewRecovery: Object.freeze(['already-feasible', 'approval-required', 'no-single-reserve-solution',
        'invalid-input', 'validation-failed'])
});

function isAssignment(value) {
    return isPlainObject(value) && isNonEmptyString(value.groupId) && isNonEmptyString(value.specimenId) &&
        isPositiveInteger(value.specimenRevision);
}

function isRecoveryOption(value) {
    return isPlainObject(value) && isNonEmptyString(value.specimenId) && isNonEmptyString(value.groupId) &&
        Array.isArray(value.requiredStepIds) && value.requiredStepIds.every(isNonEmptyString);
}

// Checks the parts of a preview result that the views read, so a surprising
// answer is reported as an error instead of breaking the page.
function hasPreviewShape(response) {
    if (!isPositiveInteger(response.basedOnVersion)) {
        return false;
    }
    const status = response.status;
    if (status === 'feasible') {
        const plan = response.plan;
        return isPlainObject(plan) && Array.isArray(plan.assignments) && plan.assignments.every(isAssignment) &&
            isCount(plan.reserveUsedCount) && isPlainObject(response.validation);
    }
    if (status === 'infeasible' || status === 'no-single-reserve-solution') {
        return isPlainObject(response.diagnostics);
    }
    if (status === 'approval-required') {
        return isPlainObject(response.diagnostics) && Array.isArray(response.options) &&
            response.options.length > 0 && response.options.every(isRecoveryOption);
    }
    if (status === 'validation-failed' || status === 'invalid-input') {
        return Array.isArray(response.errors);
    }
    // 'already-feasible' carries nothing else that is shown.
    return true;
}

/**
 * Sorts a previewAllocation or previewRecovery answer into one of three kinds:
 *   { kind: 'current' }
 *       a result for the data version the dashboard shows: display it.
 *   { kind: 'stale', previewVersion, loadedVersion }
 *       a result for another data version: discard it, reload the dashboard
 *       and say why (stalePreviewOutcome()).
 *   { kind: 'failure', status }
 *       no result: a refusal, an error, or an answer the views cannot read
 *       (reported as 'error'). See previewFailureOutcome().
 *
 * @param {'previewAllocation'|'previewRecovery'} action
 * @param {object} response      from callResolver()
 * @param {number} loadedVersion the version of the loaded getDashboard response
 */
export function classifyPreview(action, response, loadedVersion) {
    const status = statusOf(response);
    const results = hasOwn(PREVIEW_RESULT_STATUSES, action) ? PREVIEW_RESULT_STATUSES[action] : [];
    if (!results.includes(status)) {
        return { kind: 'failure', status: isNonEmptyString(status) ? status : 'error' };
    }
    if (!hasPreviewShape(response)) {
        return { kind: 'failure', status: 'error' };
    }
    if (response.basedOnVersion !== loadedVersion) {
        return { kind: 'stale', previewVersion: response.basedOnVersion, loadedVersion };
    }
    return { kind: 'current' };
}

/**
 * Whether the allocation and recovery previews survive a dashboard reload.
 * They do only when both the old and the new response are loaded dashboards
 * of the same data version. Any other reload clears them, so a preview can
 * never be shown next to data it was not computed from.
 *
 * @param {object|null} previous the getDashboard response before the reload
 * @param {object}      next     the getDashboard response after the reload
 */
export function keepsPreviews(previous, next) {
    return dashboardView(previous) === 'ok' && dashboardView(next) === 'ok' && previous.version === next.version;
}

// ---------------------------------------------------------------------------
// Saved allocation and allocation preview
// ---------------------------------------------------------------------------

// Shown when a group or specimen of an assignment is not in the loaded
// dataset. With matching versions this cannot happen; it only guards against
// a surprising response.
const NOT_IN_LOADED_DATA = 'Not in the loaded data';

/**
 * One table row per assignment, with the names from the loaded dataset.
 *
 * @param {object[]} assignments [{ groupId, specimenId, specimenRevision }]
 * @param {object}   dataset     the loaded dashboard dataset
 * @returns {{ groupId, groupName, specimenId, specimenName, revision, isProtectedReserve }[]}
 */
function assignmentRows(assignments, dataset) {
    const groups = indexById(dataset.groups, 'groupId');
    const specimens = indexById(dataset.specimens, 'specimenId');
    return assignments.map((assignment) => {
        const group = groups.get(assignment.groupId);
        const specimen = specimens.get(assignment.specimenId);
        return {
            groupId: String(assignment.groupId),
            groupName: group ? String(group.name) : NOT_IN_LOADED_DATA,
            specimenId: String(assignment.specimenId),
            specimenName: specimen ? String(specimen.name) : NOT_IN_LOADED_DATA,
            revision: String(assignment.specimenRevision),
            // A stored flag, shown as a badge. Counting reserves is the engine's job.
            isProtectedReserve: Boolean(specimen) && specimen.isProtectedReserve === true
        };
    });
}

function reserveUsedLabel(count) {
    return 'Protected reserves used: ' + (isCount(count) ? count : 'unknown');
}

/**
 * True when a preview proposes exactly the saved allocation: the same
 * specimen and revision for every group, and the same reserve count. This is
 * a comparison of two answers the server gave, not a feasibility check.
 *
 * @param {object} previewPlan the plan of a 'feasible' previewAllocation answer
 * @param {object} savedPlan   dashboard.allocationPlan
 */
export function plansMatch(previewPlan, savedPlan) {
    if (!isSavedPlan(savedPlan) || !isPlainObject(previewPlan) || !Array.isArray(previewPlan.assignments)) {
        return false;
    }
    if (previewPlan.reserveUsedCount !== savedPlan.reserveUsedCount ||
        previewPlan.assignments.length !== savedPlan.assignments.length) {
        return false;
    }
    // JSON keys keep "A" + "BC" and "AB" + "C" apart.
    const keys = (assignments) => assignments
        .map((assignment) => JSON.stringify([assignment.groupId, assignment.specimenId, assignment.specimenRevision]))
        .sort();
    const left = keys(previewPlan.assignments);
    const right = keys(savedPlan.assignments);
    return left.every((key, index) => key === right[index]);
}

/**
 * What the "Saved allocation" part of the allocation section shows.
 *
 * @param {object} dashboard an 'ok' getDashboard response
 * @returns {{ isSaved: true, basedOn: string, rows: object[], reserveUsed: string }
 *         | { isSaved: false, paragraphs: string[] }}
 */
export function savedPlanModel(dashboard) {
    const plan = dashboard.allocationPlan;
    if (!isSavedPlan(plan)) {
        return {
            isSaved: false,
            paragraphs: [
                'No allocation is saved for this project.',
                'To save one, preview an allocation and save it. Any change to a specimen, such as a quarantine or ' +
                'a reserve authorization, clears the saved allocation.'
            ]
        };
    }
    return {
        isSaved: true,
        basedOn: basedOnLabel(plan.basedOnVersion),
        rows: assignmentRows(plan.assignments, dashboard.dataset),
        reserveUsed: reserveUsedLabel(plan.reserveUsedCount)
    };
}

// Problem lists are capped, and long engine messages are shortened, so one
// broken record cannot flood the page.
const MAX_LISTED_PROBLEMS = 10;
const MAX_PROBLEM_TEXT_LENGTH = 300;

function shorten(text) {
    return text.length > MAX_PROBLEM_TEXT_LENGTH ? text.slice(0, MAX_PROBLEM_TEXT_LENGTH - 1) + '\u2026' : text;
}

function problemItem(error) {
    // The engine reports invalid input as plain strings; the validator
    // reports { code, message } objects.
    if (typeof error === 'string') {
        return { code: null, text: shorten(error) };
    }
    if (isPlainObject(error)) {
        return {
            code: isNonEmptyString(error.code) ? shorten(error.code) : null,
            text: typeof error.message === 'string' ? shorten(error.message) : ''
        };
    }
    return { code: null, text: 'A problem the dashboard cannot describe.' };
}

/**
 * The problems of a 'validation-failed' or 'invalid-input' answer, as shown:
 * the code (when there is one) and the message, at most ten of them.
 *
 * @param {Array<string|{ code: string, message: string }>} errors
 * @returns {{ items: { code: string|null, text: string }[], moreCount: number }}
 */
export function problemList(errors) {
    const items = arrayOf(errors);
    return {
        items: items.slice(0, MAX_LISTED_PROBLEMS).map(problemItem),
        moreCount: Math.max(0, items.length - MAX_LISTED_PROBLEMS)
    };
}

/**
 * The independent validator's verdict on a feasible preview, as a pass/fail
 * badge with the error codes. The Specimen Register only answers 'feasible'
 * when the validator passed, so 'failed' guards against a surprising answer.
 *
 * @param {{ valid: boolean, errors: object[] }} validation
 */
export function validatorResult(validation) {
    const passed = isPlainObject(validation) && validation.valid === true;
    if (passed) {
        return { passed: true, badge: { label: 'Passed', tone: 'positive' }, detail: 'no errors' };
    }
    const codes = errorCodes(isPlainObject(validation) ? validation.errors : []);
    return {
        passed: false,
        badge: { label: 'Failed', tone: 'danger' },
        detail: codes.length > 0 ? 'error codes: ' + codes.join(', ') : 'no result was reported'
    };
}

/**
 * The one-line reason of an infeasible preview, from the engine's diagnostics.
 *
 * @param {object} diagnostics from an infeasible previewAllocation answer
 * @param {object} dataset     the loaded dashboard dataset
 */
export function infeasibleReason(diagnostics, dataset) {
    const groupsById = indexById(dataset.groups, 'groupId');
    const groupLabel = (groupId) => labelWithName(groupId, nameOf(groupsById.get(groupId)));
    if (diagnostics.failureMode === 'no-eligible-specimen') {
        const groupIds = arrayOf(diagnostics.groupsWithNoEligibleSpecimen).filter(isNonEmptyString);
        return 'No complete allocation is possible: no specimen can currently run ' +
            listText(groupIds.map(groupLabel), 'or') + '.';
    }
    if (diagnostics.failureMode === 'global-conflict') {
        const groups = arrayOf(diagnostics.conflictingGroups).filter(isPlainObject);
        const specimenIds = arrayOf(diagnostics.conflictingSpecimenIds).filter(isNonEmptyString);
        return 'No complete allocation is possible: ' + plural(groups.length, 'test group', 'test groups') +
            ' can only use ' + plural(specimenIds.length, 'specimen', 'specimens') + ' between them.';
    }
    return 'No complete allocation is possible with the current specimens.';
}

/**
 * What the "Allocation preview" part of the allocation section shows, for a
 * previewAllocation answer that classifyPreview() called 'current'.
 *
 * @param {object} preview   the previewAllocation answer
 * @param {object} dashboard the loaded getDashboard response
 */
export function allocationPreviewModel(preview, dashboard) {
    const basedOn = basedOnLabel(preview.basedOnVersion);
    if (preview.status === 'feasible') {
        const validator = validatorResult(preview.validation);
        return {
            status: 'feasible',
            basedOn,
            headline: 'A complete allocation is possible.',
            rows: assignmentRows(preview.plan.assignments, dashboard.dataset),
            reserveUsed: reserveUsedLabel(preview.plan.reserveUsedCount),
            validator,
            matchesSavedPlan: plansMatch(preview.plan, dashboard.allocationPlan),
            // Saving is only offered for a plan the validator passed. The
            // server regenerates and re-validates the plan anyway.
            canSave: validator.passed
        };
    }
    if (preview.status === 'infeasible') {
        return { status: 'infeasible', basedOn, headline: infeasibleReason(preview.diagnostics, dashboard.dataset) };
    }
    if (preview.status === 'validation-failed') {
        return {
            status: 'validation-failed',
            basedOn,
            headline: 'The independent validator rejected the allocation the engine proposed, so it cannot be saved.',
            problems: problemList(preview.errors)
        };
    }
    return {
        status: 'invalid-input',
        basedOn,
        headline: 'The allocation engine cannot work with the stored data, so no allocation can be previewed or saved.',
        problems: problemList(preview.errors)
    };
}

/** What screen readers hear when an allocation preview has been shown. */
export function allocationAnnouncement(model) {
    if (model.status === 'feasible') {
        return 'Allocation preview ready: a complete allocation is possible' +
            (model.matchesSavedPlan ? ', and it matches the saved allocation.' : '.');
    }
    return model.headline;
}

// ---------------------------------------------------------------------------
// Recovery preview
// ---------------------------------------------------------------------------

/**
 * One failed eligibility condition in plain language. The codes are the
 * engine's (src/domain/assignmentEngine.js, findIneligibilityReasons).
 *
 * @param {{ code: string }} condition  a failedConditions entry
 * @param {Map<string, object>} capabilities from capabilityIndex(), for capability names
 */
export function conditionText(condition, capabilities) {
    const code = isPlainObject(condition) ? condition.code : undefined;
    if (code === 'unavailable') {
        return 'Not available';
    }
    if (code === 'quarantined') {
        return 'Quarantined';
    }
    if (code === 'revisionMismatch') {
        const { actualRevision, expectedRevision } = condition;
        return Number.isSafeInteger(actualRevision) && Number.isSafeInteger(expectedRevision)
            ? 'Revision ' + actualRevision + ', but the group needs revision ' + expectedRevision
            : 'Wrong revision for this group';
    }
    if (code === 'missingCapabilities') {
        const names = arrayOf(condition.missingCapabilityIds).map((capabilityId) => capabilityName(capabilities, capabilityId));
        if (names.length === 0) {
            return 'Missing capabilities';
        }
        return (names.length === 1 ? 'Missing capability: ' : 'Missing capabilities: ') + names.join(', ');
    }
    if (code === 'unauthorizedProtectedReserve') {
        return 'Protected reserve that has not been authorized';
    }
    // A code this dashboard does not know yet is still shown, never hidden.
    return isNonEmptyString(code) ? 'Another condition failed (' + code + ')' : 'A condition the dashboard cannot describe failed';
}

/**
 * Explains an engine failure for the recovery section:
 *   - 'no-eligible-specimen': the groups nobody can run, and for each of them
 *     every specimen with its failed conditions;
 *   - 'global-conflict': the competing groups, what each of them could use,
 *     and the specimens they share.
 *
 * @param {object} diagnostics from previewRecovery (or an infeasible previewAllocation)
 * @param {object} dataset     the loaded dashboard dataset, for names
 * @returns {{ mode: string, headline: string, groups: object[], conflict: object|null }}
 */
export function failureExplanation(diagnostics, dataset) {
    const groupsById = indexById(dataset.groups, 'groupId');
    const specimensById = indexById(dataset.specimens, 'specimenId');
    const capabilities = capabilityIndex(dataset.capabilities);
    const groupLabel = (groupId) => labelWithName(groupId, nameOf(groupsById.get(groupId)));
    const specimenLabel = (specimenId) => labelWithName(specimenId, nameOf(specimensById.get(specimenId)));

    if (diagnostics.failureMode === 'no-eligible-specimen') {
        const groupIds = arrayOf(diagnostics.groupsWithNoEligibleSpecimen).filter(isNonEmptyString);
        const reasons = arrayOf(diagnostics.ineligibilityReasons).filter(isPlainObject);
        return {
            mode: 'no-eligible-specimen',
            headline: 'No specimen can currently run ' + listText(groupIds.map(groupLabel), 'or') + '.',
            groups: groupIds.map((groupId) => ({
                groupId,
                label: groupLabel(groupId),
                specimens: reasons
                    .filter((reason) => reason.groupId === groupId)
                    .map((reason) => ({
                        specimenId: String(reason.specimenId),
                        label: specimenLabel(reason.specimenId),
                        conditions: arrayOf(reason.failedConditions).map((condition) => conditionText(condition, capabilities))
                    }))
            })),
            conflict: null
        };
    }

    if (diagnostics.failureMode === 'global-conflict') {
        const groups = arrayOf(diagnostics.conflictingGroups).filter(isPlainObject);
        const specimenIds = arrayOf(diagnostics.conflictingSpecimenIds).filter(isNonEmptyString);
        return {
            mode: 'global-conflict',
            headline: plural(groups.length, 'test group', 'test groups') + ' can only use ' +
                plural(specimenIds.length, 'specimen', 'specimens') + ' between them, so they cannot all be served at once.',
            groups: [],
            conflict: {
                groups: groups.map((group) => {
                    const usable = arrayOf(group.eligibleSpecimenIds).filter(isNonEmptyString);
                    return {
                        label: groupLabel(group.groupId),
                        canUse: usable.length > 0 ? 'Can use ' + listText(usable, 'or') : 'Can use no specimen'
                    };
                }),
                shared: 'Specimens they compete for: ' + (specimenIds.length > 0 ? specimenIds.map(specimenLabel).join(', ') : 'none reported')
            }
        };
    }

    return {
        mode: 'unknown',
        headline: 'No complete allocation is possible with the current specimens.',
        groups: [],
        conflict: null
    };
}

/**
 * The sentence every recovery option and the authorization dialog repeat.
 *
 * @param {string} specimenId the reserve's real ID
 */
export function evidenceSentence(specimenId) {
    return 'Evidence from other specimens is not transferred: ' + specimenId + ' must run these steps from scratch.';
}

// Shown in every recovery result.
const NOTHING_AUTOMATIC_NOTE = 'Nothing is authorized automatically: each reserve needs a project administrator\u2019s ' +
    'explicit confirmation. Authorizing a reserve saves no allocation; preview and save one afterwards.';
const VIEWER_RECOVERY_NOTE = 'Only a project administrator can authorize a reserve.';

/**
 * One recovery option as shown: the reserve, the group it would serve and
 * the steps it must run. The steps are requiredStepIds in the given order;
 * each one's details are looked up in the option's group by stepId.
 *
 * @param {{ specimenId, groupId, requiredStepIds }} option from previewRecovery
 * @param {object} dataset the loaded dashboard dataset
 */
function recoveryOption(option, dataset) {
    const group = indexById(dataset.groups, 'groupId').get(option.groupId);
    const specimen = indexById(dataset.specimens, 'specimenId').get(option.specimenId);
    const capabilities = capabilityIndex(dataset.capabilities);
    const steps = option.requiredStepIds.map((stepId) => {
        const step = group ? group.steps.find((candidate) => candidate.stepId === stepId) : undefined;
        if (step) {
            return stepDetails(step, capabilities);
        }
        // Still listed, so a step is never silently dropped from the list.
        return { stepId, order: null, capability: 'Step details are not in the loaded data', isDestructive: false, prerequisite: null };
    });
    return {
        specimenId: option.specimenId,
        specimenLabel: labelWithName(option.specimenId, nameOf(specimen)),
        groupId: option.groupId,
        groupLabel: labelWithName(option.groupId, nameOf(group)),
        steps,
        evidenceNote: evidenceSentence(option.specimenId),
        authorizeLabel: 'Authorize ' + option.specimenId + '\u2026'
    };
}

/**
 * What the recovery section shows, for a previewRecovery answer that
 * classifyPreview() called 'current'.
 *
 * @param {object} recovery  the previewRecovery answer
 * @param {object} dashboard the loaded getDashboard response
 */
export function recoveryModel(recovery, dashboard) {
    const status = recovery.status;
    const note = isProjectAdmin(dashboard.permissions)
        ? NOTHING_AUTOMATIC_NOTE
        : NOTHING_AUTOMATIC_NOTE + ' ' + VIEWER_RECOVERY_NOTE;
    const model = { status, basedOn: basedOnLabel(recovery.basedOnVersion), note, explanation: null, options: [], problems: null };

    if (status === 'already-feasible') {
        model.paragraphs = [
            'A complete allocation is already possible without releasing a protected reserve.',
            'Preview the allocation and save it.'
        ];
    } else if (status === 'approval-required') {
        model.options = recovery.options.map((option) => recoveryOption(option, dashboard.dataset));
        model.paragraphs = [model.options.length === 1
            ? 'Releasing this protected reserve would make a complete allocation possible again.'
            : 'Releasing any one of these protected reserves would make a complete allocation possible again.'];
        model.explanation = failureExplanation(recovery.diagnostics, dashboard.dataset);
    } else if (status === 'no-single-reserve-solution') {
        model.paragraphs = [
            'No single protected reserve restores a complete allocation. Releasing one reserve is not enough, ' +
            'or no reserve is available to release.'
        ];
        model.explanation = failureExplanation(recovery.diagnostics, dashboard.dataset);
    } else {
        // 'invalid-input' or 'validation-failed'
        model.paragraphs = ['Recovery options could not be worked out, because the stored data cannot be allocated.'];
        model.problems = problemList(recovery.errors);
    }
    return model;
}

/** What screen readers hear when a recovery result has been shown. */
export function recoveryAnnouncement(model) {
    if (model.status === 'approval-required') {
        return 'Recovery options ready: ' + plural(model.options.length, 'protected reserve', 'protected reserves') +
            ' would restore a complete allocation.';
    }
    if (model.status === 'no-single-reserve-solution') {
        return 'Recovery options ready: no single protected reserve restores a complete allocation.';
    }
    if (model.status === 'already-feasible') {
        return 'Recovery options ready: no reserve is needed.';
    }
    return 'Recovery options could not be worked out.';
}

// ---------------------------------------------------------------------------
// Confirmation dialogs
// ---------------------------------------------------------------------------

/**
 * The text of the quarantine confirmation.
 *
 * @param {object} specimen  the dataset.specimens entry
 * @param {object} dashboard the loaded getDashboard response
 */
export function quarantineDialogModel(specimen, dashboard) {
    const id = String(specimen.specimenId);
    const plan = dashboard.allocationPlan;
    return {
        title: 'Quarantine ' + labelWithName(id, specimen.name) + '?',
        paragraphs: [
            id + ' will be marked as quarantined and unavailable, so it can no longer be allocated to a test group. ' +
            'The dashboard has no action that lifts a quarantine.',
            isSavedPlan(plan)
                ? 'The saved allocation (based on data version ' + plan.basedOnVersion + ') will be cleared. ' +
                  'Afterwards, preview and save a new allocation.'
                : 'This project has no saved allocation now. Afterwards, preview and save a new allocation.',
            'No test evidence moves from ' + id + ' to another specimen. A specimen that replaces it must run its steps from scratch.'
        ],
        confirmLabel: 'Quarantine ' + id,
        workingLabel: 'Quarantining ' + id + '\u2026'
    };
}

/**
 * The text of the reserve authorization confirmation.
 *
 * @param {object} option    an entry of recoveryModel().options
 * @param {object} dashboard the loaded getDashboard response
 */
export function authorizeDialogModel(option, dashboard) {
    const plan = dashboard.allocationPlan;
    return {
        title: 'Authorize protected reserve ' + option.specimenLabel + '?',
        paragraphs: [
            'Authorizing makes ' + option.specimenId + ' usable in allocations. The recovery preview uses it for ' +
            option.groupLabel + '.',
            'Authorizing saves no allocation. Afterwards, preview and save a new allocation.' +
            (isSavedPlan(plan) ? ' The saved allocation (based on data version ' + plan.basedOnVersion + ') will be cleared.' : ''),
            option.specimenId + ' must run these steps of ' + option.groupId + ', in this order:'
        ],
        steps: option.steps,
        closing: option.evidenceNote,
        confirmLabel: 'Authorize ' + option.specimenId,
        workingLabel: 'Authorizing ' + option.specimenId + '\u2026'
    };
}

// ---------------------------------------------------------------------------
// Busy labels
// ---------------------------------------------------------------------------

// The working label of each preview and save button, also announced to
// screen readers while the button is disabled. The dialogs have their own.
const WORKING_LABELS = Object.freeze({
    previewAllocation: 'Previewing allocation\u2026',
    previewRecovery: 'Checking recovery options\u2026',
    saveAllocation: 'Saving allocation\u2026'
});

/**
 * @param {string} actionKey the resolver function the button starts
 */
export function workingLabel(actionKey) {
    return hasOwn(WORKING_LABELS, actionKey) ? WORKING_LABELS[actionKey] : 'Working\u2026';
}

// ---------------------------------------------------------------------------
// Preview outcomes (banners)
// ---------------------------------------------------------------------------

/**
 * The banner when a preview answered for another data version than the one
 * the dashboard had loaded. main.js discards the preview and reloads.
 *
 * @param {'previewAllocation'|'previewRecovery'} action
 * @param {number} previewVersion the preview's basedOnVersion
 * @param {number} loadedVersion  the version the dashboard had loaded
 */
export function stalePreviewOutcome(action, previewVersion, loadedVersion) {
    const recovery = action === 'previewRecovery';
    return {
        tone: 'warning',
        message: 'This project changed after you loaded it (you saw version ' + loadedVersion + '; ' +
            (recovery ? 'the recovery check' : 'the allocation preview') + ' used version ' + previewVersion + '). ' +
            'The result was discarded and the latest data has been loaded. ' +
            (recovery ? 'Check the recovery options again.' : 'Preview the allocation again.')
    };
}

// Why a preview has no result. `reload` is true when the dashboard itself
// may have changed (access, data or project), so main.js reloads it.
const PREVIEW_FAILURES = Object.freeze({
    forbidden: Object.freeze({
        tone: 'error',
        reload: true,
        text: 'You no longer have access to SpecimenBudget in this project; your Jira permissions may have changed.'
    }),
    'not-initialized': Object.freeze({ tone: 'warning', reload: true, text: 'This project no longer has SpecimenBudget data.' }),
    'malformed-state': Object.freeze({ tone: 'error', reload: true, text: 'The stored data for this project is not valid.' }),
    'invalid-context': Object.freeze({ tone: 'error', reload: true, text: 'SpecimenBudget did not receive a Jira project.' }),
    'permission-check-failed': Object.freeze({
        tone: 'error',
        reload: false,
        text: 'Jira could not confirm your permissions. Try again in a moment.'
    }),
    'invalid-request': Object.freeze({
        tone: 'error',
        reload: false,
        text: 'The app did not accept this request. Reload the page and try again.'
    }),
    unreachable: Object.freeze({
        tone: 'error',
        reload: false,
        text: 'SpecimenBudget could not be reached. Check your connection and try again.'
    }),
    error: Object.freeze({
        tone: 'error',
        reload: false,
        text: 'Something went wrong. Try again, and contact your Jira administrator if the problem continues.'
    })
});

/**
 * The banner when a preview has no result. Previews never change data, so
 * none of these messages needs to say whether something was changed.
 *
 * @param {'previewAllocation'|'previewRecovery'} action
 * @param {string} status from classifyPreview()
 * @returns {{ tone: string, message: string, reload: boolean }}
 */
export function previewFailureOutcome(action, status) {
    const failure = hasOwn(PREVIEW_FAILURES, status) ? PREVIEW_FAILURES[status] : PREVIEW_FAILURES.error;
    const subject = action === 'previewRecovery' ? 'The recovery options' : 'The allocation preview';
    return {
        tone: failure.tone,
        message: subject + ' could not be shown. ' + failure.text + (failure.reload ? ' The dashboard was reloaded.' : ''),
        reload: failure.reload
    };
}

// ---------------------------------------------------------------------------
// Change outcomes (banners)
// ---------------------------------------------------------------------------
//
// main.js reloads the dashboard after every change request, whatever the
// answer, so the page always shows what is stored. These functions only pick
// the banner that explains the answer.

/**
 * The conflict banner: someone else changed the project first.
 * currentVersion is missing when the conflict came from the storage write.
 *
 * @param {{ expectedVersion?: number, currentVersion?: number }} response
 */
export function conflictMessage(response) {
    const details = [];
    if (isPositiveInteger(response.expectedVersion)) {
        details.push('you saw version ' + response.expectedVersion);
    }
    if (isPositiveInteger(response.currentVersion)) {
        details.push('it is now ' + response.currentVersion);
    }
    return 'This project changed after you loaded it' + (details.length > 0 ? ' (' + details.join('; ') + ')' : '') +
        '. Nothing was changed. The latest data has been loaded; review it and try again.';
}

// The rejection codes of the Specimen Recovery service, the dashboard
// service and the Specimen Register (invalidProposal).
const REJECTION_MESSAGES = Object.freeze({
    confirmationRequired: 'The change was not confirmed, so nothing was changed.',
    invalidCommand: 'The request was incomplete, so nothing was changed. Reload the page and try again.',
    unknownSpecimen: 'That specimen is not in this project, so nothing was changed.',
    notReserve: 'That specimen is not a protected reserve, so it cannot be authorized. Nothing was changed.',
    reserveUnavailable: 'That reserve is unavailable or quarantined, so it cannot be authorized. Nothing was changed.',
    invalidProposal: 'The allocation request was not accepted, so nothing was saved.'
});

/**
 * The banner text for a 'rejected' answer: one message per known code, and
 * a safe fallback that still names an unknown code.
 *
 * @param {string}   action the resolver function that was called
 * @param {object[]} errors the rejection's { code, message } errors
 */
export function rejectedMessage(action, errors) {
    const codes = errorCodes(errors);
    const known = codes.find((code) => hasOwn(REJECTION_MESSAGES, code));
    if (known) {
        return REJECTION_MESSAGES[known];
    }
    if (action === 'saveAllocation' && codes.length > 0) {
        // saveAllocation re-validates the plan on the server; these are the
        // independent validator's codes.
        return 'The independent validator rejected the allocation (' + codes.join(', ') + '), so nothing was saved. ' +
            'Preview the allocation again.';
    }
    return 'SpecimenBudget refused the change' + (codes.length > 0 ? ' (' + codes.join(', ') + ')' : '') +
        ', so nothing was changed.';
}

const MUTATION_FORBIDDEN_MESSAGE = 'Your Jira permissions may have changed: only project administrators can make this ' +
    'change. Nothing was changed, and the dashboard was reloaded.';
const MUTATION_UNKNOWN_OUTCOME_MESSAGE = 'The outcome is unknown: SpecimenBudget did not confirm whether the change was ' +
    'made. The dashboard was reloaded to show the stored data; check it before you try again.';
// Refusals that the resolver answers before any write.
const REFUSED_BEFORE_WRITE = Object.freeze(['permission-check-failed', 'malformed-state', 'invalid-context', 'invalid-request']);

// The answers every change can give besides its own successes.
function changeFailureOutcome(action, response) {
    const status = statusOf(response);
    if (status === 'conflict') {
        return { tone: 'warning', message: conflictMessage(response) };
    }
    if (status === 'rejected') {
        return { tone: 'error', message: rejectedMessage(action, response.errors) };
    }
    if (status === 'forbidden') {
        return { tone: 'error', message: MUTATION_FORBIDDEN_MESSAGE };
    }
    if (status === 'not-initialized') {
        return { tone: 'error', message: 'This project has no SpecimenBudget data, so nothing was changed.' };
    }
    if (REFUSED_BEFORE_WRITE.includes(status)) {
        return { tone: 'error', message: actionFailureMessage(status) };
    }
    // 'unreachable', 'error' and anything unexpected: the change may or may
    // not have been made.
    return { tone: 'error', message: MUTATION_UNKNOWN_OUTCOME_MESSAGE };
}

function newVersionText(version) {
    return isPositiveInteger(version) ? ' The project data is now version ' + version + '.' : '';
}

/**
 * The banner after "Save allocation".
 *
 * @param {object} response from callResolver('saveAllocation')
 */
export function saveAllocationOutcome(response) {
    const status = statusOf(response);
    if (status === 'saved') {
        return { tone: 'success', message: 'Allocation saved.' + newVersionText(response.version) };
    }
    // The server regenerated the preview before saving and it was no longer
    // feasible. With an unchanged version this cannot happen; it is handled
    // so that the answer is still explained.
    if (status === 'infeasible') {
        return { tone: 'error', message: 'Nothing was saved: the current data has no complete allocation. Preview the allocation again.' };
    }
    if (status === 'validation-failed') {
        const codes = errorCodes(response.errors);
        return {
            tone: 'error',
            message: 'Nothing was saved: the independent validator rejected the allocation' +
                (codes.length > 0 ? ' (' + codes.join(', ') + ')' : '') + '. Preview the allocation again.'
        };
    }
    if (status === 'invalid-input') {
        return { tone: 'error', message: 'Nothing was saved: the allocation engine cannot work with the stored data.' };
    }
    return changeFailureOutcome('saveAllocation', response);
}

/**
 * The banner after a confirmed quarantine.
 *
 * @param {object} response   from callResolver('quarantineSpecimen')
 * @param {string} specimenId the specimen that was to be quarantined
 */
export function quarantineOutcome(response, specimenId) {
    const status = statusOf(response);
    if (status === 'quarantined') {
        return {
            tone: 'success',
            message: specimenId + ' is now quarantined and unavailable.' + newVersionText(response.version) +
                ' Any saved allocation was cleared: preview and save a new allocation.'
        };
    }
    if (status === 'already-quarantined') {
        return { tone: 'info', message: specimenId + ' was already quarantined, so nothing was changed. The latest data has been loaded.' };
    }
    return changeFailureOutcome('quarantineSpecimen', response);
}

// "B1 (Visual inspection), P5 (Destructive testing, destructive)"
function stepSummary(steps) {
    return steps.map((step) => step.stepId + ' (' + step.capability + (step.isDestructive ? ', destructive' : '') + ')').join(', ');
}

/**
 * The banner after a confirmed reserve authorization. On success it repeats
 * the steps of the option that was authorized, because the reserve must run
 * them from scratch, and asks for a new allocation: nothing is saved for the
 * user.
 *
 * @param {object} response from callResolver('authorizeReserve')
 * @param {object} option   the recoveryModel() option that was authorized
 */
export function authorizeOutcome(response, option) {
    const status = statusOf(response);
    if (status === 'authorized') {
        const steps = arrayOf(option.steps);
        return {
            tone: 'success',
            message: option.specimenId + ' is now authorized.' + newVersionText(response.version) +
                (steps.length > 0
                    ? ' For ' + option.groupLabel + ', ' + option.specimenId + ' must run these steps from scratch, in order: ' +
                      stepSummary(steps) + '.'
                    : '') +
                ' No allocation was saved: preview and save a new allocation.'
        };
    }
    if (status === 'already-authorized') {
        return {
            tone: 'info',
            message: option.specimenId + ' was already authorized, so nothing was changed. The latest data has been loaded.'
        };
    }
    return changeFailureOutcome('authorizeReserve', response);
}
