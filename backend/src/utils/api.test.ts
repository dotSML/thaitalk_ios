import assert from 'node:assert/strict';
import test from 'node:test';
import {
  fetchLiveCapabilities,
  fetchSpeechAudio,
  parseLiveCapabilities,
  submitVoiceTurn,
  translateText,
} from './api.ts';

async function withMockFetch(
  handler: typeof globalThis.fetch,
  run: () => Promise<void>
): Promise<void> {
  const prevFetch = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    await run();
  } finally {
    globalThis.fetch = prevFetch;
  }
}

test('translateText validates response schema and rejects non-JSON/malformed responses cleanly', async () => {
  await withMockFetch(
    async () =>
      new Response(
        JSON.stringify({
          translation: 'หิวหรือยังนะ',
          phonetic: 'hǐu rěu yang ná',
          alternatives: ['กินข้าวหรือยัง', 123, '  '],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      ),
    async () => {
      const res = await translateText({
        text: 'Are you hungry?',
        sourceLang: 'en',
        targetLang: 'th',
        tone: 'couple',
        speakerGender: 'male',
      });
      assert.equal(res.translation, 'หิวหรือยังนะ');
      assert.equal(res.phonetic, 'hǐu rěu yang ná');
      assert.deepEqual(res.alternatives, ['กินข้าวหรือยัง']);
    }
  );

  // Rejects array JSON response instead of object
  await withMockFetch(
    async () =>
      new Response(JSON.stringify(['unexpected']), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    async () => {
      await assert.rejects(
        () =>
          translateText({
            text: 'Hello',
            sourceLang: 'en',
            targetLang: 'th',
            tone: 'couple',
            speakerGender: 'male',
          }),
        /unexpected response/i
      );
    }
  );

  // Handles proxy HTML 502 error without throwing raw JSON.parse SyntaxError
  await withMockFetch(
    async () =>
      new Response('<html>502 Bad Gateway</html>', {
        status: 502,
        headers: { 'Content-Type': 'text/html' },
      }),
    async () => {
      await assert.rejects(
        () =>
          translateText({
            text: 'Hello',
            sourceLang: 'en',
            targetLang: 'th',
            tone: 'couple',
            speakerGender: 'male',
          }),
        /Could not translate message right now\./
      );
    }
  );
});

test('fetchSpeechAudio sanitizes non-audio mime types to audio/wav and builds valid audio data URLs', async () => {
  await withMockFetch(
    async () =>
      new Response(
        JSON.stringify({
          audioBase64: 'UklGRg==',
          mimeType: 'text/javascript',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      ),
    async () => {
      const sanitizedUrl = await fetchSpeechAudio({
        text: 'สวัสดี',
        targetLang: 'th',
        tone: 'polite',
        voiceGender: 'female',
      });
      assert.equal(sanitizedUrl, 'data:audio/wav;base64,UklGRg==');
    }
  );

  await withMockFetch(
    async () =>
      new Response(
        JSON.stringify({
          audioBase64: 'UklGRg==',
          mimeType: 'audio/wav',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      ),
    async () => {
      const url = await fetchSpeechAudio({
        text: 'สวัสดี',
        targetLang: 'th',
        tone: 'polite',
        voiceGender: 'female',
      });
      assert.equal(url, 'data:audio/wav;base64,UklGRg==');
    }
  );
});

test('submitVoiceTurn respects caller AbortSignal and validates response payload', async () => {
  const controller = new AbortController();
  controller.abort(new DOMException('Cancelled', 'AbortError'));

  await withMockFetch(
    async (_input, init) => {
      if (init?.signal?.aborted) {
        throw init.signal.reason;
      }
      return new Response('{}', { status: 200 });
    },
    async () => {
      await assert.rejects(() =>
        submitVoiceTurn(
          {
            audioBase64: 'UklGRg==',
            mimeType: 'audio/wav',
            sourceLang: 'en',
            targetLang: 'th',
            tone: 'couple',
            speakerGender: 'male',
            includeAudio: true,
          },
          controller.signal
        )
      );
    }
  );
});

test('fetchLiveCapabilities fetches /api/live-capabilities with no-store and validates unified and legacy payloads', async () => {
  let seenUrl = '';
  let seenInit: RequestInit | undefined;

  const unifiedPayload = {
    providers: {
      soniox: true,
      gemini: true,
      anthropic: false,
      openrouter: true,
      apple: true,
    },
    defaultModel: 'soniox_gemini_polish',
    models: [
      {
        id: 'soniox-direct',
        provider: 'soniox',
        pipeline: 'soniox-direct',
        available: true,
        supportsGathering: false,
        supportsTtsSelection: true,
        supportsSttSelection: false,
      },
      {
        id: 'gemini-live-1',
        provider: 'gemini',
        pipeline: 'gemini-live-native',
        available: true,
        supportsGathering: false,
        supportsTtsSelection: false,
        supportsSttSelection: true,
      },
      {
        id: 'gemini-4-hydrogen',
        provider: 'gemini',
        pipeline: 'llm-tts',
        available: true,
        supportsGathering: true,
        supportsTtsSelection: true,
        supportsSttSelection: true,
      },
      {
        id: 'gemini-4-neon',
        provider: 'gemini',
        pipeline: 'llm-tts',
        available: true,
        supportsGathering: true,
        supportsTtsSelection: true,
        supportsSttSelection: true,
      },
      {
        id: 'claude-haiku-5-5',
        provider: 'anthropic',
        pipeline: 'llm-tts',
        available: false,
        supportsGathering: true,
        supportsTtsSelection: true,
        supportsSttSelection: true,
      },
      {
        id: 'gpt-6-luna-fast',
        provider: 'openrouter',
        pipeline: 'llm-tts',
        available: true,
        supportsGathering: true,
        supportsTtsSelection: true,
        supportsSttSelection: true,
      },
    ],
    defaultTts: 'soniox-tts-rt-v2',
    ttsBackends: [
      { id: 'gemini-3.8-tts', provider: 'gemini', available: true },
      { id: 'soniox-tts-rt-v2', provider: 'soniox', available: true },
    ],
    defaultStt: 'soniox-stt-rt-v6',
    sttBackends: [
      { id: 'soniox-stt-rt-v6', provider: 'soniox', available: true, supportsDiarization: true, supportsConfidence: true },
      { id: 'gemini-transcribe-live-1', provider: 'gemini', available: true, supportsDiarization: false, supportsConfidence: false },
    ],
    defaultProModel: 'soniox_gemini_polish',
    proModels: [
      { id: 'gemini-4-hydrogen', provider: 'gemini', available: true },
      { id: 'gemini-4-neon', provider: 'gemini', available: true },
      { id: 'claude-haiku-5-5', provider: 'anthropic', available: false },
      { id: 'gpt-6-luna-fast', provider: 'openrouter', available: true },
    ],
    devConfigEnabled: true,
  };

  await withMockFetch(
    async (input, init) => {
      seenUrl =
        typeof input === 'string'
          ? input
          : input instanceof URL
          ? input.href
          : input.url;
      seenInit = init;
      return new Response(JSON.stringify(unifiedPayload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
    async () => {
      const caps = await fetchLiveCapabilities();
      assert.equal(seenUrl, '/api/live-capabilities');
      assert.equal(seenInit?.method, 'GET');
      assert.equal(seenInit?.cache, 'no-store');
      assert.deepEqual(caps, unifiedPayload);
    }
  );

  // Legacy older-server payload synthesizes all models and 2 TTS backends from providers
  const legacyPayload = {
    providers: { soniox: true, gemini: false, anthropic: true },
    defaultProModel: 'gemini-4-hydrogen',
    proModels: [
      { id: 'gemini-4-hydrogen', provider: 'gemini', available: false },
      { id: 'gemini-4-neon', provider: 'gemini', available: false },
      { id: 'claude-haiku-5-5', provider: 'anthropic', available: true },
    ],
  };

  const parsedLegacy = parseLiveCapabilities(legacyPayload);
  assert.deepEqual(parsedLegacy, {
    providers: {
      soniox: true,
      gemini: false,
      anthropic: true,
      openrouter: false,
      apple: false,
    },
    defaultModel: 'gemini-4-hydrogen',
    models: [
      {
        id: 'soniox_sts_v6',
        provider: 'soniox',
        pipeline: 'soniox-direct',
        available: true,
        supportsGathering: true,
        supportsTtsSelection: true,
        supportsSttSelection: false,
      },
      {
        id: 'soniox_gemini_polish',
        provider: 'soniox',
        pipeline: 'soniox-gemini-polish',
        available: true,
        supportsGathering: true,
        supportsTtsSelection: true,
        supportsSttSelection: false,
      },
      {
        id: 'gemini_live_translate',
        provider: 'gemini',
        pipeline: 'gemini-live-translate',
        available: false,
        supportsGathering: false,
        supportsTtsSelection: false,
        supportsSttSelection: false,
      },
      {
        id: 'apple_offline',
        provider: 'apple',
        pipeline: 'apple-offline',
        available: false,
        supportsGathering: false,
        supportsTtsSelection: false,
        supportsSttSelection: false,
      },
      {
        id: 'soniox-direct',
        provider: 'soniox',
        pipeline: 'soniox-direct',
        available: true,
        supportsGathering: false,
        supportsTtsSelection: true,
        supportsSttSelection: false,
      },
      {
        id: 'gemini-live-1',
        provider: 'gemini',
        pipeline: 'gemini-live-native',
        available: false,
        supportsGathering: false,
        supportsTtsSelection: false,
        supportsSttSelection: true,
      },
      {
        id: 'gemini-live-1-full',
        provider: 'gemini',
        pipeline: 'gemini-live-native-full',
        available: false,
        supportsGathering: false,
        supportsTtsSelection: false,
        supportsSttSelection: false,
      },
      {
        id: 'gemini-live-duplex-1',
        provider: 'gemini',
        pipeline: 'gemini-live-duplex',
        available: false,
        supportsGathering: false,
        supportsTtsSelection: false,
        supportsSttSelection: false,
        experimental: true,
      },
      {
        id: 'gemini-4-hydrogen',
        provider: 'gemini',
        pipeline: 'llm-tts',
        available: false,
        supportsGathering: true,
        supportsTtsSelection: true,
        supportsSttSelection: true,
      },
      {
        id: 'gemini-4-neon',
        provider: 'gemini',
        pipeline: 'llm-tts',
        available: false,
        supportsGathering: true,
        supportsTtsSelection: true,
        supportsSttSelection: true,
      },
      {
        id: 'claude-haiku-5-5',
        provider: 'anthropic',
        pipeline: 'llm-tts',
        available: true,
        supportsGathering: true,
        supportsTtsSelection: true,
        supportsSttSelection: true,
      },
      {
        id: 'gpt-6-luna-fast',
        provider: 'openrouter',
        pipeline: 'llm-tts',
        available: false,
        supportsGathering: true,
        supportsTtsSelection: true,
        supportsSttSelection: true,
      },
    ],
    defaultTts: 'soniox-tts-rt-v2',
    ttsBackends: [
      { id: 'gemini-3.8-tts', provider: 'gemini', available: false },
      { id: 'soniox-tts-rt-v2', provider: 'soniox', available: true },
    ],
    defaultStt: 'soniox-stt-rt-v6',
    sttBackends: [
      { id: 'soniox-stt-rt-v6', provider: 'soniox', available: true, supportsDiarization: true, supportsConfidence: true },
    ],
    defaultProModel: 'gemini-4-hydrogen',
    proModels: [
      { id: 'gemini-4-hydrogen', provider: 'gemini', available: false },
      { id: 'gemini-4-neon', provider: 'gemini', available: false },
      { id: 'claude-haiku-5-5', provider: 'anthropic', available: true },
    ],
    devConfigEnabled: true,
  });

  // Unified payload without optional legacy fields parses cleanly
  const minimalUnified = {
    providers: { soniox: true, gemini: true, anthropic: true },
    defaultModel: 'soniox-direct',
    models: [
      {
        id: 'soniox-direct',
        provider: 'soniox',
        pipeline: 'soniox-direct',
        available: true,
        supportsGathering: false,
        supportsTtsSelection: true,
      },
    ],
  };
  const parsedMinimal = parseLiveCapabilities(minimalUnified);
  assert.equal(parsedMinimal?.defaultModel, 'soniox-direct');
  assert.equal(parsedMinimal?.defaultTts, 'soniox-tts-rt-v2');
  assert.equal(parsedMinimal?.ttsBackends.length, 2);
  assert.equal(parsedMinimal?.defaultProModel, undefined);
  assert.equal(parsedMinimal?.proModels, undefined);
  assert.equal(parsedMinimal?.devConfigEnabled, true);
  assert.equal(parsedMinimal?.providers.openrouter, false);

  const parsedDevDisabled = parseLiveCapabilities({
    ...minimalUnified,
    devConfigEnabled: false,
  });
  assert.equal(parsedDevDisabled?.devConfigEnabled, false);
});

test('fetchLiveCapabilities returns null cleanly on HTTP errors, bad JSON, abort, or malformed schema', async () => {
  // HTTP 404 (older backend)
  await withMockFetch(
    async () => new Response('Not found', { status: 404 }),
    async () => {
      assert.equal(await fetchLiveCapabilities(), null);
    }
  );

  // Bad JSON / HTML gateway error
  await withMockFetch(
    async () =>
      new Response('<html>502 Bad Gateway</html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      }),
    async () => {
      assert.equal(await fetchLiveCapabilities(), null);
    }
  );

  // Aborted caller signal
  const controller = new AbortController();
  controller.abort(new DOMException('Cancelled', 'AbortError'));
  await withMockFetch(
    async (_input, init) => {
      if (init?.signal?.aborted) {
        throw init.signal.reason;
      }
      return new Response('{}', { status: 200 });
    },
    async () => {
      assert.equal(await fetchLiveCapabilities(controller.signal), null);
    }
  );

  // Missing / malformed fields
  const badPayloads: unknown[] = [
    null,
    [],
    {},
    {
      providers: { soniox: true, gemini: 'yes', anthropic: false },
      defaultProModel: 'gemini-4-hydrogen',
      proModels: [{ id: 'gemini-4-hydrogen', provider: 'gemini', available: true }],
    },
    {
      providers: { soniox: true, gemini: true, anthropic: false, openrouter: 'yes' },
      defaultProModel: 'gemini-4-hydrogen',
      proModels: [{ id: 'gemini-4-hydrogen', provider: 'gemini', available: true }],
    },
    {
      providers: { soniox: true, gemini: true, anthropic: false },
      defaultProModel: 'gemini-4-hydrogen',
      proModels: [
        { id: 'gpt-6-luna-fast', provider: 'openrouter', available: 'true' },
      ],
    },
    {
      providers: { soniox: true, gemini: true, anthropic: false },
      defaultProModel: 'unknown-model',
      proModels: [{ id: 'gemini-4-hydrogen', provider: 'gemini', available: true }],
    },
    {
      providers: { soniox: true, gemini: true, anthropic: false },
      defaultProModel: 'gemini-4-hydrogen',
      proModels: [],
    },
    {
      providers: { soniox: true, gemini: true, anthropic: false },
      defaultProModel: 'gemini-4-hydrogen',
      proModels: [{ id: 'gemini-4-hydrogen', provider: 'openai', available: true }],
    },
    {
      providers: { soniox: true, gemini: true, anthropic: false },
      defaultProModel: 'gemini-4-hydrogen',
      proModels: [{ id: 'gemini-4-hydrogen', provider: 'gemini', available: 'true' }],
    },
    {
      providers: { soniox: true, gemini: true, anthropic: false },
      defaultModel: 'unknown-model',
      models: [
        {
          id: 'soniox-direct',
          provider: 'soniox',
          pipeline: 'soniox-direct',
          available: true,
          supportsGathering: false,
          supportsTtsSelection: true,
        },
      ],
    },
    {
      providers: { soniox: true, gemini: true, anthropic: false },
      defaultModel: 'gemini-4-hydrogen',
      models: [],
    },
    {
      providers: { soniox: true, gemini: true, anthropic: false },
      defaultModel: 'gemini-4-hydrogen',
      models: [
        {
          id: 'gemini-4-hydrogen',
          provider: 'gemini',
          pipeline: 'bogus-pipeline',
          available: true,
          supportsGathering: true,
          supportsTtsSelection: true,
        },
      ],
    },
    {
      providers: { soniox: true, gemini: true, anthropic: false },
      defaultModel: 'gemini-4-hydrogen',
      models: [
        {
          id: 'gemini-4-hydrogen',
          provider: 'gemini',
          pipeline: 'llm-tts',
          available: true,
          supportsGathering: true,
          supportsTtsSelection: true,
        },
      ],
      defaultTts: 'bogus-tts',
    },
    {
      providers: { soniox: true, gemini: true, anthropic: false },
      defaultModel: 'gemini-4-hydrogen',
      models: [
        {
          id: 'gemini-4-hydrogen',
          provider: 'gemini',
          pipeline: 'llm-tts',
          available: true,
          supportsGathering: true,
          supportsTtsSelection: true,
        },
      ],
      ttsBackends: [{ id: 'gemini-3.8-tts', provider: 'anthropic', available: true }],
    },
    {
      providers: { soniox: true, gemini: true, anthropic: false },
      defaultModel: 'gemini-4-hydrogen',
      models: [
        {
          id: 'gemini-4-hydrogen',
          provider: 'gemini',
          pipeline: 'llm-tts',
          available: true,
          supportsGathering: true,
          supportsTtsSelection: true,
        },
      ],
      devConfigEnabled: 'yes',
    },
  ];

  for (const payload of badPayloads) {
    await withMockFetch(
      async () =>
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      async () => {
        assert.equal(await fetchLiveCapabilities(), null);
      }
    );
  }
});
