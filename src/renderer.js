const { ipcRenderer } = require('electron');
const path = require('path');
const {mountImageZoom, mountFilePreview, loadPreviewImage, mountHtmlPreview, makeWindowDraggable, makeWindowResizable, decoratePreviewHeader} = require('./file-preview');
const os = require('os');
const { marked } = require('marked');
const { createStatusResource, createViewStatusRegistry } = require('./status-state');
const marketplace = require('./marketplace');
const { createAccountMenu } = require('./github-account');
const { publicGithubCandidates, raceGithubReads, installGithubAvatarFallback } = require('./github-public');
installGithubAvatarFallback(document);

if (typeof window !== 'undefined' && typeof window.__pgPickFiles !== 'function') {
    window.__pgPickFiles = async (opts = {}) => {
        const props = opts.directory ? ['openDirectory'] : ['openFile'];
        if (!opts.directory && opts.multiple) props.push('multiSelections');
        const res = await ipcRenderer.invoke('open-file-dialog', {
            title: opts.title,
            defaultPath: opts.defaultPath,
            filters: opts.filters,
            properties: props,
        });
        const paths = (!res?.canceled && Array.isArray(res?.filePaths)) ? res.filePaths : [];
        return paths.map((p) => ({ path: p, name: path.basename(p) }));
    };
}

function isSystemLogFile(filename) {
    const name = path.basename(filename).toLowerCase();
    return name.endsWith('.primigenius.log') || /^primigenius\.\d{4}-\d{2}-\d{2}(?:_\d{2}-\d{2}-\d{2})?\.log$/.test(name);
}

async function openRunOutputDirectory(targetDir) {
    if (!targetDir) {
        _showToast(currentLang === 'zh' ? '暂无可打开的运行输出目录，请先运行一次分析' : 'No last-run output directory yet, run analysis first', 'warning');
        return;
    }
    try {
        if (!(await ipcRenderer.invoke('host-fs-exists', targetDir))) {
            _showToast((currentLang === 'zh' ? '目录不存在: ' : 'Directory not found: ') + targetDir, 'warning');
            return;
        }
        const error = await require('electron').shell.openPath(targetDir);
        if (error) _showToast((currentLang === 'zh' ? '打开失败: ' : 'Open failed: ') + error, 'error');
    } catch (error) {
        _showToast((currentLang === 'zh' ? '打开失败: ' : 'Open failed: ') + error.message, 'error');
    }
}

// ==========================================
// 1. 状态与 i18n 配置
// ==========================================
let tabs = {}; 
let activeTabId = null;
let tabCounter = 0;
let allPlugins = []; 
let currentLang = 'en';
let activeRImageInstallDialog = null;
let desktopRuntimeState = null;
let _appOutputsDir = '';  // populated from backend at init — absolute path to app outputs directory
const runLogTargets = new Map(); // runId -> tabId
const runLogStreams = new Map(); // runId -> EventSource
const _tabRunState = new Map(); // tabId -> { runId, btnEl, origText, type:'linux'|'r' }
let activeWorkflowRuns = 0;
let stopWorkflowScheduling = false;
window.primigeniusRuntimeUI = {
    status: () => ({ active: activeWorkflowRuns + _tabRunState.size, lang: currentLang }),
    stop: () => { stopWorkflowScheduling = true; },
    graphics: () => ipcRenderer.invoke('rendering-diagnostics')
};
// Keep slow status requests from accumulating another request on every timer tick.
// Returns a normal interval handle so existing clearInterval cleanup remains valid.
function setNonOverlappingInterval(callback, milliseconds, owner, onDetach) {
    let pending = false;
    const timer = setInterval(async () => {
        if (owner && !owner.isConnected) {
            clearInterval(timer);
            if (onDetach) onDetach();
            return;
        }
        if (pending) return;
        pending = true;
        try { await callback(); }
        catch (error) { console.warn('Status refresh failed:', error); }
        finally { pending = false; }
    }, milliseconds);
    return timer;
}
function runtimeStateLabel(runtime) {
    const labels = {
        undeployed: ['未部署', 'Not deployed'], starting: ['启动中', 'Starting'],
        ready: ['就绪', 'Ready'], recovering: ['恢复中', 'Recovering'],
        stopped: ['已停止', 'Stopped'], attention: ['需处理', 'Needs attention']
    };
    const state = runtime && runtime.engine_ready ? 'ready' : (runtime && runtime.state) || 'attention';
    return (labels[state] || labels.attention)[currentLang === 'zh' ? 0 : 1];
}
let BACKEND_PORT = 0;
let API_BASE = '';
// Keep long-lived log/docker UI traffic on a separate browser origin so long plugin
// POST requests cannot exhaust Chromium's per-origin connection pool.
let AUX_API_BASE = '';
const auxApiUrl = (p) => AUX_API_BASE + p;

let _resolveBackendReady;
const backendReadyPromise = new Promise(resolve => {
    _resolveBackendReady = resolve;
});

function _applyBackendPort(port) {
    const parsed = Number(port);
    if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) return false;
    const isInitial = !BACKEND_PORT;
    const changed = BACKEND_PORT !== parsed;
    if (changed) {
        BACKEND_PORT = parsed;
        API_BASE = `http://127.0.0.1:${BACKEND_PORT}`;
        AUX_API_BASE = `http://localhost:${BACKEND_PORT}`;
        if (!window.__editorStandalone && typeof startSystemLogStream === 'function') {
            startSystemLogStream();
        }
        if (isInitial) {
            _resolveBackendReady(BACKEND_PORT);
        } else if (tabs['sys-docker'] && typeof tabs['sys-docker'].reconnectEvents === 'function') {
            tabs['sys-docker'].reconnectEvents();
        }
    }
    return true;
}

ipcRenderer.on('backend-ready', (_event, payload) => {
    _applyBackendPort(payload && payload.port);
});
ipcRenderer.invoke('get-backend-port').then(port => _applyBackendPort(port)).catch(() => {});

async function readStatusJson(url, timeout = 10000) {
    await backendReadyPromise;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
        const response = await fetch(auxApiUrl(url), {cache: 'no-store', signal: controller.signal});
        if (!response.ok) throw new Error(`Status HTTP ${response.status}`);
        return await response.json();
    } finally { clearTimeout(timer); }
}
const statusResources = {
    'r-runtime': createStatusResource(() => readStatusJson('/r/check-runtime', 5000)),
    'r-packages': createStatusResource(async () => {
        const data = await readStatusJson('/r/list-packages', 15000);
        if (data.status !== 'success') throw new Error(data.message || 'Package status unavailable');
        return data;
    })
};
const viewStatus = createViewStatusRegistry(element => !document.hidden &&
    !!element.closest('.page-view.active'));
function notifyStatusChanged(...keys) {
    keys.forEach(key => statusResources[key]?.invalidate());
    viewStatus.refresh(keys);
}
ipcRenderer.on('runtime-state', (_event, update) => {
    if (update?.kind === 'engine') {
        desktopRuntimeState = update.state;
        document.querySelectorAll('.docker-machine-card .info-value').forEach(element => {
            element.textContent = runtimeStateLabel(update.state);
        });
        notifyStatusChanged('runtime');
    }
    if (update?.kind === 'r') notifyStatusChanged('r-runtime');
});
const fetchRRuntimeStatus = () => statusResources['r-runtime'].read();
const fetchRPackages = () => statusResources['r-packages'].read();
window.__checkRRuntime = () => notifyStatusChanged('r-runtime', 'r-packages');
if (!window.__editorStandalone) {
    window.addEventListener('app-tab-switched', () => viewStatus.refresh());
    window.addEventListener('focus', () => viewStatus.refresh());
    document.addEventListener('visibilitychange', () => { if (!document.hidden) viewStatus.refresh(); });
}
// Recover missed completions (including jobs whose originating tab was closed).
const viewStatusTimer = window.__editorStandalone ? null : setInterval(() => viewStatus.refresh(), 10000);
if (!window.__editorStandalone) {
    window.addEventListener('beforeunload', () => { clearInterval(viewStatusTimer); viewStatus.dispose(); });
}

function attachLogArchiveLink(box, runId) {
    if (!box || !runId || !box.parentElement) return;
    runId = box.dataset.workflowRunId || runId;
    box.dataset.logRunId = runId;
    if (box.closest('[data-auto-close-log]')) {
        box._archiveControls?.remove();
        return;
    }
    if (!box._archiveControls) {
        const controls = document.createElement('div');
        controls.className = 'log-archive-controls';
        const history = document.createElement('button');
        history.type = 'button';
        history.className = 'log-archive-button';
        history.onclick = async () => {
            try {
                await box._archivePending;
                showLogHistory(box.dataset.logRunId);
            } catch (error) {
                await _showInlineAlert((currentLang === 'zh' ? '日志归档失败：' : 'Log archive failed: ') + error.message);
            }
        };
        controls.appendChild(history);
        box._archiveControls = controls;
    }
    const controls = box._archiveControls;
    const history = controls.querySelector('button');
    history.title = runId === '*' ? (currentLang === 'zh' ? '查看本次启动的完整日志' : 'View complete logs for this session') : '';
    if (history.dataset.lang !== currentLang) {
        history.innerHTML = `<i class="fas fa-history" aria-hidden="true"></i> <span>${currentLang === 'zh' ? '查看完整日志' : 'Full log history'}</span>`;
        history.dataset.lang = currentLang;
    }
    const header = (box.firstElementChild && box.firstElementChild.matches('.log-header') ? box.firstElementChild : null) || Array.from(box.parentElement.children)
        .find(el => el.matches('.log-header, .local-log-header, .rpkg-log-header, .r-install-log-header'));
    if (header) {
        header.classList.add('log-header-with-actions');
        if (controls.parentElement !== header) header.insertBefore(controls, header.querySelector(':scope > .rpkg-log-close, :scope > .plugin-store-install-log-close'));
    } else if (controls.parentElement !== box.parentElement) {
        box.parentElement.insertBefore(controls, box);
    }
}

function appendWorkflowLog(tabId, runId, message) {
    for (const line of String(message).split(/\r\n|\r|\n/)) log(`[RUN:${runId}] [Workflow] ${line}`);
    const box = tabs[tabId]?.logUI;
    if (!box) return;
    box._archivePending = (box._archivePending || Promise.resolve()).then(async () => {
        const response = await fetch(auxApiUrl('/logs/events'), {
            method: 'POST', headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({runId, channel: 'Workflow', message: String(message)}),
            signal: AbortSignal.timeout(10000)
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
    });
    // Keep the rejected promise for the history button and execution barrier.
    box._archivePending.catch(error => console.error('Workflow log archive failed', error));
}

function finishAutoCloseInstallLog(panel, result, box = panel) {
    if (!panel?.isConnected || !['done', 'failed'].includes(result.state)) return;
    panel.style.display = 'none';
    if (result.state === 'failed') {
        const lines = result.log?.length ? result.log : [result.message || box.innerText || (currentLang === 'zh' ? '安装失败' : 'Installation failed')];
        showLogHistory(result.run_id || box.dataset.logRunId, lines);
    }
}

function showLogHistory(runId, localLines = []) {
    const zh = currentLang === 'zh';
    const sessionQuery = runId === '*' ? '&scope=session' : '';
    const heading = runId === '*' ? (zh ? '本次启动完整日志' : 'Full Logs for This Session') : (zh ? '完整日志' : 'Full Log History');
    const dialog = document.createElement('dialog');
    dialog.className = 'log-history-dialog';
    dialog.setAttribute('aria-label', heading);
    const header = document.createElement('div');
    header.className = 'log-history-header';
    const title = document.createElement('span');
    title.innerHTML = `<i class="fas fa-terminal" aria-hidden="true"></i> ${heading}`;
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'log-history-close';
    close.textContent = '×';
    close.title = zh ? '关闭' : 'Close';
    close.setAttribute('aria-label', close.title);
    close.onclick = () => dialog.close();
    const download = document.createElement('a');
    download.className = 'log-history-export';
    const localUrl = runId ? null : URL.createObjectURL(new Blob([localLines.join('\n') + '\n'], {type:'text/plain;charset=utf-8'}));
    download.href = localUrl || auxApiUrl('/logs/download?runId=' + encodeURIComponent(runId) + sessionQuery);
    download.innerHTML = `<i class="fas fa-download" aria-hidden="true"></i> ${zh ? '导出完整日志' : 'Export Full Log'}`;
    download.download = 'primigenius-log.txt';
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'log-history-copy';
    copy.innerHTML = `<i class="fas fa-copy" aria-hidden="true"></i> ${zh ? '一键复制' : 'Copy All'}`;
    const actions = document.createElement('div');
    actions.className = 'log-history-actions';
    actions.append(copy, download);
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'log-history-retry';
    retry.textContent = zh ? '重试' : 'Retry';
    retry.hidden = true;
    header.append(title, actions, retry, close);
    const text = document.createElement('pre');
    text.className = 'log-history-content';
    text.tabIndex = 0;
    text.setAttribute('aria-label', zh ? '日志内容' : 'Log contents');
    const status = document.createElement('div');
    status.className = 'log-history-status';
    status.setAttribute('role', 'status');
    let copyController;
    copy.onclick = async () => {
        copy.disabled = true;
        copyController = new AbortController();
        status.textContent = zh ? '正在复制完整日志…' : 'Copying full log…';
        try {
            const response = await fetch(download.href, { cache: 'no-store', signal: copyController.signal });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const fullLog = await response.text();
            if (!dialog.open) return;
            try {
                await require('electron').clipboard.writeText(fullLog);
            } catch (error) {
                if (!navigator.clipboard?.writeText) throw error;
                await navigator.clipboard.writeText(fullLog);
            }
            status.textContent = zh ? '完整日志已复制' : 'Full log copied';
        } catch (error) {
            if (dialog.open) status.textContent = (zh ? '复制日志失败：' : 'Failed to copy log: ') + (error?.message || String(error));
        } finally {
            copyController = null;
            copy.disabled = false;
        }
    };
    // Keep only three chunks in the DOM. Older chunks remain in the journal
    // and are fetched again on upward scroll; export always reads the full log.
    const cursors = [0], chunks = [];
    let hasMore = true, loading = false, controller;
    const load = async (backward = false) => {
        if (loading || !dialog.open) return;
        const index = backward ? chunks[0].index - 1 : (chunks.length ? chunks[chunks.length - 1].index + 1 : 0);
        if (index < 0 || (!backward && !hasMore)) return;
        loading = true;
        retry.hidden = true;
        text.setAttribute('aria-busy', 'true');
        status.textContent = zh ? '正在加载日志…' : 'Loading logs…';
        controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 10000);
        try {
            const response = await fetch(auxApiUrl(`/logs/history?runId=${encodeURIComponent(runId)}&afterSeq=${cursors[index]}${sessionQuery}`), {signal: controller.signal});
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const data = await response.json();
            if (!dialog.open) return;
            const node = document.createElement('div');
            node.textContent = data.events.map(event => event.line).join('\n');
            const oldHeight = text.scrollHeight, oldTop = text.scrollTop;
            cursors[index + 1] = data.nextSeq;
            if (backward) {
                text.prepend(node);
                chunks.unshift({index, node});
                const addedHeight = text.scrollHeight - oldHeight;
                if (chunks.length > 3) { chunks.pop().node.remove(); hasMore = true; }
                text.scrollTop = oldTop + addedHeight;
            } else {
                text.append(node);
                chunks.push({index, node});
                hasMore = !!data.has_more;
                if (chunks.length > 3) {
                    const removed = chunks.shift().node;
                    const height = removed.getBoundingClientRect().height;
                    removed.remove();
                    text.scrollTop = Math.max(0, oldTop - height);
                }
            }
            status.textContent = hasMore
                ? (zh ? '向下滚动自动加载更多日志' : 'Scroll down to load more logs')
                : (zh ? '已到日志末尾' : 'End of log');
        } catch (error) {
            if (!dialog.open) return;
            // Never replace already loaded logs with an error message.
            status.textContent = (zh ? '日志加载失败：' : 'Failed to load logs: ') + String(error);
            retry.hidden = false;
            retry.onclick = () => load(backward);
        } finally {
            clearTimeout(timeout);
            loading = false;
            text.setAttribute('aria-busy', 'false');
        }
        if (dialog.open && retry.hidden && hasMore && text.scrollHeight <= text.clientHeight + 1) load();
    };
    text.addEventListener('scroll', () => {
        if (loading || !retry.hidden) return;
        if (text.scrollTop < 80 && chunks.length && chunks[0].index > 0) load(true);
        else if (text.scrollTop + text.clientHeight >= text.scrollHeight - 160) load();
    });
    dialog.append(header, text, status);
    document.body.appendChild(dialog);
    dialog.addEventListener('close', () => {
        controller?.abort();
        copyController?.abort();
        if (localUrl) URL.revokeObjectURL(localUrl);
        dialog.remove();
    }, {once: true});
    dialog.showModal();
    if (runId) load();
    else {
        text.textContent = localLines.join('\n');
        status.textContent = zh ? '已显示本次安装返回的日志' : 'Showing logs returned by this installation';
    }
}

function appendArchivedInstallEvent(box, event, maxLines = 300) {
    if (!event || !event.seq || event.seq <= (box._lastLogSeq || 0)) return;
    attachLogArchiveLink(box, event.runId);
    const node = document.createElement('div');
    node.className = 'r-install-log-line';
    node.textContent = event.line;
    box.appendChild(node);
    box._lastLogSeq = event.seq;
    while (box.children.length > maxLines) box.firstElementChild.remove();
    scheduleLogScrollToBottom(box);
}

async function readInstallStatus(jobId, box) {
    const response = await fetch(auxApiUrl(`/r/install-status?job_id=${encodeURIComponent(jobId)}&afterSeq=${box._lastLogSeq || 0}`), {
        cache: 'no-store', signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw new Error(`Install status HTTP ${response.status}`);
    const data = await response.json();
    (data.events || []).forEach(event => appendArchivedInstallEvent(box, event));
    // Do not close the live stream until all committed pages have been consumed.
    if (data.has_more && (data.state === 'done' || data.state === 'failed') && !box.closest?.('[data-auto-close-log]')) data.state = 'draining';
    return data;
}

window.addEventListener('message', async (event) => {
    const data = event && event.data ? event.data : {};
    if (!data || data.type !== 'primigenius:webapp:pickFiles') return;

    const allowedOrigins = new Set([API_BASE, AUX_API_BASE]);
    if (!allowedOrigins.has(event.origin)) return;

    const iframe = Array.from(document.querySelectorAll('iframe.webapp-iframe'))
        .find(el => el.contentWindow === event.source);
    if (!iframe) return;

    const respond = (payload) => {
        try {
            event.source.postMessage(Object.assign({
                type: 'primigenius:webapp:pickFiles:response',
                requestId: data.requestId || ''
            }, payload), event.origin);
        } catch (err) {
            console.error('[WebApp Bridge] Failed to post file picker response:', err);
        }
    };

    try {
        const raw = data.options || {};
        const properties = Array.isArray(raw.properties) && raw.properties.length
            ? raw.properties.filter(p => ['openFile', 'openDirectory', 'multiSelections'].includes(p))
            : ['openFile'];
        const filters = Array.isArray(raw.filters)
            ? raw.filters.map(f => ({
                name: String(f && f.name ? f.name : 'Files'),
                extensions: Array.isArray(f && f.extensions)
                    ? f.extensions.map(x => String(x).replace(/^\./, '')).filter(Boolean)
                    : ['*']
            })).filter(f => f.extensions.length)
            : undefined;
        const dialogOptions = {
            title: String(raw.title || 'Select file'),
            buttonLabel: raw.buttonLabel ? String(raw.buttonLabel) : undefined,
            properties,
            filters
        };
        const result = await ipcRenderer.invoke('open-file-dialog', dialogOptions);
        respond({
            ok: true,
            result: {
                canceled: !!(result && result.canceled),
                filePaths: result && Array.isArray(result.filePaths) ? result.filePaths : []
            }
        });
    } catch (err) {
        respond({ ok: false, message: err && err.message ? err.message : String(err) });
    }
});

function bindRunLogTarget(runId, tabId) {
    if (!runId || !tabId) return;
    runLogTargets.set(String(runId), String(tabId));
}

function unbindRunLogTarget(runId) {
    if (!runId) return;
    runLogTargets.delete(String(runId));
}

function parseRunTaggedLine(line) {
    const text = String(line || '');
    const m = text.match(/^\[RUN:([^\]]+)\]\s*(.*)$/);
    if (!m) return { runId: null, cleanLine: text };
    return { runId: m[1], cleanLine: m[2] || '' };
}

let systemLogStream = null;
let systemLogLastSeq = 0;
let systemLogFlushRaf = 0;
let pendingSystemLogEvents = [];
const pendingSystemArchive = [];
let systemArchiveTimer = null;
let systemArchiveFailsafeTimer = null;

function flushSystemLogBatch() {
    if (systemLogFlushRaf) {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(systemLogFlushRaf);
        else clearTimeout(systemLogFlushRaf);
        systemLogFlushRaf = 0;
    }
    if (!pendingSystemLogEvents.length) return;
    const batch = pendingSystemLogEvents;
    pendingSystemLogEvents = [];
    const globalNodes = [];
    const storeNodes = window.__pluginStoreInstallLogUI ? [] : null;
    for (let i = 0; i < batch.length; i++) {
        const ev = batch[i];
        const line = String(ev.line || '');
        if (!line.trim()) continue;
        const tsStr = ev.ts ? new Date(ev.ts * 1000).toLocaleTimeString() : undefined;
        const node = createLogEntryNode(line, tsStr);
        globalNodes.push(node);
        if (storeNodes && line.includes('[PLUGIN-UPDATE]')) {
            storeNodes.push(cloneLogEntryNode(node));
        }
    }
    if (globalNodes.length && globalLogBox) {
        attachLogArchiveLink(globalLogBox, '*');
        appendLogNodesToBox(globalLogBox, globalNodes);
    }
    if (storeNodes && storeNodes.length && window.__pluginStoreInstallLogUI) {
        appendLogNodesToBox(window.__pluginStoreInstallLogUI, storeNodes);
    }
}

function queueSystemLogEvent(payload) {
    pendingSystemLogEvents.push(payload);
    if (!systemLogFlushRaf) {
        if (typeof requestAnimationFrame === 'function') {
            systemLogFlushRaf = requestAnimationFrame(flushSystemLogBatch);
        } else {
            systemLogFlushRaf = setTimeout(flushSystemLogBatch, 16);
        }
    }
}

async function flushSystemLogArchiveQueue() {
    if (systemArchiveTimer) {
        clearTimeout(systemArchiveTimer);
        systemArchiveTimer = null;
    }
    if (!AUX_API_BASE || !pendingSystemArchive.length) return;
    if (systemArchiveFailsafeTimer) {
        clearTimeout(systemArchiveFailsafeTimer);
        systemArchiveFailsafeTimer = null;
    }
    const items = pendingSystemArchive.splice(0, pendingSystemArchive.length);
    const groups = [];
    for (const item of items) {
        const last = groups[groups.length - 1];
        if (last && last.channel === item.channel && (last.message.length + item.message.length) < 128 * 1024) {
            last.message += '\n' + item.message;
        } else {
            groups.push({ channel: item.channel, message: item.message });
        }
    }
    for (const grp of groups) {
        try {
            const resp = await fetch(auxApiUrl('/logs/events'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ runId: '__system__', channel: grp.channel, message: grp.message }),
                signal: AbortSignal.timeout(10000),
            });
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        } catch (_err) {
            log(grp.message);
        }
    }
}

function archiveSystemLog(channel, message) {
    const clean = String(message || '')
        .split(/\r?\n/)
        .filter(l => l.trim().length > 0)
        .join('\n');
    if (!clean) return;
    const ch = String(channel || 'UI').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || 'UI';
    pendingSystemArchive.push({ channel: ch, message: clean });
    while (pendingSystemArchive.length > 200) pendingSystemArchive.shift();
    if (AUX_API_BASE) {
        if (!systemArchiveTimer) {
            systemArchiveTimer = setTimeout(flushSystemLogArchiveQueue, 40);
        }
    } else if (!systemArchiveFailsafeTimer) {
        systemArchiveFailsafeTimer = setTimeout(() => {
            systemArchiveFailsafeTimer = null;
            if (!AUX_API_BASE && pendingSystemArchive.length) {
                const fallback = pendingSystemArchive.splice(0, pendingSystemArchive.length);
                fallback.forEach(item => log(item.message));
            }
        }, 3000);
    }
}

function startSystemLogStream() {
    if (typeof EventSource === 'undefined' || !AUX_API_BASE) return null;
    if (systemLogStream) {
        try { systemLogStream.close(); } catch (_e) {}
        systemLogStream = null;
    }
    const url = auxApiUrl('/logs/stream?runId=__system__&lastSeq=' + systemLogLastSeq);
    const es = new EventSource(url);
    es.onopen = () => {
        flushSystemLogArchiveQueue();
    };
    es.onmessage = (event) => {
        try {
            const payload = JSON.parse(event.data || '{}');
            if (payload.type === 'hello') {
                flushSystemLogArchiveQueue();
                return;
            }
            if (payload.type !== 'log') return;
            if (!payload.seq || payload.seq <= systemLogLastSeq) return;
            systemLogLastSeq = payload.seq;
            queueSystemLogEvent(payload);
        } catch (_e) {}
    };
    es.onerror = () => {};
    systemLogStream = es;
    flushSystemLogArchiveQueue();
    return es;
}

function startRunLogStream(runId, tabId) {
    if (!runId || !tabId) return null;
    runId = String(runId);
    tabId = String(tabId);
    bindRunLogTarget(runId, tabId);
    if (runLogStreams.has(runId)) {
        try {
            const prev = runLogStreams.get(runId);
            if (typeof prev._flushPending === 'function') prev._flushPending();
            prev.close();
        } catch (e) {}
        runLogStreams.delete(runId);
    }
    if (typeof EventSource === 'undefined') return null;
    const url = auxApiUrl('/logs/stream?runId=' + encodeURIComponent(runId));
    const es = new EventSource(url);
    let pendingLines = [];
    let rafId = 0;
    const flushPending = () => {
        if (rafId) {
            if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
            else clearTimeout(rafId);
            rafId = 0;
        }
        if (!pendingLines.length) return;
        const batch = pendingLines;
        pendingLines = [];
        appendStructuredLogLines(batch, runId, tabId);
    };
    es._flushPending = flushPending;
    es.onmessage = (event) => {
        try {
            const payload = JSON.parse(event.data || '{}');
            if (payload.type !== 'log') return;
            if (payload.seq <= (es.lastSeq || 0)) return;
            es.lastSeq = payload.seq;
            pendingLines.push(payload.line || '');
            if (!rafId) {
                if (typeof requestAnimationFrame === 'function') {
                    rafId = requestAnimationFrame(flushPending);
                } else {
                    rafId = setTimeout(flushPending, 16);
                }
            }
        } catch (e) {}
    };
    es.onerror = () => {
    };
    runLogStreams.set(runId, es);
    return es;
}

async function finishRunLogStream(runId) {
    if (!runId) return;
    runId = String(runId);
    const es = runLogStreams.get(runId);
    if (!es) return;
    try {
        if (typeof es._flushPending === 'function') {
            es._flushPending();
        }
        let more = true;
        while (more) {
            const response = await fetch(auxApiUrl(`/logs/history?runId=${encodeURIComponent(runId)}&afterSeq=${es.lastSeq || 0}`), {signal: AbortSignal.timeout(10000)});
            if (!response.ok) throw new Error(`Log drain HTTP ${response.status}`);
            const data = await response.json();
            const pendingLines = [];
            for (const event of data.events) {
                if (event.seq <= (es.lastSeq || 0)) continue;
                pendingLines.push(event.line);
                es.lastSeq = event.seq;
            }
            if (pendingLines.length) {
                appendStructuredLogLines(pendingLines, runId, runLogTargets.get(runId));
            }
            more = data.has_more;
        }
        es.close();
        if (runLogStreams.get(runId) === es) {
            runLogStreams.delete(runId);
            unbindRunLogTarget(runId);
        }
    } catch (error) {
        // Keep SSE connected: a transient error must not discard the final log tail.
        console.error('Log drain pending; complete log remains available in history:', error);
        setTimeout(() => {
            if (runLogStreams.get(runId) === es) finishRunLogStream(runId);
        }, 3000);
    }
}

// 国际化字典
const i18nData = require('./i18n');


// 翻译函数
function t(key) {
    return i18nData[currentLang][key] || key;
}

// 获取插件配置中的多语言文本 (支持 string 或 {zh:.., en:..})
function getPluginText(obj) {
    if (!obj) return "";
    if (typeof obj === 'string') return obj;
    if (typeof obj === 'object') {
        return obj[currentLang] || obj['en'] || obj['zh'] || 'Unknown';
    }
    return String(obj);
}

function getCategoryLabel(cat) {
    if (!cat) return t('unknown_category');
    if (typeof cat === 'string') return cat;
    return getPluginText(cat) || t('unknown_category');
}

function shouldShowJavaBadge(cfg) {
    return !!(cfg && (cfg.java_app || cfg.java_version || cfg.java_badge));
}

// 切换语言
function buildPluginTitleHtml(cfg) {
    const mode = cfg.execution_mode || 'loop';
    let modeBadge = '';
    if (cfg.run_mode !== 'native_gui' && cfg.run_mode !== 'webapp') {
        if (mode === 'merge') {
            const label = currentLang === 'zh' ? '合并' : 'Merge';
            modeBadge = `<span style="background:#e3f2fd; color:#0d47a1; padding:4px 8px; border-radius:4px; font-size:12px; margin-left:10px; border:1px solid #90caf9; font-weight:600;"><i class="fas fa-layer-group"></i> ${label}</span>`;
        } else {
            const label = currentLang === 'zh' ? '循环' : 'Loop';
            modeBadge = `<span style="background:#e8f0fe; color:#1976d2; padding:4px 8px; border-radius:4px; font-size:12px; margin-left:10px; border:1px solid #bbdefb; font-weight:600;"><i class="fas fa-sync-alt"></i> ${label}</span>`;
        }
    }

    let runtimeBadge = '';
    if ((cfg.run_mode === 'native_gui' || cfg.run_mode === 'native_java_cli') && shouldShowJavaBadge(cfg)) {
        runtimeBadge = `<span style="background:#fff3e0; color:#e65100; padding:4px 8px; border-radius:4px; font-size:12px; margin-left:6px; border:1px solid #ffcc80; font-weight:600;"><i class="fas fa-coffee" style="margin-right:3px;"></i>Java</span>`;
    }

    let packageBadge = '';
    const isLinuxPlugin = !(cfg.type && String(cfg.type).toLowerCase().startsWith('r'));
    if (isLinuxPlugin && cfg.docker_image && cfg.run_mode !== 'native_gui' && cfg.run_mode !== 'webapp' && cfg.run_mode !== 'native_java_cli') {
        packageBadge = `<span class="docker-image-badge" data-plugin-id="${cfg.id}" data-current-image="${escapeHtml(cfg.docker_image)}" style="background:#e3f2fd; color:#1976d2; padding:4px 8px; border-radius:4px; font-size:12px; margin-left:6px; border:1px solid #bbdefb; cursor:pointer; position:relative;" title="${currentLang==='zh'?'点击切换镜像':'Click to switch image'}"><i class="fas fa-cube" style="margin-right:3px;"></i>${escapeHtml(cfg.docker_image)}</span>`;
    }

    let runModeBadge = '<span class="linux-badge"><i class="fab fa-linux"></i> Linux</span>';
    if (cfg.run_mode === 'native_gui') {
        runModeBadge = '<span class="linux-badge" style="background:#e8f5e9;color:#2e7d32;border-color:#a5d6a7;"><i class="fas fa-desktop"></i> GUI</span>';
    } else if (cfg.run_mode === 'native_java_cli') {
        runModeBadge = '<span class="linux-badge" style="background:#fff8e1;color:#8a5a00;border-color:#ffe082;"><i class="fas fa-terminal"></i> Java CLI</span>';
    } else if (cfg.run_mode === 'webapp') {
        runModeBadge = '<span class="linux-badge" style="background:#e3f2fd;color:#1565c0;border-color:#90caf9;"><i class="fas fa-globe"></i> WebApp</span>';
    }

    return `${getPluginText(cfg.name)} ${runModeBadge} ${modeBadge} ${runtimeBadge} ${packageBadge}`;
}

function _formatWorkflowInfoValue(value) {
    if (value === null || value === undefined || value === '') return currentLang === 'zh' ? '（空）' : '(empty)';
    if (typeof value === 'boolean') return value ? (currentLang === 'zh' ? '是' : 'Yes') : (currentLang === 'zh' ? '否' : 'No');
    if (typeof value === 'object') {
        try { return JSON.stringify(value); } catch (e) { return String(value); }
    }
    return String(value);
}

function _workflowParameterDefaultValue(param) {
    if (!param) return undefined;
    if (param.type === 'checkbox') {
        const checked = param.default !== undefined
            ? !!param.default
            : (param.checked !== undefined ? !!param.checked : false);
        return checked ? (param.value || true) : false;
    }
    return param.default !== undefined ? param.default : '';
}

function _workflowParameterValuesEqual(left, right) {
    const normalize = value => {
        if (value === null || value === undefined || value === '') return '';
        if (Array.isArray(value)) return value.map(normalize);
        if (typeof value === 'object') {
            const sorted = {};
            Object.keys(value).sort().forEach(key => { sorted[key] = normalize(value[key]); });
            return sorted;
        }
        if (typeof value === 'boolean') return value;
        return String(value);
    };
    try { return JSON.stringify(normalize(left)) === JSON.stringify(normalize(right)); }
    catch (e) { return String(left ?? '') === String(right ?? ''); }
}

function _isWorkflowParameterModified(param, value) {
    if (!param) return false;
    return !_workflowParameterValuesEqual(value, _workflowParameterDefaultValue(param));
}

function _refreshWorkflowInfoPanelLanguage(panel) {
    const zh = currentLang === 'zh';
    const title = panel.querySelector('[data-wf-info-i18n="title"]');
    const notesTitle = panel.querySelector('[data-wf-info-i18n="notes"]');
    const paramsTitle = panel.querySelector('[data-wf-info-i18n="parameters"]');
    const toggle = panel.querySelector('.wf-info-panel-toggle');
    if (title) title.textContent = zh ? '工作流说明' : 'Workflow Information';
    if (notesTitle) notesTitle.textContent = zh ? '说明信息' : 'Notes';
    if (paramsTitle) paramsTitle.textContent = zh ? '参数信息' : 'Parameters';
    if (toggle) {
        const collapsed = panel.classList.contains('collapsed');
        toggle.title = collapsed
            ? (zh ? '展开工作流说明' : 'Expand workflow information')
            : (zh ? '折叠为悬浮球' : 'Collapse to floating button');
        toggle.setAttribute('aria-label', toggle.title);
    }

    panel.querySelectorAll('.wf-info-panel-param-group').forEach(group => {
        const plugin = allPlugins.find(item => item.id === group.dataset.pluginId);
        const pluginName = group.querySelector('.wf-info-panel-param-plugin-name');
        if (pluginName) pluginName.textContent = plugin ? getPluginText(plugin.name) : (group.dataset.pluginId || '');
        group.querySelectorAll('.wf-info-panel-param-row').forEach(row => {
            const paramId = row.dataset.paramId || '';
            const param = plugin && (plugin.parameters || []).find(item =>
                (item.id || item.name || JSON.stringify(item)) === paramId
            );
            const label = row.querySelector('.wf-info-panel-param-label-text');
            const value = row.querySelector('.wf-info-panel-param-value');
            if (label) label.textContent = param ? getPluginText(param.label || paramId) : paramId;
            if (value) {
                value.textContent = _formatWorkflowInfoValue(row._workflowInfoRawValue);
                value.title = value.textContent;
            }
            if (row.classList.contains('is-modified')) {
                const defaultText = _formatWorkflowInfoValue(row._workflowInfoDefaultValue);
                row.title = zh
                    ? `此参数值与当前插件默认值不同；默认值：${defaultText}`
                    : `This value differs from the current plugin default. Default: ${defaultText}`;
                if (value) value.title = row.title;
            }
        });
    });
}

function containerStatusLabel(status) {
    const zh = currentLang === 'zh';
    const labels = {
        running: zh ? '运行中' : 'Running', created: zh ? '已创建' : 'Created',
        exited: zh ? '已退出' : 'Exited', stopped: zh ? '已停止' : 'Stopped',
        dead: zh ? '已死亡' : 'Dead', paused: zh ? '已暂停' : 'Paused',
        restarting: zh ? '重启中' : 'Restarting', removing: zh ? '删除中' : 'Removing'
    };
    return labels[status] || status;
}

function updateLanguage(lang) {
    currentLang = lang;
    _refreshTabGroupLanguage();
    if (activeRImageInstallDialog && typeof activeRImageInstallDialog.updateLanguage === 'function') {
        activeRImageInstallDialog.updateLanguage();
    }
    // 广播语言变更到所有独立编辑器窗口
    try { const { ipcRenderer: ipc } = require('electron'); ipc.send('update-editor-lang', lang); } catch(e) {}
    // 更新导航栏
    const navLinux = document.getElementById('nav-linux-label');
    if(navLinux) navLinux.innerHTML = `<i class="fab fa-linux"></i> ${t('nav-linux')}`;
    
    const navR = document.getElementById('nav-r-label');
    if(navR) navR.innerHTML = `<i class="fab fa-r-project"></i> ${t('nav-r')}`;
    

    
    const navWf = document.getElementById('nav-workflow-label');
    if(navWf) navWf.innerHTML = `<i class="fas fa-project-diagram"></i> ${t('nav-workflow')}`;
    
    const navInst = document.getElementById('nav-install-label');
    if(navInst) navInst.innerHTML = `<i class="fas fa-puzzle-piece"></i> ${t('nav-install')}`;
    const navStore = document.getElementById('nav-plugin-store-label');
    if(navStore) navStore.innerHTML = `<i class="fas fa-store"></i> ${t('nav-plugin-store')}`;
    const navMarket = document.getElementById('nav-marketplace-label');
    if (navMarket) navMarket.innerHTML = `<i class="fas fa-box-open"></i> ${currentLang === 'zh' ? '自由市场' : 'Free Market'}`;
    marketplaceReviewNotice?.localize();
    const navLang = document.getElementById('nav-lang-label');
    if(navLang) navLang.innerHTML = `<i class="fas fa-globe"></i> ${t('nav-lang')}`;
    const navComm = document.getElementById('nav-community-label');
    if(navComm) navComm.innerHTML = `<i class="fas fa-comments"></i> ${t('nav-community')}`;
    const navDocker = document.getElementById('nav-docker-label');
    if(navDocker) navDocker.innerHTML = `<i class="fas fa-cube"></i> ${t('nav-docker')}`;
    const navRPkgs = document.getElementById('nav-r-packages-label');
    if(navRPkgs) navRPkgs.innerHTML = `<i class="fas fa-cubes"></i> ${t('nav-r-packages')}`;
    const navSearch = document.getElementById('nav-search-label');
    if(navSearch) navSearch.innerHTML = `<i class="fas fa-search"></i> ${t('nav-online-search')}`;

    // 更新欢迎页
    const welcomeTitle = document.getElementById('welcome-title');
    if(welcomeTitle) welcomeTitle.innerText = t('welcome-title');
    const welcomeTabTitle = document.querySelector('#btn-welcome .tab-title');
    if (welcomeTabTitle) welcomeTabTitle.innerText = t('welcome-tab');
    const welcomeDesc1 = document.getElementById('welcome-desc-1');
    if(welcomeDesc1) welcomeDesc1.innerText = t('welcome-desc-1');
    const welcomeDesc2 = document.getElementById('welcome-desc-2');
    if(welcomeDesc2) welcomeDesc2.innerText = t('welcome-desc-2');
    const welcomeCitationBody = document.getElementById('welcome-citation-body');
    if (welcomeCitationBody) welcomeCitationBody.innerText = t('welcome-citation-body');
    const welcomeStar = document.getElementById('welcome-github-star');
    if (welcomeStar) {
        welcomeStar.title = t('welcome-star-title');
        welcomeStar.setAttribute('aria-label', t('welcome-star-title'));
    }
    const logHeaderTitle = document.getElementById('log-header-title');
    if (logHeaderTitle) logHeaderTitle.textContent = t('log-header');

    // Imported workflow information panels stay mounted while the language is
    // switched, so refresh their UI labels in place without touching the
    // author's notes or the panel position.
    document.querySelectorAll('.wf-info-panel').forEach(_refreshWorkflowInfoPanelLanguage);

    // 更新右键菜单
    document.querySelector('#ctx-move-new span').innerText = t('ctx_new');
    document.querySelector('#ctx-move-existing span').innerText = t('ctx_exist');
    document.querySelector('#ctx-rename-plugin span').innerText = t('ctx_rename');
    document.querySelector('#ctx-remove-from span').innerText = t('ctx_remove');
    document.querySelector('#ctx-uninstall span').innerText = t('ctx_uninstall');

    // 重新渲染菜单和当前打开的 Tab 界面 (如果需要完全刷新 Tab 内容，逻辑会更复杂，这里主要刷新菜单)
    if (allPlugins.length > 0) renderMenu(allPlugins);

    // 如果安装面板已打开，更新其文字提示
    const installView = document.getElementById('view-sys-install');
    if (installView) {
        const zone = installView.querySelector('#plugin-install-zone');
        if (zone) {
            zone.innerHTML = `\n                <i class="fas fa-cloud-upload-alt" style="font-size: 50px; margin-bottom: 15px;"></i>\n                <div style="font-size: 18px; font-weight: bold;">${t('install-drop-hint')}</div>\n            `;
        }
    }

    const storeView = document.getElementById('view-sys-plugin-store');
    if (storeView && tabs['sys-plugin-store'] && typeof tabs['sys-plugin-store'].renderStore === 'function') {
        tabs['sys-plugin-store'].renderStore();
    }

    // 社区交流 & 本地镜像面板：语言切换时就地更新文本（不关闭重建，保留位置和状态）
    const communityView = document.getElementById('view-sys-community');
    if (communityView && tabs['sys-community']) {
        const zh = currentLang === 'zh';
        const title = communityView.querySelector('.tool-title');
        if (title) title.innerHTML = `<i class="fas fa-comments"></i> ${t('community-title')}`;
        const filterBtns = communityView.querySelectorAll('.community-filter-btn');
        filterBtns.forEach(btn => {
            const src = btn.dataset.source;
            if (src === 'issue') {
                const issueState = btn.dataset.issueState || 'all';
                if (issueState === 'open') {
                    btn.textContent = zh ? '进行中' : 'Open';
                } else if (issueState === 'closed') {
                    btn.textContent = zh ? '已完成' : 'Closed';
                } else {
                    btn.textContent = zh ? '问题' : 'Issues';
                }
                return;
            }
            const cid = btn.dataset.categoryId;
            if (cid === 'all') {
                btn.textContent = zh ? '全部' : 'All';
                return;
            }
            let rawName = btn.textContent || '';
            try { rawName = decodeURIComponent(btn.dataset.categoryName || rawName); } catch (e) {}
            btn.textContent = _localizeDiscussionCategoryName(rawName);
        });
        const newBtn = communityView.querySelector('.community-new-btn');
        if (newBtn) newBtn.innerHTML = `<i class="fas fa-plus"></i> ${zh ? '发起讨论' : 'New'}`;
        const formHeader = communityView.querySelector('.community-form-header');
        if (formHeader) formHeader.textContent = zh ? '发起新讨论' : 'New Discussion';
        const formCategoryLabel = communityView.querySelector('.community-form-category-label');
        if (formCategoryLabel) formCategoryLabel.textContent = zh ? '分类' : 'Category';
        const formCategory = communityView.querySelector('.community-form-category');
        if (formCategory) {
            Array.from(formCategory.options || []).forEach(opt => {
                const rawName = opt.dataset.rawName || opt.textContent || '';
                opt.textContent = _localizeDiscussionCategoryName(rawName);
            });
        }
        const openNativeBtn = communityView.querySelector('.community-open-native-btn');
        if (openNativeBtn) {
            const isIssueMode = formCategoryLabel && formCategoryLabel.style.display === 'none';
            openNativeBtn.textContent = isIssueMode
                ? (zh ? '在 GitHub 新建问题' : 'Create Issue on GitHub')
                : (zh ? '使用 GitHub 原版编辑器' : 'Use GitHub Native Editor');
        }
        const formNote = communityView.querySelector('.community-form-note');
        if (formNote && formNote.style.display !== 'none') {
            formNote.textContent = zh
                ? '当前为 Polls 分类。你可以在下方输入“问题 + 选项”，应用会以兼容投票格式发布到 GitHub Discussion。'
                : 'Polls category selected. You can enter question + options below, and the app will publish a compatible poll format to GitHub Discussion.';
        }
        const pollTitle = communityView.querySelector('.community-poll-title');
        if (pollTitle) pollTitle.textContent = zh ? '投票设置' : 'Poll Settings';
        const pollQuestionInput = communityView.querySelector('.community-poll-question');
        if (pollQuestionInput) pollQuestionInput.placeholder = zh ? '投票问题（必填）' : 'Poll question (required)';
        const pollOptionsInput = communityView.querySelector('.community-poll-options');
        if (pollOptionsInput) pollOptionsInput.placeholder = zh ? '每行一个选项（至少2个）\n例如：\n是\n否' : 'One option per line (at least 2)\nExample:\nYes\nNo';
        const mdBtns = communityView.querySelectorAll('.community-md-btn');
        mdBtns.forEach(b => {
            const cmd = b.dataset.cmd || '';
            if (cmd === 'bold') b.title = zh ? '加粗' : 'Bold';
            else if (cmd === 'italic') b.title = zh ? '斜体' : 'Italic';
            else if (cmd === 'heading-cycle') {
                const level = parseInt(b.dataset.headingLevel || '1', 10);
                b.title = zh ? `标题级别 H${level}` : `Heading Level H${level}`;
            }
            else if (cmd === 'code') b.title = zh ? '代码' : 'Code';
            else if (cmd === 'link') b.title = zh ? '链接' : 'Link';
            else if (cmd === 'image') b.title = zh ? '图片' : 'Image';
            else if (cmd === 'image-upload-local') b.title = zh ? '本地上传图片' : 'Upload Local Image';
            else if (cmd === 'file-upload-local') b.title = zh ? '本地上传文件' : 'Upload Local File';
            else if (cmd === 'olist') b.title = zh ? '有序列表' : 'Ordered List';
            else if (cmd === 'ulist') b.title = zh ? '无序列表' : 'Unordered List';
            else if (cmd === 'quote') b.title = zh ? '引用' : 'Quote';
        });
        const formTitle = communityView.querySelector('.community-form-title');
        if (formTitle) formTitle.placeholder = zh ? '讨论标题...' : 'Discussion title...';
        const formBody = communityView.querySelector('.community-form-body');
        if (formBody) formBody.placeholder = zh ? '描述详情…支持 Markdown 格式' : 'Details… Supports Markdown';
        const formCancel = communityView.querySelector('.community-form-cancel');
        if (formCancel) formCancel.textContent = zh ? '取消' : 'Cancel';
        const formSubmit = communityView.querySelector('.community-form-submit');
        if (formSubmit && !formSubmit.disabled) formSubmit.innerHTML = `<i class="fas fa-paper-plane"></i> ${zh ? '提交' : 'Submit'}`;
        const backBtn = communityView.querySelector('.community-back-btn');
        if (backBtn) backBtn.innerHTML = `<i class="fas fa-arrow-left"></i> ${zh ? '返回列表' : 'Back'}`;
        // 回复区域
        const replyHeader = communityView.querySelector('.community-reply-header');
        if (replyHeader) replyHeader.innerHTML = `<i class="fas fa-reply"></i> ${zh ? '回复此讨论' : 'Reply to this discussion'}`;
        const replyInput = communityView.querySelector('.community-reply-input');
        if (replyInput) replyInput.placeholder = zh ? '输入回复内容…' : 'Write a reply…';
        const replySubmit = communityView.querySelector('.community-reply-submit');
        if (replySubmit && !replySubmit.disabled) replySubmit.innerHTML = `<i class="fas fa-paper-plane"></i> ${zh ? '发送回复' : 'Send Reply'}`;
        const ghLink = communityView.querySelector('.community-link-github');
        if (ghLink) ghLink.innerHTML = `<i class="fab fa-github"></i> ${zh ? '在 GitHub 查看' : 'View on GitHub'}`;
        const pollVoteBtn = communityView.querySelector('.community-poll-vote-btn');
        if (pollVoteBtn) pollVoteBtn.innerHTML = `<i class="fas fa-check-square"></i> ${zh ? '在应用内投票' : 'Vote in App'}`;
        const pollVoteSubmitBtn = communityView.querySelector('.community-poll-vote-submit');
        if (pollVoteSubmitBtn && !pollVoteSubmitBtn.disabled) {
            pollVoteSubmitBtn.innerHTML = `<i class="fas fa-check-square"></i> ${zh ? '提交投票' : 'Submit Vote'}`;
        }
        // 列表项分类文本本地化（不刷新数据，只替换可见文案）
        communityView.querySelectorAll('.community-label-category').forEach(el => {
            const rawName = el.dataset.rawName || '';
            if (!rawName) return;
            el.textContent = _localizeDiscussionCategoryName(rawName);
        });
        communityView.querySelectorAll('.community-author-line').forEach(el => {
            const rawName = el.dataset.rawName || '';
            if (!rawName) return;
            el.textContent = _localizeDiscussionCategoryName(rawName);
        });
        // 登录状态
        const loginBtn = communityView.querySelector('.community-login-btn');
        if (loginBtn) loginBtn.innerHTML = `<i class="fab fa-github"></i> ${zh ? '登录' : 'Sign in'}`;
        const logoutBtn = communityView.querySelector('.community-logout-btn');
        if (logoutBtn) logoutBtn.title = zh ? '退出登录' : 'Sign out';

        // 不主动重载社区列表，避免语言切换触发整页刷新导致阅读位置和上下文丢失。
    }
    const dockerView = document.getElementById('view-sys-docker');
    if (dockerView && tabs['sys-docker']) {
        const zh = currentLang === 'zh';
        const title = dockerView.querySelector('.tool-title');
        if (title) title.innerHTML = `<i class="fas fa-cube"></i> ${t('docker-title')}`;
        const sectionHeaders = dockerView.querySelectorAll('.docker-section-header');
        if (sectionHeaders[0]) sectionHeaders[0].innerHTML = `<i class="fas fa-play-circle"></i> ${zh ? '运行中容器' : 'Running Containers'}`;
        if (sectionHeaders[1]) sectionHeaders[1].innerHTML = `<i class="fas fa-hdd"></i> ${zh ? '本地镜像列表' : 'Local Images'}`;
        if (sectionHeaders[2]) sectionHeaders[2].innerHTML = `<i class="fas fa-search"></i> ${zh ? '搜索 Docker Hub' : 'Search Docker Hub'}`;
        const searchInput = dockerView.querySelector('.docker-search-input');
        if (searchInput) searchInput.placeholder = t('docker-search-placeholder');
        const searchHint = dockerView.querySelector('.docker-search-hint');
        if (searchHint) searchHint.textContent = t('docker-search-hint');
        // 信息卡片区域的文本
        const machineLabel = dockerView.querySelector('.docker-machine-label');
        if (machineLabel) machineLabel.textContent = zh ? '运行环境' : 'Runtime';
        const machineCard = dockerView.querySelector('.docker-machine-card');
        if (machineCard) machineCard.title = zh ? '运行环境' : 'Runtime';
        const storageBar = dockerView.querySelector('.docker-storage-card');
        if (storageBar) {
            storageBar.title = zh ? '管理镜像安装位置、导入与导出' : 'Manage image location, import and export';
            const sv = storageBar.querySelector('.info-value');
            if (sv) sv.textContent = zh ? '本地管理' : 'Local Management';
            const sl = storageBar.querySelector('.info-label');
            if (sl) sl.textContent = zh ? '镜像安装' : 'Image Installation';
        }
        // 表头
        const ths = dockerView.querySelectorAll('.docker-table th');
        if (ths.length >= 4) {
            ths[0].textContent = zh ? '镜像名称' : 'Repository';
            ths[1].textContent = zh ? '关联插件' : 'Associated Plugins';
            ths[2].textContent = t('docker-size');
            ths[3].textContent = zh ? '操作' : 'Actions';
            ths[2].style.textAlign = 'center';
            ths[3].style.textAlign = 'center';
        }
        // 更新镜像名称 tooltip 语言（名称/版本/完整标识）
        dockerView.querySelectorAll('.docker-img-name').forEach(cell => {
            const repo = cell.dataset.imageRepo || '';
            const rawTag = cell.dataset.imageTag || '';
            const full = cell.dataset.imageFull || (rawTag && rawTag !== '<none>' ? `${repo}:${rawTag}` : repo);
            const tag = (rawTag && rawTag !== '<none>') ? rawTag : (zh ? '未标记' : 'untagged');
            cell.title = zh
                ? `镜像名称: ${repo}\n镜像版本: ${tag}\n完整标识: ${full}`
                : `Repository: ${repo}\nTag: ${tag}\nFull name: ${full}`;
        });
        // 更新插件徽章语言
        dockerView.querySelectorAll('.docker-plugin-badge').forEach(badge => {
            const name = zh ? badge.dataset.nameZh : badge.dataset.nameEn;
            if (name) { badge.textContent = name; badge.title = name; }
        });
        // 更新展开/收起按钮文本
        dockerView.querySelectorAll('.docker-badges-ellipsis').forEach(el => {
            const wrap = el.closest('.docker-badges-wrap');
            const isExpanded = wrap && wrap.dataset.expanded === '1';
            if (isExpanded) {
                el.textContent = zh ? '收起' : 'Collapse';
                el.title = zh ? '收起' : 'Collapse';
            } else {
                el.textContent = zh ? '展开' : 'Expand';
                el.title = zh ? '展开' : 'Expand';
            }
        });
        // "无" 文本
        dockerView.querySelectorAll('.docker-plugins-col').forEach(col => {
            const noneSpan = col.querySelector('span[style*="color:#999"]');
            if (noneSpan) noneSpan.textContent = zh ? '无' : 'None';
        });
        // 删除按钮文本
        dockerView.querySelectorAll('.docker-del-btn').forEach(btn => {
            if (!btn.disabled) btn.innerHTML = `<i class="fas fa-trash-alt"></i> ${t('docker-delete-btn')}`;
        });
        // 搜索结果中的拉取按钮文本
        dockerView.querySelectorAll('.docker-pull-btn').forEach(btn => {
            if (!btn.disabled && !btn.classList.contains('docker-pull-done')) {
                btn.innerHTML = `<i class="fas fa-download"></i> ${t('docker-pull-btn')}`;
            }
        });
        // 搜索结果中正在拉取的按钮文本
        dockerView.querySelectorAll('.docker-pull-btn[disabled]').forEach(btn => {
            if (!btn.classList.contains('docker-pull-done')) {
                btn.innerHTML = `<i class="fas fa-spinner fa-spin"></i> ${t('docker-pulling')}`;
            }
        });
        // Registry Mirror 卡片 i18n
        const mirrorCard = dockerView.querySelector('.docker-mirror-card');
        if (mirrorCard) {
            mirrorCard.title = t('docker-mirror-accel-title');
            const mv = mirrorCard.querySelector('.info-value');
            if (mv) mv.textContent = t('docker-mirror-accel');
            const ml = mirrorCard.querySelector('.docker-mirror-status-label');
            if (ml && ml.dataset.networkMode) {
                ml.textContent = t('docker-network-mode-' + ml.dataset.networkMode);
            }
        }
        if (typeof dockerView.__dockerReflowBadges === 'function') {
            requestAnimationFrame(() => dockerView.__dockerReflowBadges());
        }
        if (typeof dockerView.__updateDockerInfoI18n === 'function') {
            dockerView.__updateDockerInfoI18n();
        }
        dockerView.querySelectorAll('.docker-container-stats[style*="block"], .docker-container-stats[style*="flex"]').forEach(statsEl => {
            const zh = currentLang === 'zh';
            const infoTitle = statsEl.querySelector('.docker-detail-info-section .docker-detail-info-title');
            if (infoTitle) infoTitle.innerHTML = `<i class="fas fa-info-circle"></i> ${zh ? '容器信息' : 'Container Info'}`;
            const statsTitle = statsEl.querySelector('.docker-detail-stats-section .docker-detail-info-title');
            if (statsTitle) statsTitle.innerHTML = `<i class="fas fa-chart-bar"></i> ${zh ? '资源统计' : 'Resource Stats'}`;
            const gridEl = statsEl.querySelector('.docker-stats-grid');
            if (gridEl) {
                gridEl.querySelectorAll('.docker-stats-label').forEach(label => {
                    const icon = label.querySelector('i');
                    const iconHtml = icon ? icon.outerHTML : '';
                    const text = label.textContent.trim();
                    if (text === '内存' || text === 'Memory') label.innerHTML = `${iconHtml} ${currentLang === 'zh' ? '内存' : 'Memory'}`;
                    else if (text === '网络' || text === 'Network') label.innerHTML = `${iconHtml} ${currentLang === 'zh' ? '网络' : 'Network'}`;
                    else if (text === '磁盘 I/O' || text === 'Disk I/O') label.innerHTML = `${iconHtml} ${currentLang === 'zh' ? '磁盘 I/O' : 'Disk I/O'}`;
                    else if (text === '进程数' || text === 'PIDs') label.innerHTML = `${iconHtml} ${currentLang === 'zh' ? '进程数' : 'PIDs'}`;
                });
            }
        });
        dockerView.querySelectorAll('.docker-container-status-badge').forEach(badge => {
            const status = Array.from(badge.classList).find(name => name.startsWith('status-'));
            if (status) badge.textContent = containerStatusLabel(status.slice(7));
        });
        if (typeof dockerView.__updateContainerDetailI18n === 'function') {
            dockerView.__updateContainerDetailI18n();
        }
    }

    // ====== R Package Manager Panel live language switch ======
    const rpkgView = document.getElementById('view-sys-r-packages');
    if (rpkgView && tabs['sys-r-packages']) {
        const zh = currentLang === 'zh';
        const title = rpkgView.querySelector('.rpkg-title-el');
        if (title) title.innerHTML = `<i class="fas fa-cubes"></i> ${t('r-packages-title')}`;
        const refreshLabel = rpkgView.querySelector('.rpkg-refresh-label');
        if (refreshLabel) refreshLabel.textContent = t('r-pkg-refresh-btn');
        const refreshBtn = rpkgView.querySelector('.rpkg-refresh-btn');
        if (refreshBtn) refreshBtn.title = t('r-pkg-refresh-btn');
        // Section headers
        const installHeader = rpkgView.querySelector('.rpkg-install-header-el');
        if (installHeader) installHeader.innerHTML = `<i class="fas fa-download"></i> <span>${zh ? '安装 R 包' : 'Install R Packages'}</span>`;
        const pluginHeader = rpkgView.querySelector('.rpkg-plugin-header-el');
        if (pluginHeader) pluginHeader.innerHTML = `<i class="fas fa-puzzle-piece"></i> <span>${zh ? 'R 插件依赖包' : 'R Plugin Dependencies'}</span>`;
        const pluginSearchInput = rpkgView.querySelector('.rpkg-plugin-search-input');
        if (pluginSearchInput) {
            pluginSearchInput.placeholder = t('r-pkg-search-hint');
            pluginSearchInput.setAttribute('aria-label', t('r-pkg-search-hint'));
        }
        const pluginFilterEmpty = rpkgView.querySelector('.rpkg-plugin-filter-empty');
        if (pluginFilterEmpty) pluginFilterEmpty.textContent = t('plugin-store-no-match');
        const pluginListEmpty = rpkgView.querySelector('.rpkg-plugin-list-empty');
        if (pluginListEmpty) pluginListEmpty.textContent = t('r-pkg-no-plugins');
        const ecoHeader = rpkgView.querySelector('.rpkg-eco-header-el');
        if (ecoHeader) ecoHeader.innerHTML = `<i class="fas fa-sitemap"></i> <span>${zh ? '插件生态间接依赖' : 'Plugin Ecosystem Dependencies'}</span>`;
        const otherHeader = rpkgView.querySelector('.rpkg-other-header-el');
        if (otherHeader) otherHeader.innerHTML = `<i class="fas fa-archive"></i> <span>${zh ? '独立 / 未关联 R 包' : 'Standalone / Unlinked R Packages'}</span>`;
        // Mirror label
        const mirrorLabel = rpkgView.querySelector('.rpkg-mirror-label-el');
        if (mirrorLabel) mirrorLabel.textContent = t('r-pkg-mirror-label') + ':';
        const autoMirrorOption = rpkgView.querySelector('.rpkg-mirror-select option[value="auto"]');
        if (autoMirrorOption) autoMirrorOption.textContent = zh ? '自动（推荐）' : 'Automatic (recommended)';
        // Install input placeholder & button
        const installInput = rpkgView.querySelector('.rpkg-install-input');
        if (installInput) installInput.placeholder = t('r-pkg-install-placeholder');
        if (rpkgView._refreshRPackageSearch) rpkgView._refreshRPackageSearch();
        // Log header
        const logTitle = rpkgView.querySelector('.rpkg-log-title-el');
        if (logTitle) logTitle.textContent = t('r-pkg-install-log');
        // Table headers
        const thPlugin = rpkgView.querySelector('.rpkg-th-plugin');
        if (thPlugin) thPlugin.textContent = t('r-pkg-col-plugin');
        const thPackages = rpkgView.querySelector('.rpkg-th-packages');
        if (thPackages) thPackages.textContent = t('r-pkg-col-packages');
        const thActions = rpkgView.querySelector('.rpkg-th-actions');
        if (thActions) thActions.textContent = t('r-pkg-col-actions');
        // Other packages toolbar
        const otherCount = rpkgView.querySelector('.rpkg-other-count');
        if (otherCount) {
            const n = otherCount.textContent.match(/\d+/);
            if (n) otherCount.textContent = `${n[0]} ${zh ? '个包' : 'packages'}`;
        }
        const delAllBtn = rpkgView.querySelector('.rpkg-other-del-all-btn');
        if (delAllBtn && !delAllBtn.disabled) delAllBtn.innerHTML = `<i class="fas fa-trash-alt"></i> ${zh ? '全部清理' : 'Delete All'}`;
        if (rpkgView._refreshRPackageSections) rpkgView._refreshRPackageSections();
        // Expand/collapse ellipsis
        rpkgView.querySelectorAll('.rpkg-badges-ellipsis').forEach(el => {
            const wrap = el.closest('.rpkg-badges-wrap');
            const isExp = wrap && wrap.dataset.expanded === '1';
            el.textContent = isExp ? t('r-pkg-collapse') : t('r-pkg-expand');
            el.title = isExp ? t('r-pkg-collapse') : t('r-pkg-expand');
        });
        // Plugin name in table
        rpkgView.querySelectorAll('.rpkg-plugin-name').forEach(cell => {
            const pluginId = cell.dataset.pluginId;
            if (pluginId) {
                const p = allPlugins.find(pp => pp.id === pluginId);
                if (p) {
                    const icon = cell.querySelector('i');
                    const iconHtml = icon ? icon.outerHTML : '';
                    cell.innerHTML = iconHtml + escapeHtml(getPluginText(p.name));
                }
            }
        });
    }

    // 更新所有已打开的 tabs（包括插件页、工作流、系统页）的标题与可见文本
    Object.keys(tabs).forEach(tabId => {
        const tabObj = tabs[tabId];
        const tabBtn = document.getElementById(`btn-${tabId}`);
        const view = document.getElementById(`view-${tabId}`);

        // 更新标签栏标题
        if (tabBtn) {
            const span = tabBtn.querySelector('span');
            if (span) {
                if (tabObj && tabObj.type === 'workflow') span.innerText = t('nav-workflow');
                else if (tabObj && tabObj.config) span.innerText = getPluginText(tabObj.config.name);
                else if (tabId === 'sys-install') span.innerText = t('nav-install');
                else if (tabId === 'sys-plugin-store') span.innerText = t('nav-plugin-store');
                else if (tabId === 'sys-marketplace') span.innerText = currentLang === 'zh' ? '自由市场' : 'Community Market';
                else if (tabId === 'sys-community') span.innerText = t('nav-community');
                else if (tabId === 'sys-docker') span.innerText = t('nav-docker');
                else if (tabId === 'sys-r-packages') span.innerText = t('nav-r-packages');
                else if (tabObj && tabObj.type === 'browser') span.innerText = currentLang === 'zh' ? '浏览器' : 'Browser';

            }
        }

        if (!view) return;
        if (tabObj && tabObj.type === 'marketplace' && tabObj.renderMarket) tabObj.renderMarket();
        if (tabObj && tabObj.type === 'community' && tabObj.renderAccount) tabObj.renderAccount();

        // 工作流面板：更新工具箱标题并刷新左侧工具箱（分类 & 工具名）
        if (tabObj && tabObj.type === 'workflow') {
            const zh = currentLang === 'zh';
            view.querySelectorAll('.wf-svg-layer > path > title').forEach(hint => {
                hint.textContent = zh ? '右键可删除连线' : 'Right-click to delete connection';
            });
            const connectionDelete = view.querySelector('.wf-connection-delete');
            if (connectionDelete) connectionDelete.title = zh ? '删除连线' : 'Delete connection';
            // Update change background button
            const changeBgBtn = view.querySelector('.wf-change-bg-btn');
            if (changeBgBtn) {
                const btnText = changeBgBtn.querySelector('span');
                if (btnText) btnText.textContent = t('wf-change-bg');
                changeBgBtn.title = zh ? '点击选择背景图片，右键重置背景' : 'Click to select background image, right-click to reset';
            }
            const sidebarResizer = view.querySelector('.wf-sidebar-resizer');
            if (sidebarResizer) sidebarResizer.title = zh ? '拖动调整工具栏宽度' : 'Drag to resize toolbox';
            const sidebarToggle = view.querySelector('.wf-sidebar-toggle');
            if (sidebarToggle) {
                const expanded = sidebarToggle.getAttribute('aria-expanded') === 'true';
                sidebarToggle.title = zh
                    ? (expanded ? '收起工具栏' : '展开工具栏')
                    : (expanded ? 'Collapse toolbox' : 'Expand toolbox');
                sidebarToggle.setAttribute('aria-label', sidebarToggle.title);
            }
            const logResizer = view.querySelector('.wf-log-resize');
            if (logResizer) logResizer.title = zh ? '拖动调整日志高度' : 'Drag to resize log height';

            // 更新工作路径标签和占位符
            const wdBox = view.querySelector('.wf-workdir-box');
            if (wdBox) {
                const wdLabel = wdBox.querySelector('label');
                    if (wdLabel) {
                        wdLabel.innerHTML = `<i class="fas fa-folder-open"></i> ${currentLang==='zh'?'工作路径':'Work Dir'} <i class="fas fa-external-link-alt" style="font-size:11px; opacity:.75;"></i>`;
                        wdLabel.title = currentLang==='zh' ? '点击打开上次运行输出目录' : 'Click to open last run output directory';
                    }
                const wdInput = wdBox.querySelector('.wf-workdir-input');
                if (wdInput) wdInput.placeholder = t('auto_output_dir_hint');
            }

            // 更新左侧分类与工具名称
            const sidebar = view.querySelector(`#wf-tools-${tabId}`);
            if (sidebar) {
                // Re-group categories by re-localizing from stored raw names
                sidebar.querySelectorAll('.wf-cat-header').forEach(h => {
                    const topType = h.dataset.topType;
                    if (topType === 'linux') {
                        const titleEl = h.querySelector('.cat-title');
                        if (titleEl) {
                            const iconEl = titleEl.querySelector('i');
                            const iconHtml = iconEl ? iconEl.outerHTML : '';
                            titleEl.innerHTML = `${iconHtml}${zh ? 'CLI 工具' : 'CLI Tools'}`;
                        }
                        return;
                    }
                    if (topType === 'r') {
                        const titleEl = h.querySelector('.cat-title');
                        if (titleEl) {
                            const iconEl = titleEl.querySelector('i');
                            const iconHtml = iconEl ? iconEl.outerHTML : '';
                            titleEl.innerHTML = `${iconHtml}${zh ? 'R 工具' : 'R Tools'}`;
                        }
                        return;
                    }
                    // Try to use stored category object first (most reliable)
                    let newLabel = '';
                    const catObjStr = h.dataset.catObj;
                    const partIdx = h.dataset.catPartIndex !== undefined ? parseInt(h.dataset.catPartIndex, 10) : -1;
                    if (catObjStr) {
                        try {
                            const catObj = JSON.parse(catObjStr);
                            if (typeof catObj === 'object' && catObj !== null) {
                                const translatedPath = getPluginText(catObj);
                                const translatedParts = translatedPath.split(' > ').map(s => s.trim()).filter(s => s);
                                if (partIdx >= 0 && partIdx < translatedParts.length) {
                                    newLabel = translatedParts[partIdx];
                                } else {
                                    newLabel = translatedPath;
                                }
                            }
                        } catch (e) {}
                    }
                    // Fallback: search through all plugins
                    if (!newLabel) {
                        const rawName = h.dataset.catRaw || h.dataset.cat || '';
                        newLabel = rawName;
                        for (const p of allPlugins) {
                            const cats = Array.isArray(p.category) ? p.category : [p.category];
                            for (const catObj of cats) {
                                if (typeof catObj === 'object' && catObj !== null) {
                                    const vals = Object.values(catObj);
                                    if (vals.includes(rawName)) {
                                        const translatedPath = getPluginText(catObj);
                                        const translatedParts = translatedPath.split(' > ').map(s => s.trim()).filter(s => s);
                                        if (partIdx >= 0 && partIdx < translatedParts.length) {
                                            newLabel = translatedParts[partIdx];
                                        } else {
                                            newLabel = translatedPath;
                                        }
                                        break;
                                    }
                                }
                            }
                            if (newLabel !== rawName) break;
                        }
                    }
                    const titleEl = h.querySelector('.cat-title');
                    if (titleEl) {
                        const iconEl = titleEl.querySelector('i');
                        const iconHtml = iconEl ? iconEl.outerHTML : '';
                        titleEl.innerHTML = `${iconHtml}${newLabel || t('unknown_category')}`;
                    }
                    // Update catRaw for future switches
                    if (newLabel) h.dataset.catRaw = newLabel;
                });
                sidebar.querySelectorAll('.wf-tool-item').forEach(it => {
                    const pid = it.dataset.pluginId;
                    const plugin = allPlugins.find(p => p.id === pid);
                    const nameEl = it.querySelector('.tool-name');
                    if (nameEl && plugin) nameEl.innerText = getPluginText(plugin.name);
                });
                // Update sub-category headers (multi-level categories)
                sidebar.querySelectorAll('.menu-sub-header').forEach(subH => {
                    const rawCatStr = subH.dataset.catRaw;
                    const partIdx = subH.dataset.catPartIndex !== undefined ? parseInt(subH.dataset.catPartIndex, 10) : -1;
                    if (!rawCatStr) return;
                    let newLabel = '';
                    try {
                        const rawCat = JSON.parse(rawCatStr);
                        if (typeof rawCat === 'object' && rawCat !== null) {
                            // Translate the full category path, then extract the specific part
                            const translatedPath = getPluginText(rawCat);
                            const translatedParts = translatedPath.split(' > ').map(s => s.trim()).filter(s => s);
                            if (partIdx >= 0 && partIdx < translatedParts.length) {
                                newLabel = translatedParts[partIdx];
                            } else {
                                newLabel = translatedPath;
                            }
                        } else {
                            newLabel = String(rawCat);
                            for (const p of allPlugins) {
                                const cats = Array.isArray(p.category) ? p.category : [p.category];
                                for (const catObj of cats) {
                                    if (typeof catObj === 'object' && catObj !== null) {
                                        const vals = Object.values(catObj);
                                        if (vals.includes(newLabel)) {
                                            const translatedPath = getPluginText(catObj);
                                            const translatedParts = translatedPath.split(' > ').map(s => s.trim()).filter(s => s);
                                            if (partIdx >= 0 && partIdx < translatedParts.length) {
                                                newLabel = translatedParts[partIdx];
                                            } else {
                                                newLabel = translatedPath;
                                            }
                                            break;
                                        }
                                    }
                                }
                                if (newLabel !== String(rawCat)) break;
                            }
                        }
                    } catch (e) {
                        return;
                    }
                    if (!newLabel) return;
                    const nameSpan = subH.querySelector('span:first-child');
                    if (!nameSpan) return;
                    const iconEl = nameSpan.querySelector('i:last-child');
                    if (iconEl && iconEl.nextSibling) {
                        iconEl.nextSibling.textContent = ' ' + newLabel;
                    }
                });
            }
            // 更新画布上已存在的节点文本（名称、描述、参数标签、占位文字、端口提示）
            const nodes = view.querySelectorAll('.wf-node');
            nodes.forEach(node => {
                const plugId = node.dataset.pluginId;
                const pluginObj = allPlugins.find(p => p.id === plugId);
                if (!pluginObj) return;

                // header: 更新标题元素文本
                const titleEl = node.querySelector('.wf-node-title');
                if (titleEl) titleEl.innerText = getPluginText(pluginObj.name);

                // description
                const desc = node.querySelector('.wf-node-desc');
                if (desc) desc.innerText = getPluginText(pluginObj.description || '');

                // 参数标签
                node.querySelectorAll('.wf-param-label').forEach(lbl => {
                    const pid = lbl.dataset.paramId;
                    const param = (pluginObj.parameters || []).find(pp => (pp.id === pid) || (pp.name === pid));
                    if (param) {
                        lbl.innerText = getPluginText(param.label);
                        // Keep the native hover tooltip in sync with the
                        // selected language as well as the visible label.
                        lbl.title = getPluginText(param.description || '');
                    }
                });

                // 更新已存在节点中的参数控件值（非文件）
                // Update section headers for existing workflow nodes after language switch
                const paramsToggle = node.querySelector('.wf-params-toggle');
                if (paramsToggle) {
                    const arrow = paramsToggle.querySelector('.toggle-arrow');
                    const arrowHtml = arrow ? arrow.outerHTML : '<span class="toggle-arrow">▾</span>';
                    paramsToggle.innerHTML = `${arrowHtml} ${currentLang === 'zh' ? '参数配置' : 'Parameters'}`;
                }
                const inputHeader = node.querySelector('.wf-input-section-header');
                if (inputHeader) {
                    const m = (inputHeader.textContent || '').match(/\((\d+)\)/);
                    const cnt = m ? m[1] : ((pluginObj.parameters || []).filter(p => p.type === 'file' && (p.io === 'in' || !p.io)).length);
                    inputHeader.innerHTML = `<i class="fas fa-sign-in-alt"></i> ${currentLang === 'zh' ? '输入' : 'Inputs'} (${cnt})`;
                }

                node.querySelectorAll('.wf-param-input').forEach(inp => {
                    const cell = inp.closest('.wf-param-cell');
                    const pid = cell ? cell.dataset.dynParamId : (inp.dataset && inp.dataset.paramId);
                    const param = (pluginObj.parameters || []).find(pp => (pp.id === pid) || (pp.name === pid));
                    if (!param) return;
                    const nodeParams = node._params || {};
                    if (param.type === 'checkbox') {
                        inp.checked = !!nodeParams[pid];
                    } else if (inp.tagName.toLowerCase() === 'select') {
                        if (nodeParams[pid] !== undefined) try { inp.value = nodeParams[pid]; } catch(e){}
                        // Update select option text for multilingual labels
                        if (param.options) {
                            const opts = inp.querySelectorAll('option');
                            opts.forEach((o, oi) => {
                                const optDef = param.options[oi];
                                if (optDef && typeof optDef === 'object' && optDef.label) {
                                    o.textContent = getPluginText(optDef.label);
                                }
                            });
                        }
                    } else {
                        if (nodeParams[pid] !== undefined) inp.value = nodeParams[pid];
                    }
                });

                // 文件列表容器与输出占位（为 outbox 使用内部 input）
                node.querySelectorAll('.file-list-container').forEach(w => {
                    if (w.dataset.paramId) {
                        const pid = w.dataset.paramId;
                        const plist = node._fileLists && node._fileLists[pid];
                        if (!plist || plist.length === 0) w.innerText = t('drag_file_hint');
                    } else if (w.dataset.outbox) {
                        const inp = w.querySelector('input');
                        if (inp) {
                            if (node._outDir) inp.value = node._outDir; else inp.value = '';
                            inp.placeholder = t('drag_folder_hint');
                        } else {
                            if (node._outDir) w.innerText = node._outDir; else w.innerText = t('drag_folder_hint');
                        }
                    }
                });

                // 端口提示（title）
                node.querySelectorAll('.wf-port').forEach(port => {
                    const key = port.getAttribute('data-key') || '';
                    const parts = key.split('::');
                    const baseKey = parts[1] || '';
                    const param = (pluginObj.parameters || []).find(pp => (pp.id === baseKey) || (pp.name === baseKey));
                    if (param) port.title = getPluginText(param.label || param.id || baseKey);
                });

                // 更新节点控制按钮文本
                node.querySelectorAll('.node-controls').forEach(ctrl => {
                    const s = ctrl.querySelector('.btn-start');
                    const p = ctrl.querySelector('.btn-stop');
                    const d = ctrl.querySelector('.btn-defaults');
                    if (s) s.innerText = (currentLang === 'zh') ? '启动' : 'Start';
                    if (p) p.innerText = (currentLang === 'zh') ? '停止' : 'Stop';
                    if (d) { d.innerText = (currentLang === 'zh') ? '默认' : 'Def'; d.title = (currentLang === 'zh') ? '加载默认参数' : 'Load Defaults'; }
                });
                // 更新输出标签
                const outputHeader = node.querySelector('.wf-output-header');
                if (outputHeader) outputHeader.innerHTML = `<i class="fas fa-sign-out-alt"></i> ${currentLang==='zh'?'输出':'Outputs'}`;
                if (pluginObj && pluginObj.outputs && pluginObj.outputs.length > 0) {
                    const nameSpans = node.querySelectorAll('.wf-output-name');
                    nameSpans.forEach((ns, idx) => {
                        const out = pluginObj.outputs[idx];
                        if (out) {
                            const outLabel = out.label ? getPluginText(out.label) : (out.id || 'output');
                            ns.innerText = outLabel;
                            ns.title = out.description ? getPluginText(out.description) : outLabel;
                        }
                    });
                }
                // 更新输出占位符文本
                node.querySelectorAll('.wf-output-placeholder').forEach(ph => {
                    ph.textContent = currentLang==='zh'?'运行后显示文件':'Files appear after run';
                });
                // 更新删除按钮提示
                const nodeDel = node.querySelector('.node-delete');
                if (nodeDel) nodeDel.title = currentLang==='zh'?'删除':'Delete';
            });

            // update toolbar buttons outside the nodes loop
            const toolbar = view.querySelector('.wf-canvas-toolbar');
            if (toolbar) {
                const toggleBtn = toolbar.querySelector('.wf-toggle-log');
                const logContainer = view.querySelector('.local-log-container');
                if (toggleBtn) {
                    if (logContainer && (logContainer.style.display === 'none')) {
                        toggleBtn.innerHTML = `<i class="fas fa-terminal"></i> ${zh ? '显示日志' : 'Show Log'}`;
                    } else {
                        toggleBtn.innerHTML = `<i class="fas fa-terminal"></i> ${zh ? '隐藏日志' : 'Hide Log'}`;
                    }
                    toggleBtn.title = zh ? '切换日志' : 'Toggle Log';
                }

                const execOrderBtn = toolbar.querySelector('.wf-exec-order');
                if (execOrderBtn) { execOrderBtn.innerHTML = `<i class="fas fa-sort-numeric-down"></i> ${zh ? '顺序' : 'Order'}`; execOrderBtn.title = zh ? '设置执行顺序' : 'Set Execution Order'; }

                const exportBtn = toolbar.querySelector('.wf-export-wf');
                if (exportBtn) { exportBtn.innerHTML = `<i class="fas fa-file-export"></i> ${zh ? '导出' : 'Export'}`; exportBtn.title = zh ? '导出工作流' : 'Export Workflow'; }

                const importBtn = toolbar.querySelector('.wf-import-wf');
                if (importBtn) { importBtn.innerHTML = `<i class="fas fa-file-import"></i> ${zh ? '导入' : 'Import'}`; importBtn.title = zh ? '导入工作流' : 'Import Workflow'; }
            }
            // Measure ports after translated text has finished changing the layout.
            requestAnimationFrame(() => {
                if (view.isConnected && view.getClientRects().length) view._wfRefreshConnections?.();
            });
            return;
        }

        // R 面板：切换语言时更新所有文本标签
        if (tabObj && tabObj.config && tabObj.type && String(tabObj.type).toLowerCase().startsWith('r')) {
            const cfg = tabObj.config;
            // 标题与描述
            const titleEl = view.querySelector('.tool-title');
            if (titleEl) {
                const iconClass = cfg.icon || 'fa-chart-pie';
                const iconColor = cfg.icon_color || '#e91e63';
                titleEl.innerHTML = `<i class="fas ${iconClass}" style="color:${iconColor};"></i> ${getPluginText(cfg.name)} <span class="r-badge"><i class="fab fa-r-project"></i> R</span>`;
            }
            const descEl = view.querySelector('.tool-desc');
            if (descEl) descEl.innerText = getPluginText(cfg.description || '');
            // 镜像标签
            const mirrorLbl = view.querySelector('.r-lbl-mirror');
            if (mirrorLbl) mirrorLbl.textContent = currentLang === 'zh' ? 'CRAN 镜像' : 'CRAN Mirror';
            const autoMirrorOption = view.querySelector('.r-mirror-select option[value="auto"]');
            if (autoMirrorOption) autoMirrorOption.textContent = currentLang === 'zh' ? '自动（推荐）' : 'Automatic (recommended)';
            // 所需包标签
            const reqPkgLbl = view.querySelector('.r-lbl-reqpkg');
            if (reqPkgLbl) reqPkgLbl.textContent = currentLang === 'zh' ? '所需 R 包' : 'Required R Packages';
            const pkgToggle = view.querySelector('.r-pkg-toggle');
            if (pkgToggle) {
                const expanded = pkgToggle.getAttribute('aria-expanded') === 'true';
                pkgToggle.title = currentLang === 'zh'
                    ? (expanded ? '收起 R 包列表' : '展开 R 包列表')
                    : (expanded ? 'Collapse R package list' : 'Expand R package list');
            }
            syncRInstallAllButtonLabel(view.querySelector('.r-install-all-btn'));
            // 参数标签
            const paramsLbl = view.querySelector('.r-lbl-params');
            if (paramsLbl) paramsLbl.textContent = currentLang === 'zh' ? '参数配置' : 'Parameters';
            // 运行按钮
            const runLbl = view.querySelector('.r-lbl-run');
            if (runLbl) runLbl.textContent = currentLang === 'zh' ? '运行分析' : 'Run Analysis';
            // 结果预览
            const resultLbl = view.querySelector('.r-lbl-result');
            if (resultLbl) resultLbl.textContent = currentLang === 'zh' ? '结果文件' : 'Files';
            const autoOpenSvgLbl = view.querySelector('.r-lbl-auto-open-svg');
            if (autoOpenSvgLbl) autoOpenSvgLbl.textContent = currentLang === 'zh' ? '自动打开编辑器' : 'Auto-open editor';
            const resultToggle = view.querySelector('.r-result-toggle');
            if (resultToggle) {
                const expanded = resultToggle.getAttribute('aria-expanded') === 'true';
                resultToggle.title = currentLang === 'zh'
                    ? (expanded ? '收起结果面板' : '展开结果面板')
                    : (expanded ? 'Collapse output panel' : 'Expand output panel');
            }
            const resultResizer = view.querySelector('.r-result-resizer');
            if (resultResizer) resultResizer.title = currentLang === 'zh' ? '拖动调整结果面板宽度' : 'Drag to resize output panel';
            // 输出目录标签
            const outDirLbl = view.querySelector('.r-lbl-outdir');
            if (outDirLbl) outDirLbl.textContent = currentLang === 'zh' ? '结果输出目录' : 'Output Directory';
            const outDirOpenLbl = view.querySelector('.r-outdir-open-label');
            if (outDirOpenLbl) outDirOpenLbl.title = currentLang === 'zh' ? '点击打开上次运行输出目录' : 'Click to open last run output directory';
            const outDirInput = view.querySelector('.r-outdir-input');
            if (outDirInput) outDirInput.placeholder = t('auto_output_dir_hint');

            // 结果占位文字
            const placeholder = view.querySelector('.r-result-placeholder p');
            if (placeholder) placeholder.textContent = currentLang === 'zh' ? '运行分析后将在此显示所有输出文件' : 'Output files will be listed here after analysis';
            // 日志头
            const logH = view.querySelector('.local-log-header');
            if (logH) logH.innerHTML = `<i class="fas fa-terminal"></i> ${t('log-header')}`;
            // 包按钮文本
            view.querySelectorAll('.r-pkg-item').forEach(item => {
                const btn = item.querySelector('.r-pkg-btn');
                if (btn) {
                    if (item.classList.contains('installed')) btn.textContent = currentLang === 'zh' ? '已安装' : 'Installed';
                    else if (!btn.disabled) btn.textContent = currentLang === 'zh' ? '一键安装' : 'Install';
                }
            });
            // 参数标签更新
            const form = view.querySelector('.r-params-form');
            if (form) {
                (cfg.parameters || []).forEach(pm => {
                    // 0. 更新 group_header 组标题
                    if (pm.type === 'group_header') {
                        const ghRow = form.querySelector(`[data-dyn-param-id="${pm.id}"]`);
                        if (ghRow) {
                            const ghHeader = ghRow.querySelector('.dyn-group-header');
                            if (ghHeader) {
                                const spans = ghHeader.querySelectorAll('span');
                                if (spans[0]) spans[0].innerText = getPluginText(pm.label);
                                if (spans[1] && pm.description) spans[1].innerText = getPluginText(pm.description);
                            }
                        }
                        return;
                    }

                    // 1. 更新 Label
                    const lbl = form.querySelector(`.r-param-label[data-id="${pm.id}"]`);
                    if (lbl) {
                        lbl.innerHTML = getPluginText(pm.label);
                    }

                    // 2. 更新 Description
                    const desc = form.querySelector(`.r-param-desc[data-id="${pm.id}"]`);
                    if (desc) {
                        desc.innerText = getPluginText(pm.description || '');
                    }

                    // 3. 更新 Select 下拉框选项 (如果在 options 里定义了中英文)
                    if (pm.type === 'select' && pm.options) {
                        const sel = form.querySelector(`select[data-id="${pm.id}"]`);
                        if (sel) {
                            // 记录当前选中的值，防止刷新后重置
                            const currentVal = sel.value;
                            sel.innerHTML = ''; // 清空旧选项
                            pm.options.forEach(o => {
                                const opt = document.createElement('option');
                                opt.value = (typeof o === 'object') ? o.value : o;
                                opt.innerText = (typeof o === 'object') ? getPluginText(o.label) : o;
                                sel.appendChild(opt);
                            });
                            sel.value = currentVal; // 恢复选中
                        }
                    }

                    // 3.1 更新 checkbox_group 选项文案
                    if (pm.type === 'checkbox_group' && pm.options) {
                        const widget = form.querySelector(`div[data-id="${pm.id}"]`);
                        if (widget) {
                            const stateObj = tabObj.state || {};
                            const visibleOptions = (pm.options || []).filter(opt => !opt || !opt.showWhen || evaluateLogic(opt.showWhen, stateObj));
                            const optionSpans = widget.querySelectorAll('label span');
                            visibleOptions.forEach((opt, idx) => {
                                const span = optionSpans[idx];
                                if (!span) return;
                                if (opt && typeof opt === 'object') {
                                    span.textContent = getPluginText(opt.label !== undefined ? opt.label : opt.value);
                                } else {
                                    span.textContent = String(opt);
                                }
                            });
                        }
                    }

                    // 3.2 更新普通 checkbox 的当前状态文案
                    if (pm.type === 'checkbox') {
                        const checkbox = form.querySelector(`input.r-checkbox-input[data-id="${pm.id}"]`);
                        const stateLabel = form.querySelector(`.r-checkbox-state[data-id="${pm.id}"]`);
                        if (checkbox && stateLabel) {
                            stateLabel.textContent = checkbox.checked
                                ? (currentLang === 'zh' ? '是' : 'Yes')
                                : (currentLang === 'zh' ? '否' : 'No');
                        }
                    }

                    // 4. 更新单文件/多文件上传控件文案
                    if (pm.type === 'file') {
                        const isMultiFile = !!(pm.multiple || pm.allow_multiple);
                        if (isMultiFile) {
                            const addZone = form.querySelector(`.r-multifile-add-zone[data-id="${pm.id}"]`);
                            if (addZone) {
                                addZone.textContent =
                                    (currentLang === 'zh' ? '拖入文件或点击添加（可多选）' : 'Drop or click to add files (multi)');
                                const multiWrap = addZone.closest('.r-multifile-wrap');
                                if (multiWrap) {
                                    multiWrap.querySelectorAll('.r-multifile-chip').forEach(chip => {
                                        if (chip.draggable) chip.title = currentLang === 'zh' ? '拖动可调整文件顺序' : 'Drag to reorder files';
                                    });
                                    multiWrap.querySelectorAll('.r-multifile-remove').forEach(btn => {
                                        btn.title = currentLang === 'zh' ? '移除' : 'Remove';
                                    });
                                }
                            }
                        } else {
                            const dropZone = form.querySelector(`.r-file-drop[data-id="${pm.id}"]`);
                            // 只有当没有文件(没有 has-file类)时才更新文字，否则保留文件名
                            if (dropZone && !dropZone.classList.contains('has-file')) {
                                const hintText = currentLang === 'zh' ? '拖入文件或点击选择' : 'Drop file or click to choose';
                                dropZone.textContent = hintText;
                            }
                        }
                    }
                });
            }
            const rtStatus = view.querySelector('.r-runtime-status');
            if (rtStatus) {
                const rtSpan = rtStatus.querySelector('span');
                if (rtSpan) {
                    const hasCheck = rtSpan.querySelector('.fa-check-circle');
                    const hasExcl = rtSpan.querySelector('.fa-exclamation-circle');
                    const hasTimes = rtSpan.querySelector('.fa-times-circle');
                    const hasSpinner = rtSpan.querySelector('.fa-spinner');
                    if (hasSpinner) {
                        rtStatus.innerHTML = `<span style="color:#78909c;font-size:12px;"><i class="fas fa-spinner fa-spin"></i> ${currentLang==='zh'?'正在检测 R 环境...':'Checking R environment...'}</span>`;
                    } else if (hasCheck) {
                        rtStatus.innerHTML = `<span style="color:#66bb6a;font-size:12px;"><i class="fas fa-cube"></i> <i class="fas fa-check-circle"></i> ${currentLang==='zh'?'R 环境就绪':'R environment ready'}</span>`;
                    } else if (hasExcl) {
                        // Keep the node so its install-dialog click handler survives language changes.
                        rtSpan.title = currentLang==='zh' ? '点击安装 R 镜像' : 'Click to install R image';
                        rtSpan.innerHTML = `<i class="fas fa-cube"></i> <i class="fas fa-exclamation-circle"></i> ${currentLang==='zh'?'R 环境需处理':'R environment needs attention'}`;
                    } else if (hasTimes) {
                        const isOffline = rtSpan.textContent.includes('Backend') || rtSpan.textContent.includes('无法连接');
                        if (isOffline) {
                            rtStatus.innerHTML = `<span style="color:#ef5350;font-size:12px;"><i class="fas fa-times-circle"></i> ${currentLang==='zh'?'无法连接后端':'Backend offline'}</span>`;
                        } else {
                            rtStatus.innerHTML = `<span style="color:#ef5350;font-size:12px;"><i class="fas fa-times-circle"></i> ${currentLang==='zh'?'R 环境暂不可用':'R environment unavailable'}</span>`;
                        }
                    }
                }
            }
            // === 修改结束 ===
            
            return;
        }

        // 安装面板：更新标题和提示
        if (tabId === 'sys-install') {
            const sysTitle = view.querySelector('.tool-title');
            if (sysTitle) sysTitle.innerHTML = `<i class="fas fa-puzzle-piece"></i> ${t('nav-install')}`;
            const sysLogHeader = view.querySelector('.local-log-header');
            if (sysLogHeader) sysLogHeader.innerHTML = `<i class="fas fa-terminal"></i> ${t('log-header')}`;
            const zone = view.querySelector('#plugin-install-zone');
            if (zone) {
                const hintDiv = zone.querySelector('div');
                if (hintDiv) hintDiv.innerText = t('install-drop-hint');
            }
            return;
        }

        // 社区交流面板：语言切换时更新标题
        if (tabId === 'sys-community' || (tabObj && tabObj.type === 'community')) {
            const sysTitle = view.querySelector('.tool-title');
            if (sysTitle) sysTitle.innerHTML = `<i class="fas fa-comments"></i> ${t('community-title')}`;
            return;
        }

        // Docker 镜像面板：语言切换时更新标题
        if (tabId === 'sys-docker' || (tabObj && tabObj.type === 'docker-images')) {
            const sysTitle = view.querySelector('.tool-title');
            if (sysTitle) sysTitle.innerHTML = `<i class="fas fa-cube"></i> ${t('docker-title')}`;
            return;
        }

        // WebApp 插件面板：语言切换时更新标题和页面标签
        if (tabObj && tabObj.config && tabObj.config.run_mode === 'webapp') {
            const cfg = tabObj.config;
            const titleEl = view.querySelector('.tool-title');
            const descEl = view.querySelector('.tool-desc');
            const iconClass = cfg.icon || 'fa-globe';
            const iconColor = cfg.icon_color || '#1976d2';
            if (titleEl) {
                titleEl.innerHTML = `<i class="fas ${iconClass}" style="color:${iconColor};"></i> ${getPluginText(cfg.name)} <span class="linux-badge" style="background:#e3f2fd;color:#1565c0;border-color:#90caf9;"><i class="fas fa-globe"></i> WebApp</span>`;
            }
            if (descEl) descEl.innerText = getPluginText(cfg.description || '');
            // Update page tab labels
            const pages = cfg.webapp_pages || [];
            if (pages.length > 1) {
                const tabEls = view.querySelectorAll('.webapp-page-tab');
                tabEls.forEach((tabEl, idx) => {
                    if (pages[idx]) {
                        const isActive = tabEl.classList.contains('active');
                        tabEl.textContent = getPluginText(pages[idx].name);
                        if (isActive) {
                            tabEl.style.fontWeight = '600';
                            tabEl.style.color = '#1976d2';
                        }
                    }
                });
            }
            return;
        }

        // 插件面板：更新标题、描述、输出标签与按钮文案
        if (tabObj && tabObj.config) {
            const cfg = tabObj.config;
            const titleEl = view.querySelector('.tool-title');
            const descEl = view.querySelector('.tool-desc');
            if (titleEl) {
                const mode = cfg.execution_mode || 'loop';
                let modeBadge = '';
                // native_gui and webapp plugins don't need Loop/Merge badge
                if (cfg.run_mode !== 'native_gui' && cfg.run_mode !== 'webapp') {
                    if (mode === 'merge') modeBadge = `<span style="background:#e3f2fd; color:#0d47a1; padding:4px 8px; border-radius:4px; font-size:12px; margin-left:10px; border:1px solid #90caf9; font-weight:600;"><i class="fas fa-layer-group"></i> Merge</span>`;
                    else modeBadge = `<span style="background:#e8f0fe; color:#1976d2; padding:4px 8px; border-radius:4px; font-size:12px; margin-left:10px; border:1px solid #bbdefb; font-weight:600;"><i class="fas fa-sync-alt"></i> Loop</span>`;
                }
                let dockerBadge = '';
                const isLinuxPlugin = !(cfg.type && String(cfg.type).toLowerCase().startsWith('r'));
                if (isLinuxPlugin && cfg.docker_image && cfg.run_mode !== 'native_gui' && cfg.run_mode !== 'webapp') {
                    const existingBadge = titleEl.querySelector('.docker-image-badge');
                    dockerBadge = existingBadge ? existingBadge.outerHTML : `<span class="docker-image-badge" data-plugin-id="${cfg.id}" data-current-image="${escapeHtml(cfg.docker_image)}" style="background:#e3f2fd; color:#1976d2; padding:4px 8px; border-radius:4px; font-size:12px; margin-left:6px; border:1px solid #bbdefb; cursor:pointer; position:relative;" title="${currentLang==='zh'?'点击切换镜像':'Click to switch image'}"><i class="fas fa-cube" style="margin-right:3px;"></i>${escapeHtml(cfg.docker_image)}</span>`;
                }
                if ((cfg.run_mode === 'native_gui' || cfg.run_mode === 'native_java_cli') && shouldShowJavaBadge(cfg)) {
                    dockerBadge = `<span style="background:#fff3e0; color:#e65100; padding:4px 8px; border-radius:4px; font-size:12px; margin-left:6px; border:1px solid #ffcc80; font-weight:600;"><i class="fas fa-coffee" style="margin-right:3px;"></i>Java</span>`;
                }
                const runModeBadge = cfg.run_mode === 'native_gui'
                    ? '<span class="linux-badge" style="background:#e8f5e9;color:#2e7d32;border-color:#a5d6a7;"><i class="fas fa-desktop"></i> GUI</span>'
                    : '<span class="linux-badge"><i class="fab fa-linux"></i> Linux</span>';
                titleEl.innerHTML = buildPluginTitleHtml(cfg);
            }
            if (descEl) descEl.innerText = getPluginText(cfg.description || '');

            // 输出目录 label & placeholder
            const outLabel = view.querySelector('.plugin-output-dir-label');
            if (outLabel) outLabel.innerText = t('output_dir_label');
            const outOpen = view.querySelector('.plugin-output-dir-open');
            if (outOpen) {
                outOpen.lang = currentLang;
                outOpen.title = currentLang === 'zh' ? '点击打开上次运行输出目录' : 'Click to open last run output directory';
            }
            const outInput = view.querySelector('.plugin-output-dir-input');
                if (outInput) outInput.placeholder = t('auto_output_dir_hint');

                // 若存在本地二进制且尚未安装，更新 kernel-zone 的提示文本
                const kernelZone = view.querySelector('.kernel-zone');
                if (kernelZone && cfg.local_binary && !cfg.is_installed) {
                    const kt = (currentLang === 'zh')
                        ? `📦 将 <b>${cfg.binary_name}</b> 的 Linux 包拖到此处<br><span style="font-size:12px;color:#999;">支持 .zip / .tar.gz / .tar.bz2 / .tar.xz / 直接拖入二进制文件</span>`
                        : `📦 Drop <b>${cfg.binary_name}</b> Linux Package Here<br><span style="font-size:12px;color:#999;">Supports .zip / .tar.gz / .tar.bz2 / .tar.xz / raw binary</span>`;
                    kernelZone.innerHTML = kt;
                }

            // 更新运行按钮文案
            const runBtn = view.querySelector('.btn-run');
            if (runBtn) {
                if (runBtn.classList.contains('btn-run-stop')) {
                    _setRunButtonState(runBtn, runBtn.disabled ? 'stopping' : 'running', t('start_analysis'), false);
                } else if (!runBtn.disabled) {
                    runBtn.innerText = t('start_analysis');
                }
            }

            // 更新每个参数的标签、说明、select 选项与文件占位文案
            (cfg.parameters || []).forEach(p => {
                const pid = p.id || p.name || '';

                // 更新 group_header 组标题
                if (p.type === 'group_header') {
                    const ghRow = view.querySelector(`[data-dyn-param-id="${pid}"]`);
                    if (ghRow) {
                        const ghHeader = ghRow.querySelector('.dyn-group-header');
                        if (ghHeader) {
                            const spans = ghHeader.querySelectorAll('span');
                            if (spans[0]) spans[0].innerText = getPluginText(p.label);
                            if (spans[1] && p.description) spans[1].innerText = getPluginText(p.description);
                        }
                    }
                    return;
                }

                const labelEl = view.querySelector(`.param-label[data-param-id="${pid}"]`);
                if (labelEl) labelEl.innerText = getPluginText(p.label);

                const descEl = view.querySelector(`.param-desc[data-param-id="${pid}"]`);
                if (descEl) descEl.innerText = getPluginText(p.description || '');

                const fileWidget = view.querySelector(`.file-list-container[data-param-id="${pid}"]`);
                if (fileWidget) {
                    // only show hint text if no file chips present
                    if (!fileWidget.querySelector('.file-chip')) fileWidget.innerText = t('drag_file_hint');
                }

                const sel = view.querySelector(`select[data-param-id="${pid}"]`);
                if (sel) {
                    // rebuild options to reflect localized labels
                    const curVal = sel.value;
                    sel.innerHTML = '';
                    (p.options || []).forEach(o => {
                        const opt = document.createElement('option');
                        opt.value = (typeof o === 'object') ? o.value : o;
                        opt.innerText = (typeof o === 'object') ? getPluginText(o.label) : o;
                        sel.appendChild(opt);
                    });
                    try { if (curVal) sel.value = curVal; } catch(e){}
                }

                if (p.type === 'checkbox_group' && p.options) {
                    const widget = view.querySelector(`div[data-param-id="${pid}"]`);
                    if (widget) {
                        const stateObj = tabObj.state || {};
                        const visibleOptions = (p.options || []).filter(opt => !opt || !opt.showWhen || evaluateLogic(opt.showWhen, stateObj));
                        const optionSpans = widget.querySelectorAll('label span');
                        visibleOptions.forEach((opt, idx) => {
                            const span = optionSpans[idx];
                            if (!span) return;
                            if (opt && typeof opt === 'object') {
                                span.textContent = getPluginText(opt.label !== undefined ? opt.label : opt.value);
                            } else {
                                span.textContent = String(opt);
                            }
                        });
                    }
                }
            });
        }
    });

    // Ensure any existing canvas toolbars and local log headers (possibly created outside tab views)
    document.querySelectorAll('.wf-canvas-toolbar').forEach(toolbar => {
        const startBtn = toolbar.querySelector('.wf-start-all');
        if (startBtn) {
            startBtn.title = t('wf-start-all');
            startBtn.innerHTML = `<i class="fas fa-play"></i> ${startBtn.title}`;
        }

        const clearBtn = toolbar.querySelector('.wf-clear-all');
        if (clearBtn) {
            clearBtn.title = t('wf-clear-all');
            clearBtn.innerHTML = `<i class="fas fa-eraser"></i> ${clearBtn.title}`;
        }

        const toggleBtn = toolbar.querySelector('.wf-toggle-log');
        if (toggleBtn) {
            // try to infer visibility from any nearby local-log-container
            const view = toolbar.closest('.page-view') || document;
            const logContainer = view.querySelector('.local-log-container');
            if (logContainer && logContainer.style.display === 'none') toggleBtn.innerHTML = `<i class="fas fa-terminal"></i> ${(currentLang === 'zh') ? '显示日志' : 'Show Log'}`;
            else toggleBtn.innerHTML = `<i class="fas fa-terminal"></i> ${(currentLang === 'zh') ? '隐藏日志' : 'Hide Log'}`;
            toggleBtn.title = (currentLang === 'zh') ? '切换日志' : 'Toggle Log';
        }

        const execOrderBtn = toolbar.querySelector('.wf-exec-order'); if (execOrderBtn) { execOrderBtn.innerHTML = `<i class="fas fa-sort-numeric-down"></i> ${(currentLang === 'zh') ? '顺序' : 'Order'}`; execOrderBtn.title = (currentLang === 'zh') ? '设置执行顺序' : 'Set Execution Order'; }

        const exportBtn = toolbar.querySelector('.wf-export-wf');
        if (exportBtn) { exportBtn.innerHTML = `<i class="fas fa-file-export"></i> ${(currentLang === 'zh') ? '导出' : 'Export'}`; exportBtn.title = (currentLang === 'zh') ? '导出工作流' : 'Export Workflow'; }

        const importBtn = toolbar.querySelector('.wf-import-wf');
        if (importBtn) { importBtn.innerHTML = `<i class="fas fa-file-import"></i> ${(currentLang === 'zh') ? '导入' : 'Import'}`; importBtn.title = (currentLang === 'zh') ? '导入工作流' : 'Import Workflow'; }
    });

    document.querySelectorAll('.local-log-header').forEach(h => { h.innerHTML = `<i class="fas fa-terminal"></i> ${t('log-header')}`; });
    document.querySelectorAll('[data-log-run-id]').forEach(box => attachLogArchiveLink(box, box.dataset.logRunId));

    // tag_select options and selected chips are custom DOM rather than native
    // <option> elements, so refresh their multilingual labels in place.
    document.querySelectorAll('[data-param-id]').forEach(widget => {
        if (typeof widget._tsRefreshLanguage === 'function') widget._tsRefreshLanguage();
    });
}



// Language menu binding
const langMenu = document.getElementById('lang-menu');
const langDropdown = document.getElementById('lang-dropdown');
if (langMenu && langDropdown) {
    langMenu.onclick = (e) => { e.stopPropagation(); langDropdown.classList.toggle('force-open'); };
    // clicking anywhere hides language dropdown
    document.addEventListener('click', () => { if(langDropdown) langDropdown.classList.remove('force-open'); });
    langDropdown.querySelectorAll('.menu-item').forEach(mi => {
        mi.onclick = (e) => { e.stopPropagation(); const lng = mi.dataset.lang || 'en'; updateLanguage(lng); langDropdown.classList.remove('force-open'); };
    });
}

// Linux and R menu binding - click to toggle, hover to show temporarily
const menuLinux = document.getElementById('menu-linux');
const menuR = document.getElementById('menu-r');
const linuxDropdown = document.getElementById('linux-menu-root');
const rDropdown = document.getElementById('r-menu-root');

const PLUGIN_MENU_MARGIN = 8;
const PLUGIN_MENU_CLOSE_DELAY = 480;
const PLUGIN_SUBMENU_CLOSE_DELAY = 420;

function syncPluginDropdownViewport(menuEl, dropdownEl) {
    if (!menuEl || !dropdownEl || !dropdownEl.classList.contains('plugin-menu-dropdown')) return;
    const rect = menuEl.getBoundingClientRect();
    const top = Math.max(rect.bottom, 50);
    const maxHeight = Math.max(180, window.innerHeight - top - PLUGIN_MENU_MARGIN);
    dropdownEl.style.maxHeight = `${Math.floor(maxHeight)}px`;
}

function directToolPopup(categoryEl) {
    if (!categoryEl) return null;
    return Array.from(categoryEl.children).find(el => el.classList && el.classList.contains('tool-popup')) || null;
}

function positionPluginToolPopup(categoryEl) {
    const popup = directToolPopup(categoryEl);
    if (!categoryEl || !popup) return;

    const itemRect = categoryEl.getBoundingClientRect();
    const viewportW = window.innerWidth || document.documentElement.clientWidth;
    const viewportH = window.innerHeight || document.documentElement.clientHeight;
    const compact = viewportW < 720;
    const preferredWidth = compact ? viewportW - (PLUGIN_MENU_MARGIN * 2) : 320;
    const width = Math.max(240, Math.min(preferredWidth, viewportW - (PLUGIN_MENU_MARGIN * 2)));

    popup.style.width = `${Math.floor(width)}px`;
    popup.classList.remove('open-left');

    let left;
    if (compact) {
        left = PLUGIN_MENU_MARGIN;
    } else {
        left = itemRect.right - 2;
        if (left + width + PLUGIN_MENU_MARGIN > viewportW) {
            left = itemRect.left - width + 2;
            popup.classList.add('open-left');
        }
        if (left < PLUGIN_MENU_MARGIN) left = PLUGIN_MENU_MARGIN;
    }

    const usableHeight = Math.max(180, viewportH - (PLUGIN_MENU_MARGIN * 2));
    // scrollHeight already includes the popup padding.  Using a synthetic
    // 220px minimum here made short submenus near the bottom of a long,
    // scrollable first-level menu jump far above their owning category.
    const naturalHeight = Math.min(Math.max(popup.scrollHeight + 2, 1), 480);
    const desiredHeight = Math.min(naturalHeight, usableHeight);
    let top = itemRect.top - 6;
    if (top + desiredHeight + PLUGIN_MENU_MARGIN > viewportH) {
        top = viewportH - desiredHeight - PLUGIN_MENU_MARGIN;
    }
    top = Math.max(PLUGIN_MENU_MARGIN, top);
    const maxHeight = Math.max(160, viewportH - top - PLUGIN_MENU_MARGIN);

    popup.style.left = `${Math.floor(left)}px`;
    popup.style.top = `${Math.floor(top)}px`;
    popup.style.maxHeight = `${Math.floor(maxHeight)}px`;
}

function syncActivePluginPopup(dropdownEl) {
    if (!dropdownEl) return;
    const active = dropdownEl.querySelector('.category-item.keep-open') ||
        dropdownEl.querySelector('.category-item.hover-open') ||
        Array.from(dropdownEl.querySelectorAll('.category-item')).find(el => {
            try { return el.matches(':hover'); } catch (e) { return false; }
        });
    if (active) positionPluginToolPopup(active);
}

function clearPluginMenuCloseTimer(menuEl) {
    if (!menuEl || !menuEl._pluginMenuCloseTimer) return;
    clearTimeout(menuEl._pluginMenuCloseTimer);
    menuEl._pluginMenuCloseTimer = null;
}

function pointerInsidePluginMenu(menuEl, dropdownEl) {
    try {
        return !!(
            (menuEl && menuEl.matches(':hover')) ||
            (dropdownEl && dropdownEl.matches(':hover')) ||
            (dropdownEl && dropdownEl.querySelector('.tool-popup:hover'))
        );
    } catch (e) {
        return false;
    }
}

function clearTransientPluginSubmenus(dropdownEl) {
    if (!dropdownEl) return;
    dropdownEl.querySelectorAll('.category-item.hover-open').forEach(el => {
        if (!el.classList.contains('keep-open')) el.classList.remove('hover-open');
    });
}

function schedulePluginMenuClose(menuEl, dropdownEl) {
    if (!menuEl || !dropdownEl || menuEl._isClickedOpen || menuEl._isRightClickedOpen) return;
    clearPluginMenuCloseTimer(menuEl);
    menuEl._pluginMenuCloseTimer = setTimeout(() => {
        menuEl._pluginMenuCloseTimer = null;
        if (menuEl._isClickedOpen || menuEl._isRightClickedOpen || pointerInsidePluginMenu(menuEl, dropdownEl)) return;
        clearTransientPluginSubmenus(dropdownEl);
        menuEl.classList.remove('menu-active');
    }, PLUGIN_MENU_CLOSE_DELAY);
}

function bindCategoryHoverIntent(catItem, dropdownEl) {
    const popup = directToolPopup(catItem);
    if (!catItem || !popup || !dropdownEl) return;

    const clearClose = () => {
        if (catItem._submenuCloseTimer) {
            clearTimeout(catItem._submenuCloseTimer);
            catItem._submenuCloseTimer = null;
        }
        const menuEl = dropdownEl.closest('.nav-item');
        clearPluginMenuCloseTimer(menuEl);
    };

    const open = () => {
        clearClose();
        dropdownEl.querySelectorAll('.category-item.hover-open').forEach(el => {
            if (el !== catItem && !el.classList.contains('keep-open')) el.classList.remove('hover-open');
        });
        catItem.classList.add('hover-open');
        positionPluginToolPopup(catItem);
    };

    const scheduleClose = () => {
        clearClose();
        catItem._submenuCloseTimer = setTimeout(() => {
            catItem._submenuCloseTimer = null;
            let stillInside = false;
            try {
                stillInside = catItem.matches(':hover') || popup.matches(':hover');
            } catch (e) {}
            if (!stillInside && !catItem.classList.contains('keep-open')) {
                catItem.classList.remove('hover-open');
            }
        }, PLUGIN_SUBMENU_CLOSE_DELAY);
    };

    catItem.addEventListener('mouseenter', open);
    catItem.addEventListener('focusin', open);
    catItem.addEventListener('mouseleave', scheduleClose);
    popup.addEventListener('mouseenter', open);
    popup.addEventListener('mouseleave', scheduleClose);
}

function bindMenuWithClickAndHover(menuEl, dropdownEl) {
    if (!menuEl || !dropdownEl) return;
    
    // Store state on the element itself
    menuEl._isClickedOpen = false;
    menuEl._isRightClickedOpen = false;
    menuEl._pluginMenuCloseTimer = null;
    
    // Click to toggle - keeps open until clicked again or clicked outside
    menuEl.onclick = (e) => {
        e.stopPropagation();
        clearPluginMenuCloseTimer(menuEl);
        menuEl._isClickedOpen = !menuEl._isClickedOpen;
        if (menuEl._isClickedOpen) {
            syncPluginDropdownViewport(menuEl, dropdownEl);
            menuEl.classList.add('menu-active');
            // Close other menu
            const otherMenu = menuEl.id === 'menu-linux' ? menuR : menuLinux;
            if (otherMenu) {
                clearPluginMenuCloseTimer(otherMenu);
                otherMenu.classList.remove('menu-active');
                otherMenu._isClickedOpen = false;
                otherMenu._isRightClickedOpen = false;
            }
        } else {
            clearTransientPluginSubmenus(dropdownEl);
            menuEl.classList.remove('menu-active');
        }
    };
    
    // Hover to show temporarily
    menuEl.onmouseenter = () => {
        clearPluginMenuCloseTimer(menuEl);
        if (!menuEl._isClickedOpen && !menuEl._isRightClickedOpen) {
            syncPluginDropdownViewport(menuEl, dropdownEl);
            menuEl.classList.add('menu-active');
        }
    };
    
    // Hide on mouseleave (only if not clicked open or right-clicked open)
    menuEl.onmouseleave = () => {
        if (!menuEl._isClickedOpen && !menuEl._isRightClickedOpen) {
            schedulePluginMenuClose(menuEl, dropdownEl);
        }
    };
    
    // Also hide dropdown when mouse leaves both menu and dropdown
    dropdownEl.onmouseleave = () => {
        if (!menuEl._isClickedOpen && !menuEl._isRightClickedOpen) {
            schedulePluginMenuClose(menuEl, dropdownEl);
        }
    };
    dropdownEl.onmouseenter = () => clearPluginMenuCloseTimer(menuEl);
    
    // Keep menu open when right-clicking inside
    menuEl.addEventListener('contextmenu', (e) => {
        menuEl._isRightClickedOpen = true;
        clearPluginMenuCloseTimer(menuEl);
        syncPluginDropdownViewport(menuEl, dropdownEl);
        menuEl.classList.add('menu-active');
    });

    dropdownEl.addEventListener('scroll', () => syncActivePluginPopup(dropdownEl), { passive: true });
}

bindMenuWithClickAndHover(menuLinux, linuxDropdown);
bindMenuWithClickAndHover(menuR, rDropdown);

window.addEventListener('resize', () => {
    syncPluginDropdownViewport(menuLinux, linuxDropdown);
    syncPluginDropdownViewport(menuR, rDropdown);
    syncActivePluginPopup(linuxDropdown);
    syncActivePluginPopup(rDropdown);
});

// Clicking anywhere closes Linux and R menus (but not if right-clicking inside them)
document.addEventListener('click', () => {
    if (menuLinux) {
        clearPluginMenuCloseTimer(menuLinux);
        clearTransientPluginSubmenus(linuxDropdown);
        menuLinux.classList.remove('menu-active');
        menuLinux._isClickedOpen = false;
        menuLinux._isRightClickedOpen = false;
    }
    if (menuR) {
        clearPluginMenuCloseTimer(menuR);
        clearTransientPluginSubmenus(rDropdown);
        menuR.classList.remove('menu-active');
        menuR._isClickedOpen = false;
        menuR._isRightClickedOpen = false;
    }
});

function closeAllMenus() {
    if (menuLinux) {
        clearPluginMenuCloseTimer(menuLinux);
        clearTransientPluginSubmenus(linuxDropdown);
        menuLinux.classList.remove('menu-active');
        menuLinux._isClickedOpen = false;
        menuLinux._isRightClickedOpen = false;
    }
    if (menuR) {
        clearPluginMenuCloseTimer(menuR);
        clearTransientPluginSubmenus(rDropdown);
        menuR.classList.remove('menu-active');
        menuR._isClickedOpen = false;
        menuR._isRightClickedOpen = false;
    }
}

// Prevent clicks inside dropdown from closing it
[linuxDropdown, rDropdown].forEach(dd => {
    if (dd) {
        dd.onclick = (e) => e.stopPropagation();
    }
});

// Track if right-click happened inside Linux/R menus to keep them open
let isRightClickingInMenu = false;
function clearRightClickFlag() {
    isRightClickingInMenu = false;
}
document.addEventListener('click', clearRightClickFlag);

// Add contextmenu listener to keep menu open when right-clicking inside
[menuLinux, menuR, linuxDropdown, rDropdown].forEach(el => {
    if (el) {
        el.addEventListener('contextmenu', (e) => {
            isRightClickingInMenu = true;
            // Keep the menu open
            if (menuLinux && menuLinux.contains(e.target)) {
                menuLinux.classList.add('menu-active');
            }
            if (menuR && menuR.contains(e.target)) {
                menuR.classList.add('menu-active');
            }
        });
    }
});

// DOM 元素引用
    const linuxMenuRoot = document.getElementById('linux-menu-root');
    const rMenuRoot = document.getElementById('r-menu-root');
const tabBar = document.getElementById('tab-bar');
const mainContainer = document.getElementById('main-container');
const globalLogBox = document.getElementById('log');
attachLogArchiveLink(globalLogBox, '*');

// 上下文菜单 & 模态框
const contextMenu = document.getElementById('context-menu');
let currentRightClickedPluginId = null;

let contextMenuKeepOpen = false;
let keptCategoryItem = null;
let keptDropdown = null;
let lastRightClickedItem = null;
// Reference to the dynamically-created modal overlay (used by window click handler)
let customModal = null;

// 聚焦问题。
(function _initInertGuard() {
    // 这些元素永远不应被 inert — 即使 dialog 正在打开
    const NEVER_INERT_IDS = new Set(['main-container', 'tab-bar-container', 'top-nav']);
    const hasOpenDialog = () => !!document.querySelector('dialog[open]');

    function removeInertFrom(el) {
        el.removeAttribute('inert');
        el.removeAttribute('aria-hidden');
    }

    function cleanStaleInert() {
        // 始终保护关键容器 — 无论 dialog 是否打开
        NEVER_INERT_IDS.forEach(id => {
            const el = document.getElementById(id);
            if (el && el.hasAttribute('inert')) {
                removeInertFrom(el);
            }
        });
        // 如果没有 dialog 打开，清理所有残留 inert
        if (!hasOpenDialog()) {
            document.querySelectorAll('[inert]').forEach(el => {
                el.removeAttribute('inert');
            });
            document.querySelectorAll('[aria-hidden="true"]').forEach(el => {
                if (!el.closest('dialog[open]')) el.removeAttribute('aria-hidden');
            });
        }
    }
    // 窗口回焦时清理
    window.addEventListener('focus', cleanStaleInert);
    // 鼠标按下时清理 (capture phase，在 inert 阻止事件之前)
    document.addEventListener('mousedown', cleanStaleInert, true);
    // MutationObserver 实时拦截 — 关键容器 inert 立即移除
    const obs = new MutationObserver((muts) => {
        for (const m of muts) {
            if (m.type === 'attributes' && m.attributeName === 'inert' && m.target.hasAttribute('inert')) {
                // 关键容器：立即移除 inert，不管 dialog 状态
                if (NEVER_INERT_IDS.has(m.target.id)) {
                    m.target.removeAttribute('inert');
                    continue;
                }
                // 其他元素：仅在没有 dialog 打开时移除
                if (!hasOpenDialog()) {
                    m.target.removeAttribute('inert');
                }
            }
        }
    });
    // 直接监控 body subtree，避免重复注册 observer
    obs.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['inert'] });
    // 启动后立即清理一次
    cleanStaleInert();

    // 全局监听 dialog close 事件 — 任何对话框关闭后立即清理 inert
    document.addEventListener('close', () => {
        requestAnimationFrame(() => {
            ['main-container', 'tab-bar-container', 'top-nav'].forEach(id => {
                const el = document.getElementById(id);
                if (el) { el.removeAttribute('inert'); el.removeAttribute('aria-hidden'); }
            });
            // 清理无 [open] 的残留 dialog 节点
            document.querySelectorAll('dialog:not([open]):not(.r-image-install-dialog-minimized)').forEach(d => {
                if (!d.closest('#main-container')) { try { d.remove(); } catch(e){} }
            });
        });
    }, true);
})();

function restoreWebContentsFocus(reason) {
    try {
        if (document.visibilityState !== 'visible') return;
        ipcRenderer.send('force-webcontents-focus', reason || 'renderer');
    } catch (e) {}
}

let __focusRestoreRaf = 0;
let __focusRestoreTimer = null;
let __lastImmediateFocusRestoreAt = 0;

function scheduleWebContentsFocusRestore(reason) {
    const tag = reason || 'renderer';
    const now = Date.now();

    // 立即恢复（节流），保证关键交互仍及时
    if (now - __lastImmediateFocusRestoreAt > 120) {
        restoreWebContentsFocus(tag);
        __lastImmediateFocusRestoreAt = now;
    }

    // 合并重复触发，减少 IPC 风暴
    if (__focusRestoreRaf) cancelAnimationFrame(__focusRestoreRaf);
    __focusRestoreRaf = requestAnimationFrame(() => {
        __focusRestoreRaf = 0;
        restoreWebContentsFocus(`${tag}:raf`);
    });

    if (__focusRestoreTimer) clearTimeout(__focusRestoreTimer);
    __focusRestoreTimer = setTimeout(() => {
        __focusRestoreTimer = null;
        restoreWebContentsFocus(`${tag}:t120`);
    }, 120);
}

// Bind nav buttons
const _menuInstall = document.getElementById('menu-install-plugin');
if (_menuInstall) _menuInstall.onclick = () => openInstallTab();
const _menuPluginStore = document.getElementById('menu-plugin-store');
if (_menuPluginStore) _menuPluginStore.onclick = () => openPluginStoreTab();
const _menuMarketplace = document.getElementById('menu-marketplace');
let marketplaceReviewNotice = null;
if (_menuMarketplace) {
    _menuMarketplace.onclick = () => marketplace.open({ ipc: ipcRenderer, tabs, createTabFrame, switchTab,
        language: () => currentLang, refreshPlugins: () => init(),
        openStorePlugin: openPluginStoreTab,
        finishInstallLog: (panel, result, box) => finishAutoCloseInstallLog(panel, result, box),
        prepareSession: async () => { await _ghRestoreSharedSession(); await _ghSyncMarketSession().catch(() => {}); },
        onAccount: account => _ghSetUser({ ..._ghGetUser(), ...account }),
        githubLogout: () => _ghClearAuth(),
        githubLogin: async () => !!(await ghEnsureAuth()) });
    _menuMarketplace.onkeydown = event => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); _menuMarketplace.click(); }
    };
}
const menuWorkflow = document.getElementById('menu-workflow');
if(menuWorkflow) menuWorkflow.onclick = () => openWorkflowTab();
const _menuCommunity = document.getElementById('menu-community');
if (_menuCommunity) _menuCommunity.onclick = () => openCommunityTab();
const _menuDocker = document.getElementById('menu-docker-images');
if (_menuDocker) _menuDocker.onclick = () => openDockerImagesTab();
const _menuRPkgs = document.getElementById('menu-r-packages');
if (_menuRPkgs) _menuRPkgs.onclick = () => openRPackagesTab();
const _menuOnlineSearch = document.getElementById('menu-online-search');
if (_menuOnlineSearch) _menuOnlineSearch.onclick = () => {
    if (typeof window.openBrowserTab === 'function') window.openBrowserTab();
};

// ==========================================
// 2. 日志系统
// ==========================================
function createLogEntryNode(line, timestamp) {
    const d = timestamp || new Date().toLocaleTimeString();
    const cleanLine = String(line || '').replace(/[\r\n]+$/, '');
    const div = document.createElement('div');
    div.className = 'log-entry';
    div.__logPlainText = `[${d}] ${cleanLine}`;

    let levelClass = 'level-system';
    const isPullProgress = /Pull (progress|status|complete)|Pulling image|WSL pull/i.test(cleanLine);
    const isDebugLine = cleanLine.includes('[DEBUG]') || cleanLine.startsWith('[DEBUG]');
    const isCmdLine = cleanLine.includes('[CMD]');
    if (isCmdLine) levelClass = 'level-tool';
    else if (cleanLine.includes('[ERROR]') || (!isDebugLine && cleanLine.includes('Error:')) || cleanLine.includes('FAILED')) levelClass = 'level-error';
    else if (cleanLine.includes('[Linux]') || cleanLine.includes('[R]')) levelClass = 'level-tool';
    else if (cleanLine.includes('[USER]')) levelClass = 'level-user';
    else if (isPullProgress) levelClass = 'level-pull-progress';
    else if (cleanLine.includes('[SYSTEM]')) levelClass = 'level-system';
    else if (isDebugLine) levelClass = 'level-debug';
    else if (cleanLine.includes('✅') || /\bSuccess\b/i.test(cleanLine) || /\b成功\b/.test(cleanLine)) levelClass = 'level-success';

    const timeSpan = document.createElement('span');
    timeSpan.className = 'log-entry-time';
    timeSpan.textContent = `[${d}]`;

    const contentSpan = document.createElement('span');
    contentSpan.className = levelClass;
    contentSpan.textContent = cleanLine;

    div.appendChild(timeSpan);
    div.appendChild(contentSpan);
    return div;
}

function cloneLogEntryNode(node) {
    const cloned = node.cloneNode(true);
    if (node.__logPlainText) cloned.__logPlainText = node.__logPlainText;
    return cloned;
}

const LOG_COMPACT_THRESHOLD = 1200;
const LOG_COMPACT_BATCH = 800;
const pendingLogCompactionBoxes = new WeakSet();
const pendingLogScrollTargets = new WeakSet();

function scheduleLogScrollToBottom(box) {
    if (!box || pendingLogScrollTargets.has(box)) return;
    pendingLogScrollTargets.add(box);
    const run = () => {
        pendingLogScrollTargets.delete(box);
        box.scrollTop = box.scrollHeight;
    };
    if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(run);
    } else {
        setTimeout(run, 0);
    }
}

function appendLogNodeToBox(box, node) {
    if (!box || !node) return;
    box.appendChild(node);
    if (node.dataset.archivedRunId) {
        const archived = box._archivedLogNodes || (box._archivedLogNodes = []);
        archived.push(node);
        while (archived.length > LOG_COMPACT_THRESHOLD) archived.shift().remove();
    }
    scheduleLogCompaction(box);
    scheduleLogScrollToBottom(box);
}

function appendLogNodesToBox(box, nodes) {
    if (!box || !nodes || !nodes.length) return;
    if (nodes.length === 1) {
        appendLogNodeToBox(box, nodes[0]);
        return;
    }
    const frag = document.createDocumentFragment();
    let archived = null;
    for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i];
        if (!node) continue;
        frag.appendChild(node);
        if (node.dataset && node.dataset.archivedRunId) {
            if (!archived) archived = box._archivedLogNodes || (box._archivedLogNodes = []);
            archived.push(node);
        }
    }
    if (!frag.childNodes.length) return;
    box.appendChild(frag);
    if (archived) {
        while (archived.length > LOG_COMPACT_THRESHOLD) archived.shift().remove();
    }
    scheduleLogCompaction(box);
    scheduleLogScrollToBottom(box);
}

function getLogNodeText(node) {
    if (!node) return '';
    return node.__logPlainText || node.textContent || '';
}

function scheduleLogCompaction(box) {
    if (!box || box.childElementCount <= LOG_COMPACT_THRESHOLD || pendingLogCompactionBoxes.has(box)) return;
    pendingLogCompactionBoxes.add(box);
    const run = () => {
        pendingLogCompactionBoxes.delete(box);
        compactOldLogNodes(box);
    };
    if (typeof requestIdleCallback === 'function') {
        requestIdleCallback(run, { timeout: 500 });
    } else {
        setTimeout(run, 0);
    }
}

function compactOldLogNodes(box) {
    if (!box || box.childElementCount <= LOG_COMPACT_THRESHOLD) return;
    const compactable = [];
    for (const child of box.children) {
        if (child.classList && child.classList.contains('log-entry') && !child.classList.contains('log-chunk') && !child.dataset.archivedRunId) {
            compactable.push(child);
            if (compactable.length >= LOG_COMPACT_BATCH) break;
        }
    }
    if (compactable.length < LOG_COMPACT_BATCH) return;

    const chunkText = compactable.map(getLogNodeText).filter(Boolean).join('\n');
    if (!chunkText) return;

    const first = compactable[0];
    const chunk = document.createElement('div');
    chunk.className = 'log-entry log-chunk';
    chunk.textContent = chunkText;
    box.insertBefore(chunk, first);
    compactable.forEach(el => el.remove());
    if (box.childElementCount > LOG_COMPACT_THRESHOLD) {
        scheduleLogCompaction(box);
    }
}

function appendStructuredLogLine(line, runId, tabId) {
    if (!String(line || '').trim()) return;
    const node = createLogEntryNode(line);
    node.dataset.archivedRunId = runId;
    attachLogArchiveLink(globalLogBox, '*');
    appendLogNodeToBox(globalLogBox, cloneLogEntryNode(node));
    const targetTabId = tabId || runLogTargets.get(String(runId || ''));
    if (targetTabId && tabs[targetTabId] && tabs[targetTabId].logUI) {
        attachLogArchiveLink(tabs[targetTabId].logUI, runId);
        appendLogNodeToBox(tabs[targetTabId].logUI, node);
    }
}

function appendStructuredLogLines(lines, runId, tabId) {
    if (!lines || !lines.length) return;
    const nodes = [];
    const globalNodes = globalLogBox ? [] : null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!String(line || '').trim()) continue;
        const node = createLogEntryNode(line);
        node.dataset.archivedRunId = runId;
        nodes.push(node);
        if (globalNodes) globalNodes.push(cloneLogEntryNode(node));
    }
    if (!nodes.length) return;
    if (globalLogBox && globalNodes) {
        attachLogArchiveLink(globalLogBox, '*');
        appendLogNodesToBox(globalLogBox, globalNodes);
    }
    const targetTabId = tabId || runLogTargets.get(String(runId || ''));
    if (targetTabId && tabs[targetTabId] && tabs[targetTabId].logUI) {
        attachLogArchiveLink(tabs[targetTabId].logUI, runId);
        appendLogNodesToBox(tabs[targetTabId].logUI, nodes);
    }
}

function log(msg) {
    const lines = String(msg || '').split(/\r?\n/).filter(l => l.trim().length > 0);
    if (!lines.length) return;
    const timestamp = new Date().toLocaleTimeString();
    const batches = new Map();
    const queueNode = (box, node) => {
        if (!box || !node) return;
        let list = batches.get(box);
        if (!list) {
            list = [];
            batches.set(box, list);
        }
        list.push(node);
    };

    // Group log nodes by target box and insert synchronously via DocumentFragment
    lines.forEach(ln => {
        const parsed = parseRunTaggedLine(ln);
        const structuredStreamActive = parsed.runId && runLogStreams.has(parsed.runId);
        if (structuredStreamActive) return;
        const node = createLogEntryNode(parsed.cleanLine, timestamp);
        if (globalLogBox) {
            queueNode(globalLogBox, cloneLogEntryNode(node));
        }
        if (!parsed.runId && window.__pluginStoreInstallLogUI && parsed.cleanLine.includes('[PLUGIN-UPDATE]')) {
            queueNode(window.__pluginStoreInstallLogUI, cloneLogEntryNode(node));
            if (activeTabId === 'sys-plugin-store') return;
        }
        let targetLogUI = null;
        if (parsed.runId) {
            const targetTabId = runLogTargets.get(parsed.runId);
            if (targetTabId && tabs[targetTabId] && tabs[targetTabId].logUI) {
                targetLogUI = tabs[targetTabId].logUI;
            } else if (targetTabId) {
                runLogTargets.delete(parsed.runId);
            }
        }
        const isBackendToolLine = (!parsed.runId) && (parsed.cleanLine.startsWith('[R] [SYSTEM]') || parsed.cleanLine.startsWith('[Linux] [SYSTEM]'));
        const isBackendAccessLine = (!parsed.runId) && (
            /\bHTTP\/1\.[01]"\s+\d{3}\b/.test(parsed.cleanLine) ||
            /^\d{1,3}(?:\.\d{1,3}){3}\s+-\s+-\s+\[[^\]]+\]\s+"(?:GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD)\s+/i.test(parsed.cleanLine)
        );
        if (targetLogUI && !structuredStreamActive) {
            queueNode(targetLogUI, node);
        } else if (!structuredStreamActive && !isBackendToolLine && !isBackendAccessLine && activeTabId && tabs[activeTabId] && tabs[activeTabId].logUI) {
            queueNode(tabs[activeTabId].logUI, node);
        }
    });

    batches.forEach((nodes, box) => appendLogNodesToBox(box, nodes));
}

// small helper to avoid XSS when injecting log content
function escapeHtml(str) {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

// Show the members of a grouped input first. Each member then opens the
// same file preview used by workflow outputs and ordinary input chips.
function showFileGroupPreview(files, groupName) {
    const members = Array.from(new Set((files || []).filter(Boolean)));
    if (members.length === 0) return;

    const overlay = document.createElement('div');
    overlay.className = 'wf-preview-overlay';
    const win = document.createElement('div');
    win.className = 'wf-preview-window wf-group-preview-window';

    const header = document.createElement('div');
    header.className = 'wf-preview-header';
    const title = document.createElement('span');
    title.className = 'wf-group-preview-title';
    title.innerHTML = `<i class="fas fa-link"></i><span>${escapeHtml(groupName || (currentLang === 'zh' ? '文件组合' : 'File group'))}</span><small>${members.length} ${currentLang === 'zh' ? '个文件' : 'files'}</small>`;
    const closeBtn = document.createElement('button');
    closeBtn.className = 'wf-preview-close';
    closeBtn.innerHTML = '×';
    header.appendChild(title);
    header.appendChild(closeBtn);

    const body = document.createElement('div');
    body.className = 'wf-preview-body wf-group-preview-body';
    members.forEach((filePath, index) => {
        const fileName = path.basename(filePath);
        const row = document.createElement('div');
        row.className = 'wf-group-preview-file';
        row.title = filePath;
        const number = document.createElement('span');
        number.className = 'wf-group-preview-index';
        number.textContent = String(index + 1);
        const name = document.createElement('span');
        name.className = 'wf-group-preview-name';
        name.textContent = fileName;
        const eye = document.createElement('button');
        eye.className = 'wf-group-preview-eye';
        eye.title = currentLang === 'zh' ? `预览 ${fileName}` : `Preview ${fileName}`;
        eye.innerHTML = '<i class="fas fa-eye"></i>';
        eye.onclick = (e) => { e.stopPropagation(); showFilePreview(filePath, fileName); };
        row.ondblclick = () => showFilePreview(filePath, fileName);
        row.appendChild(number);
        row.appendChild(name);
        row.appendChild(eye);
        body.appendChild(row);
    });

    win.appendChild(header);
    win.appendChild(body);
    overlay.appendChild(win);
    const closeGroupPreview = () => {
        overlay.remove();
        document.removeEventListener('keydown', escHandler);
    };
    closeBtn.onclick = closeGroupPreview;
    overlay.onclick = (e) => { if (e.target === overlay) closeGroupPreview(); };
    const escHandler = (e) => {
        if (e.key === 'Escape' && overlay.isConnected) {
            closeGroupPreview();
        }
    };
    document.addEventListener('keydown', escHandler);
    document.body.appendChild(overlay);
}

// File preview function — optimized for long data, images, PDFs, and text files
function showFilePreview(filePath, fileName) {
    const ext = (fileName.split('.').pop() || '').toLowerCase();
    // Determine multi-dot extensions like .fq.gz, .summary.txt
    const lowerName = fileName.toLowerCase();
    const isImage = ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'tiff', 'tif', 'ico', 'svg'].includes(ext);
    const isSvg = ext === 'svg';
    const isPdf = ext === 'pdf';
    const isSpreadsheet = ['xlsx', 'xls'].includes(ext);
    const isTable = ['csv', 'tsv', 'tab'].includes(ext) || isSpreadsheet;
    const isHtml = ['html', 'htm'].includes(ext);
    const isSpecial = /\.(tiff?|pdb|cif|mmcif|sdf|mol2|xyz|bam|cram|bcf|bw|bigwig|bb|bigbed)$/i.test(fileName);
    const isBinary = ['bam', 'bai', 'gz', 'zip', 'tar', 'rar', '7z', 'exe', 'dll', 'so', 'o', 'pyc', 'class', 'ht2'].includes(ext);

    // For images — native in-app preview (same as R tool image viewer)
    if (isImage && !isSpecial) {
        const imgOverlay = document.createElement('div');
        imgOverlay.className = 'r-viewer-overlay';
        const imgUrl = require('url').pathToFileURL(filePath).href;
        imgOverlay.innerHTML = `
            <div class="r-viewer-window">
                <div class="r-viewer-header">
                    <span><i class="fas fa-image"></i> ${escapeHtml(fileName)}</span>
                    <button class="r-viewer-close"><i class="fas fa-times"></i></button>
                </div>
                <div class="r-viewer-body r-viewer-img-body">
                    <img class="r-viewer-zoomable-img" />
                </div>
                <div class="r-viewer-footer">
                    <button class="r-viewer-action-btn" data-action="zoomout"><i class="fas fa-search-minus"></i></button>
                    <span class="r-viewer-zoom-label">100%</span>
                    <button class="r-viewer-action-btn" data-action="zoomin"><i class="fas fa-search-plus"></i></button>
                    <button class="r-viewer-action-btn" data-action="zoomfit"><i class="fas fa-expand"></i> Fit</button>
                    <div style="flex:1"></div>
                    <button class="r-viewer-action-btn" data-action="openext"><i class="fas fa-external-link-alt"></i> ${currentLang==='zh'?'外部打开':'Open Externally'}</button>
                    <button class="r-viewer-action-btn" data-action="download"><i class="fas fa-download"></i> ${currentLang==='zh'?'下载':'Download'}</button>
                </div>
            </div>
        `;
        const imgWin = imgOverlay.querySelector('.r-viewer-window');
        const imgHeader = imgOverlay.querySelector('.r-viewer-header');
        decoratePreviewHeader(imgHeader,filePath,currentLang);
        const img = imgOverlay.querySelector('.r-viewer-zoomable-img');
        queueMicrotask(() => loadPreviewImage(img, filePath, currentLang));
        mountImageZoom(imgOverlay, img);

        imgOverlay.querySelector('.r-viewer-close').onclick = () => imgOverlay.remove();
        imgOverlay.onclick = e => { if (e.target === imgOverlay) imgOverlay.remove(); };
        imgOverlay.querySelector('[data-action="openext"]').onclick = () => {
            try { require('electron').shell.openPath(filePath); } catch(e) { console.warn('openPath failed', e); }
        };
        imgOverlay.querySelector('[data-action="download"]').onclick = () => {
            try {
                const a = document.createElement('a');
                a.href = imgUrl; a.download = fileName; a.click();
            } catch(e) { console.warn('download failed', e); }
        };

        document.body.appendChild(imgOverlay);
        makeWindowDraggable(imgOverlay, imgWin, imgHeader);
        makeWindowResizable(imgWin);
        return;
    }

    // For PDFs — inline preview via iframe (same as R tool PDF viewer)
    if (isPdf) {
        const pdfOverlay = document.createElement('div');
        pdfOverlay.className = 'r-viewer-overlay';
        const pdfUrl = require('url').pathToFileURL(filePath).href;
        pdfOverlay.innerHTML = `
            <div class="r-viewer-window" style="width:85%;max-width:1100px;height:85%;">
                <div class="r-viewer-header">
                    <span><i class="fas fa-file-pdf" style="color:#ef5350;"></i> ${fileName}</span>
                    <button class="r-viewer-close"><i class="fas fa-times"></i></button>
                </div>
                <div class="r-viewer-body r-pdf-body" style="padding:0;background:#e5e7eb;flex:1;overflow:hidden;">
                    <iframe src="${pdfUrl}" style="width:100%;height:100%;border:none;"></iframe>
                </div>
            </div>
        `;
        const pdfWin = pdfOverlay.querySelector('.r-viewer-window');
        const pdfHeader = pdfOverlay.querySelector('.r-viewer-header');
        decoratePreviewHeader(pdfHeader,filePath,currentLang);
        pdfOverlay.querySelector('.r-viewer-close').onclick = () => pdfOverlay.remove();
        pdfOverlay.onclick = e => { if (e.target === pdfOverlay) pdfOverlay.remove(); };
        document.body.appendChild(pdfOverlay);
        makeWindowDraggable(pdfOverlay, pdfWin, pdfHeader);
        makeWindowResizable(pdfWin);
        return;
    }

    const overlay = document.createElement('div');
    overlay.className = 'wf-preview-overlay';
    overlay.onclick = (e) => { if (e.target === overlay) { overlay.remove(); document.removeEventListener('keydown', escHandler); } };
    // Close on Escape key
    const escHandler = (e) => { if (e.key === 'Escape') { overlay.remove(); document.removeEventListener('keydown', escHandler); } };
    document.addEventListener('keydown', escHandler);

    const win = document.createElement('div');
    win.className = 'wf-preview-window';

    const header = document.createElement('div');
    header.className = 'wf-preview-header';

    // Left: icon + filename + optional dims
    const headerLeft = document.createElement('span');
    headerLeft.style.cssText = 'display:flex;align-items:center;gap:8px;overflow:hidden;';
    let fileIcon = 'fa-file-alt';
    if (isSvg) fileIcon = 'fa-image';
    else if (isTable) fileIcon = 'fa-table';
    else if (isHtml) fileIcon = 'fa-code';
    else if (ext === 'docx') fileIcon = 'fa-file-word';
    headerLeft.innerHTML = `<i class="fas ${fileIcon}" style="flex-shrink:0;"></i><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${filePath}">${fileName}</span>${isTable ? '<span class="wf-table-dims" style="color:#90caf9;font-weight:400;flex-shrink:0;margin-left:4px;"></span>' : ''}`;

    // Right: open externally button + close button
    const headerRight = document.createElement('div');
    headerRight.style.cssText = 'display:flex;align-items:center;gap:4px;flex-shrink:0;';

    const openExtBtn = document.createElement('button');
    openExtBtn.className = 'wf-preview-close';
    openExtBtn.innerHTML = '<i class="fas fa-external-link-alt" style="font-size:13px;"></i>';
    openExtBtn.title = currentLang==='zh'?'使用系统应用打开':'Open with system app';
    openExtBtn.onclick = () => { try { require('electron').shell.openPath(filePath); } catch(e) {} };

    const closeBtn = document.createElement('button');
    closeBtn.className = 'wf-preview-close';
    closeBtn.innerHTML = '×';
    closeBtn.onclick = () => { overlay.remove(); document.removeEventListener('keydown', escHandler); };

    headerRight.appendChild(openExtBtn);
    headerRight.appendChild(closeBtn);
    header.appendChild(headerLeft);
    header.appendChild(headerRight);
    decoratePreviewHeader(header,filePath,currentLang);

    const body = document.createElement('div');
    body.className = 'wf-preview-body';

    try {
        if (isSpecial || /\.(zip|tar|tgz|gz)$/i.test(fileName)) {
            mountFilePreview(body,filePath,{kind:'text',lang:currentLang,showExternalOpen:false});
        } else if (isBinary) {
            // Binary file — show info only
            body.innerHTML = `<div style="text-align:center;color:#78909c;padding:60px 20px;">
                <i class="fas fa-file-archive" style="font-size:56px;margin-bottom:16px;color:#90a4ae;"></i>
                <p style="font-size:16px;font-weight:600;margin-bottom:8px;">${currentLang==='zh'?'二进制文件，无法直接预览':'Binary file, cannot preview directly'}</p>
                <p class="wf-binary-size" style="font-size:13px;color:#b0bec5;margin-bottom:16px;">${ext.toUpperCase()}</p>
                <button class="wf-binary-open-btn" style="padding:8px 20px;border:1px solid #1976d2;background:#e3f2fd;color:#1565c0;border-radius:4px;cursor:pointer;font-size:13px;">
                    <i class="fas fa-external-link-alt"></i> ${currentLang==='zh'?'使用系统应用打开':'Open with system app'}
                </button>
            </div>`;
            require('fs').promises.stat(filePath).then(st => {
                const fileSize = Number(st?.size || 0);
                const sizeStr = fileSize > 1048576 ? (fileSize / 1048576).toFixed(1) + ' MB'
                    : fileSize > 1024 ? (fileSize / 1024).toFixed(1) + ' KB' : fileSize + ' B';
                const sizeEl = body.querySelector('.wf-binary-size');
                if (sizeEl) sizeEl.textContent = `${ext.toUpperCase()} · ${sizeStr}`;
            }).catch(() => {});
            const openBinBtn = body.querySelector('.wf-binary-open-btn');
            if (openBinBtn) openBinBtn.onclick = () => require('electron').shell.openPath(filePath).catch(() => {});
        } else if (isHtml) {
                mountHtmlPreview(body, filePath, currentLang, {showExternalOpen:false});
        } else {
            body.style.padding = '0';
            mountFilePreview(body, filePath, {
                    kind: isTable || isSpreadsheet ? 'table' : 'text', lang: currentLang, showExternalOpen:false,
                onDimensions: text => { const dims = headerLeft.querySelector('.wf-table-dims'); if (dims) dims.textContent = text; }
            });
        }
    } catch (e) {
        body.innerHTML = `<div style="text-align:center;color:#e53935;padding:40px;"><i class="fas fa-exclamation-triangle" style="font-size:48px;margin-bottom:12px;"></i><p>${e.message}</p></div>`;
    }

    win.appendChild(header);
    win.appendChild(body);
    overlay.appendChild(win);
    document.body.appendChild(overlay);
}


function createFilePreviewEye(files) {
    const eye = document.createElement('button');
    eye.type = 'button';
    eye.className = 'chip-eye';
    eye.title = currentLang === 'zh' ? '预览文件' : 'Preview file';
    eye.setAttribute('aria-label', eye.title);
    eye.innerHTML = '<i class="fas fa-eye" aria-hidden="true"></i>';
    eye.onclick = event => {
        event.preventDefault();
        event.stopPropagation();
        if (Array.isArray(files)) showFileGroupPreview(files, fileGroupDisplayName(files));
        else showFilePreview(files, path.basename(files));
    };
    return eye;
}

function parseDockerImageSearchTarget(value) {
    const raw = String(value || '').trim();
    if (!raw) return { repository: '', qualifier: '', fullRef: '' };

    const digestAt = raw.indexOf('@');
    if (digestAt > 0) {
        const beforeDigest = raw.slice(0, digestAt);
        const slash = beforeDigest.lastIndexOf('/');
        const colon = beforeDigest.lastIndexOf(':');
        const repositoryEnd = colon > slash ? colon : digestAt;
        return {
            repository: raw.slice(0, repositoryEnd),
            qualifier: raw.slice(repositoryEnd),
            fullRef: raw
        };
    }

    const slash = raw.lastIndexOf('/');
    const colon = raw.lastIndexOf(':');
    if (colon > slash) {
        return {
            repository: raw.slice(0, colon),
            qualifier: raw.slice(colon),
            fullRef: raw
        };
    }
    return { repository: raw, qualifier: '', fullRef: raw };
}

function canonicalDockerHubRepository(value) {
    return String(value || '')
        .trim()
        .replace(/^(docker\.io|index\.docker\.io|registry-1\.docker\.io)\//i, '')
        .replace(/^library\//i, '')
        .toLowerCase();
}

function imageRefForDockerSearchResult(resultName, requestedTarget) {
    const result = parseDockerImageSearchTarget(resultName);
    if (!requestedTarget || !requestedTarget.qualifier) return resultName;
    if (canonicalDockerHubRepository(result.repository) !== canonicalDockerHubRepository(requestedTarget.repository)) {
        return resultName;
    }
    return `${result.repository}${requestedTarget.qualifier}`;
}

// Show a dialog when Docker image pull fails during plugin run
function showDockerPullFailedDialog(imageName) {
    const zh = currentLang === 'zh';
    const dlg = document.createElement('dialog');
    dlg.style.cssText = 'border:none;border-radius:12px;padding:0;background:#fff;box-shadow:0 8px 32px rgba(0,0,0,0.3);z-index:200000;min-width:440px;max-width:560px;';
    dlg.innerHTML = `
        <div style="padding:16px 20px 10px;font-size:16px;font-weight:700;color:#e53935;border-bottom:1px solid #eee;display:flex;align-items:center;gap:8px;">
            <i class="fas fa-exclamation-triangle"></i>
            ${zh ? '镜像拉取失败' : 'Image Pull Failed'}
        </div>
        <div style="padding:16px 20px;line-height:1.8;font-size:14px;color:#333;">
            <p>${zh ? '运行该工具需要以下容器镜像，但自动拉取失败：' : 'This tool requires the following container image, but auto-pull failed:'}</p>
            <div style="display:flex;align-items:center;gap:8px;margin:10px 0;padding:10px 14px;background:#f5f5f5;border-radius:8px;font-family:Consolas,monospace;font-size:13px;word-break:break-all;">
                <i class="fas fa-cube" style="color:#1976d2;font-size:16px;"></i>
                <span class="dlg-image-name" style="flex:1;">${escapeHtml(imageName)}</span>
                <button class="dlg-copy-btn" style="padding:4px 10px;border:1px solid #ccc;border-radius:4px;background:#fff;cursor:pointer;font-size:12px;white-space:nowrap;" title="${zh ? '复制' : 'Copy'}"><i class="fas fa-copy"></i> ${zh ? '复制' : 'Copy'}</button>
            </div>
            <p style="color:#666;font-size:13px;">${zh ? '请前往 <b>镜像管理</b> 手动搜索并拉取该镜像，然后重新运行工具。' : 'Please go to <b>Image Manager</b> to manually search and pull this image, then re-run the tool.'}</p>
        </div>
        <div style="padding:10px 20px 16px;display:flex;justify-content:flex-end;gap:10px;">
            <button class="dlg-goto" style="padding:8px 18px;border-radius:6px;border:none;background:#1976d2;color:#fff;cursor:pointer;font-size:13px;font-weight:600;"><i class="fas fa-cube" style="margin-right:4px;"></i>${zh ? '前往镜像管理' : 'Go to Image Manager'}</button>
            <button class="dlg-close" style="padding:8px 18px;border-radius:6px;border:1px solid #ccc;background:#f5f5f5;cursor:pointer;font-size:13px;">${zh ? '关闭' : 'Close'}</button>
        </div>
    `;
    const closeBtn = dlg.querySelector('.dlg-close');
    const gotoBtn = dlg.querySelector('.dlg-goto');
    const copyBtn = dlg.querySelector('.dlg-copy-btn');
    const closeDlg = () => { try{dlg.close();}catch(e){} try{dlg.remove();}catch(e){} };
    closeBtn.onclick = closeDlg;
    gotoBtn.onclick = () => {
        closeDlg();
        // Open the Docker image manager tab, then auto-search the image
        const dockerBtn = document.getElementById('menu-docker-images');
        if (dockerBtn) dockerBtn.click();
        // Wait for the tab DOM to render, then fill and trigger search
        setTimeout(() => {
            const dockerView = document.getElementById('view-sys-docker');
            if (!dockerView) return;
            const searchInput = dockerView.querySelector('.docker-search-input');
            const searchBtn = dockerView.querySelector('.docker-search-btn');
            if (searchInput) {
                searchInput.value = imageName;
                searchInput.focus();
                if (searchBtn) searchBtn.click();
            }
        }, 300);
    };
    copyBtn.onclick = () => {
        navigator.clipboard.writeText(imageName).then(() => {
            copyBtn.innerHTML = `<i class="fas fa-check"></i> ${zh ? '已复制' : 'Copied'}`;
            setTimeout(() => { copyBtn.innerHTML = `<i class="fas fa-copy"></i> ${zh ? '复制' : 'Copy'}`; }, 1500);
        });
    };
    dlg.oncancel = e => { e.preventDefault(); closeDlg(); };
    document.body.appendChild(dlg);
    dlg.showModal();
}

// Show dialog when R Docker image is not installed — guides user to Image Manager
function showRImageInstallDialog(imageName, onInstalled) {
    const zh = currentLang === 'zh';
    const dlg = document.createElement('dialog');
    dlg.className = 'image-install-dialog r-environment-dialog';
    dlg.setAttribute('aria-label', zh ? '内置 R 环境' : 'Built-in R environment');
    dlg.innerHTML = `<div class="image-install-header">
        <div><i class="fab fa-r-project"></i> ${zh ? '内置 R 环境' : 'Built-in R environment'}</div>
        <button class="image-install-close close" aria-label="${zh ? '关闭' : 'Close'}">×</button>
        </div><div class="image-install-body">
        <section class="image-install-section">
            <div class="image-install-section-title"><i class="fas fa-lock"></i> ${zh ? '固定运行环境' : 'Fixed runtime'}</div>
            <div class="r-environment-version"></div>
            <p class="image-install-help">${zh ? 'R 运行环境随软件安装，保持固定版本，无需另行下载或构建镜像。' : 'R is installed with the app at a fixed version. No separate image download or build is needed.'}</p>
            <div class="image-install-status" role="status" aria-live="polite">${zh ? '正在读取状态…' : 'Reading status…'}</div>
        </section>
        <section class="image-install-section r-environment-repair" hidden>
            <div class="image-install-section-title"><i class="fas fa-tools"></i> ${zh ? '修复说明' : 'Repair guidance'}</div>
            <p class="image-install-help r-storage-repair" hidden>${zh ? '旧 WSL 虚拟磁盘或存储路径丢失。请先从旧安装目录或备份恢复原数据，保留 .primigenius-preserved 目录；不要重置环境或注销 WSL。恢复后在“运行环境管理”中启动运行环境，再点击“重新检查”。重新安装 R 不能恢复已删除的虚拟磁盘。' : 'The registered WSL disk or storage path is missing. Restore the original data from the old installation or backup and keep .primigenius-preserved. Do not reset or unregister WSL. Start the runtime in Runtime management after restoration, then select Check again. Reinstalling R cannot recover a deleted virtual disk.'}</p>
            <p class="image-install-help">${zh ? '若内置资源缺失或损坏，请运行包含匹配 R 环境的安装包修复，再点击“重新检查”。无需与当前软件版本相同，系统会核对环境标识和校验和。已有包库和分析数据会保留。' : 'If bundled resources are missing or damaged, repair with an installer containing the matching R environment, then select “Check again”. The app version may differ; environment identity and checksums are verified. Existing packages and analysis data are preserved.'}</p>
            <p class="image-install-help">${zh ? '若提示已有 R 包不兼容，需要处理对应包；重复导入相同环境不会修复包依赖。' : 'If an existing R package is incompatible, address that package. Reimporting the same environment cannot repair package dependencies.'}</p>
        </section>
        <div class="r-environment-actions"><button class="image-install-action retry" hidden>${zh ? '重新检查' : 'Check again'}</button>
        <button class="image-install-action cleanup" hidden>${zh ? '清理旧环境' : 'Remove previous environment'}</button></div>
        </div>`;
    const status = dlg.querySelector('[role="status"]');
    let timer = null;
    async function update() {
        try {
            const result = await fetchRRuntimeStatus();
            if (!dlg.isConnected) return;
            const phases = {waiting:'等待运行环境',checking:'检查已有环境','validating-existing':'验证已有环境','verifying-archive':'校验离线资源',importing:'导入内置环境',validating:'验证兼容性',ready:'就绪','saving-recovery':'正在保存离线恢复资源'};
            const phasesEn = {waiting:'Waiting for runtime',checking:'Checking environment','validating-existing':'Validating environment','verifying-archive':'Verifying offline resources',importing:'Importing environment',validating:'Validating compatibility',ready:'Ready'};
            const needsAttention = result.runtime_state === 'attention';
            status.classList.toggle('is-error', needsAttention);
            status.textContent = result.ready ? (zh ? '已就绪，可直接运行 R 分析。' : 'Ready to run R analyses.')
                : result.preparation?.error || (zh ? phases : phasesEn)[result.preparation?.phase] || result.message || result.runtime_state;
            dlg.querySelector('.r-environment-version').textContent = result.version ? `R ${result.version}` : '';
            dlg.querySelector('.r-environment-repair').hidden = !needsAttention;
            const storageMissing = desktopRuntimeState?.storage_missing || result.preparation?.phase === 'engine-storage-missing';
            const storageHelp = dlg.querySelector('.r-storage-repair');
            storageHelp.hidden = !storageMissing;
            dlg.querySelectorAll('.r-environment-repair .image-install-help').forEach(element => {
                if (element !== storageHelp) element.hidden = !!storageMissing;
            });
            dlg.querySelector('.cleanup').hidden = !result.ready || !result.preparation?.previous_image_id;
            dlg.querySelector('.retry').hidden = result.runtime_state !== 'attention';
            if (result.preparation?.phase === 'removed') {
                status.textContent = zh ? 'R 环境已删除，可使用本地恢复资源重新启用。' : 'R environment was removed. A local recovery archive is available.';
                dlg.querySelector('.retry').textContent = zh ? '恢复环境' : 'Restore environment';
            }
            if (result.ready) {
                notifyStatusChanged('r-runtime', 'r-packages');
                if (onInstalled) await onInstalled();
                return;
            }
            if (dlg.isConnected && result.runtime_state !== 'attention') timer = setTimeout(update, 1500);
        } catch (error) {
            status.classList.add('is-error');
            status.textContent = zh ? '无法读取运行状态，请检查后端连接后重试。' : 'Unable to read runtime status. Check the backend connection and try again.';
            dlg.querySelector('.retry').hidden = false;
        }
    }
    dlg.querySelector('.retry').onclick = async () => {
        clearTimeout(timer);
        const retry = dlg.querySelector('.retry');
        retry.disabled = true;
        try {
            const response = await fetch(auxApiUrl('/r/prepare-runtime'), {method:'POST'});
            if (!response.ok) throw new Error(zh ? '重新检查失败，请稍后重试。' : 'Check failed. Please try again.');
            notifyStatusChanged('r-runtime');
            await update();
        }
        catch (error) { status.textContent = String(error); }
        finally { retry.disabled = false; }
    };
    dlg.querySelector('.cleanup').onclick = async () => {
        if (!confirm(zh ? '删除未使用的旧 R 环境？旧包库和分析数据会保留，但该环境将不能用于回退。' : 'Remove the unused previous R environment? Packages and analysis data are preserved, but this environment will no longer be available for rollback.')) return;
        try {
            const response = await fetch(auxApiUrl('/r/cleanup-previous-runtime'), {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({confirmed:true})});
            const result = await response.json();
            if (result.status !== 'success') throw new Error(result.message);
            await update();
        } catch (error) {status.textContent = String(error);}
    };
    dlg.querySelector('.close').onclick = () => dlg.close();
    dlg.addEventListener('close', () => { clearTimeout(timer); dlg.remove(); });
    document.body.appendChild(dlg); dlg.showModal(); update();
}

ipcRenderer.on('sys-log', (_event, msg) => {
    const text = String(msg || '');
    if (!text.trim()) return;
    if (!AUX_API_BASE && /(\[ERROR\]|\[WATCHDOG\]|\[FATAL\])/i.test(text)) {
        log(text);
        return;
    }
    archiveSystemLog('Desktop', text);
});

// ---- Handle webview new-tab requests from main process ----
ipcRenderer.on('webview-new-tab', (event, url) => {
    // Find the active browser tab and add a new inner tab
    const browserTab = Object.values(tabs).find(t => t.type === 'browser' && t.addInnerTab);
    if (browserTab) {
        switchTab(browserTab.id);
        browserTab.addInnerTab(url);
    } else {
        // No browser tab open yet; open one with this URL
        if (typeof window.openBrowserTab === 'function') {
            window.openBrowserTab(url);
        }
    }
});

// ---- Auto-Update Progress UI ----
(function initUpdateUI() {
    const zh = () => currentLang === 'zh';
    const badge = document.getElementById('update-new-badge');
    let pendingUpdate = null;
    let updateDownloadInProgress = false;

    function isLikelyImageUrl(url) {
        if (!url) return false;
        return /\.(png|jpe?g|gif|webp|svg)(\?.*)?$/i.test(url) || /githubusercontent\.com/i.test(url);
    }

    function htmlReleaseNotesToMarkdown(html) {
        const root = document.createElement('div');
        root.innerHTML = html;

        const walk = (node) => {
            if (!node) return '';
            if (node.nodeType === Node.TEXT_NODE) return node.textContent || '';
            if (node.nodeType !== Node.ELEMENT_NODE) return '';
            const tag = node.tagName.toLowerCase();
            const children = Array.from(node.childNodes || []).map(walk).join('');

            if (/^h[1-6]$/.test(tag)) {
                const level = Number(tag[1]);
                return `\n${'#'.repeat(level)} ${children.trim()}\n`;
            }
            if (tag === 'p') return `${children.trim()}\n`;
            if (tag === 'br') return '\n';
            if (tag === 'strong' || tag === 'b') return `**${children}**`;
            if (tag === 'em' || tag === 'i') return `*${children}*`;
            if (tag === 'code') return `\`${children}\``;
            if (tag === 'pre') return `\n\`\`\`\n${node.textContent || ''}\n\`\`\`\n`;
            if (tag === 'img') {
                const src = node.getAttribute('src') || '';
                const alt = node.getAttribute('alt') || 'image';
                return src ? `![${alt}](${src})` : '';
            }
            if (tag === 'a') {
                const href = node.getAttribute('href') || '#';
                if (isLikelyImageUrl(href)) {
                    return `![image](${href})`;
                }
                const text = (children || href).trim();
                return `[${text}](${href})`;
            }
            if (tag === 'li') return `- ${children.trim()}\n`;
            if (tag === 'ul' || tag === 'ol') return `\n${children}\n`;
            return children;
        };

        return walk(root).replace(/\n{3,}/g, '\n\n').trim();
    }

    function normalizeReleaseNotes(raw) {
        const input = String(raw || '').trim();
        if (!input) return '';
        if (/<\/?[a-z][\s\S]*>/i.test(input)) {
            return htmlReleaseNotesToMarkdown(input);
        }
        return input;
    }

    function showUpdateAvailableDialog(info) {
        if (!info) return;
        const dialogEl = document.createElement('dialog');
        const notesMd = normalizeReleaseNotes(info.releaseNotes || '');
        const notesHtml = notesMd ? renderMarkdown(notesMd) : `<p>${zh() ? '本次版本未提供更新日志。' : 'No release notes provided.'}</p>`;
        dialogEl.style.cssText = 'border:none;border-radius:12px;padding:0;background:#fff;box-shadow:0 8px 32px rgba(0,0,0,0.3);z-index:200000;min-width:520px;max-width:760px;';
        dialogEl.innerHTML = `
            <div style="padding:16px 20px 10px;font-size:16px;font-weight:700;color:#1565c0;border-bottom:1px solid #eee;display:flex;align-items:center;gap:8px;">
                <i class="fas fa-circle-info"></i>
                ${zh() ? 'PrimiGenius 更新可用' : 'PrimiGenius Update Available'}
            </div>
            <div style="padding:14px 20px 6px;color:#263238;">
                <div style="font-size:22px;font-weight:700;line-height:1.35;color:#0d47a1;margin-bottom:4px;">${zh() ? '发现新版本' : 'New Version'} v${escapeHtml(info.version || '?')}（${zh() ? '当前' : 'Current'} v${escapeHtml(info.currentVersion || '?')}）</div>
                <div style="font-size:15px;font-weight:700;line-height:1.35;margin-top:2px;">${zh() ? '更新日志：' : 'Release Notes:'}</div>
                <div class="update-notes">${notesHtml}</div>
            </div>
            <div style="padding:10px 20px 16px;display:flex;justify-content:flex-end;gap:10px;">
                <button class="update-later" style="padding:8px 18px;border-radius:6px;border:1px solid #ccc;background:#f5f5f5;cursor:pointer;font-size:13px;">${zh() ? '稍后提醒' : 'Later'}</button>
                <button class="update-download" style="padding:8px 18px;border-radius:6px;border:none;background:#1976d2;color:#fff;font-size:13px;font-weight:600;">${zh() ? '下载更新' : 'Download Update'}</button>
            </div>
        `;

        const notesEl = dialogEl.querySelector('.update-notes');
        const openUpdateNotesLink = (event) => {
            if (event.type === 'auxclick' && event.button !== 1) return;
            const link = event.target.closest('a[href]');
            if (!link) return;

            event.preventDefault();
            if (link.protocol !== 'http:' && link.protocol !== 'https:') return;

            require('electron').shell.openExternal(link.href).catch(error => {
                log(`[UPDATE] 打开外部链接失败: ${error.message || error}`);
            });
        };
        notesEl.addEventListener('click', openUpdateNotesLink);
        notesEl.addEventListener('auxclick', openUpdateNotesLink);

        const closeDlg = () => {
            try { dialogEl.close(); } catch (e) {}
            try { dialogEl.remove(); } catch (e) {}
        };
        dialogEl.querySelector('.update-later').onclick = closeDlg;
        const downloadButton = dialogEl.querySelector('.update-download');
        downloadButton.disabled = updateDownloadInProgress;
        downloadButton.onclick = async () => {
            if (updateDownloadInProgress) return;
            updateDownloadInProgress = true;
            closeDlg();
            showDownloadProgress();
            try {
                const ret = await ipcRenderer.invoke('update-download-request');
                if (ret && ret.ok === false) {
                    throw new Error(ret.reason || (zh() ? '下载失败' : 'Download failed'));
                }
            } catch (e) {
                log(`[UPDATE] 下载失败: ${e.message || e}`);
                statusEl.textContent = zh() ? '下载更新失败' : 'Update download failed';
                detailEl.textContent = zh() ? '点击 NEW 可重试。' : 'Click NEW to retry.';
                overlayHideTimer = setTimeout(() => { overlay.style.display = 'none'; }, 5000);
            } finally {
                updateDownloadInProgress = false;
                const reopenedButton = document.querySelector('dialog[open] .update-download');
                if (reopenedButton) reopenedButton.disabled = false;
            }
        };
        dialogEl.addEventListener('cancel', (e) => { e.preventDefault(); closeDlg(); });
        document.body.appendChild(dialogEl);
        dialogEl.showModal();
    }

    function showUpdateReadyDialog(info) {
        const dialogEl = document.createElement('dialog');
        dialogEl.style.cssText = 'border:none;border-radius:12px;padding:0;background:#fff;box-shadow:0 8px 32px rgba(0,0,0,0.3);z-index:200000;min-width:440px;max-width:560px;';
        dialogEl.innerHTML = `
            <div style="padding:16px 20px 10px;font-size:16px;font-weight:700;color:#2e7d32;border-bottom:1px solid #eee;display:flex;align-items:center;gap:8px;">
                <i class="fas fa-circle-check"></i>
                ${zh() ? '更新已下载' : 'Update Downloaded'}
            </div>
            <div style="padding:14px 20px 6px;line-height:1.7;color:#263238;">
                <div style="font-size:18px;font-weight:700;color:#1b5e20;margin-bottom:8px;">PrimiGenius v${escapeHtml((info && info.version) || '?')} ${zh() ? '已下载完成' : 'is ready to install'}</div>
                <div>${zh() ? '点击“立即安装”将退出程序并安装更新。' : 'Click Install Now to quit and install the update.'}</div>
            </div>
            <div style="padding:10px 20px 16px;display:flex;justify-content:flex-end;gap:10px;">
                <button class="update-install-later" style="padding:8px 18px;border-radius:6px;border:1px solid #ccc;background:#f5f5f5;cursor:pointer;font-size:13px;">${zh() ? '稍后安装' : 'Later'}</button>
                <button class="update-install-now" style="padding:8px 18px;border-radius:6px;border:none;background:#2e7d32;color:#fff;cursor:pointer;font-size:13px;font-weight:600;">${zh() ? '立即安装' : 'Install Now'}</button>
            </div>
        `;

        const closeDlg = () => {
            try { dialogEl.close(); } catch (e) {}
            try { dialogEl.remove(); } catch (e) {}
        };
        dialogEl.querySelector('.update-install-later').onclick = closeDlg;
        const installButton = dialogEl.querySelector('.update-install-now');
        const messageEl = dialogEl.querySelector('div[style*="font-size:18px"] + div');
        installButton.onclick = async () => {
            installButton.disabled = true;
            installButton.style.cursor = 'wait';
            installButton.style.opacity = '0.75';
            installButton.innerHTML = `<i class="fas fa-spinner fa-spin"></i> ${zh() ? '正在启动安装…' : 'Starting installer…'}`;
            if (messageEl) {
                messageEl.textContent = zh()
                    ? '正在启动安装程序，请在系统提示中确认授权…'
                    : 'Starting the installer. Please approve the system prompt…';
            }
            try {
                const ret = await ipcRenderer.invoke('update-install-request');
                if (ret && ret.ok === false) {
                    throw new Error(ret.reason || (zh() ? '安装启动失败' : 'Failed to start installer'));
                }
                installButton.innerHTML = `<i class="fas fa-circle-check"></i> ${zh() ? '安装程序已启动' : 'Installer started'}`;
                if (messageEl) {
                    messageEl.textContent = zh()
                        ? '安装程序已启动，PrimiGenius 正在退出…'
                        : 'The installer has started. PrimiGenius is closing…';
                }
            } catch (e) {
                log(`[UPDATE] 安装启动失败: ${e.message || e}`);
                installButton.disabled = false;
                installButton.style.cursor = 'pointer';
                installButton.style.opacity = '1';
                installButton.textContent = zh() ? '重试安装' : 'Retry';
                if (messageEl) {
                    messageEl.textContent = `${zh() ? '无法启动安装程序：' : 'Could not start installer: '}${e.message || e}`;
                    messageEl.style.color = '#c62828';
                }
            }
        };
        dialogEl.addEventListener('cancel', (e) => { e.preventDefault(); closeDlg(); });
        document.body.appendChild(dialogEl);
        dialogEl.showModal();
    }

    if (badge) {
        badge.onclick = () => showUpdateAvailableDialog(pendingUpdate);
    }

    ipcRenderer.on('update-available', (event, info) => {
        pendingUpdate = info || null;
        if (badge) badge.classList.add('show');
    });

    // 创建浮动更新进度条
    const overlay = document.createElement('div');
    overlay.id = 'update-progress-overlay';
    overlay.style.cssText = `
        display:none;position:fixed;bottom:24px;right:24px;z-index:99999;pointer-events:none;
        background:#1e1e2e;color:#cdd6f4;border-radius:12px;padding:16px 22px;
        box-shadow:0 4px 24px rgba(0,0,0,0.4);min-width:320px;font-size:13px;
        font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;
    `;
    overlay.innerHTML = `
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;">
            <span id="update-status" style="font-weight:600;"></span>
            <span id="update-pct" style="font-size:12px;color:#89b4fa;">0%</span>
        </div>
        <div style="background:#313244;border-radius:6px;height:8px;overflow:hidden;">
            <div id="update-bar" style="height:100%;width:0%;background:linear-gradient(90deg,#89b4fa,#74c7ec);border-radius:6px;transition:width .3s;"></div>
        </div>
        <div id="update-detail" style="margin-top:6px;font-size:11px;color:#a6adc8;"></div>
    `;
    document.body.appendChild(overlay);
    const statusEl = overlay.querySelector('#update-status');
    const percentEl = overlay.querySelector('#update-pct');
    const barEl = overlay.querySelector('#update-bar');
    const detailEl = overlay.querySelector('#update-detail');
    let overlayHideTimer;

    function showDownloadProgress() {
        clearTimeout(overlayHideTimer);
        statusEl.textContent = zh() ? '正在下载更新…' : 'Downloading update…';
        percentEl.textContent = '0%';
        barEl.style.width = '0%';
        detailEl.textContent = '';
        overlay.style.display = 'block';
    }

    ipcRenderer.on('update-download-start', showDownloadProgress);
    ipcRenderer.on('update-download-progress', (event, data) => {
        overlay.style.display = 'block';
        barEl.style.width = data.percent + '%';
        percentEl.textContent = data.percent + '%';
        detailEl.textContent = `${data.transferred} MB / ${data.total} MB  ·  ${data.speed} MB/s`;
    });

    ipcRenderer.on('update-download-complete', () => {
        clearTimeout(overlayHideTimer);
        barEl.style.width = '100%';
        percentEl.textContent = '100%';
        statusEl.textContent = zh() ? '下载完成' : 'Download complete';
        detailEl.textContent = zh() ? '即将提示安装…' : 'Preparing the installation prompt…';
        overlayHideTimer = setTimeout(() => { overlay.style.display = 'none'; }, 3000);
    });

    ipcRenderer.on('update-ready-to-install', (event, info) => {
        showUpdateReadyDialog(info || {});
    });
})();

// ---- 插件远程更新 UI ----
// 全局变量：存储待更新的插件列表，供菜单渲染时读取
window._pendingPluginUpdates = [];

function _refreshPluginUpdateBadges() {
    // 移除所有旧徽章
    document.querySelectorAll('.plugin-update-badge').forEach(b => b.remove());
    // 为有待更新的插件添加徽章
    for (const u of window._pendingPluginUpdates) {
        document.querySelectorAll(`.menu-item[data-plugin-id="${u.id}"]`).forEach(item => {
            if (item.querySelector('.plugin-update-badge')) return;
            const badge = document.createElement('span');
            badge.className = 'plugin-update-badge';
            badge.title = (currentLang === 'zh' ? '有更新可用 v' : 'Update available v') + u.remoteVersion;
            badge.innerHTML = '<i class="fas fa-arrow-up"></i>';
            badge.style.cssText = 'margin-left:6px;font-size:10px;color:#fff;background:#e65100;border-radius:50%;width:18px;height:18px;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;vertical-align:middle;';
            badge.onclick = (e) => {
                e.stopPropagation();
                if (typeof _showPluginUpdateDialog === 'function') {
                    _showPluginUpdateDialog(window._pendingPluginUpdates);
                }
            };
            item.appendChild(badge);
        });
        // 也给工作流侧边栏的插件项添加徽章
        document.querySelectorAll(`.wf-tool-item[data-plugin-id="${u.id}"]`).forEach(item => {
            if (item.querySelector('.plugin-update-badge')) return;
            const badge = document.createElement('span');
            badge.className = 'plugin-update-badge';
            badge.title = (currentLang === 'zh' ? '有更新可用 v' : 'Update available v') + u.remoteVersion;
            badge.innerHTML = '<i class="fas fa-arrow-up"></i>';
            badge.style.cssText = 'margin-left:6px;font-size:9px;color:#fff;background:#e65100;border-radius:50%;width:16px;height:16px;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;vertical-align:middle;';
            badge.onclick = (e) => {
                e.stopPropagation();
                if (typeof _showPluginUpdateDialog === 'function') {
                    _showPluginUpdateDialog(window._pendingPluginUpdates);
                }
            };
            item.appendChild(badge);
        });
    }
}

var _showPluginUpdateDialog;

(function initPluginUpdateUI() {
    let pendingPluginUpdates = [];

    function escapeHtml(s) {
        const d = document.createElement('div');
        d.textContent = String(s || '');
        return d.innerHTML;
    }

    function zh() { return currentLang === 'zh'; }

    function getPluginDisplayName(name) {
        if (!name) return '';
        if (typeof name === 'string') return name;
        if (typeof name === 'object') return name[currentLang] || name.en || name.zh || '';
        return String(name);
    }

    function getPluginReleaseNotesText(releaseNotes) {
        if (typeof releaseNotes === 'string') return releaseNotes;
        if (releaseNotes && typeof releaseNotes === 'object') {
            return releaseNotes[currentLang] || releaseNotes.zh || releaseNotes.en || '';
        }
        return '';
    }

    function isSafePluginNotesUrl(url) {
        const s = String(url || '').trim();
        return /^(https?:|mailto:)/i.test(s);
    }

    function renderPluginMarkdownNotes(markdownText) {
        if (!markdownText) return '';
        try {
            if (!marked || typeof marked.parse !== 'function') {
                return `<div style="white-space:pre-wrap;">${escapeHtml(markdownText)}</div>`;
            }
            const normalizedMarkdown = String(markdownText).replace(/^(#{1,6})([^\s#])/gm, '$1 $2');
            const renderer = new marked.Renderer();
            renderer.html = (html) => escapeHtml(html);
            renderer.link = (href, title, text) => {
                const safeHref = isSafePluginNotesUrl(href) ? href : '#';
                const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
                return `<a href="${escapeHtml(safeHref)}"${titleAttr} target="_blank" rel="noopener noreferrer">${text}</a>`;
            };
            renderer.image = (href, title, text) => {
                if (!isSafePluginNotesUrl(href)) return escapeHtml(text || '');
                const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
                return `<img src="${escapeHtml(href)}" alt="${escapeHtml(text || '')}"${titleAttr}>`;
            };
            return require('./preview-sanitize').default.sanitize(marked.parse(normalizedMarkdown, {
                gfm: true,
                breaks: true,
                headerIds: false,
                mangle: false,
                renderer
            }));
        } catch (e) {
            return `<div style="white-space:pre-wrap;">${escapeHtml(markdownText)}</div>`;
        }
    }

    function renderPluginReleaseNotesHtml(releaseNotes) {
        const notesText = getPluginReleaseNotesText(releaseNotes).trim();
        if (!notesText) return '';
        const bodyHtml = renderPluginMarkdownNotes(notesText);
        return `
            <div style="padding:10px 20px;background:#fff8e1;border-bottom:1px solid #ffe082;font-size:12px;color:#5d4037;line-height:1.6;">
                <div style="font-weight:600;margin-bottom:4px;"><i class="fas fa-bullhorn" style="margin-right:4px;"></i>${zh() ? '鏇存柊璇存槑' : 'Release Notes'}</div>
                <div class="plugin-release-notes-content">${bodyHtml}</div>
            </div>
        `;
    }

    function updatePluginReleaseNotesInDialog(releaseNotes) {
        const dialogEl = document.getElementById('plugin-update-dialog');
        if (!dialogEl) return false;
        const slot = dialogEl.querySelector('.plugin-release-notes-slot');
        if (!slot) return false;
        slot.innerHTML = renderPluginReleaseNotesHtml(releaseNotes);
        return true;
    }

    function showPluginUpdateDialog(updates, releaseNotes) {
        // 如果已有对话框，先移除
        const existing = document.getElementById('plugin-update-dialog');
        if (existing) { try { existing.close(); } catch(e) {} existing.remove(); }

        const dialogEl = document.createElement('dialog');
        dialogEl.id = 'plugin-update-dialog';
        dialogEl.style.cssText = 'border:none;border-radius:12px;padding:0;background:#fff;box-shadow:0 8px 32px rgba(0,0,0,0.3);z-index:200000;min-width:480px;max-width:620px;';

        const updateItems = updates.map(u => `
            <div class="plugin-update-item" data-plugin-id="${escapeHtml(u.id)}" style="padding:12px 0;border-bottom:1px solid #f0f0f0;">
                <div style="display:flex;align-items:center;justify-content:space-between;">
                    <div>
                        <div style="font-weight:600;font-size:14px;color:#263238;">${escapeHtml(getPluginDisplayName(u.name))}</div>
                        <div style="font-size:12px;color:#78909c;margin-top:2px;">
                            v${escapeHtml(u.localVersion)} → <span style="color:#2e7d32;font-weight:600;">v${escapeHtml(u.remoteVersion)}</span>
                        </div>
                        ${u.changelog ? `<div style="font-size:12px;color:#546e7a;margin-top:4px;">${escapeHtml(u.changelog[currentLang] || u.changelog.zh || u.changelog.en || '')}</div>` : ''}
                    </div>
                    <button class="plugin-update-btn" data-plugin-id="${escapeHtml(u.id)}" style="padding:6px 16px;border-radius:6px;border:none;background:#1976d2;color:#fff;cursor:pointer;font-size:12px;font-weight:600;white-space:nowrap;">
                        ${zh() ? '更新' : 'Update'}
                    </button>
                </div>
            </div>
        `).join('');

        // Release notes 区域
        const renderedNotesHtml = renderPluginReleaseNotesHtml(releaseNotes);
        const notesText = getPluginReleaseNotesText(releaseNotes);
        const notesHtml = notesText ? `
            <div style="padding:10px 20px;background:#fff8e1;border-bottom:1px solid #ffe082;font-size:12px;color:#5d4037;line-height:1.6;">
                <div style="font-weight:600;margin-bottom:4px;"><i class="fas fa-bullhorn" style="margin-right:4px;"></i>${zh() ? '更新说明' : 'Release Notes'}</div>
                <div style="white-space:pre-wrap;">${escapeHtml(notesText)}</div>
            </div>
        ` : '';

        dialogEl.innerHTML = `
            <div style="padding:16px 20px 10px;font-size:16px;font-weight:700;color:#e65100;border-bottom:1px solid #eee;display:flex;align-items:center;gap:8px;">
                <i class="fas fa-puzzle-piece"></i>
                ${zh() ? '插件更新可用' : 'Plugin Updates Available'}
                <span style="font-size:12px;font-weight:400;color:#9e9e9e;margin-left:auto;">${updates.length} ${zh() ? '个更新' : 'update(s)'}</span>
            </div>
            <div class="plugin-release-notes-slot">${renderedNotesHtml}</div>
            <div style="padding:8px 20px;max-height:360px;overflow-y:auto;">
                ${updateItems}
            </div>
            <div style="padding:10px 20px 16px;display:flex;justify-content:space-between;align-items:center;">
                <button class="plugin-update-all" style="padding:8px 18px;border-radius:6px;border:none;background:#2e7d32;color:#fff;cursor:pointer;font-size:13px;font-weight:600;">
                    ${zh() ? '全部更新' : 'Update All'}
                </button>
                <button class="plugin-update-later" style="padding:8px 18px;border-radius:6px;border:1px solid #ccc;background:#f5f5f5;cursor:pointer;font-size:13px;">
                    ${zh() ? '稍后提醒' : 'Later'}
                </button>
            </div>
        `;

        const closeDlg = () => {
            try { dialogEl.close(); } catch (e) {}
            try { dialogEl.remove(); } catch (e) {}
        };

        dialogEl.querySelector('.plugin-update-later').onclick = closeDlg;

        // 单个更新
        dialogEl.querySelectorAll('.plugin-update-btn').forEach(btn => {
            btn.onclick = async () => {
                const pluginId = btn.getAttribute('data-plugin-id');
                const updateInfo = updates.find(u => u.id === pluginId);
                if (!updateInfo) return;

                btn.disabled = true;
                btn.textContent = '0%';
                btn.style.background = '#1565c0';
                btn.style.minWidth = '60px';

                // 监听下载进度
                const progressHandler = (event, data) => {
                    if (data && data.id === pluginId && data.percent !== undefined) {
                        btn.textContent = data.percent + '%';
                    }
                };
                ipcRenderer.on('plugin-update-download-progress', progressHandler);
                ipcRenderer.on('plugin-update-download-start', progressHandler);

                try {
                    const ret = await ipcRenderer.invoke('plugin-update-download', updateInfo);
                    ipcRenderer.removeListener('plugin-update-download-progress', progressHandler);
                    ipcRenderer.removeListener('plugin-update-download-start', progressHandler);
                    if (ret && ret.ok) {
                        btn.textContent = zh() ? 'Done' : 'Done';
                        btn.style.background = '#2e7d32';
                        // 从列表中移除已更新的插件
                        pendingPluginUpdates = pendingPluginUpdates.filter(u => u.id !== pluginId);
                        window._pendingPluginUpdates = pendingPluginUpdates;
                        _refreshPluginUpdateBadges();
                        const item = dialogEl.querySelector(`.plugin-update-item[data-plugin-id="${pluginId}"]`);
                        if (item) item.style.opacity = '0.5';
                    } else {
                        btn.textContent = zh() ? 'Failed' : 'Failed';
                        btn.style.background = '#c62828';
                        btn.disabled = false;
                        log(`[PLUGIN-UPDATE] Update failed: ${(ret && ret.reason) || 'unknown'}`);
                    }
                } catch (e) {
                    btn.textContent = zh() ? '失败' : 'Failed';
                    btn.style.background = '#c62828';
                    log(`[PLUGIN-UPDATE] Update error: ${e.message || e}`);
                }
            };
        });

        // 全部更新
        dialogEl.querySelector('.plugin-update-all').onclick = async () => {
            const allBtn = dialogEl.querySelector('.plugin-update-all');
            allBtn.disabled = true;
            allBtn.textContent = zh() ? '更新中...' : 'Updating...';
            allBtn.style.background = '#9e9e9e';

            const btns = dialogEl.querySelectorAll('.plugin-update-btn:not([disabled])');
            for (const btn of btns) {
                btn.click();
                // 等待一小段时间避免并发过多
                await new Promise(r => setTimeout(r, 500));
            }

            // 等所有更新完成
            setTimeout(() => {
                if (pendingPluginUpdates.length === 0) {
                    closeDlg();
                    _showToast(zh() ? '所有插件已更新完成，请重新打开相关工具以生效' : 'All plugins updated. Reopen tools to apply changes.', 'success', 3500);
                    init(); // 刷新插件列表
                }
            }, 3000);
        };

        dialogEl.addEventListener('cancel', (e) => { e.preventDefault(); closeDlg(); });
        document.body.appendChild(dialogEl);
        dialogEl.showModal();
    }

    // 暴露给全局，供徽章点击调用
    _showPluginUpdateDialog = (updates) => showPluginUpdateDialog(updates, window._pluginReleaseNotes);

    // 监听插件更新可用事件
    ipcRenderer.on('plugin-updates-available', (event, data) => {
        const updates = Array.isArray(data) ? data : (data && data.updates ? data.updates : []);
        const releaseNotes = (data && data.release_notes) ? data.release_notes : {};
        if (!updates || updates.length === 0) return;
        pendingPluginUpdates = updates;
        window._pendingPluginUpdates = updates;
        window._pluginReleaseNotes = releaseNotes;
        _refreshPluginUpdateBadges();
        showPluginUpdateDialog(updates, releaseNotes);
    });

    ipcRenderer.on('plugin-update-release-notes', (event, data) => {
        const releaseNotes = (data && data.release_notes) ? data.release_notes : '';
        if (releaseNotes) window._pluginReleaseNotes = releaseNotes;
        if (releaseNotes) updatePluginReleaseNotesInDialog(releaseNotes);
    });

    // 监听插件更新下载进度
    ipcRenderer.on('plugin-update-download-progress', (event, data) => {
        // 可扩展：显示单个插件的下载进度
    });

    // 监听插件更新安装完成
    ipcRenderer.on('plugin-update-installed', (event, data) => {
        if (data && data.id) {
            log(`[PLUGIN-UPDATE] ${data.id} v${data.version} updated successfully`);
            // 从待更新列表中移除已安装的插件
            pendingPluginUpdates = pendingPluginUpdates.filter(u => u.id !== data.id);
            window._pendingPluginUpdates = pendingPluginUpdates;
            _refreshPluginUpdateBadges();
        }
    });
})();

// Ctrl+R / F5 软刷新：关闭所有标签页，回到欢迎页，重新加载插件配置
ipcRenderer.on('soft-refresh', async () => {
    log('[SYSTEM] Refresh triggered (Ctrl+R / F5) — closing all tabs, reloading plugins...');
    // 关闭所有已打开的标签页
    const allTabIds = Array.from(tabBar.querySelectorAll('.tab'), btn => btn.id.replace(/^btn-/, ''));
    allTabIds.forEach(tabId => {
        const btn = document.getElementById(`btn-${tabId}`);
        const view = document.getElementById(`view-${tabId}`);
        if (view) viewStatus.dispose(view);
        if (btn) btn.remove();
        if (view && tabId !== 'welcome') view.remove();
        delete tabs[tabId];
    });
    _clearAllTabGroups();
    activeTabId = null;
    tabCounter = 0;
    // 隐藏所有页面视图，恢复欢迎页标签
    document.querySelectorAll('.page-view').forEach(v => v.classList.remove('active'));
    openWelcomeTab();
    // 重新拉取插件配置并刷新菜单
    try {
        const res = await fetch(API_BASE + '/get-plugins');
        const data = await res.json();
        allPlugins = data.plugins;
        renderMenu(allPlugins);
        archiveSystemLog('UI', '[SYSTEM] Refresh complete. ' + data.plugins.length + ' plugins loaded. Tool tabs closed.');
    } catch(e) {
        archiveSystemLog('UI', '[ERROR] Refresh failed: ' + e);
    }
});

// ==========================================
// 3. 初始化与菜单渲染
// ==========================================
async function init() {
    await backendReadyPromise;
    try {
        const [pathData, res] = await Promise.all([
            fetch(API_BASE + '/get-app-paths')
                .then(r => r.json())
                .catch(e => { console.warn('Failed to fetch app paths', e); return null; }),
            fetch(API_BASE + '/get-plugins')
        ]);
        if (pathData && pathData.outputsDir) _appOutputsDir = pathData.outputsDir;
        const data = await res.json();
        allPlugins = data.plugins;
        renderMenu(allPlugins); 
        archiveSystemLog('UI', "[SYSTEM] Ready. Loaded " + data.plugins.length + " tools.");
    } catch(e) { 
        setTimeout(init, 1000); 
    }
}

// One name search across installed CLI and R tools, independent of categories.
function createPluginMenuIcon(plugin, isR) {
    const icon = document.createElement('i');
    icon.className = `fas ${plugin.icon || (isR ? 'fa-chart-pie' : 'fa-microchip')}`;
    if (plugin.icon || isR) icon.style.color = plugin.icon_color && plugin.icon ? plugin.icon_color : '#e91e63';
    icon.setAttribute('aria-hidden', 'true');
    return icon;
}

function renderToolSearch(plugins) {
    const root = document.getElementById('tool-search');
    if (!root) return;
    const input = root.querySelector('input');
    const results = root.querySelector('.tool-search-results');
    const placeholder = currentLang === 'zh' ? '搜索 CLI / R 工具...' : 'Search CLI / R tools...';
    input.placeholder = placeholder;
    input.setAttribute('aria-label', placeholder);
    const nameText = value => {
        if (value && typeof value === 'object') return Object.values(value).map(nameText).join(' ');
        return value == null ? '' : String(value);
    };
    const close = () => {
        results.hidden = true;
        input.setAttribute('aria-expanded', 'false');
    };
    const update = () => {
        const query = input.value.trim().toLowerCase();
        results.replaceChildren();
        if (!query) { close(); return; }
        const seen = new Set();
        plugins.forEach(plugin => {
            const key = `${plugin.type || 'linux'}:${plugin.id}`;
            if (seen.has(key) || !nameText(plugin.name).toLowerCase().includes(query)) return;
            seen.add(key);
            const item = document.createElement('button');
            item.type = 'button';
            item.className = 'tool-search-result';
            item.dataset.pluginId = plugin.id;
            const name = document.createElement('span');
            name.textContent = getPluginText(plugin.name);
            const isR = String(plugin.type || '').toLowerCase().startsWith('r');
            const categories = Array.isArray(plugin.category) ? plugin.category : [plugin.category];
            const paths = [...new Set((categories.length ? categories : [null]).map(getCategoryLabel))];
            item.title = paths.filter(path => !paths.some(other => other.startsWith(path + ' > ')))
                .map(path => `${t(isR ? 'nav-r' : 'nav-linux')} > ${path}`).join('\n');
            item.append(createPluginMenuIcon(plugin, isR), document.createTextNode(' '), name);
            item.onclick = () => {
                createNewTab(plugin);
                input.value = '';
                close();
                closeAllMenus();
            };
            results.appendChild(item);
        });
        if (!results.children.length) {
            const empty = document.createElement('div');
            empty.className = 'tool-search-empty';
            empty.textContent = currentLang === 'zh' ? '没有匹配的工具' : 'No matching tools';
            results.appendChild(empty);
        }
        results.hidden = false;
        input.setAttribute('aria-expanded', 'true');
    };
    input.oninput = update;
    input.onfocus = () => { closeAllMenus(); update(); };
    root.onclick = e => e.stopPropagation();
    root.onkeydown = e => {
        if (e.key === 'Escape') { e.stopPropagation(); input.focus(); close(); return; }
        if (e.isComposing) return;
        const items = Array.from(results.querySelectorAll('button'));
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            if (results.hidden) update();
            const buttons = Array.from(results.querySelectorAll('button'));
            const index = buttons.indexOf(document.activeElement);
            const next = e.key === 'ArrowDown' ? index + 1 : (index < 0 ? buttons.length - 1 : index - 1);
            if (buttons.length) buttons[(next + buttons.length) % buttons.length].focus();
        } else if (e.key === 'Enter' && e.target === input && !results.hidden && items.length) {
            e.preventDefault();
            items[0].click();
        }
    };
    root.onfocusout = e => { if (!root.contains(e.relatedTarget)) close(); };
    if (!root._outsideClickBound) {
        document.addEventListener('click', e => { if (!root.contains(e.target)) close(); });
        root._outsideClickBound = true;
    }
    if (root.contains(document.activeElement)) update();
    else close();
}

function renderMenu(plugins) {
    notifyStatusChanged('plugins');
    renderToolSearch(plugins);
    if (linuxMenuRoot) linuxMenuRoot.innerHTML = '';
    if (rMenuRoot) rMenuRoot.innerHTML = '';

    const rPlugins = plugins.filter(p => p.type && String(p.type).toLowerCase().startsWith('r'));
    const linuxPlugins = plugins.filter(p => !(p.type && String(p.type).toLowerCase().startsWith('r')));

    const buildNestedMenu = (container, pluginList, isR) => {
        container.classList.add('plugin-menu-dropdown');
        if (pluginList.length === 0) {
            container.innerHTML = `<div style="padding:10px; color:#999; font-size:12px;">${t('empty_category')}</div>`;
            return;
        }

        // Build a tree structure from category paths (supports " > " separator)
        const tree = { children: {}, plugins: [] };
        pluginList.forEach(p => {
            let categories = Array.isArray(p.category) ? p.category : [p.category];
            // Deduplicate: if one category is a prefix of another (e.g. "A" and "A > B"),
            // only keep the most specific (deepest) one to avoid showing plugin in both parent and child.
            if (categories.length > 1) {
                const labels = categories.map(c => getCategoryLabel(c));
                categories = categories.filter((cat, idx) => {
                    const lbl = labels[idx];
                    // Keep this entry only if no other entry starts with it + ' > '
                    return !labels.some((other, j) => j !== idx && other.startsWith(lbl + ' > '));
                });
            }
            categories.forEach(cat => {
                const catLabel = getCategoryLabel(cat);
                const parts = catLabel.split(' > ').map(s => s.trim()).filter(s => s);
                let node = tree;
                for (const part of parts) {
                    if (!node.children[part]) node.children[part] = { children: {}, plugins: [] };
                    node = node.children[part];
                }
                const exists = node.plugins.some(entry => entry.plugin && entry.plugin.id === p.id);
                if (!exists) node.plugins.push({ plugin: p, fullCategory: catLabel });
            });
        });

        const countPlugins = (node) => {
            let c = node.plugins.length;
            for (const child of Object.values(node.children)) c += countPlugins(child);
            return c;
        };

        const createMenuItem = (p, categoryLabel) => {
            const item = document.createElement('div');
            item.className = 'menu-item';
            item.dataset.pluginId = p.id;
            item.dataset.categoryLabel = categoryLabel;
            item.append(createPluginMenuIcon(p, isR), document.createTextNode(` ${getPluginText(p.name)}`));
            item.onclick = (e) => { e.stopPropagation(); createNewTab(p); closeAllMenus(); };
            item.oncontextmenu = (e) => {
                e.preventDefault(); e.stopPropagation();
                try { lastRightClickedItem = item; } catch(e){}
                showContextMenu(e.pageX, e.pageY, p.id);
            };
            return item;
        };

        // Flatten a subtree's plugins into a sorted list
        const collectAllPlugins = (node) => {
            let all = [...node.plugins];
            for (const child of Object.values(node.children)) all = all.concat(collectAllPlugins(child));
            return all;
        };

        // Render sub-categories and plugins inside a popup container (inline, collapsible)
        const renderSubTree = (parentEl, treeNode, depth, renderedPluginIds) => {
            const childNames = Object.keys(treeNode.children);

            childNames.forEach(name => {
                const childNode = treeNode.children[name];
                const total = countPlugins(childNode);
                const indent = depth * 16;
                const iconCls = depth === 0 ? 'fa-folder-open' : 'fa-tag';
                const iconColor = depth === 0 ? '#43a047' : '#f57c00';

                // Find original category object from plugins in this subtree for language switching
                // We need to store the part-level translation info, not the whole category path
                let rawCatObj = null;
                let catPartIndex = -1;
                const collectPluginsInSubtree = (node) => {
                    let all = [...node.plugins];
                    for (const child of Object.values(node.children)) all = all.concat(collectPluginsInSubtree(child));
                    return all;
                };
                const subtreePlugins = collectPluginsInSubtree(childNode);
                for (const { plugin } of subtreePlugins) {
                    const cats = Array.isArray(plugin.category) ? plugin.category : [plugin.category];
                    for (const catObj of cats) {
                        if (typeof catObj === 'object' && catObj !== null) {
                            const catLabel = getCategoryLabel(catObj);
                            const parts = catLabel.split(' > ').map(s => s.trim()).filter(s => s);
                            const idx = parts.indexOf(name);
                            if (idx >= 0) {
                                rawCatObj = catObj;
                                catPartIndex = idx;
                                break;
                            }
                        }
                    }
                    if (rawCatObj) break;
                }

                // Sub-category header (click to expand/collapse)
                const subHeader = document.createElement('div');
                subHeader.className = 'menu-sub-header';
                subHeader.style.cssText = `padding:7px 12px 7px ${12 + indent}px; display:flex; align-items:center; justify-content:space-between; cursor:pointer; user-select:none; border-bottom:1px solid #f0f0f0; background:#fafafa; transition:background 0.15s;`;
                if (rawCatObj) {
                    subHeader.dataset.catRaw = JSON.stringify(rawCatObj);
                    subHeader.dataset.catPartIndex = catPartIndex;
                }
                subHeader.innerHTML = `
                    <span style="display:flex;align-items:center;gap:6px;font-size:12px;font-weight:600;color:#555;">
                        <i class="fas fa-chevron-down" style="font-size:9px;color:#aaa;transition:transform 0.2s;"></i>
                        <i class="fas ${iconCls}" style="color:${iconColor};font-size:12px;"></i>
                        ${name}
                    </span>
                    <span style="font-size:10px;color:#999;background:#eee;padding:1px 6px;border-radius:8px;">${total}</span>
                `;
                subHeader.onmouseenter = () => { subHeader.style.background = '#e8f0fe'; };
                subHeader.onmouseleave = () => { subHeader.style.background = '#fafafa'; };

                // Content wrapper for sub-category items
                const subContent = document.createElement('div');
                subContent.className = 'menu-sub-content';
                subContent.style.cssText = 'overflow:hidden; max-height:500px; transition:max-height 0.25s ease;';

                // Recursively render deeper sub-categories
                renderSubTree(subContent, childNode, depth + 1, renderedPluginIds);

                // Direct plugins at this sub-level
                childNode.plugins.forEach(({ plugin, fullCategory }) => {
                    if (renderedPluginIds && renderedPluginIds.has(plugin.id)) return;
                    if (renderedPluginIds) renderedPluginIds.add(plugin.id);
                    const item = createMenuItem(plugin, fullCategory);
                    item.style.paddingLeft = `${24 + indent}px`;
                    subContent.appendChild(item);
                });

                // Toggle expand/collapse
                let isExpanded = false;
                const arrow = subHeader.querySelector('.fa-chevron-down');
                subContent.style.maxHeight = '0';
                arrow.style.transform = 'rotate(-90deg)';
                subHeader.onclick = (e) => {
                    e.stopPropagation();
                    isExpanded = !isExpanded;
                    if (isExpanded) {
                        subContent.style.maxHeight = '500px';
                        arrow.style.transform = 'rotate(0deg)';
                    } else {
                        subContent.style.maxHeight = '0';
                        arrow.style.transform = 'rotate(-90deg)';
                    }
                };

                parentEl.appendChild(subHeader);
                parentEl.appendChild(subContent);
            });

            // Direct plugins at this level (no sub-category)
            treeNode.plugins.forEach(({ plugin, fullCategory }) => {
                if (renderedPluginIds && renderedPluginIds.has(plugin.id)) return;
                if (renderedPluginIds) renderedPluginIds.add(plugin.id);
                const item = createMenuItem(plugin, fullCategory);
                const indent = depth * 16;
                if (depth > 0) item.style.paddingLeft = `${24 + indent}px`;
                parentEl.appendChild(item);
            });
        };

        // Build the top-level categories
        const topNames = Object.keys(tree.children);
        topNames.forEach(name => {
            const childNode = tree.children[name];
            const total = countPlugins(childNode);
            const hasSubCats = Object.keys(childNode.children).length > 0;

            const catItem = document.createElement('div');
            catItem.className = 'category-item';
            catItem.innerHTML = `
                <span class="cat-title"><i class="fas fa-folder"></i> ${name}</span>
                <span class="cat-meta"><span class="category-count">${total}</span><i class="fas fa-chevron-right arrow"></i></span>
            `;

            const toolPopup = document.createElement('div');
            toolPopup.className = 'tool-popup';
            const renderedPluginIds = new Set();

            if (hasSubCats) {
                // Render sub-categories as collapsible inline sections
                renderSubTree(toolPopup, childNode, 0, renderedPluginIds);
            } else {
                // No sub-categories, just list plugins
                childNode.plugins.forEach(({ plugin, fullCategory }) => {
                    if (renderedPluginIds.has(plugin.id)) return;
                    renderedPluginIds.add(plugin.id);
                    toolPopup.appendChild(createMenuItem(plugin, fullCategory));
                });
            }

            catItem.appendChild(toolPopup);
            bindCategoryHoverIntent(catItem, container);
            container.appendChild(catItem);
        });

        // Root-level orphan plugins (no category)
        if (tree.plugins.length > 0) {
            const catItem = document.createElement('div');
            catItem.className = 'category-item';
            catItem.innerHTML = `
                <span class="cat-title"><i class="fas fa-folder"></i> ${t('unknown_category')}</span>
                <span class="cat-meta"><span class="category-count">${tree.plugins.length}</span><i class="fas fa-chevron-right arrow"></i></span>
            `;
            const toolPopup = document.createElement('div');
            toolPopup.className = 'tool-popup';
            tree.plugins.forEach(({ plugin, fullCategory }) => {
                toolPopup.appendChild(createMenuItem(plugin, fullCategory));
            });
            catItem.appendChild(toolPopup);
            bindCategoryHoverIntent(catItem, container);
            container.appendChild(catItem);
        }

    };

    if (linuxMenuRoot) buildNestedMenu(linuxMenuRoot, linuxPlugins, false);
    if (rMenuRoot) buildNestedMenu(rMenuRoot, rPlugins, true);

    // 菜单重新渲染后，刷新插件更新徽章
    if (typeof _refreshPluginUpdateBadges === 'function') _refreshPluginUpdateBadges();
}

// === 上下文菜单与弹窗逻辑 ===
function showContextMenu(x, y, pluginId) {
    currentRightClickedPluginId = pluginId;

    // 先隐藏全局右键菜单（包括清理内部状态）
    const globalCtx = document.querySelector('.global-ctx-menu');
    if (globalCtx) globalCtx.remove();
    
    // 同时重置菜单的右键状态
    const menuLinux = document.getElementById('menu-linux');
    const menuR = document.getElementById('menu-r');
    if (menuLinux) menuLinux._isRightClickedOpen = false;
    if (menuR) menuR._isRightClickedOpen = false;

    const menuHeight = 150; 
    if (y + menuHeight > window.innerHeight) y -= menuHeight;
    if (x + 220 > window.innerWidth) x -= 220;
    contextMenu.style.left = `${x}px`; 
    contextMenu.style.top = `${y}px`; 
    contextMenu.style.display = 'block';
    contextMenuKeepOpen = false;

    // "Remove from this menu" is hidden — move semantics, not copy
    const removeBtn = document.getElementById('ctx-remove-from');
    if (removeBtn) removeBtn.style.display = 'none';
    
    // Show "Rename" option
    const renameBtn = document.getElementById('ctx-rename-plugin');
    if (renameBtn) renameBtn.style.display = 'block';

    // Keep the plugin's category popup open using the actual right-clicked element
    try {
        const sel = lastRightClickedItem || document.querySelector(`.menu-item[data-plugin-id="${pluginId}"]`);
        if (sel) {
            const cat = sel.closest('.category-item');
            if (cat) {
                // remove previous
                if (keptCategoryItem && keptCategoryItem !== cat) keptCategoryItem.classList.remove('keep-open');
                cat.classList.add('keep-open');
                positionPluginToolPopup(cat);
                keptCategoryItem = cat;
                // also force its dropdown (the parent .dropdown) to remain visible
                try {
                    const dd = cat.closest('.dropdown');
                    if (dd) {
                        dd.classList.add('force-open');
                        keptDropdown = dd;
                        // Also mark the menu as right-clicked open
                        const menuLinux = document.getElementById('menu-linux');
                        const menuR = document.getElementById('menu-r');
                        if (menuLinux && menuLinux.contains(sel)) menuLinux._isRightClickedOpen = true;
                        if (menuR && menuR.contains(sel)) menuR._isRightClickedOpen = true;
                    }
                } catch(e){}
            }
        }
    } catch (e) { console.warn('keep-open failed', e); }
}

function keepOpenForCurrentPlugin() {
    try {
        if (!currentRightClickedPluginId) return;
        const sel = document.querySelector(`.menu-item[data-plugin-id="${currentRightClickedPluginId}"]`);
        if (sel) {
            const cat = sel.closest('.category-item');
            if (cat) {
                if (keptCategoryItem && keptCategoryItem !== cat) keptCategoryItem.classList.remove('keep-open');
                cat.classList.add('keep-open');
                positionPluginToolPopup(cat);
                keptCategoryItem = cat;
            }
        }
    } catch (e) { console.warn('keepOpenForCurrentPlugin failed', e); }
}

if (document.getElementById('ctx-move-new')) {
document.getElementById('ctx-move-new').onclick = (e) => { 
    e.stopPropagation(); 
    // ensure we have a plugin id to act on; fall back to lastRightClickedItem
    if (!currentRightClickedPluginId && lastRightClickedItem && lastRightClickedItem.dataset && lastRightClickedItem.dataset.pluginId) {
        currentRightClickedPluginId = lastRightClickedItem.dataset.pluginId;
    }
    keepOpenForCurrentPlugin();
    // hide context menu when opening modal to avoid focus issues
    try { contextMenu.style.display = 'none'; contextMenuKeepOpen = false; } catch(e){}
    showModal('new');
};
document.getElementById('ctx-move-existing').onclick = (e) => {
    e.stopPropagation(); 
    if (!currentRightClickedPluginId && lastRightClickedItem && lastRightClickedItem.dataset && lastRightClickedItem.dataset.pluginId) {
        currentRightClickedPluginId = lastRightClickedItem.dataset.pluginId;
    }
    keepOpenForCurrentPlugin();
    try { contextMenu.style.display = 'none'; contextMenuKeepOpen = false; } catch(e){}
    // Collect categories only from same type (linux or R) plugins
    const clickedPlugin = allPlugins.find(p => p.id === currentRightClickedPluginId);
    const clickedIsR = clickedPlugin && clickedPlugin.type && String(clickedPlugin.type).toLowerCase().startsWith('r');
    const sameTypePlugins = allPlugins.filter(p => {
        const pIsR = p.type && String(p.type).toLowerCase().startsWith('r');
        return clickedIsR ? pIsR : !pIsR;
    });
    const allCats = new Set();
    const addPathAndParents = (label) => {
        const raw = String(label || '').trim();
        if (!raw) return;
        const parts = raw.split(' > ').map(s => s.trim()).filter(Boolean);
        if (parts.length === 0) return;
        for (let i = 1; i <= parts.length; i++) {
            allCats.add(parts.slice(0, i).join(' > '));
        }
    };
    sameTypePlugins.forEach(p => {
        const cats = Array.isArray(p.category) ? p.category : [p.category];
        cats.forEach(c => addPathAndParents(getCategoryLabel(c)));
    });
    const categories = [...allCats].sort();
    showModal('existing', categories);
};
// "Remove from this menu" handler
document.getElementById('ctx-remove-from').onclick = (e) => {
    e.stopPropagation();
    if (!currentRightClickedPluginId && lastRightClickedItem && lastRightClickedItem.dataset && lastRightClickedItem.dataset.pluginId) {
        currentRightClickedPluginId = lastRightClickedItem.dataset.pluginId;
    }
    const catLabel = lastRightClickedItem && lastRightClickedItem.dataset ? lastRightClickedItem.dataset.categoryLabel : null;
    if (!catLabel) { _showToast(currentLang === 'zh' ? '无法确定当前分类' : 'Cannot determine current category', 'warning'); return; }
    try { contextMenu.style.display = 'none'; contextMenuKeepOpen = false; } catch(e){}
    updatePluginCategory(currentRightClickedPluginId, catLabel, 'remove');
};

// "Rename plugin" handler
document.getElementById('ctx-rename-plugin').onclick = (e) => {
    e.stopPropagation();
    if (!currentRightClickedPluginId && lastRightClickedItem && lastRightClickedItem.dataset && lastRightClickedItem.dataset.pluginId) {
        currentRightClickedPluginId = lastRightClickedItem.dataset.pluginId;
    }
    
    const plugin = allPlugins.find(p => p.id === currentRightClickedPluginId);
    if (!plugin) return;
    
    // Get current name (support multi-language)
    const currentNameObj = plugin.name;
    let currentNameZh = typeof currentNameObj === 'string' ? currentNameObj : (currentNameObj.zh || currentNameObj.en || '');
    let currentNameEn = typeof currentNameObj === 'string' ? currentNameObj : (currentNameObj.en || currentNameObj.zh || '');
    
    const zh = currentLang === 'zh';
    const dlg = document.createElement('dialog');
    dlg.style.cssText = 'padding:0;border:none;border-radius:12px;box-shadow:0 16px 48px rgba(0,0,0,0.2),0 4px 12px rgba(0,0,0,0.1);min-width:380px;';
    dlg.innerHTML = `
        <div style="padding:16px 20px 10px;font-size:16px;font-weight:700;color:#1976d2;border-bottom:1px solid #eee;display:flex;align-items:center;gap:8px;">
            <i class="fas fa-edit"></i>
            ${zh ? '重命名插件' : 'Rename Plugin'}
        </div>
        <div style="padding:16px 20px;line-height:1.8;font-size:14px;color:#333;">
            <label style="display:block;margin-bottom:8px;font-weight:600;font-size:13px;color:#555;">${zh ? '中文名称' : 'Chinese Name'}</label>
            <input type="text" class="rename-plugin-zh" value="${escapeHtml(currentNameZh)}" 
                style="width:100%;padding:8px 12px;border:1px solid #ddd;border-radius:4px;font-size:14px;box-sizing:border-box;margin-bottom:12px;"
                placeholder="${zh ? '输入中文插件名称' : 'Enter Chinese plugin name'}"
            />
            <label style="display:block;margin-bottom:8px;font-weight:600;font-size:13px;color:#555;">${zh ? '英文名称' : 'English Name'}</label>
            <input type="text" class="rename-plugin-en" value="${escapeHtml(currentNameEn)}" 
                style="width:100%;padding:8px 12px;border:1px solid #ddd;border-radius:4px;font-size:14px;box-sizing:border-box;"
                placeholder="${zh ? '输入英文插件名称' : 'Enter English plugin name'}"
            />
        </div>
        <div style="padding:10px 20px 16px;display:flex;justify-content:flex-end;gap:10px;">
            <button class="rename-plugin-cancel" style="padding:8px 18px;border-radius:6px;border:1px solid #ccc;background:#f5f5f5;cursor:pointer;font-size:13px;">${zh ? '取消' : 'Cancel'}</button>
            <button class="rename-plugin-confirm" style="padding:8px 18px;border-radius:6px;border:none;background:#1976d2;color:#fff;cursor:pointer;font-size:13px;font-weight:600;">${zh ? '确定' : 'OK'}</button>
        </div>
    `;
    document.body.appendChild(dlg);
    
    const closeDlg = () => { try{dlg.close();}catch(e){} try{dlg.remove();}catch(e){} };
    dlg.querySelector('.rename-plugin-cancel').onclick = closeDlg;
    dlg.querySelector('.rename-plugin-confirm').onclick = () => {
        const newNameZh = dlg.querySelector('.rename-plugin-zh').value.trim();
        const newNameEn = dlg.querySelector('.rename-plugin-en').value.trim();
        
        if (!newNameZh || !newNameEn) {
            alert(zh ? '请输入中文和英文名称' : 'Please enter both Chinese and English names');
            return;
        }
        
        // Update plugin name
        plugin.name = { zh: newNameZh, en: newNameEn };
        
        // Save to localStorage
        try {
            localStorage.setItem('primigenius_plugins', JSON.stringify(allPlugins));
        } catch(e) {
            console.warn('Failed to save renamed plugin', e);
        }
        
        // Update UI
        const displayName = currentLang === 'zh' ? newNameZh : newNameEn;
        const menuItems = document.querySelectorAll(`.menu-item[data-plugin-id="${plugin.id}"]`);
        menuItems.forEach(item => {
            const icon = item.querySelector('i');
            const iconHtml = icon ? icon.outerHTML : '';
            item.innerHTML = iconHtml + escapeHtml(displayName);
        });
        
        // Update workflow nodes if any
        document.querySelectorAll('.wf-node').forEach(node => {
            const plugId = node.dataset.pluginId;
            if (plugId === plugin.id) {
                const titleEl = node.querySelector('.wf-node-title');
                if (titleEl) titleEl.innerText = displayName;
            }
        });
        
        log(`[SYSTEM] Plugin renamed: "${typeof currentNameObj === 'string' ? currentNameObj : currentNameZh}" → "${displayName}"`);
        closeDlg();
        
        // Reset right-click state
        const menuLinux = document.getElementById('menu-linux');
        const menuR = document.getElementById('menu-r');
        if (menuLinux) menuLinux._isRightClickedOpen = false;
        if (menuR) menuR._isRightClickedOpen = false;
    };
    dlg.oncancel = e => { e.preventDefault(); closeDlg(); };
    dlg.showModal();
    dlg.querySelector('.rename-plugin-zh').focus();
    dlg.querySelector('.rename-plugin-zh').select();
};
window.addEventListener('click', (e) => {
    // do not auto-hide context menu when clicking inside it or when clicking modal (so modal interactions won't close it)
    if (!contextMenu.contains(e.target) && !(customModal && customModal.contains(e.target))) {
        // allow keep-open to be cleared by explicit outside clicks
        contextMenu.style.display = 'none';
        contextMenuKeepOpen = false;
        try {
            if (keptCategoryItem) { keptCategoryItem.classList.remove('keep-open'); keptCategoryItem = null; }
            if (keptDropdown) { keptDropdown.classList.remove('force-open'); keptDropdown = null; }
        } catch(e){}
    }
});
contextMenu.addEventListener('click', (e) => e.stopPropagation());
contextMenu.addEventListener('contextmenu', (e) => e.preventDefault());
document.getElementById('ctx-uninstall').onclick = (e) => { e.stopPropagation(); contextMenuKeepOpen = true; uninstallPlugin(currentRightClickedPluginId); };
} // end context menu bindings guard

function showModal(type, options = []) {
    // === Native <dialog> approach: uses browser-native modal with built-in focus trapping ===

    // Aggressively destroy ALL leftover dialogs (prevents stale inert states blocking input)
    document.querySelectorAll('dialog.native-category-dialog').forEach(d => {
        try { d.close(); } catch(e){}
        // Small delay to let browser clean up inert before removing
        try { d.remove(); } catch(e){}
    });
    if (customModal) {
        try { customModal.close(); } catch(e){}
        try { customModal.remove(); } catch(e){}
        customModal = null;
    }
    // Remove residual inert / aria-hidden attributes left by previous showModal()
    document.querySelectorAll('[inert]').forEach(el => el.removeAttribute('inert'));
    document.querySelectorAll('[aria-hidden]').forEach(el => el.removeAttribute('aria-hidden'));

    // Clean leftover open menus
    try {
        if (keptCategoryItem) { keptCategoryItem.classList.remove('keep-open'); keptCategoryItem = null; }
        if (keptDropdown) { keptDropdown.classList.remove('force-open'); keptDropdown = null; }
        if (contextMenu) { contextMenu.style.display = 'none'; contextMenuKeepOpen = false; }
    } catch(e){}

    // --- Build a native <dialog> element from scratch ---
    const dialog = document.createElement('dialog');
    dialog.className = 'native-category-dialog';
    dialog.tabIndex = -1;
    dialog.style.cssText = 'border:none; border-radius:12px; padding:0; background:#fff; box-shadow:0 8px 32px rgba(0,0,0,0.25); min-width:360px; max-width:480px; z-index:100000;';

    // Title bar
    const titleBar = document.createElement('div');
    titleBar.style.cssText = 'padding:16px 20px 10px; font-size:16px; font-weight:600; color:#333; border-bottom:1px solid #eee;';

    // Body
    const bodyDiv = document.createElement('div');
    bodyDiv.style.cssText = 'padding:16px 20px;';

    // Footer with buttons
    const footerDiv = document.createElement('div');
    footerDiv.style.cssText = 'padding:10px 20px 16px; display:flex; justify-content:flex-end; gap:10px;';

    const btnCancel = document.createElement('button');
    btnCancel.type = 'button';
    btnCancel.className = 'btn-cancel';
    btnCancel.textContent = currentLang === 'zh' ? '取消' : 'Cancel';
    btnCancel.style.cssText = 'padding:6px 18px; border-radius:6px; border:1px solid #ccc; background:#f5f5f5; cursor:pointer; font-size:13px;';

    const btnConfirm = document.createElement('button');
    btnConfirm.type = 'button';
    btnConfirm.className = 'btn-confirm';
    btnConfirm.textContent = currentLang === 'zh' ? '确认' : 'Confirm';
    btnConfirm.style.cssText = 'padding:6px 18px; border-radius:6px; border:none; background:#1976d2; color:#fff; cursor:pointer; font-size:13px;';

    footerDiv.appendChild(btnCancel);
    footerDiv.appendChild(btnConfirm);
    dialog.appendChild(titleBar);
    dialog.appendChild(bodyDiv);
    dialog.appendChild(footerDiv);

    let selectEl = null;

    // Capture pluginId at the moment of opening to avoid stale references
    const capturedPluginId = currentRightClickedPluginId;

    // --- Cleanup helper: closes and removes dialog from DOM ---
    let isDialogDestroyed = false;
    const destroyDialog = () => {
        if (isDialogDestroyed) return;
        isDialogDestroyed = true;
        try { dialog.close(); } catch(e){}
        try { if (dialog.parentNode) dialog.parentNode.removeChild(dialog); } catch(e){}
        customModal = null;
        // Remove stale inert / aria-hidden attributes that showModal() may have added
        document.querySelectorAll('[inert]').forEach(el => el.removeAttribute('inert'));
        document.querySelectorAll('[aria-hidden]').forEach(el => el.removeAttribute('aria-hidden'));
        try { if (keptCategoryItem) { keptCategoryItem.classList.remove('keep-open'); keptCategoryItem = null; } } catch(e){}
        try { if (keptDropdown) { keptDropdown.classList.remove('force-open'); keptDropdown = null; } } catch(e){}
        try { if (contextMenu) contextMenu.style.display = 'none'; contextMenuKeepOpen = false; } catch(e){}
    };

    const doCancel = () => {
        destroyDialog();
        lastRightClickedItem = null;
        currentRightClickedPluginId = null;
    };

    // Native <dialog> cancel event (Escape key or backdrop click via ::backdrop)
    dialog.addEventListener('cancel', (e) => {
        e.preventDefault();
        doCancel();
    });

    // Backdrop click to close (click on the dialog's ::backdrop)
    dialog.addEventListener('click', (e) => {
        if (e.target === dialog) {
            // Click was on the backdrop area (outside the content box)
            const rect = dialog.getBoundingClientRect();
            if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) {
                doCancel();
            }
        }
    });

    btnCancel.addEventListener('click', doCancel);

    dialog.addEventListener('close', () => {
        if (!isDialogDestroyed) doCancel();
    });

    if (type === 'new') {
        // ===== Create New Category (supports up to 3-level hierarchy) =====
        titleBar.textContent = currentLang === 'zh' ? '创建新分类' : 'Create New Category';
        btnConfirm.textContent = currentLang === 'zh' ? '创建' : 'Create';

        const inputStyle = 'width:100%; box-sizing:border-box; padding:8px 12px; border:1px solid #ccc; border-radius:6px; font-size:14px; outline:none; margin-top:6px;';
        const labelStyle = 'font-size:13px; color:#555; font-weight:500; margin-top:12px; display:flex; align-items:center; gap:6px;';
        const levelColors = ['#1976d2', '#43a047', '#f57c00'];
        const levelIcons = ['fa-folder', 'fa-folder-open', 'fa-tag'];

        // Level 1 (required)
        const lbl1 = document.createElement('div');
        lbl1.style.cssText = labelStyle + 'margin-top:0;';
        lbl1.innerHTML = `<i class="fas ${levelIcons[0]}" style="color:${levelColors[0]}"></i> ${currentLang === 'zh' ? '一级分类 (必填)' : 'Level 1 Category (required)'}`;
        const input1 = document.createElement('input');
        input1.type = 'text'; input1.style.cssText = inputStyle;
        input1.placeholder = currentLang === 'zh' ? '例如: 转录组分析' : 'e.g. Transcriptomics';

        // Level 2 (optional)
        const level2Row = document.createElement('div');
        level2Row.style.cssText = 'margin-top:8px; display:none;';
        const lbl2 = document.createElement('div');
        lbl2.style.cssText = labelStyle;
        lbl2.innerHTML = `<i class="fas ${levelIcons[1]}" style="color:${levelColors[1]}"></i> ${currentLang === 'zh' ? '二级分类 (可选)' : 'Level 2 Sub-category (optional)'}`;
        const input2 = document.createElement('input');
        input2.type = 'text'; input2.style.cssText = inputStyle;
        input2.placeholder = currentLang === 'zh' ? '例如: 比对工具' : 'e.g. Alignment Tools';
        level2Row.appendChild(lbl2);
        level2Row.appendChild(input2);

        // Level 3 (optional)
        const level3Row = document.createElement('div');
        level3Row.style.cssText = 'margin-top:8px; display:none;';
        const lbl3 = document.createElement('div');
        lbl3.style.cssText = labelStyle;
        lbl3.innerHTML = `<i class="fas ${levelIcons[2]}" style="color:${levelColors[2]}"></i> ${currentLang === 'zh' ? '三级分类 (可选)' : 'Level 3 Sub-category (optional)'}`;
        const input3 = document.createElement('input');
        input3.type = 'text'; input3.style.cssText = inputStyle;
        input3.placeholder = currentLang === 'zh' ? '例如: 基因组比对' : 'e.g. Genome Alignment';
        level3Row.appendChild(lbl3);
        level3Row.appendChild(input3);

        // Add/remove level buttons
        const levelBtnRow = document.createElement('div');
        levelBtnRow.style.cssText = 'margin-top:12px; display:flex; gap:8px;';
        const btnAddLevel = document.createElement('button');
        btnAddLevel.type = 'button';
        btnAddLevel.style.cssText = 'padding:4px 12px; border-radius:4px; border:1px dashed #1976d2; background:transparent; color:#1976d2; cursor:pointer; font-size:12px; display:flex; align-items:center; gap:4px;';
        btnAddLevel.innerHTML = `<i class="fas fa-plus"></i> ${currentLang === 'zh' ? '添加子级' : 'Add Sub-level'}`;
        const btnRemoveLevel = document.createElement('button');
        btnRemoveLevel.type = 'button';
        btnRemoveLevel.style.cssText = 'padding:4px 12px; border-radius:4px; border:1px dashed #e53935; background:transparent; color:#e53935; cursor:pointer; font-size:12px; display:none; align-items:center; gap:4px;';
        btnRemoveLevel.innerHTML = `<i class="fas fa-minus"></i> ${currentLang === 'zh' ? '移除子级' : 'Remove Sub-level'}`;

        let currentLevels = 1;
        const updateLevelUI = () => {
            level2Row.style.display = currentLevels >= 2 ? 'block' : 'none';
            level3Row.style.display = currentLevels >= 3 ? 'block' : 'none';
            btnAddLevel.style.display = currentLevels < 3 ? 'flex' : 'none';
            btnRemoveLevel.style.display = currentLevels > 1 ? 'flex' : 'none';
            if (currentLevels < 2) input2.value = '';
            if (currentLevels < 3) input3.value = '';
            updatePreview();
        };
        btnAddLevel.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); currentLevels = Math.min(3, currentLevels + 1); updateLevelUI(); requestAnimationFrame(() => { if (currentLevels === 2 && input2) input2.focus(); else if (currentLevels === 3 && input3) input3.focus(); }); });
        btnRemoveLevel.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); currentLevels = Math.max(1, currentLevels - 1); updateLevelUI(); });

        // Preview
        const previewDiv = document.createElement('div');
        previewDiv.style.cssText = 'margin-top:14px; padding:10px 14px; background:#f5f7fa; border-radius:6px; font-size:12px; color:#666; min-height:24px;';
        const updatePreview = () => {
            const parts = [input1.value.trim()];
            if (currentLevels >= 2) parts.push(input2.value.trim());
            if (currentLevels >= 3) parts.push(input3.value.trim());
            const filled = parts.filter(v => v);
            if (filled.length === 0) {
                previewDiv.innerHTML = `<span style="color:#aaa;">${currentLang === 'zh' ? '预览: 请输入分类名称' : 'Preview: Enter category name'}</span>`;
            } else {
                const breadcrumb = filled.map((p, i) => `<span style="color:${levelColors[i]}; font-weight:500;">${p}</span>`).join(' <i class="fas fa-chevron-right" style="font-size:10px; color:#bbb; margin:0 4px;"></i> ');
                previewDiv.innerHTML = `<span style="color:#333;">${currentLang === 'zh' ? '路径: ' : 'Path: '}</span>${breadcrumb}`;
            }
        };
        [input1, input2, input3].forEach(inp => inp.addEventListener('input', updatePreview));

        bodyDiv.appendChild(lbl1);
        bodyDiv.appendChild(input1);
        bodyDiv.appendChild(level2Row);
        bodyDiv.appendChild(level3Row);
        levelBtnRow.appendChild(btnAddLevel);
        levelBtnRow.appendChild(btnRemoveLevel);
        bodyDiv.appendChild(levelBtnRow);
        bodyDiv.appendChild(previewDiv);
        updatePreview();

        // Enter to confirm on any input
        [input1, input2, input3].forEach(inp => {
            inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); btnConfirm.click(); } });
        });

        btnConfirm.addEventListener('click', async () => {
            const v1 = input1.value.trim();
            if (!v1) { _showToast(t('name_empty'), 'warning'); input1.focus(); return; }
            if (!capturedPluginId) { await _showInlineAlert(currentLang === 'zh' ? '未选中插件，请重试' : 'No plugin selected, please try again'); destroyDialog(); return; }
            const parts = [v1];
            if (currentLevels >= 2 && input2.value.trim()) parts.push(input2.value.trim());
            if (currentLevels >= 3 && input3.value.trim()) parts.push(input3.value.trim());
            const categoryPath = parts.join(' > ');

            destroyDialog();
            updatePluginCategory(capturedPluginId, categoryPath, 'set');
        });

    } else {
        // ===== Move to existing category =====
        titleBar.textContent = currentLang === 'zh' ? '移动到已有分类' : 'Move to Existing Category';
        btnConfirm.textContent = currentLang === 'zh' ? '确认' : 'Confirm';
        const buildTree = (paths) => {
            const root = { children: {} };
            (paths || []).forEach((p) => {
                const parts = String(p || '').split(' > ').map(s => s.trim()).filter(Boolean);
                if (parts.length === 0) return;
                let node = root;
                for (const part of parts) {
                    if (!node.children[part]) node.children[part] = { children: {} };
                    node = node.children[part];
                }
            });
            return root;
        };

        const existingPaths = Array.from(new Set((options || []).map(x => String(x || '').trim()).filter(Boolean))).sort();
        const tree = buildTree(existingPaths);

        const pickerWrap = document.createElement('div');
        pickerWrap.style.cssText = 'display:flex;flex-direction:column;gap:8px;';

        const helper = document.createElement('div');
        helper.style.cssText = 'font-size:12px;color:#666;';
        helper.textContent = currentLang === 'zh'
            ? '点击左侧分类后，右侧会展开子级；可在任意层级点击确认。'
            : 'Click a category to expand children on the right; you can confirm at any level.';

        const columns = document.createElement('div');
        columns.style.cssText = 'display:flex;gap:10px;min-height:220px;';

        const preview = document.createElement('div');
        preview.style.cssText = 'margin-top:2px;padding:8px 10px;background:#f5f7fa;border-radius:6px;font-size:12px;color:#555;word-break:break-word;';

        pickerWrap.appendChild(helper);
        pickerWrap.appendChild(columns);
        pickerWrap.appendChild(preview);
        bodyDiv.appendChild(pickerWrap);

        let selectedParts = [];

        const renderColumns = () => {
            columns.innerHTML = '';

            const renderOneColumn = (parentNode, activeName, level, trailParts) => {
                const names = Object.keys(parentNode.children || {});
                if (names.length === 0) return null;

                const col = document.createElement('div');
                col.style.cssText = 'flex:1;min-width:140px;max-height:240px;overflow:auto;border:1px solid #e0e0e0;border-radius:8px;background:#fff;';

                names.forEach((name) => {
                    const child = parentNode.children[name];
                    const hasChild = Object.keys(child.children || {}).length > 0;
                    const row = document.createElement('div');
                    const isActive = activeName === name;
                    row.style.cssText = `padding:8px 10px;cursor:pointer;display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid #f2f2f2;background:${isActive ? '#e8f0fe' : '#fff'};color:${isActive ? '#1565c0' : '#333'};font-size:13px;`;
                    row.innerHTML = `<span style="display:flex;align-items:center;gap:6px;"><i class="fas ${hasChild ? 'fa-folder-open' : 'fa-folder'}" style="color:${hasChild ? '#43a047' : '#90a4ae'};font-size:12px;"></i>${name}</span>${hasChild ? '<i class="fas fa-chevron-right" style="font-size:10px;color:#90a4ae;"></i>' : ''}`;
                    row.onclick = () => {
                        selectedParts = trailParts.slice(0, level);
                        selectedParts[level] = name;
                        renderColumns();
                    };
                    col.appendChild(row);
                });

                return col;
            };

            // 第一列（一级）
            const col0 = renderOneColumn(tree, selectedParts[0], 0, []);
            if (col0) columns.appendChild(col0);

            // 后续列（按当前选择逐级展开）
            let node = tree;
            for (let lv = 0; lv < selectedParts.length; lv++) {
                const seg = selectedParts[lv];
                if (!seg || !node.children[seg]) break;
                node = node.children[seg];
                const nextCol = renderOneColumn(node, selectedParts[lv + 1], lv + 1, selectedParts);
                if (!nextCol) break;
                columns.appendChild(nextCol);
            }

            const selectedPath = selectedParts.filter(Boolean).join(' > ');
            preview.innerHTML = selectedPath
                ? `<span style="color:#333;">${currentLang === 'zh' ? '目标分类: ' : 'Target category: '}</span><span style="font-weight:600;color:#1565c0;">${selectedPath}</span>`
                : `<span style="color:#999;">${currentLang === 'zh' ? '请先选择分类' : 'Please select a category'}</span>`;
        };

        if (existingPaths.length > 0) {
            selectedParts = existingPaths[0].split(' > ').map(s => s.trim()).filter(Boolean);
        }
        renderColumns();

        btnConfirm.addEventListener('click', async () => {
            const val = selectedParts.filter(Boolean).join(' > ');
            if (!val) { _showToast(t('name_empty'), 'warning'); return; }
            destroyDialog();
            // Find bilingual category object from allPlugins
            let bilingualCat = null;
            for (const p of allPlugins) {
                const cats = Array.isArray(p.category) ? p.category : [p.category];
                for (const c of cats) {
                    if (typeof c === 'object' && c !== null) {
                        const lbl = getCategoryLabel(c);
                        if (lbl === val) { bilingualCat = c; break; }
                    }
                }
                if (bilingualCat) break;
            }
            if (bilingualCat) {
                updatePluginCategory(capturedPluginId, bilingualCat, 'move');
            } else {
                updatePluginCategory(capturedPluginId, val, 'set');
            }
        });
    }

    // Append to body, store reference, and show as native modal
    document.body.appendChild(dialog);
    customModal = dialog;
    dialog.showModal();

    if (!document.getElementById('native-dialog-backdrop-style')) {
        const style = document.createElement('style');
        style.id = 'native-dialog-backdrop-style';
        style.textContent = 'dialog.native-category-dialog::backdrop { background: rgba(0,0,0,0.4); }';
        document.head.appendChild(style);
    }

    // Focus first input after dialog is shown
    // Use dialog.querySelector to avoid block-scope reference issues with local input variables
    const focusFirstInput = () => {
        if (!dialog.open) return;
        // Ensure nothing inside dialog is accidentally inert
        dialog.querySelectorAll('[inert]').forEach(el => el.removeAttribute('inert'));
        const firstInput = dialog.querySelector('input[type="text"]');
        if (firstInput) { firstInput.focus(); firstInput.click(); }
    };
    requestAnimationFrame(focusFirstInput);
    setTimeout(focusFirstInput, 100);
    setTimeout(focusFirstInput, 250);
}



async function updatePluginCategory(pluginId, category, action = 'add') {

    if (!pluginId) { await _showInlineAlert(currentLang === 'zh' ? '无效的插件ID' : 'Invalid plugin ID'); return; }
    const res = await post('/update-plugin-category', { pluginId, category, action });
    if (res.status === 'success') {
        // Also update in-memory allPlugins for immediate UI consistency
        const p = allPlugins.find(x => x.id === pluginId);
        if (p && action === 'move' && typeof category === 'object') {
            p.category = category;
        }
        await init();
        try { 
            if (action === 'remove') {
                _showToast(currentLang === 'zh' ? '已从该分类移除' : 'Removed from category', 'success', 2200);
            } else {
                _showToast(t('move_success'), 'success', 2200);
            }
        } catch(e){}
    } else {
        await _showInlineAlert(t('failed_prefix') + (res.message || ''));
    }

    // close context menu and cleanup any kept-open UI state
    try { if (contextMenu) contextMenu.style.display = 'none'; contextMenuKeepOpen = false; } catch(e){}
    try { if (keptCategoryItem) { keptCategoryItem.classList.remove('keep-open'); keptCategoryItem = null; } if (keptDropdown) { keptDropdown.classList.remove('force-open'); keptDropdown = null; } lastRightClickedItem = null; currentRightClickedPluginId = null; } catch(e){}
}

async function uninstallPlugin(pluginId) {
    const ok = await _showInlineConfirm(currentLang === 'zh' ? "确定要卸载吗？" : "Are you sure to uninstall?", {
        title: currentLang === 'zh' ? '卸载插件' : 'Uninstall Plugin',
        okText: currentLang === 'zh' ? '卸载' : 'Uninstall',
        cancelText: currentLang === 'zh' ? '取消' : 'Cancel',
        danger: true
    });
    if (!ok) return;
    log(`[USER] Uninstalling plugin: ${pluginId}`);
    const res = await post('/uninstall-plugin', { pluginId });
    if (res.status === 'success') {
        const activeTabs = Object.values(tabs).filter(t => t.config && t.config.id === pluginId);
        activeTabs.forEach(t => {
            closeTab(t.id, { stopPropagation: ()=>{} }); // 模拟事件对象
        });
        init();
        _showToast(t('success'), 'success', 2200);
        try { if (keptCategoryItem) { keptCategoryItem.classList.remove('keep-open'); keptCategoryItem = null; } if (keptDropdown) { keptDropdown.classList.remove('force-open'); keptDropdown = null; } if (contextMenu) contextMenu.style.display = 'none'; contextMenuKeepOpen = false; } catch(e){}
    } else {
        await _showInlineAlert(t('failed_prefix') + res.message);
        try { if (keptCategoryItem) { keptCategoryItem.classList.remove('keep-open'); keptCategoryItem = null; } if (keptDropdown) { keptDropdown.classList.remove('force-open'); keptDropdown = null; } } catch(e){}
    }
}

// ==========================================
// 4. 功能面板实现
// ==========================================

// --- B. 工作流构建器 ---
// Global workflow working directory (shared across all workflow tabs)
let wfGlobalWorkDir = '';
let wfLastRunOutputDir = '';

function openWorkflowTab() {
    const tabId = `wf-${Date.now()}`;
    tabs[tabId] = { id: tabId, type: 'workflow' };
    createTabFrame(tabId, t('nav-workflow'), (container) => renderWorkflowUI(container, tabId));
}

let _workflowCanvasMod = null;
function _getWorkflowCanvasModule() {
    if (!_workflowCanvasMod) _workflowCanvasMod = require('./workflow-canvas');
    return _workflowCanvasMod;
}

let _vectorEditorMod = null;
function _getVectorEditorModule() {
    if (!_vectorEditorMod) _vectorEditorMod = require('./vector-editor');
    return _vectorEditorMod;
}

function renderWorkflowUI(container, tabId) {
    return _getWorkflowCanvasModule().renderWorkflowUI(container, tabId, {
        _formatWorkflowInfoValue, _isWorkflowParameterModified, _showInlineAlert,
        _showInlineConfirm, _showToast, _showWorkflowExportDialog, _showWorkflowImportDialog,
        _workflowParameterDefaultValue, appendWorkflowLog, attachLogArchiveLink,
        autoGroupFiles, autoGroupReplicates, autoPairFiles, bindRunLogTarget,
        createSearchableSelectWidget, evaluateLogic, fileGroupDisplayName, fileGroupTypeLabel,
        finishRunLogStream, getCategoryLabel, getPluginText, isFileGroupingEnabled,
        isSystemLogFile, openRunOutputDirectory, path, post, removeFileGroupAt,
        renderSharedTagSelectWidget, showDockerPullFailedDialog, showFileGroupPreview,
        showFilePreview, startRunLogStream, t, tabs,
        get currentLang() { return currentLang; },
        get API_BASE() { return API_BASE; },
        get allPlugins() { return allPlugins; },
        get activeWorkflowRuns() { return activeWorkflowRuns; },
        set activeWorkflowRuns(v) { activeWorkflowRuns = v; },
        get stopWorkflowScheduling() { return stopWorkflowScheduling; },
        set stopWorkflowScheduling(v) { stopWorkflowScheduling = v; },
        get wfGlobalWorkDir() { return wfGlobalWorkDir; },
        set wfGlobalWorkDir(v) { wfGlobalWorkDir = v; },
        get wfLastRunOutputDir() { return wfLastRunOutputDir; },
        set wfLastRunOutputDir(v) { wfLastRunOutputDir = v; },
    });
}

function _pluginStoreKind(p) {
    const raw = String((p && (p.registry_kind || p.type)) || '').toLowerCase();
    return raw.startsWith('r') ? 'r' : 'cli';
}

function _cleanPluginStoreText(value) {
    return String(value || '')
        .replace(/\uFFFD+/g, '');
}

function _pluginStoreCategory(p) {
    return _cleanPluginStoreText(getCategoryLabel(p && p.category));
}

function _pluginStoreDeveloper(p) {
    const signature = p && p.developer_signature;
    return _cleanPluginStoreText(signature && typeof signature === 'object' ? signature.developer : '');
}

function _pluginStoreSearchText(p) {
    return [
        p && p.id,
        _cleanPluginStoreText(getPluginText(p && p.name)),
        _cleanPluginStoreText(getPluginText(p && p.description)),
        _pluginStoreCategory(p),
        _pluginStoreDeveloper(p),
        p && p.docker_image,
        Array.isArray(p && p.packages) ? p.packages.join(' ') : ''
    ].filter(Boolean).join(' ').toLowerCase();
}

function _pluginStoreDownloadCount(p) {
    if (!p || !p.install_count_available) return null;
    const count = Number(p.install_count);
    return Number.isFinite(count) ? Math.max(0, count) : null;
}

function _sortPluginStoreByDownloads(plugins) {
    return [...(plugins || [])].sort((a, b) => {
        const aCount = _pluginStoreDownloadCount(a);
        const bCount = _pluginStoreDownloadCount(b);
        if (aCount === null && bCount === null) return 0;
        if (aCount === null) return 1;
        if (bCount === null) return -1;
        return bCount - aCount;
    });
}

let _pluginStoreTabMod = null;
function openPluginStoreTab(pluginId = '') {
    if (!_pluginStoreTabMod) _pluginStoreTabMod = require('./plugin-store-tab');
    return _pluginStoreTabMod.openPluginStoreTab(pluginId, {
        _cleanPluginStoreText, _pluginStoreCategory, _pluginStoreDeveloper, _pluginStoreDownloadCount, _pluginStoreKind, _pluginStoreSearchText, _showToast, _sortPluginStoreByDownloads, createTabFrame, escapeHtml, finishAutoCloseInstallLog, getCategoryLabel, getPluginText, init, ipcRenderer, log, switchTab, t, tabs,
        get currentLang() { return currentLang; },
    });
}

// --- C. 安装插件面板 ---
function openInstallTab() {
    const tabId = 'sys-install'; 
    if (tabs[tabId]) { switchTab(tabId); return; }
    createTabFrame(tabId, t('nav-install'), (contentEl) => { 
        tabs[tabId] = { id: tabId, type: 'system', logUI: null }; 
        
        contentEl.innerHTML = `
            <div class="tool-header"><div class="tool-title"><i class="fas fa-puzzle-piece"></i> ${t('nav-install')}</div></div>
            <div id="plugin-install-zone">
                <i class="fas fa-cloud-upload-alt" style="font-size: 50px; margin-bottom: 15px;"></i>
                <div style="font-size: 18px; font-weight: bold;">${t('install-drop-hint')}</div>
            </div>
            <div class="local-log-container">
                <div class="local-log-header"><i class="fas fa-terminal"></i> ${t('log-header')}</div>
                <div class="local-log-box"></div>
            </div>`;
            
        tabs[tabId].logUI = contentEl.querySelector('.local-log-box');
        const zone = contentEl.querySelector('#plugin-install-zone');

        const installZipFiles = async (fileList) => {
            const droppedFiles = Array.from(fileList || []);
            if (!droppedFiles.length) return;

            const zipFiles = droppedFiles.filter(f => f && f.path && String(f.name || '').toLowerCase().endsWith('.zip'));
            if (!zipFiles.length) {
                alert(t('zip_only'));
                return;
            }

            const skipped = droppedFiles.length - zipFiles.length;
            if (skipped > 0) {
                log(`[WARN] Skipped ${skipped} non-zip file(s).`);
            }

            const successList = [];
            const failedList = [];
            for (let i = 0; i < zipFiles.length; i++) {
                const file = zipFiles[i];
                const filePath = file.path;
                log(`[SYSTEM] Installing (${i + 1}/${zipFiles.length}): ${file.name} (${filePath})`);
                const res = await post('/install-plugin-panel', { zipPath: filePath });
                if (res && res.status === 'success') {
                    if (res.pluginId) {
                        try {
                            await ipcRenderer.invoke('record-plugin-install-history', {
                                pluginId: res.pluginId,
                                version: res.version || '',
                                source: 'manual-zip'
                            });
                        } catch (e) {
                            log(`[WARN] Failed to record local install history: ${e.message || e}`);
                        }
                    }
                    successList.push(file.name);
                } else {
                    failedList.push(`${file.name}: ${(res && res.message) || 'unknown error'}`);
                }
            }

            if (successList.length > 0) {
                _showToast((currentLang === 'zh'
                    ? `安装成功 ${successList.length} 个插件，请重新打开相关工具以生效`
                    : `${successList.length} plugin(s) installed successfully. Reopen tools to apply changes.`), 'success', 3500);
                init();
            }
            if (failedList.length > 0) {
                const failMsg = (currentLang === 'zh' ? '以下插件安装失败:\n' : 'Failed to install:\n') + failedList.join('\n');
                await _showInlineAlert(failMsg, { title: currentLang === 'zh' ? '批量安装失败' : 'Batch Install Failed' });
            }
        };

        zone.style.cursor = 'pointer';
        zone.title = currentLang === 'zh' ? '点击选择 .zip 插件包，或直接拖拽到此处' : 'Click to select .zip plugin packages, or drag files here';
        zone.onclick = async (e) => {
            if (e.target && e.target.tagName === 'INPUT') return;
            const picked = await window.__pgPickFiles({
                multiple: true,
                title: currentLang === 'zh' ? '选择插件安装包 (.zip)' : 'Select Plugin ZIP Package(s)',
                filters: [{ name: 'Plugin ZIP', extensions: ['zip'] }]
            });
            await installZipFiles(picked);
        };

        zone.ondragover = e => { e.preventDefault(); e.stopPropagation(); zone.style.borderColor = '#2196F3'; zone.style.backgroundColor = '#e3f2fd'; };
        zone.ondragleave = e => { zone.style.borderColor = '#bbb'; zone.style.backgroundColor = '#fafafa'; };
        zone.ondrop = async e => {
            e.preventDefault(); e.stopPropagation();
            zone.style.borderColor = '#bbb'; zone.style.backgroundColor = '#fafafa';
            await installZipFiles((e.dataTransfer && e.dataTransfer.files) || []);
        };
    });
}

// --- Community Toast notification (replaces alert() to avoid Electron focus bug) ---
function _showToast(msg, type = 'warning', duration = 3500) {
    let container = document.getElementById('_app-toast-container');
    if (!container) {
        container = document.createElement('div');
        container.id = '_app-toast-container';
        container.style.cssText = 'position:fixed;top:18px;left:50%;transform:translateX(-50%);z-index:100000;display:flex;flex-direction:column;align-items:center;gap:8px;pointer-events:none;';
        document.body.appendChild(container);
    }
    const colors = { warning: '#ff9800', error: '#e53935', success: '#43a047', info: '#1976d2' };
    const icons  = { warning: 'exclamation-circle', error: 'times-circle', success: 'check-circle', info: 'info-circle' };
    const toast = document.createElement('div');
    toast.style.cssText = `pointer-events:auto;background:#fff;color:#333;border-left:4px solid ${colors[type]||colors.info};padding:10px 20px;border-radius:8px;box-shadow:0 4px 20px rgba(0,0,0,.18);font-size:14px;max-width:440px;display:flex;align-items:center;gap:10px;opacity:0;transition:opacity .25s,transform .25s;transform:translateY(-12px);`;
    toast.innerHTML = `<i class="fas fa-${icons[type]||icons.info}" style="color:${colors[type]||colors.info};font-size:16px;"></i><span>${msg}</span>`;
    container.appendChild(toast);
    requestAnimationFrame(() => { toast.style.opacity = '1'; toast.style.transform = 'translateY(0)'; });
    setTimeout(() => {
        toast.style.opacity = '0'; toast.style.transform = 'translateY(-12px)';
        setTimeout(() => toast.remove(), 300);
    }, duration);
    return toast;
}

function _showInlineAlert(message, opts = {}) {
    const zh = currentLang === 'zh';
    return new Promise((resolve) => {
        const existing = document.getElementById('_app-inline-alert');
        if (existing) existing.remove();

        const backdrop = document.createElement('div');
        backdrop.id = '_app-inline-alert';
        backdrop.style.cssText = 'position:fixed;inset:0;z-index:100001;background:rgba(0,0,0,0.12);display:flex;align-items:center;justify-content:center;padding:20px;';

        const panel = document.createElement('div');
        panel.style.cssText = 'width:min(520px, calc(100vw - 32px));background:#fff;border-radius:12px;box-shadow:0 12px 36px rgba(0,0,0,.22);border:1px solid #e0e0e0;overflow:hidden;';
        panel.innerHTML = `
            <div style="padding:14px 18px;border-bottom:1px solid #eee;font-size:16px;font-weight:700;color:#333;display:flex;align-items:center;gap:8px;">
                <i class="fas fa-exclamation-circle" style="color:#e53935;"></i>
                ${escapeHtml(opts.title || (zh ? '运行失败' : 'Run Failed'))}
            </div>
            <div style="padding:18px;color:#444;font-size:14px;line-height:1.7;word-break:break-word;white-space:pre-wrap;">${escapeHtml(String(message || ''))}</div>
            <div style="padding:0 18px 18px;display:flex;justify-content:flex-end;gap:10px;">
                <button type="button" class="_app-alert-ok" style="padding:8px 16px;border:none;background:#1976d2;color:#fff;border-radius:8px;cursor:pointer;">${escapeHtml(opts.okText || (zh ? '确定' : 'OK'))}</button>
            </div>
        `;
        backdrop.appendChild(panel);
        document.body.appendChild(backdrop);

        const close = () => {
            backdrop.remove();
            scheduleWebContentsFocusRestore('inline-alert-close');
            resolve(true);
        };

        backdrop.addEventListener('click', (ev) => {
            if (ev.target === backdrop) close();
        });

        const okBtn = panel.querySelector('._app-alert-ok');
        okBtn.onclick = close;

        requestAnimationFrame(() => {
            try { okBtn.focus(); } catch (e) {}
            scheduleWebContentsFocusRestore('inline-alert-open');
        });
    });
}

function _showInlineConfirm(message, opts = {}) {
    const zh = currentLang === 'zh';
    return new Promise((resolve) => {
        const existing = document.getElementById('_app-inline-confirm');
        if (existing) existing.remove();

        const backdrop = document.createElement('div');
        backdrop.id = '_app-inline-confirm';
        backdrop.style.cssText = 'position:fixed;inset:0;z-index:100001;background:rgba(0,0,0,0.12);display:flex;align-items:center;justify-content:center;padding:20px;';

        const panel = document.createElement('div');
        panel.style.cssText = 'width:min(420px, calc(100vw - 32px));background:#fff;border-radius:12px;box-shadow:0 12px 36px rgba(0,0,0,.22);border:1px solid #e0e0e0;overflow:hidden;';
        panel.innerHTML = `
            <div style="padding:14px 18px;border-bottom:1px solid #eee;font-size:16px;font-weight:700;color:#333;display:flex;align-items:center;gap:8px;">
                <i class="fas fa-exclamation-triangle" style="color:#fb8c00;"></i>
                ${escapeHtml(opts.title || (zh ? '请确认操作' : 'Confirm Action'))}
            </div>
            <div style="padding:18px;color:#444;font-size:14px;line-height:1.7;word-break:break-word;">${escapeHtml(message)}</div>
            <div style="padding:0 18px 18px;display:flex;justify-content:flex-end;gap:10px;">
                <button type="button" class="_app-confirm-cancel" style="padding:8px 16px;border:1px solid #d0d0d0;background:#f7f7f7;color:#333;border-radius:8px;cursor:pointer;">${escapeHtml(opts.cancelText || (zh ? '取消' : 'Cancel'))}</button>
                <button type="button" class="_app-confirm-ok" style="padding:8px 16px;border:none;background:${opts.danger ? '#c62828' : '#1976d2'};color:#fff;border-radius:8px;cursor:pointer;">${escapeHtml(opts.okText || (zh ? '确定' : 'OK'))}</button>
            </div>
        `;
        backdrop.appendChild(panel);
        document.body.appendChild(backdrop);

        const close = (result) => {
            backdrop.remove();
            scheduleWebContentsFocusRestore('inline-confirm-close');
            resolve(result);
        };

        backdrop.addEventListener('click', (ev) => {
            if (ev.target === backdrop) close(false);
        });
        panel.querySelector('._app-confirm-cancel').onclick = () => close(false);
        panel.querySelector('._app-confirm-ok').onclick = () => close(true);
        requestAnimationFrame(() => {
            try { panel.querySelector('._app-confirm-ok').focus(); } catch (e) {}
            scheduleWebContentsFocusRestore('inline-confirm-open');
        });
    });
}

function _showWorkflowExportDialog(options = {}) {
    const zh = currentLang === 'zh';
    const initialDescription = String(options.description || '').trim();
    const initialIncludeParams = options.includeParams === true;
    return new Promise((resolve) => {
        const existing = document.getElementById('_workflow-share-dialog');
        if (existing) existing.remove();
        const backdrop = document.createElement('div');
        backdrop.id = '_workflow-share-dialog';
        backdrop.style.cssText = 'position:fixed;inset:0;z-index:100001;background:rgba(15,23,42,.32);display:flex;align-items:center;justify-content:center;padding:20px;';
        const panel = document.createElement('div');
        panel.style.cssText = 'width:min(560px,calc(100vw - 32px));background:#fff;border-radius:14px;box-shadow:0 18px 52px rgba(0,0,0,.28);border:1px solid #dfe3e8;overflow:hidden;';
        panel.innerHTML = `
            <div style="padding:15px 20px;border-bottom:1px solid #e8eaed;font-size:17px;font-weight:700;color:#263238;display:flex;align-items:center;gap:9px;">
                <i class="fas fa-file-export" style="color:#546e7a;"></i>
                ${zh ? '导出工作流设置' : 'Workflow Export Settings'}
            </div>
            <div style="padding:18px 20px;display:flex;flex-direction:column;gap:16px;color:#37474f;font-size:13px;">
                <label style="display:flex;align-items:flex-start;gap:9px;cursor:pointer;padding:10px 12px;border:1px solid #dce3e8;border-radius:9px;background:#f8fafb;">
                    <input type="checkbox" class="_wf-export-params" style="margin-top:2px;accent-color:#1976d2;">
                    <span><strong>${zh ? '导出参数配置' : 'Export parameter settings'}</strong><br><small style="color:#78909c;">${zh ? '仅包含插件参数；输入文件和输出路径始终不会导出。' : 'Includes plugin parameters only. Input files and output paths are never exported.'}</small></span>
                </label>
                <label style="display:flex;flex-direction:column;gap:7px;">
                    <span style="font-weight:650;">${zh ? '分享说明' : 'Sharing notes'}</span>
                    <textarea class="_wf-export-description" rows="6" maxlength="4000" placeholder="${zh ? '填写用途、运行建议、注意事项等；对方导入时会看到此说明。' : 'Describe the purpose, run recommendations, or notes. Importers will see this text.'}" style="width:100%;box-sizing:border-box;resize:vertical;min-height:120px;padding:10px 12px;border:1px solid #cfd8dc;border-radius:8px;font:inherit;line-height:1.55;outline:none;"></textarea>
                </label>
            </div>
            <div style="padding:0 20px 18px;display:flex;justify-content:flex-end;gap:10px;">
                <button type="button" class="_wf-share-cancel" style="padding:8px 17px;border:1px solid #cfd8dc;background:#fff;color:#455a64;border-radius:8px;cursor:pointer;">${zh ? '取消' : 'Cancel'}</button>
                <button type="button" class="_wf-share-ok" style="padding:8px 17px;border:none;background:#1976d2;color:#fff;border-radius:8px;cursor:pointer;font-weight:650;">${zh ? '确认导出' : 'Export'}</button>
            </div>`;
        backdrop.appendChild(panel);
        document.body.appendChild(backdrop);
        const description = panel.querySelector('._wf-export-description');
        const includeParams = panel.querySelector('._wf-export-params');
        description.value = initialDescription;
        includeParams.checked = initialIncludeParams;
        const close = (confirmed) => {
            const result = {
                confirmed,
                includeParams: confirmed && includeParams.checked,
                description: confirmed ? description.value.trim() : ''
            };
            backdrop.remove();
            scheduleWebContentsFocusRestore('workflow-export-dialog-close');
            resolve(result);
        };
        backdrop.onclick = (event) => { if (event.target === backdrop) close(false); };
        panel.querySelector('._wf-share-cancel').onclick = () => close(false);
        panel.querySelector('._wf-share-ok').onclick = () => close(true);
        requestAnimationFrame(() => {
            try { description.focus(); } catch (e) {}
            scheduleWebContentsFocusRestore('workflow-export-dialog-open');
        });
    });
}

function _showWorkflowImportDialog(options = {}) {
    const zh = currentLang === 'zh';
    const hasParameters = options.hasParameters === true;
    const missingPlugins = Array.isArray(options.missingPlugins) ? options.missingPlugins : [];
    const description = String(options.description || '').trim();
    return new Promise((resolve) => {
        const existing = document.getElementById('_workflow-share-dialog');
        if (existing) existing.remove();
        const backdrop = document.createElement('div');
        backdrop.id = '_workflow-share-dialog';
        backdrop.style.cssText = 'position:fixed;inset:0;z-index:100001;background:rgba(15,23,42,.32);display:flex;align-items:center;justify-content:center;padding:20px;';
        const panel = document.createElement('div');
        panel.style.cssText = 'width:min(600px,calc(100vw - 32px));max-height:calc(100vh - 40px);background:#fff;border-radius:14px;box-shadow:0 18px 52px rgba(0,0,0,.28);border:1px solid #dfe3e8;overflow:auto;';
        const missingHtml = missingPlugins.length > 0 ? `
            <div style="padding:10px 12px;border:1px solid #ffcc80;border-radius:8px;background:#fff8e1;color:#8d5b00;line-height:1.5;">
                <strong><i class="fas fa-exclamation-triangle"></i> ${zh ? '缺少以下插件' : 'Missing plugins'}</strong>
                <div style="margin-top:5px;word-break:break-all;">${missingPlugins.map(id => `• ${escapeHtml(id)}`).join('<br>')}</div>
            </div>` : '';
        panel.innerHTML = `
            <div style="padding:15px 20px;border-bottom:1px solid #e8eaed;font-size:17px;font-weight:700;color:#263238;display:flex;align-items:center;gap:9px;">
                <i class="fas fa-file-import" style="color:#795548;"></i>
                ${zh ? '导入共享工作流' : 'Import Shared Workflow'}
            </div>
            <div style="padding:18px 20px;display:flex;flex-direction:column;gap:15px;color:#37474f;font-size:13px;">
                <div>
                    <div style="font-weight:650;margin-bottom:7px;">${zh ? '分享说明' : 'Sharing notes'}</div>
                    <div style="max-height:210px;overflow:auto;padding:11px 12px;border:1px solid #dce3e8;border-radius:8px;background:#f8fafb;line-height:1.65;white-space:pre-wrap;word-break:break-word;color:${description ? '#455a64' : '#90a4ae'};">${escapeHtml(description || (zh ? '分享者未填写说明。' : 'No sharing notes were provided.'))}</div>
                </div>
                <label style="display:flex;align-items:flex-start;gap:9px;padding:10px 12px;border:1px solid #dce3e8;border-radius:9px;background:${hasParameters ? '#f8fafb' : '#fafafa'};cursor:${hasParameters ? 'pointer' : 'not-allowed'};opacity:${hasParameters ? '1' : '.68'};">
                    <input type="checkbox" class="_wf-import-params" ${hasParameters ? 'checked' : 'disabled'} style="margin-top:2px;accent-color:#1976d2;">
                    <span><strong>${zh ? '保留参数配置' : 'Keep parameter settings'}</strong><br><small style="color:#78909c;">${hasParameters ? (zh ? '取消勾选后，所有插件使用当前版本的默认参数。' : 'Uncheck to use current plugin defaults for every node.') : (zh ? '该工作流未携带参数配置，将使用默认参数。' : 'This workflow contains no parameter settings; defaults will be used.')}</small></span>
                </label>
                ${missingHtml}
            </div>
            <div style="padding:0 20px 18px;display:flex;justify-content:flex-end;gap:10px;">
                <button type="button" class="_wf-share-cancel" style="padding:8px 17px;border:1px solid #cfd8dc;background:#fff;color:#455a64;border-radius:8px;cursor:pointer;">${zh ? '取消' : 'Cancel'}</button>
                <button type="button" class="_wf-share-ok" style="padding:8px 17px;border:none;background:#1976d2;color:#fff;border-radius:8px;cursor:pointer;font-weight:650;">${zh ? '确认导入' : 'Import'}</button>
            </div>`;
        backdrop.appendChild(panel);
        document.body.appendChild(backdrop);
        const preserveParams = panel.querySelector('._wf-import-params');
        const close = (confirmed) => {
            const result = { confirmed, preserveParams: confirmed && hasParameters && preserveParams.checked };
            backdrop.remove();
            scheduleWebContentsFocusRestore('workflow-import-dialog-close');
            resolve(result);
        };
        backdrop.onclick = (event) => { if (event.target === backdrop) close(false); };
        panel.querySelector('._wf-share-cancel').onclick = () => close(false);
        panel.querySelector('._wf-share-ok').onclick = () => close(true);
        requestAnimationFrame(() => {
            try { panel.querySelector('._wf-share-ok').focus(); } catch (e) {}
            scheduleWebContentsFocusRestore('workflow-import-dialog-open');
        });
    });
}

// Show alerts inline to preserve Electron window focus.
if (!window.__primigeniusAlertPatched) {
    window.__primigeniusAlertPatched = true;
    window.alert = (message) => {
        _showInlineAlert(String(message || ''));
    };
}

// --- D. 社区交流面板 (GitHub Discussions GraphQL API) ---
// GitHub OAuth Device Flow client ID.
const GITHUB_COMMUNITY = {
    owner: 'jianbai-design',
    repo: 'PrimiGenius',
    perPage: 20,
    clientId: 'Ov23liZOLYKETwBJgtxk'
};

const GITHUB_DISCUSSION_CATEGORY_ZH = {
    'Announcements': '公告',
    'General': '综合',
    'Ideas': '想法',
    'Polls': '投票',
    'Q&A': '问答',
    'Show and tell': '作品展示'
};

function _localizeDiscussionCategoryName(name) {
    if (currentLang !== 'zh') return name || '';
    return GITHUB_DISCUSSION_CATEGORY_ZH[name] || name || '';
}

let _ghCommunityMeta = null;
let _ghPinnedDiscussionCache = { ts: 0, numbers: [] };
const _ghCommunityFeedCache = new Map();
const GH_COMMUNITY_FEED_CACHE_TTL = 45000;

function _escapeRegex(s) {
    return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function _parsePinnedDiscussionNumbersFromHtml(html) {
    const text = String(html || '');
    const start = text.search(/id="pinned-discussions"/i);
    if (start < 0) return [];
    const tail = text.slice(start, start + 180000);
    const end = tail.search(/id="discussions"|aria-label="Discussions"|>Discussions<|id="categories"/i);
    const section = end > 0 ? tail.slice(0, end) : tail;
    const p = `/${_escapeRegex(GITHUB_COMMUNITY.owner)}/${_escapeRegex(GITHUB_COMMUNITY.repo)}/discussions/(\\d+)`;
    const re = new RegExp(p, 'gi');
    const set = new Set();
    let m;
    while ((m = re.exec(section))) {
        const n = Number(m[1]);
        if (Number.isFinite(n)) set.add(n);
    }
    return Array.from(set);
}

async function _fetchTextViaHttps(url, timeoutMs = 6500) {
    return await ipcRenderer.invoke('host-http-get', { url, timeoutMs });
}

// Get stored OAuth token from localStorage, or null
let _ghRestorePromise = null, _ghSyncPromise = null, _ghSyncToken = '', _ghSyncedToken = '', _ghAuthVersion = 0;
function _ghNotifyAuth() {
    marketplaceReviewNotice?.refresh();
    Object.values(tabs).forEach(tab => {
        try { Promise.resolve(tab.onGithubAuthChanged?.()).catch(() => {}); } catch (_) {}
    });
}
async function _ghRestoreSharedSession() {
    if (!_ghRestorePromise) _ghRestorePromise = (async () => {
        const version = _ghAuthVersion;
        try {
            const session = await ipcRenderer.invoke('market-session');
            if (version !== _ghAuthVersion) return;
            if (session.token) {
                _ghSetToken(session.token);
                const activeVersion = _ghAuthVersion;
                _ghSyncedToken = session.token;
                try {
                    const list = await ipcRenderer.invoke('market-list');
                    if (activeVersion !== _ghAuthVersion || session.token !== _ghGetToken()) return;
                    if (list && list.user) _ghSetUser({ ..._ghGetUser(), ...list.user });
                } catch (_) {}
                return;
            }
            if (_ghGetToken()) await _ghSyncMarketSession();
        } catch (_) {} // Preserve an existing community session during a network outage.
    })();
    return _ghRestorePromise;
}
async function _ghSyncMarketSession() {
    const token = _ghGetToken();
    if (!token || token === _ghSyncedToken) return;
    if (_ghSyncPromise && _ghSyncToken === token) return _ghSyncPromise;
    const version = _ghAuthVersion;
    _ghSyncToken = token;
    const pending = (async () => {
        const result = await ipcRenderer.invoke('market-login', { token });
        if (version !== _ghAuthVersion || token !== _ghGetToken()) return;
        let account = result.user;
        try { account = (await ipcRenderer.invoke('market-list')).user || account; } catch (_) {}
        if (version !== _ghAuthVersion || token !== _ghGetToken()) return;
        _ghSyncedToken = token;
        _ghSetUser({ ..._ghGetUser(), ...account });
    })();
    _ghSyncPromise = pending;
    try { await pending; } finally { if (_ghSyncPromise === pending) _ghSyncPromise = null; }
}
function _ghGetToken() {
    return localStorage.getItem('gh_oauth_token') || '';
}
function _ghSetToken(token) {
    if (token !== _ghGetToken()) _ghAuthVersion++;
    localStorage.setItem('gh_oauth_token', token);
}
function _ghGetUser() {
    try { return JSON.parse(localStorage.getItem('gh_oauth_user') || 'null'); } catch(e) { return null; }
}
function _ghSetUser(user) {
    const value = user ? JSON.stringify(user) : '';
    if (localStorage.getItem('gh_oauth_user') === value) return;
    localStorage.setItem('gh_oauth_user', value);
    _ghNotifyAuth();
}
function _ghClearAuth() {
    marketplaceReviewNotice?.clear();
    _ghAuthVersion++; _ghSyncedToken = '';
    localStorage.removeItem('gh_oauth_token');
    localStorage.removeItem('gh_oauth_user');
    return ipcRenderer.invoke('market-logout').catch(() => {}).finally(_ghNotifyAuth);
}
ipcRenderer.on('github-session-cleared', () => {
    marketplaceReviewNotice?.clear();
    _ghAuthVersion++; _ghSyncedToken = '';
    localStorage.removeItem('gh_oauth_token'); localStorage.removeItem('gh_oauth_user');
    _ghNotifyAuth();
});

function _ghHeaders(publicRead = false) {
    const h = { 'Accept': 'application/vnd.github+json' };
    const token = _ghGetToken();
    if (token && !publicRead) h['Authorization'] = `token ${token}`;
    return h;
}

function _ghHttpError(resp) {
    const status = Number(resp && resp.status ? resp.status : 0);
    const remaining = _ghGetHeader(resp && resp.headers, 'x-ratelimit-remaining');
    if ((status === 403 || status === 429) && String(remaining) === '0') {
        const resetSeconds = Number(_ghGetHeader(resp && resp.headers, 'x-ratelimit-reset'));
        const hasResetTime = Number.isFinite(resetSeconds) && resetSeconds > 0;
        const resetTime = hasResetTime
            ? new Date(resetSeconds * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
            : '';
        const resetHint = resetTime
            ? (currentLang === 'zh' ? `（预计 ${resetTime} 恢复）` : ` (expected to reset at ${resetTime})`)
            : '';
        if (!_ghGetToken()) {
            return new Error(currentLang === 'zh'
                ? `GitHub 匿名请求额度已用完${resetHint}，请点击页面右上角“登录”并登录 GitHub 后重试。`
                : `The GitHub anonymous request limit has been reached${resetHint}. Please click “Sign in” in the upper-right corner and sign in to GitHub, then retry.`);
        }
        return new Error(currentLang === 'zh'
            ? `GitHub API 请求额度已用完${resetHint}，请稍后重试。`
            : `The GitHub API request limit has been reached${resetHint}. Please retry later.`);
    }
    return new Error(`HTTP ${status}`);
}

let _ghNetworkModeCache = { mode: 'auto', ts: 0 };

function _ghIsRetryableStatus(status) {
    return [408, 425, 429, 500, 502, 503, 504].includes(Number(status || 0));
}

function _ghNetworkPolicyByMode(mode) {
    const m = String(mode || 'auto').toLowerCase();
    if (m === 'cn') {
        return { mode: 'cn', timeoutMs: 3800, retries: 3, backoffMs: 700, perPage: 12 };
    }
    if (m === 'global') {
        return { mode: 'global', timeoutMs: 9000, retries: 1, backoffMs: 900, perPage: GITHUB_COMMUNITY.perPage };
    }
    return { mode: 'auto', timeoutMs: 6500, retries: 2, backoffMs: 800, perPage: 16 };
}

async function _ghGetNetworkMode() {
    const now = Date.now();
    if (_ghNetworkModeCache.mode && (now - _ghNetworkModeCache.ts) < 12000) {
        return _ghNetworkModeCache.mode;
    }
    try {
        const resp = await fetch(auxApiUrl('/podman/network-profile'), { cache: 'no-store' });
        if (resp.ok) {
            const data = await resp.json().catch(() => ({}));
            const mode = (data && data.mode) ? String(data.mode) : 'auto';
            _ghNetworkModeCache = { mode, ts: now };
            return mode;
        }
    } catch (e) {}
    _ghNetworkModeCache = { mode: 'auto', ts: now };
    return 'auto';
}

function _ghGetHeader(headers, name) {
    if (!headers) return '';
    if (typeof Headers !== 'undefined' && headers instanceof Headers) {
        return headers.get(name) || '';
    }
    const target = String(name || '').toLowerCase();
    for (const key of Object.keys(headers || {})) {
        if (String(key).toLowerCase() === target) return headers[key] || '';
    }
    return '';
}

function _ghFetchCandidateUrls(url, options, mode) {
    return publicGithubCandidates(url, options, mode);
}

function _ghFetchOnce(url, options, timeoutMs, externalController) {
    const ac = externalController || new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    return fetch(url, { ...(options || {}), signal: ac.signal })
        .finally(() => clearTimeout(timer));
}

async function _ghFetchFastest(urls, options, timeoutMs, mode, originalUrl) {
    const expectsList = /\/(?:issues|discussions)(?:\/\d+\/comments)?$/.test(new URL(originalUrl).pathname);
    return raceGithubReads(urls, async (url, controller) => {
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const resp = await _ghFetchOnce(url, { ...options, credentials: 'omit', redirect: 'error' }, timeoutMs, controller);
            if (!resp.ok) throw _ghHttpError(resp);
            const value = await resp.clone().json();
            if (!value || typeof value !== 'object' || (expectsList && !Array.isArray(value))) {
                throw new Error('GitHub returned an invalid public response');
            }
            return resp;
        } finally {
            clearTimeout(timer);
        }
    }, mode === 'cn' ? 0 : 600);
}

async function _ghFetch(url, options, cfg) {
    const mode = await _ghGetNetworkMode();
    const policy = _ghNetworkPolicyByMode(mode);
    const timeoutMs = Number((cfg && cfg.timeoutMs) || policy.timeoutMs);
    const retries = Number((cfg && cfg.retries) ?? policy.retries);
    const backoffMs = Number((cfg && cfg.backoffMs) || policy.backoffMs);
    const retryOnHttp = (cfg && cfg.retryOnHttp) || _ghIsRetryableStatus;
    const allowRetry = !(cfg && cfg.noRetry);

    let lastErr = null;
    for (let i = 0; i <= retries; i++) {
        try {
            const candidateUrls = _ghFetchCandidateUrls(url, options, mode);
            const resp = candidateUrls.length > 1
                ? await _ghFetchFastest(candidateUrls, options, timeoutMs, mode, url)
                : await _ghFetchOnce(url, options, timeoutMs);
            const canRetryHttp = allowRetry && i < retries && typeof retryOnHttp === 'function' && retryOnHttp(resp.status);
            if (canRetryHttp) {
                await new Promise(r => setTimeout(r, backoffMs * (i + 1)));
                continue;
            }
            return resp;
        } catch (e) {
            lastErr = e;
            if (!allowRetry || i >= retries) break;
            await new Promise(r => setTimeout(r, backoffMs * (i + 1)));
        }
    }
    if (lastErr && lastErr.name === 'AggregateError' && Array.isArray(lastErr.errors) && lastErr.errors.length) {
        lastErr = lastErr.errors[0];
    }
    if (lastErr && lastErr.name === 'AbortError') {
        throw new Error(currentLang === 'zh' ? '网络请求超时，请稍后重试' : 'Request timed out, please retry');
    }
    throw lastErr || new Error(currentLang === 'zh' ? '网络请求失败' : 'Network request failed');
}

async function _ghFetchJson(url, options, cfg) {
    const resp = await _ghFetch(url, options, cfg);
    const data = await resp.json().catch(() => ({}));
    return { resp, data };
}

async function _ghGraphQL(query, variables, requireAuth) {
    const token = _ghGetToken();
    if (requireAuth && !token) {
        throw new Error(currentLang === 'zh' ? '需要登录 GitHub 才能执行该操作' : 'GitHub login required for this action');
    }

    const headers = {
        'Accept': 'application/vnd.github+json',
        'Content-Type': 'application/json'
    };
    if (token) headers['Authorization'] = `bearer ${token}`;

    const resp = await _ghFetch('https://api.github.com/graphql', {
        method: 'POST',
        headers,
        body: JSON.stringify({ query, variables: variables || {} })
    }, { retries: 2 });

    const payload = await resp.json().catch(() => ({}));
    const errs = Array.isArray(payload.errors) ? payload.errors : [];
    if (!resp.ok || errs.length > 0) {
        const msg = errs[0] && errs[0].message ? errs[0].message : `HTTP ${resp.status}`;
        throw new Error(msg);
    }
    return payload.data || {};
}

async function _ghLoadCommunityMeta() {
    const q = `
        query($owner: String!, $repo: String!) {
            repository(owner: $owner, name: $repo) {
                id
                discussionCategories(first: 50) {
                    nodes {
                        id
                        name
                        description
                        isAnswerable
                        emoji
                    }
                }
            }
        }
    `;
    const data = await _ghGraphQL(q, { owner: GITHUB_COMMUNITY.owner, repo: GITHUB_COMMUNITY.repo }, true);
    const repo = data.repository;
    if (!repo || !repo.id) throw new Error(currentLang === 'zh' ? '无法读取 Discussions 仓库信息' : 'Failed to load Discussions repository metadata');
    _ghCommunityMeta = {
        repositoryId: repo.id,
        categories: (repo.discussionCategories && repo.discussionCategories.nodes) ? repo.discussionCategories.nodes : []
    };
    return _ghCommunityMeta;
}

async function _ghLoadPinnedDiscussionNumbers(forceRefresh) {
    const token = _ghGetToken();
    if (!token) return [];
    const now = Date.now();
    if (!forceRefresh && _ghPinnedDiscussionCache.ts && (now - _ghPinnedDiscussionCache.ts) < 60000) {
        return _ghPinnedDiscussionCache.numbers;
    }
    const q = `
        query($owner: String!, $repo: String!) {
            repository(owner: $owner, name: $repo) {
                pinnedDiscussions(first: 20) {
                    nodes {
                        number
                    }
                }
            }
        }
    `;
    try {
        const data = await _ghGraphQL(q, { owner: GITHUB_COMMUNITY.owner, repo: GITHUB_COMMUNITY.repo }, true);
        const nodes = (((data || {}).repository || {}).pinnedDiscussions || {}).nodes || [];
        const numbers = nodes.map(n => Number(n.number)).filter(n => Number.isFinite(n));
        _ghPinnedDiscussionCache = { ts: now, numbers };
        return numbers;
    } catch (e) {
        // Ignore and continue with HTML fallback for public repos.
    }

    try {
        const pageUrl = `https://github.com/${GITHUB_COMMUNITY.owner}/${GITHUB_COMMUNITY.repo}/discussions`;
        const html = await _fetchTextViaHttps(pageUrl);
        const numbers = _parsePinnedDiscussionNumbersFromHtml(html);
        _ghPinnedDiscussionCache = { ts: now, numbers };
        return numbers;
    } catch (e) {
        _ghPinnedDiscussionCache = { ts: now, numbers: [] };
        return [];
    }
}

// GitHub Device Flow login
async function ghDeviceLogin() {
    const zh = currentLang === 'zh';
    if (!GITHUB_COMMUNITY.clientId) {
        alert(zh
            ? '未配置 GitHub OAuth App Client ID。'
            : 'GitHub OAuth App Client ID not configured.');
        return null;
    }
    return new Promise((resolve) => {
        const dlg = document.createElement('dialog');
        dlg.style.cssText = 'border:none;border-radius:14px;padding:0;background:#fff;box-shadow:0 8px 40px rgba(0,0,0,0.3);z-index:200000;width:min(420px,calc(100vw - 32px));min-width:0;max-width:420px;margin-left:16px;margin-right:auto;box-sizing:border-box;';

        dlg.innerHTML = `
            <div style="padding:18px 24px 12px;font-size:17px;font-weight:700;color:#333;border-bottom:1px solid #eee;display:flex;align-items:center;gap:10px;">
                <i class="fab fa-github" style="font-size:24px;color:#24292e;"></i>
                ${zh?'登录 GitHub':'Sign in to GitHub'}
            </div>
            <div style="padding:24px;text-align:center;">
                <i class="fas fa-spinner fa-spin" style="font-size:28px;color:#1976d2;"></i>
                <div style="margin-top:12px;color:#666;font-size:14px;">${zh?'正在请求授权码…':'Requesting authorization code…'}</div>
            </div>
        `;
        let cancelled = false;
        const closeDlg = (result) => {
            cancelled = true;
            ipcRenderer.invoke('close-github-auth').catch(() => {});
            try{dlg.close();}catch(e){} try{dlg.remove();}catch(e){} resolve(result);
        };
        dlg.addEventListener('cancel', e => { e.preventDefault(); closeDlg(null); });
        document.body.appendChild(dlg);
        dlg.showModal();

        (async () => {
            try {
                // Request device code
                const codeData = await ipcRenderer.invoke('github-device-flow', {
                    step: 'code',
                    params: { client_id: GITHUB_COMMUNITY.clientId, scope: 'public_repo read:discussion write:discussion read:user' }
                });
                if (cancelled) return;
                const { device_code, user_code, verification_uri, expires_in, interval } = codeData;
                if (!device_code || !user_code || !verification_uri) {
                    throw new Error(codeData.error_description || codeData.error
                        || (zh ? 'GitHub 未返回有效的授权码。' : 'GitHub did not return a valid authorization code.'));
                }
                const verificationUrl = new URL(verification_uri);
                if (verificationUrl.origin !== 'https://github.com' || verificationUrl.pathname !== '/login/device') {
                    throw new Error(zh ? 'GitHub 返回的授权地址无效。' : 'GitHub returned an invalid authorization URL.');
                }
                verificationUrl.searchParams.set('user_code', user_code);
                const verifyUrl = verificationUrl.href;

                // Auto-copy code to clipboard
                try { require('electron').clipboard.writeText(user_code); } catch(e) { navigator.clipboard.writeText(user_code).catch(()=>{}); }

                const openAuthWindow = () => {
                    const rect = dlg.getBoundingClientRect();
                    return ipcRenderer.invoke('open-github-auth', {
                        url: verifyUrl, userCode: user_code, lang: currentLang,
                        codeBounds: { x: rect.x, y: rect.y, width: rect.width, viewportWidth: window.innerWidth }
                    });
                };

                dlg.innerHTML = `
                    <div style="padding:18px 24px 12px;font-size:17px;font-weight:700;color:#333;border-bottom:1px solid #eee;display:flex;align-items:center;gap:10px;">
                        <i class="fab fa-github" style="font-size:24px;color:#24292e;"></i>
                        ${zh?'登录 GitHub':'Sign in to GitHub'}
                    </div>
                    <div style="padding:24px;text-align:center;">
                        <div style="font-size:14px;color:#555;line-height:1.7;margin-bottom:16px;">
                            ${zh?'请在 GitHub 授权页面输入下方授权码。':'Enter the code below on the GitHub authorization page.'}
                        </div>
                        <div style="margin:12px 0 8px;font-size:13px;color:#888;">${zh?'授权码（已自动复制到剪贴板）：':'Authorization code (copied to clipboard):'}</div>
                        <div class="gh-user-code" style="font-size:32px;font-weight:800;letter-spacing:6px;color:#1976d2;font-family:Consolas,'Courier New',monospace;background:#e3f2fd;padding:12px 28px;border-radius:10px;display:inline-block;cursor:pointer;user-select:all;" title="${zh?'点击复制':'Click to copy'}">${escapeHtml(user_code)}</div>
                        <div style="margin-top:8px;font-size:12px;color:#2e7d32;"><i class="fas fa-check-circle"></i> ${zh?'已复制到剪贴板，在授权页面中粘贴即可':'Copied! Paste it in the authorization page'}</div>
                        <div style="margin-top:20px;display:flex;align-items:center;justify-content:center;gap:8px;color:#888;font-size:13px;">
                            <i class="fas fa-spinner fa-spin" style="color:#1976d2;"></i>
                            ${zh?'等待授权中…完成后将自动登录':'Waiting for authorization… will auto-login when done'}
                        </div>
                        <div style="margin-top:12px;display:flex;justify-content:center;gap:8px;flex-wrap:wrap;">
                            <button class="gh-reopen-btn" style="background:none;border:1px solid #ccc;border-radius:6px;padding:5px 12px;cursor:pointer;font-size:12px;color:#555;"><i class="fas fa-redo"></i> ${zh?'重新打开授权页面':'Reopen auth page'}</button>
                            <button class="gh-open-browser-btn" style="background:none;border:1px solid #90caf9;border-radius:6px;padding:5px 12px;cursor:pointer;font-size:12px;color:#1565c0;"><i class="fas fa-external-link-alt"></i> ${zh?'系统浏览器打开':'Open in browser'}</button>
                        </div>
                    </div>
                    <div style="padding:8px 24px 18px;display:flex;justify-content:flex-end;">
                        <button class="dlg-cancel" style="padding:8px 18px;border-radius:6px;border:1px solid #ccc;background:#f5f5f5;cursor:pointer;font-size:13px;">${zh?'取消':'Cancel'}</button>
                    </div>
                `;

                // Copy code on click
                dlg.querySelector('.gh-user-code').onclick = () => {
                    try { require('electron').clipboard.writeText(user_code); } catch(e) { navigator.clipboard.writeText(user_code).catch(()=>{}); }
                    const el = dlg.querySelector('.gh-user-code');
                    el.style.background = '#c8e6c9'; el.style.color = '#2e7d32';
                    setTimeout(() => { el.style.background = '#e3f2fd'; el.style.color = '#1976d2'; }, 1000);
                };

                // Reopen auth window button
                dlg.querySelector('.gh-reopen-btn').onclick = async () => {
                    try { await openAuthWindow(); } catch(e) {}
                };
                const openBrowserBtn = dlg.querySelector('.gh-open-browser-btn');
                if (openBrowserBtn) openBrowserBtn.onclick = () => {
                    try { require('electron').shell.openExternal(verifyUrl); } catch(e) { window.open(verifyUrl, '_blank'); }
                };

                dlg.querySelector('.dlg-cancel').onclick = () => closeDlg(null);
                // Render the code panel before positioning the separate native window.
                try { await openAuthWindow(); } catch(e) {}

                let pollInterval = (interval || 5) * 1000;
                const deadline = Date.now() + (expires_in || 900) * 1000;

                while (Date.now() < deadline && !cancelled) {
                    await new Promise(r => setTimeout(r, pollInterval));
                    if (cancelled || Date.now() >= deadline) break;
                    let tokenData;
                    try {
                        tokenData = await ipcRenderer.invoke('github-device-flow', {
                            step: 'token',
                            params: {
                                client_id: GITHUB_COMMUNITY.clientId,
                                device_code,
                                grant_type: 'urn:ietf:params:oauth:grant-type:device_code'
                            }
                        });
                    } catch (e) { continue; }
                    if (cancelled) return;
                    if (tokenData.access_token) {
                        _ghSetToken(tokenData.access_token);
                        // Close in-app auth window
                        try { await ipcRenderer.invoke('close-github-auth'); } catch(e) {}
                        // Fetch user info
                        try {
                            const userResp = await _ghFetch('https://api.github.com/user', {
                                headers: { 'Authorization': `token ${tokenData.access_token}`, 'Accept': 'application/vnd.github.v3+json' }
                            }, { retries: 2, timeoutMs: 5000 });
                            if (userResp.ok) {
                                const userData = await userResp.json();
                                _ghSetUser({ id: userData.id, login: userData.login, avatar_url: userData.avatar_url, name: userData.name || userData.login });
                            }
                        } catch(e) {}
                        await _ghSyncMarketSession().catch(() => {});
                        closeDlg(tokenData.access_token);
                        return;
                    }
                    if (['expired_token', 'token_expired', 'access_denied'].includes(tokenData.error)) break;
                    if (tokenData.error === 'slow_down') {
                        pollInterval = Math.max(pollInterval + 5000, (Number(tokenData.interval) || 0) * 1000);
                    } else if (tokenData.error !== 'authorization_pending') {
                        throw new Error(tokenData.error_description || tokenData.error
                            || (zh ? 'GitHub 返回的授权状态无效。' : 'GitHub returned an invalid authorization status.'));
                    }
                }
                if (!cancelled) closeDlg(null);
            } catch(e) {
                if (cancelled) return;
                ipcRenderer.invoke('close-github-auth').catch(() => {});
                dlg.innerHTML = `
                    <div style="padding:18px 24px 12px;font-size:17px;font-weight:700;color:#e53935;border-bottom:1px solid #eee;">
                        <i class="fas fa-exclamation-triangle"></i> ${zh?'授权失败':'Authorization Failed'}
                    </div>
                    <div class="gh-auth-error" style="padding:24px;color:#666;font-size:14px;"></div>
                    <div style="padding:8px 24px 18px;display:flex;justify-content:flex-end;">
                        <button class="dlg-cancel" style="padding:8px 18px;border-radius:6px;border:1px solid #ccc;background:#f5f5f5;cursor:pointer;font-size:13px;">${zh?'关闭':'Close'}</button>
                    </div>
                `;
                dlg.querySelector('.gh-auth-error').textContent = e?.message || String(e);
                dlg.querySelector('.dlg-cancel').onclick = () => closeDlg(null);
            }
        })();
    });
}

// Ensure user is logged in; returns token or null
async function ghEnsureAuth() {
    await _ghRestoreSharedSession();
    const token = _ghGetToken();
    if (token) {
        // Verify token is still valid
        try {
            const resp = await _ghFetch('https://api.github.com/user', { headers: { 'Authorization': `token ${token}`, 'Accept': 'application/vnd.github.v3+json' } }, { retries: 1, timeoutMs: 5000 });
            if (resp.ok) { await _ghSyncMarketSession().catch(() => {}); return token; }
            // Token expired/revoked
            await _ghClearAuth();
        } catch(e) {}
    }
    return await ghDeviceLogin();
}

let _communityTabMod = null;
function openCommunityTab(opts) {
    if (!_communityTabMod) _communityTabMod = require('./community-tab');
    return _communityTabMod.openCommunityTab(opts, {
        GH_COMMUNITY_FEED_CACHE_TTL, GITHUB_COMMUNITY, _ghClearAuth, _ghCommunityFeedCache, _ghFetch, _ghGetNetworkMode, _ghGetToken, _ghGetUser, _ghGraphQL, _ghHeaders, _ghHttpError, _ghLoadCommunityMeta, _ghLoadPinnedDiscussionNumbers, _ghNetworkPolicyByMode, _ghRestoreSharedSession, _localizeDiscussionCategoryName, _showToast, createAccountMenu, createTabFrame, escapeHtml, ghDeviceLogin, ghEnsureAuth, ipcRenderer, isLightColor, renderMarkdown, switchTab, t, tabs,
        get currentLang() { return currentLang; },
        get _ghCommunityMeta() { return _ghCommunityMeta; },
        set _ghCommunityMeta(v) { _ghCommunityMeta = v; },
        get _ghPinnedDiscussionCache() { return _ghPinnedDiscussionCache; },
        set _ghPinnedDiscussionCache(v) { _ghPinnedDiscussionCache = v; },
    });
}

// Simple markdown render (no heavy libs)
function renderMarkdown(md) {
    if (!md) return '';
    try {
        marked.setOptions({
            gfm: true,
            breaks: true,
            headerIds: false,
            mangle: false
        });
        return require('./preview-sanitize').default.sanitize(marked.parse(md));
    } catch (e) {
        // fallback: escape and return
        const div = document.createElement('div');
        div.textContent = md;
        return div.innerHTML;
    }
}

function escapeHtml(s) {
    const div = document.createElement('div');
    div.textContent = s;
    return div.innerHTML;
}

function isLightColor(hex) {
    hex = hex.replace('#','');
    if (hex.length === 3) hex = hex[0]+hex[0]+hex[1]+hex[1]+hex[2]+hex[2];
    const r = parseInt(hex.substring(0,2),16), g = parseInt(hex.substring(2,4),16), b = parseInt(hex.substring(4,6),16);
    return (r*299+g*587+b*114)/1000 > 128;
}

// --- R Package Management Panel ---
let _rPackagesTabMod = null;
function openRPackagesTab(opts) {
    if (!_rPackagesTabMod) _rPackagesTabMod = require('./r-packages-tab');
    return _rPackagesTabMod.openRPackagesTab(opts, {
        _pluginStoreSearchText, _showInlineConfirm, _showToast, appendArchivedInstallEvent, auxApiUrl, backendReadyPromise, createTabFrame, escapeHtml, fetchRPackages, fetchRRuntimeStatus, finishAutoCloseInstallLog, getPluginText, notifyStatusChanged, post, readInstallStatus, readStatusJson, scheduleWebContentsFocusRestore, setNonOverlappingInterval, switchTab, t, tabs, viewStatus,
        get API_BASE() { return API_BASE; },
        get allPlugins() { return allPlugins; },
        get currentLang() { return currentLang; },
    });
}

// --- E. 本地 Docker 镜像管理面板 ---
async function readRuntimeStorage(reminder = false) {
    const response = await fetch(auxApiUrl('/podman/storage' + (reminder ? '?reminder=1' : '')), {
        cache: 'no-store', signal: AbortSignal.timeout(45000)
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.message);
    return data;
}

function openRuntimeStorageDialog(onChanged) {
    if (document.getElementById('runtime-storage-dialog')) return;
    const zh = currentLang === 'zh';
    const dlg = document.createElement('dialog');
    dlg.id = 'runtime-storage-dialog';
    dlg.className = 'image-install-dialog image-storage-dialog';
    dlg.setAttribute('aria-labelledby', 'runtime-storage-title');
    dlg.innerHTML = `
        <div class="image-install-header">
            <div id="runtime-storage-title"><i class="fas fa-hdd"></i> ${zh ? '空间诊断与回收' : 'Storage diagnostics and recovery'}</div>
            <button class="image-install-close" type="button" aria-label="${zh ? '关闭' : 'Close'}">×</button>
        </div>
        <div class="image-install-body runtime-storage-body">
            <section class="image-install-section">
                <dl class="runtime-storage-metrics"></dl>
                <p class="image-install-help runtime-storage-detail"></p>
                <label><input class="runtime-storage-include-recent" type="checkbox"> ${zh ? '清理时包含近 7 天内已停止的容器和悬空镜像' : 'Include stopped containers and dangling images from the last 7 days'}</label>
                <label><input class="runtime-storage-reminders" type="checkbox"> ${zh ? '空闲时定时检查并提醒' : 'Check periodically and remind when idle'}</label>
                <div class="runtime-storage-actions">
                    <button class="image-install-action runtime-storage-refresh" type="button">${zh ? '刷新诊断' : 'Refresh diagnostics'}</button>
                    <button class="image-install-action runtime-storage-prune" type="button" disabled>${zh ? '清理 Podman 空间' : 'Clean Podman storage'}</button>
                    <button class="image-install-action runtime-storage-compact" type="button" disabled>${zh ? '压缩 WSL 磁盘' : 'Compact WSL disk'}</button>
                    <button class="image-install-action runtime-storage-sparse" type="button" hidden disabled>${zh ? '启用稀疏磁盘' : 'Enable sparse VHDX'}</button>
                    <button class="image-install-action runtime-storage-memory-reclaim" type="button" hidden disabled>${zh ? '启用自动内存回收' : 'Enable auto memory reclaim'}</button>
                </div>
                <div class="runtime-storage-confirm" hidden>
                    <p></p>
                    <button class="image-install-action runtime-storage-approve" type="button">${zh ? '确认执行' : 'Confirm'}</button>
                    <button class="image-install-action runtime-storage-cancel" type="button">${zh ? '取消' : 'Cancel'}</button>
                </div>
                <p class="runtime-storage-status" role="status" aria-live="polite" hidden></p>
            </section>
        </div>`;
    const close = dlg.querySelector('.image-install-close');
    const refresh = dlg.querySelector('.runtime-storage-refresh');
    const prune = dlg.querySelector('.runtime-storage-prune');
    const compact = dlg.querySelector('.runtime-storage-compact');
    const sparse = dlg.querySelector('.runtime-storage-sparse');
    const memReclaim = dlg.querySelector('.runtime-storage-memory-reclaim');
    const includeRecent = dlg.querySelector('.runtime-storage-include-recent');
    const reminders = dlg.querySelector('.runtime-storage-reminders');
    const metrics = dlg.querySelector('.runtime-storage-metrics');
    const detail = dlg.querySelector('.runtime-storage-detail');
    const confirmation = dlg.querySelector('.runtime-storage-confirm');
    const status = dlg.querySelector('.runtime-storage-status');
    reminders.checked = localStorage.getItem('runtimeStorageReminders') !== 'off';
    reminders.onchange = () => localStorage.setItem('runtimeStorageReminders', reminders.checked ? 'on' : 'off');
    let diagnosis;
    let busy = false;
    let pendingAction;
    const format = value => {
        if (!Number.isFinite(value)) return '—';
        const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
        const index = value > 0 ? Math.min(units.length - 1, Math.floor(Math.log2(value) / 10)) : 0;
        return `${(value / 1024 ** index).toFixed(index ? 1 : 0)} ${units[index]}`;
    };
    function setStatus(message, error = false) {
        status.textContent = message;
        status.hidden = !message;
        status.classList.toggle('is-error', error);
    }
    function renderMetrics() {
        if (!diagnosis) return;
        const d = diagnosis;
        const allScope = includeRecent.checked;
        const candidateBytes = allScope && Number.isFinite(d.all_candidate_bytes) ? d.all_candidate_bytes : d.candidate_bytes;
        const danglingCount = allScope && d.all_dangling_images !== undefined ? d.all_dangling_images : d.dangling_images;
        const stoppedCount = allScope && d.all_stopped_containers !== undefined ? d.all_stopped_containers : d.stopped_containers;
        const sparseLabel = d.sparse_enabled === true
            ? (zh ? '已启用（自动回收）' : 'Enabled (auto-reclaim)')
            : (d.sparse_enabled === false ? (zh ? '未启用' : 'Disabled') : '—');
        const memReclaimMode = typeof d.memory_reclaim_mode === 'string' ? d.memory_reclaim_mode.toLowerCase() : '';
        const memReclaimLabel = memReclaimMode === 'gradual'
            ? (zh ? '已启用（gradual，空闲自动释放）' : 'Enabled (gradual)')
            : (memReclaimMode === 'dropcache'
                ? (zh ? '已启用（dropcache，即时释放）' : 'Enabled (dropcache)')
                : (memReclaimMode === 'disabled'
                    ? (zh ? '已禁用（disabled）' : 'Disabled')
                    : (d.memory_reclaim_enabled === false ? (zh ? '未配置' : 'Not configured') : '—')));
        const rows = [
            [zh ? 'VHDX 在 Windows 上的占用' : 'VHDX on Windows', format(d.vhdx_bytes)],
            [zh ? 'Windows 数据盘可用' : 'Free on host volume', format(d.host_free_bytes)],
            [zh ? 'WSL 文件系统已用' : 'WSL filesystem used', format(d.wsl_used_bytes)],
            [zh ? 'WSL 文件系统可用' : 'WSL filesystem free', format(d.wsl_free_bytes)],
            [zh ? '预计可压缩空间（估算）' : 'Estimated compactable space', format(d.compact_hint_bytes)],
            [zh ? 'WSL 稀疏磁盘模式' : 'WSL sparse VHDX', sparseLabel],
            [zh ? 'WSL 自动内存回收' : 'WSL auto memory reclaim', memReclaimLabel],
            [zh ? '镜像层占用' : 'Image layers', format(d.image_bytes)],
            [zh ? '容器可写层占用' : 'Container writable layers', format(d.container_bytes)],
            [zh ? 'Podman 卷占用' : 'Podman volumes', format(d.volume_bytes)],
            [zh ? '清理候选占用（估算）' : 'Cleanup candidates (estimated)', format(candidateBytes)],
            [zh ? '悬空镜像与已停止容器候选' : 'Dangling image and stopped container candidates',
                danglingCount === undefined ? '—' : `${danglingCount} / ${stoppedCount}`]
        ];
        metrics.innerHTML = rows.map(([label, value]) => `<dt>${label}</dt><dd>${value}</dd>`).join('');
    }
    function updateButtons() {
        close.disabled = busy;
        includeRecent.disabled = busy || Boolean(pendingAction);
        refresh.disabled = busy || Boolean(pendingAction);
        prune.disabled = refresh.disabled || !diagnosis?.idle;
        compact.disabled = prune.disabled || !Number.isFinite(diagnosis?.vhdx_bytes);
        const canOfferSparse = diagnosis?.sparse_enabled === false && Number.isFinite(diagnosis?.vhdx_bytes);
        sparse.hidden = !canOfferSparse;
        sparse.disabled = prune.disabled || !canOfferSparse;
        const canOfferMemReclaim = diagnosis?.memory_reclaim_enabled === false;
        memReclaim.hidden = !canOfferMemReclaim;
        memReclaim.disabled = refresh.disabled || !canOfferMemReclaim;
        confirmation.hidden = !pendingAction;
    }
    includeRecent.onchange = () => renderMetrics();
    async function refreshDiagnosis(keepStatus = false) {
        busy = true;
        updateButtons();
        if (!keepStatus) setStatus(zh ? '正在诊断空间…' : 'Checking storage…');
        try {
            diagnosis = await readRuntimeStorage();
            const d = diagnosis;
            renderMetrics();
            const diagnostics = [d.disk_error, d.filesystem_error, d.usage_error].filter(Boolean);
            if (!d.ready) diagnostics.push(zh ? '启动运行环境后可查看 Podman 空间并执行维护。' : 'Start the runtime for Podman usage and maintenance.');
            else if (!d.idle) diagnostics.push(zh ? '请在任务结束后刷新诊断。' : 'Refresh diagnostics once tasks have finished.');
            detail.textContent = diagnostics.join('\n');
            if (!keepStatus) setStatus('');
        } catch (error) {
            diagnosis = null;
            setStatus([keepStatus ? status.textContent : '', error.message].filter(Boolean).join('\n'), true);
        } finally {
            busy = false;
            updateButtons();
        }
    }
    function confirmAction(action) {
        pendingAction = action;
        const days = diagnosis.prune_age_days;
        if (action === 'prune') {
            confirmation.querySelector('p').textContent = includeRecent.checked
                ? (zh ? '清理所有已停止容器、悬空镜像及其构建缓存（含近 7 天内），并清理 Podman 识别的未使用网络和 Pod。已停止容器的可写层会随容器删除。保留卷、有标签的镜像和内置 R 运行时镜像。'
                    : 'Clean all stopped containers, dangling images and build cache (including the last 7 days), plus unused networks and pods identified by Podman. Volumes, tagged images, and the bundled R runtime image are kept.')
                : (zh ? `清理创建超过 ${days} 天的已停止容器、悬空镜像及其构建缓存，并清理 Podman 识别的未使用网络和 Pod。已停止容器的可写层会随容器删除。保留卷、有标签的镜像和内置 R 运行时镜像。`
                    : `Clean stopped containers, dangling images and their build cache created over ${days} days ago, plus unused networks and pods identified by Podman. Removed containers lose their writable layers. Volumes, tagged images, and the bundled R runtime image are kept.`);
        } else if (action === 'sparse') {
            confirmation.querySelector('p').textContent = zh
                ? '为当前运行环境的 WSL 磁盘启用稀疏模式（Sparse VHDX）。启用后未来释放的磁盘块可自动回收。操作会短暂停止运行环境并在完成后自动重启。'
                : 'Enable WSL sparse VHDX mode for the current runtime so freed blocks can be reclaimed automatically in the future. The runtime stops temporarily and restarts when done.';
        } else if (action === 'memory_reclaim') {
            confirmation.querySelector('p').textContent = zh
                ? '将在用户目录的 .wslconfig 中添加 [experimental] autoMemoryReclaim=gradual，使 WSL2 在空闲时自动将内存归还给 Windows。已有的 CPU/内存配额和其他配置会完整保留，不会中断当前任务；下次重启 WSL 或电脑后生效。'
                : 'Add [experimental] autoMemoryReclaim=gradual to your .wslconfig so WSL2 returns idle memory to Windows automatically. Existing CPU/memory limits and other settings are preserved without interrupting running tasks; takes effect on the next WSL or Windows restart.';
        } else {
            confirmation.querySelector('p').textContent = zh
                ? '对当前运行环境的 WSL 磁盘执行离线回收（如系统要求，可能弹出管理员授权确认）。运行环境会短暂停止，并在压缩结束后重新启动。'
                : 'Reclaim space from the current runtime’s WSL disk offline (Windows may prompt for administrator confirmation). The runtime stops temporarily and restarts when compaction finishes.';
        }
        updateButtons();
        dlg.querySelector('.runtime-storage-cancel').focus();
    }
    prune.onclick = () => confirmAction('prune');
    compact.onclick = () => confirmAction('compact');
    sparse.onclick = () => confirmAction('sparse');
    memReclaim.onclick = () => confirmAction('memory_reclaim');
    dlg.querySelector('.runtime-storage-cancel').onclick = () => {
        const previous = pendingAction;
        pendingAction = null;
        updateButtons();
        (previous === 'prune' ? prune : (previous === 'sparse' ? sparse : (previous === 'memory_reclaim' ? memReclaim : compact))).focus();
    };
    dlg.querySelector('.runtime-storage-approve').onclick = async () => {
        const action = pendingAction;
        pendingAction = null;
        busy = true;
        updateButtons();
        setStatus(action === 'prune'
            ? (zh ? '正在清理 Podman 空间…' : 'Cleaning Podman storage…')
            : (action === 'sparse'
                ? (zh ? '正在启用 WSL 稀疏磁盘模式…' : 'Enabling WSL sparse VHDX mode…')
                : (action === 'memory_reclaim'
                    ? (zh ? '正在写入 .wslconfig 自动内存回收配置…' : 'Updating .wslconfig auto memory reclaim…')
                    : (zh ? '正在回收 WSL 磁盘空间，可能需要几分钟…' : 'Reclaiming WSL disk space. This may take a few minutes…'))));
        try {
            const payload = { action, confirmed: true };
            if (action === 'prune' && includeRecent.checked) payload.include_recent = true;
            const response = await fetch(auxApiUrl('/podman/storage-maintenance'), {
                method: 'POST', headers: {'Content-Type': 'application/json'},
                body: JSON.stringify(payload)
            });
            const result = await response.json();
            let message = result.message;
            if (zh && result.code === 'wsl_disk_in_use') {
                message = Array.isArray(result.running_distros) && result.running_distros.length
                    ? `WSL 仍占用该虚拟磁盘（运行中的其他分发：${result.running_distros.join('、')}）。请结束其他 WSL 会话后重试。`
                    : 'WSL 仍占用该虚拟磁盘。请结束其他 WSL 会话后重试。';
            }
            if (response.ok) {
                const size = format(result.reclaimed_bytes);
                if (action === 'prune') {
                    message = zh
                        ? `Podman 报告回收 ${size}，移除 ${result.containers} 个容器和 ${result.images} 个镜像。`
                        : `Podman reports ${size} reclaimed, ${result.containers} containers and ${result.images} images removed.`;
                } else if (action === 'sparse') {
                    message = result.already_enabled
                        ? (zh ? 'WSL 稀疏磁盘模式已处于启用状态。' : 'WSL sparse VHDX mode is already enabled.')
                        : (zh ? `已启用 WSL 稀疏磁盘模式（即时回收 ${size}）。` : `WSL sparse VHDX mode enabled (reclaimed ${size}).`);
                } else if (action === 'memory_reclaim') {
                    message = result.already_enabled
                        ? (zh ? 'WSL 自动内存回收已处于启用状态。' : 'WSL auto memory reclaim is already enabled.')
                        : (zh ? '已写入 .wslconfig（autoMemoryReclaim=gradual），将在下次重启 WSL 或电脑后生效。' : 'Saved autoMemoryReclaim=gradual to .wslconfig. Takes effect after restarting WSL or Windows.');
                } else {
                    message = zh ? `Windows 磁盘空间回收 ${size}。` : `Windows disk space reclaimed: ${size}.`;
                }
            }
            setStatus([message, result.warning].filter(Boolean).join('\n'), !response.ok || Boolean(result.warning));
        } catch (error) {
            setStatus(error.message, true);
        }
        await refreshDiagnosis(true);
        onChanged?.();
    };
    close.onclick = () => dlg.close();
    dlg.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
    dlg.addEventListener('close', () => dlg.remove());
    refresh.onclick = () => refreshDiagnosis();
    document.body.appendChild(dlg);
    dlg.showModal();
    refreshDiagnosis();
}

if (!window.__editorStandalone) {
    setNonOverlappingInterval(async () => {
        if (document.hidden || document.querySelector('dialog[open]') || activeWorkflowRuns || _tabRunState.size ||
            localStorage.getItem('runtimeStorageReminders') === 'off' ||
            Date.now() - Number(localStorage.getItem('runtimeStorageReminderAt') || 0) < 86400000) return;
        const data = await readRuntimeStorage(true);
        if (!data.reminder || document.hidden || document.querySelector('dialog[open]') ||
            activeWorkflowRuns || _tabRunState.size || localStorage.getItem('runtimeStorageReminders') === 'off') return;
        localStorage.setItem('runtimeStorageReminderAt', String(Date.now()));
        const zh = currentLang === 'zh';
        const toast = _showToast(zh ? '运行环境有空间可回收。' : 'Runtime storage may be reclaimable.', 'info', 12000);
        const open = document.createElement('button');
        open.type = 'button';
        open.className = 'image-install-action';
        open.textContent = zh ? '查看' : 'Review';
        open.onclick = () => { toast.remove(); openRuntimeStorageDialog(); };
        toast.appendChild(open);
    }, 15 * 60 * 1000);
}

let _dockerImagesTabMod = null;
function openDockerImagesTab(opts) {
    if (!_dockerImagesTabMod) _dockerImagesTabMod = require('./docker-images-tab');
    return _dockerImagesTabMod.openDockerImagesTab(opts, {
        _showInlineAlert, _showInlineConfirm, _showToast, auxApiUrl, backendReadyPromise, containerStatusLabel, createTabFrame, escapeHtml, getPluginText, imageRefForDockerSearchResult, init, ipcRenderer, openRuntimeStorageDialog, parseDockerImageSearchTarget, post, readStatusJson, runtimeStateLabel, showRImageInstallDialog, statusResources, switchTab, t, tabs, viewStatus,
        get API_BASE() { return API_BASE; },
        get AUX_API_BASE() { return AUX_API_BASE; },
        get allPlugins() { return allPlugins; },
        get currentLang() { return currentLang; },
        get desktopRuntimeState() { return desktopRuntimeState; },
    });
}

// ==========================================
// 5. 通用 Tab 逻辑与插件运行 UI
// ==========================================
function createTabFrame(tabId, title, renderContentCallback, opts) {
    const options = opts || {};
    const tabEl = document.createElement('div'); 
    tabEl.className = 'tab'; 
    tabEl.id = `btn-${tabId}`;
    tabEl.innerHTML = `<span>${title}</span><span class="tab-close" onclick="closeTab('${tabId}', event)">×</span>`;
    _bindTabInteractions(tabEl, tabId);
    // 支持拖拽排序
    tabEl.draggable = true;
    tabEl.addEventListener('dragstart', _onTabDragStart);
    tabEl.addEventListener('dragover', _onTabDragOver);
    tabEl.addEventListener('dragend', _onTabDragEnd);
    tabEl.addEventListener('drop', _onTabDrop);
    // 插入到指定位置或追加到末尾
    if (options.insertBeforeEl) {
        tabBar.insertBefore(tabEl, options.insertBeforeEl);
    } else {
        tabBar.appendChild(tabEl);
    }
    
    const contentEl = document.createElement('div'); 
    contentEl.className = 'page-view'; 
    contentEl.id = `view-${tabId}`;
    mainContainer.appendChild(contentEl);
    
    try {
        renderContentCallback(contentEl);
    } catch(err) {
        console.error('[createTabFrame] renderContentCallback error:', err);
    }
    if (!options.noSwitch) {
        requestAnimationFrame(() => switchTab(tabId));
    }
}

// ---- Chrome-style tab selection and groups ----
const _selectedTabIds = new Set();
const _tabGroups = new Map();
const _tabGroupColors = ['#5f6368', '#7e57c2', '#d93025', '#f9ab00', '#188038', '#d81b60', '#795548', '#00897b', '#fa7b17'];
let _lastSelectedTabId = null;
let _tabGroupCounter = 0;
let _tabGroupMenuEl = null;

function _tabIdFromElement(tabEl) {
    return tabEl && tabEl.id ? tabEl.id.replace(/^btn-/, '') : '';
}

function _refreshTabSelection() {
    if (!tabBar) return; // Standalone editor windows have no application tab bar.
    tabBar.querySelectorAll('.tab').forEach(tabEl => {
        tabEl.classList.toggle('tab-selected', _selectedTabIds.has(_tabIdFromElement(tabEl)));
    });
}

function _clearTabSelection() {
    _selectedTabIds.clear();
    _lastSelectedTabId = null;
    _refreshTabSelection();
}

function _selectTabRange(tabId) {
    const visibleTabs = Array.from(tabBar.querySelectorAll('.tab:not(.tab-group-collapsed)'));
    const start = visibleTabs.findIndex(el => _tabIdFromElement(el) === _lastSelectedTabId);
    const end = visibleTabs.findIndex(el => _tabIdFromElement(el) === tabId);
    if (start < 0 || end < 0) {
        _selectedTabIds.add(tabId);
    } else {
        const [from, to] = start < end ? [start, end] : [end, start];
        visibleTabs.slice(from, to + 1).forEach(el => _selectedTabIds.add(_tabIdFromElement(el)));
    }
    _lastSelectedTabId = tabId;
    _refreshTabSelection();
}

function _bindTabInteractions(tabEl, tabId) {
    tabEl.onclick = event => {
        if (event.target.closest('.tab-close')) return;
        if (event.ctrlKey || event.metaKey) {
            if (_selectedTabIds.has(tabId)) _selectedTabIds.delete(tabId);
            else _selectedTabIds.add(tabId);
            _lastSelectedTabId = tabId;
            _refreshTabSelection();
            return;
        }

        if (event.shiftKey) {
            _selectTabRange(tabId);
            return;
        }
        _clearTabSelection();
        _lastSelectedTabId = tabId;
        switchTab(tabId);
    };
    tabEl.addEventListener('contextmenu', event => {
        event.preventDefault();
        event.stopPropagation();
        if (!_selectedTabIds.has(tabId)) {
            _selectedTabIds.clear();
            _selectedTabIds.add(tabId);
            _lastSelectedTabId = tabId;
            _refreshTabSelection();
        }
        _showSelectedTabsMenu(event.clientX, event.clientY);
    });
}

function _closeTabGroupMenu() {
    if (_tabGroupMenuEl) _tabGroupMenuEl.remove();
    _tabGroupMenuEl = null;
}

function _positionTabGroupMenu(menu, x, y) {
    document.body.appendChild(menu);
    const rect = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))}px`;
    _tabGroupMenuEl = menu;
}

function _menuButton(icon, label, handler, disabled) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'tab-group-menu-item';
    button.disabled = !!disabled;
    const iconEl = document.createElement('i');
    iconEl.className = `fas ${icon}`;
    const labelEl = document.createElement('span');
    labelEl.textContent = label;
    button.append(iconEl, labelEl);
    button.onclick = event => {
        event.stopPropagation();
        if (!button.disabled) handler();
    };
    return button;
}

function _createTabGroup(tabIds, name, color) {
    const orderedIds = Array.from(tabBar.querySelectorAll('.tab'))
        .map(_tabIdFromElement)
        .filter(id => tabIds.includes(id));
    if (!orderedIds.length) return null;
    const groupId = `tab-group-${++_tabGroupCounter}`;
    const requestedName = String(name || '').trim();
    const group = {
        id: groupId,
        name: requestedName || (currentLang === 'zh' ? '新建组' : 'New group'),
        usesDefaultName: !requestedName,
        color: color || _tabGroupColors[1],
        collapsed: true,
        tabIds: orderedIds,
        marker: document.createElement('button')
    };
    group.marker.type = 'button';
    group.marker.className = 'tab-group-chip';
    group.marker.dataset.groupId = groupId;
    group.marker.addEventListener('dragstart', _onTabGroupDragStart);
    group.marker.addEventListener('dragover', _onTabGroupDragOver);
    group.marker.addEventListener('dragend', _onTabGroupDragEnd);
    group.marker.addEventListener('drop', _onTabDrop);
    group.marker.onclick = event => {
        event.stopPropagation();
        _clearTabSelection();
        group.collapsed = !group.collapsed;
        _renderTabGroup(group);
    };
    group.marker.oncontextmenu = event => {
        event.preventDefault();
        event.stopPropagation();
        _showTabGroupEditor(group, event.clientX, event.clientY);
    };
    const firstTab = document.getElementById(`btn-${orderedIds[0]}`);
    tabBar.insertBefore(group.marker, firstTab);
    let cursor = group.marker;
    orderedIds.forEach(id => {
        const tabEl = document.getElementById(`btn-${id}`);
        if (!tabEl) return;
        const oldGroupId = tabEl.dataset.tabGroup;
        if (oldGroupId && _tabGroups.has(oldGroupId)) {
            const oldGroup = _tabGroups.get(oldGroupId);
            oldGroup.tabIds = oldGroup.tabIds.filter(oldId => oldId !== id);
            _syncTabGroup(oldGroup);
        }
        tabEl.dataset.tabGroup = groupId;
        tabEl.classList.add('tab-grouped');
        cursor.after(tabEl);
        cursor = tabEl;
    });
    _tabGroups.set(groupId, group);
    _renderTabGroup(group);
    _clearTabSelection();
    return group;
}

function _addTabsToGroup(group, tabIds) {
    if (!group) return;
    let cursor = group.marker;
    group.tabIds.forEach(id => {
        const tabEl = document.getElementById(`btn-${id}`);
        if (tabEl) cursor = tabEl;
    });
    tabIds.forEach(id => {
        const tabEl = document.getElementById(`btn-${id}`);
        if (!tabEl || tabEl.dataset.tabGroup === group.id) return;
        const oldGroup = _tabGroups.get(tabEl.dataset.tabGroup);
        if (oldGroup) {
            oldGroup.tabIds = oldGroup.tabIds.filter(oldId => oldId !== id);
            _syncTabGroup(oldGroup);
        }
        tabEl.dataset.tabGroup = group.id;
        tabEl.classList.add('tab-grouped');
        tabEl.classList.remove('tab-group-collapsed');
        group.tabIds.push(id);
        cursor.after(tabEl);
        cursor = tabEl;
    });
    _renderTabGroup(group);
    _clearTabSelection();
}

function _renderTabGroup(group) {
    if (!group || !group.marker) return;
    group.marker.draggable = group.collapsed;
    group.marker.style.setProperty('--tab-group-color', group.color);
    group.marker.innerHTML = `<span class="tab-group-dot"></span><span class="tab-group-name"></span><i class="fas fa-chevron-${group.collapsed ? 'right' : 'down'}"></i>`;
    group.marker.querySelector('.tab-group-name').textContent = group.name;
    group.marker.title = group.collapsed
        ? (currentLang === 'zh' ? '展开标签组' : 'Expand tab group')
        : (currentLang === 'zh' ? '折叠标签组' : 'Collapse tab group');
    group.tabIds.forEach(id => {
        const tabEl = document.getElementById(`btn-${id}`);
        if (tabEl) {
            tabEl.style.setProperty('--tab-group-color', group.color);
            tabEl.classList.toggle('tab-group-collapsed', group.collapsed);
        }
    });
    group.marker.classList.toggle('has-active', group.tabIds.includes(activeTabId));
}

function _syncTabGroup(group) {
    if (!group) return;
    group.tabIds = group.tabIds.filter(id => document.getElementById(`btn-${id}`));
    if (!group.tabIds.length) {
        if (group.marker) group.marker.remove();
        _tabGroups.delete(group.id);
        return;
    }
    _renderTabGroup(group);
}

function _ungroupTabs(group) {
    if (!group) return;
    group.tabIds.forEach(id => {
        const tabEl = document.getElementById(`btn-${id}`);
        if (!tabEl) return;
        delete tabEl.dataset.tabGroup;
        tabEl.classList.remove('tab-grouped', 'tab-group-collapsed');
    });
    group.marker.remove();
    _tabGroups.delete(group.id);
    _closeTabGroupMenu();
}

function _releaseTabsFromGroup(group, tabIds) {
    if (!group) return;
    const releasedIds = group.tabIds.filter(id => tabIds.includes(id));
    if (!releasedIds.length) return;
    group.tabIds = group.tabIds.filter(id => !releasedIds.includes(id));
    releasedIds.forEach(id => {
        const tabEl = document.getElementById(`btn-${id}`);
        if (!tabEl) return;
        delete tabEl.dataset.tabGroup;
        tabEl.classList.remove('tab-grouped', 'tab-group-collapsed');
        tabEl.style.removeProperty('--tab-group-color');
    });
    _syncTabGroup(group);
    if (_tabGroups.has(group.id)) {
        let cursor = document.getElementById(`btn-${group.tabIds[group.tabIds.length - 1]}`) || group.marker;
        releasedIds.forEach(id => {
            const tabEl = document.getElementById(`btn-${id}`);
            if (tabEl) { cursor.after(tabEl); cursor = tabEl; }
        });
    }
    _clearTabSelection();
    _closeTabGroupMenu();
}

function _closeTabGroup(group) {
    if (!group) return;
    const ids = [...group.tabIds];
    _ungroupTabs(group);
    ids.forEach(id => window.closeTab(id, { stopPropagation() {} }));
}

function _colorPalette(selectedColor, onPick) {
    const palette = document.createElement('div');
    palette.className = 'tab-group-colors';
    _tabGroupColors.forEach(color => {
        const swatch = document.createElement('button');
        swatch.type = 'button';
        swatch.className = 'tab-group-color' + (color === selectedColor ? ' selected' : '');
        swatch.style.background = color;
        swatch.setAttribute('aria-label', color);
        swatch.onclick = event => {
            event.stopPropagation();
            palette.querySelectorAll('.tab-group-color').forEach(el => el.classList.remove('selected'));
            swatch.classList.add('selected');
            onPick(color);
        };
        palette.appendChild(swatch);
    });
    return palette;
}

function _showSelectedTabsMenu(x, y, previousState) {
    _closeTabGroupMenu();
    const ids = Array.from(_selectedTabIds).filter(id => document.getElementById(`btn-${id}`));
    const zh = currentLang === 'zh';
    const menu = document.createElement('div');
    menu.className = 'tab-group-menu';
    menu.addEventListener('click', event => event.stopPropagation());
    menu.addEventListener('contextmenu', event => event.preventDefault());
    const summary = document.createElement('div');
    summary.className = 'tab-group-menu-summary';
    summary.textContent = ids.length > 1
        ? (zh ? `已选择 ${ids.length} 个标签页` : `${ids.length} tabs selected`)
        : (zh ? '按住 Ctrl 或 Shift 点击可多选' : 'Ctrl or Shift-click to select tabs');
    menu.appendChild(summary);
    const menuState = Object.assign({
        type: 'selected', x, y, name: '', chosenColor: _tabGroupColors[1]
    }, previousState || {});
    let chosenColor = menuState.chosenColor;
    const nameInput = document.createElement('input');
    nameInput.className = 'tab-group-name-input';
    nameInput.placeholder = zh ? '标签组名称' : 'Tab group name';
    nameInput.value = menuState.name;
    nameInput.oninput = () => { menuState.name = nameInput.value; };
    menu.appendChild(nameInput);
    menu.appendChild(_colorPalette(chosenColor, color => {
        chosenColor = color;
        menuState.chosenColor = color;
    }));
    menu.appendChild(_menuButton('fa-layer-group', zh ? '新建标签组' : 'Create tab group', () => {
        _createTabGroup(ids, nameInput.value, chosenColor);
        _closeTabGroupMenu();
    }, ids.length < 2));
    if (_tabGroups.size) {
        const separator = document.createElement('div');
        separator.className = 'tab-group-menu-separator';
        menu.appendChild(separator);
        _tabGroups.forEach(group => {
            const release = ids.length > 0 && ids.every(id => document.getElementById(`btn-${id}`).dataset.tabGroup === group.id);
            const label = release
                ? (zh ? `从“${group.name}”中释放` : `Release from “${group.name}”`)
                : (zh ? `加入“${group.name}”` : `Add to “${group.name}”`);
            const item = _menuButton('fa-circle', label, () => {
                if (release) _releaseTabsFromGroup(group, ids);
                else _addTabsToGroup(group, ids);
                _closeTabGroupMenu();
            });
            item.querySelector('i').style.color = group.color;
            menu.appendChild(item);
        });
    }
    menu.appendChild(document.createElement('div')).className = 'tab-group-menu-separator';
    menu.appendChild(_menuButton('fa-times-circle', zh ? '清除所有标签' : 'Clear all tabs', _clearAllTabs));
    menu._tabGroupState = menuState;
    _positionTabGroupMenu(menu, x, y);
    requestAnimationFrame(() => nameInput.focus());
}

function _showTabGroupEditor(group, x, y) {
    _closeTabGroupMenu();
    const zh = currentLang === 'zh';
    const menu = document.createElement('div');
    menu.className = 'tab-group-menu';
    menu.addEventListener('click', event => event.stopPropagation());
    menu.addEventListener('contextmenu', event => event.preventDefault());
    const nameInput = document.createElement('input');
    nameInput.className = 'tab-group-name-input';
    nameInput.value = group.name;
    nameInput.oninput = () => {
        const requestedName = nameInput.value.trim();
        group.usesDefaultName = !requestedName;
        group.name = requestedName || (currentLang === 'zh' ? '新建组' : 'New group');
        _renderTabGroup(group);
    };
    menu.appendChild(nameInput);
    menu.appendChild(_colorPalette(group.color, color => {
        group.color = color;
        _renderTabGroup(group);
    }));
    if (_selectedTabIds.size) {
        menu.appendChild(_menuButton('fa-plus-square', zh ? '将所选标签加入此组' : 'Add selected tabs to group', () => {
            _addTabsToGroup(group, Array.from(_selectedTabIds));
            _closeTabGroupMenu();
        }));
    }
    menu.appendChild(document.createElement('div')).className = 'tab-group-menu-separator';
    menu.appendChild(_menuButton('fa-external-link-alt', zh ? '取消分组' : 'Ungroup', () => _ungroupTabs(group)));
    menu.appendChild(_menuButton('fa-trash-alt', zh ? '关闭群组' : 'Close group', () => _closeTabGroup(group)));
    menu._tabGroupState = { type: 'editor', groupId: group.id, x, y };
    _positionTabGroupMenu(menu, x, y);
    nameInput.select();
}

function _refreshTabGroupLanguage() {
    const menuState = _tabGroupMenuEl && _tabGroupMenuEl._tabGroupState
        ? Object.assign({}, _tabGroupMenuEl._tabGroupState)
        : null;
    _tabGroups.forEach(group => {
        if (group.usesDefaultName) {
            group.name = currentLang === 'zh' ? '新建组' : 'New group';
        }
        _renderTabGroup(group);
    });
    if (!menuState) return;
    if (menuState.type === 'selected') {
        _showSelectedTabsMenu(menuState.x, menuState.y, menuState);
    } else if (menuState.type === 'editor') {
        const group = _tabGroups.get(menuState.groupId);
        if (group) _showTabGroupEditor(group, menuState.x, menuState.y);
    }
}

function _clearAllTabGroups() {
    _tabGroups.forEach(group => group.marker && group.marker.remove());
    _tabGroups.clear();
    _clearTabSelection();
    _closeTabGroupMenu();
}

function _clearAllTabs() {
    const ids = Array.from(tabBar.querySelectorAll('.tab'), _tabIdFromElement);
    ids.forEach(id => window.closeTab(id, { stopPropagation() {} }));
    _clearAllTabGroups();
    openWelcomeTab();
}

document.addEventListener('click', event => {
    if (!event.target.closest('.tab-group-menu')) {
        _closeTabGroupMenu();
        if (!event.target.closest('.tab')) _clearTabSelection();
    }
});

// ---- 标签拖拽排序 ----
let _draggedTab = null;
let _draggedTabGroup = null;

function _tabGroupNodes(group) {
    return [group.marker, ...group.tabIds.map(id => document.getElementById(`btn-${id}`)).filter(Boolean)];
}

function _moveDraggedTabGroup(targetEl) {
    if (!_draggedTabGroup || !targetEl) return;
    const targetGroup = _tabGroups.get(targetEl.dataset.groupId || targetEl.dataset.tabGroup);
    if (targetGroup === _draggedTabGroup) return;
    const draggedNodes = _tabGroupNodes(_draggedTabGroup);
    const targetNodes = targetGroup ? _tabGroupNodes(targetGroup) : [targetEl];
    const children = Array.from(tabBar.children);
    if (children.indexOf(draggedNodes[0]) < children.indexOf(targetNodes[0])) {
        let cursor = targetNodes[targetNodes.length - 1];
        draggedNodes.forEach(node => { cursor.after(node); cursor = node; });
    } else {
        draggedNodes.forEach(node => tabBar.insertBefore(node, targetNodes[0]));
    }
}

function _moveDraggedTabAroundGroup(group) {
    if (!_draggedTab || _draggedTab.dataset.tabGroup || !group) return;
    const groupNodes = _tabGroupNodes(group);
    const children = Array.from(tabBar.children);
    if (children.indexOf(_draggedTab) < children.indexOf(groupNodes[0])) {
        groupNodes[groupNodes.length - 1].after(_draggedTab);
    } else {
        tabBar.insertBefore(_draggedTab, groupNodes[0]);
    }
}

function _onTabGroupDragStart(e) {
    const group = _tabGroups.get(this.dataset.groupId);
    if (!group || !group.collapsed) return e.preventDefault();
    _draggedTabGroup = group;
    this.classList.add('tab-dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', group.id);
}

function _onTabGroupDragOver(e) {
    if (_draggedTabGroup) {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        _moveDraggedTabGroup(this);
    } else if (_draggedTab && !_draggedTab.dataset.tabGroup) {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        _moveDraggedTabAroundGroup(_tabGroups.get(this.dataset.groupId));
    }
}

function _onTabGroupDragEnd() {
    if (_draggedTabGroup) _draggedTabGroup.marker.classList.remove('tab-dragging');
    _draggedTabGroup = null;
}

function _onTabDragStart(e) {
    _draggedTab = this;
    this.classList.add('tab-dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', this.id);
}
function _onTabDragOver(e) {
    if (_draggedTabGroup) {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        _moveDraggedTabGroup(this);
        return;
    }
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (!_draggedTab || _draggedTab === this) return;
    if ((_draggedTab.dataset.tabGroup || '') !== (this.dataset.tabGroup || '')) return;
    const allTabs = Array.from(tabBar.querySelectorAll('.tab'));
    const dragIdx = allTabs.indexOf(_draggedTab);
    const overIdx = allTabs.indexOf(this);
    if (dragIdx < overIdx) {
        tabBar.insertBefore(_draggedTab, this.nextSibling);
    } else {
        tabBar.insertBefore(_draggedTab, this);
    }
}
function _onTabDrop(e) {
    e.preventDefault();
}
function _onTabDragEnd() {
    if (_draggedTab) _draggedTab.classList.remove('tab-dragging');
    _draggedTab = null;
}

function _setRunButtonState(btn, state, idleLabel, isR = false) {
    if (!btn) return;
    if (state === 'running') {
        btn.disabled = false;
        btn.classList.add('btn-run-stop');
        btn.style.opacity = '';
        btn.innerHTML = '';
        btn.innerText = currentLang === 'zh' ? '停止' : 'Stop';
    } else if (state === 'stopping') {
        btn.disabled = true;
        btn.classList.add('btn-run-stop');
        btn.style.opacity = '';
        btn.innerHTML = '<i class="fas fa-spinner fa-spin" style="margin-right:6px;"></i>' + (currentLang === 'zh' ? '停止中...' : 'Stopping...');
    } else {
        btn.disabled = false;
        btn.classList.remove('btn-run-stop');
        btn.style.opacity = '';
        if (isR) {
            btn.innerHTML = '<i class="fas fa-play"></i> ' + escapeHtml(idleLabel || (currentLang === 'zh' ? '运行分析' : 'Run Analysis'));
        } else {
            btn.innerHTML = '';
            btn.innerText = idleLabel || t('start_analysis');
        }
    }
}

async function _stopActiveTabRun(tabId, logFn) {
    const rs = _tabRunState.get(tabId);
    if (!rs || rs.stopping) return;
    rs.stopping = true;
    _setRunButtonState(rs.btnEl, 'stopping', rs.origText, rs.type === 'r');
    const writeLog = typeof logFn === 'function' ? logFn : log;
    writeLog(currentLang === 'zh' ? `⏹ 正在停止任务 (${rs.runId})...` : `⏹ Stopping task (${rs.runId})...`);
    try {
        const res = await post('/stop-container', { runId: rs.runId });
        if (res && res.status === 'success') {
            writeLog(currentLang === 'zh' ? '⏹ 已发送停止信号，等待任务结束...' : '⏹ Stop signal sent, waiting for task to exit...');
        } else {
            const msg = (res && res.message) ? res.message : 'Unknown error';
            writeLog((currentLang === 'zh' ? '⚠️ 停止请求返回: ' : '⚠️ Stop request returned: ') + msg);
            if (_tabRunState.get(tabId) === rs) {
                rs.stopping = false;
                _setRunButtonState(rs.btnEl, 'running', rs.origText, rs.type === 'r');
            }
        }
    } catch (e) {
        writeLog((currentLang === 'zh' ? '⚠️ 停止请求失败: ' : '⚠️ Stop request failed: ') + e);
        if (_tabRunState.get(tabId) === rs) {
            rs.stopping = false;
            _setRunButtonState(rs.btnEl, 'running', rs.origText, rs.type === 'r');
        }
    }
}

function _restoreTabRunState(tabId) {
    const rs = _tabRunState.get(tabId);
    if (!rs || !rs.btnEl) return;
    const btn = rs.btnEl;
    const hasActiveStream = runLogStreams.has(String(rs.runId));
    if (!hasActiveStream) {
        _tabRunState.delete(tabId);
        return;
    }

    _setRunButtonState(btn, rs.stopping ? 'stopping' : 'running', rs.origText, rs.type === 'r');
}

function switchTab(tabId) {
    const view = tabId === 'welcome' ? document.getElementById('welcome-page') : document.getElementById(`view-${tabId}`);
    if (!document.getElementById(`btn-${tabId}`) || !view) return;
    activeTabId = tabId;
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    if(document.getElementById(`btn-${tabId}`)) document.getElementById(`btn-${tabId}`).classList.add('active');
    
    document.querySelectorAll('.page-view').forEach(v => v.classList.remove('active'));
    view.classList.add('active');

    document.querySelectorAll('#main-container[inert], #tab-bar-container[inert]').forEach(el => el.removeAttribute('inert'));
    document.querySelectorAll('dialog:not([open]):not(.r-image-install-dialog-minimized)').forEach(d => { try { d.remove(); } catch(e){} });

    _restoreTabRunState(tabId);
    _tabGroups.forEach(_renderTabGroup);

    window.dispatchEvent(new CustomEvent('app-tab-switched', { detail: { tabId } }));
}

window.closeTab = function(tabId, event) {
    if (event && event.stopPropagation) event.stopPropagation();
    const btn = document.getElementById(`btn-${tabId}`);
    const view = document.getElementById(`view-${tabId}`);
    const group = btn ? _tabGroups.get(btn.dataset.tabGroup) : null;
    _selectedTabIds.delete(tabId);

    // Before removing, find adjacent tab to switch to
    let nextTabId = null;
    if (activeTabId === tabId && btn) {
        const allTabs = Array.from(tabBar.querySelectorAll('.tab:not(.tab-group-collapsed)'));
        const idx = allTabs.indexOf(btn);
        // Prefer left neighbor, then right neighbor
        if (idx > 0) {
            const leftId = allTabs[idx - 1].id.replace(/^btn-/, '');
            nextTabId = leftId;
        } else if (idx >= 0 && idx < allTabs.length - 1) {
            const rightId = allTabs[idx + 1].id.replace(/^btn-/, '');
            nextTabId = rightId;
        }
    }

    if (tabs[tabId] && typeof tabs[tabId].dispose === 'function') {
        try { tabs[tabId].dispose(); } catch (e) { console.warn('[closeTab] dispose error:', e); }
    }
    if (view) viewStatus.dispose(view);
    if (btn) btn.remove();
    if (view && tabId !== 'welcome') view.remove();
    for (const [runId, targetTabId] of runLogTargets.entries()) {
        if (targetTabId === tabId) runLogTargets.delete(runId);
    }
    _tabRunState.delete(tabId);
    delete tabs[tabId];
    if (group) {
        group.tabIds = group.tabIds.filter(id => id !== tabId);
        _syncTabGroup(group);
    }
    _refreshTabSelection();
    if (activeTabId === tabId) {
        activeTabId = null;
        if (nextTabId) {
            switchTab(nextTabId);
        } else {
            document.querySelectorAll('.page-view').forEach(v => v.classList.remove('active'));
        }
    }
    _tabGroups.forEach(_renderTabGroup);
}

function openWelcomeTab() {
    if (!document.getElementById('btn-welcome')) {
        const tabEl = document.createElement('div');
        tabEl.className = 'tab';
        tabEl.id = 'btn-welcome';
        tabEl.innerHTML = `<span class="tab-title">${t('welcome-tab')}</span><span class="tab-close" onclick="closeTab('welcome', event)">×</span>`;
        _bindTabInteractions(tabEl, 'welcome');
        tabEl.draggable = true;
        tabEl.addEventListener('dragstart', _onTabDragStart);
        tabEl.addEventListener('dragover', _onTabDragOver);
        tabEl.addEventListener('dragend', _onTabDragEnd);
        tabEl.addEventListener('drop', _onTabDrop);
        tabBar.prepend(tabEl);
    }
    switchTab('welcome');
}

document.getElementById('brand-home')?.addEventListener('click', openWelcomeTab);

function createNewTab(pluginConfig) {
    tabCounter++; 
    const tabId = `tab-${tabCounter}`;
    createTabFrame(tabId, getPluginText(pluginConfig.name), (contentEl) => {
        tabs[tabId] = { 
            id: tabId, 
            config: JSON.parse(JSON.stringify(pluginConfig)), 
            fileLists: {},      
            rawFilePool: {},    
            logUI: null, 
            type: pluginConfig.type || 'linux' 
        };
        
        if (pluginConfig.run_mode === 'webapp') {
            renderWebappUI(tabs[tabId], contentEl);
        } else if (pluginConfig.type && String(pluginConfig.type).toLowerCase().startsWith('r')) {
            renderRPanelUI(tabs[tabId], contentEl);
        } else {
            renderPluginUI(tabs[tabId], contentEl);
        }
    });
}

function renderWebappUI(instance, container) {
    const p = instance.config;
    const iconClass = p.icon || 'fa-globe';
    const iconColor = p.icon_color || '#1976d2';
    const pages = p.webapp_pages || [];
    const hasMultiplePages = pages.length > 1;

    // Build header
    let headerHtml = `
        <div class="tool-header">
            <div class="tool-title" style="display:flex; align-items:center; flex-wrap:wrap; gap:4px;">
                <i class="fas ${iconClass}" style="color:${iconColor};"></i>
                ${getPluginText(p.name)}
                <span class="linux-badge" style="background:#e3f2fd;color:#1565c0;border-color:#90caf9;"><i class="fas fa-globe"></i> WebApp</span>
            </div>
            <div class="tool-desc">${getPluginText(p.description)}</div>
        </div>`;

    // Build page tabs if multiple pages
    let pageTabsHtml = '';
    if (hasMultiplePages) {
        pageTabsHtml = `<div class="webapp-page-tabs" style="display:flex;gap:0;border-bottom:2px solid #e0e0e0;margin-bottom:0;background:#fafafa;border-radius:8px 8px 0 0;overflow:hidden;">`;
        pages.forEach((pg, idx) => {
            const isActive = idx === 0;
            pageTabsHtml += `<div class="webapp-page-tab${isActive ? ' active' : ''}" data-page-idx="${idx}" style="padding:10px 20px;cursor:pointer;font-size:13px;font-weight:${isActive?'600':'400'};color:${isActive?'#1976d2':'#666'};background:${isActive?'#fff':'transparent'};border-bottom:${isActive?'2px solid #1976d2':'2px solid transparent'};margin-bottom:-2px;transition:all .2s;user-select:none;white-space:nowrap;">${getPluginText(pg.name)}</div>`;
        });
        pageTabsHtml += `</div>`;
    }

    // Build iframe container
    const entryFile = p.webapp_entry || 'index.html';
    const iframeSrc = `${API_BASE}/plugin-webapp/${p.id}/${entryFile}`;

    let iframeHtml = `<div class="webapp-iframe-wrap" style="flex:1;display:flex;position:relative;${hasMultiplePages ? 'border-radius:0 0 8px 8px;' : 'border-radius:8px;'}overflow:hidden;border:1px solid #e0e0e0;border-top:none;">
        <iframe class="webapp-iframe" src="${iframeSrc}" style="width:100%;height:100%;border:none;background:#fff;" allow="clipboard-read; clipboard-write"></iframe>
    </div>`;

    container.innerHTML = `
        <div class="webapp-root" style="display:flex;flex-direction:column;height:100%;overflow:hidden;">
            ${headerHtml}
            ${pageTabsHtml}
            ${iframeHtml}
        </div>`;

    // Handle page tab switching for multi-page webapps
    if (hasMultiplePages) {
        const tabEls = container.querySelectorAll('.webapp-page-tab');
        const iframe = container.querySelector('.webapp-iframe');
        tabEls.forEach(tabEl => {
            tabEl.onclick = () => {
                const idx = parseInt(tabEl.dataset.pageIdx);
                const pg = pages[idx];
                if (!pg) return;
                // Update active tab styling
                tabEls.forEach(t => {
                    t.classList.remove('active');
                    t.style.fontWeight = '400';
                    t.style.color = '#666';
                    t.style.background = 'transparent';
                    t.style.borderBottom = '2px solid transparent';
                });
                tabEl.classList.add('active');
                tabEl.style.fontWeight = '600';
                tabEl.style.color = '#1976d2';
                tabEl.style.background = '#fff';
                tabEl.style.borderBottom = '2px solid #1976d2';
                // Switch iframe source
                if (iframe) {
                    iframe.src = `${API_BASE}/plugin-webapp/${p.id}/${pg.file}`;
                }
            };
            // Hover effect
            tabEl.onmouseenter = () => {
                if (!tabEl.classList.contains('active')) {
                    tabEl.style.background = '#f0f0f0';
                }
            };
            tabEl.onmouseleave = () => {
                if (!tabEl.classList.contains('active')) {
                    tabEl.style.background = 'transparent';
                }
            };
        });
    }
}

const _searchableSelectOptionsCache = new Map();

function createSearchableSelectWidget(param, currentValue, onChange) {
    const wrap = document.createElement('div');
    wrap.style.cssText = 'position:relative;width:100%;';

    const input = document.createElement('input');
    input.type = 'text';
    input.value = currentValue || '';
    input.placeholder = getPluginText(param.placeholder || '') || 'Type to search';
    input.autocomplete = 'off';
    input.style.cssText = 'width:100%;padding:8px;box-sizing:border-box;border:1px solid #ddd;border-radius:4px;';
    input.dataset.id = param.id || '';
    input.dataset.paramId = param.id || '';

    const dropdown = document.createElement('div');
    dropdown.style.cssText = 'display:none;position:absolute;left:0;right:0;top:100%;z-index:10000;max-height:280px;overflow:auto;background:#fff;border:1px solid #ccd3dc;border-radius:4px;box-shadow:0 6px 18px rgba(0,0,0,.16);';
    const status = document.createElement('div');
    status.style.cssText = 'padding:9px;color:#667085;font-size:12px;';
    dropdown.appendChild(status);

    let options = Array.isArray(param.options) ? param.options : [];
    let loaded = options.length > 0;
    let loading = null;
    const valueOf = opt => String((opt && typeof opt === 'object') ? opt.value : opt);
    const labelOf = opt => String((opt && typeof opt === 'object') ? getPluginText(opt.label !== undefined ? opt.label : opt.value) : opt);

    const loadOptions = async () => {
        if (loaded) return options;
        if (loading) return loading;
        const rawUrl = String(param.options_url || '');
        if (!rawUrl) { loaded = true; return options; }
        const url = /^https?:\/\//i.test(rawUrl) ? rawUrl : API_BASE + (rawUrl.startsWith('/') ? rawUrl : '/' + rawUrl);
        status.textContent = currentLang === 'zh' ? '正在加载物种目录…' : 'Loading organism catalog…';
        dropdown.style.display = 'block';
        loading = (async () => {
            try {
                let payload;
                if (_searchableSelectOptionsCache.has(url)) payload = _searchableSelectOptionsCache.get(url);
                else {
                    const response = await fetch(url, { cache: 'no-store' });
                    if (!response.ok) throw new Error(`HTTP ${response.status}`);
                    payload = await response.json();
                    _searchableSelectOptionsCache.set(url, payload);
                }
                options = Array.isArray(payload) ? payload : (Array.isArray(payload.options) ? payload.options : []);
                loaded = true;
                return options;
            } catch (error) {
                status.textContent = (currentLang === 'zh' ? '目录加载失败：' : 'Catalog load failed: ') + error.message;
                throw error;
            } finally {
                loading = null;
            }
        })();
        return loading;
    };

    const renderMatches = () => {
        const query = input.value.trim().toLowerCase();
        const limit = Math.max(20, Number(param.max_visible_options) || 100);
        const matches = options.map((opt, index) => {
            const value = valueOf(opt).trim().toLowerCase();
            const label = labelOf(opt).trim().toLowerCase();
            let rank = 0;
            let position = index;
            if (query) {
                if (value === query) rank = 0;
                else if (label.startsWith(query)) rank = 1;
                else if (value.startsWith(query)) rank = 2;
                else if (label.includes(query)) rank = 3;
                else if (value.includes(query)) rank = 4;
                else rank = Number.POSITIVE_INFINITY;
                position = Math.min(
                    value.includes(query) ? value.indexOf(query) : Number.POSITIVE_INFINITY,
                    label.includes(query) ? label.indexOf(query) : Number.POSITIVE_INFINITY
                );
            }
            return { opt, index, rank, position };
        }).filter(match => Number.isFinite(match.rank))
          .sort((a, b) => a.rank - b.rank || a.position - b.position || a.index - b.index)
          .slice(0, limit)
          .map(match => match.opt);
        dropdown.innerHTML = '';
        matches.forEach(opt => {
            const item = document.createElement('div');
            const value = valueOf(opt);
            item.textContent = labelOf(opt);
            item.title = value;
            item.style.cssText = 'padding:7px 9px;cursor:pointer;color:#222;font-size:12px;border-bottom:1px solid #f0f0f0;';
            item.onmouseenter = () => { item.style.background = '#eef5ff'; };
            item.onmouseleave = () => { item.style.background = '#fff'; };
            item.onmousedown = event => {
                event.preventDefault();
                input.value = value;
                onChange(value);
                dropdown.style.display = 'none';
            };
            dropdown.appendChild(item);
        });
        if (matches.length === 0) {
            const empty = document.createElement('div');
            empty.style.cssText = 'padding:9px;color:#667085;font-size:12px;';
            empty.textContent = currentLang === 'zh' ? '未找到匹配物种；也可直接输入有效 KEGG code' : 'No match; you may enter a valid KEGG code directly';
            dropdown.appendChild(empty);
        }
        dropdown.style.display = 'block';
    };

    const openAndRender = async () => {
        try { await loadOptions(); renderMatches(); } catch (_) {}
    };
    input.onfocus = openAndRender;
    input.oninput = () => { onChange(input.value.trim()); openAndRender(); };
    input.onkeydown = event => { if (event.key === 'Escape') dropdown.style.display = 'none'; };
    input.onblur = () => setTimeout(() => { dropdown.style.display = 'none'; }, 150);

    wrap.appendChild(input);
    wrap.appendChild(dropdown);
    return wrap;
}

function renderSharedTagSelectWidget(container, param, currentValue, onChange, state) {
    const options = Array.isArray(param.options) ? param.options : [];
    const normalizeValues = value => {
        const rawValues = Array.isArray(value)
            ? value
            : (value !== undefined && value !== null && String(value) !== '' ? String(value).split(',') : []);
        return Array.from(new Set(rawValues.map(item => String(item).trim()).filter(Boolean)));
    };
    const currentValues = normalizeValues(currentValue);
    const valueOf = option => String((option && typeof option === 'object') ? option.value : option);
    const labelOf = option => {
        if (option && typeof option === 'object') return getPluginText(option.label !== undefined ? option.label : option.value);
        return String(option);
    };

    if (container._tsCleanup) { container._tsCleanup(); container._tsCleanup = null; }
    container._tsRefreshLanguage = null;
    container._tsSetValues = null;
    container.innerHTML = '';
    container.dataset.paramId = param.id || '';
    container.style.position = 'relative';
    container.style.width = '100%';

    const inputBox = document.createElement('div');
    inputBox.style.cssText = 'display:flex;flex-wrap:wrap;align-items:center;gap:3px;min-height:33px;padding:5px 24px 5px 6px;border:1px solid #ddd;border-radius:4px;background:#fff;cursor:pointer;position:relative;box-sizing:border-box;font-size:13px;line-height:1.5;';

    const arrow = document.createElement('span');
    arrow.style.cssText = 'position:absolute;right:6px;top:50%;transform:translateY(-50%);pointer-events:none;font-size:10px;color:#999;';
    arrow.innerHTML = '&#9662;';
    inputBox.appendChild(arrow);

    const dropdown = document.createElement('div');
    dropdown.style.cssText = 'display:none;position:absolute;top:100%;left:0;right:0;z-index:9999;background:#fff;border:1px solid #d0d5dd;border-radius:6px;box-shadow:0 4px 12px rgba(0,0,0,0.12);max-height:200px;overflow-y:auto;margin-top:2px;';

    const commit = () => onChange(currentValues.slice());
    const renderChips = () => {
        inputBox.querySelectorAll('.ts-chip').forEach(chip => chip.remove());
        currentValues.forEach(value => {
            const option = options.find(item => valueOf(item) === value);
            const chip = document.createElement('span');
            chip.className = 'ts-chip';
            chip.style.cssText = 'display:inline-flex;align-items:center;gap:1px;padding:0 4px 0 5px;background:#e8f0fe;color:#1a56db;border-radius:3px;font-size:11px;line-height:20px;white-space:nowrap;';
            chip.textContent = option ? labelOf(option) : value;
            const remove = document.createElement('span');
            remove.style.cssText = 'cursor:pointer;font-size:13px;font-weight:700;color:#6b7280;margin-left:1px;line-height:1;';
            remove.textContent = '\u00d7';
            remove.onmousedown = event => {
                event.preventDefault();
                event.stopPropagation();
                const index = currentValues.indexOf(value);
                if (index !== -1) currentValues.splice(index, 1);
                commit();
                renderChips();
                renderDropdownItems();
            };
            chip.appendChild(remove);
            inputBox.insertBefore(chip, arrow);
        });
    };

    const renderDropdownItems = () => {
        dropdown.innerHTML = '';
        const visibleOptions = options.filter(option => !option || !option.showWhen || evaluateLogic(option.showWhen, state));
        visibleOptions.forEach(option => {
            const optionValue = valueOf(option);
            const item = document.createElement('div');
            item.style.cssText = 'display:flex;align-items:center;gap:8px;padding:7px 12px;cursor:pointer;font-size:13px;color:#333;';
            item.onmouseenter = () => { item.style.background = '#f0f4ff'; };
            item.onmouseleave = () => { item.style.background = ''; };

            const check = document.createElement('span');
            check.style.cssText = 'width:16px;height:16px;border-radius:3px;border:1.5px solid #bbb;display:flex;align-items:center;justify-content:center;font-size:11px;flex-shrink:0;';
            if (currentValues.includes(optionValue)) {
                check.style.background = '#1a56db';
                check.style.borderColor = '#1a56db';
                check.style.color = '#fff';
                check.textContent = '\u2713';
            }

            const text = document.createElement('span');
            text.textContent = labelOf(option);
            item.appendChild(check);
            item.appendChild(text);
            item.onmousedown = event => {
                event.preventDefault();
                event.stopPropagation();
                const index = currentValues.indexOf(optionValue);
                if (index !== -1) currentValues.splice(index, 1); else currentValues.push(optionValue);
                commit();
                renderChips();
                renderDropdownItems();
            };
            dropdown.appendChild(item);
        });
    };

    let isOpen = false;
    const toggleDropdown = show => {
        isOpen = typeof show === 'boolean' ? show : !isOpen;
        dropdown.style.display = isOpen ? 'block' : 'none';
        arrow.innerHTML = isOpen ? '&#9652;' : '&#9662;';
    };
    inputBox.tabIndex = 0;
    inputBox.onmousedown = event => {
        if (event.target.closest('.ts-chip')) return;
        event.preventDefault();
        toggleDropdown();
    };
    inputBox.onfocus = () => { if (!isOpen) toggleDropdown(true); };
    const onDocumentMouseDown = event => { if (!container.contains(event.target)) toggleDropdown(false); };
    document.addEventListener('mousedown', onDocumentMouseDown);
    container._tsCleanup = () => document.removeEventListener('mousedown', onDocumentMouseDown);

    renderChips();
    renderDropdownItems();
    container._tsRefreshLanguage = () => {
        renderChips();
        renderDropdownItems();
    };
    container._tsSetValues = (values, emitChange = false) => {
        const nextValues = normalizeValues(values);
        currentValues.splice(0, currentValues.length, ...nextValues);
        if (emitChange) commit();
        renderChips();
        renderDropdownItems();
    };
    container.appendChild(inputBox);
    container.appendChild(dropdown);
}

function syncRInstallAllButtonLabel(button) {
    if (!button) return;
    const missing = Number(button.dataset.missing || 0);
    const state = button.dataset.state || 'checking';
    const labels = {
        checking: currentLang === 'zh' ? '正在检查...' : 'Checking...',
        complete: currentLang === 'zh' ? '所有包已安装' : 'All Installed',
        ready: currentLang === 'zh' ? `安装全部缺失 R 包 (${missing})` : `Install All Missing (${missing})`,
        installing: currentLang === 'zh' ? '批量安装中...' : 'Batch installing...',
        retry: currentLang === 'zh' ? '重试' : 'Retry'
    };
    const icons = {
        checking: 'fa-spinner fa-spin',
        complete: 'fa-check-circle',
        ready: 'fa-download',
        installing: 'fa-spinner fa-spin',
        retry: 'fa-download'
    };
    button.innerHTML = `<i class="fas ${icons[state] || icons.checking}"></i> ${labels[state] || labels.checking}`;
}

function renderRPanelUI(instance, container) {
    viewStatus.dispose(container);
    const p = instance.config;
    if (!Array.isArray(p.parameters)) p.parameters = [];
    let requiredPkgs = p.packages || [];
    let _lastKnownInstalled = []; // track last successful installed list to prevent regression

    // ---- Live Editor Sessions: track open vector editors for live re-rendering ----
    if (!instance._liveEditorSessions) instance._liveEditorSessions = new Map();
    if (typeof instance.autoOpenSvgEditor !== 'boolean') instance.autoOpenSvgEditor = true;
    if (typeof instance.rPackageDetailsExpanded !== 'boolean') instance.rPackageDetailsExpanded = false;
    if (typeof instance.resultPanelCollapsed !== 'boolean') instance.resultPanelCollapsed = false;
    if (!Number.isFinite(instance.resultPanelWidth)) instance.resultPanelWidth = 280;

    // ---- Standalone editor mode flag ----
    const isStandaloneEditor = !!instance.__standaloneMode;

    // Declare rlog — overridden below for normal mode with R panel log box
    let rlog;
    if (isStandaloneEditor) {
        rlog = function(msg) {
            console.log('[Editor]', msg);
            try { document.title = `${instance.__standaloneFilename || 'Editor'} — ${msg.replace(/<[^>]*>/g, '')}`; } catch(e) {}
        };
    }

    // ---- Normal mode: set up full R panel UI ----
    if (!isStandaloneEditor) {
        const iconClass = p.icon || 'fa-chart-pie';
        const iconColor = p.icon_color || '#e91e63';

    container.innerHTML = `
        <div class="r-panel-root">
            <div class="tool-header">
                <div class="tool-title" style="display:flex; align-items:center; gap:8px;">
                    <i class="fas ${iconClass}" style="color:${iconColor};"></i>
                    ${getPluginText(p.name)}
                    <span class="r-badge"><i class="fab fa-r-project"></i> R</span>
                </div>
                <div class="tool-desc">${getPluginText(p.description)}</div>
            </div>

            <div class="r-mirror-bar">
                <label><i class="fas fa-server"></i> <span class="r-lbl-mirror">${currentLang==='zh'?'CRAN 镜像':'CRAN Mirror'}</span>:</label>
                <select class="r-mirror-select">
                    <option value="auto" selected>${currentLang==='zh'?'自动（推荐）':'Automatic (recommended)'}</option>
                    <option value="https://mirrors.tuna.tsinghua.edu.cn/CRAN">清华 Tsinghua (China)</option>
                    <option value="https://mirrors.ustc.edu.cn/CRAN">中科大 USTC (China)</option>
                    <option value="https://mirrors.nju.edu.cn/CRAN">南京大学 NJU (China)</option>
                    <option value="https://mirrors.zju.edu.cn/CRAN">浙江大学 ZJU (China)</option>
                    <option value="https://cloud.r-project.org">Global CDN (cloud.r-project.org)</option>
                    <option value="https://cran.rstudio.com">RStudio (US)</option>
                </select>
                <span class="r-runtime-status"></span>
                <div class="r-outdir-box">
                    <label class="r-outdir-open-label" title="${currentLang==='zh'?'点击打开上次运行输出目录':'Click to open last run output directory'}"><i class="fas fa-folder-open"></i> <span class="r-lbl-outdir">${currentLang==='zh'?'结果输出目录':'Output Directory'}</span>: <i class="fas fa-external-link-alt" style="font-size:11px; opacity:.75;"></i></label>
                    <input type="text" class="r-outdir-input" placeholder="${t('auto_output_dir_hint')}" />
                </div>
            </div>

            <div class="r-pkg-section">
                <div class="r-pkg-title">
                    <button type="button" class="r-pkg-toggle" aria-expanded="false">
                        <i class="fas fa-chevron-right r-pkg-toggle-icon"></i>
                        <span><i class="fas fa-cubes"></i> <span class="r-lbl-reqpkg">${currentLang==='zh'?'所需 R 包':'Required R Packages'}</span> <span class="r-pkg-count">(${requiredPkgs.length})</span></span>
                    </button>
                    <button class="r-install-all-btn" data-state="checking" data-missing="0"><i class="fas fa-spinner fa-spin"></i> ${currentLang==='zh'?'正在检查...':'Checking...'}</button>
                </div>
                <div class="r-pkg-body">
                    <div class="r-pkg-grid"></div>
                    <div class="r-install-log" data-auto-close-log="true"></div>
                </div>
            </div>

            <div class="r-main-area">
                <div class="r-params-panel">
                    <h3><i class="fas fa-sliders-h"></i> <span class="r-lbl-params">${currentLang==='zh'?'参数配置':'Parameters'}</span></h3>
                    <div class="r-params-form"></div>
                    <button class="btn-run r-run-btn"><i class="fas fa-play"></i> <span class="r-lbl-run">${currentLang==='zh'?'运行分析':'Run Analysis'}</span></button>
                </div>
                <div class="r-result-panel">
                    <div class="r-result-resizer" title="${currentLang==='zh'?'拖动调整结果面板宽度':'Drag to resize output panel'}"></div>
                    <h3 class="r-result-header">
                        <span class="r-result-title"><i class="fas fa-list-alt"></i> <span class="r-lbl-result">${currentLang==='zh'?'结果文件':'Files'}</span></span>
                        <label class="r-auto-open-svg-label">
                            <input type="checkbox" class="r-auto-open-svg-toggle" ${instance.autoOpenSvgEditor ? 'checked' : ''} style="cursor:pointer;accent-color:#1976d2;" />
                            <span class="r-lbl-auto-open-svg">${currentLang==='zh'?'自动打开编辑器':'Auto-open editor'}</span>
                        </label>
                        <button type="button" class="r-result-toggle" title="${currentLang==='zh'?'收起结果面板':'Collapse output panel'}" aria-expanded="true"><i class="fas fa-chevron-right"></i></button>
                    </h3>
                    <div class="r-result-filelist">
                        <div class="r-result-placeholder">
                            <i class="fas fa-folder-open" style="font-size:48px; color:#e0e0e0;"></i>
                            <p>${currentLang==='zh'?'运行分析后将在此显示所有输出文件':'Output files will be listed here after analysis'}</p>
                        </div>
                    </div>
                </div>
            </div>

            <div class="local-log-container" style="margin-top:12px;">
                <div class="local-log-header"><i class="fas fa-terminal"></i> ${t('log-header')}</div>
                <div class="local-log-box r-local-log"></div>
            </div>
        </div>
    `;

    const mirrorSelect = container.querySelector('.r-mirror-select');
    const runtimeStatus = container.querySelector('.r-runtime-status');
    const outDirInput = container.querySelector('.r-outdir-input');
    const outDirLabel = container.querySelector('.r-outdir-open-label');
    const pkgSection = container.querySelector('.r-pkg-section');
    const pkgToggle = container.querySelector('.r-pkg-toggle');
    const pkgBody = container.querySelector('.r-pkg-body');
    const pkgGrid = container.querySelector('.r-pkg-grid');
    const installLogEl = container.querySelector('.r-install-log');
    const paramsForm = container.querySelector('.r-params-form');
    const runBtn = container.querySelector('.r-run-btn');
    const resultFileList = container.querySelector('.r-result-filelist');
    const resultPlaceholder = container.querySelector('.r-result-placeholder');
    const resultPanel = container.querySelector('.r-result-panel');
    const resultPanelToggle = container.querySelector('.r-result-toggle');
    const resultPanelResizer = container.querySelector('.r-result-resizer');
    const autoOpenSvgToggle = container.querySelector('.r-auto-open-svg-toggle');
    const rLogBox = container.querySelector('.r-local-log');
    instance.logUI = rLogBox;
    instance.outDir = instance.outDir || '';
    outDirInput.value = instance.outDir || instance.lastRunOutDir || '';
    if (!instance.lastRunOutDir) instance.lastRunOutDir = '';

    const syncPackageDetails = () => {
        const expanded = !!instance.rPackageDetailsExpanded;
        pkgSection.classList.toggle('is-expanded', expanded);
        pkgBody.hidden = !expanded;
        pkgToggle.setAttribute('aria-expanded', String(expanded));
        const icon = pkgToggle.querySelector('.r-pkg-toggle-icon');
        if (icon) icon.className = `fas ${expanded ? 'fa-chevron-down' : 'fa-chevron-right'} r-pkg-toggle-icon`;
        pkgToggle.title = currentLang === 'zh'
            ? (expanded ? '收起 R 包列表' : '展开 R 包列表')
            : (expanded ? 'Collapse R package list' : 'Expand R package list');
    };
    pkgToggle.onclick = () => {
        instance.rPackageDetailsExpanded = !instance.rPackageDetailsExpanded;
        syncPackageDetails();
    };
    syncPackageDetails();

    const syncResultPanel = () => {
        const collapsed = !!instance.resultPanelCollapsed;
        resultPanel.classList.toggle('is-collapsed', collapsed);
        resultPanel.style.flexBasis = collapsed ? '' : `${instance.resultPanelWidth}px`;
        resultPanelToggle.setAttribute('aria-expanded', String(!collapsed));
        resultPanelToggle.title = currentLang === 'zh'
            ? (collapsed ? '展开结果面板' : '收起结果面板')
            : (collapsed ? 'Expand output panel' : 'Collapse output panel');
        const icon = resultPanelToggle.querySelector('i');
        if (icon) icon.className = `fas ${collapsed ? 'fa-chevron-left' : 'fa-chevron-right'}`;
    };
    resultPanelToggle.onclick = () => {
        instance.resultPanelCollapsed = !instance.resultPanelCollapsed;
        syncResultPanel();
    };
    resultPanelResizer.onmousedown = event => {
        if (instance.resultPanelCollapsed || event.button !== 0) return;
        event.preventDefault();
        const startX = event.clientX;
        const startWidth = resultPanel.getBoundingClientRect().width;
        const oldUserSelect = document.body.style.userSelect;
        document.body.style.userSelect = 'none';
        resultPanel.classList.add('is-resizing');
        const onMove = moveEvent => {
            const width = Math.max(220, Math.min(520, startWidth + startX - moveEvent.clientX));
            instance.resultPanelWidth = Math.round(width);
            resultPanel.style.flexBasis = `${instance.resultPanelWidth}px`;
        };
        const onUp = () => {
            document.removeEventListener('mousemove', onMove);
            document.removeEventListener('mouseup', onUp);
            document.body.style.userSelect = oldUserSelect;
            resultPanel.classList.remove('is-resizing');
        };
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
    };
    syncResultPanel();

    if (outDirLabel) {
        outDirLabel.style.cursor = 'pointer';
        outDirLabel.onclick = () => openRunOutputDirectory(instance.lastRunOutDir);
    }

    if (autoOpenSvgToggle) {
        autoOpenSvgToggle.checked = !!instance.autoOpenSvgEditor;
        autoOpenSvgToggle.onchange = () => {
            instance.autoOpenSvgEditor = !!autoOpenSvgToggle.checked;
        };
    }

    // --- Output Dir input: drag & drop + manual input ---
    outDirInput.ondragover = e => { e.preventDefault(); e.stopPropagation(); outDirInput.style.borderColor = '#2196f3'; outDirInput.style.background = '#e3f2fd'; };
    outDirInput.ondragleave = () => { outDirInput.style.borderColor = '#ddd'; outDirInput.style.background = ''; };
    outDirInput.ondrop = async e => {
        e.preventDefault(); e.stopPropagation();
        outDirInput.style.borderColor = '#ddd'; outDirInput.style.background = '';
        const files = e.dataTransfer.files;
        if (files && files.length > 0) {
            const f = files[0];
            const fpath = f.path;
            let dirPath = fpath;
            try {
                const st = await ipcRenderer.invoke('host-fs-stat', fpath);
                dirPath = st && st.isDirectory ? fpath : require('path').dirname(fpath);
            } catch (_) {}
            outDirInput.value = dirPath;
            instance.outDir = dirPath;
            rlog((currentLang==='zh'?'输出目录已设置为: ':'Output directory set to: ') + dirPath);
        }
    };
    outDirInput.oninput = () => { instance.outDir = outDirInput.value.trim(); };

    rlog = function(msg, skipGlobal) {
        const div = document.createElement('div');
        div.className = 'log-entry';
        div.style.cssText = 'padding:2px 6px;font-family:Consolas,monospace;font-size:12px;white-space:pre-wrap;word-break:break-word;';
        const ts = new Date().toLocaleTimeString();
        let cls = 'level-system';
        const isRDebug = /\[DEBUG\]/.test(msg);
        if (/\[ERROR\]/.test(msg) || (!isRDebug && /Error:/.test(msg)) || /FAILED/.test(msg)) cls = 'level-error';
        else if (/✅|成功|Success|Done|OUTPUT/.test(msg)) cls = 'level-success';
        else if (!isRDebug && /WARNING|WARN/.test(msg)) cls = 'level-user';
        else if (/Pull (progress|status|complete)|Pulling image|WSL pull/i.test(msg)) cls = 'level-pull-progress';
        else if (isRDebug) cls = 'level-debug';
        div.innerHTML = `<span style="opacity:.65;font-size:11px;margin-right:8px;color:rgba(255,255,255,.6)">[${ts}]</span><span class="${cls}">${escapeHtml(msg)}</span>`;
        rLogBox.appendChild(div); rLogBox.scrollTop = rLogBox.scrollHeight;
    };

    // ------ R Docker Runtime ------
    let rPreparationTimer = null;
    async function checkRuntime() {
        clearTimeout(rPreparationTimer);
        try {
            const j = await fetchRRuntimeStatus();
            if (!runtimeStatus.isConnected) return false;
            runtimeStatus.onclick = null;
            runtimeStatus.title = '';
            const zh = currentLang === 'zh';
            if (j.ready || j.status === 'success') {
                runtimeStatus.innerHTML = `<span style="color:#66bb6a;font-size:12px;"><i class="fas fa-check-circle"></i> ${zh?'R 环境就绪':'R environment ready'}</span>`;
                runtimeStatus.onclick = () => showRImageInstallDialog('', checkRuntime);
                runtimeStatus.style.cursor = 'pointer';
                if (j.repo_mode || j.repos) mirrorSelect.value = j.repo_mode || j.repos;
                return true;
            }
            if (j.runtime_state === 'attention') {
                runtimeStatus.innerHTML = `<button class="r-environment-repair">${zh?'R 环境需处理':'R environment needs attention'}</button>`;
                runtimeStatus.title = j.message || '';
                runtimeStatus.querySelector('button').onclick = () => showRImageInstallDialog('', checkRuntime);
            } else {
                const phase = j.preparation?.phase;
                const deploying = ['verifying-archive', 'importing', 'validating', 'validating-existing'].includes(phase);
                const label = deploying
                    ? (zh ? '正在完成 R 环境安装验证…' : 'Completing R installation verification…')
                    : (zh ? '正在连接 R 运行环境…' : 'Connecting to R environment…');
                runtimeStatus.innerHTML = `<span style="color:#78909c;font-size:12px;"><i class="fas fa-spinner fa-spin"></i> ${label}</span>`;
                if (runtimeStatus.isConnected && !document.hidden && container.closest('.page-view.active')) rPreparationTimer = setTimeout(() => {
                    if (runtimeStatus.isConnected && !document.hidden && container.closest('.page-view.active')) checkRuntime();
                }, document.hidden ? 10000 : 1500);
            }
            return false;
        } catch (error) {
            runtimeStatus.textContent = currentLang === 'zh' ? '无法连接后端' : 'Backend unavailable';
            return false;
        }
    }

    // Mirror select auto-apply on change
    mirrorSelect.onchange = async () => {
        const repo = mirrorSelect.value;
        try {
            const r = await fetch(API_BASE + '/r/set-repo', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({repo})});
            const j = await r.json();
            if (j.status==='success') {
                notifyStatusChanged('r-runtime');
                rlog((currentLang==='zh'?'镜像已切换为: ':'Mirror set to: ') + (j.repos || (currentLang==='zh'?'自动选择（后台测速中）':'Auto (testing in background)')));
            }
        } catch(e) { rlog('Error: '+e); }
    };
    // ------ Packages ------
    async function scanDeps() {
        try {
            const r = await fetch(API_BASE + '/r/scan-deps', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({pluginId: p.id})});
            const j = await r.json();
            if (j.status==='success' && j.packages && j.packages.length > 0) {
                requiredPkgs = j.packages;
                p.packages = j.packages;
                container.querySelector('.r-pkg-count').textContent = '(' + requiredPkgs.length + ')';
                if (j.detected && j.config_original && j.detected.length > j.config_original.length) {
                    const newPkgs = j.detected.filter(x => !j.config_original.includes(x));
                    if (newPkgs.length > 0) rlog((currentLang==='zh'?'自动检测到额外依赖包: ':'Auto-detected extra dependencies: ') + newPkgs.join(', '));
                }
            }
        } catch(e){}
    }
    let packageLoadSequence = 0;
    let packageRenderKey = '';
    async function loadPackages(skipScanDeps) {
        const sequence = ++packageLoadSequence;
        if (!skipScanDeps) await scanDeps();
        let installed = _lastKnownInstalled; // fallback to last known on error
        try {
            const j = await fetchRPackages();
            if (!container.isConnected || sequence !== packageLoadSequence) return;
            if (j.status==='success') {
                installed = (j.packages||[]).map(x=>x.package);
                _lastKnownInstalled = installed;
            }
        } catch(e){
            const button = container.querySelector('.r-install-all-btn');
            if (button && !_lastKnownInstalled.length) {
                button.dataset.state = 'retry';
                syncRInstallAllButtonLabel(button);
                button.onclick = () => loadPackages(true);
            }
            return;
        }
        if (!container.isConnected || sequence !== packageLoadSequence) return;
        const renderKey = JSON.stringify([requiredPkgs, installed, currentLang]);
        if (renderKey === packageRenderKey && !container.querySelector('.r-pkg-btn .fa-spinner')) return;
        packageRenderKey = renderKey;

        // Update Install All button state
        const installAllBtn = container.querySelector('.r-install-all-btn');
        const getPkgName = (spec) => (_rPackagesTabMod || (_rPackagesTabMod = require('./r-packages-tab'))).extractRPkgName(spec);
        const installedLower = new Set(installed.map(x => String(x).toLowerCase()));
        const isInstalledPkg = (spec) => {
            const nm = getPkgName(spec);
            return installed.includes(nm) || installedLower.has(nm.toLowerCase());
        };
        const missingPkgs = requiredPkgs.filter(pkg => !isInstalledPkg(pkg));
        if (installAllBtn) {
            if (missingPkgs.length === 0) {
                installAllBtn.dataset.busy = '1';
                installAllBtn.dataset.state = 'complete';
                installAllBtn.dataset.missing = '0';
                syncRInstallAllButtonLabel(installAllBtn);
                installAllBtn.style.cursor = 'default';
                installAllBtn.style.pointerEvents = 'none';
                installAllBtn.onclick = null;
            } else {
                installAllBtn.dataset.busy = '0';
                installAllBtn.dataset.state = 'ready';
                installAllBtn.dataset.missing = String(missingPkgs.length);
                syncRInstallAllButtonLabel(installAllBtn);
                installAllBtn.style.cursor = 'pointer';
                installAllBtn.style.pointerEvents = 'auto';
                installAllBtn.onclick = () => doInstallAllMissing(missingPkgs);
            }
        }

        pkgGrid.innerHTML = '';
        requiredPkgs.forEach(pkg => {
            const pkgName = getPkgName(pkg);
            const done = isInstalledPkg(pkg);
            const item = document.createElement('div');
            item.className = 'r-pkg-item' + (done?' installed':'');
            item.innerHTML = `
                <span class="r-pkg-icon">${done?'<i class="fas fa-check-circle" style="color:#4caf50"></i>':'<i class="fas fa-exclamation-circle" style="color:#ff9800"></i>'}</span>
                <span class="r-pkg-name" title="${escapeHtml(pkg)}">${escapeHtml(pkgName)}</span>
                <button class="r-pkg-btn${done?' rpkg-btn-busy':''}" data-busy="${done?'1':'0'}">${done?(currentLang==='zh'?'已安装':'Installed'):(currentLang==='zh'?'一键安装':'Install')}</button>
            `;
            const btn = item.querySelector('.r-pkg-btn');
            btn.onclick = () => { if (btn.dataset.busy === '1') return; doInstallPkg(pkg, btn, item); };
            pkgGrid.appendChild(item);
        });
    }

    function logRInstallDiagnosis(j) {
        const diag = j && j.diagnosis;
        if (!diag) return;
        const summary = (currentLang==='zh' ? diag.summary_zh : diag.summary_en) || '';
        const hint = (currentLang==='zh' ? diag.hint_zh : diag.hint_en) || '';
        if (!summary) return;
        const failedList = Array.isArray(diag.failed_packages) && diag.failed_packages.length > 0
            ? ` (${diag.failed_packages.join(', ')})`
            : '';
        rlog(`[${diag.code || 'DIAGNOSIS'}] ${summary}${failedList}${hint ? ' ' + hint : ''}`, true);
    }

    async function doInstallPkg(pkg, btn, item) {
        btn.dataset.busy = '1';
        btn.disabled = true;
        btn.classList.add('rpkg-btn-busy');
        btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> ' + (currentLang==='zh'?'安装中...':'Installing...');
        scheduleWebContentsFocusRestore('r-plugin-install-start');
        try {
            const r = await fetch(API_BASE + '/r/install-packages',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({packages:[pkg], skip_repair: true})});
            const j = await r.json();
            if(j.status==='success') {
                scheduleWebContentsFocusRestore('r-plugin-install-job-created');
                pollInstallJob(j.job_id, btn, item, pkg, j.run_id);
            }
            else {
                rlog((currentLang==='zh'?'安装失败: ':'Install failed: ')+j.message, true);
                finishAutoCloseInstallLog(installLogEl, {...j, state:'failed'});
                btn.dataset.busy = '0';
                btn.disabled = false;
                btn.classList.remove('rpkg-btn-busy');
                btn.innerHTML = currentLang==='zh'?'一键安装':'Install';
                scheduleWebContentsFocusRestore('r-plugin-install-error');
            }
        } catch(e){
            rlog('Error: '+e, true);
            finishAutoCloseInstallLog(installLogEl, {state:'failed', message:String(e)});
            btn.dataset.busy = '0';
            btn.disabled = false;
            btn.classList.remove('rpkg-btn-busy');
            btn.innerHTML = currentLang==='zh'?'一键安装':'Install';
            scheduleWebContentsFocusRestore('r-plugin-install-exception');
        }
    }

    function setPackageButtonsInstalling(installing) {
        pkgGrid.querySelectorAll('.r-pkg-item:not(.installed) .r-pkg-btn').forEach(btn => {
            btn.dataset.busy = installing ? '1' : '0';
            btn.disabled = installing;
            btn.classList.toggle('rpkg-btn-busy', installing);
            btn.innerHTML = installing
                ? '<i class="fas fa-spinner fa-spin"></i> ' + (currentLang==='zh'?'安装中...':'Installing...')
                : (currentLang==='zh'?'一键安装':'Install');
        });
    }

    async function doInstallAllMissing(missingPkgs) {
        if (!missingPkgs || missingPkgs.length === 0) return;
        const installAllBtn = container.querySelector('.r-install-all-btn');
        if (installAllBtn) {
            installAllBtn.dataset.busy = '1';
            installAllBtn.dataset.state = 'installing';
            installAllBtn.dataset.missing = String(missingPkgs.length);
            syncRInstallAllButtonLabel(installAllBtn);
            installAllBtn.style.pointerEvents = 'none';
        }
        setPackageButtonsInstalling(true);
        scheduleWebContentsFocusRestore('r-plugin-batch-install-start');
        rlog((currentLang==='zh'?`开始批量安装 ${missingPkgs.length} 个缺失包: `:`Batch installing ${missingPkgs.length} missing packages: `) + missingPkgs.join(', '), true);
        try {
            const r = await fetch(API_BASE + '/r/install-packages',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({packages: missingPkgs})});
            const j = await r.json();
            if (j.status==='success') {
                scheduleWebContentsFocusRestore('r-plugin-batch-install-job-created');
                installLogEl.style.display = 'block';
                const batchLabel = currentLang==='zh'?'批量安装':'Batch Install';
                if (j.run_id) {
                    const headerDiv = '<div class="r-install-log-header"><i class="fas fa-spinner fa-spin"></i> '+batchLabel+' ('+missingPkgs.length+')</div>';
                    installLogEl.innerHTML = headerDiv;
                    const logBody = document.createElement('div');
                    installLogEl.appendChild(logBody);
                    const es = new EventSource(auxApiUrl(`/logs/stream?runId=${encodeURIComponent(j.run_id)}`));
                    es.onmessage = (ev) => {
                        try {
                            const d = JSON.parse(ev.data);
                            if (d.type === 'log' && d.line) {
                                appendArchivedInstallEvent(logBody, d, 300);
                            }
                        } catch(e){}
                    };
                    const statusTimer = setNonOverlappingInterval(async () => {
                        try {
                            const j2 = await readInstallStatus(j.job_id, logBody);
                            if(j2.state==='done'||j2.state==='failed'){
                                clearInterval(statusTimer);
                                es.close();
                                if(j2.state==='done'){
                                    rlog('✅ '+(currentLang==='zh'?'所有包安装完成！':'All packages installed!'), true);
                                } else {
                                    rlog('❌ '+(currentLang==='zh'?'部分包安装失败，请检查日志':'Some packages failed, check log'), true);
                                    logRInstallDiagnosis(j2);
                                }
                                if (installAllBtn) {
                                    installAllBtn.dataset.busy = '0';
                                    installAllBtn.style.pointerEvents = 'auto';
                                }
                                scheduleWebContentsFocusRestore('r-plugin-batch-install-finished');
                                finishAutoCloseInstallLog(installLogEl, {...j2, run_id:j2.run_id || j.run_id}, logBody);
                                packageRenderKey = '';
                                notifyStatusChanged('r-packages');
                                loadPackages(true);
                            }
                        } catch(e){}
                    }, 900, container, () => es.close());
                } else {
                    const iv = setNonOverlappingInterval(async ()=>{
                        try {
                            const r2 = await fetch(auxApiUrl('/r/install-status?job_id='+encodeURIComponent(j.job_id)), { cache: 'no-store', signal: AbortSignal.timeout(10000) });
                            const j2 = await r2.json();
                            if(j2.status!=='success'){clearInterval(iv);return;}
                            const lines = j2.log||[];
                            installLogEl.innerHTML = '<div class="r-install-log-header"><i class="fas fa-spinner fa-spin"></i> '+batchLabel+' ('+missingPkgs.length+')</div>' + lines.slice(-8).map(l=>'<div class="r-install-log-line">'+escapeHtml(l)+'</div>').join('');
                            installLogEl.scrollTop = installLogEl.scrollHeight;
                            if(j2.state==='done'||j2.state==='failed'){
                                clearInterval(iv);
                                if(j2.state==='done'){
                                    rlog('✅ '+(currentLang==='zh'?'所有包安装完成！':'All packages installed!'), true);
                                } else {
                                    rlog('❌ '+(currentLang==='zh'?'部分包安装失败，请检查日志':'Some packages failed, check log'), true);
                                    logRInstallDiagnosis(j2);
                                }
                                if (installAllBtn) {
                                    installAllBtn.dataset.busy = '0';
                                    installAllBtn.style.pointerEvents = 'auto';
                                }
                                scheduleWebContentsFocusRestore('r-plugin-batch-install-finished');
                                finishAutoCloseInstallLog(installLogEl, j2);
                                packageRenderKey = '';
                                notifyStatusChanged('r-packages');
                                loadPackages(true);
                            }
                        } catch(e){}
                    }, 900, container);
                }
            } else {
                rlog((currentLang==='zh'?'批量安装失败: ':'Batch install failed: ')+j.message, true);
                finishAutoCloseInstallLog(installLogEl, {...j, state:'failed'});
                if (installAllBtn) {
                    installAllBtn.dataset.busy = '0';
                    installAllBtn.style.pointerEvents = 'auto';
                    installAllBtn.dataset.state = 'retry';
                    syncRInstallAllButtonLabel(installAllBtn);
                }
                setPackageButtonsInstalling(false);
                scheduleWebContentsFocusRestore('r-plugin-batch-install-error');
            }
        } catch(e) {
            rlog('Error: '+e, true);
            finishAutoCloseInstallLog(installLogEl, {state:'failed', message:String(e)});
            if (installAllBtn) {
                installAllBtn.dataset.busy = '0';
                installAllBtn.style.pointerEvents = 'auto';
                installAllBtn.dataset.state = 'retry';
                syncRInstallAllButtonLabel(installAllBtn);
            }
            setPackageButtonsInstalling(false);
            scheduleWebContentsFocusRestore('r-plugin-batch-install-exception');
        }
    }

    function pollInstallJob(jobId, btn, item, pkg, sseRunId) {
        installLogEl.style.display = 'block';
        if (sseRunId) {
            const headerDiv = '<div class="r-install-log-header"><i class="fas fa-spinner fa-spin"></i> '+pkg+'</div>';
            installLogEl.innerHTML = headerDiv;
            const logBody = document.createElement('div');
            installLogEl.appendChild(logBody);
            const es = new EventSource(auxApiUrl(`/logs/stream?runId=${encodeURIComponent(sseRunId)}`));
            es.onmessage = (ev) => {
                try {
                    const d = JSON.parse(ev.data);
                    if (d.type === 'log' && d.line) {
                        appendArchivedInstallEvent(logBody, d, 220);
                    }
                } catch(e){}
            };
            const statusTimer = setNonOverlappingInterval(async () => {
                try {
                    const j = await readInstallStatus(jobId, logBody);
                    if(j.state==='done'||j.state==='failed'){
                        clearInterval(statusTimer);
                        es.close();
                        if(j.state==='done'){
                            rlog('✅ '+pkg+' '+(currentLang==='zh'?'安装成功':'installed'), true);
                            if (item) {
                                item.classList.add('installed');
                                const icon = item.querySelector('.r-pkg-icon');
                                if (icon) icon.innerHTML = '<i class="fas fa-check-circle" style="color:#4caf50"></i>';
                            }
                            if (btn) {
                                btn.dataset.busy = '1';
                                btn.disabled = true;
                                btn.classList.add('rpkg-btn-busy');
                                btn.innerHTML = currentLang==='zh'?'已安装':'Installed';
                            }
                            if (!_lastKnownInstalled.includes(pkg)) _lastKnownInstalled.push(pkg);
                        } else {
                            rlog('❌ '+pkg+' '+(currentLang==='zh'?'安装失败，请查看日志':'install failed, check log'), true);
                            logRInstallDiagnosis(j);
                            if (btn) {
                                btn.dataset.busy = '0';
                                btn.disabled = false;
                                btn.classList.remove('rpkg-btn-busy');
                                btn.innerHTML = currentLang==='zh'?'一键安装':'Install';
                            }
                        }
                        scheduleWebContentsFocusRestore('r-plugin-install-finished');
                        finishAutoCloseInstallLog(installLogEl, {...j, run_id:j.run_id || sseRunId}, logBody);
                        packageRenderKey = '';
                        notifyStatusChanged('r-packages');
                        loadPackages(true);
                    }
                } catch(e){}
            }, 900, container, () => es.close());
        } else {
            const iv = setNonOverlappingInterval(async ()=>{
                try {
                    const r = await fetch(auxApiUrl('/r/install-status?job_id='+encodeURIComponent(jobId)), { cache: 'no-store', signal: AbortSignal.timeout(10000) });
                    const j = await r.json();
                    if(j.status!=='success'){clearInterval(iv);return;}
                    const lines = j.log||[];
                    installLogEl.innerHTML = '<div class="r-install-log-header"><i class="fas fa-spinner fa-spin"></i> '+pkg+'</div>' + lines.slice(-6).map(l=>'<div class="r-install-log-line">'+escapeHtml(l)+'</div>').join('');
                    installLogEl.scrollTop = installLogEl.scrollHeight;
                    if(j.state==='done'||j.state==='failed'){
                        clearInterval(iv);
                        if(j.state==='done'){
                            rlog('✅ '+pkg+' '+(currentLang==='zh'?'安装成功':'installed'), true);
                            if (item) {
                                item.classList.add('installed');
                                const icon = item.querySelector('.r-pkg-icon');
                                if (icon) icon.innerHTML = '<i class="fas fa-check-circle" style="color:#4caf50"></i>';
                            }
                            if (btn) {
                                btn.dataset.busy = '1';
                                btn.disabled = true;
                                btn.classList.add('rpkg-btn-busy');
                                btn.innerHTML = currentLang==='zh'?'已安装':'Installed';
                            }
                            if (!_lastKnownInstalled.includes(pkg)) _lastKnownInstalled.push(pkg);
                        } else {
                            rlog('❌ '+pkg+' '+(currentLang==='zh'?'安装失败，请查看日志':'install failed, check log'), true);
                            logRInstallDiagnosis(j);
                            if (btn) {
                                btn.dataset.busy = '0';
                                btn.disabled = false;
                                btn.classList.remove('rpkg-btn-busy');
                                btn.innerHTML = currentLang==='zh'?'一键安装':'Install';
                            }
                        }
                        scheduleWebContentsFocusRestore('r-plugin-install-finished');
                        finishAutoCloseInstallLog(installLogEl, j);
                        packageRenderKey = '';
                        notifyStatusChanged('r-packages');
                        loadPackages(true);
                    }
                } catch(e){}
            }, 900, container);
        }
    }

    // ------ Parameters (State-Driven v2) ------

    // Centralised state store for R panel
    if (!instance.state) instance.state = {};
    const S = instance.state;

    // Seed defaults
    p.parameters.forEach(pm => {
        if (S[pm.id] !== undefined) return;
        if (pm.type === 'file') {
            const isMultiFile = !!(pm.multiple || pm.allow_multiple);
            if (isMultiFile) {
                S[pm.id] = pm._filePaths || [];
                if (!pm._files) pm._files = [];
            } else {
                S[pm.id] = pm._filePath || '';
            }
        }
        else if (pm.type === 'checkbox')  { S[pm.id] = pm.default !== undefined ? !!pm.default : !!pm.checked; }
        else if (pm.type === 'checkbox_group') { S[pm.id] = pm.default !== undefined ? String(pm.default) : ''; }
        else if (pm.type === 'tag_select') { S[pm.id] = Array.isArray(pm.default) ? pm.default.slice() : (pm.default !== undefined && pm.default !== '' ? [String(pm.default)] : []); }
        else if (pm.type === 'group_header') { S[pm.id] = pm.collapsed !== false ? false : true; }
        else if (pm.type === 'button')    { S[pm.id] = pm.default !== undefined ? pm.default : false; }
        else if (pm.type === 'color')     { S[pm.id] = pm.default || ''; }
        else if (pm.type === 'select')    { S[pm.id] = pm.default !== undefined ? String(pm.default) : ''; }
        else                              { S[pm.id] = pm.default !== undefined ? pm.default : ''; }
    });

    function renderRCheckboxGroupWidget(widget, param) {
        const options = Array.isArray(param.options) ? param.options : [];
        const exclusive = param.multiple !== true;
        const currentValue = S[param.id];
        const currentValues = Array.isArray(currentValue)
            ? currentValue.map(v => String(v))
            : (currentValue !== undefined && currentValue !== null && String(currentValue) !== '' ? [String(currentValue)] : []);
        const visibleOptions = options.filter(opt => !opt || !opt.showWhen || evaluateLogic(opt.showWhen, S));

        const valueOf = (opt) => String((opt && typeof opt === 'object') ? opt.value : opt);
        const labelOf = (opt) => {
            if (opt && typeof opt === 'object') return getPluginText(opt.label !== undefined ? opt.label : opt.value);
            return String(opt);
        };

        const stacked = String(param.optionLayout || '') === 'stacked';
        widget.innerHTML = '';
        widget.style.display = 'grid';
        widget.style.gridTemplateColumns = param.columns ? `repeat(${Math.max(1, Number(param.columns) || 1)}, minmax(0, 1fr))` : 'repeat(auto-fit, minmax(140px, 1fr))';
        widget.style.gap = stacked ? '16px 28px' : '8px';

        let activeValue = exclusive ? (currentValues[0] || '') : currentValues.slice();
        if (exclusive) {
            const visibleValues = visibleOptions.map(valueOf);
            if (!activeValue || !visibleValues.includes(String(activeValue))) {
                const fallbackOpt = visibleOptions.find(opt => valueOf(opt));
                activeValue = fallbackOpt ? valueOf(fallbackOpt) : '';
                S[param.id] = activeValue;
            }
        }

        visibleOptions.forEach(opt => {
            const optValue = valueOf(opt);
            const row = document.createElement('label');
            row.style.cssText = stacked
                ? 'display:flex;flex-direction:column;align-items:flex-start;gap:6px;cursor:pointer;user-select:none;'
                : 'display:flex;align-items:center;gap:8px;padding:6px 8px;border:1px solid #444;border-radius:6px;background:rgba(30,30,50,0.35);cursor:pointer;user-select:none;';
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = exclusive ? String(activeValue) === optValue : currentValues.includes(optValue);
            cb.style.cssText = stacked ? 'cursor:pointer;accent-color:#1976d2;margin-left:2px;' : 'cursor:pointer;accent-color:#1976d2;';
            const txt = document.createElement('span');
            txt.textContent = labelOf(opt);
            txt.style.cssText = stacked ? 'font-size:13px;font-weight:700;color:#111;line-height:1.2;' : 'font-size:12px;color:#111;line-height:1.3;';

            cb.onchange = () => {
                if (exclusive) {
                    if (cb.checked) {
                        widget.querySelectorAll('input[type="checkbox"]').forEach(other => {
                            if (other !== cb) other.checked = false;
                        });
                        S[param.id] = optValue;
                    } else if (String(S[param.id] || '') === optValue) {
                        S[param.id] = '';
                    }
                    param.value = S[param.id];
                } else {
                    const next = new Set(Array.isArray(S[param.id]) ? S[param.id].map(v => String(v)) : []);
                    if (cb.checked) next.add(optValue); else next.delete(optValue);
                    S[param.id] = Array.from(next);
                    param.value = S[param.id];
                }
                rStateChanged();
            };

            if (stacked) {
                row.appendChild(txt);
                row.appendChild(cb);
            } else {
                row.appendChild(cb);
                row.appendChild(txt);
            }
            widget.appendChild(row);
        });

        if (exclusive && !widget.querySelector('input[type="checkbox"]:checked') && visibleOptions.length > 0) {
            const firstValue = valueOf(visibleOptions[0]);
            S[param.id] = firstValue;
            param.value = firstValue;
            const firstCb = widget.querySelector('input[type="checkbox"]');
            if (firstCb) firstCb.checked = true;
        }
    }

    function syncRCheckboxGroupWidgets() {
        (p.parameters || []).forEach(pm => {
            if (!pm || pm.type !== 'checkbox_group') return;
            const widget = paramsForm.querySelector(`div[data-id="${pm.id}"]`);
            if (!widget) return;
            renderRCheckboxGroupWidget(widget, pm);
        });
    }

    // Helper: refresh all dynamic visibility from state
    const rStateChanged = () => {
        refreshDynamicUI(paramsForm, p.parameters, S);
        syncRCheckboxGroupWidgets();
    };

    // Declarative layout engine for R params (one-time底层能力，后续插件仅改config即可):
    // plugin-level: p.layout.default_columns / p.layout.default_gap
    // row-level:    p.layout.row_groups[group] = { columns, gap }
    // param-level:  param.layout = { col_span, flex, basis, grow, shrink, min_width, max_width, align_self }
    const rLayoutCfg = (p && p.layout && typeof p.layout === 'object') ? p.layout : {};
    const rLayoutRows = (rLayoutCfg.row_groups && typeof rLayoutCfg.row_groups === 'object') ? rLayoutCfg.row_groups : {};

    const toCssSize = (v, fallback = '') => {
        if (v === undefined || v === null || v === '') return fallback;
        if (typeof v === 'number') return `${v}px`;
        const s = String(v).trim();
        if (!s) return fallback;
        if (/^\d+(\.\d+)?$/.test(s)) return `${s}px`;
        return s;
    };

    const getRowLayout = (groupKey) => {
        const g = (groupKey && rLayoutRows[groupKey] && typeof rLayoutRows[groupKey] === 'object') ? rLayoutRows[groupKey] : {};
        const colsRaw = Number(g.columns);
        const gapRaw = Number(g.gap);
        const defCols = Number(rLayoutCfg.default_columns);
        const defGap = Number(rLayoutCfg.default_gap);
        const columns = Math.max(1, Math.min(6, Number.isFinite(colsRaw) && colsRaw > 0 ? colsRaw : (Number.isFinite(defCols) && defCols > 0 ? defCols : 3)));
        const gap = Math.max(0, Number.isFinite(gapRaw) ? gapRaw : (Number.isFinite(defGap) ? defGap : 12));
        return { columns, gap };
    };

    const getParamFlex = (param, rowLayout) => {
        const L = (param && param.layout && typeof param.layout === 'object') ? param.layout : {};
        if (L.flex) return String(L.flex);

        let basis = '';
        if (L.basis !== undefined && L.basis !== null && L.basis !== '') {
            basis = toCssSize(L.basis, '');
        } else {
            const spanRaw = Number(L.col_span);
            const span = Math.max(1, Math.min(rowLayout.columns, Number.isFinite(spanRaw) && spanRaw > 0 ? Math.round(spanRaw) : 1));
            if (span >= rowLayout.columns) {
                basis = '100%';
            } else {
                basis = `calc((100% - ${(rowLayout.columns - 1) * rowLayout.gap}px) * ${span} / ${rowLayout.columns})`;
            }
        }

        const grow = Number.isFinite(Number(L.grow)) ? Number(L.grow) : 0;
        const shrink = Number.isFinite(Number(L.shrink)) ? Number(L.shrink) : 0;
        return `${grow} ${shrink} ${basis || 'auto'}`;
    };

    function renderParams() {
        paramsForm.innerHTML = '';
        let currentRow = null;
        let currentGroup = null;
        let currentCardRowKey = null;
        let currentCardRowEl = null;
        let currentCardEl = null;

        p.parameters.forEach(param => {
            const row = document.createElement('div');
            row.className = 'r-param-row';
            row.dataset.dynParamId = param.id || '';

            // ---- type: group_header ----
            if (param.type === 'group_header') {
                currentGroup = null; currentRow = null; // reset row_group on new section

                // Card-mode: group_header with row_group → bordered card in a flex row
                if (param.row_group) {
                    if (currentCardRowKey !== param.row_group) {
                        currentCardRowEl = document.createElement('div');
                        currentCardRowEl.style.cssText = 'display:flex; flex-wrap:wrap; gap:10px; margin-bottom:12px;';
                        currentCardRowEl.dataset.dynParamId = '__cardrow_' + param.row_group;
                        paramsForm.appendChild(currentCardRowEl);
                        currentCardRowKey = param.row_group;
                    }
                    const card = document.createElement('div');
                    card.dataset.dynParamId = '__card_' + param.id;
                    card.style.cssText = 'box-sizing:border-box; flex:1; min-width:200px; border:1px solid #555; border-radius:6px; padding:8px 10px 10px; background:rgba(30,30,50,0.25);';
                    currentCardEl = card;

                    const collapsed = !S[param.id];
                    const header = document.createElement('div');
                    header.className = 'dyn-group-header';
                    header.style.cssText = 'display:flex; align-items:center; gap:6px; cursor:pointer; padding:2px 0 4px; margin-bottom:6px; user-select:none; border-bottom:1px solid #444;';
                    const arrow = document.createElement('i');
                    arrow.className = collapsed ? 'fas fa-chevron-right' : 'fas fa-chevron-down';
                    arrow.style.cssText = 'transition:transform 0.2s; font-size:11px; color:#aaa;';
                    const titleSpan = document.createElement('span');
                    titleSpan.style.cssText = 'font-weight:bold; font-size:13px; color:#90caf9;';
                    titleSpan.innerText = getPluginText(param.label);
                    header.appendChild(arrow); header.appendChild(titleSpan);
                    header.onclick = () => {
                        S[param.id] = !S[param.id];
                        arrow.className = S[param.id] ? 'fas fa-chevron-down' : 'fas fa-chevron-right';
                        rStateChanged();
                    };
                    row.appendChild(header);
                    card.appendChild(row);
                    currentCardRowEl.appendChild(card);
                    return;
                }

                // Normal group_header (no card)
                currentCardEl = null;
                currentCardRowKey = null;
                const collapsed = !S[param.id];
                const header = document.createElement('div');
                header.className = 'dyn-group-header';
                header.style.cssText = 'display:flex; align-items:center; gap:8px; cursor:pointer; padding:8px 0 4px; border-bottom:1px solid #444; margin-bottom:8px; user-select:none;';
                const arrow = document.createElement('i');
                arrow.className = collapsed ? 'fas fa-chevron-right' : 'fas fa-chevron-down';
                arrow.style.cssText = 'transition:transform 0.2s; font-size:12px; color:#aaa;';
                const titleSpan = document.createElement('span');
                titleSpan.style.cssText = 'font-weight:bold; font-size:14px; color:#bbb;';
                titleSpan.innerText = getPluginText(param.label);
                header.appendChild(arrow); header.appendChild(titleSpan);
                if (param.description) {
                    const d = document.createElement('span'); d.style.cssText = 'color:#777; font-size:12px; margin-left:6px;';
                    d.innerText = getPluginText(param.description); header.appendChild(d);
                }
                row.appendChild(header);
                header.onclick = () => {
                    S[param.id] = !S[param.id];
                    arrow.className = S[param.id] ? 'fas fa-chevron-down' : 'fas fa-chevron-right';
                    rStateChanged();
                };
                paramsForm.appendChild(row);
                return;
            }

            // ---- type: button ----
            if (param.type === 'button') {
                currentGroup = null; currentRow = null;
                const btn = document.createElement('button');
                btn.className = 'dyn-action-btn';
                btn.style.cssText = 'padding:8px 18px; border:1px solid #1976d2; background:#1a2332; color:#90caf9; border-radius:4px; cursor:pointer; font-size:13px; font-weight:bold;';
                btn.innerHTML = `<i class="${param.icon || 'fas fa-plus-circle'}" style="margin-right:6px;"></i>${getPluginText(param.label)}`;
                if (S[param.id]) { btn.style.background = '#263850'; }
                btn.onclick = () => {
                    if (param.action === 'toggle') {
                        S[param.id] = !S[param.id];
                        btn.style.background = S[param.id] ? '#263850' : '#1a2332';
                    }
                    rStateChanged();
                };
                row.appendChild(btn);
                paramsForm.appendChild(row);
                return;
            }

            const lbl = document.createElement('label');
            lbl.className = 'r-param-label';
            lbl.dataset.id = param.id;
            lbl.innerHTML = getPluginText(param.label);
            row.appendChild(lbl);

            const isMultiFile = !!(param.multiple || param.allow_multiple);

            if (param.type === 'file' && isMultiFile) {
                // ====== MULTI-FILE INPUT ZONE ======
                if (!param._files) param._files = [];
                const mfWrap = document.createElement('div');
                mfWrap.className = 'r-multifile-wrap file-list-container';
                const chipList = document.createElement('div');
                chipList.className = 'r-upload-chip-list';
                mfWrap.appendChild(chipList);
                const addZone = document.createElement('div');
                addZone.className = 'r-multifile-add-zone';
                addZone.dataset.id = param.id || '';
                addZone.textContent = (currentLang==='zh'?'拖入文件或点击添加（可多选）':'Drop or click to add files (multi)');
                const accepted = param.extensions || param.accept || param.file_types || param.format;
                const acceptExts = (Array.isArray(accepted) ? accepted : String(accepted || '.csv,.txt,.tsv').split(','))
                    .map(s => String(s).trim().replace(/^\./, '')).filter(Boolean);
                const openMultiPicker = async () => {
                    const picked = await window.__pgPickFiles({
                        multiple: true,
                        title: currentLang === 'zh' ? '选择文件' : 'Select Files',
                        filters: acceptExts.length ? [{ name: 'Data Files', extensions: acceptExts }] : undefined
                    });
                    if (picked.length) addFiles(picked);
                };
                addZone.onclick = (e) => {
                    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
                    openMultiPicker();
                };
                mfWrap.onclick = (e) => {
                    if (e && e.target && typeof e.target.closest === 'function' && e.target.closest('.r-multifile-chip')) return;
                    openMultiPicker();
                };
                const isInternalReorderDrag = (e) => {
                    const types = e && e.dataTransfer && e.dataTransfer.types;
                    return Array.from(types || []).includes('text/x-primigenius-file-index');
                };
                const handleDragOver = (e) => {
                    if (isInternalReorderDrag(e)) return;
                    if (e && typeof e.preventDefault === 'function') e.preventDefault();
                    mfWrap.classList.add('drag-over');
                };
                const handleDragLeave = (e) => {
                    if (e && e.currentTarget === mfWrap && e.relatedTarget && mfWrap.contains(e.relatedTarget)) return;
                    mfWrap.classList.remove('drag-over');
                };
                addZone.ondragover = handleDragOver;
                addZone.ondragleave = () => mfWrap.classList.remove('drag-over');
                mfWrap.ondragover = handleDragOver;
                mfWrap.ondragleave = handleDragLeave;
                const renderChips = () => {
                    chipList.innerHTML = '';
                    mfWrap.classList.toggle('has-file', param._files.length > 0);
                    param._files.forEach((f, idx) => {
                        const chip = document.createElement('div');
                        chip.className = 'r-multifile-chip file-chip';

                        if (param._files.length > 1) {
                            chip.draggable = true;
                            chip.classList.add('file-chip-draggable');
                            chip.title = currentLang === 'zh' ? '拖动可调整文件顺序' : 'Drag to reorder files';
                            chip.addEventListener('dragstart', ev => {
                                ev.stopPropagation();
                                chip.classList.add('file-chip-dragging');
                                ev.dataTransfer.effectAllowed = 'move';
                                ev.dataTransfer.setData('text/x-primigenius-file-index', String(idx));
                            });
                            chip.addEventListener('dragend', ev => {
                                ev.stopPropagation();
                                chip.classList.remove('file-chip-dragging');
                                chipList.querySelectorAll('.file-chip-drag-over').forEach(el => el.classList.remove('file-chip-drag-over'));
                            });
                            chip.addEventListener('dragover', ev => {
                                if (!Array.from(ev.dataTransfer.types || []).includes('text/x-primigenius-file-index')) return;
                                ev.preventDefault();
                                ev.stopPropagation();
                                ev.dataTransfer.dropEffect = 'move';
                                chip.classList.add('file-chip-drag-over');
                            });
                            chip.addEventListener('dragleave', ev => {
                                ev.stopPropagation();
                                chip.classList.remove('file-chip-drag-over');
                            });
                            chip.addEventListener('drop', ev => {
                                if (!Array.from(ev.dataTransfer.types || []).includes('text/x-primigenius-file-index')) return;
                                ev.preventDefault();
                                ev.stopPropagation();
                                chip.classList.remove('file-chip-drag-over');
                                const from = Number(ev.dataTransfer.getData('text/x-primigenius-file-index'));
                                const to = idx;
                                if (!Number.isInteger(from) || from < 0 || from >= param._files.length || from === to) return;
                                const moved = param._files.splice(from, 1)[0];
                                param._files.splice(to, 0, moved);
                                S[param.id] = param._files.map(fl=>fl.path).join(',');
                                renderChips();
                                rStateChanged();
                            });
                        }
                        const nameSpan = document.createElement('span');
                        nameSpan.className = 'filename';
                        nameSpan.textContent = f.name;
                        nameSpan.title = f.name;
                        const delBtn = document.createElement('span');
                        delBtn.className = 'r-multifile-remove del-btn';
                        delBtn.innerHTML = '×';
                        delBtn.title = currentLang==='zh'?'移除':'Remove';
                        delBtn.style.cssText = 'color:#e53935;font-size:15px;font-weight:bold;cursor:pointer;padding:0 2px;line-height:1;border-radius:50%;transition:background 0.15s;flex-shrink:0;margin-left:2px;';
                        delBtn.onmouseenter=()=>{delBtn.style.background='transparent';};
                        delBtn.onmouseleave=()=>{delBtn.style.background='transparent';};
                        delBtn.onclick=(ev)=>{
                            ev.stopPropagation();
                            param._files.splice(idx, 1);
                            S[param.id] = param._files.map(fl=>fl.path).join(',');
                            renderChips();
                            rStateChanged();
                        };
                        chip.appendChild(nameSpan);
                        chip.appendChild(createFilePreviewEye(f.path));
                        chip.appendChild(delBtn);
                        chipList.appendChild(chip);
                    });
                };
                const addFiles = (fileList) => {
                    for (let i = 0; i < fileList.length; i++) {
                        const f = fileList[i];
                        if (!param._files.some(ef => ef.name === f.name && ef.path === f.path)) {
                            param._files.push(f);
                        }
                    }
                    S[param.id] = param._files.map(fl=>fl.path).join(',');
                    renderChips();
                    rStateChanged();
                };
                const handleDrop = (e) => {
                    if (isInternalReorderDrag(e)) return;
                    if (e && typeof e.preventDefault === 'function') e.preventDefault();
                    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
                    mfWrap.classList.remove('drag-over');
                    if (e && e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
                };
                addZone.ondrop = handleDrop;
                mfWrap.ondrop = handleDrop;
                renderChips();
                mfWrap.appendChild(addZone);
                row.appendChild(mfWrap);
            } else if (param.type === 'file') {
                const zone = document.createElement('div');
                zone.className = 'r-file-drop file-list-container';
                zone.dataset.id = param.id;
                zone.textContent = (currentLang==='zh'?'拖入文件或点击选择':'Drop file or click to choose');
                const acceptedSingle = param.extensions || param.accept || param.file_types || param.format;
                const acceptSingleExts = (Array.isArray(acceptedSingle) ? acceptedSingle : String(acceptedSingle || '.csv,.txt,.tsv').split(','))
                    .map(s => String(s).trim().replace(/^\./, '')).filter(Boolean);
                zone.ondragover=e=>{e.preventDefault();zone.classList.add('drag-over');};
                zone.ondragleave=()=>zone.classList.remove('drag-over');
                const setFileInZone = (f) => {
                    param._file=f; param._filePath=f.path; S[param.id]=f.path;
                    zone.innerHTML='';
                    zone.classList.add('has-file');
                    const chip = document.createElement('div');
                    chip.className = 'file-chip';
                    const fileLabel = document.createElement('span');
                    fileLabel.className = 'filename';
                    fileLabel.textContent = f.name;
                    const delBtn = document.createElement('span');
                    delBtn.className = 'r-file-del-btn del-btn';
                    delBtn.innerHTML = '×';
                    delBtn.title = currentLang==='zh'?'移除文件':'Remove file';
                    delBtn.style.cssText='color:#e53935;font-size:16px;font-weight:bold;cursor:pointer;flex-shrink:0;padding:0 4px;line-height:1;border-radius:50%;transition:background 0.15s;';
                    delBtn.onmouseenter=()=>{delBtn.style.background='transparent';};
                    delBtn.onmouseleave=()=>{delBtn.style.background='transparent';};
                    delBtn.onclick=(ev)=>{
                        ev.stopPropagation();
                        param._file=null; param._filePath=null; S[param.id]='';
                        zone.textContent=(currentLang==='zh'?'拖入文件或点击选择':'Drop file or click to choose');
                        zone.classList.remove('has-file');
                        rStateChanged();
                    };
                    chip.appendChild(fileLabel);
                    chip.appendChild(createFilePreviewEye(f.path));
                    chip.appendChild(delBtn);
                    zone.appendChild(chip);
                    rStateChanged();
                };
                zone.onclick = async () => {
                    const picked = await window.__pgPickFiles({
                        multiple: false,
                        title: currentLang === 'zh' ? '选择文件' : 'Select File',
                        filters: acceptSingleExts.length ? [{ name: 'Data Files', extensions: acceptSingleExts }] : undefined
                    });
                    if (picked[0]) setFileInZone(picked[0]);
                };
                zone.ondrop=e=>{
                    e.preventDefault();zone.classList.remove('drag-over');
                    const f=e.dataTransfer.files[0];
                    if(f) setFileInZone(f);
                };
                row.appendChild(zone);
            } else if (param.type==='color') {
                const isVennSetColor = p.id === 'r_venn_advanced' && /^set\d+_color$/.test(param.id || '');
                const wrap=document.createElement('div');wrap.style.cssText='display:flex;gap:8px;align-items:center;';
                const ci=document.createElement('input');
                ci.type='color';
                ci.dataset.id = param.id || '';
                ci.value=S[param.id]||'#000000';
                if (isVennSetColor) {
                    ci.style.cssText='width:100%;height:36px;border:1px solid #ddd;border-radius:4px;padding:2px;cursor:pointer;';
                    ci.oninput=()=>{ S[param.id]=ci.value; param.value=ci.value; rStateChanged(); };
                    wrap.appendChild(ci);
                } else {
                    ci.style.cssText='width:40px;height:34px;border:1px solid #ddd;border-radius:4px;padding:2px;cursor:pointer;';
                    const ti=document.createElement('input');
                    ti.type='text';
                    ti.value=S[param.id]||'';
                    ti.style.cssText='flex:1;padding:6px;border:1px solid #ddd;border-radius:4px;';
                    ci.oninput=()=>{ti.value=ci.value; S[param.id]=ci.value; param.value=ci.value; rStateChanged();};
                    ti.oninput=()=>{try{ci.value=ti.value;}catch(e){} S[param.id]=ti.value; param.value=ti.value; rStateChanged();};
                    wrap.appendChild(ci);
                    wrap.appendChild(ti);
                }
                row.appendChild(wrap);
            } else if (param.type === 'searchable_select') {
                const searchable = createSearchableSelectWidget(param, S[param.id], value => {
                    S[param.id] = value;
                    param.value = value;
                    rStateChanged();
                });
                row.appendChild(searchable);
            } else if (param.type==='select') {
                const sel=document.createElement('select');sel.style.padding='8px';sel.style.width='100%';
                sel.dataset.id = param.id || '';
                (param.options||[]).forEach(o=>{const op=document.createElement('option');op.value=typeof o==='object'?o.value:o;op.textContent=typeof o==='object'?getPluginText(o.label):o;sel.appendChild(op);});
                if(S[param.id])sel.value=S[param.id];
                sel.onchange=()=>{ S[param.id]=sel.value; param.value=sel.value; rStateChanged();};
                row.appendChild(sel);
            } else if (param.type==='checkbox_group') {
                const groupWrap = document.createElement('div');
                groupWrap.dataset.id = param.id || '';
                renderRCheckboxGroupWidget(groupWrap, param);
                row.appendChild(groupWrap);
            } else if (param.type==='tag_select') {
                const tagSelectWrap = document.createElement('div');
                tagSelectWrap.dataset.id = param.id || '';
                renderSharedTagSelectWidget(tagSelectWrap, param, S[param.id], values => {
                    S[param.id] = values;
                    param.value = values;
                    rStateChanged();
                }, S);
                row.appendChild(tagSelectWrap);
            } else if (param.type==='checkbox') {
                const wrap=document.createElement('div');wrap.style.cssText='display:flex;align-items:center;gap:10px;padding:4px 0;';
                const cb=document.createElement('input');cb.type='checkbox';cb.checked=!!S[param.id];
                cb.className='r-checkbox-input';cb.dataset.id=param.id||'';
                cb.style.cssText='width:18px;height:18px;cursor:pointer;accent-color:#1976d2;';
                const cbLbl=document.createElement('span');cbLbl.className='r-checkbox-state';cbLbl.dataset.id=param.id||'';cbLbl.style.cssText='color:#ccc;font-size:13px;user-select:none;cursor:pointer;';
                cbLbl.textContent=cb.checked?(currentLang==='zh'?'是':'Yes'):(currentLang==='zh'?'否':'No');
                cb.onchange=()=>{ S[param.id]=cb.checked; param.value=cb.checked?'TRUE':'FALSE'; cbLbl.textContent=cb.checked?(currentLang==='zh'?'是':'Yes'):(currentLang==='zh'?'否':'No'); rStateChanged();};
                cbLbl.onclick=()=>{cb.checked=!cb.checked;cb.onchange();};
                wrap.appendChild(cb);wrap.appendChild(cbLbl);row.appendChild(wrap);
            } else if (param.type==='text_paste') {
                const pasteWrap = document.createElement('div');
                pasteWrap.className = 'r-paste-container';
                const toolbar = document.createElement('div');
                toolbar.className = 'r-paste-toolbar';

                const hint = document.createElement('span');
                hint.className = 'r-paste-hint';
                hint.innerHTML = '<i class="fas fa-paste" style="margin-right:4px"></i>' +
                    (currentLang === 'zh'
                        ? '支持从 Excel / 文本编辑器直接粘贴（Tab 或逗号分隔）'
                        : 'Paste directly from Excel or text editor (tab/comma separated)');

                const clearBtn = document.createElement('button');
                clearBtn.type = 'button';
                clearBtn.className = 'r-ss-btn';
                clearBtn.innerHTML = '<i class="fas fa-eraser"></i> ' + (currentLang === 'zh' ? '清空' : 'Clear');

                const ta = document.createElement('textarea');
                ta.className = 'r-paste-textarea';
                ta.value = S[param.id] !== undefined ? S[param.id] : '';
                ta.rows = param.rows || 12;
                ta.placeholder = param.placeholder || (currentLang === 'zh'
                    ? '请粘贴表格数据，首行为列名。支持 TSV/CSV，每行一条记录。'
                    : 'Paste table text here. First row should be headers. TSV/CSV supported.');
                ta.oninput = () => { S[param.id] = ta.value; param.value = ta.value; rStateChanged(); };

                clearBtn.onclick = () => {
                    ta.value = '';
                    S[param.id] = '';
                    param.value = '';
                    rStateChanged();
                    ta.focus();
                };

                toolbar.appendChild(hint);
                toolbar.appendChild(clearBtn);
                pasteWrap.appendChild(toolbar);
                pasteWrap.appendChild(ta);
                row.appendChild(pasteWrap);
            } else if (param.type==='textarea') {
                const ta=document.createElement('textarea');
                ta.value=S[param.id]!==undefined?S[param.id]:'';
                ta.rows=param.rows||3;
                ta.style.cssText='width:100%;padding:8px;border:1px solid #ddd;border-radius:4px;box-sizing:border-box;font-size:13px;font-family:Consolas,monospace;resize:vertical;';
                ta.oninput=()=>{ S[param.id]=ta.value; param.value=ta.value; rStateChanged();};
                if(param.placeholder)ta.placeholder=param.placeholder;
                row.appendChild(ta);
            } else if (param.type==='spreadsheet') {
                // Excel-style editable table input
                const ssContainer = document.createElement('div');
                ssContainer.className = 'r-spreadsheet-container';

                // Default data: header row + a few data rows
                const defaultCols = param.default_cols || 3;
                const defaultRows = param.default_rows || 6;
                const defaultHeaders = param.default_headers || [];
                if (!param._tableData) {
                    param._tableData = [];
                    const hdr = [];
                    for (let c = 0; c < defaultCols; c++) hdr.push(defaultHeaders[c] || '');
                    param._tableData.push(hdr);
                    for (let r = 0; r < defaultRows; r++) {
                        const dr = []; for (let c = 0; c < defaultCols; c++) dr.push(''); param._tableData.push(dr);
                    }
                }
                let tData = param._tableData;
                let activeCell = null;
                let selectionAnchor = null;
                let selectionFocus = null;
                let isSelecting = false;
                let editingCell = null;
                let editingOriginal = '';

                const cellAt = (r, c) => ssTable.querySelector(`td[data-r="${r}"][data-c="${c}"]`);

                const clearCellSelection = () => {
                    ssTable.querySelectorAll('.r-ss-selected').forEach(el => el.classList.remove('r-ss-selected'));
                };

                const selectRange = (startCell, endCell) => {
                    if (!startCell || !endCell) return;
                    const r1 = Math.min(parseInt(startCell.dataset.r, 10), parseInt(endCell.dataset.r, 10));
                    const r2 = Math.max(parseInt(startCell.dataset.r, 10), parseInt(endCell.dataset.r, 10));
                    const c1 = Math.min(parseInt(startCell.dataset.c, 10), parseInt(endCell.dataset.c, 10));
                    const c2 = Math.max(parseInt(startCell.dataset.c, 10), parseInt(endCell.dataset.c, 10));
                    clearCellSelection();
                    for (let r = r1; r <= r2; r++) {
                        for (let c = c1; c <= c2; c++) {
                            const cell = cellAt(r, c);
                            if (cell) cell.classList.add('r-ss-selected');
                        }
                    }
                    selectionAnchor = startCell;
                    selectionFocus = endCell;
                    activeCell = endCell;
                };

                const selectedRangeToTsv = () => {
                    if (!selectionAnchor || !selectionFocus) return '';
                    const r1 = Math.min(parseInt(selectionAnchor.dataset.r, 10), parseInt(selectionFocus.dataset.r, 10));
                    const r2 = Math.max(parseInt(selectionAnchor.dataset.r, 10), parseInt(selectionFocus.dataset.r, 10));
                    const c1 = Math.min(parseInt(selectionAnchor.dataset.c, 10), parseInt(selectionFocus.dataset.c, 10));
                    const c2 = Math.max(parseInt(selectionAnchor.dataset.c, 10), parseInt(selectionFocus.dataset.c, 10));
                    const rows = [];
                    for (let r = r1; r <= r2; r++) {
                        const cols = [];
                        for (let c = c1; c <= c2; c++) {
                            cols.push((tData[r] && tData[r][c] !== undefined) ? String(tData[r][c] || '') : '');
                        }
                        rows.push(cols.join('\t'));
                    }
                    return rows.join('\n');
                };

                const commitEditCell = (save = true) => {
                    if (!editingCell) return;
                    const cell = editingCell;
                    const r = parseInt(cell.dataset.r, 10);
                    const c = parseInt(cell.dataset.c, 10);
                    if (!save) {
                        cell.textContent = editingOriginal;
                    } else {
                        tData[r][c] = cell.textContent;
                        syncSS();
                    }
                    cell.contentEditable = 'false';
                    cell.classList.remove('r-ss-editing');
                    editingCell = null;
                    editingOriginal = '';
                    rStateChanged();
                };

                const beginEditCell = (cell) => {
                    if (!cell) return;
                    if (editingCell && editingCell !== cell) commitEditCell(true);
                    editingCell = cell;
                    editingOriginal = cell.textContent;
                    cell.contentEditable = 'true';
                    cell.classList.add('r-ss-editing');
                    cell.focus();
                    const range = document.createRange();
                    range.selectNodeContents(cell);
                    const sel = window.getSelection();
                    sel.removeAllRanges();
                    sel.addRange(range);
                };

                // Toolbar
                const toolbar = document.createElement('div');
                toolbar.className = 'r-spreadsheet-toolbar';
                const mkBtn = (icon, title, fn) => {
                    const b = document.createElement('button'); b.className='r-ss-btn'; b.title=title;
                    b.innerHTML=icon; b.onclick=(e)=>{e.preventDefault();fn();}; return b;
                };
                toolbar.appendChild(mkBtn('<i class="fas fa-plus"></i> '+(currentLang==='zh'?'行':'Row'), currentLang==='zh'?'添加行':'Add Row', ()=>{ const nr=[]; for(let c=0;c<tData[0].length;c++) nr.push(''); tData.push(nr); renderSS(); syncSS(); }));
                toolbar.appendChild(mkBtn('<i class="fas fa-columns"></i> '+(currentLang==='zh'?'列':'Col'), currentLang==='zh'?'添加列':'Add Column', ()=>{ tData.forEach(r=>r.push('')); renderSS(); syncSS(); }));
                toolbar.appendChild(mkBtn('<i class="fas fa-minus"></i> '+(currentLang==='zh'?'行':'Row'), currentLang==='zh'?'删除末行':'Remove Last Row', ()=>{ if(tData.length>2){tData.pop(); renderSS(); syncSS();} }));
                toolbar.appendChild(mkBtn('<i class="fas fa-minus"></i> '+(currentLang==='zh'?'列':'Col'), currentLang==='zh'?'删除末列':'Remove Last Column', ()=>{ if(tData[0].length>1){tData.forEach(r=>r.pop()); renderSS(); syncSS();} }));
                const hint = document.createElement('span'); hint.className='r-ss-hint';
                hint.innerHTML='<i class="fas fa-paste" style="margin-right:4px"></i>'+(currentLang==='zh'?'支持Excel粘贴、拖拽多选、Ctrl+C/V':'Paste from Excel, drag-select, Ctrl+C/V');
                toolbar.appendChild(hint);
                ssContainer.appendChild(toolbar);

                // Table wrapper
                const tableWrap = document.createElement('div');
                tableWrap.className = 'r-spreadsheet-wrap';
                const ssTable = document.createElement('table');
                ssTable.className = 'r-spreadsheet-table';
                ssTable.tabIndex = 0;

                const getColLetter = (i) => { let s=''; do { s = String.fromCharCode(65 + i%26) + s; i = Math.floor(i/26)-1; } while(i>=0); return s; };

                const renderSS = () => {
                    ssTable.innerHTML = '';
                    activeCell = null;
                    selectionAnchor = null;
                    selectionFocus = null;
                    editingCell = null;
                    editingOriginal = '';

                    // Header row
                    const thead = document.createElement('thead');
                    const hRow = document.createElement('tr');
                    const corner = document.createElement('th'); corner.className='r-ss-corner'; corner.textContent='#'; hRow.appendChild(corner);
                    for (let c=0; c<tData[0].length; c++) {
                        const th = document.createElement('th');
                        th.contentEditable = 'true'; th.spellcheck = false;
                        th.textContent = tData[0][c] || getColLetter(c);
                        th.addEventListener('input', ()=>{ tData[0][c]=th.textContent; syncSS(); });
                        th.addEventListener('focus', ()=>{ if(th.textContent===getColLetter(c)){th.textContent='';} });
                        hRow.appendChild(th);
                    }
                    thead.appendChild(hRow);
                    ssTable.appendChild(thead);

                    const tbody = document.createElement('tbody');
                    for (let r=1; r<tData.length; r++) {
                        const tr = document.createElement('tr');
                        const rid = document.createElement('th');
                        rid.className='r-ss-rowid';
                        rid.textContent=String(r);
                        tr.appendChild(rid);

                        for (let c=0; c<tData[0].length; c++) {
                            const td = document.createElement('td');
                            td.className = 'r-ss-cell';
                            td.contentEditable = 'false';
                            td.spellcheck = false;
                            td.tabIndex = 0;
                            td.dataset.r = String(r);
                            td.dataset.c = String(c);
                            td.textContent = tData[r][c] || '';
                            td.addEventListener('mousedown', (ev) => {
                                if (ev.button !== 0) return;
                                ev.preventDefault();
                                if (editingCell && editingCell !== td) commitEditCell(true);
                                if (ev.shiftKey && selectionAnchor) {
                                    selectRange(selectionAnchor, td);
                                } else {
                                    selectRange(td, td);
                                }
                                isSelecting = true;
                                ssTable.focus();
                            });
                            td.addEventListener('mouseover', () => {
                                if (isSelecting && selectionAnchor) selectRange(selectionAnchor, td);
                            });
                            td.addEventListener('dblclick', (ev) => {
                                ev.preventDefault();
                                beginEditCell(td);
                            });
                            td.addEventListener('blur', () => {
                                if (editingCell === td) commitEditCell(true);
                            });
                            tr.appendChild(td);
                        }
                        tbody.appendChild(tr);
                    }
                    ssTable.appendChild(tbody);
                };

                ssTable.addEventListener('keydown', (e) => {
                    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
                        e.preventDefault();
                        const first = cellAt(1, 0);
                        const last = cellAt(tData.length - 1, tData[0].length - 1);
                        if (first && last) selectRange(first, last);
                        return;
                    }
                    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
                        if (selectionAnchor && selectionFocus) {
                            e.preventDefault();
                            const text = selectedRangeToTsv();
                            if (text) {
                                navigator.clipboard.writeText(text).catch(() => {});
                            }
                        }
                        return;
                    }
                    if (e.key === 'F2' && activeCell) {
                        e.preventDefault();
                        beginEditCell(activeCell);
                    }
                });

                window.addEventListener('mouseup', () => { isSelecting = false; });

                const syncSS = () => {
                    // Convert table data to CSV
                    const csvRows = tData.map((r,ri)=>{
                        return r.map((cell,ci)=>{
                            let v = (cell||'').trim();
                            if(ri===0 && !v) v = getColLetter(ci); // use letter for empty headers
                            if(v.includes(',') || v.includes('"') || v.includes('\n')) return '"'+v.replace(/"/g,'""')+'"';
                            return v;
                        }).join(',');
                    });
                    const csv = csvRows.join('\n');
                    S[param.id] = csv; param.value = csv;
                };

                // Handle paste from Excel (TSV)
                ssTable.addEventListener('paste', (e) => {
                    const text = (e.clipboardData||window.clipboardData).getData('text');
                    if (!text || (!text.includes('\t') && !text.includes('\n'))) return; // let normal paste work
                    e.preventDefault();
                    if (editingCell) commitEditCell(true);
                    const lines = text.split(/\r?\n/).filter(l=>l.trim());
                    if (lines.length<1) return;
                    const parsed = lines.map(l => l.split('\t'));
                    const maxCols = Math.max(...parsed.map(r=>r.length));
                    const startRow = activeCell ? parseInt(activeCell.dataset.r, 10) : 1;
                    const startCol = activeCell ? parseInt(activeCell.dataset.c, 10) : 0;
                    if (activeCell) {
                        while (tData[0].length < startCol + maxCols) tData.forEach(r => r.push(''));
                        while (tData.length < startRow + parsed.length) tData.push(new Array(tData[0].length).fill(''));
                        parsed.forEach((r, rr) => {
                            while (r.length < maxCols) r.push('');
                            r.forEach((cell, cc) => {
                                const rowIdx = startRow + rr;
                                const colIdx = startCol + cc;
                                if (!tData[rowIdx]) tData[rowIdx] = new Array(tData[0].length).fill('');
                                tData[rowIdx][colIdx] = cell.trim();
                            });
                        });
                    } else {
                        // Replace entire dataset when no cell is selected.
                        tData.length = 0;
                        parsed.forEach(r=>{ while(r.length<maxCols) r.push(''); tData.push(r.map(c=>c.trim())); });
                        if(tData.length<2) tData.push(new Array(maxCols).fill(''));
                    }
                    renderSS(); syncSS();
                });

                renderSS(); syncSS();
                tableWrap.appendChild(ssTable);
                ssContainer.appendChild(tableWrap);
                row.appendChild(ssContainer);
            } else {
                const inp=document.createElement('input');inp.type=param.type==='number'?'number':'text';
                inp.value=S[param.id]!==undefined?S[param.id]:'';
                inp.style.cssText='width:100%;padding:8px;border:1px solid #ddd;border-radius:4px;box-sizing:border-box;';
                inp.oninput=()=>{ S[param.id]=inp.value; param.value=inp.value; rStateChanged();};
                if(param.placeholder)inp.placeholder=param.placeholder;
                if(param.min!==undefined)inp.min=param.min;
                if(param.max!==undefined)inp.max=param.max;
                if(param.step!==undefined)inp.step=param.step;
                row.appendChild(inp);
            }

            if(param.description){
                const desc=document.createElement('div');desc.className='r-param-desc';desc.dataset.id = param.id;desc.textContent=getPluginText(param.description);row.appendChild(desc);
            }

            // Row-group layout: multiple params in one row (like Linux plugin panel)
            if (param.row_group) {
                const appendTarget = currentCardEl || paramsForm;
                const rowLayout = getRowLayout(param.row_group);
                if (currentGroup !== param.row_group) {
                    currentRow = document.createElement('div');
                    currentRow.style.cssText = `display:flex; flex-wrap:wrap; gap:${rowLayout.gap}px; margin-bottom:14px;`;
                    currentRow.dataset.dynParamId = '__rowgroup_' + param.row_group;
                    appendTarget.appendChild(currentRow);
                    currentGroup = param.row_group;
                }
                const L = (param.layout && typeof param.layout === 'object') ? param.layout : {};
                row.style.flex = getParamFlex(param, rowLayout);
                row.dataset.baseFlex = row.style.flex;
                row.style.marginBottom = '0';
                row.style.minWidth = toCssSize(L.min_width, param.type === 'textarea' ? '200px' : '120px');
                row.dataset.baseMinWidth = row.style.minWidth;
                row.style.maxWidth = toCssSize(L.max_width, '100%');
                if (L.align_self) row.style.alignSelf = String(L.align_self);
                currentRow.appendChild(row);
            } else if (currentCardEl) {
                // Inside a card group - append to card
                currentGroup = null;
                currentRow = null;
                currentCardEl.appendChild(row);
            } else {
                currentGroup = null;
                currentRow = null;
                paramsForm.appendChild(row);
            }
        });

        // Initial visibility refresh
        refreshDynamicUI(paramsForm, p.parameters, S);
    }

    // ------ Run ------
    runBtn.onclick = async () => {
        if (_tabRunState.has(instance.id)) {
            return _stopActiveTabRun(instance.id, rlog);
        }
        const origText = currentLang === 'zh' ? '运行分析' : 'Run Analysis';
        const clientRunId = 'run-' + Date.now() + '-' + Math.floor(Math.random()*100000);
        startRunLogStream(clientRunId, instance.id);
        _tabRunState.set(instance.id, { runId: clientRunId, btnEl: runBtn, origText, type: 'r', stopping: false });
        _setRunButtonState(runBtn, 'running', origText, true);
        rlog((currentLang==='zh'?'开始运行 R 脚本 (Docker)...':'Running R script (Docker)...'));
        try {
            const script = p.script || ('scripts/' + p.id.replace(/_panel$/, '') + '.R');
            const outDir = instance.outDir || '';
            const params = {};
            const fallbackUploads = [];
            const resolveLocalPath = (f) => {
                if (!f) return '';
                if (typeof f === 'string') return f.trim();
                if (typeof f.path === 'string' && f.path.trim()) return f.path.trim();
                return '';
            };
            p.parameters.forEach(pm => {
                if (pm.type === 'file' || pm.type === 'directory') {
                    const isMultiFile = !!(pm.multiple || pm.allow_multiple);
                    if (isMultiFile && pm._files && pm._files.length > 0) {
                        const localPaths = pm._files.map(resolveLocalPath);
                        if (localPaths.every(Boolean)) {
                            params[pm.id] = localPaths;
                        } else {
                            pm._files.forEach(f => fallbackUploads.push([pm.id, f]));
                            params[pm.id] = pm._files.map(f => f.name).join(',');
                        }
                    } else if (pm._file || pm._filePath) {
                        const localPath = resolveLocalPath(pm._file) || (typeof pm._filePath === 'string' ? pm._filePath.trim() : '');
                        if (localPath) {
                            params[pm.id] = localPath;
                        } else if (pm._file) {
                            fallbackUploads.push([pm.id, pm._file]);
                            params[pm.id] = pm._file.name;
                        }
                    }
                } else if (pm.type === 'checkbox') {
                    params[pm.id] = S[pm.id] ? (pm.value || pm.true_value || 'TRUE') : (pm.false_value !== undefined ? pm.false_value : 'FALSE');
                } else if (pm.type === 'checkbox_group') {
                    params[pm.id] = S[pm.id] !== undefined ? String(S[pm.id]) : '';
                } else if (pm.type === 'tag_select') {
                    params[pm.id] = Array.isArray(S[pm.id]) ? S[pm.id].join(',') : (S[pm.id] !== undefined ? String(S[pm.id]) : '');
                } else {
                    params[pm.id] = S[pm.id] !== undefined ? S[pm.id] : (pm.value || pm.default || '');
                }
            });
            // No timeout for R script runs — container waits until it finishes
            // or the user manually stops it.
            let r;
            try {
                if (fallbackUploads.length > 0) {
                    const form = new FormData();
                    form.append('pluginId', p.id);
                    form.append('clientRunId', clientRunId);
                    form.append('script', script);
                    form.append('outDir', outDir);
                    fallbackUploads.forEach(([key, fileObj]) => form.append(key, fileObj));
                    form.append('params', JSON.stringify(params));
                    r = await fetch(API_BASE + '/r/run-script', { method: 'POST', body: form });
                } else {
                    r = await fetch(API_BASE + '/r/run-script', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        cache: 'no-store',
                        body: JSON.stringify({
                            pluginId: p.id,
                            clientRunId,
                            script,
                            outDir,
                            params
                        })
                    });
                }
            } catch(fetchErr) {
                rlog('❌ ' + (currentLang==='zh'?'网络请求失败: ':'Network request failed: ') + fetchErr.message);
                throw fetchErr;
            }
            if (!r.ok) {
                rlog('❌ ' + (currentLang==='zh'?'服务器返回错误: ':'Server returned error: ') + r.status + ' ' + r.statusText);
                throw new Error('HTTP ' + r.status);
            }
            let j;
            try {
                j = await r.json();
            } catch(jsonErr) {
                rlog('❌ ' + (currentLang==='zh'?'响应解析失败':'Response parse failed'));
                throw jsonErr;
            }
            if (j.outDir) {
                instance.lastRunOutDir = j.outDir;
                // Display automatic outputs without changing the configured root.
                if (!instance.outDir) outDirInput.value = j.outDir;
            }
            if (j.status === 'success' || (j.exit_code === 0 && j.status !== 'cancelled' && !j.cancelled)) {
                rlog('✅ ' + (currentLang==='zh'?'运行成功':'Run completed'));
                refreshOutputFileList();
                if (instance.autoOpenSvgEditor) {
                    await autoOpenLiveEditors();
                } else {
                    rlog(currentLang==='zh' ? 'ℹ️ 已关闭 SVG 实时编辑器自动弹出' : 'ℹ️ Auto-open for SVG live editor is disabled');
                }
            } else if (j.status === 'cancelled' || j.cancelled) {
                const stopMsg = j.message || (currentLang==='zh'?'任务已停止':'Run stopped by user');
                rlog('⏹ ' + stopMsg);
            } else {
                const errMsg = j.message || (currentLang==='zh'?'未知错误':'Unknown error');
                rlog('❌ ' + (currentLang==='zh'?'运行失败':'Run failed') + ': ' + errMsg);
                if (j.log && j.log.length > 0) {
                    const lastLines = j.log.slice(-5);
                    lastLines.forEach(ln => rlog('  ' + ln));
                }
            }
        } catch(e) {
            if (!String(e).includes('AbortError') && !String(e).includes('Network request') && !String(e).includes('HTTP')) {
                rlog('❌ Error: ' + e);
            }
        }
        finally {
            finishRunLogStream(clientRunId);
            _tabRunState.delete(instance.id);
            _setRunButtonState(runBtn, 'idle', currentLang === 'zh' ? '运行分析' : 'Run Analysis', true);
        }
    };

    // ------ Result File List ------
    let currentNavigationPath = '';
    
    async function refreshOutputFileList(path = null) {
        const outDir = instance.lastRunOutDir || instance.outDir || '';
        try {
            let url = API_BASE + '/r/list-outputs';
            const params = [];
            if (outDir) params.push('outDir=' + encodeURIComponent(outDir));
            if (path !== null) params.push('path=' + encodeURIComponent(path));
            if (params.length > 0) url += '?' + params.join('&');
            
            const r = await fetch(url);
            const j = await r.json();
            if (j.status !== 'success') {
                resultFileList.innerHTML = '';
                resultFileList.appendChild(resultPlaceholder);
                return;
            }
            
            currentNavigationPath = j.current_path || '';
            renderFileList(j.files, j.folders || [], j.parent_path, j.current_path, j.dir);
        } catch(e) {
            rlog('Error loading output files: ' + e);
        }
    }

    function renderFileList(files, folders, parentPath, currentPath, rootDir) {
        resultFileList.innerHTML = '';
        
        // Only show breadcrumb if there are folders OR we're not at root
        const rootDirNormalized = rootDir.replace(/\\/g, '/');
        const currentPathNormalized = currentPath.replace(/\\/g, '/');
        const isAtRoot = currentPathNormalized === rootDirNormalized;
        const hasFolders = folders && folders.length > 0;
        
        if (hasFolders || !isAtRoot) {
            // Create breadcrumb navigation
            const breadcrumbContainer = document.createElement('div');
            breadcrumbContainer.style.cssText = 'display:flex;align-items:center;gap:8px;padding:8px 12px;background:#f8f9fa;border-radius:4px;margin-bottom:12px;border:1px solid #e9ecef;pointer-events:auto;';
            
            console.log('Breadcrumb debug:', {
                rootDir: rootDirNormalized,
                currentPath: currentPathNormalized,
            });
            
            // Split path into segments
            const relativePath = currentPathNormalized.startsWith(rootDirNormalized) 
                ? currentPathNormalized.substring(rootDirNormalized.length) 
                : currentPathNormalized;
            
            console.log('Relative path:', relativePath);
            const segments = relativePath.split('/').filter(s => s.length > 0);
            console.log('Segments:', segments);
            
            // Root icon only (no text)
            const rootLink = document.createElement('span');
            rootLink.innerHTML = `<i class="fas fa-folder" style="color:#1976d2;cursor:pointer;font-size:16px;"></i>`;
            rootLink.style.cssText = 'cursor:pointer;';
            rootLink.onclick = () => refreshOutputFileList(null);
            breadcrumbContainer.appendChild(rootLink);
            
            // Build path segments
            let accumulatedPath = rootDirNormalized;
            segments.forEach((segment, index) => {
                const separator = document.createElement('span');
                separator.innerHTML = '&nbsp;<i class="fas fa-chevron-right" style="color:#999;font-size:10px;"></i>&nbsp;';
                separator.style.cssText = 'color:#999;';
                breadcrumbContainer.appendChild(separator);
                
                accumulatedPath += '/' + segment;
                
                // All segments clickable except the last one
                if (index === segments.length - 1) {
                    // Current folder (not clickable)
                    const currentSegment = document.createElement('span');
                    currentSegment.textContent = segment;
                    currentSegment.style.cssText = 'color:#666;font-weight:500;cursor:default;';
                    breadcrumbContainer.appendChild(currentSegment);
                } else {
                    // Clickable path segment - create clickable span
                    const clickablePath = accumulatedPath; // Capture current value
                    const pathSegment = document.createElement('span');
                    pathSegment.textContent = segment;
                    pathSegment.style.cssText = 'color:#1976d2;cursor:pointer;font-weight:500;';
                    pathSegment.onmouseover = () => { pathSegment.style.textDecoration = 'underline'; };
                    pathSegment.onmouseout = () => { pathSegment.style.textDecoration = 'none'; };
                    pathSegment.onclick = (e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        console.log('Navigating to:', clickablePath);
                        refreshOutputFileList(clickablePath);
                    };
                    breadcrumbContainer.appendChild(pathSegment);
                }
            });
            
            resultFileList.appendChild(breadcrumbContainer);
            
            console.log('Breadcrumb container added, currentPath:', currentPath, 'rootDir:', rootDir);
        }
        
        // Render folders (keep original style)
        if (folders && folders.length > 0) {
            folders.forEach(folder => {
                const item = document.createElement('div');
                item.className = 'r-file-item';
                const sizeStr = currentLang === 'zh' ? '文件夹' : 'Folder';
                item.innerHTML = `
                    <div class="r-file-icon"><i class="fas fa-folder" style="color:#1976d2;"></i></div>
                    <div class="r-file-info">
                        <div class="r-file-name">${escapeHtml(folder.name)}</div>
                        <div class="r-file-size">${sizeStr}</div>
                    </div>
                    <div class="r-file-actions">
                        <button class="r-file-action-btn r-open-btn" title="${currentLang==='zh'?'打开':'Open'}" style="padding:6px 12px;border:none;border-radius:4px;background:#1976d2;color:white;cursor:pointer;">
                            <i class="fas fa-folder-open"></i>
                        </button>
                    </div>
                `;
                
                // Click to open folder
                item.onclick = (e) => {
                    if (!e.target.closest('button')) {
                        refreshOutputFileList(folder.path);
                    }
                };
                
                item.querySelector('.r-open-btn').onclick = (e) => {
                    e.stopPropagation();
                    refreshOutputFileList(folder.path);
                };
                
                resultFileList.appendChild(item);
            });
        }
        
        // Render files (keep original style)
        const IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.gif', '.bmp', '.tiff', '.tif', '.svg'];
        const TABLE_EXTS = ['.csv', '.tsv', '.xlsx', '.xls'];
        const PDF_EXTS = ['.pdf'];
        if (files && files.length > 0) {
            files.forEach(f => {
                const item = document.createElement('div');
                item.className = 'r-file-item';
                const isImg = IMAGE_EXTS.includes(f.ext) || f.is_image;
                const isTable = TABLE_EXTS.includes(f.ext);
                const isPdf = PDF_EXTS.includes(f.ext);
                const isText = ['.txt', '.log', '.r', '.rmd'].includes(f.ext);
                let iconClass = 'fa-file';
                if (isImg) iconClass = 'fa-file-image';
                else if (isPdf) iconClass = 'fa-file-pdf';
                else if (isTable) iconClass = 'fa-file-excel';
                else if (isText) iconClass = 'fa-file-alt';
                const sizeStr = f.size < 1024 ? f.size + ' B' : f.size < 1024*1024 ? (f.size/1024).toFixed(1) + ' KB' : (f.size/1024/1024).toFixed(1) + ' MB';
                item.innerHTML = `
                    <div class="r-file-icon"><i class="fas ${iconClass}"></i></div>
                    <div class="r-file-info">
                        <div class="r-file-name">${escapeHtml(f.name)}</div>
                        <div class="r-file-size">${sizeStr}</div>
                    </div>
                    <div class="r-file-actions">
                        ${isImg ? '<button class="r-file-action-btn r-edit-btn" title="' + (currentLang==='zh'?'矢量编辑':'Vector Edit') + '"><i class="fas fa-pen-nib"></i></button>' : ''}
                        <button class="r-file-action-btn r-preview-btn" title="${currentLang==='zh'?'预览':'Preview'}"><i class="fas fa-eye"></i></button>
                        <button class="r-file-action-btn r-download-btn" title="${currentLang==='zh'?'下载':'Download'}"><i class="fas fa-download"></i></button>
                    </div>
                `;
                // Click on item to preview - use appropriate viewer based on file type
                item.querySelector('.r-preview-btn').onclick = (e) => {
                    e.stopPropagation();
                    if (['.tif','.tiff'].includes(f.ext)) openTextViewer(f);
                    else if (isImg) openImageViewer(f);
                    else if (isPdf) openPdfViewer(f);
                    else if (isTable) openTableViewer(f);
                    else openTextViewer(f);
                };
                // Edit button for images → vector editor
                const editBtn = item.querySelector('.r-edit-btn');
                if (editBtn) {
                    editBtn.onclick = (e) => { e.stopPropagation(); openVectorEditor(f); };
                }
                // Download
                item.querySelector('.r-download-btn').onclick = (e) => {
                    e.stopPropagation();
                    downloadFile(f);
                };
                // Double-click opens preview with appropriate viewer
                item.ondblclick = () => {
                    if (['.tif','.tiff'].includes(f.ext)) openTextViewer(f);
                    else if (isImg) openVectorEditor(f);
                    else if (isPdf) openPdfViewer(f);
                    else if (isTable) openTableViewer(f);
                    else openTextViewer(f);
                };
                resultFileList.appendChild(item);
            });
        } else if ((!folders || folders.length === 0)) {
            resultFileList.appendChild(resultPlaceholder);
        }
    }

    async function downloadFile(f) {
        try {
            const url = require('url').pathToFileURL(f.path).href;
            const selected = await ipcRenderer.invoke('save-file-dialog', {defaultPath:f.name});
            if (selected.canceled || !selected.filePath) return;
            if (path.resolve(f.path) !== path.resolve(selected.filePath)) {
                await require('fs').promises.copyFile(f.path, selected.filePath);
            }
            rlog((currentLang==='zh'?'已下载: ':'Downloaded: ') + f.name);
        } catch(e) { rlog('Download error: ' + e); }
    }

    // ------ Preview Windows (resizable & draggable) ------
    function openImageViewer(f) {
        const overlay = document.createElement('div');
        overlay.className = 'r-viewer-overlay';
        const url = require('url').pathToFileURL(f.path).href;
        overlay.innerHTML = `
            <div class="r-viewer-window">
                <div class="r-viewer-header">
                    <span><i class="fas fa-image"></i> ${escapeHtml(f.name)}</span>
                    <button class="r-viewer-close"><i class="fas fa-times"></i></button>
                </div>
                <div class="r-viewer-body r-viewer-img-body">
                    <img class="r-viewer-zoomable-img" />
                </div>
                <div class="r-viewer-footer">
                    <button class="r-viewer-action-btn" data-action="zoomout"><i class="fas fa-search-minus"></i></button>
                    <span class="r-viewer-zoom-label">100%</span>
                    <button class="r-viewer-action-btn" data-action="zoomin"><i class="fas fa-search-plus"></i></button>
                    <button class="r-viewer-action-btn" data-action="zoomfit"><i class="fas fa-expand"></i> Fit</button>
                    <div style="flex:1"></div>
                    <button class="r-viewer-action-btn" data-action="edit"><i class="fas fa-pen-nib"></i> ${currentLang==='zh'?'矢量编辑':'Vector Edit'}</button>
                    <button class="r-viewer-action-btn" data-action="download"><i class="fas fa-download"></i> ${currentLang==='zh'?'下载':'Download'}</button>
                </div>
            </div>
        `;
        const win = overlay.querySelector('.r-viewer-window');
        const header = overlay.querySelector('.r-viewer-header');
        decoratePreviewHeader(header,f.path,currentLang);
        const img = overlay.querySelector('.r-viewer-zoomable-img');
        queueMicrotask(() => loadPreviewImage(img, f.path, currentLang));
        mountImageZoom(overlay, img);

        overlay.querySelector('.r-viewer-close').onclick = () => overlay.remove();
        overlay.onclick = e => { if (e.target === overlay) overlay.remove(); };
        overlay.querySelector('[data-action="edit"]').onclick = () => { overlay.remove(); openVectorEditor(f); };
        overlay.querySelector('[data-action="download"]').onclick = () => downloadFile(f);

        document.body.appendChild(overlay);
        makeWindowDraggable(overlay, win, header);
        makeWindowResizable(win);
    }

    function openTableViewer(f) {
        const overlay = document.createElement('div');
        overlay.className = 'r-viewer-overlay';
        overlay.innerHTML = `
            <div class="r-viewer-window" style="width:85%;max-width:1100px;height:85%;">
                <div class="r-viewer-header">
                    <span><i class="fas fa-file-excel" style="color:#4caf50;"></i> ${escapeHtml(f.name)} <span class="r-table-dims" style="color:#90caf9;margin-left:8px;font-weight:400;"></span></span>
                    <button class="r-viewer-close"><i class="fas fa-times"></i></button>
                </div>
                <div class="r-viewer-body" style="padding:0;overflow:auto;background:#fff;">
                    <div class="r-table-loading" style="display:flex;align-items:center;justify-content:center;padding:40px;gap:12px;">
                        <i class="fas fa-spinner fa-spin" style="color:#1976d2;font-size:24px;"></i>
                        <span style="color:#666;">${currentLang==='zh'?'正在加载表格...':'Loading table...'}</span>
                    </div>
                    <div class="r-table-content" style="display:none;"></div>
                </div>
            </div>
        `;
        const win = overlay.querySelector('.r-viewer-window');
        const header = overlay.querySelector('.r-viewer-header');
        decoratePreviewHeader(header,f.path,currentLang);
        overlay.querySelector('.r-viewer-close').onclick = () => overlay.remove();
        overlay.onclick = e => { if (e.target === overlay) overlay.remove(); };
        document.body.appendChild(overlay);
        makeWindowDraggable(overlay, win, header);
        makeWindowResizable(win);
        
        mountFilePreview(overlay.querySelector('.r-viewer-body'), f.path, {lang:currentLang,showExternalOpen:false,
            onDimensions:text=>{overlay.querySelector('.r-table-dims').textContent=text;}});
    }
    
    function openTextViewer(f) {
        const overlay = document.createElement('div');
        overlay.className = 'r-viewer-overlay';
        overlay.innerHTML = `
            <div class="r-viewer-window" style="width:70%;max-width:900px;">
                <div class="r-viewer-header">
                    <span><i class="fas fa-file-alt"></i> ${escapeHtml(f.name)} <span class="r-text-dims" style="color:#90caf9;font-weight:400;margin-left:8px;"></span></span>
                    <button class="r-viewer-close"><i class="fas fa-times"></i></button>
                </div>
                <div class="r-viewer-body" style="background:#1e1e1e;color:#cfd8dc;padding:0;overflow:auto;flex:1;">
                    <pre style="white-space:pre-wrap;word-break:break-word;font-family:Consolas,monospace;font-size:13px;margin:0;padding:12px;content-visibility:auto;" class="r-text-content"><i class="fas fa-spinner fa-spin"></i> Loading...</pre>
                </div>
            </div>
        `;
        const win = overlay.querySelector('.r-viewer-window');
        const header = overlay.querySelector('.r-viewer-header');
        decoratePreviewHeader(header,f.path,currentLang);
        overlay.querySelector('.r-viewer-close').onclick = () => overlay.remove();
        overlay.onclick = e => { if (e.target === overlay) overlay.remove(); };
        document.body.appendChild(overlay);
        makeWindowDraggable(overlay, win, header);
        makeWindowResizable(win);
        mountFilePreview(overlay.querySelector('.r-viewer-body'), f.path, {kind:'text',lang:currentLang,showExternalOpen:false});
    }

    function openPdfViewer(f) {
        const overlay = document.createElement('div');
        overlay.className = 'r-viewer-overlay';
        const fileUrl = require('url').pathToFileURL(f.path).href;
        overlay.innerHTML = `
            <div class="r-viewer-window" style="width:85%;max-width:1100px;height:85%;">
                <div class="r-viewer-header">
                    <span><i class="fas fa-file-pdf" style="color:#ef5350;"></i> ${escapeHtml(f.name)}</span>
                    <button class="r-viewer-close"><i class="fas fa-times"></i></button>
                </div>
                <div class="r-viewer-body r-pdf-body" style="padding:0;background:#e5e7eb;flex:1;overflow:hidden;">
                    <iframe src="${fileUrl}" style="width:100%;height:100%;border:none;"></iframe>
                </div>
            </div>
        `;
        const win = overlay.querySelector('.r-viewer-window');
        const header = overlay.querySelector('.r-viewer-header');
        decoratePreviewHeader(header,f.path,currentLang);
        
        overlay.querySelector('.r-viewer-close').onclick = () => overlay.remove();
        overlay.onclick = e => { if (e.target === overlay) overlay.remove(); };
        
        document.body.appendChild(overlay);
        makeWindowDraggable(overlay, win, header);
        makeWindowResizable(win);
    }

    // Init (normal R panel mode) — must be inside the block where these functions are defined
    checkRuntime();
    loadPackages();
    renderParams();

    viewStatus.bind(container, ['r-packages', 'r-runtime'], async () => {
        await Promise.allSettled([checkRuntime(),
            container.querySelector('.r-pkg-btn .fa-spinner') ? Promise.resolve() : loadPackages(true)]);
    }, () => clearTimeout(rPreparationTimer));

    } // end if (!isStandaloneEditor) — R panel UI setup

    // ====================================================================
    // ===  VECTOR EDITOR — Full interactive SVG editor (AI-like)      ===
    // ====================================================================
    // ====================================================================
    // ===  VECTOR EDITOR — Lazy-loaded from ./vector-editor.js         ===
    // ====================================================================
    function openVectorEditor(f, options = {}) {
        const mod = _getVectorEditorModule();
        return mod.openVectorEditor(f, options, {
            instance,
            rlog,
            escapeHtml,
            ipcRenderer,
            get currentLang() { return currentLang; },
            get API_BASE() { return API_BASE; },
        });
    }

    // ==================================================================
    // ===  LIVE RENDERING: Auto-open vector editors after R script run ==
    // ==================================================================
    async function autoOpenLiveEditors() {
        const outDir = instance.lastRunOutDir || instance.outDir || '';
        try {
            const url = API_BASE + '/r/list-outputs' + (outDir ? '?outDir=' + encodeURIComponent(outDir) : '');
            const r = await fetch(url);
            const j = await r.json();
            if (j.status !== 'success' || !j.files) return;

            const svgFiles = j.files.filter(f => f.ext === '.svg');
            if (svgFiles.length === 0) {
                rlog(currentLang==='zh' ? '⚠️ 未找到 SVG 输出文件' : '⚠️ No SVG output files found');
                return;
            }

            rlog(currentLang==='zh'
                ? `🗝️ 发现 ${svgFiles.length} 个 SVG 图形，正在打开独立编辑器窗口...`
                : `🗝️ Found ${svgFiles.length} SVG figure(s), opening editor window(s)...`);

            for (let i = 0; i < svgFiles.length; i++) {
                const f = svgFiles[i];
                const sessionKey = `${p.id}::${f.name}`;

                // Fetch SVG content
                const svgResp = await fetch(API_BASE + '/r/serve-file?path=' + encodeURIComponent(f.path));
                const svgText = await svgResp.text();

                // Check if editor window already open for this file → update via IPC
                if (instance._liveEditorSessions.has(sessionKey)) {
                    try {
                        const res = await ipcRenderer.invoke('update-editor-svg', { sessionKey, svgText, sourcePath:f.path });
                        if (res.status === 'updated') {
                            rlog(currentLang==='zh' ? `🔄 ${f.name} 已更新` : `🔄 ${f.name} updated`);
                            continue;
                        }
                    } catch(e) {}
                    // If update failed, window was closed — remove from sessions
                    instance._liveEditorSessions.delete(sessionKey);
                }

                // Open new native editor window via IPC
                try {
                    const res = await ipcRenderer.invoke('create-editor-window', {
                        sessionKey,
                        filename: f.name,
                        sourcePath: f.path,
                        svgText,
                        lang: currentLang,
                        posIndex: i,
                        totalCount: svgFiles.length
                    });

                    if (res.status === 'created' || res.status === 'updated') {
                        instance._liveEditorSessions.set(sessionKey, { type: 'native-window' });
                        rlog(currentLang==='zh'
                            ? `🗝️ ${f.name} 已在独立窗口中打开`
                            : `🗝️ ${f.name} opened in separate window`);
                    }
                } catch(e) {
                    rlog('❌ ' + (currentLang==='zh'?'创建编辑器窗口失败: ':'Failed to create editor window: ') + e);
                }
            }
        } catch(e) {
            rlog('❌ ' + (currentLang==='zh'?'打开实时编辑器失败: ':'Failed to open live editors: ') + e);
        }
    }

    // Listen for editor window close events and clean up sessions
    if (!window.__editorCleanupRegistered) {
        window.__editorCleanupRegistered = true;
        window.__editorSessionCleanup = (sessionKey) => {
            // Clean up from any instance that has this session
            instance._liveEditorSessions.delete(sessionKey);
        };
    }

    // Expose openVectorEditor for standalone mode
    if (isStandaloneEditor) {
        instance.__openVectorEditor = openVectorEditor;
        instance.__rlog = rlog;
        return;
    }

}

// ==========================================
// State-Driven Dynamic Rendering Engine v2
// ==========================================

/**
 * Recursive logic evaluator.
 *
 * Evaluates a showWhen rule tree against a flat state object.
 * Supports unlimited nesting depth.
 *
 * Supported shapes:
 *   Atom:          { param: "id", op: "eq", value: "x" }
 *   AND (object):  { all: [ <rule>, <rule>, ... ] }
 *   OR  (object):  { any: [ <rule>, <rule>, ... ] }
 *   AND (array):   [ <rule>, <rule>, ... ]           // shorthand
 *   Nesting:       { all: [ { any: [atom, atom] }, atom ] }
 *
 * @param {Object|Array} logic - the showWhen rule tree
 * @param {Object}       state - flat { paramId: currentValue } map
 * @returns {boolean}
 */
function evaluateLogic(logic, state) {
    if (!logic) return true;

    // AND shorthand: bare array → every child must be true
    if (Array.isArray(logic)) {
        return logic.every(sub => evaluateLogic(sub, state));
    }

    // Composite AND: { all: [...] }
    if (logic.all && Array.isArray(logic.all)) {
        return logic.all.every(sub => evaluateLogic(sub, state));
    }

    // Composite OR: { any: [...] }
    if (logic.any && Array.isArray(logic.any)) {
        return logic.any.some(sub => evaluateLogic(sub, state));
    }

    // Atom: { param, op [, value] }
    if (logic.param) {
        return _evalAtom(logic, state);
    }

    // Unrecognised shape → default visible
    return true;
}

/**
 * Evaluate a single atomic condition against state.
 * @param {Object} atom  - { param, op, value? }
 * @param {Object} state - flat state map
 */
function _normalizeAtomScalar(val) {
    if (val === undefined || val === null) return '';
    if (typeof val === 'boolean') return val ? 'true' : 'false';
    if (Array.isArray(val)) return val.map(v => _normalizeAtomScalar(v)).filter(v => v !== '').join(',');
    return String(val);
}

function _isAtomChecked(actual) {
    if (actual === true || actual === 1) return true;
    if (actual === false || actual === 0 || actual === undefined || actual === null) return false;
    if (Array.isArray(actual)) return actual.length > 0;
    const lowered = String(actual).trim().toLowerCase();
    if (!lowered || lowered === 'false' || lowered === '0' || lowered === 'none' || lowered === 'off' || lowered === 'no') {
        return false;
    }
    return true;
}

function _evalAtom(atom, state) {
    const actual = state[atom.param];
    const actualStr = _normalizeAtomScalar(actual);
    const expectedStr = _normalizeAtomScalar(atom.value);
    switch (atom.op) {
        case 'eq':        return actualStr === expectedStr;
        case 'neq':
        case 'ne':        return actualStr !== expectedStr;
        case 'gt':        return actualStr !== '' && expectedStr !== '' && Number.isFinite(Number(actual)) && Number.isFinite(Number(atom.value)) && Number(actual) >  Number(atom.value);
        case 'lt':        return actualStr !== '' && expectedStr !== '' && Number.isFinite(Number(actual)) && Number.isFinite(Number(atom.value)) && Number(actual) <  Number(atom.value);
        case 'gte':       return actualStr !== '' && expectedStr !== '' && Number.isFinite(Number(actual)) && Number.isFinite(Number(atom.value)) && Number(actual) >= Number(atom.value);
        case 'lte':       return actualStr !== '' && expectedStr !== '' && Number.isFinite(Number(actual)) && Number.isFinite(Number(atom.value)) && Number(actual) <= Number(atom.value);
        case 'in':        return Array.isArray(atom.value) && atom.value.map(_normalizeAtomScalar).includes(actualStr);
        case 'notIn':     return Array.isArray(atom.value) && !atom.value.map(_normalizeAtomScalar).includes(actualStr);
        case 'contains':  return Array.isArray(actual)
                                 ? actual.map(_normalizeAtomScalar).includes(expectedStr) || actualStr.includes(expectedStr)
                                 : actualStr.includes(expectedStr);
        case 'checked':   return _isAtomChecked(actual);
        case 'unchecked': return !_isAtomChecked(actual);
        case 'notEmpty':  return actual !== undefined && actual !== null && actual !== '' &&
                                 !(Array.isArray(actual) && actual.length === 0);
        case 'empty':     return actual === undefined || actual === null || actual === '' ||
                                 (Array.isArray(actual) && actual.length === 0);
        default:          return actualStr === expectedStr;
    }
}

/**
 * Refresh visibility of all dynamic parameter wrappers inside a container.
 * Pure side-effect function: reads state, writes display style.
 *
 * @param {HTMLElement} container  - parent that holds [data-dyn-param-id] wrappers
 * @param {Array}       parameters - the plugin's parameter config array
 * @param {Object}      state      - the centralised instance.state
 */
function refreshDynamicUI(container, parameters, state) {
    const paramMap = {};
    parameters.forEach(pm => { if (pm.id) paramMap[pm.id] = pm; });

    // Build ordered list of group_header ids so we know which params belong to each group
    let currentGroupCollapsed = false;
    const allEls = container.querySelectorAll('[data-dyn-param-id]');
    const rowGroupEls = []; // collect row_group wrappers for post-processing

    allEls.forEach(el => {
        const pid = el.dataset.dynParamId;
        const pm = paramMap[pid];

        // Card-row wrapper elements (__cardrow_*) — flex container for cards
        if (pid && pid.startsWith('__cardrow_')) {
            rowGroupEls.push(el); // reuse post-processing
            if (currentGroupCollapsed) {
                el.style.display = 'none';
            } else {
                el.style.display = 'flex';
            }
            return;
        }

        // Card wrapper elements (__card_*) — bordered card for a group_header
        if (pid && pid.startsWith('__card_')) {
            const ghId = pid.substring(7); // strip '__card_'
            const ghPm = paramMap[ghId];
            if (ghPm && ghPm.showWhen) {
                const visible = evaluateLogic(ghPm.showWhen, state);
                el.style.display = visible ? '' : 'none';
                el.dataset.dynVisible = visible ? '1' : '0';
            } else {
                el.style.display = '';
                el.dataset.dynVisible = '1';
            }
            return;
        }

        // Row-group wrapper elements (__rowgroup_*) — collect for later
        if (pid && pid.startsWith('__rowgroup_')) {
            rowGroupEls.push(el);
            // If inside a collapsed group, hide
            if (currentGroupCollapsed) {
                el.style.display = 'none';
            } else {
                el.style.display = 'flex'; // preserve flex layout!
            }
            return;
        }

        // group_header itself is always visible — it controls collapse state
        if (pm && pm.type === 'group_header') {
            currentGroupCollapsed = !state[pm.id]; // S[id] truthy = expanded
            return;
        }

        // If inside a collapsed group, hide unconditionally
        if (currentGroupCollapsed) {
            el.style.display = 'none';
            el.dataset.dynVisible = '0';
            return;
        }

        // Not in a collapsed group — apply showWhen rules if present
        if (pm && pm.showWhen) {
            const visible = evaluateLogic(pm.showWhen, state);
            el.style.display = visible ? '' : 'none';
            el.dataset.dynVisible = visible ? '1' : '0';
        } else {
            // No rule and not collapsed → always visible
            el.style.display = '';
            el.dataset.dynVisible = '1';
        }
    });

    const applyRowGroupAutoFill = (rgEl) => {
        const children = Array.from(rgEl.querySelectorAll(':scope > [data-dyn-param-id]'));
        const visibleChildren = children.filter(ch => ch.dataset.dynVisible !== '0' && ch.style.display !== 'none');
        if (visibleChildren.length === 0) return;

        // Restore per-item baseline layout first, then apply adaptive width.
        visibleChildren.forEach(ch => {
            if (ch.dataset.baseFlex) ch.style.flex = ch.dataset.baseFlex;
            if (ch.dataset.baseMinWidth) ch.style.minWidth = ch.dataset.baseMinWidth;
        });

        // Explicit parameter sizing is authoritative. Auto-fill is only a
        // fallback for rows whose visible controls do not declare widths.
        const hasExplicitSizing = visibleChildren.some(ch => {
            const pm = paramMap[ch.dataset.dynParamId];
            const layout = (pm && pm.layout && typeof pm.layout === 'object') ? pm.layout : {};
            return ['col_span', 'flex', 'basis', 'grow', 'shrink', 'min_width', 'max_width']
                .some(key => Object.prototype.hasOwnProperty.call(layout, key)
                    && layout[key] !== undefined && layout[key] !== null && layout[key] !== '');
        });
        if (hasExplicitSizing) return;

        if (visibleChildren.length >= 1 && visibleChildren.length <= 3) {
            const gapRaw = rgEl.style.gap || (window.getComputedStyle ? window.getComputedStyle(rgEl).gap : '0');
            const gapNum = Number.parseFloat(String(gapRaw));
            const gapPx = Number.isFinite(gapNum) ? gapNum : 0;
            const count = visibleChildren.length;
            const basis = count === 1
                ? '100%'
                : `calc((100% - ${(count - 1) * gapPx}px) / ${count})`;
            visibleChildren.forEach(ch => {
                ch.style.flex = `0 0 ${basis}`;
                ch.style.minWidth = '0';
                ch.style.maxWidth = '100%';
            });
        }
    };

    // Post-process row_group wrappers: hide if ALL children are hidden
    rowGroupEls.forEach(rgEl => {
        if (rgEl.style.display === 'none') return; // already hidden by collapse
        const children = rgEl.querySelectorAll('[data-dyn-param-id]');
        let anyVisible = false;
        children.forEach(ch => {
            if (ch.dataset.dynVisible !== '0' && ch.style.display !== 'none') anyVisible = true;
        });
        if (!anyVisible && children.length > 0) {
            rgEl.style.display = 'none';
            return;
        }
        applyRowGroupAutoFill(rgEl);
    });
}

// ==========================================
// End State-Driven Dynamic Rendering Engine
// ==========================================

function renderPluginUI(instance, container) {
    viewStatus.dispose(container);
    const p = instance.config;
    // ensure parameters array exists to avoid crash when plugin omits it
    if (!Array.isArray(p.parameters)) p.parameters = [];

    // ==========================================
    // 1. Initialise centralised State Store
    // ==========================================
    if (!instance.state) instance.state = {};
    const S = instance.state; // shorthand

    // Seed defaults into state for every parameter
    p.parameters.forEach(pm => {
        if (S[pm.id] !== undefined) return; // keep any already-set value
        if (pm.type === 'file')         { S[pm.id] = instance.fileLists[pm.id] || []; }
        else if (pm.type === 'checkbox'){ S[pm.id] = pm.default !== undefined ? !!pm.default : !!pm.checked; }
        else if (pm.type === 'checkbox_group') { S[pm.id] = pm.default !== undefined ? String(pm.default) : ''; }
        else if (pm.type === 'tag_select') { S[pm.id] = Array.isArray(pm.default) ? pm.default.slice() : (pm.default !== undefined && pm.default !== '' ? [String(pm.default)] : []); }
        else if (pm.type === 'group_header') { S[pm.id] = pm.collapsed !== false ? false : true; /* expanded? */ }
        else if (pm.type === 'button')  { S[pm.id] = pm.default !== undefined ? pm.default : false; }
        else if (pm.type === 'select')  { S[pm.id] = pm.default !== undefined ? String(pm.default) : ''; }
        else                            { S[pm.id] = pm.default !== undefined ? pm.default : ''; }
    });

    // ==========================================
    // 2. Build static header
    // ==========================================
    const mode = p.execution_mode || 'loop';
    let modeBadge = '';
    // native_gui and webapp plugins don't need Loop/Merge badge
    if (p.run_mode !== 'native_gui' && p.run_mode !== 'webapp') {
        if (mode === 'merge') {
            modeBadge = `<span style="background:#e3f2fd; color:#0d47a1; padding:4px 8px; border-radius:4px; font-size:12px; margin-left:10px; border:1px solid #90caf9; font-weight:600;"><i class="fas fa-layer-group"></i> Merge</span>`;
        } else {
            modeBadge = `<span style="background:#e8f0fe; color:#1976d2; padding:4px 8px; border-radius:4px; font-size:12px; margin-left:10px; border:1px solid #bbdefb; font-weight:600;"><i class="fas fa-sync-alt"></i> Loop</span>`;
        }
    }
    // Docker image badge (only for Linux plugins with docker_image)
    let dockerBadge = '';
    const isLinuxPlugin = !(p.type && String(p.type).toLowerCase().startsWith('r'));
    if (isLinuxPlugin && p.docker_image && p.run_mode !== 'native_gui' && p.run_mode !== 'webapp') {
        dockerBadge = `<span class="docker-image-badge" data-plugin-id="${p.id}" data-current-image="${escapeHtml(p.docker_image)}" style="background:#e3f2fd; color:#1976d2; padding:4px 8px; border-radius:4px; font-size:12px; margin-left:6px; border:1px solid #bbdefb; cursor:pointer; position:relative;" title="${currentLang==='zh'?'点击切换镜像':'Click to switch image'}"><i class="fas fa-cube" style="margin-right:3px;"></i>${escapeHtml(p.docker_image)}</span>`;
    }
    if ((p.run_mode === 'native_gui' || p.run_mode === 'native_java_cli') && shouldShowJavaBadge(p)) {
        dockerBadge = `<span style="background:#fff3e0; color:#e65100; padding:4px 8px; border-radius:4px; font-size:12px; margin-left:6px; border:1px solid #ffcc80; font-weight:600;"><i class="fas fa-coffee" style="margin-right:3px;"></i>Java</span>`;
    }
    container.innerHTML = `
        <div class="tool-header">
            <div class="tool-title" style="display:flex; align-items:center; flex-wrap:wrap; gap:4px;">
                ${buildPluginTitleHtml(p)}
            </div>
            <div class="tool-desc">${getPluginText(p.description)}</div>
        </div>`;

    // Bind docker image badge click → show image switch dropdown
    if (isLinuxPlugin && p.docker_image) {
        const badge = container.querySelector('.docker-image-badge');
        if (badge) {
            badge.onclick = async (evt) => {
                evt.stopPropagation();
                // Remove any existing dropdown
                const existingDd = document.querySelector('.docker-image-dropdown');
                if (existingDd) existingDd.remove();
                // Fetch local images
                let images = [];
                try {
                    const resp = await fetch(auxApiUrl('/podman/images'), { cache: 'no-store' });
                    const data = await resp.json();
                    if (data.status === 'success') images = data.images || [];
                } catch(e) {}
                const dd = document.createElement('div');
                dd.className = 'docker-image-dropdown';
                const currentImg = p.docker_image;
                if (images.length === 0) {
                    dd.innerHTML = `<div class="docker-dd-empty">${currentLang==='zh'?'暂无本地镜像':'No local images'}</div>`;
                } else {
                    images.forEach(img => {
                        const fullName = img.tag ? `${img.repo}:${img.tag}` : img.repo;
                        const item = document.createElement('div');
                        item.className = 'docker-dd-item' + (fullName === currentImg ? ' active' : '');
                        item.innerHTML = `<i class="fas fa-cube" style="color:#1976d2;margin-right:6px;"></i>${escapeHtml(fullName)}${fullName === currentImg ? ' <i class="fas fa-check" style="color:#4caf50;margin-left:auto;"></i>' : ''}`;
                        item.onclick = async () => {
                            if (fullName === currentImg) { dd.remove(); return; }
                            try {
                                const res = await post('/podman/plugin-image', { pluginId: p.id, docker_image: fullName });
                                if (res.status === 'success') {
                                    p.docker_image = fullName;
                                    badge.dataset.currentImage = fullName;
                                    badge.innerHTML = `<i class="fas fa-cube" style="margin-right:3px;"></i>${escapeHtml(fullName)}`;
                                    log(`[SYSTEM] ${getPluginText(p.name)} docker image switched to: ${fullName}`);
                                } else {
                                    alert(t('failed_prefix') + (res.message || ''));
                                }
                            } catch(e) { alert(t('failed_prefix') + e.message); }
                            dd.remove();
                        };
                        dd.appendChild(item);
                    });
                }
                // Position dropdown below badge
                const rect = badge.getBoundingClientRect();
                dd.style.position = 'fixed';
                dd.style.left = rect.left + 'px';
                dd.style.top = rect.bottom + 4 + 'px';
                document.body.appendChild(dd);
                // Close on click outside
                const closeHandler = (e) => { if (!dd.contains(e.target) && e.target !== badge) { dd.remove(); document.removeEventListener('click', closeHandler); } };
                setTimeout(() => document.addEventListener('click', closeHandler), 0);
            };
        }
    }

    // Binary install gate
    if (p.local_binary && !p.is_installed) {
        const kernelText = (currentLang === 'zh')
            ? `📦 将 <b>${p.binary_name}</b> 的 Linux 包拖到此处<br><span style="font-size:12px;color:#999;">支持 .zip / .tar.gz / .tar.bz2 / .tar.xz / 直接拖入二进制文件</span>`
            : `📦 Drop <b>${p.binary_name}</b> Linux Package Here<br><span style="font-size:12px;color:#999;">Supports .zip / .tar.gz / .tar.bz2 / .tar.xz / raw binary</span>`;
        container.innerHTML += `<div class="kernel-zone">${kernelText}</div>`;
        const zone = container.querySelector('.kernel-zone');
        let installPollTimer = null;

        const renderInstallProgress = (progress, message) => {
            const pct = Math.max(0, Math.min(100, Number(progress) || 0));
            const msg = message || (currentLang === 'zh' ? '正在安装...' : 'Installing...');
            zone.innerHTML = `
                <div style="display:flex;align-items:center;gap:10px;justify-content:center;color:#ef6c00;font-size:28px;">
                    <i class="fas fa-cog fa-spin"></i>
                    <span style="font-size:18px;font-weight:700;">${msg}</span>
                </div>
                <div style="max-width:680px;margin:14px auto 2px;">
                    <div style="height:12px;border-radius:999px;background:#ffe0b2;border:1px solid #ffcc80;overflow:hidden;">
                        <div style="height:100%;width:${pct}%;background:linear-gradient(90deg,#ff9800,#fb8c00);transition:width .28s ease;"></div>
                    </div>
                    <div style="margin-top:7px;text-align:center;color:#8d6e63;font-size:12px;">${pct}%</div>
                </div>`;
        };

        const clearInstallPoll = () => {
            if (installPollTimer) {
                clearInterval(installPollTimer);
                installPollTimer = null;
            }
        };

        zone.ondragover = e => { e.preventDefault(); zone.style.borderColor = '#2196F3'; zone.style.background = '#e3f2fd'; };
        zone.ondragleave = e => { zone.style.borderColor = ''; zone.style.background = ''; };
        zone.ondrop = async e => {
            e.preventDefault();
            zone.style.borderColor = ''; zone.style.background = '';
            const file = e.dataTransfer.files[0];
            if (!file || !file.path) { alert('无法获取文件路径'); return; }
            const fname = file.name.toLowerCase();
            const validExts = ['.zip', '.tar.gz', '.tgz', '.tar.bz2', '.tbz2', '.tar.xz', '.txz', '.tar'];
            const isArchive = validExts.some(ext => fname.endsWith(ext));
            // Allow archives or raw binary files (no extension check for raw binaries)
            renderInstallProgress(1, currentLang === 'zh' ? '准备安装...' : 'Preparing install...');
            const startRes = await post('/setup-plugin-binary-start', { pluginId: p.id, zipPath: file.path });
            if (!startRes || startRes.status !== 'success' || !startRes.job_id) {
                zone.innerHTML = kernelText;
                alert(t('failed_prefix') + ((startRes && startRes.message) || 'start install failed'));
                return;
            }

            const jobId = startRes.job_id;
            clearInstallPoll();
            installPollTimer = setNonOverlappingInterval(async () => {
                try {
                    const resp = await fetch(`${API_BASE}/setup-plugin-binary-status?job_id=${encodeURIComponent(jobId)}`, {signal: AbortSignal.timeout(10000)});
                    const stat = await resp.json();
                    if (!stat || stat.status !== 'success' || !stat.job) return;

                    const st = stat.job.status || 'running';
                    const pct = Number(stat.job.progress) || 0;
                    const msg = stat.job.message || (currentLang === 'zh' ? '正在安装...' : 'Installing...');
                    renderInstallProgress(pct, msg);

                    if (st === 'success') {
                        clearInstallPoll();
                        renderInstallProgress(100, currentLang === 'zh' ? '安装完成' : 'Install complete');
                        _showToast(t('install_success_reopen'), 'success', 3000);
                        await init();
                        const tabId = instance.id;
                        if (container.isConnected && tabId && tabs[tabId] === instance) {
                            const refreshedPlugins = allPlugins || [];
                            const newCfg = refreshedPlugins.find(pp => pp.id === p.id);
                            if (newCfg) {
                                const inst = tabs[tabId];
                                inst.config = JSON.parse(JSON.stringify(newCfg));
                                renderPluginUI(inst, container);
                            }
                        }
                    } else if (st === 'failed') {
                        clearInstallPoll();
                        zone.innerHTML = kernelText;
                        alert(t('failed_prefix') + (stat.job.error || stat.job.message || 'install failed'));
                    }
                } catch (err) {}
            }, 350, container);
        };
        return;
    }

    // ==========================================
    // 3. Build parameter widgets (state-driven)
    // ==========================================
    const paramsBox = document.createElement('div'); paramsBox.className = 'params-box'; container.appendChild(paramsBox);
    let currentRow = null; let currentGroup = null;

    function renderCheckboxGroupWidget(widget, param) {
        const options = Array.isArray(param.options) ? param.options : [];
        const exclusive = param.multiple !== true;
        const currentValue = S[param.id];
        const currentValues = Array.isArray(currentValue)
            ? currentValue.map(v => String(v))
            : (currentValue !== undefined && currentValue !== null && String(currentValue) !== '' ? [String(currentValue)] : []);
        const visibleOptions = options.filter(opt => !opt || !opt.showWhen || evaluateLogic(opt.showWhen, S));

        const valueOf = (opt) => String((opt && typeof opt === 'object') ? opt.value : opt);
        const labelOf = (opt) => {
            if (opt && typeof opt === 'object') return getPluginText(opt.label !== undefined ? opt.label : opt.value);
            return String(opt);
        };

        const stacked = String(param.optionLayout || '') === 'stacked';
        widget.innerHTML = '';
        widget.style.display = 'grid';
        widget.style.gridTemplateColumns = param.columns ? `repeat(${Math.max(1, Number(param.columns) || 1)}, minmax(0, 1fr))` : 'repeat(auto-fit, minmax(160px, 1fr))';
        widget.style.gap = stacked ? '16px 28px' : '8px';

        let activeValue = exclusive ? (currentValues[0] || '') : currentValues.slice();
        if (exclusive) {
            const visibleValues = visibleOptions.map(valueOf);
            if (!activeValue || !visibleValues.includes(String(activeValue))) {
                const fallbackOpt = visibleOptions.find(opt => valueOf(opt));
                activeValue = fallbackOpt ? valueOf(fallbackOpt) : '';
                S[param.id] = activeValue;
            }
        }

        visibleOptions.forEach(opt => {
            const optValue = valueOf(opt);
            const row = document.createElement('label');
            row.style.cssText = stacked
                ? 'display:flex;flex-direction:column;align-items:flex-start;gap:6px;cursor:pointer;user-select:none;'
                : 'display:flex;align-items:center;gap:8px;padding:8px 10px;border:1px solid #d9d9d9;border-radius:6px;background:#fff;cursor:pointer;user-select:none;';
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = exclusive ? String(activeValue) === optValue : currentValues.includes(optValue);
            const txt = document.createElement('span');
            txt.textContent = labelOf(opt);
            txt.style.cssText = stacked ? 'font-size:13px;font-weight:700;color:#333;line-height:1.2;' : 'font-size:13px;color:#333;line-height:1.3;';

            cb.onchange = () => {
                if (exclusive) {
                    if (cb.checked) {
                        widget.querySelectorAll('input[type="checkbox"]').forEach(other => {
                            if (other !== cb) other.checked = false;
                        });
                        S[param.id] = optValue;
                    } else if (String(S[param.id] || '') === optValue) {
                        S[param.id] = '';
                    }
                } else {
                    const next = new Set(Array.isArray(S[param.id]) ? S[param.id].map(v => String(v)) : []);
                    if (cb.checked) next.add(optValue); else next.delete(optValue);
                    S[param.id] = Array.from(next);
                }
                stateChanged();
            };

            if (stacked) {
                row.appendChild(txt);
                row.appendChild(cb);
            } else {
                row.appendChild(cb);
                row.appendChild(txt);
            }
            widget.appendChild(row);
        });

        if (exclusive && !widget.querySelector('input[type="checkbox"]:checked') && visibleOptions.length > 0) {
            const firstValue = valueOf(visibleOptions[0]);
            S[param.id] = firstValue;
            const firstCb = widget.querySelector('input[type="checkbox"]');
            if (firstCb) firstCb.checked = true;
        }
    }

    function syncCheckboxGroupWidgets() {
        (p.parameters || []).forEach(pm => {
            if (!pm || pm.type !== 'checkbox_group') return;
            const widget = paramsBox.querySelector(`div[data-param-id="${pm.id}"]`);
            if (!widget) return;
            renderCheckboxGroupWidget(widget, pm);
        });
    }

    // Helper: update state + trigger visibility refresh
    const stateChanged = () => {
        refreshDynamicUI(paramsBox, p.parameters, S);
        syncCheckboxGroupWidgets();
    };

    const uiLayoutCfg = (p && p.layout && typeof p.layout === 'object') ? p.layout : {};
    const uiLayoutRows = (uiLayoutCfg.row_groups && typeof uiLayoutCfg.row_groups === 'object') ? uiLayoutCfg.row_groups : {};
    const getUiRowLayout = (groupKey) => {
        const g = (groupKey && uiLayoutRows[groupKey] && typeof uiLayoutRows[groupKey] === 'object') ? uiLayoutRows[groupKey] : {};
        const colsRaw = Number(g.columns);
        const gapRaw = Number(g.gap);
        const defCols = Number(uiLayoutCfg.default_columns);
        const defGap = Number(uiLayoutCfg.default_gap);
        const columns = Math.max(1, Math.min(6, Number.isFinite(colsRaw) && colsRaw > 0 ? colsRaw : (Number.isFinite(defCols) && defCols > 0 ? defCols : 3)));
        const gap = Math.max(0, Number.isFinite(gapRaw) ? gapRaw : (Number.isFinite(defGap) ? defGap : 20));
        return { columns, gap };
    };

    p.parameters.forEach(param => {
        const paramBlock = document.createElement('div');
        // Tag for dynamic visibility engine
        paramBlock.dataset.dynParamId = param.id || param.name || '';

        // ---- type: group_header — collapsible section header ----
        if (param.type === 'group_header') {
            const collapsed = !S[param.id]; // state drives collapsed/expanded
            const header = document.createElement('div');
            header.className = 'dyn-group-header';
            header.style.cssText = 'display:flex; align-items:center; gap:8px; cursor:pointer; padding:10px 0 6px; border-bottom:1px solid #e0e0e0; margin-bottom:10px; user-select:none;';
            const arrow = document.createElement('i');
            arrow.className = collapsed ? 'fas fa-chevron-right' : 'fas fa-chevron-down';
            arrow.style.cssText = 'transition:transform 0.2s; font-size:12px; color:#888;';
            const titleSpan = document.createElement('span');
            titleSpan.style.cssText = 'font-weight:bold; font-size:14px; color:#555;';
            titleSpan.innerText = getPluginText(param.label);
            header.appendChild(arrow); header.appendChild(titleSpan);
            if (param.description) {
                const d = document.createElement('span'); d.style.cssText = 'color:#aaa; font-size:12px; margin-left:6px;';
                d.innerText = getPluginText(param.description); header.appendChild(d);
            }
            paramBlock.appendChild(header);
            header.onclick = () => {
                S[param.id] = !S[param.id];
                arrow.className = S[param.id] ? 'fas fa-chevron-down' : 'fas fa-chevron-right';
                stateChanged();
            };
            paramBlock.style.marginBottom = '0';
            paramsBox.appendChild(paramBlock);
            return;
        }

        // ---- type: button — interactive toggle button ----
        if (param.type === 'button') {
            const btn = document.createElement('button');
            btn.className = 'dyn-action-btn';
            btn.style.cssText = 'padding:8px 18px; border:1px solid #1976d2; background:#e3f2fd; color:#1565c0; border-radius:4px; cursor:pointer; font-size:13px; font-weight:bold;';
            btn.innerHTML = `<i class="${param.icon || 'fas fa-plus-circle'}" style="margin-right:6px;"></i>${getPluginText(param.label)}`;
            // Reflect initial state
            if (S[param.id]) { btn.style.background = '#bbdefb'; btn.style.borderColor = '#1565c0'; }
            btn.onclick = () => {
                if (param.action === 'toggle') {
                    S[param.id] = !S[param.id];
                    btn.style.background = S[param.id] ? '#bbdefb' : '#e3f2fd';
                    btn.style.borderColor = S[param.id] ? '#1565c0' : '#1976d2';
                }
                stateChanged();
                if (typeof param._onClick === 'function') param._onClick(S[param.id]);
            };
            paramBlock.appendChild(btn);
            paramBlock.style.marginBottom = '15px';
            paramsBox.appendChild(paramBlock);
            return;
        }

        // ---- Normal parameter: label + widget ----
        const label = document.createElement('div');
        label.className = 'param-label'; label.dataset.paramId = param.id || param.name || '';
        label.innerText = getPluginText(param.label);
        label.style.fontWeight = 'bold'; label.style.marginBottom = '5px';
        let descriptionContainer = paramBlock;

        if (param.type === 'file') {
            const widget = document.createElement('div'); widget.className = 'file-list-container'; widget.dataset.paramId = param.id || param.name || '';
            const allowMulti = param.allow_multiple !== false;
            widget.innerText = t('drag_file_hint');
            widget.style.cursor = 'pointer';

            const allowed = param.extensions || param.accept || param.file_types || param.format;
            const allowedExts = (Array.isArray(allowed) ? allowed : typeof allowed === 'string' ? allowed.split(',') : [])
                .map(s => String(s).trim().replace(/^\./, '')).filter(Boolean);

            if (!instance.fileLists[param.id]) instance.fileLists[param.id] = [];
            if (!instance.rawFilePool[param.id]) instance.rawFilePool[param.id] = new Set();

            const applyPickedFiles = (files) => {
                if (!files || files.length === 0) return;
                if (!allowMulti) {
                    instance.rawFilePool[param.id].clear();
                    instance.rawFilePool[param.id].add(files[0]);
                    instance.fileLists[param.id] = [files[0]];
                } else {
                    files.forEach(f => instance.rawFilePool[param.id].add(f));
                    // Keep earlier drops and regroup the complete accumulated
                    // pool, rather than rebuilding from only the newest files.
                    const allFiles = Array.from(instance.rawFilePool[param.id]);
                    if (isFileGroupingEnabled(param)) instance.fileLists[param.id] = autoGroupFiles(allFiles, param);
                    else if (param.is_paired) instance.fileLists[param.id] = autoPairFiles(allFiles);
                    else if (param.group_replicates) instance.fileLists[param.id] = autoGroupReplicates(allFiles);
                    else instance.fileLists[param.id] = allFiles;
                }
                S[param.id] = instance.fileLists[param.id];
                updateChips(instance, param, widget);
                stateChanged();
            };

            widget.ondragover = e => { e.preventDefault(); widget.style.borderColor = '#2196F3'; widget.style.background = '#e3f2fd'; };
            widget.ondragleave = () => { widget.style.borderColor = ''; widget.style.background = ''; };
            widget.ondrop = e => {
                e.preventDefault();
                const files = Array.from(e.dataTransfer.files).map(f => f.path).filter(Boolean);
                applyPickedFiles(files);
                widget.style.borderColor = ''; widget.style.background = '';
            };

            widget.onclick = async (e) => {
                if (e.target && e.target.closest && e.target.closest('.del-btn')) return;
                const picked = await window.__pgPickFiles({
                    multiple: allowMulti,
                    title: getPluginText(param.label) || (currentLang === 'zh' ? '选择文件' : 'Select Files'),
                    filters: allowedExts.length ? [{ name: 'Input Files', extensions: allowedExts }] : undefined
                });
                applyPickedFiles(picked.map(f => f.path).filter(Boolean));
            };

            updateChips(instance, param, widget);
            paramBlock.appendChild(label); paramBlock.appendChild(widget);
        }
        else if (param.type === 'checkbox_group') {
            const widget = document.createElement('div');
            widget.dataset.paramId = param.id || param.name || '';
            renderCheckboxGroupWidget(widget, param);
            paramBlock.appendChild(label); paramBlock.appendChild(widget);
        }
        else if (param.type === 'tag_select') {
            const widget = document.createElement('div');
            widget.dataset.paramId = param.id || param.name || '';
            renderSharedTagSelectWidget(widget, param, S[param.id], values => {
                S[param.id] = values;
                stateChanged();
            }, S);
            paramBlock.appendChild(label); paramBlock.appendChild(widget);
        }
        else if (param.type === 'searchable_select') {
            const widget = createSearchableSelectWidget(param, S[param.id], value => {
                S[param.id] = value;
                stateChanged();
            });
            paramBlock.appendChild(label); paramBlock.appendChild(widget);
        }
        else if (param.type === 'select') {
            const widget = document.createElement('select'); widget.style.width = '100%'; widget.style.padding = '8px'; widget.dataset.paramId = param.id || param.name || '';
            (param.options || []).forEach(o => {
                const opt = document.createElement('option');
                opt.value = (typeof o === 'object') ? o.value : o;
                opt.innerText = (typeof o === 'object') ? getPluginText(o.label) : o;
                widget.appendChild(opt);
            });
            if (S[param.id]) widget.value = S[param.id];
            if (!widget.value && widget.options.length > 0) {
                widget.selectedIndex = 0;
                S[param.id] = widget.value;
            }
            widget.onchange = e => {
                S[param.id] = e.target.value;
                stateChanged();
            };
            paramBlock.appendChild(label); paramBlock.appendChild(widget);
        }
        else if (param.type === 'checkbox') {
            paramBlock.classList.add('param-checkbox-block');
            const wrapper = document.createElement('div'); wrapper.className = 'param-checkbox-content';
            const widget = document.createElement('input'); widget.type = 'checkbox';
            widget.checked = !!S[param.id];
            widget.onchange = e => { S[param.id] = e.target.checked; stateChanged(); };
            wrapper.appendChild(widget);
            paramBlock.appendChild(label); paramBlock.appendChild(wrapper);
            descriptionContainer = wrapper;
        }
        else if (param.type === 'textarea' || param.type === 'text_paste') {
            const widget = document.createElement('textarea');
            widget.dataset.paramId = param.id || param.name || '';
            widget.rows = param.rows || (param.type === 'text_paste' ? 10 : 4);
            widget.style.width = '100%';
            widget.style.padding = '8px';
            widget.style.boxSizing = 'border-box';
            widget.style.border = '1px solid #ddd';
            widget.style.borderRadius = '4px';
            widget.style.resize = 'vertical';
            if (param.type === 'text_paste') {
                widget.style.fontFamily = 'Consolas, monospace';
                widget.style.lineHeight = '1.45';
            }
            widget.value = S[param.id] !== undefined ? S[param.id] : '';
            widget.oninput = e => { S[param.id] = e.target.value; stateChanged(); };
            if (param.placeholder) widget.placeholder = param.placeholder;
            paramBlock.appendChild(label); paramBlock.appendChild(widget);
        }
        else {
            // text / number / generic input
            const widget = document.createElement('input'); widget.dataset.paramId = param.id || param.name || '';
            widget.type = (param.type === 'number') ? 'number' : 'text';
            widget.style.width = '100%'; widget.style.padding = '8px';
            widget.value = S[param.id] !== undefined ? S[param.id] : '';
            widget.oninput = e => { S[param.id] = e.target.value; stateChanged(); };
            if (param.min !== undefined) widget.min = param.min;
            if (param.max !== undefined) widget.max = param.max;
            if (param.placeholder) widget.placeholder = param.placeholder;
            paramBlock.appendChild(label); paramBlock.appendChild(widget);
        }

        if (param.description) {
            const desc = document.createElement('div'); desc.className = 'param-desc'; desc.dataset.paramId = param.id || param.name || '';
            desc.innerText = getPluginText(param.description);
            descriptionContainer.appendChild(desc);
        }

        // Row-group layout
        if (param.row_group) {
            const rowLayout = getUiRowLayout(param.row_group);
            if (currentGroup !== param.row_group) {
                currentRow = document.createElement('div');
                currentRow.style.display = 'flex';
                currentRow.style.flexWrap = 'wrap';
                currentRow.style.gap = `${rowLayout.gap}px`;
                currentRow.style.marginBottom = '20px';
                currentRow.dataset.dynParamId = '__rowgroup_' + param.row_group;
                paramsBox.appendChild(currentRow); currentGroup = param.row_group;
            }
            const L = (param.layout && typeof param.layout === 'object') ? param.layout : {};
            const spanRaw = Number(L.col_span);
            const span = Math.max(1, Math.min(rowLayout.columns, Number.isFinite(spanRaw) && spanRaw > 0 ? Math.round(spanRaw) : 1));
            const basis = span >= rowLayout.columns
                ? '100%'
                : `calc((100% - ${(rowLayout.columns - 1) * rowLayout.gap}px) * ${span} / ${rowLayout.columns})`;
            paramBlock.style.flex = `0 0 ${basis}`;
            paramBlock.dataset.baseFlex = `0 0 ${basis}`;
            paramBlock.style.minWidth = (param.type === 'textarea' || param.type === 'file') ? '220px' : '140px';
            paramBlock.dataset.baseMinWidth = paramBlock.style.minWidth;
            currentRow.appendChild(paramBlock);
        } else {
            currentGroup = null; currentRow = null; paramBlock.style.marginBottom = '20px'; paramsBox.appendChild(paramBlock);
        }
    });

    // ==========================================
    // 4. Initial visibility refresh
    // ==========================================
    refreshDynamicUI(paramsBox, p.parameters, S);

    // ==========================================
    // 5. Output directory (skip for native_gui plugins)
    // ==========================================
    if (p.run_mode !== 'native_gui') {
        const outBox = document.createElement('div'); outBox.className = 'params-box';
        outBox.innerHTML = `<button type="button" class="plugin-output-dir-open" lang="${currentLang}" title="${currentLang === 'zh' ? '点击打开上次运行输出目录' : 'Click to open last run output directory'}"><span class="plugin-output-dir-label">${t('output_dir_label')}</span><i class="fas fa-external-link-alt" aria-hidden="true"></i></button><input type="text" class="plugin-output-dir-input" placeholder="${t('auto_output_dir_hint')}" style="width:100%;padding:8px;margin-top:5px">`;
        outBox.querySelector('.plugin-output-dir-open').onclick = () => openRunOutputDirectory(instance.lastRunOutDir);
        const outInput = outBox.querySelector('input');
        outInput.value = instance.outDir || instance.lastRunOutDir || '';
        outInput.oninput = (e) => { instance.outDir = e.target.value.trim(); };
        outInput.ondragover = e => { e.preventDefault(); outInput.style.borderColor = '#2196F3'; outInput.style.background = '#e3f2fd'; };
        outInput.ondragleave = () => { outInput.style.borderColor = ''; outInput.style.background = ''; };
        outInput.ondrop = e => {
            e.preventDefault();
            outInput.style.borderColor = ''; outInput.style.background = '';
            const file = e.dataTransfer.files[0];
            if (!file) return;
            instance.outDir = file.path;
            e.target.value = instance.outDir;
            log(`[USER] Set output: ${instance.outDir}`);
        };
        container.appendChild(outBox);
    }

    // ==========================================
    // 6. Run button — only sends visible params
    // ==========================================
    const btn = document.createElement('button'); btn.className = 'btn-run';
    btn.innerText = p.run_mode === 'native_gui'
        ? (currentLang === 'zh' ? '启动程序' : 'Launch')
        : t('start_analysis');
    const resumeBtn = document.createElement('button');
    resumeBtn.className = 'btn-run';
    resumeBtn.style.cssText = 'display:none;margin-top:8px;background:linear-gradient(135deg,#ef6c00,#e65100);';
    let _resumableRunId = null;

    const executeLinuxRun = async (resumeRunId = null) => {
        if (_tabRunState.has(instance.id) || btn.disabled) return;
        const isNativeGui = p.run_mode === 'native_gui';
        const origText = btn.innerText;
        resumeBtn.disabled = true;

        log(`[USER] Analysis ${resumeRunId ? 'resumed' : 'started'} for: ${getPluginText(p.name)}`);
        const clientRunId = 'run-' + Date.now() + '-' + Math.floor(Math.random()*100000);
        startRunLogStream(clientRunId, instance.id);
        _tabRunState.set(instance.id, { runId: clientRunId, btnEl: btn, origText, type: 'linux', stopping: false });
        if (isNativeGui) {
            btn.disabled = true;
            btn.innerHTML = '<i class="fas fa-spinner fa-spin" style="margin-right:6px;"></i>' + (currentLang === 'zh' ? '启动中...' : 'Launching...');
            btn.style.opacity = '0.7';
        } else {
            _setRunButtonState(btn, 'running', origText, false);
        }

        try {
            const params = {};
            const _visibleFileParams = [];  // 前端明确告知后端哪些 file 参数当前可见
            p.parameters.forEach(pm => {
                // Skip UI-only meta types
                if (pm.type === 'group_header' || pm.type === 'button') return;
                // Skip dynamically hidden params (showWhen 联动隐藏)
                if (pm.showWhen) {
                    const wrapper = paramsBox.querySelector(`[data-dyn-param-id="${pm.id}"]`);
                    if (wrapper && wrapper.dataset.dynVisible === '0') return;
                }
                // Track visible file params
                if (pm.type === 'file') _visibleFileParams.push(pm.id);
                // Collect value from state
                if (pm.type === 'file')          params[pm.id] = instance.fileLists[pm.id];
                else if (pm.type === 'checkbox') params[pm.id] = S[pm.id] ? (pm.value || pm.true_value || 'true') : (pm.false_value !== undefined ? pm.false_value : 'false');
                else if (pm.type === 'checkbox_group') params[pm.id] = S[pm.id] !== undefined ? String(S[pm.id]) : '';
                else if (pm.type === 'tag_select') params[pm.id] = Array.isArray(S[pm.id]) ? S[pm.id].join(',') : (S[pm.id] !== undefined ? String(S[pm.id]) : '');
                else                             params[pm.id] = S[pm.id];
            });

            const effectiveOutDir = resumeRunId ? (instance.lastRunOutDir || instance.outDir) : instance.outDir;
            const payload = { pluginId: p.id, params, outDir: effectiveOutDir, _visibleFileParams, clientRunId };
            if (resumeRunId) {
                payload.resumeFromRunId = resumeRunId;
                payload.skipCompleted = true;
            }
            if (instance.threads && Number(instance.threads) > 0) payload.threads = Number(instance.threads);

            const resp = await post('/run-plugin', payload);
            if (resp && resp.outDir) {
                instance.lastRunOutDir = resp.outDir;
                const outInput = container.querySelector('.plugin-output-dir-input');
                if (outInput && !instance.outDir) outInput.value = resp.outDir;
            }

            if (resp && resp.canResume && resp.runId) {
                _resumableRunId = resp.runId;
                const doneCount = Number(resp.completed || 0);
                const totalCount = Number(resp.total || 0);
                resumeBtn.innerHTML = `<i class="fas fa-redo" style="margin-right:6px;"></i>` + (
                    currentLang === 'zh'
                        ? `断点续跑未完成样本 (已完成 ${doneCount}/${totalCount})`
                        : `Resume Unfinished Samples (${doneCount}/${totalCount} done)`
                );
                resumeBtn.style.display = '';
            } else {
                _resumableRunId = null;
                resumeBtn.style.display = 'none';
            }

            if (resp && resp.status === 'success') {
                if (p.run_mode === 'native_gui') {
                    log(`[SYSTEM] ✅ ${getPluginText(p.name)} 已启动。`);
                } else {
                    log(`[SYSTEM] ✅ ${getPluginText(p.name)} completed successfully.`);
                }
            } else if (resp && resp.status === 'cancelled') {
                const stopMsg = resp.message || (currentLang === 'zh' ? '任务已停止，后续样本不再执行' : 'Task stopped; remaining samples skipped');
                log(`[SYSTEM] ⏹ ${getPluginText(p.name)}: ${stopMsg}`);
            } else if (resp && resp.error_type === 'docker_pull_failed') {
                const imgName = resp.docker_image || '';
                log(`[ERROR] ❌ Docker image pull failed: ${imgName}`);
                showDockerPullFailedDialog(imgName);
            } else {
                const errMsg = (resp && resp.message) ? resp.message : (currentLang === 'zh' ? '运行失败（未知错误）' : 'Run failed (unknown error)');
                log(`[ERROR] ❌ ${getPluginText(p.name)} failed: ${errMsg}`);
                await _showInlineAlert((currentLang === 'zh' ? '运行失败: ' : 'Run failed: ') + errMsg);
            }
        } catch (e) {
            log(`[ERROR] ❌ Exception: ${e}`);
            await _showInlineAlert((currentLang === 'zh' ? '运行异常: ' : 'Run error: ') + e);
        } finally {
            finishRunLogStream(clientRunId);
            _tabRunState.delete(instance.id);
            resumeBtn.disabled = false;
            _setRunButtonState(btn, 'idle', origText, false);
        }
    };
    btn.onclick = () => {
        if (_tabRunState.has(instance.id)) {
            if (p.run_mode !== 'native_gui') {
                return _stopActiveTabRun(instance.id, log);
            }
            return;
        }
        return executeLinuxRun(null);
    };
    resumeBtn.onclick = () => {
        if (_resumableRunId) executeLinuxRun(_resumableRunId);
    };
    container.appendChild(btn);
    container.appendChild(resumeBtn);

    // ==========================================
    // 7. Log area
    // ==========================================
    const logContainer = document.createElement('div'); logContainer.className = 'local-log-container';
    logContainer.innerHTML = `<div class="local-log-header"><i class="fas fa-terminal"></i> ${t('log-header')}</div>`;
    const logBox = document.createElement('div'); logBox.className = 'local-log-box';
    logContainer.appendChild(logBox); instance.logUI = logBox; container.appendChild(logContainer);
}

// 辅助逻辑
function autoGroupReplicates(fileList) {
    const groups = {};
    const result = [];
    fileList.sort();
    fileList.forEach(f => {
        let name = path.basename(f);
        while (/\.(bam|sam|fq|fastq|gz|zip|tar|clean|sorted|trimmed)$/i.test(name)) name = name.replace(/\.(bam|sam|fq|fastq|gz|zip|tar|clean|sorted|trimmed)$/i, "");
        name = name.replace(/([_\.-](rep|r)?\d+)$/i, "");
        name = name.replace(/\d+$/, "");
        if (!groups[name]) groups[name] = [];
        groups[name].push(f);
    });
    for (const [name, files] of Object.entries(groups)) {
        if (files.length > 1) { files.sort(); result.push(files); } else { result.push(files[0]); }
    }
    return result;
}

function autoPairFiles(fileList) {
    fileList.sort(); 
    const result = [];
    const usedIndices = new Set();
    for (let i = 0; i < fileList.length; i++) {
        if (usedIndices.has(i)) continue;
        const f1 = fileList[i];
        const match = f1.match(/^(.*)(_1|_R1|\.1)(\..+)$/);
        if (match) {
            const prefix = match[1];
            const separator = match[2]; 
            const suffix = match[3];
            const expectedR2Sep = separator.replace('1', '2'); 
            const expectedR2 = prefix + expectedR2Sep + suffix;
            const r2Index = fileList.findIndex((f, idx) => !usedIndices.has(idx) && f === expectedR2);
            if (r2Index !== -1) {
                result.push([f1, fileList[r2Index]]);
                usedIndices.add(r2Index);
            } else { result.push(f1); }
        } else { result.push(f1); }
        usedIndices.add(i);
    }
    return result;
}

function isFileGroupingEnabled(param) {
    return !!(param && param.file_grouping === true);
}

function fileGroupingStem(filePath) {
    let name = path.basename(filePath || '');
    name = name.replace(/\.gz$/i, '');
    name = name.replace(/\.[^.]+$/i, '');
    return name;
}

function fileGroupingBase(filePath) {
    let stem = fileGroupingStem(filePath);
    stem = stem.replace(/[._-](bed|cds|pep|protein|proteins|genome|genes|gene|sequence|sequences|annotation|annotations|clean|trimmed|sorted)$/i, '');
    stem = stem.replace(/[._-](r?[12]|rep\d+)$/i, '');
    return stem;
}

function normalizeGroupingToken(value) {
    const stem = String(value || '');
    try {
        return stem.normalize('NFKC').toLocaleLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
    } catch (e) {
        return stem.toLowerCase().replace(/[^a-z0-9]/g, '');
    }
}

function fileGroupingKey(filePath) {
    return normalizeGroupingToken(fileGroupingBase(filePath));
}

function fileGroupFileType(file) {
    const name = path.basename(file || '').replace(/\.gz$/i, '');
    if (/\.bed$/i.test(name)) return 'BED';
    if (/\.(cds|pep|fa|fasta|faa|fna|ffn|fas)$/i.test(name)) return 'FASTA';
    if (/\.(fq|fastq)$/i.test(name)) return 'FASTQ';
    const match = name.match(/\.([^.]+)$/);
    return match ? match[1].toUpperCase() : 'FILE';
}

function fileGroupTypeRank(type) {
    const preferred = ['BED', 'FASTA', 'FASTQ', 'BAM', 'SAM'];
    const index = preferred.indexOf(type);
    return index === -1 ? preferred.length : index;
}

function groupingNameSimilarity(left, right) {
    const a = normalizeGroupingToken(left);
    const b = normalizeGroupingToken(right);
    if (!a || !b) return 0;
    if (a === b) return 1;
    if (a.length < 2 || b.length < 2) return 0;

    const counts = value => {
        const result = new Map();
        for (let i = 0; i < value.length - 1; i++) {
            const pair = value.slice(i, i + 2);
            result.set(pair, (result.get(pair) || 0) + 1);
        }
        return result;
    };
    const aPairs = counts(a);
    const bPairs = counts(b);
    let overlap = 0;
    aPairs.forEach((count, pair) => { overlap += Math.min(count, bPairs.get(pair) || 0); });
    return (2 * overlap) / ((a.length - 1) + (b.length - 1));
}

function fileGroupingRelationStem(filePath) {
    // Processing qualifiers are not member names. Keeping this list generic
    // lets any relationship-file format participate without extension rules.
    return fileGroupingStem(filePath).replace(/\.(lifted|simple|filtered|merged|combined)$/i, '');
}

function autoGroupRelationshipFiles(fileList) {
    const ordered = Array.from(new Set((fileList || []).filter(Boolean)));
    if (ordered.length < 3) return null;

    const info = ordered.map((file, index) => ({
        file,
        index,
        type: fileGroupFileType(file),
        prefix: fileGroupingStem(file)
    }));
    const groups = [];
    const relationshipFiles = new Set();
    const memberFiles = new Set();

    info.forEach(relation => {
        const relationPrefix = fileGroupingRelationStem(relation.file);
        const relationNormalized = normalizeGroupingToken(relationPrefix);
        let best = null;
        const memberTypes = Array.from(new Set(info
            .filter(item => item.file !== relation.file && item.type !== relation.type)
            .map(item => item.type)));

        memberTypes.forEach(memberType => {
            const members = info.filter(item => item.type === memberType && item.file !== relation.file);
            for (let i = 0; i < members.length; i++) {
                for (let j = 0; j < members.length; j++) {
                    if (i === j) continue;
                    const rawPair = `${members[i].prefix}.${members[j].prefix}`;
                    const normalizedPair = normalizeGroupingToken(`${members[i].prefix}${members[j].prefix}`);
                    const rawExact = rawPair.toLocaleLowerCase() === relationPrefix.toLocaleLowerCase();
                    const normalizedExact = normalizedPair === relationNormalized;
                    const score = rawExact ? 3 : (normalizedExact ? 2 : groupingNameSimilarity(relationNormalized, normalizedPair));
                    if (!best || score > best.score) best = { first: members[i], second: members[j], score };
                }
            }
        });

        // Exact names always group. Fuzzy grouping requires strong evidence so
        // ordinary one-to-one groups are not folded accidentally.
        if (!best || best.score < 0.72) return;
        relationshipFiles.add(relation.file);
        memberFiles.add(best.first.file);
        memberFiles.add(best.second.file);
        groups.push({ index: relation.index, files: [relation.file, best.first.file, best.second.file] });
    });

    if (groups.length === 0) return null;
    info.forEach(item => {
        if (!relationshipFiles.has(item.file) && !memberFiles.has(item.file)) {
            groups.push({ index: item.index, files: item.file });
        }
    });
    groups.sort((a, b) => a.index - b.index);
    return groups.map(group => group.files);
}

function autoGroupFiles(fileList, param = null) {
    const ordered = Array.from(new Set((fileList || []).filter(Boolean)));
    const configuredGroupSize = Number(param && param.file_group_size);
    const maxGroupSize = Number.isInteger(configuredGroupSize) && configuredGroupSize > 1
        ? configuredGroupSize
        : Number.POSITIVE_INFINITY;
    // Relationship inputs such as A.B.anchors + A.bed + B.bed need a
    // three-file group. Only plugins that explicitly request this mode may use
    // it; ordinary BED + FASTA grouping must remain prefix-based.
    if (param && param.file_grouping_mode === 'relationship') {
        const relationshipGroups = autoGroupRelationshipFiles(ordered);
        if (relationshipGroups) return relationshipGroups;
    }

    const groups = [];

    ordered.forEach((file, index) => {
        const key = fileGroupingKey(file);
        const matches = groups.filter(group =>
            key && group.key === key && group.files.length < maxGroupSize
        );

        if (matches.length === 1) {
            matches[0].files.push(file);
            if (/\.bed(?:\.gz)?$/i.test(path.basename(file || ''))) matches[0].anchorIndex = index;
        } else {
            groups.push({
                key,
                files: [file],
                firstIndex: index,
                anchorIndex: /\.bed(?:\.gz)?$/i.test(path.basename(file || '')) ? index : Number.POSITIVE_INFINITY
            });
        }
    });

    groups.sort((a, b) => {
        const aOrder = Number.isFinite(a.anchorIndex) ? a.anchorIndex : a.firstIndex;
        const bOrder = Number.isFinite(b.anchorIndex) ? b.anchorIndex : b.firstIndex;
        return aOrder - bOrder;
    });
    return groups.map(group => {
        const files = group.files.slice().sort((a, b) => fileGroupTypeRank(fileGroupFileType(a)) - fileGroupTypeRank(fileGroupFileType(b)));
        return files.length > 1 ? files : files[0];
    });
}

function fileGroupDisplayName(files) {
    const group = Array.isArray(files) ? files : [files];
    if (group.length >= 3) {
        return fileGroupingRelationStem(group[0]) || (currentLang === 'zh' ? '未命名组' : 'Unnamed group');
    }
    const bed = group.find(f => /\.bed(?:\.gz)?$/i.test(path.basename(f || '')));
    // For BED-led groups, everything before the final .bed is the visible
    // prefix. Do not strip meaningful dotted segments such as `.v2.1.gene`.
    const displayName = bed ? fileGroupingStem(bed) : fileGroupingBase(group[0] || '');
    return displayName || (currentLang === 'zh' ? '未命名组' : 'Unnamed group');
}

function fileGroupTypeLabel(files) {
    const group = Array.isArray(files) ? files : [files];
    const types = [];
    group.forEach(file => {
        const type = fileGroupFileType(file);
        if (!types.includes(type)) types.push(type);
    });
    return types.join(' + ');
}

function removeFileGroupAt(list, index, rawPool) {
    const removed = list.splice(index, 1)[0];
    const removedFiles = Array.isArray(removed) ? removed : [removed];
    const stillReferenced = new Set();
    list.forEach(item => (Array.isArray(item) ? item : [item]).forEach(file => stillReferenced.add(file)));
    removedFiles.forEach(file => {
        if (!stillReferenced.has(file) && rawPool && typeof rawPool.delete === 'function') rawPool.delete(file);
    });
}

function updateChips(inst, p, div) {
    const list = inst.fileLists[p.id];
    div.innerHTML = '';
    const allowMulti = p.allow_multiple !== false;
    
    if (!list || list.length === 0) { 
        div.innerText = t('drag_file_hint');
        return; 
    }
    
    list.forEach((item, index) => {
        const chip = document.createElement('div');
        const bindChipReorder = () => {
            if (!allowMulti || list.length <= 1) return;
            chip.draggable = true;
            chip.classList.add('file-chip-draggable');
            chip.title = (chip.title ? chip.title + '\n' : '') + (currentLang === 'zh' ? '拖动可调整文件顺序' : 'Drag to reorder files');
            chip.addEventListener('click', e => e.stopPropagation());
            chip.addEventListener('dragstart', e => {
                e.stopPropagation();
                chip.classList.add('file-chip-dragging');
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/x-primigenius-file-index', String(index));
            });
            chip.addEventListener('dragend', e => {
                e.stopPropagation();
                chip.classList.remove('file-chip-dragging');
                div.querySelectorAll('.file-chip-drag-over').forEach(el => el.classList.remove('file-chip-drag-over'));
            });
            chip.addEventListener('dragover', e => {
                if (!Array.from(e.dataTransfer.types || []).includes('text/x-primigenius-file-index')) return;
                e.preventDefault();
                e.stopPropagation();
                e.dataTransfer.dropEffect = 'move';
                chip.classList.add('file-chip-drag-over');
            });
            chip.addEventListener('dragleave', e => {
                e.stopPropagation();
                chip.classList.remove('file-chip-drag-over');
            });
            chip.addEventListener('drop', e => {
                if (!Array.from(e.dataTransfer.types || []).includes('text/x-primigenius-file-index')) return;
                e.preventDefault();
                e.stopPropagation();
                chip.classList.remove('file-chip-drag-over');
                const from = Number(e.dataTransfer.getData('text/x-primigenius-file-index'));
                const to = index;
                const current = inst.fileLists[p.id] || [];
                if (!Number.isInteger(from) || from < 0 || from >= current.length || from === to) return;
                const moved = current.splice(from, 1)[0];
                current.splice(to, 0, moved);
                inst.fileLists[p.id] = current;
                updateChips(inst, p, div);
                if (inst.state) inst.state[p.id] = current;
                if (typeof stateChanged === 'function') stateChanged();
            });
        };
        if (Array.isArray(item)) {
            const isRepGroup = p.group_replicates === true;
            const isFileGroup = isFileGroupingEnabled(p);
            const badgeColorBg = isFileGroup ? '#ede7f6' : (isRepGroup ? '#e3f2fd' : '#c8e6c9');
            const badgeColorText = isFileGroup ? '#5e35b1' : (isRepGroup ? '#1565c0' : '#256029');
            const badgeBorder = isFileGroup ? '#d1c4e9' : (isRepGroup ? '#bbdefb' : '#a5d6a7');
            const badgeLabel = isFileGroup ? 'G' : (isRepGroup ? 'REP' : 'PE');
            const iconClass = isFileGroup ? 'fa-link' : (isRepGroup ? 'fa-layer-group' : 'fa-link');
            
            const n1 = path.basename(item[0]);
            let sampleName = n1.replace(/(_1|_R1|\.1)\..+$/, ""); 
            
            if (isFileGroup) {
                sampleName = fileGroupDisplayName(item);
            } else if (isRepGroup) {
                 let tempName = n1;
                 while (/\.(bam|sam|fq|fastq|gz|zip|tar|clean|sorted|trimmed)$/i.test(tempName)) tempName = tempName.replace(/\.(bam|sam|fq|fastq|gz|zip|tar|clean|sorted|trimmed)$/i, "");
                 tempName = tempName.replace(/([_\.-](rep|r)?\d+)$/i, "");
                 sampleName = tempName.replace(/\d+$/, "");
            }

            chip.className = isFileGroup ? 'file-chip paired grouped-files' : 'file-chip paired';
            chip.style.display = 'flex'; chip.style.alignItems = 'stretch'; 
            const badgeHtml = `<div style="display:flex; flex-direction:column; justify-content:center; align-items:center; background:${badgeColorBg}; color:${badgeColorText}; padding:0 10px; border-radius:4px 0 0 4px; border-right:1px solid ${badgeBorder}; min-width:40px;"><i class="fas ${iconClass}" style="font-size:14px; margin-bottom:2px;"></i><span style="font-weight:bold; font-size:10px;">${badgeLabel}</span></div>`;
            const groupType = isFileGroup ? `<span style="font-size:10px; color:#7e57c2; margin-left:5px;">${fileGroupTypeLabel(item)}</span>` : '';
            const contentHtml = `<div style="flex:1; padding:6px 10px; display:flex; flex-direction:column; justify-content:center; overflow:hidden;"><div style="font-weight:bold; color:${badgeColorText}; font-size:13px; margin-bottom:2px;">${sampleName} <span style="font-size:10px; color:#999; margin-left:5px;">(${item.length} files)</span>${groupType}</div><div style="font-size:11px; color:#555; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;" title="${item.map(f=>path.basename(f)).join(', ')}">${item.map(f=>path.basename(f)).join(', ')}</div></div>`;
            chip.innerHTML = `${badgeHtml}${contentHtml}<div class="del-btn" style="display:flex; align-items:center; padding:0 10px; color:#ef5350; cursor:pointer; font-size:18px;">×</div>`;
            chip.style.padding = '0';
            
            chip.querySelector('.del-btn').onclick = (e) => {
                e.stopPropagation();
                removeFileGroupAt(inst.fileLists[p.id], index, inst.rawFilePool[p.id]);
                updateChips(inst, p, div);
            };
        } else {
            chip.className = 'file-chip';
            const displayName = path.basename(item);
            // Only show SE badge when the plugin parameter has is_paired annotation
            if (p.is_paired) {
                chip.innerHTML = `<span class="tag-badge se">SE</span><span class="filename">${displayName}</span><span class="del-btn">×</span>`;
            } else {
                chip.innerHTML = `<span class="filename">${displayName}</span><span class="del-btn">×</span>`;
            }
            
            chip.querySelector('.del-btn').onclick = (e) => {
                e.stopPropagation();
                inst.fileLists[p.id].splice(index, 1);
                inst.rawFilePool[p.id].delete(item);
                updateChips(inst, p, div);
            };
        }
        chip.insertBefore(createFilePreviewEye(item), chip.querySelector('.del-btn'));
        bindChipReorder();
        div.appendChild(chip);
    });
}

async function post(url, d, timeoutMs) {
    let timeoutId = null;
    try {
        await backendReadyPromise;
        // timeoutMs === 0 means no timeout (indefinite wait for long-running containers)
        const hasTimeout = typeof timeoutMs === 'number' && timeoutMs > 0;
        const controller = hasTimeout ? new AbortController() : null;
        timeoutId = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
        const base = String(url || '').startsWith('/podman') ? AUX_API_BASE : API_BASE;
        const res = await fetch(`${base}${url}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(d),
            cache: 'no-store',
            signal: controller ? controller.signal : undefined
        });
        if (!res.ok) {
            const txt = await res.text().catch(()=>'<no-body>');
            const msg = `[ERROR] HTTP ${res.status} ${url} -> ${txt}`;
            log(msg);
            console.error(msg, txt);
            return { status: 'error', message: msg };
        }
        const j = await res.json();
        if (j && j.status === 'error' && j.message) {
            log(`[ERROR] ${url} -> ${j.message}`);
        }
        return j;
    } catch (e) {
        const isTimeout = e && e.name === 'AbortError';
        const msg = isTimeout ? `Request timed out after ${timeoutMs}ms` : `[ERROR] Network request failed: ${url} -> ${e}`;
        log(msg);
        console.error(msg, e);
        return { status: 'error', message: isTimeout ? (currentLang === 'zh' ? '请求超时，请稍后重试' : 'Request timed out, please retry') : String(e) };
    } finally { if (timeoutId) clearTimeout(timeoutId); }
}

async function initWelcomeGithubStar() {
    const card = document.getElementById('welcome-github-star');
    const count = document.getElementById('welcome-github-star-count');
    if (!card || !count) return;
    card.addEventListener('click', (event) => {
        event.preventDefault();
        require('electron').shell.openExternal(card.href).catch(error => {
            console.warn('[GitHub Star] Could not open browser:', error);
        });
    });

    try {
        const response = await _ghFetch('https://api.github.com/repos/jianbai-design/PrimiGenius', {
            headers: { Accept: 'application/vnd.github+json' },
            credentials: 'omit'
        }, { timeoutMs: 5000, noRetry: true });
        if (!response.ok) return;
        const data = await response.json();
        if (Number.isSafeInteger(data.stargazers_count) && data.stargazers_count >= 0) {
            count.textContent = data.stargazers_count.toLocaleString('en-US');
            count.hidden = false;
        }
    } catch (error) {
        // The link remains usable when GitHub is unavailable or rate-limited.
    }
}

// Apply initial language to replace static text in HTML (ensure labels reflect `currentLang`)
if (!window.__editorStandalone) {
    // === 全局拖放保护：防止 Electron 窗口在拖入文件时导航离开 ===
    document.addEventListener('dragover', (e) => {
        e.preventDefault();
    });
    document.addEventListener('drop', (e) => {
        e.preventDefault();
    });

    // Clear stale dialog state before initializing the main window.
    document.querySelectorAll('[inert]').forEach(el => el.removeAttribute('inert'));
    document.querySelectorAll('[aria-hidden="true"]').forEach(el => el.removeAttribute('aria-hidden'));
    // 移除任何残留的 <dialog> 元素
    document.querySelectorAll('dialog[open]').forEach(d => { try { d.close(); } catch(e){} try { d.remove(); } catch(e){} });

    // Normal main window mode
    openWelcomeTab();
    updateLanguage(currentLang);
    if (_menuMarketplace) {
        marketplaceReviewNotice = marketplace.watchReviews({ ipc: ipcRenderer, button: _menuMarketplace, language: () => currentLang,
            prepareSession: async () => { await _ghRestoreSharedSession(); await _ghSyncMarketSession().catch(() => {}); },
            openReviews: () => { _menuMarketplace.click(); tabs['sys-marketplace']?.showReviews(); } });
        window.addEventListener('beforeunload', () => marketplaceReviewNotice?.dispose(), { once: true });
    }
    initWelcomeGithubStar();
    init();

    // Restore focus for text inputs without changing select behavior.
    document.addEventListener('pointerdown', (e) => {
        const target = e.target;
        if (!target || !target.tagName) return;
        const tag = target.tagName;
        const isTextEntry = tag === 'TEXTAREA'
            || (tag === 'INPUT' && !['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit'].includes((target.type || '').toLowerCase()))
            || (target.matches && target.matches('[contenteditable="true"]'));

        if (!isTextEntry) return;

        scheduleWebContentsFocusRestore('global-pointerdown-text');

        let el = target;
        while (el && el !== document.body) {
            if (el.hasAttribute('inert')) el.removeAttribute('inert');
            if (el.hasAttribute('aria-hidden')) el.removeAttribute('aria-hidden');
            el = el.parentElement;
        }

        // 在 pointerdown 完成后做一次聚焦确认
        requestAnimationFrame(() => {
            if (document.activeElement !== target && target.isConnected && !target.disabled) {
                try { target.focus(); } catch (err) {}
            }
        });
    }, true);

    // Listen for editor window closed events from main process
    ipcRenderer.on('editor-window-closed', (event, sessionKey) => {
        // Clean up the session from any active instance that owns it
        // (Sessions are tracked per-instance, broadcast to all)
        window.__editorSessionCleanup && window.__editorSessionCleanup(sessionKey);
    });
} else {
    // ================================================================
    // Standalone Editor Window mode — bootstrapped via IPC
    // ================================================================
    function initStandaloneEditor({ sessionKey, filename, sourcePath, svgText, lang }) {
        currentLang = lang || 'zh';
        _bootstrapStandaloneEditor(filename, svgText, sessionKey, sourcePath);
    }
    const requestEditorClose = () => window.__standaloneEditorClose?.();
    ipcRenderer.on('init-editor', (_event, init) => initStandaloneEditor(init));
    ipcRenderer.on('editor-request-close', requestEditorClose);

    ipcRenderer.on('update-svg', (event, svgText, sourcePath) => {
        if (window.__standaloneEditorUpdate) {
            window.__standaloneEditorUpdate(svgText, sourcePath);
        }
    });

    ipcRenderer.on('update-lang', (event, lang) => {
        currentLang = lang;
        // Update toolbar text in standalone editor
        const overlay = document.querySelector('.r-vector-editor-overlay');
        if (overlay) {
            const titleSpan = overlay.querySelector('.r-ve-title');
            if (titleSpan) {
                const fname = titleSpan.textContent.replace(/.*—\s*/, '').replace(/\s*●\s*LIVE\s*$/, '').trim();
                titleSpan.innerHTML = `<i class="fas fa-key" style="color:#2e7d32;"></i> ${lang==='zh'?'矢量编辑器':'Vector Editor'} — ${fname} <span class="r-ve-live-badge">● LIVE</span>`;
            }
            const exportBtn = overlay.querySelector('.r-ve-export-unified-btn');
            if (exportBtn) exportBtn.innerHTML = `<i class="fas fa-file-export"></i> ${lang==='zh'?'导出':'Export'}`;
            // Update props bar labels
            const labels = overlay.querySelectorAll('.r-ve-props-bar > label');
            const labelTexts = lang==='zh' ? ['填充','描边','线宽','不透明度','字号','字体'] : ['Fill','Stroke','Width','Opacity','Size','Font'];
            labels.forEach((lbl, i) => { if (labelTexts[i]) lbl.textContent = labelTexts[i] + ':'; });
        }
    });
}

// ================================================================
// Standalone editor bootstrap — reuses the real openVectorEditor
// by calling renderRPanelUI in standalone mode
// ================================================================
function _bootstrapStandaloneEditor(filename, svgText, sessionKey, sourcePath = '') {
    // Create a fake instance with standalone flag
    const fakeInstance = {
        config: { id: 'standalone-editor', name: filename, parameters: [], packages: [] },
        __standaloneMode: true,
        __standaloneFilename: filename,
        _liveEditorSessions: new Map(),
        outDir: ''
    };

    // Create a fake container (renderRPanelUI skips DOM setup in standalone mode)
    const fakeContainer = document.createElement('div');

    // Call renderRPanelUI which, in standalone mode, exposes openVectorEditor on the instance
    renderRPanelUI(fakeInstance, fakeContainer);

    // Now call the exposed openVectorEditor to create the editor UI
    const fakeFile = { name: filename, path: sourcePath, ext: '.svg' };
    const update = (newSvgText, newSourcePath) => {
        const session = fakeInstance._liveEditorSessions.get(sessionKey);
        if (session?.updateFn) session.updateFn(newSvgText, newSourcePath);
    };
    fakeInstance.__openVectorEditor(fakeFile, {
        sessionKey: sessionKey,
        liveMode: true,
        initialSvgText: svgText,
        onClose: () => { if (window.__standaloneEditorUpdate === update) window.__standaloneEditorUpdate = null; }
    });

    // Set up the update hook for live re-rendering via IPC
    window.__standaloneEditorUpdate = update;
}

// ==========================================
// 全局右键菜单 & 内置浏览器
// ==========================================
(function() {
    // --- 全局右键菜单 ---
    let _globalCtxEl = null;
    function hideGlobalCtx() {
        if (_globalCtxEl) { _globalCtxEl.remove(); _globalCtxEl = null; }
        // Reset right-click state on menus
        if (menuLinux) menuLinux._isRightClickedOpen = false;
        if (menuR) menuR._isRightClickedOpen = false;
    }
    document.addEventListener('click', hideGlobalCtx);
    document.addEventListener('contextmenu', function(e) {
        // 不拦截已有的插件右键菜单目标
        if (e.target.closest('#context-menu') || e.target.closest('.global-ctx-menu') || e.target.closest('.r-vector-editor-overlay')) return;
        // 不拦截 input/textarea/select 的原生右键（保留浏览器默认行为也可，但我们自定义）
        e.preventDefault();
        
        // 检查是否在 Linux/R 菜单内右键（在隐藏之前检查）
        const menuLinux = document.getElementById('menu-linux');
        const menuR = document.getElementById('menu-r');
        const linuxDropdown = document.getElementById('linux-menu-root');
        const rDropdown = document.getElementById('r-menu-root');
        const isInMenu = (menuLinux && menuLinux.contains(e.target)) || 
                        (menuR && menuR.contains(e.target)) ||
                        (linuxDropdown && linuxDropdown.contains(e.target)) ||
                        (rDropdown && rDropdown.contains(e.target));
        
        // 保存当前菜单状态
        const wasLinuxRightClickedOpen = menuLinux && menuLinux._isRightClickedOpen;
        const wasRRightClickedOpen = menuR && menuR._isRightClickedOpen;
        
        // 每次都先隐藏所有右键菜单
        hideGlobalCtx();
        const pluginCtx = document.getElementById('context-menu');
        if (pluginCtx) pluginCtx.style.display = 'none';
        
        if (!isInMenu) {
            // 隐藏 Linux/R 菜单
            if (menuLinux) {
                menuLinux.classList.remove('menu-active');
                menuLinux._isClickedOpen = false;
                menuLinux._isRightClickedOpen = false;
            }
            if (menuR) {
                menuR.classList.remove('menu-active');
                menuR._isClickedOpen = false;
                menuR._isRightClickedOpen = false;
            }
        } else {
            // 在菜单内右键，保持菜单打开，恢复状态
            if (menuLinux && menuLinux.contains(e.target)) {
                menuLinux.classList.add('menu-active');
                menuLinux._isRightClickedOpen = true;
            }
            if (menuR && menuR.contains(e.target)) {
                menuR.classList.add('menu-active');
                menuR._isRightClickedOpen = true;
            }
        }

        const sel = window.getSelection();
        const selectedText = sel ? sel.toString().trim() : '';

        const zh = (typeof currentLang !== 'undefined' && currentLang === 'zh');
        const menu = document.createElement('div');
        menu.className = 'global-ctx-menu';

        // 复制
        const copyItem = document.createElement('div');
        copyItem.className = 'global-ctx-item';
        copyItem.innerHTML = `<i class="fas fa-copy"></i> ${zh ? '复制' : 'Copy'}`;
        copyItem.onclick = () => { document.execCommand('copy'); hideGlobalCtx(); };
        menu.appendChild(copyItem);

        // 粘贴
        const pasteItem = document.createElement('div');
        pasteItem.className = 'global-ctx-item';
        pasteItem.innerHTML = `<i class="fas fa-paste"></i> ${zh ? '粘贴' : 'Paste'}`;
        pasteItem.onclick = () => { document.execCommand('paste'); hideGlobalCtx(); };
        menu.appendChild(pasteItem);

        const isBlankTabBar = !!e.target.closest('#tab-bar-container') && !e.target.closest('.tab, .tab-group-chip');
        if (isBlankTabBar) {
            menu.appendChild(Object.assign(document.createElement('div'), { className: 'global-ctx-sep' }));
            const clearTabsItem = document.createElement('div');
            clearTabsItem.className = 'global-ctx-item';
            clearTabsItem.innerHTML = `<i class="fas fa-times-circle"></i> ${zh ? '清除所有标签' : 'Clear all tabs'}`;
            clearTabsItem.onclick = () => {
                _clearAllTabs();
                hideGlobalCtx();
            };
            menu.appendChild(clearTabsItem);
        }

        // 检查是否右键点击了分类项，如果是则添加重命名选项
        const categoryItem = e.target.closest('.category-item');
        if (categoryItem) {
            const catTitleEl = categoryItem.querySelector('.cat-title');
            const originalCatName = catTitleEl ? catTitleEl.textContent.trim() : '';
            
            // 获取当前分类的多语言数据（尝试从插件配置中查找）
            const catNameData = { zh: originalCatName, en: originalCatName };
            // 从所有插件的分类中查找匹配的多语言对象
            for (const p of allPlugins) {
                const cats = Array.isArray(p.category) ? p.category : [p.category];
                for (const c of cats) {
                    if (typeof c === 'object' && c !== null) {
                        const lbl = getCategoryLabel(c);
                        if (lbl === originalCatName) {
                            catNameData.zh = c.zh || c.en || originalCatName;
                            catNameData.en = c.en || c.zh || originalCatName;
                            break;
                        }
                    }
                }
            }
            
            menu.appendChild(Object.assign(document.createElement('div'), { className: 'global-ctx-sep' }));
            
            // 重命名
            const renameItem = document.createElement('div');
            renameItem.className = 'global-ctx-item';
            renameItem.innerHTML = `<i class="fas fa-edit"></i> ${zh ? '重命名' : 'Rename'}`;
            renameItem.onclick = () => {
                hideGlobalCtx();
                // 显示重命名对话框（支持中英文）
                const dlg = document.createElement('dialog');
                dlg.style.cssText = 'padding:0;border:none;border-radius:12px;box-shadow:0 16px 48px rgba(0,0,0,0.2),0 4px 12px rgba(0,0,0,0.1);min-width:380px;';
                dlg.innerHTML = `
                    <div style="padding:16px 20px 10px;font-size:16px;font-weight:700;color:#1976d2;border-bottom:1px solid #eee;display:flex;align-items:center;gap:8px;">
                        <i class="fas fa-edit"></i>
                        ${zh ? '重命名分类' : 'Rename Category'}
                    </div>
                    <div style="padding:16px 20px;line-height:1.8;font-size:14px;color:#333;">
                        <label style="display:block;margin-bottom:8px;font-weight:600;font-size:13px;color:#555;">${zh ? '中文名称' : 'Chinese Name'}</label>
                        <input type="text" class="rename-input-zh" value="${escapeHtml(catNameData.zh)}" 
                            style="width:100%;padding:8px 12px;border:1px solid #ddd;border-radius:4px;font-size:14px;box-sizing:border-box;margin-bottom:12px;"
                            placeholder="${zh ? '输入中文分类名称' : 'Enter Chinese category name'}"
                        />
                        <label style="display:block;margin-bottom:8px;font-weight:600;font-size:13px;color:#555;">${zh ? '英文名称' : 'English Name'}</label>
                        <input type="text" class="rename-input-en" value="${escapeHtml(catNameData.en)}" 
                            style="width:100%;padding:8px 12px;border:1px solid #ddd;border-radius:4px;font-size:14px;box-sizing:border-box;"
                            placeholder="${zh ? '输入英文分类名称' : 'Enter English category name'}"
                        />
                    </div>
                    <div style="padding:10px 20px 16px;display:flex;justify-content:flex-end;gap:10px;">
                        <button class="rename-cancel" style="padding:8px 18px;border-radius:6px;border:1px solid #ccc;background:#f5f5f5;cursor:pointer;font-size:13px;">${zh ? '取消' : 'Cancel'}</button>
                        <button class="rename-confirm" style="padding:8px 18px;border-radius:6px;border:none;background:#1976d2;color:#fff;cursor:pointer;font-size:13px;font-weight:600;">${zh ? '确定' : 'OK'}</button>
                    </div>
                `;
                document.body.appendChild(dlg);
                
                const closeDlg = () => { try{dlg.close();}catch(e){} try{dlg.remove();}catch(e){} };
                dlg.querySelector('.rename-cancel').onclick = closeDlg;
                dlg.querySelector('.rename-confirm').onclick = () => {
                    const newNameZh = dlg.querySelector('.rename-input-zh').value.trim();
                    const newNameEn = dlg.querySelector('.rename-input-en').value.trim();
                    
                    if (!newNameZh || !newNameEn) {
                        alert(zh ? '请输入中文和英文名称' : 'Please enter both Chinese and English names');
                        return;
                    }
                    
                    // 更新分类名称（UI 显示当前语言）
                    const displayName = currentLang === 'zh' ? newNameZh : newNameEn;
                    if (catTitleEl) {
                        catTitleEl.innerHTML = `<i class="fas fa-folder"></i> ${escapeHtml(displayName)}`;
                    }
                    
                    // 更新所有属于该分类的插件的 category 属性
                    const pluginsToUpdate = allPlugins.filter(p => {
                        const cats = Array.isArray(p.category) ? p.category : [p.category];
                        return cats.some(c => getCategoryLabel(c) === originalCatName);
                    });
                    
                    // 创建多语言分类对象
                    const newCategoryObj = { zh: newNameZh, en: newNameEn };
                    
                    pluginsToUpdate.forEach(p => {
                        const cats = Array.isArray(p.category) ? p.category : [p.category];
                        const newCats = cats.map(c => {
                            const lbl = getCategoryLabel(c);
                            if (lbl === originalCatName) {
                                return newCategoryObj;
                            }
                            return c;
                        });
                        p.category = newCats;
                    });
                    
                    // Update dataset.catObj on all matching category DOM elements
                    const newCatObjStr = JSON.stringify(newCategoryObj);
                    document.querySelectorAll('.wf-cat-header, .menu-sub-header').forEach(el => {
                        const elCatObj = el.dataset.catObj;
                        if (elCatObj) {
                            try {
                                const obj = JSON.parse(elCatObj);
                                if (getCategoryLabel(obj) === originalCatName) {
                                    el.dataset.catObj = newCatObjStr;
                                }
                            } catch(e) {}
                        }
                    });
                    
                    // Save renamed categories to plugin config.json files via backend API
                    try {
                        for (const p of pluginsToUpdate) {
                            fetch(API_BASE + '/update-plugin-category', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({
                                    pluginId: p.id,
                                    action: 'rename',
                                    oldLabel: originalCatName,
                                    newCategory: newCategoryObj
                                })
                            }).catch(e => console.warn('Failed to save category rename for', p.id, e));
                        }
                    } catch(e) {}
                    
                    try {
                        localStorage.setItem('primigenius_plugins', JSON.stringify(allPlugins));
                    } catch(e) {
                        console.warn('Failed to save renamed category', e);
                    }
                    
                    log(`[SYSTEM] Category renamed: "${originalCatName}" → "${displayName}" (${newNameZh}/${newNameEn})`);
                    closeDlg();
                    
                    // Reset right-click state
                    const menuLinux = document.getElementById('menu-linux');
                    const menuR = document.getElementById('menu-r');
                    if (menuLinux) menuLinux._isRightClickedOpen = false;
                    if (menuR) menuR._isRightClickedOpen = false;
                };
                dlg.oncancel = e => { e.preventDefault(); closeDlg(); };
                dlg.showModal();
                dlg.querySelector('.rename-input-zh').focus();
                dlg.querySelector('.rename-input-zh').select();
            };
            menu.appendChild(renameItem);
        }

        menu.appendChild(Object.assign(document.createElement('div'), { className: 'global-ctx-sep' }));

        // 打开浏览器
        const browserItem = document.createElement('div');
        browserItem.className = 'global-ctx-item';
        browserItem.innerHTML = `<i class="fas fa-globe"></i> ${zh ? '打开浏览器' : 'Open Browser'}`;
        browserItem.onclick = () => {
            openBrowserTab();
            hideGlobalCtx();
            // Reset right-click state
            const menuLinux = document.getElementById('menu-linux');
            const menuR = document.getElementById('menu-r');
            if (menuLinux) menuLinux._isRightClickedOpen = false;
            if (menuR) menuR._isRightClickedOpen = false;
        };
        menu.appendChild(browserItem);

        // 如果有选中文字，添加"访问"选项
        if (selectedText.length > 0) {
            menu.appendChild(Object.assign(document.createElement('div'), { className: 'global-ctx-sep' }));
            const isUrl = /^https?:\/\//i.test(selectedText) || /^www\./i.test(selectedText);
            const visitLabel = isUrl
                ? (zh ? `访问: ${selectedText.substring(0, 40)}${selectedText.length > 40 ? '...' : ''}` : `Visit: ${selectedText.substring(0, 40)}${selectedText.length > 40 ? '...' : ''}`)
                : (zh ? `搜索: ${selectedText.substring(0, 30)}${selectedText.length > 30 ? '...' : ''}` : `Search: ${selectedText.substring(0, 30)}${selectedText.length > 30 ? '...' : ''}`);
            const visitItem = document.createElement('div');
            visitItem.className = 'global-ctx-item';
            visitItem.innerHTML = `<i class="fas fa-external-link-alt"></i> ${visitLabel}`;
            visitItem.onclick = () => {
                let url;
                if (isUrl) {
                    url = selectedText.startsWith('http') ? selectedText : 'https://' + selectedText;
                } else {
                    url = 'https://www.bing.com/search?q=' + encodeURIComponent(selectedText);
                }
                openBrowserTab(url);
                hideGlobalCtx();
            };
            menu.appendChild(visitItem);
        }

        // 定位菜单
        document.body.appendChild(menu);
        let x = e.clientX, y = e.clientY;
        const mw = menu.offsetWidth, mh = menu.offsetHeight;
        if (x + mw > window.innerWidth) x = window.innerWidth - mw - 4;
        if (y + mh > window.innerHeight) y = window.innerHeight - mh - 4;
        if (x < 0) x = 4;
        if (y < 0) y = 4;
        menu.style.left = x + 'px';
        menu.style.top = y + 'px';
        _globalCtxEl = menu;
    });

    // --- 内置浏览器标签页（按需延迟加载） ---
    let _innerBrowserMod = null;
    function openBrowserTab(initialUrl) {
        if (!_innerBrowserMod) _innerBrowserMod = require('./inner-browser');
        return _innerBrowserMod.openBrowserTab(initialUrl, {
            getLang: () => (typeof currentLang !== 'undefined' ? currentLang : 'zh'),
            tabs,
            createTabFrame,
            showConfirm: _showInlineConfirm,
            escapeHtml,
        });
    }
    // 暴露给外部调用
    window.openBrowserTab = openBrowserTab;
})();
