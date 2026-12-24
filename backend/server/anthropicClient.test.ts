import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  isAnthropicConfigured,
  openAnthropicTextStream,
} from './anthropicClient.ts';

async function withMockServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>,
  run: (endpointUrl: string) => Promise<void>
): Promise<void> {
  const server = http.createServer((req, res) => {
    void Promise.resolve(handler(req, res));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  try {
    await run(`http://127.0.0.1:${port}/v1/messages`);
  } finally {
    await new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  }
}

async function readRequestBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks).toString('utf8');
}

test('isAnthropicConfigured treats missing, blank, and "unused" as unconfigured', () => {
  assert.equal(isAnthropicConfigured(undefined), false);
  assert.equal(isAnthropicConfigured(null), false);
  assert.equal(isAnthropicConfigured(''), false);
  assert.equal(isAnthropicConfigured('   '), false);
  assert.equal(isAnthropicConfigured('unused'), false);
  assert.equal(isAnthropicConfigured('  UNUSED  '), false);
  assert.equal(isAnthropicConfigured('sk-ant-valid-123'), true);

  const prev = process.env.ANTHROPIC_API_KEY;
  try {
    delete process.env.ANTHROPIC_API_KEY;
    assert.equal(isAnthropicConfigured(), false);
    process.env.ANTHROPIC_API_KEY = 'unused';
    assert.equal(isAnthropicConfigured(), false);
    process.env.ANTHROPIC_API_KEY = 'sk-ant-env-key';
    assert.equal(isAnthropicConfigured(), true);
    // Explicit undefined override must NOT fall back to process.env
    assert.equal(isAnthropicConfigured(undefined), false);
  } finally {
    if (prev === undefined) {
      delete process.env.ANTHROPIC_API_KEY;
    } else {
      process.env.ANTHROPIC_API_KEY = prev;
    }
  }
});

test('openAnthropicTextStream rejects missing or "unused" API key before calling fetch', async () => {
  let fetchCalled = false;
  const mockFetch: typeof fetch = async () => {
    fetchCalled = true;
    return new Response('', { status: 200 });
  };

  await assert.rejects(
    () =>
      openAnthropicTextStream({
        model: 'claude-haiku-5-5',
        systemInstruction: 'Translate',
        userPrompt: 'Hello',
        apiKey: '',
        fetchImpl: mockFetch,
      }),
    /ANTHROPIC_API_KEY is not configured/
  );
  await assert.rejects(
    () =>
      openAnthropicTextStream({
        model: 'claude-haiku-5-5',
        systemInstruction: 'Translate',
        userPrompt: 'Hello',
        apiKey: 'unused',
        fetchImpl: mockFetch,
      }),
    /ANTHROPIC_API_KEY is not configured/
  );
  assert.equal(fetchCalled, false);
});

test('openAnthropicTextStream sends 2026-10-21 Bearer headers, disables thinking by default, omits forbidden params, handles split Thai/Estonian UTF-8 and CRLF, and filters thinking_delta/ping', async () => {
  let seenHeaders: http.IncomingHttpHeaders = {};
  let seenBody: Record<string, unknown> = {};

  await withMockServer(
    async (req, res) => {
      seenHeaders = req.headers;
      seenBody = JSON.parse(await readRequestBody(req)) as Record<string, unknown>;

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      });

      const sseStream = [
        ': keepalive comment\r\n\r\n',
        'event: message_start\r\ndata: {"type":"message_start","message":{"id":"msg_1"}}\r\n\r\n',
        'event: ping\r\ndata: {"type":"ping"}\r\n\r\n',
        'event: content_block_delta\r\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"internal reasoning"}}\r\n\r\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"สวัสดีจ้า "}}\n\n',
        'event: content_block_delta\r\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Tere õhtust, jõulud ja öö!"}}\r\n\r\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ].join('');

      // Split raw UTF-8 bytes aggressively across 3-byte Thai and 2-byte Estonian chars
      const fullBytes = Buffer.from(sseStream, 'utf8');
      for (let offset = 0; offset < fullBytes.length; offset += 5) {
        res.write(fullBytes.subarray(offset, offset + 5));
        await new Promise((r) => setTimeout(r, 2));
      }
      res.end();
    },
    async (endpointUrl) => {
      const stream = await openAnthropicTextStream({
        model: 'claude-haiku-5-5',
        systemInstruction: 'SYS_PROMPT',
        userPrompt: '[Translate English -> Thai]\nHello evening',
        maxTokens: 1024,
        thinkingMode: 'disabled',
        apiKey: 'sk-ant-test-secret',
        endpointUrl,
      });

      const deltas: string[] = [];
      for await (const delta of stream) {
        deltas.push(delta);
      }

      assert.equal(seenHeaders['anthropic-version'], '2026-10-21');
      assert.equal(seenHeaders.authorization, 'Bearer sk-ant-test-secret');
      assert.equal(seenHeaders['x-api-key'], undefined);
      assert.match(String(seenHeaders['content-type'] ?? ''), /application\/json/);

      assert.equal(seenBody.model, 'claude-haiku-5-5');
      assert.equal(seenBody.max_tokens, 1024);
      assert.equal(seenBody.stream, true);
      assert.equal(seenBody.system, 'SYS_PROMPT');
      assert.deepEqual(seenBody.messages, [
        { role: 'user', content: '[Translate English -> Thai]\nHello evening' },
      ]);
      assert.deepEqual(seenBody.thinking, { type: 'disabled' });
      assert.equal('output_config' in seenBody, false);
      assert.equal('temperature' in seenBody, false);
      assert.equal('top_p' in seenBody, false);
      assert.equal('top_k' in seenBody, false);
      assert.equal('budget_tokens' in seenBody, false);

      assert.deepEqual(deltas, ['สวัสดีจ้า ', 'Tere õhtust, jõulud ja öö!']);
    }
  );
});

test('openAnthropicTextStream sends output_config.effort=low when thinkingMode is adaptive_low', async () => {
  let seenBody: Record<string, unknown> = {};

  await withMockServer(
    async (req, res) => {
      seenBody = JSON.parse(await readRequestBody(req)) as Record<string, unknown>;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"โอเค"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n'
      );
    },
    async (endpointUrl) => {
      const stream = await openAnthropicTextStream({
        model: 'claude-haiku-5-5',
        systemInstruction: 'SYS',
        userPrompt: 'Okay',
        thinkingMode: 'adaptive_low',
        apiKey: 'sk-ant-test',
        endpointUrl,
      });
      const chunks: string[] = [];
      for await (const chunk of stream) {
        chunks.push(chunk);
      }
      assert.deepEqual(chunks, ['โอเค']);
      assert.deepEqual(seenBody.output_config, { effort: 'low' });
      assert.equal('thinking' in seenBody, false);
      assert.equal('temperature' in seenBody, false);
      assert.equal('top_p' in seenBody, false);
      assert.equal('top_k' in seenBody, false);
      assert.equal('budget_tokens' in seenBody, false);
    }
  );
});

test('openAnthropicTextStream formats 401/403/429/529 HTTP errors with Anthropic API prefix', async () => {
  const cases = [
    {
      status: 401,
      type: 'authentication_error',
      message: 'Invalid bearer token',
      pattern: /^Anthropic API \(401 authentication_error\): Invalid bearer token$/,
    },
    {
      status: 403,
      type: 'permission_error',
      message: 'Workspace access denied',
      pattern: /^Anthropic API \(403 permission_error\): Workspace access denied$/,
    },
    {
      status: 429,
      type: 'rate_limit_error',
      message: 'Rate limit exceeded',
      pattern: /^Anthropic API \(429 rate_limit_error\): Rate limit exceeded$/,
    },
    {
      status: 529,
      type: 'overloaded_error',
      message: 'Anthropic is overloaded',
      pattern: /^Anthropic API \(529 overloaded_error\): Anthropic is overloaded$/,
    },
  ];

  let idx = 0;
  await withMockServer(
    (_req, res) => {
      const current = cases[idx++]!;
      res.writeHead(current.status, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          type: 'error',
          error: { type: current.type, message: current.message },
        })
      );
    },
    async (endpointUrl) => {
      for (const expected of cases) {
        await assert.rejects(
          () =>
            openAnthropicTextStream({
              model: 'claude-haiku-5-5',
              systemInstruction: 'SYS',
              userPrompt: 'Hi',
              apiKey: 'sk-ant-test',
              endpointUrl,
            }),
          { message: expected.pattern }
        );
      }
    }
  );
});

test('openAnthropicTextStream throws prefixed error on mid-stream SSE event: error (e.g. 529 overloaded_error)', async () => {
  await withMockServer(
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        'event: message_start\ndata: {"type":"message_start"}\n\n' +
          'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"สวัสดี"}}\n\n' +
          'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n'
      );
      res.end();
    },
    async (endpointUrl) => {
      const stream = await openAnthropicTextStream({
        model: 'claude-haiku-5-5',
        systemInstruction: 'SYS',
        userPrompt: 'Hello',
        apiKey: 'sk-ant-test',
        endpointUrl,
      });

      const received: string[] = [];
      await assert.rejects(
        async () => {
          for await (const delta of stream) {
            received.push(delta);
          }
        },
        { message: /^Anthropic API \(529 overloaded_error\): Overloaded$/ }
      );
      assert.deepEqual(received, ['สวัสดี']);
    }
  );
});

test('openAnthropicTextStream tears down stream cleanly when AbortSignal fires mid-stream', async () => {
  let serverClosed = false;
  let serverRes: http.ServerResponse | null = null;

  await withMockServer(
    (_req, res) => {
      serverRes = res;
      res.on('close', () => {
        serverClosed = true;
      });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"กำลัง"}}\n\n'
      );
      // Keep stream open indefinitely until client aborts
    },
    async (endpointUrl) => {
      const ac = new AbortController();
      const stream = await openAnthropicTextStream({
        model: 'claude-haiku-5-5',
        systemInstruction: 'SYS',
        userPrompt: 'Waiting',
        signal: ac.signal,
        apiKey: 'sk-ant-test',
        endpointUrl,
      });

      const received: string[] = [];
      await assert.rejects(async () => {
        for await (const delta of stream) {
          received.push(delta);
          ac.abort(new Error('Caller aborted mid-stream'));
        }
      }, /Caller aborted mid-stream|abort/i);

      assert.deepEqual(received, ['กำลัง']);
      // Allow socket teardown event to settle
      await new Promise((r) => setTimeout(r, 40));
      serverRes?.end();
      assert.equal(serverClosed, true);
    }
  );
});

test('openAnthropicTextStream enforces the 256 KB SSE line buffer cap', async () => {
  await withMockServer(
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`data: ${'x'.repeat(270 * 1024)}`);
    },
    async (endpointUrl) => {
      const stream = await openAnthropicTextStream({
        model: 'claude-haiku-5-5',
        systemInstruction: 'SYS',
        userPrompt: 'Hi',
        apiKey: 'sk-ant-test',
        endpointUrl,
      });
      await assert.rejects(async () => {
        for await (const _delta of stream) {
          // consume
        }
      }, /Anthropic API \(stream buffer_overflow\)/);
    }
  );
});

function streamResponseFromChunks(
  chunks: readonly string[],
  status = 200,
  statusText = ''
): Response {
  const encoder = new TextEncoder();
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[index];
      index += 1;
      if (chunk === undefined) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(chunk));
    },
  });
  return new Response(body, {
    status,
    statusText,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function makeFetchReturning(response: Response): {
  fetchImpl: typeof fetch;
  calls: Array<{ url: string; init: RequestInit | undefined }>;
} {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fetchImpl = (async (
    input: RequestInfo | URL,
    init?: RequestInit
  ): Promise<Response> => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    calls.push({ url, init });
    return response;
  }) as typeof fetch;
  return { fetchImpl, calls };
}

async function drainAnthropicStream(
  stream: AsyncIterable<string>
): Promise<string[]> {
  const deltas: string[] = [];
  for await (const delta of stream) deltas.push(delta);
  return deltas;
}

test('openAnthropicTextStream parses non-JSON, empty, truncated, and malformed HTTP error bodies', async () => {
  const makeOpen = (
    response: Response,
    signal?: AbortSignal
  ): Promise<AsyncIterable<string>> => {
    const { fetchImpl } = makeFetchReturning(response);
    return openAnthropicTextStream({
      model: 'claude-haiku-5-5',
      systemInstruction: 'SYS',
      userPrompt: 'Hi',
      apiKey: 'sk-ant-test',
      fetchImpl,
      signal,
    });
  };

  await assert.rejects(
    () => makeOpen(new Response('plain upstream error', { status: 502, statusText: 'Bad Gateway' })),
    { message: 'Anthropic API (502): plain upstream error' }
  );
  await assert.rejects(
    () =>
      makeOpen(
        new Response('{"message":"top level message"}', {
          status: 400,
          statusText: 'Bad Request',
        })
      ),
    { message: 'Anthropic API (400): top level message' }
  );
  await assert.rejects(
    () =>
      makeOpen(
        new Response(
          '{"error":{"type":"x","message":123},"message":"fallback message"}',
          { status: 400 }
        )
      ),
    { message: 'Anthropic API (400 x): fallback message' }
  );
  await assert.rejects(
    () =>
      makeOpen(
        new Response('{"error":{"type":"weird_type","message":"weird detail"}}', {
          status: 418,
        })
      ),
    { message: 'Anthropic API (418 weird_type): weird detail' }
  );
  await assert.rejects(
    () => makeOpen(new Response('{"error":{"type":"t"}}', { status: 400 })),
    { message: 'Anthropic API (400 t): {"error":{"type":"t"}}' }
  );
  await assert.rejects(
    () => makeOpen(new Response('', { status: 503, statusText: 'Service Unavailable' })),
    { message: 'Anthropic API (503): Service Unavailable' }
  );
  await assert.rejects(
    () => makeOpen(new Response('', { status: 503, statusText: '' })),
    { message: 'Anthropic API (503): Request failed' }
  );

  const longBody = 'z'.repeat(5000);
  await assert.rejects(
    () => makeOpen(new Response(longBody, { status: 500 })),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(
        err.message,
        `Anthropic API (500): ${'z'.repeat(4096)}`
      );
      return true;
    }
  );

  const unreadable = new Response(null, {
    status: 503,
    statusText: 'Unavailable',
  });
  Object.defineProperty(unreadable, 'text', {
    value: async (): Promise<string> => {
      throw new Error('body read failed');
    },
  });
  await assert.rejects(
    () => makeOpen(unreadable),
    { message: 'Anthropic API (503): Unavailable' }
  );
});

test('openAnthropicTextStream rejects a 200 response with a null body', async () => {
  const { fetchImpl, calls } = makeFetchReturning(
    new Response(null, { status: 200 })
  );
  await assert.rejects(
    () =>
      openAnthropicTextStream({
        model: 'claude-haiku-5-5',
        systemInstruction: 'SYS',
        userPrompt: 'Hi',
        apiKey: 'sk-ant-test',
        fetchImpl,
      }),
    {
      message:
        'Anthropic API (200 empty_body): Anthropic API returned an empty response body.',
    }
  );
  assert.equal(calls.length, 1);
});

test('openAnthropicTextStream distinguishes SSE event payload overflow from line overflow', async () => {
  const eventOverflow = streamResponseFromChunks([
    `data: ${'x'.repeat(100 * 1024)}\n`,
    `data: ${'x'.repeat(100 * 1024)}\n`,
    `data: ${'x'.repeat(100 * 1024)}\n`,
  ]);
  const eventResult = await openAnthropicTextStream({
    model: 'claude-haiku-5-5',
    systemInstruction: 'SYS',
    userPrompt: 'Hi',
    apiKey: 'sk-ant-test',
    fetchImpl: makeFetchReturning(eventOverflow).fetchImpl,
  });
  await assert.rejects(
    () => drainAnthropicStream(eventResult),
    {
      message:
        'Anthropic API (stream buffer_overflow): SSE event payload exceeded maximum buffer size.',
    }
  );

  const lineOverflow = streamResponseFromChunks(['x'.repeat(270 * 1024)]);
  const lineResult = await openAnthropicTextStream({
    model: 'claude-haiku-5-5',
    systemInstruction: 'SYS',
    userPrompt: 'Hi',
    apiKey: 'sk-ant-test',
    fetchImpl: makeFetchReturning(lineOverflow).fetchImpl,
  });
  await assert.rejects(
    () => drainAnthropicStream(lineResult),
    {
      message:
        'Anthropic API (stream buffer_overflow): SSE line buffer exceeded maximum size.',
    }
  );
});

test('openAnthropicTextStream handles already-aborted and mid-read aborted signals', async () => {
  const preAbortedString = new AbortController();
  preAbortedString.abort('stop now');
  const stringStream = await openAnthropicTextStream({
    model: 'claude-haiku-5-5',
    systemInstruction: 'SYS',
    userPrompt: 'Hi',
    apiKey: 'sk-ant-test',
    signal: preAbortedString.signal,
    fetchImpl: makeFetchReturning(
      streamResponseFromChunks([
        'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}\n\n',
      ])
    ).fetchImpl,
  });
  await assert.rejects(
    () => drainAnthropicStream(stringStream),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message, 'stop now');
      assert.equal(err.name, 'AbortError');
      return true;
    }
  );

  const reason = new Error('already aborted reason');
  const preAbortedError = new AbortController();
  preAbortedError.abort(reason);
  const errorStream = await openAnthropicTextStream({
    model: 'claude-haiku-5-5',
    systemInstruction: 'SYS',
    userPrompt: 'Hi',
    apiKey: 'sk-ant-test',
    signal: preAbortedError.signal,
    fetchImpl: makeFetchReturning(
      streamResponseFromChunks(['data: [DONE]\n\n'])
    ).fetchImpl,
  });
  await assert.rejects(
    () => drainAnthropicStream(errorStream),
    (err: unknown) => err === reason
  );

  const midRead = new AbortController();
  const midReadReason = new Error('aborted during read');
  const encoder = new TextEncoder();
  let pulled = false;
  const midReadBody = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled) {
        controller.close();
        return;
      }
      pulled = true;
      midRead.abort(midReadReason);
      controller.enqueue(
        encoder.encode(
          'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ignored"}}\n\n'
        )
      );
    },
  });
  const midReadStream = await openAnthropicTextStream({
    model: 'claude-haiku-5-5',
    systemInstruction: 'SYS',
    userPrompt: 'Hi',
    apiKey: 'sk-ant-test',
    signal: midRead.signal,
    fetchImpl: makeFetchReturning(
      new Response(midReadBody, { status: 200 })
    ).fetchImpl,
  });
  await assert.rejects(
    () => drainAnthropicStream(midReadStream),
    (err: unknown) => err === midReadReason
  );
});

test('openAnthropicTextStream ignores malformed non-error events and emits stream error details', async () => {
  const stream = await openAnthropicTextStream({
    model: 'claude-haiku-5-5',
    systemInstruction: 'SYS',
    userPrompt: 'Hi',
    apiKey: 'sk-ant-test',
    fetchImpl: makeFetchReturning(
      streamResponseFromChunks([
        'data: not-json\n\n',
        'event: ping\n\n',
        'data: [DONE]\n\n',
        ': keepalive\n\n',
        'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}\n\n',
        'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":""}}\n\n',
        'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":123}}\n\n',
      ])
    ).fetchImpl,
  });
  assert.deepEqual(await drainAnthropicStream(stream), ['ok']);

  const malformedError = await openAnthropicTextStream({
    model: 'claude-haiku-5-5',
    systemInstruction: 'SYS',
    userPrompt: 'Hi',
    apiKey: 'sk-ant-test',
    fetchImpl: makeFetchReturning(
      streamResponseFromChunks(['event: error\ndata: {broken\n\n'])
    ).fetchImpl,
  });
  await assert.rejects(
    () => drainAnthropicStream(malformedError),
    { message: 'Anthropic API (stream error): {broken' }
  );

  const missingFields = await openAnthropicTextStream({
    model: 'claude-haiku-5-5',
    systemInstruction: 'SYS',
    userPrompt: 'Hi',
    apiKey: 'sk-ant-test',
    fetchImpl: makeFetchReturning(
      streamResponseFromChunks([
        'event: error\ndata: {"type":"error"}\n\n',
      ])
    ).fetchImpl,
  });
  await assert.rejects(
    () => drainAnthropicStream(missingFields),
    { message: 'Anthropic API (stream error): Upstream SSE stream error' }
  );
});

test('openAnthropicTextStream maps SSE error types to HTTP-like statuses', async () => {
  const cases: Array<[string, string]> = [
    ['invalid_request_error', '400 invalid_request_error'],
    ['authentication_error', '401 authentication_error'],
    ['permission_error', '403 permission_error'],
    ['not_found_error', '404 not_found_error'],
    ['request_too_large', '413 request_too_large'],
    ['rate_limit_error', '429 rate_limit_error'],
    ['api_error', '500 api_error'],
    ['overloaded_error', '529 overloaded_error'],
    ['unknown_error', 'stream unknown_error'],
  ];
  for (const [errorType, label] of cases) {
    const payload = JSON.stringify({
      type: 'error',
      error: { type: errorType, message: 'details' },
    });
    const stream = await openAnthropicTextStream({
      model: 'claude-haiku-5-5',
      systemInstruction: 'SYS',
      userPrompt: 'Hi',
      apiKey: 'sk-ant-test',
      fetchImpl: makeFetchReturning(
        streamResponseFromChunks([`event: error\ndata: ${payload}\n\n`])
      ).fetchImpl,
    });
    await assert.rejects(
      () => drainAnthropicStream(stream),
      { message: `Anthropic API (${label}): details` }
    );
  }
});

test('openAnthropicTextStream floors valid maxTokens, defaults invalid values, and falls back to env API key', async () => {
  const captureBodyAndHeaders = async (
    params: Partial<Parameters<typeof openAnthropicTextStream>[0]>
  ): Promise<{ body: Record<string, unknown>; authorization: string | undefined }> => {
    let seenBody: Record<string, unknown> = {};
    let seenAuth: string | undefined;
    const fetchImpl = (async (
      _input: RequestInfo | URL,
      init?: RequestInit
    ): Promise<Response> => {
      if (typeof init?.body !== 'string') {
        throw new Error('Expected string request body');
      }
      seenBody = JSON.parse(init.body) as Record<string, unknown>;
      const headers = init?.headers as Record<string, string> | undefined;
      seenAuth = headers?.Authorization;
      return streamResponseFromChunks([
        'data: {"type":"message_stop"}\n\n',
      ]);
    }) as typeof fetch;
    const stream = await openAnthropicTextStream({
      model: 'claude-haiku-5-5',
      systemInstruction: 'SYS',
      userPrompt: 'Hi',
      ...params,
      fetchImpl,
    });
    await drainAnthropicStream(stream);
    return { body: seenBody, authorization: seenAuth };
  };

  const floored = await captureBodyAndHeaders({
    apiKey: 'sk-ant-test',
    maxTokens: 12.9,
  });
  assert.equal(floored.body.max_tokens, 12);

  for (const invalid of [0, -3, Number.NaN, Number.POSITIVE_INFINITY]) {
    const result = await captureBodyAndHeaders({
      apiKey: 'sk-ant-test',
      maxTokens: invalid,
    });
    assert.equal(result.body.max_tokens, 1024);
  }
  const omitted = await captureBodyAndHeaders({ apiKey: 'sk-ant-test' });
  assert.equal(omitted.body.max_tokens, 1024);

  const previousKey = process.env.ANTHROPIC_API_KEY;
  try {
    process.env.ANTHROPIC_API_KEY = '  sk-ant-env-key  ';
    const fromEnv = await captureBodyAndHeaders({});
    assert.equal(fromEnv.authorization, 'Bearer sk-ant-env-key');

    const override = await captureBodyAndHeaders({
      apiKey: '  sk-ant-override  ',
    });
    assert.equal(override.authorization, 'Bearer sk-ant-override');

    delete process.env.ANTHROPIC_API_KEY;
    await assert.rejects(
      () =>
        openAnthropicTextStream({
          model: 'claude-haiku-5-5',
          systemInstruction: 'SYS',
          userPrompt: 'Hi',
          fetchImpl: async () => {
            throw new Error('fetch must not be called');
          },
        }),
      /ANTHROPIC_API_KEY is not configured/
    );
  } finally {
    if (previousKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previousKey;
  }
});
