// ==========================================
// 内置浏览器标签页 & 书签持久化管理 (Extracted from renderer.js)
// ==========================================

const BOOKMARKS_KEY = 'primigenius_browser_bookmarks';
const BOOKMARK_FAVICONS_KEY = 'primigenius_browser_favicons';

function loadCustomBookmarks() {
    try { return JSON.parse(localStorage.getItem(BOOKMARKS_KEY)) || []; } catch (e) { return []; }
}

function saveCustomBookmarks(arr) {
    localStorage.setItem(BOOKMARKS_KEY, JSON.stringify(arr));
}

function loadBookmarkFaviconCache() {
    try { return JSON.parse(localStorage.getItem(BOOKMARK_FAVICONS_KEY)) || {}; } catch (e) { return {}; }
}

function saveBookmarkFaviconCache(cache) {
    localStorage.setItem(BOOKMARK_FAVICONS_KEY, JSON.stringify(cache));
}

const BOOKMARK_FALLBACK_COLORS = [
    '#d84343', '#1976d2', '#2e7d32', '#ef6c00',
    '#7b1fa2', '#00897b', '#5d4037', '#546e7a'
];

function normalizeBookmarkUrl(rawUrl) {
    let value = String(rawUrl || '').trim();
    if (!value) return '';
    if (!/^https?:\/\//i.test(value)) value = `https://${value}`;
    try {
        const parsed = new URL(value);
        return /^https?:$/i.test(parsed.protocol) && parsed.hostname ? parsed.href : '';
    } catch (e) {
        return '';
    }
}

function bookmarkHost(url) {
    const normalized = normalizeBookmarkUrl(url);
    if (!normalized) return '';
    try { return new URL(normalized).hostname.replace(/^www\./i, ''); } catch (e) { return ''; }
}

function bookmarkMonogram(name, host) {
    const text = String(name || host || '').trim();
    if (!text) return '↗';
    const words = text.split(/\s+/).filter(Boolean);
    if (words.length > 1) {
        return words.slice(0, 2).map(word => Array.from(word)[0] || '').join('').toUpperCase();
    }
    const chars = Array.from(text.replace(/[^\p{L}\p{N}]/gu, ''));
    if (!chars.length) return '↗';
    return /^\d$/.test(chars[0]) ? chars.slice(0, 2).join('') : chars[0].toUpperCase();
}

function bookmarkFallbackColor(host, name) {
    const key = String(host || name || 'shortcut').toLowerCase();
    let hash = 0;
    for (let i = 0; i < key.length; i++) hash = ((hash * 31) + key.charCodeAt(i)) >>> 0;
    return BOOKMARK_FALLBACK_COLORS[hash % BOOKMARK_FALLBACK_COLORS.length];
}

function bookmarkFaviconCandidates(bookmark) {
    const normalized = normalizeBookmarkUrl(bookmark && bookmark.url);
    if (!normalized) return [];
    let parsed;
    try { parsed = new URL(normalized); } catch (e) { return []; }
    const candidates = [];
    const add = value => {
        const candidate = String(value || '').trim();
        if (/^https?:\/\//i.test(candidate) && !candidates.includes(candidate)) candidates.push(candidate);
    };
    add(bookmark && bookmark.faviconUrl);
    add(loadBookmarkFaviconCache()[bookmarkHost(normalized)]);
    add(`${parsed.origin}/favicon.ico`);
    add(`${parsed.origin}/apple-touch-icon.png`);
    add(`${parsed.origin}/favicon.png`);
    return candidates;
}

function loadBookmarkFavicon(iconEl, bookmark) {
    const candidates = bookmarkFaviconCandidates(bookmark);
    let index = 0;
    const tryNext = () => {
        if (index >= candidates.length) return;
        const img = document.createElement('img');
        img.className = 'browser-bookmark-favicon';
        img.alt = '';
        img.loading = 'lazy';
        img.decoding = 'async';
        img.referrerPolicy = 'no-referrer';
        img.onload = () => {
            if (img.naturalWidth < 8 || img.naturalHeight < 8) {
                img.remove();
                tryNext();
                return;
            }
            iconEl.querySelectorAll('.browser-bookmark-favicon').forEach(other => {
                if (other !== img) other.remove();
            });
            iconEl.classList.add('has-favicon');
        };
        img.onerror = () => {
            img.remove();
            tryNext();
        };
        img.src = candidates[index++];
        iconEl.appendChild(img);
    };
    tryNext();
}

function cacheBookmarkFavicon(pageUrl, faviconUrls) {
    const pageHost = bookmarkHost(pageUrl);
    const faviconUrl = (Array.isArray(faviconUrls) ? faviconUrls : [])
        .find(value => /^https?:\/\//i.test(String(value || '')));
    if (!pageHost || !faviconUrl) return false;
    const faviconCache = loadBookmarkFaviconCache();
    const changed = faviconCache[pageHost] !== faviconUrl;
    if (changed) {
        faviconCache[pageHost] = faviconUrl;
        saveBookmarkFaviconCache(faviconCache);
    }
    const bookmarks = loadCustomBookmarks();
    let customChanged = false;
    bookmarks.forEach(bookmark => {
        if (bookmarkHost(bookmark.url) === pageHost && bookmark.faviconUrl !== faviconUrl) {
            bookmark.faviconUrl = faviconUrl;
            customChanged = true;
        }
    });
    if (customChanged) saveCustomBookmarks(bookmarks);
    return changed || customChanged;
}

function _defaultEscapeHtml(str) {
    return String(str == null ? '' : str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

let _browserCounter = 0;

function openBrowserTab(initialUrl, options = {}) {
    const {
        getLang,
        tabs,
        createTabFrame,
        showConfirm,
        escapeHtml = _defaultEscapeHtml,
    } = options;

    if (typeof createTabFrame !== 'function' || !tabs) {
        return;
    }

    _browserCounter++;
    const tabId = `sys-browser-${_browserCounter}`;
    const currentLang = typeof getLang === 'function' ? getLang() : 'zh';
    const zh = currentLang === 'zh';
    const title = zh ? '浏览器' : 'Browser';

    createTabFrame(tabId, title, (contentEl) => {
        tabs[tabId] = { id: tabId, type: 'browser' };
        contentEl.style.padding = '0';
        contentEl.style.overflow = 'hidden';
        contentEl.style.height = '100%';

        // --- 浏览器内标签页状态 ---
        const innerTabs = [];       // [{id, title, url}]
        let activeInnerTab = null;
        let innerTabCounter = 0;

        contentEl.innerHTML = `
            <div class="browser-container">
                <div class="browser-toolbar">
                    <button class="browser-nav-btn" id="br-back-${tabId}" title="${zh?'后退':'Back'}"><i class="fas fa-arrow-left"></i></button>
                    <button class="browser-nav-btn" id="br-fwd-${tabId}" title="${zh?'前进':'Forward'}"><i class="fas fa-arrow-right"></i></button>
                    <button class="browser-nav-btn" id="br-refresh-${tabId}" title="${zh?'刷新':'Refresh'}"><i class="fas fa-redo"></i></button>
                    <button class="browser-nav-btn" id="br-home-${tabId}" title="${zh?'主页':'Home'}"><i class="fas fa-home"></i></button>
                    <input class="browser-url-bar" id="br-url-${tabId}" placeholder="${zh?'输入网址或搜索内容...':'Enter URL or search...'}" />
                    <button class="browser-go-btn" id="br-go-${tabId}" title="Go"><i class="fas fa-arrow-right"></i></button>
                </div>
                <div class="browser-inner-tab-bar" id="br-inner-tabs-${tabId}">
                    <div class="browser-inner-tabs-list" id="br-inner-tabs-list-${tabId}"></div>
                </div>
                <div class="browser-inner-pages" id="br-inner-pages-${tabId}" style="position:relative;"></div>
            </div>
        `;

        const urlBar = document.getElementById(`br-url-${tabId}`);
        const innerPagesContainer = document.getElementById(`br-inner-pages-${tabId}`);
        const innerTabsList = document.getElementById(`br-inner-tabs-list-${tabId}`);

        // 进度条浮于 inner-pages 上层，不占布局空间
        const progressBar = document.createElement('div');
        progressBar.className = 'browser-progress-bar';
        progressBar.id = `br-progress-${tabId}`;
        const progressFill = document.createElement('div');
        progressFill.className = 'browser-progress-fill';
        progressFill.id = `br-progress-fill-${tabId}`;
        progressBar.appendChild(progressFill);
        innerPagesContainer.appendChild(progressBar);

        // 默认书签
        const defaultBookmarks = [
            { name: 'Phytozome', url: 'https://phytozome-next.jgi.doe.gov/' },
            { name: 'PubMed', url: 'https://pubmed.ncbi.nlm.nih.gov/' },
            { name: 'NCBI', url: 'https://www.ncbi.nlm.nih.gov/' },
            { name: 'UniProt', url: 'https://www.uniprot.org/' },
            { name: 'GitHub', url: 'https://github.com' },
            { name: 'Bioconductor', url: 'https://www.bioconductor.org/' },
            { name: 'ENSEMBL', url: 'https://www.ensembl.org/' },
            { name: 'KEGG', url: 'https://www.kegg.jp/' },
            { name: 'DeepSeek', url: 'https://www.deepseek.com/' },
            { name: 'BioTools', url: 'https://www.kdocs.cn/l/csGKxvoaU3m2' }
        ];

        // --- 进度条控制 ---
        let _progressTimer = null;
        let _progressValue = 0;
        function showProgress() {
            _progressValue = 0;
            progressBar.style.display = 'block';
            progressFill.style.transition = 'none';
            progressFill.style.width = '0%';
            progressFill.style.opacity = '1';
            clearInterval(_progressTimer);
            _progressTimer = setInterval(() => {
                if (_progressValue < 90) {
                    _progressValue += (90 - _progressValue) * 0.08;
                    progressFill.style.transition = 'width 0.3s ease';
                    progressFill.style.width = _progressValue + '%';
                }
            }, 200);
        }
        function hideProgress() {
            clearInterval(_progressTimer);
            progressFill.style.transition = 'width 0.3s ease';
            progressFill.style.width = '100%';
            setTimeout(() => {
                progressFill.style.transition = 'opacity 0.4s ease';
                progressFill.style.opacity = '0';
                setTimeout(() => {
                    progressBar.style.display = 'none';
                    progressFill.style.width = '0%';
                    progressFill.style.opacity = '1';
                }, 400);
            }, 300);
        }

        // --- 内部标签页管理 ---
        function createHomePage(innerTabId) {
            const homeDiv = document.createElement('div');
            homeDiv.className = 'browser-home-page';
            homeDiv.id = `br-home-page-${innerTabId}`;
            homeDiv.innerHTML = `
                <div class="browser-home-logo"><i class="fas fa-globe-americas"></i></div>
                <div class="browser-home-title">PrimiGenius Browser</div>
                <div class="browser-search-box">
                    <input class="browser-search-input" id="br-search-${innerTabId}" placeholder="${zh?'搜索 (Bing)...':'Search (Bing)...'}" />
                    <button class="browser-search-btn" id="br-search-btn-${innerTabId}"><i class="fas fa-search"></i> ${zh?'搜索':'Search'}</button>
                </div>
                <div class="browser-bookmarks" id="br-bookmarks-${innerTabId}"></div>
                <div class="browser-custom-section">
                    <div class="browser-custom-header">
                        <span class="browser-custom-title">${zh?'我的快捷访问':'My Shortcuts'}</span>
                        <button class="browser-add-bookmark-btn" id="br-add-bm-${innerTabId}"><i class="fas fa-plus"></i> ${zh?'添加':'Add'}</button>
                    </div>
                    <div class="browser-bookmarks" id="br-custom-bm-${innerTabId}"></div>
                </div>
            `;
            return homeDiv;
        }

        function renderBookmarksInContainer(containerId) {
            const container = document.getElementById(containerId);
            if (!container) return;
            container.innerHTML = '';
            defaultBookmarks.forEach(bm => {
                const el = document.createElement('div');
                el.className = 'browser-bookmark';
                const host = bookmarkHost(bm.url);
                const iconEl = document.createElement('div');
                iconEl.className = 'browser-bookmark-icon browser-custom-bookmark-icon';
                iconEl.style.background = bookmarkFallbackColor(host, bm.name);
                const monogram = document.createElement('span');
                monogram.className = 'browser-bookmark-monogram';
                monogram.textContent = bookmarkMonogram(bm.name, host);
                iconEl.appendChild(monogram);
                loadBookmarkFavicon(iconEl, bm);
                const labelEl = document.createElement('div');
                labelEl.className = 'browser-bookmark-label';
                labelEl.textContent = bm.name;
                el.append(iconEl, labelEl);
                el.title = `${bm.name}\n${bm.url}`;
                el.onclick = () => navigateTo(bm.url);
                container.appendChild(el);
            });
        }

        function renderCustomBookmarksInContainer(containerId) {
            const container = document.getElementById(containerId);
            if (!container) return;
            container.innerHTML = '';
            const customs = loadCustomBookmarks();
            customs.forEach((bm, idx) => {
                const el = document.createElement('div');
                el.className = 'browser-bookmark browser-custom-bookmark';
                el.style.position = 'relative';
                const host = bookmarkHost(bm.url);
                const iconEl = document.createElement('div');
                iconEl.className = 'browser-bookmark-icon browser-custom-bookmark-icon';
                iconEl.style.background = bookmarkFallbackColor(host, bm.name);

                const monogram = document.createElement('span');
                monogram.className = 'browser-bookmark-monogram';
                monogram.textContent = bookmarkMonogram(bm.name, host);
                iconEl.appendChild(monogram);
                loadBookmarkFavicon(iconEl, bm);

                const textEl = document.createElement('div');
                textEl.className = 'browser-bookmark-text';
                const labelEl = document.createElement('div');
                labelEl.className = 'browser-bookmark-label';
                labelEl.textContent = String(bm.name || host || bm.url || '');
                const hostEl = document.createElement('div');
                hostEl.className = 'browser-bookmark-host';
                hostEl.textContent = host || (zh ? '自定义网址' : 'Custom URL');
                textEl.append(labelEl, hostEl);
                el.append(iconEl, textEl);
                el.title = `${bm.name || host || ''}\n${bm.url || ''}`.trim();
                el.onclick = () => navigateTo(bm.url);
                el.oncontextmenu = async (ev) => {
                    ev.preventDefault();
                    ev.stopPropagation();
                    const confirmFn = typeof showConfirm === 'function'
                        ? showConfirm
                        : (msg) => Promise.resolve(window.confirm(msg));
                    const ok = await confirmFn(zh ? `删除快捷方式 "${bm.name}"?` : `Remove shortcut "${bm.name}"?`, {
                        title: zh ? '删除快捷方式' : 'Remove Shortcut',
                        okText: zh ? '删除' : 'Remove',
                        cancelText: zh ? '取消' : 'Cancel',
                        danger: true
                    });
                    if (ok) {
                        const arr = loadCustomBookmarks();
                        arr.splice(idx, 1);
                        saveCustomBookmarks(arr);
                        renderCustomBookmarksInContainer(containerId);
                    }
                };
                container.appendChild(el);
            });
            if (customs.length === 0) {
                container.innerHTML = `<div style="color:#aaa;font-size:13px;padding:10px;">${zh?'暂无自定义快捷方式，点击"添加"创建':'No shortcuts yet. Click "Add" to create one.'}</div>`;
            }
        }

        function setupAddBookmarkBtn(innerTabId) {
            const addBtn = document.getElementById(`br-add-bm-${innerTabId}`);
            if (addBtn) addBtn.addEventListener('click', (ev) => {
                ev.stopPropagation();
                const overlay = document.createElement('div');
                overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.4);z-index:100001;display:flex;align-items:center;justify-content:center;';
                const dlg = document.createElement('div');
                dlg.style.cssText = 'background:#fff;border-radius:12px;padding:24px;min-width:340px;box-shadow:0 12px 40px rgba(0,0,0,0.25);';
                dlg.innerHTML = `
                    <div style="font-size:16px;font-weight:700;margin-bottom:16px;color:#263238;"><i class="fas fa-plus-circle" style="color:#388e3c;margin-right:6px;"></i>${zh?'添加快捷访问':'Add Shortcut'}</div>
                    <div style="margin-bottom:12px;">
                        <label style="font-size:13px;color:#666;display:block;margin-bottom:4px;">${zh?'名称':'Name'}</label>
                        <input type="text" id="bm-dlg-name" style="width:100%;padding:8px 12px;border:2px solid #e0e0e0;border-radius:8px;font-size:14px;outline:none;box-sizing:border-box;" placeholder="${zh?'例如: 我的网站':'e.g. My Site'}" />
                    </div>
                    <div style="margin-bottom:18px;">
                        <label style="font-size:13px;color:#666;display:block;margin-bottom:4px;">URL</label>
                        <input type="text" id="bm-dlg-url" value="https://" style="width:100%;padding:8px 12px;border:2px solid #e0e0e0;border-radius:8px;font-size:14px;outline:none;box-sizing:border-box;" />
                    </div>
                    <div style="display:flex;justify-content:flex-end;gap:10px;">
                        <button id="bm-dlg-cancel" style="padding:8px 20px;border:1px solid #ddd;border-radius:8px;background:#f5f5f5;cursor:pointer;font-size:13px;">${zh?'取消':'Cancel'}</button>
                        <button id="bm-dlg-ok" style="padding:8px 20px;border:none;border-radius:8px;background:linear-gradient(135deg,#388e3c,#2e7d32);color:#fff;cursor:pointer;font-size:13px;font-weight:600;">${zh?'确定':'OK'}</button>
                    </div>
                `;
                overlay.appendChild(dlg);
                document.body.appendChild(overlay);
                const nameInput = dlg.querySelector('#bm-dlg-name');
                const urlInput = dlg.querySelector('#bm-dlg-url');
                nameInput.focus();
                const doClose = () => overlay.remove();
                overlay.addEventListener('click', (oe) => { if (oe.target === overlay) doClose(); });
                dlg.querySelector('#bm-dlg-cancel').onclick = doClose;
                dlg.querySelector('#bm-dlg-ok').onclick = () => {
                    const name = nameInput.value.trim();
                    const url = normalizeBookmarkUrl(urlInput.value);
                    if (!name) {
                        nameInput.focus();
                        return;
                    }
                    if (!url) {
                        urlInput.style.borderColor = '#e53935';
                        urlInput.focus();
                        return;
                    }
                    const arr = loadCustomBookmarks();
                    arr.push({ name, url });
                    saveCustomBookmarks(arr);
                    renderCustomBookmarksInContainer(`br-custom-bm-${innerTabId}`);
                    doClose();
                };
                nameInput.onkeydown = (ke) => { if (ke.key === 'Enter') urlInput.focus(); };
                urlInput.onkeydown = (ke) => { if (ke.key === 'Enter') dlg.querySelector('#bm-dlg-ok').click(); };
                overlay.addEventListener('contextmenu', (ce) => { ce.preventDefault(); ce.stopPropagation(); });
            });
        }

        function addInnerTab(url) {
            innerTabCounter++;
            const innerTabId = `${tabId}-inner-${innerTabCounter}`;
            const tabData = { id: innerTabId, title: zh ? '新标签页' : 'New Tab', url: url || '' };
            innerTabs.push(tabData);

            // 创建页面容器
            const pageDiv = document.createElement('div');
            pageDiv.className = 'browser-inner-page';
            pageDiv.id = `br-inner-page-${innerTabId}`;

            // 主页
            const homeEl = createHomePage(innerTabId);
            pageDiv.appendChild(homeEl);

            // webview 容器
            const wvWrap = document.createElement('div');
            wvWrap.className = 'browser-webview-wrap';
            wvWrap.id = `br-wv-wrap-${innerTabId}`;
            wvWrap.style.display = 'none';
            wvWrap.innerHTML = `<webview id="br-wv-${innerTabId}" style="width:100%;height:100%;" allowpopups></webview>`;
            pageDiv.appendChild(wvWrap);

            innerPagesContainer.appendChild(pageDiv);

            // 初始化书签
            renderBookmarksInContainer(`br-bookmarks-${innerTabId}`);
            renderCustomBookmarksInContainer(`br-custom-bm-${innerTabId}`);
            setupAddBookmarkBtn(innerTabId);

            // 搜索框事件
            const searchInput = document.getElementById(`br-search-${innerTabId}`);
            const searchBtn = document.getElementById(`br-search-btn-${innerTabId}`);
            if (searchBtn) searchBtn.onclick = () => { const q = searchInput.value.trim(); if (q) navigateTo('https://www.bing.com/search?q=' + encodeURIComponent(q)); };
            if (searchInput) searchInput.onkeydown = (e) => { if (e.key === 'Enter') { const q = searchInput.value.trim(); if (q) navigateTo('https://www.bing.com/search?q=' + encodeURIComponent(q)); } };

            // webview 事件绑定
            const wv = document.getElementById(`br-wv-${innerTabId}`);
            if (wv) {
                wv.addEventListener('did-navigate', (e) => {
                    if (innerTabId === activeInnerTab) urlBar.value = e.url;
                    tabData.url = e.url;
                });
                wv.addEventListener('did-navigate-in-page', (e) => {
                    if (e.isMainFrame) {
                        if (innerTabId === activeInnerTab) urlBar.value = e.url;
                        tabData.url = e.url;
                    }
                });
                wv.addEventListener('did-start-loading', () => {
                    const errOverlay = document.getElementById(`br-error-${innerTabId}`);
                    if (errOverlay) errOverlay.style.display = 'none';
                    if (innerTabId === activeInnerTab) showProgress();
                });
                wv.addEventListener('did-stop-loading', () => {
                    if (innerTabId === activeInnerTab) hideProgress();
                });
                wv.addEventListener('page-title-updated', (e) => {
                    tabData.title = e.title || tabData.title;
                    renderInnerTabBar();
                });
                wv.addEventListener('page-favicon-updated', (e) => {
                    const pageUrl = tabData.url || (() => { try { return wv.getURL(); } catch (err) { return ''; } })();
                    if (cacheBookmarkFavicon(pageUrl, e.favicons)) {
                        innerTabs.forEach(tab => {
                            renderBookmarksInContainer(`br-bookmarks-${tab.id}`);
                            renderCustomBookmarksInContainer(`br-custom-bm-${tab.id}`);
                        });
                    }
                });
                wv.addEventListener('new-window', (e) => {
                    e.preventDefault();
                    if (e.url && e.url !== 'about:blank') {
                        navigateInInnerTab(innerTabId, e.url);
                    }
                });
                wv.addEventListener('did-fail-load', (e) => {
                    if (e.errorCode === -3 || e.errorCode === 0) return;
                    if (innerTabId === activeInnerTab) hideProgress();
                    let errOverlay = document.getElementById(`br-error-${innerTabId}`);
                    if (!errOverlay) {
                        errOverlay = document.createElement('div');
                        errOverlay.id = `br-error-${innerTabId}`;
                        errOverlay.style.cssText = 'position:absolute;top:0;left:0;width:100%;height:100%;background:#f8f9fa;display:flex;align-items:center;justify-content:center;z-index:10;';
                        wvWrap.style.position = 'relative';
                        wvWrap.appendChild(errOverlay);
                    }
                    errOverlay.style.display = 'flex';
                    const failedUrl = e.validatedURL || tabData.url || '';
                    const cantReach = zh ? '无法访问此网站' : "This site can't be reached";
                    const reloadTxt = zh ? '重新加载' : 'Reload';
                    errOverlay.innerHTML = `
                        <div style="text-align:center;max-width:480px;padding:40px;">
                            <div style="font-size:56px;margin-bottom:20px;">⚠️</div>
                            <div style="font-size:20px;font-weight:700;color:#333;margin-bottom:12px;">${cantReach}</div>
                            <div style="font-size:14px;color:#388e3c;word-break:break-all;margin-bottom:8px;">${escapeHtml(failedUrl)}</div>
                            <div style="font-size:13px;color:#999;margin-bottom:24px;">${escapeHtml(e.errorDescription || ('ERR_CODE: ' + e.errorCode))}</div>
                            <button class="browser-error-retry-btn" style="padding:10px 28px;background:linear-gradient(135deg,#388e3c,#2e7d32);color:#fff;border:none;border-radius:8px;cursor:pointer;font-size:14px;font-weight:600;">${reloadTxt}</button>
                        </div>
                    `;
                    errOverlay.querySelector('.browser-error-retry-btn').onclick = () => {
                        errOverlay.style.display = 'none';
                        wv.reload();
                    };
                });
                wv.addEventListener('dom-ready', () => {
                    wv.executeJavaScript(`
                        document.addEventListener('click', function(e) {
                            var a = e.target.closest ? e.target.closest('a') : null;
                            if (a && a.getAttribute('target') === '_blank' && a.href && /^https?:\\/\\//i.test(a.href)) {
                                e.preventDefault();
                                e.stopPropagation();
                                window.location.href = a.href;
                            }
                        }, true);
                    `).catch(function(){});
                });
            }

            switchInnerTab(innerTabId);
            if (url) navigateInInnerTab(innerTabId, url);
            return innerTabId;
        }

        function removeInnerTab(innerTabId) {
            const idx = innerTabs.findIndex(t => t.id === innerTabId);
            if (idx < 0) return;
            const pageEl = document.getElementById(`br-inner-page-${innerTabId}`);
            if (pageEl) pageEl.remove();
            innerTabs.splice(idx, 1);
            if (innerTabs.length === 0) {
                addInnerTab();
                return;
            }
            if (activeInnerTab === innerTabId) {
                const newIdx = Math.min(idx, innerTabs.length - 1);
                switchInnerTab(innerTabs[newIdx].id);
            } else {
                renderInnerTabBar();
            }
        }

        function switchInnerTab(innerTabId) {
            activeInnerTab = innerTabId;
            innerPagesContainer.querySelectorAll('.browser-inner-page').forEach(p => p.style.display = 'none');
            const activePage = document.getElementById(`br-inner-page-${innerTabId}`);
            if (activePage) activePage.style.display = 'flex';
            const tabData = innerTabs.find(t => t.id === innerTabId);
            if (tabData && tabData.url) {
                urlBar.value = tabData.url;
            } else {
                urlBar.value = '';
            }
            renderInnerTabBar();
        }

        function renderInnerTabBar() {
            innerTabsList.innerHTML = '';
            innerTabs.forEach(t => {
                const tabEl = document.createElement('div');
                tabEl.className = 'browser-inner-tab' + (t.id === activeInnerTab ? ' active' : '');
                const titleText = t.title || (zh ? '新标签页' : 'New Tab');
                const displayTitle = titleText.length > 18 ? titleText.substring(0, 18) + '…' : titleText;
                tabEl.innerHTML = `<span class="browser-inner-tab-title" title="${titleText}">${displayTitle}</span>`;
                tabEl.onclick = (e) => { e.stopPropagation(); switchInnerTab(t.id); };
                const closeBtn = document.createElement('span');
                closeBtn.className = 'browser-inner-tab-close';
                closeBtn.innerHTML = '×';
                closeBtn.onclick = (e) => { e.stopPropagation(); removeInnerTab(t.id); };
                tabEl.appendChild(closeBtn);
                innerTabsList.appendChild(tabEl);
            });
            const addBtn = document.createElement('button');
            addBtn.className = 'browser-inner-tab-add';
            addBtn.title = zh ? '新建标签页' : 'New Tab';
            addBtn.innerHTML = '<i class="fas fa-plus"></i>';
            addBtn.onclick = () => addInnerTab();
            innerTabsList.appendChild(addBtn);
        }

        function navigateInInnerTab(innerTabId, url) {
            let finalUrl = String(url || '').trim();
            if (!finalUrl) return;
            if (!/^https?:\/\//i.test(finalUrl)) {
                if (/^(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(finalUrl)) {
                    finalUrl = `http://${finalUrl}`;
                } else if (/^[\w.-]+\.[a-z]{2,}(\/|$)/i.test(finalUrl)) {
                    finalUrl = `https://${finalUrl}`;
                } else {
                    finalUrl = `https://www.bing.com/search?q=${encodeURIComponent(finalUrl)}`;
                }
            }
            const tabData = innerTabs.find(t => t.id === innerTabId);
            if (tabData) tabData.url = finalUrl;
            if (innerTabId === activeInnerTab) urlBar.value = finalUrl;

            const homeEl = document.getElementById(`br-home-page-${innerTabId}`);
            const wvWrap = document.getElementById(`br-wv-wrap-${innerTabId}`);
            const wv = document.getElementById(`br-wv-${innerTabId}`);
            if (homeEl) homeEl.style.display = 'none';
            if (wvWrap) wvWrap.style.display = 'flex';
            if (wv) wv.src = finalUrl;
        }

        function navigateTo(url) {
            if (!activeInnerTab) return;
            navigateInInnerTab(activeInnerTab, url);
        }

        function goHome() {
            if (!activeInnerTab) return;
            const homeEl = document.getElementById(`br-home-page-${activeInnerTab}`);
            const wvWrap = document.getElementById(`br-wv-wrap-${activeInnerTab}`);
            const wv = document.getElementById(`br-wv-${activeInnerTab}`);
            if (homeEl) homeEl.style.display = '';
            if (wvWrap) wvWrap.style.display = 'none';
            urlBar.value = '';
            const tabData = innerTabs.find(t => t.id === activeInnerTab);
            if (tabData) { tabData.url = ''; tabData.title = zh ? '新标签页' : 'New Tab'; }
            renderInnerTabBar();
            try { wv.stop(); } catch (e) {}
        }

        function goBack() {
            if (!activeInnerTab) return;
            const wv = document.getElementById(`br-wv-${activeInnerTab}`);
            try {
                if (wv && wv.canGoBack()) { wv.goBack(); }
                else { goHome(); }
            } catch (e) { goHome(); }
        }

        // URL 栏
        urlBar.onkeydown = (e) => { if (e.key === 'Enter') navigateTo(urlBar.value); };
        document.getElementById(`br-go-${tabId}`).onclick = () => navigateTo(urlBar.value);
        document.getElementById(`br-back-${tabId}`).onclick = goBack;
        document.getElementById(`br-fwd-${tabId}`).onclick = () => { if (!activeInnerTab) return; const wv = document.getElementById(`br-wv-${activeInnerTab}`); try { wv.goForward(); } catch (e) {} };
        document.getElementById(`br-refresh-${tabId}`).onclick = () => { if (!activeInnerTab) return; const wv = document.getElementById(`br-wv-${activeInnerTab}`); try { wv.reload(); } catch (e) {} };
        document.getElementById(`br-home-${tabId}`).onclick = goHome;

        // 创建初始标签页
        addInnerTab(initialUrl || null);

        // Expose addInnerTab so IPC handlers can open new tabs
        tabs[tabId].addInnerTab = addInnerTab;
    });
}

module.exports = {
    openBrowserTab,
    loadCustomBookmarks,
    saveCustomBookmarks,
    normalizeBookmarkUrl,
    bookmarkHost,
    cacheBookmarkFavicon,
};
