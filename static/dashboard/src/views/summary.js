// The summary cards at the top of a loaded dashboard (frontend).
//
// The cards are a description list (<dl>): each card pairs a term such as
// "Quarantined" with its value, which is how screen readers announce them.
// The numbers come from summaryCards() in presentation.mjs.

import { el } from '../dom.js';
import { section } from './common.js';

/**
 * @param {object} options
 * @param {{ key, label, value, detail }[]} options.cards from summaryCards()
 * @param {string|null} options.versionLabel from dataVersionLabel(), shown next to the heading
 */
export function renderSummary({ cards, versionLabel }) {
    return section(
        {
            id: 'sb-summary',
            title: 'Summary',
            panel: false,
            focusTarget: true,
            aside: versionLabel ? el('p', { class: 'sb-version' }, versionLabel) : null
        },
        el('dl', { class: 'sb-cards' },
            cards.map((card) => el('div', { class: 'sb-card', 'data-card': card.key },
                el('dt', { class: 'sb-card-label' }, card.label),
                el('dd', { class: 'sb-card-value' }, card.value),
                card.detail ? el('dd', { class: 'sb-card-detail' }, card.detail) : null
            ))
        )
    );
}
