import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import {
  registerApiRoutes,
  sanitizeAudioMimeType,
  type SavedVoiceCloneApiOps,
} from './apiRoutes.ts';
import { securityHeadersMiddleware } from './httpSecurity.ts';
import {
  createMetricsRegistry,
  type MetricsRegistry,
} from './metrics.ts';
import { WalkieStore } from './walkieStore.ts';
import { SavedVoicesStore } from './savedVoicesStore.ts';
import type { synthesizeSonioxTtsWavBase64 } from './sonioxTtsClient.ts';
import {
  resetGeminiTextCooldownForTesting,
  TranslationGuardrailError,
  type synthesizeNativeSpeech,
} from './translationService.ts';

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
    savedVoicesStore?: SavedVoicesStore;
    voiceCloneOps?: SavedVoiceCloneApiOps;
    synthesizeSonioxTts?: typeof synthesizeSonioxTtsWavBase64;
    synthesizeNativeSpeech?: typeof synthesizeNativeSpeech;
  }
): Promise<void> {
  const app = express();
  app.disable('x-powered-by');
  app.use(securityHeadersMiddleware);
  app.use('/api/voice-turn', express.json({ limit: '18mb' }));
  app.use('/api/voices/enroll', express.json({ limit: '16mb' }));
  app.use(express.json({ limit: '512kb' }));

  registerApiRoutes(app, {
    walkieStore: options?.walkieStore,
    ...(options?.metrics ? { metrics: options.metrics } : {}),
    ...(options?.getWalkieActiveRooms
      ? { getWalkieActiveRooms: options.getWalkieActiveRooms }
      : {}),
    ...(options?.savedVoicesStore
      ? { savedVoicesStore: options.savedVoicesStore }
      : {}),
    ...(options?.voiceCloneOps ? { voiceCloneOps: options.voiceCloneOps } : {}),
    ...(options?.synthesizeSonioxTts
      ? { synthesizeSonioxTts: options.synthesizeSonioxTts }
      : {}),
    ...(options?.synthesizeNativeSpeech
      ? { synthesizeNativeSpeech: options.synthesizeNativeSpeech }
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
      assert.equal(body1.defaultModel, 'gemini_live_translate');
      assert.deepEqual(body1.models, expectedModels(body1.providers));
      assert.equal(body1.defaultTts, 'gemini-3.8-tts');
      assert.deepEqual(body1.ttsBackends, [
        { id: 'gemini-3.8-tts', provider: 'gemini', available: true },
        { id: 'soniox-tts-rt-v2', provider: 'soniox', available: false },
      ]);
      assert.equal(body1.defaultStt, 'gemini-transcribe-live-1');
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
      assert.equal(body1.defaultProModel, 'gemini_live_translate');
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
      assert.equal(body2.defaultStt, 'soniox-stt-rt-v6');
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

test('POST /api/tts validates lightweight speakability without 422 false positives on meta phrases', async () => {
  const synthesizedTexts: string[] = [];
  await withEnv(
    { GEMINI_API_KEY: undefined, SONIOX_API_KEY: undefined },
    async () => {
      await withTestServer(
        async (baseUrl) => {
          const postTts = (text: string) =>
            fetch(`${baseUrl}/api/tts`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ text, targetLang: 'th' }),
            });
          const phrases = [
            'Do you speak in Thai?',
            'Note: remember to buy water before we leave.',
            'ความหมายแฝงของคำนี้คือความสุภาพและใช้กับผู้ชายในภาษาไทย',
            'สวัสดีครับ',
          ];
          for (const phrase of phrases) {
            const res = await postTts(phrase);
            assert.equal(res.status, 200, `Legitimate phrase was rejected: ${phrase}`);
            const body = (await res.json()) as { audioBase64?: string };
            assert.equal(body.audioBase64, Buffer.from('OK').toString('base64'));
          }

          const controlRes = await postTts('Hello\u0000world');
          assert.equal(controlRes.status, 400);
          const controlBody = (await controlRes.json()) as { error?: string };
          assert.match(controlBody.error ?? '', /control characters/i);

          const longRes = await postTts('a'.repeat(2001));
          assert.equal(longRes.status, 400);

          const phantomRes = await postTts('amara.org');
          assert.equal(phantomRes.status, 422);
          const phantomBody = (await phantomRes.json()) as { error?: string };
          assert.match(phantomBody.error ?? '', /validation/i);
        },
        {
          synthesizeNativeSpeech: async (params) => {
            synthesizedTexts.push(params.text);
            return Buffer.from('OK').toString('base64');
          },
        }
      );
    }
  );
  assert.deepEqual(synthesizedTexts, [
    'Do you speak in Thai?',
    'Note: remember to buy water before we leave.',
    'ความหมายแฝงของคำนี้คือความสุภาพและใช้กับผู้ชายในภาษาไทย',
    'สวัสดีครับ',
  ]);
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
          // Legitimate meta-looking TTS text is no longer 422 guardrail-rejected;
          // it reaches provider setup and fails fast with 503 because no key is set.
          const ttsRes = await fetch(`${baseUrl}/api/tts`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              text: 'ความหมายแฝงของคำนี้คือความสุภาพและใช้กับผู้ชายในภาษาไทย',
              targetLang: 'th',
            }),
          });
          assert.equal(ttsRes.status, 503);
          let body = registry.render();
          assert.doesNotMatch(body, /^khuu_guardrail_intervention_total\{/m);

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

test('POST /api/voice-turn emits zero-PII telemetry on guardrail rejection', async () => {
  const origFetch = globalThis.fetch;
  const origConsoleInfo = console.info;
  const telemetryLines: string[] = [];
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
    if (/transcribe/i.test(url)) {
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'Hello there' }] } }],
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
                    status: 'translated',
                    source_lang: 'en',
                    target_lang: 'th',
                    translation:
                      'สวัสดีครับ — This phrase carries a warm Thai nuance that softens the greeting.',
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
        GEMINI_API_KEY: 'test_guardrail_turn_key',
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
            }),
          });
          assert.equal(res.status, 422);
        });
      }
    );
  } finally {
    globalThis.fetch = origFetch;
    console.info = origConsoleInfo;
  }

  const lines = telemetryLines.filter((line) => line.includes('"rest_voice_turn"'));
  assert.ok(lines.length >= 1, 'Expected rest_voice_turn telemetry on guardrail rejection');
  const event = JSON.parse(lines[lines.length - 1]!.slice('[KhuuTelemetry] '.length)) as Record<
    string,
    unknown
  >;
  assert.equal(event.event, 'rest_voice_turn');
  assert.equal(event.src, 'en');
  assert.equal(event.tgt, 'th');
  assert.equal(event.status, 'guardrail_rejected');
  assert.equal(typeof event.reason, 'string');
  assert.match(String(event.reason), /^[a-z_]+$/);
  assert.equal(typeof event.transcribeMs, 'number');
  assert.equal(typeof event.translateMs, 'number');
  assert.equal(typeof event.ttsMs, 'number');
  assert.equal(typeof event.totalMs, 'number');
  assert.equal(event.hasAudio, false);
  assert.equal('transcript' in event, false);
  assert.equal('translation' in event, false);
  assert.equal('audioBase64' in event, false);
  assert.equal(lines[lines.length - 1]!.includes('Hello there'), false);
});

test('POST /api/voice-turn emits zero-PII error telemetry on provider failure', async () => {
  const origConsoleInfo = console.info;
  const telemetryLines: string[] = [];
  console.info = (...args: unknown[]) => {
    const line = args.map(String).join(' ');
    if (line.startsWith('[KhuuTelemetry] ')) {
      telemetryLines.push(line);
    }
  };
  try {
    await withEnv(
      {
        NODE_ENV: 'development',
        npm_lifecycle_event: undefined,
        GEMINI_API_KEY: undefined,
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
            }),
          });
          assert.equal(res.status, 503);
        });
      }
    );
  } finally {
    console.info = origConsoleInfo;
  }

  const lines = telemetryLines.filter((line) => line.includes('"rest_voice_turn"'));
  assert.ok(lines.length >= 1, 'Expected rest_voice_turn telemetry on provider failure');
  const event = JSON.parse(lines[lines.length - 1]!.slice('[KhuuTelemetry] '.length)) as Record<
    string,
    unknown
  >;
  assert.equal(event.event, 'rest_voice_turn');
  assert.equal(event.src, 'en');
  assert.equal(event.tgt, 'th');
  assert.equal(event.status, 'error');
  assert.equal(event.reason, 'service_unavailable');
  assert.equal(typeof event.transcribeMs, 'number');
  assert.equal(typeof event.translateMs, 'number');
  assert.equal(typeof event.ttsMs, 'number');
  assert.equal(typeof event.totalMs, 'number');
  assert.equal(event.hasAudio, false);
  assert.equal('transcript' in event, false);
  assert.equal('translation' in event, false);
  assert.equal('audioBase64' in event, false);
});

function makeEnrollmentWavBase64(
  durationSec = 2,
  sampleRate = 16_000,
  amplitude = 12_000,
  frequencyHz = 440
): string {
  const sampleCount = Math.round(durationSec * sampleRate);
  const pcm = Buffer.alloc(sampleCount * 2);
  for (let i = 0; i < sampleCount; i++) {
    const sample =
      Math.sin((2 * Math.PI * frequencyHz * i) / sampleRate) * amplitude;
    pcm.writeInt16LE(Math.round(sample), i * 2);
  }
  const wav = Buffer.alloc(44 + pcm.byteLength);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + pcm.byteLength, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(pcm.byteLength, 40);
  pcm.copy(wav, 44);
  return wav.toString('base64');
}

test('GET/POST/DELETE /api/voices enroll, list, replace (deletes old voice), and delete saved voices', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'khuu-api-voices-'));
  const store = new SavedVoicesStore(path.join(tmpDir, 'saved-voices.json'));
  const createCalls: Array<{ name: string; wavBytes: number; baseUrl: string }> = [];
  const waitCalls: Array<{ voiceId: string; timeoutMs?: number }> = [];
  const deleteCalls: Array<{ voiceId: string; baseUrl: string }> = [];
  let nextVoiceId = 'voice_partner_v1';

  const voiceCloneOps: SavedVoiceCloneApiOps = {
    create: async (params) => {
      createCalls.push({
        name: params.name,
        wavBytes: params.wavBuffer.byteLength,
        baseUrl: params.baseUrl ?? '',
      });
      return {
        id: nextVoiceId,
        name: params.name,
        models: [{ model: 'tts-rt-v2', status: 'ready' }],
      };
    },
    waitForReady: async (params) => {
      waitCalls.push({ voiceId: params.voiceId, timeoutMs: params.timeoutMs });
      return true;
    },
    delete: async (params) => {
      deleteCalls.push({
        voiceId: params.voiceId,
        baseUrl: params.baseUrl ?? '',
      });
      return true;
    },
  };

  try {
    await withEnv({ SONIOX_API_KEY: 'sx_enroll_key' }, async () => {
      await withTestServer(
        async (baseUrl) => {
          const emptyRes = await fetch(`${baseUrl}/api/voices`);
          assert.equal(emptyRes.status, 200);
          const emptyBody = (await emptyRes.json()) as {
            voices: { partner: unknown; th: unknown };
            sonioxConfigured: boolean;
          };
          assert.deepEqual(emptyBody.voices, { partner: null, th: null });
          assert.equal(emptyBody.sonioxConfigured, true);

          const enrollRes = await fetch(`${baseUrl}/api/voices/enroll`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              slot: 'partner',
              audioBase64: makeEnrollmentWavBase64(),
            }),
          });
          assert.equal(enrollRes.status, 200);
          const enrollBody = (await enrollRes.json()) as {
            voice: {
              slot: string;
              voiceId: string;
              name: string;
              createdAt: string;
              durationSec?: number;
              region?: string;
            };
            voices: { partner: { voiceId: string } | null; th: unknown };
          };
          assert.equal(enrollBody.voice.slot, 'partner');
          assert.equal(enrollBody.voice.voiceId, 'voice_partner_v1');
          assert.equal(enrollBody.voice.name, 'khuu-saved-partner');
          assert.equal(enrollBody.voice.region, 'eu');
          assert.ok(
            Math.abs((enrollBody.voice.durationSec ?? 0) - 2) < 0.05,
            `Expected ~2s duration, got ${enrollBody.voice.durationSec}`
          );
          assert.equal(enrollBody.voices.partner?.voiceId, 'voice_partner_v1');
          assert.equal(createCalls.length, 1);
          assert.equal(createCalls[0]?.baseUrl, 'https://api.eu.soniox.com');
          assert.equal(createCalls[0]?.name, 'khuu-saved-partner');
          assert.equal(createCalls[0]?.wavBytes, 44 + 16_000 * 2 * 2);
          assert.equal(waitCalls[0]?.voiceId, 'voice_partner_v1');
          assert.equal(waitCalls[0]?.timeoutMs, 30_000);

          // Replace partner slot: new record persisted, old Soniox voice deleted.
          nextVoiceId = 'voice_partner_v2';
          const replaceRes = await fetch(`${baseUrl}/api/voices/enroll`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              slot: 'partner',
              name: 'Sten',
              audioBase64: makeEnrollmentWavBase64(),
            }),
          });
          assert.equal(replaceRes.status, 200);
          const replaceBody = (await replaceRes.json()) as {
            voice: { voiceId: string; name: string };
            voices: { partner: { voiceId: string } | null };
          };
          assert.equal(replaceBody.voice.voiceId, 'voice_partner_v2');
          assert.equal(replaceBody.voice.name, 'khuu-saved-partner-Sten');
          assert.equal(replaceBody.voices.partner?.voiceId, 'voice_partner_v2');
          assert.deepEqual(deleteCalls, [
            {
              voiceId: 'voice_partner_v1',
              baseUrl: 'https://api.eu.soniox.com',
            },
          ]);
          assert.equal(store.get('partner')?.voiceId, 'voice_partner_v2');

          const listRes = await fetch(`${baseUrl}/api/voices`);
          assert.equal(listRes.status, 200);
          const listBody = (await listRes.json()) as {
            voices: { partner: { voiceId: string } | null };
          };
          assert.equal(listBody.voices.partner?.voiceId, 'voice_partner_v2');

          const deleteRes = await fetch(`${baseUrl}/api/voices/partner`, {
            method: 'DELETE',
          });
          assert.equal(deleteRes.status, 200);
          const deleteBody = (await deleteRes.json()) as {
            deleted: boolean;
            voices: { partner: unknown; th: unknown };
          };
          assert.equal(deleteBody.deleted, true);
          assert.deepEqual(deleteBody.voices, { partner: null, th: null });
          assert.deepEqual(deleteCalls[1], {
            voiceId: 'voice_partner_v2',
            baseUrl: 'https://api.eu.soniox.com',
          });

          const secondDelete = await fetch(`${baseUrl}/api/voices/partner`, {
            method: 'DELETE',
          });
          assert.equal(secondDelete.status, 200);
          assert.equal(
            ((await secondDelete.json()) as { deleted: boolean }).deleted,
            false
          );

          const badSlotDelete = await fetch(`${baseUrl}/api/voices/other`, {
            method: 'DELETE',
          });
          assert.equal(badSlotDelete.status, 400);
        },
        { savedVoicesStore: store, voiceCloneOps }
      );
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SONIOX_REGION=global routes voice enroll, delete, and REST TTS to https://api.soniox.com', async () => {
  const tmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'khuu-api-voices-global-')
  );
  const store = new SavedVoicesStore(path.join(tmpDir, 'saved-voices.json'));
  const createBaseUrls: string[] = [];
  const deleteBaseUrls: string[] = [];
  const ttsRegions: Array<string | undefined> = [];

  const voiceCloneOps: SavedVoiceCloneApiOps = {
    create: async (params) => {
      createBaseUrls.push(params.baseUrl ?? '');
      return {
        id: 'voice_global_1',
        name: params.name,
        models: [{ model: 'tts-rt-v2', status: 'ready' }],
      };
    },
    waitForReady: async () => true,
    delete: async (params) => {
      deleteBaseUrls.push(params.baseUrl ?? '');
      return true;
    },
  };
  const synthesizeSonioxTts: typeof synthesizeSonioxTtsWavBase64 = async (
    params
  ) => {
    ttsRegions.push(params.region);
    return Buffer.from('GLOBAL_AUDIO').toString('base64');
  };

  try {
    await withEnv(
      {
        SONIOX_API_KEY: 'sx_global_key',
        SONIOX_REGION: 'global',
        GEMINI_API_KEY: 'gm_global_key',
      },
      async () => {
        await withTestServer(
          async (baseUrl) => {
            const enrollRes = await fetch(`${baseUrl}/api/voices/enroll`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                slot: 'partner',
                audioBase64: makeEnrollmentWavBase64(),
              }),
            });
            assert.equal(enrollRes.status, 200);
            const enrollBody = (await enrollRes.json()) as {
              voice: { region?: string };
            };
            assert.equal(enrollBody.voice.region, 'global');
            assert.equal(store.get('partner')?.region, 'global');
            assert.deepEqual(createBaseUrls, ['https://api.soniox.com']);

            const ttsRes = await fetch(`${baseUrl}/api/tts`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                text: 'สวัสดีครับ',
                targetLang: 'th',
                voiceId: 'voice_global_1',
              }),
            });
            assert.equal(ttsRes.status, 200);
            assert.deepEqual(ttsRegions, ['global']);

            // Unmatched voice id also defaults to global from SONIOX_REGION.
            const unmatchedTtsRes = await fetch(`${baseUrl}/api/tts`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                text: 'สวัสดีครับ',
                targetLang: 'th',
                voiceId: 'voice_unknown_global',
              }),
            });
            assert.equal(unmatchedTtsRes.status, 200);
            assert.deepEqual(ttsRegions, ['global', 'global']);

            const deleteRes = await fetch(`${baseUrl}/api/voices/partner`, {
              method: 'DELETE',
            });
            assert.equal(deleteRes.status, 200);
            assert.deepEqual(deleteBaseUrls, ['https://api.soniox.com']);
          },
          {
            savedVoicesStore: store,
            voiceCloneOps,
            synthesizeSonioxTts,
          }
        );
      }
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('POST /api/voices/enroll rejects silent/short audio, invalid slots, and missing Soniox key cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'khuu-api-voices-reject-'));
  const store = new SavedVoicesStore(path.join(tmpDir, 'saved-voices.json'));
  let createCalls = 0;
  let deleteCalls = 0;
  const voiceCloneOps: SavedVoiceCloneApiOps = {
    create: async () => {
      createCalls += 1;
      return { id: 'voice_should_not_exist', name: 'n' };
    },
    waitForReady: async () => true,
    delete: async () => {
      deleteCalls += 1;
      return true;
    },
  };

  // Build a valid-shape silent WAV (2s @ 16kHz all zeroes).
  const silentPcm = Buffer.alloc(16_000 * 2 * 2, 0);
  const silentWav = Buffer.alloc(44 + silentPcm.byteLength);
  silentWav.write('RIFF', 0, 'ascii');
  silentWav.writeUInt32LE(36 + silentPcm.byteLength, 4);
  silentWav.write('WAVE', 8, 'ascii');
  silentWav.write('fmt ', 12, 'ascii');
  silentWav.writeUInt32LE(16, 16);
  silentWav.writeUInt16LE(1, 20);
  silentWav.writeUInt16LE(1, 22);
  silentWav.writeUInt32LE(16_000, 24);
  silentWav.writeUInt32LE(32_000, 28);
  silentWav.writeUInt16LE(2, 32);
  silentWav.writeUInt16LE(16, 34);
  silentWav.write('data', 36, 'ascii');
  silentWav.writeUInt32LE(silentPcm.byteLength, 40);

  try {
    await withEnv({ SONIOX_API_KEY: 'sx_reject_key' }, async () => {
      await withTestServer(
        async (baseUrl) => {
          const silentRes = await fetch(`${baseUrl}/api/voices/enroll`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              slot: 'th',
              audioBase64: silentWav.toString('base64'),
            }),
          });
          assert.equal(silentRes.status, 400);
          const silentBody = (await silentRes.json()) as { error: string };
          assert.match(silentBody.error, /silent|quiet/i);

          const shortRes = await fetch(`${baseUrl}/api/voices/enroll`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              slot: 'th',
              audioBase64: makeEnrollmentWavBase64(0.5),
            }),
          });
          assert.equal(shortRes.status, 400);
          assert.match(
            ((await shortRes.json()) as { error: string }).error,
            /too short/i
          );

          const badSlot = await fetch(`${baseUrl}/api/voices/enroll`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              slot: 'invalid',
              audioBase64: makeEnrollmentWavBase64(),
            }),
          });
          assert.equal(badSlot.status, 400);

          const missingAudio = await fetch(`${baseUrl}/api/voices/enroll`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ slot: 'partner', audioBase64: '' }),
          });
          assert.equal(missingAudio.status, 400);

          assert.equal(createCalls, 0);
          assert.deepEqual(store.getAll(), { partner: null, th: null });
        },
        { savedVoicesStore: store, voiceCloneOps }
      );
    });

    await withEnv({ SONIOX_API_KEY: undefined }, async () => {
      await withTestServer(
        async (baseUrl) => {
          const res = await fetch(`${baseUrl}/api/voices/enroll`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              slot: 'partner',
              audioBase64: makeEnrollmentWavBase64(),
            }),
          });
          assert.equal(res.status, 503);
          const listRes = await fetch(`${baseUrl}/api/voices`);
          const listBody = (await listRes.json()) as {
            sonioxConfigured: boolean;
          };
          assert.equal(listBody.sonioxConfigured, false);
          assert.equal(createCalls, 0);
        },
        { savedVoicesStore: store, voiceCloneOps }
      );
    });
    assert.equal(deleteCalls, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('POST /api/voices/enroll cleans up created voice on readiness timeout and returns 502', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'khuu-api-voices-timeout-'));
  const store = new SavedVoicesStore(path.join(tmpDir, 'saved-voices.json'));
  const deleted: string[] = [];
  const voiceCloneOps: SavedVoiceCloneApiOps = {
    create: async (params) => ({
      id: 'voice_never_ready',
      name: params.name,
      models: [{ model: 'tts-rt-v2', status: 'processing' }],
    }),
    waitForReady: async () => false,
    delete: async (params) => {
      deleted.push(params.voiceId);
      return true;
    },
  };
  try {
    await withEnv({ SONIOX_API_KEY: 'sx_timeout_key' }, async () => {
      await withTestServer(
        async (baseUrl) => {
          const res = await fetch(`${baseUrl}/api/voices/enroll`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              slot: 'partner',
              audioBase64: makeEnrollmentWavBase64(),
            }),
          });
          assert.equal(res.status, 502);
          const body = (await res.json()) as { error: string };
          assert.match(body.error, /did not finish in time/i);
          assert.deepEqual(deleted, ['voice_never_ready']);
          assert.deepEqual(store.getAll(), { partner: null, th: null });
        },
        { savedVoicesStore: store, voiceCloneOps }
      );
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('POST /api/tts uses Soniox cloned voice first, skips on slow, and falls back to Gemini TTS on failure', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'khuu-api-tts-voice-'));
  const store = new SavedVoicesStore(path.join(tmpDir, 'saved-voices.json'));
  const sonioxCalls: Array<{
    apiKey: string;
    voice: string;
    targetLang: string;
    text: string;
  }> = [];
  let geminiCalls = 0;
  let sonioxShouldThrow = false;

  const synthesizeSonioxTts: typeof synthesizeSonioxTtsWavBase64 = async (
    params
  ) => {
    sonioxCalls.push({
      apiKey: params.apiKey,
      voice: params.voice,
      targetLang: params.targetLang,
      text: params.text,
    });
    if (sonioxShouldThrow) throw new Error('soniox tts outage');
    return Buffer.from('SONIOX_AUDIO').toString('base64');
  };
  const synthesizeNativeSpeechOverride: typeof synthesizeNativeSpeech = async () => {
    geminiCalls += 1;
    return Buffer.from('GEMINI_AUDIO').toString('base64');
  };

  try {
    await withEnv(
      { SONIOX_API_KEY: 'sx_tts_key', GEMINI_API_KEY: 'gm_tts_key' },
      async () => {
        await withTestServer(
          async (baseUrl) => {
            const sonioxRes = await fetch(`${baseUrl}/api/tts`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                text: 'สวัสดีครับ',
                targetLang: 'th',
                voiceId: '  voice_partner_123  ',
              }),
            });
            assert.equal(sonioxRes.status, 200);
            const sonioxBody = (await sonioxRes.json()) as {
              audioBase64: string;
              mimeType: string;
            };
            assert.equal(
              sonioxBody.audioBase64,
              Buffer.from('SONIOX_AUDIO').toString('base64')
            );
            assert.equal(sonioxBody.mimeType, 'audio/wav');
            assert.equal(sonioxCalls.length, 1);
            assert.equal(sonioxCalls[0]?.voice, 'voice_partner_123');
            assert.equal(sonioxCalls[0]?.targetLang, 'th');
            assert.equal(sonioxCalls[0]?.text, 'สวัสดีครับ');
            assert.equal(sonioxCalls[0]?.apiKey, 'sx_tts_key');
            assert.equal(geminiCalls, 0);

            // Soniox failure falls back to Gemini TTS cleanly.
            sonioxShouldThrow = true;
            const fallbackRes = await fetch(`${baseUrl}/api/tts`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                text: 'สวัสดีครับ',
                targetLang: 'th',
                voiceId: 'voice_partner_123',
              }),
            });
            assert.equal(fallbackRes.status, 200);
            const fallbackBody = (await fallbackRes.json()) as {
              audioBase64: string;
            };
            assert.equal(
              fallbackBody.audioBase64,
              Buffer.from('GEMINI_AUDIO').toString('base64')
            );
            assert.equal(sonioxCalls.length, 2);
            assert.equal(geminiCalls, 1);

            // slow=true forces Gemini pronunciation-practice path, never Soniox clone.
            sonioxShouldThrow = false;
            const slowRes = await fetch(`${baseUrl}/api/tts`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                text: 'สวัสดีครับ',
                targetLang: 'th',
                voiceId: 'voice_partner_123',
                slow: true,
              }),
            });
            assert.equal(slowRes.status, 200);
            assert.equal(sonioxCalls.length, 2);
            assert.equal(geminiCalls, 2);

            // Invalid/sanitized-out voiceId skips Soniox and goes straight to Gemini.
            const badVoiceRes = await fetch(`${baseUrl}/api/tts`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                text: 'สวัสดีครับ',
                targetLang: 'th',
                voiceId: 'invalid voice!!',
              }),
            });
            assert.equal(badVoiceRes.status, 200);
            assert.equal(sonioxCalls.length, 2);
            assert.equal(geminiCalls, 3);
          },
          {
            savedVoicesStore: store,
            synthesizeSonioxTts,
            synthesizeNativeSpeech: synthesizeNativeSpeechOverride,
          }
        );
      }
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('POST /api/voice-turn supports acoustic voiceAutoMatch, American gender-only defaults, cloned voice priority, and legacy Gemini fallback', async () => {
  const origFetch = globalThis.fetch;
  let mockTranscript = 'Hello there';
  let mockTranslation = 'สวัสดีครับ';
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
    if (/transcribe/i.test(url)) {
      return new Response(
        JSON.stringify({
          candidates: [
            { content: { parts: [{ text: mockTranscript }] } },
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
                    status: 'translated',
                    source_lang: 'en',
                    target_lang: 'th',
                    translation: mockTranslation,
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

  const sonioxCalls: Array<{
    voice: string;
    targetLang: string;
    text: string;
  }> = [];
  const geminiCalls: Array<{
    hasSourceLang: boolean;
    sourceLang?: string;
  }> = [];
  let sonioxShouldThrow = false;

  const synthesizeSonioxTts: typeof synthesizeSonioxTtsWavBase64 = async (
    params
  ) => {
    sonioxCalls.push({
      voice: params.voice,
      targetLang: params.targetLang,
      text: params.text,
    });
    if (sonioxShouldThrow) throw new Error('soniox voice-turn outage');
    return Buffer.from('SONIOX_VOICE_TURN_AUDIO').toString('base64');
  };
  const synthesizeNativeSpeechOverride: typeof synthesizeNativeSpeech = async (
    params
  ) => {
    geminiCalls.push({
      hasSourceLang: Object.prototype.hasOwnProperty.call(
        params,
        'sourceLang'
      ),
      ...(params.sourceLang ? { sourceLang: params.sourceLang } : {}),
    });
    return Buffer.from('GEMINI_VOICE_TURN_AUDIO').toString('base64');
  };

  try {
    await withEnv(
      { SONIOX_API_KEY: 'sx_voice_turn_key', GEMINI_API_KEY: 'gm_voice_turn_key' },
      async () => {
        await withTestServer(
          async (baseUrl) => {
            const postVoiceTurn = (body: Record<string, unknown>) =>
              fetch(`${baseUrl}/api/voice-turn`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
              });

            // Acoustic auto-match: low-pitch male English speaker matches Nathan
            // (not the gender-only starter Adrian) and returns matchedVoiceId.
            const autoRes = await postVoiceTurn({
              audioBase64: makeEnrollmentWavBase64(1.5, 16_000, 12_000, 100),
              mimeType: 'audio/wav',
              sourceLang: 'en',
              targetLang: 'th',
              speakerGender: 'male',
              voiceAutoMatch: true,
            });
            assert.equal(autoRes.status, 200);
            const autoBody = (await autoRes.json()) as Record<string, unknown>;
            assert.equal(autoBody.matchedVoiceId, 'Nathan');
            assert.equal(
              autoBody.audioBase64,
              Buffer.from('SONIOX_VOICE_TURN_AUDIO').toString('base64')
            );
            assert.equal(sonioxCalls.length, 1);
            assert.equal(sonioxCalls[0]?.voice, 'Nathan');
            assert.equal(sonioxCalls[0]?.targetLang, 'th');
            assert.equal(geminiCalls.length, 0);

            // voiceAutoMatch:false uses default American gender-only voices even
            // when sourceLang is Thai, and omits matchedVoiceId.
            mockTranscript = 'สวัสดีครับ';
            mockTranslation = 'Hello there';
            const defaultMaleRes = await postVoiceTurn({
              audioBase64: makeEnrollmentWavBase64(0.5),
              mimeType: 'audio/wav',
              sourceLang: 'th',
              targetLang: 'en',
              speakerGender: 'male',
              voiceAutoMatch: false,
            });
            assert.equal(defaultMaleRes.status, 200);
            const defaultMaleBody = (await defaultMaleRes.json()) as Record<
              string,
              unknown
            >;
            assert.equal('matchedVoiceId' in defaultMaleBody, false);
            assert.equal(sonioxCalls.length, 2);
            assert.equal(sonioxCalls[1]?.voice, 'Adrian');
            assert.equal(sonioxCalls[1]?.targetLang, 'en');

            const defaultFemaleRes = await postVoiceTurn({
              audioBase64: makeEnrollmentWavBase64(0.5),
              mimeType: 'audio/wav',
              sourceLang: 'th',
              targetLang: 'en',
              speakerGender: 'female',
              voiceAutoMatch: false,
            });
            assert.equal(defaultFemaleRes.status, 200);
            const defaultFemaleBody = (await defaultFemaleRes.json()) as Record<
              string,
              unknown
            >;
            assert.equal('matchedVoiceId' in defaultFemaleBody, false);
            assert.equal(sonioxCalls.length, 3);
            assert.equal(sonioxCalls[2]?.voice, 'Grace');

            // Cloned voiceId takes priority over voiceAutoMatch:true.
            mockTranscript = 'Hello there';
            mockTranslation = 'สวัสดีครับ';
            const clonedRes = await postVoiceTurn({
              audioBase64: makeEnrollmentWavBase64(0.5),
              mimeType: 'audio/wav',
              sourceLang: 'en',
              targetLang: 'th',
              speakerGender: 'male',
              voiceId: 'voice_cloned_priority',
              voiceAutoMatch: true,
            });
            assert.equal(clonedRes.status, 200);
            const clonedBody = (await clonedRes.json()) as Record<
              string,
              unknown
            >;
            assert.equal('matchedVoiceId' in clonedBody, false);
            assert.equal(sonioxCalls.length, 4);
            assert.equal(sonioxCalls[3]?.voice, 'voice_cloned_priority');

            // Soniox failure with voiceAutoMatch:false falls back to Gemini
            // without accent-styling sourceLang.
            mockTranscript = 'สวัสดีครับ';
            mockTranslation = 'Hello there';
            sonioxShouldThrow = true;
            const fallbackRes = await postVoiceTurn({
              audioBase64: makeEnrollmentWavBase64(0.5),
              mimeType: 'audio/wav',
              sourceLang: 'th',
              targetLang: 'en',
              speakerGender: 'female',
              voiceAutoMatch: false,
            });
            assert.equal(fallbackRes.status, 200);
            const fallbackBody = (await fallbackRes.json()) as Record<
              string,
              unknown
            >;
            assert.equal(
              fallbackBody.audioBase64,
              Buffer.from('GEMINI_VOICE_TURN_AUDIO').toString('base64')
            );
            assert.equal(sonioxCalls.length, 5);
            assert.equal(sonioxCalls[4]?.voice, 'Grace');
            assert.equal(geminiCalls.length, 1);
            assert.equal(geminiCalls[0]?.hasSourceLang, false);

            // Legacy client without voiceAutoMatch/voiceId keeps Gemini TTS
            // behavior with sourceLang preserved.
            sonioxShouldThrow = false;
            mockTranscript = 'Hello there';
            mockTranslation = 'สวัสดีครับ';
            const legacyRes = await postVoiceTurn({
              audioBase64: makeEnrollmentWavBase64(0.5),
              mimeType: 'audio/wav',
              sourceLang: 'en',
              targetLang: 'th',
              speakerGender: 'male',
            });
            assert.equal(legacyRes.status, 200);
            const legacyBody = (await legacyRes.json()) as Record<
              string,
              unknown
            >;
            assert.equal('matchedVoiceId' in legacyBody, false);
            assert.equal(sonioxCalls.length, 5);
            assert.equal(geminiCalls.length, 2);
            assert.equal(geminiCalls[1]?.hasSourceLang, true);
            assert.equal(geminiCalls[1]?.sourceLang, 'en');
          },
          {
            synthesizeSonioxTts,
            synthesizeNativeSpeech: synthesizeNativeSpeechOverride,
          }
        );
      }
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('POST /api/tts routes voiceAutoMatch presets, American gender-only defaults, slow playback, and legacy Gemini behavior', async () => {
  const sonioxCalls: Array<{
    voice: string;
    targetLang: string;
  }> = [];
  const geminiCalls: Array<{
    hasSourceLang: boolean;
    sourceLang?: string;
    slow: boolean;
  }> = [];
  let sonioxShouldThrow = false;

  const synthesizeSonioxTts: typeof synthesizeSonioxTtsWavBase64 = async (
    params
  ) => {
    sonioxCalls.push({
      voice: params.voice,
      targetLang: params.targetLang,
    });
    if (sonioxShouldThrow) throw new Error('soniox tts preset outage');
    return Buffer.from('SONIOX_TTS_AUDIO').toString('base64');
  };
  const synthesizeNativeSpeechOverride: typeof synthesizeNativeSpeech = async (
    params
  ) => {
    geminiCalls.push({
      hasSourceLang: Object.prototype.hasOwnProperty.call(
        params,
        'sourceLang'
      ),
      ...(params.sourceLang ? { sourceLang: params.sourceLang } : {}),
      slow: Boolean(params.slow),
    });
    return Buffer.from('GEMINI_TTS_AUDIO').toString('base64');
  };
  const postTts = (baseUrl: string, body: Record<string, unknown>) =>
    fetch(`${baseUrl}/api/tts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  await withEnv(
    { SONIOX_API_KEY: 'sx_tts_match_key', GEMINI_API_KEY: 'gm_tts_match_key' },
    async () => {
      await withTestServer(
        async (baseUrl) => {
          const cases: Array<{
            body: Record<string, unknown>;
            expectedVoice: string;
          }> = [
            {
              body: {
                text: 'สวัสดีครับ',
                targetLang: 'th',
                sourceLang: 'th',
                voiceGender: 'male',
                voiceAutoMatch: true,
              },
              expectedVoice: 'Bayu',
            },
            {
              body: {
                text: 'สวัสดีครับ',
                targetLang: 'th',
                sourceLang: 'th',
                voiceGender: 'female',
                voiceAutoMatch: true,
              },
              expectedVoice: 'Huong',
            },
            {
              body: {
                text: 'สวัสดีครับ',
                targetLang: 'th',
                sourceLang: 'et',
                voiceGender: 'male',
                voiceAutoMatch: true,
              },
              expectedVoice: 'Tobias',
            },
            {
              body: {
                text: 'สวัสดีครับ',
                targetLang: 'th',
                sourceLang: 'th',
                voiceGender: 'male',
                voiceAutoMatch: false,
              },
              expectedVoice: 'Adrian',
            },
            {
              body: {
                text: 'สวัสดีครับ',
                targetLang: 'th',
                sourceLang: 'th',
                voiceGender: 'female',
                voiceAutoMatch: false,
              },
              expectedVoice: 'Grace',
            },
            {
              body: {
                text: 'สวัสดีครับ',
                targetLang: 'th',
                sourceLang: 'th',
                voiceGender: 'neutral',
                voiceAutoMatch: false,
              },
              expectedVoice: 'Grace',
            },
          ];

          for (const c of cases) {
            const res = await postTts(baseUrl, c.body);
            assert.equal(res.status, 200);
            const body = (await res.json()) as { audioBase64?: string };
            assert.equal(
              body.audioBase64,
              Buffer.from('SONIOX_TTS_AUDIO').toString('base64')
            );
            assert.equal(
              sonioxCalls[sonioxCalls.length - 1]?.voice,
              c.expectedVoice,
              JSON.stringify(c.body)
            );
          }
          assert.equal(sonioxCalls.length, cases.length);
          assert.equal(geminiCalls.length, 0);

          // slow playback still forces Gemini even with voiceAutoMatch set.
          const slowRes = await postTts(baseUrl, {
            text: 'สวัสดีครับ',
            targetLang: 'th',
            sourceLang: 'th',
            voiceGender: 'male',
            voiceAutoMatch: true,
            slow: true,
          });
          assert.equal(slowRes.status, 200);
          assert.equal(sonioxCalls.length, cases.length);
          assert.equal(geminiCalls.length, 1);
          assert.equal(geminiCalls[0]?.slow, true);
          assert.equal(geminiCalls[0]?.hasSourceLang, true);

          // Legacy client without voiceAutoMatch or voiceId keeps Gemini behavior.
          const legacyRes = await postTts(baseUrl, {
            text: 'สวัสดีครับ',
            targetLang: 'th',
            sourceLang: 'et',
          });
          assert.equal(legacyRes.status, 200);
          assert.equal(sonioxCalls.length, cases.length);
          assert.equal(geminiCalls.length, 2);
          assert.equal(geminiCalls[1]?.hasSourceLang, true);
          assert.equal(geminiCalls[1]?.sourceLang, 'et');

          // Soniox failure with voiceAutoMatch:false falls back to Gemini
          // without accent-styling sourceLang.
          sonioxShouldThrow = true;
          const fallbackRes = await postTts(baseUrl, {
            text: 'สวัสดีครับ',
            targetLang: 'th',
            sourceLang: 'th',
            voiceGender: 'male',
            voiceAutoMatch: false,
          });
          assert.equal(fallbackRes.status, 200);
          const fallbackBody = (await fallbackRes.json()) as {
            audioBase64?: string;
          };
          assert.equal(
            fallbackBody.audioBase64,
            Buffer.from('GEMINI_TTS_AUDIO').toString('base64')
          );
          assert.equal(sonioxCalls.length, cases.length + 1);
          assert.equal(sonioxCalls[sonioxCalls.length - 1]?.voice, 'Adrian');
          assert.equal(geminiCalls.length, 3);
          assert.equal(geminiCalls[2]?.hasSourceLang, false);
        },
        {
          synthesizeSonioxTts,
          synthesizeNativeSpeech: synthesizeNativeSpeechOverride,
        }
      );
    }
  );
});

function geminiTextResponse(text: string): Response {
  return new Response(
    JSON.stringify({
      candidates: [{ content: { parts: [{ text }] } }],
    }),
    {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }
  );
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 2_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function parseRestVoiceTelemetry(
  lines: string[]
): Array<Record<string, unknown>> {
  return lines
    .filter((line) => line.includes('"rest_voice_turn"'))
    .map(
      (line) =>
        JSON.parse(line.slice('[KhuuTelemetry] '.length)) as Record<
          string,
          unknown
        >
    );
}

test('GET /api/ready reports 503 with walkieDb=false when the store is not healthy', async () => {
  const store = new WalkieStore(':memory:');
  store.close();
  try {
    await withEnv(
      {
        NODE_ENV: 'development',
        npm_lifecycle_event: undefined,
        KHUU_API_TOKEN: undefined,
      },
      async () => {
        await withTestServer(
          async (baseUrl) => {
            const res = await fetch(`${baseUrl}/api/ready`);
            assert.equal(res.status, 503);
            const body = (await res.json()) as {
              ok?: boolean;
              providers?: Record<string, boolean>;
              walkieDb?: boolean;
              reason?: string;
            };
            assert.equal(body.ok, false);
            assert.equal(body.walkieDb, false);
            assert.equal('reason' in body, false);
            assert.equal(typeof body.providers, 'object');
            assert.equal(body.providers?.apple, true);
          },
          { walkieStore: store }
        );
      }
    );
  } finally {
    store.close();
  }
});

test('POST /api/voices/enroll maps creation failure to 502, cleans up on wait throw/abort, and rejects empty decoded audio', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'khuu-enroll-branches-'));
  const store = new SavedVoicesStore(path.join(tmpDir, 'saved-voices.json'));
  const prevWarn = console.warn;
  console.warn = () => {};
  try {
    let createCalls = 0;
    let waitCalls = 0;
    const deleteCalls: string[] = [];

    const createFailOps: SavedVoiceCloneApiOps = {
      create: async () => {
        createCalls += 1;
        throw new Error('clone upstream failed');
      },
      waitForReady: async () => {
        waitCalls += 1;
        return true;
      },
      delete: async () => {
        deleteCalls.push('unexpected');
        return true;
      },
    };
    await withEnv({ SONIOX_API_KEY: 'sx_enroll_fail_key' }, async () => {
      await withTestServer(
        async (baseUrl) => {
          const res = await fetch(`${baseUrl}/api/voices/enroll`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              slot: 'partner',
              audioBase64: makeEnrollmentWavBase64(),
            }),
          });
          assert.equal(res.status, 502);
          assert.deepEqual(await res.json(), {
            error: 'Voice cloning failed. Please try again.',
          });
        },
        { savedVoicesStore: store, voiceCloneOps: createFailOps }
      );
    });
    assert.equal(createCalls, 1);
    assert.equal(waitCalls, 0);
    assert.equal(deleteCalls.length, 0);
    assert.deepEqual(store.getAll(), { partner: null, th: null });

    const waitThrowOps: SavedVoiceCloneApiOps = {
      create: async (params) => ({
        id: 'voice_poll_throw',
        name: params.name,
        models: [{ model: 'tts-rt-v2', status: 'processing' }],
      }),
      waitForReady: async () => {
        throw new Error('poll failed');
      },
      delete: async (params) => {
        deleteCalls.push(params.voiceId);
        return false;
      },
    };
    await withEnv({ SONIOX_API_KEY: 'sx_enroll_wait_key' }, async () => {
      await withTestServer(
        async (baseUrl) => {
          const res = await fetch(`${baseUrl}/api/voices/enroll`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              slot: 'th',
              audioBase64: makeEnrollmentWavBase64(),
            }),
          });
          assert.equal(res.status, 502);
          assert.deepEqual(await res.json(), {
            error: 'Voice cloning did not finish in time. Please try again.',
          });
        },
        { savedVoicesStore: store, voiceCloneOps: waitThrowOps }
      );
    });
    assert.deepEqual(deleteCalls, ['voice_poll_throw']);
    assert.deepEqual(store.getAll(), { partner: null, th: null });

    let emptyDecodeCreates = 0;
    const emptyDecodeOps: SavedVoiceCloneApiOps = {
      create: async () => {
        emptyDecodeCreates += 1;
        return { id: 'voice_should_not_exist', name: 'n' };
      },
      waitForReady: async () => true,
      delete: async () => true,
    };
    await withEnv({ SONIOX_API_KEY: 'sx_enroll_empty_key' }, async () => {
      await withTestServer(
        async (baseUrl) => {
          const res = await fetch(`${baseUrl}/api/voices/enroll`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              slot: 'partner',
              audioBase64: '!!!!',
            }),
          });
          assert.equal(res.status, 400);
          assert.deepEqual(await res.json(), {
            error: 'Invalid audio recording. Please send a base64 WAV recording.',
          });
          const missingSlotDelete = await fetch(
            `${baseUrl}/api/voices/%20`,
            { method: 'DELETE' }
          );
          assert.equal(missingSlotDelete.status, 400);
          assert.deepEqual(await missingSlotDelete.json(), {
            error: 'Invalid voice slot. Expected "partner" or "th".',
          });
          const noSlotDelete = await fetch(`${baseUrl}/api/voices/`, {
            method: 'DELETE',
          });
          assert.equal(noSlotDelete.status, 404);
          assert.deepEqual(await noSlotDelete.json(), {
            error: 'API route not found.',
          });
        },
        { savedVoicesStore: store, voiceCloneOps: emptyDecodeOps }
      );
    });
    assert.equal(emptyDecodeCreates, 0);

    // Abort while polling readiness: created voice must still be deleted.
    let rejectReady!: (err: Error) => void;
    const readyPromise = new Promise<boolean>((_resolve, reject) => {
      rejectReady = reject;
    });
    let readyStarted!: () => void;
    const readyStartedPromise = new Promise<void>((resolve) => {
      readyStarted = resolve;
    });
    const abortDeletes: string[] = [];
    const abortOps: SavedVoiceCloneApiOps = {
      create: async (params) => ({
        id: 'voice_abort_cleanup',
        name: params.name,
        models: [{ model: 'tts-rt-v2', status: 'processing' }],
      }),
      waitForReady: async () => {
        readyStarted();
        return readyPromise;
      },
      delete: async (params) => {
        abortDeletes.push(params.voiceId);
        return true;
      },
    };
    await withEnv({ SONIOX_API_KEY: 'sx_enroll_abort_key' }, async () => {
      await withTestServer(
        async (baseUrl) => {
          const ac = new AbortController();
          const request = fetch(`${baseUrl}/api/voices/enroll`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              slot: 'partner',
              audioBase64: makeEnrollmentWavBase64(),
            }),
            signal: ac.signal,
          });
          await readyStartedPromise;
          ac.abort();
          await assert.rejects(request, (err: unknown) => err instanceof Error);
          await new Promise((resolve) => setTimeout(resolve, 40));
          rejectReady(new Error('aborted while waiting'));
          await waitUntil(() => abortDeletes.includes('voice_abort_cleanup'));
          assert.deepEqual(abortDeletes, ['voice_abort_cleanup']);
        },
        { savedVoicesStore: store, voiceCloneOps: abortOps }
      );
    });
    assert.deepEqual(store.getAll(), { partner: null, th: null });
  } finally {
    console.warn = prevWarn;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('POST /api/voices/enroll ignores old-voice delete failure when replacing a saved voice', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'khuu-enroll-replace-fail-'));
  const store = new SavedVoicesStore(path.join(tmpDir, 'saved-voices.json'));
  const prevWarn = console.warn;
  console.warn = () => {};
  try {
    store.set({
      slot: 'partner',
      voiceId: 'voice_old_fail',
      name: 'khuu-saved-partner-old',
      createdAt: '2026-12-23T10:00:00.000Z',
      region: 'eu',
    });
    const deleteAttempts: Array<{ voiceId: string; baseUrl: string }> = [];
    const ops: SavedVoiceCloneApiOps = {
      create: async (params) => ({
        id: 'voice_new_replace',
        name: params.name,
        models: [{ model: 'tts-rt-v2', status: 'ready' }],
      }),
      waitForReady: async () => true,
      delete: async (params) => {
        deleteAttempts.push({
          voiceId: params.voiceId,
          baseUrl: params.baseUrl ?? '',
        });
        throw new Error('old delete failed');
      },
    };
    await withEnv({ SONIOX_API_KEY: 'sx_enroll_replace_key' }, async () => {
      await withTestServer(
        async (baseUrl) => {
          const res = await fetch(`${baseUrl}/api/voices/enroll`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              slot: 'partner',
              audioBase64: makeEnrollmentWavBase64(),
            }),
          });
          assert.equal(res.status, 200);
          const body = (await res.json()) as {
            voice: { voiceId: string };
          };
          assert.equal(body.voice.voiceId, 'voice_new_replace');
        },
        { savedVoicesStore: store, voiceCloneOps: ops }
      );
    });
    assert.equal(store.get('partner')?.voiceId, 'voice_new_replace');
    assert.deepEqual(deleteAttempts, [
      {
        voiceId: 'voice_old_fail',
        baseUrl: 'https://api.eu.soniox.com',
      },
    ]);
  } finally {
    console.warn = prevWarn;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('POST /api/translate returns success with sanitized profile/context, maps guardrail 422 and provider 429', async () => {
  const originalFetch = globalThis.fetch;
  const upstreamBodies: string[] = [];
  let mode: 'success' | 'guardrail' | 'error' = 'success';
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
      return originalFetch(input, init);
    }
    upstreamBodies.push(typeof init?.body === 'string' ? init.body : '');
    if (mode === 'guardrail') {
      return geminiTextResponse(
        JSON.stringify({
          status: 'translated',
          source_lang: 'en',
          target_lang: 'th',
          translation:
            'สวัสดีครับ — This phrase carries a warm Thai nuance that softens the greeting.',
        })
      );
    }
    if (mode === 'error') {
      return new Response(
        JSON.stringify({
          error: {
            code: 429,
            status: 'RESOURCE_EXHAUSTED',
            message: 'Quota exceeded',
          },
        }),
        {
          status: 429,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    }
    return geminiTextResponse(
      JSON.stringify({
        status: 'translated',
        source_lang: 'en',
        target_lang: 'th',
        translation: 'สวัสดีครับ',
        phonetic: 'sa-wat-dii',
        alternatives: ['Hello', 'Hi', 'Hey', 'Extra'],
      })
    );
  };

  try {
    resetGeminiTextCooldownForTesting();
    await withEnv(
      {
        NODE_ENV: 'development',
        npm_lifecycle_event: undefined,
        GEMINI_API_KEY: 'gm_translate_branches_w2',
        ANTHROPIC_API_KEY: undefined,
        OPENROUTER_API_KEY: undefined,
        KHUU_TRANSLATION_MODEL: undefined,
        KHUU_TRANSLATION_FALLBACK_MODEL: undefined,
      },
      async () => {
        await withTestServer(async (baseUrl) => {
          const contextHistory = [
            ...Array.from({ length: 5 }, (_value, index) => ({
              speaker: 'en',
              originalText: `OLD_${index}`,
              translatedText: `old_${index}`,
            })),
            {
              speaker: 'fr',
              originalText: 'INVALID_SPEAKER',
              translatedText: 'INVALID_TEXT',
            },
            {
              speaker: 'en',
              originalText: `CTX_A ${'x'.repeat(450)}TAIL_A`,
              translatedText: 'ctx_a',
            },
            {
              speaker: 'th',
              originalText: 'CTX_B',
              translatedText: `ctx_b ${'T'.repeat(450)}TAIL_B`,
            },
          ];
          const successRes = await fetch(`${baseUrl}/api/translate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              text: 'Hello',
              sourceLang: 'en',
              targetLang: 'th',
              partner_profile: {
                register: 'formal',
                politeParticle: 'kha',
                customGlossary: {
                  Hello: 'สวัสดี',
                  '\u0000': 'skipvalue',
                  numKey: 5,
                },
                relationshipPreset: 'invalid',
              },
              contextHistory,
              speakerMemory: {
                vocabulary: ['Khuu', 'Khuu', 'x', '1234', 'Hello'],
                corrections: [
                  { heard: 'khu', meant: 'Khuu', lang: 'en' },
                  { heard: 'same', meant: 'same', lang: 'en' },
                ],
              },
              speakerGender: 'female',
            }),
          });
          assert.equal(successRes.status, 200);
          const successBody = (await successRes.json()) as {
            status?: string;
            translation?: string;
            phonetic?: string;
            alternatives?: string[];
            detectedSourceLang?: string;
            targetLang?: string;
          };
          assert.equal(successBody.status, 'translated');
          assert.equal(successBody.translation, 'สวัสดีครับ');
          assert.equal(successBody.phonetic, 'sa-wat-dii');
          assert.deepEqual(successBody.alternatives, ['Hello', 'Hi', 'Hey']);
          assert.equal(successBody.detectedSourceLang, 'en');
          assert.equal(successBody.targetLang, 'th');

          assert.equal(upstreamBodies.length, 1);
          const requestBody = upstreamBodies[0] ?? '';
          assert.match(requestBody, /Register: formal/);
          assert.match(requestBody, /Preferred glossary/);
          assert.match(requestBody, /Preferred glossary: \\"Hello\\" -> \\"สวัสดี\\"/);
          assert.equal(requestBody.includes('skipvalue'), false);
          assert.equal(requestBody.includes('numKey'), false);
          assert.equal(requestBody.includes('OLD_2'), false);
          assert.equal(requestBody.includes('OLD_3'), false);
          assert.equal(requestBody.includes('OLD_4'), true);
          assert.equal(requestBody.includes('CTX_A'), true);
          assert.equal(requestBody.includes('ctx_b'), true);
          assert.equal(requestBody.includes('INVALID_SPEAKER'), false);
          assert.equal(requestBody.includes('INVALID_TEXT'), false);
          assert.equal(requestBody.includes('TAIL_A'), false);
          assert.equal(requestBody.includes('TAIL_B'), false);
          assert.equal(requestBody.includes('Khuu'), true);

          mode = 'guardrail';
          resetGeminiTextCooldownForTesting();
          const guardrailRes = await fetch(`${baseUrl}/api/translate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              text: 'Hello there',
              sourceLang: 'en',
              targetLang: 'th',
            }),
          });
          assert.equal(guardrailRes.status, 422);
          assert.deepEqual(await guardrailRes.json(), {
            error:
              'Translation was withheld because it failed deterministic safety validation.',
          });

          mode = 'error';
          resetGeminiTextCooldownForTesting();
          const providerRes = await fetch(`${baseUrl}/api/translate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              text: 'Hello provider',
              sourceLang: 'en',
              targetLang: 'th',
            }),
          });
          assert.equal(providerRes.status, 429);
          assert.deepEqual(await providerRes.json(), {
            error:
              'Translation rate limit reached. Please wait a moment and try again.',
          });
        });
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
    resetGeminiTextCooldownForTesting();
  }
});

test('POST /api/translate aborts the upstream provider when the client disconnects', async () => {
  const originalFetch = globalThis.fetch;
  let started!: () => void;
  const startedPromise = new Promise<void>((resolve) => {
    started = resolve;
  });
  let upstreamSignal: AbortSignal | undefined;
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
      return originalFetch(input, init);
    }
    upstreamSignal = init?.signal ?? undefined;
    started();
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      const rejectAbort = () => {
        const reason = signal?.reason;
        reject(reason instanceof Error ? reason : new Error('aborted'));
      };
      if (signal?.aborted) {
        rejectAbort();
        return;
      }
      signal?.addEventListener('abort', rejectAbort, { once: true });
    });
  };
  try {
    resetGeminiTextCooldownForTesting();
    await withEnv(
      {
        NODE_ENV: 'development',
        npm_lifecycle_event: undefined,
        GEMINI_API_KEY: 'gm_translate_abort_w2',
        ANTHROPIC_API_KEY: undefined,
        OPENROUTER_API_KEY: undefined,
      },
      async () => {
        await withTestServer(async (baseUrl) => {
          const ac = new AbortController();
          const request = fetch(`${baseUrl}/api/translate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              text: 'Abort me',
              sourceLang: 'en',
              targetLang: 'th',
            }),
            signal: ac.signal,
          });
          await startedPromise;
          ac.abort();
          await assert.rejects(request, (err: unknown) => err instanceof Error);
          await waitUntil(() => upstreamSignal?.aborted === true);
        });
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
    resetGeminiTextCooldownForTesting();
  }
});

test('POST /api/voice-turn emits telemetry for empty transcripts and invalid/oversized audio', async () => {
  const originalFetch = globalThis.fetch;
  const originalInfo = console.info;
  const telemetryLines: string[] = [];
  console.info = (...args: unknown[]) => {
    const line = args.map(String).join(' ');
    if (line.startsWith('[KhuuTelemetry] ')) telemetryLines.push(line);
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
    if (url.includes('/api/')) return originalFetch(input, init);
    return geminiTextResponse('');
  };
  try {
    resetGeminiTextCooldownForTesting();
    await withEnv(
      {
        NODE_ENV: 'development',
        npm_lifecycle_event: undefined,
        GEMINI_API_KEY: 'gm_voice_empty_w2',
        KHUU_TELEMETRY_LOGS: '1',
      },
      async () => {
        await withTestServer(async (baseUrl) => {
          const postVoiceTurn = (audioBase64: string) =>
            fetch(`${baseUrl}/api/voice-turn`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                audioBase64,
                mimeType: 'audio/wav',
                sourceLang: 'en',
                targetLang: 'th',
              }),
            });

          telemetryLines.length = 0;
          const emptyRes = await postVoiceTurn('A'.repeat(64));
          assert.equal(emptyRes.status, 422);
          const emptyBody = (await emptyRes.json()) as { error?: string };
          assert.match(emptyBody.error ?? '', /Couldn't catch clear speech/);
          let events = parseRestVoiceTelemetry(telemetryLines);
          assert.equal(events.length, 1);
          assert.equal(events[0]?.status, 'empty_transcript');
          assert.equal(events[0]?.reason, 'empty_transcript');
          assert.equal(events[0]?.src, 'en');
          assert.equal(events[0]?.tgt, 'th');
          assert.equal(events[0]?.hasAudio, false);

          telemetryLines.length = 0;
          const shortRes = await postVoiceTurn('short');
          assert.equal(shortRes.status, 400);
          const shortBody = (await shortRes.json()) as { error?: string };
          assert.equal(
            shortBody.error,
            'No audio recording was captured. Please try speaking again.'
          );
          events = parseRestVoiceTelemetry(telemetryLines);
          assert.equal(events.length, 1);
          assert.equal(events[0]?.status, 'error');
          assert.equal(events[0]?.reason, 'invalid_audio');
          assert.equal(events[0]?.hasAudio, false);

          telemetryLines.length = 0;
          const oversizedRes = await postVoiceTurn('A'.repeat(16_000_001));
          assert.equal(oversizedRes.status, 400);
          const oversizedBody = (await oversizedRes.json()) as { error?: string };
          assert.equal(
            oversizedBody.error,
            'Audio recording is too long. Please keep turns shorter and try again.'
          );
          events = parseRestVoiceTelemetry(telemetryLines);
          assert.equal(events.length, 1);
          assert.equal(events[0]?.status, 'error');
          assert.equal(events[0]?.reason, 'invalid_audio');
        });
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
    console.info = originalInfo;
  }
});

test('POST /api/voice-turn emits aborted telemetry when the client disconnects mid-transcription', async () => {
  const originalFetch = globalThis.fetch;
  const originalInfo = console.info;
  const telemetryLines: string[] = [];
  console.info = (...args: unknown[]) => {
    const line = args.map(String).join(' ');
    if (line.startsWith('[KhuuTelemetry] ')) telemetryLines.push(line);
  };
  let started!: () => void;
  const startedPromise = new Promise<void>((resolve) => {
    started = resolve;
  });
  let upstreamSignal: AbortSignal | undefined;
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
    if (url.includes('/api/')) return originalFetch(input, init);
    upstreamSignal = init?.signal ?? undefined;
    started();
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      const rejectAbort = () => {
        const reason = signal?.reason;
        reject(reason instanceof Error ? reason : new Error('aborted'));
      };
      if (signal?.aborted) {
        rejectAbort();
        return;
      }
      signal?.addEventListener('abort', rejectAbort, { once: true });
    });
  };
  try {
    resetGeminiTextCooldownForTesting();
    await withEnv(
      {
        NODE_ENV: 'development',
        npm_lifecycle_event: undefined,
        GEMINI_API_KEY: 'gm_voice_abort_w2',
        KHUU_TELEMETRY_LOGS: '1',
      },
      async () => {
        await withTestServer(async (baseUrl) => {
          const ac = new AbortController();
          const request = fetch(`${baseUrl}/api/voice-turn`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              audioBase64: 'A'.repeat(64),
              mimeType: 'audio/wav',
              sourceLang: 'en',
              targetLang: 'th',
            }),
            signal: ac.signal,
          });
          await startedPromise;
          ac.abort();
          await assert.rejects(request, (err: unknown) => err instanceof Error);
          await waitUntil(
            () =>
              parseRestVoiceTelemetry(telemetryLines).some(
                (event) => event.status === 'aborted'
              )
          );
          assert.equal(upstreamSignal?.aborted, true);
          const event = parseRestVoiceTelemetry(telemetryLines).find(
            (entry) => entry.status === 'aborted'
          );
          assert.equal(event?.reason, 'client_aborted');
          assert.equal(event?.hasAudio, false);
          assert.equal(event?.src, 'en');
          assert.equal(event?.tgt, 'th');
          assert.equal('transcript' in (event ?? {}), false);
          assert.equal('audioBase64' in (event ?? {}), false);
        });
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
    console.info = originalInfo;
  }
});

test('POST /api/voice-turn returns text without audio when outer TTS synthesis fails', async () => {
  const originalFetch = globalThis.fetch;
  const originalInfo = console.info;
  const originalError = console.error;
  const telemetryLines: string[] = [];
  const errorLines: string[] = [];
  console.info = (...args: unknown[]) => {
    const line = args.map(String).join(' ');
    if (line.startsWith('[KhuuTelemetry] ')) telemetryLines.push(line);
  };
  console.error = (...args: unknown[]) => {
    errorLines.push(args.map(String).join(' '));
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
    if (url.includes('/api/')) return originalFetch(input, init);
    if (/transcribe/i.test(url)) {
      return geminiTextResponse('Hello there');
    }
    return geminiTextResponse(
      JSON.stringify({
        status: 'translated',
        source_lang: 'en',
        target_lang: 'th',
        translation: 'สวัสดีครับ',
      })
    );
  };
  try {
    resetGeminiTextCooldownForTesting();
    await withEnv(
      {
        NODE_ENV: 'development',
        npm_lifecycle_event: undefined,
        GEMINI_API_KEY: 'gm_voice_tts_fail_w2',
        KHUU_TELEMETRY_LOGS: '1',
      },
      async () => {
        await withTestServer(
          async (baseUrl) => {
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
            assert.equal(body.transcript, 'Hello there');
            assert.equal(body.status, 'translated');
            assert.equal(body.translation, 'สวัสดีครับ');
            assert.equal(body.audioBase64, undefined);
            assert.equal('audioBase64' in body, false);
            assert.equal(body.audioMimeType, undefined);
            const events = parseRestVoiceTelemetry(telemetryLines);
            const event = events[events.length - 1];
            assert.equal(event?.status, 'translated');
            assert.equal(event?.hasAudio, false);
            assert.ok(
              errorLines.some((line) =>
                line.includes(
                  'TTS synthesis fallback (returning text without audio):'
                )
              )
            );
          },
          {
            synthesizeNativeSpeech: async () => {
              throw new Error('tts down');
            },
          }
        );
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
    console.info = originalInfo;
    console.error = originalError;
  }
});

test('POST /api/voice-turn handles acoustic no-signal starter matching and Soniox auto-match fallback', async () => {
  const originalFetch = globalThis.fetch;
  const prevWarn = console.warn;
  console.warn = () => {};
  let mockTranscript = 'Hello there';
  let mockTranslation = 'สวัสดีครับ';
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
    if (url.includes('/api/')) return originalFetch(input, init);
    if (/transcribe/i.test(url)) return geminiTextResponse(mockTranscript);
    return geminiTextResponse(
      JSON.stringify({
        status: 'translated',
        source_lang: 'en',
        target_lang: 'th',
        translation: mockTranslation,
      })
    );
  };
  const sonioxCalls: string[] = [];
  let sonioxShouldThrow = false;
  const geminiCalls: Array<{ hasSourceLang: boolean; sourceLang?: string }> = [];
  try {
    resetGeminiTextCooldownForTesting();
    await withEnv(
      {
        NODE_ENV: 'development',
        npm_lifecycle_event: undefined,
        SONIOX_API_KEY: 'sx_acoustic_edge_w2',
        GEMINI_API_KEY: 'gm_acoustic_edge_w2',
      },
      async () => {
        await withTestServer(
          async (baseUrl) => {
            const postTurn = (body: Record<string, unknown>) =>
              fetch(`${baseUrl}/api/voice-turn`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
              });

            // Silent WAV has no acoustic profile -> starter preset voice.
            const starterRes = await postTurn({
              audioBase64: makeEnrollmentWavBase64(1.5, 16_000, 0),
              mimeType: 'audio/wav',
              sourceLang: 'en',
              targetLang: 'th',
              speakerGender: 'male',
              voiceAutoMatch: true,
            });
            assert.equal(starterRes.status, 200);
            const starterBody = (await starterRes.json()) as Record<
              string,
              unknown
            >;
            assert.equal(starterBody.matchedVoiceId, 'Adrian');
            assert.deepEqual(sonioxCalls, ['Adrian']);

            // Auto-match Soniox failure falls back to Gemini with sourceLang.
            sonioxShouldThrow = true;
            mockTranscript = 'Hello there';
            mockTranslation = 'สวัสดีครับ';
            const fallbackRes = await postTurn({
              audioBase64: makeEnrollmentWavBase64(0.5),
              mimeType: 'audio/wav',
              sourceLang: 'en',
              targetLang: 'th',
              speakerGender: 'male',
              voiceAutoMatch: true,
            });
            assert.equal(fallbackRes.status, 200);
            const fallbackBody = (await fallbackRes.json()) as Record<
              string,
              unknown
            >;
            assert.equal(
              fallbackBody.audioBase64,
              Buffer.from('GEMINI_EDGE_AUDIO').toString('base64')
            );
            assert.equal('matchedVoiceId' in fallbackBody, false);
            assert.equal(geminiCalls.length, 1);
            assert.equal(geminiCalls[0]?.hasSourceLang, true);
            assert.equal(geminiCalls[0]?.sourceLang, 'en');
          },
          {
            synthesizeSonioxTts: async (params) => {
              sonioxCalls.push(params.voice);
              if (sonioxShouldThrow) throw new Error('soniox auto outage');
              return Buffer.from('SONIOX_EDGE_AUDIO').toString('base64');
            },
            synthesizeNativeSpeech: async (params) => {
              geminiCalls.push({
                hasSourceLang: Object.prototype.hasOwnProperty.call(
                  params,
                  'sourceLang'
                ),
                ...(params.sourceLang ? { sourceLang: params.sourceLang } : {}),
              });
              return Buffer.from('GEMINI_EDGE_AUDIO').toString('base64');
            },
          }
        );
      }
    );
  } finally {
    console.warn = prevWarn;
    globalThis.fetch = originalFetch;
    resetGeminiTextCooldownForTesting();
  }
});

test('POST /api/tts records guardrail 422 and degrades through Soniox->Gemini fallback/error mapping', async () => {
  const prevWarn = console.warn;
  console.warn = () => {};
  const metrics = createMetricsRegistry();
  let geminiMode: 'guardrail' | 'fallback' | 'fail' = 'guardrail';
  let geminiCalls = 0;
  let sonioxCalls = 0;
  try {
    await withEnv(
      {
        NODE_ENV: 'development',
        npm_lifecycle_event: undefined,
        SONIOX_API_KEY: 'sx_tts_branches_w2',
        GEMINI_API_KEY: 'gm_tts_branches_w2',
      },
      async () => {
        await withTestServer(
          async (baseUrl) => {
            const postTts = (body: Record<string, unknown>) =>
              fetch(`${baseUrl}/api/tts`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
              });

            const guardrailRes = await postTts({
              text: 'Hello there',
              targetLang: 'th',
            });
            assert.equal(guardrailRes.status, 422);
            assert.deepEqual(await guardrailRes.json(), {
              error:
                'Speech synthesis aborted: the requested text failed deterministic translation safety validation.',
            });
            assert.match(
              metrics.render(),
              /^khuu_guardrail_intervention_total\{action="rejected",provider="gemini",reason="meta_commentary"\} 1$/m
            );
            assert.equal(geminiCalls, 1);

            geminiMode = 'fallback';
            const fallbackRes = await postTts({
              text: 'Hello there',
              targetLang: 'th',
              voiceId: 'voice_clone_fallback',
            });
            assert.equal(fallbackRes.status, 200);
            assert.deepEqual(await fallbackRes.json(), {
              audioBase64: Buffer.from('FALLBACK_TTS_AUDIO').toString('base64'),
              mimeType: 'audio/wav',
            });
            assert.equal(sonioxCalls, 1);
            assert.equal(geminiCalls, 2);

            geminiMode = 'fail';
            const failRes = await postTts({
              text: 'Hello there',
              targetLang: 'th',
            });
            assert.equal(failRes.status, 500);
            assert.deepEqual(await failRes.json(), {
              error:
                'Translation service encountered an unexpected error. Please try again.',
            });
            assert.equal(geminiCalls, 3);
          },
          {
            metrics,
            synthesizeSonioxTts: async () => {
              sonioxCalls += 1;
              throw new Error('soniox tts failure');
            },
            synthesizeNativeSpeech: async () => {
              geminiCalls += 1;
              if (geminiMode === 'guardrail') {
                throw new TranslationGuardrailError('meta_commentary', 'blocked');
              }
              if (geminiMode === 'fail') {
                throw new Error('gemini tts failure');
              }
              return Buffer.from('FALLBACK_TTS_AUDIO').toString('base64');
            },
          }
        );
      }
    );
  } finally {
    console.warn = prevWarn;
  }
});

test('POST /api/phonetic-enrich handles empty input, success/normalization, and catch fallback', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  let mode: 'success' | 'throw' = 'success';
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
    if (url.includes('/api/')) return originalFetch(input, init);
    fetchCalls += 1;
    if (mode === 'throw') throw new Error('phonetic network failure');
    return geminiTextResponse(JSON.stringify({ phonetic: 'sà-wàt-dii' }));
  };
  try {
    await withEnv(
      {
        NODE_ENV: 'development',
        npm_lifecycle_event: undefined,
        GEMINI_API_KEY: 'gm_phonetic_branches_w2',
      },
      async () => {
        await withTestServer(async (baseUrl) => {
          for (const body of [
            {},
            { thaiText: 123 },
            { thaiText: '   ' },
          ]) {
            const res = await fetch(`${baseUrl}/api/phonetic-enrich`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(body),
            });
            assert.equal(res.status, 200);
            assert.deepEqual(await res.json(), { phonetic: '' });
          }
          assert.equal(fetchCalls, 0);

          const enRes = await fetch(`${baseUrl}/api/phonetic-enrich`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              thaiText: 'สวัสดี',
              partnerLanguage: 'en',
            }),
          });
          assert.equal(enRes.status, 200);
          assert.deepEqual(await enRes.json(), { phonetic: 'sà-wàt-dii' });
          assert.equal(fetchCalls, 1);

          const etRes = await fetch(`${baseUrl}/api/phonetic-enrich`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              thaiText: 'สวัสดี',
              partnerLanguage: 'et',
            }),
          });
          assert.equal(etRes.status, 200);
          assert.deepEqual(await etRes.json(), { phonetic: 'sa-wat-dii' });
          assert.equal(fetchCalls, 2);

          mode = 'throw';
          const catchRes = await fetch(`${baseUrl}/api/phonetic-enrich`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ thaiText: 'สวัสดี' }),
          });
          assert.equal(catchRes.status, 200);
          assert.deepEqual(await catchRes.json(), { phonetic: '' });
          assert.equal(fetchCalls, 3);
        });
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /api/phonetic-enrich aborts upstream work when the client disconnects', async () => {
  const originalFetch = globalThis.fetch;
  let started!: () => void;
  const startedPromise = new Promise<void>((resolve) => {
    started = resolve;
  });
  let upstreamSignal: AbortSignal | undefined;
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
    if (url.includes('/api/')) return originalFetch(input, init);
    upstreamSignal = init?.signal ?? undefined;
    started();
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      const rejectAbort = () => {
        const reason = signal?.reason;
        reject(reason instanceof Error ? reason : new Error('aborted'));
      };
      if (signal?.aborted) {
        rejectAbort();
        return;
      }
      signal?.addEventListener('abort', rejectAbort, { once: true });
    });
  };
  try {
    await withEnv(
      {
        NODE_ENV: 'development',
        npm_lifecycle_event: undefined,
        GEMINI_API_KEY: 'gm_phonetic_abort_w2',
      },
      async () => {
        await withTestServer(async (baseUrl) => {
          const ac = new AbortController();
          const request = fetch(`${baseUrl}/api/phonetic-enrich`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ thaiText: 'สวัสดี' }),
            signal: ac.signal,
          });
          await startedPromise;
          ac.abort();
          await assert.rejects(request, (err: unknown) => err instanceof Error);
          await waitUntil(() => upstreamSignal?.aborted === true);
        });
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
