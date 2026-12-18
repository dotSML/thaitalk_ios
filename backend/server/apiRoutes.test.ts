import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { registerApiRoutes } from './apiRoutes.ts';
import { securityHeadersMiddleware } from './httpSecurity.ts';

async function withTestServer(
  run: (baseUrl: string) => Promise<void>
): Promise<void> {
  const app = express();
  app.disable('x-powered-by');
  app.use(securityHeadersMiddleware);
  app.use('/api/voice-turn', express.json({ limit: '15mb' }));
  app.use(express.json({ limit: '512kb' }));

  registerApiRoutes(app, {
    rootDir: path.resolve(import.meta.dirname, '..'),
    isProduction: false,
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
