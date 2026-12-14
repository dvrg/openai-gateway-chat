import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  classifyToolParallelSafety,
  executeToolBatch,
  runAgentSession
} from '../dist/agentRunner.mjs';
import { clearPrefixCache } from '../dist/gatewayClient.mjs';
import { SessionStore } from '../dist/sessionStore.mjs';

function makeToolCall(id, name, argsObj) {
  return {
    id,
    type: 'function',
    function: {
      name,
      arguments: typeof argsObj === 'string' ? argsObj : JSON.stringify(argsObj)
    }
  };
}

const PARENT_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'run_subagent',
      description: 'Run isolated subagent',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read workspace file',
      parameters: { type: 'object', properties: {} }
    }
  }
];

const SUBAGENT_READ_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List files',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read file',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_files',
      description: 'Search files',
      parameters: { type: 'object', properties: {} }
    }
  }
];

function startHttpServer(handler) {
  const openSockets = new Set();
  const server = http.createServer(handler);
  server.on('connection', (socket) => {
    openSockets.add(socket);
    socket.on('close', () => openSockets.delete(socket));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        close: () =>
          new Promise((closeResolve) => {
            for (const socket of openSockets) {
              socket.destroy();
            }
            server.close(() => closeResolve());
          })
      });
    });
  });
}

function writeSseChunk(res, payloadObj) {
  res.write(`data: ${JSON.stringify(payloadObj)}\n\n`);
}

test('stress 1: 24 parallel nested subagents (each running 3 parallel tools) over chunked HTTP SSE', async () => {
  clearPrefixCache();
  let parentHttpRequests = 0;
  let subagentHttpRequests = 0;

  const mock = await startHttpServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString('utf8');
    });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      const isParent = parsed.model === 'parent-model';

      if (isParent) {
        parentHttpRequests += 1;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const toolMsgs = parsed.messages.filter((m) => m.role === 'tool');
        if (toolMsgs.length === 0) {
          const calls = Array.from({ length: 24 }, (_, idx) =>
            makeToolCall(`sub_${idx}`, 'run_subagent', {
              role: `Specialist ${idx}`,
              prompt: `Inspect area ${idx}`
            })
          );
          writeSseChunk(res, {
            choices: [{ delta: { tool_calls: calls.map((c, i) => ({ index: i, ...c })) } }]
          });
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        assert.equal(toolMsgs.length, 24);
        writeSseChunk(res, {
          choices: [{ delta: { content: `Synthesized ${toolMsgs.length} subagent reports.` } }]
        });
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      subagentHttpRequests += 1;
      const roleMatch = /acting as "([^"]+)"/.exec(parsed.messages[0]?.content || '');
      const role = roleMatch ? roleMatch[1] : 'unknown';
      const hasToolReplies = parsed.messages.some((m) => m.role === 'tool');
      const jitterMs = 2 + Math.floor(Math.random() * 12);

      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      setTimeout(() => {
        if (res.writableEnded || res.destroyed) {
          return;
        }
        if (!hasToolReplies) {
          writeSseChunk(res, {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: `${role}_t0`,
                      function: { name: 'list_files', arguments: '{"glob":"src/**"}' }
                    },
                    {
                      index: 1,
                      id: `${role}_t1`,
                      function: { name: 'read_file', arguments: '{"path":"src/index.ts"}' }
                    },
                    {
                      index: 2,
                      id: `${role}_t2`,
                      function: { name: 'search_files', arguments: '{"query":"export"}' }
                    }
                  ]
                }
              }
            ]
          });
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        const nestedToolMsgs = parsed.messages.filter((m) => m.role === 'tool');
        assert.equal(nestedToolMsgs.length, 3);
        writeSseChunk(res, {
          choices: [{ delta: { content: `Summary from ${role} (3 tools)` } }]
        });
        res.write('data: [DONE]\n\n');
        res.end();
      }, jitterMs);
    });
  });

  let parentInFlight = 0;
  let maxParentInFlight = 0;
  let totalNestedTools = 0;

  try {
    const messages = [{ role: 'user', content: 'Audit all 24 modules in parallel' }];
    const result = await runAgentSession({
      messages,
      systemPrompt: 'Parent coordinator',
      tools: PARENT_TOOLS,
      model: 'parent-model',
      baseUrl: mock.baseUrl,
      apiKey: '',
      maxSteps: 5,
      maxConcurrency: 6,
      signal: new AbortController().signal,
      executeToolCall: async (tc, childSignal) => {
        const args = JSON.parse(tc.function.arguments);
        parentInFlight += 1;
        maxParentInFlight = Math.max(maxParentInFlight, parentInFlight);

        try {
          const subMessages = [{ role: 'user', content: args.prompt }];
          const subRes = await runAgentSession({
            messages: subMessages,
            systemPrompt: `You are acting as "${args.role}"`,
            tools: SUBAGENT_READ_TOOLS,
            model: 'subagent-model',
            baseUrl: mock.baseUrl,
            apiKey: '',
            maxSteps: 6,
            maxConcurrency: 3,
            signal: childSignal,
            executeToolCall: async (nestedTc) => {
              await new Promise((r) => setTimeout(r, 2));
              totalNestedTools += 1;
              return {
                role: 'tool',
                tool_call_id: nestedTc.id,
                content: JSON.stringify({ ok: true, tool: nestedTc.function.name })
              };
            }
          });
          assert.equal(subRes.stepsRun, 2);
          return {
            role: 'tool',
            tool_call_id: tc.id,
            content: JSON.stringify({ ok: true, role: args.role, summary: subRes.content })
          };
        } finally {
          parentInFlight -= 1;
        }
      }
    });

    assert.equal(maxParentInFlight, 6);
    assert.equal(parentInFlight, 0);
    assert.equal(parentHttpRequests, 2);
    assert.equal(subagentHttpRequests, 48);
    assert.equal(totalNestedTools, 72);
    assert.equal(result.content, 'Synthesized 24 subagent reports.');

    const toolMsgs = messages.filter((m) => m.role === 'tool');
    assert.equal(toolMsgs.length, 24);
    assert.deepEqual(
      toolMsgs.map((m) => m.tool_call_id),
      Array.from({ length: 24 }, (_, idx) => `sub_${idx}`)
    );
  } finally {
    await mock.close();
  }
});

test('stress 2: interleaved parallel read-only and sequential write subagents preserve barrier isolation', async () => {
  const calls = [
    makeToolCall('r0', 'run_subagent', { role: 'Reader 0', prompt: 'read', mode: 'read-only' }),
    makeToolCall('r1', 'run_subagent', { role: 'Reader 1', prompt: 'read' }),
    makeToolCall('r2', 'run_subagent', { role: 'Reader 2', prompt: 'read', mode: 'read-only' }),
    makeToolCall('w1', 'run_subagent', { role: 'Writer 1', prompt: 'write', mode: 'write' }),
    makeToolCall('r3', 'run_subagent', { role: 'Reader 3', prompt: 'read' }),
    makeToolCall('r4', 'run_subagent', { role: 'Reader 4', prompt: 'read' }),
    makeToolCall('r5', 'run_subagent', { role: 'Reader 5', prompt: 'read' }),
    makeToolCall('r6', 'run_subagent', { role: 'Reader 6', prompt: 'read' }),
    makeToolCall('w2', 'run_subagent', { role: 'Writer 2', prompt: 'write', mode: 'write' }),
    makeToolCall('w3', 'run_subagent', { role: 'Writer 3', prompt: 'write', mode: 'write' }),
    makeToolCall('r7', 'run_subagent', { role: 'Reader 7', prompt: 'read' }),
    makeToolCall('r8', 'run_subagent', { role: 'Reader 8', prompt: 'read' }),
    makeToolCall('r9', 'run_subagent', { role: 'Reader 9', prompt: 'read' }),
    makeToolCall('w4', 'run_subagent', { role: 'Writer 4', prompt: 'write', mode: 'write' }),
    makeToolCall('r10', 'run_subagent', { role: 'Reader 10', prompt: 'read' })
  ];

  let version = 0;
  let totalInFlight = 0;
  let maxReadInFlight = 0;
  let writeOverlapDetected = false;

  const results = await executeToolBatch(calls, {
    maxConcurrency: 4,
    signal: new AbortController().signal,
    executeToolCall: async (tc) => {
      const args = JSON.parse(tc.function.arguments);
      const isWrite = args.mode === 'write';
      totalInFlight += 1;
      if (isWrite) {
        if (totalInFlight !== 1) {
          writeOverlapDetected = true;
        }
        const before = version;
        await new Promise((r) => setTimeout(r, 12));
        version = before + 1;
        totalInFlight -= 1;
        return {
          role: 'tool',
          tool_call_id: tc.id,
          content: JSON.stringify({ mode: 'write', version })
        };
      }

      maxReadInFlight = Math.max(maxReadInFlight, totalInFlight);
      const observedAtStart = version;
      await new Promise((r) => setTimeout(r, 10));
      const observedAtEnd = version;
      totalInFlight -= 1;
      assert.equal(observedAtStart, observedAtEnd);
      return {
        role: 'tool',
        tool_call_id: tc.id,
        content: JSON.stringify({ mode: 'read-only', version: observedAtEnd })
      };
    }
  });

  assert.equal(writeOverlapDetected, false);
  assert.equal(version, 4);
  assert.equal(maxReadInFlight, 4);
  assert.deepEqual(
    results.map((r) => r.tool_call_id),
    calls.map((c) => c.id)
  );

  const parsed = results.map((r) => JSON.parse(r.content));
  // Readers before w1 see 0
  assert.deepEqual(parsed.slice(0, 3).map((p) => p.version), [0, 0, 0]);
  // w1 writes 1; readers r3..r6 see 1
  assert.equal(parsed[3].version, 1);
  assert.deepEqual(parsed.slice(4, 8).map((p) => p.version), [1, 1, 1, 1]);
  // w2 writes 2, w3 writes 3; readers r7..r9 see 3
  assert.equal(parsed[8].version, 2);
  assert.equal(parsed[9].version, 3);
  assert.deepEqual(parsed.slice(10, 13).map((p) => p.version), [3, 3, 3]);
  // w4 writes 4; reader r10 sees 4
  assert.equal(parsed[13].version, 4);
  assert.equal(parsed[14].version, 4);
});

test('stress 3: partial HTTP failures and step limits isolate cleanly, and uncaught batch error aborts and settles all siblings', async () => {
  clearPrefixCache();

  const mock = await startHttpServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString('utf8');
    });
    req.on('end', () => {
      const parsed = JSON.parse(body);

      if (parsed.model === 'fail-500') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'simulated upstream 500' }));
        return;
      }

      if (parsed.model === 'loop-forever') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: 'Still looping',
                  tool_calls: [makeToolCall('loop_t', 'list_files', {})]
                }
              }
            ]
          })
        );
        return;
      }

      if (parsed.model === 'slow-sse') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        writeSseChunk(res, { choices: [{ delta: { content: 'start ' } }] });
        const timer = setTimeout(() => {
          if (!res.writableEnded && !res.destroyed) {
            writeSseChunk(res, { choices: [{ delta: { content: 'end' } }] });
            res.write('data: [DONE]\n\n');
            res.end();
          }
        }, 500);
        req.on('close', () => clearTimeout(timer));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: `ok:${parsed.model}` } }]
        })
      );
    });
  });

  try {
    // Part A: 16 parallel subagents with mixed HTTP 500, step-limit, and healthy runs
    const chaosCalls = Array.from({ length: 16 }, (_, idx) => {
      let model = `healthy-${idx}`;
      if (idx % 4 === 0) {
        model = 'fail-500';
      } else if (idx % 5 === 0) {
        model = 'loop-forever';
      }
      return makeToolCall(`chaos_${idx}`, 'run_subagent', {
        role: `Chaos ${idx}`,
        prompt: 'Run',
        model
      });
    });

    const chaosResults = await executeToolBatch(chaosCalls, {
      maxConcurrency: 5,
      signal: new AbortController().signal,
      executeToolCall: async (tc, signal) => {
        const args = JSON.parse(tc.function.arguments);
        try {
          const res = await runAgentSession({
            messages: [{ role: 'user', content: args.prompt }],
            systemPrompt: 'Subagent',
            tools: SUBAGENT_READ_TOOLS,
            model: args.model,
            baseUrl: mock.baseUrl,
            apiKey: '',
            maxSteps: 3,
            signal,
            executeToolCall: async (nestedTc) => ({
              role: 'tool',
              tool_call_id: nestedTc.id,
              content: '{"ok":true}'
            })
          });
          return {
            role: 'tool',
            tool_call_id: tc.id,
            content: JSON.stringify({
              ok: true,
              limit_reached: res.limitReached,
              summary: res.content
            })
          };
        } catch (err) {
          if (signal.aborted) {
            throw err;
          }
          return {
            role: 'tool',
            tool_call_id: tc.id,
            content: JSON.stringify({
              ok: false,
              error: err instanceof Error ? err.message : String(err)
            })
          };
        }
      }
    });

    assert.equal(chaosResults.length, 16);
    for (let idx = 0; idx < 16; idx += 1) {
      assert.equal(chaosResults[idx].tool_call_id, `chaos_${idx}`);
      const payload = JSON.parse(chaosResults[idx].content);
      if (idx % 4 === 0) {
        assert.equal(payload.ok, false);
        assert.match(payload.error, /HTTP 500/);
      } else if (idx % 5 === 0) {
        assert.equal(payload.ok, true);
        assert.equal(payload.limit_reached, true);
      } else {
        assert.equal(payload.ok, true);
        assert.equal(payload.limit_reached, false);
        assert.equal(payload.summary, `ok:healthy-${idx}`);
      }
    }

    // Part B: Uncaught error in parallel batch aborts siblings and waits for full settlement
    let activeWorkers = 0;
    let siblingSawAbort = false;
    const batchCalls = Array.from({ length: 8 }, (_, idx) =>
      makeToolCall(`uncaught_${idx}`, 'run_subagent', {
        role: `Worker ${idx}`,
        prompt: 'Stream'
      })
    );

    await assert.rejects(
      () =>
        executeToolBatch(batchCalls, {
          maxConcurrency: 4,
          signal: new AbortController().signal,
          executeToolCall: async (tc, batchSignal) => {
            activeWorkers += 1;
            try {
              if (tc.id === 'uncaught_2') {
                await new Promise((r) => setTimeout(r, 20));
                throw new Error('Uncaught worker boom');
              }
              batchSignal.addEventListener(
                'abort',
                () => {
                  siblingSawAbort = true;
                },
                { once: true }
              );
              await runAgentSession({
                messages: [{ role: 'user', content: 'slow stream' }],
                systemPrompt: '',
                tools: SUBAGENT_READ_TOOLS,
                model: 'slow-sse',
                baseUrl: mock.baseUrl,
                apiKey: '',
                maxSteps: 2,
                signal: batchSignal,
                executeToolCall: async (ntc) => ({
                  role: 'tool',
                  tool_call_id: ntc.id,
                  content: '{}'
                })
              });
              return { role: 'tool', tool_call_id: tc.id, content: 'ok' };
            } finally {
              activeWorkers -= 1;
            }
          }
        }),
      /Uncaught worker boom/
    );

    assert.equal(siblingSawAbort, true);
    assert.equal(activeWorkers, 0);
  } finally {
    await mock.close();
  }
});

test('stress 4: mid-flight abort storm during live SSE streams settles all subagents and rolls back parent history', async () => {
  clearPrefixCache();
  let streamingResponses = 0;
  let abortScheduled = false;
  const controller = new AbortController();

  const mock = await startHttpServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString('utf8');
    });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });

      if (parsed.model === 'parent-abort') {
        const calls = Array.from({ length: 12 }, (_, idx) =>
          makeToolCall(`abort_sub_${idx}`, 'run_subagent', {
            role: `StreamSub ${idx}`,
            prompt: `Stream ${idx}`
          })
        );
        writeSseChunk(res, {
          choices: [{ delta: { tool_calls: calls.map((c, i) => ({ index: i, ...c })) } }]
        });
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      streamingResponses += 1;
      writeSseChunk(res, { choices: [{ delta: { content: 'chunk-1 ' } }] });
      if (streamingResponses >= 3 && !abortScheduled) {
        abortScheduled = true;
        setTimeout(() => controller.abort(), 20);
      }
      const timer = setInterval(() => {
        if (!res.writableEnded && !res.destroyed) {
          writeSseChunk(res, { choices: [{ delta: { content: 'chunk-n ' } }] });
        }
      }, 25);
      req.on('close', () => clearInterval(timer));
    });
  });

  const messages = [
    { role: 'user', content: 'Initial turn' },
    { role: 'assistant', content: 'Initial reply' },
    { role: 'user', content: 'Launch 12 subagents and abort mid-flight' }
  ];
  const preTurnLen = messages.length;
  let inFlightSubagents = 0;

  try {
    await assert.rejects(
      () =>
        runAgentSession({
          messages,
          systemPrompt: 'Parent',
          tools: PARENT_TOOLS,
          model: 'parent-abort',
          baseUrl: mock.baseUrl,
          apiKey: '',
          maxSteps: 4,
          maxConcurrency: 4,
          signal: controller.signal,
          executeToolCall: async (tc, childSignal) => {
            inFlightSubagents += 1;
            try {
              await runAgentSession({
                messages: [{ role: 'user', content: 'stream' }],
                systemPrompt: '',
                tools: SUBAGENT_READ_TOOLS,
                model: 'sub-stream',
                baseUrl: mock.baseUrl,
                apiKey: '',
                maxSteps: 2,
                signal: childSignal,
                executeToolCall: async (ntc) => ({
                  role: 'tool',
                  tool_call_id: ntc.id,
                  content: '{}'
                })
              });
              return { role: 'tool', tool_call_id: tc.id, content: 'ok' };
            } finally {
              inFlightSubagents -= 1;
            }
          }
        }),
      (err) => controller.signal.aborted && err instanceof Error
    );

    assert.ok(streamingResponses >= 3);
    assert.equal(inFlightSubagents, 0);
    assert.equal(messages.length, preTurnLen);
  } finally {
    await mock.close();
  }
});

test('stress 5: 40 concurrent SessionStore writes with nested subagent payloads leave clean JSON and zero temp files', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-gw-stress-store-'));
  const filePath = path.join(tempDir, 'chat-history.json');

  try {
    const store = new SessionStore(filePath, 20);

    const buildPayload = (iteration) => ({
      id: `session-${iteration % 5}`,
      title: `Stress Session ${iteration}`,
      model: 'gpt-4o',
      createdAt: 1000 + (iteration % 5),
      updatedAt: 2000 + iteration,
      uiMessages: [
        { role: 'user', displayText: `Prompt ${iteration}` },
        {
          role: 'assistant',
          model: 'gpt-4o',
          displayText: `Result ${iteration}`,
          toolCalls: Array.from({ length: 6 }, (_, sIdx) => ({
            toolCallId: `sub_${sIdx}`,
            name: 'run_subagent',
            summary: `Agent ${sIdx}`,
            argsPreview: '{}',
            status: iteration >= 35 ? 'done' : 'running',
            subagent: {
              role: `Agent ${sIdx}`,
              mode: sIdx % 2 === 0 ? 'read-only' : 'write',
              model: 'gpt-4o',
              prompt: `Task ${sIdx} iter ${iteration}`,
              currentStep: (iteration % 4) + 1,
              maxSteps: 12,
              toolCalls: Array.from({ length: 10 }, (__, cIdx) => ({
                toolCallId: `sub_${sIdx}::c_${cIdx}`,
                name: 'read_file',
                summary: `Read file_${cIdx}.ts`,
                argsPreview: `{"path":"file_${cIdx}.ts"}`,
                status: 'done',
                resultPreview: '100 lines'
              }))
            }
          }))
        }
      ],
      apiMessages: [
        { role: 'user', content: `Prompt ${iteration}` },
        { role: 'assistant', content: `Result ${iteration}` }
      ]
    });

    const summariesList = await Promise.all(
      Array.from({ length: 40 }, (_, i) => store.upsertSession(buildPayload(i)))
    );
    assert.equal(summariesList.length, 40);

    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    assert.equal(Array.isArray(parsed), true);
    assert.equal(parsed.length, 5);

    const loaded = await store.getSession('session-4');
    assert.ok(loaded);
    assert.equal(loaded.uiMessages[1].toolCalls?.length, 6);
    assert.equal(loaded.uiMessages[1].toolCalls?.[0].subagent?.toolCalls.length, 10);

    const dirEntries = await fs.readdir(tempDir);
    assert.deepEqual(dirEntries.sort(), ['chat-history.json', 'sessions']);

    const sessionFiles = await fs.readdir(path.join(tempDir, 'sessions'));
    assert.equal(sessionFiles.length, 5);
    assert.equal(
      sessionFiles.some((name) => name.includes('.tmp')),
      false
    );
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('stress 6: classifyToolParallelSafety and executeToolBatch handle fuzz arguments and extreme concurrency bounds', async () => {
  const fuzzCases = [
    ['', true],
    ['   ', true],
    ['null', false],
    ['[]', false],
    ['{broken', false],
    ['{"mode":123}', false],
    ['{"mode":[]}', false],
    ['{"mode":"WRITE"}', false],
    ['{"mode":"write"}', false],
    ['{"mode":"read-only"}', true],
    ['{"mode":null}', true]
  ];

  for (const [rawArgs, expected] of fuzzCases) {
    assert.equal(
      classifyToolParallelSafety(makeToolCall('fuzz', 'run_subagent', rawArgs)),
      expected,
      `Expected ${expected} for args=${rawArgs}`
    );
  }

  const fiftyCalls = Array.from({ length: 50 }, (_, idx) =>
    makeToolCall(`f_${idx}`, 'run_subagent', { role: `F ${idx}`, prompt: 'check' })
  );

  for (const extremeConcurrency of [-5, 0, Number.NaN, Number.POSITIVE_INFINITY, 999]) {
    const out = await executeToolBatch(fiftyCalls, {
      maxConcurrency: extremeConcurrency,
      signal: new AbortController().signal,
      executeToolCall: async (tc) => ({
        role: 'tool',
        tool_call_id: tc.id,
        content: tc.id
      })
    });
    assert.equal(out.length, 50);
    assert.deepEqual(
      out.map((m) => m.tool_call_id),
      fiftyCalls.map((c) => c.id)
    );
  }
});
