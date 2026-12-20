// SpecimenBudget Destruction Check workflow validator (feasibility prototype).
//
// Jira runs `validate` before a transition is allowed. The validator reads the
// work item being transitioned, finds the requirements that block it, and only
// allows the transition when every blocking requirement is complete and carries
// the same specimen label as the work item.
//
// The validator fails closed. If evidence is missing, or any Jira API call fails,
// the transition is blocked.

// @forge/api provides the Forge REST client (`api`) and the URL-safe template tag (`route`).
const forgeApi = require('@forge/api');
const api = forgeApi.default;
const route = forgeApi.route;

// Jira issue link type whose inward side marks the requirement as blocking this work item.
// In Jira, a "Blocks" link shows as "is blocked by" on the blocked issue. That side appears
// as `inwardIssue` in the issue's `issuelinks` field.
const BLOCKING_LINK_TYPE_NAME = 'Blocks';

// Prefix that identifies a specimen label, for example "specimen-SP-001".
// Assumption: the specimen ID is stored as a label that uses this prefix.
const SPECIMEN_LABEL_PREFIX = 'specimen-';

// Jira status category key for a finished status. A requirement is complete when its status is in this category.
const DONE_STATUS_CATEGORY_KEY = 'done';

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

// Reads one Jira issue through the REST API as the user who is performing the transition.
// Throws if the response is not successful, so the caller can fail closed.
async function fetchIssue(issueKey, fieldsQuery) {
    // route`` encodes the interpolated key so it is safe inside the URL path.
    const response = await api
        .asUser()
        .requestJira(route`/rest/api/3/issue/${issueKey}?fields=${fieldsQuery}`);

    if (!response.ok) {
        throw new Error('Jira API returned status ' + response.status + ' for issue ' + issueKey);
    }
    return response.json();
}

// Forge calls this function for the workflow validator.
// `event` has the shape documented for jira:workflowValidator: { issue: { id, key }, ... }.
async function validate(event) {
    try {
        const issueKey = event && event.issue && event.issue.key;
        if (!issueKey) {
            // Fail closed: the validator cannot check a work item without its key.
            return { result: false, errorMessage: 'Transition blocked: the work item key is missing.' };
        }

        // Step 1: read the work item being transitioned to get its labels and links.
        const currentIssue = await fetchIssue(issueKey, 'labels,issuelinks');
        const specimenLabel = findSpecimenLabel(currentIssue.fields.labels);
        const requirementKeys = findBlockingRequirementKeys(currentIssue.fields.issuelinks);

        // Step 2: read each blocking requirement to get its status and specimen label.
        const requirements = await Promise.all(
            requirementKeys.map(async (requirementKey) => {
                const issue = await fetchIssue(requirementKey, 'labels,status');
                return {
                    key: requirementKey,
                    labels: issue.fields.labels,
                    statusCategoryKey: issue.fields.status.statusCategory.key
                };
            })
        );

        // Step 3: apply the rules and return the decision to Jira.
        const decision = evaluateRequirements(specimenLabel, requirements);
        return { result: decision.allowed, errorMessage: decision.errorMessage };
    } catch (error) {
        // Fail closed: any API or parsing error blocks the transition.
        // Log only the error message, not the issue data.
        console.error('SpecimenBudget Destruction Check failed:', error && error.message);
        return {
            result: false,
            errorMessage: 'Transition blocked: the destruction check could not read the linked requirements.'
        };
    }
}

module.exports = {
    validate,
    evaluateRequirements,
    findSpecimenLabel,
    findBlockingRequirementKeys
};
