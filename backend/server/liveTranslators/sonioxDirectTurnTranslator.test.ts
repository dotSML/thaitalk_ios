import assert from 'node:assert/strict';
import test from 'node:test';
import { pcmChunksToWavBase64 } from '../shared/utils/audioCodec.ts';
import type { GeminiTtsVoice, SonioxTtsVoice } from '../shared/utils/devSettings.ts';
import { resolveServerDevConfig } from '../shared/utils/devSettings.ts';
import type { ServerDevConfig } from '../shared/utils/devSettings.ts';
import type {
  GatheringSpeakerProfile,
  LanguageCode,
  PartnerProfile,
} from '../shared/types/translator.ts';
import {
  SonioxLanguageLaneRouter,
  SpokenAudioTurnSequencer,
  SpokenOutputEchoTracker,
  type SonioxLaneId,
} from '../shared/utils/sonioxDuplexLogic.ts';
import {
  SonioxSessionContextTracker,
  type SonioxStreamMessage,
  type SonioxStreamToken,
} from '../shared/utils/sonioxLiveLogic.ts';
import { resolveSonioxTtsVoice } from '../shared/utils/sonioxFastLiveLogic.ts';
import {
  noteGeminiTextError,
  resetGeminiTextCooldownForTesting,
  type StreamLiveTextTranslationResult,
  type StreamNativeSpeechParams,
  type StreamNativeSpeechResult,
} from '../translationService.ts';
import type {
  ConnectUnifiedLiveBridgeOptions,
  DispatchedLiveTurnTask,
  LiveTranslatorHost,
  LiveTurnLanguagePair,
  SonioxLiveSessionParams,
} from '../liveBridgeTypes.ts';
import type { SonioxTtsWebSocketClient } from '../sonioxTtsClient.ts';
import { createSonioxDirectTurnTranslator } from './sonioxDirectTurnTranslator.ts';

interface CapturedTtsStart {
  turnId: number;
  targetLang: LanguageCode;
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
  polishOutcomes: Array<{ turnId: number; outcome: string }>;
  clauseSeals: number[];
  laneBarrierReservations: LanguageCode[];
  emittedAudio: Array<{ turnId: number; chunk: string }>;
  cancelTurnCalls: number[];
  cancelAllCalls: number;
  cancelledTurnIds: Set<number>;
  markCancelledCalls: number[];
  unmarkCancelledCalls: number[];
  clearDeadlineCalls: number;
  echoCancelCalls: number;
  pruneCalls: number;
  tts: TtsRecorder;
  contextTracker: SonioxSessionContextTracker;
  setClosed: (closed: boolean) => void;
  setSimultaneousActive: (active: boolean) => void;
  setDevConfig: (patch: Partial<ServerDevConfig>) => void;
  setDevOverrides: (patch: Partial<ServerDevConfig>) => void;
  setGatheringSpeakerProfile: (profile: GatheringSpeakerProfile) => void;
  setFaceToFaceClonedVoice: (
    sourceLang: LanguageCode,
    voiceId: string | undefined
  ) => void;
  setFaceToFaceMatchedVoice: (
    sourceLang: LanguageCode,
    voiceId: string | undefined
  ) => void;
  setSonioxVoiceOverride: (
    targetLang: LanguageCode,
    voice: SonioxTtsVoice | undefined
  ) => void;
  setGeminiVoiceOverride: (
    targetLang: LanguageCode,
    voice: GeminiTtsVoice | undefined
  ) => void;
  setHasActiveClonedVoices: (value: boolean) => void;
  setSttLagMs: (value: number) => void;
  setKnownCopyThroughTerms: (terms: string[]) => void;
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
  const polishOutcomes: Array<{ turnId: number; outcome: string }> = [];
  const clauseSeals: number[] = [];
  const laneBarrierReservations: LanguageCode[] = [];
  const laneFirstAudioBarriers = new Map<LanguageCode, Promise<void>>();
  const emittedAudio: HostHarness['emittedAudio'] = [];
  const cancelledTurnIds = new Set<number>();
  const markCancelledCalls: number[] = [];
  const unmarkCancelledCalls: number[] = [];
  let clearDeadlineCalls = 0;
  let echoCancelCalls = 0;
  let pruneCalls = 0;
  const tts = createTtsRecorder();
  let closed = false;
  let simultaneousActive = Boolean(params.simultaneousSpeech);
  let hasActiveClonedVoices = false;
  let sttLagMs = 0;
  let knownCopyThroughTerms: string[] = [];
  const devConfig = resolveServerDevConfig(params.devConfig);
  const devOverrides: Partial<ServerDevConfig> = {};
  const gatheringProfiles = new Map<string, GatheringSpeakerProfile>();
  const faceToFaceClonedVoices = new Map<LanguageCode, string>();
  const faceToFaceMatchedVoices = new Map<LanguageCode, string>();
  const sonioxVoiceOverrides = new Map<LanguageCode, SonioxTtsVoice>();
  const geminiVoiceOverrides = new Map<LanguageCode, GeminiTtsVoice>();
  const turnLanguages = new Map<number, LiveTurnLanguagePair>();
  const contextTracker = new SonioxSessionContextTracker(
    params.recentContext,
    8
  );
  const emittedAudioTracker: HostHarness['emittedAudio'] = emittedAudio;
  const audioSequencer = new SpokenAudioTurnSequencer({
    emitAudio: (turnId, chunk) => emittedAudioTracker.push({ turnId, chunk }),
    emitComplete: () => {},
  });
  const cancelTurnCalls: number[] = [];
  let cancelAllCalls = 0;
  const originalCancelTurn = audioSequencer.cancelTurn.bind(audioSequencer);
  const originalCancelAll = audioSequencer.cancelAll.bind(audioSequencer);
  audioSequencer.cancelTurn = (turnId: number) => {
    cancelTurnCalls.push(turnId);
    return originalCancelTurn(turnId);
  };
  audioSequencer.cancelAll = () => {
    cancelAllCalls += 1;
    return originalCancelAll();
  };
  const echoTracker = new SpokenOutputEchoTracker({
    partnerLang: params.partnerLang,
  });
  const originalNoteCancelled =
    echoTracker.notePlaybackCancelled.bind(echoTracker);
  echoTracker.notePlaybackCancelled = () => {
    echoCancelCalls += 1;
    return originalNoteCancelled();
  };

  const defaultLangPair = (): LiveTurnLanguagePair => {
    if (
      params.direction === 'th-to-en' ||
      params.direction === 'th-to-et'
    ) {
      return {
        sourceLang: 'th',
        targetLang: params.direction === 'th-to-et' ? 'et' : 'en',
      };
    }
    return {
      sourceLang: params.direction === 'et-to-th' ? 'et' : 'en',
      targetLang: 'th',
    };
  };

  const host: LiveTranslatorHost = {
    params,
    gatheringMode: Boolean(params.gatheringMode),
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
    resolveSonioxVoiceOverride: (targetLang) =>
      sonioxVoiceOverrides.get(targetLang),
    resolveFaceToFaceClonedVoice: (sourceLang) =>
      faceToFaceClonedVoices.get(sourceLang),
    voiceAutoMatch: false,
    resolveFaceToFaceMatchedVoice: (sourceLang) =>
      faceToFaceMatchedVoices.get(sourceLang),
    getEffectiveSpeakerMemory: () => params.speakerMemory,
    getKnownCopyThroughTerms: () => knownCopyThroughTerms,
    isSimultaneousSpeechActive: () => simultaneousActive,
    getGatheringSpeakerProfile: (speakerId) =>
      gatheringProfiles.get(speakerId),
    hasActiveOrPendingClonedVoices: () => hasActiveClonedVoices,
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
    getCurrentSttLagMs: () => sttLagMs,
    setFinalOutputText: (turnId, text, hadAudibleAudio) =>
      finals.push({ turnId, text, hadAudibleAudio }),
    emitTurnComplete: (empty, turnId) => {
      completes.push({ turnId, empty });
      audioSequencer.complete(turnId, empty);
    },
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
    noteTurnPolishOutcome: (turnId, outcome) =>
      polishOutcomes.push({ turnId, outcome }),
    noteTurnClauseSeal: (turnId) => clauseSeals.push(turnId),
    emitRuntimeError: () => {},
    reportProviderAuthOrConfigError: () => {},
    isTurnAudioCancelled: (turnId) => cancelledTurnIds.has(turnId),
    markTurnAudioCancelled: (turnId) => {
      markCancelledCalls.push(turnId);
      cancelledTurnIds.add(turnId);
    },
    unmarkTurnAudioCancelled: (turnId) => {
      unmarkCancelledCalls.push(turnId);
      cancelledTurnIds.delete(turnId);
    },
    pruneCancelledTurnIds: () => {
      pruneCalls += 1;
    },
    clearClientPlaybackDeadline: () => {
      clearDeadlineCalls += 1;
    },
    resolveLangPairForLane: (lane) => {
      if (lane === 'th') {
        return {
          sourceLang: 'th',
          targetLang: params.partnerLang === 'et' ? 'et' : 'en',
        };
      }
      if (lane === 'partner') {
        return {
          sourceLang: params.partnerLang === 'et' ? 'et' : 'en',
          targetLang: 'th',
        };
      }
      return defaultLangPair();
    },
    reserveLaneFirstAudioBarrier: (targetLang) => {
      const prevBarrier =
        laneFirstAudioBarriers.get(targetLang) ?? Promise.resolve();
      let resolveThisTurn: (() => void) | null = null;
      let resolved = false;
      const markReady = () => {
        if (resolved) return;
        resolved = true;
        resolveThisTurn?.();
        resolveThisTurn = null;
      };
      const nextBarrier = new Promise<void>((resolve) => {
        resolveThisTurn = resolve;
      });
      laneFirstAudioBarriers.set(targetLang, nextBarrier);
      laneBarrierReservations.push(targetLang);
      return { prevBarrier, markReady };
    },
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
    polishOutcomes,
    clauseSeals,
    laneBarrierReservations,
    emittedAudio,
    cancelTurnCalls,
    get cancelAllCalls() {
      return cancelAllCalls;
    },
    cancelledTurnIds,
    markCancelledCalls,
    unmarkCancelledCalls,
    get clearDeadlineCalls() {
      return clearDeadlineCalls;
    },
    get echoCancelCalls() {
      return echoCancelCalls;
    },
    get pruneCalls() {
      return pruneCalls;
    },
    tts,
    contextTracker,
    setClosed: (value) => {
      closed = value;
    },
    setSimultaneousActive: (value) => {
      simultaneousActive = value;
    },
    setDevConfig: (patch) => {
      Object.assign(devConfig, patch);
    },
    setDevOverrides: (patch) => {
      Object.assign(devOverrides, patch);
    },
    setGatheringSpeakerProfile: (profile) => {
      gatheringProfiles.set(profile.speakerId, profile);
    },
    setFaceToFaceClonedVoice: (sourceLang, voiceId) => {
      if (voiceId === undefined) faceToFaceClonedVoices.delete(sourceLang);
      else faceToFaceClonedVoices.set(sourceLang, voiceId);
    },
    setFaceToFaceMatchedVoice: (sourceLang, voiceId) => {
      if (voiceId === undefined) faceToFaceMatchedVoices.delete(sourceLang);
      else faceToFaceMatchedVoices.set(sourceLang, voiceId);
    },
    setSonioxVoiceOverride: (targetLang, voice) => {
      if (voice === undefined) sonioxVoiceOverrides.delete(targetLang);
      else sonioxVoiceOverrides.set(targetLang, voice);
    },
    setGeminiVoiceOverride: (targetLang, voice) => {
      if (voice === undefined) geminiVoiceOverrides.delete(targetLang);
      else geminiVoiceOverrides.set(targetLang, voice);
    },
    setHasActiveClonedVoices: (value) => {
      hasActiveClonedVoices = value;
    },
    setSttLagMs: (value) => {
      sttLagMs = value;
    },
    setKnownCopyThroughTerms: (terms) => {
      knownCopyThroughTerms = terms;
    },
  };
}

function withEnvValue(name: string, value: string | undefined): () => void {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  return () => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  };
}

function withMockFetch(mockFetch: typeof globalThis.fetch): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = mockFetch;
  return () => {
    globalThis.fetch = original;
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
  harness: HostHarness,
  overrides: Partial<ConnectUnifiedLiveBridgeOptions> = {}
): ConnectUnifiedLiveBridgeOptions {
  return {
    apiKey: 'sk_test_soniox_direct',
    params: harness.params,
    isAborted: () => harness.host.isClosedOrAborted(),
    onInputTranscript: () => {},
    onOutputTranscript: () => {},
    onAudioChunk: () => true,
    onTurnComplete: () => {},
    onRuntimeError: () => {},
    onRuntimeClose: () => {},
    trailingSettleMs: 15,
    maxSettleMs: 80,
    waitAfterEndMs: 15,
    manualFinalizeSettleMs: 15,
    manualFinalizeMaxSettleMs: 80,
    manualFinalizeWaitEmptyMs: 15,
    ...overrides,
  };
}

function makeTask(
  turnId: number,
  sourceText: string,
  langs: LiveTurnLanguagePair = { sourceLang: 'en', targetLang: 'th' },
  lane?: SonioxLaneId
): DispatchedLiveTurnTask {
  return {
    turn: { text: sourceText, reason: 'endpoint' },
    turnId,
    langs,
    ...(lane ? { lane } : {}),
    cleanedOriginal: sourceText,
    mtInputText: sourceText,
    enqueuedAt: Date.now(),
    sttLagMs: 0,
  };
}

function makeStreamResult(
  fullText: string,
  overrides: Partial<StreamLiveTextTranslationResult> = {}
): StreamLiveTextTranslationResult {
  return {
    producedOutput: true,
    fullText,
    model: 'gemini-4-helium',
    usedFallback: false,
    ttftMs: 7,
    durationMs: 11,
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

function makeProfile(
  speakerId: string,
  overrides: Partial<GatheringSpeakerProfile> = {}
): GatheringSpeakerProfile {
  return {
    speakerId,
    label: overrides.label ?? speakerId,
    gender: overrides.gender ?? 'male',
    geminiVoiceName: overrides.geminiVoiceName ?? 'Puck',
    sonioxVoiceName: overrides.sonioxVoiceName ?? `voice-${speakerId}`,
    voiceStatus: overrides.voiceStatus ?? 'preset',
    colorIndex: overrides.colorIndex ?? 0,
    speechDurationMs: overrides.speechDurationMs ?? 1000,
    ...overrides,
  };
}

function makePcmBase64(byteCount = 480, fill = 0x22): string {
  return Buffer.alloc(byteCount, fill).toString('base64');
}

function translationToken(
  text: string,
  overrides: Partial<SonioxStreamToken> = {}
): SonioxStreamToken {
  return {
    text,
    is_final: true,
    language: 'th',
    source_language: 'en',
    translation_status: 'translation',
    ...overrides,
  };
}

function originalToken(
  text: string,
  overrides: Partial<SonioxStreamToken> = {}
): SonioxStreamToken {
  return {
    text,
    is_final: true,
    language: 'en',
    translation_status: 'original',
    ...overrides,
  };
}

function feedTokens(
  translator: ReturnType<typeof createSonioxDirectTurnTranslator>,
  tokens: SonioxStreamToken[]
): SonioxStreamToken[][] {
  const pushed: SonioxStreamToken[][] = [];
  translator.handleRawSttMessage?.({ tokens }, (msg) => {
    if (msg.tokens) pushed.push(msg.tokens);
  });
  return pushed;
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

test('sonioxDirectTurnTranslator releases Thai target script at 0ms, holds zero-target prefixes, and bypasses gate when disabled', () => {
  const heldHarness = createHostHarness(makeParams({ textOnly: true }));
  const held = createSonioxDirectTurnTranslator(
    heldHarness.host,
    makeOptions(heldHarness)
  );
  try {
    held.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    feedTokens(held, [translationToken('Grab', { language: 'th' })]);
    assert.deepEqual(heldHarness.outputs, []);
    feedTokens(held, [translationToken(' ครับ', { language: 'th' })]);
    assert.deepEqual(heldHarness.outputs, [
      { text: 'Grab ครับ', turnId: 1 },
    ]);
  } finally {
    held.dispose();
  }

  const immediateHarness = createHostHarness(makeParams({ textOnly: true }));
  const immediate = createSonioxDirectTurnTranslator(
    immediateHarness.host,
    makeOptions(immediateHarness)
  );
  try {
    immediate.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    feedTokens(immediate, [translationToken('สวัสดีครับ', { language: 'th' })]);
    assert.deepEqual(immediateHarness.outputs, [
      { text: 'สวัสดีครับ', turnId: 1 },
    ]);
  } finally {
    immediate.dispose();
  }

  const disabledHarness = createHostHarness(
    makeParams({ textOnly: true, devConfig: { fastPrefixGateEnabled: false } })
  );
  const disabled = createSonioxDirectTurnTranslator(
    disabledHarness.host,
    makeOptions(disabledHarness)
  );
  try {
    disabled.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    feedTokens(disabled, [translationToken('Grab', { language: 'th' })]);
    assert.deepEqual(disabledHarness.outputs, [
      { text: 'Grab', turnId: 1 },
    ]);
  } finally {
    disabled.dispose();
  }
});

test('sonioxDirectTurnTranslator forwards raw originals/errors/empty frames and weights dominant final speaker per lane', async () => {
  const filterHarness = createHostHarness(makeParams({ textOnly: true }));
  const filterTranslator = createSonioxDirectTurnTranslator(
    filterHarness.host,
    makeOptions(filterHarness)
  );
  try {
    filterTranslator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    const pushed: SonioxStreamMessage[] = [];
    const push = (msg: SonioxStreamMessage) => pushed.push(msg);
    filterTranslator.handleRawSttMessage?.(
      { error_code: 900, error_message: 'upstream error' },
      push
    );
    filterTranslator.handleRawSttMessage?.({ tokens: [] }, push);
    filterTranslator.handleRawSttMessage?.(
      {
        tokens: [
          originalToken('Hello'),
          { text: '<end>', is_final: true },
          translationToken('สวัสดีครับ'),
          translationToken('ignored', { is_final: false }),
          translationToken('Xin chào', { source_language: 'vi' }),
        ],
      },
      push
    );
    assert.equal(pushed.length, 3);
    assert.equal(pushed[0]?.error_code, 900);
    assert.deepEqual(pushed[1]?.tokens, []);
    assert.deepEqual(pushed[2]?.tokens, [
      originalToken('Hello'),
      { text: '<end>', is_final: true },
    ]);
    assert.deepEqual(filterHarness.outputs, [
      { text: 'สวัสดีครับ', turnId: 1 },
    ]);
  } finally {
    filterTranslator.dispose();
  }

  const params = makeParams({
    direction: 'auto',
    turnMode: 'auto',
    liveModel: 'soniox-direct',
    liveTts: 'soniox-tts-rt-v2',
  });
  const harness = createHostHarness(params);
  harness.setGatheringSpeakerProfile(
    makeProfile('spkA', { sonioxVoiceName: 'voice-A', gender: 'male' })
  );
  harness.setGatheringSpeakerProfile(
    makeProfile('spkB', {
      sonioxVoiceName: 'voice-B',
      clonedVoiceId: 'clone-B',
      voiceStatus: 'cloned',
      gender: 'female',
    })
  );
  harness.setGatheringSpeakerProfile(
    makeProfile('spkC', { sonioxVoiceName: 'voice-C', gender: 'male' })
  );
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness)
  );
  try {
    const pushed: SonioxStreamMessage[] = [];
    translator.handleRawSttMessage?.(
      {
        tokens: [
          originalToken('Hi', { speaker: 'spkA', language: 'en' }),
          originalToken('Hello', { speaker: 'spkB', language: 'en' }),
          originalToken('ignored-long', {
            speaker: 'spkA',
            language: 'en',
            is_final: false,
          }),
          originalToken('สวัสดีครับ', { speaker: 'spkC', language: 'th' }),
        ],
      },
      (msg) => pushed.push(msg)
    );
    assert.equal(pushed.length, 1);
    assert.equal(pushed[0]?.tokens?.length, 4);

    translator.onInputTranscriptEmitted?.('partner', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    feedTokens(translator, [
      translationToken('สวัสดีครับ', { source_language: 'en', language: 'th' }),
    ]);
    translator.onTurnDispatched(
      makeTask(
        1,
        'Hello',
        { sourceLang: 'en', targetLang: 'th' },
        'partner'
      )
    );
    await waitForCondition(
      () => harness.tts.starts.length === 1,
      2_000,
      'partner lane TTS start'
    );
    const partnerTts = harness.tts.starts[0];
    assert.ok(partnerTts);
    assert.equal(partnerTts.voice, 'clone-B');
    assert.equal(partnerTts.turnId, 1);
    partnerTts.onAudio(makePcmBase64());
    partnerTts.onDone({ hadError: false, receivedAudio: true });
    await waitForCondition(
      () => harness.completes.some((entry) => entry.turnId === 1),
      2_000,
      'partner turn complete'
    );

    translator.onInputTranscriptEmitted?.('th', 2, {
      sourceLang: 'th',
      targetLang: 'en',
    });
    feedTokens(translator, [
      translationToken('Hello', { source_language: 'th', language: 'en' }),
    ]);
    translator.onTurnDispatched(
      makeTask(
        2,
        'สวัสดีครับ',
        { sourceLang: 'th', targetLang: 'en' },
        'th'
      )
    );
    await waitForCondition(
      () => harness.tts.starts.length === 2,
      2_000,
      'th lane TTS start'
    );
    const thTts = harness.tts.starts[1];
    assert.ok(thTts);
    assert.equal(
      thTts.voice,
      resolveSonioxTtsVoice('female', 'th', { voiceAutoMatch: false })
    );
    assert.equal(thTts.turnId, 2);
    thTts.onDone({ hadError: false, receivedAudio: true });
    await waitForCondition(
      () => harness.completes.some((entry) => entry.turnId === 2),
      2_000,
      'th turn complete'
    );
  } finally {
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator rewrites Thai gendered particles and appends missing polite endings for elder presets', async () => {
  const profile: PartnerProfile = {
    register: 'formal',
    politeParticle: 'kha',
    customGlossary: {},
    relationshipPreset: 'elder',
  };
  const params = makeParams({
    liveModel: 'soniox_sts_v6',
    textOnly: true,
    partnerProfile: profile,
  });
  const harness = createHostHarness(params);
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness)
  );
  try {
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    feedTokens(translator, [
      translationToken('สวัสดีค่ะ ไปกินข้าวกัน', { language: 'th' }),
    ]);
    translator.onTurnDispatched(makeTask(1, 'Hello, let us eat'));
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'register audit completion'
    );
    assert.equal(
      harness.outputs.map((entry) => entry.text).join(''),
      'สวัสดีครับ ไปกินข้าวกัน'
    );
    assert.deepEqual(harness.replaces, [
      { text: 'สวัสดีครับ ไปกินข้าวกันครับ', turnId: 1 },
    ]);
    assert.equal(harness.finals.at(-1)?.text, 'สวัสดีครับ ไปกินข้าวกันครับ');
    assert.equal(harness.completes[0]?.empty, false);
  } finally {
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator seals clause 1 on first-audio watchdog, streams clause 2 continuation on TTS done, and reconciles final text', async () => {
  const params = makeParams({
    liveModel: 'soniox-direct',
    liveTts: 'soniox-tts-rt-v2',
    simultaneousSpeech: true,
  });
  const harness = createHostHarness(params);
  const clause1 = 'สวัสดีครับ, ';
  const clause2 = 'ไปกินข้าวด้วยกันนะครับวันนี้, ';
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness, {
      trailingSettleMs: 20,
      maxSettleMs: 80,
      waitAfterEndMs: 20,
      simultaneousFirstAudioSealMs: 15,
    })
  );
  try {
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    feedTokens(translator, [translationToken(clause1, { language: 'th' })]);
    await waitForCondition(
      () => harness.tts.starts.length === 1,
      2_000,
      'clause 1 TTS start'
    );
    const clause1Start = harness.tts.starts[0];
    assert.ok(clause1Start);
    assert.equal(clause1Start.initialText, clause1);
    assert.equal(clause1Start.textEnd, false);
    await waitForCondition(
      () => harness.clauseSeals.length === 1 && harness.tts.finishes.length === 1,
      2_000,
      'clause 1 auto-seal'
    );
    assert.deepEqual(harness.clauseSeals, [1]);

    feedTokens(translator, [translationToken(clause2, { language: 'th' })]);
    assert.equal(
      harness.outputs.map((entry) => entry.text).join(''),
      `${clause1}${clause2}`
    );
    translator.onTurnDispatched(makeTask(1, 'Hello, how are you today?'));
    await waitForCondition(
      () => harness.tts.starts.length === 1,
      2_000,
      'waiting for clause 1 settlement'
    );
    await new Promise((resolve) => setTimeout(resolve, 35));
    assert.equal(harness.completes.length, 0);

    clause1Start.onAudio(makePcmBase64());
    clause1Start.onDone({ hadError: false, receivedAudio: true });
    await waitForCondition(
      () => harness.tts.starts.length === 2,
      2_000,
      'clause 2 continuation TTS start'
    );
    const clause2Start = harness.tts.starts[1];
    assert.ok(clause2Start);
    assert.equal(clause2Start.initialText, clause2.trim());
    assert.equal(clause2Start.textEnd, true);
    clause2Start.onAudio(makePcmBase64(480, 0x33));
    clause2Start.onDone({ hadError: false, receivedAudio: true });
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'simultaneous turn completion'
    );
    assert.equal(harness.completes[0]?.empty, false);
    assert.equal(
      harness.outputs.map((entry) => entry.text).join(''),
      `${clause1}${clause2}`
    );
    assert.equal(
      harness.finals.at(-1)?.text,
      `${clause1}${clause2}`.trim()
    );
    assert.equal(harness.emittedAudio.length, 2);
  } finally {
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator polish mode rescues an invalid direct final through fallback text when Gemini polish is cooling down', async () => {
  const params = makeParams({
    liveModel: 'soniox_gemini_polish',
    liveTts: 'soniox-tts-rt-v2',
    textOnly: true,
  });
  const harness = createHostHarness(params);
  const streamCalls: string[] = [];
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness, {
      canUseGeminiFallback: () => true,
      streamTextTranslation: async (streamParams) => {
        streamCalls.push(streamParams.sourceText ?? '');
        return makeStreamResult('วันนี้ผมไปไม่ได้ครับ', {
          model: 'claude-haiku-5-5',
        });
      },
    })
  );
  try {
    noteGeminiTextError({ status: 429, message: 'rate limited' });
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    feedTokens(translator, [
      translationToken('As an AI, I cannot translate that.', { language: 'th' }),
    ]);
    translator.onTurnDispatched(makeTask(1, 'I cannot come today'));
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'polish rescue completion'
    );
    assert.deepEqual(streamCalls, ['I cannot come today']);
    assert.equal(
      harness.outputs.map((entry) => entry.text).join(''),
      'วันนี้ผมไปไม่ได้ครับ'
    );
    assert.ok(
      harness.guardrail.some(
        (event) =>
          event.turnId === 1 &&
          (event.action === 'fallback' || event.action === 'rejected')
      )
    );
    assert.deepEqual(harness.polishOutcomes, [
      { turnId: 1, outcome: 'rescued_invalid' },
    ]);
    assert.equal(harness.completes[0]?.empty, false);
    assert.equal(harness.finals.at(-1)?.text, 'วันนี้ผมไปไม่ได้ครับ');
    assert.equal(harness.telemetry.length, 1);
    assert.equal(harness.telemetry[0]?.patch.mtModel, 'claude-haiku-5-5');
    assert.equal(harness.telemetry[0]?.patch.mtUsedFallback, true);
  } finally {
    resetGeminiTextCooldownForTesting();
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator polish mode falls back to direct output when no polish provider is available', async () => {
  const params = makeParams({
    liveModel: 'soniox_gemini_polish',
    liveTts: 'soniox-tts-rt-v2',
    textOnly: true,
  });
  const harness = createHostHarness(params);
  let streamTextCalls = 0;
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness, {
      canUseGeminiFallback: () => false,
      streamTextTranslation: async () => {
        streamTextCalls += 1;
        return makeStreamResult('unused');
      },
    })
  );
  try {
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    feedTokens(translator, [translationToken('สวัสดีครับ', { language: 'th' })]);
    translator.onTurnDispatched(makeTask(1, 'Hello'));
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'direct fallback completion'
    );
    assert.equal(streamTextCalls, 0);
    assert.equal(
      harness.outputs.map((entry) => entry.text).join(''),
      'สวัสดีครับ'
    );
    assert.deepEqual(harness.polishOutcomes, [
      { turnId: 1, outcome: 'off' },
    ]);
    assert.equal(harness.completes[0]?.empty, false);
    assert.equal(harness.telemetry.length, 1);
    assert.equal(harness.telemetry[0]?.patch.mtModel, 'soniox-direct');
    assert.equal(harness.telemetry[0]?.patch.engineSubMode, 'register_polished');
  } finally {
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator empty turn with fallback disabled finalizes empty without invoking text translation', async () => {
  const params = makeParams({
    liveModel: 'soniox-direct',
    liveTts: 'soniox-tts-rt-v2',
    textOnly: true,
    devConfig: { allowModelFallback: false },
  });
  const harness = createHostHarness(params);
  let streamTextCalls = 0;
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness, {
      canUseGeminiFallback: () => true,
      streamTextTranslation: async () => {
        streamTextCalls += 1;
        return makeStreamResult('unused');
      },
    })
  );
  try {
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    translator.onTurnDispatched(makeTask(1, 'Hello there'));
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'empty fallback-disabled completion'
    );
    assert.equal(streamTextCalls, 0);
    assert.deepEqual(harness.outputs, []);
    assert.deepEqual(harness.completes, [{ turnId: 1, empty: true }]);
    assert.equal(harness.finals.length, 0);
    assert.equal(harness.telemetry.length, 0);
  } finally {
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator missing direct translation falls back to injected text stream, Soniox TTS, then Gemini TTS', async () => {
  const params = makeParams({
    liveModel: 'soniox-direct',
    liveTts: 'soniox-tts-rt-v2',
    tone: 'polite',
  });
  const harness = createHostHarness(params);
  let streamTextCalls = 0;
  const streamSystemInstructions: string[] = [];
  const streamTurnPrompts: string[] = [];
  const speechCalls: StreamNativeSpeechParams[] = [];
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness, {
      canUseGeminiFallback: () => true,
      streamTextTranslation: async (streamParams) => {
        streamTextCalls += 1;
        streamSystemInstructions.push(streamParams.systemInstruction);
        streamTurnPrompts.push(streamParams.turnPrompt);
        return makeStreamResult('สวัสดีครับ', {
          model: 'gemini-4-helium',
          ttftMs: 6,
          durationMs: 9,
        });
      },
      streamNativeSpeech: async (speechParams) => {
        speechCalls.push(speechParams);
        speechParams.onAudioChunk(makePcmBase64(480, 0x44));
        return makeSpeechResult({
          emittedAudio: true,
          totalBytes: 480,
          chunkCount: 1,
        });
      },
    })
  );
  try {
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    translator.onTurnDispatched(makeTask(1, 'Hello there'));
    await waitForCondition(
      () => harness.tts.starts.length === 1,
      2_000,
      'single-shot Soniox fallback TTS start'
    );
    assert.equal(streamTextCalls, 1);
    assert.match(
      streamSystemInstructions[0] ?? '',
      /Literal spoken-translation compiler/
    );
    assert.match(streamTurnPrompts[0] ?? '', /Hello there/);
    assert.equal(
      harness.outputs.map((entry) => entry.text).join(''),
      'สวัสดีครับ'
    );
    const sonioxTts = harness.tts.starts[0];
    assert.ok(sonioxTts);
    assert.equal(sonioxTts.turnId, 1);
    assert.equal(sonioxTts.targetLang, 'th');
    assert.equal(sonioxTts.initialText, 'สวัสดีครับ');
    assert.equal(sonioxTts.textEnd, true);
    sonioxTts.onDone({ hadError: false, receivedAudio: false });
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'fallback turn complete'
    );
    assert.equal(speechCalls.length, 1);
    assert.equal(speechCalls[0]?.text, 'สวัสดีครับ');
    assert.equal(speechCalls[0]?.targetLang, 'th');
    assert.equal(speechCalls[0]?.sourceLang, 'en');
    assert.equal(speechCalls[0]?.tone, 'polite');
    assert.equal(speechCalls[0]?.voiceGender, 'male');
    assert.equal(harness.emittedAudio.length, 1);
    assert.equal(harness.health.length, 0);
    assert.equal(harness.completes[0]?.empty, false);
    assert.equal(harness.finals.at(-1)?.hadAudibleAudio, true);
    assert.equal(harness.telemetry.length, 1);
    assert.equal(harness.telemetry[0]?.patch.mtModel, 'gemini-4-helium');
    assert.equal(harness.telemetry[0]?.patch.mtTtftMs, 6);
    assert.equal(harness.telemetry[0]?.patch.mtDurationMs, 9);
    assert.equal(harness.telemetry[0]?.patch.engineSubMode, 'fast_direct');
  } finally {
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator fallback voice uses injected synthesizeFallbackSpeech WAV decoding when no stream TTS is configured', async () => {
  const params = makeParams({
    liveModel: 'soniox-direct',
    liveTts: 'soniox-tts-rt-v2',
    enSpeakerGender: 'female',
  });
  const harness = createHostHarness(params);
  harness.setSonioxVoiceOverride('th', 'Daniel');
  harness.setDevConfig({ geminiTtsSlow: true });
  const pcm = makePcmBase64(480, 0x55);
  const wav = pcmChunksToWavBase64([pcm], 24_000);
  assert.ok(wav);
  const synthCalls: Array<{
    text: string;
    targetLang: string;
    sourceLang?: string;
    tone: string;
    voiceGender?: string;
    voiceNameOverride?: string;
    slow?: boolean;
    maxTimeoutMs?: number;
    skipRetry?: boolean;
    signal?: AbortSignal;
  }> = [];
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness, {
      canUseGeminiFallback: () => true,
      streamTextTranslation: async () =>
        makeStreamResult('สวัสดีครับ', { model: 'gemini-4-helium' }),
      synthesizeFallbackSpeech: async (synthParams) => {
        synthCalls.push({
          text: synthParams.text,
          targetLang: synthParams.targetLang,
          sourceLang: synthParams.sourceLang,
          tone: synthParams.tone,
          voiceGender: synthParams.voiceGender,
          voiceNameOverride: synthParams.voiceNameOverride,
          slow: synthParams.slow,
          maxTimeoutMs: synthParams.maxTimeoutMs,
          skipRetry: synthParams.skipRetry,
          signal: synthParams.signal,
        });
        return wav;
      },
    })
  );
  try {
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    translator.onTurnDispatched(makeTask(1, 'Hello there'));
    await waitForCondition(
      () => harness.tts.starts.length === 1,
      2_000,
      'single-shot Soniox TTS start'
    );
    assert.equal(harness.tts.starts[0]?.voice, 'Daniel');
    assert.equal(synthCalls.length, 0);
    harness.tts.starts[0]?.onDone({ hadError: false, receivedAudio: false });
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'synthesize fallback completion'
    );
    assert.equal(synthCalls.length, 1);
    assert.deepEqual(
      {
        text: synthCalls[0]?.text,
        targetLang: synthCalls[0]?.targetLang,
        sourceLang: synthCalls[0]?.sourceLang,
        tone: synthCalls[0]?.tone,
        voiceGender: synthCalls[0]?.voiceGender,
        slow: synthCalls[0]?.slow,
        maxTimeoutMs: synthCalls[0]?.maxTimeoutMs,
        skipRetry: synthCalls[0]?.skipRetry,
      },
      {
        text: 'สวัสดีครับ',
        targetLang: 'th',
        sourceLang: 'en',
        tone: 'couple',
        voiceGender: 'female',
        slow: true,
        maxTimeoutMs: 10_500,
        skipRetry: false,
      }
    );
    assert.equal(synthCalls[0]?.signal?.aborted, false);
    assert.equal(harness.emittedAudio.length, 1);
    assert.equal(harness.emittedAudio[0]?.chunk, pcm);
    assert.equal(harness.finals.at(-1)?.hadAudibleAudio, true);
    assert.deepEqual(harness.completes, [{ turnId: 1, empty: false }]);
  } finally {
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator Gemini primary TTS with no audio emits model mismatch and engine fallback health then speaks via Soniox', async () => {
  const params = makeParams({
    liveModel: 'soniox-direct',
    liveTts: 'gemini-3.8-tts',
  });
  const harness = createHostHarness(params);
  harness.setGeminiVoiceOverride('th', 'Charon');
  harness.setSonioxVoiceOverride('th', 'Daniel');
  harness.setDevConfig({ geminiTtsSlow: true, ttsPcmCoalesceMaxWaitMs: 42 });
  harness.setDevOverrides({ ttsPcmCoalesceMaxWaitMs: 42 });
  const speechCalls: StreamNativeSpeechParams[] = [];
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness, {
      canUseGeminiFallback: () => true,
      streamTextTranslation: async () =>
        makeStreamResult('unused'),
      streamNativeSpeech: async (speechParams) => {
        speechCalls.push(speechParams);
        return makeSpeechResult({
          model: 'gemini-3.8-flash-lite-tts',
        });
      },
    })
  );
  try {
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    feedTokens(translator, [translationToken('สวัสดีครับ', { language: 'th' })]);
    translator.onTurnDispatched(makeTask(1, 'Hello'));
    await waitForCondition(
      () => harness.tts.starts.length === 1,
      2_000,
      'Soniox fallback TTS start'
    );
    assert.equal(speechCalls.length, 1);
    assert.equal(speechCalls[0]?.text, 'สวัสดีครับ');
    assert.equal(speechCalls[0]?.voiceNameOverride, 'Charon');
    assert.equal(speechCalls[0]?.slow, true);
    assert.equal(speechCalls[0]?.pcmCoalesceMaxWaitMs, 42);
    const ttsStart = harness.tts.starts[0];
    assert.ok(ttsStart);
    assert.equal(ttsStart.voice, 'Daniel');
    assert.equal(ttsStart.targetLang, 'th');
    assert.equal(ttsStart.initialText, 'สวัสดีครับ');
    assert.equal(ttsStart.textEnd, true);
    ttsStart.onAudio(makePcmBase64());
    ttsStart.onDone({ hadError: false, receivedAudio: true });
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'Gemini primary fallback completion'
    );
    assert.deepEqual(
      harness.health
        .filter((event) => event.code === 'tts_fallback')
        .map((event) => event.detail),
      [
        'from=gemini-3.8-flash-tts to=gemini-3.8-flash-lite-tts',
        'from=gemini-3.8-tts to=soniox-tts-rt-v2',
      ]
    );
    assert.equal(harness.emittedAudio.length, 1);
    assert.equal(harness.finals.at(-1)?.hadAudibleAudio, true);
    assert.equal(harness.completes[0]?.empty, false);
  } finally {
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator onFinishTts replaces streamed register-fixed text when full-text rewrite differs', async () => {
  const profile: PartnerProfile = {
    register: 'formal',
    politeParticle: 'kha',
    customGlossary: {},
    relationshipPreset: 'elder',
  };
  const params = makeParams({
    liveModel: 'soniox_sts_v6',
    textOnly: true,
    partnerProfile: profile,
  });
  const harness = createHostHarness(params);
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness)
  );
  try {
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    feedTokens(translator, [
      translationToken('สวัสดีตอนเช้า', { language: 'th' }),
    ]);
    translator.onTurnDispatched(makeTask(1, 'Good morning'));
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'onFinishTts replacement completion'
    );
    // Missing polite ending is appended only at final (never mid-delta), so
    // onFinishTts atomically replaces the streamed partial once with the full text.
    assert.equal(
      harness.outputs.map((entry) => entry.text).join(''),
      'สวัสดีตอนเช้า'
    );
    assert.deepEqual(harness.replaces, [
      { text: 'สวัสดีตอนเช้าครับ', turnId: 1 },
    ]);
    assert.equal(harness.finals.at(-1)?.text, 'สวัสดีตอนเช้าครับ');
    assert.equal(harness.completes[0]?.empty, false);
  } finally {
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator voice mute clears deadline, marks cancelled turns, and aborts active Gemini TTS', async () => {
  const params = makeParams({
    liveModel: 'soniox-direct',
    liveTts: 'gemini-3.8-tts',
  });
  const harness = createHostHarness(params);
  const pendingSpeech: Array<{
    signal: AbortSignal | undefined;
    resolve: (result: StreamNativeSpeechResult) => void;
  }> = [];
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness, {
      canUseGeminiFallback: () => true,
      streamNativeSpeech: async (speechParams) =>
        new Promise<StreamNativeSpeechResult>((resolve) => {
          pendingSpeech.push({ signal: speechParams.signal, resolve });
        }),
    })
  );
  try {
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    feedTokens(translator, [translationToken('สวัสดีครับ', { language: 'th' })]);
    translator.onTurnDispatched(makeTask(1, 'Hello'));
    await waitForCondition(
      () => pendingSpeech.length === 1,
      2_000,
      'active Gemini TTS pending'
    );
    const speech = pendingSpeech[0];
    assert.ok(speech);
    assert.equal(speech.signal?.aborted, false);
    translator.onVoiceOutputUpdate?.(true);
    assert.equal(speech.signal?.aborted, true);
    assert.equal(harness.clearDeadlineCalls, 1);
    assert.equal(harness.cancelledTurnIds.has(1), true);
    assert.equal(harness.markCancelledCalls.includes(1), true);
    assert.equal(harness.tts.cancelAllCalls, 1);
    assert.equal(harness.echoCancelCalls, 1);
    assert.ok(harness.pruneCalls >= 1);
    speech.resolve(makeSpeechResult());
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'muted direct turn complete'
    );
    assert.equal(harness.outputs.map((entry) => entry.text).join(''), 'สวัสดีครับ');
    assert.equal(harness.emittedAudio.length, 0);
    assert.equal(harness.finals.at(-1)?.hadAudibleAudio, false);
  } finally {
    translator.dispose();
  }

  const sonioxHarness = createHostHarness(
    makeParams({ liveModel: 'soniox-direct', liveTts: 'soniox-tts-rt-v2' })
  );
  const sonioxTranslator = createSonioxDirectTurnTranslator(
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
    makeParams({ liveModel: 'soniox-direct', liveTts: 'gemini-3.8-tts' })
  );
  const geminiTranslator = createSonioxDirectTurnTranslator(
    geminiHarness.host,
    makeOptions(geminiHarness, { canUseGeminiFallback: () => true })
  );
  try {
    geminiTranslator.onSttConnected?.();
    assert.equal(geminiHarness.tts.prewarmCalls, 0);
    geminiHarness.setHasActiveClonedVoices(true);
    geminiTranslator.onVoiceOutputUpdate?.(false);
    assert.equal(geminiHarness.tts.prewarmCalls, 1);
  } finally {
    geminiTranslator.dispose();
  }
});

test('sonioxDirectTurnTranslator scoped cancel finalizes only the matching stateful turn and removes it from progress ticks', () => {
  const params = makeParams({
    liveModel: 'soniox-direct',
    liveTts: 'soniox-tts-rt-v2',
    textOnly: true,
  });
  const harness = createHostHarness(params);
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness)
  );
  try {
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    feedTokens(translator, [translationToken('สวัสดีครับ', { language: 'th' })]);
    translator.onInputTranscriptEmitted?.('all', 2, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    translator.onCancelPlayback?.(1);
    assert.deepEqual(harness.tts.cancelTurns, [1]);
    assert.deepEqual(harness.cancelTurnCalls, [1]);
    assert.equal(harness.cancelledTurnIds.has(1), true);
    assert.equal(harness.cancelledTurnIds.has(2), false);
    assert.equal(harness.clearDeadlineCalls, 1);
    assert.equal(harness.echoCancelCalls, 1);
    assert.ok(harness.pruneCalls >= 1);
    assert.deepEqual(harness.completes, [{ turnId: 1, empty: false }]);
    harness.progress.length = 0;
    translator.emitTurnProgressTick();
    assert.deepEqual(harness.progress, [2]);
  } finally {
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator unscoped cancel keeps state active but aborts TTS controller and clears all cancellation flags', async () => {
  const params = makeParams({
    liveModel: 'soniox-direct',
    liveTts: 'gemini-3.8-tts',
  });
  const harness = createHostHarness(params);
  const pendingSpeech: Array<{
    signal: AbortSignal | undefined;
    resolve: (result: StreamNativeSpeechResult) => void;
  }> = [];
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness, {
      canUseGeminiFallback: () => true,
      streamNativeSpeech: async (speechParams) =>
        new Promise<StreamNativeSpeechResult>((resolve) => {
          pendingSpeech.push({ signal: speechParams.signal, resolve });
        }),
    })
  );
  try {
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    feedTokens(translator, [translationToken('สวัสดีครับ', { language: 'th' })]);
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
    assert.equal(harness.cancelAllCalls, 1);
    assert.equal(harness.tts.cancelAllCalls, 1);
    assert.equal(harness.cancelledTurnIds.has(1), true);
    assert.equal(harness.echoCancelCalls, 1);
    assert.ok(harness.pruneCalls >= 1);
    harness.progress.length = 0;
    translator.emitTurnProgressTick();
    assert.deepEqual(harness.progress, [1]);
    speech.resolve(makeSpeechResult());
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'cancelled turn completes after TTS settle'
    );
    assert.equal(harness.completes[0]?.empty, false);
    assert.equal(harness.outputs.map((entry) => entry.text).join(''), 'สวัสดีครับ');
  } finally {
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator dispose aborts text and TTS controllers, clears turn state, and resets coordinator', async () => {
  const params = makeParams({
    liveModel: 'soniox-direct',
    liveTts: 'gemini-3.8-tts',
  });
  const harness = createHostHarness(params);
  const pendingSpeech: Array<{
    signal: AbortSignal | undefined;
    resolve: (result: StreamNativeSpeechResult) => void;
  }> = [];
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness, {
      canUseGeminiFallback: () => true,
      streamNativeSpeech: async (speechParams) =>
        new Promise<StreamNativeSpeechResult>((resolve) => {
          pendingSpeech.push({ signal: speechParams.signal, resolve });
        }),
    })
  );
  try {
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    feedTokens(translator, [translationToken('สวัสดีครับ', { language: 'th' })]);
    translator.onTurnDispatched(makeTask(1, 'Hello'));
    await waitForCondition(
      () => pendingSpeech.length === 1,
      2_000,
      'active TTS pending'
    );
    const speech = pendingSpeech[0];
    assert.ok(speech);
    translator.onInputTranscriptEmitted?.('all', 3, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    assert.equal(translator.isFastCoordinatorIdle(), false);
    translator.dispose();
    assert.equal(speech.signal?.aborted, true);
    harness.progress.length = 0;
    translator.emitTurnProgressTick();
    assert.deepEqual(harness.progress, []);
    assert.equal(translator.isFastCoordinatorIdle(), true);
    translator.dispose();
    harness.setClosed(true);
    speech.resolve(makeSpeechResult());
    await flushMicrotasks();
    assert.equal(harness.completes.length, 0);
  } finally {
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator onEchoDropped and onTurnDropped abort active state and mark audio cancelled', async () => {
  const params = makeParams({
    liveModel: 'soniox-direct',
    liveTts: 'soniox-tts-rt-v2',
    textOnly: true,
  });
  const harness = createHostHarness(params);
  const pendingText: Array<{
    signal: AbortSignal | undefined;
    resolve: (result: StreamLiveTextTranslationResult) => void;
  }> = [];
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness, {
      canUseGeminiFallback: () => true,
      streamTextTranslation: async (streamParams) =>
        new Promise<StreamLiveTextTranslationResult>((resolve) => {
          pendingText.push({ signal: streamParams.signal, resolve });
        }),
    })
  );
  try {
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    translator.onTurnDispatched(makeTask(1, 'Hello'));
    await waitForCondition(
      () => pendingText.length === 1,
      2_000,
      'fallback text pending before echo drop'
    );
    const pending = pendingText[0];
    assert.ok(pending);
    translator.onEchoDropped?.('all', 1);
    assert.equal(pending.signal?.aborted, true);
    assert.equal(harness.cancelledTurnIds.has(1), true);
    assert.deepEqual(harness.tts.cancelTurns, [1]);
    assert.deepEqual(harness.cancelTurnCalls, [1]);
    assert.ok(harness.pruneCalls >= 1);
    harness.progress.length = 0;
    translator.emitTurnProgressTick();
    assert.deepEqual(harness.progress, []);
    pending.resolve(makeStreamResult('สวัสดีครับ'));
    await flushMicrotasks();
    assert.equal(harness.outputs.length, 0);
    assert.equal(harness.completes.length, 0);

    translator.onInputTranscriptEmitted?.('all', 2, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    translator.onTurnDropped?.(undefined, 2);
    assert.equal(harness.cancelledTurnIds.has(2), true);
    assert.deepEqual(harness.tts.cancelTurns, [1, 2]);
    harness.progress.length = 0;
    translator.emitTurnProgressTick();
    assert.deepEqual(harness.progress, []);
  } finally {
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator rejects mid-stream repetition loops, cancels TTS, emits guardrail, and never fails open on soniox_sts_v6 and simultaneous polish', async () => {
  for (const liveModel of ['soniox_sts_v6', 'soniox_gemini_polish'] as const) {
    const params = makeParams({
      liveModel,
      liveTts: 'soniox-tts-rt-v2',
      simultaneousSpeech: true,
    });
    const harness = createHostHarness(params);
    const translator = createSonioxDirectTurnTranslator(
      harness.host,
      makeOptions(harness, {
        canUseGeminiFallback: () => false,
        streamTextTranslation: async () => makeStreamResult('unused'),
      })
    );
    try {
      translator.onInputTranscriptEmitted?.('all', 1, {
        sourceLang: 'en',
        targetLang: 'th',
      });
      translator.onTurnDispatched(makeTask(1, 'Hello okay okay okay'));
      feedTokens(translator, [
        translationToken('สวัสดีครับ, ไปกินข้าวด้วยกันนะครับ', {
          language: 'th',
        }),
      ]);
      await waitForCondition(
        () => harness.tts.starts.length === 1,
        2_000,
        `${liveModel} simultaneous TTS start`
      );
      feedTokens(translator, [
        translationToken(' โอเค โอเค โอเค', { language: 'th' }),
      ]);
      await waitForCondition(
        () => harness.completes.length === 1,
        3_000,
        `${liveModel} loop rejection completion`
      );
      assert.ok(
        harness.tts.cancelTurns.includes(1),
        `${liveModel} must cancel in-flight TTS on loop rejection`
      );
      assert.ok(
        harness.guardrail.some(
          (event) =>
            event.turnId === 1 &&
            event.reason === 'repetition_loop' &&
            event.action === 'rejected'
        ),
        `${liveModel} must emit repetition_loop guardrail event`
      );
      assert.equal(harness.completes[0]?.empty, true);
      assert.equal(harness.contextTracker.getRecent(8).length, 0);
      assert.ok(
        harness.outputs.every((entry) => !entry.text.includes('โอเค โอเค')),
        `${liveModel} must not emit loop tokens`
      );
    } finally {
      translator.dispose();
    }
  }
});

test('sonioxDirectTurnTranslator polish fallback rescue replaces already-streamed direct output on loop rejection', async () => {
  const params = makeParams({
    liveModel: 'soniox_gemini_polish',
    liveTts: 'soniox-tts-rt-v2',
    textOnly: true,
  });
  const harness = createHostHarness(params);
  let streamTextCalls = 0;
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness, {
      canUseGeminiFallback: () => true,
      streamTextTranslation: async () => {
        streamTextCalls += 1;
        return makeStreamResult('สวัสดีครับ', { model: 'claude-haiku-5-5' });
      },
    })
  );
  try {
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    translator.onTurnDispatched(makeTask(1, 'Hello okay okay okay'));
    feedTokens(translator, [translationToken('สวัสดี', { language: 'th' })]);
    feedTokens(translator, [
      translationToken(' โอเค โอเค โอเค', { language: 'th' }),
    ]);
    await waitForCondition(
      () => harness.completes.length === 1,
      3_000,
      'polish loop fallback rescue completion'
    );
    assert.equal(streamTextCalls, 1);
    assert.equal(
      harness.outputs.map((entry) => entry.text).join(''),
      'สวัสดี'
    );
    assert.deepEqual(harness.replaces, [
      { text: 'สวัสดีครับ', turnId: 1 },
    ]);
    assert.equal(harness.finals.at(-1)?.text, 'สวัสดีครับ');
    assert.ok(
      harness.guardrail.some(
        (event) =>
          event.turnId === 1 &&
          event.reason === 'repetition_loop' &&
          event.action === 'fallback'
      )
    );
    assert.equal(harness.contextTracker.getRecent(8).length, 1);
    assert.equal(
      harness.contextTracker.getRecent(8)[0]?.translatedText,
      'สวัสดีครับ'
    );
  } finally {
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator forces empty completion for unrescued guardrail rejection after partial output while rescued turns stay non-empty', async () => {
  const runLoopRejectionTurn = async (fallbackOutcome: 'throws' | 'rescues') => {
    const params = makeParams({
      liveModel: 'soniox_gemini_polish',
      liveTts: 'soniox-tts-rt-v2',
      textOnly: true,
    });
    const harness = createHostHarness(params);
    const originalWarn = console.warn;
    if (fallbackOutcome === 'throws') {
      console.warn = () => {};
    }
    const translator = createSonioxDirectTurnTranslator(
      harness.host,
      makeOptions(harness, {
        canUseGeminiFallback: () => true,
        trailingSettleMs: 20,
        maxSettleMs: 80,
        waitAfterEndMs: 20,
        streamTextTranslation: async () => {
          if (fallbackOutcome === 'throws') {
            throw new Error('fallback unavailable');
          }
          return makeStreamResult('สวัสดีครับ', { model: 'claude-haiku-5-5' });
        },
      })
    );
    try {
      translator.onInputTranscriptEmitted?.('all', 1, {
        sourceLang: 'en',
        targetLang: 'th',
      });
      translator.onTurnDispatched(makeTask(1, 'Hello okay okay okay'));
      feedTokens(translator, [translationToken('สวัสดี', { language: 'th' })]);
      await waitForCondition(
        () => harness.outputs.length > 0,
        2_000,
        `${fallbackOutcome} partial direct output emitted`
      );
      feedTokens(translator, [
        translationToken(' โอเค โอเค โอเค', { language: 'th' }),
      ]);
      await waitForCondition(
        () => harness.completes.length === 1,
        3_000,
        `${fallbackOutcome} guardrail rejection completion`
      );
      assert.equal(
        harness.outputs.some((entry) => entry.text === 'สวัสดี'),
        true,
        'partial direct output must stream before guardrail rejection'
      );
      if (fallbackOutcome === 'throws') {
        assert.equal(
          harness.completes[0]?.empty,
          true,
          'unrescued guardrail rejection must complete empty'
        );
        assert.equal(harness.finals.length, 0);
      } else {
        assert.equal(
          harness.completes[0]?.empty,
          false,
          'rescued guardrail turn must remain non-empty'
        );
        assert.equal(harness.finals.at(-1)?.text, 'สวัสดีครับ');
      }
    } finally {
      console.warn = originalWarn;
      translator.dispose();
    }
  };

  await runLoopRejectionTurn('throws');
  await runLoopRejectionTurn('rescues');
});

test('sonioxDirectTurnTranslator fast Thai register fix maps female questions to คะ, statements to ค่ะ, and never appends endings mid-delta', async () => {
  const profile: PartnerProfile = {
    register: 'formal',
    politeParticle: 'kha',
    customGlossary: {},
    relationshipPreset: 'elder',
  };
  const params = makeParams({
    liveModel: 'soniox_sts_v6',
    textOnly: true,
    enSpeakerGender: 'female',
    partnerProfile: profile,
  });
  const harness = createHostHarness(params);
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness)
  );
  try {
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    feedTokens(translator, [translationToken('ได้ไหมครับ', { language: 'th' })]);
    translator.onTurnDispatched(makeTask(1, 'Can I go?'));
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'female question register completion'
    );
    assert.equal(
      harness.outputs.map((entry) => entry.text).join(''),
      'ได้ไหมคะ'
    );
    assert.equal(harness.finals.at(-1)?.text, 'ได้ไหมคะ');

    translator.onInputTranscriptEmitted?.('all', 2, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    feedTokens(translator, [translationToken('ได้ครับ', { language: 'th' })]);
    translator.onTurnDispatched(makeTask(2, 'Okay'));
    await waitForCondition(
      () => harness.completes.length === 2,
      2_000,
      'female statement register completion'
    );
    assert.equal(
      harness.finals.at(-1)?.text,
      'ได้ค่ะ'
    );
  } finally {
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator onTurnDropped with turnId never cancels an earlier valid turn in-flight TTS', async () => {
  const params = makeParams({
    liveModel: 'soniox_sts_v6',
    liveTts: 'soniox-tts-rt-v2',
    simultaneousSpeech: true,
  });
  const harness = createHostHarness(params);
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness)
  );
  try {
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    feedTokens(translator, [
      translationToken('สวัสดีครับ, ไปกินข้าวด้วยกันนะครับ', {
        language: 'th',
      }),
    ]);
    await waitForCondition(
      () => harness.tts.starts.length === 1,
      2_000,
      'turn 1 in-flight TTS start'
    );
    const turn1Start = harness.tts.starts[0]!;
    assert.equal(turn1Start.turnId, 1);

    // Stray noise turn 2 dropped by hygiene/echo: must not touch turn 1 TTS.
    translator.onTurnDropped?.(undefined, 2);
    assert.equal(harness.tts.cancelTurns.includes(1), false);
    assert.equal(harness.cancelledTurnIds.has(1), false);
    assert.ok(harness.cancelTurnCalls.includes(2));
    assert.equal(harness.cancelTurnCalls.includes(1), false);

    feedTokens(translator, [
      translationToken(
        'วันนี้อากาศดีมากเลยนะครับผมไปเดินเล่นที่สวนสาธารณะตรงโน้นมาแล้ว',
        { language: 'th' }
      ),
    ]);
    assert.ok(
      harness.tts.appends.some(
        (entry) => entry.turnId === 1 && entry.delta.length > 0
      ),
      'turn 1 TTS must keep appending after unrelated turn 2 drop'
    );
  } finally {
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator polish mode rescues invalid polish output via fallback text and emits exactly one guardrail event', async () => {
  const params = makeParams({
    liveModel: 'soniox_gemini_polish',
    liveTts: 'soniox-tts-rt-v2',
    textOnly: true,
  });
  const harness = createHostHarness(params);
  const streamCalls: string[] = [];
  const restoreKey = withEnvValue('GEMINI_API_KEY', 'test_polish_invalid_key');
  const restoreFetch = withMockFetch(async () =>
    new Response(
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
                    translation: 'As an AI, I cannot translate that.',
                  }),
                },
              ],
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )
  );
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness, {
      canUseGeminiFallback: () => true,
      streamTextTranslation: async (streamParams) => {
        streamCalls.push(streamParams.sourceText ?? '');
        return makeStreamResult('วันนี้ผมไปไม่ได้ครับ', {
          model: 'claude-haiku-5-5',
        });
      },
    })
  );
  try {
    resetGeminiTextCooldownForTesting();
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    feedTokens(translator, [
      translationToken('As an AI, I cannot translate that.', { language: 'th' }),
    ]);
    translator.onTurnDispatched(makeTask(1, 'I cannot come today'));
    await waitForCondition(
      () => harness.completes.length === 1,
      2_500,
      'invalid polish rescue completion'
    );
    assert.deepEqual(streamCalls, ['I cannot come today']);
    assert.equal(
      harness.outputs.map((entry) => entry.text).join(''),
      'วันนี้ผมไปไม่ได้ครับ'
    );
    assert.deepEqual(harness.polishOutcomes, [
      { turnId: 1, outcome: 'rescued_invalid' },
    ]);
    assert.equal(
      harness.guardrail.filter((event) => event.turnId === 1).length,
      1,
      'one turn must emit at most one guardrail event'
    );
    assert.equal(harness.completes[0]?.empty, false);
  } finally {
    restoreFetch();
    restoreKey();
    resetGeminiTextCooldownForTesting();
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator polish mode rescues a non-cooldown polish error via fallback text', async () => {
  const params = makeParams({
    liveModel: 'soniox_gemini_polish',
    liveTts: 'soniox-tts-rt-v2',
    textOnly: true,
  });
  const harness = createHostHarness(params);
  const streamCalls: string[] = [];
  const restoreKey = withEnvValue('GEMINI_API_KEY', 'test_polish_timeout_key');
  const restoreFetch = withMockFetch(async () => {
    throw new Error('Primary translation request timed out.');
  });
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness, {
      canUseGeminiFallback: () => true,
      streamTextTranslation: async (streamParams) => {
        streamCalls.push(streamParams.sourceText ?? '');
        return makeStreamResult('วันนี้ผมไปไม่ได้ครับ');
      },
    })
  );
  try {
    resetGeminiTextCooldownForTesting();
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      translator.onInputTranscriptEmitted?.('all', 1, {
        sourceLang: 'en',
        targetLang: 'th',
      });
      feedTokens(translator, [
        translationToken('As an AI, I cannot translate that.', { language: 'th' }),
      ]);
      translator.onTurnDispatched(makeTask(1, 'I cannot come today'));
      await waitForCondition(
        () => harness.completes.length === 1,
        2_500,
        'polish timeout rescue completion'
      );
    } finally {
      console.warn = originalWarn;
    }
    assert.deepEqual(streamCalls, ['I cannot come today']);
    assert.equal(
      harness.outputs.map((entry) => entry.text).join(''),
      'วันนี้ผมไปไม่ได้ครับ'
    );
    assert.deepEqual(harness.polishOutcomes, [
      { turnId: 1, outcome: 'rescued_invalid' },
    ]);
    assert.equal(
      harness.guardrail.filter((event) => event.turnId === 1).length,
      1
    );
  } finally {
    restoreFetch();
    restoreKey();
    resetGeminiTextCooldownForTesting();
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator ignores late translation deltas for already-finalized turns', async () => {
  const params = makeParams({
    liveModel: 'soniox-direct',
    liveTts: 'soniox-tts-rt-v2',
    textOnly: true,
  });
  const harness = createHostHarness(params);
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness)
  );
  try {
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    feedTokens(translator, [translationToken('สวัสดีครับ', { language: 'th' })]);
    translator.onTurnDispatched(makeTask(1, 'Hello'));
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'turn 1 finalized'
    );
    const outputsBefore = harness.outputs.length;
    const completesBefore = harness.completes.length;
    feedTokens(translator, [
      translationToken(' ปลุกผี', { language: 'th' }),
      translationToken(' resurrection', {
        language: 'th',
        source_language: 'en',
      }),
    ]);
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    await flushMicrotasks();
    assert.equal(harness.outputs.length, outputsBefore);
    assert.equal(harness.completes.length, completesBefore);
    harness.progress.length = 0;
    translator.emitTurnProgressTick();
    assert.deepEqual(harness.progress, []);
  } finally {
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator speaks rescued fallback TTS after mid-stream repetition cancels corrupted direct TTS', async () => {
  const params = makeParams({
    liveModel: 'soniox-direct',
    liveTts: 'soniox-tts-rt-v2',
  });
  const harness = createHostHarness(params);
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness, {
      canUseGeminiFallback: () => true,
      trailingSettleMs: 20,
      maxSettleMs: 80,
      waitAfterEndMs: 20,
      streamTextTranslation: async () =>
        makeStreamResult('สวัสดีครับ', { model: 'claude-haiku-5-5' }),
    })
  );
  try {
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    translator.onTurnDispatched(makeTask(1, 'Hello okay okay okay'));
    feedTokens(translator, [
      translationToken('สวัสดีครับ, ไปกินข้าวด้วยกันนะครับ', {
        language: 'th',
      }),
    ]);
    await waitForCondition(
      () => harness.tts.starts.length === 1,
      2_000,
      'direct TTS start before repetition'
    );
    feedTokens(translator, [
      translationToken(' โอเค โอเค โอเค', { language: 'th' }),
    ]);
    assert.equal(harness.cancelledTurnIds.has(1), true);
    await waitForCondition(
      () => harness.tts.starts.length === 2,
      3_000,
      'rescued fallback TTS start'
    );
    assert.equal(harness.cancelledTurnIds.has(1), false);
    assert.ok(harness.unmarkCancelledCalls.includes(1));
    assert.equal(harness.tts.starts[1]?.turnId, 1);
    assert.equal(harness.tts.starts[1]?.initialText, 'สวัสดีครับ');
    harness.tts.starts[1]?.onAudio(makePcmBase64());
    harness.tts.starts[1]?.onDone({ hadError: false, receivedAudio: true });
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'fallback TTS turn complete'
    );
    assert.equal(harness.completes[0]?.empty, false);
    assert.equal(harness.finals.at(-1)?.text, 'สวัสดีครับ');
  } finally {
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator never unmarks or speaks rescued fallback TTS after user cancelled playback', async () => {
  const params = makeParams({
    liveModel: 'soniox-direct',
    liveTts: 'soniox-tts-rt-v2',
  });
  const harness = createHostHarness(params);
  let resolveFallbackText: ((result: StreamLiveTextTranslationResult) => void) | null =
    null;
  let fallbackTextSignal: AbortSignal | undefined;
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness, {
      canUseGeminiFallback: () => true,
      trailingSettleMs: 20,
      maxSettleMs: 80,
      waitAfterEndMs: 20,
      streamTextTranslation: async (streamParams) =>
        new Promise<StreamLiveTextTranslationResult>((resolve) => {
          fallbackTextSignal = streamParams.signal;
          resolveFallbackText = resolve;
        }),
    })
  );
  try {
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    translator.onTurnDispatched(makeTask(1, 'Hello okay okay okay'));
    feedTokens(translator, [
      translationToken('สวัสดีครับ, ไปกินข้าวด้วยกันนะครับ', {
        language: 'th',
      }),
    ]);
    await waitForCondition(
      () => harness.tts.starts.length === 1,
      2_000,
      'direct TTS start before repetition'
    );
    feedTokens(translator, [
      translationToken(' โอเค โอเค โอเค', { language: 'th' }),
    ]);
    await waitForCondition(
      () => resolveFallbackText !== null,
      2_000,
      'fallback text request pending'
    );
    const unmarkBeforeCancel = harness.unmarkCancelledCalls.length;
    const outputsBeforeCancel = harness.outputs.length;
    const replacesBeforeCancel = harness.replaces.length;
    const completionsBeforeCancel = harness.completes.length;
    // Global user cancel: state stays active (not finalized) but userCancelled=true,
    // and the in-flight fallback text translation is aborted so its late result
    // can never emit transcripts or complete the cancelled turn.
    translator.onCancelPlayback?.();
    assert.equal(fallbackTextSignal?.aborted, true);
    resolveFallbackText!(makeStreamResult('สวัสดีครับ'));
    await flushMicrotasks();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(harness.outputs.length, outputsBeforeCancel);
    assert.equal(harness.replaces.length, replacesBeforeCancel);
    assert.equal(harness.completes.length, completionsBeforeCancel);
    assert.equal(harness.tts.starts.length, 1);
    assert.equal(harness.unmarkCancelledCalls.length, unmarkBeforeCancel);
    assert.equal(harness.cancelledTurnIds.has(1), true);
  } finally {
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator simultaneous mid-stream repetition loop emits fallback, survives stale scoped cancel, and rescues from finalized sourceText', async () => {
  const params = makeParams({
    liveModel: 'soniox_sts_v6',
    liveTts: 'soniox-tts-rt-v2',
    simultaneousSpeech: true,
  });
  const harness = createHostHarness(params);
  const fallbackSources: string[] = [];
  let fallbackSignal: AbortSignal | undefined;
  let resolveFallback: ((result: StreamLiveTextTranslationResult) => void) | null =
    null;
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness, {
      canUseGeminiFallback: () => true,
      simultaneousFirstAudioSealMs: 60_000,
      streamTextTranslation: async (streamParams) => {
        fallbackSources.push(streamParams.sourceText ?? '');
        fallbackSignal = streamParams.signal;
        return await new Promise<StreamLiveTextTranslationResult>((resolve) => {
          resolveFallback = resolve;
        });
      },
    })
  );
  try {
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    feedTokens(translator, [
      translationToken('สวัสดีครับ, ไปกินข้าวด้วยกันนะครับ', {
        language: 'th',
      }),
    ]);
    await waitForCondition(
      () => harness.tts.starts.length === 1,
      2_000,
      'simultaneous direct TTS start'
    );
    assert.equal(harness.tts.starts[0]?.textEnd, false);

    feedTokens(translator, [
      translationToken(' โอเค โอเค โอเค', { language: 'th' }),
    ]);
    await waitForCondition(
      () => harness.guardrail.length === 1,
      2_000,
      'mid-stream guardrail event'
    );
    assert.equal(harness.guardrail[0]?.reason, 'repetition_loop');
    assert.equal(
      harness.guardrail[0]?.action,
      'fallback',
      'config-backed mid-stream rescue must emit fallback, never rejected'
    );
    assert.ok(harness.tts.cancelTurns.includes(1));
    assert.equal(harness.completes.length, 0);
    assert.equal(
      fallbackSources.length,
      0,
      'fallback must wait for onTurnDispatched finalized sourceText'
    );
    assert.deepEqual(
      harness.polishOutcomes,
      [],
      'rescued_invalid must not be recorded before fallback commits'
    );

    translator.onCancelPlayback?.(1);
    await flushMicrotasks();
    assert.equal(
      harness.completes.length,
      0,
      'stale scoped cancel during awaiting rescue must not finalize turn'
    );

    translator.onTurnDispatched(makeTask(1, 'Hello okay okay okay'));
    await waitForCondition(
      () => fallbackSources.length === 1,
      2_000,
      'fallback text translation starts after dispatch'
    );
    assert.deepEqual(fallbackSources, ['Hello okay okay okay']);
    assert.equal(fallbackSignal?.aborted, false);

    translator.onCancelPlayback?.(1);
    assert.equal(
      fallbackSignal?.aborted,
      false,
      'scoped cancel while fallback rescue is pending must not abort it'
    );
    assert.equal(harness.completes.length, 0);
    assert.deepEqual(harness.polishOutcomes, []);

    resolveFallback!(makeStreamResult('สวัสดีครับ', { model: 'claude-haiku-5-5' }));
    await waitForCondition(
      () => harness.tts.starts.length === 2,
      3_000,
      'clean fallback TTS start'
    );
    assert.equal(harness.tts.starts[1]?.turnId, 1);
    assert.equal(harness.tts.starts[1]?.initialText, 'สวัสดีครับ');
    assert.equal(harness.tts.starts[1]?.textEnd, true);
    assert.deepEqual(harness.polishOutcomes, [
      { turnId: 1, outcome: 'rescued_invalid' },
    ]);

    harness.tts.starts[1]?.onAudio(makePcmBase64());
    harness.tts.starts[1]?.onDone({ hadError: false, receivedAudio: true });
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'rescued turn completion'
    );
    assert.equal(harness.completes[0]?.empty, false);
    assert.equal(harness.finals.at(-1)?.text, 'สวัสดีครับ');
    assert.equal(harness.cancelledTurnIds.has(1), false);
    assert.equal(
      harness.outputs.some((entry) => entry.text.includes('โอเค โอเค')),
      false
    );
  } finally {
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator mid-stream fallback failure completes empty without recording rescued_invalid', async () => {
  const params = makeParams({
    liveModel: 'soniox_sts_v6',
    liveTts: 'soniox-tts-rt-v2',
    simultaneousSpeech: true,
    textOnly: true,
  });
  const harness = createHostHarness(params);
  const originalWarn = console.warn;
  console.warn = () => {};
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness, {
      canUseGeminiFallback: () => true,
      simultaneousFirstAudioSealMs: 60_000,
      streamTextTranslation: async () => {
        throw new Error('fallback unavailable');
      },
    })
  );
  try {
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    feedTokens(translator, [
      translationToken('สวัสดีครับ, ไปกินข้าวด้วยกันนะครับ', {
        language: 'th',
      }),
    ]);
    feedTokens(translator, [
      translationToken(' โอเค โอเค โอเค', { language: 'th' }),
    ]);
    await waitForCondition(
      () => harness.guardrail.length === 1,
      2_000,
      'mid-stream fallback guardrail event'
    );
    assert.equal(harness.guardrail[0]?.action, 'fallback');
    translator.onTurnDispatched(makeTask(1, 'Hello okay okay okay'));
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'failed rescue completion'
    );
    assert.equal(harness.completes[0]?.empty, true);
    assert.equal(harness.finals.length, 0);
    assert.equal(
      harness.polishOutcomes.some(
        (entry) => entry.outcome === 'rescued_invalid'
      ),
      false,
      'failed fallback must never be recorded as rescued_invalid'
    );
  } finally {
    console.warn = originalWarn;
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator onSttStreamReset rescues mid-stream flagged simultaneous turn from provisional source text', async () => {
  const params = makeParams({
    liveModel: 'soniox_sts_v6',
    liveTts: 'soniox-tts-rt-v2',
    simultaneousSpeech: true,
  });
  const harness = createHostHarness(params);
  const fallbackSources: string[] = [];
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness, {
      canUseGeminiFallback: () => true,
      simultaneousFirstAudioSealMs: 60_000,
      streamTextTranslation: async (streamParams) => {
        fallbackSources.push(streamParams.sourceText ?? '');
        return makeStreamResult('สวัสดีครับ', { model: 'claude-haiku-5-5' });
      },
    })
  );
  try {
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    feedTokens(translator, [
      originalToken('Hello okay okay okay'),
      translationToken('สวัสดีครับ, ไปกินข้าวด้วยกันนะครับ', {
        language: 'th',
      }),
    ]);
    await waitForCondition(
      () => harness.tts.starts.length === 1,
      2_000,
      'mid-stream TTS start before reset'
    );
    feedTokens(translator, [
      translationToken(' โอเค โอเค โอเค', { language: 'th' }),
    ]);
    await waitForCondition(
      () => harness.guardrail.length === 1,
      2_000,
      'mid-stream fallback flag before reset'
    );
    assert.equal(harness.guardrail[0]?.action, 'fallback');

    translator.onSttStreamReset?.('asr_stall');
    await waitForCondition(
      () => fallbackSources.length === 1,
      2_000,
      'fallback starts with provisional source on reset'
    );
    assert.deepEqual(fallbackSources, ['Hello okay okay okay']);
    await waitForCondition(
      () => harness.tts.starts.length === 2,
      2_000,
      'clean fallback TTS starts after reset'
    );
    assert.equal(harness.tts.starts[1]?.initialText, 'สวัสดีครับ');
    assert.equal(harness.tts.starts[1]?.textEnd, true);
    assert.deepEqual(harness.polishOutcomes, [
      { turnId: 1, outcome: 'rescued_invalid' },
    ]);

    harness.tts.starts[1]?.onAudio(makePcmBase64());
    harness.tts.starts[1]?.onDone({ hadError: false, receivedAudio: true });
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'reset-rescued turn completes'
    );
    assert.equal(harness.completes[0]?.empty, false);
    assert.equal(harness.finals.at(-1)?.text, 'สวัสดีครับ');
  } finally {
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator empty-turn polish fallback failure does not record rescued_invalid', async () => {
  const params = makeParams({
    liveModel: 'soniox_gemini_polish',
    liveTts: 'soniox-tts-rt-v2',
    textOnly: true,
  });
  const harness = createHostHarness(params);
  const originalWarn = console.warn;
  console.warn = () => {};
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness, {
      canUseGeminiFallback: () => true,
      streamTextTranslation: async () => {
        throw new Error('fallback unavailable');
      },
    })
  );
  try {
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    translator.onTurnDispatched(makeTask(1, 'Hello there'));
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'empty-turn fallback failure completion'
    );
    assert.equal(harness.completes[0]?.empty, true);
    assert.equal(
      harness.polishOutcomes.some(
        (entry) => entry.outcome === 'rescued_invalid'
      ),
      false,
      'empty-turn fallback failure must not record rescued_invalid'
    );
  } finally {
    console.warn = originalWarn;
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator refused mid-stream TTS start never arms a clause seal timer', async () => {
  const params = makeParams({
    liveModel: 'soniox-direct',
    liveTts: 'soniox-tts-rt-v2',
    simultaneousSpeech: true,
  });
  const harness = createHostHarness(params);
  const originalStart = harness.tts.client.startStream.bind(
    harness.tts.client
  );
  harness.tts.client.startStream = (streamParams) => {
    originalStart(streamParams);
    queueMicrotask(() => {
      streamParams.onDone({ hadError: true, receivedAudio: false });
    });
  };
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness, { simultaneousFirstAudioSealMs: 20 })
  );
  try {
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    feedTokens(translator, [
      translationToken('สวัสดีครับ, ไปกินข้าวด้วยกันนะครับ', {
        language: 'th',
      }),
    ]);
    await waitForCondition(
      () => harness.tts.starts.length === 1,
      2_000,
      'refused stream start'
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(harness.clauseSeals.length, 0);
    assert.deepEqual(harness.tts.finishes, []);
  } finally {
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator detects expanded Thai question endings and clause-final ครับผม for female speakers', async () => {
  const profile: PartnerProfile = {
    register: 'formal',
    politeParticle: 'kha',
    customGlossary: {},
    relationshipPreset: 'elder',
  };
  const params = makeParams({
    liveModel: 'soniox_sts_v6',
    textOnly: true,
    enSpeakerGender: 'female',
    partnerProfile: profile,
  });
  const harness = createHostHarness(params);
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness)
  );
  const cases: Array<{ source: string; output: string; expected: string }> = [
    { source: 'Who?', output: 'ใครครับ?', expected: 'ใครคะ?' },
    { source: 'Are you going?', output: 'ไปหรือครับ?', expected: 'ไปหรือคะ?' },
    { source: 'Why?', output: 'ทำไมครับ?', expected: 'ทำไมคะ?' },
    { source: 'How?', output: 'อย่างไรครับ?', expected: 'อย่างไรคะ?' },
    { source: 'Who?', output: 'ใครครับผม?', expected: 'ใครคะ?' },
    { source: 'I will go.', output: 'ครับผม จะไปค่ะ', expected: 'ค่ะ จะไปค่ะ' },
  ];
  try {
    for (let index = 0; index < cases.length; index += 1) {
      const entry = cases[index]!;
      const turnId = index + 1;
      translator.onInputTranscriptEmitted?.('all', turnId, {
        sourceLang: 'en',
        targetLang: 'th',
      });
      feedTokens(translator, [
        translationToken(entry.output, { language: 'th' }),
      ]);
      translator.onTurnDispatched(makeTask(turnId, entry.source));
      await waitForCondition(
        () => harness.completes.some((item) => item.turnId === turnId),
        2_000,
        `female question register turn ${turnId}`
      );
      assert.equal(
        harness.finals.at(-1)?.text,
        entry.expected,
        `expected ${entry.output} -> ${entry.expected}`
      );
    }
  } finally {
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator Gathering polish splits back-to-back S1/S2 without <end> and never glues translations', async () => {
  const params = makeParams({
    direction: 'auto',
    partnerLang: 'en',
    turnMode: 'auto',
    liveModel: 'soniox_gemini_polish',
    liveTts: 'soniox-tts-rt-v2',
    textOnly: true,
    gatheringMode: true,
  });
  const harness = createHostHarness(params);
  const restoreKey = withEnvValue(
    'GEMINI_API_KEY',
    'test_gathering_speaker_split_key'
  );
  const polishCalls: string[] = [];
  const restoreFetch = withMockFetch(async (_input, init) => {
    const body = typeof init?.body === 'string' ? init.body : '';
    const isSecondSpeaker = body.includes('How much is this');
    polishCalls.push(isSecondSpeaker ? 's2' : 's1');
    const translation = isSecondSpeaker
      ? 'ราคาเท่าไหร่ครับ'
      : 'สวัสดีทุกคนครับ';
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
                    translation,
                  }),
                },
              ],
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  });
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness, {
      canUseGeminiFallback: () => true,
      streamTextTranslation: async () => makeStreamResult('unused'),
    })
  );
  const resolveLaneLangs = (lane?: SonioxLaneId) =>
    lane
      ? harness.host.resolveLangPairForLane(lane) ?? {
          sourceLang: 'en' as const,
          targetLang: 'th' as const,
        }
      : { sourceLang: 'en' as const, targetLang: 'th' as const };
  const router = new SonioxLanguageLaneRouter({
    direction: 'auto',
    partnerLang: 'en',
    turnMode: 'auto',
    splitOnSpeakerChange: true,
    callbacks: {
      onInputTranscript: (_text, turnId, lane) => {
        translator.onInputTranscriptEmitted?.(
          lane ?? 'all',
          turnId,
          resolveLaneLangs(lane)
        );
      },
      onDispatchTurn: (turn, turnId, lane) => {
        translator.onTurnDispatched({
          turn,
          turnId,
          langs: resolveLaneLangs(lane),
          lane,
          cleanedOriginal: turn.text,
          mtInputText: turn.text,
          ...(turn.speaker ? { gatheringSpeakerId: turn.speaker } : {}),
          enqueuedAt: Date.now(),
          sttLagMs: 0,
        });
      },
      onEmptyTurnComplete: () => {},
    },
  });
  try {
    resetGeminiTextCooldownForTesting();
    // S1 has NO translation before S2 starts; S2's embedded translation stream
    // contains the glued S1+S2 Thai text (must be rescued from isolated sourceText).
    translator.handleRawSttMessage?.(
      {
        tokens: [
          originalToken('Hello everyone', { speaker: 'spk1', language: 'en' }),
          originalToken('How much is this?', { speaker: 'spk2', language: 'en' }),
          translationToken(
            'สวัสดีทุกคนครับผมดีใจมากที่ได้พบคุณทุกคนในวันนี้',
            { language: 'th', source_language: 'en' }
          ),
          translationToken(
            'ราคาของสิ่งนี้เท่าไหร่ครับรบกวนช่วยบอกให้หน่อยนะครับ',
            { language: 'th', source_language: 'en' }
          ),
          { text: '<end>', is_final: true },
        ],
      },
      (msg) => router.pushMessage(msg)
    );
    await waitForCondition(
      () => harness.completes.length >= 2,
      3_000,
      'two Gathering speaker-split turns complete'
    );
    assert.equal(harness.completes.length, 2);
    assert.equal(harness.completes.every((entry) => entry.empty === false), true);
    const finalByTurn = new Map(
      harness.finals.map((entry) => [entry.turnId, entry.text])
    );
    const turnIds = Array.from(finalByTurn.keys()).sort((a, b) => a - b);
    assert.equal(turnIds.length, 2);
    assert.equal(finalByTurn.get(turnIds[0]!), 'สวัสดีทุกคนครับ');
    assert.equal(finalByTurn.get(turnIds[1]!), 'ราคาเท่าไหร่ครับ');
    for (const text of finalByTurn.values()) {
      assert.equal(text.includes('ผมดีใจ'), false);
      assert.equal(text.includes('ราคาของ'), false);
    }
    assert.ok(polishCalls.includes('s1'), 'S1 must be polished from sourceText');
    assert.ok(polishCalls.includes('s2'), 'S2 must be polished from sourceText');
    assert.ok(
      harness.replaces.some(
        (entry) =>
          entry.turnId === turnIds[1] && entry.text === 'ราคาเท่าไหร่ครับ'
      ),
      'S2 streamed glued caption must be replaced with S2-only translation'
    );
  } finally {
    router.dispose();
    restoreFetch();
    restoreKey();
    resetGeminiTextCooldownForTesting();
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator Gathering polish speaker-split never sheds polish for lag or trivial backchannels', async () => {
  const params = makeParams({
    direction: 'auto',
    partnerLang: 'en',
    turnMode: 'auto',
    liveModel: 'soniox_gemini_polish',
    liveTts: 'soniox-tts-rt-v2',
    textOnly: true,
    gatheringMode: true,
  });
  const harness = createHostHarness(params);
  harness.setSttLagMs(5_000);
  const restoreKey = withEnvValue(
    'GEMINI_API_KEY',
    'test_gathering_speaker_split_no_shed_key'
  );
  let polishCalls = 0;
  const restoreFetch = withMockFetch(async () => {
    polishCalls += 1;
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    status: 'translated',
                    source_lang: 'th',
                    target_lang: 'en',
                    translation: 'Certainly, that works.',
                  }),
                },
              ],
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  });
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness, {
      canUseGeminiFallback: () => true,
      streamTextTranslation: async () => makeStreamResult('unused'),
    })
  );
  try {
    resetGeminiTextCooldownForTesting();
    translator.onInputTranscriptEmitted?.('th', 1, {
      sourceLang: 'th',
      targetLang: 'en',
    });
    feedTokens(translator, [
      translationToken('Yes.', { language: 'en', source_language: 'th' }),
    ]);
    translator.onTurnDispatched({
      ...makeTask(
        1,
        'ได้เลย',
        { sourceLang: 'th', targetLang: 'en' },
        'th'
      ),
      turn: { text: 'ได้เลย', reason: 'speaker_change' },
      gatheringSpeakerId: 'spk1',
    });
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'speaker-split polish completion'
    );
    assert.equal(polishCalls, 1);
    assert.equal(harness.finals.at(-1)?.text, 'Certainly, that works.');
    assert.equal(harness.completes[0]?.empty, false);
  } finally {
    restoreFetch();
    restoreKey();
    resetGeminiTextCooldownForTesting();
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator Gathering polish falls back to isolated sourceText when Gemini polish fails on glued cross-speaker translation', async () => {
  const params = makeParams({
    direction: 'auto',
    partnerLang: 'en',
    turnMode: 'auto',
    liveModel: 'soniox_gemini_polish',
    liveTts: 'soniox-tts-rt-v2',
    textOnly: true,
    gatheringMode: true,
  });
  const harness = createHostHarness(params);
  const restoreKey = withEnvValue(
    'GEMINI_API_KEY',
    'test_gathering_speaker_split_fallback_key'
  );
  const restoreFetch = withMockFetch(async () => {
    throw new Error('Primary translation request timed out.');
  });
  const originalWarn = console.warn;
  console.warn = () => {};
  const fallbackSources: string[] = [];
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness, {
      canUseGeminiFallback: () => true,
      streamTextTranslation: async (streamParams) => {
        const source = streamParams.sourceText ?? '';
        fallbackSources.push(source);
        return makeStreamResult(
          source.includes('How much is this')
            ? 'ราคาเท่าไหร่ครับ'
            : 'สวัสดีทุกคนครับ'
        );
      },
    })
  );
  const resolveLaneLangs = (lane?: SonioxLaneId) =>
    lane
      ? harness.host.resolveLangPairForLane(lane) ?? {
          sourceLang: 'en' as const,
          targetLang: 'th' as const,
        }
      : { sourceLang: 'en' as const, targetLang: 'th' as const };
  const router = new SonioxLanguageLaneRouter({
    direction: 'auto',
    partnerLang: 'en',
    turnMode: 'auto',
    splitOnSpeakerChange: true,
    callbacks: {
      onInputTranscript: (_text, turnId, lane) => {
        translator.onInputTranscriptEmitted?.(
          lane ?? 'all',
          turnId,
          resolveLaneLangs(lane)
        );
      },
      onDispatchTurn: (turn, turnId, lane) => {
        translator.onTurnDispatched({
          turn,
          turnId,
          langs: resolveLaneLangs(lane),
          lane,
          cleanedOriginal: turn.text,
          mtInputText: turn.text,
          ...(turn.speaker ? { gatheringSpeakerId: turn.speaker } : {}),
          enqueuedAt: Date.now(),
          sttLagMs: 0,
        });
      },
      onEmptyTurnComplete: () => {},
    },
  });
  try {
    resetGeminiTextCooldownForTesting();
    translator.handleRawSttMessage?.(
      {
        tokens: [
          originalToken('Hello everyone', { speaker: 'spk1', language: 'en' }),
          originalToken('How much is this?', { speaker: 'spk2', language: 'en' }),
          translationToken(
            'สวัสดีทุกคนครับผมดีใจมากที่ได้พบคุณทุกคนในวันนี้',
            { language: 'th', source_language: 'en' }
          ),
          translationToken(
            'ราคาของสิ่งนี้เท่าไหร่ครับรบกวนช่วยบอกให้หน่อยนะครับ',
            { language: 'th', source_language: 'en' }
          ),
          { text: '<end>', is_final: true },
        ],
      },
      (msg) => router.pushMessage(msg)
    );
    await waitForCondition(
      () => harness.completes.length >= 2,
      3_000,
      'two Gathering fallback turns complete'
    );
    const finalByTurn = new Map(
      harness.finals.map((entry) => [entry.turnId, entry.text])
    );
    const turnIds = Array.from(finalByTurn.keys()).sort((a, b) => a - b);
    assert.equal(turnIds.length, 2);
    assert.equal(finalByTurn.get(turnIds[0]!), 'สวัสดีทุกคนครับ');
    assert.equal(finalByTurn.get(turnIds[1]!), 'ราคาเท่าไหร่ครับ');
    assert.deepEqual(
      fallbackSources.slice().sort(),
      ['Hello everyone', 'How much is this?'].sort()
    );
  } finally {
    console.warn = originalWarn;
    router.dispose();
    restoreFetch();
    restoreKey();
    resetGeminiTextCooldownForTesting();
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator onTurnDropped stops turnProgress for empty/discarded turns and onSttStreamReset settles never-dispatched stale state', () => {
  const params = makeParams({
    liveModel: 'soniox-direct',
    liveTts: 'soniox-tts-rt-v2',
    textOnly: true,
  });
  const harness = createHostHarness(params);
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness)
  );
  try {
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    translator.onInputTranscriptEmitted?.('all', 2, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    harness.progress.length = 0;
    translator.emitTurnProgressTick();
    assert.deepEqual(harness.progress, [1, 2]);

    // Empty/discarded turn completion invokes onTurnDropped(lane, turnId), removing
    // the orphaned turnState so heartbeats stop for that turn.
    translator.onTurnDropped?.('all', 1);
    harness.progress.length = 0;
    translator.emitTurnProgressTick();
    assert.deepEqual(harness.progress, [2]);

    // A socket swap must settle/remove never-dispatched turnStates as well.
    translator.onSttStreamReset?.('periodic-session-refresh');
    harness.progress.length = 0;
    translator.emitTurnProgressTick();
    assert.deepEqual(harness.progress, []);
    assert.deepEqual(harness.completes, [{ turnId: 2, empty: true }]);
  } finally {
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator Gathering simultaneous polish rescue unmarks cancelled audio, resets ttsStarted, and speaks polished text', async () => {
  const params = makeParams({
    direction: 'en-to-th',
    partnerLang: 'en',
    turnMode: 'auto',
    liveModel: 'soniox_gemini_polish',
    liveTts: 'soniox-tts-rt-v2',
    simultaneousSpeech: true,
    gatheringMode: true,
    textOnly: false,
  });
  const harness = createHostHarness(params);
  const restoreKey = withEnvValue(
    'GEMINI_API_KEY',
    'test_gathering_polish_rescue_voice_key'
  );
  const restoreFetch = withMockFetch(async () =>
    new Response(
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
                    translation: 'สวัสดีครับ',
                  }),
                },
              ],
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )
  );
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness, {
      canUseGeminiFallback: () => true,
      trailingSettleMs: 15,
      maxSettleMs: 80,
      streamTextTranslation: async () => makeStreamResult('unused'),
    })
  );
  try {
    resetGeminiTextCooldownForTesting();
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    feedTokens(translator, [
      translationToken(
        'สวัสดีทุกคนครับผมดีใจมากที่ได้พบคุณทุกคนในวันนี้,',
        { language: 'th', source_language: 'en' }
      ),
    ]);
    await waitForCondition(
      () => harness.tts.starts.length === 1,
      2_000,
      'mid-turn simultaneous TTS start'
    );
    const corruptedStart = harness.tts.starts[0]!;
    assert.equal(corruptedStart.turnId, 1);

    translator.onTurnDispatched(makeTask(1, 'Hello everyone'));
    await waitForCondition(
      () => harness.tts.starts.length === 2,
      3_000,
      'rescued polished TTS start'
    );
    assert.equal(harness.markCancelledCalls.includes(1), true);
    assert.equal(harness.unmarkCancelledCalls.includes(1), true);
    assert.equal(harness.cancelledTurnIds.has(1), false);
    const rescuedStart = harness.tts.starts[1]!;
    assert.equal(rescuedStart.turnId, 1);
    assert.equal(rescuedStart.initialText, 'สวัสดีครับ');
    assert.ok(
      harness.replaces.some(
        (entry) => entry.turnId === 1 && entry.text === 'สวัสดีครับ'
      )
    );

    rescuedStart.onAudio(makePcmBase64());
    rescuedStart.onDone({ hadError: false, receivedAudio: true });
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'rescued polished completion'
    );
    assert.equal(harness.completes[0]?.empty, false);
    assert.equal(harness.finals.at(-1)?.text, 'สวัสดีครับ');
    assert.ok(
      harness.polishOutcomes.some(
        (entry) => entry.turnId === 1 && entry.outcome === 'rescued_guardrail'
      )
    );
  } finally {
    restoreFetch();
    restoreKey();
    resetGeminiTextCooldownForTesting();
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator onSttStreamReset finishes mid-utterance Simultaneous TTS once and clears zombie turn state', async () => {
  const params = makeParams({
    liveModel: 'soniox-direct',
    liveTts: 'soniox-tts-rt-v2',
    simultaneousSpeech: true,
  });
  const harness = createHostHarness(params);
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness, {
      trailingSettleMs: 15,
      maxSettleMs: 80,
      simultaneousFirstAudioSealMs: 10_000,
    })
  );
  try {
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    feedTokens(translator, [
      translationToken('สวัสดีครับ, ไปกินข้าวด้วยกันนะครับ', {
        language: 'th',
      }),
    ]);
    await waitForCondition(
      () => harness.tts.starts.length === 1,
      2_000,
      'mid-turn simultaneous TTS start'
    );
    const start = harness.tts.starts[0]!;
    assert.equal(start.turnId, 1);
    assert.equal(start.textEnd, false);
    start.onAudio(makePcmBase64());
    assert.equal(harness.host.audioSequencer.speakingTurnId, 1);

    translator.onSttStreamReset?.('asr_stall');
    assert.deepEqual(harness.tts.finishes, [1]);
    assert.equal(harness.tts.cancelTurns.includes(1), false);
    assert.ok(harness.outputs.some((entry) => entry.turnId === 1));

    start.onDone({ hadError: false, receivedAudio: true });
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'mid-turn simultaneous turn complete after reset'
    );
    assert.equal(harness.completes[0]?.turnId, 1);
    assert.equal(harness.completes[0]?.empty, false);
    assert.equal(harness.finals.at(-1)?.turnId, 1);
    harness.progress.length = 0;
    translator.emitTurnProgressTick();
    assert.deepEqual(harness.progress, []);
  } finally {
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator Auto-Live EN->TH trivial backchannel skips polish with fast Thai register fix while glossary/corrections/manual still polish', async () => {
  const restoreKey = withEnvValue('GEMINI_API_KEY', 'test_polish_skip_auto_key');
  let polishFetchCalls = 0;
  const restoreFetch = withMockFetch(async () => {
    polishFetchCalls += 1;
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
                    translation: 'โอเคครับ',
                  }),
                },
              ],
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  });
  const baseProfile: PartnerProfile = {
    register: 'formal',
    politeParticle: 'kha',
    customGlossary: {},
    relationshipPreset: 'elder',
  };
  const runCase = async (params: {
    label: string;
    overrides?: Partial<SonioxLiveSessionParams>;
    sourceText?: string;
    directThai?: string;
  }): Promise<{
    polishCalls: number;
    outcome: string | undefined;
    finalText: string | undefined;
    liveOutput: string;
    empty: boolean | undefined;
  }> => {
    const callsBefore = polishFetchCalls;
    const harness = createHostHarness(
      makeParams({
        liveModel: 'soniox_gemini_polish',
        liveTts: 'soniox-tts-rt-v2',
        direction: 'en-to-th',
        partnerLang: 'en',
        turnMode: 'auto',
        textOnly: true,
        enSpeakerGender: 'male',
        partnerProfile: baseProfile,
        ...params.overrides,
      })
    );
    const translator = createSonioxDirectTurnTranslator(
      harness.host,
      makeOptions(harness, {
        canUseGeminiFallback: () => true,
      })
    );
    try {
      resetGeminiTextCooldownForTesting();
      translator.onInputTranscriptEmitted?.('all', 1, {
        sourceLang: 'en',
        targetLang: 'th',
      });
      feedTokens(translator, [
        translationToken(params.directThai ?? 'โอเคค่ะ', { language: 'th' }),
      ]);
      const liveOutput = harness.outputs.map((entry) => entry.text).join('');
      translator.onTurnDispatched(makeTask(1, params.sourceText ?? 'Okay'));
      await waitForCondition(
        () => harness.completes.length === 1,
        2_500,
        `${params.label} completion`
      );
      return {
        polishCalls: polishFetchCalls - callsBefore,
        outcome: harness.polishOutcomes.at(-1)?.outcome,
        finalText: harness.finals.at(-1)?.text,
        liveOutput,
        empty: harness.completes[0]?.empty,
      };
    } finally {
      translator.dispose();
    }
  };

  try {
    const autoSkip = await runCase({ label: 'auto trivial skip' });
    assert.equal(autoSkip.polishCalls, 0);
    assert.equal(autoSkip.outcome, 'skipped_trivial');
    assert.equal(autoSkip.liveOutput, 'โอเคครับ');
    assert.equal(autoSkip.finalText, 'โอเคครับ');
    assert.equal(autoSkip.empty, false);

    const glossary = await runCase({
      label: 'custom glossary match',
      overrides: {
        partnerProfile: {
          ...baseProfile,
          customGlossary: { Okay: 'โอเค' },
        },
      },
    });
    assert.equal(glossary.polishCalls, 1);
    assert.equal(glossary.outcome, 'polished');
    assert.equal(glossary.finalText, 'โอเคครับ');

    const sessionGlossary = await runCase({
      label: 'session glossary match',
      overrides: { sessionGlossary: 'Okay, Hello' },
    });
    assert.equal(sessionGlossary.polishCalls, 1);
    assert.equal(sessionGlossary.outcome, 'polished');

    const correction = await runCase({
      label: 'speaker memory correction match',
      overrides: {
        speakerMemory: {
          vocabulary: [],
          corrections: [
            { id: 'corr-1', heard: 'Okay', meant: 'OK', lang: 'en' },
          ],
        },
      },
    });
    assert.equal(correction.polishCalls, 1);
    assert.equal(correction.outcome, 'polished');

    const manual = await runCase({
      label: 'manual mode target Thai',
      overrides: { turnMode: 'manual' },
    });
    assert.equal(manual.polishCalls, 1);
    assert.equal(manual.outcome, 'polished');
    assert.equal(manual.finalText, 'โอเคครับ');
  } finally {
    resetGeminiTextCooldownForTesting();
    restoreFetch();
    restoreKey();
  }
});

test('sonioxDirectTurnTranslator slow Turn A polish blocks fast skipped Turn B audio behind the lane first-audio barrier', async () => {
  const restoreKey = withEnvValue(
    'GEMINI_API_KEY',
    'test_polish_lane_barrier_key'
  );
  resetGeminiTextCooldownForTesting();
  const deferredPolish: { resolve: ((response: Response) => void) | null } = {
    resolve: null,
  };
  let polishFetchCalls = 0;
  const restoreFetch = withMockFetch(async () => {
    polishFetchCalls += 1;
    return await new Promise<Response>((resolve) => {
      deferredPolish.resolve = resolve;
    });
  });
  const profile: PartnerProfile = {
    register: 'formal',
    politeParticle: 'kha',
    customGlossary: {},
    relationshipPreset: 'elder',
  };
  const harness = createHostHarness(
    makeParams({
      liveModel: 'soniox_gemini_polish',
      liveTts: 'soniox-tts-rt-v2',
      direction: 'en-to-th',
      partnerLang: 'en',
      turnMode: 'auto',
      textOnly: false,
      enSpeakerGender: 'male',
      partnerProfile: profile,
    })
  );
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness, {
      canUseGeminiFallback: () => true,
      trailingSettleMs: 15,
      maxSettleMs: 80,
      waitAfterEndMs: 15,
    })
  );
  try {
    // Turn A enters slow Gemini polish (non-trivial source).
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    feedTokens(translator, [
      translationToken('กรุณาบอกฉันว่าวันนี้คุณเป็นอย่างไรบ้างครับ', {
        language: 'th',
      }),
    ]);
    translator.onTurnDispatched(
      makeTask(1, 'Please tell me how your day is going')
    );
    await waitForCondition(
      () => polishFetchCalls === 1 && deferredPolish.resolve !== null,
      2_000,
      'Turn A polish fetch pending'
    );
    assert.equal(harness.tts.starts.length, 0);
    assert.ok(
      harness.laneBarrierReservations.includes('th'),
      'Turn A must reserve the lane barrier before awaiting polish'
    );

    // Turn B is a fast skipped backchannel that starts Soniox TTS immediately.
    translator.onInputTranscriptEmitted?.('all', 2, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    feedTokens(translator, [
      translationToken('โอเคค่ะ', { language: 'th' }),
    ]);
    translator.onTurnDispatched(makeTask(2, 'Okay'));
    await waitForCondition(
      () =>
        harness.tts.starts.some((start) => start.turnId === 2) &&
        harness.completes.length === 0,
      2_000,
      'Turn B skipped TTS start while Turn A still polishing'
    );
    assert.equal(polishFetchCalls, 1, 'Turn B must skip polish');
    const turnBStart = harness.tts.starts.find((start) => start.turnId === 2);
    assert.ok(turnBStart);
    assert.equal(turnBStart.initialText, 'โอเคครับ');

    const turnBChunk = makePcmBase64(480, 0x22);
    turnBStart.onAudio(turnBChunk);
    turnBStart.onDone({ hadError: false, receivedAudio: true });
    await flushMicrotasks();
    assert.equal(
      harness.emittedAudio.length,
      0,
      'Turn B audio must stay buffered until Turn A lane barrier resolves'
    );
    assert.equal(
      harness.completes.length,
      0,
      'Turn B finalize must wait for buffered audio to flush'
    );

    // Complete Turn A polish and speak Turn A; then Turn B flushes in order.
    const pendingPolish = deferredPolish.resolve;
    assert.ok(pendingPolish);
    pendingPolish(
      new Response(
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
                      translation: 'กรุณาบอกฉันว่าวันนี้คุณเป็นอย่างไรบ้างครับ',
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    await waitForCondition(
      () => harness.tts.starts.some((start) => start.turnId === 1),
      2_000,
      'Turn A TTS start after polish'
    );
    const turnAStart = harness.tts.starts.find((start) => start.turnId === 1);
    assert.ok(turnAStart);
    const turnAChunk = makePcmBase64(480, 0x11);
    turnAStart.onAudio(turnAChunk);
    turnAStart.onDone({ hadError: false, receivedAudio: true });
    await waitForCondition(
      () => harness.completes.some((entry) => entry.turnId === 2),
      2_000,
      'Turn B completion after Turn A barrier flush'
    );
    assert.deepEqual(
      harness.emittedAudio.map((entry) => entry.turnId),
      [1, 2],
      'Turn A audio must be sequenced strictly before Turn B'
    );
    assert.equal(harness.emittedAudio[0]?.chunk, turnAChunk);
    assert.equal(harness.emittedAudio[1]?.chunk, turnBChunk);
    assert.deepEqual(
      harness.completes.map((entry) => entry.turnId),
      [1, 2]
    );
  } finally {
    resetGeminiTextCooldownForTesting();
    restoreFetch();
    restoreKey();
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator unscoped onCancelPlayback aborts in-flight fallback text translation', async () => {
  const params = makeParams({
    liveModel: 'soniox-direct',
    liveTts: 'soniox-tts-rt-v2',
  });
  const harness = createHostHarness(params);
  const pending: Array<{
    signal: AbortSignal | undefined;
    resolve: (result: StreamLiveTextTranslationResult) => void;
  }> = [];
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness, {
      canUseGeminiFallback: () => true,
      waitAfterEndMs: 5,
      streamTextTranslation: async (streamParams) =>
        new Promise<StreamLiveTextTranslationResult>((resolve) => {
          pending.push({ signal: streamParams.signal, resolve });
        }),
    })
  );
  try {
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    translator.onTurnDispatched(makeTask(1, 'Hello there'));
    await waitForCondition(
      () => pending.length === 1,
      2_000,
      'fallback text translation pending'
    );
    const fallback = pending[0]!;
    assert.equal(fallback.signal?.aborted, false);

    translator.onCancelPlayback?.();
    assert.equal(fallback.signal?.aborted, true);
    fallback.resolve(makeStreamResult('สวัสดีครับ'));
    await flushMicrotasks();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(harness.outputs.length, 0);
    assert.equal(harness.completes.length, 0);
    assert.equal(harness.tts.starts.length, 0);
  } finally {
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator polish mode forwards knownTerms to polishRegisterTranslation so valid copy-through terms pass the live output gate', async () => {
  const params = makeParams({
    liveModel: 'soniox_gemini_polish',
    liveTts: 'soniox-tts-rt-v2',
    textOnly: true,
  });
  const harness = createHostHarness(params);
  harness.setKnownCopyThroughTerms(['Grab']);
  const restoreKey = withEnvValue(
    'GEMINI_API_KEY',
    'test_polish_known_terms_key'
  );
  let polishFetchCalls = 0;
  const restoreFetch = withMockFetch(async () => {
    polishFetchCalls += 1;
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    status: 'translated',
                    source_lang: 'th',
                    target_lang: 'th',
                    translation: 'Grab',
                  }),
                },
              ],
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  });
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness, {
      canUseGeminiFallback: () => true,
      streamTextTranslation: async () => makeStreamResult('unused'),
    })
  );
  try {
    resetGeminiTextCooldownForTesting();
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'th',
      targetLang: 'th',
    });
    feedTokens(translator, [
      translationToken('ไปรับ Grab', {
        language: 'th',
        source_language: 'th',
      }),
    ]);
    translator.onTurnDispatched(
      makeTask(1, 'ไป Grab', { sourceLang: 'th', targetLang: 'th' })
    );
    await waitForCondition(
      () => harness.completes.length === 1,
      2_500,
      'knownTerms polish completion'
    );
    assert.equal(polishFetchCalls, 1);
    assert.deepEqual(harness.polishOutcomes, [
      { turnId: 1, outcome: 'polished' },
    ]);
    assert.equal(harness.finals.at(-1)?.text, 'Grab');
    assert.ok(
      harness.replaces.some(
        (entry) => entry.turnId === 1 && entry.text === 'Grab'
      ),
      'polished copy-through term must replace the direct caption'
    );
    assert.equal(harness.guardrail.length, 0);
    assert.equal(harness.completes[0]?.empty, false);
    assert.equal(harness.telemetry[0]?.patch.mtUsedFallback, true);
  } finally {
    restoreFetch();
    restoreKey();
    resetGeminiTextCooldownForTesting();
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator direct fast mode forwards knownTerms to final live validation so 4-char glossary names survive EN->TH', async () => {
  const params = makeParams({
    liveModel: 'soniox_sts_v6',
    liveTts: 'soniox-tts-rt-v2',
    textOnly: true,
  });
  const harness = createHostHarness(params);
  harness.setKnownCopyThroughTerms(['Sten']);
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness, {
      canUseGeminiFallback: () => false,
    })
  );
  try {
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    feedTokens(translator, [
      translationToken('Sten', {
        language: 'th',
        source_language: 'en',
      }),
    ]);
    translator.onTurnDispatched(
      makeTask(1, 'Call Sten', { sourceLang: 'en', targetLang: 'th' })
    );
    await waitForCondition(
      () => harness.completes.length === 1,
      2_500,
      'direct knownTerms completion'
    );
    assert.equal(harness.guardrail.length, 0);
    assert.equal(harness.finals.at(-1)?.text, 'Sten');
    assert.equal(harness.completes[0]?.empty, false);
  } finally {
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator bounded mid-stream rescue settles when <end> never arrives and fast coordinator becomes idle', async () => {
  const params = makeParams({
    liveModel: 'soniox_sts_v6',
    liveTts: 'soniox-tts-rt-v2',
    simultaneousSpeech: true,
  });
  const harness = createHostHarness(params);
  const hostEvents: string[] = [];
  const fallbackSources: string[] = [];
  const trackedHost: LiveTranslatorHost = {
    ...harness.host,
    noteSttRepetitionLoop: (lane, turnId) => {
      hostEvents.push(`loop:${lane}:${turnId}`);
    },
    requestSttFinalizeForLoop: (lane, turnId) => {
      hostEvents.push(`finalize:${lane}:${turnId}`);
    },
  };
  const translator = createSonioxDirectTurnTranslator(
    trackedHost,
    makeOptions(harness, {
      canUseGeminiFallback: () => true,
      simultaneousFirstAudioSealMs: 60_000,
      midStreamRescueWaitMs: 100,
      streamTextTranslation: async (streamParams) => {
        fallbackSources.push(streamParams.sourceText ?? '');
        return makeStreamResult('สวัสดีครับ', { model: 'claude-haiku-5-5' });
      },
    })
  );
  try {
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    feedTokens(translator, [
      originalToken('Hello okay okay okay'),
      translationToken('สวัสดีครับ, ไปกินข้าวด้วยกันนะครับ', {
        language: 'th',
      }),
    ]);
    await waitForCondition(
      () => harness.tts.starts.length === 1,
      2_000,
      'simultaneous TTS start before bounded rescue'
    );
    feedTokens(translator, [
      translationToken(' โอเค โอเค โอเค', { language: 'th' }),
    ]);
    await waitForCondition(
      () => harness.guardrail.length === 1,
      2_000,
      'mid-stream guardrail event before bounded rescue'
    );
    assert.equal(harness.guardrail[0]?.reason, 'repetition_loop');
    assert.equal(harness.guardrail[0]?.action, 'fallback');
    assert.deepEqual(hostEvents, ['loop:all:1', 'finalize:all:1']);
    assert.equal(translator.isFastCoordinatorIdle(), true);
    assert.deepEqual(fallbackSources, []);

    // Wave 2 audit regression: async onDone from the cancelled TTS stream and
    // a scoped cancelPlayback for the flagged turn must NOT kill midStreamRescueTimer.
    harness.tts.starts[0]?.onDone({ hadError: false, receivedAudio: false });
    translator.onCancelPlayback(1);

    await waitForCondition(
      () => fallbackSources.length === 1,
      2_000,
      'bounded rescue fires from delooped provisional source'
    );
    assert.deepEqual(fallbackSources, ['Hello']);
    await waitForCondition(
      () => harness.tts.starts.length === 2,
      2_000,
      'rescued fallback TTS start'
    );
    assert.equal(harness.tts.starts[1]?.initialText, 'สวัสดีครับ');
    harness.tts.starts[1]?.onAudio(makePcmBase64());
    harness.tts.starts[1]?.onDone({ hadError: false, receivedAudio: true });
    await waitForCondition(
      () => harness.completes.length === 1,
      2_000,
      'bounded rescue turn completion'
    );
    assert.equal(harness.completes[0]?.empty, false);
    assert.equal(harness.finals.at(-1)?.text, 'สวัสดีครับ');
    assert.equal(translator.isFastCoordinatorIdle(), true);
  } finally {
    translator.dispose();
  }
});

test('sonioxDirectTurnTranslator simultaneous opening 2x duplicate holds TTS and releases on distinct continuation or rejects on 3rd repeat with zero audio', async () => {
  for (const opening of [
    'แบบว่า แบบว่า',
    'แบบว่าแบบว่า',
    'like, like',
    'โอเค โอเค',
  ]) {
    const params = makeParams({
      liveModel: 'soniox_sts_v6',
      liveTts: 'soniox-tts-rt-v2',
      simultaneousSpeech: true,
      devConfig: { simultaneousMinStartChars: 2 },
    });
    const harness = createHostHarness(params);
    const translator = createSonioxDirectTurnTranslator(
      harness.host,
      makeOptions(harness, { canUseGeminiFallback: () => false })
    );
    try {
      translator.onInputTranscriptEmitted?.('all', 1, {
        sourceLang: 'en',
        targetLang: 'th',
      });
      feedTokens(translator, [translationToken(opening, { language: 'th' })]);
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(
        harness.tts.starts.length,
        0,
        `${opening} must hold simultaneous TTS start`
      );
    } finally {
      translator.dispose();
    }
  }

  const continuationParams = makeParams({
    liveModel: 'soniox_sts_v6',
    liveTts: 'soniox-tts-rt-v2',
    simultaneousSpeech: true,
    devConfig: { simultaneousMinStartChars: 2 },
  });
  const continuationHarness = createHostHarness(continuationParams);
  const continuationTranslator = createSonioxDirectTurnTranslator(
    continuationHarness.host,
    makeOptions(continuationHarness, {
      canUseGeminiFallback: () => false,
      simultaneousFirstAudioSealMs: 60_000,
    })
  );
  try {
    continuationTranslator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    feedTokens(continuationTranslator, [
      translationToken('แบบว่า แบบว่า', { language: 'th' }),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(continuationHarness.tts.starts.length, 0);
    feedTokens(continuationTranslator, [
      translationToken(' มาก', { language: 'th' }),
    ]);
    await waitForCondition(
      () => continuationHarness.tts.starts.length === 1,
      1_000,
      'TTS starts on distinct continuation after 2x duplicate hold'
    );
    assert.equal(continuationHarness.tts.starts[0]?.textEnd, false);
  } finally {
    continuationTranslator.dispose();
  }

  const repeatParams = makeParams({
    liveModel: 'soniox_sts_v6',
    liveTts: 'soniox-tts-rt-v2',
    simultaneousSpeech: true,
    devConfig: { simultaneousMinStartChars: 2 },
  });
  const repeatHarness = createHostHarness(repeatParams);
  const repeatTranslator = createSonioxDirectTurnTranslator(
    repeatHarness.host,
    makeOptions(repeatHarness, {
      canUseGeminiFallback: () => false,
      simultaneousFirstAudioSealMs: 60_000,
    })
  );
  try {
    repeatTranslator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    feedTokens(repeatTranslator, [
      translationToken('แบบว่า แบบว่า', { language: 'th' }),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(repeatHarness.tts.starts.length, 0);
    feedTokens(repeatTranslator, [
      translationToken(' แบบว่า', { language: 'th' }),
    ]);
    await waitForCondition(
      () => repeatHarness.completes.length === 1,
      1_000,
      '3rd repeat rejection completion'
    );
    assert.equal(repeatHarness.tts.starts.length, 0);
    assert.equal(repeatHarness.emittedAudio.length, 0);
    assert.equal(repeatHarness.completes[0]?.empty, true);
    assert.ok(
      repeatHarness.guardrail.some(
        (event) =>
          event.reason === 'repetition_loop' && event.action === 'rejected'
      )
    );
  } finally {
    repeatTranslator.dispose();
  }

  // Wave 2 audit regression: non-trailing duplicates (distinct continuation
  // already present in the opening chunk) must start TTS immediately with 0ms hold.
  for (const normalOpening of [
    'This is very very good, let us go.',
    'ทีละทีละ ครับ',
  ]) {
    const isThai = normalOpening.includes('ครับ');
    const normalParams = makeParams({
      direction: isThai ? 'en-to-th' : 'th-to-en',
      liveModel: 'soniox_sts_v6',
      liveTts: 'soniox-tts-rt-v2',
      simultaneousSpeech: true,
      devConfig: { simultaneousMinStartChars: 2 },
    });
    const normalHarness = createHostHarness(normalParams);
    const normalTranslator = createSonioxDirectTurnTranslator(
      normalHarness.host,
      makeOptions(normalHarness, {
        canUseGeminiFallback: () => false,
        simultaneousFirstAudioSealMs: 60_000,
      })
    );
    try {
      normalTranslator.onInputTranscriptEmitted?.('all', 1, {
        sourceLang: isThai ? 'en' : 'th',
        targetLang: isThai ? 'th' : 'en',
      });
      feedTokens(normalTranslator, [
        translationToken(normalOpening, {
          language: isThai ? 'th' : 'en',
          source_language: isThai ? 'en' : 'th',
        }),
      ]);
      await waitForCondition(
        () => normalHarness.tts.starts.length === 1,
        1_000,
        `${normalOpening} starts TTS without duplicate hold`
      );
    } finally {
      normalTranslator.dispose();
    }
  }
});

test('sonioxDirectTurnTranslator continuation clause #2+ seals on first-audio stall and open clauses seal on continuation idle', async () => {
  const params = makeParams({
    liveModel: 'soniox-direct',
    liveTts: 'soniox-tts-rt-v2',
    simultaneousSpeech: true,
  });
  const harness = createHostHarness(params);
  const translator = createSonioxDirectTurnTranslator(
    harness.host,
    makeOptions(harness, {
      simultaneousFirstAudioSealMs: 20,
      simultaneousContinuationIdleSealMs: 5_000,
    })
  );
  try {
    translator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    feedTokens(translator, [
      translationToken('สวัสดีครับ, ', { language: 'th' }),
    ]);
    await waitForCondition(
      () => harness.tts.starts.length === 1,
      1_000,
      'clause 1 TTS start'
    );
    await waitForCondition(
      () => harness.clauseSeals.length === 1,
      1_000,
      'clause 1 first-audio seal'
    );
    feedTokens(translator, [
      translationToken('ไปกินข้าวด้วยกันนะครับ, ', { language: 'th' }),
    ]);
    harness.tts.starts[0]?.onDone({ hadError: false, receivedAudio: true });
    await waitForCondition(
      () => harness.tts.starts.length === 2,
      1_000,
      'clause 2 continuation stream start'
    );
    assert.equal(harness.tts.starts[1]?.textEnd, false);
    await waitForCondition(
      () => harness.clauseSeals.length === 2,
      1_000,
      'clause 2 first-audio stall seal'
    );
    assert.deepEqual(harness.clauseSeals, [1, 1]);
    assert.deepEqual(harness.tts.finishes, [1, 1]);
  } finally {
    translator.dispose();
  }

  const idleParams = makeParams({
    liveModel: 'soniox-direct',
    liveTts: 'soniox-tts-rt-v2',
    simultaneousSpeech: true,
    devConfig: { simultaneousMinStartChars: 2 },
  });
  const idleHarness = createHostHarness(idleParams);
  const idleTranslator = createSonioxDirectTurnTranslator(
    idleHarness.host,
    makeOptions(idleHarness, {
      simultaneousFirstAudioSealMs: 5_000,
      simultaneousContinuationIdleSealMs: 40,
    })
  );
  try {
    idleTranslator.onInputTranscriptEmitted?.('all', 1, {
      sourceLang: 'en',
      targetLang: 'th',
    });
    feedTokens(idleTranslator, [
      translationToken('สวัสดีครับ ไป', { language: 'th' }),
    ]);
    await waitForCondition(
      () => idleHarness.tts.starts.length === 1,
      1_000,
      'idle-test TTS start'
    );
    await new Promise((resolve) => setTimeout(resolve, 15));
    feedTokens(idleTranslator, [
      translationToken('กินข้าวนะครับ', { language: 'th' }),
    ]);
    await waitForCondition(
      () => idleHarness.clauseSeals.length === 1,
      500,
      'continuation idle seal after open-stream append'
    );
    assert.deepEqual(idleHarness.tts.finishes, [1]);
    const submitted =
      (idleHarness.tts.starts[0]?.initialText ?? '') +
      idleHarness.tts.appends
        .filter((entry) => entry.turnId === 1)
        .map((entry) => entry.delta)
        .join('');
    assert.ok(submitted.includes('กินข้าวนะครับ'));
  } finally {
    idleTranslator.dispose();
  }
});

test('sonioxDirectTurnTranslator onInputRepetitionLoop forces repetition_loop rejection, notifies STT hooks, and settles cleanly', async () => {
  const params = makeParams({
    liveModel: 'soniox_sts_v6',
    liveTts: 'soniox-tts-rt-v2',
    simultaneousSpeech: true,
  });
  const harness = createHostHarness(params);
  const hostEvents: string[] = [];
  const trackedHost: LiveTranslatorHost = {
    ...harness.host,
    noteSttRepetitionLoop: (lane, turnId) => {
      hostEvents.push(`loop:${lane}:${turnId}`);
    },
    requestSttFinalizeForLoop: (lane, turnId) => {
      hostEvents.push(`finalize:${lane}:${turnId}`);
    },
  };
  const translator = createSonioxDirectTurnTranslator(
    trackedHost,
    makeOptions(harness, {
      canUseGeminiFallback: () => false,
      simultaneousFirstAudioSealMs: 60_000,
    })
  );
  try {
    translator.onInputRepetitionLoop?.('all', 1, 'like like like');
    await waitForCondition(
      () => harness.completes.length === 1,
      1_000,
      'input repetition loop completion'
    );
    assert.equal(harness.completes[0]?.empty, true);
    assert.deepEqual(hostEvents, ['loop:all:1', 'finalize:all:1']);
    assert.ok(
      harness.guardrail.some(
        (event) =>
          event.turnId === 1 &&
          event.reason === 'repetition_loop' &&
          event.action === 'rejected'
      )
    );
    assert.equal(harness.tts.starts.length, 0);
    assert.equal(harness.emittedAudio.length, 0);
    assert.equal(translator.isFastCoordinatorIdle(), true);
  } finally {
    translator.dispose();
  }
});
