// Building blocks shared by the dashboard views (frontend).
//
// Each view in this folder is a function that receives plain data and
// callbacks and returns DOM nodes built with el() from ../dom.js. Views never
// call the resolver and never keep state: main.js owns the state, decides
// which views to show, and passes callbacks such as onRetry to them.

import { el } from '../dom.js';
import { plural } from '../presentation.mjs';

// The badge tones that have colours in styles.css (.sb-badge-<tone>).
const BADGE_TONES = new Set(['positive', 'neutral', 'info', 'warning', 'danger']);

// The button styles in styles.css (.sb-button-<variant>).
const BUTTON_VARIANTS = new Set(['primary', 'secondary', 'quiet', 'danger', 'danger-outline']);

/**
 * A status badge. Every badge carries its meaning as text, so colour is never
 * the only signal. The tone 'none' renders plain text without a badge.
 *
 * @param {{ label: string, tone: string }} status for example from specimenStatus()
 */
export function badge({ label, tone }) {
    if (tone === 'none') {
        return el('span', { class: 'sb-plain-status' }, label);
    }
    return el('span', { class: ['sb-badge', 'sb-badge-' + (BADGE_TONES.has(tone) ? tone : 'neutral')] }, label);
}

/**
 * A decorative spinner. It is hidden from screen readers, so it must always
 * sit next to text that says what is happening. With reduced motion turned
 * on, styles.css stops the animation.
 */
export function spinner() {
    return el('span', { class: 'sb-spinner', 'aria-hidden': 'true' });
}

/**
 * A dashboard section: a <section> landmark labelled by its <h2>.
 *
 * @param {object}  options
 * @param {string}  options.id          used for the section and its heading IDs; always a code
 *                                      constant, never data
 * @param {string}  options.title       the visible heading
 * @param {string}  [options.intro]     one line of explanation under the heading
 * @param {Node}    [options.aside]     shown at the end of the heading row, for example the data version
 * @param {boolean} [options.panel]     true draws the section on a white panel (the default)
 * @param {boolean} [options.focusTarget] true lets main.js move keyboard focus to this heading
 *                                      after the view changes (tabindex -1 keeps it out of the Tab order)
 * @param {...*}    content             the section's children
 */
export function section(options, ...content) {
    const headingId = options.id + '-title';
    return el('section',
        {
            id: options.id,
            class: ['sb-section', options.panel === false ? '' : 'sb-panel'],
            'aria-labelledby': headingId
        },
        el('div', { class: 'sb-section-head' },
            el('h2', {
                id: headingId,
                class: 'sb-section-title',
                tabindex: options.focusTarget ? '-1' : null
            }, options.title),
            options.aside || null
        ),
        options.intro ? el('p', { class: 'sb-section-intro' }, options.intro) : null,
        content
    );
}

/**
 * A button that starts something, for example a resolver request.
 *
 * Every action button is built from the same `busy` flag: while any request
 * runs, all of them are disabled, so no request can be sent twice. The
 * button whose own request runs shows a spinner and its working label.
 *
 * @param {object}   options
 * @param {*}        options.label          the visible label; a string or an array of el() children
 * @param {string}   [options.workingLabel] shown next to a spinner while `working` is true
 * @param {boolean}  [options.working]      true while this button's own request runs
 * @param {boolean}  options.busy           true while any request runs; disables the button
 * @param {string}   options.focusKey       data-focus-key, so keyboard focus survives re-renders
 * @param {string}   [options.variant]      'primary' (default), 'secondary', 'quiet', 'danger' or 'danger-outline'
 * @param {Function} options.onClick        receives the click event
 */
export function actionButton({ label, workingLabel, working, busy, focusKey, variant = 'primary', onClick }) {
    return el('button', {
        type: 'button',
        class: ['sb-button', 'sb-button-' + (BUTTON_VARIANTS.has(variant) ? variant : 'primary')],
        disabled: busy === true,
        'data-focus-key': focusKey,
        on: { click: onClick }
    }, working === true ? [spinner(), workingLabel] : label);
}

/**
 * One data cell of a table that turns into cards on narrow screens (see the
 * specimen register in specimens.js). The label is the visible column name
 * in the card layout; screen readers announce the real column header.
 *
 * @param {string} label   the column name
 * @param {*}      content el() children
 */
export function tableCell(label, content) {
    return el('td', { role: 'cell' },
        el('span', { class: 'sb-cell-label', 'aria-hidden': 'true' }, label),
        el('span', { class: 'sb-cell-value' }, content)
    );
}

/**
 * Steps as a numbered list in the order given, with the capability each step
 * needs, a "Destructive" badge and the prerequisite. Used for the steps a
 * replacement specimen must repeat, which come from the recovery preview.
 *
 * @param {{ stepId, capability, isDestructive, prerequisite }[]} steps from stepDetails()
 */
export function stepList(steps) {
    return el('ol', { class: 'sb-steps' },
        steps.map((step) => el('li', { class: 'sb-step' },
            el('span', { class: 'sb-step-body' },
                el('span', { class: 'sb-step-id' }, step.stepId),
                el('span', { class: 'sb-step-capability' }, step.capability),
                step.isDestructive ? badge({ label: 'Destructive', tone: 'danger' }) : null,
                step.prerequisite ? el('span', { class: 'sb-step-prerequisite' }, step.prerequisite) : null
            )
        ))
    );
}

/**
 * The problems of a 'validation-failed' or 'invalid-input' answer: each code
 * (when there is one) followed by its message.
 *
 * @param {{ items: { code: string|null, text: string }[], moreCount: number }} problems from problemList()
 */
export function problemsList(problems) {
    return [
        el('ul', { class: 'sb-problems' },
            problems.items.map((item) => el('li', {},
                item.code ? [el('code', { class: 'sb-code' }, item.code), ' '] : null,
                item.text
            ))
        ),
        problems.moreCount > 0
            ? el('p', { class: 'sb-note' }, 'And ' + plural(problems.moreCount, 'more problem', 'more problems') + '.')
            : null
    ];
}
