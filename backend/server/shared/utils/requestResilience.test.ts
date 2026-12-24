import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BoundedLruCache,
  computeActivityBoundedTimeoutMs,
  computeLivePlaybackWatchdogMs,
  computePlaybackDrainTailMs,
  fetchWithTimeout,
  isAllowedWebSocketOrigin,
  RequestTimeoutError,
  resolveManualFinishFailsafeMs,
  resolveNativeTtsModel,
  resolveSonioxGeminiTurnTimeoutMs,
  resolveTrustedClientIp,
  resolveTtsTimeoutMs,
  safeParseJsonObject,
  safeWsSend,
  shouldFallbackTranslationError,
  SlidingWindowRateLimiter,
  withAbortableTimeout,
  withTimeout,
} from './requestResilience.ts';

test('withTimeout resolves fast promises and rejects stalled promises with RequestTimeoutError', async () => {
  const fast = await withTimeout(Promise.resolve('ok'), 200);
  assert.equal(fast, 'ok');

  await assert.rejects(
    () =>
      withTimeout(
        new Promise((resolve) => setTimeout(() => resolve('late'), 200)),
        20,
        'Translation timed out'
      ),
    (err: unknown) => {
      assert.ok(err instanceof RequestTimeoutError);
      assert.equal(err.message, 'Translation timed out');
      assert.equal(err.timeoutMs, 20);
      return true;
    }
  );
});

test('shouldFallbackTranslationError matches outages, 404/model errors, and malformed JSON, but never auth errors', () => {
  assert.equal(
    shouldFallbackTranslationError(new RequestTimeoutError('Timed out', 10000)),
    true
  );
  assert.equal(
    shouldFallbackTranslationError(new Error('503 UNAVAILABLE high demand')),
    true
  );
  assert.equal(
    shouldFallbackTranslationError(new Error('529 OVERLOADED upstream capacity')),
    true
  );
  assert.equal(
    shouldFallbackTranslationError(new Error('429 RESOURCE_EXHAUSTED')),
    true
  );
  assert.equal(
    shouldFallbackTranslationError(new Error('DEADLINE_EXCEEDED upstream')),
    true
  );
  assert.equal(
    shouldFallbackTranslationError(new Error('404 NOT_FOUND: model not found')),
    true
  );
  assert.equal(
    shouldFallbackTranslationError(new Error('Invalid JSON translation response received from model.')),
    true
  );
  assert.equal(
    shouldFallbackTranslationError(new Error('403 PERMISSION_DENIED API_KEY_INVALID')),
    false
  );
  assert.equal(
    shouldFallbackTranslationError(new Error('401 Unauthorized')),
    false
  );
  // Anthropic fail-fast errors must NEVER fall back (even when message contains "unsupported" or "not found")
  assert.equal(
    shouldFallbackTranslationError(
      new Error('Anthropic API (400 invalid_request_error): temperature is unsupported on this model')
    ),
    false
  );
  assert.equal(
    shouldFallbackTranslationError(
      new Error('Anthropic API (400 invalid_request_error): Your credit balance is too low')
    ),
    false
  );
  assert.equal(
    shouldFallbackTranslationError(
      new Error('Anthropic API (400): Org spend limit reached')
    ),
    false
  );
  assert.equal(
    shouldFallbackTranslationError(
      new Error('Anthropic API (401 authentication_error): Invalid bearer token')
    ),
    false
  );
  assert.equal(
    shouldFallbackTranslationError(
      new Error('Anthropic API (403 permission_error): Workspace access denied')
    ),
    false
  );
  assert.equal(
    shouldFallbackTranslationError(new Error('invalid x-api-key header')),
    false
  );
  assert.equal(
    shouldFallbackTranslationError(
      new Error('ANTHROPIC_API_KEY is not configured. Please check your Secrets settings.')
    ),
    false
  );
  assert.equal(
    shouldFallbackTranslationError(
      new Error('GEMINI_API_KEY is not configured. Please check your Secrets settings.')
    ),
    false
  );
  // Anthropic & upstream transient/model errors ARE fallback-eligible
  assert.equal(
    shouldFallbackTranslationError(
      new Error('Anthropic API (429 rate_limit_error): Too many requests')
    ),
    true
  );
  assert.equal(
    shouldFallbackTranslationError(
      new Error('Anthropic API (500 api_error): Internal server error')
    ),
    true
  );
  assert.equal(
    shouldFallbackTranslationError(new Error('HTTP 502 Bad Gateway')),
    true
  );
  assert.equal(
    shouldFallbackTranslationError(new Error('HTTP 504 Gateway Timeout')),
    true
  );
  assert.equal(
    shouldFallbackTranslationError(
      new Error('Anthropic API (529 overloaded_error): Overloaded')
    ),
    true
  );
  assert.equal(
    shouldFallbackTranslationError(
      new Error('Anthropic API (404 not_found_error): model not found')
    ),
    true
  );
});

test('resolveNativeTtsModel routes Thai to gemini-3.8-flash-tts and EN/ET to flash-lite-tts', () => {
  assert.equal(resolveNativeTtsModel('th'), 'gemini-3.8-flash-tts');
  assert.equal(resolveNativeTtsModel('en'), 'gemini-3.8-flash-lite-tts');
  assert.equal(resolveNativeTtsModel('et'), 'gemini-3.8-flash-lite-tts');
});

test('withAbortableTimeout actively aborts upstream signal on timeout and external abort', async () => {
  let observedAbort = false;
  await assert.rejects(
    () =>
      withAbortableTimeout(
        (signal) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              observedAbort = true;
              reject(signal.reason);
            });
          }),
        25,
        'Aborted on timeout'
      ),
    (err: unknown) => err instanceof RequestTimeoutError && err.message === 'Aborted on timeout'
  );
  assert.equal(observedAbort, true);

  const caller = new AbortController();
  let externalAborted = false;
  const pending = withAbortableTimeout(
    (signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          externalAborted = true;
          reject(new Error('caller-cancelled'));
        });
      }),
    500,
    'Should not time out',
    caller.signal
  );
  caller.abort(new Error('client-gone'));
  await assert.rejects(() => pending, /caller-cancelled/);
  assert.equal(externalAborted, true);
});

test('SlidingWindowRateLimiter enforces per-key window limits and recovers after window elapses', () => {
  const limiter = new SlidingWindowRateLimiter({ maxRequests: 2, windowMs: 1000, maxKeys: 32 });
  assert.equal(limiter.check('1.2.3.4', 1000).allowed, true);
  assert.equal(limiter.check('1.2.3.4', 1200).allowed, true);
  const blocked = limiter.check('1.2.3.4', 1400);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterMs >= 1000);
  // Different IP is unaffected
  assert.equal(limiter.check('5.6.7.8', 1400).allowed, true);
  // Window expires -> allowed again
  assert.equal(limiter.check('1.2.3.4', 2100).allowed, true);
});

test('computeLivePlaybackWatchdogMs preserves full duration of long spoken translations without 20s cutoff', () => {
  assert.equal(computeLivePlaybackWatchdogMs(0), 2200);
  assert.equal(computeLivePlaybackWatchdogMs(2.5), 4700);
  assert.equal(computeLivePlaybackWatchdogMs(30), 32200);
  assert.equal(computeLivePlaybackWatchdogMs(65), 67200);
  assert.equal(computeLivePlaybackWatchdogMs(250), 180000);
  assert.equal(computeLivePlaybackWatchdogMs(Number.NaN), 2200);
});

test('manual finish, Soniox->Gemini live turn, TTS, and DAC tail timeouts scale cleanly for long turns', () => {
  assert.equal(resolveManualFinishFailsafeMs(true, false), 13000);
  assert.equal(resolveManualFinishFailsafeMs(false, false), 11000);
  assert.equal(resolveManualFinishFailsafeMs(true, true), 8500);

  assert.equal(
    computeActivityBoundedTimeoutMs({
      idleTimeoutMs: 7500,
      elapsedMs: 12000,
      maxTotalMs: 120000,
    }),
    7500
  );
  assert.equal(
    computeActivityBoundedTimeoutMs({
      idleTimeoutMs: 7500,
      elapsedMs: 118000,
      maxTotalMs: 120000,
    }),
    2000
  );
  assert.equal(
    computeActivityBoundedTimeoutMs({
      idleTimeoutMs: 7500,
      elapsedMs: 130000,
      maxTotalMs: 120000,
    }),
    250
  );

  assert.equal(
    resolveSonioxGeminiTurnTimeoutMs({ hasProducedOutput: false, sourceCharCount: 20 }),
    11000
  );
  assert.equal(
    resolveSonioxGeminiTurnTimeoutMs({ hasProducedOutput: false, sourceCharCount: 300 }),
    15000
  );
  assert.equal(
    resolveSonioxGeminiTurnTimeoutMs({ hasProducedOutput: false, sourceCharCount: 2000 }),
    20000
  );
  assert.equal(
    resolveSonioxGeminiTurnTimeoutMs({ hasProducedOutput: true, sourceCharCount: 300 }),
    8500
  );

  assert.equal(resolveTtsTimeoutMs(40), 13500);
  assert.equal(resolveTtsTimeoutMs(400), 19500);
  assert.equal(resolveTtsTimeoutMs(2000), 35000);

  assert.equal(computePlaybackDrainTailMs(0), 220);
  assert.equal(computePlaybackDrainTailMs(310), 310);
  assert.equal(computePlaybackDrainTailMs(900), 550);
});

test('safeParseJsonObject strips markdown fences, recovers embedded JSON, and falls back on malformed strings', () => {
  assert.deepEqual(safeParseJsonObject('{"a": 1, "b": "ok"}'), { a: 1, b: 'ok' });
  assert.deepEqual(
    safeParseJsonObject('```json\n{"phonetic":"sà-wàt-dee"}\n```'),
    { phonetic: 'sà-wàt-dee' }
  );
  assert.deepEqual(
    safeParseJsonObject('Here is the JSON: {"headline":"Hi","explanation":"Warm"} thanks!'),
    { headline: 'Hi', explanation: 'Warm' }
  );
  assert.deepEqual(safeParseJsonObject('[1,2,3]', { ok: false }), { ok: false });
  assert.deepEqual(safeParseJsonObject('not json at all', { ok: true }), { ok: true });
  assert.deepEqual(safeParseJsonObject(undefined, { fallback: 1 }), { fallback: 1 });
});

test('BoundedLruCache evicts least-recently-used entries and refreshes recency on get', () => {
  const cache = new BoundedLruCache<string, number>(2);
  cache.set('a', 1);
  cache.set('b', 2);
  assert.equal(cache.get('a'), 1); // 'a' becomes most recently used
  cache.set('c', 3); // evicts 'b'
  assert.equal(cache.size, 2);
  assert.equal(cache.has('b'), false);
  assert.equal(cache.get('a'), 1);
  assert.equal(cache.get('c'), 3);
  cache.clear();
  assert.equal(cache.size, 0);
});

test('safeWsSend guards closed sockets and sync send exceptions', () => {
  const sent: unknown[] = [];
  const openWs = {
    readyState: 1,
    send: (data: unknown) => sent.push(data),
  };
  const closedWs = {
    readyState: 3,
    send: () => {
      throw new Error('should not be called');
    },
  };
  const throwingWs = {
    readyState: 1,
    send: () => {
      throw new Error('InvalidStateError');
    },
  };

  assert.equal(safeWsSend(openWs, 'hello'), true);
  assert.deepEqual(sent, ['hello']);
  assert.equal(safeWsSend(closedWs, 'nope'), false);
  assert.equal(safeWsSend(throwingWs, 'boom'), false);
  assert.equal(safeWsSend(null, 'null'), false);
});

test('isAllowedWebSocketOrigin permits same-host, dev localhost, and explicit allowlist while rejecting cross-site origins', () => {
  assert.equal(
    isAllowedWebSocketOrigin({
      originHeader: 'https://khuu.example.com',
      hostHeader: 'khuu.example.com',
      isProduction: true,
    }),
    true
  );
  assert.equal(
    isAllowedWebSocketOrigin({
      originHeader: 'https://evil.attacker.com',
      hostHeader: 'khuu.example.com',
      isProduction: true,
    }),
    false
  );
  assert.equal(
    isAllowedWebSocketOrigin({
      originHeader: 'https://partner-app.example.com',
      hostHeader: 'khuu.example.com',
      allowedOriginsEnv: 'https://partner-app.example.com, https://other.example.com',
      isProduction: true,
    }),
    true
  );
  assert.equal(
    isAllowedWebSocketOrigin({
      originHeader: 'http://localhost:5173',
      hostHeader: 'localhost:3000',
      isProduction: false,
    }),
    true
  );
  assert.equal(
    isAllowedWebSocketOrigin({
      originHeader: 'http://localhost:5173',
      hostHeader: 'khuu.example.com',
      isProduction: true,
    }),
    false
  );
  assert.equal(
    isAllowedWebSocketOrigin({
      originHeader: undefined,
      hostHeader: 'khuu.example.com',
      isProduction: true,
    }),
    true
  );
  assert.equal(
    isAllowedWebSocketOrigin({
      originHeader: 'not-a-valid-url',
      hostHeader: 'khuu.example.com',
      isProduction: true,
    }),
    false
  );
});

test('resolveTrustedClientIp ignores client-forged left XFF and untrusted CF headers', () => {
  // Attacker forges X-Forwarded-For left-most IP and cf-connecting-ip on Cloud Run -> right-most hop wins
  assert.equal(
    resolveTrustedClientIp({
      headers: {
        'cf-connecting-ip': '1.1.1.1',
        'x-real-ip': '2.2.2.2',
        'x-forwarded-for': '9.9.9.9, 203.0.113.42',
      },
      remoteAddress: '10.0.0.1',
      trustCloudflare: false,
    }),
    '203.0.113.42'
  );

  // When behind Cloudflare explicitly, cf-connecting-ip is honored
  assert.equal(
    resolveTrustedClientIp({
      headers: {
        'cf-connecting-ip': '198.51.100.7',
        'x-forwarded-for': '9.9.9.9, 203.0.113.42',
      },
      remoteAddress: '10.0.0.1',
      trustCloudflare: true,
    }),
    '198.51.100.7'
  );

  assert.equal(
    resolveTrustedClientIp({
      headers: {},
      remoteAddress: '127.0.0.1',
      trustCloudflare: false,
    }),
    '127.0.0.1'
  );

  // Direct public peer (not behind a trusted proxy) MUST NOT trust spoofed X-Forwarded-For
  assert.equal(
    resolveTrustedClientIp({
      headers: { 'x-forwarded-for': '198.51.100.99' },
      remoteAddress: '203.0.113.5',
      trustCloudflare: false,
    }),
    '203.0.113.5'
  );

  // Explicit trustProxy: false always ignores x-forwarded-for even on private remoteAddress
  assert.equal(
    resolveTrustedClientIp({
      headers: { 'x-forwarded-for': '198.51.100.99' },
      remoteAddress: '10.0.0.1',
      trustProxy: false,
    }),
    '10.0.0.1'
  );
});

test('SlidingWindowRateLimiter refreshes LRU on blocked hits and preserves active blocked keys under churn', () => {
  const limiter = new SlidingWindowRateLimiter({
    maxRequests: 2,
    windowMs: 10_000,
    maxKeys: 32,
  });
  assert.equal(limiter.check('attacker', 1000).allowed, true);
  assert.equal(limiter.check('attacker', 1100).allowed, true);
  assert.equal(limiter.check('attacker', 1200).allowed, false);

  // Churn 35 distinct keys while attacker keeps hammering
  for (let i = 0; i < 35; i++) {
    limiter.check(`other-${i}`, 1300 + i);
    if (i % 10 === 0) {
      assert.equal(limiter.check('attacker', 1300 + i).allowed, false);
    }
  }
  assert.equal(limiter.check('attacker', 2000).allowed, false);
});

test('isAllowedWebSocketOrigin handles default ports, production http downgrade, and trailing slashes in allowlist', () => {
  assert.equal(
    isAllowedWebSocketOrigin({
      originHeader: 'https://khuu.example.com',
      hostHeader: 'khuu.example.com:443',
      isProduction: true,
    }),
    true
  );
  assert.equal(
    isAllowedWebSocketOrigin({
      originHeader: 'http://khuu.example.com',
      hostHeader: 'khuu.example.com',
      isProduction: true,
    }),
    false
  );
  assert.equal(
    isAllowedWebSocketOrigin({
      originHeader: 'https://app.example.com',
      hostHeader: 'khuu.example.com',
      allowedOriginsEnv: 'https://app.example.com/',
      isProduction: true,
    }),
    true
  );
});

test('fetchWithTimeout times out, honors pre-aborted and external abort signals, and preserves fetch errors', async () => {
  const originalFetch = globalThis.fetch;
  try {
    const methods: Array<string | undefined> = [];
    globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      methods.push(init?.method);
      return new Response('ok', { status: 200 });
    };
    const ok = await fetchWithTimeout('http://local.test', { method: 'POST' }, 50);
    assert.equal(await ok.text(), 'ok');
    assert.deepEqual(methods, ['POST']);

    globalThis.fetch = (_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        signal?.addEventListener(
          'abort',
          () => reject(signal.reason ?? new Error('aborted')),
          { once: true }
        );
      });
    await assert.rejects(
      () => fetchWithTimeout('http://local.test', undefined, 20),
      (err: unknown) =>
        err instanceof RequestTimeoutError &&
        err.timeoutMs === 20 &&
        err.message === 'Request timed out.'
    );

    const preAborted = new AbortController();
    const preReason = new Error('pre cancelled');
    preAborted.abort(preReason);
    let seenSignal: AbortSignal | undefined;
    globalThis.fetch = async (
      _input: RequestInfo | URL,
      init?: RequestInit
    ) => {
      seenSignal = init?.signal ?? undefined;
      throw seenSignal?.reason ?? new Error('no signal');
    };
    await assert.rejects(
      () =>
        fetchWithTimeout('http://local.test', { signal: preAborted.signal }, 100),
      (err: unknown) => err === preReason
    );
    assert.equal(seenSignal?.aborted, true);

    const caller = new AbortController();
    const cancelReason = new Error('caller gone');
    globalThis.fetch = (_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        signal?.addEventListener(
          'abort',
          () => reject(signal.reason ?? new Error('aborted')),
          { once: true }
        );
      });
    const pending = fetchWithTimeout(
      'http://local.test',
      { signal: caller.signal },
      500
    );
    setTimeout(() => caller.abort(cancelReason), 10);
    await assert.rejects(
      () => pending,
      (err: unknown) => err === cancelReason
    );

    const boom = new Error('network boom');
    globalThis.fetch = async () => {
      throw boom;
    };
    await assert.rejects(
      () => fetchWithTimeout('http://local.test', undefined, 50),
      (err: unknown) => err === boom
    );

    globalThis.fetch = (_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        signal?.addEventListener(
          'abort',
          () => reject(signal.reason ?? new Error('aborted')),
          { once: true }
        );
      });
    await assert.rejects(
      () => fetchWithTimeout('http://local.test', undefined, 0),
      (err: unknown) =>
        err instanceof RequestTimeoutError && err.timeoutMs === 1
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('withAbortableTimeout handles pre-aborted signals, non-Error reasons, and invalid timeouts', async () => {
  const pre = new AbortController();
  const preReason = new Error('already aborted');
  pre.abort(preReason);
  let operationSignal: AbortSignal | undefined;
  await assert.rejects(
    () =>
      withAbortableTimeout(
        (signal) => {
          operationSignal = signal;
          return new Promise<string>(() => {});
        },
        100,
        'msg',
        pre.signal
      ),
    (err: unknown) => err === preReason
  );
  assert.equal(operationSignal?.aborted, true);

  const preString = new AbortController();
  preString.abort('stop now');
  await assert.rejects(
    () =>
      withAbortableTimeout(
        () => new Promise<string>(() => {}),
        100,
        'msg',
        preString.signal
      ),
    (err: unknown) =>
      err instanceof Error &&
      err.name === 'AbortError' &&
      err.message === 'stop now'
  );

  const preEmpty = new AbortController();
  preEmpty.abort('');
  await assert.rejects(
    () =>
      withAbortableTimeout(
        () => new Promise<string>(() => {}),
        100,
        'msg',
        preEmpty.signal
      ),
    (err: unknown) =>
      err instanceof Error &&
      err.name === 'AbortError' &&
      err.message === 'The operation was aborted.'
  );

  const ac = new AbortController();
  assert.equal(await withAbortableTimeout(async () => 42, 500, 'timeout', ac.signal), 42);
  assert.equal(
    await withAbortableTimeout(async () => 'ok', Number.NaN, 'never'),
    'ok'
  );
  await assert.rejects(
    () =>
      withAbortableTimeout(
        () => new Promise<string>(() => {}),
        0,
        'zero timeout'
      ),
    (err: unknown) =>
      err instanceof RequestTimeoutError &&
      err.timeoutMs === 1 &&
      err.message === 'zero timeout'
  );
  const opErr = new Error('operation failed');
  await assert.rejects(
    () =>
      withAbortableTimeout(async () => {
        throw opErr;
      }, 100, 'timeout'),
    (err: unknown) => err === opErr
  );
});

test('isAllowedWebSocketOrigin ignores malformed allowlist entries and normalizes hosts/ports', () => {
  assert.equal(
    isAllowedWebSocketOrigin({
      originHeader: 'https://good.example.com',
      hostHeader: 'khuu.example.com',
      allowedOriginsEnv:
        'not a url, ftp://files.example.com, https://good.example.com/path/, ,',
      isProduction: true,
    }),
    true
  );
  assert.equal(
    isAllowedWebSocketOrigin({
      originHeader: 'https://bad.example.com',
      hostHeader: 'khuu.example.com',
      allowedOriginsEnv: 'not a url, ftp://files.example.com',
      isProduction: true,
    }),
    false
  );
  assert.equal(
    isAllowedWebSocketOrigin({
      originHeader: 'https://app.example.com',
      hostHeader: 'khuu.example.com',
      allowedOriginsEnv: 'HTTPS://APP.example.com/ignored',
      isProduction: true,
    }),
    true
  );
  assert.equal(
    isAllowedWebSocketOrigin({
      originHeader: 'ftp://files.example.com',
      hostHeader: 'khuu.example.com',
      allowedOriginsEnv: 'ftp://files.example.com',
      isProduction: false,
    }),
    false
  );
  assert.equal(
    isAllowedWebSocketOrigin({
      originHeader: 'http://khuu.example.com',
      hostHeader: 'khuu.example.com:80',
      isProduction: false,
    }),
    true
  );
  assert.equal(
    isAllowedWebSocketOrigin({
      originHeader: 'https://Khuu.Example.com',
      hostHeader: '  KHuu.example.com  ',
      isProduction: true,
    }),
    true
  );
  assert.equal(
    isAllowedWebSocketOrigin({
      originHeader: 'http://[::1]:3000',
      hostHeader: '[::1]:3000',
      isProduction: true,
    }),
    true
  );
  assert.equal(
    isAllowedWebSocketOrigin({
      originHeader: 'http://[::1]:3000',
      hostHeader: 'khuu.example.com',
      isProduction: true,
    }),
    false
  );
  assert.equal(
    isAllowedWebSocketOrigin({
      originHeader: 'http://[::1]:3000',
      hostHeader: 'khuu.example.com',
      isProduction: false,
    }),
    true
  );
});

test('resolveTrustedClientIp handles array/empty XFF, Cloudflare header shapes, and IPv6/private ranges', () => {
  assert.equal(
    resolveTrustedClientIp({
      headers: {
        'x-forwarded-for': ['1.1.1.1, 203.0.113.7', '2.2.2.2, 198.51.100.9'],
      },
      remoteAddress: '10.0.0.1',
    }),
    '198.51.100.9'
  );
  assert.equal(
    resolveTrustedClientIp({
      headers: { 'x-forwarded-for': ' ,  , ' },
      remoteAddress: ' 10.0.0.2 ',
    }),
    '10.0.0.2'
  );
  assert.equal(
    resolveTrustedClientIp({
      headers: { 'x-forwarded-for': '   ' },
      remoteAddress: '  ',
    }),
    'unknown'
  );
  assert.equal(
    resolveTrustedClientIp({ headers: {}, remoteAddress: undefined }),
    'unknown'
  );
  assert.equal(
    resolveTrustedClientIp({
      headers: {
        'cf-connecting-ip': '  ',
        'x-forwarded-for': '203.0.113.1',
      },
      remoteAddress: '10.0.0.1',
      trustCloudflare: true,
    }),
    '203.0.113.1'
  );
  assert.equal(
    resolveTrustedClientIp({
      headers: { 'cf-connecting-ip': ['1.2.3.4'] },
      remoteAddress: '10.0.0.1',
      trustCloudflare: true,
    }),
    '10.0.0.1'
  );
  assert.equal(
    resolveTrustedClientIp({
      headers: { 'cf-connecting-ip': ' 198.51.100.7 ' },
      remoteAddress: '8.8.8.8',
      trustCloudflare: true,
    }),
    '198.51.100.7'
  );

  for (const privateAddr of [
    '127.0.0.1',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:10.1.2.3',
    '10.1.2.3',
    '192.168.1.2',
    '169.254.1.2',
    'FC00::1',
    'fd12::1',
    'FE80::1',
    '172.16.0.1',
    '172.31.255.255',
  ]) {
    assert.equal(
      resolveTrustedClientIp({
        headers: { 'x-forwarded-for': '203.0.113.55' },
        remoteAddress: privateAddr,
      }),
      '203.0.113.55',
      `expected private proxy address ${privateAddr}`
    );
  }
  for (const publicAddr of [
    '8.8.8.8',
    '172.15.255.255',
    '172.32.0.1',
    '127.0.0.2',
    '2001:db8::1',
  ]) {
    assert.equal(
      resolveTrustedClientIp({
        headers: { 'x-forwarded-for': '203.0.113.55' },
        remoteAddress: publicAddr,
      }),
      publicAddr,
      `expected public peer ${publicAddr} to ignore XFF`
    );
  }
  assert.equal(
    resolveTrustedClientIp({
      headers: { 'x-forwarded-for': '203.0.113.55' },
      remoteAddress: '8.8.8.8',
      trustProxy: true,
    }),
    '203.0.113.55'
  );
});

test('SlidingWindowRateLimiter clamps options, truncates keys, defaults maxKeys, and handles timestamp boundaries', () => {
  const limiter = new SlidingWindowRateLimiter({
    maxRequests: 1,
    windowMs: 1000,
  });
  const keyA = `${'k'.repeat(128)}A`;
  const keyB = `${'k'.repeat(128)}B`;
  assert.equal(limiter.check(keyA, 1000).allowed, true);
  const blocked = limiter.check(keyB, 1100);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterMs, 1000);
  assert.equal(limiter.check(keyA, 1999).allowed, false);
  assert.equal(limiter.check(keyA, 2000).allowed, true);

  const emptyLimiter = new SlidingWindowRateLimiter({
    maxRequests: 1,
    windowMs: 1000,
  });
  assert.equal(emptyLimiter.check('', 500).allowed, true);
  assert.equal(emptyLimiter.check('unknown', 600).allowed, false);

  const clamped = new SlidingWindowRateLimiter({
    maxRequests: 1,
    windowMs: 60_000,
    maxKeys: 5,
  });
  for (let i = 0; i < 10; i++) clamped.check(`c-${i}`, 1000);
  assert.equal(clamped.check('c-0', 1100).allowed, false);

  const defaultLimiter = new SlidingWindowRateLimiter({
    maxRequests: 1,
    windowMs: 60_000,
  });
  for (let i = 0; i <= 1024; i++) {
    defaultLimiter.check(`key-${i}`, 1000 + i);
  }
  assert.equal(defaultLimiter.check('key-0', 3000).allowed, true);

  const defaults = new SlidingWindowRateLimiter({
    maxRequests: Number.NaN,
    windowMs: Number.NaN,
    maxKeys: Number.NaN,
  });
  for (let i = 0; i < 60; i++) {
    assert.equal(defaults.check('default-key', 5000).allowed, true);
  }
  assert.equal(defaults.check('default-key', 5000).allowed, false);

  const one = new SlidingWindowRateLimiter({ maxRequests: 0, windowMs: 500 });
  assert.equal(one.check('one', 1000).allowed, true);
  assert.equal(one.check('one', 1500).allowed, false);
  assert.equal(one.check('one', 2000).allowed, true);
});

