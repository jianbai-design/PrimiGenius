'use strict';

// Public JSON endpoints and Raw files need different proxy capabilities.
// z2.gh-proxy.cn and eo.gh-proxy.cn serve multi-day stale edge caches for mutable API/Raw JSON files.
const API_PREFIXES = [
    'https://gh-proxy.com/',
    'https://v6.gh-proxy.org/',
    'https://hk.gh-proxy.org/',
    'https://edgeone.gh-proxy.org/',
    'https://tvv.tw/',
    'https://git.yylx.win/'
];
const RAW_PREFIXES = [
    'https://gh-proxy.com/',
    'https://gh-proxy.org/',
    'https://v4.gh-proxy.org/',
    'https://v6.gh-proxy.org/',
    'https://cdn.gh-proxy.org/',
    'https://hk.gh-proxy.org/',
    'https://edgeone.gh-proxy.org/',
    'https://tvv.tw/',
    'https://ghfast.top/',
    'https://ghproxy.vip/',
    'https://gh.chjina.com/',
    'https://git.yylx.win/'
];

function publicGithubCandidates(url, options = {}, mode = 'auto') {
    const method = String(options.method || 'GET').toUpperCase();
    const headers = options.headers || {};
    const privateHeaders = ['authorization', 'cookie', 'proxy-authorization'];
    const hasCredentials = Array.isArray(headers)
        ? headers.some(([name, value]) => privateHeaders.includes(String(name).toLowerCase()) && value)
        : typeof headers.get === 'function'
        ? privateHeaders.some(name => headers.get(name))
        : Object.keys(headers).some(name => privateHeaders.includes(name.toLowerCase()) && headers[name]);
    if (method !== 'GET' || options.body != null || options.data != null || options.token ||
        options.credentials === 'include' || hasCredentials) return [url];
    let target;
    try { target = new URL(url); } catch (_) { return [url]; }
    if (target.username || target.password || target.port || target.hash ||
        [...target.searchParams.keys()].some(name => /token|secret|signature|credential/i.test(name))) return [url];
    const publicFile = target.origin === 'https://avatars.githubusercontent.com' ||
        (target.origin === 'https://github.com' && /^\/[^/]+\/[^/]+\/(?:releases\/(?:download|latest\/download)\/|archive\/)/.test(target.pathname));
    const prefixes = target.origin === 'https://api.github.com' && target.pathname.startsWith('/repos/')
        ? API_PREFIXES : target.origin === 'https://raw.githubusercontent.com' ? RAW_PREFIXES
        : publicFile ? ['https://gh-proxy.com/'] : [];
    const proxies = prefixes.map(prefix => prefix + url);
    return mode === 'cn' ? [...proxies, url] : [url, ...proxies];
}

function installGithubAvatarFallback(root) {
    root.addEventListener('error', event => {
        const img = event.target;
        if (!img || img.tagName !== 'IMG') return;
        let url;
        try { url = new URL(img.src); } catch (_) { return; }
        if (url.origin !== 'https://avatars.githubusercontent.com') return;
        const urls = publicGithubCandidates(img.src);
        if (urls.length < 2) return;
        img.referrerPolicy = 'no-referrer';
        img.src = urls[1]; // A failed proxy image has another origin, so it cannot loop.
    }, true);
}

function isPublicGithubProxyUrl(url) {
    const prefix = [...new Set([...API_PREFIXES, ...RAW_PREFIXES])].find(value => url.startsWith(value));
    return !!prefix && publicGithubCandidates(url.slice(prefix.length)).includes(url);
}

const OFFICIAL_GITHUB_ORIGINS = new Set([
    'https://api.github.com',
    'https://raw.githubusercontent.com',
    'https://github.com',
    'https://avatars.githubusercontent.com'
]);
const _mirrorHealth = new Map();

function mirrorOrigin(url) {
    try { return new URL(String(url || '')).origin; } catch (_) { return ''; }
}

function recordGithubMirrorResult(url, ok, latencyMs = 0) {
    const origin = mirrorOrigin(url);
    if (!origin) return;
    const now = Date.now();
    const prev = _mirrorHealth.get(origin) || { failures: 0, cooldownUntil: 0, ewmaMs: null };
    if (ok) {
        const ms = Number.isFinite(latencyMs) && latencyMs >= 0 ? latencyMs : 0;
        const nextEwma = prev.ewmaMs === null ? ms : prev.ewmaMs * 0.7 + ms * 0.3;
        _mirrorHealth.set(origin, { failures: 0, cooldownUntil: 0, ewmaMs: nextEwma });
    } else {
        const failures = prev.failures + 1;
        const cooldownMs = Math.min(300000, 30000 * Math.pow(2, Math.min(4, failures - 1)));
        _mirrorHealth.set(origin, { failures, cooldownUntil: now + cooldownMs, ewmaMs: prev.ewmaMs });
    }
}

function orderGithubCandidatesByHealth(urls) {
    if (!Array.isArray(urls)) return [];
    if (!_mirrorHealth.size || urls.length <= 1) return urls.slice();
    const now = Date.now();
    const firstOrigin = mirrorOrigin(urls[0]);
    const firstHealth = _mirrorHealth.get(firstOrigin);
    const firstOfficialHealthy = OFFICIAL_GITHUB_ORIGINS.has(firstOrigin) &&
        !(firstHealth && firstHealth.cooldownUntil > now);
    const items = urls.map((url, idx) => {
        const origin = mirrorOrigin(url);
        const h = _mirrorHealth.get(origin);
        const cooledDown = !!(h && h.cooldownUntil > now);
        const isOfficial = OFFICIAL_GITHUB_ORIGINS.has(origin);
        const ewma = h && h.ewmaMs !== null ? h.ewmaMs : Number.POSITIVE_INFINITY;
        return { url, idx, cooledDown, isOfficial, ewma, cooldownUntil: h ? h.cooldownUntil : 0 };
    });
    items.sort((a, b) => {
        if (a.cooledDown !== b.cooledDown) return a.cooledDown ? 1 : -1;
        if (a.cooledDown) return (a.cooldownUntil - b.cooldownUntil) || (a.idx - b.idx);
        if (firstOfficialHealthy && a.isOfficial !== b.isOfficial) return a.isOfficial ? -1 : 1;
        if (a.isOfficial && b.isOfficial) return a.idx - b.idx;
        if (a.ewma !== b.ewma) return a.ewma - b.ewma;
        return a.idx - b.idx;
    });
    return items.map(item => item.url);
}

function resetGithubMirrorHealth() {
    _mirrorHealth.clear();
}

async function raceGithubReads(urls, attempt, hedgeMs = 0) {
    const orderedUrls = orderGithubCandidatesByHealth(urls);
    const controllers = orderedUrls.map(() => new AbortController());
    let winnerIndex = -1;
    try {
        const winner = await Promise.any(orderedUrls.map((url, index) => new Promise((resolve, reject) => {
            const controller = controllers[index];
            let timer;
            const cancel = () => {
                clearTimeout(timer);
                reject(Object.assign(new Error('GitHub read cancelled'), { name: 'AbortError' }));
            };
            const start = () => {
                controller.signal.removeEventListener('abort', cancel);
                const startedAt = Date.now();
                Promise.resolve().then(() => attempt(url, controller))
                    .then(value => {
                        recordGithubMirrorResult(url, true, Date.now() - startedAt);
                        resolve({ value, index });
                    }, err => {
                        if (!(err && err.name === 'AbortError')) recordGithubMirrorResult(url, false);
                        reject(err);
                    });
            };
            controller.signal.addEventListener('abort', cancel, { once: true });
            timer = setTimeout(start, index === 0 ? 0 : hedgeMs);
        })));
        winnerIndex = winner.index;
        return winner.value;
    } finally {
        controllers.forEach((controller, index) => { if (index !== winnerIndex) controller.abort(); });
    }
}

module.exports = {
    publicGithubCandidates,
    isPublicGithubProxyUrl,
    raceGithubReads,
    installGithubAvatarFallback,
    recordGithubMirrorResult,
    orderGithubCandidatesByHealth,
    resetGithubMirrorHealth
};
