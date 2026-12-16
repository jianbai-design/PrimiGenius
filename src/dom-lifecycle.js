'use strict';

/**
 * Watch an element's ancestor chain (direct childList only, never subtree: true)
 * so preview cleanup reacts only to removals on its own ancestor path.
 */
function observeDisconnect(element, onDisconnect) {
    if (!element || typeof onDisconnect !== 'function') return () => {};
    const doc = element.ownerDocument || (typeof document !== 'undefined' ? document : null);
    const Observer = (doc && doc.defaultView && doc.defaultView.MutationObserver) || globalThis.MutationObserver;
    if (typeof Observer !== 'function') return () => {};

    let stopped = false;
    let graceTimer = null;
    let watched = [];

    const triggerDisconnect = () => {
        if (stopped) return;
        stopped = true;
        if (graceTimer !== null) {
            clearTimeout(graceTimer);
            graceTimer = null;
        }
        observer.disconnect();
        watched = [];
        onDisconnect();
    };

    const bind = () => {
        if (stopped) return;
        observer.disconnect();
        watched = [];
        let node = element.parentNode || element.host || null;
        while (node) {
            if (node.nodeType === 1 || node.nodeType === 11) {
                observer.observe(node, { childList: true });
                watched.push(node);
            }
            if (doc && (node === doc.body || node === doc.documentElement)) break;
            node = node.parentNode || node.host || null;
        }
    };

    const observer = new Observer((records) => {
        if (stopped) return;
        let hasRemoval = false;
        for (let i = 0; i < records.length; i++) {
            const removed = records[i] && records[i].removedNodes;
            if (removed && removed.length > 0) {
                hasRemoval = true;
                break;
            }
        }
        if (!hasRemoval) return;
        if (!element.isConnected) {
            triggerDisconnect();
            return;
        }
        for (let i = 0; i < watched.length; i++) {
            if (!watched[i].isConnected) {
                bind();
                break;
            }
        }
    });

    if (element.isConnected) {
        bind();
    } else {
        queueMicrotask(() => {
            if (stopped) return;
            if (element.isConnected) {
                bind();
                return;
            }
            graceTimer = setTimeout(() => {
                graceTimer = null;
                if (stopped) return;
                if (element.isConnected) bind();
                else triggerDisconnect();
            }, 100);
        });
    }

    return () => {
        if (stopped) return;
        stopped = true;
        if (graceTimer !== null) {
            clearTimeout(graceTimer);
            graceTimer = null;
        }
        observer.disconnect();
        watched = [];
    };
}

module.exports = { observeDisconnect };
