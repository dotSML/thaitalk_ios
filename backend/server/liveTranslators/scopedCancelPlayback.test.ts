import test from 'node:test';
import assert from 'node:assert/strict';
import type {
  ConnectUnifiedLiveBridgeOptions,
  DispatchedLiveTurnTask,
  GeminiLiveSession,
  LiveTranslatorHost,
  LiveTurnLanguagePair,
  LiveTurnTranslator,
  OpenGeminiLiveSessionParams,
  SonioxLiveSessionParams,
} from '../liveBridgeTypes.ts';
import type { SonioxTtsWebSocketClient } from '../sonioxTtsClient.ts';
import {
  SpokenAudioTurnSequencer,
  SpokenOutputEchoTracker,
} from '../shared/utils/sonioxDuplexLogic.ts';
import { SonioxSessionContextTracker } from '../shared/utils/sonioxLiveLogic.ts';
import type {
  StreamNativeSpeechParams,
  StreamNativeSpeechResult,
} from '../translationService.ts';
import { resolveServerDevConfig } from '../shared/utils/devSettings.ts';
import { createSonioxDirectTurnTranslator } from './sonioxDirectTurnTranslator.ts';
import { createLlmTurnTranslator } from './llmTurnTranslator.ts';
import { createGeminiLiveSlotTranslator } from './geminiLiveSlotTranslator.ts';

type TranslatorFactory = (
  host: LiveTranslatorHost,
  options: ConnectUnifiedLiveBridgeOptions
) => LiveTurnTranslator;

function makeParams(
  overrides: Partial<SonioxLiveSessionParams> = {}
): SonioxLiveSessionParams {
  return {
    direction: 'en-to-th',
    partnerLang: 'en',
    turnMode: 'auto',
    tone: 'casual',
    textOnly: false,
    liveModel: 'soniox-direct',
    liveTts: 'soniox-tts-rt-v2',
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
  params: SonioxLiveSessionParams,
  overrides: Partial<ConnectUnifiedLiveBridgeOptions> = {}
): ConnectUnifiedLiveBridgeOptions {
  return {
    apiKey: 'sk_test_scoped_cancel',
    params,
    isAborted: () => false,
    onInputTranscript: () => {},
    onOutputTranscript: () => {},
    onAudioChunk: () => true,
    onTurnComplete: () => {},
    onRuntimeError: () => {},
    onRuntimeClose: () => {},
    ...overrides,
  };
}

interface HostHarness {
  host: LiveTranslatorHost;
  sequencer: SpokenAudioTurnSequencer;
  emittedAudio: Array<{ turnId: number; chunk: string }>;
  markCancelledCalls: number[];
  cancelledTurnIds: Set<number>;
  cancelTurnCalls: number[];
  getCancelAllCalls: () => number;
  clearDeadlineCalls: number;
  echoCancelCalls: number;
  pruneCalls: number;
  ttsCancelTurnCalls: number[];
  getTtsCancelAllCalls: () => number;
  setClosed: (closed: boolean) => void;
}

function createHostHarness(params: SonioxLiveSessionParams): HostHarness {
  const emittedAudio: Array<{ turnId: number; chunk: string }> = [];
  const emittedCompletes: Array<{
    turnId: number;
    empty: boolean | undefined;
  }> = [];
  const sequencer = new SpokenAudioTurnSequencer({
    emitAudio: (turnId, chunk) => emittedAudio.push({ turnId, chunk }),
    emitComplete: (turnId, empty) =>
      emittedCompletes.push({ turnId, empty }),
  });
  const cancelTurnCalls: number[] = [];
  let cancelAllCalls = 0;
  const originalCancelTurn = sequencer.cancelTurn.bind(sequencer);
  const originalCancelAll = sequencer.cancelAll.bind(sequencer);
  sequencer.cancelTurn = (turnId: number) => {
    cancelTurnCalls.push(turnId);
    return originalCancelTurn(turnId);
  };
  sequencer.cancelAll = () => {
    cancelAllCalls += 1;
    return originalCancelAll();
  };

  const markCancelledCalls: number[] = [];
  const cancelledTurnIds = new Set<number>();
  let clearDeadlineCalls = 0;
  let ttsCancelAllCalls = 0;
  const ttsCancelTurnCalls: number[] = [];
  const fakeTtsClient = {
    prewarm: () => {},
    cancelTurn: (turnId: number) => {
      ttsCancelTurnCalls.push(turnId);
    },
    cancelAll: () => {
      ttsCancelAllCalls += 1;
    },
    appendText: () => {},
    finishText: () => {},
    startStream: () => {},
    close: () => {},
  } as unknown as SonioxTtsWebSocketClient;

  const devConfig = resolveServerDevConfig(params.devConfig);
  const turnLanguages = new Map<number, LiveTurnLanguagePair>([
    [1, { sourceLang: 'en', targetLang: 'th' }],
    [2, { sourceLang: 'en', targetLang: 'th' }],
    [11, { sourceLang: 'en', targetLang: 'th' }],
    [12, { sourceLang: 'th', targetLang: 'en' }],
  ]);
  let closed = false;
  let echoCancelCalls = 0;
  let pruneCalls = 0;
  const echoTracker = new SpokenOutputEchoTracker({
    partnerLang: params.partnerLang,
  });
  const originalNotePlaybackCancelled =
    echoTracker.notePlaybackCancelled.bind(echoTracker);
  echoTracker.notePlaybackCancelled = () => {
    echoCancelCalls += 1;
    return originalNotePlaybackCancelled();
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
    getSessionGlossary: () => '',
    getScenePreset: () => 'everyday',
    getDevConfig: () => devConfig,
    getDevOverrides: () => ({}),
    getSttRegion: () => 'eu',
    resolveGeminiVoiceOverride: () => undefined,
    resolveSonioxVoiceOverride: () => undefined,
    getEffectiveSpeakerMemory: () => params.speakerMemory,
    getKnownCopyThroughTerms: () => [],
    isSimultaneousSpeechActive: () => Boolean(params.simultaneousSpeech),
    getGatheringSpeakerProfile: () => undefined,
    hasActiveOrPendingClonedVoices: () => false,
    contextTracker: new SonioxSessionContextTracker(params.recentContext, 8),
    audioSequencer: sequencer,
    echoTracker,
    getOrCreateSonioxTtsClient: () => fakeTtsClient,
    getExistingSonioxTtsClient: () => fakeTtsClient,
    setTurnLanguages: (turnId, langs) => turnLanguages.set(turnId, langs),
    getTurnLanguages: (turnId) => turnLanguages.get(turnId),
    mergeTurnMeta: () => {},
    emitOutputTranscript: () => {},
    replaceOutputTranscript: () => {},
    getCurrentSttLagMs: () => 0,
    setFinalOutputText: () => {},
    emitTurnComplete: () => {},
    emitTurnProgress: () => {},
    emitHealthEvent: () => {},
    emitGuardrailEvent: () => {},
    getPartnerProfile: () => params.partnerProfile,
    sendAgentText: () => {},
    attachTurnTelemetry: () => {},
    emitTurnTelemetry: () => {},
    emitRuntimeError: () => {},
    reportProviderAuthOrConfigError: () => {},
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
    sequencer,
    emittedAudio,
    markCancelledCalls,
    cancelledTurnIds,
    cancelTurnCalls,
    getCancelAllCalls: () => cancelAllCalls,
    get clearDeadlineCalls() {
      return clearDeadlineCalls;
    },
    get echoCancelCalls() {
      return echoCancelCalls;
    },
    get pruneCalls() {
      return pruneCalls;
    },
    ttsCancelTurnCalls,
    getTtsCancelAllCalls: () => ttsCancelAllCalls,
    setClosed: (value: boolean) => {
      closed = value;
    },
  };
}

const TRANSLATORS: Array<{
  name: string;
  create: TranslatorFactory;
  liveModel: SonioxLiveSessionParams['liveModel'];
  usesSonioxTts: boolean;
}> = [
  {
    name: 'sonioxDirectTurnTranslator',
    create: createSonioxDirectTurnTranslator,
    liveModel: 'soniox-direct',
    usesSonioxTts: true,
  },
  {
    name: 'llmTurnTranslator',
    create: createLlmTurnTranslator,
    liveModel: 'gemini-4-helium',
    usesSonioxTts: true,
  },
  {
    name: 'geminiLiveSlotTranslator',
    create: createGeminiLiveSlotTranslator,
    liveModel: 'gemini-4-live',
    usesSonioxTts: false,
  },
];

for (const entry of TRANSLATORS) {
  test(`${entry.name}: scoped onCancelPlayback(turnId) cancels only that turn and preserves other queued/active turns`, () => {
    const params = makeParams({ liveModel: entry.liveModel });
    const harness = createHostHarness(params);
    const translator = entry.create(harness.host, makeOptions(params));

    // Turn 1 owns the speaker, Turn 2 is queued behind it.
    harness.sequencer.pushAudio(1, 'chunk-1');
    harness.sequencer.pushAudio(2, 'chunk-2');
    assert.equal(harness.sequencer.speakingTurnId, 1);
    assert.deepEqual(harness.emittedAudio, [{ turnId: 1, chunk: 'chunk-1' }]);

    translator.onCancelPlayback?.(2);

    assert.equal(harness.getCancelAllCalls(), 0, 'must not call cancelAll');
    assert.deepEqual(harness.cancelTurnCalls, [2]);
    assert.deepEqual(harness.markCancelledCalls, [2]);
    assert.equal(harness.cancelledTurnIds.has(1), false);
    assert.equal(harness.cancelledTurnIds.has(2), true);
    assert.equal(
      harness.clearDeadlineCalls,
      0,
      'must not clear global playback deadline while Turn 1 still speaks'
    );
    assert.equal(harness.sequencer.speakingTurnId, 1);
    assert.deepEqual(harness.emittedAudio, [{ turnId: 1, chunk: 'chunk-1' }]);
    if (entry.usesSonioxTts) {
      assert.deepEqual(harness.ttsCancelTurnCalls, [2]);
      assert.equal(harness.getTtsCancelAllCalls(), 0);
    }
    translator.dispose();
  });

  test(`${entry.name}: scoped onCancelPlayback(turnId) on the speaking turn advances to the queued survivor without clearing deadline`, () => {
    const params = makeParams({ liveModel: entry.liveModel });
    const harness = createHostHarness(params);
    const translator = entry.create(harness.host, makeOptions(params));

    harness.sequencer.pushAudio(1, 'chunk-1');
    harness.sequencer.pushAudio(2, 'chunk-2');

    translator.onCancelPlayback?.(1);

    assert.equal(harness.getCancelAllCalls(), 0);
    assert.deepEqual(harness.cancelTurnCalls, [1]);
    assert.deepEqual(harness.markCancelledCalls, [1]);
    assert.equal(harness.cancelledTurnIds.has(1), true);
    assert.equal(harness.cancelledTurnIds.has(2), false);
    assert.equal(harness.sequencer.speakingTurnId, 2);
    assert.equal(
      harness.clearDeadlineCalls,
      0,
      'queued survivor is now speaking, so keep the global playback deadline'
    );
    assert.deepEqual(harness.emittedAudio, [
      { turnId: 1, chunk: 'chunk-1' },
      { turnId: 2, chunk: 'chunk-2' },
    ]);
    if (entry.usesSonioxTts) {
      assert.deepEqual(harness.ttsCancelTurnCalls, [1]);
      assert.equal(harness.getTtsCancelAllCalls(), 0);
    }
    translator.dispose();
  });

  test(`${entry.name}: unscoped onCancelPlayback() cancels all turns, aborts all audio and clears the global deadline`, () => {
    const params = makeParams({ liveModel: entry.liveModel });
    const harness = createHostHarness(params);
    const translator = entry.create(harness.host, makeOptions(params));

    harness.sequencer.pushAudio(1, 'chunk-1');
    harness.sequencer.pushAudio(2, 'chunk-2');

    translator.onCancelPlayback?.();

    assert.equal(harness.getCancelAllCalls(), 1);
    assert.deepEqual(harness.cancelTurnCalls, []);
    assert.deepEqual([...harness.cancelledTurnIds].sort((a, b) => a - b), [1, 2]);
    assert.equal(harness.clearDeadlineCalls, 1);
    assert.equal(harness.sequencer.speakingTurnId, null);
    assert.equal(harness.sequencer.hasQueuedAudio(), false);
    if (entry.usesSonioxTts) {
      assert.equal(harness.getTtsCancelAllCalls(), 1);
    }
    translator.dispose();
  });

  test(`${entry.name}: scoped onCancelPlayback(0|negative) is treated as unscoped global cancel`, () => {
    for (const invalidTurnId of [0, -1]) {
      const params = makeParams({ liveModel: entry.liveModel });
      const harness = createHostHarness(params);
      const translator = entry.create(harness.host, makeOptions(params));

      harness.sequencer.pushAudio(1, 'chunk-1');
      harness.sequencer.pushAudio(2, 'chunk-2');

      translator.onCancelPlayback?.(invalidTurnId);

      assert.equal(harness.getCancelAllCalls(), 1, `turnId=${invalidTurnId} must use cancelAll`);
      assert.deepEqual(harness.cancelTurnCalls, []);
      assert.deepEqual([...harness.cancelledTurnIds].sort((a, b) => a - b), [1, 2]);
      assert.equal(harness.clearDeadlineCalls, 1);
      assert.equal(harness.echoCancelCalls, 1);
      assert.equal(harness.sequencer.speakingTurnId, null);
      if (entry.usesSonioxTts) {
        assert.equal(harness.getTtsCancelAllCalls(), 1);
      }
      translator.dispose();
    }
  });

  test(`${entry.name}: scoped onCancelPlayback(positive non-existent turnId) cancels only the target id and preserves the active speaker`, () => {
    const params = makeParams({ liveModel: entry.liveModel });
    const harness = createHostHarness(params);
    const translator = entry.create(harness.host, makeOptions(params));

    harness.sequencer.pushAudio(1, 'chunk-1');
    harness.sequencer.pushAudio(2, 'chunk-2');

    translator.onCancelPlayback?.(999);

    assert.equal(harness.getCancelAllCalls(), 0);
    assert.deepEqual(harness.cancelTurnCalls, [999]);
    assert.deepEqual(harness.markCancelledCalls, [999]);
    assert.equal(harness.cancelledTurnIds.has(1), false);
    assert.equal(harness.cancelledTurnIds.has(2), false);
    assert.equal(harness.sequencer.speakingTurnId, 1);
    assert.equal(harness.clearDeadlineCalls, 0, 'active speaker still owns playback deadline');
    assert.equal(harness.echoCancelCalls, 0);
    assert.ok(harness.pruneCalls >= 1);
    if (entry.usesSonioxTts) {
      assert.deepEqual(harness.ttsCancelTurnCalls, [999]);
      assert.equal(harness.getTtsCancelAllCalls(), 0);
    }
    translator.dispose();
  });

  test(`${entry.name}: scoped onCancelPlayback on the active turn with no queued survivor clears deadline and echoes`, () => {
    const params = makeParams({ liveModel: entry.liveModel });
    const harness = createHostHarness(params);
    const translator = entry.create(harness.host, makeOptions(params));

    harness.sequencer.pushAudio(1, 'chunk-1');
    assert.equal(harness.sequencer.speakingTurnId, 1);

    translator.onCancelPlayback?.(1);

    assert.equal(harness.getCancelAllCalls(), 0);
    assert.deepEqual(harness.cancelTurnCalls, [1]);
    assert.deepEqual(harness.markCancelledCalls, [1]);
    assert.equal(harness.sequencer.speakingTurnId, null);
    assert.equal(harness.sequencer.hasQueuedAudio(), false);
    assert.equal(harness.clearDeadlineCalls, 1, 'no queued survivor remains after cancelled active turn');
    assert.equal(harness.echoCancelCalls, 1);
    if (entry.usesSonioxTts) {
      assert.deepEqual(harness.ttsCancelTurnCalls, [1]);
    }
    translator.dispose();
  });
}

function makeDispatchedTask(
  turnId: number,
  sourceText: string,
  langs: LiveTurnLanguagePair = { sourceLang: 'en', targetLang: 'th' }
): DispatchedLiveTurnTask {
  return {
    turn: { text: sourceText, reason: 'endpoint' },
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
  timeoutMs = 1_000,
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

function createPendingGeminiSpeech(): {
  streamNativeSpeech: (params: StreamNativeSpeechParams) => Promise<StreamNativeSpeechResult>;
  signals: AbortSignal[];
  resolveAll: () => void;
} {
  const signals: AbortSignal[] = [];
  const resolvers: Array<() => void> = [];
  return {
    signals,
    streamNativeSpeech: (params) => {
      if (params.signal) signals.push(params.signal);
      return new Promise<StreamNativeSpeechResult>((resolve) => {
        resolvers.push(() =>
          resolve({
            emittedAudio: false,
            totalBytes: 0,
            chunkCount: 0,
            model: 'gemini-3.8-flash-tts',
          })
        );
      });
    },
    resolveAll: () => {
      for (const resolve of resolvers.splice(0)) resolve();
    },
  };
}

test('geminiLiveSlotTranslator: scoped cancel aborts only the target fallback TTS controller', async () => {
  const params = makeParams({ liveModel: 'gemini-4-live', direction: 'en-to-th' });
  const harness = createHostHarness(params);
  const pendingSpeech = createPendingGeminiSpeech();
  let opened: OpenGeminiLiveSessionParams | null = null;
  const fakeSession = {
    sendClientContent: () => {},
    close: () => {},
  } as unknown as GeminiLiveSession;
  const translator = createGeminiLiveSlotTranslator(
    harness.host,
    makeOptions(params, {
      openGeminiSession: async (openParams) => {
        opened = openParams;
        return { session: fakeSession, model: 'gemini-live-1' };
      },
      streamNativeSpeech: pendingSpeech.streamNativeSpeech,
    })
  );
  try {
    translator.onTurnDispatched(makeDispatchedTask(1, 'Hello there'));
    await waitForCondition(() => opened !== null, 1_000, 'gemini session open');
    opened!.onMessage({
      serverContent: {
        outputTranscription: { text: 'สวัสดีครับ' },
        turnComplete: true,
      },
    } as unknown as import('@google/genai').LiveServerMessage);
    await waitForCondition(() => pendingSpeech.signals.length === 1, 1_000, 'fallback TTS start');
    const signal = pendingSpeech.signals[0]!;
    assert.equal(signal.aborted, false);
    translator.onCancelPlayback?.(1);
    assert.equal(signal.aborted, true);
    pendingSpeech.resolveAll();
    translator.dispose();
  } finally {
    pendingSpeech.resolveAll();
    translator.dispose();
  }
});

test('llmTurnTranslator: scoped cancel aborts only the target fallback TTS controller', async () => {
  const params = makeParams({
    liveModel: 'gemini-4-helium',
    liveTts: 'gemini-3.8-tts',
    direction: 'en-to-th',
  });
  const harness = createHostHarness(params);
  const pendingSpeech = createPendingGeminiSpeech();
  const translator = createLlmTurnTranslator(
    harness.host,
    makeOptions(params, {
      canUseGeminiFallback: () => true,
      streamTextTranslation: async () => ({
        producedOutput: true,
        fullText: 'สวัสดีครับ',
        model: 'gemini-4-helium',
        usedFallback: false,
        ttftMs: 4,
        durationMs: 8,
      }),
      streamNativeSpeech: pendingSpeech.streamNativeSpeech,
    })
  );
  try {
    translator.onTurnDispatched(makeDispatchedTask(1, 'Hello there'));
    await waitForCondition(() => pendingSpeech.signals.length === 1, 1_000, 'fallback TTS start');
    const signal = pendingSpeech.signals[0]!;
    assert.equal(signal.aborted, false);
    translator.onCancelPlayback?.(1);
    assert.equal(signal.aborted, true);
    pendingSpeech.resolveAll();
    await waitForCondition(() => harness.sequencer.speakingTurnId === null, 1_000, 'settle');
    translator.dispose();
  } finally {
    pendingSpeech.resolveAll();
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator: scoped cancel aborts only the target fallback TTS controller', async () => {
  const params = makeParams({
    liveModel: 'soniox-direct',
    liveTts: 'gemini-3.8-tts',
    direction: 'en-to-th',
  });
  const harness = createHostHarness(params);
  const pendingSpeech = createPendingGeminiSpeech();
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(params, {
      canUseGeminiFallback: () => true,
      waitAfterEndMs: 1,
      trailingSettleMs: 1,
      maxSettleMs: 5,
      streamTextTranslation: async () => ({
        producedOutput: true,
        fullText: 'สวัสดีครับ',
        model: 'gemini-4-helium',
        usedFallback: false,
        ttftMs: 4,
        durationMs: 8,
      }),
      streamNativeSpeech: pendingSpeech.streamNativeSpeech,
    })
  );
  try {
    translator.onTurnDispatched(makeDispatchedTask(1, 'Hello there'));
    await waitForCondition(() => pendingSpeech.signals.length === 1, 1_000, 'fallback TTS start');
    const signal = pendingSpeech.signals[0]!;
    assert.equal(signal.aborted, false);
    translator.onCancelPlayback?.(1);
    assert.equal(signal.aborted, true);
    pendingSpeech.resolveAll();
    await waitForCondition(
      () => harness.cancelledTurnIds.has(1),
      1_000,
      'turn cancel marked'
    );
    translator.dispose();
  } finally {
    pendingSpeech.resolveAll();
    translator.dispose();
  }
});
