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

test('buildHeaders deduplicates extraHeaders case-insensitively', () => {
  const overridden = buildHeaders('sk-default', {
    authorization: 'Custom override-token',
    'content-type': 'application/json; charset=utf-8',
    'X-Trace': 'first',
    'x-trace': 'second'
  });

  assert.equal('Authorization' in overridden, false);
  assert.equal(overridden['authorization'], 'Custom override-token');
  assert.equal('Content-Type' in overridden, false);
  assert.equal(overridden['content-type'], 'application/json; charset=utf-8');
  assert.equal('X-Trace' in overridden, false);
  assert.equal(overridden['x-trace'], 'second');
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

test('parseSseLines extracts errors and assigns distinct fallback indices when tool_calls omit index', () => {
  const parsed = parseSseLines(
    [
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_1","function":{"name":"read_file"}}]}}]}',
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_2","function":{"name":"write_file"}}]}}]}',
      'data: {"error":{"message":"Upstream rate limit","code":429}}',
      'data: {"error":"Plain error string"}',
      ''
    ].join('\n'),
    ''
  );

  assert.deepEqual(parsed.errors, ['Upstream rate limit', 'Plain error string']);
  assert.deepEqual(parsed.toolCallDeltas, [
    { index: 0, id: 'call_1', name: 'read_file', arguments: undefined },
    { index: 1, id: 'call_2', name: 'write_file', arguments: undefined }
  ]);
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

test('streamChatCompletion surfaces SSE error frames, JSON errors, and rejects HTTP 200 text/html & non-SSE responses', async () => {
  clearPrefixCache();
  const mock = await startMockServer((req, res) => {
    let rawBody = '';
    req.on('data', (chunk) => {
      rawBody += chunk.toString('utf8');
    });
    req.on('end', () => {
      const parsed = JSON.parse(rawBody);

      if (parsed.model === 'sse-error-obj') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
        res.write('data: {"error":{"message":"Quota exceeded on upstream"}}\n\n');
        res.end();
        return;
      }

      if (parsed.model === 'sse-error-serialized') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"error":{"code":502,"detail":"bad gateway"}}\n\n');
        res.end();
        return;
      }

      if (parsed.model === 'json-error-obj') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid API key', type: 'auth_error' } }));
        return;
      }

      if (parsed.model === 'html-proxy-page') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html><body><h1>Sign in to SSO</h1></body></html>');
        return;
      }

      if (parsed.model === 'plain-proxy-error') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('502 Bad Gateway');
        return;
      }

      if (parsed.model === 'no-ct-html-error') {
        res.writeHead(200);
        res.end('<html><body>Proxy error</body></html>');
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  try {
    let partialReceived = '';
    await assert.rejects(
      () =>
        streamChatCompletion({
          baseUrl: `${mock.baseUrl}/v1`,
          apiKey: '',
          model: 'sse-error-obj',
          messages: [{ role: 'user', content: 'hi' }],
          onDelta: (d) => {
            partialReceived += d;
          }
        }),
      /Quota exceeded on upstream/
    );
    assert.equal(partialReceived, 'partial');

    await assert.rejects(
      () =>
        streamChatCompletion({
          baseUrl: `${mock.baseUrl}/v1`,
          apiKey: '',
          model: 'sse-error-serialized',
          messages: [{ role: 'user', content: 'hi' }],
          onDelta: () => {}
        }),
      /"code":502/
    );

    await assert.rejects(
      () =>
        streamChatCompletion({
          baseUrl: `${mock.baseUrl}/v1`,
          apiKey: '',
          model: 'json-error-obj',
          messages: [{ role: 'user', content: 'hi' }],
          onDelta: () => {}
        }),
      /Invalid API key/
    );

    await assert.rejects(
      () =>
        streamChatCompletion({
          baseUrl: `${mock.baseUrl}/v1`,
          apiKey: '',
          model: 'html-proxy-page',
          messages: [{ role: 'user', content: 'hi' }],
          onDelta: () => {}
        }),
      /text\/html.*Sign in to SSO/
    );

    await assert.rejects(
      () =>
        streamChatCompletion({
          baseUrl: `${mock.baseUrl}/v1`,
          apiKey: '',
          model: 'plain-proxy-error',
          messages: [{ role: 'user', content: 'hi' }],
          onDelta: () => {}
        }),
      /text\/plain.*502 Bad Gateway/
    );

    await assert.rejects(
      () =>
        streamChatCompletion({
          baseUrl: `${mock.baseUrl}/v1`,
          apiKey: '',
          model: 'no-ct-html-error',
          messages: [{ role: 'user', content: 'hi' }],
          onDelta: () => {}
        }),
      /non-SSE response without Content-Type.*Proxy error/
    );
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

test('streamChatCompletion keeps omitted-index tool_calls with distinct IDs separate and concatenates identical name chunks before args', async () => {
  clearPrefixCache();
  const mock = await startMockServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    // Distinct IDs without index across separate SSE chunks must not collapse onto index 0
    res.write(
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_first","function":{"name":"foo","arguments":""}}]}}]}\n\n'
    );
    // Identical name chunk before arguments should concatenate ("foo" + "foo" -> "foofoo")
    res.write(
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_first","function":{"name":"foo"}}]}}]}\n\n'
    );
    res.write(
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_first","function":{"arguments":"{\\"a\\":1}"}}]}}]}\n\n'
    );
    // Repeated full name on an argument continuation chunk must still be ignored
    res.write(
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_first","function":{"name":"foofoo","arguments":""}}]}}]}\n\n'
    );
    // Second tool call also omitting index
    res.write(
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_second","function":{"name":"bar","arguments":"{\\"b\\":2}"}}]}}]}\n\n'
    );
    res.write('data: [DONE]\n\n');
    res.end();
  });

  try {
    const res = await streamChatCompletion({
      baseUrl: `${mock.baseUrl}/v1`,
      apiKey: 'k',
      model: 'omitted-index-tools',
      messages: [{ role: 'user', content: 'run tools' }],
      onDelta: () => {}
    });

    assert.deepEqual(res.toolCalls, [
      {
        id: 'call_first',
        type: 'function',
        function: { name: 'foofoo', arguments: '{"a":1}' }
      },
      {
        id: 'call_second',
        type: 'function',
        function: { name: 'bar', arguments: '{"b":2}' }
      }
    ]);
  } finally {
    await mock.close();
  }
});

test('fetchModels enforces timeoutMs and combines with caller AbortSignal', async () => {
  clearPrefixCache();
  const pendingResponses = [];
  const mock = await startMockServer((_req, res) => {
    // Keep socket open without responding until test closes server
    pendingResponses.push(res);
  });

  try {
    await assert.rejects(
      () =>
        fetchModels({
          baseUrl: `${mock.baseUrl}/v1`,
          apiKey: '',
          timeoutMs: 50
        }),
      (err) => err instanceof Error && err.name === 'TimeoutError'
    );

    const callerController = new AbortController();
    setTimeout(() => callerController.abort(), 25);
    await assert.rejects(
      () =>
        fetchModels({
          baseUrl: `${mock.baseUrl}/v1`,
          apiKey: '',
          timeoutMs: 5_000,
          signal: callerController.signal
        }),
      (err) => callerController.signal.aborted && err instanceof Error
    );
  } finally {
    for (const res of pendingResponses) {
      res.socket?.destroy();
      res.destroy();
    }
    await mock.close();
  }
});
