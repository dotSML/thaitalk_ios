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
