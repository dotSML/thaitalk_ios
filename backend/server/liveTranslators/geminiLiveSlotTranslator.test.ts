import assert from 'node:assert/strict';
import test from 'node:test';
import type { LiveServerMessage } from '@google/genai';
import type {
  ConnectUnifiedLiveBridgeOptions,
  DispatchedLiveTurnTask,
  GeminiLiveSession,
  LiveTranslatorHost,
  LiveTurnLanguagePair,
  OpenGeminiLiveSessionFn,
  OpenGeminiLiveSessionParams,
} from '../liveBridgeTypes.ts';
import type {
  StreamNativeSpeechParams,
  StreamNativeSpeechResult,
} from '../translationService.ts';
import { pcmChunksToWavBase64 } from '../shared/utils/audioCodec.ts';
import { resolveServerDevConfig } from '../shared/utils/devSettings.ts';
import type { ServerDevConfig } from '../shared/utils/devSettings.ts';
import {
  SpokenAudioTurnSequencer,
  SpokenOutputEchoTracker,
} from '../shared/utils/sonioxDuplexLogic.ts';
import { SonioxSessionContextTracker } from '../shared/utils/sonioxLiveLogic.ts';
import { createGeminiLiveSlotTranslator } from './geminiLiveSlotTranslator.ts';

interface FakeGeminiOpen {
  params: OpenGeminiLiveSessionParams;
  session: GeminiLiveSession;
  closed: boolean;
  closeCalls: number;
  sendClientContentCalls: unknown[];
}

function createFakeGeminiOpener(): {
  opens: FakeGeminiOpen[];
  openGeminiSession: OpenGeminiLiveSessionFn;
} {
  const opens: FakeGeminiOpen[] = [];
  const openGeminiSession: OpenGeminiLiveSessionFn = async (params) => {
    const record: FakeGeminiOpen = {
      params,
      session: null as unknown as GeminiLiveSession,
      closed: false,
      closeCalls: 0,
      sendClientContentCalls: [],
    };
    const session = {
      sendClientContent: (payload: unknown) => {
        record.sendClientContentCalls.push(payload);
      },
      close: () => {
        record.closed = true;
        record.closeCalls += 1;
      },
    } as unknown as GeminiLiveSession;
    record.session = session;
    opens.push(record);
    return { session, model: 'gemini-live-1' };
  };
  return { opens, openGeminiSession };
}

function emitContent(
  open: FakeGeminiOpen,
  content: Record<string, unknown>
): void {
  open.params.onMessage({
    serverContent: content,
  } as unknown as LiveServerMessage);
}

function emitGoAway(open: FakeGeminiOpen): void {
  open.params.onMessage({
    goAway: { timeLeft: '5s' },
  } as unknown as LiveServerMessage);
}

function emitError(open: FakeGeminiOpen, message = 'stream error'): void {
  open.params.onError(new Error(message) as unknown as ErrorEvent);
}

function makeAudiblePcmBase64(byteCount = 480, fill = 0x22): string {
  return Buffer.alloc(byteCount, fill).toString('base64');
}

interface HostHarness {
  host: LiveTranslatorHost;
  params: OpenGeminiLiveSessionParams['sessionParams'];
  outputs: Array<{ text: string; turnId: number }>;
  replaces: Array<{ text: string; turnId: number }>;
  finals: Array<{ turnId: number; text: string; hadAudibleAudio: boolean }>;
  completes: Array<{ turnId: number; empty: boolean | undefined }>;
  telemetry: Array<{ turnId: number; patch: Record<string, unknown> }>;
  droppedTelemetry: unknown[];
  progress: number[];
  health: Array<{ code: string; severity?: string; message?: string; detail?: string }>;
  guardrail: Array<{
    turnId?: number;
    targetLang?: string;
    reason: string;
    detail?: string;
    action: string;
  }>;
  emittedAudio: Array<{ turnId: number; chunk: string }>;
  audioCompletes: Array<{ turnId: number; empty: boolean | undefined }>;
  cancelledTurnIds: Set<number>;
  markCancelledCalls: number[];
  clearDeadlineCalls: number;
  echoCancelCalls: number;
  pruneCalls: number;
  providerErrors: Array<{ provider: string; error: unknown }>;
  runtimeErrors: string[];
  setClosed: (closed: boolean) => void;
  setTone: (tone: 'couple' | 'casual' | 'polite') => void;
  setGenders: (
    en: 'male' | 'female' | 'neutral',
    th: 'male' | 'female' | 'neutral'
  ) => void;
  setDevConfig: (patch: Partial<ServerDevConfig>) => void;
  setDevOverrides: (patch: Partial<ServerDevConfig>) => void;
  setGeminiVoiceOverride: (
    targetLang: 'th' | 'en' | 'et',
    voice: string | undefined
  ) => void;
  setFaceToFaceVoices: (voices: {
    cloned?: Record<string, string | undefined>;
    matched?: Record<string, string | undefined>;
  }) => void;
  contextTracker: SonioxSessionContextTracker;
}

function createHostHarness(
  params: OpenGeminiLiveSessionParams['sessionParams']
): HostHarness {
  const outputs: HostHarness['outputs'] = [];
  const replaces: HostHarness['replaces'] = [];
  const finals: HostHarness['finals'] = [];
  const completes: HostHarness['completes'] = [];
  const telemetry: HostHarness['telemetry'] = [];
  const droppedTelemetry: unknown[] = [];
  const progress: number[] = [];
  const health: HostHarness['health'] = [];
  const guardrail: HostHarness['guardrail'] = [];
  const emittedAudio: HostHarness['emittedAudio'] = [];
  const audioCompletes: HostHarness['audioCompletes'] = [];
  const cancelledTurnIds = new Set<number>();
  const markCancelledCalls: number[] = [];
  let clearDeadlineCalls = 0;
  let echoCancelCalls = 0;
  let pruneCalls = 0;
  const providerErrors: HostHarness['providerErrors'] = [];
  const runtimeErrors: string[] = [];
  let closed = false;
  let tone = params.tone;
  let enGender = params.enSpeakerGender;
  let thGender = params.thSpeakerGender;
  let textOnly = Boolean(params.textOnly);
  const devConfig = resolveServerDevConfig(params.devConfig);
  const devOverrides: Partial<ServerDevConfig> = {};
  const geminiVoiceOverrides = new Map<string, string>();
  let faceToFaceClonedVoices: Record<string, string | undefined> = {};
  let faceToFaceMatchedVoices: Record<string, string | undefined> = {};
  const turnLanguages = new Map<number, LiveTurnLanguagePair>();
  const contextTracker = new SonioxSessionContextTracker(
    params.recentContext,
    8
  );
  const audioSequencer = new SpokenAudioTurnSequencer({
    emitAudio: (turnId, chunk) => emittedAudio.push({ turnId, chunk }),
    emitComplete: (turnId, empty) => audioCompletes.push({ turnId, empty }),
  });
  const echoTracker = new SpokenOutputEchoTracker({
    partnerLang: params.partnerLang,
  });
  const originalNoteCancelled = echoTracker.notePlaybackCancelled.bind(echoTracker);
  echoTracker.notePlaybackCancelled = () => {
    echoCancelCalls += 1;
    return originalNoteCancelled();
  };
  const fakeTtsClient = {
    prewarm: () => {},
    cancelTurn: () => {},
    cancelAll: () => {},
    appendText: () => {},
    finishText: () => {},
    startStream: () => {},
    close: () => {},
  };

  const host: LiveTranslatorHost = {
    params,
    gatheringMode: false,
    isClosedOrAborted: () => closed,
    getIsTextOnly: () => textOnly,
    getTone: () => tone,
    getEnSpeakerGender: () => enGender,
    getThSpeakerGender: () => thGender,
    getSpeakerMemory: () => params.speakerMemory,
    getSessionGlossary: () => params.sessionGlossary ?? '',
    getScenePreset: () => params.scenePreset ?? 'everyday',
    getDevConfig: () => devConfig,
    getDevOverrides: () => devOverrides,
    getSttRegion: () => 'eu',
    resolveGeminiVoiceOverride: (targetLang) =>
      geminiVoiceOverrides.get(targetLang) as
        | ReturnType<LiveTranslatorHost['resolveGeminiVoiceOverride']>
        | undefined,
    resolveSonioxVoiceOverride: () => undefined,
    resolveFaceToFaceClonedVoice: (sourceLang) =>
      faceToFaceClonedVoices[sourceLang],
    resolveFaceToFaceMatchedVoice: (sourceLang) =>
      faceToFaceMatchedVoices[sourceLang],
    getEffectiveSpeakerMemory: () => params.speakerMemory,
    getKnownCopyThroughTerms: () => [],
    isSimultaneousSpeechActive: () => false,
    getGatheringSpeakerProfile: () => undefined,
    hasActiveOrPendingClonedVoices: () => false,
    contextTracker,
    audioSequencer,
    echoTracker,
    getOrCreateSonioxTtsClient: () =>
      fakeTtsClient as unknown as ReturnType<
        LiveTranslatorHost['getOrCreateSonioxTtsClient']
      >,
    getExistingSonioxTtsClient: () =>
      fakeTtsClient as unknown as ReturnType<
        LiveTranslatorHost['getExistingSonioxTtsClient']
      >,
    setTurnLanguages: (turnId, langs) => turnLanguages.set(turnId, langs),
    getTurnLanguages: (turnId) => turnLanguages.get(turnId),
    mergeTurnMeta: () => {},
    emitOutputTranscript: (text, turnId) => outputs.push({ text, turnId }),
    replaceOutputTranscript: (text, turnId) => replaces.push({ text, turnId }),
    getCurrentSttLagMs: () => 0,
    setFinalOutputText: (turnId, text, hadAudibleAudio) =>
      finals.push({ turnId, text, hadAudibleAudio }),
    emitTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
    emitTurnProgress: (turnId) => progress.push(turnId),
    emitHealthEvent: (event) =>
      health.push({
        code: event.code,
        severity: event.severity,
        message: event.message,
        detail: event.detail,
      }),
    emitGuardrailEvent: (event) =>
      guardrail.push({
        turnId: event.turnId,
        targetLang: event.targetLang,
        reason: event.reason,
        detail: event.detail,
        action: event.action,
      }),
    getPartnerProfile: () => params.partnerProfile,
    sendAgentText: () => {},
    attachTurnTelemetry: (turnId, patch) =>
      telemetry.push({ turnId, patch }),
    emitTurnTelemetry: (value) => droppedTelemetry.push(value),
    emitRuntimeError: (message) => runtimeErrors.push(message),
    reportProviderAuthOrConfigError: (error, provider) =>
      providerErrors.push({ provider, error }),
    isTurnAudioCancelled: (turnId) => cancelledTurnIds.has(turnId),
    markTurnAudioCancelled: (turnId) => {
      markCancelledCalls.push(turnId);
      cancelledTurnIds.add(turnId);
    },
    pruneCancelledTurnIds: () => {
      pruneCalls += 1;
    },
    clearClientPlaybackDeadline: () => {
      clearDeadlineCalls += 1;
    },
    resolveLangPairForLane: () => ({ sourceLang: 'en', targetLang: 'th' }),
    reserveLaneFirstAudioBarrier: () => ({
      prevBarrier: Promise.resolve(),
      markReady: () => {},
    }),
  };

  return {
    host,
    params,
    outputs,
    replaces,
    finals,
    completes,
    telemetry,
    droppedTelemetry,
    progress,
    health,
    guardrail,
    emittedAudio,
    audioCompletes,
    cancelledTurnIds,
    markCancelledCalls,
    get clearDeadlineCalls() {
      return clearDeadlineCalls;
    },
    get echoCancelCalls() {
      return echoCancelCalls;
    },
    get pruneCalls() {
      return pruneCalls;
    },
    providerErrors,
    runtimeErrors,
    setClosed: (value) => {
      closed = value;
    },
    setTone: (value) => {
      tone = value;
    },
    setGenders: (en, th) => {
      enGender = en;
      thGender = th;
    },
    setDevConfig: (patch) => {
      Object.assign(devConfig, patch);
    },
    setDevOverrides: (patch) => {
      Object.assign(devOverrides, patch);
    },
    setGeminiVoiceOverride: (targetLang, voice) => {
      if (voice === undefined) geminiVoiceOverrides.delete(targetLang);
      else geminiVoiceOverrides.set(targetLang, voice);
    },
    setFaceToFaceVoices: (voices) => {
      faceToFaceClonedVoices = voices.cloned ?? {};
      faceToFaceMatchedVoices = voices.matched ?? {};
    },
    contextTracker,
  };
}

function makeParams(
  overrides: Partial<OpenGeminiLiveSessionParams['sessionParams']> = {}
): OpenGeminiLiveSessionParams['sessionParams'] {
  return {
    direction: 'en-to-th',
    partnerLang: 'en',
    turnMode: 'auto',
    tone: 'couple',
    textOnly: false,
    liveModel: 'gemini-4-live',
    liveTts: 'gemini-3.8-tts',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
    enSpeakerName: 'Sten',
    thSpeakerName: 'Ploy',
    recentContext: [],
    speakerMemory: { vocabulary: [], corrections: [] },
    ...overrides,
  };
}

function makeOptions(
  harness: HostHarness,
  overrides: Partial<ConnectUnifiedLiveBridgeOptions> = {}
): ConnectUnifiedLiveBridgeOptions {
  return {
    apiKey: 'sk_test_gemini_slots',
    params: harness.params,
    isAborted: () => harness.host.isClosedOrAborted(),
    onInputTranscript: () => {},
    onOutputTranscript: () => {},
    onAudioChunk: () => true,
    onTurnComplete: () => {},
    onRuntimeError: () => {},
    onRuntimeClose: () => {},
    streamTextTranslation: async () => ({
      producedOutput: false,
      fullText: '',
    }),
    streamNativeSpeech: async () => ({
      emittedAudio: false,
      totalBytes: 0,
      chunkCount: 0,
      model: 'gemini-3.8-flash-tts',
    }),
    ...overrides,
  };
}

function makeTask(
  turnId: number,
  sourceText: string,
  langs: LiveTurnLanguagePair = { sourceLang: 'en', targetLang: 'th' },
  turnExtra: Record<string, unknown> = {}
): DispatchedLiveTurnTask {
  return {
    turn: { text: sourceText, reason: 'endpoint', ...turnExtra },
    turnId,
    langs,
    cleanedOriginal: sourceText,
    mtInputText: sourceText,
    enqueuedAt: Date.now(),
    sttLagMs: 0,
  };
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 2_000,
  label = 'condition'
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  if (predicate()) return;
  throw new Error(`Timed out waiting for ${label}`);
}

test('geminiLiveSlotTranslator rotates immediately on idle goAway and defers active-turn goAway until turnComplete', async () => {
  const params = makeParams();
  const harness = createHostHarness(params);
  const fake = createFakeGeminiOpener();
  const translator = createGeminiLiveSlotTranslator(
    harness.host,
    makeOptions(harness, { openGeminiSession: fake.openGeminiSession })
  );
  try {
    translator.startPrewarm?.();
    await waitForCondition(() => fake.opens.length === 1, 2_000, 'prewarm open');
    assert.equal(fake.opens[0]?.closed, false);

    // Idle slot: goAway invalidates and prewarms a fresh session immediately.
    emitGoAway(fake.opens[0]);
    await waitForCondition(() => fake.opens.length === 2, 2_000, 'idle prewarm rotation');
    assert.equal(fake.opens[0]?.closed, true);
    assert.equal(fake.opens[1]?.closed, false);

    // Dispatch a turn on the new session, then send goAway mid-turn.
    translator.onTurnDispatched(makeTask(1, 'Hello'));
    await waitForCondition(
      () => fake.opens[1]?.sendClientContentCalls.length === 1,
      2_000,
      'active turn send'
    );
    emitGoAway(fake.opens[1]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(fake.opens.length, 2, 'active turn must defer goAway rotation');
    assert.equal(fake.opens[1]?.closed, false);

    emitContent(fake.opens[1], {
      outputTranscription: { text: 'สวัสดีครับ' },
      turnComplete: true,
    });
    await waitForCondition(
      () => harness.completes.length === 1 && fake.opens.length === 3,
      2_000,
      'turnComplete rotation'
    );
    assert.equal(fake.opens[1]?.closed, true);
    assert.equal(fake.opens[2]?.closed, false);
    assert.deepEqual(harness.completes[0], { turnId: 1, empty: false });
    assert.deepEqual(harness.outputs, [{ turnId: 1, text: 'สวัสดีครับ' }]);
  } finally {
    translator.dispose();
  }
});

test('geminiLiveSlotTranslator holds opening transcript/audio until release then flushes together', async () => {
  const params = makeParams({ devConfig: { allowModelFallback: false } });
  const harness = createHostHarness(params);
  const fake = createFakeGeminiOpener();
  const translator = createGeminiLiveSlotTranslator(
    harness.host,
    makeOptions(harness, { openGeminiSession: fake.openGeminiSession })
  );
  try {
    translator.onTurnDispatched(makeTask(1, 'Hello'));
    await waitForCondition(
      () => fake.opens[0]?.sendClientContentCalls.length === 1,
      2_000,
      'attempt start'
    );
    const open = fake.opens[0]!;
    const audio = makeAudiblePcmBase64();

    emitContent(open, {
      outputTranscription: { text: 'ส' },
      modelTurn: { parts: [{ inlineData: { data: audio } }] },
    });
    assert.equal(harness.outputs.length, 0, 'short target-script prefix stays buffered');
    assert.equal(harness.emittedAudio.length, 0, 'buffered audio waits with transcript');

    emitContent(open, {
      outputTranscription: { text: 'วัสดีครับ' },
    });
    assert.equal(harness.outputs.length, 2, 'buffered transcript chunks flush individually');
    assert.deepEqual(
      harness.outputs.map((entry) => entry.text),
      ['ส', 'วัสดีครับ']
    );
    assert.equal(harness.emittedAudio.length, 1);
    assert.equal(harness.emittedAudio[0]?.chunk, audio);
    // Once opened, later transcript deltas emit directly.
    emitContent(open, { outputTranscription: { text: '!' } });
    assert.equal(harness.outputs.length, 3);
    assert.equal(harness.outputs[2]?.text, '!');

    emitContent(open, { turnComplete: true });
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'completion'
    );
    assert.equal(harness.completes[0]?.empty, false);
    assert.equal(harness.finals[0]?.text, 'สวัสดีครับ!');
  } finally {
    translator.dispose();
  }
});

test('geminiLiveSlotTranslator rejects meta transcript and audio-only opening output without leaking output', async () => {
  const params = makeParams({ devConfig: { allowModelFallback: false } });
  const harness = createHostHarness(params);
  const fake = createFakeGeminiOpener();
  const translator = createGeminiLiveSlotTranslator(
    harness.host,
    makeOptions(harness, { openGeminiSession: fake.openGeminiSession })
  );
  try {
    translator.onTurnDispatched(makeTask(1, 'Hello'));
    await waitForCondition(
      () => fake.opens[0]?.sendClientContentCalls.length === 1,
      2_000,
      'attempt1 start'
    );
    const firstOpen = fake.opens[0]!;
    const audio = makeAudiblePcmBase64();
    emitContent(firstOpen, {
      outputTranscription: {
        text: 'Sure, I can help you translate that! This phrase carries a warm Thai nuance.',
      },
      modelTurn: { parts: [{ inlineData: { data: audio } }] },
    });
    await waitForCondition(
      () => harness.completes.length === 1 && fake.opens.length === 2,
      2_000,
      'meta rejection completion'
    );
    assert.equal(harness.outputs.length, 0);
    assert.equal(harness.emittedAudio.length, 0);
    assert.equal(harness.guardrail.length, 1);
    assert.equal(harness.guardrail[0]?.action, 'rejected');
    assert.equal(harness.guardrail[0]?.reason, 'length_ratio');
    assert.equal(harness.completes[0]?.empty, true);
    assert.equal(firstOpen.closed, true, 'rejected slot rotates and prewarms');

    // Audio-only output with interrupted end is also rejected without a guardrail event.
    translator.onTurnDispatched(makeTask(2, 'Thank you'));
    await waitForCondition(
      () => fake.opens[1]?.sendClientContentCalls.length === 1,
      2_000,
      'attempt2 start'
    );
    const secondOpen = fake.opens[1]!;
    emitContent(secondOpen, {
      modelTurn: { parts: [{ inlineData: { data: 'QkFE' } }] },
      interrupted: true,
    });
    await waitForCondition(
      () => harness.completes.length === 2,
      2_000,
      'audio-only rejection completion'
    );
    assert.equal(harness.outputs.length, 0);
    assert.equal(harness.emittedAudio.length, 0);
    assert.equal(harness.guardrail.length, 1);
    assert.equal(harness.completes[1]?.empty, true);
  } finally {
    translator.dispose();
  }
});

test('geminiLiveSlotTranslator retries a stalled/buffered attempt on a fresh session and emits only the successful output', async () => {
  const params = makeParams({ devConfig: { allowModelFallback: false } });
  const harness = createHostHarness(params);
  const fake = createFakeGeminiOpener();
  const translator = createGeminiLiveSlotTranslator(
    harness.host,
    makeOptions(harness, { openGeminiSession: fake.openGeminiSession })
  );
  try {
    translator.onTurnDispatched(makeTask(1, 'Hello'));
    await waitForCondition(
      () => fake.opens[0]?.sendClientContentCalls.length === 1,
      2_000,
      'attempt1 start'
    );
    // First attempt emits only an unreleased opening-buffer prefix, then errors.
    emitContent(fake.opens[0]!, {
      outputTranscription: { text: 'ส' },
    });
    emitError(fake.opens[0]!, 'stall before output');
    await waitForCondition(
      () => fake.opens.length === 2 && fake.opens[1]?.sendClientContentCalls.length === 1,
      2_000,
      'retry attempt2 start'
    );
    assert.equal(fake.opens[0]?.closed, true);
    assert.equal(harness.outputs.length, 0, 'buffered partial prefix is discarded before retry');
    emitContent(fake.opens[1]!, {
      outputTranscription: { text: 'สวัสดีครับ' },
      turnComplete: true,
    });
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'retry completion'
    );
    assert.deepEqual(harness.outputs, [{ turnId: 1, text: 'สวัสดีครับ' }]);
    assert.deepEqual(harness.completes, [{ turnId: 1, empty: false }]);
    assert.equal(harness.telemetry[0]?.patch.mtModel, 'gemini-live-1');
  } finally {
    translator.dispose();
  }
});

test('geminiLiveSlotTranslator error after already-emitted output does not retry or push incomplete context', async () => {
  const params = makeParams({ devConfig: { allowModelFallback: false } });
  const harness = createHostHarness(params);
  const fake = createFakeGeminiOpener();
  const translator = createGeminiLiveSlotTranslator(
    harness.host,
    makeOptions(harness, { openGeminiSession: fake.openGeminiSession })
  );
  try {
    translator.onTurnDispatched(makeTask(1, 'Hello'));
    await waitForCondition(
      () => fake.opens[0]?.sendClientContentCalls.length === 1,
      2_000,
      'attempt start'
    );
    emitContent(fake.opens[0]!, {
      outputTranscription: { text: 'สวัสดีครับ' },
    });
    await waitForCondition(() => harness.outputs.length === 1, 2_000, 'output emit');
    emitError(fake.opens[0]!, 'interrupted mid-output');
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'incomplete completion'
    );
    assert.equal(fake.opens.length, 1, 'emitted output must not retry on error');
    assert.equal(harness.completes[0]?.empty, false);
    assert.equal(harness.finals[0]?.text, 'สวัสดีครับ');
    assert.equal(
      harness.contextTracker.getRecent(4).length,
      0,
      'incomplete output must not be pushed into context'
    );
  } finally {
    translator.dispose();
  }
});

test('geminiLiveSlotTranslator text-only path bypasses slots, emits output/telemetry, and handles rejected and fallback translations', async () => {
  const params = makeParams({
    textOnly: true,
    devConfig: { allowModelFallback: false },
  });
  const harness = createHostHarness(params);
  let openCalls = 0;
  let streamCalls = 0;
  const translator = createGeminiLiveSlotTranslator(
    harness.host,
    makeOptions(harness, {
      openGeminiSession: async () => {
        openCalls += 1;
        throw new Error('Should not open Gemini slot for textOnly');
      },
      streamTextTranslation: async (streamParams) => {
        streamCalls += 1;
        if (streamCalls === 1) {
          streamParams.onTextDelta('ข้อความอย่างเดียวนะ');
          return {
            producedOutput: true,
            fullText: 'ข้อความอย่างเดียวนะ',
          };
        }
        if (streamCalls === 2) {
          streamParams.onTextDelta(
            'Sure, I can help you translate that! This phrase carries a warm Thai nuance.'
          );
          return { producedOutput: false, fullText: '' };
        }
        throw new Error('stream failed');
      },
    })
  );
  try {
    translator.onTurnDispatched(makeTask(1, 'Text only'));
    await waitForCondition(() => harness.completes.length === 1, 2_000, 'text-only turn1');
    assert.equal(openCalls, 0);
    assert.deepEqual(harness.outputs, [{ turnId: 1, text: 'ข้อความอย่างเดียวนะ' }]);
    assert.equal(harness.completes[0]?.empty, false);
    assert.equal(harness.finals[0]?.text, 'ข้อความอย่างเดียวนะ');
    assert.equal(harness.finals[0]?.hadAudibleAudio, false);
    assert.equal(harness.telemetry[0]?.patch.mtModel, 'gemini-4-helium');
    assert.equal(harness.telemetry[0]?.patch.mtUsedFallback, false);

    // Streaming guardrail rejection emits guardrail event and empty completion.
    translator.onTurnDispatched(makeTask(2, 'Reject me'));
    await waitForCondition(() => harness.completes.length === 2, 2_000, 'text-only rejected');
    assert.equal(
      harness.guardrail.filter((event) => event.action === 'rejected').length,
      1
    );
    assert.equal(harness.completes[1]?.empty, true);
    assert.equal(harness.outputs.length, 1);

    // Stream failure falls back to sanitized turn.fallbackTranslation.
    translator.onTurnDispatched(
      makeTask(3, 'Use fallback', { sourceLang: 'en', targetLang: 'th' }, {
        fallbackTranslation: 'ข้อความสำรอง',
      })
    );
    await waitForCondition(() => harness.completes.length === 3, 2_000, 'fallback translation');
    assert.equal(harness.outputs.at(-1)?.text, 'ข้อความสำรอง');
    assert.equal(harness.completes[2]?.empty, false);
    assert.equal(harness.providerErrors.length, 1);
    assert.equal(harness.providerErrors[0]?.provider, 'gemini');
  } finally {
    translator.dispose();
  }
});

test('geminiLiveSlotTranslator streaming text fallback runs on Gemini failure and rejects invalid deltas', async () => {
  const params = makeParams({ devConfig: { allowModelFallback: true } });
  const harness = createHostHarness(params);
  let openCalls = 0;
  const textCalls: Array<{
    turnId?: number;
    sourceText?: string;
    targetLang?: string;
    systemInstruction?: string;
    turnPrompt?: string;
  }> = [];
  const translator = createGeminiLiveSlotTranslator(
    harness.host,
    makeOptions(harness, {
      openGeminiSession: async () => {
        openCalls += 1;
        throw new Error('gemini live down');
      },
      streamTextTranslation: async (p) => {
        textCalls.push({
          turnId: p.turnId,
          sourceText: p.sourceText,
          targetLang: p.targetLang,
          systemInstruction: p.systemInstruction,
          turnPrompt: p.turnPrompt,
        });
        if (textCalls.length === 1) {
          p.onTextDelta('สวัสดีครับ');
          return {
            producedOutput: true,
            fullText: 'สวัสดีครับ',
            model: 'gemini-4-helium',
            ttftMs: 12,
            durationMs: 34,
          };
        }
        p.onTextDelta(
          'Sure, I can help you translate that! This phrase carries a warm Thai nuance.'
        );
        return { producedOutput: false, fullText: '' };
      },
    })
  );
  try {
    translator.onTurnDispatched(makeTask(1, 'Hello'));
    await waitForCondition(() => harness.completes.length === 1, 2_000, 'streaming fallback');
    assert.equal(openCalls, 2, 'two Gemini live attempts before fallback');
    assert.equal(textCalls.length, 1);
    assert.equal(textCalls[0]?.sourceText, 'Hello');
    assert.equal(textCalls[0]?.targetLang, 'th');
    assert.match(textCalls[0]?.systemInstruction ?? '', /ONLY TWO LANGUAGES/i);
    assert.match(textCalls[0]?.turnPrompt ?? '', /Hello/);
    assert.deepEqual(harness.outputs, [{ turnId: 1, text: 'สวัสดีครับ' }]);
    assert.equal(harness.completes[0]?.empty, false);
    const patch = harness.telemetry[0]?.patch;
    assert.equal(patch?.mtModel, 'gemini-4-helium');
    assert.equal(patch?.mtUsedFallback, true);
    assert.equal(patch?.mtTtftMs, 12);
    assert.equal(patch?.mtDurationMs, 34);

    // Invalid streaming delta rejects early, emits guardrail event, and completes empty.
    translator.onTurnDispatched(makeTask(2, 'Reject fallback'));
    await waitForCondition(() => harness.completes.length === 2, 2_000, 'stream reject');
    assert.equal(harness.guardrail.length, 1);
    assert.equal(harness.guardrail[0]?.reason, 'length_ratio');
    assert.equal(harness.guardrail[0]?.action, 'rejected');
    assert.equal(harness.completes[1]?.empty, true);
    assert.equal(harness.outputs.length, 1);
  } finally {
    translator.dispose();
  }
});

test('geminiLiveSlotTranslator custom synthesize fallback emits WAV audio and reports audible audio', async () => {
  const params = makeParams({
    devConfig: { allowModelFallback: false, geminiTtsSlow: true },
  });
  const harness = createHostHarness(params);
  const fake = createFakeGeminiOpener();
  const synthCalls: Array<{
    text: string;
    targetLang: string;
    tone: string;
    voiceGender?: string;
    maxTimeoutMs?: number;
    skipRetry?: boolean;
  }> = [];
  const pcm = makeAudiblePcmBase64(480);
  const wav = pcmChunksToWavBase64([pcm], 24000)!;
  const translator = createGeminiLiveSlotTranslator(
    harness.host,
    makeOptions(harness, {
      openGeminiSession: fake.openGeminiSession,
      streamNativeSpeech: undefined,
      synthesizeFallbackSpeech: async (synthParams) => {
        synthCalls.push({
          text: synthParams.text,
          targetLang: synthParams.targetLang,
          tone: synthParams.tone,
          voiceGender: synthParams.voiceGender,
          maxTimeoutMs: synthParams.maxTimeoutMs,
          skipRetry: synthParams.skipRetry,
        });
        assert.equal(synthParams.slow, true);
        assert.ok(synthParams.signal);
        return wav;
      },
    })
  );
  try {
    translator.onTurnDispatched(makeTask(1, 'Hello'));
    await waitForCondition(
      () => fake.opens[0]?.sendClientContentCalls.length === 1,
      2_000,
      'attempt start'
    );
    emitContent(fake.opens[0]!, {
      outputTranscription: { text: 'สวัสดีครับ' },
      turnComplete: true,
    });
    await waitForCondition(() => harness.completes.length === 1, 2_000, 'custom synth turn');
    assert.equal(synthCalls.length, 1);
    assert.deepEqual(synthCalls[0], {
      text: 'สวัสดีครับ',
      targetLang: 'th',
      tone: 'couple',
      voiceGender: 'male',
      maxTimeoutMs: 10_500,
      skipRetry: false,
    });
    assert.equal(harness.emittedAudio.length, 1);
    assert.equal(harness.emittedAudio[0]?.chunk, pcm);
    assert.equal(harness.finals[0]?.hadAudibleAudio, true);
    assert.equal(harness.completes[0]?.empty, false);
    assert.equal(typeof harness.telemetry[0]?.patch.ttsFirstAudioMs, 'number');
  } finally {
    translator.dispose();
  }
});

test('geminiLiveSlotTranslator streaming fallback TTS receives tuning/voice overrides and suppresses audio after cancel', async () => {
  const params = makeParams({ devConfig: { allowModelFallback: false } });
  const harness = createHostHarness(params);
  harness.setGeminiVoiceOverride('th', 'Charon');
  harness.setDevConfig({ geminiTtsSlow: true, ttsPcmCoalesceMaxWaitMs: 77 });
  harness.setDevOverrides({ ttsPcmCoalesceMaxWaitMs: 77 });
  const fake = createFakeGeminiOpener();
  const ttsCalls: StreamNativeSpeechParams[] = [];
  const ttsResolvers: Array<() => void> = [];
  let capturedParams: StreamNativeSpeechParams | null = null;
  const translator = createGeminiLiveSlotTranslator(
    harness.host,
    makeOptions(harness, {
      openGeminiSession: fake.openGeminiSession,
      streamNativeSpeech: (p) => {
        ttsCalls.push(p);
        capturedParams = p;
        return new Promise<StreamNativeSpeechResult>((resolve) => {
          ttsResolvers.push(() =>
            resolve({
              emittedAudio: false,
              totalBytes: 0,
              chunkCount: 0,
              model: 'gemini-3.8-flash-tts',
            })
          );
        });
      },
    })
  );
  try {
    translator.onTurnDispatched(makeTask(1, 'Hello'));
    await waitForCondition(
      () => fake.opens[0]?.sendClientContentCalls.length === 1,
      2_000,
      'attempt start'
    );
    emitContent(fake.opens[0]!, {
      outputTranscription: { text: 'สวัสดีครับ' },
      turnComplete: true,
    });
    await waitForCondition(() => ttsCalls.length === 1, 2_000, 'streaming tts start');
    const ttsParams = capturedParams!;
    assert.equal(ttsParams.text, 'สวัสดีครับ');
    assert.equal(ttsParams.targetLang, 'th');
    assert.equal(ttsParams.voiceNameOverride, 'Charon');
    assert.equal(ttsParams.slow, true);
    assert.equal(ttsParams.pcmCoalesceMaxWaitMs, 77);
    assert.ok(ttsParams.signal);
    assert.equal(ttsParams.isAborted?.(), false);

    translator.onCancelPlayback?.(1);
    assert.equal(ttsParams.signal?.aborted, true);
    assert.equal(ttsParams.isAborted?.(), true);
    ttsParams.onAudioChunk(makeAudiblePcmBase64());
    assert.equal(harness.emittedAudio.length, 0, 'cancel aborts fallback TTS chunks');
    ttsResolvers[0]?.();
    await waitForCondition(() => harness.completes.length === 1, 2_000, 'cancelled tts settle');
    assert.equal(harness.finals[0]?.hadAudibleAudio, false);
    assert.equal(harness.telemetry.length, 1);
    assert.equal(
      'ttsFirstAudioMs' in (harness.telemetry[0]?.patch ?? {}),
      false
    );
  } finally {
    ttsResolvers[0]?.();
    translator.dispose();
  }
});

test('geminiLiveSlotTranslator reconciles gender and voice plans for idle and busy slots', async () => {
  const params = makeParams({
    direction: 'auto',
    partnerLang: 'en',
    devConfig: { allowModelFallback: false },
  });
  const harness = createHostHarness(params);
  const fake = createFakeGeminiOpener();
  const translator = createGeminiLiveSlotTranslator(
    harness.host,
    makeOptions(harness, { openGeminiSession: fake.openGeminiSession })
  );
  try {
    translator.startPrewarm?.();
    await waitForCondition(() => fake.opens.length === 2, 2_000, 'initial slot plan');
    const initialBySlot = new Map(
      fake.opens.map((open) => [open.params.slotConfig.id, open])
    );
    assert.equal(
      initialBySlot.get('to-th')?.params.slotConfig.voiceName,
      'Puck'
    );
    assert.equal(
      initialBySlot.get('to-partner')?.params.slotConfig.voiceName,
      'Kore'
    );

    // Idle gender change swaps both slot voices and invalidates old sessions.
    harness.setGenders('female', 'male');
    translator.onGenderUpdate?.('female', 'male');
    await waitForCondition(
      () => fake.opens.length >= 4,
      2_000,
      'gender plan reconcile'
    );
    assert.equal(initialBySlot.get('to-th')?.closed, true);
    assert.equal(initialBySlot.get('to-partner')?.closed, true);
    const latestBySlot = new Map<string, FakeGeminiOpen>();
    for (const open of fake.opens) {
      latestBySlot.set(open.params.slotConfig.id, open);
    }
    assert.equal(
      latestBySlot.get('to-th')?.params.slotConfig.voiceName,
      'Kore'
    );
    assert.equal(
      latestBySlot.get('to-partner')?.params.slotConfig.voiceName,
      'Puck'
    );

    // Developer voice override update reconciles only the changed voice slot.
    const toPartnerBefore = latestBySlot.get('to-partner');
    const toThBefore = latestBySlot.get('to-th');
    harness.setGeminiVoiceOverride('th', 'Charon');
    const currentConfig = harness.host.getDevConfig();
    translator.onDevConfigUpdate?.(
      { ...currentConfig, ttsVoiceEnToTh: 'auto' },
      { ...currentConfig, ttsVoiceEnToTh: 'Charon' }
    );
    await waitForCondition(
      () =>
        fake.opens.some(
          (open) =>
            open.params.slotConfig.id === 'to-th' &&
            open.params.slotConfig.voiceName === 'Charon' &&
            !open.closed
        ),
      2_000,
      'voice override reconcile'
    );
    assert.equal(toThBefore?.closed, true);
    assert.equal(toPartnerBefore?.closed, false, 'unchanged slot session is preserved');

    // Busy slot defers gender-driven plan reconciliation until turnComplete.
    const currentToTh = fake.opens.find(
      (open) =>
        open.params.slotConfig.id === 'to-th' &&
        open.params.slotConfig.voiceName === 'Charon' &&
        !open.closed
    )!;
    translator.onTurnDispatched(makeTask(11, 'Hello', { sourceLang: 'en', targetLang: 'th' }));
    await waitForCondition(
      () => currentToTh.sendClientContentCalls.length === 1,
      2_000,
      'busy to-th turn'
    );
    const openCountBeforeGender = fake.opens.length;
    harness.setGeminiVoiceOverride('th', undefined);
    harness.setGenders('male', 'female');
    translator.onGenderUpdate?.('male', 'female');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(
      fake.opens.length,
      openCountBeforeGender + 1,
      'idle to-partner slot rotates with new plan while busy to-th stays open'
    );
    assert.equal(currentToTh.closed, false, 'busy slot must not be invalidated mid-turn');

    emitContent(currentToTh, {
      outputTranscription: { text: 'สวัสดีครับ' },
      turnComplete: true,
    });
    await waitForCondition(
      () =>
        harness.completes.length === 1 &&
        fake.opens.some(
          (open) =>
            open.params.slotConfig.id === 'to-th' &&
            open.params.slotConfig.voiceName === 'Puck' &&
            !open.closed
        ),
      2_000,
      'busy slot post-turn rotation'
    );
    assert.equal(currentToTh.closed, true);
    assert.equal(harness.completes[0]?.empty, false);
  } finally {
    translator.dispose();
  }
});

test('geminiLiveSlotTranslator progress tick refreshes active and queued turn ids and clears after settle', async () => {
  const params = makeParams({ devConfig: { allowModelFallback: false } });
  const harness = createHostHarness(params);
  const fake = createFakeGeminiOpener();
  const translator = createGeminiLiveSlotTranslator(
    harness.host,
    makeOptions(harness, { openGeminiSession: fake.openGeminiSession })
  );
  try {
    translator.onTurnDispatched(makeTask(1, 'First input'));
    await waitForCondition(
      () => fake.opens[0]?.sendClientContentCalls.length === 1,
      2_000,
      'turn1 active'
    );
    translator.onTurnDispatched(makeTask(2, 'Second input'));
    harness.progress.length = 0;
    translator.emitTurnProgressTick();
    assert.deepEqual(harness.progress, [1, 2]);

    emitContent(fake.opens[0]!, {
      outputTranscription: { text: 'สวัสดีครับ' },
      turnComplete: true,
    });
    await waitForCondition(
      () =>
        harness.completes.some((c) => c.turnId === 1) &&
        fake.opens[0]!.sendClientContentCalls.length === 2,
      2_000,
      'turn2 active'
    );
    harness.progress.length = 0;
    translator.emitTurnProgressTick();
    assert.deepEqual(harness.progress, [2], 'completed turn1 no longer receives tick progress');

    emitContent(fake.opens[0]!, {
      outputTranscription: { text: 'ขอบคุณครับ' },
      turnComplete: true,
    });
    await waitForCondition(
      () => harness.completes.some((c) => c.turnId === 2),
      2_000,
      'turn2 complete'
    );
    harness.progress.length = 0;
    translator.emitTurnProgressTick();
    assert.deepEqual(harness.progress, []);
  } finally {
    translator.dispose();
  }
});

test('geminiLiveSlotTranslator global cancel preserves opening-buffer concurrent turn while canceling emitted output', async () => {
  const params = makeParams({
    direction: 'auto',
    partnerLang: 'en',
    devConfig: { allowModelFallback: false },
  });
  const harness = createHostHarness(params);
  const fake = createFakeGeminiOpener();
  const translator = createGeminiLiveSlotTranslator(
    harness.host,
    makeOptions(harness, { openGeminiSession: fake.openGeminiSession })
  );
  try {
    translator.startPrewarm?.();
    await waitForCondition(() => fake.opens.length === 2, 2_000, 'prewarm slots');
    const bySlot = (id: 'to-th' | 'to-partner') =>
      fake.opens.find(
        (open) => open.params.slotConfig.id === id && !open.closed
      )!;
    translator.onTurnDispatched(
      makeTask(1, 'Hello', { sourceLang: 'en', targetLang: 'th' })
    );
    await waitForCondition(
      () => bySlot('to-th').sendClientContentCalls.length === 1,
      2_000,
      'to-th active'
    );
    translator.onTurnDispatched(
      makeTask(2, 'สวัสดี', { sourceLang: 'th', targetLang: 'en' })
    );
    await waitForCondition(
      () => bySlot('to-partner').sendClientContentCalls.length === 1,
      2_000,
      'to-partner active'
    );

    // Turn 1 has emitted output; turn 2 is still inside its opening buffer.
    emitContent(bySlot('to-th'), {
      outputTranscription: { text: 'สวัสดีครับ' },
    });
    emitContent(bySlot('to-partner'), {
      outputTranscription: { text: 'Hi' },
    });
    assert.equal(harness.cancelledTurnIds.size, 0);

    translator.onCancelPlayback?.();
    assert.equal(harness.cancelledTurnIds.has(1), true);
    assert.equal(harness.cancelledTurnIds.has(2), false);
    assert.equal(harness.clearDeadlineCalls, 1);
    assert.equal(harness.echoCancelCalls, 1);
    assert.ok(harness.pruneCalls >= 1);

    // Canceled turn 1 still settles on upstream turnComplete; opening-buffer
    // turn 2 completes and emits output normally.
    emitContent(bySlot('to-th'), { turnComplete: true });
    emitContent(bySlot('to-partner'), {
      outputTranscription: { text: ' there' },
      turnComplete: true,
    });
    await waitForCondition(
      () => harness.completes.some((c) => c.turnId === 1) && harness.completes.some((c) => c.turnId === 2),
      2_000,
      'both turns settle'
    );
    assert.equal(
      harness.outputs
        .filter((entry) => entry.turnId === 2)
        .map((entry) => entry.text)
        .join(''),
      'Hi there'
    );
    assert.equal(
      harness.completes.find((c) => c.turnId === 2)?.empty,
      false
    );
  } finally {
    translator.dispose();
  }
});

test('geminiLiveSlotTranslator dispose aborts fallback TTS, closes sessions, settles active turns, and clears queues', async () => {
  const params = makeParams({
    direction: 'auto',
    partnerLang: 'en',
    devConfig: { allowModelFallback: false },
  });
  const harness = createHostHarness(params);
  const fake = createFakeGeminiOpener();
  const ttsSignals: AbortSignal[] = [];
  const ttsResolvers: Array<() => void> = [];
  const translator = createGeminiLiveSlotTranslator(
    harness.host,
    makeOptions(harness, {
      openGeminiSession: fake.openGeminiSession,
      streamNativeSpeech: (p) => {
        if (p.signal) ttsSignals.push(p.signal);
        return new Promise<StreamNativeSpeechResult>((resolve) => {
          ttsResolvers.push(() =>
            resolve({
              emittedAudio: false,
              totalBytes: 0,
              chunkCount: 0,
              model: 'gemini-3.8-flash-tts',
            })
          );
        });
      },
    })
  );
  try {
    translator.startPrewarm?.();
    await waitForCondition(() => fake.opens.length === 2, 2_000, 'prewarm slots');
    const bySlot = (id: 'to-th' | 'to-partner') =>
      fake.opens.find(
        (open) => open.params.slotConfig.id === id && !open.closed
      )!;
    // Turn 1 reaches fallback TTS and stays pending.
    translator.onTurnDispatched(
      makeTask(1, 'Hello', { sourceLang: 'en', targetLang: 'th' })
    );
    await waitForCondition(
      () => bySlot('to-th').sendClientContentCalls.length === 1,
      2_000,
      'to-th active'
    );
    emitContent(bySlot('to-th'), {
      outputTranscription: { text: 'สวัสดีครับ' },
      turnComplete: true,
    });
    await waitForCondition(() => ttsSignals.length === 1, 2_000, 'fallback tts pending');
    // Turn 2 is still an active Gemini slot turn on the other lane.
    translator.onTurnDispatched(
      makeTask(2, 'สวัสดี', { sourceLang: 'th', targetLang: 'en' })
    );
    await waitForCondition(
      () => bySlot('to-partner').sendClientContentCalls.length === 1,
      2_000,
      'to-partner active'
    );
    const openSessions = fake.opens.slice();
    harness.setClosed(true);
    translator.dispose();
    assert.equal(ttsSignals[0]?.aborted, true);
    assert.equal(openSessions.every((open) => open.closed), true);
    harness.progress.length = 0;
    translator.emitTurnProgressTick();
    assert.deepEqual(harness.progress, []);
    ttsResolvers[0]?.();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(
      fake.opens.length,
      openSessions.length,
      'disposed translator must not open new sessions'
    );
  } finally {
    ttsResolvers[0]?.();
    translator.dispose();
  }
});

test('geminiLiveSlotTranslator ignores stream fallback when allowModelFallback is disabled and text stream has no output', async () => {
  const params = makeParams({ devConfig: { allowModelFallback: false } });
  const harness = createHostHarness(params);
  let openCalls = 0;
  const streamCalls: number[] = [];
  const translator = createGeminiLiveSlotTranslator(
    harness.host,
    makeOptions(harness, {
      openGeminiSession: async () => {
        openCalls += 1;
        throw new Error('unavailable');
      },
      streamTextTranslation: async () => {
        streamCalls.push(1);
        return { producedOutput: false, fullText: '' };
      },
    })
  );
  try {
    translator.onTurnDispatched(makeTask(1, 'No providers'));
    await waitForCondition(() => harness.completes.length === 1, 2_000, 'empty completion');
    assert.equal(openCalls, 2);
    assert.equal(streamCalls.length, 0);
    assert.equal(harness.completes[0]?.empty, true);
    assert.equal(harness.outputs.length, 0);
  } finally {
    translator.dispose();
  }
});
