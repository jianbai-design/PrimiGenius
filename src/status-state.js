'use strict';

// Share reads across views; invalidation also fences responses already in flight.
function createStatusResource(load, ttl = 1500) {
    let generation = 0, cached, expires = 0, pending;
    const read = () => {
        if (cached !== undefined && Date.now() < expires) return Promise.resolve(cached);
        if (pending) return pending;
        const version = generation;
        const request = Promise.resolve().then(load).then(value => {
            if (version !== generation) return read();
            cached = value;
            expires = Date.now() + ttl;
            return value;
        }, error => {
            if (version !== generation) return read();
            throw error;
        }).finally(() => { if (pending === request) pending = undefined; });
        pending = request;
        return request;
    };
    return {
        read,
        invalidate() { generation++; cached = undefined; expires = 0; pending = undefined; }
    };
}

// One registry per window, rather than one global listener/timer per plugin.
function createViewStatusRegistry(isActive, onError = console.warn) {
    const entries = new Set();
    const dispose = entry => { entries.delete(entry); entry.disposed = true; entry.cleanup?.(); };
    const mergeKeys = (current, incoming) => {
        if (!Array.isArray(incoming) || incoming.length === 0) return current || null;
        return current ? [...new Set([...current, ...incoming])] : [...incoming];
    };
    const refresh = (entry, keys) => {
        if (entry.disposed) return;
        if (!entry.element.isConnected) { dispose(entry); return; }
        const requestedKeys = Array.isArray(keys) && keys.length > 0 ? keys : null;
        if (entry.pending) {
            if (entry.running) {
                entry.again = true;
                entry.nextKeys = mergeKeys(entry.nextKeys, requestedKeys);
            } else {
                entry.scheduledKeys = mergeKeys(entry.scheduledKeys, requestedKeys);
            }
            return;
        }
        entry.pending = true;
        entry.scheduledKeys = requestedKeys ? [...requestedKeys] : null;
        Promise.resolve().then(() => {
            entry.running = true;
            const runKeys = entry.scheduledKeys;
            entry.scheduledKeys = null;
            if (!entry.disposed && entry.element.isConnected) return entry.refresh(runKeys);
        }).catch(onError).finally(() => {
            entry.pending = false;
            entry.running = false;
            if (entry.again && !entry.disposed) {
                const nextKeys = entry.nextKeys || null;
                entry.again = false;
                entry.nextKeys = null;
                refresh(entry, nextKeys);
            }
        });
    };
    return {
        bind(element, keys, callback, cleanup) {
            const entry = {element, keys, refresh: callback, cleanup};
            entries.add(entry);
            return () => { if (!entry.disposed) dispose(entry); };
        },
        refresh(keys) {
            for (const entry of entries) {
                if (!entry.element.isConnected) { dispose(entry); continue; }
                if (keys ? entry.keys.some(key => keys.includes(key)) : isActive(entry.element)) refresh(entry, keys);
            }
        },
        dispose(root) {
            for (const entry of entries) {
                if (!root || root === entry.element || root.contains(entry.element)) dispose(entry);
            }
        }
    };
}

module.exports = {createStatusResource, createViewStatusRegistry};
