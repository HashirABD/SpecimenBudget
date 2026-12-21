// Whole-page states: loading, no data yet, and the refusal and error states (frontend).
//
// The words come from presentation.mjs, so they can be tested without a
// browser. These functions only lay them out and wire up the buttons.

import { el } from '../dom.js';
import { LOADING_DEMO_MESSAGE, LOADING_MESSAGE } from '../presentation.mjs';
import { section, spinner } from './common.js';

/** Shown until the first getDashboard response arrives, and while "Try again" runs. */
export function renderLoading() {
    return el('section', { id: 'sb-loading', class: ['sb-panel', 'sb-loading'], 'aria-label': 'Loading' },
        spinner(),
        el('p', {}, LOADING_MESSAGE)
    );
}

/**
 * A refusal or error state: forbidden, invalid-context, permission-check-failed,
 * malformed-state, unreachable or error.
 *
 * @param {object}   options
 * @param {{ tone, title, paragraphs, canRetry }} options.message from stateMessage()
 * @param {boolean}  options.busy    true while any request runs; disables the button
 * @param {Function} options.onRetry reloads the dashboard
 */
export function renderStatePanel({ message, busy, onRetry }) {
    return section(
        { id: 'sb-state', title: message.title, focusTarget: true },
        el('div', { class: ['sb-state', 'sb-state-' + message.tone] },
            message.paragraphs.map((text) => el('p', { class: 'sb-state-text' }, text)),
            message.canRetry
                ? el('div', { class: 'sb-actions' },
                    el('button', {
                        type: 'button',
                        class: ['sb-button', 'sb-button-primary'],
                        disabled: busy,
                        'data-focus-key': 'retry',
                        on: { click: onRetry }
                    }, 'Try again'))
                : null
        )
    );
}

/**
 * The project has no SpecimenBudget data yet.
 *
 * @param {object}   options
 * @param {{ title, paragraphs, canLoadDemo }} options.message from notInitializedMessage()
 * @param {boolean}  options.busy        true while any request runs; disables the button
 * @param {boolean}  options.loadingDemo true while the "Load demo dataset" request runs
 * @param {Function} options.onLoadDemo  starts the request (admins only; the resolver checks again)
 */
export function renderNotInitialized({ message, busy, loadingDemo, onLoadDemo }) {
    const button = message.canLoadDemo
        ? el('div', { class: 'sb-actions' },
            el('button', {
                type: 'button',
                class: ['sb-button', 'sb-button-primary'],
                disabled: busy,
                'data-focus-key': 'load-demo',
                on: { click: onLoadDemo }
            }, loadingDemo ? [spinner(), LOADING_DEMO_MESSAGE] : 'Load demo dataset'))
        : null;

    return section(
        { id: 'sb-not-initialized', title: message.title, focusTarget: true },
        el('div', { class: ['sb-state', 'sb-state-info'] },
            message.paragraphs.map((text) => el('p', { class: 'sb-state-text' }, text)),
            button
        )
    );
}
