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
  const fakeSession = (): GeminiLiveTranslateSessionLike => ({
    sendRealtimeInput: () => {},
    close: () => {},
  });
  const { options } = createBaseOptions(
    makeParams({
      direction: 'auto',
      devConfig: { geminiLiveTranslateModel: 'gemini-4-live-translate' },
    }),
    {
      openLiveTranslateSession: async (params) => {
        opens.push(params);
        return fakeSession();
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

test('Gemini Live Translate guardrail quarantines meta-commentary output and audio for that turn, then recovers cleanly', async () => {
  let callbacks: OpenGeminiLiveTranslateSessionParams['callbacks'] | null = null;
  const { options, events } = createBaseOptions(makeParams(), {
    openLiveTranslateSession: async (params) => {
      callbacks = params.callbacks;
      return {
        sendRealtimeInput: () => {},
        close: () => {},
      } satisfies GeminiLiveTranslateSessionLike;
    },
  });

  const controller = await connectGeminiLiveTranslateBridge(options);
  const cb = callbacks!;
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

  // Later chunks of the rejected turn must stay quarantined.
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

  // Next turn recovers with clean caption + audio.
  cb.onmessage({
    serverContent: {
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
  assert.deepEqual(events.completes[1], { empty: false, turnId: 2 });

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
        return {
          sendRealtimeInput: () => {},
          close: () => sessionCloses.push(idx),
        } satisfies GeminiLiveTranslateSessionLike;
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
        return {
          sendRealtimeInput: () => {},
          close: () => {},
        } satisfies GeminiLiveTranslateSessionLike;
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
        return {
          sendRealtimeInput: () => {},
          close: () => {},
        } satisfies GeminiLiveTranslateSessionLike;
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
      return {
        sendRealtimeInput: () => {},
        close: () => {},
      } satisfies GeminiLiveTranslateSessionLike;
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
      return {
        sendRealtimeInput: () => {},
        close: () => {
          closedSessions += 1;
        },
      } satisfies GeminiLiveTranslateSessionLike;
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
      return {
        sendRealtimeInput: () => {},
        close: () => {},
      } satisfies GeminiLiveTranslateSessionLike;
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
        return {
          sendRealtimeInput: () => {},
          close: () => {},
        } satisfies GeminiLiveTranslateSessionLike;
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

test('Gemini Live Translate auto mode emits each input caption only from the slot owning the input language', async () => {
  const opens: OpenGeminiLiveTranslateSessionParams[] = [];
  const { options, events } = createBaseOptions(
    makeParams({ direction: 'auto', partnerLang: 'en' }),
    {
      openLiveTranslateSession: async (params) => {
        opens.push(params);
        return {
          sendRealtimeInput: () => {},
          close: () => {},
        } satisfies GeminiLiveTranslateSessionLike;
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
        return {
          sendRealtimeInput: () => {},
          close: () => {},
        } satisfies GeminiLiveTranslateSessionLike;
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
