// ==========================================
// 社区交流面板 (Lazy-loaded from renderer.js)
// ==========================================
function openCommunityTab(opts, ctx = {}) {
    const {
        GH_COMMUNITY_FEED_CACHE_TTL, GITHUB_COMMUNITY, _ghClearAuth, _ghCommunityFeedCache, _ghFetch, _ghGetNetworkMode, _ghGetToken, _ghGetUser, _ghGraphQL, _ghHeaders, _ghHttpError, _ghLoadCommunityMeta, _ghLoadPinnedDiscussionNumbers, _ghNetworkPolicyByMode, _ghRestoreSharedSession, _localizeDiscussionCategoryName, _showToast, createAccountMenu, createTabFrame, escapeHtml, ghDeviceLogin, ghEnsureAuth, ipcRenderer, isLightColor, renderMarkdown, switchTab, t, tabs
    } = ctx;
    const tabId = 'sys-community';
    if (tabs[tabId]) { switchTab(tabId); return; }
    createTabFrame(tabId, t('nav-community'), (contentEl) => {
        tabs[tabId] = { id: tabId, type: 'community' };
        let currentSource = _ghGetToken() ? 'discussion' : 'issue';
        let currentCategoryId = 'all';
        let currentIssueState = 'all';
        let categoryList = [];
        let categoryRequest = null;
        let feedRequestId = 0;
        const zh = ctx.currentLang === 'zh';
        const isZh = () => ctx.currentLang === 'zh';

        contentEl.innerHTML = `
            <div class="tool-header" style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;">
                <div class="tool-title"><i class="fas fa-comments"></i> ${t('community-title')}</div>
                <div class="community-toolbar">
                    <div class="community-filters"></div>
                    <button class="community-new-btn"><i class="fas fa-plus"></i> ${zh?'发起讨论':'New'}</button>
                    <span class="community-user-status"></span>
                    <button class="community-refresh-btn" title="Refresh"><i class="fas fa-sync-alt"></i></button>
                </div>
            </div>
            <div class="community-panel">
                <div class="community-new-form" id="community-new-form-${tabId}" style="display:none">
                    <div class="community-form-header">${zh?'发起讨论':'Create Post'}</div>
                    <label class="community-form-category-label" style="font-size:12px;color:#666;display:block;margin-bottom:6px;">${zh?'分类':'Category'}</label>
                    <select class="community-form-category" style="width:100%;margin-bottom:8px;padding:8px;border:1px solid #ddd;border-radius:8px;"></select>
                    <div class="community-form-note" style="display:none;margin:0 0 8px 0;padding:8px 10px;border-radius:8px;background:#fff8e1;color:#8d6e63;font-size:12px;"></div>
                    <div class="community-poll-fields" style="display:none;margin:0 0 8px 0;padding:10px;border:1px solid #e0e0e0;border-radius:8px;background:#fafafa;">
                        <div class="community-poll-title" style="font-size:12px;color:#555;margin-bottom:6px;font-weight:600;">${zh?'投票设置':'Poll Settings'}</div>
                        <input type="text" class="community-poll-question" placeholder="${zh?'投票问题（必填）':'Poll question (required)'}" style="width:100%;margin-bottom:8px;padding:8px;border:1px solid #ddd;border-radius:8px;">
                        <textarea class="community-poll-options" rows="4" placeholder="${zh?'每行一个选项（至少2个）\n例如：\n是\n否':'One option per line (at least 2)\nExample:\nYes\nNo'}" style="width:100%;padding:8px;border:1px solid #ddd;border-radius:8px;resize:vertical;"></textarea>
                    </div>
                    <input type="text" class="community-form-title" placeholder="${zh?'讨论标题...':'Discussion title...'}" maxlength="200">
                    <div class="community-md-toolbar" style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:6px;">
                        <button type="button" class="community-md-btn" data-cmd="bold" title="${zh?'加粗':'Bold'}"><i class="fas fa-bold"></i></button>
                        <button type="button" class="community-md-btn" data-cmd="italic" title="${zh?'斜体':'Italic'}"><i class="fas fa-italic"></i></button>
                        <button type="button" class="community-md-btn" data-cmd="heading-cycle" data-heading-level="1" title="${zh?'标题级别 H1':'Heading Level H1'}"><span class="community-md-heading-label" style="font-weight:700;font-size:12px;">H1</span></button>
                        <button type="button" class="community-md-btn" data-cmd="code" title="${zh?'代码':'Code'}"><i class="fas fa-code"></i></button>
                        <button type="button" class="community-md-btn" data-cmd="link" title="${zh?'链接':'Link'}"><i class="fas fa-link"></i></button>
                        <button type="button" class="community-md-btn" data-cmd="image" title="${zh?'图片':'Image'}"><i class="fas fa-image"></i></button>
                        <button type="button" class="community-md-btn" data-cmd="olist" title="${zh?'有序列表':'Ordered List'}"><i class="fas fa-list-ol"></i></button>
                        <button type="button" class="community-md-btn" data-cmd="ulist" title="${zh?'无序列表':'Unordered List'}"><i class="fas fa-list-ul"></i></button>
                        <button type="button" class="community-md-btn" data-cmd="quote" title="${zh?'引用':'Quote'}"><i class="fas fa-quote-right"></i></button>
                        <span aria-hidden="true" style="width:1px;height:24px;background:#d0d7de;margin:0 4px;align-self:center;"></span>
                        <button type="button" class="community-md-btn" data-cmd="image-upload-local" title="${zh?'本地上传图片':'Upload Local Image'}"><i class="far fa-image"></i></button>
                        <button type="button" class="community-md-btn" data-cmd="file-upload-local" title="${zh?'本地上传文件':'Upload Local File'}"><i class="fas fa-paperclip"></i></button>
                    </div>
                    <textarea class="community-form-body" rows="5" placeholder="${zh?'描述详情…支持 Markdown 格式':'Details… Supports Markdown'}"></textarea>
                    <div class="community-form-actions">
                        <button class="community-open-native-btn" style="margin-right:auto;border:1px solid #a5d6a7;background:#e8f5e9;color:#388e3c;border-radius:8px;padding:8px 10px;cursor:pointer;">${zh?'使用 GitHub 原版编辑器':'Use GitHub Native Editor'}</button>
                        <button class="community-form-cancel">${zh?'取消':'Cancel'}</button>
                        <button class="community-form-submit"><i class="fas fa-paper-plane"></i> ${zh?'提交':'Submit'}</button>
                    </div>
                </div>
                <div class="community-list" id="community-list-${tabId}">
                    <div class="community-status"><i class="fas fa-spinner fa-spin"></i> ${t('community-loading')}</div>
                </div>
                <div class="community-detail" id="community-detail-${tabId}" style="display:none">
                    <button class="community-back-btn"><i class="fas fa-arrow-left"></i> ${zh?'返回列表':'Back'}</button>
                    <div class="community-detail-content"></div>
                </div>
            </div>`;

        const listEl = contentEl.querySelector(`#community-list-${tabId}`);
        const detailEl = contentEl.querySelector(`#community-detail-${tabId}`);
        const refreshBtn = contentEl.querySelector('.community-refresh-btn');
        const backBtn = contentEl.querySelector('.community-back-btn');
        const newBtn = contentEl.querySelector('.community-new-btn');
        const formEl = contentEl.querySelector(`#community-new-form-${tabId}`);
        const formCategoryLabel = contentEl.querySelector('.community-form-category-label');
        const formCategory = contentEl.querySelector('.community-form-category');
        const formNote = contentEl.querySelector('.community-form-note');
        const pollFields = contentEl.querySelector('.community-poll-fields');
        const pollQuestion = contentEl.querySelector('.community-poll-question');
        const pollOptions = contentEl.querySelector('.community-poll-options');
        const formTitle = contentEl.querySelector('.community-form-title');
        const formBody = contentEl.querySelector('.community-form-body');
        const formCancel = contentEl.querySelector('.community-form-cancel');
        const formSubmit = contentEl.querySelector('.community-form-submit');
        const openNativeBtn = contentEl.querySelector('.community-open-native-btn');
        const filtersWrap = contentEl.querySelector('.community-filters');
        const userStatusEl = contentEl.querySelector('.community-user-status');

        function _slugifyCategory(name) {
            return String(name || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
        }

        function getSelectedDiscussionCategory() {
            const selectedId = formCategory.value;
            return (categoryList || []).find(c => c.id === selectedId) || null;
        }

        function isNativeOnlyCategory(cat) {
            if (!cat || !cat.name) return false;
            return false;
        }

        function isPollCategory(cat) {
            if (!cat || !cat.name) return false;
            return String(cat.name).toLowerCase() === 'polls';
        }

        function parsePollOptions(raw) {
            return String(raw || '')
                .split(/\r?\n/)
                .map(x => x.trim())
                .filter(Boolean)
                .slice(0, 10);
        }

        function buildPollMarkdown(question, options) {
            const q = String(question || '').trim();
            const opts = Array.isArray(options) ? options : [];
            if (!q || opts.length < 2) return '';
            const lines = opts.map(o => `- [ ] ${o}`).join('\n');
            return `\n\n---\n\n### ${ctx.currentLang === 'zh' ? '投票' : 'Poll'}\n\n**${ctx.currentLang === 'zh' ? '问题' : 'Question'}**: ${q}\n\n${lines}`;
        }

        function openGitHubNativeComposer() {
            let url = `https://github.com/${GITHUB_COMMUNITY.owner}/${GITHUB_COMMUNITY.repo}/issues/new`;
            if (currentSource === 'discussion') {
                const cat = getSelectedDiscussionCategory();
                const rawName = cat ? (cat.name || '') : '';
                const slug = _slugifyCategory(rawName);
                url = `https://github.com/${GITHUB_COMMUNITY.owner}/${GITHUB_COMMUNITY.repo}/discussions/new`;
                if (slug) url += `?category=${encodeURIComponent(slug)}`;
            }
            try {
                const { shell } = require('electron');
                shell.openExternal(url);
            } catch (e) {
                window.open(url, '_blank');
            }
        }

        function updateComposerGuidance() {
            if (!formNote) return;
            if (currentSource !== 'discussion') {
                if (pollFields) pollFields.style.display = 'none';
                formNote.style.display = 'none';
                return;
            }
            const cat = getSelectedDiscussionCategory();
            if (isPollCategory(cat)) {
                if (pollFields) pollFields.style.display = '';
                formNote.style.display = '';
                formNote.textContent = ctx.currentLang === 'zh'
                    ? '当前为 Polls 分类。你可以在下方输入“问题 + 选项”，应用会以兼容投票格式发布到 GitHub Discussion。'
                    : 'Polls category selected. You can enter question + options below, and the app will publish a compatible poll format to GitHub Discussion.';
            } else {
                if (pollFields) pollFields.style.display = 'none';
                formNote.style.display = 'none';
            }
        }

        function wrapSelection(prefix, suffix, placeholder) {
            const ta = formBody;
            if (!ta) return;
            const start = ta.selectionStart || 0;
            const end = ta.selectionEnd || 0;
            const selected = ta.value.slice(start, end);
            const content = selected || placeholder;
            const injected = `${prefix}${content}${suffix}`;
            ta.setRangeText(injected, start, end, 'end');
            ta.focus();
        }

        function getCurrentLineRange(ta) {
            const cursor = ta.selectionStart || 0;
            const value = ta.value || '';
            let lineStart = value.lastIndexOf('\n', Math.max(0, cursor - 1));
            lineStart = lineStart === -1 ? 0 : lineStart + 1;
            let lineEnd = value.indexOf('\n', cursor);
            if (lineEnd === -1) lineEnd = value.length;
            return { lineStart, lineEnd };
        }

        function getSelectionOrCurrentLine(ta) {
            const start = ta.selectionStart || 0;
            const end = ta.selectionEnd || 0;
            if (end > start) {
                return { start, end, text: ta.value.slice(start, end) };
            }
            const { lineStart, lineEnd } = getCurrentLineRange(ta);
            return { start: lineStart, end: lineEnd, text: ta.value.slice(lineStart, lineEnd) };
        }

        function looksLikeUrl(text) {
            const s = String(text || '').trim();
            if (!s) return false;
            if (/^https?:\/\//i.test(s)) return true;
            // Accept common bare domains like www.baidu.com or baidu.com/path
            return /^(www\.)?([a-z0-9-]+\.)+[a-z]{2,}(\/[^\s]*)?$/i.test(s);
        }

        function wrapSelectionOrCurrentLine(prefix, suffix, placeholder) {
            const ta = formBody;
            if (!ta) return;
            const range = getSelectionOrCurrentLine(ta);
            const content = (range.text || '').length > 0 ? range.text : placeholder;
            ta.setRangeText(`${prefix}${content}${suffix}`, range.start, range.end, 'end');
            ta.focus();
        }

        function replaceSelectionOrCurrentLine(transformFn, placeholder) {
            const ta = formBody;
            if (!ta) return;
            const range = getSelectionOrCurrentLine(ta);
            const base = (range.text || '').length > 0 ? range.text : placeholder;
            const next = typeof transformFn === 'function' ? transformFn(base) : base;
            ta.setRangeText(next, range.start, range.end, 'end');
            ta.focus();
        }

        function insertLinePrefix(prefix, placeholder) {
            const ta = formBody;
            if (!ta) return;
            const start = ta.selectionStart || 0;
            const end = ta.selectionEnd || 0;
            const selected = ta.value.slice(start, end) || placeholder;
            const lines = selected.split('\n').map(line => `${prefix}${line}`).join('\n');
            ta.setRangeText(lines, start, end, 'end');
            ta.focus();
        }

        function insertAtCursor(text) {
            const ta = formBody;
            if (!ta) return;
            const start = ta.selectionStart || 0;
            const end = ta.selectionEnd || 0;
            ta.setRangeText(text, start, end, 'end');
            ta.focus();
        }

        function pickLocalFile(accept) {
            return new Promise((resolve) => {
                const picker = document.createElement('input');
                picker.type = 'file';
                if (accept) picker.accept = accept;
                picker.style.display = 'none';
                picker.onchange = () => {
                    const f = picker.files && picker.files[0] ? picker.files[0] : null;
                    try { picker.remove(); } catch (e) {}
                    resolve(f);
                };
                document.body.appendChild(picker);
                picker.click();
            });
        }

        async function insertLocalImageMarkdown() {
            const f = await pickLocalFile('image/*');
            if (!f) return;
            const reader = new FileReader();
            reader.onload = () => {
                const dataUrl = String(reader.result || '');
                insertAtCursor(`![${f.name}](${dataUrl})`);
            };
            reader.readAsDataURL(f);
        }

        async function insertLocalFileMarkdown() {
            const f = await pickLocalFile('');
            if (!f) return;
            const rawPath = (f.path || '').replace(/\\/g, '/');
            const href = rawPath ? `file:///${encodeURI(rawPath)}` : `./${encodeURIComponent(f.name)}`;
            insertAtCursor(`[${f.name}](${href})`);
            _showToast(ctx.currentLang === 'zh' ? '已插入文件链接。若需对外可访问附件，请使用 GitHub 原版编辑器上传。' : 'File link inserted. For publicly accessible attachments, upload via GitHub native editor.', 'info');
        }

        function getAndStepHeadingLevel(btn) {
            const cur = parseInt(btn.dataset.headingLevel || '1', 10);
            const level = [1, 2, 3].includes(cur) ? cur : 1;
            const next = level >= 3 ? 1 : level + 1;
            btn.dataset.headingLevel = String(next);
            const label = btn.querySelector('.community-md-heading-label');
            if (label) label.textContent = `H${next}`;
            btn.title = ctx.currentLang === 'zh' ? `标题级别 H${next}` : `Heading Level H${next}`;
            return level;
        }

        async function applyMdCommand(cmd, btn) {
            if (cmd === 'bold') wrapSelectionOrCurrentLine('**', '**', ctx.currentLang === 'zh' ? '加粗文本' : 'bold text');
            else if (cmd === 'italic') wrapSelectionOrCurrentLine('*', '*', ctx.currentLang === 'zh' ? '斜体文本' : 'italic text');
            else if (cmd === 'heading-cycle') {
                const level = getAndStepHeadingLevel(btn || { dataset: {} });
                replaceSelectionOrCurrentLine((text) => {
                    const stripped = String(text || '').replace(/^\s{0,3}#{1,6}\s+/, '');
                    return `${'#'.repeat(level)} ${stripped || (ctx.currentLang === 'zh' ? '标题' : 'Heading')}`;
                }, ctx.currentLang === 'zh' ? '标题' : 'Heading');
            }
            else if (cmd === 'code') wrapSelectionOrCurrentLine('`', '`', ctx.currentLang === 'zh' ? '代码' : 'code');
            else if (cmd === 'link') {
                replaceSelectionOrCurrentLine((text) => {
                    const t = String(text || '').trim();
                    if (looksLikeUrl(t)) return `[${t}](${t})`;
                    return `[${t || (ctx.currentLang === 'zh' ? '链接文字' : 'link text')}](https://example.com)`;
                }, ctx.currentLang === 'zh' ? '链接文字' : 'link text');
            }
            else if (cmd === 'image') {
                replaceSelectionOrCurrentLine((text) => {
                    const t = String(text || '').trim();
                    if (looksLikeUrl(t)) return `![image](${t})`;
                    return `![${t || (ctx.currentLang === 'zh' ? '图片描述' : 'image alt')}](https://example.com/image.png)`;
                }, ctx.currentLang === 'zh' ? '图片描述' : 'image alt');
            }
            else if (cmd === 'image-upload-local') await insertLocalImageMarkdown();
            else if (cmd === 'file-upload-local') await insertLocalFileMarkdown();
            else if (cmd === 'olist') replaceSelectionOrCurrentLine((text) => `1. ${String(text || '').replace(/^\s*\d+\.\s+/, '')}`, ctx.currentLang === 'zh' ? '列表项' : 'list item');
            else if (cmd === 'ulist') replaceSelectionOrCurrentLine((text) => `- ${String(text || '').replace(/^\s*[-*]\s+/, '')}`, ctx.currentLang === 'zh' ? '列表项' : 'list item');
            else if (cmd === 'quote') replaceSelectionOrCurrentLine((text) => `> ${String(text || '').replace(/^\s*>\s?/, '')}`, ctx.currentLang === 'zh' ? '引用内容' : 'quote');
        }

        function renderCategorySelect() {
            formCategory.innerHTML = '';
            if (!categoryList || categoryList.length === 0) {
                const opt = document.createElement('option');
                opt.value = '';
                opt.textContent = ctx.currentLang === 'zh' ? '暂无可用分类（请先登录）' : 'No categories available (sign in required)';
                formCategory.appendChild(opt);
                formCategory.disabled = true;
                updateComposerGuidance();
                return;
            }
            formCategory.disabled = false;
            categoryList.forEach(cat => {
                const opt = document.createElement('option');
                opt.value = cat.id;
                opt.dataset.rawName = cat.name || '';
                opt.textContent = _localizeDiscussionCategoryName(cat.name);
                formCategory.appendChild(opt);
            });
            updateComposerGuidance();
        }

        function syncFormMode() {
            if (currentSource === 'issue') {
                formCategoryLabel.style.display = 'none';
                formCategory.style.display = 'none';
                if (pollFields) pollFields.style.display = 'none';
                if (openNativeBtn) openNativeBtn.textContent = ctx.currentLang === 'zh' ? '在 GitHub 新建问题' : 'Create Issue on GitHub';
                formTitle.placeholder = ctx.currentLang === 'zh' ? 'Issue 标题...' : 'Issue title...';
            } else {
                formCategoryLabel.style.display = '';
                formCategory.style.display = '';
                if (openNativeBtn) openNativeBtn.textContent = ctx.currentLang === 'zh' ? '使用 GitHub 原版编辑器' : 'Use GitHub Native Editor';
                formTitle.placeholder = ctx.currentLang === 'zh' ? '讨论标题...' : 'Discussion title...';
            }
            updateComposerGuidance();
        }

        function discussionRankScore(d) {
            const pinned = !!(d.pinned || d.isPinned);
            const name = getDiscussionCategoryName(d);
            const isAnnouncement = name.toLowerCase() === 'announcements';
            return (pinned ? 2000 : 0) + (isAnnouncement ? 500 : 0);
        }

        function getDiscussionCategoryName(d) {
            return String(
                (d && d.discussion_category && d.discussion_category.name) ||
                (d && d.category && d.category.name) ||
                ''
            );
        }

        function getDiscussionCategoryIcon(name) {
            const n = String(name || '').toLowerCase();
            if (n === 'announcements') return '<i class="fas fa-bullhorn community-category-icon community-category-announcements" aria-hidden="true"></i>';
            if (n === 'general') return '<i class="far fa-comments community-category-icon community-category-general" aria-hidden="true"></i>';
            if (n === 'ideas') return '<i class="far fa-lightbulb community-category-icon community-category-ideas" aria-hidden="true"></i>';
            if (n === 'polls') return '<i class="fas fa-box-open community-category-icon community-category-polls" aria-hidden="true"></i>';
            if (n === 'q&a' || n === 'q and a' || n === 'questions') return '<i class="far fa-circle-question community-category-icon community-category-qa" aria-hidden="true"></i>';
            if (n === 'show and tell') return '<i class="fas fa-hands-clapping community-category-icon community-category-show" aria-hidden="true"></i>';
            return '<i class="far fa-comment-dots community-category-icon community-category-default" aria-hidden="true"></i>';
        }

        function getDiscussionCategoryKey(name) {
            const n = String(name || '').toLowerCase();
            if (n === 'announcements') return 'announcements';
            if (n === 'general') return 'general';
            if (n === 'ideas') return 'ideas';
            if (n === 'polls') return 'polls';
            if (n === 'q&a' || n === 'q and a' || n === 'questions') return 'qa';
            if (n === 'show and tell') return 'show';
            return 'default';
        }

        function getDiscussionCategoryColorByKey(key) {
            if (key === 'announcements') return '#d97706';
            if (key === 'general') return '#2563eb';
            if (key === 'ideas') return '#ca8a04';
            if (key === 'polls') return '#6d4c41';
            if (key === 'qa') return '#0f766e';
            if (key === 'show') return '#7c3aed';
            return '#607d8b';
        }

        function getPlainExcerpt(text, maxLen) {
            const t = String(text || '')
                .replace(/```[\s\S]*?```/g, ' ')
                .replace(/`[^`]*`/g, ' ')
                .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
                .replace(/\[[^\]]*\]\([^)]*\)/g, ' ')
                .replace(/[>#*_~\-]/g, ' ')
                .replace(/\s+/g, ' ')
                .trim();
            if (!t) return '';
            const lim = maxLen || 180;
            return t.length > lim ? (t.slice(0, lim) + '...') : t;
        }

        async function ensureDiscussionCategories() {
            const token = _ghGetToken();
            if (!token) {
                categoryList = [];
                renderCategorySelect();
                return false;
            }
            if (!ctx._ghCommunityMeta) {
                if (!categoryRequest) categoryRequest = _ghLoadCommunityMeta().finally(() => { categoryRequest = null; });
                await categoryRequest;
            }
            if (token !== _ghGetToken()) return false;
            categoryList = ctx._ghCommunityMeta.categories || [];
            renderCategorySelect();
            return true;
        }

        function refreshDiscussionCategories() {
            ensureDiscussionCategories().then(loaded => {
                if (loaded && contentEl.isConnected) {
                    renderCategoryFilters();
                    syncFormMode();
                }
            }).catch(() => {}); // Optional metadata must not block public feed reads.
        }

        function renderCategoryFilters() {
            const issueLabel = ctx.currentLang === 'zh' ? '问题' : 'Issues';
            const issueOpenLabel = ctx.currentLang === 'zh' ? '进行中' : 'Open';
            const issueClosedLabel = ctx.currentLang === 'zh' ? '已完成' : 'Closed';
            const allLabel = ctx.currentLang === 'zh' ? '全部' : 'All';

            const issueButtons = [
                `<button class="community-filter-btn ${(currentSource === 'issue' && currentIssueState === 'all') ? 'active' : ''}" data-source="issue" data-issue-state="all">${issueLabel}</button>`,
                `<button class="community-filter-btn ${(currentSource === 'issue' && currentIssueState === 'open') ? 'active' : ''}" data-source="issue" data-issue-state="open">${issueOpenLabel}</button>`,
                `<button class="community-filter-btn ${(currentSource === 'issue' && currentIssueState === 'closed') ? 'active' : ''}" data-source="issue" data-issue-state="closed">${issueClosedLabel}</button>`
            ];

            const discussionButtons = [
                `<button class="community-filter-btn ${(currentSource === 'discussion' && currentCategoryId === 'all') ? 'active' : ''}" data-source="discussion" data-category-id="all">${allLabel}</button>`
            ];

            categoryList.forEach(cat => {
                const label = _localizeDiscussionCategoryName(cat.name);
                const rawName = encodeURIComponent(cat.name || '');
                discussionButtons.push(`<button class="community-filter-btn ${(currentSource === 'discussion' && currentCategoryId === cat.id) ? 'active' : ''}" data-source="discussion" data-category-id="${cat.id}" data-category-name="${rawName}">${escapeHtml(label)}</button>`);
            });

            filtersWrap.innerHTML = `
                <div class="community-filter-group community-filter-group-issues">${issueButtons.join('')}</div>
                <div class="community-filter-group community-filter-group-discussions">${discussionButtons.join('')}</div>
            `;
            filtersWrap.querySelectorAll('.community-filter-btn').forEach(btn => {
                btn.onclick = async () => {
                    currentSource = btn.dataset.source || 'issue';
                    currentCategoryId = btn.dataset.categoryId || 'all';
                    if (currentSource === 'issue') currentIssueState = btn.dataset.issueState || 'all';
                    renderCategoryFilters();
                    syncFormMode();
                    await loadFeed();
                };
            });
        }

        function handleScopeError(message) {
            const m = String(message || '');
            if (/required scopes|token has not been granted/i.test(m)) {
                _ghClearAuth();
                ctx._ghCommunityMeta = null;
                ctx._ghPinnedDiscussionCache = { ts: 0, numbers: [] };
                updateUserStatus();
            }
        }

        function updateUserStatus() {
            const zh = isZh();
            const user = _ghGetUser();
            const token = _ghGetToken();
            if (token && user) {
                userStatusEl.replaceChildren(createAccountMenu({ account: user, language: () => ctx.currentLang,
                    logout: () => _ghClearAuth(),
                    profile: () => ipcRenderer.invoke('market-open', { url: 'https://github.com/' + encodeURIComponent(user.login) }) }));
            } else {
                userStatusEl.innerHTML = `
                    <button class="community-login-btn github-login-button"><i class="fab fa-github"></i> ${zh?'登录':'Sign in'}</button>
                `;
                const loginBtn = userStatusEl.querySelector('.community-login-btn');
                if (loginBtn) loginBtn.onclick = async () => {
                    const t = await ghDeviceLogin();
                    updateUserStatus();
                    if (t) {
                        ctx._ghCommunityMeta = null;
                        ctx._ghPinnedDiscussionCache = { ts: 0, numbers: [] };
                        await ensureDiscussionCategories();
                        renderCategoryFilters();
                        syncFormMode();
                        if (currentSource === 'discussion') await loadFeed(true);
                    }
                };
            }
        }

        tabs[tabId].renderAccount = updateUserStatus;
        let lastAuthToken = _ghGetToken();
        tabs[tabId].onGithubAuthChanged = () => {
            updateUserStatus();
            const token = _ghGetToken();
            if (lastAuthToken === token) return;
            lastAuthToken = token;
            ctx._ghCommunityMeta = null; ctx._ghPinnedDiscussionCache = { ts: 0, numbers: [] };
            categoryList = []; currentSource = token ? 'discussion' : 'issue'; currentCategoryId = 'all';
            renderCategorySelect(); renderCategoryFilters(); syncFormMode();
            if (token) refreshDiscussionCategories();
            return loadFeed(true);
        };
        function getFeedCache(key, forceRefresh) {
            if (forceRefresh) return null;
            const item = _ghCommunityFeedCache.get(key);
            if (!item || (Date.now() - item.ts) > GH_COMMUNITY_FEED_CACHE_TTL) return null;
            return item.items;
        }

        function setFeedCache(key, items) {
            _ghCommunityFeedCache.set(key, { ts: Date.now(), items: Array.isArray(items) ? items : [] });
        }

        function clearFeedCache() {
            _ghCommunityFeedCache.clear();
        }

        function renderIssueRows(issues) {
            if (!issues.length) {
                listEl.innerHTML = `<div class="community-status">${t('community-empty')}</div>`;
                return;
            }
            listEl.innerHTML = '';
            issues.forEach(issue => {
                const row = document.createElement('div');
                row.className = 'community-row';
                const date = new Date(issue.updated_at || issue.created_at).toLocaleDateString();
                const comments = issue.comments || 0;
                const excerpt = getPlainExcerpt(issue.body || '', 180);
                const labels = (issue.labels || []).map(l => `<span class="community-label" style="background:${l.color ? '#'+l.color : '#ddd'};color:${isLightColor(l.color||'ffffff')?'#333':'#fff'}">${escapeHtml(l.name)}</span>`).join('');
                const stateIcon = issue.state === 'open'
                    ? '<i class="fas fa-dot-circle community-state-icon-open"></i>'
                    : '<i class="fas fa-check-circle community-state-icon-closed"></i>';
                row.innerHTML = `
                    <div class="community-row-state">${stateIcon}</div>
                    <div class="community-row-main">
                        <div class="community-row-title">${escapeHtml(issue.title)} ${labels}</div>
                        <div class="community-row-meta">
                            <img class="community-avatar" src="${issue.user?.avatar_url || ''}" alt="">
                            <span>${issue.user?.login || 'unknown'}</span> · <span>${date}</span>
                        </div>
                        ${excerpt ? `<div class="community-row-excerpt">${escapeHtml(excerpt)}</div>` : ''}
                    </div>
                    <div class="community-row-comments"><i class="far fa-comment-dots"></i> ${comments}</div>
                `;
                row.onclick = () => showIssueDetail(issue);
                listEl.appendChild(row);
            });
        }

        function renderDiscussionRows(discussions) {
            if (!discussions.length) {
                listEl.innerHTML = `<div class="community-status">${t('community-empty')}</div>`;
                return;
            }
            const isZh = ctx.currentLang === 'zh';
            listEl.innerHTML = '';
            discussions.forEach(discussion => {
                const row = document.createElement('div');
                row.className = 'community-row';
                const isPinned = !!(discussion.pinned || discussion.isPinned);
                const categoryRawName = getDiscussionCategoryName(discussion);
                const categoryKey = getDiscussionCategoryKey(categoryRawName);
                const categoryName = _localizeDiscussionCategoryName(categoryRawName);
                const date = new Date(discussion.updated_at || discussion.created_at).toLocaleDateString();
                const comments = discussion.comments || 0;
                const badgePinned = isPinned ? `<span class="community-label" style="background:#ffca28;color:#4e342e;">${isZh ? '置顶' : 'Pinned'}</span>` : '';
                const badgeAnswered = discussion.answer_chosen_at ? `<span class="community-label" style="background:#2e7d32;color:#fff;">${isZh ? '已采纳' : 'Answered'}</span>` : '';
                const categoryColor = getDiscussionCategoryColorByKey(categoryKey);
                const badgeCategory = categoryName ? `<span class="community-label community-label-category" data-raw-name="${escapeHtml(categoryRawName)}" style="background:${categoryColor};color:#fff;">${escapeHtml(categoryName)}</span>` : '';
                const stateIcon = getDiscussionCategoryIcon(categoryRawName);
                if (isPinned) row.classList.add('community-row-pinned', `community-row-cat-${categoryKey}`);
                const excerpt = getPlainExcerpt(discussion.body || '', 180);
                row.innerHTML = `
                    <div class="community-row-state">${stateIcon}</div>
                    <div class="community-row-main">
                        <div class="community-row-title">${escapeHtml(discussion.title)} ${badgePinned} ${badgeCategory} ${badgeAnswered}</div>
                        <div class="community-row-meta">
                            <img class="community-avatar" src="${discussion.user?.avatar_url || ''}" alt="">
                            <span>${discussion.user?.login || 'unknown'}</span>
                            <span>·</span>
                            <span>${date}</span>
                        </div>
                        ${excerpt ? `<div class="community-row-excerpt">${escapeHtml(excerpt)}</div>` : ''}
                    </div>
                    <div class="community-row-comments"><i class="far fa-comment-dots"></i> ${comments}</div>
                `;
                row.onclick = () => showDiscussionDetail(discussion.number);
                listEl.appendChild(row);
            });
        }

        async function loadIssueList(forceRefresh) {
            const requestId = ++feedRequestId;
            listEl.style.display = '';
            detailEl.style.display = 'none';
            try {
                const mode = await _ghGetNetworkMode();
                if (requestId !== feedRequestId) return;
                const policy = _ghNetworkPolicyByMode(mode);
                const state = (currentIssueState === 'open' || currentIssueState === 'closed') ? currentIssueState : 'all';
                const perPage = Math.min(Number(policy.perPage || GITHUB_COMMUNITY.perPage), Number(GITHUB_COMMUNITY.perPage || 20));
                const cacheKey = `issue:${state}:${perPage}`;
                const cached = getFeedCache(cacheKey, !!forceRefresh);
                if (cached) {
                    renderIssueRows(cached);
                    return;
                }
                listEl.innerHTML = `<div class="community-status"><i class="fas fa-spinner fa-spin"></i> ${t('community-loading')}</div>`;
                const bust = forceRefresh ? `&_t=${Date.now()}` : '';
                const url = `https://api.github.com/repos/${GITHUB_COMMUNITY.owner}/${GITHUB_COMMUNITY.repo}/issues?state=${state}&sort=updated&direction=desc&per_page=${perPage}${bust}`;
                const resp = await _ghFetch(url, { headers: _ghHeaders(true), cache: forceRefresh ? 'no-store' : 'default' }, { retries: policy.retries, timeoutMs: policy.timeoutMs, backoffMs: policy.backoffMs });
                if (!resp.ok) throw _ghHttpError(resp);
                let issues = await resp.json();
                if (requestId !== feedRequestId) return;
                issues = (issues || []).filter(it => !it.pull_request);
                setFeedCache(cacheKey, issues);
                renderIssueRows(issues);
            } catch(e) {
                if (requestId !== feedRequestId) return;
                listEl.innerHTML = `<div class="community-status community-error" style="cursor:pointer"><i class="fas fa-exclamation-triangle"></i> ${t('community-error')}<br><small>${e.message}</small></div>`;
                const errEl = listEl.querySelector('.community-error');
                if (errEl) errEl.onclick = () => loadIssueList(true);
            }
        }

        async function loadDiscussionList(forceRefresh) {
            const requestId = ++feedRequestId;
            listEl.style.display = '';
            detailEl.style.display = 'none';
            try {
                const token = _ghGetToken();
                const mode = await _ghGetNetworkMode();
                if (requestId !== feedRequestId) return;
                const policy = _ghNetworkPolicyByMode(mode);
                if (!token) {
                    listEl.innerHTML = `<div class="community-status">${ctx.currentLang === 'zh' ? '请先登录后查看 Discussions。' : 'Please sign in to view Discussions.'}</div>`;
                    return;
                }
                refreshDiscussionCategories();

                const perPage = Math.min(Number(policy.perPage || GITHUB_COMMUNITY.perPage), Number(GITHUB_COMMUNITY.perPage || 20));
                const cacheKey = `discussion:${currentCategoryId}:${perPage}`;
                const cached = getFeedCache(cacheKey, !!forceRefresh);
                if (cached) {
                    renderDiscussionRows(cached);
                    return;
                }
                listEl.innerHTML = `<div class="community-status"><i class="fas fa-spinner fa-spin"></i> ${t('community-loading')}</div>`;
                let apiUrl = `https://api.github.com/repos/${GITHUB_COMMUNITY.owner}/${GITHUB_COMMUNITY.repo}/discussions?per_page=${perPage}`;
                if (currentCategoryId !== 'all') {
                    const cat = (categoryList || []).find(c => c.id === currentCategoryId);
                    const slug = _slugifyCategory(cat ? cat.name : '');
                    if (slug) apiUrl += `&category=${encodeURIComponent(slug)}`;
                }
                if (forceRefresh) apiUrl += `${apiUrl.includes('?') ? '&' : '?'}_t=${Date.now()}`;
                const resp = await _ghFetch(apiUrl, { headers: _ghHeaders(true), cache: forceRefresh ? 'no-store' : 'default' }, { retries: policy.retries, timeoutMs: policy.timeoutMs, backoffMs: policy.backoffMs });
                if (!resp.ok) throw _ghHttpError(resp);
                let discussions = await resp.json();
                if (requestId !== feedRequestId || token !== _ghGetToken()) return;
                const apiPinnedNumbers = new Set((discussions || []).filter(d => d.pinned || d.isPinned).map(d => Number(d.number)));
                const pinnedNumbers = new Set(ctx._ghPinnedDiscussionCache.numbers);
                discussions = (discussions || []).map(d => ({
                    ...d,
                    pinned: !!(d && (d.pinned || d.isPinned || pinnedNumbers.has(Number(d.number))))
                }));
                if (currentCategoryId !== 'all') {
                    const cat = (categoryList || []).find(c => c.id === currentCategoryId);
                    const targetName = String(cat && cat.name ? cat.name : '').toLowerCase();
                    const targetSlug = _slugifyCategory(cat && cat.name ? cat.name : '');
                    discussions = (discussions || []).filter(d => {
                        const n = getDiscussionCategoryName(d).toLowerCase();
                        const s = _slugifyCategory(n);
                        return (targetName && n === targetName) || (targetSlug && s === targetSlug);
                    });
                }
                if (!discussions.length) {
                    listEl.innerHTML = `<div class="community-status">${t('community-empty')}</div>`;
                    return;
                }

                discussions.sort((a, b) => {
                    const sa = discussionRankScore(a);
                    const sb = discussionRankScore(b);
                    if (sb !== sa) return sb - sa;
                    return new Date(b.updated_at || b.created_at).getTime() - new Date(a.updated_at || a.created_at).getTime();
                });

                setFeedCache(cacheKey, discussions);
                renderDiscussionRows(discussions);
                _ghLoadPinnedDiscussionNumbers(!!forceRefresh).then(numbers => {
                    if (requestId !== feedRequestId || token !== _ghGetToken()) return;
                    const pinned = new Set(numbers);
                    discussions = discussions.map(d => ({ ...d, pinned: pinned.has(Number(d.number)) || apiPinnedNumbers.has(Number(d.number)) }));
                    discussions.sort((a, b) => discussionRankScore(b) - discussionRankScore(a)
                        || new Date(b.updated_at || b.created_at) - new Date(a.updated_at || a.created_at));
                    setFeedCache(cacheKey, discussions);
                    if (contentEl.isConnected && listEl.style.display !== 'none') renderDiscussionRows(discussions);
                }).catch(() => {});
            } catch(e) {
                if (requestId !== feedRequestId) return;
                handleScopeError(e.message);
                listEl.innerHTML = `<div class="community-status community-error" style="cursor:pointer"><i class="fas fa-exclamation-triangle"></i> ${t('community-error')}<br><small>${e.message}</small></div>`;
                const errEl = listEl.querySelector('.community-error');
                if (errEl) errEl.onclick = () => loadDiscussionList(true);
            }
        }

        async function loadFeed(forceRefresh) {
            if (forceRefresh) clearFeedCache();
            if (currentSource === 'issue') return loadIssueList(forceRefresh);
            return loadDiscussionList(forceRefresh);
        }

        tabs[tabId].refreshFeed = loadFeed;

        async function showIssueDetail(issue) {
            const zh = isZh();
            listEl.style.display = 'none';
            detailEl.style.display = '';
            const content = detailEl.querySelector('.community-detail-content');
            content.innerHTML = `<div class="community-status"><i class="fas fa-spinner fa-spin"></i> ${t('community-loading')}</div>`;
            try {
                let commentsHtml = '';
                if ((issue.comments || 0) > 0) {
                    const resp = await _ghFetch(issue.comments_url + `?_t=${Date.now()}`, { headers: _ghHeaders(true), cache: 'no-store' }, { retries: 2, timeoutMs: 6500 });
                    if (resp.ok) {
                        const coms = await resp.json();
                        commentsHtml = coms.map(c => `
                            <div class="community-comment">
                                <div class="community-comment-header">
                                    <img class="community-avatar" src="${c.user?.avatar_url || ''}" alt="">
                                    <span class="community-author">${c.user?.login || ''}</span>
                                    <span class="community-date">${new Date(c.created_at).toLocaleString()}</span>
                                </div>
                                <div class="community-comment-body">${renderMarkdown(c.body||'')}</div>
                            </div>
                        `).join('');
                    }
                }
                const lbls = (issue.labels || []).map(l => `<span class="community-label" style="background:${l.color ? '#'+l.color : '#ddd'};color:${isLightColor(l.color||'ffffff')?'#333':'#fff'}">${escapeHtml(l.name)}</span>`).join('');
                content.innerHTML = `
                    <h2 class="community-detail-title">${escapeHtml(issue.title)} <span class="community-issue-state community-state-${issue.state}">${issue.state}</span></h2>
                    <div class="community-detail-meta">
                        <img class="community-avatar" src="${issue.user?.avatar_url || ''}" alt="">
                        <span class="community-author">${issue.user?.login || ''}</span>
                        <span class="community-date">${new Date(issue.created_at).toLocaleString()}</span>
                        ${lbls}
                    </div>
                    <div class="community-detail-body">${renderMarkdown(issue.body||'')}</div>
                    ${commentsHtml ? `<div class="community-comments-section"><h3><i class="fas fa-comments"></i> ${zh?'评论':'Comments'} (${issue.comments||0})</h3>${commentsHtml}</div>` : ''}
                    <div class="community-reply-box">
                        <div class="community-reply-header"><i class="fas fa-reply"></i> ${zh?'回复此 Issue':'Reply to this issue'}</div>
                        <textarea class="community-reply-input" rows="3" placeholder="${zh?'输入回复内容…':'Write a reply…'}"></textarea>
                        <div class="community-reply-actions">
                            <a href="${issue.html_url}" target="_blank" class="community-link-github"><i class="fab fa-github"></i> ${zh?'在 GitHub 查看':'View on GitHub'}</a>
                            <button class="community-reply-submit"><i class="fas fa-paper-plane"></i> ${zh?'发送回复':'Send Reply'}</button>
                        </div>
                    </div>
                `;
                const replyInput = content.querySelector('.community-reply-input');
                const replyBtn = content.querySelector('.community-reply-submit');
                replyBtn.onclick = async () => {
                    const body = replyInput.value.trim();
                    if (!body) return;
                    const token = await ghEnsureAuth();
                    if (!token) { _showToast(zh?'需要登录 GitHub 才能回复':'GitHub login required to reply', 'warning'); return; }
                    updateUserStatus();
                    replyBtn.disabled = true;
                    replyBtn.innerHTML = `<i class="fas fa-spinner fa-spin"></i> ${zh?'发送中...':'Sending...'}`;
                    try {
                        const resp = await _ghFetch(`https://api.github.com/repos/${GITHUB_COMMUNITY.owner}/${GITHUB_COMMUNITY.repo}/issues/${issue.number}/comments`, {
                            method: 'POST',
                            headers: { ..._ghHeaders(), 'Content-Type': 'application/json' },
                            body: JSON.stringify({ body })
                        }, { retries: 0, timeoutMs: 9000, noRetry: true });
                        if (!resp.ok) {
                            const err = await resp.json().catch(() => ({}));
                            throw new Error(err.message || `HTTP ${resp.status}`);
                        }
                        replyInput.value = '';
                        await new Promise(r => setTimeout(r, 800));
                        showIssueDetail(issue);
                    } catch (e) {
                        handleScopeError(e.message);
                        _showToast((zh?'回复失败: ':'Reply failed: ') + e.message, 'error');
                    }
                    replyBtn.disabled = false;
                    replyBtn.innerHTML = `<i class="fas fa-paper-plane"></i> ${zh?'发送回复':'Send Reply'}`;
                };
            } catch (e) {
                content.innerHTML = `<div class="community-status community-error">${t('community-error')}: ${e.message}</div>`;
            }
        }

        async function showDiscussionDetail(number) {
            const zh = isZh();
            listEl.style.display = 'none';
            detailEl.style.display = '';
            const content = detailEl.querySelector('.community-detail-content');
            content.innerHTML = `<div class="community-status"><i class="fas fa-spinner fa-spin"></i> ${t('community-loading')}</div>`;
            try {
                const q = `
                    query($owner: String!, $repo: String!, $number: Int!) {
                        repository(owner: $owner, name: $repo) {
                            discussion(number: $number) {
                                id
                                number
                                title
                                body
                                url
                                isAnswered
                                createdAt
                                category {
                                    id
                                    name
                                    isAnswerable
                                }
                                author {
                                    login
                                    avatarUrl
                                }
                                comments(first: 100) {
                                    totalCount
                                    nodes {
                                        id
                                        body
                                        createdAt
                                        author {
                                            login
                                            avatarUrl
                                        }
                                        replies(first: 30) {
                                            nodes {
                                                id
                                                body
                                                createdAt
                                                author {
                                                    login
                                                    avatarUrl
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                `;
                const data = await _ghGraphQL(q, {
                    owner: GITHUB_COMMUNITY.owner,
                    repo: GITHUB_COMMUNITY.repo,
                    number: Number(number)
                }, true);
                const discussion = data.repository ? data.repository.discussion : null;
                if (!discussion) throw new Error(zh ? '讨论不存在或已删除' : 'Discussion not found');
                const isPollDiscussion = String((discussion.category && discussion.category.name) || '').toLowerCase() === 'polls';
                let pollData = null;
                let pollFetchError = '';
                if (isPollDiscussion) {
                    try {
                        const pollQ = `
                            query($owner: String!, $repo: String!, $number: Int!) {
                                repository(owner: $owner, name: $repo) {
                                    discussion(number: $number) {
                                        poll {
                                            question
                                            totalVoteCount
                                            options(first: 20) {
                                                nodes {
                                                    id
                                                    option
                                                    totalVoteCount
                                                    viewerHasVoted
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        `;
                        const pollResp = await _ghGraphQL(pollQ, {
                            owner: GITHUB_COMMUNITY.owner,
                            repo: GITHUB_COMMUNITY.repo,
                            number: Number(number)
                        }, true);
                        pollData = (((pollResp || {}).repository || {}).discussion || {}).poll || null;
                    } catch (e) {
                        // Fallback gracefully when poll fields are unavailable for the token/repo/schema.
                        pollFetchError = (e && e.message) ? String(e.message) : '';
                        pollData = null;
                    }
                }

                const categoryName = _localizeDiscussionCategoryName(discussion.category ? discussion.category.name : '');
                const categoryKey = getDiscussionCategoryKey(discussion.category ? discussion.category.name : '');
                const categoryColor = getDiscussionCategoryColorByKey(categoryKey);
                const metaBadges = [
                    categoryName ? `<span class="community-label" style="background:${categoryColor};color:#fff;">${escapeHtml(categoryName)}</span>` : '',
                    discussion.isAnswered ? `<span class="community-label" style="background:#2e7d32;color:#fff;">${zh ? '已采纳' : 'Answered'}</span>` : ''
                ].join(' ');

                const commentsNodes = (discussion.comments && discussion.comments.nodes) ? discussion.comments.nodes : [];
                const commentsHtml = commentsNodes.map(c => {
                    const replyNodes = (c.replies && c.replies.nodes) ? c.replies.nodes : [];
                    const repliesHtml = replyNodes.map(r => `
                        <div class="community-comment" style="margin-left:28px;border-left:2px solid #e0e0e0;padding-left:10px;">
                            <div class="community-comment">
                                <div class="community-comment-header">
                                    <img class="community-avatar" src="${r.author?.avatarUrl || ''}" alt="">
                                    <span class="community-author">${r.author?.login || ''}</span>
                                    <span class="community-date">${new Date(r.createdAt).toLocaleString()}</span>
                                </div>
                                <div class="community-comment-body">${renderMarkdown(r.body||'')}</div>
                            </div>
                        </div>
                    `).join('');
                    return `
                        <div class="community-comment">
                            <div class="community-comment-header">
                                <img class="community-avatar" src="${c.author?.avatarUrl || ''}" alt="">
                                <span class="community-author">${c.author?.login || ''}</span>
                                <span class="community-date">${new Date(c.createdAt).toLocaleString()}</span>
                            </div>
                            <div class="community-comment-body">${renderMarkdown(c.body||'')}</div>
                            ${repliesHtml}
                        </div>
                    `;
                }).join('');

                const pollOptions = (pollData && pollData.options && Array.isArray(pollData.options.nodes)) ? pollData.options.nodes : [];
                const pollHasVoted = pollOptions.some(o => !!o.viewerHasVoted);
                const pollVoteCount = Number(pollData && pollData.totalVoteCount) || 0;
                const pollQuestion = pollData && pollData.question ? pollData.question : '';
                const markdownPollLike = /(^|\n)\s*[-*]\s*\[( |x|X)\]\s+/.test(String(discussion.body || ''));
                const pollUnavailableTip = markdownPollLike
                    ? (zh
                        ? '该讨论不是 GitHub 原生 Poll（而是 Markdown 模拟投票），GitHub API 无法读取选项，因此暂不能在应用内直接投票。'
                        : 'This discussion is not a native GitHub poll (it is markdown-based), so GitHub API cannot provide poll options for in-app voting.')
                    : (zh
                        ? '当前无法读取该 Poll 的选项数据，可能与仓库权限或 API 字段兼容性有关。'
                        : 'Poll options are currently unavailable due to repository permissions or API field compatibility.');
                const pollBlockHtml = isPollDiscussion ? `
                    <div class="community-poll-block" style="margin:10px 0 14px;padding:12px;border:1px solid #a5d6a7;border-radius:10px;background:#e8f5e9;">
                        <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px;">
                            <i class="fas fa-square-poll-vertical" style="color:#388e3c;"></i>
                            <strong style="color:#2e7d32;">${zh ? '投票' : 'Poll'}</strong>
                            <span style="margin-left:auto;color:#607d8b;font-size:12px;">${zh ? '总票数' : 'Total votes'}: ${pollVoteCount}</span>
                        </div>
                        ${pollQuestion ? `<div style="margin-bottom:8px;font-size:13px;color:#334;">${escapeHtml(pollQuestion)}</div>` : ''}
                        ${pollOptions.length > 0 ? `
                            <div class="community-poll-options" style="display:flex;flex-direction:column;gap:6px;">
                                ${pollOptions.map((opt, idx) => {
                                    const voted = !!opt.viewerHasVoted;
                                    return `
                                        <label style="display:flex;align-items:center;gap:8px;padding:6px 8px;border:1px solid ${voted ? '#8bc34a' : '#e0e0e0'};border-radius:8px;background:${voted ? '#f1f8e9' : '#fff'};cursor:pointer;">
                                            <input type="checkbox" class="community-poll-option" data-option-id="${opt.id}" ${voted ? 'checked' : ''}>
                                            <span style="flex:1;">${escapeHtml(opt.option || `${zh ? '选项' : 'Option'} ${idx + 1}`)}</span>
                                            <span style="color:#78909c;font-size:12px;">${Number(opt.totalVoteCount) || 0}</span>
                                        </label>
                                    `;
                                }).join('')}
                            </div>
                            <div style="display:flex;align-items:center;gap:10px;margin-top:10px;">
                                <button class="community-poll-vote-submit" style="border:1px solid #a5d6a7;background:#e8f5e9;color:#388e3c;border-radius:8px;padding:8px 10px;cursor:pointer;"><i class="fas fa-check-square"></i> ${zh ? '提交投票' : 'Submit Vote'}</button>
                                <span class="community-poll-vote-tip" style="font-size:12px;color:#607d8b;">${pollHasVoted ? (zh ? '你已投过至少一个选项，可继续补充其他选项。' : 'You have already voted for at least one option.') : (zh ? '可勾选一个或多个选项后提交。' : 'Select one or more options and submit.')}</span>
                            </div>
                        ` : `<div style="font-size:12px;color:#78909c;line-height:1.6;">${escapeHtml(pollUnavailableTip)}${pollFetchError ? `<br><span style="color:#90a4ae;">${escapeHtml(zh ? '技术详情: ' : 'Details: ')}${escapeHtml(pollFetchError)}</span>` : ''}</div>`}
                    </div>
                ` : '';

                content.innerHTML = `
                    <h2 class="community-detail-title">${escapeHtml(discussion.title)}</h2>
                    <div class="community-detail-meta">
                        <img class="community-avatar" src="${discussion.author?.avatarUrl || ''}" alt="">
                        <span class="community-author">${discussion.author?.login || ''}</span>
                        <span class="community-date">${new Date(discussion.createdAt).toLocaleString()}</span>
                        ${metaBadges}
                    </div>
                    <div class="community-detail-body">${renderMarkdown(discussion.body||'')}</div>
                    ${pollBlockHtml}
                    ${commentsHtml ? `<div class="community-comments-section"><h3><i class="fas fa-comments"></i> ${zh?'评论':'Comments'} (${discussion.comments?.totalCount || 0})</h3>${commentsHtml}</div>` : ''}
                    <div class="community-reply-box">
                        <div class="community-reply-header"><i class="fas fa-reply"></i> ${zh?'回复此讨论':'Reply to this discussion'}</div>
                        <textarea class="community-reply-input" rows="3" placeholder="${zh?'输入回复内容…':'Write a reply…'}"></textarea>
                        <div class="community-reply-actions">
                            <a href="${discussion.url}" target="_blank" class="community-link-github"><i class="fab fa-github"></i> ${zh?'在 GitHub 查看':'View on GitHub'}</a>
                            <button class="community-reply-submit"><i class="fas fa-paper-plane"></i> ${zh?'发送回复':'Send Reply'}</button>
                        </div>
                    </div>
                `;

                const pollVoteSubmitBtn = content.querySelector('.community-poll-vote-submit');
                if (pollVoteSubmitBtn) {
                    pollVoteSubmitBtn.onclick = async () => {
                        const checked = Array.from(content.querySelectorAll('.community-poll-option:checked'))
                            .map(el => el.dataset.optionId)
                            .filter(Boolean);
                        if (checked.length === 0) {
                            _showToast(zh ? '请先选择至少一个选项' : 'Please select at least one option', 'warning');
                            return;
                        }

                        pollVoteSubmitBtn.disabled = true;
                        pollVoteSubmitBtn.innerHTML = `<i class="fas fa-spinner fa-spin"></i> ${zh ? '提交中...' : 'Submitting...'}`;
                        try {
                            const token = await ghEnsureAuth();
                            if (!token) throw new Error(zh ? '需要登录 GitHub 才能投票' : 'GitHub login required to vote');
                            updateUserStatus();

                            const voteMutation = `
                                mutation($pollOptionId: ID!) {
                                    addDiscussionPollVote(input: {
                                        pollOptionId: $pollOptionId
                                    }) {
                                        clientMutationId
                                    }
                                }
                            `;

                            for (const optionId of checked) {
                                await _ghGraphQL(voteMutation, { pollOptionId: optionId }, true);
                            }

                            _showToast(zh ? '投票成功' : 'Vote submitted', 'success');
                            await new Promise(r => setTimeout(r, 500));
                            await showDiscussionDetail(discussion.number);
                        } catch (e) {
                            handleScopeError(e.message);
                            _showToast((zh ? '投票失败: ' : 'Vote failed: ') + e.message, 'error');
                            pollVoteSubmitBtn.disabled = false;
                            pollVoteSubmitBtn.innerHTML = `<i class="fas fa-check-square"></i> ${zh ? '提交投票' : 'Submit Vote'}`;
                        }
                    };
                }

                const replyInput = content.querySelector('.community-reply-input');
                const replyBtn = content.querySelector('.community-reply-submit');
                replyBtn.onclick = async () => {
                    const body = replyInput.value.trim();
                    if (!body) return;
                    const token = await ghEnsureAuth();
                    if (!token) { _showToast(zh?'需要登录 GitHub 才能回复':'GitHub login required to reply', 'warning'); return; }
                    updateUserStatus();
                    replyBtn.disabled = true;
                    replyBtn.innerHTML = `<i class="fas fa-spinner fa-spin"></i> ${zh?'发送中...':'Sending...'}`;
                    try {
                        const mut = `
                            mutation($discussionId: ID!, $body: String!) {
                                addDiscussionComment(input: {
                                    discussionId: $discussionId,
                                    body: $body
                                }) {
                                    comment {
                                        id
                                    }
                                }
                            }
                        `;
                        await _ghGraphQL(mut, { discussionId: discussion.id, body }, true);
                        replyInput.value = '';
                        await new Promise(r => setTimeout(r, 800));
                        showDiscussionDetail(discussion.number);
                    } catch(e) {
                        handleScopeError(e.message);
                        _showToast((zh?'回复失败: ':'Reply failed: ') + e.message, 'error');
                    }
                    replyBtn.disabled = false;
                    replyBtn.innerHTML = `<i class="fas fa-paper-plane"></i> ${zh?'发送回复':'Send Reply'}`;
                };
            } catch(e) {
                handleScopeError(e.message);
                content.innerHTML = `<div class="community-status community-error">${t('community-error')}: ${e.message}</div>`;
            }
        }

        newBtn.onclick = () => { formEl.style.display = formEl.style.display === 'none' ? '' : 'none'; syncFormMode(); };
        if (openNativeBtn) openNativeBtn.onclick = () => openGitHubNativeComposer();
        if (formCategory) formCategory.onchange = () => updateComposerGuidance();
        contentEl.querySelectorAll('.community-md-btn').forEach(btn => {
            btn.style.cssText = 'border:1px solid #d0d7de;background:#f6f8fa;color:#24292f;border-radius:6px;padding:6px 9px;cursor:pointer;';
            btn.onclick = async () => { await applyMdCommand(btn.dataset.cmd || '', btn); };
        });
        formCancel.onclick = () => { formEl.style.display = 'none'; };
        formSubmit.onclick = async () => {
            const zh = isZh();
            const title = formTitle.value.trim();
            const body = formBody.value.trim();
            const categoryId = formCategory.value;
            const selectedCat = getSelectedDiscussionCategory();
            const pollMode = currentSource === 'discussion' && isPollCategory(selectedCat);
            const pollQ = pollQuestion ? pollQuestion.value.trim() : '';
            const pollOpts = parsePollOptions(pollOptions ? pollOptions.value : '');
            if (!title) { _showToast(zh ? '请输入标题' : 'Title is required', 'warning'); formTitle.focus(); return; }
            if (pollMode && !pollQ) {
                _showToast(zh ? '请填写投票问题' : 'Poll question is required', 'warning');
                if (pollQuestion) pollQuestion.focus();
                return;
            }
            if (pollMode && pollOpts.length < 2) {
                _showToast(zh ? '投票至少需要 2 个选项' : 'At least 2 poll options are required', 'warning');
                if (pollOptions) pollOptions.focus();
                return;
            }

            formSubmit.disabled = true;
            formSubmit.innerHTML = `<i class="fas fa-spinner fa-spin"></i> ${zh?'提交中...':'Submitting...'}`;
            try {
                const token = await ghEnsureAuth();
                if (!token) throw new Error(zh ? '需要登录 GitHub 才能提交' : 'GitHub login required');
                updateUserStatus();

                if (currentSource === 'issue') {
                    const resp = await _ghFetch(`https://api.github.com/repos/${GITHUB_COMMUNITY.owner}/${GITHUB_COMMUNITY.repo}/issues`, {
                        method: 'POST',
                        headers: { ..._ghHeaders(), 'Content-Type': 'application/json' },
                        body: JSON.stringify({ title, body })
                    }, { retries: 0, timeoutMs: 9000, noRetry: true });
                    if (!resp.ok) {
                        const err = await resp.json().catch(() => ({}));
                        throw new Error(err.message || `HTTP ${resp.status}`);
                    }
                } else {
                    if (!categoryId) throw new Error(zh ? '请选择分类' : 'Please choose a category');
                    const finalBody = pollMode ? `${body}${buildPollMarkdown(pollQ, pollOpts)}` : body;
                    if (!ctx._ghCommunityMeta || !ctx._ghCommunityMeta.repositoryId) await _ghLoadCommunityMeta();
                    const mut = `
                        mutation($repositoryId: ID!, $categoryId: ID!, $title: String!, $body: String!) {
                            createDiscussion(input: {
                                repositoryId: $repositoryId,
                                categoryId: $categoryId,
                                title: $title,
                                body: $body
                            }) {
                                discussion {
                                    id
                                }
                            }
                        }
                    `;
                    await _ghGraphQL(mut, {
                        repositoryId: ctx._ghCommunityMeta.repositoryId,
                        categoryId,
                        title,
                        body: finalBody
                    }, true);
                }

                formTitle.value = '';
                formBody.value = '';
                if (pollQuestion) pollQuestion.value = '';
                if (pollOptions) pollOptions.value = '';
                formEl.style.display = 'none';
                await new Promise(r => setTimeout(r, 1000));
                await loadFeed(true);
            } catch (e) {
                handleScopeError(e.message);
                _showToast((zh?'提交失败: ':'Submit failed: ') + e.message, 'error');
            }
            formSubmit.disabled = false;
            formSubmit.innerHTML = `<i class="fas fa-paper-plane"></i> ${zh?'提交':'Submit'}`;
        };

        refreshBtn.onclick = () => loadFeed(true);
        backBtn.onclick = () => { listEl.style.display = ''; detailEl.style.display = 'none'; };

        (async () => {
            try {
                await _ghRestoreSharedSession();
                if (_ghGetToken()) refreshDiscussionCategories();
                renderCategoryFilters();
                syncFormMode();
                updateUserStatus();
                await loadFeed();
            } catch (e) {
                listEl.innerHTML = `<div class="community-status community-error" style="cursor:pointer"><i class="fas fa-exclamation-triangle"></i> ${t('community-error')}<br><small>${e.message}</small></div>`;
            }
        })();
    }, opts);
}

module.exports = { openCommunityTab };
