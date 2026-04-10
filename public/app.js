const state = {
  rootPath: '',
  sessions: [],
  activeSessionId: null,
  messages: [],
  activeView: 'chat',
  sideView: 'browse',
  selectedFile: null,
  attachedFiles: [],
  markdownMode: 'preview',
  dirCache: new Map(),
  expandedDirs: new Set(['/']),
  busy: false,
  sseSource: null,
  requireApproval: false,
};

const elements = {
  app: document.querySelector('.app-shell'),
  rootPath: document.getElementById('root-path'),
  sessionList: document.getElementById('session-list'),
  activeSessionTitle: document.getElementById('active-session-title'),
  messageList: document.getElementById('message-list'),
  promptInput: document.getElementById('prompt-input'),
  sendChat: document.getElementById('send-chat'),
  stopChat: document.getElementById('stop-chat'),
  statusText: document.getElementById('status-text'),
  modelInput: document.getElementById('model-input'),
  effortSelect: document.getElementById('effort-select'),
  attachmentStrip: document.getElementById('attachment-strip'),
  tree: document.getElementById('tree'),
  breadcrumb: document.getElementById('breadcrumb'),
  previewTitle: document.getElementById('preview-title'),
  previewSurface: document.getElementById('preview-surface'),
  attachFile: document.getElementById('attach-file'),
  markdownToggle: document.getElementById('markdown-toggle'),
  drawer: document.getElementById('session-drawer'),
  drawerBackdrop: document.getElementById('drawer-backdrop'),
  toggleApproval: document.getElementById('toggle-approval'),
};

marked.setOptions({ breaks: true, gfm: true });
mermaid.initialize({ startOnLoad: false, theme: 'neutral' });

// ─── Utilities ────────────────────────────────────────────────────────────────

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function formatDate(value) {
  try {
    return new Intl.DateTimeFormat(undefined, {
      hour: '2-digit',
      minute: '2-digit',
      month: 'short',
      day: 'numeric',
    }).format(new Date(value));
  } catch {
    return '';
  }
}

async function fetchJson(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) {
    let message = `Request failed: ${response.status}`;
    try {
      const data = await response.json();
      if (data.error) message = data.error;
    } catch {}
    throw new Error(message);
  }
  return response.json();
}

function setStatus(text) {
  elements.statusText.textContent = text;
}

function setBusy(busy, statusText) {
  state.busy = busy;
  elements.sendChat.disabled = busy;
  elements.stopChat.disabled = !busy;
  if (statusText) setStatus(statusText);
}

// ─── View routing ─────────────────────────────────────────────────────────────

function setActiveView(view) {
  state.activeView = view;
  elements.app.dataset.activeView = view;
  document.querySelectorAll('[data-mobile-view]').forEach((button) => {
    button.classList.toggle('active', button.dataset.mobileView === view);
  });
  if (view === 'browse' || view === 'preview') setSideView(view);
}

function setSideView(view) {
  state.sideView = view;
  document.querySelectorAll('[data-view-target]').forEach((button) => {
    button.classList.toggle('active', button.dataset.viewTarget === view);
  });
  document.querySelectorAll('[data-view-panel]').forEach((panel) => {
    panel.classList.toggle('active', panel.dataset.viewPanel === view);
  });
}

function toggleDrawer(open) {
  elements.app.classList.toggle('drawer-open', open);
}

// ─── Attachments ──────────────────────────────────────────────────────────────

function ensureAttachment(path) {
  if (!path || state.attachedFiles.includes(path)) return;
  state.attachedFiles.push(path);
  renderAttachments();
}

function removeAttachment(path) {
  state.attachedFiles = state.attachedFiles.filter((entry) => entry !== path);
  renderAttachments();
}

function renderAttachments() {
  if (!state.attachedFiles.length) {
    elements.attachmentStrip.innerHTML = '';
    return;
  }
  elements.attachmentStrip.innerHTML = state.attachedFiles
    .map((path) => `
      <button class="attachment-chip" type="button" data-remove-attachment="${escapeHtml(path)}">
        ${escapeHtml(path)} ×
      </button>
    `)
    .join('');
}

// ─── Renderers ────────────────────────────────────────────────────────────────

function renderSessions() {
  elements.sessionList.innerHTML = state.sessions
    .map((session) => `
      <article class="session-item ${session.id === state.activeSessionId ? 'active' : ''}" data-session-id="${session.id}">
        <div class="session-main">
          <strong>${escapeHtml(session.title)}</strong>
          ${session.requireApproval ? '<span class="session-approval-badge">agent</span>' : ''}
          <span class="session-snippet">${escapeHtml(session.lastAssistantPreview || 'No assistant response yet.')}</span>
          <span class="session-time">${escapeHtml(formatDate(session.updatedAt))}</span>
        </div>
      </article>
    `)
    .join('');
}

function renderMarkdown(container, markdownText) {
  container.innerHTML = `<div class="preview-card"><article class="markdown-body">${marked.parse(markdownText)}</article></div>`;
  container.querySelectorAll('pre code').forEach((block) => hljs.highlightElement(block));
  renderMermaidBlocks(container);
}

async function renderMermaidBlocks(container) {
  const blocks = container.querySelectorAll('pre > code.language-mermaid');
  let index = 0;
  for (const block of blocks) {
    const wrapper = document.createElement('div');
    wrapper.className = 'mermaid-wrap';
    const source = block.textContent;
    try {
      const { svg } = await mermaid.render(`mermaid-${Date.now()}-${index++}`, source);
      wrapper.innerHTML = svg;
    } catch (error) {
      wrapper.textContent = error.message || String(error);
    }
    block.parentElement.replaceWith(wrapper);
  }
}

function renderCodePreview(file) {
  const extension = (file.ext || '').toLowerCase();
  const languageMap = {
    js: 'javascript', jsx: 'javascript', ts: 'typescript', tsx: 'typescript',
    py: 'python', rb: 'ruby', rs: 'rust', go: 'go', java: 'java', cs: 'csharp',
    css: 'css', html: 'xml', json: 'json', md: 'markdown', mdx: 'markdown',
    sh: 'bash', zsh: 'bash', yaml: 'yaml', yml: 'yaml', sql: 'sql', toml: 'ini',
  };
  const language = languageMap[extension] || extension || 'plaintext';
  let highlighted = '';
  try {
    highlighted = hljs.highlight(file.content, { language, ignoreIllegals: true }).value;
  } catch {
    highlighted = hljs.highlightAuto(file.content).value;
  }
  const rows = highlighted.split('\n')
    .map((line, i) => `<tr><td class="line-number">${i + 1}</td><td class="line-code">${line || ' '}</td></tr>`)
    .join('');
  elements.previewSurface.innerHTML = `
    <div class="preview-card">
      <pre><code><table class="code-table"><tbody>${rows}</tbody></table></code></pre>
    </div>
  `;
}

function renderPreview() {
  const file = state.selectedFile;
  if (!file) {
    elements.previewTitle.textContent = 'No file selected';
    elements.attachFile.disabled = true;
    elements.markdownToggle.hidden = true;
    elements.previewSurface.innerHTML = `
      <div class="empty-state">
        <strong>Select a file</strong>
        <p>Open any workspace file to preview it with syntax highlighting or Markdown rendering.</p>
      </div>
    `;
    return;
  }
  elements.previewTitle.textContent = file.path;
  elements.attachFile.disabled = false;
  const isMarkdown = ['md', 'markdown', 'mdx'].includes((file.ext || '').toLowerCase());
  elements.markdownToggle.hidden = !isMarkdown;
  if (file.previewMode === 'image') {
    elements.previewSurface.innerHTML = `
      <div class="preview-card">
        <img class="preview-image" src="/api/raw?path=${encodeURIComponent(file.path)}" alt="${escapeHtml(file.name)}" />
      </div>
    `;
    return;
  }
  if (file.previewMode === 'binary') {
    elements.previewSurface.innerHTML = `
      <div class="preview-card empty-state">
        <strong>Binary preview not supported</strong>
        <p>${escapeHtml(file.mimeType || 'Unknown type')} can be attached to chat, but not rendered inline.</p>
      </div>
    `;
    return;
  }
  if (isMarkdown && state.markdownMode === 'preview') {
    renderMarkdown(elements.previewSurface, file.content);
    return;
  }
  renderCodePreview(file);
}

function renderMessages() {
  if (!state.messages.length) {
    elements.messageList.innerHTML = `
      <div class="empty-state">
        <strong>Start a session</strong>
        <p>Ask Copilot about this folder, attach files from the browser, and keep separate sessions for different tasks.</p>
      </div>
    `;
    return;
  }
  elements.messageList.innerHTML = state.messages
    .map((message) => {
      const attachments = (message.attachments || []).length
        ? `<div class="message-attachments">${message.attachments.map((path) => `<span class="attachment-chip">${escapeHtml(path)}</span>`).join('')}</div>`
        : '';
      const usage = message.codeChanges && message.codeChanges.filesModified?.length
        ? ` · ${message.codeChanges.filesModified.length} file(s) touched`
        : '';
      return `
        <article class="message ${message.role}">
          <div class="message-meta">
            <strong>${message.role === 'user' ? 'You' : 'Copilot'}</strong>
            <span>${escapeHtml(formatDate(message.createdAt))}${escapeHtml(usage)}</span>
          </div>
          ${attachments}
          <div class="message-body" data-markdown-message="${message.role === 'assistant'}">${message.role === 'assistant' ? marked.parse(message.content || '') : `<p>${escapeHtml(message.content || '')}</p>`}</div>
        </article>
      `;
    })
    .join('');
  elements.messageList.querySelectorAll('.message-body[data-markdown-message="true"] pre code').forEach((block) => {
    hljs.highlightElement(block);
  });
  renderMermaidBlocks(elements.messageList);
  elements.messageList.scrollTop = elements.messageList.scrollHeight;
}

function renderBreadcrumb(path) {
  const parts = path.replace(/^\//, '').split('/').filter(Boolean);
  const crumbs = [{ label: 'root', path: '/' }];
  let current = '';
  for (const part of parts) {
    current += `/${part}`;
    crumbs.push({ label: part, path: current });
  }
  elements.breadcrumb.innerHTML = crumbs
    .map((crumb) => `<button type="button" data-breadcrumb-path="${crumb.path}">${escapeHtml(crumb.label)}</button>`)
    .join('<span>/</span>');
}

// ─── SSE and streaming ────────────────────────────────────────────────────────

let pendingTextEl = null;
let pendingAssistantEl = null;

function ensureStreamingArea() {
  let area = document.getElementById('streaming-area');
  if (!area) {
    area = document.createElement('div');
    area.id = 'streaming-area';
    elements.messageList.appendChild(area);
  }
  return area;
}

function clearStreamingArea() {
  const area = document.getElementById('streaming-area');
  if (area) area.remove();
  pendingTextEl = null;
  pendingAssistantEl = null;
}

function ensurePendingAssistant() {
  if (pendingAssistantEl) return pendingAssistantEl;
  const area = ensureStreamingArea();
  const el = document.createElement('article');
  el.className = 'message assistant';
  el.innerHTML = `
    <div class="message-meta">
      <strong>Copilot</strong>
      <span class="streaming-badge">thinking</span>
    </div>
    <div class="message-body pending-text"></div>
  `;
  area.appendChild(el);
  pendingAssistantEl = el;
  pendingTextEl = el.querySelector('.pending-text');
  return el;
}

function handleSSEEvent(payload) {
  const area = ensureStreamingArea();
  switch (payload.type) {
    case 'status': {
      const map = {
        planning: 'Checking intended actions...',
        thinking: 'Copilot is thinking...',
        executing: 'Running...',
      };
      setStatus(map[payload.status] || payload.message || 'Working...');
      break;
    }
    case 'delta': {
      ensurePendingAssistant();
      const prev = pendingTextEl.dataset.raw || '';
      pendingTextEl.dataset.raw = prev + payload.content;
      pendingTextEl.innerHTML = marked.parse(pendingTextEl.dataset.raw);
      pendingTextEl.querySelectorAll('pre code').forEach((b) => hljs.highlightElement(b));
      elements.messageList.scrollTop = elements.messageList.scrollHeight;
      break;
    }
    case 'assistant_message': {
      if (pendingTextEl && payload.content) {
        pendingTextEl.dataset.raw = payload.content;
        pendingTextEl.innerHTML = marked.parse(payload.content);
        pendingTextEl.querySelectorAll('pre code').forEach((b) => hljs.highlightElement(b));
        elements.messageList.scrollTop = elements.messageList.scrollHeight;
      }
      break;
    }
    case 'tool_start': {
      ensurePendingAssistant();
      const card = document.createElement('div');
      card.className = 'tool-card running';
      card.dataset.toolId = payload.tool.id || '';
      const argsDisplay = payload.tool.args && typeof payload.tool.args === 'object'
        ? JSON.stringify(payload.tool.args, null, 2)
        : String(payload.tool.args || '');
      card.innerHTML = `
        <div class="tool-card-head">
          <span class="tool-icon">⚙</span>
          <span class="tool-name">${escapeHtml(payload.tool.name)}</span>
          <span class="tool-status-badge">running</span>
        </div>
        <pre class="tool-args">${escapeHtml(argsDisplay.slice(0, 600))}</pre>
      `;
      area.insertBefore(card, pendingAssistantEl);
      elements.messageList.scrollTop = elements.messageList.scrollHeight;
      break;
    }
    case 'tool_complete': {
      const toolId = payload.tool.id || '';
      const card = toolId
        ? area.querySelector(`[data-tool-id="${CSS.escape(toolId)}"]`)
        : area.querySelector('.tool-card.running');
      if (card) {
        card.classList.remove('running');
        card.classList.add(payload.tool.success ? 'done' : 'failed');
        const badge = card.querySelector('.tool-status-badge');
        if (badge) badge.textContent = payload.tool.success ? 'done' : 'failed';
        if (payload.tool.result) {
          const resultEl = document.createElement('pre');
          resultEl.className = 'tool-result';
          resultEl.textContent = String(payload.tool.result).slice(0, 1200);
          card.appendChild(resultEl);
        }
      }
      elements.messageList.scrollTop = elements.messageList.scrollHeight;
      break;
    }
    case 'approval_needed': {
      const existing = document.getElementById('approval-card');
      if (existing) existing.remove();

      const card = document.createElement('div');
      card.className = 'approval-card';
      card.id = 'approval-card';
      const toolList = payload.toolRequests.map((r) => {
        const args = r.arguments && typeof r.arguments === 'object'
          ? JSON.stringify(r.arguments, null, 2)
          : String(r.arguments || '');
        return `
          <div class="approval-tool">
            <strong class="approval-tool-name">${escapeHtml(r.name)}</strong>
            <pre class="tool-args">${escapeHtml(args.slice(0, 500))}</pre>
          </div>`;
      }).join('');
      card.innerHTML = `
        <div class="approval-head">
          <span class="approval-icon">⚠</span>
          <strong>Copilot wants to run these actions</strong>
        </div>
        <div class="approval-tools">${toolList}</div>
        <div class="approval-actions">
          <button class="deny-button" id="deny-action" type="button">Deny</button>
          <button class="approve-button" id="approve-action" type="button">Approve &amp; Run</button>
        </div>
      `;
      area.appendChild(card);
      document.getElementById('approve-action').addEventListener('click', () => sendApproval(true));
      document.getElementById('deny-action').addEventListener('click', () => sendApproval(false));
      elements.messageList.scrollTop = elements.messageList.scrollHeight;
      setBusy(true, 'Waiting for your approval...');
      break;
    }
    case 'assistant_done': {
      clearStreamingArea();
      state.messages = state.messages.filter((m) => !m.id?.startsWith('local-'));
      if (payload.message) state.messages.push(payload.message);
      if (payload.session) {
        const idx = state.sessions.findIndex((s) => s.id === payload.session.id);
        if (idx >= 0) state.sessions[idx] = payload.session;
        else state.sessions.unshift(payload.session);
        if (payload.session.id === state.activeSessionId) {
          elements.activeSessionTitle.textContent = payload.session.title;
        }
      }
      renderMessages();
      renderSessions();
      setBusy(false, 'Response completed.');
      elements.promptInput.value = '';
      state.attachedFiles = [];
      renderAttachments();
      break;
    }
    case 'turn_cancelled': {
      clearStreamingArea();
      setBusy(false, payload.message || 'Stopped.');
      break;
    }
    case 'error': {
      const errMsg = `Error: ${payload.error}`;
      setBusy(false, errMsg);
      const errEl = document.createElement('div');
      errEl.className = 'error-notice';
      errEl.textContent = errMsg;
      ensureStreamingArea().appendChild(errEl);
      break;
    }
  }
}

function disconnectSSE() {
  if (state.sseSource) {
    state.sseSource.close();
    state.sseSource = null;
  }
}

function connectSSE(sessionId) {
  disconnectSSE();
  const source = new EventSource(`/api/sessions/${sessionId}/events`);
  state.sseSource = source;
  source.onmessage = (event) => {
    let payload;
    try { payload = JSON.parse(event.data); } catch { return; }
    if (payload.type !== 'connected') handleSSEEvent(payload);
  };
  source.onerror = () => {};
}

function updateApprovalToggleUI() {
  if (!elements.toggleApproval) return;
  elements.toggleApproval.textContent = state.requireApproval ? 'Agent: ON' : 'Agent: OFF';
  elements.toggleApproval.classList.toggle('approval-active', state.requireApproval);
}

async function sendApproval(approved) {
  const card = document.getElementById('approval-card');
  if (card) {
    const btns = card.querySelector('.approval-actions');
    if (btns) {
      btns.innerHTML = approved
        ? '<span class="approval-result approved">Approved — running...</span>'
        : '<span class="approval-result denied">Denied — action cancelled.</span>';
    }
  }
  try {
    await fetchJson(`/api/sessions/${state.activeSessionId}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approved }),
    });
    if (approved) setBusy(true, 'Running approved action...');
    else setBusy(false, 'Action denied.');
  } catch (error) {
    setBusy(false, `Error: ${error.message}`);
  }
}

async function toggleRequireApproval() {
  if (!state.activeSessionId) return;
  state.requireApproval = !state.requireApproval;
  updateApprovalToggleUI();
  try {
    await fetchJson(`/api/sessions/${state.activeSessionId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requireApproval: state.requireApproval }),
    });
    const idx = state.sessions.findIndex((s) => s.id === state.activeSessionId);
    if (idx >= 0) state.sessions[idx].requireApproval = state.requireApproval;
    renderSessions();
  } catch (error) {
    state.requireApproval = !state.requireApproval;
    updateApprovalToggleUI();
    setStatus(`Error: ${error.message}`);
  }
}

// ─── File browser ─────────────────────────────────────────────────────────────

async function fetchDir(path) {
  const key = path || '/';
  if (state.dirCache.has(key)) return state.dirCache.get(key);
  const data = await fetchJson(`/api/list?path=${encodeURIComponent(key)}`);
  state.dirCache.set(key, data.items);
  return data.items;
}

async function renderTree(path = '/', container = elements.tree) {
  const items = await fetchDir(path);
  if (path === '/') renderBreadcrumb('/');
  container.innerHTML = '';
  for (const item of items) {
    const row = document.createElement('div');
    row.className = `tree-row ${state.selectedFile?.path === item.path ? 'active' : ''}`;
    row.dataset.path = item.path;
    row.innerHTML = `
      <div class="tree-main">
        <strong>${item.type === 'dir' ? 'Folder' : 'File'} · ${escapeHtml(item.name)}</strong>
        <span class="tree-meta">${escapeHtml(item.path)}</span>
      </div>
      <span>${item.type === 'dir' ? (state.expandedDirs.has(item.path) ? '−' : '+') : '›'}</span>
    `;
    container.appendChild(row);
    if (item.type === 'dir' && state.expandedDirs.has(item.path)) {
      const child = document.createElement('div');
      child.className = 'tree-children';
      container.appendChild(child);
      const childItems = await fetchDir(item.path);
      if (childItems.length) await renderTree(item.path, child);
    }
  }
}

async function openFile(path) {
  const data = await fetchJson(`/api/file?path=${encodeURIComponent(path)}`);
  state.selectedFile = data;
  renderPreview();
  setSideView('preview');
  if (window.innerWidth < 980) setActiveView('preview');
}

// ─── Session management ───────────────────────────────────────────────────────

async function refreshSessions() {
  const data = await fetchJson('/api/sessions');
  state.sessions = data.sessions;
  if (!state.activeSessionId && state.sessions[0]) state.activeSessionId = state.sessions[0].id;
  renderSessions();
}

async function loadSession(sessionId) {
  const data = await fetchJson(`/api/sessions/${sessionId}`);
  state.activeSessionId = data.session.id;
  state.messages = data.session.messages || [];
  state.requireApproval = data.session.requireApproval || false;
  elements.activeSessionTitle.textContent = data.session.title;
  elements.modelInput.value = data.session.model || '';
  elements.effortSelect.value = data.session.effort || 'medium';
  updateApprovalToggleUI();
  connectSSE(sessionId);
  renderMessages();
  renderSessions();
}

async function createSessionAndOpen() {
  const data = await fetchJson('/api/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: elements.modelInput.value.trim(),
      effort: elements.effortSelect.value,
    }),
  });
  await refreshSessions();
  await loadSession(data.session.id);
  toggleDrawer(false);
}

async function renameCurrentSession() {
  if (!state.activeSessionId) return;
  const nextTitle = window.prompt('Rename session', elements.activeSessionTitle.textContent || '');
  if (!nextTitle) return;
  await fetchJson(`/api/sessions/${state.activeSessionId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: nextTitle }),
  });
  await refreshSessions();
  await loadSession(state.activeSessionId);
}

async function deleteCurrentSession() {
  if (!state.activeSessionId) return;
  if (!window.confirm('Delete this session?')) return;
  const deletedId = state.activeSessionId;
  await fetch(`/api/sessions/${deletedId}`, { method: 'DELETE' });
  disconnectSSE();
  state.activeSessionId = null;
  state.messages = [];
  await refreshSessions();
  if (state.sessions[0]) {
    await loadSession(state.sessions[0].id);
  } else {
    await createSessionAndOpen();
  }
}

// ─── Chat ─────────────────────────────────────────────────────────────────────

async function submitPrompt() {
  const prompt = elements.promptInput.value.trim();
  if (!prompt || state.busy) return;
  if (!state.activeSessionId) await createSessionAndOpen();

  const attachments = [...state.attachedFiles];
  const localId = `local-${Date.now()}`;
  state.messages.push({
    id: localId,
    role: 'user',
    content: prompt,
    createdAt: new Date().toISOString(),
    attachments,
  });
  renderMessages();
  setBusy(true, 'Sending...');

  try {
    const data = await fetchJson('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: state.activeSessionId,
        prompt,
        attachments,
        model: elements.modelInput.value.trim(),
        effort: elements.effortSelect.value,
      }),
    });

    state.messages = state.messages.filter((m) => m.id !== localId);
    state.messages.push(data.message);
    renderMessages();
    ensureStreamingArea();
    setStatus(state.requireApproval ? 'Checking intended actions...' : 'Copilot is thinking...');
  } catch (error) {
    state.messages = state.messages.filter((m) => m.id !== localId);
    renderMessages();
    setBusy(false, `Error: ${error.message}`);
  }
}

// ─── Event wiring ─────────────────────────────────────────────────────────────

function wireEvents() {
  document.getElementById('open-drawer').addEventListener('click', () => toggleDrawer(true));
  document.getElementById('close-drawer').addEventListener('click', () => toggleDrawer(false));
  elements.drawerBackdrop.addEventListener('click', () => toggleDrawer(false));
  document.getElementById('new-session').addEventListener('click', createSessionAndOpen);
  document.getElementById('rename-session').addEventListener('click', renameCurrentSession);
  document.getElementById('delete-session').addEventListener('click', deleteCurrentSession);

  elements.sendChat.addEventListener('click', submitPrompt);
  elements.stopChat.addEventListener('click', async () => {
    if (state.activeSessionId) {
      try { await fetch(`/api/sessions/${state.activeSessionId}/cancel`, { method: 'POST' }); } catch {}
    }
  });

  elements.attachFile.addEventListener('click', () => ensureAttachment(state.selectedFile?.path));

  if (elements.toggleApproval) {
    elements.toggleApproval.addEventListener('click', toggleRequireApproval);
  }

  elements.promptInput.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      submitPrompt();
    }
  });

  document.querySelectorAll('[data-mobile-view]').forEach((button) => {
    button.addEventListener('click', () => setActiveView(button.dataset.mobileView));
  });

  document.querySelectorAll('[data-view-target]').forEach((button) => {
    button.addEventListener('click', () => {
      setSideView(button.dataset.viewTarget);
      if (window.innerWidth < 980) setActiveView(button.dataset.viewTarget);
    });
  });

  document.querySelectorAll('[data-markdown-mode]').forEach((button) => {
    button.addEventListener('click', () => {
      state.markdownMode = button.dataset.markdownMode;
      document.querySelectorAll('[data-markdown-mode]').forEach((node) => {
        node.classList.toggle('active', node.dataset.markdownMode === state.markdownMode);
      });
      renderPreview();
    });
  });

  document.getElementById('quick-prompts').addEventListener('click', (event) => {
    const button = event.target.closest('[data-prompt]');
    if (!button) return;
    elements.promptInput.value = button.dataset.prompt;
    elements.promptInput.focus();
    if (state.selectedFile) ensureAttachment(state.selectedFile.path);
  });

  elements.attachmentStrip.addEventListener('click', (event) => {
    const button = event.target.closest('[data-remove-attachment]');
    if (!button) return;
    removeAttachment(button.dataset.removeAttachment);
  });

  elements.sessionList.addEventListener('click', async (event) => {
    const item = event.target.closest('[data-session-id]');
    if (!item) return;
    toggleDrawer(false);
    await loadSession(item.dataset.sessionId);
  });

  elements.breadcrumb.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-breadcrumb-path]');
    if (!button) return;
    await renderTree(button.dataset.breadcrumbPath);
    renderBreadcrumb(button.dataset.breadcrumbPath);
  });

  elements.tree.addEventListener('click', async (event) => {
    const row = event.target.closest('[data-path]');
    if (!row) return;
    const items = await fetchDir(pathDirname(row.dataset.path));
    const target = items.find((item) => item.path === row.dataset.path);
    if (!target) return;
    if (target.type === 'dir') {
      if (state.expandedDirs.has(target.path)) state.expandedDirs.delete(target.path);
      else state.expandedDirs.add(target.path);
      renderBreadcrumb(target.path);
      await renderTree(pathDirname(target.path));
      return;
    }
    await openFile(target.path);
  });
}

function pathDirname(webPath) {
  if (!webPath || webPath === '/') return '/';
  const parts = webPath.split('/').filter(Boolean);
  parts.pop();
  return `/${parts.join('/')}` || '/';
}

// ─── Bootstrap ────────────────────────────────────────────────────────────────

async function init() {
  wireEvents();
  const data = await fetchJson('/api/state');
  state.rootPath = data.rootPath;
  state.sessions = data.sessions;
  elements.rootPath.textContent = data.rootPath;
  elements.modelInput.value = data.defaults.model;
  elements.effortSelect.value = data.defaults.effort;
  renderSessions();
  renderAttachments();
  await renderTree('/');
  if (state.sessions.length) {
    await loadSession(state.sessions[0].id);
  } else {
    await createSessionAndOpen();
  }
  setActiveView('chat');
  setSideView('browse');
}

init().catch((error) => {
  setStatus(error.message);
  elements.messageList.innerHTML = `
    <div class="empty-state">
      <strong>Unable to start</strong>
      <p>${escapeHtml(error.message)}</p>
    </div>
  `;
});
