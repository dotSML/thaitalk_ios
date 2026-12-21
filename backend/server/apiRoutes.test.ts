import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { registerApiRoutes, sanitizeAudioMimeType } from './apiRoutes.ts';
import { securityHeadersMiddleware } from './httpSecurity.ts';
import { WalkieStore } from './walkieStore.ts';

async function withTestServer(
  run: (baseUrl: string) => Promise<void>,
  options?: { isProduction?: boolean; walkieStore?: WalkieStore }
): Promise<void> {
  const app = express();
  app.disable('x-powered-by');
  app.use(securityHeadersMiddleware);
  app.use('/api/voice-turn', express.json({ limit: '15mb' }));
  app.use(express.json({ limit: '512kb' }));

  registerApiRoutes(app, {
    rootDir: path.resolve(import.meta.dirname, '..'),
    isProduction: options?.isProduction ?? false,
    walkieStore: options?.walkieStore,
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
      },
      { isProduction: true }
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
      },
      { isProduction: true }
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
