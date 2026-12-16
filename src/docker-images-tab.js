// ==========================================
// 镜像与容器管理面板 (Lazy-loaded from renderer.js)
// ==========================================
function openDockerImagesTab(opts, ctx = {}) {
    const {
        _showInlineAlert, _showInlineConfirm, _showToast, auxApiUrl, backendReadyPromise, containerStatusLabel, createTabFrame, escapeHtml, getPluginText, imageRefForDockerSearchResult, init, ipcRenderer, openRuntimeStorageDialog, parseDockerImageSearchTarget, post, readStatusJson, runtimeStateLabel, showRImageInstallDialog, statusResources, switchTab, t, tabs, viewStatus
    } = ctx;
    const tabId = 'sys-docker';
    if (tabs[tabId]) { switchTab(tabId); return; }
    createTabFrame(tabId, t('nav-docker'), (contentEl) => {
        tabs[tabId] = { id: tabId, type: 'docker-images' };
        contentEl.innerHTML = `
            <div class="tool-header"><div class="tool-title"><i class="fas fa-cube"></i> ${t('docker-title')}</div></div>
            <div class="docker-panel">
                <div class="docker-info-bar" id="docker-info-bar"></div>
                <div class="docker-section docker-containers-section">
                    <div class="docker-section-header"><i class="fas fa-play-circle"></i> ${ctx.currentLang==='zh'?'运行中容器':'Running Containers'}</div>
                    <div class="docker-container-list" id="docker-container-list">
                        <div class="docker-status"><i class="fas fa-spinner fa-spin"></i> ${t('docker-loading')}</div>
                    </div>
                </div>
                <div class="docker-section">
                    <div class="docker-section-header"><i class="fas fa-hdd"></i> ${ctx.currentLang==='zh'?'本地镜像列表':'Local Images'}</div>
                    <div class="docker-image-list" id="docker-local-list">
                        <div class="docker-status"><i class="fas fa-spinner fa-spin"></i> ${t('docker-loading')}</div>
                    </div>
                </div>
                <div class="docker-section">
                    <div class="docker-section-header"><i class="fas fa-search"></i> ${ctx.currentLang==='zh'?'搜索镜像仓库':'Search Registry'}</div>
                    <div class="docker-search-bar">
                        <input type="text" class="docker-search-input" placeholder="${t('docker-search-placeholder')}">
                        <button class="docker-search-btn"><i class="fas fa-search"></i></button>
                    </div>
                    <div class="docker-search-hint">${t('docker-search-hint')}</div>
                    <div class="docker-search-results" id="docker-search-results"></div>
                </div>
            </div>`;

        const infoBar = contentEl.querySelector('#docker-info-bar');
        const containerList = contentEl.querySelector('#docker-container-list');
        const localList = contentEl.querySelector('#docker-local-list');
        const searchInput = contentEl.querySelector('.docker-search-input');
        const searchBtn = contentEl.querySelector('.docker-search-btn');
        const searchResults = contentEl.querySelector('#docker-search-results');

        const isDockerViewActive = () => contentEl.classList.contains('active');
        const reflowDockerBadges = () => {
            localList.querySelectorAll('.docker-badges-wrap').forEach(wrap => {
                if (wrap.dataset.expanded === '1') return;
                const badges = Array.from(wrap.querySelectorAll('.docker-plugin-badge'));
                const ellipsis = wrap.querySelector('.docker-badges-ellipsis');
                if (!ellipsis || badges.length === 0) return;

                // Reset and calculate based on actual available width.
                badges.forEach(b => b.style.display = '');
                ellipsis.style.display = 'none';
                ellipsis.textContent = ctx.currentLang === 'zh' ? '展开' : 'Expand';
                ellipsis.title = ctx.currentLang === 'zh' ? '展开' : 'Expand';
                wrap.style.flexWrap = 'nowrap';
                wrap.style.overflow = 'hidden';

                const available = wrap.clientWidth;
                if (available <= 0) return;

                const gap = parseFloat(getComputedStyle(wrap).columnGap || getComputedStyle(wrap).gap || '2') || 2;
                const ellipsisReserve = 44;
                let used = 0;
                let overflowIdx = -1;
                for (let i = 0; i < badges.length; i++) {
                    const width = badges[i].offsetWidth;
                    if ((used + width) > (available - ellipsisReserve)) {
                        overflowIdx = i;
                        break;
                    }
                    used += width + gap;
                }

                if (overflowIdx >= 0) {
                    for (let j = overflowIdx; j < badges.length; j++) badges[j].style.display = 'none';
                    ellipsis.style.display = '';
                }
            });
        };
        const resetDockerBadgesLayout = () => {
            localList.querySelectorAll('.docker-badges-wrap').forEach(wrap => {
                wrap.dataset.expanded = '0';
                wrap.style.flexWrap = 'nowrap';
                wrap.style.overflow = 'hidden';
            });
            requestAnimationFrame(reflowDockerBadges);
        };
        contentEl.__dockerReflowBadges = reflowDockerBadges;

        let _cachedDockerInfo = null;
        const _dockerPanelRequestCache = new Map();

        function _dockerTimeoutSignal(timeoutMs) {
            if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
                return AbortSignal.timeout(timeoutMs);
            }
            return undefined;
        }

        function invalidateDockerPanelCache(...keys) {
            if (!keys.length) {
                _dockerPanelRequestCache.clear();
                return;
            }
            keys.forEach(key => _dockerPanelRequestCache.delete(key));
        }

        async function fetchDockerPanelJson(cacheKey, url, ttlMs = 5000, timeoutMs = 8000) {
            const now = Date.now();
            const cached = _dockerPanelRequestCache.get(cacheKey);
            if (cached && cached.data && (now - cached.time < ttlMs)) {
                return cached.data;
            }
            if (cached && cached.promise) {
                return cached.promise;
            }

            const promise = (async () => {
                await backendReadyPromise;
                const targetUrl = /^https?:\/\//i.test(url) ? url : auxApiUrl(url);
                const opts = {};
                const signal = _dockerTimeoutSignal(timeoutMs);
                if (signal) opts.signal = signal;
                const resp = await fetch(targetUrl, opts);
                return await resp.json();
            })()
                .then(data => {
                    if (_dockerPanelRequestCache.get(cacheKey)?.promise === promise) {
                        _dockerPanelRequestCache.set(cacheKey, { data, time: Date.now() });
                    }
                    return data;
                })
                .catch(err => {
                    if (_dockerPanelRequestCache.get(cacheKey)?.promise === promise) {
                        _dockerPanelRequestCache.delete(cacheKey);
                    }
                    throw err;
                });
            _dockerPanelRequestCache.set(cacheKey, { promise, time: now });
            return promise;
        }

        const fetchPodmanInfo = () => fetchDockerPanelJson('podman-info', '/podman/info', 3000, 10000);
        const fetchWslStatus = () => fetchDockerPanelJson('wsl-status', '/podman/wsl-status', 5000, 8000);
        const fetchPodmanConfig = () => fetchDockerPanelJson('podman-config', '/podman/config', 5000, 8000);
        const fetchDockerNetworkProfile = () => fetchDockerPanelJson('network-profile', '/podman/network-profile', 10000, 5000);
        const fetchCustomMirrors = () => fetchDockerPanelJson('custom-mirrors', '/podman/custom-mirrors', 5000, 5000);

        function showDockerLoadingDialog(kind, title, iconClass, opts = {}) {
            document.querySelectorAll(`dialog[data-docker-loading-kind="${kind}"]`).forEach(oldDlg => {
                try { oldDlg.close(); } catch(e) {}
                try { oldDlg.remove(); } catch(e) {}
            });
            let closed = false;
            const minWidth = opts.minWidth || '460px';
            const maxWidth = opts.maxWidth || '620px';
            const dlg = document.createElement('dialog');
            dlg.dataset.dockerLoadingKind = kind;
            dlg.style.cssText = `border:none;border-radius:12px;padding:0;background:#fff;box-shadow:0 8px 32px rgba(0,0,0,0.3);z-index:200000;min-width:${minWidth};max-width:${maxWidth};overflow:hidden;`;
            dlg.innerHTML = `
                <div style="padding:16px 20px 10px;font-size:16px;font-weight:700;color:#333;border-bottom:1px solid #eee;display:flex;align-items:center;gap:8px;">
                    <i class="${iconClass}" style="color:#e65100"></i>
                    ${title}
                    <button class="dlg-close-x" title="Close" style="margin-left:auto;width:34px;height:34px;border:none;border-radius:8px;cursor:pointer;font-size:18px;line-height:1;display:flex;align-items:center;justify-content:center;">x</button>
                </div>
                <div style="padding:22px 20px;color:#607d8b;font-size:14px;display:flex;align-items:center;gap:10px;">
                    <i class="fas fa-spinner fa-spin"></i>
                    <span>${ctx.currentLang === 'zh' ? '正在加载...' : 'Loading...'}</span>
                </div>
            `;
            const close = () => {
                closed = true;
                try { dlg.close(); } catch(e) {}
                try { dlg.remove(); } catch(e) {}
            };
            const closeBtn = dlg.querySelector('.dlg-close-x');
            if (closeBtn) closeBtn.onclick = close;
            dlg.addEventListener('cancel', e => { e.preventDefault(); close(); });
            document.body.appendChild(dlg);
            try { dlg.showModal(); } catch(e) {}
            return { dlg, close, isClosed: () => closed || !dlg.isConnected };
        }

        function closeDockerLoadingDialog(handle) {
            if (handle && typeof handle.close === 'function') {
                handle.close();
            }
        }

        function _updateDockerInfoI18n() {
            if (!_cachedDockerInfo) return;
            const zh = ctx.currentLang === 'zh';
            const infoValue = infoBar.querySelector('.docker-machine-card .info-value');
            if (infoValue) {
                const d = _cachedDockerInfo;
                infoValue.textContent = runtimeStateLabel(d.runtime);
            }
            const machineLabel = infoBar.querySelector('.docker-machine-label');
            if (machineLabel) machineLabel.textContent = zh ? '运行环境' : 'Runtime';
            const machineCard = infoBar.querySelector('.docker-machine-card');
            if (machineCard) machineCard.title = zh ? '运行环境' : 'Runtime';
            const storageLabel = infoBar.querySelector('.docker-storage-card .info-label');
            if (storageLabel) storageLabel.textContent = zh ? '镜像安装' : 'Image Installation';
            const storageValue = infoBar.querySelector('.docker-storage-card .info-value');
            if (storageValue) storageValue.textContent = zh ? '本地管理' : 'Local Management';
            const spaceCard = infoBar.querySelector('.docker-space-card');
            if (spaceCard) {
                spaceCard.title = zh ? '诊断空间占用、清理悬空镜像并压缩 WSL 磁盘' : 'Diagnose disk usage, prune dangling layers, and compact WSL disk';
                const sv = spaceCard.querySelector('.info-value');
                const sl = spaceCard.querySelector('.info-label');
                if (sv) sv.textContent = zh ? '诊断与回收' : 'Diagnostics';
                if (sl) sl.textContent = zh ? '空间维护' : 'Storage';
            }
            const mirrorCard = infoBar.querySelector('.docker-mirror-card');
            if (mirrorCard) {
                mirrorCard.title = t('docker-mirror-accel-title');
                const mv = mirrorCard.querySelector('.info-value');
                if (mv) mv.textContent = t('docker-mirror-accel');
            }
        }
        contentEl.__updateDockerInfoI18n = _updateDockerInfoI18n;
        contentEl.__updateContainerDetailI18n = function() {
            if (_expandedContainerIds.size === 0) return;
            const zh = ctx.currentLang === 'zh';
            for (const eid of _expandedContainerIds) {
                const shortId = eid.substring(0, 12);
                const infoEl = containerList.querySelector(`#container-info-${shortId}`);
                if (!infoEl) continue;
                const keys = infoEl.querySelectorAll('.docker-info-key');
                const keyMap = {
                    '名称': zh ? '名称' : 'Name',
                    'Name': zh ? '名称' : 'Name',
                    '镜像': zh ? '镜像' : 'Image',
                    'Image': zh ? '镜像' : 'Image',
                    '状态': zh ? '状态' : 'Status',
                    'Status': zh ? '状态' : 'Status',
                    '命令': zh ? '命令' : 'Command',
                    'Command': zh ? '命令' : 'Command',
                    '端口': zh ? '端口' : 'Ports',
                    'Ports': zh ? '端口' : 'Ports',
                    '挂载': zh ? '挂载' : 'Mounts',
                    'Mounts': zh ? '挂载' : 'Mounts',
                    '创建时间': zh ? '创建时间' : 'Created',
                    'Created': zh ? '创建时间' : 'Created',
                };
                keys.forEach(key => {
                    const text = key.textContent.trim();
                    if (keyMap[text]) {
                        key.textContent = keyMap[text];
                    }
                });
            }
        };

        // Load Docker system info (storage path, version, etc.)
        let _lastDockerInfoTime = 0;
        let _lastDockerInfoData = null;

        async function openImageInstallationDialog(storagePath) {
            const zh = ctx.currentLang === 'zh';
            const dlg = document.createElement('dialog');
            dlg.className = 'image-install-dialog image-storage-dialog';
            dlg.innerHTML = `
                <div class="image-install-header">
                    <div><i class="fas fa-box-open"></i> ${zh ? '镜像安装' : 'Image Installation'}</div>
                    <button class="image-install-close" title="${zh ? '关闭' : 'Close'}">×</button>
                </div>
                <div class="image-install-body">
                    <section class="image-install-section">
                        <div class="image-install-section-title"><i class="fas fa-hdd"></i> ${zh ? '镜像安装位置' : 'Image storage location'}</div>
                        <div class="image-install-path"></div>
                        <div class="image-install-help">${zh ? '迁移会复制全部镜像和 Machine 数据，验证启动成功后再清理旧位置。目标文件夹必须为空。' : 'Migration copies all images and Machine data, verifies startup, then removes the old data. The destination must be empty.'}</div>
                        <button class="image-install-action image-migrate-btn"><i class="fas fa-exchange-alt"></i> ${zh ? '迁移位置' : 'Migrate Location'}</button>
                    </section>
                    <section class="image-install-section">
                        <div class="image-install-section-title"><i class="fas fa-file-import"></i> ${zh ? '从本地安装镜像' : 'Install from Local Archive'}</div>
                        <div class="image-install-help">${zh ? '选择兼容的容器引擎导出的 .tar 镜像包。' : 'Select a .tar image archive exported by a compatible container engine.'}</div>
                        <button class="image-install-action image-load-btn"><i class="fas fa-folder-open"></i> ${zh ? '选择 tar 并安装' : 'Choose tar and Install'}</button>
                    </section>
                    <section class="image-install-section">
                        <div class="image-install-section-title"><i class="fas fa-file-export"></i> ${zh ? '导出本地镜像' : 'Export Local Image'}</div>
                        <select class="image-export-select"><option>${zh ? '正在读取本地镜像…' : 'Loading local images…'}</option></select>
                        <button class="image-install-action image-export-btn" disabled><i class="fas fa-download"></i> ${zh ? '导出为 tar' : 'Export as tar'}</button>
                    </section>
                    <div class="image-install-status" hidden></div>
                </div>`;
            const pathEl = dlg.querySelector('.image-install-path');
            const closeBtn = dlg.querySelector('.image-install-close');
            const migrateBtn = dlg.querySelector('.image-migrate-btn');
            const loadBtn = dlg.querySelector('.image-load-btn');
            const exportBtn = dlg.querySelector('.image-export-btn');
            const select = dlg.querySelector('.image-export-select');
            const status = dlg.querySelector('.image-install-status');
            pathEl.textContent = storagePath || '—';

            const actionButtons = [migrateBtn, loadBtn, exportBtn];
            const setBusy = (busy, message, isError = false) => {
                actionButtons.forEach(btn => { btn.disabled = busy || (btn === exportBtn && !select.value); });
                closeBtn.disabled = busy;
                if (message) {
                    status.hidden = false;
                    status.classList.toggle('is-error', isError);
                    status.innerHTML = `${busy ? '<i class="fas fa-spinner fa-spin"></i> ' : (isError ? '<i class="fas fa-exclamation-circle"></i> ' : '<i class="fas fa-check-circle"></i> ')}<span></span>`;
                    status.querySelector('span').textContent = message;
                }
            };
            const refreshImages = async () => {
                try {
                    const response = await fetch(auxApiUrl('/podman/images'), { cache: 'no-store' });
                    const data = await response.json();
                    const images = data.images || [];
                    select.innerHTML = '';
                    if (!images.length) {
                        const option = document.createElement('option');
                        option.textContent = zh ? '没有可导出的本地镜像' : 'No local images to export';
                        option.value = '';
                        select.appendChild(option);
                        exportBtn.disabled = true;
                        return;
                    }
                    images.forEach(image => {
                        const option = document.createElement('option');
                        const tagged = image.repo !== '<none>' && image.tag !== '<none>';
                        option.value = tagged ? (image.local_ref || `${image.original_repo}:${image.tag}`) : image.full_id;
                        option.textContent = tagged ? `${image.display_name || `${image.repo}:${image.tag}`} (${image.size})` : `${image.id} (${image.size})`;
                        option.dataset.filename = `${image.repo || image.id}-${image.tag || 'image'}`.replace(/[^a-zA-Z0-9._-]+/g, '_');
                        select.appendChild(option);
                    });
                    exportBtn.disabled = false;
                } catch (error) {
                    select.innerHTML = `<option value="">${zh ? '读取镜像失败' : 'Failed to load images'}</option>`;
                    setBusy(false, error.message || String(error), true);
                }
            };

            closeBtn.onclick = () => { if (!closeBtn.disabled) dlg.close(); };
            dlg.addEventListener('cancel', event => { if (closeBtn.disabled) event.preventDefault(); });
            dlg.addEventListener('close', () => dlg.remove());

            migrateBtn.onclick = async () => {
                const picked = await ipcRenderer.invoke('open-file-dialog', {
                    title: zh ? '选择新的镜像安装位置（空文件夹）' : 'Choose a new image storage location (empty folder)',
                    buttonLabel: zh ? '选择此文件夹' : 'Select Folder',
                    properties: ['openDirectory', 'createDirectory']
                });
                if (!picked || picked.canceled || !picked.filePaths.length) return;
                const newPath = picked.filePaths[0];
                if (newPath === storagePath) return;
                const confirmed = window.confirm(zh
                    ? `确认将全部镜像和运行环境数据迁移到：\n${newPath}\n\n迁移期间容器将暂时停止。`
                    : `Move all images and runtime data to:\n${newPath}\n\nContainers will be temporarily stopped during migration?`);
                if (!confirmed) return;
                setBusy(true, zh ? '正在迁移并验证 运行环境，请勿关闭程序…' : 'Migrating and validating Runtime. Keep the app open…');
                const result = await post('/podman/machine/relocate', { path: newPath }, 0);
                if (result.status !== 'success') {
                    setBusy(false, (zh ? '迁移失败：' : 'Migration failed: ') + (result.message || ''), true);
                    return;
                }
                storagePath = result.new_path || newPath;
                pathEl.textContent = storagePath;
                _lastDockerInfoData = null;
                _lastDockerInfoTime = 0;
                invalidateDockerPanelCache('podman-info', 'wsl-status');
                setBusy(false, zh ? '迁移完成，运行环境 已恢复运行。' : 'Migration complete. Runtime is running.');
                loadDockerInfo();
            };

            loadBtn.onclick = async () => {
                const picked = await ipcRenderer.invoke('open-file-dialog', {
                    title: zh ? '选择 容器镜像 tar 文件' : 'Choose a container image tar file',
                    buttonLabel: zh ? '安装镜像' : 'Install Image',
                    properties: ['openFile'],
                    filters: [{ name: zh ? '镜像归档' : 'Image Archives', extensions: ['tar'] }]
                });
                if (!picked || picked.canceled || !picked.filePaths.length) return;
                setBusy(true, zh ? '正在从 tar 安装镜像…' : 'Installing image from tar…');
                const result = await post('/podman/images/load', { path: picked.filePaths[0] }, 0);
                if (result.status !== 'success') {
                    setBusy(false, (zh ? '安装失败：' : 'Installation failed: ') + (result.message || ''), true);
                    return;
                }
                _lastLocalImagesData = null;
                _lastLocalImagesTime = 0;
                await refreshImages();
                loadLocalImages();
                setBusy(false, zh ? '镜像安装完成。' : 'Image installed successfully.');
            };

            exportBtn.onclick = async () => {
                if (!select.value) return;
                const selectedOption = select.options[select.selectedIndex];
                const picked = await ipcRenderer.invoke('save-file-dialog', {
                    title: zh ? '导出镜像为 tar' : 'Export image as tar',
                    buttonLabel: zh ? '导出' : 'Export',
                    defaultPath: `${selectedOption.dataset.filename || 'podman-image'}.tar`,
                    filters: [{ name: zh ? '镜像归档' : 'Image Archive', extensions: ['tar'] }]
                });
                if (!picked || picked.canceled || !picked.filePath) return;
                setBusy(true, zh ? '正在导出镜像，较大的镜像可能需要几分钟…' : 'Exporting image. Large images may take several minutes…');
                const result = await post('/podman/images/export', { image: select.value, path: picked.filePath }, 0);
                if (result.status !== 'success') {
                    setBusy(false, (zh ? '导出失败：' : 'Export failed: ') + (result.message || ''), true);
                    return;
                }
                setBusy(false, `${zh ? '已导出到：' : 'Exported to: '}${result.path}`);
            };

            document.body.appendChild(dlg);
            dlg.showModal();
            refreshImages();
        }

        async function loadDockerInfo() {
            if (_lastDockerInfoData && (Date.now() - _lastDockerInfoTime < 3000)) {
                return;
            }
            let data = null, msData = null;
            try {
                const [infoResult, msResult] = await Promise.allSettled([
                    fetchPodmanInfo(),
                    fetchWslStatus()
                ]);
                if (infoResult.status === 'fulfilled') data = infoResult.value;
                if (msResult.status === 'fulfilled') msData = msResult.value;
                if (!data && !msData) throw new Error('Runtime status unavailable');
            } catch(e) {
                console.warn('loadDockerInfo failed:', e);
                const infoBar = document.getElementById('docker-info-bar');
                if (infoBar) infoBar.innerHTML = `<div style="padding:12px;color:#e53935;">${ctx.currentLang === 'zh' ? '加载失败，请稍后重试' : 'Load failed, please retry later'}</div>`;
                return;
            }
            try {
                if ((!data || data.status !== 'success') && (!msData || msData.status !== 'success')) {
                    infoBar.innerHTML = '';
                    return;
                }
                data = data || {};
                msData = msData || {};
                const isPodmanLoading = !!(data.loading || msData.setup_running);
                const memGB = data.total_memory ? (data.total_memory / 1e9).toFixed(1) : '—';
                const storagePath = data.disk_image_location || data.docker_root_dir || msData.data_dir || '—';
                const runtime = ctx.desktopRuntimeState || msData.runtime || data.runtime || { state: 'attention', engine_ready: false };
                const machineStatus = runtimeStateLabel(runtime);
                const wsl2Enabled = !!msData.wsl2_feature_enabled;
                const machineRunning = runtime.engine_ready === true;
                const machineExists = !!msData.machine_exists;
                _cachedDockerInfo = { wsl2Enabled, machineRunning, machineExists, storagePath, runtime };
                _lastDockerInfoData = { machineStatus, storagePath, memGB };
                _lastDockerInfoTime = Date.now();
                infoBar.innerHTML = `
                    <div class="docker-info-card docker-machine-card" style="cursor:pointer;" title="${ctx.currentLang==='zh'?'运行环境':'Runtime'}">
                        <i class="fas fa-server"></i>
                        <div><div class="info-value">${machineStatus}</div><div class="info-label docker-machine-label">${ctx.currentLang==='zh'?'运行环境':'Runtime'}</div></div>
                    </div>
                    <div class="docker-info-card docker-mirror-card" style="cursor:pointer;" title="${t('docker-mirror-accel-title')}">
                        <i class="fas fa-tachometer-alt"></i>
                        <div><div class="info-value">${t('docker-mirror-accel')}</div><div class="info-label docker-mirror-status-label"><i class="fas fa-spinner fa-spin" style="font-size:10px;"></i></div></div>
                    </div>
                    <div class="docker-info-card docker-storage-card" style="cursor:pointer;" title="${ctx.currentLang==='zh'?'管理镜像安装位置、导入与导出':'Manage image location, import and export'}">
                        <i class="fas fa-box-open"></i>
                        <div><div class="info-value">${ctx.currentLang==='zh'?'本地管理':'Local Management'}</div><div class="info-label">${ctx.currentLang==='zh'?'镜像安装':'Image Installation'}</div></div>
                    </div>
                    <div class="docker-info-card docker-space-card" style="cursor:pointer;" title="${ctx.currentLang==='zh'?'诊断空间占用、清理悬空镜像并压缩 WSL 磁盘':'Diagnose disk usage, prune dangling layers, and compact WSL disk'}">
                        <i class="fas fa-hdd"></i>
                        <div><div class="info-value">${ctx.currentLang==='zh'?'诊断与回收':'Diagnostics'}</div><div class="info-label">${ctx.currentLang==='zh'?'空间维护':'Storage'}</div></div>
                    </div>
                `;
                const storageCard = infoBar.querySelector('.docker-storage-card');
                if (storageCard) storageCard.onclick = () => openImageInstallationDialog(storagePath);
                const spaceCard = infoBar.querySelector('.docker-space-card');
                if (spaceCard) {
                    spaceCard.onclick = () => openRuntimeStorageDialog(() => {
                        invalidateDockerPanelCache('podman-info', 'wsl-status');
                        _lastDockerInfoTime = 0;
                        _lastImagesTime = 0;
                        loadDockerInfo();
                        loadLocalImages();
                    });
                }
                // Bind Podman Machine status card
                const machineCard = infoBar.querySelector('.docker-machine-card');
                if (machineCard) {
                    machineCard.onclick = async () => {
                        const zh = ctx.currentLang === 'zh';
                        const dlg = document.createElement('dialog');
                        dlg.dataset.dockerPanelDialog = 'machine';
                        dlg.style.cssText = 'border:none;border-radius:12px;padding:0;background:#fff;box-shadow:0 8px 32px rgba(0,0,0,0.3);z-index:200000;min-width:480px;max-width:600px;';
                        const renderStatus = (sd) => {
                        dlg.innerHTML = `
                            <div style="padding:6px 16px;font-size:16px;font-weight:700;color:#333;border-bottom:1px solid #eee;display:flex;align-items:center;gap:8px;">
                                <i class="fas fa-server" style="color:#e65100"></i>
                                ${zh?'运行环境管理':'Runtime management'}
                                <button class="dlg-close-x" title="${zh?'关闭':'Close'}" style="margin-left:auto;width:34px;height:34px;border:none;border-radius:8px;cursor:pointer;font-size:18px;line-height:1;display:flex;align-items:center;justify-content:center;">×</button>
                            </div>
                            <div style="padding:16px 20px;font-size:14px;color:#333;line-height:1.8;">
                                <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:16px;">
                                    <div style="padding:10px;background:#f5f5f5;border-radius:8px;"><div style="font-size:12px;color:#888;">WSL2</div><div style="font-weight:600;color:${sd.wsl2_feature_enabled?'#2e7d32':'#e53935'};">${sd.wsl2_feature_enabled?'✓ '+(zh?'已启用':'Enabled'):'✗ '+(zh?'未启用':'Disabled')}</div></div>
                                    <div style="padding:10px;background:#f5f5f5;border-radius:8px;"><div style="font-size:12px;color:#888;">${zh?'引擎版本':'Engine version'}</div><div style="font-weight:600;">${escapeHtml((sd.runtime||{}).engine_version||sd.podman_version||'—')}</div></div>
                                    <div style="padding:10px;background:#f5f5f5;border-radius:8px;"><div style="font-size:12px;color:#888;">${zh?'运行环境':'Runtime'}</div><div style="font-weight:600;color:${sd.machine_running?'#2e7d32':sd.machine_exists?'#e65100':'#999'};">${runtimeStateLabel(sd.runtime)}</div></div>
                                    <div style="padding:10px;background:#f5f5f5;border-radius:8px;"><div style="font-size:12px;color:#888;">${zh?'本地连接':'Local connection'}</div><div style="font-weight:600;color:${sd.api_service_running?'#2e7d32':'#999'};">${sd.engine_ready?(zh?'已连接':'Connected'):(zh?'未连接':'Disconnected')}</div></div>
                                    <div style="padding:10px;background:#f5f5f5;border-radius:8px;"><div style="font-size:12px;color:#888;">${zh?'活动任务':'Active tasks'}</div><div style="font-weight:600;color:#1976d2;">${Object.values(sd.active||{}).reduce((sum, n) => sum + Number(n||0), 0)}</div></div>
                                    <div style="padding:10px;background:#f5f5f5;border-radius:8px;"><div style="font-size:12px;color:#888;">${zh?'数据目录':'Data Dir'}</div><div style="font-weight:600;font-size:11px;word-break:break-all;">${escapeHtml(sd.data_dir||'—')}</div></div>
                                </div>
                                <div style="color:#b71c1c;overflow-wrap:anywhere;">${escapeHtml((sd.runtime||{}).last_error||'')}</div>
                                <div style="display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap;">
                                    ${sd.machine_running?`<button class="dlg-machine-stop" style="padding:8px 16px;border-radius:6px;border:none;background:#e65100;color:#fff;cursor:pointer;font-size:13px;font-weight:600;"><i class="fas fa-stop" style="margin-right:4px;"></i>${zh?'停止运行环境':'Stop runtime'}</button>`:''}
                                    ${sd.machine_exists&&!sd.machine_running?`<button class="dlg-machine-start" style="padding:8px 16px;border-radius:6px;border:none;background:#2e7d32;color:#fff;cursor:pointer;font-size:13px;font-weight:600;"><i class="fas fa-play" style="margin-right:4px;"></i>${zh?'启动运行环境':'Start runtime'}</button>`:''}
                                    ${!sd.machine_exists?`<button class="dlg-machine-init" style="padding:8px 16px;border-radius:6px;border:none;background:#e65100;color:#fff;cursor:pointer;font-size:13px;font-weight:600;"><i class="fas fa-plus" style="margin-right:4px;"></i>${zh?'初始化运行环境':'Init runtime'}</button>`:''}
                                    <button class="dlg-machine-reset" style="padding:8px 16px;border-radius:6px;border:1px solid #e53935;background:#fff;color:#e53935;cursor:pointer;font-size:13px;font-weight:600;"><i class="fas fa-redo" style="margin-right:4px;"></i>${zh?'重置运行环境':'Reset runtime'}</button>
                                </div>
                            </div>
                        `;
                        const closeDlg = () => { try{dlg.close();}catch(e){} try{dlg.remove();}catch(e){} };
                        dlg.querySelector('.dlg-close-x').onclick = closeDlg;
                        dlg.oncancel = e => { e.preventDefault(); closeDlg(); };
                        const runAction = async (button, action) => {
                            button.disabled = true;
                            try {
                                const result = await post('/podman/machine/' + action, {});
                                if (result.status !== 'success') throw new Error(result.message || (zh ? '操作失败' : 'Operation failed'));
                                invalidateDockerPanelCache('podman-info', 'wsl-status', 'podman-config');
                                _lastDockerInfoTime = 0;
                                closeDlg(); loadDockerInfo(); loadLocalImages();
                            } catch (error) {
                                button.disabled = false;
                                alert(String(error.message || error));
                            }
                        };
                        for (const action of ['stop', 'start', 'init', 'reset']) {
                            const button = dlg.querySelector('.dlg-machine-' + action);
                            if (button) button.onclick = () => {
                                if (action === 'reset' && !confirm(zh ? '确认要重置运行环境吗？所有容器和镜像将被删除。' : 'Reset runtime? All containers and images will be deleted.')) return;
                                runAction(button, action);
                            };
                        }
                        };
                        renderStatus(msData.status === 'success' ? msData : data);
                        document.body.appendChild(dlg);
                        dlg.showModal();
                        // Open from the existing snapshot; IPC never delays the dialog.
                        invalidateDockerPanelCache('wsl-status');
                        fetchWslStatus().then(fresh => {
                            if (!dlg.isConnected || dlg.querySelector('button:disabled')) return;
                            if (fresh.status !== 'success') throw new Error(fresh.message || 'Status unavailable');
                            msData = fresh;
                            renderStatus(fresh);
                        }).catch(error => {
                            if (!dlg.isConnected || dlg.querySelector('button:disabled')) return;
                            renderStatus({ ...msData, engine_ready: false, api_service_running: false,
                                runtime: { ...msData.runtime, state: 'attention', engine_ready: false,
                                    last_error: String(error.message || error) } });
                        });

                    };
                }
                // Network mode controls the built-in download acceleration automatically.
                const mirrorCard = infoBar.querySelector('.docker-mirror-card');
                if (mirrorCard) {
                    const modeLabel = (mode) => {
                        if (mode === 'cn') return t('docker-network-mode-cn');
                        if (mode === 'global') return t('docker-network-mode-global');
                        return t('docker-network-mode-auto');
                    };
                    const showModeStatus = (mode) => {
                        const label = infoBar.querySelector('.docker-mirror-status-label');
                        if (!label) return;
                        label.dataset.networkMode = mode;
                        label.textContent = modeLabel(mode);
                    };
                    fetchDockerNetworkProfile().then(profile => {
                        if (profile?.status === 'success' && ['auto', 'cn', 'global'].includes(profile.mode)) {
                            showModeStatus(profile.mode);
                        } else {
                            throw new Error('Invalid network settings');
                        }
                    }).catch(() => {
                        const label = infoBar.querySelector('.docker-mirror-status-label');
                        if (label) label.textContent = ctx.currentLang === 'zh' ? '读取失败' : 'Read failed';
                    });
                    mirrorCard.onclick = async () => {
                        if (document.querySelector('dialog[data-docker-panel-dialog="mirror"]')) return;
                        const zh = ctx.currentLang === 'zh';
                        const dlg = document.createElement('dialog');
                        dlg.dataset.dockerPanelDialog = 'mirror';
                        dlg.style.cssText = 'border:none;border-radius:12px;padding:0;background:#fff;box-shadow:0 8px 32px rgba(0,0,0,0.3);z-index:200000;width:min(520px,calc(100vw - 40px));max-height:86vh;overflow:hidden;display:flex;flex-direction:column;';
                        dlg.innerHTML = `
                            <div style="padding:6px 16px;font-size:16px;font-weight:700;color:#333;border-bottom:1px solid #eee;display:flex;align-items:center;gap:8px;flex-shrink:0;">
                                <i class="fas fa-tachometer-alt" style="color:#e65100"></i>
                                ${t('docker-mirror-accel-title')}
                                <button class="dlg-close-x" title="${zh?'关闭':'Close'}" style="margin-left:auto;width:32px;height:32px;border:none;border-radius:8px;cursor:pointer;font-size:18px;">×</button>
                            </div>
                            <div style="padding:16px 20px;line-height:1.6;font-size:14px;color:#333;overflow-y:auto;min-height:0;">
                                <p style="color:#666;font-size:13px;margin:0 0 14px;">${t('docker-mirror-accel-desc')}</p>
                                <label for="download-network-mode" style="display:block;font-size:13px;font-weight:600;color:#555;margin-bottom:6px;">${t('docker-network-mode')}</label>
                                <select id="download-network-mode" class="docker-network-mode-select" disabled style="width:100%;padding:9px 10px;border:1px solid #d0d0d0;border-radius:6px;font-size:13px;background:#fff;">
                                    <option value="auto">${t('docker-network-mode-auto')}</option>
                                    <option value="cn">${t('docker-network-mode-cn')}</option>
                                    <option value="global">${t('docker-network-mode-global')}</option>
                                </select>
                                <label for="custom-download-mirror" style="display:block;font-size:13px;font-weight:600;color:#555;margin:16px 0 6px;">${t('docker-mirror-custom')}</label>
                                <div class="custom-mirror-row" style="display:flex;align-items:center;gap:8px;">
                                    <input id="custom-download-mirror" class="custom-mirror-input" type="text" disabled placeholder="${t('docker-mirror-custom-placeholder')}" style="flex:1;min-width:0;height:36px;margin:0;padding:0 10px;box-sizing:border-box;border:1px solid #d0d0d0;border-radius:6px;font-size:13px;">
                                    <button class="custom-mirror-add-btn" disabled style="height:36px;margin:0;padding:0 14px;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;border:none;border-radius:6px;background:#e65100;color:#fff;cursor:pointer;font-size:13px;white-space:nowrap;">${t('docker-mirror-custom-add')}</button>
                                </div>
                                <div style="margin:6px 0 10px;color:#777;font-size:12px;">${t('docker-mirror-custom-hint')}</div>
                                <div class="custom-mirror-list" style="display:flex;flex-direction:column;gap:6px;"></div>
                                <div class="network-settings-status" role="status" style="margin-top:10px;font-size:13px;color:#666;">${zh?'正在读取本地设置…':'Reading local settings…'}</div>
                            </div>
                            <div style="padding:12px 20px;display:flex;justify-content:flex-end;gap:10px;border-top:1px solid #eee;flex-shrink:0;">
                                <button class="dlg-cancel" style="padding:8px 16px;border-radius:6px;border:1px solid #d0d0d0;background:#fff;color:#555;cursor:pointer;font-size:13px;">${zh?'取消':'Cancel'}</button>
                                <button class="dlg-apply" disabled style="padding:8px 18px;border-radius:6px;border:none;background:#e65100;color:#fff;cursor:pointer;font-size:13px;font-weight:600;">${t('docker-mirror-accel-apply')}</button>
                            </div>
                        `;
                        const closeDlg = () => { try { dlg.close(); } catch (e) {} dlg.remove(); };
                        dlg.querySelector('.dlg-close-x').onclick = closeDlg;
                        dlg.querySelector('.dlg-cancel').onclick = closeDlg;
                        dlg.oncancel = event => { event.preventDefault(); closeDlg(); };
                        const select = dlg.querySelector('.docker-network-mode-select');
                        const applyBtn = dlg.querySelector('.dlg-apply');
                        const status = dlg.querySelector('.network-settings-status');
                        const customInput = dlg.querySelector('.custom-mirror-input');
                        const addBtn = dlg.querySelector('.custom-mirror-add-btn');
                        const customList = dlg.querySelector('.custom-mirror-list');
                        let customMirrors = [];
                        let customMirrorsDirty = false;
                        let editorDisabled = true;
                        const renderCustomMirrors = () => {
                            customList.replaceChildren();
                            customMirrors.forEach((mirror, index) => {
                                const row = document.createElement('div');
                                row.style.cssText = 'display:flex;align-items:center;gap:6px;padding:8px 10px;border:1px solid #e0e0e0;border-radius:6px;';
                                const address = document.createElement('span');
                                address.textContent = mirror;
                                address.style.cssText = 'flex:1;min-width:0;overflow-wrap:anywhere;font-size:12px;font-family:Consolas,monospace;';
                                row.appendChild(address);
                                for (const [symbol, delta, title] of [
                                    ['↑', -1, zh ? '上移' : 'Move up'],
                                    ['↓', 1, zh ? '下移' : 'Move down'],
                                    ['×', 0, zh ? '删除' : 'Remove']
                                ]) {
                                    const button = document.createElement('button');
                                    button.textContent = symbol;
                                    button.title = title;
                                    button.setAttribute('aria-label', title);
                                    button.style.cssText = 'width:28px;height:28px;padding:0;border:1px solid #d0d0d0;border-radius:5px;background:#fff;cursor:pointer;flex-shrink:0;';
                                    button.disabled = editorDisabled || (delta !== 0 && !customMirrors[index + delta]);
                                    button.onclick = () => {
                                        if (delta) [customMirrors[index], customMirrors[index + delta]] = [customMirrors[index + delta], customMirrors[index]];
                                        else customMirrors.splice(index, 1);
                                        customMirrorsDirty = true;
                                        renderCustomMirrors();
                                    };
                                    row.appendChild(button);
                                }
                                customList.appendChild(row);
                            });
                        };
                        const setEditorDisabled = (disabled) => {
                            editorDisabled = disabled;
                            for (const control of [select, applyBtn, customInput, addBtn]) control.disabled = disabled;
                            renderCustomMirrors();
                        };
                        const addCustomMirror = () => {
                            const raw = customInput.value.trim();
                            if (!raw) return true;
                            try {
                                const parsed = new URL(raw.includes('://') ? raw : 'https://' + raw);
                                if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash || /\s/.test(raw)) {
                                    throw new Error(zh ? '请输入有效的镜像源地址' : 'Enter a valid mirror address');
                                }
                                const mirror = parsed.href.replace(/^https?:\/\//, '').replace(/\/+$/, '');
                                if (!customMirrors.some(value => value.replace(/^https?:\/\//, '').replace(/\/+$/, '') === mirror)) {
                                    customMirrors.push(mirror);
                                    customMirrorsDirty = true;
                                    renderCustomMirrors();
                                }
                                customInput.value = '';
                                status.hidden = true;
                                return true;
                            } catch (error) {
                                status.hidden = false;
                                status.textContent = zh ? '请输入有效的镜像源地址，例如 docker.example.com' : 'Enter a valid mirror address, e.g. docker.example.com';
                                return false;
                            }
                        };
                        addBtn.onclick = addCustomMirror;
                        customInput.onkeydown = event => {
                            if (event.key === 'Enter') { event.preventDefault(); addCustomMirror(); }
                        };
                        const loadSettings = async () => {
                            setEditorDisabled(true);
                            status.hidden = false;
                            status.textContent = zh ? '正在读取本地设置…' : 'Reading local settings…';
                            try {
                                const [profile, custom] = await Promise.all([fetchDockerNetworkProfile(), fetchCustomMirrors()]);
                                if (profile?.status !== 'success' || !['auto', 'cn', 'global'].includes(profile.mode)) {
                                    throw new Error(profile?.message || (zh ? '设置数据无效' : 'Invalid settings response'));
                                }
                                if (custom?.status !== 'success' || !Array.isArray(custom.mirrors) || !custom.mirrors.every(value => typeof value === 'string')) {
                                    throw new Error(custom?.message || (zh ? '自定义镜像源读取失败' : 'Failed to read custom mirrors'));
                                }
                                if (!dlg.isConnected) return;
                                select.value = profile.mode;
                                customMirrors = custom.mirrors.slice();
                                customMirrorsDirty = false;
                                setEditorDisabled(false);
                                status.hidden = true;
                            } catch (error) {
                                if (!dlg.isConnected) return;
                                status.textContent = (zh ? '读取失败：' : 'Read failed: ') + error.message + ' ';
                                const retry = document.createElement('button');
                                retry.textContent = zh ? '重试' : 'Retry';
                                retry.onclick = () => { invalidateDockerPanelCache('network-profile', 'custom-mirrors'); loadSettings(); };
                                status.appendChild(retry);
                            }
                        };
                        applyBtn.onclick = async () => {
                            if (!addCustomMirror()) return;
                            const mode = select.value;
                            setEditorDisabled(true);
                            applyBtn.textContent = zh ? '应用中…' : 'Applying…';
                            try {
                                if (customMirrorsDirty) {
                                    const customResult = await post('/podman/custom-mirrors', { mirrors: customMirrors.slice() });
                                    if (customResult?.status !== 'success') throw new Error(customResult?.message || (zh ? '自定义镜像源保存失败' : 'Failed to save custom mirrors'));
                                    customMirrorsDirty = false;
                                    invalidateDockerPanelCache('custom-mirrors');
                                }
                                const result = await post('/podman/network-profile', { mode });
                                if (result?.status !== 'success') throw new Error(result?.message || (zh ? '保存失败' : 'Save failed'));
                                invalidateDockerPanelCache('network-profile');
                                showModeStatus(mode);
                                closeDlg();
                                _showToast(t('docker-network-mode-saved'), 'success', 2200);
                                loadDockerInfo();
                            } catch (error) {
                                if (!dlg.isConnected) return;
                                status.hidden = false;
                                status.textContent = (zh ? '保存失败：' : 'Save failed: ') + error.message;
                                setEditorDisabled(false);
                                applyBtn.textContent = t('docker-mirror-accel-apply');
                            }
                        };
                        // Populate the dialog before showing it so loading cannot resize/recenter it.
                        dlg.style.display = 'none';
                        document.body.appendChild(dlg);
                        mirrorCard.setAttribute('aria-busy', 'true');
                        try {
                            await loadSettings();
                            if (dlg.isConnected) {
                                dlg.style.display = 'flex';
                                dlg.showModal();
                            }
                        } finally {
                            mirrorCard.removeAttribute('aria-busy');
                        }
                    };
                }
                if (isPodmanLoading && isDockerViewActive()) {
                    setTimeout(() => { loadDockerInfo(); }, 3500);
                }
            } catch(e) {
                console.error('[loadDockerInfo] error:', e);
                const zh = ctx.currentLang === 'zh';
                infoBar.innerHTML = `<div class="docker-status docker-error" style="padding:12px;"><i class="fas fa-exclamation-triangle"></i> ${zh ? '无法连接 运行环境 服务' : 'Cannot connect to Runtime service'}<span style="font-size:11px;color:#999;margin-left:8px;">${e.message || e}</span></div>`;
            }
        }
        contentEl.__loadDockerInfo = loadDockerInfo;
        contentEl.__loadLocalImages = loadLocalImages;

        let _containerStatsTimer = null;
        let _containerStatsEventSource = null;
        let _expandedContainerIds = new Set();
        let _userCollapsedAt = 0;
        let _lastContainersData = null;
        let _lastImagesData = null;
        let _lastContainersTime = 0;
        let _lastImagesTime = 0;

        function formatBytes(bytes) {
            if (!bytes || bytes === 0) return '0 B';
            const units = ['B', 'KB', 'MB', 'GB', 'TB'];
            const i = Math.floor(Math.log(bytes) / Math.log(1024));
            return (bytes / Math.pow(1024, i)).toFixed(i > 0 ? 1 : 0) + ' ' + units[i];
        }

        function _renderContainers(data, zh) {
            const containers = data.containers || [];
            if (containers.length === 0) {
                stopContainerLogStream();
                _expandedContainerIds.clear();
                containerList.innerHTML = `<div class="docker-status" style="color:#999;"><i class="fas fa-info-circle"></i> ${zh ? '当前没有容器' : 'No containers'}</div>`;
                if (_containerStatsTimer) { clearInterval(_containerStatsTimer); _containerStatsTimer = null; }
                return;
            }
            let html = '<div class="docker-container-cards">';
            for (const c of containers) {
                const isExpanded = _expandedContainerIds.has(c.full_id);
                const isExited = c.status === 'exited' || c.status === 'dead';
                const actionBtn = isExited
                    ? `<button class="docker-container-stop-btn" data-container-id="${c.full_id}" data-action="remove" title="${zh ? '删除容器' : 'Remove container'}" style="border-color:#e53935;color:#e53935;"><i class="fas fa-trash-alt"></i></button>`
                    : `<button class="docker-container-stop-btn" data-container-id="${c.full_id}" data-action="stop" title="${zh ? '停止容器' : 'Stop container'}"><i class="fas fa-stop"></i></button>`;
                html += `
                    <div class="docker-container-card" data-container-id="${c.full_id}" style="${isExited ? 'opacity:0.7;' : ''}">
                        <div class="docker-container-card-header" data-toggle-stats="${c.full_id}">
                            <div class="docker-container-card-info">
                                <span class="docker-container-name"><i class="fas fa-cube" style="color:${isExited ? '#999' : '#e65100'};margin-right:4px;"></i>${c.name}</span>
                                <span class="docker-container-image" style="color:#888;font-size:11px;margin-left:8px;">${c.image}</span>
                            </div>
                            <div class="docker-container-card-actions">
                                <span class="docker-container-status-badge status-${c.status}">${containerStatusLabel(c.status)}</span>
                                ${c.run_id ? `<span class="docker-container-run-id" style="color:#999;font-size:10px;margin-left:6px;">${c.run_id}</span>` : ''}
                                ${actionBtn}
                                <i class="fas fa-chevron-${isExpanded ? 'up' : 'down'}" style="color:#999;font-size:10px;margin-left:4px;"></i>
                            </div>
                        </div>
                        <div class="docker-container-stats" id="container-stats-${c.id}" style="display:${isExpanded ? 'block' : 'none'};">
                            ${isExpanded ? `<div class="docker-status"><i class="fas fa-spinner fa-spin"></i> ${zh ? '加载中...' : 'Loading...'}</div>` : ''}
                        </div>
                    </div>`;
            }
            html += '</div>';
            containerList.innerHTML = html;

            containerList.querySelectorAll('.docker-container-card-header[data-toggle-stats]').forEach(header => {
                header.onclick = () => {
                    const cid = header.dataset.toggleStats;
                    if (_expandedContainerIds.has(cid)) {
                        _expandedContainerIds.delete(cid);
                        _userCollapsedAt = Date.now();
                        const statsEl = header.parentElement.querySelector('.docker-container-stats');
                        if (statsEl) {
                            stopContainerLogStream(cid);
                            statsEl.style.display = 'none';
                        }
                        const chevron = header.querySelector('.fa-chevron-up, .fa-chevron-down');
                        if (chevron) chevron.className = 'fas fa-chevron-down';
                    } else {
                        _expandedContainerIds.add(cid);
                        _userCollapsedAt = 0;
                        const statsEl = header.parentElement.querySelector('.docker-container-stats');
                        if (statsEl) {
                            statsEl.style.display = 'block';
                            if (!statsEl.dataset.layoutReady) {
                                loadContainerStats(cid);
                            } else {
                                startContainerStatsStream(cid);
                            }
                        }
                        const chevron = header.querySelector('.fa-chevron-down, .fa-chevron-up');
                        if (chevron) chevron.className = 'fas fa-chevron-up';
                    }
                };
            });

            containerList.querySelectorAll('.docker-container-stop-btn').forEach(btn => {
                btn.onclick = async (e) => {
                    e.stopPropagation();
                    const cid = btn.dataset.containerId;
                    const action = btn.dataset.action || 'stop';
                    btn.disabled = true;
                    btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i>';
                    try {
                        if (action === 'remove') {
                            await fetch(auxApiUrl('/podman/containers/cleanup'), { method: 'POST' });
                        } else {
                            await fetch(ctx.API_BASE + '/stop-container', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ containerId: cid })
                            });
                        }
                    } catch(err) {}
                    _lastContainersData = null;
                    _lastContainersTime = 0;
                    setTimeout(() => loadContainerList(true), 300);
                };
            });

            if (_expandedContainerIds.size > 0 && (Date.now() - _userCollapsedAt > 2000)) {
                for (const eid of _expandedContainerIds) {
                    const stillExists = containers.some(c => c.full_id === eid);
                    if (stillExists) {
                        loadContainerStats(eid);
                    } else {
                        _expandedContainerIds.delete(eid);
                    }
                }
            }
        }

        let _containerRefreshPromise = null;
        let _containerRefreshPending = false;
        function _refreshContainersBackground() { return loadContainerList(true); }

        function loadContainerList() {
            _containerRefreshPending = true;
            if (_containerRefreshPromise) return _containerRefreshPromise;
            _containerRefreshPromise = (async () => {
                do {
                    _containerRefreshPending = false;
                    await _readContainerList();
                } while (_containerRefreshPending && contentEl.isConnected);
            })().finally(() => { _containerRefreshPromise = null; });
            return _containerRefreshPromise;
        }

        async function _readContainerList() {
            const zh = ctx.currentLang === 'zh';
            const hasExistingContent = containerList.querySelector('.docker-container-card, .docker-status:not(.docker-loading-temp)');
            if (!hasExistingContent) {
                containerList.innerHTML = `<div class="docker-status docker-loading-temp"><i class="fas fa-spinner fa-spin"></i> ${t('docker-loading')}</div>`;
            }
            try {
                await backendReadyPromise;
                const resp = await fetch(auxApiUrl('/podman/containers?fresh=1'), { signal: AbortSignal.timeout(5000), cache: 'no-store' });
                const data = await resp.json();
                if (data.status === 'success') {
                    _lastContainersData = data;
                    _lastContainersTime = Date.now();
                    _renderContainers(data, ctx.currentLang === 'zh');
                } else {
                    const msg = data.message || '';
                    const isNotRunning = msg.toLowerCase().includes('not running') || msg.toLowerCase().includes('docker') || msg.includes('Podman');
                    if (isNotRunning) {
                        containerList.innerHTML = `<div class="docker-status" style="color:#ff9800;"><i class="fas fa-hourglass-half"></i> ${zh ? '容器引擎启动中，请稍候...' : 'Runtime engine starting, please wait...'}</div>`;
                        setTimeout(() => { if (!_lastContainersData) loadContainerList(); }, 3000);
                    } else {
                        containerList.innerHTML = `<div class="docker-status docker-error"><i class="fas fa-exclamation-triangle"></i> ${zh ? '无法获取容器列表' : 'Failed to list containers'}</div>`;
                    }
                }
            } catch(e) {
                console.error('[loadContainerList] error:', e);
                containerList.innerHTML = `<div class="docker-status" style="color:#ff9800;"><i class="fas fa-hourglass-half"></i> ${zh ? '容器引擎启动中，请稍候...' : 'Runtime engine starting, please wait...'}</div>`;
                setTimeout(() => { if (!_lastContainersData) loadContainerList(); }, 3000);
            }
        }

        async function loadContainerStats(containerId) {
            const zh = ctx.currentLang === 'zh';
            const shortId = containerId.substring(0, 12);
            const statsEl = containerList.querySelector(`#container-stats-${shortId}`);
            if (!statsEl) return;

            if (!statsEl.dataset.layoutReady) {
                statsEl.innerHTML = `
                    <div class="docker-container-detail-layout">
                        <div class="docker-detail-info-section">
                            <div class="docker-detail-info-title"><i class="fas fa-info-circle"></i> ${zh ? '容器信息' : 'Container Info'}</div>
                            <div class="docker-detail-info-content" id="container-info-${shortId}">
                                <div style="color:#999;font-size:12px;"><i class="fas fa-spinner fa-spin"></i> ${zh ? '加载中...' : 'Loading...'}</div>
                            </div>
                        </div>
                        <div class="docker-detail-stats-section">
                            <div class="docker-detail-info-title"><i class="fas fa-chart-bar"></i> ${zh ? '资源统计' : 'Resource Stats'}</div>
                            <div class="docker-stats-grid" id="container-stats-grid-${shortId}">
                                <div style="color:#999;font-size:12px;"><i class="fas fa-spinner fa-spin"></i> ${zh ? '加载中...' : 'Loading...'}</div>
                            </div>
                        </div>
                    </div>`;
                statsEl.dataset.layoutReady = '1';
                loadContainerDetail(containerId);
                startContainerStatsStream(containerId);
            }
        }

        async function loadContainerDetail(containerId) {
            const shortId = containerId.substring(0, 12);
            const infoEl = containerList.querySelector(`#container-info-${shortId}`);
            if (!infoEl) return;
            try {
                const resp = await fetch(auxApiUrl(`/podman/containers/${containerId}/detail`), { signal: AbortSignal.timeout(5000) });
                const data = await resp.json();
                const zh = ctx.currentLang === 'zh';
                if (data.status !== 'success') {
                    infoEl.innerHTML = `<div style="color:#999;font-size:11px;">${zh ? '无法获取容器详情' : 'Detail unavailable'}</div>`;
                    return;
                }
                const c = data.container;
                let portsHtml = '';
                if (c.ports && c.ports.length > 0) {
                    portsHtml = c.ports.map(p => {
                        const bindings = (p.bindings || []).map(b => `${b.host_ip || '0.0.0.0'}:${b.host_port}`).join(', ');
                        return `<span class="docker-info-tag">${p.container_port}${bindings ? ' → ' + bindings : ''}</span>`;
                    }).join(' ');
                }
                let mountsHtml = '';
                if (c.mounts && c.mounts.length > 0) {
                    mountsHtml = c.mounts.slice(0, 5).map(m => `<div class="docker-mount-item"><span class="docker-mount-src" title="${escapeHtml(m.source)}">${escapeHtml(m.source.split(/[/\\]/).pop() || m.source)}</span><i class="fas fa-arrow-right" style="color:#bbb;font-size:9px;margin:0 4px;"></i><span class="docker-mount-dst">${escapeHtml(m.destination)}</span></div>`).join('');
                    if (c.mounts.length > 5) mountsHtml += `<div style="color:#999;font-size:11px;">+${c.mounts.length - 5} more</div>`;
                }
                infoEl.innerHTML = `
                    <div class="docker-info-grid">
                        <div class="docker-info-row"><span class="docker-info-key">${zh ? '名称' : 'Name'}</span><span class="docker-info-val">${escapeHtml(c.name)}</span></div>
                        <div class="docker-info-row"><span class="docker-info-key">${zh ? '镜像' : 'Image'}</span><span class="docker-info-val">${escapeHtml(c.image)}</span></div>
                        <div class="docker-info-row"><span class="docker-info-key">${zh ? '状态' : 'Status'}</span><span class="docker-info-val"><span class="docker-container-status-badge status-${c.runtime?.status || 'unknown'}" style="font-size:10px;">${containerStatusLabel(c.runtime?.status || 'unknown')}</span></span></div>
                        ${c.command ? `<div class="docker-info-row"><span class="docker-info-key">${zh ? '命令' : 'Command'}</span><span class="docker-info-val docker-info-cmd">${escapeHtml(c.command)}</span></div>` : ''}
                        ${portsHtml ? `<div class="docker-info-row"><span class="docker-info-key">${zh ? '端口' : 'Ports'}</span><span class="docker-info-val">${portsHtml}</span></div>` : ''}
                        ${mountsHtml ? `<div class="docker-info-row"><span class="docker-info-key">${zh ? '挂载' : 'Mounts'}</span><span class="docker-info-val">${mountsHtml}</span></div>` : ''}
                        ${c.created ? `<div class="docker-info-row"><span class="docker-info-key">${zh ? '创建时间' : 'Created'}</span><span class="docker-info-val">${escapeHtml(c.created.substring(0, 19).replace('T', ' '))}</span></div>` : ''}
                    </div>`;
            } catch(e) {
                infoEl.innerHTML = `<div style="color:#999;font-size:11px;">${ctx.currentLang === 'zh' ? '容器详情加载失败' : 'Detail load failed'}</div>`;
            }
        }

        function stopContainerLogStream(containerId) {
            if (_containerStatsEventSource) {
                try { _containerStatsEventSource.close(); } catch(e) {}
                _containerStatsEventSource = null;
            }
        }

        function startContainerStatsStream(containerId) {
            if (!contentEl.isConnected || !isDockerViewActive() || document.hidden) return;
            const shortId = containerId.substring(0, 12);

            if (_containerStatsEventSource) {
                try { _containerStatsEventSource.close(); } catch(e) {}
                _containerStatsEventSource = null;
            }

            try {
                const es = new EventSource(auxApiUrl(`/podman/container-stats-stream/${containerId}`));
                _containerStatsEventSource = es;

                es.onmessage = (event) => {
                    try {
                        const data = JSON.parse(event.data);
                        if (data.type !== 'stats') return;
                        const s = data.stats;
                        if (!s) return;

                        const statsEl = containerList.querySelector(`#container-stats-${shortId}`);
                        if (!statsEl) return;

                        const cpuColor = s.cpu_percent > 80 ? '#e53935' : s.cpu_percent > 50 ? '#ff9800' : '#4caf50';
                        const memColor = s.mem_percent > 80 ? '#e53935' : s.mem_percent > 50 ? '#ff9800' : '#4caf50';
                        const gridEl = statsEl.querySelector(`#container-stats-grid-${shortId}`);
                        if (gridEl) {
                            gridEl.innerHTML = `
                                <div class="docker-stats-item">
                                    <div class="docker-stats-label"><i class="fas fa-microchip" style="color:#1976d2;"></i> CPU</div>
                                    <div class="docker-stats-bar-wrap">
                                        <div class="docker-stats-bar" style="width:${Math.min(s.cpu_percent, 100)}%;background:${cpuColor};"></div>
                                    </div>
                                    <div class="docker-stats-value" style="color:${cpuColor};">${s.cpu_percent}%</div>
                                </div>
                                <div class="docker-stats-item">
                                    <div class="docker-stats-label"><i class="fas fa-memory" style="color:#7b1fa2;"></i> ${ctx.currentLang === 'zh' ? '内存' : 'Memory'}</div>
                                    <div class="docker-stats-bar-wrap">
                                        <div class="docker-stats-bar" style="width:${Math.min(s.mem_percent, 100)}%;background:${memColor};"></div>
                                    </div>
                                    <div class="docker-stats-value" style="color:${memColor};">${s.mem_usage_mb} / ${s.mem_limit_mb} MB (${s.mem_percent}%)</div>
                                </div>
                                <div class="docker-stats-item">
                                    <div class="docker-stats-label"><i class="fas fa-network-wired" style="color:#00897b;"></i> ${ctx.currentLang === 'zh' ? '网络' : 'Network'}</div>
                                    <div class="docker-stats-value" style="font-size:11px;">
                                        <span style="color:#1976d2;">↓ ${formatBytes(s.net_rx_bytes)}</span>
                                        <span style="margin-left:8px;color:#e65100;">↑ ${formatBytes(s.net_tx_bytes)}</span>
                                    </div>
                                </div>
                                <div class="docker-stats-item">
                                    <div class="docker-stats-label"><i class="fas fa-hdd" style="color:#5d4037;"></i> ${ctx.currentLang === 'zh' ? '磁盘 I/O' : 'Disk I/O'}</div>
                                    <div class="docker-stats-value" style="font-size:11px;">
                                        <span style="color:#1976d2;">R: ${formatBytes(s.blk_read_bytes)}</span>
                                        <span style="margin-left:8px;color:#e65100;">W: ${formatBytes(s.blk_write_bytes)}</span>
                                    </div>
                                </div>
                                <div class="docker-stats-item">
                                    <div class="docker-stats-label"><i class="fas fa-list-ol" style="color:#455a64;"></i> ${ctx.currentLang === 'zh' ? '进程数' : 'PIDs'}</div>
                                    <div class="docker-stats-value">${s.pids}</div>
                                </div>`;
                        }

                        if (s.cpu_percent > 0 || s.mem_usage_mb > 0) {
                            const runtimeEl = statsEl.querySelector(`#container-runtime-${shortId}`);
                            if (runtimeEl) {
                                runtimeEl.style.display = '';
                                const runtimeContent = statsEl.querySelector(`#container-runtime-content-${shortId}`);
                                if (runtimeContent) {
                                    runtimeContent.innerHTML = `
                                        <div class="docker-runtime-items">
                                            <div class="docker-runtime-item"><span class="docker-runtime-label">CPU</span><span class="docker-runtime-value" style="color:${cpuColor};">${s.cpu_percent}%</span></div>
                                            <div class="docker-runtime-item"><span class="docker-runtime-label">${ctx.currentLang === 'zh' ? '内存' : 'Mem'}</span><span class="docker-runtime-value" style="color:${memColor};">${s.mem_usage_mb} / ${s.mem_limit_mb} MB</span></div>
                                            <div class="docker-runtime-item"><span class="docker-runtime-label">${ctx.currentLang === 'zh' ? '网络' : 'Net'}</span><span class="docker-runtime-value">↓${formatBytes(s.net_rx_bytes)} ↑${formatBytes(s.net_tx_bytes)}</span></div>
                                            <div class="docker-runtime-item"><span class="docker-runtime-label">${ctx.currentLang === 'zh' ? '磁盘' : 'Disk'}</span><span class="docker-runtime-value">R:${formatBytes(s.blk_read_bytes)} W:${formatBytes(s.blk_write_bytes)}</span></div>
                                        </div>`;
                                }
                            }
                        }
                    } catch(ex) {}
                };

                es.onerror = () => {
                    es.close();
                    _containerStatsEventSource = null;
                    const grid = containerList.querySelector(`#container-stats-grid-${shortId}`);
                    if (grid) grid.textContent = ctx.currentLang === 'zh' ? '统计连接已中断' : 'Statistics connection interrupted';
                    loadContainerList(true);
                };
            } catch(e) {}
        }

        contentEl.__loadContainerList = loadContainerList;

        // Load local Docker images
        let _lastLocalImagesData = null;
        let _lastLocalImagesTime = 0;
        let imageRequest = null, imageRefreshAgain = false, imageRetryTimer = null;
        let imageRetryDelay = 1000;
        let imageRenderKey = '';
        function _refreshLocalImagesBackground() { return loadLocalImages(true); }
        function loadLocalImages(force = false) {
            if (!contentEl.isConnected) return Promise.resolve();
            if (imageRequest) {
                if (force) imageRefreshAgain = true;
                return imageRequest;
            }
            if (!force && _lastLocalImagesData && Date.now() - _lastLocalImagesTime < 3000) return Promise.resolve();
            clearTimeout(imageRetryTimer);
            imageRequest = (async () => {
                try {
                    const data = await readStatusJson('/podman/images');
                    if (!contentEl.isConnected) return;
                    if (data.status === 'error') throw new Error(data.message || t('docker-not-running'));
                    if (!data.loading) {
                        const key = JSON.stringify([data.images, ctx.currentLang, ctx.allPlugins.map(p => [p.id, p.name, p.docker_image])]);
                        _lastLocalImagesData = data;
                        _lastLocalImagesTime = data.refreshing ? 0 : Date.now();
                        if (!data.refreshing) imageRetryDelay = 1000;
                        if (key !== imageRenderKey) { _renderLocalImagesTable(data); imageRenderKey = key; }
                    } else if (!_lastLocalImagesData) {
                        localList.textContent = ctx.currentLang === 'zh' ? '容器引擎部署中，请稍候…' : 'Runtime engine deployment in progress…';
                    }
                    if (data.loading || data.refreshing) {
                        imageRetryTimer = setTimeout(() => {
                            if (contentEl.isConnected && isDockerViewActive()) loadLocalImages(true);
                        }, data.refreshing ? imageRetryDelay : 3000);
                        imageRetryDelay = Math.min(10000, imageRetryDelay * 2);
                    }
                } catch(error) {
                    if (!contentEl.isConnected) return;
                    if (!_lastLocalImagesData) localList.textContent = String(error.message || error);
                }
            })().finally(() => {
                imageRequest = null;
                if (imageRefreshAgain) { imageRefreshAgain = false; loadLocalImages(true); }
            });
            return imageRequest;
        }

        function _renderLocalImagesTable(data) {
            const images = data.images || [];
            const zh = ctx.currentLang === 'zh';
            if (images.length === 0) { localList.innerHTML = `<div class="docker-status">${t('docker-no-images')}</div>`; return; }
            const stripRegistry = (s) => {
                s = s.toLowerCase();
                s = s.replace(/^docker\.io\/library\//, '');
                s = s.replace(/^docker\.io\//, '');
                return s;
            };
            const imageToPlugins = {};
            const allRPluginEntries = [];
            (ctx.allPlugins || []).forEach(p => {
                if (!p.docker_image) return;
                if (p.type && String(p.type).toLowerCase().startsWith('r')) {
                    allRPluginEntries.push({ name: p.name, id: p.id });
                }
                const keys = [p.docker_image.toLowerCase()];
                const stripped = stripRegistry(p.docker_image);
                if (stripped !== keys[0]) keys.push(stripped);
                keys.push('docker.io/' + stripped);
                keys.push('docker.io/library/' + stripped);
                const entry = { name: p.name, id: p.id };
                for (const k of keys) {
                    if (!imageToPlugins[k]) imageToPlugins[k] = [];
                    if (!imageToPlugins[k].some(e => e.id === p.id)) imageToPlugins[k].push(entry);
                }
            });

            localList.innerHTML = '';
            const table = document.createElement('table');
            table.className = 'docker-table';
            table.innerHTML = `<thead><tr><th style="width:200px">${ctx.currentLang==='zh'?'镜像名称':'Repository'}</th><th>${ctx.currentLang==='zh'?'关联插件':'Associated Plugins'}</th><th style="width:100px;text-align:center">${t('docker-size')}</th><th style="width:100px;text-align:center">${ctx.currentLang==='zh'?'操作':'Actions'}</th></tr></thead>`;
            const tbody = document.createElement('tbody');
            images.forEach(img => {
                const fullName = img.canonical_ref || ((img.tag && img.tag !== '<none>') ? `${img.repo}:${img.tag}` : img.repo);
                const displayName = img.display_name || img.repo;
                const imageTag = (img.tag && img.tag !== '<none>') ? img.tag : (ctx.currentLang === 'zh' ? '未标记' : 'untagged');
                const imageTooltip = ctx.currentLang === 'zh'
                    ? `镜像名称: ${displayName}\n镜像版本: ${imageTag}\n完整标识: ${fullName}`
                    : `Repository: ${displayName}\nTag: ${imageTag}\nFull name: ${fullName}`;
                const matchedPlugins = img.is_system_r_image
                    ? allRPluginEntries
                    : (imageToPlugins[fullName.toLowerCase()]
                        || imageToPlugins[img.repo.toLowerCase()]
                        || imageToPlugins[stripRegistry(fullName)]
                        || imageToPlugins[stripRegistry(img.repo)]
                        || imageToPlugins['docker.io/' + stripRegistry(fullName)]
                        || imageToPlugins['docker.io/' + stripRegistry(img.repo)]
                        || []);
                const pluginBadges = matchedPlugins.length > 0
                    ? matchedPlugins.map((info, idx) => {
                        const n = info.name;
                        const zh2 = (typeof n === 'object' && n.zh) ? n.zh : (typeof n === 'string' ? n : '');
                        const en = (typeof n === 'object' && n.en) ? n.en : (typeof n === 'string' ? n : '');
                        const displayText = getPluginText(n);
                        return `<span class="docker-plugin-badge" data-name-zh="${escapeHtml(zh2)}" data-name-en="${escapeHtml(en)}" data-plugin-id="${escapeHtml(info.id)}" title="${escapeHtml(displayText)}">${escapeHtml(displayText)}</span>`;
                    }).join('')
                    : `<span style="color:#999;font-size:12px;">${img.is_builtin_r_environment ? (ctx.currentLang==='zh'?'内置 R 环境（所有 R 插件共用）':'Built-in R environment (shared by R plugins)') : (ctx.currentLang==='zh'?'无':'None')}</span>`;
                const pluginCellHtml = matchedPlugins.length > 0
                    ? `<div class="docker-badges-wrap">${pluginBadges}<span class="docker-badges-ellipsis" style="display:none" title="${ctx.currentLang==='zh'?'展开':'Expand'}">${ctx.currentLang==='zh'?'展开':'Expand'}</span></div>`
                    : pluginBadges;
                const actionHtml = `<button class="docker-del-btn" data-r-environment="${img.is_builtin_r_environment ? '1' : '0'}" data-id="${escapeHtml(img.id)}" data-repo="${escapeHtml(img.local_ref || img.original_ref || img.original_repo || img.repo)}" title="${t('docker-delete-btn')}"><i class="fas fa-trash-alt"></i> ${t('docker-delete-btn')}</button>`;
                const tr = document.createElement('tr');
                tr.innerHTML = `
                    <td class="docker-img-name" data-image-repo="${escapeHtml(displayName)}" data-image-tag="${escapeHtml(img.tag || '')}" data-image-full="${escapeHtml(fullName)}" title="${escapeHtml(imageTooltip)}"><i class="fas fa-cube" style="color:#e65100;margin-right:6px;font-size:11px"></i>${escapeHtml(displayName)}</td>
                    <td class="docker-plugins-col">${pluginCellHtml}</td>
                    <td class="docker-img-size" style="text-align:center">${img.size}</td>
                    <td style="text-align:center">${actionHtml}</td>
                `;
                tbody.appendChild(tr);
            });
            table.appendChild(tbody);
            localList.appendChild(table);
            requestAnimationFrame(reflowDockerBadges);
            localList.querySelectorAll('.docker-badges-ellipsis').forEach(ellipsis => {
                ellipsis.addEventListener('click', (e) => {
                    e.stopPropagation();
                    const wrap = ellipsis.closest('.docker-badges-wrap');
                    const badges = wrap.querySelectorAll('.docker-plugin-badge');
                    const isExpanded = wrap.dataset.expanded === '1';
                    if (isExpanded) {
                        wrap.dataset.expanded = '0';
                        reflowDockerBadges();
                    } else {
                        wrap.dataset.expanded = '1';
                        badges.forEach(b => b.style.display = '');
                        wrap.style.flexWrap = 'wrap';
                        wrap.style.overflow = 'visible';
                        ellipsis.textContent = ctx.currentLang === 'zh' ? '收起' : 'Collapse';
                        ellipsis.title = ctx.currentLang === 'zh' ? '收起' : 'Collapse';
                    }
                });
            });
            localList.querySelectorAll('.docker-del-btn').forEach(btn => {
                btn.onclick = async () => {
                    const imageId = btn.dataset.id;
                    const imageRepo = btn.dataset.repo || '';
                    const builtinR = btn.dataset.rEnvironment === '1';
                    const warning = builtinR ? (ctx.currentLang === 'zh'
                        ? '这是内置 R 运行环境。确定删除吗？删除后 R 分析将暂不可用，已有 R 包和分析结果不会删除。软件会先保存离线恢复归档（需要额外磁盘空间），失败则不会删除。之后可在 R 环境窗口恢复。'
                        : 'Delete the built-in R environment? R analyses will be unavailable until restored. Packages and results are preserved. An offline recovery archive will be saved first (requires disk space); deletion is cancelled if this fails. Restore it from the R environment dialog.') : t('docker-confirm-delete');
                    const ok = await _showInlineConfirm(warning, {
                        title: ctx.currentLang === 'zh' ? '删除镜像' : 'Delete Image',
                        okText: ctx.currentLang === 'zh' ? '删除' : 'Delete',
                        cancelText: ctx.currentLang === 'zh' ? '取消' : 'Cancel',
                        danger: true
                    });
                    if (!ok) return;
                    btn.disabled = true;
                    btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i>';
                    try {
                        const res = await post('/podman/images/remove', { image_id: imageId, repo: imageRepo, confirm_r_environment: builtinR }, builtinR ? 1800000 : 60000);
                        if (res.status === 'success') {
                            if (res.r_environment_removed) showRImageInstallDialog('', () => loadLocalImages());
                            _lastLocalImagesData = null;
                            _lastLocalImagesTime = 0;
                            await loadLocalImages();
                            loadDockerInfo();
                            if (typeof window.__checkRRuntime === 'function') {
                                window.__checkRRuntime();
                            }
                        }
                        else {
                            const errMsg = res.message || '';
                            const friendlyMsg = errMsg.includes('Failed to fetch') || errMsg.includes('NetworkError')
                                ? (ctx.currentLang === 'zh' ? '网络请求失败，后端可能正在处理中，请稍后刷新重试' : 'Network request failed, backend may be processing. Please refresh and retry later')
                                : errMsg;
                            await _showInlineAlert(t('failed_prefix') + friendlyMsg);
                            _lastLocalImagesData = null;
                            _lastLocalImagesTime = 0;
                            setTimeout(() => loadLocalImages(), 2000);
                            btn.disabled = false;
                            btn.innerHTML = `<i class="fas fa-trash-alt"></i> ${t('docker-delete-btn')}`;
                        }
                    } catch(e) {
                        await _showInlineAlert(t('failed_prefix') + e.message);
                        btn.disabled = false;
                        btn.innerHTML = `<i class="fas fa-trash-alt"></i> ${t('docker-delete-btn')}`;
                    }
                };
            });
            localList.querySelectorAll('.docker-plugin-badge').forEach(badge => {
                badge.addEventListener('contextmenu', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const pluginId = badge.dataset.pluginId;
                    const pluginName = badge.title || badge.textContent;
                    if (!pluginId) return;
                    document.querySelectorAll('.badge-ctx-menu').forEach(m => m.remove());
                    const menu = document.createElement('div');
                    menu.className = 'badge-ctx-menu';
                    menu.style.cssText = 'position:fixed;z-index:999999;background:#fff;border:1px solid #e0e0e0;border-radius:6px;box-shadow:0 2px 12px rgba(0,0,0,0.15);padding:4px 0;min-width:140px;';
                    menu.style.left = e.clientX + 'px';
                    menu.style.top = e.clientY + 'px';
                    const item = document.createElement('div');
                    item.style.cssText = 'padding:6px 16px;cursor:pointer;font-size:13px;color:#c62828;display:flex;align-items:center;gap:6px;';
                    item.innerHTML = `<i class="fas fa-trash-alt"></i> ${ctx.currentLang==='zh'?'卸载此插件':'Uninstall Plugin'}`;
                    item.onmouseenter = () => item.style.background = '#fce4ec';
                    item.onmouseleave = () => item.style.background = '';
                    item.onclick = async () => {
                        menu.remove();
                        const ok = await _showInlineConfirm(ctx.currentLang==='zh' ? `确定卸载插件「${pluginName}」吗？` : `Uninstall plugin "${pluginName}"?`, {
                            title: ctx.currentLang === 'zh' ? '卸载插件' : 'Uninstall Plugin',
                            okText: ctx.currentLang === 'zh' ? '卸载' : 'Uninstall',
                            cancelText: ctx.currentLang === 'zh' ? '取消' : 'Cancel',
                            danger: true
                        });
                        if (!ok) return;
                        try {
                            const res = await post('/uninstall-plugin', { pluginId });
                            if (res.status === 'success') {
                                await init();
                                loadLocalImages();
                            } else {
                                await _showInlineAlert((ctx.currentLang==='zh'?'卸载失败：':'Uninstall failed: ') + (res.message || ''));
                            }
                        } catch(err) { await _showInlineAlert((ctx.currentLang==='zh'?'卸载失败：':'Uninstall failed: ') + err.message); }
                    };
                    menu.appendChild(item);
                    document.body.appendChild(menu);
                    const closeMenu = () => { menu.remove(); document.removeEventListener('click', closeMenu); };
                    setTimeout(() => document.addEventListener('click', closeMenu), 0);
                });
            });
        }

        if (!contentEl._dockerResizeHandler) {
            contentEl._dockerResizeHandler = () => {
                if (!contentEl.isConnected) {
                    window.removeEventListener('resize', contentEl._dockerResizeHandler);
                    return;
                }
                if (!isDockerViewActive()) return;
                resetDockerBadgesLayout();
            };
            window.addEventListener('resize', contentEl._dockerResizeHandler);
        }
        if (!contentEl._dockerTabSwitchHandler) {
            contentEl._dockerTabSwitchHandler = (e) => {
                if (!contentEl.isConnected) {
                    window.removeEventListener('app-tab-switched', contentEl._dockerTabSwitchHandler);
                    return;
                }
                if (e && e.detail && e.detail.tabId === 'sys-docker') {
                    resetDockerBadgesLayout();
                    if (!_lastContainersData || Date.now() - _lastContainersTime > 3000) {
                        loadContainerList();
                    }
                    loadLocalImages();
                    if (!_dockerEventsSource) _startDockerEventsListener();
                } else {
                    _stopDockerEventsListener();
                }
            };
            window.addEventListener('app-tab-switched', contentEl._dockerTabSwitchHandler);
        }

        // Search Docker Hub
        const normalizeDockerSearchText = (text) => String(text || '')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '');

        const scoreDockerSearchHit = (name, desc, rawQuery) => {
            const q = normalizeDockerSearchText(rawQuery);
            if (!q) return 0;

            const nameRaw = String(name || '').toLowerCase();
            const descRaw = String(desc || '').toLowerCase();
            const nameNorm = normalizeDockerSearchText(nameRaw);
            const descNorm = normalizeDockerSearchText(descRaw);

            // 1) 名称包含优先，确保像 "hetseq" 这类关键词能快速命中包含该串的镜像。
            if (nameNorm === q) return 100000;
            const idx = nameNorm.indexOf(q);
            if (idx >= 0) return 90000 - idx;

            // 2) 原始名称包含（保留分隔符语义，例如 namespace/repo）。
            const rawIdx = nameRaw.indexOf(String(rawQuery || '').toLowerCase().trim());
            if (rawIdx >= 0) return 80000 - rawIdx;

            // 3) 名称子序列匹配（轻量模糊匹配）。
            let qi = 0;
            let gapPenalty = 0;
            let lastPos = -1;
            for (let i = 0; i < nameNorm.length && qi < q.length; i++) {
                if (nameNorm[i] === q[qi]) {
                    if (lastPos >= 0) gapPenalty += Math.max(0, i - lastPos - 1);
                    lastPos = i;
                    qi++;
                }
            }
            if (qi === q.length) return 50000 - Math.min(gapPenalty, 2000);

            // 4) 描述包含作为弱匹配。
            if (descNorm.includes(q)) return 10000;

            return -1;
        };

        const rankDockerSearchResults = (items, rawQuery) => {
            const ranked = (items || []).map(item => {
                const score = scoreDockerSearchHit(item.name || '', item.description || '', rawQuery);
                return { item, score, stars: Number(item.star_count || 0) };
            }).filter(x => x.score >= 0);

            ranked.sort((a, b) => {
                if (b.score !== a.score) return b.score - a.score;
                if (b.stars !== a.stars) return b.stars - a.stars;
                return String(a.item.name || '').localeCompare(String(b.item.name || ''));
            });
            return ranked.map(x => x.item);
        };

        async function showDockerImageDetailDialog(imageName, fallbackDesc) {
            const zh = ctx.currentLang === 'zh';
            const dlg = document.createElement('dialog');
            dlg.className = 'docker-detail-dialog';
            dlg.innerHTML = `
                <div class="docker-detail-header">
                    <div class="docker-detail-title"><i class="fas fa-cube"></i> ${zh ? '镜像详情' : 'Image Details'}</div>
                    <button class="docker-detail-close" title="${zh ? '关闭' : 'Close'}"><i class="fas fa-times"></i></button>
                </div>
                <div class="docker-detail-body">
                    <div class="docker-detail-loading"><i class="fas fa-spinner fa-spin"></i> ${zh ? '正在加载详情...' : 'Loading details...'}</div>
                </div>
            `;

            const closeDlg = () => {
                try { dlg.close(); } catch(e) {}
                try { dlg.remove(); } catch(e) {}
            };
            dlg.querySelector('.docker-detail-close').onclick = closeDlg;
            dlg.addEventListener('cancel', (e) => { e.preventDefault(); closeDlg(); });
            document.body.appendChild(dlg);
            dlg.showModal();

            const body = dlg.querySelector('.docker-detail-body');
            try {
                const resp = await fetch(auxApiUrl(`/podman/images/detail?image=${encodeURIComponent(imageName)}`));
                const data = await resp.json();
                if (!data || data.status !== 'success') {
                    throw new Error((data && data.message) || (zh ? '无法获取镜像详情' : 'Failed to fetch image detail'));
                }

                const stars = Number(data.star_count || 0).toLocaleString();
                const pulls = Number(data.pull_count || 0).toLocaleString();
                const arch = (data.architectures && data.architectures.length > 0)
                    ? data.architectures.join(', ')
                    : (zh ? '未知' : 'Unknown');
                const desc = data.description || fallbackDesc || '';
                const fullDesc = data.full_description || '';
                const updated = data.last_updated || '-';
                const official = data.is_official ? (zh ? '是' : 'Yes') : (zh ? '否' : 'No');
                const hubUrl = data.hub_url || '';

                body.innerHTML = `
                    <div class="docker-detail-main-name"><i class="fas fa-cube"></i> ${escapeHtml(data.image || imageName)}</div>
                    <div class="docker-detail-grid">
                        <div class="docker-detail-item"><span>${zh ? 'Tag' : 'Tag'}</span><b>${escapeHtml(data.tag || 'latest')}</b></div>
                        <div class="docker-detail-item"><span>${zh ? '官方镜像' : 'Official'}</span><b>${official}</b></div>
                        <div class="docker-detail-item"><span>${zh ? 'Stars' : 'Stars'}</span><b>${stars}</b></div>
                        <div class="docker-detail-item"><span>${zh ? '拉取次数' : 'Pulls'}</span><b>${pulls}</b></div>
                        <div class="docker-detail-item"><span>${zh ? '镜像大小' : 'Image Size'}</span><b>${escapeHtml(data.size_str || '-')}</b></div>
                        <div class="docker-detail-item"><span>${zh ? '最近更新' : 'Last Updated'}</span><b>${escapeHtml(updated)}</b></div>
                        <div class="docker-detail-item docker-detail-item-wide"><span>${zh ? '支持架构' : 'Architectures'}</span><b>${escapeHtml(arch)}</b></div>
                        <div class="docker-detail-item docker-detail-item-wide"><span>Docker Hub</span><b>${hubUrl ? `<a href="${escapeHtml(hubUrl)}" target="_blank" rel="noopener">${escapeHtml(hubUrl)}</a>` : '-'}</b></div>
                    </div>
                    <div class="docker-detail-section">
                        <div class="docker-detail-section-title">${zh ? '简介' : 'Description'}</div>
                        <div class="docker-detail-text">${escapeHtml(desc || (zh ? '暂无简介' : 'No description'))}</div>
                    </div>
                    ${fullDesc ? `
                    <div class="docker-detail-section">
                        <div class="docker-detail-section-title">README</div>
                        <div class="docker-detail-text docker-detail-readme">${escapeHtml(fullDesc)}</div>
                    </div>` : ''}
                    ${data.warning ? `<div class="docker-detail-warning"><i class="fas fa-exclamation-triangle"></i> ${escapeHtml(data.warning)}</div>` : ''}
                `;
            } catch (e) {
                body.innerHTML = `<div class="docker-status docker-error"><i class="fas fa-exclamation-triangle"></i> ${escapeHtml(e.message || String(e))}</div>`;
            }
        }

        async function searchDockerHub() {
            const requestedTarget = parseDockerImageSearchTarget(searchInput.value);
            const query = requestedTarget.repository;
            if (!query) return;
            searchResults.innerHTML = `<div class="docker-status"><i class="fas fa-spinner fa-spin"></i> ${t('community-loading')}</div>`;
            try {
                const resp = await fetch(auxApiUrl(`/podman/images/search?q=${encodeURIComponent(query)}&verify=1&limit=100`));
                const data = await resp.json();
                if (data.status === 'error') { searchResults.innerHTML = `<div class="docker-status docker-error">${data.message}</div>`; return; }
                const results = data.results || [];
                const rankedResults = rankDockerSearchResults(results, query);
                const finalResults = (rankedResults.length > 0 ? rankedResults : results).slice(0, 50);
                if (finalResults.length === 0) { searchResults.innerHTML = `<div class="docker-status">${ctx.currentLang==='zh'?'未找到相关镜像':'No images found'}</div>`; return; }
                searchResults.innerHTML = '';
                finalResults.forEach(r => {
                    const resultImageRef = imageRefForDockerSearchResult(r.name, requestedTarget);
                    const card = document.createElement('div');
                    card.className = 'docker-search-card';
                    card.setAttribute('role', 'button');
                    card.setAttribute('tabindex', '0');
                    const stars = r.star_count || 0;
                    const official = r.is_official ? `<span class="docker-official"><i class="fas fa-check-circle"></i> Official</span>` : '';
                    card.innerHTML = `
                        <div class="docker-search-card-header">
                            <span class="docker-search-name"><i class="fas fa-cube" style="color:#e65100;margin-right:4px"></i>${escapeHtml(resultImageRef)}</span>
                            <span class="docker-search-size" style="color:#888;font-size:12px;margin-left:6px;"><i class="fas fa-spinner fa-spin" style="font-size:10px;"></i></span>
                            ${official}
                            <span class="docker-stars"><i class="fas fa-star"></i> ${stars}</span>
                        </div>
                        <div class="docker-search-desc">${escapeHtml(r.description || '')}</div>
                        <div class="docker-search-actions">
                            <button class="docker-pull-btn"><i class="fas fa-download"></i> ${t('docker-pull-btn')}</button>
                        </div>
                    `;
                    // Async fetch image size from Docker Hub
                    (async () => {
                        try {
                            const sizeResp = await fetch(auxApiUrl(`/podman/images/hub-size?image=${encodeURIComponent(resultImageRef)}`));
                            const sizeData = await sizeResp.json();
                            const sizeEl = card.querySelector('.docker-search-size');
                            if (sizeData.status === 'success' && sizeData.full_size > 0) {
                                sizeEl.innerHTML = `<i class="fas fa-hdd" style="font-size:10px;margin-right:2px;"></i>${sizeData.size_str}`;
                                sizeEl.title = ctx.currentLang==='zh' ? '压缩后大小' : 'Compressed size';
                            } else {
                                sizeEl.innerHTML = '';
                            }
                        } catch(e) {
                            const sizeEl = card.querySelector('.docker-search-size');
                            if (sizeEl) sizeEl.innerHTML = '';
                        }
                    })();
                    // Add progress bar element after pull button
                    const progressWrap = document.createElement('div');
                    progressWrap.className = 'docker-pull-progress-wrap';
                    progressWrap.style.display = 'none';
                    progressWrap.innerHTML = `<div class="docker-pull-progress-bar"><div class="docker-pull-progress-fill"></div></div><span class="docker-pull-progress-text">0%</span>`;
                    card.appendChild(progressWrap);

                    const pullBtn = card.querySelector('.docker-pull-btn');
                    card.addEventListener('click', () => {
                        showDockerImageDetailDialog(resultImageRef, r.description || '');
                    });
                    card.addEventListener('keydown', (e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            showDockerImageDetailDialog(resultImageRef, r.description || '');
                        }
                    });

                    pullBtn.onclick = (e) => {
                        e.stopPropagation();
                        pullBtn.disabled = true;
                        pullBtn.innerHTML = `<i class="fas fa-spinner fa-spin"></i> ${t('docker-pulling')}`;
                        progressWrap.style.display = 'flex';
                        const fill = progressWrap.querySelector('.docker-pull-progress-fill');
                        const pctText = progressWrap.querySelector('.docker-pull-progress-text');
                        fill.classList.add('is-indeterminate');
                        pctText.textContent = ctx.currentLang==='zh' ? '正在准备...' : 'Preparing...';

                        fetch(auxApiUrl('/podman/images/pull'), {
                            method: 'POST',
                            headers: {'Content-Type': 'application/json'},
                            body: JSON.stringify({ image: resultImageRef })
                        }).then(response => {
                            if (!response.ok || !response.body) {
                                throw new Error(`HTTP ${response.status}`);
                            }
                            const reader = response.body.getReader();
                            const decoder = new TextDecoder();
                            let buffer = '';
                            let hasReceivedProgress = false;
                            let completed = false;
                            function read() {
                                reader.read().then(({done, value}) => {
                                    if (done) {
                                        if (!completed) {
                                            pullBtn.innerHTML = `<i class="fas fa-download"></i> ${t('docker-pull-btn')}`;
                                            pullBtn.disabled = false;
                                            progressWrap.style.display = 'none';
                                            alert(t('failed_prefix') + (ctx.currentLang === 'zh' ? '拉取连接已结束，但后端未确认镜像已写入本地。' : 'Pull stream ended before the backend confirmed the image locally.'));
                                        }
                                        return;
                                    }
                                    buffer += decoder.decode(value, {stream: true});
                                    const lines = buffer.split('\n');
                                    buffer = lines.pop();
                                    lines.forEach(line => {
                                        if (!line.startsWith('data: ')) return;
                                        try {
                                            const evt = JSON.parse(line.slice(6));
                                            if (evt.type === 'progress') {
                                                hasReceivedProgress = true;
                                                fill.classList.remove('is-indeterminate');
                                                fill.style.width = evt.percent + '%';
                                                const statusText = evt.status || '';
                                                let phaseLabel = '';
                                                if (statusText === 'Downloading' || statusText === 'downloading') {
                                                    phaseLabel = ctx.currentLang === 'zh' ? '下载中' : 'Downloading';
                                                } else if (statusText === 'Extracting' || statusText === 'extracting') {
                                                    phaseLabel = ctx.currentLang === 'zh' ? '解压中' : 'Extracting';
                                                } else if (statusText === 'Verifying' || statusText === 'verifying') {
                                                    phaseLabel = ctx.currentLang === 'zh' ? '正在校验本地镜像' : 'Verifying local image';
                                                } else if (statusText === 'Pull complete' || statusText === 'Already exists') {
                                                    phaseLabel = ctx.currentLang === 'zh' ? '完成' : 'Done';
                                                }
                                                if (evt.total > 0 && evt.total > 1000) {
                                                    const mb = (evt.current / 1048576).toFixed(1);
                                                    const totalMb = (evt.total / 1048576).toFixed(1);
                                                    pctText.textContent = `${evt.percent}% ${phaseLabel ? phaseLabel + ' ' : ''}${mb}/${totalMb} MB`;
                                                } else if (evt.total > 0) {
                                                    pctText.textContent = `${evt.percent}% ${phaseLabel ? phaseLabel + ' ' : ''}${evt.current}/${evt.total}`;
                                                } else {
                                                    pctText.textContent = `${evt.percent}%${phaseLabel ? ' ' + phaseLabel : ''}`;
                                                }
                                            } else if (evt.type === 'status') {
                                                const statusText = evt.status || '';
                                                if (statusText) {
                                                    const layerId = evt.id ? `[${evt.id}] ` : '';
                                                    if (!hasReceivedProgress) {
                                                        fill.classList.add('is-indeterminate');
                                                        pctText.textContent = layerId + statusText;
                                                    }
                                                }
                                            } else if (evt.type === 'done') {
                                                completed = true;
                                                pullBtn.innerHTML = `<i class="fas fa-check"></i> ${ctx.currentLang==='zh'?'完成':'Done'}`;
                                                pullBtn.classList.add('docker-pull-done');
                                                fill.classList.remove('is-indeterminate');
                                                fill.style.width = '100%';
                                                pctText.textContent = '100%';
                                                _lastLocalImagesData = null;
                                                _lastLocalImagesTime = 0;
                                                setTimeout(async () => {
                                                    await loadLocalImages();
                                                    loadDockerInfo();
                                                    if (typeof window.__checkRRuntime === 'function') {
                                                        window.__checkRRuntime();
                                                    }
                                                }, 500);
                                            } else if (evt.type === 'error') {
                                                completed = true;
                                                fill.classList.remove('is-indeterminate');
                                                pullBtn.innerHTML = `<i class="fas fa-download"></i> ${t('docker-pull-btn')}`;
                                                pullBtn.disabled = false;
                                                progressWrap.style.display = 'none';
                                                alert(t('failed_prefix') + (evt.message || ''));
                                            }
                                        } catch(ex) {}
                                    });
                                    read();
                                });
                            }
                            read();
                        }).catch(e => {
                            fill.classList.remove('is-indeterminate');
                            pullBtn.innerHTML = `<i class="fas fa-download"></i> ${t('docker-pull-btn')}`;
                            pullBtn.disabled = false;
                            progressWrap.style.display = 'none';
                            alert(t('failed_prefix') + e.message);
                        });
                    };
                    searchResults.appendChild(card);
                });
            } catch(e) {
                searchResults.innerHTML = `<div class="docker-status docker-error">${e.message}</div>`;
            }
        }

        searchBtn.onclick = searchDockerHub;
        searchInput.onkeydown = (e) => { if (e.key === 'Enter') searchDockerHub(); };
        loadDockerInfo();
        loadContainerList();
        loadLocalImages();

        let _dockerEventsSource = null;
        let _dockerEventsDebounce = null;
        let _dockerEventsReconnectTimer = null;
        let _dockerEventsReconnectDelay = 3000;
        let _dockerEventsHasConnectedOnce = false;
        let _pendingContainerRefresh = false;
        let _pendingImageRefresh = false;
        let _pendingForceFresh = false;

        function _dockerEventsNeeded() {
            return contentEl.isConnected && isDockerViewActive() && !document.hidden;
        }

        function _stopDockerEventsListener() {
            stopContainerLogStream();
            if (_dockerEventsDebounce) {
                clearTimeout(_dockerEventsDebounce);
                _dockerEventsDebounce = null;
            }
            _pendingContainerRefresh = _pendingImageRefresh = _pendingForceFresh = false;
            if (_dockerEventsReconnectTimer) {
                clearTimeout(_dockerEventsReconnectTimer);
                _dockerEventsReconnectTimer = null;
            }
            if (_dockerEventsSource) {
                try { _dockerEventsSource.close(); } catch(e) {}
                _dockerEventsSource = null;
            }
        }

        function _scheduleDockerEventsReconnect() {
            if (_dockerEventsReconnectTimer || !_dockerEventsNeeded()) return;
            const delay = _dockerEventsReconnectDelay;
            _dockerEventsReconnectDelay = Math.min(60000, _dockerEventsReconnectDelay * 2);
            _dockerEventsReconnectTimer = setTimeout(() => {
                _dockerEventsReconnectTimer = null;
                if (_dockerEventsNeeded()) _startDockerEventsListener();
            }, delay);
        }
        function _onDockerEvent(evt) {
            const action = String(evt?.Action || evt?.action || '').toLowerCase();
            const type = String(evt?.Type || evt?.type || '').toLowerCase();
            if (type === 'container') {
                _pendingContainerRefresh = true;
                _pendingForceFresh = true;
            } else if (type === 'image') {
                _pendingImageRefresh = true;
                _lastLocalImagesTime = 0;
                statusResources['r-runtime'].invalidate();
            } else return;
            // Keep a fixed flush deadline: continuous events must not starve updates.
            if (_dockerEventsDebounce) return;
            _dockerEventsDebounce = setTimeout(() => {
                _dockerEventsDebounce = null;
                const containers = _pendingContainerRefresh, images = _pendingImageRefresh;
                const forceFresh = _pendingForceFresh;
                _pendingContainerRefresh = _pendingImageRefresh = _pendingForceFresh = false;
                if (!_dockerEventsNeeded()) return;
                if (forceFresh) {
                    _lastContainersData = null;
                    _lastContainersTime = 0;
                }
                if (containers) loadContainerList(forceFresh);
                if (images) loadLocalImages();
            }, 250);
        }
        function _startDockerEventsListener() {
            if (_dockerEventsSource || !_dockerEventsNeeded()) return;
            if (!ctx.AUX_API_BASE) {
                backendReadyPromise.then(() => _startDockerEventsListener());
                return;
            }
            try {
                _dockerEventsSource = new EventSource(auxApiUrl('/podman/events'));
                _dockerEventsSource.onopen = () => {
                    const wasReconnect = _dockerEventsHasConnectedOnce;
                    _dockerEventsHasConnectedOnce = true;
                    _dockerEventsReconnectDelay = 3000;
                    if (wasReconnect) {
                        loadContainerList(true);
                        _lastLocalImagesTime = 0;
                        loadLocalImages();
                    }
                };
                _dockerEventsSource.onmessage = (event) => {
                    try {
                        const evt = JSON.parse(event.data);
                        if (evt.type === 'hello' || evt.type === 'heartbeat') return;
                        const action = evt.Action || evt.action || '';
                        const typ = evt.Type || evt.type || '';
                        if (typ === 'container' || typ === 'image') {
                            _onDockerEvent(evt);
                        }
                    } catch(ex) {}
                };
                _dockerEventsSource.onerror = () => {
                    _stopDockerEventsListener();
                    _scheduleDockerEventsReconnect();
                };
            } catch(e) {}
        }
        if (!contentEl._dockerVisibilityHandler) {
            contentEl._dockerVisibilityHandler = () => {
                if (!contentEl.isConnected) {
                    document.removeEventListener('visibilitychange', contentEl._dockerVisibilityHandler);
                    _stopDockerEventsListener();
                    return;
                }
                if (_dockerEventsNeeded()) _startDockerEventsListener();
                else _stopDockerEventsListener();
            };
            document.addEventListener('visibilitychange', contentEl._dockerVisibilityHandler);
        }
        _startDockerEventsListener();
        tabs[tabId].reconnectEvents = () => {
            _stopDockerEventsListener();
            _startDockerEventsListener();
        };
        viewStatus.bind(contentEl, ['plugins', 'r-runtime', 'runtime'], keys => {
            const dirty = Array.isArray(keys) && keys.length > 0;
            if (dirty) {
                _lastLocalImagesData = null;
                _lastLocalImagesTime = 0;
                _lastDockerInfoData = null;
                _lastDockerInfoTime = 0;
                invalidateDockerPanelCache();
            }
            return Promise.allSettled([loadLocalImages(dirty), loadDockerInfo()]);
        }, () => {
            _stopDockerEventsListener();
            clearTimeout(imageRetryTimer);
            if (_containerStatsEventSource) _containerStatsEventSource.close();
            window.removeEventListener('resize', contentEl._dockerResizeHandler);
            window.removeEventListener('app-tab-switched', contentEl._dockerTabSwitchHandler);
            document.removeEventListener('visibilitychange', contentEl._dockerVisibilityHandler);
        });
    }, opts);
}

module.exports = { openDockerImagesTab };
