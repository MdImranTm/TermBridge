const { app, BrowserWindow, ipcMain, dialog, shell, safeStorage } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { execFile } = require('child_process');
const crossSpawn = require('cross-spawn');
const pty = require('node-pty');
const net = require('net');

let mainWindow = null;
let terminal = null;
let chatProcess = null;
let providerController = null;
let projectRoot = null;
let currentCwd = os.homedir();
let currentAgent = '';
let terminalLaunch = null;
let opencodeService = null;
let opencodeController = null;
let opencodeActiveSessionId = '';
let opencodeSyncTimer = null;
let opencodeLastSyncKey = '';
let projectWatcher = null;
let projectWatchTimer = null;
let codexModelCache = { at: 0, value: null };

const TOOLS = {
  powershell: { label: 'PowerShell', command: 'powershell.exe', kind: 'shell' },
  cmd: { label: 'CMD', command: 'cmd.exe', kind: 'shell' },
  codex: {
    label: 'Codex',
    command: 'codex',
    kind: 'ai',
    install: 'npm install -g @openai/codex@latest',
    requiresNpm: true,
    docs: 'https://developers.openai.com/codex/cli',
    models: [],
    agents: []
  },
  claude: {
    label: 'Claude Code',
    command: 'claude',
    kind: 'ai',
    install: 'irm https://claude.ai/install.ps1 | iex',
    requiresNpm: false,
    docs: 'https://docs.anthropic.com/en/docs/claude-code',
    models: [],
    agents: []
  },
  opencode: {
    label: 'OpenCode',
    command: 'opencode',
    kind: 'ai',
    install: 'npm install -g @opencode/cli',
    requiresNpm: true,
    docs: 'https://opencode.ai/v2/docs',
    models: [],
    agents: []
  }
};

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function execCapture(file, args = [], opts = {}) {
  return new Promise((resolve) => {
    const proc = crossSpawn(file, args, {
      cwd: opts.cwd || currentCwd || os.homedir(),
      windowsHide: true,
      shell: false,
      env: { ...process.env, ...(opts.env || {}) }
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const maxBuffer = opts.maxBuffer || 4 * 1024 * 1024;
    const append = (current, chunk) => {
      const next = current + String(chunk || '');
      return next.length > maxBuffer ? next.slice(-maxBuffer) : next;
    };

    proc.stdout?.on('data', (chunk) => { stdout = append(stdout, chunk); });
    proc.stderr?.on('data', (chunk) => { stderr = append(stderr, chunk); });

    proc.on('error', (error) => {
      finish({ ok: false, stdout, stderr: stderr || error.message, code: error.code || 1 });
    });

    proc.on('close', (code) => {
      finish({ ok: code === 0, stdout, stderr, code: code ?? 0 });
    });

    const timer = setTimeout(() => {
      try { proc.kill(); } catch {}
      finish({ ok: false, stdout, stderr: stderr || 'Command timed out.', code: 'ETIMEDOUT' });
    }, opts.timeout || 8000);
  });
}

async function commandExists(command) {
  const result = await execCapture('where.exe', [command], {
    cwd: os.homedir(),
    timeout: 5000
  });
  return result.ok && result.stdout.trim().length > 0;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

function stopOpenCodeSync() {
  if (opencodeSyncTimer) clearInterval(opencodeSyncTimer);
  opencodeSyncTimer = null;
  opencodeLastSyncKey = '';
}

function stopOpenCodeService() {
  stopOpenCodeSync();
  if (opencodeService?.process) {
    try { opencodeService.process.kill(); } catch {}
  }
  opencodeService = null;
  opencodeActiveSessionId = '';
}

async function openCodeHealth(url) {
  for (const route of ['/api/status', '/api/health', '/global/health']) {
    try {
      const response = await fetch(url + route, { signal: AbortSignal.timeout(2500) });
      if (response.ok) return true;
    } catch {}
  }
  return false;
}

function unwrapOpenCode(value) {
  if (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.prototype.hasOwnProperty.call(value, 'data')
  ) {
    return value.data;
  }
  return value;
}

async function openCodeApi(pathname, options = {}, timeoutMs = 10000) {
  if (!opencodeService?.url) throw new Error('OpenCode service is not running.');

  const clean = pathname.startsWith('/') ? pathname : '/' + pathname;
  const candidates = clean.startsWith('/api/')
    ? [clean, clean.slice(4)]
    : ['/api' + clean, clean];

  let lastError = null;

  for (const route of [...new Set(candidates)]) {
    try {
      return await fetchJson(opencodeService.url + route, options, timeoutMs);
    } catch (error) {
      lastError = error;
      const message = String(error?.message || error || '');
      if (!/^404\b/.test(message) && !/404\s/.test(message)) throw error;
    }
  }

  throw lastError || new Error('OpenCode API route is unavailable.');
}

function openCodeMessages(value) {
  const unwrapped = unwrapOpenCode(value);
  if (Array.isArray(unwrapped)) return unwrapped;
  if (Array.isArray(unwrapped?.messages)) return unwrapped.messages;
  return [];
}

function openCodeMessageId(message) {
  return String(
    message?.id ||
    message?.messageID ||
    message?.info?.id ||
    message?.info?.messageID ||
    ''
  ).trim();
}

function openCodeMessageRole(message) {
  return String(message?.role || message?.type || message?.info?.role || '').toLowerCase();
}

function openCodeCompletedAt(message) {
  const value =
    message?.time?.completed ??
    message?.info?.time?.completed ??
    message?.completedAt ??
    message?.info?.completedAt;
  return value == null ? 0 : Number(value) || Date.parse(String(value)) || 0;
}

async function ensureOpenCodeService(cwd) {
  const targetCwd = cwd || projectRoot || currentCwd || os.homedir();

  if (
    opencodeService?.url &&
    opencodeService.cwd === targetCwd &&
    await openCodeHealth(opencodeService.url)
  ) {
    return opencodeService;
  }

  stopOpenCodeService();

  const port = await getFreePort();
  const url = 'http://127.0.0.1:' + port;
  const proc = crossSpawn(
    'opencode',
    ['serve', '--hostname', '127.0.0.1', '--port', String(port)],
    {
      cwd: targetCwd,
      windowsHide: true,
      shell: false,
      env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' }
    }
  );

  opencodeService = { process: proc, url, port, cwd: targetCwd };

  proc.stderr?.on('data', (chunk) => {
    const text = String(chunk || '');
    if (/error|failed|fatal/i.test(text)) {
      send('terminal:data', {
        raw: '\r\n[OpenCode service] ' + text,
        agent: 'opencode',
        source: 'service',
        isError: true
      });
    }
  });

  proc.on('exit', () => {
    if (opencodeService?.process === proc) {
      opencodeService = null;
      opencodeActiveSessionId = '';
      stopOpenCodeSync();
    }
  });

  const deadline = Date.now() + 18000;
  while (Date.now() < deadline) {
    if (await openCodeHealth(url)) return opencodeService;
    await sleep(250);
  }

  try { proc.kill(); } catch {}
  opencodeService = null;
  throw new Error('OpenCode local service did not become ready.');
}

async function ensureOpenCodeSession(cwd, requestedSessionId = '') {
  await ensureOpenCodeService(cwd);
  const wanted = String(requestedSessionId || '').trim();

  if (wanted) {
    try {
      const session = unwrapOpenCode(await openCodeApi(
        '/session/' + encodeURIComponent(wanted),
        { method: 'GET' },
        8000
      ));
      const id = String(session?.id || session?.sessionID || '').trim();
      if (id) {
        opencodeActiveSessionId = id;
        return { service: opencodeService, sessionId: id };
      }
    } catch {}
  }

  const created = unwrapOpenCode(await openCodeApi(
    '/session',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'TermBridge' })
    },
    10000
  ));

  const sessionId = String(created?.id || created?.sessionID || '').trim();
  if (!sessionId) throw new Error('OpenCode did not return a session ID.');

  opencodeActiveSessionId = sessionId;
  return { service: opencodeService, sessionId };
}

function openCodeModelObject(model) {
  const value = String(model || '').trim();
  if (!value || !value.includes('/')) return undefined;
  const slash = value.indexOf('/');
  return {
    providerID: value.slice(0, slash),
    id: value.slice(slash + 1)
  };
}

async function configureOpenCodeSession(sessionId, options = {}) {
  if (!sessionId) return;

  const model = openCodeModelObject(options.model);
  if (model) {
    await openCodeApi(
      '/session/' + encodeURIComponent(sessionId) + '/model',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model })
      },
      8000
    );
  }

  const agent = String(options.subagent || '').trim();
  if (agent) {
    await openCodeApi(
      '/session/' + encodeURIComponent(sessionId) + '/agent',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agent })
      },
      8000
    );
  }

  if (model || agent) {
    opencodeLastSyncKey = '';
    await pollOpenCodeSession(sessionId);
  }
}

function openCodeSelectionFrom(value) {
  const info = value?.info || value || {};
  const modelRef = info.model || info.modelRef || {};
  const providerID = String(
    info.providerID ||
    info.provider?.id ||
    modelRef.providerID ||
    modelRef.providerId ||
    ''
  ).trim();
  const modelID = String(
    info.modelID ||
    info.modelId ||
    modelRef.id ||
    modelRef.modelID ||
    ''
  ).trim();

  return {
    model: providerID && modelID ? providerID + '/' + modelID : '',
    agent: String(info.agent || info.agentName || '').trim()
  };
}

function extractOpenCodeMessageText(message) {
  const parts = Array.isArray(message?.parts)
    ? message.parts
    : Array.isArray(message?.content)
      ? message.content
      : Array.isArray(message?.info?.content)
        ? message.info.content
        : [];

  return parts
    .filter((part) => part?.type === 'text' && !part?.synthetic)
    .map((part) => String(part.text || part.content || '').trim())
    .filter(Boolean)
    .join('\n\n');
}

function syncOpenCodeMessageState(sessionId, message) {
  const info = message?.info || message || {};
  const modelRef = info.model || info.modelRef || {};
  const providerID = String(
    info.providerID ||
    info.provider?.id ||
    modelRef.providerID ||
    modelRef.providerId ||
    ''
  ).trim();
  const modelID = String(
    info.modelID ||
    info.modelId ||
    modelRef.id ||
    modelRef.modelID ||
    ''
  ).trim();
  const model = providerID && modelID ? providerID + '/' + modelID : '';
  const subagent = String(info.agent || info.agentName || '').trim();
  const key = [sessionId, model, subagent].join('|');

  if (key && key !== opencodeLastSyncKey) {
    opencodeLastSyncKey = key;
    send('engine:sync', {
      agent: 'opencode',
      sessionId,
      model,
      subagent,
      context: info.tokens || info.usage || null
    });
  }
}

async function readOpenCodeSessionSnapshot(sessionId, limit = 12) {
  const [sessionValue, messageValue] = await Promise.all([
    openCodeApi('/session/' + encodeURIComponent(sessionId), { method: 'GET' }, 6000),
    openCodeApi(
      '/session/' + encodeURIComponent(sessionId) + '/message?order=desc&limit=' + limit,
      { method: 'GET' },
      6000
    )
  ]);

  return {
    session: unwrapOpenCode(sessionValue) || null,
    messages: openCodeMessages(messageValue)
  };
}

async function pollOpenCodeSession(sessionId) {
  if (!opencodeService?.url || !sessionId) return;
  try {
    const snapshot = await readOpenCodeSessionSnapshot(sessionId, 6);
    if (snapshot.session) syncOpenCodeMessageState(sessionId, snapshot.session);
    const latest = snapshot.messages.find((item) => openCodeMessageRole(item) === 'assistant') ||
      snapshot.messages.find((item) => item?.info);
    if (latest) syncOpenCodeMessageState(sessionId, latest);
  } catch {}
}

function startOpenCodeSync(sessionId) {
  stopOpenCodeSync();
  if (!sessionId) return;
  pollOpenCodeSession(sessionId);
  opencodeSyncTimer = setInterval(() => pollOpenCodeSession(sessionId), 1800);
}

async function sendOpenCodePrompt(sessionId, body, signal) {
  try {
    return await openCodeApi(
      '/session/' + encodeURIComponent(sessionId) + '/prompt',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal
      },
      30000
    );
  } catch (error) {
    const message = String(error?.message || error || '');
    if (!/404/.test(message)) throw error;

    return await openCodeApi(
      '/session/' + encodeURIComponent(sessionId) + '/message',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal
      },
      30000
    );
  }
}

async function runOpenCodeSharedPrompt(prompt, options = {}) {
  const cwd = currentCwd || projectRoot || os.homedir();
  let shared;

  try {
    const requestedSessionId = Object.prototype.hasOwnProperty.call(options, 'engineSessionId')
      ? String(options.engineSessionId || '')
      : opencodeActiveSessionId;

    shared = await ensureOpenCodeSession(cwd, requestedSessionId);
  } catch (error) {
    send('chat:complete', {
      ok: false,
      agent: 'opencode',
      error: error.message,
      text: ''
    });
    return;
  }

  const { sessionId } = shared;
  opencodeActiveSessionId = sessionId;
  startOpenCodeSync(sessionId);

  send('chat:session', { agent: 'opencode', sessionId });
  send('chat:status', {
    status: 'running',
    agent: 'opencode',
    destination: 'OpenCode',
    cwd,
    sessionId
  });

  send('terminal:data', {
    raw: '\r\n[TermBridge] OpenCode prompt queued in shared session ' + sessionId + '\r\n',
    agent: 'opencode',
    source: 'chat-runner'
  });

  let before = { session: null, messages: [] };
  try {
    before = await readOpenCodeSessionSnapshot(sessionId, 12);
  } catch {}

  const beforeIds = new Set(before.messages.map(openCodeMessageId).filter(Boolean));
  const beforeIdle = Number(before.session?.time?.idle || 0) || 0;
  const sendStartedAt = Date.now();

  const body = {
    parts: [{ type: 'text', text: String(prompt || '') }]
  };

  let activeModel = String(options.model || '').trim();
  let activeAgent = String(options.subagent || '').trim();

  if (!activeModel || !activeAgent) {
    try {
      const latest = before.messages.find((item) => openCodeMessageRole(item) === 'assistant') ||
        before.messages.find((item) => item?.info) ||
        before.session;
      const selected = openCodeSelectionFrom(latest);
      if (!activeModel) activeModel = selected.model;
      if (!activeAgent) activeAgent = selected.agent;
    } catch {}
  }

  const model = openCodeModelObject(activeModel);
  if (model) body.model = model;
  if (activeAgent) body.agent = activeAgent;

  opencodeController = new AbortController();

  let streamedText = '';
  let lastTextChangeAt = Date.now();
  let lastCandidate = null;

  try {
    await sendOpenCodePrompt(sessionId, body, opencodeController.signal);

    const deadline = Date.now() + 15 * 60 * 1000;

    while (Date.now() < deadline) {
      if (opencodeController.signal.aborted) {
        throw Object.assign(new Error('OpenCode request stopped.'), { name: 'AbortError' });
      }

      let snapshot;
      try {
        snapshot = await readOpenCodeSessionSnapshot(sessionId, 20);
      } catch (error) {
        if (opencodeController.signal.aborted) throw error;
        await sleep(500);
        continue;
      }

      if (snapshot.session) syncOpenCodeMessageState(sessionId, snapshot.session);

      const assistantMessages = snapshot.messages.filter(
        (item) => openCodeMessageRole(item) === 'assistant'
      );

      const candidate =
        assistantMessages.find((item) => {
          const id = openCodeMessageId(item);
          return id && !beforeIds.has(id);
        }) ||
        assistantMessages.find((item) => openCodeCompletedAt(item) >= sendStartedAt - 1500) ||
        assistantMessages[0] ||
        null;

      if (candidate) {
        lastCandidate = candidate;
        syncOpenCodeMessageState(sessionId, candidate);
        const text = extractOpenCodeMessageText(candidate).trim();

        if (text && text !== streamedText) {
          const delta = text.startsWith(streamedText)
            ? text.slice(streamedText.length)
            : text;
          streamedText = text;
          lastTextChangeAt = Date.now();
          if (delta) send('chat:stream', { agent: 'opencode', text: delta });
        }
      }

      const idle = Number(snapshot.session?.time?.idle || 0) || 0;
      const newIdle = idle && idle !== beforeIdle && idle >= sendStartedAt - 1500;
      const outcome = String(snapshot.session?.outcome || '').toLowerCase();
      const assistantCompleted = Boolean(lastCandidate && openCodeCompletedAt(lastCandidate));
      const textStable = streamedText && (Date.now() - lastTextChangeAt > 900);

      if (
        newIdle ||
        (assistantCompleted && textStable) ||
        (outcome && outcome !== 'running' && outcome !== 'busy' && textStable)
      ) {
        if (outcome === 'failed') {
          const errorText = String(
            snapshot.session?.error?.message ||
            snapshot.session?.error ||
            'OpenCode reported a failed run.'
          );
          throw new Error(errorText);
        }

        const finalText = streamedText || extractOpenCodeMessageText(lastCandidate).trim();
        send('chat:complete', {
          ok: Boolean(finalText),
          agent: 'opencode',
          code: 0,
          sessionId,
          error: finalText ? '' : 'OpenCode finished but returned no visible reply.',
          text: finalText
        });

        send('terminal:data', {
          raw: '[TermBridge] OpenCode turn completed.\r\n',
          agent: 'opencode',
          source: 'chat-runner'
        });
        return;
      }

      await sleep(350);
    }

    const fallbackText = streamedText || extractOpenCodeMessageText(lastCandidate).trim();
    send('chat:complete', {
      ok: Boolean(fallbackText),
      agent: 'opencode',
      sessionId,
      error: fallbackText ? '' : 'OpenCode did not finish before the TermBridge timeout.',
      text: fallbackText
    });
  } catch (error) {
    const aborted = error?.name === 'AbortError';
    send('chat:complete', {
      ok: false,
      agent: 'opencode',
      sessionId,
      error: aborted ? 'OpenCode request stopped.' : String(error?.message || error),
      text: streamedText
    });
  } finally {
    opencodeController = null;
  }
}

function parseHelpCapabilities(text) {
  const commands = [];
  const options = [];
  const lines = String(text || '').split(/\r?\n/);

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    const optionMatch = line.match(/^(-{1,2}[\w-]+(?:,\s*-{1,2}[\w-]+)?)(?:\s+[<\[].*?[>\]])?\s{2,}(.+)$/);
    if (optionMatch) {
      options.push({ name: optionMatch[1], description: optionMatch[2].trim() });
      continue;
    }

    const commandMatch = line.match(/^([a-z][\w:-]{1,30})\s{2,}(.+)$/i);
    if (commandMatch && !commandMatch[1].startsWith('-')) {
      commands.push({ name: commandMatch[1], description: commandMatch[2].trim() });
    }
  }

  const unique = (arr) => {
    const seen = new Set();
    return arr.filter((item) => {
      const key = item.name;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };

  return {
    commands: unique(commands).slice(0, 80),
    options: unique(options).slice(0, 100)
  };
}

async function detectTools() {
  const result = {};
  for (const [id, tool] of Object.entries(TOOLS)) {
    const installed = tool.kind === 'shell' ? true : await commandExists(tool.command);
    let version = '';
    if (installed && tool.kind === 'ai') {
      const v = await execCapture(tool.command, ['--version'], { timeout: 6000 });
      version = (v.stdout || v.stderr).trim().split(/\r?\n/)[0] || 'Installed';
    }
    result[id] = { id, ...tool, installed, version };
  }
  return result;
}

async function codexModelCatalog() {
  if (codexModelCache.value && Date.now() - codexModelCache.at < 5 * 60 * 1000) {
    return codexModelCache.value;
  }

  const value = await new Promise((resolve) => {
    const proc = crossSpawn('codex', ['app-server', '--listen', 'stdio://'], {
      cwd: currentCwd || os.homedir(),
      windowsHide: true,
      shell: false,
      env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' }
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { proc.kill(); } catch {}
      resolve(result);
    };

    const sendRpc = (payload) => {
      try { proc.stdin.write(JSON.stringify(payload) + '\n'); } catch {}
    };

    const handleLine = (line) => {
      const trimmed = String(line || '').trim();
      if (!trimmed) return;

      let msg;
      try { msg = JSON.parse(trimmed); } catch { return; }

      if (msg.id === 1 && msg.result) {
        sendRpc({ method: 'initialized' });
        sendRpc({
          method: 'model/list',
          id: 2,
          params: { limit: 100, includeHidden: false }
        });
        return;
      }

      if (msg.id === 2) {
        const data = Array.isArray(msg?.result?.data) ? msg.result.data : [];
        finish({ ok: true, data, error: '' });
        return;
      }

      if (msg.id === 1 && msg.error) {
        finish({ ok: false, data: [], error: msg.error?.message || 'Codex initialize failed.' });
      }

      if (msg.id === 2 && msg.error) {
        finish({ ok: false, data: [], error: msg.error?.message || 'Codex model list failed.' });
      }
    };

    proc.stdout?.on('data', (chunk) => {
      stdout += String(chunk || '');
      const lines = stdout.split(/\r?\n/);
      stdout = lines.pop() || '';
      for (const line of lines) handleLine(line);
    });

    proc.stderr?.on('data', (chunk) => {
      stderr += String(chunk || '');
      if (stderr.length > 16000) stderr = stderr.slice(-16000);
    });

    proc.on('error', (error) => finish({ ok: false, data: [], error: error.message }));
    proc.on('exit', (code) => {
      if (!settled) finish({
        ok: false,
        data: [],
        error: stderr.trim() || ('Codex app-server exited with code ' + code)
      });
    });

    const timer = setTimeout(
      () => finish({ ok: false, data: [], error: 'Codex model discovery timed out.' }),
      25000
    );

    sendRpc({
      method: 'initialize',
      id: 1,
      params: {
        clientInfo: {
          name: 'termbridge',
          title: 'TermBridge',
          version: app.getVersion()
        }
      }
    });
  });

  if (value.ok) codexModelCache = { at: Date.now(), value };
  return value;
}

function normalizeOpenCodeModel(item) {
  if (!item || typeof item !== 'object') return null;
  const providerID = String(
    item.providerID ||
    item.providerId ||
    item.provider?.id ||
    item.provider ||
    ''
  ).trim();
  const id = String(item.id || item.modelID || item.modelId || '').trim();
  if (!id) return null;

  const ref = providerID ? providerID + '/' + id : id;
  return {
    ref,
    name: String(item.name || item.displayName || ref),
    context: Number(item?.limit?.context || item?.limits?.context || item?.contextWindow || 0) || 0,
    output: Number(item?.limit?.output || item?.limits?.output || item?.maxOutput || 0) || 0,
    capabilities: item.capabilities || item.modalities || null,
    variants: Array.isArray(item.variants) ? item.variants : []
  };
}

function normalizeOpenCodeList(value) {
  const unwrapped = unwrapOpenCode(value);
  if (Array.isArray(unwrapped)) return unwrapped;
  if (Array.isArray(unwrapped?.data)) return unwrapped.data;
  return [];
}

async function discoverCapabilities(agent) {
  const tool = TOOLS[agent];
  if (!tool) return { models: [], agents: [], commands: [], options: [], meta: {} };

  if (tool.kind === 'ai' && !(await commandExists(tool.command))) {
    return {
      models: [],
      agents: [],
      commands: [],
      options: [],
      meta: { installed: false }
    };
  }

  const rootHelp = await execCapture(tool.command, ['--help'], { timeout: 10000 });
  const rootParsed = parseHelpCapabilities(rootHelp.stdout || rootHelp.stderr);
  const commands = [...rootParsed.commands];
  const cliOptions = [...rootParsed.options];

  const rootNames = rootParsed.commands
    .map((item) => item.name)
    .filter((name) => /^[a-z][\w:-]*$/i.test(name))
    .slice(0, 18);

  const nestedResults = await Promise.all(
    rootNames.map(async (name) => {
      const help = await execCapture(tool.command, [name, '--help'], { timeout: 5500 });
      return { name, parsed: parseHelpCapabilities(help.stdout || help.stderr) };
    })
  );

  for (const entry of nestedResults) {
    for (const sub of entry.parsed.commands || []) {
      commands.push({
        name: entry.name + ' ' + sub.name,
        description: sub.description || ('Subcommand of ' + entry.name)
      });
    }
    for (const option of entry.parsed.options || []) {
      cliOptions.push({
        name: entry.name + ' ' + option.name,
        description: option.description || ''
      });
    }
  }

  const unique = (items) => {
    const seen = new Set();
    return items.filter((item) => {
      const key = item?.name || item?.id || item;
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };

  let models = [];
  let agents = [];
  const meta = { installed: true, source: 'runtime' };

  if (agent === 'opencode') {
    try {
      await ensureOpenCodeService(currentCwd || projectRoot || os.homedir());

      const [modelValue, defaultValue, agentValue, commandValue] = await Promise.all([
        openCodeApi('/model', { method: 'GET' }, 10000).catch(() => null),
        openCodeApi('/model/default', { method: 'GET' }, 7000).catch(() => null),
        openCodeApi('/agent', { method: 'GET' }, 7000).catch(() => null),
        openCodeApi('/command', { method: 'GET' }, 7000).catch(() => null)
      ]);

      const modelDetails = normalizeOpenCodeList(modelValue)
        .map(normalizeOpenCodeModel)
        .filter(Boolean);

      models = modelDetails.map((item) => item.ref);

      const defaultModel = normalizeOpenCodeModel(unwrapOpenCode(defaultValue));
      if (defaultModel?.ref) {
        meta.defaultModel = defaultModel.ref;
        if (!models.includes(defaultModel.ref)) models.unshift(defaultModel.ref);
      }

      meta.modelDetails = modelDetails;

      const liveAgents = normalizeOpenCodeList(agentValue)
        .map((item) => String(item?.name || item?.id || '').trim())
        .filter(Boolean);
      agents = liveAgents;

      const liveCommands = normalizeOpenCodeList(commandValue);
      for (const item of liveCommands) {
        const rawName = String(item?.name || item?.command || '').trim();
        if (!rawName) continue;
        commands.push({
          name: rawName.startsWith('/') ? rawName : '/' + rawName,
          description: String(item?.description || item?.title || 'OpenCode command')
        });
      }

      meta.sharedSession = true;
      meta.sessionId = opencodeActiveSessionId || '';
    } catch (error) {
      meta.runtimeError = String(error?.message || error);
    }

    if (!models.length) {
      const result = await execCapture('opencode', ['models'], { timeout: 18000 });
      if (result.ok) {
        models = result.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => /^[^\s]+\/[^\s]+$/.test(line))
          .slice(0, 300);
      }
    }

    if (!agents.length) {
      const result = await execCapture('opencode', ['agent', 'list'], { timeout: 10000 });
      if (result.ok) {
        agents = result.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .map((line) => line.split(/\s{2,}|\t/)[0].trim())
          .filter((line) => /^[\w.-][\w. -]{0,79}$/.test(line))
          .slice(0, 100);
      }
    }

    const authResult = await execCapture('opencode', ['auth', 'list', '--format', 'json'], { timeout: 8000 });
    if (authResult.ok) {
      try {
        const parsedAuth = JSON.parse(authResult.stdout || '[]');
        meta.authenticatedProviders = Array.isArray(parsedAuth) ? parsedAuth.length : undefined;
      } catch {}
    }
  }

  if (agent === 'codex') {
    const [catalog, features] = await Promise.all([
      codexModelCatalog().catch((error) => ({ ok: false, data: [], error: error.message })),
      execCapture('codex', ['features', 'list'], { timeout: 9000 })
    ]);

    if (catalog?.ok) {
      const visible = (catalog.data || []).filter((item) => !item.hidden);
      models = visible.map((item) => String(item.model || item.id || '')).filter(Boolean);
      meta.modelDetails = visible.map((item) => ({
        ref: String(item.model || item.id || ''),
        name: String(item.displayName || item.model || item.id || ''),
        isDefault: Boolean(item.isDefault),
        defaultReasoningEffort: item.defaultReasoningEffort || '',
        supportedReasoningEfforts: Array.isArray(item.supportedReasoningEfforts)
          ? item.supportedReasoningEfforts
          : [],
        inputModalities: Array.isArray(item.inputModalities) ? item.inputModalities : [],
        context: Number(item.contextWindow || item.context_window || item.contextLimit || 0) || 0,
        output: Number(item.maxOutputTokens || item.outputLimit || item.output_limit || 0) || 0
      }));
      meta.defaultModel =
        meta.modelDetails.find((item) => item.isDefault)?.ref ||
        meta.modelDetails[0]?.ref ||
        '';
    } else if (catalog?.error) {
      meta.runtimeError = catalog.error;
    }

    if (features.ok) {
      meta.features = features.stdout.trim().split(/\r?\n/).filter(Boolean).slice(0, 100);
    }
  }

  if (agent === 'claude') {
    const auth = await execCapture('claude', ['auth', 'status'], { timeout: 7000 });
    meta.authStatus = (auth.stdout || auth.stderr || '').trim().slice(0, 1000);
  }

  return {
    models: [...new Set(models.filter(Boolean))],
    agents: [...new Set(agents.filter(Boolean))],
    commands: unique(commands).slice(0, 220),
    options: unique(cliOptions).slice(0, 320),
    meta
  };
}

function safeProjectEntries(root, dir = root, depth = 0, acc = []) {
  if (depth > 6 || acc.length >= 1200) return acc;

  let items = [];
  try {
    items = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }

  const ignored = new Set([
    'node_modules', '.git', '.next', 'dist', 'build', 'release', 'out', 'target',
    'coverage', '.idea', '.cache', '.gradle', '.dart_tool', '.flutter-plugins',
    '.pytest_cache', '__pycache__', '.venv', 'venv', 'Pods', '.turbo',
    '.parcel-cache', '.nuxt', '.output', '.expo', '.angular', '.serverless',
    '.terraform'
  ]);

  items = items
    .filter((item) => !ignored.has(item.name) && item.name !== 'Thumbs.db' && item.name !== '.DS_Store')
    .sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    });

  for (const item of items) {
    if (acc.length >= 1200) break;
    if (item.isSymbolicLink()) continue;

    const full = path.join(dir, item.name);
    const rel = path.relative(root, full);
    acc.push({
      name: item.name,
      rel,
      type: item.isDirectory() ? 'folder' : 'file',
      depth
    });

    if (item.isDirectory()) safeProjectEntries(root, full, depth + 1, acc);
  }

  return acc;
}

function projectInfo(folder = projectRoot) {
  if (!folder || !fs.existsSync(folder)) return null;

  const info = {
    path: folder,
    name: path.basename(folder) || folder,
    entries: safeProjectEntries(folder),
    markers: [],
    package: null
  };

  const markers = [
    'package.json', 'pubspec.yaml', 'requirements.txt', 'pyproject.toml',
    'Cargo.toml', 'go.mod', 'composer.json', 'README.md', 'vite.config.ts',
    'vite.config.js', 'next.config.js', 'next.config.mjs'
  ];
  info.markers = markers.filter((name) => fs.existsSync(path.join(folder, name)));

  const packagePath = path.join(folder, 'package.json');
  if (fs.existsSync(packagePath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
      info.package = {
        name: pkg.name || '',
        version: pkg.version || '',
        scripts: pkg.scripts || {}
      };
    } catch {}
  }

  return info;
}

function statePath(name) {
  return path.join(app.getPath('userData'), name);
}

function loadJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
}

function loadWorkspaceState() {
  const saved = loadJson(statePath('workspace-state.json'), {});
  if (
    saved?.projectRoot &&
    fs.existsSync(saved.projectRoot) &&
    fs.statSync(saved.projectRoot).isDirectory()
  ) {
    projectRoot = saved.projectRoot;
    currentCwd = projectRoot;
  }
}

function saveWorkspaceState() {
  writeJson(statePath('workspace-state.json'), { projectRoot });
}

function stopProjectWatcher() {
  if (projectWatchTimer) clearTimeout(projectWatchTimer);
  projectWatchTimer = null;
  if (projectWatcher) {
    try { projectWatcher.close(); } catch {}
  }
  projectWatcher = null;
}

function startProjectWatcher() {
  stopProjectWatcher();
  if (!projectRoot || !fs.existsSync(projectRoot)) return;

  try {
    projectWatcher = fs.watch(projectRoot, { recursive: true }, () => {
      if (projectWatchTimer) clearTimeout(projectWatchTimer);
      projectWatchTimer = setTimeout(() => {
        if (!projectRoot) return;
        send('project:changed', projectInfo(projectRoot));
      }, 350);
    });
  } catch {
    projectWatcher = null;
  }
}

function chooseSuggestedAgent(tools) {
  for (const id of ['opencode', 'codex', 'claude']) {
    if (tools?.[id]?.installed) return id;
  }
  return 'powershell';
}

function setProjectRoot(folder) {
  projectRoot = folder || null;
  currentCwd = projectRoot || os.homedir();
  saveWorkspaceState();
  stopTerminal();
  stopOpenCodeService();
  startProjectWatcher();
  const project = projectRoot ? projectInfo(projectRoot) : null;
  send('project:changed', project);
  return project;
}

function providerFile() {
  return statePath('providers.json');
}

function providerId() {
  return 'provider_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
}

function normalizeProvider(input = {}) {
  return {
    id: String(input.id || providerId()),
    name: String(input.name || 'Custom Provider').trim(),
    type: ['openai', 'anthropic', 'custom'].includes(input.type) ? input.type : 'openai',
    baseURL: String(input.baseURL || '').trim().replace(/\/+$/, ''),
    modelsPath: String(input.modelsPath || '/models').trim(),
    chatPath: String(input.chatPath || (input.type === 'anthropic' ? '/messages' : '/chat/completions')).trim(),
    secretSource: ['vault', 'env', 'none'].includes(input.secretSource) ? input.secretSource : 'vault',
    secretRef: String(input.secretRef || '').trim(),
    encryptedSecret: String(input.encryptedSecret || ''),
    defaultModel: String(input.defaultModel || '').trim(),
    headers: input.headers && typeof input.headers === 'object' ? input.headers : {},
    bodyTemplate: input.bodyTemplate && typeof input.bodyTemplate === 'object' ? input.bodyTemplate : {},
    responsePath: String(input.responsePath || '').trim(),
    createdAt: Number(input.createdAt || Date.now()),
    updatedAt: Date.now()
  };
}

function loadProvidersRaw() {
  const list = loadJson(providerFile(), []);
  return Array.isArray(list) ? list.map(normalizeProvider) : [];
}

function publicProvider(provider) {
  const { encryptedSecret, ...safe } = provider;
  return {
    ...safe,
    hasSecret: Boolean(encryptedSecret || (safe.secretSource === 'env' && safe.secretRef))
  };
}

function listProviders() {
  return loadProvidersRaw().map(publicProvider);
}

function getProvider(id) {
  return loadProvidersRaw().find((item) => item.id === id) || null;
}

function encryptSecret(value) {
  if (!value) return '';
  if (!safeStorage.isEncryptionAvailable()) return '';
  return safeStorage.encryptString(String(value)).toString('base64');
}

function decryptSecret(value) {
  if (!value || !safeStorage.isEncryptionAvailable()) return '';
  try {
    return safeStorage.decryptString(Buffer.from(value, 'base64'));
  } catch {
    return '';
  }
}

function providerSecret(provider) {
  if (!provider) return '';
  if (provider.secretSource === 'env') {
    return provider.secretRef ? String(process.env[provider.secretRef] || '') : '';
  }
  if (provider.secretSource === 'vault') {
    return decryptSecret(provider.encryptedSecret);
  }
  return '';
}

function saveProvider(input = {}) {
  const providers = loadProvidersRaw();
  const existingIndex = providers.findIndex((item) => item.id === input.id);
  const previous = existingIndex >= 0 ? providers[existingIndex] : {};

  const provider = normalizeProvider({
    ...previous,
    ...input,
    createdAt: previous.createdAt || Date.now()
  });

  if (input.apiKey) {
    provider.encryptedSecret = encryptSecret(input.apiKey);
  } else if (previous.encryptedSecret) {
    provider.encryptedSecret = previous.encryptedSecret;
  }

  if (provider.secretSource !== 'vault') {
    provider.encryptedSecret = '';
  }

  if (existingIndex >= 0) providers[existingIndex] = provider;
  else providers.push(provider);

  writeJson(providerFile(), providers);
  return publicProvider(provider);
}

function deleteProvider(id) {
  const next = loadProvidersRaw().filter((item) => item.id !== id);
  writeJson(providerFile(), next);
  return true;
}

function joinUrl(base, endpoint) {
  if (!base) return endpoint;
  if (/^https?:\/\//i.test(endpoint)) return endpoint;
  return base.replace(/\/+$/, '') + '/' + String(endpoint || '').replace(/^\/+/, '');
}

function providerHeaders(provider, secret) {
  const headers = {
    'Content-Type': 'application/json',
    ...(provider.headers || {})
  };

  if (secret) {
    if (provider.type === 'anthropic') {
      if (!headers['x-api-key'] && !headers['X-Api-Key']) headers['x-api-key'] = secret;
      if (!headers['anthropic-version']) headers['anthropic-version'] = '2023-06-01';
    } else if (!headers.Authorization && !headers.authorization) {
      headers.Authorization = 'Bearer ' + secret;
    }
  }

  return headers;
}

async function fetchJson(url, options = {}, timeoutMs = 30000) {
  const timeoutController = new AbortController();
  const externalSignal = options.signal;
  const timer = setTimeout(() => timeoutController.abort(), timeoutMs);

  let signal = timeoutController.signal;
  if (externalSignal) {
    signal = typeof AbortSignal.any === 'function'
      ? AbortSignal.any([externalSignal, timeoutController.signal])
      : externalSignal;
  }

  try {
    const requestOptions = { ...options };
    delete requestOptions.signal;
    const response = await fetch(url, { ...requestOptions, signal });
    const raw = await response.text();
    let data = null;
    try {
      data = raw ? JSON.parse(raw) : null;
    } catch {
      data = raw;
    }
    if (!response.ok) {
      const message =
        typeof data === 'string'
          ? data.slice(0, 600)
          : data?.error?.message || data?.error || data?.message || response.statusText;
      throw new Error(response.status + ' ' + String(message || response.statusText));
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

function valueAtPath(value, dottedPath) {
  if (!dottedPath) return undefined;
  return String(dottedPath)
    .split('.')
    .filter(Boolean)
    .reduce((current, key) => {
      if (current == null) return undefined;
      const numeric = /^\d+$/.test(key) ? Number(key) : key;
      return current[numeric];
    }, value);
}

function applyTemplate(value, context) {
  if (Array.isArray(value)) return value.map((item) => applyTemplate(item, context));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = applyTemplate(item, context);
    return out;
  }
  if (typeof value !== 'string') return value;

  if (value === '{{model}}') return context.model;
  if (value === '{{messages}}') return context.messages;
  if (value === '{{prompt}}') return context.prompt;

  return value
    .replaceAll('{{model}}', String(context.model || ''))
    .replaceAll('{{prompt}}', String(context.prompt || ''));
}

function extractProviderText(data) {
  if (data == null) return '';
  if (typeof data === 'string') return data;

  const openAI = data?.choices?.[0]?.message?.content ?? data?.choices?.[0]?.text;
  if (typeof openAI === 'string') return openAI;
  if (Array.isArray(openAI)) {
    const text = openAI
      .map((item) => (typeof item === 'string' ? item : item?.text || item?.content || ''))
      .filter(Boolean)
      .join('\n');
    if (text) return text;
  }

  if (Array.isArray(data?.content)) {
    const text = data.content
      .map((item) => (typeof item === 'string' ? item : item?.text || ''))
      .filter(Boolean)
      .join('\n');
    if (text) return text;
  }

  for (const key of ['output_text', 'text', 'message', 'content', 'response', 'result']) {
    const value = data?.[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (value && typeof value === 'object') {
      const nested = extractProviderText(value);
      if (nested) return nested;
    }
  }

  return JSON.stringify(data, null, 2);
}

async function providerModels(id) {
  const provider = getProvider(id);
  if (!provider) throw new Error('Provider not found.');
  if (!provider.baseURL) throw new Error('Base URL is required.');

  const secret = providerSecret(provider);
  if (provider.secretSource !== 'none' && !secret) {
    throw new Error(
      provider.secretSource === 'env'
        ? 'Environment variable "' + provider.secretRef + '" is not set.'
        : 'No saved API key is available for this provider.'
    );
  }

  const endpoint = joinUrl(provider.baseURL, provider.modelsPath || '/models');
  const data = await fetchJson(endpoint, {
    method: 'GET',
    headers: providerHeaders(provider, secret)
  });

  const raw =
    Array.isArray(data) ? data :
    Array.isArray(data?.data) ? data.data :
    Array.isArray(data?.models) ? data.models :
    [];

  return raw
    .map((item) => {
      if (typeof item === 'string') return item;
      return item?.id || item?.name || item?.model || '';
    })
    .filter(Boolean)
    .slice(0, 300);
}

async function providerTest(id) {
  const provider = getProvider(id);
  if (!provider) return { ok: false, error: 'Provider not found.' };

  try {
    const models = await providerModels(id);
    return { ok: true, models, message: models.length ? 'Connection successful.' : 'Connected. No models were returned.' };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

async function runProviderChat(payload = {}) {
  const provider = getProvider(payload.providerId);
  if (!provider) return { ok: false, reason: 'provider-not-found' };

  send('chat:status', { status: 'running', agent: 'provider', providerId: provider.id });
  providerController = new AbortController();

  try {
    const secret = providerSecret(provider);
    if (provider.secretSource !== 'none' && !secret) {
      throw new Error(
        provider.secretSource === 'env'
          ? 'Environment variable "' + provider.secretRef + '" is not set.'
          : 'No API key is saved for this provider.'
      );
    }

    const messages = Array.isArray(payload.messages) ? payload.messages : [];
    const model = String(payload.model || provider.defaultModel || '').trim();

    let body;
    if (provider.type === 'anthropic') {
      const system = messages
        .filter((m) => m.role === 'system')
        .map((m) => m.content)
        .join('\n');
      body = {
        model,
        max_tokens: Number(payload.maxTokens || 4096),
        messages: messages
          .filter((m) => m.role !== 'system')
          .map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content || '') }))
      };
      if (system) body.system = system;
    } else if (provider.type === 'custom' && Object.keys(provider.bodyTemplate || {}).length) {
      const prompt = messages.filter((m) => m.role === 'user').slice(-1)[0]?.content || '';
      body = applyTemplate(provider.bodyTemplate, { model, messages, prompt });
    } else {
      body = { model, messages };
    }

    const url = joinUrl(provider.baseURL, provider.chatPath);
    const data = await fetchJson(
      url,
      {
        method: 'POST',
        headers: providerHeaders(provider, secret),
        body: JSON.stringify(body),
        signal: providerController.signal
      },
      120000
    );

    const configuredResponse = provider.responsePath ? valueAtPath(data, provider.responsePath) : undefined;
    const text = (
      configuredResponse !== undefined
        ? extractProviderText(configuredResponse)
        : extractProviderText(data)
    ).trim();
    send('terminal:data', {
      raw: '[provider] ' + provider.name + ' request completed.\r\n',
      agent: 'provider',
      source: 'provider'
    });
    send('chat:complete', {
      ok: true,
      agent: 'provider',
      providerId: provider.id,
      text: text || 'The provider returned an empty response.'
    });
    providerController = null;
    return { ok: true };
  } catch (error) {
    providerController = null;
    const aborted = error?.name === 'AbortError';
    send('chat:complete', {
      ok: false,
      agent: 'provider',
      providerId: provider.id,
      error: aborted ? 'Request stopped.' : error.message,
      text: ''
    });
    return { ok: false, reason: aborted ? 'Request stopped.' : error.message };
  }
}

function stopTerminal() {
  if (!terminal) return;
  try {
    terminal.kill();
  } catch {}
  terminal = null;
}

function psQuote(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

function buildLaunch(agent, options = {}) {
  const model = options.model ? String(options.model) : '';
  const subagent = options.subagent ? String(options.subagent) : '';
  const sessionId = String(options.engineSessionId || '').trim();

  if (agent === 'cmd') return { shell: 'cmd.exe', args: [], title: 'CMD', initial: '' };
  if (agent === 'powershell') {
    return {
      shell: 'powershell.exe',
      args: ['-NoLogo', '-NoProfile', '-NoExit'],
      title: 'PowerShell',
      initial: ''
    };
  }

  if (agent === 'opencode' && options.opencodeAttachUrl && sessionId) {
    const attachArgs = [
      'attach',
      options.opencodeAttachUrl,
      '--dir',
      options.opencodeDir || currentCwd || os.homedir(),
      '--session',
      sessionId
    ];
    return {
      shell: 'powershell.exe',
      args: ['-NoLogo', '-NoProfile', '-NoExit'],
      title: TOOLS[agent]?.label || agent,
      initial: '& ' + ['opencode', ...attachArgs].map(psQuote).join(' ')
    };
  }

  let command = [];

  if (agent === 'codex') {
    command = ['codex'];
    if (model) command.push('--model', model);
    if (options.effort) {
      command.push('-c', 'model_reasoning_effort="' + options.effort + '"');
    }
    if (sessionId) command.push('resume', sessionId);
  } else if (agent === 'claude') {
    command = ['claude'];
    if (sessionId) command.push('--resume', sessionId);
    if (model) command.push('--model', model);
  } else if (agent === 'opencode') {
    command = ['opencode'];
    if (model) command.push('--model', model);
    if (subagent) command.push('--agent', subagent);
    if (sessionId) command.push('--session', sessionId);
  } else {
    command = ['powershell'];
  }

  return {
    shell: 'powershell.exe',
    args: ['-NoLogo', '-NoProfile', '-NoExit'],
    title: TOOLS[agent]?.label || agent,
    initial: '& ' + command.map(psQuote).join(' ')
  };
}

async function startTerminal(agent = currentAgent, cwd = currentCwd, options = {}) {
  stopTerminal();

  const selectedAgent = agent || 'powershell';
  const selectedCwd = cwd || projectRoot || os.homedir();
  currentAgent = selectedAgent;
  currentCwd = selectedCwd;

  const tool = TOOLS[selectedAgent] || TOOLS.powershell;
  if (tool.kind === 'ai' && !(await commandExists(tool.command))) {
    send('terminal:status', {
      status: 'not-installed',
      agent: selectedAgent,
      cwd: selectedCwd
    });
    return { ok: false, reason: 'not-installed' };
  }

  let effectiveOptions = { ...options };

  if (selectedAgent === 'opencode') {
    try {
      const shared = await ensureOpenCodeSession(
        selectedCwd,
        Object.prototype.hasOwnProperty.call(options, 'engineSessionId')
          ? String(options.engineSessionId || '')
          : opencodeActiveSessionId
      );
      effectiveOptions = {
        ...options,
        engineSessionId: shared.sessionId,
        opencodeAttachUrl: shared.service.url,
        opencodeDir: selectedCwd
      };
      opencodeActiveSessionId = shared.sessionId;
      await configureOpenCodeSession(shared.sessionId, options);
      startOpenCodeSync(shared.sessionId);
      send('chat:session', { agent: 'opencode', sessionId: shared.sessionId });
    } catch (error) {
      send('terminal:status', {
        status: 'error',
        error: error.message,
        agent: selectedAgent,
        cwd: selectedCwd
      });
      return { ok: false, reason: error.message };
    }
  } else {
    stopOpenCodeSync();
  }

  const launch = buildLaunch(selectedAgent, effectiveOptions);
  terminalLaunch = { ...launch, options: effectiveOptions };

  send('terminal:status', {
    status: 'starting',
    agent: selectedAgent,
    cwd: selectedCwd,
    launch,
    sessionId: effectiveOptions.engineSessionId || ''
  });

  let instance;
  try {
    instance = pty.spawn(launch.shell, launch.args, {
      name: 'xterm-256color',
      cols: 120,
      rows: 34,
      cwd: selectedCwd,
      env: {
        ...process.env,
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor'
      }
    });
    terminal = instance;
  } catch (error) {
    send('terminal:status', {
      status: 'error',
      error: error.message,
      agent: selectedAgent,
      cwd: selectedCwd
    });
    return { ok: false, reason: error.message };
  }

  let readySent = false;
  let initialSent = !launch.initial;

  const markReady = () => {
    if (readySent || terminal !== instance) return;
    readySent = true;
    send('terminal:status', {
      status: 'ready',
      agent: selectedAgent,
      cwd: selectedCwd,
      launch,
      sessionId: effectiveOptions.engineSessionId || ''
    });
  };

  instance.onData((raw) => {
    send('terminal:data', { raw, agent: selectedAgent, source: 'terminal' });

    // For AI CLIs, ignore the wrapper PowerShell prompt and only mark ready
    // after the actual CLI command has been sent.
    if (initialSent) markReady();
  });

  instance.onExit(({ exitCode, signal }) => {
    send('terminal:exit', { exitCode, signal, agent: selectedAgent });
    if (terminal === instance) terminal = null;
  });

  if (launch.initial) {
    setTimeout(() => {
      if (terminal === instance) {
        initialSent = true;
        instance.write(launch.initial + '\r');
      }
    }, 220);
  }

  // Some CLIs may wait silently for authentication/input.
  setTimeout(markReady, launch.initial ? 2200 : 700);

  return {
    ok: true,
    agent: selectedAgent,
    cwd: selectedCwd,
    launch,
    status: 'starting',
    sessionId: effectiveOptions.engineSessionId || ''
  };
}

function extractJsonText(obj) {
  const values = [];
  const walk = (value, key = '') => {
    if (value == null) return;
    if (typeof value === 'string') {
      if (
        ['text', 'message', 'content', 'output_text', 'final_output', 'assistant_message', 'result'].includes(key) &&
        value.trim()
      ) values.push(value.trim());
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item) => walk(item, key));
      return;
    }
    if (typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) walk(v, k);
    }
  };
  walk(obj);
  return [...new Set(values)].join('\n');
}

function extractSessionId(value) {
  if (!value || typeof value !== 'object') return '';
  return String(
    value.thread_id ||
    value.sessionID ||
    value.session_id ||
    value.sessionId ||
    value?.part?.sessionID ||
    value?.info?.sessionID ||
    ''
  ).trim();
}

function extractOpenCodeExportText(data) {
  const messages = Array.isArray(data?.messages) ? data.messages : [];
  const assistants = messages.filter((message) => {
    const role = message?.info?.role || message?.role;
    return role === 'assistant';
  });

  for (let i = assistants.length - 1; i >= 0; i--) {
    const message = assistants[i];
    const parts = Array.isArray(message?.parts) ? message.parts : [];
    const texts = parts
      .filter((part) => part?.type === 'text' && !part?.synthetic)
      .map((part) => String(part.text || '').trim())
      .filter(Boolean);
    if (texts.length) return texts.join('\n\n');
  }
  return '';
}

function describeStructuredEvent(agent, event) {
  if (!event || typeof event !== 'object') return '';

  if (agent === 'codex') {
    if (event.type === 'thread.started') return '[Codex] session ' + (event.thread_id || '') + '\r\n';
    if (event.type === 'turn.started') return '[Codex] working…\r\n';
    if (event.type === 'turn.failed') return '[Codex] turn failed: ' + JSON.stringify(event.error || event) + '\r\n';

    const item = event.item;
    if (item?.type === 'command_execution') {
      return '[Codex] command: ' + (item.command || '') + (item.status ? ' [' + item.status + ']' : '') + '\r\n';
    }
    if (item?.type === 'file_change') {
      return '[Codex] file change: ' + JSON.stringify(item, null, 2) + '\r\n';
    }
    if (item?.type === 'mcp_tool_call') {
      return '[Codex] MCP: ' + JSON.stringify(item, null, 2) + '\r\n';
    }
    return '';
  }

  if (agent === 'claude') {
    if (event.type === 'system' && event.subtype === 'init') {
      return '[Claude Code] session ' + (event.session_id || '') +
        (event.model ? ' · ' + event.model : '') + '\r\n';
    }

    if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
      const tools = event.message.content.filter((item) => item?.type === 'tool_use');
      if (tools.length) {
        return tools.map((item) =>
          '[Claude Code] tool: ' + (item.name || 'tool') +
          (item.input?.command ? '\r\n  $ ' + item.input.command : '')
        ).join('\r\n') + '\r\n';
      }
    }

    if (event.type === 'result' && event.is_error) {
      return '[Claude Code] error: ' + String(event.result || event.error || 'Unknown error') + '\r\n';
    }
    return '';
  }

  if (agent === 'opencode') {
    if (event.type === 'step_start') return '[OpenCode] step started\r\n';
    if (event.type === 'tool_use') {
      const part = event.part || {};
      const state = part.state || {};
      const input = state.input || {};
      const label = part.tool || input.description || input.command || 'tool';
      return '[OpenCode] tool: ' + label + '\r\n' +
        (input.command ? '  $ ' + input.command + '\r\n' : '') +
        (state.output ? String(state.output) + '\r\n' : '');
    }
    if (event.type === 'step_finish') {
      return '[OpenCode] step finished\r\n';
    }
    if (event.type === 'error') {
      return '[OpenCode] error: ' + JSON.stringify(event.error || event) + '\r\n';
    }
    return '';
  }

  return '';
}

function extractAssistantEventText(agent, event) {
  if (!event || typeof event !== 'object') return '';

  if (agent === 'codex') {
    if (event.type === 'item.completed' && event.item?.type === 'agent_message') {
      return String(event.item.text || '').trim();
    }
    return '';
  }

  if (agent === 'claude') {
    if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
      return event.message.content
        .filter((item) => item?.type === 'text')
        .map((item) => String(item.text || '').trim())
        .filter(Boolean)
        .join('\n\n');
    }

    if (event.type === 'result' && typeof event.result === 'string' && event.result.trim()) {
      return event.result.trim();
    }

    return '';
  }

  if (agent === 'opencode') {
    if (event.type === 'text' && event.part?.type === 'text' && !event.part?.synthetic) {
      return String(event.part.text || '').trim();
    }
    return '';
  }

  return '';
}

function buildChatCommand(agent, prompt, options = {}) {
  const model = options.model && options.model !== 'Default' ? String(options.model) : '';
  const subagent = options.subagent && options.subagent !== 'Default' ? String(options.subagent) : '';
  const sessionId = String(options.engineSessionId || '').trim();

  if (agent === 'codex') {
    const args = ['exec'];
    if (model) args.push('--model', model);
    if (options.effort && options.effort !== 'default') {
      args.push('-c', 'model_reasoning_effort="' + options.effort + '"');
    }
    args.push('--json');
    if (sessionId) args.push('resume', sessionId);
    args.push(prompt);
    return { command: 'codex', args, format: 'jsonl' };
  }

  if (agent === 'claude') {
    const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose'];
    if (sessionId) args.push('--resume', sessionId);
    if (model) args.push('--model', model);
    return { command: 'claude', args, format: 'jsonl' };
  }

  if (agent === 'opencode') {
    const args = ['run', '--format', 'json'];
    if (sessionId) args.push('--session', sessionId);
    if (model) args.push('--model', model);
    if (subagent) args.push('--agent', subagent);
    args.push(prompt);
    return { command: 'opencode', args, format: 'jsonl' };
  }

  return null;
}

async function runChatPrompt(agent, prompt, options = {}) {
  if (agent === 'opencode') {
    if (!(await commandExists('opencode'))) return { ok: false, reason: 'not-installed' };
    runOpenCodeSharedPrompt(prompt, options);
    return { ok: true, accepted: true, agent: 'opencode', destination: 'OpenCode' };
  }

  const spec = buildChatCommand(agent, prompt, options);
  if (!spec) return { ok: false, reason: 'not-ai' };
  if (!(await commandExists(spec.command))) return { ok: false, reason: 'not-installed' };

  if (chatProcess) {
    try { chatProcess.kill(); } catch {}
    chatProcess = null;
  }

  send('chat:status', {
    status: 'running',
    agent,
    destination: TOOLS[agent]?.label || agent,
    cwd: currentCwd || projectRoot || os.homedir()
  });

  send('terminal:data', {
    raw: '\r\n[TermBridge] Sending message to ' + (TOOLS[agent]?.label || agent) +
      ' in ' + (currentCwd || projectRoot || os.homedir()) + '\r\n',
    agent,
    source: 'chat-runner'
  });

  const proc = crossSpawn(spec.command, spec.args, {
    cwd: currentCwd || projectRoot || os.homedir(),
    windowsHide: true,
    shell: false,
    env: {
      ...process.env,
      TERM: 'dumb',
      NO_COLOR: '1',
      FORCE_COLOR: '0'
    }
  });
  chatProcess = proc;

  let stdoutBuffer = '';
  let stderrBuffer = '';
  let lineBuffer = '';
  const assistantParts = [];
  let detectedSessionId = String(options.engineSessionId || '').trim();
  let completed = false;

  const notifySession = (id) => {
    if (!id || id === detectedSessionId) return;
    detectedSessionId = id;
    send('chat:session', { agent, sessionId: id });
  };

  const consumeJsonLine = (line) => {
    const trimmed = String(line || '').trim();
    if (!trimmed) return;

    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      send('terminal:data', { raw: trimmed + '\r\n', agent, source: 'chat-runner' });
      return;
    }

    const sid = extractSessionId(event);
    if (sid && sid !== detectedSessionId) notifySession(sid);

    const terminalSummary = describeStructuredEvent(agent, event);
    if (terminalSummary) {
      send('terminal:data', { raw: terminalSummary, agent, source: 'chat-runner' });
    }

    const text = extractAssistantEventText(agent, event);
    if (text) {
      assistantParts.push(text);
      send('chat:stream', { agent, text: text + '\n' });
    }
  };

  proc.stdout.on('data', (chunk) => {
    const text = String(chunk || '');
    stdoutBuffer += text;

    if (spec.format === 'jsonl') {
      lineBuffer += text;
      const lines = lineBuffer.split(/\r?\n/);
      lineBuffer = lines.pop() || '';
      for (const line of lines) consumeJsonLine(line);
    }
  });

  proc.stderr.on('data', (chunk) => {
    const text = String(chunk || '');
    stderrBuffer += text;
    send('terminal:data', { raw: text, agent, source: 'chat-runner', isError: true });
  });

  proc.on('error', (error) => {
    if (completed) return;
    completed = true;
    send('chat:complete', {
      ok: false,
      agent,
      error: error.message,
      text: ''
    });
    chatProcess = null;
  });

  proc.on('close', async (code) => {
    if (completed) return;
    completed = true;

    if (spec.format === 'jsonl' && lineBuffer.trim()) {
      consumeJsonLine(lineBuffer);
    }

    let finalText = [...new Set(assistantParts)].join('\n\n').trim();

    if (agent === 'claude' && spec.format === 'json' && stdoutBuffer.trim()) {
      try {
        const parsed = JSON.parse(stdoutBuffer.trim());
        const sid = extractSessionId(parsed);
        if (sid && sid !== detectedSessionId) notifySession(sid);
        finalText = String(parsed.result || extractJsonText(parsed) || '').trim();
      } catch {
        finalText = stdoutBuffer.trim();
      }

      send('terminal:data', {
        raw: '[Claude Code] response completed\r\n',
        agent,
        source: 'chat-runner'
      });
    }

    // OpenCode has had versions where a run succeeds and persists the assistant
    // message but stdout omits the text event. Recover from the session export.
    if (agent === 'opencode' && !finalText && detectedSessionId) {
      const exported = await execCapture(
        'opencode',
        ['session', 'export', detectedSessionId],
        { cwd: currentCwd || projectRoot || os.homedir(), timeout: 20000, maxBuffer: 12 * 1024 * 1024 }
      );
      if (exported.ok && exported.stdout.trim()) {
        try {
          finalText = extractOpenCodeExportText(JSON.parse(exported.stdout.trim())).trim();
          if (finalText) {
            send('terminal:data', {
              raw: '[OpenCode] recovered final reply from session export\r\n',
              agent,
              source: 'chat-runner'
            });
          }
        } catch {}
      }
    }

    if (!finalText && code === 0 && stdoutBuffer.trim() && spec.format !== 'jsonl') {
      finalText = stdoutBuffer.trim();
    }

    const errorText = stderrBuffer.trim();
    send('chat:complete', {
      ok: code === 0 && Boolean(finalText),
      agent,
      code,
      sessionId: detectedSessionId,
      error:
        code !== 0
          ? (errorText || 'The CLI exited with code ' + code + '.')
          : (!finalText ? 'The CLI completed but no assistant reply was returned.' : ''),
      text: finalText
    });

    send('terminal:data', {
      raw: '[TermBridge] ' + (finalText ? 'Reply received.' : 'No reply text received.') + '\r\n',
      agent,
      source: 'chat-runner'
    });

    chatProcess = null;
  });

  return { ok: true, accepted: true, agent, destination: TOOLS[agent]?.label || agent };
}


function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1500,
    height: 920,
    minWidth: 1080,
    minHeight: 680,
    backgroundColor: '#f7f8fa',
    title: 'TermBridge',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) event.preventDefault();
  });

  mainWindow.on('closed', () => {
    stopTerminal();
    mainWindow = null;
  });
}

app.whenReady().then(() => {
  loadWorkspaceState();

  ipcMain.handle('app:state', async () => {
    const tools = await detectTools();
    if (!currentAgent) currentAgent = chooseSuggestedAgent(tools);
    return {
      cwd: currentCwd,
      agent: currentAgent,
      platform: process.platform,
      version: app.getVersion(),
      tools,
      project: projectRoot ? projectInfo(projectRoot) : null,
      providers: listProviders()
    };
  });

  ipcMain.handle('tools:detect', () => detectTools());
  ipcMain.handle('tools:capabilities', (_event, agent) => discoverCapabilities(agent));

  ipcMain.handle('tools:install', async (_event, agent) => {
    const tool = TOOLS[agent];
    if (!tool?.install) return { ok: false, reason: 'No installer is configured for this tool.' };

    if (tool.requiresNpm && !(await commandExists('npm'))) {
      return {
        ok: false,
        reason: 'Node.js/npm is required for this CLI installer. Install Node.js LTS, then retry.'
      };
    }

    stopTerminal();
    if (agent === 'opencode') stopOpenCodeService();

    terminal = pty.spawn(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-Command', tool.install],
      {
        name: 'xterm-256color',
        cols: 120,
        rows: 34,
        cwd: currentCwd || os.homedir(),
        env: { ...process.env, TERM: 'xterm-256color' }
      }
    );

    terminal.onData((raw) => send('terminal:data', { raw, agent: 'setup', source: 'setup' }));
    terminal.onExit(async ({ exitCode }) => {
      send('setup:complete', {
        agent,
        exitCode,
        tools: await detectTools()
      });
      terminal = null;
    });

    return { ok: true };
  });

  ipcMain.handle('folder:pick', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Open project folder',
      properties: ['openDirectory']
    });

    if (result.canceled || !result.filePaths[0]) return null;

    return setProjectRoot(result.filePaths[0]);
  });

  ipcMain.handle('project:refresh', () => (projectRoot ? projectInfo(projectRoot) : null));

  ipcMain.handle('project:close', () => setProjectRoot(null));

  ipcMain.handle('project:open-path', (_event, folder) => {
    try {
      const resolved = path.resolve(String(folder || ''));
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) return null;

      return setProjectRoot(resolved);
    } catch {
      return null;
    }
  });

  ipcMain.handle('agent:start', (_event, payload) =>
    startTerminal(payload?.agent || currentAgent, currentCwd, payload?.options || {})
  );

  ipcMain.handle('chat:send', (_event, payload) =>
    runChatPrompt(
      payload?.agent || currentAgent,
      String(payload?.prompt || ''),
      payload?.options || {}
    )
  );

  ipcMain.handle('chat:provider-send', (_event, payload) => {
    runProviderChat(payload);
    return { ok: true, accepted: true };
  });

  ipcMain.handle('chat:stop', () => {
    if (chatProcess) {
      try { chatProcess.kill(); } catch {}
      chatProcess = null;
    }
    if (providerController) {
      try { providerController.abort(); } catch {}
      providerController = null;
    }
    if (opencodeController) {
      try { opencodeController.abort(); } catch {}
      opencodeController = null;
    }
    if (opencodeService?.url && opencodeActiveSessionId) {
      openCodeApi(
        '/session/' + encodeURIComponent(opencodeActiveSessionId) + '/interrupt?resume=false',
        { method: 'POST' },
        5000
      ).catch(() =>
        openCodeApi(
          '/session/' + encodeURIComponent(opencodeActiveSessionId) + '/abort',
          { method: 'POST' },
          5000
        ).catch(() => {})
      );
    }
    return true;
  });

  ipcMain.handle('terminal:write', async (_event, text) => {
    if (!terminal) {
      const started = await startTerminal(
        currentAgent,
        currentCwd,
        terminalLaunch?.options || {}
      );
      if (!started.ok) return false;
    }
    terminal.write(String(text || ''));
    return true;
  });

  ipcMain.handle('terminal:resize', (_event, size) => {
    if (terminal && Number(size?.cols) > 10 && Number(size?.rows) > 5) {
      try {
        terminal.resize(Number(size.cols), Number(size.rows));
      } catch {}
    }
    return true;
  });

  ipcMain.handle('terminal:restart', () =>
    startTerminal(currentAgent, currentCwd, terminalLaunch?.options || {})
  );

  ipcMain.handle('providers:list', () => listProviders());
  ipcMain.handle('providers:save', (_event, provider) => saveProvider(provider));
  ipcMain.handle('providers:delete', (_event, id) => deleteProvider(id));
  ipcMain.handle('providers:test', (_event, id) => providerTest(id));
  ipcMain.handle('providers:models', async (_event, id) => {
    try {
      return { ok: true, models: await providerModels(id) };
    } catch (error) {
      return { ok: false, error: error.message, models: [] };
    }
  });

  ipcMain.handle('external:open', (_event, url) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return true;
  });

  createWindow();
  startProjectWatcher();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  stopTerminal();
  if (chatProcess) {
    try { chatProcess.kill(); } catch {}
  }
  if (providerController) {
    try { providerController.abort(); } catch {}
  }
  if (opencodeController) {
    try { opencodeController.abort(); } catch {}
  }
  stopOpenCodeService();
  stopProjectWatcher();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
