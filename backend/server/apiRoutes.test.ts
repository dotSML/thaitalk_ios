import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import { registerApiRoutes, sanitizeAudioMimeType } from './apiRoutes.ts';
import { securityHeadersMiddleware } from './httpSecurity.ts';
import {
  createMetricsRegistry,
  type MetricsRegistry,
} from './metrics.ts';
import { WalkieStore } from './walkieStore.ts';

async function withEnv<T>(
  overrides: Record<string, string | undefined>,
  run: () => Promise<T>
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function withTestServer(
  run: (baseUrl: string) => Promise<void>,
  options?: {
    walkieStore?: WalkieStore;
    metrics?: MetricsRegistry;
    getWalkieActiveRooms?: () => number;
  }
): Promise<void> {
  const app = express();
  app.disable('x-powered-by');
  app.use(securityHeadersMiddleware);
  app.use('/api/voice-turn', express.json({ limit: '15mb' }));
  app.use(express.json({ limit: '512kb' }));

  registerApiRoutes(app, {
    walkieStore: options?.walkieStore,
    ...(options?.metrics ? { metrics: options.metrics } : {}),
    ...(options?.getWalkieActiveRooms
      ? { getWalkieActiveRooms: options.getWalkieActiveRooms }
      : {}),
  });
  app.all('/api/*', (_req, res) => {
    res.status(404).json({ error: 'API route not found.' });
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Failed to bind ephemeral port.');
  }

  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('Express API serves security headers, health, and JSON 404 for unknown or removed /api routes', async () => {
  await withTestServer(async (baseUrl) => {
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(healthRes.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(
      healthRes.headers.get('referrer-policy'),
      'strict-origin-when-cross-origin'
    );
    assert.equal(healthRes.headers.get('x-powered-by'), null);
    const healthBody = (await healthRes.json()) as { ok?: boolean };
    assert.equal(healthBody.ok, true);

    const missingRes = await fetch(`${baseUrl}/api/does-not-exist`);
    assert.equal(missingRes.status, 404);
    assert.match(missingRes.headers.get('content-type') ?? '', /application\/json/);
    const missingBody = (await missingRes.json()) as { error?: string };
    assert.equal(missingBody.error, 'API route not found.');

    const removedEndpoints: Array<[string, string]> = [
      ['GET', '/api/version'],
      ['GET', '/api/auth/status'],
      ['POST', '/api/auth/session'],
      ['DELETE', '/api/auth/session'],
      ['GET', '/api/push/vapid-public-key'],
      ['POST', '/api/push/send'],
      ['POST', '/api/walkie/rooms/KH7M4P/push/test'],
    ];
    for (const [method, route] of removedEndpoints) {
      const res = await fetch(`${baseUrl}${route}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: method === 'GET' ? undefined : JSON.stringify({ token: 'x' }),
      });
      assert.equal(res.status, 404, `${method} ${route} should be removed`);
    }
  });
});

test('sanitizeAudioMimeType defaults to audio/wav and rejects removed browser audio/webm', () => {
  assert.equal(sanitizeAudioMimeType(undefined), 'audio/wav');
  assert.equal(sanitizeAudioMimeType('audio/webm'), 'audio/wav');
  assert.equal(sanitizeAudioMimeType('audio/webm;codecs=opus'), 'audio/wav');
  assert.equal(sanitizeAudioMimeType('audio/wav; rate=16000'), 'audio/wav');
  assert.equal(sanitizeAudioMimeType('AUDIO/MP4'), 'audio/mp4');
});

test('POST /api/translate, /api/tts, and /api/voice-turn validate boundaries cleanly with 400', async () => {
  await withTestServer(async (baseUrl) => {
    const emptyTranslate = await fetch(`${baseUrl}/api/translate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '   ', sourceLang: 'en', targetLang: 'th' }),
    });
    assert.equal(emptyTranslate.status, 400);

    const longTranslate = await fetch(`${baseUrl}/api/translate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'a'.repeat(2005),
        sourceLang: 'en',
        targetLang: 'th',
      }),
    });
    assert.equal(longTranslate.status, 400);

    const emptyTts = await fetch(`${baseUrl}/api/tts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '', targetLang: 'th' }),
    });
    assert.equal(emptyTts.status, 400);

    const badMimeVoice = await fetch(`${baseUrl}/api/voice-turn`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        audioBase64: 'AAAA',
        mimeType: 'text/html',
        sourceLang: 'en',
        targetLang: 'th',
      }),
    });
    assert.equal(badMimeVoice.status, 400);
  });
});

test('GET /api/live-capabilities reflects dynamic process.env booleans with Cache-Control: no-store and zero secret leakage', async () => {
  const prevSoniox = process.env.SONIOX_API_KEY;
  const prevGemini = process.env.GEMINI_API_KEY;
  const prevAnthropic = process.env.ANTHROPIC_API_KEY;
  const prevOpenRouter = process.env.OPENROUTER_API_KEY;
  const prevDisableDevConfig = process.env.DISABLE_CLIENT_DEV_CONFIG;

  try {
    await withTestServer(async (baseUrl) => {
      // Case 1: Gemini configured, Soniox absent, Anthropic/OpenRouter "unused" -> Gemini models available (NOT gated by soniox)
      delete process.env.SONIOX_API_KEY;
      delete process.env.DISABLE_CLIENT_DEV_CONFIG;
      process.env.GEMINI_API_KEY = 'gm_secret_value_do_not_leak';
      process.env.ANTHROPIC_API_KEY = 'unused';
      process.env.OPENROUTER_API_KEY = 'unused';

      const res1 = await fetch(`${baseUrl}/api/live-capabilities`);
      assert.equal(res1.status, 200);
      assert.match(res1.headers.get('cache-control') ?? '', /no-store/);
      const raw1 = await res1.text();
      assert.doesNotMatch(raw1, /gm_secret_value_do_not_leak/);
      const body1 = JSON.parse(raw1) as {
        providers: {
          soniox: boolean;
          gemini: boolean;
          anthropic: boolean;
          openrouter: boolean;
          apple: boolean;
        };
        defaultModel: string;
        models: Array<{
          id: string;
          provider: string;
          pipeline: string;
          available: boolean;
          supportsGathering: boolean;
          supportsTtsSelection: boolean;
        }>;
        defaultTts: string;
        ttsBackends: Array<{ id: string; provider: string; available: boolean }>;
        defaultStt: string;
        sttBackends: Array<{
          id: string;
          provider: string;
          available: boolean;
          supportsDiarization: boolean;
          supportsConfidence: boolean;
        }>;
        defaultProModel: string;
        proModels: Array<{ id: string; provider: string; available: boolean }>;
        devConfigEnabled: boolean;
      };
      const expectedModels = (p: {
        soniox: boolean;
        gemini: boolean;
        anthropic: boolean;
        openrouter: boolean;
        apple: boolean;
      }) => [
        {
          id: 'soniox_sts_v6',
          provider: 'soniox',
          pipeline: 'soniox-direct',
          available: p.soniox,
          supportsGathering: true,
          supportsTtsSelection: true,
          supportsSttSelection: false,
        },
        {
          id: 'soniox_gemini_polish',
          provider: 'soniox',
          pipeline: 'soniox-gemini-polish',
          available: p.soniox,
          supportsGathering: true,
          supportsTtsSelection: true,
          supportsSttSelection: false,
        },
        {
          id: 'gemini_live_translate',
          provider: 'gemini',
          pipeline: 'gemini-live-translate',
          available: p.gemini,
          supportsGathering: false,
          supportsTtsSelection: false,
          supportsSttSelection: false,
        },
        {
          id: 'apple_offline',
          provider: 'apple',
          pipeline: 'apple-offline',
          available: p.apple,
          supportsGathering: false,
          supportsTtsSelection: false,
          supportsSttSelection: false,
        },
        {
          id: 'soniox-direct',
          provider: 'soniox',
          pipeline: 'soniox-direct',
          available: p.soniox,
          supportsGathering: false,
          supportsTtsSelection: true,
          supportsSttSelection: false,
        },
        {
          id: 'gemini-live-1',
          provider: 'gemini',
          pipeline: 'gemini-live-native',
          available: p.gemini,
          supportsGathering: false,
          supportsTtsSelection: false,
          supportsSttSelection: true,
        },
        {
          id: 'gemini-live-1-full',
          provider: 'gemini',
          pipeline: 'gemini-live-native-full',
          available: p.gemini,
          supportsGathering: false,
          supportsTtsSelection: false,
          supportsSttSelection: false,
        },
        {
          id: 'gemini-live-duplex-1',
          provider: 'gemini',
          pipeline: 'gemini-live-duplex',
          available: p.gemini,
          supportsGathering: false,
          supportsTtsSelection: false,
          supportsSttSelection: false,
          experimental: true,
        },
        {
          id: 'gemini-4-helium',
          provider: 'gemini',
          pipeline: 'llm-tts',
          available: p.gemini,
          supportsGathering: true,
          supportsTtsSelection: true,
          supportsSttSelection: true,
        },
        {
          id: 'gemini-4-neon',
          provider: 'gemini',
          pipeline: 'llm-tts',
          available: p.gemini,
          supportsGathering: true,
          supportsTtsSelection: true,
          supportsSttSelection: true,
        },
        {
          id: 'claude-haiku-5-5',
          provider: 'anthropic',
          pipeline: 'llm-tts',
          available: p.anthropic,
          supportsGathering: true,
          supportsTtsSelection: true,
          supportsSttSelection: true,
        },
        {
          id: 'gpt-6-luna-fast',
          provider: 'openrouter',
          pipeline: 'llm-tts',
          available: p.openrouter,
          supportsGathering: true,
          supportsTtsSelection: true,
          supportsSttSelection: true,
        },
      ];
      assert.deepEqual(body1.providers, {
        soniox: false,
        gemini: true,
        anthropic: false,
        openrouter: false,
        apple: true,
      });
      assert.equal(body1.defaultModel, 'soniox_gemini_polish');
      assert.deepEqual(body1.models, expectedModels(body1.providers));
      assert.equal(body1.defaultTts, 'soniox-tts-rt-v2');
      assert.deepEqual(body1.ttsBackends, [
        { id: 'gemini-3.8-tts', provider: 'gemini', available: true },
        { id: 'soniox-tts-rt-v2', provider: 'soniox', available: false },
      ]);
      assert.equal(body1.defaultStt, 'soniox-stt-rt-v6');
      assert.deepEqual(body1.sttBackends, [
        {
          id: 'soniox-stt-rt-v6',
          provider: 'soniox',
          available: false,
          supportsDiarization: true,
          supportsConfidence: true,
        },
        {
          id: 'gemini-transcribe-live-1',
          provider: 'gemini',
          available: true,
          supportsDiarization: false,
          supportsConfidence: false,
        },
      ]);
      assert.equal(body1.defaultProModel, 'soniox_gemini_polish');
      assert.deepEqual(body1.proModels, [
        { id: 'gemini-4-helium', provider: 'gemini', available: true },
        { id: 'gemini-4-neon', provider: 'gemini', available: true },
        { id: 'claude-haiku-5-5', provider: 'anthropic', available: false },
        { id: 'gpt-6-luna-fast', provider: 'openrouter', available: false },
      ]);
      assert.equal(body1.devConfigEnabled, true);

      // Case 2: Dynamic env flip -> Soniox + Anthropic + OpenRouter configured, Gemini "unused", DISABLE_CLIENT_DEV_CONFIG=1
      process.env.SONIOX_API_KEY = 'sk_soniox_secret_do_not_leak';
      process.env.GEMINI_API_KEY = 'unused';
      process.env.ANTHROPIC_API_KEY = 'sk_ant_secret_do_not_leak';
      process.env.OPENROUTER_API_KEY = 'sk_or_secret_do_not_leak';
      process.env.DISABLE_CLIENT_DEV_CONFIG = '1';

      const res2 = await fetch(`${baseUrl}/api/live-capabilities`);
      assert.equal(res2.status, 200);
      assert.match(res2.headers.get('cache-control') ?? '', /no-store/);
      const raw2 = await res2.text();
      assert.doesNotMatch(raw2, /sk_soniox_secret_do_not_leak/);
      assert.doesNotMatch(raw2, /sk_ant_secret_do_not_leak/);
      assert.doesNotMatch(raw2, /sk_or_secret_do_not_leak/);
      const body2 = JSON.parse(raw2) as typeof body1;
      assert.deepEqual(body2.providers, {
        soniox: true,
        gemini: false,
        anthropic: true,
        openrouter: true,
        apple: true,
      });
      assert.equal(body2.defaultModel, 'soniox_gemini_polish');
      assert.deepEqual(body2.models, expectedModels(body2.providers));
      assert.equal(body2.defaultTts, 'soniox-tts-rt-v2');
      assert.deepEqual(body2.ttsBackends, [
        { id: 'gemini-3.8-tts', provider: 'gemini', available: false },
        { id: 'soniox-tts-rt-v2', provider: 'soniox', available: true },
      ]);
      assert.equal(body2.defaultProModel, 'soniox_gemini_polish');
      assert.deepEqual(body2.proModels, [
        { id: 'gemini-4-helium', provider: 'gemini', available: false },
        { id: 'gemini-4-neon', provider: 'gemini', available: false },
        { id: 'claude-haiku-5-5', provider: 'anthropic', available: true },
        { id: 'gpt-6-luna-fast', provider: 'openrouter', available: true },
      ]);
      assert.equal(body2.devConfigEnabled, false);
    });
  } finally {
    if (prevSoniox === undefined) delete process.env.SONIOX_API_KEY;
    else process.env.SONIOX_API_KEY = prevSoniox;
    if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGemini;
    if (prevAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevAnthropic;
    if (prevOpenRouter === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = prevOpenRouter;
    if (prevDisableDevConfig === undefined) {
      delete process.env.DISABLE_CLIENT_DEV_CONFIG;
    } else {
      process.env.DISABLE_CLIENT_DEV_CONFIG = prevDisableDevConfig;
    }
  }
});

test('KHUU_API_TOKEN protects AI routes with Bearer auth while keeping /api/health open', async () => {
  const prevApiToken = process.env.KHUU_API_TOKEN;
  process.env.KHUU_API_TOKEN = 'test-khuu-bearer-token-123';
  try {
    await withTestServer(async (baseUrl) => {
      const healthRes = await fetch(`${baseUrl}/api/health`);
      assert.equal(healthRes.status, 200);

      const blockedCap = await fetch(`${baseUrl}/api/live-capabilities`);
      assert.equal(blockedCap.status, 401);

      const wrongBearer = await fetch(`${baseUrl}/api/live-capabilities`, {
        headers: { Authorization: 'Bearer wrong-token' },
      });
      assert.equal(wrongBearer.status, 401);

      const bearerCap = await fetch(`${baseUrl}/api/live-capabilities`, {
        headers: { Authorization: 'Bearer test-khuu-bearer-token-123' },
      });
      assert.equal(bearerCap.status, 200);
    });
  } finally {
    if (prevApiToken === undefined) delete process.env.KHUU_API_TOKEN;
    else process.env.KHUU_API_TOKEN = prevApiToken;
  }
});

test('POST /api/tts aborts guardrail-violating commentary before synthesis and returns 422', async () => {
  await withTestServer(async (baseUrl) => {
    const metaRes = await fetch(`${baseUrl}/api/tts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'ความหมายแฝงของคำนี้คือความสุภาพและใช้กับผู้ชายในภาษาไทย',
        targetLang: 'th',
      }),
    });
    assert.equal(metaRes.status, 422);
    const metaBody = (await metaRes.json()) as { error?: string };
    assert.match(metaBody.error ?? '', /safety validation/i);

    const declinedRes = await fetch(`${baseUrl}/api/tts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'สวัสดีครับ — This phrase carries a warm Thai nuance that softens the greeting.',
        targetLang: 'th',
      }),
    });
    assert.equal(declinedRes.status, 422);
  });
});

test('production server without KHUU_API_TOKEN fails closed: health 200, ready 503 with reason, protected routes 503', async () => {
  const prevNodeEnv = process.env.NODE_ENV;
  const prevLifecycle = process.env.npm_lifecycle_event;
  const prevToken = process.env.KHUU_API_TOKEN;
  try {
    process.env.NODE_ENV = 'production';
    delete process.env.npm_lifecycle_event;
    delete process.env.KHUU_API_TOKEN;

    await withTestServer(
      async (baseUrl) => {
        const healthRes = await fetch(`${baseUrl}/api/health`);
        assert.equal(healthRes.status, 200);
        assert.equal(((await healthRes.json()) as { ok?: boolean }).ok, true);

        const readyRes = await fetch(`${baseUrl}/api/ready`);
        assert.equal(readyRes.status, 503);
        const readyBody = (await readyRes.json()) as {
          ok?: boolean;
          reason?: string;
        };
        assert.equal(readyBody.ok, false);
        assert.match(readyBody.reason ?? '', /KHUU_API_TOKEN|auth/i);

        const protectedRequests: Array<[string, string, unknown?]> = [
          ['GET', '/api/live-capabilities'],
          ['POST', '/api/translate', { text: 'hello', sourceLang: 'en', targetLang: 'th' }],
          ['POST', '/api/voice-turn', { audioBase64: 'AAAA' }],
          ['POST', '/api/tts', { text: 'hello', targetLang: 'th' }],
          ['POST', '/api/phonetic-enrich', { thaiText: 'สวัสดี' }],
        ];
        for (const [method, route, body] of protectedRequests) {
          const res = await fetch(`${baseUrl}${route}`, {
            method,
            headers:
              body === undefined ? undefined : { 'Content-Type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body),
          });
          assert.equal(res.status, 503, `${method} ${route}`);
          const parsed = (await res.json()) as { error?: string };
          assert.match(parsed.error ?? '', /auth not configured/i, `${method} ${route}`);
        }


        const unknownRes = await fetch(`${baseUrl}/api/unknown-route`);
        assert.equal(unknownRes.status, 404);
        assert.match(unknownRes.headers.get('content-type') ?? '', /application\/json/);
      }
    );

    process.env.KHUU_API_TOKEN = 'production-ready-token';
    await withTestServer(
      async (baseUrl) => {
        const healthRes = await fetch(`${baseUrl}/api/health`);
        assert.equal(healthRes.status, 200);
        const readyRes = await fetch(`${baseUrl}/api/ready`);
        assert.equal(readyRes.status, 200);
        const capRes = await fetch(`${baseUrl}/api/live-capabilities`, {
          headers: { Authorization: 'Bearer production-ready-token' },
        });
        assert.equal(capRes.status, 200);
      }
    );
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevLifecycle === undefined) delete process.env.npm_lifecycle_event;
    else process.env.npm_lifecycle_event = prevLifecycle;
    if (prevToken === undefined) delete process.env.KHUU_API_TOKEN;
    else process.env.KHUU_API_TOKEN = prevToken;
  }
});

test('Walkie member tokens are rejected on AI routes by default and accepted only when ALLOW_WALKIE_TOKEN_FOR_AI=1', async () => {
  const prevToken = process.env.KHUU_API_TOKEN;
  const prevFlag = process.env.ALLOW_WALKIE_TOKEN_FOR_AI;
  const store = new WalkieStore(':memory:');
  const created = store.createRoom({
    deviceId: 'dev_walkie_matrix01',
    displayName: 'Alex',
    lang: 'en',
  });
  process.env.KHUU_API_TOKEN = 'api-token-for-walkie-matrix';
  delete process.env.ALLOW_WALKIE_TOKEN_FOR_AI;
  const originalWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  try {
    await withTestServer(
      async (baseUrl) => {
        const capDefault = await fetch(`${baseUrl}/api/live-capabilities`, {
          headers: { 'X-Walkie-Token': created.memberToken },
        });
        assert.equal(capDefault.status, 401);

        const translateDefault = await fetch(`${baseUrl}/api/translate`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Walkie-Token': created.memberToken,
          },
          body: JSON.stringify({ text: 'hello', sourceLang: 'en', targetLang: 'th' }),
        });
        assert.equal(translateDefault.status, 401);

        const capApi = await fetch(`${baseUrl}/api/live-capabilities`, {
          headers: { Authorization: 'Bearer api-token-for-walkie-matrix' },
        });
        assert.equal(capApi.status, 200);

        process.env.ALLOW_WALKIE_TOKEN_FOR_AI = '1';
        const capLegacy = await fetch(`${baseUrl}/api/live-capabilities`, {
          headers: { 'X-Walkie-Token': created.memberToken },
        });
        assert.equal(capLegacy.status, 200);
        const capLegacyAgain = await fetch(`${baseUrl}/api/live-capabilities`, {
          headers: { 'X-Walkie-Token': created.memberToken },
        });
        assert.equal(capLegacyAgain.status, 200);
        assert.ok(warnings.length <= 1);

        // Walkie token accepted on AI route passes auth; empty input hits 400 validation.
        const translateLegacy = await fetch(`${baseUrl}/api/translate`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Walkie-Token': created.memberToken,
          },
          body: JSON.stringify({ text: '   ', sourceLang: 'en', targetLang: 'th' }),
        });
        assert.equal(translateLegacy.status, 400);

      },
      { walkieStore: store }
    );
  } finally {
    console.warn = originalWarn;
    store.close();
    if (prevToken === undefined) delete process.env.KHUU_API_TOKEN;
    else process.env.KHUU_API_TOKEN = prevToken;
    if (prevFlag === undefined) delete process.env.ALLOW_WALKIE_TOKEN_FOR_AI;
    else process.env.ALLOW_WALKIE_TOKEN_FOR_AI = prevFlag;
  }
});

test('GET /metrics serves Prometheus exposition with scrape headers and walkie gauge', async () => {
  await withEnv(
    {
      NODE_ENV: 'development',
      npm_lifecycle_event: undefined,
      METRICS_TOKEN: undefined,
      KHUU_METRICS_TOKEN: undefined,
    },
    async () => {
      const registry = createMetricsRegistry();
      await withTestServer(
        async (baseUrl) => {
          const res = await fetch(`${baseUrl}/metrics`);
          assert.equal(res.status, 200);
          assert.equal(
            res.headers.get('content-type'),
            'text/plain; version=0.0.4; charset=utf-8'
          );
          assert.equal(res.headers.get('cache-control'), 'no-store');
          const body = await res.text();
          assert.match(body, /^# HELP khuu_live_ttft_ms /m);
          assert.match(body, /^# TYPE khuu_live_ttft_ms histogram$/m);
          assert.match(body, /^khuu_ws_active_sessions 0$/m);
          assert.match(body, /^khuu_walkie_active_rooms 4$/m);

          const missing = await fetch(`${baseUrl}/api/not-a-real-route`);
          assert.equal(missing.status, 404);
          assert.match(
            missing.headers.get('content-type') ?? '',
            /application\/json/
          );
        },
        { metrics: registry, getWalkieActiveRooms: () => 4 }
      );
    }
  );
});

test('GET /metrics requires bearer token when METRICS_TOKEN or KHUU_METRICS_TOKEN is configured', async () => {
  await withEnv(
    {
      NODE_ENV: 'development',
      npm_lifecycle_event: undefined,
      METRICS_TOKEN: 'metrics-secret-token',
      KHUU_METRICS_TOKEN: undefined,
    },
    async () => {
      await withTestServer(
        async (baseUrl) => {
          const missing = await fetch(`${baseUrl}/metrics`);
          assert.equal(missing.status, 401);
          assert.equal(missing.headers.get('cache-control'), 'no-store');
          assert.equal(missing.headers.get('www-authenticate'), 'Bearer');
          const missingBody = (await missing.json()) as {
            error?: string;
            authRequired?: boolean;
          };
          assert.match(missingBody.error ?? '', /Authentication required/);
          assert.equal(missingBody.authRequired, true);

          const wrong = await fetch(`${baseUrl}/metrics`, {
            headers: { Authorization: 'Bearer wrong-token' },
          });
          assert.equal(wrong.status, 401);

          const ok = await fetch(`${baseUrl}/metrics`, {
            headers: { Authorization: 'Bearer metrics-secret-token' },
          });
          assert.equal(ok.status, 200);
          assert.match(
            ok.headers.get('content-type') ?? '',
            /^text\/plain; version=0\.0\.4; charset=utf-8$/
          );
          assert.match(await ok.text(), /^# HELP khuu_ws_active_sessions /m);
        },
        { metrics: createMetricsRegistry() }
      );
    }
  );

  await withEnv(
    {
      NODE_ENV: 'production',
      npm_lifecycle_event: undefined,
      TRUST_PROXY: '1',
      METRICS_TOKEN: undefined,
      KHUU_METRICS_TOKEN: 'fallback-metrics-token',
    },
    async () => {
      await withTestServer(
        async (baseUrl) => {
          const missing = await fetch(`${baseUrl}/metrics`);
          assert.equal(missing.status, 401);

          // Valid token authorizes scrapes even when the client IP is public.
          const ok = await fetch(`${baseUrl}/metrics`, {
            headers: {
              Authorization: 'Bearer fallback-metrics-token',
              'X-Forwarded-For': '203.0.113.10',
            },
          });
          assert.equal(ok.status, 200);
        },
        { metrics: createMetricsRegistry() }
      );
    }
  );
});

test('GET /metrics in production without token allows private clients and rejects public clients', async () => {
  await withEnv(
    {
      NODE_ENV: 'production',
      npm_lifecycle_event: undefined,
      TRUST_PROXY: '1',
      METRICS_TOKEN: undefined,
      KHUU_METRICS_TOKEN: undefined,
    },
    async () => {
      await withTestServer(
        async (baseUrl) => {
          const loopback = await fetch(`${baseUrl}/metrics`);
          assert.equal(loopback.status, 200);

          const privateRes = await fetch(`${baseUrl}/metrics`, {
            headers: { 'X-Forwarded-For': '10.73.20.15' },
          });
          assert.equal(privateRes.status, 200);

          const publicRes = await fetch(`${baseUrl}/metrics`, {
            headers: { 'X-Forwarded-For': '203.0.113.10' },
          });
          assert.equal(publicRes.status, 403);
          assert.equal(publicRes.headers.get('cache-control'), 'no-store');
          assert.match(
            publicRes.headers.get('content-type') ?? '',
            /application\/json/
          );
          const publicBody = (await publicRes.json()) as { error?: string };
          assert.match(publicBody.error ?? '', /private or loopback/i);
        },
        { metrics: createMetricsRegistry() }
      );
    }
  );
});

test('API routes record guardrail interventions and translation turn durations', async () => {
  await withEnv(
    {
      NODE_ENV: 'development',
      npm_lifecycle_event: undefined,
      METRICS_TOKEN: undefined,
      KHUU_METRICS_TOKEN: undefined,
      GEMINI_API_KEY: undefined,
    },
    async () => {
      const registry = createMetricsRegistry();
      await withTestServer(
        async (baseUrl) => {
          const ttsRes = await fetch(`${baseUrl}/api/tts`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              text: 'ความหมายแฝงของคำนี้คือความสุภาพและใช้กับผู้ชายในภาษาไทย',
              targetLang: 'th',
            }),
          });
          assert.equal(ttsRes.status, 422);
          let body = registry.render();
          assert.match(
            body,
            /^khuu_guardrail_intervention_total\{action="rejected",provider="gemini",reason="meta_commentary"\} 1$/m
          );

          // Missing provider configuration fails fast, but the attempted
          // /api/translate and /api/voice-turn turns are still observed.
          const translateRes = await fetch(`${baseUrl}/api/translate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              text: 'Hello there',
              sourceLang: 'en',
              targetLang: 'th',
            }),
          });
          assert.equal(translateRes.status, 503);
          body = registry.render();
          assert.match(
            body,
            /^khuu_turn_translation_duration_ms_count\{language_pair="en-th",provider="gemini"\} 1$/m
          );
          assert.match(
            body,
            /^khuu_turn_translation_duration_ms_bucket\{language_pair="en-th",le="\+Inf",provider="gemini"\} 1$/m
          );

          const voiceRes = await fetch(`${baseUrl}/api/voice-turn`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              audioBase64: 'A'.repeat(64),
              mimeType: 'audio/wav',
              sourceLang: 'en',
              targetLang: 'th',
            }),
          });
          assert.equal(voiceRes.status, 503);
          body = registry.render();
          assert.match(
            body,
            /^khuu_turn_translation_duration_ms_count\{language_pair="en-th",provider="gemini"\} 2$/m
          );
          assert.match(
            body,
            /^khuu_turn_translation_duration_ms_bucket\{language_pair="en-th",le="\+Inf",provider="gemini"\} 2$/m
          );
        },
        { metrics: registry }
      );
    }
  );
});

test('POST /api/voice-turn skips Gemini TTS for noop translation with empty text and emits zero-PII telemetry', async () => {
  const origFetch = globalThis.fetch;
  const origConsoleInfo = console.info;
  const telemetryLines: string[] = [];
  let ttsCalls = 0;
  const requestedUrls: string[] = [];
  console.info = (...args: unknown[]) => {
    const line = args.map(String).join(' ');
    if (line.startsWith('[KhuuTelemetry] ')) {
      telemetryLines.push(line);
    }
  };
  globalThis.fetch = async (
    input: string | URL | Request,
    init?: RequestInit
  ) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (url.includes('/api/')) {
      return origFetch(input, init);
    }
    requestedUrls.push(url);
    if (/tts/i.test(url)) {
      ttsCalls += 1;
      return new Response(
        JSON.stringify({
          error: {
            code: 400,
            message: 'Input string cannot be empty.',
            status: 'INVALID_ARGUMENT',
          },
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (/transcribe/i.test(url)) {
      return new Response(
        JSON.stringify({
          candidates: [
            { content: { parts: [{ text: 'Okay' }] } },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    status: 'noop_same_language',
                    source_lang: 'en',
                    target_lang: 'th',
                    translation: '',
                  }),
                },
              ],
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  try {
    await withEnv(
      {
        NODE_ENV: 'development',
        npm_lifecycle_event: undefined,
        GEMINI_API_KEY: 'test_voice_turn_noop_key',
        KHUU_TELEMETRY_LOGS: '1',
      },
      async () => {
        await withTestServer(async (baseUrl) => {
          const res = await fetch(`${baseUrl}/api/voice-turn`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              audioBase64: 'A'.repeat(64),
              mimeType: 'audio/wav',
              sourceLang: 'en',
              targetLang: 'th',
              includeAudio: true,
            }),
          });
          assert.equal(res.status, 200);
          const body = (await res.json()) as Record<string, unknown>;
          assert.equal(body.status, 'noop_same_language', JSON.stringify({ body, requestedUrls, ttsCalls }));
          assert.equal(body.translation, '');
          assert.equal(body.audioBase64, undefined);
          assert.equal(
            ttsCalls,
            0,
            `Expected zero TTS calls for noop empty translation; urls=${JSON.stringify(requestedUrls)}`
          );
          assert.ok(
            telemetryLines.length >= 1,
            `Expected rest_voice_turn telemetry line; urls=${JSON.stringify(requestedUrls)}`
          );
          const telemetryLine = telemetryLines[telemetryLines.length - 1]!;
          const event = JSON.parse(
            telemetryLine.slice('[KhuuTelemetry] '.length)
          ) as Record<string, unknown>;
          assert.equal(event.event, 'rest_voice_turn');
          assert.equal(event.src, 'en');
          assert.equal(event.tgt, 'th');
          assert.equal(event.status, 'noop_same_language');
          assert.equal(event.hasAudio, false);
          assert.equal(event.ttsMs, 0);
          assert.equal(typeof event.transcribeMs, 'number');
          assert.equal(typeof event.translateMs, 'number');
          assert.equal(typeof event.totalMs, 'number');
          assert.equal(telemetryLine.includes('Okay'), false);
          assert.equal('transcript' in event, false);
          assert.equal('translation' in event, false);
          assert.equal('audioBase64' in event, false);
        });
      }
    );
  } finally {
    globalThis.fetch = origFetch;
    console.info = origConsoleInfo;
  }
});
