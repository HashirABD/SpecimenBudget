// TEST FAKE: an in-memory stand-in for createForgeStateStore() in
// projectRepository.js. It is for unit tests only, is not hosted Forge storage
// and proves nothing about hosted atomicity.
//
// Records are JSON round-tripped on write and on read to emulate serialization.
// Test controls: injectFailure() makes a primitive throw, onBeforeSetIfVersion()
// runs a one-shot hook just before setIfVersion applies (to simulate a
// concurrent writer), and putRaw()/peekRaw() bypass the primitives.

'use strict';

const PRIMITIVES = Object.freeze(['get', 'createIfAbsent', 'setIfVersion']);

function jsonCopy(value) {
    return JSON.parse(JSON.stringify(value));
}

function createInMemoryStateStore() {
    const records = new Map();
    const failures = new Map();
    let beforeSetIfVersionApplies = null;

    function throwIfFailureInjected(primitive) {
        if (failures.has(primitive)) {
            throw failures.get(primitive);
        }
    }

    return {
        async get(key) {
            throwIfFailureInjected('get');
            return records.has(key) ? jsonCopy(records.get(key)) : undefined;
        },

        async createIfAbsent(key, record) {
            throwIfFailureInjected('createIfAbsent');
            if (records.has(key)) {
                return { created: false };
            }
            records.set(key, jsonCopy(record));
            return { created: true };
        },

        async setIfVersion(key, record, expectedVersion) {
            throwIfFailureInjected('setIfVersion');
            // Cleared before it runs, so a hook that writes through
            // setIfVersion does not trigger itself.
            const hook = beforeSetIfVersionApplies;
            beforeSetIfVersionApplies = null;
            if (hook) {
                await hook(key);
            }
            const current = records.get(key);
            if (!current || current.version !== expectedVersion) {
                return { updated: false };
            }
            records.set(key, jsonCopy(record));
            return { updated: true };
        },

        injectFailure(primitive, error) {
            if (!PRIMITIVES.includes(primitive)) {
                throw new TypeError('unknown primitive ' + JSON.stringify(primitive));
            }
            failures.set(primitive, error);
        },

        onBeforeSetIfVersion(hook) {
            beforeSetIfVersionApplies = hook;
        },

        putRaw(key, record) {
            records.set(key, jsonCopy(record));
        },

        peekRaw(key) {
            return records.has(key) ? jsonCopy(records.get(key)) : undefined;
        }
    };
}

module.exports = { createInMemoryStateStore };
