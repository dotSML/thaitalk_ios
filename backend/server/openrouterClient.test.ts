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
