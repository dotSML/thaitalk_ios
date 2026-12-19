import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { registerApiRoutes } from './apiRoutes.ts';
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

test('Express API serves security headers, health, version, and JSON 404 for unknown /api routes', async () => {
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

    const versionRes = await fetch(`${baseUrl}/api/version`);
    assert.equal(versionRes.status, 200);
    assert.match(versionRes.headers.get('cache-control') ?? '', /no-store/);
    const versionBody = (await versionRes.json()) as { version?: string };
    assert.equal(typeof versionBody.version, 'string');
    assert.ok((versionBody.version ?? '').length > 0);

    const missingRes = await fetch(`${baseUrl}/api/does-not-exist`);
    assert.equal(missingRes.status, 404);
    assert.match(missingRes.headers.get('content-type') ?? '', /application\/json/);
    const missingBody = (await missingRes.json()) as { error?: string };
    assert.equal(missingBody.error, 'API route not found.');
  });
});

test('POST /api/push/send enforces Firebase Bearer authentication and rejects missing tokens with 401', async () => {
  await withTestServer(async (baseUrl) => {
    const unauthRes = await fetch(`${baseUrl}/api/push/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subscription: {
          endpoint: 'https://fcm.googleapis.com/fcm/send/example',
          keys: { p256dh: 'abc', auth: 'def' },
        },
        payload: { title: 'Test', body: 'Hello' },
      }),
    });
    assert.equal(unauthRes.status, 401);
    const body = (await unauthRes.json()) as { error?: string };
    assert.match(body.error ?? '', /sign in|authentication/i);

    const forgedRes = await fetch(`${baseUrl}/api/push/send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer not.a.valid.jwt',
      },
      body: JSON.stringify({
        subscription: {
          endpoint: 'https://fcm.googleapis.com/fcm/send/example',
          keys: { p256dh: 'abc', auth: 'def' },
        },
      }),
    });
    assert.equal(forgedRes.status, 401);
  });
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
          id: 'gemini-4-hydrogen',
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
        { id: 'gemini-4-hydrogen', provider: 'gemini', available: true },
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
        { id: 'gemini-4-hydrogen', provider: 'gemini', available: false },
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

test('KHUU_API_TOKEN protects AI routes and supports Bearer and HttpOnly cookie sessions while keeping /api/health open', async () => {
  const prevApiToken = process.env.KHUU_API_TOKEN;
  process.env.KHUU_API_TOKEN = 'test-khuu-bearer-token-123';
  try {
    await withTestServer(async (baseUrl) => {
      const healthRes = await fetch(`${baseUrl}/api/health`);
      assert.equal(healthRes.status, 200);

      const statusBefore = (await (
        await fetch(`${baseUrl}/api/auth/status`)
      ).json()) as { authRequired: boolean; authenticated: boolean };
      assert.deepEqual(statusBefore, {
        authRequired: true,
        authenticated: false,
      });

      const blockedCap = await fetch(`${baseUrl}/api/live-capabilities`);
      assert.equal(blockedCap.status, 401);

      const bearerCap = await fetch(`${baseUrl}/api/live-capabilities`, {
        headers: { Authorization: 'Bearer test-khuu-bearer-token-123' },
      });
      assert.equal(bearerCap.status, 200);

      const badLogin = await fetch(`${baseUrl}/api/auth/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'wrong-token' }),
      });
      assert.equal(badLogin.status, 401);

      const goodLogin = await fetch(`${baseUrl}/api/auth/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'test-khuu-bearer-token-123' }),
      });
      assert.equal(goodLogin.status, 200);
      const setCookie = goodLogin.headers.get('set-cookie') ?? '';
      assert.match(setCookie, /khuu_session=/);
      assert.match(setCookie, /HttpOnly/i);

      const cookiePair = setCookie.split(';')[0] ?? '';
      const cookieCap = await fetch(`${baseUrl}/api/live-capabilities`, {
        headers: { Cookie: cookiePair },
      });
      assert.equal(cookieCap.status, 200);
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
          ['POST', '/api/push/send', { endpoint: 'x', title: 't', body: 'b', roomCode: 'ABCDEF' }],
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

        const sessionRes = await fetch(`${baseUrl}/api/auth/session`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: 'anything' }),
        });
        assert.equal(sessionRes.status, 503);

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

        // /api/push/send never accepts Walkie member tokens, even with the legacy flag on.
        const pushLegacy = await fetch(`${baseUrl}/api/push/send`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Walkie-Token': created.memberToken,
          },
          body: JSON.stringify({
            endpoint: 'https://fcm.googleapis.com/fcm/send/walkie-legacy',
            title: 'Test',
            body: 'Hello',
            roomCode: created.room.roomCode,
          }),
        });
        assert.equal(pushLegacy.status, 401);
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

test('POST /api/push/send rejects unregistered endpoints and only uses server-stored subscriptions', async () => {
  const prevToken = process.env.KHUU_API_TOKEN;
  const prevFlag = process.env.ALLOW_WALKIE_TOKEN_FOR_AI;
  process.env.KHUU_API_TOKEN = 'push-send-api-token';
  delete process.env.ALLOW_WALKIE_TOKEN_FOR_AI;
  const store = new WalkieStore(':memory:');
  const created = store.createRoom({
    deviceId: 'dev_push_owner01',
    displayName: 'Alex',
    lang: 'en',
  });
  const registeredEndpoint = 'https://fcm.googleapis.com/fcm/send/registered-device-123456';
  store.upsertMember({
    roomCode: created.room.roomCode,
    slot: 'creator',
    pushEnabled: true,
    pushEndpoint: registeredEndpoint,
    pushP256dh: 'stored-p256dh-key',
    pushAuth: 'stored-auth-key',
  });
  try {
    await withTestServer(
      async (baseUrl) => {
        const payload = {
          endpoint: 'https://fcm.googleapis.com/fcm/send/foreign-device-999999',
          title: 'Test',
          body: 'Hello',
          roomCode: created.room.roomCode,
        };
        const unauth = await fetch(`${baseUrl}/api/push/send`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        assert.equal(unauth.status, 401);

        const walkieOnly = await fetch(`${baseUrl}/api/push/send`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Walkie-Token': created.memberToken,
          },
          body: JSON.stringify(payload),
        });
        assert.equal(walkieOnly.status, 401);

        const foreign = await fetch(`${baseUrl}/api/push/send`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer push-send-api-token',
          },
          body: JSON.stringify(payload),
        });
        assert.equal(foreign.status, 403);
        const foreignBody = (await foreign.json()) as { ok?: boolean; error?: string };
        assert.equal(foreignBody.ok, false);
        assert.match(foreignBody.error ?? '', /not registered/i);

        const wrongRoom = await fetch(`${baseUrl}/api/push/send`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer push-send-api-token',
          },
          body: JSON.stringify({ ...payload, endpoint: registeredEndpoint, roomCode: 'ZZZZZZ' }),
        });
        assert.equal(wrongRoom.status, 403);
      },
      { walkieStore: store }
    );
  } finally {
    store.close();
    if (prevToken === undefined) delete process.env.KHUU_API_TOKEN;
    else process.env.KHUU_API_TOKEN = prevToken;
    if (prevFlag === undefined) delete process.env.ALLOW_WALKIE_TOKEN_FOR_AI;
    else process.env.ALLOW_WALKIE_TOKEN_FOR_AI = prevFlag;
  }
});

test('POST /api/auth/session is rate-limited per IP with 429 and Retry-After', async () => {
  const prevToken = process.env.KHUU_API_TOKEN;
  process.env.KHUU_API_TOKEN = 'session-login-rate-token';
  try {
    await withTestServer(async (baseUrl) => {
      let sawRateLimit = false;
      for (let attempt = 0; attempt < 12; attempt += 1) {
        const res = await fetch(`${baseUrl}/api/auth/session`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: 'wrong-token' }),
        });
        if (res.status === 429) {
          sawRateLimit = true;
          assert.ok(Number(res.headers.get('retry-after')) >= 1);
          break;
        }
        assert.equal(res.status, 401);
      }
      assert.equal(sawRateLimit, true);
    });
  } finally {
    if (prevToken === undefined) delete process.env.KHUU_API_TOKEN;
    else process.env.KHUU_API_TOKEN = prevToken;
  }
});
