// Safe element builder for the SpecimenBudget dashboard (frontend).
//
// WHY THIS FILE EXISTS
//   Almost everything the dashboard shows comes from Jira or from app storage:
//   project keys, specimen names, step IDs. Any of those strings could contain
//   characters such as < or &. If such a string were ever parsed as HTML, the
//   browser could run it as markup or script (a cross-site scripting bug).
//   So every element on the page is built with el() below, which follows
//   three rules:
//     1. Text is only ever added as a text node (document.createTextNode).
//        The browser never parses a text node, so "<b>" is shown as the three
//        characters <, b and >, and nothing else happens.
//     2. Attributes are only set when their name is on the allowlist below.
//        Event handler attributes (onclick and friends), style attributes and
//        URL attributes (href, src) are refused: the Forge Content Security
//        Policy blocks inline code and inline styles anyway, and the dashboard
//        loads no external resources.
//     3. Event listeners are functions passed to addEventListener, never
//        strings of code.
//   No code in the dashboard uses an HTML-parsing API. Keep it that way: build
//   new markup with el() and add text as plain strings.
//
// USAGE
//   el('button', { class: ['sb-button', 'sb-button-primary'], type: 'button',
//                  disabled: busy, 'data-focus-key': 'load-demo',
//                  on: { click: onLoadDemo } },
//      'Load demo dataset')
//   - The first argument is the tag name. Tag names always come from this
//     code, never from data.
//   - `class` takes a string or an array; empty entries are skipped.
//   - `on` maps event names to listener functions.
//   - Boolean attributes (disabled, hidden) are set when true and left out
//     when false.
//   - Every other argument is a child: a string or number becomes a text
//     node, a DOM node is appended as it is, an array is flattened, and
//     null, undefined, true and false are skipped (handy for `cond && child`).

// Attribute names el() may set, besides any aria-* or data-* attribute.
// Task 2.2 may add names here (for example for <dialog> forms), but never
// style, on* handlers or URL attributes.
const ALLOWED_ATTRIBUTES = new Set([
    'id',
    'role',
    'type',
    'scope',
    'colspan',
    'rowspan',
    'headers',
    'tabindex',
    'value',
    'for',
    'lang'
]);

// Attributes that are present or absent rather than holding a value.
const BOOLEAN_ATTRIBUTES = new Set(['disabled', 'hidden']);

// aria-* and data-* names: lowercase letters, digits and dashes only.
const PREFIXED_ATTRIBUTE_PATTERN = /^(aria|data)-[a-z][a-z0-9-]*$/;

function isAllowedAttribute(name) {
    return ALLOWED_ATTRIBUTES.has(name) || BOOLEAN_ATTRIBUTES.has(name) || PREFIXED_ATTRIBUTE_PATTERN.test(name);
}

function classNames(value) {
    const names = Array.isArray(value) ? value : [value];
    return names.filter((name) => typeof name === 'string' && name !== '').join(' ');
}

function appendChildren(parent, children) {
    children.forEach((child) => {
        if (child === null || child === undefined || child === false || child === true) {
            return;
        }
        if (Array.isArray(child)) {
            appendChildren(parent, child);
        } else if (typeof child === 'string' || typeof child === 'number') {
            // The only way text reaches the page: as a text node, never parsed.
            parent.appendChild(document.createTextNode(String(child)));
        } else if (child instanceof Node) {
            parent.appendChild(child);
        } else {
            // A plain object here is a bug in the calling code. Failing loudly
            // beats showing "[object Object]" to the user.
            throw new TypeError('el(): unsupported child of type ' + typeof child);
        }
    });
}

/**
 * Creates an element. See USAGE at the top of this file.
 *
 * @param {string} tag
 * @param {object} [props]
 * @param {...*} children
 * @returns {HTMLElement}
 */
export function el(tag, props, ...children) {
    const element = document.createElement(tag);
    const options = props || {};

    Object.keys(options).forEach((name) => {
        const value = options[name];
        if (name === 'on') {
            Object.keys(value || {}).forEach((eventName) => {
                if (typeof value[eventName] !== 'function') {
                    throw new TypeError('el(): the "' + eventName + '" listener must be a function');
                }
                element.addEventListener(eventName, value[eventName]);
            });
            return;
        }
        if (name === 'class') {
            const className = classNames(value);
            if (className !== '') {
                element.className = className;
            }
            return;
        }
        if (!isAllowedAttribute(name)) {
            // A refused attribute is a bug in the calling code, so it fails
            // loudly during development instead of being silently dropped.
            throw new Error('el(): the attribute "' + name + '" is not allowed');
        }
        if (BOOLEAN_ATTRIBUTES.has(name)) {
            if (value === true) {
                element.setAttribute(name, '');
            }
            return;
        }
        if (value !== null && value !== undefined && value !== false) {
            // setAttribute stores the value as plain text; it is never parsed as markup.
            element.setAttribute(name, String(value));
        }
    });

    appendChildren(element, children);
    return element;
}

/**
 * Removes every child of an element.
 *
 * @param {Element} element
 */
export function clear(element) {
    element.replaceChildren();
}

/**
 * Text that screen readers announce but that is not shown on screen, for
 * example "Your access: " before the access chip.
 *
 * @param {string} text
 */
export function visuallyHidden(text) {
    return el('span', { class: 'sb-visually-hidden' }, text);
}
