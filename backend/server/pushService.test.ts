import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getNotificationPolicy,
  isApnsConfigured,
  isApnsEnabled,
  resolveApnsConfig,
  sendWalkieNotification,
  type WalkieNotificationInput,
} from './pushService.ts';

const VALID_INPUT: WalkieNotificationInput = {
  roomCode: 'KH7M4P',
  senderSlot: 'creator',
  recipientSlot: 'partner',
  senderName: 'Alex',
  messageId: 'msg_notify_1',
  sourceLang: 'en',
  targetLang: 'th',
  translatedText: 'See you soon',
  createdAtMs: 1_765_860_025_000,
};

const CONFIGURED_ENV = {
  ENABLE_APNS: 'true',
  APNS_WEBHOOK_URL: 'https://hooks.example.test/khuu/walkie',
  APNS_BEARER_TOKEN: 'bridge-secret-token',
};

interface FetchCall {
  url: string;
  init: RequestInit | undefined;
}

function createFetchSpy(
  handler: (url: string, init: RequestInit | undefined) => Promise<Response>
): { fetchImpl: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (
    input: RequestInfo | URL,
    init?: RequestInit
  ): Promise<Response> => {
    const inputUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
        ? input.href
        : input.url;
    calls.push({ url: inputUrl, init });
    return handler(inputUrl, init);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

test('notification policy defaults to disabled realtime-only with no external delivery', async () => {
  const prevEnable = process.env.ENABLE_APNS;
  const prevUrl = process.env.APNS_WEBHOOK_URL;
  const prevToken = process.env.APNS_BEARER_TOKEN;
  delete process.env.ENABLE_APNS;
  delete process.env.APNS_WEBHOOK_URL;
  delete process.env.APNS_BEARER_TOKEN;
  try {
    assert.equal(isApnsEnabled(), false);
    assert.equal(isApnsConfigured(), false);
    const policy = getNotificationPolicy();
    assert.deepEqual(policy, {
      mode: 'realtime-only',
      apnsEnabled: false,
      apnsConfigured: false,
      provider: 'none',
      reason: 'disabled',
      timeoutMs: 5_000,
    });

    const { fetchImpl, calls } = createFetchSpy(async () => {
      throw new Error('Must not be called while disabled');
    });
    const result = await sendWalkieNotification(VALID_INPUT, {
      env: {},
      fetchImpl,
    });
    assert.deepEqual(result, { delivered: false, reason: 'disabled' });
    assert.equal(calls.length, 0);

    // Even an incomplete/invalid payload is gated by the disabled flag first.
    const invalidWhileDisabled = await sendWalkieNotification(
      { ...VALID_INPUT, roomCode: 'BAD' },
      { env: { ENABLE_APNS: 'false' }, fetchImpl }
    );
    assert.deepEqual(invalidWhileDisabled, {
      delivered: false,
      reason: 'disabled',
    });
    assert.equal(calls.length, 0);
  } finally {
    if (prevEnable === undefined) delete process.env.ENABLE_APNS;
    else process.env.ENABLE_APNS = prevEnable;
    if (prevUrl === undefined) delete process.env.APNS_WEBHOOK_URL;
    else process.env.APNS_WEBHOOK_URL = prevUrl;
    if (prevToken === undefined) delete process.env.APNS_BEARER_TOKEN;
    else process.env.APNS_BEARER_TOKEN = prevToken;
  }
});

test('ENABLE_APNS=true without a safe configured webhook is unconfigured and never calls fetch', async () => {
  const env = { ENABLE_APNS: 'true' };
  assert.equal(isApnsEnabled(env), true);
  assert.equal(isApnsConfigured(env), false);
  assert.deepEqual(getNotificationPolicy(env), {
    mode: 'realtime-only',
    apnsEnabled: true,
    apnsConfigured: false,
    provider: 'none',
    reason: 'unconfigured',
    timeoutMs: 5_000,
  });

  const { fetchImpl, calls } = createFetchSpy(async () => {
    throw new Error('Must not be called while unconfigured');
  });
  assert.deepEqual(
    await sendWalkieNotification(VALID_INPUT, { env, fetchImpl }),
    { delivered: false, reason: 'unconfigured' }
  );

  const invalidConfigs: Array<Record<string, string>> = [
    {
      ENABLE_APNS: 'true',
      APNS_WEBHOOK_URL: 'https://hooks.example.test/khuu/walkie',
    },
    {
      ENABLE_APNS: 'true',
      APNS_WEBHOOK_URL: 'http://hooks.example.test/khuu/walkie',
      APNS_BEARER_TOKEN: 'token',
    },
    {
      ENABLE_APNS: 'true',
      APNS_WEBHOOK_URL: 'https://user:pass@hooks.example.test/khuu/walkie',
      APNS_BEARER_TOKEN: 'token',
    },
    {
      ENABLE_APNS: 'true',
      APNS_WEBHOOK_URL: 'https://127.0.0.1/khuu/walkie',
      APNS_BEARER_TOKEN: 'token',
    },
    {
      ENABLE_APNS: 'true',
      APNS_WEBHOOK_URL: 'https://hooks.example.test/khuu/walkie\nHeader: evil',
      APNS_BEARER_TOKEN: 'token',
    },
    {
      ENABLE_APNS: 'true',
      APNS_WEBHOOK_URL: 'https://hooks.example.test/khuu/walkie',
      APNS_BEARER_TOKEN: 'bad token',
    },
  ];
  for (const invalid of invalidConfigs) {
    const config = resolveApnsConfig(invalid);
    assert.equal(config.enabled, true);
    assert.equal(config.configured, false);
    assert.equal(config.webhookUrl, null);
    assert.equal(config.bearerToken, null);
    const result = await sendWalkieNotification(VALID_INPUT, {
      env: invalid,
      fetchImpl,
    });
    assert.deepEqual(result, { delivered: false, reason: 'unconfigured' });
  }
  assert.equal(calls.length, 0);
});

test('configured webhook posts a sanitized payload with auth headers and bounded timeout config', async () => {
  const policy = getNotificationPolicy(CONFIGURED_ENV);
  assert.deepEqual(policy, {
    mode: 'apns-webhook',
    apnsEnabled: true,
    apnsConfigured: true,
    provider: 'apns-webhook',
    reason: 'configured',
    timeoutMs: 5_000,
  });
  assert.equal(
    resolveApnsConfig({ ...CONFIGURED_ENV, APNS_WEBHOOK_TIMEOUT_MS: '1' })
      .timeoutMs,
    10
  );
  assert.equal(
    resolveApnsConfig({
      ...CONFIGURED_ENV,
      APNS_WEBHOOK_TIMEOUT_MS: '999999',
    }).timeoutMs,
    30_000
  );
  assert.equal(
    resolveApnsConfig({
      ...CONFIGURED_ENV,
      APNS_WEBHOOK_TIMEOUT_MS: 'not-a-number',
    }).timeoutMs,
    5_000
  );

  const { fetchImpl, calls } = createFetchSpy(async () => {
    return new Response(JSON.stringify({ delivered: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  const dirtyText = `  hello\u0000\nworld ${'x'.repeat(300)}  `;
  const result = await sendWalkieNotification(
    {
      ...VALID_INPUT,
      roomCode: 'kh7m4p',
      senderName: 'Alex\u0007\nName',
      translatedText: dirtyText,
      messageId: 'msg_notify_1',
    },
    { env: CONFIGURED_ENV, fetchImpl }
  );
  assert.deepEqual(result, {
    delivered: true,
    provider: 'apns-webhook',
    status: 200,
  });
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.ok(call);
  assert.equal(call.url, 'https://hooks.example.test/khuu/walkie');
  assert.equal(call.init?.method, 'POST');
  const headers = call.init?.headers as Record<string, string>;
  assert.equal(headers['Content-Type'], 'application/json');
  assert.equal(headers.Authorization, 'Bearer bridge-secret-token');
  assert.equal(
    headers['Idempotency-Key'],
    'walkie:KH7M4P:partner:msg_notify_1'
  );
  const rawBody =
    typeof call.init?.body === 'string' ? call.init.body : '';
  assert.equal(rawBody.includes('bridge-secret-token'), false);
  const payload = JSON.parse(rawBody) as Record<string, unknown>;
  assert.equal(payload.type, 'walkie.message');
  assert.equal(payload.roomCode, 'KH7M4P');
  assert.equal(payload.senderSlot, 'creator');
  assert.equal(payload.recipientSlot, 'partner');
  assert.equal(payload.senderName, 'Alex Name');
  const preview = payload.preview;
  assert.equal(typeof preview, 'string');
  assert.ok((preview as string).startsWith('hello world xxx'));
  assert.ok((preview as string).length <= 240);
  for (let i = 0; i < (preview as string).length; i += 1) {
    const code = (preview as string).charCodeAt(i);
    assert.ok(code >= 0x20 && code !== 0x7f);
  }
  assert.equal(payload.deepLink, 'khuu://walkie?room=KH7M4P');
  assert.equal('deviceId' in payload, false);
  assert.equal('memberToken' in payload, false);
});

test('webhook timeout, malformed responses, HTTP errors, and network errors fail safely without throwing', async () => {
  const timeoutEnv = {
    ...CONFIGURED_ENV,
    APNS_WEBHOOK_TIMEOUT_MS: '20',
  };
  const hangingFetch = createFetchSpy(() => new Promise<Response>(() => {}));
  const startedAt = Date.now();
  const timeoutResult = await sendWalkieNotification(VALID_INPUT, {
    env: timeoutEnv,
    fetchImpl: hangingFetch.fetchImpl,
  });
  assert.deepEqual(timeoutResult, { delivered: false, reason: 'timeout' });
  assert.ok(Date.now() - startedAt < 2_000);

  const httpErrorFetch = createFetchSpy(
    async () => new Response('unavailable', { status: 503 })
  );
  assert.deepEqual(
    await sendWalkieNotification(VALID_INPUT, {
      env: CONFIGURED_ENV,
      fetchImpl: httpErrorFetch.fetchImpl,
    }),
    { delivered: false, reason: 'http_error', status: 503 }
  );

  const malformedTextFetch = createFetchSpy(
    async () => new Response('not-json', { status: 200 })
  );
  assert.deepEqual(
    await sendWalkieNotification(VALID_INPUT, {
      env: CONFIGURED_ENV,
      fetchImpl: malformedTextFetch.fetchImpl,
    }),
    { delivered: false, reason: 'malformed_response', status: 200 }
  );

  const malformedArrayFetch = createFetchSpy(
    async () => new Response('[]', { status: 200 })
  );
  assert.deepEqual(
    await sendWalkieNotification(VALID_INPUT, {
      env: CONFIGURED_ENV,
      fetchImpl: malformedArrayFetch.fetchImpl,
    }),
    { delivered: false, reason: 'malformed_response', status: 200 }
  );

  const rejectedFetch = createFetchSpy(
    async () => new Response(JSON.stringify({ ok: false }), { status: 200 })
  );
  assert.deepEqual(
    await sendWalkieNotification(VALID_INPUT, {
      env: CONFIGURED_ENV,
      fetchImpl: rejectedFetch.fetchImpl,
    }),
    { delivered: false, reason: 'provider_rejected', status: 200 }
  );

  const emptyAcceptedFetch = createFetchSpy(
    async () => new Response(null, { status: 204 })
  );
  assert.deepEqual(
    await sendWalkieNotification(VALID_INPUT, {
      env: CONFIGURED_ENV,
      fetchImpl: emptyAcceptedFetch.fetchImpl,
    }),
    { delivered: true, provider: 'apns-webhook', status: 204 }
  );

  const networkFetch = createFetchSpy(async () => {
    throw new Error('socket hang up');
  });
  assert.deepEqual(
    await sendWalkieNotification(VALID_INPUT, {
      env: CONFIGURED_ENV,
      fetchImpl: networkFetch.fetchImpl,
    }),
    { delivered: false, reason: 'network_error' }
  );
});

test('sendWalkieNotification rejects invalid payloads before any network call', async () => {
  const { fetchImpl, calls } = createFetchSpy(async () => {
    throw new Error('Must not be called for invalid input');
  });
  const invalidInputs: WalkieNotificationInput[] = [
    { ...VALID_INPUT, roomCode: 'ABC' },
    { ...VALID_INPUT, senderSlot: 'partner', recipientSlot: 'partner' },
    { ...VALID_INPUT, translatedText: '   \u0000 \n  ' },
  ];
  for (const input of invalidInputs) {
    assert.deepEqual(
      await sendWalkieNotification(input, {
        env: CONFIGURED_ENV,
        fetchImpl,
      }),
      { delivered: false, reason: 'invalid_input' }
    );
  }
  assert.equal(calls.length, 0);
});

function resolveWebhookUrlConfig(url: string, token = 'token') {
  return resolveApnsConfig({
    ENABLE_APNS: 'true',
    APNS_WEBHOOK_URL: url,
    APNS_BEARER_TOKEN: token,
  });
}

test('resolveApnsConfig rejects private/local IPv4 and IPv6 hosts while preserving current loopback-mapped IPv6 behavior', () => {
  const rejected = [
    'https://localhost/hook',
    'https://sub.localhost/hook',
    'https://printer.local/hook',
    'https://0.0.0.0/hook',
    'https://10.0.0.1/hook',
    'https://127.0.0.1/hook',
    'https://169.254.10.1/hook',
    'https://172.16.0.1/hook',
    'https://172.31.255.255/hook',
    'https://192.168.1.1/hook',
    'https://[::1]/hook',
    'https://[::]/hook',
    'https://[fe80::1]/hook',
    'https://[fc00::1]/hook',
    'https://[fd12::1]/hook',
  ];
  for (const url of rejected) {
    const config = resolveWebhookUrlConfig(url);
    assert.equal(config.configured, false, `${url} should be rejected`);
    assert.equal(config.webhookUrl, null);
    assert.equal(config.bearerToken, null);
  }

  const accepted = [
    'https://hooks.example.test/hook',
    'https://8.8.8.8/hook',
    'https://[2001:db8::1]/hook',
    // Current characterization of the known IPv6 edge gap: Node normalizes
    // [::ffff:127.0.0.1] to [::ffff:7f00:1], and fe90::/10 is not matched.
    'https://[::ffff:127.0.0.1]/hook',
    'https://[fe90::1]/hook',
  ];
  for (const url of accepted) {
    const config = resolveWebhookUrlConfig(url);
    assert.equal(config.configured, true, `${url} should be accepted`);
    assert.ok(config.webhookUrl);
  }
  const mapped = resolveWebhookUrlConfig('https://[::ffff:127.0.0.1]/hook');
  assert.equal(mapped.webhookUrl, 'https://[::ffff:7f00:1]/hook');
});

test('resolveApnsConfig enforces URL hash, length, whitespace/control, and token boundaries', () => {
  assert.equal(
    resolveWebhookUrlConfig('https://hooks.example.test/hook#frag').configured,
    false
  );
  assert.equal(
    resolveWebhookUrlConfig('https://hooks.example.test/hook#').configured,
    true
  );
  const prefix = 'https://hooks.example.test/';
  const exact = `${prefix}${'a'.repeat(2048 - prefix.length)}`;
  assert.equal(exact.length, 2048);
  assert.equal(resolveWebhookUrlConfig(exact).configured, true);
  assert.equal(resolveWebhookUrlConfig(`${exact}a`).configured, false);

  assert.equal(
    resolveWebhookUrlConfig('  https://hooks.example.test/hook  ').webhookUrl,
    'https://hooks.example.test/hook'
  );
  for (const bad of [
    'https://hooks.example.test/pa th',
    'https://hooks.example.test/hook\nnext',
    'https://hooks.example.test/hook\u007f',
    'https://hooks.example.test/hook\u0000',
    'https://user@hooks.example.test/hook',
  ]) {
    const config = resolveWebhookUrlConfig(bad);
    assert.equal(config.configured, false, `${JSON.stringify(bad)} should be rejected`);
  }

  assert.equal(
    resolveWebhookUrlConfig(
      'https://hooks.example.test/hook',
      't'.repeat(4096)
    ).configured,
    true
  );
  assert.equal(
    resolveWebhookUrlConfig(
      'https://hooks.example.test/hook',
      't'.repeat(4097)
    ).configured,
    false
  );
  assert.equal(
    resolveWebhookUrlConfig(
      'https://hooks.example.test/hook',
      'bad\u0000token'
    ).configured,
    false
  );
});

interface CapturedNotification {
  result: Awaited<ReturnType<typeof sendWalkieNotification>>;
  payload: Record<string, unknown>;
  headers: Record<string, string>;
  url: string;
}

async function captureNotification(
  input: WalkieNotificationInput,
  options: {
    nowMs?: number;
    createdAtMs?: number;
    env?: Record<string, string>;
    responseBody?: string;
  } = {}
): Promise<CapturedNotification> {
  let capturedUrl = '';
  let capturedHeaders: Record<string, string> = {};
  let capturedPayload: Record<string, unknown> = {};
  const { fetchImpl } = createFetchSpy(async (url, init) => {
    capturedUrl = url;
    capturedHeaders = init?.headers as Record<string, string>;
    const raw = typeof init?.body === 'string' ? init.body : '{}';
    capturedPayload = JSON.parse(raw) as Record<string, unknown>;
    return new Response(options.responseBody ?? JSON.stringify({ delivered: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  const effectiveInput: WalkieNotificationInput = {
    ...input,
    ...(options.createdAtMs !== undefined
      ? { createdAtMs: options.createdAtMs }
      : {}),
  };
  const result = await sendWalkieNotification(effectiveInput, {
    env: options.env ?? CONFIGURED_ENV,
    fetchImpl,
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
  });
  return {
    result,
    payload: capturedPayload,
    headers: capturedHeaders,
    url: capturedUrl,
  };
}

test('sendWalkieNotification omits invalid messageIds and sanitizes/omits language labels', async () => {
  for (const badId of ['', '   ', 'has space', 'bad/slash', 'm'.repeat(129)]) {
    const captured = await captureNotification({
      ...VALID_INPUT,
      messageId: badId,
    });
    assert.equal('messageId' in captured.payload, false);
    assert.equal('Idempotency-Key' in captured.headers, false);
  }

  const trimmed = await captureNotification({
    ...VALID_INPUT,
    messageId: '  msg_ok_1  ',
  });
  assert.equal(trimmed.payload.messageId, 'msg_ok_1');
  assert.equal(
    trimmed.headers['Idempotency-Key'],
    'walkie:KH7M4P:partner:msg_ok_1'
  );

  const langs = await captureNotification({
    ...VALID_INPUT,
    sourceLang: 'fr' as WalkieNotificationInput['sourceLang'],
    targetLang: 'th',
  });
  assert.equal('sourceLang' in langs.payload, false);
  assert.equal(langs.payload.targetLang, 'th');

  const langs2 = await captureNotification({
    ...VALID_INPUT,
    sourceLang: 'et',
    targetLang: 'xx' as WalkieNotificationInput['targetLang'],
  });
  assert.equal(langs2.payload.sourceLang, 'et');
  assert.equal('targetLang' in langs2.payload, false);

  const noLangs = await captureNotification({
    ...VALID_INPUT,
    sourceLang: undefined,
    targetLang: undefined,
  });
  assert.equal('sourceLang' in noLangs.payload, false);
  assert.equal('targetLang' in noLangs.payload, false);
});

test('sendWalkieNotification clamps names/previews and applies nowMs/createdAtMs fallbacks', async () => {
  const named = await captureNotification(
    {
      ...VALID_INPUT,
      senderName: '  A\u0000\n  ',
      translatedText: `  hello\tworld ${'x'.repeat(300)}  `,
    },
    { nowMs: 1234.9, createdAtMs: 9999 }
  );
  assert.equal(named.payload.senderName, 'A');
  assert.equal(named.payload.createdAtMs, 1234);
  assert.equal((named.payload.preview as string).length, 240);
  assert.ok((named.payload.preview as string).startsWith('hello world xxx'));

  const emptyName = await captureNotification(
    { ...VALID_INPUT, senderName: ' \u0000 \n ' },
    { nowMs: undefined, createdAtMs: 2000.8 }
  );
  assert.equal(emptyName.payload.senderName, 'Khuu');
  assert.equal(emptyName.payload.createdAtMs, 2000);

  const longName = await captureNotification(
    { ...VALID_INPUT, senderName: 'N'.repeat(80) },
    { nowMs: 500 }
  );
  assert.equal((longName.payload.senderName as string).length, 60);
  assert.equal(longName.payload.createdAtMs, 500);

  const before = Date.now();
  const nanNow = await captureNotification(VALID_INPUT, {
    nowMs: Number.NaN,
    createdAtMs: 2000,
  });
  const after = Date.now();
  assert.ok(
    typeof nanNow.payload.createdAtMs === 'number' &&
      nanNow.payload.createdAtMs >= before &&
      nanNow.payload.createdAtMs <= after,
    `NaN nowMs must fall back to Date.now(), got ${String(nanNow.payload.createdAtMs)}`
  );

  const beforeInf = Date.now();
  const infNow = await captureNotification(VALID_INPUT, {
    nowMs: Number.POSITIVE_INFINITY,
    createdAtMs: 2000,
  });
  assert.ok(
    typeof infNow.payload.createdAtMs === 'number' &&
      infNow.payload.createdAtMs >= beforeInf
  );

  const beforeNanCreated = Date.now();
  const nanCreated = await captureNotification(
    { ...VALID_INPUT, createdAtMs: Number.NaN },
    {}
  );
  const afterNanCreated = Date.now();
  assert.ok(
    typeof nanCreated.payload.createdAtMs === 'number' &&
      nanCreated.payload.createdAtMs >= beforeNanCreated &&
      nanCreated.payload.createdAtMs <= afterNanCreated
  );
});

test('sendWalkieNotification returns network_error when fetch is unavailable', async () => {
  const originalFetch = globalThis.fetch;
  try {
    Reflect.deleteProperty(globalThis, 'fetch');
    const result = await sendWalkieNotification(VALID_INPUT, {
      env: CONFIGURED_ENV,
    });
    assert.deepEqual(result, { delivered: false, reason: 'network_error' });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('sendWalkieNotification normalizes non-integer statuses and rejects malformed delivered/ok types', async () => {
  const nonIntegerStatuses = [200.5, Number.NaN, Number.POSITIVE_INFINITY, undefined];
  for (const status of nonIntegerStatuses) {
    const fakeResponse = {
      status,
      text: async (): Promise<string> => '',
    } as unknown as Response;
    const { fetchImpl } = createFetchSpy(async () => fakeResponse);
    assert.deepEqual(
      await sendWalkieNotification(VALID_INPUT, {
        env: CONFIGURED_ENV,
        fetchImpl,
      }),
      { delivered: false, reason: 'http_error', status: 0 }
    );
  }

  const malformedBodies = [
    JSON.stringify({ delivered: 'yes' }),
    JSON.stringify({ delivered: null }),
    JSON.stringify({ delivered: 0 }),
    JSON.stringify({ ok: 1 }),
    JSON.stringify({ ok: null }),
    JSON.stringify({ delivered: true, ok: 'true' }),
    'null',
    '"text"',
    '123',
    'true',
  ];
  for (const body of malformedBodies) {
    const { fetchImpl } = createFetchSpy(
      async () => new Response(body, { status: 200 })
    );
    assert.deepEqual(
      await sendWalkieNotification(VALID_INPUT, {
        env: CONFIGURED_ENV,
        fetchImpl,
      }),
      { delivered: false, reason: 'malformed_response', status: 200 },
      body
    );
  }

  const acceptedEmptyObject = await captureNotification(VALID_INPUT, {
    responseBody: '{}',
  });
  assert.deepEqual(acceptedEmptyObject.result, {
    delivered: true,
    provider: 'apns-webhook',
    status: 200,
  });
  const deliveredFalse = await captureNotification(VALID_INPUT, {
    responseBody: JSON.stringify({ delivered: false }),
  });
  assert.deepEqual(deliveredFalse.result, {
    delivered: false,
    reason: 'provider_rejected',
    status: 200,
  });
  const mixedFalse = await captureNotification(VALID_INPUT, {
    responseBody: JSON.stringify({ delivered: true, ok: false }),
  });
  assert.deepEqual(mixedFalse.result, {
    delivered: false,
    reason: 'provider_rejected',
    status: 200,
  });
});

test('sendWalkieNotification truncates response text to 16 KB and tolerates non-string/missing text methods', async () => {
  const paddedValid = await captureNotification(VALID_INPUT, {
    responseBody: `${JSON.stringify({ delivered: true })}${' '.repeat(20_000)}`,
  });
  assert.deepEqual(paddedValid.result, {
    delivered: true,
    provider: 'apns-webhook',
    status: 200,
  });

  const truncatedJson = await captureNotification(VALID_INPUT, {
    responseBody: `{"delivered":true,"pad":"${'x'.repeat(20_000)}"}`,
  });
  assert.deepEqual(truncatedJson.result, {
    delivered: false,
    reason: 'malformed_response',
    status: 200,
  });

  const nonStringText = {
    status: 200,
    text: async (): Promise<unknown> => 123,
  } as unknown as Response;
  const missingText = { status: 200 } as unknown as Response;
  for (const fake of [nonStringText, missingText]) {
    const { fetchImpl } = createFetchSpy(async () => fake);
    assert.deepEqual(
      await sendWalkieNotification(VALID_INPUT, {
        env: CONFIGURED_ENV,
        fetchImpl,
      }),
      { delivered: true, provider: 'apns-webhook', status: 200 }
    );
  }
});
