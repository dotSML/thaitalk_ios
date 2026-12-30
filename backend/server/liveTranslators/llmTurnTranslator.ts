import type {
  GatheringSpeakerProfile,
  LanguageCode,
  SpeakerGender,
  ToneRegister,
} from '../shared/types/translator.ts';
import {
  buildLiveSessionModelName,
  getLiveModelSpec,
  parseLiveModel,
  parseLiveTts,
  resolveLoadShedLiveConfig,
} from '../shared/utils/liveModels.ts';
import {
  DEFAULT_LIVE_STT,
  parseLiveStt,
} from '../shared/utils/liveSttModels.ts';
import {
  cleanLiveTranscript,
  deloopTranscript,
} from '../shared/utils/liveTranscriptLogic.ts';
import { resolveNativeTtsModel } from '../shared/utils/requestResilience.ts';
import {
  checkEntitySurvival,
  extractStreamingTtsChunk,
  shouldBufferShortTurnOutput,
  shouldPushTurnToSessionContext,
} from '../shared/utils/sonioxLiveLogic.ts';
import {
  evaluateLiveOutputGate,
  shouldReleaseLiveOutputBuffer,
} from '../liveOutputGate.ts';
import {
  resolveSonioxFastSpeakerGender,
  resolveSonioxTtsVoice,
} from '../shared/utils/sonioxFastLiveLogic.ts';
import { isGeminiConfigured } from '../geminiClient.ts';
import type { SonioxTtsTimestamps } from '../sonioxTtsClient.ts';
import type {
  ConnectUnifiedLiveBridgeOptions,
  DispatchedLiveTurnTask,
  LiveTranslatorHost,
  LiveTurnTranslator,
  UnifiedStreamTextTranslationFn,
} from '../liveBridgeTypes.ts';
import {
  TranslationGuardrailError,
  streamLiveTextTranslation,
  streamNativeSpeech,
} from '../translationService.ts';
import {
  buildLiveLlmTurnPrompts,
  toGeminiThinkingLevel,
} from './liveTurnPrompts.ts';

const LLM_CONTEXT_TURNS = 3;
const LLM_CONTEXT_CHARS_PER_SIDE = 160;
const RTF_WINDOW_SIZE = 8;
const RTF_SHED_HEALTH_THROTTLE_MS = 5_000;
const MIN_TURN_DURATION_MS = 1000;
const SONIOX_TTS_MODEL_ID = 'soniox-tts-rt-v2';
const GEMINI_TTS_MODEL_ID = 'gemini-3.8-tts';
export const MAX_PENDING_TURNS_PER_LANE = 3;

function computeMedian(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

interface ActiveLlmTurn {
  turnId: number;
  streamAbort: AbortController;
  ttsAbort: AbortController;
  emittedAnyOutput: boolean;
  audioSuppressed: boolean;
  playbackCancelled: boolean;
}

interface LaneMtQueueState {
  running: boolean;
  pending: DispatchedLiveTurnTask[];
}

interface RtfSample {
  turnId: number;
  rtf: number;
}

interface SonioxTtsTurnState {
  started: boolean;
  settled: boolean;
  hadError: boolean;
  receivedAudio: boolean;
  donePromise: Promise<{ hadError: boolean; receivedAudio: boolean }> | null;
}

/**
 * Streaming LLM turn translator for `gemini-4-helium`, `gemini-4-neon`,
 * `claude-haiku-5-5`, and `gpt-6-luna-fast`:
 * - Cache-stable `systemInstruction` + 3-turn user-prompt `<context>`.
 * - Per-lane MT queues with reverse queue shedding (`MAX_PENDING_TURNS_PER_LANE = 3`).
 * - Rolling median `RTF <= 1` load shedding (`resolveLoadShedLiveConfig` + `shedLoad`).
 * - Post-MT entity/number survival telemetry (`entity_mismatch`).
 * - TTS-decoupled streaming voice synthesis:
 *   - `gemini-3.8-tts`: post-MT streaming `streamNativeSpeech`, lazy Soniox `tts-rt-v2` fallback.
 *   - `soniox-tts-rt-v2` & Gathering cloned voices: mid-MT pipelined `extractStreamingTtsChunk`
 *     to `SonioxTtsWebSocketClient`, falling back cleanly when zero audio was emitted.
 */
export function createLlmTurnTranslator(
  host: LiveTranslatorHost,
  options: ConnectUnifiedLiveBridgeOptions
): LiveTurnTranslator {
  const modelSpec = getLiveModelSpec(parseLiveModel(host.params.liveModel));
  const llmProvider: 'gemini' | 'anthropic' | 'openrouter' =
    modelSpec.provider === 'anthropic'
      ? 'anthropic'
      : modelSpec.provider === 'openrouter'
      ? 'openrouter'
      : 'gemini';
  const fallbackProvider: 'gemini' | 'anthropic' | 'openrouter' | null =
    modelSpec.fallbackProvider === 'anthropic'
      ? 'anthropic'
      : modelSpec.fallbackProvider === 'openrouter'
      ? 'openrouter'
      : modelSpec.fallbackProvider === 'gemini'
      ? 'gemini'
      : null;

  const requestedTts = parseLiveTts(host.params.liveTts);
  const streamTextFn: UnifiedStreamTextTranslationFn =
    options.streamTextTranslation ?? streamLiveTextTranslation;
  const streamTtsFn = options.streamNativeSpeech ?? streamNativeSpeech;
  const canUseGeminiFallback =
    options.canUseGeminiFallback ?? isGeminiConfigured;
  const hasCustomStreamTts = Boolean(options.streamNativeSpeech);
  const useSonioxPrimary =
    requestedTts === SONIOX_TTS_MODEL_ID ||
    (!hasCustomStreamTts && !canUseGeminiFallback());

  const laneMtQueues = new Map<LanguageCode, LaneMtQueueState>();
  const queuedTurnIdsByQueue = new Map<LanguageCode, Set<number>>();
  const activeTextTurns = new Map<number, ActiveLlmTurn>();
  const rtfSamples: RtfSample[] = [];
  let lastRtfShedHealthAt = 0;

  const recordRtfSample = (turnId: number, rtf: number) => {
    if (!Number.isFinite(rtf) || rtf < 0) return;
    const existing = rtfSamples.find((entry) => entry.turnId === turnId);
    if (existing) {
      existing.rtf = Math.max(existing.rtf, rtf);
      return;
    }
    rtfSamples.push({ turnId, rtf });
    while (rtfSamples.length > RTF_WINDOW_SIZE) {
      rtfSamples.shift();
    }
  };

  const emitProgressForTurnAndQueue = (
    queueKey: LanguageCode,
    activeTurnId: number
  ) => {
    if (host.isClosedOrAborted()) return;
    host.emitTurnProgress(activeTurnId);
    const waiting = queuedTurnIdsByQueue.get(queueKey);
    if (!waiting) return;
    for (const queuedId of waiting) {
      if (queuedId !== activeTurnId) {
        host.emitTurnProgress(queuedId);
      }
    }
  };

  const runTurnMtAndLaunchTts = async (
    task: DispatchedLiveTurnTask,
    queuedBeforePop: number
  ): Promise<void> => {
    const {
      turn,
      turnId,
      langs,
      lane,
      cleanedOriginal,
      mtInputText,
      alignedUncertainSpans,
      enqueuedAt,
      sttLagMs,
    } = task;
    const { sourceLang, targetLang } = langs;
    const confLabel =
      typeof turn.avgConfidence === 'number'
        ? turn.avgConfidence.toFixed(2)
        : 'n/a';

    host.setTurnLanguages(turnId, langs);

    const activeTurn: ActiveLlmTurn = {
      turnId,
      streamAbort: new AbortController(),
      ttsAbort: new AbortController(),
      emittedAnyOutput: false,
      audioSuppressed: host.isTurnAudioCancelled(turnId),
      playbackCancelled: false,
    };
    activeTextTurns.set(turnId, activeTurn);
    emitProgressForTurnAndQueue(targetLang, turnId);

    const currentTone = host.getTone();
    const currentEnGender = host.getEnSpeakerGender();
    const currentThGender = host.getThSpeakerGender();
    const speakerGender = resolveSonioxFastSpeakerGender({
      sourceLang,
      enSpeakerGender: currentEnGender,
      thSpeakerGender: currentThGender,
    });
    const activeSpeakerProfile: GatheringSpeakerProfile | undefined =
      host.gatheringMode && targetLang === 'th'
        ? (task.gatheringSpeakerId &&
            host.getGatheringSpeakerProfile(task.gatheringSpeakerId)) ||
          task.gatheringSpeakerProfile
        : undefined;
    const isGatheringRoomTurn = Boolean(
      host.gatheringMode && targetLang === 'th' && activeSpeakerProfile
    );
    const turnSpeakerLabel: string | undefined = host.gatheringMode
      ? isGatheringRoomTurn && activeSpeakerProfile
        ? activeSpeakerProfile.customName || activeSpeakerProfile.label
        : host.params.thSpeakerName.trim() || 'Thai speaker'
      : undefined;
    if (isGatheringRoomTurn && activeSpeakerProfile) {
      host.mergeTurnMeta(turnId, {
        sourceLang,
        targetLang,
        speakerId: activeSpeakerProfile.speakerId,
        speakerLabel:
          activeSpeakerProfile.customName || activeSpeakerProfile.label,
        speakerColorIndex: activeSpeakerProfile.colorIndex,
        speakerVoiceStatus: activeSpeakerProfile.voiceStatus,
      });
    }
    const effectiveSpeakerGender: SpeakerGender =
      isGatheringRoomTurn && activeSpeakerProfile
        ? activeSpeakerProfile.gender
        : speakerGender;
    const devCfg = host.getDevConfig();
    const devOverrides = host.getDevOverrides();
    const directionLock: 'to-th' | 'to-partner' =
      targetLang === 'th' ? 'to-th' : 'to-partner';
    const holdUntilTurnComplete = shouldBufferShortTurnOutput(mtInputText);
    const maxContextTurns = devCfg.maxContextTurns;
    const recentContextSnapshot =
      maxContextTurns > 0 ? host.contextTracker.getRecent(maxContextTurns) : [];
    const effectiveSpeakerMemory = host.getEffectiveSpeakerMemory();
    const knownCopyThroughTerms = host.getKnownCopyThroughTerms();

    // Cache-stable systemInstruction (scenePreset + memory, NO dynamic recentContext)
    const { systemInstruction, turnPrompt } = buildLiveLlmTurnPrompts({
      partnerLang: host.params.partnerLang,
      partnerProfile: host.getPartnerProfile(),
      tone: currentTone,
      enSpeakerGender: currentEnGender,
      thSpeakerGender: currentThGender,
      enSpeakerName: host.params.enSpeakerName,
      thSpeakerName: host.params.thSpeakerName,
      speakerMemory: effectiveSpeakerMemory,
      scenePreset: host.getScenePreset(),
      directionLock,
      gatheringMode: host.gatheringMode,
      text: mtInputText,
      sourceLang,
      targetLang,
      speakerGender,
      speakerGenderOverride:
        isGatheringRoomTurn && activeSpeakerProfile
          ? activeSpeakerProfile.gender
          : undefined,
      speakerLabel: turnSpeakerLabel,
      recentContext: recentContextSnapshot,
      maxContextTurns,
      uncertainSpans: alignedUncertainSpans,
    });

    const {
      prevBarrier: prevLaneFirstAudioBarrier,
      markReady: markThisTurnFirstAudioReady,
    } = host.reserveLaneFirstAudioBarrier(targetLang);

    let prevBarrierPassed = false;
    const localPreBarrierAudioChunks: Array<{
      chunk: string;
      timestamps?: SonioxTtsTimestamps;
    }> = [];
    let detachedTtsLaunched = false;

    const canStreamVoice = () =>
      !host.isClosedOrAborted() &&
      !host.getIsTextOnly() &&
      !activeTurn.audioSuppressed &&
      !host.isTurnAudioCancelled(turnId) &&
      !activeTurn.ttsAbort.signal.aborted;

    let hadAudibleAudio = false;
    let ttsStartedAt: number | null = null;
    let firstAudioAt: number | null = null;

    const emitTurnAudio = (
      chunk: string,
      timestamps?: SonioxTtsTimestamps
    ) => {
      if (host.emitAudio) {
        host.emitAudio(turnId, chunk, timestamps);
      } else {
        host.audioSequencer.pushAudio(turnId, chunk);
      }
    };

    const pushSequencedAudio = (
      audioBase64: string,
      timestamps?: SonioxTtsTimestamps
    ) => {
      if (!canStreamVoice()) return;
      hadAudibleAudio = true;
      if (firstAudioAt === null) {
        firstAudioAt = Date.now();
      }
      if (prevBarrierPassed) {
        emitTurnAudio(audioBase64, timestamps);
        markThisTurnFirstAudioReady();
        return;
      }
      localPreBarrierAudioChunks.push({
        chunk: audioBase64,
        ...(timestamps ? { timestamps } : {}),
      });
    };

    const flushLocalPreBarrierAudio = () => {
      prevBarrierPassed = true;
      if (localPreBarrierAudioChunks.length === 0) return;
      const chunks = localPreBarrierAudioChunks.splice(0);
      if (!canStreamVoice()) {
        markThisTurnFirstAudioReady();
        return;
      }
      for (const buffered of chunks) {
        if (!canStreamVoice()) break;
        emitTurnAudio(buffered.chunk, buffered.timestamps);
      }
      markThisTurnFirstAudioReady();
    };

    void prevLaneFirstAudioBarrier.then(() => {
      flushLocalPreBarrierAudio();
    });

    let openingBufferOpen = true;
    let bufferedText = '';
    let accumulatedText = '';
    let emittedOutputText = '';
    let rejectedEarly = false;
    let guardrailEmitted = false;
    let guardrailRejectionDetail: { reason: string; detail?: string } | null =
      null;
    let streamGuardrailEventEmitted = false;
    let pendingTtsAppend = '';

    const emitGuardrailRejectionOnce = () => {
      if (guardrailEmitted || !guardrailRejectionDetail) return;
      guardrailEmitted = true;
      host.emitGuardrailEvent({
        turnId,
        targetLang,
        reason: guardrailRejectionDetail.reason,
        ...(guardrailRejectionDetail.detail
          ? { detail: guardrailRejectionDetail.detail }
          : {}),
        action: 'rejected',
      });
    };
    const ttsState: SonioxTtsTurnState = {
      started: false,
      settled: false,
      hadError: false,
      receivedAudio: false,
      donePromise: null,
    };

    const cancelActiveAudioForRejection = () => {
      if (activeTurn.emittedAnyOutput || ttsState.started) {
        host.markTurnAudioCancelled(turnId);
        activeTurn.audioSuppressed = true;
      }
      if (ttsState.started && !ttsState.settled) {
        host.getExistingSonioxTtsClient()?.cancelTurn(turnId);
      }
    };

    const buildInvalidOutputTelemetry = () => ({
      turnId,
      sttRegion: host.getSttRegion(),
      dropReason: 'invalid-output',
      rawAvgConfidence: turn.rawAvgConfidence,
      calibratedConfidence: turn.avgConfidence,
      turnDurationMs: turn.durationMs,
      timestamp: Date.now(),
    });
    const clonedVoiceId =
      isGatheringRoomTurn &&
      activeSpeakerProfile?.voiceStatus === 'cloned' &&
      activeSpeakerProfile.clonedVoiceId
        ? activeSpeakerProfile.clonedVoiceId
        : undefined;
    const devSonioxVoice = host.resolveSonioxVoiceOverride(targetLang);
    const faceToFaceClonedVoice =
      !isGatheringRoomTurn
        ? host.resolveFaceToFaceClonedVoice?.(sourceLang)
        : undefined;
    const useClonedSonioxVoice = Boolean(
      clonedVoiceId || (!devSonioxVoice && faceToFaceClonedVoice)
    );
    const useSonioxTtsForTurn = useClonedSonioxVoice || useSonioxPrimary;
    const devGeminiVoice = host.resolveGeminiVoiceOverride(targetLang);
    const gatheringPresetSonioxVoice =
      isGatheringRoomTurn && activeSpeakerProfile
        ? activeSpeakerProfile.sonioxVoiceName
        : undefined;
    const faceToFaceMatchedVoice = !isGatheringRoomTurn
      ? host.resolveFaceToFaceMatchedVoice?.(sourceLang)
      : undefined;
    const fallbackSonioxVoice = resolveSonioxTtsVoice(
      effectiveSpeakerGender,
      sourceLang,
      { voiceAutoMatch: Boolean(host.voiceAutoMatch) }
    );
    const presetSonioxVoice =
      devSonioxVoice ??
      gatheringPresetSonioxVoice ??
      faceToFaceMatchedVoice ??
      fallbackSonioxVoice;
    const ttsVoice =
      clonedVoiceId ??
      devSonioxVoice ??
      (!isGatheringRoomTurn ? faceToFaceClonedVoice : undefined) ??
      presetSonioxVoice;
    const geminiVoiceNameOverride =
      devGeminiVoice ??
      (isGatheringRoomTurn && activeSpeakerProfile
        ? activeSpeakerProfile.geminiVoiceName
        : undefined);
    const effectiveTtsTone: ToneRegister =
      host.gatheringMode && currentTone === 'couple' ? 'casual' : currentTone;

    const startStreamingSonioxTts = (initialText: string, textEnd: boolean) => {
      if (ttsState.started || !canStreamVoice()) return;
      const cleanInitial = cleanLiveTranscript(initialText).trim();
      if (!cleanInitial) return;
      const trailingSpace = !textEnd && /\s$/.test(initialText) ? ' ' : '';

      ttsState.started = true;
      if (ttsStartedAt === null) {
        ttsStartedAt = Date.now();
      }
      emitProgressForTurnAndQueue(targetLang, turnId);
      const client = host.getOrCreateSonioxTtsClient();
      ttsState.donePromise = new Promise<{
        hadError: boolean;
        receivedAudio: boolean;
      }>((resolve) => {
        client.startStream({
          turnId,
          targetLang,
          voice: ttsVoice,
          initialText: `${cleanInitial}${trailingSpace}`,
          textEnd,
          onAudio: (audioBase64, timestamps) => {
            pushSequencedAudio(audioBase64, timestamps);
          },
          onDone: (result) => {
            ttsState.settled = true;
            ttsState.hadError = result.hadError;
            ttsState.receivedAudio = result.receivedAudio;
            resolve(result);
          },
        });
      });
    };

    const flushPendingTtsChunks = (forceAll: boolean) => {
      if (!ttsState.started || ttsState.settled || !canStreamVoice()) return;
      const client = host.getOrCreateSonioxTtsClient();
      if (forceAll) {
        if (pendingTtsAppend) {
          const tail = pendingTtsAppend;
          pendingTtsAppend = '';
          client.appendText(turnId, tail);
        }
        return;
      }
      const liveDevCfg = host.getDevConfig();
      while (pendingTtsAppend) {
        const { emit, remainder } = extractStreamingTtsChunk(
          pendingTtsAppend,
          targetLang,
          {
            minBreakChars: liveDevCfg.streamingTtsMinBreakChars,
            thaiMaxChars: liveDevCfg.streamingTtsThaiMaxChars,
          }
        );
        if (!emit) break;
        pendingTtsAppend = remainder;
        client.appendText(turnId, emit);
      }
    };

    const runGeminiStreamingTts = async (text: string, isFallback: boolean) => {
      if (ttsStartedAt === null) {
        ttsStartedAt = Date.now();
      }
      emitProgressForTurnAndQueue(targetLang, turnId);
      const liveDevCfg = host.getDevConfig();
      const liveDevOverrides = host.getDevOverrides();
      const pcmCoalesceMaxWaitMs =
        liveDevOverrides.ttsPcmCoalesceMaxWaitMs !== undefined
          ? liveDevCfg.ttsPcmCoalesceMaxWaitMs
          : options.ttsPcmCoalesceMaxWaitMs;
      try {
        const ttsResult = await streamTtsFn({
          text,
          targetLang,
          sourceLang,
          tone: effectiveTtsTone,
          voiceGender: effectiveSpeakerGender,
          ...(geminiVoiceNameOverride
            ? { voiceNameOverride: geminiVoiceNameOverride }
            : {}),
          ...(liveDevCfg.geminiTtsSlow ? { slow: true } : {}),
          pcmCoalesceMaxWaitMs,
          signal: activeTurn.ttsAbort.signal,
          isAborted: () => !canStreamVoice(),
          onAudioChunk: (audioBase64) => {
            pushSequencedAudio(audioBase64);
          },
        });
        const expectedPrimaryTtsModel = resolveNativeTtsModel(targetLang);
        if (
          !isFallback &&
          ttsResult?.model &&
          ttsResult.model !== expectedPrimaryTtsModel
        ) {
          host.emitHealthEvent({
            code: 'tts_fallback',
            severity: 'info',
            message: 'Switched to backup voice model for this turn.',
            detail: `from=${expectedPrimaryTtsModel} to=${ttsResult.model}`,
          });
        }
      } catch (ttsErr) {
        if (!activeTurn.ttsAbort.signal.aborted && !host.isClosedOrAborted()) {
          console.warn(
            isFallback
              ? '[UnifiedLiveBridge] Fallback streaming Gemini TTS failed (delivering text only):'
              : '[UnifiedLiveBridge] Streaming Gemini TTS failed:',
            ttsErr instanceof Error ? ttsErr.message : ttsErr
          );
          // Never escalate a secondary Gemini TTS auth error on non-Gemini LLM sessions
          if (llmProvider === 'gemini') {
            host.reportProviderAuthOrConfigError(ttsErr, 'gemini');
          }
        }
      }
    };

    // Rolling Median RTF <= 1 governance: shed load when rolling median RTF > threshold
    // OR when the lane has >= queueDepth turns queued (backlog behind current turn).
    const rollingMedianRtf = computeMedian(rtfSamples.map((s) => s.rtf));
    const shouldShedLoad =
      devCfg.rtfLoadSheddingEnabled &&
      (rollingMedianRtf > devCfg.rtfShedThreshold ||
        queuedBeforePop >= devCfg.rtfShedQueueDepth);
    if (shouldShedLoad) {
      const shedConfig = resolveLoadShedLiveConfig(modelSpec);
      const now = Date.now();
      if (
        lastRtfShedHealthAt === 0 ||
        now - lastRtfShedHealthAt >= RTF_SHED_HEALTH_THROTTLE_MS
      ) {
        lastRtfShedHealthAt = now;
        host.emitHealthEvent({
          code: 'rtf_shedding',
          severity: 'info',
          message: 'Switching to faster translation mode to stay real-time.',
          detail: `medianRtf=${rollingMedianRtf.toFixed(2)} queueDepth=${queuedBeforePop} sttLagMs=${Math.round(sttLagMs)} target=${shedConfig.modelId}`,
        });
      }
    }

    const mtStartedAt = Date.now();
    let firstDeltaAt: number | null = null;
    try {
      let streamResult: Awaited<ReturnType<UnifiedStreamTextTranslationFn>>;
      try {
        const needsCrossProviderGeminiFallback =
          llmProvider !== 'gemini' && fallbackProvider === 'gemini';
        const allowFallback =
          devCfg.allowModelFallback &&
          Boolean(modelSpec.fallbackModelId && fallbackProvider) &&
          (!needsCrossProviderGeminiFallback || canUseGeminiFallback());
        const resolvedFallbackProvider = allowFallback
          ? fallbackProvider
          : null;
        const resolvedFallbackModel = allowFallback
          ? modelSpec.fallbackModelId
          : null;
        const resolvedPrimaryThinkingLevel =
          devCfg.geminiThinkingLevel !== 'auto'
            ? toGeminiThinkingLevel(devCfg.geminiThinkingLevel)
            : modelSpec.geminiThinkingLevel
            ? toGeminiThinkingLevel(modelSpec.geminiThinkingLevel)
            : undefined;
        const resolvedAnthropicThinkingMode =
          devCfg.anthropicThinkingMode !== 'auto'
            ? devCfg.anthropicThinkingMode
            : modelSpec.anthropicThinkingMode;
        const resolvedGeminiTemperature =
          typeof devCfg.geminiTemperature === 'number'
            ? devCfg.geminiTemperature
            : undefined;

        streamResult = await streamTextFn({
          systemInstruction,
          turnPrompt,
          recentContext: recentContextSnapshot,
          primaryProvider: llmProvider,
          primaryModel: modelSpec.apiModelId,
          primaryThinkingLevel: resolvedPrimaryThinkingLevel,
          anthropicThinkingMode: resolvedAnthropicThinkingMode,
          openrouterServiceTier: modelSpec.openrouterServiceTier,
          ...(resolvedGeminiTemperature !== undefined
            ? { temperature: resolvedGeminiTemperature }
            : {}),
          shedLoad: shouldShedLoad,
          maxOutputTokens: modelSpec.maxOutputTokens,
          fallbackProvider: resolvedFallbackProvider,
          fallbackModel: resolvedFallbackModel,
          fallbackThinkingLevel:
            allowFallback && modelSpec.fallbackThinkingLevel
              ? toGeminiThinkingLevel(modelSpec.fallbackThinkingLevel)
              : undefined,
          maxContextTurns:
            devOverrides.maxContextTurns !== undefined
              ? maxContextTurns
              : LLM_CONTEXT_TURNS,
          maxContextCharsPerSide: LLM_CONTEXT_CHARS_PER_SIDE,
          openTimeoutMs: modelSpec.openTimeoutMs,
          firstChunkTimeoutMs: modelSpec.firstChunkTimeoutMs,
          fallbackOpenTimeoutMs: modelSpec.fallbackOpenTimeoutMs,
          fallbackFirstChunkTimeoutMs: modelSpec.fallbackFirstChunkTimeoutMs,
          chunkStallTimeoutMs: modelSpec.chunkStallTimeoutMs,
          signal: activeTurn.streamAbort.signal,
          isAborted: () =>
            host.isClosedOrAborted() || activeTurn.streamAbort.signal.aborted,
          sourceText: mtInputText,
          sourceLang,
          targetLang,
          partnerLang: host.params.partnerLang,
          knownTerms: knownCopyThroughTerms,
          turnId,
          onGuardrailEvent: (event) => {
            streamGuardrailEventEmitted = true;
            if (!guardrailRejectionDetail) {
              guardrailRejectionDetail = {
                reason: event.reason ?? 'meta_commentary',
                ...(event.detail ? { detail: event.detail } : {}),
              };
            }
            emitGuardrailRejectionOnce();
          },
          onTextDelta: (delta) => {
            if (
              !delta ||
              host.isClosedOrAborted() ||
              rejectedEarly ||
              activeTurn.playbackCancelled ||
              activeTurn.streamAbort.signal.aborted
            ) {
              return;
            }
            if (firstDeltaAt === null) {
              firstDeltaAt = Date.now();
            }
            accumulatedText += delta;
            const streamingVerdict = evaluateLiveOutputGate({
              outputText: accumulatedText,
              sourceText: mtInputText,
              targetLang,
              sourceLang,
              partnerLang: host.params.partnerLang,
              isFinal: false,
              knownTerms: knownCopyThroughTerms,
              recentContext: recentContextSnapshot,
            });
            if (!streamingVerdict.ok) {
              guardrailRejectionDetail = {
                reason: streamingVerdict.reason ?? 'meta_commentary',
                ...(streamingVerdict.detail
                  ? { detail: streamingVerdict.detail }
                  : {}),
              };
              rejectedEarly = true;
              bufferedText = '';
              pendingTtsAppend = '';
              cancelActiveAudioForRejection();
              emitGuardrailRejectionOnce();
              activeTurn.streamAbort.abort(
                new Error('Rejected invalid streaming LLM translation output.')
              );
              return;
            }

            if (openingBufferOpen) {
              bufferedText += delta;
              if (
                !holdUntilTurnComplete &&
                shouldReleaseLiveOutputBuffer({
                  outputText: accumulatedText,
                  sourceText: mtInputText,
                  targetLang,
                  sourceLang,
                  partnerLang: host.params.partnerLang,
                  knownTerms: knownCopyThroughTerms,
                  recentContext: recentContextSnapshot,
                })
              ) {
                openingBufferOpen = false;
                const toEmit = bufferedText;
                bufferedText = '';
                activeTurn.emittedAnyOutput = true;
                host.emitOutputTranscript(toEmit, turnId);
                emittedOutputText += toEmit;
                if (useSonioxTtsForTurn && canStreamVoice()) {
                  startStreamingSonioxTts(toEmit, false);
                }
              }
            } else {
              activeTurn.emittedAnyOutput = true;
              host.emitOutputTranscript(delta, turnId);
              emittedOutputText += delta;
              if (useSonioxTtsForTurn && canStreamVoice()) {
                if (!ttsState.started) {
                  startStreamingSonioxTts(accumulatedText, false);
                } else if (!ttsState.settled) {
                  pendingTtsAppend += delta;
                  flushPendingTtsChunks(false);
                }
              }
            }
          },
        });
      } catch (textErr) {
        if (ttsState.started) {
          host.markTurnAudioCancelled(turnId);
          activeTurn.audioSuppressed = true;
          if (!ttsState.settled) {
            host.getExistingSonioxTtsClient()?.cancelTurn(turnId);
          }
        }
        if (
          rejectedEarly ||
          streamGuardrailEventEmitted ||
          textErr instanceof TranslationGuardrailError
        ) {
          if (!guardrailRejectionDetail && textErr instanceof TranslationGuardrailError) {
            guardrailRejectionDetail = {
              reason: textErr.reason ?? 'meta_commentary',
              ...(textErr.detail ? { detail: textErr.detail } : {}),
            };
          }
          emitGuardrailRejectionOnce();
          console.warn(
            `[UnifiedLiveBridge] Rejected invalid/meta mid-stream output on turn ${turnId} (emitted=${activeTurn.emittedAnyOutput}).`
          );
          host.emitTurnTelemetry(buildInvalidOutputTelemetry());
          if (!host.isClosedOrAborted()) {
            host.emitTurnComplete(true, turnId);
          }
          return;
        }
        if (!activeTurn.streamAbort.signal.aborted) {
          console.warn(
            '[UnifiedLiveBridge] Streaming translation failed:',
            textErr instanceof Error ? textErr.message : textErr
          );
          host.reportProviderAuthOrConfigError(textErr, llmProvider);
        }
        if (!host.isClosedOrAborted()) {
          host.emitTurnComplete(!activeTurn.emittedAnyOutput, turnId);
        }
        return;
      }

      if (host.isClosedOrAborted()) return;
      if (activeTurn.playbackCancelled) {
        host.emitTurnComplete(!activeTurn.emittedAnyOutput, turnId);
        return;
      }

      if (streamResult.usedFallback) {
        host.emitHealthEvent({
          code: 'model_fallback',
          severity: 'info',
          message: 'Switched to backup translation model for this turn.',
          detail: streamResult.model ? `model=${streamResult.model}` : undefined,
        });
      }

      const rawFinalText = cleanLiveTranscript(
        streamResult.fullText || accumulatedText
      ).trim();
      const deloopedOutput = deloopTranscript(rawFinalText, mtInputText);
      const finalText = deloopedOutput.droppedEntirely
        ? ''
        : deloopedOutput.text;
      const delayedDeloop = deloopedOutput.hadLoop && !openingBufferOpen;
      if (
        openingBufferOpen &&
        (deloopedOutput.droppedEntirely ||
          (deloopedOutput.hadLoop && !finalText))
      ) {
        guardrailRejectionDetail = {
          reason: 'repetition_loop',
          detail: 'repetition loop detected in final output',
        };
      } else if (delayedDeloop && !finalText) {
        guardrailRejectionDetail = {
          reason: 'repetition_loop',
          detail: 'repeated token span',
        };
      }

      const finalVerdict = finalText
        ? evaluateLiveOutputGate({
            outputText: finalText,
            sourceText: mtInputText,
            targetLang,
            sourceLang,
            partnerLang: host.params.partnerLang,
            isFinal: true,
            knownTerms: knownCopyThroughTerms,
            recentContext: recentContextSnapshot,
          })
        : null;
      if (finalVerdict && !finalVerdict.ok) {
        guardrailRejectionDetail = {
          reason: finalVerdict.reason ?? 'meta_commentary',
          ...(finalVerdict.detail ? { detail: finalVerdict.detail } : {}),
        };
      }

      const invalidFinal =
        rejectedEarly ||
        !streamResult.producedOutput ||
        !finalText ||
        (finalVerdict !== null && !finalVerdict.ok);

      if (invalidFinal) {
        cancelActiveAudioForRejection();
        emitGuardrailRejectionOnce();
        console.warn(
          `[UnifiedLiveBridge] Rejected invalid/meta final output on turn ${turnId} (emitted=${activeTurn.emittedAnyOutput}).`
        );
        host.emitTurnTelemetry(buildInvalidOutputTelemetry());
        host.emitTurnComplete(true, turnId);
        return;
      }

      // Deterministic post-MT entity/number survival telemetry (non-fatal info event)
      const entitySurvival = checkEntitySurvival(mtInputText, finalText, [
        host.params.enSpeakerName,
        host.params.thSpeakerName,
      ]);
      if (!entitySurvival.ok) {
        const mismatchParts: string[] = [];
        if (entitySurvival.missingDigits.length > 0) {
          mismatchParts.push(
            `digits=${entitySurvival.missingDigits.join(',')}`
          );
        }
        if (entitySurvival.missingNames.length > 0) {
          mismatchParts.push(`names=${entitySurvival.missingNames.join(',')}`);
        }
        const detail = mismatchParts.join(' ');
        console.warn(
          `[UnifiedLiveBridge] Entity survival mismatch on turn ${turnId} (${sourceLang}->${targetLang}): ${detail}`
        );
        host.emitHealthEvent({
          code: 'entity_mismatch',
          severity: 'info',
          message: 'A number or name may have been missed in translation.',
          detail,
        });
      }

      if (openingBufferOpen) {
        openingBufferOpen = false;
        const toEmit = deloopedOutput.hadLoop
          ? finalText
          : bufferedText || finalText;
        bufferedText = '';
        if (toEmit) {
          activeTurn.emittedAnyOutput = true;
          host.emitOutputTranscript(toEmit, turnId);
          emittedOutputText += toEmit;
        }
        if (useSonioxTtsForTurn && canStreamVoice() && finalText.length > 0) {
          startStreamingSonioxTts(finalText, true);
        }
      } else {
        if (delayedDeloop && finalText) {
          const emittedClean = cleanLiveTranscript(emittedOutputText).trim();
          if (emittedClean.length > 0 && finalText !== emittedClean) {
            host.replaceOutputTranscript?.(finalText, turnId);
          }
        }
        if (useSonioxTtsForTurn) {
          if (canStreamVoice()) {
            if (!ttsState.started && finalText.length > 0) {
              startStreamingSonioxTts(finalText, true);
            } else if (ttsState.started && !ttsState.settled) {
              flushPendingTtsChunks(true);
              host.getOrCreateSonioxTtsClient().finishText(turnId);
            }
          } else if (ttsState.started && !ttsState.settled) {
            host.getExistingSonioxTtsClient()?.cancelTurn(turnId);
          }
        }
      }

      host.setFinalOutputText(turnId, finalText, hadAudibleAudio);

      if (
        shouldPushTurnToSessionContext({
          sourceText: mtInputText,
          avgConfidence: turn.avgConfidence,
          uncertainSpans: alignedUncertainSpans ?? turn.uncertainSpans,
        })
      ) {
        host.contextTracker.push(
          {
            speaker: sourceLang,
            originalText: mtInputText,
            translatedText: finalText,
            ...(turnSpeakerLabel ? { speakerLabel: turnSpeakerLabel } : {}),
          },
          turnSpeakerLabel
        );
      }

      const mtElapsedMs = Math.max(
        Date.now() - enqueuedAt,
        typeof streamResult.durationMs === 'number' &&
          Number.isFinite(streamResult.durationMs)
          ? streamResult.durationMs
          : 0
      );
      const resolvedMtTtftMs =
        typeof streamResult.ttftMs === 'number' &&
        Number.isFinite(streamResult.ttftMs)
          ? Math.round(streamResult.ttftMs)
          : firstDeltaAt !== null
          ? Math.max(0, firstDeltaAt - mtStartedAt)
          : undefined;
      const resolvedMtDurationMs =
        typeof streamResult.durationMs === 'number' &&
        Number.isFinite(streamResult.durationMs)
          ? Math.round(streamResult.durationMs)
          : Math.max(0, Date.now() - mtStartedAt);
      const resolvedMtModel =
        typeof streamResult.model === 'string' && streamResult.model.trim()
          ? streamResult.model
          : modelSpec.apiModelId;
      const resolvedMtUsedFallback = Boolean(streamResult.usedFallback);
      const effectiveTurnDurationMs = Math.max(
        turn.durationMs ?? MIN_TURN_DURATION_MS,
        MIN_TURN_DURATION_MS
      );
      recordRtfSample(
        turnId,
        (mtElapsedMs + sttLagMs) / effectiveTurnDurationMs
      );

      const runSonioxPostMtTts = async (
        text: string,
        voice: string
      ): Promise<{ hadError: boolean; receivedAudio: boolean }> => {
        if (ttsStartedAt === null) {
          ttsStartedAt = Date.now();
        }
        emitProgressForTurnAndQueue(targetLang, turnId);
        const sonioxFallbackTts = host.getOrCreateSonioxTtsClient();
        return new Promise<{ hadError: boolean; receivedAudio: boolean }>(
          (resolve) => {
            sonioxFallbackTts.startStream({
              turnId,
              targetLang,
              voice,
              initialText: text,
              textEnd: true,
              onAudio: (audioBase64, timestamps) => {
                pushSequencedAudio(audioBase64, timestamps);
              },
              onDone: (result) => {
                if (result.receivedAudio && canStreamVoice()) {
                  hadAudibleAudio = true;
                }
                resolve(result);
              },
            });
          }
        );
      };

      const runDetachedTurnTts = async () => {
        try {
          if (useSonioxTtsForTurn) {
            if (ttsState.started && ttsState.donePromise) {
              await ttsState.donePromise;
            }
            if (host.isClosedOrAborted()) return;

            if (
              !hadAudibleAudio &&
              !ttsState.receivedAudio &&
              canStreamVoice() &&
              finalText.length > 0 &&
              host.getDevConfig().allowTtsFallback
            ) {
              const canAttemptGeminiFallback =
                hasCustomStreamTts || canUseGeminiFallback();
              if (useClonedSonioxVoice) {
                if (useSonioxPrimary) {
                  host.emitHealthEvent({
                    code: 'tts_fallback',
                    severity: 'info',
                    message: 'Switched to backup voice for this turn.',
                    detail: `from=soniox-cloned-voice to=${SONIOX_TTS_MODEL_ID}`,
                  });
                  await runSonioxPostMtTts(finalText, presetSonioxVoice);
                  if (host.isClosedOrAborted()) return;
                  if (
                    !hadAudibleAudio &&
                    canStreamVoice() &&
                    canAttemptGeminiFallback
                  ) {
                    host.emitHealthEvent({
                      code: 'tts_fallback',
                      severity: 'info',
                      message: 'Switched to backup voice engine for this turn.',
                      detail: `from=${SONIOX_TTS_MODEL_ID} to=${GEMINI_TTS_MODEL_ID}`,
                    });
                    await runGeminiStreamingTts(finalText, true);
                  }
                } else {
                  if (canAttemptGeminiFallback) {
                    host.emitHealthEvent({
                      code: 'tts_fallback',
                      severity: 'info',
                      message: 'Switched to backup voice engine for this turn.',
                      detail: `from=soniox-cloned-voice to=${GEMINI_TTS_MODEL_ID}`,
                    });
                    await runGeminiStreamingTts(finalText, true);
                  }
                  if (host.isClosedOrAborted()) return;
                  if (!hadAudibleAudio && canStreamVoice()) {
                    await runSonioxPostMtTts(finalText, presetSonioxVoice);
                  }
                }
              } else if (canAttemptGeminiFallback) {
                host.emitHealthEvent({
                  code: 'tts_fallback',
                  severity: 'info',
                  message: 'Switched to backup voice engine for this turn.',
                  detail: `from=${SONIOX_TTS_MODEL_ID} to=${GEMINI_TTS_MODEL_ID}`,
                });
                await runGeminiStreamingTts(finalText, true);
              } else if (ttsState.hadError || !ttsState.receivedAudio) {
                console.warn(
                  '[UnifiedLiveBridge] Skipping Gemini streaming TTS fallback (GEMINI_API_KEY not configured); delivering text only.'
                );
              }
            }
          } else if (canStreamVoice() && finalText.length > 0) {
            const canAttemptGeminiTts =
              hasCustomStreamTts || canUseGeminiFallback();
            if (canAttemptGeminiTts) {
              await runGeminiStreamingTts(finalText, false);
            }

            if (host.isClosedOrAborted()) return;

            if (
              !hadAudibleAudio &&
              canStreamVoice() &&
              host.getDevConfig().allowTtsFallback
            ) {
              host.emitHealthEvent({
                code: 'tts_fallback',
                severity: 'info',
                message: 'Switched to backup voice engine for this turn.',
                detail: `from=${GEMINI_TTS_MODEL_ID} to=${SONIOX_TTS_MODEL_ID}`,
              });
              const fallbackResult = await runSonioxPostMtTts(
                finalText,
                ttsVoice
              );
              if (
                fallbackResult.hadError &&
                !fallbackResult.receivedAudio &&
                canStreamVoice()
              ) {
                console.warn(
                  '[UnifiedLiveBridge] Fallback Soniox TTS failed (delivering text only).'
                );
              }
            }
          }

          await prevLaneFirstAudioBarrier;
          flushLocalPreBarrierAudio();
          markThisTurnFirstAudioReady();

          if (host.isClosedOrAborted()) return;
          host.setFinalOutputText(turnId, finalText, hadAudibleAudio);
          const fullE2eMs = Math.max(Date.now() - enqueuedAt, mtElapsedMs);
          const turnRtf = (fullE2eMs + sttLagMs) / effectiveTurnDurationMs;
          recordRtfSample(turnId, turnRtf);
          const updatedRollingMedianRtf = computeMedian(
            rtfSamples.map((s) => s.rtf)
          );
          host.attachTurnTelemetry(turnId, {
            mtModel: resolvedMtModel,
            mtUsedFallback: resolvedMtUsedFallback,
            ...(resolvedMtTtftMs !== undefined
              ? { mtTtftMs: resolvedMtTtftMs }
              : {}),
            mtDurationMs: resolvedMtDurationMs,
            ...(ttsStartedAt !== null && firstAudioAt !== null
              ? { ttsFirstAudioMs: Math.max(0, firstAudioAt - ttsStartedAt) }
              : {}),
            e2eMs: Math.round(fullE2eMs),
            rtf: Math.round(turnRtf * 1000) / 1000,
            rollingMedianRtf: Math.round(updatedRollingMedianRtf * 1000) / 1000,
            shedLoad: shouldShedLoad,
            queueDepth: queuedBeforePop,
            timestamp: Date.now(),
          });
          console.info(
            `[UnifiedLiveBridge] Turn ${turnId} done (${lane ?? 'all'}, ${sourceLang}->${targetLang}, in=${cleanedOriginal.length}c, out=${finalText.length}c, conf=${confLabel}, audio=${hadAudibleAudio}).`
          );
          host.emitTurnComplete(false, turnId);
        } catch (ttsTaskErr) {
          console.warn(
            '[UnifiedLiveBridge] Detached TTS task failed:',
            ttsTaskErr instanceof Error ? ttsTaskErr.message : ttsTaskErr
          );
          if (!host.isClosedOrAborted()) {
            host.emitTurnComplete(false, turnId);
          }
        } finally {
          markThisTurnFirstAudioReady();
          activeTextTurns.delete(turnId);
        }
      };

      detachedTtsLaunched = true;
      void runDetachedTurnTts();
    } finally {
      if (!detachedTtsLaunched) {
        markThisTurnFirstAudioReady();
        activeTextTurns.delete(turnId);
      }
    }
  };

  const drainLaneMtQueue = async (queueKey: LanguageCode): Promise<void> => {
    const laneQueue = laneMtQueues.get(queueKey);
    if (!laneQueue || laneQueue.running) return;
    laneQueue.running = true;
    try {
      while (!host.isClosedOrAborted() && laneQueue.pending.length > 0) {
        const queuedBeforePop = laneQueue.pending.length;
        const task = laneQueue.pending.shift()!;
        queuedTurnIdsByQueue.get(queueKey)?.delete(task.turnId);
        try {
          await runTurnMtAndLaunchTts(task, queuedBeforePop);
        } catch (err) {
          console.warn(
            '[UnifiedLiveBridge] Turn processing failed:',
            err instanceof Error ? err.message : err
          );
          if (!host.isClosedOrAborted()) {
            host.emitTurnComplete(true, task.turnId);
          }
        }
      }
    } finally {
      laneQueue.running = false;
      if (laneQueue.pending.length === 0) {
        laneMtQueues.delete(queueKey);
        queuedTurnIdsByQueue.delete(queueKey);
      }
    }
  };

  return {
    get modelName() {
      const stt = parseLiveStt(host.params.liveStt ?? DEFAULT_LIVE_STT);
      return buildLiveSessionModelName(
        modelSpec.id,
        host.getIsTextOnly(),
        useSonioxPrimary ? SONIOX_TTS_MODEL_ID : GEMINI_TTS_MODEL_ID,
        stt
      );
    },
    onSttConnected: () => {
      if (useSonioxPrimary && !host.getIsTextOnly()) {
        host.getOrCreateSonioxTtsClient().prewarm();
      }
    },
    onTurnDispatched: (task) => {
      const queueKey = task.langs.targetLang;
      let laneQueue = laneMtQueues.get(queueKey);
      if (!laneQueue) {
        laneQueue = { running: false, pending: [] };
        laneMtQueues.set(queueKey, laneQueue);
      }
      let queueIds = queuedTurnIdsByQueue.get(queueKey);
      if (!queueIds) {
        queueIds = new Set<number>();
        queuedTurnIdsByQueue.set(queueKey, queueIds);
      }

      // Reverse queue shedding (MAX_PENDING_TURNS_PER_LANE = 3):
      // Supersede oldest unstarted queued turn rather than dropping the newest live utterance.
      const totalInLane = (laneQueue.running ? 1 : 0) + laneQueue.pending.length;
      if (
        totalInLane >= MAX_PENDING_TURNS_PER_LANE &&
        laneQueue.pending.length > 0
      ) {
        const superseded = laneQueue.pending.shift()!;
        queueIds.delete(superseded.turnId);
        console.warn(
          `[UnifiedLiveBridge] Translation queue (${queueKey}) saturated (${totalInLane} turns); superseding oldest queued turn ${superseded.turnId} for live turn ${task.turnId}.`
        );
        host.emitHealthEvent({
          code: 'queue_busy',
          severity: 'warn',
          message:
            'Translation queue busy — skipped an older pending phrase to stay live.',
          detail: `lane=${queueKey} supersededTurn=${superseded.turnId} incomingTurn=${task.turnId}`,
        });
        if (!host.isClosedOrAborted()) {
          host.emitTurnComplete(true, superseded.turnId);
        }
      }

      laneQueue.pending.push(task);
      queueIds.add(task.turnId);

      if (!laneQueue.running) {
        void drainLaneMtQueue(queueKey);
      }
    },
    emitTurnProgressTick: () => {
      const notified = new Set<number>();
      for (const activeTurnId of activeTextTurns.keys()) {
        notified.add(activeTurnId);
        host.emitTurnProgress(activeTurnId);
      }
      for (const waitingSet of queuedTurnIdsByQueue.values()) {
        for (const queuedId of waitingSet) {
          if (!notified.has(queuedId)) {
            notified.add(queuedId);
            host.emitTurnProgress(queuedId);
          }
        }
      }
    },
    onVoiceOutputUpdate: (muted) => {
      if (muted) {
        host.clearClientPlaybackDeadline();
        for (const id of host.audioSequencer.cancelAll()) {
          host.markTurnAudioCancelled(id);
        }
        for (const active of activeTextTurns.values()) {
          active.audioSuppressed = true;
          host.markTurnAudioCancelled(active.turnId);
          active.ttsAbort.abort();
        }
        host.getExistingSonioxTtsClient()?.cancelAll();
        host.pruneCancelledTurnIds();
        host.echoTracker.notePlaybackCancelled();
      } else if (
        !host.isClosedOrAborted() &&
        (useSonioxPrimary || host.hasActiveOrPendingClonedVoices())
      ) {
        host.getOrCreateSonioxTtsClient().prewarm();
      }
    },
    onCancelPlayback: (turnId) => {
      const hasTargetTurnId = typeof turnId === 'number' && turnId > 0;
      const sonioxTtsClient = host.getExistingSonioxTtsClient();
      if (hasTargetTurnId) {
        // Scoped cancel: preserve other queued/active turns and only abort this
        // turn's TTS/fallback stream.
        host.audioSequencer.cancelTurn(turnId);
        host.markTurnAudioCancelled(turnId);
        sonioxTtsClient?.cancelTurn(turnId);
        const targetActive = activeTextTurns.get(turnId);
        if (targetActive) {
          targetActive.audioSuppressed = true;
          targetActive.playbackCancelled = true;
          targetActive.streamAbort.abort();
          targetActive.ttsAbort.abort();
        }
        if (host.audioSequencer.speakingTurnId === null) {
          host.clearClientPlaybackDeadline();
          host.echoTracker.notePlaybackCancelled();
        }
      } else {
        host.clearClientPlaybackDeadline();
        // Global cancel suppresses all audio playback (e.g. speaker mute / Reply Now)
        // while allowing in-flight text captions to finish streaming.
        for (const id of host.audioSequencer.cancelAll()) {
          host.markTurnAudioCancelled(id);
          sonioxTtsClient?.cancelTurn(id);
          const queuedActive = activeTextTurns.get(id);
          if (queuedActive) {
            queuedActive.audioSuppressed = true;
            queuedActive.ttsAbort.abort();
          }
        }
        for (const active of activeTextTurns.values()) {
          active.audioSuppressed = true;
          host.markTurnAudioCancelled(active.turnId);
          active.ttsAbort.abort();
        }
        sonioxTtsClient?.cancelAll();
        host.echoTracker.notePlaybackCancelled();
      }
      host.pruneCancelledTurnIds();
    },
    dispose: () => {
      for (const active of activeTextTurns.values()) {
        active.audioSuppressed = true;
        active.streamAbort.abort();
        active.ttsAbort.abort();
      }
      activeTextTurns.clear();
      laneMtQueues.clear();
      queuedTurnIdsByQueue.clear();
      rtfSamples.length = 0;
    },
  };
}
