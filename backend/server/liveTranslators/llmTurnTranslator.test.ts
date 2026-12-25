import assert from 'node:assert/strict';
import test from 'node:test';
import type { GeminiTtsVoice } from '../shared/utils/devSettings.ts';
import { resolveServerDevConfig } from '../shared/utils/devSettings.ts';
import type { ServerDevConfig } from '../shared/utils/devSettings.ts';
import {
  SpokenAudioTurnSequencer,
  SpokenOutputEchoTracker,
} from '../shared/utils/sonioxDuplexLogic.ts';
import { SonioxSessionContextTracker } from '../shared/utils/sonioxLiveLogic.ts';
import type {
  ConnectUnifiedLiveBridgeOptions,
  DispatchedLiveTurnTask,
  LiveTranslatorHost,
  LiveTurnLanguagePair,
  SonioxLiveSessionParams,
} from '../liveBridgeTypes.ts';
import type { SonioxTtsWebSocketClient } from '../sonioxTtsClient.ts';
import type {
  StreamLiveTextTranslationResult,
  StreamNativeSpeechParams,
  StreamNativeSpeechResult,
} from '../translationService.ts';
import { createLlmTurnTranslator } from './llmTurnTranslator.ts';

interface CapturedTtsStart {
  turnId: number;
  targetLang: string;
  voice: string;
  initialText: string;
  textEnd?: boolean;
  onAudio: (audioBase64: string) => void;
  onDone: (result: { hadError: boolean; receivedAudio: boolean }) => void;
}

interface TtsRecorder {
  client: SonioxTtsWebSocketClient;
  starts: CapturedTtsStart[];
  appends: Array<{ turnId: number; delta: string }>;
  finishes: number[];
  cancelTurns: number[];
  cancelAllCalls: number;
  prewarmCalls: number;
}

function createTtsRecorder(): TtsRecorder {
  const starts: CapturedTtsStart[] = [];
  const appends: Array<{ turnId: number; delta: string }> = [];
  const finishes: number[] = [];
  const cancelTurns: number[] = [];
  const recorder: TtsRecorder = {
    client: null as unknown as SonioxTtsWebSocketClient,
    starts,
    appends,
    finishes,
    cancelTurns,
    cancelAllCalls: 0,
    prewarmCalls: 0,
  };
  recorder.client = {
    prewarm: () => {
      recorder.prewarmCalls += 1;
    },
    startStream: (params: CapturedTtsStart) => {
      starts.push({
        turnId: params.turnId,
        targetLang: params.targetLang,
        voice: params.voice,
        initialText: params.initialText,
        ...(params.textEnd !== undefined ? { textEnd: params.textEnd } : {}),
        onAudio: params.onAudio,
        onDone: params.onDone,
      });
    },
    appendText: (turnId: number, delta: string) => {
      appends.push({ turnId, delta });
    },
    finishText: (turnId: number) => {
      finishes.push(turnId);
    },
    cancelTurn: (turnId: number) => {
      cancelTurns.push(turnId);
    },
    cancelAll: () => {
      recorder.cancelAllCalls += 1;
    },
    close: () => {},
  } as unknown as SonioxTtsWebSocketClient;
  return recorder;
}

interface HostHarness {
  host: LiveTranslatorHost;
  params: SonioxLiveSessionParams;
  outputs: Array<{ text: string; turnId: number }>;
  replaces: Array<{ text: string; turnId: number }>;
  finals: Array<{ turnId: number; text: string; hadAudibleAudio: boolean }>;
  completes: Array<{ turnId: number; empty: boolean | undefined }>;
  telemetry: Array<{ turnId: number; patch: Record<string, unknown> }>;
  droppedTelemetry: unknown[];
  progress: number[];
  health: Array<{
    code: string;
    severity?: string;
    message?: string;
    detail?: string;
  }>;
  guardrail: Array<{
    turnId?: number;
    targetLang?: string;
    reason: string;
    detail?: string;
    action: string;
  }>;
  emittedAudio: Array<{ turnId: number; chunk: string }>;
  cancelledTurnIds: Set<number>;
  markCancelledCalls: number[];
  clearDeadlineCalls: number;
  echoCancelCalls: number;
  pruneCalls: number;
  providerErrors: Array<{ provider: string; error: unknown }>;
  tts: TtsRecorder;
  contextTracker: SonioxSessionContextTracker;
  setClosed: (closed: boolean) => void;
  setDevConfig: (patch: Partial<ServerDevConfig>) => void;
  setDevOverrides: (patch: Partial<ServerDevConfig>) => void;
  setGeminiVoiceOverride: (
    targetLang: 'th' | 'en' | 'et',
    voice: GeminiTtsVoice | undefined
  ) => void;
  setFaceToFaceClonedVoices: (
    resolver: ((sourceLang: string) => string | undefined) | undefined
  ) => void;
  setHasClonedVoices: (value: boolean) => void;
}

function createHostHarness(params: SonioxLiveSessionParams): HostHarness {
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
  const cancelledTurnIds = new Set<number>();
  const markCancelledCalls: number[] = [];
  let clearDeadlineCalls = 0;
  let echoCancelCalls = 0;
  let pruneCalls = 0;
  const providerErrors: HostHarness['providerErrors'] = [];
  const tts = createTtsRecorder();
  let closed = false;
  let hasClonedVoices = false;
  let faceToFaceClonedVoiceResolver:
    | ((sourceLang: string) => string | undefined)
    | undefined;
  const devConfig = resolveServerDevConfig(params.devConfig);
  const devOverrides: Partial<ServerDevConfig> = {};
  const geminiVoiceOverrides = new Map<string, GeminiTtsVoice>();
  const turnLanguages = new Map<number, LiveTurnLanguagePair>();
  const contextTracker = new SonioxSessionContextTracker(
    params.recentContext,
    8
  );
  const audioSequencer = new SpokenAudioTurnSequencer({
    emitAudio: (turnId, chunk) => emittedAudio.push({ turnId, chunk }),
    emitComplete: () => {},
  });
  const echoTracker = new SpokenOutputEchoTracker({
    partnerLang: params.partnerLang,
  });
  const originalNoteCancelled =
    echoTracker.notePlaybackCancelled.bind(echoTracker);
  echoTracker.notePlaybackCancelled = () => {
    echoCancelCalls += 1;
    return originalNoteCancelled();
  };

  const host: LiveTranslatorHost = {
    params,
    gatheringMode: false,
    isClosedOrAborted: () => closed,
    getIsTextOnly: () => Boolean(params.textOnly),
    getTone: () => params.tone,
    getEnSpeakerGender: () => params.enSpeakerGender,
    getThSpeakerGender: () => params.thSpeakerGender,
    getSpeakerMemory: () => params.speakerMemory,
    getSessionGlossary: () => params.sessionGlossary ?? '',
    getScenePreset: () => params.scenePreset ?? 'everyday',
    getDevConfig: () => devConfig,
    getDevOverrides: () => devOverrides,
    getSttRegion: () => 'eu',
    resolveGeminiVoiceOverride: (targetLang) =>
      geminiVoiceOverrides.get(targetLang),
    resolveSonioxVoiceOverride: () => undefined,
    resolveFaceToFaceClonedVoice: (sourceLang) =>
      faceToFaceClonedVoiceResolver?.(sourceLang),
    getEffectiveSpeakerMemory: () => params.speakerMemory,
    getKnownCopyThroughTerms: () => [],
    isSimultaneousSpeechActive: () => false,
    getGatheringSpeakerProfile: () => undefined,
    hasActiveOrPendingClonedVoices: () => hasClonedVoices,
    contextTracker,
    audioSequencer,
    echoTracker,
    getOrCreateSonioxTtsClient: () => tts.client,
    getExistingSonioxTtsClient: () => tts.client,
    setTurnLanguages: (turnId, langs) => turnLanguages.set(turnId, langs),
    getTurnLanguages: (turnId) => turnLanguages.get(turnId),
    mergeTurnMeta: () => {},
    emitOutputTranscript: (text, turnId) => outputs.push({ text, turnId }),
    replaceOutputTranscript: (text, turnId) =>
      replaces.push({ text, turnId }),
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
    attachTurnTelemetry: (turnId, patch) => telemetry.push({ turnId, patch }),
    emitTurnTelemetry: (value) => droppedTelemetry.push(value),
    emitRuntimeError: () => {},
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
    tts,
    contextTracker,
    setClosed: (value) => {
      closed = value;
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
    setFaceToFaceClonedVoices: (resolver) => {
      faceToFaceClonedVoiceResolver = resolver;
    },
    setHasClonedVoices: (value) => {
      hasClonedVoices = value;
    },
  };
}

function makeParams(
  overrides: Partial<SonioxLiveSessionParams> = {}
): SonioxLiveSessionParams {
  return {
    direction: 'en-to-th',
    partnerLang: 'en',
    turnMode: 'auto',
    tone: 'couple',
    textOnly: false,
    liveModel: 'gemini-4-helium',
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
    apiKey: 'sk_test_llm_translator',
    params: harness.params,
    isAborted: () => harness.host.isClosedOrAborted(),
    onInputTranscript: () => {},
    onOutputTranscript: () => {},
    onAudioChunk: () => true,
    onTurnComplete: () => {},
    onRuntimeError: () => {},
    onRuntimeClose: () => {},
    ...overrides,
  };
}

function makeTask(
  turnId: number,
  sourceText: string,
  turnExtra: Record<string, unknown> = {}
): DispatchedLiveTurnTask {
  return {
    turn: { text: sourceText, reason: 'endpoint', ...turnExtra },
    turnId,
    langs: { sourceLang: 'en', targetLang: 'th' },
    cleanedOriginal: sourceText,
    mtInputText: sourceText,
    enqueuedAt: Date.now(),
    sttLagMs: 0,
  };
}

function makeTextResult(
  fullText: string,
  overrides: Partial<StreamLiveTextTranslationResult> = {}
): StreamLiveTextTranslationResult {
  return {
    producedOutput: true,
    fullText,
    model: 'gemini-4-helium',
    usedFallback: false,
    ttftMs: 4,
    durationMs: 8,
    ...overrides,
  };
}

function makeSpeechResult(
  overrides: Partial<StreamNativeSpeechResult> = {}
): StreamNativeSpeechResult {
  return {
    emittedAudio: false,
    totalBytes: 0,
    chunkCount: 0,
    model: 'gemini-3.8-flash-tts',
    ...overrides,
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
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  if (predicate()) return;
  throw new Error(`Timed out waiting for ${label}`);
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

test('llmTurnTranslator mid-output guardrail rejection aborts stream, cancels TTS, emits telemetry and empty completion', async () => {
  const params = makeParams({ liveTts: 'soniox-tts-rt-v2' });
  const harness = createHostHarness(params);
  let streamSignal: AbortSignal | undefined;
  let streamIsAborted: (() => boolean) | undefined;
  const translator = createLlmTurnTranslator(
    harness.host,
    makeOptions(harness, {
      streamTextTranslation: async (streamParams) => {
        streamSignal = streamParams.signal;
        streamIsAborted = streamParams.isAborted;
        streamParams.onTextDelta('ขอบคุณมากครับ');
        streamParams.onTextDelta(
          ' (Note: ครับ is a polite particle used by male speakers in Thai.)'
        );
        return makeTextResult('ขอบคุณมากครับ');
      },
    })
  );
  try {
    translator.onTurnDispatched(makeTask(1, 'Thank you so much'));
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'mid-stream rejection completion'
    );
    assert.equal(streamSignal?.aborted, true);
    assert.equal(streamIsAborted?.(), true);
    assert.deepEqual(harness.outputs, [
      { text: 'ขอบคุณมากครับ', turnId: 1 },
    ]);
    assert.equal(harness.tts.starts.length, 1);
    assert.deepEqual(harness.tts.cancelTurns, [1, 1]);
    assert.equal(harness.cancelledTurnIds.has(1), true);
    assert.equal(harness.guardrail.length, 1);
    assert.equal(harness.guardrail[0]?.turnId, 1);
    assert.equal(harness.guardrail[0]?.action, 'rejected');
    assert.equal(harness.guardrail[0]?.targetLang, 'th');
    assert.equal(harness.droppedTelemetry.length, 1);
    assert.equal(
      (harness.droppedTelemetry[0] as Record<string, unknown>).dropReason,
      'invalid-output'
    );
    assert.equal(
      (harness.droppedTelemetry[0] as Record<string, unknown>).turnId,
      1
    );
    assert.deepEqual(harness.completes, [{ turnId: 1, empty: true }]);
    assert.equal(harness.emittedAudio.length, 0);
  } finally {
    translator.dispose();
  }
});

test('llmTurnTranslator invalid final output emits telemetry, guardrail rejection, and empty completion without leaking text', async () => {
  const params = makeParams();
  const harness = createHostHarness(params);
  const translator = createLlmTurnTranslator(
    harness.host,
    makeOptions(harness, {
      streamTextTranslation: async () =>
        makeTextResult(
          'As an AI, I would be happy to translate this for you: สวัสดีครับ'
        ),
    })
  );
  try {
    translator.onTurnDispatched(makeTask(1, 'Hello'));
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'invalid final completion'
    );
    assert.equal(harness.outputs.length, 0);
    assert.equal(harness.guardrail.length, 1);
    assert.equal(harness.guardrail[0]?.action, 'rejected');
    assert.equal(harness.droppedTelemetry.length, 1);
    assert.equal(
      (harness.droppedTelemetry[0] as Record<string, unknown>).dropReason,
      'invalid-output'
    );
    assert.deepEqual(harness.completes, [{ turnId: 1, empty: true }]);
    assert.equal(harness.tts.starts.length, 0);
  } finally {
    translator.dispose();
  }
});

test('llmTurnTranslator emits entity_mismatch health event when source digits and names disappear', async () => {
  const params = makeParams({ textOnly: true });
  const harness = createHostHarness(params);
  const translator = createLlmTurnTranslator(
    harness.host,
    makeOptions(harness, {
      streamTextTranslation: async (streamParams) => {
        streamParams.onTextDelta('เขาจะมาถึง');
        return makeTextResult('เขาจะมาถึง');
      },
    })
  );
  try {
    translator.onTurnDispatched(makeTask(1, 'Sten will arrive at 9'));
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'entity mismatch completion'
    );
    assert.equal(harness.outputs.map((entry) => entry.text).join(''), 'เขาจะมาถึง');
    assert.equal(harness.health.length, 1);
    assert.equal(harness.health[0]?.code, 'entity_mismatch');
    assert.equal(harness.health[0]?.severity, 'info');
    assert.equal(
      harness.health[0]?.message,
      'A number or name may have been missed in translation.'
    );
    assert.equal(harness.health[0]?.detail, 'digits=9 names=Sten');
    assert.equal(harness.completes[0]?.empty, false);
    assert.equal(harness.finals[0]?.text, 'เขาจะมาถึง');
    assert.equal(harness.telemetry.length, 1);
    assert.equal(harness.telemetry[0]?.patch.mtModel, 'gemini-4-helium');
  } finally {
    translator.dispose();
  }
});

test('llmTurnTranslator sheds load on queue depth, reports rtf_shedding telemetry, and throttles duplicate health', async () => {
  const params = makeParams({
    textOnly: true,
    devConfig: {
      rtfLoadSheddingEnabled: true,
      rtfShedThreshold: 1,
      rtfShedQueueDepth: 1,
    },
  });
  const harness = createHostHarness(params);
  const shedLoadFlags: boolean[] = [];
  const translator = createLlmTurnTranslator(
    harness.host,
    makeOptions(harness, {
      streamTextTranslation: async (streamParams) => {
        shedLoadFlags.push(streamParams.shedLoad === true);
        streamParams.onTextDelta('สวัสดีครับ');
        return makeTextResult('สวัสดีครับ');
      },
    })
  );
  try {
    translator.onTurnDispatched(makeTask(1, 'Hello'));
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'first shed turn'
    );
    translator.onTurnDispatched(makeTask(2, 'Hello again'));
    await waitForCondition(
      () => harness.completes.length === 2,
      2_000,
      'second shed turn'
    );
    assert.deepEqual(shedLoadFlags, [true, true]);
    assert.equal(harness.health.length, 1, 'rtf_shedding health is throttled');
    assert.equal(harness.health[0]?.code, 'rtf_shedding');
    assert.equal(harness.health[0]?.severity, 'info');
    assert.match(harness.health[0]?.detail ?? '', /^medianRtf=.* queueDepth=1 /);
    assert.equal(harness.telemetry.length, 2);
    for (const entry of harness.telemetry) {
      assert.equal(entry.patch.shedLoad, true);
      assert.equal(entry.patch.queueDepth, 1);
    }
  } finally {
    translator.dispose();
  }
});

test('llmTurnTranslator supersedes oldest queued turn under per-lane saturation and emits queue_busy', async () => {
  const params = makeParams({ textOnly: true });
  const harness = createHostHarness(params);
  const streamedSources: string[] = [];
  const firstResolvers: Array<
    (result: StreamLiveTextTranslationResult) => void
  > = [];
  let firstStarted = false;
  const translator = createLlmTurnTranslator(
    harness.host,
    makeOptions(harness, {
      streamTextTranslation: async (streamParams) => {
        streamedSources.push(streamParams.sourceText ?? '');
        if (!firstStarted) {
          firstStarted = true;
          return new Promise<StreamLiveTextTranslationResult>((resolve) => {
            firstResolvers.push(resolve);
          });
        }
        streamParams.onTextDelta('สวัสดีครับ');
        return makeTextResult('สวัสดีครับ');
      },
    })
  );
  try {
    translator.onTurnDispatched(makeTask(1, 'One'));
    await waitForCondition(() => firstStarted, 2_000, 'first stream start');
    translator.onTurnDispatched(makeTask(2, 'Two'));
    translator.onTurnDispatched(makeTask(3, 'Three'));
    translator.onTurnDispatched(makeTask(4, 'Four'));
    assert.equal(harness.health.length, 1);
    assert.equal(harness.health[0]?.code, 'queue_busy');
    assert.equal(harness.health[0]?.severity, 'warn');
    assert.equal(
      harness.health[0]?.detail,
      'lane=th supersededTurn=2 incomingTurn=4'
    );
    assert.deepEqual(harness.completes, [{ turnId: 2, empty: true }]);
    const resolveFirst = firstResolvers[0];
    assert.ok(resolveFirst);
    resolveFirst(makeTextResult('สวัสดีครับ'));
    await waitForCondition(
      () =>
        harness.completes.some((entry) => entry.turnId === 1) &&
        harness.completes.some((entry) => entry.turnId === 3) &&
        harness.completes.some((entry) => entry.turnId === 4),
      2_000,
      'surviving turns complete'
    );
    assert.deepEqual(streamedSources, ['One', 'Three', 'Four']);
    assert.equal(
      harness.completes.some((entry) => entry.turnId === 2 && entry.empty === false),
      false
    );
  } finally {
    translator.dispose();
  }
});

test('llmTurnTranslator Gemini primary TTS falls back to Soniox post-MT TTS when no audio is emitted', async () => {
  const params = makeParams({ liveTts: 'gemini-3.8-tts' });
  const harness = createHostHarness(params);
  harness.setGeminiVoiceOverride('th', 'Charon');
  harness.setDevConfig({ geminiTtsSlow: true, ttsPcmCoalesceMaxWaitMs: 33 });
  harness.setDevOverrides({ ttsPcmCoalesceMaxWaitMs: 33 });
  const speechCalls: StreamNativeSpeechParams[] = [];
  const speechResult = makeSpeechResult({
    model: 'gemini-3.8-flash-lite-tts',
  });
  const translator = createLlmTurnTranslator(
    harness.host,
    makeOptions(harness, {
      canUseGeminiFallback: () => true,
      streamTextTranslation: async () => makeTextResult('สวัสดีครับ'),
      streamNativeSpeech: async (speechParams) => {
        speechCalls.push(speechParams);
        return speechResult;
      },
    })
  );
  try {
    translator.onTurnDispatched(makeTask(1, 'Hello'));
    await waitForCondition(
      () => harness.tts.starts.length === 1,
      2_000,
      'post-MT Soniox fallback TTS start'
    );
    const speech = speechCalls[0];
    assert.ok(speech);
    assert.equal(speech.text, 'สวัสดีครับ');
    assert.equal(speech.targetLang, 'th');
    assert.equal(speech.tone, 'couple');
    assert.equal(speech.voiceGender, 'male');
    assert.equal(speech.voiceNameOverride, 'Charon');
    assert.equal(speech.slow, true);
    assert.equal(speech.pcmCoalesceMaxWaitMs, 33);
    assert.equal(speech.signal?.aborted, false);

    const ttsStart = harness.tts.starts[0];
    assert.ok(ttsStart);
    assert.equal(ttsStart.turnId, 1);
    assert.equal(ttsStart.targetLang, 'th');
    assert.equal(ttsStart.initialText, 'สวัสดีครับ');
    assert.equal(ttsStart.textEnd, true);
    ttsStart.onAudio(Buffer.alloc(480, 0x22).toString('base64'));
    ttsStart.onDone({ hadError: false, receivedAudio: true });
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'fallback TTS turn complete'
    );

    const fallbackDetails = harness.health
      .filter((event) => event.code === 'tts_fallback')
      .map((event) => event.detail);
    assert.ok(
      fallbackDetails.some(
        (detail) => detail === 'from=gemini-3.8-flash-tts to=gemini-3.8-flash-lite-tts'
      )
    );
    assert.ok(
      fallbackDetails.includes('from=gemini-3.8-tts to=soniox-tts-rt-v2')
    );
    assert.equal(harness.emittedAudio.length, 1);
    assert.equal(harness.finals.at(-1)?.hadAudibleAudio, true);
    assert.equal(harness.completes[0]?.empty, false);
    assert.equal(typeof harness.telemetry[0]?.patch.ttsFirstAudioMs, 'number');
  } finally {
    translator.dispose();
  }
});

test('llmTurnTranslator Soniox primary streaming TTS falls back to Gemini TTS when Soniox emits no audio', async () => {
  const params = makeParams({ liveTts: 'soniox-tts-rt-v2' });
  const harness = createHostHarness(params);
  harness.setGeminiVoiceOverride('th', 'Puck');
  const speechCalls: StreamNativeSpeechParams[] = [];
  const translator = createLlmTurnTranslator(
    harness.host,
    makeOptions(harness, {
      canUseGeminiFallback: () => true,
      streamTextTranslation: async (streamParams) => {
        streamParams.onTextDelta('สวัสดีครับ');
        return makeTextResult('สวัสดีครับ');
      },
      streamNativeSpeech: async (speechParams) => {
        speechCalls.push(speechParams);
        speechParams.onAudioChunk(Buffer.alloc(480, 0x33).toString('base64'));
        return makeSpeechResult({
          emittedAudio: true,
          totalBytes: 480,
          chunkCount: 1,
        });
      },
    })
  );
  try {
    translator.onTurnDispatched(makeTask(1, 'Hello'));
    await waitForCondition(
      () => harness.tts.starts.length === 1,
      2_000,
      'streaming Soniox TTS start'
    );
    const sonioxStart = harness.tts.starts[0];
    assert.ok(sonioxStart);
    assert.equal(sonioxStart.initialText, 'สวัสดีครับ');
    assert.equal(sonioxStart.textEnd, false);
    await waitForCondition(
      () => harness.tts.finishes.length === 1,
      2_000,
      'finishText on turn end'
    );
    sonioxStart.onDone({ hadError: false, receivedAudio: false });
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'Gemini fallback TTS complete'
    );
    assert.equal(speechCalls.length, 1);
    assert.equal(speechCalls[0]?.text, 'สวัสดีครับ');
    assert.equal(speechCalls[0]?.voiceNameOverride, 'Puck');
    assert.equal(speechCalls[0]?.targetLang, 'th');
    assert.ok(
      harness.health.some(
        (event) =>
          event.code === 'tts_fallback' &&
          event.detail === 'from=soniox-tts-rt-v2 to=gemini-3.8-tts'
      )
    );
    assert.equal(harness.emittedAudio.length, 1);
    assert.equal(harness.finals.at(-1)?.hadAudibleAudio, true);
    assert.equal(harness.completes[0]?.empty, false);
  } finally {
    translator.dispose();
  }
});

test('llmTurnTranslator face-to-face cloned voice retries post-MT Soniox preset then Gemini fallback', async () => {
  const params = makeParams({ liveTts: 'soniox-tts-rt-v2' });
  const harness = createHostHarness(params);
  harness.setFaceToFaceClonedVoices((sourceLang) =>
    sourceLang === 'en' ? 'clone-en-voice' : undefined
  );
  const speechCalls: StreamNativeSpeechParams[] = [];
  const translator = createLlmTurnTranslator(
    harness.host,
    makeOptions(harness, {
      canUseGeminiFallback: () => true,
      streamTextTranslation: async (streamParams) => {
        streamParams.onTextDelta('สวัสดีครับ');
        return makeTextResult('สวัสดีครับ');
      },
      streamNativeSpeech: async (speechParams) => {
        speechCalls.push(speechParams);
        speechParams.onAudioChunk(Buffer.alloc(480, 0x44).toString('base64'));
        return makeSpeechResult({
          emittedAudio: true,
          totalBytes: 480,
          chunkCount: 1,
        });
      },
    })
  );
  try {
    translator.onTurnDispatched(makeTask(1, 'Hello'));
    await waitForCondition(
      () => harness.tts.starts.length === 1,
      2_000,
      'cloned streaming Soniox start'
    );
    const clonedStart = harness.tts.starts[0];
    assert.ok(clonedStart);
    assert.equal(clonedStart.voice, 'clone-en-voice');
    clonedStart.onDone({ hadError: false, receivedAudio: false });
    await waitForCondition(
      () => harness.tts.starts.length === 2,
      2_000,
      'post-MT preset Soniox start'
    );
    const presetStart = harness.tts.starts[1];
    assert.ok(presetStart);
    assert.notEqual(presetStart.voice, 'clone-en-voice');
    assert.equal(presetStart.initialText, 'สวัสดีครับ');
    presetStart.onDone({ hadError: false, receivedAudio: false });
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'cloned fallback chain complete'
    );
    assert.equal(speechCalls.length, 1);
    assert.deepEqual(
      harness.health
        .filter((event) => event.code === 'tts_fallback')
        .map((event) => event.detail),
      [
        'from=soniox-cloned-voice to=soniox-tts-rt-v2',
        'from=soniox-tts-rt-v2 to=gemini-3.8-tts',
      ]
    );
    assert.equal(harness.finals.at(-1)?.hadAudibleAudio, true);
  } finally {
    translator.dispose();
  }
});

test('llmTurnTranslator cloned voice with Gemini TTS primary falls back to Gemini then Soniox post-MT TTS', async () => {
  const params = makeParams({ liveTts: 'gemini-3.8-tts' });
  const harness = createHostHarness(params);
  harness.setFaceToFaceClonedVoices((sourceLang) =>
    sourceLang === 'en' ? 'clone-en-gemini-primary' : undefined
  );
  const speechCalls: StreamNativeSpeechParams[] = [];
  const translator = createLlmTurnTranslator(
    harness.host,
    makeOptions(harness, {
      canUseGeminiFallback: () => true,
      streamTextTranslation: async (streamParams) => {
        streamParams.onTextDelta('สวัสดีครับ');
        return makeTextResult('สวัสดีครับ');
      },
      streamNativeSpeech: async (speechParams) => {
        speechCalls.push(speechParams);
        return makeSpeechResult();
      },
    })
  );
  try {
    translator.onTurnDispatched(makeTask(1, 'Hello'));
    await waitForCondition(
      () => harness.tts.starts.length === 1,
      2_000,
      'cloned midstream TTS start'
    );
    const clonedStart = harness.tts.starts[0];
    assert.ok(clonedStart);
    assert.equal(clonedStart.voice, 'clone-en-gemini-primary');
    clonedStart.onDone({ hadError: false, receivedAudio: false });
    await waitForCondition(
      () => harness.tts.starts.length === 2,
      2_000,
      'second Soniox fallback start'
    );
    assert.equal(speechCalls.length, 1);
    assert.equal(speechCalls[0]?.text, 'สวัสดีครับ');
    const fallbackStart = harness.tts.starts[1];
    assert.ok(fallbackStart);
    assert.notEqual(fallbackStart.voice, 'clone-en-gemini-primary');
    assert.equal(fallbackStart.textEnd, true);
    fallbackStart.onAudio(Buffer.alloc(480, 0x55).toString('base64'));
    fallbackStart.onDone({ hadError: false, receivedAudio: true });
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'cloned Gemini primary chain complete'
    );
    assert.deepEqual(
      harness.health
        .filter((event) => event.code === 'tts_fallback')
        .map((event) => event.detail),
      ['from=soniox-cloned-voice to=gemini-3.8-tts']
    );
    assert.equal(harness.emittedAudio.length, 1);
    assert.equal(harness.finals.at(-1)?.hadAudibleAudio, true);
  } finally {
    translator.dispose();
  }
});

test('llmTurnTranslator reports progress for active and queued turns on keepalive ticks', async () => {
  const params = makeParams({ textOnly: true });
  const harness = createHostHarness(params);
  const firstResolvers: Array<
    (result: StreamLiveTextTranslationResult) => void
  > = [];
  let firstStarted = false;
  const translator = createLlmTurnTranslator(
    harness.host,
    makeOptions(harness, {
      streamTextTranslation: async () => {
        if (!firstStarted) {
          firstStarted = true;
          return new Promise<StreamLiveTextTranslationResult>((resolve) => {
            firstResolvers.push(resolve);
          });
        }
        return makeTextResult('สวัสดีครับ');
      },
    })
  );
  try {
    translator.onTurnDispatched(makeTask(1, 'One'));
    await waitForCondition(() => firstStarted, 2_000, 'active turn started');
    translator.onTurnDispatched(makeTask(2, 'Two'));
    harness.progress.length = 0;
    translator.emitTurnProgressTick();
    assert.deepEqual(harness.progress, [1, 2]);
    const resolveFirst = firstResolvers[0];
    assert.ok(resolveFirst);
    resolveFirst(makeTextResult('สวัสดีครับ'));
    await waitForCondition(
      () => harness.completes.length === 2,
      2_000,
      'active and queued turns complete'
    );
  } finally {
    translator.dispose();
  }
});

test('llmTurnTranslator voice mute clears deadline, cancels active TTS controllers, and suppresses audio', async () => {
  const params = makeParams({ liveTts: 'gemini-3.8-tts' });
  const harness = createHostHarness(params);
  const pendingSpeech: Array<{
    signal: AbortSignal | undefined;
    resolve: (result: StreamNativeSpeechResult) => void;
  }> = [];
  const translator = createLlmTurnTranslator(
    harness.host,
    makeOptions(harness, {
      canUseGeminiFallback: () => true,
      streamTextTranslation: async (streamParams) => {
        streamParams.onTextDelta('สวัสดีครับ');
        return makeTextResult('สวัสดีครับ');
      },
      streamNativeSpeech: async (speechParams) =>
        new Promise<StreamNativeSpeechResult>((resolve) => {
          pendingSpeech.push({ signal: speechParams.signal, resolve });
        }),
    })
  );
  try {
    translator.onTurnDispatched(makeTask(1, 'Hello'));
    await waitForCondition(
      () => pendingSpeech.length === 1,
      2_000,
      'Gemini TTS started'
    );
    const speech = pendingSpeech[0];
    assert.ok(speech);
    assert.equal(speech.signal?.aborted, false);
    translator.onVoiceOutputUpdate?.(true);
    assert.equal(speech.signal?.aborted, true);
    assert.equal(harness.clearDeadlineCalls, 1);
    assert.deepEqual(harness.markCancelledCalls, [1]);
    assert.equal(harness.tts.cancelAllCalls, 1);
    assert.ok(harness.pruneCalls >= 1);
    assert.equal(harness.echoCancelCalls, 1);
    speech.resolve(makeSpeechResult());
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'muted turn completes'
    );
    assert.equal(harness.outputs.map((entry) => entry.text).join(''), 'สวัสดีครับ');
    assert.equal(harness.emittedAudio.length, 0);
    assert.equal(harness.finals[0]?.hadAudibleAudio, false);
    assert.equal(harness.completes[0]?.empty, false);
  } finally {
    translator.dispose();
  }
});

test('llmTurnTranslator unmute prewarms Soniox TTS only for Soniox-primary or cloned-voice sessions', () => {
  const sonioxHarness = createHostHarness(
    makeParams({ liveTts: 'soniox-tts-rt-v2' })
  );
  const sonioxTranslator = createLlmTurnTranslator(
    sonioxHarness.host,
    makeOptions(sonioxHarness)
  );
  try {
    sonioxTranslator.onSttConnected?.();
    assert.equal(sonioxHarness.tts.prewarmCalls, 1);
    sonioxTranslator.onVoiceOutputUpdate?.(false);
    assert.equal(sonioxHarness.tts.prewarmCalls, 2);
  } finally {
    sonioxTranslator.dispose();
  }

  const geminiHarness = createHostHarness(
    makeParams({ liveTts: 'gemini-3.8-tts' })
  );
  const geminiTranslator = createLlmTurnTranslator(
    geminiHarness.host,
    makeOptions(geminiHarness, {
      canUseGeminiFallback: () => true,
    })
  );
  try {
    geminiTranslator.onVoiceOutputUpdate?.(false);
    assert.equal(geminiHarness.tts.prewarmCalls, 0);
    geminiHarness.setHasClonedVoices(true);
    geminiTranslator.onVoiceOutputUpdate?.(false);
    assert.equal(geminiHarness.tts.prewarmCalls, 1);
  } finally {
    geminiTranslator.dispose();
  }
});

test('llmTurnTranslator unscoped cancel clears deadline, marks all audio cancelled, and aborts active TTS', async () => {
  const params = makeParams({ liveTts: 'gemini-3.8-tts' });
  const harness = createHostHarness(params);
  const pendingSpeech: Array<{
    signal: AbortSignal | undefined;
    resolve: (result: StreamNativeSpeechResult) => void;
  }> = [];
  const translator = createLlmTurnTranslator(
    harness.host,
    makeOptions(harness, {
      canUseGeminiFallback: () => true,
      streamTextTranslation: async (streamParams) => {
        streamParams.onTextDelta('สวัสดีครับ');
        return makeTextResult('สวัสดีครับ');
      },
      streamNativeSpeech: async (speechParams) =>
        new Promise<StreamNativeSpeechResult>((resolve) => {
          pendingSpeech.push({ signal: speechParams.signal, resolve });
        }),
    })
  );
  try {
    translator.onTurnDispatched(makeTask(1, 'Hello'));
    await waitForCondition(
      () => pendingSpeech.length === 1,
      2_000,
      'active TTS pending'
    );
    const speech = pendingSpeech[0];
    assert.ok(speech);
    translator.onCancelPlayback?.();
    assert.equal(speech.signal?.aborted, true);
    assert.equal(harness.clearDeadlineCalls, 1);
    assert.equal(harness.cancelledTurnIds.has(1), true);
    assert.deepEqual(harness.markCancelledCalls, [1]);
    assert.equal(harness.tts.cancelAllCalls, 1);
    assert.equal(harness.echoCancelCalls, 1);
    assert.ok(harness.pruneCalls >= 1);
    speech.resolve(makeSpeechResult());
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'cancelled active turn completes'
    );
    assert.equal(harness.emittedAudio.length, 0);
    assert.equal(harness.finals[0]?.hadAudibleAudio, false);
  } finally {
    translator.dispose();
  }
});

test('llmTurnTranslator dispose aborts active stream signal, clears progress maps, and is idempotent', async () => {
  const params = makeParams({ textOnly: true });
  const harness = createHostHarness(params);
  let streamSignal: AbortSignal | undefined;
  let streamIsAborted: (() => boolean) | undefined;
  const firstRejecters: Array<(error: Error) => void> = [];
  let streamCalls = 0;
  const translator = createLlmTurnTranslator(
    harness.host,
    makeOptions(harness, {
      streamTextTranslation: async (streamParams) => {
        streamCalls += 1;
        if (streamCalls === 1) {
          streamSignal = streamParams.signal;
          streamIsAborted = streamParams.isAborted;
          return new Promise<StreamLiveTextTranslationResult>((_resolve, reject) => {
            firstRejecters.push(reject);
          });
        }
        return makeTextResult('สวัสดีครับ');
      },
    })
  );
  translator.onTurnDispatched(makeTask(1, 'One'));
  await waitForCondition(() => streamCalls === 1, 2_000, 'first stream pending');
  translator.onTurnDispatched(makeTask(2, 'Two'));
  assert.equal(streamSignal?.aborted, false);
  translator.dispose();
  assert.equal(streamSignal?.aborted, true);
  assert.equal(streamIsAborted?.(), true);
  harness.progress.length = 0;
  translator.emitTurnProgressTick();
  assert.deepEqual(harness.progress, []);
  translator.dispose();
  harness.setClosed(true);
  const rejectFirst = firstRejecters[0];
  assert.ok(rejectFirst);
  rejectFirst(new Error('aborted'));
  await flushMicrotasks();
  assert.equal(streamCalls, 1);
  assert.equal(harness.completes.length, 0);
  assert.equal(harness.providerErrors.length, 0);
});

test('llmTurnTranslator streaming text failure reports provider auth/config error and empty completion', async () => {
  const params = makeParams({ textOnly: true });
  const harness = createHostHarness(params);
  const failure = new Error('gemini 401 unauthorized');
  const translator = createLlmTurnTranslator(
    harness.host,
    makeOptions(harness, {
      streamTextTranslation: async () => {
        throw failure;
      },
    })
  );
  try {
    translator.onTurnDispatched(makeTask(1, 'Hello'));
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'failed stream completion'
    );
    assert.deepEqual(harness.completes, [{ turnId: 1, empty: true }]);
    assert.equal(harness.providerErrors.length, 1);
    assert.equal(harness.providerErrors[0]?.provider, 'gemini');
    assert.equal(harness.providerErrors[0]?.error, failure);
    assert.equal(harness.telemetry.length, 0);
  } finally {
    translator.dispose();
  }
});

test('llmTurnTranslator replaces already-emitted caption when trailing loop is stripped on final', async () => {
  const params = makeParams({ textOnly: true });
  const harness = createHostHarness(params);
  const translator = createLlmTurnTranslator(
    harness.host,
    makeOptions(harness, {
      streamTextTranslation: async (streamParams) => {
        streamParams.onTextDelta('สวัสดีครับ โอเค');
        return makeTextResult('สวัสดีครับ โอเค โอเค โอเค');
      },
    })
  );
  try {
    translator.onTurnDispatched(
      makeTask(1, 'Okay, that sounds good to me.')
    );
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'trailing deloop replacement completion'
    );
    assert.deepEqual(harness.outputs, [
      { text: 'สวัสดีครับ โอเค', turnId: 1 },
    ]);
    assert.deepEqual(harness.replaces, [
      { text: 'สวัสดีครับ', turnId: 1 },
    ]);
    assert.equal(harness.finals.at(-1)?.text, 'สวัสดีครับ');
    assert.deepEqual(harness.completes, [{ turnId: 1, empty: false }]);
    assert.equal(harness.guardrail.length, 0);
  } finally {
    translator.dispose();
  }
});

test('llmTurnTranslator rejects a whole-output repetition loop on final, cancels TTS, and emits a guardrail event', async () => {
  const params = makeParams({ liveTts: 'soniox-tts-rt-v2' });
  const harness = createHostHarness(params);
  const translator = createLlmTurnTranslator(
    harness.host,
    makeOptions(harness, {
      streamTextTranslation: async (streamParams) => {
        streamParams.onTextDelta('โอเค โอเค');
        return makeTextResult('โอเค โอเค โอเค');
      },
    })
  );
  try {
    translator.onTurnDispatched(
      makeTask(1, 'Okay, that sounds good to me.')
    );
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'whole-output loop rejection completion'
    );
    assert.deepEqual(harness.outputs, [{ text: 'โอเค โอเค', turnId: 1 }]);
    assert.equal(harness.replaces.length, 0);
    assert.equal(harness.guardrail.length, 1);
    assert.equal(harness.guardrail[0]?.turnId, 1);
    assert.equal(harness.guardrail[0]?.targetLang, 'th');
    assert.equal(harness.guardrail[0]?.reason, 'repetition_loop');
    assert.equal(harness.guardrail[0]?.action, 'rejected');
    assert.equal(harness.cancelledTurnIds.has(1), true);
    assert.equal(harness.tts.starts.length, 1);
    assert.deepEqual(harness.tts.cancelTurns, [1]);
    assert.deepEqual(harness.completes, [{ turnId: 1, empty: true }]);
    assert.equal(harness.finals.length, 0);
  } finally {
    translator.dispose();
  }
});

test('llmTurnTranslator scoped cancel aborts the active text stream and suppresses late output transcripts', async () => {
  const params = makeParams({ textOnly: true });
  const harness = createHostHarness(params);
  let streamSignal: AbortSignal | undefined;
  let streamIsAborted: (() => boolean) | undefined;
  let emitDelta: ((delta: string) => void) | undefined;
  let resolveStream:
    | ((result: StreamLiveTextTranslationResult) => void)
    | undefined;
  const translator = createLlmTurnTranslator(
    harness.host,
    makeOptions(harness, {
      streamTextTranslation: async (streamParams) => {
        streamSignal = streamParams.signal;
        streamIsAborted = streamParams.isAborted;
        emitDelta = streamParams.onTextDelta;
        return new Promise<StreamLiveTextTranslationResult>((resolve) => {
          resolveStream = resolve;
        });
      },
    })
  );
  try {
    translator.onTurnDispatched(
      makeTask(1, 'Hello there, how are you doing today?')
    );
    await waitForCondition(
      () =>
        streamSignal !== undefined &&
        streamIsAborted !== undefined &&
        emitDelta !== undefined &&
        resolveStream !== undefined,
      2_000,
      'pending text stream'
    );
    assert.equal(streamSignal?.aborted, false);
    translator.onCancelPlayback?.(1);
    assert.equal(streamSignal?.aborted, true);
    assert.equal(streamIsAborted?.(), true);
    emitDelta?.('สวัสดีครับ');
    assert.equal(harness.outputs.length, 0);
    resolveStream?.(makeTextResult('สวัสดีครับ'));
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'cancelled text turn completion'
    );
    assert.equal(harness.outputs.length, 0);
    assert.equal(harness.replaces.length, 0);
    assert.equal(harness.finals.length, 0);
    assert.deepEqual(harness.completes, [{ turnId: 1, empty: true }]);
  } finally {
    translator.dispose();
  }
});

test('llmTurnTranslator preserves strictly faithful repeated interjections on final', async () => {
  const params = makeParams({ textOnly: true });
  const harness = createHostHarness(params);
  const translator = createLlmTurnTranslator(
    harness.host,
    makeOptions(harness, {
      streamTextTranslation: async () => makeTextResult('ไม่ ไม่ ไม่!'),
    })
  );
  try {
    translator.onTurnDispatched(makeTask(1, 'No, no, no!'));
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'faithful repeated interjection completion'
    );
    assert.deepEqual(harness.outputs, [
      { text: 'ไม่ ไม่ ไม่!', turnId: 1 },
    ]);
    assert.equal(harness.replaces.length, 0);
    assert.equal(harness.finals.at(-1)?.text, 'ไม่ ไม่ ไม่!');
    assert.equal(harness.guardrail.length, 0);
    assert.deepEqual(harness.completes, [{ turnId: 1, empty: false }]);
  } finally {
    translator.dispose();
  }
});

test('llmTurnTranslator emits guardrail event when opening-buffer final output is an entire repetition loop', async () => {
  const params = makeParams({ textOnly: true });
  const harness = createHostHarness(params);
  const translator = createLlmTurnTranslator(
    harness.host,
    makeOptions(harness, {
      streamTextTranslation: async () => makeTextResult('โอเค โอเค โอเค'),
    })
  );
  try {
    translator.onTurnDispatched(makeTask(1, 'Okay, that sounds good to me.'));
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'whole opening-buffer loop rejection completion'
    );
    assert.equal(harness.outputs.length, 0);
    assert.equal(harness.replaces.length, 0);
    assert.equal(harness.finals.length, 0);
    assert.equal(harness.guardrail.length, 1);
    assert.equal(harness.guardrail[0]?.turnId, 1);
    assert.equal(harness.guardrail[0]?.targetLang, 'th');
    assert.equal(harness.guardrail[0]?.reason, 'repetition_loop');
    assert.equal(
      harness.guardrail[0]?.detail,
      'repetition loop detected in final output'
    );
    assert.equal(harness.guardrail[0]?.action, 'rejected');
    assert.deepEqual(harness.completes, [{ turnId: 1, empty: true }]);
  } finally {
    translator.dispose();
  }
});

test('llmTurnTranslator skips redundant caption replacement when emitted text already matches delooped final', async () => {
  const params = makeParams({ textOnly: true });
  const harness = createHostHarness(params);
  const translator = createLlmTurnTranslator(
    harness.host,
    makeOptions(harness, {
      streamTextTranslation: async (streamParams) => {
        streamParams.onTextDelta('สวัสดีครับ');
        return makeTextResult('สวัสดีครับ โอเค โอเค โอเค');
      },
    })
  );
  try {
    translator.onTurnDispatched(makeTask(1, 'Hello, how are you?'));
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'non-redundant replacement completion'
    );
    assert.deepEqual(harness.outputs, [
      { text: 'สวัสดีครับ', turnId: 1 },
    ]);
    assert.equal(harness.replaces.length, 0);
    assert.equal(harness.finals.at(-1)?.text, 'สวัสดีครับ');
    assert.deepEqual(harness.completes, [{ turnId: 1, empty: false }]);
  } finally {
    translator.dispose();
  }
});

test('llmTurnTranslator unscoped cancel suppresses audio while allowing captions, whereas scoped cancel aborts the text stream', async () => {
  const params = makeParams({ textOnly: false });
  const harness = createHostHarness(params);
  const streams: Array<{
    signal?: AbortSignal;
    emitDelta: (delta: string) => void;
    resolve: (result: StreamLiveTextTranslationResult) => void;
  }> = [];
  let ttsCalls = 0;
  const translator = createLlmTurnTranslator(
    harness.host,
    makeOptions(harness, {
      streamTextTranslation: async (streamParams) => {
        return new Promise<StreamLiveTextTranslationResult>((resolve) => {
          streams.push({
            signal: streamParams.signal,
            emitDelta: streamParams.onTextDelta,
            resolve,
          });
        });
      },
      streamNativeSpeech: async () => {
        ttsCalls += 1;
        return {
          emittedAudio: false,
          totalBytes: 0,
          chunkCount: 0,
          model: 'gemini-3.8-flash-tts',
        };
      },
    })
  );
  try {
    // 1. Global/unscoped cancel suppresses TTS while letting captions finish streaming.
    translator.onTurnDispatched(
      makeTask(1, 'Hello there, how are you doing today?')
    );
    await waitForCondition(
      () => streams.length === 1,
      2_000,
      'pending text stream for unscoped cancel'
    );
    const stream1 = streams[0]!;
    translator.onCancelPlayback?.();
    assert.equal(stream1.signal?.aborted, false);
    stream1.emitDelta('สวัสดีครับ');
    stream1.resolve(makeTextResult('สวัสดีครับ'));
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'globally cancelled turn completes with captions only'
    );
    assert.equal(ttsCalls, 0);
    assert.deepEqual(harness.outputs, [{ text: 'สวัสดีครับ', turnId: 1 }]);
    assert.deepEqual(harness.completes, [{ turnId: 1, empty: false }]);

    // 2. Scoped cancel (e.g. client repetition-loop stop) aborts the text stream and suppresses late deltas.
    translator.onTurnDispatched(
      makeTask(2, 'Please tell me what happened next.')
    );
    await waitForCondition(
      () => streams.length === 2,
      2_000,
      'pending text stream for scoped cancel'
    );
    const stream2 = streams[1]!;
    translator.onCancelPlayback?.(2);
    assert.equal(stream2.signal?.aborted, true);
    stream2.emitDelta('ข้อความที่ยกเลิก');
    stream2.resolve(makeTextResult('ข้อความที่ยกเลิก'));
    await waitForCondition(
      () => harness.completes.length === 2,
      2_000,
      'scoped cancelled turn completes empty'
    );
    assert.equal(
      harness.outputs.filter((o) => o.turnId === 2).length,
      0
    );
    assert.deepEqual(harness.completes[1], { turnId: 2, empty: true });
  } finally {
    translator.dispose();
  }
});
