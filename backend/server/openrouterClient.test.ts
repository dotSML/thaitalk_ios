import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  isOpenRouterConfigured,
  openOpenRouterTextStream,
} from './openrouterClient.ts';

async function withMockServer(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse
  ) => void | Promise<void>,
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
    await run(`http://127.0.0.1:${port}/api/v1/chat/completions`);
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

test('isOpenRouterConfigured treats missing, blank, and "unused" as unconfigured', () => {
  assert.equal(isOpenRouterConfigured(undefined), false);
  assert.equal(isOpenRouterConfigured(null), false);
  assert.equal(isOpenRouterConfigured(''), false);
  assert.equal(isOpenRouterConfigured('   '), false);
  assert.equal(isOpenRouterConfigured('unused'), false);
  assert.equal(isOpenRouterConfigured('  UNUSED  '), false);
  assert.equal(isOpenRouterConfigured('sk-or-valid-123'), true);

  const prev = process.env.OPENROUTER_API_KEY;
  try {
    delete process.env.OPENROUTER_API_KEY;
    assert.equal(isOpenRouterConfigured(), false);
    process.env.OPENROUTER_API_KEY = 'unused';
    assert.equal(isOpenRouterConfigured(), false);
    process.env.OPENROUTER_API_KEY = 'sk-or-env-key';
    assert.equal(isOpenRouterConfigured(), true);
    // Explicit undefined override must NOT fall back to process.env
    assert.equal(isOpenRouterConfigured(undefined), false);
  } finally {
    if (prev === undefined) {
      delete process.env.OPENROUTER_API_KEY;
    } else {
      process.env.OPENROUTER_API_KEY = prev;
    }
  }
});

test('openOpenRouterTextStream rejects missing or "unused" API key before calling fetch', async () => {
  let fetchCalled = false;
  const mockFetch: typeof fetch = async () => {
    fetchCalled = true;
    return new Response('', { status: 200 });
  };

  await assert.rejects(
    () =>
      openOpenRouterTextStream({
        model: 'openai/gpt-6-luna',
        systemInstruction: 'Translate',
        userPrompt: 'Hello',
        apiKey: '',
        fetchImpl: mockFetch,
      }),
    /OPENROUTER_API_KEY is not configured/
  );
  await assert.rejects(
    () =>
      openOpenRouterTextStream({
        model: 'openai/gpt-6-luna',
        systemInstruction: 'Translate',
        userPrompt: 'Hello',
        apiKey: 'unused',
        fetchImpl: mockFetch,
      }),
    /OPENROUTER_API_KEY is not configured/
  );
  assert.equal(fetchCalled, false);
});

test('openOpenRouterTextStream sends Chat Completions request with priority tier, parses fragmented SSE UTF-8/CRLF, and ignores reasoning/comments', async () => {
  let seenHeaders: http.IncomingHttpHeaders = {};
  let seenBody: Record<string, unknown> = {};
  let seenUrl = '';

  await withMockServer(
    async (req, res) => {
      seenUrl = req.url ?? '';
      seenHeaders = req.headers;
      seenBody = JSON.parse(await readRequestBody(req)) as Record<
        string,
        unknown
      >;

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      });

      const sseStream = [
        ': OPENROUTER PROCESSING\r\n\r\n',
        'data: {"choices":[{"delta":{"role":"assistant","reasoning":"internal"}}]}\r\n\r\n',
        'data: {"choices":[{"delta":{"content":"สวัสดีจ้า "}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"Tere õhtust, jõulud ja öö!"}}]}\r\n\r\n',
        'data: [DONE]\n\n',
        'data: {"choices":[{"delta":{"content":"ignored after done"}}]}\n\n',
      ].join('');

      const fullBytes = Buffer.from(sseStream, 'utf8');
      for (let offset = 0; offset < fullBytes.length; offset += 5) {
        res.write(fullBytes.subarray(offset, offset + 5));
        await new Promise((r) => setTimeout(r, 2));
      }
      res.end();
    },
    async (endpointUrl) => {
      const stream = await openOpenRouterTextStream({
        model: 'openai/gpt-6-luna',
        systemInstruction: 'SYS_PROMPT',
        userPrompt: '[Translate English -> Thai]\nHello evening',
        maxTokens: 512,
        serviceTier: 'priority',
        temperature: 0.4,
        apiKey: 'sk-or-test-secret',
        endpointUrl,
      });

      const deltas: string[] = [];
      for await (const delta of stream) {
        deltas.push(delta);
      }

      assert.equal(seenUrl, '/api/v1/chat/completions');
      assert.equal(seenHeaders.authorization, 'Bearer sk-or-test-secret');
      assert.match(String(seenHeaders['content-type'] ?? ''), /application\/json/);
      assert.equal(seenHeaders.accept, 'text/event-stream');
      assert.equal(seenHeaders['x-title'], 'Khuu');

      assert.equal(seenBody.model, 'openai/gpt-6-luna');
      assert.equal(seenBody.max_tokens, 512);
      assert.equal(seenBody.stream, true);
      assert.equal(seenBody.service_tier, 'priority');
      assert.equal(seenBody.temperature, 0.4);
      assert.deepEqual(seenBody.messages, [
        { role: 'system', content: 'SYS_PROMPT' },
        {
          role: 'user',
          content: '[Translate English -> Thai]\nHello evening',
        },
      ]);
      assert.deepEqual(deltas, ['สวัสดีจ้า ', 'Tere õhtust, jõulud ja öö!']);
    }
  );
});

test('openOpenRouterTextStream omits service_tier and temperature when unset and defaults max_tokens to 1024', async () => {
  let seenBody: Record<string, unknown> = {};

  await withMockServer(
    async (req, res) => {
      seenBody = JSON.parse(await readRequestBody(req)) as Record<
        string,
        unknown
      >;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n'
      );
    },
    async (endpointUrl) => {
      const stream = await openOpenRouterTextStream({
        model: 'openai/gpt-6-luna',
        systemInstruction: 'SYS',
        userPrompt: 'Hi',
        apiKey: 'sk-or-test',
        endpointUrl,
      });
      const chunks: string[] = [];
      for await (const chunk of stream) chunks.push(chunk);
      assert.deepEqual(chunks, ['ok']);
      assert.equal(seenBody.max_tokens, 1024);
      assert.equal('service_tier' in seenBody, false);
      assert.equal('temperature' in seenBody, false);
    }
  );
});

test('openOpenRouterTextStream formats HTTP error payloads with OpenRouter API prefix', async () => {
  const cases = [
    {
      status: 401,
      code: 401,
      message: 'Invalid API key',
      pattern: /OpenRouter API \(401\): Invalid API key$/,
    },
    {
      status: 402,
      code: 402,
      message: 'Insufficient credits',
      pattern: /OpenRouter API \(402\): Insufficient credits$/,
    },
    {
      status: 429,
      code: 429,
      message: 'Rate limit exceeded',
      pattern: /OpenRouter API \(429\): Rate limit exceeded$/,
    },
    {
      status: 503,
      code: 503,
      message: 'Provider unavailable',
      pattern: /OpenRouter API \(503\): Provider unavailable$/,
    },
  ];

  let idx = 0;
  await withMockServer(
    (_req, res) => {
      const current = cases[idx++]!;
      res.writeHead(current.status, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { code: current.code, message: current.message },
        })
      );
    },
    async (endpointUrl) => {
      for (const expected of cases) {
        await assert.rejects(
          () =>
            openOpenRouterTextStream({
              model: 'openai/gpt-6-luna',
              systemInstruction: 'SYS',
              userPrompt: 'Hi',
              apiKey: 'sk-or-test',
              endpointUrl,
            }),
          expected.pattern
        );
      }
    }
  );
});

test('openOpenRouterTextStream surfaces mid-stream SSE error payloads cleanly', async () => {
  await withMockServer(
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        'data: {"choices":[{"delta":{"content":"สวัสดี"}}]}\n\n' +
          'data: {"error":{"code":502,"message":"Provider returned error"}}\n\n'
      );
    },
    async (endpointUrl) => {
      const stream = await openOpenRouterTextStream({
        model: 'openai/gpt-6-luna',
        systemInstruction: 'SYS',
        userPrompt: 'Hi',
        apiKey: 'sk-or-test',
        endpointUrl,
      });
      const seen: string[] = [];
      await assert.rejects(
        async () => {
          for await (const chunk of stream) seen.push(chunk);
        },
        /OpenRouter API \(502\): Provider returned error/
      );
      assert.deepEqual(seen, ['สวัสดี']);
    }
  );
});

test('openOpenRouterTextStream enforces the 256 KB SSE line buffer cap', async () => {
  const huge = 'x'.repeat(300 * 1024);
  await withMockServer(
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`data: {"choices":[{"delta":{"content":"${huge}"}}]}\n\n`);
    },
    async (endpointUrl) => {
      const stream = await openOpenRouterTextStream({
        model: 'openai/gpt-6-luna',
        systemInstruction: 'SYS',
        userPrompt: 'Hi',
        apiKey: 'sk-or-test',
        endpointUrl,
      });
      await assert.rejects(
        async () => {
          for await (const _chunk of stream) {
            // noop
          }
        },
        /OpenRouter API \(stream buffer_overflow\)/
      );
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

async function drainOpenRouterStream(
  stream: AsyncIterable<string>
): Promise<string[]> {
  const chunks: string[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

test('openOpenRouterTextStream parses all HTTP error body shapes and empty bodies', async () => {
  const makeOpen = (
    response: Response
  ): Promise<AsyncIterable<string>> => {
    const { fetchImpl } = makeFetchReturning(response);
    return openOpenRouterTextStream({
      model: 'openai/gpt-6-luna',
      systemInstruction: 'SYS',
      userPrompt: 'Hi',
      apiKey: 'sk-or-test',
      fetchImpl,
    });
  };

  await assert.rejects(
    () => makeOpen(new Response(null, { status: 200 })),
    {
      message:
        'OpenRouter API (200 empty_body): OpenRouter API returned an empty response body.',
    }
  );
  await assert.rejects(
    () =>
      makeOpen(
        new Response(JSON.stringify({ error: 'quota exceeded' }), { status: 429 })
      ),
    { message: 'OpenRouter API (429): quota exceeded' }
  );
  await assert.rejects(
    () =>
      makeOpen(
        new Response(JSON.stringify({ error: '   ' }), {
          status: 400,
          statusText: 'Bad Request',
        })
      ),
    { message: 'OpenRouter API (400): Bad Request' }
  );
  await assert.rejects(
    () =>
      makeOpen(
        new Response(
          JSON.stringify({ error: { code: 429 }, message: 'top fallback' }),
          { status: 500 }
        )
      ),
    { message: 'OpenRouter API (500 429): top fallback' }
  );
  await assert.rejects(
    () =>
      makeOpen(
        new Response(JSON.stringify({ error: { code: '400' } }), { status: 400 })
      ),
    { message: 'OpenRouter API (400): {"error":{"code":"400"}}' }
  );
  await assert.rejects(
    () =>
      makeOpen(
        new Response(
          JSON.stringify({
            error: { type: 'rate_limit', message: 'slow down' },
          }),
          { status: 429 }
        )
      ),
    { message: 'OpenRouter API (429 rate_limit): slow down' }
  );
  await assert.rejects(
    () =>
      makeOpen(
        new Response(JSON.stringify({ message: 'top level message' }), {
          status: 403,
        })
      ),
    { message: 'OpenRouter API (403): top level message' }
  );
  await assert.rejects(
    () => makeOpen(new Response('upstream wedge', { status: 502 })),
    { message: 'OpenRouter API (502): upstream wedge' }
  );
  await assert.rejects(
    () => makeOpen(new Response('{bad json', { status: 500 })),
    { message: 'OpenRouter API (500): {bad json' }
  );
  await assert.rejects(
    () =>
      makeOpen(
        new Response('', { status: 502, statusText: 'Bad Gateway' })
      ),
    { message: 'OpenRouter API (502): Bad Gateway' }
  );
  await assert.rejects(
    () => makeOpen(new Response('', { status: 502, statusText: '' })),
    { message: 'OpenRouter API (502): Request failed' }
  );
  await assert.rejects(
    () => makeOpen(new Response('   ', { status: 503, statusText: 'Unavailable' })),
    { message: 'OpenRouter API (503): Unavailable' }
  );

  const longBody = 'z'.repeat(5000);
  await assert.rejects(
    () => makeOpen(new Response(longBody, { status: 500 })),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message, `OpenRouter API (500): ${'z'.repeat(4096)}`);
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
    { message: 'OpenRouter API (503): Unavailable' }
  );
});

test('openOpenRouterTextStream clamps temperature and floors/defaults maxTokens', async () => {
  const captureBody = async (
    params: Partial<Parameters<typeof openOpenRouterTextStream>[0]>
  ): Promise<Record<string, unknown>> => {
    let seenBody: Record<string, unknown> = {};
    const fetchImpl = (async (
      _input: RequestInfo | URL,
      init?: RequestInit
    ): Promise<Response> => {
      if (typeof init?.body !== 'string') {
        throw new Error('Expected string request body');
      }
      seenBody = JSON.parse(init.body) as Record<string, unknown>;
      return streamResponseFromChunks(['data: [DONE]\n\n']);
    }) as typeof fetch;
    const stream = await openOpenRouterTextStream({
      model: 'openai/gpt-6-luna',
      systemInstruction: 'SYS',
      userPrompt: 'Hi',
      apiKey: 'sk-or-test',
      ...params,
      fetchImpl,
    });
    await drainOpenRouterStream(stream);
    return seenBody;
  };

  assert.equal((await captureBody({ temperature: -1 })).temperature, 0);
  assert.equal((await captureBody({ temperature: 5 })).temperature, 2);
  assert.equal((await captureBody({ temperature: 0.4 })).temperature, 0.4);
  const nanTemp = await captureBody({ temperature: Number.NaN });
  assert.equal('temperature' in nanTemp, false);
  const infTemp = await captureBody({ temperature: Number.POSITIVE_INFINITY });
  assert.equal('temperature' in infTemp, false);
  const stringTemp = await captureBody({
    temperature: '0.5' as unknown as number,
  });
  assert.equal('temperature' in stringTemp, false);

  assert.equal((await captureBody({ maxTokens: 12.9 })).max_tokens, 12);
  for (const invalid of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(
      (await captureBody({ maxTokens: invalid })).max_tokens,
      1024
    );
  }
  assert.equal((await captureBody({})).max_tokens, 1024);
});

test('openOpenRouterTextStream uses env API key when params.apiKey is omitted', async () => {
  const previousKey = process.env.OPENROUTER_API_KEY;
  try {
    process.env.OPENROUTER_API_KEY = '  sk-or-env-key  ';
    let seenAuth: string | undefined;
    const fetchImpl = (async (
      _input: RequestInfo | URL,
      init?: RequestInit
    ): Promise<Response> => {
      const headers = init?.headers as Record<string, string> | undefined;
      seenAuth = headers?.Authorization;
      return streamResponseFromChunks(['data: [DONE]\n\n']);
    }) as typeof fetch;
    const stream = await openOpenRouterTextStream({
      model: 'openai/gpt-6-luna',
      systemInstruction: 'SYS',
      userPrompt: 'Hi',
      fetchImpl,
    });
    await drainOpenRouterStream(stream);
    assert.equal(seenAuth, 'Bearer sk-or-env-key');

    delete process.env.OPENROUTER_API_KEY;
    await assert.rejects(
      () =>
        openOpenRouterTextStream({
          model: 'openai/gpt-6-luna',
          systemInstruction: 'SYS',
          userPrompt: 'Hi',
          fetchImpl: async () => {
            throw new Error('fetch must not be called');
          },
        }),
      /OPENROUTER_API_KEY is not configured/
    );
  } finally {
    if (previousKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = previousKey;
  }
});

test('openOpenRouterTextStream handles pre-aborted, mid-read aborted, and early-stop cleanup', async () => {
  const preAborted = new AbortController();
  preAborted.abort('stop now');
  const preStream = await openOpenRouterTextStream({
    model: 'openai/gpt-6-luna',
    systemInstruction: 'SYS',
    userPrompt: 'Hi',
    apiKey: 'sk-or-test',
    signal: preAborted.signal,
    fetchImpl: makeFetchReturning(
      streamResponseFromChunks([
        'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
      ])
    ).fetchImpl,
  });
  await assert.rejects(
    () => drainOpenRouterStream(preStream),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message, 'stop now');
      assert.equal(err.name, 'AbortError');
      return true;
    }
  );

  const preReason = new Error('pre-aborted reason');
  const preError = new AbortController();
  preError.abort(preReason);
  const errorStream = await openOpenRouterTextStream({
    model: 'openai/gpt-6-luna',
    systemInstruction: 'SYS',
    userPrompt: 'Hi',
    apiKey: 'sk-or-test',
    signal: preError.signal,
    fetchImpl: makeFetchReturning(
      streamResponseFromChunks(['data: [DONE]\n\n'])
    ).fetchImpl,
  });
  await assert.rejects(
    () => drainOpenRouterStream(errorStream),
    (err: unknown) => err === preReason
  );

  const midRead = new AbortController();
  const midReason = new Error('aborted during read');
  const encoder = new TextEncoder();
  let pulled = false;
  const midBody = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled) {
        controller.close();
        return;
      }
      pulled = true;
      midRead.abort(midReason);
      controller.enqueue(
        encoder.encode('data: {"choices":[{"delta":{"content":"ignored"}}]}\n\n')
      );
    },
  });
  const midStream = await openOpenRouterTextStream({
    model: 'openai/gpt-6-luna',
    systemInstruction: 'SYS',
    userPrompt: 'Hi',
    apiKey: 'sk-or-test',
    signal: midRead.signal,
    fetchImpl: makeFetchReturning(
      new Response(midBody, { status: 200 })
    ).fetchImpl,
  });
  await assert.rejects(
    () => drainOpenRouterStream(midStream),
    (err: unknown) => err === midReason
  );

  let cancelled = false;
  const stopBody = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
    },
    cancel() {
      cancelled = true;
    },
  });
  const stopStream = await openOpenRouterTextStream({
    model: 'openai/gpt-6-luna',
    systemInstruction: 'SYS',
    userPrompt: 'Hi',
    apiKey: 'sk-or-test',
    fetchImpl: makeFetchReturning(
      new Response(stopBody, { status: 200 })
    ).fetchImpl,
  });
  assert.deepEqual(await drainOpenRouterStream(stopStream), []);
  assert.equal(cancelled, true);
});

test('openOpenRouterTextStream ignores malformed non-error SSE events and maps SSE error variants', async () => {
  const stream = await openOpenRouterTextStream({
    model: 'openai/gpt-6-luna',
    systemInstruction: 'SYS',
    userPrompt: 'Hi',
    apiKey: 'sk-or-test',
    fetchImpl: makeFetchReturning(
      streamResponseFromChunks([
        'data: not-json\n\n',
        ': comment\n\n',
        'event: ping\n\n',
        'data: {"error":null,"choices":[{"delta":{"content":"ok"}}]}\n\n',
        'data: {"choices":\ndata: [{"delta":{"content":" split"}}]}\n\n',
      ])
    ).fetchImpl,
  });
  assert.deepEqual(await drainOpenRouterStream(stream), ['ok', ' split']);

  const malformedError = await openOpenRouterTextStream({
    model: 'openai/gpt-6-luna',
    systemInstruction: 'SYS',
    userPrompt: 'Hi',
    apiKey: 'sk-or-test',
    fetchImpl: makeFetchReturning(
      streamResponseFromChunks(['event: error\ndata: {broken\n\n'])
    ).fetchImpl,
  });
  await assert.rejects(
    () => drainOpenRouterStream(malformedError),
    { message: 'OpenRouter API (stream error): {broken' }
  );

  const sseErrorCases: Array<[string, string]> = [
    [JSON.stringify({ error: 'boom' }), 'OpenRouter API (stream error): boom'],
    [
      JSON.stringify({ error: { code: 502 } }),
      'OpenRouter API (502): Upstream SSE stream error',
    ],
    [
      JSON.stringify({ error: { code: '502' } }),
      'OpenRouter API (502): Upstream SSE stream error',
    ],
    [
      JSON.stringify({ error: { code: 'rate_limit', message: 'slow' } }),
      'OpenRouter API (stream rate_limit): slow',
    ],
    [
      JSON.stringify({ error: { type: 'overloaded', message: 'busy' } }),
      'OpenRouter API (stream overloaded): busy',
    ],
    [
      JSON.stringify({ error: { code: 503 }, message: 'top fallback' }),
      'OpenRouter API (503): top fallback',
    ],
    [
      JSON.stringify({ error: {}, message: 'top message' }),
      'OpenRouter API (stream): top message',
    ],
    [
      JSON.stringify({ error: {} }),
      'OpenRouter API (stream): Upstream SSE stream error',
    ],
    [JSON.stringify({ error: '' }), 'OpenRouter API (stream error): Request failed'],
  ];
  for (const [data, expected] of sseErrorCases) {
    const sseStream = await openOpenRouterTextStream({
      model: 'openai/gpt-6-luna',
      systemInstruction: 'SYS',
      userPrompt: 'Hi',
      apiKey: 'sk-or-test',
      fetchImpl: makeFetchReturning(
        streamResponseFromChunks([`data: ${data}\n\n`])
      ).fetchImpl,
    });
    await assert.rejects(
      () => drainOpenRouterStream(sseStream),
      { message: expected }
    );
  }

  const eventNameOnlyError = await openOpenRouterTextStream({
    model: 'openai/gpt-6-luna',
    systemInstruction: 'SYS',
    userPrompt: 'Hi',
    apiKey: 'sk-or-test',
    fetchImpl: makeFetchReturning(
      streamResponseFromChunks(['event: error\ndata: {}\n\n'])
    ).fetchImpl,
  });
  await assert.rejects(
    () => drainOpenRouterStream(eventNameOnlyError),
    { message: 'OpenRouter API (stream error): Upstream SSE stream error' }
  );

  const eventNamePayloadMessage = await openOpenRouterTextStream({
    model: 'openai/gpt-6-luna',
    systemInstruction: 'SYS',
    userPrompt: 'Hi',
    apiKey: 'sk-or-test',
    fetchImpl: makeFetchReturning(
      streamResponseFromChunks([
        'event: error\ndata: {"message":"payload message"}\n\n',
      ])
    ).fetchImpl,
  });
  await assert.rejects(
    () => drainOpenRouterStream(eventNamePayloadMessage),
    { message: 'OpenRouter API (stream error): payload message' }
  );
});

test('openOpenRouterTextStream extracts text from array content parts and skips non-text entries', async () => {
  const payload = JSON.stringify({
    choices: [
      {
        delta: {
          content: [
            'A',
            { type: 'output_text', text: 'B' },
            { type: 'text', text: 'C' },
            { text: 'D' },
            { type: 'input_text', text: 'SKIP' },
            { type: 'output_text', text: 123 },
            null,
            5,
          ],
        },
      },
      { delta: { content: [{ type: 'output_text', text: 'E' }] } },
      { delta: { content: { text: 'NOT_ARRAY' } } },
      { message: { content: 'IGNORED_MESSAGE_CONTENT' } },
    ],
  });
  const stream = await openOpenRouterTextStream({
    model: 'openai/gpt-6-luna',
    systemInstruction: 'SYS',
    userPrompt: 'Hi',
    apiKey: 'sk-or-test',
    fetchImpl: makeFetchReturning(
      streamResponseFromChunks([`data: ${payload}\n\n`])
    ).fetchImpl,
  });
  assert.deepEqual(await drainOpenRouterStream(stream), ['ABCDE']);
});

test('openOpenRouterTextStream enforces event payload overflow across multiple data lines', async () => {
  const response = streamResponseFromChunks([
    `data: ${'x'.repeat(100 * 1024)}\n`,
    `data: ${'x'.repeat(100 * 1024)}\n`,
    `data: ${'x'.repeat(100 * 1024)}\n`,
  ]);
  const stream = await openOpenRouterTextStream({
    model: 'openai/gpt-6-luna',
    systemInstruction: 'SYS',
    userPrompt: 'Hi',
    apiKey: 'sk-or-test',
    fetchImpl: makeFetchReturning(response).fetchImpl,
  });
  await assert.rejects(
    () => drainOpenRouterStream(stream),
    {
      message:
        'OpenRouter API (stream buffer_overflow): SSE event payload exceeded maximum buffer size.',
    }
  );
});
