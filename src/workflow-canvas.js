// ==========================================
// 工作流画布构建器 (Lazy-loaded from renderer.js)
// ==========================================
function renderWorkflowUI(container, tabId, ctx) {
    const {
        _formatWorkflowInfoValue, _isWorkflowParameterModified, _showInlineAlert, _showInlineConfirm, _showToast, _showWorkflowExportDialog, _showWorkflowImportDialog, _workflowParameterDefaultValue, appendWorkflowLog, attachLogArchiveLink, autoGroupFiles, autoGroupReplicates, autoPairFiles, bindRunLogTarget, createSearchableSelectWidget, evaluateLogic, fileGroupDisplayName, fileGroupTypeLabel, finishRunLogStream, getCategoryLabel, getPluginText, isFileGroupingEnabled, isSystemLogFile, openRunOutputDirectory, path, post, removeFileGroupAt, renderSharedTagSelectWidget, showDockerPullFailedDialog, showFileGroupPreview, showFilePreview, startRunLogStream, t, tabs
    } = ctx;

    const workflowLogRunId = 'wf-' + require('crypto').randomUUID();
    function log(message) { appendWorkflowLog(tabId, workflowLogRunId, message); }
    container.innerHTML = `
        <div class="workflow-container">
            <div class="wf-sidebar" id="wf-tools-${tabId}">
                <div class="wf-sidebar-fixed">
                    <div class="wf-change-bg-container">
                        <button class="wf-change-bg-btn" id="wf-change-bg-btn-${tabId}" title="${ctx.currentLang==='zh'?'点击选择背景图片，右键重置背景':'Click to select background image, right-click to reset'}">
                            <i class="fas fa-image"></i> <span>${t('wf-change-bg')}</span>
                        </button>
                        <button type="button" class="wf-sidebar-toggle" title="${ctx.currentLang==='zh'?'收起工具栏':'Collapse toolbox'}" aria-label="${ctx.currentLang==='zh'?'收起工具栏':'Collapse toolbox'}" aria-expanded="true"><i class="fas fa-chevron-left"></i></button>
                    </div>
                    <div class="wf-workdir-box">
                        <label class="wf-workdir-open-label" title="${ctx.currentLang==='zh'?'点击打开上次运行输出目录':'Click to open last run output directory'}"><i class="fas fa-folder-open"></i> ${ctx.currentLang==='zh'?'工作路径':'Work Dir'} <i class="fas fa-external-link-alt" style="font-size:11px; opacity:.75;"></i></label>
                        <input type="text" class="wf-workdir-input" placeholder="${t('auto_output_dir_hint')}" value="${ctx.wfGlobalWorkDir || ''}" />
                    </div>
                </div>
                <div class="wf-sidebar-scroll">
                </div>
                <div class="wf-sidebar-resizer" title="${ctx.currentLang==='zh'?'拖动调整工具栏宽度':'Drag to resize toolbox'}"></div>
            </div>
            <div class="wf-main-area">
                <div class="wf-canvas" id="wf-canvas-${tabId}" style="background-size: cover; background-position: center; background-repeat: no-repeat;">
                    <div class="wf-canvas-inner" id="wf-canvas-inner-${tabId}">
                        <svg id="wf-svg-${tabId}" class="wf-svg-layer"></svg>
                    </div>
                </div>
                <div class="wf-log-resize" title="${ctx.currentLang==='zh'?'拖动调整日志高度':'Drag to resize log height'}"></div>
                <div class="local-log-container wf-log-container">
                    <div class="local-log-header"><i class="fas fa-terminal"></i> ${t('log-header')}</div>
                    <div class="local-log-box wf-local-log"></div>
                </div>
            </div>
        </div>
    `;

    const sidebar = container.querySelector(`#wf-tools-${tabId}`);
    const sidebarScroll = container.querySelector(`.wf-sidebar-scroll`);
    const sidebarResizer = container.querySelector('.wf-sidebar-resizer');
    const sidebarToggle = container.querySelector('.wf-sidebar-toggle');
    const canvas = container.querySelector(`#wf-canvas-${tabId}`);
    const canvasInner = container.querySelector(`#wf-canvas-inner-${tabId}`);
    const svg = container.querySelector(`#wf-svg-${tabId}`);
    const workDirInput = container.querySelector('.wf-workdir-input');
    const workDirLabel = container.querySelector('.wf-workdir-open-label');
    const changeBgBtn = container.querySelector(`#wf-change-bg-btn-${tabId}`);

    const syncWorkflowSidebar = () => {
        const collapsed = !!tabs[tabId].workflowSidebarCollapsed;
        sidebar.classList.toggle('is-collapsed', collapsed);
        sidebar.style.width = collapsed ? '' : `${tabs[tabId].workflowSidebarWidth || 220}px`;
        sidebarToggle.setAttribute('aria-expanded', String(!collapsed));
        sidebarToggle.title = ctx.currentLang === 'zh'
            ? (collapsed ? '展开工具栏' : '收起工具栏')
            : (collapsed ? 'Expand toolbox' : 'Collapse toolbox');
        sidebarToggle.setAttribute('aria-label', sidebarToggle.title);
        sidebarToggle.querySelector('i').className = `fas ${collapsed ? 'fa-chevron-right' : 'fa-chevron-left'}`;
    };
    sidebarToggle.onclick = () => {
        if (!tabs[tabId].workflowSidebarCollapsed) {
            tabs[tabId].workflowSidebarWidth = Math.round(sidebar.getBoundingClientRect().width);
        }
        tabs[tabId].workflowSidebarCollapsed = !tabs[tabId].workflowSidebarCollapsed;
        syncWorkflowSidebar();
    };

    sidebarResizer.onmousedown = event => {
        if (tabs[tabId].workflowSidebarCollapsed || event.button !== 0) return;
        event.preventDefault();
        const startX = event.clientX;
        const startWidth = sidebar.getBoundingClientRect().width;
        const workflowWidth = container.querySelector('.workflow-container').getBoundingClientRect().width;
        const maxWidth = Math.max(180, Math.min(520, workflowWidth - 320));
        const oldUserSelect = document.body.style.userSelect;
        document.body.style.userSelect = 'none';
        sidebar.classList.add('is-resizing');
        const onMove = moveEvent => {
            const width = Math.round(Math.max(180, Math.min(maxWidth, startWidth + moveEvent.clientX - startX)));
            tabs[tabId].workflowSidebarWidth = width;
            sidebar.style.width = `${width}px`;
        };
        const onUp = () => {
            document.removeEventListener('mousemove', onMove);
            document.removeEventListener('mouseup', onUp);
            document.body.style.userSelect = oldUserSelect;
            sidebar.classList.remove('is-resizing');
        };
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
    };
    syncWorkflowSidebar();

    // Background image management
    const bgStorageKey = `wf-bg-${tabId}`;
    
    // Load saved background
    const savedBg = localStorage.getItem(bgStorageKey);
    if (savedBg) {
        canvas.style.backgroundImage = `url('${savedBg}')`;
        // Will update minimap after it's created
        setTimeout(() => {
            if (typeof updateMinimap === 'function') {
                updateMinimap();
            }
        }, 300);
    }

    // Change background button click handler
    if (changeBgBtn) {
        changeBgBtn.onclick = async (e) => {
            e.preventDefault();
            e.stopPropagation();
            try {
                // Use IPC to call main process
                const { ipcRenderer } = require('electron');
                const result = await ipcRenderer.invoke('open-file-dialog', {
                    properties: ['openFile'],
                    filters: [
                        { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp'] }
                    ]
                });
                if (result.canceled || result.filePaths.length === 0) return;
                const imagePath = result.filePaths[0];
                const data = await require('fs').promises.readFile(imagePath);
                const base64 = `data:image/${path.extname(imagePath).slice(1)};base64,${data.toString('base64')}`;
                canvas.style.backgroundImage = `url('${base64}')`;
                localStorage.setItem(bgStorageKey, base64);
                _showToast(t('wf-bg-set'), 'success');
                // Update minimap background
                if (typeof updateMinimap === 'function') {
                    updateMinimap();
                }
            } catch (err) {
                console.error('Failed to open file dialog:', err);
                _showToast(ctx.currentLang === 'zh' ? '无法打开文件选择对话框' : 'Failed to open file dialog', 'error');
            }
        };

        // Right-click to reset background with inline confirm dialog
        changeBgBtn.oncontextmenu = (e) => {
            e.preventDefault();
            e.stopPropagation();
            
            // Create inline confirm dialog
            const existingDialog = document.getElementById('wf-bg-confirm-overlay');
            if (existingDialog) existingDialog.remove();
            
            const overlay = document.createElement('div');
            overlay.id = 'wf-bg-confirm-overlay';
            overlay.className = 'wf-bg-confirm-overlay';
            overlay.innerHTML = `
                <div class="wf-bg-confirm-modal">
                    <div class="wf-bg-confirm-title">${t('wf-change-bg-confirm')}</div>
                    <div class="wf-bg-confirm-buttons">
                        <button class="wf-bg-confirm-cancel">${ctx.currentLang === 'zh' ? '取消' : 'Cancel'}</button>
                        <button class="wf-bg-confirm-ok">${ctx.currentLang === 'zh' ? '确定' : 'OK'}</button>
                    </div>
                </div>
            `;
            
            document.body.appendChild(overlay);
            
            // Handle button clicks
            overlay.querySelector('.wf-bg-confirm-cancel').onclick = () => {
                overlay.remove();
            };
            
            overlay.querySelector('.wf-bg-confirm-ok').onclick = () => {
                canvas.style.backgroundImage = 'none';
                localStorage.removeItem(bgStorageKey);
                _showToast(t('wf-bg-reset'), 'success');
                if (typeof updateMinimap === 'function') {
                    updateMinimap();
                }
                overlay.remove();
            };
            
            // Close on overlay click
            overlay.onclick = (e) => {
                if (e.target === overlay) {
                    overlay.remove();
                }
            };
        };
    }

    if (workDirLabel) {
        workDirLabel.style.cursor = 'pointer';
        workDirLabel.onclick = () => openRunOutputDirectory(ctx.wfLastRunOutputDir);
    }

    // arrow marker for directional links (use tabId-scoped id)
    const markerId = `arrow-${tabId}`;
    svg.innerHTML = `<defs>
      <marker id="${markerId}" markerWidth="10" markerHeight="8" refX="9" refY="4" orient="auto" markerUnits="userSpaceOnUse">
        <path d="M0,0 L10,4 L0,8 L2,4 z" fill="#3f51b5" />
      </marker>
      <marker id="${markerId}-hover" markerWidth="10" markerHeight="8" refX="9" refY="4" orient="auto" markerUnits="userSpaceOnUse">
        <path d="M0,0 L10,4 L0,8 L2,4 z" fill="#ff5722" />
      </marker>
    </defs>`;

    // Global work directory handling
    workDirInput.value = ctx.wfGlobalWorkDir || '';
    workDirInput.oninput = () => { ctx.wfGlobalWorkDir = workDirInput.value.trim(); };
    workDirInput.ondragover = e => e.preventDefault();
    workDirInput.ondrop = async e => {
        e.preventDefault();
        const f = e.dataTransfer.files[0];
        if (!f || !f.path) return;
        let dirPath = f.path;
        try {
            const st = await require('electron').ipcRenderer.invoke('host-fs-stat', f.path);
            dirPath = st && st.isDirectory ? f.path : path.dirname(f.path);
        } catch (_) {}
        ctx.wfGlobalWorkDir = dirPath;
        workDirInput.value = dirPath;
    };

    // group plugins by top-level category for sidebar (supports " > " hierarchy, show leaf category)
    const groups = {};
    ctx.allPlugins.forEach(p => {
        let cats = Array.isArray(p.category) ? p.category.map(c => getCategoryLabel(c)) : [getCategoryLabel(p.category)];
        // Deduplicate: keep only the most specific category when one is a prefix of another
        if (cats.length > 1) {
            cats = cats.filter((lbl, idx) => !cats.some((other, j) => j !== idx && other.startsWith(lbl + ' > ')));
        }
        cats.forEach(catLabel => {
            if (!groups[catLabel]) groups[catLabel] = [];
            groups[catLabel].push(p);
        });
    });

    // Build a tree for sidebar display, split by type at top level
    const sidebarTree = { children: {}, plugins: [] };
    const linuxLabel = ctx.currentLang === 'zh' ? 'CLI 工具' : 'CLI Tools';
    const rLabel = ctx.currentLang === 'zh' ? 'R 工具' : 'R Tools';
    sidebarTree.children[linuxLabel] = { children: {}, plugins: [] };
    sidebarTree.children[rLabel] = { children: {}, plugins: [] };

    Object.keys(groups).forEach(catPath => {
        const parts = catPath.split(' > ').map(s => s.trim()).filter(s => s);
        // Separate R and Linux plugins within this category
        const rPlugins = groups[catPath].filter(p => p.type && String(p.type).toLowerCase().startsWith('r'));
        const linuxPlugins = groups[catPath].filter(p => !(p.type && String(p.type).toLowerCase().startsWith('r')));

        [{ plugins: linuxPlugins, root: sidebarTree.children[linuxLabel] },
         { plugins: rPlugins, root: sidebarTree.children[rLabel] }].forEach(({ plugins, root }) => {
            if (plugins.length === 0) return;
            let node = root;
            for (const part of parts) {
                if (!node.children[part]) node.children[part] = { children: {}, plugins: [] };
                node = node.children[part];
            }
            plugins.forEach(p => node.plugins.push(p));
        });
    });

    const renderSidebarTree = (parentEl, treeNode, depth) => {
        const childNames = Object.keys(treeNode.children);
        childNames.forEach(name => {
            const childNode = treeNode.children[name];
            const countAll = (n) => { let c = n.plugins.length; for (const ch of Object.values(n.children)) c += countAll(ch); return c; };
            const total = countAll(childNode);
            if (total === 0) return; // skip empty categories

            // Find original category object from plugins in this subtree for language switching
            let rawCatObj = null;
            let catPartIndex = -1;
            const collectAllPluginsInSubtree = (node) => {
                let all = [...node.plugins];
                for (const child of Object.values(node.children)) all = all.concat(collectAllPluginsInSubtree(child));
                return all;
            };
            const subtreePlugins = collectAllPluginsInSubtree(childNode);
            for (const p of subtreePlugins) {
                const cats = Array.isArray(p.category) ? p.category : [p.category];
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

            const catHeader = document.createElement('div');
            catHeader.className = 'wf-cat-header';
            catHeader.dataset.cat = name;
            catHeader.dataset.catRaw = name; // store original name for re-localization
            if (rawCatObj) {
                catHeader.dataset.catObj = JSON.stringify(rawCatObj);
                catHeader.dataset.catPartIndex = catPartIndex;
            }
            catHeader.style.paddingLeft = `${10 + depth * 14}px`;
            const folderIcon = depth === 0
                ? (name === linuxLabel ? 'fa-linux' : name === rLabel ? 'fa-r-project' : 'fa-folder')
                : (depth === 1 ? 'fa-folder-open' : 'fa-tag');
            const iconPrefix = depth === 0
                ? (name === linuxLabel ? 'fab' : name === rLabel ? 'fab' : 'fas')
                : 'fas';
            const iconColor = depth === 0
                ? (name === linuxLabel ? 'color:#1565c0;' : name === rLabel ? 'color:#c62828;' : '')
                : '';
            if (depth === 0) {
                catHeader.dataset.topType = name === linuxLabel ? 'linux' : name === rLabel ? 'r' : '';
            }
            catHeader.innerHTML = `<span class="cat-title"><i class="${iconPrefix} ${folderIcon}" style="margin-right:4px;${iconColor}"></i>${name}</span><span class="cat-meta"><span class="category-count">${total}</span><span class="cat-arrow">▸</span></span>`;

            const toolList = document.createElement('div');
            toolList.className = 'wf-tool-list';
            toolList.style.display = 'none';

            // Recursively add sub-categories
            renderSidebarTree(toolList, childNode, depth + 1);

            // Direct plugins
            childNode.plugins.forEach(p => {
                const item = document.createElement('div');
                item.className = 'wf-tool-item';
                item.style.paddingLeft = `${20 + (depth + 1) * 14}px`;
                const isR = p.type && String(p.type).toLowerCase().startsWith('r');
                const pIcon = p.icon || (isR ? 'fa-chart-pie' : 'fa-microchip');
                const pIconColor = p.icon_color || (isR ? '#e91e63' : '#546e7a');
                const iconHtml = `<i class="fas ${pIcon}" style="color:${pIconColor}; margin-right:6px"></i>`;
                item.innerHTML = `${iconHtml}<span class="tool-name">${getPluginText(p.name)}</span>`;
                item.dataset.pluginId = p.id;
                item.draggable = true;
                item.ondragstart = (e) => { e.dataTransfer.setData('pluginId', p.id); };
                toolList.appendChild(item);
            });

            catHeader.onclick = () => {
                const isOpen = toolList.style.display !== 'none';
                toolList.style.display = isOpen ? 'none' : 'block';
                catHeader.querySelector('.cat-arrow').innerText = isOpen ? '▸' : '▾';
            };

            parentEl.appendChild(catHeader);
            parentEl.appendChild(toolList);
        });
    };

    renderSidebarTree(sidebarScroll, sidebarTree, 0);

    // expose a per-tab workflow log UI
    try {
        tabs[tabId] = tabs[tabId] || {};
        tabs[tabId].logUI = container.querySelector('.wf-local-log');
        tabs[tabId].logUI.dataset.workflowRunId = workflowLogRunId;
        bindRunLogTarget(workflowLogRunId, tabId);
        attachLogArchiveLink(tabs[tabId].logUI, workflowLogRunId);
    } catch (e) { console.warn('failed to attach wf log UI', e); }

    // Log panel: default closed; resize from its top edge when visible.
    try {
        const logContainer = container.querySelector('.local-log-container');
        const resizeBar = container.querySelector('.wf-log-resize');
        if (logContainer) {
            logContainer.style.display = 'none';
        }
        if (resizeBar) resizeBar.style.display = 'none';
        if (logContainer && resizeBar) {
            resizeBar.onmousedown = event => {
                if (event.button !== 0) return;
                event.preventDefault();
                const startY = event.clientY;
                const startHeight = logContainer.getBoundingClientRect().height;
                const mainHeight = container.querySelector('.wf-main-area').getBoundingClientRect().height;
                const maxHeight = Math.max(60, Math.min(window.innerHeight * 0.5, mainHeight - 180));
                const oldUserSelect = document.body.style.userSelect;
                document.body.style.userSelect = 'none';
                resizeBar.classList.add('is-resizing');
                const onMove = moveEvent => {
                    const height = Math.round(Math.max(60, Math.min(maxHeight, startHeight + startY - moveEvent.clientY)));
                    tabs[tabId].workflowLogHeight = height;
                    logContainer.style.flexBasis = `${height}px`;
                };
                const onUp = () => {
                    document.removeEventListener('mousemove', onMove);
                    document.removeEventListener('mouseup', onUp);
                    document.body.style.userSelect = oldUserSelect;
                    resizeBar.classList.remove('is-resizing');
                };
                document.addEventListener('mousemove', onMove);
                document.addEventListener('mouseup', onUp);
            };
        }
    } catch (e) { console.warn('log init failed', e); }

    // Add a small canvas toolbar for canvas-wide actions
    // Place in wf-main-area (not inside scrollable canvas) so it stays fixed
    const mainArea = container.querySelector('.wf-main-area');
    const toolbar = document.createElement('div');
    toolbar.className = 'wf-canvas-toolbar';
    // toolbar CSS already positions it absolute top-right within wf-main-area
    toolbar.innerHTML = `
        <button type="button" class="wf-clear-all" title="${t('wf-clear-all')}"><i class="fas fa-eraser"></i> ${t('wf-clear-all')}</button>
        <button class="wf-exec-order" title="${ctx.currentLang==='zh'?'执行顺序':'Exec Order'}"><i class="fas fa-sort-numeric-down"></i> ${ctx.currentLang==='zh'?'顺序':'Order'}</button>
        <button class="wf-toggle-log" title="${ctx.currentLang==='zh'?'显示日志':'Show Log'}"><i class="fas fa-terminal"></i> ${ctx.currentLang==='zh'?'显示日志':'Show Log'}</button>
        <button class="wf-export-wf" title="${ctx.currentLang==='zh'?'导出工作流':'Export Workflow'}"><i class="fas fa-file-export"></i> ${ctx.currentLang==='zh'?'导出':'Export'}</button>
        <button class="wf-import-wf" title="${ctx.currentLang==='zh'?'导入工作流':'Import Workflow'}"><i class="fas fa-file-import"></i> ${ctx.currentLang==='zh'?'导入':'Import'}</button>
        <button class="wf-start-all" title="${t('wf-start-all')}"><i class="fas fa-play"></i> ${t('wf-start-all')}</button>
    `;
    mainArea.appendChild(toolbar);
    // Attach toggle handler for workflow log (reliable placement after toolbar exists)
    try {
        const toggleBtn = toolbar.querySelector('.wf-toggle-log');
        const logContainer = container.querySelector('.local-log-container');
        const resizeBar = container.querySelector('.wf-log-resize');
        let logVisible = false;
        if (toggleBtn) {
            toggleBtn.onclick = (e) => {
                logVisible = !logVisible;
                if (logContainer) {
                    logContainer.style.display = logVisible ? '' : 'none';
                    if (logVisible) logContainer.style.flexBasis = `${tabs[tabId].workflowLogHeight || 180}px`;
                }
                if (resizeBar) resizeBar.style.display = logVisible ? 'block' : 'none';
                const newText = logVisible ? (ctx.currentLang==='zh'?'隐藏日志':'Hide Log') : (ctx.currentLang==='zh'?'显示日志':'Show Log');
                toggleBtn.lastChild.textContent = newText;
                toggleBtn.setAttribute('title', newText);
            };
        }
    } catch (e) { console.warn('attach toggle failed', e); }

    // === Minimap overview widget ===
    const minimap = document.createElement('div');
    minimap.className = 'wf-minimap';
    const minimapCanvas = document.createElement('canvas');
    minimap.appendChild(minimapCanvas);
    const minimapViewport = document.createElement('div');
    minimapViewport.className = 'minimap-viewport';
    minimap.appendChild(minimapViewport);

    // Resize handle at top-left corner of minimap
    const minimapResize = document.createElement('div');
    minimapResize.className = 'minimap-resize-handle';
    minimapResize.title = ctx.currentLang==='zh'?'拖动缩放小地图':'Drag to resize minimap';
    minimap.appendChild(minimapResize);
    let mmResizing = false;
    let mmResizeStartX = 0, mmResizeStartY = 0, mmStartW = 0, mmStartH = 0;
    minimapResize.addEventListener('pointerdown', (e) => {
        e.stopPropagation(); e.preventDefault();
        mmResizing = true;
        mmResizeStartX = e.clientX; mmResizeStartY = e.clientY;
        mmStartW = minimap.offsetWidth; mmStartH = minimap.offsetHeight;
        minimapResize.setPointerCapture(e.pointerId);
    });
    minimapResize.addEventListener('pointermove', (e) => {
        if (!mmResizing) return;
        e.preventDefault();
        // Dragging top-left corner: moving left increases width, moving up increases height
        const dw = mmResizeStartX - e.clientX;
        const dh = mmResizeStartY - e.clientY;
        const newW = Math.max(120, Math.min(500, mmStartW + dw));
        const newH = Math.max(80, Math.min(400, mmStartH + dh));
        minimap.style.width = newW + 'px';
        minimap.style.height = newH + 'px';
        updateMinimap();
    });
    minimapResize.addEventListener('pointerup', (e) => {
        mmResizing = false;
        minimapResize.releasePointerCapture(e.pointerId);
    });
    minimapResize.addEventListener('lostpointercapture', () => { mmResizing = false; });

    canvas.appendChild(minimap);

    let minimapFrame = 0;
    let minimapNeedsRedraw = false;
    let minimapBackground = null;
    function updateMinimap(redraw = true) {
        minimapNeedsRedraw = minimapNeedsRedraw || redraw;
        if (minimapFrame) return;
        minimapFrame = requestAnimationFrame(() => {
            // A drag frame may be queued after this one. Commit it first so the
            // overview measures the current position without another layout pass.
            flushCanvasPan();
            flushNodeMove();
            minimapFrame = 0;
            const fullRedraw = minimapNeedsRedraw;
            minimapNeedsRedraw = false;
            if (!canvas.isConnected) return;
            if (fullRedraw || !minimap._mapScale) drawMinimap();
            else updateMinimapViewport();
        });
    }

    function drawMinimap() {
        const nodes = canvasInner.querySelectorAll('.wf-node');
        const ctx = minimapCanvas.getContext('2d');
        const mmW = minimap.clientWidth || 180;
        const mmH = minimap.clientHeight || 130;
        if (minimapCanvas.width !== mmW) minimapCanvas.width = mmW;
        if (minimapCanvas.height !== mmH) minimapCanvas.height = mmH;
        ctx.clearRect(0, 0, mmW, mmH);
        ctx.fillStyle = '#f0f2f5';
        ctx.fillRect(0, 0, mmW, mmH);

        // Draw minimap background (same as canvas background)
        const canvasBg = canvas.style.backgroundImage;
        if (canvasBg && canvasBg !== 'none') {
            const bgUrl = canvasBg.slice(5, -2);
            if (!minimapBackground || minimapBackground.url !== bgUrl) {
                const image = new Image();
                minimapBackground = { url: bgUrl, image };
                image.onload = () => updateMinimap();
                image.src = bgUrl;
            }
            const bgImg = minimapBackground.image;
            if (bgImg.complete && bgImg.naturalWidth) ctx.drawImage(bgImg, 0, 0, mmW, mmH);
        } else {
            minimapBackground = null;
        }

        if (nodes.length === 0) {
            minimap._mapScale = 0;
            minimapViewport.hidden = true;
            return;
        }
        minimapViewport.hidden = false;

        // Include the visible canvas so moving a lone node changes its map position
        // instead of translating the map's bounds along with the node.
        const canvasRect = canvas.getBoundingClientRect();
        let minX = -canvasPanX / canvasScale, minY = -canvasPanY / canvasScale;
        let maxX = minX + canvasRect.width / canvasScale;
        let maxY = minY + canvasRect.height / canvasScale;
        const nodeRects = [];
        nodes.forEach(n => {
            const x = parseFloat(n.style.left) || 0;
            const y = parseFloat(n.style.top) || 0;
            const w = n.offsetWidth;  // with transform:scale, offsetWidth returns unscaled value
            const h = n.offsetHeight;
            nodeRects.push({ x, y, w, h, pluginId: n.dataset.pluginId });
            if (x < minX) minX = x;
            if (y < minY) minY = y;
            if (x + w > maxX) maxX = x + w;
            if (y + h > maxY) maxY = y + h;
        });

        // add some padding
        const pad = 80;
        minX -= pad; minY -= pad; maxX += pad; maxY += pad;
        const rangeW = maxX - minX || 1;
        const rangeH = maxY - minY || 1;
        const scale = Math.min(mmW / rangeW, mmH / rangeH);

        // Draw connections as thin lines
        ctx.strokeStyle = 'rgba(63,81,181,0.5)';
        ctx.lineWidth = 1;
        const innerRect = canvasInner.getBoundingClientRect();
        const portCenters = new Map();
        const centerOf = port => {
            if (!portCenters.has(port)) portCenters.set(port, getPortCenter(port, innerRect));
            return portCenters.get(port);
        };
        connections.forEach(c => {
            const fromPort = findPortElement(c.from.nodeId, c.from.port, c.from.portKey);
            const toPort = findPortElement(c.to.nodeId, c.to.port, c.to.portKey);
            if (!fromPort || !toPort) return;
            const p1 = centerOf(fromPort);
            const p2 = centerOf(toPort);
            const sx = (p1.x - minX) * scale;
            const sy = (p1.y - minY) * scale;
            const ex = (p2.x - minX) * scale;
            const ey = (p2.y - minY) * scale;
            ctx.beginPath();
            ctx.moveTo(sx, sy);
            ctx.lineTo(ex, ey);
            ctx.stroke();
        });

        // Draw node rectangles
        nodeRects.forEach(r => {
            const rx = (r.x - minX) * scale;
            const ry = (r.y - minY) * scale;
            const rw = Math.max(r.w * scale, 4);
            const rh = Math.max(r.h * scale, 3);
            ctx.fillStyle = 'rgba(25,118,210,0.3)';
            ctx.fillRect(rx, ry, rw, rh);
            ctx.strokeStyle = '#1976d2';
            ctx.lineWidth = 0.8;
            ctx.strokeRect(rx, ry, rw, rh);
        });

        // Store mapping for click-to-navigate and viewport-only pan/zoom updates.
        minimap._mapMinX = minX;
        minimap._mapMinY = minY;
        minimap._mapScale = scale;
        updateMinimapViewport();
    }

    function updateMinimapViewport() {
        const scale = minimap._mapScale;
        if (!scale) return;
        const minX = minimap._mapMinX, minY = minimap._mapMinY;
        const mmW = minimapCanvas.width, mmH = minimapCanvas.height;
        const canvasRect = canvas.getBoundingClientRect();
        // The canvas viewport in unscaled canvasInner coords:
        const vpX = -canvasPanX / canvasScale;
        const vpY = -canvasPanY / canvasScale;
        const vpW = canvasRect.width / canvasScale;
        const vpH = canvasRect.height / canvasScale;

        const vpRx = (vpX - minX) * scale;
        const vpRy = (vpY - minY) * scale;
        const vpRw = vpW * scale;
        const vpRh = vpH * scale;

        minimapViewport.style.left = Math.max(0, vpRx) + 'px';
        minimapViewport.style.top = Math.max(0, vpRy) + 'px';
        minimapViewport.style.width = Math.min(vpRw, mmW) + 'px';
        minimapViewport.style.height = Math.min(vpRh, mmH) + 'px';
    }

    // Click on minimap to navigate
    minimap.addEventListener('pointerdown', (e) => {
        e.stopPropagation();
        e.preventDefault();
        const navigateToMinimapPoint = (ev) => {
            const rect = minimap.getBoundingClientRect();
            const mx = ev.clientX - rect.left;
            const my = ev.clientY - rect.top;
            if (!minimap._mapScale) return;
            // Map minimap coords back to canvasInner unscaled coords
            const targetX = mx / minimap._mapScale + (minimap._mapMinX || 0);
            const targetY = my / minimap._mapScale + (minimap._mapMinY || 0);
            // Center the canvas viewport on this point
            const canvasRect = canvas.getBoundingClientRect();
            canvasPanX = -(targetX * canvasScale - canvasRect.width / 2);
            canvasPanY = -(targetY * canvasScale - canvasRect.height / 2);
            applyCanvasTransform();
        };
        navigateToMinimapPoint(e);
        const onMove = (ev) => navigateToMinimapPoint(ev);
        const onUp = () => { document.removeEventListener('pointermove', onMove); document.removeEventListener('pointerup', onUp); };
        document.addEventListener('pointermove', onMove);
        document.addEventListener('pointerup', onUp);
    });

    // Update minimap on zoom, pan, node drag
    const origApply = applyCanvasTransform;
    applyCanvasTransform = function() { origApply(); updateMinimap(false); };

    // Also hook updateConnections to refresh minimap
    const origUpdateConn = updateConnections;
    updateConnections = function(nodeId) { origUpdateConn(nodeId); updateMinimap(); };
    container._wfRefreshConnections = updateConnections;

    // Initial minimap draw
    setTimeout(updateMinimap, 200);

    // === Imported workflow information panel ===
    let workflowInfoPanel = null;
    let workflowInfoState = null;

    const collectWorkflowInfoParameters = (wfData, includeParameters) => {
        if (!includeParameters) return [];
        const groups = [];
        // Match the visible workflow layout instead of the incidental JSON/DOM
        // creation order. Modified status never participates in ordering.
        const orderedNodes = (wfData.nodes || [])
            .map((nodeData, sourceIndex) => ({ nodeData, sourceIndex }))
            .sort((left, right) => {
                const leftX = Number(left.nodeData.x);
                const rightX = Number(right.nodeData.x);
                const leftY = Number(left.nodeData.y);
                const rightY = Number(right.nodeData.y);
                const xDiff = (Number.isFinite(leftX) ? leftX : 0) - (Number.isFinite(rightX) ? rightX : 0);
                if (xDiff !== 0) return xDiff;
                const yDiff = (Number.isFinite(leftY) ? leftY : 0) - (Number.isFinite(rightY) ? rightY : 0);
                return yDiff !== 0 ? yDiff : left.sourceIndex - right.sourceIndex;
            });

        orderedNodes.forEach(({ nodeData }) => {
            if (!nodeData.params || typeof nodeData.params !== 'object') return;
            const plugin = ctx.allPlugins.find(p => p.id === nodeData.pluginId);
            const entries = [];
            const parameterOrder = new Map();
            (plugin && plugin.parameters || []).forEach((param, index) => {
                parameterOrder.set(param.id || param.name || JSON.stringify(param), index);
            });
            const orderedParameterEntries = Object.entries(nodeData.params)
                .map(([paramId, value], sourceIndex) => ({ paramId, value, sourceIndex }))
                .sort((left, right) => {
                    const leftOrder = parameterOrder.has(left.paramId) ? parameterOrder.get(left.paramId) : Number.MAX_SAFE_INTEGER;
                    const rightOrder = parameterOrder.has(right.paramId) ? parameterOrder.get(right.paramId) : Number.MAX_SAFE_INTEGER;
                    return leftOrder !== rightOrder ? leftOrder - rightOrder : left.sourceIndex - right.sourceIndex;
                });
            orderedParameterEntries.forEach(({ paramId, value }) => {
                const meta = plugin && (plugin.parameters || []).find(p =>
                    (p.id || p.name || JSON.stringify(p)) === paramId
                );
                if (meta && (meta.type === 'file' || meta.type === 'group_header' || meta.type === 'button')) return;
                entries.push({
                    paramId,
                    label: meta ? getPluginText(meta.label || paramId) : paramId,
                    rawValue: value,
                    value: _formatWorkflowInfoValue(value),
                    defaultValue: meta ? _workflowParameterDefaultValue(meta) : undefined,
                    modified: _isWorkflowParameterModified(meta, value)
                });
            });
            if (entries.length > 0) {
                groups.push({
                    pluginId: nodeData.pluginId,
                    pluginName: plugin ? getPluginText(plugin.name) : nodeData.pluginId,
                    entries
                });
            }
        });
        return groups;
    };

    const removeWorkflowInfoPanel = () => {
        if (workflowInfoPanel) {
            if (workflowInfoPanel._viewportResizeObserver) {
                workflowInfoPanel._viewportResizeObserver.disconnect();
            }
            workflowInfoPanel.remove();
        }
        workflowInfoPanel = null;
        workflowInfoState = null;
    };

    const createWorkflowInfoPanel = (wfData, options = {}) => {
        removeWorkflowInfoPanel();
        const description = typeof wfData.description === 'string' ? wfData.description.trim() : '';
        const parameterGroups = collectWorkflowInfoParameters(wfData, options.includeParameters === true);
        if (!description && parameterGroups.length === 0) return null;

        const defaultX = 18;
        const defaultY = 18;
        const x = defaultX;
        const y = defaultY;

        const panel = document.createElement('section');
        panel.className = 'wf-info-panel';
        panel.style.left = x + 'px';
        panel.style.top = y + 'px';
        panel.style.zIndex = String(_nodeZCounter = Math.max(_nodeZCounter + 1, 80));
        panel.innerHTML = `
            <div class="wf-info-panel-header">
                <div class="wf-info-panel-title"><i class="fas fa-clipboard-list"></i><span data-wf-info-i18n="title">${ctx.currentLang === 'zh' ? '工作流说明' : 'Workflow Information'}</span></div>
                <button type="button" class="wf-info-panel-toggle" aria-label="${ctx.currentLang === 'zh' ? '折叠说明' : 'Collapse information'}"><i class="fas fa-compress-alt"></i></button>
            </div>
            <div class="wf-info-panel-body"></div>`;

        const body = panel.querySelector('.wf-info-panel-body');
        if (description) {
            const notesSection = document.createElement('div');
            notesSection.className = 'wf-info-panel-section';
            const notesHeading = document.createElement('div');
            notesHeading.className = 'wf-info-panel-section-title';
            notesHeading.innerHTML = `<i class="fas fa-align-left"></i><span data-wf-info-i18n="notes">${ctx.currentLang === 'zh' ? '说明信息' : 'Notes'}</span>`;
            const notes = document.createElement('div');
            notes.className = 'wf-info-panel-notes';
            notes.textContent = description;
            notesSection.append(notesHeading, notes);
            body.appendChild(notesSection);
        }

        if (parameterGroups.length > 0) {
            const paramsSection = document.createElement('div');
            paramsSection.className = 'wf-info-panel-section wf-info-panel-params';
            const paramsHeading = document.createElement('div');
            paramsHeading.className = 'wf-info-panel-section-title';
            paramsHeading.innerHTML = `<i class="fas fa-sliders-h"></i><span data-wf-info-i18n="parameters">${ctx.currentLang === 'zh' ? '参数信息' : 'Parameters'}</span>`;
            paramsSection.appendChild(paramsHeading);
            parameterGroups.forEach((group) => {
                const groupEl = document.createElement('div');
                groupEl.className = 'wf-info-panel-param-group';
                groupEl.dataset.pluginId = group.pluginId;
                const groupTitle = document.createElement('div');
                groupTitle.className = 'wf-info-panel-param-plugin';
                const groupName = document.createElement('span');
                groupName.className = 'wf-info-panel-param-plugin-name';
                groupName.textContent = group.pluginName;
                groupTitle.appendChild(groupName);
                groupEl.appendChild(groupTitle);
                group.entries.forEach((entry) => {
                    const row = document.createElement('div');
                    row.className = 'wf-info-panel-param-row';
                    row.dataset.paramId = entry.paramId;
                    row._workflowInfoRawValue = entry.rawValue;
                    row._workflowInfoDefaultValue = entry.defaultValue;
                    row.classList.toggle('is-modified', entry.modified);
                    const label = document.createElement('span');
                    label.className = 'wf-info-panel-param-label';
                    const labelText = document.createElement('span');
                    labelText.className = 'wf-info-panel-param-label-text';
                    labelText.textContent = entry.label;
                    label.appendChild(labelText);
                    if (entry.modified) {
                        const defaultText = _formatWorkflowInfoValue(entry.defaultValue);
                        row.title = ctx.currentLang === 'zh'
                            ? `此参数值与当前插件默认值不同；默认值：${defaultText}`
                            : `This value differs from the current plugin default. Default: ${defaultText}`;
                    }
                    const value = document.createElement('span');
                    value.className = 'wf-info-panel-param-value';
                    value.textContent = entry.value;
                    value.title = entry.modified ? row.title : entry.value;
                    row.append(label, value);
                    groupEl.appendChild(row);
                });
                paramsSection.appendChild(groupEl);
            });
            body.appendChild(paramsSection);
        }

        workflowInfoState = {
            description,
            hasParameters: parameterGroups.length > 0,
            x,
            y,
            collapsed: false
        };
        workflowInfoPanel = panel;
        // This is a viewport overlay, not a canvas-world object. Keeping it
        // outside canvasInner prevents pan and zoom from moving it off screen.
        canvas.appendChild(panel);

        const clampToViewport = () => {
            if (!panel.isConnected) return;
            const margin = 8;
            const maxX = Math.max(margin, canvas.clientWidth - panel.offsetWidth - margin);
            const maxY = Math.max(margin, canvas.clientHeight - panel.offsetHeight - margin);
            const currentX = Number.isFinite(parseFloat(panel.style.left)) ? parseFloat(panel.style.left) : margin;
            const currentY = Number.isFinite(parseFloat(panel.style.top)) ? parseFloat(panel.style.top) : margin;
            const nextX = Math.min(maxX, Math.max(margin, currentX));
            const nextY = Math.min(maxY, Math.max(margin, currentY));
            panel.style.left = nextX + 'px';
            panel.style.top = nextY + 'px';
            workflowInfoState.x = nextX;
            workflowInfoState.y = nextY;
        };

        const toggle = panel.querySelector('.wf-info-panel-toggle');
        const setCollapsed = (collapsed) => {
            workflowInfoState.collapsed = !!collapsed;
            panel.classList.toggle('collapsed', workflowInfoState.collapsed);
            toggle.innerHTML = workflowInfoState.collapsed
                ? '<i class="fas fa-info"></i>'
                : '<i class="fas fa-compress-alt"></i>';
            toggle.title = workflowInfoState.collapsed
                ? (ctx.currentLang === 'zh' ? '展开工作流说明' : 'Expand workflow information')
                : (ctx.currentLang === 'zh' ? '折叠为悬浮球' : 'Collapse to floating button');
            toggle.setAttribute('aria-label', toggle.title);
            requestAnimationFrame(clampToViewport);
        };

        // Collapse immediately on the first press. When collapsed, the same
        // control bubbles to the header so a click expands and a drag moves it.
        toggle.onpointerdown = (event) => {
            if (workflowInfoState.collapsed || event.button !== 0) return;
            event.preventDefault();
            event.stopPropagation();
            setCollapsed(true);
        };
        toggle.onclick = event => {
            event.preventDefault();
            event.stopPropagation();
        };
        // Imported workflow information always starts expanded. Collapse is a
        // local viewing choice and is never restored from the workflow file.
        setCollapsed(false);

        const header = panel.querySelector('.wf-info-panel-header');
        header.onpointerdown = (event) => {
            if (event.button !== 0) return;
            if (event.target.closest('.wf-info-panel-toggle') && !workflowInfoState.collapsed) return;
            event.preventDefault();
            event.stopPropagation();
            const startClientX = event.clientX;
            const startClientY = event.clientY;
            const startLeft = parseFloat(panel.style.left) || 0;
            const startTop = parseFloat(panel.style.top) || 0;
            const collapsedAtStart = workflowInfoState.collapsed;
            let moved = false;
            panel.style.zIndex = String(_nodeZCounter = Math.max(_nodeZCounter + 1, 80));
            header.setPointerCapture(event.pointerId);
            const move = (moveEvent) => {
                if (Math.abs(moveEvent.clientX - startClientX) > 3 || Math.abs(moveEvent.clientY - startClientY) > 3) {
                    moved = true;
                }
                const nextX = startLeft + (moveEvent.clientX - startClientX);
                const nextY = startTop + (moveEvent.clientY - startClientY);
                panel.style.left = nextX + 'px';
                panel.style.top = nextY + 'px';
                clampToViewport();
            };
            const cleanup = () => {
                header.removeEventListener('pointermove', move);
                header.removeEventListener('pointerup', finish);
                header.removeEventListener('lostpointercapture', cancel);
            };
            const finish = () => {
                cleanup();
                if (collapsedAtStart && !moved) setCollapsed(false);
            };
            const cancel = () => cleanup();
            header.addEventListener('pointermove', move);
            header.addEventListener('pointerup', finish);
            header.addEventListener('lostpointercapture', cancel);
        };
        panel.addEventListener('pointerdown', event => event.stopPropagation());

        if (typeof ResizeObserver === 'function') {
            panel._viewportResizeObserver = new ResizeObserver(clampToViewport);
            panel._viewportResizeObserver.observe(canvas);
            panel._viewportResizeObserver.observe(panel);
        }
        requestAnimationFrame(clampToViewport);
        return panel;
    };

    let activeCanvasRuns = 0;
    let restoreConnectionsTimer = null;

    function clearCanvas() {
        clearTimeout(restoreConnectionsTimer);
        restoreConnectionsTimer = null;
        if (dragNode) stopNodeMove();
        cancelPendingConnection();
        canvasInner.querySelectorAll('.wf-node').forEach(node => node.remove());
        removeWorkflowInfoPanel();
        connections.forEach(connection => connection.path?.remove());
        connections.length = 0;
        customExecOrder = null;
        updateConnections();
    }

    function canClearCanvas() {
        if (!activeCanvasRuns) return true;
        _showToast(t('wf-clear-all-running'), 'warning');
        return false;
    }

    toolbar.querySelector('.wf-clear-all').onclick = async () => {
        if (!canClearCanvas() || (!canvasInner.querySelector('.wf-node') && !connections.length && !pending && !workflowInfoPanel)) return;
        const confirmed = await _showInlineConfirm(t('wf-clear-all-confirm'), {
            title: t('wf-clear-all'),
            okText: t('wf-clear-all'),
            danger: true
        });
        if (confirmed && container.isConnected && canClearCanvas()) clearCanvas();
    };

    // === Export Workflow ===
    toolbar.querySelector('.wf-export-wf').onclick = async () => {
        const exportOptions = await _showWorkflowExportDialog({
            description: workflowInfoState ? workflowInfoState.description : '',
            includeParams: workflowInfoState ? workflowInfoState.hasParameters : false
        });
        if (!exportOptions.confirmed) return;
        const nodes = Array.from(canvasInner.querySelectorAll('.wf-node'));
        const wfData = {
            // Runtime paths and selected files are never shared. Parameter
            // values are opt-in and can still be discarded by the importer.
            version: 4,
            description: exportOptions.description,
            includeParams: exportOptions.includeParams,
            nodes: nodes.map(n => {
                const nodeId = n.getAttribute('data-id');
                const exportedNode = {
                    id: nodeId,
                    pluginId: n.dataset.pluginId,
                    x: parseFloat(n.style.left) || 0,
                    y: parseFloat(n.style.top) || 0
                };
                if (exportOptions.includeParams) {
                    exportedNode.params = { ...(n._params || {}) };
                }
                return exportedNode;
            }),
            connections: connections.map(c => ({
                from: { nodeId: c.from.nodeId, port: c.from.port, portKey: c.from.portKey },
                to: { nodeId: c.to.nodeId, port: c.to.port, portKey: c.to.portKey }
            }))
        };
        const json = JSON.stringify(wfData, null, 2);
        const blob = new Blob([json], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'workflow_' + new Date().toISOString().slice(0,10) + '.json';
        a.click();
        URL.revokeObjectURL(url);
        log(ctx.currentLang==='zh' ? '[SYSTEM] 工作流已导出' : '[SYSTEM] Workflow exported');
    };

    // === Import Workflow ===
    toolbar.querySelector('.wf-import-wf').onclick = () => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.json';
        input.style.display = 'none';
        input.onchange = () => {
            const file = input.files[0];
            if (!file) return;
            const reader = new FileReader();
            reader.onload = async (ev) => {
                try {
                    const wfData = JSON.parse(ev.target.result);
                    if (!wfData || !wfData.nodes) { alert(ctx.currentLang==='zh'?'无效的工作流文件':'Invalid workflow file'); return; }

                    // Collect missing plugins and show one import dialog that
                    // includes the author's description and parameter choice.
                    const missingPlugins = [];
                    (wfData.nodes || []).forEach(nd => {
                        const plugin = ctx.allPlugins.find(p => p.id === nd.pluginId);
                        if (!plugin) {
                            if (!missingPlugins.includes(nd.pluginId)) missingPlugins.push(nd.pluginId);
                        }
                    });
                    const hasExportedParams = wfData.includeParams === true
                        && (wfData.nodes || []).some(nd => nd.params && typeof nd.params === 'object');
                    const importOptions = await _showWorkflowImportDialog({
                        description: typeof wfData.description === 'string' ? wfData.description : '',
                        hasParameters: hasExportedParams,
                        missingPlugins
                    });
                    if (!importOptions.confirmed) return;
                    const preserveParams = hasExportedParams && importOptions.preserveParams;

                    clearCanvas();

                    // Imported workflows never inherit paths from their author.
                    // This also sanitizes legacy workflow files (version 1).
                    ctx.wfGlobalWorkDir = '';
                    workDirInput.value = '';
                    ctx.wfLastRunOutputDir = '';

                    // Map old nodeId -> new nodeId
                    const idMap = {};

                    // Recreate nodes
                    wfData.nodes.forEach(nd => {
                        const plugin = ctx.allPlugins.find(p => p.id === nd.pluginId);
                        if (!plugin) { log('[WARN] Plugin not found: ' + nd.pluginId); return; }
                        const nodeEl = createNode(plugin, nd.x, nd.y);
                        const newId = nodeEl.getAttribute('data-id');
                        idMap[nd.id] = newId;

                        // createNode initializes current plugin defaults. Only
                        // explicitly exported non-file parameters are optionally
                        // restored; files and output paths are always ignored.
                        if (preserveParams && nd.params && typeof nd.params === 'object') {
                            Object.entries(nd.params).forEach(([paramId, value]) => {
                                const paramMeta = (plugin.parameters || []).find(p =>
                                    p.type !== 'file' && (p.id || p.name || JSON.stringify(p)) === paramId
                                );
                                if (!paramMeta) return;
                                const label = Array.from(nodeEl.querySelectorAll('.wf-param-label')).find(el => el.dataset.paramId === paramId);
                                const input = label && label.parentElement ? label.parentElement.querySelector('.wf-param-input') : null;
                                if (!input) {
                                    nodeEl._params[paramId] = value;
                                    return;
                                }
                                if (paramMeta.type === 'tag_select' && typeof input._tsSetValues === 'function') {
                                    input._tsSetValues(value, true);
                                } else if (input.type === 'checkbox') {
                                    const checked = value === true || value === 1 || value === 'true'
                                        || (paramMeta.value !== undefined && value === paramMeta.value);
                                    input.checked = checked;
                                    input.dispatchEvent(new Event('change', { bubbles: true }));
                                } else {
                                    input.value = value === null || value === undefined ? '' : value;
                                    input.dispatchEvent(new Event(input.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
                                }
                            });
                        }
                    });

                    // Sharing notes become a movable canvas object. Parameter
                    // values are shown only when the importer chose to keep them.
                    createWorkflowInfoPanel(wfData, { includeParameters: preserveParams });

                    // Recreate connections (with mapped node IDs)
                    restoreConnectionsTimer = setTimeout(() => {
                        restoreConnectionsTimer = null;
                        (wfData.connections || []).forEach(cd => {
                            const fromId = idMap[cd.from.nodeId];
                            const toId = idMap[cd.to.nodeId];
                            if (!fromId || !toId) return;

                            // Remap port keys
                            const remapKey = (key, oldId, newId) => {
                                if (!key) return key;
                                return key.replace(oldId, newId);
                            };

                            const fromPortKey = remapKey(cd.from.portKey, cd.from.nodeId, fromId);
                            const toPortKey = remapKey(cd.to.portKey, cd.to.nodeId, toId);

                            const fromPort = findPortElement(fromId, cd.from.port, fromPortKey);
                            const toPort = findPortElement(toId, cd.to.port, toPortKey);
                            if (!fromPort || !toPort) { log('[WARN] Could not restore connection'); return; }

                            const pathEl = document.createElementNS('http://www.w3.org/2000/svg','path');
                            pathEl.setAttribute('stroke','#3f51b5');
                            pathEl.setAttribute('stroke-width','2.5');
                            pathEl.setAttribute('fill','none');
                            pathEl.setAttribute('stroke-linecap','round');
                            pathEl.setAttribute('marker-end',`url(#${markerId})`);
                            svg.appendChild(pathEl);

                            const conn = {
                                from: { nodeId: fromId, port: cd.from.port, portKey: fromPortKey },
                                to: { nodeId: toId, port: cd.to.port, portKey: toPortKey },
                                path: pathEl
                            };
                            connections.push(conn);

                            // Add interaction handlers
                            try {
                                pathEl.style.pointerEvents = 'stroke';
                                pathEl.style.cursor = 'pointer';
                                pathEl.innerHTML = ctx.currentLang === 'zh' ? '<title>右键可删除连线</title>' : '<title>Right-click to delete connection</title>';
                                pathEl.addEventListener('contextmenu', (e) => {
                                    e.preventDefault(); e.stopPropagation();
                                    const idx = connections.indexOf(conn);
                                    if (idx >= 0) connections.splice(idx, 1);
                                    try { pathEl.remove(); } catch(ex){}
                                    updateConnections();
                                });
                                pathEl.onmouseenter = () => {
                                    pathEl.setAttribute('stroke', '#ff5722');
                                    pathEl.setAttribute('stroke-width', '4');
                                    pathEl.setAttribute('marker-end', `url(#${markerId}-hover)`);
                                    const p1 = getPortCenter(fromPort);
                                    const p2 = getPortCenter(toPort);
                                    connDel.style.left = ((p1.x + p2.x) / 2) + 'px';
                                    connDel.style.top = ((p1.y + p2.y) / 2) + 'px';
                                    connDel.style.display = 'flex';
                                    connDelTarget = conn;
                                };
                                pathEl.onmouseleave = () => {
                                    pathEl.setAttribute('stroke', '#3f51b5');
                                    pathEl.setAttribute('stroke-width', '2.5');
                                    pathEl.setAttribute('marker-end', `url(#${markerId})`);
                                    setTimeout(() => { if (!connDel.matches(':hover')) { connDel.style.display = 'none'; connDelTarget = null; } }, 200);
                                };
                            } catch(e){}
                        });
                        updateConnections();
                        log(ctx.currentLang==='zh' ? '[SYSTEM] 工作流已导入' : '[SYSTEM] Workflow imported');
                    }, 100);

                } catch (e) {
                    console.error('Import error', e);
                    alert(ctx.currentLang==='zh'?'导入失败: ':'Import failed: ' + e.message);
                }
            };
            reader.readAsText(file);
        };
        document.body.appendChild(input);
        input.click();
        input.remove();
    };

    toolbar.querySelector('.wf-start-all').onclick = async () => {
        ctx.stopWorkflowScheduling = false;
        ctx.activeWorkflowRuns += 1;
        activeCanvasRuns += 1;
        try {
        log('[SYSTEM] Workflow started');
        const nodes = Array.from(canvasInner.querySelectorAll('.wf-node'));
        const nodeIds = nodes.map(n => n.getAttribute('data-id'));

        // Build execution groups (array of arrays); same group = parallel
        let execGroups;
        if (customExecOrder && customExecOrder.length > 0) {
            // Use user-defined groups, append any missing nodes as last group
            const inGroups = new Set(customExecOrder.flat());
            const missing = nodeIds.filter(id => !inGroups.has(id));
            execGroups = customExecOrder.map(g => g.filter(id => nodeIds.includes(id))).filter(g => g.length > 0);
            if (missing.length > 0) execGroups.push(missing);
        } else {
            execGroups = computeTopoGroups();
        }

        // The configured groups are only a priority. Graph dependencies always
        // take precedence, including when a custom order reverses two nodes.
        const preferredStep = new Map();
        execGroups.forEach((group, step) => group.forEach(id => preferredStep.set(id, step)));
        const executionStatus = new Map(nodeIds.map(id => [id, 'pending']));
        const pendingNodes = new Set(nodeIds);
        nodes.forEach(n => {
            n._lastRunStatus = 'pending';
            delete n.dataset.workflowRunStatus;
        });

        const upstreamIdsFor = (nodeId) => Array.from(new Set(
            connections.filter(c => c.to.nodeId === nodeId).map(c => c.from.nodeId)
        )).filter(id => executionStatus.has(id));

        const setExecutionStatus = (nodeId, status) => {
            executionStatus.set(nodeId, status);
            const node = canvasInner.querySelector(`.wf-node[data-id="${nodeId}"]`);
            if (node) {
                node._lastRunStatus = status;
                node.dataset.workflowRunStatus = status;
            }
        };

        while (pendingNodes.size > 0 && !ctx.stopWorkflowScheduling) {
            // Propagate failure only along connected downstream branches.
            for (const nodeId of Array.from(pendingNodes)) {
                const blocking = upstreamIdsFor(nodeId).filter(id => {
                    const status = executionStatus.get(id);
                    return status === 'failed' || status === 'blocked';
                });
                if (blocking.length === 0) continue;
                setExecutionStatus(nodeId, 'blocked');
                pendingNodes.delete(nodeId);
                const node = canvasInner.querySelector(`.wf-node[data-id="${nodeId}"]`);
                log(`[SYSTEM] Skipped node ${(node && node.dataset.pluginId) || nodeId}: upstream dependency did not succeed (${blocking.join(', ')})`);
            }

            const ready = Array.from(pendingNodes).filter(nodeId =>
                upstreamIdsFor(nodeId).every(id => executionStatus.get(id) === 'success')
            );
            if (ready.length === 0) {
                // Remaining nodes form a cycle or have an unresolved dependency.
                for (const nodeId of Array.from(pendingNodes)) {
                    setExecutionStatus(nodeId, 'blocked');
                    pendingNodes.delete(nodeId);
                    const node = canvasInner.querySelector(`.wf-node[data-id="${nodeId}"]`);
                    log(`[SYSTEM] Skipped node ${(node && node.dataset.pluginId) || nodeId}: dependency cycle or unresolved dependency`);
                }
                break;
            }

            const minStep = Math.min(...ready.map(id => preferredStep.get(id) ?? Number.MAX_SAFE_INTEGER));
            const batch = ready.filter(id => (preferredStep.get(id) ?? Number.MAX_SAFE_INTEGER) === minStep);
            const promises = batch.map(async (nodeId) => {
                const n = canvasInner.querySelector(`.wf-node[data-id="${nodeId}"]`);
                if (!n) {
                    setExecutionStatus(nodeId, 'failed');
                    return;
                }

                const plugin = ctx.allPlugins.find(p => p.id === n.dataset.pluginId);
                const startBtn = n.querySelector('.node-controls .btn-start');
                const stopBtn = n.querySelector('.node-controls .btn-stop');
                if (!plugin || !startBtn || startBtn.disabled) {
                    setExecutionStatus(nodeId, 'failed');
                    log(`[ERROR] Node could not start: ${n.dataset.pluginId || nodeId}`);
                    return;
                }

                const missingParams = [];
                (plugin.parameters || []).forEach(p => {
                    if (p.type !== 'file' && !isWorkflowTextInput(p)) return;
                    if (p.showWhen && !evaluateLogic(p.showWhen, n._params || {})) return;
                    const pid = p.id || p.name || JSON.stringify(p);
                    const existing = isWorkflowTextInput(p)
                        ? !!(n._params && String(n._params[pid] || '').length)
                        : !!(n._fileLists && n._fileLists[pid] && n._fileLists[pid].length > 0);
                    const hasIncoming = connections.some(c => c.to.nodeId === nodeId && portKeyMatchesParam(c.to.portKey, pid));
                    if (!existing && hasIncoming) missingParams.push(pid);
                });

                for (const paramId of missingParams) {
                    try {
                        const paramMeta = (plugin.parameters || []).find(p => (p.id || p.name || JSON.stringify(p)) === paramId);
                        await autoSelectForParam(n, paramId, paramMeta, { waitForUpstream: true, autoStartIfReady: false, maxWaitSec: 60 });
                    } catch (e) { console.warn('autoSelect in StartAll failed', e); }
                }
                const stillMissing = missingParams.some(paramId => {
                    const paramMeta = (plugin.parameters || []).find(p => (p.id || p.name || JSON.stringify(p)) === paramId);
                    return isWorkflowTextInput(paramMeta)
                        ? !(n._params && String(n._params[paramId] || '').length)
                        : !(n._fileLists && n._fileLists[paramId] && n._fileLists[paramId].length > 0);
                });
                if (stillMissing) {
                    setExecutionStatus(nodeId, 'failed');
                    log(`[ERROR] Node could not start because connected upstream input is missing: ${plugin.id}`);
                    return;
                }

                if (ctx.stopWorkflowScheduling) return;
                const succeeded = await startNode(n, plugin, startBtn, stopBtn);
                setExecutionStatus(nodeId, succeeded ? 'success' : 'failed');
            });

            await Promise.all(promises);
            batch.forEach(id => pendingNodes.delete(id));

            for (const nodeId of batch) {
                if (executionStatus.get(nodeId) !== 'success') continue;
                const n = canvasInner.querySelector(`.wf-node[data-id="${nodeId}"]`);
                if (n && n._outDir) {
                    try {
                        if (await require('electron').ipcRenderer.invoke('host-fs-exists', n._outDir)) {
                            const allFiles = await listDir(n._outDir, true);
                            n._outputFiles = allFiles.filter(f => !isSystemLogFile(f));
                        }
                    } catch(e) { console.warn('Re-scan output dir failed', e); }
                }
            }
            await new Promise(r => setTimeout(r, 500));
        }

        } finally {
            activeCanvasRuns -= 1;
            log(ctx.stopWorkflowScheduling ? '[SYSTEM] Workflow stopped' : '[SYSTEM] Workflow finished');
            ctx.activeWorkflowRuns -= 1;
        }
    };

    const applyToAllNodes = (fn) => {
        const nodes = canvasInner.querySelectorAll('.wf-node');
        nodes.forEach(n => fn(n));
        updateConnections();
    };

    // === Canvas zoom (scroll wheel) and pan (drag blank area) ===
    let canvasScale = 1;
    let canvasPanX = 0, canvasPanY = 0;
    function applyCanvasTransform() {
        // Galaxy-style unified view transform:
        // CSS transform:scale() for standardized scaling (replaces non-standard zoom).
        // All children (nodes + SVG) are in the same transform matrix,
        // so connections automatically stay aligned with ports during zoom/pan.
        canvasInner.style.transform = `translate(${canvasPanX}px, ${canvasPanY}px) scale(${canvasScale})`;
    }

    // Scroll wheel zooms canvas
    canvas.addEventListener('wheel', (e) => {
        const infoPanel = e.target && e.target.closest
            ? e.target.closest('.wf-info-panel')
            : null;
        if (infoPanel) {
            // The information panel owns wheel input so long notes can scroll
            // without zooming the workflow beneath it.
            e.stopPropagation();
            return;
        }
        const fileBox = e.target && e.target.closest
            ? e.target.closest('.wf-input-file, .wf-output-filebox')
            : null;
        if (fileBox) {
            // File lists own the wheel while hovered, even at their scroll
            // limits, so the canvas never unexpectedly zooms underneath them.
            e.preventDefault();
            e.stopPropagation();
            fileBox.scrollTop += e.deltaY;
            return;
        }
        e.preventDefault();
        const delta = e.deltaY > 0 ? -0.08 : 0.08;
        const newScale = Math.max(0.2, Math.min(3, canvasScale + delta));
        // zoom toward mouse position
        const rect = canvas.getBoundingClientRect();
        const mx = e.clientX - rect.left;
        const my = e.clientY - rect.top;
        // adjust pan so zoom centers on mouse
        canvasPanX = mx - (mx - canvasPanX) * (newScale / canvasScale);
        canvasPanY = my - (my - canvasPanY) * (newScale / canvasScale);
        canvasScale = newScale;
        applyCanvasTransform();
        // Don't recalculate connections — SVG and nodes share the same transform matrix
        // inside canvasInner (Galaxy-style unified view transform). Connections are inherently stable.
    }, { passive: false });

    // Drag blank canvas area to pan
    let isPanning = false;
    let panStartX = 0, panStartY = 0, panStartPX = 0, panStartPY = 0;
    let panFrame = 0, panPointer = null;
    function flushCanvasPan() {
        if (panFrame) cancelAnimationFrame(panFrame);
        panFrame = 0;
        if (!isPanning || !panPointer) return;
        const { clientX, clientY } = panPointer;
        panPointer = null;
        canvasPanX = panStartPX + (clientX - panStartX);
        canvasPanY = panStartPY + (clientY - panStartY);
        applyCanvasTransform();
        if (pending) {
            pendingPointerClientX = clientX;
            pendingPointerClientY = clientY;
            updatePendingPath(clientX, clientY);
        }
    }
    canvas.addEventListener('pointerdown', (e) => {
        // While carrying a connection, hold the right mouse button anywhere
        // on the canvas to pan without dropping the pending line.
        if (pending) {
            if (e.button !== 2) return;
            isPanning = true;
            panStartX = e.clientX; panStartY = e.clientY;
            panStartPX = canvasPanX; panStartPY = canvasPanY;
            canvas.style.cursor = 'grabbing';
            e.preventDefault();
            e.stopPropagation();
            return;
        }
        // Otherwise only left-drag blank canvas areas.
        if (e.target === canvas || e.target === canvasInner || e.target === svg || e.target.closest('.wf-svg-layer')) {
            if (e.button !== 0) return; // left click only
            isPanning = true;
            panStartX = e.clientX; panStartY = e.clientY;
            panStartPX = canvasPanX; panStartPY = canvasPanY;
            canvas.style.cursor = 'grabbing';
            e.preventDefault();
        }
    });
    document.addEventListener('pointermove', (e) => {
        if (!isPanning) return;
        panPointer = { clientX: e.clientX, clientY: e.clientY };
        if (!panFrame) panFrame = requestAnimationFrame(flushCanvasPan);
        // No need to recalculate connections — SVG and nodes pan together inside canvasInner.
    });
    document.addEventListener('pointerup', (e) => {
        if (isPanning) {
            flushCanvasPan();
            isPanning = false;
            canvas.style.cursor = pending ? 'crosshair' : '';
        }
    });
    canvas.addEventListener('contextmenu', (e) => {
        if (!pending) return;
        e.preventDefault();
        e.stopPropagation();
    });


    // === Execution Order UI ===
    let customExecOrder = null; // null means auto; [[id1,id2],[id3],...] = groups (same group = parallel)

    // Convert flat topo order into groups; nodes with same indegree level go into same group
    function computeTopoGroups() {
        const nodes = Array.from(canvasInner.querySelectorAll('.wf-node'));
        const nodeIds = nodes.map(n => n.getAttribute('data-id'));
        const indegree = {}; const adj = {};
        nodeIds.forEach(id => { indegree[id] = 0; adj[id] = []; });
        connections.forEach(c => {
            if (adj[c.from.nodeId]) adj[c.from.nodeId].push(c.to.nodeId);
            if (indegree[c.to.nodeId] !== undefined) indegree[c.to.nodeId] += 1;
        });
        // BFS layer-by-layer: each layer can run in parallel
        const groups = [];
        const remaining = new Set(nodeIds);
        while (remaining.size > 0) {
            const layer = [];
            remaining.forEach(id => {
                if (indegree[id] === 0) layer.push(id);
            });
            if (layer.length === 0) { groups.push([...remaining]); break; }
            groups.push(layer);
            layer.forEach(id => {
                remaining.delete(id);
                (adj[id] || []).forEach(nxt => { indegree[nxt] -= 1; });
            });
        }
        return groups;
    }

    function showExecOrderModal() {
        // Build step map: nodeId -> stepNumber
        let groups;
        if (customExecOrder && customExecOrder.length > 0) {
            groups = customExecOrder.map(g => [...g]);
        } else {
            groups = computeTopoGroups();
        }
        // Flatten to stepMap for UI
        const stepMap = {}; // nodeId -> stepNumber (1-based)
        groups.forEach((g, idx) => { g.forEach(nid => { stepMap[nid] = idx + 1; }); });

        const overlay = document.createElement('div');
        overlay.className = 'wf-order-overlay';
        const modal = document.createElement('div');
        modal.className = 'wf-order-modal';
        const title = document.createElement('div');
        title.className = 'wf-order-title';
        title.innerHTML = `<i class="fas fa-sort-numeric-down"></i> ${ctx.currentLang==='zh'?'执行顺序 (相同步骤号=并行)':'Execution Order (same step = parallel)'}`;
        modal.appendChild(title);

        const hintEl = document.createElement('div');
        hintEl.style.cssText = 'padding:6px 18px; font-size:11px; color:#888; border-bottom:1px solid #eee;';
        hintEl.innerText = ctx.currentLang==='zh' ? '设置相同的步骤号可让工具同时启动' : 'Set the same step number to run tools in parallel';
        modal.appendChild(hintEl);

        const listEl = document.createElement('div');
        listEl.className = 'wf-order-list';

        // Collect all node ids
        const allNodeIds = Array.from(canvasInner.querySelectorAll('.wf-node')).map(n => n.getAttribute('data-id'));
        // Ensure all nodes in stepMap
        allNodeIds.forEach(nid => { if (!stepMap[nid]) stepMap[nid] = (groups.length || 0) + 1; });

        function renderList() {
            listEl.innerHTML = '';
            // sort by step number, then by name
            const sorted = [...allNodeIds].sort((a, b) => (stepMap[a] || 99) - (stepMap[b] || 99));
            sorted.forEach(nid => {
                const node = canvasInner.querySelector(`.wf-node[data-id="${nid}"]`);
                if (!node) return;
                const plugin = ctx.allPlugins.find(p => p.id === node.dataset.pluginId);
                const name = plugin ? getPluginText(plugin.name) : nid;
                const item = document.createElement('div');
                item.className = 'wf-order-item';
                item.dataset.nid = nid;

                const stepInput = document.createElement('input');
                stepInput.type = 'number';
                stepInput.min = 1;
                stepInput.value = stepMap[nid] || 1;
                stepInput.style.cssText = 'width:42px; text-align:center; font-size:13px; font-weight:700; border:1px solid #ddd; border-radius:6px; padding:2px 4px; color:#1976d2;';
                stepInput.onchange = () => {
                    stepMap[nid] = Math.max(1, parseInt(stepInput.value) || 1);
                    renderList(); // re-sort
                };
                stepInput.addEventListener('pointerdown', e => e.stopPropagation());

                const nameSpan = document.createElement('span');
                nameSpan.className = 'wf-order-name';
                nameSpan.innerText = name;

                // highlight node on hover
                item.onmouseenter = () => { if (node) node.style.outline = '3px solid #ff9800'; };
                item.onmouseleave = () => { if (node) node.style.outline = ''; };

                item.appendChild(stepInput);
                item.appendChild(nameSpan);
                listEl.appendChild(item);
            });
        }
        renderList();
        modal.appendChild(listEl);

        // Show execution order badges on nodes
        function updateOrderBadges() {
            canvasInner.querySelectorAll('.wf-order-badge').forEach(b => b.remove());
            allNodeIds.forEach(nid => {
                const node = canvasInner.querySelector(`.wf-node[data-id="${nid}"]`);
                if (!node) return;
                const badge = document.createElement('div');
                badge.className = 'wf-order-badge';
                badge.innerText = stepMap[nid] || '?';
                node.appendChild(badge);
            });
        }

        const btnRow = document.createElement('div');
        btnRow.className = 'wf-order-btns';
        const autoBtn = document.createElement('button');
        autoBtn.className = 'wf-order-auto-btn';
        autoBtn.innerHTML = `<i class="fas fa-magic"></i> ${ctx.currentLang==='zh'?'自动排序':'Auto Sort'}`;
        autoBtn.onclick = () => {
            const autoGroups = computeTopoGroups();
            autoGroups.forEach((g, idx) => { g.forEach(nid => { stepMap[nid] = idx + 1; }); });
            renderList();
        };
        const confirmBtn = document.createElement('button');
        confirmBtn.className = 'wf-order-confirm-btn';
        confirmBtn.innerHTML = `<i class="fas fa-check"></i> ${ctx.currentLang==='zh'?'确认':'Confirm'}`;
        confirmBtn.onclick = () => {
            // Rebuild groups from stepMap
            const groupMap = {};
            Object.keys(stepMap).forEach(nid => {
                const s = stepMap[nid];
                if (!groupMap[s]) groupMap[s] = [];
                groupMap[s].push(nid);
            });
            const sortedSteps = Object.keys(groupMap).map(Number).sort((a, b) => a - b);
            customExecOrder = sortedSteps.map(s => groupMap[s]);
            updateOrderBadges();
            overlay.remove();
        };
        const cancelBtn = document.createElement('button');
        cancelBtn.className = 'wf-order-cancel-btn';
        cancelBtn.innerText = ctx.currentLang==='zh'?'取消':'Cancel';
        cancelBtn.onclick = () => { overlay.remove(); };
        btnRow.appendChild(autoBtn);
        btnRow.appendChild(confirmBtn);
        btnRow.appendChild(cancelBtn);
        modal.appendChild(btnRow);
        overlay.appendChild(modal);
        document.body.appendChild(overlay);
    }

    toolbar.querySelector('.wf-exec-order').onclick = () => showExecOrderModal();

    let dragNode = null;
    let nodeMoveFrame = 0, nodePointer = null;
    let startX, startY, initialLeft, initialTop;
    let _nodeZCounter = 10;  // incremental z-index for bringing dragged nodes to front

    // canvas drag/drop (from sidebar)
    canvas.ondragover = e => e.preventDefault();
    canvasInner.ondragover = e => e.preventDefault();
    canvas.ondrop = e => {
        e.preventDefault();
        const pluginId = e.dataTransfer.getData('pluginId');
        if (pluginId) {
            const plugin = ctx.allPlugins.find(x => x.id === pluginId);
            // Calculate position in canvasInner coordinate space (accounting for zoom/pan)
            const rect = canvasInner.getBoundingClientRect();
            const x = (e.clientX - rect.left) / canvasScale;
            const y = (e.clientY - rect.top) / canvasScale;
            createNode(plugin, Math.max(10, x), Math.max(10, y));
        }
    };

    // connections store
    const connections = [];
    let pending = null; // {path, from:{nodeId, portIndex, portKey}}
    let pendingPointerClientX = null;
    let pendingPointerClientY = null;
    let pendingAutoPanFrame = null;

    function stopPendingAutoPan() {
        if (pendingAutoPanFrame !== null) cancelAnimationFrame(pendingAutoPanFrame);
        pendingAutoPanFrame = null;
        pendingPointerClientX = null;
        pendingPointerClientY = null;
    }

    function runPendingAutoPan() {
        pendingAutoPanFrame = null;
        if (!pending) return;
        if (pendingPointerClientX !== null && pendingPointerClientY !== null && !isPanning) {
            const rect = canvas.getBoundingClientRect();
            const edge = 56;
            const maxSpeed = 14;
            const x = pendingPointerClientX;
            const y = pendingPointerClientY;
            let moveX = 0;
            let moveY = 0;
            if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
                if (x < rect.left + edge) moveX = maxSpeed * (1 - (x - rect.left) / edge);
                else if (x > rect.right - edge) moveX = -maxSpeed * (1 - (rect.right - x) / edge);
                if (y < rect.top + edge) moveY = maxSpeed * (1 - (y - rect.top) / edge);
                else if (y > rect.bottom - edge) moveY = -maxSpeed * (1 - (rect.bottom - y) / edge);
            }
            if (Math.abs(moveX) > 0.1 || Math.abs(moveY) > 0.1) {
                canvasPanX += moveX;
                canvasPanY += moveY;
                applyCanvasTransform();
                updatePendingPath(x, y);
            }
        }
        pendingAutoPanFrame = requestAnimationFrame(runPendingAutoPan);
    }

    function startPendingAutoPan() {
        if (pendingAutoPanFrame === null) pendingAutoPanFrame = requestAnimationFrame(runPendingAutoPan);
    }

    function isSamePortRef(a, b) {
        if (!a || !b) return false;
        return a.nodeId === b.nodeId
            && String(a.port || '') === String(b.port || '')
            && String(a.portKey || '') === String(b.portKey || '');
    }

    function cancelPendingConnection() {
        if (!pending) return;
        try { if (pending.path && pending.path.parentNode) pending.path.parentNode.removeChild(pending.path); } catch(e){}
        pending = null;
        stopPendingAutoPan();
        if (!isPanning) canvas.style.cursor = '';
    }

    function beginPendingConnection(from, options = {}) {
        const wasSameStart = pending && isSamePortRef(pending.from, from);
        cancelPendingConnection();
        if (wasSameStart) return false;

        const pathEl = document.createElementNS('http://www.w3.org/2000/svg','path');
        pathEl.setAttribute('stroke','#3f51b5');
        pathEl.setAttribute('stroke-width', options.strokeWidth || '2.5');
        pathEl.setAttribute('fill','none');
        pathEl.setAttribute('stroke-linecap','round');
        pathEl.setAttribute('marker-end',`url(#${markerId})`);
        pathEl.style.pointerEvents = 'none';
        svg.appendChild(pathEl);
        pending = { path: pathEl, from, _ignoreNextUp: options.ignoreNextUp === true };
        canvas.style.cursor = 'crosshair';
        startPendingAutoPan();
        return true;
    }

    // shared delete control for connections (a small circular button)
    const connDel = document.createElement('div');
    connDel.className = 'wf-connection-delete';
    connDel.style.cssText = 'position:absolute; width:22px; height:22px; background:transparent; color:#e53935; display:none; align-items:center; justify-content:center; border-radius:50%; cursor:pointer; z-index:50; font-size:11px; line-height:22px; transition:transform 0.12s; border:2px solid transparent;';
    connDel.style.transform = 'translate(-50%, -50%)';
    connDel.innerText = '✕';
    connDel.title = ctx.currentLang==='zh'?'删除连线':'Delete connection';
    canvasInner.appendChild(connDel);
    let connDelTarget = null;
    connDel.onclick = () => {
        if (!connDelTarget) return;
        const idx = connections.indexOf(connDelTarget);
        if (idx >= 0) connections.splice(idx, 1);
        try { if (connDelTarget.path && connDelTarget.path.parentNode) connDelTarget.path.parentNode.removeChild(connDelTarget.path); } catch(e){}
        connDelTarget = null;
        connDel.style.display = 'none';
        updateConnections();
    };
    connDel.onmouseenter = () => { /* keep visible while hovering */ };
    connDel.onmouseleave = () => { connDel.style.display = 'none'; connDelTarget = null; };

    // helper: get center of port element relative to canvasInner local coordinate space.
    // With transform:scale() on canvasInner, getBoundingClientRect() returns screen-space
    // (scaled) values. Dividing the offset by canvasScale maps back to local (unscaled)
    // coordinates — the same coordinate space used by SVG paths and node left/top.
    // Since SVG and nodes share the same transform matrix, the resulting path coordinates
    // are inherently stable across zoom levels (Galaxy unified view transform).
    function getPortCenter(portEl, innerRect = canvasInner.getBoundingClientRect()) {
        const portRect = portEl.getBoundingClientRect();
        const x = (portRect.left + portRect.width/2 - innerRect.left) / canvasScale;
        const y = (portRect.top + portRect.height/2 - innerRect.top) / canvasScale;
        return { x, y };
    }

    function findPortElement(nodeId, portIndex, portKey) {
        const base = `.wf-node[data-id="${nodeId}"] .wf-port`;
        if (portKey) {
            const el = document.querySelector(`${base}[data-key="${portKey}"]`);
            if (el) return el;
        }
        if (typeof portIndex !== 'undefined' && portIndex !== null) {
            const el = document.querySelector(`${base}[data-port="${portIndex}"]`);
            if (el) return el;
        }
        return document.querySelector(base);
    }

    // tolerant matching: check if a stored portKey corresponds to a param id
    function portKeyMatchesParam(portKey, pid) {
        if (!portKey || !pid) return false;
        try {
            if (portKey.indexOf(`::${pid}::`) !== -1) return true;
            const parts = String(portKey).split('::');
            const base = parts[1] || '';
            if (!base) return false;
            if (base === pid) return true;
            if (base.indexOf(pid) !== -1) return true;
            if (pid.indexOf(base) !== -1) return true;
            return false;
        } catch (e) { return false; }
    }

    // helper: list files in a directory via host native fs
    async function listDir(dirPath, recursive) {
        if (!dirPath) return [];
        try {
            const files = await require('electron').ipcRenderer.invoke('host-fs-readdir', {
                path: dirPath,
                recursive: !!recursive
            });
            if (Array.isArray(files)) return files;
        } catch (e) {
            console.warn('listDir host fs failed', e);
        }

        try {
            let url = (ctx.API_BASE || '') + '/list-dir?path=' + encodeURIComponent(dirPath);
            if (recursive) url += '&recursive=1';
            const res = await fetch(url);
            const j = await res.json();
            if (j && j.status === 'success') return j.files || [];
            if (j && j.message) log('[WARN] listDir: ' + j.message);
            return [];
        } catch (e) {
            console.warn('listDir error', e);
            return [];
        }
    }

    // Read files connected to an explicit workflow text input. Sequence files
    // are normally UTF-8/ASCII; gzip-compressed text is transparently decoded.
    async function readWorkflowTextFiles(filePaths) {
        const { ipcRenderer } = require('electron');
        const chunks = [];
        for (const filePath of Array.from(new Set((filePaths || []).filter(Boolean)))) {
            const text = await ipcRenderer.invoke('host-fs-read-text-maybe-gz', filePath);
            chunks.push(String(text || '').replace(/^\uFEFF/, ''));
        }
        return chunks.reduce((combined, chunk) => {
            if (!combined) return chunk;
            return combined.endsWith('\n') || chunk.startsWith('\n')
                ? combined + chunk
                : combined + '\n' + chunk;
        }, '');
    }

    // determine if a filename (full path or name) matches a file-type parameter
    function fileMatchesParam(param, filename) {
        try {
            if (!filename) return false;
            const base = (filename || '').toString();
            const lname = base.toLowerCase();
            // Always exclude system-generated primigenius log files from auto-matching
            if (isSystemLogFile(base)) return false;
            // if param specifies allowed extensions or formats, respect them
            const allowed = (param && (param.extensions || param.accept || param.file_types || param.format)) || null;
            if (!allowed) return true;
            if (Array.isArray(allowed)) {
                const norm = allowed.map(s=>s.toString().replace(/^\./,'').toLowerCase());
                for (const ext of norm) {
                    if (lname.endsWith('.' + ext)) return true;
                }
                return false;
            }
            if (typeof allowed === 'string') {
                const parts = allowed.split(',').map(s=>s.trim().replace(/^\./,'').toLowerCase());
                for (const ext of parts) {
                    if (lname.endsWith('.' + ext)) return true;
                }
                return false;
            }
            return true;
        } catch (e) { return false; }
    }

    // Match a real output file to a config-defined output entry by type/extension/file_pattern
    function matchFileToOutputEntry(fileName, outputEntry) {
        if (!fileName || !outputEntry) return false;
        const lname = fileName.toLowerCase();
        const outType = (outputEntry.type || '').toLowerCase();
        const ext = (lname.split('.').pop() || '');

        // If output has a file_pattern regex, use it for precise matching (highest priority)
        if (outputEntry.file_pattern) {
            try {
                return new RegExp(outputEntry.file_pattern, 'i').test(lname);
            } catch(e) { /* fallback to type matching below */ }
        }

        // Special cases: sorted.bam vs .bam — use output id to disambiguate
        // Must be checked BEFORE generic extension match to avoid false positives
        if (outType === 'bam') {
            const outId = (outputEntry.id || '').toLowerCase();
            if (outId.includes('sorted') && lname.includes('.sorted.bam')) return true;
            if (outId.includes('sorted') && !lname.includes('.sorted.bam')) return false;
            if (outId.includes('raw') && lname.includes('.sorted.bam')) return false;
            if (outId.includes('raw') && !lname.includes('.sorted.') && ext === 'bam') return true;
            if (!outId.includes('sorted') && !outId.includes('raw') && ext === 'bam') return true;
            return false;
        }

        // Direct extension match (for non-bam types)
        if (outType && ext === outType) return true;

        return false;
    }

    // Auto-select files for a node parameter from upstream output directories.
    // Directly assigns matching files without countdown modal.
    async function autoSelectForParam(nodeEl, pid, param, options = {}) {
        const waitForUpstream = !!options.waitForUpstream;
        const maxWaitSec = Number(options.maxWaitSec) || 30;
        try {
            const nid = nodeEl.getAttribute('data-id');
            // collect upstream nodes that connect into this param
            const upstream = [];
            connections.forEach(c => {
                if (c.to && c.to.nodeId === nid && portKeyMatchesParam(c.to.portKey, pid)) {
                    const fromNode = document.querySelector(`.wf-node[data-id="${c.from.nodeId}"]`);
                    if (fromNode && fromNode._outDir) upstream.push({ dir: fromNode._outDir, node: fromNode });
                }
            });

            // fallback: any parent connected even if portKey doesn't match
            if (upstream.length === 0) {
                connections.forEach(c => { if (c.to && c.to.nodeId === nid) { const fn = document.querySelector(`.wf-node[data-id="${c.from.nodeId}"]`); if (fn && fn._outDir) upstream.push({ dir: fn._outDir, node: fn }); } });
            }

            if (upstream.length === 0 && waitForUpstream) {
                const start = Date.now();
                while ((Date.now() - start) / 1000 < maxWaitSec) {
                    upstream.length = 0;
                    connections.forEach(c => { if (c.to && c.to.nodeId === nid) { const fn = document.querySelector(`.wf-node[data-id="${c.from.nodeId}"]`); if (fn && fn._outDir) upstream.push({ dir: fn._outDir, node: fn }); } });
                    if (upstream.length > 0) break;
                    const anyRunning = connections.some(c => { if (c.to && c.to.nodeId === nid) { const fn = document.querySelector(`.wf-node[data-id="${c.from.nodeId}"]`); return fn && fn._runState === 'running'; } return false; });
                    if (!anyRunning) break;
                    await new Promise(r => setTimeout(r, 1000));
                }
            }

            if (upstream.length === 0) return;

            // scan upstream dirs for matching files
            let matched = [];
            for (const u of upstream) {
                const files = await listDir(u.dir, true);
                for (const f of files) {
                    if (fileMatchesParam(param, f)) matched.push(f);
                }
            }

            if ((!matched || matched.length === 0) && waitForUpstream) {
                const start = Date.now();
                while ((Date.now() - start) / 1000 < maxWaitSec) {
                    matched = [];
                    for (const u of upstream) {
                        const files = await listDir(u.dir, true);
                        for (const f of files) if (fileMatchesParam(param, f)) matched.push(f);
                    }
                    if (matched.length > 0) break;
                    const anyRunning = upstream.some(u => u.node && u.node._runState === 'running');
                    if (!anyRunning) break;
                    await new Promise(r => setTimeout(r, 1000));
                }
            }

            if (!matched || matched.length === 0) return;

            if (isWorkflowTextInput(param)) {
                const { ipcRenderer } = require('electron');
                const sourceFile = matched[0];
                const maxTextBytes = 32 * 1024 * 1024;
                const stat = await ipcRenderer.invoke('host-fs-stat', sourceFile);
                if (stat.size > maxTextBytes) {
                    log((ctx.currentLang === 'zh'
                        ? '[ERROR] 上游文本文件超过 32 MB，不能自动载入粘贴输入: '
                        : '[ERROR] Upstream text file exceeds 32 MB and cannot be loaded into pasted input: ') + sourceFile);
                    return;
                }
                const textValue = await ipcRenderer.invoke('host-fs-read-text', sourceFile);
                if (textValue.includes('\u0000')) {
                    log((ctx.currentLang === 'zh'
                        ? '[ERROR] 上游输出不是可读取的文本文件: '
                        : '[ERROR] Upstream output is not a readable text file: ') + sourceFile);
                    return;
                }
                nodeEl._params[pid] = textValue;
                const textInput = Array.from(nodeEl.querySelectorAll('textarea.wf-param-input'))
                    .find(input => input.dataset.paramId === pid);
                if (textInput) textInput.value = textValue;
                log((ctx.currentLang === 'zh'
                    ? '[SYSTEM] 已将上游文本载入粘贴输入: '
                    : '[SYSTEM] Loaded upstream text into pasted input: ') + pid + ' <- ' + path.basename(sourceFile));
                return;
            }

            // Directly assign files (no countdown modal)
            if (isFileGroupingEnabled(param)) nodeEl._fileLists[pid] = autoGroupFiles(matched, param);
            else if (param && param.is_paired) nodeEl._fileLists[pid] = autoPairFiles(matched);
            else if (param && param.group_replicates) nodeEl._fileLists[pid] = autoGroupReplicates(matched);
            else if (param && param.allow_multiple === false) nodeEl._fileLists[pid] = [matched[0]];
            else nodeEl._fileLists[pid] = matched;

            const widget = nodeEl.querySelector(`.file-list-container[data-param-id="${pid}"]`);
            if (widget) updateNodeChips(nodeEl, param, widget);
            log((ctx.currentLang==='zh' ? '[SYSTEM] 已为参数自动选择文件: ' : '[SYSTEM] Auto-selected files for param: ') + pid + ' -> ' + (nodeEl._fileLists[pid]||[]).length + ' files');

        } catch (e) { console.warn('autoSelectForParam error', e); }
    }

    function updateConnections(nodeId) {
        if (connDelTarget && !connections.includes(connDelTarget)) {
            connDelTarget = null;
            connDel.style.display = 'none';
        }
        const innerRect = canvasInner.getBoundingClientRect();
        const portCenters = new Map();
        const centerOf = port => {
            if (!portCenters.has(port)) portCenters.set(port, getPortCenter(port, innerRect));
            return portCenters.get(port);
        };
        // Measure all affected endpoints before writing SVG paths (one layout pass).
        const endpoints = connections
            .filter(c => !nodeId || c.from.nodeId === nodeId || c.to.nodeId === nodeId)
            .map(c => {
                const fromPort = findPortElement(c.from.nodeId, c.from.port, c.from.portKey);
                const toPort = findPortElement(c.to.nodeId, c.to.port, c.to.portKey);
                return { c, p1: fromPort && centerOf(fromPort), p2: toPort && centerOf(toPort) };
            });
        endpoints.forEach(({ c, p1, p2 }) => {
            if (!p1 || !p2) {
                try { if (c.path && c.path.parentNode) c.path.parentNode.removeChild(c.path); } catch(e){}
                return;
            }
            // Galaxy-style smooth cubic bezier: compute control points
            const dx = Math.abs(p2.x - p1.x);
            const dy = Math.abs(p2.y - p1.y);
            const control = Math.min(Math.max(dx * 0.5, 60), 300);
            // If target is to the left of source, add extra curvature
            const isReverse = p2.x < p1.x;
            let cp1x, cp1y, cp2x, cp2y;
            if (isReverse) {
                const extra = Math.max(80, dy * 0.3);
                cp1x = p1.x + extra;
                cp1y = p1.y;
                cp2x = p2.x - extra;
                cp2y = p2.y;
            } else {
                cp1x = p1.x + control;
                cp1y = p1.y;
                cp2x = p2.x - control;
                cp2y = p2.y;
            }
            const pathd = `M ${p1.x} ${p1.y} C ${cp1x} ${cp1y} ${cp2x} ${cp2y} ${p2.x} ${p2.y}`;
            c.path.setAttribute('d', pathd);

            if (connDelTarget === c) {
                const mx = (p1.x + p2.x)/2; const my = (p1.y + p2.y)/2;
                connDel.style.left = mx + 'px';
                connDel.style.top = my + 'px';
            }
        });
    }

    // Multiline/pasted text is a first-class workflow input. Keep this
    // configuration-free so existing plugins using textarea/text_paste gain
    // the same Inputs-section and connection behavior automatically.
    const isWorkflowTextInput = p =>
        !!p && p.io !== 'out' && (p.type === 'textarea' || p.type === 'text_paste');

    function createNode(plugin, x, y) {
        const nodeEl = document.createElement('div');
        nodeEl.className = 'wf-node';
        nodeEl.style.left = x + 'px';
        nodeEl.style.top = y + 'px';
        const nodeId = 'n-' + Date.now() + '-' + Math.floor(Math.random()*1000);
        nodeEl.setAttribute('data-id', nodeId);
        // keep reference to the plugin id so we can update language later
        nodeEl.dataset.pluginId = plugin.id;

        const isR = plugin.type && String(plugin.type).toLowerCase().startsWith('r');
        const nodeIcon = plugin.icon ? `<i class="fas ${plugin.icon}" style="color:${plugin.icon_color || (isR ? '#e91e63' : '#546e7a')}"></i>` : (isR ? `<i class="fas fa-chart-pie" style="color:#e91e63"></i>` : `<i class="fas fa-microchip" style="color:#546e7a"></i>`);
        const headerHtml = `
            <div class="wf-node-header">
                <div class="node-controls-row" style="display:flex; justify-content:center; padding:4px 8px;"></div>
                <div class="wf-node-title-row" style="display:flex; align-items:center; gap:6px;">
                    <span class="wf-node-icon">${nodeIcon}</span>
                    <div class="wf-node-title" style="flex:1; word-break:break-word;">${getPluginText(plugin.name)}</div>
                </div>
            </div>`;

        const bodyHtml = `<div class="wf-node-body"><div class="wf-node-desc">${getPluginText(plugin.description || '')}</div></div>`;

        nodeEl.innerHTML = headerHtml + bodyHtml;

        canvasInner.appendChild(nodeEl);

        // determine ports from plugin metadata
        const rawInputs = (plugin.parameters || []).filter(p =>
            (p.type === 'file' && (p.io === 'in' || !p.io)) || isWorkflowTextInput(p)
        );
        const rawOutputs = (plugin.outputs && plugin.outputs.length) ? plugin.outputs : (plugin.parameters || []).filter(p => p.type === 'file' && p.io === 'out');

        // helper: unique by key (id/name/label/stringified)
        const keyOf = (it) => {
            if (!it) return '';
            if (typeof it === 'string') return it;
            return it.id || it.name || it.label || JSON.stringify(it);
        };

        const uniqueByKey = (arr) => {
            const seen = new Set();
            const out = [];
            arr.forEach(it => {
                const k = keyOf(it);
                if (!seen.has(k)) { seen.add(k); out.push(it); }
            });
            return out;
        };

        // Expand entries according to provided count info when present.
        const expandCounts = (arr) => {
            const out = [];
            arr.forEach(it => {
                let cnt = 1;
                if (it && typeof it === 'object') {
                    if (Number(it.count) > 1) cnt = Number(it.count);
                    else if (it.group_replicates === true) cnt = 1;
                    else if (it.allow_multiple === false) cnt = 1;
                    else cnt = 1;
                }
                for (let i=0;i<cnt;i++) out.push(it);
            });
            return out;
        };

        const inputs = expandCounts(uniqueByKey(rawInputs));
        const outputs = expandCounts(uniqueByKey(rawOutputs));

        // Input ports are created inline in the input section below
        // Output ports are created inline in the output section below

        // node-local storage for file lists and raw pool
        nodeEl._fileLists = {};
        nodeEl._rawFilePool = {};
        nodeEl._params = {}; // store non-file param values per-node
        nodeEl._outDir = '';

        // update chips for a node param (similar to updateChips)
        const sampleNameFrom = (fp) => {
            let name = path.basename(fp || '');
            name = name.replace(/\.fq\.gz$|\.fastq\.gz$|\.fq$|\.fastq$|\.bam$|\.sam$|\.fasta$|\.fa$|\.txt$|\.csv$|\.pdb$|\.pdbqt$|\.gz$/i, '');
            name = name.replace(/(_1|_R1|\.1)$/i, '');
            name = name.replace(/([_\.-](rep|r)?\d+)$/i, '');
            name = name.replace(/\d+$/,'');
            return name;
        };

        const updateNodeChips = (node, param, div) => {
            const pid = paramKey(param);
            const list = node._fileLists[pid];
            div.innerHTML = '';
            const allowMulti = (param.allow_multiple !== false);
            if (!list || list.length === 0) {
                div.innerText = t('drag_file_hint');
                div.classList.remove('has-files');
                return;
            }
            div.classList.add('has-files');

            list.forEach((item, index) => {
                const chip = document.createElement('div');
                const bindChipReorder = () => {
                    if (!allowMulti || list.length <= 1) return;
                    chip.draggable = true;
                    chip.classList.add('file-chip-draggable');
                    chip.title = (chip.title ? chip.title + '\n' : '') + (ctx.currentLang === 'zh' ? '拖动可调整文件顺序' : 'Drag to reorder files');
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
                        const current = node._fileLists[pid] || [];
                        if (!Number.isInteger(from) || from < 0 || from >= current.length || from === to) return;
                        const moved = current.splice(from, 1)[0];
                        current.splice(to, 0, moved);
                        node._fileLists[pid] = current;
                        updateNodeChips(node, param, div);
                    });
                };
                if (Array.isArray(item)) {
                    const isFileGroup = isFileGroupingEnabled(param);
                    chip.className = isFileGroup ? 'file-chip paired grouped-files' : 'file-chip paired';
                    const display = item.map(f=>path.basename(f)).join(', ');
                    if (isFileGroup) {
                        chip.innerHTML = `<div class="file-group-badge"><i class="fas fa-link"></i><span>G</span></div><div style="flex:1; overflow:hidden; padding:6px 10px; font-size:11px;"><div style="font-weight:bold; color:#5e35b1;">${fileGroupDisplayName(item)} <span style="font-size:10px; color:#999;">(${item.length} files)</span> <span style="font-size:10px; color:#7e57c2;">${fileGroupTypeLabel(item)}</span></div><div style="font-size:11px; color:#555; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;" title="${display}">${display}</div></div><i class="fas fa-eye chip-eye" title="${ctx.currentLang==='zh'?'预览':'Preview'}"></i><div class="del-btn">×</div>`;
                    } else {
                        chip.innerHTML = `<div style="flex:1; overflow:hidden; padding:6px 10px; font-size:11px;"><div style="font-weight:bold;">${sampleNameFrom(item[0])} <span style="font-size:10px; color:#999;">(${item.length})</span></div><div style="font-size:11px; color:#555; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;" title="${display}">${display}</div></div><i class="fas fa-eye chip-eye" title="${ctx.currentLang==='zh'?'预览':'Preview'}"></i><div class="del-btn">×</div>`;
                    }
                    chip.querySelector('.chip-eye').onclick = (e) => {
                        e.stopPropagation();
                        const groupName = isFileGroup ? fileGroupDisplayName(item) : sampleNameFrom(item[0]);
                        showFileGroupPreview(item, groupName);
                    };
                    chip.querySelector('.del-btn').onclick = (e) => { e.stopPropagation(); removeFileGroupAt(node._fileLists[pid], index, node._rawFilePool[pid]); updateNodeChips(node,param,div); };
                } else {
                    chip.className = 'file-chip';
                    const displayName = path.basename(item);
                    // Only show SE badge when the plugin parameter has is_paired annotation
                    if (param.is_paired) {
                        chip.innerHTML = `<span class="tag-badge se">SE</span><span class="filename">${displayName}</span><i class="fas fa-eye chip-eye" title="${ctx.currentLang==='zh'?'预览':'Preview'}"></i><span class="del-btn">×</span>`;
                    } else {
                        chip.innerHTML = `<span class="filename">${displayName}</span><i class="fas fa-eye chip-eye" title="${ctx.currentLang==='zh'?'预览':'Preview'}"></i><span class="del-btn">×</span>`;
                    }
                    chip.querySelector('.chip-eye').onclick = (e) => { e.stopPropagation(); showFilePreview(item, displayName); };
                    chip.querySelector('.del-btn').onclick = (e) => { e.stopPropagation(); node._fileLists[pid].splice(index,1); node._rawFilePool[pid].delete(item); updateNodeChips(node,param,div); };
                }
                bindChipReorder();
                div.appendChild(chip);
            });
            // Node height may have changed; refresh connection lines
            // Force a layout reflow first, then update with multiple deferred calls
            // to catch any remaining layout shifts from chip rendering
            void node.offsetHeight;
            updateConnections();
            setTimeout(() => { updateConnections(); }, 50);
            setTimeout(() => { updateConnections(); }, 150);
        };

        const paramKey = (p) => { return (typeof p === 'string') ? p : (p.id || p.name || JSON.stringify(p)); };

        // append input file widgets into node body
        const bodyEl = nodeEl.querySelector('.wf-node-body');
        if (bodyEl) {
            // === Collapsible parameters section ===
            const paramsToggle = document.createElement('div');
            paramsToggle.className = 'wf-params-toggle collapsed';
            paramsToggle.innerHTML = `<span class="toggle-arrow">▾</span> ${ctx.currentLang==='zh'?'参数配置':'Parameters'}`;
            const paramsContent = document.createElement('div');
            paramsContent.className = 'wf-params-content collapsed';

            // === Input files section ===
            const inputSection = document.createElement('div');
            inputSection.className = 'wf-input-section';
            let inputHeader = null;
            if (inputs.length > 0) {
                inputHeader = document.createElement('div');
                inputHeader.className = 'wf-input-section-header';
                inputHeader.innerHTML = `<i class="fas fa-sign-in-alt"></i> ${ctx.currentLang==='zh'?'输入':'Inputs'} (${inputs.length})`;
                inputSection.appendChild(inputHeader);
            }

            // Keep the historical file-port indexes unchanged for existing
            // plugins/workflows. Explicit text inputs receive new indexes
            // after all file ports, even when their rows appear in-between.
            const fileInputCount = inputs.filter(param => !isWorkflowTextInput(param)).length;
            let fileInputPortIndex = 0;
            let textInputPortIndex = fileInputCount;
            inputs.forEach((param) => {
                const pid = paramKey(param);
                const isTextInput = isWorkflowTextInput(param);
                if (!isTextInput) {
                    nodeEl._fileLists[pid] = [];
                    nodeEl._rawFilePool[pid] = new Set();
                }

                const inputRow = document.createElement('div');
                inputRow.className = 'wf-input-row';
                inputRow.dataset.dynInputId = pid;

                const inPort = document.createElement('div');
                inPort.className = 'wf-port in';
                const portIndex = isTextInput ? textInputPortIndex++ : fileInputPortIndex++;
                inPort.setAttribute('data-port', portIndex);
                inPort.setAttribute('data-node', nodeId);
                const srcKey = keyOf(param);
                inPort.setAttribute('data-key', `${nodeId}::${srcKey}::in::${portIndex}`);
                inPort.title = (param && param.label) ? getPluginText(param.label) : 'Input';
                inPort.dataset.nodeId = nodeId;

                const inputContent = document.createElement('div');
                inputContent.className = 'wf-input-content';

                const paramLabel = document.createElement('div');
                paramLabel.className = 'wf-param-label';
                paramLabel.dataset.paramId = pid;
                paramLabel.innerText = (param && param.label) ? getPluginText(param.label) : 'Input';
                paramLabel.title = getPluginText((param && param.description) || '');

                inputContent.appendChild(paramLabel);
                if (isTextInput) {
                    const textInput = document.createElement('textarea');
                    textInput.className = 'wf-param-input wf-input-textarea';
                    textInput.dataset.paramId = pid;
                    textInput.value = param.default !== undefined ? param.default : '';
                    textInput.rows = param.rows || 4;
                    if (param.placeholder) textInput.placeholder = getPluginText(param.placeholder);
                    nodeEl._params[pid] = textInput.value;
                    textInput.oninput = event => {
                        nodeEl._params[pid] = event.target.value;
                        wfRefreshVisibility();
                    };
                    ['pointerdown', 'mousedown', 'click', 'keydown', 'keyup'].forEach(eventName => {
                        textInput.addEventListener(eventName, event => event.stopPropagation());
                    });
                    inputContent.appendChild(textInput);
                } else {
                    const widget = document.createElement('div');
                    widget.className = 'file-list-container wf-input-file';
                    widget.dataset.paramId = pid;
                    widget.innerText = t('drag_file_hint');
                    widget.style.cursor = 'pointer';

                    const pickAllowed = param.extensions || param.accept || param.file_types || param.format;
                    const allowedExts = (Array.isArray(pickAllowed)
                        ? pickAllowed
                        : String(pickAllowed || '').split(','))
                        .map(s => String(s).trim().replace(/^\./, ''))
                        .filter(Boolean);

                    const applyNodeFiles = files => {
                        const filePaths = files.filter(Boolean);
                        if (filePaths.length === 0) return;
                        if (param.allow_multiple === false) {
                            nodeEl._rawFilePool[pid].clear(); nodeEl._rawFilePool[pid].add(filePaths[0]); nodeEl._fileLists[pid] = [filePaths[0]];
                        } else {
                            filePaths.forEach(f => nodeEl._rawFilePool[pid].add(f));
                            const allFiles = Array.from(nodeEl._rawFilePool[pid]);
                            if (isFileGroupingEnabled(param)) nodeEl._fileLists[pid] = autoGroupFiles(allFiles, param);
                            else if (param.is_paired) nodeEl._fileLists[pid] = autoPairFiles(allFiles);
                            else if (param.group_replicates) nodeEl._fileLists[pid] = autoGroupReplicates(allFiles);
                            else nodeEl._fileLists[pid] = allFiles;
                        }
                        updateNodeChips(nodeEl, param, widget);
                    };

                    widget.ondragover = event => event.preventDefault();
                    widget.ondrop = event => {
                        event.preventDefault();
                        applyNodeFiles(Array.from(event.dataTransfer.files).map(file => file.path));
                    };
                    widget.onclick = async event => {
                        if (event.target && event.target.closest && event.target.closest('.del-btn')) return;
                        const picked = await window.__pgPickFiles({
                            multiple: param.allow_multiple !== false,
                            title: getPluginText(param.label) || (ctx.currentLang === 'zh' ? '选择文件' : 'Select Files'),
                            filters: allowedExts.length ? [{ name: 'Input Files', extensions: allowedExts }] : undefined
                        });
                        applyNodeFiles(picked.map(file => file.path).filter(Boolean));
                    };

                    inputContent.appendChild(widget);
                }
                inputRow.appendChild(inPort);
                inputRow.appendChild(inputContent);
                inputSection.appendChild(inputRow);
            });

            // === Non-file params in grid (skip group_header, button types) ===
            const nonFileParams = (plugin.parameters || []).filter(p =>
                p.type !== 'file' && p.type !== 'group_header' && p.type !== 'button' && !isWorkflowTextInput(p)
            );
            const paramsGrid = document.createElement('div');
            paramsGrid.className = 'wf-params-grid';

            // Dynamic visibility refresh for workflow node params
            const wfRefreshVisibility = () => {
                const paramMap = {};
                (plugin.parameters || []).forEach(pm => { if (pm.id) paramMap[pm.id] = pm; });
                let changed = false;
                let visibleInputCount = 0;
                inputSection.querySelectorAll('[data-dyn-input-id]').forEach(row => {
                    const pid = row.dataset.dynInputId;
                    const pm = paramMap[pid];
                    const visible = !pm || !pm.showWhen || evaluateLogic(pm.showWhen, nodeEl._params);
                    const newDisplay = visible ? '' : 'none';
                    if (row.style.display !== newDisplay) { row.style.display = newDisplay; changed = true; }
                    if (visible) visibleInputCount++;
                });
                if (inputHeader) {
                    inputHeader.innerHTML = `<i class="fas fa-sign-in-alt"></i> ${ctx.currentLang==='zh'?'输入':'Inputs'} (${visibleInputCount})`;
                }
                paramsGrid.querySelectorAll('[data-dyn-param-id]').forEach(el => {
                    const pid = el.dataset.dynParamId;
                    const pm = paramMap[pid];
                    if (!pm || !pm.showWhen) return;
                    const visible = evaluateLogic(pm.showWhen, nodeEl._params);
                    const newDisplay = visible ? '' : 'none';
                    if (el.style.display !== newDisplay) { el.style.display = newDisplay; changed = true; }
                });
                if (changed) {
                    updateConnections();
                    setTimeout(() => { updateConnections(); }, 50);
                    setTimeout(() => { updateConnections(); }, 200);
                }
            };

            nonFileParams.forEach(param => {
                const pid = paramKey(param);
                const cell = document.createElement('div');
                // file-type widgets, textareas and selects with many options get full width
                const isWide = (param.type === 'textarea') || param.type === 'tag_select' || (param.type === 'select' && param.options && param.options.length > 4);
                cell.className = 'wf-param-cell' + (isWide ? ' full-width' : '');
                if (param.type === 'tag_select') cell.classList.add('tag-select-cell');
                // Tag cell for dynamic visibility
                if (param.id) cell.dataset.dynParamId = param.id;

                const lbl = document.createElement('div'); lbl.className = 'wf-param-label'; lbl.dataset.paramId = pid;
                lbl.innerText = getPluginText(param.label || pid);
                lbl.title = getPluginText(param.description || '');

                let inputEl = null;
                const defaultVal = (param.type === 'checkbox')
                    ? (param.default !== undefined ? !!param.default : (param.checked !== undefined ? !!param.checked : false))
                    : ((param.default !== undefined) ? param.default : '');
                nodeEl._params[pid] = (param.type === 'checkbox')
                    ? (defaultVal ? (param.value || true) : false)
                    : (param.type === 'tag_select'
                        ? (Array.isArray(defaultVal) ? defaultVal.slice() : (defaultVal ? String(defaultVal).split(',').map(v => v.trim()).filter(Boolean) : []))
                        : defaultVal);

                if (param.type === 'checkbox') {
                    inputEl = document.createElement('input'); inputEl.type = 'checkbox'; inputEl.checked = !!defaultVal;
                    inputEl.onchange = (e)=>{ nodeEl._params[pid] = e.target.checked ? (param.value || true) : false; wfRefreshVisibility(); };
                } else if (param.type === 'number') {
                    inputEl = document.createElement('input'); inputEl.type = 'number'; inputEl.value = defaultVal;
                    if (param.min !== undefined) inputEl.min = param.min;
                    if (param.max !== undefined) inputEl.max = param.max;
                    if (param.step !== undefined) inputEl.step = param.step;
                    inputEl.oninput = (e)=>{ nodeEl._params[pid] = e.target.value; wfRefreshVisibility(); };
                } else if (param.type === 'color') {
                    inputEl = document.createElement('input'); inputEl.type = 'color'; inputEl.value = defaultVal || '#000000';
                    inputEl.oninput = (e)=>{ nodeEl._params[pid] = e.target.value; wfRefreshVisibility(); };
                } else if (param.type === 'searchable_select') {
                    inputEl = createSearchableSelectWidget(param, defaultVal, value => {
                        nodeEl._params[pid] = value;
                        wfRefreshVisibility();
                    });
                } else if (param.type === 'tag_select') {
                    inputEl = document.createElement('div');
                    renderSharedTagSelectWidget(inputEl, param, nodeEl._params[pid], values => {
                        nodeEl._params[pid] = values;
                        wfRefreshVisibility();
                    }, nodeEl._params);
                } else if (param.type === 'select' || Array.isArray(param.options)) {
                    inputEl = document.createElement('select');
                    const opts = param.options || [];
                    opts.forEach(opt => {
                        const o = document.createElement('option');
                        const v = (typeof opt === 'object') ? (opt.value || opt.id || JSON.stringify(opt)) : opt;
                        const lab = (typeof opt === 'object') ? (getPluginText(opt.label) || v) : String(opt);
                        o.value = v; o.innerText = lab; if (v == defaultVal) o.selected = true; inputEl.appendChild(o);
                    });
                    inputEl.onchange = (e)=>{ nodeEl._params[pid] = e.target.value; wfRefreshVisibility(); };
                } else if (param.type === 'textarea') {
                    inputEl = document.createElement('textarea'); inputEl.value = defaultVal; inputEl.rows = 2;
                    inputEl.oninput = (e)=>{ nodeEl._params[pid] = e.target.value; wfRefreshVisibility(); };
                } else {
                    inputEl = document.createElement('input'); inputEl.type = 'text'; inputEl.value = defaultVal;
                    inputEl.oninput = (e)=>{ nodeEl._params[pid] = e.target.value; wfRefreshVisibility(); };
                }

                if (inputEl) {
                    inputEl.className = 'wf-param-input' + (param.type === 'tag_select' ? ' wf-tag-select' : '');
                    // Prevent node drag and event bubbling when interacting with inputs
                    inputEl.addEventListener('pointerdown', (e) => e.stopPropagation());
                    inputEl.addEventListener('mousedown', (e) => e.stopPropagation());
                    inputEl.addEventListener('click', (e) => e.stopPropagation());
                    inputEl.addEventListener('keydown', (e) => e.stopPropagation());
                    inputEl.addEventListener('keyup', (e) => e.stopPropagation());
                    // For text inputs, support drag/drop of files (e.g., index prefix paths)
                    if (inputEl.type === 'text') {
                        inputEl.ondragover = e => e.preventDefault();
                        inputEl.ondrop = e => {
                            e.preventDefault(); e.stopPropagation();
                            const f = e.dataTransfer.files[0];
                            if (f) {
                                let val = f.path;
                                // If dropped an index file (.ht2/.ht2l), extract prefix
                                if (/\.\d+\.ht2[l]?$/i.test(val)) val = val.replace(/\.\d+\.ht2[l]?$/i, '');
                                inputEl.value = val;
                                nodeEl._params[pid] = val;
                            }
                        };
                    }
                    cell.appendChild(lbl);
                    cell.appendChild(inputEl);
                    paramsGrid.appendChild(cell);
                }
            });

            // Apply initial dynamic visibility
            wfRefreshVisibility();

            paramsContent.appendChild(paramsGrid);
            paramsToggle.onclick = () => {
                const isCollapsed = paramsContent.classList.contains('collapsed');
                paramsContent.classList.toggle('collapsed');
                paramsToggle.classList.toggle('collapsed');
                setTimeout(() => { updateConnections(); }, 50);
            };

            // === Output files section (mirror of input section style) ===
            const outputSection = document.createElement('div');
            outputSection.className = 'wf-output-section';
            const outputHeader = document.createElement('div');
            outputHeader.className = 'wf-output-header';
            outputHeader.innerHTML = `<i class="fas fa-sign-out-alt"></i> ${ctx.currentLang==='zh'?'输出':'Outputs'}`;
            const outputList = document.createElement('div');
            outputList.className = 'wf-output-list';

            // Pre-populate expected outputs from config (if defined), otherwise show placeholder
            const expectedOutputs = (plugin.outputs && plugin.outputs.length > 0) ? plugin.outputs :
                (plugin.result_file ? [{ id: 'result', label: plugin.result_file, type: path.extname(plugin.result_file).replace('.','') }] : []);
            
            nodeEl._outputFiles = []; // will be populated after running
            nodeEl._expectedOutputs = expectedOutputs;

            const buildOutputRow = (out, idx, outKey) => {
                const row = document.createElement('div');
                row.className = 'wf-output-row';
                row.dataset.entryIdx = idx;

                const outContent = document.createElement('div');
                outContent.className = 'wf-output-content';

                const labelRow = document.createElement('div');
                labelRow.className = 'wf-output-label-row';
                const outLabel = (out.label ? getPluginText(out.label) : (out.id || 'output'));

                const nameSpan = document.createElement('span');
                nameSpan.className = 'wf-output-name';
                nameSpan.innerText = outLabel;
                nameSpan.title = out.description ? getPluginText(out.description) : outLabel;

                labelRow.appendChild(nameSpan);
                outContent.appendChild(labelRow);

                // File box (like input file-list-container)
                const fileBox = document.createElement('div');
                fileBox.className = 'wf-output-filebox';
                fileBox.dataset.entryIdx = idx;
                fileBox.innerHTML = `<span class="wf-output-placeholder">${ctx.currentLang==='zh'?'运行后显示文件':'Files appear after run'}</span>`;
                outContent.appendChild(fileBox);

                // Output port on right edge
                const outPort = document.createElement('div');
                outPort.className = 'wf-port out';
                outPort.setAttribute('data-port', idx);
                outPort.setAttribute('data-node', nodeId);
                outPort.setAttribute('data-key', `${nodeId}::${outKey}::out::${idx}`);
                outPort.title = outLabel;
                outPort.dataset.nodeId = nodeId;

                row.appendChild(outContent);
                row.appendChild(outPort);
                return row;
            };

            if (expectedOutputs.length > 0) {
                expectedOutputs.forEach((out, idx) => {
                    const outKey = out.id || (out.label ? getPluginText(out.label) : 'output');
                    outputList.appendChild(buildOutputRow(out, idx, outKey));
                });
            } else {
                const defaultOut = { id: 'output', label: ctx.currentLang==='zh'?'结果文件 (auto)':'Output files (auto)', type: 'auto' };
                outputList.appendChild(buildOutputRow(defaultOut, 0, 'output'));
            }

            outputSection.appendChild(outputHeader);
            outputSection.appendChild(outputList);

            // Assemble the body
            bodyEl.appendChild(paramsToggle);
            bodyEl.appendChild(paramsContent);
            bodyEl.appendChild(inputSection);
            bodyEl.appendChild(outputSection);

            // bind output port interactions
            setTimeout(() => {
                nodeEl.querySelectorAll('.wf-output-section .wf-port.out').forEach(p => {
                    p.addEventListener('pointerdown', (ev) => {
                        ev.stopPropagation();
                        ev.preventDefault();
                        const from = { nodeId: nodeId, port: p.getAttribute('data-port'), portKey: p.getAttribute('data-key') };
                        beginPendingConnection(from, { ignoreNextUp: true });
                    });
                });
            }, 20);

            setTimeout(() => { updateConnections(); }, 50);
        }

        const header = nodeEl.querySelector('.wf-node-header');
        // add start/stop controls into header (placed in controls row above the title)
        const ctrlWrap = document.createElement('div'); ctrlWrap.className = 'node-controls';
        const startBtn = document.createElement('button'); startBtn.className = 'btn-start'; startBtn.innerText = ctx.currentLang === 'zh' ? '启动' : 'Start';
        const stopBtn = document.createElement('button'); stopBtn.className = 'btn-stop'; stopBtn.innerText = ctx.currentLang === 'zh' ? '停止' : 'Stop'; stopBtn.disabled = true;
        // add load defaults button (small)
        const loadDefaultsBtn = document.createElement('button'); loadDefaultsBtn.className = 'btn-defaults'; loadDefaultsBtn.title = (ctx.currentLang==='zh')?'加载默认参数':'Load Defaults'; loadDefaultsBtn.innerText = ctx.currentLang==='zh'?'默认':'Def';
        ctrlWrap.appendChild(loadDefaultsBtn);
        ctrlWrap.appendChild(startBtn); ctrlWrap.appendChild(stopBtn);
        const ctrlRow = header.querySelector('.node-controls-row');
        if (ctrlRow) ctrlRow.appendChild(ctrlWrap);
        else header.insertBefore(ctrlWrap, header.firstChild);

        // load defaults into node params and update inputs
        loadDefaultsBtn.onclick = (e) => {
            e.stopPropagation();
            nodeEl._params = nodeEl._params || {};
            (plugin.parameters || []).forEach(p => {
                if (p.type === 'file') return;
                const pid = p.id || p.name || JSON.stringify(p);
                if (p.default !== undefined) {
                    nodeEl._params[pid] = p.type === 'tag_select'
                        ? (Array.isArray(p.default) ? p.default.slice() : (p.default ? String(p.default).split(',').map(v => v.trim()).filter(Boolean) : []))
                        : p.default;
                }
            });
            // update UI inputs
            nodeEl.querySelectorAll('.wf-param-input').forEach(inp => {
                const lbl = inp.previousSibling && inp.previousSibling.classList && inp.previousSibling.classList.contains('wf-param-label') ? inp.previousSibling : null;
                const pid = lbl ? lbl.dataset.paramId : (inp.dataset && inp.dataset.paramId);
                if (!pid) return;
                const val = nodeEl._params[pid];
                if (typeof inp._tsSetValues === 'function') inp._tsSetValues(val, false);
                else if (inp.type === 'checkbox') inp.checked = !!val;
                else inp.value = (val !== undefined && val !== null) ? val : '';
            });
            wfRefreshVisibility();
        };

        header.onpointerdown = (e) => {
            // don't start dragging when clicking control buttons or close
            if (e.target.closest('.node-controls') || e.target.closest('.close')) return;
            dragNode = nodeEl;
            startX = e.clientX;
            startY = e.clientY;
            initialLeft = parseFloat(nodeEl.style.left) || nodeEl.offsetLeft;
            initialTop = parseFloat(nodeEl.style.top) || nodeEl.offsetTop;
            // Bring this node to the top layer to prevent overlap and text selection
            _nodeZCounter++;
            nodeEl.style.zIndex = _nodeZCounter;
            // Disable text selection while dragging
            document.body.style.userSelect = 'none';
            document.body.style.webkitUserSelect = 'none';
            document.onpointermove = onNodeMove;
            document.onpointerup = stopNodeMove;
        };

        // runtime state
        nodeEl._runState = 'idle';

        startBtn.onclick = async (ev) => { ev.stopPropagation(); if (nodeEl._runState === 'running') return; await startNode(nodeEl, plugin, startBtn, stopBtn); };
        stopBtn.onclick = (ev) => { ev.stopPropagation(); stopNode(nodeEl, startBtn, stopBtn); };

        // unified remove function so we can bind it to multiple elements
        function removeThisNode() {
            const nid = nodeId;
            for (let i = connections.length - 1; i >= 0; i--) {
                const c = connections[i];
                if (c.from.nodeId === nid || c.to.nodeId === nid) {
                    try { if (c.path && c.path.parentNode) c.path.parentNode.removeChild(c.path); } catch(e){}
                    connections.splice(i,1);
                }
            }
            try { nodeEl.remove(); } catch(e) {}
            connDel.style.display = 'none'; connDelTarget = null;
            updateConnections();
        }

        // remove legacy inline close element (we'll replace with styled red circle)
        const oldClose = nodeEl.querySelector('.close');
        if (oldClose) oldClose.remove();

        // create red circular delete button at node top-right
        const nodeDelete = document.createElement('div');
        nodeDelete.className = 'node-delete';
        nodeDelete.title = (ctx.currentLang === 'zh') ? '删除' : 'Delete';
        nodeDelete.innerText = '×';
        nodeDelete.onclick = async (e) => {
            e.stopPropagation();
            const ok = await _showInlineConfirm((ctx.currentLang==='zh')?'确定删除此节点吗？':'Delete this node?', {
                title: ctx.currentLang === 'zh' ? '删除节点' : 'Delete Node',
                okText: ctx.currentLang === 'zh' ? '删除' : 'Delete',
                cancelText: ctx.currentLang === 'zh' ? '取消' : 'Cancel',
                danger: true
            });
            if (ok) removeThisNode();
        };
        nodeEl.appendChild(nodeDelete);

        // port interactions — output ports are bound in the output section builder above
        // Input port interactions: receive pending connection OR start a reverse drag
        nodeEl.querySelectorAll('.wf-port.in').forEach(p => {
            // Complete connection on either pointerdown (click mode) or pointerup (drag mode)
            const completeConnection = (ev) => {
                ev.stopPropagation();
                ev.preventDefault();
                if (pending) {
                    // Complete the connection: from output port -> to this input port
                    const to = { nodeId: nodeId, port: p.getAttribute('data-port'), portKey: p.getAttribute('data-key') };
                    const conn = { from: pending.from, to: to, path: pending.path };
                    connections.push(conn);

                    try {
                        conn.path.style.pointerEvents = 'stroke';
                        conn.path.style.cursor = 'pointer';
                        conn.path.innerHTML = ctx.currentLang === 'zh' ? '<title>右键可删除连线</title>' : '<title>Right-click to delete connection</title>';
                        conn.path.setAttribute('stroke-width', '2.5');
                        conn.path.setAttribute('stroke-linecap', 'round');
                        // Right-click to delete connection
                        conn.path.addEventListener('contextmenu', (e) => {
                            e.preventDefault(); e.stopPropagation();
                            const idx = connections.indexOf(conn);
                            if (idx >= 0) connections.splice(idx, 1);
                            try { conn.path.remove(); } catch(ex){}
                            updateConnections();
                        });
                        conn.path.onmouseenter = () => {
                            conn.path.setAttribute('stroke', '#ff5722');
                            conn.path.setAttribute('stroke-width', '4');
                            conn.path.setAttribute('marker-end', `url(#${markerId}-hover)`);
                            const fromPort = findPortElement(conn.from.nodeId, conn.from.port, conn.from.portKey);
                            const toPort = findPortElement(conn.to.nodeId, conn.to.port, conn.to.portKey);
                            if (!fromPort || !toPort) return;
                            // Center the delete button on the symmetric connection curve.
                            const p1 = getPortCenter(fromPort);
                            const p2 = getPortCenter(toPort);
                            connDel.style.left = ((p1.x + p2.x) / 2) + 'px';
                            connDel.style.top = ((p1.y + p2.y) / 2) + 'px';
                            connDel.style.display = 'flex';
                            connDelTarget = conn;
                        };
                        conn.path.onmouseleave = () => {
                            conn.path.setAttribute('stroke', '#3f51b5');
                            conn.path.setAttribute('stroke-width', '2.5');
                            conn.path.setAttribute('marker-end', `url(#${markerId})`);
                            setTimeout(() => { if (!connDel.matches(':hover')) { connDel.style.display = 'none'; connDelTarget = null; } }, 200);
                        };
                    } catch(e){}
                    pending = null;
                    stopPendingAutoPan();
                    canvas.style.cursor = '';
                    updateConnections();
                }
            };
            p.addEventListener('pointerdown', completeConnection);
            p.addEventListener('pointerup', completeConnection);
        });

        return nodeEl;
    }

    function onNodeMove(e) {
        if (!dragNode) return;
        nodePointer = { clientX: e.clientX, clientY: e.clientY };
        if (!nodeMoveFrame) nodeMoveFrame = requestAnimationFrame(flushNodeMove);
    }

    function flushNodeMove() {
        if (nodeMoveFrame) cancelAnimationFrame(nodeMoveFrame);
        nodeMoveFrame = 0;
        if (!dragNode || !nodePointer) return;
        const { clientX, clientY } = nodePointer;
        nodePointer = null;
        // Account for canvas scale when dragging nodes
        const dx = (clientX - startX) / canvasScale;
        const dy = (clientY - startY) / canvasScale;
        dragNode.style.left = (initialLeft + dx) + 'px';
        dragNode.style.top = (initialTop + dy) + 'px';
        updateConnections(dragNode.dataset.id);
    }

    function stopNodeMove() {
        // Commit the last move even when release happens before the next frame.
        flushNodeMove();
        dragNode = null;
        document.onpointermove = null;
        document.onpointerup = null;
        // Restore text selection
        document.body.style.userSelect = '';
        document.body.style.webkitUserSelect = '';
    }

    function updatePendingPath(clientX, clientY) {
        if (!pending) return;
        const innerRect = canvasInner.getBoundingClientRect();
        const fromPort = findPortElement(pending.from.nodeId, pending.from.port, pending.from.portKey);
        if (!fromPort) return;
        const p1 = getPortCenter(fromPort);
        const x2 = (clientX - innerRect.left) / canvasScale;
        const y2 = (clientY - innerRect.top) / canvasScale;
        const dx = Math.abs(x2 - p1.x);
        const control = Math.min(Math.max(dx * 0.5, 60), 300);
        const isReverse = x2 < p1.x;
        let cp1x, cp2x;
        if (isReverse) {
            const extra = Math.max(80, Math.abs(y2 - p1.y) * 0.3);
            cp1x = p1.x + extra;
            cp2x = x2 - extra;
        } else {
            cp1x = p1.x + control;
            cp2x = x2 - control;
        }
        const d = `M ${p1.x} ${p1.y} C ${cp1x} ${p1.y} ${cp2x} ${y2} ${x2} ${y2}`;
        pending.path.setAttribute('d', d);
    }

    // Listen on canvas (not just svg) so the line follows the cursor and can
    // trigger edge auto-pan while the connection is pending.
    canvas.addEventListener('pointermove', (e) => {
        if (!pending) return;
        pendingPointerClientX = e.clientX;
        pendingPointerClientY = e.clientY;
        updatePendingPath(e.clientX, e.clientY);
    });

    canvas.addEventListener('pointerup', (e) => {
        if (!pending) return;
        // Releasing the right button finishes panning, not the connection.
        if (e.button === 2 || isPanning) return;
        // Skip the pointerup from the same click that created the pending connection
        if (pending._ignoreNextUp) { pending._ignoreNextUp = false; return; }
        // If pointerup is on an input port, don't cancel (let the port handler complete it)
        if (e.target && e.target.closest && e.target.closest('.wf-port.in')) return;
        // Otherwise cancel the pending connection
        cancelPendingConnection();
    });

    // Also cancel pending on Escape key
    document.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape' && pending) {
            cancelPendingConnection();
        }
    });



    // start a node: gather params, compute threads, send run request and animate
    async function startNode(nodeEl, plugin, startBtn, stopBtn) {
        let clientRunId = null;
        let succeeded = false;
        activeCanvasRuns += 1;
        try {
            // When a node is started individually after its upstream node has
            // finished, hydrate every connected visible input before building
            // the payload. This includes pasted-text inputs as well as files.
            const currentNodeId = nodeEl.getAttribute('data-id');
            for (const p of (plugin.parameters || [])) {
                if (p.type !== 'file' && !isWorkflowTextInput(p)) continue;
                if (p.showWhen && !evaluateLogic(p.showWhen, nodeEl._params || {})) continue;
                const pid = p.id || p.name || JSON.stringify(p);
                const hasIncoming = connections.some(c => c.to.nodeId === currentNodeId && portKeyMatchesParam(c.to.portKey, pid));
                if (!hasIncoming) continue;
                const hasValue = isWorkflowTextInput(p)
                    ? !!(nodeEl._params && String(nodeEl._params[pid] || '').length)
                    : !!(nodeEl._fileLists && nodeEl._fileLists[pid] && nodeEl._fileLists[pid].length);
                if (!hasValue) await autoSelectForParam(nodeEl, pid, p, { waitForUpstream: false });
            }

            nodeEl._runState = 'running';
            startBtn.disabled = true; stopBtn.disabled = false;
            nodeEl.classList.add('running');

            // mark outgoing connections as running
            connections.forEach(c => {
                if (c.from.nodeId === nodeEl.getAttribute('data-id')) {
                    if (c.path) c.path.classList.add('running');
                }
            });

            // determine threads
            let threads = null;
            if (nodeEl._params && (nodeEl._params.threads !== undefined && nodeEl._params.threads !== '')) {
                try { threads = Math.max(1, parseInt(nodeEl._params.threads)); } catch(e){ threads = null; }
            }
            if (!threads) {
                const cores = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) ? navigator.hardwareConcurrency : 1;
                threads = Math.max(1, Math.floor(cores));
            }

            // build params payload
            const params = {};
            const visibleFileParams = [];
            (plugin.parameters || []).forEach(p => {
                if (p.type === 'group_header' || p.type === 'button') return;
                const pid = p.id || p.name || JSON.stringify(p);
                const isVisible = !p.showWhen || evaluateLogic(p.showWhen, nodeEl._params || {});
                if (!isVisible) return;
                if (p.type === 'file') {
                    const key = (p.id || p.name || JSON.stringify(p));
                    visibleFileParams.push(pid);
                    params[pid] = nodeEl._fileLists && nodeEl._fileLists[key] ? nodeEl._fileLists[key] : [];
                } else if (p.type === 'checkbox') {
                    // Checkbox: send the value string when checked, empty string when unchecked
                    const checked = nodeEl._params && nodeEl._params[pid];
                    params[pid] = checked ? (p.value || 'true') : '';
                } else if (p.type === 'tag_select') {
                    const selected = nodeEl._params && nodeEl._params[pid];
                    params[pid] = Array.isArray(selected)
                        ? selected.map(value => String(value).trim()).filter(Boolean).join(',')
                        : (selected !== undefined && selected !== null ? String(selected) : '');
                } else {
                    const hasStored = !!(nodeEl._params && Object.prototype.hasOwnProperty.call(nodeEl._params, pid)
                        && nodeEl._params[pid] !== undefined && nodeEl._params[pid] !== null);
                    const isTextParam = !p.type || p.type === 'text' || p.type === 'textarea' || p.type === 'text_paste' || p.type === 'string';
                    if (hasStored && (isTextParam || nodeEl._params[pid] !== '')) {
                        params[pid] = nodeEl._params[pid];
                    } else {
                        if (p.default !== undefined) params[pid] = p.default;
                        else params[pid] = '';
                    }
                }
            });

            // The backend creates a fresh run directory under the configured root.
            // _outDir stores results only, never the root for a subsequent run.
            let outDir = ctx.wfGlobalWorkDir || '';

            log(`[USER] Node start: ${plugin.id} threads=${threads} outDir=${outDir}`);

            clientRunId = workflowLogRunId + '/run-' + require('crypto').randomUUID();
            nodeEl._currentRunId = clientRunId;
            startRunLogStream(clientRunId, tabId);
            await tabs[tabId].logUI._archivePending;

            // Determine if this is an R tool
            const isRTool = plugin.type && String(plugin.type).toLowerCase().startsWith('r');
            let resp;
            if (isRTool) {
                // R tools use unified /r/run-script JSON payload with zero-copy local path bind mounts
                const script = plugin.script || ('scripts/' + plugin.id.replace(/_panel$/, '') + '.R');
                const rParams = {};
                (plugin.parameters || []).forEach(p => {
                    const pid = p.id || p.name;
                    const isVisible = !p.showWhen || evaluateLogic(p.showWhen, nodeEl._params || {});
                    if (p.type === 'file' || p.type === 'directory') {
                        if (!isVisible) return;
                        const fileList = nodeEl._fileLists && nodeEl._fileLists[pid] ? nodeEl._fileLists[pid] : [];
                        if (fileList.length > 0) {
                            const isMultiFile = !!(p.multiple || p.allow_multiple);
                            rParams[pid] = isMultiFile ? fileList.slice() : fileList[0];
                        }
                    } else if (p.type === 'checkbox') {
                        rParams[pid] = params[pid] !== undefined ? params[pid] : (p.default ? 'TRUE' : 'FALSE');
                    } else {
                        rParams[pid] = params[pid] !== undefined ? params[pid] : (p.default !== undefined ? p.default : '');
                    }
                });
                try {
                    // No timeout for R script runs — container waits until it finishes
                    // or the user manually stops it.
                    const r = await fetch(ctx.API_BASE + '/r/run-script', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        cache: 'no-store',
                        body: JSON.stringify({
                            pluginId: plugin.id,
                            clientRunId,
                            script,
                            outDir,
                            outputContext: 'workflow',
                            params: rParams
                        })
                    });
                    let j = {};
                    try {
                        j = await r.json();
                    } catch (_jsonErr) {
                        if (!r.ok) j = { status: 'error', message: `HTTP ${r.status} ${r.statusText}` };
                    }
                    // Keep the actual result path for previews and downstream inputs.
                    if (j.outDir) { outDir = j.outDir; nodeEl._outDir = j.outDir; }
                    if (outDir) ctx.wfLastRunOutputDir = outDir;
                    const isCancelled = !!(j.status === 'cancelled' || j.cancelled);
                    const isOk = !isCancelled && r.ok && (j.status === 'success' || j.exit_code === 0);
                    if (isOk) {
                        log('✅ ' + (ctx.currentLang==='zh'?'R 脚本运行成功':'R script completed successfully'));
                        resp = { status: 'success', message: j.message || '' };
                    } else if (isCancelled) {
                        const stopMsg = j.message || (ctx.currentLang==='zh'?'任务已停止':'R script stopped by user');
                        log('⏹ ' + (ctx.currentLang==='zh'?'R 脚本已停止':'R script stopped') + ': ' + stopMsg);
                        resp = { status: 'cancelled', cancelled: true, message: stopMsg };
                    } else {
                        const failDetail = j.message || (!r.ok ? `HTTP ${r.status} ${r.statusText}` : ('exit code ' + j.exit_code));
                        log('❌ ' + (ctx.currentLang==='zh'?'R 脚本运行失败':'R script failed') + ': ' + failDetail);
                        resp = { status: 'error', message: j.message || (!r.ok ? `HTTP ${r.status} ${r.statusText}` : ('R script exited with code ' + j.exit_code)) };
                    }
                } catch (e) {
                    if (nodeEl._runState === 'stopped') {
                        const stopMsg = ctx.currentLang==='zh'?'任务已停止':'R script stopped by user';
                        log('⏹ ' + (ctx.currentLang==='zh'?'R 脚本已停止':'R script stopped'));
                        resp = { status: 'cancelled', cancelled: true, message: stopMsg };
                    } else {
                        resp = { status: 'error', message: String(e) };
                    }
                }
            } else {
                // Linux tools use /run-plugin with JSON
                // Use no explicit timeout (0) so the container runs until it finishes
                // or the user manually stops it; backend now waits indefinitely.
                resp = await post('/run-plugin', {
                    pluginId: plugin.id,
                    params,
                    outDir,
                    outputContext: 'workflow',
                    threads,
                    clientRunId,
                    _visibleFileParams: visibleFileParams
                }, 0);
                if (resp && resp.outDir) {
                    outDir = resp.outDir;
                    nodeEl._outDir = outDir;
                    ctx.wfLastRunOutputDir = outDir;
                }
            }
            if (resp && resp.status === 'success') {
                if (outDir) ctx.wfLastRunOutputDir = outDir;
                log(`[SYSTEM] Node finished: ${plugin.id}`);

                // Scan output directory and populate output files section
                try {
                    let allOutputFiles = await listDir(outDir, true);
                    let resultFiles = allOutputFiles.filter(f => !isSystemLogFile(f));
                    if (resultFiles.length === 0) {
                        for (let retry = 0; retry < 3; retry++) {
                            await new Promise(r => setTimeout(r, 1000));
                            allOutputFiles = await listDir(outDir, true);
                            resultFiles = allOutputFiles.filter(f => !isSystemLogFile(f));
                            if (resultFiles.length > 0) break;
                        }
                    }
                    nodeEl._outputFiles = resultFiles;
                    const outputList = nodeEl.querySelector('.wf-output-list');
                    const thisNodeId = nodeEl.getAttribute('data-id');

                    if (outputList && resultFiles.length > 0) {
                        // Keep output port keys stable so existing connections survive rebuilding.
                        const oldPortKeys = [];
                        outputList.querySelectorAll('.wf-output-row').forEach(row => {
                            const port = row.querySelector('.wf-port.out');
                            if (port) {
                                oldPortKeys.push({ key: port.getAttribute('data-key'), port: port.getAttribute('data-port') });
                            }
                        });

                        outputList.innerHTML = '';

                        // Group result files by matching config output entry (same-type files go together)
                        // IMPORTANT: Maintain the order of expectedOutputs to ensure consistent display order
                        const groups = []; // [{entryIdx, entry, files:[]}]
                        const ungrouped = [];
                        
                        // First, create groups in the exact order of expectedOutputs
                        if (nodeEl._expectedOutputs && nodeEl._expectedOutputs.length > 0) {
                            for (let oi = 0; oi < nodeEl._expectedOutputs.length; oi++) {
                                groups.push({ entryIdx: oi, entry: nodeEl._expectedOutputs[oi], files: [] });
                            }
                        }
                        
                        // Then, match files to these pre-created groups
                        resultFiles.forEach(fp => {
                            const fn = path.basename(fp);
                            let matched = false;
                            if (nodeEl._expectedOutputs && nodeEl._expectedOutputs.length > 0) {
                                for (let oi = 0; oi < nodeEl._expectedOutputs.length; oi++) {
                                    if (matchFileToOutputEntry(fn, nodeEl._expectedOutputs[oi])) {
                                        const grp = groups.find(g => g.entryIdx === oi);
                                        if (grp) {
                                            grp.files.push(fp);
                                            matched = true;
                                            break;
                                        }
                                    }
                                }
                            }
                            if (!matched) ungrouped.push(fp);
                        });
                        
                        // Remove empty groups (no files matched)
                        const nonEmptyGroups = groups.filter(g => g.files.length > 0);
                        
                        // Also group ungrouped files by extension (these go at the end)
                        const extGroups = {};
                        ungrouped.forEach(fp => {
                            const ext = (path.basename(fp).split('.').pop() || 'file').toLowerCase();
                            if (!extGroups[ext]) extGroups[ext] = [];
                            extGroups[ext].push(fp);
                        });
                        Object.keys(extGroups).forEach(ext => {
                            nonEmptyGroups.push({ entryIdx: -1, entry: null, files: extGroups[ext], ext });
                        });

                        // Build output rows in order
                        let portIdx = 0;
                        nonEmptyGroups.forEach((grp) => {
                            const firstFile = grp.files[0];
                            const firstName = path.basename(firstFile);
                            const ext = grp.ext || (firstName.split('.').pop() || '').toLowerCase();
                            const entryLabel = grp.entry ? (getPluginText(grp.entry.label) || grp.entry.id || '') : '';

                            // Use the old port key from the matching config entry
                            let matchedOldKey = null;
                            if (grp.entryIdx >= 0 && grp.entryIdx < oldPortKeys.length) {
                                matchedOldKey = oldPortKeys[grp.entryIdx].key;
                            }

                            const row = document.createElement('div');
                            row.className = 'wf-output-row';
                            row.dataset.entryIdx = grp.entryIdx;

                            const outContent = document.createElement('div');
                            outContent.className = 'wf-output-content';

                            // Output label and connection port are the only output controls.
                            const labelRow = document.createElement('div');
                            labelRow.className = 'wf-output-label-row';

                            const nameSpan = document.createElement('span');
                            nameSpan.className = 'wf-output-name';
                            nameSpan.innerText = entryLabel || `${ext} (${grp.files.length})`;
                            nameSpan.title = grp.files.map(f => path.basename(f)).join('\n');

                            labelRow.appendChild(nameSpan);
                            outContent.appendChild(labelRow);

                            // File box with individual file chips
                            const fileBox = document.createElement('div');
                            fileBox.className = 'wf-output-filebox has-files';
                            fileBox.dataset.entryIdx = grp.entryIdx;

                            grp.files.forEach(fp => {
                                const chip = document.createElement('div');
                                chip.className = 'wf-output-filechip';
                                chip.dataset.filepath = fp;
                                const fn = path.basename(fp);

                                const eyeIcon = document.createElement('i');
                                eyeIcon.className = 'fas fa-eye wf-output-eye ready';
                                eyeIcon.title = ctx.currentLang==='zh'?'预览: '+fn:'Preview: '+fn;
                                eyeIcon.onclick = (e) => { e.stopPropagation(); showFilePreview(chip.dataset.filepath, path.basename(chip.dataset.filepath)); };

                                const fnSpan = document.createElement('span');
                                fnSpan.className = 'wf-output-chipname';
                                fnSpan.innerText = fn;
                                fnSpan.title = fp;

                                chip.appendChild(fnSpan);
                                chip.appendChild(eyeIcon);
                                fileBox.appendChild(chip);
                            });
                            outContent.appendChild(fileBox);

                            // Output port on right edge
                            const outPort = document.createElement('div');
                            outPort.className = 'wf-port out';
                            outPort.setAttribute('data-port', portIdx);
                            outPort.setAttribute('data-node', thisNodeId);
                            const newKey = `${thisNodeId}::${firstName}::out::${portIdx}`;
                            const preservedKey = matchedOldKey || (portIdx < oldPortKeys.length ? oldPortKeys[portIdx].key : newKey);
                            outPort.setAttribute('data-key', preservedKey);
                            outPort.setAttribute('data-filepath', firstFile);
                            outPort.dataset.groupFiles = JSON.stringify(grp.files);
                            outPort.title = grp.files.map(f => path.basename(f)).join(', ');
                            outPort.dataset.nodeId = thisNodeId;
                            outPort.style.cursor = 'crosshair';

                            outPort.onpointerdown = (ev) => {
                                ev.stopPropagation();
                                ev.preventDefault();
                                const portEl = outPort;
                                const from = { nodeId: thisNodeId, port: String(portEl.getAttribute('data-port')), portKey: portEl.getAttribute('data-key'), filePath: portEl.getAttribute('data-filepath'), groupFiles: JSON.parse(portEl.dataset.groupFiles || '[]') };
                                beginPendingConnection(from, { strokeWidth: '2', ignoreNextUp: true });
                            };

                            row.appendChild(outContent);
                            row.appendChild(outPort);
                            outputList.appendChild(row);
                            portIdx++;
                        });

                        // System log files are NOT displayed in the output section.
                        // They are saved in the output directory for reference only.

                        // Update any connections from this node to ensure groupFiles and filePath are current
                        connections.forEach(c => {
                            if (c.from.nodeId === thisNodeId) {
                                const found = outputList.querySelector(`.wf-port.out[data-key="${c.from.portKey}"]`);
                                if (!found) {
                                    const portI = parseInt(c.from.port, 10);
                                    const fallback = outputList.querySelector(`.wf-port.out[data-port="${portI}"]`);
                                    if (fallback) {
                                        c.from.portKey = fallback.getAttribute('data-key');
                                        if (fallback.dataset.groupFiles) {
                                            try { c.from.groupFiles = JSON.parse(fallback.dataset.groupFiles); } catch(e) {}
                                        }
                                        if (fallback.getAttribute('data-filepath')) {
                                            c.from.filePath = fallback.getAttribute('data-filepath');
                                        }
                                    } else {
                                        const first = outputList.querySelector('.wf-port.out');
                                        if (first) {
                                            c.from.portKey = first.getAttribute('data-key');
                                            c.from.port = first.getAttribute('data-port');
                                            if (first.dataset.groupFiles) {
                                                try { c.from.groupFiles = JSON.parse(first.dataset.groupFiles); } catch(e) {}
                                            }
                                            if (first.getAttribute('data-filepath')) {
                                                c.from.filePath = first.getAttribute('data-filepath');
                                            }
                                        }
                                    }
                                } else {
                                    // Port key still exists — always sync groupFiles and filePath
                                    if (found.dataset.groupFiles) {
                                        try { c.from.groupFiles = JSON.parse(found.dataset.groupFiles); } catch(e) {}
                                    }
                                    if (found.getAttribute('data-filepath')) {
                                        c.from.filePath = found.getAttribute('data-filepath');
                                    }
                                }
                            }
                        });
                    }
                } catch (e) { console.warn('scan output files failed', e); }
                // Force a synchronous layout reflow before updating connections
                // This prevents connection lines from being drawn to stale port positions
                void nodeEl.offsetHeight;
                updateConnections();
                // Additional deferred update to catch any remaining layout shifts
                setTimeout(() => { updateConnections(); }, 50);
                setTimeout(() => { updateConnections(); }, 200);

                // Auto-populate downstream nodes: directly assign files through connections
                try {
                    const thisId = nodeEl.getAttribute('data-id');
                    const downstream = connections.filter(c => c.from.nodeId === thisId);
                    const triggered = new Set();
                    for (const c of downstream) {
                        const toNode = document.querySelector(`.wf-node[data-id="${c.to.nodeId}"]`);
                        if (!toNode) continue;
                        const portKey = c.to.portKey || '';
                        const parts = portKey.split('::');
                        const pid = parts[1] || null;
                        if (!pid) continue;
                        const key = `${c.to.nodeId}::${pid}::${c.from.portKey}`;
                        if (triggered.has(key)) continue;

                        // Get files ONLY from the specific output port that is connected
                        const fromPortKey = c.from.portKey || '';
                        let filesToPass = [];

                        // First: check if the from port has grouped files (consolidated output)
                        const fromPortEl_grp = nodeEl.querySelector(`.wf-port.out[data-key="${fromPortKey}"]`);
                        if (fromPortEl_grp && fromPortEl_grp.dataset.groupFiles) {
                            try { filesToPass = JSON.parse(fromPortEl_grp.dataset.groupFiles); } catch(e) { filesToPass = []; }
                        } else if (c.from.groupFiles && c.from.groupFiles.length > 0) {
                            filesToPass = c.from.groupFiles;
                        } else if (c.from.filePath) {
                            filesToPass = [c.from.filePath];
                            // Also collect ALL other files from the same node matching the same output config entry
                            if (nodeEl._expectedOutputs && nodeEl._outputFiles && nodeEl._outputFiles.length > 1) {
                                const matchedEntry = nodeEl._expectedOutputs.find(o => matchFileToOutputEntry(path.basename(c.from.filePath), o));
                                if (matchedEntry) {
                                    for (const f of nodeEl._outputFiles) {
                                        if (f !== c.from.filePath && matchFileToOutputEntry(path.basename(f), matchedEntry)) {
                                            filesToPass.push(f);
                                        }
                                    }
                                }
                            }
                        } else {
                            // Find the actual output port element and get its filePath
                            const fromPortEl = nodeEl.querySelector(`.wf-port.out[data-key="${fromPortKey}"]`);
                            if (fromPortEl && fromPortEl.getAttribute('data-filepath')) {
                                const fp = fromPortEl.getAttribute('data-filepath');
                                filesToPass = [fp];
                                // Also collect ALL other files matching the same output config entry
                                if (nodeEl._expectedOutputs && nodeEl._outputFiles && nodeEl._outputFiles.length > 1) {
                                    const matchedEntry = nodeEl._expectedOutputs.find(o => matchFileToOutputEntry(path.basename(fp), o));
                                    if (matchedEntry) {
                                        for (const f of nodeEl._outputFiles) {
                                            if (f !== fp && matchFileToOutputEntry(path.basename(f), matchedEntry)) {
                                                filesToPass.push(f);
                                            }
                                        }
                                    }
                                }
                            } else if (nodeEl._outputFiles && nodeEl._outputFiles.length > 0 && nodeEl._expectedOutputs && nodeEl._expectedOutputs.length > 0) {
                                // Match the connected output port to a specific config output entry
                                // Parse fromPortKey to extract the output id: format is "nodeId::outputId::out::idx"
                                const fromParts = fromPortKey.split('::');
                                const fromOutputId = fromParts[1] || '';
                                const fromPortIdx = parseInt(fromParts[3] || '0', 10);

                                // Find matching output config entry
                                const outputEntry = nodeEl._expectedOutputs.find(o => (o.id === fromOutputId)) ||
                                                    (fromPortIdx < nodeEl._expectedOutputs.length ? nodeEl._expectedOutputs[fromPortIdx] : null);

                                if (outputEntry) {
                                    // Only pass files matching THIS specific output entry
                                    for (const f of nodeEl._outputFiles) {
                                        const fname = path.basename(f);
                                        if (matchFileToOutputEntry(fname, outputEntry)) {
                                            filesToPass.push(f);
                                        }
                                    }
                                }
                                // If no match found via config, don't fall back to all files
                            } else if (nodeEl._outDir && (!nodeEl._outputFiles || nodeEl._outputFiles.length === 0)) {
                                // No scanned files yet, scan dir but still filter
                                const dirFiles = await listDir(nodeEl._outDir, true);
                                const fromParts = fromPortKey.split('::');
                                const fromOutputId = fromParts[1] || '';
                                const fromPortIdx = parseInt(fromParts[3] || '0', 10);
                                const outputEntry = (nodeEl._expectedOutputs || []).find(o => (o.id === fromOutputId)) ||
                                                    (fromPortIdx < (nodeEl._expectedOutputs || []).length ? nodeEl._expectedOutputs[fromPortIdx] : null);
                                if (outputEntry) {
                                    for (const f of dirFiles) {
                                        const fname = path.basename(f);
                                        if (matchFileToOutputEntry(fname, outputEntry)) filesToPass.push(f);
                                    }
                                }
                            }
                        }

                        if (filesToPass.length > 0) {
                            // Find the parameter metadata on the target node
                            const plugId = toNode.dataset.pluginId;
                            const plugObj = ctx.allPlugins.find(p => p.id === plugId);
                            const paramObj = (plugObj && plugObj.parameters) ? (plugObj.parameters.find(pp => (pp.id === pid) || (pp.name === pid))) : null;

                            // Filter files by param constraints
                            const matched = filesToPass.filter(f => fileMatchesParam(paramObj, f));
                            if (matched.length > 0) {
                                const isTextTarget = paramObj && paramObj.io === 'in'
                                    && (paramObj.type === 'textarea' || paramObj.type === 'text_paste');
                                if (isTextTarget) {
                                    let pastedText;
                                    try {
                                        pastedText = await readWorkflowTextFiles(matched);
                                    } catch (readError) {
                                        log(`[ERROR] ${ctx.currentLang === 'zh' ? '无法读取传递到粘贴框的文本文件' : 'Could not read file passed to paste input'}: ${readError.message || readError}`);
                                        triggered.add(key);
                                        continue;
                                    }
                                    if (!toNode._params) toNode._params = {};
                                    toNode._params[pid] = pastedText;
                                    const textInput = toNode.querySelector(`.wf-input-textarea[data-param-id="${pid}"]`);
                                    if (textInput) {
                                        textInput.value = pastedText;
                                        textInput.dispatchEvent(new Event('input', { bubbles: true }));
                                    }
                                    void toNode.offsetHeight;
                                    updateConnections();
                                    setTimeout(() => { updateConnections(); }, 50);
                                    log(`[SYSTEM] Auto-pasted ${matched.length} file(s) into ${plugId}.${pid}`);
                                    triggered.add(key);
                                    continue;
                                }

                                if (!toNode._fileLists) toNode._fileLists = {};
                                if (!toNode._rawFilePool) toNode._rawFilePool = {};
                                if (!toNode._rawFilePool[pid]) toNode._rawFilePool[pid] = new Set();
                                matched.forEach(f => toNode._rawFilePool[pid].add(f));

                                if (isFileGroupingEnabled(paramObj)) toNode._fileLists[pid] = autoGroupFiles(Array.from(toNode._rawFilePool[pid]), paramObj);
                                else if (paramObj && paramObj.is_paired) toNode._fileLists[pid] = autoPairFiles(Array.from(toNode._rawFilePool[pid]));
                                else if (paramObj && paramObj.group_replicates) toNode._fileLists[pid] = autoGroupReplicates(Array.from(toNode._rawFilePool[pid]));
                                else if (paramObj && paramObj.allow_multiple === false && !paramObj.multiple) toNode._fileLists[pid] = [matched[0]];
                                else toNode._fileLists[pid] = Array.from(toNode._rawFilePool[pid]);

                                // Update the chip display on the target node
                                const widget = toNode.querySelector(`.file-list-container[data-param-id="${pid}"]`);
                                if (widget && paramObj) {
                                    if (typeof updateNodeChips === 'function') {
                                        updateNodeChips(toNode, paramObj, widget);
                                    } else {
                                        const list = toNode._fileLists[pid];
                                        widget.innerHTML = '';
                                        if (!list || list.length === 0) { widget.innerText = t('drag_file_hint'); return; }
                                        list.forEach((item) => {
                                            const chip = document.createElement('div');
                                            chip.className = 'file-chip';
                                            if (Array.isArray(item)) {
                                                const isRepGroup = paramObj.group_replicates === true;
                                                const isFileGroup = isFileGroupingEnabled(paramObj);
                                                const badgeLabel = isFileGroup ? 'G' : (isRepGroup ? 'REP' : 'PE');
                                                const display = item.map(f=>path.basename(f)).join(', ');
                                                chip.classList.add('paired');
                                                if (isFileGroup) chip.classList.add('grouped-files');
                                                const badgeColor = isFileGroup ? '#5e35b1' : '#256029';
                                                const groupName = isFileGroup ? `${fileGroupDisplayName(item)} · ` : '';
                                                chip.innerHTML = `<div style="flex:1; overflow:hidden; padding:4px 8px; font-size:10px;"><span style="font-weight:bold; color:${badgeColor};">${badgeLabel}</span> ${groupName}${display}</div><i class="fas fa-eye chip-eye" title="${ctx.currentLang==='zh'?'查看组合文件':'View grouped files'}"></i>`;
                                                chip.querySelector('.chip-eye').onclick = (e) => {
                                                    e.stopPropagation();
                                                    showFileGroupPreview(item, isFileGroup ? fileGroupDisplayName(item) : sampleNameFrom(item[0]));
                                                };
                                            } else {
                                                const displayName = path.basename(item);
                                                if (paramObj.is_paired) {
                                                    chip.innerHTML = `<span class="tag-badge se">SE</span><span class="filename" style="font-size:10px;">${displayName}</span><i class="fas fa-eye chip-eye" title="${ctx.currentLang==='zh'?'预览':'Preview'}"></i>`;
                                                } else {
                                                    chip.innerHTML = `<span class="filename" style="font-size:10px;">${displayName}</span><i class="fas fa-eye chip-eye" title="${ctx.currentLang==='zh'?'预览':'Preview'}"></i>`;
                                                }
                                                chip.querySelector('.chip-eye').onclick = (e) => { e.stopPropagation(); showFilePreview(item, displayName); };
                                            }
                                            widget.appendChild(chip);
                                        });
                                    }
                                    // Node height may have changed; refresh connection lines
                                    void toNode.offsetHeight;
                                    updateConnections();
                                    setTimeout(() => { updateConnections(); }, 50);
                                    setTimeout(() => { updateConnections(); }, 150);
                                }
                                log(`[SYSTEM] Auto-passed ${matched.length} file(s) to ${plugId}.${pid}`);
                            }
                        }
                        triggered.add(key);
                    }
                } catch (e) { console.warn('downstream file pass failed', e); }

                // Force reflow and update connections after downstream file passing
                void nodeEl.offsetHeight;
                updateConnections();
                setTimeout(() => { updateConnections(); }, 100);
                setTimeout(() => { updateConnections(); }, 300);
                succeeded = true;
            } else if (resp && resp.status === 'cancelled') {
                const stopMsg = resp.message || (ctx.currentLang === 'zh' ? '任务已停止，后续样本不再执行' : 'Task stopped; remaining samples skipped');
                log(`[SYSTEM] ⏹ Node stopped: ${plugin.id} (${stopMsg})`);
            } else if (resp && resp.error_type === 'docker_pull_failed') {
                const imgName = resp.docker_image || '';
                log(`[ERROR] Docker image pull failed: ${imgName}`);
                showDockerPullFailedDialog(imgName);
            } else {
                const errMsg = (resp && resp.message) ? resp.message : (resp ? `status=${resp.status}` : 'unknown');
                log(`[ERROR] Node run failed: ${errMsg}`);
                await _showInlineAlert((ctx.currentLang==='zh')?('运行失败: ' + errMsg) : ('Run failed: ' + errMsg));
            }
        } catch (e) {
            log(`[ERROR] startNode exception: ${e}`);
        } finally {
            activeCanvasRuns -= 1;
            nodeEl._runState = 'idle';
            nodeEl._currentRunId = null;
            finishRunLogStream(clientRunId);
            startBtn.disabled = false; stopBtn.disabled = true;
            nodeEl.classList.remove('running');
            connections.forEach(c => { if (c.from.nodeId === nodeEl.getAttribute('data-id')) { if (c.path) c.path.classList.remove('running'); } });
        }
        return succeeded;
    }

    // stop node: call backend stop API with clientRunId if available
    async function stopNode(nodeEl, startBtn, stopBtn) {
        if (nodeEl._runState !== 'running') return;
        nodeEl._runState = 'stopped';
        nodeEl.classList.remove('running');
        startBtn.disabled = false; stopBtn.disabled = true;
        connections.forEach(c => { if (c.from.nodeId === nodeEl.getAttribute('data-id')) { if (c.path) c.path.classList.remove('running'); } });

        const runId = nodeEl._currentRunId;
        if (!runId) {
            log(`[USER] Stop requested for node ${nodeEl.dataset.pluginId} but no runId present.`);
            alert(ctx.currentLang === 'zh' ? '停止请求已发送（无 runId）' : 'Stop requested (no runId)');
            return;
        }

        try {
            const res = await post('/stop-container', { runId });
            if (res && res.status === 'success') {
                log(`[USER] Stop succeeded for run ${runId}`);
                alert(ctx.currentLang === 'zh' ? '已停止' : 'Stopped');
            } else {
                log(`[ERROR] Stop failed: ${res && res.message}`);
                alert(ctx.currentLang === 'zh' ? ('停止失败: ' + (res && res.message)) : ('Stop failed: ' + (res && res.message)));
            }
        } catch (e) {
            log(`[ERROR] stopNode exception: ${e}`);
            alert(ctx.currentLang === 'zh' ? '停止请求失败' : 'Stop request failed');
        }
    }

    const _wfTabSwitchHandler = (e) => {
        if (e.detail && e.detail.tabId === tabId) {
            requestAnimationFrame(() => {
                requestAnimationFrame(() => {
                    updateConnections();
                });
            });
        }
    };
    window.addEventListener('app-tab-switched', _wfTabSwitchHandler);
    container._wfTabSwitchHandler = _wfTabSwitchHandler;

    const origRemove = container.remove.bind(container);
    container.remove = function() {
        window.removeEventListener('app-tab-switched', _wfTabSwitchHandler);
        return origRemove();
    };
}

module.exports = { renderWorkflowUI };
