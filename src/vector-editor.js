// ====================================================================
// ===  VECTOR EDITOR — Full interactive SVG editor (Lazy-loaded)   ===
// ====================================================================
const { TextHistory, SvgTextIndex, SvgStrokeIndex, latestFrame } = require('./vector-runtime');
const {
    parseColorToRgb,
    rgbToHex: kbRgbToHex,
    srgbToLab,
    labDistance,
    compilePalette,
    samplePalette,
    sampleGradientStops,
    buildPaletteMatcher,
    analyzePalette,
    SCIENTIFIC_PRESETS
} = require('./vector-keybar');

function openVectorEditor(f, options = {}, ctx = {}) {
    const { instance, rlog, escapeHtml, ipcRenderer } = ctx;

    const { sessionKey, liveMode, initialSvgText, windowPosition } = options;
    const recoveryIdentity = file => file ? 'file:'+require('path').win32.normalize(file).toLowerCase() : sessionKey||f.name;
    let editorRecoveryKey = recoveryIdentity(f.path);

    // If sessionKey exists and editor is already open, update it in-place
    if (sessionKey && instance._liveEditorSessions.has(sessionKey)) {
        const session = instance._liveEditorSessions.get(sessionKey);
        if (session.updateFn && initialSvgText) {
            session.updateFn(initialSvgText,f.path);
            // Bring window to front
            if (session.overlay) session.overlay.style.zIndex = 60000 + Date.now() % 1000;
            return;
        }
    }

    const editorEvents = new AbortController();
    const geometryJobs = require('./vector-jobs').createJobs();
    let editorTools = null;
    const listen = (target, type, callback, options = {}) => target.addEventListener(type, callback,
        {...(typeof options === 'boolean' ? {capture:options} : options), signal:editorEvents.signal});
    const overlay = document.createElement('div');
    overlay.className = 'r-vector-editor-overlay' + (liveMode ? ' r-ve-live-mode' : '') + (window.__editorStandalone ? ' r-ve-standalone' : '');
    const imgUrl = ctx.API_BASE + '/r/serve-file?path=' + encodeURIComponent(f.path);
    const isSvgFile = /\.svg$/i.test(f.name);

    overlay.innerHTML = `
        <div class="r-ve-window">
            <div class="r-ve-toolbar">
                <div class="r-ve-toolbar-left">
                    <span class="r-ve-title"><i class="fas fa-key" style="color:#2e7d32;"></i> ${ctx.currentLang==='zh'?'矢量编辑器':'Vector Editor'} — ${escapeHtml(f.name)}${liveMode ? ' <span class="r-ve-live-badge">● LIVE</span>' : ''}</span>
                </div>
                <div class="r-ve-toolbar-center">
                    <button class="r-ve-tool active" data-tool="select" title="${ctx.currentLang==='zh'?'选择工具（单按 Ctrl）':'Select (tap Ctrl)'}"><i class="fas fa-mouse-pointer"></i></button>
                    <button class="r-ve-tool" data-tool="anchor" title="${ctx.currentLang==='zh'?'锚点选择工具 (A)':'Anchor selection (A)'}"><svg viewBox="0 0 24 24"><path d="M5 2L5 21L10 16L14 22L18 20L14 14L21 14Z" fill="none" stroke="currentColor" stroke-width="1.8"/></svg></button>
                    <button class="r-ve-tool" data-tool="move" title="${ctx.currentLang==='zh'?'移动画布':'Move canvas'}"><i class="fas fa-arrows-alt"></i></button>
                    <div class="ve-shape-group"><button class="r-ve-tool ve-shape-tool" data-tool="rectangle" title="${ctx.currentLang==='zh'?'矩形；右键展开工具集':'Rectangle; right-click for tools'}" aria-label="${ctx.currentLang==='zh'?'矩形工具集':'Shape tools'}" aria-haspopup="menu" aria-expanded="false"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="6.5" width="18" height="11" rx="1" /></svg></button><div class="ve-shape-menu" role="menu" hidden></div></div>
                    <button class="r-ve-tool" data-tool="line" title="${ctx.currentLang==='zh'?'直线工具':'Line'}"><i class="fas fa-minus"></i></button>
                    <button class="r-ve-tool" data-tool="text" title="${ctx.currentLang==='zh'?'文本工具':'Text'}"><span class="r-ve-text-tool-icon" aria-hidden="true">T</span></button>
                    <div class="ve-pen-group"><button class="r-ve-tool ve-pen-tool" data-tool="bezier" title="${ctx.currentLang==='zh'?'钢笔工具 (P)；右键展开工具集':'Pen (P); right-click for tools'}" aria-haspopup="menu" aria-expanded="false"><i class="fas fa-pen-nib"></i></button><div class="ve-pen-menu" role="menu" hidden></div></div>
                    <div class="r-ve-separator"></div>
                    <button class="r-ve-tool" data-tool="undo" title="${ctx.currentLang==='zh'?'撤销 (Ctrl+Z)':'Undo (Ctrl+Z)'}"><i class="fas fa-undo"></i></button>
                    <button class="r-ve-tool" data-tool="redo" title="${ctx.currentLang==='zh'?'重做 (Ctrl+Y / Ctrl+Shift+Z)':'Redo (Ctrl+Y / Ctrl+Shift+Z)'}"><i class="fas fa-redo"></i></button>
                    <button class="r-ve-tool r-ve-delete-btn" data-tool="delete" title="${ctx.currentLang==='zh'?'删除':'Delete'}"><i class="fas fa-trash"></i></button>
                    <div class="r-ve-separator"></div>
                    <button class="r-ve-bool-btn" data-bool="union" title="${ctx.currentLang==='zh'?'合并 (Unite)':'Unite'}"><svg viewBox="0 0 20 16" width="18" height="14"><defs><clipPath id="boolU"><rect x="0" y="0" width="20" height="16"/></clipPath></defs><g clip-path="url(#boolU)"><circle cx="7" cy="8" r="6" fill="currentColor" opacity="0.65" stroke="currentColor" stroke-width="0.8"/><circle cx="13" cy="8" r="6" fill="currentColor" opacity="0.65" stroke="currentColor" stroke-width="0.8"/></g></svg></button>
                    <button class="r-ve-bool-btn" data-bool="subtract" title="${ctx.currentLang==='zh'?'减去前方 (Minus Front)':'Minus Front'}"><svg viewBox="0 0 20 16" width="18" height="14"><defs><mask id="boolMF"><rect x="0" y="0" width="20" height="16" fill="white"/><circle cx="13" cy="8" r="6" fill="black"/></mask></defs><circle cx="7" cy="8" r="6" fill="currentColor" opacity="0.65" mask="url(#boolMF)" stroke="currentColor" stroke-width="0.8"/><circle cx="13" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="0.8" stroke-dasharray="1.5,1.5"/></svg></button>
                    <button class="r-ve-bool-btn" data-bool="intersect" title="${ctx.currentLang==='zh'?'相交 (Intersect)':'Intersect'}"><svg viewBox="0 0 20 16" width="18" height="14"><defs><clipPath id="boolI1"><circle cx="7" cy="8" r="6"/></clipPath></defs><circle cx="7" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="0.8" stroke-dasharray="1.5,1.5"/><circle cx="13" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="0.8" stroke-dasharray="1.5,1.5"/><circle cx="13" cy="8" r="6" fill="currentColor" opacity="0.65" clip-path="url(#boolI1)"/></svg></button>
                    <button class="r-ve-bool-btn" data-bool="exclude" title="${ctx.currentLang==='zh'?'排除 (Exclude)':'Exclude'}"><svg viewBox="0 0 20 16" width="18" height="14"><defs><mask id="boolE"><circle cx="7" cy="8" r="6" fill="white"/><circle cx="13" cy="8" r="6" fill="white"/><clipPath id="boolEclip"><circle cx="7" cy="8" r="6"/></clipPath><circle cx="13" cy="8" r="6" fill="black" clip-path="url(#boolEclip)"/></mask></defs><rect x="0" y="0" width="20" height="16" fill="currentColor" opacity="0.65" mask="url(#boolE)"/><circle cx="7" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="0.8"/><circle cx="13" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="0.8"/></svg></button>
                    <button class="r-ve-bool-btn" data-bool="minus-back" title="${ctx.currentLang==='zh'?'减去后方 (Minus Back)':'Minus Back'}"><svg viewBox="0 0 20 16" width="18" height="14"><defs><mask id="boolMB"><rect x="0" y="0" width="20" height="16" fill="white"/><circle cx="7" cy="8" r="6" fill="black"/></mask></defs><circle cx="7" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="0.8" stroke-dasharray="1.5,1.5"/><circle cx="13" cy="8" r="6" fill="currentColor" opacity="0.65" mask="url(#boolMB)" stroke="currentColor" stroke-width="0.8"/></svg></button>
                    <div class="r-ve-separator"></div>
                    <button class="r-ve-align-btn" data-align="left" title="${ctx.currentLang==='zh'?'左对齐':'Align Left'}"><svg viewBox="0 0 14 14" width="14" height="14"><rect x="0" y="0" width="1.5" height="14" fill="currentColor"/><rect x="3.5" y="1" width="9" height="3" fill="currentColor" opacity="0.55"/><rect x="3.5" y="5.5" width="5.5" height="3" fill="currentColor" opacity="0.55"/><rect x="3.5" y="10" width="7.5" height="3" fill="currentColor" opacity="0.55"/></svg></button>
                    <button class="r-ve-align-btn" data-align="center-h" title="${ctx.currentLang==='zh'?'水平居中':'Center Horizontal'}"><svg viewBox="0 0 14 14" width="14" height="14"><rect x="6.25" y="0" width="1.5" height="14" fill="currentColor"/><rect x="1" y="1" width="12" height="3" fill="currentColor" opacity="0.55"/><rect x="3" y="5.5" width="8" height="3" fill="currentColor" opacity="0.55"/><rect x="2" y="10" width="10" height="3" fill="currentColor" opacity="0.55"/></svg></button>
                    <button class="r-ve-align-btn" data-align="right" title="${ctx.currentLang==='zh'?'右对齐':'Align Right'}"><svg viewBox="0 0 14 14" width="14" height="14"><rect x="12.5" y="0" width="1.5" height="14" fill="currentColor"/><rect x="1.5" y="1" width="9" height="3" fill="currentColor" opacity="0.55"/><rect x="5" y="5.5" width="5.5" height="3" fill="currentColor" opacity="0.55"/><rect x="3" y="10" width="7.5" height="3" fill="currentColor" opacity="0.55"/></svg></button>
                    <button class="r-ve-align-btn" data-align="top" title="${ctx.currentLang==='zh'?'顶部对齐':'Align Top'}"><svg viewBox="0 0 14 14" width="14" height="14"><rect x="0" y="0" width="14" height="1.5" fill="currentColor"/><rect x="1" y="3.5" width="3" height="9" fill="currentColor" opacity="0.55"/><rect x="5.5" y="3.5" width="3" height="5.5" fill="currentColor" opacity="0.55"/><rect x="10" y="3.5" width="3" height="7.5" fill="currentColor" opacity="0.55"/></svg></button>
                    <button class="r-ve-align-btn" data-align="center-v" title="${ctx.currentLang==='zh'?'垂直居中':'Center Vertical'}"><svg viewBox="0 0 14 14" width="14" height="14"><rect x="0" y="6.25" width="14" height="1.5" fill="currentColor"/><rect x="1" y="1" width="3" height="12" fill="currentColor" opacity="0.55"/><rect x="5.5" y="3" width="3" height="8" fill="currentColor" opacity="0.55"/><rect x="10" y="2" width="3" height="10" fill="currentColor" opacity="0.55"/></svg></button>
                    <button class="r-ve-align-btn" data-align="bottom" title="${ctx.currentLang==='zh'?'底部对齐':'Align Bottom'}"><svg viewBox="0 0 14 14" width="14" height="14"><rect x="0" y="12.5" width="14" height="1.5" fill="currentColor"/><rect x="1" y="1.5" width="3" height="9" fill="currentColor" opacity="0.55"/><rect x="5.5" y="5" width="3" height="5.5" fill="currentColor" opacity="0.55"/><rect x="10" y="3" width="3" height="7.5" fill="currentColor" opacity="0.55"/></svg></button>
                    <div class="r-ve-separator"></div>
                    <button class="r-ve-align-btn" data-align="dist-h" title="${ctx.currentLang==='zh'?'水平均匀分布':'Distribute Horizontal'}"><svg viewBox="0 0 14 14" width="14" height="14"><rect x="0" y="0" width="1.5" height="14" fill="currentColor"/><rect x="4.25" y="2" width="2" height="10" fill="currentColor" opacity="0.55"/><rect x="7.75" y="3" width="2" height="8" fill="currentColor" opacity="0.55"/><rect x="12.5" y="0" width="1.5" height="14" fill="currentColor"/></svg></button>
                    <button class="r-ve-align-btn" data-align="dist-v" title="${ctx.currentLang==='zh'?'垂直均匀分布':'Distribute Vertical'}"><svg viewBox="0 0 14 14" width="14" height="14"><rect x="0" y="0" width="14" height="1.5" fill="currentColor"/><rect x="2" y="4.25" width="10" height="2" fill="currentColor" opacity="0.55"/><rect x="3" y="7.75" width="8" height="2" fill="currentColor" opacity="0.55"/><rect x="0" y="12.5" width="14" height="1.5" fill="currentColor"/></svg></button>
                </div>
                <div class="r-ve-toolbar-right">
                    <button class="r-ve-insert-keybar-btn" title="${ctx.currentLang==='zh'?'插入或编辑 Key Bar (色阶条)':'Insert or edit Key Bar'}" style="background:var(--ve-control);color:var(--ve-text);border:1px solid var(--ve-border);border-radius:4px;padding:4px 10px;cursor:pointer;font-size:12px;margin-right:6px;"><i class="fas fa-palette"></i> Key Bar</button>
                    <button class="r-ve-export-unified-btn"><i class="fas fa-file-export"></i> ${ctx.currentLang==='zh'?'导出':'Export'}</button>
                    <button class="r-ve-close-btn"><i class="fas fa-times"></i> ${ctx.currentLang==='zh'?'关闭':'Close'}</button>
                </div>
            </div>
            <div class="r-ve-props-bar">
                <label>${ctx.currentLang==='zh'?'填充':'Fill'}:</label>
                <button type="button" class="r-ve-paint-trigger" data-paint="fill" aria-haspopup="dialog" aria-expanded="false"><span class="r-ve-paint-chip" aria-hidden="true"></span><span aria-hidden="true">▾</span></button>
                <input type="color" class="r-ve-fill" value="#ffffff" hidden />
                <button class="r-ve-none-toggle r-ve-fill-none" title="${ctx.currentLang==='zh'?'无填充':'No fill'}" hidden>∅</button>
                <button class="r-ve-gradient-btn r-ve-fill-gradient-btn" title="${ctx.currentLang==='zh'?'渐变填充':'Gradient Fill'}" hidden>G</button>
                <label>${ctx.currentLang==='zh'?'描边':'Stroke'}:</label>
                <button type="button" class="r-ve-paint-trigger" data-paint="stroke" aria-haspopup="dialog" aria-expanded="false"><span class="r-ve-paint-chip" aria-hidden="true"></span><span aria-hidden="true">▾</span></button>
                <input type="color" class="r-ve-stroke" value="#000000" hidden />
                <button class="r-ve-none-toggle r-ve-stroke-none" title="${ctx.currentLang==='zh'?'无描边':'No stroke'}" hidden>∅</button>
                <button class="r-ve-gradient-btn r-ve-stroke-gradient-btn" title="${ctx.currentLang==='zh'?'渐变描边':'Gradient Stroke'}" hidden>G</button>
                <label>${ctx.currentLang==='zh'?'线宽':'Width'}:</label>
                <input type="number" class="r-ve-stroke-width" value="2" min="0" max="50" step="0.5" style="width:55px;" />
                <label>${ctx.currentLang==='zh'?'透明度':'Opacity'}:</label>
                <input type="number" class="r-ve-opacity" min="0" max="100" step="1" value="100" style="width:55px;" />
                <span style="margin-left:2px; color:var(--ve-muted);">%</span>
                <div class="r-ve-prop-sep"></div>
                <label>${ctx.currentLang==='zh'?'字体':'Font'}:</label>
                <select class="r-ve-fontfamily">
                    <option value="Arial, sans-serif">Arial</option>
                    <option value="'Helvetica Neue', Helvetica, sans-serif">Helvetica</option>
                    <option value="'Times New Roman', Times, serif">Times New Roman</option>
                    <option value="Georgia, serif">Georgia</option>
                    <option value="Verdana, Geneva, sans-serif">Verdana</option>
                    <option value="'Courier New', Courier, monospace">Courier New</option>
                    <option value="Tahoma, Geneva, sans-serif">Tahoma</option>
                    <option value="'Trebuchet MS', Helvetica, sans-serif">Trebuchet MS</option>
                    <option value="'Microsoft YaHei', '微软雅黑', sans-serif">微软雅黑</option>
                    <option value="SimSun, '宋体', serif">宋体</option>
                    <option value="SimHei, '黑体', sans-serif">黑体</option>
                    <option value="KaiTi, '楷体', serif">楷体</option>
                    <option value="FangSong, '仿宋', serif">仿宋</option>
                    <option value="'Noto Sans SC', sans-serif">思源黑体</option>
                    <option value="'Noto Serif SC', serif">思源宋体</option>
                </select>
                <label>${ctx.currentLang==='zh'?'字号':'Size'}:</label>
                <input type="number" class="r-ve-fontsize" value="16" min="6" max="200" style="width:55px;" />
                <button class="r-ve-style-btn r-ve-bold-btn" title="${ctx.currentLang==='zh'?'加粗':'Bold'}"><b>B</b></button>
                <button class="r-ve-style-btn r-ve-italic-btn" title="${ctx.currentLang==='zh'?'斜体':'Italic'}"><i>I</i></button>
                <div class="r-ve-prop-sep"></div>
                <label>${ctx.currentLang==='zh'?'画布':'Canvas'}:</label>
                <input type="number" class="r-ve-canvas-w" value="800" min="50" max="10000" style="width:65px;" title="${ctx.currentLang==='zh'?'画布宽度':'Canvas width'}" />
                <span style="color:var(--ve-muted);">×</span>
                <input type="number" class="r-ve-canvas-h" value="600" min="50" max="10000" style="width:65px;" title="${ctx.currentLang==='zh'?'画布高度':'Canvas height'}" />
                <button type="button" class="r-ve-tool r-ve-artboard-btn" data-tool="artboard" aria-pressed="false" title="${ctx.currentLang==='zh'?'画板工具 (Shift+O)：选中画布后可拖动或调整大小':'Artboard Tool (Shift+O): select to move or resize canvas'}"><svg viewBox="0 0 18 18" width="15" height="15" aria-hidden="true"><path d="M5 1v3H2M13 17v-3h3M4.5 4.5h9v9h-9z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="square" stroke-linejoin="miter"/></svg></button>
            </div>
            <div class="r-ve-canvas-wrap">
                <div class="r-ve-viewport"></div>
            </div>
        </div>
    `;

    document.body.appendChild(overlay);

    // ---- Live mode: position as a floating window instead of full-screen overlay ----
    if (liveMode) {
        const veWindow = overlay.querySelector('.r-ve-window');
        if (windowPosition) {
            veWindow.style.position = 'fixed';
            veWindow.style.left = windowPosition.x + 'px';
            veWindow.style.top = (windowPosition.y || 10) + 'px';
            veWindow.style.width = windowPosition.w + 'px';
            veWindow.style.height = windowPosition.h + 'px';
            veWindow.style.margin = '0';
            veWindow.style.flex = 'none';
            veWindow.style.resize = 'both';
            veWindow.style.overflow = 'hidden';
            if (windowPosition.zIndex) overlay.style.zIndex = windowPosition.zIndex;
        }
    }

    const canvasWrap = overlay.querySelector('.r-ve-canvas-wrap');
    const viewport = overlay.querySelector('.r-ve-viewport');
    const fillInput = overlay.querySelector('.r-ve-fill');
    const strokeInput = overlay.querySelector('.r-ve-stroke');
    const strokeWidthInput = overlay.querySelector('.r-ve-stroke-width');
    const opacityInput = overlay.querySelector('.r-ve-opacity');
    const fontSizeInput = overlay.querySelector('.r-ve-fontsize');
    const fontFamilySelect = overlay.querySelector('.r-ve-fontfamily');
    const fillNoneBtn = overlay.querySelector('.r-ve-fill-none');
    const strokeNoneBtn = overlay.querySelector('.r-ve-stroke-none');
    const boldBtn = overlay.querySelector('.r-ve-bold-btn');
    const italicBtn = overlay.querySelector('.r-ve-italic-btn');
    const canvasWInput = overlay.querySelector('.r-ve-canvas-w');
    const canvasHInput = overlay.querySelector('.r-ve-canvas-h');

    const clampNumber = (v, min, max) => Math.min(max, Math.max(min, v));
    const getOpacityValue = () => {
        const raw = parseFloat(opacityInput.value);
        const pct = Number.isFinite(raw) ? raw : 100;
        const clamped = clampNumber(pct, 0, 100);
        if (clamped !== pct) opacityInput.value = clamped;
        return clamped / 100;
    };
    const setOpacityInputFromValue = (op) => {
        const raw = parseFloat(op);
        if (!Number.isFinite(raw)) { opacityInput.value = 100; return; }
        const pct = clampNumber(Math.round(raw * 100), 0, 100);
        opacityInput.value = pct;
    };

    let currentTool = 'select';
    let imgW = 800, imgH = 600;
    let canvasW = 800, canvasH = 600;
    let documentUnitsPerInch = 96, canvasOriginX = 0, canvasOriginY = 0;
    let scale = 1, panX = 0, panY = 0;
    let selectedEl = null;
    let selectedEls = []; // multi-selection array
    let isDrawing = false, drawStart = null, tempEl = null, drawAxisLock = null;
    let isMarquee = false, marqueeStartPt = null, marqueeRect = null;
    let marqueeBoundsCache = null, marqueeCandidates = null;
    let fillIsNone = false, strokeIsNone = false;
    let paintSwatches = null;
    let gradientEditor = null;
    // Full SVG source text for undo (lightweight: just the raw string, not DOM)
    let svgSourceText = '';
    let documentReady = false, lastDocumentSnapshot = '';
    const history = new TextHistory(30);
    let textHitIndex = null;
    let strokeHitIndex = null;
    // The actual embedded SVG element (loaded from file)
    let liveSvg = null;
    // An overlay SVG for drawing new shapes + selection box
    let drawSvg = null;
    const artboardBtn = overlay.querySelector('.r-ve-artboard-btn');
    let hoverHighlightLayer = null;
    let selectionHighlightLayer = null;
    let textRangeHighlightLayer = null;
    let artboardOverlayLayer = null;
    let activeTextRangeSelection = null;
    let hoveredEl = null;
    let selectedScreenGeometryCache = null;
    let artboardDrag = null;
    let selBox = null;
    let resizeHandle = null; // legacy reference; edge hit-testing is geometry based
    let rotHandles = []; // legacy reference; corner hit-testing is geometry based
    const rotCursorUrl = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='28' height='28' viewBox='0 0 28 28'%3E%3Cpath d='M14 4V1L9 6l5 5V7a8 8 0 1 1-8 8H3a11 11 0 1 0 11-11z' fill='%23ffffff' stroke='%23222222' stroke-width='1.4' paint-order='stroke'/%3E%3C/svg%3E") 14 14, crosshair`;
    // White background rect (SVG rect inside liveSvg, managed by Artboard tool)
    let bgRect = null;
    // Context menu element
    let ctxMenu = null;

    // ===== ARCHITECTURE =====
    // The editor uses TWO layers:
    //  1) liveSvg — the imported SVG from file, rendered as-is (preserves all original structure)
    //  2) drawSvg — transparent overlay SVG for drawing new shapes, selection box
    // This avoids polluting the original SVG DOM and keeps rendering fast.

    function initViewport() {
        viewport.style.cssText = 'position:absolute;transform-origin:0 0;overflow:visible;';
        viewport.innerHTML = '';

        // Create draw overlay
        drawSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        drawSvg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
        drawSvg.style.cssText = 'position:absolute;top:0;left:0;width:100%;height:100%;pointer-events:none;overflow:visible;';
        drawSvg.setAttribute('overflow', 'visible');
        hoverHighlightLayer = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        hoverHighlightLayer.setAttribute('class', 've-hover-highlights');
        hoverHighlightLayer.setAttribute('pointer-events', 'none');
        drawSvg.appendChild(hoverHighlightLayer);
        selectionHighlightLayer = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        selectionHighlightLayer.setAttribute('class', 've-selection-highlights');
        selectionHighlightLayer.setAttribute('pointer-events', 'none');
        drawSvg.appendChild(selectionHighlightLayer);
        textRangeHighlightLayer = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        textRangeHighlightLayer.setAttribute('class', 've-text-range-highlights');
        textRangeHighlightLayer.setAttribute('pointer-events', 'none');
        drawSvg.appendChild(textRangeHighlightLayer);
        artboardOverlayLayer = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        artboardOverlayLayer.setAttribute('class', 've-artboard-overlay');
        artboardOverlayLayer.setAttribute('pointer-events', 'none');
        drawSvg.appendChild(artboardOverlayLayer);
        // Selection box inside draw overlay
        selBox = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        selBox.setAttribute('fill', 'none');
        // Retain local bounds for transform calculations. The visible frame
        // and controls are drawn in screen coordinates by the selection layer.
        selBox.setAttribute('stroke', 'none');
        selBox.setAttribute('visibility', 'hidden');
        drawSvg.appendChild(selBox);

        // Visible controls live in selectionHighlightLayer and share the
        // same screen-space geometry as pointer hit testing.
        resizeHandle = null;
        rotHandles = [];

        // Marquee selection rectangle
        marqueeRect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        marqueeRect.setAttribute('fill', 'rgba(66,165,245,0.1)');
        marqueeRect.setAttribute('stroke', '#42a5f5');
        marqueeRect.setAttribute('stroke-width', '1');
        marqueeRect.setAttribute('stroke-dasharray', '4,4');
        marqueeRect.setAttribute('visibility', 'hidden');
        marqueeRect.setAttribute('pointer-events', 'none');
        drawSvg.appendChild(marqueeRect);
    }
    initViewport();

    function applyTransform() {
        viewport.style.transform = `translate(${panX}px, ${panY}px) scale(${scale})`;
        overlay.querySelector('.r-ve-inline-editor')?._syncPosition?.();
        // The viewport zoom is a CSS transform (outside the SVG CTM), so redraw
        // the highlight with an inverse width to keep it constant on screen.
        if (selectionHighlightLayer && selectedEls.length && liveSvg) refreshSelectionHighlights();
        if (hoverHighlightLayer && hoveredEl && liveSvg) refreshHoverHighlight();
        if (artboardOverlayLayer && currentTool === 'artboard' && liveSvg) refreshArtboardOverlay();
        editorTools?.viewChanged();
    }

    function updateArtboard(x, y, w, h, opts = {}) {
        const nextX = Number.isFinite(x) ? x : canvasOriginX;
        const nextY = Number.isFinite(y) ? y : canvasOriginY;
        const nextW = clampNumber(Number.isFinite(w) && w > 0 ? w : canvasW, 50, 10000);
        const nextH = clampNumber(Number.isFinite(h) && h > 0 ? h : canvasH, 50, 10000);
        if (opts.keepArtworkOnScreen) {
            panX += (nextX - canvasOriginX) * scale;
            panY += (nextY - canvasOriginY) * scale;
        }
        canvasOriginX = nextX;
        canvasOriginY = nextY;
        canvasW = nextW;
        canvasH = nextH;
        if (bgRect) {
            bgRect.removeAttribute('transform');
            bgRect.setAttribute('x', nextX);
            bgRect.setAttribute('y', nextY);
            bgRect.setAttribute('width', nextW);
            bgRect.setAttribute('height', nextH);
        }
        viewport.style.width = nextW + 'px';
        viewport.style.height = nextH + 'px';
        if (opts.keepArtworkOnScreen || opts.applyViewportTransform) {
            viewport.style.transform = `translate(${panX}px, ${panY}px) scale(${scale})`;
            overlay.querySelector('.r-ve-inline-editor')?._syncPosition?.();
        }
        if (liveSvg) {
            liveSvg.setAttribute('width', nextW); liveSvg.setAttribute('height', nextH);
            liveSvg.style.width = nextW + 'px'; liveSvg.style.height = nextH + 'px';
            liveSvg.setAttribute('viewBox', `${nextX} ${nextY} ${nextW} ${nextH}`);
            liveSvg.setAttribute('overflow', 'visible');
            liveSvg.style.overflow = 'visible';
        }
        if (drawSvg) {
            drawSvg.setAttribute('viewBox', `${nextX} ${nextY} ${nextW} ${nextH}`);
            drawSvg.setAttribute('width', nextW); drawSvg.setAttribute('height', nextH);
            drawSvg.setAttribute('overflow', 'visible');
            drawSvg.style.overflow = 'visible';
        }
        if (canvasWInput) canvasWInput.value = Math.round(nextW);
        if (canvasHInput) canvasHInput.value = Math.round(nextH);
        if (currentTool === 'artboard') refreshArtboardOverlay();
        editorTools?.viewChanged();
    }

    function updateCanvasSize(w, h) {
        updateArtboard(canvasOriginX, canvasOriginY, w, h);
    }

    function getSvgTextContent(textEl) {
        if (!textEl) return '';
        const stored = textEl.getAttribute('data-ve-text-content');
        if (stored !== null) {
            try { return decodeURIComponent(stored); } catch (_) {}
        }
        if (textEl.getAttribute('data-ve-multiline') === 'true') {
            const lineSpans = Array.from(textEl.children).filter(child => child.tagName?.toLowerCase() === 'tspan');
            if (lineSpans.length) return lineSpans.map(span => span.textContent === '\u00a0' ? '' : span.textContent).join('\n');
        }
        return textEl.textContent || '';
    }

    function getSvgTextOrigin(textEl) {
        const firstNumber = value => {
            const parsed = parseFloat(String(value ?? '').trim().split(/[\s,]+/)[0]);
            return Number.isFinite(parsed) ? parsed : null;
        };
        const firstTspan = textEl?.querySelector(':scope > tspan');
        let x = firstNumber(textEl?.getAttribute('x'));
        let y = firstNumber(textEl?.getAttribute('y'));
        if (x === null) x = firstNumber(firstTspan?.getAttribute('x'));
        if (y === null) y = firstNumber(firstTspan?.getAttribute('y'));
        if (x === null || y === null) {
            try {
                const box = textEl.getBBox();
                const anchor = textEl.getAttribute('text-anchor') || getComputedStyle(textEl).textAnchor || 'start';
                if (x === null) x = anchor === 'end' ? box.x + box.width : anchor === 'middle' ? box.x + box.width / 2 : box.x;
                if (y === null) y = box.y + box.height;
            } catch (_) {}
        }
        return { x: x ?? 0, y: y ?? 0 };
    }

    const richTextStyleKeys = ['fontFamily', 'fontSize', 'fill', 'fontWeight', 'fontStyle', 'baselineShift'];

    function normalizeRichTextRuns(runs, textLength) {
        if (!Array.isArray(runs) || textLength <= 0) return [];
        const normalized = [];
        runs.forEach(run => {
            const start = Math.max(0, Math.min(textLength, Math.floor(Number(run?.start) || 0)));
            const end = Math.max(start, Math.min(textLength, Math.floor(Number(run?.end) || 0)));
            const style = {};
            richTextStyleKeys.forEach(key => {
                if (run?.style?.[key] !== undefined && run.style[key] !== null && run.style[key] !== '') style[key] = run.style[key];
            });
            if (end > start && Object.keys(style).length) normalized.push({ start, end, style });
        });
        return normalized;
    }

    function getSvgRichTextRuns(textEl, text = getSvgTextContent(textEl)) {
        const encoded = textEl?.getAttribute('data-ve-rich-runs');
        if (!encoded) return [];
        try { return normalizeRichTextRuns(JSON.parse(decodeURIComponent(encoded)), text.length); }
        catch (_) { return []; }
    }

    function expandRichTextStyles(runs, length) {
        const styles = Array.from({ length }, () => ({}));
        normalizeRichTextRuns(runs, length).forEach(run => {
            for (let i = run.start; i < run.end; i++) styles[i] = { ...styles[i], ...run.style };
        });
        return styles;
    }

    function compressRichTextStyles(styles) {
        const runs = [];
        let start = 0;
        let previous = null;
        const signature = style => JSON.stringify(richTextStyleKeys.reduce((out, key) => {
            if (style?.[key] !== undefined && style[key] !== null && style[key] !== '') out[key] = style[key];
            return out;
        }, {}));
        for (let i = 0; i <= styles.length; i++) {
            const current = i < styles.length ? signature(styles[i]) : null;
            if (i === 0) previous = current;
            if (current !== previous) {
                const style = previous ? JSON.parse(previous) : {};
                if (i > start && Object.keys(style).length) runs.push({ start, end: i, style });
                start = i;
                previous = current;
            }
        }
        return runs;
    }

    function reconcileRichTextRuns(runs, oldText, newText) {
        if (oldText === newText) return normalizeRichTextRuns(runs, newText.length);
        let prefix = 0;
        while (prefix < oldText.length && prefix < newText.length && oldText[prefix] === newText[prefix]) prefix++;
        let suffix = 0;
        while (suffix < oldText.length - prefix && suffix < newText.length - prefix &&
            oldText[oldText.length - 1 - suffix] === newText[newText.length - 1 - suffix]) suffix++;
        const oldStyles = expandRichTextStyles(runs, oldText.length);
        const insertedLength = newText.length - prefix - suffix;
        const inherited = oldStyles[Math.max(0, prefix - 1)] || oldStyles[prefix] || {};
        const nextStyles = [
            ...oldStyles.slice(0, prefix),
            ...Array.from({ length: Math.max(0, insertedLength) }, () => ({ ...inherited })),
            ...oldStyles.slice(oldText.length - suffix)
        ];
        return compressRichTextStyles(nextStyles.slice(0, newText.length));
    }

    function applyRichTextStyle(runs, textLength, start, end, patch) {
        const from = Math.max(0, Math.min(textLength, Math.floor(start)));
        const to = Math.max(from, Math.min(textLength, Math.floor(end)));
        if (to <= from) return normalizeRichTextRuns(runs, textLength);
        const styles = expandRichTextStyles(runs, textLength);
        for (let i = from; i < to; i++) styles[i] = { ...styles[i], ...patch };
        return compressRichTextStyles(styles);
    }

    function setSvgTextContent(textEl, value, lineHeight = 1.2, richRuns = null) {
        if (!textEl) return;
        const ns = 'http://www.w3.org/2000/svg';
        const normalized = String(value ?? '').replace(/\r\n?/g, '\n');
        const lines = normalized.split('\n');
        const origin = getSvgTextOrigin(textEl);
        const safeLineHeight = Number.isFinite(Number(lineHeight)) ? Math.max(0.5, Math.min(5, Number(lineHeight))) : 1.2;
        const normalizedRuns = normalizeRichTextRuns(richRuns, normalized.length);
        const charStyles = expandRichTextStyles(normalizedRuns, normalized.length);
        const baseFontSize = parseFloat(getComputedStyle(textEl).fontSize || textEl.getAttribute('font-size') || textEl.style.fontSize) || 16;

        textEl.removeAttribute('textLength');
        textEl.removeAttribute('lengthAdjust');
        textEl.replaceChildren();
        textEl.setAttribute('x', origin.x);
        textEl.setAttribute('y', origin.y);
        textEl.setAttribute('data-ve-text-content', encodeURIComponent(normalized));
        textEl.setAttribute('data-ve-line-height', safeLineHeight);
        textEl.setAttribute('data-ve-multiline', lines.length > 1 ? 'true' : 'false');
        textEl.setAttribute('xml:space', 'preserve');
        textEl.style.whiteSpace = 'pre';
        if (normalizedRuns.length) textEl.setAttribute('data-ve-rich-runs', encodeURIComponent(JSON.stringify(normalizedRuns)));
        else textEl.removeAttribute('data-ve-rich-runs');

        let absoluteIndex = 0;
        lines.forEach((line, lineIndex) => {
            const appendSegment = (segmentText, style, isLineStart, segmentOffset = 0) => {
                const span = document.createElementNS(ns, 'tspan');
                span.setAttribute('data-ve-char-start', absoluteIndex + segmentOffset);
                span.setAttribute('data-ve-char-end', absoluteIndex + segmentOffset + segmentText.length);
                if (isLineStart) {
                    span.setAttribute('x', origin.x);
                    // Use parent-text user units, not em on this run: a large
                    // first character must not also enlarge the paragraph's
                    // baseline spacing.
                    span.setAttribute('dy', lineIndex === 0 ? '0' : String(safeLineHeight * baseFontSize));
                    span.setAttribute('data-ve-line-start', 'true');
                }
                if (style?.fontFamily) span.setAttribute('font-family', style.fontFamily);
                if (style?.fontSize) span.setAttribute('font-size', style.fontSize);
                if (style?.fill) span.setAttribute('fill', style.fill);
                if (style?.fontWeight) span.setAttribute('font-weight', style.fontWeight);
                if (style?.fontStyle) span.setAttribute('font-style', style.fontStyle);
                if (style?.baselineShift !== undefined) span.setAttribute('baseline-shift', style.baselineShift);
                span.textContent = segmentText || '\u00a0';
                textEl.appendChild(span);
            };
            if (!line.length) {
                appendSegment('\u00a0', {}, true, 0);
            } else {
                let segmentStart = 0;
                let previousSignature = JSON.stringify(charStyles[absoluteIndex] || {});
                for (let offset = 1; offset <= line.length; offset++) {
                    const signature = offset < line.length ? JSON.stringify(charStyles[absoluteIndex + offset] || {}) : null;
                    if (signature !== previousSignature) {
                        appendSegment(line.slice(segmentStart, offset), JSON.parse(previousSignature), segmentStart === 0, segmentStart);
                        segmentStart = offset;
                        previousSignature = signature;
                    }
                }
            }
            absoluteIndex += line.length + (lineIndex < lines.length - 1 ? 1 : 0);
        });
    }

    function startInlineTextEdit(svgPt, existingTextEl) {
        if (existingTextEl && isElementLocked(existingTextEl)) return;
        overlay.querySelectorAll('.r-ve-inline-editor').forEach(e => {
            if (typeof e._commit === 'function') e._commit();
            else e.remove();
        });
        const fs = existingTextEl ? (parseFloat(existingTextEl.getAttribute('font-size') || existingTextEl.style.fontSize) || 16) : (parseFloat(fontSizeInput.value) || 16);
        const ff = existingTextEl ? (existingTextEl.getAttribute('font-family') || fontFamilySelect.value) : fontFamilySelect.value;
        const computedTextStyle = existingTextEl ? getComputedStyle(existingTextEl) : null;
        const textColor = existingTextEl
            ? (existingTextEl.getAttribute('fill') || existingTextEl.style.fill || computedTextStyle?.fill || '#000000')
            : (fillIsNone ? (strokeIsNone ? '#000000' : strokeInput.value) : fillInput.value);
        const originalStyleVisibility = existingTextEl?.style.visibility || '';
        const textAnchor = existingTextEl
            ? (existingTextEl.getAttribute('text-anchor') || computedTextStyle?.textAnchor || 'start')
            : 'start';
        const originalTextContent = existingTextEl ? getSvgTextContent(existingTextEl) : '';
        const originalRichRuns = existingTextEl ? getSvgRichTextRuns(existingTextEl, originalTextContent) : [];

        const editorWrap = document.createElement('div');
        editorWrap.className = 'r-ve-inline-editor';
        editorWrap.style.cssText = 'position:fixed;left:0;top:0;z-index:70000;transform-origin:0 0;overflow:visible;';

        const ta = document.createElement('textarea');
        ta.value = existingTextEl ? getSvgTextContent(existingTextEl) : '';
        ta.className = 'r-ve-inline-editor-input';
        ta.placeholder = ctx.currentLang === 'zh' ? '输入文本…' : 'Type text…';
        editorWrap.appendChild(ta);

        let textBBox = null;
        let textAnchorX = svgPt.x;
        let caretIndex = ta.value.length;
        if (existingTextEl) {
            try {
                textBBox = existingTextEl.getBBox();
                textAnchorX = textAnchor === 'end'
                    ? textBBox.x + textBBox.width
                    : textAnchor === 'middle'
                        ? textBBox.x + textBBox.width / 2
                        : textBBox.x;
                const textMatrix = getMatrixInLiveSvg(existingTextEl);
                if (textMatrix) {
                    const localPoint = textMatrix.inverse().transformPoint(new DOMPoint(svgPt.x, svgPt.y));
                    const relativeX = Math.max(0, Math.min(textBBox.width, localPoint.x - textBBox.x));
                    const probe = document.createElement('canvas').getContext('2d');
                    const fontStyle = computedTextStyle?.fontStyle || 'normal';
                    const fontWeight = computedTextStyle?.fontWeight || 'normal';
                    probe.font = `${fontStyle} ${fontWeight} ${fs}px ${ff}`;
                    const measuredWidth = Math.max(0.001, probe.measureText(ta.value).width);
                    const targetWidth = relativeX * measuredWidth / Math.max(0.001, textBBox.width);
                    let bestDistance = Infinity;
                    for (let i = 0; i <= ta.value.length; i++) {
                        const distance = Math.abs(probe.measureText(ta.value.slice(0, i)).width - targetWidth);
                        if (distance < bestDistance) { bestDistance = distance; caretIndex = i; }
                    }
                }
            } catch (_) {}
        }

        function measureInlineTextWidth(value) {
            const measureLines = String(value ?? '').split(/\r?\n/);
            const probe = document.createElement('canvas').getContext('2d');
            probe.font = `${computedTextStyle?.fontStyle || 'normal'} ${computedTextStyle?.fontWeight || 'normal'} ${fs}px ${ff}`;
            const letterSpacing = parseFloat(computedTextStyle?.letterSpacing);
            const measureLine = line => {
                const measureText = line || '\u200b';
                if (existingTextEl?.parentNode) {
                    let probeText = null;
                    try {
                        probeText = existingTextEl.cloneNode(false);
                        probeText.removeAttribute('id');
                        probeText.removeAttribute('transform');
                        probeText.removeAttribute('x');
                        probeText.removeAttribute('y');
                        // Imported plotting SVGs often fix label width with
                        // textLength/lengthAdjust. Natural-width measurement must
                        // not inherit that old constraint after content changes.
                        probeText.removeAttribute('textLength');
                        probeText.removeAttribute('lengthAdjust');
                        probeText.setAttribute('x', '0');
                        probeText.setAttribute('y', '0');
                        probeText.setAttribute('text-anchor', 'start');
                        probeText.setAttribute('visibility', 'hidden');
                        probeText.setAttribute('pointer-events', 'none');
                        probeText.setAttribute('xml:space', 'preserve');
                        probeText.textContent = measureText;
                        existingTextEl.parentNode.appendChild(probeText);
                        const measured = probeText.getComputedTextLength?.() || probeText.getBBox().width;
                        if (Number.isFinite(measured) && measured > 0) return measured;
                    } catch (_) {
                    } finally {
                        probeText?.remove();
                    }
                }
                let measured = probe.measureText(measureText).width;
                if (Number.isFinite(letterSpacing) && measureText.length > 1) measured += letterSpacing * (measureText.length - 1);
                return measured;
            };
            return Math.max(fs * 0.18, ...measureLines.map(measureLine));
        }

        const storedLineHeight = parseFloat(existingTextEl?.getAttribute('data-ve-line-height'));
        const computedLineHeight = parseFloat(computedTextStyle?.lineHeight);
        const lineHeightRatio = Number.isFinite(storedLineHeight)
            ? storedLineHeight
            : Number.isFinite(computedLineHeight) && fs > 0
                ? computedLineHeight / fs
                : 1.2;

        function syncInlineEditorSize() {
            const measuredWidth = Math.max(fs * 0.18, measureInlineTextWidth(ta.value));
            const lineCount = Math.max(1, ta.value.split(/\r?\n/).length);
            const editorHeight = Math.max(fs * lineHeightRatio, lineCount * fs * lineHeightRatio);
            if (existingTextEl) {
                const left = textAnchor === 'end'
                    ? textAnchorX - measuredWidth
                    : textAnchor === 'middle'
                        ? textAnchorX - measuredWidth / 2
                        : textAnchorX;
                ta.style.left = `${left}px`;
                ta.style.width = `${measuredWidth}px`;
                ta.style.height = `${editorHeight}px`;
            } else {
                ta.style.width = `${Math.max(2, measuredWidth * scale)}px`;
                ta.style.height = `${Math.max(20, editorHeight * scale)}px`;
            }
        }

        function syncEditorGeometry() {
            if (existingTextEl && liveSvg.contains(existingTextEl)) {
                try {
                    textBBox = existingTextEl.getBBox();
                    const ctm = existingTextEl.getScreenCTM();
                    if (!ctm) return;
                    const sx = Math.max(0.0001, Math.hypot(ctm.a, ctm.b));
                    const borderX = 1.5 / sx;
                    const minHeight = Math.max(textBBox.height, fs * lineHeightRatio);
                    editorWrap.style.transform = `matrix(${ctm.a},${ctm.b},${ctm.c},${ctm.d},${ctm.e},${ctm.f})`;
                    ta.style.cssText = `position:absolute;left:${textBBox.x}px;top:${textBBox.y}px;width:${Math.max(fs * 0.18, textBBox.width)}px;height:${minHeight}px;box-sizing:border-box;margin:0;padding:0;border:0;outline:${borderX}px solid #42a5f5;outline-offset:${borderX}px;border-radius:0;resize:none;overflow:hidden;white-space:pre;background:rgba(255,255,255,0.04);color:${textColor};caret-color:#1976d2;font-family:${ff};font-size:${fs}px;font-weight:${computedTextStyle?.fontWeight || 'normal'};font-style:${computedTextStyle?.fontStyle || 'normal'};letter-spacing:${computedTextStyle?.letterSpacing || 'normal'};line-height:${fs * lineHeightRatio}px;text-align:${textAnchor === 'end' ? 'right' : textAnchor === 'middle' ? 'center' : 'left'};box-shadow:none;appearance:none;-webkit-appearance:none;`;
                    syncInlineEditorSize();
                } catch (_) {}
                return;
            }

            const vpRect = viewport.getBoundingClientRect();
            const scrX = vpRect.left + svgPt.x * scale;
            const scrY = vpRect.top + svgPt.y * scale;
            editorWrap.style.transform = `translate(${scrX}px,${scrY - fs * scale}px)`;
            ta.style.cssText = `width:${Math.max(2, fs * 0.18 * scale)}px;height:${Math.max(20, fs * lineHeightRatio * scale)}px;box-sizing:border-box;margin:0;padding:0;border:0;outline:1.5px solid #42a5f5;resize:none;overflow:hidden;background:transparent;color:${textColor};caret-color:${textColor};font-family:${ff};font-size:${Math.max(1, fs * scale)}px;line-height:${lineHeightRatio};`;
            syncInlineEditorSize();
        }
        editorWrap._syncPosition = syncEditorGeometry;
        syncEditorGeometry();

        if (existingTextEl) {
            existingTextEl.style.visibility = 'hidden';
            if (selectionHighlightLayer) selectionHighlightLayer.style.visibility = 'hidden';
        }
        // Inline text editing owns the pointer while active; clear any
        // resize/rotate cursor lock left by the preceding selection hover.
        setCanvasInteractionCursor(null);
        // Prevent all mouse events on editor from propagating to canvasWrap/overlay (avoid closing)
        editorWrap.addEventListener('mousedown', (ev) => ev.stopPropagation());
        editorWrap.addEventListener('mouseup', (ev) => ev.stopPropagation());
        editorWrap.addEventListener('click', (ev) => ev.stopPropagation());
        editorWrap.addEventListener('dblclick', (ev) => ev.stopPropagation());
        editorWrap.addEventListener('selectstart', (ev) => ev.stopPropagation());
        ta.setAttribute('spellcheck', 'false');
        ta.setAttribute('draggable', 'false');
        overlay.appendChild(editorWrap);
        requestAnimationFrame(() => {
            ta.focus();
            ta.setSelectionRange(caretIndex, caretIndex);
        });

        let done = false;
        function restoreOriginalTextVisibility() {
            if (!existingTextEl) return;
            if (originalStyleVisibility) existingTextEl.style.visibility = originalStyleVisibility;
            else existingTextEl.style.removeProperty('visibility');
            if (selectionHighlightLayer) selectionHighlightLayer.style.removeProperty('visibility');
        }
        function finish(commitChanges) {
            if (done) return; done = true;
            const text = ta.value.replace(/\r\n?/g, '\n');
            restoreOriginalTextVisibility();
            if (commitChanges && (existingTextEl || text)) {
                const ns = 'http://www.w3.org/2000/svg';
                if (existingTextEl) {
                    // Release the source SVG's fixed text width before replacing
                    // its content. Otherwise the browser stretches or compresses
                    // every new string back into the original textLength.
                    existingTextEl.removeAttribute('textLength');
                    existingTextEl.removeAttribute('lengthAdjust');
                    existingTextEl.querySelectorAll('tspan').forEach(ts => {
                        ts.removeAttribute('textLength');
                        ts.removeAttribute('lengthAdjust');
                    });
                    const updatedRichRuns = reconcileRichTextRuns(originalRichRuns, originalTextContent, text);
                    setSvgTextContent(existingTextEl, text, lineHeightRatio, updatedRichRuns);
                    existingTextEl.setAttribute('font-family', fontFamilySelect.value);
                    existingTextEl.setAttribute('font-size', fontSizeInput.value);
                    if (boldBtn.classList.contains('active')) existingTextEl.setAttribute('font-weight', 'bold');
                    else existingTextEl.removeAttribute('font-weight');
                    if (italicBtn.classList.contains('active')) existingTextEl.setAttribute('font-style', 'italic');
                    else existingTextEl.removeAttribute('font-style');
                } else {
                    const tel = document.createElementNS(ns, 'text');
                    tel.setAttribute('x', svgPt.x); tel.setAttribute('y', svgPt.y);
                    tel.setAttribute('fill', fillIsNone ? (strokeIsNone ? '#000000' : strokeInput.value) : fillInput.value);
                    tel.setAttribute('font-size', fontSizeInput.value);
                    tel.setAttribute('font-family', fontFamilySelect.value);
                    tel.setAttribute('opacity', getOpacityValue());
                    if (boldBtn.classList.contains('active')) tel.setAttribute('font-weight', 'bold');
                    if (italicBtn.classList.contains('active')) tel.setAttribute('font-style', 'italic');
                    tel.style.pointerEvents = 'auto';
                    tel.style.cursor = 'pointer';
                    setSvgTextContent(tel, text, lineHeightRatio);
                    liveSvg.appendChild(tel);
                    selectElement(tel); // select newly created text
                }
                saveState();
                if (existingTextEl) selectElement(existingTextEl);
            }
            editorWrap.remove();
        }
        editorWrap._commit = () => finish(true);
        ta.addEventListener('keydown', (ev) => {
            ev.stopPropagation();
            if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); finish(true); }
            if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
        });
        ta.addEventListener('input', () => {
            syncInlineEditorSize();
        });
        ta.addEventListener('blur', () => setTimeout(() => finish(true), 80));
    }

    function zoomFit() {
        const ww = canvasWrap.clientWidth || canvasWrap.offsetWidth || 800;
        const wh = canvasWrap.clientHeight || canvasWrap.offsetHeight || 600;
        // Prevent NaN/0 scale when container not yet laid out
        if (ww < 10 || wh < 10 || imgW < 1 || imgH < 1) {
            scale = 1;
            panX = 0;
            panY = 0;
        } else {
            scale = Math.min(ww / imgW, wh / imgH, 2) * 0.92;
            panX = (ww - imgW * scale) / 2;
            panY = (wh - imgH * scale) / 2;
        }
        applyTransform();
    }

    // ===== LOAD SVG =====
    if (initialSvgText) {
        // Live mode: use provided SVG text directly
        svgSourceText = initialSvgText;
        renderSvgFromText(initialSvgText);
        saveState();
        // Delay zoomFit to ensure container is laid out
        requestAnimationFrame(() => {
            if (editorEvents.signal.aborted) return;
            zoomFit();
            rlog(ctx.currentLang==='zh' ? '✅ SVG 矢量图已加载（实时渲染模式）' : '✅ SVG loaded (live rendering mode)');
        });
    } else if (isSvgFile) {
        fetch(imgUrl, {signal: editorEvents.signal}).then(r => r.text()).then(text => {
            if (editorEvents.signal.aborted) return;
            svgSourceText = text;
            renderSvgFromText(text);
            saveState();
            rlog(ctx.currentLang==='zh' ? '✅ SVG 矢量图已加载，点击元素即可选择编辑' : '✅ SVG loaded — click elements to select and edit');
        }).catch(e => { if (!editorEvents.signal.aborted) rlog('[ERROR] ' + e); });
    } else {
        // Non-SVG: load as raster
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => {
            if (editorEvents.signal.aborted) return;
            imgW = img.naturalWidth || 800;
            imgH = img.naturalHeight || 600;
            const rasterSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            rasterSvg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
            rasterSvg.setAttribute('viewBox', `0 0 ${imgW} ${imgH}`);
            rasterSvg.setAttribute('width', imgW); rasterSvg.setAttribute('height', imgH);
            rasterSvg.setAttribute('overflow', 'visible');
            rasterSvg.style.cssText = `width:${imgW}px;height:${imgH}px;display:block;overflow:visible;`;
            const bgImg = document.createElementNS('http://www.w3.org/2000/svg', 'image');
            bgImg.setAttribute('href', img.src);
            bgImg.setAttribute('width', imgW); bgImg.setAttribute('height', imgH);
            rasterSvg.appendChild(bgImg);
            liveSvg = rasterSvg;
            canvasW = imgW; canvasH = imgH;
            if (canvasWInput) { canvasWInput.value = Math.round(imgW); canvasHInput.value = Math.round(imgH); }
            viewport.innerHTML = '';
            bgRect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
            bgRect.setAttribute('x', '0'); bgRect.setAttribute('y', '0');
            bgRect.setAttribute('width', canvasW); bgRect.setAttribute('height', canvasH);
            bgRect.setAttribute('fill', '#ffffff');
            bgRect.setAttribute('data-role', 'background');
            rasterSvg.insertBefore(bgRect, rasterSvg.firstChild);
            viewport.appendChild(liveSvg);
            drawSvg.setAttribute('viewBox', `0 0 ${imgW} ${imgH}`);
            drawSvg.setAttribute('width', imgW); drawSvg.setAttribute('height', imgH);
            drawSvg.setAttribute('overflow', 'visible');
            viewport.appendChild(drawSvg);
            viewport.style.width = canvasW + 'px'; viewport.style.height = canvasH + 'px';
            zoomFit();
            svgSourceText = new XMLSerializer().serializeToString(rasterSvg);
            saveState();
        };
        img.onerror=()=>{if(!editorEvents.signal.aborted)editorTools?.notify(ctx.currentLang==='zh'?'原图加载失败，请检查文件后重新打开。':'The original image could not be loaded. Check the file and reopen it.');};
        // Keep original bytes in the SVG: external images are blocked when
        // an SVG blob is used as an Image source or printed in the PDF sandbox.
        require('./vector-export').imageDataUrl(imgUrl,editorEvents.signal).then(data=>{
            if(!editorEvents.signal.aborted)img.src=data;
        }).catch(error=>{if(!editorEvents.signal.aborted)editorTools?.notify((ctx.currentLang==='zh'?'原图加载失败：':'Image loading failed: ')+error.message);});
    }

    function isPureWhiteColor(val) {
        if (!val) return false;
        const raw = String(val).trim().toLowerCase();
        const compact = raw.replace(/\s+/g, '');
        if (compact === '#fff' || compact === '#ffffff' || compact === '#ffffffff' || compact === 'white' ||
            compact === 'rgb(255,255,255)' || compact === 'rgb(100%,100%,100%)' ||
            compact === 'rgba(255,255,255,1)' || compact === 'rgba(100%,100%,100%,1)') return true;
        const m = raw.match(/^rgba?\(\s*([\d.]+%?)\s*[,\s]\s*([\d.]+%?)\s*[,\s]\s*([\d.]+%?)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/);
        if (!m) return false;
        const isMax = ch => ch.endsWith('%') ? parseFloat(ch) >= 99.9 : parseFloat(ch) >= 254.9;
        if (!isMax(m[1]) || !isMax(m[2]) || !isMax(m[3])) return false;
        if (m[4] !== undefined) {
            const a = m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
            if (!Number.isFinite(a) || a < 0.999) return false;
        }
        return true;
    }

    function parseSvgLengthOrPct(val, basis) {
        if (val === null || val === undefined || val === '') return 0;
        const s = String(val).trim();
        if (s.endsWith('%')) {
            const pct = parseFloat(s);
            return Number.isFinite(pct) ? (pct / 100) * basis : NaN;
        }
        const n = parseFloat(s);
        if (!Number.isFinite(n)) return NaN;
        if (s.endsWith('pt')) return n * 1.333;
        return n;
    }

    function parsePureTransformList(str) {
        let m = [1, 0, 0, 1, 0, 0];
        if (!str) return m;
        const mul = (a, b) => [
            a[0] * b[0] + a[2] * b[1],
            a[1] * b[0] + a[3] * b[1],
            a[0] * b[2] + a[2] * b[3],
            a[1] * b[2] + a[3] * b[3],
            a[0] * b[4] + a[2] * b[5] + a[4],
            a[1] * b[4] + a[3] * b[5] + a[5]
        ];
        const re = /([a-zA-Z]+)\s*\(([^)]*)\)/g;
        let match;
        while ((match = re.exec(str)) !== null) {
            const fn = match[1].toLowerCase();
            const args = (match[2].match(/[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g) || []).map(Number);
            if (fn === 'translate' && args.length >= 1) {
                m = mul(m, [1, 0, 0, 1, args[0] || 0, args[1] || 0]);
            } else if (fn === 'scale' && args.length >= 1) {
                const sx = args[0], sy = args.length >= 2 ? args[1] : sx;
                m = mul(m, [sx, 0, 0, sy, 0, 0]);
            } else if (fn === 'matrix' && args.length === 6) {
                m = mul(m, args);
            } else {
                return null;
            }
        }
        return m;
    }

    function extractClosedRectFromPoints(rawPts) {
        if (rawPts.length < 4) return null;
        const pts = [];
        for (const p of rawPts) {
            const prev = pts[pts.length - 1];
            if (!prev || Math.abs(p.x - prev.x) > 0.5 || Math.abs(p.y - prev.y) > 0.5) pts.push(p);
        }
        if (pts.length >= 2 && Math.abs(pts[pts.length - 1].x - pts[0].x) <= 0.5 && Math.abs(pts[pts.length - 1].y - pts[0].y) <= 0.5) {
            pts.pop();
        }
        if (pts.length < 4) return null;
        // Collapse collinear intermediate vertices along axis-aligned edges
        const corners = [];
        for (let i = 0; i < pts.length; i++) {
            const prev = pts[(i - 1 + pts.length) % pts.length];
            const cur = pts[i];
            const next = pts[(i + 1) % pts.length];
            const sameX = Math.abs(prev.x - cur.x) <= 0.5 && Math.abs(cur.x - next.x) <= 0.5;
            const sameY = Math.abs(prev.y - cur.y) <= 0.5 && Math.abs(cur.y - next.y) <= 0.5;
            if (!sameX && !sameY) corners.push(cur);
        }
        if (corners.length !== 4) return null;
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (let i = 0; i < 4; i++) {
            const a = corners[i], b = corners[(i + 1) % 4];
            if (Math.abs(a.x - b.x) > 0.5 && Math.abs(a.y - b.y) > 0.5) return null;
            if (a.x < minX) minX = a.x;
            if (a.y < minY) minY = a.y;
            if (a.x > maxX) maxX = a.x;
            if (a.y > maxY) maxY = a.y;
        }
        const w = maxX - minX, h = maxY - minY;
        return w > 0.5 && h > 0.5 ? { x: minX, y: minY, w, h } : null;
    }

    function extractAxisAlignedRect(el, svgRoot, pageW, pageH) {
        const tag = el.tagName.toLowerCase();
        let rect = null;
        if (tag === 'rect') {
            const rx = parseFloat(el.getAttribute('rx') || '0');
            const ry = parseFloat(el.getAttribute('ry') || '0');
            if ((Number.isFinite(rx) && rx > 0.5) || (Number.isFinite(ry) && ry > 0.5)) return null;
            const x = parseSvgLengthOrPct(el.getAttribute('x'), pageW);
            const y = parseSvgLengthOrPct(el.getAttribute('y'), pageH);
            const w = parseSvgLengthOrPct(el.getAttribute('width'), pageW);
            const h = parseSvgLengthOrPct(el.getAttribute('height'), pageH);
            if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h) || w <= 0.5 || h <= 0.5) return null;
            rect = { x, y, w, h };
        } else if (tag === 'path') {
            const d = el.getAttribute('d');
            if (!d || d.length > 260 || /[CcSsQqTtAa]/.test(d)) return null;
            const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g);
            if (!tokens || tokens.length < 7) return null;
            let i = 0, cmd = '', cx = 0, cy = 0, sx = 0, sy = 0;
            let closed = false, hasSubpath = false, drew = false;
            const pts = [];
            while (i < tokens.length) {
                if (/^[a-zA-Z]$/.test(tokens[i])) {
                    cmd = tokens[i++];
                    if (cmd === 'Z' || cmd === 'z') {
                        closed = true;
                        if (Math.abs(cx - sx) > 0.5 && Math.abs(cy - sy) > 0.5) return null;
                        cx = sx; cy = sy;
                        continue;
                    }
                }
                const rel = cmd >= 'a' && cmd <= 'z';
                const up = cmd.toUpperCase();
                if (up === 'M') {
                    const nx = Number(tokens[i++]) + (rel ? cx : 0);
                    const ny = Number(tokens[i++]) + (rel ? cy : 0);
                    if (!Number.isFinite(nx) || !Number.isFinite(ny)) return null;
                    if (hasSubpath && drew) {
                        // Tolerate Cairo's trailing M move after Z; reject multi-subpath geometry
                        if (i < tokens.length) return null;
                        break;
                    }
                    hasSubpath = true;
                    cx = sx = nx; cy = sy = ny;
                    pts.push({ x: cx, y: cy });
                    cmd = rel ? 'l' : 'L';
                } else if (up === 'L') {
                    const nx = Number(tokens[i++]) + (rel ? cx : 0);
                    const ny = Number(tokens[i++]) + (rel ? cy : 0);
                    if (!Number.isFinite(nx) || !Number.isFinite(ny)) return null;
                    if (Math.abs(nx - cx) > 0.5 && Math.abs(ny - cy) > 0.5) return null;
                    drew = true; cx = nx; cy = ny;
                    pts.push({ x: cx, y: cy });
                } else if (up === 'H') {
                    const nx = Number(tokens[i++]) + (rel ? cx : 0);
                    if (!Number.isFinite(nx)) return null;
                    drew = true; cx = nx;
                    pts.push({ x: cx, y: cy });
                } else if (up === 'V') {
                    const ny = Number(tokens[i++]) + (rel ? cy : 0);
                    if (!Number.isFinite(ny)) return null;
                    drew = true; cy = ny;
                    pts.push({ x: cx, y: cy });
                } else {
                    return null;
                }
            }
            if (!drew) return null;
            if (!closed && pts.length >= 2 && Math.abs(cx - sx) <= 0.5 && Math.abs(cy - sy) <= 0.5) closed = true;
            if (!closed) return null;
            rect = extractClosedRectFromPoints(pts);
            if (!rect) return null;
        } else if (tag === 'polygon') {
            const rawPts = el.getAttribute('points');
            if (!rawPts || rawPts.length > 200) return null;
            const nums = rawPts.match(/[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g);
            if (!nums || nums.length < 8 || nums.length % 2 !== 0) return null;
            const pts = [];
            for (let i = 0; i < nums.length; i += 2) pts.push({ x: Number(nums[i]), y: Number(nums[i + 1]) });
            rect = extractClosedRectFromPoints(pts);
            if (!rect) return null;
        } else {
            return null;
        }

        // Apply pure-JS 2D affine transforms from ancestors + element (zero reflow)
        let cur = el;
        const chain = [];
        while (cur && cur !== svgRoot) {
            if (cur.hasAttribute('transform')) chain.push(cur.getAttribute('transform'));
            cur = cur.parentElement;
        }
        if (!chain.length) return rect;
        let mat = [1, 0, 0, 1, 0, 0];
        const mul = (a, b) => [
            a[0] * b[0] + a[2] * b[1],
            a[1] * b[0] + a[3] * b[1],
            a[0] * b[2] + a[2] * b[3],
            a[1] * b[2] + a[3] * b[3],
            a[0] * b[4] + a[2] * b[5] + a[4],
            a[1] * b[4] + a[3] * b[5] + a[5]
        ];
        for (let i = chain.length - 1; i >= 0; i--) {
            const tm = parsePureTransformList(chain[i]);
            if (!tm) return null;
            mat = mul(mat, tm);
        }
        const axisDirect = Math.abs(mat[1]) <= 1e-4 && Math.abs(mat[2]) <= 1e-4;
        const axisSwap = Math.abs(mat[0]) <= 1e-4 && Math.abs(mat[3]) <= 1e-4;
        if (!axisDirect && !axisSwap) return null;
        const xs = [
            mat[0] * rect.x + mat[2] * rect.y + mat[4],
            mat[0] * (rect.x + rect.w) + mat[2] * rect.y + mat[4],
            mat[0] * (rect.x + rect.w) + mat[2] * (rect.y + rect.h) + mat[4],
            mat[0] * rect.x + mat[2] * (rect.y + rect.h) + mat[4]
        ];
        const ys = [
            mat[1] * rect.x + mat[3] * rect.y + mat[5],
            mat[1] * (rect.x + rect.w) + mat[3] * rect.y + mat[5],
            mat[1] * (rect.x + rect.w) + mat[3] * (rect.y + rect.h) + mat[5],
            mat[1] * rect.x + mat[3] * (rect.y + rect.h) + mat[5]
        ];
        const minX = Math.min(...xs), maxX = Math.max(...xs);
        const minY = Math.min(...ys), maxY = Math.max(...ys);
        return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
    }

    function stripWhiteBackgroundShapes(svgRoot, originX, originY, pageW, pageH) {
        if (!svgRoot) return;
        let styleText = '';
        svgRoot.querySelectorAll('style').forEach(s => { styleText += '\n' + (s.textContent || ''); });
        const hasDarkDefaultStroke = /stroke\s*:\s*(?!none\b|transparent\b|#fff(?:fff)?\b|white\b|rgb\(\s*(?:255|100%)\s*[,\s]\s*(?:255|100%)\s*[,\s]\s*(?:255|100%))/i.test(styleText);
        const readProp = (node, attr, cssProp) => (node.style?.[cssProp] || node.getAttribute(attr) || '').trim();
        const resolveProp = (el, attr, cssProp) => {
            let cur = el;
            while (cur && cur !== svgRoot) {
                const v = readProp(cur, attr, cssProp);
                if (v) return v;
                cur = cur.parentElement;
            }
            return '';
        };
        const pageArea = Math.max(1, pageW * pageH);
        const toRemove = [];

        svgRoot.querySelectorAll('rect,path,polygon').forEach(el => {
            if (el.getAttribute('data-role') === 'background') return;
            if (el.closest('defs,clipPath,mask,pattern,marker,symbol')) return;

            const effFill = resolveProp(el, 'fill', 'fill');
            const fillLow = effFill.toLowerCase();
            const fillOpRaw = resolveProp(el, 'fill-opacity', 'fillOpacity');
            const opRaw = resolveProp(el, 'opacity', 'opacity');
            const fillAlpha = (fillOpRaw ? parseFloat(fillOpRaw) : 1) * (opRaw ? parseFloat(opRaw) : 1);
            const fillIsNone = fillLow === 'none' || fillLow === 'transparent' || fillAlpha === 0;
            const fillIsWhite = !fillIsNone && isPureWhiteColor(effFill) && (!Number.isFinite(fillAlpha) || fillAlpha > 0);

            const effStroke = resolveProp(el, 'stroke', 'stroke');
            const strokeLow = effStroke.toLowerCase();
            const strokeOpRaw = resolveProp(el, 'stroke-opacity', 'strokeOpacity');
            const strokeWraw = resolveProp(el, 'stroke-width', 'strokeWidth');
            const strokeAlpha = (strokeOpRaw ? parseFloat(strokeOpRaw) : 1) * (opRaw ? parseFloat(opRaw) : 1);
            const strokeW = strokeWraw ? parseFloat(strokeWraw) : 1;
            const strokeIsNone = strokeLow === 'none' || strokeLow === 'transparent' || strokeAlpha === 0 || strokeW === 0 || (!effStroke && !hasDarkDefaultStroke);
            const strokeIsWhite = !strokeIsNone && isPureWhiteColor(effStroke);
            const strokeIsHiddenOrWhite = strokeIsNone || strokeIsWhite;

            if (!(fillIsWhite && strokeIsHiddenOrWhite) && !(fillIsNone && strokeIsWhite)) return;

            const rect = extractAxisAlignedRect(el, svgRoot, pageW, pageH);
            if (!rect) return;
            const areaRatio = (rect.w * rect.h) / pageArea;
            const isLargeBackdrop =
                (rect.w >= pageW * 0.85 && rect.h >= pageH * 0.25) ||
                (rect.h >= pageH * 0.85 && rect.w >= pageW * 0.25) ||
                areaRatio >= 0.12;
            if (isLargeBackdrop || (fillIsWhite && strokeIsNone && areaRatio >= 0.005)) {
                toRemove.push(el);
            }
        });

        for (let i = 0; i < toRemove.length; i++) toRemove[i].remove();
    }

    function renderSvgFromText(text, restoring = false) {
        const parser = new DOMParser();
        const clean = require('./preview-sanitize').default.sanitizeSvg(text);
        const doc = parser.parseFromString(clean, 'image/svg+xml');
        const srcSvg = doc.querySelector('svg');
        if (!srcSvg) return;

        // Read dimensions
        const vb = srcSvg.getAttribute('viewBox');
        if (vb) {
            const p = vb.split(/[\s,]+/).map(Number);
            imgW = p[2] || 800; imgH = p[3] || 600;
        } else {
            const wAttr = srcSvg.getAttribute('width') || '800';
            const hAttr = srcSvg.getAttribute('height') || '600';
            imgW = parseFloat(wAttr); imgH = parseFloat(hAttr);
            // Handle pt units
            if (String(wAttr).includes('pt')) imgW *= 1.333;
            if (String(hAttr).includes('pt')) imgH *= 1.333;
        }

        const prevOriginX = canvasOriginX, prevOriginY = canvasOriginY;
        const viewValues = vb ? vb.trim().split(/[\s,]+/).map(Number) : [0,0,imgW,imgH];
        canvasOriginX = Number.isFinite(viewValues[0]) ? viewValues[0] : 0;
        canvasOriginY = Number.isFinite(viewValues[1]) ? viewValues[1] : 0;
        if (restoring) {
            panX += (canvasOriginX - prevOriginX) * scale;
            panY += (canvasOriginY - prevOriginY) * scale;
        }
        const physicalWidth = (srcSvg.getAttribute('width') || '').match(/^\s*([\d.e+-]+)\s*(in|mm|cm|pt|pc|px)?\s*$/i);
        const inches = physicalWidth ? Number(physicalWidth[1]) / ({in:1,mm:25.4,cm:2.54,pt:72,pc:6,px:96}[(physicalWidth[2]||'px').toLowerCase()]) : imgW/96;
        documentUnitsPerInch = Number(srcSvg.getAttribute('data-ve-units-per-inch')) || (inches>0 ? imgW/inches : 96);
        if (!Number.isFinite(documentUnitsPerInch) || documentUnitsPerInch<=0) documentUnitsPerInch=96;
        // Import the SVG into the live document
        const imported = document.importNode(srcSvg, true);
        imported.setAttribute('data-ve-units-per-inch',documentUnitsPerInch);
        imported.style.cssText = `width:${imgW}px;height:${imgH}px;display:block;overflow:visible;position:relative;`;
        imported.setAttribute('width', imgW);
        imported.setAttribute('height', imgH);
        imported.setAttribute('overflow', 'visible');
        if (!imported.getAttribute('viewBox')) {
            imported.setAttribute('viewBox', `${canvasOriginX} ${canvasOriginY} ${imgW} ${imgH}`);
        }

        if (!restoring) {
        // Preserve the plotting program's clipping. Users can explicitly release
        // clipping from the object panel without changing the imported figure.

        // Geometry is resized with SVG transforms. Keep every drawable
        // element's stroke in screen-independent SVG units so changing width
        // or height never makes outlines thicker/thinner.
        imported.querySelectorAll('rect,circle,ellipse,line,polyline,polygon,path,text,tspan').forEach(el => {
            el.setAttribute('vector-effect', 'non-scaling-stroke');
            el.style.setProperty('vector-effect', 'non-scaling-stroke');
        });

        // Ensure text and tspan elements are clickable (some SVGs have pointer-events:none)
        imported.querySelectorAll('text, tspan').forEach(el => {
            // Imported SVG styles can contain pointer-events:none!important.
            // Force glyph/bounds hit-testing so text remains selectable even
            // when the viewport is displayed at a very large zoom level.
            el.style.setProperty('pointer-events', 'all', 'important');
            el.style.cursor = 'pointer';
            el.removeAttribute('pointer-events'); // remove SVG attribute that might override
        });
        // Ensure all groups (and their children) are also targetable for events
        imported.querySelectorAll('g').forEach(g => {
            if (!g.closest('defs') && !g.closest('clipPath')) {
                g.style.pointerEvents = 'auto';
                g.removeAttribute('pointer-events');
            }
        });

        stripWhiteBackgroundShapes(imported, canvasOriginX, canvasOriginY, imgW, imgH);

        }
        imported.querySelectorAll('[data-ve-selected]').forEach(el => el.removeAttribute('data-ve-selected'));
        textHitIndex?.dispose();
        strokeHitIndex?.dispose();
        liveSvg = imported;
        textHitIndex = new SvgTextIndex(liveSvg, getElBoundsInSvg);
        strokeHitIndex = new SvgStrokeIndex(liveSvg, getElBoundsInSvg, isStrokeProximityCandidate);
        canvasW = imgW; canvasH = imgH;
        if (canvasWInput) { canvasWInput.value = Math.round(imgW); canvasHInput.value = Math.round(imgH); }

        viewport.innerHTML = '';
        // Insert white background rect as first child of liveSvg
        bgRect = liveSvg.querySelector('rect[data-role="background"]');
        if (!bgRect) {
        bgRect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        bgRect.setAttribute('x', canvasOriginX); bgRect.setAttribute('y', canvasOriginY);
        bgRect.setAttribute('width', canvasW); bgRect.setAttribute('height', canvasH);
        bgRect.setAttribute('fill', '#ffffff');
        bgRect.setAttribute('data-role', 'background');
        liveSvg.insertBefore(bgRect, liveSvg.firstChild);
        } else {
            bgRect.removeAttribute('transform');
            bgRect.setAttribute('x', canvasOriginX); bgRect.setAttribute('y', canvasOriginY);
            bgRect.setAttribute('width', canvasW); bgRect.setAttribute('height', canvasH);
        }
        viewport.appendChild(liveSvg);

        // R and other exporters can clip the whole document to its page.
        // Keep that clip in the saved SVG, but allow editing on the pasteboard.
        // Smaller plot/object clips (and transformed clips) remain intact.
        const pageClips = new Set();
        const near = (a,b) => Math.abs(a-b) <= Math.max(1,canvasW,canvasH)*1e-7;
        liveSvg.querySelectorAll('clipPath[id]').forEach(clip => {
            if ((clip.getAttribute('clipPathUnits') || 'userSpaceOnUse') !== 'userSpaceOnUse' || clip.hasAttribute('transform')) return;
            const shapes = [...clip.children].filter(el => !el.matches('title,desc'));
            const rect = shapes[0];
            if (shapes.length !== 1 || rect.tagName.toLowerCase() !== 'rect' || rect.hasAttribute('transform') || rect.rx.baseVal.value || rect.ry.baseVal.value) return;
            if (near(rect.x.baseVal.value,canvasOriginX) && near(rect.y.baseVal.value,canvasOriginY) &&
                near(rect.width.baseVal.value,canvasW) && near(rect.height.baseVal.value,canvasH)) pageClips.add(clip.id);
        });
        if (pageClips.size) {
            for (const el of [liveSvg,...liveSvg.querySelectorAll('[clip-path],[style*="clip-path"],[class]')]) {
                if (el.closest('defs,clipPath,mask') || el.hasAttribute('data-ve-artboard-clip')) continue;
                const reference = getComputedStyle(el).clipPath.match(/#([^"')]+)["']?\s*\)/);
                if (!reference || !pageClips.has(reference[1])) continue;
                const m = getMatrixInLiveSvg(el);
                if (m && near(m.a,1) && near(m.b,0) && near(m.c,0) && near(m.d,1) && near(m.e,0) && near(m.f,0)) {
                    el.setAttribute('data-ve-artboard-clip','true');
                }
            }
        }

        // Setup draw overlay
        drawSvg.setAttribute('viewBox', `${canvasOriginX} ${canvasOriginY} ${imgW} ${imgH}`);
        drawSvg.setAttribute('width', imgW); drawSvg.setAttribute('height', imgH);
        drawSvg.setAttribute('overflow', 'visible');
        viewport.appendChild(drawSvg);

        viewport.style.width = canvasW + 'px';
        viewport.style.height = canvasH + 'px';
        if (restoring) applyTransform();
        else zoomFit();
        if (currentTool === 'artboard') refreshArtboardOverlay();
    }

    // ===== UNDO / REDO (one SVG document plus lossless text deltas) =====
    function documentSnapshot() {
        editorTools?.flushCorners();
        gradientEditor?.flush();
        return liveSvg ? new XMLSerializer().serializeToString(liveSvg).replace(/\sdata-ve-selected="[^"]*"/g, '') : '';
    }
    function saveState(label) {
        if (!liveSvg) return;
        // drawSvg contains transient selection/hover UI, never document shapes.
        const snapshot = documentSnapshot();
        lastDocumentSnapshot = snapshot;
        history.commit(snapshot);
        if (!documentReady) {
            documentReady = true;
            editorTools?.replaced(snapshot,0,true);
        } else editorTools?.committed(snapshot, label);
    }

    function undo() {
        gradientEditor?.close();
        const state = history.undo();
        if (state !== null) restoreState(state, -1);
    }

    function redo() {
        gradientEditor?.close();
        const state = history.redo();
        if (state !== null) restoreState(state, 1);
    }

    function restoreState(state, direction = 0) {
        deselectAll();
        renderSvgFromText(state, true);
        lastDocumentSnapshot = documentSnapshot();
        editorTools?.replaced(lastDocumentSnapshot, direction);
    }

    // ===== SELECTION =====
    function isElementLocked(el) { return !!el?.closest('[data-locked="true"]'); }
    function deselectAll() {
        gradientEditor?.close();
        selectedEls.forEach(el => {
            el.style.outline = '';
            el.removeAttribute('data-ve-selected');
        });
        selectedEls = [];
        selectedEl = null;
        if (selBox) selBox.setAttribute('visibility', 'hidden');
        if (resizeHandle) resizeHandle.setAttribute('visibility', 'hidden');
        // Hide rotation handles
        if (rotHandles) rotHandles.forEach(rh => rh.setAttribute('visibility', 'hidden'));
        if (selectionHighlightLayer) selectionHighlightLayer.replaceChildren();
        if (textRangeHighlightLayer) textRangeHighlightLayer.replaceChildren();
        activeTextRangeSelection = null;
        // Remove extra selbox rects
        drawSvg.querySelectorAll('.ve-multi-selbox').forEach(r => r.remove());
        hideContextMenu();
        editorTools?.changedSelection();
        paintSwatches?.sync();
    }

    function getMatrixInLiveSvg(el) {
        try {
            const elCTM = el.getScreenCTM();
            const svgCTM = liveSvg.getScreenCTM();
            if (!elCTM || !svgCTM) return null;
            return svgCTM.inverse().multiply(elCTM);
        } catch (e) { return null; }
    }

    function styleSelectionGeometry(root, color = '#42a5f5', width = 2) {
        const geometryTags = new Set(['path','rect','circle','ellipse','line','polyline','polygon','text','tspan']);
        const nodes = [root, ...root.querySelectorAll('*')];
        nodes.forEach(node => {
            const tag = (node.tagName || '').toLowerCase();
            node.style.setProperty('pointer-events','none','important');
            node.removeAttribute('id');
            node.removeAttribute('filter');
            node.removeAttribute('mask');
            node.removeAttribute('clip-path');
            node.removeAttribute('opacity');
            if (tag === 'image') {
                const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
                ['x','y','width','height','transform','rx','ry'].forEach(attr => {
                    if (node.hasAttribute(attr)) rect.setAttribute(attr, node.getAttribute(attr));
                });
                node.replaceWith(rect);
                node = rect;
            }
            const finalTag = (node.tagName || '').toLowerCase();
            if (!geometryTags.has(finalTag)) return;
            node.setAttribute('fill', 'none');
            node.setAttribute('stroke', color);
            const screenConstantWidth = width / Math.max(0.05, scale || 1);
            node.setAttribute('stroke-width', String(screenConstantWidth));
            node.setAttribute('stroke-linecap', 'round');
            node.setAttribute('stroke-linejoin', 'round');
            node.setAttribute('vector-effect', 'non-scaling-stroke');
            node.setAttribute('pointer-events', 'none');
            node.style.setProperty('fill', 'none', 'important');
            node.style.setProperty('stroke', color, 'important');
            node.style.setProperty('stroke-width', `${screenConstantWidth}px`, 'important');
            node.style.setProperty('opacity', '1', 'important');
            node.style.setProperty('vector-effect', 'non-scaling-stroke', 'important');
        });
    }

    function appendGeometryHighlight(el, layer, color, width) {
        if (!el || !layer || !liveSvg || !liveSvg.contains(el)) return;
        const matrix = getMatrixInLiveSvg(el);
        if (!matrix) return;
        let clone = el.cloneNode(true);
        clone.removeAttribute('transform');
        clone.removeAttribute('data-ve-selected');
        if ((clone.tagName || '').toLowerCase() === 'image') {
            const imageOutline = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
            ['x','y','width','height','rx','ry'].forEach(attr => {
                if (clone.hasAttribute(attr)) imageOutline.setAttribute(attr, clone.getAttribute(attr));
            });
            clone = imageOutline;
        }
        styleSelectionGeometry(clone, color, width);
        const wrapper = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        wrapper.setAttribute('transform', `matrix(${matrix.a},${matrix.b},${matrix.c},${matrix.d},${matrix.e},${matrix.f})`);
        wrapper.setAttribute('pointer-events', 'none');
        wrapper.appendChild(clone);
        layer.appendChild(wrapper);
    }

    function appendTextBoxHighlight(el, layer, color = '#42a5f5', width = 2) {
        if (!el || !layer || !liveSvg || !liveSvg.contains(el)) return;
        if ((el.tagName || '').toLowerCase() === 'tspan') el = el.closest('text') || el;
        if ((el.tagName || '').toLowerCase() !== 'text') return;
        try {
            const bbox = el.getBBox();
            const matrix = getMatrixInLiveSvg(el);
            if (!matrix) return;
            const screenCTM = el.getScreenCTM?.();
            const screenScaleX = screenCTM ? Math.max(0.0001, Math.hypot(screenCTM.a, screenCTM.b)) : Math.max(0.05, scale || 1);
            const screenScaleY = screenCTM ? Math.max(0.0001, Math.hypot(screenCTM.c, screenCTM.d)) : Math.max(0.05, scale || 1);
            const padX = 3 / screenScaleX;
            const padY = 3 / screenScaleY;
            const box = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
            box.setAttribute('x', String(bbox.x - padX));
            box.setAttribute('y', String(bbox.y - padY));
            box.setAttribute('width', String(Math.max(0.001, bbox.width + padX * 2)));
            box.setAttribute('height', String(Math.max(0.001, bbox.height + padY * 2)));
            box.setAttribute('fill', 'none');
            box.setAttribute('stroke', color);
            box.setAttribute('stroke-width', String(width / Math.max(0.05, scale || 1)));
            box.setAttribute('vector-effect', 'non-scaling-stroke');
            box.setAttribute('pointer-events', 'none');

            const wrapper = document.createElementNS('http://www.w3.org/2000/svg', 'g');
            wrapper.setAttribute('transform', `matrix(${matrix.a},${matrix.b},${matrix.c},${matrix.d},${matrix.e},${matrix.f})`);
            wrapper.setAttribute('pointer-events', 'none');
            wrapper.appendChild(box);
            layer.appendChild(wrapper);
        } catch (_) {}
    }

    function renderCanvasTextRangeSelection(textEl, start, end) {
        if (!textRangeHighlightLayer) return;
        textRangeHighlightLayer.replaceChildren();
        activeTextRangeSelection = null;
        if (!textEl || !liveSvg?.contains(textEl) || end <= start) return;
        activeTextRangeSelection = { textEl, start, end };

        const markedSpans = Array.from(textEl.querySelectorAll('tspan[data-ve-char-start][data-ve-char-end]'));
        const segments = markedSpans.length
            ? markedSpans.map(span => ({
                node: span,
                start: Number(span.getAttribute('data-ve-char-start')),
                end: Number(span.getAttribute('data-ve-char-end'))
            }))
            : [{ node: textEl, start: 0, end: Math.min(getSvgTextContent(textEl).length, textEl.getNumberOfChars?.() || 0) }];

        segments.forEach(segment => {
            const from = Math.max(start, segment.start);
            const to = Math.min(end, segment.end);
            if (to <= from) return;
            const node = segment.node;
            const matrix = getMatrixInLiveSvg(node);
            if (!matrix) return;
            const wrapper = document.createElementNS('http://www.w3.org/2000/svg', 'g');
            wrapper.setAttribute('transform', `matrix(${matrix.a},${matrix.b},${matrix.c},${matrix.d},${matrix.e},${matrix.f})`);
            wrapper.setAttribute('pointer-events', 'none');
            const style = getComputedStyle(node);
            for (let absoluteIndex = from; absoluteIndex < to; absoluteIndex++) {
                const localIndex = absoluteIndex - segment.start;
                try {
                    const extent = node.getExtentOfChar(localIndex);
                    const position = node.getStartPositionOfChar(localIndex);
                    const character = getSvgTextContent(textEl)[absoluteIndex];
                    if (!character || character === '\n') continue;
                    const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
                    rect.setAttribute('x', extent.x - 0.5);
                    rect.setAttribute('y', extent.y - 0.5);
                    rect.setAttribute('width', Math.max(0.5, extent.width + 1));
                    rect.setAttribute('height', Math.max(0.5, extent.height + 1));
                    rect.setAttribute('fill', '#1976d2');
                    rect.setAttribute('pointer-events', 'none');
                    wrapper.appendChild(rect);

                    const glyph = document.createElementNS('http://www.w3.org/2000/svg', 'text');
                    glyph.setAttribute('x', position.x);
                    glyph.setAttribute('y', position.y);
                    glyph.setAttribute('fill', '#ffffff');
                    glyph.setAttribute('text-anchor', 'start');
                    glyph.setAttribute('font-family', style.fontFamily);
                    glyph.setAttribute('font-size', style.fontSize);
                    glyph.setAttribute('font-weight', style.fontWeight);
                    glyph.setAttribute('font-style', style.fontStyle);
                    glyph.setAttribute('letter-spacing', style.letterSpacing);
                    glyph.setAttribute('pointer-events', 'none');
                    glyph.textContent = character;
                    const rotation = node.getRotationOfChar?.(localIndex) || 0;
                    if (rotation) glyph.setAttribute('transform', `rotate(${rotation},${position.x},${position.y})`);
                    wrapper.appendChild(glyph);
                } catch (_) {}
            }
            if (wrapper.childNodes.length) textRangeHighlightLayer.appendChild(wrapper);
        });
    }

    function refreshHoverHighlight() {
        if (!hoverHighlightLayer) return;
        hoverHighlightLayer.replaceChildren();
        if (!hoveredEl || selectedEls.includes(hoveredEl) || hoveredEl.getAttribute('data-role') === 'background') return;
        appendGeometryHighlight(hoveredEl, hoverHighlightLayer, '#64b5f6', 1.6);
    }

    function setHoveredElement(el) {
        if (el === hoveredEl) return;
        hoveredEl = el;
        refreshHoverHighlight();
    }

    function refreshSelectionHighlights() {
        if (!selectionHighlightLayer) return;
        editorTools?.refreshCorners();
        selectedScreenGeometryCache = null;
        selectionHighlightLayer.replaceChildren();
        const roots = getTopLevelEls(selectedEls);
        // The shared frame suffices for large selections; cloning every cell
        // of a heatmap on every pointer frame wastes DOM nodes and memory.
        if (roots.length <= 64) roots.forEach(el => {
            const tag = (el.tagName || '').toLowerCase();
            if (tag !== 'text' && tag !== 'tspan' && (tag !== 'g' || el.childElementCount < 100)) {
                appendGeometryHighlight(el, selectionHighlightLayer, '#527dff', 1);
            }
        });
        if (!appendSelectionFrame()) {
            getTopLevelEls(selectedEls).forEach(el => appendTextBoxHighlight(el, selectionHighlightLayer, '#527dff', 1));
        }
        if (activeTextRangeSelection?.textEl && liveSvg.contains(activeTextRangeSelection.textEl)) {
            const { textEl, start, end } = activeTextRangeSelection;
            renderCanvasTextRangeSelection(textEl, start, end);
        }
        refreshHoverHighlight();
    }

    function appendSelectionFrame() {
        const geometry = selectedScreenGeometry();
        const matrix = drawSvg?.getScreenCTM();
        if (!geometry || !matrix) return false;
        let inverse;
        try { inverse = matrix.inverse(); } catch (_) { return false; }
        const ns = 'http://www.w3.org/2000/svg';
        const frame = document.createElementNS(ns, 'g');
        frame.setAttribute('class', 've-selection-frame');
        frame.setAttribute('pointer-events', 'none');
        // Cancel SVG/CSS zoom so outlines and handles retain their pixel size.
        frame.setAttribute('transform', 'matrix('+[inverse.a,inverse.b,inverse.c,inverse.d,inverse.e,inverse.f].join(',')+')');
        const add = (tag, attrs) => {
            const node = document.createElementNS(ns, tag);
            Object.entries(attrs).forEach(([key,value]) => {
                node.setAttribute(key,String(value));
                if(['fill','stroke','stroke-width'].includes(key))node.style.setProperty(key,String(value),'important');
            });
            frame.appendChild(node);
            return node;
        };
        const color = '#527dff';
        add('polygon', {class:'ve-selection-bounds',points:geometry.corners.map(p=>p.x+','+p.y).join(' '),
            fill:'none',stroke:color,'stroke-width':1});
        const rightHandle=geometry.handles.find(h=>h.edge==='e');
        add('line', {x1:rightHandle.x,y1:rightHandle.y,x2:geometry.rotation.x,y2:geometry.rotation.y,
            stroke:color,'stroke-width':1});
        geometry.handles.forEach(handle => add('rect', {
            'data-ve-handle':handle.edge,x:handle.x-4,y:handle.y-4,width:8,height:8,
            fill:'#ffffff',stroke:color,'stroke-width':1
        }));
        add('circle', {class:'ve-selection-rotate',cx:geometry.rotation.x,cy:geometry.rotation.y,
            r:5,fill:'#ffffff',stroke:color,'stroke-width':1});
        add('circle', {cx:geometry.rotation.x,cy:geometry.rotation.y,r:2.5,fill:color});
        add('circle', {class:'ve-selection-center',cx:geometry.center.x,cy:geometry.center.y,r:2.5,fill:color});
        selectionHighlightLayer.appendChild(frame);
        return true;
    }

    function getElBoundsInSvg(el) {
        if (!marqueeBoundsCache) return computeElBoundsInSvg(el);
        if (!marqueeBoundsCache.has(el)) marqueeBoundsCache.set(el,computeElBoundsInSvg(el));
        return marqueeBoundsCache.get(el);
    }
    function computeElBoundsInSvg(el) {
        try {
            const bbox = el.getBBox();
            const elCTM = el.getScreenCTM();
            const svgCTM = liveSvg.getScreenCTM();
            if (elCTM && svgCTM) {
                const inv = svgCTM.inverse();
                const m = inv.multiply(elCTM);
                // Transform all 4 corners for accurate AABB (handles rotation)
                const corners = [
                    { x: bbox.x, y: bbox.y },
                    { x: bbox.x + bbox.width, y: bbox.y },
                    { x: bbox.x, y: bbox.y + bbox.height },
                    { x: bbox.x + bbox.width, y: bbox.y + bbox.height }
                ];
                let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
                corners.forEach(c => {
                    const tx = m.a * c.x + m.c * c.y + m.e;
                    const ty = m.b * c.x + m.d * c.y + m.f;
                    minX = Math.min(minX, tx); minY = Math.min(minY, ty);
                    maxX = Math.max(maxX, tx); maxY = Math.max(maxY, ty);
                });
                return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
            }
            return { x: bbox.x, y: bbox.y, w: bbox.width, h: bbox.height };
        } catch(e) { return null; }
    }

    function showSelBoxForBounds(b, pad) {
        // Clear any leftover rotation transforms from drag-rotation
        selBox.removeAttribute('transform');
        if (resizeHandle) resizeHandle.removeAttribute('transform');
        rotHandles.forEach(rh => rh.removeAttribute('transform'));
        selBox.setAttribute('x', b.x - pad);
        selBox.setAttribute('y', b.y - pad);
        selBox.setAttribute('width', b.w + pad * 2);
        selBox.setAttribute('height', b.h + pad * 2);
        selBox.setAttribute('visibility', 'visible');
    }

    // OBB: position selBox using element's local bbox + its actual transform
    // so the selection box visually matches the element's rotated shape
    function showSelBoxForElement(el, pad) {
        try {
            const bbox = el.getBBox();
            const elCTM = el.getScreenCTM();
            const svgRefCTM = liveSvg.getScreenCTM();
            if (!elCTM || !svgRefCTM) {
                const b = getElBoundsInSvg(el);
                if (b) showSelBoxForBounds(b, pad);
                return;
            }
            const m = svgRefCTM.inverse().multiply(elCTM);
            const t = `matrix(${m.a},${m.b},${m.c},${m.d},${m.e},${m.f})`;

            // Position selBox using local (untransformed) bbox
            selBox.setAttribute('x', bbox.x - pad);
            selBox.setAttribute('y', bbox.y - pad);
            selBox.setAttribute('width', bbox.width + pad * 2);
            selBox.setAttribute('height', bbox.height + pad * 2);
            selBox.setAttribute('visibility', 'visible');
            selBox.setAttribute('transform', t);

            refreshSelectionHighlights();
        } catch(e) {
            const b = getElBoundsInSvg(el);
            if (b) showSelBoxForBounds(b, pad);
            refreshSelectionHighlights();
        }
    }

    function selectElement(el) {
        deselectAll();
        if (!el) return;
        selectedEl = el;
        selectedEls = [el];
        el.setAttribute('data-ve-selected', 'true');
        showSelBoxForElement(el, 2);
        syncPropsFromElement(el);
        editorTools?.changedSelection();
    }

    function multiSelect(els) {
        deselectAll();
        if (!els || els.length === 0) return;
        selectedEls = els;
        selectedEl = els[0];
        // A multi-selection shares one transform frame.
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        els.forEach(el => {
            el.setAttribute('data-ve-selected', 'true');
            const b = getElBoundsInSvg(el);
            if (b) {
                minX = Math.min(minX, b.x); minY = Math.min(minY, b.y);
                maxX = Math.max(maxX, b.x + b.w); maxY = Math.max(maxY, b.y + b.h);
            }
        });
        if (minX < Infinity) showSelBoxForBounds({ x: minX, y: minY, w: maxX - minX, h: maxY - minY }, 3);
        refreshSelectionHighlights();
        if (els.length === 1) syncPropsFromElement(els[0]);
        else paintSwatches?.sync();
        editorTools?.changedSelection();
    }

    function syncPropsFromElement(el) {
        const cs = getComputedStyle(el);
        // Fill
        try {
            const fill = cs.fill || el.style.fill || el.getAttribute('fill');
            if (fill === 'none' || fill === 'transparent') {
                fillIsNone = true; fillNoneBtn.classList.add('active'); fillInput.style.opacity = '0.3';
            } else {
                fillIsNone = false; fillNoneBtn.classList.remove('active'); fillInput.style.opacity = '1';
                if (fill) fillInput.value = rgbToHex(fill);
            }
        } catch(e) {}
        // Stroke
        try {
            const stroke = cs.stroke || el.style.stroke || el.getAttribute('stroke');
            if (stroke === 'none' || stroke === 'transparent') {
                strokeIsNone = true; strokeNoneBtn.classList.add('active'); strokeInput.style.opacity = '0.3';
            } else {
                strokeIsNone = false; strokeNoneBtn.classList.remove('active'); strokeInput.style.opacity = '1';
                if (stroke) strokeInput.value = rgbToHex(stroke);
            }
        } catch(e) {}
        const sw = el.getAttribute('stroke-width') || el.style.strokeWidth;
        if (sw) strokeWidthInput.value = parseFloat(sw);
        const op = el.getAttribute('opacity') || el.getAttribute('fill-opacity');
        setOpacityInputFromValue(op);
        const tag = el.tagName.toLowerCase();
        if (tag === 'text' || tag === 'tspan') {
            const fs = el.getAttribute('font-size') || el.style.fontSize || cs.fontSize;
            if (fs) fontSizeInput.value = parseFloat(fs);
            // Font family
            const ff = el.getAttribute('font-family') || el.style.fontFamily;
            if (ff && fontFamilySelect) {
                const opts = Array.from(fontFamilySelect.options);
                const match = opts.find(o => ff.includes(o.text) || o.value.replace(/['"]/g,'').includes(ff.replace(/['"]/g,'')));
                if (match) fontFamilySelect.value = match.value;
            }
            // Bold / Italic
            const fw = el.getAttribute('font-weight') || el.style.fontWeight || cs.fontWeight;
            boldBtn.classList.toggle('active', fw === 'bold' || fw === '700' || parseInt(fw) >= 700);
            const fst = el.getAttribute('font-style') || el.style.fontStyle || cs.fontStyle;
            italicBtn.classList.toggle('active', fst === 'italic');
        }
        paintSwatches?.sync();
    }

    function rgbToHex(c) {
        if (!c || c === 'none' || c === 'transparent') return '#000000';
        if (c.startsWith('#')) return c.length === 4 ? '#'+c[1]+c[1]+c[2]+c[2]+c[3]+c[3] : c;
        const m = c.match(/(\d+)/g);
        if (!m || m.length < 3) return '#000000';
        return '#' + ((1<<24)+(+m[0]<<16)+(+m[1]<<8)+ +m[2]).toString(16).slice(1);
    }

    function findEditableTarget(target) {
        if (!target || target === liveSvg || target === drawSvg || target === viewport) return null;
        if (target.tagName === 'tspan') target = target.closest('text') || target;
        if (target.closest('defs') || target.closest('clipPath') || target.closest('mask')) return null;
        const editable = ['rect','circle','ellipse','line','text','path','polyline','polygon','image','g'];
        let el = target.closest(editable.join(','));
        if (!el || el === liveSvg || el.getAttribute('data-role') === 'background') return null;
        const isolated = editorTools?.isolation();
        if (isolated) return isolated !== el && isolated.contains(el) ? el : null;
        // If the element is inside a user-created group, select the group instead
        const userGroup = el.closest('g[data-user-group="true"]');
        if (userGroup && userGroup !== liveSvg && liveSvg.contains(userGroup)) {
            // Only return the top-level user group (not nested ones)
            let topGroup = userGroup;
            let parent = userGroup.parentElement;
            while (parent && parent !== liveSvg) {
                if (parent.tagName.toLowerCase() === 'g' && parent.getAttribute('data-user-group') === 'true') {
                    topGroup = parent;
                }
                parent = parent.parentElement;
            }
            return topGroup;
        }
        return el;
    }

    function isConcreteVisibleShape(el) {
        if (!el || !liveSvg || el === liveSvg || !liveSvg.contains(el)) return false;
        if (el.getAttribute('data-role') === 'background') return false;
        if (el.closest('defs,clipPath,mask,pattern,marker,symbol')) return false;
        const tag = (el.tagName || '').toLowerCase();
        if (!['rect', 'circle', 'ellipse', 'path', 'polygon', 'polyline', 'line', 'image'].includes(tag)) return false;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
        if (tag === 'image') return true;
        const hasStroke = cs.stroke && cs.stroke !== 'none' && parseFloat(cs.strokeWidth || '0') > 0;
        if (tag === 'line' || tag === 'polyline') return Boolean(hasStroke);
        const hasFill = cs.fill && cs.fill !== 'none' && cs.fill !== 'transparent' && cs.fill !== 'rgba(0, 0, 0, 0)';
        return Boolean(hasFill || hasStroke);
    }

    function hasOpaqueFill(el) {
        if (!el) return false;
        const tag = (el.tagName || '').toLowerCase();
        if (tag === 'image') return true;
        const cs = getComputedStyle(el);
        return Boolean(cs.fill && cs.fill !== 'none' && cs.fill !== 'transparent' && cs.fill !== 'rgba(0, 0, 0, 0)');
    }

    function isStrokeProximityCandidate(el) {
        if (!el || !liveSvg || el === liveSvg) return false;
        if (el.getAttribute('data-role') === 'background') return false;
        if (el.closest('defs,clipPath,mask,pattern,marker,symbol')) return false;
        const tag = (el.tagName || '').toLowerCase();
        const styleAttr = el.getAttribute('style') || '';
        if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test(styleAttr)) return false;

        if (tag === 'line' || tag === 'polyline') {
            if (/stroke\s*:\s*(?:none|transparent)(?:\s*;|$)/i.test(styleAttr)) return false;
            return true;
        }
        if (!['path', 'polygon', 'rect', 'circle', 'ellipse'].includes(tag)) return false;

        // Fast-path skip filled heatmap/scatter shapes without forcing style computation
        const fillStyleMatch = styleAttr.match(/(?:^|;)\s*fill\s*:\s*([^;]+)/i);
        const rawFill = (fillStyleMatch ? fillStyleMatch[1] : (el.getAttribute('fill') || '')).replace(/!\s*important\s*$/i, '').trim().toLowerCase();
        if (rawFill && rawFill !== 'none' && rawFill !== 'transparent' && rawFill !== 'rgba(0,0,0,0)' && rawFill !== 'rgba(0, 0, 0, 0)') {
            return false;
        }
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
        const hasFill = cs.fill && cs.fill !== 'none' && cs.fill !== 'transparent' && cs.fill !== 'rgba(0, 0, 0, 0)';
        if (hasFill) return false;
        const strokeW = parseFloat(cs.strokeWidth || '0');
        return Boolean(cs.stroke && cs.stroke !== 'none' && cs.stroke !== 'transparent' && strokeW > 0);
    }

    function pointToSegmentDist(px, py, x1, y1, x2, y2) {
        const dx = x2 - x1;
        const dy = y2 - y1;
        const lenSq = dx * dx + dy * dy;
        if (lenSq <= 1e-9) return Math.hypot(px - x1, py - y1);
        const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
        return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
    }

    function parseLinearPathSegments(d) {
        if (!d || /[csqta]/i.test(d)) return null;
        const tokens = d.match(/[mlhvzMLHVZ]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g);
        if (!tokens || !tokens.length) return null;
        const segments = [];
        let i = 0;
        let cmd = '';
        let cx = 0, cy = 0, sx = 0, sy = 0;
        const nextNum = () => (i < tokens.length && !/[a-zA-Z]/.test(tokens[i])) ? parseFloat(tokens[i++]) : NaN;
        while (i < tokens.length) {
            if (/[a-zA-Z]/.test(tokens[i])) cmd = tokens[i++];
            if (!cmd) return null;
            const rel = cmd === cmd.toLowerCase();
            const upper = cmd.toUpperCase();
            if (upper === 'Z') {
                if (Math.hypot(cx - sx, cy - sy) > 1e-6) segments.push([cx, cy, sx, sy]);
                cx = sx; cy = sy;
                cmd = '';
                continue;
            }
            if (upper === 'M') {
                const x = nextNum(), y = nextNum();
                if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
                cx = rel ? cx + x : x;
                cy = rel ? cy + y : y;
                sx = cx; sy = cy;
                cmd = rel ? 'l' : 'L';
                continue;
            }
            if (upper === 'L') {
                const x = nextNum(), y = nextNum();
                if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
                const nx = rel ? cx + x : x;
                const ny = rel ? cy + y : y;
                segments.push([cx, cy, nx, ny]);
                cx = nx; cy = ny;
                continue;
            }
            if (upper === 'H') {
                const x = nextNum();
                if (!Number.isFinite(x)) return null;
                const nx = rel ? cx + x : x;
                segments.push([cx, cy, nx, cy]);
                cx = nx;
                continue;
            }
            if (upper === 'V') {
                const y = nextNum();
                if (!Number.isFinite(y)) return null;
                const ny = rel ? cy + y : y;
                segments.push([cx, cy, cx, ny]);
                cy = ny;
                continue;
            }
            return null;
        }
        return segments;
    }

    function distanceToStrokeScreenPx(el, clientX, clientY, maxPx) {
        if (!el || !liveSvg) return Infinity;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return Infinity;
        const stroke = cs.stroke;
        const strokeW = parseFloat(cs.strokeWidth || '0');
        if (!stroke || stroke === 'none' || stroke === 'transparent' || strokeW <= 0) return Infinity;

        let ctm;
        try { ctm = el.getScreenCTM(); } catch (_) { ctm = null; }
        if (!ctm) return Infinity;

        const sx = Math.max(0.0001, Math.hypot(ctm.a, ctm.b));
        const sy = Math.max(0.0001, Math.hypot(ctm.c, ctm.d));
        const halfStrokePx = 0.5 * strokeW * Math.sqrt(sx * sy);
        const tag = (el.tagName || '').toLowerCase();
        const tx = (x, y) => ctm.a * x + ctm.c * y + ctm.e;
        const ty = (x, y) => ctm.b * x + ctm.d * y + ctm.f;

        let minCenter = Infinity;
        if (tag === 'line') {
            const x1 = parseFloat(el.getAttribute('x1') || '0');
            const y1 = parseFloat(el.getAttribute('y1') || '0');
            const x2 = parseFloat(el.getAttribute('x2') || '0');
            const y2 = parseFloat(el.getAttribute('y2') || '0');
            minCenter = pointToSegmentDist(clientX, clientY, tx(x1, y1), ty(x1, y1), tx(x2, y2), ty(x2, y2));
        } else if (tag === 'polyline' || tag === 'polygon') {
            const pts = [];
            if (el.points && el.points.length) {
                for (let k = 0; k < el.points.length; k++) pts.push([tx(el.points[k].x, el.points[k].y), ty(el.points[k].x, el.points[k].y)]);
            } else {
                const nums = (el.getAttribute('points') || '').match(/[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g);
                if (nums) {
                    for (let k = 0; k + 1 < nums.length; k += 2) {
                        const px = parseFloat(nums[k]), py = parseFloat(nums[k + 1]);
                        pts.push([tx(px, py), ty(px, py)]);
                    }
                }
            }
            if (pts.length < 2) return Infinity;
            for (let k = 0; k < pts.length - 1; k++) {
                const d = pointToSegmentDist(clientX, clientY, pts[k][0], pts[k][1], pts[k + 1][0], pts[k + 1][1]);
                if (d < minCenter) minCenter = d;
            }
            if (tag === 'polygon' && pts.length > 2) {
                const d = pointToSegmentDist(clientX, clientY, pts[pts.length - 1][0], pts[pts.length - 1][1], pts[0][0], pts[0][1]);
                if (d < minCenter) minCenter = d;
            }
        } else if (tag === 'rect') {
            const x = parseFloat(el.getAttribute('x') || '0');
            const y = parseFloat(el.getAttribute('y') || '0');
            const w = parseFloat(el.getAttribute('width') || '0');
            const h = parseFloat(el.getAttribute('height') || '0');
            if (w <= 0 && h <= 0) return Infinity;
            const c0 = [tx(x, y), ty(x, y)];
            const c1 = [tx(x + w, y), ty(x + w, y)];
            const c2 = [tx(x + w, y + h), ty(x + w, y + h)];
            const c3 = [tx(x, y + h), ty(x, y + h)];
            minCenter = Math.min(
                pointToSegmentDist(clientX, clientY, c0[0], c0[1], c1[0], c1[1]),
                pointToSegmentDist(clientX, clientY, c1[0], c1[1], c2[0], c2[1]),
                pointToSegmentDist(clientX, clientY, c2[0], c2[1], c3[0], c3[1]),
                pointToSegmentDist(clientX, clientY, c3[0], c3[1], c0[0], c0[1])
            );
        } else if (tag === 'circle' || tag === 'ellipse') {
            const cx = parseFloat(el.getAttribute('cx') || '0');
            const cy = parseFloat(el.getAttribute('cy') || '0');
            const rx = tag === 'circle' ? parseFloat(el.getAttribute('r') || '0') : parseFloat(el.getAttribute('rx') || '0');
            const ry = tag === 'circle' ? rx : parseFloat(el.getAttribute('ry') || '0');
            if (rx <= 0 || ry <= 0) return Infinity;
            const steps = 24;
            let px0 = tx(cx + rx, cy), py0 = ty(cx + rx, cy);
            for (let k = 1; k <= steps; k++) {
                const a = (k / steps) * Math.PI * 2;
                const px1 = tx(cx + rx * Math.cos(a), cy + ry * Math.sin(a));
                const py1 = ty(cx + rx * Math.cos(a), cy + ry * Math.sin(a));
                const d = pointToSegmentDist(clientX, clientY, px0, py0, px1, py1);
                if (d < minCenter) minCenter = d;
                px0 = px1; py0 = py1;
            }
        } else if (tag === 'path') {
            try {
                const bb = el.getBBox();
                const margin = (Number.isFinite(maxPx) ? maxPx : 5) + halfStrokePx + 2;
                const xs = [tx(bb.x, bb.y), tx(bb.x + bb.width, bb.y), tx(bb.x, bb.y + bb.height), tx(bb.x + bb.width, bb.y + bb.height)];
                const ys = [ty(bb.x, bb.y), ty(bb.x + bb.width, bb.y), ty(bb.x, bb.y + bb.height), ty(bb.x + bb.width, bb.y + bb.height)];
                if (clientX < Math.min(...xs) - margin || clientX > Math.max(...xs) + margin ||
                    clientY < Math.min(...ys) - margin || clientY > Math.max(...ys) + margin) {
                    return Infinity;
                }
            } catch (_) {}
            const segs = parseLinearPathSegments(el.getAttribute('d') || '');
            if (segs && segs.length) {
                for (let k = 0; k < segs.length; k++) {
                    const s = segs[k];
                    const d = pointToSegmentDist(clientX, clientY, tx(s[0], s[1]), ty(s[0], s[1]), tx(s[2], s[3]), ty(s[2], s[3]));
                    if (d < minCenter) minCenter = d;
                }
            } else if (typeof el.getTotalLength === 'function') {
                try {
                    const totalLen = el.getTotalLength();
                    if (!Number.isFinite(totalLen) || totalLen <= 0) return Infinity;
                    const n = Math.min(96, Math.max(16, Math.ceil((totalLen * Math.max(sx, sy)) / 10)));
                    let bestIdx = 0;
                    let prevPt = el.getPointAtLength(0);
                    let px0 = tx(prevPt.x, prevPt.y), py0 = ty(prevPt.x, prevPt.y);
                    for (let k = 1; k <= n; k++) {
                        const pt = el.getPointAtLength((k / n) * totalLen);
                        const px1 = tx(pt.x, pt.y), py1 = ty(pt.x, pt.y);
                        const d = pointToSegmentDist(clientX, clientY, px0, py0, px1, py1);
                        if (d < minCenter) { minCenter = d; bestIdx = k - 1; }
                        px0 = px1; py0 = py1;
                    }
                    // Local refinement around the closest sampled span
                    const s0 = Math.max(0, (bestIdx - 0.5) / n) * totalLen;
                    const s1 = Math.min(1, (bestIdx + 1.5) / n) * totalLen;
                    prevPt = el.getPointAtLength(s0);
                    px0 = tx(prevPt.x, prevPt.y); py0 = ty(prevPt.x, prevPt.y);
                    for (let k = 1; k <= 6; k++) {
                        const pt = el.getPointAtLength(s0 + (k / 6) * (s1 - s0));
                        const px1 = tx(pt.x, pt.y), py1 = ty(pt.x, pt.y);
                        const d = pointToSegmentDist(clientX, clientY, px0, py0, px1, py1);
                        if (d < minCenter) minCenter = d;
                        px0 = px1; py0 = py1;
                    }
                } catch (_) { return Infinity; }
            }
        }
        return Number.isFinite(minCenter) ? Math.max(0, minCenter - halfStrokePx) : Infinity;
    }

    function findStrokeTargetAtPoint(clientX, clientY, screenTolerance = 5) {
        if (!liveSvg) return null;
        const isolated = editorTools?.isolation?.();
        const tol = Math.max(1, Number.isFinite(screenTolerance) ? screenTolerance : 5);
        const candidates = strokeHitIndex
            ? strokeHitIndex.query(clientX, clientY, tol)
            : Array.from(liveSvg.querySelectorAll('line,polyline,path,polygon,rect,circle,ellipse')).reverse().filter(isStrokeProximityCandidate);

        let best = null;
        for (let idx = 0; idx < candidates.length; idx++) {
            const el = candidates[idx];
            if (!liveSvg.contains(el) || el === liveSvg) continue;
            if (el.getAttribute('data-role') === 'background') continue;
            if (el.closest('defs,clipPath,mask,pattern,marker,symbol')) continue;
            if (isolated && (isolated === el || !isolated.contains(el))) continue;
            if (!isStrokeProximityCandidate(el)) continue;
            const distPx = distanceToStrokeScreenPx(el, clientX, clientY, tol);
            if (distPx <= tol) {
                if (!best ||
                    distPx < best.distPx - 0.35 ||
                    (Math.abs(distPx - best.distPx) <= 0.35 && idx < best.idx)) {
                    best = { el, distPx, idx };
                }
            }
        }
        if (!best) return null;
        return { target: findEditableTarget(best.el) || best.el, rawEl: best.el, distPx: best.distPx };
    }

    function findTextTargetAtPoint(clientX, clientY, keepTextNode = false, screenTolerance = 5, options = {}) {
        if (!liveSvg) return null;
        const strictOnly = Boolean(options.strictOnly);
        const returnDetail = Boolean(options.returnDetail);
        const directConcreteShape = options.directConcreteShape || null;
        const isolated = editorTools?.isolation?.();
        const allowText = textNode => Boolean(
            textNode &&
            liveSvg.contains(textNode) &&
            !textNode.closest('defs,clipPath,mask,pattern,marker,symbol') &&
            (!isolated || (isolated !== textNode && isolated.contains(textNode)))
        );
        const formatTextResult = (chosen, distPx) => {
            const node = keepTextNode ? chosen : (findEditableTarget(chosen) || chosen);
            return returnDetail ? { node, distPx } : node;
        };

        // Stage 1: Check browser's paint-order hit stack, stopping at the first concrete shape.
        // When multiple dense <text> elements overlap in the stack (e.g. tight heatmap gene labels),
        // pick the one whose rendered box center is closest to the pointer rather than first-in-DOM.
        let topConcrete = null;
        const stackTexts = [];
        const stackSeen = new Set();
        const stack = document.elementsFromPoint(clientX, clientY);
        for (const node of stack) {
            if (!liveSvg.contains(node)) continue;
            const textNode = (node.tagName || '').toLowerCase() === 'text'
                ? node
                : node.closest?.('text');
            if (textNode && allowText(textNode)) {
                if (!stackSeen.has(textNode)) {
                    stackSeen.add(textNode);
                    stackTexts.push(textNode);
                }
                continue;
            }
            if (isConcreteVisibleShape(node)) {
                topConcrete = node;
                break;
            }
        }
        if (stackTexts.length === 1) {
            return formatTextResult(stackTexts[0], 0);
        }
        if (stackTexts.length > 1) {
            let bestStack = null;
            for (let i = 0; i < stackTexts.length; i++) {
                const tNode = stackTexts[i];
                const r = tNode.getBoundingClientRect();
                if (!r || (!r.width && !r.height)) continue;
                const dx = clientX < r.left ? r.left - clientX : (clientX > r.right ? clientX - r.right : 0);
                const dy = clientY < r.top ? r.top - clientY : (clientY > r.bottom ? clientY - r.bottom : 0);
                const dist = Math.hypot(dx, dy);
                const centerDist = Math.hypot(clientX - (r.left + r.width / 2), clientY - (r.top + r.height / 2));
                if (!bestStack ||
                    dist < bestStack.dist - 0.25 ||
                    (Math.abs(dist - bestStack.dist) <= 0.25 &&
                        (centerDist < bestStack.centerDist - 0.25 ||
                            (Math.abs(centerDist - bestStack.centerDist) <= 0.25 && i < bestStack.i)))) {
                    bestStack = { tNode, dist, centerDist, i };
                }
            }
            return formatTextResult(bestStack?.tNode || stackTexts[0], bestStack?.dist || 0);
        }

        // Stage 2: Exact bbox interior first, then adaptive nearest-distance fallback only when no concrete shape blocks it.
        const blockingShape = topConcrete || directConcreteShape;
        const useStrictOnly = strictOnly || Boolean(blockingShape);
        const strictEps = 0.75;
        const maxFuzzyTol = useStrictOnly
            ? strictEps
            : Math.max(strictEps, Math.min(Number.isFinite(screenTolerance) ? screenTolerance : 5, 5));
        const texts = textHitIndex ? textHitIndex.query(clientX, clientY, maxFuzzyTol)
            : Array.from(liveSvg.querySelectorAll('text')).reverse();

        let bestStrict = null;
        let bestFuzzy = null;
        for (let idx = 0; idx < texts.length; idx++) {
            const textNode = texts[idx];
            if (!allowText(textNode)) continue;
            const cs = getComputedStyle(textNode);
            if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) continue;
            if (blockingShape && hasOpaqueFill(blockingShape) && blockingShape !== textNode &&
                (textNode.compareDocumentPosition(blockingShape) & Node.DOCUMENT_POSITION_FOLLOWING)) {
                continue;
            }
            try {
                const bbox = textNode.getBBox();
                const ctm = textNode.getScreenCTM();
                if (!ctm) continue;
                const inv = ctm.inverse();
                const localX = inv.a * clientX + inv.c * clientY + inv.e;
                const localY = inv.b * clientX + inv.d * clientY + inv.f;
                const sx = Math.max(0.0001, Math.hypot(ctm.a, ctm.b));
                const sy = Math.max(0.0001, Math.hypot(ctm.c, ctm.d));
                const dxLocal = localX < bbox.x ? bbox.x - localX : (localX > bbox.x + bbox.width ? localX - (bbox.x + bbox.width) : 0);
                const dyLocal = localY < bbox.y ? bbox.y - localY : (localY > bbox.y + bbox.height ? localY - (bbox.y + bbox.height) : 0);
                const dxPx = dxLocal * sx;
                const dyPx = dyLocal * sy;
                const distPx = Math.hypot(dxPx, dyPx);

                if (dxPx <= strictEps && dyPx <= strictEps) {
                    const centerDist = Math.hypot(
                        (localX - (bbox.x + bbox.width / 2)) * sx,
                        (localY - (bbox.y + bbox.height / 2)) * sy
                    );
                    if (!bestStrict ||
                        distPx < bestStrict.distPx - 0.25 ||
                        (Math.abs(distPx - bestStrict.distPx) <= 0.25 &&
                            (centerDist < bestStrict.centerDist - 0.5 ||
                                (Math.abs(centerDist - bestStrict.centerDist) <= 0.5 && idx < bestStrict.idx)))) {
                        bestStrict = { textNode, distPx, centerDist, idx };
                    }
                } else if (!useStrictOnly) {
                    const screenH = Math.max(0, bbox.height * sy);
                    const adaptiveTol = Math.min(maxFuzzyTol, Math.max(1.5, screenH * 0.25));
                    if (dxPx <= adaptiveTol && dyPx <= adaptiveTol) {
                        if (!bestFuzzy ||
                            distPx < bestFuzzy.distPx - 0.5 ||
                            (Math.abs(distPx - bestFuzzy.distPx) <= 0.5 && idx < bestFuzzy.idx)) {
                            bestFuzzy = { textNode, distPx, idx };
                        }
                    }
                }
            } catch (_) {}
        }

        const chosen = bestStrict || bestFuzzy;
        if (!chosen) return null;
        return formatTextResult(chosen.textNode, chosen.distPx);
    }

    function resolvePointerHit(e) {
        const direct = findEditableTarget(e.target);
        const directTag = (direct?.tagName || '').toLowerCase();
        const rawShape = e.target?.closest?.('rect,circle,ellipse,line,path,polyline,polygon,image') || null;
        const concreteShape = isConcreteVisibleShape(rawShape) ? rawShape : null;

        const strictText = findTextTargetAtPoint(e.clientX, e.clientY, true, 0.75, {
            strictOnly: true,
            directConcreteShape: concreteShape
        });
        if (strictText) {
            return { target: findEditableTarget(strictText) || strictText, textNode: strictText };
        }
        if (directTag === 'text' || directTag === 'tspan') {
            const textNode = directTag === 'tspan' ? (direct.closest('text') || direct) : direct;
            return { target: direct, textNode };
        }
        if (concreteShape && direct) {
            return { target: direct, textNode: null };
        }
        const fuzzyText = findTextTargetAtPoint(e.clientX, e.clientY, true, 5, {
            strictOnly: false,
            returnDetail: true
        });
        const nearStroke = findStrokeTargetAtPoint(e.clientX, e.clientY, 5);
        if (nearStroke && (!fuzzyText || nearStroke.distPx <= fuzzyText.distPx)) {
            return { target: nearStroke.target, textNode: null };
        }
        if (fuzzyText) {
            return { target: findEditableTarget(fuzzyText.node) || fuzzyText.node, textNode: fuzzyText.node };
        }
        return { target: direct, textNode: null };
    }

    function findEditableTargetAtPointer(e) {
        return resolvePointerHit(e).target;
    }

    function beginInlineTextEditAtPointer(e, knownTextNode = null) {
        const textNode = knownTextNode || resolvePointerHit(e).textNode;
        if (!textNode) return false;
        const pt = getPointInSvg(e);
        selectElement(textNode);
        syncPropsFromElement(textNode);
        startInlineTextEdit(pt, textNode);
        return true;
    }

    function selectedTextElement() {
        const candidates = selectedEls.length ? selectedEls : (selectedEl ? [selectedEl] : []);
        for (const candidate of candidates) {
            const tag = candidate?.tagName?.toLowerCase();
            if (tag === 'text') return candidate;
            if (tag === 'tspan') return candidate.closest('text');
        }
        return null;
    }

    function showTextEditPanel(textEl = selectedTextElement()) {
        if (textEl && isElementLocked(textEl)) {editorTools?.notify(ctx.currentLang==='zh'?'请先解锁文字对象':'Unlock the text object first');return;}
        const isZh = ctx.currentLang === 'zh';
        overlay.querySelectorAll('.r-ve-text-panel').forEach(panel => {
            panel._flushLiveChanges?.();
            panel._clearRangeSelection?.();
            panel.remove();
        });
        overlay.querySelectorAll('.r-ve-inline-editor').forEach(editor => editor._commit?.());

        const panel = document.createElement('div');
        panel.className = 'r-ve-text-panel';
        const style = textEl ? getComputedStyle(textEl) : null;
        const currentFont = textEl?.getAttribute('font-family') || style?.fontFamily || fontFamilySelect.value;
        // Computed size reflects inline/class styles that can override the
        // SVG presentation attribute on imported plotting text.
        const currentSize = parseFloat(style?.fontSize || textEl?.getAttribute('font-size') || fontSizeInput.value) || 16;
        const currentWeight = textEl?.getAttribute('font-weight') || style?.fontWeight || 'normal';
        const currentStyle = textEl?.getAttribute('font-style') || style?.fontStyle || 'normal';
        const currentSpacing = parseFloat(textEl?.getAttribute('letter-spacing') || style?.letterSpacing) || 0;
        const storedLineHeight = parseFloat(textEl?.getAttribute('data-ve-line-height'));
        const cssLineHeight = parseFloat(style?.lineHeight);
        const currentLineHeight = Number.isFinite(storedLineHeight)
            ? storedLineHeight
            : Number.isFinite(cssLineHeight) && currentSize > 0 ? cssLineHeight / currentSize : 1.2;
        const currentAnchor = textEl?.getAttribute('text-anchor') || style?.textAnchor || 'start';
        let currentColor = textEl?.getAttribute('fill') || style?.fill || fillInput.value || '#000000';
        try { currentColor = rgbToHex(currentColor); } catch (_) { currentColor = '#000000'; }
        if (!/^#[0-9a-f]{6}$/i.test(currentColor)) currentColor = '#000000';
        const normalizedFamily = value=>value.split(',')[0].trim().replace(/["']/g,'').toLowerCase();
        let fontMatched = false;
        let fontOptions = Array.from(fontFamilySelect.options).map(option => {
            const selected = normalizedFamily(currentFont) === normalizedFamily(option.value);
            fontMatched ||= selected;
            return `<option value="${escapeHtml(option.value)}"${selected ? ' selected' : ''}>${escapeHtml(option.textContent)}</option>`;
        }).join('');
        if (!fontMatched) fontOptions += `<option value="${escapeHtml(currentFont)}" selected>${escapeHtml(currentFont)}</option>`;

        panel.innerHTML = `
            <div class="r-ve-text-panel-head">
                <span><span class="r-ve-text-panel-t">T</span> ${isZh ? '文本编辑' : 'Text Editor'}</span>
                <button type="button" class="r-ve-text-panel-close" title="${isZh ? '关闭' : 'Close'}"><i class="fas fa-times"></i></button>
            </div>
            <div class="r-ve-text-panel-hint">${textEl
                ? (isZh ? '拖选局部文字后可单独修改字体、字号、颜色、粗体和斜体；没有选区时作用于全文。' : 'Select a text range to format it independently; without a range, formatting applies to all text.')
                : (isZh ? '请先在画布中选中一个文本元素。' : 'Select a text element on the canvas first.')}</div>
            <label class="r-ve-text-panel-label">${isZh ? '文本内容' : 'Content'}</label>
            <div class="r-ve-text-panel-content-wrap">
                <textarea class="r-ve-text-panel-content" ${textEl ? '' : 'disabled'} spellcheck="false"></textarea>
                <div class="r-ve-text-panel-selection-mirror" aria-hidden="true"></div>
            </div>
            <div class="r-ve-text-panel-grid">
                <label>${isZh ? '字体' : 'Font'}<select class="r-ve-text-panel-font" ${textEl ? '' : 'disabled'}>${fontOptions}</select></label>
                <label>${isZh ? '字号' : 'Size'}<input class="r-ve-text-panel-size" type="number" min="1" max="1000" step="1" value="${currentSize}" ${textEl ? '' : 'disabled'}></label>
                <label>${isZh ? '行距' : 'Line height'}<input class="r-ve-text-panel-lineheight" type="number" min="0.5" max="5" step="0.05" value="${Number(currentLineHeight.toFixed(2))}" ${textEl ? '' : 'disabled'}></label>
                <label>${isZh ? '字距' : 'Letter spacing'}<input class="r-ve-text-panel-spacing" type="number" min="-100" max="500" step="0.1" value="${currentSpacing}" ${textEl ? '' : 'disabled'}></label>
                <label>${isZh ? '颜色' : 'Color'}<input class="r-ve-text-panel-color" type="color" value="${currentColor}" ${textEl ? '' : 'disabled'}></label>
            </div>
            <div class="r-ve-text-panel-actions-row">
                <button type="button" class="r-ve-text-format${currentWeight === 'bold' || parseInt(currentWeight) >= 700 ? ' active' : ''}" data-format="bold" ${textEl ? '' : 'disabled'}><b>B</b></button>
                <button type="button" class="r-ve-text-format${currentStyle === 'italic' ? ' active' : ''}" data-format="italic" ${textEl ? '' : 'disabled'}><i>I</i></button>
                <button type="button" class="r-ve-text-script" data-script="super" ${textEl ? '' : 'disabled'}>x²</button>
                <button type="button" class="r-ve-text-script" data-script="sub" ${textEl ? '' : 'disabled'}>x₂</button>
                <button type="button" class="r-ve-text-script" data-script="0" ${textEl ? '' : 'disabled'}>${isZh?'正常':'Normal'}</button>
                <span class="r-ve-text-panel-divider"></span>
                <button type="button" class="r-ve-text-align${currentAnchor === 'start' ? ' active' : ''}" data-anchor="start" title="${isZh ? '左对齐' : 'Align left'}" ${textEl ? '' : 'disabled'}><i class="fas fa-align-left"></i></button>
                <button type="button" class="r-ve-text-align${currentAnchor === 'middle' ? ' active' : ''}" data-anchor="middle" title="${isZh ? '居中对齐' : 'Align center'}" ${textEl ? '' : 'disabled'}><i class="fas fa-align-center"></i></button>
                <button type="button" class="r-ve-text-align${currentAnchor === 'end' ? ' active' : ''}" data-anchor="end" title="${isZh ? '右对齐' : 'Align right'}" ${textEl ? '' : 'disabled'}><i class="fas fa-align-right"></i></button>
            </div>
        `;
        overlay.appendChild(panel);

        const contentInput = panel.querySelector('.r-ve-text-panel-content');
        const selectionMirror = panel.querySelector('.r-ve-text-panel-selection-mirror');
        contentInput.value = textEl ? getSvgTextContent(textEl) : '';
        let previousPanelText = contentInput.value;
        let richRuns = textEl ? getSvgRichTextRuns(textEl, previousPanelText) : [];
        let savedTextSelection = { start: 0, end: 0 };
        const renderPersistentPanelSelection = () => {
            const start = Math.max(0, Math.min(contentInput.value.length, savedTextSelection.start));
            const end = Math.max(start, Math.min(contentInput.value.length, savedTextSelection.end));
            const showMirror = document.activeElement !== contentInput && end > start;
            selectionMirror.replaceChildren();
            selectionMirror.classList.toggle('visible', showMirror);
            contentInput.classList.toggle('has-persistent-selection', showMirror);
            if (!showMirror) return;
            selectionMirror.append(document.createTextNode(contentInput.value.slice(0, start)));
            const selectedRange = document.createElement('span');
            selectedRange.className = 'r-ve-text-panel-selected-range';
            selectedRange.textContent = contentInput.value.slice(start, end);
            selectionMirror.append(selectedRange, document.createTextNode(contentInput.value.slice(end)));
            selectionMirror.scrollTop = contentInput.scrollTop;
            selectionMirror.scrollLeft = contentInput.scrollLeft;
        };
        const syncRangeSelectionDisplays = () => {
            renderPersistentPanelSelection();
            renderCanvasTextRangeSelection(textEl, savedTextSelection.start, savedTextSelection.end);
        };
        const rememberTextSelection = () => {
            savedTextSelection = {
                start: contentInput.selectionStart ?? 0,
                end: contentInput.selectionEnd ?? contentInput.selectionStart ?? 0
            };
            syncRangeSelectionDisplays();
        };
        ['select', 'keyup', 'mouseup', 'focus'].forEach(type => contentInput.addEventListener(type, rememberTextSelection));
        contentInput.addEventListener('blur', () => requestAnimationFrame(syncRangeSelectionDisplays));
        contentInput.addEventListener('scroll', renderPersistentPanelSelection);
        let liveChangeTimer = null;
        let hasUnsavedLiveChanges = false;
        const flushLiveChanges = () => {
            if (liveChangeTimer) clearTimeout(liveChangeTimer);
            liveChangeTimer = null;
            if (!hasUnsavedLiveChanges) return;
            hasUnsavedLiveChanges = false;
            saveState();
        };
        const scheduleLiveSave = () => {
            hasUnsavedLiveChanges = true;
            if (liveChangeTimer) clearTimeout(liveChangeTimer);
            liveChangeTimer = setTimeout(flushLiveChanges, 500);
        };
        panel._flushLiveChanges = flushLiveChanges;
        panel._clearRangeSelection = () => {
            activeTextRangeSelection = null;
            textRangeHighlightLayer?.replaceChildren();
        };
        panel.addEventListener('mousedown', event => event.stopPropagation());
        panel.addEventListener('contextmenu', event => event.stopPropagation());
        panel.querySelector('.r-ve-text-panel-close').onclick = () => {
            flushLiveChanges();
            panel._clearRangeSelection();
            panel.remove();
        };

        const applyLiveTextChanges = (preservedHorizontalBox = null) => {
            if (!textEl || !liveSvg?.contains(textEl)) return;
            const rawSize = parseFloat(panel.querySelector('.r-ve-text-panel-size').value);
            const rawLineHeight = parseFloat(panel.querySelector('.r-ve-text-panel-lineheight').value);
            const rawSpacing = parseFloat(panel.querySelector('.r-ve-text-panel-spacing').value);
            const size = Number.isFinite(rawSize) ? Math.max(1, rawSize) : currentSize;
            const lineHeight = Number.isFinite(rawLineHeight) ? Math.max(0.5, Math.min(5, rawLineHeight)) : currentLineHeight;
            const spacing = Number.isFinite(rawSpacing) ? rawSpacing : currentSpacing;
            const anchor = panel.querySelector('.r-ve-text-align.active')?.dataset.anchor || 'start';
            const font = panel.querySelector('.r-ve-text-panel-font').value;
            const color = panel.querySelector('.r-ve-text-panel-color').value;
            const isBold = panel.querySelector('[data-format="bold"]').classList.contains('active');
            const isItalic = panel.querySelector('[data-format="italic"]').classList.contains('active');

            setSvgTextContent(textEl, contentInput.value, lineHeight, richRuns);
            // Font family/size/fill/weight/style are character attributes.
            // They are stored on rich tspan runs by applySelectionStyle;
            // keeping the parent unchanged prevents an inherited value from
            // formatting characters outside the selected range.
            textEl.setAttribute('letter-spacing', spacing);
            textEl.setAttribute('text-anchor', anchor);
            textEl.style.setProperty('text-anchor', anchor);
            textEl.querySelectorAll('tspan').forEach(span => {
                span.removeAttribute('textLength');
                span.removeAttribute('lengthAdjust');
            });
            if (preservedHorizontalBox) {
                // Paragraph alignment must rearrange glyphs inside the
                // current text box, not move the text object itself. SVG's
                // text-anchor works around x, so compensate x with the
                // box's left/centre/right edge before redrawing selection.
                const anchorX = anchor === 'end'
                    ? preservedHorizontalBox.x + preservedHorizontalBox.width
                    : anchor === 'middle'
                        ? preservedHorizontalBox.x + preservedHorizontalBox.width / 2
                        : preservedHorizontalBox.x;
                textEl.setAttribute('x', anchorX);
                textEl.querySelectorAll(':scope > tspan[data-ve-line-start="true"]').forEach(span => span.setAttribute('x', anchorX));
            }
            textEl.style.pointerEvents = 'all';
            textEl.style.cursor = 'pointer';
            if (selectedEls.includes(textEl)) showSelBoxForElement(textEl, 2);
            else refreshSelectionHighlights();
            renderCanvasTextRangeSelection(textEl, savedTextSelection.start, savedTextSelection.end);
            scheduleLiveSave();
        };

        const selectedTextRange = () => {
            const start = Math.max(0, Math.min(contentInput.value.length, savedTextSelection.start));
            const end = Math.max(start, Math.min(contentInput.value.length, savedTextSelection.end));
            return end > start ? { start, end } : { start: 0, end: contentInput.value.length };
        };
        const applySelectionStyle = (patch, restoreTextFocus = false) => {
            const range = selectedTextRange();
            richRuns = applyRichTextStyle(richRuns, contentInput.value.length, range.start, range.end, patch);
            applyLiveTextChanges();
            syncRangeSelectionDisplays();
            if (restoreTextFocus) {
                requestAnimationFrame(() => {
                    contentInput.focus();
                    contentInput.setSelectionRange(savedTextSelection.start, savedTextSelection.end);
                    syncRangeSelectionDisplays();
                });
            }
        };

        contentInput.addEventListener('input', () => {
            richRuns = reconcileRichTextRuns(richRuns, previousPanelText, contentInput.value);
            previousPanelText = contentInput.value;
            rememberTextSelection();
            applyLiveTextChanges();
            syncRangeSelectionDisplays();
        });
        panel.querySelector('.r-ve-text-panel-font').addEventListener('change', event => applySelectionStyle({ fontFamily: event.target.value }));
        panel.querySelector('.r-ve-text-panel-size').addEventListener('input', event => {
            const size = parseFloat(event.target.value);
            if (Number.isFinite(size)) applySelectionStyle({ fontSize: Math.max(1, size) });
        });
        panel.querySelector('.r-ve-text-panel-lineheight').addEventListener('input', () => applyLiveTextChanges());
        panel.querySelector('.r-ve-text-panel-spacing').addEventListener('input', () => applyLiveTextChanges());
        panel.querySelector('.r-ve-text-panel-color').addEventListener('input', event => applySelectionStyle({ fill: event.target.value }));
        panel.querySelectorAll('.r-ve-text-format').forEach(button => {
            button.onclick = () => {
                button.classList.toggle('active');
                const patch = button.dataset.format === 'bold'
                    ? { fontWeight: button.classList.contains('active') ? 'bold' : 'normal' }
                    : { fontStyle: button.classList.contains('active') ? 'italic' : 'normal' };
                applySelectionStyle(patch, true);
            };
        });
        panel.querySelectorAll('.r-ve-text-align').forEach(button => {
            button.onclick = () => {
                let horizontalBox = null;
                try {
                    const box = textEl?.getBBox();
                    if (box) horizontalBox = { x: box.x, width: box.width };
                } catch (_) {}
                panel.querySelectorAll('.r-ve-text-align').forEach(item => item.classList.remove('active'));
                button.classList.add('active');
                applyLiveTextChanges(horizontalBox);
            };
        });
        panel.querySelectorAll('.r-ve-text-script').forEach(button => {
            button.onclick = () => applySelectionStyle({baselineShift:button.dataset.script,
                fontSize:button.dataset.script==='0'?currentSize:currentSize*.7},true);
        });
        const baselineLabel = document.createElement('label');
        baselineLabel.textContent = isZh?'基线偏移（pt）':'Baseline shift (pt)';
        const baselineInput = document.createElement('input');
        baselineInput.type='number';baselineInput.step='.1';baselineInput.value='0';
        baselineInput.onchange=()=>{const value=parseFloat(baselineInput.value);if(Number.isFinite(value))applySelectionStyle({baselineShift:String(value*96/72)},true);};
        baselineLabel.appendChild(baselineInput);panel.querySelector('.r-ve-text-panel-grid').appendChild(baselineLabel);
        const fontWarning = document.createElement('p');fontWarning.className='ve-font-warning';panel.appendChild(fontWarning);
        const warnFont = () => {
            const family=panel.querySelector('.r-ve-text-panel-font').value.split(',')[0].trim().replace(/["']/g,'');
            const available=require('./vector-fonts').available(family);
            fontWarning.textContent=available?'':(isZh?'此字体可能不可用，显示和导出可能使用替代字体：':'This font may be unavailable; display and export may substitute it: ')+family;
        };
        panel.querySelector('.r-ve-text-panel-font').addEventListener('change',warnFont);
        warnFont();
        requestAnimationFrame(() => contentInput.focus());
    }

    // ===== RIGHT-CLICK CONTEXT MENU =====
    function showContextMenu(e) {
        hideContextMenu();
        e.preventDefault();
        const isBg = selectedEl && selectedEl.getAttribute('data-role') === 'background';
        const isZh = ctx.currentLang === 'zh';
        const hasMulti = selectedEls.length > 1;
        const isGroup = selectedEl && selectedEl.tagName.toLowerCase() === 'g' && selectedEl.getAttribute('data-role') !== 'background';
        const contextText = !hasMulti ? selectedTextElement() : null;
        const items = [
            { icon: 'fa-arrow-up',      label: isZh ? '上移一层' : 'Bring Forward',      action: 'up',       disabled: !selectedEl || isBg },
            { icon: 'fa-arrow-down',    label: isZh ? '下移一层' : 'Send Backward',       action: 'down',     disabled: !selectedEl || isBg },
            { icon: 'fa-angle-double-up', label: isZh ? '移到最顶层' : 'Bring to Front',  action: 'top',      disabled: !selectedEl || isBg },
            { icon: 'fa-angle-double-down', label: isZh ? '移到最底层' : 'Send to Back',  action: 'bottom',   disabled: !selectedEl || isBg },
            { sep: true },
            { icon: 'fa-clone',         label: isZh ? '复制元素' : 'Duplicate',            action: 'dup',      disabled: !selectedEl || isBg },
            { icon: 'fa-copy',          label: isZh ? '复制' : 'Copy (Ctrl+C)',            action: 'copy',     disabled: !selectedEl },
            { icon: 'fa-paste',         label: isZh ? '粘贴' : 'Paste (Ctrl+V)',           action: 'paste',    disabled: false },
            { sep: true },
            { icon: 'fa-object-group',  label: isZh ? '组合 (Ctrl+G)' : 'Group (Ctrl+G)',  action: 'group',    disabled: !hasMulti },
            { icon: 'fa-object-ungroup', label: isZh ? '解组合 (Ctrl+Shift+G)' : 'Ungroup (Ctrl+Shift+G)', action: 'ungroup', disabled: !isGroup },
            ...(editorTools?.contextItems() || []),
            { sep: true },
            { icon: 'fa-crosshairs',    label: isZh ? '多选同类型' : 'Select Same Type',   action: 'sel-type', disabled: !selectedEl || isBg },
            { icon: 'fa-fill-drip',     label: isZh ? '多选同填充' : 'Select Same Fill',   action: 'sel-fill', disabled: !selectedEl || isBg },
            { icon: 'fa-border-style',  label: isZh ? '多选同描边' : 'Select Same Stroke', action: 'sel-stroke', disabled: !selectedEl || isBg },
            { icon: 'fa-layer-group',   label: isZh ? '多选同类(类型+颜色)' : 'Select Similar', action: 'sel-similar', disabled: !selectedEl || isBg },
            { sep: true },
            { icon: 'fa-sync-alt',      label: isZh ? '旋转...' : 'Rotate...',             action: 'rotate',   disabled: !selectedEl || isBg },
            { icon: 'fa-lock',          label: isZh ? '锁定/解锁' : 'Lock/Unlock',         action: 'lock',     disabled: !selectedEl },
            { icon: 'fa-eye-slash',     label: isZh ? '隐藏' : 'Hide',                     action: 'hide',     disabled: !selectedEl || isBg },
            { sep: true },
            ...(contextText ? [{ icon: 'fa-font', label: isZh ? '文本编辑…' : 'Edit Text…', action: 'edit-text', disabled: false }] : []),
            { icon: 'fa-trash',         label: isZh ? '删除' : 'Delete',                   action: 'delete',   disabled: !selectedEl || isBg },
        ];

        ctxMenu = document.createElement('div');
        ctxMenu.className = 'r-ve-ctx-menu';
        ctxMenu.style.cssText = `position:fixed;left:${e.clientX}px;top:${e.clientY}px;z-index:80000;pointer-events:auto;`;

        items.forEach(it => {
            if (it.sep) {
                const sep = document.createElement('div');
                sep.className = 'r-ve-ctx-sep';
                ctxMenu.appendChild(sep);
                return;
            }
            const row = document.createElement('div');
            row.className = 'r-ve-ctx-item' + (it.disabled ? ' disabled' : '');
            row.dataset.action = it.action;
            row.innerHTML = `<i class="fas ${it.icon}"></i> ${it.label}`;
            if (!it.disabled) row.onclick = () => { if(it.run)it.run();else execCtxAction(it.action);hideContextMenu(); };
            ctxMenu.appendChild(row);
        });

        overlay.appendChild(ctxMenu);
        // Reposition if off-screen
        requestAnimationFrame(() => {
            if (!ctxMenu) return;
            const r = ctxMenu.getBoundingClientRect();
            if (r.right > window.innerWidth) ctxMenu.style.left = Math.max(4,window.innerWidth - r.width - 4) + 'px';
            if (r.bottom > window.innerHeight) ctxMenu.style.top = Math.max(4,window.innerHeight - r.height - 4) + 'px';
        });
    }

    function hideContextMenu() {
        if (ctxMenu) { ctxMenu.remove(); ctxMenu = null; }
    }

    let clipboardEl = null;
    let clipboardEls = null;

    function reorderSelected(action) {
        const roots = getTopLevelEls(selectedEls).filter(el => !isElementLocked(el) && el.getAttribute('data-role') !== 'background');
        const chosen = new Set(roots);
        for (const parent of new Set(roots.map(el => el.parentNode))) {
            const siblings = [...parent.children].filter(el => el.matches('g,rect,circle,ellipse,line,path,polygon,polyline,text,image,use') && el.getAttribute('data-role') !== 'background');
            const selected = siblings.filter(el => chosen.has(el));
            if (action === 'top') selected.forEach(el => parent.appendChild(el));
            else if (action === 'bottom') {
                const first = siblings.find(el => !chosen.has(el));
                if (first) selected.forEach(el => first.before(el));
            } else {
                const up = action === 'up',step = up ? -1 : 1;
                for (let i=up?siblings.length-2:1;up?i>=0:i<siblings.length;i+=step) {
                    const j=i-step,el=siblings[i],neighbor=siblings[j];
                    if (!chosen.has(el) || chosen.has(neighbor)) continue;
                    up ? neighbor.after(el) : neighbor.before(el);
                    [siblings[i],siblings[j]]=[neighbor,el];
                }
            }
        }
        refreshSelectionHighlights();
        saveState(ctx.currentLang === 'zh' ? '调整叠放顺序' : 'Reorder');
    }

    function execCtxAction(action) {
        if (!liveSvg) return;
        const el = selectedEl;
        switch (action) {
            case 'up':
            case 'down':
            case 'top':
            case 'bottom':
                reorderSelected(action);
                break;
            case 'dup':
                if (selectedEls.length > 1) {
                    const duped = [];
                    selectedEls.forEach(sel => {
                        const dup = sel.cloneNode(true);
                        const tr = dup.getAttribute('transform') || '';
                        dup.setAttribute('transform', tr + ' translate(15, 15)');
                        sel.parentNode.insertBefore(dup, sel.nextSibling);
                        duped.push(dup);
                    });
                    saveState(); multiSelect(duped);
                } else if (el) {
                    const dup = el.cloneNode(true);
                    const tr = dup.getAttribute('transform') || '';
                    dup.setAttribute('transform', tr + ' translate(15, 15)');
                    el.parentNode.insertBefore(dup, el.nextSibling);
                    saveState();
                    selectElement(dup);
                }
                break;
            case 'copy':
                if (selectedEls.length > 1) { clipboardEls = selectedEls.map(el => el.cloneNode(true)); clipboardEl = null; }
                else if (el) { clipboardEl = el.cloneNode(true); clipboardEls = null; }
                break;
            case 'paste':
                if (clipboardEls && clipboardEls.length > 0) {
                    const pasted = [];
                    clipboardEls.forEach(cel => {
                        const p = cel.cloneNode(true);
                        const tr = p.getAttribute('transform') || '';
                        p.setAttribute('transform', tr + ' translate(20, 20)');
                        liveSvg.appendChild(p);
                        pasted.push(p);
                    });
                    saveState(); multiSelect(pasted);
                } else if (clipboardEl) {
                    const pasted = clipboardEl.cloneNode(true);
                    const tr = pasted.getAttribute('transform') || '';
                    pasted.setAttribute('transform', tr + ' translate(20, 20)');
                    liveSvg.appendChild(pasted);
                    saveState();
                    selectElement(pasted);
                }
                break;
            case 'lock':
                if (selectedEls.length) {
                    const targets=getTopLevelEls(selectedEls),locked=targets.every(target=>target.getAttribute('data-locked')==='true');
                    targets.forEach(target=>target.setAttribute('data-locked',locked?'false':'true'));
                    refreshSelectionHighlights();saveState();
                    rlog(locked ? (ctx.currentLang==='zh'?'已解锁':'Unlocked') : (ctx.currentLang==='zh'?'已锁定，不可拖动':'Locked'));
                }
                break;
            case 'hide':
                if (selectedEls.length) {
                    getTopLevelEls(selectedEls).filter(target=>!isElementLocked(target)&&target.getAttribute('data-role')!=='background').forEach(target=>target.setAttribute('visibility','hidden'));
                    deselectAll();
                    saveState();
                }
                break;
            case 'edit-text': {
                const textTarget = selectedTextElement();
                if (textTarget) showTextEditPanel(textTarget);
                break;
            }
            case 'delete':
                deleteSelected();
                break;
            case 'group':
                groupSelected();
                break;
            case 'ungroup':
                ungroupSelected();
                break;
            case 'sel-type':
                if (el) selectSimilar('type');
                break;
            case 'sel-fill':
                if (el) selectSimilar('fill');
                break;
            case 'sel-stroke':
                if (el) selectSimilar('stroke');
                break;
            case 'sel-similar':
                if (el) selectSimilar('similar');
                break;
            case 'rotate': {
                // Show rotation dialog
                const isZh = ctx.currentLang === 'zh';
                const rotDialog = document.createElement('div');
                rotDialog.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);' +
                    'background:var(--ve-surface);border:1px solid var(--ve-border);border-radius:8px;padding:18px 24px;z-index:90000;' +
                    'color:var(--ve-text);font-size:14px;min-width:220px;box-shadow:0 6px 24px rgba(38,56,75,.16);';
                rotDialog.innerHTML = `
                    <div style="font-weight:bold;margin-bottom:12px;">${isZh ? '旋转元素' : 'Rotate Element'}</div>
                    <div style="margin-bottom:10px;">
                        <label><input type="radio" name="rot-dir" value="cw" checked> ${isZh ? '顺时针' : 'Clockwise'}</label>
                        <label style="margin-left:14px;"><input type="radio" name="rot-dir" value="ccw"> ${isZh ? '逆时针' : 'Counter-clockwise'}</label>
                    </div>
                    <div style="margin-bottom:14px;">
                        <label>${isZh ? '角度' : 'Angle'}:
                        <input type="number" id="rot-angle-input" value="90" min="0" max="360" step="1"
                            style="width:70px;padding:3px 6px;background:var(--ve-control);color:var(--ve-text);border:1px solid var(--ve-border);border-radius:4px;margin-left:6px;">°</label>
                    </div>
                    <div style="display:flex;gap:8px;justify-content:flex-end;">
                        <button id="rot-cancel-btn" style="padding:5px 14px;background:var(--ve-control);border:1px solid var(--ve-border);color:var(--ve-text);border-radius:4px;cursor:pointer;">${isZh ? '取消' : 'Cancel'}</button>
                        <button id="rot-ok-btn" style="padding:5px 14px;background:#0078d4;border:none;color:#fff;border-radius:4px;cursor:pointer;">${isZh ? '确定' : 'OK'}</button>
                    </div>`;
                (overlay.querySelector('.r-ve-window') || overlay).appendChild(rotDialog);
                const angleInput = rotDialog.querySelector('#rot-angle-input');
                angleInput.focus();
                angleInput.select();
                rotDialog.querySelector('#rot-cancel-btn').onclick = () => rotDialog.remove();
                const applyRotation = () => {
                    let angle = parseFloat(angleInput.value) || 0;
                    const dir = rotDialog.querySelector('input[name="rot-dir"]:checked').value;
                    if (dir === 'ccw') angle = -angle;
                    const targets = selectedEls.length > 0 ? selectedEls : (el ? [el] : []);
                    if (targets.length === 0) { rotDialog.remove(); return; }
                    // Compute visual center of selection in liveSvg space
                    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
                    targets.forEach(t => {
                        const b = getElBoundsInSvg(t);
                        if (b) { minX = Math.min(minX, b.x); minY = Math.min(minY, b.y); maxX = Math.max(maxX, b.x + b.w); maxY = Math.max(maxY, b.y + b.h); }
                    });
                    const svgCx = (minX + maxX) / 2, svgCy = (minY + maxY) / 2;
                    const _sCTM = liveSvg.getScreenCTM();
                    targets.forEach(t => {
                        const orig = t.getAttribute('transform') || '';
                        // Convert rotation center from liveSvg space to element's parent space
                        const pCTM = (t.parentNode && t.parentNode.getScreenCTM) ? t.parentNode.getScreenCTM() : _sCTM;
                        const s2p = pCTM.inverse().multiply(_sCTM);
                        const pcx = s2p.a * svgCx + s2p.c * svgCy + s2p.e;
                        const pcy = s2p.b * svgCx + s2p.d * svgCy + s2p.f;
                        t.setAttribute('transform', `rotate(${angle}, ${pcx}, ${pcy}) ${orig}`);
                        bakeTransformRelative(t);
                    });
                    if (selectedEls.length > 1) multiSelect(selectedEls);
                    else if (selectedEl) selectElement(selectedEl);
                    saveState();
                    rotDialog.remove();
                };
                rotDialog.querySelector('#rot-ok-btn').onclick = applyRotation;
                angleInput.addEventListener('keydown', (ev) => {
                    if (ev.key === 'Enter') applyRotation();
                    if (ev.key === 'Escape') rotDialog.remove();
                });
                break;
            }
        }
    }

    function groupSelected() {
        if (selectedEls.length < 2 || !liveSvg) return;
        if (selectedEls.some(isElementLocked)) return;
        const ns = 'http://www.w3.org/2000/svg';
        const g = document.createElementNS(ns, 'g');
        g.setAttribute('data-user-group', 'true');
        // Insert group before the first selected element
        const firstEl = selectedEls[0];
        firstEl.parentNode.insertBefore(g, firstEl);
        // Move all selected elements into the group
        selectedEls.forEach(el => g.appendChild(el));
        deselectAll();
        selectElement(g);
        saveState();
        rlog(ctx.currentLang === 'zh' ? '已组合 ' + g.children.length + ' 个元素' : 'Grouped ' + g.children.length + ' elements');
    }

    function ungroupSelected() {
        const el = selectedEl;
        if (!el || el.tagName.toLowerCase() !== 'g' || !liveSvg) return;
        if (isElementLocked(el)) return;
        const parent = el.parentNode;
        const nextSib = el.nextSibling;
        const children = Array.from(el.childNodes);
        // Move children out of group
        const movedEls = [];
        children.forEach(child => {
            if (child.nodeType === 1) { // Element nodes only
                // Compose group transform with child transform
                const gTransform = el.getAttribute('transform') || '';
                const cTransform = child.getAttribute('transform') || '';
                if (gTransform) {
                    child.setAttribute('transform', gTransform + ' ' + cTransform);
                    bakeTransformRelative(child);
                }
                movedEls.push(child);
            }
            if (nextSib) parent.insertBefore(child, nextSib);
            else parent.appendChild(child);
        });
        el.remove();
        deselectAll();
        if (movedEls.length > 0) multiSelect(movedEls);
        saveState();
        rlog(ctx.currentLang === 'zh' ? '已解组合' : 'Ungrouped');
    }

    function selectSimilar(mode) {
        if (!selectedEl || !liveSvg) return;
        const refTag = selectedEl.tagName.toLowerCase();
        const refFill = getElColorAttr(selectedEl, 'fill');
        const refStroke = getElColorAttr(selectedEl, 'stroke');

        const editableTags = ['rect','circle','ellipse','line','text','path','polyline','polygon','image','g'];
        const candidates = [];
        editableTags.forEach(tag => {
            liveSvg.querySelectorAll(tag).forEach(el => {
                if (el.closest('defs') || el.closest('clipPath') || el.closest('mask')) return;
                if (el.getAttribute('data-role') === 'background') return;
                if (el.getAttribute('visibility') === 'hidden') return;
                let match = false;
                if (mode === 'type') match = (el.tagName.toLowerCase() === refTag);
                else if (mode === 'fill') match = (getElColorAttr(el, 'fill') === refFill);
                else if (mode === 'stroke') match = (getElColorAttr(el, 'stroke') === refStroke);
                else if (mode === 'similar') match = (el.tagName.toLowerCase() === refTag && getElColorAttr(el, 'fill') === refFill && getElColorAttr(el, 'stroke') === refStroke);
                if (match) candidates.push(el);
            });
        });
        if (candidates.length > 0) {
            multiSelect(candidates);
            rlog((ctx.currentLang==='zh' ? '已选中 ' : 'Selected ') + candidates.length + (ctx.currentLang==='zh' ? ' 个同类元素' : ' similar elements'));
        }
    }

    function getElColorAttr(el, attr) {
        const val = el.getAttribute(attr) || el.style[attr] || getComputedStyle(el)[attr] || 'none';
        try { return rgbToHex(val); } catch(e) { return val; }
    }

    canvasWrap.addEventListener('contextmenu', (e) => {
        if (e.target.closest('.ve-workbench-panel,.ve-confirm')) return;
        editorTools?.finishPath();
        e.preventDefault();
        e.stopPropagation();
        // If right-clicking on an element, select it first
        const target = resolvePointerHit(e).target;
        if (target) {
            const isSelected = selectedEls.includes(target);
            if (!isSelected) selectElement(target);
        }
        showContextMenu(e);
    });

    // Menus close when interacting elsewhere, including the top toolbar.
    document.addEventListener('mousedown', (e) => {
        if (ctxMenu && !ctxMenu.contains(e.target)) hideContextMenu();
    }, {capture:true,signal:editorEvents.signal});

    // ===== TOOL SWITCHING =====
    let polygonSides = 6; // default polygon sides
    const shapeButton=overlay.querySelector('.ve-shape-tool'),shapeMenu=overlay.querySelector('.ve-shape-menu');
    const shapeTools=[
        ['rectangle','矩形','Rectangle','<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="6.5" width="18" height="11" rx="1" /></svg>'],
        ['square','正方形','Square','<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="1" /></svg>'],
        ['circle','椭圆','Ellipse','<svg viewBox="0 0 24 24" aria-hidden="true"><ellipse cx="12" cy="12" rx="9" ry="6" /></svg>'],
        ['polygon','多边形','Polygon','<i class="fas fa-draw-polygon" aria-hidden="true"></i>']
    ];
    const shapeLabel=item=>item[ctx.currentLang==='zh'?1:2];
    shapeMenu.innerHTML=shapeTools.map(item=>`<button type="button" role="menuitem" data-shape-tool="${item[0]}">${item[3]}${shapeLabel(item)}</button>`).join('');
    function closeShapeMenu(){shapeMenu.hidden=true;shapeButton.setAttribute('aria-expanded','false');}
    listen(shapeButton,'contextmenu',event=>{
        event.preventDefault();event.stopPropagation();shapeMenu.hidden=!shapeMenu.hidden;
        shapeButton.setAttribute('aria-expanded',String(!shapeMenu.hidden));
        if(!shapeMenu.hidden)shapeMenu.querySelector(`[data-shape-tool="${shapeButton.dataset.tool}"]`).focus();
    });
    listen(document,'mousedown',event=>{if(!event.target.closest('.ve-shape-group'))closeShapeMenu();},{capture:true});
    listen(shapeMenu,'keydown',event=>{
        const items=[...shapeMenu.querySelectorAll('button')],at=items.indexOf(document.activeElement);
        if(['ArrowUp','ArrowDown'].includes(event.key)){event.preventDefault();event.stopPropagation();items[(at+(event.key==='ArrowUp'?items.length-1:1))%items.length].focus();}
        if(event.key==='Escape'){event.preventDefault();event.stopPropagation();closeShapeMenu();shapeButton.focus();}
    });
    shapeMenu.querySelectorAll('button').forEach(button=>{button.onclick=async()=>{
        closeShapeMenu();
        const item=shapeTools.find(item=>item[0]===button.dataset.shapeTool);
        if(!await chooseCanvasTool(item[0],shapeButton))return;
        shapeButton.dataset.tool=item[0];shapeButton.innerHTML=item[3];
        shapeButton.title=shapeLabel(item)+(ctx.currentLang==='zh'?'；右键展开工具集':'; right-click for tools');
        shapeButton.setAttribute('aria-label',shapeButton.title);shapeButton.blur();
    };});

    // Custom polygon sides dialog (replaces prompt() which doesn't work in Electron)
    function showPolygonSidesDialog(defaultSides) {
        return new Promise((resolve) => {
            const isZh = ctx.currentLang === 'zh';
            const dlg = document.createElement('dialog');
            dlg.className = 'native-category-dialog';
            dlg.style.cssText = 'border:none; border-radius:10px; padding:0; background:#fff; box-shadow:0 6px 24px rgba(38,56,75,.16); z-index:200000; min-width:280px;';
            dlg.innerHTML = `
                <div style="padding:14px 18px 8px; font-size:15px; font-weight:600; color:#333; border-bottom:1px solid #eee;">
                    ${isZh ? '多边形边数' : 'Polygon Sides'}
                </div>
                <div style="padding:14px 18px;">
                    <label style="font-size:13px; color:#555;">${isZh ? '请输入边数 (最小为3):' : 'Enter number of sides (min 3):'}</label>
                    <input type="number" min="3" max="100" value="${defaultSides}" style="width:100%; box-sizing:border-box; padding:8px 12px; border:1px solid #ccc; border-radius:6px; font-size:14px; outline:none; margin-top:6px;" />
                </div>
                <div style="padding:8px 18px 14px; display:flex; justify-content:flex-end; gap:8px;">
                    <button type="button" class="dlg-cancel" style="padding:5px 14px; border-radius:5px; border:1px solid #ccc; background:#f5f5f5; cursor:pointer; font-size:13px;">${isZh ? '取消' : 'Cancel'}</button>
                    <button type="button" class="dlg-ok" style="padding:5px 14px; border-radius:5px; border:none; background:#1976d2; color:#fff; cursor:pointer; font-size:13px;">${isZh ? '确定' : 'OK'}</button>
                </div>
            `;
            const inp = dlg.querySelector('input');
            const doResolve = (val) => { try { dlg.close(); } catch(e){} try { dlg.remove(); } catch(e){} document.querySelectorAll('[inert]').forEach(el => el.removeAttribute('inert')); document.querySelectorAll('[aria-hidden]').forEach(el => el.removeAttribute('aria-hidden')); resolve(val); };
            dlg.querySelector('.dlg-cancel').onclick = () => doResolve(null);
            dlg.querySelector('.dlg-ok').onclick = () => {
                const v = parseInt(inp.value);
                if (isNaN(v) || v < 3) { inp.style.borderColor = '#e53935'; inp.focus(); return; }
                doResolve(v);
            };
            inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); dlg.querySelector('.dlg-ok').click(); } if (e.key === 'Escape') { e.preventDefault(); doResolve(null); } });
            dlg.addEventListener('cancel', (e) => { e.preventDefault(); doResolve(null); });
            dlg.addEventListener('click', (e) => { if (e.target === dlg) { const r = dlg.getBoundingClientRect(); if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) doResolve(null); } });
            document.body.appendChild(dlg);
            dlg.showModal();
            inp.focus();
            inp.select();
        });
    }

    function activateCanvasTool(tool,btn=overlay.querySelector(`.r-ve-tool[data-tool="${tool}"]`)) {
            closeShapeMenu();
            if (currentTool === 'artboard' && tool !== 'artboard') artboardDrag = null;
            currentTool = tool;
            overlay.querySelectorAll('.r-ve-tool').forEach(b => b.classList.remove('active'));
            btn?.classList.add('active');
            artboardBtn?.setAttribute('aria-pressed', tool === 'artboard' ? 'true' : 'false');
            canvasWrap.classList.toggle('ve-artboard-mode', tool === 'artboard');
            canvasWrap.classList.remove('ve-cursor-locked');canvasWrap.style.removeProperty('--ve-interaction-cursor');
            canvasWrap.style.cursor = (tool === 'select' || tool === 'anchor' || tool === 'artboard') ? 'default' : tool === 'move' ? 'grab' : 'crosshair';
            if (tool === 'artboard') {
                deselectAll();
                setHoveredElement(null);
                refreshArtboardOverlay();
            } else if (artboardOverlayLayer) {
                artboardOverlayLayer.replaceChildren();
            }
            editorTools?.setTool(tool);
    }
    async function chooseCanvasTool(tool,btn){
        if(tool==='polygon'){
            const sides=await showPolygonSidesDialog(polygonSides);
            if(sides===null)return false;
            polygonSides=sides;
        }
        activateCanvasTool(tool,btn);return true;
    }
    overlay.querySelectorAll('.r-ve-tool').forEach(btn => {
        btn.onclick = async () => {
            const tool = btn.dataset.tool;
            btn.blur();
            if (tool === 'undo') { undo(); return; }
            if (tool === 'redo') { redo(); return; }
            if (tool === 'delete') { deleteSelected(); return; }
            if (tool === 'artboard' && currentTool === 'artboard') { activateCanvasTool('select'); return; }
            await chooseCanvasTool(tool,btn);
        };
    });

    const textToolButton = overlay.querySelector('.r-ve-tool[data-tool="text"]');
    if (textToolButton) {
        textToolButton.title = ctx.currentLang === 'zh'
            ? '文本工具（右键打开文本编辑窗口）'
            : 'Text tool (right-click to open text editor)';
        textToolButton.addEventListener('contextmenu', event => {
            event.preventDefault();
            event.stopPropagation();
            hideContextMenu();
            showTextEditPanel();
        });
    }

    function deleteSelected() {
        if(editorTools?.deleteGuide())return;
        if (selectedEls.length > 0) {
            selectedEls.forEach(el => {
                if (el.getAttribute('data-role') === 'background' || isElementLocked(el)) return;
                el.remove();
            });
            deselectAll();
            saveState();
        } else if (selectedEl) {
            if (selectedEl.getAttribute('data-role') === 'background' || isElementLocked(selectedEl)) return;
            selectedEl.remove();
            deselectAll();
            saveState();
        }
    }

    // ===== BOOLEAN OPERATIONS =====
    overlay.querySelectorAll('.r-ve-bool-btn').forEach(btn => {
        btn.onclick = () => {
            btn.blur();
            const op = btn.dataset.bool;
            performBooleanOp(op);
        };
    });

    function elemToPath(el) {
        // Convert basic SVG shapes to path 'd' string
        const tag = el.tagName.toLowerCase();
        if (tag === 'path') return el.getAttribute('d') || '';
        if (tag === 'rect') {
            const x = parseFloat(el.getAttribute('x') || 0);
            const y = parseFloat(el.getAttribute('y') || 0);
            const w = parseFloat(el.getAttribute('width') || 0);
            const h = parseFloat(el.getAttribute('height') || 0);
            const rx = parseFloat(el.getAttribute('rx') || 0);
            const ry = parseFloat(el.getAttribute('ry') || rx);
            if (rx === 0 && ry === 0) {
                return `M${x},${y} L${x+w},${y} L${x+w},${y+h} L${x},${y+h} Z`;
            }
            const r = Math.min(rx, w/2), rr = Math.min(ry, h/2);
            return `M${x+r},${y} L${x+w-r},${y} Q${x+w},${y} ${x+w},${y+rr} L${x+w},${y+h-rr} Q${x+w},${y+h} ${x+w-r},${y+h} L${x+r},${y+h} Q${x},${y+h} ${x},${y+h-rr} L${x},${y+rr} Q${x},${y} ${x+r},${y} Z`;
        }
        if (tag === 'circle') {
            const cx = parseFloat(el.getAttribute('cx') || 0);
            const cy = parseFloat(el.getAttribute('cy') || 0);
            const r = parseFloat(el.getAttribute('r') || 0);
            return `M${cx-r},${cy} A${r},${r} 0 1,0 ${cx+r},${cy} A${r},${r} 0 1,0 ${cx-r},${cy} Z`;
        }
        if (tag === 'ellipse') {
            const cx = parseFloat(el.getAttribute('cx') || 0);
            const cy = parseFloat(el.getAttribute('cy') || 0);
            const rx = parseFloat(el.getAttribute('rx') || 0);
            const ry = parseFloat(el.getAttribute('ry') || 0);
            return `M${cx-rx},${cy} A${rx},${ry} 0 1,0 ${cx+rx},${cy} A${rx},${ry} 0 1,0 ${cx-rx},${cy} Z`;
        }
        if (tag === 'polygon') {
            const pts = el.getAttribute('points') || '';
            const pairs = pts.trim().split(/\s+/).map(p => p.split(','));
            if (pairs.length === 0) return '';
            return 'M' + pairs.map(([x,y]) => `${x},${y}`).join(' L') + ' Z';
        }
        if (tag === 'polyline') {
            const pts = el.getAttribute('points') || '';
            const pairs = pts.trim().split(/\s+/).map(p => p.split(','));
            if (pairs.length === 0) return '';
            return 'M' + pairs.map(([x,y]) => `${x},${y}`).join(' L');
        }
        if (tag === 'line') {
            const x1 = el.getAttribute('x1') || 0, y1 = el.getAttribute('y1') || 0;
            const x2 = el.getAttribute('x2') || 0, y2 = el.getAttribute('y2') || 0;
            return `M${x1},${y1} L${x2},${y2}`;
        }
        return '';
    }

    let booleanBusy = false;
    async function performBooleanOp(op) {
        const isZh = ctx.currentLang === 'zh';
        if (booleanBusy) return;
        const elements = getTopLevelEls(selectedEls).slice();
        if (elements.length < 2 || elements.length > 200) {
            rlog(isZh ? '请选择 2–200 个基本图形' : 'Select 2–200 basic shapes'); return;
        }
        if (elements.some(el => !['rect','circle','ellipse','path','polygon','polyline'].includes(el.tagName.toLowerCase()) ||
            el.closest('[data-locked="true"],[clip-path],[mask],[filter]'))) {
            rlog(isZh ? '请使用未锁定的基本图形；带裁剪、蒙版或滤镜的对象需先解除对应效果。' : 'Use unlocked basic shapes; release clipping, masks or filters first.'); return;
        }
        booleanBusy = true;
        overlay.querySelectorAll('.r-ve-bool-btn').forEach(button => button.disabled = true);
        const before = documentSnapshot();
        try {
            const root = liveSvg.getScreenCTM();
            const paths = elements.map(el => {
                const m = root.inverse().multiply(el.getScreenCTM());
                return {d:elemToPath(el),matrix:[m.a,m.b,m.c,m.d,m.e,m.f],fillRule:getComputedStyle(el).fillRule};
            });
            if (paths.reduce((n,p)=>n+p.d.length,0)>8*1024*1024) throw Error(isZh?'路径数据过大，请分批处理':'Path data is too large; process smaller batches');
            const result = await geometryJobs.run('boolean',{paths,operation:op});
            if (editorEvents.signal.aborted) return;
            if (before !== documentSnapshot() || elements.some(el=>!liveSvg.contains(el))) {
                rlog(isZh ? '运算期间图形已改变，结果未应用，请重试。' : 'Artwork changed during the operation; retry.'); return;
            }
            const first = elements[0], parent = first.parentNode;
            let pathEl = null;
            if (result.d) {
                pathEl = document.createElementNS('http://www.w3.org/2000/svg','path');
                pathEl.setAttribute('d',result.d);
                const m = parent.getScreenCTM().inverse().multiply(liveSvg.getScreenCTM());
                pathEl.setAttribute('transform','matrix('+[m.a,m.b,m.c,m.d,m.e,m.f].join(',')+')');
                const style = getComputedStyle(first);
                for (const name of ['fill','stroke','stroke-width','fill-opacity','stroke-opacity','opacity','stroke-linecap','stroke-linejoin','stroke-dasharray']) {
                    const value = style.getPropertyValue(name).replace(/url\(["']?[^)#]*#([^"')]+)["']?\)/g,'url(#$1)');
                    pathEl.setAttribute(name,value);pathEl.style.setProperty(name,value);
                }
                pathEl.setAttribute('fill-rule','nonzero');
                pathEl.setAttribute('vector-effect','non-scaling-stroke');
                parent.insertBefore(pathEl,first);
            }
            elements.forEach(el=>el.remove());
            deselectAll();if(pathEl)selectElement(pathEl);
            saveState(isZh?'矢量布尔运算':'Vector boolean');
            rlog(isZh ? '✅ 布尔运算完成，结果保留为矢量路径。' : '✅ Boolean completed as an editable vector path.');
        } catch (error) { if(!editorEvents.signal.aborted)editorTools?.notify(error.message); }
        finally {
            booleanBusy = false;
            overlay.querySelectorAll('.r-ve-bool-btn').forEach(button=>button.disabled=false);
        }
    }


    // Apply paint once per gesture; native color dragging commits on change.
    function applyPaint(attr,value,sync=true){
        if(!value.startsWith('url(')&&gradientEditor?.attr===attr)gradientEditor.close();
        const none=value==='none',input=attr==='fill'?fillInput:strokeInput,button=attr==='fill'?fillNoneBtn:strokeNoneBtn;
        if(attr==='fill')fillIsNone=none;else strokeIsNone=none;
        button.classList.toggle('active',none);input.style.opacity=none?'0.3':'1';
        selectedEls.forEach(el=>setAttrOrStyle(el,attr,value));
        if(sync)paintSwatches?.sync();
    }
    fillNoneBtn.onclick=()=>applyPaint('fill',fillIsNone?fillInput.value:'none');
    strokeNoneBtn.onclick=()=>applyPaint('stroke',strokeIsNone?strokeInput.value:'none');
    fillInput.oninput=()=>applyPaint('fill',fillInput.value,false);
    strokeInput.oninput=()=>applyPaint('stroke',strokeInput.value,false);
    strokeWidthInput.oninput = () => { selectedEls.forEach(el => setAttrOrStyle(el, 'stroke-width', strokeWidthInput.value)); };
    opacityInput.oninput = () => {
        const op = getOpacityValue();
        selectedEls.filter(el=>!isElementLocked(el)).forEach(el => { el.setAttribute('opacity', op); el.style.opacity = op; });
    };
    // Font controls (support multi-select)
    const applyToTextEls = (fn) => {
        const targets = selectedEls.length > 0 ? selectedEls : (selectedEl ? [selectedEl] : []);
        targets.forEach(el => {
            if (isElementLocked(el)) return;
            const tag = el.tagName.toLowerCase();
            if (tag === 'text' || tag === 'tspan') fn(el);
        });
    };
    fontSizeInput.oninput = () => {
        applyToTextEls(el => {
            el.setAttribute('font-size', fontSizeInput.value);
            el.style.fontSize = fontSizeInput.value + 'px';
            el.removeAttribute('textLength');
            el.removeAttribute('lengthAdjust');
            el.querySelectorAll('tspan').forEach(ts => {
                ts.setAttribute('font-size', fontSizeInput.value);
                ts.style.fontSize = fontSizeInput.value + 'px';
                ts.removeAttribute('textLength');
                ts.removeAttribute('lengthAdjust');
            });
        });
        if (selectedEls.length > 1) multiSelect(selectedEls);
        else if (selectedEl) selectElement(selectedEl);
    };
    fontFamilySelect.onchange = () => {
        applyToTextEls(el => {
            setAttrOrStyle(el, 'font-family', fontFamilySelect.value);
            el.removeAttribute('textLength');
            el.removeAttribute('lengthAdjust');
            el.querySelectorAll('tspan').forEach(ts => {
                setAttrOrStyle(ts, 'font-family', fontFamilySelect.value);
                ts.removeAttribute('textLength');
                ts.removeAttribute('lengthAdjust');
            });
        });
        if (selectedEls.length > 1) multiSelect(selectedEls);
        else if (selectedEl) selectElement(selectedEl);
    };
    boldBtn.onclick = () => {
        boldBtn.classList.toggle('active');
        const val = boldBtn.classList.contains('active') ? 'bold' : 'normal';
        applyToTextEls(el => {
            setAttrOrStyle(el, 'font-weight', val);
            el.querySelectorAll('tspan').forEach(ts => setAttrOrStyle(ts, 'font-weight', val));
        });
    };
    italicBtn.onclick = () => {
        italicBtn.classList.toggle('active');
        const val = italicBtn.classList.contains('active') ? 'italic' : 'normal';
        applyToTextEls(el => {
            setAttrOrStyle(el, 'font-style', val);
            el.querySelectorAll('tspan').forEach(ts => setAttrOrStyle(ts, 'font-style', val));
        });
    };

    // ===== GRADIENT EDITOR =====
    let gradientCounter = 0;
    function getOrCreateDefs() {
        let defs = liveSvg.querySelector('defs');
        if (!defs) { defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs'); liveSvg.insertBefore(defs, liveSvg.firstChild); }
        return defs;
    }

    function showGradientEditor(target, attr) {
        // target: 'fill' | 'stroke'
        const isZh = ctx.currentLang === 'zh';
        gradientEditor?.close();
        const targets=selectedEls.filter(el=>!isElementLocked(el));
        if(!targets.length)return;

        const panel = document.createElement('div');
        panel.className = 'r-ve-gradient-panel';
        panel.style.cssText = 'position:absolute;top:80px;right:12px;z-index:10000;background:var(--ve-surface);border:1px solid var(--ve-border);border-radius:8px;padding:14px;width:240px;box-shadow:0 8px 24px rgba(38,56,75,.16);color:var(--ve-text);font-size:12px;';
        const title = attr === 'fill' ? (isZh ? '填充渐变' : 'Fill Gradient') : (isZh ? '描边渐变' : 'Stroke Gradient');
        panel.innerHTML = `
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
                <span style="font-weight:700;color:var(--ve-accent);">${title}</span>
                <button class="r-ve-grad-close" style="background:none;border:none;color:var(--ve-muted);cursor:pointer;font-size:14px;"><i class="fas fa-times"></i></button>
            </div>
            <label style="font-size:11px;">${isZh?'类型':'Type'}:</label>
            <div style="display:flex;gap:4px;margin:4px 0 10px;">
                <button class="r-ve-grad-type" data-type="linear" style="flex:1;padding:4px;background:#1976d2;color:#fff;border:1px solid #1976d2;border-radius:3px;cursor:pointer;font-size:11px;">${isZh?'线性':'Linear'}</button>
                <button class="r-ve-grad-type" data-type="radial" style="flex:1;padding:4px;background:var(--ve-control);color:var(--ve-text);border:1px solid var(--ve-border);border-radius:3px;cursor:pointer;font-size:11px;">${isZh?'径向':'Radial'}</button>
            </div>
            <div class="r-ve-grad-angle-wrap">
            <label style="font-size:11px;">${isZh?'角度':'Angle'}: <span class="r-ve-grad-angle-val">0</span>°</label>
            <input type="range" class="r-ve-grad-angle" min="0" max="360" value="0" style="width:100%;margin:4px 0 10px;accent-color:#1976d2;" />
            </div>
            <label style="font-size:11px;">${isZh?'颜色停靠点':'Color Stops'} <span style="color:var(--ve-muted);font-size:10px;">(${isZh?'点击选中，双击改色，拖动调位':'click to select, double-click to color, drag to move'})</span>:</label>
            <div class="r-ve-grad-preview" style="width:100%;height:16px;border-radius:4px;border:1px solid var(--ve-border);margin:8px 0 16px;position:relative;cursor:crosshair;overflow:visible;background:linear-gradient(90deg,#e53935,#1976d2);"></div>
            <div class="r-ve-grad-selected-stop">
                <label>${isZh?'颜色':'Color'}<input class="r-ve-grad-color" type="color" /></label>
                <button class="r-ve-grad-delete" type="button" title="${isZh?'删除选中色标':'Delete selected stop'}" aria-label="${isZh?'删除选中色标':'Delete selected stop'}"><i class="fas fa-trash"></i></button>
                <label>${isZh?'不透明度':'Opacity'}<span><input class="r-ve-grad-opacity" type="number" min="0" max="100" step="1" /> %</span></label>
                <label>${isZh?'位置':'Position'}<span><input class="r-ve-grad-position" type="number" min="0" max="100" step="1" /> %</span></label>
            </div>
        `;
        overlay.querySelector('.r-ve-window').appendChild(panel);

        let gradType = 'linear';
        let gradAngle = 0;
        let originalGradient=null,gradEl=null,frame=0,pending=false,dirty=false,geometryChanged=false,dragCleanup=null;
        const gradId=`bioeng_grad_${++gradientCounter}_${Date.now()}`;
        let stops = [
            { color: '#e53935', offset: 0 },
            { color: '#1976d2', offset: 100 }
        ];

        // Try to read existing gradient from selected element
        if (selectedEl) {
            const val = getComputedStyle(targets[0]).getPropertyValue(attr);
            const match = val.match(/#([^"')]+)["']?\s*\)/);
            if (match) {
                const existGrad = liveSvg.querySelector('#' + CSS.escape(match[1]));
                if (existGrad?.matches('linearGradient,radialGradient')) {
                    originalGradient=existGrad;
                    gradType = existGrad.tagName === 'radialGradient' ? 'radial' : 'linear';
                    if (gradType === 'linear') {
                        const x1 = parseFloat(existGrad.getAttribute('x1') || 0);
                        const y1 = parseFloat(existGrad.getAttribute('y1') || 0);
                        const x2 = parseFloat(existGrad.getAttribute('x2') || 1);
                        const y2 = parseFloat(existGrad.getAttribute('y2') || 0);
                        gradAngle = Math.round(Math.atan2(y2 - y1, x2 - x1) * 180 / Math.PI);
                        if (gradAngle < 0) gradAngle += 360;
                    }
                    const existStops = existGrad.querySelectorAll('stop');
                    if (existStops.length > 0) {
                        stops = [];
                        existStops.forEach(s => {
                            const raw=s.getAttribute('offset')||'0',off=parseFloat(raw);
                            const col = rgbToHex(getComputedStyle(s).stopColor);
                            stops.push({ color: col, offset: Math.max(0,Math.min(100,raw.includes('%')?off:off*100)), opacity:getComputedStyle(s).stopOpacity });
                        });
                    }
                }
            }
        }

        const angleInput = panel.querySelector('.r-ve-grad-angle');
        const angleVal = panel.querySelector('.r-ve-grad-angle-val');
        const preview = panel.querySelector('.r-ve-grad-preview');
        let selectedStop=stops[0];
        const colorInput=panel.querySelector('.r-ve-grad-color');
        const opacityInput=panel.querySelector('.r-ve-grad-opacity');
        const positionInput=panel.querySelector('.r-ve-grad-position');
        const deleteStop=panel.querySelector('.r-ve-grad-delete');
        const stopMarkers=new Map();
        const typeBtns = panel.querySelectorAll('.r-ve-grad-type');

        angleInput.value = gradAngle;
        angleVal.textContent = gradAngle;

        function updateTypeUI() {
            typeBtns.forEach(b => {
                const active = b.dataset.type === gradType;
                b.style.background = active ? '#1976d2' : 'var(--ve-control)';
                b.style.color = active ? '#fff' : 'var(--ve-text)';
                b.style.borderColor = active ? '#1976d2' : 'var(--ve-border)';
            });
            panel.querySelector('.r-ve-grad-angle-wrap').style.display = gradType === 'linear' ? 'block' : 'none';
        }

        // One definition per panel session; pointer input only schedules a frame.
        function flush() {
            cancelAnimationFrame(frame);frame=0;
            if(!pending||editorEvents.signal.aborted)return;
            pending=false;
            const tag=gradType==='linear'?'linearGradient':'radialGradient';
            if(!gradEl){
                gradEl=originalGradient?.cloneNode(true)||document.createElementNS('http://www.w3.org/2000/svg',tag);
                // Cloned stops must not introduce duplicate IDs from imported SVGs.
                gradEl.querySelectorAll('[id]').forEach(node=>node.removeAttribute('id'));
                gradEl.id=gradId;getOrCreateDefs().appendChild(gradEl);
                applyPaint(attr,`url(#${gradId})`,false);
            }
            if(gradEl.tagName!==tag){
                const replacement=document.createElementNS('http://www.w3.org/2000/svg',tag);
                replacement.id=gradId;gradEl.replaceWith(replacement);gradEl=replacement;
            }
            if(geometryChanged||!originalGradient){
                gradEl.removeAttribute('gradientTransform');gradEl.setAttribute('gradientUnits','objectBoundingBox');
                if(gradType==='linear'){
                    const rad=gradAngle*Math.PI/180,x=Math.cos(rad),y=Math.sin(rad);
                    for(const [name,value] of Object.entries({x1:(1-x)/2,y1:(1-y)/2,x2:(1+x)/2,y2:(1+y)/2}))gradEl.setAttribute(name,value.toFixed(6));
                }else for(const [name,value] of Object.entries({cx:.5,cy:.5,r:.5}))gradEl.setAttribute(name,value);
            }
            const sorted=stops.slice().sort((a,b)=>a.offset-b.offset),nodes=[...gradEl.querySelectorAll('stop')];
            sorted.forEach((stop,index)=>{
                const node=nodes[index]||document.createElementNS('http://www.w3.org/2000/svg','stop');
                node.setAttribute('offset',String(stop.offset/100));node.setAttribute('stop-color',stop.color);
                node.style.setProperty('stop-color',stop.color,'important');
                const opacity=String(stop.opacity??1);
                node.setAttribute('stop-opacity',opacity);node.style.setProperty('stop-opacity',opacity,'important');
                if(!node.parentNode)gradEl.appendChild(node);
            });
            nodes.slice(sorted.length).forEach(node=>node.remove());
        }
        function queuePreview(){
            pending=true;dirty=true;
            if(!frame)frame=requestAnimationFrame(()=>{frame=0;flush();});
        }
        function commit(){
            flush();if(!dirty)return;dirty=false;
            paintSwatches?.sync();saveState(isZh?'渐变':'Gradient');
        }
        function close(){
            dragCleanup?.();commit();gradientEditor=null;panel.remove();
            editorEvents.signal.removeEventListener('abort',onAbort);
        }
        gradientEditor={attr,flush,commit,close};
        // The editor-level abort owns cleanup, including a close during a drag.
        const onAbort=()=>{cancelAnimationFrame(frame);dragCleanup?.();panel.remove();gradientEditor=null;};
        editorEvents.signal.addEventListener('abort',onAbort,{once:true});

        function stopPaint(s) {
            return s.color+Math.round(Number(s.opacity??1)*255).toString(16).padStart(2,'0');
        }
        function updatePreviewBackground() {
            const css=stops.slice().sort((a,b)=>a.offset-b.offset).map(s=>`${stopPaint(s)} ${s.offset}%`).join(',');
            preview.style.backgroundImage=(gradType==='linear'?`linear-gradient(${gradAngle+90}deg,${css})`:`radial-gradient(circle,${css})`)+',repeating-conic-gradient(#d2deea 0% 25%,#fff 0% 50%)';
            preview.style.backgroundSize='100% 100%,8px 8px';
        }
        function selectStop(stop) {
            selectedStop=stop;
            colorInput.value=stop.color;
            opacityInput.value=Math.round(Number(stop.opacity??1)*100);
            positionInput.value=stop.offset;
            deleteStop.disabled=stops.length<=2;
            stopMarkers.forEach((marker,s)=>{
                marker.classList.toggle('is-selected',s===stop);
                marker.setAttribute('aria-pressed',String(s===stop));
            });
        }
        function renderPreview() {
            stops.sort((a, b) => a.offset - b.offset);
            updatePreviewBackground();
            // Render draggable stop markers on preview bar
            preview.querySelectorAll('.r-ve-grad-marker').forEach(m => m.remove());
            stopMarkers.clear();
            stops.forEach(s => {
                const mk = document.createElement('button');
                mk.type='button';
                mk.className = 'r-ve-grad-marker';
                mk.style.left=s.offset+'%';
                mk.style.backgroundColor=s.color;
                mk.title = `${s.offset}%`;
                mk.setAttribute('aria-label',(isZh?'色标位置 ':'Stop position ')+mk.title);
                stopMarkers.set(s,mk);
                mk.addEventListener('mousedown', (mev) => {
                    if(mev.button!==0)return;
                    mev.stopPropagation(); mev.preventDefault();
                    selectStop(s);
                    const barRect = preview.getBoundingClientRect();
                    const startX=mev.clientX,startY=mev.clientY;let dragging=false;
                    const onMove = (me) => {
                        if(!dragging&&Math.hypot(me.clientX-startX,me.clientY-startY)<3)return;
                        dragging=true;
                        const pct = Math.max(0, Math.min(100, Math.round(((me.clientX - barRect.left) / barRect.width) * 100)));
                        if(s.offset===pct)return;
                        s.offset = pct; mk.style.left = pct + '%'; mk.title = pct + '%';
                        mk.setAttribute('aria-label',(isZh?'色标位置 ':'Stop position ')+mk.title);
                        positionInput.value=pct;
                        updatePreviewBackground();
                        queuePreview();
                    };
                    dragCleanup?.();
                    dragCleanup=()=>{window.removeEventListener('mousemove',onMove);window.removeEventListener('mouseup',onUp);dragCleanup=null;};
                    // Keep the same circle across both clicks of a double-click.
                    const onUp = () => { dragCleanup?.();if(dragging){renderPreview();commit();} };
                    listen(window, 'mousemove', onMove); listen(window, 'mouseup', onUp);
                });
                mk.addEventListener('click', (ce) => {ce.stopPropagation();selectStop(s);});
                mk.addEventListener('focus',()=>selectStop(s));
                mk.addEventListener('keydown',ke=>{
                    if(ke.key===' ')ke.stopPropagation();
                    if(ke.key==='Delete'||ke.key==='Backspace'){
                        ke.preventDefault();ke.stopPropagation();selectStop(s);deleteStop.click();
                    }
                });
                mk.addEventListener('keyup',ke=>{if(ke.key===' ')ke.stopPropagation();});
                mk.addEventListener('dblclick', (dev) => {
                    dev.stopPropagation();
                    selectStop(s);
                    if(colorInput.showPicker)colorInput.showPicker();else colorInput.click();
                });
                preview.appendChild(mk);
            });
            selectStop(selectedStop);
        }

        colorInput.oninput=()=>{selectedStop.color=colorInput.value;renderPreview();queuePreview();};
        colorInput.onchange=commit;
        for(const [input,field,scale] of [[positionInput,'offset',1],[opacityInput,'opacity',100]]){
            input.oninput=()=>{
                if(input.value===''||!Number.isFinite(input.valueAsNumber))return;
                selectedStop[field]=Math.max(0,Math.min(100,input.valueAsNumber))/scale;
                renderPreview();queuePreview();
            };
            input.onchange=()=>{selectStop(selectedStop);commit();};
        }
        deleteStop.onclick=()=>{
            if(stops.length<=2)return;
            const index=stops.indexOf(selectedStop);
            stops.splice(index,1);selectedStop=stops[Math.min(index,stops.length-1)];
            renderPreview();queuePreview();commit();
        };

        typeBtns.forEach(b => { b.onclick = () => { gradType = b.dataset.type;geometryChanged=true; updateTypeUI(); renderPreview();queuePreview();commit(); }; });
        angleInput.oninput = () => { gradAngle = parseInt(angleInput.value) || 0;geometryChanged=true; angleVal.textContent = gradAngle; renderPreview();queuePreview(); };
        angleInput.onchange=commit;

        // Click on preview bar to add stop at position
        preview.onclick = (ev) => {
            if (ev.target !== preview) return;
            const rect = preview.getBoundingClientRect();
            const pct = Math.round(((ev.clientX - rect.left) / rect.width) * 100);
            selectedStop={color:'#888888',offset:Math.max(0,Math.min(100,pct))};
            stops.push(selectedStop);
            renderPreview();
            queuePreview();commit();
        };

        panel.querySelector('.r-ve-grad-close').onclick=close;

        updateTypeUI();
        renderPreview();
        if(!originalGradient){queuePreview();commit();}
    }

    // Bind gradient buttons
    overlay.querySelector('.r-ve-fill-gradient-btn').onclick = () => showGradientEditor('fill', 'fill');
    overlay.querySelector('.r-ve-stroke-gradient-btn').onclick = () => showGradientEditor('stroke', 'stroke');

    // ===== KEY BAR INSERTION & SCIENTIFIC PALETTE ENGINE =====
    function parseSvgPaint(el, attr) {
        if (!el) return '';
        const inline = el.style?.getPropertyValue?.(attr);
        if (inline) return inline.replace(/!\s*important\s*$/i, '').trim();
        const style = el.getAttribute('style') || '';
        if (style) {
            const match = style.match(new RegExp(`(?:^|;)\\s*${attr}\\s*:\\s*([^;]+)`, 'i'));
            if (match) return match[1].replace(/!\s*important\s*$/i, '').trim();
        }
        const direct = el.getAttribute(attr);
        return direct ? direct.replace(/!\s*important\s*$/i, '').trim() : '';
    }

    function findGradientById(id) {
        if (!id || !liveSvg) return null;
        return Array.from(liveSvg.querySelectorAll('linearGradient,radialGradient')).find(g => g.id === id) || null;
    }

    function extractGradientUrlId(paint) {
        if (!paint) return '';
        const m = String(paint).trim().match(/^url\(\s*["']?(?:[^#"')]*#)?([^"'\s)]+)["']?\s*\)$/i);
        return m ? m[1] : '';
    }

    function createUniqueKeybarGradId() {
        let gradId = '';
        do {
            gradientCounter++;
            gradId = `keybar_grad_${gradientCounter}_${Date.now().toString(36)}`;
        } while (document.getElementById(gradId) || (liveSvg && findGradientById(gradId)));
        return gradId;
    }

    function colorToRgb(color) {
        return parseColorToRgb(color);
    }

    function rgbToCss(rgb) {
        return kbRgbToHex(rgb);
    }

    function interpolatePalette(stops, offset, space = 'lab') {
        return samplePalette(compilePalette(stops, space), offset);
    }

    function readGradientStops(gradient) {
        if (!gradient) return [];
        let source = gradient;
        const href = gradient.getAttribute('href') || gradient.getAttribute('xlink:href');
        if (href && href.startsWith('#')) source = findGradientById(href.slice(1)) || gradient;
        return Array.from(source.querySelectorAll('stop')).map(stop => {
            const raw = stop.getAttribute('offset') || '0';
            const n = parseFloat(raw);
            const offset = raw.includes('%') ? n / 100 : n;
            const color = parseSvgPaint(stop, 'stop-color') || '#000000';
            const opStr = parseSvgPaint(stop, 'stop-opacity');
            const op = opStr !== '' ? parseFloat(opStr) : 1;
            let rgb = parseColorToRgb(color) || [0, 0, 0];
            if (Number.isFinite(op) && op >= 0 && op < 1) {
                rgb = [
                    255 + (rgb[0] - 255) * op,
                    255 + (rgb[1] - 255) * op,
                    255 + (rgb[2] - 255) * op
                ];
            }
            return { offset: Math.max(0, Math.min(1, Number.isFinite(offset) ? offset : 0)), color: kbRgbToHex(rgb) };
        }).sort((a, b) => a.offset - b.offset);
    }

    function numericTextValue(el) {
        const text = (el.textContent || '').trim().replace(/−/g, '-');
        return /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i.test(text) ? text : null;
    }

    function findKeybarLabels(target, bounds, vertical) {
        if (!bounds || !liveSvg) return [];
        const candidates = [];
        liveSvg.querySelectorAll('text').forEach(textEl => {
            if (textEl.closest('defs,clipPath,mask')) return;
            const value = numericTextValue(textEl);
            if (value === null) return;
            const b = getElBoundsInSvg(textEl);
            if (!b) return;
            const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
            const near = vertical
                ? cy >= bounds.y - bounds.h * .12 && cy <= bounds.y + bounds.h * 1.12 && cx >= bounds.x - Math.max(30, bounds.w * 2) && cx <= bounds.x + Math.max(90, bounds.w * 8)
                : cx >= bounds.x - bounds.w * .12 && cx <= bounds.x + bounds.w * 1.12 && cy >= bounds.y - Math.max(30, bounds.h * 2) && cy <= bounds.y + Math.max(70, bounds.h * 7);
            if (!near) return;
            const rawOffset = vertical
                ? 1 - Math.max(0, Math.min(1, (cy - bounds.y) / Math.max(1, bounds.h)))
                : Math.max(0, Math.min(1, (cx - bounds.x) / Math.max(1, bounds.w)));
            candidates.push({
                el: textEl,
                value,
                rawOffset,
                offset: rawOffset,
                distance: vertical ? Math.abs(cx - (bounds.x + bounds.w)) : Math.abs(cy - (bounds.y + bounds.h))
            });
        });
        candidates.sort((a, b) => a.distance - b.distance);
        const nearestBand = candidates.length ? candidates[0].distance + Math.max(15, vertical ? bounds.w * 3 : bounds.h * 3) : 0;
        return candidates.filter(c => c.distance <= nearestBand).sort((a, b) => a.rawOffset - b.rawOffset);
    }

    function parseLineSegmentCoords(el) {
        const tag = (el.tagName || '').toLowerCase();
        if (tag === 'line') {
            const x1 = parseFloat(el.getAttribute('x1')), y1 = parseFloat(el.getAttribute('y1'));
            const x2 = parseFloat(el.getAttribute('x2')), y2 = parseFloat(el.getAttribute('y2'));
            if ([x1, y1, x2, y2].every(Number.isFinite)) return { tag: 'line', coords: [x1, y1, x2, y2] };
        } else if (tag === 'path') {
            const d = el.getAttribute('d') || '';
            const m = d.match(/^\s*M\s*([-+]?[\d.eE+-]+)[\s,]+([-+]?[\d.eE+-]+)\s*L\s*([-+]?[\d.eE+-]+)[\s,]+([-+]?[\d.eE+-]+)\s*$/i);
            if (m) {
                const coords = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
                if (coords.every(Number.isFinite)) return { tag: 'path', coords };
            }
        }
        return null;
    }

    function findKeybarTickMarks(bounds, vertical) {
        if (!bounds || !liveSvg) return [];
        const sideA = [], sideB = [];
        liveSvg.querySelectorAll('line,path').forEach(el => {
            if (el.closest('defs,clipPath,mask')) return;
            const parsed = parseLineSegmentCoords(el);
            if (!parsed) return;
            const b = getElBoundsInSvg(el);
            if (!b) return;
            const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
            if (vertical) {
                if (!(b.w > 0 && b.w <= Math.max(30, bounds.w * 4) && b.h <= 2.5 &&
                    cy >= bounds.y - bounds.h * 0.05 && cy <= bounds.y + bounds.h * 1.05)) return;
                const rawOffset = 1 - Math.max(0, Math.min(1, (cy - bounds.y) / Math.max(1, bounds.h)));
                if (cx >= bounds.x + bounds.w * 0.5 && cx <= bounds.x + bounds.w + Math.max(30, bounds.w * 4)) {
                    sideA.push({ el, ...parsed, rawOffset, offset: rawOffset, distance: Math.abs(cx - (bounds.x + bounds.w)) });
                } else if (cx >= bounds.x - Math.max(30, bounds.w * 4) && cx <= bounds.x + bounds.w * 0.5) {
                    sideB.push({ el, ...parsed, rawOffset, offset: rawOffset, distance: Math.abs(cx - bounds.x) });
                }
            } else {
                if (!(b.h > 0 && b.h <= Math.max(30, bounds.h * 4) && b.w <= 2.5 &&
                    cx >= bounds.x - bounds.w * 0.05 && cx <= bounds.x + bounds.w * 1.05)) return;
                const rawOffset = Math.max(0, Math.min(1, (cx - bounds.x) / Math.max(1, bounds.w)));
                if (cy >= bounds.y + bounds.h * 0.5 && cy <= bounds.y + bounds.h + Math.max(30, bounds.h * 4)) {
                    sideA.push({ el, ...parsed, rawOffset, offset: rawOffset, distance: Math.abs(cy - (bounds.y + bounds.h)) });
                } else if (cy >= bounds.y - Math.max(30, bounds.h * 4) && cy <= bounds.y + bounds.h * 0.5) {
                    sideB.push({ el, ...parsed, rawOffset, offset: rawOffset, distance: Math.abs(cy - bounds.y) });
                }
            }
        });
        const filterSide = list => {
            if (!list.length) return [];
            list.sort((a, b) => a.distance - b.distance);
            const band = list[0].distance + Math.max(8, vertical ? bounds.w : bounds.h);
            return list.filter(c => c.distance <= band).sort((a, b) => a.rawOffset - b.rawOffset);
        };
        return [filterSide(sideA), filterSide(sideB)].filter(g => g.length > 0);
    }

    function keybarDecimalsForStep(step) {
        const value = Math.abs(Number(step));
        if (!Number.isFinite(value) || value === 0) return 0;
        for (let decimals = 0; decimals <= 10; decimals++) {
            if (Math.abs(value * 10 ** decimals - Math.round(value * 10 ** decimals)) < 1e-8) return decimals;
        }
        return 10;
    }

    function buildKeybarTickValues(min, max, step) {
        min = Number(min); max = Number(max); step = Math.abs(Number(step));
        if (!Number.isFinite(min) || !Number.isFinite(max) || !Number.isFinite(step) || step <= 0 || min === max) return [];
        const direction = max > min ? 1 : -1, span = Math.abs(max - min), tolerance = Math.max(1e-10, span * 1e-9);
        const intervals = Math.floor(span / step + tolerance);
        const decimals = Math.max(keybarDecimalsForStep(step), keybarDecimalsForStep(min), keybarDecimalsForStep(max));
        const values = [];
        const maxTicks = 200;
        for (let i = 0; i <= intervals && values.length < maxTicks; i++) {
            values.push(Number((min + direction * step * i).toFixed(Math.min(10, decimals))));
        }
        const lastDiff = values.length ? Math.abs(values[values.length - 1] - max) : Infinity;
        if (!values.length || lastDiff > tolerance) {
            if (values.length >= 2 && lastDiff < step * 0.25) {
                values[values.length - 1] = max;
            } else if (values.length >= maxTicks) {
                values[maxTicks - 1] = max;
            } else {
                values.push(max);
            }
        } else {
            values[values.length - 1] = max;
        }
        return values;
    }

    function computeTrackSpan(p0, p1, lo, hi) {
        if (!Number.isFinite(p0) || !Number.isFinite(p1)) return [p0, p1];
        if (lo <= 0.06 && hi >= 0.94) return [p0, p1];
        const span = Math.max(1e-9, hi - lo);
        const start = p0 - (p1 - p0) * (lo / span);
        const end = start + (p1 - p0) / span;
        return [start, end];
    }

    function updateKeybarTicks(info, values, numericMin, numericMax) {
        if (!values.length) return;
        const resizeSeries = (series, count) => {
            if (!series.length) return series;
            while (series.length > count) { const item = series.pop(); item.el.remove(); }
            while (series.length < count) {
                const clone = series[0].el.cloneNode(true);
                series[series.length - 1].el.after(clone);
                series.push({ el: clone, tag: series[0].tag, coords: series[0].coords ? [...series[0].coords] : null, offset: 0 });
            }
            return series;
        };
        const minN = Number(numericMin), maxN = Number(numericMax);
        const hasRange = Number.isFinite(minN) && Number.isFinite(maxN) && maxN !== minN;
        const fractionFor = (val, index) => {
            if (hasRange) return Math.max(0, Math.min(1, (val - minN) / (maxN - minN)));
            return values.length <= 1 ? 0 : index / (values.length - 1);
        };

        const labels = info.labels || [];
        if (labels.length) {
            const span = info.labelSpan || (() => {
                const first = labels[0].el, last = labels[labels.length - 1].el;
                return {
                    x0: parseFloat(first.getAttribute('x')),
                    x1: parseFloat(last.getAttribute('x')),
                    y0: parseFloat(first.getAttribute('y')),
                    y1: parseFloat(last.getAttribute('y'))
                };
            })();
            info.labelSpan = span;
            resizeSeries(labels, values.length);
            labels.forEach((item, index) => {
                const t = fractionFor(values[index], index);
                if (Number.isFinite(span.x0) && Number.isFinite(span.x1)) item.el.setAttribute('x', span.x0 + (span.x1 - span.x0) * t);
                if (Number.isFinite(span.y0) && Number.isFinite(span.y1)) item.el.setAttribute('y', span.y0 + (span.y1 - span.y0) * t);
                item.el.removeAttribute('textLength'); item.el.removeAttribute('lengthAdjust');
                item.el.textContent = String(values[index]);
                item.value = String(values[index]);
                item.offset = t;
            });
        }

        const tickGroups = info.tickGroups || (info.ticks?.length ? [info.ticks] : []);
        if (!info.tickSpans) {
            info.tickSpans = tickGroups.map(group => {
                if (group.length < 2) return null;
                const a = group[0], b = group[group.length - 1];
                const ac = a.coords || [parseFloat(a.el.getAttribute('x1')), parseFloat(a.el.getAttribute('y1')), parseFloat(a.el.getAttribute('x2')), parseFloat(a.el.getAttribute('y2'))];
                const bc = b.coords || [parseFloat(b.el.getAttribute('x1')), parseFloat(b.el.getAttribute('y1')), parseFloat(b.el.getAttribute('x2')), parseFloat(b.el.getAttribute('y2'))];
                const lo = a.rawOffset ?? 0, hi = b.rawOffset ?? 1;
                return ac.map((p0, idx) => computeTrackSpan(p0, bc[idx], lo, hi));
            });
        }
        tickGroups.forEach((group, gIdx) => {
            if (!group.length) return;
            const endpoints = info.tickSpans[gIdx];
            resizeSeries(group, values.length);
            group.forEach((item, index) => {
                const t = fractionFor(values[index], index);
                if (endpoints) {
                    const nextCoords = endpoints.map(([a, b]) => (Number.isFinite(a) && Number.isFinite(b)) ? a + (b - a) * t : NaN);
                    if (nextCoords.every(Number.isFinite)) {
                        if (item.tag === 'path' || (item.el.tagName || '').toLowerCase() === 'path') {
                            item.el.setAttribute('d', `M ${nextCoords[0].toFixed(2)} ${nextCoords[1].toFixed(2)} L ${nextCoords[2].toFixed(2)} ${nextCoords[3].toFixed(2)}`);
                        } else {
                            item.el.setAttribute('x1', nextCoords[0]); item.el.setAttribute('y1', nextCoords[1]);
                            item.el.setAttribute('x2', nextCoords[2]); item.el.setAttribute('y2', nextCoords[3]);
                        }
                        item.coords = nextCoords;
                    }
                }
                item.offset = t;
            });
        });
    }

    // R/ggplot and several plotting libraries export a continuous colour bar
    // as hundreds of adjacent, independently selectable rectangles. Starting
    // from any one thin strip, recover the continuous run without grouping
    // square heatmap cells or unrelated legend swatches.
    function findSegmentedKeybar(selected) {
        if (!selected || !liveSvg) return null;
        const tag = (selected.tagName || '').toLowerCase();
        if (!['rect', 'path', 'polygon'].includes(tag)) return null;
        const selectedBounds = getElBoundsInSvg(selected);
        if (!selectedBounds || selectedBounds.w < 0.25 || selectedBounds.h < 0.25) return null;

        const vertical = selectedBounds.w >= selectedBounds.h * 2;
        const horizontal = selectedBounds.h >= selectedBounds.w * 2;
        if (!vertical && !horizontal) return null;
        const mainSize = vertical ? selectedBounds.w : selectedBounds.h;
        const stripSize = vertical ? selectedBounds.h : selectedBounds.w;
        const crossCenter = vertical
            ? selectedBounds.x + selectedBounds.w / 2
            : selectedBounds.y + selectedBounds.h / 2;
        const sizeTolerance = Math.max(0.8, mainSize * 0.08);
        const centerTolerance = Math.max(1.2, mainSize * 0.08);
        const parent = selected.parentElement;
        const candidates = [];

        liveSvg.querySelectorAll(tag).forEach(el => {
            if (el.parentElement !== parent || el.closest('defs,clipPath,mask')) return;
            const paint = parseSvgPaint(el, 'fill');
            const rgb = parseColorToRgb(paint);
            if (!rgb) return;
            const b = getElBoundsInSvg(el);
            if (!b) return;
            const candidateMain = vertical ? b.w : b.h;
            const candidateStrip = vertical ? b.h : b.w;
            const candidateCenter = vertical ? b.x + b.w / 2 : b.y + b.h / 2;
            if (Math.abs(candidateMain - mainSize) > sizeTolerance) return;
            if (Math.abs(candidateCenter - crossCenter) > centerTolerance) return;
            if (candidateStrip > Math.max(stripSize * 3, mainSize * 0.55)) return;
            candidates.push({ el, b, rgb, start: vertical ? b.y : b.x, end: vertical ? b.y + b.h : b.x + b.w });
        });
        if (candidates.length < 6) return null;
        candidates.sort((a, b) => a.start - b.start);

        const groups = [];
        const gapTolerance = Math.max(1.5, stripSize * 1.25);
        candidates.forEach(item => {
            const group = groups[groups.length - 1];
            if (!group || item.start - group.end > gapTolerance) {
                groups.push({ items: [item], end: item.end });
            } else {
                group.items.push(item);
                group.end = Math.max(group.end, item.end);
            }
        });
        const group = groups.find(g => g.items.some(item => item.el === selected));
        if (!group || group.items.length < 6) return null;
        const minX = Math.min(...group.items.map(item => item.b.x));
        const minY = Math.min(...group.items.map(item => item.b.y));
        const maxX = Math.max(...group.items.map(item => item.b.x + item.b.w));
        const maxY = Math.max(...group.items.map(item => item.b.y + item.b.h));
        const bounds = { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
        if ((vertical ? bounds.h : bounds.w) < mainSize * 3) return null;

        const baseStops = group.items.map(item => {
            const center = vertical ? item.b.y + item.b.h / 2 : item.b.x + item.b.w / 2;
            const offset = vertical
                ? 1 - (center - bounds.y) / Math.max(1e-9, bounds.h)
                : (center - bounds.x) / Math.max(1e-9, bounds.w);
            return { offset: Math.max(0, Math.min(1, offset)), color: kbRgbToHex(item.rgb) };
        }).sort((a, b) => a.offset - b.offset);
        return { el: selected, segments: group.items.map(item => item.el), segmentStops: baseStops, bounds, vertical, score: 80 + group.items.length };
    }

    function findKeybarRamp(selected) {
        if (!selected || !liveSvg) return null;
        const pool = (selected.tagName || '').toLowerCase() === 'g'
            ? [selected, ...selected.querySelectorAll('rect,image,path')]
            : [selected];
        const ranked = [];
        pool.forEach(el => {
            const tag = (el.tagName || '').toLowerCase();
            if (!['rect', 'image', 'path'].includes(tag)) return;
            const fill = parseSvgPaint(el, 'fill');
            const gradId = extractGradientUrlId(fill);
            const gradient = gradId ? findGradientById(gradId) : null;
            const bounds = getElBoundsInSvg(el);
            if (!bounds || bounds.w < 1 || bounds.h < 1) return;
            const elongated = Math.max(bounds.w / bounds.h, bounds.h / bounds.w);
            if (!gradient && tag !== 'image' && el.getAttribute('data-keybar-ramp') !== 'true') return;
            ranked.push({ el, gradient, bounds, score: (gradient ? 100 : 0) + (tag === 'image' ? 60 : 0) + elongated });
        });
        const segmented = findSegmentedKeybar(selected);
        if (segmented) ranked.push(segmented);
        ranked.sort((a, b) => b.score - a.score);
        return ranked[0] || null;
    }

    async function sampleImagePalette(imageEl, vertical, requestedOffsets = [0, .25, .5, .75, 1]) {
        const href = imageEl.getAttribute('href') || imageEl.getAttribute('xlink:href');
        if (!href) return [];
        return new Promise(resolve => {
            const img = new Image();
            img.onload = () => {
                try {
                    const canvas = document.createElement('canvas');
                    canvas.width = Math.max(1, img.naturalWidth); canvas.height = Math.max(1, img.naturalHeight);
                    const ctx = canvas.getContext('2d', { willReadFrequently: true });
                    ctx.drawImage(img, 0, 0);
                    const offsets = requestedOffsets.length ? requestedOffsets : [0, .25, .5, .75, 1];
                    const stops = offsets.map(offset => {
                        const x = vertical ? Math.floor((canvas.width - 1) / 2) : Math.round(offset * (canvas.width - 1));
                        const y = vertical ? Math.round((1 - offset) * (canvas.height - 1)) : Math.floor((canvas.height - 1) / 2);
                        const d = ctx.getImageData(x, y, 1, 1).data;
                        return { offset, color: kbRgbToHex([d[0], d[1], d[2]]) };
                    });
                    resolve(stops.filter((s, i) => i === 0 || s.color !== stops[i - 1].color));
                } catch (e) { resolve([]); }
            };
            img.onerror = () => resolve([]);
            img.src = href;
        });
    }

    let keybarIdCounter = 0;
    function ensureKeybarId(el) {
        let id = el.getAttribute('data-keybar-id') || el.parentElement?.getAttribute('data-keybar-id');
        if (!id) {
            id = `kb_${++keybarIdCounter}`;
            el.setAttribute('data-keybar-id', id);
        }
        return id;
    }

    async function inspectSelectedKeybar() {
        const ramp = findKeybarRamp(selectedEl);
        if (!ramp) return null;
        const dirAttr = ramp.el.getAttribute('data-keybar-direction') || selectedEl.getAttribute('data-keybar-direction') || selectedEl.parentElement?.getAttribute('data-keybar-direction');
        const vertical = typeof ramp.vertical === 'boolean'
            ? ramp.vertical
            : (dirAttr === 'vertical' ? true : dirAttr === 'horizontal' ? false : ramp.bounds.h > ramp.bounds.w);
        const labels = findKeybarLabels(selectedEl, ramp.bounds, vertical);
        const tickGroups = findKeybarTickMarks(ramp.bounds, vertical);
        const ticks = tickGroups[0] || [];

        const storedMin = selectedEl.getAttribute('data-keybar-min') || ramp.el.getAttribute('data-keybar-min') || selectedEl.parentElement?.getAttribute('data-keybar-min');
        const storedMax = selectedEl.getAttribute('data-keybar-max') || ramp.el.getAttribute('data-keybar-max') || selectedEl.parentElement?.getAttribute('data-keybar-max');
        const storedStep = selectedEl.getAttribute('data-keybar-step') || ramp.el.getAttribute('data-keybar-step') || selectedEl.parentElement?.getAttribute('data-keybar-step');
        const storedMid = selectedEl.getAttribute('data-keybar-mid') || ramp.el.getAttribute('data-keybar-mid') || selectedEl.parentElement?.getAttribute('data-keybar-mid');

        let min = storedMin ?? (labels.length ? labels[0].value : '0');
        let max = storedMax ?? (labels.length ? labels[labels.length - 1].value : '100');
        let labelSpan = null;
        if (labels.length >= 2) {
            const lo = labels[0].rawOffset, hi = labels[labels.length - 1].rawOffset;
            const span = Math.max(1e-9, hi - lo);
            const first = labels[0].el, last = labels[labels.length - 1].el;
            const [x0, x1] = computeTrackSpan(parseFloat(first.getAttribute('x')), parseFloat(last.getAttribute('x')), lo, hi);
            const [y0, y1] = computeTrackSpan(parseFloat(first.getAttribute('y')), parseFloat(last.getAttribute('y')), lo, hi);
            labelSpan = { x0, x1, y0, y1 };
            const vLo = Number(labels[0].value), vHi = Number(labels[labels.length - 1].value);
            if (!storedMin && !storedMax && (lo > 0.06 || hi < 0.94) && Number.isFinite(vLo) && Number.isFinite(vHi)) {
                const slope = (vHi - vLo) / span;
                const extrapMin = vLo - slope * lo;
                const extrapMax = extrapMin + slope;
                min = String(Number(extrapMin.toPrecision(6)));
                max = String(Number(extrapMax.toPrecision(6)));
            }
            labels.forEach(label => { label.offset = (label.rawOffset - lo) / span; });
        }

        const baseStops = ramp.gradient ? readGradientStops(ramp.gradient) : (ramp.segmentStops || []);
        const compiledBase = compilePalette(baseStops, 'rgb');
        let stops;
        if (ramp.gradient || ramp.segments) {
            const sampleOffsets = labels.length >= 2 ? labels.map(label => label.offset) : [0, .25, .5, .75, 1];
            stops = sampleOffsets.map(offset => ({ offset, color: kbRgbToHex(samplePalette(compiledBase, offset)) }));
        } else {
            const sampleOffsets = labels.length >= 2 ? labels.map(label => label.offset) : [0, .25, .5, .75, 1];
            stops = await sampleImagePalette(ramp.el, vertical, sampleOffsets);
        }
        if (stops.length < 2) return null;

        const numericMin = Number(min), numericMax = Number(max);
        const inferredStep = labels.length >= 2 && Number.isFinite(Number(labels[0].value)) && Number.isFinite(Number(labels[labels.length - 1].value))
            ? Math.abs(Number(labels[labels.length - 1].value) - Number(labels[0].value)) / (labels.length - 1)
            : (Number.isFinite(numericMin) && Number.isFinite(numericMax) ? Math.abs(numericMax - numericMin) / 4 : NaN);
        const step = Number.isFinite(Number(storedStep)) && Number(storedStep) > 0
            ? String(Number(storedStep))
            : (Number.isFinite(inferredStep) && inferredStep > 0 ? String(Number(inferredStep.toPrecision(12))) : '1');
        const paletteStops = baseStops.length >= 2 ? baseStops : stops;
        const keybarId = ensureKeybarId(ramp.el);
        return {
            target: selectedEl,
            keybarId,
            ...ramp,
            vertical,
            stops,
            paletteStops,
            labels,
            labelSpan,
            ticks,
            tickGroups,
            min,
            max,
            step,
            storedMid
        };
    }

    function renderPaletteImage(stops, vertical) {
        const compiled = compilePalette(stops, 'lab');
        const canvas = document.createElement('canvas');
        canvas.width = vertical ? 1 : 256; canvas.height = vertical ? 256 : 1;
        const ctx = canvas.getContext('2d');
        const imgData = ctx.createImageData(canvas.width, canvas.height);
        const data = imgData.data;
        const len = vertical ? canvas.height : canvas.width;
        for (let i = 0; i < len; i++) {
            const offset = vertical ? 1 - i / Math.max(1, len - 1) : i / Math.max(1, len - 1);
            const rgb = samplePalette(compiled, offset);
            const p = i * 4;
            data[p] = Math.round(rgb[0]);
            data[p + 1] = Math.round(rgb[1]);
            data[p + 2] = Math.round(rgb[2]);
            data[p + 3] = 255;
        }
        ctx.putImageData(imgData, 0, 0);
        return canvas.toDataURL('image/png');
    }

    function remapWholeSvgPalette(oldStops, newStops, excluded, oldRange, newRange, options = {}) {
        if (!liveSvg) return 0;
        const keybarId = options.keybarId || '';
        const matcher = buildPaletteMatcher(oldStops);
        const compiledNew = compilePalette(newStops, 'lab');
        const maxDeltaE = Number.isFinite(options.maxDeltaE) ? options.maxDeltaE : matcher.defaultMaxDeltaE;
        const excludedSet = new Set();
        const addExcluded = node => {
            if (!node) return;
            if (node instanceof Set || Array.isArray(node)) node.forEach(n => n && excludedSet.add(n));
            else excludedSet.add(node);
        };
        addExcluded(excluded);
        // Isolate other Key Bars and their referenced gradients
        liveSvg.querySelectorAll('[data-keybar="true"],[data-keybar-ramp="true"],[data-keybar-id]').forEach(kb => {
            const kbId = kb.getAttribute('data-keybar-id') || kb.parentElement?.getAttribute('data-keybar-id');
            if (keybarId && kbId && kbId !== keybarId) {
                excludedSet.add(kb);
                const f = parseSvgPaint(kb, 'fill');
                const gId = extractGradientUrlId(f);
                if (gId) {
                    const g = findGradientById(gId);
                    if (g) excludedSet.add(g);
                }
            }
        });
        const isExcluded = el => {
            let cur = el;
            while (cur && cur !== liveSvg) {
                if (excludedSet.has(cur)) return true;
                cur = cur.parentElement;
            }
            return false;
        };

        const oldMin = Number(oldRange?.min), oldMax = Number(oldRange?.max);
        const newMin = Number(newRange?.min), newMax = Number(newRange?.max);
        const hasNumericRanges = [oldMin, oldMax, newMin, newMax].every(Number.isFinite) && oldMax !== oldMin && newMax !== newMin;
        const smallAreaLimit = Math.max(25, canvasW * canvasH * 0.04);
        const dataTags = new Set(['rect', 'circle', 'ellipse', 'path', 'polygon', 'polyline']);
        let changed = 0;

        liveSvg.querySelectorAll('rect,circle,ellipse,path,polygon,polyline').forEach(el => {
            if (isExcluded(el)) return;
            if (el.closest('defs,clipPath,mask,pattern,marker,symbol')) return;
            if (el.getAttribute('data-role') === 'background' || isElementLocked(el)) return;
            if (el.getAttribute('visibility') === 'hidden' || el.style.display === 'none') return;
            const owner = el.getAttribute('data-keybar-owner');
            if (owner && keybarId && owner !== keybarId) return;

            const tag = (el.tagName || '').toLowerCase();
            if (!dataTags.has(tag)) return;

            const fillPaint = parseSvgPaint(el, 'fill');
            const fillRgb = parseColorToRgb(fillPaint);
            const strokePaint = parseSvgPaint(el, 'stroke');
            const strokeRgb = parseColorToRgb(strokePaint);

            const attr = fillRgb ? 'fill' : (strokeRgb ? 'stroke' : null);
            if (!attr) return;
            const rgb = attr === 'fill' ? fillRgb : strokeRgb;

            const storedValueText = el.getAttribute(`data-keybar-value-${attr}`);
            const storedValue = storedValueText === null ? NaN : Number(storedValueText);
            let value = (Number.isFinite(storedValue) && (!owner || owner === keybarId)) ? storedValue : NaN;

            if (!Number.isFinite(value)) {
                const match = matcher.matchColor(rgb);
                if (!match || match.deltaE > maxDeltaE) return;
                const neutral = Math.max(...rgb) - Math.min(...rgb) < 12;
                if (neutral) {
                    let isSmallDataShape = tag === 'circle' || tag === 'ellipse';
                    if (!isSmallDataShape) {
                        const fastRect = extractAxisAlignedRect(el, liveSvg, canvasW, canvasH);
                        if (fastRect) {
                            isSmallDataShape = fastRect.w * fastRect.h < smallAreaLimit;
                        } else {
                            try {
                                const bounds = el.getBBox();
                                isSmallDataShape = bounds && bounds.width * bounds.height < smallAreaLimit;
                            } catch (_) {}
                        }
                    }
                    if (!isSmallDataShape) return;
                }
                value = hasNumericRanges ? oldMin + (oldMax - oldMin) * match.offset : match.offset;
                el.setAttribute(`data-keybar-value-${attr}`, String(Number(value.toPrecision(12))));
                if (keybarId) el.setAttribute('data-keybar-owner', keybarId);
            }

            const newOffset = hasNumericRanges
                ? Math.max(0, Math.min(1, (value - newMin) / (newMax - newMin)))
                : Math.max(0, Math.min(1, value));
            const newColor = kbRgbToHex(samplePalette(compiledNew, newOffset));
            setAttrOrStyle(el, attr, newColor);
            if (attr === 'fill' && strokeRgb && labDistance(srgbToLab(strokeRgb), srgbToLab(rgb)) <= 8) {
                setAttrOrStyle(el, 'stroke', newColor);
            }
            changed++;
        });

        liveSvg.querySelectorAll('linearGradient,radialGradient').forEach(grad => {
            if (excludedSet.has(grad)) return;
            const gradOwner = grad.getAttribute('data-keybar-owner');
            if (grad.getAttribute('data-keybar-ramp') === 'true' || (gradOwner && keybarId && gradOwner !== keybarId)) return;
            grad.querySelectorAll('stop').forEach(stop => {
                const paint = parseSvgPaint(stop, 'stop-color');
                const rgb = parseColorToRgb(paint);
                if (!rgb) return;
                const match = matcher.matchColor(rgb);
                if (match && match.deltaE <= maxDeltaE) {
                    const value = hasNumericRanges ? oldMin + (oldMax - oldMin) * match.offset : match.offset;
                    const offset = hasNumericRanges ? Math.max(0, Math.min(1, (value - newMin) / (newMax - newMin))) : match.offset;
                    stop.setAttribute('stop-color', kbRgbToHex(samplePalette(compiledNew, offset)));
                    stop.style.stopColor = '';
                    changed++;
                }
            });
        });
        return changed;
    }

    function showKeybarEditPanel(info) {
        const isZh = ctx.currentLang === 'zh';
        overlay.querySelectorAll('.r-ve-keybar-panel').forEach(p => p.remove());

        const detectionStops = info.paletteStops?.length >= 2 ? info.paletteStops : info.stops;
        const analysis = analyzePalette(detectionStops);
        const startColor = analysis.startColor;
        const endColor = analysis.endColor;
        const middleColor = analysis.middleColor;
        const storedMode = info.target.getAttribute('data-keybar-mode') || info.el.getAttribute('data-keybar-mode') || info.target.parentElement?.getAttribute('data-keybar-mode');
        let kbMode = ['3color', '2color', 'mono', 'multi'].includes(storedMode) ? storedMode : analysis.mode;
        let monoColorAtStart = analysis.monoColorAtStart;

        const initMinN = Number(info.min), initMaxN = Number(info.max);
        const hasStoredMid = info.storedMid !== null && info.storedMid !== undefined && String(info.storedMid).trim() !== '' && Number.isFinite(Number(info.storedMid));
        let initialMidVal = hasStoredMid
            ? Number(info.storedMid)
            : (Number.isFinite(initMinN) && Number.isFinite(initMaxN)
                ? Number((initMinN + (initMaxN - initMinN) * analysis.middleOffset).toPrecision(6))
                : 0.5);

        const panel = document.createElement('div');
        panel.className = 'r-ve-keybar-panel';
        panel.style.cssText = 'position:absolute;top:72px;right:12px;z-index:10000;background:var(--ve-surface);border:1px solid var(--ve-border);border-radius:8px;padding:14px;width:376px;max-height:calc(100% - 92px);overflow:auto;box-shadow:0 8px 24px rgba(38,56,75,.16);color:var(--ve-text);font-size:12px;';

        const presetsHtml = SCIENTIFIC_PRESETS.map(p => {
            const cssStops = sampleGradientStops(p.stops, 9, 'lab').map(s => `${s.color} ${(s.offset * 100).toFixed(1)}%`).join(',');
            return `<button type="button" class="r-ve-kb-preset-chip" data-preset="${p.id}" title="${escapeHtml(isZh ? p.zh : p.en)}" style="background:linear-gradient(90deg,${cssStops})"></button>`;
        }).join('');

        panel.innerHTML = `
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
                <span style="font-weight:700;color:var(--ve-accent)"><i class="fas fa-palette"></i> ${isZh?'编辑 Key Bar':'Edit Key Bar'}</span>
                <button class="r-ve-kb-close" style="background:none;border:none;color:var(--ve-muted);cursor:pointer"><i class="fas fa-times"></i></button>
            </div>
            <div style="color:var(--ve-muted);font-size:10px;margin-bottom:8px">${isZh?'CIE Lab 感知均匀插值；应用时自动合并分段色阶为连续梯度条。':'CIE Lab perceptual interpolation; segmented strips merge into one continuous gradient bar.'}</div>
            <div class="r-ve-kb-edit-preview" style="height:24px;border:1px solid var(--ve-border);border-radius:3px;margin-bottom:8px"></div>
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:2px">
                <span style="font-size:11px">${isZh?'科研色板预设':'Scientific presets'}:</span>
                <button type="button" class="r-ve-kb-reverse-btn" title="${isZh?'反转色带方向':'Reverse palette'}">⇄ ${isZh?'反转':'Reverse'}</button>
            </div>
            <div class="r-ve-kb-presets">${presetsHtml}</div>
            <label style="font-size:11px">${isZh?'渐变模式':'Gradient mode'}:</label>
            <div style="display:flex;gap:4px;margin:4px 0 10px">
                <button class="r-ve-kb-edit-mode" data-mode="3color" style="flex:1;padding:5px;border-radius:3px;cursor:pointer;font-size:11px">${isZh?'三色':'3-Color'}</button>
                <button class="r-ve-kb-edit-mode" data-mode="2color" style="flex:1;padding:5px;border-radius:3px;cursor:pointer;font-size:11px">${isZh?'双色':'2-Color'}</button>
                <button class="r-ve-kb-edit-mode" data-mode="mono" style="flex:1;padding:5px;border-radius:3px;cursor:pointer;font-size:11px">${isZh?'单色':'Mono'}</button>
                <button class="r-ve-kb-edit-mode" data-mode="multi" style="flex:1;padding:5px;border-radius:3px;cursor:pointer;font-size:11px">${isZh?'多色':'Multi'}</button>
            </div>
            <div class="r-ve-kb-edit-colors" style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:10px"></div>
            <div class="r-ve-kb-range-grid" style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;margin-bottom:8px">
                <label style="font-size:11px">${isZh?'最小值':'Minimum'}<input class="r-ve-kb-edit-min" type="text" value="${escapeHtml(String(info.min))}" style="box-sizing:border-box;width:100%;margin-top:4px;background:var(--ve-control);color:var(--ve-text);border:1px solid var(--ve-border);border-radius:3px;padding:5px 6px"></label>
                <label style="font-size:11px">${isZh?'最大值':'Maximum'}<input class="r-ve-kb-edit-max" type="text" value="${escapeHtml(String(info.max))}" style="box-sizing:border-box;width:100%;margin-top:4px;background:var(--ve-control);color:var(--ve-text);border:1px solid var(--ve-border);border-radius:3px;padding:5px 6px"></label>
                <label style="font-size:11px">${isZh?'步进值':'Step'}<input class="r-ve-kb-edit-step" type="number" min="0" step="any" value="${escapeHtml(String(info.step))}" style="box-sizing:border-box;width:100%;margin-top:4px;background:var(--ve-control);color:var(--ve-text);border:1px solid var(--ve-border);border-radius:3px;padding:5px 6px"></label>
            </div>
            <div class="r-ve-kb-mid-wrap" style="display:none;margin-bottom:8px;align-items:center;gap:8px">
                <label style="font-size:11px;white-space:nowrap">${isZh?'中间值锚点':'Midpoint value'}:</label>
                <input class="r-ve-kb-edit-mid" type="number" step="any" value="${escapeHtml(String(initialMidVal))}" style="flex:1;box-sizing:border-box;background:var(--ve-control);color:var(--ve-text);border:1px solid var(--ve-border);border-radius:3px;padding:4px 6px" />
            </div>
            <label style="display:flex;align-items:center;gap:6px;font-size:11px;margin-bottom:10px;cursor:pointer">
                <input type="checkbox" class="r-ve-kb-apply-whole" checked />
                <span>${isZh?'同步替换全图匹配图形的配色（不勾选则仅更新当前 Key Bar）':'Also recolor matching shapes in the figure (uncheck to update Key Bar only)'}</span>
            </label>
            <button class="r-ve-kb-apply" style="width:100%;padding:8px;background:#1976d2;color:white;border:0;border-radius:5px;cursor:pointer;font-weight:600"><i class="fas fa-check"></i> ${isZh?'应用配色':'Apply Palette'}</button>`;
        overlay.querySelector('.r-ve-window').appendChild(panel);

        const preview = panel.querySelector('.r-ve-kb-edit-preview');
        const colorsWrap = panel.querySelector('.r-ve-kb-edit-colors');
        const modeBtns = panel.querySelectorAll('.r-ve-kb-edit-mode');
        const presetChips = panel.querySelectorAll('.r-ve-kb-preset-chip');
        const minInput = panel.querySelector('.r-ve-kb-edit-min');
        const maxInput = panel.querySelector('.r-ve-kb-edit-max');
        const stepInput = panel.querySelector('.r-ve-kb-edit-step');
        const midWrap = panel.querySelector('.r-ve-kb-mid-wrap');
        const midInput = panel.querySelector('.r-ve-kb-edit-mid');
        const applyWholeCheckbox = panel.querySelector('.r-ve-kb-apply-whole');

        const colorState = {
            start: startColor,
            middle: middleColor,
            end: endColor,
            multiStops: analysis.multiStops.map(s => ({ ...s }))
        };
        if (kbMode === 'mono') {
            colorState.start = monoColorAtStart ? startColor : endColor;
        }

        function currentMidOffset() {
            const midRaw = String(midInput.value ?? '').trim();
            const minN = Number(minInput.value), maxN = Number(maxInput.value), midN = midRaw === '' ? NaN : Number(midRaw);
            if (Number.isFinite(minN) && Number.isFinite(maxN) && Number.isFinite(midN) && maxN !== minN) {
                const frac = (midN - minN) / (maxN - minN);
                return Math.max(0.001, Math.min(0.999, frac));
            }
            return Math.max(0.001, Math.min(0.999, analysis.middleOffset));
        }

        function currentRows() {
            if (kbMode === '3color') {
                return [
                    { offset: 0, color: colorState.start },
                    { offset: currentMidOffset(), color: colorState.middle },
                    { offset: 1, color: colorState.end }
                ];
            }
            if (kbMode === '2color') {
                return [{ offset: 0, color: colorState.start }, { offset: 1, color: colorState.end }];
            }
            if (kbMode === 'multi') {
                return colorState.multiStops.map(s => ({ offset: s.offset, color: s.color }));
            }
            return monoColorAtStart
                ? [{ offset: 0, color: colorState.start }, { offset: 1, color: '#ffffff' }]
                : [{ offset: 0, color: '#ffffff' }, { offset: 1, color: colorState.start }];
        }

        function renderPreview() {
            const cssStops = sampleGradientStops(currentRows(), 17, 'lab')
                .map(row => `${row.color} ${(row.offset * 100).toFixed(1)}%`)
                .join(',');
            preview.style.background = `linear-gradient(90deg,${cssStops})`;
        }

        function renderMode() {
            modeBtns.forEach(btn => {
                const active = btn.dataset.mode === kbMode;
                btn.style.background = active ? '#1976d2' : 'var(--ve-control)';
                btn.style.color = active ? '#fff' : 'var(--ve-text)';
                btn.style.border = `1px solid ${active ? '#1976d2' : 'var(--ve-border)'}`;
            });
            midWrap.style.display = kbMode === '3color' ? 'flex' : 'none';
            colorsWrap.innerHTML = '';
            if (kbMode === 'multi') {
                colorState.multiStops.forEach((stop, idx) => {
                    const field = document.createElement('label');
                    field.style.cssText = 'font-size:11px;display:flex;align-items:center;gap:4px';
                    field.innerHTML = `<input type="color" value="${stop.color}" style="width:32px;height:26px;padding:0;background:var(--ve-control);border:1px solid var(--ve-border);border-radius:3px;cursor:pointer"><span>${Math.round(stop.offset * 100)}%</span>`;
                    field.querySelector('input').oninput = e => {
                        colorState.multiStops[idx].color = e.target.value;
                        presetChips.forEach(c => c.classList.remove('active'));
                        renderPreview();
                    };
                    colorsWrap.appendChild(field);
                });
            } else {
                const fields = kbMode === '3color'
                    ? [['start', isZh ? '低值色' : 'Low'], ['middle', isZh ? '中间色' : 'Middle'], ['end', isZh ? '高值色' : 'High']]
                    : kbMode === '2color'
                        ? [['start', isZh ? '低值色' : 'Low'], ['end', isZh ? '高值色' : 'High']]
                        : [['start', isZh ? '主色' : 'Main color']];
                fields.forEach(([key, label]) => {
                    const field = document.createElement('label');
                    field.style.cssText = 'flex:1;font-size:11px;display:flex;align-items:center;gap:6px';
                    field.innerHTML = `<input type="color" value="${colorState[key]}" style="width:38px;height:28px;padding:0;background:var(--ve-control);border:1px solid var(--ve-border);border-radius:3px;cursor:pointer"><span>${label}</span>`;
                    field.querySelector('input').oninput = e => {
                        colorState[key] = e.target.value;
                        presetChips.forEach(c => c.classList.remove('active'));
                        renderPreview();
                    };
                    colorsWrap.appendChild(field);
                });
            }
            renderPreview();
        }

        function preciseNumber(value) {
            return String(Number(Number(value).toPrecision(12)));
        }

        function syncRangeDependents() {
            const min = Number(minInput.value), max = Number(maxInput.value);
            if (!Number.isFinite(min) || !Number.isFinite(max) || max === min) return;
            const lo = Math.min(min, max), hi = Math.max(min, max);
            const curMid = Number(midInput.value);
            if (!Number.isFinite(curMid) || curMid <= lo || curMid >= hi) {
                midInput.value = preciseNumber((min + max) / 2);
            }
            const previousIntervals = Math.max(1, (info.labels?.length || 2) - 1);
            if (!Number.isFinite(Number(stepInput.value)) || Number(stepInput.value) <= 0) {
                stepInput.value = preciseNumber(Math.abs(max - min) / previousIntervals);
            }
        }

        minInput.addEventListener('change', () => { syncRangeDependents(); renderPreview(); });
        maxInput.addEventListener('change', () => { syncRangeDependents(); renderPreview(); });
        midInput.addEventListener('input', () => renderPreview());
        stepInput.addEventListener('change', () => {
            const step = Math.abs(Number(stepInput.value));
            if (Number.isFinite(step) && step > 0) stepInput.value = preciseNumber(step);
        });

        presetChips.forEach(chip => {
            chip.onclick = () => {
                const preset = SCIENTIFIC_PRESETS.find(p => p.id === chip.dataset.preset);
                if (!preset) return;
                presetChips.forEach(c => c.classList.remove('active'));
                chip.classList.add('active');
                kbMode = preset.mode;
                if (preset.mode === '3color') {
                    colorState.start = preset.stops[0].color;
                    colorState.middle = preset.stops[1].color;
                    colorState.end = preset.stops[2].color;
                } else if (preset.mode === 'mono') {
                    monoColorAtStart = false;
                    colorState.start = preset.stops[1].color;
                } else if (preset.mode === 'multi') {
                    colorState.multiStops = preset.stops.map(s => ({ ...s }));
                }
                renderMode();
            };
        });

        panel.querySelector('.r-ve-kb-reverse-btn').onclick = () => {
            presetChips.forEach(c => c.classList.remove('active'));
            if (kbMode === '3color' || kbMode === '2color') {
                const tmp = colorState.start;
                colorState.start = colorState.end;
                colorState.end = tmp;
            } else if (kbMode === 'mono') {
                monoColorAtStart = !monoColorAtStart;
            } else if (kbMode === 'multi') {
                colorState.multiStops = colorState.multiStops
                    .map(s => ({ offset: Number((1 - s.offset).toFixed(4)), color: s.color }))
                    .sort((a, b) => a.offset - b.offset);
            }
            renderMode();
        };

        modeBtns.forEach(btn => {
            btn.onclick = () => {
                presetChips.forEach(c => c.classList.remove('active'));
                kbMode = btn.dataset.mode;
                renderMode();
            };
        });
        panel.querySelector('.r-ve-kb-close').onclick = () => panel.remove();

        panel.querySelector('.r-ve-kb-apply').onclick = () => {
            const rows = currentRows();
            const gradStops = sampleGradientStops(rows, 21, 'lab');
            const minValue = minInput.value;
            const maxValue = maxInput.value;
            let stepValue = stepInput.value;
            const midValue = kbMode === '3color' ? midInput.value : '';
            const oldStops = (info.paletteStops?.length >= 2 ? info.paletteStops : info.stops).slice();
            const excluded = info.segments ? new Set(info.segments) : info.target;
            const keybarId = info.keybarId || ensureKeybarId(info.target);

            let changed = 0;
            if (applyWholeCheckbox.checked) {
                changed = remapWholeSvgPalette(
                    oldStops,
                    rows,
                    excluded,
                    { min: info.min, max: info.max },
                    { min: minValue, max: maxValue },
                    { keybarId }
                );
            }

            const applyGradientOrientation = grad => {
                if (info.vertical) {
                    grad.setAttribute('x1', '0'); grad.setAttribute('y1', '1');
                    grad.setAttribute('x2', '0'); grad.setAttribute('y2', '0');
                } else {
                    grad.setAttribute('x1', '0'); grad.setAttribute('y1', '0');
                    grad.setAttribute('x2', '1'); grad.setAttribute('y2', '0');
                }
            };

            if (info.gradient) {
                applyGradientOrientation(info.gradient);
                info.gradient.replaceChildren();
                gradStops.forEach(row => {
                    const stop = document.createElementNS('http://www.w3.org/2000/svg', 'stop');
                    stop.setAttribute('offset', row.offset);
                    stop.setAttribute('stop-color', row.color);
                    info.gradient.appendChild(stop);
                });
            } else if ((info.el.tagName || '').toLowerCase() === 'image') {
                const uri = renderPaletteImage(rows, info.vertical);
                info.el.setAttribute('href', uri); info.el.setAttribute('xlink:href', uri);
            } else if (info.segments && info.segments.length) {
                // Merge segmented color strips into one continuous <rect fill="url(#gradId)">
                const defs = getOrCreateDefs();
                const gradId = createUniqueKeybarGradId();
                const gradEl = document.createElementNS('http://www.w3.org/2000/svg', 'linearGradient');
                gradEl.setAttribute('id', gradId);
                gradEl.setAttribute('data-keybar-ramp', 'true');
                applyGradientOrientation(gradEl);
                gradStops.forEach(row => {
                    const stop = document.createElementNS('http://www.w3.org/2000/svg', 'stop');
                    stop.setAttribute('offset', row.offset);
                    stop.setAttribute('stop-color', row.color);
                    gradEl.appendChild(stop);
                });
                defs.appendChild(gradEl);

                const firstSeg = info.segments[0];
                const parent = firstSeg.parentElement || liveSvg;
                let lx = info.bounds.x, ly = info.bounds.y, lw = info.bounds.w, lh = info.bounds.h;
                try {
                    const rootCtm = liveSvg.getScreenCTM();
                    const parentCtm = parent.getScreenCTM?.() || rootCtm;
                    if (rootCtm && parentCtm) {
                        const m = parentCtm.inverse().multiply(rootCtm);
                        const p1 = { x: m.a * lx + m.c * ly + m.e, y: m.b * lx + m.d * ly + m.f };
                        const p2 = { x: m.a * (lx + lw) + m.c * (ly + lh) + m.e, y: m.b * (lx + lw) + m.d * (ly + lh) + m.f };
                        lx = Math.min(p1.x, p2.x); ly = Math.min(p1.y, p2.y);
                        lw = Math.abs(p2.x - p1.x); lh = Math.abs(p2.y - p1.y);
                    }
                } catch (_) {}

                const mergedRect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
                mergedRect.setAttribute('x', lx);
                mergedRect.setAttribute('y', ly);
                mergedRect.setAttribute('width', lw);
                mergedRect.setAttribute('height', lh);
                setAttrOrStyle(mergedRect, 'fill', `url(#${gradId})`);
                setAttrOrStyle(mergedRect, 'stroke', 'none');
                mergedRect.setAttribute('vector-effect', 'non-scaling-stroke');
                mergedRect.style.setProperty('vector-effect', 'non-scaling-stroke');
                mergedRect.setAttribute('data-keybar-ramp', 'true');
                mergedRect.setAttribute('data-keybar-id', keybarId);
                mergedRect.setAttribute('data-keybar-direction', info.vertical ? 'vertical' : 'horizontal');
                parent.insertBefore(mergedRect, firstSeg);
                info.segments.forEach(segment => segment.remove());
                info.target = mergedRect;
                info.el = mergedRect;
                info.gradient = gradEl;
                info.segments = null;
            }

            const numericMin = Number(minValue), numericMax = Number(maxValue);
            let numericStep = Math.abs(Number(stepValue));
            if (Number.isFinite(numericMin) && Number.isFinite(numericMax) && (!Number.isFinite(numericStep) || numericStep <= 0)) {
                numericStep = Math.abs(numericMax - numericMin) / Math.max(1, (info.labels?.length || 2) - 1);
                stepValue = preciseNumber(numericStep);
            }
            const tickValues = buildKeybarTickValues(numericMin, numericMax, numericStep);
            updateKeybarTicks(info, tickValues, numericMin, numericMax);

            const applyMeta = node => {
                if (!node) return;
                node.setAttribute('data-keybar-id', keybarId);
                node.setAttribute('data-keybar-min', minValue);
                node.setAttribute('data-keybar-max', maxValue);
                node.setAttribute('data-keybar-step', stepValue);
                node.setAttribute('data-keybar-mode', kbMode);
                node.setAttribute('data-keybar-direction', info.vertical ? 'vertical' : 'horizontal');
                if (midValue !== '') node.setAttribute('data-keybar-mid', midValue);
                else node.removeAttribute('data-keybar-mid');
            };
            applyMeta(info.target);
            applyMeta(info.el);

            saveState(isZh ? '修改 Key Bar 配色' : 'Update Key Bar palette');
            deselectAll();
            panel.remove();
            rlog((isZh ? '✅ Key Bar 配色已应用，更新图形元素 ' : '✅ Key Bar palette applied; updated figure elements ') + changed);
        };
        renderMode();
    }

    overlay.querySelector('.r-ve-insert-keybar-btn').onclick = async () => {
        const isZh = ctx.currentLang === 'zh';
        const existing = await inspectSelectedKeybar();
        if (existing) { showKeybarEditPanel(existing); return; }
        overlay.querySelectorAll('.r-ve-keybar-panel').forEach(p => p.remove());
        const panel = document.createElement('div');
        panel.className = 'r-ve-keybar-panel';
        panel.style.cssText = 'position:absolute;top:80px;left:50%;transform:translateX(-50%);z-index:10000;background:var(--ve-surface);border:1px solid var(--ve-border);border-radius:8px;padding:16px;width:320px;box-shadow:0 8px 24px rgba(38,56,75,.16);color:var(--ve-text);font-size:12px;';
        panel.innerHTML = `
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">
                <span style="font-weight:700;color:var(--ve-accent);font-size:13px;"><i class="fas fa-palette"></i> ${isZh?'插入 Key Bar':'Insert Key Bar'}</span>
                <button class="r-ve-kb-close" style="background:none;border:none;color:var(--ve-muted);cursor:pointer;font-size:14px;"><i class="fas fa-times"></i></button>
            </div>
            <label style="font-size:11px;">${isZh?'渐变模式':'Mode'}:</label>
            <div style="display:flex;gap:4px;margin:4px 0 10px;">
                <button class="r-ve-kb-mode" data-mode="3color" style="flex:1;padding:5px;background:#1976d2;color:#fff;border:1px solid #1976d2;border-radius:3px;cursor:pointer;font-size:11px;">${isZh?'三色渐变':'3-Color'}</button>
                <button class="r-ve-kb-mode" data-mode="2color" style="flex:1;padding:5px;background:var(--ve-control);color:var(--ve-text);border:1px solid var(--ve-border);border-radius:3px;cursor:pointer;font-size:11px;">${isZh?'双色渐变':'2-Color'}</button>
                <button class="r-ve-kb-mode" data-mode="mono" style="flex:1;padding:5px;background:var(--ve-control);color:var(--ve-text);border:1px solid var(--ve-border);border-radius:3px;cursor:pointer;font-size:11px;">${isZh?'单色渐变':'Mono'}</button>
            </div>
            <div class="r-ve-kb-colors" style="margin-bottom:10px;">
                <div style="display:flex;gap:8px;align-items:center;margin-bottom:6px;">
                    <label style="width:32px;font-size:11px;">${isZh?'左':'Left'}:</label>
                    <input type="color" class="r-ve-kb-c1" value="#1565c0" style="width:32px;height:24px;padding:0;border:1px solid var(--ve-border);border-radius:3px;cursor:pointer;" />
                    <label style="width:32px;font-size:11px;">${isZh?'中':'Mid'}:</label>
                    <input type="color" class="r-ve-kb-c2" value="#ffffff" style="width:32px;height:24px;padding:0;border:1px solid var(--ve-border);border-radius:3px;cursor:pointer;" />
                    <label style="width:32px;font-size:11px;">${isZh?'右':'Right'}:</label>
                    <input type="color" class="r-ve-kb-c3" value="#c62828" style="width:32px;height:24px;padding:0;border:1px solid var(--ve-border);border-radius:3px;cursor:pointer;" />
                </div>
            </div>
            <div class="r-ve-kb-preview" style="width:100%;height:20px;border-radius:3px;border:1px solid var(--ve-border);margin-bottom:10px;background:linear-gradient(90deg,#1565c0,#ffffff,#c62828);"></div>
            <div style="display:flex;gap:8px;margin-bottom:10px;">
                <div style="flex:1;"><label style="font-size:11px;">${isZh?'宽度':'Width'}:</label><input type="number" class="r-ve-kb-w" value="200" min="20" max="2000" style="width:100%;background:var(--ve-control);color:var(--ve-text);border:1px solid var(--ve-border);border-radius:3px;padding:4px;font-size:12px;box-sizing:border-box;" /></div>
                <div style="flex:1;"><label style="font-size:11px;">${isZh?'高度':'Height'}:</label><input type="number" class="r-ve-kb-h" value="20" min="5" max="500" style="width:100%;background:var(--ve-control);color:var(--ve-text);border:1px solid var(--ve-border);border-radius:3px;padding:4px;font-size:12px;box-sizing:border-box;" /></div>
            </div>
            <div style="display:flex;gap:8px;margin-bottom:10px;">
                <div style="flex:1;"><label style="font-size:11px;">${isZh?'最小值':'Min'}:</label><input type="text" class="r-ve-kb-min" value="0" style="width:100%;background:var(--ve-control);color:var(--ve-text);border:1px solid var(--ve-border);border-radius:3px;padding:4px;font-size:12px;box-sizing:border-box;" /></div>
                <div style="flex:1;"><label style="font-size:11px;">${isZh?'最大值':'Max'}:</label><input type="text" class="r-ve-kb-max" value="100" style="width:100%;background:var(--ve-control);color:var(--ve-text);border:1px solid var(--ve-border);border-radius:3px;padding:4px;font-size:12px;box-sizing:border-box;" /></div>
            </div>
            <div style="display:flex;gap:6px;margin-bottom:6px;">
                <div style="flex:1;"><label style="font-size:11px;">${isZh?'标签字号':'Label Size'}:</label><input type="number" class="r-ve-kb-fs" value="12" min="6" max="60" style="width:100%;background:var(--ve-control);color:var(--ve-text);border:1px solid var(--ve-border);border-radius:3px;padding:4px;font-size:12px;box-sizing:border-box;" /></div>
                <div style="flex:1;"><label style="font-size:11px;">${isZh?'方向':'Direction'}:</label>
                    <select class="r-ve-kb-dir" style="width:100%;background:var(--ve-control);color:var(--ve-text);border:1px solid var(--ve-border);border-radius:3px;padding:4px;font-size:12px;">
                        <option value="horizontal">${isZh?'水平':'Horizontal'}</option>
                        <option value="vertical">${isZh?'垂直':'Vertical'}</option>
                    </select>
                </div>
            </div>
            <button class="r-ve-kb-insert" style="width:100%;padding:8px;background:#1976d2;color:#fff;border:none;border-radius:5px;cursor:pointer;font-size:13px;font-weight:600;margin-top:6px;"><i class="fas fa-plus"></i> ${isZh?'置入':'Insert'}</button>
        `;
        overlay.querySelector('.r-ve-window').appendChild(panel);

        let kbMode = '3color';
        const c1 = panel.querySelector('.r-ve-kb-c1');
        const c2 = panel.querySelector('.r-ve-kb-c2');
        const c3 = panel.querySelector('.r-ve-kb-c3');
        const kbPreview = panel.querySelector('.r-ve-kb-preview');
        const modeBtns = panel.querySelectorAll('.r-ve-kb-mode');

        function insertStopsForPreview() {
            if (kbMode === '3color') return [{ offset: 0, color: c1.value }, { offset: 0.5, color: c2.value }, { offset: 1, color: c3.value }];
            if (kbMode === '2color') return [{ offset: 0, color: c1.value }, { offset: 1, color: c3.value }];
            return [{ offset: 0, color: '#ffffff' }, { offset: 1, color: c1.value }];
        }

        function updateModeUI() {
            modeBtns.forEach(b => {
                const active = b.dataset.mode === kbMode;
                b.style.background = active ? '#1976d2' : 'var(--ve-control)';
                b.style.color = active ? '#fff' : 'var(--ve-text)';
                b.style.borderColor = active ? '#1976d2' : 'var(--ve-border)';
            });
            c2.parentElement.querySelector('label:nth-of-type(2)').style.display = kbMode === '3color' ? '' : 'none';
            c2.style.display = kbMode === '3color' ? '' : 'none';
            if (kbMode === 'mono') {
                c3.parentElement.querySelector('label:nth-of-type(3)').style.display = 'none';
                c3.style.display = 'none';
            } else {
                c3.parentElement.querySelector('label:nth-of-type(3)').style.display = '';
                c3.style.display = '';
            }
            updatePreview();
        }

        function updatePreview() {
            const cssStops = sampleGradientStops(insertStopsForPreview(), 17, 'lab')
                .map(s => `${s.color} ${(s.offset * 100).toFixed(1)}%`)
                .join(',');
            kbPreview.style.background = `linear-gradient(90deg, ${cssStops})`;
        }

        modeBtns.forEach(b => { b.onclick = () => { kbMode = b.dataset.mode; updateModeUI(); }; });
        [c1, c2, c3].forEach(c => { c.oninput = updatePreview; });
        updateModeUI();

        panel.querySelector('.r-ve-kb-close').onclick = () => panel.remove();
        panel.querySelector('.r-ve-kb-insert').onclick = () => {
            const barW = parseInt(panel.querySelector('.r-ve-kb-w').value) || 200;
            const barH = parseInt(panel.querySelector('.r-ve-kb-h').value) || 20;
            const minVal = panel.querySelector('.r-ve-kb-min').value || '0';
            const maxVal = panel.querySelector('.r-ve-kb-max').value || '100';
            const labelSize = parseInt(panel.querySelector('.r-ve-kb-fs').value) || 12;
            const direction = panel.querySelector('.r-ve-kb-dir').value;
            const isVert = direction === 'vertical';

            const defs = getOrCreateDefs();
            const gradId = createUniqueKeybarGradId();
            const keybarId = `kb_${++keybarIdCounter}`;
            const gradEl = document.createElementNS('http://www.w3.org/2000/svg', 'linearGradient');
            gradEl.setAttribute('id', gradId);
            gradEl.setAttribute('data-keybar-ramp', 'true');
            if (isVert) {
                gradEl.setAttribute('x1', '0'); gradEl.setAttribute('y1', '1');
                gradEl.setAttribute('x2', '0'); gradEl.setAttribute('y2', '0');
            } else {
                gradEl.setAttribute('x1', '0'); gradEl.setAttribute('y1', '0');
                gradEl.setAttribute('x2', '1'); gradEl.setAttribute('y2', '0');
            }

            sampleGradientStops(insertStopsForPreview(), 21, 'lab').forEach(s => {
                const stop = document.createElementNS('http://www.w3.org/2000/svg', 'stop');
                stop.setAttribute('offset', s.offset);
                stop.setAttribute('stop-color', s.color);
                gradEl.appendChild(stop);
            });
            defs.appendChild(gradEl);

            const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
            g.setAttribute('data-user-group', 'true');
            g.setAttribute('data-keybar', 'true');
            g.setAttribute('data-keybar-id', keybarId);
            g.setAttribute('data-keybar-mode', kbMode);
            g.setAttribute('data-keybar-min', minVal);
            g.setAttribute('data-keybar-max', maxVal);
            g.setAttribute('data-keybar-direction', direction);
            const cx = canvasOriginX + canvasW / 2 - (isVert ? barH : barW) / 2;
            const cy = canvasOriginY + canvasH / 2 - (isVert ? barW : barH) / 2;
            g.setAttribute('transform', `translate(${cx}, ${cy})`);

            const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
            rect.setAttribute('x', '0'); rect.setAttribute('y', '0');
            rect.setAttribute('width', isVert ? barH : barW);
            rect.setAttribute('height', isVert ? barW : barH);
            setAttrOrStyle(rect, 'fill', `url(#${gradId})`);
            setAttrOrStyle(rect, 'stroke', '#333');
            rect.setAttribute('stroke-width', '0.5');
            rect.style.setProperty('stroke-width', '0.5');
            rect.setAttribute('data-keybar-ramp', 'true');
            rect.setAttribute('data-keybar-id', keybarId);
            rect.setAttribute('data-keybar-mode', kbMode);
            rect.setAttribute('data-keybar-direction', direction);
            g.appendChild(rect);

            const tMin = document.createElementNS('http://www.w3.org/2000/svg', 'text');
            tMin.setAttribute('font-size', labelSize);
            setAttrOrStyle(tMin, 'fill', '#333');
            tMin.textContent = minVal;
            if (isVert) {
                tMin.setAttribute('x', barH / 2); tMin.setAttribute('y', barW + labelSize + 4);
                tMin.setAttribute('text-anchor', 'middle');
            } else {
                tMin.setAttribute('x', '0'); tMin.setAttribute('y', barH + labelSize + 4);
                tMin.setAttribute('text-anchor', 'start');
            }
            g.appendChild(tMin);

            const tMax = document.createElementNS('http://www.w3.org/2000/svg', 'text');
            tMax.setAttribute('font-size', labelSize);
            setAttrOrStyle(tMax, 'fill', '#333');
            tMax.textContent = maxVal;
            if (isVert) {
                tMax.setAttribute('x', barH / 2); tMax.setAttribute('y', -4);
                tMax.setAttribute('text-anchor', 'middle');
            } else {
                tMax.setAttribute('x', String(barW)); tMax.setAttribute('y', barH + labelSize + 4);
                tMax.setAttribute('text-anchor', 'end');
            }
            g.appendChild(tMax);

            liveSvg.appendChild(g);
            saveState(isZh ? '插入 Key Bar' : 'Insert Key Bar');
            selectElement(g);
            panel.remove();
        };
    };

    // Canvas size
    canvasWInput.onchange = () => {
        const w = parseFloat(canvasWInput.value);
        if (!Number.isFinite(w) || w <= 0) { canvasWInput.value = Math.round(canvasW); return; }
        updateCanvasSize(w, canvasH);
        saveState(ctx.currentLang === 'zh' ? '调整画布大小' : 'Resize artboard');
    };
    canvasHInput.onchange = () => {
        const h = parseFloat(canvasHInput.value);
        if (!Number.isFinite(h) || h <= 0) { canvasHInput.value = Math.round(canvasH); return; }
        updateCanvasSize(canvasW, h);
        saveState(ctx.currentLang === 'zh' ? '调整画布大小' : 'Resize artboard');
    };

    function setAttrOrStyle(el, attr, val) {
        if (isElementLocked(el)) return;
        const styleStr = el.getAttribute('style') || '';
        if (attr==='fill'||attr==='stroke') {
            el.style.setProperty(attr,val,'important');
        } else if (styleStr.includes(attr)) {
            el.style[attr.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = val;
        }
        el.setAttribute(attr, val);
    }

    function preserveStrokeWidthDuringResize(root) {
        if (!root) return;
        const drawable='rect,circle,ellipse,line,polyline,polygon,path,text,tspan';
        const nodes=[];
        if(root.matches?.(drawable)) nodes.push(root);
        root.querySelectorAll?.(drawable).forEach(el=>nodes.push(el));
        nodes.forEach(el=>{
            el.setAttribute('vector-effect','non-scaling-stroke');
            // Inline SVG styles can override presentation attributes, so set
            // the corresponding CSS property as well.
            el.style.setProperty('vector-effect','non-scaling-stroke');
        });
    }

    // ===== MOUSE INTERACTIONS (on canvasWrap, not on SVG — avoids 5000+ event targets) =====
    let isPanning = false, panStartX = 0, panStartY = 0;
    let isDragging = false, dragStartPt = null, dragOrigTransform = '';
    let dragRoots = []; // top-level elements for multi-select drag (excludes children of other selected elements)
    let dragMoved = false, dragAxisLock = null, dragShiftToggle = null;
    let pendingTextEdit = null;
    let textPointerPress = null;
    let isResizing = false, resizeStartPt = null, resizeOrigBBox = null, resizeOrigTransform = '', resizeVisualBounds = null;
    let resizeScreenToLocal = null; // inverse screen CTM at drag start, including ancestor transforms
    let resizeMulti = false, resizeMultiData = []; // for multi-element resize
    let resizeGroupBounds = null; // combined bounds of all selected elements
    let isRotating = false, rotStartAngle = 0, rotCenterPt = null;
    let rotOrigTransforms = []; // [{el, origTransform}]
    let rotOrigSelBoxTransform = ''; // selBox transform at rotation start
    let activeEdge = 'se';
    let lastTextClick = null;
    function selectedScreenGeometry() {
        if (!selectedEls.length || !liveSvg) return null;
        const viewportRect = viewport.getBoundingClientRect();
        const cacheKey = [selectedEls.length, viewportRect.left, viewportRect.top,
            viewportRect.width, viewportRect.height].join('|');
        if (selectedScreenGeometryCache?.key === cacheKey) return selectedScreenGeometryCache.value;
        const roots = getTopLevelEls(selectedEls).filter(el => liveSvg.contains(el));
        if (!roots.length) return null;
        let box, matrix;
        try {
            if (roots.length === 1) {
                box = roots[0].getBBox();
                matrix = roots[0].getScreenCTM();
            } else {
                const bounds = roots.map(getElBoundsInSvg).filter(Boolean);
                if (!bounds.length) return null;
                const x = Math.min(...bounds.map(b => b.x)), y = Math.min(...bounds.map(b => b.y));
                box = {x, y, width:Math.max(...bounds.map(b => b.x+b.w))-x,
                    height:Math.max(...bounds.map(b => b.y+b.h))-y};
                matrix = liveSvg.getScreenCTM();
            }
        } catch (_) { return null; }
        if (!matrix) return null;
        const toScreen = (x,y) => ({x:matrix.a*x+matrix.c*y+matrix.e, y:matrix.b*x+matrix.d*y+matrix.f});
        const corners = [
            toScreen(box.x,box.y), toScreen(box.x+box.width,box.y),
            toScreen(box.x+box.width,box.y+box.height), toScreen(box.x,box.y+box.height)
        ];
        const center = {x:(corners[0].x+corners[2].x)/2, y:(corners[0].y+corners[2].y)/2};
        const unit = (x,y,fallback) => {
            const length = Math.hypot(x,y);
            return length > 0.0001 ? {x:x/length,y:y/length} : fallback;
        };
        const axisX = unit(matrix.a,matrix.b,{x:1,y:0});
        const axisY = unit(matrix.c,matrix.d,{x:0,y:1});
        const cornerNames = ['nw','ne','se','sw'], sideNames = ['n','e','s','w'];
        const handles = [];
        const addHandle = (edge,point) => {
            const dx=(edge.includes('e')?1:0)-(edge.includes('w')?1:0);
            const dy=(edge.includes('s')?1:0)-(edge.includes('n')?1:0);
            handles.push({...point,edge,angle:Math.atan2(axisX.y*dx+axisY.y*dy,axisX.x*dx+axisY.x*dy)*180/Math.PI});
        };
        corners.forEach((point,index) => {
            addHandle(cornerNames[index],point);
            const next=corners[(index+1)%4];
            addHandle(sideNames[index],{x:(point.x+next.x)/2,y:(point.y+next.y)/2});
        });
        const rightHandle = handles.find(h => h.edge === 'e');
        const rotation = {x:rightHandle.x+axisX.x*28,y:rightHandle.y+axisX.y*28};
        const result = {
            left:Math.min(...corners.map(p=>p.x)), top:Math.min(...corners.map(p=>p.y)),
            right:Math.max(...corners.map(p=>p.x)), bottom:Math.max(...corners.map(p=>p.y)),
            corners,center,handles,rotation
        };
        selectedScreenGeometryCache = {key:cacheKey,value:result};
        return result;
    }

    function selectedInteractionAt(clientX, clientY) {
        const corner=editorTools?.cornerAt(clientX,clientY);
        if(corner)return corner;
        const g = selectedScreenGeometry();
        if (!g) return null;
        if (Math.hypot(clientX-g.rotation.x,clientY-g.rotation.y) <= 9) {
            return {type:'rotate',handle:true};
        }
        let nearestHandle = null;
        g.handles.forEach(handle => {
            if (Math.abs(clientX-handle.x)>7 || Math.abs(clientY-handle.y)>7) return;
            const distance=Math.hypot(clientX-handle.x,clientY-handle.y);
            if (!nearestHandle || distance<nearestHandle.distance) nearestHandle={...handle,distance};
        });
        if (nearestHandle) return {type:'resize',edge:nearestHandle.edge,angle:nearestHandle.angle,handle:true};
        const edges=['n','e','s','w'];
        let nearestEdge = null;
        g.corners.forEach((point,index) => {
            const next=g.corners[(index+1)%4],dx=next.x-point.x,dy=next.y-point.y;
            const lengthSquared=dx*dx+dy*dy;
            const t=lengthSquared ? Math.max(0,Math.min(1,((clientX-point.x)*dx+(clientY-point.y)*dy)/lengthSquared)) : 0;
            const distance=Math.hypot(clientX-point.x-t*dx,clientY-point.y-t*dy);
            if (!nearestEdge || distance<nearestEdge.distance) nearestEdge={edge:edges[index],distance};
        });
        if (!nearestEdge || nearestEdge.distance>4) return null;
        return {type:'resize',edge:nearestEdge.edge,angle:g.handles.find(h=>h.edge===nearestEdge.edge).angle};
    }

    function artboardScreenGeometry() {
        if (!liveSvg) return null;
        const matrix = liveSvg.getScreenCTM();
        if (!matrix) return null;
        const toScreen = (x, y) => ({ x: matrix.a * x + matrix.c * y + matrix.e, y: matrix.b * x + matrix.d * y + matrix.f });
        const tl = toScreen(canvasOriginX, canvasOriginY);
        const tr = toScreen(canvasOriginX + canvasW, canvasOriginY);
        const br = toScreen(canvasOriginX + canvasW, canvasOriginY + canvasH);
        const bl = toScreen(canvasOriginX, canvasOriginY + canvasH);
        const corners = [tl, tr, br, bl];
        const handles = [
            { edge: 'nw', x: tl.x, y: tl.y, angle: -135 },
            { edge: 'n', x: (tl.x + tr.x) / 2, y: (tl.y + tr.y) / 2, angle: -90 },
            { edge: 'ne', x: tr.x, y: tr.y, angle: -45 },
            { edge: 'e', x: (tr.x + br.x) / 2, y: (tr.y + br.y) / 2, angle: 0 },
            { edge: 'se', x: br.x, y: br.y, angle: 45 },
            { edge: 's', x: (br.x + bl.x) / 2, y: (br.y + bl.y) / 2, angle: 90 },
            { edge: 'sw', x: bl.x, y: bl.y, angle: 135 },
            { edge: 'w', x: (bl.x + tl.x) / 2, y: (bl.y + tl.y) / 2, angle: 180 }
        ];
        return {
            left: Math.min(tl.x, tr.x, br.x, bl.x),
            top: Math.min(tl.y, tr.y, br.y, bl.y),
            right: Math.max(tl.x, tr.x, br.x, bl.x),
            bottom: Math.max(tl.y, tr.y, br.y, bl.y),
            corners,
            handles
        };
    }

    function refreshArtboardOverlay() {
        if (!artboardOverlayLayer) return;
        artboardOverlayLayer.replaceChildren();
        if (currentTool !== 'artboard' || !liveSvg) return;
        const g = artboardScreenGeometry();
        const matrix = drawSvg?.getScreenCTM();
        if (!g || !matrix) return;
        let inverse;
        try { inverse = matrix.inverse(); } catch (_) { return; }
        const ns = 'http://www.w3.org/2000/svg';
        const frame = document.createElementNS(ns, 'g');
        frame.setAttribute('class', 've-artboard-frame');
        frame.setAttribute('pointer-events', 'none');
        frame.setAttribute('transform', 'matrix(' + [inverse.a, inverse.b, inverse.c, inverse.d, inverse.e, inverse.f].join(',') + ')');
        const add = (tag, attrs) => {
            const node = document.createElementNS(ns, tag);
            Object.entries(attrs).forEach(([k, v]) => {
                node.setAttribute(k, String(v));
                if (['fill', 'stroke', 'stroke-width', 'stroke-dasharray'].includes(k)) node.style.setProperty(k, String(v), 'important');
            });
            frame.appendChild(node);
            return node;
        };
        const accent = '#1976d2';
        add('polygon', {
            class: 've-artboard-bounds',
            points: g.corners.map(p => `${p.x},${p.y}`).join(' '),
            fill: 'none',
            stroke: accent,
            'stroke-width': 1.5,
            'stroke-dasharray': '6 4'
        });
        const labelText = `01  ${Math.round(canvasW)} × ${Math.round(canvasH)}`;
        const badgeW = Math.max(82, labelText.length * 6.8 + 14);
        const badgeH = 18;
        const badgeY = g.top - badgeH - 4;
        add('rect', {
            class: 've-artboard-badge-bg',
            x: g.left,
            y: badgeY,
            width: badgeW,
            height: badgeH,
            rx: 3,
            fill: accent,
            stroke: 'none'
        });
        const badge = add('text', {
            class: 've-artboard-badge-text',
            x: g.left + 7,
            y: badgeY + 12.5,
            fill: '#ffffff',
            'font-size': 11,
            'font-weight': '600',
            'font-family': 'Arial, sans-serif'
        });
        badge.style.setProperty('fill', '#ffffff', 'important');
        badge.textContent = labelText;
        g.handles.forEach(handle => add('rect', {
            'data-ve-artboard-handle': handle.edge,
            x: handle.x - 4,
            y: handle.y - 4,
            width: 8,
            height: 8,
            fill: '#ffffff',
            stroke: accent,
            'stroke-width': 1.5
        }));
        artboardOverlayLayer.appendChild(frame);
    }

    function artboardInteractionAt(clientX, clientY) {
        const g = artboardScreenGeometry();
        if (!g) return null;
        let nearestHandle = null;
        g.handles.forEach(handle => {
            if (Math.abs(clientX - handle.x) > 8 || Math.abs(clientY - handle.y) > 8) return;
            const distance = Math.hypot(clientX - handle.x, clientY - handle.y);
            if (!nearestHandle || distance < nearestHandle.distance) nearestHandle = { ...handle, distance };
        });
        if (nearestHandle) return { type: 'artboard-resize', edge: nearestHandle.edge, angle: nearestHandle.angle, handle: true };
        const edges = ['n', 'e', 's', 'w'];
        let nearestEdge = null;
        g.corners.forEach((point, index) => {
            const next = g.corners[(index + 1) % 4], dx = next.x - point.x, dy = next.y - point.y;
            const lengthSquared = dx * dx + dy * dy;
            const t = lengthSquared ? Math.max(0, Math.min(1, ((clientX - point.x) * dx + (clientY - point.y) * dy) / lengthSquared)) : 0;
            const distance = Math.hypot(clientX - point.x - t * dx, clientY - point.y - t * dy);
            if (!nearestEdge || distance < nearestEdge.distance) nearestEdge = { edge: edges[index], distance };
        });
        if (nearestEdge && nearestEdge.distance <= 5) {
            return { type: 'artboard-resize', edge: nearestEdge.edge, angle: g.handles.find(h => h.edge === nearestEdge.edge).angle };
        }
        const badgeHit = clientX >= g.left && clientX <= g.left + 130 && clientY >= g.top - 24 && clientY <= g.top;
        if (badgeHit || (clientX >= g.left && clientX <= g.right && clientY >= g.top && clientY <= g.bottom)) {
            return { type: 'artboard-move' };
        }
        return null;
    }

    function cursorForInteraction(hit) {
        if (!hit) return currentTool === 'move' || spacebarDown ? 'grab' : 'default';
        if (hit.type === 'artboard-move') return 'move';
        if (hit.type === 'corner') return 'crosshair';
        if (hit.type === 'rotate') return rotCursorUrl;
        const angle=Number.isFinite(hit.angle) ? hit.angle
            : ({n:-90,s:90,e:0,w:180,ne:-45,nw:-135,se:45,sw:135}[hit.edge] || 0);
        return ['ew-resize','nwse-resize','ns-resize','nesw-resize'][((Math.round(angle/45)%4)+4)%4];
    }

    function setCanvasInteractionCursor(hit) {
        const cursor = cursorForInteraction(hit);
        canvasWrap.style.cursor = cursor;
        if (hit) {
            // SVG elements have their own cursor:pointer hover rule.  Locking
            // the cursor at the canvas level lets CSS override every child so
            // edge/vertex feedback cannot collapse back to a hand cursor.
            canvasWrap.classList.add('ve-cursor-locked');
            canvasWrap.style.setProperty('--ve-interaction-cursor', cursor);
        } else {
            canvasWrap.classList.remove('ve-cursor-locked');
            canvasWrap.style.removeProperty('--ve-interaction-cursor');
        }
    }

    function beginResizeInteraction(e) {
        if (selectedEls.some(isElementLocked)) return;
        isResizing = true;
        resizeStartPt = { x: e.clientX, y: e.clientY };
        getTopLevelEls(selectedEls).forEach(preserveStrokeWidthDuringResize);
        if (selectedEls.length > 1) {
            resizeMulti = true;
            resizeMultiData = [];
            let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
            getTopLevelEls(selectedEls).forEach(el => {
                const b = getElBoundsInSvg(el);
                if (b) { minX=Math.min(minX,b.x); minY=Math.min(minY,b.y); maxX=Math.max(maxX,b.x+b.w); maxY=Math.max(maxY,b.y+b.h); }
                const parentCTM = el.parentNode?.getScreenCTM?.() || liveSvg.getScreenCTM();
                resizeMultiData.push({el, origTransform:el.getAttribute('transform')||'',
                    svgToParent:parentCTM.inverse().multiply(liveSvg.getScreenCTM()),
                    origBBox:(()=>{try{return el.getBBox();}catch(err){return null;}})()});
            });
            resizeGroupBounds = {x:minX,y:minY,w:maxX-minX,h:maxY-minY};
            resizeOrigBBox = resizeGroupBounds;
        } else {
            resizeMulti = false;
            try { resizeOrigBBox = selectedEl.getBBox(); } catch(err) { resizeOrigBBox = null; }
            resizeOrigTransform = selectedEl.getAttribute('transform') || '';
            resizeVisualBounds = getElBoundsInSvg(selectedEl);
            try {
                resizeScreenToLocal = selectedEl.getScreenCTM()?.inverse() || null;
            } catch(err) { resizeScreenToLocal = null; }
        }
    }

    function beginRotateInteraction(e, pt) {
        if (selectedEls.some(isElementLocked)) return;
        isRotating = true;
        const bounds = selectedScreenGeometry();
        const centerClient = {x:(bounds.left+bounds.right)/2, y:(bounds.top+bounds.bottom)/2};
        rotCenterPt = getPointInSvg({clientX:centerClient.x,clientY:centerClient.y});
        rotStartAngle = Math.atan2(pt.y-rotCenterPt.y, pt.x-rotCenterPt.x);
        const svgCTM = liveSvg.getScreenCTM();
        rotOrigTransforms = selectedEls.map(el => {
            const pCTM = el.parentNode?.getScreenCTM?.() || svgCTM;
            const s2p = pCTM.inverse().multiply(svgCTM);
            return {el, origTransform:el.getAttribute('transform')||'', rotCx:s2p.a*rotCenterPt.x+s2p.c*rotCenterPt.y+s2p.e, rotCy:s2p.b*rotCenterPt.x+s2p.d*rotCenterPt.y+s2p.f};
        });
        rotOrigSelBoxTransform = selBox.getAttribute('transform') || '';
        setCanvasInteractionCursor({type:'rotate'});
    }

    // Given a list of selected elements, return only the "top-level" ones —
    // elements whose ancestor is NOT also in the selection. This prevents
    // double-movement when dragging a <g> and its children simultaneously.
    function getTopLevelEls(els) {
        if (els.length <= 1) return els.slice();
        const set = new Set(els);
        return els.filter(el => {
            let parent = el.parentNode;
            while (parent && parent !== liveSvg && parent !== document) {
                if (set.has(parent)) return false;
                parent = parent.parentNode;
            }
            return true;
        });
    }

    // Bake an element's compound transform into a single matrix relative to its parent SVG
    // This avoids the drift problem that occurs when using getCTM() which includes
    // the liveSvg-to-screen transform and causes position/scale errors on subsequent resizes.
    function bakeTransformRelative(el) {
        try {
            const elCTM = el.getScreenCTM();
            const parentCTM = (el.parentNode && el.parentNode.getScreenCTM) ? el.parentNode.getScreenCTM() : liveSvg.getScreenCTM();
            if (elCTM && parentCTM) {
                const local = parentCTM.inverse().multiply(elCTM);
                el.setAttribute('transform', `matrix(${local.a},${local.b},${local.c},${local.d},${local.e},${local.f})`);
            }
        } catch(e) {}
    }

    function getPointInSvg(e) {
        const matrix=liveSvg?.getScreenCTM();
        if (matrix) {
            const inverse=matrix.inverse();
            return {x:inverse.a*e.clientX+inverse.c*e.clientY+inverse.e,y:inverse.b*e.clientX+inverse.d*e.clientY+inverse.f};
        }
        const rect = viewport.getBoundingClientRect();
        return {
            x: (e.clientX - rect.left) / scale,
            y: (e.clientY - rect.top) / scale
        };
    }

    function rectsIntersect(ax, ay, aw, ah, bx, by, bw, bh) {
        return !(ax + aw < bx || bx + bw < ax || ay + ah < by || by + bh < ay);
    }

    function collectMarqueeHits(mx, my, mw, mh) {
        if (!liveSvg || mw <= 0 || mh <= 0) return [];
        if (marqueeCandidates) {
            const tolerance=Math.max(.5,1/Math.max(.05,scale||1));
            return marqueeCandidates.filter(({b})=>b&&rectsIntersect(mx-tolerance,my-tolerance,mw+tolerance*2,mh+tolerance*2,b.x,b.y,b.w,b.h)).map(({el})=>el);
        }
        const hits=[];
        const seen=new Set();
        const candidates=[];
        const selectionScope=editorTools?.isolation()||liveSvg;
        const tolerance=Math.max(0.5,1/Math.max(0.05,scale||1));
        // Touch selection: an element is selected as soon as its visual bounds
        // intersect the marquee. Structural imported <g> containers remain
        // excluded below, so intersection no longer selects the whole SVG.
        const touchesMarquee=b=>b && rectsIntersect(
            mx-tolerance,my-tolerance,mw+tolerance*2,mh+tolerance*2,
            b.x,b.y,b.w,b.h
        );

        // Imported SVG <g> nodes are structural containers and often span the
        // entire figure. Never include them as marquee candidates. Only groups
        // explicitly created by the user participate as one selectable object.
        selectionScope.querySelectorAll('g[data-user-group="true"]').forEach(group=>{
            if(group.closest('defs,clipPath,mask')||group.getAttribute('visibility')==='hidden')return;
            const parentUserGroup=group.parentElement?.closest?.('g[data-user-group="true"]');
            if(parentUserGroup&&parentUserGroup!==selectionScope)return;
            const b=getElBoundsInSvg(group);
            candidates.push({el:group,b});
            if(touchesMarquee(b)){hits.push(group);seen.add(group);}
        });

        const leafSelector='rect,circle,ellipse,line,text,path,polyline,polygon,image';
        selectionScope.querySelectorAll(leafSelector).forEach(el=>{
            if(seen.has(el)||el.closest('defs,clipPath,mask'))return;
            if(el.getAttribute('visibility')==='hidden'||el.getAttribute('data-role')==='background')return;
            // Children of a user-created group are represented by that group,
            // preventing both parent and descendants from being selected.
            const ownerGroup=el.closest('g[data-user-group="true"]');
            if(ownerGroup&&ownerGroup!==selectionScope)return;
            const b=getElBoundsInSvg(el);
            candidates.push({el,b});
            if(touchesMarquee(b)){hits.push(el);seen.add(el);}
        });
        marqueeCandidates=candidates;
        return hits;
    }

    canvasWrap.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return; // only left button
        if (!liveSvg) return;
        if (e.target.closest('.ve-workbench-panel,.ve-confirm')) return;
        pointerFrame.flush();
        marqueeBoundsCache=null;marqueeCandidates=null;

        // Close any open inline text editor when clicking outside it
        const openEditor = overlay.querySelector('.r-ve-inline-editor');
        if (openEditor && !openEditor.contains(e.target)) {
            if (typeof openEditor._commit === 'function') openEditor._commit();
            else openEditor.remove();
        }

        const pt = getPointInSvg(e);

        // Text-body presses move/edit text; explicit frame controls take
        // priority when the pointer is over a resize or rotation handle.
        let pointerHit = null;
        let textDownTarget = null;
        let repeatedTextClick = false;
        if (currentTool === 'select' && !spacebarDown) {
            pointerHit = resolvePointerHit(e);
            textDownTarget = pointerHit.textNode;
            // Hover has already completed the expensive transformed-bbox hit
            // test. Reuse that exact text target only when pointerHit did not find a target
            // (never let stale hover text override a concrete shape under the cursor).
            if (!textDownTarget && !pointerHit.target && hoveredEl) {
                const hoveredTag = hoveredEl.tagName?.toLowerCase();
                if (hoveredTag === 'text') textDownTarget = hoveredEl;
                else if (hoveredTag === 'tspan') textDownTarget = hoveredEl.closest('text');
            }
            const now = performance.now();
            repeatedTextClick = textDownTarget && (
                e.detail >= 2 || (
                    lastTextClick?.textNode === textDownTarget &&
                    now - lastTextClick.time <= 550 &&
                    Math.hypot(e.clientX - lastTextClick.x, e.clientY - lastTextClick.y) <= 14
                )
            );
            textPointerPress = textDownTarget
                ? { textNode: textDownTarget, x: e.clientX, y: e.clientY }
                : null;
        }

        const selectionHit = currentTool === 'select' && !spacebarDown && selectedEls.length
            ? selectedInteractionAt(e.clientX, e.clientY) : null;
        const interaction = selectionHit && (!textDownTarget || selectionHit.handle) ? selectionHit : null;
        if(interaction?.type==='corner'){
            setCanvasInteractionCursor(interaction);editorTools.beginCorner(interaction.index,e);
            e.preventDefault();e.stopPropagation();return;
        }
        if (interaction?.type === 'resize') {
            activeEdge = interaction.edge;
            setCanvasInteractionCursor(interaction);
            beginResizeInteraction(e);
            e.preventDefault(); e.stopPropagation(); return;
        }
        if (interaction?.type === 'rotate') {
            setCanvasInteractionCursor(interaction);
            beginRotateInteraction(e, pt);
            e.preventDefault();
            e.stopPropagation();
            return;
        }

        // Spacebar panning (spacebarDown handled by keydown/keyup)
        if (spacebarDown) {
            setCanvasInteractionCursor(null);
            isPanning = true;
            panStartX = e.clientX - panX;
            panStartY = e.clientY - panY;
            canvasWrap.style.cursor = 'grabbing';
            e.preventDefault();
            return;
        }

        if (currentTool === 'move') {
            setCanvasInteractionCursor(null);
            isPanning = true;
            panStartX = e.clientX - panX;
            panStartY = e.clientY - panY;
            canvasWrap.style.cursor = 'grabbing';
            e.preventDefault();
            return;
        }

        if (currentTool === 'artboard') {
            const hit = artboardInteractionAt(e.clientX, e.clientY);
            if (hit) {
                setCanvasInteractionCursor(hit);
                artboardDrag = {
                    mode: hit.type === 'artboard-move' ? 'move' : 'resize',
                    edge: hit.edge || '',
                    startClientX: e.clientX,
                    startClientY: e.clientY,
                    origX: canvasOriginX,
                    origY: canvasOriginY,
                    origW: canvasW,
                    origH: canvasH,
                    origPanX: panX,
                    origPanY: panY,
                    moved: false
                };
            }
            e.preventDefault();
            return;
        }

        if (currentTool === 'select') {
            // Text detected by the same geometry used for hover must take
            // precedence over the raw SVG event target. Otherwise a visible
            // hover highlight can be followed by selection of an underlying
            // rect/group, so the expected text selection box never appears.
            const target = textDownTarget || pointerHit?.target || findEditableTargetAtPointer(e);
            dragAxisLock = null;
            dragShiftToggle = null;
            if (target) {
                if (e.shiftKey && selectedEls.length > 0) {
                    // Defer removal until release so Shift can also constrain dragging.
                    const idx = selectedEls.indexOf(target);
                    if (isElementLocked(target)) {
                        multiSelect(idx >= 0 ? selectedEls.filter(el => el !== target) : [...selectedEls,target]);
                        e.preventDefault();
                        return;
                    }
                    if (idx >= 0) dragShiftToggle = target;
                    else multiSelect([...selectedEls,target]);
                }
                if (isElementLocked(target)) {
                    selectElement(target);
                    e.preventDefault();
                    return; // locked — no drag
                }
                // If target is already in multi-selection, start group drag
                if (selectedEls.length > 1 && selectedEls.includes(target)) {
                    isDragging = true;
                    dragMoved = false;
                    dragStartPt = { x: e.clientX, y: e.clientY };
                    // Compute drag roots: only top-level elements (filter out children of other selected elements)
                    dragRoots = getTopLevelEls(selectedEls);
                    // Store original transforms for drag roots only
                    dragRoots.forEach(sel => { sel._origTransform = sel.getAttribute('transform') || ''; });
                    pendingTextEdit = repeatedTextClick && textDownTarget
                        ? { textNode: textDownTarget, svgPt: pt }
                        : null;
                    e.preventDefault();
                    return;
                }
                selectElement(target);
                isDragging = true;
                dragMoved = false;
                dragStartPt = { x: e.clientX, y: e.clientY };
                dragOrigTransform = target.getAttribute('transform') || '';
                target._origTransform = dragOrigTransform;
                dragRoots = [target];
                pendingTextEdit = repeatedTextClick && textDownTarget
                    ? { textNode: textDownTarget, svgPt: pt }
                    : null;
            } else {
                deselectAll();
                // Start marquee selection
                isMarquee = true;
                marqueeBoundsCache=new Map();
                marqueeStartPt = pt;
                if (marqueeRect) {
                    marqueeRect.setAttribute('x', pt.x); marqueeRect.setAttribute('y', pt.y);
                    marqueeRect.setAttribute('width', 0); marqueeRect.setAttribute('height', 0);
                    marqueeRect.setAttribute('visibility', 'visible');
                }
            }
            e.preventDefault();
            return;
        }

        // Drawing tools — draw on the live SVG directly
        isDrawing = true;
        drawStart = pt;
        drawAxisLock = null;
        const ns = 'http://www.w3.org/2000/svg';
        const curFill = fillIsNone ? 'none' : fillInput.value;
        const curStroke = strokeIsNone ? 'none' : strokeInput.value;
        const curOpacity = getOpacityValue();

        if (currentTool === 'polygon') {
            tempEl = document.createElementNS(ns, 'polygon');
            tempEl.setAttribute('points', `${pt.x},${pt.y}`);
            tempEl.setAttribute('fill', curFill); tempEl.setAttribute('stroke', curStroke);
            tempEl.setAttribute('stroke-width', strokeWidthInput.value); tempEl.setAttribute('opacity', curOpacity);
            tempEl.setAttribute('data-polygon-sides', polygonSides);
            liveSvg.appendChild(tempEl);
        } else if (currentTool === 'rectangle' || currentTool === 'square') {
            tempEl = document.createElementNS(ns, 'rect');
            tempEl.setAttribute('x', pt.x); tempEl.setAttribute('y', pt.y);
            tempEl.setAttribute('width', 0); tempEl.setAttribute('height', 0);
            tempEl.setAttribute('fill', curFill); tempEl.setAttribute('stroke', curStroke);
            tempEl.setAttribute('stroke-width', strokeWidthInput.value); tempEl.setAttribute('opacity', curOpacity);
            liveSvg.appendChild(tempEl);
        } else if (currentTool === 'circle') {
            tempEl = document.createElementNS(ns, 'ellipse');
            tempEl.setAttribute('cx', pt.x); tempEl.setAttribute('cy', pt.y);
            tempEl.setAttribute('rx', 0); tempEl.setAttribute('ry', 0);
            tempEl.setAttribute('fill', curFill); tempEl.setAttribute('stroke', curStroke);
            tempEl.setAttribute('stroke-width', strokeWidthInput.value); tempEl.setAttribute('opacity', curOpacity);
            liveSvg.appendChild(tempEl);
        } else if (currentTool === 'line') {
            tempEl = document.createElementNS(ns, 'line');
            tempEl.setAttribute('x1', pt.x); tempEl.setAttribute('y1', pt.y);
            tempEl.setAttribute('x2', pt.x); tempEl.setAttribute('y2', pt.y);
            tempEl.setAttribute('stroke', curStroke); tempEl.setAttribute('stroke-width', strokeWidthInput.value);
            tempEl.setAttribute('opacity', curOpacity);
            tempEl.setAttribute('vector-effect', 'non-scaling-stroke');
            liveSvg.appendChild(tempEl);
        } else if (currentTool === 'text') {
            isDrawing = false;
            deselectAll();
            startInlineTextEdit(pt, null);
            e.preventDefault();
            e.stopPropagation(); // prevent click from bubbling to overlay (would close editor)
            return;
        }
        e.preventDefault();
    });

    const pointerFrame = latestFrame(e => handleCanvasMove(e));
    canvasWrap.addEventListener('mousemove', e => pointerFrame.schedule(e));
    function handleCanvasMove(e) {
        if (e.target?.closest?.('.ve-workbench-panel,.ve-confirm')) return;
        if (!isPanning && !isResizing && !isRotating && !isDragging && !isDrawing && !isMarquee && !artboardDrag && currentTool === 'select') {
            // Keep text-body movement except at explicit frame controls.
            const pointerHit = resolvePointerHit(e);
            const textBodyTarget = pointerHit.textNode;
            const selectionHit = selectedInteractionAt(e.clientX, e.clientY);
            setCanvasInteractionCursor(textBodyTarget && !selectionHit?.handle ? null : selectionHit);
            const hoverTarget = pointerHit.target;
            setHoveredElement(hoverTarget && hoverTarget.getAttribute('data-role') !== 'background' ? hoverTarget : null);
        } else {
            if (hoveredEl) setHoveredElement(null);
            if (!isPanning && !artboardDrag && currentTool === 'artboard') {
                setCanvasInteractionCursor(artboardInteractionAt(e.clientX, e.clientY));
            }
        }
        if (isPanning) {
            panX = e.clientX - panStartX;
            panY = e.clientY - panStartY;
            applyTransform();
            return;
        }
        if (artboardDrag) {
            let dxS = e.clientX - artboardDrag.startClientX;
            let dyS = e.clientY - artboardDrag.startClientY;
            if (!artboardDrag.moved && Math.hypot(dxS, dyS) < 2) return;
            artboardDrag.moved = true;
            if (artboardDrag.mode === 'move') {
                if (e.shiftKey) {
                    if (Math.abs(dxS) >= Math.abs(dyS)) dyS = 0;
                    else dxS = 0;
                }
                const newX = artboardDrag.origX + dxS / scale;
                const newY = artboardDrag.origY + dyS / scale;
                panX = artboardDrag.origPanX + (newX - artboardDrag.origX) * scale;
                panY = artboardDrag.origPanY + (newY - artboardDrag.origY) * scale;
                updateArtboard(newX, newY, artboardDrag.origW, artboardDrag.origH, { applyViewportTransform: true });
                return;
            }
            const edge = artboardDrag.edge;
            const hasW = edge.includes('w'), hasE = edge.includes('e');
            const hasN = edge.includes('n'), hasS = edge.includes('s');
            const dx = dxS / scale, dy = dyS / scale;
            const { origX, origY, origW, origH } = artboardDrag;
            let newX = origX, newY = origY, newW = origW, newH = origH;
            if (e.altKey) {
                if (hasW) newW = clampNumber(origW - 2 * dx, 50, 10000);
                else if (hasE) newW = clampNumber(origW + 2 * dx, 50, 10000);
                if (hasN) newH = clampNumber(origH - 2 * dy, 50, 10000);
                else if (hasS) newH = clampNumber(origH + 2 * dy, 50, 10000);
            } else {
                if (hasW) newW = clampNumber(origW - dx, 50, 10000);
                else if (hasE) newW = clampNumber(origW + dx, 50, 10000);
                if (hasN) newH = clampNumber(origH - dy, 50, 10000);
                else if (hasS) newH = clampNumber(origH + dy, 50, 10000);
            }
            if (e.shiftKey && (hasW || hasE) && (hasN || hasS)) {
                const ratio = origW / origH;
                if (Math.abs(newW / origW - 1) >= Math.abs(newH / origH - 1)) {
                    newH = clampNumber(newW / ratio, 50, 10000);
                    newW = newH * ratio;
                } else {
                    newW = clampNumber(newH * ratio, 50, 10000);
                    newH = newW / ratio;
                }
            }
            if (e.altKey) {
                if (hasW || hasE) newX = origX + (origW - newW) / 2;
                if (hasN || hasS) newY = origY + (origH - newH) / 2;
            } else {
                if (hasW) newX = origX + origW - newW;
                if (hasN) newY = origY + origH - newH;
            }
            panX = artboardDrag.origPanX + (newX - origX) * scale;
            panY = artboardDrag.origPanY + (newY - origY) * scale;
            updateArtboard(newX, newY, newW, newH, { applyViewportTransform: true });
            return;
        }

        if (isResizing && resizeOrigBBox) {
            // Convert screen-space delta to SVG coordinate space
            const svgCTM = liveSvg.getScreenCTM();
            const dxS = e.clientX - resizeStartPt.x;
            const dyS = e.clientY - resizeStartPt.y;
            let dx, dy;

            // Always project screen delta into the coordinate space appropriate for the element
            if (!resizeMulti && resizeScreenToLocal) {
                // Include nested group transforms so the handle follows the pointer.
                const m = resizeScreenToLocal;
                dx = m.a * dxS + m.c * dyS;
                dy = m.b * dxS + m.d * dyS;
            } else {
                if (svgCTM) {
                    const inv = svgCTM.inverse();
                    dx = inv.a * dxS + inv.c * dyS;
                    dy = inv.b * dxS + inv.d * dyS;
                } else {
                    dx = dxS / scale;
                    dy = dyS / scale;
                }
            }

            // For single rotated element always use local (untransformed) bbox
            const origW = (resizeMulti ? resizeGroupBounds.w : resizeOrigBBox.width) || 1;
            const origH = (resizeMulti ? resizeGroupBounds.h : resizeOrigBBox.height) || 1;

            const horizontalEdge = activeEdge.includes('e') || activeEdge.includes('w');
            const verticalEdge = activeEdge.includes('n') || activeEdge.includes('s');
            const rawSx = horizontalEdge
                ? Math.max(0.05, (origW + (activeEdge.includes('w') ? -dx : dx)) / origW)
                : 1;
            const rawSy = verticalEdge
                ? Math.max(0.05, (origH + (activeEdge.includes('n') ? -dy : dy)) / origH)
                : 1;
            // Side handles change one dimension; corner handles change both.
            // Shift keeps proportions, using the dominant corner movement.
            const proportionalScale = e.shiftKey
                ? (horizontalEdge && verticalEdge
                    ? (Math.abs(rawSx-1)>Math.abs(rawSy-1) ? rawSx : rawSy)
                    : (horizontalEdge ? rawSx : rawSy))
                : null;
            const finalSx = proportionalScale === null ? rawSx : proportionalScale;
            const finalSy = proportionalScale === null ? rawSy : proportionalScale;

            // Background rect: directly change width/height + sync canvas size
            if (!resizeMulti && selectedEl && selectedEl.getAttribute('data-role') === 'background') {
                const newW = Math.max(50, origW * finalSx);
                const newH = Math.max(50, origH * finalSy);
                selectedEl.setAttribute('width', newW);
                selectedEl.setAttribute('height', newH);
                updateCanvasSize(Math.round(newW), Math.round(newH));
                selectElement(selectedEl);
                return;
            }

            if (resizeMulti) {
                // Scale around the edge opposite the one being dragged.
                const gx = activeEdge.includes('w') ? resizeGroupBounds.x + resizeGroupBounds.w : resizeGroupBounds.x;
                const gy = activeEdge.includes('n') ? resizeGroupBounds.y + resizeGroupBounds.h : resizeGroupBounds.y;
                const scaling = liveSvg.createSVGMatrix().translate(gx,gy)
                    .scaleNonUniform(finalSx,finalSy).translate(-gx,-gy);
                resizeMultiData.forEach(d => {
                    if (!d.origBBox) return;
                    // One SVG-space frame can span elements in different groups.
                    const m = d.svgToParent.multiply(scaling).multiply(d.svgToParent.inverse());
                    d.el.setAttribute('transform',
                        `matrix(${m.a},${m.b},${m.c},${m.d},${m.e},${m.f}) ${d.origTransform}`);
                });
                refreshSelectionHighlights();
            } else if (selectedEl) {
                // Single element resize: apply scale in element's local space
                const ox = activeEdge.includes('w') ? resizeOrigBBox.x + resizeOrigBBox.width : resizeOrigBBox.x;
                const oy = activeEdge.includes('n') ? resizeOrigBBox.y + resizeOrigBBox.height : resizeOrigBBox.y;
                selectedEl.setAttribute('transform',
                    `${resizeOrigTransform} translate(${ox}, ${oy}) scale(${finalSx}, ${finalSy}) translate(${-ox}, ${-oy})`);
                // Update selection box to follow during drag (use showSelBoxForElement)
                showSelBoxForElement(selectedEl, 2);
            }
            return;
        }

        if (isRotating && rotCenterPt) {
            const pt = getPointInSvg(e);
            const curAngle = Math.atan2(pt.y - rotCenterPt.y, pt.x - rotCenterPt.x);
            let angleDeg = (curAngle - rotStartAngle) * (180 / Math.PI);
            // Shift: snap to 15° increments
            if (e.shiftKey) angleDeg = Math.round(angleDeg / 15) * 15;
            const cx = rotCenterPt.x, cy = rotCenterPt.y;
            rotOrigTransforms.forEach(d => {
                d.el.setAttribute('transform',
                    `rotate(${angleDeg}, ${d.rotCx}, ${d.rotCy}) ${d.origTransform}`);
            });
            refreshSelectionHighlights();
            // Compose rotation with existing selBox transform (OBB mode) — selBox uses liveSvg coords
            const rotUi = `rotate(${angleDeg}, ${cx}, ${cy})`;
            const composedUi = rotOrigSelBoxTransform ? `${rotUi} ${rotOrigSelBoxTransform}` : rotUi;
            if (selBox) selBox.setAttribute('transform', composedUi);
            if (resizeHandle) resizeHandle.setAttribute('transform', composedUi);
            rotHandles.forEach(rh => rh.setAttribute('transform', composedUi));
            return;
        }

        if (isDragging && dragRoots.length > 0) {
            // Move only "drag roots" (top-level selected elements).
            // Children of selected elements move automatically with their parent.
            // Per-element parent CTM ensures correct delta in each element's local space.
            const dxScreen = e.clientX - dragStartPt.x;
            const dyScreen = e.clientY - dragStartPt.y;
            if (!dragMoved && Math.hypot(dxScreen, dyScreen) < 4) return;
            dragMoved = true;
            pendingTextEdit = null;
            lastTextClick = null;
            if (!e.shiftKey) dragAxisLock = null;
            else if (!dragAxisLock) dragAxisLock = Math.abs(dxScreen) >= Math.abs(dyScreen) ? 'horizontal' : 'vertical';
            let moveX=dxScreen,moveY=dyScreen;
            if (dragAxisLock === 'horizontal') moveY = 0;
            if (dragAxisLock === 'vertical') moveX = 0;
            if (editorTools) {
                const rootCTM=liveSvg.getScreenCTM(), inverse=rootCTM.inverse();
                const snapped=editorTools.snapDrag(dragRoots,inverse.a*moveX+inverse.c*moveY,inverse.b*moveX+inverse.d*moveY,e.altKey,dragAxisLock);
                moveX=rootCTM.a*snapped.dx+rootCTM.c*snapped.dy;
                moveY=rootCTM.b*snapped.dx+rootCTM.d*snapped.dy;
            }
            if (dragAxisLock === 'horizontal') moveY = 0;
            if (dragAxisLock === 'vertical') moveX = 0;
            dragRoots.forEach(sel => {
                const orig = sel._origTransform || '';
                const parentNode = sel.parentNode;
                const parentCTM = (parentNode && parentNode.getScreenCTM)
                    ? parentNode.getScreenCTM()
                    : liveSvg.getScreenCTM();
                let dxLocal, dyLocal;
                if (parentCTM) {
                    const inv = parentCTM.inverse();
                    dxLocal = inv.a * moveX + inv.c * moveY;
                    dyLocal = inv.b * moveX + inv.d * moveY;
                } else {
                    dxLocal = moveX / scale;
                    dyLocal = moveY / scale;
                }
                sel.setAttribute('transform', `translate(${dxLocal}, ${dyLocal}) ${orig}`);
            });
            refreshSelectionHighlights();
            return;
        }

        if (isMarquee && marqueeStartPt) {
            const pt = getPointInSvg(e);
            const mx = Math.min(marqueeStartPt.x, pt.x), my = Math.min(marqueeStartPt.y, pt.y);
            const mw = Math.abs(pt.x - marqueeStartPt.x), mh = Math.abs(pt.y - marqueeStartPt.y);
            if (marqueeRect) {
                marqueeRect.setAttribute('x', mx); marqueeRect.setAttribute('y', my);
                marqueeRect.setAttribute('width', mw); marqueeRect.setAttribute('height', mh);
            }
            // Real-time selection during marquee drag
            if (mw > 3 && mh > 3) {
                const hits=collectMarqueeHits(mx,my,mw,mh);
                // Update selection visually without full property synchronization.
                selectedEls.forEach(el => { el.removeAttribute('data-ve-selected'); });
                if (hits.length > 0) {
                    selectedEls = hits;
                    selectedEl = hits[0];
                    hits.forEach(el => el.setAttribute('data-ve-selected', 'true'));
                } else {
                    selectedEls = [];
                    selectedEl = null;
                }
                refreshSelectionHighlights();
            }
            return;
        }

        if (!isDrawing || !tempEl) return;
        const pt = getPointInSvg(e);

        // Alt constrains the pointer direction to the dominant axis.  It is
        // intentionally based on screen intent (largest delta), so drawing
        // remains predictable at every zoom level.
        const dxFromStart = pt.x - drawStart.x;
        const dyFromStart = pt.y - drawStart.y;
        if (!e.altKey) drawAxisLock = null;
        if (e.altKey && !drawAxisLock && Math.hypot(dxFromStart,dyFromStart) > 1) {
            drawAxisLock = Math.abs(dxFromStart) >= Math.abs(dyFromStart) ? 'horizontal' : 'vertical';
        }
        const axisPoint = !e.altKey ? pt : (drawAxisLock === 'vertical'
            ? {x:drawStart.x, y:pt.y}
            : {x:pt.x, y:drawStart.y});

        if (currentTool === 'polygon') {
            // Polygon: center is drawStart, radius is distance from center to current point
            const dx = pt.x - drawStart.x;
            const dy = pt.y - drawStart.y;
            const radius = Math.sqrt(dx * dx + dy * dy);
            if (radius < 1) return;
            const sides = parseInt(tempEl.getAttribute('data-polygon-sides')) || polygonSides;
            const startAngle = e.altKey
                ? (Math.abs(dx) >= Math.abs(dy) ? (dx >= 0 ? 0 : Math.PI) : (dy >= 0 ? Math.PI/2 : -Math.PI/2))
                : Math.atan2(dy, dx); // angle from center to mouse
            const points = [];
            for (let i = 0; i < sides; i++) {
                const angle = startAngle + (2 * Math.PI * i) / sides;
                let rx = radius, ry = radius;
                if (!e.shiftKey) {
                    // Free polygon: use elliptical radii based on dx/dy
                    rx = Math.abs(dx);
                    ry = Math.abs(dy);
                    if (rx < 1) rx = 1;
                    if (ry < 1) ry = 1;
                }
                // Shift held = regular polygon (equal radii); otherwise stretch to fit
                const px = drawStart.x + (e.shiftKey ? radius : rx) * Math.cos(startAngle + (2 * Math.PI * i) / sides);
                const py = drawStart.y + (e.shiftKey ? radius : ry) * Math.sin(startAngle + (2 * Math.PI * i) / sides);
                points.push(`${px},${py}`);
            }
            tempEl.setAttribute('points', points.join(' '));
        } else if (currentTool === 'rectangle' || currentTool === 'square') {
            const dx=pt.x-drawStart.x,dy=pt.y-drawStart.y;
            let width=Math.abs(dx),height=Math.abs(dy);
            if(currentTool==='square'||e.shiftKey){
                const size=Math.max(width,height);width=size;height=size;
            }
            tempEl.setAttribute('x',dx<0?drawStart.x-width:drawStart.x);
            tempEl.setAttribute('y',dy<0?drawStart.y-height:drawStart.y);
            tempEl.setAttribute('width',width);
            tempEl.setAttribute('height',height);
        } else if (currentTool === 'circle') {
            const rx = Math.abs(pt.x - drawStart.x);
            const ry = Math.abs(pt.y - drawStart.y);
            if (e.shiftKey) {
                // Constrain to circle
                const r = Math.max(rx, ry);
                tempEl.setAttribute('rx', r);
                tempEl.setAttribute('ry', r);
            } else {
                tempEl.setAttribute('rx', rx);
                tempEl.setAttribute('ry', ry);
            }
        } else if (currentTool === 'line') {
            tempEl.setAttribute('x2', axisPoint.x); tempEl.setAttribute('y2', axisPoint.y);
        }
    }

    canvasWrap.addEventListener('mouseleave', () => { pointerFrame.flush(); setHoveredElement(null); });

    canvasWrap.addEventListener('mouseup', (e) => {
        pointerFrame.flush();
        editorTools?.clearGuides();
        if (isPanning) {
            isPanning = false;
            setCanvasInteractionCursor(null);
            canvasWrap.style.cursor = spacebarDown ? 'grab' : (currentTool === 'move' ? 'grab' : 'default');
            return;
        }
        if (artboardDrag) {
            const drag = artboardDrag;
            artboardDrag = null;
            setCanvasInteractionCursor(currentTool === 'artboard' ? artboardInteractionAt(e.clientX, e.clientY) : null);
            if (drag.moved) {
                const isZh = ctx.currentLang === 'zh';
                saveState(drag.mode === 'move' ? (isZh ? '移动画布' : 'Move artboard') : (isZh ? '调整画布大小' : 'Resize artboard'));
            }
            return;
        }
        if (isResizing) {
            isResizing = false;
            setCanvasInteractionCursor(null);
            resizeOrigBBox = null;
            resizeVisualBounds = null;
            resizeScreenToLocal = null;
            // Bake the compound transform into a local matrix (relative to liveSvg, not absolute CTM)
            if (resizeMulti && selectedEls.length > 0) {
                selectedEls.forEach(el => {
                    if (el.getAttribute('data-role') === 'background') return;
                    bakeTransformRelative(el);
                });
                resizeMulti = false;
                resizeMultiData = [];
                resizeGroupBounds = null;
                multiSelect(selectedEls);
            } else if (selectedEl && selectedEl.getAttribute('data-role') !== 'background') {
                bakeTransformRelative(selectedEl);
                resizeOrigTransform = selectedEl.getAttribute('transform') || '';
                selectElement(selectedEl);
            }
            saveState();
            return;
        }
        if (isRotating) {
            isRotating = false;
            setCanvasInteractionCursor(null);
            // Bake rotation transforms
            rotOrigTransforms.forEach(d => {
                if (d.el.getAttribute('data-role') === 'background') return;
                bakeTransformRelative(d.el);
            });
            rotOrigTransforms = [];
            rotCenterPt = null;
            // Clear rotation transforms from selection UI before recalculating
            if (selBox) selBox.removeAttribute('transform');
            if (resizeHandle) resizeHandle.removeAttribute('transform');
            rotHandles.forEach(rh => rh.removeAttribute('transform'));
            if (selectedEls.length > 1) multiSelect(selectedEls);
            else if (selectedEl) selectElement(selectedEl);
            saveState();
            return;
        }
        if (isDragging) {
            const shiftToggle = !dragMoved ? dragShiftToggle : null;
            dragAxisLock = null;
            dragShiftToggle = null;
            const editRequest = !dragMoved ? pendingTextEdit : null;
            const clickedText = !dragMoved && textPointerPress?.textNode && liveSvg.contains(textPointerPress.textNode)
                ? textPointerPress.textNode
                : null;
            isDragging = false;
            // Update origTransform for drag roots only (they are the ones we moved)
            dragRoots.forEach(sel => { sel._origTransform = sel.getAttribute('transform') || ''; });
            dragRoots = [];
            if (selectedEl) dragOrigTransform = selectedEl.getAttribute('transform') || '';
            if (!dragMoved && textPointerPress) {
                lastTextClick = {
                    textNode: textPointerPress.textNode,
                    time: performance.now(),
                    x: textPointerPress.x,
                    y: textPointerPress.y
                };
            }
            pendingTextEdit = null;
            textPointerPress = null;
            if (shiftToggle) {
                multiSelect(selectedEls.filter(el => el !== shiftToggle));
            } else if (editRequest?.textNode && liveSvg.contains(editRequest.textNode)) {
                selectElement(editRequest.textNode);
                syncPropsFromElement(editRequest.textNode);
                startInlineTextEdit(editRequest.svgPt, editRequest.textNode);
            } else if (clickedText) {
                // A plain click is a selection action. Reconfirm the exact
                // text node on mouseup so no overlapping SVG element can
                // replace it during the click sequence.
                selectElement(clickedText);
            } else if (dragMoved) {
                saveState();
            }
            dragMoved = false;
            return;
        }
        if (isMarquee) {
            isMarquee = false;
            if (marqueeRect) {
                const mx = parseFloat(marqueeRect.getAttribute('x'));
                const my = parseFloat(marqueeRect.getAttribute('y'));
                const mw = parseFloat(marqueeRect.getAttribute('width'));
                const mh = parseFloat(marqueeRect.getAttribute('height'));
                marqueeRect.setAttribute('visibility', 'hidden');
                if (mw > 3 && mh > 3) {
                    const hits=collectMarqueeHits(mx,my,mw,mh);
                    if (hits.length > 0) multiSelect(hits);
                }
            }
            marqueeBoundsCache=null;marqueeCandidates=null;
            return;
        }
        if (isDrawing) {
            isDrawing = false;
            tempEl = null;
            saveState();
        }
    });

    // Double-click selects anchors for shapes; text keeps inline editing.
    canvasWrap.addEventListener('dblclick', (e) => {
        if (currentTool !== 'select') return;
        if (e.target.closest('.ve-workbench-panel,.ve-confirm')) return;
        if (overlay.querySelector('.r-ve-inline-editor')) {
            e.preventDefault();
            e.stopPropagation();
            return;
        }
        const shape=e.target.closest?.('path,rect,circle,ellipse,line,polyline,polygon');
        if(shape&&liveSvg?.contains(shape)&&shape.getAttribute('data-role')!=='background'&&
            !shape.closest('defs,clipPath,mask')&&!isElementLocked(shape)&&
            selectedEls.some(el=>el===shape||el.contains(shape))){
            selectElement(shape);
            activateCanvasTool('anchor');
            e.preventDefault();e.stopPropagation();return;
        }
        if (beginInlineTextEditAtPointer(e)) {
            e.preventDefault();
            e.stopPropagation();
            return;
        }
        let target = findEditableTargetAtPointer(e);
        if (!target) {
            // Fallback: try to find text element near the click point using elementsFromPoint
            const els = document.elementsFromPoint(e.clientX, e.clientY);
            for (const el of els) {
                if (el.tagName && (el.tagName.toLowerCase() === 'text' || el.tagName.toLowerCase() === 'tspan')) {
                    target = el.tagName.toLowerCase() === 'tspan' ? (el.closest('text') || el) : el;
                    break;
                }
            }
            if (!target) {
                // Also check for g elements containing text
                for (const el of els) {
                    if (el.tagName && el.tagName.toLowerCase() === 'g') {
                        const innerT = el.querySelector('text');
                        if (innerT) { target = innerT; break; }
                    }
                }
            }
            if (!target) return;
        }
        let tag = target.tagName.toLowerCase();
        // If target is a group, check for inner text element
        if (tag === 'g') {
            const innerText = target.querySelector('text');
            if (innerText) { target = innerText; tag = 'text'; }
        }
        if (tag === 'text' || tag === 'tspan') {
            if (tag === 'tspan') target = target.closest('text') || target;
            const pt = getPointInSvg(e);
            selectElement(target);
            syncPropsFromElement(target);
            startInlineTextEdit(pt, target);
        }
    });

    // Wheel zoom
    canvasWrap.addEventListener('wheel', (e) => {
        if (e.target.closest('.ve-workbench-panel')) return;
        e.preventDefault();
        const d = e.deltaY > 0 ? 0.9 : 1.1;
        const rect = canvasWrap.getBoundingClientRect();
        const mx = e.clientX - rect.left, my = e.clientY - rect.top;
        panX = mx - (mx - panX) * d;
        panY = my - (my - panY) * d;
        scale *= d;
        applyTransform();
    }, { passive: false });

    // Keyboard
    let spacebarDown = false;
    let ctrlTap=false;
    const blocksCtrlTap=target=>target?.closest?.('input,textarea,select,[contenteditable="true"],dialog')||document.querySelector('.ve-confirm,dialog[open]');
    listen(window,'keydown',event=>{
        if(event.key!=='Control'){ctrlTap=false;return;}
        if(!event.repeat)ctrlTap=!event.altKey&&!event.shiftKey&&!event.metaKey&&!blocksCtrlTap(event.target)&&!isDrawing&&!isDragging&&!isResizing&&!isRotating&&!isPanning&&!isMarquee&&!artboardDrag&&!editorTools?.roundingActive();
    },{capture:true});
    listen(window,'keyup',event=>{
        const switchToSelect=event.key==='Control'&&ctrlTap&&!blocksCtrlTap(event.target);
        ctrlTap=false;
        if(switchToSelect)activateCanvasTool('select');
    },{capture:true});
    for(const type of ['mousedown','pointerdown','wheel','blur'])listen(window,type,()=>{ctrlTap=false;},{capture:true});
    const keyHandler = (e) => {
        if (!document.body.contains(overlay)) { document.removeEventListener('keydown', keyHandler); document.removeEventListener('keyup', keyUpHandler); return; }
        if (overlay.querySelector('.ve-confirm')) return;
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); editorTools?.save().catch(error=>rlog(error.message)); return; }
        // Toolbar focus must not swallow document undo; text fields keep native editing undo.
        const editingText = e.target.closest?.('input,textarea,[contenteditable="true"]');
        const historyKey = e.key.toLowerCase();
        if (!editingText && !e.isComposing && !e.altKey && (e.ctrlKey || e.metaKey) && (historyKey === 'z' || historyKey === 'y')) {
            e.preventDefault();
            e.stopPropagation();
            if (historyKey === 'y' || e.shiftKey) redo();
            else undo();
            return;
        }
        if (e.target.closest?.('.ve-advanced-controls,.ve-pen-menu,.ve-shape-menu,.r-ve-swatches,.r-ve-paint-trigger')) return;
        // Ignore spacebar when typing in text editor
        if (e.target.tagName === 'TEXTAREA' || e.target.tagName === 'INPUT') return;
        if (!e.ctrlKey && !e.metaKey && !e.altKey && e.shiftKey && e.key.toLowerCase() === 'o') {
            e.preventDefault();
            activateCanvasTool(currentTool === 'artboard' ? 'select' : 'artboard');
            return;
        }
        if (e.key === ' ' && !spacebarDown) {
            spacebarDown = true;
            canvasWrap.style.cursor = 'grab';
            e.preventDefault();
            return;
        }
        if (e.ctrlKey && e.key === 'c') {
            if (selectedEls.length > 1) { clipboardEls = selectedEls.map(el => el.cloneNode(true)); clipboardEl = null; }
            else if (selectedEl) { clipboardEl = selectedEl.cloneNode(true); clipboardEls = null; }
        }
        if (e.ctrlKey && e.key === 'v') { execCtxAction('paste'); }
        if (e.ctrlKey && e.key === 'd') { e.preventDefault(); execCtxAction('dup'); }
        if (e.ctrlKey && e.shiftKey && (e.key === 'g' || e.key === 'G')) { e.preventDefault(); ungroupSelected(); }
        else if (e.ctrlKey && (e.key === 'g' || e.key === 'G')) { e.preventDefault(); groupSelected(); }
        if ((e.key === 'Delete' || e.key === 'Backspace') && (selectedEl || selectedEls.length > 0 || editorTools?.hasSelectedGuide())) { e.preventDefault(); deleteSelected(); }
        if (e.key === 'Escape') {
            if (artboardDrag) {
                const d = artboardDrag;
                artboardDrag = null;
                panX = d.origPanX;
                panY = d.origPanY;
                updateArtboard(d.origX, d.origY, d.origW, d.origH, { applyViewportTransform: true });
                setCanvasInteractionCursor(null);
            } else if (currentTool === 'artboard') {
                activateCanvasTool('select');
            }
            deselectAll();
            hideContextMenu();
        }
    };
    const keyUpHandler = (e) => {
        if (!document.body.contains(overlay)) { document.removeEventListener('keyup', keyUpHandler); return; }
        if (e.key === ' ') {
            e.preventDefault();
            spacebarDown = false;
            if (!isPanning) {
                canvasWrap.style.cursor = (currentTool === 'select' || currentTool === 'anchor' || currentTool === 'artboard') ? 'default' : currentTool === 'move' ? 'grab' : 'crosshair';
            }
        }
    };
    listen(document, 'keydown', keyHandler);
    listen(document, 'keyup', keyUpHandler);

    // ===== EXPORT =====
    overlay.querySelector('.r-ve-export-unified-btn').onclick = () => showUnifiedExportDialog();

    function showUnifiedExportDialog() {
        editorTools?.finishPath();
        deselectAll();
        if (!liveSvg) return;
        const svgClone = liveSvg.cloneNode(true);
        svgClone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
        svgClone.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink');

        const isZh = ctx.currentLang === 'zh';
        const formats = ['tif', 'png', 'pdf', 'svg'];
        const dpiOptions = [72, 96, 150, 200, 300, 600];

        const dlg = document.createElement('div');
        dlg.style.cssText = 'position:fixed;inset:0;background:rgba(38,56,75,.16);z-index:90000;display:flex;align-items:center;justify-content:center;animation:fadeIn .15s;pointer-events:auto;';
        dlg.innerHTML = `
            <div style="background:var(--ve-surface);border-radius:10px;box-shadow:0 12px 48px rgba(38,56,75,.16);max-width:720px;width:92%;overflow:hidden;">
                <div style="padding:14px 18px;background:var(--ve-control);border-bottom:1px solid var(--ve-border);display:flex;align-items:center;justify-content:space-between;">
                    <span style="color:var(--ve-accent);font-weight:700;font-size:14px;"><i class="fas fa-file-export"></i> ${isZh?'导出预览':'Export Preview'}</span>
                    <button class="r-ve-export-dlg-close" style="background:none;border:none;color:var(--ve-muted);cursor:pointer;font-size:16px;padding:4px;"><i class="fas fa-times"></i></button>
                </div>
                <div style="padding:18px;display:flex;gap:20px;align-items:flex-start;">
                    <div style="flex:1;min-width:0;">
                        <div style="color:var(--ve-muted);font-size:11px;margin-bottom:6px;">${isZh?'预览':'Preview'}</div>
                        <div class="r-ve-export-preview" style="background:var(--ve-canvas);border:1px solid var(--ve-border);border-radius:6px;overflow:hidden;display:flex;align-items:center;justify-content:center;min-height:220px;max-height:420px;position:relative;">
                            <canvas class="r-ve-export-canvas" style="max-width:100%;max-height:420px;image-rendering:auto;"></canvas>
                            <div class="r-ve-export-loading" style="position:absolute;inset:0;display:none;align-items:center;justify-content:center;background:rgba(38,56,75,.16);color:var(--ve-accent);font-size:13px;"><i class="fas fa-spinner fa-spin"></i> ${isZh?'渲染中…':'Rendering…'}</div>
                        </div>
                        <div class="r-ve-export-size-info" style="color:var(--ve-muted);font-size:11px;margin-top:6px;text-align:center;"></div>
                    </div>
                    <div style="width:195px;flex-shrink:0;">
                        <div style="color:var(--ve-muted);font-size:11px;margin-bottom:8px;">${isZh?'导出设置':'Export Settings'}</div>
                        <label style="color:var(--ve-text);font-size:12px;display:block;margin-bottom:4px;">${isZh?'文件格式':'Format'}:</label>
                        <select class="r-ve-export-fmt" style="width:100%;background:var(--ve-control);color:var(--ve-text);border:1px solid var(--ve-border);border-radius:4px;padding:6px 8px;font-size:13px;cursor:pointer;margin-bottom:12px;">
                            ${formats.map(fm => `<option value="${fm}" ${fm==='tif'?'selected':''}>${fm.toUpperCase()}${fm==='tif'?' ('+(isZh?'默认':'Default')+')':''}</option>`).join('')}
                        </select>
                        <div class="r-ve-export-dpi-group">
                            <label style="color:var(--ve-text);font-size:12px;display:block;margin-bottom:4px;">DPI:</label>
                            <input type="number" class="r-ve-export-dpi" value="300" min="36" max="2400" step="1" style="width:100%;background:var(--ve-control);color:var(--ve-text);border:1px solid var(--ve-border);border-radius:4px;padding:6px 8px;font-size:13px;margin-bottom:6px;box-sizing:border-box;" />
                            <div class="r-ve-dpi-presets" style="display:flex;flex-wrap:wrap;gap:4px;margin-bottom:12px;">
                                ${dpiOptions.map(d => `<button class="r-ve-dpi-preset" data-dpi="${d}" style="flex:1;min-width:40px;padding:3px 0;background:${d===300?'#1976d2':'var(--ve-control)'};color:${d===300?'#fff':'var(--ve-text)'};border:1px solid ${d===300?'#1976d2':'var(--ve-border)'};border-radius:3px;font-size:11px;cursor:pointer;transition:.15s;">${d}</button>`).join('')}
                            </div>
                        </div>
                        <div class="r-ve-export-size-group" style="margin-bottom:12px;">
                            <label style="color:var(--ve-text);font-size:12px;display:block;margin-bottom:4px;">${isZh?'尺寸 (英寸)':'Size (inches)'}:</label>
                            <div style="display:flex;gap:4px;align-items:center;">
                                <input type="number" class="r-ve-export-inch-w" step="0.1" min="0.5" max="200" style="flex:1;width:0;background:var(--ve-control);color:var(--ve-text);border:1px solid var(--ve-border);border-radius:4px;padding:5px 6px;font-size:12px;box-sizing:border-box;" />
                                <span style="color:var(--ve-muted);font-size:12px;">×</span>
                                <input type="number" class="r-ve-export-inch-h" step="0.1" min="0.5" max="200" style="flex:1;width:0;background:var(--ve-control);color:var(--ve-text);border:1px solid var(--ve-border);border-radius:4px;padding:5px 6px;font-size:12px;box-sizing:border-box;" />
                                <button class="r-ve-lock-ratio" title="${isZh?'锁定宽高比':'Lock aspect ratio'}" style="background:none;border:1px solid var(--ve-border);border-radius:4px;color:var(--ve-accent);cursor:pointer;padding:3px 6px;font-size:12px;line-height:1;">
                                    <i class="fas fa-lock"></i>
                                </button>
                            </div>
                        </div>
                        <label style="color:var(--ve-text);font-size:12px;display:block;margin-bottom:4px;">${isZh?'输出尺寸':'Output Size'}:</label>
                        <div class="r-ve-export-dims" style="color:var(--ve-accent);font-size:13px;font-weight:600;margin-bottom:12px;">—</div>
                        <div class="r-ve-export-bg-group" style="display:none;margin-bottom:12px;">
                            <label style="color:var(--ve-text);font-size:12px;display:block;margin-bottom:4px;">${isZh?'背景':'Background'}:</label>
                            <div style="display:flex;gap:4px;">
                                <button class="r-ve-bg-opt" data-bg="white" style="flex:1;padding:5px;background:#1976d2;color:#fff;border:1px solid #1976d2;border-radius:3px;cursor:pointer;font-size:11px;">${isZh?'白色':'White'}</button>
                                <button class="r-ve-bg-opt" data-bg="transparent" style="flex:1;padding:5px;background:var(--ve-control);color:var(--ve-text);border:1px solid var(--ve-border);border-radius:3px;cursor:pointer;font-size:11px;">${isZh?'透明':'Transparent'}</button>
                            </div>
                        </div>
                        <button class="r-ve-export-confirm" style="width:100%;padding:10px;background:#1976d2;color:#fff;border:none;border-radius:6px;font-size:13px;font-weight:600;cursor:pointer;transition:.15s;">
                            <i class="fas fa-download"></i> ${isZh?'导出':'Export'}
                        </button>
                    </div>
                </div>
            </div>
        `;
        overlay.appendChild(dlg);

        const previewCanvas = dlg.querySelector('.r-ve-export-canvas');
        const fmtSelect = dlg.querySelector('.r-ve-export-fmt');
        const dpiSelect = dlg.querySelector('.r-ve-export-dpi');
        const dpiGroup = dlg.querySelector('.r-ve-export-dpi-group');
        const dimsDisplay = dlg.querySelector('.r-ve-export-dims');
        const sizeInfo = dlg.querySelector('.r-ve-export-size-info');
        const loadingEl = dlg.querySelector('.r-ve-export-loading');
        const confirmBtn = dlg.querySelector('.r-ve-export-confirm');
        const inchWInput = dlg.querySelector('.r-ve-export-inch-w');
        const inchHInput = dlg.querySelector('.r-ve-export-inch-h');
        const lockRatioBtn = dlg.querySelector('.r-ve-lock-ratio');
        const imageController=new AbortController();
        let imageLoadError=null;
        confirmBtn.disabled=true;
        loadingEl.style.display='flex';
        const imagesReady=require('./vector-export').inlineImages(svgClone,imageController.signal).catch(error=>{imageLoadError=error;});
        imagesReady.then(()=>{if(dlg.isConnected&&!editorEvents.signal.aborted)confirmBtn.disabled=!!imageLoadError;});
        function reportImageFailure(){
            const message=(isZh?'图片资源加载失败，已停止导出：':'Image resource loading failed; export stopped: ')+imageLoadError.message;
            sizeInfo.textContent=message;loadingEl.style.display='none';confirmBtn.disabled=true;
            return message;
        }

        // Size in inches (SVG coords are in points = 1/72 inch)
        let exportInchW = +(canvasW / documentUnitsPerInch).toFixed(4);
        let exportInchH = +(canvasH / documentUnitsPerInch).toFixed(4);
        let lockRatio = true;
        let exportBg = 'white'; // 'white' or 'transparent'
        const bgGroup = dlg.querySelector('.r-ve-export-bg-group');
        const bgBtns = dlg.querySelectorAll('.r-ve-bg-opt');
        function updateBgUI() {
            const fmt = getCurrentFmt();
            bgGroup.style.display = (fmt === 'png') ? 'block' : 'none';
            bgBtns.forEach(b => {
                const active = b.dataset.bg === exportBg;
                b.style.background = active ? '#1976d2' : 'var(--ve-control)';
                b.style.color = active ? '#fff' : 'var(--ve-text)';
                b.style.borderColor = active ? '#1976d2' : 'var(--ve-border)';
            });
        }
        bgBtns.forEach(b => { b.onclick = () => { exportBg = b.dataset.bg; updateBgUI(); renderPreview(); }; });
        const origAspect = (canvasW / canvasH) || (imgW / imgH);
        inchWInput.value = exportInchW;
        inchHInput.value = exportInchH;

        function updateLockBtn() {
            const icon = lockRatioBtn.querySelector('i');
            if (lockRatio) {
                icon.className = 'fas fa-lock';
                lockRatioBtn.style.color = 'var(--ve-accent)';
                lockRatioBtn.style.borderColor = 'var(--ve-accent)';
            } else {
                icon.className = 'fas fa-lock-open';
                lockRatioBtn.style.color = 'var(--ve-muted)';
                lockRatioBtn.style.borderColor = 'var(--ve-border)';
            }
        }
        updateLockBtn();
        lockRatioBtn.onclick = () => { lockRatio = !lockRatio; updateLockBtn(); };

        inchWInput.oninput = () => {
            exportInchW = parseFloat(inchWInput.value) || 1;
            if (lockRatio) {
                exportInchH = +(exportInchW / origAspect).toFixed(2);
                inchHInput.value = exportInchH;
            }
            renderPreview();
        };
        inchHInput.oninput = () => {
            exportInchH = parseFloat(inchHInput.value) || 1;
            if (lockRatio) {
                exportInchW = +(exportInchH * origAspect).toFixed(2);
                inchWInput.value = exportInchW;
            }
            renderPreview();
        };

        // Close
        dlg.querySelector('.r-ve-export-dlg-close').onclick = () => destroyExport();
        dlg.addEventListener('mousedown', (ev) => { if (ev.target === dlg) destroyExport(); });

        function getCurrentFmt() { return fmtSelect.value; }

        function updateDpiVisibility() {
            const fm = getCurrentFmt();
            dpiGroup.style.display = (fm === 'png' || fm === 'tif') ? 'block' : 'none';
        }

        let previewTimer=0,previewGeneration=0,previewUrl=null;
        function destroyExport() {
            imageController.abort();
            clearTimeout(previewTimer);previewGeneration++;
            if(previewUrl)URL.revokeObjectURL(previewUrl);previewUrl=null;
            previewCanvas.width=previewCanvas.height=0;
            editorEvents.signal.removeEventListener('abort',destroyExport);
            dlg.remove();
        }
        editorEvents.signal.addEventListener('abort',destroyExport,{once:true});
        function formatExportSize(bytes) {
            return bytes>=1048576 ? `${(bytes/1048576).toFixed(2)} MB` : `${(bytes/1024).toFixed(1)} KB`;
        }
        function renderPreview() { clearTimeout(previewTimer);const generation=++previewGeneration;previewTimer=setTimeout(()=>renderPreviewNow(generation),80); }
        async function renderPreviewNow(generation) {
            if(!dlg.isConnected||editorEvents.signal.aborted)return;
            await imagesReady;
            if(generation!==previewGeneration||!dlg.isConnected||editorEvents.signal.aborted)return;
            if(imageLoadError){reportImageFailure();return;}
            if(previewUrl)URL.revokeObjectURL(previewUrl);
            const fm = getCurrentFmt();
            const hasDpi = fm === 'png' || fm === 'tif';
            const dpi = hasDpi ? parseInt(dpiSelect.value) : (fm === 'pdf' ? 150 : 72);
            // Use user-specified inches × DPI for output dimensions
            const curW = exportInchW * 72;  // SVG coordinate size
            const curH = exportInchH * 72;
            const outW = Math.round(exportInchW * dpi);
            const outH = Math.round(exportInchH * dpi);
            if(!Number.isFinite(outW*outH)||outW<1||outH<1||exportInchW<=0||exportInchH<=0){
                dimsDisplay.textContent='—';sizeInfo.textContent=isZh?'请输入有效的尺寸和 DPI':'Enter valid dimensions and DPI';loadingEl.style.display='none';return;
            }
            if(hasDpi&&outW*outH>require('./vector-export').MAX_PIXELS){
                dimsDisplay.textContent=`${outW} × ${outH} px`;
                sizeInfo.textContent=isZh?'超过 3200 万像素，请降低 DPI 或尺寸':'Exceeds 32 megapixels; reduce DPI or dimensions';loadingEl.style.display='none';return;
            }
            sizeInfo.title='';
            if(fm==='tif'){
                sizeInfo.textContent=(isZh?'预计 TIF 文件大小：≈ ':'Estimated TIF size: ≈ ')+formatExportSize(require('./vector-codecs').tiffSize(outW,outH));
                sizeInfo.title=isZh?'按实际输出像素计算，与当前未压缩 RGBA TIFF 编码一致':'Calculated from output pixels using the actual uncompressed RGBA TIFF encoding';
            }else if(fm==='png'){
                sizeInfo.textContent=(isZh?'像素数据：≈ ':'Pixel data: ≈ ')+formatExportSize(outW*outH*4)+(isZh?'；PNG 文件大小取决于压缩结果':'; PNG file size depends on compression');
            }else if(fm==='pdf'){
                sizeInfo.textContent=isZh?'矢量 PDF 文件大小取决于图形内容':'Vector PDF file size depends on artwork content';
            }else sizeInfo.textContent='';

            // Update svgClone dimensions, viewBox, and background rect to match user size
            svgClone.setAttribute('width', curW);
            svgClone.setAttribute('height', curH);
            svgClone.setAttribute('viewBox', `${canvasOriginX} ${canvasOriginY} ${canvasW} ${canvasH}`);
            const cloneBg = svgClone.querySelector('[data-role="background"]');
            if (cloneBg) {
                cloneBg.removeAttribute('transform');
                cloneBg.setAttribute('x', canvasOriginX);
                cloneBg.setAttribute('y', canvasOriginY);
                cloneBg.setAttribute('width', canvasW);
                cloneBg.setAttribute('height', canvasH);
                // For PNG transparent mode, hide background rect
                if (fm === 'png' && exportBg === 'transparent') {
                    cloneBg.setAttribute('fill', 'none');
                } else {
                    cloneBg.setAttribute('fill', '#ffffff');
                }
            }

            if (fm === 'svg') {
                dimsDisplay.textContent = `${Math.round(curW)} × ${Math.round(curH)} (SVG)`;
            } else if(fm==='pdf') {
                dimsDisplay.textContent = `${exportInchW} × ${exportInchH} in (PDF)`;
            } else {
                dimsDisplay.textContent = `${outW} × ${outH} px`;
            }

            loadingEl.style.display = 'flex';
            const previewScale = Math.min(1,900/Math.max(outW,outH));
            previewCanvas.width = Math.max(1,Math.round(outW*previewScale));
            previewCanvas.height = Math.max(1,Math.round(outH*previewScale));
            const ctx = previewCanvas.getContext('2d');
            ctx.clearRect(0, 0, previewCanvas.width, previewCanvas.height);
            // Draw checkered bg for transparent PNG preview
            if (fm === 'png' && exportBg === 'transparent') {
                const tileSize = Math.max(8, previewCanvas.width / 40);
                for (let yy = 0; yy < previewCanvas.height; yy += tileSize) {
                    for (let xx = 0; xx < previewCanvas.width; xx += tileSize) {
                        ctx.fillStyle = ((xx / tileSize + yy / tileSize) % 2 < 1) ? '#e0e0e0' : '#ffffff';
                        ctx.fillRect(xx, yy, tileSize, tileSize);
                    }
                }
            }
            const scaleFactor = previewCanvas.width / curW;
            ctx.scale(scaleFactor, scaleFactor);

            const data = new XMLSerializer().serializeToString(svgClone);
            if(fm==='svg')sizeInfo.textContent='≈ '+formatExportSize(new TextEncoder().encode(data).length);
            const svgBlob = new Blob([data], {type:'image/svg+xml;charset=utf-8'});
            const url = previewUrl = URL.createObjectURL(svgBlob);
            const img = new Image();
            img.onload = () => {
                if(generation!==previewGeneration||!dlg.isConnected){URL.revokeObjectURL(url);return;}
                ctx.drawImage(img, 0, 0, curW, curH);
                URL.revokeObjectURL(url);
                loadingEl.style.display = 'none';
            };
            img.onerror = () => { if(generation===previewGeneration&&dlg.isConnected)loadingEl.style.display = 'none'; };
            img.src = url;
        }

        updateDpiVisibility();
        updateBgUI();
        renderPreview();
        fmtSelect.onchange = () => { updateDpiVisibility(); updateBgUI(); renderPreview(); };
        dpiSelect.oninput = () => {
            // Update preset button highlights
            dlg.querySelectorAll('.r-ve-dpi-preset').forEach(btn => {
                const active = parseInt(btn.dataset.dpi) === parseInt(dpiSelect.value);
                btn.style.background = active ? '#1976d2' : 'var(--ve-control)';
                btn.style.color = active ? '#fff' : 'var(--ve-text)';
                btn.style.borderColor = active ? '#1976d2' : 'var(--ve-border)';
            });
            renderPreview();
        };
        // DPI preset buttons
        dlg.querySelectorAll('.r-ve-dpi-preset').forEach(btn => {
            btn.onclick = () => {
                dpiSelect.value = btn.dataset.dpi;
                dpiSelect.dispatchEvent(new Event('input'));
            };
        });

        // Confirm export
        confirmBtn.onclick = async () => {
            await imagesReady;
            if(!dlg.isConnected||editorEvents.signal.aborted)return;
            if(imageLoadError){editorTools?.notify(reportImageFailure());return;}
            const fm = getCurrentFmt();

            if (fm === 'svg') {
                confirmBtn.disabled=true;
                try {
                    editorTools?.finishPath();
                    const savedSnapshot=documentSnapshot(),savedKey=editorRecoveryKey;
                    // Ensure viewBox and bg rect match before export
                    svgClone.setAttribute('width', exportInchW+'in');
                    svgClone.setAttribute('height', exportInchH+'in');
                    svgClone.setAttribute('viewBox', `${canvasOriginX} ${canvasOriginY} ${canvasW} ${canvasH}`);
                    const svgBg = svgClone.querySelector('[data-role="background"]');
                    if (svgBg) { svgBg.removeAttribute('transform'); svgBg.setAttribute('x', canvasOriginX); svgBg.setAttribute('y', canvasOriginY); svgBg.setAttribute('width', canvasW); svgBg.setAttribute('height', canvasH); }
                    svgClone.style.removeProperty('width');svgClone.style.removeProperty('height');svgClone.style.overflow='hidden';
                    const data = new XMLSerializer().serializeToString(svgClone);
                    const saved=await ipcRenderer.invoke('vector-save-file',{name:f.name.replace(/\.\w+$/,'')+'.svg',bytes:new TextEncoder().encode(data)});
                    if(saved){await editorTools?.markSaved(savedSnapshot,savedKey);destroyExport();}
                }catch(error){editorTools?.notify(error.message);}finally{confirmBtn.disabled=false;}
                return;
            }

            if (fm === 'pdf') {
                confirmBtn.disabled = true;
                try {
                    const {exportSvg} = require('./vector-export');
                    const svg = exportSvg(new XMLSerializer().serializeToString(svgClone),{x:canvasOriginX,y:canvasOriginY,w:canvasW,h:canvasH});
                    const bytes = await ipcRenderer.invoke('vector-export-pdf',{svg,width:exportInchW,height:exportInchH});
                    if (!editorEvents.signal.aborted) downloadBlob(new Blob([bytes],{type:'application/pdf'}),f.name.replace(/\.\w+$/,'')+'.pdf');
                    destroyExport();
                } catch (error) { editorTools?.notify(error.message); }
                finally { confirmBtn.disabled = false; }
                return;
            }

            // PNG / TIF
            const dpi = parseInt(dpiSelect.value);
            const outW = Math.round(exportInchW * dpi);
            const outH = Math.round(exportInchH * dpi);
            const expCanvas = document.createElement('canvas');
            if (!Number.isFinite(outW*outH) || outW<1 || outH<1 || outW*outH>32000000) {
                rlog(isZh?'导出超过 3200 万像素，请降低 DPI 或尺寸。':'Export exceeds 32 megapixels; reduce DPI or physical size.'); return;
            }
            expCanvas.width = outW; expCanvas.height = outH;
            const ctx = expCanvas.getContext('2d');
            const curW = exportInchW * 72, curH = exportInchH * 72;

            // Ensure svgClone matches export settings
            svgClone.setAttribute('width', curW);
            svgClone.setAttribute('height', curH);
            svgClone.setAttribute('viewBox', `${canvasOriginX} ${canvasOriginY} ${canvasW} ${canvasH}`);
            const expBg = svgClone.querySelector('[data-role="background"]');
            if (expBg) {
                expBg.removeAttribute('transform');
                expBg.setAttribute('x', canvasOriginX);
                expBg.setAttribute('y', canvasOriginY);
                expBg.setAttribute('width', canvasW);
                expBg.setAttribute('height', canvasH);
                expBg.setAttribute('fill', (fm === 'png' && exportBg === 'transparent') ? 'none' : '#ffffff');
            }

            const sf = outW / curW;
            ctx.scale(sf, sf);
            const data = new XMLSerializer().serializeToString(svgClone);
            const blob = new Blob([data], {type:'image/svg+xml;charset=utf-8'});
            const url = URL.createObjectURL(blob);
            const img = new Image();
            img.onload = async () => {
                ctx.drawImage(img, 0, 0, curW, curH);
                URL.revokeObjectURL(url);
                try {
                    const bytes = await require('./vector-export').encodeRaster(expCanvas,fm,dpi,geometryJobs);
                    if(!editorEvents.signal.aborted) downloadBlob(new Blob([bytes],{type:fm==='tif'?'image/tiff':'image/png'}),f.name.replace(/\.\w+$/,'')+(fm==='tif'?'.tif':'.png'));
                } catch(error) { editorTools?.notify(error.message); }
                finally { expCanvas.width=expCanvas.height=0; }
                destroyExport();
            };
            img.src = url;
        };

        confirmBtn.onmouseenter = () => { confirmBtn.style.background = '#1565c0'; };
        confirmBtn.onmouseleave = () => { confirmBtn.style.background = '#1976d2'; };
    }

    // ===== ALIGNMENT =====
    overlay.querySelectorAll('.r-ve-align-btn').forEach(btn => {
        btn.onclick = () => { btn.blur(); alignElements(btn.dataset.align); };
    });

    function alignElements(mode) {
        if (selectedEls.length < 1) return;
        // Gather visual bounds for each element
        const data = getTopLevelEls(selectedEls)
            .map(el => ({ el, b: getElBoundsInSvg(el) }))
            .filter(d => d.b);
        if (data.length < 1) return;

        let gMinX, gMinY, gMaxX, gMaxY;
        if (data.length === 1) {
            // Single element: align to the actual white artboard bounds.
            const artboardBounds = bgRect ? getElBoundsInSvg(bgRect) : null;
            gMinX = artboardBounds ? artboardBounds.x : 0;
            gMinY = artboardBounds ? artboardBounds.y : 0;
            gMaxX = artboardBounds ? artboardBounds.x + artboardBounds.w : canvasW;
            gMaxY = artboardBounds ? artboardBounds.y + artboardBounds.h : canvasH;
        } else {
            // Multiple elements: every alignment axis uses the complete selection bounds.
            // This makes center alignment independent of selection order: all element
            // centers meet at the midpoint of the left/right or top/bottom extremes.
            gMinX = Infinity; gMinY = Infinity; gMaxX = -Infinity; gMaxY = -Infinity;
            data.forEach(d => {
                gMinX = Math.min(gMinX, d.b.x);
                gMinY = Math.min(gMinY, d.b.y);
                gMaxX = Math.max(gMaxX, d.b.x + d.b.w);
                gMaxY = Math.max(gMaxY, d.b.y + d.b.h);
            });
        }

        data.forEach(d => {
            let dx = 0, dy = 0;
            if (mode === 'left') dx = gMinX - d.b.x;
            else if (mode === 'right') dx = gMaxX - (d.b.x + d.b.w);
            else if (mode === 'center-h') dx = (gMinX + gMaxX) / 2 - (d.b.x + d.b.w / 2);
            else if (mode === 'top') dy = gMinY - d.b.y;
            else if (mode === 'bottom') dy = gMaxY - (d.b.y + d.b.h);
            else if (mode === 'center-v') dy = (gMinY + gMaxY) / 2 - (d.b.y + d.b.h / 2);

            if (mode === 'left' || mode === 'right' || mode === 'center-h' || mode === 'top' || mode === 'bottom' || mode === 'center-v') {
                if (dx !== 0 || dy !== 0) applyTranslateOffset(d.el, dx, dy);
            }
        });

        // Distribute horizontally (needs 3+)
        if (mode === 'dist-h' && data.length >= 3) {
            data.sort((a, b) => a.b.x - b.b.x);
            const totalWidth = data.reduce((s, d) => s + d.b.w, 0);
            const totalGap = (gMaxX - gMinX) - totalWidth;
            const gap = totalGap / (data.length - 1);
            let curX = data[0].b.x + data[0].b.w + gap;
            for (let i = 1; i < data.length - 1; i++) {
                const dx = curX - data[i].b.x;
                if (dx !== 0) applyTranslateOffset(data[i].el, dx, 0);
                curX += data[i].b.w + gap;
            }
        }
        // Distribute vertically (needs 3+)
        if (mode === 'dist-v' && data.length >= 3) {
            data.sort((a, b) => a.b.y - b.b.y);
            const totalHeight = data.reduce((s, d) => s + d.b.h, 0);
            const totalGap = (gMaxY - gMinY) - totalHeight;
            const gap = totalGap / (data.length - 1);
            let curY = data[0].b.y + data[0].b.h + gap;
            for (let i = 1; i < data.length - 1; i++) {
                const dy = curY - data[i].b.y;
                if (dy !== 0) applyTranslateOffset(data[i].el, 0, dy);
                curY += data[i].b.h + gap;
            }
        }

        multiSelect(selectedEls);
        saveState();
    }

    function applyTranslateOffset(el, dx, dy) {
        // Alignment deltas are measured in liveSvg coordinates. Convert the delta
        // vector into the element parent's coordinate system before applying it.
        let localDx = dx, localDy = dy;
        try {
            const svgCTM = liveSvg.getScreenCTM();
            const parentCTM = el.parentNode?.getScreenCTM?.();
            if (svgCTM && parentCTM) {
                const svgToParent = parentCTM.inverse().multiply(svgCTM);
                localDx = svgToParent.a * dx + svgToParent.c * dy;
                localDy = svgToParent.b * dx + svgToParent.d * dy;
            }
        } catch (_) {}

        const cur = el.getAttribute('transform') || '';
        el.setAttribute('transform', `translate(${localDx},${localDy}) ${cur}`.trim());
        bakeTransformRelative(el);
    }

    function downloadBlob(blob, filename) {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = filename;
        document.body.appendChild(a); a.click(); document.body.removeChild(a);
        URL.revokeObjectURL(a.href);
        rlog((ctx.currentLang==='zh'?'已导出: ':'Exported: ') + filename);
    }

    // Close
    let closePending = false;
    async function closeEditor() {
        if (editorEvents.signal.aborted || closePending) return;
        closePending = true;
        try {
            gradientEditor?.close();
            if (editorTools && !(await editorTools.requestClose())) return;
            overlay.querySelector('.r-ve-text-panel')?._flushLiveChanges?.();
            pointerFrame.cancel();
            editorTools?.dispose();
            geometryJobs.dispose();
            editorEvents.abort();
            textHitIndex?.dispose();
            textHitIndex = null;
            strokeHitIndex?.dispose();
            strokeHitIndex = null;
            history.reset();
            document.removeEventListener('keydown', keyHandler);
            if (sessionKey) instance._liveEditorSessions.delete(sessionKey);
            overlay.remove();
            options.onClose?.();
            if (window.__standaloneEditorClose === closeEditor) window.__standaloneEditorClose = null;
            // If in standalone native window, close the window
            if (window.__editorStandalone) {
                await ipcRenderer.invoke('vector-editor-close-approved');
                window.close();
            }
        } catch (error) { rlog('[ERROR] '+error.message); }
        finally { closePending = false; }
    }
    overlay.querySelector('.r-ve-close-btn').onclick = () => closeEditor();
    overlay.onclick = e => {
        // Only close if clicking directly on the overlay background (not the window)
        // AND no inline text editor is open (text tool click can cause target to become overlay)
        if (e.target === overlay && !overlay.querySelector('.r-ve-inline-editor') && !liveMode) {
            closeEditor();
        }
    };

    editorTools = require('./vector-editor-tools').mount({overlay,canvas:canvasWrap,
        svg:()=>liveSvg,draw:()=>drawSvg,selected:()=>selectedEls,roots:getTopLevelEls,
        select:els=>els.length===1?selectElement(els[0]):multiSelect(els),bounds:getElBoundsInSvg,
        bake:bakeTransformRelative,pathData:elemToPath,point:getPointInSvg,refresh:refreshSelectionHighlights,
        save:saveState,undo,redo,restore:state=>{history.reset();restoreState(state);history.commit(documentSnapshot());},
        snapshot:()=>lastDocumentSnapshot,width:()=>canvasW,height:()=>canvasH,zoom:()=>scale,
        origin:()=>({x:canvasOriginX,y:canvasOriginY}),unitScale:()=>documentUnitsPerInch/96,
        flushText:()=>{gradientEditor?.commit();overlay.querySelectorAll('.r-ve-inline-editor').forEach(el=>el._commit?.());overlay.querySelector('.r-ve-text-panel')?._flushLiveChanges?.();saveState();},
        notify:message=>rlog('[EDITOR] '+message),jobs:geometryJobs,
        activateTool:activateCanvasTool,space:()=>spacebarDown,
        penStyle:()=>({fill:fillIsNone?'none':fillInput.value,stroke:strokeIsNone?'none':strokeInput.value,width:strokeWidthInput.value,opacity:getOpacityValue()}),
        lang:ctx.currentLang,filename:f.name,get key(){return editorRecoveryKey;},signal:editorEvents.signal});
    paintSwatches = require('./vector-swatches').mount({overlay,svg:()=>liveSvg,selected:()=>selectedEls,
        none:attr=>attr==='fill'?fillIsNone:strokeIsNone,
        clear:attr=>{applyPaint(attr,'none');saveState(ctx.currentLang==='zh'?'无颜色':'No paint');},lang:ctx.currentLang,signal:editorEvents.signal});
    if (window.__editorStandalone) window.__standaloneEditorClose = closeEditor;
    // Toolbar edits use their existing live preview, then commit once per input gesture.
    listen(overlay.querySelector('.r-ve-props-bar'),'change',()=>saveState(ctx.currentLang==='zh'?'属性':'Properties'));
    listen(overlay.querySelector('.r-ve-props-bar'),'click',e=>{if(e.target.closest('button:not(.r-ve-gradient-btn):not(.r-ve-paint-trigger)'))saveState(ctx.currentLang==='zh'?'属性':'Properties');});

    // Coalesce live results while a save/discard decision is pending.
    let pendingLiveSvg = null, applyingLiveSvg = false;
    // ---- Register live editor session (for re-rendering on parameter change) ----
    if (sessionKey) {
        instance._liveEditorSessions.set(sessionKey, {
            overlay,
            updateFn: async (newSvgText, sourcePath) => {
                pendingLiveSvg = {text:newSvgText,sourcePath};
                if (applyingLiveSvg) return;
                applyingLiveSvg = true;
                try {
                    gradientEditor?.commit();
                    if (!(await editorTools.beforeReplace()) || editorEvents.signal.aborted) {pendingLiveSvg=null;return;}
                    svgSourceText = pendingLiveSvg.text;
                    if(pendingLiveSvg.sourcePath)editorRecoveryKey=recoveryIdentity(pendingLiveSvg.sourcePath);
                    pendingLiveSvg = null;
                    deselectAll();
                    pointerFrame.cancel();
                    history.reset();
                    renderSvgFromText(svgSourceText);
                    saveState();
                    editorTools.replaced(documentSnapshot(),0,true);
                    rlog(ctx.currentLang==='zh' ? '🔄 图形已实时更新' : '🔄 Figure updated (live)');
                } catch(error) {if(!editorEvents.signal.aborted)rlog('[ERROR] '+error.message);}
                finally {applyingLiveSvg=false;}
            },
            filename: f.name
        });
    }

    // ---- Live mode: make window draggable by title bar (only in main window, not standalone) ----
    if (liveMode && !window.__editorStandalone) {
        const titleBar = overlay.querySelector('.r-ve-toolbar');
        const veWindow = overlay.querySelector('.r-ve-window');
        let isDraggingWin = false, winDragX = 0, winDragY = 0;
        titleBar.style.cursor = 'move';
        titleBar.addEventListener('mousedown', (e) => {
            // Only drag if clicking on the toolbar itself or title, not buttons
            if (e.target.closest('button, input, select')) return;
            isDraggingWin = true;
            winDragX = e.clientX - veWindow.offsetLeft;
            winDragY = e.clientY - veWindow.offsetTop;
            e.preventDefault();
        });
        listen(document, 'mousemove', (e) => {
            if (!isDraggingWin) return;
            veWindow.style.left = (e.clientX - winDragX) + 'px';
            veWindow.style.top = (e.clientY - winDragY) + 'px';
        });
        listen(document, 'mouseup', () => { isDraggingWin = false; });
        // Click to bring to front
        veWindow.addEventListener('mousedown', () => {
            overlay.style.zIndex = 60000 + (Date.now() % 10000);
        });
    }
}

module.exports = { openVectorEditor };
