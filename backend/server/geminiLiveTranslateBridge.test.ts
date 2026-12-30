import test from 'node:test';
import assert from 'node:assert/strict';
import {
  connectGeminiLiveTranslateBridge,
  type GeminiLiveTranslateSessionLike,
  type OpenGeminiLiveTranslateSessionParams,
} from './geminiLiveTranslateBridge.ts';
import type {
  LiveGuardrailEvent,
  SonioxLiveSessionParams,
} from './liveBridgeTypes.ts';

function makeParams(
  overrides: Partial<SonioxLiveSessionParams> = {}
): SonioxLiveSessionParams {
  return {
    direction: 'en-to-th',
    partnerLang: 'en',
    turnMode: 'auto',
    tone: 'couple',
    textOnly: false,
    liveModel: 'gemini_live_translate',
    liveTts: 'soniox-tts-rt-v2',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
    enSpeakerName: 'Sten',
    thSpeakerName: 'Ploy',
    recentContext: [],
    speakerMemory: { vocabulary: [], corrections: [] },
    partnerProfile: {
      politeParticle: 'khrap',
      register: 'formal',
      customGlossary: { Siam: 'สยาม' },
    },
    ...overrides,
  };
}

function fakeTranslateSession(
  overrides: Partial<GeminiLiveTranslateSessionLike> = {}
): GeminiLiveTranslateSessionLike {
  return {
    sendRealtimeInput: () => {},
    close: () => {},
    ...overrides,
  };
}

function createBaseOptions(
  params: SonioxLiveSessionParams,
  overrides: Partial<Parameters<typeof connectGeminiLiveTranslateBridge>[0]> = {}
) {
  const events = {
    inputs: [] as Array<{ text: string; turnId: number; meta?: unknown }>,
    outputs: [] as Array<{ text: string; turnId: number }>,
    audio: [] as Array<{ data: string; turnId: number; targetLang?: string }>,
    completes: [] as Array<{ empty: boolean | undefined; turnId: number }>,
    guardrail: [] as LiveGuardrailEvent[],
    bargeIns: [] as unknown[],
  };
  const options: Parameters<typeof connectGeminiLiveTranslateBridge>[0] = {
    apiKey: 'gm_test_live_translate',
    geminiApiKey: 'gm_test_live_translate',
    params,
    isAborted: () => false,
    onInputTranscript: (text, turnId, meta) =>
      events.inputs.push({ text, turnId, meta }),
    onOutputTranscript: (text, turnId) =>
      events.outputs.push({ text, turnId }),
    onAudioChunk: (data, turnId, targetLang) =>
      events.audio.push({ data, turnId, targetLang }),
    onTurnComplete: (empty, turnId) =>
      events.completes.push({ empty, turnId }),
    onGuardrailEvent: (event) => events.guardrail.push(event),
    onBargeIn: (event) => events.bargeIns.push(event),
    onRuntimeError: () => {},
    onRuntimeClose: () => {},
    ...overrides,
  };
  return { options, events };
}

test('Gemini Live Translate opens setup-only 3.5 preview session with echo disabled, no resume/temperature, register instruction, and audio passthrough', async () => {
  const opens: OpenGeminiLiveTranslateSessionParams[] = [];
  const sent: unknown[] = [];
  let closedCount = 0;
  const { options } = createBaseOptions(makeParams(), {
    openLiveTranslateSession: async (params) => {
      opens.push(params);
      return {
        sendRealtimeInput: (payload) => sent.push(payload),
        close: () => {
          closedCount += 1;
        },
      } satisfies GeminiLiveTranslateSessionLike;
    },
  });

  const controller = await connectGeminiLiveTranslateBridge(options);
  assert.equal(controller.model, 'gemini-3.5-live-translate-preview');
  assert.equal(opens.length, 1);
  assert.equal(opens[0]?.model, 'gemini-3.5-live-translate-preview');
  assert.equal(opens[0]?.apiKey, 'gm_test_live_translate');
  const config = opens[0]?.config as {
    systemInstruction?: string;
    sessionResumption?: unknown;
    generationConfig?: {
      translationConfig?: {
        targetLanguageCode?: string;
        echoTargetLanguage?: boolean;
      };
      temperature?: unknown;
    };
  };
  assert.equal(
    config.generationConfig?.translationConfig?.targetLanguageCode,
    'th'
  );
  assert.equal(
    config.generationConfig?.translationConfig?.echoTargetLanguage,
    false
  );
  assert.equal('sessionResumption' in config, false);
  assert.equal('temperature' in (config.generationConfig ?? {}), false);
  assert.match(
    config.systemInstruction ?? '',
    /dedicated speech-to-speech interpreter/
  );
  assert.match(config.systemInstruction ?? '', /Register: formal/);
  assert.match(config.systemInstruction ?? '', /ครับ/);
  assert.match(config.systemInstruction ?? '', /"Siam" -> "สยาม"/);
  assert.doesNotMatch(config.systemInstruction ?? '', /nuance/i);

  controller.sendAudioBase64('AAAA');
  controller.onActivityEnd();
  assert.deepEqual(sent[0], {
    audio: { data: 'AAAA', mimeType: 'audio/pcm;rate=16000' },
  });
  assert.deepEqual(sent[1], { audioStreamEnd: true });

  controller.close();
  assert.equal(closedCount, 1);
});

test('Gemini Live Translate auto mode opens two direction-locked sessions and supports opt-in 4-live-translate without temperature', async () => {
  const opens: OpenGeminiLiveTranslateSessionParams[] = [];
  const { options } = createBaseOptions(
    makeParams({
      direction: 'auto',
      devConfig: { geminiLiveTranslateModel: 'gemini-4-live-translate' },
    }),
    {
      openLiveTranslateSession: async (params) => {
        opens.push(params);
        return fakeTranslateSession();
      },
    }
  );

  const controller = await connectGeminiLiveTranslateBridge(options);
  assert.equal(controller.model, 'gemini-4-live-translate');
  assert.equal(opens.length, 2);
  assert.deepEqual(
    opens.map((o) => o.model),
    ['gemini-4-live-translate', 'gemini-4-live-translate']
  );
  const targets = opens.map(
    (o) =>
      (
        (o.config as { translationConfig?: { targetLanguageCode?: string } })
          .translationConfig ?? {}
      ).targetLanguageCode
  );
  assert.deepEqual(targets.sort((a, b) => (a && b ? a.localeCompare(b) : 0)), ['en', 'th']);
  for (const open of opens) {
    const cfg = open.config as {
      generationConfig?: { temperature?: unknown };
      temperature?: unknown;
    };
    assert.equal('temperature' in (cfg.generationConfig ?? {}), false);
    assert.equal('temperature' in cfg, false);
  }
  controller.close();
});

test('Gemini Live Translate auto mode starts both direction-locked slots in parallel', async () => {
  const opens: OpenGeminiLiveTranslateSessionParams[] = [];
  const resolvers: Array<() => void> = [];
  const { options } = createBaseOptions(
    makeParams({ direction: 'auto', partnerLang: 'en' }),
    {
      openLiveTranslateSession: (params) => {
        opens.push(params);
        return new Promise<GeminiLiveTranslateSessionLike>((resolve) => {
          resolvers.push(() => resolve(fakeTranslateSession()));
        });
      },
    }
  );

  const connecting = connectGeminiLiveTranslateBridge(options);
  assert.equal(
    opens.length,
    2,
    'both auto slots must open before either slot resolves'
  );
  assert.equal(resolvers.length, 2);
  for (const resolve of resolvers) resolve();
  const controller = await connecting;
  assert.equal(opens.length, 2);
  controller.close();
});

test('Gemini Live Translate initial startup times out parallel slots quickly and leaves no orphan reconnect timers', async () => {
  let opens = 0;
  const { options } = createBaseOptions(
    makeParams({ direction: 'auto', partnerLang: 'en' }),
    {
      connectTimeoutMs: 30,
      reconnectBackoffMs: () => 0,
      openLiveTranslateSession: () => {
        opens += 1;
        return new Promise<GeminiLiveTranslateSessionLike>(() => {});
      },
    }
  );

  const startedAt = Date.now();
  await assert.rejects(
    () => connectGeminiLiveTranslateBridge(options),
    /Gemini Live Translate session setup failed: .*timed out/
  );
  const elapsedMs = Date.now() - startedAt;
  assert.ok(
    elapsedMs >= 15 && elapsedMs < 500,
    `startup should time out near the 30ms override, took ${elapsedMs}ms`
  );
  assert.equal(opens, 2, 'both slots opened in parallel before timing out');
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(
    opens,
    2,
    'failed initial startup must not schedule orphan reconnect opens'
  );
});

test('Gemini Live Translate preserves underlying upstream setup error details', async () => {
  const upstreamMessage =
    '404 Not Found: models/gemini-3.5-live-translate-preview is not available for this API key';
  const { options } = createBaseOptions(
    makeParams({ direction: 'auto', partnerLang: 'en' }),
    {
      openLiveTranslateSession: async () => {
        throw new Error(upstreamMessage);
      },
    }
  );

  await assert.rejects(
    () => connectGeminiLiveTranslateBridge(options),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(
        err.message,
        `Gemini Live Translate session setup failed: ${upstreamMessage}`
      );
      return true;
    }
  );
});

test('Gemini Live Translate guardrail quarantines meta-commentary output and audio for that turn, rotates the poisoned slot, then recovers cleanly', async () => {
  const callbacksList: OpenGeminiLiveTranslateSessionParams['callbacks'][] = [];
  const closedSessions: number[] = [];
  const { options, events } = createBaseOptions(makeParams(), {
    openLiveTranslateSession: async (params) => {
      callbacksList.push(params.callbacks);
      const index = callbacksList.length;
      return fakeTranslateSession({
        close: () => {
          closedSessions.push(index);
        },
      });
    },
  });

  const controller = await connectGeminiLiveTranslateBridge(options);
  const cb = callbacksList[0]!;
  cb.onmessage({
    serverContent: {
      inputTranscription: { text: 'Hello' },
      outputTranscription: {
        text: 'ความหมายแฝงของคำนี้คือความสุภาพและใช้กับผู้ชายในภาษาไทย',
      },
      modelTurn: {
        parts: [{ inlineData: { data: 'BAD_AUDIO' } }],
      },
    },
  });

  assert.equal(events.guardrail.length, 1);
  assert.equal(events.guardrail[0]?.reason, 'length_ratio');
  assert.equal(events.guardrail[0]?.action, 'rejected');
  assert.equal(events.outputs.length, 0);
  assert.equal(events.audio.length, 0);
  assert.equal(events.inputs.length, 1);
  assert.equal(events.inputs[0]?.text, 'Hello');
  assert.deepEqual(events.completes, [{ empty: true, turnId: 1 }]);

  // Later chunks from the old poisoned session must stay quarantined.
  cb.onmessage({
    serverContent: {
      outputTranscription: { text: ' 추가al output' },
      modelTurn: { parts: [{ inlineData: { data: 'BAD_AUDIO_2' } }] },
      turnComplete: true,
    },
  });
  assert.equal(events.guardrail.length, 1);
  assert.equal(events.outputs.length, 0);
  assert.equal(events.audio.length, 0);
  assert.deepEqual(events.completes, [{ empty: true, turnId: 1 }]);

  const deadline = Date.now() + 1_000;
  while (
    (callbacksList.length < 2 || !closedSessions.includes(1)) &&
    Date.now() < deadline
  ) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(callbacksList.length, 2, 'guardrail rejection must rotate the poisoned slot');
  assert.ok(closedSessions.includes(1), 'poisoned upstream session must be closed');

  // Fresh session recovers on the next genuine input with clean caption + audio.
  const freshCb = callbacksList[1]!;
  freshCb.onmessage({
    serverContent: {
      inputTranscription: { text: 'Hello again' },
      outputTranscription: { text: 'สวัสดีครับ' },
      modelTurn: { parts: [{ inlineData: { data: 'GOOD_AUDIO' } }] },
      turnComplete: true,
    },
  });
  assert.equal(events.outputs.length, 1);
  assert.equal(events.outputs[0]?.text, 'สวัสดีครับ');
  assert.equal(events.audio.length, 1);
  assert.equal(events.audio[0]?.data, 'GOOD_AUDIO');
  assert.equal(events.audio[0]?.targetLang, 'th');
  assert.equal(events.completes.at(-1)?.empty, false);

  controller.close();
});


test('Gemini Live Translate routes Estonian target sessions and applies mid-session tone, voice-output, and partnerProfile updates', async () => {
  const opens: OpenGeminiLiveTranslateSessionParams[] = [];
  const sessionCloses: number[] = [];
  const { options, events } = createBaseOptions(
    makeParams({
      direction: 'th-to-et',
      partnerLang: 'et',
      partnerProfile: {
        politeParticle: 'khrap',
        register: 'formal',
        customGlossary: { Siam: 'สยาม' },
      },
    }),
    {
      openLiveTranslateSession: async (params) => {
        opens.push(params);
        const idx = opens.length;
        return fakeTranslateSession({
          close: () => {
            sessionCloses.push(idx);
          },
        });
      },
    }
  );

  const controller = await connectGeminiLiveTranslateBridge(options);
  assert.equal(opens.length, 1);
  const firstConfig = opens[0]?.config as {
    generationConfig?: { translationConfig?: { targetLanguageCode?: string } };
    systemInstruction?: string;
  };
  assert.equal(firstConfig.generationConfig?.translationConfig?.targetLanguageCode, 'et');
  assert.match(firstConfig.systemInstruction ?? '', /Estonian/);
  assert.match(firstConfig.systemInstruction ?? '', /Register: formal/);

  let callbacks = opens[0]?.callbacks;
  callbacks?.onmessage({
    serverContent: {
      inputTranscription: { text: 'สวัสดีครับ' },
      outputTranscription: { text: 'Tere' },
      modelTurn: { parts: [{ inlineData: { data: 'ET_AUDIO' } }] },
      turnComplete: true,
    },
  });
  assert.equal(events.outputs.at(-1)?.text, 'Tere');
  assert.equal(events.audio.at(-1)?.targetLang, 'et');
  assert.equal(events.completes.at(-1)?.empty, false);

  // toneUpdate rotates the setup-only systemInstruction session cleanly.
  controller.onToneUpdate('polite');
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(opens.length, 2);
  const polConfig = opens[1]?.config as {
    generationConfig?: { translationConfig?: { targetLanguageCode?: string } };
    systemInstruction?: string;
  };
  assert.equal(polConfig.generationConfig?.translationConfig?.targetLanguageCode, 'et');
  assert.match(polConfig.systemInstruction ?? '', /Estonian/);
  assert.equal(sessionCloses.length, 1);

  // partnerProfile update also rotates to apply the new glossary/register.
  controller.updatePartnerProfile?.({
    politeParticle: 'kha',
    register: 'polite',
    customGlossary: { Siam: 'สยาม', Pad: 'ผัด' },
  });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(opens.length, 3);
  const thirdConfig = opens[2]?.config as
    | { systemInstruction?: string }
    | undefined;
  const rotatedInstruction = thirdConfig?.systemInstruction ?? '';
  assert.match(rotatedInstruction, /Register: polite/);
  assert.match(rotatedInstruction, /"Pad" -> "ผัด"/);

  // Voice output mute suppresses audio for subsequent turns while captions still emit.
  controller.onVoiceOutputUpdate(true);
  callbacks = opens[2]?.callbacks;
  callbacks?.onmessage({
    serverContent: {
      outputTranscription: { text: 'Head aega' },
      modelTurn: { parts: [{ inlineData: { data: 'MUTED_AUDIO' } }] },
      turnComplete: true,
    },
  });
  assert.equal(events.outputs.at(-1)?.text, 'Head aega');
  assert.notEqual(events.audio.at(-1)?.data, 'MUTED_AUDIO');

  controller.close();
});

test('Gemini Live Translate calls onRuntimeClose after reconnect exhaustion', async () => {
  const runtimeErrors: string[] = [];
  const runtimeCloses: Array<{ code: number; reason: string }> = [];
  let opened = 0;
  let firstCallbacks: OpenGeminiLiveTranslateSessionParams['callbacks'] | null =
    null;
  const { options } = createBaseOptions(makeParams(), {
    reconnectBackoffMs: () => 0,
    onRuntimeError: (message) => runtimeErrors.push(message),
    onRuntimeClose: (code, reason) => runtimeCloses.push({ code, reason }),
    openLiveTranslateSession: async (params) => {
      opened += 1;
      if (opened === 1) {
        firstCallbacks = params.callbacks;
        return fakeTranslateSession();
      }
      throw new Error('reconnect failed');
    },
  });
  const controller = await connectGeminiLiveTranslateBridge(options);
  firstCallbacks!.onerror?.(new Error('socket lost'));
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.ok(runtimeErrors.length >= 1);
  assert.equal(runtimeCloses.length, 1);
  assert.equal(runtimeCloses[0]?.code, 1011);
  assert.match(runtimeCloses[0]?.reason ?? '', /could not reconnect/i);
  controller.close();
});

test('Gemini Live Translate holds audio until transcript validates and suppresses stale audio after cancelPlayback until next input', async () => {
  let callbacks: OpenGeminiLiveTranslateSessionParams['callbacks'] | null = null;
  const { options, events } = createBaseOptions(
    makeParams({ direction: 'en-to-th' }),
    {
      openLiveTranslateSession: async (params) => {
        callbacks = params.callbacks;
        return fakeTranslateSession();
      },
    }
  );
  const controller = await connectGeminiLiveTranslateBridge(options);
  const cb = callbacks!;

  // Audio arrives before the matching output transcript: held, not emitted yet.
  cb.onmessage({
    serverContent: {
      inputTranscription: { text: 'Hello' },
      modelTurn: { parts: [{ inlineData: { data: 'QQ==' } }] },
    },
  });
  assert.equal(events.audio.length, 0);

  // Matching validated transcript releases held audio and caption.
  cb.onmessage({
    serverContent: {
      outputTranscription: { text: 'สวัสดี' },
    },
  });
  assert.equal(events.audio.length, 1);
  assert.equal(events.audio[0]?.data, 'QQ==');
  assert.equal(events.outputs.at(-1)?.text, 'สวัสดี');

  const activeTurnId = events.audio[0].turnId;
  controller.onCancelPlayback?.(activeTurnId);
  assert.equal(events.bargeIns.length, 1);

  // Stale output/audio for the cancelled turn is dropped until the next input.
  cb.onmessage({
    serverContent: {
      outputTranscription: { text: 'ขอบคุณ' },
      modelTurn: { parts: [{ inlineData: { data: 'QkFE' } }] },
      turnComplete: true,
    },
  });
  assert.equal(events.outputs.length, 1);
  assert.equal(events.audio.length, 1);
  assert.equal(events.guardrail.length, 0);

  // Next microphone input clears suppression; fresh validated output emits.
  controller.sendAudioBase64('AAAA');
  cb.onmessage({
    serverContent: {
      inputTranscription: { text: 'See you' },
      outputTranscription: { text: 'แล้วเจอกัน' },
      modelTurn: { parts: [{ inlineData: { data: 'TkVX' } }] },
      turnComplete: true,
    },
  });
  assert.equal(events.outputs.length, 2);
  assert.equal(events.outputs[1]?.text, 'แล้วเจอกัน');
  assert.equal(events.audio.length, 2);
  assert.equal(events.audio[1]?.data, 'TkVX');
  controller.close();
});

test('Gemini Live Translate defers periodic rotate while a turn is active and rotates right after turnComplete', async () => {
  const opens: OpenGeminiLiveTranslateSessionParams[] = [];
  const { options } = createBaseOptions(makeParams({ direction: 'en-to-th' }), {
    rotateSessionMs: 40,
    openLiveTranslateSession: async (params) => {
      opens.push(params);
      return fakeTranslateSession();
    },
  });
  const controller = await connectGeminiLiveTranslateBridge(options);
  assert.equal(opens.length, 1);
  const firstCallbacks = opens[0]!.callbacks;
  firstCallbacks.onmessage({
    serverContent: {
      inputTranscription: { text: 'Hello' },
      outputTranscription: { text: 'สวัสดี' },
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(opens.length, 1, 'periodic rotate must wait while currentTurnId is active');

  firstCallbacks.onmessage({ serverContent: { turnComplete: true } });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(opens.length, 2, 'periodic rotate should run as soon as turn completes');
  controller.close();
});

test('Gemini Live Translate idle teardown completes an active turn before closing the slot', async () => {
  let callbacks: OpenGeminiLiveTranslateSessionParams['callbacks'] | null = null;
  let closedSessions = 0;
  const { options, events } = createBaseOptions(makeParams({ direction: 'en-to-th' }), {
    idleTeardownMs: 50,
    openLiveTranslateSession: async (params) => {
      callbacks = params.callbacks;
      return fakeTranslateSession({
        close: () => {
          closedSessions += 1;
        },
      });
    },
  });

  const controller = await connectGeminiLiveTranslateBridge(options);
  callbacks!.onmessage({
    serverContent: {
      inputTranscription: { text: 'Hello' },
      outputTranscription: { text: 'สวัสดี' },
    },
  });
  assert.equal(events.completes.length, 0, 'turn is still open before idle teardown');

  const deadline = Date.now() + 1_000;
  while (events.completes.length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(events.completes.length, 1, 'idle teardown must emit turnComplete');
  assert.equal(events.completes[0]?.empty, false);
  assert.ok(closedSessions >= 1, 'slot session closed during idle teardown');
  controller.close();
});

test('Gemini Live Translate rejects third-language input captions/output, keeps ET fi/en exemption, and clears cancel suppression only on genuine input', async () => {
  let callbacks: OpenGeminiLiveTranslateSessionParams['callbacks'] | null = null;
  const { options, events } = createBaseOptions(makeParams({ direction: 'en-to-th' }), {
    openLiveTranslateSession: async (params) => {
      callbacks = params.callbacks;
      return fakeTranslateSession();
    },
  });
  const controller = await connectGeminiLiveTranslateBridge(options);
  const cb = callbacks!;

  // Foreign speech (Vietnamese) must be suppressed: no caption, output, or audio.
  cb.onmessage({
    serverContent: {
      inputTranscription: { text: 'Xin chào', languageCode: 'vi-VN' },
      outputTranscription: { text: 'สวัสดีค่ะ' },
      modelTurn: { parts: [{ inlineData: { data: 'Rk9SRUlHTg==' } }] },
    },
  });
  assert.equal(events.inputs.length, 0);
  assert.equal(events.outputs.length, 0);
  assert.equal(events.audio.length, 0);

  // Even after a turnComplete, no output leaks.
  cb.onmessage({ serverContent: { turnComplete: true } });
  assert.equal(events.outputs.length, 0);
  assert.equal(events.audio.length, 0);

  // Genuine English input for the next utterance clears suppression and translates.
  cb.onmessage({
    serverContent: {
      inputTranscription: { text: 'Hello', languageCode: 'en-US' },
      outputTranscription: { text: 'สวัสดีครับ' },
      modelTurn: { parts: [{ inlineData: { data: 'R09PRA==' } }] },
    },
  });
  assert.equal(events.inputs.at(-1)?.text, 'Hello');
  assert.equal(events.outputs.at(-1)?.text, 'สวัสดีครับ');
  assert.equal(events.audio.at(-1)?.data, 'R09PRA==');
  const activeTurnId = events.audio.at(-1)!.turnId;

  // Cancel suppression must NOT be cleared by raw 20ms audio frames.
  controller.onCancelPlayback(activeTurnId);
  controller.sendAudioBase64('AAAA');
  cb.onmessage({
    serverContent: {
      outputTranscription: { text: 'ขอบคุณครับ' },
      modelTurn: { parts: [{ inlineData: { data: 'U1RBTEU=' } }] },
      turnComplete: true,
    },
  });
  assert.equal(events.outputs.length, 1);
  assert.equal(events.audio.length, 1);

  controller.close();

  // Estonian partner accepts Soniox/Gemini `fi`/`en` Latin mis-tags on genuine input.
  let etCallbacks: OpenGeminiLiveTranslateSessionParams['callbacks'] | null = null;
  const et = createBaseOptions(
    makeParams({ direction: 'et-to-th', partnerLang: 'et' }),
    {
      openLiveTranslateSession: async (params) => {
        etCallbacks = params.callbacks;
        return fakeTranslateSession();
      },
    }
  );
  const etController = await connectGeminiLiveTranslateBridge(et.options);
  etCallbacks!.onmessage({
    serverContent: {
      inputTranscription: { text: 'Tere', languageCode: 'fi-FI' },
      outputTranscription: { text: 'สวัสดีครับ' },
      turnComplete: true,
    },
  });
  assert.equal(et.events.inputs.length, 1);
  assert.equal(et.events.outputs.length, 1);
  etController.close();
});

test('Gemini Live Translate drops phantom noise and foreign-script input transcription without clearing post-cancel suppression', async () => {
  let callbacks: OpenGeminiLiveTranslateSessionParams['callbacks'] | null = null;
  const { options, events } = createBaseOptions(
    makeParams({ direction: 'en-to-th' }),
    {
      openLiveTranslateSession: async (params) => {
        callbacks = params.callbacks;
        return fakeTranslateSession();
      },
    }
  );
  const controller = await connectGeminiLiveTranslateBridge(options);
  const cb = callbacks!;

  // Establish post-cancel suppression.
  controller.onCancelPlayback();

  // Ambient noise phantoms and foreign-script tokens must be dropped without
  // clearing suppression or triggering phantom translations.
  cb.onmessage({
    serverContent: {
      inputTranscription: { text: '<noise>', languageCode: 'en-US' },
      outputTranscription: { text: 'สวัสดีครับ' },
      modelTurn: { parts: [{ inlineData: { data: 'QkFE' } }] },
      turnComplete: true,
    },
  });
  cb.onmessage({
    serverContent: {
      inputTranscription: { text: '[music]', languageCode: 'en-US' },
    },
  });
  cb.onmessage({
    serverContent: {
      inputTranscription: { text: 'Привет мир', languageCode: 'en-US' },
      outputTranscription: { text: 'สวัสดีครับ' },
      modelTurn: { parts: [{ inlineData: { data: 'QkFE' } }] },
      turnComplete: true,
    },
  });
  assert.equal(events.inputs.length, 0);
  assert.equal(events.outputs.length, 0);
  assert.equal(events.audio.length, 0);
  assert.equal(events.guardrail.length, 0);

  // Suppression is still active until genuine input arrives.
  cb.onmessage({
    serverContent: {
      outputTranscription: { text: 'สวัสดีครับ' },
      turnComplete: true,
    },
  });
  assert.equal(events.outputs.length, 0);

  // Genuine English input clears suppression and translates.
  cb.onmessage({
    serverContent: {
      inputTranscription: { text: 'Hello', languageCode: 'en-US' },
      outputTranscription: { text: 'สวัสดีครับ' },
      modelTurn: { parts: [{ inlineData: { data: 'R09PRA==' } }] },
      turnComplete: true,
    },
  });
  assert.equal(events.inputs.at(-1)?.text, 'Hello');
  assert.equal(events.outputs.at(-1)?.text, 'สวัสดีครับ');
  assert.equal(events.audio.at(-1)?.data, 'R09PRA==');

  controller.close();
});

test('Gemini Live Translate auto mode emits each input caption only from the slot owning the input language', async () => {
  const opens: OpenGeminiLiveTranslateSessionParams[] = [];
  const { options, events } = createBaseOptions(
    makeParams({ direction: 'auto', partnerLang: 'en' }),
    {
      openLiveTranslateSession: async (params) => {
        opens.push(params);
        return fakeTranslateSession();
      },
    }
  );
  const controller = await connectGeminiLiveTranslateBridge(options);
  assert.equal(opens.length, 2);
  const toTh = opens.find(
    (open) =>
      (open.config as { translationConfig?: { targetLanguageCode?: string } })
        .translationConfig?.targetLanguageCode === 'th'
  )!;
  const toEn = opens.find(
    (open) =>
      (open.config as { translationConfig?: { targetLanguageCode?: string } })
        .translationConfig?.targetLanguageCode === 'en'
  )!;

  // Thai input arrives on both direction-locked sessions: only the Thai-source (to-en) slot owns it.
  toTh.callbacks.onmessage({
    serverContent: {
      inputTranscription: { text: 'สวัสดีครับ', languageCode: 'th-TH' },
    },
  });
  assert.equal(events.inputs.length, 0);
  toEn.callbacks.onmessage({
    serverContent: {
      inputTranscription: { text: 'สวัสดีครับ', languageCode: 'th-TH' },
    },
  });
  assert.equal(events.inputs.length, 1);
  assert.deepEqual(events.inputs[0]?.meta, {
    sourceLang: 'th',
    targetLang: 'en',
  });

  // English input arrives on both sessions: only the English-source (to-th) slot owns it.
  toTh.callbacks.onmessage({
    serverContent: {
      inputTranscription: { text: 'Hello', languageCode: 'en-US' },
    },
  });
  assert.equal(events.inputs.length, 2);
  assert.deepEqual(events.inputs[1]?.meta, {
    sourceLang: 'en',
    targetLang: 'th',
  });
  toEn.callbacks.onmessage({
    serverContent: {
      inputTranscription: { text: 'Hello', languageCode: 'en-US' },
    },
  });
  assert.equal(events.inputs.length, 2, 'opposite slot must not duplicate the English caption');
  controller.close();
});

test('Gemini Live Translate resolves voice by speaker gender and safely handles playback ended without turnId when multiple slots are in flight', async () => {
  const opens: OpenGeminiLiveTranslateSessionParams[] = [];
  const { options, events } = createBaseOptions(
    makeParams({
      direction: 'auto',
      partnerLang: 'en',
      enSpeakerGender: 'male',
      thSpeakerGender: 'female',
    }),
    {
      openLiveTranslateSession: async (params) => {
        opens.push(params);
        return fakeTranslateSession();
      },
    }
  );
  const controller = await connectGeminiLiveTranslateBridge(options);
  const toTh = opens.find(
    (open) =>
      (open.config as { translationConfig?: { targetLanguageCode?: string } })
        .translationConfig?.targetLanguageCode === 'th'
  )!;
  const toEn = opens.find(
    (open) =>
      (open.config as { translationConfig?: { targetLanguageCode?: string } })
        .translationConfig?.targetLanguageCode === 'en'
  )!;
  assert.equal(
    (toTh.config as { speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: string } } } }).speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName,
    'Puck'
  );
  assert.equal(
    (toEn.config as { speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: string } } } }).speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName,
    'Kore'
  );

  // Open one turn in each slot.
  toTh.callbacks.onmessage({
    serverContent: {
      inputTranscription: { text: 'Hello', languageCode: 'en-US' },
      outputTranscription: { text: 'สวัสดีครับ' },
    },
  });
  toEn.callbacks.onmessage({
    serverContent: {
      inputTranscription: { text: 'สวัสดีครับ', languageCode: 'th-TH' },
      outputTranscription: { text: 'Hello' },
    },
  });
  // ended without turnId while two turns are in flight must not complete unrelated slots.
  controller.onPlaybackState?.({ state: 'ended' });
  assert.equal(events.completes.length, 0);
  // Explicit turnId completes only that slot's turn.
  controller.onPlaybackState?.({ state: 'ended', turnId: 1 });
  assert.equal(events.completes.length, 1);
  assert.equal(events.completes[0]?.turnId, 1);
  controller.close();
});

test('Gemini Live Translate reconnect backoff increments per attempt, ignores stale callbacks, and closes cleanly during backoff', async () => {
  const opens: OpenGeminiLiveTranslateSessionParams[] = [];
  const closedSessions: number[] = [];
  const backoffAttempts: number[] = [];
  const health: Array<{ code: string; detail?: string }> = [];
  const { options, events } = createBaseOptions(
    makeParams({ direction: 'en-to-th' }),
    {
      reconnectBackoffMs: (attempt) => {
        backoffAttempts.push(attempt);
        return 0;
      },
      onHealthEvent: (event) => health.push({ code: event.code, detail: event.detail }),
      openLiveTranslateSession: async (params) => {
        opens.push(params);
        const index = opens.length;
        return fakeTranslateSession({
          close: () => {
            closedSessions.push(index);
          },
        });
      },
    }
  );
  const controller = await connectGeminiLiveTranslateBridge(options);
  assert.equal(opens.length, 1);
  const firstCallbacks = opens[0]!.callbacks;

  firstCallbacks.onerror?.(new Error('socket lost'));
  // Old generation callbacks during backoff are ignored.
  firstCallbacks.onmessage({
    serverContent: {
      outputTranscription: { text: 'Stale output' },
      turnComplete: true,
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(opens.length, 2);
  assert.deepEqual(backoffAttempts, [1]);
  assert.equal(health.length, 1);
  assert.equal(health[0]?.code, 'model_fallback');
  assert.match(health[0]?.detail ?? '', /socket lost/);
  assert.deepEqual(closedSessions, [1]);
  assert.equal(events.outputs.length, 0);

  // Stale callbacks from the superseded session never affect the new session.
  firstCallbacks.onmessage({
    serverContent: { outputTranscription: { text: 'Old again' }, turnComplete: true },
  });
  firstCallbacks.onerror?.(new Error('old error'));
  firstCallbacks.onclose?.({ code: 1006 });
  assert.equal(opens.length, 2);
  assert.equal(health.length, 1);
  assert.equal(events.outputs.length, 0);

  // New session works.
  opens[1]!.callbacks.onmessage({
    serverContent: { outputTranscription: { text: 'สวัสดี' }, turnComplete: true },
  });
  assert.equal(events.outputs.length, 1);
  assert.equal(events.outputs[0]?.text, 'สวัสดี');

  // A second failure after a successful rebind starts backoff at attempt 1 again.
  opens[1]!.callbacks.onclose?.({ code: 1006 });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(opens.length, 3);
  assert.deepEqual(backoffAttempts, [1, 1]);
  controller.close();

  // Closing while a reconnect backoff is pending suppresses the scheduled open.
  const pendingOpens: OpenGeminiLiveTranslateSessionParams[] = [];
  const pendingCallbacks: Array<OpenGeminiLiveTranslateSessionParams['callbacks']> = [];
  const pending = createBaseOptions(makeParams({ direction: 'en-to-th' }), {
    reconnectBackoffMs: () => 25,
    openLiveTranslateSession: async (params) => {
      pendingOpens.push(params);
      pendingCallbacks.push(params.callbacks);
      return fakeTranslateSession();
    },
  });
  const pendingController = await connectGeminiLiveTranslateBridge(pending.options);
  pendingCallbacks[0]!.onerror?.(new Error('drop'));
  pendingController.close();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(pendingOpens.length, 1, 'closed bridge must not open after backoff');
});

test('Gemini Live Translate reconnect exhaustion calls backoff for attempts 1..6 before fatal close', async () => {
  const attempts: number[] = [];
  let opened = 0;
  let firstCallbacks: OpenGeminiLiveTranslateSessionParams['callbacks'] | null = null;
  const errors: string[] = [];
  const closes: Array<{ code: number; reason: string }> = [];
  const { options } = createBaseOptions(makeParams({ direction: 'en-to-th' }), {
    reconnectBackoffMs: (attempt) => {
      attempts.push(attempt);
      return 0;
    },
    onRuntimeError: (message) => errors.push(message),
    onRuntimeClose: (code, reason) => closes.push({ code, reason }),
    openLiveTranslateSession: async (params) => {
      opened += 1;
      if (opened === 1) {
        firstCallbacks = params.callbacks;
        return fakeTranslateSession();
      }
      throw new Error('still down');
    },
  });
  const controller = await connectGeminiLiveTranslateBridge(options);
  firstCallbacks!.onerror?.(new Error('lost'));
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(attempts, [1, 2, 3, 4, 5, 6]);
  assert.equal(opened, 7);
  assert.equal(errors.length, 1);
  assert.equal(closes.length, 1);
  assert.equal(closes[0]?.code, 1011);
  controller.close();
});

test('Gemini Live Translate silent audio pauses after 15s idle and a non-silent frame resumes forwarding', async () => {
  const sent: Array<Record<string, unknown>> = [];
  let closedCount = 0;
  const { options } = createBaseOptions(makeParams({ direction: 'en-to-th' }), {
    idleTeardownMs: 60_000,
    openLiveTranslateSession: async () => ({
      sendRealtimeInput: (payload) => sent.push(payload),
      close: () => {
        closedCount += 1;
      },
    }),
  });
  const controller = await connectGeminiLiveTranslateBridge(options);
  const silentOneSecond = Buffer.alloc(32_000, 0).toString('base64');
  const nonSilent = Buffer.alloc(320, 0);
  for (let i = 0; i + 1 < nonSilent.length; i += 2) {
    nonSilent.writeInt16LE(1000, i);
  }

  for (let i = 0; i < 15; i += 1) {
    controller.sendAudioBase64(silentOneSecond);
  }
  assert.equal(sent.length, 14, '15th silent second crosses pause threshold and is dropped');
  controller.sendAudioBase64(silentOneSecond);
  assert.equal(sent.length, 14, 'paused bridge drops further silent frames');
  controller.sendAudioBase64(nonSilent.toString('base64'));
  assert.equal(sent.length, 15, 'non-silent frame unpauses and forwards');
  assert.equal(closedCount, 0);
  controller.close();
  assert.equal(closedCount, 1);
});

test('Gemini Live Translate paused silent frames still refresh lastAudioAt for idle teardown (current behavior)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100_000 });
  let closedCount = 0;
  const { options } = createBaseOptions(makeParams({ direction: 'en-to-th' }), {
    idleTeardownMs: 30,
    openLiveTranslateSession: async () =>
      fakeTranslateSession({
        close: () => {
          closedCount += 1;
        },
      }),
  });
  const controller = await connectGeminiLiveTranslateBridge(options);
  const silentOneSecond = Buffer.alloc(32_000, 0).toString('base64');
  for (let i = 0; i < 15; i += 1) controller.sendAudioBase64(silentOneSecond);

  t.mock.timers.tick(20);
  controller.sendAudioBase64(silentOneSecond); // paused, but updates lastAudioAt
  t.mock.timers.tick(20);
  assert.equal(closedCount, 0, 'paused silent frame reset idle teardown clock');
  t.mock.timers.tick(30);
  assert.equal(closedCount, 1, 'teardown fires once no frames update lastAudioAt');
  controller.close();
});

test('Gemini Live Translate scoped cancel and playback-ended select only the matching multi-slot turn', async () => {
  const opens: OpenGeminiLiveTranslateSessionParams[] = [];
  const { options, events } = createBaseOptions(
    makeParams({ direction: 'auto', partnerLang: 'en' }),
    {
      openLiveTranslateSession: async (params) => {
        opens.push(params);
        return fakeTranslateSession();
      },
    }
  );
  const controller = await connectGeminiLiveTranslateBridge(options);
  const toTh = opens.find(
    (open) =>
      (open.config as { translationConfig?: { targetLanguageCode?: string } })
        .translationConfig?.targetLanguageCode === 'th'
  )!;
  const toEn = opens.find(
    (open) =>
      (open.config as { translationConfig?: { targetLanguageCode?: string } })
        .translationConfig?.targetLanguageCode === 'en'
  )!;

  // Open one active turn on each slot.
  toTh.callbacks.onmessage({
    serverContent: {
      inputTranscription: { text: 'Hello', languageCode: 'en-US' },
      outputTranscription: { text: 'สวัสดี' },
    },
  });
  toEn.callbacks.onmessage({
    serverContent: {
      inputTranscription: { text: 'สวัสดีครับ', languageCode: 'th-TH' },
      outputTranscription: { text: 'Hello there' },
    },
  });
  assert.equal(events.outputs.length, 2);

  // Scoped cancel on turn 1 emits bargeIn only for the to-th slot and suppresses its stale output.
  controller.onCancelPlayback?.(1);
  assert.equal(events.bargeIns.length, 1);
  assert.deepEqual(events.bargeIns[0], {
    turnId: 1,
    sourceLang: 'en',
    text: 'สวัสดี',
  });
  toTh.callbacks.onmessage({
    serverContent: {
      outputTranscription: { text: 'STALE' },
      turnComplete: true,
    },
  });
  assert.equal(events.outputs.length, 2, 'cancelled to-th slot drops stale output');

  // Turn 2 on the other slot is still active and can be completed via playback ended with no turnId
  // once it is the only in-flight turn.
  controller.onPlaybackState?.({ state: 'ended' });
  assert.equal(events.completes.length, 1);
  assert.equal(events.completes[0]?.turnId, 2);

  // A fresh genuine input on to-th clears suppression and creates a new turn; ended turnId=0
  // is treated as unspecified and completes it because it is now the only active turn.
  toTh.callbacks.onmessage({
    serverContent: {
      inputTranscription: { text: 'Good morning', languageCode: 'en-US' },
      outputTranscription: { text: 'อรุณสวัสดิ์ครับ' },
    },
  });
  assert.equal(events.outputs.length, 3);
  controller.onPlaybackState?.({ state: 'ended', turnId: 0 });
  assert.equal(events.completes.length, 2);
  assert.equal(
    events.completes[1]?.turnId,
    4,
    'stale turnComplete without an active turn consumes a turnId before the fresh turn'
  );

  // Explicit unknown turnId does not complete any active turn.
  toTh.callbacks.onmessage({
    serverContent: {
      inputTranscription: { text: 'See you', languageCode: 'en-US' },
      outputTranscription: { text: 'เจอกัน' },
    },
  });
  controller.onPlaybackState?.({ state: 'ended', turnId: 999 });
  assert.equal(events.completes.length, 2);
  controller.close();
});

test('Gemini Live Translate emits a pre-turn foreign-language guardrail event once and recovers on allowed input', async () => {
  let callbacks: OpenGeminiLiveTranslateSessionParams['callbacks'] | null = null;
  const { options, events } = createBaseOptions(
    makeParams({ direction: 'en-to-th' }),
    {
      openLiveTranslateSession: async (params) => {
        callbacks = params.callbacks;
        return fakeTranslateSession();
      },
    }
  );
  const controller = await connectGeminiLiveTranslateBridge(options);
  const cb = callbacks!;
  cb.onmessage({
    serverContent: {
      inputTranscription: { text: 'Xin chào', languageCode: 'vi-VN' },
    },
  });
  assert.equal(events.guardrail.length, 1);
  assert.equal('turnId' in (events.guardrail[0] ?? {}), false);
  assert.equal(events.guardrail[0]?.reason, 'foreign_language');
  assert.equal(events.guardrail[0]?.detail, 'vi');
  assert.equal(events.guardrail[0]?.action, 'rejected');
  assert.equal(events.guardrail[0]?.targetLang, 'th');
  assert.equal(events.inputs.length, 0);

  // Duplicate foreign language in the same suppressed state does not emit a second pre-turn event.
  cb.onmessage({
    serverContent: {
      inputTranscription: { text: 'cảm ơn', languageCode: 'vi-VN' },
    },
  });
  assert.equal(events.guardrail.length, 1);

  // Genuine allowed input clears rejection and emits caption/output.
  cb.onmessage({
    serverContent: {
      inputTranscription: { text: 'Hello', languageCode: 'en-US' },
      outputTranscription: { text: 'สวัสดีครับ' },
      turnComplete: true,
    },
  });
  assert.equal(events.inputs.length, 1);
  assert.equal(events.outputs.length, 1);
  assert.equal(events.outputs[0]?.text, 'สวัสดีครับ');
  assert.equal(events.completes.length, 1);
  controller.close();
});

test('Gemini Live Translate applies live memory updates by rotating slots with the new memory block in system instructions', async () => {
  const opens: OpenGeminiLiveTranslateSessionParams[] = [];
  const params = makeParams({
    direction: 'en-to-th',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
    scenePreset: 'everyday',
    sessionGlossary: 'InitialTerm',
    speakerMemory: { vocabulary: ['Alpha'], corrections: [] },
    partnerProfile: {
      politeParticle: 'khrap',
      register: 'formal',
      customGlossary: { Siam: 'สยาม' },
    },
  });
  const { options } = createBaseOptions(params, {
    openLiveTranslateSession: async (openParams) => {
      opens.push(openParams);
      return fakeTranslateSession();
    },
  });
  const controller = await connectGeminiLiveTranslateBridge(options);
  assert.equal(opens.length, 1);
  const firstConfig = opens[0]?.config as {
    systemInstruction?: string;
    speechConfig?: { voiceConfig?: { prebuiltVoiceConfig?: { voiceName?: string } } };
  };
  assert.equal(firstConfig.speechConfig?.voiceConfig?.prebuiltVoiceConfig?.voiceName, 'Puck');
  assert.match(firstConfig.systemInstruction ?? '', /Alpha/);
  assert.match(firstConfig.systemInstruction ?? '', /InitialTerm/);
  assert.match(firstConfig.systemInstruction ?? '', /Scene: everyday/);
  assert.match(firstConfig.systemInstruction ?? '', /Register: formal/);
  assert.match(firstConfig.systemInstruction ?? '', /"Siam" -> "สยาม"/);

  // Gender update is a no-op on this bridge; state and open sessions are untouched.
  controller.onGenderUpdate('female', 'male');
  assert.equal(opens.length, 1);
  assert.equal(params.enSpeakerGender, 'male');
  assert.equal(params.thSpeakerGender, 'female');

  // Memory update applies all fields and rotates with the new instruction.
  controller.updateMemory?.({
    speakerMemory: {
      vocabulary: ['Beta'],
      corrections: [{ id: 'c1', heard: 'beta', meant: 'Beta', lang: 'en' }],
    },
    sessionGlossary: 'LateTerm',
    scenePreset: 'travel',
    pausePacing: 'relaxed',
    simultaneousSpeech: true,
  });
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(opens.length, 2);
  assert.deepEqual(params.speakerMemory.vocabulary, ['Beta']);
  assert.equal(params.sessionGlossary, 'LateTerm');
  assert.equal(params.scenePreset, 'travel');
  assert.equal(params.pausePacing, 'relaxed');
  assert.equal(params.simultaneousSpeech, true);
  const secondConfig = opens[1]?.config as {
    systemInstruction?: string;
    speechConfig?: { voiceConfig?: { prebuiltVoiceConfig?: { voiceName?: string } } };
  };
  assert.equal(secondConfig.speechConfig?.voiceConfig?.prebuiltVoiceConfig?.voiceName, 'Puck');
  assert.match(secondConfig.systemInstruction ?? '', /Beta/);
  assert.match(secondConfig.systemInstruction ?? '', /LateTerm/);
  assert.match(secondConfig.systemInstruction ?? '', /Scene: travel/);
  assert.doesNotMatch(secondConfig.systemInstruction ?? '', /Alpha|InitialTerm/);

  // No-op memory update does not rotate again.
  controller.updateMemory?.({
    speakerMemory: {
      vocabulary: ['Beta'],
      corrections: [{ id: 'c1', heard: 'beta', meant: 'Beta', lang: 'en' }],
    },
    sessionGlossary: 'LateTerm',
    scenePreset: 'travel',
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(opens.length, 2);

  // A tone update rotates using the latest memory block.
  controller.onToneUpdate('polite');
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(opens.length, 3);
  const thirdConfig = opens[2]?.config as { systemInstruction?: string };
  assert.match(thirdConfig.systemInstruction ?? '', /Register: formal/);
  assert.match(thirdConfig.systemInstruction ?? '', /Scene: travel/);
  assert.match(thirdConfig.systemInstruction ?? '', /Beta/);
  assert.match(thirdConfig.systemInstruction ?? '', /LateTerm/);

  // Same partnerProfile JSON does not rotate; a changed profile rotates and applies new glossary.
  const sameProfile = {
    politeParticle: 'khrap' as const,
    register: 'formal' as const,
    customGlossary: { Siam: 'สยาม' },
  };
  controller.updatePartnerProfile?.(sameProfile);
  assert.equal(opens.length, 3);
  controller.updatePartnerProfile?.({
    politeParticle: 'kha',
    register: 'polite',
    customGlossary: { Pad: 'ผัด' },
  });
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(opens.length, 4);
  const fourthConfig = opens[3]?.config as { systemInstruction?: string };
  assert.match(fourthConfig.systemInstruction ?? '', /Register: polite/);
  assert.match(fourthConfig.systemInstruction ?? '', /"Pad" -> "ผัด"/);
  assert.doesNotMatch(fourthConfig.systemInstruction ?? '', /"Siam"/);
  assert.match(fourthConfig.systemInstruction ?? '', /Beta/);
  assert.match(fourthConfig.systemInstruction ?? '', /LateTerm/);

  // Null profile clears and rotates.
  controller.updatePartnerProfile?.(null);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(opens.length, 5);
  const fifthConfig = opens[4]?.config as { systemInstruction?: string };
  assert.doesNotMatch(fifthConfig.systemInstruction ?? '', /"Pad"/);
  assert.equal(params.partnerProfile, undefined);
  assert.match(fifthConfig.systemInstruction ?? '', /Beta/);
  controller.close();
});
