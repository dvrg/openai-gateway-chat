import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import Module, { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);

class MockEventEmitter {
  constructor() {
    this.listeners = new Set();
    this.event = (listener) => {
      this.listeners.add(listener);
      return {
        dispose: () => {
          this.listeners.delete(listener);
        }
      };
    };
  }
  fire(value) {
    for (const listener of this.listeners) {
      listener(value);
    }
  }
}

function makeUri(scheme, fsPath) {
  return {
    scheme,
    fsPath,
    path: fsPath,
    toString: () => (scheme === 'file' ? `file://${fsPath}` : `${scheme}:${fsPath}`)
  };
}

function createVscodeHarness({ workspaceRoot, settings }) {
  const registeredProviders = new Map();
  const registeredCommands = new Map();
  const diagnostics = [];
  const warningMessages = [];
  const infoMessages = [];

  const vscodeMock = {
    Uri: {
      file: (p) => makeUri('file', path.resolve(p)),
      parse: (raw) => {
        const idx = raw.indexOf(':');
        const scheme = idx >= 0 ? raw.slice(0, idx) : 'file';
        const rest = idx >= 0 ? raw.slice(idx + 1) : raw;
        return {
          scheme,
          fsPath: rest,
          path: rest,
          toString: () => raw
        };
      },
      joinPath: (base, ...segments) =>
        makeUri(base.scheme || 'file', path.join(base.fsPath, ...segments))
    },
    EventEmitter: MockEventEmitter,
    ConfigurationTarget: {
      Global: 1,
      Workspace: 2,
      WorkspaceFolder: 3
    },
    DiagnosticSeverity: {
      0: 'Error',
      1: 'Warning',
      2: 'Information',
      3: 'Hint',
      Error: 0,
      Warning: 1,
      Information: 2,
      Hint: 3
    },
    env: {
      appName: 'Antigravity Test',
      openExternal: async () => true
    },
    languages: {
      getDiagnostics: () => diagnostics
    },
    commands: {
      registerCommand: (id, handler) => {
        registeredCommands.set(id, handler);
        return { dispose: () => registeredCommands.delete(id) };
      },
      executeCommand: async () => undefined
    },
    window: {
      activeTextEditor: undefined,
      registerWebviewViewProvider: (viewType, provider) => {
        registeredProviders.set(viewType, provider);
        return { dispose: () => registeredProviders.delete(viewType) };
      },
      showInputBox: async () => undefined,
      showInformationMessage: async (msg) => {
        infoMessages.push(msg);
        return undefined;
      },
      showWarningMessage: async (msg, _opts, ...items) => {
        warningMessages.push(msg);
        return items[0];
      },
      showErrorMessage: async () => undefined,
      showSaveDialog: async () => undefined,
      showTextDocument: async () => undefined
    },
    workspace: {
      registerTextDocumentContentProvider: () => ({ dispose: () => {} }),
      workspaceFolders: workspaceRoot
        ? [{ name: path.basename(workspaceRoot), uri: makeUri('file', workspaceRoot) }]
        : [],
      asRelativePath: (uri) => {
        if (!workspaceRoot) {
          return uri.fsPath;
        }
        return path.relative(workspaceRoot, uri.fsPath);
      },
      getConfiguration: () => ({
        get: (key, fallback) =>
          Object.hasOwn(settings, key) ? settings[key] : fallback,
        update: async (key, value) => {
          settings[key] = value;
        }
      }),
      findFiles: async () => [],
      openTextDocument: async (uri) => ({
        uri,
        getText: () => ''
      }),
      fs: {
        stat: async (uri) => {
          const st = await fs.stat(uri.fsPath);
          return { type: st.isDirectory() ? 2 : 1, size: st.size };
        },
        readFile: async (uri) => fs.readFile(uri.fsPath),
        createDirectory: async (uri) => {
          await fs.mkdir(uri.fsPath, { recursive: true });
        },
        writeFile: async (uri, data) => {
          await fs.writeFile(uri.fsPath, data);
        },
        delete: async (uri) => {
          await fs.rm(uri.fsPath, { recursive: true, force: true });
        }
      }
    }
  };

  return { vscodeMock, registeredProviders, registeredCommands };
}

function loadExtensionWithMock(vscodeMock) {
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'vscode') {
      return vscodeMock;
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const extPath = require.resolve('../dist/extension.js');
    delete require.cache[extPath];
    return require(extPath);
  } finally {
    Module._load = originalLoad;
  }
}

async function createProviderHarness({ workspaceRoot, globalStorageDir, settings }) {
  const { vscodeMock, registeredProviders } = createVscodeHarness({
    workspaceRoot,
    settings
  });
  const ext = loadExtensionWithMock(vscodeMock);
  const secretsMap = new Map();
  const subscriptions = [];

  const context = {
    extensionUri: makeUri('file', process.cwd()),
    globalStorageUri: makeUri('file', globalStorageDir),
    subscriptions,
    secrets: {
      get: async (key) => secretsMap.get(key),
      store: async (key, val) => {
        secretsMap.set(key, val);
      },
      delete: async (key) => {
        secretsMap.delete(key);
      }
    }
  };

  ext.activate(context);
  const provider = registeredProviders.get('aiGatewayChat.sidebar');
  assert.ok(provider, 'ChatViewProvider should be registered');

  const postedMessages = [];
  let onMessageHandler = null;
  let onDisposeHandler = null;

  const webviewView = {
    webview: {
      options: {},
      html: '',
      cspSource: 'vscode-webview://test',
      asWebviewUri: (uri) => uri,
      postMessage: async (msg) => {
        postedMessages.push(msg);
        return true;
      },
      onDidReceiveMessage: (handler) => {
        onMessageHandler = handler;
        return { dispose: () => {} };
      }
    },
    onDidDispose: (handler) => {
      onDisposeHandler = handler;
      return { dispose: () => {} };
    }
  };

  provider.resolveWebviewView(webviewView);

  async function sendToProvider(msg) {
    assert.ok(onMessageHandler, 'onDidReceiveMessage handler should be wired');
    await provider.handleWebviewMessage(msg);
  }

  function fireToProvider(msg) {
    assert.ok(onMessageHandler, 'onDidReceiveMessage handler should be wired');
    onMessageHandler(msg);
  }

  async function waitForMessage(predicate, timeoutMs = 4000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const found = postedMessages.find(predicate);
      if (found) {
        return found;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(
      `Timed out waiting for posted message. Seen: ${JSON.stringify(postedMessages.map((m) => m.type))}`
    );
  }

  return {
    provider,
    postedMessages,
    sendToProvider,
    fireToProvider,
    waitForMessage,
    dispose: () => onDisposeHandler?.()
  };
}

async function startServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

function validateStrictOpenAiHistory(messages) {
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      const expectedIds = msg.tool_calls.map((tc) => tc.id);
      const seenIds = new Set();
      let j = i + 1;
      while (j < messages.length && messages[j].role === 'tool') {
        seenIds.add(messages[j].tool_call_id);
        j += 1;
      }
      for (const id of expectedIds) {
        if (!seenIds.has(id)) {
          return `Dangling tool_call_id: ${id}`;
        }
      }
    }
  }
  return null;
}

test('#2: mid-tool-batch abort fills synthetic tool responses for remaining calls and allows follow-up turn', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-gw-provider-2-'));
  const workspaceRoot = path.join(tmpDir, 'ws');
  const storageDir = path.join(tmpDir, 'storage');
  await fs.mkdir(workspaceRoot, { recursive: true });
  await fs.writeFile(path.join(workspaceRoot, 'a.txt'), 'hello from a.txt\n', 'utf8');

  const capturedRequests = [];
  let turnIndex = 0;

  const server = await startServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'gpt-4o' }] }));
      return;
    }

    if (req.url === '/v1/chat/completions') {
      let body = '';
      req.on('data', (c) => {
        body += c.toString('utf8');
      });
      req.on('end', () => {
        const parsed = JSON.parse(body);
        capturedRequests.push(parsed);

        const violation = validateStrictOpenAiHistory(parsed.messages);
        if (violation) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: violation } }));
          return;
        }

        turnIndex += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (turnIndex === 1) {
          // Return 3 tool calls: read_file (auto-runs), write_file (waits approval), read_file (unexecuted)
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: '',
                    tool_calls: [
                      {
                        id: 'tc-1',
                        type: 'function',
                        function: {
                          name: 'read_file',
                          arguments: JSON.stringify({ path: 'a.txt' })
                        }
                      },
                      {
                        id: 'tc-2',
                        type: 'function',
                        function: {
                          name: 'write_file',
                          arguments: JSON.stringify({ path: 'b.txt', content: 'hi' })
                        }
                      },
                      {
                        id: 'tc-3',
                        type: 'function',
                        function: {
                          name: 'read_file',
                          arguments: JSON.stringify({ path: 'a.txt' })
                        }
                      }
                    ]
                  }
                }
              ]
            })
          );
          return;
        }

        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: 'Follow-up turn succeeded cleanly.'
                }
              }
            ]
          })
        );
      });
      return;
    }

    res.writeHead(404);
    res.end();
  });

  try {
    const harness = await createProviderHarness({
      workspaceRoot,
      globalStorageDir: storageDir,
      settings: {
        baseUrl: `${server.baseUrl}/v1`,
        defaultModel: 'gpt-4o',
        systemPrompt: 'Test system prompt',
        maxAgentSteps: 10
      }
    });

    await harness.sendToProvider({ type: 'ready' });

    // Start turn 1 without awaiting yet so we can abort mid-batch while tc-2 awaits approval
    const sendPromise = harness.sendToProvider({
      type: 'sendMessage',
      requestId: 'req-1',
      model: 'gpt-4o',
      userContent: 'Read a.txt, write b.txt, then read a.txt',
      userDisplayText: 'Read a.txt, write b.txt, then read a.txt',
      agentMode: true,
      autoApproveEdits: false
    });

    await harness.waitForMessage(
      (m) => m.type === 'toolCallUpdate' && m.toolCallId === 'tc-1' && m.status === 'done'
    );
    await harness.waitForMessage(
      (m) =>
        m.type === 'toolCallUpdate' &&
        m.toolCallId === 'tc-2' &&
        m.status === 'awaiting_approval'
    );

    harness.fireToProvider({ type: 'stopGeneration', requestId: 'req-1' });
    await sendPromise;

    const errMsg = await harness.waitForMessage(
      (m) => m.type === 'streamError' && m.requestId === 'req-1'
    );
    assert.equal(errMsg.aborted, true);

    // Follow-up turn must succeed against the strict OpenAI server (no 400 dangling tool_calls)
    await harness.sendToProvider({
      type: 'sendMessage',
      requestId: 'req-2',
      model: 'gpt-4o',
      userContent: 'Continue after abort',
      userDisplayText: 'Continue after abort',
      agentMode: true,
      autoApproveEdits: false
    });

    await harness.waitForMessage(
      (m) => m.type === 'streamEnd' && m.requestId === 'req-2'
    );

    assert.equal(capturedRequests.length, 2);
    const followUpMessages = capturedRequests[1].messages;
    const assistantMsg = followUpMessages.find(
      (m) => m.role === 'assistant' && Array.isArray(m.tool_calls)
    );
    assert.ok(assistantMsg);
    const toolMsgs = followUpMessages.filter((m) => m.role === 'tool');
    assert.deepEqual(
      toolMsgs.map((m) => m.tool_call_id),
      ['tc-1', 'tc-2', 'tc-3']
    );
    const syntheticTc3 = JSON.parse(toolMsgs[2].content);
    assert.deepEqual(syntheticTc3, { ok: false, error: 'Aborted by user' });
  } finally {
    await server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('#8a: refreshModels prevents slow/stale responses from overwriting newer results', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-gw-provider-8a-'));
  const workspaceRoot = path.join(tmpDir, 'ws');
  const storageDir = path.join(tmpDir, 'storage');
  await fs.mkdir(workspaceRoot, { recursive: true });

  const server = await startServer((req, res) => {
    if (req.url === '/slow/v1/models') {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: [{ id: 'stale-slow-model' }] }));
        }
      }, 120);
      return;
    }

    if (req.url === '/slow-err/v1/models') {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'stale server error' }));
        }
      }, 120);
      return;
    }

    if (req.url === '/fast/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'fresh-fast-model' }] }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  try {
    const harness = await createProviderHarness({
      workspaceRoot,
      globalStorageDir: storageDir,
      settings: {
        baseUrl: `${server.baseUrl}/slow/v1`,
        defaultModel: ''
      }
    });

    const slowReq = harness.sendToProvider({
      type: 'refreshModels',
      baseUrl: `${server.baseUrl}/slow/v1`
    });
    const slowErrReq = harness.sendToProvider({
      type: 'refreshModels',
      baseUrl: `${server.baseUrl}/slow-err/v1`
    });
    const fastReq = harness.sendToProvider({
      type: 'refreshModels',
      baseUrl: `${server.baseUrl}/fast/v1`
    });

    await Promise.all([slowReq, slowErrReq, fastReq]);
    await new Promise((r) => setTimeout(r, 180));

    const modelEvents = harness.postedMessages.filter(
      (m) => m.type === 'modelsLoaded' || m.type === 'modelsError'
    );
    assert.equal(modelEvents.length, 1);
    assert.equal(modelEvents[0].type, 'modelsLoaded');
    assert.deepEqual(
      modelEvents[0].models.map((m) => m.id),
      ['fresh-fast-model']
    );
  } finally {
    await server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('#8b: newChat mid-stream isolates old run catch/finally from corrupting new chat or storage', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-gw-provider-8b-'));
  const workspaceRoot = path.join(tmpDir, 'ws');
  const storageDir = path.join(tmpDir, 'storage');
  await fs.mkdir(workspaceRoot, { recursive: true });

  let firstStreamStarted;
  const waitFirstStreamStarted = new Promise((resolve) => {
    firstStreamStarted = resolve;
  });

  const server = await startServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'gpt-4o' }] }));
      return;
    }

    if (req.url === '/v1/chat/completions') {
      let body = '';
      req.on('data', (c) => {
        body += c.toString('utf8');
      });
      req.on('end', () => {
        const parsed = JSON.parse(body);
        const lastUser = parsed.messages[parsed.messages.length - 1]?.content || '';

        if (lastUser.includes('first slow message')) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write('data: {"choices":[{"delta":{"content":"partial "}}]}\n\n');
          firstStreamStarted();
          // Stay open until client aborts or timeout
          const timer = setTimeout(() => {
            if (!res.writableEnded) {
              res.end();
            }
          }, 500);
          req.on('close', () => clearTimeout(timer));
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'second clean reply' } }]
          })
        );
      });
      return;
    }

    res.writeHead(404);
    res.end();
  });

  try {
    const harness = await createProviderHarness({
      workspaceRoot,
      globalStorageDir: storageDir,
      settings: {
        baseUrl: `${server.baseUrl}/v1`,
        defaultModel: 'gpt-4o'
      }
    });

    await harness.sendToProvider({ type: 'ready' });

    const req1Promise = harness.sendToProvider({
      type: 'sendMessage',
      requestId: 'req-old',
      model: 'gpt-4o',
      userContent: 'first slow message',
      userDisplayText: 'first slow message',
      agentMode: false,
      autoApproveEdits: false
    });

    await waitFirstStreamStarted;
    await harness.waitForMessage(
      (m) => m.type === 'streamDelta' && m.requestId === 'req-old'
    );

    // Trigger newChat while req-old is mid-stream
    await harness.sendToProvider({ type: 'newChat' });
    await req1Promise;

    // Now start a brand new conversation in the fresh session
    await harness.sendToProvider({
      type: 'sendMessage',
      requestId: 'req-new',
      model: 'gpt-4o',
      userContent: 'second clean message',
      userDisplayText: 'second clean message',
      agentMode: false,
      autoApproveEdits: false
    });

    await harness.waitForMessage(
      (m) => m.type === 'streamEnd' && m.requestId === 'req-new'
    );

    // Old request must never have posted streamError after newChat
    const oldErrors = harness.postedMessages.filter(
      (m) => m.type === 'streamError' && m.requestId === 'req-old'
    );
    assert.equal(oldErrors.length, 0);

    // Active session in provider must only hold the new chat
    const { SessionStore } = await import('../dist/sessionStore.mjs');
    const store = new SessionStore(path.join(storageDir, 'chat-history.json'));
    const allSessions = await store.loadAll();
    const newSession = allSessions.find((s) => s.title === 'second clean message');
    assert.ok(newSession);
    assert.deepEqual(
      newSession.apiMessages.map((m) => m.content),
      ['second clean message', 'second clean reply']
    );
    assert.deepEqual(
      newSession.uiMessages.map((m) => m.displayText),
      ['second clean message', 'second clean reply']
    );
  } finally {
    await server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('#8b-delete: deleteSession mid-stream prevents finally from resurrecting deleted session', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-gw-provider-8b-del-'));
  const workspaceRoot = path.join(tmpDir, 'ws');
  const storageDir = path.join(tmpDir, 'storage');
  await fs.mkdir(workspaceRoot, { recursive: true });

  let streamOpened;
  const waitStreamOpened = new Promise((resolve) => {
    streamOpened = resolve;
  });

  const server = await startServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'gpt-4o' }] }));
      return;
    }
    if (req.url === '/v1/chat/completions') {
      req.on('data', () => {});
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"chunk"}}]}\n\n');
        streamOpened();
        const timer = setTimeout(() => {
          if (!res.writableEnded) {
            res.end();
          }
        }, 400);
        req.on('close', () => clearTimeout(timer));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const harness = await createProviderHarness({
      workspaceRoot,
      globalStorageDir: storageDir,
      settings: {
        baseUrl: `${server.baseUrl}/v1`,
        defaultModel: 'gpt-4o'
      }
    });

    await harness.sendToProvider({ type: 'ready' });
    const sendPromise = harness.sendToProvider({
      type: 'sendMessage',
      requestId: 'req-del',
      model: 'gpt-4o',
      userContent: 'to be deleted',
      userDisplayText: 'to be deleted',
      agentMode: false,
      autoApproveEdits: false
    });

    await waitStreamOpened;
    const histMsg = await harness.waitForMessage(
      (m) => m.type === 'historyUpdated' && m.activeSessionId
    );
    await harness.sendToProvider({
      type: 'deleteSession',
      sessionId: histMsg.activeSessionId
    });
    await sendPromise;

    const { SessionStore } = await import('../dist/sessionStore.mjs');
    const store = new SessionStore(path.join(storageDir, 'chat-history.json'));
    assert.deepEqual(await store.listSummaries(), []);
  } finally {
    await server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('#8c: streamError keeps live UI error while keeping persisted uiMessages and apiMessages aligned', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-gw-provider-8c-'));
  const workspaceRoot = path.join(tmpDir, 'ws');
  const storageDir = path.join(tmpDir, 'storage');
  await fs.mkdir(workspaceRoot, { recursive: true });

  let failNext = true;

  const server = await startServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'gpt-4o' }] }));
      return;
    }

    if (req.url === '/v1/chat/completions') {
      let body = '';
      req.on('data', (c) => {
        body += c.toString('utf8');
      });
      req.on('end', () => {
        if (failNext) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Upstream gateway 500' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'Turn succeeded' } }]
          })
        );
      });
      return;
    }

    res.writeHead(404);
    res.end();
  });

  try {
    const harness = await createProviderHarness({
      workspaceRoot,
      globalStorageDir: storageDir,
      settings: {
        baseUrl: `${server.baseUrl}/v1`,
        defaultModel: 'gpt-4o'
      }
    });

    await harness.sendToProvider({ type: 'ready' });

    // Turn 1 fails -> live UI gets streamError, but persisted store must NOT keep desynced empty/broken session
    await harness.sendToProvider({
      type: 'sendMessage',
      requestId: 'req-fail-1',
      model: 'gpt-4o',
      userContent: 'First prompt fails',
      userDisplayText: 'First prompt fails',
      agentMode: false,
      autoApproveEdits: false
    });

    const err1 = await harness.waitForMessage(
      (m) => m.type === 'streamError' && m.requestId === 'req-fail-1'
    );
    assert.match(err1.error, /500/);

    const { SessionStore } = await import('../dist/sessionStore.mjs');
    const store = new SessionStore(path.join(storageDir, 'chat-history.json'));
    assert.deepEqual(await store.listSummaries(), []);

    // Turn 2 succeeds -> persisted store has only Turn 2 (uiMessages & apiMessages aligned)
    failNext = false;
    await harness.sendToProvider({
      type: 'sendMessage',
      requestId: 'req-ok-2',
      model: 'gpt-4o',
      userContent: 'Second prompt succeeds',
      userDisplayText: 'Second prompt succeeds',
      agentMode: false,
      autoApproveEdits: false
    });
    await harness.waitForMessage(
      (m) => m.type === 'streamEnd' && m.requestId === 'req-ok-2'
    );

    // Turn 3 fails -> live UI gets streamError, persisted store keeps only Turn 2 (aligned 2 == 2)
    failNext = true;
    await harness.sendToProvider({
      type: 'sendMessage',
      requestId: 'req-fail-3',
      model: 'gpt-4o',
      userContent: 'Third prompt fails',
      userDisplayText: 'Third prompt fails',
      agentMode: false,
      autoApproveEdits: false
    });
    await harness.waitForMessage(
      (m) => m.type === 'streamError' && m.requestId === 'req-fail-3'
    );

    const saved = await store.loadAll();
    assert.equal(saved.length, 1);
    assert.equal(saved[0].uiMessages.length, 2);
    assert.equal(saved[0].apiMessages.length, 2);
    assert.deepEqual(
      saved[0].uiMessages.map((m) => m.displayText),
      ['Second prompt succeeds', 'Turn succeeded']
    );
    assert.deepEqual(
      saved[0].apiMessages.map((m) => m.content),
      ['Second prompt succeeds', 'Turn succeeded']
    );
  } finally {
    await server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('#16: active_skill XML attribute escaping and slash command edge cases', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-gw-provider-16-'));
  const workspaceRoot = path.join(tmpDir, 'ws');
  const storageDir = path.join(tmpDir, 'storage');
  const skillsDir = path.join(workspaceRoot, '.agents', 'skills');

  await fs.mkdir(path.join(skillsDir, 'test'), { recursive: true });
  await fs.writeFile(
    path.join(skillsDir, 'test', 'SKILL.md'),
    '---\nname: test\ndescription: Test skill\n---\nRun tests carefully.',
    'utf8'
  );

  await fs.mkdir(path.join(skillsDir, 'my-dot-skill'), { recursive: true });
  await fs.writeFile(
    path.join(skillsDir, 'my-dot-skill', 'SKILL.md'),
    '---\nname: my.skill\ndescription: Dotted skill\n---\nFollow dotted skill.',
    'utf8'
  );

  await fs.mkdir(path.join(skillsDir, 'ns-skill'), { recursive: true });
  await fs.writeFile(
    path.join(skillsDir, 'ns-skill', 'SKILL.md'),
    '---\nname: ns:my-skill\ndescription: Namespaced skill\n---\nFollow namespaced skill.',
    'utf8'
  );

  // Directory name contains & and ' to test path escaping as well
  const specialDir = path.join(skillsDir, "xml&'dir");
  await fs.mkdir(specialDir, { recursive: true });
  await fs.writeFile(
    path.join(specialDir, 'SKILL.md'),
    '---\nname: "my.skill\\"v1<tag>&\'end"\ndescription: XML special chars\n---\nEscaped body.',
    'utf8'
  );

  const sentBodies = [];
  const server = await startServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'gpt-4o' }] }));
      return;
    }

    if (req.url === '/v1/chat/completions') {
      let body = '';
      req.on('data', (c) => {
        body += c.toString('utf8');
      });
      req.on('end', () => {
        sentBodies.push(JSON.parse(body));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'ok' } }]
          })
        );
      });
      return;
    }

    res.writeHead(404);
    res.end();
  });

  try {
    const harness = await createProviderHarness({
      workspaceRoot,
      globalStorageDir: storageDir,
      settings: {
        baseUrl: `${server.baseUrl}/v1`,
        defaultModel: 'gpt-4o'
      }
    });

    await harness.sendToProvider({ type: 'ready' });
    const skillsMsg = await harness.waitForMessage((m) => m.type === 'skillsLoaded');
    const specialSkill = skillsMsg.skills.find((s) => s.name.includes('"v1'));
    assert.ok(specialSkill, 'Special-char skill should be discovered');

    const sendAndWait = async (requestId, prompt, skillIds) => {
      await harness.sendToProvider({
        type: 'sendMessage',
        requestId,
        model: 'gpt-4o',
        userContent: prompt,
        userDisplayText: prompt,
        skillIds,
        agentMode: false,
        autoApproveEdits: false
      });
      await harness.waitForMessage(
        (m) => m.type === 'streamEnd' && m.requestId === requestId
      );
      const lastReq = sentBodies[sentBodies.length - 1];
      return lastReq.messages[lastReq.messages.length - 1].content;
    };

    // 1. Prose /test failed in CI today must NOT trigger skill "test"
    const proseContent = await sendAndWait('r1', '/test failed in CI today');
    assert.equal(proseContent, '/test failed in CI today');

    // 2. Unix path /test/file.ts must NOT trigger skill "test"
    const pathContent = await sendAndWait('r2', '/test/file.ts');
    assert.equal(pathContent, '/test/file.ts');

    // 3. Escaped \/test must NOT trigger skill "test"
    const escapedSlashContent = await sendAndWait('r3', '\\/test');
    assert.equal(escapedSlashContent, '\\/test');

    // 4. Dotted skill /my.skill alone matches
    const dotContent = await sendAndWait('r4', '/my.skill');
    assert.match(dotContent, /<active_skill name="my\.skill"/);
    assert.match(dotContent, /Follow dotted skill\./);

    // 5. Namespaced colon skill followed by newline & instructions matches
    const colonContent = await sendAndWait('r5', '/ns:my-skill\nplease review');
    assert.match(colonContent, /<active_skill name="ns:my-skill"/);
    assert.match(colonContent, /Follow namespaced skill\./);

    // 6. Explicit picker selection escapes &, ", ', <, > in name, scope, and path
    const xmlContent = await sendAndWait('r6', 'run it', [specialSkill.id]);
    assert.match(
      xmlContent,
      /<active_skill name="my\.skill&quot;v1&lt;tag&gt;&amp;&apos;end" scope="project" path="[^"]*xml&amp;&apos;dir[^"]*SKILL\.md">/
    );
  } finally {
    await server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
