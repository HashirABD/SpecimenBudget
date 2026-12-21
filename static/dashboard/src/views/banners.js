// The banner area: short messages about the outcome of an action (frontend).
//
// WHY IT IS SEPARATE FROM THE OTHER VIEWS
//   The banner container (#sb-banners in index.html) sits inside the page's
//   aria-live region (#sb-live): screen readers announce whatever is put
//   inside it. A live region must already exist when its content changes, so
//   the container stays in the page for its whole life and this module only
//   swaps its children. main.js re-renders the main region on every state
//   change but never touches this container, so a banner is announced once,
//   not on every re-render.
//
// HOW IT IS USED
//   const banners = createBannerArea(document.getElementById('sb-banners'));
//   banners.show({ tone: 'success', message: 'Demo dataset loaded.' });
//   banners.clear();
//   One banner is shown at a time: a new banner replaces the previous one.
//   Task 2.2 uses the same area for its conflict and success banners.

import { el, clear, visuallyHidden } from '../dom.js';

// The visible word in front of each message. It states the tone in text, so
// colour is never the only signal.
const TONE_LABELS = Object.freeze({
    success: 'Success',
    info: 'Note',
    warning: 'Warning',
    error: 'Error'
});

/**
 * @param {HTMLElement} container the persistent aria-live element
 * @param {object}      [options]
 * @param {Function}    [options.onDismissed] called after the user dismisses a banner,
 *                      so main.js can move keyboard focus somewhere sensible
 */
export function createBannerArea(container, options = {}) {
    function clearBanner() {
        clear(container);
    }

    function dismiss() {
        clearBanner();
        if (typeof options.onDismissed === 'function') {
            options.onDismissed();
        }
    }

    /**
     * @param {{ tone: 'success'|'info'|'warning'|'error', message: string }} banner
     */
    function show(banner) {
        const tone = Object.prototype.hasOwnProperty.call(TONE_LABELS, banner.tone) ? banner.tone : 'info';
        container.replaceChildren(
            el('div', { class: ['sb-banner', 'sb-banner-' + tone] },
                el('p', { class: 'sb-banner-message' },
                    el('strong', { class: 'sb-banner-label' }, TONE_LABELS[tone] + ':'),
                    ' ',
                    banner.message
                ),
                el('button',
                    { type: 'button', class: ['sb-button', 'sb-button-quiet'], on: { click: dismiss } },
                    'Dismiss',
                    visuallyHidden(' message')
                )
            )
        );
    }

    return Object.freeze({ show, clear: clearBanner });
}
