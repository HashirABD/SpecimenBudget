// The navy header bar: app name, project key and the user's access (frontend).
//
// The project key and the access level come from the resolver's getDashboard
// response, which reads them from the trusted Forge context and from a fresh
// Jira permission check. The browser never works them out for itself. The
// key is for display only; the resolver identifies the project by its ID.

import { el, visuallyHidden } from '../dom.js';

/**
 * Replaces the content of the header element.
 *
 * @param {HTMLElement} container #sb-header from index.html
 * @param {object}      model
 * @param {string|null} model.projectKey shown when known
 * @param {{ label: string, isAdmin: boolean }|null} model.access shown when known
 */
export function renderHeader(container, { projectKey, access }) {
    const meta = [];
    if (typeof projectKey === 'string' && projectKey !== '') {
        meta.push(el('p', { class: 'sb-header-project' },
            el('span', { class: 'sb-header-label' }, 'Project'),
            ' ',
            el('span', { class: 'sb-header-key' }, projectKey)
        ));
    }
    if (access) {
        meta.push(el('p', { class: ['sb-chip', access.isAdmin ? 'sb-chip-admin' : 'sb-chip-viewer'] },
            visuallyHidden('Your access: '),
            access.label
        ));
    }

    container.replaceChildren(
        el('div', { class: 'sb-header-inner' },
            el('div', { class: 'sb-brand' },
                el('h1', { class: 'sb-title' }, 'SpecimenBudget'),
                el('p', { class: 'sb-tagline' }, 'Specimen allocation dashboard')
            ),
            meta.length > 0 ? el('div', { class: 'sb-header-meta' }, meta) : null
        )
    );
}
