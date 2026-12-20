import type { LanguageCode } from '../../src/types/translator.ts';
import { extractPcmChunksFromWavBase64 } from '../../src/utils/audioCodec.ts';
import {
  buildLiveSessionModelName,
  parseLiveTts,
} from '../../src/utils/liveModels.ts';
import { resolveNativeTtsModel } from '../../src/utils/requestResilience.ts';
import {
  shouldUseLanguageLanes,
  type SonioxLaneId,
} from '../../src/utils/sonioxDuplexLogic.ts';
import {
  FAST_TRANSLATION_MAX_SETTLE_MS,
  FAST_TRANSLATION_TRAILING_SETTLE_MS,
  FastLiveTranslationCoordinator,
  hasTargetScriptForFastRelease,
  isInvalidFastTranslationFinal,
  isInvalidFastTranslationMidStream,
  resolveSonioxFastSpeakerGender,
  resolveSonioxTtsVoice,
  segmentSonioxFastFrameTokens,
} from '../../src/utils/sonioxFastLiveLogic.ts';
import {
  buildSonioxToGeminiLiveSystemInstruction,
  buildSonioxToGeminiLiveTurnPrompt,
  extractStreamingTtsChunk,
  type SonioxStreamMessage,
} from '../../src/utils/sonioxLiveLogic.ts';
import { cleanLiveTranscript } from '../../src/utils/translationLogic.ts';
import { isGeminiConfigured } from '../geminiClient.ts';
import type {
  ConnectUnifiedLiveBridgeOptions,
  LiveTranslatorHost,
  LiveTurnTranslator,
  UnifiedStreamTextTranslationFn,
} from '../liveBridgeTypes.ts';
import {
  TranslationGuardrailError,
  polishRegisterTranslation,
  streamLiveTextTranslation,
  streamNativeSpeech,
  synthesizeNativeSpeech,
} from '../translationService.ts';
import { evaluateTranslationGuardrail } from '../../src/utils/translationGuardrail.ts';
import { applyPartnerProfileToInstruction } from './liveTurnPrompts.ts';

const FALLBACK_HTTP_TTS_TIMEOUT_MS = 10_500;

interface DirectTurnRuntimeState {
  turnId: number;
  sourceLang?: LanguageCode;
  targetLang?: LanguageCode;
  sourceText: string;
  rawSonioxOutput: string;
  heldOutputPrefix: string;
  outputReleased: boolean;
  emittedAnyOutput: boolean;
  finalTranslatedText: string;
  pendingTtsAppend: string;
  textFinished: boolean;
  ttsStarted: boolean;
  ttsSettled: boolean;
  ttsHadError: boolean;
  ttsReceivedAudio: boolean;
  hadAudibleAudio: boolean;
  fallbackInFlight: boolean;
  completed: boolean;
  enqueuedAt?: number;
  firstOutputAt?: number;
  ttsStartedAt?: number;
  firstAudioAt?: number;
  usedFallback?: boolean;
  fallbackModel?: string;
  fallbackTtftMs?: number;
  fallbackDurationMs?: number;
  textAbortController: AbortController;
  ttsAbortController: AbortController;
}

/**
 * Built-in Soniox Direct streaming translation executor (`soniox-direct`):
 * - Segments `stt-rt-v6` frames into original + translation deltas via
 *   `segmentSonioxFastFrameTokens` & `FastLiveTranslationCoordinator`.
 * - Enforces 0ms target-script prefix release without leaking same-language echoes
 *   or prematurely killing loanword-initial Thai phrases.
 * - Supports BOTH `soniox-tts-rt-v2` (pre-warmed pipelined streaming with Thai-safe
 *   `extractStreamingTtsChunk`) AND `gemini-3.8-tts` (post-turn streaming
 *   `streamNativeSpeech` with lazy Soniox TTS fallback).
 * - Guards all Gemini LLM / Gemini TTS fallback paths behind `canUseGeminiFallback()`
 *   so Soniox-only deployments (no `GEMINI_API_KEY`) never crash.
 */
export function createSonioxDirectTurnTranslator(
  host: LiveTranslatorHost,
  options: ConnectUnifiedLiveBridgeOptions
): LiveTurnTranslator {
  const isPolishMode = host.params.liveModel === 'soniox_gemini_polish';
  const requestedTts = parseLiveTts(host.params.liveTts);
  const streamTextFn: UnifiedStreamTextTranslationFn =
    options.streamTextTranslation ?? streamLiveTextTranslation;
  const streamTtsFn = options.streamNativeSpeech ?? streamNativeSpeech;
  const synthesizeFallbackSpeechFn =
    options.synthesizeFallbackSpeech ?? synthesizeNativeSpeech;

  const hasCustomStreamTts = Boolean(options.streamNativeSpeech);
  const hasCustomSynthesizeFallback = Boolean(options.synthesizeFallbackSpeech);
  const hasCustomStreamText = Boolean(options.streamTextTranslation);

  const canAttemptGeminiTts = (): boolean =>
    options.canUseGeminiFallback !== undefined
      ? options.canUseGeminiFallback()
      : hasCustomStreamTts ||
        hasCustomSynthesizeFallback ||
        isGeminiConfigured();

  const canAttemptGeminiTextFallback = (): boolean =>
    options.canUseGeminiFallback !== undefined
      ? options.canUseGeminiFallback()
      : hasCustomStreamText || isGeminiConfigured();

  const useSonioxPrimary =
    requestedTts === 'soniox-tts-rt-v2' || !canAttemptGeminiTts();

  const laneMode = shouldUseLanguageLanes({
    direction: host.params.direction,
    turnMode: host.params.turnMode,
  });
  let lastFastLane: SonioxLaneId = laneMode ? 'partner' : 'all';

  const turnSourceTextById = new Map<number, string>();
  const turnStates = new Map<number, DirectTurnRuntimeState>();

  const getOrCreateTurnState = (turnId: number): DirectTurnRuntimeState => {
    let state = turnStates.get(turnId);
    if (!state) {
      const langs = host.getTurnLanguages(turnId);
      state = {
        turnId,
        sourceLang: langs?.sourceLang,
        targetLang: langs?.targetLang,
        sourceText: turnSourceTextById.get(turnId) ?? '',
        rawSonioxOutput: '',
        heldOutputPrefix: '',
        outputReleased: false,
        emittedAnyOutput: false,
        finalTranslatedText: '',
        pendingTtsAppend: '',
        textFinished: false,
        ttsStarted: false,
        ttsSettled: false,
        ttsHadError: false,
        ttsReceivedAudio: false,
        hadAudibleAudio: false,
        fallbackInFlight: false,
        completed: false,
        textAbortController: new AbortController(),
        ttsAbortController: new AbortController(),
      };
      turnStates.set(turnId, state);
    }
    return state;
  };

  const cleanupDroppedTurnState = (turnId?: number): void => {
    if (typeof turnId !== 'number') return;
    const state = turnStates.get(turnId);
    if (state) {
      state.completed = true;
      state.textAbortController.abort();
      state.ttsAbortController.abort();
      turnStates.delete(turnId);
    }
    turnSourceTextById.delete(turnId);
  };

  const canStreamVoiceForState = (state: DirectTurnRuntimeState): boolean =>
    !host.isClosedOrAborted() &&
    !host.getIsTextOnly() &&
    !state.completed &&
    !host.isTurnAudioCancelled(state.turnId) &&
    !state.ttsAbortController.signal.aborted;

  const passesFastPrefixGate = (
    text: string,
    targetLang: LanguageCode
  ): boolean =>
    !host.getDevConfig().fastPrefixGateEnabled ||
    hasTargetScriptForFastRelease(text, targetLang);

  const finalizeTurnNow = (
    state: DirectTurnRuntimeState,
    empty: boolean | undefined
  ) => {
    if (state.completed) return;
    state.completed = true;
    turnSourceTextById.delete(state.turnId);
    turnStates.delete(state.turnId);
    if (state.finalTranslatedText && !empty) {
      host.setFinalOutputText(
        state.turnId,
        state.finalTranslatedText,
        state.hadAudibleAudio
      );
      const now = Date.now();
      host.attachTurnTelemetry(state.turnId, {
        mtModel: state.usedFallback
          ? state.fallbackModel ?? 'gemini-4-helium'
          : 'soniox-direct',
        mtUsedFallback: Boolean(state.usedFallback),
        ...(state.fallbackTtftMs !== undefined
          ? { mtTtftMs: state.fallbackTtftMs }
          : state.enqueuedAt !== undefined && state.firstOutputAt !== undefined
          ? { mtTtftMs: Math.max(0, state.firstOutputAt - state.enqueuedAt) }
          : {}),
        ...(state.fallbackDurationMs !== undefined
          ? { mtDurationMs: state.fallbackDurationMs }
          : {}),
        ...(state.ttsStartedAt !== undefined && state.firstAudioAt !== undefined
          ? { ttsFirstAudioMs: Math.max(0, state.firstAudioAt - state.ttsStartedAt) }
          : {}),
        ...(state.enqueuedAt !== undefined
          ? { e2eMs: Math.max(0, now - state.enqueuedAt) }
          : {}),
        timestamp: now,
      });
    }
    host.emitTurnComplete(empty, state.turnId);
  };

  const emitValidatedOutput = (state: DirectTurnRuntimeState, delta: string) => {
    if (!delta || state.completed || host.isClosedOrAborted()) return;
    if (state.firstOutputAt === undefined) {
      state.firstOutputAt = Date.now();
    }
    state.emittedAnyOutput = true;
    const langs =
      state.sourceLang && state.targetLang
        ? { sourceLang: state.sourceLang, targetLang: state.targetLang }
        : host.getTurnLanguages(state.turnId);
    if (langs) {
      host.setTurnLanguages(state.turnId, langs);
    }
    host.emitOutputTranscript(delta, state.turnId);
  };

  const runGeminiSpeechForState = async (
    state: DirectTurnRuntimeState,
    text: string,
    isFallback: boolean,
    pushAudio: (chunk: string) => void
  ): Promise<void> => {
    if (
      !canStreamVoiceForState(state) ||
      !text.trim() ||
      !state.sourceLang ||
      !state.targetLang
    ) {
      return;
    }
    host.emitTurnProgress(state.turnId);
    if (state.ttsStartedAt === undefined) {
      state.ttsStartedAt = Date.now();
    }
    const voiceGender = resolveSonioxFastSpeakerGender({
      sourceLang: state.sourceLang,
      enSpeakerGender: host.getEnSpeakerGender(),
      thSpeakerGender: host.getThSpeakerGender(),
    });
    const tone = host.getTone();
    const devCfg = host.getDevConfig();
    const devOverrides = host.getDevOverrides();
    const geminiVoiceNameOverride = host.resolveGeminiVoiceOverride(
      state.targetLang
    );
    const pcmCoalesceMaxWaitMs =
      devOverrides.ttsPcmCoalesceMaxWaitMs !== undefined
        ? devCfg.ttsPcmCoalesceMaxWaitMs
        : options.ttsPcmCoalesceMaxWaitMs;

    try {
      // Preserve explicit HTTP synthesizeFallbackSpeech DI hook when injected without streamNativeSpeech
      if (isFallback && hasCustomSynthesizeFallback && !hasCustomStreamTts) {
        const wavBase64 = await synthesizeFallbackSpeechFn({
          text,
          targetLang: state.targetLang,
          tone,
          voiceGender,
          ...(geminiVoiceNameOverride
            ? { voiceNameOverride: geminiVoiceNameOverride }
            : {}),
          ...(devCfg.geminiTtsSlow ? { slow: true } : {}),
          maxTimeoutMs: FALLBACK_HTTP_TTS_TIMEOUT_MS,
          skipRetry: false,
          signal: state.ttsAbortController.signal,
        });
        if (!canStreamVoiceForState(state)) return;
        const chunks = extractPcmChunksFromWavBase64(wavBase64, 9_600);
        for (const chunk of chunks) {
          if (!canStreamVoiceForState(state)) break;
          if (state.firstAudioAt === undefined) {
            state.firstAudioAt = Date.now();
          }
          pushAudio(chunk);
        }
        return;
      }

      const ttsResult = await streamTtsFn({
        text,
        targetLang: state.targetLang,
        tone,
        voiceGender,
        ...(geminiVoiceNameOverride
          ? { voiceNameOverride: geminiVoiceNameOverride }
          : {}),
        ...(devCfg.geminiTtsSlow ? { slow: true } : {}),
        pcmCoalesceMaxWaitMs,
        signal: state.ttsAbortController.signal,
        isAborted: () => !canStreamVoiceForState(state),
        onAudioChunk: (audioBase64) => {
          if (state.firstAudioAt === undefined) {
            state.firstAudioAt = Date.now();
          }
          pushAudio(audioBase64);
        },
      });
      const expectedPrimaryTtsModel = resolveNativeTtsModel(state.targetLang);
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
    } catch (err) {
      if (!state.ttsAbortController.signal.aborted && !host.isClosedOrAborted()) {
        console.warn(
          isFallback
            ? '[UnifiedLiveBridge][SonioxDirect] Fallback Gemini TTS failed (delivering text only):'
            : '[UnifiedLiveBridge][SonioxDirect] Primary Gemini streaming TTS failed:',
          err instanceof Error ? err.message : err
        );
      }
    }
  };

  const runSonioxSingleShotTts = async (
    state: DirectTurnRuntimeState,
    text: string,
    pushAudio: (chunk: string) => void
  ): Promise<{ hadError: boolean; receivedAudio: boolean }> => {
    if (
      !canStreamVoiceForState(state) ||
      !text.trim() ||
      !state.sourceLang ||
      !state.targetLang
    ) {
      return { hadError: false, receivedAudio: false };
    }
    const speakerGender = resolveSonioxFastSpeakerGender({
      sourceLang: state.sourceLang,
      enSpeakerGender: host.getEnSpeakerGender(),
      thSpeakerGender: host.getThSpeakerGender(),
    });
    const voice =
      host.resolveSonioxVoiceOverride(state.targetLang) ??
      resolveSonioxTtsVoice(speakerGender);
    if (state.ttsStartedAt === undefined) {
      state.ttsStartedAt = Date.now();
    }
    host.emitTurnProgress(state.turnId);
    const ttsClient = host.getOrCreateSonioxTtsClient();
    return new Promise<{ hadError: boolean; receivedAudio: boolean }>(
      (resolve) => {
        state.ttsStarted = true;
        ttsClient.startStream({
          turnId: state.turnId,
          targetLang: state.targetLang!,
          voice,
          initialText: text,
          textEnd: true,
          onAudio: (audioBase64) => {
            if (state.firstAudioAt === undefined) {
              state.firstAudioAt = Date.now();
            }
            pushAudio(audioBase64);
          },
          onDone: (result) => {
            state.ttsSettled = true;
            state.ttsHadError = result.hadError;
            state.ttsReceivedAudio = result.receivedAudio;
            if (result.receivedAudio && canStreamVoiceForState(state)) {
              state.hadAudibleAudio = true;
            }
            resolve(result);
          },
        });
      }
    );
  };

  const runGeminiPrimaryTtsWithSonioxFallback = async (
    state: DirectTurnRuntimeState,
    text: string
  ): Promise<void> => {
    if (!state.targetLang || !state.sourceLang) {
      finalizeTurnNow(state, !state.emittedAnyOutput);
      return;
    }

    const { prevBarrier, markReady } = host.reserveLaneFirstAudioBarrier(
      state.targetLang
    );
    let prevBarrierPassed = false;
    const preBarrierChunks: string[] = [];

    const pushSequenced = (audioBase64: string) => {
      if (!canStreamVoiceForState(state)) return;
      state.hadAudibleAudio = true;
      if (prevBarrierPassed) {
        host.audioSequencer.pushAudio(state.turnId, audioBase64);
        markReady();
        return;
      }
      preBarrierChunks.push(audioBase64);
    };

    const flushPreBarrier = () => {
      prevBarrierPassed = true;
      if (preBarrierChunks.length === 0) return;
      const chunks = preBarrierChunks.splice(0);
      if (!canStreamVoiceForState(state)) {
        markReady();
        return;
      }
      for (const chunk of chunks) {
        if (!canStreamVoiceForState(state)) break;
        host.audioSequencer.pushAudio(state.turnId, chunk);
      }
      markReady();
    };

    void prevBarrier.then(() => {
      flushPreBarrier();
    });

    state.fallbackInFlight = true;
    try {
      if (canStreamVoiceForState(state) && text.trim().length > 0) {
        if (canAttemptGeminiTts()) {
          await runGeminiSpeechForState(state, text, false, pushSequenced);
        }
        if (host.isClosedOrAborted() || state.completed) return;

        // Lazy Soniox tts-rt-v2 fallback when Gemini streaming TTS fails or emits 0 bytes
        if (
          !state.hadAudibleAudio &&
          canStreamVoiceForState(state) &&
          host.getDevConfig().allowTtsFallback
        ) {
          host.emitHealthEvent({
            code: 'tts_fallback',
            severity: 'info',
            message: 'Switched to backup voice engine for this turn.',
            detail: 'from=gemini-3.8-tts to=soniox-tts-rt-v2',
          });
          await runSonioxSingleShotTts(state, text, pushSequenced);
        }
      }

      await prevBarrier;
      flushPreBarrier();
      markReady();
    } finally {
      markReady();
      state.fallbackInFlight = false;
      if (!host.isClosedOrAborted()) {
        finalizeTurnNow(state, !state.emittedAnyOutput);
      }
    }
  };

  const maybeCompleteOrFallbackTts = (state: DirectTurnRuntimeState) => {
    if (
      state.completed ||
      state.fallbackInFlight ||
      host.isClosedOrAborted()
    ) {
      return;
    }
    // Gate completion & TTS fallback on BOTH textFinished AND (ttsSettled || !ttsStarted)
    // so an early TTS drop never closes the turn or speaks truncated text before trailing tokens finish.
    if (!state.textFinished) return;
    if (state.ttsStarted && !state.ttsSettled) return;

    const needsGeminiTtsFallback =
      canStreamVoiceForState(state) &&
      !state.ttsReceivedAudio &&
      !state.hadAudibleAudio &&
      state.finalTranslatedText.trim().length > 0 &&
      host.getDevConfig().allowTtsFallback;

    if (needsGeminiTtsFallback) {
      if (!canAttemptGeminiTts()) {
        if (state.ttsHadError || !state.ttsReceivedAudio) {
          console.warn(
            '[UnifiedLiveBridge][SonioxDirect] Skipping Gemini TTS fallback (GEMINI_API_KEY not configured); delivering text only.'
          );
        }
        finalizeTurnNow(state, !state.emittedAnyOutput);
        return;
      }

      state.fallbackInFlight = true;
      host.emitHealthEvent({
        code: 'tts_fallback',
        severity: 'info',
        message: 'Switched to backup voice engine for this turn.',
        detail: 'from=soniox-tts-rt-v2 to=gemini-3.8-tts',
      });
      void runGeminiSpeechForState(
        state,
        state.finalTranslatedText,
        true,
        (chunk) => {
          if (!canStreamVoiceForState(state)) return;
          state.hadAudibleAudio = true;
          host.audioSequencer.pushAudio(state.turnId, chunk);
        }
      ).finally(() => {
        state.fallbackInFlight = false;
        if (!host.isClosedOrAborted()) {
          finalizeTurnNow(state, !state.emittedAnyOutput);
        }
      });
      return;
    }

    finalizeTurnNow(state, !state.emittedAnyOutput);
  };

  const startSonioxTtsStream = (
    state: DirectTurnRuntimeState,
    initialText: string,
    textEnd: boolean
  ) => {
    if (
      state.ttsStarted ||
      !canStreamVoiceForState(state) ||
      !state.sourceLang ||
      !state.targetLang
    ) {
      return;
    }
    const cleanInitial = cleanLiveTranscript(initialText).trim();
    if (!cleanInitial) return;

    state.ttsStarted = true;
    if (state.ttsStartedAt === undefined) {
      state.ttsStartedAt = Date.now();
    }
    const speakerGender = resolveSonioxFastSpeakerGender({
      sourceLang: state.sourceLang,
      enSpeakerGender: host.getEnSpeakerGender(),
      thSpeakerGender: host.getThSpeakerGender(),
    });
    const voice =
      host.resolveSonioxVoiceOverride(state.targetLang) ??
      resolveSonioxTtsVoice(speakerGender);
    const ttsClient = host.getOrCreateSonioxTtsClient();
    ttsClient.startStream({
      turnId: state.turnId,
      targetLang: state.targetLang,
      voice,
      initialText: cleanInitial,
      textEnd,
      onAudio: (audioBase64) => {
        if (!canStreamVoiceForState(state)) return;
        if (state.firstAudioAt === undefined) {
          state.firstAudioAt = Date.now();
        }
        state.hadAudibleAudio = true;
        host.audioSequencer.pushAudio(state.turnId, audioBase64);
      },
      onDone: ({ hadError, receivedAudio }) => {
        if (host.isClosedOrAborted() || state.completed) return;
        state.ttsSettled = true;
        state.ttsHadError = hadError;
        state.ttsReceivedAudio = receivedAudio;
        maybeCompleteOrFallbackTts(state);
      },
    });
  };

  const flushPendingSonioxTtsChunks = (
    state: DirectTurnRuntimeState,
    forceAll: boolean
  ) => {
    if (
      !state.ttsStarted ||
      state.ttsSettled ||
      !canStreamVoiceForState(state) ||
      !state.targetLang
    ) {
      return;
    }
    const ttsClient = host.getOrCreateSonioxTtsClient();
    if (forceAll) {
      if (state.pendingTtsAppend) {
        const tail = state.pendingTtsAppend;
        state.pendingTtsAppend = '';
        ttsClient.appendText(state.turnId, tail);
      }
      return;
    }
    const devCfg = host.getDevConfig();
    while (state.pendingTtsAppend) {
      const { emit, remainder } = extractStreamingTtsChunk(
        state.pendingTtsAppend,
        state.targetLang,
        {
          minBreakChars: devCfg.streamingTtsMinBreakChars,
          thaiMaxChars: devCfg.streamingTtsThaiMaxChars,
        }
      );
      if (!emit) break;
      state.pendingTtsAppend = remainder;
      ttsClient.appendText(state.turnId, emit);
    }
  };

  const runPolishAndSpeak = async (
    state: DirectTurnRuntimeState,
    directText: string,
    sourceLang: LanguageCode,
    targetLang: LanguageCode
  ): Promise<void> => {
    if (state.completed || host.isClosedOrAborted()) return;
    state.fallbackInFlight = true;
    let spokenText = directText;
    let usedPolished = false;

    try {
      const directVerdict = evaluateTranslationGuardrail({
        sourceText: state.sourceText,
        outputText: directText,
        targetLang,
        sourceLang,
      });
      if (!directVerdict.ok) {
        host.emitGuardrailEvent({
          turnId: state.turnId,
          targetLang,
          reason: directVerdict.reason ?? 'meta_commentary',
          detail: directVerdict.detail,
          action: 'rejected',
        });
        if (state.ttsStarted && !state.ttsSettled) {
          host.getExistingSonioxTtsClient()?.cancelTurn(state.turnId);
          state.ttsSettled = true;
        }
        finalizeTurnNow(state, true);
        return;
      }

      const currentLagMs = host.getCurrentSttLagMs?.() ?? 0;
      const shouldShedPolish = currentLagMs > 1_200;
      if (canAttemptGeminiTextFallback() && state.sourceText.trim() && !shouldShedPolish) {
        try {
          const speakerGender = resolveSonioxFastSpeakerGender({
            sourceLang,
            enSpeakerGender: host.getEnSpeakerGender(),
            thSpeakerGender: host.getThSpeakerGender(),
          });
          const polished = await polishRegisterTranslation({
            sourceText: state.sourceText,
            sourceLang,
            targetLang,
            tone: host.getTone(),
            speakerGender,
            partnerLanguage: host.params.partnerLang,
            partnerProfile: host.getPartnerProfile(),
            verifiedContext: host.contextTracker.getRecent(3),
            maxLatencyMs: 1_400,
            singleAttempt: true,
            signal: state.textAbortController.signal,
          });
          if (
            polished.translation.trim() &&
            !state.completed &&
            !host.isClosedOrAborted()
          ) {
            const polishedVerdict = evaluateTranslationGuardrail({
              sourceText: state.sourceText,
              outputText: polished.translation,
              targetLang,
              sourceLang,
            });
            if (polishedVerdict.ok) {
              spokenText = polished.translation.trim();
              usedPolished = true;
            } else {
              host.emitGuardrailEvent({
                turnId: state.turnId,
                targetLang,
                reason: polishedVerdict.reason ?? 'meta_commentary',
                detail: polishedVerdict.detail,
                action: 'fallback',
              });
            }
          }
        } catch (polishErr) {
          if (polishErr instanceof TranslationGuardrailError) {
            host.emitGuardrailEvent({
              turnId: state.turnId,
              targetLang,
              reason: polishErr.reason,
              detail: polishErr.detail,
              action: 'fallback',
            });
          } else if (!state.textAbortController.signal.aborted) {
            console.warn(
              '[UnifiedLiveBridge][SonioxDirect] Register polish unavailable; speaking direct Soniox translation:',
              polishErr instanceof Error ? polishErr.message : polishErr
            );
          }
        }
      }

      if (state.completed || host.isClosedOrAborted()) return;
      if (usedPolished && spokenText !== directText) {
        host.replaceOutputTranscript?.(spokenText, state.turnId);
      }
      state.finalTranslatedText = spokenText;
      state.usedFallback = usedPolished;
      state.fallbackModel = usedPolished ? 'gemini-3.5-flash-lite' : undefined;
      host.contextTracker.push({
        speaker: sourceLang,
        originalText: state.sourceText,
        translatedText: spokenText,
      });

      state.fallbackInFlight = false;
      if (!canStreamVoiceForState(state)) {
        finalizeTurnNow(state, !state.emittedAnyOutput);
        return;
      }
      if (useSonioxPrimary) {
        startSonioxTtsStream(state, spokenText, true);
        maybeCompleteOrFallbackTts(state);
      } else {
        await runGeminiPrimaryTtsWithSonioxFallback(state, spokenText);
      }
    } finally {
      state.fallbackInFlight = false;
    }
  };

  const runFallbackTextAndVoice = async (
    state: DirectTurnRuntimeState
  ): Promise<void> => {
    if (
      state.completed ||
      state.fallbackInFlight ||
      host.isClosedOrAborted() ||
      !state.sourceText.trim() ||
      !state.sourceLang ||
      !state.targetLang
    ) {
      finalizeTurnNow(state, true);
      return;
    }

    // Never attempt Gemini LLM fallback when GEMINI_API_KEY is absent or model fallback is disabled!
    const devCfg = host.getDevConfig();
    if (!devCfg.allowModelFallback || !canAttemptGeminiTextFallback()) {
      if (!canAttemptGeminiTextFallback()) {
        console.warn(
          '[UnifiedLiveBridge][SonioxDirect] Skipping Gemini text fallback (GEMINI_API_KEY not configured).'
        );
      }
      finalizeTurnNow(state, true);
      return;
    }

    state.fallbackInFlight = true;
    host.emitTurnProgress(state.turnId);

    const { sourceLang, targetLang } = state;
    const currentTone = host.getTone();
    const currentEnGender = host.getEnSpeakerGender();
    const currentThGender = host.getThSpeakerGender();
    const speakerGender = resolveSonioxFastSpeakerGender({
      sourceLang,
      enSpeakerGender: currentEnGender,
      thSpeakerGender: currentThGender,
    });
    const directionLock: 'to-th' | 'to-partner' =
      targetLang === 'th' ? 'to-th' : 'to-partner';

    try {
      const systemInstruction = applyPartnerProfileToInstruction(
        buildSonioxToGeminiLiveSystemInstruction({
          partnerLang: host.params.partnerLang,
          tone: currentTone,
          enSpeakerGender: currentEnGender,
          thSpeakerGender: currentThGender,
          enSpeakerName: host.params.enSpeakerName,
          thSpeakerName: host.params.thSpeakerName,
          speakerMemory: host.getEffectiveSpeakerMemory(),
          scenePreset: host.getScenePreset(),
          outputMode: 'text',
          directionLock,
        }),
        host.getPartnerProfile()
      );
      const turnPrompt = buildSonioxToGeminiLiveTurnPrompt({
        text: state.sourceText,
        sourceLang,
        targetLang,
        tone: currentTone,
        speakerGender,
      });

      const devOverrides = host.getDevOverrides();
      const ctxLimit =
        devOverrides.maxContextTurns !== undefined ? devCfg.maxContextTurns : 2;
      const res = await streamTextFn({
        systemInstruction,
        turnPrompt,
        recentContext: ctxLimit > 0 ? host.contextTracker.getRecent(ctxLimit) : [],
        maxContextTurns: ctxLimit,
        ...(devCfg.geminiThinkingLevel !== 'auto'
          ? { primaryThinkingLevel: devCfg.geminiThinkingLevel }
          : {}),
        ...(typeof devCfg.geminiTemperature === 'number'
          ? { temperature: devCfg.geminiTemperature }
          : {}),
        signal: state.textAbortController.signal,
        isAborted: () =>
          host.isClosedOrAborted() || state.textAbortController.signal.aborted,
        onTextDelta: () => {
          // Buffer fallback text until full validation passes so zero invalid output leaks
        },
      });

      if (
        host.isClosedOrAborted() ||
        state.completed ||
        state.textAbortController.signal.aborted
      ) {
        return;
      }

      const cleanFallback = cleanLiveTranscript(res.fullText);
      const fallbackGuardrail = cleanFallback
        ? evaluateTranslationGuardrail({
            sourceText: state.sourceText,
            outputText: cleanFallback,
            targetLang,
            sourceLang,
          })
        : null;
      if (fallbackGuardrail && !fallbackGuardrail.ok) {
        host.emitGuardrailEvent({
          turnId: state.turnId,
          targetLang,
          reason: fallbackGuardrail.reason ?? 'meta_commentary',
          detail: fallbackGuardrail.detail,
          action: 'rejected',
        });
      }
      if (
        !res.producedOutput ||
        !cleanFallback ||
        (fallbackGuardrail && !fallbackGuardrail.ok) ||
        isInvalidFastTranslationFinal({
          outputText: cleanFallback,
          sourceText: state.sourceText,
          targetLang,
          partnerLang: host.params.partnerLang,
        })
      ) {
        finalizeTurnNow(state, true);
        return;
      }

      state.finalTranslatedText = cleanFallback;
      state.usedFallback = true;
      state.fallbackModel =
        typeof res.model === 'string' && res.model.trim()
          ? res.model
          : 'gemini-4-helium';
      if (typeof res.ttftMs === 'number' && Number.isFinite(res.ttftMs)) {
        state.fallbackTtftMs = Math.round(res.ttftMs);
      }
      if (typeof res.durationMs === 'number' && Number.isFinite(res.durationMs)) {
        state.fallbackDurationMs = Math.round(res.durationMs);
      }
      state.outputReleased = true;
      state.heldOutputPrefix = '';
      emitValidatedOutput(state, cleanFallback);
      host.contextTracker.push({
        speaker: sourceLang,
        originalText: state.sourceText,
        translatedText: cleanFallback,
      });

      if (!canStreamVoiceForState(state)) {
        finalizeTurnNow(state, false);
        return;
      }

      if (useSonioxPrimary) {
        const ttsResult = await runSonioxSingleShotTts(
          state,
          cleanFallback,
          (chunk) => {
            if (!canStreamVoiceForState(state)) return;
            state.hadAudibleAudio = true;
            host.audioSequencer.pushAudio(state.turnId, chunk);
          }
        );
        if (host.isClosedOrAborted() || state.completed) return;

        if (
          !ttsResult.receivedAudio &&
          !state.hadAudibleAudio &&
          canStreamVoiceForState(state) &&
          host.getDevConfig().allowTtsFallback &&
          canAttemptGeminiTts()
        ) {
          await runGeminiSpeechForState(state, cleanFallback, true, (chunk) => {
            if (!canStreamVoiceForState(state)) return;
            state.hadAudibleAudio = true;
            host.audioSequencer.pushAudio(state.turnId, chunk);
          });
        }
        if (!host.isClosedOrAborted()) {
          finalizeTurnNow(state, false);
        }
        return;
      }

      // Gemini 3.8 primary TTS mode for fallback text
      state.fallbackInFlight = false;
      await runGeminiPrimaryTtsWithSonioxFallback(state, cleanFallback);
    } catch (err) {
      if (!state.textAbortController.signal.aborted) {
        console.warn(
          '[UnifiedLiveBridge][SonioxDirect] Fallback translation failed:',
          err instanceof Error ? err.message : err
        );
      }
      if (!host.isClosedOrAborted()) {
        finalizeTurnNow(state, !state.emittedAnyOutput);
      }
    } finally {
      state.fallbackInFlight = false;
    }
  };

  const resolveFastSettleTuning = () => {
    const devCfg = host.getDevConfig();
    const devOverrides = host.getDevOverrides();
    return {
      trailingSettleMs:
        devOverrides.fastTrailingSettleMs !== undefined
          ? devCfg.fastTrailingSettleMs
          : options.trailingSettleMs ?? FAST_TRANSLATION_TRAILING_SETTLE_MS,
      maxSettleMs:
        devOverrides.fastMaxSettleMs !== undefined
          ? devCfg.fastMaxSettleMs
          : options.maxSettleMs ?? FAST_TRANSLATION_MAX_SETTLE_MS,
    };
  };

  const initialFastTuning = resolveFastSettleTuning();
  const fastCoordinator = new FastLiveTranslationCoordinator({
    trailingSettleMs: initialFastTuning.trailingSettleMs,
    maxSettleMs: initialFastTuning.maxSettleMs,
    waitAfterEndMs: options.waitAfterEndMs,
    manualFinalizeSettleMs: options.manualFinalizeSettleMs,
    manualFinalizeMaxSettleMs: options.manualFinalizeMaxSettleMs,
    manualFinalizeWaitEmptyMs: options.manualFinalizeWaitEmptyMs,
    callbacks: {
      onOutputTranscript: (delta, turnId, langs) => {
        if (host.isClosedOrAborted() || !delta) return;
        const state = getOrCreateTurnState(turnId);
        if (state.completed) return;
        const resolved = langs ?? host.getTurnLanguages(turnId);
        if (resolved) {
          state.sourceLang = resolved.sourceLang;
          state.targetLang = resolved.targetLang;
          host.setTurnLanguages(turnId, resolved);
        }
        state.rawSonioxOutput += delta;

        if (state.outputReleased) {
          if (
            state.targetLang &&
            isInvalidFastTranslationMidStream({
              outputText: state.rawSonioxOutput,
              sourceText: state.sourceText,
              targetLang: state.targetLang,
              partnerLang: host.params.partnerLang,
            })
          ) {
            return;
          }
          emitValidatedOutput(state, delta);
          return;
        }

        // Zero-latency target-script prefix gate: release immediately (0ms) once target
        // script appears and mid-stream validation passes; hold ONLY zero-target-script
        // prefixes (e.g. leading loanwords or same-language echoes) or unresolved langs.
        state.heldOutputPrefix += delta;
        if (!state.targetLang || !state.sourceLang) return;
        if (
          isInvalidFastTranslationMidStream({
            outputText: state.heldOutputPrefix,
            sourceText: state.sourceText,
            targetLang: state.targetLang,
            partnerLang: host.params.partnerLang,
          })
        ) {
          return;
        }
        if (passesFastPrefixGate(state.heldOutputPrefix, state.targetLang)) {
          const flush = state.heldOutputPrefix;
          state.heldOutputPrefix = '';
          state.outputReleased = true;
          emitValidatedOutput(state, flush);
        }
      },
      onStartTts: ({ turnId, sourceLang, targetLang, initialText }) => {
        if (host.isClosedOrAborted()) return;
        const state = getOrCreateTurnState(turnId);
        if (state.completed) return;

        state.sourceLang = sourceLang;
        state.targetLang = targetLang;
        if (!state.sourceText) {
          state.sourceText = turnSourceTextById.get(turnId) ?? '';
        }
        host.setTurnLanguages(turnId, { sourceLang, targetLang });
        host.emitTurnProgress(turnId);

        const cleanInitial = cleanLiveTranscript(initialText).trim();
        if (
          !cleanInitial ||
          isInvalidFastTranslationMidStream({
            outputText: cleanInitial,
            sourceText: state.sourceText,
            targetLang,
            partnerLang: host.params.partnerLang,
          }) ||
          !passesFastPrefixGate(cleanInitial, targetLang)
        ) {
          return;
        }

        if (!state.outputReleased && state.heldOutputPrefix) {
          const flush = state.heldOutputPrefix;
          state.heldOutputPrefix = '';
          state.outputReleased = true;
          emitValidatedOutput(state, flush);
        }

        if (isPolishMode) {
          return;
        }
        if (useSonioxPrimary) {
          startSonioxTtsStream(state, cleanInitial, false);
        }
      },
      onAppendTts: (turnId, delta) => {
        if (host.isClosedOrAborted() || !delta) return;
        const state = turnStates.get(turnId);
        if (!state || state.completed || !state.targetLang) return;
        if (isPolishMode) return;

        if (!useSonioxPrimary) {
          if (!state.outputReleased && state.heldOutputPrefix) {
            const candidate = cleanLiveTranscript(state.rawSonioxOutput).trim();
            if (
              candidate &&
              !isInvalidFastTranslationMidStream({
                outputText: candidate,
                sourceText: state.sourceText,
                targetLang: state.targetLang,
                partnerLang: host.params.partnerLang,
              }) &&
              passesFastPrefixGate(candidate, state.targetLang)
            ) {
              const flush = state.heldOutputPrefix;
              state.heldOutputPrefix = '';
              state.outputReleased = true;
              emitValidatedOutput(state, flush);
            }
          }
          return;
        }

        if (!state.ttsStarted) {
          const candidate = cleanLiveTranscript(state.rawSonioxOutput).trim();
          if (
            candidate &&
            !isInvalidFastTranslationMidStream({
              outputText: candidate,
              sourceText: state.sourceText,
              targetLang: state.targetLang,
              partnerLang: host.params.partnerLang,
            }) &&
            passesFastPrefixGate(candidate, state.targetLang)
          ) {
            if (!state.outputReleased && state.heldOutputPrefix) {
              const flush = state.heldOutputPrefix;
              state.heldOutputPrefix = '';
              state.outputReleased = true;
              emitValidatedOutput(state, flush);
            }
            startSonioxTtsStream(state, candidate, false);
          }
          return;
        }

        if (!canStreamVoiceForState(state) || state.ttsSettled) {
          return;
        }
        state.pendingTtsAppend += delta;
        flushPendingSonioxTtsChunks(state, false);
      },
      onFinishTts: (turnId, fullText) => {
        if (host.isClosedOrAborted()) return;
        const state = turnStates.get(turnId);
        if (!state || state.completed) return;

        const cleanFull = cleanLiveTranscript(fullText).trim();
        state.textFinished = true;
        state.finalTranslatedText = cleanFull;

        const storedLangs = host.getTurnLanguages(turnId);
        const targetLang = state.targetLang ?? storedLangs?.targetLang;
        const sourceLang = state.sourceLang ?? storedLangs?.sourceLang;
        if (sourceLang && targetLang) {
          state.sourceLang = sourceLang;
          state.targetLang = targetLang;
        }

        const isFinalInvalid =
          !cleanFull ||
          !targetLang ||
          isInvalidFastTranslationFinal({
            outputText: cleanFull,
            sourceText: state.sourceText,
            targetLang,
            partnerLang: host.params.partnerLang,
          });

        if (isFinalInvalid) {
          if (state.ttsStarted && !state.ttsSettled) {
            host.getExistingSonioxTtsClient()?.cancelTurn(turnId);
            state.ttsSettled = true;
          }
          if (isPolishMode) {
            host.emitGuardrailEvent({
              turnId,
              targetLang: targetLang ?? 'th',
              reason: 'meta_commentary',
              detail: 'invalid final direct output',
              action: 'rejected',
            });
            finalizeTurnNow(state, true);
            return;
          }
          if (!state.emittedAnyOutput && state.sourceText.trim()) {
            void runFallbackTextAndVoice(state);
            return;
          }
          finalizeTurnNow(state, !state.emittedAnyOutput);
          return;
        }

        if (!state.outputReleased && state.heldOutputPrefix) {
          const flush = state.heldOutputPrefix;
          state.heldOutputPrefix = '';
          state.outputReleased = true;
          emitValidatedOutput(state, flush);
        }

        if (isPolishMode && sourceLang && targetLang) {
          void runPolishAndSpeak(state, cleanFull, sourceLang, targetLang);
          return;
        }

        if (sourceLang && state.sourceText.trim()) {
          host.contextTracker.push({
            speaker: sourceLang,
            originalText: state.sourceText,
            translatedText: cleanFull,
          });
        }

        if (!canStreamVoiceForState(state)) {
          if (state.ttsStarted && !state.ttsSettled) {
            host.getExistingSonioxTtsClient()?.cancelTurn(turnId);
            state.ttsSettled = true;
          }
          finalizeTurnNow(state, !state.emittedAnyOutput);
          return;
        }

        if (!useSonioxPrimary) {
          void runGeminiPrimaryTtsWithSonioxFallback(state, cleanFull);
          return;
        }

        if (!state.ttsStarted) {
          startSonioxTtsStream(state, cleanFull, true);
        } else if (!state.ttsSettled) {
          flushPendingSonioxTtsChunks(state, true);
          host.getOrCreateSonioxTtsClient().finishText(turnId);
        }

        maybeCompleteOrFallbackTts(state);
      },
      onTurnEmpty: (turnId, langs) => {
        if (host.isClosedOrAborted()) return;
        const state = getOrCreateTurnState(turnId);
        if (state.completed) return;
        state.sourceLang = langs.sourceLang;
        state.targetLang = langs.targetLang;
        if (!state.sourceText) {
          state.sourceText = turnSourceTextById.get(turnId) ?? '';
        }
        host.setTurnLanguages(turnId, langs);
        state.textFinished = true;

        if (!state.emittedAnyOutput && state.sourceText.trim()) {
          void runFallbackTextAndVoice(state);
          return;
        }
        finalizeTurnNow(state, true);
      },
    },
  });

  return {
    get modelName() {
      return buildLiveSessionModelName(
        host.params.liveModel,
        host.getIsTextOnly(),
        useSonioxPrimary ? 'soniox-tts-rt-v2' : 'gemini-3.8-tts'
      );
    },
    onSttConnected: () => {
      if (useSonioxPrimary && !host.getIsTextOnly()) {
        host.getOrCreateSonioxTtsClient().prewarm();
      }
    },
    handleRawSttMessage: (
      msg: SonioxStreamMessage,
      pushOriginalMessage: (originalMsg: SonioxStreamMessage) => void
    ) => {
      if (host.isClosedOrAborted()) return;
      if (msg.error_message || typeof msg.error_code === 'number') {
        pushOriginalMessage(msg);
        return;
      }

      const rawTokens = Array.isArray(msg.tokens) ? msg.tokens : [];
      if (rawTokens.length === 0) {
        // Still forward empty token frames so provisional retractions and
        // `final_audio_proc_ms` updates run through the shared spine.
        pushOriginalMessage(msg);
        return;
      }

      const segmented = segmentSonioxFastFrameTokens(
        rawTokens,
        host.params.partnerLang,
        laneMode,
        lastFastLane
      );
      lastFastLane = segmented.lastLane;

      for (const segment of segmented.segments) {
        if (host.isClosedOrAborted()) return;

        // Seal any prior dispatched turn whenever new speech enters a lane (even echo-held)
        for (const speechLane of segment.activeSpeechLanes) {
          fastCoordinator.noteLaneSpeechActivity(speechLane);
        }

        if (segment.originalTokens.length > 0) {
          pushOriginalMessage({
            ...msg,
            tokens: segment.originalTokens,
          });
        }

        for (const [lane, delta] of segment.finalizedTranslationsByLane) {
          if (!delta) continue;
          const langs = host.resolveLangPairForLane(lane);
          fastCoordinator.pushTranslationDelta(lane, delta, langs);
        }
      }
    },
    onInputTranscriptEmitted: (lane, turnId, langs) => {
      const resolvedLane: SonioxLaneId =
        lane ?? (laneMode ? 'partner' : 'all');
      if (langs) {
        host.setTurnLanguages(turnId, langs);
      }
      fastCoordinator.noteInputEmitted(resolvedLane, turnId, langs);
    },
    onEchoDropped: (lane, turnId) => {
      fastCoordinator.noteEchoDropped(lane);
      cleanupDroppedTurnState(turnId);
    },
    onTurnDropped: (lane, turnId) => {
      fastCoordinator.noteEchoDropped(lane ?? (laneMode ? 'partner' : 'all'));
      cleanupDroppedTurnState(turnId);
    },
    onTurnDispatched: (task) => {
      const resolvedLane: SonioxLaneId =
        task.lane ?? (laneMode ? 'partner' : 'all');
      const { sourceLang, targetLang } = task.langs;
      host.setTurnLanguages(task.turnId, task.langs);
      turnSourceTextById.set(task.turnId, task.cleanedOriginal);

      const state = getOrCreateTurnState(task.turnId);
      state.sourceLang = sourceLang;
      state.targetLang = targetLang;
      state.sourceText = task.cleanedOriginal;
      state.enqueuedAt = task.enqueuedAt;

      fastCoordinator.onTurnDispatched({
        laneId: resolvedLane,
        turnId: task.turnId,
        sourceLang,
        targetLang,
        immediateFinalize: task.turn.reason === 'finalize',
      });
    },
    emitTurnProgressTick: () => {
      for (const state of turnStates.values()) {
        if (!state.completed) {
          host.emitTurnProgress(state.turnId);
        }
      }
    },
    onVoiceOutputUpdate: (muted) => {
      if (muted) {
        host.clearClientPlaybackDeadline();
        const cancelled = host.audioSequencer.cancelAll();
        for (const id of cancelled) {
          host.markTurnAudioCancelled(id);
          turnStates.get(id)?.ttsAbortController.abort();
        }
        for (const state of turnStates.values()) {
          host.markTurnAudioCancelled(state.turnId);
          state.ttsAbortController.abort();
        }
        host.getExistingSonioxTtsClient()?.cancelAll();
        host.pruneCancelledTurnIds();
        host.echoTracker.notePlaybackCancelled();
      } else if (!host.isClosedOrAborted() && useSonioxPrimary) {
        host.getOrCreateSonioxTtsClient().prewarm();
      }
    },
    onDevConfigUpdate: () => {
      fastCoordinator.updateTuning(resolveFastSettleTuning());
    },
    onCancelPlayback: (turnId) => {
      host.clearClientPlaybackDeadline();
      const sonioxTtsClient = host.getExistingSonioxTtsClient();
      const cancelled = host.audioSequencer.cancelAll();
      for (const id of cancelled) {
        host.markTurnAudioCancelled(id);
        sonioxTtsClient?.cancelTurn(id);
        turnStates.get(id)?.ttsAbortController.abort();
      }
      if (typeof turnId === 'number' && turnId > 0) {
        host.markTurnAudioCancelled(turnId);
        sonioxTtsClient?.cancelTurn(turnId);
        turnStates.get(turnId)?.ttsAbortController.abort();
      } else {
        for (const state of turnStates.values()) {
          host.markTurnAudioCancelled(state.turnId);
          state.ttsAbortController.abort();
        }
        sonioxTtsClient?.cancelAll();
      }
      host.pruneCancelledTurnIds();
      host.echoTracker.notePlaybackCancelled();
    },
    dispose: () => {
      for (const state of turnStates.values()) {
        state.completed = true;
        state.textAbortController.abort();
        state.ttsAbortController.abort();
      }
      turnStates.clear();
      turnSourceTextById.clear();
      fastCoordinator.reset();
    },
  };
}
