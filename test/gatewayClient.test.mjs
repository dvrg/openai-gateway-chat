import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  buildHeaders,
  candidateUrls,
  clearPrefixCache,
  fetchModels,
  normalizeBaseUrl,
  parseSseLines,
  streamChatCompletion
} from '../dist/gatewayClient.mjs';

test('normalizeBaseUrl trims slashes and accidental endpoint suffixes', () => {
  assert.equal(
    normalizeBaseUrl('  http://localhost:8317/custom-prefix///  '),
    'http://localhost:8317/custom-prefix'
  );
  assert.equal(
    normalizeBaseUrl('http://localhost:8317/v1/chat/completions/'),
    'http://localhost:8317/v1'
  );
  assert.equal(
    normalizeBaseUrl('https://api.example.com/v1/models'),
    'https://api.example.com/v1'
  );
});

test('candidateUrls handles /v1 and non-/v1 base URLs', () => {
  assert.deepEqual(
    candidateUrls('http://localhost:8317/custom-prefix', 'models'),
    [
      'http://localhost:8317/custom-prefix/v1/models',
      'http://localhost:8317/custom-prefix/models'
    ]
  );

  assert.deepEqual(
    candidateUrls('http://localhost:11434/v1', 'chat/completions'),
    ['http://localhost:11434/v1/chat/completions']
  );

  assert.deepEqual(
    candidateUrls('http://localhost:8317/custom-prefix/chat/completions', 'chat/completions'),
    [
      'http://localhost:8317/custom-prefix/v1/chat/completions',
      'http://localhost:8317/custom-prefix/chat/completions'
    ]
  );
});

test('buildHeaders omits Authorization when apiKey is empty and includes when set', () => {
  const noKey = buildHeaders('   ');
  assert.equal(noKey['Content-Type'], 'application/json');
  assert.equal('Authorization' in noKey, false);

  const withKey = buildHeaders('sk-test-123', { 'X-Custom': 'yes' });
  assert.equal(withKey['Authorization'], 'Bearer sk-test-123');
  assert.equal(withKey['X-Custom'], 'yes');
});

test('parseSseLines handles split frames, reasoning_content, content, and [DONE]', () => {
  const part1 = parseSseLines(
    'data: {"choices":[{"delta":{"reasoning_content":"Think"}}]}\n\ndata: {"choices":[{"delta":{"con',
    ''
  );
  assert.deepEqual(part1.reasoningDeltas, ['Think']);
  assert.deepEqual(part1.contentDeltas, []);
  assert.equal(part1.done, false);

  const part2 = parseSseLines(
    'tent":"Hello "}}]}\n\ndata: {"choices":[{"delta":{"content":"world"}}]}\n\ndata: [DONE]\n',
    part1.remainingBuffer
  );
  assert.deepEqual(part2.contentDeltas, ['Hello ', 'world']);
  assert.equal(part2.done, true);
});

async function startMockServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

test('fetchModels falls back from /v1/models (404) to /models and respects auth headers', async () => {
  clearPrefixCache();
  const seenRequests = [];

  const mock = await startMockServer((req, res) => {
    seenRequests.push({
      url: req.url,
      auth: req.headers['authorization']
    });

    if (req.url === '/custom-prefix/v1/models') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }

    if (req.url === '/custom-prefix/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            { id: 'z-model', owned_by: 'cpamp' },
            { id: 'a-model', owned_by: 'cliproxy' }
          ]
        })
      );
      return;
    }

    res.writeHead(404);
    res.end();
  });

  try {
    const result = await fetchModels({
      baseUrl: `${mock.baseUrl}/custom-prefix`,
      apiKey: 'secret-token'
    });

    assert.equal(
      result.resolvedUrl,
      `${mock.baseUrl}/custom-prefix/models`
    );
    assert.deepEqual(result.models, [
      { id: 'a-model', ownedBy: 'cliproxy' },
      { id: 'z-model', ownedBy: 'cpamp' }
    ]);
    assert.equal(seenRequests[0].auth, 'Bearer secret-token');
    assert.equal(seenRequests[1].auth, 'Bearer secret-token');
  } finally {
    await mock.close();
  }
});

test('streamChatCompletion streams split SSE chunks, handles non-streaming JSON fallback, and omits empty auth', async () => {
  clearPrefixCache();
  const capturedAuth = [];
  const capturedBodies = [];

  const mock = await startMockServer((req, res) => {
    capturedAuth.push(req.headers['authorization'] ?? null);

    let rawBody = '';
    req.on('data', (chunk) => {
      rawBody += chunk.toString('utf8');
    });
    req.on('end', () => {
      const parsed = JSON.parse(rawBody);
      capturedBodies.push(parsed);
      assert.equal('stream_options' in parsed, false);

      if (req.url === '/v1/chat/completions' && parsed.model === 'sse-model') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"reasoning_content":"step1 "}}]}\n\n');
        setTimeout(() => {
          res.write('data: {"choices":[{"delta":{"content":"Hi');
          setTimeout(() => {
            res.write(' there!"}}]}\n\ndata: [DONE]\n\n');
            res.end();
          }, 15);
        }, 15);
        return;
      }

      if (req.url === '/v1/chat/completions' && parsed.model === 'json-model') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  reasoning_content: 'thought',
                  content: 'plain json reply'
                }
              }
            ]
          })
        );
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    });
  });

  try {
    let content = '';
    let reasoning = '';
    const res1 = await streamChatCompletion({
      baseUrl: mock.baseUrl,
      apiKey: '',
      model: 'sse-model',
      messages: [{ role: 'user', content: 'hello' }],
      onReasoning: (r) => {
        reasoning += r;
      },
      onDelta: (d) => {
        content += d;
      }
    });

    assert.equal(reasoning, 'step1 ');
    assert.equal(content, 'Hi there!');
    assert.equal(res1.content, 'Hi there!');
    assert.deepEqual(res1.toolCalls, []);
    assert.equal(capturedAuth[0], null);
    assert.equal('tools' in capturedBodies[0], false);

    let jsonContent = '';
    let jsonReasoning = '';
    await streamChatCompletion({
      baseUrl: mock.baseUrl,
      apiKey: 'key-2',
      model: 'json-model',
      messages: [{ role: 'user', content: 'hello' }],
      onReasoning: (r) => {
        jsonReasoning += r;
      },
      onDelta: (d) => {
        jsonContent += d;
      }
    });

    assert.equal(jsonReasoning, 'thought');
    assert.equal(jsonContent, 'plain json reply');
    assert.equal(capturedAuth[1], 'Bearer key-2');
  } finally {
    await mock.close();
  }
});

test('streamChatCompletion accumulates streamed and JSON tool_calls and forwards tools only when provided', async () => {
  clearPrefixCache();
  const capturedBodies = [];

  const mock = await startMockServer((req, res) => {
    let rawBody = '';
    req.on('data', (chunk) => {
      rawBody += chunk.toString('utf8');
    });
    req.on('end', () => {
      const parsed = JSON.parse(rawBody);
      capturedBodies.push(parsed);

      if (parsed.model === 'sse-tools') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_a","function":{"name":"read_file","arguments":"{\\"pa"}}]}}]}\n\n'
        );
        res.write(
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"th\\":\\"a.ts\\"}"}},{"index":1,"id":"call_b","function":{"name":"write_file","arguments":"{\\"path\\":\\"b.ts\\","}}]}}]}\n\n'
        );
        res.write(
          'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"function":{"name":"write_file","arguments":"\\"content\\":\\"hi\\"}"}}]}}]}\n\n'
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      if (parsed.model === 'json-tools') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_json_1',
                      type: 'function',
                      function: {
                        name: 'list_files',
                        arguments: '{"glob":"src/**"}'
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

      res.writeHead(404);
      res.end();
    });
  });

  const sampleTools = [
    {
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Read a file',
        parameters: { type: 'object', properties: {} }
      }
    }
  ];

  try {
    const sseResult = await streamChatCompletion({
      baseUrl: `${mock.baseUrl}/v1`,
      apiKey: 'k',
      model: 'sse-tools',
      messages: [{ role: 'user', content: 'read and write' }],
      tools: sampleTools,
      onDelta: () => {}
    });

    assert.equal(capturedBodies[0].tools.length, 1);
    assert.equal(capturedBodies[0].tool_choice, 'auto');
    assert.deepEqual(sseResult.toolCalls, [
      {
        id: 'call_a',
        type: 'function',
        function: { name: 'read_file', arguments: '{"path":"a.ts"}' }
      },
      {
        id: 'call_b',
        type: 'function',
        function: {
          name: 'write_file',
          arguments: '{"path":"b.ts","content":"hi"}'
        }
      }
    ]);

    const jsonResult = await streamChatCompletion({
      baseUrl: `${mock.baseUrl}/v1`,
      apiKey: 'k',
      model: 'json-tools',
      messages: [{ role: 'user', content: 'list' }],
      tools: sampleTools,
      onDelta: () => {}
    });

    assert.deepEqual(jsonResult.toolCalls, [
      {
        id: 'call_json_1',
        type: 'function',
        function: { name: 'list_files', arguments: '{"glob":"src/**"}' }
      }
    ]);
  } finally {
    await mock.close();
  }
});

test('streamChatCompletion supports AbortController cancellation', async () => {
  clearPrefixCache();
  const mock = await startMockServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
  });

  const controller = new AbortController();
  let received = '';

  try {
    await assert.rejects(
      () =>
        streamChatCompletion({
          baseUrl: `${mock.baseUrl}/v1`,
          apiKey: '',
          model: 'slow-model',
          messages: [{ role: 'user', content: 'wait' }],
          signal: controller.signal,
          onDelta: (d) => {
            received += d;
            controller.abort();
          }
        }),
      (err) => controller.signal.aborted && err instanceof Error
    );
    assert.equal(received, 'partial');
  } finally {
    await mock.close();
  }
});

test('streamChatCompletion keeps missing-index parallel SSE tool_calls separated by distinct id across chunks', async () => {
  clearPrefixCache();

  const mock = await startMockServer((req, res) => {
    let rawBody = '';
    req.on('data', (chunk) => {
      rawBody += chunk.toString('utf8');
    });
    req.on('end', () => {
      const parsed = JSON.parse(rawBody);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });

      if (parsed.model === 'missing-index-repeated-id') {
        // Interleaved multi-chunk tool_calls with distinct ids and NO index field
        res.write(
          'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_sub_1","function":{"name":"run_subagent","arguments":"{\\"role\\":\\"Security\\","}}]}}]}\n\n'
        );
        res.write(
          'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_sub_2","function":{"name":"run_subagent","arguments":"{\\"role\\":\\"Perf\\","}}]}}]}\n\n'
        );
        res.write(
          'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_sub_1","function":{"arguments":"\\"prompt\\":\\"check auth\\"}"}}]}}]}\n\n'
        );
        res.write(
          'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_sub_2","function":{"arguments":"\\"prompt\\":\\"check io\\"}"}}]}}]}\n\n'
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      if (parsed.model === 'missing-index-sequential-continuation') {
        // First chunk of each tool call has id (no index), follow-up chunk has neither index nor id
        res.write(
          'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_seq_1","function":{"name":"read_file","arguments":"{\\"path\\":"}}]}}]}\n\n'
        );
        res.write(
          'data: {"choices":[{"delta":{"tool_calls":[{"function":{"arguments":"\\"src/a.ts\\"}"}}]}}]}\n\n'
        );
        res.write(
          'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_seq_2","function":{"name":"read_file","arguments":"{\\"path\\":"}}]}}]}\n\n'
        );
        res.write(
          'data: {"choices":[{"delta":{"tool_calls":[{"function":{"arguments":"\\"src/b.ts\\"}"}}]}}]}\n\n'
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  try {
    const interleaved = await streamChatCompletion({
      baseUrl: `${mock.baseUrl}/v1`,
      apiKey: 'k',
      model: 'missing-index-repeated-id',
      messages: [{ role: 'user', content: 'audit' }],
      onDelta: () => {}
    });

    assert.equal(interleaved.toolCalls.length, 2);
    assert.deepEqual(interleaved.toolCalls, [
      {
        id: 'call_sub_1',
        type: 'function',
        function: {
          name: 'run_subagent',
          arguments: '{"role":"Security","prompt":"check auth"}'
        }
      },
      {
        id: 'call_sub_2',
        type: 'function',
        function: {
          name: 'run_subagent',
          arguments: '{"role":"Perf","prompt":"check io"}'
        }
      }
    ]);
    assert.deepEqual(JSON.parse(interleaved.toolCalls[0].function.arguments), {
      role: 'Security',
      prompt: 'check auth'
    });
    assert.deepEqual(JSON.parse(interleaved.toolCalls[1].function.arguments), {
      role: 'Perf',
      prompt: 'check io'
    });

    const sequential = await streamChatCompletion({
      baseUrl: `${mock.baseUrl}/v1`,
      apiKey: 'k',
      model: 'missing-index-sequential-continuation',
      messages: [{ role: 'user', content: 'read both' }],
      onDelta: () => {}
    });

    assert.equal(sequential.toolCalls.length, 2);
    assert.deepEqual(sequential.toolCalls, [
      {
        id: 'call_seq_1',
        type: 'function',
        function: { name: 'read_file', arguments: '{"path":"src/a.ts"}' }
      },
      {
        id: 'call_seq_2',
        type: 'function',
        function: { name: 'read_file', arguments: '{"path":"src/b.ts"}' }
      }
    ]);
  } finally {
    await mock.close();
  }
});

test('streamChatCompletion assigns unique monotonic fallback IDs when tool_calls omit id in the same millisecond', async () => {
  clearPrefixCache();

  const mock = await startMockServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  type: 'function',
                  function: { name: 'list_files', arguments: '{}' }
                }
              ]
            }
          }
        ]
      })
    );
  });

  const originalNow = Date.now;
  Date.now = () => 1_700_000_000_000;

  try {
    const [r1, r2, r3] = await Promise.all([
      streamChatCompletion({
        baseUrl: `${mock.baseUrl}/v1`,
        apiKey: '',
        model: 'no-id-model',
        messages: [{ role: 'user', content: '1' }],
        onDelta: () => {}
      }),
      streamChatCompletion({
        baseUrl: `${mock.baseUrl}/v1`,
        apiKey: '',
        model: 'no-id-model',
        messages: [{ role: 'user', content: '2' }],
        onDelta: () => {}
      }),
      streamChatCompletion({
        baseUrl: `${mock.baseUrl}/v1`,
        apiKey: '',
        model: 'no-id-model',
        messages: [{ role: 'user', content: '3' }],
        onDelta: () => {}
      })
    ]);

    const ids = [r1.toolCalls[0].id, r2.toolCalls[0].id, r3.toolCalls[0].id];
    assert.equal(new Set(ids).size, 3);
    for (const id of ids) {
      assert.match(id, /^call_0_1700000000000_\d+$/);
    }
  } finally {
    Date.now = originalNow;
    await mock.close();
  }
});
