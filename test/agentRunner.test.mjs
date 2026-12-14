import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  classifyToolParallelSafety,
  executeToolBatch,
  runAgentSession
} from '../dist/agentRunner.mjs';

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

const DUMMY_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'run_subagent',
      description: 'Run subagent',
      parameters: { type: 'object', properties: {} }
    }
  }
];

test('classifyToolParallelSafety classifies read-only, write, subagent, and malformed calls', () => {
  assert.equal(classifyToolParallelSafety(makeToolCall('1', 'read_file', { path: 'a.ts' })), true);
  assert.equal(classifyToolParallelSafety(makeToolCall('2', 'list_files', {})), true);
  assert.equal(classifyToolParallelSafety(makeToolCall('3', 'search_files', { query: 'x' })), true);
  assert.equal(classifyToolParallelSafety(makeToolCall('4', 'get_diagnostics', {})), true);

  assert.equal(
    classifyToolParallelSafety(
      makeToolCall('5', 'run_subagent', { role: 'Auditor', prompt: 'Check' })
    ),
    true
  );
  assert.equal(
    classifyToolParallelSafety(
      makeToolCall('6', 'run_subagent', { role: 'Auditor', prompt: 'Check', mode: 'read-only' })
    ),
    true
  );
  assert.equal(
    classifyToolParallelSafety(
      makeToolCall('7', 'run_subagent', { role: 'Editor', prompt: 'Fix', mode: 'write' })
    ),
    false
  );
  assert.equal(classifyToolParallelSafety(makeToolCall('8', 'run_subagent', '{bad json')), false);

  assert.equal(classifyToolParallelSafety(makeToolCall('9', 'write_file', {})), false);
  assert.equal(classifyToolParallelSafety(makeToolCall('10', 'edit_file', {})), false);
  assert.equal(classifyToolParallelSafety(makeToolCall('11', 'delete_file', {})), false);
  assert.equal(classifyToolParallelSafety(makeToolCall('12', 'run_command', {})), false);
  assert.equal(classifyToolParallelSafety(makeToolCall('13', 'unknown_tool', {})), false);
});

test('runAgentSession executes parallel read-only subagents concurrently and preserves tool result order', async () => {
  const controller = new AbortController();
  const messages = [{ role: 'user', content: 'Review the repo' }];

  let inFlight = 0;
  let maxObservedInFlight = 0;
  let turn = 0;
  const delays = { c1: 45, c2: 15, c3: 30 };

  const result = await runAgentSession({
    messages,
    systemPrompt: 'Parent',
    tools: DUMMY_TOOLS,
    model: 'mock-model',
    baseUrl: 'http://localhost',
    apiKey: '',
    maxSteps: 5,
    maxConcurrency: 3,
    signal: controller.signal,
    complete: async ({ messages: reqMessages }) => {
      turn += 1;
      if (turn === 1) {
        return {
          content: '',
          reasoning: '',
          toolCalls: [
            makeToolCall('c1', 'run_subagent', { role: 'Role A', prompt: 'A' }),
            makeToolCall('c2', 'run_subagent', { role: 'Role B', prompt: 'B' }),
            makeToolCall('c3', 'run_subagent', { role: 'Role C', prompt: 'C' })
          ]
        };
      }
      const toolMsgs = reqMessages.filter((m) => m.role === 'tool');
      assert.equal(toolMsgs.length, 3);
      return {
        content: 'Synthesized final answer',
        reasoning: '',
        toolCalls: []
      };
    },
    executeToolCall: async (tc) => {
      inFlight += 1;
      maxObservedInFlight = Math.max(maxObservedInFlight, inFlight);
      await new Promise((r) => setTimeout(r, delays[tc.id] ?? 10));
      inFlight -= 1;
      return {
        role: 'tool',
        tool_call_id: tc.id,
        content: JSON.stringify({ ok: true, id: tc.id })
      };
    }
  });

  assert.equal(maxObservedInFlight, 3);
  assert.equal(result.content, 'Synthesized final answer');
  assert.equal(result.limitReached, false);
  assert.equal(result.stepsRun, 2);

  const toolResults = messages.filter((m) => m.role === 'tool');
  assert.deepEqual(
    toolResults.map((m) => m.tool_call_id),
    ['c1', 'c2', 'c3']
  );
});

test('executeToolBatch enforces maxConcurrency cap and contiguous parallel/sequential ordering', async () => {
  const controller = new AbortController();
  let inFlight = 0;
  let maxObserved = 0;

  const cappedCalls = [
    makeToolCall('a1', 'run_subagent', { role: 'A1', prompt: '1' }),
    makeToolCall('a2', 'run_subagent', { role: 'A2', prompt: '2' }),
    makeToolCall('a3', 'run_subagent', { role: 'A3', prompt: '3' }),
    makeToolCall('a4', 'run_subagent', { role: 'A4', prompt: '4' })
  ];

  const cappedResults = await executeToolBatch(cappedCalls, {
    maxConcurrency: 2,
    signal: controller.signal,
    executeToolCall: async (tc) => {
      inFlight += 1;
      maxObserved = Math.max(maxObserved, inFlight);
      await new Promise((r) => setTimeout(r, 20));
      inFlight -= 1;
      return { role: 'tool', tool_call_id: tc.id, content: tc.id };
    }
  });

  assert.equal(maxObserved, 2);
  assert.deepEqual(
    cappedResults.map((r) => r.tool_call_id),
    ['a1', 'a2', 'a3', 'a4']
  );

  // Contiguous grouping: [read_1, read_2, edit_1, read_3]
  const events = [];
  const mixedCalls = [
    makeToolCall('read_1', 'read_file', { path: '1.ts' }),
    makeToolCall('read_2', 'read_file', { path: '2.ts' }),
    makeToolCall('edit_1', 'edit_file', { path: '1.ts', old_text: 'a', new_text: 'b' }),
    makeToolCall('read_3', 'read_file', { path: '3.ts' })
  ];

  await executeToolBatch(mixedCalls, {
    maxConcurrency: 4,
    signal: controller.signal,
    executeToolCall: async (tc) => {
      events.push(`start:${tc.id}`);
      await new Promise((r) => setTimeout(r, tc.id === 'read_1' ? 25 : 10));
      events.push(`end:${tc.id}`);
      return { role: 'tool', tool_call_id: tc.id, content: tc.id };
    }
  });

  const editStartIdx = events.indexOf('start:edit_1');
  const editEndIdx = events.indexOf('end:edit_1');
  assert.ok(events.indexOf('end:read_1') < editStartIdx);
  assert.ok(events.indexOf('end:read_2') < editStartIdx);
  assert.ok(events.indexOf('start:read_3') > editEndIdx);
});

test('executeToolBatch serializes write-mode subagents', async () => {
  const controller = new AbortController();
  let inFlight = 0;
  let maxObserved = 0;

  await executeToolBatch(
    [
      makeToolCall('w1', 'run_subagent', { role: 'Writer 1', prompt: 'Edit A', mode: 'write' }),
      makeToolCall('w2', 'run_subagent', { role: 'Writer 2', prompt: 'Edit B', mode: 'write' })
    ],
    {
      maxConcurrency: 4,
      signal: controller.signal,
      executeToolCall: async (tc) => {
        inFlight += 1;
        maxObserved = Math.max(maxObserved, inFlight);
        await new Promise((r) => setTimeout(r, 20));
        inFlight -= 1;
        return { role: 'tool', tool_call_id: tc.id, content: 'ok' };
      }
    }
  );

  assert.equal(maxObserved, 1);
});

test('runAgentSession rolls back incomplete tool turn on abort and reports step limit', async () => {
  const controller = new AbortController();
  const messages = [{ role: 'user', content: 'Run tools' }];

  await assert.rejects(
    () =>
      runAgentSession({
        messages,
        systemPrompt: '',
        tools: DUMMY_TOOLS,
        model: 'mock',
        baseUrl: 'http://localhost',
        apiKey: '',
        maxSteps: 5,
        signal: controller.signal,
        complete: async () => ({
          content: '',
          reasoning: '',
          toolCalls: [
            makeToolCall('t1', 'read_file', { path: 'a.ts' }),
            makeToolCall('t2', 'read_file', { path: 'b.ts' })
          ]
        }),
        executeToolCall: async (tc) => {
          if (tc.id === 't1') {
            controller.abort();
            throw new Error('Generation stopped.');
          }
          return { role: 'tool', tool_call_id: tc.id, content: 'ok' };
        }
      }),
    /Generation stopped/
  );

  // No dangling assistant message with unanswered tool_calls
  assert.deepEqual(messages, [{ role: 'user', content: 'Run tools' }]);

  // Step limit reached test
  const limitMessages = [{ role: 'user', content: 'Keep looping' }];
  const limitController = new AbortController();
  const limitRes = await runAgentSession({
    messages: limitMessages,
    systemPrompt: '',
    tools: DUMMY_TOOLS,
    model: 'mock',
    baseUrl: 'http://localhost',
    apiKey: '',
    maxSteps: 2,
    signal: limitController.signal,
    complete: async () => ({
      content: 'Partial progress',
      reasoning: '',
      toolCalls: [makeToolCall('loop_1', 'list_files', {})]
    }),
    executeToolCall: async (tc) => ({
      role: 'tool',
      tool_call_id: tc.id,
      content: '{"ok":true}'
    })
  });

  assert.equal(limitRes.limitReached, true);
  assert.equal(limitRes.stepsRun, 2);
});

test('runAgentSession integrates with HTTP mock OpenAI-compatible gateway', async () => {
  let reqCount = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c.toString('utf8');
    });
    req.on('end', () => {
      reqCount += 1;
      const parsed = JSON.parse(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (reqCount === 1) {
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: null,
                  tool_calls: [
                    makeToolCall('http_sub_1', 'run_subagent', {
                      role: 'HTTP Inspector',
                      prompt: 'Check endpoints'
                    })
                  ]
                }
              }
            ]
          })
        );
        return;
      }

      const toolReply = parsed.messages.find((m) => m.role === 'tool');
      assert.ok(toolReply);
      res.end(
        JSON.stringify({
          choices: [{ message: { content: 'All checks passed.' } }]
        })
      );
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;

  try {
    const messages = [{ role: 'user', content: 'Inspect HTTP' }];
    const result = await runAgentSession({
      messages,
      systemPrompt: 'Coordinator',
      tools: DUMMY_TOOLS,
      model: 'mock-http',
      baseUrl,
      apiKey: '',
      maxSteps: 5,
      signal: new AbortController().signal,
      executeToolCall: async (tc) => ({
        role: 'tool',
        tool_call_id: tc.id,
        content: JSON.stringify({ ok: true, summary: 'Found 2 routes' })
      })
    });

    assert.equal(result.content, 'All checks passed.');
    assert.equal(result.stepsRun, 2);
    assert.equal(reqCount, 2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('executeToolBatch aborts sibling workers on error and waits for all workers to settle', async () => {
  const controller = new AbortController();
  let siblingAborted = false;
  let siblingSettled = false;

  await assert.rejects(
    () =>
      executeToolBatch(
        [
          makeToolCall('p1', 'run_subagent', { role: 'Failer', prompt: 'fail' }),
          makeToolCall('p2', 'run_subagent', { role: 'Sibling', prompt: 'wait' })
        ],
        {
          maxConcurrency: 2,
          signal: controller.signal,
          executeToolCall: async (tc, batchSignal) => {
            if (tc.id === 'p1') {
              await new Promise((r) => setTimeout(r, 10));
              throw new Error('boom');
            }
            await new Promise((resolve) => {
              batchSignal.addEventListener(
                'abort',
                () => {
                  siblingAborted = true;
                  setTimeout(() => {
                    siblingSettled = true;
                    resolve();
                  }, 15);
                },
                { once: true }
              );
            });
            return { role: 'tool', tool_call_id: tc.id, content: 'aborted' };
          }
        }
      ),
    /boom/
  );

  assert.equal(siblingAborted, true);
  assert.equal(siblingSettled, true);
});

test('runAgentSession rolls back when signal aborts during last tool call even if tool returns normally', async () => {
  const controller = new AbortController();
  const messages = [{ role: 'user', content: 'Edit file' }];

  await assert.rejects(
    () =>
      runAgentSession({
        messages,
        systemPrompt: '',
        tools: DUMMY_TOOLS,
        model: 'mock',
        baseUrl: 'http://localhost',
        apiKey: '',
        maxSteps: 5,
        signal: controller.signal,
        complete: async () => ({
          content: '',
          reasoning: '',
          toolCalls: [makeToolCall('only_tool', 'edit_file', {})]
        }),
        executeToolCall: async (tc) => {
          controller.abort();
          return {
            role: 'tool',
            tool_call_id: tc.id,
            content: JSON.stringify({ ok: false, error: 'Rejected by user' })
          };
        }
      }),
    /Generation stopped/
  );

  assert.deepEqual(messages, [{ role: 'user', content: 'Edit file' }]);
});
