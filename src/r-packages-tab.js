// ==========================================
// R 包管理面板 (Lazy-loaded from renderer.js)
// ==========================================
function extractRPkgName(spec) {
    const raw = String(spec || '').trim();
    if (!raw) return '';
    if (/^r-?universe::/i.test(raw)) {
        const parts = raw.replace(/^r-?universe::/i, '').split('/').filter(Boolean);
        return parts.length >= 2 ? parts[1] : raw;
    }
    const noRef = raw.split('@')[0];
    if (/^https?:\/\/github\.com\//i.test(noRef)) {
        const segs = noRef.replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').split('/').filter(Boolean);
        if (segs.length >= 2) {
            if (segs.length >= 5 && segs[2] === 'tree') {
                const last = segs[segs.length - 1];
                if (!/^(r|pkg|package)$/i.test(last) && /^[A-Za-z][A-Za-z0-9._]*$/.test(last)) return last;
            }
            return segs[1];
        }
    }
    if (/^github::/i.test(noRef) || noRef.includes('/')) {
        const segs = noRef.replace(/^github::/i, '').replace(/\.git$/i, '').split('/').filter(Boolean);
        if (segs.length >= 2) {
            const last = segs[segs.length - 1];
            if (segs.length >= 3 && !/^(r|pkg|package)$/i.test(last) && /^[A-Za-z][A-Za-z0-9._]*$/.test(last)) return last;
            return segs[1];
        }
    }
    return raw;
}

function openRPackagesTab(opts, ctx = {}) {
    const {
        _pluginStoreSearchText, _showInlineConfirm, _showToast, appendArchivedInstallEvent, auxApiUrl, backendReadyPromise, createTabFrame, escapeHtml, fetchRPackages, fetchRRuntimeStatus, finishAutoCloseInstallLog, getPluginText, notifyStatusChanged, post, readInstallStatus, readStatusJson, scheduleWebContentsFocusRestore, setNonOverlappingInterval, switchTab, t, tabs, viewStatus
    } = ctx;
    const tabId = 'sys-r-packages';
    if (tabs[tabId]) { switchTab(tabId); return; }
    createTabFrame(tabId, t('nav-r-packages'), (contentEl) => {
        tabs[tabId] = { id: tabId, type: 'r-packages' };
        const zh = ctx.currentLang === 'zh';

        // Gather R plugin info
        let rPluginList = ctx.allPlugins.filter(p => p.type && String(p.type).toLowerCase().startsWith('r'));
        let pluginInfoList = rPluginList.map(p => ({
            id: p.id,
            name: p.name,
            icon: p.icon || 'fa-cube',
            icon_color: p.icon_color || '#e91e63',
            packages: p.packages || [],
            source: p
        }));
        // Collect all packages used by plugins
        const allPluginPkgs = new Set();
        pluginInfoList.forEach(pi => pi.packages.forEach(pk => allPluginPkgs.add(pk)));

        contentEl.innerHTML = `
            <div class="tool-header" style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;">
                <div class="tool-title rpkg-title-el"><i class="fas fa-cubes"></i> ${t('r-packages-title')}</div>
                <button class="rpkg-refresh-btn" title="${t('r-pkg-refresh-btn')}"><i class="fas fa-sync-alt"></i> <span class="rpkg-refresh-label">${t('r-pkg-refresh-btn')}</span></button>
            </div>
            <div class="rpkg-panel">
                <div class="rpkg-install-section" style="margin-top:0;margin-bottom:18px;">
                    <div class="rpkg-section-header rpkg-install-header-el"><i class="fas fa-download"></i> <span>${zh ? '安装 R 包' : 'Install R Packages'}</span></div>
                    <div class="rpkg-install-bar">
                        <div class="rpkg-mirror-selector">
                            <label class="rpkg-mirror-label-el">${t('r-pkg-mirror-label')}:</label>
                            <select class="rpkg-mirror-select">
                                <option value="auto" selected>${zh ? '自动（推荐）' : 'Automatic (recommended)'}</option>
                                <option value="https://cloud.r-project.org">CRAN (Global)</option>
                                <option value="https://mirrors.tuna.tsinghua.edu.cn/CRAN">清华 Tsinghua</option>
                                <option value="https://mirrors.ustc.edu.cn/CRAN">中科大 USTC</option>
                                <option value="https://mirrors.nju.edu.cn/CRAN">南京大学 NJU</option>
                                <option value="https://mirrors.zju.edu.cn/CRAN">浙江大学 ZJU</option>
                                <option value="https://cran.rstudio.com">RStudio</option>
                            </select>
                        </div>
                        <div class="rpkg-install-input-wrap">
                            <input type="search" class="rpkg-install-input" autocomplete="off" aria-label="${zh ? '检索 R 包名称' : 'Search R package names'}" placeholder="${t('r-pkg-install-placeholder')}">
                            <button class="rpkg-search-btn" type="button"><i class="fas fa-search"></i> <span>${zh ? '搜索' : 'Search'}</span></button>
                            <button class="rpkg-main-install-btn" disabled><i class="fas fa-download"></i> ${zh ? '安装所选' : 'Install Selected'} (0)</button>
                        </div>
                    </div>
                    <div class="rpkg-selected-packages"></div>
                    <div class="rpkg-package-search-results" aria-live="polite"></div>
                    <div class="rpkg-install-log" data-auto-close-log="true" id="rpkg-install-log-${tabId}" style="display:none">
                        <div class="rpkg-log-header">
                            <span><i class="fas fa-terminal"></i> <span class="rpkg-log-title-el">${t('r-pkg-install-log')}</span></span>
                            <button class="rpkg-log-close"><i class="fas fa-times"></i></button>
                        </div>
                        <div class="rpkg-log-content"></div>
                    </div>
                </div>
                <div class="rpkg-section">
                    <div class="rpkg-section-header rpkg-plugin-header-el"><i class="fas fa-puzzle-piece"></i> <span>${zh ? 'R 插件依赖包' : 'R Plugin Dependencies'}</span></div>
                    <label class="plugin-store-search-wrap rpkg-plugin-search-wrap" style="max-width:none;width:100%;box-sizing:border-box;margin-bottom:12px;">
                        <i class="fas fa-search"></i>
                        <input class="plugin-store-search rpkg-plugin-search-input" type="search" placeholder="${t('r-pkg-search-hint')}" aria-label="${t('r-pkg-search-hint')}" autocomplete="off">
                    </label>
                    <div id="rpkg-table-wrap-${tabId}">
                        <div class="rpkg-status"><i class="fas fa-spinner fa-spin"></i> ${t('r-pkg-loading')}</div>
                    </div>
                </div>
                <div class="rpkg-section" style="margin-top:24px;">
                    <div class="rpkg-section-header rpkg-eco-header-el"><i class="fas fa-sitemap"></i> <span>${zh ? '插件生态间接依赖' : 'Plugin Ecosystem Dependencies'}</span></div>
                    <div id="rpkg-eco-wrap-${tabId}">
                        <div class="rpkg-status"><i class="fas fa-spinner fa-spin"></i> ${t('r-pkg-loading')}</div>
                    </div>
                </div>
                <div class="rpkg-section" style="margin-top:24px;">
                    <div class="rpkg-section-header rpkg-other-header-el"><i class="fas fa-archive"></i> <span>${zh ? '独立 / 未关联 R 包' : 'Standalone / Unlinked R Packages'}</span></div>
                    <div id="rpkg-other-wrap-${tabId}">
                        <div class="rpkg-status"><i class="fas fa-spinner fa-spin"></i> ${t('r-pkg-loading')}</div>
                    </div>
                </div>
            </div>`;

        const tableWrap = contentEl.querySelector(`#rpkg-table-wrap-${tabId}`);
        const ecoWrap = contentEl.querySelector(`#rpkg-eco-wrap-${tabId}`);
        const otherWrap = contentEl.querySelector(`#rpkg-other-wrap-${tabId}`);
        const refreshBtn = contentEl.querySelector('.rpkg-refresh-btn');
        const installInput = contentEl.querySelector('.rpkg-install-input');
        const installBtn = contentEl.querySelector('.rpkg-main-install-btn');
        const mirrorSelect = contentEl.querySelector('.rpkg-mirror-select');
        const pluginSearchInput = contentEl.querySelector('.rpkg-plugin-search-input');
        const logPanel = contentEl.querySelector(`#rpkg-install-log-${tabId}`);
        const logContent = logPanel.querySelector('.rpkg-log-content');
        const logCloseBtn = logPanel.querySelector('.rpkg-log-close');

        const isRpkgViewActive = () => contentEl.classList.contains('active');

        let installedSet = new Set();
        let builtinSet = new Set();
        let pkgMetaMap = new Map();
        let ecoExpanded = false;
        let ecoFilterText = '';
        let _installing = false;

        const searchBtn = contentEl.querySelector('.rpkg-search-btn');
        const searchResults = contentEl.querySelector('.rpkg-package-search-results');
        const selectedWrap = contentEl.querySelector('.rpkg-selected-packages');
        const selectedPackages = new Map();
        let candidatePackages = [], searchState = 'idle', searchMessage = '';
        let searchSequence = 0, searchTimer = null, searchController = null;

        function isSpecInstalled(specOrName, installedLowerSet) {
            const pkgName = extractRPkgName(specOrName);
            return installedSet.has(pkgName) || installedLowerSet.has(pkgName.toLowerCase());
        }

        function appendDiagnosisLine(diag) {
            if (!diag) return;
            const zh = ctx.currentLang === 'zh';
            const summary = (zh ? diag.summary_zh : diag.summary_en) || '';
            const hint = (zh ? diag.hint_zh : diag.hint_en) || '';
            if (!summary) return;
            const failedList = Array.isArray(diag.failed_packages) && diag.failed_packages.length > 0
                ? ` (${diag.failed_packages.join(', ')})`
                : '';
            const msg = `${summary}${failedList}${hint ? ' ' + hint : ''}`;
            logContent.insertAdjacentHTML('beforeend', `<div style="color:#d32f2f;font-weight:600;margin-top:4px">[${escapeHtml(diag.code || 'DIAGNOSIS')}] ${escapeHtml(msg)}</div>`);
            logContent.scrollTop = logContent.scrollHeight;
        }

        function renderPackageSearch() {
            const zh = ctx.currentLang === 'zh';
            const installed = new Set([...installedSet].map(name => name.toLowerCase()));
            for (const [key, spec] of selectedPackages.entries()) {
                if (isSpecInstalled(spec, installed) || installed.has(key)) selectedPackages.delete(key);
            }
            installBtn.disabled = _installing || selectedPackages.size === 0;
            installBtn.innerHTML = `<i class="fas fa-download"></i> ${zh ? '安装所选' : 'Install Selected'} (${selectedPackages.size})`;
            searchBtn.querySelector('span').textContent = zh ? '搜索' : 'Search';
            installInput.setAttribute('aria-label', zh ? '检索 R 包名称或 GitHub 仓库' : 'Search R package or GitHub repo');
            selectedWrap.innerHTML = [...selectedPackages.entries()].map(([key, spec]) =>
                `<button type="button" class="rpkg-selected-chip" data-key="${escapeHtml(key)}" data-spec="${escapeHtml(spec)}" ${_installing ? 'disabled' : ''} aria-label="${zh ? '取消选择' : 'Deselect'} ${escapeHtml(spec)}">${escapeHtml(spec)} ×</button>`).join('');
            let status = zh ? '输入包名或 GitHub 仓库 (owner/repo) 检索，勾选后安装。' : 'Search by package name or GitHub repo (owner/repo), then select and install.';
            if (searchState === 'loading') status = zh ? '正在检索，请稍候…' : 'Searching…';
            if (searchState === 'error') status = zh ? '在线检索失败，请检查网络或切换镜像源后重试。' : (searchMessage || 'Search failed. Check the network or change the mirror and retry.');
            if (searchState === 'done') status = candidatePackages.length
                ? `${zh ? '找到' : 'Found'} ${candidatePackages.length} ${zh ? '个匹配包' : 'matching packages'}`
                : (zh ? '没有找到匹配的包，请尝试完整包名或 owner/repo。' : 'No matching packages. Try a full package name or owner/repo.');
            if (searchState === 'done' && candidatePackages.length) status += zh ? '。Linux 二进制包优先安装，GitHub 源将自动走加速代理。' : '. Linux binaries are preferred and GitHub sources use accelerated mirrors.';
            searchResults.innerHTML = `<div class="rpkg-search-message ${searchState === 'error' ? 'is-error' : ''}" role="status">${escapeHtml(status)}</div>`;
            if (searchState === 'done') {
                const rows = candidatePackages.map(item => {
                    const name = item.package;
                    const spec = item.spec || name;
                    const key = spec.toLowerCase();
                    const isInstalled = isSpecInstalled(spec, installed) || installed.has(name.toLowerCase());
                    return `<label class="rpkg-package-result">
                        <input type="checkbox" data-key="${escapeHtml(key)}" data-spec="${escapeHtml(spec)}" data-package="${escapeHtml(name)}" ${selectedPackages.has(key) ? 'checked' : ''} ${isInstalled || _installing ? 'disabled' : ''}>
                        <span class="rpkg-package-name">${escapeHtml(name)}<small>${escapeHtml(item.title || '')}</small></span>
                        <span class="rpkg-package-source">${escapeHtml(item.source)}</span>
                        <span class="rpkg-package-state">${isInstalled ? (zh ? '已安装' : 'Installed') : (zh ? '未安装' : 'Not installed')}</span>
                    </label>`;
                }).join('');
                searchResults.insertAdjacentHTML('beforeend', `<div class="rpkg-package-result-list">${rows}</div>`);
            }
        }

        async function searchPackages() {
            clearTimeout(searchTimer);
            if (searchController) searchController.abort();
            const sequence = ++searchSequence, query = installInput.value.trim();
            candidatePackages = [];
            if (query.length < 2) { searchState = 'idle'; renderPackageSearch(); return; }
            searchState = 'loading'; renderPackageSearch();
            const controller = new AbortController();
            searchController = controller;
            const timeout = setTimeout(() => controller.abort(), 20000);
            try {
                const params = new URLSearchParams({q: query});
                const response = await fetch(ctx.API_BASE + '/r/search-packages?' + params, {signal: controller.signal});
                const data = await response.json();
                if (sequence !== searchSequence || !contentEl.isConnected) return;
                if (data.status !== 'success') throw new Error(data.message || 'Search failed');
                candidatePackages = data.packages || [];
                searchState = 'done';
            } catch (error) {
                if (sequence !== searchSequence || !contentEl.isConnected) return;
                searchState = 'error';
                searchMessage = error.name === 'AbortError' ? (ctx.currentLang === 'zh' ? '请求超时' : 'Request timed out') : error.message;
            } finally {
                clearTimeout(timeout);
                if (sequence === searchSequence && contentEl.isConnected) renderPackageSearch();
            }
        }

        installInput.oninput = (event) => {
            if (event.isComposing) return;
            clearTimeout(searchTimer); ++searchSequence;
            if (searchController) searchController.abort();
            candidatePackages = []; searchState = 'idle'; renderPackageSearch();
            if (installInput.value.trim().length >= 2) searchTimer = setTimeout(() => searchPackages(), 300);
        };
        installInput.oncompositionend = () => installInput.oninput({isComposing: false});
        searchBtn.onclick = () => searchPackages();
        installInput.onkeydown = event => {
            if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); searchPackages(); }
        };
        searchResults.onchange = event => {
            const input = event.target.closest('input[data-spec]');
            if (!input || _installing) return;
            const key = input.dataset.key || input.dataset.spec.toLowerCase();
            if (input.checked) selectedPackages.set(key, input.dataset.spec);
            else selectedPackages.delete(key);
            renderPackageSearch();
        };
        selectedWrap.onclick = event => {
            const chip = event.target.closest('[data-key]');
            if (chip && !_installing) { selectedPackages.delete(chip.dataset.key); renderPackageSearch(); }
        };
        contentEl._refreshRPackageSearch = renderPackageSearch;
        renderPackageSearch();

        // Load mirror
        backendReadyPromise.then(() => fetch(ctx.API_BASE + '/r/repo', {signal: AbortSignal.timeout(5000)})).then(r=>r.json()).then(d => {
            if (d.repo_mode) mirrorSelect.value = d.repo_mode;
            else if (d.repos) mirrorSelect.value = d.repos;
        }).catch(()=>{});
        mirrorSelect.onchange = async () => {
            const result = await post('/r/set-repo', {repo: mirrorSelect.value}, 10000);
            if (result.status === 'success') notifyStatusChanged('r-runtime');
        };

        function formatPkgTooltip(pkgName, meta, zh) {
            const ver = meta && meta.version && meta.version !== '?' && meta.version !== 'image' ? ` (${meta.version})` : '';
            let tip = `${pkgName}${ver}`;
            if (meta && Array.isArray(meta.required_by) && meta.required_by.length > 0) {
                const more = (meta.required_by_count || meta.required_by.length) - meta.required_by.length;
                const listText = meta.required_by.join(zh ? '、' : ', ');
                const suffix = more > 0 ? (zh ? ` 等 ${meta.required_by_count} 个` : ` (+${more} more)`) : '';
                tip += `\n${zh ? '依赖来源' : 'Required by'}: ${listText}${suffix}`;
            }
            return tip;
        }

        function createPkgBadge(pk, extraClass, zh) {
            const meta = pkgMetaMap.get(pk.toLowerCase());
            const badge = document.createElement('span');
            badge.className = extraClass ? `rpkg-pkg-badge ${extraClass}` : 'rpkg-pkg-badge';
            badge.textContent = pk;
            badge.dataset.pkg = pk;
            badge.title = formatPkgTooltip(pk, meta, zh);
            return badge;
        }

        function attachBadgeContextMenu(rootEl) {
            if (!rootEl || rootEl._rpkgCtxBound) return;
            rootEl._rpkgCtxBound = true;
            rootEl.addEventListener('contextmenu', (e) => {
                const badge = e.target.closest('.rpkg-pkg-badge');
                if (!badge || !rootEl.contains(badge)) return;
                e.preventDefault();
                e.stopPropagation();
                const pkgName = badge.dataset.pkg;
                if (!pkgName || !installedSet.has(pkgName) || builtinSet.has(pkgName)) return;
                showDeleteMenu(e, pkgName);
            });
        }

        function renderTable() {
            const zh = ctx.currentLang === 'zh';
            const pluginQuery = pluginSearchInput.value.trim().toLowerCase();
            const visiblePluginInfo = pluginQuery
                ? pluginInfoList.filter(pi => _pluginStoreSearchText(pi.source).includes(pluginQuery))
                : pluginInfoList;
            // --- Plugin dependency table ---
            if (visiblePluginInfo.length === 0) {
                tableWrap.innerHTML = `<div class="rpkg-status ${pluginQuery ? 'rpkg-plugin-filter-empty' : 'rpkg-plugin-list-empty'}">${pluginQuery ? t('plugin-store-no-match') : t('r-pkg-no-plugins')}</div>`;
            } else {
                const table = document.createElement('table');
                table.className = 'rpkg-table';
                table.innerHTML = `<thead><tr>
                    <th style="width:200px" class="rpkg-th-plugin">${t('r-pkg-col-plugin')}</th>
                    <th class="rpkg-th-packages">${t('r-pkg-col-packages')}</th>
                    <th style="width:120px" class="rpkg-th-actions">${t('r-pkg-col-actions')}</th>
                </tr></thead>`;
                const tbody = document.createElement('tbody');

                const installedLower = new Set([...installedSet].map(s => s.toLowerCase()));
                visiblePluginInfo.forEach(pi => {
                    const pkgs = pi.packages;
                    const missingPkgs = pkgs.filter(pk => !isSpecInstalled(pk, installedLower));
                    const badgeHtmlArr = pkgs.map(pk => {
                        const pkgName = extractRPkgName(pk);
                        const isInstalled = isSpecInstalled(pk, installedLower);
                        if (isInstalled) {
                            return `<span class="rpkg-pkg-badge" title="${escapeHtml(pk)} - ${t('r-pkg-badge-installed')}" data-pkg="${escapeHtml(pkgName)}">${escapeHtml(pkgName)}</span>`;
                        } else {
                            return `<span class="rpkg-pkg-badge" style="background:#fff3e0;color:#e65100;border-color:#ffe0b2;" title="${escapeHtml(pk)} - ${t('r-pkg-badge-missing')}" data-pkg="${escapeHtml(pkgName)}">${escapeHtml(pkgName)}</span>`;
                        }
                    });
                    const pkgCellHtml = pkgs.length > 0
                        ? `<div class="rpkg-badges-wrap">${badgeHtmlArr.join('')}<span class="rpkg-badges-ellipsis" style="display:none" title="${t('r-pkg-expand')}">${t('r-pkg-expand')}</span></div>`
                        : `<span style="color:#999;font-size:12px;">${zh ? '无' : 'None'}</span>`;
                    const tr = document.createElement('tr');
                    tr.innerHTML = `
                        <td class="rpkg-plugin-name" data-plugin-id="${escapeHtml(pi.id)}"><i class="fas ${pi.icon}" style="color:${pi.icon_color};margin-right:6px;font-size:11px"></i>${escapeHtml(getPluginText(pi.name))}</td>
                        <td class="rpkg-packages-col">${pkgCellHtml}</td>
                        <td style="text-align:center">${missingPkgs.length > 0
                            ? `<button class="rpkg-install-missing-btn" data-pkgs="${escapeHtml(missingPkgs.join(','))}" title="${t('r-pkg-install-all')}"><i class="fas fa-download"></i> ${missingPkgs.length}</button>`
                            : `<span style="color:#2e7d32;font-size:12px;font-weight:600"><i class="fas fa-check-circle"></i></span>`
                        }</td>
                    `;
                    tbody.appendChild(tr);
                });
                table.appendChild(tbody);
                tableWrap.innerHTML = '';
                tableWrap.appendChild(table);
            }

            // Partition non-direct, non-builtin installed packages into protected ecosystem dependencies vs standalone packages
            const allPluginPkgNames = new Set([...allPluginPkgs].map(pk => extractRPkgName(pk).toLowerCase()));
            const remainingPkgs = [...installedSet].filter(pk => !builtinSet.has(pk) && !allPluginPkgNames.has(pk.toLowerCase())).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
            const ecoPkgs = [];
            const standalonePkgs = [];
            remainingPkgs.forEach(pk => {
                const meta = pkgMetaMap.get(pk.toLowerCase());
                if (meta && meta.role === 'plugin_dep') ecoPkgs.push(pk);
                else standalonePkgs.push(pk);
            });

            // --- Plugin Ecosystem Dependencies (protected & collapsed by default) ---
            if (ecoPkgs.length === 0) {
                ecoWrap.innerHTML = `<div class="rpkg-empty-compact"><i class="fas fa-info-circle"></i> ${zh ? '暂无插件生态间接依赖' : 'No transitive plugin dependencies installed'}</div>`;
            } else {
                const ecoBox = document.createElement('div');
                ecoBox.className = 'rpkg-eco-box';
                const toolbar = document.createElement('div');
                toolbar.className = 'rpkg-eco-toolbar';
                toolbar.innerHTML = `
                    <div class="rpkg-eco-meta">
                        <span class="rpkg-other-count">${ecoPkgs.length} ${zh ? '个底层依赖包' : 'transitive dependencies'}</span>
                        <div class="rpkg-eco-hint">${zh ? '由已安装 R 插件或图形运行时自动依赖，不建议删除' : 'Required by installed R plugins or the graphics runtime. Removing these packages is not recommended.'}</div>
                    </div>
                    <button type="button" class="rpkg-eco-toggle-btn">
                        <i class="fas ${ecoExpanded ? 'fa-chevron-up' : 'fa-chevron-down'}"></i>
                        <span>${ecoExpanded ? (zh ? '收起' : 'Collapse') : (zh ? '展开查看' : 'Expand')}</span>
                    </button>`;
                const body = document.createElement('div');
                body.className = 'rpkg-eco-body';
                if (!ecoExpanded) body.style.display = 'none';

                const filterWrap = document.createElement('label');
                filterWrap.className = 'rpkg-eco-filter-wrap';
                filterWrap.innerHTML = `<i class="fas fa-search"></i><input type="search" class="rpkg-eco-filter-input" autocomplete="off" placeholder="${zh ? '筛选底层生态依赖包...' : 'Filter transitive dependencies...'}" aria-label="${zh ? '筛选底层生态依赖包' : 'Filter transitive dependencies'}">`;
                const filterInput = filterWrap.querySelector('.rpkg-eco-filter-input');
                filterInput.value = ecoFilterText;

                const ecoBadges = document.createElement('div');
                ecoBadges.className = 'rpkg-other-badges rpkg-eco-badges';

                const renderEcoBadges = () => {
                    const q = ecoFilterText.trim().toLowerCase();
                    const shown = q
                        ? ecoPkgs.filter(pk => {
                            if (pk.toLowerCase().includes(q)) return true;
                            const meta = pkgMetaMap.get(pk.toLowerCase());
                            return meta && Array.isArray(meta.required_by) && meta.required_by.some(src => src.toLowerCase().includes(q));
                        })
                        : ecoPkgs;
                    ecoBadges.innerHTML = '';
                    if (shown.length === 0) {
                        ecoBadges.innerHTML = `<div class="rpkg-empty-compact" style="width:100%;border:none;padding:8px 0;background:transparent;">${t('plugin-store-no-match')}</div>`;
                        return;
                    }
                    const frag = document.createDocumentFragment();
                    shown.forEach(pk => frag.appendChild(createPkgBadge(pk, 'is-eco', zh)));
                    ecoBadges.appendChild(frag);
                };
                renderEcoBadges();

                filterInput.oninput = () => {
                    ecoFilterText = filterInput.value;
                    renderEcoBadges();
                };

                const toggleBtn = toolbar.querySelector('.rpkg-eco-toggle-btn');
                const toggleEco = () => {
                    ecoExpanded = !ecoExpanded;
                    body.style.display = ecoExpanded ? '' : 'none';
                    toggleBtn.innerHTML = `<i class="fas ${ecoExpanded ? 'fa-chevron-up' : 'fa-chevron-down'}"></i><span>${ecoExpanded ? (zh ? '收起' : 'Collapse') : (zh ? '展开查看' : 'Expand')}</span>`;
                };
                toolbar.onclick = (e) => {
                    if (e.target.closest('.rpkg-eco-toggle-btn') || e.target.closest('.rpkg-eco-toolbar')) {
                        toggleEco();
                    }
                };

                body.appendChild(filterWrap);
                body.appendChild(ecoBadges);
                ecoBox.appendChild(toolbar);
                ecoBox.appendChild(body);
                ecoWrap.innerHTML = '';
                ecoWrap.appendChild(ecoBox);
            }

            // --- Standalone / Unlinked packages ---
            if (standalonePkgs.length === 0) {
                otherWrap.innerHTML = `<div class="rpkg-empty-compact is-ok"><i class="fas fa-check-circle"></i> ${zh ? '当前没有未关联的独立 R 包（插件生态依赖已在上方独立保护）' : 'No unlinked standalone R packages (plugin ecosystem dependencies are protected above)'}</div>`;
            } else {
                const otherBox = document.createElement('div');
                otherBox.className = 'rpkg-other-box';
                const toolbar = document.createElement('div');
                toolbar.className = 'rpkg-other-toolbar';
                toolbar.innerHTML = `
                    <div class="rpkg-other-meta">
                        <span class="rpkg-other-count">${standalonePkgs.length} ${zh ? '个包' : 'packages'}</span>
                        <span class="rpkg-other-hint">${zh ? '手动安装或卸载插件后遗留的包（少数可选 Suggests 组件也可能在此列）' : 'Manually installed or leftover packages (optional Suggests packages may also appear here)'}</span>
                    </div>
                    <button class="rpkg-other-del-all-btn" title="${zh ? '清理全部独立 R 包' : 'Clean Up Standalone R Packages'}"><i class="fas fa-trash-alt"></i> ${zh ? '全部清理' : 'Delete All'}</button>`;
                const badgesContainer = document.createElement('div');
                badgesContainer.className = 'rpkg-other-badges';
                const frag = document.createDocumentFragment();
                standalonePkgs.forEach(pk => frag.appendChild(createPkgBadge(pk, '', zh)));
                badgesContainer.appendChild(frag);
                otherBox.appendChild(toolbar);
                otherBox.appendChild(badgesContainer);
                otherWrap.innerHTML = '';
                otherWrap.appendChild(otherBox);
            }

            // Badge overflow detection
            const updateBadgeOverflow = () => {
                if (!isRpkgViewActive()) return;
                tableWrap.querySelectorAll('.rpkg-badges-wrap').forEach(wrap => {
                    if (wrap.dataset.expanded === '1') return;
                    const badges = Array.from(wrap.querySelectorAll('.rpkg-pkg-badge'));
                    const ellipsis = wrap.querySelector('.rpkg-badges-ellipsis');
                    if (!ellipsis || badges.length === 0) return;
                    badges.forEach(b => b.style.display = '');
                    ellipsis.style.display = 'none';
                    ellipsis.textContent = t('r-pkg-expand');
                    ellipsis.title = t('r-pkg-expand');
                    wrap.style.flexWrap = 'nowrap';
                    wrap.style.overflow = 'hidden';
                    const wrapRight = wrap.getBoundingClientRect().right;
                    const reserve = 50;
                    let overflowIdx = -1;
                    for (let i = 0; i < badges.length; i++) {
                        if (badges[i].getBoundingClientRect().right > wrapRight - reserve) { overflowIdx = i; break; }
                    }
                    if (overflowIdx >= 0) {
                        for (let j = overflowIdx; j < badges.length; j++) badges[j].style.display = 'none';
                        ellipsis.style.display = '';
                    }
                });
            };
            requestAnimationFrame(updateBadgeOverflow);
            if (!contentEl._rpkgResizeHandler) {
                contentEl._rpkgResizeHandler = () => {
                    if (!tableWrap.isConnected) { window.removeEventListener('resize', contentEl._rpkgResizeHandler); return; }
                    if (!isRpkgViewActive()) return;
                    tableWrap.querySelectorAll('.rpkg-badges-wrap').forEach(wrap => {
                        if (wrap.dataset.expanded === '1') {
                            wrap.style.flexWrap = 'wrap';
                            wrap.style.overflow = 'visible';
                        } else {
                            wrap.style.flexWrap = 'nowrap';
                            wrap.style.overflow = 'hidden';
                        }
                    });
                    requestAnimationFrame(updateBadgeOverflow);
                };
                window.addEventListener('resize', contentEl._rpkgResizeHandler);
            }
            if (!contentEl._rpkgTabSwitchHandler) {
                contentEl._rpkgTabSwitchHandler = (e) => {
                    if (!tableWrap.isConnected) {
                        window.removeEventListener('app-tab-switched', contentEl._rpkgTabSwitchHandler);
                        return;
                    }
                    if (e && e.detail && e.detail.tabId === tabId) {
                        requestAnimationFrame(updateBadgeOverflow);
                    }
                };
                window.addEventListener('app-tab-switched', contentEl._rpkgTabSwitchHandler);
            }

            // Ellipsis expand/collapse click
            tableWrap.querySelectorAll('.rpkg-badges-ellipsis').forEach(ellipsis => {
                ellipsis.addEventListener('click', (e) => {
                    e.stopPropagation();
                    const wrap = ellipsis.closest('.rpkg-badges-wrap');
                    const badges = wrap.querySelectorAll('.rpkg-pkg-badge');
                    const isExpanded = wrap.dataset.expanded === '1';
                    if (isExpanded) {
                        wrap.dataset.expanded = '0';
                        updateBadgeOverflow();
                    } else {
                        wrap.dataset.expanded = '1';
                        badges.forEach(b => b.style.display = '');
                        wrap.style.flexWrap = 'wrap';
                        wrap.style.overflow = 'visible';
                        ellipsis.textContent = t('r-pkg-collapse');
                        ellipsis.title = t('r-pkg-collapse');
                    }
                });
            });

            // Install missing packages for a plugin row
            tableWrap.querySelectorAll('.rpkg-install-missing-btn').forEach(btn => {
                btn.setAttribute('tabindex', '-1');
                btn.onclick = () => {
                    if (_installing) return;
                    const pkgs = btn.dataset.pkgs.split(',').filter(Boolean);
                    if (pkgs.length === 0) return;
                    _installing = true;
                    btn.classList.add('rpkg-btn-busy');
                    btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i>';
                    logPanel.style.display = 'block';
                    logContent.innerHTML = '';
                    delete logContent.dataset.logRunId;
                    logContent._lastLogSeq = 0;
                    scheduleWebContentsFocusRestore('r-package-tab-missing-start');
                    fetch(ctx.API_BASE + '/r/install-packages', {
                        method: 'POST',
                        headers: {'Content-Type':'application/json'},
                        body: JSON.stringify({packages: pkgs, repo: mirrorSelect.value})
                    }).then(r => r.json()).then(d => {
                        if (d.job_id) {
                            scheduleWebContentsFocusRestore('r-package-tab-missing-job-created');
                            pollInstallJob(d.job_id, d.run_id);
                        } else {
                            logContent.insertAdjacentHTML('beforeend', `<div style="color:#e53935">${escapeHtml(d.message || 'Error')}</div>`);
                            finishAutoCloseInstallLog(logPanel, {...d, state:'failed'}, logContent);
                            _installing = false;
                            btn.classList.remove('rpkg-btn-busy');
                            scheduleWebContentsFocusRestore('r-package-tab-missing-error');
                        }
                    }).catch(err => {
                        logContent.insertAdjacentHTML('beforeend', `<div style="color:#e53935">${escapeHtml(err.message)}</div>`);
                        finishAutoCloseInstallLog(logPanel, {state:'failed', message:err.message}, logContent);
                        _installing = false;
                        btn.classList.remove('rpkg-btn-busy');
                        scheduleWebContentsFocusRestore('r-package-tab-missing-exception');
                    });
                };
            });

            // Delete-all button for standalone/unlinked packages only
            const delAllBtn = otherWrap.querySelector('.rpkg-other-del-all-btn');
            if (delAllBtn) {
                delAllBtn.setAttribute('tabindex', '-1');
                delAllBtn.onclick = async () => {
                    const msg = zh
                        ? `确定要删除全部 ${standalonePkgs.length} 个未关联的独立 R 包吗？\n\n插件直接依赖和受保护的插件生态依赖不会被删除。`
                        : `Delete all ${standalonePkgs.length} standalone R packages?\n\nDirect and protected plugin ecosystem dependencies will not be removed.`;
                    const confirmed = await _showInlineConfirm(
                        msg,
                        { title: zh ? '清理独立 R 包' : 'Delete Standalone R Packages', okText: zh ? '全部清理' : 'Delete All', cancelText: zh ? '取消' : 'Cancel', danger: true }
                    );
                    if (!confirmed) return;
                    delAllBtn.classList.add('rpkg-btn-busy');
                    delAllBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i>';
                    scheduleWebContentsFocusRestore('r-package-tab-delete-all-start');
                    fetch(ctx.API_BASE + '/r/delete-packages', {
                        method: 'POST',
                        headers: {'Content-Type':'application/json'},
                        body: JSON.stringify({packages: standalonePkgs})
                    }).then(r => r.json()).then(d => {
                        if (d.deleted) d.deleted.forEach(pk => {
                            const name = typeof pk === 'string' ? pk : pk.package || pk;
                            installedSet.delete(name);
                            pkgMetaMap.delete(name.toLowerCase());
                        });
                        notifyStatusChanged('r-packages');
                        scheduleWebContentsFocusRestore('r-package-tab-delete-all-finished');
                        renderTable();
                    }).catch(() => {
                        delAllBtn.classList.remove('rpkg-btn-busy');
                        _showToast(zh ? '删除失败，请稍后重试' : 'Delete failed, please try again later', 'error');
                        scheduleWebContentsFocusRestore('r-package-tab-delete-all-exception');
                        renderTable();
                    });
                };
            }

            attachBadgeContextMenu(tableWrap);
            attachBadgeContextMenu(ecoWrap);
            attachBadgeContextMenu(otherWrap);
        }

        function showDeleteMenu(e, pkgName) {
            const zh = ctx.currentLang === 'zh';
            document.querySelectorAll('.badge-ctx-menu').forEach(m => m.remove());
            const menu = document.createElement('div');
            menu.className = 'badge-ctx-menu';
            menu.style.cssText = 'position:fixed;z-index:999999;background:#fff;border:1px solid #e0e0e0;border-radius:6px;box-shadow:0 2px 12px rgba(0,0,0,0.15);padding:4px 0;min-width:140px;';
            menu.style.left = e.clientX + 'px';
            menu.style.top = e.clientY + 'px';
            const item = document.createElement('div');
            item.style.cssText = 'padding:6px 16px;cursor:pointer;font-size:13px;color:#c62828;display:flex;align-items:center;gap:6px;';
            item.innerHTML = `<i class="fas fa-trash-alt"></i> ${zh ? '删除' : 'Delete'} ${escapeHtml(pkgName)}`;
            item.onmouseenter = () => item.style.background = '#fce4ec';
            item.onmouseleave = () => item.style.background = '';
            item.onclick = async () => {
                menu.remove();
                scheduleWebContentsFocusRestore('r-package-delete-menu-click');
                const meta = pkgMetaMap.get(pkgName.toLowerCase());
                let confirmMsg = t('r-pkg-delete-pkg-confirm').replace('{pkg}', pkgName);
                if (meta && meta.role === 'plugin_dep' && Array.isArray(meta.required_by) && meta.required_by.length > 0) {
                    const srcList = meta.required_by.join(zh ? '、' : ', ');
                    confirmMsg += zh
                        ? `\n\n⚠️ 该包属于插件生态间接依赖（被 ${srcList} 等使用），删除可能导致相关 R 插件无法正常运行！`
                        : `\n\n⚠️ Required as a transitive dependency by ${srcList}. Deleting it may break those R plugins!`;
                }
                const confirmed = await _showInlineConfirm(
                    confirmMsg,
                    { title: zh ? '删除 R 包' : 'Delete R Package', okText: zh ? '删除' : 'Delete', cancelText: zh ? '取消' : 'Cancel', danger: true }
                );
                if (!confirmed) return;
                try {
                    const res = await fetch(ctx.API_BASE + '/r/delete-packages', {
                        method: 'POST', headers: {'Content-Type':'application/json'},
                        body: JSON.stringify({packages: [pkgName]})
                    });
                    const d = await res.json();
                    if (d.deleted && d.deleted.length > 0) {
                        installedSet.delete(pkgName);
                        pkgMetaMap.delete(pkgName.toLowerCase());
                        notifyStatusChanged('r-packages');
                        scheduleWebContentsFocusRestore('r-package-delete-success');
                        renderTable();
                    } else {
                        _showToast((zh ? '删除失败：' : 'Delete failed: ') + ((d.failed && d.failed[0]) ? d.failed[0].reason : 'unknown'), 'error');
                        scheduleWebContentsFocusRestore('r-package-delete-failed');
                    }
                } catch(err) {
                    _showToast((zh ? '删除失败：' : 'Delete failed: ') + err.message, 'error');
                    scheduleWebContentsFocusRestore('r-package-delete-exception');
                }
            };
            menu.appendChild(item);
            document.body.appendChild(menu);
            scheduleWebContentsFocusRestore('r-package-delete-menu-open');
            const closeMenu = () => { menu.remove(); document.removeEventListener('click', closeMenu); };
            setTimeout(() => document.addEventListener('click', closeMenu), 0);
        }

        let packageLoadSequence = 0;
        let packageRenderKey = '';
        async function loadPackages() {
            const sequence = ++packageLoadSequence;
            if (!tableWrap.querySelector('table')) {
            tableWrap.innerHTML = `<div class="rpkg-status"><i class="fas fa-spinner fa-spin"></i> ${t('r-pkg-loading')}</div>`;
            ecoWrap.innerHTML = `<div class="rpkg-status"><i class="fas fa-spinner fa-spin"></i> ${t('r-pkg-loading')}</div>`;
            otherWrap.innerHTML = `<div class="rpkg-status"><i class="fas fa-spinner fa-spin"></i> ${t('r-pkg-loading')}</div>`;
            }
            try {
                const data = await fetchRPackages();
                if (!contentEl.isConnected || sequence !== packageLoadSequence) return;
                const renderKey = JSON.stringify([data.packages, ctx.allPlugins.map(p => [p.id, p.name, p.packages, p.type]), ctx.currentLang]);
                if (renderKey === packageRenderKey && tableWrap.querySelector('table')) return;
                packageRenderKey = renderKey;
                rPluginList = ctx.allPlugins.filter(p => String(p.type || '').toLowerCase().startsWith('r'));
                pluginInfoList = rPluginList.map(p => ({id:p.id, name:p.name, icon:p.icon || 'fa-cube', icon_color:p.icon_color || '#e91e63', packages:p.packages || [], source:p}));
                allPluginPkgs.clear();
                pluginInfoList.forEach(p => p.packages.forEach(pkg => allPluginPkgs.add(pkg)));
                if (data.status === 'success') {
                    const list = data.packages || [];
                    installedSet = new Set(list.map(p => p.package));
                    builtinSet = new Set(list.filter(p => p.builtin).map(p => p.package));
                    pkgMetaMap = new Map(list.map(p => [String(p.package || '').toLowerCase(), p]));
                    renderTable();
                } else {
                    tableWrap.innerHTML = `<div class="rpkg-status" style="color:#e53935"><i class="fas fa-exclamation-triangle"></i> ${escapeHtml(data.message || 'Error')}</div>`;
                }
            } catch(err) {
                if (!contentEl.isConnected || sequence !== packageLoadSequence) return;
                tableWrap.innerHTML = `<div class="rpkg-status" style="color:#e53935"><i class="fas fa-exclamation-triangle"></i> ${escapeHtml(err.message)}</div>`;
            } finally {
                if (contentEl.isConnected && sequence === packageLoadSequence) renderPackageSearch();
            }
        }
        contentEl._refreshRPackageSections = () => renderTable();

        refreshBtn.onclick = async () => {
            refreshBtn.disabled = true;
            try {
                await readStatusJson('/r/list-packages?refresh=1', 15000);
                notifyStatusChanged('r-packages');
            } catch (error) { _showToast(String(error.message || error), 'error'); }
            finally { refreshBtn.disabled = false; }
        };
        viewStatus.bind(contentEl, ['r-packages', 'plugins', 'r-runtime'], async () => {
            await Promise.allSettled([loadPackages(), fetchRRuntimeStatus().then(data => {
                if (contentEl.isConnected && (data.repo_mode || data.repos)) mirrorSelect.value = data.repo_mode || data.repos;
            })]);
        }, () => {
            clearTimeout(searchTimer);
            if (searchController) searchController.abort();
            window.removeEventListener('resize', contentEl._rpkgResizeHandler);
            window.removeEventListener('app-tab-switched', contentEl._rpkgTabSwitchHandler);
        });
        pluginSearchInput.oninput = renderTable;

        // Install only explicitly selected search results.
        function startInstall() {
            if (_installing) return;
            const pkgs = [...selectedPackages.values()];
            if (pkgs.length === 0) return;
            _installing = true;
            renderPackageSearch();
            installBtn.classList.add('rpkg-btn-busy');
            logPanel.style.display = 'block';
            logContent.innerHTML = '';
            delete logContent.dataset.logRunId;
            logContent._lastLogSeq = 0;
            scheduleWebContentsFocusRestore('r-package-tab-start');

            fetch(ctx.API_BASE + '/r/install-packages', {
                method: 'POST',
                headers: {'Content-Type':'application/json'},
                body: JSON.stringify({packages: pkgs, repo: mirrorSelect.value})
            }).then(r => r.json()).then(d => {
                if (d.job_id) {
                    scheduleWebContentsFocusRestore('r-package-tab-job-created');
                    pollInstallJob(d.job_id, d.run_id);
                } else {
                    logContent.insertAdjacentHTML('beforeend', `<div style="color:#e53935">${escapeHtml(d.message || 'Error')}</div>`);
                    finishAutoCloseInstallLog(logPanel, {...d, state:'failed'}, logContent);
                    _installing = false;
                    installBtn.classList.remove('rpkg-btn-busy');
                    renderPackageSearch();
                    scheduleWebContentsFocusRestore('r-package-tab-error');
                }
            }).catch(err => {
                logContent.insertAdjacentHTML('beforeend', `<div style="color:#e53935">${escapeHtml(err.message)}</div>`);
                finishAutoCloseInstallLog(logPanel, {state:'failed', message:err.message}, logContent);
                _installing = false;
                installBtn.classList.remove('rpkg-btn-busy');
                renderPackageSearch();
                scheduleWebContentsFocusRestore('r-package-tab-exception');
            });
        }

        installBtn.onclick = startInstall;

        function pollInstallJob(jobId, sseRunId) {
            if (sseRunId) {
                const es = new EventSource(auxApiUrl(`/logs/stream?runId=${encodeURIComponent(sseRunId)}`));
                es.onmessage = (ev) => {
                    try {
                        const d = JSON.parse(ev.data);
                        if (d.type === 'log' && d.line) {
                            appendArchivedInstallEvent(logContent, d, 500);
                        }
                    } catch(e){}
                };
                const statusTimer = setNonOverlappingInterval(async () => {
                    try {
                        const d = await readInstallStatus(jobId, logContent);
                        if (d.state === 'done' || d.state === 'failed') {
                            clearInterval(statusTimer);
                            es.close();
                            if (d.state === 'failed' && d.diagnosis) appendDiagnosisLine(d.diagnosis);
                            _installing = false;
                            installBtn.classList.remove('rpkg-btn-busy');
                            scheduleWebContentsFocusRestore('r-package-tab-finished');
                            packageRenderKey = '';
                            notifyStatusChanged('r-packages');
                            finishAutoCloseInstallLog(logPanel, {...d, run_id:d.run_id || sseRunId}, logContent);
                        }
                    } catch(err) {
                        console.warn('Install log reconnect pending:', err);
                    }
                }, 900, contentEl, () => es.close());
            } else {
                const timer = setNonOverlappingInterval(async () => {
                    try {
                        const resp = await fetch(auxApiUrl(`/r/install-status?job_id=${encodeURIComponent(jobId)}`), { cache: 'no-store', signal: AbortSignal.timeout(10000) });
                        const d = await resp.json();
                        if (d.log && d.log.length > 0) {
                            logContent.innerHTML = d.log.map(l => {
                                const cls = l.includes('ERROR') || l.includes('ERR:') ? 'color:#e53935' : l.includes('VERIFY_OK') ? 'color:#2e7d32;font-weight:bold' : '';
                                return `<div style="${cls}">${escapeHtml(l)}</div>`;
                            }).join('');
                            logContent.scrollTop = logContent.scrollHeight;
                        }
                        if (d.state === 'done' || d.state === 'failed') {
                            clearInterval(timer);
                            if (d.state === 'failed' && d.diagnosis) appendDiagnosisLine(d.diagnosis);
                            _installing = false;
                            installBtn.classList.remove('rpkg-btn-busy');
                            scheduleWebContentsFocusRestore('r-package-tab-finished');
                            packageRenderKey = '';
                            notifyStatusChanged('r-packages');
                            finishAutoCloseInstallLog(logPanel, d, logContent);
                        }
                    } catch(err) {
                        clearInterval(timer);
                        _installing = false;
                        installBtn.classList.remove('rpkg-btn-busy');
                        renderPackageSearch();
                        logContent.insertAdjacentHTML('beforeend', `<div style="color:#e53935">${escapeHtml(err.message)}</div>`);
                        finishAutoCloseInstallLog(logPanel, {state:'failed', message:err.message}, logContent);
                        scheduleWebContentsFocusRestore('r-package-tab-poll-exception');
                    }
                }, 900, contentEl);
            }
        }

        logCloseBtn.onclick = () => { logPanel.style.display = 'none'; };

        // Initial load
        loadPackages();
    }, opts);
}

module.exports = { openRPackagesTab, extractRPkgName };
