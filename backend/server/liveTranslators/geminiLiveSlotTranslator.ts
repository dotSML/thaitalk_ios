import {
  Modality,
  type LiveConnectConfig,
  type LiveServerMessage,
} from '@google/genai';
import type {
  ContextMessage,
  LanguageCode,
  SpeakerGender,
} from '../shared/types/translator.ts';
import {
  estimatePcm16ChunksDurationMs,
  extractPcmChunksFromWavBase64,
} from '../shared/utils/audioCodec.ts';
import { computePcm16Base64Rms } from '../shared/utils/audioPlaybackLogic.ts';
import { buildLiveSessionModelName } from '../shared/utils/liveModels.ts';
import { DEFAULT_LIVE_STT, getLiveSttSessionPrefix, parseLiveStt } from '../shared/utils/liveSttModels.ts';
import { LIVE_CONTEXT_WINDOW_COMPRESSION } from '../shared/utils/liveProtocolLogic.ts';
import {
  LIVE_TURN_MAX_TOTAL_MS,
  computeActivityBoundedTimeoutMs,
  resolveSonioxGeminiTurnTimeoutMs,
} from '../shared/utils/requestResilience.ts';
import {
  buildSonioxToGeminiLiveSystemInstruction,
  buildSonioxToGeminiLiveTurnPrompt,
  pickSonioxGeminiSlotForTurn,
  resolveSonioxGeminiSlotPlan,
  shouldAwaitGeminiPrewarmBeforeReady,
  shouldBufferShortTurnOutput,
  type SonioxGeminiSlotConfig,
  type SonioxGeminiSlotId,
} from '../shared/utils/sonioxLiveLogic.ts';
import {
  decodedBase64ByteLength,
  evaluateLiveOutputGate,
  MAX_PENDING_BASE64_AUDIO_BYTES,
  shouldReleaseLiveOutputBuffer,
} from '../liveOutputGate.ts';
import { getGeminiBetaClient } from '../geminiClient.ts';
import type {
  ConnectUnifiedLiveBridgeOptions,
  DispatchedLiveTurnTask,
  GeminiLiveSession,
  LiveTranslatorHost,
  LiveTurnTranslator,
  OpenGeminiLiveSessionFn,
  OpenGeminiLiveSessionParams,
  UnifiedStreamTextTranslationFn,
} from '../liveBridgeTypes.ts';
import {
  TranslationGuardrailError,
  streamLiveTextTranslation,
  streamNativeSpeech,
  synthesizeNativeSpeech,
} from '../translationService.ts';
import { applyPartnerProfileToInstruction } from './liveTurnPrompts.ts';

const GEMINI_LIVE_1_MODEL = 'gemini-live-1';
const GEMINI_4_LIVE_LEGACY_FALLBACK_MODEL = 'gemini-4-live';
const GEMINI_3_8_LIVE_FALLBACK_MODEL = 'gemini-3.8-live';

const GEMINI_LIVE_CONNECT_TIMEOUT_MS = 7_000;
const GEMINI_INITIAL_PREWARM_WAIT_MS = 2_500;
const GEMINI_FIRST_ATTEMPT_NO_OUTPUT_TIMEOUT_MS = 5_500;
const GEMINI_FIRST_ATTEMPT_LONG_NO_OUTPUT_TIMEOUT_MS = 6_500;
const GEMINI_RETRY_NO_OUTPUT_TIMEOUT_MS = 8_500;
const GEMINI_SESSION_MAX_AGE_MS = 8 * 60 * 1000;
const GEMINI_SESSION_MAX_TURNS = 4;
const MAX_BUFFERED_GEMINI_AUDIO_CHUNKS = 400;
const MAX_PENDING_TURNS_PER_LANE = 6;
const FALLBACK_HTTP_TTS_TIMEOUT_MS = 10_500;

export async function openGeminiLiveTranslator(
  params: OpenGeminiLiveSessionParams
): Promise<{ session: GeminiLiveSession; model: string }> {
  const ai = getGeminiBetaClient();
  const voiceName = params.slotConfig.voiceName;

  const systemInstruction = applyPartnerProfileToInstruction(
    buildSonioxToGeminiLiveSystemInstruction({
      partnerLang: params.sessionParams.partnerLang,
      tone: params.tone,
      enSpeakerGender: params.enSpeakerGender,
      thSpeakerGender: params.thSpeakerGender,
      enSpeakerName: params.sessionParams.enSpeakerName,
      thSpeakerName: params.sessionParams.thSpeakerName,
      speakerMemory: params.speakerMemory ?? params.sessionParams.speakerMemory,
      recentContext: params.recentContext,
      scenePreset: params.scenePreset ?? params.sessionParams.scenePreset,
      directionLock: params.slotConfig.directionLock,
      ...(params.sessionParams.partnerProfile?.relationshipPreset
        ? {
            relationshipPreset:
              params.sessionParams.partnerProfile.relationshipPreset,
          }
        : {}),
    }),
    params.sessionParams.partnerProfile,
    {
      speakerGender:
        params.slotConfig.directionLock === 'to-th'
          ? params.enSpeakerGender
          : params.slotConfig.directionLock === 'to-partner'
          ? params.thSpeakerGender
          : undefined,
      ...(params.slotConfig.directionLock
        ? { directionLock: params.slotConfig.directionLock }
        : {}),
      tone: params.tone,
    }
  );

  const config: LiveConnectConfig = {
    responseModalities: [Modality.AUDIO],
    speechConfig: {
      voiceConfig: {
        prebuiltVoiceConfig: { voiceName },
      },
    },
    systemInstruction,
    outputAudioTranscription: {},
    contextWindowCompression: {
      triggerTokens: LIVE_CONTEXT_WINDOW_COMPRESSION.triggerTokens,
      slidingWindow: {
        targetTokens:
          LIVE_CONTEXT_WINDOW_COMPRESSION.slidingWindow.targetTokens,
      },
    },
  };

  const candidateModels =
    params.allowModelFallback === false
      ? [GEMINI_LIVE_1_MODEL]
      : [
          GEMINI_LIVE_1_MODEL,
          GEMINI_4_LIVE_LEGACY_FALLBACK_MODEL,
          GEMINI_3_8_LIVE_FALLBACK_MODEL,
        ];
  let lastError: unknown;

  for (const model of candidateModels) {
    if (params.isAborted()) {
      throw new Error('Client disconnected during Gemini Live setup.');
    }
    try {
      const session = await new Promise<GeminiLiveSession>(
        (resolve, reject) => {
          let settled = false;
          let handedOff = false;
          let liveSession: GeminiLiveSession | null = null;
          const earlyRuntimeMessages: LiveServerMessage[] = [];

          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            try {
              liveSession?.close();
            } catch {
              // Ignore
            }
            reject(new Error(`Gemini Live (${model}) setup timed out.`));
          }, GEMINI_LIVE_CONNECT_TIMEOUT_MS);

          const failSetup = (err: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try {
              liveSession?.close();
            } catch {
              // Ignore
            }
            reject(err);
          };

          ai.live
            .connect({
              model,
              config,
              callbacks: {
                onopen: () => {},
                onmessage: (message: LiveServerMessage) => {
                  if (!handedOff) {
                    if (!settled && !message.setupComplete) {
                      earlyRuntimeMessages.push(message);
                    }
                    return;
                  }
                  params.onMessage(message);
                },
                onerror: (err: ErrorEvent) => {
                  if (!settled) {
                    failSetup(
                      new Error(
                        err.message || `Gemini Live (${model}) handshake error.`
                      )
                    );
                    return;
                  }
                  if (!handedOff) return;
                  console.warn(
                    `[UnifiedLiveBridge][GeminiLive] Gemini Live (${model}) runtime error:`,
                    err.message || err
                  );
                  params.onError(err);
                },
                onclose: (ev: CloseEvent) => {
                  if (!settled) {
                    failSetup(
                      new Error(
                        `Gemini Live (${model}) closed during setup (code=${
                          ev?.code ?? 'unknown'
                        }${ev?.reason ? `: ${ev.reason}` : ''}).`
                      )
                    );
                    return;
                  }
                  if (!handedOff) return;
                  params.onClose();
                },
              },
            })
            .then((s) => {
              liveSession = s;
              if (settled || params.isAborted()) {
                const wasSettled = settled;
                settled = true;
                clearTimeout(timer);
                try {
                  s.close();
                } catch {
                  // Ignore
                }
                if (!wasSettled) {
                  reject(
                    new Error('Client disconnected during Gemini Live setup.')
                  );
                }
                return;
              }
              settled = true;
              handedOff = true;
              clearTimeout(timer);
              resolve(s);
              if (earlyRuntimeMessages.length > 0) {
                queueMicrotask(() => {
                  if (params.isAborted()) return;
                  for (const earlyMsg of earlyRuntimeMessages) {
                    params.onMessage(earlyMsg);
                  }
                });
              }
            })
            .catch((err) => {
              failSetup(
                err instanceof Error
                  ? err
                  : new Error(`Gemini Live (${model}) connect failed.`)
              );
            });
        }
      );

      return { session, model };
    } catch (err) {
      lastError = err;
      console.warn(
        `[UnifiedLiveBridge][GeminiLive] Gemini Live translator (${model}) unavailable:`,
        err instanceof Error ? err.message : err
      );
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error('Unable to open Gemini Live 1 translation session.');
}

interface PendingGeminiTurn {
  turnId: number;
  slotId: SonioxGeminiSlotId;
  targetLang: LanguageCode;
  sourceText: string;
  recentContext: ContextMessage[];
  holdUntilTurnComplete: boolean;
  openingBufferOpen: boolean;
  bufferedTranscripts: string[];
  bufferedAudioChunks: string[];
  bufferedAudioBytes: number;
  emittedAnyOutput: boolean;
  rejectedMeta: boolean;
  hadSpeech: boolean;
  audioDurationMs: number;
  producedOutput: boolean;
  outputText: string;
  sourceCharCount: number;
  startedAt: number;
  firstOutputAt: number | null;
  firstAudioAt: number | null;
  timer: ReturnType<typeof setTimeout> | null;
  refreshTimer: () => void;
  finish: (result: {
    producedOutput: boolean;
    failed: boolean;
    rejectedMeta: boolean;
    emittedAnyOutput: boolean;
    hadSpeech: boolean;
    audioDurationMs: number;
    outputText: string;
    firstOutputAt: number | null;
    firstAudioAt: number | null;
  }) => void;
}

interface GeminiTranslatorSlotState {
  config: SonioxGeminiSlotConfig;
  session: GeminiLiveSession | null;
  connectInFlight: Promise<GeminiLiveSession | null> | null;
  sessionGen: number;
  openedAt: number;
  turnCount: number;
  needsRotation: boolean;
  retireAfterTurn: boolean;
  modelName: string;
}

/**
 * Single-hop native voice-to-voice translator executor (`gemini-live-1`, fallback `gemini-4-live`, `gemini-3.8-live`):
 * - Persistent voice-locked & direction-locked slot pool (`'shared'` or `'to-th'` + `'to-partner'`).
 * - 4-turn / 8-min slot rotation, `goAway` rotation, and tone/gender/memory rotation.
 * - Pre-emit opening validation buffer catching wrong-language drift, meta-commentary,
 *   stale context parroting, and audio-without-text.
 * - Silent text-without-audio & sub-150ms glitch fallback via streaming `streamNativeSpeech`
 *   (or DI-injected `synthesizeFallbackSpeech`).
 * - When `textOnly=1`, bypasses `gemini-live-1` slots completely and streams via
 *   `streamLiveTextTranslation`.
 */
export function createGeminiLiveSlotTranslator(
  host: LiveTranslatorHost,
  options: ConnectUnifiedLiveBridgeOptions
): LiveTurnTranslator {
  const openGeminiSessionFn: OpenGeminiLiveSessionFn =
    options.openGeminiSession ?? openGeminiLiveTranslator;
  const streamTextFallbackFn: UnifiedStreamTextTranslationFn =
    options.streamTextTranslation ?? streamLiveTextTranslation;
  const streamTtsFallbackFn = options.streamNativeSpeech ?? streamNativeSpeech;
  const synthesizeSpeechFallbackFn =
    options.synthesizeFallbackSpeech ?? synthesizeNativeSpeech;
  const useCustomSynthesizeFallback = Boolean(
    options.synthesizeFallbackSpeech && !options.streamNativeSpeech
  );

  const createSlotState = (
    config: SonioxGeminiSlotConfig
  ): GeminiTranslatorSlotState => ({
    config,
    session: null,
    connectInFlight: null,
    sessionGen: 0,
    openedAt: 0,
    turnCount: 0,
    needsRotation: false,
    retireAfterTurn: false,
    modelName: GEMINI_LIVE_1_MODEL,
  });

  const buildSlotPlan = (
    enGender: SpeakerGender,
    thGender: SpeakerGender
  ): SonioxGeminiSlotConfig[] =>
    resolveSonioxGeminiSlotPlan({
      direction: host.params.direction,
      enSpeakerGender: enGender,
      thSpeakerGender: thGender,
      voiceEnToThOverride: host.resolveGeminiVoiceOverride('th'),
      voiceThToPartnerOverride: host.resolveGeminiVoiceOverride(
        host.params.partnerLang
      ),
    });

  const geminiSlots = new Map<SonioxGeminiSlotId, GeminiTranslatorSlotState>();
  for (const cfg of buildSlotPlan(
    host.getEnSpeakerGender(),
    host.getThSpeakerGender()
  )) {
    geminiSlots.set(cfg.id, createSlotState(cfg));
  }

  let primaryGeminiModelName = GEMINI_LIVE_1_MODEL;
  let initialPrewarmPromises: Array<Promise<GeminiLiveSession | null>> = [];
  const activeGeminiTurns = new Map<SonioxGeminiSlotId, PendingGeminiTurn>();
  const turnQueues = new Map<LanguageCode, Promise<void>>();
  const pendingTurnsByQueue = new Map<LanguageCode, number>();
  const queuedTurnIdsByQueue = new Map<LanguageCode, Set<number>>();
  const activeFallbackTtsControllers = new Map<number, AbortController>();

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

  const emitAudioChunk = (chunk: string, turnId: number) => {
    if (host.isTurnAudioCancelled(turnId)) return;
    host.audioSequencer.pushAudio(turnId, chunk);
  };

  const invalidateSlot = (
    slot: GeminiTranslatorSlotState,
    targetSession?: GeminiLiveSession | null
  ) => {
    const isCurrent = !targetSession || slot.session === targetSession;
    const toClose = targetSession ?? slot.session;
    if (isCurrent) {
      slot.sessionGen += 1;
      slot.session = null;
      slot.connectInFlight = null;
      slot.openedAt = 0;
      slot.turnCount = 0;
      slot.needsRotation = false;
    }
    if (toClose) {
      try {
        toClose.close();
      } catch {
        // Ignore close errors
      }
    }
    if (slot.retireAfterTurn && geminiSlots.get(slot.config.id) === slot) {
      geminiSlots.delete(slot.config.id);
    }
  };

  const invalidateAllSlots = () => {
    for (const slot of geminiSlots.values()) {
      invalidateSlot(slot);
    }
  };

  const settleActiveGeminiTurn = (
    slotId: SonioxGeminiSlotId,
    failed: boolean
  ) => {
    const active = activeGeminiTurns.get(slotId);
    if (!active) return;
    activeGeminiTurns.delete(slotId);
    if (active.timer) {
      clearTimeout(active.timer);
      active.timer = null;
    }
    active.finish({
      producedOutput: active.rejectedMeta
        ? false
        : active.openingBufferOpen
        ? active.emittedAnyOutput
        : active.producedOutput,
      failed,
      rejectedMeta: active.rejectedMeta,
      emittedAnyOutput: active.emittedAnyOutput,
      hadSpeech: active.hadSpeech,
      audioDurationMs: active.audioDurationMs,
      outputText: active.outputText.trim(),
      firstOutputAt: active.firstOutputAt,
      firstAudioAt: active.firstAudioAt,
    });
  };

  const settleAllActiveGeminiTurns = (failed: boolean) => {
    for (const slotId of Array.from(activeGeminiTurns.keys())) {
      settleActiveGeminiTurn(slotId, failed);
    }
  };

  const handleGeminiLiveMessage = (
    slot: GeminiTranslatorSlotState,
    sessionGen: number,
    message: LiveServerMessage
  ) => {
    if (host.isClosedOrAborted() || sessionGen !== slot.sessionGen) return;

    if (message.goAway) {
      slot.needsRotation = true;
      if (!activeGeminiTurns.has(slot.config.id)) {
        invalidateSlot(slot);
        if (
          !slot.retireAfterTurn &&
          !host.getIsTextOnly() &&
          !host.isClosedOrAborted() &&
          geminiSlots.get(slot.config.id) === slot
        ) {
          void ensureGeminiSession(slot.config.id, false);
        }
      }
    }

    const content = message.serverContent;
    if (!content) return;

    const active = activeGeminiTurns.get(slot.config.id);
    if (!active) return;

    let sawActivity = false;
    const isTextOnly = host.getIsTextOnly();

    const flushOpeningBuffer = () => {
      active.openingBufferOpen = false;
      for (const chunk of active.bufferedTranscripts) {
        active.emittedAnyOutput = true;
        host.emitOutputTranscript(chunk, active.turnId);
      }
      if (!host.getIsTextOnly() && !host.isTurnAudioCancelled(active.turnId)) {
        for (const audioChunk of active.bufferedAudioChunks) {
          active.emittedAnyOutput = true;
          emitAudioChunk(audioChunk, active.turnId);
        }
      }
      active.bufferedTranscripts = [];
      active.bufferedAudioChunks = [];
      active.bufferedAudioBytes = 0;
    };

    if (content.outputTranscription?.text) {
      if (active.firstOutputAt === null) {
        active.firstOutputAt = Date.now();
      }
      active.producedOutput = true;
      active.outputText += content.outputTranscription.text;
      sawActivity = true;
      const transcriptGate = evaluateLiveOutputGate({
        outputText: active.outputText,
        sourceText: active.sourceText,
        targetLang: active.targetLang,
        partnerLang: host.params.partnerLang,
        isFinal: false,
        knownTerms: host.getKnownCopyThroughTerms(),
        recentContext: active.recentContext,
      });
      if (!transcriptGate.ok) {
        host.emitGuardrailEvent({
          turnId: active.turnId,
          targetLang: active.targetLang,
          reason: transcriptGate.reason ?? 'meta_commentary',
          ...(transcriptGate.detail ? { detail: transcriptGate.detail } : {}),
          action: 'rejected',
        });
        active.rejectedMeta = true;
        active.bufferedTranscripts = [];
        active.bufferedAudioChunks = [];
        active.bufferedAudioBytes = 0;
        if (active.emittedAnyOutput) {
          host.markTurnAudioCancelled(active.turnId);
        }
        const shouldPrewarmAfterReject =
          !slot.retireAfterTurn && !host.getIsTextOnly();
        invalidateSlot(slot);
        settleActiveGeminiTurn(slot.config.id, false);
        if (
          shouldPrewarmAfterReject &&
          !host.isClosedOrAborted() &&
          geminiSlots.get(slot.config.id) === slot
        ) {
          void ensureGeminiSession(slot.config.id, false);
        }
        return;
      }
      if (active.openingBufferOpen) {
        active.bufferedTranscripts.push(content.outputTranscription.text);
        if (
          !active.holdUntilTurnComplete &&
          shouldReleaseLiveOutputBuffer({
            outputText: active.outputText,
            sourceText: active.sourceText,
            targetLang: active.targetLang,
            partnerLang: host.params.partnerLang,
            knownTerms: host.getKnownCopyThroughTerms(),
            recentContext: active.recentContext,
          })
        ) {
          flushOpeningBuffer();
        }
      } else {
        active.emittedAnyOutput = true;
        host.emitOutputTranscript(
          content.outputTranscription.text,
          active.turnId
        );
      }
    }

    for (const part of content.modelTurn?.parts ?? []) {
      if (part.inlineData?.data) {
        sawActivity = true;
        const rms = computePcm16Base64Rms(part.inlineData.data);
        if (rms >= 0.0015 || active.hadSpeech) {
          if (rms >= 0.0015) {
            active.hadSpeech = true;
            if (active.firstAudioAt === null) {
              active.firstAudioAt = Date.now();
            }
          }
          active.audioDurationMs += estimatePcm16ChunksDurationMs(
            [part.inlineData.data],
            24000
          );
          active.producedOutput = true;
          if (!isTextOnly) {
            if (active.openingBufferOpen) {
              const nextBytes =
                active.bufferedAudioBytes +
                decodedBase64ByteLength(part.inlineData.data);
              if (
                active.bufferedAudioChunks.length <
                  MAX_BUFFERED_GEMINI_AUDIO_CHUNKS &&
                nextBytes <= MAX_PENDING_BASE64_AUDIO_BYTES
              ) {
                active.bufferedAudioChunks.push(part.inlineData.data);
                active.bufferedAudioBytes = nextBytes;
              }
            } else {
              active.emittedAnyOutput = true;
              emitAudioChunk(part.inlineData.data, active.turnId);
            }
          }
        }
      }
    }

    if (content.turnComplete || content.interrupted) {
      const trimmedFinal = active.outputText.trim();
      const finalGate = trimmedFinal
        ? evaluateLiveOutputGate({
            outputText: active.outputText,
            sourceText: active.sourceText,
            targetLang: active.targetLang,
            partnerLang: host.params.partnerLang,
            isFinal: true,
            knownTerms: host.getKnownCopyThroughTerms(),
            recentContext: active.recentContext,
          })
        : null;
      const invalidFinal =
        !active.rejectedMeta &&
        (!trimmedFinal || (finalGate !== null && !finalGate.ok));

      if (invalidFinal) {
        if (finalGate && !finalGate.ok) {
          host.emitGuardrailEvent({
            turnId: active.turnId,
            targetLang: active.targetLang,
            reason: finalGate.reason ?? 'meta_commentary',
            ...(finalGate.detail ? { detail: finalGate.detail } : {}),
            action: 'rejected',
          });
        }
        active.rejectedMeta = true;
        active.bufferedTranscripts = [];
        active.bufferedAudioChunks = [];
        active.bufferedAudioBytes = 0;
        if (active.emittedAnyOutput) {
          host.markTurnAudioCancelled(active.turnId);
        }
        slot.needsRotation = true;
      } else if (active.openingBufferOpen && !active.rejectedMeta) {
        if (
          !active.hadSpeech ||
          (trimmedFinal.length >= 12 && active.audioDurationMs < 150)
        ) {
          active.bufferedAudioChunks = [];
          active.bufferedAudioBytes = 0;
          active.hadSpeech = false;
          active.audioDurationMs = 0;
        }
        flushOpeningBuffer();
      }
      if (!active.rejectedMeta && active.producedOutput) {
        slot.turnCount += 1;
        const maxTurns =
          host.getDevOverrides().geminiLiveMaxTurns !== undefined
            ? host.getDevConfig().geminiLiveMaxTurns
            : GEMINI_SESSION_MAX_TURNS;
        if (slot.turnCount >= maxTurns) {
          slot.needsRotation = true;
        }
      }
      const shouldPrewarmAfterRotate =
        slot.needsRotation && !slot.retireAfterTurn && !host.getIsTextOnly();
      settleActiveGeminiTurn(slot.config.id, false);
      if (slot.retireAfterTurn || slot.needsRotation || host.getIsTextOnly()) {
        invalidateSlot(slot);
        if (
          shouldPrewarmAfterRotate &&
          !host.isClosedOrAborted() &&
          geminiSlots.get(slot.config.id) === slot
        ) {
          void ensureGeminiSession(slot.config.id, false);
        }
      }
      return;
    }

    if (sawActivity) {
      active.refreshTimer();
    }
  };

  const handleGeminiLiveError = (
    slot: GeminiTranslatorSlotState,
    sessionGen: number
  ) => {
    if (sessionGen !== slot.sessionGen) return;
    invalidateSlot(slot);
    settleActiveGeminiTurn(slot.config.id, true);
  };

  const handleGeminiLiveClose = (
    slot: GeminiTranslatorSlotState,
    sessionGen: number
  ) => {
    if (sessionGen !== slot.sessionGen) return;
    slot.sessionGen += 1;
    slot.session = null;
    slot.connectInFlight = null;
    slot.openedAt = 0;
    slot.turnCount = 0;
    slot.needsRotation = false;
    if (slot.retireAfterTurn && geminiSlots.get(slot.config.id) === slot) {
      geminiSlots.delete(slot.config.id);
    }
    settleActiveGeminiTurn(slot.config.id, true);
  };

  const ensureGeminiSession = async (
    slotId: SonioxGeminiSlotId,
    forceFresh = false
  ): Promise<GeminiLiveSession | null> => {
    if (host.isClosedOrAborted() || host.getIsTextOnly()) return null;
    const slot = geminiSlots.get(slotId);
    if (!slot || slot.retireAfterTurn) return null;

    const isStaleAge =
      slot.openedAt > 0 &&
      Date.now() - slot.openedAt >= GEMINI_SESSION_MAX_AGE_MS;
    if (forceFresh || slot.needsRotation || isStaleAge) {
      invalidateSlot(slot);
    }
    if (slot.session) return slot.session;
    if (slot.connectInFlight) return slot.connectInFlight;

    const nextGen = ++slot.sessionGen;
    const slotConfigSnapshot = slot.config;
    const enGenderSnapshot = host.getEnSpeakerGender();
    const thGenderSnapshot = host.getThSpeakerGender();
    const toneSnapshot = host.getTone();
    const memorySnapshot = host.getEffectiveSpeakerMemory();
    const sceneSnapshot = host.getScenePreset();

    let connectPromise: Promise<GeminiLiveSession | null> | null = null;
    connectPromise = (async (): Promise<GeminiLiveSession | null> => {
      try {
        const slotCtxLimit =
          host.getDevOverrides().maxContextTurns !== undefined
            ? host.getDevConfig().maxContextTurns
            : 2;
        const reopened = await openGeminiSessionFn({
          sessionParams: host.params,
          slotConfig: slotConfigSnapshot,
          tone: toneSnapshot,
          enSpeakerGender: enGenderSnapshot,
          thSpeakerGender: thGenderSnapshot,
          speakerMemory: memorySnapshot,
          scenePreset: sceneSnapshot,
          allowModelFallback: host.getDevConfig().allowModelFallback,
          recentContext:
            host.params.turnMode === 'manual' && slotCtxLimit > 0
              ? host.contextTracker.getRecent(slotCtxLimit).map((entry) => ({
                  speaker: entry.speaker,
                  originalText: entry.originalText.slice(0, 80),
                  translatedText: entry.translatedText.slice(0, 80),
                }))
              : undefined,
          isAborted: () => host.isClosedOrAborted(),
          onMessage: (msg) => handleGeminiLiveMessage(slot, nextGen, msg),
          onError: () => handleGeminiLiveError(slot, nextGen),
          onClose: () => handleGeminiLiveClose(slot, nextGen),
        });
        if (
          host.isClosedOrAborted() ||
          nextGen !== slot.sessionGen ||
          geminiSlots.get(slotId) !== slot ||
          slot.retireAfterTurn ||
          host.getIsTextOnly()
        ) {
          try {
            reopened.session.close();
          } catch {
            // Ignore
          }
          return null;
        }
        slot.session = reopened.session;
        slot.openedAt = Date.now();
        slot.needsRotation = false;
        slot.modelName = reopened.model;
        primaryGeminiModelName = reopened.model;
        return slot.session;
      } catch (err) {
        console.warn(
          `[UnifiedLiveBridge][GeminiLive] Failed to reopen Gemini Live translator (${slotId}/${slotConfigSnapshot.voiceName}):`,
          err instanceof Error ? err.message : err
        );
        host.reportProviderAuthOrConfigError(err, 'gemini');
        return null;
      } finally {
        if (slot.connectInFlight === connectPromise) {
          slot.connectInFlight = null;
        }
      }
    })();

    slot.connectInFlight = connectPromise;
    return connectPromise;
  };

  const runGeminiTurnAttempt = (
    turnId: number,
    slot: GeminiTranslatorSlotState,
    liveTranslator: GeminiLiveSession,
    prompt: string,
    sourceText: string,
    targetLang: LanguageCode,
    holdUntilTurnComplete: boolean,
    recentContext: ContextMessage[],
    hasRetryRemaining: boolean
  ): Promise<{
    producedOutput: boolean;
    failed: boolean;
    rejectedMeta: boolean;
    emittedAnyOutput: boolean;
    hadSpeech: boolean;
    audioDurationMs: number;
    outputText: string;
    firstOutputAt: number | null;
    firstAudioAt: number | null;
  }> =>
    new Promise((resolve) => {
      let done = false;
      const finish = (result: {
        producedOutput: boolean;
        failed: boolean;
        rejectedMeta: boolean;
        emittedAnyOutput: boolean;
        hadSpeech: boolean;
        audioDurationMs: number;
        outputText: string;
        firstOutputAt: number | null;
        firstAudioAt: number | null;
      }) => {
        if (done) return;
        done = true;
        resolve(result);
      };

      const pendingTurn: PendingGeminiTurn = {
        turnId,
        slotId: slot.config.id,
        targetLang,
        sourceText,
        recentContext,
        holdUntilTurnComplete,
        openingBufferOpen: true,
        bufferedTranscripts: [],
        bufferedAudioChunks: [],
        bufferedAudioBytes: 0,
        emittedAnyOutput: false,
        rejectedMeta: false,
        hadSpeech: false,
        audioDurationMs: 0,
        producedOutput: false,
        outputText: '',
        sourceCharCount: sourceText.length,
        startedAt: Date.now(),
        firstOutputAt: null,
        firstAudioAt: null,
        timer: null,
        refreshTimer: () => {
          if (done || activeGeminiTurns.get(slot.config.id) !== pendingTurn) {
            return;
          }
          if (pendingTurn.timer) {
            clearTimeout(pendingTurn.timer);
            pendingTurn.timer = null;
          }
          let idleMs = resolveSonioxGeminiTurnTimeoutMs({
            hasProducedOutput: pendingTurn.producedOutput,
            sourceCharCount: pendingTurn.sourceCharCount,
          });
          if (!pendingTurn.producedOutput) {
            const noOutputCapMs = hasRetryRemaining
              ? pendingTurn.sourceCharCount > 120
                ? GEMINI_FIRST_ATTEMPT_LONG_NO_OUTPUT_TIMEOUT_MS
                : GEMINI_FIRST_ATTEMPT_NO_OUTPUT_TIMEOUT_MS
              : GEMINI_RETRY_NO_OUTPUT_TIMEOUT_MS;
            idleMs = Math.min(idleMs, noOutputCapMs);
          }
          const elapsedMs = Date.now() - pendingTurn.startedAt;
          if (elapsedMs >= LIVE_TURN_MAX_TOTAL_MS) {
            invalidateSlot(slot, liveTranslator);
            if (activeGeminiTurns.get(slot.config.id) === pendingTurn) {
              settleActiveGeminiTurn(slot.config.id, true);
            } else {
              finish({
                producedOutput: pendingTurn.rejectedMeta
                  ? false
                  : pendingTurn.openingBufferOpen
                  ? pendingTurn.emittedAnyOutput
                  : pendingTurn.producedOutput,
                failed: true,
                rejectedMeta: pendingTurn.rejectedMeta,
                emittedAnyOutput: pendingTurn.emittedAnyOutput,
                hadSpeech: pendingTurn.hadSpeech,
                audioDurationMs: pendingTurn.audioDurationMs,
                outputText: pendingTurn.outputText.trim(),
                firstOutputAt: pendingTurn.firstOutputAt,
                firstAudioAt: pendingTurn.firstAudioAt,
              });
            }
            return;
          }
          const nextMs = computeActivityBoundedTimeoutMs({
            idleTimeoutMs: idleMs,
            elapsedMs,
            maxTotalMs: LIVE_TURN_MAX_TOTAL_MS,
          });
          pendingTurn.timer = setTimeout(() => {
            invalidateSlot(slot, liveTranslator);
            if (activeGeminiTurns.get(slot.config.id) === pendingTurn) {
              settleActiveGeminiTurn(slot.config.id, true);
            } else {
              finish({
                producedOutput: pendingTurn.rejectedMeta
                  ? false
                  : pendingTurn.openingBufferOpen
                  ? pendingTurn.emittedAnyOutput
                  : pendingTurn.producedOutput,
                failed: true,
                rejectedMeta: pendingTurn.rejectedMeta,
                emittedAnyOutput: pendingTurn.emittedAnyOutput,
                hadSpeech: pendingTurn.hadSpeech,
                audioDurationMs: pendingTurn.audioDurationMs,
                outputText: pendingTurn.outputText.trim(),
                firstOutputAt: pendingTurn.firstOutputAt,
                firstAudioAt: pendingTurn.firstAudioAt,
              });
            }
          }, nextMs);
        },
        finish,
      };

      activeGeminiTurns.set(slot.config.id, pendingTurn);
      pendingTurn.refreshTimer();

      try {
        liveTranslator.sendClientContent({
          turns: [{ role: 'user', parts: [{ text: prompt }] }],
          turnComplete: true,
        });
      } catch (sendErr) {
        console.warn(
          `[UnifiedLiveBridge][GeminiLive] Gemini Live (${slot.config.id}) sendClientContent failed; discarding session:`,
          sendErr instanceof Error ? sendErr.message : sendErr
        );
        invalidateSlot(slot, liveTranslator);
        settleActiveGeminiTurn(slot.config.id, true);
      }
    });

  const runStreamingTextTranslation = async (
    prompt: string,
    turnId: number,
    sourceText: string,
    targetLang: LanguageCode,
    holdUntilTurnComplete: boolean,
    recentContext: ContextMessage[]
  ): Promise<{
    producedOutput: boolean;
    fullText: string;
    rejectedMeta: boolean;
    emittedAnyOutput: boolean;
    model?: string;
    ttftMs?: number | null;
    durationMs?: number;
  }> => {
    const devCfg = host.getDevConfig();
    const devOverrides = host.getDevOverrides();
    const knownTerms = host.getKnownCopyThroughTerms();
    const systemInstruction = applyPartnerProfileToInstruction(
      buildSonioxToGeminiLiveSystemInstruction({
        partnerLang: host.params.partnerLang,
        tone: host.getTone(),
        enSpeakerGender: host.getEnSpeakerGender(),
        thSpeakerGender: host.getThSpeakerGender(),
        enSpeakerName: host.params.enSpeakerName,
        thSpeakerName: host.params.thSpeakerName,
        speakerMemory: host.getEffectiveSpeakerMemory(),
        scenePreset: host.getScenePreset(),
        outputMode: 'text',
        directionLock: targetLang === 'th' ? 'to-th' : 'to-partner',
        ...(host.getPartnerProfile()?.relationshipPreset
          ? {
              relationshipPreset:
                host.getPartnerProfile()?.relationshipPreset,
            }
          : {}),
      }),
      host.getPartnerProfile(),
      {
        speakerGender:
          targetLang === 'th'
            ? host.getEnSpeakerGender()
            : host.getThSpeakerGender(),
        targetLang,
        directionLock: targetLang === 'th' ? 'to-th' : 'to-partner',
        tone: host.getTone(),
      }
    );
    let emittedAnyOutput = false;
    let openingBufferOpen = true;
    let bufferedText = '';
    let accumulatedText = '';
    let rejectedEarly = false;
    let streamGuardrailEventEmitted = false;
    const streamAbort = new AbortController();
    const reportStreamRejection = (reason: string, detail?: string) => {
      streamGuardrailEventEmitted = true;
      host.emitGuardrailEvent({
        turnId,
        targetLang,
        reason,
        ...(detail ? { detail } : {}),
        action: 'rejected',
      });
    };

    let res: Awaited<ReturnType<UnifiedStreamTextTranslationFn>>;
    try {
      res = await streamTextFallbackFn({
        systemInstruction,
        turnPrompt: prompt,
        recentContext,
        ...(devOverrides.maxContextTurns !== undefined
          ? { maxContextTurns: devCfg.maxContextTurns }
          : {}),
        ...(devCfg.geminiThinkingLevel !== 'auto'
          ? { primaryThinkingLevel: devCfg.geminiThinkingLevel }
          : {}),
        ...(typeof devCfg.geminiTemperature === 'number'
          ? { temperature: devCfg.geminiTemperature }
          : {}),
        ...(!devCfg.allowModelFallback
          ? { fallbackProvider: null, fallbackModel: null }
          : {}),
        signal: streamAbort.signal,
        isAborted: () =>
          host.isClosedOrAborted() || streamAbort.signal.aborted,
        sourceText,
        targetLang,
        partnerLang: host.params.partnerLang,
        knownTerms,
        turnId,
        onGuardrailEvent: (event) => {
          reportStreamRejection(
            event.reason ?? 'meta_commentary',
            event.detail
          );
        },
        onTextDelta: (delta) => {
          if (!delta || host.isClosedOrAborted() || rejectedEarly) return;
          accumulatedText += delta;
          const streamingGate = evaluateLiveOutputGate({
            outputText: accumulatedText,
            sourceText,
            targetLang,
            partnerLang: host.params.partnerLang,
            isFinal: false,
            knownTerms,
            recentContext,
          });
          if (!streamingGate.ok) {
            reportStreamRejection(
              streamingGate.reason ?? 'meta_commentary',
              streamingGate.detail
            );
            rejectedEarly = true;
            bufferedText = '';
            streamAbort.abort(
              new Error('Rejected invalid streaming text output.')
            );
            return;
          }
          if (openingBufferOpen) {
            bufferedText += delta;
            if (
              !holdUntilTurnComplete &&
              shouldReleaseLiveOutputBuffer({
                outputText: accumulatedText,
                sourceText,
                targetLang,
                partnerLang: host.params.partnerLang,
                knownTerms,
                recentContext,
              })
            ) {
              openingBufferOpen = false;
              const toEmit = bufferedText;
              bufferedText = '';
              emittedAnyOutput = true;
              host.emitOutputTranscript(toEmit, turnId);
            }
          } else {
            emittedAnyOutput = true;
            host.emitOutputTranscript(delta, turnId);
          }
        },
      });
    } catch (err) {
      if (err instanceof TranslationGuardrailError) {
        if (!streamGuardrailEventEmitted) {
          reportStreamRejection(
            err.reason ?? 'meta_commentary',
            err.detail
          );
        }
        rejectedEarly = true;
      }
      if (rejectedEarly) {
        return {
          producedOutput: false,
          fullText: '',
          rejectedMeta: true,
          emittedAnyOutput,
        };
      }
      throw err;
    }

    if (rejectedEarly) {
      return {
        producedOutput: false,
        fullText: '',
        rejectedMeta: true,
        emittedAnyOutput,
      };
    }

    const finalText = (res.fullText || accumulatedText).trim();
    const finalGate = finalText
      ? evaluateLiveOutputGate({
          outputText: finalText,
          sourceText,
          targetLang,
          partnerLang: host.params.partnerLang,
          isFinal: true,
          knownTerms,
          recentContext,
        })
      : null;
    if (
      res.producedOutput &&
      (!finalText || (finalGate !== null && !finalGate.ok))
    ) {
      if (finalGate && !finalGate.ok && !streamGuardrailEventEmitted) {
        reportStreamRejection(
          finalGate.reason ?? 'meta_commentary',
          finalGate.detail
        );
      }
      return {
        producedOutput: false,
        fullText: '',
        rejectedMeta: true,
        emittedAnyOutput,
      };
    }

    if (openingBufferOpen && res.producedOutput && !host.isClosedOrAborted()) {
      const toEmit = bufferedText || finalText;
      bufferedText = '';
      if (toEmit) {
        emittedAnyOutput = true;
        host.emitOutputTranscript(toEmit, turnId);
      }
    }
    return {
      producedOutput: res.producedOutput && finalText.length > 0,
      fullText: finalText,
      rejectedMeta: false,
      emittedAnyOutput,
      model: res.model,
      ttftMs: res.ttftMs,
      durationMs: res.durationMs,
    };
  };

  const processCompletedTurn = async (task: DispatchedLiveTurnTask) => {
    const { turn, turnId, langs, lane, cleanedOriginal, mtInputText } = task;
    const { sourceLang, targetLang } = langs;
    const confLabel =
      typeof turn.avgConfidence === 'number'
        ? turn.avgConfidence.toFixed(2)
        : 'n/a';

    host.setTurnLanguages(turnId, langs);
    emitProgressForTurnAndQueue(targetLang, turnId);

    const devCfg = host.getDevConfig();
    const devOverrides = host.getDevOverrides();
    const currentTone = host.getTone();
    const currentEnGender = host.getEnSpeakerGender();
    const currentThGender = host.getThSpeakerGender();
    const speakerGender: SpeakerGender =
      targetLang === 'th' ? currentEnGender : currentThGender;
    const bufferShortTurn = shouldBufferShortTurnOutput(mtInputText);
    const turnCtxLimit =
      devOverrides.maxContextTurns !== undefined ? devCfg.maxContextTurns : 4;
    const recentContextSnapshot =
      turnCtxLimit > 0 ? host.contextTracker.getRecent(turnCtxLimit) : [];

    const prompt = buildSonioxToGeminiLiveTurnPrompt({
      text: mtInputText,
      sourceLang,
      targetLang,
      tone: currentTone,
      speakerGender,
      uncertainSpans: task.alignedUncertainSpans,
      partnerLang: host.params.partnerLang,
    });

    // Text-Only & Walkie-Talkie path: bypass gemini-live-1 slots completely
    if (host.getIsTextOnly()) {
      let textRejectedAfterEmit = false;
      try {
        const res = await runStreamingTextTranslation(
          prompt,
          turnId,
          mtInputText,
          targetLang,
          bufferShortTurn,
          recentContextSnapshot
        );
        if (host.isClosedOrAborted()) return;
        if (res.rejectedMeta) {
          console.warn(
            `[UnifiedLiveBridge][GeminiLive] Rejected meta-commentary text translation on turn ${turnId}.`
          );
          textRejectedAfterEmit = res.emittedAnyOutput;
        } else if (res.producedOutput) {
          host.contextTracker.push({
            speaker: sourceLang,
            originalText: mtInputText,
            translatedText: res.fullText,
          });
          host.setFinalOutputText(turnId, res.fullText, false);
          host.attachTurnTelemetry(turnId, {
            mtModel: res.model ?? 'gemini-4-helium',
            mtUsedFallback: false,
            ...(typeof res.ttftMs === 'number' && Number.isFinite(res.ttftMs)
              ? { mtTtftMs: Math.round(res.ttftMs) }
              : {}),
            ...(typeof res.durationMs === 'number' &&
            Number.isFinite(res.durationMs)
              ? { mtDurationMs: Math.round(res.durationMs) }
              : {}),
            e2eMs: Math.max(0, Date.now() - task.enqueuedAt),
            timestamp: Date.now(),
          });
          host.emitTurnComplete(false, turnId);
          return;
        }
      } catch (textErr) {
        console.warn(
          '[UnifiedLiveBridge][GeminiLive] Streaming text translation failed:',
          textErr instanceof Error ? textErr.message : textErr
        );
        host.reportProviderAuthOrConfigError(textErr, 'gemini');
      }
      if (!host.isClosedOrAborted()) {
        const fallback = (turn.fallbackTranslation ?? '').trim();
        if (
          !textRejectedAfterEmit &&
          fallback &&
          evaluateLiveOutputGate({
            outputText: fallback,
            sourceText: mtInputText,
            targetLang,
            partnerLang: host.params.partnerLang,
            isFinal: true,
            knownTerms: host.getKnownCopyThroughTerms(),
            recentContext: recentContextSnapshot,
          }).ok
        ) {
          host.contextTracker.push({
            speaker: sourceLang,
            originalText: mtInputText,
            translatedText: fallback,
          });
          host.emitOutputTranscript(fallback, turnId);
          host.setFinalOutputText(turnId, fallback, false);
          host.emitTurnComplete(false, turnId);
        } else {
          host.emitTurnComplete(true, turnId);
        }
      }
      return;
    }

    let producedOutput = false;
    let producedText = '';
    let producedIncomplete = false;
    let hadAudibleAudio = false;
    let rejectedMetaAfterEmit = false;
    let lastAttemptHadSession = false;
    let telemetryModel: string = primaryGeminiModelName;
    let telemetryUsedFallback = false;
    let telemetryTtftMs: number | undefined;
    let telemetryFirstAudioMs: number | undefined;
    let telemetryMtDurationMs: number | undefined;

    for (let attempt = 0; attempt < 2; attempt++) {
      if (host.isClosedOrAborted()) return;
      if (attempt > 0) {
        emitProgressForTurnAndQueue(targetLang, turnId);
      }
      const slotId = pickSonioxGeminiSlotForTurn({
        direction: host.params.direction,
        targetLang,
        enSpeakerGender: host.getEnSpeakerGender(),
        thSpeakerGender: host.getThSpeakerGender(),
      });
      const liveTranslator = await ensureGeminiSession(
        slotId,
        attempt > 0 && lastAttemptHadSession
      );
      lastAttemptHadSession = Boolean(liveTranslator);
      if (host.isClosedOrAborted()) return;
      const slot = geminiSlots.get(slotId);
      if (!slot) break;
      if (!liveTranslator) {
        if (attempt === 0) continue;
        break;
      }

      const attemptStartedAt = Date.now();
      const outcome = await runGeminiTurnAttempt(
        turnId,
        slot,
        liveTranslator,
        prompt,
        mtInputText,
        targetLang,
        bufferShortTurn,
        recentContextSnapshot,
        attempt === 0
      );
      if (outcome.rejectedMeta) {
        console.warn(
          `[UnifiedLiveBridge][GeminiLive] Rejected invalid/meta output on turn ${turnId} (${slotId}, emitted=${outcome.emittedAnyOutput}).`
        );
        rejectedMetaAfterEmit = outcome.emittedAnyOutput;
        break;
      }
      if (outcome.producedOutput) {
        if (outcome.failed) {
          console.warn(
            `[UnifiedLiveBridge][GeminiLive] Gemini Live turn ${turnId} (${slotId}) interrupted mid-output after ${outcome.outputText.length} chars.`
          );
          producedIncomplete = true;
        }
        producedOutput = true;
        producedText = outcome.outputText;
        telemetryModel = slot.modelName;
        telemetryMtDurationMs = Math.max(0, Date.now() - attemptStartedAt);
        if (outcome.firstOutputAt !== null) {
          telemetryTtftMs = Math.max(0, outcome.firstOutputAt - attemptStartedAt);
        }
        if (outcome.firstAudioAt !== null) {
          telemetryFirstAudioMs = Math.max(
            0,
            outcome.firstAudioAt - attemptStartedAt
          );
        }
        hadAudibleAudio =
          outcome.hadSpeech &&
          !(outcome.outputText.length >= 12 && outcome.audioDurationMs < 150);
        break;
      }
      if (!outcome.failed) {
        break;
      }
      console.warn(
        `[UnifiedLiveBridge][GeminiLive] Gemini Live turn (${slotId}) stalled before output; retrying on fresh session.`
      );
      if (attempt === 0 && !host.isClosedOrAborted()) {
        emitProgressForTurnAndQueue(targetLang, turnId);
      }
    }

    if (host.isClosedOrAborted()) return;

    if (
      !producedOutput &&
      !rejectedMetaAfterEmit &&
      host.getDevConfig().allowModelFallback
    ) {
      emitProgressForTurnAndQueue(targetLang, turnId);
      try {
        const fallbackRes = await runStreamingTextTranslation(
          prompt,
          turnId,
          mtInputText,
          targetLang,
          bufferShortTurn,
          recentContextSnapshot
        );
        if (host.isClosedOrAborted()) return;
        if (fallbackRes.rejectedMeta) {
          console.warn(
            `[UnifiedLiveBridge][GeminiLive] Rejected meta-commentary fallback output on turn ${turnId}.`
          );
          if (fallbackRes.emittedAnyOutput) {
            rejectedMetaAfterEmit = true;
          }
        } else if (fallbackRes.producedOutput) {
          producedOutput = true;
          producedText = fallbackRes.fullText;
          telemetryUsedFallback = true;
          telemetryModel = fallbackRes.model ?? 'gemini-4-helium';
          if (
            typeof fallbackRes.ttftMs === 'number' &&
            Number.isFinite(fallbackRes.ttftMs)
          ) {
            telemetryTtftMs = Math.round(fallbackRes.ttftMs);
          }
          if (
            typeof fallbackRes.durationMs === 'number' &&
            Number.isFinite(fallbackRes.durationMs)
          ) {
            telemetryMtDurationMs = Math.round(fallbackRes.durationMs);
          }
        }
      } catch (fallbackErr) {
        console.warn(
          '[UnifiedLiveBridge][GeminiLive] Fallback text translation failed:',
          fallbackErr instanceof Error ? fallbackErr.message : fallbackErr
        );
        host.reportProviderAuthOrConfigError(fallbackErr, 'gemini');
      }
    }

    if (host.isClosedOrAborted()) return;
    if (!producedOutput && !rejectedMetaAfterEmit) {
      const fallback = (turn.fallbackTranslation ?? '').trim();
      if (
        fallback &&
        evaluateLiveOutputGate({
          outputText: fallback,
          sourceText: mtInputText,
          targetLang,
          partnerLang: host.params.partnerLang,
          isFinal: true,
          knownTerms: host.getKnownCopyThroughTerms(),
          recentContext: recentContextSnapshot,
        }).ok
      ) {
        host.emitOutputTranscript(fallback, turnId);
        producedOutput = true;
        producedText = fallback;
      }
    }

    // Unified voice synthesis fallback: covers silent text-without-audio Gemini Live turns,
    // sub-150ms glitch clicks on >=12-char turns, text-fallback turns, and fallbackTranslation turns.
    if (
      !host.isClosedOrAborted() &&
      !host.getIsTextOnly() &&
      producedOutput &&
      producedText &&
      !hadAudibleAudio &&
      !host.isTurnAudioCancelled(turnId)
    ) {
      emitProgressForTurnAndQueue(targetLang, turnId);
      const ttsAbort = new AbortController();
      activeFallbackTtsControllers.set(turnId, ttsAbort);
      const fallbackTtsStartedAt = Date.now();
      const liveDevCfg = host.getDevConfig();
      const liveDevOverrides = host.getDevOverrides();
      const geminiVoiceNameOverride =
        host.resolveGeminiVoiceOverride(targetLang);
      const pcmCoalesceMaxWaitMs =
        liveDevOverrides.ttsPcmCoalesceMaxWaitMs !== undefined
          ? liveDevCfg.ttsPcmCoalesceMaxWaitMs
          : options.ttsPcmCoalesceMaxWaitMs;
      try {
        if (useCustomSynthesizeFallback) {
          const ttsWavBase64 = await synthesizeSpeechFallbackFn({
            text: producedText,
            targetLang,
            tone: host.getTone(),
            voiceGender: speakerGender,
            ...(geminiVoiceNameOverride
              ? { voiceNameOverride: geminiVoiceNameOverride }
              : {}),
            ...(liveDevCfg.geminiTtsSlow ? { slow: true } : {}),
            maxTimeoutMs: FALLBACK_HTTP_TTS_TIMEOUT_MS,
            skipRetry: false,
            signal: ttsAbort.signal,
          });
          if (
            !host.isClosedOrAborted() &&
            !host.getIsTextOnly() &&
            !ttsAbort.signal.aborted &&
            !host.isTurnAudioCancelled(turnId)
          ) {
            for (const pcmChunk of extractPcmChunksFromWavBase64(ttsWavBase64)) {
              if (telemetryFirstAudioMs === undefined) {
                telemetryFirstAudioMs = Math.max(
                  0,
                  Date.now() - fallbackTtsStartedAt
                );
              }
              emitAudioChunk(pcmChunk, turnId);
              hadAudibleAudio = true;
            }
          }
        } else {
          await streamTtsFallbackFn({
            text: producedText,
            targetLang,
            tone: host.getTone(),
            voiceGender: speakerGender,
            ...(geminiVoiceNameOverride
              ? { voiceNameOverride: geminiVoiceNameOverride }
              : {}),
            ...(liveDevCfg.geminiTtsSlow ? { slow: true } : {}),
            pcmCoalesceMaxWaitMs,
            signal: ttsAbort.signal,
            isAborted: () =>
              host.isClosedOrAborted() ||
              host.getIsTextOnly() ||
              ttsAbort.signal.aborted ||
              host.isTurnAudioCancelled(turnId),
            onAudioChunk: (audioBase64) => {
              if (
                host.isClosedOrAborted() ||
                host.getIsTextOnly() ||
                ttsAbort.signal.aborted ||
                host.isTurnAudioCancelled(turnId)
              ) {
                return;
              }
              if (telemetryFirstAudioMs === undefined) {
                telemetryFirstAudioMs = Math.max(
                  0,
                  Date.now() - fallbackTtsStartedAt
                );
              }
              emitAudioChunk(audioBase64, turnId);
              hadAudibleAudio = true;
            },
          });
        }
      } catch (ttsErr) {
        if (!ttsAbort.signal.aborted) {
          console.warn(
            '[UnifiedLiveBridge][GeminiLive] Fallback TTS synthesis failed (keeping text output):',
            ttsErr instanceof Error ? ttsErr.message : ttsErr
          );
          host.reportProviderAuthOrConfigError(ttsErr, 'gemini');
        }
      } finally {
        if (activeFallbackTtsControllers.get(turnId) === ttsAbort) {
          activeFallbackTtsControllers.delete(turnId);
        }
      }
    }

    if (host.isClosedOrAborted()) return;
    if (producedOutput && producedText) {
      host.setFinalOutputText(turnId, producedText, hadAudibleAudio);
      if (!producedIncomplete) {
        host.contextTracker.push({
          speaker: sourceLang,
          originalText: mtInputText,
          translatedText: producedText,
        });
      }
      host.attachTurnTelemetry(turnId, {
        mtModel: telemetryModel,
        mtUsedFallback: telemetryUsedFallback,
        ...(telemetryTtftMs !== undefined ? { mtTtftMs: telemetryTtftMs } : {}),
        ...(telemetryMtDurationMs !== undefined
          ? { mtDurationMs: telemetryMtDurationMs }
          : {}),
        ...(telemetryFirstAudioMs !== undefined
          ? { ttsFirstAudioMs: telemetryFirstAudioMs }
          : {}),
        e2eMs: Math.max(0, Date.now() - task.enqueuedAt),
        timestamp: Date.now(),
      });
    }
    console.info(
      `[UnifiedLiveBridge][GeminiLive] Turn ${turnId} done (${lane ?? 'all'}, ${sourceLang}->${targetLang}, in=${cleanedOriginal.length}c, out=${producedText.length}c, conf=${confLabel}, ok=${producedOutput}, audio=${hadAudibleAudio}).`
    );
    host.emitTurnComplete(!producedOutput, turnId);
  };

  const rotateSlotsForConfigChange = () => {
    if (host.getIsTextOnly() || host.isClosedOrAborted()) return;
    for (const slot of geminiSlots.values()) {
      if (slot.retireAfterTurn) continue;
      if (activeGeminiTurns.has(slot.config.id)) {
        slot.needsRotation = true;
      } else {
        invalidateSlot(slot);
        void ensureGeminiSession(slot.config.id, false);
      }
    }
  };

  const reconcileSlotsForPlan = (nextPlan: SonioxGeminiSlotConfig[]) => {
    const nextById = new Map(nextPlan.map((cfg) => [cfg.id, cfg]));

    for (const [id, existing] of Array.from(geminiSlots.entries())) {
      const nextCfg = nextById.get(id);
      const isBusy = activeGeminiTurns.has(id);
      if (!nextCfg) {
        if (isBusy) {
          existing.retireAfterTurn = true;
        } else {
          invalidateSlot(existing);
          geminiSlots.delete(id);
        }
        continue;
      }
      existing.retireAfterTurn = false;
      const configChanged =
        existing.config.voiceName !== nextCfg.voiceName ||
        existing.config.directionLock !== nextCfg.directionLock;
      if (configChanged) {
        existing.config = nextCfg;
        if (isBusy) {
          existing.needsRotation = true;
        } else {
          invalidateSlot(existing);
        }
      }
    }

    for (const cfg of nextPlan) {
      if (!geminiSlots.has(cfg.id)) {
        geminiSlots.set(cfg.id, createSlotState(cfg));
      }
    }

    if (!host.getIsTextOnly() && !host.isClosedOrAborted()) {
      for (const cfg of nextPlan) {
        const slot = geminiSlots.get(cfg.id);
        if (
          slot &&
          !slot.session &&
          !slot.connectInFlight &&
          !activeGeminiTurns.has(cfg.id)
        ) {
          void ensureGeminiSession(cfg.id, false);
        }
      }
    }
  };

  return {
    get modelName() {
      const stt = parseLiveStt(host.params.liveStt ?? DEFAULT_LIVE_STT);
      if (host.getIsTextOnly()) {
        return buildLiveSessionModelName('gemini-live-1', true, host.params.liveTts, stt);
      }
      return primaryGeminiModelName === GEMINI_LIVE_1_MODEL
        ? buildLiveSessionModelName(
            'gemini-live-1',
            false,
            host.params.liveTts,
            stt
          )
        : `${getLiveSttSessionPrefix(stt)}+${primaryGeminiModelName}`;
    },
    startPrewarm: () => {
      if (host.getIsTextOnly()) return;
      const initialSlotIds = Array.from(geminiSlots.keys());
      initialPrewarmPromises = initialSlotIds.map((slotId) =>
        ensureGeminiSession(slotId, false)
      );
    },
    awaitInitialPrewarmIfNeeded: async () => {
      if (
        host.getIsTextOnly() ||
        initialPrewarmPromises.length === 0 ||
        !shouldAwaitGeminiPrewarmBeforeReady(host.params.turnMode)
      ) {
        return;
      }
      let graceTimer: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          Promise.allSettled(initialPrewarmPromises),
          new Promise<void>((resolve) => {
            graceTimer = setTimeout(resolve, GEMINI_INITIAL_PREWARM_WAIT_MS);
          }),
        ]);
      } finally {
        if (graceTimer) {
          clearTimeout(graceTimer);
          graceTimer = null;
        }
      }
    },
    onSttConnected: () => {
      if (host.getIsTextOnly()) return;
      for (const slotId of Array.from(geminiSlots.keys())) {
        const slot = geminiSlots.get(slotId);
        if (!slot || slot.session) continue;
        if (slot.connectInFlight) {
          console.warn(
            `[UnifiedLiveBridge][GeminiLive] Voice slot (${slotId}) still pre-warming; completing in background.`
          );
        } else {
          console.warn(
            `[UnifiedLiveBridge][GeminiLive] Voice slot (${slotId}) missed initial setup; pre-warming in background.`
          );
          void ensureGeminiSession(slotId, false);
        }
      }
    },
    onTurnDispatched: (task) => {
      const queueKey = task.langs.targetLang;
      const queuedDepth = pendingTurnsByQueue.get(queueKey) ?? 0;
      if (queuedDepth >= MAX_PENDING_TURNS_PER_LANE) {
        console.warn(
          `[UnifiedLiveBridge][GeminiLive] Translation queue (${queueKey}) saturated (${queuedDepth} pending); dropping turn ${task.turnId}.`
        );
        host.emitHealthEvent({
          code: 'queue_busy',
          severity: 'warn',
          message:
            'Translation queue busy — skipped a pending phrase to stay live.',
          detail: `lane=${queueKey} droppedTurn=${task.turnId}`,
        });
        if (!host.isClosedOrAborted()) {
          host.emitTurnComplete(true, task.turnId);
        }
        return;
      }
      pendingTurnsByQueue.set(queueKey, queuedDepth + 1);
      let queueIds = queuedTurnIdsByQueue.get(queueKey);
      if (!queueIds) {
        queueIds = new Set<number>();
        queuedTurnIdsByQueue.set(queueKey, queueIds);
      }
      queueIds.add(task.turnId);
      const previous = turnQueues.get(queueKey) ?? Promise.resolve();
      const next = previous
        .then(async () => {
          if (host.isClosedOrAborted()) return;
          await processCompletedTurn(task);
        })
        .catch((err) => {
          console.warn(
            '[UnifiedLiveBridge][GeminiLive] Turn processing failed:',
            err instanceof Error ? err.message : err
          );
          if (!host.isClosedOrAborted()) {
            host.emitTurnComplete(true, task.turnId);
          }
        })
        .finally(() => {
          queuedTurnIdsByQueue.get(queueKey)?.delete(task.turnId);
          const remaining = (pendingTurnsByQueue.get(queueKey) ?? 1) - 1;
          if (remaining <= 0) {
            pendingTurnsByQueue.delete(queueKey);
            queuedTurnIdsByQueue.delete(queueKey);
          } else {
            pendingTurnsByQueue.set(queueKey, remaining);
          }
        });
      turnQueues.set(queueKey, next);
    },
    emitTurnProgressTick: () => {
      for (const waitingSet of queuedTurnIdsByQueue.values()) {
        for (const queuedId of waitingSet) {
          host.emitTurnProgress(queuedId);
        }
      }
    },
    onToneUpdate: () => {
      rotateSlotsForConfigChange();
    },
    onGenderUpdate: (nextEnGender, nextThGender) => {
      reconcileSlotsForPlan(buildSlotPlan(nextEnGender, nextThGender));
    },
    onPartnerProfileUpdate: () => {
      rotateSlotsForConfigChange();
    },
    onVoiceOutputUpdate: (muted) => {
      if (muted) {
        host.clearClientPlaybackDeadline();
        for (const id of host.audioSequencer.cancelAll()) {
          if (host.getTurnLanguages(id)) {
            host.markTurnAudioCancelled(id);
          }
        }
        for (const active of activeGeminiTurns.values()) {
          host.markTurnAudioCancelled(active.turnId);
        }
        for (const [ttsTurnId, controller] of activeFallbackTtsControllers) {
          host.markTurnAudioCancelled(ttsTurnId);
          controller.abort();
        }
        activeFallbackTtsControllers.clear();
        host.pruneCancelledTurnIds();
        host.echoTracker.notePlaybackCancelled();
        for (const slot of geminiSlots.values()) {
          if (!activeGeminiTurns.has(slot.config.id)) {
            invalidateSlot(slot);
          }
        }
      } else if (!host.isClosedOrAborted()) {
        for (const slot of geminiSlots.values()) {
          if (!slot.retireAfterTurn && !slot.session && !slot.connectInFlight) {
            void ensureGeminiSession(slot.config.id, false);
          }
        }
      }
    },
    onContextSeed: (_turns, hadContextBefore, seeded) => {
      if (
        seeded &&
        !hadContextBefore &&
        host.params.turnMode === 'manual' &&
        !host.getIsTextOnly() &&
        !host.isClosedOrAborted()
      ) {
        rotateSlotsForConfigChange();
      }
    },
    onMemoryUpdate: () => {
      rotateSlotsForConfigChange();
    },
    onDevConfigUpdate: (prev, next) => {
      if (
        prev.ttsVoiceEnToTh !== next.ttsVoiceEnToTh ||
        prev.ttsVoiceThToPartner !== next.ttsVoiceThToPartner
      ) {
        reconcileSlotsForPlan(
          buildSlotPlan(host.getEnSpeakerGender(), host.getThSpeakerGender())
        );
      }
    },
    onCancelPlayback: (turnId) => {
      const hasTargetTurnId = typeof turnId === 'number' && turnId > 0;
      if (hasTargetTurnId) {
        // Scoped cancel: preserve other queued/active turns and only cancel the
        // matching turn's audio/fallback stream.
        host.audioSequencer.cancelTurn(turnId);
        const markedTurnIds = new Set<number>([turnId]);
        for (const active of activeGeminiTurns.values()) {
          if (active.turnId === turnId) {
            markedTurnIds.add(active.turnId);
          }
        }
        for (const id of markedTurnIds) {
          host.markTurnAudioCancelled(id);
        }
        const targetController = activeFallbackTtsControllers.get(turnId);
        if (targetController) {
          targetController.abort();
          activeFallbackTtsControllers.delete(turnId);
        }
        if (host.audioSequencer.speakingTurnId === null) {
          host.clearClientPlaybackDeadline();
          host.echoTracker.notePlaybackCancelled();
        }
        host.pruneCancelledTurnIds();
        return;
      }
      host.clearClientPlaybackDeadline();
      for (const id of host.audioSequencer.cancelAll()) {
        host.markTurnAudioCancelled(id);
      }
      // Global cancel/mute: cancel active Gemini turns that already reached the
      // speaker (`emittedAnyOutput`) — never silence a brand-new concurrent
      // full-duplex turn still inside its opening validation buffer.
      for (const active of activeGeminiTurns.values()) {
        if (active.emittedAnyOutput) {
          host.markTurnAudioCancelled(active.turnId);
        }
      }
      for (const [ttsTurnId, controller] of activeFallbackTtsControllers) {
        host.markTurnAudioCancelled(ttsTurnId);
        controller.abort();
      }
      activeFallbackTtsControllers.clear();
      host.pruneCancelledTurnIds();
      host.echoTracker.notePlaybackCancelled();
    },
    dispose: () => {
      for (const controller of activeFallbackTtsControllers.values()) {
        controller.abort();
      }
      activeFallbackTtsControllers.clear();
      settleAllActiveGeminiTurns(true);
      turnQueues.clear();
      pendingTurnsByQueue.clear();
      queuedTurnIdsByQueue.clear();
      invalidateAllSlots();
    },
  };
}
