'use strict';

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

/**
 * Parse a strict SemVer 2.0.0 version string into comparable numeric/prerelease components.
 */
function parseSemver(raw) {
    const cleaned = String(raw || '').trim().replace(/^[v=]/i, '');
    const match = SEMVER_RE.exec(cleaned);
    if (!match) return null;
    const prerelease = [];
    if (match[4]) {
        for (const part of match[4].split('.')) {
            if (/^\d+$/.test(part)) {
                if (/^0\d+$/.test(part)) return null;
                prerelease.push(Number(part));
            } else {
                prerelease.push(part);
            }
        }
    }
    return {
        major: Number(match[1]),
        minor: Number(match[2]),
        patch: Number(match[3]),
        prerelease,
    };
}

/**
 * Compare two parsed SemVer 2.0.0 objects according to SemVer precedence rules.
 */
function compareSemver(a, b) {
    if (a.major !== b.major) return a.major < b.major ? -1 : 1;
    if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
    if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
    const aLen = a.prerelease.length;
    const bLen = b.prerelease.length;
    if (aLen === 0 && bLen === 0) return 0;
    if (aLen === 0) return 1;
    if (bLen === 0) return -1;
    const minLen = Math.min(aLen, bLen);
    for (let i = 0; i < minLen; i++) {
        const pa = a.prerelease[i];
        const pb = b.prerelease[i];
        if (pa === pb) continue;
        const aNum = typeof pa === 'number';
        const bNum = typeof pb === 'number';
        if (aNum && bNum) return pa < pb ? -1 : 1;
        if (aNum !== bNum) return aNum ? -1 : 1;
        return pa < pb ? -1 : 1;
    }
    return aLen < bLen ? -1 : aLen > bLen ? 1 : 0;
}

function installState(local, remote) {
    if (!local) return 'install';
    if (local.marketplace?.source !== remote.source || local.marketplace?.owner_github_id !== remote.owner_github_id) return 'conflict';
    const current = parseSemver(local.version);
    const latest = parseSemver(remote.version);
    if (!current || !latest) return 'unknown';
    const order = compareSemver(current, latest);
    return order === 0 ? 'installed' : order > 0 ? 'newer' : 'update';
}

module.exports = { installState, parseSemver, compareSemver };
