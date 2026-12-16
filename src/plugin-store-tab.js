// ==========================================
// 插件商店面板 (Lazy-loaded from renderer.js)
// ==========================================
function openPluginStoreTab(pluginId = '', ctx = {}) {
    const {
        _cleanPluginStoreText, _pluginStoreCategory, _pluginStoreDeveloper, _pluginStoreDownloadCount, _pluginStoreKind, _pluginStoreSearchText, _showToast, _sortPluginStoreByDownloads, createTabFrame, escapeHtml, finishAutoCloseInstallLog, getCategoryLabel, getPluginText, init, ipcRenderer, log, switchTab, t, tabs
    } = ctx;
    const tabId = 'sys-plugin-store';
    if (tabs[tabId]) {
        if (pluginId) tabs[tabId].showStorePlugin(pluginId);
        switchTab(tabId);
        return;
    }

    createTabFrame(tabId, t('nav-plugin-store'), (contentEl) => {
        tabs[tabId] = {
            id: tabId,
            type: 'plugin-store',
            logUI: null,
            storePlugins: [],
            storeFilter: 'all',
            storeQuery: pluginId,
            storeTargetId: pluginId,
            storeSortByDownloads: false,
            storeCategoryMode: false,
            storeCurrentCategory: '',
            storeLoaded: false,
            renderStore: null
        };

        contentEl.innerHTML = `
            <div class="tool-header plugin-store-header">
                <div class="plugin-store-heading">
                    <div class="tool-title plugin-store-title-el"><i class="fas fa-store"></i> ${t('plugin-store-title')}</div>
                    <div class="plugin-store-count-card" title="${t('plugin-store-published-count-hint')}">
                        <i class="fas fa-puzzle-piece"></i>
                        <span class="plugin-store-count-value">—</span>
                        <span class="plugin-store-count-label">${t('plugin-store-published-count')}</span>
                    </div>
                </div>
                <div class="plugin-store-toolbar">
                    <label class="plugin-store-view-toggle plugin-store-download-toggle">
                        <input type="checkbox" class="plugin-store-download-sort">
                        <span>${t('plugin-store-sort-downloads')}</span>
                    </label>
                    <label class="plugin-store-view-toggle plugin-store-category-toggle">
                        <input type="checkbox" class="plugin-store-category-mode">
                        <span>${t('plugin-store-browse-by-category')}</span>
                    </label>
                    <div class="plugin-store-segments">
                        <button class="plugin-store-filter active" data-filter="all">${t('plugin-store-all')}</button>
                        <button class="plugin-store-filter" data-filter="cli">${t('plugin-store-cli')}</button>
                        <button class="plugin-store-filter" data-filter="r">${t('plugin-store-r')}</button>
                        <button class="plugin-store-filter" data-filter="installed">${t('plugin-store-installed')}</button>
                    </div>
                    <div class="plugin-store-search-wrap">
                        <i class="fas fa-search"></i>
                        <input class="plugin-store-search" type="text" placeholder="${t('plugin-store-search')}">
                    </div>
                    <button class="plugin-store-refresh" title="${t('plugin-store-refresh')}"><i class="fas fa-sync-alt"></i></button>
                </div>
            </div>
            <div class="plugin-store-body">
                <div class="plugin-store-list"></div>
            </div>`;

        const titleEl = contentEl.querySelector('.plugin-store-title-el');
        const storeCountCard = contentEl.querySelector('.plugin-store-count-card');
        const storeCountValue = contentEl.querySelector('.plugin-store-count-value');
        const storeCountLabel = contentEl.querySelector('.plugin-store-count-label');
        const listEl = contentEl.querySelector('.plugin-store-list');
        const searchInput = contentEl.querySelector('.plugin-store-search');
        searchInput.value = pluginId;
        const refreshBtn = contentEl.querySelector('.plugin-store-refresh');
        const downloadSortInput = contentEl.querySelector('.plugin-store-download-sort');
        const categoryModeInput = contentEl.querySelector('.plugin-store-category-mode');
        let installLogPanel = null;
        let activeStoreInstallCount = 0;
        let storeInstallHadFailure = false;
        let storeInstallRefreshPending = false;

        const syncChrome = () => {
            if (titleEl) titleEl.innerHTML = `<i class="fas fa-store"></i> ${t('plugin-store-title')}`;
            if (storeCountCard) storeCountCard.title = t('plugin-store-published-count-hint');
            if (storeCountValue) {
                storeCountValue.textContent = tabs[tabId].storeLoaded
                    ? Number(tabs[tabId].storePlugins.length).toLocaleString(ctx.currentLang === 'zh' ? 'zh-CN' : 'en-US')
                    : '—';
            }
            if (storeCountLabel) storeCountLabel.textContent = t('plugin-store-published-count');
            const downloadToggleText = contentEl.querySelector('.plugin-store-download-toggle span');
            if (downloadToggleText) downloadToggleText.textContent = t('plugin-store-sort-downloads');
            if (downloadSortInput) downloadSortInput.checked = !!tabs[tabId].storeSortByDownloads;
            const categoryToggleText = contentEl.querySelector('.plugin-store-category-toggle span');
            if (categoryToggleText) categoryToggleText.textContent = t('plugin-store-browse-by-category');
            if (categoryModeInput) categoryModeInput.checked = !!tabs[tabId].storeCategoryMode;
            const filterLabels = {
                all: t('plugin-store-all'),
                cli: t('plugin-store-cli'),
                r: t('plugin-store-r'),
                installed: t('plugin-store-installed')
            };
            contentEl.querySelectorAll('.plugin-store-filter').forEach(btn => {
                btn.textContent = filterLabels[btn.dataset.filter] || btn.dataset.filter;
                btn.classList.toggle('active', btn.dataset.filter === tabs[tabId].storeFilter);
            });
            if (searchInput) searchInput.placeholder = t('plugin-store-search');
            if (refreshBtn) refreshBtn.title = t('plugin-store-refresh');
        };

        const filteredPlugins = (includeCategory) => {
            const filter = tabs[tabId].storeFilter || 'all';
            const query = String(tabs[tabId].storeQuery || '').trim().toLowerCase();
            const targetId = tabs[tabId].storeTargetId;
            const currentCategory = String(tabs[tabId].storeCurrentCategory || '');
            return (tabs[tabId].storePlugins || []).filter(p => {
                const kind = _pluginStoreKind(p);
                if (filter === 'cli' && kind !== 'cli') return false;
                if (filter === 'r' && kind !== 'r') return false;
                if (filter === 'installed' && !p.installed) return false;
                if (targetId ? p.id !== targetId : query && !_pluginStoreSearchText(p).includes(query)) return false;
                if (includeCategory && currentCategory && _pluginStoreCategory(p) !== currentCategory) return false;
                return true;
            });
        };

        const visiblePlugins = () => {
            const plugins = filteredPlugins(true);
            return tabs[tabId].storeSortByDownloads
                ? _sortPluginStoreByDownloads(plugins)
                : plugins;
        };

        const categoryGroups = () => {
            const groups = new Map();
            filteredPlugins(false).forEach(p => {
                const category = _pluginStoreCategory(p) || t('unknown_category');
                if (!groups.has(category)) {
                    groups.set(category, { category, plugins: [], cli: 0, r: 0, installed: 0 });
                }
                const group = groups.get(category);
                group.plugins.push(p);
                if (_pluginStoreKind(p) === 'r') group.r += 1;
                else group.cli += 1;
                if (p.installed) group.installed += 1;
            });
            return Array.from(groups.values()).sort((a, b) => a.category.localeCompare(b.category, ctx.currentLang === 'zh' ? 'zh-CN' : 'en'));
        };

        const closeInstallLog = () => {
            if (installLogPanel) {
                try { installLogPanel.remove(); } catch (e) {}
                installLogPanel = null;
            }
            if (window.__pluginStoreInstallLogUI && (!tabs[tabId] || window.__pluginStoreInstallLogUI === tabs[tabId].logUI)) {
                window.__pluginStoreInstallLogUI = null;
            }
            if (tabs[tabId]) tabs[tabId].logUI = null;
        };

        const openInstallLog = () => {
            if (installLogPanel && contentEl.contains(installLogPanel)) {
                const existingBox = installLogPanel.querySelector('.local-log-box');
                if (existingBox) {
                    tabs[tabId].logUI = existingBox;
                    window.__pluginStoreInstallLogUI = existingBox;
                    return existingBox;
                }
            }
            installLogPanel = document.createElement('div');
            installLogPanel.className = 'local-log-container plugin-store-install-log';
            installLogPanel.dataset.autoCloseLog = 'true';
            installLogPanel.innerHTML = `
                <div class="local-log-header plugin-store-install-log-header">
                    <span><i class="fas fa-terminal"></i> ${t('plugin-store-log-title')}</span>
                    <button class="plugin-store-install-log-close" title="${ctx.currentLang === 'zh' ? '关闭' : 'Close'}"><i class="fas fa-times"></i></button>
                </div>
                <div class="local-log-box"></div>`;
            contentEl.appendChild(installLogPanel);
            const box = installLogPanel.querySelector('.local-log-box');
            const closeBtn = installLogPanel.querySelector('.plugin-store-install-log-close');
            if (closeBtn) closeBtn.onclick = closeInstallLog;
            tabs[tabId].logUI = box;
            window.__pluginStoreInstallLogUI = box;
            return box;
        };

        const appendInstallOkLog = (plugin, isUpdate) => {
            const name = _cleanPluginStoreText(getPluginText(plugin.name)) || plugin.id;
            log(`[PLUGIN-UPDATE] ${isUpdate ? 'Update' : 'Install'} OK ✅ ${name}`);
        };

        const actionLabel = (p) => {
            if (p.incompatible) return t('plugin-store-incompatible');
            if (p.status === 'update_available') return t('plugin-store-update');
            if (p.status === 'installed') return t('plugin-store-installed');
            return t('plugin-store-install');
        };

        const renderStore = () => {
            syncChrome();
            const all = tabs[tabId].storePlugins || [];

            if (!all.length) {
                listEl.innerHTML = `<div class="plugin-store-status"><i class="fas fa-box-open"></i> ${t('plugin-store-empty')}</div>`;
                return;
            }

            if (tabs[tabId].storeCategoryMode && !tabs[tabId].storeCurrentCategory) {
                const groups = categoryGroups();
                if (!groups.length) {
                    listEl.innerHTML = `<div class="plugin-store-status"><i class="fas fa-folder-open"></i> ${t('plugin-store-category-empty')}</div>`;
                    return;
                }
                listEl.innerHTML = groups.map(g => `
                    <button class="plugin-store-category-card" data-category="${escapeHtml(encodeURIComponent(g.category))}">
                        <div class="plugin-store-category-icon"><i class="fas fa-folder-tree"></i></div>
                        <div class="plugin-store-category-main">
                            <div class="plugin-store-category-title">${escapeHtml(g.category)}</div>
                            <div class="plugin-store-category-meta">
                                <span>${g.plugins.length} ${ctx.currentLang === 'zh' ? '个插件' : 'plugins'}</span>
                                ${g.cli ? `<span>CLI ${g.cli}</span>` : ''}
                                ${g.r ? `<span>R ${g.r}</span>` : ''}
                                ${g.installed ? `<span>${t('plugin-store-installed')} ${g.installed}</span>` : ''}
                            </div>
                        </div>
                        <i class="fas fa-chevron-right"></i>
                    </button>`).join('');
                listEl.querySelectorAll('.plugin-store-category-card').forEach(card => {
                    card.onclick = () => {
                        try { tabs[tabId].storeCurrentCategory = decodeURIComponent(card.dataset.category || ''); } catch (e) { tabs[tabId].storeCurrentCategory = card.dataset.category || ''; }
                        renderStore();
                    };
                });
                return;
            }

            const plugins = visiblePlugins();
            if (!plugins.length) {
                listEl.innerHTML = `<div class="plugin-store-status"><i class="fas fa-search"></i> ${t('plugin-store-no-match')}</div>`;
                return;
            }

            const categoryHeader = (tabs[tabId].storeCategoryMode && tabs[tabId].storeCurrentCategory)
                ? `<div class="plugin-store-category-breadcrumb">
                    <button class="plugin-store-back-categories"><i class="fas fa-arrow-left"></i> ${t('plugin-store-back-categories')}</button>
                    <span><i class="fas fa-folder-tree"></i> ${escapeHtml(tabs[tabId].storeCurrentCategory)}</span>
                </div>`
                : '';

            listEl.innerHTML = categoryHeader + plugins.map(p => {
                const kind = _pluginStoreKind(p);
                const kindLabel = kind === 'r' ? t('plugin-store-r') : t('plugin-store-cli');
                const name = _cleanPluginStoreText(getPluginText(p.name)) || p.id;
                const desc = _cleanPluginStoreText(getPluginText(p.description)) || '';
                const category = _pluginStoreCategory(p);
                const remoteVersion = p.remoteVersion || p.version || '0.0.0';
                const localVersion = p.localVersion && p.localVersion !== '0.0.0' ? p.localVersion : '';
                const docker = p.docker_image ? `<span><i class="fas fa-cube"></i> ${escapeHtml(p.docker_image)}</span>` : '';
                const packages = Array.isArray(p.packages) && p.packages.length
                    ? `<span><i class="fas fa-cubes"></i> ${escapeHtml(p.packages.slice(0, 6).join(', '))}${p.packages.length > 6 ? '...' : ''}</span>`
                    : '';
                const minApp = p.min_app_version ? `<span>${t('plugin-store-min-app')}: ${escapeHtml(p.min_app_version)}</span>` : '';
                const local = localVersion ? `<span>${t('plugin-store-local-version')}: ${escapeHtml(localVersion)}</span>` : '';
                const developerName = _pluginStoreDeveloper(p);
                const developer = developerName ? `<span>${t('plugin-store-developer')}: ${escapeHtml(developerName)}</span>` : '';
                const installCount = p.install_count_available && Number.isFinite(Number(p.install_count))
                    ? Number(p.install_count).toLocaleString(ctx.currentLang === 'zh' ? 'zh-CN' : 'en-US')
                    : '—';
                const installCountMeta = `<span class="plugin-store-install-count" title="${escapeHtml(t('plugin-store-install-count-hint'))}"><i class="fas fa-download"></i> ${t('plugin-store-install-count')}: ${escapeHtml(installCount)}</span>`;
                const disabled = p.incompatible || p.status === 'installed';
                const actionClass = p.status === 'update_available' ? ' update' : (p.status === 'installed' ? ' installed' : '');
                return `
                    <div class="plugin-store-card" data-plugin-id="${escapeHtml(p.id)}">
                        <div class="plugin-store-card-top">
                            <div class="plugin-store-card-icon ${kind === 'r' ? 'r' : 'cli'}">
                                <i class="${kind === 'r' ? 'fab fa-r-project' : 'fas fa-terminal'}"></i>
                            </div>
                            <div class="plugin-store-card-main">
                                <div class="plugin-store-card-title">${escapeHtml(name)}</div>
                                <div class="plugin-store-card-meta">
                                    <span class="plugin-store-kind ${kind}">${kindLabel}</span>
                                    <span>${t('plugin-store-version')}: ${escapeHtml(remoteVersion)}</span>
                                    ${local}
                                    ${minApp}
                                    ${developer}
                                </div>
                            </div>
                            <button class="plugin-store-action${actionClass}" data-plugin-id="${escapeHtml(p.id)}" ${disabled ? 'disabled' : ''}>
                                ${actionLabel(p)}
                            </button>
                        </div>
                        <div class="plugin-store-card-desc">${escapeHtml(desc)}</div>
                        <div class="plugin-store-card-foot">
                            <span><i class="fas fa-folder-tree"></i> ${escapeHtml(category)}</span>
                            ${installCountMeta}
                            ${docker}
                            ${packages}
                        </div>
                    </div>`;
            }).join('');

            const backBtn = listEl.querySelector('.plugin-store-back-categories');
            if (backBtn) {
                backBtn.onclick = () => {
                    tabs[tabId].storeCurrentCategory = '';
                    renderStore();
                };
            }

            listEl.querySelectorAll('.plugin-store-action').forEach(btn => {
                btn.onclick = async () => {
                    const pluginId = btn.dataset.pluginId;
                    const plugin = (tabs[tabId].storePlugins || []).find(p => p.id === pluginId);
                    if (!plugin || plugin.incompatible || plugin.status === 'installed') return;
                    const isUpdate = plugin.status === 'update_available';
                    if (activeStoreInstallCount === 0) {
                        storeInstallHadFailure = false;
                        storeInstallRefreshPending = false;
                    }
                    activeStoreInstallCount += 1;
                    btn.disabled = true;
                    btn.innerHTML = `<i class="fas fa-spinner fa-spin"></i> ${isUpdate ? t('plugin-store-updating') : t('plugin-store-installing')}`;
                    openInstallLog();

                    const progressHandler = (event, data) => {
                        if (data && data.id === pluginId && data.percent !== undefined && Number(data.percent) > 0) {
                            btn.textContent = data.percent + '%';
                        }
                    };
                    ipcRenderer.on('plugin-update-download-progress', progressHandler);

                    try {
                        const ret = await ipcRenderer.invoke('plugin-update-download', {
                            ...plugin,
                            remoteVersion: plugin.remoteVersion || plugin.version
                        });
                        if (ret && ret.ok) {
                            _showToast(isUpdate ? t('plugin-store-updated-toast') : t('plugin-store-installed-toast'), 'success', 3500);
                            appendInstallOkLog(plugin, isUpdate);
                            storeInstallRefreshPending = true;
                            plugin.status = 'installed';
                            plugin.installed = true;
                            plugin.localVersion = plugin.remoteVersion || plugin.version || plugin.localVersion;
                            btn.classList.remove('update');
                            btn.classList.add('installed');
                            btn.innerHTML = `OK <span style="color:#00c853;font-weight:900;">✅</span>`;
                        } else {
                            storeInstallHadFailure = true;
                            btn.disabled = false;
                            btn.textContent = actionLabel(plugin);
                            log(`[PLUGIN-UPDATE] Install failed: ${(ret && ret.reason) || 'unknown error'}`);
                        }
                    } catch (e) {
                        storeInstallHadFailure = true;
                        btn.disabled = false;
                        btn.textContent = actionLabel(plugin);
                        log(`[PLUGIN-UPDATE] Install failed: ${e.message || String(e)}`);
                    } finally {
                        ipcRenderer.removeListener('plugin-update-download-progress', progressHandler);
                        activeStoreInstallCount = Math.max(0, activeStoreInstallCount - 1);
                        if (activeStoreInstallCount === 0) {
                            if (storeInstallHadFailure && installLogPanel) {
                                finishAutoCloseInstallLog(installLogPanel, {state:'failed'}, installLogPanel.querySelector('.local-log-box'));
                            }
                            closeInstallLog();
                            if (storeInstallRefreshPending) {
                                await init();
                                await loadStore(false, { silent: true });
                                storeInstallRefreshPending = false;
                            } else renderStore();
                        }
                    }
                };
            });
        };

        async function loadStore(forceRefresh = false, opts = {}) {
            const silent = !!(opts && opts.silent);
            syncChrome();
            if (!silent && !tabs[tabId].storeLoaded) {
                listEl.innerHTML = `<div class="plugin-store-status"><i class="fas fa-spinner fa-spin"></i> ${t('plugin-store-loading')}</div>`;
            }
            try {
                const res = await ipcRenderer.invoke('plugin-store-list', { forceRefresh });
                if (!res || !res.ok) throw new Error((res && res.reason) || 'Store unavailable');
                const bodyEl = contentEl.querySelector('.plugin-store-body');
                const prevScroll = bodyEl ? bodyEl.scrollTop : 0;
                tabs[tabId].storePlugins = Array.isArray(res.plugins) ? res.plugins : [];
                tabs[tabId].storeLoaded = true;
                renderStore();
                if (bodyEl && silent) bodyEl.scrollTop = prevScroll;
                const store = tabs[tabId];
                const plugins = store.storePlugins;
                const needCounts = forceRefresh || !res.install_count_meta?.available || !!res.install_count_meta?.stale;
                if (needCounts) {
                    ipcRenderer.invoke('plugin-store-install-counts', { forceRefresh }).then(counts => {
                        if (!counts || !counts.ok || tabs[tabId] !== store || store.storePlugins !== plugins) return;
                        plugins.forEach(plugin => {
                            plugin.install_count = counts.counts[plugin.id] || 0;
                            plugin.install_count_available = true;
                        });
                        if (activeStoreInstallCount === 0) {
                            const scrollTop = bodyEl ? bodyEl.scrollTop : 0;
                            renderStore();
                            if (bodyEl) bodyEl.scrollTop = scrollTop;
                        }
                    }).catch(() => {});
                }
            } catch (e) {
                if (!silent || !tabs[tabId].storeLoaded) {
                    listEl.innerHTML = `<div class="plugin-store-status plugin-store-error"><i class="fas fa-exclamation-triangle"></i> ${t('plugin-store-error')}<br><small>${escapeHtml(e.message || String(e))}</small></div>`;
                }
            }
        }

        const onRegistryUpdated = (_event, res) => {
            if (!contentEl.isConnected || !res || !res.ok || !Array.isArray(res.plugins)) return;
            const store = tabs[tabId];
            if (!store) return;
            const bodyEl = contentEl.querySelector('.plugin-store-body');
            const prevScroll = bodyEl ? bodyEl.scrollTop : 0;
            store.storePlugins = res.plugins;
            store.storeLoaded = true;
            if (activeStoreInstallCount === 0) {
                renderStore();
                if (bodyEl) bodyEl.scrollTop = prevScroll;
            }
        };
        if (typeof ipcRenderer?.on === 'function') {
            ipcRenderer.on('plugin-store-registry-updated', onRegistryUpdated);
        }
        tabs[tabId].dispose = () => {
            if (typeof ipcRenderer?.removeListener === 'function') {
                ipcRenderer.removeListener('plugin-store-registry-updated', onRegistryUpdated);
            }
        };

        tabs[tabId].renderStore = renderStore;
        tabs[tabId].showStorePlugin = targetId => {
            const store = tabs[tabId];
            store.storeFilter = 'all';
            store.storeSortByDownloads = false;
            store.storeCategoryMode = false;
            store.storeCurrentCategory = '';
            store.storeTargetId = targetId;
            store.storeQuery = searchInput.value = targetId;
            if (store.storeLoaded) renderStore();
        };

        contentEl.querySelectorAll('.plugin-store-filter').forEach(btn => {
            btn.onclick = () => {
                tabs[tabId].storeFilter = btn.dataset.filter || 'all';
                tabs[tabId].storeCurrentCategory = '';
                renderStore();
            };
        });
        downloadSortInput.onchange = () => {
            tabs[tabId].storeSortByDownloads = !!downloadSortInput.checked;
            if (tabs[tabId].storeSortByDownloads) {
                tabs[tabId].storeFilter = 'all';
                tabs[tabId].storeCategoryMode = false;
                tabs[tabId].storeCurrentCategory = '';
            }
            renderStore();
        };
        categoryModeInput.onchange = () => {
            tabs[tabId].storeCategoryMode = !!categoryModeInput.checked;
            if (tabs[tabId].storeCategoryMode) tabs[tabId].storeSortByDownloads = false;
            tabs[tabId].storeCurrentCategory = '';
            renderStore();
        };
        searchInput.oninput = () => {
            tabs[tabId].storeTargetId = '';
            tabs[tabId].storeQuery = searchInput.value || '';
            tabs[tabId].storeCurrentCategory = '';
            renderStore();
        };
        refreshBtn.onclick = () => loadStore(true);

        loadStore();
    });
}

module.exports = { openPluginStoreTab };
