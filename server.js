#!/usr/bin/env node

const express = require('express');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { randomUUID } = require('crypto');
const { spawn } = require('child_process');
const mime = require('mime-types');

const app = express();

// Support --port <n> CLI arg (overrides PORT env var)
const argPortIdx = process.argv.indexOf('--port');
const argPort = argPortIdx !== -1 ? Number(process.argv[argPortIdx + 1]) : NaN;
const PORT = (Number.isFinite(argPort) && argPort > 0 ? argPort : Number(process.env.PORT || 3000));

const COPILOT_BIN = process.env.COPILOT_BIN || 'copilot';
const ROOT_DIR = fs.realpathSync(process.cwd());
const APP_DATA_DIR = path.join(ROOT_DIR, '.remote-copilot');
const SESSIONS_DIR = path.join(APP_DATA_DIR, 'sessions');
const STATIC_DIR = path.join(__dirname, 'public');
const MAX_PREVIEW_BYTES = 1024 * 1024;
const CHAT_ATTACHMENT_LIMIT = 6;
const CHAT_ATTACHMENT_BYTES = 18_000;
const TEXT_EXTENSIONS = new Set([
  'c', 'cc', 'conf', 'cpp', 'cs', 'css', 'csv', 'dockerfile', 'env', 'go', 'graphql', 'h', 'html', 'ini',
  'java', 'js', 'json', 'jsx', 'kt', 'log', 'lua', 'md', 'mdx', 'mjs', 'py', 'rb', 'rs', 'scss', 'sh',
  'sql', 'svg', 'toml', 'ts', 'tsx', 'txt', 'vue', 'xml', 'yaml', 'yml', 'zsh'
]);

app.use(express.json({ limit: '2mb' }));
app.use(express.static(STATIC_DIR));

function normalizeWebPath(inputPath = '/') {
  return path.posix.normalize(`/${String(inputPath || '/').replace(/\\/g, '/')}`);
}

function isWithinRoot(targetPath) {
  const relative = path.relative(ROOT_DIR, targetPath);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function resolveSafePath(requestPath = '/') {
  const normalized = normalizeWebPath(requestPath);
  const resolved = path.resolve(ROOT_DIR, `.${normalized}`);
  return isWithinRoot(resolved) ? resolved : null;
}

function sessionFilePath(sessionId) {
  return path.join(SESSIONS_DIR, `${sessionId}.json`);
}

async function ensureDataDirs() {
  await fsp.mkdir(SESSIONS_DIR, { recursive: true });
}

async function writeJsonAtomic(filePath, data) {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tempPath, JSON.stringify(data, null, 2));
  await fsp.rename(tempPath, filePath);
}

function deriveTitle(prompt) {
  const compact = String(prompt || '').replace(/\s+/g, ' ').trim();
  if (!compact) return 'New session';
  return compact.length > 56 ? `${compact.slice(0, 53)}...` : compact;
}

function summarizeSession(session) {
  const lastAssistant = [...session.messages].reverse().find((message) => message.role === 'assistant');
  return {
    id: session.id,
    title: session.title,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    messageCount: session.messages.length,
    model: session.model || '',
    effort: session.effort || 'medium',
    requireApproval: session.requireApproval || false,
    lastAssistantPreview: lastAssistant ? lastAssistant.content.slice(0, 180) : '',
  };
}

async function readSession(sessionId) {
  try {
    const raw = await fsp.readFile(sessionFilePath(sessionId), 'utf8');
    return JSON.parse(raw);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

async function saveSession(session) {
  await ensureDataDirs();
  await writeJsonAtomic(sessionFilePath(session.id), session);
}

async function listSessions() {
  await ensureDataDirs();
  const entries = await fsp.readdir(SESSIONS_DIR, { withFileTypes: true });
  const sessions = [];

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) {
      continue;
    }

    try {
      const raw = await fsp.readFile(path.join(SESSIONS_DIR, entry.name), 'utf8');
      sessions.push(summarizeSession(JSON.parse(raw)));
    } catch {
      // Ignore malformed session files so the app can still boot.
    }
  }

  return sessions.sort((left, right) => new Date(right.updatedAt) - new Date(left.updatedAt));
}

async function createSession({ id = randomUUID(), title = 'New session', model = '', effort = 'medium', requireApproval = false } = {}) {
  const now = new Date().toISOString();
  const session = {
    id,
    title,
    createdAt: now,
    updatedAt: now,
    model,
    effort,
    requireApproval,
    messages: [],
  };

  await saveSession(session);
  return session;
}

function sortEntries(entries, webPath) {
  return entries
    .filter((entry) => !(webPath === '/' && entry.name === '.remote-copilot'))
    .map((entry) => ({
      name: entry.name,
      type: entry.isDirectory() ? 'dir' : 'file',
      path: path.posix.join(webPath === '/' ? '/' : webPath, entry.name).replace(/\\/g, '/'),
    }))
    .sort((left, right) => {
      if (left.type !== right.type) {
        return left.type === 'dir' ? -1 : 1;
      }
      return left.name.localeCompare(right.name);
    });
}

function isTextFile(filePath, mimeType) {
  const extension = path.extname(filePath).slice(1).toLowerCase();
  if (TEXT_EXTENSIONS.has(extension)) {
    return true;
  }
  if (!mimeType) {
    return false;
  }
  return mimeType.startsWith('text/') || /(json|javascript|typescript|xml|yaml|svg)/i.test(mimeType);
}

async function readAttachmentSnippet(webPath) {
  const safePath = resolveSafePath(webPath);
  if (!safePath) {
    return null;
  }

  const stat = await fsp.stat(safePath);
  if (!stat.isFile()) {
    return null;
  }

  const mimeType = mime.lookup(safePath) || 'application/octet-stream';
  if (!isTextFile(safePath, mimeType)) {
    return `File: ${webPath}\n[Binary preview omitted]\n`;
  }

  const content = await fsp.readFile(safePath, 'utf8');
  const trimmed = content.length > CHAT_ATTACHMENT_BYTES
    ? `${content.slice(0, CHAT_ATTACHMENT_BYTES)}\n\n[Truncated for context]`
    : content;

  return `File: ${webPath}\n\n\`\`\`\n${trimmed}\n\`\`\`\n`;
}

async function buildPromptWithAttachments(prompt, attachments) {
  const uniquePaths = [...new Set((attachments || []).filter(Boolean))].slice(0, CHAT_ATTACHMENT_LIMIT);
  if (!uniquePaths.length) {
    return prompt;
  }

  const snippets = [];
  for (const webPath of uniquePaths) {
    try {
      const snippet = await readAttachmentSnippet(webPath);
      if (snippet) {
        snippets.push(snippet);
      }
    } catch {
      // Skip unreadable attachments and continue with the rest.
    }
  }

  if (!snippets.length) {
    return prompt;
  }

  return [
    'Workspace context attached by the user:',
    ...snippets,
    'User request:',
    prompt,
  ].join('\n\n');
}

// ─── dangerous tool names that require approval ──────────────────────────────
const DANGEROUS_TOOL_NAMES = new Set([
  'bash', 'shell', 'sh', 'zsh', 'run', 'execute', 'run_command', 'exec',
  'write', 'write_file', 'create_file', 'edit_file', 'overwrite_file',
  'delete_file', 'remove_file', 'move_file', 'rename_file', 'patch_file',
  'update_file', 'replace_in_file', 'append_file', 'str_replace_editor',
]);

const PLANNING_DENY_TOOLS = [
  'bash', 'write', 'create_file', 'edit_file', 'delete_file', 'move_file',
  'overwrite_file', 'patch_file', 'update_file', 'replace_in_file', 'str_replace_editor',
].join(',');

// ─── SSE client registry ─────────────────────────────────────────────────────
const sessionSseClients = new Map(); // sessionId → Set<res>

function addSseClient(sessionId, res) {
  if (!sessionSseClients.has(sessionId)) sessionSseClients.set(sessionId, new Set());
  sessionSseClients.get(sessionId).add(res);
}

function removeSseClient(sessionId, res) {
  sessionSseClients.get(sessionId)?.delete(res);
}

function broadcastToSession(sessionId, event) {
  const clients = sessionSseClients.get(sessionId);
  if (!clients?.size) return;
  const data = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of [...clients]) {
    try { res.write(data); } catch { clients.delete(res); }
  }
}

// ─── active turn tracking ─────────────────────────────────────────────────────
// sessionId → { child, phase, pendingPrompt, pendingModel, pendingEffort, pendingMsgId, toolRequests }
const activeTurns = new Map();

function killActiveTurn(sessionId) {
  const turn = activeTurns.get(sessionId);
  if (turn?.child) {
    try { turn.child.stdin.end(); turn.child.kill('SIGTERM'); } catch {}
    turn.child = null;
  }
  activeTurns.delete(sessionId);
}

function spawnCopilotProcess({ cliSessionId, cwd, model, effort, denyTools }) {
  const args = [
    '--resume', cliSessionId,
    '--output-format', 'json',
    '--no-color',
    '--add-dir', cwd,
    '--allow-all-urls',
  ];
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  if (denyTools) {
    args.push(`--deny-tool=${denyTools}`);
  } else {
    args.push('--allow-all-tools');
  }
  return spawn(COPILOT_BIN, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
}

async function startExecutionTurn(sessionId, session, turn) {
  broadcastToSession(sessionId, { type: 'status', status: 'thinking', message: 'Copilot is thinking...' });

  const child = spawnCopilotProcess({
    cliSessionId: sessionId,
    cwd: ROOT_DIR,
    model: turn.pendingModel,
    effort: turn.pendingEffort,
  });

  turn.child = child;
  turn.phase = 'executing';

  const assistantMessageId = turn.pendingMsgId;
  let buf = '';
  let stderrBuf = '';
  let assistantContent = '';
  let finalContent = '';
  let resultPayload = null;
  let done = false;

  const finalize = async (exitCode) => {
    if (done) return;
    done = true;
    turn.child = null;
    activeTurns.delete(sessionId);

    const content = (finalContent || assistantContent || '').trim() ||
      (stderrBuf.trim() ? `Copilot exited (code ${exitCode ?? '?'}):\n\n${stderrBuf.trim()}` : 'Copilot did not return any content.');

    const assistantMessage = {
      id: assistantMessageId,
      role: 'assistant',
      content,
      createdAt: new Date().toISOString(),
      exitCode: resultPayload?.exitCode ?? exitCode ?? null,
      usage: resultPayload?.usage || null,
      codeChanges: resultPayload?.usage?.codeChanges || null,
    };

    const latestSession = (await readSession(sessionId)) || session;
    latestSession.updatedAt = assistantMessage.createdAt;
    latestSession.messages.push(assistantMessage);
    await saveSession(latestSession);

    broadcastToSession(sessionId, {
      type: 'assistant_done',
      message: assistantMessage,
      session: summarizeSession(latestSession),
    });
  };

  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    buf = parseJsonlStream(buf, (line) => {
      let evt;
      try { evt = JSON.parse(line); } catch { return; }

      switch (evt.type) {
        case 'assistant.message_delta':
          assistantContent += evt.data?.deltaContent || '';
          broadcastToSession(sessionId, { type: 'delta', id: assistantMessageId, content: evt.data?.deltaContent || '' });
          break;
        case 'assistant.message':
          finalContent = evt.data?.content || finalContent;
          broadcastToSession(sessionId, {
            type: 'assistant_message', id: assistantMessageId,
            content: finalContent || assistantContent,
            toolRequests: evt.data?.toolRequests || [],
          });
          break;
        case 'tool.execution_start':
          broadcastToSession(sessionId, {
            type: 'tool_start',
            tool: { id: evt.data?.toolCallId, name: evt.data?.toolName, args: evt.data?.arguments },
          });
          break;
        case 'tool.execution_complete':
          broadcastToSession(sessionId, {
            type: 'tool_complete',
            tool: {
              id: evt.data?.toolCallId, name: evt.data?.toolName,
              success: evt.data?.success,
              result: String(evt.data?.result?.content || evt.data?.result?.detailedContent || '').slice(0, 2000),
            },
          });
          break;
        case 'result':
          resultPayload = evt;
          break;
      }
    });
  });
  child.stderr.on('data', (chunk) => { stderrBuf += chunk.toString('utf8'); });
  child.on('error', async (err) => {
    broadcastToSession(sessionId, { type: 'error', error: err.message });
    await finalize(1);
  });
  child.on('close', async (code) => { await finalize(code); });
  child.stdin.write(turn.pendingPrompt + '\n');
}

async function startPlanningTurn(sessionId, session, turn) {
  broadcastToSession(sessionId, { type: 'status', status: 'planning', message: 'Checking intended actions...' });

  const tempSessionId = randomUUID();
  const child = spawnCopilotProcess({
    cliSessionId: tempSessionId,
    cwd: ROOT_DIR,
    model: turn.pendingModel,
    effort: turn.pendingEffort,
    denyTools: PLANNING_DENY_TOOLS,
  });

  turn.child = child;
  turn.phase = 'planning';

  let buf = '';
  let handled = false;

  const finish = (fn) => {
    if (handled) return;
    handled = true;
    try { child.stdin.end(); child.kill('SIGTERM'); } catch {}
    turn.child = null;
    fn();
  };

  child.stdout.on('data', (chunk) => {
    if (handled) return;
    buf += chunk.toString('utf8');
    buf = parseJsonlStream(buf, (line) => {
      if (handled) return;
      let evt;
      try { evt = JSON.parse(line); } catch { return; }
      if (evt.type !== 'assistant.message') return;
      const dangerous = (evt.data?.toolRequests || []).filter(r => DANGEROUS_TOOL_NAMES.has(r.name));
      if (dangerous.length > 0) {
        finish(() => {
          turn.toolRequests = dangerous;
          turn.phase = 'awaiting_approval';
          broadcastToSession(sessionId, { type: 'approval_needed', toolRequests: dangerous });
        });
      } else {
        finish(() => {
          turn.phase = 'executing';
          startExecutionTurn(sessionId, session, turn).catch(console.error);
        });
      }
    });
  });

  child.on('error', (err) => {
    finish(() => {
      broadcastToSession(sessionId, { type: 'error', error: err.message });
      activeTurns.delete(sessionId);
    });
  });

  child.on('close', () => {
    finish(() => {
      turn.phase = 'executing';
      startExecutionTurn(sessionId, session, turn).catch(console.error);
    });
  });

  child.stdin.write(turn.pendingPrompt + '\n');
}

function parseJsonlStream(buffer, onLine) {
  let nextBuffer = buffer;
  let newlineIndex = nextBuffer.indexOf('\n');

  while (newlineIndex >= 0) {
    const line = nextBuffer.slice(0, newlineIndex).trim();
    nextBuffer = nextBuffer.slice(newlineIndex + 1);
    if (line) {
      onLine(line);
    }
    newlineIndex = nextBuffer.indexOf('\n');
  }

  return nextBuffer;
}

function asyncRoute(handler) {
  return async (req, res, next) => {
    try {
      await handler(req, res, next);
    } catch (error) {
      next(error);
    }
  };
}

app.get('/api/state', asyncRoute(async (req, res) => {
  res.json({
    rootPath: ROOT_DIR,
    copilotBin: COPILOT_BIN,
    sessions: await listSessions(),
    defaults: {
      model: '',
      effort: 'medium',
    },
  });
}));

app.get('/api/sessions', asyncRoute(async (req, res) => {
  res.json({ sessions: await listSessions() });
}));

app.post('/api/sessions', asyncRoute(async (req, res) => {
  const session = await createSession({
    title: req.body?.title || 'New session',
    model: req.body?.model || '',
    effort: req.body?.effort || 'medium',
    requireApproval: Boolean(req.body?.requireApproval),
  });

  res.status(201).json({ session: summarizeSession(session) });
}));

app.get('/api/sessions/:sessionId', asyncRoute(async (req, res) => {
  const session = await readSession(req.params.sessionId);
  if (!session) {
    return res.status(404).json({ error: 'Session not found' });
  }

  res.json({ session });
}));

app.patch('/api/sessions/:sessionId', asyncRoute(async (req, res) => {
  const session = await readSession(req.params.sessionId);
  if (!session) {
    return res.status(404).json({ error: 'Session not found' });
  }

  if (req.body?.title !== undefined) {
    session.title = String(req.body.title).trim() || session.title;
  }
  if (req.body?.requireApproval !== undefined) {
    session.requireApproval = Boolean(req.body.requireApproval);
  }
  session.updatedAt = new Date().toISOString();
  await saveSession(session);

  res.json({ session: summarizeSession(session) });
}));

app.delete('/api/sessions/:sessionId', asyncRoute(async (req, res) => {
  const filePath = sessionFilePath(req.params.sessionId);
  try {
    await fsp.unlink(filePath);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return res.status(404).json({ error: 'Session not found' });
    }
    throw error;
  }

  res.status(204).end();
}));

app.get('/api/list', asyncRoute(async (req, res) => {
  const webPath = normalizeWebPath(req.query.path || '/');
  const targetPath = resolveSafePath(webPath);
  if (!targetPath) {
    return res.status(403).json({ error: 'Access denied' });
  }

  const stat = await fsp.stat(targetPath);
  if (!stat.isDirectory()) {
    return res.status(400).json({ error: 'Not a directory' });
  }

  const entries = await fsp.readdir(targetPath, { withFileTypes: true });
  res.json({ path: webPath, items: sortEntries(entries, webPath) });
}));

app.get('/api/file', asyncRoute(async (req, res) => {
  const webPath = normalizeWebPath(req.query.path || '/');
  const targetPath = resolveSafePath(webPath);
  if (!targetPath) {
    return res.status(403).json({ error: 'Access denied' });
  }

  const stat = await fsp.stat(targetPath);
  if (!stat.isFile()) {
    return res.status(400).json({ error: 'Path is not a file' });
  }

  const mimeType = mime.lookup(targetPath) || 'application/octet-stream';
  const extension = path.extname(targetPath).slice(1).toLowerCase();
  const previewMode = mimeType.startsWith('image/') ? 'image' : isTextFile(targetPath, mimeType) ? 'text' : 'binary';

  if (previewMode === 'binary') {
    return res.json({
      path: webPath,
      name: path.basename(targetPath),
      ext: extension,
      mimeType,
      size: stat.size,
      previewMode,
      content: '',
    });
  }

  if (previewMode === 'image') {
    return res.json({
      path: webPath,
      name: path.basename(targetPath),
      ext: extension,
      mimeType,
      size: stat.size,
      previewMode,
      content: '',
    });
  }

  if (stat.size > MAX_PREVIEW_BYTES) {
    return res.status(400).json({ error: 'File is too large for preview' });
  }

  const content = await fsp.readFile(targetPath, 'utf8');
  res.json({
    path: webPath,
    name: path.basename(targetPath),
    ext: extension,
    mimeType,
    size: stat.size,
    previewMode,
    content,
  });
}));

app.get('/api/raw', asyncRoute(async (req, res) => {
  const webPath = normalizeWebPath(req.query.path || '/');
  const targetPath = resolveSafePath(webPath);
  if (!targetPath) {
    return res.status(403).end();
  }

  const stat = await fsp.stat(targetPath);
  if (!stat.isFile()) {
    return res.status(400).end();
  }

  res.sendFile(targetPath);
}));

app.post('/api/chat', asyncRoute(async (req, res) => {
  const sessionId = String(req.body?.sessionId || '').trim();
  const prompt = String(req.body?.prompt || '').trim();
  const model = String(req.body?.model || '').trim();
  const effort = String(req.body?.effort || 'medium').trim() || 'medium';
  const attachments = Array.isArray(req.body?.attachments) ? req.body.attachments : [];

  if (!sessionId || !prompt) {
    return res.status(400).json({ error: 'sessionId and prompt are required' });
  }

  killActiveTurn(sessionId);

  let session = await readSession(sessionId);
  if (!session) {
    session = await createSession({ id: sessionId, title: deriveTitle(prompt), model, effort });
  }

  if (session.messages.length === 0 || session.title === 'New session') {
    session.title = deriveTitle(prompt);
  }

  const userMessage = {
    id: randomUUID(),
    role: 'user',
    content: prompt,
    createdAt: new Date().toISOString(),
    attachments: [...new Set(attachments)].filter(Boolean).map(normalizeWebPath),
  };

  session.updatedAt = userMessage.createdAt;
  session.model = model || session.model || '';
  session.effort = effort || session.effort || 'medium';
  session.messages.push(userMessage);
  await saveSession(session);

  const fullPrompt = await buildPromptWithAttachments(prompt, userMessage.attachments);

  res.json({ ok: true, message: userMessage, session: summarizeSession(session) });

  broadcastToSession(sessionId, { type: 'user_message', message: userMessage });

  const turn = {
    child: null,
    phase: 'start',
    pendingPrompt: fullPrompt,
    pendingModel: model,
    pendingEffort: effort,
    pendingMsgId: randomUUID(),
    toolRequests: [],
  };
  activeTurns.set(sessionId, turn);

  if (session.requireApproval) {
    startPlanningTurn(sessionId, session, turn).catch(console.error);
  } else {
    startExecutionTurn(sessionId, session, turn).catch(console.error);
  }
}));

app.get('/api/sessions/:sessionId/events', asyncRoute(async (req, res) => {
  const session = await readSession(req.params.sessionId);
  if (!session) return res.status(404).end();

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  res.write('data: {"type":"connected"}\n\n');
  addSseClient(req.params.sessionId, res);

  const turn = activeTurns.get(req.params.sessionId);
  if (turn) {
    res.write(`data: ${JSON.stringify({ type: 'status', status: turn.phase })}\n\n`);
    if (turn.phase === 'awaiting_approval') {
      res.write(`data: ${JSON.stringify({ type: 'approval_needed', toolRequests: turn.toolRequests })}\n\n`);
    }
  }

  const heartbeat = setInterval(() => {
    try { res.write(':ping\n\n'); } catch { clearInterval(heartbeat); }
  }, 20000);

  req.on('close', () => {
    clearInterval(heartbeat);
    removeSseClient(req.params.sessionId, res);
  });
}));

app.post('/api/sessions/:sessionId/approve', asyncRoute(async (req, res) => {
  const { sessionId } = req.params;
  const approved = req.body?.approved !== false;

  const turn = activeTurns.get(sessionId);
  if (!turn || turn.phase !== 'awaiting_approval') {
    return res.status(400).json({ error: 'No pending approval for this session' });
  }

  if (!approved) {
    activeTurns.delete(sessionId);
    broadcastToSession(sessionId, { type: 'turn_cancelled', message: 'Action denied by user.' });
    return res.json({ ok: true });
  }

  turn.phase = 'executing';
  const session = await readSession(sessionId);
  if (!session) return res.status(404).json({ error: 'Session not found' });

  res.json({ ok: true });
  startExecutionTurn(sessionId, session, turn).catch(console.error);
}));

app.post('/api/sessions/:sessionId/cancel', asyncRoute(async (req, res) => {
  killActiveTurn(req.params.sessionId);
  broadcastToSession(req.params.sessionId, { type: 'turn_cancelled', message: 'Stopped by user.' });
  res.json({ ok: true });
}));

app.get('/api/sessions/:sessionId/status', asyncRoute(async (req, res) => {
  const turn = activeTurns.get(req.params.sessionId);
  res.json({
    phase: turn?.phase || 'idle',
    hasPendingApproval: turn?.phase === 'awaiting_approval',
    toolRequests: turn?.toolRequests || [],
  });
}));

app.use((error, req, res, next) => {  // eslint-disable-line no-unused-vars
  const status = error.statusCode || 500;
  if (res.headersSent) {
    return next(error);
  }

  res.status(status).json({ error: error.message || 'Unexpected server error' });
});

ensureDataDirs()
  .then(() => {
    app.listen(PORT, '0.0.0.0', () => {
      console.log('');
      console.log('Remote Copilot');
      console.log(`Workspace: ${ROOT_DIR}`);
      console.log(`URL:       http://localhost:${PORT}`);
      console.log(`Copilot:   ${COPILOT_BIN}`);
      console.log('');
    });
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });