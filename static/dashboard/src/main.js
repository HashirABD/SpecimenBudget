// Entry point of the SpecimenBudget dashboard (Forge Custom UI, frontend).
//
// WHERE THIS RUNS
//   Jira shows the dashboard inside an iframe on the project page. Forge
//   serves index.html from static/dashboard/build, and index.html loads this
//   file as build/main.js: esbuild (scripts/build-dashboard.js) bundles it
//   together with everything it imports, @forge/bridge included, into one
//   classic script. No code is loaded from anywhere else.
//
// HOW IT WORKS
//   1. start() finds the page regions declared in index.html: the header, the
//      aria-live region (a screen-reader-only status line plus the banner
//      area), the main region and a dialog host.
//   2. It asks the resolver for the dashboard with callResolver('getDashboard').
//      The resolver takes the project from the trusted Forge context and
//      checks the user's Jira permissions on every call. The browser never
//      sends a project, and its own view of the user's access only decides
//      which buttons to show.
//   3. Every change to `state` is followed by render(), which rebuilds the
//      header and the main region from `state`. Rebuilding everything keeps
//      the page consistent: every button is created from the same `busy` flag.
//
// THE BUSY FLAG
//   Only one resolver request runs at a time. runExclusive() sets state.busy
//   while a request runs; every view receives `busy` and renders its buttons
//   disabled, and runExclusive() ignores any second request. So a button can
//   never send its request twice.
//
// THE ALLOCATION, QUARANTINE, RECOVERY AND RESERVE FLOWS
//   - "Preview allocation" and "Check recovery options" are read-only and
//     open to everyone with Browse Projects. An infeasible allocation preview
//     asks for the recovery options straight away; that call only simulates.
//   - "Save allocation" (project admins) sends only the preview's data
//     version. The server works the plan out again and re-validates it.
//   - "Quarantine…" in a register row and "Authorize <id>…" on a recovery
//     option (project admins) open a confirmation <dialog> in
//     regions.dialogs. Only its confirm button sends the request, once, with
//     confirmed: true.
//   - After every change request the dashboard is reloaded, whatever the
//     answer, and a banner explains the answer. Nothing is ever saved,
//     quarantined or authorized automatically: after an authorization the
//     dashboard asks the user to preview and save a new allocation.
//
// VERSION DISCIPLINE
//   Every preview answer names the data version it was computed from
//   (basedOnVersion). A preview is only shown while that is the loaded
//   version; otherwise it is discarded, the dashboard is reloaded and a
//   banner says why. Any reload that changes the version clears both
//   previews. Each change request sends the version its decision was made on:
//     quarantine     the loaded dashboard's version;
//     save           the allocation preview's basedOnVersion;
//     authorization  the recovery preview's basedOnVersion.
//   If the project changed in between, the server answers 'conflict' and
//   changes nothing.

import { callResolver } from './api.js';
import {
    LOADING_DEMO_MESSAGE,
    accessLabel,
    allocationAnnouncement,
    allocationPreviewModel,
    authorizeDialogModel,
    authorizeOutcome,
    classifyPreview,
    dashboardView,
    dataVersionLabel,
    initializeDemoOutcome,
    isProjectAdmin,
    keepsPreviews,
    loadAnnouncement,
    notInitializedMessage,
    previewFailureOutcome,
    quarantineDialogModel,
    quarantineOutcome,
    recoveryAnnouncement,
    recoveryModel,
    saveAllocationOutcome,
    savedPlanModel,
    stalePreviewOutcome,
    stateMessage,
    summaryCards,
    workingLabel
} from './presentation.mjs';
import { renderAllocation } from './views/allocation.js';
import { createBannerArea } from './views/banners.js';
import { openConfirmDialog } from './views/dialogs.js';
import { renderGroups } from './views/groups.js';
import { renderHeader } from './views/header.js';
import { renderRecovery } from './views/recovery.js';
import { renderQuarantineAction } from './views/specimenActions.js';
import { renderSpecimenRegister } from './views/specimens.js';
import { renderLoading, renderNotInitialized, renderStatePanel } from './views/states.js';
import { renderSummary } from './views/summary.js';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const state = {
    // The latest getDashboard response, or null while the dashboard is
    // loading for the first time or after "Try again".
    dashboard: null,
    // True while any resolver request runs. Every button is disabled meanwhile.
    busy: false,
    // The function key of the running request (for example 'initializeDemo'),
    // so the button that started it can say what is happening.
    busyAction: null,
    // The latest previewAllocation answer, or null. Only kept while its
    // basedOnVersion is the loaded version (see VERSION DISCIPLINE above).
    allocationPreview: null,
    // The latest previewRecovery answer, or null, under the same rule.
    recoveryPreview: null
};

// The page regions from index.html, filled in by start().
const regions = {
    header: null,
    // The screen-reader-only status line inside the aria-live region.
    status: null,
    // The banner controller from createBannerArea(); its element is also
    // inside the aria-live region.
    banners: null,
    main: null,
    dialogs: null
};

// The data-focus-key of the element that had keyboard focus before a
// re-render, kept until focus has been put back (see restoreFocus()).
let pendingFocusKey = null;

// The open confirmation dialog ({ close }), or null. Only one at a time.
let activeDialog = null;

// Where the banner on screen came from: 'preview' when a preview had no
// result, 'change' for everything else. Starting a new preview clears only a
// 'preview' banner, so the steps listed after a reserve authorization stay
// on screen while the user previews the next allocation.
let bannerSource = null;

// ---------------------------------------------------------------------------
// Focus management
// ---------------------------------------------------------------------------
//
// render() replaces the elements in the main region, and a removed element
// takes keyboard focus with it. Buttons that should keep focus across
// re-renders carry a data-focus-key attribute. After each render:
//   - if an enabled element with the same key exists, it gets focus back;
//   - if it exists but is disabled because a request is running, the key is
//     kept and the next render tries again;
//   - if it no longer exists (the view changed, for example from "no data" to
//     the loaded dashboard), focus moves to the first heading of the new view,
//     so keyboard and screen reader users land on the new content.
// Focus is only moved when it was lost; if the user has already moved on to
// another element, nothing happens.

function rememberFocus() {
    const active = document.activeElement;
    if (active && active.dataset && active.dataset.focusKey) {
        pendingFocusKey = active.dataset.focusKey;
    }
}

function findByFocusKey(key) {
    // Compares dataset values instead of building a CSS selector, so a key can
    // never change the meaning of a query.
    return Array.from(regions.main.querySelectorAll('[data-focus-key]'))
        .find((element) => element.dataset.focusKey === key) || null;
}

function focusFirstHeading() {
    const heading = regions.main.querySelector('h2[tabindex="-1"]');
    if (heading) {
        heading.focus();
    }
}

function restoreFocus() {
    if (pendingFocusKey === null) {
        return;
    }
    const active = document.activeElement;
    const focusWasLost = !active || active === document.body || !active.isConnected;
    if (!focusWasLost) {
        pendingFocusKey = null;
        return;
    }
    const target = findByFocusKey(pendingFocusKey);
    if (target && !target.disabled) {
        pendingFocusKey = null;
        target.focus();
        return;
    }
    if (state.busy) {
        return;
    }
    pendingFocusKey = null;
    focusFirstHeading();
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

// The header only shows the project and the access level when the resolver
// has confirmed them, which is the case for 'ok' and 'not-initialized'.
function headerModel(view, dashboard) {
    if (view !== 'ok' && view !== 'not-initialized') {
        return { projectKey: null, access: null };
    }
    const project = dashboard.project;
    return {
        projectKey: project && typeof project.key === 'string' ? project.key : null,
        access: {
            label: accessLabel(dashboard.permissions),
            isAdmin: isProjectAdmin(dashboard.permissions)
        }
    };
}

/**
 * The sections of a loaded dashboard, top to bottom: summary, allocation,
 * recovery (only once there is a recovery preview), specimen register and
 * test groups. Project admins also get the quarantine buttons in the register.
 */
function dashboardSections(dashboard) {
    const { specimens, capabilities, groups, requirements } = dashboard.dataset;
    const isAdmin = isProjectAdmin(dashboard.permissions);

    const sections = [
        renderSummary({ cards: summaryCards(dashboard), versionLabel: dataVersionLabel(dashboard.version) }),
        renderAllocation({
            saved: savedPlanModel(dashboard),
            preview: state.allocationPreview === null ? null : allocationPreviewModel(state.allocationPreview, dashboard),
            hasRecovery: state.recoveryPreview !== null,
            isAdmin,
            busy: state.busy,
            busyAction: state.busyAction,
            onPreview: previewAllocation,
            onCheckRecovery: checkRecoveryOptions,
            onSave: saveAllocation
        })
    ];
    if (state.recoveryPreview !== null) {
        sections.push(renderRecovery({
            model: recoveryModel(state.recoveryPreview, dashboard),
            isAdmin,
            busy: state.busy,
            onAuthorize: openAuthorizeDialog
        }));
    }
    sections.push(
        renderSpecimenRegister({
            specimens,
            capabilities,
            // Viewers get no Actions column at all.
            renderRowActions: isAdmin
                ? (specimen) => renderQuarantineAction({ specimen, busy: state.busy, onQuarantine: openQuarantineDialog })
                : undefined
        }),
        renderGroups({ groups, requirements, capabilities })
    );
    return sections;
}

function mainContent(view, dashboard) {
    if (view === 'loading') {
        return [renderLoading()];
    }
    if (view === 'ok') {
        return dashboardSections(dashboard);
    }
    if (view === 'not-initialized') {
        return [renderNotInitialized({
            message: notInitializedMessage(isProjectAdmin(dashboard.permissions)),
            busy: state.busy,
            loadingDemo: state.busyAction === 'initializeDemo',
            onLoadDemo: loadDemoDataset
        })];
    }
    return [renderStatePanel({ message: stateMessage(view), busy: state.busy, onRetry: reloadFromScratch })];
}

/** Rebuilds the header and the main region from `state`. */
function render() {
    rememberFocus();

    const dashboard = state.dashboard;
    const view = dashboard === null ? 'loading' : dashboardView(dashboard);

    renderHeader(regions.header, headerModel(view, dashboard));
    // aria-busy tells assistive technology that the region is being updated.
    regions.main.setAttribute('aria-busy', state.busy || view === 'loading' ? 'true' : 'false');
    regions.main.replaceChildren(...mainContent(view, dashboard));

    restoreFocus();
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

/**
 * Runs one request at a time. While `task` runs, state.busy is true and every
 * button is disabled; a call made meanwhile is ignored.
 *
 * @param {string}   actionKey the resolver function the task is about
 * @param {Function} task      async () => void; it updates `state` itself
 */
async function runExclusive(actionKey, task) {
    if (state.busy) {
        return;
    }
    state.busy = true;
    state.busyAction = actionKey;
    render();
    try {
        await task();
    } catch (error) {
        // callResolver() never throws, so this only happens when the
        // dashboard's own code fails. Say so, rather than leaving a stuck page.
        // An open dialog is closed first: while it is open, the page's
        // aria-live region is hidden from screen readers.
        console.error('SpecimenBudget: the dashboard failed while handling ' + actionKey + '.', error);
        closeActiveDialog();
        showBanner({
            tone: 'error',
            message: 'The dashboard hit an unexpected problem. Reload the page and try again.'
        }, 'change');
    } finally {
        state.busy = false;
        state.busyAction = null;
        render();
    }
}

// The first load, and "Try again": shows the loading view, not stale content.
// Screen readers then hear the headline of whatever view the response shows.
function reloadFromScratch() {
    return runExclusive('getDashboard', async () => {
        state.dashboard = null;
        state.allocationPreview = null;
        state.recoveryPreview = null;
        render();
        state.dashboard = await callResolver('getDashboard');
        announce(loadAnnouncement(dashboardView(state.dashboard), state.dashboard));
    });
}

/**
 * Loads the dashboard again and applies the version rule: the previews
 * survive only when the reload shows the same data version as before.
 * Called inside runExclusive(); its final render() shows the result.
 */
async function reloadDashboard() {
    const previous = state.dashboard;
    const next = await callResolver('getDashboard');
    if (!keepsPreviews(previous, next)) {
        state.allocationPreview = null;
        state.recoveryPreview = null;
    }
    state.dashboard = next;
}

// "Load demo dataset" (admins only; the resolver checks Administer Projects
// again). The dashboard is reloaded whatever the outcome, so the page always
// shows what is stored, and then the outcome banner is shown.
function loadDemoDataset() {
    return runExclusive('initializeDemo', async () => {
        clearBanner();
        // The button is disabled while the request runs, so it loses keyboard
        // focus; this tells screen reader users that something is happening.
        announce(LOADING_DEMO_MESSAGE);
        const outcome = initializeDemoOutcome(await callResolver('initializeDemo'));
        await reloadDashboard();
        announce('');
        showBanner(outcome, 'change');
    });
}

// ---------------------------------------------------------------------------
// Previews (read-only, everyone with Browse Projects)
// ---------------------------------------------------------------------------

/**
 * Applies the version rule to a preview answer. Returns true when the answer
 * may be shown. Otherwise it shows a banner that says why, discards the
 * previews when the project changed, reloads the dashboard when its content
 * may have changed, and returns false.
 *
 * @param {'previewAllocation'|'previewRecovery'} action
 * @param {object} response      the preview answer
 * @param {number} loadedVersion the dashboard version when the preview was requested
 */
async function acceptPreview(action, response, loadedVersion) {
    const check = classifyPreview(action, response, loadedVersion);
    if (check.kind === 'current') {
        return true;
    }
    if (check.kind === 'stale') {
        // Computed from another version than the one on screen: never show it.
        state.allocationPreview = null;
        state.recoveryPreview = null;
        await reloadDashboard();
        announce('');
        showBanner(stalePreviewOutcome(action, check.previewVersion, check.loadedVersion), 'preview');
        return false;
    }
    const outcome = previewFailureOutcome(action, check.status);
    if (outcome.reload) {
        await reloadDashboard();
    }
    announce('');
    showBanner(outcome, 'preview');
    return false;
}

// "Preview allocation". An infeasible answer is shown at once, and the
// recovery options are requested straight after it in the same busy period.
// Both calls are read-only: nothing is saved or authorized.
function previewAllocation() {
    return runExclusive('previewAllocation', async () => {
        clearPreviewBanner();
        announce(workingLabel('previewAllocation'));
        const loadedVersion = state.dashboard.version;

        const preview = await callResolver('previewAllocation');
        if (!(await acceptPreview('previewAllocation', preview, loadedVersion))) {
            return;
        }
        state.allocationPreview = preview;
        const announcement = allocationAnnouncement(allocationPreviewModel(preview, state.dashboard));
        if (preview.status !== 'infeasible') {
            announce(announcement);
            return;
        }

        state.busyAction = 'previewRecovery';
        render();
        announce(workingLabel('previewRecovery'));
        const recovery = await callResolver('previewRecovery');
        if (await acceptPreview('previewRecovery', recovery, loadedVersion)) {
            state.recoveryPreview = recovery;
            announce(announcement + ' ' + recoveryAnnouncement(recoveryModel(recovery, state.dashboard)));
        }
    });
}

// "Check recovery options": the same read-only previewRecovery call.
function checkRecoveryOptions() {
    return runExclusive('previewRecovery', async () => {
        clearPreviewBanner();
        announce(workingLabel('previewRecovery'));
        const loadedVersion = state.dashboard.version;

        const recovery = await callResolver('previewRecovery');
        if (await acceptPreview('previewRecovery', recovery, loadedVersion)) {
            state.recoveryPreview = recovery;
            announce(recoveryAnnouncement(recoveryModel(recovery, state.dashboard)));
        }
    });
}

// ---------------------------------------------------------------------------
// Changes (project admins; the resolver checks Administer Projects again)
// ---------------------------------------------------------------------------
//
// Each change sends one request, then reloads the dashboard whatever the
// answer, so the page always shows what is stored, and then shows the banner
// that explains the answer.

// "Save allocation". It has no dialog: the button itself is the explicit
// action. Only the preview's version is sent, never a plan: the server
// regenerates the plan, refuses it if the project changed ('conflict'), and
// re-validates it before storing it.
function saveAllocation() {
    const preview = state.allocationPreview;
    if (preview === null || preview.status !== 'feasible') {
        return undefined;
    }
    return runExclusive('saveAllocation', async () => {
        clearBanner();
        announce(workingLabel('saveAllocation'));
        const response = await callResolver('saveAllocation', { basedOnVersion: preview.basedOnVersion });
        await reloadDashboard();
        announce('');
        showBanner(saveAllocationOutcome(response), 'change');
    });
}

// "Quarantine…" in a register row: opens the confirmation dialog. The
// request is based on the loaded dashboard's version.
function openQuarantineDialog(specimen, trigger) {
    if (state.busy || activeDialog !== null || dashboardView(state.dashboard) !== 'ok') {
        return;
    }
    const specimenId = String(specimen.specimenId);
    const basedOnVersion = state.dashboard.version;
    openConfirmation({
        model: quarantineDialogModel(specimen, state.dashboard),
        trigger,
        focusKey: 'quarantine:' + specimenId,
        onConfirm: () => runExclusive('quarantineSpecimen', async () => {
            clearBanner();
            const response = await callResolver('quarantineSpecimen', { specimenId, basedOnVersion, confirmed: true });
            await reloadDashboard();
            closeActiveDialog();
            showBanner(quarantineOutcome(response, specimenId), 'change');
        })
    });
}

// "Authorize <id>…" on a recovery option: opens the confirmation dialog. The
// request is based on the recovery preview's version. After it, the
// dashboard is only reloaded: the user previews and saves the next
// allocation themselves.
function openAuthorizeDialog(option, trigger) {
    if (state.busy || activeDialog !== null || state.recoveryPreview === null) {
        return;
    }
    const basedOnVersion = state.recoveryPreview.basedOnVersion;
    openConfirmation({
        model: authorizeDialogModel(option, state.dashboard),
        trigger,
        focusKey: 'authorize:' + option.specimenId,
        onConfirm: () => runExclusive('authorizeReserve', async () => {
            clearBanner();
            const response = await callResolver('authorizeReserve', {
                specimenId: option.specimenId,
                basedOnVersion,
                confirmed: true
            });
            await reloadDashboard();
            closeActiveDialog();
            showBanner(authorizeOutcome(response, option), 'change');
        })
    });
}

// ---------------------------------------------------------------------------
// Dialogs
// ---------------------------------------------------------------------------

/**
 * Opens a confirmation dialog in regions.dialogs, which render() never
 * rebuilds. When the dialog closes, keyboard focus goes back to the button
 * that opened it (see returnFocus()).
 *
 * @param {object}   options
 * @param {object}   options.model     the dialog text
 * @param {Element}  options.trigger   the button that opened the dialog
 * @param {string}   options.focusKey  that button's data-focus-key
 * @param {Function} options.onConfirm () => Promise; sends the request
 */
function openConfirmation({ model, trigger, focusKey, onConfirm }) {
    activeDialog = openConfirmDialog(regions.dialogs, {
        model,
        onConfirm,
        onClosed: () => {
            activeDialog = null;
            returnFocus(trigger, focusKey);
        }
    });
}

function closeActiveDialog() {
    if (activeDialog !== null) {
        activeDialog.close();
    }
}

// After Cancel or Escape, the trigger button is still on the page and gets
// focus directly. After a confirmed request, render() has replaced it, so its
// focus key is handed to restoreFocus(): the new button with the same key gets
// focus once it is enabled again, and if it is gone (for example the
// "Quarantine…" button of a specimen that is now quarantined) focus moves to
// the first heading.
function returnFocus(trigger, focusKey) {
    if (trigger && trigger.isConnected && !trigger.disabled) {
        trigger.focus();
        return;
    }
    pendingFocusKey = focusKey;
    restoreFocus();
}

// ---------------------------------------------------------------------------
// Banners
// ---------------------------------------------------------------------------

/**
 * @param {{ tone: string, message: string }} banner
 * @param {'preview'|'change'} source see bannerSource
 */
function showBanner(banner, source) {
    regions.banners.show(banner);
    bannerSource = source;
}

function clearBanner() {
    regions.banners.clear();
    bannerSource = null;
}

function clearPreviewBanner() {
    if (bannerSource === 'preview') {
        clearBanner();
    }
}

// ---------------------------------------------------------------------------
// Screen reader status
// ---------------------------------------------------------------------------

// The pending update of the status line, if any.
let statusTimer = null;

/**
 * Puts a short message in the screen-reader-only status line (#sb-status,
 * inside the aria-live region). The line is emptied first and filled a moment
 * later, so screen readers announce a message even when it repeats the
 * previous one. An empty text just clears the line.
 *
 * @param {string} text
 */
function announce(text) {
    window.clearTimeout(statusTimer);
    regions.status.textContent = '';
    if (text) {
        statusTimer = window.setTimeout(() => {
            regions.status.textContent = text;
        }, 50);
    }
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

function start() {
    regions.header = document.getElementById('sb-header');
    regions.status = document.getElementById('sb-status');
    regions.main = document.getElementById('sb-main');
    regions.dialogs = document.getElementById('sb-dialogs');
    regions.banners = createBannerArea(document.getElementById('sb-banners'), {
        // The dismissed banner took focus with it; move it to the content.
        onDismissed: focusFirstHeading
    });
    reloadFromScratch();
}

// index.html loads this script with `defer`, so the page has been parsed by
// the time it runs. The readyState check keeps it working without `defer` too.
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
} else {
    start();
}
